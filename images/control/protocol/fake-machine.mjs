// A fake Windows machine for tests, load tests and a fake-machine container: the machine side of rpa-control/1 with a
// software P-256 key, and the model the RPA Supervisor's connector follows. It answers the service's one challenge,
// sends heartbeats, opens a data channel when the service sends `open` (signing the open's nonce), and answers the
// JSON-RPC that comes through it with an in-process runner that, like the real one, holds one run at a time and
// refuses run.begin as busy while it does. connect() makes one attempt; start() keeps the machine connected, backing
// off and stopping as the protocol's reconnect table says. Zero dependencies.

import { createHash, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ControlProtocolError } from './errors.mjs';
import { CONTROL_ERRORS, CONTROL_LIMITS, CONTROL_PATHS } from './limits.mjs';
import {
  audienceOf, dataAuthorization, dataPath, message, parseErrorAnswer, parseServiceMessage, publicKeyText, reconnectAction,
  reconnectDelayMs, secretHash, signedText, signText,
} from './messages.mjs';
import { openWebSocket, UpgradeRefusedError } from './ws.mjs';

// ---- the runner

const RUNNER_BUSY = -32001;
const NO_RUN = -32008;
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;
const MIN_LEASE_MS = 5000;
const MAX_LEASE_MS = 600_000;

class RpcError extends Error {
  constructor(code, name, text) {
    super(text);
    this.code = code;
    this.rpcName = name;
  }
}
const busyError = () => new RpcError(RUNNER_BUSY, 'runner_busy', 'runner_busy: another run holds the lock');

/**
 * JSON-RPC 2.0 as the desktop runner speaks it (protocol 1): hello, run.begin, run.heartbeat and run.end, one run at a
 * time with a lease, and the runner's error codes. `busy: true` refuses every run.begin. `methods` adds methods:
 * `{ name: (params, runner) => result }` (throw `InProcessRunner.error(code, name, message)` to answer an error).
 */
export class InProcessRunner {
  /** Every request, in order: { method, params }. */
  requests = [];
  /** The run holding the runner: { runId, leaseMs }. */
  run;
  #timer;

  constructor({ busy = false, version = '0.3.0', methods = {} } = {}) {
    this.busy = busy;
    this.version = version;
    this.methods = methods;
  }

  static error(code, name, text) {
    return new RpcError(code, name, text);
  }

  /** Whether a run.begin now would be refused as busy. */
  get holding() {
    return this.busy || this.run !== undefined;
  }

  /** Another n8n holds the runner (tests): a run nobody here owns, ending after leaseMs. */
  holdRun(runId = 'someone-else', leaseMs = MAX_LEASE_MS) {
    this.#begin(runId, leaseMs);
  }

  /** Ends the run, if there is one (run.end, the lease running out, or its data channel closing). */
  endRun() {
    clearTimeout(this.#timer);
    if (this.run === undefined) return;
    this.run = undefined;
    this.onChange?.();
  }

  #begin(runId, leaseMs) {
    this.run = { runId, leaseMs };
    this.#arm();
    this.onChange?.();
  }

  #arm() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.endRun(), this.run.leaseMs);
    this.#timer.unref?.();
  }

  #requireRun(params) {
    if (!this.run || params.runId !== this.run.runId) throw new RpcError(NO_RUN, 'no_run', 'no_run: no active run with this runId');
  }

  /** Answers one request (JSON text); undefined for a notification or a message that is not a request. */
  async handle(text) {
    let req;
    try {
      req = JSON.parse(text);
    } catch {
      return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    }
    if (req === null || typeof req !== 'object' || typeof req.method !== 'string' || req.id === undefined) return undefined;
    const params = req.params && typeof req.params === 'object' ? req.params : {};
    this.requests.push({ method: req.method, params });
    try {
      return JSON.stringify({ jsonrpc: '2.0', id: req.id, result: await this.#answer(req.method, params) });
    } catch (e) {
      const err = e instanceof RpcError ? e : new RpcError(-32603, 'internal_error', 'internal error');
      return JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: err.code, message: err.message, data: { name: err.rpcName } } });
    }
  }

  async #answer(method, p) {
    switch (method) {
      case 'hello':
        return { protocol: 1, runner: { version: this.version, os: 'fake', session: { interactive: true, locked: false } } };
      case 'run.begin': {
        if (typeof p.runId !== 'string' || p.runId.length < 1 || p.runId.length > 200) throw new RpcError(INVALID_PARAMS, 'invalid_params', 'invalid params: runId must be 1 to 200 characters');
        if (!Number.isInteger(p.leaseMs) || p.leaseMs < MIN_LEASE_MS || p.leaseMs > MAX_LEASE_MS) throw new RpcError(INVALID_PARAMS, 'invalid_params', `invalid params: leaseMs must be between ${MIN_LEASE_MS} and ${MAX_LEASE_MS}`);
        // Busy while any run holds the runner, its own id included (RunManager.Begin).
        if (this.holding) throw busyError();
        this.#begin(p.runId, p.leaseMs);
        return { exportDir: `C:\\RPA\\export\\${p.runId}` };
      }
      case 'run.heartbeat':
        this.#requireRun(p);
        this.#arm();
        return {};
      case 'run.end':
        this.#requireRun(p);
        this.endRun();
        return {};
      default:
        if (Object.hasOwn(this.methods, method)) return this.methods[method](p, this);
        throw new RpcError(METHOD_NOT_FOUND, 'method_not_found', 'method not found');
    }
  }
}

// ---- the machine

/** Why the machine leg ended before the welcome: the close code and reason, or the HTTP status and error code. */
export class MachineRefusedError extends Error {
  /** `authSent`: the machine had sent its auth on that connection (a close then may say revoked or released). */
  constructor({ code, reason, status, retryAfterSeconds, authSent = false }) {
    super(status === undefined ? `the service closed the machine leg: ${code} ${reason}` : `the service refused the machine leg: HTTP ${status} ${reason ?? ''}`);
    this.name = 'MachineRefusedError';
    this.code = code;
    this.reason = reason;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.authSent = authSent;
  }
}

const INVALID = CONTROL_ERRORS.invalid_message.close;

/**
 * A machine. `machineId` is the id RPA Control gave at enrollment (set it after enrolling with enrollBody). Events:
 * welcome, heartbeat (the message sent), open, channel (opened), channelClosed, channelError, resume (ignored in
 * version 1), revoked, close ({ code, reason, authSent }), reconnecting ({ action, delayMs, attempt }), stopped
 * ({ reason }). It opens at most one data channel per `open` and at most maxChannelAttempts a minute.
 */
export class FakeMachine extends EventEmitter {
  /** Heartbeats sent. */
  heartbeats = 0;
  /** The data channel the machine holds. */
  channel;
  connected = false;
  /** Set when the machine stops connecting: revoked, released, or close() was called. */
  stopped;
  #leg;
  #dataConn;
  #opening = false;
  #interval;
  #gapTimer;
  #silenceTimer;
  #reconnectTimer;
  #lastHeartbeat = 0;
  #baseUrl;
  #audience;
  /** When the current leg was welcomed (for stableAfterMs). */
  #welcomedAt;
  /** The channel ids an open was acted on for, and when (at most maxChannelAttempts a minute). */
  #channelAttempts = [];

  constructor({
    machineId, privateKey, version = '0.3.0', mode = 'unattended', session = 'active', policyHash, features,
    heartbeatMs = CONTROL_LIMITS.heartbeatIntervalMs, minHeartbeatGapMs = CONTROL_LIMITS.minHeartbeatGapMs,
    silenceMs = CONTROL_LIMITS.silenceTimeoutMs, stableAfterMs = CONTROL_LIMITS.stableAfterMs, maxChannelAttempts = 10,
    runner, tls = {}, reconnectDelay,
  } = {}) {
    super();
    this.machineId = machineId;
    this.privateKey = privateKey ?? FakeMachine.generateKey().privateKey;
    this.version = version;
    this.mode = mode;
    this.session = session;
    this.policyHash = policyHash ?? createHash('sha256').update('fake machine policy').digest('hex');
    this.features = features;
    this.heartbeatMs = heartbeatMs;
    this.minHeartbeatGapMs = minHeartbeatGapMs;
    this.silenceMs = silenceMs;
    this.stableAfterMs = stableAfterMs;
    this.maxChannelAttempts = maxChannelAttempts;
    this.runner = runner instanceof InProcessRunner ? runner : new InProcessRunner(runner);
    this.runner.onChange = () => this.#heartbeatSoon();
    this.tls = tls;
    /** (action, attempt, retryAfterSeconds) => ms: the wait before the next attempt (tests make it short). */
    this.reconnectDelay = reconnectDelay ?? ((action, attempt, retryAfterSeconds) => reconnectDelayMs({ action, attempt, retryAfterSeconds, random: Math.random() }));
  }

  /** A software P-256 key pair. */
  static generateKey() {
    return generateKeyPairSync('ec', { namedCurve: 'P-256' });
  }

  /** The public key as the protocol writes it. */
  get publicKey() {
    return publicKeyText(this.privateKey);
  }

  /**
   * The body of POST /v1/enroll at `baseUrl`. `currentKey`: the private key the name is enrolled with now, when this
   * machine enrolls the name with a new key.
   */
  enrollBody({ baseUrl, token, name, currentKey }) {
    const fields = { audience: audienceOf(baseUrl), name, publicKey: this.publicKey, tokenHash: secretHash(token) };
    const body = { token, name, publicKey: this.publicKey, proof: signText(this.privateKey, signedText('enroll', fields)) };
    if (currentKey) body.currentKeyProof = signText(currentKey, signedText('enroll-current-key', fields));
    return JSON.stringify(body);
  }

  /**
   * One attempt: opens the machine leg at `baseUrl` (http(s) or ws(s), no path), answers the challenge, and resolves
   * with the welcome. Rejects with MachineRefusedError when the service refuses or closes first.
   */
  connect(baseUrl) {
    this.#baseUrl = baseUrl;
    this.#audience = audienceOf(baseUrl);
    return new Promise((resolve, reject) => {
      openWebSocket(new URL(CONTROL_PATHS.machine, baseUrl).href, { tls: this.tls, maxMessageBytes: CONTROL_LIMITS.maxControlMessageBytes }).then(
        ({ conn }) => this.#run(conn, resolve, reject),
        (e) => reject(e instanceof UpgradeRefusedError ? refusal(e) : e),
      );
    });
  }

  /** Keeps the machine connected until it is revoked or released, or close() is called. */
  start(baseUrl) {
    this.stopped = undefined;
    let attempt = 0;
    const next = (refused) => {
      if (this.stopped) return;
      // The backoff starts again only after a leg that stayed authenticated for stableAfterMs.
      if (refused.stableFor !== undefined && refused.stableFor >= this.stableAfterMs) attempt = 0;
      const action = reconnectAction({
        side: 'machine', code: refused.reason || undefined, closeCode: refused.code, status: refused.status, authSent: refused.authSent === true,
      });
      if (action === 'stop') {
        this.#stop(refused.reason || (refused.status !== undefined ? `HTTP ${refused.status}` : `close ${refused.code}`));
        return;
      }
      const delayMs = this.reconnectDelay(action, attempt, refused.retryAfterSeconds);
      this.emit('reconnecting', { action, delayMs, attempt });
      attempt++;
      this.#reconnectTimer = setTimeout(go, delayMs);
    };
    const go = () => {
      if (this.stopped) return;
      this.connect(baseUrl).then(
        () => {
          this.once('close', (info) => next(info));
        },
        (e) => next(e instanceof MachineRefusedError ? e : { code: 1006, reason: undefined }),
      );
    };
    go();
  }

  #stop(reason) {
    this.stopped = { reason };
    clearTimeout(this.#reconnectTimer);
    this.emit('stopped', this.stopped);
  }

  #run(conn, resolve, reject) {
    this.#leg = conn;
    // connecting -> challenged (auth sent) -> welcomed
    let state = 'connecting';
    const fail = () => conn.close(INVALID, 'invalid_message');
    const resetSilence = () => {
      clearTimeout(this.#silenceTimer);
      this.#silenceTimer = setTimeout(() => conn.close(1001, ''), this.silenceMs);
      this.#silenceTimer.unref?.();
    };
    resetSilence();
    conn.on('ping', resetSilence);
    conn.on('pong', resetSilence);
    this.#welcomedAt = undefined;
    conn.on('text', (text) => {
      resetSilence();
      let m;
      try {
        m = parseServiceMessage(text);
      } catch (e) {
        // A type this version does not know is ignored; a broken message ends the leg.
        if (e instanceof ControlProtocolError && e.code === 'unknown_type') return;
        fail();
        return;
      }
      switch (m.type) {
        case 'challenge':
          // One challenge per connection, before the auth.
          if (state !== 'connecting') {
            fail();
            return;
          }
          state = 'challenged';
          conn.sendText(message.auth(this.machineId, signText(this.privateKey, signedText('machine', { audience: this.#audience, machineId: this.machineId, nonce: m.nonce }))));
          return;
        case 'welcome':
          // Counts only after the auth was sent, once, and for this machine.
          if (state !== 'challenged') return;
          if (m.machineId !== this.machineId) {
            fail();
            return;
          }
          state = 'welcomed';
          this.#welcomedAt = Date.now();
          this.connected = true;
          this.emit('welcome', m);
          resolve(m);
          this.#heartbeat();
          this.#interval = setInterval(() => this.#heartbeat(), this.heartbeatMs);
          this.#interval.unref?.();
          return;
        case 'open':
          // Acted on only when welcomed and holding no channel, once per channel id, and at most maxChannelAttempts a
          // minute; otherwise ignored (the service times the open out).
          if (state !== 'welcomed' || this.channel !== undefined || this.#opening || !this.#mayAttempt(m.channel)) return;
          this.emit('open', m.channel);
          this.#openChannel(m.channel, m.nonce).catch((e) => this.emit('channelError', e));
          return;
        case 'resume':
          // Not in version 1.
          this.emit('resume', m.channel);
          return;
        case 'revoked':
          // Only after the auth on this connection: before it, anyone on the path could say so.
          if (state === 'connecting') return;
          this.emit('revoked');
          this.#stop('machine_revoked');
          conn.close(1000, '');
          return;
        default:
      }
    });
    conn.on('close', (info) => {
      clearInterval(this.#interval);
      clearTimeout(this.#gapTimer);
      clearTimeout(this.#silenceTimer);
      this.connected = false;
      // Every data channel closes with the machine leg.
      this.#dataConn?.destroy();
      const authSent = state !== 'connecting';
      const stableFor = this.#welcomedAt === undefined ? undefined : Date.now() - this.#welcomedAt;
      this.emit('close', { ...info, authSent, stableFor });
      if (state !== 'welcomed') reject(new MachineRefusedError({ ...info, authSent }));
    });
    conn.start();
  }

  /** Whether an open for this channel id may be acted on: a new id, and fewer than maxChannelAttempts this minute. */
  #mayAttempt(channel) {
    const now = Date.now();
    this.#channelAttempts = this.#channelAttempts.filter((a) => now - a.at < 60_000);
    if (this.#channelAttempts.some((a) => a.channel === channel) || this.#channelAttempts.length >= this.maxChannelAttempts) return false;
    this.#channelAttempts.push({ channel, at: now });
    return true;
  }

  /** A heartbeat at once on a change, but not sooner than minHeartbeatGapMs after the last one. */
  #heartbeatSoon() {
    if (!this.connected || this.#gapTimer) return;
    const wait = this.#lastHeartbeat + this.minHeartbeatGapMs - Date.now();
    if (wait <= 0) {
      this.#heartbeat();
      return;
    }
    this.#gapTimer = setTimeout(() => {
      this.#gapTimer = undefined;
      this.#heartbeat();
    }, wait);
    this.#gapTimer.unref?.();
  }

  #heartbeat() {
    if (!this.connected || this.#leg?.closed) return;
    const hb = { version: this.version, mode: this.mode, session: this.session, busy: this.runner.holding, channel: this.channel, policyHash: this.policyHash, features: this.features };
    this.#leg.sendText(message.heartbeat(hb));
    this.#lastHeartbeat = Date.now();
    this.heartbeats++;
    this.emit('heartbeat', hb);
  }

  async #openChannel(channel, nonce) {
    this.#opening = true;
    let conn;
    try {
      const signature = signText(this.privateKey, signedText('data', { audience: this.#audience, machineId: this.machineId, channel, nonce }));
      ({ conn } = await openWebSocket(new URL(dataPath(channel), this.#baseUrl).href, {
        headers: { Authorization: dataAuthorization(this.machineId, signature) },
        tls: this.tls,
        maxMessageBytes: CONTROL_LIMITS.maxDataMessageBytes,
      }));
    } finally {
      this.#opening = false;
    }
    if (!this.connected) {
      conn.destroy();
      return;
    }
    this.#dataConn = conn;
    this.channel = channel;
    conn.on('text', async (text) => {
      const reply = await this.runner.handle(text);
      if (reply !== undefined && !conn.closed) conn.sendText(reply);
    });
    conn.on('close', () => {
      if (this.channel === channel) this.channel = undefined;
      if (this.#dataConn === conn) this.#dataConn = undefined;
      // The run ends with its data channel.
      this.runner.endRun();
      this.emit('channelClosed', channel);
      this.#heartbeatSoon();
    });
    conn.start();
    this.emit('channel', channel);
    this.#heartbeatSoon();
  }

  /** Ends the machine leg and any data channel, and stops connecting. */
  close() {
    if (!this.stopped) this.#stop('closed');
    clearInterval(this.#interval);
    clearTimeout(this.#gapTimer);
    clearTimeout(this.#silenceTimer);
    this.#dataConn?.destroy();
    this.#leg?.destroy();
    this.connected = false;
  }
}

/** An HTTP refusal of the upgrade as a MachineRefusedError: its status, error code (when the body is one) and Retry-After. */
function refusal(e) {
  let code;
  try {
    code = parseErrorAnswer(e.body).error;
  } catch {
    // A proxy's page: the status alone decides.
  }
  // Whole seconds only (an HTTP date or anything else is ignored); reconnectDelayMs caps it at maxRetryAfterSeconds.
  const retryAfter = String(e.headers?.['retry-after'] ?? '').trim();
  const seconds = /^[0-9]{1,15}$/.test(retryAfter) ? Number(retryAfter) : undefined;
  return new MachineRefusedError({ status: e.status, reason: code, retryAfterSeconds: seconds });
}
