// The worker leg of rpa-control/1 (docs/reference/rpa-control-protocol.md): a desktop run reaches its runner through
// RPA Control instead of directly. The engine opens TLS to RPA Control (the system's CAs, or the credential's own CA),
// sends the upgrade with the client key, the policy hash and the run metadata, and waits on the open connection for the
// one `ready` message; from the next message on the connection is the pass-through to the machine's runner, and
// RunnerClient speaks JSON-RPC protocol 1 over it as it does over a direct connection.
//
// Before `ready`, a refusal or a close is retried or not as controlReconnectAction says, after controlReconnectDelayMs
// (full jitter, Retry-After as the floor, read up to its ceiling), until the run's time is up. After `ready`, nothing is
// retried here: a close this end did not send leaves the run's outcome unknown (task.ts says so and stops). The one
// exception is the runner refusing run.begin as busy before any step was sent: busy() closes with 4423 runner_busy and
// the next open connects again. Resuming a channel is not in version 1: no `resume` is ever sent.
//
// The client key is held in a private field: it is written only into the upgrade request, after the TLS handshake
// verified the service's certificate, and never into a message. Text RPA Control sends (an error message, a close
// reason) reaches a message only cut and cleaned (peerText), or not at all.

import { createSecureContext, connect as tlsConnect, type TLSSocket } from 'node:tls';
import { isIP } from 'node:net';
import type { RunnerClient, RunnerTransport } from './client.js';
import {
  CONTROL_ERRORS, CONTROL_WORKER_LIMITS, controlConnectRequest, ControlProtocolError, controlReconnectAction, controlReconnectDelayMs, matchesControlFormat,
  parseControlErrorAnswer, parseControlWorkerMessage, type ControlErrorCode, type ControlRunMetadata, type ControlRunMode, type ControlWorkerMessage,
} from './control-protocol.js';
import { peerText } from './peer-text.js';
import { RunnerConnectError } from './protocol.js';
import { acceptKey, encodeFrame, FrameReader, isValidCloseCode, newKey, OPCODE, WS_CLOSE, WsProtocolError } from './ws.js';

/**
 * How a desktop run reaches its machine through RPA Control: the RPA Control credential (url, clientKey, ca) and the
 * Run Steps parameters (machine or pool, the wait, the run's declared metadata). The node fills it.
 */
export interface ControlEndpoint {
  /** RPA Control's address: https:// or wss://, a host and an optional port (default 443); no path, user, query or fragment. */
  url: string;
  /** The client key (`rpa_ck_` and 43 characters). A secret: it goes only into the upgrade request, never into a message. */
  clientKey: string;
  /** PEM: the CA certificate(s) of a private TLS chain, trusted instead of the system's CAs. Absent: the system's CAs. */
  ca?: string;
  /** The machine's name, taken literally. Exactly one of machine and pool. */
  machine?: string;
  /** The pool's name, taken literally. Exactly one of machine and pool. */
  pool?: string;
  /** Wait for a Free Machine, in ms: 0 to 3,600,000 (default 300,000). It covers the whole search, reconnects included. */
  waitMs?: number;
  /** X-RPA-Policy-Hash: the SHA-256 of the instance's RPA policy, 64 lowercase hex digits. Declared, not verified. */
  policyHash?: string;
  /**
   * What the run declares about itself (X-RPA-Run) that the engine cannot know. The engine adds the step document's
   * hash, the step set's name and version.
   */
  run: { workflowId: string; executionId: string; mode?: ControlRunMode; keyFingerprint?: string };
}

/** The clock, timers and random source of the transport: tests replace them, so nothing waits for real. */
export interface ControlClock {
  now(): number;
  /** Waits `ms`; rejects when the signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Calls `fn` after `ms`; the result cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
  /** A number in [0, 1): the jitter of the backoff. */
  random(): number;
}

export const REAL_CONTROL_CLOCK: ControlClock = Object.freeze({
  now: () => Date.now(),
  random: () => Math.random(),
  setTimer: (fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  sleep: (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return; }
    const onAbort = () => { clearTimeout(t); reject(new Error('aborted')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  }),
});

/**
 * From the TCP connection to the end of the upgrade's answer (RPA Control answers 101 at once, or refuses at once).
 * A choice of this engine, not of the protocol.
 */
export const CONTROL_HANDSHAKE_TIMEOUT_MS = 10_000;
/** The head of an answer to the upgrade, at most. */
const MAX_ANSWER_HEAD = 16 * 1024;
/** A refusal's body, read at most this far (an error body is a code and at most 2,000 characters). */
const MAX_REFUSAL_BODY = 64 * 1024;
/** RPA Control's own text in a message, at most this many characters. */
const MAX_SHOWN_TEXT = 200;

/** The error a client action on a refusal or close is fed and what decided it. */
export class ControlConnectError extends RunnerConnectError {
  constructor(
    message: string,
    /** What the worker does next: 'retry' (back off, connect again) or 'stop'. */
    public readonly action: 'retry' | 'stop',
    public readonly detail: {
      /** RPA Control's error code (from a JSON body or a close reason), known to this version or not. */
      code?: string;
      status?: number;
      closeCode?: number;
      retryAfterSeconds?: number;
      /** The credential or the node's settings are wrong (the key, its reach, the policy hash, the certificate). */
      config?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'ControlConnectError';
  }

  get code(): string | undefined { return this.detail.code; }
}

/** The address of RPA Control from the credential's URL. `shown` is safe for messages. */
interface ControlAddress { host: string; port: number; servername?: string; hostHeader: string; shown: string }

export const CONTROL_URL_INVALID = 'The RPA Control URL must be https:// (or wss://) with a host and an optional port, and nothing after it: no path, user name, query or fragment.';
export const CONTROL_KEY_INVALID = 'The RPA Control client key is not a client key: it starts with rpa_ck_ and has 50 characters. Paste it again from RPA Control.';
export const CONTROL_CA_INVALID = 'The RPA Control CA certificate is not a PEM certificate (-----BEGIN CERTIFICATE-----).';
export const CONTROL_TARGET_INVALID = 'Name exactly one machine or one pool for RPA Control: 1 to 63 letters, digits, dots, hyphens and underscores, starting with a letter or digit.';
export const CONTROL_WAIT_INVALID = 'Wait for a Free Machine must be a whole number of milliseconds from 0 to 3,600,000.';
export const CONTROL_RUN_INVALID = 'The run cannot be described to RPA Control: the workflow and execution ids must be 1 to 64 letters, digits, hyphens and underscores.';
/** Appended to a failure after `ready` when this end did not close the connection. */
export const CONTROL_OUTCOME_UNKNOWN = 'the connection through RPA Control closed during the run, so its outcome is unknown; it is not run again by itself';

function controlAddress(url: string): ControlAddress {
  const raw = String(url ?? '').trim();
  if (!URL.canParse(raw)) throw new Error(CONTROL_URL_INVALID);
  const u = new URL(raw);
  if (u.protocol !== 'https:' && u.protocol !== 'wss:') throw new Error(CONTROL_URL_INVALID);
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '') || !u.hostname) throw new Error(CONTROL_URL_INVALID);
  const port = u.port ? Number(u.port) : 443;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const hostHeader = port === 443 ? u.hostname : `${u.hostname}:${port}`;
  return { host, port, ...(isIP(host) ? {} : { servername: host }), hostHeader, shown: `https://${u.hostname}:${port}` };
}

/** The certificate checks a TLS error means: the service is not the one the credential trusts. Not retried. */
const CERTIFICATE_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|ALTNAME|DEPTH_ZERO|HOSTNAME/;

/** A worker's action on a refusal or a close before ready, and the error that carries it. */
function refusal(where: string, target: string, waitSeconds: number, input: { code?: string; status?: number; closeCode?: number; retryAfterSeconds?: number; said?: string }): ControlConnectError {
  const action = controlReconnectAction({ side: 'worker', ...(input.code !== undefined ? { code: input.code } : {}), ...(input.status !== undefined ? { status: input.status } : {}), ...(input.closeCode !== undefined ? { closeCode: input.closeCode } : {}) });
  // The code decides; without one the table knows, a close code the table knows (as controlReconnectAction reads it).
  const known = input.code !== undefined && Object.hasOwn(CONTROL_ERRORS, input.code) ? input.code as ControlErrorCode
    : input.code === undefined && input.closeCode !== undefined ? CODE_OF_CLOSE.get(input.closeCode) : undefined;
  const how = input.status !== undefined ? `HTTP ${input.status}` : input.closeCode !== undefined ? `close code ${input.closeCode}` : 'the connection ended';
  const config = known === 'unauthorized' || known === 'forbidden' || known === 'policy_invalid';
  let message: string;
  switch (known) {
    case 'no_free_machine':
      message = `No ${target} was free in RPA Control within the wait of ${waitSeconds} s (no_free_machine).`;
      break;
    case 'machine_revoked':
      message = `RPA Control says the ${target} was revoked (machine_revoked): an administrator must enroll it again, or choose another machine or pool.`;
      break;
    case 'unauthorized':
      message = 'RPA Control did not accept the client key (unauthorized): check the RPA Control credential.';
      break;
    case 'forbidden':
      message = `RPA Control refused the client key for the ${target} (forbidden): the key does not reach it, or it does not exist.`;
      break;
    case 'policy_invalid':
      message = 'RPA Control requires the RPA policy hash of this n8n instance (policy_invalid): set the instance\'s RPA policy.';
      break;
    case 'rate_limited':
      message = 'RPA Control refused the connection: the client key is over one of its caps (rate_limited).';
      break;
    case 'not_leader': case 'internal_error': case 'too_many_connections':
      message = `RPA Control at ${where} is not available (${known}).`;
      break;
    case 'invalid_message': case 'too_large':
      message = `RPA Control refused the request as not valid (${known}): the node and RPA Control may be versions that do not match.`;
      break;
    case undefined:
      message = input.code !== undefined
        ? `RPA Control refused the connection (${input.code}, ${how})${input.said ? `: ${input.said}` : ''}.`
        : `RPA Control at ${where}, or a proxy in front of it, refused the connection (${how}).`;
      break;
    default:
      message = `RPA Control refused the connection (${known}, ${how}).`;
  }
  const detail: ControlConnectError['detail'] = {
    ...(input.code !== undefined ? { code: input.code } : {}), ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.closeCode !== undefined ? { closeCode: input.closeCode } : {}), ...(input.retryAfterSeconds !== undefined ? { retryAfterSeconds: input.retryAfterSeconds } : {}),
    ...(config ? { config } : {}),
  };
  return new ControlConnectError(message, action === 'retry' ? 'retry' : 'stop', detail);
}

const CODE_OF_CLOSE = new Map((Object.keys(CONTROL_ERRORS) as ControlErrorCode[]).flatMap((c) => {
  const close = CONTROL_ERRORS[c].close;
  return close === null ? [] : [[close as number, c] as const];
}));

/** An answer to the upgrade that is not a 101: its status, its headers and its body. */
interface Answer { status: number; headers: Map<string, string>; body: Buffer }

/** The connection to RPA Control for one run: connects until a machine is ready, again only after a busy runner. */
export class ControlTransport implements RunnerTransport {
  readonly kind = 'control';
  readonly #key: string;
  readonly #address: ControlAddress;
  readonly #ca: string | undefined;
  readonly #target: { machine: string } | { pool: string };
  readonly #waitMs: number;
  readonly #policyHash: string | undefined;
  readonly #run: ControlRunMetadata;
  readonly #clock: ControlClock;
  #attempt = 0;
  #delayMs = 0;
  #waitUntil: number | undefined;
  #last: ControlConnectError | undefined;
  #ready: ControlWorkerMessage | undefined;
  /** Connections attempted, refused or not (for messages and tests). */
  attempts = 0;

  /**
   * Checks everything it can before connecting (URL, key, CA, target, wait, run metadata) and throws a plain Error with
   * a configuration message, which never holds a value that was given.
   */
  constructor(endpoint: ControlEndpoint, run: { hash: string; bot?: string; version?: number }, clock: Partial<ControlClock> = {}) {
    this.#address = controlAddress(endpoint.url);
    this.#clock = { ...REAL_CONTROL_CLOCK, ...clock };
    const machine = endpoint.machine;
    const pool = endpoint.pool;
    if ((machine === undefined) === (pool === undefined)) throw new Error(CONTROL_TARGET_INVALID);
    this.#target = machine !== undefined ? { machine } : { pool: pool! };
    this.#waitMs = endpoint.waitMs ?? CONTROL_WORKER_LIMITS.defaultWaitMs;
    this.#policyHash = endpoint.policyHash;
    this.#run = {
      workflowId: endpoint.run.workflowId, executionId: endpoint.run.executionId, mode: endpoint.run.mode ?? 'run', hash: run.hash,
      ...(endpoint.run.keyFingerprint !== undefined ? { keyFingerprint: endpoint.run.keyFingerprint } : {}),
      ...(run.bot !== undefined ? { bot: run.bot } : {}),
      ...(run.version !== undefined ? { version: run.version } : {}),
    };
    if (typeof endpoint.clientKey !== 'string') throw new Error(CONTROL_KEY_INVALID);
    this.#key = endpoint.clientKey;
    // The request as it will be sent, checked now: each refusal names its field and never its value.
    this.#request(this.#waitMs);
    if (endpoint.ca !== undefined) {
      try {
        createSecureContext({ ca: endpoint.ca });
      } catch {
        throw new Error(CONTROL_CA_INVALID);
      }
      if (!/-----BEGIN CERTIFICATE-----/.test(endpoint.ca)) throw new Error(CONTROL_CA_INVALID);
    }
    this.#ca = endpoint.ca;
  }

  /** The `ready` of the connection open() returned last: the machine's name, the channel, the machine's features. */
  get ready(): ControlWorkerMessage | undefined {
    return this.#ready;
  }

  /** What the node shows of the target: `machine "x"` or `pool "x"` (names are checked: no quote or control character). */
  get target(): string {
    return 'machine' in this.#target ? `machine "${this.#target.machine}"` : `pool "${this.#target.pool}"`;
  }

  #request(waitMs: number): { path: string; headers: Record<string, string> } {
    try {
      return controlConnectRequest({ ...this.#target, waitMs, clientKey: this.#key, ...(this.#policyHash !== undefined ? { policyHash: this.#policyHash } : {}), run: this.#run });
    } catch (e) {
      if (!(e instanceof ControlProtocolError)) throw e;
      const f = e.field;
      if (f === 'authorization') throw new Error(CONTROL_KEY_INVALID);
      if (f === 'target' || f === 'machine' || f === 'pool') throw new Error(CONTROL_TARGET_INVALID);
      if (f === 'waitMs') throw new Error(CONTROL_WAIT_INVALID);
      if (f === 'x-rpa-policy-hash') throw new Error('The RPA policy hash must be 64 lowercase hexadecimal digits.');
      throw new Error(CONTROL_RUN_INVALID);
    }
  }

  /**
   * Connects until RPA Control sends `ready`, backing off between attempts as the protocol says, within `timeoutMs`
   * (the run's time). Resolves with the socket, paused, positioned at the first pass-through byte. Throws
   * ControlConnectError (refused, not reachable, out of time) or, when the signal aborts, an Error.
   */
  async open({ timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }): Promise<{ socket: TLSSocket; rest: Buffer }> {
    const clock = this.#clock;
    const deadline = clock.now() + timeoutMs;
    this.#waitUntil ??= clock.now() + this.#waitMs;
    this.#ready = undefined;
    for (;;) {
      if (signal?.aborted) throw new Error('aborted');
      if (this.#delayMs > 0) {
        if (clock.now() + this.#delayMs >= deadline) throw this.#gaveUp();
        await clock.sleep(this.#delayMs, signal);
        this.#delayMs = 0;
      }
      const left = deadline - clock.now();
      if (left <= 0) throw this.#gaveUp();
      const waitMs = Math.max(0, Math.floor(Math.min(this.#waitUntil - clock.now(), left)));
      try {
        return await this.#once(waitMs, deadline, signal);
      } catch (e) {
        if (!(e instanceof ControlConnectError) || e.action !== 'retry' || signal?.aborted) throw e;
        this.#retryAfter(e);
      }
    }
  }

  /**
   * The runner refused run.begin as busy before any step was sent: closes the connection with 4423 runner_busy, so
   * RPA Control does not offer that machine again until its next heartbeat. The next open() backs off and connects again.
   */
  async busy(client: RunnerClient): Promise<void> {
    const code = 'runner_busy';
    await client.close(CONTROL_ERRORS[code].close, code);
    this.#ready = undefined;
    const action = controlReconnectAction({ side: 'worker', code, ready: true });
    this.#retryAfter(new ControlConnectError(`The runner of every machine RPA Control offered was busy with another run (${code}).`, action === 'retry' ? 'retry' : 'stop', { code }));
  }

  #retryAfter(e: ControlConnectError): void {
    this.#last = e;
    this.#delayMs = controlReconnectDelayMs({
      action: 'retry', attempt: this.#attempt++, random: this.#clock.random(),
      ...(e.detail.retryAfterSeconds !== undefined ? { retryAfterSeconds: e.detail.retryAfterSeconds } : {}),
    });
  }

  #gaveUp(): ControlConnectError {
    const last = this.#last;
    const tries = `${this.attempts} attempt${this.attempts === 1 ? '' : 's'}`;
    if (!last) return new ControlConnectError(`RPA Control at ${this.#address.shown} was not tried: the run's time was up.`, 'stop');
    return new ControlConnectError(`${last.message} Gave up after ${tries}: the run's time was up.`, 'stop', { ...last.detail });
  }

  #fail(input: Parameters<typeof refusal>[3]): ControlConnectError {
    return refusal(this.#address.shown, this.target, Math.round(this.#waitMs / 1000), input);
  }

  /** One attempt: TLS, the upgrade, and the wait for `ready`. */
  async #once(waitMs: number, deadline: number, signal: AbortSignal | undefined): Promise<{ socket: TLSSocket; rest: Buffer }> {
    const { path, headers } = this.#request(waitMs);
    this.attempts++;
    const socket = await this.#tls(deadline, signal);
    const key = newKey();
    let answer: { upgraded: true; rest: Buffer } | ({ upgraded: false } & Answer);
    try {
      answer = await this.#upgrade(socket, path, headers, key, deadline, signal);
    } catch (e) {
      socket.destroy();
      throw e;
    }
    if (!answer.upgraded) {
      socket.destroy();
      throw this.#refused(answer);
    }
    return this.#waitForReady(socket, answer.rest, deadline, signal);
  }

  /** TLS to RPA Control, its certificate verified against the system's CAs or the credential's CA. Nothing is written. */
  #tls(deadline: number, signal: AbortSignal | undefined): Promise<TLSSocket> {
    const a = this.#address;
    const clock = this.#clock;
    return new Promise((resolve, reject) => {
      const socket = tlsConnect({
        host: a.host, port: a.port, ...(a.servername ? { servername: a.servername } : {}), ...(this.#ca !== undefined ? { ca: this.#ca } : {}),
        rejectUnauthorized: true, minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'],
      });
      // An error after this promise settled (a reset while the socket is torn down) must not end the process.
      socket.on('error', () => undefined);
      const cancels: (() => void)[] = [];
      const done = (err?: Error) => {
        for (const c of cancels) c();
        signal?.removeEventListener('abort', onAbort);
        socket.off('secureConnect', onSecure);
        socket.off('error', onError);
        if (err) { socket.destroy(); reject(err); } else resolve(socket);
      };
      const onSecure = () => done();
      const onError = (e: NodeJS.ErrnoException) => {
        const why = peerText(e.message.split('\n')[0], MAX_SHOWN_TEXT);
        if (typeof e.code === 'string' && CERTIFICATE_ERROR.test(e.code)) {
          done(new ControlConnectError(`The certificate of RPA Control at ${a.shown} is not trusted (${why}): check the RPA Control credential's URL and CA certificate.`, 'stop', { config: true }));
        } else {
          done(new ControlConnectError(`Could not connect to RPA Control at ${a.shown} (${why}).`, 'retry'));
        }
      };
      const onAbort = () => done(new Error('aborted'));
      const ms = Math.max(1, Math.min(CONTROL_HANDSHAKE_TIMEOUT_MS, deadline - clock.now()));
      cancels.push(clock.setTimer(() => done(new ControlConnectError(`Could not connect to RPA Control at ${a.shown} (no answer within ${Math.ceil(ms / 1000)} s).`, 'retry')), ms));
      socket.once('secureConnect', onSecure);
      socket.on('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Writes the upgrade request and reads the answer: 101 (and the bytes after it), or a refusal with its body. */
  #upgrade(socket: TLSSocket, path: string, headers: Record<string, string>, key: string, deadline: number, signal: AbortSignal | undefined): Promise<{ upgraded: true; rest: Buffer } | ({ upgraded: false } & Answer)> {
    const a = this.#address;
    const clock = this.#clock;
    return new Promise((resolve, reject) => {
      let head = Buffer.alloc(0);
      let answer: Answer | undefined;
      const cancels: (() => void)[] = [];
      const done = (err: Error | undefined, value?: { upgraded: true; rest: Buffer } | ({ upgraded: false } & Answer)) => {
        for (const c of cancels) c();
        signal?.removeEventListener('abort', onAbort);
        socket.off('data', onData);
        socket.off('end', onEnd);
        socket.off('close', onEnd);
        socket.off('error', onError);
        socket.pause();
        if (err) reject(err); else resolve(value!);
      };
      const unreachable = (why: string) => new ControlConnectError(`Could not connect to RPA Control at ${a.shown} (${why}).`, 'retry');
      const finishRefusal = (complete: boolean) => {
        const body = readBody(answer!, complete);
        if (body === undefined) return false;
        done(undefined, { upgraded: false, ...answer!, body });
        return true;
      };
      const onData = (chunk: Buffer) => {
        if (answer) {
          answer.body = Buffer.concat([answer.body, chunk]);
          if (answer.body.length > MAX_REFUSAL_BODY + 1024) { done(undefined, { upgraded: false, ...answer, body: Buffer.alloc(0) }); return; }
          finishRefusal(false);
          return;
        }
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) {
          if (head.length > MAX_ANSWER_HEAD) done(unreachable('the answer is not HTTP'));
          return;
        }
        const lines = head.subarray(0, end).toString('latin1').split('\r\n');
        const status = Number(/^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(lines[0] ?? '')?.[1] ?? 0);
        const map = new Map<string, string>();
        for (const l of lines.slice(1)) {
          const i = l.indexOf(':');
          if (i > 0) map.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim());
        }
        if (status === 0) { done(unreachable('the answer is not HTTP')); return; }
        if (status === 101) {
          if (map.get('upgrade')?.toLowerCase() !== 'websocket' || map.get('sec-websocket-accept') !== acceptKey(key)) {
            done(new ControlConnectError(`RPA Control at ${a.shown}, or a proxy in front of it, answered with a WebSocket upgrade that is not valid.`, 'stop'));
            return;
          }
          done(undefined, { upgraded: true, rest: head.subarray(end + 4) });
          return;
        }
        answer = { status, headers: map, body: head.subarray(end + 4) };
        finishRefusal(false);
      };
      const onEnd = () => {
        if (answer) { if (!finishRefusal(true)) done(undefined, { upgraded: false, ...answer, body: Buffer.alloc(0) }); return; }
        done(unreachable('the connection closed during the upgrade'));
      };
      const onError = (e: Error) => done(unreachable(peerText(e.message.split('\n')[0], MAX_SHOWN_TEXT)));
      const onAbort = () => done(new Error('aborted'));
      const ms = Math.max(1, Math.min(CONTROL_HANDSHAKE_TIMEOUT_MS, deadline - clock.now()));
      cancels.push(clock.setTimer(() => {
        if (answer) done(undefined, { upgraded: false, ...answer, body: Buffer.alloc(0) });
        else done(unreachable(`no answer to the upgrade within ${Math.ceil(ms / 1000)} s`));
      }, ms));
      socket.on('data', onData);
      socket.once('end', onEnd);
      socket.once('close', onEnd);
      socket.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      // The header values are checked by controlConnectRequest: none can hold a line break.
      const lines = [`GET ${path} HTTP/1.1`, `Host: ${a.hostHeader}`, 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13'];
      for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      socket.resume();
    });
  }

  /** A refusal over HTTP: the code of its JSON body (when it is one), its status and its Retry-After. */
  #refused(answer: Answer): ControlConnectError {
    let code: string | undefined;
    let said: string | undefined;
    try {
      const body = parseControlErrorAnswer(new TextDecoder('utf-8', { fatal: true }).decode(answer.body));
      code = body.error;
      said = peerText(body.message, MAX_SHOWN_TEXT);
    } catch {
      // Not RPA Control's error body (a proxy's page): the status decides.
    }
    const retryAfter = answer.headers.get('retry-after');
    // A whole number of seconds; any other form (an HTTP date, a fraction) is ignored. The ceiling is applied by
    // controlReconnectDelayMs.
    const retryAfterSeconds = retryAfter !== undefined && /^[0-9]{1,10}$/.test(retryAfter) ? Number(retryAfter) : undefined;
    return this.#fail({ status: answer.status, ...(code !== undefined ? { code } : {}), ...(said ? { said } : {}), ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) });
  }

  /**
   * After the 101: answers pings, ignores pongs and messages of a type it does not know, and resolves at `ready` with
   * the bytes after it. Closes with invalid_message on a message that does not parse; a close from RPA Control, a
   * silence of silenceTimeoutMs or a broken connection rejects with what the reconnect table says.
   */
  #waitForReady(socket: TLSSocket, first: Buffer, deadline: number, signal: AbortSignal | undefined): Promise<{ socket: TLSSocket; rest: Buffer }> {
    const clock = this.#clock;
    const a = this.#address;
    // Before ready only control messages: 1 MiB. After it the runner's messages, read by RunnerClient with its own limit.
    const reader = new FrameReader(false, CONTROL_WORKER_LIMITS.maxControlMessageBytes);
    return new Promise((resolve, reject) => {
      let settled = false;
      const cancels: (() => void)[] = [];
      const send = (opcode: number, payload: Buffer) => { if (!socket.destroyed && socket.writable) socket.write(encodeFrame(opcode, payload, true)); };
      const finish = (err: Error | undefined, ready?: ControlWorkerMessage) => {
        if (settled) return;
        settled = true;
        for (const c of cancels) c();
        signal?.removeEventListener('abort', onAbort);
        socket.off('data', onData);
        socket.off('close', onClose);
        socket.off('error', onError);
        if (err) { socket.destroy(); reject(err); return; }
        socket.pause();
        this.#ready = ready;
        resolve({ socket, rest: reader.drain() });
      };
      /** This end ends the connection: a close frame with the code (and the code's name as reason), then the socket. */
      const closeWith = (code: number, reason: string, err: Error) => {
        send(OPCODE.close, closePayload(code, reason));
        socket.end();
        finish(err);
      };
      let silence: () => void = () => undefined;
      const heard = () => {
        silence();
        silence = clock.setTimer(() => closeWith(1001, '', new ControlConnectError(
          `RPA Control at ${a.shown} sent nothing for ${CONTROL_WORKER_LIMITS.silenceTimeoutMs / 1000} s while the run waited for a machine.`, 'retry',
        )), CONTROL_WORKER_LIMITS.silenceTimeoutMs);
      };
      cancels.push(() => silence());
      const invalid = (why: string) => {
        const code: ControlErrorCode = 'invalid_message';
        closeWith(CONTROL_ERRORS[code].close!, code, new ControlConnectError(`RPA Control at ${a.shown} sent ${why} before a machine was ready (${code}).`, 'stop'));
      };
      const onFrames = (chunk: Buffer) => {
        let frames;
        try {
          frames = reader.push(chunk, (f) => f.opcode === OPCODE.text && isReady(f.payload));
        } catch (e) {
          const code = e instanceof WsProtocolError ? e.closeCode : WS_CLOSE.protocolError;
          const name = code === WS_CLOSE.tooBig ? 'too_large' : 'invalid_message';
          closeWith(code, '', new ControlConnectError(`RPA Control at ${a.shown} broke the WebSocket frame rules before a machine was ready (${name}).`, 'stop', { code: name }));
          return;
        }
        for (const f of frames) {
          if (settled) return;
          if (f.opcode === OPCODE.ping) { send(OPCODE.pong, f.payload); continue; }
          if (f.opcode === OPCODE.pong) continue;
          if (f.opcode === OPCODE.close) { onCloseFrame(f.payload); return; }
          if (f.opcode !== OPCODE.text) { invalid('a binary message'); return; }
          const text = utf8(f.payload);
          if (text === undefined) { invalid('a text that is not UTF-8'); return; }
          let message: ControlWorkerMessage;
          try {
            message = parseControlWorkerMessage(text);
          } catch (e) {
            // A message of a type this version does not know is dropped; no connection closes over it.
            if (e instanceof ControlProtocolError && e.code === 'unknown_type') continue;
            invalid('a message that is not valid');
            return;
          }
          finish(undefined, message);
          return;
        }
      };
      const onCloseFrame = (payload: Buffer) => {
        const raw = payload.length >= 2 ? payload.readUInt16BE(0) : undefined;
        const valid = raw !== undefined && isValidCloseCode(raw);
        const reason = payload.length > 2 ? utf8(payload.subarray(2)) : '';
        // A reason counts only as an error code: anything else in it is never shown.
        const code = reason !== undefined && matchesControlFormat('errorCode', reason) ? reason : undefined;
        send(OPCODE.close, payload.length === 0 || valid ? payload.subarray(0, 2) : closePayload(WS_CLOSE.protocolError));
        socket.end();
        finish(this.#fail({ ...(valid ? { closeCode: raw } : {}), ...(code !== undefined ? { code } : {}) }));
      };
      const onData = (chunk: Buffer) => { heard(); onFrames(chunk); };
      const onClose = () => finish(this.#fail({}));
      const onError = () => undefined;
      const onAbort = () => closeWith(1001, '', new Error('aborted'));
      cancels.push(clock.setTimer(() => closeWith(1001, '', new ControlConnectError(`No machine was ready in RPA Control at ${a.shown} before the run's time was up.`, 'stop')), Math.max(1, deadline - clock.now())));
      socket.on('data', onData);
      socket.once('close', onClose);
      socket.on('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      heard();
      if (first.length) onData(first);
      if (!settled) socket.resume();
    });
  }
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function utf8(bytes: Buffer): string | undefined {
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** Whether a text frame is the `ready` message: reading stops after it, so the pass-through's bytes stay unread. */
function isReady(payload: Buffer): boolean {
  const text = utf8(payload);
  if (text === undefined) return false;
  try {
    parseControlWorkerMessage(text);
    return true;
  } catch {
    return false;
  }
}

/** A close frame's payload: the code, then the reason (an ASCII error code here). */
function closePayload(code: number, reason = ''): Buffer {
  const payload = Buffer.alloc(2 + reason.length);
  payload.writeUInt16BE(code, 0);
  payload.write(reason, 2, 'latin1');
  return payload;
}

/**
 * A refusal's body once it is all there, by Content-Length or chunked transfer coding; undefined while more is to come.
 * `complete`: the connection ended, so what arrived is all there is. Over MAX_REFUSAL_BODY: an empty body (the status
 * decides).
 */
function readBody(answer: Answer, complete: boolean): Buffer | undefined {
  const length = answer.headers.get('content-length');
  if (answer.headers.get('transfer-encoding')?.toLowerCase() === 'chunked') {
    const out: Buffer[] = [];
    let at = 0;
    const b = answer.body;
    for (;;) {
      const eol = b.indexOf('\r\n', at);
      if (eol < 0) return complete ? Buffer.alloc(0) : undefined;
      const size = Number.parseInt(b.subarray(at, eol).toString('latin1').split(';')[0], 16);
      if (!Number.isInteger(size) || size < 0) return Buffer.alloc(0);
      if (size === 0) return Buffer.concat(out);
      if (b.length < eol + 2 + size + 2) return complete ? Buffer.alloc(0) : undefined;
      out.push(b.subarray(eol + 2, eol + 2 + size));
      if (out.reduce((n, p) => n + p.length, 0) > MAX_REFUSAL_BODY) return Buffer.alloc(0);
      at = eol + 2 + size + 2;
    }
  }
  if (length !== undefined && /^[0-9]{1,10}$/.test(length)) {
    const n = Number(length);
    if (n > MAX_REFUSAL_BODY) return Buffer.alloc(0);
    if (answer.body.length >= n) return answer.body.subarray(0, n);
    return complete ? Buffer.alloc(0) : undefined;
  }
  return complete ? answer.body.subarray(0, MAX_REFUSAL_BODY) : undefined;
}
