// The admin API, on the admin listener only (http.mjs keeps /v1/admin off the service listener):
//   GET  /v1/admin/tokens                          the enrollment tokens (tokens.mjs listTokens): every one that can still
//                                                  be used, then the newest ended ones, 200 in all at least, each with
//                                                  `ended` (never a token or hash), and endedNotShown, how many ended ones
//                                                  are left out
//   POST /v1/admin/tokens                          { pool, uses?, hours? } -> 201, the token shown this once
//   POST /v1/admin/tokens/<id>/revoke              ends a token at once (once; a repeat answers the same)
//   GET  /v1/admin/machines                        every machine, online and busy as this replica's registry knows them,
//                                                  and approveNewMachines (RPA_CONTROL_APPROVE_NEW_MACHINES as this
//                                                  replica, the one that leads and so enrolls, has it)
//   GET  /v1/admin/pools                           each pool with a machine pending or active or a run waiting: its
//                                                  active machines, and as the replica that leads holds them now, the
//                                                  online and free ones, the runs waiting and the longest wait (listPools)
//   POST /v1/admin/machines/<name>/approve         pending -> active
//   POST /v1/admin/machines/<name>/release         -> released (the name can be enrolled again), connection dropped
//   POST /v1/admin/machines/<name>/revoke          -> revoked (its key is never accepted again), connection dropped
//   GET  /v1/admin/client-keys                     the client keys with their values and each value's open connections
//                                                  here (never a key or hash)
//   POST /v1/admin/client-keys                     { name, pools, queues, audit?, readOnly?, expiresAt? } -> 201, the key
//                                                  shown this once
//   POST /v1/admin/client-keys/<id>/rotate         { expiresAt? } -> 201, the key's second value shown this once
//   POST /v1/admin/client-keys/<id>/values/<value id>/revoke
//                                                  ends one value at once and the connections it opened here
//   POST /v1/admin/client-keys/<id>/revoke        sets revoked_at once; ends the key's waiting connects and open channels here
//   GET  /v1/admin/queues, POST /v1/admin/queues   the work queues, each with what it feeds; { name, feeds, limit? }
//                                                  makes one that feeds feeds (browser or pool:<name>), with limit
//                                                  when nothing feeds that yet (targets.mjs)
//   GET  /v1/admin/audit                           the audit outbox: where events go (host only), the backlog, the
//                                                  oldest undelivered event, the abandoned ones, the last delivery and error
//
// Authentication: `Authorization: Bearer rpa_ak_…`, the break-glass admin key. It is off unless
// the ADMIN_KEY_FILE setting is set, always has an expiry (ADMIN_KEY_EXPIRES), is compared by its hash in
// constant time, and every use is an audit event key.use, written before the action runs, with the fingerprint of the
// key line that matched (adminKeyFingerprint), so the audit shows when the old line is no longer used. The file may
// hold two keys, one per line, and both are accepted, so the admin key can be changed on two replicas one after the
// other without a moment where a command is refused (config.mjs). Without a valid key every admin route answers 401
// before it reads anything else of the request, and asks nothing of the database: the refusal is counted, and the
// count is written as one key.use event (outcome refused) per minute (audit.mjs).
//
// Every change is recorded in the transaction that makes it, as its last statement (audit.mjs recordEvent): a token or
// client key made (token.create, client-key.create), a client key rotated (client-key.rotate), a value of one ended
// (client-key.revoke-value), a token ended or a client key revoked, a machine approved, released or revoked. A refused
// change (not found, wrong state) rolls back and leaves no event. The client key logic is client-keys.mjs, which the
// console calls as well.
//
// Revoke and release mark the row (and, for revoke, list the key in revoked_keys) and commit first; then they ask the
// machine registry to drop the machine's connection (revoke sends `revoked` first; release closes with its code). They promise nothing about the machine's own state: nothing RPA
// Control sends stops a machine for good, and the next connection of a revoked or released machine is refused.
//
// Revoking a client key sets revoked_at (once: a second call answers the same and changes nothing) and commits; then the
// worker leg ends that key's waiting connects and open channels on this replica with the close code and reason of
// `unauthorized`. The lookup ignores a revoked key, so the next connect is refused as for an unknown key. Revoking one
// value of a key does the same for the connections that value opened; those of the other value stay. In RPA Queue the
// work queues do the same for the key's waiting claims (queues.mjs endKey: 401 unauthorized). Both run on the replica
// that leads (the other passes admin requests on to it), which holds every connection.
//
// A client key is handed out bound to the address it belongs to: rpa_ck_…@<host>[:<port>] (no port: 443), from the
// first configured public host name, as the credential in n8n takes it. Only the bare key's hash is stored.
//
// RPA Queue (role.mjs: no machine side) keeps the token, machine and pool routes behind the admin key and answers them
// 409 machines_off (ADMIN_MESSAGES.machines_off) after the key.use event, without reading the body (the connection is
// closed after the answer); a client key that names pools or is read-only is refused 409 machines_off too
// (client-keys.mjs). A client key's open connections are then 0 (no worker leg); revoking it ends its waiting claims.
//
// RPA Control (role.mjs: no work queues) is the mirror image: it keeps the routes of the work queues behind the admin
// key (the queue list and create here; a queue's items, an item, item resolve and cancel and what queues feed, which
// RPA Queue's queues.mjs adds) and answers them 409 queues_off (ADMIN_MESSAGES.queues_off) after the key.use event,
// without reading the body; a client key that names queues is refused 409 queues_off too (client-keys.mjs).
import { createHash } from 'node:crypto';
import { matchesFormat, secretHash } from '../protocol/messages.mjs';
import { readBody, utf8 } from './enroll.mjs';
import { auditStatus, recordEvent } from './audit.mjs';
import {
  boundClientKey, CLIENT_KEY_ERRORS, ClientKeyError, ClientKeyRequestError, createClientKey, listClientKeys, revokeClientKey, revokeClientKeyValue, rotateClientKey,
} from './client-keys.mjs';
import { foldName, foldSql } from './names.mjs';
import { adminItemAction } from './queues.mjs';
import { IMAGE_ROLE, NO_MACHINES, NO_QUEUES } from './role.mjs';
import { isSecret, sameHash } from './secrets.mjs';
import { FeedsRefusal, makeQueue, parseFeeds, parseLimit, QUEUE_NAME_TAKEN, TARGET_TEXTS } from './targets.mjs';
import { createToken, endToken, listTokens, TokenRequestError } from './tokens.mjs';

/** The largest admin request body. */
export const MAX_ADMIN_BODY_BYTES = 64 * 1024;
export { MAX_KEY_SCOPE } from './client-keys.mjs';

/** The admin API's messages for a role (role.mjs): the one that names the service names the role's. */
export function adminMessages(role) {
  return Object.freeze({
    unauthorized: `The admin API needs a valid admin key: Authorization: Bearer rpa_ak_…. The key is off unless ${role.product} is configured with one, and it expires.`,
    name_taken: QUEUE_NAME_TAKEN,
    too_large: 'The request body is larger than the admin API accepts.',
    machines_off: NO_MACHINES,
    queues_off: NO_QUEUES,
  });
}
/** The image's (adminRoutes uses those of the role of its config). */
export const ADMIN_MESSAGES = adminMessages(IMAGE_ROLE);

/** The 404 not_found of each admin route, naming what was not found. */
export const NOT_FOUND_MESSAGES = Object.freeze({
  token: 'There is no enrollment token with this id (control token list shows the ids).',
  machine: 'There is no machine of this name (control machines lists them).',
  clientKey: CLIENT_KEY_ERRORS.not_found.message,
});

/**
 * The 409 invalid_state of a machine action, with the state the machine is in: approve applies to a machine pending
 * approval only, release and revoke to one that is not released or revoked already.
 */
export function invalidStateMessage(action, current) {
  if (action === 'approve') return `The machine is ${current}: only a machine pending approval can be approved.`;
  return `The machine is ${current} already: there is nothing to ${action}.`;
}

const ACTIONS = Object.freeze({
  approve: { from: (s) => s === 'pending', to: 'active', drop: false },
  release: { from: (s) => s !== 'released', to: 'released', drop: 'machine_released' },
  revoke: { from: (s) => s !== 'revoked', to: 'revoked', drop: 'machine_revoked' },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The rest of a machine action's path: <name>/(approve|release|revoke). */
const MACHINE_ACTION = /^([^/]+)\/(approve|release|revoke)$/;
const iso = (d) => (d === null || d === undefined ? null : d.toISOString());

/**
 * Which line of the admin key file a request used, for its key.use event: the first 16 hex characters of SHA-256 over
 * the key's hash (SHA-256 of the key, lowercase hex). Not the key, not its hash, and nothing that leads back to either;
 * the same on every replica, and computed by an operator from the file:
 *   printf '%s' "$(printf '%s' "$KEY" | sha256sum | cut -c1-64)" | sha256sum | cut -c1-16
 */
export const adminKeyFingerprint = (hash) => createHash('sha256').update(hash, 'utf8').digest('hex').slice(0, 16);

/** A request whose body or path is wrong: 400 invalid_message naming the field. */
class BadRequest extends Error {
  constructor(field, message) {
    super(message);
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

/**
 * The admin key's check: check(req) is the fingerprint of the key line the request used (adminKeyFingerprint), or
 * undefined when it is not authorized (no key configured, none sent, a wrong one, two Authorization headers, or the key
 * expired). The admin API runs it first on every route, and a replica that does not lead runs it before it passes an
 * admin request on (server.mjs), with the same key file.
 * @param {{ hashes: readonly string[], expiresAt: string } | undefined} keyConfig config.adminKey
 * @param {() => number} [now]
 */
export function adminKeyCheck(keyConfig, now = Date.now) {
  return function check(req) {
    if (keyConfig === undefined) return undefined;
    const m = /^Bearer ([^ ]+)$/.exec(authorization(req) ?? '');
    if (!m || !isSecret('adminKey', m[1])) return undefined;
    const presented = secretHash(m[1]);
    // Compared with every configured value, each in constant time, whichever matches.
    const matches = keyConfig.hashes.map((h) => sameHash(presented, h));
    const line = matches.indexOf(true);
    if (line < 0 || now() >= Date.parse(keyConfig.expiresAt)) return undefined;
    return adminKeyFingerprint(keyConfig.hashes[line]);
  };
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
// { error } (not_found, invalid_state) for a refused change, which rolled back and left no event. The client key
// actions are client-keys.mjs; endClientKeyConnections below is what follows their commit.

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
 * Each pool that has a machine pending or active, or a run waiting for one of its machines, by name without ASCII case:
 * { pool, active, online, free, runsWaiting, runsWaitingForMachine, longestWaitMs }. active: its machines with the
 * status active (the database); the rest as this replica, the one that leads, holds them now (workerLeg.capacity, one
 * synchronous pass after the database read). pool: the name as a machine of it enrolled. At most one row per pool of
 * the machines table, so never longer than the machine list.
 * @param {{ db: { query: Function }, workerLeg: { capacity: () => any[] } }} deps
 */
export async function listPools({ db, workerLeg }) {
  const { rows } = await db.query(
    `SELECT ${foldSql('pool')} AS key, min(pool) AS pool,
            count(*) FILTER (WHERE status = 'active')::int AS active,
            count(*) FILTER (WHERE status IN ('pending', 'active'))::int AS enrolled
       FROM machines GROUP BY 1`,
  );
  const live = new Map(workerLeg.capacity().map((r) => [r.poolKey, r]));
  const stored = new Map(rows.map((r) => [r.key, r]));
  const out = [];
  for (const key of new Set([...stored.keys(), ...live.keys()])) {
    const s = stored.get(key);
    const l = live.get(key);
    if (!((s?.enrolled ?? 0) > 0 || (l?.online ?? 0) > 0 || (l?.runsWaiting ?? 0) > 0)) continue;
    out.push({
      pool: s?.pool ?? l?.name ?? key,
      active: s?.active ?? 0,
      online: l?.online ?? 0,
      free: l?.free ?? 0,
      runsWaiting: l?.runsWaiting ?? 0,
      runsWaitingForMachine: l?.runsWaitingForMachine ?? 0,
      longestWaitMs: l?.longestWaitMs ?? null,
      key,
    });
  }
  out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return out.map(({ key, ...r }) => r);
}

/**
 * After a client key or one value of it was revoked (client-keys.mjs, committed): ends what it holds open on this
 * replica, the one that leads: in RPA Control its connections (workerLeg.endKey), in RPA Queue its waiting claims
 * (queues.endKey). Returns how many ended; a failure is logged, never thrown.
 * @param {{ workerLeg?: { endKey: (keyId: string, options?: { valueId?: string }) => number },
 *   queues?: { endKey: (keyId: string, options?: { valueId?: string }) => number }, log: any }} deps
 */
export function endClientKeyConnections({ workerLeg, queues, log }, keyId, valueId) {
  // Each role has one of the two: RPA Control the worker leg, RPA Queue the work queues.
  let ended = 0;
  for (const side of [workerLeg, queues]) {
    if (side === undefined) continue;
    try {
      ended += side.endKey(keyId, valueId === undefined ? {} : { valueId });
    } catch (err) {
      log.warn('could not end the connections of a client key', { clientKeyId: keyId, error: err });
    }
  }
  return ended;
}

/**
 * Registers the admin API on the admin listener.
 * @param {{ route: Function }} admin the admin listener (http.mjs)
 * @param {{ pool: any, config: { publicHosts: readonly string[], adminKey?: { hashes: readonly string[], expiresAt: string } },
 *   log: { warn: Function, info: Function }, registry: ReturnType<typeof import('./registry.mjs').createRegistry>,
 *   workerLeg: { endKey: (keyId: string, options?: { valueId?: string }) => number, valueConnections: (valueId: string) => number },
 *   queues?: { endKey: (keyId: string, options?: { valueId?: string }) => number },
 *   audit?: { refusedAdmin: (address: string) => void }, now?: () => number }} options registry: the machine leg's
 *   registry, which lists machines and drops their legs; workerLeg: ends the connections of a revoked client key or
 *   value, and counts a value's; queues: RPA Queue's work queues, which end the waiting claims of a revoked client key
 *   or value (queues.mjs endKey); audit: counts refused requests (createAudit). In RPA Queue (config.role, this image's
 *   when the config has none) registry and workerLeg are not used (both undefined in the service): the token, machine
 *   and pool routes answer 409 machines_off. In RPA Control the routes of the work queues answer 409 queues_off, and
 *   queues is undefined.
 */
export function adminRoutes(admin, { pool, config, log, registry, workerLeg, queues, audit, now = Date.now }) {
  const keyConfig = config.adminKey;
  const role = config.role ?? IMAGE_ROLE;
  const texts = adminMessages(role);
  const machinesOff = !role.machines;
  const queuesOff = !role.workQueues;
  if (keyConfig !== undefined && now() >= Date.parse(keyConfig.expiresAt)) {
    log.warn(`the admin key expired: every admin request is refused until ${role.product} is started again with ${role.settingsPrefix}ADMIN_KEY_EXPIRES set to a future time`, { expiredAt: keyConfig.expiresAt });
  }

  /** The fingerprint of the key line the request used (adminKeyFingerprint), or undefined when it is not authorized. */
  const authorized = adminKeyCheck(keyConfig, now);

  /**
   * The route behind the admin key: 401 first; then a key.use event naming the action (a string, or a function of the
   * path); then the handler, its errors as answers. The handler gets that event ({ id, seq }) as its fourth argument.
   */
  const guarded = (action, handler) => async (req, res, ctx) => {
    const fingerprint = authorized(req);
    if (fingerprint === undefined) {
      audit?.refusedAdmin(ctx.address);
      return ctx.error(401, 'unauthorized', texts.unauthorized, { 'WWW-Authenticate': 'Bearer' });
    }
    const used = await recordEvent(pool, 'key.use', {
      actor: 'admin-key', key: 'admin', fingerprint, action: typeof action === 'function' ? action(ctx) : action, outcome: 'ok',
    });
    try {
      return await handler(req, res, ctx, used);
    } catch (err) {
      if (err instanceof BadRequest || err instanceof TokenRequestError || err instanceof ClientKeyRequestError) {
        return ctx.error(400, 'invalid_message', err.message);
      }
      if (err instanceof ClientKeyError) return ctx.error(err.status, err.code, err.message);
      throw err;
    }
  };
  const withBody = (handler) => async (req, res, ctx) => {
    const body = await jsonBody(req);
    if (body === undefined) return ctx.error(413, 'too_large', texts.too_large);
    return handler(body, ctx);
  };

  /** A route behind the key that is refused in one sentence (code: machines_off or queues_off), after its key.use event. */
  const refusedRoute = (code, action) => guarded(action, async (req, res, ctx) => {
    // The body is not read: the connection is closed after the answer.
    res.shouldKeepAlive = false;
    return ctx.error(409, code, texts[code]);
  });

  if (machinesOff) {
    // The same routes, behind the same key, each refused in one sentence.
    const off = (action) => refusedRoute('machines_off', action);
    admin.route('GET', '/v1/admin/tokens', off('tokens.list'));
    admin.route('POST', '/v1/admin/tokens', off('tokens.create'));
    admin.route('POST', { prefix: '/v1/admin/tokens/' }, off('tokens.revoke'));
    admin.route('GET', '/v1/admin/machines', off('machines.list'));
    admin.route('GET', '/v1/admin/pools', off('pools.list'));
    admin.route('POST', { prefix: '/v1/admin/machines/' }, off((ctx) => `machines.${MACHINE_ACTION.exec(ctx.path.slice('/v1/admin/machines/'.length))?.[2] ?? 'unknown'}`));
  } else {
    // ---- tokens
    admin.route('GET', '/v1/admin/tokens', guarded('tokens.list', async (req, res, ctx) => ctx.json(200, await listTokens(pool))));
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
      if (result.error) return ctx.error(404, 'not_found', NOT_FOUND_MESSAGES.token);
      return ctx.json(200, { id: result.id, pool: result.pool, ended: true });
    }));

    // ---- machines
    admin.route('GET', '/v1/admin/machines', guarded('machines.list', async (req, res, ctx) => {
      const machines = await registry.list();
      return ctx.json(200, {
        machines: machines.map((m) => ({
          machineId: m.machineId, name: m.name, pool: m.pool, status: m.status, version: m.version, online: m.online, busy: m.busy, lastSeen: m.lastSeen,
        })),
        approveNewMachines: config.approveNewMachines === true,
      });
    }));
    // ---- pools: behind the admin key, as the machine list, and answered by the replica that leads, which holds every
    // connection (the other passes the request on, as every admin request).
    admin.route('GET', '/v1/admin/pools', guarded('pools.list', async (req, res, ctx) => ctx.json(200, { pools: await listPools({ db: pool, workerLeg }) })));
    const machineAction = (ctx) => MACHINE_ACTION.exec(ctx.path.slice('/v1/admin/machines/'.length));
    admin.route('POST', { prefix: '/v1/admin/machines/' }, guarded((ctx) => `machines.${machineAction(ctx)?.[2] ?? 'unknown'}`, async (req, res, ctx) => {
      const m = machineAction(ctx);
      const result = m ? await changeMachine({ db: pool, registry, log }, m[1], m[2], ADMIN_KEY_ACTOR) : { error: 'not_found' };
      if (result.error === 'invalid_state') return ctx.error(409, 'invalid_state', invalidStateMessage(m[2], result.current));
      if (result.error) return ctx.error(404, 'not_found', NOT_FOUND_MESSAGES.machine);
      return ctx.json(200, result.machine);
    }));

  }

  // ---- client keys
  admin.route('GET', '/v1/admin/client-keys', guarded('client-keys.list', async (req, res, ctx) => {
    const keys = await listClientKeys(pool);
    // Open connections per value, as this replica (the one that leads) holds them: 0 for the old value says n8n has
    // moved to the new one.
    for (const k of keys) for (const v of k.values) v.connections = workerLeg === undefined ? 0 : workerLeg.valueConnections(v.id);
    return ctx.json(200, { clientKeys: keys });
  }));
  admin.route(
    'POST',
    '/v1/admin/client-keys',
    guarded('client-keys.create', withBody(async (body, ctx) => {
      const made = await createClientKey(pool, {
        name: body.name, pools: body.pools, queues: body.queues, audit: body.audit, readOnly: body.readOnly, expiresAt: body.expiresAt, by: ADMIN_KEY_ACTOR, now: now(),
        machines: role.machines, workQueues: role.workQueues,
      });
      log.info('client key made', { clientKeyId: made.id, pools: made.pools.length, queues: made.queues.length });
      return ctx.json(201, {
        id: made.id, name: made.name, pools: made.pools, queues: made.queues, audit: made.audit, readOnly: made.readOnly, expiresAt: made.expiresAt, valueId: made.values[0].id,
        clientKey: boundClientKey(made.secret, config.publicHosts[0]),
      });
    })),
  );

  const endConnections = (keyId, valueId) => endClientKeyConnections({ workerLeg, queues, log }, keyId, valueId);

  const KEY_PATH = /^([^/]+)\/(?:(revoke|rotate)|values\/([^/]+)\/revoke)$/;
  const keyPath = (ctx) => {
    const m = KEY_PATH.exec(ctx.path.slice('/v1/admin/client-keys/'.length));
    if (!m) return undefined;
    return { id: m[1], valueId: m[3], action: m[3] !== undefined ? 'revoke-value' : m[2] };
  };
  admin.route('POST', { prefix: '/v1/admin/client-keys/' }, guarded((ctx) => `client-keys.${keyPath(ctx)?.action ?? 'unknown'}`, async (req, res, ctx) => {
    const p = keyPath(ctx);
    if (!p || !UUID.test(p.id) || (p.valueId !== undefined && !UUID.test(p.valueId))) return ctx.error(404, 'not_found', NOT_FOUND_MESSAGES.clientKey);
    if (p.action === 'rotate') {
      return withBody(async (body) => {
        const rotated = await rotateClientKey(pool, p.id, { expiresAt: body.expiresAt, by: ADMIN_KEY_ACTOR, now: now() });
        log.info('client key rotated', { clientKeyId: rotated.id, valueId: rotated.value.id });
        return ctx.json(201, {
          id: rotated.id, name: rotated.name, pools: rotated.pools, queues: rotated.queues, value: rotated.value, oldValue: rotated.oldValue,
          clientKey: boundClientKey(rotated.secret, config.publicHosts[0]),
        });
      })(req, res, ctx);
    }
    if (p.action === 'revoke-value') {
      const done = await revokeClientKeyValue(pool, p.id, p.valueId, { by: ADMIN_KEY_ACTOR });
      // Committed first; then the connections that value opened on this replica end.
      const ended = endConnections(done.id, done.value.id);
      log.info('client key value revoked', { clientKeyId: done.id, valueId: done.value.id, ended });
      return ctx.json(200, done);
    }
    const key = await revokeClientKey(pool, p.id, { by: ADMIN_KEY_ACTOR });
    // Committed first; then the connections of this key on this replica end (a repeat ends any that are left).
    const ended = endConnections(key.id);
    log.info('client key revoked', { clientKeyId: key.id, ended });
    return ctx.json(200, key);
  }));

  // ---- audit
  // The key.use this request just wrote is left out of the backlog: an idle system shows none, not its own request.
  admin.route('GET', '/v1/admin/audit', guarded('audit.status', async (req, res, ctx, used) => ctx.json(200, await auditStatus(pool, config.audit, { except: used.id }))));

  // ---- queues
  if (queuesOff) {
    // The same routes, behind the same key, each refused in one sentence (the action as RPA Queue's event names it).
    const off = (action) => refusedRoute('queues_off', action);
    admin.route('GET', '/v1/admin/queues', off('queues.list'));
    admin.route('POST', '/v1/admin/queues', off('queues.create'));
    admin.route('GET', { prefix: '/v1/admin/queues/' }, off('queues.items'));
    admin.route('GET', { prefix: '/v1/admin/items/' }, off('items.read'));
    admin.route('POST', { prefix: '/v1/admin/items/' }, off((ctx) => adminItemAction(ctx.path)));
    admin.route('GET', '/v1/admin/feeds', off('feeds.list'));
    admin.route('POST', '/v1/admin/feeds', off('feeds.set'));
    return { guarded, withBody };
  }
  admin.route('GET', '/v1/admin/queues', guarded('queues.list', async (req, res, ctx) => {
    const { rows } = await pool.query(`SELECT name, created_at, target FROM queues ORDER BY ${foldSql('name')}`);
    return ctx.json(200, { queues: rows.map((r) => ({ name: r.name, createdAt: iso(r.created_at), feeds: r.target })) });
  }));
  admin.route(
    'POST',
    '/v1/admin/queues',
    guarded('queues.create', withBody(async (body, ctx) => {
      if (!matchesFormat('name', body.name)) throw new BadRequest('name', 'name must be 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.');
      const feeds = parseFeeds(body.feeds);
      if (feeds === undefined) throw new BadRequest('feeds', TARGET_TEXTS.feeds(role.product));
      const limit = body.limit === undefined ? undefined : typeof body.limit === 'number' ? parseLimit(body.limit) : undefined;
      if (body.limit !== undefined && limit === undefined) throw new BadRequest('limit', TARGET_TEXTS.limit);
      try {
        const made = await makeQueue(pool, { name: body.name, feeds, limit, by: ADMIN_KEY_ACTOR });
        log.info('work queue made', { queue: made.name, feeds: made.feeds, limit: made.limit, feedsMade: made.feedsMade });
        return ctx.json(201, { name: made.name, createdAt: made.createdAt, feeds: made.feeds, limit: made.limit });
      } catch (err) {
        if (err instanceof FeedsRefusal) return ctx.error(err.status, err.code, err.message);
        throw err;
      }
    })),
  );
  // Other parts add their admin routes behind the same key (queues.mjs: the review routes).
  return { guarded, withBody };
}
