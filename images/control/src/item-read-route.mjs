// GET /v1/items/<id> and GET /v1/queues/<queue>/items?reference=<text> on the service listener: one work queue item, of
// a queue the client key names, as it is now: a workflow asks what happened to an item it added, by the id the add
// answered or by its own reference. Authenticated by the client key alone, as the queue routes are and in their words
// (queues.mjs queueMessages): the key is looked up before anything else of the request is read (401 unauthorized), and
// an audit key and a read-only key are refused by name (403 forbidden). Then the path and the query (parseItemRead): a
// path that is neither read is 404 as a route that does not exist, a query with anything but `reference` (the queue
// path's) and `payload=true` is 400 invalid_message. On the replica that leads, as every route but /healthz (http.mjs).
//
// Who may: by reference, a queue the key does not name and a queue that does not exist get 403 forbidden, as an add to
// it does. By id, the item is read first and its queue checked after: an item of a queue the key does not name is the
// same 404 not_found as an id no item has, the same answer after the same one read, so nothing tells a caller which
// items exist. Queue names are compared without ASCII case. One indexed read per request: the item by its primary key,
// or the queue by its name (queues_name_ascii_ci_key) joined to the item by its reference (items_queue_reference_key).
//
// The answer: id, queue (as stored), reference (when it has one), status, final (FINAL_STATUSES: the service does
// nothing more with it by itself), attempt (the attempts it has had), deferrals, failureKind (once it failed or went to
// review by a failure), reason (in review only: reviewReason), createdAt, updatedAt, lockedUntil (while in_progress),
// deferUntil (while deferred), result and error (when the claimer gave them). Never the lock token. The payload only
// with payload=true, and each such read writes the audit event queue.peek (actor, queue, items: [id]) on its own, as a
// peek does; a read without the payload writes none. Nothing of the item reaches a log line.
import { isAddressLimited } from './address-limit.mjs';
import { ControlProtocolError } from '../protocol/errors.mjs';
import { FINAL_STATUSES } from '../protocol/limits.mjs';
import { parseClientKey, parseItemRead, requestHeaders } from '../protocol/messages.mjs';
import { foldName, foldSql } from './names.mjs';
import { isItemId, queueMessages, reviewReason } from './queues.mjs';
import { IMAGE_ROLE } from './role.mjs';

/** The columns an answer is made of; the payload is read only when it is asked for. */
const COLUMNS = 'i.id, i.queue, i.reference, i.status, i.attempts, i.deferrals, i.failure_kind, i.outcome, i.created_at, i.updated_at, i.locked_until, i.defer_until, i.result, i.error';
const NO_ITEM = 'There is no such item.';
const NO_ROUTE = 'There is no such route.';

/** The refusal of a query, naming the parameter (never its value). */
const refusedQuery = (field) => (field === 'query'
  ? 'The request is not valid: the query holds a parameter this read does not take.'
  : `The request is not valid: the query parameter ${field} is missing or not valid.`);

/** The query as sent: the text after the first "?" of the request target, or "". */
const rawQuery = (url) => {
  const at = typeof url === 'string' ? url.indexOf('?') : -1;
  return at === -1 ? '' : url.slice(at + 1);
};

const iso = (d) => new Date(d).toISOString();

/** An item row as the answer has it. */
function itemOf(row, withPayload) {
  return {
    id: String(row.id),
    queue: row.queue,
    ...(row.reference !== null ? { reference: row.reference } : {}),
    status: row.status,
    final: FINAL_STATUSES.includes(row.status),
    attempt: row.attempts,
    deferrals: row.deferrals,
    ...(row.failure_kind !== null ? { failureKind: row.failure_kind } : {}),
    ...(row.status === 'review' ? { reason: reviewReason(row) } : {}),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(row.status === 'in_progress' && row.locked_until !== null ? { lockedUntil: iso(row.locked_until) } : {}),
    ...(row.status === 'deferred' && row.defer_until !== null ? { deferUntil: iso(row.defer_until) } : {}),
    ...(row.result !== null ? { result: row.result } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(withPayload ? { payload: row.payload } : {}),
  };
}

/**
 * @param {{ pool: { query: Function }, lookupClientKey: (key: string) => Promise<{ id: string, queues: string[], audit?: boolean, readOnly?: boolean } | undefined>,
 *   audit: { emit: (event: string, fields: object) => unknown }, log: any, role?: typeof IMAGE_ROLE }} options role: the service's
 *   (config.role), whose name the messages give (the image's unless given)
 * @returns the route handler (req, res, ctx), for both paths
 */
export function itemReadRoute({ pool, lookupClientKey, audit, log, role = IMAGE_ROLE }) {
  const texts = queueMessages(role);
  return async (req, res, ctx) => {
    let key;
    try {
      key = parseClientKey(requestHeaders(req));
    } catch {
      return ctx.error(401, 'unauthorized', texts.unauthorized, { 'WWW-Authenticate': 'Bearer' });
    }
    let client;
    try {
      client = await lookupClientKey(key, ctx.address);
    } catch (err) {
      // An address over its limit of refused credentials: answered 429 by the listener (http.mjs).
      if (isAddressLimited(err)) throw err;
      log.error('could not look up a client key', { error: err });
      return ctx.error(500, 'internal_error', texts.internal_error);
    }
    if (!client) return ctx.error(401, 'unauthorized', texts.unauthorized, { 'WWW-Authenticate': 'Bearer' });
    if (client.audit === true) return ctx.error(403, 'forbidden', texts.audit_key);
    if (client.readOnly === true) return ctx.error(403, 'forbidden', texts.read_only_key);
    let read;
    try {
      read = parseItemRead(ctx.path, rawQuery(req.url));
    } catch (err) {
      if (!(err instanceof ControlProtocolError)) throw err;
      if (err.field === 'path') return ctx.error(404, 'not_found', NO_ROUTE);
      return ctx.error(400, 'invalid_message', refusedQuery(err.field));
    }
    const named = new Set((client.queues ?? []).map(foldName));
    const columns = read.payload ? `${COLUMNS}, i.payload` : COLUMNS;
    let row;
    if (read.id !== undefined) {
      // An id of no item's form (not a positive bigint) is no item: the same answer, with nothing to read.
      if (!isItemId(read.id)) return ctx.error(404, 'not_found', NO_ITEM);
      ({ rows: [row] } = await pool.query(`SELECT ${columns} FROM items i WHERE i.id = $1`, [read.id]));
      // The scope is checked after the read, so an item of another queue is answered as one that does not exist.
      if (row === undefined || !named.has(foldName(row.queue))) return ctx.error(404, 'not_found', NO_ITEM);
    } else {
      if (!named.has(foldName(read.queue))) return ctx.error(403, 'forbidden', texts.forbidden);
      // One row when the queue exists (its item's columns null when it holds no such reference), none when it does not.
      const { rows } = await pool.query(
        `SELECT ${columns} FROM (SELECT name FROM queues WHERE ${foldSql('name')} = $1) q LEFT JOIN items i ON i.queue = q.name AND i.reference = $2`,
        [foldName(read.queue), read.reference],
      );
      if (rows.length === 0) return ctx.error(403, 'forbidden', texts.forbidden);
      row = rows[0];
      if (row.id === null) return ctx.error(404, 'not_found', NO_ITEM);
    }
    const item = itemOf(row, read.payload);
    if (read.payload) audit.emit('queue.peek', { actor: `client-key:${client.id}`, queue: row.queue, items: [item.id] });
    return ctx.json(200, item);
  };
}
