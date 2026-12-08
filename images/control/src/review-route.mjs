// GET /v1/review on the service listener: the work queue items in review, where a person decides them, of the queues a
// client key names. The RPA node's List Review Items reads it, and RPA: Operations mails each item once when it shows
// up here. Authenticated by the client key alone, as the queue routes are and in their words (queues.mjs
// QUEUE_MESSAGES): the key is looked up before anything else of the request is read (401 unauthorized), and an audit
// key and a read-only key are refused by name (403 forbidden). A key names a queue with one right, to add and to claim (client_keys.queues),
// so this asks for the right a claim needs; a key that names no queue gets an empty list.
//
// The answer: `items`, the oldest in review first, at most QUEUE_LIMITS.maxReviewItems, each with its queue, id,
// reference (when it has one), attempt, deferrals, reason (reviewReason: submitted, deferred or lock_expired) and since (when the
// item last changed); and `total`, how many items of those queues are in review. Never a payload, a result or an error text.
import { isAddressLimited } from './address-limit.mjs';
import { QUEUE_LIMITS } from '../protocol/limits.mjs';
import { parseClientKey, requestHeaders } from '../protocol/messages.mjs';
import { foldName, foldSql } from './names.mjs';
import { queueMessages, reviewReason } from './queues.mjs';
import { IMAGE_ROLE } from './role.mjs';

/**
 * @param {{ pool: { query: Function }, lookupClientKey: (key: string) => Promise<{ id: string, queues: string[], audit?: boolean, readOnly?: boolean } | undefined>, log: any,
 *   role?: typeof IMAGE_ROLE }} options role: the service's (config.role), whose name the messages give (the image's unless given)
 * @returns the route handler (req, res, ctx)
 */
export function reviewRoute({ pool, lookupClientKey, log, role = IMAGE_ROLE }) {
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
    const named = [...new Set((client.queues ?? []).map(foldName))];
    if (named.length === 0) return ctx.json(200, { items: [], total: 0 });
    // The queues the key names, as stored: the index on (queue, status, id) serves both reads.
    const queues = `SELECT name FROM queues WHERE ${foldSql('name')} = ANY($1::text[])`;
    const { rows } = await pool.query(
      `SELECT id, queue, reference, attempts, deferrals, outcome, updated_at FROM items
        WHERE status = 'review' AND queue IN (${queues}) ORDER BY updated_at, id LIMIT $2`,
      [named, QUEUE_LIMITS.maxReviewItems],
    );
    const { rows: [{ total }] } = await pool.query(`SELECT count(*)::int AS total FROM items WHERE status = 'review' AND queue IN (${queues})`, [named]);
    const items = rows.map((r) => ({
      queue: r.queue,
      id: String(r.id),
      ...(r.reference !== null ? { reference: r.reference } : {}),
      attempt: r.attempts,
      deferrals: r.deferrals,
      reason: reviewReason(r),
      since: new Date(r.updated_at).toISOString(),
    }));
    return ctx.json(200, { items, total: Math.max(total, items.length) });
  };
}
