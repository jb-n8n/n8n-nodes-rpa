// The desktop runner protocol (version 1): JSON-RPC 2.0 over a WebSocket over TLS, one request per message. The runner
// is a user-mode process in an interactive Windows session; it drives apps through UI Automation and enforces its own
// local policy (allowed apps, declared write controls, gated keys, repair limits, export directory confinement).

import type { DesktopApp, UiaCond, WindowSel } from '../types.js';
import { peerText } from './peer-text.js';

export const PROTOCOL_VERSION = 1;
/**
 * The oldest Windows package this node runs on: the node works with the package of its own minor version and of the one
 * before (0.1 had none). A runner that reports an older version, or no version of the form major.minor.patch, is refused.
 */
export const OLDEST_RUNNER_VERSION = '0.2.0';

/** The first Windows package whose runner does readTable steps and row targets (needsRunner03). */
export const RUNNER_0_3 = '0.3.0';

/**
 * Whether the version a runner reports in hello is older than `min` (major.minor.patch) or is not a version. A
 * pre-release or build of `min` counts as `min`.
 */
export function runnerVersionBelow(version: unknown, min: string): boolean {
  const m = typeof version === 'string' ? /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:[-+][0-9A-Za-z.+-]{0,80})?$/.exec(version) : null;
  if (!m) return true;
  const oldest = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const part = Number(m[i + 1]);
    if (part !== oldest[i]) return part < oldest[i]!;
  }
  return false;
}

/** Whether the version a runner reports in hello is older than OLDEST_RUNNER_VERSION or is not a version. */
export function runnerVersionTooOld(version: unknown): boolean {
  return runnerVersionBelow(version, OLDEST_RUNNER_VERSION);
}
/** The runner's default port, used when the credential URL names none. */
export const DEFAULT_RUNNER_PORT = 8765;
/** The WebSocket path of protocol version 1. */
export const RUNNER_PATH = '/rpa/v1';

/** A target as the runner takes it: the step's locator with its fallbacks inline. */
export interface RunnerTarget { window?: WindowSel; path: UiaCond[]; fallbacks?: RunnerTarget[] }
export type RunnerAction = 'click' | 'doubleClick' | 'type' | 'select' | 'check' | 'uncheck' | 'key' | 'read' | 'expand' | 'focus';
/** For `type`: literal text, or the run's export directory, filled in by the runner. Text segments are never interpreted. */
export type Segment = { text: string } | { exportDir: true };
/** One element of a snapshot. `ref` is stable within one snapshot only. Password and credential-like values are never sent. */
export interface RunnerNode {
  ref: string;
  depth: number;
  controlType: string;
  name: string;
  automationId: string;
  className: string;
  enabled: boolean;
  value?: string;
  valueHidden?: true;
}
/** One top-level window of the run, as `windows` lists it. */
export interface RunnerWindow { title: string; exe: string; automationId: string; className: string; foreground: boolean }

export interface HelloResult {
  protocol: number;
  runner: { version: string; os: string; session: { interactive: boolean; locked: boolean } };
}

/** Methods, their params and results. Every method except hello and run.begin needs the active runId. */
export interface RunnerMethods {
  hello: { params: Record<string, never>; result: HelloResult };
  'run.begin': { params: { runId: string; leaseMs: number }; result: { exportDir: string } };
  'run.heartbeat': { params: { runId: string }; result: Record<string, never> };
  /**
   * `reserveFor` and `reserveMs` (at most 30000, together): until then run.begin is busy for every other run id, so a
   * repair's proof takes the runner next.
   */
  'run.end': { params: { runId: string; reserveFor?: string; reserveMs?: number }; result: Record<string, never> };
  'app.launch': { params: { runId: string; app: DesktopApp }; result: { pid: number } };
  snapshot: {
    params: { runId: string; window?: WindowSel; maxNodes?: number; maxDepth?: number };
    /** `truncated`: maxNodes or maxDepth cut the tree short. */
    result: { window: { title: string; exe: string }; nodes: RunnerNode[]; truncated?: true };
  };
  /**
   * AI repair's look: the snapshot (as `snapshot`) and the run's windows as a masked PNG with each node i labelled
   * `labelStart + i`. The runner covers password and credential-like fields, the controls the run typed into, and every
   * control showing a `mask` text or a text the run typed; `noPicture` says why there is no picture when it could not
   * make one with every such control covered. -32601 from an older runner.
   */
  look: {
    params: { runId: string; window?: WindowSel; maxNodes?: number; maxDepth?: number; labelStart: number; mask: string[]; maxEdge?: number };
    result: {
      window: { title: string; exe: string }; nodes: RunnerNode[]; truncated?: true;
      picture?: { mime: 'image/png'; base64: string; width: number; height: number; masked: number; labels: number };
      noPicture?: string;
    };
  };
  isVisible: { params: { runId: string; target: RunnerTarget }; result: { visible: boolean } };
  resolve: { params: { runId: string; target: RunnerTarget; timeoutMs: number }; result: { candidate: number } };
  act: {
    params: {
      /** Absent only for `key` without a target: the key goes to the focused element of the run's window. */
      runId: string; target?: RunnerTarget; action: RunnerAction; value?: string; segments?: Segment[]; write?: boolean;
      /** 'repair': exploration only. 'probe': a step AI repair added or retargeted, acting once before approval. */
      mode?: 'step' | 'repair' | 'probe'; timeoutMs: number;
    };
    result: { text?: string };
  };
  'file.retrieve': { params: { runId: string; pattern: string; timeoutMs: number; maxBytes: number }; result: { name: string; size: number; base64: string } };
  screenshot: { params: { runId: string }; result: { base64: string } };
  /** The run's top-level windows: the foreground window first when it is the run's, then front to back. */
  windows: { params: { runId: string }; result: { windows: RunnerWindow[] } };
  /**
   * The clipboard's Unicode text ('' when it holds none). policy_refused unless the runner's policy sets clipboardRead
   * and one of the run's windows holds the foreground; unless the text is the run's own copy (a process of the run owns
   * the clipboard, it changed since the run's most recent act, and that act finished at most 10 s ago); and for more
   * than 1000 characters. -32601 from an older runner.
   */
  'clipboard.read': { params: { runId: string }; result: { text: string } };
  /**
   * Every row of the grid or list the target resolves to, scrolled through when it virtualizes its rows, each row keyed
   * on its index in the list (never on its text): `columns` are the headers as the control shows them, each row one
   * text per column. Sends no input and selects nothing, and puts the scroll position back. `limit` (RUNNER_LIMIT) at
   * more rows than `maxRows`, more than 200 columns or more than 8 MiB of cell text; `timeout` when the list kept
   * changing while it was read; invalid params ("the element does not ...") for an element that holds no rows or does
   * not number them. A cell of a password field or of a credential-like field or column comes back empty, and
   * `hiddenColumns` (only when there are any; a 0.2 runner never sends it) lists those columns. -32601 from an older runner.
   */
  'table.read': { params: { runId: string; target: RunnerTarget; maxRows: number; timeoutMs: number }; result: { columns: string[]; rows: string[][]; hiddenColumns?: number[] } };
}
export type RunnerMethod = keyof RunnerMethods;

/** JSON-RPC error codes of the runner. */
export const RUNNER_ERROR_CODES = {
  runner_busy: -32001,
  desktop_unavailable: -32002,
  policy_refused: -32003,
  not_found: -32004,
  not_unique: -32005,
  expected_file_missing: -32006,
  timeout: -32007,
  no_run: -32008,
} as const;
export type RunnerErrorKind = keyof typeof RUNNER_ERROR_CODES | 'cannot_act' | 'limit' | 'row_not_found' | 'rows_not_unique' | 'runner_error';
/**
 * A runner's answer that a table read reached one of its limits (rows, columns, cell text): the message is a `limit:`
 * sentence for a person. Not in RUNNER_ERROR_CODES, so the sentence keeps its `limit:` and fails the run as incomplete,
 * as the browser's limits do.
 */
export const RUNNER_LIMIT = -32009;
/**
 * A runner's answer that a row target's condition (a grid row named by a column's value) matched no row, or several:
 * `row: no row ...` or `row: <n> rows ...`. The sentence never holds the value compared.
 */
export const RUNNER_ROW = -32010;
/** JSON-RPC's invalid params: the runner's answer to a malformed request, and its driver's to a control that cannot take the action. */
export const INVALID_PARAMS = -32602;
/** JSON-RPC's method not found: a runner older than the method. */
export const METHOD_NOT_FOUND = -32601;
/**
 * The runner's driver answers invalid params for an element that cannot take the action asked of it (WindowsDesktop:
 * "the element does not take typed text", "the element cannot be checked or unchecked", "the element cannot expand"):
 * the target now resolves to another kind of control, so the steps no longer match the app.
 */
const CANNOT_ACT = /^invalid params: the element (does not|cannot) /;
/** The runner's sentence for a row target's condition that matched no row (RUNNER_ROW); `row: <n> rows` is several. */
const NO_ROW = /^row: no row /;
/**
 * The runner's refusal of a row condition on a column whose values a table read leaves out (policy_refused): the same
 * sentence wherever the hidden cell was, and whether or not a row matched.
 */
const ROW_HIDDEN = /^policy_refused: a row target may not look in column /;

/**
 * An error the runner answered with. `message` is the runner's (it never contains typed values); `code` the JSON-RPC
 * code. Subclasses name the kind, so callers can tell a busy runner from a missing element.
 */
export class RunnerError extends Error {
  readonly kind: RunnerErrorKind = 'runner_error';
  constructor(public readonly code: number, message: string) {
    super(message);
    this.name = 'RunnerError';
  }
}
export class RunnerBusyError extends RunnerError { override readonly kind = 'runner_busy'; override name = 'RunnerBusyError'; }
export class DesktopUnavailableError extends RunnerError { override readonly kind = 'desktop_unavailable'; override name = 'DesktopUnavailableError'; }
export class PolicyRefusedError extends RunnerError { override readonly kind = 'policy_refused'; override name = 'PolicyRefusedError'; }
export class ElementNotFoundError extends RunnerError { override readonly kind = 'not_found'; override name = 'ElementNotFoundError'; }
export class ElementNotUniqueError extends RunnerError { override readonly kind = 'not_unique'; override name = 'ElementNotUniqueError'; }
export class ExpectedFileMissingError extends RunnerError { override readonly kind = 'expected_file_missing'; override name = 'ExpectedFileMissingError'; }
export class RunnerTimeoutError extends RunnerError { override readonly kind = 'timeout'; override name = 'RunnerTimeoutError'; }
export class NoRunError extends RunnerError { override readonly kind = 'no_run'; override name = 'NoRunError'; }
/** A table read reached a limit (RUNNER_LIMIT): the message is the runner's `limit:` sentence. */
export class RunnerLimitError extends RunnerError { override readonly kind = 'limit'; override name = 'RunnerLimitError'; }
/** The element the target matched cannot take the action (a fill on a button, a check on a text field): drift. */
export class ElementCannotActError extends RunnerError { override readonly kind = 'cannot_act'; override name = 'ElementCannotActError'; }
/** A row target's condition matched no row of the grid (RUNNER_ROW): the data is not there, not drift. */
export class RowNotFoundError extends RunnerError {
  override readonly kind = 'row_not_found';
  override name = 'RowNotFoundError';
  readonly rowCondition = true;
}
/**
 * A row target's condition matched several rows (RUNNER_ROW): the step acts on one row, never the first of several.
 * `optional` never skips it (neverSkipped).
 */
export class RowsNotUniqueError extends RunnerError {
  override readonly kind = 'rows_not_unique';
  override name = 'RowsNotUniqueError';
  readonly neverSkipped = true;
  readonly rowCondition = true;
}
/** The runner refused a row condition on a hidden column (ROW_HIDDEN). `optional` never skips it (neverSkipped). */
export class RowHiddenRefusedError extends PolicyRefusedError {
  override name = 'RowHiddenRefusedError';
  readonly neverSkipped = true;
  readonly rowCondition = true;
}

const BY_CODE: Record<number, new (code: number, message: string) => RunnerError> = {
  [RUNNER_ERROR_CODES.runner_busy]: RunnerBusyError,
  [RUNNER_ERROR_CODES.desktop_unavailable]: DesktopUnavailableError,
  [RUNNER_ERROR_CODES.policy_refused]: PolicyRefusedError,
  [RUNNER_ERROR_CODES.not_found]: ElementNotFoundError,
  [RUNNER_ERROR_CODES.not_unique]: ElementNotUniqueError,
  [RUNNER_ERROR_CODES.expected_file_missing]: ExpectedFileMissingError,
  [RUNNER_ERROR_CODES.timeout]: RunnerTimeoutError,
  [RUNNER_ERROR_CODES.no_run]: NoRunError,
  [RUNNER_LIMIT]: RunnerLimitError,
};

/** The longest runner message an error keeps. */
const MAX_RUNNER_MESSAGE = 500;

/**
 * The typed error for a JSON-RPC error object. Unknown codes become a plain RunnerError. The message is the runner's
 * first line, without control, invisible or direction characters, cut to 500 characters: through RPA Control it comes
 * from a machine.
 */
export function runnerError(code: unknown, message: unknown): RunnerError {
  const c = typeof code === 'number' && Number.isInteger(code) ? code : 0;
  const text = peerText((typeof message === 'string' && message ? message : `runner error ${c}`).split('\n')[0], MAX_RUNNER_MESSAGE);
  if (c === RUNNER_ROW) return NO_ROW.test(text) ? new RowNotFoundError(c, text.slice('row: '.length)) : new RowsNotUniqueError(c, text.slice('row: '.length));
  if (c === RUNNER_ERROR_CODES.policy_refused && ROW_HIDDEN.test(text)) return new RowHiddenRefusedError(c, text);
  const Kind = c === INVALID_PARAMS && CANNOT_ACT.test(text) ? ElementCannotActError : BY_CODE[c] ?? RunnerError;
  return new Kind(c, text);
}

// Errors before any JSON-RPC exchange: the connection itself.

/** The runner could not be reached, the TLS handshake failed, or the upgrade was not a WebSocket. */
export class RunnerConnectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerConnectError';
  }
}
/** The runner's certificate is not the pinned one. Nothing was sent. */
export class FingerprintMismatchError extends RunnerConnectError {
  constructor(message: string, public readonly presented: string) {
    super(message);
    this.name = 'FingerprintMismatchError';
  }
}
/** The runner answered the upgrade with 401: wrong or missing token. */
export class RunnerTokenRefusedError extends RunnerConnectError {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerTokenRefusedError';
  }
}
/** The connection closed (or broke) while requests were pending. */
export class RunnerDisconnectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerDisconnectedError';
  }
}
