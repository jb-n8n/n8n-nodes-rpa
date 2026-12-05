// The resumable data channel of rpa-control/1 (docs/reference/rpa-control-protocol.md, Resumable data channel): the
// names, frame layout, limits and error codes RPA Control needs to agree a channel, route a resume and keep a dropped
// channel's record; the worker's X-RPA-Features header; and the two fields RPA Control adds to `open` and `ready`
// (parseChannelOffer runs the cases of protocol/fixtures/resume/offer.json). RPA Control relays the channel's frames
// without reading them, so it has no frame codec.
//
// Copies of this contract exist on purpose: this one (RPA Control, Node), the engine's
// (packages/engine/src/desktop/resumable.ts: the engine is private, is bundled into the node package and runs its own
// typed copy) and the RPA Supervisor's
// (desktop/runner/src/Rpa.Supervisor.Core/Control/ResumableFrames.cs: C#). Each checks itself against
// protocol/fixtures/resume. A change goes to the document, the fixtures and all copies together. Zero dependencies.
import { ControlProtocolError } from './errors.mjs';
import { CONTROL_LIMITS } from './limits.mjs';
import { matchesFormat, parseSecret } from './messages.mjs';

/** The feature token: a machine lists it in its heartbeat, a worker in X-RPA-Features, RPA Control in channelFeatures. */
export const RESUME_FEATURE = 'resumable-channel';

/** On the worker's connect request: the features the worker supports, comma separated. */
export const RESUME_HEADERS = Object.freeze({ features: 'X-RPA-Features' });

/** The query parameter of the worker leg that resumes a channel: resume=<channel id>. */
export const RESUME_QUERY = Object.freeze({ resume: 'resume' });

/** What RPA Control adds to `open` (to the machine) and `ready` (to the worker) for a channel it agreed. */
export const RESUME_FIELDS = Object.freeze({ channelFeatures: 'channelFeatures', channelSecret: 'channelSecret' });

/** The channel secret is a secret of this kind (limits.mjs CONTROL_SECRET_PREFIXES). Never stored, never logged. */
export const RESUME_SECRET_KIND = 'channelSecret';

/** The first byte of every frame on a resumable channel. */
export const RESUME_FRAME_KINDS = Object.freeze({ data: 1, ack: 2, resume: 3, resumed: 4, noresume: 5, end: 6, refuse: 7 });

/** The size of each frame (data: its header; refuse has a code of 1 to 64 bytes after its kind). */
export const RESUME_FRAME_BYTES = Object.freeze({ data: 10, ack: 5, resume: 55, resumed: 5, noresume: 1, end: 1 });

/** The flags byte of a data frame: bit 0 says the message it carries is text. */
export const RESUME_DATA_FLAGS = Object.freeze({ text: 1 });

export const RESUME_LIMITS = Object.freeze({
  /** A frame is one data channel message (limits.mjs maxDataMessageBytes), its header included. */
  maxFrameBytes: 75_497_472,
  /** Sequence numbers and acks are unsigned 32-bit; seq counts from 1. */
  maxSeq: 4_294_967_295,
  /** What one side keeps until the other acknowledges it (file answers included); over it the channel gives up resume. */
  maxUnackedBytesPerChannel: 83_886_080,
  /** The engine's budget per process: kept frames plus bytes queued on its sockets, with write backpressure. */
  engineBudgetBytes: 268_435_456,
  /** Received and not yet acknowledged: from this many bytes an ack is due at once, and otherwise within ackDelayMs. */
  ackAfterBytes: 1_048_576,
  ackDelayMs: 1_000,
  /**
   * The window is the runner's hold on the run, not a time from the drop: the run's lease counted from the last
   * message of the run delivered to the runner or answered by it (the machine decides, by its run watch). Before
   * run.begin names a lease, the window ends this long after open (also the default lease through RPA Control).
   */
  defaultResumeWindowMs: 60_000,
  /** The runner's longest lease (so the longest window), and the longest RPA Control keeps a dropped channel's record. */
  maxResumeWindowMs: 600_000,
  /**
   * The leader backoff (leaderBackoffMs): a worker's resume attempts, and a machine leg refused or closed with
   * not_leader, back off with full jitter between these.
   */
  resumeBackoffInitialMs: 500,
  resumeBackoffMaxMs: 5_000,
});

/**
 * The leader backoff, for an answer that says the leader is elsewhere (a worker's resume; a machine leg refused with
 * 503 not_leader or closed 1012 not_leader): full jitter between 0 and min(resumeBackoffMaxMs, resumeBackoffInitialMs *
 * 2^attempt), whole milliseconds rounded down, attempt counting from 0; a Retry-After (whole seconds, already read as
 * at most maxRetryAfterSeconds) is its floor.
 */
export function leaderBackoffMs({ attempt = 0, random, retryAfterSeconds }) {
  if (!Number.isInteger(attempt) || attempt < 0) throw invalid('attempt');
  if (typeof random !== 'number' || !(random >= 0 && random < 1)) throw invalid('random');
  const cap = Math.min(RESUME_LIMITS.resumeBackoffMaxMs, RESUME_LIMITS.resumeBackoffInitialMs * 2 ** Math.min(attempt, 30));
  const floor = Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : 0;
  return Math.max(Math.floor(random * cap), floor);
}

/**
 * The error codes this feature adds. frame: sent in a refuse frame on the channel, which RPA Control relays. RPA Control
 * itself sends channel_unknown: 404 when it knows at once, else a close with 4440 after the 101.
 */
export const RESUME_ERRORS = Object.freeze({
  channel_unknown: Object.freeze({ http: 404, close: 4440, frame: false, sender: 'service', worker: 'stop' }),
  resume_refused: Object.freeze({ http: null, close: null, frame: true, sender: 'machine', worker: 'stop' }),
  resume_lost: Object.freeze({ http: null, close: null, frame: true, sender: 'machine', worker: 'stop' }),
});

const invalid = (field) => new ControlProtocolError('invalid_message', field);
const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
const trimSpaces = (s) => s.replace(/^[ \t]+|[ \t]+$/g, '');

/**
 * The features a worker announces on its connect request: the X-RPA-Features header from the request's raw headers
 * (name, value, name, value, ...: Node joins a repeated header into one value, so the count comes from these). Tokens
 * are separated by commas, with spaces and tabs around them allowed, at most maxFeatures. Absent (or blank): none. A
 * second header, an empty token or a token outside the feature format throws invalid_message at "x-rpa-features".
 */
export function parseFeaturesHeader(rawHeaders) {
  const name = asciiLower(RESUME_HEADERS.features);
  const values = [];
  for (let i = 0; i + 1 < (rawHeaders?.length ?? 0); i += 2) if (asciiLower(String(rawHeaders[i])) === name) values.push(String(rawHeaders[i + 1]));
  if (values.length === 0) return [];
  if (values.length > 1) throw invalid(name);
  if (trimSpaces(values[0]) === '') return [];
  const tokens = values[0].split(',').map(trimSpaces);
  if (tokens.length > CONTROL_LIMITS.maxFeatures || !tokens.every((t) => matchesFormat('feature', t))) throw invalid(name);
  return tokens;
}

/** Keeps a secret out of JSON.stringify, console.log and a spread: readable by name, but not enumerable. */
const withSecret = (obj, value) => Object.defineProperty(obj, 'channelSecret', { value, enumerable: false });

/**
 * Reads channelFeatures and channelSecret from an `open` (the machine) or `ready` (the worker) message as an object.
 * Without channelFeatures the channel runs as version 1 describes. channelSecret is there exactly when channelFeatures
 * holds the feature, except in the ready that answers a resume (`resume: true`), which names the feature and never
 * carries a secret. Returns { channelFeatures, resumable, channelSecret (not enumerable) } or throws invalid_message
 * at the field.
 */
export function parseChannelOffer(message, { resume = false } = {}) {
  let channelFeatures = [];
  if (Object.hasOwn(message, RESUME_FIELDS.channelFeatures)) {
    const v = message[RESUME_FIELDS.channelFeatures];
    if (!Array.isArray(v) || v.length > CONTROL_LIMITS.maxFeatures || !v.every((t) => matchesFormat('feature', t))) throw invalid(RESUME_FIELDS.channelFeatures);
    channelFeatures = [...v];
  }
  const resumable = channelFeatures.includes(RESUME_FEATURE);
  if (resume && !resumable) throw invalid(RESUME_FIELDS.channelFeatures);
  const hasSecret = Object.hasOwn(message, RESUME_FIELDS.channelSecret);
  if (resume || !resumable) {
    if (hasSecret) throw invalid(RESUME_FIELDS.channelSecret);
    return { channelFeatures, resumable };
  }
  let secret;
  try {
    secret = parseSecret(RESUME_SECRET_KIND, message[RESUME_FIELDS.channelSecret]);
  } catch {
    throw invalid(RESUME_FIELDS.channelSecret);
  }
  return withSecret({ channelFeatures, resumable }, secret);
}

/**
 * A control message (JSON text, built by messages.mjs) with the two fields of a resumable channel added: the feature,
 * and the secret when one is given (`open` and the first `ready`; never the ready that answers a resume). The result is
 * read back with parseChannelOffer, so nothing invalid leaves. It carries the secret: send it, never log or keep it.
 */
export function withChannelOffer(text, { secret } = {}) {
  const m = { ...JSON.parse(text), [RESUME_FIELDS.channelFeatures]: [RESUME_FEATURE] };
  if (secret !== undefined) m[RESUME_FIELDS.channelSecret] = secret;
  parseChannelOffer(m, { resume: secret === undefined });
  return JSON.stringify(m);
}
