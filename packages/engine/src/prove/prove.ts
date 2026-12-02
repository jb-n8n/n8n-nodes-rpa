import { classifyFailure, toErrorCode } from '../classify/classify.js';
import { openSession, type Session, type StorageState } from '../browser/session.js';
import { maskedPageText, openStartPage } from '../lane/start-page.js';
import { openReusedSession } from './entry.js';
import { signInIndex } from '../policy/login-block.js';
import { flattenSteps, loginBlockEnd } from '../policy/validate.js';
import { fileEvidence, type FileEvidence, type StepFileEvidence } from '../proposal/evidence.js';
import { maskViolations, type Masker } from '../secrets/mask.js';
import { msUntilNextWindow } from '../secrets/totp.js';
import { stopTrace } from '../trace/trace.js';
import { installInterrupts } from '../steps/interrupts.js';
import { secretFillValues } from '../secrets/secret-fills.js';
import { screenshotMasks } from '../steps/masks.js';
import { lastCodeWindowOf } from '../steps/handlers/auth.js';
import { hostOf, isLoginPage, shownMessage } from '../steps/urls.js';
import { CONDITION_NOT_MET, runSteps, type StepContext } from '../steps/run.js';
import type { BrowserEndpoint, CodeProvider, FoundRequest, OutputSpec, ErrorCode, PortalPolicy, PortalSecrets, Row, Script, StepLogEntry, Violation } from '../types.js';
import { verifyRows } from '../verify/verify.js';
import { PROOF_EMPTY_FILE } from '../messages.js';
import { isEmptyFile } from '../steps/file-check.js';

const TOTP_WINDOW_MS = 30_000;

/**
 * Never type again a sign-in code typed at `after` (epoch ms): while now is still in that code's 30-second window, wait
 * for the next window (and 250 ms more). 'no_time' when that wait would reach `deadline` (nothing waited), 'cancelled'
 * when `signal` aborts before or during the wait (it ends at once). The proof's full replay and adoption's run (after an
 * earlier sign-in on the same Site Login) both wait here.
 */
export async function waitForFreshCode(after: number, opts: { deadline?: number; signal?: AbortSignal } = {}): Promise<'ready' | 'no_time' | 'cancelled'> {
  const { signal } = opts;
  if (signal?.aborted) return 'cancelled';
  if (Math.floor(Date.now() / TOTP_WINDOW_MS) !== Math.floor(after / TOTP_WINDOW_MS)) return 'ready';
  const wait = msUntilNextWindow(Date.now()) + 250;
  if (Date.now() + wait >= (opts.deadline ?? Infinity)) return 'no_time';
  await new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, wait);
    signal?.addEventListener('abort', done, { once: true });
  });
  return signal?.aborted ? 'cancelled' : 'ready';
}

export interface ProveInput {
  script: Script;
  policy: PortalPolicy;
  /** Site Login secrets; absent without a Site Login. */
  secrets?: PortalSecrets;
  /** A full replay's signIn with totp.source 'workflow' asks this for the code (the run's codeProvider). */
  codeProvider?: CodeProvider;
  codeTimeoutMs?: number;
  vars?: Record<string, string>;
  output: OutputSpec;
  endpoint: BrowserEndpoint;
  masker: Masker;
  /**
   * Post-login state of the healing session. With postLoginUrl, prove skips the login block and opens the work's entry page
   * with these cookies (the goto at the resumed step, else the script's startUrl; see prove/entry.ts), falling
   * back to postLoginUrl (the page captured then) when the entry page does not load or lands on a login page.
   */
  storageState?: StorageState;
  postLoginUrl?: string;
  /**
   * With storageState: the step the reused session resumes at. Default: right after the login block. Inside the login
   * block only after the sign-in (when the state was captured before a detect the agent re-anchored, so the new
   * detect runs here too). Steps before it are skipped, so none of them may be the agent's (checkFallbacksFrom).
   */
  resumeAt?: number;
  defaultStepTimeoutMs?: number;
  budgetMs: number;
  /** The agent's rows, for the reported difference (never a pass criterion). */
  agentRows: Row[];
  /** Steps from this index on were built by the agent: if one of them matches only by a fallback, prove fails. */
  checkFallbacksFrom?: number;
  /** Epoch ms of the last sign-in code typed before this proof; a full replay waits for the next 30 s window after it. */
  freshTotpAfter?: number;
  /** Cancels the proof: the session is closed and the result is ok:false. */
  signal?: AbortSignal;
  /** Absolute epoch ms of the run deadline; prove never runs past min(deadlineMs, now + budgetMs). */
  deadlineMs?: number;
  /** Record a Playwright trace of the prove session; it is returned (scrubbed) once the steps ran or prove hit a blocked request. */
  trace?: boolean;
  /** The run's browser viewport; Playwright's default when absent. */
  viewport?: { width: number; height: number };
  /** A file task: the proof passes on exactly one downloaded file (its step's checks already passed), not on rows. */
  expectFile?: boolean;
  /**
   * Steps with several downloads or a screenshot: the proof passes when every download step that ran brought its file
   * (each one's checks already passed) and the run downloaded a file or took a screenshot, not on rows.
   */
  expectFiles?: boolean;
}
export interface ProveResult {
  ok: boolean;
  rows: Row[];
  total: number | null;
  /** Masked reasons; empty when ok. */
  reasons: string[];
  diff: { missing: string[]; extra: string[] };
  screenshot?: Buffer;
  /** Set when a full replay failed on a step (login_failed, account_locked, auth_blocked, ...). */
  failureCode?: ErrorCode;
  /** True when the candidate script attempted a blocked request during prove (a security event, not a plain failure). */
  policyViolation: boolean;
  /** The policy's read-only POST entries the proof session used (labels, first-use order); empty when none. */
  readPosts: string[];
  /** The prove session's fatal violations (URLs masked), present when policyViolation is true. */
  violations?: Violation[];
  /**
   * The scrubbed prove-session trace, when `trace` was asked for and the steps ran (or a request was blocked): the new steps
   * replayed alone in a fresh browser, one "Proof: …" group per step. A passing proof attaches it to the proposal for the reviewer.
   */
  trace?: Buffer;
  /** A file task's proof: the one file it downloaded (strings masked, columns clipped). */
  file?: FileEvidence;
  /** An expectFiles proof: each file it downloaded, with the number of the step that downloaded it. */
  files?: StepFileEvidence[];
  /** An expectFiles proof: the numbers of the steps that took a screenshot. */
  screenshots?: number[];
  /** The import's proof only (policy.learnWrites): the writes it blocked from the steps' own page (masked). */
  found?: FoundRequest[];
  /** How many more it blocked beyond those 50. */
  foundMore?: number;
  /**
   * When the proof typed a sign-in code made from the TOTP Secret (the start of that code's 30-second window, epoch ms),
   * or null when it typed none. Absent when it is not known (prove failed unexpectedly).
   */
  codeTypedAt?: number | null;
}


/** Replays a candidate script in a fresh browser with no LLM and judges it. Never throws. */
export async function proveScript(input: ProveInput): Promise<ProveResult> {
  try {
    return await proveInner(input);
  } catch (err) {
    // The inner run closes its own session in a finally; all that is left is a masked reason.
    const message = err instanceof Error ? err.message : String(err);
    let reason: string;
    try { reason = shownMessage(`prove failed unexpectedly: ${message}`, input.masker); } catch { reason = 'prove failed unexpectedly'; }
    return { ok: false, rows: [], total: null, reasons: [reason], diff: { missing: [], extra: [] }, policyViolation: false, readPosts: [] };
  }
}

async function proveInner(input: ProveInput): Promise<ProveResult> {
  const { script, policy, masker } = input;
  const idsOf = (rows: Row[]) => rows.flatMap((r) => (typeof r.id === 'string' ? [r.id] : []));
  const agentIds = new Set(idsOf(input.agentRows));
  const reasons: string[] = [];
  let blocked: Violation[] | undefined;
  let proofSession: Session | undefined;
  let file: FileEvidence | undefined;
  let files: { files: StepFileEvidence[]; screenshots: number[] } | undefined;
  /** The proof's step context, once its steps run: it records the code the sign-in typed. */
  let stepCtx: StepContext | undefined;
  const finish = (rows: Row[], total: number | null, screenshot?: Buffer, failureCode?: ErrorCode): ProveResult => {
    const ids = new Set(idsOf(rows));
    // Reasons reach messages (ROWS_WITHHELD): masked, URLs without query string, masked again.
    const unique = [...new Set(reasons.map((r) => shownMessage(r, masker)))];
    return {
      ok: unique.length === 0, rows, total, reasons: unique,
      diff: { missing: [...agentIds].filter((id) => !ids.has(id)), extra: [...ids].filter((id) => !agentIds.has(id)) },
      ...(screenshot ? { screenshot } : {}),
      ...(failureCode ? { failureCode } : {}),
      policyViolation: blocked !== undefined,
      readPosts: proofSession ? [...proofSession.readPostsUsed] : [],
      ...(blocked ? { violations: maskViolations(blocked, masker) } : {}),
      ...(file ? { file } : {}),
      ...(files ? files : {}),
      codeTypedAt: codeTypedAt(stepCtx),
      ...(proofSession && proofSession.found.length
        ? {
          found: proofSession.found.map((f) => ({ step: f.step, method: f.method, host: masker.mask(f.host), path: masker.mask(f.path) })),
          ...(proofSession.foundMore ? { foundMore: proofSession.foundMore } : {}),
        }
        : {}),
    };
  };
  /** Records the session's fatal violations; true when there was one. */
  const blockedIn = (violations: Violation[]): boolean => {
    const fatal = violations.filter((v) => v.fatal);
    if (fatal.length === 0) return false;
    blocked = fatal;
    reasons.push('prove attempted a blocked request');
    return true;
  };

  const startedAt = Date.now();
  const deadline = Math.min(input.deadlineMs ?? Infinity, startedAt + input.budgetMs);
  if (input.signal?.aborted) { reasons.push('prove cancelled'); return finish([], null); }
  if (!(input.budgetMs > 0) || deadline <= startedAt) { reasons.push('no time left for prove'); return finish([], null); }
  if ((input.storageState === undefined) !== (input.postLoginUrl === undefined)) {
    reasons.push('storageState and postLoginUrl must be given together'); return finish([], null);
  }
  const end = loginBlockEnd(script);
  const skipLogin = input.storageState !== undefined && input.postLoginUrl !== undefined && end >= 0;
  const resumeAt = input.resumeAt ?? end + 1;
  if (skipLogin && input.resumeAt !== undefined) {
    const signInAt = signInIndex(script);
    if (!Number.isInteger(resumeAt) || resumeAt <= signInAt || resumeAt > end) {
      reasons.push('prove can resume the healing session only inside the login block, after the sign-in'); return finish([], null);
    }
  }
  if (skipLogin && input.checkFallbacksFrom !== undefined && input.checkFallbacksFrom < resumeAt) {
    reasons.push('the agent changed the login block; prove cannot reuse the session'); return finish([], null);
  }
  const steps = skipLogin ? script.steps.slice(resumeAt) : script.steps;
  const offset = script.steps.length - steps.length;
  const startUrl = skipLogin ? (input.postLoginUrl as string) : script.startUrl;
  if (!policy.navHosts.includes(hostOf(startUrl))) { reasons.push('the prove start page is not on an allowed host'); return finish([], null); }
  if (steps.length === 0) { reasons.push('there are no steps to prove after the login block'); return finish([], null); }
  if (!skipLogin && input.freshTotpAfter !== undefined && script.steps.some((s) => 'signIn' in s && s.signIn.totp)) {
    // Never reuse the code typed before this proof: wait for the next TOTP window.
    const fresh = await waitForFreshCode(input.freshTotpAfter, { deadline, ...(input.signal ? { signal: input.signal } : {}) });
    if (fresh === 'no_time') { reasons.push('no time left for prove to wait for a fresh sign-in code'); return finish([], null); }
  }
  if (input.signal?.aborted) { reasons.push('prove cancelled'); return finish([], null); }
  if (Date.now() >= deadline) { reasons.push('no time left for prove'); return finish([], null); }

  let session: Session;
  try {
    session = await openSession({
      endpoint: input.endpoint, policy, masker, ...(skipLogin ? { storageState: input.storageState } : {}), ...(input.trace ? { trace: true } : {}),
      ...(input.viewport ? { viewport: input.viewport } : {}),
      deadlineMs: deadline, ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (err) {
    if (input.signal?.aborted) { reasons.push('prove cancelled'); return finish([], null); }
    reasons.push(`could not open a browser to prove the steps: ${(err as Error).message}`);
    return finish([], null);
  }
  proofSession = session;
  let timedOut = false;
  let cancelled = false;
  const onAbort = () => { cancelled = true; void session.close('caller'); };
  input.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; void session.close('budget'); }, Math.max(1, deadline - Date.now()));
  /** Adds the session's scrubbed trace when tracing was on (before the finally closes the session). */
  const traced = async (out: ProveResult): Promise<ProveResult> => {
    const trace = input.trace ? await stopTrace(session, { masker, policy }).catch(() => undefined) : undefined;
    return trace ? { ...out, trace } : out;
  };
  /** The result for a blocked request, with the session's scrubbed trace when tracing was on. */
  const finishBlocked = (rows: Row[]): Promise<ProveResult> => traced(finish(rows, null));
  try {
    if (input.signal?.aborted) onAbort();
    const interrupts = await installInterrupts(session.page, script.interrupts);
    // The work's entry page with the reused session; the re-anchored-detect resume path (resumeAt, inside the login block)
    // keeps opening the captured post-login URL, where the steps it resumes were recorded.
    const start = skipLogin && input.resumeAt === undefined
      ? (await openReusedSession(session.page, {
        script, from: resumeAt, policy, masker, capturedUrl: startUrl, stopped: () => cancelled || session.violations.some((v) => v.fatal),
      })).start
      : await openStartPage(session.page, startUrl, { policy, masker });
    if (blockedIn(session.violations)) return await finishBlocked([]);
    if (cancelled) { reasons.push('prove cancelled'); return finish([], null); }
    if (skipLogin && isLoginPage(policy, session.page.url())) {
      reasons.push('the healing session expired before prove could reuse it: the post-login page redirected to the login page');
      return finish([], null);
    }
    // Unlike the script lane, prove also fails when goto returned no response (a 401/403 login page still proceeds).
    if (start.error !== undefined || !start.responded || !start.proceed) {
      reasons.push(`the prove start page did not load${start.responded ? ` (HTTP ${start.status})` : ''}`);
      return finish([], null);
    }
    const ctx: StepContext = stepCtx = {
      page: session.page, script, policy, secrets: input.secrets, vars: input.vars ?? {}, masker,
      ...(input.codeProvider ? { codeProvider: input.codeProvider } : {}), ...(input.codeTimeoutMs !== undefined ? { codeTimeoutMs: input.codeTimeoutMs } : {}),
      defaultTimeoutMs: input.defaultStepTimeoutMs ?? 8000, violations: session.violations, interrupts, stepHooks: session.stepHooks,
      // The import's proof learns the writes its steps send, by the step's number in the whole list.
      noteStep: (i) => session.noteStep(i + (steps === script.steps ? 0 : resumeAt)),
    };
    const run = await runSteps(ctx, steps, undefined, { label: 'Proof' });
    await session.idle();
    const shot = () => ctx.page.screenshot({ fullPage: true, mask: screenshotMasks(ctx.page, input.secrets, secretFillValues(masker)) }).catch(() => undefined);
    if (blockedIn(session.violations)) return await finishBlocked(run.state.rows);
    if (cancelled) { reasons.push('prove cancelled'); return finish(run.state.rows, null); }
    if (timedOut) { reasons.push(`prove ran out of time after ${input.budgetMs} ms`); return finish(run.state.rows, null); }
    if (!run.ok) {
      reasons.push(`${run.failure.intent}: ${run.failure.message}`);
      let failureCode: ErrorCode | undefined;
      if (!skipLogin) {
        const pageText = await maskedPageText(ctx.page, masker);
        const loginConfirmed = Object.values(run.state.detected).includes('logged_in');
        failureCode = toErrorCode(classifyFailure({ violations: session.violations, failure: run.failure, pageText, loginConfirmed }));
      }
      return await traced(finish(run.state.rows, null, await shot(), failureCode));
    }
    let total: number | null = null;
    if (input.expectFile) {
      // A file task: the download step's checks already passed (a failing check failed the step above); there are no rows.
      const [got] = run.state.downloads;
      const n = run.state.downloads.length;
      if (n > 1) reasons.push(`the proof downloaded ${n} files; expected one`);
      else if (!got) reasons.push('the proof downloaded no file');
      else {
        // An empty result never confirms steps an AI wrote (as a zero-row proof below): the file passed its step's checks,
        // but a file with no data rows says nothing about whether the steps reach the data (an unticked filter does that).
        if (isEmptyFile(got)) reasons.push(PROOF_EMPTY_FILE);
        file = fileEvidence({ fileName: got.fileName, mimeType: got.mimeType, bytes: got.data.length, facts: got.facts }, masker);
      }
    } else if (input.expectFiles) {
      // Several downloads or a screenshot: each download step's checks already passed (a failing check failed the step
      // above). A download step that ran but brought no file (an optional one) fails the proof; one its `when` skipped
      // proves nothing and is not listed.
      const numberOf = (index: number) => offset + index + 1;
      const brought = new Set(run.state.downloads.map((d) => /^file_(\d+)$/.exec(d.binaryName)?.[1]).filter((x) => x !== undefined).map(Number));
      // An optional step that failed is logged 'skipped' with its error; one whose `when` was not met says so.
      const ran = (e: StepLogEntry) => e.status === 'ok' || (e.status === 'skipped' && e.note !== CONDITION_NOT_MET);
      const missed = run.state.log.filter((e) => ran(e) && 'download' in (steps[e.index] ?? {}) && !brought.has(e.index)).map((e) => numberOf(e.index));
      for (const n of missed) reasons.push(`the download in step ${n} brought no file in the proof`);
      const proven: StepFileEvidence[] = run.state.downloads.map((d) => ({
        step: numberOf(Number(/^file_(\d+)/.exec(d.binaryName)?.[1] ?? -1)),
        ...fileEvidence({ fileName: d.fileName, mimeType: d.mimeType, bytes: d.data.length, facts: d.facts }, masker),
      }));
      const screenshots = run.state.outputs.filter((o) => o.verb === 'screenshot').map((o) => numberOf(o.index));
      if (proven.length === 0 && screenshots.length === 0) reasons.push('the proof downloaded no file and took no screenshot');
      files = { files: proven, screenshots };
    } else {
      const v = verifyRows({
        rows: run.state.rows, evidence: run.state.evidence, output: input.output, requireGrounding: true, ungroundedFields: run.state.attributeFields,
      });
      reasons.push(...v.reasons);
      total = v.total;
      // Prove only judges agent-recorded scripts: an empty result is never evidence that a recorded script works.
      if (run.state.rows.length === 0) {
        reasons.length = 0;
        reasons.push('a zero-row proof cannot confirm recorded steps');
        return await traced(finish([], v.total, await shot()));
      }
    }
    if (input.checkFallbacksFrom !== undefined) {
      // Right after recording, the page is the one the candidates were validated on: the primary must match.
      const agentIntents = new Set(flattenSteps(steps.slice(Math.max(0, input.checkFallbacksFrom - offset))).map((s) => s.intent));
      for (const e of run.state.log) {
        if (e.status === 'ok' && (e.candidate ?? 0) > 0 && agentIntents.has(e.intent)) reasons.push(`step "${e.intent}" matched only by fallback ${e.candidate} during prove`);
      }
    }
    return await traced(finish(run.state.rows, total, await shot()));
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
    await session.close();
  }
}

/** The start of the 30-second window of the last code a step context typed from the TOTP Secret, or null (none, or no steps ran). */
function codeTypedAt(ctx: StepContext | undefined): number | null {
  const window = ctx ? lastCodeWindowOf(ctx) : undefined;
  return window === undefined ? null : window * TOTP_WINDOW_MS;
}
