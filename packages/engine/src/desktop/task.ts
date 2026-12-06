// The desktop lane: one run of a desktop step set on a desktop runner. Parallel to the browser's script lane and
// returning the same result shapes (LaneSuccess, TaskFailure), so the node consumes both alike. n8n stays the trust
// root: the signature is verified here, before anything connects; the runner only enforces its local floor.

import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright-core';
import { DEFAULT_MAX_ACTIONS, modelErrorText } from '../agent/loop.js';
import { countingModel, type ChatMessage, type ChatModel } from '../agent/model.js';
import { clampAgentBudget, PROVE_RESERVE_MS } from '../lane/agent-lane.js';
import { stripShownPrefix } from '../classify/classify.js';
import { CANCELLED, clampBudget, laneFailure, type LaneSuccess } from '../lane/script-lane.js';
import type { AgentActionSummary, TaskFailure } from '../lane/task.js';
import { approvalAi, hasSignature, trustInputRefusal, verifyApproval, type TrustInput, type TrustResult } from '../lane/trust.js';
import { effectiveAi, type AiPolicy } from '../ai-setting.js';
import {
  DESKTOP_UNSIGNED_WRITES, desktopNotInteractive, desktopStepFailure, inputTooLong, nameMismatch, RUNNER_BUSY, runnerAppMissing, runnerAppNotAllowed, secretAppNotListed,
  runnerTooOldFor, UNSIGNED_REQUIRED, UNSIGNED_SECRET_VARIABLE, versionMismatch, AGENT_OUT_OF_BUDGET, REPAIR_ALREADY_RAN, WENT_IN_CIRCLES, withCost,
} from '../messages.js';
import { createMasker, type Masker } from '../secrets/mask.js';
import { MAX_RENDERED } from '../secrets/render.js';
import { registerSecretVars } from '../secrets/secret-fills.js';
import { appFileName, appListed, type SecretTargets } from '../secrets/secret-targets.js';
import { scriptHash } from '../sign.js';
import { FILE_CHECK_FAILED_PREFIX } from '../steps/file-check.js';
import { tableHeaders } from '../steps/handlers/capture.js';
import { runBinaryProblem } from '../steps/limits.js';
import { parseDesktopScript } from '../steps/parse.js';
import { sleep } from '../steps/poll.js';
import { newRunState, runSteps, type StepContext } from '../steps/run.js';
import type { DesktopScript, DesktopTable, DownloadedFile, ErrorCode, PortalPolicy, RunState, Script, Step, StepLogEntry, StepOutput } from '../types.js';
import { connectRunner, helloRefusal, RUNNER_CONNECT_TIMEOUT_MS, type Lease, type RunnerClient, type RunnerEndpoint } from './client.js';
import {
  CONTROL_FIRST_HELLO_MS, CONTROL_NOTHING_RAN, ControlConnectError, controlMachineNotReady, controlOutcomeUnknown, ControlTransport, type ControlClock, type ControlEndpoint,
} from './control-client.js';
import { CONTROL_LIMITS } from './control-protocol.js';
import type { ResumeBudget } from './resumable.js';
import { peerText } from './peer-text.js';
import {
  DesktopUnavailableError, ElementCannotActError, ElementNotFoundError, ElementNotUniqueError, ExpectedFileMissingError, NoRunError, PolicyRefusedError,
  RowNotFoundError, RowsNotUniqueError, RUNNER_0_3, RunnerBusyError, RunnerConnectError, RunnerDisconnectedError, RunnerError, RunnerTimeoutError,
  runnerVersionBelow, RUNNER_ERROR_CODES,
} from './protocol.js';
import { needsRunner03 } from './rows.js';
import { failureEvidence, type EvidenceMode } from './evidence.js';
import { createDesktopSurface, DesktopDriftError, MIN_MASKED_TYPED, RunnerTooOldError, type DesktopSurface } from './surface.js';
import './handlers.js';
import { unrepairable, type FailedPart } from './repair/patch.js';
import { proveDesktopRepair, type DesktopProofEvidence } from './repair/prove.js';
import { desktopRepairProposal, type DesktopRepairProposal } from './repair/proposal.js';
import { repairStopReport } from './repair/stop-report.js';
import { runDesktopRepairSession, type FailureClass, type RepairStopReason } from './repair/session.js';

/** One desktop run. Apart from the abort signal, everything is JSON-serialisable. */
export interface DesktopTaskInput {
  /** The raw step document (`surface: "desktop"`). */
  script: unknown;
  trust: TrustInput;
  /** The RPA Desktop Runner credential: the direct connection. Exactly one of runner and control. */
  runner?: RunnerEndpoint;
  /** Through RPA Control: its credential and the run's machine or pool. Exactly one of runner and control. */
  control?: ControlEndpoint;
  vars?: Record<string, string>;
  /**
   * The names in `vars` whose values are secrets (in n8n, the RPA Secret Variables credential): masked from the run start
   * like the token, refused by every template except a fill whose value is exactly that one {{var.name}}, and typed only
   * by signed steps.
   */
  secretVars?: string[];
  /**
   * Where the secret variables' values may be typed (in n8n, the RPA Secret Variables credential's May Be Typed Into):
   * a run whose app.exe file name is not one of `apps` is refused (policy_violation) before it connects to the runner, so
   * before the app starts. Absent: no limit.
   */
  secretTargets?: SecretTargets;
  budgetMs?: number;
  defaultStepTimeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Direct connection: how long run.begin retries a busy runner (default: the lease plus 15 s, defaultBusyWaitMs; never
   * past the budget). 0: fail at the first refusal. Through RPA Control a busy runner is not waited for: the connection
   * closes with runner_busy and RPA Control is asked again, within the control's waitMs.
   */
  busyWaitMs?: number;
  /** The run's lease on the runner, renewed every third of it (5000..600000; default 30 s, through RPA Control 60 s). */
  leaseMs?: number;
  /** AI repair: present only when repair is on and a chat model is connected. */
  repair?: DesktopRepairInput;
  /** Failure evidence of a failed step (evidence.ts): take it, or only say why there is none. Absent: none at all. */
  evidence?: EvidenceMode;
}

/** AI repair of a desktop run (signed steps only). */
export interface DesktopRepairInput {
  model: ChatModel;
  /** What the automation is for (the node's Goal): context for the model. */
  goal?: string;
  /** Clamped to 1..200 actions and 1,000..1,000,000 tokens. */
  agentBudget?: { maxActions?: number; maxTokens?: number };
  /** A repair already ran in this execution: no repair, drift is reported with the reason. */
  alreadyRan?: boolean;
  /** Why AI repair does not run this time (a failed repair is held): no repair, the drift carries this text. */
  held?: string;
  /** Tests: a fixed wait for the steps the repair runs on after a fix (default: repair/session.ts runOnWaitMs). */
  runOnWaitMs?: number;
  /**
   * The node's Show the Model Screenshots: each view may also go to the chat model as the runner's screenshot of the
   * app's windows, masked by the runner and labelled with the view's ref numbers. Pictures go only when the approval and
   * the instance policy allow them too (effectiveAi). No picture when the runner cannot make one with every such control
   * covered, when it is too old, or once the chat model did not take one: the text view goes on alone.
   */
  pictures?: boolean;
  /** The instance policy's `ai` (effectiveAi): absent without a policy or without the key, which is "on". */
  aiPolicy?: AiPolicy;
  /**
   * DEBUG, for an engine script that films a demo only (the node never sets it): writes every screenshot sent to the
   * model and every move it made to this local folder (repair/film.ts).
   */
  debugFilmDir?: string;
}

/**
 * A desktop run that drifted and was repaired: the proposal (version N+1, no write flags) waits for a person. The run's
 * outputs and files are returned only when every step ran in the proof (no write and nothing held).
 */
export interface DesktopRepairSuccess {
  ok: true;
  lane: 'agent';
  surface: 'desktop';
  name: string | null;
  version: number | null;
  hash: string;
  /** True when the proof ran every step (no declared write, nothing held for approval). */
  completed: boolean;
  files: DownloadedFile[];
  outputs: StepOutput[];
  proposal: DesktopRepairProposal;
  digest: string;
  proof: DesktopProofEvidence;
  agentLog: AgentActionSummary[];
  log: StepLogEntry[];
  tokens: number;
  llmCalls: number;
  /** Screenshots the model got, and about how many of `tokens` they took (an estimate). */
  pictures?: { count: number; tokens: number };
  /** Set when the chat model did not take a screenshot and the repair went on with the text view only. */
  pictureNote?: string;
  transcript: ChatMessage[];
  durationMs: number;
  /** What the repair did, one sentence (masked). */
  note: string;
  /**
   * Why the repair stopped before the end of the steps (null: nothing stopped), one value of REPAIR_STOP_REASONS: the
   * repair's own stop when it has one, else the proof's (the repair ran every step and only the proof stopped).
   */
  stopReason: RepairStopReason | null;
  /** The step (1-based) of that same stop, or null. */
  stoppedAtStep: number | null;
  /**
   * One plain sentence that says where and why it stopped and, for no_write_control, what to change (masked). When the
   * proof stopped at an earlier step, or for another reason at the same step, it says so too, the earlier stop first.
   * Empty when nothing stopped.
   */
  stopLine: string;
  submitted: false;
}
/**
 * Through RPA Control: the machine the run reached (its name from RPA Control's `ready`) and the channel (the id in RPA
 * Control's audit record of the run); on a refusal, RPA Control's error code (no_free_machine, machine_revoked, ...);
 * `outcomeUnknown` when, after run.begin was sent to the machine, the connection ended without this end ending it or a
 * call got no answer: the steps may have run, in part or in full, so the run must not be repeated without a person
 * checking. Before run.begin nothing can have run, and the failure says so instead. Each is masked like the run's
 * messages.
 */
export interface DesktopControlFacts { machine?: string; channel?: string; controlError?: string; outcomeUnknown?: true }
export type DesktopTaskResult = (LaneSuccess | DesktopRepairSuccess | TaskFailure) & DesktopControlFacts;

/** Why a desktop repair is not attempted (appended to the drift message). */
export const DESKTOP_REPAIR_NEEDS_SIGNED = 'AI repair of desktop steps needs signed steps';
export const DESKTOP_REPAIR_AFTER_WRITE = 'AI repair is not available once a write step ran in this run';
export const DESKTOP_REPAIR_NOT_RESPONDING = 'AI repair not attempted: the control was found but did not respond';
export const DESKTOP_REPAIR_FILE_CHECK = "AI repair not attempted: the file's checks failed";
/** The proof did not pass: nothing is proposed. */
export const DESKTOP_REPAIR_WITHHELD = 'repaired steps withheld: the proof in a fresh session did not pass';
/** How long the repair run keeps the runner for its proof. */
export const PROOF_RESERVE_MS = 30_000;

export const DEFAULT_LEASE_MS = 30_000;
/**
 * The lease through RPA Control: longer than a direct one, because a connection through a service and a load balancer
 * can stall for longer before it is given up.
 */
export const DEFAULT_CONTROL_LEASE_MS = 60_000;
/** Refused before anything connects: the run names both ways to a runner, or neither. */
export const DESKTOP_ONE_CONNECTION = 'A desktop run needs exactly one way to its runner: the RPA Desktop Runner credential (direct) or RPA Control.';
/** How much longer than a lease a busy runner is waited for by default. */
const BUSY_WAIT_MARGIN_MS = 15_000;
/**
 * The default busy wait for a run with this lease: the lease plus 15 s. A run whose n8n stopped mid-run holds the
 * runner until its lease runs out (it sends no more heartbeats, and it had the same lease when the node's defaults
 * apply), so waiting the lease plus a margin lets the next run start instead of failing busy just before the lock frees.
 */
export const defaultBusyWaitMs = (leaseMs: number): number => leaseMs + BUSY_WAIT_MARGIN_MS;
const BUSY_RETRY_MS = 1_000;
/**
 * Appended when the runner no longer knows the run (no_run, or a heartbeat told so): the run always sends its own
 * runId, so the run ended on the runner's side.
 */
export const LEASE_LOST = 'the runner no longer has this run: its lease ran out or the runner restarted';
const END_WAIT_MS = 5_000;

/** Desktop steps have no browser page: any browser code reaching for it fails loudly instead of acting. */
const NO_PAGE = new Proxy({}, { get() { throw new Error('a desktop run has no browser page'); } }) as Page;
/** Desktop steps have no network policy (the runner's local policy is the floor): an allow-nothing policy for StepContext. */
const NO_NETWORK: PortalPolicy = { startUrl: 'about:blank', navHosts: [], subresourceHosts: [], login: [], allowedSubmits: [] };

const refuse = (message: string): TrustResult => ({ ok: false, code: 'script_untrusted', message });

/**
 * The trust gate for desktop step sets, in the browser gate's order: a present signature is always verified, by the
 * browser gate's own check (lane/trust.ts verifyApproval: only a key-pair approval, with the verify credential's keys,
 * can pass); absent and required: UNSIGNED_REQUIRED; unsigned write steps without Allow Unsigned
 * Writes: DESKTOP_UNSIGNED_WRITES; signed steps must match Expected Name and Expected Version. The signature binds the
 * app (sign.ts desktopBinding) where a browser signature binds its start host; the hash covers `surface` and `app`, so
 * a desktop signature never verifies a browser document or another app's. `now`: the time approvals are checked at.
 */
export function checkDesktopTrust(raw: unknown, trust: TrustInput, now?: Date): TrustResult {
  const notTaken = trustInputRefusal(trust);
  if (notTaken) return notTaken;
  let script: DesktopScript | undefined;
  try {
    script = parseDesktopScript(raw);
  } catch {
    script = undefined;
  }
  if (hasSignature(trust)) {
    const approved = verifyApproval(raw, trust, now);
    if (!approved.ok) return approved;
    if (!script) return { ok: true, signed: true };
    const want = trust.expect ?? {};
    const wantName = typeof want.name === 'string' ? want.name.trim() : '';
    if (wantName && script.name !== wantName) return refuse(nameMismatch(script.name ?? '', wantName));
    const rawVersion: unknown = want.version;
    if (!(rawVersion === undefined || rawVersion === null || (typeof rawVersion === 'string' && rawVersion.trim() === ''))) {
      const wantVersion = Number(rawVersion);
      if (!Number.isInteger(wantVersion) || script.version !== wantVersion) return refuse(versionMismatch(script.version ?? 0, rawVersion as number));
    }
    return { ok: true, signed: true };
  }
  if (trust.required) return refuse(UNSIGNED_REQUIRED);
  if (script && !trust.allowUnsignedWrites && script.steps.some((s) => s.write === true)) return refuse(DESKTOP_UNSIGNED_WRITES);
  return { ok: true, signed: false };
}

/**
 * A runner message without its leading error code (`not_unique: `, `invalid params: `): the code names the kind of
 * failure for the engine, and the rest is the runner's sentence for a person. Any other text comes back as it is.
 */
function withoutRunnerCode(message: string): string {
  const code = [...Object.keys(RUNNER_ERROR_CODES), 'invalid params'].find((c) => message.startsWith(`${c}: `));
  return code === undefined ? message : message.slice(code.length + 2);
}

/** The error code of a desktop failure, from the error the failing step met. */
function codeOf(err: unknown, message: string): ErrorCode {
  if (err instanceof RunnerBusyError) return 'busy';
  if (
    err instanceof DesktopUnavailableError || err instanceof NoRunError || err instanceof RunnerDisconnectedError || err instanceof RunnerConnectError
    || err instanceof RunnerTooOldError
  ) {
    return 'runner_unavailable';
  }
  if (err instanceof PolicyRefusedError || message.endsWith(UNSIGNED_SECRET_VARIABLE)) return 'policy_violation';
  // A row target's condition: no row holds the value (the data is not there), or several do (the step cannot pick one).
  // Neither is drift, and AI repair never runs on a row step.
  if (err instanceof RowNotFoundError) return 'not_found';
  if (err instanceof RowsNotUniqueError) return 'incomplete';
  if (
    err instanceof ElementNotFoundError || err instanceof ElementNotUniqueError || err instanceof ElementCannotActError || err instanceof RunnerTimeoutError
    || err instanceof DesktopDriftError
  ) {
    return 'drift_detected';
  }
  if (err instanceof ExpectedFileMissingError) return 'incomplete';
  if (message.startsWith(FILE_CHECK_FAILED_PREFIX)) return 'drift_detected';
  return 'incomplete';
}

/**
 * Messages, log notes and read outputs leave the run masked: secrets, the value of every variable the run typed into a
 * field (DesktopSurface.typed) and every clipboard text it read (DesktopSurface.clipboard), when long enough to mask. The
 * runner never puts typed values into its messages; this holds even if one did, and a read of a field holding such a
 * value shows [secret] in its place. Intents are the signed steps' own text and stay as written. `except`: one clipboard
 * text left unmasked (a clipboard read's own output); a typed variable value equal to it stays masked.
 */
function outputMasker(base: (string | undefined)[], surface?: DesktopSurface, except?: string): Masker {
  const long = (t: string) => t.length >= MIN_MASKED_TYPED;
  return createMasker([
    ...base, ...(surface?.typed ?? []).filter(long), ...(surface?.clipboard ?? []).filter((t) => long(t) && t !== except),
  ]);
}

/** Log notes and read outputs masked for secrets and typed variable values. */
function maskedLog(log: StepLogEntry[], masker: Masker): StepLogEntry[] {
  return log.map((e) => ({
    ...e, ...(e.note !== undefined ? { note: masker.mask(e.note) } : {}),
    ...(e.output?.text !== undefined ? { output: { ...e.output, text: masker.mask(e.output.text) } } : {}),
  }));
}

/**
 * Read outputs (Data `values`) masked like the log, except that a clipboard read's output keeps its own value (the
 * value is what the step returns; any typed variable value inside it stays masked).
 */
function maskedOutputs(outputs: StepOutput[], script: DesktopScript, secrets: (string | undefined)[], surface: DesktopSurface): StepOutput[] {
  const masker = outputMasker(secrets, surface);
  return outputs.map((o) => {
    if (o.table) return { ...o, table: maskedTable(o.table, masker) };
    if (o.text === undefined) return o;
    const step = script.steps[o.index];
    const clipboard = step !== undefined && 'read' in step && 'clipboard' in step.read;
    return { ...o, text: (clipboard ? outputMasker(secrets, surface, o.text) : masker).mask(o.text) };
  });
}

/** A table read's columns and cells masked; a column whose name masking changed is named again (tableHeaders), its cells kept in place. */
function maskedTable(t: DesktopTable, masker: Masker): DesktopTable {
  const columns = tableHeaders(t.columns.map((c) => masker.mask(c)));
  const rows = t.rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, masker.mask(r[t.columns[i]] ?? '')])));
  return { columns, rows, rowCount: t.rowCount, ...(t.hiddenColumns ? { hiddenColumns: [...t.hiddenColumns] } : {}) };
}

/** run.begin with this id, retrying a busy runner until busyUntil (then RunnerBusyError). */
async function beginRun(client: RunnerClient, id: string, leaseMs: number, busyUntil: number): Promise<void> {
  for (;;) {
    try {
      await client.call('run.begin', { runId: id, leaseMs });
      return;
    } catch (err) {
      if (!(err instanceof RunnerBusyError)) throw err;
      if (Date.now() + BUSY_RETRY_MS >= busyUntil) throw err;
      await sleep(BUSY_RETRY_MS);
    }
  }
}

/** app.launch, with the runner's not_found and not-allowed answers in the engine's words (AppLaunchError). */
async function launchApp(surface: DesktopSurface, app: DesktopScript['app']): Promise<void> {
  try {
    await surface.rpc('app.launch', { app });
  } catch (err) {
    const exe = app.exe.split(/[\\/]/).pop() ?? app.exe;
    // not_found from app.launch is the executable missing on the runner's machine: an installation problem, not drift.
    if (err instanceof ElementNotFoundError) throw new AppLaunchError('runner_unavailable', runnerAppMissing(exe));
    // policy_refused from app.launch with the runner's exact "not in the runner's allowedApps" text is the app missing from its
    // policy: name the way out instead. Other policy refusals (a writable folder, a changed file) keep the runner's own words.
    if (err instanceof PolicyRefusedError && err.message === `policy_refused: application "${exe}" is not in the runner's allowedApps`) {
      throw new AppLaunchError('policy_violation', runnerAppNotAllowed(exe));
    }
    throw err;
  }
}
class AppLaunchError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
  }
}

/** The repair trigger table: whether a failed step of a signed run is repaired, and why not. */
export function repairableCause(err: unknown, message: string): FailureClass {
  const code = codeOf(err, message);
  if (code !== 'drift_detected') return { repair: false, code };
  if (err instanceof RunnerTimeoutError) return { repair: false, code, why: DESKTOP_REPAIR_NOT_RESPONDING };
  if (message.startsWith(FILE_CHECK_FAILED_PREFIX)) return { repair: false, code, why: DESKTOP_REPAIR_FILE_CHECK };
  const element = err instanceof ElementNotFoundError || err instanceof ElementNotUniqueError || err instanceof ElementCannotActError || err instanceof DesktopDriftError;
  return element ? { repair: true } : { repair: false, code };
}

/** The step set's name and version as run metadata declares them, when they have the protocol's format (else left out). */
function declared(script: DesktopScript): { bot?: string; version?: number } {
  const bot = script.name;
  const okBot = typeof bot === 'string' && bot.length >= 1 && bot.length <= CONTROL_LIMITS.maxBotNameChars && peerText(bot, CONTROL_LIMITS.maxBotNameChars) === bot;
  const v = script.version;
  const okVersion = typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= CONTROL_LIMITS.maxRunVersion;
  return { ...(okBot ? { bot } : {}), ...(okVersion ? { version: v } : {}) };
}

/**
 * Runs a desktop step set: trust gate, shape check, connect (directly: certificate pinned before the token is sent;
 * through RPA Control: its certificate verified before the client key is sent, then the wait for a machine), hello,
 * run.begin (directly, a busy runner is retried for busyWaitMs; through RPA Control, the connection closes with
 * runner_busy and another machine is asked for), app.launch, the steps on the desktop surface, and run.end on every
 * path once the run began. One budget and one cancel signal cover everything. Never throws. Messages, log notes and
 * read outputs are masked for secrets and typed variable values; file names are masked for secrets. Through RPA
 * Control the result names the machine and the channel; the first hello waits for the machine to sign its bot user in
 * (CONTROL_FIRST_HELLO_MS); a connection that RPA Control closes after the machine was ready, or a call it leaves
 * unanswered, is never connected again: once run.begin was sent the failure says the outcome is unknown, names the
 * machine and sets `outcomeUnknown`, and before it the failure says nothing ran. A resumable channel (when RPA Control
 * and the machine agree it) resumes a dropped connection within the run's lease, unseen by the run; when it cannot,
 * the run ends the same way. `internal` is for tests: the RPA Control transport's clock, timers and random source, and
 * the budget of its resumable channels.
 */
export async function runDesktopTask(input: DesktopTaskInput, internal: DesktopTaskInternal = {}): Promise<DesktopTaskResult> {
  return runWithFacts(input, internal);
}

/** runDesktopTask, or one item of a session (`shared`): the run's result with RPA Control's facts, masked. */
async function runWithFacts(input: DesktopTaskInput, internal: DesktopTaskInternal, shared?: SharedRun): Promise<DesktopTaskResult> {
  const via: DesktopControlFacts = {};
  const held: RunSecrets = {};
  const result = await runDesktop(input, via, held, internal, shared);
  // What RPA Control sent goes through the run's masker like every message: a machine's name may equal a secret.
  const m = createMasker(held.secrets ?? [input.runner?.token, input.control?.clientKey]);
  const facts: DesktopControlFacts = {
    ...(via.machine !== undefined ? { machine: m.mask(via.machine) } : {}),
    ...(via.channel !== undefined ? { channel: m.mask(via.channel) } : {}),
    ...(via.controlError !== undefined ? { controlError: m.mask(via.controlError) } : {}),
    ...(via.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
  };
  return { ...result, ...facts };
}

/** What tests give runDesktopTask besides the input: never a setting. */
export interface DesktopTaskInternal { controlClock?: Partial<ControlClock>; controlBudget?: ResumeBudget }

/**
 * One Session for All Items: the input of runDesktopTask without AI repair, and each item's variables instead of `vars`.
 * Everything else (the steps, their approval, the connection, the budget) is the same for every item.
 */
export interface DesktopSessionInput extends Omit<DesktopTaskInput, 'vars' | 'repair'> {
  /** Each item's variables (its Options → Variables and the secret variables), in input order. */
  items: Record<string, string>[];
}

/** What the items of a session share once the first one connected. runDesktopSession ends it after the last item. */
interface SharedRun {
  budget: number;
  deadline: number;
  client?: RunnerClient;
  transport?: ControlTransport;
  runId?: string;
  lease?: Lease;
  surface?: DesktopSurface;
  channelEnd?: () => 'open' | 'ended' | 'unknown';
  via: DesktopControlFacts;
  /** The version the runner reported in the first item's hello: a later item, which sends none, is gated on it. */
  runnerVersion?: unknown;
}

/** Refused before anything connects: the items of a session share one export folder, so a file could be an earlier item's. */
export const ONE_SESSION_NO_FILES =
  "One Session for All Items does not run steps that return a file (expectFile): the items share one export folder on the machine, so an item could get an earlier item's file. Turn One Session for All Items off for these steps.";
/** What every item that a session did not reach says after its own `not_started` code. */
export const NOT_STARTED_REST = "None of this item's steps ran. Run the rest in another execution or use queue items.";
export const notStartedAfterFailure = (item: number): string => `Item ${item} failed, and One Session for All Items stops at a failed item. ${NOT_STARTED_REST}`;
export const notStartedNoTime = (budgetMs: number, slowestMs: number): string =>
  `The time left of the run's ${Math.round(budgetMs / 1000)} s would not fit another item: the slowest item so far took ${Math.ceil(slowestMs / 1000)} s. ${NOT_STARTED_REST}`;
export const notStartedConnectionEnded = (item: number): string => `The connection to the machine ended after item ${item}. ${NOT_STARTED_REST}`;
export const NOT_STARTED_CANCELLED = `The execution was cancelled. ${NOT_STARTED_REST}`;

/** Why these steps cannot run in One Session for All Items (ONE_SESSION_NO_FILES), or undefined. */
export function oneSessionRefusal(raw: unknown): string | undefined {
  let script: DesktopScript;
  try {
    script = parseDesktopScript(raw);
  } catch {
    return undefined; // the run refuses steps that do not parse, with the parser's own words
  }
  return script.steps.some((s) => 'expectFile' in s) ? ONE_SESSION_NO_FILES : undefined;
}

/**
 * One Session for All Items: the items in input order on one connection, under one run.begin and its lease, with one
 * app.launch, so the machine signs its bot user in once and the app stays open between items. Each item runs the same
 * steps (checked as runDesktopTask checks them) with its own variables and gets its own result. Messages, log notes and
 * read outputs of an item are masked for every value typed so far in the session, not only its own: the app may still
 * show an earlier item's value. The session stops at the first failed item. An item starts only while the time left of
 * the one budget is at least what the slowest item so far took. Every item after a stop is `not_started`: none of its
 * steps was sent. A connection that ends is never made again: through RPA Control, the item under way says its outcome
 * is unknown (outcomeUnknown), and the items after it are not started. Never throws.
 */
export async function runDesktopSession(input: DesktopSessionInput, internal: DesktopTaskInternal = {}): Promise<DesktopTaskResult[]> {
  const { items, ...rest } = input;
  const t0 = Date.now();
  const none = createMasker([]);
  const failure = (code: ErrorCode, message: string, extra: Partial<TaskFailure> = {}): DesktopTaskResult => ({ ...laneFailure(t0, none, code, message, extra), lane: 'script' });
  const refused = oneSessionRefusal(input.script);
  if (refused) return items.map(() => failure('policy_violation', refused, { configError: true }));
  const budget = clampBudget(input.budgetMs);
  const shared: SharedRun = { budget, deadline: t0 + budget, via: {} };
  const results: DesktopTaskResult[] = [];
  let stop: string | undefined;
  let slowest = 0;
  try {
    for (const [k, vars] of items.entries()) {
      if (stop === undefined && k > 0) {
        if (input.signal?.aborted) stop = NOT_STARTED_CANCELLED;
        else if (!shared.client || shared.client.closed || shared.runId === undefined) stop = notStartedConnectionEnded(k);
        else if (shared.deadline - Date.now() < slowest) stop = notStartedNoTime(budget, slowest);
      }
      if (stop !== undefined) {
        results.push(failure('not_started', stop));
        continue;
      }
      const began = Date.now();
      const r = await runWithFacts({ ...rest, vars }, internal, shared);
      slowest = Math.max(slowest, Date.now() - began);
      results.push(r);
      if (!r.ok) stop = notStartedAfterFailure(k + 1);
    }
  } finally {
    shared.lease?.stop();
    const client = shared.client;
    if (client) {
      if (shared.runId && !client.closed) await client.call('run.end', { runId: shared.runId }, END_WAIT_MS).catch(() => undefined);
      await client.close();
    }
  }
  return results;
}

/** The run's secrets, once runDesktop knows them all (the secret variables included). */
interface RunSecrets { secrets?: (string | undefined)[] }

async function runDesktop(
  input: DesktopTaskInput, via: DesktopControlFacts, held: RunSecrets, internal: DesktopTaskInternal, shared?: SharedRun,
): Promise<LaneSuccess | DesktopRepairSuccess | TaskFailure> {
  const t0 = Date.now();
  const vars = input.vars ?? {};
  // The step context's masker: the token, the client key and the secret variables, which only a signed
  // fill of exactly one of them may type (registerSecretVars). Every other masker of the run is built from `secrets`,
  // which holds them all.
  const stepMasker = createMasker([input.runner?.token, input.control?.clientKey]);
  registerSecretVars(input.secretVars, vars, stepMasker);
  /** A variable whose value is a secret: listed as one, or its value is held by the step masker (a token, the client key). */
  const isSecretVar = (name: string): boolean => {
    const v = Object.hasOwn(vars, name) ? vars[name] : undefined;
    return (input.secretVars ?? []).includes(name) || (typeof v === 'string' && v !== '' && stepMasker.containsSecret(v));
  };
  const secrets: (string | undefined)[] = [...stepMasker.secrets];
  held.secrets = secrets;
  let surface: DesktopSurface | undefined;
  /**
   * Through RPA Control, once connected: whether the connection ended without this end ending it, or a call got no
   * answer ('ended'), and whether run.begin was sent on it before that ('unknown': the machine may have done what it
   * was asked; before run.begin no step can have run).
   */
  let channelEnd = (): 'open' | 'ended' | 'unknown' => 'open';
  /**
   * A failure. `message` is masked for secrets here; a message that can carry runner text is masked for typed values
   * first. Through RPA Control, an outcome made unknown after run.begin is said here (naming the machine) and set in
   * the result; a connection that ended before it says that nothing ran.
   */
  const fail = (code: ErrorCode, message: string, extra: Partial<TaskFailure> = {}): TaskFailure => {
    const m = createMasker(secrets);
    const end = channelEnd();
    if (end === 'unknown') via.outcomeUnknown = true;
    const why = end === 'unknown' ? ` (${controlOutcomeUnknown(via.machine ?? '')})` : end === 'ended' ? ` (${CONTROL_NOTHING_RAN})` : '';
    return { ...laneFailure(t0, m, code, m.mask(`${message}${why}`), extra), lane: 'script' };
  };
  if (!input.runner === !input.control) return fail('runner_unavailable', DESKTOP_ONE_CONNECTION, { configError: true });
  const gate = checkDesktopTrust(input.script, input.trust);
  if (!gate.ok) return fail(gate.code, gate.message, gate.configError ? { configError: true } : {});
  let script: DesktopScript;
  try {
    script = parseDesktopScript(input.script);
  } catch (err) {
    return fail('policy_violation', (err as Error).message);
  }
  const version = script.version;
  const hash = scriptHash(input.script);
  const ids = { ...(version !== undefined ? { version } : {}), hash };
  // The secrets' owner limits where their values may be typed: an app not listed never starts with them.
  if (input.secretTargets && !appListed(input.secretTargets, script.app.exe)) return fail('policy_violation', secretAppNotListed(appFileName(script.app.exe)), ids);
  for (const [name, value] of Object.entries(input.vars ?? {})) {
    if (typeof value === 'string' && value.length > MAX_RENDERED) return fail('incomplete', stripShownPrefix(inputTooLong(name.slice(0, 100), MAX_RENDERED)), ids);
  }
  if (input.signal?.aborted) return fail('incomplete', CANCELLED, ids);

  // A session's items share its budget: one deadline for all of them.
  const budget = shared?.budget ?? clampBudget(input.budgetMs);
  const deadline = shared?.deadline ?? t0 + budget;
  let transport: ControlTransport | undefined = shared?.transport;
  if (input.control && !shared?.client) {
    try {
      transport = new ControlTransport(input.control, { hash, ...declared(script) }, internal.controlClock, internal.controlBudget);
    } catch (err) {
      return fail('runner_unavailable', (err as Error).message, { ...ids, configError: true });
    }
  }
  const signalOpt = input.signal ? { signal: input.signal } : {};
  // Directly, the connect has its own limit (a runner that signs a user in first); through RPA Control the wait for a
  // machine is the control's waitMs, within the run's budget.
  const connect = () => (transport
    ? connectRunner(transport, { timeoutMs: Math.max(1, deadline - Date.now()), ...signalOpt })
    : connectRunner(input.runner!, { timeoutMs: Math.max(1, Math.min(RUNNER_CONNECT_TIMEOUT_MS, deadline - Date.now())), ...signalOpt }));
  const connectFailure = (err: unknown): TaskFailure => {
    if (input.signal?.aborted) return fail('incomplete', CANCELLED, ids);
    if (err instanceof ControlConnectError) {
      if (err.code !== undefined) via.controlError = err.code;
      // No free machine, or only busy ones: the run waited as long as it was asked to, as a busy direct runner does.
      const busy = err.code === 'no_free_machine' || err.code === 'runner_busy';
      return fail(busy ? 'busy' : 'runner_unavailable', err.message, { ...ids, ...(err.detail.config ? { configError: true } : {}) });
    }
    // A malformed URL, token or fingerprint (plain Error) is the credential's configuration.
    const config = !(err instanceof RunnerConnectError);
    return fail('runner_unavailable', (err as Error).message, { ...ids, ...(config ? { configError: true } : {}) });
  };
  /** run.begin was sent on the current connection (through RPA Control: from then on an end is "outcome unknown"). */
  let beginSent = false;
  /** Records the machine RPA Control made ready; from now on a close from its side or a lost answer ends the run. */
  const connected = (c: RunnerClient) => {
    if (!transport?.ready) return;
    via.machine = transport.ready.machine;
    via.channel = transport.ready.channel;
    beginSent = false;
    channelEnd = () => (c.endedByPeer === undefined && !c.unanswered ? 'open' : beginSent ? 'unknown' : 'ended');
  };
  /**
   * hello. Through RPA Control the first hello on a connection waits CONTROL_FIRST_HELLO_MS (never past the run's
   * time): the machine signs its bot user in and starts the runner after `ready`. Directly, the runner is up once the
   * connect is (the RPA Supervisor holds the TLS handshake while it signs in), so hello has the call's own wait.
   */
  const greet = async (c: RunnerClient) => {
    if (!transport) return c.hello();
    const waitMs = Math.max(1, Math.min(CONTROL_FIRST_HELLO_MS, deadline - Date.now()));
    try {
      return await c.hello(waitMs);
    } catch (err) {
      if (!c.unanswered || c.closed) throw err;
      throw new RunnerDisconnectedError(controlMachineNotReady(via.machine ?? '', Math.ceil(waitMs / 1000)));
    }
  };
  let client: RunnerClient;
  if (shared?.client) {
    // A later item of a session: the connection, the machine and what its end means are the first item's.
    client = shared.client;
    Object.assign(via, shared.via);
    if (shared.channelEnd) channelEnd = shared.channelEnd;
  } else {
    try {
      client = await connect();
    } catch (err) {
      return connectFailure(err);
    }
    connected(client);
  }

  let timedOut = false;
  let cancelled = false;
  let runId: string | undefined;
  const stop = () => {
    // The runner frees the run when its lease ends; run.end first frees it at once when the runner still answers.
    if (runId) void client.call('run.end', { runId }, 1_000).catch(() => undefined).finally(() => client.destroy());
    else client.destroy();
  };
  const timer = setTimeout(() => { timedOut = true; stop(); }, Math.max(1, deadline - Date.now()));
  const onAbort = () => { cancelled = true; stop(); };
  input.signal?.addEventListener('abort', onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  /** Run-level outcomes that override the step's own error: cancellation, then the budget. */
  const override = (where?: string): { code: ErrorCode; message: string } | undefined => {
    if (cancelled) return { code: 'incomplete', message: CANCELLED };
    if (timedOut) return { code: 'incomplete', message: `run budget of ${budget} ms ran out${where ? ` at "${where}"` : ''}` };
    return undefined;
  };

  let lease: Lease | undefined;
  let state: RunState | undefined;
  let runnerVersion: unknown = shared?.runnerVersion;
  try {
    const leaseMs = Math.min(Math.max(input.leaseMs ?? (transport ? DEFAULT_CONTROL_LEASE_MS : DEFAULT_LEASE_MS), 5_000), 600_000);
    const id = shared?.runId ?? randomUUID();
    // What in these steps a 0.2 runner does not do (it would ignore a row condition and act on the grid itself).
    const needs = needsRunner03(script);
    if (shared?.runId !== undefined) {
      // A later item of a session: the run, its lease and the app the first item started (taken first, so that the
      // session keeps them for run.end whatever this item does). It sends no hello, so the first item's runner version
      // decides: refused like the first item, before any of this item's steps is sent.
      runId = id;
      lease = shared.lease;
      surface = shared.surface;
      if (needs !== undefined && runnerVersionBelow(shared.runnerVersion, RUNNER_0_3)) return fail('runner_unavailable', runnerTooOldFor(needs, RUNNER_0_3, transport ? via.machine : undefined), ids);
    } else {
      const busyUntil = Date.now() + Math.min(Math.max(input.busyWaitMs ?? defaultBusyWaitMs(leaseMs), 0), deadline - Date.now());
      for (;;) {
        const hello = await greet(client);
        // The protocol number comes from the runner (through RPA Control, from a machine): shown cut and cleaned.
        // Another protocol, or a Windows package older than the previous minor version (the credential test asks the same).
        const refused = helloRefusal(hello);
        if (refused) return fail('runner_unavailable', refused, ids);
        // Steps a 0.2 runner does not do: refused here, before run.begin, so no step runs (not at the step, after others).
        runnerVersion = hello.runner?.version;
        if (needs !== undefined && runnerVersionBelow(runnerVersion, RUNNER_0_3)) return fail('runner_unavailable', runnerTooOldFor(needs, RUNNER_0_3, transport ? via.machine : undefined), ids);
        const session = hello.runner?.session;
        if (!session?.interactive || session.locked) return fail('runner_unavailable', desktopNotInteractive(session?.locked === true), ids);
        try {
          // If this call times out after the runner began the run, runId stays unset and no run.end is sent: the runner's
          // lease (leaseMs) frees it. Through RPA Control a busy runner is not waited for on this connection, and the lease
          // is a resumable channel's window once the machine has run.begin.
          beginSent = true;
          transport?.runLease(leaseMs);
          await beginRun(client, id, leaseMs, transport ? 0 : busyUntil);
          break;
        } catch (err) {
          if (!(err instanceof RunnerBusyError)) throw err;
          if (!transport) return fail('busy', RUNNER_BUSY, ids);
          // No step was sent: close with runner_busy and ask RPA Control again (it skips that machine until its next
          // heartbeat).
          await transport.busy(client);
          delete via.machine;
          delete via.channel;
          try {
            client = await connect();
          } catch (e) {
            return connectFailure(e);
          }
          connected(client);
        }
      }
      runId = id;
      lease = client.startLease(runId, leaseMs);
      // RPA Control's client key never goes to the runner, not even as a value to cover in a picture.
      surface = createDesktopSurface(client, runId, script.app, { neverToRunner: [input.control?.clientKey].filter((k): k is string => !!k) });
      try {
        await launchApp(surface, script.app);
      } catch (err) {
        if (err instanceof AppLaunchError) return fail(err.code, err.message, ids);
        throw err;
      }
    }
    if (!surface) throw new Error('a session item without its surface');
    const ctx: StepContext = {
      page: NO_PAGE, surface, script: script as unknown as Script, policy: NO_NETWORK, vars,
      masker: stepMasker, defaultTimeoutMs: input.defaultStepTimeoutMs ?? 8000, violations: [], signed: gate.signed,
    };
    const desktop = surface;
    desktop.trackStep(() => ctx.stepIndex);
    // A session's surface is the first item's: its record of step errors starts again with each item.
    if (shared) desktop.errors.clear();
    state = newRunState();
    // The step runner dispatches on the surface kind: desktop steps reach only the desktop handlers.
    const res = await runSteps(ctx, script.steps as unknown as Step[], state);
    if (!res.ok) {
      const o = override(res.failure.intent);
      const m = outputMasker(secrets, surface);
      const failure = { ...res.failure, message: m.mask(res.failure.message) };
      const base = {
        ...ids, failure, log: maskedLog(res.state.log, m), lastCheckpoint: res.state.lastCheckpoint, ...(res.state.submitted ? { submitted: true } : {}),
      };
      if (o) return fail(o.code, o.message, base);
      const cause = desktop.errors.get(res.failure.index);
      const code = codeOf(cause, res.failure.message);
      const lost = lease?.error || cause instanceof NoRunError ? ` (${LEASE_LOST})` : '';
      // Every failed step starts with its number and intent. The runner's own words follow as they came (without its
      // code); the engine's own wording follows without a limit or capture prefix, so the intent is not said twice.
      const said = cause instanceof RunnerError ? withoutRunnerCode(failure.message) : stripShownPrefix(failure.message);
      const shown = desktopStepFailure(res.failure.index + 1, res.failure.intent.replace(/\s+/g, ' ').trim(), said);
      // Before AI repair touches the app; every failure from here on carries it, a repaired run does not.
      // Unsigned steps never send a secret variable's value to the runner, so their picture could not cover it: text only.
      const withheld = !gate.signed && (input.secretVars ?? []).length > 0;
      if (!lost) Object.assign(base, await failureEvidence(desktop, m, { ...(input.evidence ? { mode: input.evidence } : {}), msLeft: deadline - Date.now(), withheld }));
      if (!input.repair || code !== 'drift_detected' || lost) return fail(code, `${shown}${lost}`, base);

      // AI repair: refused for the reasons below (the drift carries the reason), else the session, then the proof.
      const repair = input.repair;
      const step = script.steps[res.failure.index]!;
      const trigger = repairableCause(cause, res.failure.message);
      const dr2 = unrepairable(step, isSecretVar);
      // The strictest of the node, the approval and the instance policy decides whether a model is asked at all, and
      // whether it gets pictures.
      const ai = effectiveAi({ node: { repair: true, pictures: repair.pictures === true }, approval: approvalAi(input.script, input.trust), policy: repair.aiPolicy });
      const why = ai.repairOff ? ai.repairOff
        : repair.alreadyRan ? REPAIR_ALREADY_RAN
        : repair.held?.trim() ? repair.held.trim()
        : !gate.signed ? DESKTOP_REPAIR_NEEDS_SIGNED
        : res.state.submitted ? DESKTOP_REPAIR_AFTER_WRITE
        : !trigger.repair ? trigger.why
        : dr2 ? `AI repair not attempted on step ${res.failure.index + 1}: ${dr2}`
        : undefined;
      if (why || !trigger.repair) return fail(code, `${shown}${why ? ` (${why})` : ''}`, base);

      const calls = { n: 0 };
      const budgetCaps = clampAgentBudget(repair.agentBudget);
      const reserve = Math.min(PROVE_RESERVE_MS, Math.floor(budget * 0.4));
      const part: FailedPart = cause instanceof DesktopDriftError && cause.message.startsWith('expected ') ? 'expect' : 'target';
      const sessionMask = () => outputMasker(secrets, surface);
      const session = await runDesktopRepairSession({
        surface: desktop, ctx, state: res.state, base: script,
        failure: { index: res.failure.index, intent: res.failure.intent, message: m.mask(said), part },
        model: countingModel(repair.model, calls), ...(repair.goal ? { goal: repair.goal } : {}),
        budget: { maxActions: budgetCaps.maxActions ?? DEFAULT_MAX_ACTIONS, maxTokens: budgetCaps.maxTokens, deadlineMs: deadline - reserve },
        ...(input.signal ? { signal: input.signal } : {}),
        mask: sessionMask, isSecretVar,
        classify: (index, message) => repairableCause(desktop.errors.get(index), message),
        ...(repair.runOnWaitMs !== undefined ? { runOnWaitMs: repair.runOnWaitMs } : {}),
        ...(ai.pictures ? { pictures: true } : {}),
        ...(repair.debugFilmDir ? { debugFilmDir: repair.debugFilmDir } : {}),
      });
      const { loop } = session;
      const llmCalls = Math.max(calls.n, loop.llmCalls);
      const tokens = loop.tokens;
      const sm = sessionMask();
      const agentLog: AgentActionSummary[] = session.actions.map((a) => ({ tool: a.tool, ok: a.ok, url: sm.mask(desktop.address()), ...(a.note ? { note: sm.mask(a.note) } : {}) }));
      const pictureExtra = { ...(loop.pictures ? { pictures: loop.pictures } : {}), ...(loop.pictureNote ? { pictureNote: loop.pictureNote } : {}) };
      const agentExtra = { lane: 'agent' as const, agentLog, tokens, llmCalls, transcript: loop.transcript, ...pictureExtra };
      const repairLog = () => maskedLog(res.state.log, sessionMask());
      // A repair that fails says why the model had the text view only: who turned pictures off, and who can turn them on.
      const pictureNote = ai.picturesOff ? ` (${ai.picturesOff})` : loop.pictureNote ? ` (${loop.pictureNote})` : '';
      const failAgent = (c: ErrorCode, message: string): TaskFailure => ({
        ...fail(c, withCost(`${message}${pictureNote}`, llmCalls, tokens, loop.pictures), { ...base, log: repairLog(), ...(res.state.submitted ? { submitted: true } : {}) }), ...agentExtra,
      });
      const o2 = override(res.failure.intent);
      if (o2) return failAgent(o2.code, o2.message);
      const end = session.end;
      if (!end) {
        if (loop.outcome === 'budget') return failAgent('incomplete', `${shown}. ${AGENT_OUT_OF_BUDGET}: ${loop.note}`);
        if (loop.outcome === 'circling') return failAgent('incomplete', `${shown}. The repair ${WENT_IN_CIRCLES}: ${loop.note}`);
        const modelFailed = 'the model call failed: ';
        const note = loop.note.startsWith(modelFailed) ? `model unavailable: ${modelErrorText(loop.note.slice(modelFailed.length), sm)}` : `the repair could not continue: ${loop.note}`;
        return failAgent('incomplete', `${shown}. ${note}`);
      }
      if (end.kind === 'gave_up') return failAgent('drift_detected', `${shown}. AI repair did not fix it: ${end.note}`);
      if (end.kind === 'failed') return failAgent(end.code, `${shown}. AI repair: ${end.message}`);

      // The proof: the repair run ends and keeps the runner for the proof's run, which starts the app afresh.
      lease?.stop();
      lease = undefined;
      const proofId = randomUUID();
      await client.call('run.end', { runId: id, reserveFor: proofId, reserveMs: PROOF_RESERVE_MS }, END_WAIT_MS).catch(() => undefined);
      runId = undefined;
      const proof = await proveDesktopRepair({
        client, runId: proofId, doc: end.doc, changed: end.changed, added: end.added, marks: end.marks, stop: end.stop, vars, isSecretVar,
        stepMasker: (() => { const pm = createMasker([input.runner?.token, input.control?.clientKey]); registerSecretVars(input.secretVars, vars, pm); return pm; })(),
        mask: (ps) => createMasker([...sessionMask().secrets, ...(ps ? outputMasker([], ps).secrets : [])]),
        leaseMs, busyUntil: Math.min(Date.now() + PROOF_RESERVE_MS + 5_000, deadline), defaultStepTimeoutMs: ctx.defaultTimeoutMs, signed: gate.signed,
        began: (pid) => { runId = pid; }, begin: beginRun, launch: (ps) => launchApp(ps, script.app),
      });
      runId = undefined;
      const o3 = override();
      if (o3) return failAgent(o3.code, o3.message);
      const pm = createMasker([...sessionMask().secrets, ...(proof.surface ? outputMasker([], proof.surface).secrets : [])]);
      if (!proof.ok) return failAgent(proof.code === 'runner_unavailable' ? 'runner_unavailable' : 'drift_detected', `${DESKTOP_REPAIR_WITHHELD}. Reason: ${proof.reason}`);
      const { proposal, digest } = desktopRepairProposal({ base: script, doc: end.doc, proof: proof.evidence, mask: (t) => pm.mask(t) });
      const completed = end.stop === null && proof.evidence.stoppedAt === null;
      const ev = proof.evidence;
      const stopNote = ev.stoppedAt !== null ? `; the proof stopped at step ${ev.stoppedAt} (${ev.stoppedBecause}: found, not run)` : '';
      const report = repairStopReport(end.stop, ev);
      const stopLine = pm.mask(report.stopLine);
      const repairNote = stopLine ? `. ${stopLine}` : '';
      return {
        ok: true, lane: 'agent', surface: 'desktop', name: script.name ?? null, version: version ?? null, hash, completed,
        files: completed ? proof.files : [], outputs: completed ? maskedOutputs(proof.outputs, end.doc, secrets, proof.surface) : [],
        proposal, digest, proof: proof.evidence, agentLog, log: [...repairLog(), ...maskedLog(proof.log, pm)], tokens, llmCalls, transcript: loop.transcript,
        ...pictureExtra,
        durationMs: Date.now() - t0, note: pm.mask(`repaired ${end.fixes} step${end.fixes === 1 ? '' : 's'} and replayed the steps in a fresh start of the app${stopNote}${repairNote}${loop.pictureNote ? `; ${loop.pictureNote}` : ''}`).slice(0, 1800),
        stopReason: report.stopReason, stoppedAtStep: report.stoppedAtStep, stopLine,
        submitted: false,
      };
    }
    const tail = { ...ids, log: maskedLog(res.state.log, outputMasker(secrets, surface)), ...(res.state.submitted ? { submitted: true } : {}) };
    const o = override();
    if (o) return fail(o.code, o.message, tail);
    const tooMuch = runBinaryProblem(res.state);
    if (tooMuch) return fail('incomplete', stripShownPrefix(tooMuch), tail);
    await desktop.refreshWindow();
    const m = outputMasker(secrets, surface);
    return {
      ok: true, lane: 'script', name: script.name ?? null, version: version ?? null, hash, rows: [], files: res.state.downloads, outputs: maskedOutputs(res.state.outputs, script, secrets, surface),
      log: maskedLog(res.state.log, m), violations: [], blockedRequests: [],
      page: { url: m.mask(desktop.address()), title: m.mask(desktop.windowTitle()).slice(0, 200), status: null },
      verified: false, confirmed: false, writes: [], submitted: res.state.submitted, durationMs: Date.now() - t0,
    };
  } catch (err) {
    const o = override();
    const extra = { ...ids, ...(state?.submitted ? { submitted: true } : {}) };
    if (o) return fail(o.code, o.message, extra);
    const message = (err as Error)?.message ?? String(err);
    return fail(codeOf(err, message), outputMasker(secrets, surface).mask(message.split('\n')[0]).slice(0, 500), extra);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
    if (shared) {
      // The session keeps the connection, the run and the app for its next item; runDesktopSession ends them.
      Object.assign(shared, { client, transport, runId, lease, surface, channelEnd, runnerVersion, via: { ...via } });
    } else {
      lease?.stop();
      if (runId && !client.closed) await client.call('run.end', { runId }, END_WAIT_MS).catch(() => undefined);
      await client.close();
    }
  }
}
