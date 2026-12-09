// POST /v1/audit on the service listener: the RPA node's audit events, posted with an audit key and stored in the audit
// outbox (audit.mjs), which delivers them to the receiver with RPA Control's own events (signed, retried, kept until
// delivered, deleted after the retention days).
//
// Authentication. The client key (`Authorization: Bearer rpa_ck_…`) is looked up before anything else of the request is
// read: a missing, malformed, unknown, expired or revoked key is 401 unauthorized, a key for pools or queues and a
// read-only key 403 forbidden (an audit key, made with `control key create --audit`, is the only key that posts, and it
// does nothing else: client-keys.mjs, migration 0010). The key holds for the whole request: the transaction that stores
// its events starts by reading the key's row FOR KEY SHARE with the value the request authenticated with still valid
// (KEY_HOLDS_SQL, secrets.mjs), so a revoke (FOR UPDATE on the row) is ordered with it. A request whose key or value was
// revoked, or whose value passed its expiry, before that statement is answered 401 unauthorized and stores nothing.
//
// The body is JSON lines (`application/x-ndjson`): one event per line, each line ending with a line feed, at most
// AUDIT_LIMITS.maxEvents events, maxBodyBytes in all and maxEventBytes per event (over any: 413 too_large). An event is
// a JSON object with v (1), id (a UUID), time (an RFC 3339 time), instance (a UUID, the sender's per process start),
// seq (a whole number from 0, per instance) and event (a name such as bot.run); anything else of it is kept as sent.
// Anything else is 400 invalid_message, and nothing of the request is stored.
//
// Stored. In one transaction, after the check below: every event, in its order, under the source rpa-node:<key id>,
// its instance and its seq, once (a repeat of a source, instance and seq is dropped, so a sender that sends a batch again
// after a lost answer stores nothing twice). What is stored is the event as sent with its source set to rpa-node (the
// key decides it, never the body) and clientKey { id, name } of the key that posted it added, every string passed
// through the log's redact() as RPA Control's own events are. The answer, 200 { stored, repeated }, comes after the
// commit, so a 200 means every event of the request is in the outbox. Writes are the leader's (leader.fenced): a replica
// that stops leading meanwhile answers 503 not_leader and stores nothing.
//
// Bounded. While AUDIT_INTAKE.maxUndeliveredPerKey events of the key wait for delivery (the receiver is down, or no
// receiver is configured), a post that would add more is refused with 429 rate_limited and Retry-After, and nothing of
// it is stored: one key cannot fill the database. Events that were abandoned after their days of retries do not count.
import { CONTROL_LIMITS, AUDIT_LIMITS } from '../protocol/limits.mjs';
import { matchesFormat, parseClientKey, requestHeaders } from '../protocol/messages.mjs';
import { readBody, utf8 } from './enroll.mjs';
import { redact } from './log.mjs';
import { IMAGE_ROLE } from './role.mjs';
import { KEY_HOLDS_SQL } from './secrets.mjs';

/** The numbers of the intake that are RPA Control's own, not the protocol's. */
export const AUDIT_INTAKE = Object.freeze({
  /** Events of one audit key waiting for delivery at most: about a day of one event a second. */
  maxUndeliveredPerKey: 100_000,
  /** The Retry-After of a post refused for that (seconds). */
  retryAfterSeconds: 60,
});

/** The source the stored events carry, whichever key posted them. */
export const INTAKE_SOURCE = 'rpa-node';
/** The outbox source of a key's events: what source, instance and seq are unique within. */
export const intakeSource = (keyId) => `${INTAKE_SOURCE}:${keyId}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT_NAME = /^[a-z][a-z0-9-]{0,31}(?:\.[a-z][a-z0-9-]{0,31}){1,3}$/;
const UNAUTHORIZED = 'The client key is not valid.';

/** A refusal of the request: the status, the protocol's code, and a message naming only what the sender sent. */
class Refusal extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const invalid = (message) => new Refusal(400, 'invalid_message', message);
const tooLarge = (message) => new Refusal(413, 'too_large', message);

/** No deeper than maxJsonDepth, and every string (keys too) well-formed UTF-16 without NUL (the database refuses it). */
function sound(value, depth) {
  if (depth > CONTROL_LIMITS.maxJsonDepth) return false;
  const items = Array.isArray(value) ? value : Object.entries(value).flat();
  for (const v of items) {
    if (typeof v === 'string') {
      if (!v.isWellFormed() || v.includes('\u0000')) return false;
    } else if (v !== null && typeof v === 'object' && !sound(v, depth + 1)) return false;
  }
  return true;
}

/** A copy with every string (keys too) passed through redact(). */
function scrub(value) {
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(scrub);
  const out = {};
  for (const [k, v] of Object.entries(value)) out[redact(k)] = scrub(v);
  return out;
}

/**
 * The events of a body, checked: [{ instance, seq, event }] in their order, the event as it is to be stored. Throws a
 * Refusal (400 or 413) naming the first event that is wrong, by its line.
 * @param {Buffer} bytes
 * @param {{ id: string, name: string }} key the audit key that posted them
 */
export function parseAuditBody(bytes, key) {
  const text = utf8(bytes);
  if (text === undefined) throw invalid('The body is not UTF-8 text.');
  if (text === '' || !text.endsWith('\n')) throw invalid('The body is JSON lines: one event per line, each line ending with a line feed.');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length > AUDIT_LIMITS.maxEvents) throw tooLarge(`A request holds at most ${AUDIT_LIMITS.maxEvents} events.`);
  return lines.map((line, n) => {
    const at = `Line ${n + 1}`;
    if (Buffer.byteLength(line, 'utf8') > AUDIT_LIMITS.maxEventBytes) throw tooLarge(`${at}: an event is at most ${AUDIT_LIMITS.maxEventBytes} bytes.`);
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw invalid(`${at} is not JSON.`);
    }
    if (event === null || typeof event !== 'object' || Array.isArray(event)) throw invalid(`${at} is not a JSON object.`);
    if (!sound(event, 1)) throw invalid(`${at} is nested too deep or holds a text that cannot be stored.`);
    const field = (name, ok) => {
      if (!Object.hasOwn(event, name) || !ok(event[name])) throw invalid(`${at}: ${name} is missing or not valid.`);
      return event[name];
    };
    field('v', (v) => v === 1);
    field('id', (v) => typeof v === 'string' && UUID.test(v));
    field('time', (v) => matchesFormat('time', v));
    const instance = field('instance', (v) => typeof v === 'string' && UUID.test(v));
    const seq = field('seq', (v) => Number.isSafeInteger(v) && v >= 0);
    field('event', (v) => typeof v === 'string' && EVENT_NAME.test(v));
    const stored = scrub({ ...event, source: INTAKE_SOURCE, clientKey: { id: key.id, name: key.name } });
    return { instance, seq, event: stored };
  });
}

/** Runs fn(client) in a transaction of the leader's checked writes; a throw rolls back. */
async function inTransaction(db, fn) {
  const client = await db.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw err;
  } finally {
    client.release(broken ? true : undefined);
  }
}

/**
 * Stores the events of one request: all or none. Resolves to { stored, repeated }, to { busy: waiting } when the
 * key has too many events waiting for delivery, or to { unauthorized: true } when the key or the value it was looked up
 * with no longer holds (KEY_HOLDS_SQL, the transaction's first statement), storing nothing.
 * @param {{ connect: Function }} db the leader's checked writes
 * @param {{ id: string, valueId: string }} key the audit key as lookupClientKey found it
 * @param {{ instance: string, seq: number, event: object }[]} events
 * @param {{ maxUndelivered?: number }} [options]
 */
export async function storeAuditEvents(db, key, events, { maxUndelivered = AUDIT_INTAKE.maxUndeliveredPerKey } = {}) {
  const source = intakeSource(key.id);
  return inTransaction(db, async (client) => {
    const { rows: holds } = await client.query(KEY_HOLDS_SQL, [key.id, key.valueId ?? null]);
    if (holds.length === 0) return { unauthorized: true };
    // Counted up to the bound only (the partial index of migration 0010), so the count costs the same however many wait.
    const { rows: counted } = await client.query(
      `SELECT count(*)::int AS n FROM (
         SELECT 1 FROM audit_outbox WHERE source = $1 AND delivered_at IS NULL AND abandoned_at IS NULL LIMIT $2) AS waiting`,
      [source, maxUndelivered],
    );
    const waiting = counted[0].n;
    if (waiting + events.length > maxUndelivered) return { busy: waiting };
    const { rows } = await client.query(
      `INSERT INTO audit_outbox (source, source_instance, source_seq, event)
       SELECT $1, e.instance, e.seq, e.event
         FROM unnest($2::uuid[], $3::bigint[], $4::jsonb[]) WITH ORDINALITY AS e(instance, seq, event, n)
        ORDER BY e.n
       ON CONFLICT ON CONSTRAINT audit_outbox_source_unique DO NOTHING
       RETURNING seq`,
      [source, events.map((e) => e.instance), events.map((e) => e.seq), events.map((e) => JSON.stringify(e.event))],
    );
    return { stored: rows.length, repeated: events.length - rows.length };
  });
}

/**
 * The route handler (req, res, ctx).
 * @param {{ writes: { connect: Function }, lookupClientKey: (key: string) => Promise<{ id: string, name: string, audit: boolean } | undefined>,
 *   log: any, maxUndelivered?: number, role?: typeof IMAGE_ROLE }} options writes: the leader's checked writes
 *   (leader.fenced); role: the service's (config.role), whose name the messages give (the image's unless given)
 */
export function auditIntakeRoute({ writes, lookupClientKey, log, maxUndelivered = AUDIT_INTAKE.maxUndeliveredPerKey, role = IMAGE_ROLE }) {
  const product = role.product;
  return async (req, res, ctx) => {
    // The headers as sent: one given more than once is refused (Node's req.headers keeps the first of some).
    const headers = requestHeaders(req);
    let presented;
    try {
      presented = parseClientKey(headers);
    } catch {
      return ctx.error(401, 'unauthorized', UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' });
    }
    let key;
    try {
      key = await lookupClientKey(presented);
    } catch (err) {
      log.error('could not look up a client key', { error: err });
      return ctx.error(500, 'internal_error', `${product} could not answer this request.`);
    }
    if (!key) return ctx.error(401, 'unauthorized', UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' });
    if (!key.audit) return ctx.error(403, 'forbidden', 'This client key does not post audit events: make an audit key (control key create --audit).');
    const contentType = headers['content-type'];
    const type = typeof contentType === 'string' ? contentType.split(';')[0].trim().toLowerCase() : '';
    if (type !== 'application/x-ndjson') return ctx.error(400, 'invalid_message', 'The body is JSON lines: Content-Type application/x-ndjson.');
    const bytes = await readBody(req, AUDIT_LIMITS.maxBodyBytes);
    if (bytes === undefined) return ctx.error(413, 'too_large', `A request is at most ${AUDIT_LIMITS.maxBodyBytes} bytes.`);
    let events;
    try {
      events = parseAuditBody(bytes, key);
    } catch (err) {
      if (err instanceof Refusal) return ctx.error(err.status, err.code, err.message);
      throw err;
    }
    let result;
    try {
      result = await storeAuditEvents(writes, key, events, { maxUndelivered });
    } catch (err) {
      // A replica that stopped leading meanwhile: the listener answers 503 not_leader (http.mjs).
      if (err?.code === 'not_leader') throw err;
      // The outbox's own checks: an event larger as stored than the database keeps (its CHECK), or a value it refuses.
      if (err?.code === '23514') return ctx.error(413, 'too_large', `An event is at most ${AUDIT_LIMITS.maxEventBytes} bytes as stored.`);
      if (typeof err?.code === 'string' && err.code.startsWith('22')) return ctx.error(400, 'invalid_message', 'An event holds a value that cannot be stored.');
      log.error('could not store audit events', { error: err, clientKeyId: key.id });
      return ctx.error(500, 'internal_error', `${product} could not answer this request.`);
    }
    if (result.unauthorized) return ctx.error(401, 'unauthorized', UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' });
    if (result.busy !== undefined) {
      log.warn('an audit key has too many events waiting for delivery: its post was refused', { clientKeyId: key.id, waiting: result.busy, max: maxUndelivered });
      return ctx.error(429, 'rate_limited', `This audit key has ${result.busy} events waiting for delivery, the most ${product} keeps for one key: it takes more once the receiver has taken them.`, { 'Retry-After': String(AUDIT_INTAKE.retryAfterSeconds) });
    }
    return ctx.json(200, result);
  };
}
