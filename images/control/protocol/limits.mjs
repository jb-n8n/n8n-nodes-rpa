// The names, formats and limits of rpa-control/1, the protocol between RPA Control, the n8n workers and the Windows
// machines. docs/reference/rpa-control-protocol.md describes it; protocol/fixtures/constants.json holds the same values.
//
// Three copies of this contract exist on purpose: this one (RPA Control, Node), the engine's
// (packages/engine/src/desktop/control-protocol.ts: the engine is private and is bundled into the node package, which
// loads this file's copy at run time, and the engine keeps its own typed copy of the worker leg) and the RPA
// Supervisor's (desktop/runner/src/Rpa.Supervisor.Core/Control/ControlMessages.cs: C#). Each checks itself against
// constants.json and the fixtures. A change goes to the document, the fixtures and all three copies together.
// ENROLL_LIMITS, at the end, is the one exception: a limit on what RPA Control reads, which no peer checks, so it is in
// this copy and the document only. Zero dependencies.

export const CONTROL_PROTOCOL = 'rpa-control/1';

/** Headers of the protocol, as written on the wire (HTTP header names are compared without ASCII case). */
export const CONTROL_HEADERS = Object.freeze({
  /** On the worker's request: the SHA-256 of the policy the worker read, 64 lowercase hex digits. Declared, not verified. */
  policyHash: 'X-RPA-Policy-Hash',
  /** On the worker's request: the run metadata, JSON in base64url. Declared, not verified. */
  run: 'X-RPA-Run',
});

/** The path prefix /v1 is the protocol version: RPA Control keeps serving it while version 1 peers exist. */
export const CONTROL_PATHS = Object.freeze({
  /** The machine leg (WebSocket). */
  machine: '/v1/machine',
  /** The worker leg (WebSocket). */
  connect: '/v1/connect',
  /** A data channel (WebSocket) is this followed by the channel id. */
  data: '/v1/data/',
  /** Enrollment (POST, JSON). */
  enroll: '/v1/enroll',
  /**
   * A queue's claim (POST, JSON) is this, the queue name, then "/next"; adding items (POST, JSON), then "/items"; one
   * item by its reference (GET, ?reference=), the same path.
   */
  queues: '/v1/queues/',
  /**
   * An item a claimer holds (POST, JSON): this, the item id, then "/complete", "/extend" or "/defer"; one item read by
   * its id (GET): this and the id.
   */
  items: '/v1/items/',
  /** The machines of the client key's pools (GET, JSON). */
  machines: '/v1/machines',
  /** Audit events a sender posts with an audit key (POST, JSON lines). */
  audit: '/v1/audit',
  /** The items in review of the client key's queues (GET, JSON). */
  review: '/v1/review',
  /** The capacity of the client key's pools (GET, JSON). */
  pools: '/v1/pools',
});

/**
 * Every secret the service issues is its type's prefix, then 32 random bytes in base64url without padding (43
 * characters). The prefix makes a leaked secret recognisable, and a secret of one type is never accepted as another.
 */
export const CONTROL_SECRET_PREFIXES = Object.freeze({
  enrollmentToken: 'rpa_et_',
  clientKey: 'rpa_ck_',
  /** The emergency admin key, for when single sign-on is not available. */
  adminKey: 'rpa_ak_',
  /** The value of the web console's session cookie. */
  sessionCookie: 'rpa_cs_',
  /** The secret a worker and a machine share to resume a channel: made for each resumable channel, never stored. */
  channelSecret: 'rpa_ch_',
});

/** Bytes of each binary value before it is written as hex or base64url. */
export const CONTROL_BYTES = Object.freeze({ nonce: 32, channel: 16, signature: 64, publicKey: 91, secret: 32 });

export const CONTROL_LIMITS = Object.freeze({
  /** A machine has this long to authenticate, from the moment the challenge is sent. */
  authTimeoutMs: 10_000,
  /** A machine closes a connection on which no `welcome` arrived this long after the upgrade (pings do not extend it). */
  welcomeTimeoutMs: 30_000,
  /** A machine has this long to open the data channel after an `open`. */
  openTimeoutMs: 10_000,
  /**
   * A one-shot request (a data channel open, an enrollment) answered 503 `not_leader` (the connection reached the
   * replica that does not lead) is sent again on a new connection this long (plus up to retryJitterPercent of it)
   * after, within the request's time.
   */
  notLeaderRetryMs: 250,
  /**
   * A machine leg refused with 503 not_leader or closed 1012 not_leader waits by the leader backoff, without raising
   * the back off's attempt count, while less than this has passed since the first not_leader of an unbroken row of them.
   */
  leaderSearchMs: 60_000,
  /** A machine tries at most this many data channels in any minute; it ignores an `open` beyond that. */
  maxChannelAttemptsPerMinute: 10,
  /**
   * A machine remembers at least this many channel ids it acted on (across machine legs and minutes) and ignores an
   * `open` for any of them.
   */
  rememberedChannelIds: 1024,
  /** Connections from one client address (IPv6: its /64) that have not authenticated; the next is refused (429). */
  maxUnauthenticatedPerAddress: 64,
  /** Connections that have not authenticated, from all addresses together (fixed: no setting changes it). */
  maxUnauthenticatedTotal: 4096,
  /** IPv6 client addresses are counted by this prefix. */
  ipv6PrefixBits: 64,
  /** Any message before authentication (the `auth` is about 200 bytes). */
  maxPreAuthMessageBytes: 4096,
  /** A control message after authentication. */
  maxControlMessageBytes: 1024 * 1024,
  /** A message on a data channel: the engine's own limit (a 50 MiB file in base64, plus room). */
  maxDataMessageBytes: 72 * 1024 * 1024,
  heartbeatIntervalMs: 20_000,
  /** A machine sends a heartbeat on a change at once, but never sooner than this after the last one. */
  minHeartbeatGapMs: 1000,
  /** A machine without a heartbeat for this long (on the service's clock) is offline, and its leg is closed. */
  offlineAfterMs: 60_000,
  /** RPA Control pings every machine leg and every waiting worker this often. */
  pingIntervalMs: 20_000,
  /** A machine that received nothing (ping or message) for this long closes the leg and connects again. */
  silenceTimeoutMs: 60_000,
  /** A machine gives up a connection attempt whose upgrade got no answer within this long, and backs off. */
  connectTimeoutMs: 60_000,
  /**
   * After a close frame was sent or received, an end waits at most this long for the peer to end the TCP connection,
   * then ends it itself.
   */
  closeHandshakeTimeoutMs: 1000,
  /** A second leg for a machine id: the first gets a ping and this long to answer. */
  duplicateProbeMs: 5000,
  /** After authentication, a machine sends at most maxMachineMessages control messages in any machineMessageWindowMs. */
  maxMachineMessages: 30,
  machineMessageWindowMs: 20_000,
  /** How long a worker waits for a free machine when it does not say. */
  defaultWaitMs: 300_000,
  maxWaitMs: 3_600_000,
  /** The Retry-After of a 503 from the replica that does not lead, and of a 429. */
  retryAfterSeconds: 1,
  /**
   * A client reads a larger Retry-After as this; one that is not a whole number of seconds, or given in two or more
   * headers, is ignored.
   */
  maxRetryAfterSeconds: 3600,
  /** Reconnecting: exponential backoff from backoffInitialMs to backoffMaxMs, with full jitter. */
  backoffInitialMs: 1000,
  backoffMaxMs: 60_000,
  /**
   * A machine waiting for approval, or refused by something that is not RPA Control, connects again after this long,
   * plus a random part of it (retryJitterPercent).
   */
  pendingRetryMs: 60_000,
  /**
   * A machine told it is revoked or released connects again after this long, plus a random part of it
   * (retryJitterPercent), for as long as the answer repeats: no answer stops a machine for good in version 1.
   */
  parkedRetryMs: 3_600_000,
  /**
   * The pending and parked waits, and a Retry-After that decides a wait, are lengthened by a random 0 to this percent
   * of themselves (one random number in [0, 1) per wait, so never by the whole percent), so a fleet refused together
   * does not come back together.
   */
  retryJitterPercent: 50,
  /** The backoff starts again only after the machine leg stayed authenticated (after welcome) this long. */
  stableAfterMs: 60_000,
  /** A machine's first connection attempt after its process starts waits a random time up to this long. */
  maxStartDelayMs: 5000,
  /** The X-RPA-Run header's value. */
  maxRunHeaderChars: 4096,
  /** JSON nesting: the message's object counts as 1. */
  maxJsonDepth: 32,
  /** UTF-16 code units, as JavaScript and .NET count a string's length. */
  maxBotNameChars: 200,
  maxErrorMessageChars: 2000,
  /**
   * A client reads at most this much of a refusal's body; a longer body is not an error body of this protocol, and the
   * status alone decides.
   */
  maxRefusalBodyBytes: 65_536,
  /** The run metadata's version: 1 up to this. */
  maxRunVersion: 2_147_483_647,
  /** Tokens in a `features` list. */
  maxFeatures: 32,
  /** Frames of one fragmented WebSocket message (more: close 1009); no fragment but the last may be empty (close 1002). */
  maxFragments: 8192,
  /** A sender's fragments are at least this long, except the last. */
  minFragmentBytes: 16_384,
  /** An enrollment token is used at most this many times, and for at most this many hours. */
  enrollmentTokenMaxUses: 500,
  enrollmentTokenMaxHours: 168,
});

/**
 * Every format, as a pattern. `^` and `$` mark the start and the very end of the value (no line break may follow).
 * Each implementation builds its checks from these exact texts.
 */
export const CONTROL_FORMATS = Object.freeze({
  /** A nonce, a policy hash, a step document hash, a key fingerprint, a token hash. */
  hex64: '^[0-9a-f]{64}$',
  channel: '^[0-9a-f]{32}$',
  /** Given by RPA Control at enrollment, from at least 128 random bits. */
  machineId: '^[A-Za-z0-9_-]{1,64}$',
  /** A machine, pool or queue name: unique and compared without ASCII case (A to Z only), sent and shown as first written. */
  name: '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$',
  /** An n8n workflow or execution id. */
  n8nId: '^[A-Za-z0-9_-]{1,64}$',
  version: '^[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}(?:-[0-9A-Za-z.-]{1,40})?$',
  errorCode: '^[a-z][a-z0-9_]{0,63}$',
  waitMs: '^(?:0|[1-9][0-9]{0,6})$',
  /** The host and port a machine dialled (see audienceOf in messages.mjs): lowercase, the port always written. */
  audience: '^[a-z0-9][a-z0-9.-]{0,252}:[1-9][0-9]{0,4}$',
  feature: '^[a-z0-9-]{1,32}$',
  /** A value of an open enumeration (mode, session, run mode, enrollment status). */
  enumValue: '^[A-Za-z][A-Za-z0-9]{0,31}$',
  base64url: '^[A-Za-z0-9_-]*$',
  bearer: '^Bearer (rpa_ck_[A-Za-z0-9_-]{43})$',
  signatureAuthorization: '^RPA-Signature ([A-Za-z0-9_-]{1,64}) ([A-Za-z0-9_-]{86})$',
  dataPath: '^/v1/data/([0-9a-f]{32})$',
  /** A queue's claim (next) or its items (add). The queue name has the name format, compared without ASCII case. */
  queuePath: '^/v1/queues/([A-Za-z0-9][A-Za-z0-9._-]{0,62})/(next|items)$',
  /** What a claimer does with one item it holds. */
  itemPath: '^/v1/items/([A-Za-z0-9_-]{1,64})/(complete|extend|defer)$',
  /** One item read by its id (GET); read by its reference, it is the queuePath with "items". */
  itemReadPath: '^/v1/items/([A-Za-z0-9_-]{1,64})$',
  watcher: '^[A-Za-z0-9_.:-]{1,128}$',
  /** A work queue item's status or failureKind in an answer: an open enumeration (a client keeps one it does not know). */
  queueEnumValue: '^[a-z][a-z0-9_]{0,31}$',
  queueItemId: '^[A-Za-z0-9_-]{1,64}$',
  lockToken: '^[A-Za-z0-9_-]{1,128}$',
  /** RFC 3339 in UTC with milliseconds, from the service's clock. Besides the pattern, a real time: 31 February is not. */
  time: '^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\\.[0-9]{3}Z$',
});

/**
 * Characters a bot name must not hold, as inclusive ranges of UTF-16 code units: control characters, and invisible and
 * direction characters. An explicit list, not a Unicode category, so every runtime refuses the same ones.
 */
export const BOT_NAME_REFUSED = Object.freeze([
  [0x0000, 0x001f], [0x007f, 0x009f], [0x00ad, 0x00ad], [0x061c, 0x061c], [0x180e, 0x180e],
  [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff],
].map((r) => Object.freeze(r)));

/**
 * The values each open enumeration knows today. A parser accepts any value of the enumValue format and returns it as
 * given; a receiver records a value it does not know. An enrollment status that is not `active` counts as not active.
 */
export const CONTROL_ENUMS = Object.freeze({
  heartbeatMode: Object.freeze(['unattended', 'autoSignIn', 'signedIn']),
  heartbeatSession: Object.freeze(['active', 'disconnected', 'signedOut', 'other']),
  runMode: Object.freeze(['run', 'repair', 'proof', 'import', 'try']),
  enrollStatus: Object.freeze(['active', 'pending']),
});

/** What each purpose of a signature signs, after the protocol and the purpose, in order. */
export const CONTROL_PURPOSES = Object.freeze({
  machine: Object.freeze(['audience', 'machineId', 'nonce']),
  data: Object.freeze(['audience', 'machineId', 'channel', 'nonce']),
  enroll: Object.freeze(['audience', 'name', 'publicKey', 'tokenHash']),
  'enroll-current-key': Object.freeze(['audience', 'name', 'publicKey', 'tokenHash']),
});

/**
 * Every error code: the HTTP status it is answered with before or instead of an upgrade, the WebSocket close code it
 * ends a connection with (null where the code is never sent that way), who sends it, and what a machine and a worker
 * do when they get it (see reconnectAction in messages.mjs): "retry" (back off and connect again), "pending" (connect
 * again after pendingRetryMs plus up to retryJitterPercent of it), "parked" (a machine only: connect again after
 * parkedRetryMs plus up to retryJitterPercent of it) or "stop" (a worker only); null where that side never gets the
 * code. unknown_type is a parser's result
 * only: a receiver ignores a message of a type it does not know, and no peer closes a connection over it.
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
});
for (const v of Object.values(CONTROL_ERRORS)) Object.freeze(v);

/**
 * The close codes a machine sends on its machine leg for reasons of its own, besides an error code's close code
 * (invalid_message, too_large) and the WebSocket frame rules' 1002 and 1007. RPA Control never decides anything on
 * them, and a machine never decides on a close it sent itself: after each it backs off and connects again, except after
 * a `revoked` message, when it is parked.
 */
export const MACHINE_CLOSES = Object.freeze({
  /** Nothing (ping or message) received for silenceTimeoutMs. */
  silence: 1001,
  /** No `welcome` within welcomeTimeoutMs of the upgrade. */
  welcomeTimeout: 1001,
  /** The machine's service stops. */
  shutdown: 1001,
  /** The machine could not sign the challenge (its key is not usable). */
  signingFailed: 1011,
  /** After a `revoked` message on a connection where it had sent its `auth`. */
  afterRevoked: 1000,
});

/**
 * The statuses of a work queue item, as stored. deferred: its "not before" time is in the future; review: a person
 * decides (it failed after a write may have gone out, a defer found it deferred maxDeferrals times already, or its
 * lock ran out with no result).
 */
export const QUEUE_ITEM_STATUSES = Object.freeze(['new', 'deferred', 'in_progress', 'done', 'failed', 'review']);
/**
 * What a failed item's failureKind says: a business rule refused it, something broke, or an admin cancelled it while it
 * waited.
 */
export const FAILURE_KINDS = Object.freeze(['business', 'system', 'cancelled']);
/** How a claimer completes an item: done, or failed as one of FAILURE_KINDS. */
export const QUEUE_OUTCOMES = Object.freeze(['done', 'business', 'system']);
/**
 * The statuses in which the service does nothing more with an item by itself: an item answer (complete, extend, defer
 * and the read of one item) says `final: true` for them. Only a person changes such an item (a resolve of one in review).
 * The service's own rule: a client reads `final` and keeps no list of its own (constants.json does not hold it).
 */
export const FINAL_STATUSES = Object.freeze(['done', 'failed', 'review']);

/**
 * POST /v1/queues/<queue>/next: max 1..maxItems, waitMs 0..maxWaitMs, lockSeconds minLockSeconds..maxLockSeconds, limit
 * 1..maxLimit. A queue's own lock setting (the most a claim or an extend is granted) is defaultLockSeconds unless set
 * otherwise, at most maxLockSeconds. A client key holds at most maxWaitingClaims claims waiting at once (a peek is not one).
 */
export const QUEUE_NEXT = Object.freeze({
  maxItems: 50, maxWaitMs: 25_000, minLockSeconds: 30, maxLockSeconds: 3600, maxLimit: 100, defaultLockSeconds: 3600, maxWaitingClaims: 100,
});
/**
 * A queue item's payload and result as JSON text (bytes of UTF-8), its error text (UTF-16 code units); over: 413
 * too_large. A claim answer and an add request as a whole, in bytes. An add holds 1 to maxAddItems items; a reference
 * is 1 to maxReferenceChars characters (code points); a priority 0 to maxPriority (higher is claimed sooner). A defer
 * names a time minDeferSeconds to maxDeferSeconds ahead of RPA Control's clock; an add's deferUntil at most
 * maxDeferSeconds ahead, and may name a maxDeferrals of 1 to maxDeferrals (at the shortest defer, 10,000 deferrals are
 * more than three days). The review list (GET /v1/review) holds at most maxReviewItems items, the oldest in review first.
 */
export const QUEUE_LIMITS = Object.freeze({
  maxPayloadBytes: 262_144, maxResultBytes: 262_144, maxErrorChars: 8192, maxClaimAnswerBytes: 16 * 1024 * 1024,
  maxAddItems: 100, maxAddBytes: 16 * 1024 * 1024, maxReferenceChars: 256, maxPriority: 100, minDeferSeconds: 30, maxDeferSeconds: 30 * 24 * 3600,
  maxReviewItems: 100, maxDeferrals: 10_000,
});
/**
 * What a queue in RPA Queue feeds (the browser service or one Windows pool) and its limit on runs at once: the service's
 * own rules, not part of the wire protocol (constants.json does not hold them). A limit is a whole number from 1 to
 * maxRunsAtOnce. A queue whose claim with room ended keeps its turn for claimGraceMs after it, because the RPA Queue
 * Trigger polls again at once when a poll ends (and about a second after a refusal it may retry): a free place does not
 * go to another queue in that gap. A claim whose caller went away (a workflow switched off) keeps no turn.
 */
export const QUEUE_TARGETS = Object.freeze({ maxRunsAtOnce: 10_000, claimGraceMs: 3_000 });
/**
 * How RPA Queue follows the machines of the Windows pools its queues feed (src/pool-read.mjs), when it has RPA Control's
 * address: the replica that leads asks GET /v1/pools every intervalMs, one request at a time, each ended after
 * requestTimeoutMs (its answer read in full by then), and reads at most maxAnswerBytes of an answer. A read that gets no
 * answer, none in time, a 429 or a 5xx is tried again after retryMs. An answer is used for freshMs from when it was asked
 * for, and such a failed read does not replace it: with none newer, a followed pool takes no run. The service's own
 * rules, not part of the wire protocol (constants.json does not hold them).
 */
export const QUEUE_POOL_READ = Object.freeze({ intervalMs: 3_000, retryMs: 500, requestTimeoutMs: 5_000, freshMs: 15_000, maxAnswerBytes: 65_536 });
/**
 * POST /v1/audit: one event as JSON text, in bytes of UTF-8; events in one request; the request's body, in bytes. Over
 * any of them: 413 too_large.
 */
export const AUDIT_LIMITS = Object.freeze({ maxEventBytes: 65_536, maxEvents: 100, maxBodyBytes: 1_048_576 });
/**
 * POST /v1/enroll: the most of a request's body RPA Control reads, in bytes; a larger one is refused 413 too_large
 * before more of it is read. Enrollment is the one request a caller makes before it has any identity, so it gets a
 * limit sized for it, not the control message's 1 MiB. The largest enrollment request the protocol allows is 476 bytes
 * in compact JSON (the token, a name of 63 characters, the public key, the proof and the optional currentKeyProof);
 * 16 KiB leaves more than 30 times that for whitespace and for fields a later version adds. RPA Control's own limit
 * on what it reads, not a value peers share: it is not in constants.json, and no peer checks it.
 */
export const ENROLL_LIMITS = Object.freeze({ maxBodyBytes: 16_384 });
