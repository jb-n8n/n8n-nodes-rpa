import type { Page } from 'playwright-core';
import { NoFreeSessionError, openSession, violationMessage, type Session, type StorageState } from '../browser/session.js';
import { PolicyError } from '../steps/errors.js';
import { classifyFailure, DETECTED_PREFIX, shownFailure, stripShownPrefix, toErrorCode } from '../classify/classify.js';
import { BLOCKED_STOP, CODE_WORKFLOW_NOT_SET, groupSkipped, groupVarInvalid, inputTooLong } from '../messages.js';
import { effectivePolicy } from '../policy/derive.js';
import { loginDetectIndex } from '../policy/login-block.js';
import { loginBlockEnd, validateScript } from '../policy/validate.js';
import { createMasker, maskRequests, maskViolations, type Masker } from '../secrets/mask.js';
import { MAX_RENDERED } from '../secrets/render.js';
import { registerSecretVars, secretFillValues } from '../secrets/secret-fills.js';
import { secretTypingLimit, type SecretTargets } from '../secrets/secret-targets.js';
import { scriptHash } from '../sign.js';
import { MAX_SCREENSHOT_HEIGHT } from '../steps/handlers/capture.js';
import { runBinaryProblem } from '../steps/limits.js';
import { screenshotMasks } from '../steps/masks.js';
import { totpSecretProblem } from '../secrets/totp.js';
import { shownMessage } from '../steps/urls.js';
import { installInterrupts } from '../steps/interrupts.js';
import { lookAtPage, withPageLook } from '../steps/page-offers.js';
import { ALLOW_HOST, ALLOW_METHODS, ALLOW_PATH, groupValue, optionalGroups, parseScript } from '../steps/parse.js';
import { newRunState, runSteps, type StepContext } from '../steps/run.js';
import { evaluateWhileOpen } from '../steps/page-evaluate.js';
import { keptTrace, stopTrace, wantTrace, type SaveTrace } from '../trace/trace.js';
import type {
  BrowserEndpoint, CodeProvider, DownloadedFile, ErrorCode, FoundRequest, MissingControl, OutputSpec, PageInfo, PortalPolicy, PortalSecrets, RequestRecord, Row, RunState,
  Script, StepFailure, StepLogEntry, StepOutput, Violation,
} from '../types.js';
import { verifyRows } from '../verify/verify.js';
import { maskedPageText, openStartPage, pageInfo, START_TIMEOUT_MS, startPageFailure, startPlan, startProceeds } from './start-page.js';
import { checkTrust, type TrustInput } from './trust.js';

export const DEFAULT_BUDGET_MS = 180_000;
export const MAX_BUDGET_MS = 600_000;
export const CANCELLED = 'run cancelled';
const LIMIT_PREFIX = 'limit: ';

/** Input for one script-lane run. `script` is the raw step document; the trust gate checks it before it is parsed. */
export interface ScriptLaneInput {
  script: unknown;
  /** Signature, approver, signing key and the Require Signed Steps / Allow Unsigned Writes switches (lane/trust.ts). */
  trust: TrustInput;
  policy: PortalPolicy;
  /** Site Login secrets; absent without a Site Login. */
  secrets?: PortalSecrets;
  /** Supplies the one-time code for a signIn whose totp.source is 'workflow'. Required by such steps (CODE_WORKFLOW_NOT_SET). */
  codeProvider?: CodeProvider;
  /** How long signIn waits for codeProvider, in ms (default 120 000). */
  codeTimeoutMs?: number;
  /** Browser viewport; Playwright's default when absent. */
  viewport?: { width: number; height: number };
  vars?: Record<string, string>;
  /** The names in `vars` whose values are secrets (registerSecretVars): masked from the run start, typed only by a secret fill. */
  secretVars?: string[];
  /**
   * Where the secret variables' values may be typed (in n8n, the RPA Secret Variables credential's May Be Typed Into):
   * a step that would type one on a page or frame whose host is not listed is a fatal policy violation. Absent: no limit.
   */
  secretTargets?: SecretTargets;
  /** Row checks, run only after an extract step. Absent: rows are returned unchecked (none are required). */
  output?: OutputSpec;
  /** How the start page's status is read: 'classify' (default, v1) or 'report' (quick operations). */
  startStatus?: 'classify' | 'report';
  endpoint: BrowserEndpoint;
  budgetMs?: number;
  defaultStepTimeoutMs?: number;
  /** Aborting cancels the run: the browser session is closed and the result is `incomplete` / 'run cancelled'. */
  signal?: AbortSignal;
  /** Keep a scrubbed Playwright trace: on failure (default), always, or never. */
  saveTrace?: SaveTrace;
  /**
   * Report Every Missing Control: when a step's control is not found, the later steps that act on the same page are
   * checked too, without acting, and each one whose control is not there is named (steps/page-offers.ts). The import's
   * replay sets it (lane/draft.ts). Off by default: only the failed step's control is reported.
   */
  reportEveryMissing?: boolean;
  /** With a missing control, also give each name the page offers with its role (MissingControl.candidates): the agent entry's try sets it. */
  offerRoles?: boolean;
}

export type LaneSuccess = {
  ok: true; lane: 'script'; name: string | null; version: number | null; hash: string; rows: Row[]; files: DownloadedFile[];
  /** What screenshot, pdf and read steps produced, in step order (strings masked). */
  outputs: StepOutput[];
  log: StepLogEntry[]; violations: Violation[];
  /** Writes that were blocked and logged without ending the run (writeMode 'block'). */
  blockedRequests: RequestRecord[];
  /** The page the run ended on. */
  page: PageInfo;
  /** Row checks ran (an extract step ran). */
  verified: boolean;
  /** Row checks ran and the page stated a total equal to the row count. */
  confirmed: boolean;
  /** The POSTs the Fill and Submit window let through (method, masked host and path); empty without a window. */
  writes: RequestRecord[];
  /** True once a write left the browser: any non-safe request the session let through, except declared login POSTs. */
  submitted: boolean;
  /** True when signIn.changePassword set a new password in this run (the site took it); absent otherwise. */
  passwordChanged?: true;
  /** The optional groups the run skipped, with why (`exportSales is false`, `exportSales is not set`); absent when none. */
  skippedGroups?: SkippedGroup[];
  durationMs: number; trace?: Buffer;
  /** Why the trace that was asked for is not here (TRACE_TOO_LARGE); absent otherwise. */
  traceNote?: string;
  /** The import's test run only (policy.learnWrites): the writes it blocked from the steps' own page (masked), at most 50. */
  found?: FoundRequest[];
  /** How many more it blocked beyond those 50. */
  foundMore?: number;
};
/** An optional group a run skipped: its variable, its steps (from 1) and why. */
export type SkippedGroup = { name: string; from: number; to: number; why: string };
export type LaneFailure = {
  /** A setting of the run is wrong (an optional group's variable), not the site or the steps: refused before the browser opened. */
  configError?: true;
  /** busy because every session of the browser service was still in use when the session wait ended: nothing ran. */
  cause?: 'no_free_session';
  ok: false; code: ErrorCode; message: string; failure?: StepFailure; violations: Violation[]; log: StepLogEntry[];
  /** Writes that were blocked and logged before the run failed (writeMode 'block'); empty when none were. */
  blockedRequests: RequestRecord[];
  screenshot?: Buffer; durationMs: number; version?: number; hash?: string;
  lastCheckpoint?: number; credentialsSubmitted?: boolean; trace?: Buffer;
  /** Why the trace that was asked for is not here (TRACE_TOO_LARGE): the failure says so where its trace would be. */
  traceNote?: string;
  /** True once a write left the browser (any non-safe request the session let through, except declared login POSTs); absent otherwise. */
  submitted?: boolean;
  /** True when signIn.changePassword set a new password before the run failed; absent otherwise. */
  passwordChanged?: true;
  /**
   * The files earlier steps downloaded before a step failed, each one past its own step's checks, with the binary names
   * a success gives them: a run that fails late does not lose them. Absent when there were none.
   */
  files?: DownloadedFile[];
  /**
   * drift_detected because a browser step's control was not found: that control and what the page showed instead, then
   * (Report Every Missing Control) each later step on the same page whose control was not there either. Masked.
   */
  missingControls?: MissingControl[];
  /** The import's test run only (policy.learnWrites): the writes it blocked from the steps' own page (masked), at most 50. */
  found?: FoundRequest[];
  /** How many more it blocked beyond those 50. */
  foundMore?: number;
};
/**
 * Result of a script-lane run. On success: extracted rows or downloaded files, the masked step log and the
 * non-fatal violations that were blocked. On failure: an error code, a masked message, the failing step,
 * violations, a masked screenshot when a page was open, and resume info (`lastCheckpoint`, -1 when none was
 * reached; `credentialsSubmitted`) when steps ran. Every string and violation URL is masked.
 */
export type LaneResult = LaneSuccess | LaneFailure;

export { screenshotMasks } from '../steps/masks.js';

/** The steps of a raw step document: the document itself when it is an array, else its `steps`. */
const rawStepsOf = (raw: unknown): unknown => (Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? (raw as { steps?: unknown }).steps : undefined);
/** A raw step's signIn.totp, when it is an object. */
function totpOf(step: unknown): { source?: unknown } | undefined {
  const totp = (step as { signIn?: { totp?: { source?: unknown } } } | null)?.signIn?.totp;
  return !!totp && typeof totp === 'object' ? totp : undefined;
}

/**
 * Whether a raw step document has a signIn whose code comes from the workflow (totp.source 'workflow'). signIn is only
 * allowed at the top level. Never throws.
 */
export function takesCodeFromWorkflow(raw: unknown): boolean {
  const steps = rawStepsOf(raw);
  return Array.isArray(steps) && steps.some((s) => totpOf(s)?.source === 'workflow');
}

/**
 * Whether the steps make a code from the Site Login's TOTP Secret: a signIn with a `totp` step whose code is not from
 * the One-Time Code Workflow, at any depth (a paginate body included).
 */
export function typesCodeFromSecret(raw: unknown): boolean {
  const walk = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.some(walk);
    if (typeof v !== 'object' || v === null) return false;
    const totp = totpOf(v);
    if (totp && totp.source !== 'workflow') return true;
    return Object.values(v).some(walk);
  };
  return walk(rawStepsOf(raw));
}

/** The run's code provider settings for a step context: only the ones that are set. */
export function codeSettings(input: { codeProvider?: CodeProvider; codeTimeoutMs?: number }): { codeProvider?: CodeProvider; codeTimeoutMs?: number } {
  return {
    ...(input.codeProvider ? { codeProvider: input.codeProvider } : {}),
    ...(input.codeTimeoutMs !== undefined ? { codeTimeoutMs: input.codeTimeoutMs } : {}),
  };
}

/**
 * The run masker: the Site Login's password and TOTP Secret (when attached), the endpoint token, the signing key and the
 * secret variables' values; the Site Login's user name only as a whole word in its own case, and in data (rows, read
 * values) only when longer than 3 characters (Masker.mask).
 */
export function laneMasker(input: {
  secrets?: PortalSecrets; endpoint: BrowserEndpoint; signingKey?: string; vars?: Record<string, string>; secretVars?: readonly string[];
}): Masker {
  const masker = createMasker([input.secrets?.password, input.secrets?.totpSecret, input.endpoint.token, input.signingKey], { username: input.secrets?.username });
  registerSecretVars(input.secretVars, input.vars ?? {}, masker);
  return masker;
}

export function clampBudget(budgetMs?: number): number {
  const requested = typeof budgetMs === 'number' && Number.isFinite(budgetMs) ? budgetMs : DEFAULT_BUDGET_MS;
  return Math.min(Math.max(requested, 1000), MAX_BUDGET_MS);
}

/** `{ found }` when the import's test run found writes (masked), else nothing. */
function foundOf(session: Session, masker: Masker): { found?: FoundRequest[]; foundMore?: number } {
  const found = session.found;
  return found.length
    ? { found: found.map((f) => ({ step: f.step, method: f.method, host: masker.mask(f.host), path: masker.mask(f.path) })), ...(session.foundMore ? { foundMore: session.foundMore } : {}) }
    : {};
}

/**
 * For a signed run stopped by a write its steps may not send: how to allow it, as a line the review page takes
 * (`10 POST host/path`), when the host is a site the run may open (Sign Steps refuses any other). A POST to another site
 * (one it may only load files from) is pointed at the Site Login's Requests That Only Read instead. Nothing for a request
 * that cannot be allowed (another method, a path with a masked part).
 */
export function allowHint(v: Violation, index: number, policy: Pick<PortalPolicy, 'navHosts'>): string {
  // A URL the violation masked ([secret], a session segment) or cut at its length cap names no request to allow.
  if (v.kind !== 'write' || !v.method || v.url.length >= 300 || v.url.includes('[secret]') || v.url.includes('(…)') || !URL.canParse(v.url)) return '';
  const u = new URL(v.url);
  const method = v.method.toUpperCase();
  if (!ALLOW_METHODS.includes(method) || !ALLOW_HOST.test(u.host) || !ALLOW_PATH.test(u.pathname)) return '';
  if (!policy.navHosts.includes(u.host.toLowerCase())) {
    return method === 'POST'
      ? `. ${u.host} is not a site the run may open, so a step cannot be allowed to send it. If it only reads, list "POST ${u.host}${u.pathname}" under Requests That Only Read on the RPA Site Login`
      : '';
  }
  return `. To allow it, sign these steps again on the import form and add "${index + 1} ${method} ${u.host}${u.pathname}" under Other requests to allow`;
}

/** `passwordChanged: true` for a result when signIn.changePassword set a new password in the run, else nothing. */
const changed = (s: RunState): { passwordChanged?: true } => (s.passwordChanged ? { passwordChanged: true } : {});

export function laneFailure(t0: number, masker: Masker, code: ErrorCode, message: string, extra: Partial<LaneFailure> = {}): LaneFailure {
  const { violations = [], blockedRequests = [], ...rest } = extra;
  return {
    ok: false, code, message, log: [], durationMs: Date.now() - t0, ...rest,
    violations: maskViolations(violations, masker),
    blockedRequests: maskRequests(blockedRequests, masker),
  };
}

/** Whether a run records a browser trace at all under this mode (default 'onFailure'); wantTrace decides if it is kept. */
export const traceOn = (mode: SaveTrace | undefined): boolean => (mode ?? 'onFailure') !== 'never';

export function maskLog(log: StepLogEntry[], masker: Masker): StepLogEntry[] {
  return log.map((e) => ({ ...e, intent: masker.mask(e.intent) }));
}

/** A guarded browser session with the run's single deadline and cancel signal attached. */
export interface LaneRuntime {
  readonly session: Session;
  readonly masker: Masker;
  readonly budget: number;
  /** Absolute end of the run (Date.now() scale); the session closes as 'budget' at this time. */
  readonly deadline: number;
  readonly timedOut: boolean;
  /**
   * Run-level outcomes that override step-level classification, in priority order:
   * a fatal violation, then a spontaneous browser disconnect, then caller cancellation, then the run budget.
   */
  override(where?: string, allowDetected?: boolean): { code: ErrorCode; message: string } | null;
  /** Clears the timer and abort listener and closes the session (saving a running trace first). */
  dispose(): Promise<void>;
}

/**
 * Opens the guarded session for a run. Throws BrowserUnavailableError when the browser cannot be reached (its
 * NoFreeSessionError when the browser service had no free session: openFailure). The wait for a free session
 * (endpoint.sessionWaitMs) comes first and is not part of the budget: the budget starts once the session is granted,
 * so a run that waited still gets all of it. Cancelling the run stops the wait at once.
 */
export async function openLaneRuntime(opts: {
  endpoint: BrowserEndpoint; policy: PortalPolicy; masker: Masker; budgetMs?: number; signal?: AbortSignal; trace: boolean;
  viewport?: { width: number; height: number };
}): Promise<LaneRuntime> {
  const budget = clampBudget(opts.budgetMs);
  const session = await openSession({
    endpoint: opts.endpoint, policy: opts.policy, masker: opts.masker, trace: opts.trace, ...(opts.viewport ? { viewport: opts.viewport } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const deadline = Date.now() + budget;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void session.close('budget'); }, Math.max(1, deadline - Date.now()));
  const onAbort = () => { void session.close('caller'); };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) onAbort();
  const masker = opts.masker;
  return {
    session, masker, budget, deadline,
    get timedOut() { return timedOut; },
    override(where?: string, allowDetected = false) {
      const fatal = session.violations.find((v) => v.fatal);
      if (fatal) return { code: 'policy_violation', message: masker.mask(violationMessage(fatal, opts.policy)) };
      if (session.closeReason === 'disconnected') return { code: 'browser_unavailable', message: 'the browser disconnected during the run' };
      if (session.closeReason === 'caller') return { code: 'incomplete', message: CANCELLED };
      if (timedOut && !allowDetected) return { code: 'incomplete', message: masker.mask(`run budget of ${budget} ms ran out${where ? ` at "${where}"` : ''}`) };
      return null;
    },
    async dispose() {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      await session.close();
    },
  };
}

/**
 * The code of a run whose browser did not open (openLaneRuntime threw): policy_violation for a private address on the
 * policy (a policy decision, not an unreachable browser); busy, cause no_free_session, when the browser service's gate
 * still answered busy when the session wait ended (nothing ran); browser_unavailable for everything else, a draining
 * replica, a refused token or connection and a wrong address included.
 */
export function openFailure(err: unknown): { code: ErrorCode; cause?: 'no_free_session' } {
  if (err instanceof PolicyError) return { code: 'policy_violation' };
  if (err instanceof NoFreeSessionError && err.answer === 'busy') return { code: 'busy', cause: 'no_free_session' };
  return { code: 'browser_unavailable' };
}

/** What a script-lane run leaves behind for the agent lane (present once the steps ran). */
export interface ScriptRun {
  result: LaneResult;
  ctx?: StepContext;
  state?: RunState;
  script?: Script;
  /** The page URL right after the script's login block passed (captured only when the session may be kept). */
  postLoginUrl?: string;
  /** The healing session's cookies and storage at that moment, for prove to reuse instead of signing in again. */
  storageState?: StorageState;
  /**
   * The same, captured right before the login block's detect (after the sign-in and its own steps). Prove resumes here
   * only when that detect is the step that failed and the agent re-anchored it.
   */
  beforeDetect?: { url: string; storageState: StorageState };
}

/** A masked failure screenshot: full page unless the page is taller than a screenshot may be (then the viewport). */
async function failureScreenshot(page: Page, secrets: PortalSecrets | undefined, masker: Masker): Promise<Buffer | undefined> {
  const height = await evaluateWhileOpen(page, (p) => p.evaluate(() => document.documentElement?.scrollHeight ?? 0)).catch(() => 0);
  return page.screenshot({ fullPage: height <= MAX_SCREENSHOT_HEIGHT, mask: screenshotMasks(page, secrets, secretFillValues(masker)) }).catch(() => undefined);
}

async function executeScript(
  input: ScriptLaneInput, script: Script, runtime: LaneRuntime, t0: number, version: number | undefined, hash: string, capture: boolean,
  /** Receives the run state as soon as it exists, so the caller's catch path can still tell whether a write went out. */
  live: { state?: RunState } = {},
  /** The trust gate verified a signature: only then may a fill with `secret` type. */
  signed = false,
): Promise<ScriptRun> {
  const { session, masker } = runtime;
  const fail = (code: ErrorCode, message: string, extra: Partial<LaneFailure> = {}) =>
    laneFailure(t0, masker, code, message, { ...(version !== undefined ? { version } : {}), hash, blockedRequests: session.blockedRequests, ...foundOf(session, masker), ...extra });
  const interrupts = await installInterrupts(session.page, script.interrupts);
  // The start page: the document's startUrl, or steps[0] itself when startUrl came from its goto (never loaded twice).
  const plan = startPlan(input.script, script);
  const defaultTimeoutMs = input.defaultStepTimeoutMs ?? 8000;
  const startTimeoutMs = plan.firstStep === 1 ? (script.steps[0].timeoutMs ?? defaultTimeoutMs) : START_TIMEOUT_MS;
  const statusMode = input.startStatus ?? 'classify';
  const startedAt = Date.now();
  const start = await openStartPage(session.page, plan.url, { policy: input.policy, masker, timeoutMs: startTimeoutMs, waitUntil: plan.waitUntil });
  if (!startProceeds(start, statusMode)) {
    // A redirect hop's address check may still be pending: a late private hop must win over the start-page status.
    await session.idle();
    const f = startPageFailure(runtime, start, statusMode);
    return { result: fail(f.code, f.message, { violations: session.violations }) };
  }
  const state = newRunState();
  live.state = state;
  if (plan.firstStep === 1) {
    const s0 = script.steps[0];
    state.log.push({ index: 0, intent: s0.intent, status: 'ok', ms: Date.now() - startedAt, note: 'start page' });
    if (s0.checkpoint) state.lastCheckpoint = 0;
  }

  const ctx: StepContext = {
    page: session.page, script, policy: input.policy, secrets: input.secrets, vars: input.vars ?? {}, signed,
    ...(input.secretTargets ? { secretTyping: secretTypingLimit(input.secretTargets, input.secretVars, input.vars ?? {}) } : {}),
    masker, defaultTimeoutMs, violations: session.violations, interrupts, stepHooks: session.stepHooks, ...codeSettings(input),
    ...(input.output?.emptyPattern ? { emptyPattern: input.output.emptyPattern } : {}),
    ...(session.writeWindow ? { writeWindow: session.writeWindow } : {}),
    armSubmit: (target) => session.armSubmit(target),
    armAllow: (targets) => session.armAllow(targets),
    noteStep: (index) => session.noteStep(index),
  };
  // Once a write left the browser (any request the session let through that writes: a window POST, a submit, a download
  // through a form, a plain click on a form posting to an allowed submission), every result says so.
  const wrote = (s: RunState) => s.submitted || session.writesSent > 0;
  const loginEnd = capture ? loginBlockEnd(script) : -1;
  const seen: { postLoginUrl?: string; storageState?: StorageState; beforeDetect?: ScriptRun['beforeDetect'] } = {};
  const detectAt = loginDetectIndex(script, loginEnd);
  /** The session's cookies and storage and the page it is on, for prove to reuse instead of signing in again. */
  const snap = async () => {
    const storageState = await ctx.page.context().storageState().catch(() => undefined);
    return storageState ? { url: ctx.page.url(), storageState } : undefined;
  };
  const afterStep = async (i: number) => {
    // Right before the login block's detect: kept apart, used only if that detect fails.
    if (detectAt > 0 && i === detectAt - 1) { seen.beforeDetect = await snap(); return; }
    if (i !== loginEnd) return;
    // Right after sign-in: what prove reuses so it never submits the credentials a second time.
    const s = await snap();
    if (s) Object.assign(seen, { postLoginUrl: s.url, storageState: s.storageState });
  };
  const res = await runSteps(ctx, script.steps, state, { afterStep, startAt: plan.firstStep });
  // Address checks that finish after their request must land before the outcome is decided.
  await session.idle();
  const keep = { ctx, state: res.state, script, ...seen };
  if (!res.ok) {
    const screenshot = await failureScreenshot(ctx.page, input.secrets, masker);
    const failure = { ...res.failure, intent: masker.mask(res.failure.intent), message: masker.mask(res.failure.message) };
    const base = {
      failure, violations: session.violations, log: maskLog(res.state.log, masker), screenshot,
      lastCheckpoint: res.state.lastCheckpoint, credentialsSubmitted: res.state.credentialsSubmitted,
      ...(wrote(res.state) ? { submitted: true } : {}), ...changed(res.state),
    };
    const o = runtime.override(res.failure.intent, res.failure.message.startsWith(DETECTED_PREFIX));
    if (o) {
      const kept = filesOnFailure(o.code, res.state, session.violations);
      // A step that only says it was stopped gets the violation's own message (off-list site, private address). So does
      // any step when the run ended on a private address: the step's own error is only a consequence of it.
      const firstFatal = session.violations.find((v) => v.fatal);
      const detail = res.failure.message === BLOCKED_STOP || firstFatal?.kind === 'private' ? o.message : res.failure.message;
      const how = signed && firstFatal ? allowHint(firstFatal, res.failure.index, input.policy) : '';
      return { result: fail(o.code, o.code === 'policy_violation' ? masker.mask(`${res.failure.intent}: ${detail}${how}`) : o.message, { ...base, ...kept }), ...keep };
    }
    const pageText = await maskedPageText(ctx.page, masker);
    const loginConfirmed = Object.values(res.state.detected).includes('logged_in');
    const cls = classifyFailure({ violations: session.violations, failure: res.failure, pageText, loginConfirmed });
    const code = toErrorCode(cls);
    const shown = shownFailure(res.failure.intent, res.failure.message, res.failure.index);
    // A control that is not there: one look at what the page shows instead, after the step's own wait (no second wait).
    // Only the lane's message and missingControls carry it: the step's own failure (what self-repair reads) stays as it was.
    const look = code === 'drift_detected' && res.missing
      ? await lookAtPage({
        page: ctx.page, policy: input.policy, masker, vars: ctx.vars, steps: script.steps, failed: res.failure.index, missing: res.missing,
        every: input.reportEveryMissing === true, roles: input.offerRoles === true,
      })
      : undefined;
    const message = masker.mask(look ? withPageLook(shown, look) : shown);
    const kept = filesOnFailure(code, res.state, session.violations);
    return { result: fail(code, message, { ...base, ...(look ? { missingControls: look.controls } : {}), ...kept }), ...keep };
  }
  const tail = {
    violations: session.violations, log: maskLog(res.state.log, masker),
    lastCheckpoint: res.state.lastCheckpoint, credentialsSubmitted: res.state.credentialsSubmitted,
    ...(wrote(res.state) ? { submitted: true } : {}), ...changed(res.state),
  };
  const o = runtime.override();
  if (o) return { result: fail(o.code, o.message, tail), ...keep };
  // Every capture and download of the run counts toward one cap.
  const tooMuch = runBinaryProblem(res.state);
  if (tooMuch) return { result: fail('incomplete', stripShownPrefix(tooMuch), tail), ...keep };
  // Row checks run only when an extract step ran, and only the configured ones.
  let verified = false;
  let confirmed = false;
  if (res.state.extractRan) {
    const v = verifyRows({
      rows: res.state.rows, evidence: res.state.evidence, output: input.output ?? {}, requireGrounding: true, ungroundedFields: res.state.attributeFields,
    });
    // Reasons quote row values (IDs can be URLs): shown like every other message.
    if (!v.ok) return { result: fail('incomplete', shownMessage(v.reasons.join('; '), masker), tail), ...keep };
    verified = true;
    confirmed = v.total !== null && v.total === res.state.rows.length;
  }
  const page = await pageInfo(ctx.page, session.lastDocument, masker);
  return {
    result: {
      ok: true, lane: 'script', name: script.name ?? null, version: version ?? null, hash, rows: res.state.rows, files: res.state.downloads,
      outputs: res.state.outputs,
      log: maskLog(res.state.log, masker), violations: maskViolations(session.violations, masker),
      blockedRequests: maskRequests(session.blockedRequests, masker),
      page, verified, confirmed,
      writes: (session.writeWindow?.posts ?? []).map((p) => ({ method: p.method, host: masker.mask(p.host), path: masker.mask(p.path) })),
      submitted: wrote(res.state), ...changed(res.state), ...foundOf(session, masker),
      durationMs: Date.now() - t0,
    },
    ...keep,
  };
}

/**
 * The failures that may hand back the files earlier steps downloaded: ordinary site failures that are not about
 * protection. drift_detected (a control or page changed), not_found (the page says there is nothing), site_down (the
 * site did not answer) and incomplete (the run ran out of time, was cancelled, or a check on what it read failed).
 * Never policy_violation, script_untrusted, a login, code or breaker code (login_failed, account_locked, auth_blocked,
 * locked_out, busy, password_change_failed), browser_unavailable or runner_unavailable: an allow-list, so a new code
 * returns no file until it is added here on purpose.
 */
export const FILES_ON_FAILURE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['drift_detected', 'not_found', 'site_down', 'incomplete']);

/**
 * `{ files }` for a failed run: only for a code in FILES_ON_FAILURE, only when the session recorded no fatal violation
 * (a stopped request, an off-list site, a refused secret: the stop is the protection, so nothing fetched before it is
 * handed over), and only the files a success would have returned at that point: each download already passed its own
 * step's type and checks before the run kept it, and the run's binary cap is applied as a success applies it (with the
 * run's captures counted), a file that would go over it is dropped. `{}` when no file is left.
 */
export function filesOnFailure(code: ErrorCode, state: Pick<RunState, 'outputs' | 'downloads'>, violations: Violation[]): { files?: DownloadedFile[] } {
  if (!FILES_ON_FAILURE.has(code) || violations.some((v) => v.fatal) || state.downloads.length === 0) return {};
  const files: DownloadedFile[] = [];
  for (const file of state.downloads) if (!runBinaryProblem({ outputs: state.outputs, downloads: [...files, file] })) files.push(file);
  return files.length ? { files } : {};
}

/**
 * Pre-flight (signature, shape, policy), then the guarded run. With `keepSessionOnDrift`, a drift failure returns the
 * live runtime (not disposed) so the agent lane can continue on the same page; otherwise the trace is attached as asked
 * and the session is closed.
 */
export async function startScriptLane(
  input: ScriptLaneInput, opts: { keepSessionOnDrift?: boolean; t0?: number } = {},
): Promise<{ run: ScriptRun; runtime?: LaneRuntime }> {
  const t0 = opts.t0 ?? Date.now();
  // Built first: the gate's messages carry names and hosts, and every result string is masked.
  const masker = laneMasker({ secrets: input.secrets, endpoint: input.endpoint, signingKey: input.trust.key, vars: input.vars, secretVars: input.secretVars });
  // The trust gate runs before the steps are parsed for the run and before any browser opens.
  const gate = checkTrust(input.script, input.trust, { policy: input.policy, firstRun: false });
  if (!gate.ok) return { run: { result: laneFailure(t0, masker, gate.code, masker.mask(gate.message)) } };
  let script: Script;
  try {
    script = parseScript(input.script, { defaultStartUrl: input.policy.startUrl });
  } catch (err) {
    return { run: { result: laneFailure(t0, masker, 'policy_violation', masker.mask((err as Error).message)) } };
  }
  const version = script.version;
  const hash = scriptHash(input.script);
  // Steps that take the sign-in code from a workflow cannot run without one: refused before any browser opens.
  if (!input.codeProvider && takesCodeFromWorkflow(input.script)) {
    return { run: { result: laneFailure(t0, masker, 'policy_violation', CODE_WORKFLOW_NOT_SET, { version, hash }) } };
  }
  // The policy the run uses: block-and-log writes only for unsigned steps without a Site Login, and
  // for Run Steps without a Site Login the declared submit / download.via targets on navigation hosts as the allowed
  // submissions. Built before validation: its allowedSubmits are what the declared targets are checked against.
  const policy = effectivePolicy(input.policy, script, { signed: gate.signed, hasSecrets: input.secrets !== undefined });
  const laneInput: ScriptLaneInput = { ...input, policy };
  const policyResult = validateScript(script, { policy, secrets: input.secrets, mode: 'load' });
  if (!policyResult.ok) {
    // A load that breaks only limits is incomplete with the limit named; anything else is a policy violation.
    const onlyLimits = policyResult.violations.every((v) => v.startsWith(LIMIT_PREFIX));
    const message = policyResult.violations.map(stripShownPrefix).join('; ');
    return { run: { result: laneFailure(t0, masker, onlyLimits ? 'incomplete' : 'policy_violation', masker.mask(message), { version, hash }) } };
  }
  // An optional group's variable is true or false (any case, spaces trimmed), or has no value, which skips the group.
  // Anything else is a configuration error, before the browser opens, that says where to set it.
  const groups = optionalGroups(script.steps).map((g) => ({ ...g, value: groupValue(input.vars?.[g.name]) }));
  for (const g of groups) {
    if (g.value === 'invalid') {
      return { run: { result: { ...laneFailure(t0, masker, 'policy_violation', masker.mask(groupVarInvalid(g.name, g.from, g.to)), { version, hash }), configError: true } } };
    }
  }
  // A TOTP Secret that cannot make codes stops a run whose steps make a code from it, before the password is typed: the
  // code would be wrong, and a wrong code after the right password counts against the account. A run that types no code
  // from it is not stopped by it.
  const totpProblem = input.secrets?.totpSecret && typesCodeFromSecret(script.steps) ? totpSecretProblem(input.secrets.totpSecret) : undefined;
  if (totpProblem) return { run: { result: { ...laneFailure(t0, masker, 'policy_violation', totpProblem, { version, hash }), configError: true } } };
  const skippedGroups = groups.flatMap((g) => (g.value === 'true' ? [] : [{ name: g.name, from: g.from, to: g.to, why: groupSkipped(g.name, g.value === 'unset' ? 'unset' : 'false') }]));
  for (const [name, value] of Object.entries(input.vars ?? {})) {
    if (typeof value === 'string' && value.length > MAX_RENDERED) {
      return { run: { result: laneFailure(t0, masker, 'incomplete', masker.mask(stripShownPrefix(inputTooLong(name.slice(0, 100), MAX_RENDERED))), { version, hash }) } };
    }
  }
  if (input.signal?.aborted) return { run: { result: laneFailure(t0, masker, 'incomplete', CANCELLED, { version, hash }) } };
  let runtime: LaneRuntime;
  try {
    runtime = await openLaneRuntime({
      endpoint: input.endpoint, policy, masker, budgetMs: input.budgetMs, signal: input.signal,
      trace: traceOn(input.saveTrace), ...(input.viewport ? { viewport: input.viewport } : {}),
    });
  } catch (err) {
    // Cancelled while waiting for a free browser session: the caller's cancellation, not an unreachable browser.
    if (input.signal?.aborted) return { run: { result: laneFailure(t0, masker, 'incomplete', CANCELLED, { version, hash }) } };
    const { code, ...cause } = openFailure(err);
    return { run: { result: laneFailure(t0, masker, code, masker.mask((err as Error).message), { version, hash, ...cause }) } };
  }
  let run: ScriptRun;
  const live: { state?: RunState } = {};
  try {
    run = await executeScript(laneInput, script, runtime, t0, version, hash, !!opts.keepSessionOnDrift, live, gate.signed);
  } catch (err) {
    const message = shownMessage(String((err as Error)?.message ?? err), masker);
    const o = runtime.override();
    // Any write that went out before the throw still counts.
    const wrote = !!live.state?.submitted || runtime.session.writesSent > 0;
    const extra = {
      violations: runtime.session.violations, blockedRequests: runtime.session.blockedRequests, version, hash,
      ...(wrote ? { submitted: true } : {}), ...(live.state ? changed(live.state) : {}),
    };
    run = { result: o ? laneFailure(t0, masker, o.code, o.code === 'policy_violation' ? message : o.message, extra) : laneFailure(t0, masker, 'incomplete', message, extra) };
  }
  if (run.result.ok && skippedGroups.length) run = { ...run, result: { ...run.result, skippedGroups } };
  const r = run.result;
  if (opts.keepSessionOnDrift && !r.ok && r.code === 'drift_detected' && run.ctx && !runtime.session.closed) return { run, runtime };
  try {
    if (wantTrace(input.saveTrace, r.ok)) {
      const kept = await keptTrace(stopTrace(runtime.session, { masker, policy }));
      if (kept) run = { ...run, result: { ...r, ...kept } };
    }
  } finally {
    await runtime.dispose();
  }
  return { run };
}

/**
 * Runs an approved script: verifies the signature, parses and policy-checks it, opens a guarded browser
 * session, runs the steps under the run budget, then verifies rows (grounded) or file outputs. Never throws;
 * every outcome is a LaneResult. Precedence on failure: policy_violation, browser_unavailable (disconnect),
 * cancellation, budget, then step classification.
 */
export async function runScriptLane(input: ScriptLaneInput): Promise<LaneResult> {
  return (await startScriptLane(input)).run.result;
}
