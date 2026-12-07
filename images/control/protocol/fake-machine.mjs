// A fake Windows machine for tests, load tests and a fake-machine container: the machine side of rpa-control/1 with a
// software P-256 key, and the model the RPA Supervisor's connector follows. It answers the service's one challenge,
// sends heartbeats, opens a data channel when the service sends `open` (signing the open's nonce), and answers the
// JSON-RPC that comes through it with an in-process runner that, like the real one, holds one run at a time and
// refuses run.begin as busy while it does. A data channel's open answered 503 (the replica that does not lead) is
// opened again on a new connection within the open's time (notLeaderAgainMs). connect() makes one attempt; start() keeps the machine connected, backing
// off, waiting and parking as the protocol's reconnect table says (nothing RPA Control sends stops it for good).
//
// The resumable data channel, as far as RPA Control's tests need it: a machine created with `features:
// ['resumable-channel']` announces it in its heartbeats, reads channelFeatures and channelSecret from an `open`
// (`offers`), and holds a channel opened as resumable when its connection drops or its machine leg closes: it keeps
// the run, names the channel in its heartbeats (on this leg or the next) for `resumeWindowMs`, and on a `resume` for
// that channel opens it again, signed over the resume's nonce, and serves the new connection (closing an earlier one).
// By default it does not speak the channel's frames: RPA Control relays them unread, and its tests send text through.
// Created with `frames: true` as well, it speaks them as the RPA Supervisor's connector does (an end-to-end test of a
// failover needs a machine the engine can resume with): sequence numbers and acks, the frames it keeps until the worker
// acknowledges them, the secret's check on a resume, and the frames sent again after it (FramedChannel below; the codec
// and the window are a copy of the engine's, checked against protocol/fixtures/resume as the other copies are). Its
// window is resumeWindowMs from the drop, not the run's lease. Zero dependencies.

import { isUtf8 } from 'node:buffer';
import { createHash, generateKeyPairSync, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ControlProtocolError } from './errors.mjs';
import { CONTROL_ERRORS, CONTROL_LIMITS, CONTROL_PATHS, MACHINE_CLOSES } from './limits.mjs';
import {
  audienceOf, dataAuthorization, notLeaderAgainMs, dataPath, matchesFormat, message, parseErrorAnswer, parseSecret, parseServiceMessage, publicKeyText,
  reconnectAction, reconnectDelayMs, retryAfterSeconds, secretHash, signedText, signText,
} from './messages.mjs';
import {
  leaderBackoffMs, parseChannelOffer, RESUME_DATA_FLAGS, RESUME_FRAME_BYTES, RESUME_FRAME_KINDS, RESUME_LIMITS, RESUME_SECRET_KIND,
} from './resumable.mjs';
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
 * `version` is what hello reports: by default the Windows package of this release, as the RPA node refuses an older one.
 */
export class InProcessRunner {
  /** Every request, in order: { method, params }. */
  requests = [];
  /** The run holding the runner: { runId, leaseMs }. */
  run;
  #timer;

  constructor({ busy = false, version = '0.4.0', methods = {} } = {}) {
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

// ---- the resumable channel's frames (a copy of packages/engine/src/desktop/resumable.ts: the codec and the window)

/** A frame or a window step that breaks the rules: code invalid_message, too_large, resume_refused, resume_lost or invalid_state. */
export class ResumableChannelError extends Error {
  constructor(code, field) {
    super(`${code}: ${field === '$' ? 'the frame' : field} is not valid on a resumable channel`);
    this.name = 'ResumableChannelError';
    this.code = code;
    this.field = field;
  }
}

const invalidFrame = (field) => new ResumableChannelError('invalid_message', field);
const misuse = (op) => new ResumableChannelError('invalid_state', op);
const KIND_NAMES = Object.fromEntries(Object.entries(RESUME_FRAME_KINDS).map(([name, n]) => [n, name]));
const isU32 = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= RESUME_LIMITS.maxSeq;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const isChannelSecret = (v) => {
  try {
    parseSecret(RESUME_SECRET_KIND, v);
    return true;
  } catch {
    return false;
  }
};
const isErrorCode = (v) => typeof v === 'string' && matchesFormat('errorCode', v);
const u32Frame = (kind, value) => {
  const out = Buffer.alloc(5);
  out[0] = kind;
  out.writeUInt32BE(value, 1);
  return out;
};

/**
 * Writes a frame ({ kind, ... } as the engine's ResumableFrame: data { seq, ack, payload: string | Uint8Array }, ack
 * { ack }, resume { lastReceived, secret }, resumed { lastReceived }, noresume, end, refuse { code }) as the bytes of one
 * binary WebSocket message.
 */
export function encodeResumableFrame(frame) {
  switch (frame?.kind) {
    case 'data': {
      if (!isU32(frame.seq) || frame.seq === 0) throw invalidFrame('seq');
      if (!isU32(frame.ack)) throw invalidFrame('ack');
      const text = typeof frame.payload === 'string';
      if (text && LONE_SURROGATE.test(frame.payload)) throw invalidFrame('payload');
      if (!text && !(frame.payload instanceof Uint8Array)) throw invalidFrame('payload');
      const size = text ? Buffer.byteLength(frame.payload, 'utf8') : frame.payload.length;
      if (RESUME_FRAME_BYTES.data + size > RESUME_LIMITS.maxFrameBytes) throw new ResumableChannelError('too_large', 'payload');
      const out = Buffer.allocUnsafe(RESUME_FRAME_BYTES.data + size);
      out[0] = RESUME_FRAME_KINDS.data;
      out[1] = text ? RESUME_DATA_FLAGS.text : 0;
      out.writeUInt32BE(frame.seq, 2);
      out.writeUInt32BE(frame.ack, 6);
      if (text) out.write(frame.payload, RESUME_FRAME_BYTES.data, 'utf8');
      else out.set(frame.payload, RESUME_FRAME_BYTES.data);
      return out;
    }
    case 'ack':
      if (!isU32(frame.ack)) throw invalidFrame('ack');
      return u32Frame(RESUME_FRAME_KINDS.ack, frame.ack);
    case 'resumed':
      if (!isU32(frame.lastReceived)) throw invalidFrame('lastReceived');
      return u32Frame(RESUME_FRAME_KINDS.resumed, frame.lastReceived);
    case 'resume': {
      if (!isU32(frame.lastReceived)) throw invalidFrame('lastReceived');
      if (!isChannelSecret(frame.secret)) throw invalidFrame('secret');
      const out = Buffer.alloc(RESUME_FRAME_BYTES.resume);
      out[0] = RESUME_FRAME_KINDS.resume;
      out.writeUInt32BE(frame.lastReceived, 1);
      out.write(frame.secret, 5, 'latin1');
      return out;
    }
    case 'noresume':
    case 'end':
      return Buffer.from([RESUME_FRAME_KINDS[frame.kind]]);
    case 'refuse':
      if (!isErrorCode(frame.code)) throw invalidFrame('code');
      return Buffer.concat([Buffer.from([RESUME_FRAME_KINDS.refuse]), Buffer.from(frame.code, 'latin1')]);
    default:
      throw invalidFrame('kind');
  }
}

/** Reads one binary WebSocket message of a resumable channel. A resume frame's secret is not enumerable. */
export function decodeResumableFrame(message) {
  if (message.length > RESUME_LIMITS.maxFrameBytes) throw new ResumableChannelError('too_large', '$');
  if (message.length === 0) throw invalidFrame('kind');
  const b = Buffer.from(message.buffer, message.byteOffset, message.length);
  const kind = KIND_NAMES[b[0]];
  const exactly = (n) => {
    if (b.length !== n) throw invalidFrame('length');
  };
  switch (kind) {
    case 'data': {
      if (b.length < RESUME_FRAME_BYTES.data) throw invalidFrame('length');
      const flags = b[1];
      if ((flags & ~RESUME_DATA_FLAGS.text) !== 0) throw invalidFrame('flags');
      const seq = b.readUInt32BE(2);
      if (seq === 0) throw invalidFrame('seq');
      const ack = b.readUInt32BE(6);
      const payload = b.subarray(RESUME_FRAME_BYTES.data);
      if (flags & RESUME_DATA_FLAGS.text) {
        if (!isUtf8(payload)) throw invalidFrame('payload');
        return { kind, seq, ack, payload: payload.toString('utf8') };
      }
      return { kind, seq, ack, payload };
    }
    case 'ack':
      exactly(RESUME_FRAME_BYTES.ack);
      return { kind, ack: b.readUInt32BE(1) };
    case 'resumed':
      exactly(RESUME_FRAME_BYTES.resumed);
      return { kind, lastReceived: b.readUInt32BE(1) };
    case 'resume': {
      exactly(RESUME_FRAME_BYTES.resume);
      const secret = b.toString('latin1', 5);
      if (!isChannelSecret(secret)) throw invalidFrame('secret');
      return Object.defineProperty({ kind, lastReceived: b.readUInt32BE(1) }, 'secret', { value: secret, enumerable: false });
    }
    case 'noresume':
    case 'end':
      exactly(1);
      return { kind };
    case 'refuse': {
      const code = b.toString('latin1', 1);
      if (!isErrorCode(code)) throw invalidFrame('code');
      return { kind, code };
    }
    default:
      throw invalidFrame('kind');
  }
}

/** Whether a resume's secret is the channel's, compared in constant time. */
function channelSecretMatches(expected, given) {
  const digest = (s) => createHash('sha256').update(String(s), 'utf8').digest();
  return timingSafeEqual(digest(expected), digest(given)) && expected.length === given.length;
}

/**
 * One side's bookkeeping of a resumable channel, as the engine's ResumableWindow (the same methods and results, run
 * against protocol/fixtures/resume/window.json): the seq of each data frame it sends, what it keeps until the peer
 * acknowledges it, what it received, when an ack is due, and what to send again after a resume. The machine's side is
 * made with the channel secret and answers resume(); the engine's calls reconnect() and resumed().
 */
export class ResumableWindow {
  #cap;
  #secret;
  #phase = 'open';
  #resumable = true;
  #lastSent = 0;
  #peerAcked = 0;
  #lastReceived = 0;
  #kept = [];
  #keptBytes = 0;
  #pendingAckBytes = 0;
  #ackNow = false;

  constructor({ cap = RESUME_LIMITS.maxUnackedBytesPerChannel, secret } = {}) {
    if (typeof cap !== 'number' || !(cap >= 0)) throw misuse('cap');
    if (secret !== undefined && !isChannelSecret(secret)) throw invalidFrame('secret');
    this.#cap = cap;
    this.#secret = secret;
  }

  /** Gives the next data frame its seq and the ack to carry; keeps it for resume unless that goes over the cap. */
  send(bytes, item) {
    if (this.#phase === 'ended') throw misuse('send');
    this.#checkBytes(bytes, 'send');
    if (this.#lastSent >= RESUME_LIMITS.maxSeq) {
      this.#end();
      throw new ResumableChannelError('too_large', 'seq');
    }
    const seq = ++this.#lastSent;
    const ack = this.#lastReceived;
    this.#pendingAckBytes = 0;
    this.#ackNow = false;
    if (!this.#resumable) return { seq, ack };
    if (this.#keptBytes + bytes > this.#cap) {
      this.#dropKept();
      this.#resumable = false;
      if (this.#phase !== 'open') this.#end();
      return { seq, ack, noresume: true };
    }
    this.#kept.push({ seq, bytes, item });
    this.#keptBytes += bytes;
    return { seq, ack };
  }

  /** A data frame arrived: 'deliver' it, or drop it as a 'duplicate'. Its ack releases what it names. */
  receive(seq, ack, bytes) {
    if (this.#phase !== 'open') throw misuse('receive');
    this.#checkBytes(bytes, 'receive');
    if (!isU32(seq) || seq === 0 || seq > this.#lastReceived + 1) throw this.#fail('seq');
    if (!isU32(ack) || ack > this.#lastSent) throw this.#fail('ack');
    this.#release(ack);
    if (seq <= this.#lastReceived) {
      this.#ackNow = true;
      return 'duplicate';
    }
    this.#lastReceived = seq;
    this.#pendingAckBytes += bytes;
    return 'deliver';
  }

  /** An ack frame arrived. A lower ack than one already had is stale and changes nothing. */
  ack(ack) {
    if (this.#phase !== 'open') throw misuse('ack');
    if (!isU32(ack) || ack > this.#lastSent) throw this.#fail('ack');
    return { releasedBytes: this.#release(ack) };
  }

  /** 'now': send an ack (or a data frame, which carries one) at once; 'soon': within ackDelayMs; 'none'. */
  ackDue() {
    if (this.#phase === 'ended') return 'none';
    if (this.#ackNow || this.#pendingAckBytes >= RESUME_LIMITS.ackAfterBytes) return 'now';
    return this.#pendingAckBytes > 0 ? 'soon' : 'none';
  }

  /** The value of an ack frame about to be sent. */
  takeAck() {
    if (this.#phase === 'ended') throw misuse('takeAck');
    this.#pendingAckBytes = 0;
    this.#ackNow = false;
    return this.#lastReceived;
  }

  /** The connection closed or broke without an end. resume: false when the channel cannot resume (and has ended). */
  drop() {
    if (this.#phase === 'ended') return { resume: false };
    if (!this.#resumable) {
      this.#end();
      return { resume: false };
    }
    this.#phase = 'disconnected';
    return { resume: true };
  }

  /** The engine: a new connection for the resume. */
  reconnect() {
    if (this.#phase !== 'disconnected') throw misuse('reconnect');
    this.#phase = 'resuming';
    this.#pendingAckBytes = 0;
    this.#ackNow = false;
    return { lastReceived: this.#lastReceived };
  }

  /** The engine: the machine's resumed frame. */
  resumed(lastReceived) {
    if (this.#phase === 'open') throw this.#fail('kind');
    if (this.#phase !== 'resuming') throw misuse('resumed');
    if (!isU32(lastReceived) || lastReceived > this.#lastSent || lastReceived < this.#peerAcked) throw this.#fail('lastReceived');
    this.#release(lastReceived);
    this.#phase = 'open';
    return this.#replay();
  }

  /** The machine: the engine's resume frame. The secret first; a refusal changes nothing. */
  resume(lastReceived, secret) {
    if (this.#secret === undefined) throw misuse('resume');
    if (typeof secret !== 'string' || !channelSecretMatches(this.#secret, secret)) throw new ResumableChannelError('resume_refused', 'secret');
    if (this.#phase === 'ended' || !this.#resumable) throw new ResumableChannelError('resume_lost', '$');
    if (this.#phase === 'resuming') throw misuse('resume');
    if (!isU32(lastReceived) || lastReceived > this.#lastSent || lastReceived < this.#peerAcked) throw invalidFrame('lastReceived');
    this.#release(lastReceived);
    this.#phase = 'open';
    this.#pendingAckBytes = 0;
    this.#ackNow = false;
    return { lastReceived: this.#lastReceived, ...this.#replay() };
  }

  /** This side gives up resume. noresume: whether to tell the peer. */
  giveUp() {
    if (this.#phase === 'ended') return { noresume: false };
    const was = this.#resumable;
    this.#dropKept();
    this.#resumable = false;
    if (this.#phase !== 'open') this.#end();
    return { noresume: was };
  }

  /** The peer's noresume frame: it keeps nothing for resume, so neither does this side. */
  peerGaveUp() {
    if (this.#phase !== 'open') throw misuse('noresume');
    const releasedBytes = this.#keptBytes;
    this.#dropKept();
    this.#resumable = false;
    return { releasedBytes };
  }

  /** The channel ended: nothing is kept. */
  end() {
    this.#end();
  }

  /** What the transport kept with a frame, while it is kept. */
  kept(seq) {
    return this.#kept.find((k) => k.seq === seq)?.item;
  }

  state() {
    return {
      phase: this.#phase, resumable: this.#resumable, lastSent: this.#lastSent, peerAcked: this.#peerAcked, lastReceived: this.#lastReceived,
      retainedFrames: this.#kept.length, retainedBytes: this.#keptBytes, pendingAckBytes: this.#pendingAckBytes,
    };
  }

  #checkBytes(bytes, op) {
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0 || bytes > RESUME_LIMITS.maxFrameBytes) throw misuse(op);
  }

  #release(ack) {
    if (ack <= this.#peerAcked) return 0;
    this.#peerAcked = ack;
    let released = 0;
    let n = 0;
    while (n < this.#kept.length && this.#kept[n].seq <= ack) released += this.#kept[n++].bytes;
    this.#kept.splice(0, n);
    this.#keptBytes -= released;
    return released;
  }

  #replay() {
    return { replay: this.#kept.map((k) => k.seq), replayBytes: this.#keptBytes };
  }

  #dropKept() {
    this.#kept = [];
    this.#keptBytes = 0;
  }

  #end() {
    this.#phase = 'ended';
    this.#resumable = false;
    this.#dropKept();
    this.#pendingAckBytes = 0;
    this.#ackNow = false;
  }

  #fail(field) {
    this.#end();
    return invalidFrame(field);
  }
}

/** A resumed connection whose first frame (the worker's resume) has not come within this is closed. */
const RESUME_FIRST_FRAME_MS = 10_000;
/** The close code after a refuse frame: the code's own where it has one, 1000 otherwise. */
const refuseClose = (code) => CONTROL_ERRORS[code]?.close ?? 1000;

/**
 * The machine's side of one channel that runs with resumable-channel, in frames: it hands each data frame's message to
 * the runner once (a duplicate is dropped and acknowledged), sends the runner's answers as data frames it keeps until
 * the worker acknowledges them (also while the channel is down: they go out after the resume), and acknowledges what it
 * received within ackDelayMs. A connection that resumes the channel must bring the worker's resume frame first, within
 * RESUME_FIRST_FRAME_MS: the secret is checked, then lastReceived; a refusal closes that connection only. On a resume
 * it accepts it answers resumed and sends again every frame above the worker's lastReceived. `ended` once either side
 * sent end or refuse, the machine gave up, or its window passed.
 */
class FramedChannel {
  ended = false;
  #window;
  #conn;
  #runner;
  #clock;
  #onEnd;
  #ackTimer;

  constructor({ secret, runner, clock, onEnd }) {
    this.#window = new ResumableWindow({ secret });
    this.#runner = runner;
    this.#clock = clock;
    this.#onEnd = onEnd;
  }

  /** The first connection of the channel: frames flow at once. */
  serve(conn) {
    this.#conn = conn;
    this.#listen(conn);
  }

  /** A connection that resumes the channel; accepted() runs when its resume frame is accepted, before resumed is sent. */
  offerResume(conn, accepted) {
    this.#listen(conn, accepted);
  }

  /** The connection serving the channel dropped. Whether the channel can resume (false: it has ended). */
  drop() {
    this.#clock.clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
    this.#conn = undefined;
    if (this.ended) return false;
    if (!this.#window.drop().resume) this.ended = true;
    return !this.ended;
  }

  /** The channel is over (the window passed, or the machine let it go): nothing is kept. */
  end() {
    this.#clock.clearTimeout(this.#ackTimer);
    this.#window.end();
    this.ended = true;
  }

  /** Sends one message of the runner as a data frame, kept until acknowledged; while the channel is down, only kept. */
  send(text) {
    if (this.ended) return;
    const kept = {};
    const { seq, ack, noresume } = this.#window.send(RESUME_FRAME_BYTES.data + Buffer.byteLength(text, 'utf8'), kept);
    if (noresume) this.#write(encodeResumableFrame({ kind: 'noresume' }));
    kept.bytes = encodeResumableFrame({ kind: 'data', seq, ack, payload: text });
    this.#clock.clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
    this.#write(kept.bytes);
  }

  #write(bytes) {
    if (this.#conn && !this.#conn.closed) this.#conn.sendBinary(bytes);
  }

  #listen(conn, accepted) {
    let awaitingResume = accepted !== undefined;
    let firstFrame;
    if (awaitingResume) {
      firstFrame = this.#clock.setTimeout(() => conn.close(1000, ''), RESUME_FIRST_FRAME_MS);
      firstFrame?.unref?.();
    }
    conn.on('close', () => this.#clock.clearTimeout(firstFrame));
    // A text message on a resumable channel breaks it.
    conn.on('text', () => this.#refuse(conn, 'invalid_message'));
    conn.on('binary', (bytes) => {
      let frame;
      try {
        frame = decodeResumableFrame(bytes);
      } catch (e) {
        this.#refuse(conn, e.code);
        return;
      }
      if (awaitingResume) {
        awaitingResume = false;
        this.#clock.clearTimeout(firstFrame);
        this.#resume(conn, frame, accepted);
        return;
      }
      if (conn === this.#conn) this.#frame(conn, frame, bytes.length);
    });
  }

  #resume(conn, frame, accepted) {
    if (frame.kind !== 'resume') {
      this.#refuse(conn, 'invalid_message');
      return;
    }
    let r;
    try {
      r = this.#window.resume(frame.lastReceived, frame.secret);
    } catch (e) {
      // A refused resume changes nothing: the earlier connection, if open, goes on; the hold goes on otherwise.
      this.#refuse(conn, e.code === 'invalid_state' ? 'invalid_message' : e.code);
      return;
    }
    this.#conn = conn;
    accepted();
    this.#write(encodeResumableFrame({ kind: 'resumed', lastReceived: r.lastReceived }));
    for (const seq of r.replay) this.#write(this.#window.kept(seq).bytes);
  }

  #frame(conn, frame, size) {
    try {
      switch (frame.kind) {
        case 'data':
          if (this.#window.receive(frame.seq, frame.ack, size) === 'deliver' && typeof frame.payload === 'string') {
            this.#runner.handle(frame.payload).then((reply) => {
              if (reply !== undefined) this.send(reply);
            });
          }
          this.#ackSoon();
          return;
        case 'ack':
          this.#window.ack(frame.ack);
          return;
        case 'noresume':
          this.#window.peerGaveUp();
          return;
        case 'end':
        case 'refuse':
          // The worker ended the channel (or refused): nothing resumes it.
          this.end();
          conn.close(1000, '');
          this.#onEnd();
          return;
        default:
          // resume and resumed only open a resumed connection.
          throw invalidFrame('kind');
      }
    } catch (e) {
      this.#refuse(conn, e.code === 'too_large' ? 'too_large' : 'invalid_message');
    }
  }

  #ackSoon() {
    const due = this.#window.ackDue();
    if (due === 'now') {
      this.#sendAck();
      return;
    }
    if (due !== 'soon' || this.#ackTimer !== undefined) return;
    this.#ackTimer = this.#clock.setTimeout(() => {
      this.#ackTimer = undefined;
      if (this.#window.ackDue() !== 'none') this.#sendAck();
    }, RESUME_LIMITS.ackDelayMs);
    this.#ackTimer?.unref?.();
  }

  #sendAck() {
    if (!this.#conn || this.#conn.closed || this.ended) return;
    this.#write(encodeResumableFrame({ kind: 'ack', ack: this.#window.takeAck() }));
  }

  /** Sends refuse with the code and closes the connection; on the connection serving the channel, the channel ends. */
  #refuse(conn, code) {
    const known = code === 'too_large' || code === 'resume_refused' || code === 'resume_lost' ? code : 'invalid_message';
    if (!conn.closed) conn.sendBinary(encodeResumableFrame({ kind: 'refuse', code: known }));
    conn.close(refuseClose(known), '');
    if (conn !== this.#conn || this.ended) return;
    this.end();
    this.#onEnd();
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
 * monotonic clock and timers (SYSTEM_CLOCK; tests pass a fake one). `frames: true` makes it speak the frames of a
 * channel whose `open` agreed resumable-channel (FramedChannel); without it, such a channel carries text as in version 1.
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
  /** With `frames`: the FramedChannel of the resumable channel the machine holds. */
  #framed;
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
    resumeWindowMs = RESUME_LIMITS.defaultResumeWindowMs, frames = false, runner, tls = {}, reconnectDelay, random = Math.random, clock = {},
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
    this.frames = frames;
    this.random = random;
    this.clock = { ...SYSTEM_CLOCK, ...clock };
    this.#gate = new ChannelGate({ perMinute: maxChannelAttempts, now: () => this.clock.now() });
    this.runner = runner instanceof InProcessRunner ? runner : new InProcessRunner(runner);
    this.runner.onChange = () => this.#heartbeatSoon();
    this.tls = tls;
    /**
     * (action, attempt, retryAfterSeconds) => ms: the wait before the next attempt (tests make it short). action
     * 'leader' is the leader backoff (leaderBackoffMs), with the attempt count of its row.
     */
    this.reconnectDelay = reconnectDelay ?? ((action, attempt, retryAfterSeconds) => (action === 'leader'
      ? leaderBackoffMs({ attempt, retryAfterSeconds, random: this.random() })
      : reconnectDelayMs({ action, attempt, retryAfterSeconds, random: this.random() })));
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
    // The row of not_leader answers: when its first came (on the clock), and the leader backoff's attempt in it.
    let leaderSince;
    let leaderAttempt = 0;
    const endRow = () => {
      leaderSince = undefined;
      leaderAttempt = 0;
    };
    const next = (refused) => {
      if (this.stopped) return;
      // The backoff starts again only after a leg that stayed authenticated for stableAfterMs.
      if (refused.stableFor !== undefined && refused.stableFor >= this.stableAfterMs) attempt = 0;
      // A revoked message after the auth parks the machine (it then closes the leg itself). Otherwise a close the
      // machine sent itself is never an input: it backs off and connects again.
      const action = refused.revoked ? 'parked' : refused.sentByMachine ? reconnectAction({ side: 'machine' }) : reconnectAction({
        side: 'machine', code: refused.reason || undefined, closeCode: refused.code, status: refused.status, authSent: refused.authSent === true,
      });
      // The leader is elsewhere: refused 503 not_leader, or closed 1012 not_leader (or 1012 without a code the table
      // knows). Such a retry waits by the leader backoff while the row is younger than leaderSearchMs, and does not
      // raise the attempt count; any other end of a leg ends the row.
      const notLeader = action === 'retry' && !refused.revoked && !refused.sentByMachine && (refused.status !== undefined
        ? refused.status === 503 && refused.reason === 'not_leader'
        : refused.reason === 'not_leader' || (refused.code === CONTROL_ERRORS.not_leader.close && !Object.hasOwn(CONTROL_ERRORS, refused.reason ?? '')));
      if (notLeader) leaderSince ??= this.clock.now();
      else endRow();
      const leader = notLeader && this.clock.now() - leaderSince < CONTROL_LIMITS.leaderSearchMs;
      const delayMs = leader
        ? this.reconnectDelay('leader', leaderAttempt, refused.retryAfterSeconds)
        : this.reconnectDelay(action, attempt, refused.retryAfterSeconds);
      if (action === 'parked') {
        const at = this.clock.now();
        this.parked = { code: refused.revoked ? 'machine_revoked' : refused.reason || `close ${refused.code}`, at, nextAt: at + delayMs };
        this.emit('parked', this.parked);
      }
      this.emit('reconnecting', leader ? { action, delayMs, attempt: leaderAttempt, leader: true } : { action, delayMs, attempt });
      if (leader) leaderAttempt++;
      else attempt++;
      this.#reconnectTimer = this.clock.setTimeout(go, delayMs);
    };
    const go = () => {
      if (this.stopped) return;
      this.connect(baseUrl).then(
        () => {
          // A welcome ends a row of not_leader.
          endRow();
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
          this.#openChannel(m.channel, m.nonce, { resumable: offer.resumable, secret: offer.channelSecret }).catch((e) => this.emit('channelError', e));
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

  /**
   * The data channel's connection. An answer 503 (not_leader: the connection reached the replica that does not lead)
   * is tried again on a new connection after notLeaderAgainMs, while the next attempt starts within openTimeoutMs of the
   * open (or the resume) and the machine leg that asked is up; Retry-After is not waited for. Emits `dataOpenRetry`
   * ({ channel, status, waitMs, attempt }) before each wait. Any other refusal or failure rejects at once.
   */
  async #dialChannel(channel, authorization) {
    const { clock } = this;
    const leg = this.#leg;
    const started = clock.now();
    const legGone = () => this.stopped !== undefined || this.#leg !== leg || leg.closed;
    for (let attempt = 1; ; attempt++) {
      try {
        const { conn } = await openWebSocket(new URL(dataPath(channel), this.#baseUrl).href, {
          headers: { Authorization: authorization },
          tls: this.tls,
          maxMessageBytes: CONTROL_LIMITS.maxDataMessageBytes,
          // A refusal that never ends must not keep #opening set: every later open would be ignored.
          handshakeTimeoutMs: this.connectTimeoutMs,
        });
        return conn;
      } catch (e) {
        if (!(e instanceof UpgradeRefusedError) || !Number.isInteger(e.status) || e.status < 100 || e.status > 599) throw e;
        const elapsedMs = Math.max(0, Math.floor(clock.now() - started));
        const waitMs = notLeaderAgainMs({ status: e.status, elapsedMs, limitMs: CONTROL_LIMITS.openTimeoutMs, random: this.random() });
        if (waitMs === null || legGone()) throw e;
        this.emit('dataOpenRetry', { channel, status: e.status, waitMs, attempt });
        await new Promise((resolve) => clock.setTimeout(resolve, waitMs));
        if (legGone()) throw e;
      }
    }
  }

  async #openChannel(channel, nonce, { resumable = false, resume = false, secret } = {}) {
    this.#opening = true;
    let conn;
    try {
      const signature = signText(this.privateKey, signedText('data', { audience: this.#audience, machineId: this.machineId, channel, nonce }));
      conn = await this.#dialChannel(channel, dataAuthorization(this.machineId, signature));
    } finally {
      this.#opening = false;
    }
    if (!this.connected || (resume && this.channel !== channel)) {
      conn.destroy();
      return;
    }
    if (this.frames && (resume ? this.#framed !== undefined : resumable)) {
      this.#openFramed(conn, channel, { resume, secret });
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

  /**
   * With `frames`: a resumable channel's first connection is served in frames at once; a connection that resumes it
   * serves it only once its resume frame is accepted (then an earlier connection still open is closed). A refused one
   * changes nothing.
   */
  #openFramed(conn, channel, { resume, secret }) {
    if (!resume) {
      this.#framed = new FramedChannel({ secret, runner: this.runner, clock: this.clock, onEnd: () => this.#release(channel) });
      this.channel = channel;
      this.#resumable.add(channel);
      this.#adoptFramed(conn, channel);
      this.#framed.serve(conn);
      conn.start();
      this.emit('channel', channel);
      this.#heartbeatSoon();
      return;
    }
    this.#framed.offerResume(conn, () => {
      this.clock.clearTimeout(this.#holdTimer);
      const earlier = this.#dataConn;
      this.#adoptFramed(conn, channel);
      earlier?.destroy();
      this.emit('resumed', channel);
      this.#heartbeatSoon();
    });
    conn.start();
  }

  /** The connection serves the channel: when it drops (no end or refuse before it), the channel is held for a resume. */
  #adoptFramed(conn, channel) {
    this.#dataConn = conn;
    const framed = this.#framed;
    conn.on('close', () => {
      if (this.#dataConn !== conn) return;
      this.#dataConn = undefined;
      if (framed.drop() && !this.stopped && this.channel === channel) {
        this.#hold(channel);
        return;
      }
      this.#release(channel);
    });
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
    this.#framed?.end();
    this.#framed = undefined;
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
