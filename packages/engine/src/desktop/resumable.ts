// The resumable data channel of rpa-control/1 (docs/reference/rpa-control-protocol.md, Resumable data channel): the
// frames, the offer RPA Control makes in `open` and `ready`, the ack and replay bookkeeping of one side as a state
// machine, the engine's per-process budget and its resume backoff. No sockets and no timers: the transport that uses
// them (control-client.ts: reconnecting with resume=<channel>, writing frames under the budget) is built on top.
//
// Copies of this contract exist on purpose: this one (the engine is private, is bundled into the node package and runs
// this typed copy itself), RPA Control's
// constants (images/control/protocol/resumable.mjs: RPA Control only relays the frames) and the RPA Supervisor's
// (desktop/runner/src/Rpa.Supervisor.Core/Control/ResumableFrames.cs: C#). Each checks itself against
// images/control/protocol/fixtures/resume. A change goes to the document, the fixtures and all copies together. An
// error names the code and the first field that is wrong, never a value that was given (it could be the secret).

import { isUtf8 } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';
import { CONTROL_LIMITS, matchesControlFormat, parseControlSecret } from './control-protocol.js';

/** The feature token by which a machine (heartbeat), a worker (X-RPA-Features) and RPA Control (channelFeatures) agree. */
export const RESUME_FEATURE = 'resumable-channel';

/** On the worker's connect request: the features the worker supports, comma separated. */
export const RESUME_HEADERS = Object.freeze({ features: 'X-RPA-Features' });

/** The query parameter of the worker leg that resumes a channel: resume=<channel id>. */
export const RESUME_QUERY = Object.freeze({ resume: 'resume' });

/** The fields RPA Control adds to `open` (to the machine) and `ready` (to the worker). */
export const RESUME_FIELDS = Object.freeze({ channelFeatures: 'channelFeatures', channelSecret: 'channelSecret' });

/** The kind of secret (rpa-control/1, Secrets) the channel secret is. */
export const RESUME_SECRET_KIND = 'channelSecret';

/** The first byte of every frame. */
export const RESUME_FRAME_KINDS = Object.freeze({ data: 1, ack: 2, resume: 3, resumed: 4, noresume: 5, end: 6, refuse: 7 });

/** The size of each frame (data: its header; refuse has a code of 1 to 64 bytes after its kind). */
export const RESUME_FRAME_BYTES = Object.freeze({ data: 10, ack: 5, resume: 55, resumed: 5, noresume: 1, end: 1 });

/** The flags byte of a data frame: bit 0 says the message it carries is text (UTF-8); the other bits are zero. */
export const RESUME_DATA_FLAGS = Object.freeze({ text: 1 });

export const RESUME_LIMITS = Object.freeze({
  /** A frame is one data channel message: at most rpa-control/1's maxDataMessageBytes, its header included. */
  maxFrameBytes: 75_497_472,
  /** Sequence numbers and acks are unsigned 32-bit; seq counts from 1. */
  maxSeq: 4_294_967_295,
  /** What one side keeps for the other until acknowledged (file answers included); over it the channel gives up resume. */
  maxUnackedBytesPerChannel: 83_886_080,
  /** The engine's budget per process: kept frames plus bytes queued on its sockets, with write backpressure. */
  engineBudgetBytes: 268_435_456,
  /** Received and not yet acknowledged: from this many bytes an ack is due at once ... */
  ackAfterBytes: 1_048_576,
  /** ... and otherwise within this long. */
  ackDelayMs: 1_000,
  /**
   * The window is the runner's hold on the run, not a time from the drop: the run's lease counted from the last
   * message of the run delivered to the runner or answered by it (the machine decides, by its run watch). Before
   * run.begin names a lease, the window ends this long after open (also the default lease through RPA Control).
   */
  defaultResumeWindowMs: 60_000,
  /** The runner's longest lease (so the longest window), and the longest RPA Control keeps a dropped channel's record. */
  maxResumeWindowMs: 600_000,
  /** The engine's resume attempts back off with full jitter from this ... */
  resumeBackoffInitialMs: 500,
  /** ... to this. */
  resumeBackoffMaxMs: 5_000,
});

/** The error codes this feature adds to rpa-control/1. frame: sent in a refuse frame on the channel itself. */
export const RESUME_ERRORS = Object.freeze({
  channel_unknown: Object.freeze({ http: 404, close: 4440, frame: false, sender: 'service', worker: 'stop' }),
  resume_refused: Object.freeze({ http: null, close: null, frame: true, sender: 'machine', worker: 'stop' }),
  resume_lost: Object.freeze({ http: null, close: null, frame: true, sender: 'machine', worker: 'stop' }),
});

/**
 * invalid_message and too_large are rpa-control/1's; invalid_state is a call the transport must not make (a bug, never
 * a code on the wire).
 */
export type ResumeErrorCode = keyof typeof RESUME_ERRORS | 'invalid_message' | 'too_large' | 'invalid_state';

export class ResumableChannelError extends Error {
  constructor(public readonly code: ResumeErrorCode, public readonly field: string) {
    super(`${code}: ${field === '$' ? 'the frame' : field} is not valid on a resumable channel`);
    this.name = 'ResumableChannelError';
  }
}

const invalid = (field: string) => new ResumableChannelError('invalid_message', field);
const misuse = (op: string) => new ResumableChannelError('invalid_state', op);

// ---- frames

/**
 * A frame. A data frame's payload is the message it carries: a string for a text message, bytes for a binary one. The
 * resume frame's secret is readable by name but not enumerable, so printing or serialising a frame does not show it.
 */
export type ResumableFrame =
  | { kind: 'data'; seq: number; ack: number; payload: string | Uint8Array }
  | { kind: 'ack'; ack: number }
  | { kind: 'resume'; lastReceived: number; secret: string }
  | { kind: 'resumed'; lastReceived: number }
  | { kind: 'noresume' }
  | { kind: 'end' }
  | { kind: 'refuse'; code: string };

const KIND_NAMES = Object.fromEntries(Object.entries(RESUME_FRAME_KINDS).map(([name, n]) => [n, name])) as Record<number, ResumableFrame['kind']>;

const isU32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= RESUME_LIMITS.maxSeq;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const isChannelSecret = (v: unknown): v is string => {
  try {
    parseControlSecret(RESUME_SECRET_KIND, v);
    return true;
  } catch {
    return false;
  }
};
const isCode = (v: unknown): v is string => typeof v === 'string' && matchesControlFormat('errorCode', v);

function withSecret<T extends object>(obj: T, name: string, secret: string): T {
  Object.defineProperty(obj, name, { value: secret, enumerable: false });
  return obj;
}

/** Writes a frame as the bytes of one binary WebSocket message. */
export function encodeResumableFrame(frame: ResumableFrame): Buffer {
  switch (frame?.kind) {
    case 'data': {
      if (!isU32(frame.seq) || frame.seq === 0) throw invalid('seq');
      if (!isU32(frame.ack)) throw invalid('ack');
      const text = typeof frame.payload === 'string';
      if (text && LONE_SURROGATE.test(frame.payload as string)) throw invalid('payload');
      if (!text && !(frame.payload instanceof Uint8Array)) throw invalid('payload');
      const size = text ? Buffer.byteLength(frame.payload as string, 'utf8') : (frame.payload as Uint8Array).length;
      if (RESUME_FRAME_BYTES.data + size > RESUME_LIMITS.maxFrameBytes) throw new ResumableChannelError('too_large', 'payload');
      const out = Buffer.allocUnsafe(RESUME_FRAME_BYTES.data + size);
      out[0] = RESUME_FRAME_KINDS.data;
      out[1] = text ? RESUME_DATA_FLAGS.text : 0;
      out.writeUInt32BE(frame.seq, 2);
      out.writeUInt32BE(frame.ack, 6);
      if (text) out.write(frame.payload as string, RESUME_FRAME_BYTES.data, 'utf8');
      else out.set(frame.payload as Uint8Array, RESUME_FRAME_BYTES.data);
      return out;
    }
    case 'ack':
      if (!isU32(frame.ack)) throw invalid('ack');
      return u32Frame(RESUME_FRAME_KINDS.ack, frame.ack);
    case 'resumed':
      if (!isU32(frame.lastReceived)) throw invalid('lastReceived');
      return u32Frame(RESUME_FRAME_KINDS.resumed, frame.lastReceived);
    case 'resume': {
      if (!isU32(frame.lastReceived)) throw invalid('lastReceived');
      if (!isChannelSecret(frame.secret)) throw invalid('secret');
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
      if (!isCode(frame.code)) throw invalid('code');
      return Buffer.concat([Buffer.from([RESUME_FRAME_KINDS.refuse]), Buffer.from(frame.code, 'latin1')]);
    default:
      throw invalid('kind');
  }
}

function u32Frame(kind: number, value: number): Buffer {
  const out = Buffer.alloc(5);
  out[0] = kind;
  out.writeUInt32BE(value, 1);
  return out;
}

/**
 * Reads one binary WebSocket message of a resumable channel. A binary payload is a view of the message (not a copy); a
 * text payload is decoded once, with any byte order mark kept as it came.
 */
export function decodeResumableFrame(message: Uint8Array): ResumableFrame {
  if (message.length > RESUME_LIMITS.maxFrameBytes) throw new ResumableChannelError('too_large', '$');
  if (message.length === 0) throw invalid('kind');
  const b = Buffer.from(message.buffer, message.byteOffset, message.length);
  const kind = KIND_NAMES[b[0]!];
  const exactly = (n: number) => {
    if (b.length !== n) throw invalid('length');
  };
  switch (kind) {
    case 'data': {
      if (b.length < RESUME_FRAME_BYTES.data) throw invalid('length');
      const flags = b[1]!;
      if ((flags & ~RESUME_DATA_FLAGS.text) !== 0) throw invalid('flags');
      const seq = b.readUInt32BE(2);
      if (seq === 0) throw invalid('seq');
      const ack = b.readUInt32BE(6);
      const payload = b.subarray(RESUME_FRAME_BYTES.data);
      if (flags & RESUME_DATA_FLAGS.text) {
        if (!isUtf8(payload)) throw invalid('payload');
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
      if (!isChannelSecret(secret)) throw invalid('secret');
      return withSecret({ kind, lastReceived: b.readUInt32BE(1) } as ResumableFrame, 'secret', secret);
    }
    case 'noresume':
    case 'end':
      exactly(1);
      return { kind };
    case 'refuse': {
      const code = b.toString('latin1', 1);
      if (!isCode(code)) throw invalid('code');
      return { kind, code };
    }
    default:
      throw invalid('kind');
  }
}

// ---- the offer in open and ready

/** What RPA Control says about a channel. channelSecret is readable by name but not enumerable. */
export interface ChannelOffer { channelFeatures: string[]; resumable: boolean; channelSecret?: string }

/**
 * Reads channelFeatures and channelSecret from an `open` (the machine) or `ready` (the worker) message that has already
 * parsed as rpa-control/1 says. A message without channelFeatures offers a channel as version 1 has it. `resume`: the
 * ready that answers a resume, which names the resumable channel and never carries the secret.
 */
export function parseChannelOffer(message: Record<string, unknown>, options: { resume?: boolean } = {}): ChannelOffer {
  let channelFeatures: string[] = [];
  if (Object.hasOwn(message, RESUME_FIELDS.channelFeatures)) {
    const v = message[RESUME_FIELDS.channelFeatures];
    if (!Array.isArray(v) || v.length > CONTROL_LIMITS.maxFeatures || !v.every((t) => typeof t === 'string' && matchesControlFormat('feature', t))) {
      throw invalid(RESUME_FIELDS.channelFeatures);
    }
    channelFeatures = [...(v as string[])];
  }
  const resumable = channelFeatures.includes(RESUME_FEATURE);
  if (options.resume && !resumable) throw invalid(RESUME_FIELDS.channelFeatures);
  const hasSecret = Object.hasOwn(message, RESUME_FIELDS.channelSecret);
  if (options.resume || !resumable) {
    if (hasSecret) throw invalid(RESUME_FIELDS.channelSecret);
    return { channelFeatures, resumable };
  }
  const secret = message[RESUME_FIELDS.channelSecret];
  if (!isChannelSecret(secret)) throw invalid(RESUME_FIELDS.channelSecret);
  return withSecret({ channelFeatures, resumable } as ChannelOffer, 'channelSecret', secret);
}

/** The header by which a worker announces the features it supports on its connect request. */
export function resumeFeaturesHeader(features: readonly string[]): Record<string, string> {
  if (features.length > CONTROL_LIMITS.maxFeatures || !features.every((t) => matchesControlFormat('feature', t))) throw invalid('features');
  return { [RESUME_HEADERS.features]: features.join(',') };
}

/** Whether a resume's secret is the channel's, compared in constant time. */
export function channelSecretMatches(expected: string, given: string): boolean {
  const digest = (s: string) => createHash('sha256').update(String(s), 'utf8').digest();
  return timingSafeEqual(digest(expected), digest(given)) && expected.length === given.length;
}

// ---- the window

/**
 * open: connected, frames flow. disconnected: the connection dropped and the channel waits for a resume. resuming: the
 * engine sent its resume and waits for resumed. ended: no more frames, nothing kept.
 */
export type ResumePhase = 'open' | 'disconnected' | 'resuming' | 'ended';

export interface ResumableWindowState {
  phase: ResumePhase;
  /** Whether the channel can still resume: false once either side gave up (or the channel ended). */
  resumable: boolean;
  /** The highest seq this side has given a frame (sent, or kept to send after a resume). */
  lastSent: number;
  /** The highest seq the peer acknowledged. */
  peerAcked: number;
  /** The highest seq received in order. */
  lastReceived: number;
  retainedFrames: number;
  retainedBytes: number;
  /** Bytes received since this side last told the peer what it received. */
  pendingAckBytes: number;
}

export type AckDue = 'none' | 'soon' | 'now';

interface Kept<T> { seq: number; bytes: number; item: T | undefined }

/**
 * One side's bookkeeping of a resumable channel: the seq it gives each data frame it sends, what it keeps until the
 * peer acknowledges it, what it received, when an ack is due, and what to send again after a resume. Sizes are the
 * frames' sizes in bytes; `item` is whatever the transport keeps to send a frame again (its bytes, say).
 *
 * The engine: drop() when its connection closes or breaks; reconnect() gives lastReceived for its resume frame;
 * resumed() on the machine's resumed frame gives the frames to send again. The machine: constructed with the channel
 * secret; drop() likewise; resume() on the engine's resume frame checks the secret and gives lastReceived for its
 * resumed frame and the frames to send again. A refused resume changes nothing; any other refusal ends the window.
 */
export class ResumableWindow<T = unknown> {
  readonly #cap: number;
  readonly #secret: string | undefined;
  #phase: ResumePhase = 'open';
  #resumable = true;
  #lastSent = 0;
  #peerAcked = 0;
  #lastReceived = 0;
  #kept: Kept<T>[] = [];
  #keptBytes = 0;
  #pendingAckBytes = 0;
  #ackNow = false;

  constructor(options: { cap?: number; secret?: string } = {}) {
    const cap = options.cap ?? RESUME_LIMITS.maxUnackedBytesPerChannel;
    if (typeof cap !== 'number' || !(cap >= 0)) throw misuse('cap');
    if (options.secret !== undefined && !isChannelSecret(options.secret)) throw invalid('secret');
    this.#cap = cap;
    this.#secret = options.secret;
  }

  /** Gives the next data frame its seq and the ack to carry; keeps it for resume unless that goes over the cap. */
  send(bytes: number, item?: T): { seq: number; ack: number; noresume?: true } {
    if (this.#phase === 'ended') throw misuse('send');
    this.#checkBytes(bytes, 'send');
    if (this.#lastSent >= RESUME_LIMITS.maxSeq) {
      // About 4.3 billion frames on one channel: no run lives that long, but the count must not wrap.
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
      // Over the cap while not connected: what was kept is gone, so the channel cannot go on.
      if (this.#phase !== 'open') this.#end();
      return { seq, ack, noresume: true };
    }
    this.#kept.push({ seq, bytes, item });
    this.#keptBytes += bytes;
    return { seq, ack };
  }

  /** A data frame arrived: deliver it, or drop it as a duplicate. Its ack releases what it names. */
  receive(seq: number, ack: number, bytes: number): 'deliver' | 'duplicate' {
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
  ack(ack: number): { releasedBytes: number } {
    if (this.#phase !== 'open') throw misuse('ack');
    if (!isU32(ack) || ack > this.#lastSent) throw this.#fail('ack');
    return { releasedBytes: this.#release(ack) };
  }

  /** now: send an ack (or a data frame, which carries one) at once; soon: within ackDelayMs. */
  ackDue(): AckDue {
    if (this.#phase === 'ended') return 'none';
    if (this.#ackNow || this.#pendingAckBytes >= RESUME_LIMITS.ackAfterBytes) return 'now';
    return this.#pendingAckBytes > 0 ? 'soon' : 'none';
  }

  /** The value of an ack frame about to be sent. */
  takeAck(): number {
    if (this.#phase === 'ended') throw misuse('takeAck');
    this.#pendingAckBytes = 0;
    this.#ackNow = false;
    return this.#lastReceived;
  }

  /** The connection closed or broke without an end. resume: false when the channel cannot resume (and has ended). */
  drop(): { resume: boolean } {
    if (this.#phase === 'ended') return { resume: false };
    if (!this.#resumable) {
      this.#end();
      return { resume: false };
    }
    this.#phase = 'disconnected';
    return { resume: true };
  }

  /** The engine: a new connection for the resume. lastReceived goes into its resume frame. */
  reconnect(): { lastReceived: number } {
    if (this.#phase !== 'disconnected') throw misuse('reconnect');
    this.#phase = 'resuming';
    this.#pendingAckBytes = 0;
    this.#ackNow = false;
    return { lastReceived: this.#lastReceived };
  }

  /** The engine: the machine's resumed frame. Returns the seqs to send again, in order. */
  resumed(lastReceived: number): { replay: number[]; replayBytes: number } {
    if (this.#phase === 'open') throw this.#fail('kind');
    if (this.#phase !== 'resuming') throw misuse('resumed');
    if (!isU32(lastReceived) || lastReceived > this.#lastSent || lastReceived < this.#peerAcked) throw this.#fail('lastReceived');
    this.#release(lastReceived);
    this.#phase = 'open';
    return this.#replay();
  }

  /**
   * The machine: the engine's resume frame on a new connection. The secret is checked first; a refusal changes nothing
   * (the connection it came on is refused, an older one is kept). On success the new connection replaces the old one.
   */
  resume(lastReceived: number, secret: string): { lastReceived: number; replay: number[]; replayBytes: number } {
    if (this.#secret === undefined) throw misuse('resume');
    if (typeof secret !== 'string' || !channelSecretMatches(this.#secret, secret)) throw new ResumableChannelError('resume_refused', 'secret');
    if (this.#phase === 'ended' || !this.#resumable) throw new ResumableChannelError('resume_lost', '$');
    if (this.#phase === 'resuming') throw misuse('resume');
    if (!isU32(lastReceived) || lastReceived > this.#lastSent || lastReceived < this.#peerAcked) throw invalid('lastReceived');
    this.#release(lastReceived);
    this.#phase = 'open';
    this.#pendingAckBytes = 0;
    this.#ackNow = false;
    return { lastReceived: this.#lastReceived, ...this.#replay() };
  }

  /** This side gives up resume (the engine over its budget). noresume: whether to tell the peer. */
  giveUp(): { noresume: boolean } {
    if (this.#phase === 'ended') return { noresume: false };
    const was = this.#resumable;
    this.#dropKept();
    this.#resumable = false;
    if (this.#phase !== 'open') this.#end();
    return { noresume: was };
  }

  /** The peer's noresume frame: it keeps nothing for resume, so neither does this side. */
  peerGaveUp(): { releasedBytes: number } {
    if (this.#phase !== 'open') throw misuse('noresume');
    const releasedBytes = this.#keptBytes;
    this.#dropKept();
    this.#resumable = false;
    return { releasedBytes };
  }

  /** The channel ended (an end or refuse frame either way, or the window passed): nothing is kept. */
  end(): void {
    this.#end();
  }

  /** What the transport kept with a frame, while it is kept. */
  kept(seq: number): T | undefined {
    return this.#kept.find((k) => k.seq === seq)?.item;
  }

  state(): ResumableWindowState {
    return {
      phase: this.#phase, resumable: this.#resumable, lastSent: this.#lastSent, peerAcked: this.#peerAcked, lastReceived: this.#lastReceived,
      retainedFrames: this.#kept.length, retainedBytes: this.#keptBytes, pendingAckBytes: this.#pendingAckBytes,
    };
  }

  #checkBytes(bytes: number, op: string): void {
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0 || bytes > RESUME_LIMITS.maxFrameBytes) throw misuse(op);
  }

  #release(ack: number): number {
    if (ack <= this.#peerAcked) return 0;
    this.#peerAcked = ack;
    let released = 0;
    let n = 0;
    while (n < this.#kept.length && this.#kept[n]!.seq <= ack) released += this.#kept[n++]!.bytes;
    this.#kept.splice(0, n);
    this.#keptBytes -= released;
    return released;
  }

  #replay(): { replay: number[]; replayBytes: number } {
    return { replay: this.#kept.map((k) => k.seq), replayBytes: this.#keptBytes };
  }

  #dropKept(): void {
    this.#kept = [];
    this.#keptBytes = 0;
  }

  #end(): void {
    this.#phase = 'ended';
    this.#resumable = false;
    this.#dropKept();
    this.#pendingAckBytes = 0;
    this.#ackNow = false;
  }

  /** A frame that breaks the rules: the channel ends. */
  #fail(field: string): ResumableChannelError {
    this.#end();
    return invalid(field);
  }
}

// ---- the engine's resume backoff

/** A worker's resume attempts that retry: these codes, a standard close code, or no answer at all. */
export const RESUME_RETRY_CODES: readonly string[] = Object.freeze(['not_leader', 'rate_limited', 'internal_error']);

/**
 * The wait before the next resume attempt: full jitter between 0 and min(resumeBackoffMaxMs, resumeBackoffInitialMs *
 * 2^attempt), whole milliseconds rounded down, attempt counting from 0; a Retry-After (whole seconds, already read as at
 * most rpa-control/1's maxRetryAfterSeconds) is the floor.
 */
export function resumeBackoffMs({ attempt, random, retryAfterSeconds }: { attempt: number; random: number; retryAfterSeconds?: number }): number {
  if (!Number.isInteger(attempt) || attempt < 0) throw misuse('attempt');
  if (typeof random !== 'number' || !(random >= 0 && random < 1)) throw misuse('random');
  const cap = Math.min(RESUME_LIMITS.resumeBackoffMaxMs, RESUME_LIMITS.resumeBackoffInitialMs * 2 ** Math.min(attempt, 30));
  const floor = Number.isInteger(retryAfterSeconds) && retryAfterSeconds! > 0 ? retryAfterSeconds! * 1000 : 0;
  return Math.max(Math.floor(random * cap), floor);
}

// ---- the engine's budget

/**
 * One frame's claim on the budget: counted while it is kept for resume or queued on a socket (not sent yet), once
 * however many of those hold it.
 */
export class ResumeCharge {
  #kept = false;
  #queued = 0;
  constructor(private readonly budget: ResumeBudget, readonly bytes: number) {}

  get live(): boolean {
    return this.#kept || this.#queued > 0;
  }

  /** Kept for resume (true) or no longer (false: acknowledged, or the channel gave resume up). */
  keep(kept: boolean): void {
    const was = this.live;
    this.#kept = kept;
    this.budget.moved(this, was);
  }

  /** Handed to a socket (+1) or sent by it, or its socket closed (-1). */
  queue(delta: 1 | -1): void {
    const was = this.live;
    this.#queued = Math.max(0, this.#queued + delta);
    this.budget.moved(this, was);
  }
}

/**
 * What one engine process holds for all its resumable channels together: the frames kept for resume plus the bytes
 * handed to sockets that they have not sent yet (rpa-control/1, The engine's budget). A writer asks fits() before it
 * writes; when a frame does not fit and its channel cannot give resume up any more, it waits on changed() until the
 * sockets have sent enough. A frame is written anyway when nothing else is queued on its own socket: so a stalled
 * socket holds back its own channel's writes, and no channel waits on a socket that has nothing left to send.
 */
export class ResumeBudget {
  #used = 0;
  #peak = 0;
  #waiters = new Set<() => void>();

  constructor(readonly limit: number = RESUME_LIMITS.engineBudgetBytes) {
    if (!Number.isInteger(limit) || limit < 0) throw misuse('limit');
  }

  /** Bytes held now. */
  get used(): number {
    return this.#used;
  }

  /** The most this budget has held at once. */
  get peak(): number {
    return this.#peak;
  }

  /** Writers waiting for the sockets to send. */
  get waiting(): number {
    return this.#waiters.size;
  }

  /** Rule 1: a frame of this size fits in what is left. */
  fits(bytes: number): boolean {
    return this.#used + bytes <= this.limit;
  }

  /** A claim for one frame of `bytes` (counted only once kept or queued). */
  charge(bytes: number): ResumeCharge {
    if (!Number.isInteger(bytes) || bytes < 0) throw misuse('charge');
    return new ResumeCharge(this, bytes);
  }

  /** Resolves at the next release (or when the signal aborts). */
  changed(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      const done = () => {
        this.#waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      this.#waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /** @internal ResumeCharge's report: whether the charge was live before its change. */
  moved(c: ResumeCharge, was: boolean): void {
    if (was === c.live) return;
    if (c.live) {
      this.#used += c.bytes;
      this.#peak = Math.max(this.#peak, this.#used);
      return;
    }
    this.#used -= c.bytes;
    for (const w of [...this.#waiters]) w();
  }
}

/** The budget of this engine process: every resumable channel of every run shares it. */
export const ENGINE_RESUME_BUDGET = new ResumeBudget();
