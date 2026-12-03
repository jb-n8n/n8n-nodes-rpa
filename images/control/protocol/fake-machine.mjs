// A fake Windows machine for tests, load tests and a fake-machine container: the machine side of rpa-control/1 with a
// software P-256 key, and the model the RPA Supervisor's connector follows. It answers the service's one challenge,
// sends heartbeats, opens a data channel when the service sends `open` (signing the open's nonce), and answers the
// JSON-RPC that comes through it with an in-process runner that, like the real one, holds one run at a time and
// refuses run.begin as busy while it does. connect() makes one attempt; start() keeps the machine connected, backing
// off, waiting and parking as the protocol's reconnect table says (nothing RPA Control sends stops it for good).
//
// The resumable data channel, as far as RPA Control's tests need it: a machine created with `features:
// ['resumable-channel']` announces it in its heartbeats, reads channelFeatures and channelSecret from an `open`
// (`offers`), and holds a channel opened as resumable when its connection drops or its machine leg closes: it keeps
// the run, names the channel in its heartbeats (on this leg or the next) for `resumeWindowMs`, and on a `resume` for
// that channel opens it again, signed over the resume's nonce, and serves the new connection (closing an earlier one).
// It does not speak the channel's frames (sequence numbers, acks, the secret's check): RPA Control relays them unread,
// and the engine and the RPA Supervisor run those cases. Zero dependencies.

import { createHash, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ControlProtocolError } from './errors.mjs';
import { CONTROL_ERRORS, CONTROL_LIMITS, CONTROL_PATHS, MACHINE_CLOSES } from './limits.mjs';
import {
  audienceOf, dataAuthorization, dataPath, message, parseErrorAnswer, parseServiceMessage, publicKeyText, reconnectAction,
  reconnectDelayMs, retryAfterSeconds, secretHash, signedText, signText,
} from './messages.mjs';
import { parseChannelOffer, RESUME_LIMITS } from './resumable.mjs';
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

/**
 * Why the machine leg ended before the welcome: the close code and reason, or the HTTP status and error code.
 * `sentByMachine`: the machine closed it itself (no input to what it does next).
 */
export class MachineRefusedError extends Error {
  /**
   * `authSent`: the machine had sent its auth on that connection (a close then may say revoked or released).
   * `revoked`: RPA Control sent `revoked` after the auth, and the machine closed the leg on it.
   */
  constructor({ code, reason, status, retryAfterSeconds, authSent = false, sentByMachine = false, revoked = false }) {
    super(status === undefined
      ? `${sentByMachine ? 'the machine' : 'the service'} closed the machine leg: ${code} ${reason}`
      : `the service refused the machine leg: HTTP ${status} ${reason ?? ''}`);
    this.name = 'MachineRefusedError';
    this.code = code;
    this.reason = reason;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.authSent = authSent;
    this.sentByMachine = sentByMachine;
    this.revoked = revoked;
  }
}

const INVALID = CONTROL_ERRORS.invalid_message.close;
/** The window of maxChannelAttemptsPerMinute. */
const CHANNEL_WINDOW_MS = 60_000;

/**
 * The machine's clock: `now` is monotonic (milliseconds that never go back when the wall clock is set), and the timers
 * the machine waits with. Tests pass a fake one.
 */
export const SYSTEM_CLOCK = Object.freeze({
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
});

/**
 * Which `open`s a machine acts on: not one for a channel id among the last `remembered` it acted on (across machine
 * legs and minutes), and at most `perMinute` in any CHANNEL_WINDOW_MS, on the monotonic `now`.
 */
export class ChannelGate {
  #ids = [];
  #attempts = [];

  constructor({ remembered = CONTROL_LIMITS.rememberedChannelIds, perMinute = CONTROL_LIMITS.maxChannelAttemptsPerMinute, now = SYSTEM_CLOCK.now } = {}) {
    this.remembered = remembered;
    this.perMinute = perMinute;
    this.now = now;
  }

  /**
   * Whether an open for this channel id may be acted on; when it may, it counts as tried. A resume (`resume: true`)
   * opens a channel the machine opened before: it counts in the attempts a minute only.
   */
  mayAttempt(channel, { resume = false } = {}) {
    const now = this.now();
    this.#attempts = this.#attempts.filter((at) => now - at < CHANNEL_WINDOW_MS);
    if ((!resume && this.#ids.includes(channel)) || this.#attempts.length >= this.perMinute) return false;
    this.#attempts.push(now);
    if (resume) return true;
    this.#ids.push(channel);
    if (this.#ids.length > this.remembered) this.#ids.shift();
    return true;
  }
}

/**
 * A machine. `machineId` is the id RPA Control gave at enrollment (set it after enrolling with enrollBody). Events:
 * welcome, heartbeat (the message sent), open, channel (opened), channelClosed, channelError, resume (every one
 * received), held (a resumable channel's connection dropped: the machine holds it), resumed (it opened a held channel
 * again), revoked, close ({ code, reason, authSent, stableFor, sentByMachine }), reconnecting ({ action, delayMs,
 * attempt }), parked ({ code, at, nextAt }), unparked, stopped ({ reason }, only after close()). It opens at most one
 * data channel per `open`, as its ChannelGate allows. Its service URL's path is replaced by the protocol's /v1 paths:
 * RPA Control is served at the root of its host. `random` replaces Math.random for its waits, and `clock` its
 * monotonic clock and timers (SYSTEM_CLOCK; tests pass a fake one).
 *
 * Nothing RPA Control sends stops it for good: told it is revoked or released after its auth, it is parked (keeps its
 * key and enrollment, says so in `parked`, and asks again after parkedRetryMs plus a random part, for as long as the
 * answer repeats) and goes back to normal on its next welcome.
 */
export class FakeMachine extends EventEmitter {
  /** Heartbeats sent. */
  heartbeats = 0;
  /** The data channel the machine holds. */
  channel;
  connected = false;
  /** Set when the machine stops connecting: only close() stops it. */
  stopped;
  /**
   * Set while the machine is parked: the code it was told (machine_revoked, machine_released, or the close code), when
   * (clock.now()), and when it asks next.
   */
  parked;
  /** What each `open` said about its channel, in order: { channel, channelFeatures, resumable, channelSecret }. */
  offers = [];
  #leg;
  #dataConn;
  /** Channel ids opened as resumable. */
  #resumable = new Set();
  #holdTimer;
  #opening = false;
  #heartbeatTimer;
  #gapTimer;
  #silenceTimer;
  #welcomeTimer;
  #reconnectTimer;
  #lastHeartbeat;
  #baseUrl;
  #audience;
  /** When the current leg was welcomed (for stableAfterMs). */
  #welcomedAt;
  #gate;

  constructor({
    machineId, privateKey, version = '0.3.0', mode = 'unattended', session = 'active', policyHash, features,
    heartbeatMs = CONTROL_LIMITS.heartbeatIntervalMs, minHeartbeatGapMs = CONTROL_LIMITS.minHeartbeatGapMs,
    silenceMs = CONTROL_LIMITS.silenceTimeoutMs, stableAfterMs = CONTROL_LIMITS.stableAfterMs,
    welcomeTimeoutMs = CONTROL_LIMITS.welcomeTimeoutMs, connectTimeoutMs = CONTROL_LIMITS.connectTimeoutMs,
    maxStartDelayMs = CONTROL_LIMITS.maxStartDelayMs, maxChannelAttempts = CONTROL_LIMITS.maxChannelAttemptsPerMinute,
    resumeWindowMs = RESUME_LIMITS.defaultResumeWindowMs, runner, tls = {}, reconnectDelay, random = Math.random, clock = {},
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
    this.welcomeTimeoutMs = welcomeTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.maxStartDelayMs = maxStartDelayMs;
    this.maxChannelAttempts = maxChannelAttempts;
    this.resumeWindowMs = resumeWindowMs;
    this.random = random;
    this.clock = { ...SYSTEM_CLOCK, ...clock };
    this.#gate = new ChannelGate({ perMinute: maxChannelAttempts, now: () => this.clock.now() });
    this.runner = runner instanceof InProcessRunner ? runner : new InProcessRunner(runner);
    this.runner.onChange = () => this.#heartbeatSoon();
    this.tls = tls;
    /** (action, attempt, retryAfterSeconds) => ms: the wait before the next attempt (tests make it short). */
    this.reconnectDelay = reconnectDelay ?? ((action, attempt, retryAfterSeconds) => reconnectDelayMs({ action, attempt, retryAfterSeconds, random: this.random() }));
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
   * One attempt: opens the machine leg at `baseUrl` (http(s) or ws(s); any path is replaced by /v1/machine), answers
   * the challenge, and resolves with the welcome. Until the welcome it reads messages of at most
   * maxPreAuthMessageBytes. Rejects with MachineRefusedError when the service refuses or closes first, or the machine
   * closes the leg itself (no welcome within welcomeTimeoutMs, a message it cannot take).
   */
  connect(baseUrl) {
    this.#baseUrl = baseUrl;
    this.#audience = audienceOf(baseUrl);
    return new Promise((resolve, reject) => {
      openWebSocket(new URL(CONTROL_PATHS.machine, baseUrl).href, {
        tls: this.tls, maxMessageBytes: CONTROL_LIMITS.maxPreAuthMessageBytes, handshakeTimeoutMs: this.connectTimeoutMs,
      }).then(
        ({ conn }) => this.#run(conn, resolve, reject),
        (e) => reject(e instanceof UpgradeRefusedError ? refusal(e) : e),
      );
    });
  }

  /**
   * Keeps the machine connected until close() is called. The first attempt waits a random time up to maxStartDelayMs,
   * so machines that start together (a power cut ends) do not dial together.
   */
  start(baseUrl) {
    this.stopped = undefined;
    let attempt = 0;
    const next = (refused) => {
      if (this.stopped) return;
      // The backoff starts again only after a leg that stayed authenticated for stableAfterMs.
      if (refused.stableFor !== undefined && refused.stableFor >= this.stableAfterMs) attempt = 0;
      // A revoked message after the auth parks the machine (it then closes the leg itself). Otherwise a close the
      // machine sent itself is never an input: it backs off and connects again.
      const action = refused.revoked ? 'parked' : refused.sentByMachine ? reconnectAction({ side: 'machine' }) : reconnectAction({
        side: 'machine', code: refused.reason || undefined, closeCode: refused.code, status: refused.status, authSent: refused.authSent === true,
      });
      const delayMs = this.reconnectDelay(action, attempt, refused.retryAfterSeconds);
      if (action === 'parked') {
        const at = this.clock.now();
        this.parked = { code: refused.revoked ? 'machine_revoked' : refused.reason || `close ${refused.code}`, at, nextAt: at + delayMs };
        this.emit('parked', this.parked);
      }
      this.emit('reconnecting', { action, delayMs, attempt });
      attempt++;
      this.#reconnectTimer = this.clock.setTimeout(go, delayMs);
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
    const first = Math.floor(this.random() * this.maxStartDelayMs);
    if (first > 0) this.#reconnectTimer = this.clock.setTimeout(go, first);
    else go();
  }

  #stop(reason) {
    this.stopped = { reason };
    this.clock.clearTimeout(this.#reconnectTimer);
    this.emit('stopped', this.stopped);
  }

  #run(conn, resolve, reject) {
    this.#leg = conn;
    // connecting -> challenged (auth sent) -> welcomed
    let state = 'connecting';
    let revoked = false;
    const { clock } = this;
    const fail = () => conn.close(INVALID, 'invalid_message');
    const resetSilence = () => {
      clock.clearTimeout(this.#silenceTimer);
      this.#silenceTimer = clock.setTimeout(() => conn.close(MACHINE_CLOSES.silence, ''), this.silenceMs);
      this.#silenceTimer?.unref?.();
    };
    resetSilence();
    // A leg that is never welcomed ends: pings and messages do not extend this.
    clock.clearTimeout(this.#welcomeTimer);
    this.#welcomeTimer = clock.setTimeout(() => conn.close(MACHINE_CLOSES.welcomeTimeout, ''), this.welcomeTimeoutMs);
    this.#welcomeTimer?.unref?.();
    conn.on('ping', resetSilence);
    conn.on('pong', resetSilence);
    // The control connection carries text only: a binary message breaks the protocol.
    conn.on('binary', () => {
      resetSilence();
      fail();
    });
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
        case 'challenge': {
          // One challenge per connection, before the auth.
          if (state !== 'connecting') {
            fail();
            return;
          }
          let signature;
          try {
            signature = signText(this.privateKey, signedText('machine', { audience: this.#audience, machineId: this.machineId, nonce: m.nonce }));
          } catch {
            // The key cannot sign: nothing the service could fix, so the leg ends and the machine backs off.
            conn.close(MACHINE_CLOSES.signingFailed, '');
            return;
          }
          state = 'challenged';
          conn.sendText(message.auth(this.machineId, signature));
          return;
        }
        case 'welcome':
          // Counts only after the auth was sent, once, and for this machine.
          if (state !== 'challenged') return;
          if (m.machineId !== this.machineId) {
            fail();
            return;
          }
          state = 'welcomed';
          clock.clearTimeout(this.#welcomeTimer);
          // After authentication a control message may be up to maxControlMessageBytes.
          conn.maxMessageBytes = CONTROL_LIMITS.maxControlMessageBytes;
          this.#welcomedAt = clock.now();
          this.connected = true;
          // A welcome ends a parked state: the machine is back to normal by itself.
          if (this.parked) {
            this.parked = undefined;
            this.emit('unparked');
          }
          this.emit('welcome', m);
          resolve(m);
          this.#heartbeat();
          return;
        case 'open': {
          // What the open says about its channel; a channelFeatures or channelSecret out of format breaks the message.
          let offer;
          try {
            offer = parseChannelOffer(JSON.parse(text));
          } catch {
            fail();
            return;
          }
          // Acted on only when welcomed and holding no channel, once per channel id, and at most maxChannelAttempts a
          // minute; otherwise ignored (the service times the open out).
          if (state !== 'welcomed' || this.channel !== undefined || this.#opening || !this.#gate.mayAttempt(m.channel)) return;
          this.offers.push(Object.assign(offer, { channel: m.channel }));
          this.emit('open', m.channel);
          this.#openChannel(m.channel, m.nonce, { resumable: offer.resumable }).catch((e) => this.emit('channelError', e));
          return;
        }
        case 'resume':
          this.emit('resume', m.channel);
          // Acted on only for the resumable channel it holds (its connection open or dropped), as its attempts allow.
          if (state !== 'welcomed' || this.channel !== m.channel || !this.#resumable.has(m.channel) || this.#opening || !this.#gate.mayAttempt(m.channel, { resume: true })) return;
          this.#openChannel(m.channel, m.nonce, { resumable: true, resume: true }).catch((e) => this.emit('channelError', e));
          return;
        case 'revoked':
          // Only after the auth on this connection: before it, anyone on the path could say so. Even then it only
          // parks the machine: in version 1 nothing RPA Control sends is authenticated beyond TLS.
          if (state === 'connecting') return;
          revoked = true;
          this.emit('revoked');
          conn.close(MACHINE_CLOSES.afterRevoked, '');
          return;
        default:
      }
    });
    conn.on('close', (info) => {
      this.#clearLegTimers();
      this.connected = false;
      // Every data channel closes with the machine leg.
      this.#dataConn?.destroy();
      const authSent = state !== 'connecting';
      const sentByMachine = conn.initiatedClose;
      const stableFor = this.#welcomedAt === undefined ? undefined : clock.now() - this.#welcomedAt;
      this.emit('close', { ...info, authSent, stableFor, sentByMachine, revoked });
      if (state !== 'welcomed') reject(new MachineRefusedError({ ...info, authSent, sentByMachine, revoked }));
    });
    conn.start();
  }

  #clearLegTimers() {
    const { clock } = this;
    clock.clearTimeout(this.#heartbeatTimer);
    clock.clearTimeout(this.#gapTimer);
    this.#gapTimer = undefined;
    clock.clearTimeout(this.#silenceTimer);
    clock.clearTimeout(this.#welcomeTimer);
  }

  /** A heartbeat at once on a change, but not sooner than minHeartbeatGapMs after the last one (on the monotonic clock). */
  #heartbeatSoon() {
    if (!this.connected || this.#gapTimer) return;
    const wait = this.#lastHeartbeat === undefined ? 0 : this.#lastHeartbeat + this.minHeartbeatGapMs - this.clock.now();
    if (wait <= 0) {
      this.#heartbeat();
      return;
    }
    this.#gapTimer = this.clock.setTimeout(() => {
      this.#gapTimer = undefined;
      this.#heartbeat();
    }, wait);
    this.#gapTimer?.unref?.();
  }

  /** Sends a heartbeat now, and times the next one heartbeatMs after it (never a fixed interval, which could come too soon). */
  #heartbeat() {
    if (!this.connected || this.#leg?.closed) return;
    const { clock } = this;
    clock.clearTimeout(this.#gapTimer);
    this.#gapTimer = undefined;
    const hb = { version: this.version, mode: this.mode, session: this.session, busy: this.runner.holding, channel: this.channel, policyHash: this.policyHash, features: this.features };
    this.#leg.sendText(message.heartbeat(hb));
    this.#lastHeartbeat = clock.now();
    this.heartbeats++;
    clock.clearTimeout(this.#heartbeatTimer);
    this.#heartbeatTimer = clock.setTimeout(() => this.#heartbeat(), this.heartbeatMs);
    this.#heartbeatTimer?.unref?.();
    this.emit('heartbeat', hb);
  }

  async #openChannel(channel, nonce, { resumable = false, resume = false } = {}) {
    this.#opening = true;
    let conn;
    try {
      const signature = signText(this.privateKey, signedText('data', { audience: this.#audience, machineId: this.machineId, channel, nonce }));
      ({ conn } = await openWebSocket(new URL(dataPath(channel), this.#baseUrl).href, {
        headers: { Authorization: dataAuthorization(this.machineId, signature) },
        tls: this.tls,
        maxMessageBytes: CONTROL_LIMITS.maxDataMessageBytes,
        // A refusal that never ends must not keep #opening set: every later open would be ignored.
        handshakeTimeoutMs: this.connectTimeoutMs,
      }));
    } finally {
      this.#opening = false;
    }
    if (!this.connected || (resume && this.channel !== channel)) {
      conn.destroy();
      return;
    }
    const earlier = this.#dataConn;
    this.#dataConn = conn;
    this.channel = channel;
    if (resumable) this.#resumable.add(channel);
    if (resume) {
      // The new connection serves the channel; an earlier one still open is closed.
      this.clock.clearTimeout(this.#holdTimer);
      earlier?.destroy();
    }
    conn.on('text', async (text) => {
      const reply = await this.runner.handle(text);
      if (reply !== undefined && !conn.closed) conn.sendText(reply);
    });
    conn.on('close', (info) => {
      // An earlier connection that a resume replaced.
      if (this.#dataConn !== conn) return;
      this.#dataConn = undefined;
      // A dropped resumable channel is held for a resume: the run goes on, the heartbeats name it. A close 1000 is the
      // channel's end.
      if (this.#resumable.has(channel) && !this.stopped && this.channel === channel && info?.code !== 1000) {
        this.#hold(channel);
        return;
      }
      this.#release(channel);
    });
    conn.start();
    this.emit(resume ? 'resumed' : 'channel', channel);
    this.#heartbeatSoon();
  }

  /** Holds a resumable channel whose connection dropped, until a resume or the end of resumeWindowMs. */
  #hold(channel) {
    this.clock.clearTimeout(this.#holdTimer);
    this.#holdTimer = this.clock.setTimeout(() => this.#release(channel), this.resumeWindowMs);
    this.#holdTimer?.unref?.();
    this.emit('held', channel);
    this.#heartbeatSoon();
  }

  /** The channel is over: the run ends with it, and the heartbeats no longer name it. */
  #release(channel) {
    if (this.channel !== channel) return;
    this.clock.clearTimeout(this.#holdTimer);
    this.channel = undefined;
    this.#resumable.delete(channel);
    this.runner.endRun();
    this.emit('channelClosed', channel);
    this.#heartbeatSoon();
  }

  /** The channel held for a resume, while its connection is down; undefined otherwise. */
  get held() {
    return this.channel !== undefined && this.#dataConn === undefined && this.#resumable.has(this.channel) ? this.channel : undefined;
  }

  /** Ends the channel held for a resume now, as the end of its window does. */
  endHeld() {
    if (this.held !== undefined) this.#release(this.held);
  }

  /** Ends the machine leg and any data channel, and stops connecting. */
  close() {
    if (!this.stopped) this.#stop('closed');
    this.#clearLegTimers();
    this.#dataConn?.destroy();
    // A machine that shuts down says so; the close is sent and the socket ended (destroyed within a second).
    this.#leg?.close(MACHINE_CLOSES.shutdown, '');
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
  // Whole seconds only, read as at most maxRetryAfterSeconds; an HTTP date, anything else, or two headers count as none.
  const seconds = retryAfterSeconds(e.headerValues('retry-after'));
  return new MachineRefusedError({ status: e.status, reason: code, retryAfterSeconds: seconds ?? undefined });
}
