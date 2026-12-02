// Adoption: an imported draft runs once in draft mode and, when it runs clean, is replayed in a fresh
// browser and becomes a proposal with no base (version 1). A drift heals through the existing agent lane with the draft
// as its base. Either way the only output is a Proposal for the approval workflow and Sign Steps: nothing is delivered.
import { FILE_WITHHELD, IMPORT_NOT_ADOPTABLE, IMPORT_PROOF_FAILED, IMPORT_REFUSES_WRITES, IMPORT_ROWS_NEED_ID, importCannotProve, ROWS_WITHHELD } from '../messages.js';
import { noWritePolicy } from '../policy/derive.js';
import { flattenSteps, validateScript } from '../policy/validate.js';
import { buildProposal, proposalDigest, stepChanges, type Proposal } from '../proposal/proposal.js';
import { waitForFreshCode } from '../prove/fresh-code.js';
import { proveScript } from '../prove/prove.js';
import { scriptHash } from '../sign.js';
import { allowableFound, foundTogether, partlyReplayedProposal } from '../proposal/not-replayed.js';
import { parseScript } from '../steps/parse.js';
import { DEFAULT_MIME, sanitizeFileName } from '../steps/handlers/files.js';
import { shownMessage } from '../steps/urls.js';
import type { CodeProvider, ErrorCode, FoundRequest, OutputSpec, Script, Step } from '../types.js';
import { CANCELLED, clampBudget, codeSettings, laneFailure, laneMasker, traceOn } from '../lane/script-lane.js';
import { draftWrites, runDraft } from '../lane/draft.js';
import { repairPrecondition, type TaskFailure, type TaskInput, type TaskResult } from '../lane/task.js';

export interface AdoptInput extends Omit<TaskInput, 'script' | 'trust' | 'startStatus'> {
  /** The imported step document (ImportResult.drafts[n].script). */
  draft: Script;
  /**
   * Epoch ms of the last sign-in code an earlier sign-in on the same Site Login typed (the previous adoption's
   * `codeTypedAt`): when the steps have a code step, the run first waits for the 30 s window after it, as a proof does.
   */
  freshTotpAfter?: number;
}
/**
 * When the adoption, its run or its proof, last typed or may have typed a sign-in code (epoch ms); absent when it typed
 * none. For the next adoption's `freshTotpAfter` on the same Site Login; never shown to anyone.
 */
type CodeTyped = { codeTypedAt?: number };
export type AdoptResult =
  | ({ ok: true; lane: 'script' | 'agent'; proposal: Proposal; digest: string; llmCalls: number; durationMs: number } & CodeTyped)
  | (TaskFailure & { adoptable?: false } & CodeTyped);

const ROWS_NEED = 'Rows need an ID Pattern and an extract or table step.';
/**
 * The ID Pattern the steps state for their rows: the idPattern of their extract and extractTable steps (inside paginate
 * too), when every one of them has one. Different ones are joined as alternatives. Undefined when the steps read no rows
 * or a step reads rows without one (its rows then have no ID to check).
 */
export function statedIdPattern(script: Script): string | undefined {
  const patterns = flattenSteps(script.steps).flatMap((s) => ('extract' in s ? [s.extract.idPattern] : 'extractTable' in s ? [s.extractTable.idPattern] : []));
  if (patterns.length === 0 || patterns.some((p) => !p)) return undefined;
  const distinct = [...new Set(patterns as string[])];
  return distinct.length === 1 ? distinct[0] : distinct.map((p) => `(?:${p})`).join('|');
}

/** "1 file", "3 files": a count and its noun. */
const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "a", "a and b", "a, b and c". */
const listed = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
/** "step 4", "steps 4 and 9": the 1-based numbers of the top-level steps. */
const stepsNamed = (numbers: number[]) => `${numbers.length === 1 ? 'step' : 'steps'} ${listed(numbers.map(String))}`;

/** A top-level step and its number (1-based); a step inside paginate carries the number of its paginate. */
interface Numbered { step: Step; at: number; nested: boolean }
function numbered(steps: Step[]): Numbered[] {
  return steps.flatMap((step, i) => [
    { step, at: i + 1, nested: false },
    ...('paginate' in step ? flattenSteps(step.paginate.each).map((inner) => ({ step: inner, at: i + 1, nested: true })) : []),
  ]);
}

/**
 * What prove can judge: rows (an ID Pattern, an extract or table step, no download or screenshot), one file (exactly one
 * download, whose check names the file or its columns, and no screenshot), or files (several such downloads, or
 * screenshots with or without them). Every download must be outside paginate and checked; PDF and read steps are never
 * adoptable, and neither are rows together with files. Returns the kind, or why not: IMPORT_NOT_ADOPTABLE when the steps
 * read, download and capture nothing, IMPORT_ROWS_NEED_ID for rows without an ID Pattern, else importCannotProve, which
 * says what the steps do and what keeps the replay from proving it.
 */
export function adoptableKind(script: Script, output: OutputSpec | undefined): { kind: 'rows' | 'file' | 'files' } | { refused: string } {
  const all = numbered(script.steps);
  const of = (verb: string) => all.filter((n) => verb in n.step);
  const downloads = of('download');
  const shots = of('screenshot');
  const pdfs = of('pdf');
  const reads = of('read');
  const extracts = all.filter((n) => 'extract' in n.step || 'extractTable' in n.step);
  const found = listed([
    ...(extracts.length ? ['read rows'] : []),
    ...(downloads.length ? [`download ${counted(downloads.length, 'file')}`] : []),
    ...(shots.length ? [`take ${counted(shots.length, 'screenshot')}`] : []),
    ...(pdfs.length ? [`save ${counted(pdfs.length, 'PDF')}`] : []),
    ...(reads.length ? [`read the page in ${counted(reads.length, 'step')}`] : []),
  ]);
  const cannot = (why: string) => ({ refused: importCannotProve(found, why) });
  const at = (list: Numbered[]) => stepsNamed([...new Set(list.map((n) => n.at))]);
  if (pdfs.length || reads.length) return cannot(`a replay cannot prove a PDF or read step (${at([...pdfs, ...reads])})`);
  if (downloads.length === 0 && shots.length === 0) {
    if (extracts.length === 0) return { refused: output?.idPattern ? `${IMPORT_NOT_ADOPTABLE} ${ROWS_NEED}` : IMPORT_NOT_ADOPTABLE };
    return output?.idPattern ? { kind: 'rows' } : { refused: IMPORT_ROWS_NEED_ID };
  }
  if (extracts.length) return cannot('a replay proves rows or files, not both in one step list');
  const repeated = [...downloads, ...shots].filter((n) => n.nested);
  if (repeated.length) return cannot(`a download or screenshot inside paginate (${at(repeated)}) repeats, so the replay cannot tell what to expect`);
  const unchecked = downloads.filter((n) => {
    const check = (n.step as Extract<Step, { download: unknown }>).download.check;
    return !check || (check.name === undefined && check.columns === undefined);
  });
  if (unchecked.length) {
    return cannot(`the download in ${at(unchecked)} has no check that names the file or its columns (check.name or check.columns), so the replay cannot tell the right file from a wrong one`);
  }
  return downloads.length === 1 && shots.length === 0 ? { kind: 'file' } : { kind: 'files' };
}

/** A MIME type as sniffMime writes it: type/subtype of lowercase letters, digits, dot, plus and hyphen. */
const MIME_SHAPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * Why evidence of several files or a screenshot (`files`, `screenshots`: untrusted, as an item carries them) does not
 * go with the steps `raw`, or undefined when it does. One rule for the import's proof (adoptDraft checks its own result
 * with it) and for Sign Steps, which signs only what this accepts:
 * - the steps are of the kind such a proof covers (adoptableKind 'files': no extract, table, PDF or read step, no
 *   download or screenshot inside paginate, every download with a check that names its file or columns, and several
 *   downloads or a screenshot);
 * - each file comes from a distinct top-level download step and each screenshot from a distinct top-level screenshot
 *   step; nothing extra, nothing twice, at least one of either;
 * - every download step without `when` has its file, and every screenshot step without `when` that is not optional has
 *   its screenshot (a step whose condition was not met proves nothing and is not listed, as the proof lists it);
 * - each file is shaped as a download makes it: its name is a sanitized file name (sanitizeFileName gives it back
 *   unchanged, so it holds no "; ", quote, line break or path), its type a MIME type the step allows (`mime`, else the
 *   default list), whole bytes and rows, columns a list of text or null.
 */
export function filesEvidenceProblem(raw: unknown, files: unknown, screenshots: unknown): string | undefined {
  let script: Script;
  try {
    script = parseScript(structuredClone(raw), { defaultStartUrl: 'https://steps.invalid/' });
  } catch {
    return 'the steps do not parse';
  }
  const kind = adoptableKind(script, undefined);
  if (!('kind' in kind) || kind.kind !== 'files') return 'the steps are not ones a proof of several files or a screenshot covers';
  if (!Array.isArray(files) || !Array.isArray(screenshots)) return 'files and screenshots must both be lists';
  if (files.length + screenshots.length === 0) return 'the proof lists no file and no screenshot';
  const top = script.steps;
  const stepOf = (n: unknown): Step | undefined => (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= top.length ? top[n - 1] : undefined);
  const withFile = new Set<number>();
  for (const f of files) {
    if (!isRecord(f)) return 'a file is not an object';
    const step = stepOf(f.step);
    if (!step || !('download' in step)) return 'a file names no download step';
    if (withFile.has(f.step as number)) return `step ${f.step as number} is listed twice`;
    withFile.add(f.step as number);
    if (typeof f.fileName !== 'string' || sanitizeFileName(f.fileName) !== f.fileName) return `the file of step ${f.step as number} has a name no download gets`;
    if (typeof f.mimeType !== 'string' || !MIME_SHAPE.test(f.mimeType) || !(step.download.mime ?? DEFAULT_MIME).includes(f.mimeType)) {
      return `the file of step ${f.step as number} has a type its step does not allow`;
    }
    if (!whole(f.bytes) || !(f.rows === null || whole(f.rows)) || !(f.columns === null || (Array.isArray(f.columns) && f.columns.every((c) => typeof c === 'string')))) {
      return `the file of step ${f.step as number} is not shaped as a download makes it`;
    }
  }
  const shot = new Set<number>();
  for (const n of screenshots) {
    const step = stepOf(n);
    if (!step || !('screenshot' in step)) return 'a screenshot names no screenshot step';
    if (shot.has(n as number)) return `step ${n as number} is listed twice`;
    shot.add(n as number);
  }
  for (const [i, step] of top.entries()) {
    if ('download' in step && !step.when && !withFile.has(i + 1)) return `the download of step ${i + 1} is missing`;
    if ('screenshot' in step && !step.when && !step.optional && !shot.has(i + 1)) return `the screenshot of step ${i + 1} is missing`;
  }
  return undefined;
}

/** Whether the found write is in a sign-in step (its page belongs on the Site Login's Pages Where the Password May Be Typed). */
const inSignIn = (script: Script, f: FoundRequest): boolean => { const s = script.steps[f.step - 1]; return s !== undefined && 'signIn' in s; };

/**
 * The partly replayed proposal of a draft run, only when the run's stop is itself a learned write: its fatal violation
 * is a write of an allowable method that left the page, and the run recorded it at the step it stopped at, as a request
 * an approver may allow (allowableFound). Anything else (a drift after a background write, a destructive-sounding GET,
 * a sign-in's post, a masked address) is undefined: the import fails as before.
 */
function partlyReplayed(draft: Script, r: Extract<TaskResult, { ok: false }>, mask: (s: string) => string): AdoptResult | undefined {
  if (r.configError || r.lane !== 'script' || r.code !== 'policy_violation' || !r.found?.length) return undefined;
  const failedAt = r.failure?.index ?? [...r.log].reverse().find((e) => e.status === 'failed')?.index;
  if (failedAt === undefined) return undefined;
  const stoppedAt = failedAt + 1;
  const fatal = r.violations.find((v) => v.fatal);
  if (!fatal || fatal.kind !== 'write' || !fatal.method || !URL.canParse(fatal.url)) return undefined;
  const at = new URL(fatal.url);
  const stop = r.found.find((f) => f.step === stoppedAt && f.method === fatal.method!.toUpperCase() && f.host === at.host && f.path === at.pathname);
  if (!stop || !allowableFound(draft.steps, stop)) return undefined;
  const script: Script = { ...draft, version: draft.version ?? 1 };
  const { found, more } = foundTogether(r.found.filter((f) => f.step >= 1 && f.step <= draft.steps.length), [], r.foundMore ?? 0);
  const proposal = partlyReplayedProposal(script, mask, { found, more, stoppedAt });
  const withShot = r.screenshot ? { ...proposal, screenshots: { after: r.screenshot } } : proposal;
  return { ok: true, lane: 'script', proposal: withShot, digest: proposalDigest(withShot), llmCalls: 0, durationMs: r.durationMs };
}

/** What a failed import adds about the writes its test run blocked: each one, and a sign-in's page to add to the Site Login. */
function foundNote(draft: Script, found: FoundRequest[], more = 0): string {
  const shown = found.slice(0, 10).map((f) => `step ${f.step} ${f.method} ${f.host}${f.path}`).join(', ');
  const rest = found.length - Math.min(found.length, 10) + more;
  const signIn = found.filter((f) => inSignIn(draft, f));
  return `. The test run blocked ${found.length + more === 1 ? 'a request' : 'requests'} the steps send (it never sends one): ${shown}${rest ? `, and ${rest} more` : ''}`
    + (signIn.length ? `. The sign-in (step ${signIn[0].step}) sends ${signIn.map((f) => `${f.method} ${f.host}${f.path}`).join(', ')}: add ${signIn.length === 1 ? 'that page' : 'those pages'} to the Site Login's Pages Where the Password May Be Typed` : '');
}

/**
 * An adoption failure without the agent's transcript and action log: they quote page snapshots, and an import's
 * failure only needs to say what went wrong (code, message, failing step, violations, screenshot, trace).
 */
function withoutPages(r: Extract<TaskResult, { ok: false }>): TaskFailure {
  const { transcript: _transcript, agentLog: _agentLog, ...rest } = r;
  return rest;
}

/**
 * A healed draft as the first version: the draft was never signed, so the approver reviews the whole
 * document, not the repair's difference from the draft. The draft's version (1, or the import's) with no base, the change list against nothing, and
 * the safety flags of a first approval (every download, host and handler is new) together with the repair's own. The
 * hash is recomputed and the caller recomputes the digest; the proof, its evidence, screenshots and trace stay (the
 * proved steps are the same apart from the version).
 */
function firstVersion(p: Proposal, input: AdoptInput, mask: (s: string) => string): Proposal {
  const version = input.draft.version ?? 1;
  const steps: Script = { ...p.steps, version };
  const fresh = validateScript(steps, { policy: input.policy, secrets: input.secrets, mode: 'proposal' }).safetyFlags.map(mask);
  return {
    ...p, baseVersion: null, version, steps, hash: scriptHash(steps), changes: stepChanges(undefined, steps, mask),
    safetyFlags: [...new Set([...fresh, ...p.safetyFlags])],
  };
}

/**
 * A time a run or proof reports for its last code from the TOTP Secret: the time when it is a finite number above 0 and
 * not in the future, null when it says it typed none, undefined (not known) for anything else.
 */
function reportedCodeTime(v: unknown): number | null | undefined {
  if (v === null) return null;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= Date.now() ? v : undefined;
}

/** When an adoption last typed, or may have typed, a sign-in code, and whether the One-Time Code Workflow answered in it. */
interface CodeLog { at?: number; answered: boolean }
const noteCode = (log: CodeLog, at: number | undefined) => { if (at !== undefined && (log.at === undefined || at > log.at)) log.at = at; };

/**
 * Adopts an imported draft. Without an ID Pattern in `output`, the one the steps state is used (statedIdPattern).
 * In order, and refusing before any browser: writes (IMPORT_REFUSES_WRITES),
 * the adoptable kind (IMPORT_NOT_ADOPTABLE with `adoptable: false`), the policy (validateScript). Then one run in
 * draft mode, with AI repair only when it is connected and its preconditions hold:
 * - a script-lane success is replayed by proveScript in a fresh browser with no model and the no-write policy, imported
 *   fallbacks allowed (they are the author's own recording), and becomes a proposal with no base, version 1;
 * - an agent-lane success returns the repair's proposal rebased as a first version (firstVersion; its own steps
 *   followed the fallback rule in compile and its proof);
 * - anything else is the run's failure without page snapshots (a drift without a model: the step's error, drift_detected).
 * When the steps have a code step and `freshTotpAfter` is given, the run first waits for the 30 s window after it. The
 * result's `codeTypedAt` says when the run or the proof last typed (or may have typed) a sign-in code.
 * Every string is masked. Never throws.
 */
export async function adoptDraft(input: AdoptInput): Promise<AdoptResult> {
  const log: CodeLog = { answered: false };
  const r = await adoptOnce(input, log);
  // A code from the workflow counts from the end of the adoption: no earlier than its answer, whatever the workflow's clock.
  if (log.answered) noteCode(log, Date.now());
  return log.at === undefined ? r : { ...r, codeTypedAt: log.at };
}

async function adoptOnce(input: AdoptInput, log: CodeLog): Promise<AdoptResult> {
  const t0 = Date.now();
  const { draft: raw, freshTotpAfter: earlierCode, ...rest } = input;
  const masker = laneMasker({ secrets: input.secrets, endpoint: input.endpoint });
  const fail = (code: ErrorCode, message: string, extra: Partial<TaskFailure> = {}): TaskFailure => ({
    ...laneFailure(t0, masker, code, shownMessage(message, masker)), lane: 'script', ...extra,
  });
  let draft: Script;
  try {
    draft = parseScript(structuredClone(raw), { defaultStartUrl: input.policy.startUrl });
  } catch (err) {
    return fail('policy_violation', err instanceof Error ? err.message : 'the steps could not be read', { configError: true });
  }
  if (draftWrites(draft.steps).length > 0) return fail('policy_violation', IMPORT_REFUSES_WRITES, { configError: true });
  const stated = input.output?.idPattern ? undefined : statedIdPattern(draft);
  const output: OutputSpec | undefined = stated ? { ...input.output, idPattern: stated } : input.output;
  const adoptable = adoptableKind(draft, output);
  if ('refused' in adoptable) return { ...fail('policy_violation', adoptable.refused, { configError: true }), adoptable: false };
  const { kind } = adoptable;
  // The proof learns the writes the steps send, as the draft run does (never sends one).
  const policy: typeof input.policy = { ...noWritePolicy(input.policy), learnWrites: true };
  const checked = validateScript(draft, { policy, secrets: input.secrets, mode: 'load' });
  if (!checked.ok) return fail('policy_violation', checked.violations.join('; '), { configError: true });

  // Repair heals a drift only when its preconditions hold; otherwise the draft runs without the model and a drift says why.
  const refusedRepair = input.repair ? repairPrecondition(draft, output, { ...(draft.name ? { name: draft.name } : {}) }) : undefined;
  // A file is never delivered without a passing proof; rows from an unproven repair are not delivered either.
  const repair = input.repair && !refusedRepair ? { ...input.repair, deliverUnconfirmed: false } : undefined;
  const { repair: _repair, ...withoutRepair } = rest;
  const codeStep = draft.steps.some((s) => 'signIn' in s && s.signIn.totp);
  const secret = !!input.secrets?.totpSecret;
  // The run and the proof ask the One-Time Code Workflow through this wrapper: it records that the workflow answered.
  const provider = input.codeProvider;
  const codeProvider: CodeProvider | undefined = provider
    ? async (req) => { try { return await provider(req); } finally { log.answered = true; noteCode(log, Date.now()); } }
    : undefined;
  // An earlier sign-in on the same Site Login typed a code: the run never types that window's code again.
  if (earlierCode !== undefined && codeStep) {
    const after = reportedCodeTime(earlierCode) ?? Date.now();
    if ((await waitForFreshCode(after, input.signal ? { signal: input.signal } : {})) === 'cancelled') return fail('incomplete', CANCELLED);
  }
  const r = await runDraft({
    ...withoutRepair, ...(codeProvider ? { codeProvider } : {}), ...(output ? { output } : {}), ...(repair ? { repair } : {}), script: draft,
  });
  const answeredInRun = log.answered;
  // What the run typed from the TOTP Secret: a script-lane success reports it; a run refused before its browser opened
  // typed none; any other run (a failure, the agent lane) may have typed one just now: the steps' code step, or the
  // agent's enter_code.
  const ranScript = r.ok && r.lane === 'script';
  const runCode = ranScript ? reportedCodeTime((r as { codeTypedAt?: unknown }).codeTypedAt) : !r.ok && r.configError ? null : undefined;
  const mayHaveTyped = secret && (codeStep || r.lane === 'agent');
  const fromSecret = runCode === undefined ? (mayHaveTyped ? Date.now() : undefined) : runCode ?? undefined;
  noteCode(log, fromSecret);
  const llmCalls = (r as { llmCalls?: number }).llmCalls ?? 0;
  if (!r.ok) {
    const failed = withoutPages(r);
    // The test run stopped after it blocked a write the steps send: the steps go to approval partly replayed, where the
    // approver may allow it. A sign-in step's write is named in the failure instead (its page goes on the Site Login).
    const partly = partlyReplayed(draft, r, masker.mask);
    if (partly) return partly;
    if (r.found?.length) return { ...failed, message: masker.mask(`${failed.message}${foundNote(draft, r.found, r.foundMore ?? 0)}`) };
    if (refusedRepair && r.code === 'drift_detected') return { ...failed, message: masker.mask(`${r.message} (${refusedRepair})`) };
    // A repair whose proof did not pass: nothing was going to be delivered, so the message names the proof, not the option.
    const withheld = [ROWS_WITHHELD, FILE_WITHHELD].find((w) => r.message.startsWith(w));
    return withheld ? { ...failed, message: `${IMPORT_PROOF_FAILED}${r.message.slice(withheld.length)}` } : failed;
  }
  if (r.submitted) return fail('policy_violation', IMPORT_REFUSES_WRITES);
  if (r.lane === 'agent') {
    if (!r.proposal) return fail('incomplete', IMPORT_PROOF_FAILED, { lane: 'agent', llmCalls });
    const proposal = firstVersion(r.proposal, input, masker.mask);
    return { ok: true, lane: 'agent', proposal, digest: proposalDigest(proposal), llmCalls, durationMs: Date.now() - t0 };
  }

  if (input.signal?.aborted) return fail('incomplete', CANCELLED);
  // The draft's own version: 1, or the one the import gave (ImportOptions.version).
  const script: Script = { ...draft, version: draft.version ?? 1 };
  // The proof's full replay never types a code the run typed (a site may refuse a code used twice): when the sign-in has a
  // code step, it waits for the 30 s window after the run's last code. From the TOTP Secret: when the run typed it (above).
  // From the workflow, when it answered in the run: from now, so a workflow whose clock runs ahead never shortens the wait.
  const freshTotpAfter = !codeStep ? undefined : answeredInRun ? Date.now() : fromSecret;
  const prove = await proveScript({
    script, policy, secrets: input.secrets, ...codeSettings({ ...input, ...(codeProvider ? { codeProvider } : {}) }), ...(input.vars ? { vars: input.vars } : {}), output: output ?? {},
    endpoint: input.endpoint, masker, budgetMs: clampBudget(input.budgetMs), agentRows: [],
    ...(input.defaultStepTimeoutMs ? { defaultStepTimeoutMs: input.defaultStepTimeoutMs } : {}),
    ...(input.signal ? { signal: input.signal } : {}), ...(input.viewport ? { viewport: input.viewport } : {}),
    ...(kind === 'file' ? { expectFile: true } : kind === 'files' ? { expectFiles: true } : {}), ...(freshTotpAfter !== undefined ? { freshTotpAfter } : {}), trace: traceOn(input.saveTrace),
  });
  // What the proof typed from the TOTP Secret, the same way (a proof that does not say counts as just now).
  const proofCode = reportedCodeTime(prove.codeTypedAt);
  noteCode(log, proofCode === undefined ? (secret && codeStep ? Date.now() : undefined) : proofCode ?? undefined);
  if (prove.policyViolation) {
    return fail('policy_violation', 'the imported steps attempted a blocked request during the proof', {
      violations: prove.violations ?? [], ...(prove.trace ? { trace: prove.trace } : {}),
    });
  }
  if (!prove.ok) {
    const code: ErrorCode = prove.failureCode === 'login_failed' || prove.failureCode === 'account_locked' ? prove.failureCode : 'incomplete';
    const why = prove.reasons[0];
    return fail(code, why ? `${IMPORT_PROOF_FAILED}. Reason: ${why}` : IMPORT_PROOF_FAILED, {
      ...(prove.screenshot ? { screenshot: prove.screenshot } : {}), ...(prove.trace ? { trace: prove.trace } : {}),
    });
  }
  // A proof of several files or a screenshot passes only when Sign Steps would take its evidence: the one rule for both.
  const unfit = kind === 'files' ? filesEvidenceProblem(script, prove.files, prove.screenshots) : undefined;
  if (unfit) return fail('incomplete', `${IMPORT_PROOF_FAILED}. Reason: ${unfit}`);
  // The proof is the only run whose rows are judged: there are no agent rows to compare with, so no ID list is shown.
  const ran = r as { found?: FoundRequest[]; foundMore?: number };
  const { found: blocked, more: blockedMore } = foundTogether(ran.found, prove.found, ran.foundMore ?? 0, prove.foundMore ?? 0);
  const proven = buildProposal({
    script, prove: { ...prove, diff: { missing: [], extra: [] } },
    safetyFlags: validateScript(script, { policy: input.policy, secrets: input.secrets, mode: 'proposal' }).safetyFlags, masker,
    ...(prove.screenshot ? { afterScreenshot: prove.screenshot } : {}), ...(prove.trace ? { proofTrace: prove.trace } : {}),
  });
  // The writes the runs blocked and passed without: listed for the approver, who may still allow one.
  const proposal = blocked.length ? { ...proven, evidence: { ...proven.evidence, blocked, ...(blockedMore ? { blockedMore } : {}) } } : proven;
  return { ok: true, lane: 'script', proposal, digest: proposalDigest(proposal), llmCalls, durationMs: Date.now() - t0 };
}
