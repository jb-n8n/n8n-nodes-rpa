// The two lists a client key reads on the service listener: the machines and the capacity of the pools that key may use.
//   GET /v1/machines  the machines, for the RPA node's List Machines. Each entry has the name, pool, status, version,
//                     online, busy, lastSeen and, when a heartbeat declared one, the policyHash.
//   GET /v1/pools     each pool's capacity now, for a tool that powers machines on and off: the entries of the admin
//                     API's pool list (admin.mjs listPools: pool, active, online, free, runsWaiting,
//                     runsWaitingForMachine, longestWaitMs) of the key's pools only, so at most one per pool it names,
//                     and readOnly: whether the key that asked is a read-only key (RPA Queue takes the answer only then).
// Both are authenticated by the client key alone (`Authorization: Bearer rpa_ck_…`, looked up before anything else of
// the request is read; a missing, malformed, unknown, expired or revoked key is 401 unauthorized and learns nothing),
// never by the admin key. Both answer from the replica that leads, which holds every machine's connection and the line
// of runs waiting: http.mjs answers 503 not_leader on the other, as for every route of the service listener. The pools
// ask once more after their read, in the same turn as the read of the line (pools.mjs capacity): a replica that
// stopped leading meanwhile has ended its line, and answers 503 not_leader rather than its own empty numbers.
//
// Which pools: a key's pools (names compared without ASCII case), or a read-only key's (client-keys.mjs: it reads
// these two lists and nothing else), taken from the stored key the request carried (readScope), never from the
// request. A key with queues alone gets empty lists, an audit key 403 forbidden. The answers hold no machine id, key,
// address or token, and nothing of another pool. No log line names a pool.
import { isAddressLimited } from './address-limit.mjs';
import { parseClientKey, requestHeaders } from '../protocol/messages.mjs';
import { listPools } from './admin.mjs';
import { foldName } from './names.mjs';
import { ROLES } from './role.mjs';

// The machine side runs in RPA Control alone (role.mjs: RPA Queue has none), so its texts name RPA Control.
const PRODUCT = ROLES.control.product;

const UNAUTHORIZED = 'The client key is not valid.';

/** The pools whose machines and capacity a looked-up key reads, folded: a read-only key's own, else the pools it reaches. */
export const readScope = (client) => new Set((client.readOnly === true ? client.readPools ?? [] : client.pools).map(foldName));

/**
 * The client key of a request, or undefined after answering the refusal (401, 403 for an audit key, 500).
 * @param {(key: string) => Promise<any>} lookupClientKey
 */
async function readerOf(req, ctx, lookupClientKey, log) {
  let key;
  try {
    key = parseClientKey(requestHeaders(req));
  } catch {
    ctx.error(401, 'unauthorized', UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' });
    return undefined;
  }
  let client;
  try {
    client = await lookupClientKey(key, ctx.address);
  } catch (err) {
    // An address over its limit of refused credentials: answered 429 by the listener (http.mjs).
    if (isAddressLimited(err)) throw err;
    log.error('could not look up a client key', { error: err });
    ctx.error(500, 'internal_error', `${PRODUCT} could not answer this request.`);
    return undefined;
  }
  if (!client) {
    ctx.error(401, 'unauthorized', UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' });
    return undefined;
  }
  if (client.audit) {
    ctx.error(403, 'forbidden', 'This client key is an audit key: it only posts audit events.');
    return undefined;
  }
  return client;
}

/**
 * @param {{ registry: { list: () => Promise<any[]> }, lookupClientKey: (key: string) => Promise<{ id: string, pools: string[], readOnly?: boolean, readPools?: string[] } | undefined>, log: any }} options
 * @returns the route handler (req, res, ctx)
 */
export function machinesRoute({ registry, lookupClientKey, log }) {
  return async (req, res, ctx) => {
    const client = await readerOf(req, ctx, lookupClientKey, log);
    if (client === undefined) return undefined;
    const scope = readScope(client);
    const machines = (await registry.list())
      .filter((m) => scope.has(foldName(m.pool)))
      .map((m) => ({
        name: m.name,
        pool: m.pool,
        status: m.status,
        version: m.version,
        online: m.online,
        busy: m.busy,
        lastSeen: m.lastSeen,
        ...(m.policyHash !== undefined ? { policyHash: m.policyHash } : {}),
      }));
    return ctx.json(200, { machines });
  };
}

/**
 * @param {{ db: { query: Function }, workerLeg: { capacity: () => any[] }, lookupClientKey: (key: string) => Promise<{ id: string, pools: string[], readOnly?: boolean, readPools?: string[] } | undefined>,
 *   log: any, leading?: () => boolean }} options leading: whether this replica leads (leader.mjs isLeader; default: always)
 * @returns the route handler (req, res, ctx)
 */
export function poolsRoute({ db, workerLeg, lookupClientKey, log, leading = () => true }) {
  return async (req, res, ctx) => {
    const client = await readerOf(req, ctx, lookupClientKey, log);
    if (client === undefined) return undefined;
    const scope = readScope(client);
    const readOnly = client.readOnly === true;
    // A key with no pool reads nothing: no query.
    if (scope.size === 0) return ctx.json(200, { readOnly, pools: [] });
    const all = await listPools({ db, workerLeg });
    // The listener answers this error 503 not_leader (http.mjs).
    if (!leading()) throw Object.assign(new Error('this replica stopped leading'), { code: 'not_leader' });
    const pools = all.filter((p) => scope.has(foldName(p.pool)));
    return ctx.json(200, { readOnly, pools });
  };
}
