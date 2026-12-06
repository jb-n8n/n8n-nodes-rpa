// Client keys: what n8n authenticates with on the service listener (rpa_ck_…, secrets.mjs). Making, listing, rotating
// and revoking them, for the admin API (admin.mjs) and the console alike: each function takes the database (for a
// change, the leader's checked writes, leader.fenced) and returns plain objects. A change and its audit event are
// written in one transaction, the event as its last statement; a refused change throws and leaves no event.
//
// Two values. A client key has one value or two (migration 0008), each with an id, the time it was made and an optional
// expiry. Rotating makes the second value; both are accepted until one ends, so the RPA Control credential in n8n can
// be moved to the new value with no downtime. The second value ends when the first one does unless the rotation gives
// it an expiry of its own, so a rotation never lengthens a key's life unless the admin says so. Revoking a value ends
// it at once (revoking the first moves the second into its place); revoking the key ends both. A value past its expiry
// is refused exactly like an unknown one (secrets.mjs lookupClientKey). Only the SHA-256 of each value is stored. A new value is a property of the answer that
// JSON and logs do not show (not enumerable), for the caller to show once.
//
// Races. Every change locks the key's row first (FOR UPDATE), so the changes of one key run one after the other,
// whichever replica or admin asked: a rotation while the key has two values is refused (two_values), so two rotations at
// once leave two values, never three, and never replace a value someone was just shown; a value revoked twice is
// not_found the second time; the only value of a key cannot be revoked on its own (last_value: revoke the key).
//
// The connections a value or a key opened are not this module's: the caller ends them after the commit (the worker
// leg's endKey, on the replica that leads; admin.mjs endClientKeyConnections).
//
// Who acts: `by` is { fields, createdBy } (admin.mjs ADMIN_KEY_ACTOR for the admin key, consoleActor for a console
// user): its fields go into the audit event (actor, and through the console the user and via), createdBy into the row.
// A bare `actor` text stands for { fields: { actor }, createdBy: actor }. A change that makes a value may take a guard,
// run first inside its transaction (the console's check that a form is sent once): an error code it resolves to
// (form_used) refuses the change with ClientKeyError, and nothing is made.
import { matchesFormat, nameKey } from '../protocol/messages.mjs';
import { recordEvent } from './audit.mjs';
import { foldSql, prefixPattern } from './names.mjs';
import { ROLES } from './role.mjs';
import { issueSecret } from './secrets.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Pools and queues a client key may name at most, each. */
export const MAX_KEY_SCOPE = 64;

/** A request whose input is not valid: `field` names the first wrong field. The admin API answers 400 invalid_message. */
export class ClientKeyRequestError extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'ClientKeyRequestError';
    this.code = 'invalid_message';
    this.field = field;
  }
}

/** Why a change of a client key was refused, with the HTTP status the admin API answers. */
export const CLIENT_KEY_ERRORS = Object.freeze({
  not_found: { status: 404, message: 'There is no such client key, or no such value of it (a value revoked before is gone).' },
  key_revoked: { status: 409, message: 'The client key is revoked: make a new one.' },
  two_values: { status: 409, message: 'The client key has two values already: revoke the one n8n no longer uses, then rotate again.' },
  key_expired: { status: 409, message: 'The client key has expired: give the new value an expiry of its own (key rotate --expires), or make a new key.' },
  last_value: { status: 409, message: 'This is the only value of the client key: to turn the key off, revoke the key itself.' },
  form_used: { status: 409, message: 'This form was sent already: nothing else was made.' },
  machines_off: { status: 409, message: `${ROLES.queue.product} holds the work queues only, so a client key here names queues or is an audit key: pools and read-only keys are in ${ROLES.control.product}.` },
  queues_off: { status: 409, message: `${ROLES.control.product} connects Windows machines only, so a client key here names pools, or is an audit key or a read-only key: keys for work queues are in ${ROLES.queue.product}.` },
});

/** A change refused for a reason of CLIENT_KEY_ERRORS (`code`, `status`). */
export class ClientKeyError extends Error {
  constructor(code) {
    super(CLIENT_KEY_ERRORS[code].message);
    this.name = 'ClientKeyError';
    this.code = code;
    this.status = CLIENT_KEY_ERRORS[code].status;
  }
}

const iso = (d) => (d === null || d === undefined ? null : d.toISOString());

// Every column but the two hashes, with whether each value has expired on the database's clock (the clock the lookup
// uses).
const COLUMNS = `id, name, pools, queues, audit, read_pools, created_at, expires_at, revoked_at, created_by,
  value_id, value_created_at, (expires_at IS NOT NULL AND expires_at <= now()) AS expired,
  next_value_id, next_created_at, next_expires_at, (next_expires_at IS NOT NULL AND next_expires_at <= now()) AS next_expired`;

/** The values of a row, the first one first: { id, createdAt, expiresAt, expired }. */
function valuesOf(row) {
  const values = [{ id: row.value_id, createdAt: iso(row.value_created_at), expiresAt: iso(row.expires_at), expired: row.expired }];
  if (row.next_value_id !== null) {
    values.push({ id: row.next_value_id, createdAt: iso(row.next_created_at), expiresAt: iso(row.next_expires_at), expired: row.next_expired });
  }
  return values;
}

/**
 * A row as the admin API shows it (never a key or a hash). expiresAt is the first value's, as before rotation existed.
 * A read-only key (migration 0015) shows the pools it reads as its pools, with readOnly: true.
 */
function keyOf(row) {
  const readOnly = row.read_pools.length > 0;
  return {
    id: row.id, name: row.name, pools: readOnly ? [...row.read_pools] : [...row.pools], queues: [...row.queues], audit: row.audit, readOnly,
    createdAt: iso(row.created_at), expiresAt: iso(row.expires_at),
    revokedAt: iso(row.revoked_at), createdBy: row.created_by, values: valuesOf(row),
  };
}

/** Who acts, from `by` or a bare `actor` text: { fields, createdBy }. */
const who = ({ by, actor }) => by ?? { fields: { actor }, createdBy: actor };

/** Runs the guard inside the transaction, first: throws ClientKeyError with the code it resolves to, if any. */
async function guarded(guard, client) {
  const code = await guard?.(client);
  if (code) throw new ClientKeyError(code);
}

/** Runs fn(client) in a transaction; a throw rolls back. */
async function inTransaction(pool, fn) {
  const client = await pool.connect();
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

/** A list of names (pools or queues): each in the name format, none twice without regard to ASCII case. */
function names(value, field) {
  const v = value ?? [];
  if (!Array.isArray(v) || v.length > MAX_KEY_SCOPE || !v.every((n) => matchesFormat('name', n))) {
    throw new ClientKeyRequestError(field, `${field} must be a list of at most ${MAX_KEY_SCOPE} names (1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit).`);
  }
  if (new Set(v.map(nameKey)).size !== v.length) throw new ClientKeyRequestError(field, `${field} names one name twice.`);
  return v;
}

/** The refusal of an expiry that is not a time in the future. */
const expiryRefused = () => new ClientKeyRequestError('expiresAt', 'expiresAt must be a time in the future, such as 2027-01-31T00:00:00.000Z.');

/** An expiry as given (undefined: none), or throws unless it is a time in the future. */
function expiry(value, now) {
  if (value === undefined) return null;
  if (!matchesFormat('time', value) || Date.parse(value) <= now) throw expiryRefused();
  return value;
}

/**
 * The database's checks that a value's expiry is after the time it was made (migrations 0001 and 0008). They go by the
 * database's clock, and expiry() by the service's: when the service's clock is behind, an expiry can pass one and not
 * the other, and that is the same refusal as a time in the past.
 */
const EXPIRY_CHECKS = new Set(['client_keys_expiry_after_creation', 'client_keys_next_expiry_after_creation']);

/** A violation of one of EXPIRY_CHECKS as expiry()'s refusal; any other error as it is. */
const asExpiryRefusal = (err) => (err?.code === '23514' && EXPIRY_CHECKS.has(err.constraint) ? expiryRefused() : err);

/** The made object with the new value as a property JSON, logs and util.inspect do not show. */
const withSecret = (made, secret) => Object.defineProperty(made, 'secret', { value: secret, enumerable: false });

/** The bound form the credential in n8n takes: rpa_ck_…@<host>[:<port>]. */
export const boundClientKey = (secret, publicHost) => `${secret}@${publicHost}`;

/**
 * The client keys, newest first, each with its values (never a key or a hash).
 * @param {{ query: Function }} db
 */
export async function listClientKeys(db) {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM client_keys ORDER BY created_at DESC, id`);
  return rows.map(keyOf);
}

/** A key's state as SQL: every value past its expiry. */
const EXPIRED_SQL = 'expires_at IS NOT NULL AND expires_at <= now() AND (next_value_id IS NULL OR (next_expires_at IS NOT NULL AND next_expires_at <= now()))';
const KEY_STATE_SQL = Object.freeze({
  active: `revoked_at IS NULL AND NOT (${EXPIRED_SQL})`,
  expired: `revoked_at IS NULL AND ${EXPIRED_SQL}`,
  revoked: 'revoked_at IS NOT NULL',
});

/**
 * One page of the client keys, newest first, and how many match: { total, keys } (as listClientKeys gives them).
 * prefix: names that start with it, without regard to ASCII case; state: active, expired (every value) or revoked.
 * @param {{ query: Function }} db
 * @param {{ prefix?: string, state?: 'active' | 'expired' | 'revoked', limit: number, offset: number }} query
 */
export async function pageClientKeys(db, { prefix = '', state, limit, offset }) {
  const where = [];
  const values = [];
  if (prefix !== '') {
    values.push(prefixPattern(prefix));
    where.push(`${foldSql('name')} LIKE $${values.length} ESCAPE '\\'`);
  }
  if (state !== undefined) where.push(KEY_STATE_SQL[state]);
  const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const count = await db.query(`SELECT count(*)::int AS n FROM client_keys ${filter}`, values);
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM client_keys ${filter} ORDER BY created_at DESC, id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, limit, offset],
  );
  return { total: count.rows[0].n, keys: rows.map(keyOf) };
}

/** One client key by id, as listClientKeys gives it, or undefined. */
export async function findClientKey(db, id) {
  if (typeof id !== 'string' || !UUID.test(id)) return undefined;
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM client_keys WHERE id = $1`, [id]);
  return rows[0] && keyOf(rows[0]);
}

/**
 * Makes a client key with one value. Throws ClientKeyRequestError for a wrong name, scope or expiry. A key reaches pools,
 * queues or both; an audit key (audit: true) reaches none and only posts audit events (POST /v1/audit, audit-intake.mjs);
 * a read-only key (readOnly: true) names pools and no queue, and only reads their machines and capacity (GET
 * /v1/machines, GET /v1/pools, machines-route.mjs). Its pools are stored in read_pools (migration 0015). Without the
 * machine side (machines: false, RPA Queue) a key that names pools or is read-only is refused with ClientKeyError
 * machines_off; without the work queues (workQueues: false, RPA Control) a key that names queues is refused with
 * ClientKeyError queues_off; both after the request's own checks (a request wrong in itself is a
 * ClientKeyRequestError in either role) and before anything is written. The callers pass their role's (role.mjs); the defaults
 * allow both, for the tests that make keys directly.
 * @param {{ connect: Function }} pool
 * @param {{ name: unknown, pools?: unknown, queues?: unknown, audit?: unknown, readOnly?: unknown, expiresAt?: unknown,
 *   by?: { fields: object, createdBy: string }, actor?: string, guard?: (client: { query: Function }) => Promise<string | undefined>, now?: number,
 *   machines?: boolean, workQueues?: boolean }} request
 * @returns {Promise<ReturnType<typeof keyOf> & { secret: string }>} secret: not enumerable
 */
export async function createClientKey(pool, { name, pools: poolList, queues: queueList, audit = false, readOnly = false, expiresAt, by, actor, guard, now = Date.now(), machines = true, workQueues = true }) {
  const maker = who({ by, actor });
  if (!matchesFormat('name', name)) throw new ClientKeyRequestError('name', 'name must be 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.');
  const pools = names(poolList, 'pools');
  const queues = names(queueList, 'queues');
  if (typeof audit !== 'boolean') throw new ClientKeyRequestError('audit', 'audit must be true or false.');
  if (typeof readOnly !== 'boolean') throw new ClientKeyRequestError('readOnly', 'readOnly must be true or false.');
  if (audit && readOnly) throw new ClientKeyRequestError('readOnly', 'A key is an audit key or a read-only key, not both.');
  if (audit && pools.length + queues.length > 0) throw new ClientKeyRequestError('audit', 'An audit key only posts audit events: give it no pools and no queues.');
  if (readOnly && queues.length > 0) throw new ClientKeyRequestError('queues', 'A read-only key reads the machines and capacity of pools only: give it no queues.');
  if (readOnly && pools.length === 0) throw new ClientKeyRequestError('pools', 'A read-only key reads the machines and capacity of at least one pool: give pools.');
  if (!audit && pools.length + queues.length === 0) throw new ClientKeyRequestError('pools', 'A client key reaches at least one pool or queue: give pools, queues or both (or make an audit key).');
  const expires = expiry(expiresAt, now);
  // The role's refusals come after the request's own rules: a request that is wrong in itself is 400 in either image.
  if (!machines && (pools.length > 0 || readOnly)) throw new ClientKeyError('machines_off');
  if (!workQueues && queues.length > 0) throw new ClientKeyError('queues_off');
  const { secret, hash } = issueSecret('clientKey');
  const key = await inTransaction(pool, async (client) => {
    await guarded(guard, client);
    const r = await client.query(
      `INSERT INTO client_keys (hash, name, pools, queues, audit, expires_at, created_by, read_pools) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLUMNS}`,
      [hash, name, readOnly ? [] : pools, queues, audit, expires, maker.createdBy, readOnly ? pools : []],
    );
    const made = keyOf(r.rows[0]);
    await recordEvent(client, 'client-key.create', {
      ...maker.fields, clientKey: { id: made.id, name, pools, queues, ...(audit ? { audit } : {}), ...(readOnly ? { readOnly } : {}), expiresAt: made.expiresAt }, value: { id: made.values[0].id },
    });
    return made;
  }).catch((err) => {
    throw asExpiryRefusal(err);
  });
  return withSecret(key, secret);
}

/**
 * Makes the second value of a client key. Throws ClientKeyRequestError for a wrong expiry, ClientKeyError not_found,
 * key_revoked, two_values, or key_expired (its value has expired and no expiry is given: keeping that expiry would make
 * a value that never works, and giving none would lengthen the key's life).
 * The key has one value here (two are refused), so the key's expiry is that value's, as the key list shows it.
 * @param {{ connect: Function }} pool
 * @param {string} id the key's id (a UUID in lowercase)
 * @param {{ expiresAt?: unknown, by?: { fields: object, createdBy: string }, actor?: string,
 *   guard?: (client: { query: Function }) => Promise<string | undefined>, now?: number }} request expiresAt: the new
 *   value's; without it the new value ends when the key does (none if the key has no expiry)
 * @returns {Promise<ReturnType<typeof keyOf> & { value: object, oldValue: object, secret: string }>} value: the new
 *   value; oldValue: the one it is to replace; secret: the new value itself, not enumerable
 */
export async function rotateClientKey(pool, id, { expiresAt, by, actor, guard, now = Date.now() }) {
  const maker = who({ by, actor });
  const expires = expiry(expiresAt, now);
  const { secret, hash } = issueSecret('clientKey');
  const rotated = await inTransaction(pool, async (client) => {
    await guarded(guard, client);
    const found = await client.query(`SELECT ${COLUMNS} FROM client_keys WHERE id = $1 FOR UPDATE`, [id]);
    const row = found.rows[0];
    if (row === undefined) throw new ClientKeyError('not_found');
    if (row.revoked_at !== null) throw new ClientKeyError('key_revoked');
    if (row.next_value_id !== null) throw new ClientKeyError('two_values');
    if (expires === null && row.expired) throw new ClientKeyError('key_expired');
    // Without an expiry given, the new value takes the key's own (its one value's), read in the same locked row.
    const done = await client.query(
      `UPDATE client_keys SET next_value_id = gen_random_uuid(), next_hash = $2, next_created_at = now(), next_expires_at = COALESCE($3::timestamptz, expires_at)
        WHERE id = $1 AND next_hash IS NULL AND revoked_at IS NULL RETURNING ${COLUMNS}`,
      [id, hash, expires],
    );
    if (done.rows.length !== 1) throw new ClientKeyError('two_values');
    const key = keyOf(done.rows[0]);
    const [oldValue, value] = key.values;
    await recordEvent(client, 'client-key.rotate', {
      ...maker.fields, clientKey: { id: key.id, name: key.name }, value: { id: value.id, expiresAt: value.expiresAt }, oldValue: { id: oldValue.id },
    });
    return { ...key, value, oldValue };
  }).catch((err) => {
    throw asExpiryRefusal(err);
  });
  return withSecret(rotated, secret);
}

/**
 * Ends one value of a client key at once; the key goes on with its other value. Throws ClientKeyError not_found (no
 * such key, or the value is not one of it, also when it was revoked before), key_revoked or last_value.
 * @param {{ connect: Function }} pool
 * @param {string} id the key's id
 * @param {string} valueId the value's id (both UUIDs in lowercase)
 * @param {{ by?: { fields: object, createdBy: string }, actor?: string }} request
 * @returns {Promise<{ id: string, name: string, value: { id: string, revokedAt: string } }>}
 */
export async function revokeClientKeyValue(pool, id, valueId, { by, actor }) {
  const maker = who({ by, actor });
  return inTransaction(pool, async (client) => {
    const found = await client.query(`SELECT ${COLUMNS} FROM client_keys WHERE id = $1 FOR UPDATE`, [id]);
    const row = found.rows[0];
    if (row === undefined) throw new ClientKeyError('not_found');
    if (row.revoked_at !== null) throw new ClientKeyError('key_revoked');
    let done;
    if (valueId === row.value_id) {
      if (row.next_value_id === null) throw new ClientKeyError('last_value');
      // The second value takes the first one's place: the first's hash is gone from the row.
      done = await client.query(
        `UPDATE client_keys SET hash = next_hash, value_id = next_value_id, value_created_at = next_created_at, expires_at = next_expires_at,
                next_hash = NULL, next_value_id = NULL, next_created_at = NULL, next_expires_at = NULL
          WHERE id = $1 AND value_id = $2 AND next_hash IS NOT NULL RETURNING now() AS revoked_at`,
        [id, valueId],
      );
    } else if (valueId === row.next_value_id) {
      done = await client.query(
        `UPDATE client_keys SET next_hash = NULL, next_value_id = NULL, next_created_at = NULL, next_expires_at = NULL
          WHERE id = $1 AND next_value_id = $2 RETURNING now() AS revoked_at`,
        [id, valueId],
      );
    }
    if (done === undefined || done.rows.length !== 1) throw new ClientKeyError('not_found');
    await recordEvent(client, 'client-key.revoke-value', { ...maker.fields, clientKey: { id: row.id, name: row.name }, value: { id: valueId } });
    return { id: row.id, name: row.name, value: { id: valueId, revokedAt: iso(done.rows[0].revoked_at) } };
  });
}

/**
 * Turns a client key off with all its values (revoked_at, once: a repeat answers the same and changes nothing).
 * Throws ClientKeyError not_found.
 * @param {{ connect: Function }} pool
 * @param {string} id
 * @param {{ by?: { fields: object, createdBy: string }, actor?: string }} request
 * @returns {Promise<{ id: string, name: string, revokedAt: string }>}
 */
export async function revokeClientKey(pool, id, { by, actor }) {
  const maker = who({ by, actor });
  return inTransaction(pool, async (client) => {
    const found = await client.query('SELECT id, name, revoked_at FROM client_keys WHERE id = $1 FOR UPDATE', [id]);
    const row = found.rows[0];
    if (row === undefined) throw new ClientKeyError('not_found');
    if (row.revoked_at !== null) return { id: row.id, name: row.name, revokedAt: iso(row.revoked_at) };
    const done = await client.query('UPDATE client_keys SET revoked_at = now() WHERE id = $1 RETURNING revoked_at', [row.id]);
    await recordEvent(client, 'client-key.revoke', { ...maker.fields, clientKey: { id: row.id, name: row.name } });
    return { id: row.id, name: row.name, revokedAt: iso(done.rows[0].revoked_at) };
  });
}
