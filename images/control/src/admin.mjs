// The admin API, on the admin listener only (http.mjs keeps /v1/admin off the service listener):
//   GET  /v1/admin/tokens                          the enrollment tokens, newest first, with `ended` (never a token or hash)
//   POST /v1/admin/tokens                          { pool, uses?, hours? } -> 201, the token shown this once
//   POST /v1/admin/tokens/<id>/revoke              ends a token at once (once; a repeat answers the same)
//   GET  /v1/admin/machines                        every machine, online and busy as this replica's registry knows them
//   POST /v1/admin/machines/<name>/approve         pending -> active
//   POST /v1/admin/machines/<name>/release         -> released (the name can be enrolled again), connection dropped
//   POST /v1/admin/machines/<name>/revoke          -> revoked (its key is never accepted again), connection dropped
//   GET  /v1/admin/client-keys                     the client keys (never a key or hash)
//   POST /v1/admin/client-keys                     { name, pools, queues, expiresAt? } -> 201, the key shown this once
//   POST /v1/admin/client-keys/<id>/revoke        sets revoked_at once; ends the key's waiting connects and open channels here
//   GET  /v1/admin/queues, POST /v1/admin/queues   the work queues; { name } makes one
//   GET  /v1/admin/audit                           the audit outbox: where events go (host only), the backlog, the
//                                                  oldest undelivered event, the abandoned ones, the last delivery and error
//
// Authentication: `Authorization: Bearer rpa_ak_…`, the break-glass admin key. It is off unless
// RPA_CONTROL_ADMIN_KEY_FILE is set, always has an expiry (RPA_CONTROL_ADMIN_KEY_EXPIRES), is compared by its hash in
// constant time, and every use is an audit event key.use, written before the action runs. Without a valid key every
// admin route answers 401 before it reads anything else of the request, and asks nothing of the database: the refusal is
// counted, and the count is written as one key.use event (outcome refused) per minute (audit.mjs).
//
// Every change is recorded in the transaction that makes it, as its last statement (audit.mjs recordEvent): a token or
// client key made (token.create, client-key.create), ended or revoked, a machine approved, released or revoked. A
// refused change (not found, wrong state) rolls back and leaves no event.
//
// Revoke and release mark the row (and, for revoke, list the key in revoked_keys) and commit first; then they ask the
// machine registry to drop the machine's connection (revoke sends `revoked` first; release closes with its code). They promise nothing about the machine's own state: nothing RPA
// Control sends stops a machine for good, and the next connection of a revoked or released machine is refused.
//
// Revoking a client key sets revoked_at (once: a second call answers the same and changes nothing) and commits; then the
// worker leg ends that key's waiting connects and open channels on this replica with the close code and reason of
// `unauthorized`. The lookup ignores a revoked key, so the next connect is refused as for an unknown key.
//
// A client key is handed out bound to the address it belongs to: rpa_ck_…@<host>[:<port>] (no port: 443), from the
// first configured public host name, as the RPA Control credential in n8n takes it. Only the bare key's hash is stored.
import { matchesFormat, nameKey, secretHash } from '../protocol/messages.mjs';
import { readBody, utf8 } from './enroll.mjs';
import { auditStatus, recordEvent } from './audit.mjs';
import { foldName, foldSql } from './names.mjs';
import { issueSecret, isSecret, sameHash } from './secrets.mjs';
import { createToken, endToken, listTokens, TokenRequestError } from './tokens.mjs';

/** The largest admin request body. */
export const MAX_ADMIN_BODY_BYTES = 64 * 1024;
/** Pools and queues a client key may name at most, each. */
export const MAX_KEY_SCOPE = 64;

export const ADMIN_MESSAGES = Object.freeze({
  unauthorized: 'The admin API needs a valid admin key: Authorization: Bearer rpa_ak_…. The key is off unless RPA Control is configured with one, and it expires.',
  not_found: 'There is no such item.',
  invalid_state: 'The machine is not in a state this action applies to.',
  name_taken: 'A queue of this name exists.',
  too_large: 'The request body is larger than the admin API accepts.',
});

const ACTIONS = Object.freeze({
  approve: { from: (s) => s === 'pending', to: 'active', drop: false },
  release: { from: (s) => s !== 'released', to: 'released', drop: 'machine_released' },
  revoke: { from: (s) => s !== 'revoked', to: 'revoked', drop: 'machine_revoked' },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const iso = (d) => (d === null || d === undefined ? null : d.toISOString());

/** A request whose body or path is wrong: 400 invalid_message naming the field. */
export class BadRequest extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'BadRequest';
    this.field = field;
  }
}

/** The request's JSON object body, or throws BadRequest; undefined when it is over the limit. */
async function jsonBody(req) {
  const bytes = await readBody(req, MAX_ADMIN_BODY_BYTES);
  if (bytes === undefined) return undefined;
  const text = utf8(bytes);
  let value;
  try {
    value = text === undefined ? undefined : JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new BadRequest('$', 'The body must be a JSON object.');
  return value;
}

/** A list of names (pools or queues): each in the name format, none twice without regard to ASCII case. */
function names(body, field) {
  const v = body[field] ?? [];
  if (!Array.isArray(v) || v.length > MAX_KEY_SCOPE || !v.every((n) => matchesFormat('name', n))) {
    throw new BadRequest(field, `${field} must be a list of at most ${MAX_KEY_SCOPE} names (1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit).`);
  }
  if (new Set(v.map(nameKey)).size !== v.length) throw new BadRequest(field, `${field} names one name twice.`);
  return v;
}

/** Runs fn(client) in a transaction; a result with `error` rolls back. */
export async function inTransaction(pool, fn) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query(result?.error ? 'ROLLBACK' : 'COMMIT');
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

/** The one Authorization header of a request (undefined when there is none or more than one). */
function authorization(req) {
  let value;
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === 'authorization') {
      count++;
      value = req.rawHeaders[i + 1];
    }
  }
  return count === 1 ? value : undefined;
}

// ---- The actions: one implementation for the admin API (and so the `control` command line, which calls it) and the
// console's pages. Each takes the database handle and the parts it needs, writes its change and its audit event in one
// transaction, does what follows the commit (a dropped connection, ended channels), and returns plain objects: an
// { error } (not_found, invalid_state) for a refused change, which rolled back and left no event.

/** Who makes a change: the audit event's fields that name them, and the created_by value of what they make. */
export const ADMIN_KEY_ACTOR = Object.freeze({ fields: Object.freeze({ actor: 'admin-key' }), createdBy: 'admin-key' });

/** A signed-in console user as the one who makes a change: actor user:<subject>, the user, and via: console. */
export function consoleActor(user) {
  return Object.freeze({
    fields: Object.freeze({ actor: `user:${user.subject}`, user: { subject: user.subject, name: user.name, role: user.role }, via: 'console' }),
    createdBy: `user:${user.subject}`.slice(0, 256),
  });
}

/**
 * A guard run first inside the change's transaction (the console's check that a form is sent once): an error code to
 * refuse the change with, or undefined.
 * @typedef {(client: { query: Function }) => Promise<string | undefined>} Guard
 */

/**
 * Makes an enrollment token (tokens.mjs: the limits) and records token.create. The token itself is the result's
 * non-enumerable `token`, for the caller to show once. Throws TokenRequestError for a wrong request.
 * @param {{ db: any, log: any }} deps
 * @param {{ pool: string, uses?: number, hours?: number }} request
 * @param {ReturnType<typeof consoleActor>} by
 * @param {{ guard?: Guard }} [options]
 */
export async function makeToken({ db, log }, request, by, { guard } = {}) {
  const made = await inTransaction(db, async (client) => {
    const refused = await guard?.(client);
    if (refused) return { error: refused };
    const token = await createToken(client, { pool: request.pool, uses: request.uses, hours: request.hours, createdBy: by.createdBy });
    await recordEvent(client, 'token.create', { ...by.fields, token: { id: token.id, pool: token.pool, uses: token.uses, expiresAt: token.expiresAt } });
    return token;
  });
  if (made.error) return made;
  log.info('enrollment token made', { tokenId: made.id, pool: made.pool, uses: made.uses });
  return made;
}

/** Ends a token at once (once: a repeat changes nothing and writes no event). { error: not_found } or { id, pool, changed }. */
export async function revokeToken({ db }, id, by) {
  if (!UUID.test(id)) return { error: 'not_found' };
  return inTransaction(db, async (client) => {
    const token = await endToken(client, id);
    if (token === undefined) return { error: 'not_found' };
    if (token.changed) await recordEvent(client, 'token.revoke', { ...by.fields, token: { id: token.id, pool: token.pool } });
    return token;
  });
}

/** The machine actions and which status each applies to. */
export const MACHINE_ACTIONS = ACTIONS;

/**
 * Approves, releases or revokes a machine by name (compared without ASCII case) and records machine.<action>. Release
 * and revoke then drop the machine's connection (revoke sends `revoked` first). { error: not_found | invalid_state } or
 * { machine: { machineId, name, pool, status }, from }.
 * @param {{ db: any, registry: { dropMachine: Function }, log: any }} deps
 * @param {'approve' | 'release' | 'revoke'} action
 */
export async function changeMachine({ db, registry, log }, name, action, by) {
  const rule = ACTIONS[action];
  if (rule === undefined || !matchesFormat('name', name)) return { error: 'not_found' };
  const result = await inTransaction(db, async (client) => {
    const found = await client.query(`SELECT id, name, pool, status, public_key FROM machines WHERE ${foldSql('name')} = $1 FOR UPDATE`, [foldName(name)]);
    const row = found.rows[0];
    if (row === undefined) return { error: 'not_found' };
    if (!rule.from(row.status)) return { error: 'invalid_state', current: row.status };
    await client.query('UPDATE machines SET status = $2 WHERE id = $1', [row.id, rule.to]);
    if (action === 'revoke') await client.query('INSERT INTO revoked_keys (public_key) VALUES ($1) ON CONFLICT DO NOTHING', [row.public_key]);
    const machine = { machineId: row.id, name: row.name, pool: row.pool, status: rule.to };
    await recordEvent(client, `machine.${action}`, { ...by.fields, from: row.status, machine: { id: machine.machineId, name: machine.name, pool: machine.pool, status: machine.status } });
    return { machine, from: row.status };
  });
  if (result.error) return result;
  // The row is committed first; then the connection is dropped (the machine leg refuses the next one by the row).
  if (rule.drop) {
    try {
      await registry.dropMachine(result.machine.machineId, rule.drop);
    } catch (err) {
      log.warn('could not drop the connection of a machine', { machineId: result.machine.machineId, error: err });
    }
  }
  log.info(`machine ${action}`, { machineId: result.machine.machineId, pool: result.machine.pool });
  return result;
}

/**
 * Makes a client key: the name, its pools and queues (at least one, MAX_KEY_SCOPE each) and an optional expiry in the
 * future, checked here (BadRequest names the field); records client-key.create. The key, bound to the first public
 * host (rpa_ck_…@host), is the result's non-enumerable `clientKey`, for the caller to show once.
 * @param {{ db: any, config: { publicHosts: readonly string[] }, log: any, now?: () => number }} deps
 * @param {{ name?: unknown, pools?: unknown, queues?: unknown, expiresAt?: unknown }} request
 * @param {{ guard?: Guard }} [options]
 */
export async function makeClientKey({ db, config, log, now = Date.now }, request, by, { guard } = {}) {
  if (!matchesFormat('name', request.name)) throw new BadRequest('name', 'name must be 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.');
  const pools = names(request, 'pools');
  const queues = names(request, 'queues');
  if (pools.length + queues.length === 0) throw new BadRequest('pools', 'A client key reaches at least one pool or queue: give pools, queues or both.');
  let expiresAt = null;
  if (request.expiresAt !== undefined) {
    if (!matchesFormat('time', request.expiresAt) || Date.parse(request.expiresAt) <= now()) {
      throw new BadRequest('expiresAt', 'expiresAt must be a time in the future, such as 2027-01-31T00:00:00.000Z.');
    }
    expiresAt = request.expiresAt;
  }
  const { secret, hash } = issueSecret('clientKey');
  const made = await inTransaction(db, async (client) => {
    const refused = await guard?.(client);
    if (refused) return { error: refused };
    const r = await client.query(
      'INSERT INTO client_keys (hash, name, pools, queues, expires_at, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, expires_at',
      [hash, request.name, pools, queues, expiresAt, by.createdBy],
    );
    const key = { id: r.rows[0].id, name: request.name, pools, queues, expiresAt: iso(r.rows[0].expires_at) };
    await recordEvent(client, 'client-key.create', { ...by.fields, clientKey: key });
    return key;
  });
  if (made.error) return made;
  log.info('client key made', { clientKeyId: made.id, pools: pools.length, queues: queues.length });
  return Object.defineProperty(made, 'clientKey', { value: `${secret}@${config.publicHosts[0]}`, enumerable: false });
}

/**
 * Revokes a client key (once: a repeat answers the same and changes nothing), then ends its waiting connects and open
 * channels on this replica. { error: not_found } or { key: { id, name, revokedAt }, ended }.
 * @param {{ db: any, workerLeg: { endKey: (keyId: string) => number }, log: any }} deps
 */
export async function revokeClientKey({ db, workerLeg, log }, id, by) {
  if (!UUID.test(id)) return { error: 'not_found' };
  const result = await inTransaction(db, async (client) => {
    const found = await client.query('SELECT id, name, revoked_at FROM client_keys WHERE id = $1 FOR UPDATE', [id]);
    const row = found.rows[0];
    if (row === undefined) return { error: 'not_found' };
    if (row.revoked_at !== null) return { key: { id: row.id, name: row.name, revokedAt: iso(row.revoked_at) } };
    const done = await client.query('UPDATE client_keys SET revoked_at = now() WHERE id = $1 RETURNING revoked_at', [row.id]);
    await recordEvent(client, 'client-key.revoke', { ...by.fields, clientKey: { id: row.id, name: row.name } });
    return { key: { id: row.id, name: row.name, revokedAt: iso(done.rows[0].revoked_at) } };
  });
  if (result.error) return result;
  // Committed first; then the connections of this key on this replica end (a repeat ends any that are left).
  let ended = 0;
  try {
    ended = workerLeg.endKey(result.key.id);
  } catch (err) {
    log.warn('could not end the connections of a client key', { clientKeyId: result.key.id, error: err });
  }
  log.info('client key revoked', { clientKeyId: result.key.id, ended });
  return { key: result.key, ended };
}

const ERROR_STATUS = Object.freeze({ not_found: 404, invalid_state: 409 });

/**
 * Registers the admin API on the admin listener.
 * @param {{ route: Function }} admin the admin listener (http.mjs)
 * @param {{ pool: any, config: { publicHosts: readonly string[], adminKey?: { hash: string, expiresAt: string } },
 *   log: { warn: Function, info: Function }, registry: ReturnType<typeof import('./registry.mjs').createRegistry>,
 *   workerLeg: { endKey: (keyId: string) => number }, audit?: { refusedAdmin: (address: string) => void },
 *   now?: () => number }} options registry: the machine leg's registry, which lists machines and drops their legs;
 *   workerLeg: ends a revoked client key's connections; audit: counts refused requests (createAudit)
 */
export function adminRoutes(admin, { pool, config, log, registry, workerLeg, audit, now = Date.now }) {
  const keyConfig = config.adminKey;
  if (keyConfig !== undefined && now() >= Date.parse(keyConfig.expiresAt)) {
    log.warn('the admin key expired: every admin request is refused until RPA_CONTROL_ADMIN_KEY_EXPIRES is a future time and RPA Control is restarted', { expiredAt: keyConfig.expiresAt });
  }

  function authorized(req) {
    if (keyConfig === undefined) return false;
    const m = /^Bearer ([^ ]+)$/.exec(authorization(req) ?? '');
    if (!m || !isSecret('adminKey', m[1])) return false;
    if (!sameHash(secretHash(m[1]), keyConfig.hash)) return false;
    return now() < Date.parse(keyConfig.expiresAt);
  }

  /**
   * The route behind the admin key: 401 first; then a key.use event naming the action (a string, or a function of the
   * path); then the handler, its errors as answers.
   */
  const guarded = (action, handler) => async (req, res, ctx) => {
    if (!authorized(req)) {
      audit?.refusedAdmin(ctx.address);
      return ctx.error(401, 'unauthorized', ADMIN_MESSAGES.unauthorized, { 'WWW-Authenticate': 'Bearer' });
    }
    await recordEvent(pool, 'key.use', { actor: 'admin-key', key: 'admin', action: typeof action === 'function' ? action(ctx) : action, outcome: 'ok' });
    try {
      return await handler(req, res, ctx);
    } catch (err) {
      if (err instanceof BadRequest || err instanceof TokenRequestError) {
        return ctx.error(400, 'invalid_message', err.message);
      }
      throw err;
    }
  };
  const withBody = (handler) => async (req, res, ctx) => {
    const body = await jsonBody(req);
    if (body === undefined) return ctx.error(413, 'too_large', ADMIN_MESSAGES.too_large);
    return handler(body, ctx);
  };

  // ---- tokens
  admin.route('GET', '/v1/admin/tokens', guarded('tokens.list', async (req, res, ctx) => ctx.json(200, { tokens: await listTokens(pool) })));
  admin.route(
    'POST',
    '/v1/admin/tokens',
    guarded('tokens.create', withBody(async (body, ctx) => {
      const made = await makeToken({ db: pool, log }, { pool: body.pool, uses: body.uses, hours: body.hours }, ADMIN_KEY_ACTOR);
      return ctx.json(201, { ...made, token: made.token });
    })),
  );
  const TOKEN_REVOKE = /^([^/]+)\/revoke$/;
  admin.route('POST', { prefix: '/v1/admin/tokens/' }, guarded('tokens.revoke', async (req, res, ctx) => {
    const m = TOKEN_REVOKE.exec(ctx.path.slice('/v1/admin/tokens/'.length));
    const result = m ? await revokeToken({ db: pool }, m[1], ADMIN_KEY_ACTOR) : { error: 'not_found' };
    if (result.error) return ctx.error(ERROR_STATUS[result.error], result.error, ADMIN_MESSAGES[result.error]);
    return ctx.json(200, { id: result.id, pool: result.pool, ended: true });
  }));

  // ---- machines
  admin.route('GET', '/v1/admin/machines', guarded('machines.list', async (req, res, ctx) => {
    const machines = await registry.list();
    return ctx.json(200, {
      machines: machines.map((m) => ({
        machineId: m.machineId, name: m.name, pool: m.pool, status: m.status, version: m.version, online: m.online, busy: m.busy, lastSeen: m.lastSeen,
      })),
    });
  }));
  const MACHINE_ACTION = /^([^/]+)\/(approve|release|revoke)$/;
  const machineAction = (ctx) => MACHINE_ACTION.exec(ctx.path.slice('/v1/admin/machines/'.length));
  admin.route('POST', { prefix: '/v1/admin/machines/' }, guarded((ctx) => `machines.${machineAction(ctx)?.[2] ?? 'unknown'}`, async (req, res, ctx) => {
    const m = machineAction(ctx);
    const result = m ? await changeMachine({ db: pool, registry, log }, m[1], m[2], ADMIN_KEY_ACTOR) : { error: 'not_found' };
    if (result.error) return ctx.error(ERROR_STATUS[result.error], result.error, ADMIN_MESSAGES[result.error]);
    return ctx.json(200, result.machine);
  }));

  // ---- client keys
  admin.route('GET', '/v1/admin/client-keys', guarded('client-keys.list', async (req, res, ctx) => {
    const { rows } = await pool.query('SELECT id, name, pools, queues, created_at, expires_at, revoked_at, created_by FROM client_keys ORDER BY created_at DESC, id');
    return ctx.json(200, {
      clientKeys: rows.map((r) => ({
        id: r.id, name: r.name, pools: r.pools, queues: r.queues, createdAt: iso(r.created_at), expiresAt: iso(r.expires_at), revokedAt: iso(r.revoked_at), createdBy: r.created_by,
      })),
    });
  }));
  admin.route(
    'POST',
    '/v1/admin/client-keys',
    guarded('client-keys.create', withBody(async (body, ctx) => {
      const made = await makeClientKey({ db: pool, config, log, now }, body, ADMIN_KEY_ACTOR);
      return ctx.json(201, { ...made, clientKey: made.clientKey });
    })),
  );

  const KEY_REVOKE = /^([^/]+)\/revoke$/;
  admin.route('POST', { prefix: '/v1/admin/client-keys/' }, guarded('client-keys.revoke', async (req, res, ctx) => {
    const m = KEY_REVOKE.exec(ctx.path.slice('/v1/admin/client-keys/'.length));
    const result = m ? await revokeClientKey({ db: pool, workerLeg, log }, m[1], ADMIN_KEY_ACTOR) : { error: 'not_found' };
    if (result.error) return ctx.error(ERROR_STATUS[result.error], result.error, ADMIN_MESSAGES[result.error]);
    return ctx.json(200, result.key);
  }));

  // ---- audit
  admin.route('GET', '/v1/admin/audit', guarded('audit.status', async (req, res, ctx) => ctx.json(200, await auditStatus(pool, config.audit))));

  // ---- queues
  admin.route('GET', '/v1/admin/queues', guarded('queues.list', async (req, res, ctx) => {
    const { rows } = await pool.query(`SELECT name, created_at FROM queues ORDER BY ${foldSql('name')}`);
    return ctx.json(200, { queues: rows.map((r) => ({ name: r.name, createdAt: iso(r.created_at) })) });
  }));
  admin.route(
    'POST',
    '/v1/admin/queues',
    guarded('queues.create', withBody(async (body, ctx) => {
      if (!matchesFormat('name', body.name)) throw new BadRequest('name', 'name must be 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.');
      try {
        const { rows } = await pool.query('INSERT INTO queues (name) VALUES ($1) RETURNING name, created_at', [body.name]);
        return ctx.json(201, { name: rows[0].name, createdAt: iso(rows[0].created_at) });
      } catch (err) {
        if (err?.code === '23505') return ctx.error(409, 'name_taken', ADMIN_MESSAGES.name_taken);
        throw err;
      }
    })),
  );
}
