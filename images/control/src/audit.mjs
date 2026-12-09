// The audit outbox: what RPA Control records about what it does itself, and the delivery of every stored event to the
// receiver an operator configures (a SIEM's HTTPS collector).
//
// Writing. recordEvent(client, name, fields) writes one event inside the caller's transaction, as its LAST statement,
// so an event exists exactly when the change it records was committed, and a change that fails or is refused leaves
// none. The event's source is this service (AUDIT_SOURCE: rpa-queue or rpa-control), its instance a random UUID per process start, and its number
// (`seq`) counts from 0 per instance without a gap: the next number is taken from the instance's row of
// audit_sequences, whose row lock holds the next writer of the same instance until this transaction ends (a rollback
// gives the number back). Taking that lock last keeps the lock order the same everywhere (the changed rows, then the
// sequence), so two writers never wait for each other in a circle. Events with no change of their own (a data channel's
// open and end, a machine leg's connect and disconnect, refused admin requests) are written by createAudit's record()
// and emit() in a statement of their own.
//
// What an event holds: { v, id, time, source, instance, seq, event, actor, ... } and the fields of its kind (see
// AUDIT_EVENTS and docs/reference/audit-events.md). Names of machines, pools and client keys, ids, the run metadata a
// worker declared, and an address are fine. Never a secret, a token, a key, a password, a hash of one, or a step value:
// callers pass fields they chose, and every string is passed through the log's redact() as well, so a secret of this
// service's shape cannot reach the outbox by a mistake (a declared bot name that looks like a key included).
//
// Events with no change of their own record what this process saw (a connection, a channel, a refusal), under its own
// instance and numbers, and change no shared state: they are written by any replica, leading or not, so a replica that
// stops leading still records the connections it closes. Events of a change are written in that change's transaction,
// which is a leader's write (leader.mjs).
//
// Delivery (createAudit, when an audit address is configured) belongs to the replica that leads (leader.mjs): a round
// runs only while it leads, its writes are the leader's (checked against its epoch), and a request in flight is
// aborted when it stops leading, so it has ended before another replica can lead and deliver (the fence comes 3 s
// before a takeover). Events are delivered in lanes, one per outbox source: this service's own (AUDIT_SOURCE)
// and rpa-node:<key id> for each audit key that posted events (audit-intake.mjs). A lane is the order, the backoff, the
// batch size and the days of retries of its own events, so an event the receiver refuses holds only the events of its
// own source: an audit key's event can never hold back RPA Control's own events, or another key's. Each round, for
// each lane with events waiting (rpa-control first, then the others by their oldest event), it takes that lane's
// oldest undelivered events by seq (at most AUDIT_DELIVERY.batchEvents, and batchBytes of JSON), POSTs them as JSON
// lines to the address with X-RPA-Signature: sha256=<hex HMAC-SHA256 of the body with the configured key>, and marks
// them delivered on any 2xx answer. Anything else counts as a failed attempt of that lane: the batch is tried again
// after a backoff that doubles from minBackoffMs to maxBackoffMs, and the lane's events behind it wait, so the events
// of each instance reach the receiver in the order of their numbers. An outage (no answer in requestTimeoutMs, a TLS
// or network error, 408, 429 or 5xx) ends the round after that lane, so an outage costs one failed request per round;
// it is recorded on the lane that tried, and the other lanes try in their turn. A 413 answer halves the lane's batch
// (events and bytes) and sends it again at once, down to one event; the smaller size is kept while the lane has events
// waiting. One event refused alone with 413 waits out the backoff and counts its own days of retries, not the events'
// behind it. When a lane's delivery has failed for retryDays in a row (no request of it succeeded since), the events
// that waited all that time are marked abandoned_at (looked for once a minute, abandonCheckMs, and in the first round
// of each lead), counted (rpa_control_audit_outbox_abandoned) and kept: the database refuses to delete an event that
// was not delivered. Events behind them are tried next. Delivery is at least
// once: an answer lost after the receiver stored a batch sends it again, and the receiver drops a repeat by the event's
// `id` (or by source, instance and seq, with clientKey.id for an event that has one). A delivered event is deleted retentionDays after its delivery, by the
// database's clock. With no audit address nothing is delivered, abandoned or deleted: the outbox keeps every event.
// The marks are written as now(): the outbox's guard (migration 0005) takes them only once, at the time of their
// transaction, and deletes only a delivered row at least a day old.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import { redact } from './log.mjs';
import { IMAGE_ROLE, PRODUCT } from './role.mjs';

/** The source of the events this service writes itself: rpa-queue in RPA Queue, rpa-control in RPA Control (role.mjs). */
export const AUDIT_SOURCE = IMAGE_ROLE.auditSource;
/** This process's instance: a random UUID per start. */
export const AUDIT_INSTANCE = randomUUID();
/** The signature header of every delivery. */
export const SIGNATURE_HEADER = 'X-RPA-Signature';
/** The version of the event format (`v`). */
export const AUDIT_EVENT_VERSION = 1;

/**
 * The events RPA Control writes, and when. docs/reference/audit-events.md has one row for each, with its fields (a test
 * holds the page to this list).
 */
export const AUDIT_EVENTS = Object.freeze({
  'bot.run': `a data channel opened (phase start) and ended (phase end): every desktop run through ${PRODUCT}`,
  'machine.enroll': 'a machine enrolled, with the enrollment token whose use it spent (a repeat and a move to a new key included)',
  'machine.approve': 'an admin approved a pending machine',
  'machine.release': 'an admin released a machine, so its name can enroll again',
  'machine.revoke': 'an admin revoked a machine and its key',
  'machine.connect': 'a machine leg was welcomed',
  'machine.disconnect': 'a machine leg ended',
  'machine.duplicate': 'a second connection for a connected machine was refused (a cloned disk)',
  'token.create': 'an admin made an enrollment token',
  'token.revoke': 'an admin ended an enrollment token',
  'client-key.create': 'an admin made a client key, or queue-key made one for work queues inside the container (actor container-command)',
  'client-key.revoke': 'an admin revoked a client key',
  'client-key.rotate': 'an admin made the second value of a client key',
  'client-key.revoke-value': 'an admin ended one value of a client key',
  'key.use': 'a request to the admin API with the admin key (outcome ok), or refused without a valid one (outcome refused, counted per minute)',
  'control.failover': 'a replica took the lead: the lease was given up (reason released) or ran out (reason expired, an alert)',
  'console.sign-in': 'a user signed in to the console with single sign-on and got a session',
  'console.sign-in-refused': 'a sign-in to the console was refused (no role, the identity provider refused it, or it was not one this browser started), with the reason',
  'console.sign-out': 'a user signed out of the console',
  'console.refused': "a console request was refused for the user's role or for a missing or wrong CSRF token",
  'console.sessions-end': "an admin ended every console session of a person (they are signed out at their next request)",
  'queue.item.failed': 'a claimer completed a work queue item as failed: a business failure, or a system failure with no attempt left',
  'queue.item.review': 'a work queue item went to review: a system failure after a write may have gone out, deferred as often as its claimer allows, or its lock ran out (an alert)',
  'queue.item.resolve': 'a work queue item left review (an admin decided it, or its claimer completed it after its lock ran out), or an admin cancelled one that waited',
  'queue.peek': 'a client key read the ready items of a work queue without claiming them, or one item with its payload',
  'queue.feeds.limit': 'the limit on runs at once of what work queues feed (the browser service or a Windows pool) was set with the first queue that feeds it, or changed by an admin',
  'queue.create': 'a work queue was made (through the admin API, the console, or queue-key inside the container), with what it feeds',
});

/** How delivery works: the numbers the page documents. */
export const AUDIT_DELIVERY = Object.freeze({
  /** Delivery that fails for this long in a row gives up the events that waited all that time (abandoned). */
  retryDays: 7,
  /** Events in one request at most. */
  batchEvents: 100,
  /** Bytes of JSON lines in one request at most (one event of up to 64 KiB is always sent). */
  batchBytes: 1024 * 1024,
  /** The first wait after a failed attempt; it doubles with each further one. */
  minBackoffMs: 1_000,
  /** The longest wait between two attempts. */
  maxBackoffMs: 300_000,
  /** One request: no answer within this is a failed attempt. */
  requestTimeoutMs: 30_000,
  /**
   * How often the outbox is looked at, at least (and whether this replica leads): a lane that waits out its backoff
   * never makes another lane's new event wait longer than this.
   */
  pollMs: 2_000,
  /** How often events past their days of retries are looked for, at most (and at the first round of each lead). */
  abandonCheckMs: 60_000,
  /** Refused admin requests are written as one key.use event per this window. */
  refusedWindowMs: 60_000,
  /** Addresses one refused-requests event names at most. */
  refusedAddresses: 10,
  /** Events written outside a change that wait in memory for the database at most (the oldest are dropped). */
  maxUnwritten: 10_000,
  /** How often those are tried again. */
  unwrittenRetryMs: 5_000,
});

const STATUS_KEY = 'audit.delivery';

/** A copy of the value with every string passed through redact(): no secret of this service's shape gets through. */
function scrub(value, depth = 0) {
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value !== 'object' || depth > 6) return value;
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[redact(k)] = scrub(v, depth + 1);
  return out;
}

/**
 * Writes one event: inside the caller's transaction, as its last statement (the sequence row's lock is taken here).
 * Resolves to { id, seq } (seq: the event's number within its instance).
 * @param {{ query: Function }} db a client inside the transaction of the change, or the pool for an event of its own
 * @param {string} event a name of AUDIT_EVENTS
 * @param {Record<string, unknown>} [fields]
 * @param {{ instance?: string, time?: Date }} [options] instance: tests stand in for another process
 */
export async function recordEvent(db, event, fields = {}, { instance = AUDIT_INSTANCE, time = new Date() } = {}) {
  if (!Object.hasOwn(AUDIT_EVENTS, event)) throw new TypeError(`${event} is not an audit event of ${PRODUCT}`);
  const id = randomUUID();
  const body = scrub({ ...fields, v: AUDIT_EVENT_VERSION, id, time: time.toISOString(), source: AUDIT_SOURCE, event });
  const { rows } = await db.query(
    `WITH n AS (
       INSERT INTO audit_sequences (source, source_instance, next_seq) VALUES ($1, $2, 1)
       ON CONFLICT (source, source_instance) DO UPDATE SET next_seq = audit_sequences.next_seq + 1, updated_at = now()
       RETURNING next_seq - 1 AS seq
     )
     INSERT INTO audit_outbox (source, source_instance, source_seq, event)
     SELECT $1, $2, n.seq, $3::jsonb || jsonb_build_object('instance', $2::text, 'seq', n.seq) FROM n
     RETURNING source_seq`,
    [AUDIT_SOURCE, instance, JSON.stringify(body)],
  );
  return { id, seq: Number(rows[0].source_seq) };
}

/** The X-RPA-Signature value of a body: sha256= and the HMAC-SHA256 of its bytes with the key, in lowercase hex. */
export function signBody(key, body) {
  return `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;
}

/** Whether `header` is the signature of `body` with `key` (compared in constant time). The receiver's check. */
export function verifySignature(key, body, header) {
  const m = /^sha256=([0-9a-f]{64})$/.exec(typeof header === 'string' ? header : '');
  if (!m) return false;
  const expected = createHmac('sha256', key).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(m[1], 'hex'));
}

/** What a failed attempt is recorded as: a status or an error code, never a message, a body or the address. */
function attemptError(err) {
  if (typeof err?.status === 'number') return `HTTP ${err.status}`;
  const code = typeof err?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(err.code) ? err.code : 'error';
  return code;
}

/**
 * POSTs the body to the endpoint over HTTPS, following no redirect. Resolves on a 2xx answer; rejects with { status }
 * for another status, or with an error whose code says why (ETIMEDOUT for no answer in time, ABORT_ERR when `signal`
 * aborted it).
 */
export function postBatch(endpoint, body, { timeoutMs = AUDIT_DELIVERY.requestTimeoutMs, signal } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'application/x-ndjson',
      'Content-Length': String(body.length),
      [SIGNATURE_HEADER]: signBody(endpoint.hmacKey, body),
      'User-Agent': AUDIT_SOURCE,
    };
    if (endpoint.authorization !== undefined) headers.Authorization = endpoint.authorization;
    const req = httpsRequest(endpoint.url, {
      method: 'POST',
      headers,
      ...(endpoint.ca !== undefined ? { ca: [...rootCertificates, endpoint.ca] } : {}),
      ...(signal !== undefined ? { signal } : {}),
      minVersion: 'TLSv1.2',
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('no answer in time'), { code: 'ETIMEDOUT' })), timeoutMs);
    req.on('response', (res) => {
      // The answer's body is read and dropped: nothing of it is kept or logged.
      res.on('data', () => {});
      res.on('error', () => {});
      res.on('end', () => {
        clearTimeout(timer);
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.statusCode);
        else reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }));
      });
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(body);
  });
}

const iso = (d) => (d === null || d === undefined ? null : new Date(d).toISOString());

/**
 * What `control audit` shows: where events go (the host only), the backlog, the oldest undelivered event, the abandoned
 * ones, and the last delivery and the last error (from any replica). Never the address's path or query.
 * @param {{ query: Function }} db
 * @param {{ endpoint?: { host: string } }} settings config.audit
 * @param {{ except?: string }} [options] except: the id of an event to leave out (the key.use of the request asking)
 */
export async function auditStatus(db, settings, { except } = {}) {
  // Each count through a partial index that holds only the rows it counts (as the metrics read, metrics.mjs): the
  // waiting events through those of migrations 0001, 0005 and 0010, the abandoned ones through 0012's. The oldest is the
  // first waiting one by seq, the order events were stored in. Without an audit address every event waits, and this
  // count, asked for by hand, counts them all.
  const counts = await db.query(
    `WITH oldest AS (
       SELECT created_at FROM audit_outbox
        WHERE delivered_at IS NULL AND abandoned_at IS NULL AND (event->>'id') IS DISTINCT FROM $1::text
        ORDER BY seq LIMIT 1
     )
     SELECT (SELECT count(*) FROM audit_outbox
              WHERE delivered_at IS NULL AND abandoned_at IS NULL AND (event->>'id') IS DISTINCT FROM $1::text) AS backlog,
            (SELECT count(*) FROM audit_outbox WHERE abandoned_at IS NOT NULL) AS abandoned,
            (SELECT created_at FROM oldest) AS oldest,
            extract(epoch FROM now() - (SELECT created_at FROM oldest)) AS age`,
    [except ?? null],
  );
  const status = await db.query('SELECT value FROM settings WHERE key = $1', [STATUS_KEY]);
  const c = counts.rows[0] ?? {};
  const s = status.rows[0]?.value ?? {};
  return {
    endpoint: settings?.endpoint?.host ?? null,
    backlog: Number(c.backlog ?? 0),
    oldestUndeliveredAt: iso(c.oldest),
    oldestUndeliveredSeconds: c.age === null || c.age === undefined ? null : Math.floor(Number(c.age)),
    abandoned: Number(c.abandoned ?? 0),
    lastDeliveredAt: s.lastDeliveredAt ?? null,
    lastError: s.lastError ?? null,
    lastErrorAt: s.lastErrorAt ?? null,
  };
}

/**
 * The audit of a running service: events written outside a change, refused admin requests counted, and the delivery.
 * @param {{ pool: { query: Function }, settings: { endpoint?: object, retentionDays: number }, log: any,
 *   now?: () => number, random?: () => number, instance?: string, post?: typeof postBatch,
 *   leader?: { isLeader: () => boolean, fenced: { query: Function }, subscribe: Function } }} options settings:
 *   config.audit; now: the clock delivery acts on (ms); post: how a batch is sent; leader: this replica's leadership
 *   (leader.mjs): delivery runs only while it leads, with its checked writes (without one, as the tests of delivery
 *   alone run it, it always delivers)
 */
export function createAudit({ pool, settings, log, now = Date.now, random = Math.random, instance = AUDIT_INSTANCE, post = postBatch, leader }) {
  /** Where delivery writes: the leader's checked writes. Events are written through the pool (see the top). */
  const db = leader?.fenced ?? pool;
  /** The request in flight, aborted when this replica stops leading. */
  let inFlightPost;
  /** When this process last looked for events past their days of retries, on the delivery clock (-Infinity: never in this lead). */
  let lastAbandonCheck = -Infinity;
  leader?.subscribe((change) => {
    if (!change.leading) inFlightPost?.abort();
    // A lead that ends or begins: the first round of the next lead looks for events past their days of retries.
    lastAbandonCheck = -Infinity;
  });
  const endpoint = settings?.endpoint;
  const retentionDays = settings?.retentionDays ?? 30;
  const counters = { delivered: 0, failures: 0, abandoned: 0 };
  /** Events written outside a change that the database did not take yet: [name, fields, time]. */
  const unwritten = [];
  /** Writes of emit() not settled yet: the stop waits for them. */
  const inFlight = new Set();
  let unwrittenTimer;
  let unwrittenDropped = 0;
  let refused;
  let loopTimer;
  let running = false;
  let ticking;
  let closed = false;
  let lastRetention = -Infinity;
  /**
   * The delivery lanes, by outbox source, while they have events waiting: failing (a delivery of the lane failed and
   * none succeeded since; true at first, in case another process left events marked), limit (the largest batch:
   * halved on each 413 answer, never grown back) and beforeHalving (the limit before a run of 413 answers began to
   * halve it, put back if the run ends on one event alone).
   */
  const lanes = new Map();
  const laneOf = (source) => {
    let lane = lanes.get(source);
    if (lane === undefined) {
      lane = { failing: true, limit: { events: AUDIT_DELIVERY.batchEvents, bytes: AUDIT_DELIVERY.batchBytes }, beforeHalving: null };
      lanes.set(source, lane);
    }
    return lane;
  };

  const write = (event, fields, time) => recordEvent(pool, event, fields, { instance, time });

  async function writeUnwritten() {
    unwrittenTimer = undefined;
    while (unwritten.length > 0) {
      const [event, fields, time] = unwritten[0];
      try {
        await write(event, fields, time);
      } catch (err) {
        log.warn('audit events wait for the database', { error: err, waiting: unwritten.length });
        if (!closed) scheduleUnwritten();
        return;
      }
      unwritten.shift();
    }
    if (unwrittenDropped > 0) {
      log.error('audit events were dropped: the database did not take them in time', { dropped: unwrittenDropped });
      unwrittenDropped = 0;
    }
  }
  function scheduleUnwritten() {
    if (unwrittenTimer !== undefined) return;
    unwrittenTimer = setTimeout(() => {
      writeUnwritten();
    }, AUDIT_DELIVERY.unwrittenRetryMs);
    unwrittenTimer.unref?.();
  }

  /** Writes the refused admin requests counted in the window that ended. */
  function flushRefused() {
    if (refused === undefined) return undefined;
    const r = refused;
    refused = undefined;
    clearTimeout(r.timer);
    return emit('key.use', {
      actor: 'unknown',
      key: 'admin',
      outcome: 'refused',
      code: 'unauthorized',
      count: r.count,
      addresses: [...r.addresses],
      firstAt: new Date(r.firstAt).toISOString(),
      lastAt: new Date(r.lastAt).toISOString(),
    });
  }

  /**
   * Writes an event that records no change of its own, in a statement of its own. On a database error it waits in
   * memory and is tried again (with the time it happened), up to maxUnwritten events. Resolves to whether it was written
   * now; never rejects.
   */
  function emit(event, fields = {}) {
    const time = new Date();
    if (unwritten.length > 0) {
      queue(event, fields, time);
      return Promise.resolve(false);
    }
    const writing = write(event, fields, time).then(
      () => true,
      (err) => {
        log.warn('an audit event waits for the database', { event, error: err });
        queue(event, fields, time);
        return false;
      },
    );
    inFlight.add(writing);
    writing.finally(() => inFlight.delete(writing));
    return writing;
  }
  function queue(event, fields, time) {
    unwritten.push([event, fields, time]);
    while (unwritten.length > AUDIT_DELIVERY.maxUnwritten) {
      unwritten.shift();
      unwrittenDropped++;
    }
    if (!closed) scheduleUnwritten();
  }

  /** Adds to the delivery status `control audit` shows (one settings row, made by the first delivery). */
  const noteStatus = (patch) => db.query(
    `INSERT INTO settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = settings.value || EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [STATUS_KEY, JSON.stringify(patch), instance],
  );
  const leads = () => leader === undefined || leader.isLeader();

  /**
   * One round of delivery, while this replica leads: events past their days of retries abandoned (looked for once per
   * abandonCheckMs, and in the first round of each lead), delivered events past their retention deleted (once an
   * hour), then one batch from the oldest undelivered event. Resolves to { delivered, failed, abandoned, waitMs }:
   * waitMs is when the lanes that have events waiting are due next (0: go on at once); the loop looks again after
   * pollMs at the latest.
   */
  async function tick() {
    const result = { delivered: 0, failed: 0, abandoned: 0, waitMs: AUDIT_DELIVERY.pollMs };
    if (endpoint === undefined) return result;
    if (!leads()) {
      // When it leads again, another replica may have delivered or failed meanwhile.
      lanes.clear();
      lastAbandonCheck = -Infinity;
      return result;
    }
    const at = new Date(now());
    // Looking for them reads every waiting event (failing_since has no index), and a backlog is drained in rounds that
    // follow each other at once: once a minute is enough for days of retries, and costs the same however long the
    // backlog is.
    if (at.getTime() - lastAbandonCheck >= AUDIT_DELIVERY.abandonCheckMs) {
      lastAbandonCheck = at.getTime();
      const gaveUp = await db.query(
        `UPDATE audit_outbox SET abandoned_at = now()
          WHERE delivered_at IS NULL AND abandoned_at IS NULL AND failing_since < $1::timestamptz - make_interval(days => $2)`,
        [at, AUDIT_DELIVERY.retryDays],
      );
      if (gaveUp.rowCount > 0) {
        result.abandoned = gaveUp.rowCount;
        counters.abandoned += gaveUp.rowCount;
        log.error('audit events were not delivered within their days of retries and are abandoned (kept in the outbox)', { events: gaveUp.rowCount, days: AUDIT_DELIVERY.retryDays });
      }
    }
    if (at.getTime() - lastRetention >= 3_600_000) {
      lastRetention = at.getTime();
      // The database's clock, which the guard checks too (it refuses a delivered row younger than a day).
      await db.query(
        `DELETE FROM audit_outbox WHERE seq IN (
           SELECT seq FROM audit_outbox
            WHERE delivered_at IS NOT NULL AND abandoned_at IS NULL
              AND created_at < now() - make_interval(days => $1) AND delivered_at < now() - make_interval(days => $1)
            LIMIT 10000)`,
        [retentionDays],
      );
    }
    // The lanes with events waiting: rpa-control first, then by their oldest event. One index probe per source
    // (migration 0010's index on source and seq), however many events wait.
    const { rows: waiting } = await db.query(
      `WITH RECURSIVE s AS (
         (SELECT source FROM audit_outbox WHERE delivered_at IS NULL AND abandoned_at IS NULL ORDER BY source LIMIT 1)
         UNION ALL
         SELECT (SELECT o.source FROM audit_outbox o
                  WHERE o.delivered_at IS NULL AND o.abandoned_at IS NULL AND o.source > s.source ORDER BY o.source LIMIT 1)
           FROM s WHERE s.source IS NOT NULL
       )
       SELECT source FROM s WHERE source IS NOT NULL
        ORDER BY source <> $1, (SELECT min(o.seq) FROM audit_outbox o WHERE o.source = s.source AND o.delivered_at IS NULL AND o.abandoned_at IS NULL)`,
      [AUDIT_SOURCE],
    );
    for (const source of [...lanes.keys()]) if (!waiting.some((w) => w.source === source)) lanes.delete(source);
    let waitMs = Infinity;
    for (const { source } of waiting) {
      const r = await deliverLane(source, at);
      result.delivered += r.delivered;
      result.failed += r.failed;
      waitMs = Math.min(waitMs, r.waitMs);
      // Stopped leading, or the receiver is away: the other lanes wait for the next round.
      if (r.stop) break;
    }
    if (waitMs !== Infinity) result.waitMs = waitMs;
    return result;
  }

  /** What counts as the receiver being away, rather than refusing this lane's batch. */
  const outage = (err) => typeof err?.status !== 'number' || err.status >= 500 || err.status === 408 || err.status === 429;

  /**
   * One batch of one lane: { delivered, failed, waitMs, stop } (stop: the round ends here, for an outage or a lost lead).
   * @param {string} source
   * @param {Date} at
   */
  async function deliverLane(source, at) {
    const lane = laneOf(source);
    const done = { delivered: 0, failed: 0, waitMs: AUDIT_DELIVERY.pollMs, stop: false };
    const { rows } = await db.query(
      `SELECT seq, event, attempts, next_attempt_at FROM audit_outbox
        WHERE source = $2 AND delivered_at IS NULL AND abandoned_at IS NULL ORDER BY seq LIMIT $1`,
      [AUDIT_DELIVERY.batchEvents, source],
    );
    if (rows.length === 0) return done;
    const due = new Date(rows[0].next_attempt_at).getTime();
    if (due > at.getTime()) return { ...done, waitMs: Math.min(due - at.getTime(), AUDIT_DELIVERY.pollMs * 15) };
    const lines = [];
    const seqs = [];
    let bytes = 0;
    for (const row of rows) {
      const line = Buffer.from(`${JSON.stringify(row.event)}\n`, 'utf8');
      if (lines.length > 0 && (lines.length >= lane.limit.events || bytes + line.length > lane.limit.bytes)) break;
      lines.push(line);
      seqs.push(row.seq);
      bytes += line.length;
    }
    const body = Buffer.concat(lines);
    const sending = new AbortController();
    inFlightPost = sending;
    try {
      await post(endpoint, body, { signal: sending.signal });
    } catch (err) {
      // Stopped leading while it was sent: nothing is noted; the replica that leads next sends these events (again).
      if (!leads()) return { ...done, stop: true };
      if (err?.status === 413 && seqs.length > 1) {
        // Too large for the receiver: an answer, not an outage. Halve the lane's batch and send it again at once.
        lane.beforeHalving ??= lane.limit;
        lane.limit = { events: Math.max(1, Math.floor(seqs.length / 2)), bytes: Math.max(1, Math.floor(bytes / 2)) };
        await db.query('UPDATE audit_outbox SET attempts = attempts + 1, last_error = $2 WHERE seq = ANY($1::bigint[])', [seqs, 'HTTP 413']);
        await noteStatus({ lastError: 'HTTP 413', lastErrorAt: at.toISOString(), lastAttemptAt: at.toISOString() });
        counters.failures++;
        log.warn('the audit receiver refused a batch as too large; it is sent again at once in smaller ones', { source, events: seqs.length, bytes, nextEvents: lane.limit.events, nextBytes: lane.limit.bytes });
        return { ...done, failed: seqs.length, waitMs: 0 };
      }
      // One event alone too large: the halving was for it, not for the batches, so their size comes back. It waits out
      // the backoff and counts its own days (the receiver answers, so the events behind it are not failing).
      const oversized = err?.status === 413;
      if (oversized && lane.beforeHalving) lane.limit = lane.beforeHalving;
      lane.beforeHalving = null;
      const attempts = rows[0].attempts + 1;
      const backoff = Math.min(AUDIT_DELIVERY.maxBackoffMs, AUDIT_DELIVERY.minBackoffMs * 2 ** Math.min(attempts - 1, 20));
      const waitMs = Math.round(backoff / 2 + (random() * backoff) / 2);
      const error = attemptError(err);
      await db.query(
        'UPDATE audit_outbox SET attempts = attempts + 1, next_attempt_at = $2, last_error = $3 WHERE seq = ANY($1::bigint[])',
        [seqs, new Date(at.getTime() + waitMs), error],
      );
      if (oversized) {
        await db.query('UPDATE audit_outbox SET failing_since = $1 WHERE seq = ANY($2::bigint[]) AND failing_since IS NULL', [at, seqs]);
      } else {
        // Every event of this lane waiting now is held back by this failure: its days of retries count from the first
        // one in a row. Other lanes count their own.
        await db.query(
          'UPDATE audit_outbox SET failing_since = $1 WHERE source = $2 AND delivered_at IS NULL AND abandoned_at IS NULL AND failing_since IS NULL',
          [at, source],
        );
        lane.failing = true;
      }
      await noteStatus({ lastError: error, lastErrorAt: at.toISOString(), lastAttemptAt: at.toISOString() });
      counters.failures++;
      log.warn('audit delivery failed; it is tried again', { source, error, events: seqs.length, waitMs });
      return { ...done, failed: seqs.length, waitMs, stop: !oversized && outage(err) };
    } finally {
      inFlightPost = undefined;
    }
    await db.query(
      'UPDATE audit_outbox SET attempts = attempts + 1, delivered_at = now(), failing_since = NULL WHERE seq = ANY($1::bigint[])',
      [seqs],
    );
    lane.beforeHalving = null;
    // The lane delivers again: its events still waiting start a new count of days (another replica may have failed too).
    if (lane.failing) {
      await db.query(
        'UPDATE audit_outbox SET failing_since = NULL WHERE source = $1 AND delivered_at IS NULL AND abandoned_at IS NULL AND failing_since IS NOT NULL',
        [source],
      );
      lane.failing = false;
    }
    await noteStatus({ lastDeliveredAt: at.toISOString(), lastAttemptAt: at.toISOString() });
    counters.delivered += seqs.length;
    return { ...done, delivered: seqs.length, waitMs: 0 };
  }

  function loop() {
    if (!running) return;
    ticking = tick().then(
      (r) => r.waitMs,
      (err) => {
        // A write refused because this replica stopped leading is the end of its turn, not a failure.
        if (err?.code !== 'not_leader') log.warn('audit delivery could not read or write the outbox; it is tried again', { error: err });
        return AUDIT_DELIVERY.pollMs;
      },
    ).then((waitMs) => {
      ticking = undefined;
      if (!running) return;
      // Never longer than pollMs: an event written meanwhile wakes nothing, and one lane's backoff (up to maxBackoffMs)
      // is not a reason for another lane's new event to wait.
      loopTimer = setTimeout(loop, Math.min(waitMs, AUDIT_DELIVERY.pollMs));
      loopTimer.unref?.();
    });
  }

  return {
    /** Writes an event now, in a statement of its own; rejects when the database does not take it. */
    record: (event, fields = {}) => write(event, fields, new Date()),
    emit,
    /**
     * A request to the admin API refused for want of a valid admin key: counted, and written as one key.use event
     * (outcome refused) per refusedWindowMs with the count and up to refusedAddresses addresses.
     */
    refusedAdmin(address) {
      const t = Date.now();
      if (refused === undefined) {
        refused = { count: 0, addresses: new Set(), firstAt: t, lastAt: t };
        refused.timer = setTimeout(() => flushRefused(), AUDIT_DELIVERY.refusedWindowMs);
        refused.timer.unref?.();
      }
      refused.count++;
      refused.lastAt = t;
      if (typeof address === 'string' && refused.addresses.size < AUDIT_DELIVERY.refusedAddresses) refused.addresses.add(address);
    },
    /** Writes the refused admin requests counted so far (the window's end, or the stop). */
    flushRefused,
    tick,
    /** Delivers in the background while an audit address is configured. */
    start() {
      if (endpoint === undefined || running || closed) return;
      running = true;
      loop();
    },
    /** Counts of this process: events delivered, failed attempts, events abandoned. */
    counters,
    /** The stop: delivery ends after the round in progress; counted refusals and waiting events are written once more. */
    async close() {
      running = false;
      clearTimeout(loopTimer);
      if (ticking) await ticking.catch(() => {});
      await flushRefused();
      await Promise.all([...inFlight]);
      closed = true;
      clearTimeout(unwrittenTimer);
      await writeUnwritten();
    },
  };
}
