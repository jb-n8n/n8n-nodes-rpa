// A fake Windows machine for tests, load tests and a fake-machine container: the machine side of rpa-control/1 with a
// software P-256 key. It answers the service's challenge, sends heartbeats, opens a data channel when the service sends
// `open` (signing the open's nonce), and answers the JSON-RPC that comes through it with an in-process runner that,
// like the real one, holds one run at a time and refuses run.begin as busy while it does. It does not reconnect by
// itself: a test decides. Zero dependencies.

import { createHash, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { CONTROL_LIMITS, CONTROL_PATHS } from './limits.mjs';
import {
  dataAuthorization, dataPath, message, parseServiceMessage, publicKeyText, secretHash, signedText, signText,
} from './messages.mjs';
import { openWebSocket } from './ws.mjs';

// ---- the runner

const RUNNER_BUSY = -32001;
const NO_RUN = -32008;
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;
const MIN_LEASE_MS = 5000;
const MAX_LEASE_MS = 600_000;

class RpcError extends Error {
  constructor(code, name, message) {
    super(message);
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

  static error(code, name, message) {
    return new RpcError(code, name, message);
  }

  /** Whether a run.begin now would be refused as busy. */
  get holding() {
    return this.busy || this.run !== undefined;
  }

  /** Another n8n holds the runner (tests): a run nobody here owns, ending after leaseMs. */
  holdRun(runId = 'someone-else', leaseMs = MAX_LEASE_MS) {
    this.#begin(runId, leaseMs);
  }

  endRun() {
    clearTimeout(this.#timer);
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

/** Why the machine leg ended before the welcome: the close code and reason the service sent. */
export class MachineRefusedError extends Error {
  constructor({ code, reason }) {
    super(`the service closed the machine leg: ${code} ${reason}`);
    this.name = 'MachineRefusedError';
    this.code = code;
    this.reason = reason;
  }
}

/**
 * A machine. `machineId` is the id RPA Control gave at enrollment (set it after enrolling with enrollBody). Events:
 * welcome, heartbeat (the message sent), open, channel (opened), channelClosed, resume, revoked, close ({ code, reason }).
 */
export class FakeMachine extends EventEmitter {
  /** Heartbeats sent. */
  heartbeats = 0;
  /** The data channel the machine holds. */
  channel;
  connected = false;
  #leg;
  #dataConn;
  #timer;
  #baseUrl;

  constructor({
    machineId, privateKey, version = '0.3.0', mode = 'unattended', session = 'active', policyHash,
    heartbeatMs = CONTROL_LIMITS.heartbeatIntervalMs, runner, tls = {},
  } = {}) {
    super();
    this.machineId = machineId;
    this.privateKey = privateKey ?? FakeMachine.generateKey().privateKey;
    this.version = version;
    this.mode = mode;
    this.session = session;
    this.policyHash = policyHash ?? createHash('sha256').update('fake machine policy').digest('hex');
    this.heartbeatMs = heartbeatMs;
    this.runner = runner instanceof InProcessRunner ? runner : new InProcessRunner(runner);
    this.runner.onChange = () => this.#heartbeat();
    this.tls = tls;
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
   * The body of POST /v1/enroll. `currentKey`: the private key the name is enrolled with now, when this machine
   * enrolls the name with a new key.
   */
  enrollBody({ token, name, currentKey }) {
    const fields = { name, publicKey: this.publicKey, tokenHash: secretHash(token) };
    const body = { token, name, publicKey: this.publicKey, proof: signText(this.privateKey, signedText('enroll', fields)) };
    if (currentKey) body.currentKeyProof = signText(currentKey, signedText('enroll-current-key', fields));
    return JSON.stringify(body);
  }

  /**
   * Opens the machine leg at `baseUrl` (http(s) or ws(s), no path), answers the challenge, and resolves with the
   * welcome. Rejects with MachineRefusedError when the service closes first, or with the upgrade's refusal.
   */
  async connect(baseUrl) {
    this.#baseUrl = baseUrl;
    const { conn } = await openWebSocket(new URL(CONTROL_PATHS.machine, baseUrl).href, { tls: this.tls });
    this.#leg = conn;
    return new Promise((resolve, reject) => {
      let welcomed = false;
      conn.on('text', (text) => {
        let m;
        try {
          m = parseServiceMessage(text);
        } catch {
          return; // a message this version does not know, or a broken one: ignored
        }
        if (m.type === 'challenge') {
          conn.sendText(message.auth(this.machineId, signText(this.privateKey, signedText('machine', { machine: this.machineId, nonce: m.nonce }))));
        } else if (m.type === 'welcome' && !welcomed) {
          welcomed = true;
          this.connected = true;
          this.emit('welcome', m);
          resolve(m);
          this.#heartbeat();
          this.#timer = setInterval(() => this.#heartbeat(), this.heartbeatMs);
          this.#timer.unref?.();
        } else if (m.type === 'open') {
          this.emit('open', m.channel);
          this.#openChannel(m.channel, m.nonce).catch((e) => this.emit('channelError', e));
        } else if (m.type === 'resume') {
          this.emit('resume', m.channel);
        } else if (m.type === 'revoked') {
          this.emit('revoked');
        }
      });
      conn.on('close', (info) => {
        clearInterval(this.#timer);
        this.connected = false;
        this.emit('close', info);
        if (!welcomed) reject(new MachineRefusedError(info));
      });
      conn.start();
    });
  }

  #heartbeat() {
    if (!this.connected || this.#leg?.closed) return;
    const hb = { version: this.version, mode: this.mode, session: this.session, busy: this.runner.holding, channel: this.channel, policyHash: this.policyHash };
    this.#leg.sendText(message.heartbeat(hb));
    this.heartbeats++;
    this.emit('heartbeat', hb);
  }

  async #openChannel(channel, nonce) {
    const signature = signText(this.privateKey, signedText('data', { machine: this.machineId, channel, nonce }));
    const { conn } = await openWebSocket(new URL(dataPath(channel), this.#baseUrl).href, {
      headers: { Authorization: dataAuthorization(this.machineId, signature) },
      tls: this.tls,
      maxMessageBytes: CONTROL_LIMITS.maxDataMessageBytes,
    });
    this.#dataConn = conn;
    this.channel = channel;
    conn.on('text', async (text) => {
      const reply = await this.runner.handle(text);
      if (reply !== undefined && !conn.closed) conn.sendText(reply);
    });
    conn.on('close', () => {
      if (this.channel === channel) this.channel = undefined;
      this.emit('channelClosed', channel);
      this.#heartbeat();
    });
    conn.start();
    this.emit('channel', channel);
    this.#heartbeat();
  }

  /** Ends the machine leg and any data channel. */
  close() {
    clearInterval(this.#timer);
    this.#dataConn?.destroy();
    this.#leg?.destroy();
    this.connected = false;
  }
}
