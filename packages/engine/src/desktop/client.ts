// The desktop runner client: JSON-RPC 2.0 over a WebSocket over TLS, with the runner's self-signed certificate pinned
// by its SHA-256 fingerprint. The order is the guarantee: TLS handshake, fingerprint check, and only then the upgrade
// request that carries the token. A wrong certificate ends the connection before a single application byte is sent.

import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import {
  RUNNER_DISCONNECTED, RUNNER_FINGERPRINT_INVALID, RUNNER_URL_HAS_CREDENTIALS, RUNNER_URL_NOT_SECURE, runnerFingerprintMismatch, runnerTokenRefused,
  runnerNoTcpAnswer, runnerOtherProtocol, runnerTooOld, runnerUnreachable,
} from '../messages.js';
import { peerText } from './peer-text.js';
import {
  DEFAULT_RUNNER_PORT, FingerprintMismatchError, NoRunError, OLDEST_RUNNER_VERSION, PROTOCOL_VERSION, RUNNER_PATH, RunnerConnectError, RunnerDisconnectedError, runnerError,
  RunnerTokenRefusedError, runnerVersionTooOld, type HelloResult, type RunnerMethod, type RunnerMethods,
} from './protocol.js';
import { acceptKey, encodeFrame, FrameReader, isValidCloseCode, newKey, OPCODE, PingAnswers, WS_CLOSE, WsProtocolError } from './ws.js';

/** The RPA Desktop Runner credential: where the runner listens, its token, and its certificate's SHA-256 fingerprint. */
export interface RunnerEndpoint {
  /** wss://host:port (port 8765 when absent); the path defaults to /rpa/v1. */
  url: string;
  token: string;
  fingerprint: string;
}

/**
 * The whole connect: the TCP connection, the TLS handshake and the upgrade. n8n connects directly only to a runner that
 * runs in a signed-in session and answers the handshake at once; through RPA Control the machine signs its bot user in
 * after the connect (CONTROL_FIRST_HELLO_MS).
 */
export const RUNNER_CONNECT_TIMEOUT_MS = 60_000;
/**
 * The TCP connection alone, within the limit above. The runner takes it at once, so no answer in this time means nothing
 * on n8n's way reaches it.
 */
export const RUNNER_TCP_CONNECT_TIMEOUT_MS = 10_000;
/** How long a call waits beyond the timeout it gives the runner. */
const CALL_MARGIN_MS = 5_000;
/** Calls without a timeout of their own (hello, run.begin, run.end, app.launch, snapshot) wait this long. */
export const DEFAULT_CALL_MS = 30_000;
/** Largest message the client accepts: a 50 MiB file in base64, plus room. */
export const MAX_MESSAGE_BYTES = 72 * 1024 * 1024;
const MAX_RESPONSE_HEAD = 16 * 1024;

/** A fingerprint as the runner prints it: uppercase hex pairs joined by colons. Throws RUNNER_FINGERPRINT_INVALID. */
export function normalizeFingerprint(value: string): string {
  const hex = String(value ?? '').replace(/[\s:]/g, '').toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) throw new Error(RUNNER_FINGERPRINT_INVALID);
  return hex.match(/../g)!.join(':');
}

/** The SHA-256 fingerprint of a DER certificate, as the runner prints it. */
export function fingerprintOf(der: Buffer): string {
  return createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g)!.join(':');
}

export interface RunnerAddress { host: string; port: number; path: string; servername?: string; hostHeader: string; shown: string }

/** Checks and splits the runner URL: wss:// only, no userinfo, query or fragment. `shown` is safe for messages. */
export function runnerAddress(url: string): RunnerAddress {
  const raw = String(url ?? '').trim();
  if (!URL.canParse(raw)) throw new Error(RUNNER_URL_NOT_SECURE);
  const u = new URL(raw);
  if (u.protocol !== 'wss:') throw new Error(RUNNER_URL_NOT_SECURE);
  if (u.username || u.password || u.search || u.hash) throw new Error(RUNNER_URL_HAS_CREDENTIALS);
  const port = u.port ? Number(u.port) : DEFAULT_RUNNER_PORT;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const path = u.pathname && u.pathname !== '/' ? u.pathname : RUNNER_PATH;
  const hostHeader = `${u.hostname}:${port}`;
  return { host, port, path, ...(isIP(host) ? {} : { servername: host }), hostHeader, shown: `wss://${hostHeader}${path}` };
}

function checkToken(token: string): string {
  // The token goes into a header line: visible ASCII only, so it cannot add a header of its own.
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) throw new Error('The desktop runner token is empty or contains a line break, a space or a character that is not ASCII.');
  return token;
}

/** The connection was closed or reset before the TLS handshake finished: no byte of the protocol had been sent. */
class EndedBeforeSecureError extends RunnerConnectError {}
/** What is left of the connect time must be at least this for the one more try. */
const RETRY_MIN_MS = 1_000;
const SECOND_ATTEMPT_NOTE = 'The first attempt ended before the secure connection was set up, so a second attempt was made.';

/** A private IPv4 address (10/8, 172.16/12, 192.168/16) or a unique-local or link-local IPv6 address. */
function isPrivateAddress(host: string): boolean {
  if (isIP(host) === 4) return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  return isIP(host) === 6 && /^(f[cd]|fe[89ab])/i.test(host);
}

/**
 * Opens TLS and resolves once the handshake finished, before anything is written. The TCP connection gets
 * RUNNER_TCP_CONNECT_TIMEOUT_MS of the time, and the handshake the rest of timeoutMs.
 */
function openTls(addr: RunnerAddress, timeoutMs: number, signal?: AbortSignal): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    // The runner's certificate is self-signed: chain and name checks are replaced by the fingerprint pin below.
    const socket = tlsConnect({
      host: addr.host, port: addr.port, ...(addr.servername ? { servername: addr.servername } : {}), rejectUnauthorized: false, ALPNProtocols: ['http/1.1'],
      minVersion: 'TLSv1.2',
    });
    // The run's JSON-RPC messages are small: each one goes out at once.
    socket.setNoDelay(true);
    const done = (err?: Error) => {
      clearTimeout(timer);
      clearTimeout(tcpTimer);
      signal?.removeEventListener('abort', onAbort);
      socket.off('connect', onConnect);
      socket.off('secureConnect', onSecure);
      socket.off('error', onError);
      if (err) { socket.destroy(); reject(err); } else resolve(socket);
    };
    const onSecure = () => done();
    const onError = (e: Error) => {
      const why = runnerUnreachable(addr.shown, e.message.split('\n')[0].slice(0, 200));
      done((e as NodeJS.ErrnoException).code === 'ECONNRESET' ? new EndedBeforeSecureError(why) : new RunnerConnectError(why));
    };
    const onAbort = () => done(new RunnerConnectError(runnerUnreachable(addr.shown, 'cancelled')));
    // Set first, so that it fires first when both limits are the same.
    const tcpMs = Math.min(RUNNER_TCP_CONNECT_TIMEOUT_MS, timeoutMs);
    const tcpTimer = setTimeout(
      () => done(new RunnerConnectError(runnerNoTcpAnswer(addr.shown, Math.round(tcpMs / 1000), isPrivateAddress(addr.host) ? addr.host : undefined))),
      tcpMs,
    );
    const timer = setTimeout(() => done(new RunnerConnectError(runnerUnreachable(addr.shown, `no answer within ${Math.round(timeoutMs / 1000)} s`))), timeoutMs);
    const onConnect = () => clearTimeout(tcpTimer);
    socket.once('connect', onConnect);
    socket.once('secureConnect', onSecure);
    socket.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Sends the upgrade request and reads the answer. Resolves with any bytes that followed the response head. */
function upgrade(socket: TLSSocket, addr: RunnerAddress, token: string, timeoutMs: number): Promise<Buffer> {
  const key = newKey();
  return new Promise((resolve, reject) => {
    let head = Buffer.alloc(0);
    const done = (err?: Error, rest?: Buffer) => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      // Held until the client attaches its own listener, so no frame that follows the upgrade is lost.
      socket.pause();
      if (err) { socket.destroy(); reject(err); } else resolve(rest ?? Buffer.alloc(0));
    };
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > MAX_RESPONSE_HEAD) done(new RunnerConnectError(runnerUnreachable(addr.shown, 'the answer is not a WebSocket upgrade')));
        return;
      }
      const lines = head.subarray(0, end).toString('latin1').split('\r\n');
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? '')?.[1] ?? 0);
      const headers = new Map(lines.slice(1).map((l) => {
        const i = l.indexOf(':');
        return [l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()] as const;
      }));
      if (status === 401 || status === 403) { done(new RunnerTokenRefusedError(runnerTokenRefused(addr.shown))); return; }
      if (status !== 101) { done(new RunnerConnectError(runnerUnreachable(addr.shown, `HTTP ${status || 'answer not understood'}`))); return; }
      if (headers.get('upgrade')?.toLowerCase() !== 'websocket' || headers.get('sec-websocket-accept') !== acceptKey(key)) {
        done(new RunnerConnectError(runnerUnreachable(addr.shown, 'the answer is not a valid WebSocket upgrade')));
        return;
      }
      done(undefined, head.subarray(end + 4));
    };
    const onError = (e: Error) => done(new RunnerConnectError(runnerUnreachable(addr.shown, e.message.split('\n')[0].slice(0, 200))));
    const onClose = () => done(new RunnerConnectError(runnerUnreachable(addr.shown, 'the connection closed during the upgrade')));
    const timer = setTimeout(() => done(new RunnerConnectError(runnerUnreachable(addr.shown, `no upgrade within ${Math.round(timeoutMs / 1000)} s`))), timeoutMs);
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.write(
      `GET ${addr.path} HTTP/1.1\r\nHost: ${addr.hostHeader}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${token}\r\n\r\n`,
    );
  });
}

/**
 * Another way to a runner than the direct connection (RPA Control: control-client.ts). `open` resolves with a socket
 * on which the runner's JSON-RPC protocol starts, and any bytes already read from it; the socket is paused. The socket
 * is a stream of WebSocket frames: the TLS socket itself, or one that carries the frames over a resumable channel.
 */
export interface RunnerTransport {
  readonly kind: string;
  open(opts: { timeoutMs: number; signal?: AbortSignal }): Promise<{ socket: Duplex; rest: Buffer }>;
}
const isTransport = (t: RunnerEndpoint | RunnerTransport): t is RunnerTransport => typeof (t as RunnerTransport).open === 'function';

/**
 * Connects to the runner. Directly (a RunnerEndpoint): TLS, pin check, then the upgrade with the token; throws
 * RunnerConnectError (unreachable, not a WebSocket), FingerprintMismatchError (nothing sent) or RunnerTokenRefusedError
 * (401); a malformed URL, token or fingerprint throws a plain Error with a configuration message. Through a transport:
 * what its open throws.
 */
export async function connectRunner(endpoint: RunnerEndpoint | RunnerTransport, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunnerClient> {
  if (isTransport(endpoint)) {
    const { socket, rest } = await endpoint.open({ timeoutMs: opts.timeoutMs ?? RUNNER_CONNECT_TIMEOUT_MS, ...(opts.signal ? { signal: opts.signal } : {}) });
    return new RunnerClient(socket, rest);
  }
  const addr = runnerAddress(endpoint.url);
  const pinned = Buffer.from(normalizeFingerprint(endpoint.fingerprint).replace(/:/g, ''), 'hex');
  const token = checkToken(endpoint.token);
  const timeoutMs = opts.timeoutMs ?? RUNNER_CONNECT_TIMEOUT_MS;
  const started = Date.now();
  let socket: TLSSocket;
  try {
    socket = await openTls(addr, timeoutMs, opts.signal);
  } catch (first) {
    // Ended before the handshake finished, so nothing was sent: one more try with the time that is left. A refused
    // connection, a timeout, a cancel and every failure after the handshake are not retried.
    const left = timeoutMs - (Date.now() - started);
    if (!(first instanceof EndedBeforeSecureError) || opts.signal?.aborted || left < RETRY_MIN_MS) throw first;
    try {
      socket = await openTls(addr, left, opts.signal);
    } catch (second) {
      throw second instanceof RunnerConnectError ? new RunnerConnectError(`${second.message} ${SECOND_ATTEMPT_NOTE}`) : second;
    }
  }
  const raw = socket.getPeerCertificate(false)?.raw;
  const presented = raw ? createHash('sha256').update(raw).digest() : Buffer.alloc(0);
  if (presented.length !== pinned.length || !timingSafeEqual(presented, pinned)) {
    socket.destroy();
    const shown = raw ? fingerprintOf(raw) : 'none';
    throw new FingerprintMismatchError(runnerFingerprintMismatch(addr.shown, shown), shown);
  }
  const rest = await upgrade(socket, addr, token, timeoutMs);
  return new RunnerClient(socket, rest);
}

interface Pending { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

/**
 * A lease kept alive by heartbeats while a run is open. A heartbeat that times out (the runner busy with a long action)
 * is retried at the next beat; the lease stops only when the runner says the run is gone (`error`, a NoRunError) or the
 * connection ends.
 */
export interface Lease { stop(): void; readonly error: Error | undefined }

/** One connection to the runner. Requests are answered by id; every pending request fails when the connection ends. */
export class RunnerClient {
  private readonly reader = new FrameReader(false, MAX_MESSAGE_BYTES);
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private isClosed = false;
  /** This end chose to end the connection (close() or destroy()). */
  private closedHere = false;
  private peerClose: { code?: number } | undefined;
  private closeError: Error | undefined;
  private readonly closedPromise: Promise<void>;
  private readonly pings: PingAnswers;
  /** A call other than run.heartbeat and run.end got no answer in time. */
  private unansweredCall = false;

  constructor(private readonly socket: Duplex, rest: Buffer) {
    this.pings = new PingAnswers(socket, true);
    this.closedPromise = new Promise((resolve) => socket.once('close', () => { this.ended(); resolve(); }));
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (e: Error) => { this.closeError ??= e; });
    if (rest.length) this.onData(rest);
    socket.resume();
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /**
   * The connection ended and this end did not choose to end it: the peer closed it (`code`: its close code, absent when
   * it sent none, broke the frame rules or the connection broke without a close frame). Undefined while open, or when
   * this end closed it.
   */
  get endedByPeer(): { code?: number } | undefined {
    if (!this.isClosed || this.closedHere) return undefined;
    return this.peerClose ?? {};
  }

  /**
   * A call got no answer within its wait (run.heartbeat and run.end not counted): the runner may have done what it was
   * asked, or not.
   */
  get unanswered(): boolean {
    return this.unansweredCall;
  }

  /** Resolves when the connection has closed, however it ended. */
  whenClosed(): Promise<void> {
    return this.closedPromise;
  }

  private onData(chunk: Buffer): void {
    let frames;
    try {
      frames = this.reader.push(chunk);
    } catch (e) {
      // The peer broke the frame rules: the connection ends here, but not by this end's choice (endedByPeer says so).
      this.closeError = e as Error;
      this.send(OPCODE.close, closePayload(e instanceof WsProtocolError ? e.closeCode : WS_CLOSE.protocolError));
      this.socket.destroy();
      return;
    }
    for (const f of frames) {
      if (f.opcode === OPCODE.ping) {
        if (this.pings.answer(f.payload)) continue;
        // The peer sends pings and does not read the answers: the connection ends, not by this end's choice.
        this.closeError = new Error('the peer sent pings faster than it read the answers');
        this.socket.destroy();
        return;
      } else if (f.opcode === OPCODE.close) {
        const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : undefined;
        this.peerClose ??= code === undefined || !isValidCloseCode(code) ? {} : { code };
        // A one-byte payload or a close code no peer may send is answered with 1002; any other is echoed.
        const valid = f.payload.length === 0 || (code !== undefined && isValidCloseCode(code));
        this.send(OPCODE.close, valid ? f.payload.subarray(0, 2) : closePayload(WS_CLOSE.protocolError));
        this.socket.end();
        // The connection is over at the close frame: pending calls fail now, not when the peer gets round to ending TCP.
        this.ended();
        setTimeout(() => this.socket.destroy(), 2_000).unref();
        return;
      } else if (f.opcode === OPCODE.text) this.onMessage(f.payload.toString('utf8'));
      else if (f.opcode !== OPCODE.pong) { this.socket.destroy(); return; }
    }
  }

  private onMessage(text: string): void {
    let msg: { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg?.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(runnerError(msg.error.code, msg.error.message));
    else p.resolve(msg.result ?? {});
  }

  private ended(): void {
    this.isClosed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new RunnerDisconnectedError(RUNNER_DISCONNECTED));
    }
  }

  private send(opcode: number, payload: Buffer): void {
    if (!this.socket.destroyed && this.socket.writable) this.socket.write(encodeFrame(opcode, payload, true));
  }

  /**
   * Calls a method. `waitMs` bounds the wait (default DEFAULT_CALL_MS); a method that takes `timeoutMs` should be given
   * that plus a margin (callWithin). Rejects with the runner's typed error, or RunnerDisconnectedError when the
   * connection ended or no answer came in time.
   */
  call<M extends RunnerMethod>(method: M, params: RunnerMethods[M]['params'], waitMs = DEFAULT_CALL_MS): Promise<RunnerMethods[M]['result']> {
    if (this.isClosed) return Promise.reject(new RunnerDisconnectedError(RUNNER_DISCONNECTED));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (method !== 'run.heartbeat' && method !== 'run.end') this.unansweredCall = true;
        // No answer at all is a runner fault, not the runner's own `timeout` (an element that did not settle in time).
        reject(new RunnerDisconnectedError(`the desktop runner did not answer ${method} within ${Math.ceil(waitMs / 1000)} s`));
      }, waitMs);
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      this.send(OPCODE.text, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8'));
    });
  }

  /** A call whose params carry `timeoutMs` for the runner: the client waits that long plus a margin. */
  callWithin<M extends RunnerMethod>(method: M, params: RunnerMethods[M]['params'] & { timeoutMs: number }): Promise<RunnerMethods[M]['result']> {
    return this.call(method, params, params.timeoutMs + CALL_MARGIN_MS);
  }

  /** hello, waiting `waitMs` for the answer (default DEFAULT_CALL_MS). */
  hello(waitMs = DEFAULT_CALL_MS): Promise<HelloResult> {
    return this.call('hello', {}, waitMs);
  }

  /** Renews the run's lease every third of `leaseMs` until stopped or until a heartbeat fails. */
  startLease(runId: string, leaseMs: number): Lease {
    const every = Math.max(500, Math.floor(leaseMs / 3));
    let error: Error | undefined;
    let inFlight = false;
    const timer = setInterval(() => {
      if (this.isClosed) { clearInterval(timer); return; }
      if (inFlight) return; // one heartbeat at a time: a slow answer is not a lost lease
      inFlight = true;
      // Waits up to the lease itself: a runner that answers one request at a time answers it after the current action.
      this.call('run.heartbeat', { runId }, leaseMs).then(() => { inFlight = false; }, (e: Error) => {
        inFlight = false;
        if (e instanceof NoRunError) { error ??= e; clearInterval(timer); }
      });
    }, every);
    timer.unref();
    return {
      stop: () => clearInterval(timer),
      get error() { return error; },
    };
  }

  /**
   * Sends a close frame (1000 unless `code` says otherwise, with `reason`: ASCII, at most 123 bytes) and waits (at most
   * 2 s) for the connection to end. Never throws.
   */
  async close(code: number = 1000, reason = ''): Promise<void> {
    if (this.isClosed) return;
    this.closedHere = true;
    this.send(OPCODE.close, closePayload(code, reason));
    this.socket.end();
    const timer = setTimeout(() => this.socket.destroy(), 2_000);
    await this.closedPromise;
    clearTimeout(timer);
  }

  /** Ends the connection now (cancel, budget). Pending calls fail with RunnerDisconnectedError. */
  destroy(): void {
    if (!this.isClosed) this.closedHere = true;
    this.socket.destroy();
  }
}

/** A close frame's payload: the code, then the reason (ASCII only, at most 123 bytes, as a close frame holds 125). */
function closePayload(code: number, reason = ''): Buffer {
  const text = reason.replace(/[^\x20-\x7e]/g, '').slice(0, 123);
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  payload.write(text, 2, 'latin1');
  return payload;
}

/**
 * Why this node does not run on the runner that answered `hello`, or undefined when it does: another protocol, or a
 * version older than OLDEST_RUNNER_VERSION or none. The run and the credential test both ask this, so they agree. The
 * runner's values come from a peer (through RPA Control, from a machine): shown cut and cleaned.
 */
export function helloRefusal(hello: HelloResult): string | undefined {
  const protocol: unknown = hello?.protocol;
  if (protocol !== PROTOCOL_VERSION) {
    const newer = typeof protocol === 'number' && protocol > PROTOCOL_VERSION;
    return runnerOtherProtocol(peerText(String(protocol), 20), PROTOCOL_VERSION, newer);
  }
  // The node runs on the Windows package of its own release and later: an older runner is refused.
  const version: unknown = hello.runner?.version;
  if (runnerVersionTooOld(version)) return runnerTooOld(typeof version === 'string' && version !== '' ? peerText(version, 40) : undefined, OLDEST_RUNNER_VERSION);
  return undefined;
}

/**
 * Connects (pinned), calls hello and closes: the credential test. Throws what connectRunner and call throw, and an Error
 * with helloRefusal's sentence for a runner no run would use.
 */
export async function probeRunner(endpoint: RunnerEndpoint, opts: { timeoutMs?: number } = {}): Promise<HelloResult> {
  const client = await connectRunner(endpoint, opts);
  let hello: HelloResult;
  try {
    hello = await client.call('hello', {}, opts.timeoutMs ?? RUNNER_CONNECT_TIMEOUT_MS);
  } finally {
    await client.close();
  }
  const refused = helloRefusal(hello);
  if (refused) throw new Error(refused);
  return hello;
}
