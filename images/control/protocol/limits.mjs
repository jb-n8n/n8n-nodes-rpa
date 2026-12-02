// The names and limits of rpa-control/1, the protocol between RPA Control, the n8n workers and the Windows machines.
// docs/reference/rpa-control-protocol.md describes it; protocol/fixtures/constants.json holds the same values, and the
// engine (packages/engine/src/desktop/control-protocol.ts) and the RPA Supervisor
// (desktop/runner/src/Rpa.Supervisor.Core/Control/ControlMessages.cs) check theirs against it. Zero dependencies.

export const CONTROL_PROTOCOL = 'rpa-control/1';

/** Headers of the protocol, as written on the wire (HTTP header names are compared without case). */
export const CONTROL_HEADERS = Object.freeze({
  /** On the worker's 101 answer: the name of the machine the run got. */
  machine: 'X-RPA-Machine',
  /** On the worker's 101 answer: the channel id. */
  channel: 'X-RPA-Channel',
  /** On the worker's request: the SHA-256 of the instance policy the worker read, 64 lowercase hex digits. */
  policyHash: 'X-RPA-Policy-Hash',
  /** On the worker's request: the run metadata, JSON in base64url. */
  run: 'X-RPA-Run',
});

export const CONTROL_PATHS = Object.freeze({
  /** The machine leg (WebSocket). */
  machine: '/v1/machine',
  /** The worker leg (WebSocket). */
  connect: '/v1/connect',
  /** A data channel (WebSocket) is this followed by the channel id. */
  data: '/v1/data/',
  /** Enrollment (POST, JSON). */
  enroll: '/v1/enroll',
});

/**
 * Every secret the service issues is its type's prefix, then 32 random bytes in base64url without padding (43
 * characters). The prefix makes a leaked secret recognisable, and a secret of one type is never accepted as another.
 */
export const CONTROL_SECRET_PREFIXES = Object.freeze({
  enrollmentToken: 'rpa_et_',
  clientKey: 'rpa_ck_',
  /** The break-glass admin key. */
  adminKey: 'rpa_ak_',
  /** The console's session cookie value. */
  sessionCookie: 'rpa_cs_',
  /** The secret a worker and a machine agree on to resume a channel. */
  channelSecret: 'rpa_ch_',
});

export const CONTROL_LIMITS = Object.freeze({
  /** A machine has this long after the upgrade to authenticate, and after an open or resume to open the data channel. */
  authTimeoutMs: 10_000,
  /** Sockets from one address that have not authenticated yet; the next is refused (too_many_connections). */
  maxUnauthenticatedPerAddress: 64,
  /** A control message, and anything a peer sends before it has authenticated. */
  maxControlMessageBytes: 1024 * 1024,
  /** A message on a data channel: the engine's own limit (a 50 MiB file in base64, plus room). */
  maxDataMessageBytes: 72 * 1024 * 1024,
  heartbeatIntervalMs: 20_000,
  /** A machine without a heartbeat for this long is offline. */
  offlineAfterMs: 60_000,
  /** How long a worker waits for a free machine when it does not say. */
  defaultWaitMs: 300_000,
  maxWaitMs: 3_600_000,
  /** The Retry-After of a 503 from the replica that does not lead. */
  retryAfterSeconds: 1,
  /** The X-RPA-Run header's value. */
  maxRunHeaderChars: 4096,
  /** JSON nesting: the message's object counts as 1. */
  maxJsonDepth: 32,
  /** UTF-16 code units, as JavaScript and .NET count a string's length. */
  maxBotNameChars: 200,
  maxErrorMessageChars: 2000,
});

/**
 * Every error code: the HTTP status it is answered with before or instead of an upgrade, and the WebSocket close code
 * it ends a connection with. null where the code is never sent that way. unknown_type is a parser's result only: a
 * receiver ignores a message of a type it does not know.
 */
export const CONTROL_ERRORS = Object.freeze({
  invalid_message: { http: 400, close: 4400 },
  unknown_type: { http: null, close: null },
  too_large: { http: 413, close: 1009 },
  unauthorized: { http: 401, close: 4401 },
  forbidden: { http: 403, close: null },
  policy_invalid: { http: 403, close: null },
  token_invalid: { http: 403, close: null },
  proof_invalid: { http: 400, close: null },
  name_taken: { http: 409, close: null },
  no_free_machine: { http: 409, close: null },
  lock_lost: { http: 409, close: null },
  machine_revoked: { http: 410, close: 4410 },
  machine_pending: { http: null, close: 4403 },
  machine_released: { http: null, close: 4404 },
  auth_timeout: { http: null, close: 4408 },
  machine_duplicate: { http: null, close: 4409 },
  too_many_connections: { http: 429, close: null },
  not_leader: { http: 503, close: 1012 },
  internal_error: { http: 500, close: 1011 },
});
for (const v of Object.values(CONTROL_ERRORS)) Object.freeze(v);

/** The statuses of a work queue item. deferred: its "not before" time is in the future; the service makes it new then. */
export const QUEUE_ITEM_STATUSES = Object.freeze(['new', 'deferred', 'in_progress', 'done', 'failed', 'review', 'abandoned']);
/** What a failed item's failureKind says: a business rule refused it, or something broke. */
export const FAILURE_KINDS = Object.freeze(['business', 'system']);

/** POST /v1/queues/<queue>/next: max 1..maxItems, waitMs 0..maxWaitMs, lockSeconds minLockSeconds..maxLockSeconds, limit 1..maxLimit. */
export const QUEUE_NEXT = Object.freeze({ maxItems: 50, maxWaitMs: 25_000, minLockSeconds: 30, maxLockSeconds: 3600, maxLimit: 100 });
/** A queue item's payload and result as JSON text (bytes of UTF-8), its error text (UTF-16 code units). Over: 413 too_large. */
export const QUEUE_LIMITS = Object.freeze({ maxPayloadBytes: 262_144, maxResultBytes: 262_144, maxErrorChars: 8192 });
/** One audit event as JSON text, in bytes of UTF-8. */
export const AUDIT_LIMITS = Object.freeze({ maxEventBytes: 65_536 });
