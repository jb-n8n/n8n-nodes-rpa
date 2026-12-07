// The worker leg of rpa-control/1 (docs/reference/rpa-control-protocol.md): a desktop run reaches its runner through
// RPA Control instead of directly. The engine opens TLS to RPA Control (the system's CAs, or the credential's own CA),
// sends the upgrade with the client key, the policy hash and the run metadata, and waits on the open connection for the
// one `ready` message; from the next message on the connection is the pass-through to the machine's runner, and
// RunnerClient speaks JSON-RPC protocol 1 over it as it does over a direct connection.
//
// Before `ready`, a refusal or a close is retried or not as controlReconnectAction says, after controlReconnectDelayMs
// (full jitter; a longer Retry-After decides, with the same jitter), until the wait for a free machine or the run's time
// is over. After `ready`, nothing is retried here: a close this end did not send, or a call with no answer, ends the
// run (task.ts says whether its outcome is unknown: only once run.begin was sent). The one exception is the runner
// refusing run.begin as busy before any step was sent: busyAgain() has run.begin sent again on the same connection for
// CONTROL_BUSY_WAIT_MS, then busy() closes with 4423 runner_busy and the next open connects again.
//
// The resumable data channel (rpa-control/1, Resumable data channel): every connect announces it (X-RPA-Features). Only
// when `ready` agrees it (channelFeatures with resumable-channel, and a channelSecret) does open() hand RunnerClient a
// ResumableSocket instead of the TLS socket: the same WebSocket frames on the RunnerClient side, one binary frame with a
// seq and an ack per message on the wire, and a drop resumed with resume=<channel> and the secret within the run's
// lease, so RunnerClient sees one unbroken connection and nothing is sent twice at the JSON-RPC level. Every other
// `ready` (an older RPA Control or machine) gets the TLS socket as before, and the direct connection never resumes.
//
// The client key is held in a private field: it is written only into the upgrade request, after the TLS handshake
// verified the service's certificate, and never into a message. Text RPA Control sends (an error message, a close
// reason) reaches a message only cut and cleaned (peerText) with the key masked, or not at all. The channel secret is
// held by the channel's ResumableSocket only, while the channel lives, and is written only into a resume frame.

import { isUtf8 } from 'node:buffer';
import { Duplex } from 'node:stream';
import { createSecureContext, connect as tlsConnect, type TLSSocket } from 'node:tls';
import { isIP } from 'node:net';
import type { RunnerClient, RunnerTransport } from './client.js';
import {
  CONTROL_ERRORS, CONTROL_PATHS, CONTROL_WORKER_LIMITS, controlConnectRequest, controlNotLeaderRetryMs, ControlProtocolError, controlReconnectAction, controlReconnectDelayMs, controlRetryAfterSeconds, matchesControlFormat,
  parseControlErrorAnswer, parseControlWorkerMessage, type ControlErrorCode, type ControlRunMetadata, type ControlRunMode, type ControlWorkerMessage,
} from './control-protocol.js';
import { createMasker, type Masker } from '../secrets/mask.js';
import { peerText } from './peer-text.js';
import { RunnerConnectError } from './protocol.js';
import {
  decodeResumableFrame, encodeResumableFrame, ENGINE_RESUME_BUDGET, parseChannelOffer, RESUME_DATA_FLAGS, RESUME_FEATURE, RESUME_FRAME_BYTES, RESUME_FRAME_KINDS, RESUME_LIMITS,
  RESUME_QUERY, RESUME_RETRY_CODES, ResumableChannelError, ResumableWindow, resumeBackoffMs, resumeFeaturesHeader, type ChannelOffer, type ResumeBudget, type ResumeCharge,
} from './resumable.js';
import { acceptKey, encodeFrame, FrameReader, isValidCloseCode, newKey, OPCODE, PingAnswers, WS_CLOSE, WsProtocolError } from './ws.js';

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
  /**
   * Wait for a Free Machine, in ms: 0 to 3,600,000 (default 300,000). It covers the whole search, reconnects included:
   * once it is over no new connection is made, and a connection that has not had `ready` gets CONTROL_READY_GRACE_MS
   * more. The wait is part of the run's budget (budgetMs), not added to it: a `ready` that comes with less than the
   * lease left still starts the run, and no time is kept back for the steps.
   */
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
  /** Milliseconds on a clock that only moves forward (not the wall clock). */
  now(): number;
  /** Waits `ms`; rejects when the signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Calls `fn` after `ms`; the result cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
  /** A number in [0, 1): the jitter of the backoff. */
  random(): number;
}

export const REAL_CONTROL_CLOCK: ControlClock = Object.freeze({
  now: () => performance.now(),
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
/**
 * How long past the end of the wait for a free machine (waitMs) a connection may still wait for `ready`: RPA Control
 * ends a wait with no_free_machine itself, and this covers its message on the way. A choice of this engine.
 */
export const CONTROL_READY_GRACE_MS = 10_000;
/**
 * How long run.begin is sent again, on the machine RPA Control made ready, while its runner answers busy, before the
 * connection closes with runner_busy and RPA Control is asked again. The runner waits for the previous run's apps to
 * close before it answers run.begin, so a busy answer means a close-down that took longer than that wait, or another
 * run that holds the runner. Meanwhile the run keeps the machine, and so its place: a new connection would wait at the
 * back of RPA Control's line. A choice of this engine.
 */
export const CONTROL_BUSY_WAIT_MS = 10_000;
/** The wait between two run.begin on the same machine within CONTROL_BUSY_WAIT_MS. */
export const CONTROL_BUSY_RETRY_MS = 1_000;
/** 503 not_leader answers in a row that the connect sends again after notLeaderRetryMs; later ones wait by the leader backoff. */
const NOT_LEADER_QUICK_TRIES = 4;
/** The head of an answer to the upgrade, at most. */
const MAX_ANSWER_HEAD = 16 * 1024;
/** A refusal's body, read at most this far (an error body is a code and at most 2,000 characters). */
const MAX_REFUSAL_BODY = CONTROL_WORKER_LIMITS.maxRefusalBodyBytes;
/** RPA Control's own text in a message, at most this many characters. */
const MAX_SHOWN_TEXT = 200;

/** The error a client action on a refusal or close is fed and what decided it. */
export class ControlConnectError extends RunnerConnectError {
  constructor(
    message: string,
    /** What the worker does next: 'retry' (back off, connect again) or 'stop'. */
    public readonly action: 'retry' | 'stop',
    public readonly detail: {
      /**
       * RPA Control's error code (from a JSON body or a close reason), known to this version or not; without one, the
       * code a close code of the protocol stands for (4503: no_free_machine).
       */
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

export const CONTROL_URL_INVALID = 'The RPA Control URL must be https:// (or wss://) with a host and an optional port (1 to 65535), and nothing after it: no path, user name, query or fragment.';
export const CONTROL_URL_TRAILING_DOT = 'Write the host of the RPA Control URL without the final dot.';
export const CONTROL_KEY_INVALID = 'The RPA Control client key is not a client key: it starts with rpa_ck_ and has 50 characters. Paste it again from RPA Control.';
export const CONTROL_CA_INVALID = 'The RPA Control CA certificate is not a PEM certificate (-----BEGIN CERTIFICATE-----).';
export const CONTROL_TARGET_INVALID = 'Name exactly one machine or one pool for RPA Control: 1 to 63 letters, digits, dots, hyphens and underscores, starting with a letter or digit.';
export const CONTROL_WAIT_INVALID = 'Wait for a Free Machine must be a whole number of milliseconds from 0 to 3,600,000.';
export const CONTROL_RUN_INVALID = 'The run cannot be described to RPA Control: the workflow and execution ids must be 1 to 64 letters, digits, hyphens and underscores.';
/** The end of controlOutcomeUnknown's text, the same for every machine (the node's guidance matches on its words). */
export const CONTROL_OUTCOME_UNKNOWN = 'ended or stopped answering during the run, so its outcome is unknown; it is not run again by itself';
/**
 * Appended to a failure when, once run.begin was sent on the connection, this end did not close it or a call got no
 * answer: the machine may have done what it was asked. Names the machine to check.
 */
export const controlOutcomeUnknown = (machine: string): string => `the connection through RPA Control to machine "${machine}" ${CONTROL_OUTCOME_UNKNOWN}`;
/** Appended instead when the connection ended, or a call got no answer, before run.begin was sent: no step can have run. */
export const CONTROL_NOTHING_RAN = 'no step was sent to the machine, so nothing ran';
/**
 * How long the first hello after `ready` waits (never past the run's time). The machine opens its data channel at
 * once, then signs its bot user in (its RPA Supervisor allows that 90 s) and starts or dials the runner, and only then
 * does the runner answer; this covers the sign-in and a margin. A choice of this engine: the protocol names no limit.
 */
export const CONTROL_FIRST_HELLO_MS = 120_000;
/** The first hello after `ready` got no answer within its wait (CONTROL_FIRST_HELLO_MS, or less of the run's time). */
export const controlMachineNotReady = (machine: string, seconds: number): string =>
  `Machine "${machine}" did not get ready within ${seconds} s: its desktop runner did not answer through RPA Control. The machine signs its bot user in and starts the runner first; check that it can, on the machine itself.`;
/** The TLS handshake met an answer that is not TLS: the address is a plain http listener or port, not RPA Control's https:// address. */
export const controlAddressWithoutTls = (shown: string, code: string): string =>
  `RPA Control at ${shown}: the address answers without TLS (${code}). Use RPA Control's https:// address: the one its certificate names, not a plain http listener or port.`;
/** A connection error code that says the host name did not resolve (retried: DNS can come back). */
const NAME_NOT_RESOLVED = new Set(['ENOTFOUND', 'EAI_AGAIN']);
/** A TLS error code that says the other end does not speak TLS. Not retried. */
const NOT_TLS = new Set(['ERR_SSL_WRONG_VERSION_NUMBER', 'EPROTO']);

function controlAddress(url: string): ControlAddress {
  const raw = String(url ?? '').trim();
  if (!URL.canParse(raw)) throw new Error(CONTROL_URL_INVALID);
  const u = new URL(raw);
  if (u.protocol !== 'https:' && u.protocol !== 'wss:') throw new Error(CONTROL_URL_INVALID);
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '') || !u.hostname) throw new Error(CONTROL_URL_INVALID);
  const port = u.port ? Number(u.port) : 443;
  if (port === 0) throw new Error(CONTROL_URL_INVALID);
  // A host with a final dot names the same host, but the certificate is checked against the name without it.
  if (u.hostname.endsWith('.')) throw new Error(CONTROL_URL_TRAILING_DOT);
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
      message = target.startsWith('pool ')
        ? `No machine of ${target} was free in RPA Control within the wait of ${waitSeconds} s (no_free_machine).`
        : `${target.charAt(0).toUpperCase()}${target.slice(1)} was not free in RPA Control within the wait of ${waitSeconds} s (no_free_machine).`;
      break;
    case 'machine_revoked':
      message = `RPA Control says the ${target} was revoked (machine_revoked): an administrator must enroll it again, or choose another machine or pool.`;
      break;
    case 'unauthorized':
      message = 'RPA Control did not accept the client key (unauthorized): check the RPA Control credential.';
      break;
    case 'forbidden':
      message = `RPA Control refused the client key for the ${target} (forbidden): the key does not reach it, or it does not exist. A pool exists once a machine has enrolled in it.`;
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
  // The code that decided: RPA Control's own, else the one its close code stands for.
  const code = input.code ?? known;
  const detail: ControlConnectError['detail'] = {
    ...(code !== undefined ? { code } : {}), ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.closeCode !== undefined ? { closeCode: input.closeCode } : {}), ...(input.retryAfterSeconds !== undefined ? { retryAfterSeconds: input.retryAfterSeconds } : {}),
    ...(config ? { config } : {}),
  };
  return new ControlConnectError(message, action === 'retry' ? 'retry' : 'stop', detail);
}

const CODE_OF_CLOSE = new Map((Object.keys(CONTROL_ERRORS) as ControlErrorCode[]).flatMap((c) => {
  const close = CONTROL_ERRORS[c].close;
  return close === null ? [] : [[close as number, c] as const];
}));

/**
 * A 101's headers as RFC 6455 section 4.1 wants them, read strictly: Upgrade (websocket), Connection (with the upgrade
 * token) and Sec-WebSocket-Accept (the key's) each exactly once; no extension and no sub-protocol, since none was asked
 * for. Anything else is not an answer to this request.
 */
function validUpgrade(headers: Map<string, string[]>, accept: string): boolean {
  const one = (name: string): string | undefined => {
    const values = headers.get(name);
    return values?.length === 1 ? values[0] : undefined;
  };
  if (one('upgrade')?.toLowerCase() !== 'websocket') return false;
  const connection = one('connection');
  if (connection === undefined || !connection.split(',').some((t) => t.trim().toLowerCase() === 'upgrade')) return false;
  if (one('sec-websocket-accept') !== accept) return false;
  return !headers.has('sec-websocket-extensions') && !headers.has('sec-websocket-protocol');
}

/** An answer to the upgrade that is not a 101: its status, its headers and its body. */
/** headers: the last value of each; retryAfter: every Retry-After value as sent (controlRetryAfterSeconds reads them). */
interface Answer { status: number; headers: Map<string, string>; retryAfter: string[]; body: Buffer }

/** The connection to RPA Control for one run: connects until a machine is ready, again only after a busy runner. */
export class ControlTransport implements RunnerTransport {
  readonly kind = 'control';
  readonly #key: string;
  /** Masks the client key in text RPA Control sends back (a service that echoes the request). */
  readonly #masker: Masker;
  readonly #address: ControlAddress;
  readonly #ca: string | undefined;
  readonly #target: { machine: string } | { pool: string };
  readonly #waitMs: number;
  readonly #policyHash: string | undefined;
  readonly #run: ControlRunMetadata;
  readonly #clock: ControlClock;
  readonly #budget: ResumeBudget;
  #attempt = 0;
  /** 503 not_leader answers in a row, since the last other answer. */
  #notLeaderRow = 0;
  #delayMs = 0;
  #waitUntil: number | undefined;
  #last: ControlConnectError | undefined;
  #ready: ControlWorkerMessage | undefined;
  /** The first busy answer to run.begin on the connection open() returned last (the transport's clock). */
  #busySince: number | undefined;
  /** The resumable channel open() returned last, if `ready` agreed one. */
  #framed: ResumableSocket | undefined;
  /** Connections attempted, refused or not, resumes included (for messages and tests). */
  attempts = 0;

  /**
   * Checks everything it can before connecting (URL, key, CA, target, wait, run metadata) and throws a plain Error with
   * a configuration message, which never holds a value that was given. `budget`: the process's budget for resumable
   * channels (tests give their own).
   */
  constructor(endpoint: ControlEndpoint, run: { hash: string; bot?: string; version?: number }, clock: Partial<ControlClock> = {}, budget: ResumeBudget = ENGINE_RESUME_BUDGET) {
    this.#address = controlAddress(endpoint.url);
    this.#clock = { ...REAL_CONTROL_CLOCK, ...clock };
    this.#budget = budget;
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
    this.#masker = createMasker([endpoint.clientKey]);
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

  /** The connect request; every one announces the resumable channel. */
  #request(waitMs: number): { path: string; headers: Record<string, string> } {
    try {
      const request = controlConnectRequest({ ...this.#target, waitMs, clientKey: this.#key, ...(this.#policyHash !== undefined ? { policyHash: this.#policyHash } : {}), run: this.#run });
      return { path: request.path, headers: { ...request.headers, ...resumeFeaturesHeader([RESUME_FEATURE]) } };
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
   * (the run's time) and the wait for a free machine (waitMs, from the first attempt on): after a refusal, no attempt
   * starts once that wait is over. Resolves with the socket, paused, positioned at the first pass-through byte: the TLS
   * socket, or a ResumableSocket when `ready` agreed the resumable channel. Throws ControlConnectError (refused, not
   * reachable, out of time) or, when the signal aborts, an Error.
   */
  async open({ timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }): Promise<{ socket: Duplex; rest: Buffer }> {
    const clock = this.#clock;
    const deadline = clock.now() + timeoutMs;
    const waitUntil = this.#waitUntil ??= clock.now() + this.#waitMs;
    this.#ready = undefined;
    this.#framed = undefined;
    this.#busySince = undefined;
    for (;;) {
      if (signal?.aborted) throw new Error('aborted');
      if (this.#delayMs > 0) {
        if (clock.now() + this.#delayMs >= deadline) throw this.#gaveUp();
        // A wait that would end after the wait for a free machine is not waited: the last refusal stands.
        if (this.#last && clock.now() + this.#delayMs > waitUntil) throw this.#waitedOut();
        await clock.sleep(this.#delayMs, signal);
        this.#delayMs = 0;
      }
      if (this.#last && clock.now() >= waitUntil) throw this.#waitedOut();
      const left = deadline - clock.now();
      if (left <= 0) throw this.#gaveUp();
      const waitMs = Math.max(0, Math.floor(Math.min(waitUntil - clock.now(), left)));
      // The wait for `ready` on this connection: the run's time, and at most a little past the wait for a machine.
      const readyBy = Math.min(deadline, waitUntil + CONTROL_READY_GRACE_MS);
      let opened: Opened;
      try {
        opened = await this.#once(this.#request(waitMs), deadline, readyBy, signal);
      } catch (e) {
        if (!(e instanceof ControlConnectError) || e.action !== 'retry' || signal?.aborted) throw e;
        this.#retryAfter(e);
        continue;
      }
      const { socket, rest, ready, offer } = opened;
      this.#ready = ready;
      if (!offer.resumable) return { socket, rest };
      const channel = ready.channel;
      this.#framed = new ResumableSocket({
        socket, rest, secret: offer.channelSecret!, clock, budget: this.#budget,
        reconnect: (until, abort) => this.#reconnect(channel, until, abort),
      });
      return { socket: this.#framed, rest: Buffer.alloc(0) };
    }
  }

  /**
   * The run's lease (leaseMs of run.begin), about to be sent: on a resumable channel it is the window for a resume once
   * the machine has acknowledged run.begin (before that, defaultResumeWindowMs).
   */
  runLease(leaseMs: number): void {
    this.#framed?.lease(leaseMs);
  }

  /**
   * Connects again to resume a channel: resume=<channel> with the same client key, policy hash, run metadata and
   * features, until `until()` (the window) passes. Retries not_leader, rate_limited, internal_error, a 5xx or 429
   * without a protocol error body, a standard close code and no answer at all after resumeBackoffMs (Retry-After as its
   * floor); any other refusal ends the attempts.
   * Resolves with the socket after the `ready` that names the channel as resumable; throws what ended the attempts.
   */
  async #reconnect(channel: string, until: () => number, signal: AbortSignal): Promise<{ socket: TLSSocket; rest: Buffer }> {
    const clock = this.#clock;
    const request = { path: `${CONTROL_PATHS.connect}?${RESUME_QUERY.resume}=${channel}`, headers: this.#request(0).headers };
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new Error('aborted');
      const end = until();
      if (clock.now() >= end) throw new ControlConnectError('The window to resume the channel passed.', 'stop');
      try {
        const { socket, rest } = await this.#once(request, end, end, signal, channel);
        return { socket, rest };
      } catch (e) {
        if (signal.aborted || !(e instanceof ControlConnectError) || resumeAction(e) === 'stop') throw e;
        const delay = resumeBackoffMs({ attempt, random: clock.random(), ...(e.detail.retryAfterSeconds !== undefined ? { retryAfterSeconds: e.detail.retryAfterSeconds } : {}) });
        if (clock.now() + delay >= until()) throw e;
        await clock.sleep(delay, signal);
      }
    }
  }

  /**
   * The runner of the machine RPA Control made ready answered run.begin busy, before any step was sent. Resolves true
   * after CONTROL_BUSY_RETRY_MS, to send run.begin again on this connection, or false (at once) when that would end past
   * CONTROL_BUSY_WAIT_MS from the first busy answer on it: then busy() closes it.
   */
  async busyAgain(): Promise<boolean> {
    const clock = this.#clock;
    this.#busySince ??= clock.now();
    if (clock.now() + CONTROL_BUSY_RETRY_MS > this.#busySince + CONTROL_BUSY_WAIT_MS) return false;
    await clock.sleep(CONTROL_BUSY_RETRY_MS);
    return true;
  }

  /**
   * The runner refused run.begin as busy before any step was sent, also after busyAgain(): closes the connection with
   * 4423 runner_busy, so RPA Control does not offer that machine again until its next heartbeat. The next open() backs
   * off and connects again.
   */
  async busy(client: RunnerClient): Promise<void> {
    const code = 'runner_busy';
    await client.close(CONTROL_ERRORS[code].close, code);
    this.#ready = undefined;
    const action = controlReconnectAction({ side: 'worker', code, ready: true });
    this.#retryAfter(new ControlConnectError(`The runner of every machine RPA Control offered was busy with another run (${code}).`, action === 'retry' ? 'retry' : 'stop', { code }));
  }

  /**
   * The wait before the next attempt. A replica that does not lead (not_leader) is no overload, and a new connection may
   * reach the one that leads: the first NOT_LEADER_QUICK_TRIES of a row are tried again after notLeaderRetryMs and its
   * random part, without waiting for Retry-After; later ones of the row by the leader backoff (at most 5 s, Retry-After
   * its floor), so a balancer that keeps sending to that replica gets no stream of attempts. Any other refusal ends the
   * row and backs off by the reconnect rule; not_leader answers do not count in its attempts.
   */
  #retryAfter(e: ControlConnectError): void {
    this.#last = e;
    const retryAfter = e.detail.retryAfterSeconds !== undefined ? { retryAfterSeconds: e.detail.retryAfterSeconds } : {};
    const random = this.#clock.random();
    if (e.detail.code === 'not_leader') {
      const row = this.#notLeaderRow++;
      this.#delayMs = row < NOT_LEADER_QUICK_TRIES ? controlNotLeaderRetryMs(random)
        : resumeBackoffMs({ attempt: row - NOT_LEADER_QUICK_TRIES, random, ...retryAfter });
      return;
    }
    this.#notLeaderRow = 0;
    this.#delayMs = controlReconnectDelayMs({ action: 'retry', attempt: this.#attempt++, random, ...retryAfter });
  }

  #gaveUp(): ControlConnectError {
    const last = this.#last;
    const tries = `${this.attempts} attempt${this.attempts === 1 ? '' : 's'}`;
    if (!last) return new ControlConnectError(`RPA Control at ${this.#address.shown} was not tried: the run's time was up.`, 'stop');
    return new ControlConnectError(`${last.message} Gave up after ${tries}: the run's time was up.`, 'stop', { ...last.detail });
  }

  /** The wait for a free machine is over after a refusal: the last refusal, with the attempts made. */
  #waitedOut(): ControlConnectError {
    const last = this.#last!;
    const tries = `${this.attempts} attempt${this.attempts === 1 ? '' : 's'}`;
    return new ControlConnectError(`${last.message} Gave up after ${tries}: the wait for a free machine (${Math.round(this.#waitMs / 1000)} s) was over.`, 'stop', { ...last.detail });
  }

  /** Text RPA Control sent, for a message: cleaned, the client key masked (a service may echo the request), and cut. */
  #shown(text: string): string {
    return peerText(this.#masker.mask(peerText(text, MAX_REFUSAL_BODY)), MAX_SHOWN_TEXT);
  }

  #fail(input: Parameters<typeof refusal>[3]): ControlConnectError {
    // An error code that holds the client key is not RPA Control's: it is dropped, and the status or close code decides.
    const { code, ...rest } = input;
    const usable = code !== undefined && !this.#masker.containsSecret(code) ? { code } : {};
    return refusal(this.#address.shown, this.target, Math.round(this.#waitMs / 1000), { ...rest, ...usable });
  }

  /**
   * One attempt: TLS, the upgrade, and the wait for `ready` (until readyBy at most). `resume`: the channel the request
   * resumes, which its `ready` must name as resumable.
   */
  async #once({ path, headers }: { path: string; headers: Record<string, string> }, deadline: number, readyBy: number, signal: AbortSignal | undefined, resume?: string): Promise<Opened> {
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
    return this.#waitForReady(socket, answer.rest, readyBy, signal, resume);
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
      // The run's messages are small: each one goes out at once.
      socket.setNoDelay(true);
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
        // A certificate error can name what the certificate holds: the service's text, so cleaned like it.
        const why = this.#shown(e.message.split('\n')[0]);
        if (typeof e.code === 'string' && CERTIFICATE_ERROR.test(e.code)) {
          done(new ControlConnectError(`The certificate of RPA Control at ${a.shown} is not trusted (${why}): check the RPA Control credential's URL and CA certificate.`, 'stop', { config: true }));
        } else if (typeof e.code === 'string' && NOT_TLS.has(e.code)) {
          done(new ControlConnectError(controlAddressWithoutTls(a.shown, e.code), 'stop', { config: true }));
        } else if (typeof e.code === 'string' && NAME_NOT_RESOLVED.has(e.code)) {
          // Retried within the wait (a name server can come back), and the last message says what failed.
          done(new ControlConnectError(`Could not connect to RPA Control at ${a.shown}: the name ${peerText(a.host, MAX_SHOWN_TEXT)} did not resolve (${e.code}).`, 'retry'));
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
      if (signal?.aborted) onAbort();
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
        if (body === undefined) return;
        // A refusal that breaks off before its body ends is no answer.
        if (body === null) done(unreachable('the refusal ended before its body did'));
        else done(undefined, { upgraded: false, ...answer!, body });
      };
      const onData = (chunk: Buffer) => {
        if (answer) {
          answer.body = Buffer.concat([answer.body, chunk]);
          if (answer.body.length > MAX_REFUSAL_BODY + 1024) { done(undefined, { upgraded: false, ...answer, body: Buffer.alloc(0) }); return; }
          finishRefusal(false);
          return;
        }
        head = Buffer.concat([head, chunk]);
        // The end of the head is looked for within the bound only, however the answer arrives in chunks.
        const end = head.subarray(0, MAX_ANSWER_HEAD).indexOf('\r\n\r\n');
        if (end < 0) {
          if (head.length >= MAX_ANSWER_HEAD) done(unreachable('the answer is not HTTP'));
          return;
        }
        const lines = head.subarray(0, end).toString('latin1').split('\r\n');
        const version = /^HTTP\/(1\.[01]) (\d{3})(?: |$)/.exec(lines[0] ?? '');
        const status = Number(version?.[2] ?? 0);
        const all = new Map<string, string[]>();
        const retryAfter: string[] = [];
        for (const l of lines.slice(1)) {
          const i = l.indexOf(':');
          if (i > 0) {
            const name = l.slice(0, i).trim().toLowerCase();
            all.set(name, [...(all.get(name) ?? []), l.slice(i + 1).trim()]);
            if (name === 'retry-after') retryAfter.push(l.slice(i + 1));
          }
        }
        if (status === 0) { done(unreachable('the answer is not HTTP')); return; }
        if (status === 101) {
          if (version?.[1] !== '1.1' || !validUpgrade(all, acceptKey(key))) {
            done(new ControlConnectError(`RPA Control at ${a.shown}, or a proxy in front of it, answered with a WebSocket upgrade that is not valid.`, 'stop'));
            return;
          }
          done(undefined, { upgraded: true, rest: head.subarray(end + 4) });
          return;
        }
        // A refusal: of a header sent twice, the last counts (only the status, a code and how the body is framed are read
        // from them), except Retry-After, where two or more count as none (retryAfter keeps them all).
        const map = new Map([...all].map(([name, values]) => [name, values[values.length - 1]] as const));
        answer = { status, headers: map, retryAfter, body: head.subarray(end + 4) };
        finishRefusal(false);
      };
      const onEnd = () => {
        if (answer) { finishRefusal(true); return; }
        done(unreachable('the connection closed during the upgrade'));
      };
      const onError = (e: Error) => done(unreachable(peerText(e.message.split('\n')[0], MAX_SHOWN_TEXT)));
      const onAbort = () => done(new Error('aborted'));
      const ms = Math.max(1, Math.min(CONTROL_HANDSHAKE_TIMEOUT_MS, deadline - clock.now()));
      cancels.push(clock.setTimer(() => {
        // A refusal whose body is still coming when the time is up is no answer either.
        if (answer) done(unreachable(`the refusal's body did not arrive within ${Math.ceil(ms / 1000)} s`));
        else done(unreachable(`no answer to the upgrade within ${Math.ceil(ms / 1000)} s`));
      }, ms));
      socket.on('data', onData);
      socket.once('end', onEnd);
      socket.once('close', onEnd);
      socket.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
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
      said = this.#shown(body.message);
    } catch {
      // Not RPA Control's error body (a proxy's page): the status decides.
    }
    // Whole seconds of any length, read as at most its ceiling; any other form (an HTTP date, a fraction), and two or
    // more Retry-After headers, count as none.
    const retryAfterSeconds = controlRetryAfterSeconds(answer.retryAfter) ?? undefined;
    return this.#fail({ status: answer.status, ...(code !== undefined ? { code } : {}), ...(said ? { said } : {}), ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) });
  }

  /**
   * After the 101: answers pings, ignores pongs and messages of a type it does not know, and resolves at `ready` with
   * the bytes after it and the channel it offers. Closes with invalid_message on a message that does not parse (its
   * channelFeatures and channelSecret included; for a resume, a ready that does not name that channel as resumable); a
   * close from RPA Control, a silence of silenceTimeoutMs or a broken connection rejects with what the reconnect table
   * says.
   */
  #waitForReady(socket: TLSSocket, first: Buffer, readyBy: number, signal: AbortSignal | undefined, resume: string | undefined): Promise<Opened> {
    const clock = this.#clock;
    const a = this.#address;
    // Before ready only control messages: 1 MiB. After it the runner's messages, read by RunnerClient with its own limit.
    const reader = new FrameReader(false, CONTROL_WORKER_LIMITS.maxControlMessageBytes);
    const pings = new PingAnswers(socket, true);
    return new Promise((resolve, reject) => {
      let settled = false;
      const cancels: (() => void)[] = [];
      const send = (opcode: number, payload: Buffer) => { if (!socket.destroyed && socket.writable) socket.write(encodeFrame(opcode, payload, true)); };
      const finish = (err: Error | undefined, ready?: { ready: ControlWorkerMessage; offer: ChannelOffer }) => {
        if (settled) return;
        settled = true;
        for (const c of cancels) c();
        signal?.removeEventListener('abort', onAbort);
        socket.off('data', onData);
        socket.off('close', onClose);
        socket.off('error', onError);
        if (err) { socket.destroy(); reject(err); return; }
        socket.pause();
        resolve({ socket, rest: reader.drain(), ...ready! });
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
        silence = clock.setTimer(() => closeWith(WS_CLOSE.goingAway, '', new ControlConnectError(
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
          if (f.opcode === OPCODE.ping) {
            if (pings.answer(f.payload)) continue;
            // Pings faster than they are answered, or a service that reads nothing: this connection ends, and the next
            // attempt goes by the reconnect rule for a broken connection.
            finish(new ControlConnectError(`RPA Control at ${a.shown} sent pings faster than it read the answers before a machine was ready.`, 'retry'));
            return;
          }
          if (f.opcode === OPCODE.pong) continue;
          if (f.opcode === OPCODE.close) { onCloseFrame(f.payload); return; }
          if (f.opcode !== OPCODE.text) { invalid('a binary message'); return; }
          const text = utf8(f.payload);
          if (text === undefined) { invalid('a text that is not UTF-8'); return; }
          let message: ControlWorkerMessage;
          let offer: ChannelOffer;
          try {
            message = parseControlWorkerMessage(text);
            offer = parseChannelOffer(JSON.parse(text) as Record<string, unknown>, resume !== undefined ? { resume: true } : {});
          } catch (e) {
            // A message of a type this version does not know is dropped; no connection closes over it.
            if (e instanceof ControlProtocolError && e.code === 'unknown_type') continue;
            invalid('a message that is not valid');
            return;
          }
          if (resume !== undefined && message.channel !== resume) { invalid('a ready for another channel'); return; }
          finish(undefined, { ready: message, offer });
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
      const onAbort = () => closeWith(WS_CLOSE.goingAway, '', new Error('aborted'));
      cancels.push(clock.setTimer(() => closeWith(WS_CLOSE.goingAway, '', new ControlConnectError(
        `No machine was ready in RPA Control at ${a.shown} within the wait for a free machine (${Math.round(this.#waitMs / 1000)} s) and the run's time.`, 'stop',
      )), Math.max(1, readyBy - clock.now())));
      socket.on('data', onData);
      socket.once('close', onClose);
      socket.on('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      heard();
      if (first.length) onData(first);
      if (!settled) socket.resume();
    });
  }
}

/** A connection after `ready`: the socket, the bytes already read after `ready`, the message and the channel it offers. */
interface Opened { socket: TLSSocket; rest: Buffer; ready: ControlWorkerMessage; offer: ChannelOffer }

/**
 * A resume attempt's refusal: not_leader, rate_limited and internal_error (by RPA Control's code, or the close code the
 * table knows for it) retry, and so do a standard close code and no answer at all; any other refusal stops. A status
 * without a protocol error body (a load balancer's page while a replica fails over) goes by the status alone: 5xx and
 * 429 retry, any other stops. Without an answer, the engine's own verdict stands (a certificate the credential does not
 * trust stops).
 */
function resumeAction(e: ControlConnectError): 'retry' | 'stop' {
  const { code, status, closeCode } = e.detail;
  if (code !== undefined) return RESUME_RETRY_CODES.includes(code) ? 'retry' : 'stop';
  if (status !== undefined) return status >= 500 || status === 429 ? 'retry' : 'stop';
  if (closeCode !== undefined) return closeCode < 4000 ? 'retry' : 'stop';
  return e.action;
}

/** The bytes a masked client frame of `n` payload bytes takes on a socket. */
const wsBytes = (n: number): number => n + (n < 126 ? 2 : n < 65_536 ? 4 : 10) + 4;

/** The head of an unmasked WebSocket frame (FIN set) of `n` payload bytes: what a server sends RunnerClient. */
function serverHead(opcode: number, n: number): Buffer {
  const head = Buffer.alloc(n < 126 ? 2 : n < 65_536 ? 4 : 10);
  head[0] = 0x80 | opcode;
  if (n < 126) head[1] = n;
  else if (n < 65_536) { head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return head;
}

/** A data frame this end sent and keeps until the machine acknowledges it. */
interface Kept { seq: number; frame: Buffer; charge: ResumeCharge; sentAt: number }
/** One connection of a resumable channel. `pending`: writes its socket has not sent yet. */
interface Link {
  socket: TLSSocket; reader: FrameReader; pings: PingAnswers; pending: Set<{ charge: ResumeCharge; bytes: number }>; queuedBytes: number;
  closed: boolean; awaitingResumed: boolean; cancelTimer: () => void;
}

/**
 * A resumable data channel as RunnerClient's socket (rpa-control/1, Resumable data channel). On the RunnerClient side it
 * reads and writes WebSocket frames as a runner does; on the wire each message is one binary frame with its seq and
 * ack. It keeps what it sent until acknowledged (ResumableWindow, at most 80 MiB) and acknowledges what it receives
 * (1 MiB, else within 1 s; a duplicate at once). Before it writes a data frame it asks the process budget: a frame that
 * does not fit makes this channel give resume up (noresume) if it still keeps frames, else waits until its socket has
 * sent enough, unless nothing is queued on that socket.
 *
 * A connection that closes or breaks without `end` or `refuse` is a drop: RunnerClient sees nothing, its writes are
 * numbered and kept, and the channel connects again with resume=<channel> (reconnect) and sends `resume` with what it
 * last received and the secret, then sends again what the machine lacks. The window: the run's lease (60 s until the
 * machine acknowledged run.begin) from the later of the last frame the machine acknowledged (as sent) and the last frame
 * received. When it passes, or a resume is refused, or the channel gave resume up, the socket ends as a broken
 * connection would, so the run ends as it does today: outcome unknown.
 */
class ResumableSocket extends Duplex {
  readonly #window = new ResumableWindow();
  /** What the window keeps, in seq order, with the bytes to send it again. */
  readonly #kept: Kept[] = [];
  readonly #clock: ControlClock;
  readonly #budget: ResumeBudget;
  readonly #reconnect: (until: () => number, signal: AbortSignal) => Promise<{ socket: TLSSocket; rest: Buffer }>;
  readonly #abort = new AbortController();
  /** RunnerClient's frames (masked, as a client sends them). */
  readonly #out = new FrameReader(true, RESUME_LIMITS.maxFrameBytes - RESUME_FRAME_BYTES.data);
  /** Held for the channel's life only; written only into a resume frame. */
  #secret: string | undefined;
  #link: Link | undefined;
  /** Nothing resumes the channel any more: it ended either way, or this end closed it. */
  #ended = false;
  #resuming = false;
  #ackTimer: (() => void) | undefined;
  readonly #readyAt: number;
  #ackedSentAt = 0;
  #receivedAt = 0;
  #leaseMs: number = RESUME_LIMITS.defaultResumeWindowMs;
  #pendingLease: { ms: number; seq: number } | undefined;

  constructor(o: {
    socket: TLSSocket; rest: Buffer; secret: string; clock: ControlClock; budget: ResumeBudget;
    reconnect: (until: () => number, signal: AbortSignal) => Promise<{ socket: TLSSocket; rest: Buffer }>;
  }) {
    super();
    this.#secret = o.secret;
    this.#clock = o.clock;
    this.#budget = o.budget;
    this.#reconnect = o.reconnect;
    this.#readyAt = o.clock.now();
    this.#attach(o.socket, false);
    this.#read(this.#link!, o.rest);
    o.socket.resume();
  }

  /** The lease run.begin names: the window once the machine acknowledged it. */
  lease(ms: number): void {
    this.#pendingLease = { ms: Math.min(Math.max(0, ms), RESUME_LIMITS.maxResumeWindowMs), seq: this.#window.state().lastSent + 1 };
  }

  /** The window ends: the lease from the later of open, the last acknowledged frame's sending and the last receipt. */
  #windowEnd(): number {
    return Math.max(this.#readyAt, this.#ackedSentAt, this.#receivedAt) + this.#leaseMs;
  }

  // ---- RunnerClient's side

  override _read(): void {
    const link = this.#link;
    if (link && !link.closed && link.socket.isPaused()) link.socket.resume();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.#written(chunk).then(() => callback(), () => callback());
  }

  async #written(chunk: Buffer): Promise<void> {
    let frames;
    try {
      frames = this.#out.push(chunk);
    } catch {
      // RunnerClient writes whole frames by the rules: a broken one is a bug, and the channel ends.
      this.#fail();
      return;
    }
    for (const f of frames) {
      if (this.#ended) return;
      if (f.opcode === OPCODE.text || f.opcode === OPCODE.binary) await this.#send(f.payload, f.opcode === OPCODE.text);
      else if (f.opcode === OPCODE.close) { this.#close(f.payload); return; }
      // Pings and pongs stay on the connection: RPA Control's pings are answered there, RunnerClient gets none.
    }
  }

  /** One message of RunnerClient as a data frame: through the budget, numbered, kept, and written when connected. */
  async #send(payload: Buffer, text: boolean): Promise<void> {
    const body = text ? payload.toString('utf8') : payload;
    const frameBytes = RESUME_FRAME_BYTES.data + (text ? Buffer.byteLength(body as string) : payload.length);
    const bytes = wsBytes(frameBytes);
    for (;;) {
      if (this.#ended) return;
      // 1. It fits. 2. It does not, and the channel still keeps frames for resume: it gives resume up, and checks again.
      // 3. It still does not: it waits until the sockets have sent enough, unless nothing is queued on its own socket.
      if (this.#budget.fits(bytes)) break;
      if (this.#window.state().resumable) { this.#giveUp(); continue; }
      if ((this.#link?.queuedBytes ?? 0) === 0) break;
      await this.#budget.changed(this.#abort.signal);
    }
    let sent: { seq: number; ack: number; noresume?: true };
    try {
      sent = this.#window.send(frameBytes);
    } catch {
      this.#fail();
      return;
    }
    this.#syncKept();
    // Over the 80 MiB cap while not connected: what was kept is gone, so the channel ends.
    if (this.#window.state().phase === 'ended') { this.#fail(); return; }
    // Over the cap while connected: noresume goes before the frame.
    if (sent.noresume) this.#control(encodeResumableFrame({ kind: 'noresume' }));
    const frame = encodeResumableFrame({ kind: 'data', seq: sent.seq, ack: sent.ack, payload: body });
    const charge = this.#budget.charge(bytes);
    if (this.#window.state().retainedFrames === this.#kept.length + 1) {
      this.#kept.push({ seq: sent.seq, frame, charge, sentAt: this.#clock.now() });
      charge.keep(true);
    }
    // A data frame carries the ack.
    this.#cancelAck();
    const link = this.#open();
    if (link) this.#put(link, encodeFrame(OPCODE.binary, frame, true), charge);
  }

  /** RunnerClient closes: the run is over (or the runner was busy). `end`, then its close frame, then the socket. */
  #close(payload: Buffer): void {
    const link = this.#open();
    this.#ended = true;
    if (link) {
      this.#control(encodeResumableFrame({ kind: 'end' }));
      this.#closeLink(link, payload.length >= 2 ? payload : closePayload(1000));
    }
    this.#forget();
    process.nextTick(() => this.destroy());
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (!this.#ended) {
      // RunnerClient ended the connection at once (cancelled, out of time): the channel ends, so the machine does not
      // wait for a resume.
      this.#ended = true;
      const link = this.#open();
      if (link) {
        this.#control(encodeResumableFrame({ kind: 'end' }));
        this.#closeLink(link, closePayload(1000));
      }
    }
    this.#forget();
    const link = this.#link;
    if (link && !link.closed) this.#closeLink(link);
    callback(error);
  }

  /** Nothing is kept or remembered any more: the window, the budget's charges, the timers, the secret. */
  #forget(): void {
    this.#ended = true;
    this.#abort.abort();
    this.#window.end();
    this.#syncKept();
    this.#cancelAck();
    this.#secret = undefined;
  }

  /**
   * The channel ended without this end ending it: RunnerClient sees a broken connection (outcome unknown). A connection
   * still open closes with 1000, which RPA Control reads as the channel's end.
   */
  #fail(): void {
    this.#forget();
    const link = this.#link;
    if (link && !link.closed) this.#closeLink(link, closePayload(1000));
    this.destroy();
  }

  // ---- the connection

  #attach(socket: TLSSocket, awaitingResumed: boolean): Link {
    const link: Link = {
      socket, reader: new FrameReader(false, RESUME_LIMITS.maxFrameBytes), pings: new PingAnswers(socket, true), pending: new Set(), queuedBytes: 0,
      closed: false, awaitingResumed, cancelTimer: () => undefined,
    };
    this.#link = link;
    socket.on('data', (chunk: Buffer) => this.#read(link, chunk));
    socket.on('error', () => undefined);
    socket.once('close', () => this.#dropped(link));
    return link;
  }

  /** The connection this end may send data frames on now: connected, resumed, and the window open. */
  #open(): Link | undefined {
    const link = this.#link;
    return link && !link.closed && !link.awaitingResumed && this.#window.state().phase === 'open' ? link : undefined;
  }

  /** Writes to a connection, counted in the budget as queued until the socket has sent it. */
  #put(link: Link, bytes: Buffer, charge: ResumeCharge): void {
    const entry = { charge, bytes: bytes.length };
    link.pending.add(entry);
    link.queuedBytes += entry.bytes;
    charge.queue(1);
    link.socket.write(bytes, () => this.#sent(link, entry));
  }

  #sent(link: Link, entry: { charge: ResumeCharge; bytes: number }): void {
    if (!link.pending.delete(entry)) return;
    link.queuedBytes -= entry.bytes;
    entry.charge.queue(-1);
  }

  /** A frame other than data (ack, noresume, end, resume, refuse) on the current connection. */
  #control(frame: Buffer): void {
    const link = this.#link;
    if (!link || link.closed || link.socket.destroyed) return;
    this.#put(link, encodeFrame(OPCODE.binary, frame, true), this.#budget.charge(wsBytes(frame.length)));
  }

  /** This end closes a connection: a close frame when given, then the end; the socket goes after a second at most. */
  #closeLink(link: Link, closeFrame?: Buffer): void {
    const socket = link.socket;
    if (socket.destroyed || socket.writableEnded) return;
    if (closeFrame) socket.write(encodeFrame(OPCODE.close, closeFrame, true));
    socket.end();
    setTimeout(() => socket.destroy(), CLOSE_WAIT_MS).unref();
  }

  /** A connection closed or broke. Without end or refuse first, it is a drop: the channel resumes, or ends. */
  #dropped(link: Link): void {
    if (link.closed) return;
    link.closed = true;
    link.cancelTimer();
    for (const entry of link.pending) entry.charge.queue(-1);
    link.pending.clear();
    link.queuedBytes = 0;
    if (this.#link !== link) return;
    this.#cancelAck();
    if (this.#ended) return;
    const { resume } = this.#window.drop();
    this.#syncKept();
    if (!resume) { this.#fail(); return; }
    void this.#resume();
  }

  /** Connects again within the window and sends `resume`; the machine's `resumed` comes to #read. */
  async #resume(): Promise<void> {
    if (this.#resuming) return;
    this.#resuming = true;
    try {
      let next: { socket: TLSSocket; rest: Buffer };
      try {
        next = await this.#reconnect(() => this.#windowEnd(), this.#abort.signal);
      } catch {
        // The window passed, or a refusal that stops (channel_unknown, another code), or this end closed meanwhile.
        if (!this.#ended) this.#fail();
        return;
      }
      if (this.#ended) { next.socket.destroy(); return; }
      const { lastReceived } = this.#window.reconnect();
      const link = this.#attach(next.socket, true);
      this.#control(encodeResumableFrame({ kind: 'resume', lastReceived, secret: this.#secret! }));
      // Nothing but `resumed` (or `refuse`) is waited for, and not past the window: then it is a drop again.
      link.cancelTimer = this.#clock.setTimer(() => link.socket.destroy(), Math.max(1, this.#windowEnd() - this.#clock.now()));
      this.#read(link, next.rest);
      next.socket.resume();
    } finally {
      this.#resuming = false;
    }
  }

  // ---- what arrives

  #read(link: Link, chunk: Buffer): void {
    if (link.closed || chunk.length === 0) return;
    let messages;
    try {
      messages = link.reader.push(chunk);
    } catch (e) {
      this.#refuse(e instanceof WsProtocolError && e.closeCode === WS_CLOSE.tooBig ? 'too_large' : 'invalid_message');
      return;
    }
    for (const m of messages) {
      if (link.closed || this.#ended) return;
      if (m.opcode === OPCODE.ping) {
        // A peer that floods pings or reads nothing: the connection ends, which is a drop.
        if (!link.pings.answer(m.payload)) link.socket.destroy();
        continue;
      }
      if (m.opcode === OPCODE.pong) continue;
      if (m.opcode === OPCODE.close) {
        // RPA Control's close (it never forwards the machine's): a drop. Answered with its code, then the end.
        const code = m.payload.length >= 2 ? m.payload.readUInt16BE(0) : undefined;
        this.#closeLink(link, code !== undefined && isValidCloseCode(code) ? m.payload.subarray(0, 2) : m.payload.length === 0 ? Buffer.alloc(0) : closePayload(WS_CLOSE.protocolError));
        // Resumed at once: the drop is not held up by a peer that keeps the TCP connection open.
        link.socket.destroy();
        return;
      }
      if (m.opcode !== OPCODE.binary) { this.#refuse('invalid_message'); return; }
      this.#frame(link, m.payload);
    }
  }

  /** One frame from the machine. */
  #frame(link: Link, message: Buffer): void {
    const kind = message[0];
    try {
      if (kind === RESUME_FRAME_KINDS.data) {
        if (link.awaitingResumed) throw new ResumableChannelError('invalid_message', 'kind');
        // The head through the codec (kind, size, flags, seq); the message itself stays a view, decoded by RunnerClient.
        const head = decodeResumableFrame(message.subarray(0, RESUME_FRAME_BYTES.data)) as { seq: number; ack: number };
        const payload = message.subarray(RESUME_FRAME_BYTES.data);
        const text = (message[1]! & RESUME_DATA_FLAGS.text) !== 0;
        if (text && !isUtf8(payload)) throw new ResumableChannelError('invalid_message', 'payload');
        this.#acknowledged(head.ack);
        const got = this.#window.receive(head.seq, head.ack, message.length);
        this.#syncKept();
        this.#receivedAt = this.#clock.now();
        if (got === 'deliver') this.#deliver(text, payload);
        this.#ackIfDue();
        return;
      }
      const frame = decodeResumableFrame(message);
      if (link.awaitingResumed) {
        if (frame.kind === 'refuse') { this.#fail(); return; }
        if (frame.kind !== 'resumed') throw new ResumableChannelError('invalid_message', 'kind');
        this.#resumed(link, frame.lastReceived);
        return;
      }
      switch (frame.kind) {
        case 'ack':
          this.#acknowledged(frame.ack);
          this.#window.ack(frame.ack);
          this.#syncKept();
          return;
        case 'noresume':
          this.#window.peerGaveUp();
          this.#syncKept();
          return;
        case 'end':
        case 'refuse':
          // The machine ended the channel, or refused: nothing resumes it. To RunnerClient, the connection ended.
          this.#fail();
          return;
        default:
          throw new ResumableChannelError('invalid_message', 'kind');
      }
    } catch (e) {
      this.#refuse(e instanceof ResumableChannelError && e.code === 'too_large' ? 'too_large' : 'invalid_message');
    }
  }

  /** The machine's `resumed`: what it last received; everything after that is sent again, in order. */
  #resumed(link: Link, lastReceived: number): void {
    link.cancelTimer();
    this.#acknowledged(lastReceived);
    this.#window.resumed(lastReceived);
    link.awaitingResumed = false;
    this.#syncKept();
    const now = this.#clock.now();
    for (const k of this.#kept) {
      k.sentAt = now;
      this.#put(link, encodeFrame(OPCODE.binary, k.frame, true), k.charge);
    }
  }

  /** Hands a message to RunnerClient as a runner's frame; a full RunnerClient pauses the connection. */
  #deliver(text: boolean, payload: Buffer): void {
    let more = this.push(serverHead(text ? OPCODE.text : OPCODE.binary, payload.length));
    if (payload.length > 0) more = this.push(payload);
    if (!more) this.#link?.socket.pause();
  }

  /** The machine acknowledged up to `ack`: the window counts from when the latest of those frames was sent. */
  #acknowledged(ack: number): void {
    for (const k of this.#kept) {
      if (k.seq > ack) break;
      this.#ackedSentAt = Math.max(this.#ackedSentAt, k.sentAt);
    }
    const lease = this.#pendingLease;
    if (lease && ack >= lease.seq) {
      this.#leaseMs = lease.ms;
      this.#pendingLease = undefined;
    }
  }

  /** The window released what the machine acknowledged (or everything): so do the charges. */
  #syncKept(): void {
    const retained = this.#window.state().retainedFrames;
    while (this.#kept.length > retained) this.#kept.shift()!.charge.keep(false);
  }

  #ackIfDue(): void {
    const due = this.#window.ackDue();
    if (due === 'now') { this.#sendAck(); return; }
    if (due === 'soon' && !this.#ackTimer) this.#ackTimer = this.#clock.setTimer(() => { this.#ackTimer = undefined; this.#sendAck(); }, RESUME_LIMITS.ackDelayMs);
  }

  #sendAck(): void {
    this.#cancelAck();
    if (!this.#open() || this.#window.ackDue() === 'none') return;
    this.#control(encodeResumableFrame({ kind: 'ack', ack: this.#window.takeAck() }));
  }

  #cancelAck(): void {
    this.#ackTimer?.();
    this.#ackTimer = undefined;
  }

  /** This end gives resume up (over the budget): noresume, and nothing is kept from now on. */
  #giveUp(): void {
    const { noresume } = this.#window.giveUp();
    this.#syncKept();
    if (this.#window.state().phase === 'ended') { this.#fail(); return; }
    if (noresume) this.#control(encodeResumableFrame({ kind: 'noresume' }));
  }

  /** The machine broke the frame rules: `refuse` with the code, the close with its close code, and the channel ends. */
  #refuse(code: 'invalid_message' | 'too_large'): void {
    const link = this.#link;
    if (link && !link.closed) {
      this.#control(encodeResumableFrame({ kind: 'refuse', code }));
      this.#closeLink(link, closePayload(CONTROL_ERRORS[code].close!, code));
    }
    this.#fail();
  }
}

/** After a close frame, how long this end waits for the peer to end the TCP connection (closeHandshakeTimeoutMs). */
const CLOSE_WAIT_MS = 1_000;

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
 * `complete`: the connection ended, so what arrived is all there is; null when that is less than the body announced (a
 * refusal that broke off). Over MAX_REFUSAL_BODY, or framed in a way it cannot read: an empty body (the status decides).
 */
function readBody(answer: Answer, complete: boolean): Buffer | null | undefined {
  const length = answer.headers.get('content-length');
  if (answer.headers.get('transfer-encoding')?.toLowerCase() === 'chunked') {
    const out: Buffer[] = [];
    let at = 0;
    const b = answer.body;
    for (;;) {
      const eol = b.indexOf('\r\n', at);
      if (eol < 0) return complete ? null : undefined;
      const size = Number.parseInt(b.subarray(at, eol).toString('latin1').split(';')[0], 16);
      if (!Number.isInteger(size) || size < 0) return Buffer.alloc(0);
      if (size === 0) return Buffer.concat(out);
      if (b.length < eol + 2 + size + 2) return complete ? null : undefined;
      out.push(b.subarray(eol + 2, eol + 2 + size));
      if (out.reduce((n, p) => n + p.length, 0) > MAX_REFUSAL_BODY) return Buffer.alloc(0);
      at = eol + 2 + size + 2;
    }
  }
  if (length !== undefined && /^[0-9]{1,10}$/.test(length)) {
    const n = Number(length);
    if (n > MAX_REFUSAL_BODY) return Buffer.alloc(0);
    if (answer.body.length >= n) return answer.body.subarray(0, n);
    return complete ? null : undefined;
  }
  return complete ? answer.body.subarray(0, MAX_REFUSAL_BODY) : undefined;
}
