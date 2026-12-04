import { NodeOperationError, type IDataObject, type INodeExecutionData, type IPairedItemData } from 'n8n-workflow';
import type { DesktopProposal, IntentChange, PortalPolicy, Proposal, Script, Step, StepSigner, TrustInput } from 'n8n-rpa-engine';
import { checkUrl, ConfigError, CREDENTIALS, policyFor, readPostLabelLocal, siteLoginConfig, type SiteLogin } from '../config.js';
import type { NodeContext } from '../context.js';
import { auditNotAccepted, emitAudit, requiresAudit, workflowActor } from '../audit/event.js';
import type { Engine } from '../engine.js';
import { configNodeError, errorJson } from '../errors.js';
import {
  allowLine, approvedStepTexts, changeList, DESKTOP_EVIDENCE_LINES, groupLine, desktopRepairProof, evidenceLine, evidenceLineBefore030, fullSafetyFlags, hasDownloadStep, importAddedSteps, isDesktopProposal, isFileDocument, leftOutList,
  modelSteps, NOT_REPLAYED_EVIDENCE_LINE, POSITION_MARKS, reviewChanges, reviewSteps, safetyLine, type ReviewStep,
} from '../format.js';
import { configErrorItem } from '../output.js';
import { executionPolicy } from '../policy-gate.js';
import { acceptHmacUntilFor, approvalDaysFor } from '../policy.js';
import { rejectedRecord, signedRecord, type StepsRecord } from '../rows.js';
import { STEP_VERIFY_CREDENTIAL, stepSigningConfig } from '../step-credentials.js';
import { asBoolean, asString, checkMaxItems, credentialId, errorMessage, isObject, literalRaw, SITE_LOGIN_NO_ID, siteLoginData, splitList } from './common.js';
import { approvalKeysFor, trustedSet } from './runStepsParams.js';

export const WRITE_STEPS_BROWSER = 'Write Steps applies to desktop steps only: clear it for browser steps.';
export const NOT_REPAIRED_STEPS = 'The input item is not a Repaired steps item from Run Steps or Import Steps (it has no digest). Only Repaired steps items can be signed.';
export const MISSING_NAME_OR_VERSION = 'The Repaired steps item has no name or version.';
export const APPROVER_NOT_ALLOWED = 'Approved By is not on the Approver Allowlist';
export const APPROVER_NEEDED = 'Approved By is empty, and the Approver Allowlist holds more than one address: set Approved By to the one who decided';
export const SIGNED_IN_NOT_ALLOWED = 'The n8n user who submitted the approval form is not on the Approver Allowlist';
export const APPROVER_FROM_UNKNOWN = 'Approver must be Approved By or Who Signed In to n8n on the Approval Form.';
export const APPROVAL_FORM_PAGE_INVALID = 'Approval Form Page must be the name of the form page where the approver decides (no { or }).';
/** No n8n user on the approval form page: the form does not use n8n User Auth, or the page is not the one named. */
export const notSignedIn = (page: string) =>
  `No n8n user signed in on the form page "${page}": with Approver set to who signed in to n8n, the form must use n8n User Auth (Authentication on its form trigger), and Approval Form Page must name the page where the approver decides`;
export const SIGN_NEEDS_KEY = 'Sign Steps needs an RPA Step Signing credential';
/**
 * The execution modes the approval paths run in (n8n 2.45), the only ones Sign Steps signs or records a decision in:
 * 'webhook', the import form's Form Trigger and its later pages (a resumed execution keeps its mode); 'integrated',
 * RPA: Approve by email as a sub-workflow, also after its approval email resumes it. Every other mode is refused: a
 * test run ('manual': the editor, a form's test address, the MCP's test_workflow, where any node's output can be
 * pinned), a retry or an evaluation that replays earlier data, and any mode n8n adds later. Check Only still answers in
 * every mode.
 */
const SIGNING_MODES: readonly string[] = ['webhook', 'integrated'];
/** Why Sign Steps does not sign in this execution, naming its mode. */
export const noSigningIn = (mode: unknown) => {
  const shown = String(mode ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'unknown';
  return `Sign Steps does not sign in ${shown === 'manual' ? 'a test run' : 'this execution'} (execution mode ${shown}): approve on the import form or by email`;
};
/**
 * A workflow with Available in MCP on (n8n's workflow setting availableInMCP) can be changed and run by an agent
 * connected through the n8n MCP, so Sign Steps signs nothing there, in any mode. The approval workflows are hidden from
 * the MCP; a sub-workflow reads its own settings. Check Only still answers.
 */
export const NO_SIGNING_IN_MCP =
  'Sign Steps does not sign in a workflow the n8n MCP can see (Available in MCP is on in its settings): approve on the import form or by email';
/** Steps imported with another Site Login than the one this node signs for (Import Steps names it on the item). The command names no Site Login: the item's name is not put in a command line. */
export const otherSiteLogin = (imported: unknown, own: string | null) => {
  const name = (v: unknown) => `"${String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029"]/g, ' ').trim().slice(0, 80)}"`;
  return `these steps were imported with the RPA Site Login ${name(imported)}, and this node signs for ${own === null ? 'no RPA Site Login' : name(own)}: a bot that runs them with ${name(imported)} would fail script_untrusted. Approve them on the import form of ${name(imported)} (npx n8n-nodes-rpa setup --new-workflow --site-login "<its name>" makes one)`;
};
export const SHOWN_TEXT_CHANGED = 'the evidence, change list or safety line changed after it was reviewed';
export const RECORD_HOLDS_SECRET = 'the Repaired steps contain a credential secret';
export const SAFETY_FLAGS_INCOMPLETE = 'the safety flags do not list every host, form submission, download and pop-up handler the steps have';
export const READ_POSTS_NOT_LISTED = 'the evidence lists read-only requests this Site Login does not allow';
export const FILE_EVIDENCE_MISMATCH = 'the Repaired steps item has file evidence that does not match its steps';
export const EVIDENCE_MALFORMED = 'the Repaired steps item has malformed evidence';
export const CHANGE_LIST_MISMATCH = 'the change list names a step or pop-up handler that is not in the steps';
export const NOT_REPLAYED_EVIDENCE_INVALID = 'the steps were not replayed, so their evidence must be empty (no rows, no total, no file, no read-only requests)';
export const NOT_REPLAYED_NEEDS_WRITE =
  'the evidence line says the steps were not replayed, but they have no submit, download through a form, secret fill or password change: steps without those are replayed at import, so they cannot be signed as not replayed';
export const NOT_REPLAYED_NEEDS_FIRST_VERSION = 'steps that were not replayed must be a first version (no base version) that shows every step';
export const NOT_REPLAYED_CHANGES_MISMATCH = 'the change list does not show every step of the steps, in order, as added';
export const PROVEN_FIRST_VERSION_WRITES =
  'the evidence line says the steps were proven in a fresh browser, but a first version that submits a form, downloads through a form, types a secret or changes a password is never replayed: it must carry the not-replayed evidence line';
export const LEFT_OUT_MALFORMED = 'the left-out steps are not a list of text';
export const DESKTOP_REPAIR_BASE_NOT_NUMBER = 'the base version of repaired desktop steps must be a number';
export const REVIEW_STEPS_CHANGED = 'the steps shown for approval are not the steps to sign: import the steps again';
export const CHOICES_DESKTOP = 'Optional Groups and Allowed Requests apply to browser steps only: clear them for desktop steps.';
export const PARTLY_EVIDENCE_INVALID =
  'the evidence says the test run stopped after it blocked a request, but it is not shaped as an import makes it (a first version, no rows or files, the step it stopped at, and a blocked request at or before it)';
export const RESIGN_NEEDS_KEY_PAIR = 'Re-Sign an Approval needs an RPA Step Signing credential with Key Type Ed25519: an HMAC key cannot re-sign';
export const RESIGN_NEEDS_VERIFY =
  'Re-Sign an Approval needs an RPA Step Verification credential: its Legacy HMAC Key checks a 0.2 approval, its public keys an approval made on another n8n instance, and only a row that verifies with it is re-signed';
export const RESIGN_NOT_CONFIRMED = 'the re-signing was not confirmed (Approved is off): nothing was re-signed';
export const RESIGN_NOT_ACTIVE = 'the row is not active: only an active row is re-signed';
export const RESIGN_DOES_NOT_VERIFY =
  "the row's 0.2 approval does not verify with this node's RPA Step Verification (its Legacy HMAC Key, Revoked Versions and acceptHmacUntil) and RPA Site Login, as a run checks it: it is not re-signed";
export const RESIGN_NOT_ELSEWHERE =
  "the row's key-pair approval is not one made on another n8n instance that verifies with this node's RPA Step Verification (its public keys this instance trusts, Revoked Versions) for these steps, unexpired: it is not re-signed";
/**
 * A key-pair approval made on another instance with another key than this node's RPA Step Signing: re-signing changes
 * only the instance binding, never moves an approval from one key to another.
 */
export const resignOtherKey = (fingerprint: string): string =>
  `the row's approval was made with another key pair (fingerprint ${fingerprint.slice(0, 16)}...) than this node's RPA Step Signing: only an approval of the same key pair is re-signed; approve the steps again here`;
const HMAC_SIGNATURE = /^[0-9a-f]{64}$/;
/**
 * The AI choices of a re-signed 0.2 approval, whatever this node's AI Repair and Pictures say: a 0.2 approval bound
 * neither, and runs repaired with AI, so repair stays allowed; pictures are new, and only a fresh approval grants them.
 */
export const RESIGNED_AI: Readonly<{ repair: boolean; pictures: boolean }> = Object.freeze({ repair: true, pictures: false });
/** Site Login secrets shorter than this are not looked for in records (the engine's MIN_SECRET_LEN_FOR_LITERAL_CHECK). */
const MIN_SECRET_LEN = 4;

/** A Repaired steps item as read from the input (no field trusted yet; the digest check covers them). */
export interface ParsedProposal {
  name: string | null;
  baseVersion: number | null;
  version: number | null;
  steps: unknown;
  hash: string;
  digest: string;
  evidence: Proposal['evidence'];
  changes: IntentChange[];
  safetyFlags: string[];
  shownText: { evidenceLine?: unknown; changeList?: unknown; safetyLine?: unknown };
  /** The steps an import left out (absent on items that have none, and on every item made before the field existed). */
  leftOut: unknown;
  /** The shown text of `leftOut` (format.ts leftOutList). */
  leftOutList: unknown;
}

const wholeNumber = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : Number.NaN;
  return Number.isInteger(n) ? n : null;
};

/** JSON text → value once; anything else (or text that is not JSON) is returned as is for the engine to refuse. */
function parseOnce(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v) as unknown;
  } catch {
    parsed = v;
  }
  return parsed;
}

/** The incoming item's JSON → the fields the digest covers, plus the three lines the reviewer read. */
export function parseRepairedSteps(json: IDataObject): ParsedProposal {
  return {
    name: typeof json.name === 'string' && json.name.trim() ? json.name : null,
    baseVersion: json.baseVersion === null || json.baseVersion === undefined ? null : wholeNumber(json.baseVersion),
    version: wholeNumber(json.version),
    steps: parseOnce(json.steps),
    hash: typeof json.hash === 'string' ? json.hash : '',
    digest: typeof json.digest === 'string' && json.digest.trim() ? json.digest : '',
    // Passed through as given: a changed or malformed value fails the digest check in engine.signSteps.
    evidence: (isObject(json.evidence) ? json.evidence : { count: 0, total: null, diff: { missing: [], extra: [] } }) as unknown as Proposal['evidence'],
    changes: (Array.isArray(json.changes) ? json.changes : []) as unknown as IntentChange[],
    safetyFlags: Array.isArray(json.safetyFlags) ? json.safetyFlags.map(String) : [],
    shownText: { evidenceLine: json.evidenceLine, changeList: json.changeList, safetyLine: json.safetyLine },
    leftOut: json.leftOut,
    leftOutList: json.leftOutList,
  };
}

/**
 * Why the item's left-out steps cannot be signed, or undefined. When the item has `leftOut` (a non-empty list of text;
 * the digest covers it), the shown `leftOutList` must be its formatting; without it, there must be no shown list. So a
 * list removed or edited after the email was made is refused, as long as the digest was not recomputed.
 */
function leftOutProblem(p: ParsedProposal): string | undefined {
  if (p.leftOut === undefined) return p.leftOutList === undefined || p.leftOutList === '' ? undefined : SHOWN_TEXT_CHANGED;
  if (!Array.isArray(p.leftOut) || p.leftOut.length === 0 || !p.leftOut.every((l) => typeof l === 'string')) return LEFT_OUT_MALFORMED;
  return p.leftOutList === leftOutList({ leftOut: p.leftOut as string[] }) ? undefined : SHOWN_TEXT_CHANGED;
}

/** True when a line the item carries differs from the recomputed one. A body too malformed to format is left to the digest check. */
function shownTextChanged(engine: Engine, p: Proposal | DesktopProposal, shown: ParsedProposal['shownText']): boolean {
  /** The plain-English lines a reviewer reads, recomputed from the fields the digest covers. */
  type Any = Proposal | DesktopProposal;
  const formats: Record<keyof ParsedProposal['shownText'], (p: Any) => string> = { evidenceLine: (q) => evidenceLine(q, engine), changeList, safetyLine };
  for (const [name, format] of Object.entries(formats) as [keyof typeof formats, (p: Any) => string][]) {
    const value = shown[name];
    if (value === undefined) continue;
    // A desktop item's evidence line names where its steps came from, which the evidence does not record: any of them passes.
    // An AI repair's line is rebuilt from its proof instead, so an import's line never stands for a repair.
    if (name === 'evidenceLine' && isDesktopProposal(p) && desktopRepairProof(p) === undefined && typeof value === 'string' && DESKTOP_EVIDENCE_LINES.includes(value)) continue;
    // Browser steps that were not replayed: signOne checks the conditions under which this line may stand.
    if (name === 'evidenceLine' && !isDesktopProposal(p) && value === NOT_REPLAYED_EVIDENCE_LINE) continue;
    let expected: string | undefined;
    try {
      expected = format(p);
    } catch {
      expected = undefined;
    }
    // An item made before 0.3.0 wrote "1 rows": the same line otherwise.
    if (expected !== undefined && value !== expected && !(name === 'evidenceLine' && value === evidenceLineBefore030(expected))) return true;
  }
  return false;
}

/** A variable's start value, which the import knows and the item does not record: shown only, never compared. */
const STARTS_AS = /^(variable [A-Za-z_][A-Za-z0-9_]*), starts as [\s\S]*$/;

/** True when an entry of the item's `reviewSteps` says what the rebuilt entry says (see reviewStepsProblem). */
function sameReviewStep(shown: unknown, built: ReviewStep): boolean {
  if (!isObject(shown) || shown.text !== built.text || !Array.isArray(shown.marks)) return false;
  // The author's description beside the sentence: there exactly when the rebuilt step has one, and the same text. An
  // item made before the description had its own field carries it inside `text`, which then differs: it is refused,
  // so nothing is signed that a person saw worded another way.
  if (shown.describedAs !== built.describedAs) return false;
  // Shown quietly only when the rebuilt step is quiet too. An item made before the mark existed has none: its page and
  // emails showed every description as a warning, which says more, never less, than the rebuilt one.
  if (shown.quiet !== undefined && !(shown.quiet === true && built.quiet === true)) return false;
  // Labelled as the AI's only on a step the change list names as added or changed (modelSteps): Sign Steps does not know
  // whether a model wrote the steps, so an item without the label (an import, or one made before it existed) signs too.
  if (shown.byAi !== undefined && !(shown.byAi === true && built.byAi === true)) return false;
  const marks = shown.marks.map((m) => (typeof m === 'string' ? m.replace(STARTS_AS, '$1') : m));
  // The position mark (a step that finds its control by its row or place) is the last mark. An item made before it
  // existed shows none: it signs as before, as an item without reviewSteps does. A mark that is shown must be the one
  // the step gets.
  const same = (want: readonly string[]) => marks.length === want.length && marks.every((m, i) => m === want[i]);
  if (!same(built.marks) && !same(built.marks.filter((m) => !POSITION_MARKS.includes(m)))) return false;
  // Only a step the import may add (a wait for a window, a returned file) may be shown as added.
  if (shown.added !== undefined && !(shown.added === true && built.added === true)) return false;
  if (shown.each === undefined && built.each === undefined) return true;
  return Array.isArray(shown.each) && built.each !== undefined && shown.each.length === built.each.length && shown.each.every((e, i) => sameReviewStep(e, built.each![i]));
}

/**
 * Why the steps the review page and the approval email showed (`reviewSteps`, shown only and outside the digest) cannot
 * stand for the steps to sign, or undefined. Each sentence is rebuilt from the item's own steps with the function the
 * import used, entry by entry (a paginate's inner lines too), with the marks: the variables (secret ones as the item's
 * `secretVariables` name them on desktop steps, from the step on browser steps), a returned file, a read's output, a
 * sign-in, and "added" only on a step the import may add. A start value is not recorded on the item and is not compared.
 * A label that says the AI wrote a description is allowed only on a step the change list names (modelSteps). An item
 * without `reviewSteps` (one made before Run Steps added them) is signed as before.
 */
function reviewStepsProblem(engine: Engine, p: ParsedProposal, json: IDataObject): string | undefined {
  const shown = json.reviewSteps;
  if (shown === undefined) return undefined;
  const steps = isObject(p.steps) ? p.steps.steps : undefined;
  if (!Array.isArray(shown) || !Array.isArray(steps)) return REVIEW_STEPS_CHANGED;
  let built: ReviewStep[];
  try {
    const secretVariables = Array.isArray(json.secretVariables) ? json.secretVariables.filter((v): v is string => typeof v === 'string') : [];
    built = engine.isDesktopDocument(p.steps)
      ? reviewSteps(steps, { desktop: true, secretVariables, added: importAddedSteps(steps as never), rowWords: engine.rowTargetWords })
      : reviewSteps(steps, {
        desktop: false, shownUrl: engine.shownUrl, startUrl: isObject(p.steps) && typeof p.steps.startUrl === 'string' ? p.steps.startUrl : undefined,
        byAi: modelSteps(engine, steps, p.changes.map((c) => ({ was: typeof c.was === 'string' ? c.was : null, now: typeof c.now === 'string' ? c.now : null }))),
      });
  } catch {
    return REVIEW_STEPS_CHANGED;
  }
  return shown.length === built.length && shown.every((e, i) => sameReviewStep(e, built[i])) ? undefined : REVIEW_STEPS_CHANGED;
}

/**
 * Why the change list the approval emails showed (`reviewChanges`, shown only and outside the digest) cannot stand for
 * the item's change list, or undefined: it is built again from the item's steps and change list (format.ts
 * reviewChanges) and must be the same. An item without it is signed as before.
 */
function reviewChangesProblem(engine: Engine, p: ParsedProposal, json: IDataObject): string | undefined {
  if (json.reviewChanges === undefined) return undefined;
  const doc = isObject(p.steps) ? p.steps : undefined;
  if (!doc || !Array.isArray(doc.steps) || engine.isDesktopDocument(doc)) return REVIEW_STEPS_CHANGED;
  let built: string;
  try {
    const changes = p.changes.map((c) => ({ was: typeof c.was === 'string' ? c.was : null, now: typeof c.now === 'string' ? c.now : null }));
    built = engine.canonicalize(reviewChanges(engine, doc.steps, changes, { shownUrl: engine.shownUrl, startUrl: typeof doc.startUrl === 'string' ? doc.startUrl : undefined }));
    return engine.canonicalize(json.reviewChanges) === built ? undefined : REVIEW_STEPS_CHANGED;
  } catch {
    return REVIEW_STEPS_CHANGED;
  }
}

/** Hosts of the absolute http(s) gotos, paginate bodies included. */
function absoluteGotoHosts(steps: Step[]): string[] {
  const hosts: string[] = [];
  for (const s of steps) {
    if ('goto' in s && URL.canParse(s.goto)) {
      const u = new URL(s.goto);
      if (u.protocol === 'http:' || u.protocol === 'https:') hosts.push(u.host);
    }
    if ('paginate' in s) hosts.push(...absoluteGotoHosts(s.paginate.each));
  }
  return hosts;
}

type PolicyResult = { ok: true; policy: PortalPolicy } | { ok: false; reason: string };

/**
 * The policy the run will use: the Site Login's when attached. Otherwise it is derived from the
 * steps: the normalised start host plus the hosts of the steps' absolute gotos. Those hosts all
 * appear as safety flags the reviewer saw. The run's own policy re-validates the steps at load.
 * A declared submit or download through a form is judged by the rule Run Steps applies with the same credentials
 * (engine effectivePolicy): with a Site Login, only the forms it lists; without one, the declared targets on those hosts.
 * Import Steps checks steps it does not run against this same policy.
 */
export function signingPolicy(engine: Pick<Engine, 'effectivePolicy'>, script: Script, siteLogin: SiteLogin | undefined): PolicyResult {
  let result: PolicyResult;
  try {
    if (siteLogin) {
      // As Run Steps with this Site Login and signed steps: the listed forms the steps declare, and the steps' allowed
      // requests on its sites unless its Approvers May Allow Requests is off.
      const policy = policyFor({ siteLogin, allowedHosts: [], allowPrivateNetwork: false, operation: 'signSteps' });
      result = { ok: true, policy: engine.effectivePolicy(policy, script, { signed: true, hasSecrets: true }) };
    } else {
      const start = checkUrl(script.startUrl);
      const others = [...new Set(absoluteGotoHosts(script.steps).filter((h) => h !== start.host))];
      const policy = policyFor({ url: start.href, allowedHosts: others, allowPrivateNetwork: false, operation: 'signSteps' });
      // As Run Steps without a Site Login: signed steps, no secrets, the declared targets on a navigation host.
      const { allowedSubmits } = engine.effectivePolicy({ ...policy, submitsFromSteps: true }, script, { signed: true, hasSecrets: false });
      result = { ok: true, policy: { ...policy, allowedSubmits } };
    }
  } catch (error) {
    result = { ok: false, reason: errorMessage(error) };
  }
  return result;
}

type SignOutcome =
  /** keyFingerprint: of the key pair that signed (none for an HMAC key or a rejection's record). */
  | { kind: 'record'; record: StepsRecord; keyFingerprint?: string }
  | { kind: 'error'; item: INodeExecutionData; error: NodeOperationError };

function refusal(ctx: NodeContext, i: number, reasons: string[], name: string | null, version: number | null): SignOutcome {
  const message = `Sign Steps refused: ${reasons.join('; ')}`;
  const error = new NodeOperationError(ctx.getNode(), message, { itemIndex: i, description: 'Nothing was signed. Fix the reasons, or reject the Repaired steps.' });
  error.message = message;
  Object.assign(error.context, { code: null, reasons, name, version });
  return { kind: 'error', item: { json: errorJson(message, message, { code: null, reasons, name, version }), pairedItem: [{ item: i }] }, error };
}

/**
 * The digest is an unkeyed hash over fields the item carries, so a crafted item can carry a matching digest and
 * flags that hide a host. The flags are therefore recomputed from the steps, as Run Steps computes them
 * (fullSafetyFlags): the count-unverified flag from the evidence, extract-fields-dropped (which needs the base steps)
 * from the item. The item's flags must be the same set, and its safety line the formatting of the recomputed list.
 * Returns the refusal reason, or undefined.
 */
function safetyFlagsProblem(engine: Engine, script: Script, p: ParsedProposal, notReplayed: boolean): string | undefined {
  let expected: string[];
  try {
    expected = fullSafetyFlags(engine, script, notReplayed
      ? { unverifiedCount: false, fieldsDropped: false, notReplayed: true }
      // The page states no total: the count is unverified, unless the evidence is a proven file (checked by
      // fileEvidenceProblem before this) or files that pass the engine's rule, which allows no extract step.
      : { unverifiedCount: p.evidence.total === null && !p.evidence.file && !(filesEvidenceGiven(p) && filesEvidenceProblemOf(engine, p) === undefined && !engine.flattenSteps(script.steps).some((s) => 'extract' in s || 'extractTable' in s)),
        fieldsDropped: p.safetyFlags.includes(engine.EXTRACT_FIELDS_DROPPED) });
  } catch (error) {
    return errorMessage(error);
  }
  const given = new Set(p.safetyFlags);
  if (given.size !== p.safetyFlags.length || given.size !== expected.length || expected.some((f) => !given.has(f))) return SAFETY_FLAGS_INCOMPLETE;
  if (p.shownText.safetyLine !== safetyLine({ safetyFlags: expected } as Proposal)) return SHOWN_TEXT_CHANGED;
  return undefined;
}

/**
 * True when the evidence's read-only requests are not all among the Site Login's own (none without a Site Login). Absent is fine.
 * A label the engine masked (a Site Login secret inside a listed path shows as `[secret]`) never equals the credential's
 * entry, so it is refused with READ_POSTS_NOT_LISTED: fails closed, on purpose.
 */
function readPostsProblem(listed: unknown, siteLogin: SiteLogin | undefined): boolean {
  if (listed === undefined) return false;
  if (!Array.isArray(listed) || !listed.every((e) => typeof e === 'string')) return true;
  const allowed = new Set((siteLogin?.policy.readPosts ?? []).map(readPostLabelLocal));
  return listed.some((e: string) => !allowed.has(e));
}

const MAX_EVIDENCE_TEXT = 200;
/** Control (Cc) and format (Cf, bidi overrides such as U+202E included) characters, and the line and paragraph separators. */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const plainText = (v: unknown): boolean => typeof v === 'string' && v.length <= MAX_EVIDENCE_TEXT && !UNSHOWABLE.test(v);
const wholeOrNull = (v: unknown, orNull: boolean): boolean => (orNull && v === null) || (typeof v === 'number' && Number.isInteger(v) && v >= 0);
const strings = (v: unknown): boolean => Array.isArray(v) && v.every((e) => typeof e === 'string');

/**
 * True when the evidence is not shaped as the engine writes it: `count` a whole number from 0, `total` one or null, and
 * `diff` two lists of text. The evidence line prints them, so a text total could add a line to the approval text.
 */
function malformedEvidence(e: unknown): boolean {
  if (!isObject(e)) return true;
  return !(wholeOrNull(e.count, false) && wholeOrNull(e.total, true) && isObject(e.diff) && strings(e.diff.missing) && strings(e.diff.extra));
}

/** Not-replayed evidence is exactly empty: no rows, no total, no file, no read-only requests, an empty diff. */
function notReplayedEvidenceProblem(e: Proposal['evidence']): boolean {
  return e.count !== 0 || e.total !== null || e.file !== undefined || e.files !== undefined || e.screenshots !== undefined || e.readPosts !== undefined
    || e.blocked !== undefined || e.blockedMore !== undefined || e.stoppedAt !== undefined || e.diff.missing.length !== 0 || e.diff.extra.length !== 0;
}

/** A blocked request as the import writes it: a step of the steps (from 1), a method, a host and a path, all plain text. */
function malformedBlocked(blocked: unknown, steps: number, more?: unknown): boolean {
  if (blocked === undefined) return more !== undefined;
  // "and N more" only past a full list of 50.
  if (more !== undefined && !(typeof more === 'number' && Number.isInteger(more) && more >= 1 && Array.isArray(blocked) && blocked.length === 50)) return true;
  if (!Array.isArray(blocked) || blocked.length === 0 || blocked.length > 50) return true;
  return blocked.some((f) => !isObject(f) || Object.keys(f).some((k) => !['step', 'method', 'host', 'path'].includes(k))
    || !(typeof f.step === 'number' && Number.isInteger(f.step) && f.step >= 1 && f.step <= steps)
    || !(typeof f.method === 'string' && /^[A-Z]{1,16}$/.test(f.method)) || !plainText(f.host) || !plainText(f.path));
}

/**
 * Partly replayed evidence (the import's test run stopped after it blocked a write): a first version, nothing proven (no
 * rows, total, file, read-only requests or diff), the step it stopped at among the steps, and a blocked request at or
 * before it. True when it is not shaped so.
 */
function partlyEvidenceProblem(engine: Pick<Engine, 'allowableFound'>, p: ParsedProposal, steps: number): boolean {
  const e = p.evidence;
  if (p.baseVersion !== null) return true;
  if (e.count !== 0 || e.total !== null || e.file !== undefined || e.files !== undefined || e.screenshots !== undefined || e.readPosts !== undefined) return true;
  if (e.diff.missing.length !== 0 || e.diff.extra.length !== 0) return true;
  const at = e.stoppedAt;
  if (!(typeof at === 'number' && Number.isInteger(at) && at >= 1 && at <= steps)) return true;
  if (!Array.isArray(e.blocked) || malformedBlocked(e.blocked, steps)) return true;
  // The stop must be a request the approver may allow, at the step the run stopped at: never a GET, a masked address,
  // a sign-in's or a paginate's post (engine allowableFound, the rule the import applies).
  const list = (p.steps as Script).steps;
  return !e.blocked.some((f) => f.step === at && engine.allowableFound(list, f));
}

/** Whether a download check can tell the right file from the wrong one: it sets `name` or `columns` (the engine's rule). */
const namesFile = (check: unknown): boolean => isObject(check) && (check.name !== undefined || check.columns !== undefined);

/** A MIME type as the engine's sniffMime writes it: type/subtype of lowercase letters, digits, dot, plus and hyphen. */
const MIME_SHAPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;

/** True when the evidence's file is not shaped as the engine writes it (strings without control characters, whole counts). */
function malformedFile(f: unknown): boolean {
  if (!isObject(f)) return true;
  return !(
    plainText(f.fileName) && plainText(f.mimeType) && MIME_SHAPE.test(f.mimeType as string) && wholeOrNull(f.bytes, false) && wholeOrNull(f.rows, true)
    && (f.columns === null || strings(f.columns))
  );
}

/**
 * True when file evidence and the steps do not go together: file evidence needs a well-formed file, a file document
 * (isFileDocument) and a download check that sets `name` or `columns`, as repair requires; without it, the steps must
 * have no download step. null counts as absent. Steps that are not a document are left to the later checks.
 */
function fileEvidenceProblem(engine: Engine, p: ParsedProposal): boolean {
  const steps = isObject(p.steps) ? p.steps.steps : Array.isArray(p.steps) ? p.steps : undefined;
  if (!Array.isArray(steps)) return false;
  const file = isObject(p.evidence) ? p.evidence.file : undefined;
  // Several files or a screenshot: exactly the engine's own rule for what the import's proof may show (one function).
  if (filesEvidenceGiven(p)) return (file !== undefined && file !== null) || filesEvidenceProblemOf(engine, p) !== undefined;
  try {
    if (file === undefined || file === null) return hasDownloadStep(steps as Step[]);
    // The file's name as a download gets it (sanitizeFileName gives it back unchanged): no "; " can cut the line short.
    if (malformedFile(file) || engine.sanitizeFileName(String((file as { fileName?: unknown }).fileName)) !== (file as { fileName?: unknown }).fileName) return true;
    if (!isFileDocument(steps as Step[])) return true;
    const download = (steps as Step[]).find((s): s is Extract<Step, { download: unknown }> => 'download' in s);
    return !namesFile(download?.download.check);
  } catch {
    return false;
  }
}

/** Whether the item carries evidence of several files or a screenshot (either list, whatever its shape). */
const filesEvidenceGiven = (p: ParsedProposal): boolean => isObject(p.evidence) && (p.evidence.files !== undefined || p.evidence.screenshots !== undefined);
/** The engine's filesEvidenceProblem for the item's steps and lists: a reason, or undefined when they go together. */
function filesEvidenceProblemOf(engine: Engine, p: ParsedProposal): string | undefined {
  const e = p.evidence as unknown as { files?: unknown; screenshots?: unknown };
  try {
    return engine.filesEvidenceProblem(p.steps, e.files, e.screenshots);
  } catch {
    return 'the evidence could not be checked';
  }
}

/** `leftOut` for the proposal the digest is checked over: only when the item has it (leftOutProblem checked its shape). */
const leftOutOf = (p: ParsedProposal): { leftOut?: string[] } => (p.leftOut === undefined ? {} : { leftOut: p.leftOut as string[] });

/** True when the item's change list is exactly `expected`: the same entries, in order. Entries are untrusted. */
function changesExactly(changes: readonly unknown[], expected: IntentChange[]): boolean {
  return changes.length === expected.length && changes.every((c, i) => {
    const e = c as { was?: unknown; now?: unknown } | null;
    return e !== null && typeof e === 'object' && e.was === expected[i].was && e.now === expected[i].now;
  });
}

/** True when `hash` is the hash of `steps`. Steps the engine cannot hash (missing, undefined inside) never match. */
function hashMatches(engine: Engine, steps: unknown, hash: string): boolean {
  let matches: boolean;
  try {
    matches = hash !== '' && steps !== undefined && engine.scriptHash(steps) === hash;
  } catch {
    matches = false;
  }
  return matches;
}

/**
 * The email of the n8n user who submitted the form page `page` in this execution, or '' when there is none. n8n's Form
 * node puts the signed-in submitter in that page's output as `user` ({ id, email, firstName, lastName }), written after
 * the page's fields, so no form field can stand in for it. Anything else there (no page run, no `user`, a `user` without
 * an id and an email as text) is no one.
 */
function formSubmitter(ctx: NodeContext, page: string, i: number): string {
  let user: unknown;
  try {
    user = ctx.evaluateExpression(`{{ $(${JSON.stringify(page)}).first().json.user }}`, i);
  } catch {
    return '';
  }
  if (!isObject(user) || typeof user.id !== 'string' || !user.id.trim() || typeof user.email !== 'string') return '';
  return user.email.trim();
}

/**
 * How this node signs, from its RPA Step Signing credential (stepSigningConfig): an HMAC (0.2) credential signs
 * pw-steps/2 with its Signing Key; an Ed25519 one signs pw-steps/3, bound to this n8n instance, lasting the instance
 * policy's maxApprovalDays (MAX_APPROVAL_DAYS without one), with the approver's AI Repair and Pictures from the review
 * page (an answer that is not a yes or a no is a no).
 */
async function approvalSigner(ctx: NodeContext, engine: Engine, i: number): Promise<StepSigner> {
  const signing = stepSigningConfig(await ctx.getCredentials(CREDENTIALS.signing, i), engine);
  if (signing.keyType === 'hmac') return signing.secretKey;
  const days = approvalDaysFor(await executionPolicy(ctx)) ?? engine.MAX_APPROVAL_DAYS;
  const ai = {
    repair: asBoolean(ctx.getNodeParameter('aiRepairAllowed', i, true), false),
    pictures: asBoolean(ctx.getNodeParameter('picturesAllowed', i, false), false),
  };
  return { kid: signing.kid, key: signing.key, instance: ctx.getInstanceId(), days, ai };
}

/**
 * What every signing path checks first, and who approves: the execution mode, a workflow the MCP cannot see, an RPA
 * Step Signing credential, the literal Approver Allowlist, and the approver (who signed in on the approval form page,
 * or Approved By). Throws ConfigError.
 */
function readApprover(ctx: NodeContext, i: number): { approverId: string; signInPage: string | undefined; allowlist: string[] } {
  const mode = ctx.getMode();
  if (!SIGNING_MODES.includes(mode)) throw new ConfigError(noSigningIn(mode));
  // Fails closed: an n8n that cannot say whether the MCP sees the workflow is treated as one where it does.
  if (typeof ctx.getWorkflowSettings !== 'function' || ctx.getWorkflowSettings().availableInMCP === true) throw new ConfigError(NO_SIGNING_IN_MCP);
  // n8n cannot make a credential required for one operation only: checked here.
  if (credentialId(ctx, CREDENTIALS.signing) === undefined) throw new ConfigError(SIGN_NEEDS_KEY);
  // Who may approve is part of the security configuration: never taken from the incoming data.
  // No address contains "{{". Not literalString: that also refuses a raw object or boolean, which is read as text here.
  literalRaw(ctx, 'approverAllowlist', 'Approver Allowlist');
  // Read here, inside the caller's try: a parameter whose expression fails is a configuration error item, never a raw throw.
  const listed = splitList(asString(ctx.getNodeParameter('approverAllowlist', i, '')));
  const allowlist = listed.map((a) => a.toLowerCase());
  const approverFrom = asString(ctx.getNodeParameter('approverFrom', i, 'approvedBy'));
  if (approverFrom === 'formSignIn') {
    // Which page is the approval is part of the security configuration: a literal, like the allowlist.
    literalRaw(ctx, 'approvalFormPage', 'Approval Form Page');
    const signInPage = asString(ctx.getNodeParameter('approvalFormPage', i, 'Review and approve')).trim();
    if (!signInPage || /[{}]/.test(signInPage)) throw new ConfigError(APPROVAL_FORM_PAGE_INVALID);
    // The person n8n signed in, never a typed or mapped value: no default from the allowlist, and Approved By is not read.
    return { approverId: formSubmitter(ctx, signInPage, i), signInPage, allowlist };
  }
  if (approverFrom !== 'approvedBy') throw new ConfigError(APPROVER_FROM_UNKNOWN);
  let approverId = asString(ctx.getNodeParameter('approverId', i, '')).trim();
  // The approver typed once: with one address on the (literal) allowlist, an empty Approved By is that address, as
  // the allowlist spells it. Any Approved By that is given must still be on the allowlist (approverProblem).
  if (!approverId && new Set(allowlist).size === 1) approverId = listed[0];
  return { approverId, signInPage: undefined, allowlist };
}

/** Why the approver may not approve here, or undefined. */
function approverProblem(approverId: string, signInPage: string | undefined, allowlist: string[]): string | undefined {
  if (signInPage !== undefined) {
    if (!approverId) return notSignedIn(signInPage);
    if (!allowlist.includes(approverId.toLowerCase())) return SIGNED_IN_NOT_ALLOWED;
  }
  if (!approverId && allowlist.length > 1) return APPROVER_NEEDED;
  if (!approverId || !allowlist.includes(approverId.toLowerCase())) return APPROVER_NOT_ALLOWED;
  return undefined;
}

/**
 * A row re-signed with the key pair: what the steps table's row gets (its signature), and what the page shows. A 0.2
 * approval has migratedFrom; one made on another n8n instance has reboundFrom, that instance's id.
 */
export interface ResignedRow {
  id: unknown;
  name: string;
  version: number;
  signature: string;
  approvedBy: string;
  migratedFrom?: 'pw-steps/2';
  reboundFrom?: string;
  resignedBy: string;
}

/**
 * Re-Sign an Approval: an active row whose approval verifies, but not for this n8n as it is, gets a key-pair approval
 * (pw-steps/3) of the same steps, name, version and approver. The steps are the row's own, parsed once and never
 * rewritten: only the signature changes. Approved is the confirmation; who confirms must be on the Approver Allowlist,
 * as to approve, and is the output's resignedBy (not in the statement or the row). Two kinds:
 * - an HMAC (pw-steps/2) approval that verifies exactly as a run checks it with this node's RPA Step Verification and
 *   Site Login (checkOne): signed with migratedFrom and the AI choices RESIGNED_AI (never this node's);
 * - a key-pair approval made on another n8n instance (a restore to a new database, steps brought over from an n8n with
 *   the same key pair) that verifies with this node's RPA Step Verification as a run here would, but for its instance
 *   (engine approvalFromElsewhere): signed for this instance and this node's Site Login, with `rebound` (the source
 *   approval), its approver and AI choices, and an expiry no later than its own. Its steps must pass this node's Site
 *   Login as an approval's do (signingPolicy). Nothing re-binds an approval of this instance to another Site Login.
 */
async function resignOne(
  ctx: NodeContext, engine: Engine, i: number, json: IDataObject, at: Date,
): Promise<{ kind: 'resigned'; row: ResignedRow; hash: string; keyFingerprint: string; rebound?: { from: string; to: string; keyFingerprint: string } } | Extract<SignOutcome, { kind: 'error' }>> {
  const paired: IPairedItemData[] = [{ item: i }];
  let key: Exclude<StepSigner, string>;
  let approverId: string;
  let signInPage: string | undefined;
  let allowlist: string[];
  let approved: boolean;
  try {
    literalRaw(ctx, 'resignHmac', 'Re-Sign an Approval');
    ({ approverId, signInPage, allowlist } = readApprover(ctx, i));
    approved = asBoolean(ctx.getNodeParameter('approved', i, false), false);
    if (credentialId(ctx, STEP_VERIFY_CREDENTIAL) === undefined) throw new ConfigError(RESIGN_NEEDS_VERIFY);
    const signer = await approvalSigner(ctx, engine, i);
    if (typeof signer === 'string') throw new ConfigError(RESIGN_NEEDS_KEY_PAIR);
    // Never this node's AI Repair and Pictures: a re-signed approval grants nothing the one it carries over did not.
    key = { ...signer, ai: { ...RESIGNED_AI } };
  } catch (error) {
    const message = errorMessage(error);
    return { kind: 'error', item: configErrorItem(message, null, paired), error: configNodeError(ctx.getNode(), message, i) };
  }
  const name = typeof json.name === 'string' ? json.name : null;
  const version = wholeNumber(json.version);
  const refuse = (reason: string) => refusal(ctx, i, [reason], name, version) as Extract<SignOutcome, { kind: 'error' }>;
  const notAllowed = approverProblem(approverId, signInPage, allowlist);
  if (notAllowed) return refuse(notAllowed);
  if (!approved) return refuse(RESIGN_NOT_CONFIRMED);
  if (json.status !== 'active') return refuse(RESIGN_NOT_ACTIVE);
  const signature = typeof json.signature === 'string' ? json.signature.trim() : '';
  if (engine.isKeyPairSignature(signature)) return rebindOne(ctx, engine, i, json, at, { key, approverId, refuse });
  if (!HMAC_SIGNATURE.test(signature)) return refuse(RESIGN_DOES_NOT_VERIFY);
  // The same check as Check Only, with this node's RPA Step Verification: never the HMAC key of RPA Step Signing.
  const check = await checkOne(ctx, engine, i, json, at);
  if (check.approvedVersion?.signatureFits !== true || name === null || version === null) return refuse(RESIGN_DOES_NOT_VERIFY);
  const steps = parseOnce(json.steps);
  const siteLoginId = engine.isDesktopDocument(steps) ? undefined : credentialId(ctx, CREDENTIALS.siteLogin) || undefined;
  const approvedBy = asString(json.approvedBy).trim();
  let signed: { signature: string };
  let hash: string;
  try {
    signed = engine.signApproval(steps, key, { approvedBy, ...(siteLoginId ? { siteLoginId } : {}), at, migratedFrom: engine.MAC_DOMAIN });
    hash = engine.scriptHash(steps);
  } catch (error) {
    return refuse(errorMessage(error));
  }
  return {
    kind: 'resigned', row: { id: json.id, name, version, signature: signed.signature, approvedBy, migratedFrom: engine.MAC_DOMAIN, resignedBy: approverId },
    hash, keyFingerprint: key.key.fingerprint,
  };
}

/**
 * Re-Sign an Approval, a key-pair approval made on another n8n instance (resignOne). The keys are those a run here
 * checks with (approvalKeysFor: this node's RPA Step Verification, the policy's trusted keys, this instance, Revoked
 * Versions); the row's name and version columns must be its steps', as a run reads them. The source approval must be
 * of this node's own key pair (RPA Step Signing): another trusted key's is refused (resignOtherKey).
 */
async function rebindOne(
  ctx: NodeContext, engine: Engine, i: number, json: IDataObject, at: Date,
  o: { key: Exclude<StepSigner, string>; approverId: string; refuse: (reason: string) => Extract<SignOutcome, { kind: 'error' }> },
): Promise<{ kind: 'resigned'; row: ResignedRow; hash: string; keyFingerprint: string; rebound: { from: string; to: string; keyFingerprint: string } } | Extract<SignOutcome, { kind: 'error' }>> {
  const { refuse } = o;
  const signature = String(json.signature).trim();
  const steps = parseOnce(json.steps);
  const desktop = engine.isDesktopDocument(steps);
  const siteLoginId = desktop ? undefined : credentialId(ctx, CREDENTIALS.siteLogin) || undefined;
  let source: ReturnType<Engine['approvalFromElsewhere']>;
  let siteLogin: SiteLogin | undefined;
  try {
    const { keyFromSigning: _k, key: _h, ...keys } = await approvalKeysFor(ctx, engine, i, signature, steps);
    source = engine.approvalFromElsewhere(steps, { required: true, signature, ...keys, expect: siteLoginId ? { siteLoginId } : {} }, at);
    if (siteLoginId !== undefined) siteLogin = siteLoginConfig(await siteLoginData(ctx, i), { loginOptional: true });
  } catch (error) {
    return refuse(errorMessage(error));
  }
  const doc = isObject(steps) ? steps : {};
  const sameRow = doc.name === json.name && doc.version === wholeNumber(json.version);
  if (!source || !sameRow) return refuse(RESIGN_NOT_ELSEWHERE);
  // Only the instance binding changes: an approval of another trusted key is never carried over to this node's key,
  // which would keep it alive after that key is taken out of the trusted keys.
  if (source.fingerprint !== o.key.key.fingerprint) return refuse(resignOtherKey(source.fingerprint));
  const s = source.statement;
  // As an approval's: browser steps must keep to this node's Site Login (or, without one, to their own start).
  if (!desktop) {
    let script: Script;
    try {
      script = engine.parseScript(steps);
    } catch (error) {
      return refuse(errorMessage(error));
    }
    const allowed = signingPolicy(engine, script, siteLogin);
    if (!allowed.ok) return refuse(allowed.reason);
    const violations = engine.validateScript(script, { policy: allowed.policy, secrets: siteLogin?.secrets, mode: 'load' }).violations;
    if (violations.length) return refuse(engine.createMasker([siteLogin?.secrets?.username, siteLogin?.secrets?.password, siteLogin?.secrets?.totpSecret]).mask(violations.join('; ')));
  }
  let signed: { signature: string };
  try {
    // Its own approver and AI choices, never this node's; no later expiry than its own.
    signed = engine.signApproval(steps, { ...o.key, ai: { ...s.ai } }, { approvedBy: s.by, ...(siteLoginId ? { siteLoginId } : {}), at, rebound: source, notAfter: s.exp });
  } catch (error) {
    return refuse(errorMessage(error));
  }
  return {
    kind: 'resigned', row: { id: json.id, name: s.name, version: s.version, signature: signed.signature, approvedBy: s.by, reboundFrom: s.bind.instance, resignedBy: o.approverId },
    hash: s.hash, keyFingerprint: o.key.key.fingerprint, rebound: { from: s.bind.instance, to: o.key.instance, keyFingerprint: source.fingerprint },
  };
}

/**
 * The audit event of one re-signed version, before its row is output: bot.sign for a 0.2 approval (with migratedFrom),
 * bot.rebind for one made on another instance (with rebound: that instance, this one and the fingerprint of the key
 * that verified the source approval). Both carry who confirmed (resignedBy), the approver it carries over, the
 * version's hash and the fingerprint of the key pair that signed it. Under audit.required approvals (or all) it is
 * waited for, exactly as an approval's: when it is not accepted the item is a refusal that says what to check, so the
 * page stores no signature, and a second event says so (`about` the first). Undefined when the row may be output.
 */
async function auditResigned(
  ctx: NodeContext, i: number, re: { row: ResignedRow; hash: string; keyFingerprint: string; rebound?: { from: string; to: string; keyFingerprint: string } },
): Promise<Extract<SignOutcome, { kind: 'error' }> | undefined> {
  const { row } = re;
  const event = re.rebound ? 'bot.rebind' : 'bot.sign';
  const fields = {
    resignedBy: row.resignedBy, approvedBy: row.approvedBy,
    ...(re.rebound ? { rebound: { fromInstance: re.rebound.from, toInstance: re.rebound.to, keyFingerprint: re.rebound.keyFingerprint } } : { migratedFrom: row.migratedFrom }),
    bot: { name: row.name, version: row.version, hash: re.hash, keyFingerprint: re.keyFingerprint },
  };
  const wait = await requiresAudit(ctx, 'approvals');
  const sent = await emitAudit(ctx, event, { actor: `approver:${row.resignedBy}`, outcome: 'ok', ...fields }, { wait });
  if (sent.accepted) return undefined;
  await emitAudit(ctx, event, { actor: workflowActor(ctx), outcome: 'refused', code: 'audit_not_accepted', ...(sent.id ? { about: sent.id } : {}), ...fields });
  return refusal(ctx, i, [auditNotAccepted('approval', sent.host ?? 'the audit address', sent.via)], row.name, row.version) as Extract<SignOutcome, { kind: 'error' }>;
}

async function signOne(ctx: NodeContext, engine: Engine, i: number, json: IDataObject, at: Date): Promise<SignOutcome> {
  const paired: IPairedItemData[] = [{ item: i }];
  const siteLoginId = credentialId(ctx, CREDENTIALS.siteLogin);
  let key: StepSigner;
  let siteLogin: SiteLogin | undefined = undefined;
  let approverId: string;
  /** The approval form page, when the approver is who signed in to n8n there. */
  let signInPage: string | undefined;
  let allowlist: string[];
  let approved: boolean;
  let writeStepsText: string;
  let groupsText: string;
  let allowText: string;
  try {
    ({ approverId, signInPage, allowlist } = readApprover(ctx, i));
    // An unknown answer (for example a send-and-wait that timed out) is a rejection, never an approval.
    approved = asBoolean(ctx.getNodeParameter('approved', i, false), false);
    // Desktop steps only: the steps the approver declares writes. An expression (the approval form's answer) is expected.
    writeStepsText = asString(ctx.getNodeParameter('writeSteps', i, '')).trim();
    // Browser steps only: the approver's optional groups and allowed requests (the approval form's answers).
    groupsText = asString(ctx.getNodeParameter('optionalGroups', i, '')).trim();
    allowText = asString(ctx.getNodeParameter('allowedRequests', i, '')).trim();
    key = await approvalSigner(ctx, engine, i);
    // Signing reads the sites and binds the credential id, it never signs in: a Site Login whose username and password
    // are expressions on the account items resolves to empty values on this approval item, and that is no error.
    if (siteLoginId !== undefined) siteLogin = siteLoginConfig(await siteLoginData(ctx, i), { loginOptional: true });
  } catch (error) {
    const message = errorMessage(error);
    return { kind: 'error', item: configErrorItem(message, null, paired), error: configNodeError(ctx.getNode(), message, i) };
  }

  const secrets = siteLogin?.secrets;
  const siteSecrets = [secrets?.username, secrets?.password, secrets?.totpSecret];
  // An HMAC key is a text that could appear in a message; a key pair's private key is held where nothing can read it.
  const hmacKey = typeof key === 'string' ? key : undefined;
  const masker = engine.createMasker([hmacKey, ...siteSecrets]);
  // The record check ignores Site Login secrets shorter than 4 characters, as the engine's literal-secret check does:
  // a username such as "jo" would otherwise block every approval whose steps contain those letters.
  const recordMasker = engine.createMasker([hmacKey, ...siteSecrets.filter((s) => typeof s === 'string' && s.length >= MIN_SECRET_LEN)]);
  const p = parseRepairedSteps(json);
  const shownName = p.name === null ? null : masker.mask(p.name);
  const refuse = (reasons: string[]): SignOutcome => refusal(ctx, i, reasons.map((r) => masker.mask(r)), shownName, p.version);
  // A record goes into the Data Table as is (masking would break the signature), so one carrying a secret is refused.
  const signedWith = typeof key === 'string' ? {} : { keyFingerprint: key.key.fingerprint };
  const record = (r: StepsRecord): SignOutcome =>
    recordMasker.containsSecret(JSON.stringify({ name: r.name, steps: r.steps })) ? refuse([RECORD_HOLDS_SECRET]) : { kind: 'record', record: r, ...(r.status === 'active' ? signedWith : {}) };

  // An empty id would be bound as "no Site Login" (Run Steps refuses the same credential).
  if (siteLoginId === '') return refuse([SITE_LOGIN_NO_ID]);
  // Steps Import Steps imported with another Site Login: signed here, they would fail script_untrusted with that one.
  const importedWith = isObject(json.siteLogin) && typeof json.siteLogin.id === 'string' ? json.siteLogin : undefined;
  if (importedWith && importedWith.id !== (siteLoginId ?? '')) return refuse([otherSiteLogin(importedWith.name, credentialName(ctx, CREDENTIALS.siteLogin))]);
  if (!p.digest) return refuse([NOT_REPAIRED_STEPS]);
  if (p.name === null || p.version === null) return refuse([MISSING_NAME_OR_VERSION]);
  const notAllowed = approverProblem(approverId, signInPage, allowlist);
  if (notAllowed) return refuse([notAllowed]);
  if (!approved) {
    // The approval-by-email workflow marks the row with this hash rejected, so the hash must be the hash of these
    // steps.
    if (!hashMatches(engine, p.steps, p.hash)) return refuse([engine.STEPS_HASH_MISMATCH]);
    return record(rejectedRecord({ name: p.name, version: p.version, hash: p.hash }, approverId, at));
  }
  const leftOut = leftOutProblem(p);
  if (leftOut) return refuse([leftOut]);
  // Reported after the engine's own reasons (a step edited after review fails the digest check first), never instead.
  const shownSteps = reviewStepsProblem(engine, p, json) ?? reviewChangesProblem(engine, p, json);
  if (engine.isDesktopDocument(p.steps) && (groupsText || allowText)) return refuse([CHOICES_DESKTOP]);
  if (engine.isDesktopDocument(p.steps)) return signDesktop(engine, p, { key, approverId, writeStepsText, secrets: siteSecrets, at, refuse, record, shownSteps, rawBaseVersion: json.baseVersion });
  if (writeStepsText) return refuse([WRITE_STEPS_BROWSER]);

  const proposal: Proposal = {
    name: p.name, baseVersion: p.baseVersion, version: p.version, steps: p.steps as Script, hash: p.hash,
    evidence: p.evidence, changes: p.changes, safetyFlags: p.safetyFlags, screenshots: {}, ...leftOutOf(p),
  };
  const groups = engine.parseOptionalGroups(groupsText);
  if ('error' in groups) return refuse([groups.error]);
  const allow = engine.parseAllowedRequests(allowText);
  if ('error' in allow) return refuse([allow.error]);
  // Browser steps that went to approval without a replay (a step document that writes or types a secret).
  const notReplayed = p.shownText.evidenceLine === NOT_REPLAYED_EVIDENCE_LINE;
  // Partly replayed: the import's test run stopped after it blocked a request the steps send.
  const partly = isObject(p.evidence) && p.evidence.stoppedAt !== undefined;
  if (malformedEvidence(p.evidence)) return refuse([EVIDENCE_MALFORMED]);
  const stepCount = isObject(p.steps) && Array.isArray(p.steps.steps) ? p.steps.steps.length : 0;
  if (malformedBlocked(p.evidence.blocked, stepCount, p.evidence.blockedMore)) return refuse([EVIDENCE_MALFORMED]);
  if (partly && (notReplayed || partlyEvidenceProblem(engine, p, stepCount))) return refuse([PARTLY_EVIDENCE_INVALID]);
  // Nothing ran, so there is nothing to show: any count, total, file or read-only request refuses the item.
  if (notReplayed && notReplayedEvidenceProblem(p.evidence)) return refuse([NOT_REPLAYED_EVIDENCE_INVALID]);
  if (readPostsProblem(p.evidence.readPosts, siteLogin)) return refuse([READ_POSTS_NOT_LISTED]);
  // A download that was never run has no file evidence: the evidence line tells the approver the file was never seen.
  if (!notReplayed && !partly && fileEvidenceProblem(engine, p)) return refuse([FILE_EVIDENCE_MISMATCH]);
  if (shownTextChanged(engine, proposal, p.shownText)) return refuse([SHOWN_TEXT_CHANGED]);
  // shownTextChanged skips a missing text (older items may lack one). The point of a not-replayed approval is that the
  // approver saw every step, so its change list must be there.
  if ((notReplayed || partly) && (typeof p.shownText.changeList !== 'string' || p.shownText.changeList === '')) return refuse([SHOWN_TEXT_CHANGED]);
  // The line the approver read about a partly replayed run is required (shownTextChanged rebuilt it from the evidence).
  if (partly && typeof p.shownText.evidenceLine !== 'string') return refuse([SHOWN_TEXT_CHANGED]);
  // Parsed once for the checks below; engine.signSteps parses the steps it signs itself.
  let script: Script;
  try {
    script = engine.parseScript(p.steps);
  } catch (error) {
    return refuse([errorMessage(error)]);
  }
  const asWritten = engine.needsApprovalAsWritten(script.steps);
  if (notReplayed) {
    // A list the import could have replayed cannot be signed as not replayed, and only a first version is reviewed whole.
    if (!asWritten) return refuse([NOT_REPLAYED_NEEDS_WRITE]);
    if (p.baseVersion !== null) return refuse([NOT_REPLAYED_NEEDS_FIRST_VERSION]);
  } else if (asWritten && p.baseVersion === null) {
    // No first version that writes or types a secret is ever replayed, so it never carries a proven line.
    return refuse([PROVEN_FIRST_VERSION_WRITES]);
  }
  const flags = safetyFlagsProblem(engine, script, p, notReplayed || partly);
  if (flags) return refuse([flags]);
  // Sign Steps has no base steps, so it cannot recompute the change list: every entry that says what a step or pop-up
  // handler is now must describe one the steps have, masked as Run Steps masks them. Reported with the engine's
  // reasons (an edited step fails the hash check first), never instead of them. Steps that were not replayed are a
  // first version, so their change list must be exactly every step, in order, as added (as for desktop steps).
  // The exact list is masked as the import masks it: Site Login secrets of 4 characters or more (steps that hold one are
  // refused as a record anyway), so a short username such as "jo" does not refuse a step that reads "Open the job list".
  const changes = notReplayed || partly
    ? (changesExactly(p.changes, engine.stepChanges(undefined, script, (s) => recordMasker.mask(s))) ? undefined : NOT_REPLAYED_CHANGES_MISMATCH)
    : (engine.changeListMatches(script, p.changes, (s) => masker.mask(s)) ? undefined : CHANGE_LIST_MISMATCH);
  // The policy is the one the run will use for the steps with the approver's choices (an allowed request needs it).
  let chosenScript = script;
  if (groups.length || allow.length) {
    const chosen = engine.applyChoices(p.steps as Script, groups, allow);
    if (!chosen.ok) return refuse(chosen.reasons);
    try {
      chosenScript = engine.parseScript(chosen.doc);
    } catch (error) {
      return refuse([errorMessage(error)]);
    }
  }
  const policy = signingPolicy(engine, chosenScript, siteLogin);
  if (!policy.ok) return refuse([policy.reason]);
  // signSteps returns refusals, but signScript inside it throws for inputs it can never sign (an empty key or
  // approver, or one that spans lines). Those become refusals too, never a raw throw under continue-on-fail.
  let result: ReturnType<Engine['signSteps']>;
  try {
    result = engine.signSteps({
      proposal, key, approverId, policy: policy.policy, ...(secrets ? { secrets } : {}), ...(siteLoginId ? { siteLoginId } : {}), now: at, reviewedDigest: p.digest,
      ...(groups.length ? { groups } : {}), ...(allow.length ? { allow } : {}),
    });
  } catch (error) {
    return refuse([errorMessage(error)]);
  }
  const reasons = [...(result.ok ? [] : result.reasons), ...(changes ? [changes] : []), ...(shownSteps ? [shownSteps] : [])];
  if (!result.ok || changes || shownSteps) return refuse(reasons);
  // What was signed besides the reviewed steps, in plain words, for the page that confirms the approval.
  return record({
    ...signedRecord(result.row),
    ...(groups.length ? { groupLine: groupLine(engine.optionalGroups(result.row.steps.steps)) } : {}),
    ...(allow.length ? { allowLine: allowLine(allow) } : {}),
  });
}

/**
 * Desktop steps (an imported desktop draft's or a desktop AI repair's Repaired steps item): the approver's Write Steps are added to exactly the
 * listed steps and the result is signed, bound to the app the steps launch (engine signDesktopSteps, which re-checks
 * the hash, the digest, the safety flags and the change list). The lines the approver read must be the ones the fields
 * give. No Site Login is bound (desktop runs refuse one); its secrets still keep a record that names one out.
 */
function signDesktop(
  engine: Engine, p: ParsedProposal,
  c: {
    key: StepSigner; approverId: string; writeStepsText: string; secrets: (string | undefined)[]; at: Date; refuse: (r: string[]) => SignOutcome; record: (r: StepsRecord) => SignOutcome;
    /** Why the shown steps (reviewSteps) do not match, reported after the engine's reasons. */
    shownSteps?: string;
    /** The item's baseVersion as it came, before parseRepairedSteps reads "1" as 1. */
    rawBaseVersion?: unknown;
  },
): SignOutcome {
  const writeSteps = engine.parseWriteSteps(c.writeStepsText);
  if ('error' in writeSteps) return c.refuse([writeSteps.error]);
  if (malformedEvidence(p.evidence)) return c.refuse([EVIDENCE_MALFORMED]);
  // A repair's base version is a number, as the approval-by-email workflow compares it: text such as "1" would read
  // alike here and not there.
  const hasProof = isObject(p.evidence) && (p.evidence as unknown as { proof?: unknown }).proof !== undefined;
  if (hasProof && typeof c.rawBaseVersion !== 'number') return c.refuse([DESKTOP_REPAIR_BASE_NOT_NUMBER]);
  const proposal = {
    name: p.name ?? '', baseVersion: p.baseVersion, version: p.version ?? 0, steps: p.steps, hash: p.hash,
    evidence: p.evidence, changes: p.changes, safetyFlags: p.safetyFlags, screenshots: {}, ...leftOutOf(p),
  } as unknown as DesktopProposal;
  if (shownTextChanged(engine, proposal, p.shownText)) return c.refuse([SHOWN_TEXT_CHANGED]);
  // Desktop steps are reviewed as written, so the change list the approver read must be there (shownTextChanged skips a
  // missing one, which older browser items need).
  if (typeof p.shownText.changeList !== 'string' || p.shownText.changeList === '') return c.refuse([SHOWN_TEXT_CHANGED]);
  // An AI repair's proof is what the approver weighed: its evidence line must be there too (rebuilt above).
  if (desktopRepairProof(proposal) !== undefined && typeof p.shownText.evidenceLine !== 'string') return c.refuse([SHOWN_TEXT_CHANGED]);
  let expected: string[] | undefined;
  try {
    expected = engine.desktopSafetyFlags(engine.parseDesktopScript(p.steps));
  } catch {
    expected = undefined; // signDesktopSteps refuses steps that do not parse, with the reason
  }
  // As for browser steps, the safety line the approver read is required and must be the recomputed one.
  if (expected && p.shownText.safetyLine !== safetyLine({ safetyFlags: expected })) {
    // A proposal that waited for approval while the write words grew: its flags and the safety line the approver read are
    // the recomputed ones minus candidate-write lines. That has its own message; any other difference stays "shown text changed".
    const older = engine.desktopWriteRulesChanged(p.safetyFlags, expected) && p.shownText.safetyLine === safetyLine({ safetyFlags: p.safetyFlags });
    return c.refuse([older ? engine.DESKTOP_WRITE_RULES_CHANGED : SHOWN_TEXT_CHANGED]);
  }
  let result: ReturnType<Engine['signDesktopSteps']>;
  try {
    result = engine.signDesktopSteps({ proposal, key: c.key, approverId: c.approverId, reviewedDigest: p.digest, writeSteps, secrets: c.secrets, now: c.at });
  } catch (error) {
    return c.refuse([errorMessage(error)]);
  }
  if (!result.ok) return c.refuse([...result.reasons, ...(c.shownSteps ? [c.shownSteps] : [])]);
  if (c.shownSteps) return c.refuse([c.shownSteps]);
  // What was signed as writes, by number and intent, so the approver's choice is confirmed in words.
  const writes = result.row.writeSteps.map((n) => ({ step: n, intent: result.row.steps.steps[n - 1].intent }));
  return c.record({ ...signedRecord(result.row), writeSteps: writes, writeLine: desktopWriteLine(writes) });
}

/** `Signed as writes: step 16 (Click Save)`, or none. */
export function desktopWriteLine(writes: { step: number; intent: string }[]): string {
  if (writes.length === 0) return 'Signed as writes: none';
  return `Signed as writes: ${writes.map((w) => `step ${w.step} (${w.intent.replace(/\s+/g, ' ').trim()})`).join(', ')}`;
}

/**
 * What Check Only gives for one item. Names, yes or no, and the words of the row's own steps: never a key, a signature
 * or a credential's data.
 */
export interface SigningCheck {
  checkOnly: true;
  /** The name of the RPA Site Login on this node, or null when it has none. Desktop steps are signed without it. */
  siteLogin: string | null;
  /**
   * The approved version the item carries (an active row of the steps table: steps, signature, approvedBy), or null
   * when it carries no signature. `signatureFits` is what the run's own check (engine verifyApproval) says with this
   * node's keys (its RPA Step Verification, else its RPA Step Signing) and, for browser steps, its Site Login: null when
   * this node has no key to check with (no credential, or none of the right kind: an HMAC key cannot check a key-pair
   * approval, nor a public key an HMAC one).
   */
  approvedVersion: {
    version: number | null; desktop: boolean; signatureFits: boolean | null;
    /** Present (true) only for a key-pair approval made on another n8n instance that fits here but for its instance. */
    otherInstance?: true;
    /**
     * Present only when the signature fits: each step of the row's steps in the words the approval emails use for a step
     * (format.ts approvedStepTexts). RPA: Approve by email shows them as what a step was in the approved version, so the
     * "before" an approver reads comes from the stored row this check accepted, never from the item being approved.
     */
    stepTexts?: string[];
  } | null;
}

/**
 * The name of the credential of `type` on this node, or null. n8n gives a node the id and the name of each credential
 * picked on it; only getCredentials reads its data, and this does not call it.
 */
function credentialName(ctx: NodeContext, type: string): string | null {
  if (credentialId(ctx, type) === undefined) return null;
  const name = ctx.getNode().credentials?.[type]?.name;
  return typeof name === 'string' ? name : null;
}

/**
 * The fingerprint of the public key of this node's RPA Step Signing when it is an Ed25519 key pair; undefined without
 * one (no credential, an HMAC key, a credential that cannot be read). Only the fingerprint leaves this function.
 */
async function ownKeyFingerprint(ctx: NodeContext, engine: Engine, i: number): Promise<string | undefined> {
  if (credentialId(ctx, CREDENTIALS.signing) === undefined) return undefined;
  try {
    const signing = stepSigningConfig(await ctx.getCredentials(CREDENTIALS.signing, i), engine);
    return signing.keyType === 'ed25519' ? signing.key.fingerprint : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Check Only: signs and records nothing. Names the RPA Site Login this node signs for and, when the item carries an
 * approved version, says whether its signature verifies with this node's keys and Site Login, with the verification a
 * run makes (engine verifyApproval). The keys are those of its RPA Step Verification when it has one (approvalKeysFor,
 * as Run Steps reads them), else of its RPA Step Signing (checkKeys). A browser signature binds the Site Login's id, a desktop signature
 * binds none (signDesktop), and the row's name and version must be those its steps were signed with, as a run checks
 * them. The Site Login's data is never read. Never an error: a missing key gives null. otherInstance needs this
 * node's RPA Step Signing (Key Type Ed25519), whose public key fingerprint the source approval must have
 * (ownKeyFingerprint): without one, no row is offered for re-signing. A row whose signature fits also gets its steps'
 * words (stepTexts), built here from the steps this check verified.
 */
async function checkOne(ctx: NodeContext, engine: Engine, i: number, json: IDataObject, at: Date): Promise<SigningCheck> {
  const siteLogin = credentialName(ctx, CREDENTIALS.siteLogin);
  const signature = json.signature;
  if (typeof signature !== 'string' || signature.trim() === '') return { checkOnly: true, siteLogin, approvedVersion: null };
  const steps = parseOnce(json.steps);
  const desktop = engine.isDesktopDocument(steps);
  let keys: Pick<TrustInput, 'key' | 'verify' | 'revokedBelow' | 'acceptHmacUntil'> | undefined;
  try {
    if (credentialId(ctx, STEP_VERIFY_CREDENTIAL) !== undefined) {
      // With the verify credential, exactly the keys a run checks this row with (its public keys, Legacy HMAC Key and
      // Revoked Versions); the private key is not read. An HMAC key that would come from RPA Step Signing is not one:
      // the workflows that run steps do not hold it, so a row only it verifies does not fit.
      const { keyFromSigning, key, ...run } = await approvalKeysFor(ctx, engine, i, signature, steps);
      keys = keyFromSigning || key === undefined ? run : { ...run, key };
    } else {
      keys = credentialId(ctx, CREDENTIALS.signing) === undefined ? undefined : await checkKeys(ctx, engine, i, signature);
    }
  } catch {
    keys = undefined;
  }
  const siteLoginId = desktop ? undefined : credentialId(ctx, CREDENTIALS.siteLogin) || undefined;
  // A run also refuses a row whose name or version column is not the name and version its steps were signed with
  // (Get active steps finds it by the column, Run Steps expects the column's version): a row changed in the table.
  const doc = isObject(steps) ? steps : {};
  const sameRow = (json.version === undefined || doc.version === wholeNumber(json.version)) && (typeof json.name !== 'string' || doc.name === json.name);
  const trust: TrustInput | undefined = keys && { required: true, signature, approvedBy: asString(json.approvedBy), ...keys, expect: siteLoginId ? { siteLoginId } : {} };
  const signatureFits = trust === undefined ? null : sameRow && engine.verifyApproval(steps, trust, at).ok;
  // An approval made on another n8n instance that would fit here but for its instance, with the key pair of this node's
  // RPA Step Signing: Re-Sign an Approval takes it (and refuses one of another key, so it is not offered).
  const elsewhere = signatureFits === false && sameRow && trust !== undefined ? engine.approvalFromElsewhere(steps, trust, at) : undefined;
  const otherInstance = elsewhere !== undefined && elsewhere.fingerprint === (await ownKeyFingerprint(ctx, engine, i));
  return {
    checkOnly: true, siteLogin,
    approvedVersion: {
      version: wholeNumber(json.version), desktop, signatureFits, ...(otherInstance ? { otherInstance: true } : {}),
      ...(signatureFits === true ? { stepTexts: approvedStepTexts(engine, steps) } : {}),
    },
  };
}

/**
 * What Check Only checks a signature with, from this node's RPA Step Signing credential, as a run would (verifyApproval
 * routes on the `pw3.` prefix): a key-pair approval with the credential's public key, the instance policy's trusted
 * keys and this instance; an HMAC approval with its Signing Key until acceptHmacUntil. undefined when the credential is
 * of the other kind: it cannot check this signature.
 */
async function checkKeys(ctx: NodeContext, engine: Engine, i: number, signature: string): Promise<Pick<TrustInput, 'key' | 'verify' | 'acceptHmacUntil'> | undefined> {
  const signing = stepSigningConfig(await ctx.getCredentials(CREDENTIALS.signing, i), engine);
  const policy = await executionPolicy(ctx);
  if (engine.isKeyPairSignature(signature)) {
    if (signing.keyType !== 'ed25519') return undefined;
    return { verify: { keys: [signing.key.publicKeyPem], trusted: trustedSet(policy), instance: ctx.getInstanceId() } };
  }
  if (signing.keyType !== 'hmac') return undefined;
  const until = acceptHmacUntilFor(policy);
  return { key: signing.secretKey, ...(until !== undefined ? { acceptHmacUntil: until } : {}) };
}

/**
 * The audit event of one Sign Steps decision (audit/event.ts): bot.approve for a signed record, bot.reject for a
 * rejection, and the one the node was asked for (Approved) with outcome refused when it refused (bot.sign when it was
 * asked to re-sign a 0.2 approval, bot.rebind one made on another n8n: auditResigned sends the event of a re-signed row). With audit.required
 * approvals (or all), a record waits for its event to be accepted; when it is not, the outcome becomes a refusal that
 * says what to check, and a second event says the decision was not stored (`about` the first).
 */
async function auditDecision(ctx: NodeContext, i: number, r: SignOutcome, resigning: false | 'bot.sign' | 'bot.rebind' = false): Promise<SignOutcome> {
  if (r.kind === 'error') {
    let approved = true;
    try {
      approved = asBoolean(ctx.getNodeParameter('approved', i, false), false);
    } catch {
      approved = true;
    }
    const c = r.error.context as IDataObject;
    // A re-signing that was refused is bot.sign (a 0.2 row) or bot.rebind (a key-pair row) whatever Approved says: it
    // made no decision.
    await emitAudit(ctx, resigning || (approved ? 'bot.approve' : 'bot.reject'), {
      actor: workflowActor(ctx), outcome: 'refused', code: c.configError === true ? 'config_error' : 'sign_refused',
      bot: { name: typeof c.name === 'string' ? c.name : null, version: typeof c.version === 'number' ? c.version : null },
    });
    return r;
  }
  const event = r.record.status === 'active' ? 'bot.approve' : 'bot.reject';
  const bot = { name: r.record.name, version: r.record.version, hash: r.record.hash, ...(r.keyFingerprint ? { keyFingerprint: r.keyFingerprint } : {}) };
  const wait = await requiresAudit(ctx, 'approvals');
  const sent = await emitAudit(ctx, event, { actor: `approver:${r.record.approvedBy}`, outcome: 'ok', bot }, { wait });
  if (sent.accepted) return r;
  await emitAudit(ctx, event, { actor: workflowActor(ctx), outcome: 'refused', code: 'audit_not_accepted', ...(sent.id ? { about: sent.id } : {}), bot });
  return refusal(ctx, i, [auditNotAccepted('approval', sent.host ?? 'the audit address', sent.via)], r.record.name, r.record.version);
}

/**
 * Sign Steps: one steps-table record per input item, `active` (signed) or `rejected`. No browser is opened.
 * Refusals and configuration errors are error items under continue-on-fail (n8n routes them to the error output).
 * With Check Only on, one SigningCheck per item instead (checkOne): nothing is signed.
 */
export async function executeSignSteps(ctx: NodeContext, engine: Engine, now: () => Date = () => new Date()): Promise<INodeExecutionData[][]> {
  const items = ctx.getInputData();
  const refused = checkMaxItems(ctx, items);
  if (refused) return [refused];
  const out: INodeExecutionData[] = [];
  for (let i = 0; i < items.length; i++) {
    let r: SignOutcome;
    /** The audit event of a re-signing: bot.rebind for a key-pair row (one made on another instance), else bot.sign. */
    let resigning: false | 'bot.sign' | 'bot.rebind' = false;
    /** The item's audit events were sent already (a re-signing whose event was not accepted). */
    let audited = false;
    try {
      if (asBoolean(ctx.getNodeParameter('checkOnly', i, false), false)) {
        out.push({ json: { ...(await checkOne(ctx, engine, i, items[i].json, now())) }, pairedItem: [{ item: i }] });
        continue;
      }
      if (asBoolean(ctx.getNodeParameter('resignHmac', i, false), false)) {
        resigning = engine.isKeyPairSignature(String(items[i].json.signature ?? '').trim()) ? 'bot.rebind' : 'bot.sign';
        const re = await resignOne(ctx, engine, i, items[i].json, now());
        if (re.kind === 'resigned') {
          // Its audit event before its row is output, as an approval's below.
          const refused = await auditResigned(ctx, i, re);
          if (!refused) {
            out.push({ json: { ...re.row } as IDataObject, pairedItem: [{ item: i }] });
            continue;
          }
          r = refused;
          audited = true;
        } else r = re;
      } else r = await signOne(ctx, engine, i, items[i].json, now());
    } catch (error) {
      // signOne turns every expected problem into an outcome; anything else is a configuration error item, as in
      // executeQuickOp, never a throw under continue-on-fail (n8n would copy the input items to the output).
      const message = errorMessage(error);
      r = { kind: 'error', item: configErrorItem(message, null, [{ item: i }]), error: error instanceof NodeOperationError ? error : configNodeError(ctx.getNode(), message, i) };
    }
    // The decision's audit event, before its record exists: under audit.required approvals, a record whose event the
    // receiver did not accept is not output, so no workflow can store it.
    if (!audited) r = await auditDecision(ctx, i, r, resigning);
    if (r.kind === 'record') {
      out.push({ json: { ...r.record }, pairedItem: [{ item: i }] });
      continue;
    }
    if (!ctx.continueOnFail()) throw r.error;
    out.push(r.item);
  }
  return [out];
}
