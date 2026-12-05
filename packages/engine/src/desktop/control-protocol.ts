// rpa-control/1, the protocol between RPA Control, the n8n workers and the Windows machines
// (docs/reference/rpa-control-protocol.md). The engine is a worker: it builds the /v1/connect request, reads the
// `ready` message and the error answers. The parsers for every other message are here too, for the contract tests.
//
// Three copies of this contract exist on purpose: this one (the engine is packaged and published alone, so it cannot
// import RPA Control's), RPA Control's (images/control/protocol/*.mjs) and the RPA Supervisor's
// (desktop/runner/src/Rpa.Supervisor.Core/Control/ControlMessages.cs: C#). Each checks itself against
// images/control/protocol/fixtures (constants.json and the cases). A change goes to the document, the fixtures and all
// three copies together. A parser returns only the fields this version knows (others are ignored) or throws a
// ControlProtocolError naming the code and the first field that is wrong, in the order the document lists them.
// Messages never hold a value that was given (it could be a key).
//
// Names here and in images/control/protocol/messages.mjs (the same functions; the engine's names say "control"):
// parseControlWorkerMessage = parseWorkerMessage, parseControlErrorAnswer = parseErrorAnswer, parseControlSecret =
// parseSecret, controlSecretHash = secretHash, controlSignedText = signedText, verifyControlSignature = verifySignature,
// controlPublicKeyObject = publicKeyObject, controlReconnectAction = reconnectAction, controlReconnectDelayMs =
// reconnectDelayMs, controlRetryAfterSeconds = retryAfterSeconds, controlConnectRequest = connectQuery plus the headers,
// controlErrorAnswer = errorAnswer, controlReadyMessage = message.ready, controlNameKey = nameKey, matchesControlFormat =
// matchesFormat, queuePath = queuePath, itemPath = itemPath, CONTROL_QUEUE_* = QUEUE_*, CONTROL_FAILURE_KINDS = FAILURE_KINDS, CONTROL_AUDIT_LIMITS = AUDIT_LIMITS,
// CONTROL_BOT_NAME_REFUSED = BOT_NAME_REFUSED, CONTROL_MACHINE_CLOSES = MACHINE_CLOSES.

import { createHash, createPublicKey, KeyObject, verify } from 'node:crypto';
import { MAX_MESSAGE_BYTES } from './client.js';

export const CONTROL_PROTOCOL = 'rpa-control/1';

export const CONTROL_HEADERS = Object.freeze({
  /** On the worker's request: the SHA-256 of the policy the worker read, 64 lowercase hex digits. Declared, not verified. */
  policyHash: 'X-RPA-Policy-Hash',
  /** On the worker's request: the run metadata, JSON in base64url. Declared, not verified. */
  run: 'X-RPA-Run',
});

/** The path prefix /v1 is the protocol version. */
export const CONTROL_PATHS = Object.freeze({ machine: '/v1/machine', connect: '/v1/connect', data: '/v1/data/', enroll: '/v1/enroll', queues: '/v1/queues/', items: '/v1/items/', machines: '/v1/machines', audit: '/v1/audit', review: '/v1/review' });

/** Every secret the service issues: its kind's prefix, then 32 random bytes in base64url without padding. */
export const CONTROL_SECRET_PREFIXES = Object.freeze({
  enrollmentToken: 'rpa_et_',
  clientKey: 'rpa_ck_',
  adminKey: 'rpa_ak_',
  sessionCookie: 'rpa_cs_',
  channelSecret: 'rpa_ch_',
});
export type ControlSecretKind = keyof typeof CONTROL_SECRET_PREFIXES;

/** Bytes of each binary value before it is written as hex or base64url. */
export const CONTROL_BYTES = Object.freeze({ nonce: 32, channel: 16, signature: 64, publicKey: 91, secret: 32 });

export const CONTROL_LIMITS = Object.freeze({
  /** From the moment the challenge is sent. */
  authTimeoutMs: 10_000,
  /** A machine closes a connection on which no `welcome` arrived this long after the upgrade. */
  welcomeTimeoutMs: 30_000,
  /** A machine's time to open the data channel after an `open`. */
  openTimeoutMs: 10_000,
  /** A one-shot request (a machine's data channel open, an enrollment) or a worker's connect answered 503 `not_leader` is sent again this long after, within its time. */
  notLeaderRetryMs: 250,
  /** A machine leg refused or closed with not_leader waits by the leader backoff for this long from the first of a row. */
  leaderSearchMs: 60_000,
  /** A machine tries at most this many data channels in any minute. */
  maxChannelAttemptsPerMinute: 10,
  /** A machine remembers at least this many channel ids it acted on and ignores an `open` for any of them. */
  rememberedChannelIds: 1024,
  maxUnauthenticatedPerAddress: 64,
  maxUnauthenticatedTotal: 4096,
  ipv6PrefixBits: 64,
  maxPreAuthMessageBytes: 4096,
  maxControlMessageBytes: 1024 * 1024,
  /** A message on a data channel: the runner client's own limit. */
  maxDataMessageBytes: MAX_MESSAGE_BYTES,
  heartbeatIntervalMs: 20_000,
  minHeartbeatGapMs: 1000,
  offlineAfterMs: 60_000,
  /** RPA Control pings every machine leg and every waiting worker this often. */
  pingIntervalMs: 20_000,
  silenceTimeoutMs: 60_000,
  /** A machine gives up a connection attempt whose upgrade got no answer within this long. */
  connectTimeoutMs: 60_000,
  /** After a close frame was sent or received, an end waits at most this long for the peer to end the TCP connection. */
  closeHandshakeTimeoutMs: 1000,
  duplicateProbeMs: 5000,
  maxMachineMessages: 30,
  machineMessageWindowMs: 20_000,
  defaultWaitMs: 300_000,
  maxWaitMs: 3_600_000,
  /** The Retry-After of a 503 from the replica that does not lead, and of a 429. */
  retryAfterSeconds: 1,
  /**
   * A client reads a larger Retry-After as this; one that is not a whole number of seconds, or given in two or more
   * headers, is ignored.
   */
  maxRetryAfterSeconds: 3600,
  backoffInitialMs: 1000,
  backoffMaxMs: 60_000,
  /** A machine waiting for approval, or refused by something that is not RPA Control, waits this long plus a random part. */
  pendingRetryMs: 60_000,
  /** A machine told it is revoked or released waits this long plus a random part, for as long as the answer repeats. */
  parkedRetryMs: 3_600_000,
  /**
   * The pending and parked waits, and a Retry-After that decides a wait, are lengthened by a random 0 to this percent of
   * themselves (one random number in [0, 1) per wait, so never by the whole percent).
   */
  retryJitterPercent: 50,
  /** The backoff starts again only after the machine leg stayed authenticated (after welcome) this long. */
  stableAfterMs: 60_000,
  /** A machine's first connection attempt after its process starts waits a random time up to this long. */
  maxStartDelayMs: 5000,
  maxRunHeaderChars: 4096,
  /** JSON nesting: the message's object counts as 1. */
  maxJsonDepth: 32,
  /** UTF-16 code units. */
  maxBotNameChars: 200,
  maxErrorMessageChars: 2000,
  /** A client reads at most this much of a refusal's body; a longer one is not an error body, and the status decides. */
  maxRefusalBodyBytes: 65_536,
  maxRunVersion: 2_147_483_647,
  maxFeatures: 32,
  /** Frames of one fragmented WebSocket message (more: close 1009); no fragment but the last may be empty (close 1002). */
  maxFragments: 8192,
  /** A sender's fragments are at least this long, except the last. */
  minFragmentBytes: 16_384,
  enrollmentTokenMaxUses: 500,
  enrollmentTokenMaxHours: 168,
});

/**
 * The limits a worker uses (the engine exports these, not the service's own): message sizes, the waits of a connect
 * request, and reconnecting.
 */
export const CONTROL_WORKER_LIMITS = Object.freeze({
  maxControlMessageBytes: CONTROL_LIMITS.maxControlMessageBytes,
  maxDataMessageBytes: CONTROL_LIMITS.maxDataMessageBytes,
  pingIntervalMs: CONTROL_LIMITS.pingIntervalMs,
  silenceTimeoutMs: CONTROL_LIMITS.silenceTimeoutMs,
  defaultWaitMs: CONTROL_LIMITS.defaultWaitMs,
  maxWaitMs: CONTROL_LIMITS.maxWaitMs,
  maxRetryAfterSeconds: CONTROL_LIMITS.maxRetryAfterSeconds,
  maxRefusalBodyBytes: CONTROL_LIMITS.maxRefusalBodyBytes,
  backoffInitialMs: CONTROL_LIMITS.backoffInitialMs,
  backoffMaxMs: CONTROL_LIMITS.backoffMaxMs,
  maxRunHeaderChars: CONTROL_LIMITS.maxRunHeaderChars,
  maxFragments: CONTROL_LIMITS.maxFragments,
  minFragmentBytes: CONTROL_LIMITS.minFragmentBytes,
});

/** Every format as a pattern text, the same in all three copies. `$` is the very end (no line break may follow). */
export const CONTROL_FORMATS = Object.freeze({
  hex64: '^[0-9a-f]{64}$',
  channel: '^[0-9a-f]{32}$',
  machineId: '^[A-Za-z0-9_-]{1,64}$',
  name: '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$',
  n8nId: '^[A-Za-z0-9_-]{1,64}$',
  version: '^[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}(?:-[0-9A-Za-z.-]{1,40})?$',
  errorCode: '^[a-z][a-z0-9_]{0,63}$',
  waitMs: '^(?:0|[1-9][0-9]{0,6})$',
  /** The host and port a machine dialled: lowercase, the port always written. */
  audience: '^[a-z0-9][a-z0-9.-]{0,252}:[1-9][0-9]{0,4}$',
  feature: '^[a-z0-9-]{1,32}$',
  enumValue: '^[A-Za-z][A-Za-z0-9]{0,31}$',
  base64url: '^[A-Za-z0-9_-]*$',
  bearer: '^Bearer (rpa_ck_[A-Za-z0-9_-]{43})$',
  signatureAuthorization: '^RPA-Signature ([A-Za-z0-9_-]{1,64}) ([A-Za-z0-9_-]{86})$',
  dataPath: '^/v1/data/([0-9a-f]{32})$',
  /** A queue's claim (next) or its items (add). */
  queuePath: '^/v1/queues/([A-Za-z0-9][A-Za-z0-9._-]{0,62})/(next|items)$',
  /** What a claimer does with one item it holds. */
  itemPath: '^/v1/items/([A-Za-z0-9_-]{1,64})/(complete|extend|defer)$',
  watcher: '^[A-Za-z0-9_.:-]{1,128}$',
  /** A work queue item's status or failureKind in an answer: an open enumeration (a client keeps one it does not know). */
  queueEnumValue: '^[a-z][a-z0-9_]{0,31}$',
  queueItemId: '^[A-Za-z0-9_-]{1,64}$',
  lockToken: '^[A-Za-z0-9_-]{1,128}$',
  /** RFC 3339 in UTC with milliseconds. Besides the pattern, a real time: 31 February is not. */
  time: '^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\\.[0-9]{3}Z$',
});
export type ControlFormat = keyof typeof CONTROL_FORMATS;

/** Characters a bot name must not hold: inclusive ranges of UTF-16 code units (an explicit list, not a category). */
export const CONTROL_BOT_NAME_REFUSED: readonly (readonly [number, number])[] = Object.freeze([
  [0x0000, 0x001f], [0x007f, 0x009f], [0x00ad, 0x00ad], [0x061c, 0x061c], [0x180e, 0x180e],
  [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff],
].map((r) => Object.freeze(r as [number, number])));

/** The values each open enumeration knows today; a parser accepts any enumValue and returns it as given. */
export const CONTROL_ENUMS = Object.freeze({
  heartbeatMode: Object.freeze(['unattended', 'autoSignIn', 'signedIn'] as const),
  heartbeatSession: Object.freeze(['active', 'disconnected', 'signedOut', 'other'] as const),
  runMode: Object.freeze(['run', 'repair', 'proof', 'import', 'try'] as const),
  enrollStatus: Object.freeze(['active', 'pending'] as const),
});

/** What each purpose of a signature signs, after the protocol and the purpose, in order. */
export const CONTROL_PURPOSES = Object.freeze({
  machine: Object.freeze(['audience', 'machineId', 'nonce'] as const),
  data: Object.freeze(['audience', 'machineId', 'channel', 'nonce'] as const),
  enroll: Object.freeze(['audience', 'name', 'publicKey', 'tokenHash'] as const),
  'enroll-current-key': Object.freeze(['audience', 'name', 'publicKey', 'tokenHash'] as const),
});
export type ControlPurpose = keyof typeof CONTROL_PURPOSES;

/**
 * Every error code: its HTTP status and WebSocket close code (null where it is never sent that way), who sends it, and
 * what a machine and a worker do when they get it (controlReconnectAction): "retry", "pending", "parked" (a machine
 * only) or "stop" (a worker only); null where that side never gets it. unknown_type is a parser's result only: a receiver ignores a message of a type it does not
 * know.
 */
export const CONTROL_ERRORS = Object.freeze({
  invalid_message: { http: 400, close: 4400, sender: 'any', machine: 'retry', worker: 'stop' },
  unknown_type: { http: null, close: null, sender: null, machine: null, worker: null },
  too_large: { http: 413, close: 1009, sender: 'any', machine: 'retry', worker: 'stop' },
  unauthorized: { http: 401, close: 4401, sender: 'service', machine: 'retry', worker: 'stop' },
  forbidden: { http: 403, close: null, sender: 'service', machine: 'pending', worker: 'stop' },
  policy_invalid: { http: 403, close: null, sender: 'service', machine: 'pending', worker: 'stop' },
  token_invalid: { http: 403, close: null, sender: 'service', machine: 'pending', worker: 'stop' },
  proof_invalid: { http: 400, close: null, sender: 'service', machine: 'pending', worker: 'stop' },
  name_taken: { http: 409, close: null, sender: 'service', machine: 'pending', worker: 'stop' },
  no_free_machine: { http: 409, close: 4503, sender: 'service', machine: 'pending', worker: 'stop' },
  lock_lost: { http: 409, close: null, sender: 'service', machine: 'pending', worker: 'stop' },
  machine_revoked: { http: 410, close: 4410, sender: 'service', machine: 'parked', worker: 'stop' },
  machine_pending: { http: null, close: 4403, sender: 'service', machine: 'pending', worker: 'stop' },
  machine_released: { http: null, close: 4404, sender: 'service', machine: 'parked', worker: 'stop' },
  auth_timeout: { http: null, close: 4408, sender: 'service', machine: 'retry', worker: 'retry' },
  machine_duplicate: { http: null, close: 4409, sender: 'service', machine: 'retry', worker: 'retry' },
  runner_busy: { http: null, close: 4423, sender: 'worker', machine: null, worker: 'retry' },
  too_many_connections: { http: 429, close: null, sender: 'service', machine: 'retry', worker: 'retry' },
  rate_limited: { http: 429, close: 4429, sender: 'service', machine: 'retry', worker: 'retry' },
  not_leader: { http: 503, close: 1012, sender: 'service', machine: 'retry', worker: 'retry' },
  internal_error: { http: 500, close: 1011, sender: 'service', machine: 'retry', worker: 'retry' },
} as const);
export type ControlErrorCode = keyof typeof CONTROL_ERRORS;

/**
 * The close codes a machine sends on its machine leg for reasons of its own (besides an error code's close code and the
 * frame rules' 1002 and 1007). No peer decides anything on them. A worker never gets them; they are here so this copy
 * holds every part of constants.json.
 */
export const CONTROL_MACHINE_CLOSES = Object.freeze({ silence: 1001, welcomeTimeout: 1001, shutdown: 1001, signingFailed: 1011, afterRevoked: 1000 });

/**
 * The statuses of a work queue item (deferred: not due yet; review: a person decides, because it failed after a write
 * may have gone out or its lock ran out with no result), what a failed item's failureKind says, and how a claimer
 * completes an item.
 */
export const CONTROL_QUEUE_ITEM_STATUSES = Object.freeze(['new', 'deferred', 'in_progress', 'done', 'failed', 'review'] as const);
export const CONTROL_FAILURE_KINDS = Object.freeze(['business', 'system'] as const);
export const CONTROL_QUEUE_OUTCOMES = Object.freeze(['done', 'business', 'system'] as const);
/**
 * POST /v1/queues/<queue>/next: max 1..maxItems, waitMs 0..maxWaitMs, lockSeconds min..max (asked; the answer has what
 * was granted), limit 1..maxLimit. Queue names are compared without ASCII case, like machine and pool names. A queue's
 * own lock setting (the most a claim or an extend is granted) is defaultLockSeconds unless set otherwise, at most
 * maxLockSeconds. A client key holds at most maxWaitingClaims claims waiting at once (a peek is not one).
 */
export const CONTROL_QUEUE_NEXT = Object.freeze({
  maxItems: 50, maxWaitMs: 25_000, minLockSeconds: 30, maxLockSeconds: 3600, maxLimit: 100, defaultLockSeconds: 3600, maxWaitingClaims: 100,
});
/**
 * A queue item's payload and result as JSON text (UTF-8 bytes) and its error text (UTF-16 code units); a claim answer
 * and an add request as a whole. An add holds 1 to maxAddItems items; a reference is 1 to maxReferenceChars code
 * points; a priority 0 to maxPriority. A defer names a time minDeferSeconds to maxDeferSeconds ahead of RPA Control's
 * clock, and may name a maxDeferrals of 1 to maxDeferrals; an add's deferUntil at most maxDeferSeconds ahead.
 */
export const CONTROL_QUEUE_LIMITS = Object.freeze({
  maxPayloadBytes: 262_144, maxResultBytes: 262_144, maxErrorChars: 8192, maxClaimAnswerBytes: 16 * 1024 * 1024,
  maxAddItems: 100, maxAddBytes: 16 * 1024 * 1024, maxReferenceChars: 256, maxPriority: 100, minDeferSeconds: 30, maxDeferSeconds: 30 * 24 * 3600,
  maxReviewItems: 100, maxDeferrals: 10_000,
});
/** POST /v1/audit: one event as JSON text (UTF-8 bytes), events in one request, the body (bytes). */
export const CONTROL_AUDIT_LIMITS = Object.freeze({ maxEventBytes: 65_536, maxEvents: 100, maxBodyBytes: 1_048_576 });

/** What the protocol refuses: `code` (a ControlErrorCode) and `field`, where the problem is ("$": the text as a whole). */
export class ControlProtocolError extends Error {
  /** `hint`: optional advice for a person (fixed text, never a value that was given). */
  constructor(public readonly code: ControlErrorCode, public readonly field: string, hint?: string) {
    super(`${code}: ${field === '$' ? 'the message' : field} is not valid in ${CONTROL_PROTOCOL}${hint ? ` (${hint})` : ''}`);
    this.name = 'ControlProtocolError';
  }
}

// ---- shapes

/** A value of an open enumeration: the known ones, or any other word a later version sends (recorded, not acted on). */
type Open<T extends string> = T | (string & {});
export type ControlHeartbeatMode = Open<(typeof CONTROL_ENUMS.heartbeatMode)[number]>;
export type ControlHeartbeatSession = Open<(typeof CONTROL_ENUMS.heartbeatSession)[number]>;
export type ControlRunMode = Open<(typeof CONTROL_ENUMS.runMode)[number]>;
export type ControlEnrollStatus = Open<(typeof CONTROL_ENUMS.enrollStatus)[number]>;

export type ControlServiceMessage =
  | { type: 'challenge'; protocol: typeof CONTROL_PROTOCOL; nonce: string }
  | { type: 'welcome'; machineId: string; name: string; pool: string; features?: string[] }
  | { type: 'open' | 'resume'; channel: string; nonce: string }
  | { type: 'revoked' };
export type ControlMachineMessage =
  | { type: 'auth'; machineId: string; signature: string }
  | {
    type: 'heartbeat'; version: string; protocol: typeof CONTROL_PROTOCOL; mode: ControlHeartbeatMode; session: ControlHeartbeatSession;
    busy: boolean; channel?: string; policyHash: string; features?: string[];
  };
/** The one control message a worker receives after the 101: the machine's name, the channel, the machine's features. */
export interface ControlWorkerMessage { type: 'ready'; machine: string; channel: string; features?: string[] }
/** What a worker declares about the run. RPA Control records it in the audit log as declared; nothing depends on it. */
export interface ControlRunMetadata {
  workflowId: string;
  executionId: string;
  mode: ControlRunMode;
  /** The step set's name. */
  bot?: string;
  version?: number;
  /** The step document's hash as the signature scheme defines it (64 lowercase hex digits). */
  hash: string;
  /** SHA-256 of the signing public key's SubjectPublicKeyInfo DER, lowercase hex. */
  keyFingerprint?: string;
}
/** What a worker connects to. (Resuming a channel is not in this version: a service refuses it with 400.) */
export type ControlConnectTarget = { machine: string } | { pool: string };
/** A parsed /v1/connect. clientKey is there but not enumerable: it stays out of JSON and logs. */
export interface ControlConnectRequest { target: ControlConnectTarget | { resume: string }; waitMs: number; readonly clientKey: string; policyHash?: string; run: ControlRunMetadata }
export interface ControlDataRequest { channel: string; machineId: string; signature: string }
/** A parsed enroll request. token is there but not enumerable: it stays out of JSON, logs and copies. */
export interface ControlEnrollRequest { readonly token: string; name: string; publicKey: string; proof: string; currentKeyProof?: string }
export interface ControlEnrollAnswer { machineId: string; name: string; pool: string; status: ControlEnrollStatus }
export interface ControlErrorAnswer { error: string; message: string }
/** Open in an answer: a newer RPA Control may send a status or failureKind this version does not know (kept as given). */
export type ControlQueueItemStatus = Open<(typeof CONTROL_QUEUE_ITEM_STATUSES)[number]>;
export type ControlFailureKind = Open<(typeof CONTROL_FAILURE_KINDS)[number]>;
export type ControlQueueOutcome = (typeof CONTROL_QUEUE_OUTCOMES)[number];
export interface ControlQueueAddItem { reference?: string; payload: Record<string, unknown>; priority?: number; deferUntil?: string }
export interface ControlQueueAdd { items: ControlQueueAddItem[] }
export interface ControlQueueAddAnswer { added: { index: number; id: string }[]; skipped: { index: number; reference: string; id: string }[] }
export interface ControlQueueClaim { max: number; waitMs: number; lockSeconds: number; watcher: string; limit: number; peek?: boolean }
export interface ControlQueueItem {
  id: string;
  reference?: string;
  payload: Record<string, unknown>;
  attempt: number;
  /** How often the item was deferred; absent from an RPA Control older than the count. */
  deferrals?: number;
  lockToken?: string;
  lockedUntil?: string;
  lockSeconds?: number;
}
export interface ControlQueueClaimAnswer { items: ControlQueueItem[] }
export interface ControlQueueComplete { lockToken: string; outcome: ControlQueueOutcome; result?: Record<string, unknown>; error?: string; submitted?: boolean }
export interface ControlQueueExtend { lockToken: string; lockSeconds: number }
/** maxDeferrals: when the item has been deferred that often already, RPA Control puts it in review (reason deferred) instead. */
export interface ControlQueueDefer { lockToken: string; until: string; maxDeferrals?: number }
export interface ControlQueueItemAnswer {
  id: string;
  status: ControlQueueItemStatus;
  attempt: number;
  /** How often the item was deferred; absent from an RPA Control older than the count. */
  deferrals?: number;
  failureKind?: ControlFailureKind;
  lockedUntil?: string;
  lockSeconds?: number;
  deferUntil?: string;
}
/** "parked" is a machine's only, "stop" a worker's only. */
export type ControlReconnectAction = 'retry' | 'pending' | 'parked' | 'stop';
/**
 * What the peer sent when a connection ended or was refused, never a close the caller sent itself. `authSent`: the
 * machine had sent its auth on that connection. `ready`: the worker had its ready.
 */
export interface ControlReconnectInput { side: 'machine' | 'worker'; code?: string; status?: number; closeCode?: number; ready?: boolean; authSent?: boolean }

// ---- formats

const F = Object.freeze(Object.fromEntries(Object.entries(CONTROL_FORMATS).map(([n, p]) => [n, new RegExp(p)]))) as Readonly<Record<ControlFormat, RegExp>>;

/** A time in the time format that is also a real time (it survives a round trip: 31 February does not). */
const isTime = (v: unknown): v is string => typeof v === 'string' && F.time.test(v) && new Date(v).toISOString() === v;

/** Whether a value has a format of CONTROL_FORMATS. */
export function matchesControlFormat(format: ControlFormat, value: unknown): boolean {
  if (!Object.hasOwn(F, format)) throw new RangeError(`no format ${format}`);
  if (format === 'time') return isTime(value);
  return typeof value === 'string' && F[format].test(value);
}

const hex4 = (n: number) => `\\u${n.toString(16).padStart(4, '0')}`;
const BOT_NAME_REFUSED_CHAR = new RegExp(`[${CONTROL_BOT_NAME_REFUSED.map(([a, b]) => (a === b ? hex4(a) : `${hex4(a)}-${hex4(b)}`)).join('')}]`);
/**
 * An unpaired surrogate. RPA Control's copy calls String.prototype.isWellFormed; the engine's TypeScript library
 * (ES2023) does not declare it, so this is the same check as a pattern (without the u flag it sees UTF-16 code units).
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const wellFormed = (s: string) => !LONE_SURROGATE.test(s);

const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');

const invalid = (field: string) => new ControlProtocolError('invalid_message', field);

function base64url(text: unknown, bytes: number): Buffer | undefined {
  if (typeof text !== 'string' || text.length !== Math.ceil((bytes * 4) / 3) || !F.base64url.test(text)) return undefined;
  const raw = Buffer.from(text, 'base64url');
  return raw.length === bytes && raw.toString('base64url') === text ? raw : undefined;
}

const isSecretOf = (kind: ControlSecretKind) => (v: unknown): v is string =>
  typeof v === 'string' && v.startsWith(CONTROL_SECRET_PREFIXES[kind]) && base64url(v.slice(CONTROL_SECRET_PREFIXES[kind].length), CONTROL_BYTES.secret) !== undefined;
const isSignature = (v: unknown): v is string => base64url(v, CONTROL_BYTES.signature) !== undefined;

/** The key object of a protocol public key (uncompressed P-256 SPKI, on the curve), or undefined. Keep it to verify many. */
export function controlPublicKeyObject(text: unknown): KeyObject | undefined {
  const raw = base64url(text, CONTROL_BYTES.publicKey);
  // The prefix names P-256: another curve with an OID of the same length (SM2) would otherwise be a 91-byte key too.
  if (!raw || !raw.subarray(0, P256_SPKI_PREFIX.length).equals(P256_SPKI_PREFIX)) return undefined;
  try {
    return createPublicKey({ key: raw, format: 'der', type: 'spki' });
  } catch {
    return undefined;
  }
}
const isPublicKey = (v: unknown): v is string => controlPublicKeyObject(v) !== undefined;

// ---- JSON

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);

function decodeObject(text: unknown, maxBytes: number = CONTROL_LIMITS.maxControlMessageBytes): Json {
  if (typeof text !== 'string') throw invalid('$');
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new ControlProtocolError('too_large', '$');
  if (!wellFormed(text)) throw invalid('$');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid('$');
  }
  if (!isObject(value) || !sound(value, 1)) throw invalid('$');
  return value;
}

/** No deeper than maxJsonDepth, and every string (keys too) well-formed UTF-16. */
function sound(value: object, depth: number): boolean {
  if (depth > CONTROL_LIMITS.maxJsonDepth) return false;
  const items: unknown[] = Array.isArray(value) ? value : Object.entries(value).flat();
  for (const v of items) {
    if (typeof v === 'string' ? !wellFormed(v) : v !== null && typeof v === 'object' && !sound(v, depth + 1)) return false;
  }
  return true;
}

type Check<T> = (v: unknown) => v is T;
function field<T>(obj: Json, name: string, ok: Check<T>, prefix = ''): T {
  if (!Object.hasOwn(obj, name) || !ok(obj[name])) throw invalid(prefix + name);
  return obj[name] as T;
}
const optional = <T>(obj: Json, name: string, ok: Check<T>, prefix = ''): T | undefined => (Object.hasOwn(obj, name) ? field(obj, name, ok, prefix) : undefined);
const str = (re: RegExp): Check<string> => (v): v is string => typeof v === 'string' && re.test(v);
const exactly = <T extends string>(want: T): Check<T> => (v): v is T => v === want;
const isBool: Check<boolean> = (v): v is boolean => typeof v === 'boolean';
const anyString: Check<string> = (v): v is string => typeof v === 'string';
const integer = (min: number, max: number): Check<number> => (v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const enumValue = str(F.enumValue);
const botName: Check<string> = (v): v is string => typeof v === 'string' && v.length >= 1 && v.length <= CONTROL_LIMITS.maxBotNameChars && !BOT_NAME_REFUSED_CHAR.test(v);
const errorMessage: Check<string> = (v): v is string => typeof v === 'string' && v.length <= CONTROL_LIMITS.maxErrorMessageChars;
const features: Check<string[]> = (v): v is string[] => Array.isArray(v) && v.length <= CONTROL_LIMITS.maxFeatures && v.every(str(F.feature));
const isJsonObject: Check<Json> = (v): v is Json => isObject(v);

/** Drops the fields that are undefined, so an absent optional field is absent in the result. */
const defined = <T extends object>(obj: T): T => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
const copied = (list: string[] | undefined) => (list === undefined ? undefined : [...list]);

function typeOf<T extends string>(obj: Json, known: readonly T[]): T {
  const type = field(obj, 'type', anyString);
  if (!(known as readonly string[]).includes(type)) throw new ControlProtocolError('unknown_type', 'type');
  return type as T;
}

// ---- machine leg

/** What a machine receives on the machine leg. */
export function parseServiceMessage(text: unknown): ControlServiceMessage {
  const m = decodeObject(text);
  const type = typeOf(m, ['challenge', 'welcome', 'open', 'resume', 'revoked'] as const);
  switch (type) {
    case 'challenge':
      return { type, protocol: field(m, 'protocol', exactly(CONTROL_PROTOCOL)), nonce: field(m, 'nonce', str(F.hex64)) };
    case 'welcome':
      return defined({
        type,
        machineId: field(m, 'machineId', str(F.machineId)),
        name: field(m, 'name', str(F.name)),
        pool: field(m, 'pool', str(F.name)),
        features: copied(optional(m, 'features', features)),
      });
    case 'open':
    case 'resume':
      return { type, channel: field(m, 'channel', str(F.channel)), nonce: field(m, 'nonce', str(F.hex64)) };
    default:
      return { type };
  }
}

/**
 * What the service receives on the machine leg: before authentication only an auth (4096 bytes), after it heartbeats.
 * `authenticated` must be a boolean (missing: false); anything else is a programming error (TypeError).
 */
export function parseMachineMessage(text: unknown, { authenticated = false }: { authenticated?: boolean } = {}): ControlMachineMessage {
  if (typeof authenticated !== 'boolean') throw new TypeError('parseMachineMessage: authenticated must be true or false');
  const m = decodeObject(text, authenticated ? CONTROL_LIMITS.maxControlMessageBytes : CONTROL_LIMITS.maxPreAuthMessageBytes);
  const type = typeOf(m, ['auth', 'heartbeat'] as const);
  if ((type === 'auth') === authenticated) throw invalid('type');
  if (type === 'auth') return { type, machineId: field(m, 'machineId', str(F.machineId)), signature: field(m, 'signature', isSignature) };
  return defined({
    type,
    version: field(m, 'version', str(F.version)),
    protocol: field(m, 'protocol', exactly(CONTROL_PROTOCOL)),
    mode: field(m, 'mode', enumValue),
    session: field(m, 'session', enumValue),
    busy: field(m, 'busy', isBool),
    channel: optional(m, 'channel', str(F.channel)),
    policyHash: field(m, 'policyHash', str(F.hex64)),
    features: copied(optional(m, 'features', features)),
  });
}

// ---- worker leg

export function parseRunMetadata(text: unknown): ControlRunMetadata {
  const r = decodeObject(text);
  return defined({
    workflowId: field(r, 'workflowId', str(F.n8nId)),
    executionId: field(r, 'executionId', str(F.n8nId)),
    mode: field(r, 'mode', enumValue),
    bot: optional(r, 'bot', botName),
    version: optional(r, 'version', integer(1, CONTROL_LIMITS.maxRunVersion)),
    hash: field(r, 'hash', str(F.hex64)),
    keyFingerprint: optional(r, 'keyFingerprint', str(F.hex64)),
  });
}

/** The one control message a worker receives after the 101 (`ready`); the pass-through starts with the next one. */
export function parseControlWorkerMessage(text: unknown): ControlWorkerMessage {
  const m = decodeObject(text);
  const type = typeOf(m, ['ready'] as const);
  return defined({
    type,
    machine: field(m, 'machine', str(F.name)),
    channel: field(m, 'channel', str(F.channel)),
    features: copied(optional(m, 'features', features)),
  });
}

const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

type Headers = Record<string, string | string[] | undefined>;
/**
 * A header's value by its lowercase name; names are compared in ASCII without case. A header given more than once
 * (two names, or a list) is refused: unauthorized for Authorization, invalid_message at the header otherwise.
 */
function header(headers: Headers | undefined, lower: string): string | undefined {
  let found: string | undefined;
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (asciiLower(k) !== lower || v === undefined) continue;
    if (found !== undefined || typeof v !== 'string') throw lower === 'authorization' ? new ControlProtocolError('unauthorized', lower) : invalid(lower);
    found = v;
  }
  return found;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function runHeader(value: string | undefined): ControlRunMetadata {
  if (value === undefined) throw invalid('x-rpa-run');
  if (value.length > CONTROL_LIMITS.maxRunHeaderChars) throw new ControlProtocolError('too_large', 'x-rpa-run');
  if (!F.base64url.test(value) || value.length % 4 === 1) throw invalid('x-rpa-run');
  const raw = Buffer.from(value, 'base64url');
  if (raw.toString('base64url') !== value) throw invalid('x-rpa-run');
  let text: string;
  try {
    text = UTF8.decode(raw);
  } catch {
    throw invalid('x-rpa-run');
  }
  try {
    return parseRunMetadata(text);
  } catch (e) {
    if (!(e instanceof ControlProtocolError)) throw e;
    throw invalid(e.field === '$' ? 'x-rpa-run' : `x-rpa-run.${e.field}`);
  }
}

/** The client key of a request (`Bearer`, case-sensitive), or throws unauthorized. Looked up before anything else. */
export function parseClientKey(headers: Headers): string {
  const bearer = F.bearer.exec(header(headers, 'authorization') ?? '');
  if (!bearer || !isSecretOf('clientKey')(bearer[1])) throw new ControlProtocolError('unauthorized', 'authorization');
  return bearer[1];
}

const TARGETS = ['machine', 'pool', 'resume'] as const;
const QUERY_NAMES: readonly string[] = [...TARGETS, 'waitMs'];

/** A secret in a parsed result: readable by name, but not enumerable, so it stays out of JSON, logs and copies. */
function withSecret<T extends object>(obj: T, name: string, value: string): T {
  return Object.defineProperty(obj, name, { value, enumerable: false });
}

/**
 * A worker's /v1/connect: the query without "?" (values taken as written, never percent-decoded; a parameter this
 * version does not know is ignored, with or without "=") and the headers. Checked in this order: Authorization
 * (unauthorized), the query, the target, waitMs, X-RPA-Policy-Hash, X-RPA-Run. `resume` is parsed; a service
 * that does not support resuming (version 1) refuses it with 400 invalid_message.
 */
export function parseConnectRequest(query: string, headers: Headers): ControlConnectRequest {
  const clientKey = parseClientKey(headers);
  const q: Record<string, string> = {};
  for (const part of String(query ?? '').split('&')) {
    if (part === '') continue;
    const at = part.indexOf('=');
    const name = at < 0 ? part : part.slice(0, at);
    if (!QUERY_NAMES.includes(name)) continue;
    if (at < 0 || Object.hasOwn(q, name)) throw invalid(name);
    q[name] = part.slice(at + 1);
  }
  const given = TARGETS.filter((t) => Object.hasOwn(q, t));
  if (given.length !== 1) throw invalid('target');
  const [kind] = given;
  if (!(kind === 'resume' ? F.channel : F.name).test(q[kind])) throw invalid(kind);
  let waitMs: number = CONTROL_LIMITS.defaultWaitMs;
  if (Object.hasOwn(q, 'waitMs')) {
    if (!F.waitMs.test(q.waitMs) || Number(q.waitMs) > CONTROL_LIMITS.maxWaitMs) throw invalid('waitMs');
    waitMs = Number(q.waitMs);
  }
  const policyHash = header(headers, 'x-rpa-policy-hash');
  if (policyHash !== undefined && !F.hex64.test(policyHash)) throw invalid('x-rpa-policy-hash');
  const run = runHeader(header(headers, 'x-rpa-run'));
  const result = defined({ target: { [kind]: q[kind] } as ControlConnectRequest['target'], waitMs, policyHash, run });
  return withSecret(result, 'clientKey', clientKey) as ControlConnectRequest;
}

/** A machine's upgrade request for a data channel: the request path (no query) and the headers. */
export function parseDataRequest(path: string, headers: Headers): ControlDataRequest {
  const auth = F.signatureAuthorization.exec(header(headers, 'authorization') ?? '');
  if (!auth || !isSignature(auth[2])) throw new ControlProtocolError('unauthorized', 'authorization');
  const m = F.dataPath.exec(typeof path === 'string' ? path : '');
  if (!m) throw invalid('channel');
  return { channel: m[1], machineId: auth[1], signature: auth[2] };
}

// ---- enrollment, errors, secrets

/** The body of POST /v1/enroll. The token is in the result, but not enumerable (see withSecret). */
export function parseEnrollRequest(text: unknown): ControlEnrollRequest {
  const r = decodeObject(text);
  const token = field(r, 'token', isSecretOf('enrollmentToken'));
  return withSecret(defined({
    name: field(r, 'name', str(F.name)),
    publicKey: field(r, 'publicKey', isPublicKey),
    proof: field(r, 'proof', isSignature),
    currentKeyProof: optional(r, 'currentKeyProof', isSignature),
  }), 'token', token) as ControlEnrollRequest;
}

/** A status other than `active` counts as not active. */
export function parseEnrollAnswer(text: unknown): ControlEnrollAnswer {
  const a = decodeObject(text);
  return {
    machineId: field(a, 'machineId', str(F.machineId)),
    name: field(a, 'name', str(F.name)),
    pool: field(a, 'pool', str(F.name)),
    status: field(a, 'status', enumValue),
  };
}

/**
 * The JSON body of every refusal over HTTP. A code this version does not know is kept as it is. A body that is not one
 * (a proxy's page) throws: the caller then goes by the HTTP status alone (controlReconnectAction).
 */
export function parseControlErrorAnswer(text: unknown): ControlErrorAnswer {
  const a = decodeObject(text);
  return { error: field(a, 'error', str(F.errorCode)), message: field(a, 'message', errorMessage) };
}

/** A secret of a kind as given, or throws invalid_message at "secret" (or "kind"). */
export function parseControlSecret(kind: string, secret: unknown): string {
  if (!Object.hasOwn(CONTROL_SECRET_PREFIXES, kind)) throw invalid('kind');
  if (!isSecretOf(kind as ControlSecretKind)(secret)) throw invalid('secret');
  return secret as string;
}

/** How secrets are stored and compared: SHA-256 of the whole text (prefix included), lowercase hex. */
export function controlSecretHash(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

// ---- work queues

/** A queue path, as written (never percent-decoded): { queue, action }, action next (claim) or items (add). */
export function parseQueuePath(path: string): { queue: string; action: 'next' | 'items' } {
  const m = F.queuePath.exec(typeof path === 'string' ? path : '');
  if (!m) throw invalid('queue');
  return { queue: m[1], action: m[2] as 'next' | 'items' };
}

/** An item path: { id, action }, action complete, extend or defer. */
export function parseItemPath(path: string): { id: string; action: 'complete' | 'extend' | 'defer' } {
  const m = F.itemPath.exec(typeof path === 'string' ? path : '');
  if (!m) throw invalid('item');
  return { id: m[1], action: m[2] as 'complete' | 'extend' | 'defer' };
}

/** The path of a queue's claim (next) or add (items), POST: the builder parseQueuePath reads back. */
export function queuePath(queue: string, action: 'next' | 'items' = 'next'): string {
  if (typeof queue !== 'string' || !F.name.test(queue)) throw invalid('queue');
  if (action !== 'next' && action !== 'items') throw invalid('action');
  return `${CONTROL_PATHS.queues}${queue}/${action}`;
}

/** The path of what a claimer does with an item, POST: the builder parseItemPath reads back. */
export function itemPath(id: string, action: 'complete' | 'extend' | 'defer'): string {
  if (typeof id !== 'string' || !F.queueItemId.test(id)) throw invalid('item');
  if (!['complete', 'extend', 'defer'].includes(action)) throw invalid('action');
  return `${CONTROL_PATHS.items}${id}/${action}`;
}

/** No U+0000 in any string or key: PostgreSQL stores neither text nor JSON with one. */
function noNul(value: unknown): boolean {
  if (typeof value === 'string') return !value.includes('\0');
  if (value === null || typeof value !== 'object') return true;
  const items: unknown[] = Array.isArray(value) ? value : Object.entries(value).flat();
  return items.every(noNul);
}
/** A JSON object up to maxBytes as compact JSON text; over is too_large at the field. */
function jsonObject(obj: Json, name: string, maxBytes: number, prefix = ''): Json {
  const v = field(obj, name, (x): x is Json => isJsonObject(x) && noNul(x), prefix);
  if (Buffer.byteLength(JSON.stringify(v), 'utf8') > maxBytes) throw new ControlProtocolError('too_large', prefix + name);
  return v;
}
/** C0, DEL, C1 and the two line separators: a reference holds none of them. */
const REFERENCE_REFUSED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const isReference: Check<string> = (v): v is string => typeof v === 'string' && !REFERENCE_REFUSED.test(v)
  && [...v].length >= 1 && [...v].length <= CONTROL_QUEUE_LIMITS.maxReferenceChars;
const isLockSeconds = integer(CONTROL_QUEUE_NEXT.minLockSeconds, CONTROL_QUEUE_NEXT.maxLockSeconds);
/** An item's deferrals: how often it was deferred, 0 or more. */
const isDeferrals = integer(0, CONTROL_LIMITS.maxRunVersion);
const oneOf = <T extends string>(list: readonly T[]): Check<T> => (v): v is T => (list as readonly unknown[]).includes(v);

/** The body of POST /v1/queues/<queue>/items: 1 to maxAddItems items, at most maxAddBytes in all. */
export function parseQueueAdd(text: unknown): ControlQueueAdd {
  const r = decodeObject(text, CONTROL_QUEUE_LIMITS.maxAddBytes);
  const items = field(r, 'items', (v): v is unknown[] => Array.isArray(v) && v.length >= 1 && v.length <= CONTROL_QUEUE_LIMITS.maxAddItems);
  return {
    items: items.map((item, at) => {
      const p = `items.${at}.`;
      if (!isObject(item)) throw invalid(`items.${at}`);
      return defined({
        reference: optional(item, 'reference', isReference, p),
        payload: jsonObject(item, 'payload', CONTROL_QUEUE_LIMITS.maxPayloadBytes, p),
        priority: optional(item, 'priority', integer(0, CONTROL_QUEUE_LIMITS.maxPriority), p),
        deferUntil: optional(item, 'deferUntil', isTime, p),
      });
    }),
  };
}

const isIndex = integer(0, CONTROL_QUEUE_LIMITS.maxAddItems - 1);

/** The 200 answer of an add: the items added, and those skipped because the queue holds their reference already. */
export function parseQueueAddAnswer(text: unknown): ControlQueueAddAnswer {
  const a = decodeObject(text);
  const list = <T>(name: string, read: (x: Json, p: string) => T): T[] =>
    field(a, name, (v): v is unknown[] => Array.isArray(v) && v.length <= CONTROL_QUEUE_LIMITS.maxAddItems).map((x, at) => {
      if (!isObject(x)) throw invalid(`${name}.${at}`);
      return read(x, `${name}.${at}.`);
    });
  return {
    added: list('added', (x, p) => ({ index: field(x, 'index', isIndex, p), id: field(x, 'id', str(F.queueItemId), p) })),
    skipped: list('skipped', (x, p) => ({
      index: field(x, 'index', isIndex, p), reference: field(x, 'reference', isReference, p), id: field(x, 'id', str(F.queueItemId), p),
    })),
  };
}

/** The body of POST /v1/queues/<queue>/next. */
export function parseQueueClaim(text: unknown): ControlQueueClaim {
  const r = decodeObject(text);
  return defined({
    max: field(r, 'max', integer(1, CONTROL_QUEUE_NEXT.maxItems)),
    waitMs: field(r, 'waitMs', integer(0, CONTROL_QUEUE_NEXT.maxWaitMs)),
    lockSeconds: field(r, 'lockSeconds', isLockSeconds),
    watcher: field(r, 'watcher', str(F.watcher)),
    limit: field(r, 'limit', integer(1, CONTROL_QUEUE_NEXT.maxLimit)),
    peek: optional(r, 'peek', isBool),
  });
}

const LOCK_FIELDS = ['lockToken', 'lockedUntil', 'lockSeconds'];

function queueItem(item: unknown, at: number): ControlQueueItem {
  const p = `items.${at}.`;
  if (!isObject(item)) throw invalid(`items.${at}`);
  const id = field(item, 'id', str(F.queueItemId), p);
  const reference = optional(item, 'reference', isReference, p);
  const payload = jsonObject(item, 'payload', CONTROL_QUEUE_LIMITS.maxPayloadBytes, p);
  const attempt = field(item, 'attempt', integer(1, CONTROL_LIMITS.maxRunVersion), p);
  // How often the item was deferred; absent from an RPA Control older than the count.
  const deferrals = optional(item, 'deferrals', isDeferrals, p);
  // A claimed item holds a lock (all three fields); a peeked one holds none.
  const locked = LOCK_FIELDS.some((f) => Object.hasOwn(item, f));
  const lock = locked ? {
    lockToken: field(item, 'lockToken', str(F.lockToken), p),
    lockedUntil: field(item, 'lockedUntil', isTime, p),
    lockSeconds: field(item, 'lockSeconds', isLockSeconds, p),
  } : {};
  return defined({ id, reference, payload, attempt, deferrals, ...lock });
}

/** The 200 answer of a claim: up to maxItems items, none when nothing was ready within waitMs. */
export function parseQueueClaimAnswer(text: unknown): ControlQueueClaimAnswer {
  const a = decodeObject(text, CONTROL_QUEUE_LIMITS.maxClaimAnswerBytes);
  const items = field(a, 'items', (v): v is unknown[] => Array.isArray(v) && v.length <= CONTROL_QUEUE_NEXT.maxItems);
  return { items: items.map(queueItem) };
}

/**
 * The body of POST /v1/items/<id>/complete. outcome done, business (a final failure) or system (tried again unless
 * submitted). error only with a failure; submitted only with system: true when a write may have gone out.
 */
export function parseQueueComplete(text: unknown): ControlQueueComplete {
  const r = decodeObject(text);
  const lockToken = field(r, 'lockToken', str(F.lockToken));
  const outcome = field(r, 'outcome', oneOf(CONTROL_QUEUE_OUTCOMES));
  const result = Object.hasOwn(r, 'result') ? jsonObject(r, 'result', CONTROL_QUEUE_LIMITS.maxResultBytes) : undefined;
  let error: string | undefined;
  if (Object.hasOwn(r, 'error')) {
    if (outcome === 'done') throw invalid('error');
    error = field(r, 'error', (v): v is string => typeof v === 'string' && noNul(v));
    if (error.length > CONTROL_QUEUE_LIMITS.maxErrorChars) throw new ControlProtocolError('too_large', 'error');
  }
  if (Object.hasOwn(r, 'submitted') && outcome !== 'system') throw invalid('submitted');
  return defined({ lockToken, outcome, result, error, submitted: optional(r, 'submitted', isBool) });
}

/** The body of POST /v1/items/<id>/extend: the lock asked for from now (RPA Control grants at most the queue's setting). */
export function parseQueueExtend(text: unknown): ControlQueueExtend {
  const r = decodeObject(text);
  return { lockToken: field(r, 'lockToken', str(F.lockToken)), lockSeconds: field(r, 'lockSeconds', isLockSeconds) };
}

/**
 * The body of POST /v1/items/<id>/defer: not before `until` (RPA Control checks it against its clock), or to review
 * when the item was deferred maxDeferrals times already.
 */
export function parseQueueDefer(text: unknown): ControlQueueDefer {
  const r = decodeObject(text);
  const lockToken = field(r, 'lockToken', str(F.lockToken));
  const until = field(r, 'until', isTime);
  return defined({ lockToken, until, maxDeferrals: optional(r, 'maxDeferrals', integer(1, CONTROL_QUEUE_LIMITS.maxDeferrals)) });
}

/**
 * The 200 answer of complete, extend and defer: the item's status and attempt, its deferrals (absent from an RPA Control
 * older than the count), its lock while in_progress (the lock
 * fields but the token), its failureKind once failed or in review by a failure, its time while deferred. status and
 * failureKind are open enumerations: a value this version does not know, in the queueEnumValue format, is kept as given
 * (a newer RPA Control applied the write; the client reports what it says).
 */
export function parseQueueItemAnswer(text: unknown): ControlQueueItemAnswer {
  const a = decodeObject(text);
  const id = field(a, 'id', str(F.queueItemId));
  const status = field(a, 'status', str(F.queueEnumValue));
  return defined({
    id,
    status,
    attempt: field(a, 'attempt', integer(0, CONTROL_LIMITS.maxRunVersion)),
    deferrals: optional(a, 'deferrals', isDeferrals),
    failureKind: optional(a, 'failureKind', str(F.queueEnumValue)),
    lockedUntil: status === 'in_progress' ? field(a, 'lockedUntil', isTime) : undefined,
    lockSeconds: status === 'in_progress' ? field(a, 'lockSeconds', isLockSeconds) : undefined,
    deferUntil: status === 'deferred' ? field(a, 'deferUntil', isTime) : undefined,
  });
}

// ---- signatures

const SIGNED_FIELDS: Record<string, Check<string>> = {
  audience: str(F.audience),
  machineId: str(F.machineId),
  nonce: str(F.hex64),
  channel: str(F.channel),
  name: str(F.name),
  publicKey: isPublicKey,
  tokenHash: str(F.hex64),
};

/** The exact text a machine signs: the protocol, the purpose, then its fields (audience first), joined by "\n". */
export function controlSignedText(purpose: string, fields: unknown): string {
  if (!Object.hasOwn(CONTROL_PURPOSES, purpose)) throw invalid('purpose');
  if (!isObject(fields)) throw invalid('fields');
  const values = CONTROL_PURPOSES[purpose as ControlPurpose].map((name) => field(fields, name, SIGNED_FIELDS[name]));
  return [CONTROL_PROTOCOL, purpose, ...values].join('\n');
}

const isP256PublicKeyObject = (k: unknown): k is KeyObject => k instanceof KeyObject && k.type === 'public' && k.asymmetricKeyType === 'ec'
  && k.asymmetricKeyDetails?.namedCurve === 'prime256v1';

/** Whether `signature` (base64url r and s) is the key's ECDSA P-256 SHA-256 signature of the text. Never throws. */
export function verifyControlSignature(publicKey: string | KeyObject, text: string, signature: string): boolean {
  const key = typeof publicKey === 'string' ? controlPublicKeyObject(publicKey) : isP256PublicKeyObject(publicKey) ? publicKey : undefined;
  const sig = base64url(signature, CONTROL_BYTES.signature);
  if (!key || !sig || typeof text !== 'string') return false;
  try {
    return verify('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, sig);
  } catch {
    return false;
  }
}

// ---- reconnecting

/** The code of each close code the table knows (the close codes are unique). */
const CODE_OF_CLOSE: Readonly<Record<number, ControlErrorCode>> = Object.freeze(Object.fromEntries(Object.entries(CONTROL_ERRORS)
  .filter(([, e]) => e.close !== null).map(([code, e]) => [e.close, code as ControlErrorCode])));

/**
 * What a machine's RPA Supervisor or a worker does when a connection ends or is refused: "retry", "pending", "parked"
 * (a machine only) or "stop" (a worker only). Fed only with what the peer sent, never with a close the caller sent
 * itself. The code's row of CONTROL_ERRORS decides; without a usable code, the row of a close code the table knows;
 * without either, the class (the HTTP status, or a close code 4000 to 4999 as the status it ends in; any status below
 * 400 retries). Nothing stops a machine for good (RPA Control's answers are authenticated by TLS only): it is parked
 * only by a close after it sent its auth whose code decides revoked or released; an HTTP refusal never parks it,
 * whatever its body (the upgrade carries no credential, so anything on the path could give that answer): it is at most
 * "pending". A worker after `ready` stops (the run's outcome is unknown), unless the code is runner_busy, which it
 * passes only when the runner refused run.begin as busy before it sent any step.
 */
export function controlReconnectAction({ side, code, status, closeCode, ready = false, authSent = false }: ControlReconnectInput): ControlReconnectAction {
  if (side !== 'machine' && side !== 'worker') throw invalid('side');
  if (typeof ready !== 'boolean') throw invalid('ready');
  if (typeof authSent !== 'boolean') throw invalid('authSent');
  if (side === 'worker' && ready) return code === 'runner_busy' ? 'retry' : 'stop';
  const known: ControlErrorCode | undefined = typeof code === 'string' && Object.hasOwn(CONTROL_ERRORS, code) ? code as ControlErrorCode
    : Number.isInteger(closeCode) && Object.hasOwn(CODE_OF_CLOSE, closeCode!) ? CODE_OF_CLOSE[closeCode!]
      : undefined;
  const action: ControlReconnectAction | null = known === undefined ? null : CONTROL_ERRORS[known][side];
  if (action === 'parked') {
    return !Number.isInteger(status) && Number.isInteger(closeCode) && authSent ? 'parked' : 'pending';
  }
  if (action !== null) return action;
  const klass = Number.isInteger(status) ? status!
    : Number.isInteger(closeCode) && closeCode! >= 4000 && closeCode! <= 4999 ? closeCode! - 4000
      : undefined;
  if (klass === undefined || klass === 429 || (klass >= 500 && klass <= 599)) return 'retry';
  if (klass >= 400 && klass <= 499) return side === 'machine' ? 'pending' : 'stop';
  return 'retry';
}

/** `ms` lengthened by a random 0 to retryJitterPercent of it: from ms up to (not including) 1.5 times ms. */
const jittered = (ms: number, random: number) => ms + Math.floor(random * Math.floor((ms * CONTROL_LIMITS.retryJitterPercent) / 100));

/** The wait before a request answered 503 `not_leader` is sent again: notLeaderRetryMs plus a random part of up to half of it. */
export const controlNotLeaderRetryMs = (random: number): number => jittered(CONTROL_LIMITS.notLeaderRetryMs, random);

/**
 * The wait before the next attempt, from one random number per wait (0 <= random < 1): "retry" is full jitter up to
 * min(60 s, 1 s * 2^attempt), "pending" 60 s plus a random half of it, "parked" 60 minutes plus a random half of it. A
 * Retry-After (any refusal), read as at most maxRetryAfterSeconds, decides when it is longer: the wait is then a random
 * time from it up to (not including) 1.5 times it. One that is not a positive whole number is ignored.
 */
export function controlReconnectDelayMs({ action, attempt = 0, retryAfterSeconds, random }: { action: ControlReconnectAction; attempt?: number; retryAfterSeconds?: number; random: number }): number {
  if (action !== 'retry' && action !== 'pending' && action !== 'parked') throw invalid('action');
  if (!Number.isInteger(attempt) || attempt < 0) throw invalid('attempt');
  if (typeof random !== 'number' || !(random >= 0 && random < 1)) throw invalid('random');
  const base = action === 'parked' ? jittered(CONTROL_LIMITS.parkedRetryMs, random)
    : action === 'pending' ? jittered(CONTROL_LIMITS.pendingRetryMs, random)
      : Math.floor(random * Math.min(CONTROL_LIMITS.backoffMaxMs, CONTROL_LIMITS.backoffInitialMs * 2 ** Math.min(attempt, 30)));
  const asked = Number.isInteger(retryAfterSeconds) && retryAfterSeconds! > 0
    ? Math.min(retryAfterSeconds!, CONTROL_LIMITS.maxRetryAfterSeconds) * 1000 : 0;
  return asked > base ? jittered(asked, random) : base;
}

/**
 * The Retry-After of an answer, from the values of all its Retry-After headers in order: whole seconds (the digits 0 to
 * 9 only, spaces and tabs around them allowed), above maxRetryAfterSeconds read as maxRetryAfterSeconds; null when
 * there is none, when it has another form, or when the answer has two or more Retry-After headers.
 */
export function controlRetryAfterSeconds(values: readonly string[]): number | null {
  if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) throw invalid('values');
  if (values.length !== 1) return null;
  const digits = values[0].replace(/^[ \t]+|[ \t]+$/g, '');
  if (!/^[0-9]+$/.test(digits)) return null;
  const significant = digits.replace(/^0+(?=.)/, '');
  return significant.length > 4 ? CONTROL_LIMITS.maxRetryAfterSeconds : Math.min(Number(significant), CONTROL_LIMITS.maxRetryAfterSeconds);
}

// ---- what a worker sends

/** The X-RPA-Run value for run metadata. */
export function encodeRunMetadata(run: ControlRunMetadata): string {
  const text = JSON.stringify(defined(run));
  parseRunMetadata(text);
  const value = Buffer.from(text, 'utf8').toString('base64url');
  if (value.length > CONTROL_LIMITS.maxRunHeaderChars) throw new ControlProtocolError('too_large', 'x-rpa-run');
  return value;
}

export interface ControlConnectOptions {
  machine?: string;
  pool?: string;
  /** How long to wait for a free machine (default 300 000, at most 3 600 000). */
  waitMs?: number;
  clientKey: string;
  policyHash?: string;
  run: ControlRunMetadata;
}

/**
 * The path (with its query) and headers of a worker's upgrade request to /v1/connect, checked as the service checks
 * them. The WebSocket headers (Host, Upgrade, Sec-WebSocket-*) are the caller's.
 */
export function controlConnectRequest(o: ControlConnectOptions): { path: string; headers: Record<string, string> } {
  if (!isSecretOf('clientKey')(o.clientKey)) throw new ControlProtocolError('unauthorized', 'authorization');
  // Not in version 1: the service would refuse it.
  if ((o as { resume?: unknown }).resume !== undefined) throw invalid('resume');
  const target = defined({ machine: o.machine, pool: o.pool });
  const kinds = Object.keys(target) as (keyof typeof target)[];
  if (kinds.length !== 1) throw invalid('target');
  const [kind] = kinds;
  if (!F.name.test(target[kind]!)) throw invalid(kind);
  if (o.waitMs !== undefined && !integer(0, CONTROL_LIMITS.maxWaitMs)(o.waitMs)) throw invalid('waitMs');
  if (o.policyHash !== undefined && !F.hex64.test(o.policyHash)) throw invalid('x-rpa-policy-hash');
  const headers: Record<string, string> = { Authorization: `Bearer ${o.clientKey}` };
  if (o.policyHash !== undefined) headers[CONTROL_HEADERS.policyHash] = o.policyHash;
  headers[CONTROL_HEADERS.run] = encodeRunMetadata(o.run);
  return { path: `${CONTROL_PATHS.connect}?${kind}=${target[kind]}${o.waitMs === undefined ? '' : `&waitMs=${o.waitMs}`}`, headers };
}

/** The JSON body of a refusal (the fake service in tests; RPA Control makes its own). Name only what the caller knows. */
export function controlErrorAnswer(code: string, message: string): string {
  const text = JSON.stringify({ error: code, message });
  parseControlErrorAnswer(text);
  return text;
}

/** The ready message (the fake service in tests). */
export function controlReadyMessage(o: { machine: string; channel: string; features?: string[] }): string {
  const text = JSON.stringify(defined({ type: 'ready', ...o }));
  parseControlWorkerMessage(text);
  return text;
}

/** Machine, pool and queue names are compared without ASCII case (A to Z only): the key to compare them by. */
export const controlNameKey = (name: string): string => asciiLower(name);
