// GET /v1/machines on the service listener: the machines of the pools a client key may use, for the RPA node's List
// Machines. Authenticated by the client key alone (`Authorization: Bearer rpa_ck_…`, looked up before anything else of
// the request is read; a missing, malformed, unknown, expired or revoked key is 401 unauthorized and learns nothing),
// never by the admin key. The answer holds only the machines of the key's pools (names compared without ASCII case): a
// key with queues alone gets an empty list, an audit key 403 forbidden. Each entry has the name, pool, status, version, online, busy, lastSeen and,
// when a heartbeat declared one, the policyHash; no machine id, key, address or token, and no other pool's machine.
import { parseClientKey, requestHeaders } from '../protocol/messages.mjs';
import { foldName } from './names.mjs';

const UNAUTHORIZED = 'The client key is not valid.';

/**
 * @param {{ registry: { list: () => Promise<any[]> }, lookupClientKey: (key: string) => Promise<{ id: string, pools: string[] } | undefined>, log: any }} options
 * @returns the route handler (req, res, ctx)
 */
export function machinesRoute({ registry, lookupClientKey, log }) {
  return async (req, res, ctx) => {
    let key;
    try {
      key = parseClientKey(requestHeaders(req));
    } catch {
      return ctx.error(401, 'unauthorized', UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' });
    }
    let client;
    try {
      client = await lookupClientKey(key);
    } catch (err) {
      log.error('could not look up a client key', { error: err });
      return ctx.error(500, 'internal_error', 'RPA Control could not answer this request.');
    }
    if (!client) return ctx.error(401, 'unauthorized', UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' });
    if (client.audit) return ctx.error(403, 'forbidden', 'This client key is an audit key: it only posts audit events.');
    const scope = new Set(client.pools.map(foldName));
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
