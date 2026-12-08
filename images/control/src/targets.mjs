// What a work queue in RPA Queue feeds, and the limit on runs at once (migration 0017). Every queue RPA Queue makes feeds
// exactly one thing: the browser service (`browser`) or one Windows pool (`pool:<name>`, the pool's name as RPA Control
// knows it). It is named when the queue is made and never changes. Each thing fed has a limit on runs at once that a
// person sets, shared by every queue that feeds it: a claim hands out an item only while the items in progress across
// those queues are fewer (queues.mjs). The first time a thing is named, its limit comes with it; after that only "feeds
// set" changes it (the admin API, `control feeds set`, the console). Both write the audit event queue.feeds.limit: the
// first limit (to, no from) where the first queue that feeds the thing is made, a change (from, to) where it is set. A
// limit lowered below what is in progress cancels nothing: claims hand out nothing until the count has fallen under it.
// Every queue made writes queue.create (who made it, the queue, what it feeds) in the transaction that made it.
//
// In code a thing fed is a target (queue_targets, queues.target, which every queue has: migration 0018); in words a
// person reads it is what a queue feeds. RPA Control has no work queues, so it has no target.
//
// The functions here take the database (for a change, the leader's checked writes) and are shared by the admin API
// (admin.mjs, queues.mjs), the console (console/pages/queues.mjs) and queue-key (queue-key.mjs). A refused request
// throws FeedsRefusal (status, code, message) and writes nothing.
import { QUEUE_TARGETS } from '../protocol/limits.mjs';
import { matchesFormat } from '../protocol/messages.mjs';
import { recordEvent } from './audit.mjs';
import { foldName, foldSql } from './names.mjs';
import { ROLES } from './role.mjs';

/** The browser service, as a queue names it. */
export const BROWSER = 'browser';
/** A Windows pool, as a queue names it: this, then the pool's name. */
export const POOL_PREFIX = 'pool:';
/** The two forms of what a queue feeds, as the refusals say them. */
export const FEEDS_FORMS = `browser (the browser service) or pool:<name> (a Windows pool, by its name in ${ROLES.control.product})`;
/** The answer to a queue name that is taken. */
export const QUEUE_NAME_TAKEN = 'A queue of this name exists.';

/** The refusals, in one sentence each. field: how the caller names the limit (limit, --limit <n>, Runs at once). */
export const TARGET_TEXTS = Object.freeze({
  feeds: (product) => `feeds must be ${FEEDS_FORMS}: a queue in ${product} names what it feeds.`,
  limit: `limit must be a whole number from 1 to ${QUEUE_TARGETS.maxRunsAtOnce}: the most runs at once.`,
  limitNeeded: (name, field) => `Nothing feeds ${name} yet, so ${field} must come with it: the most runs at once, a whole number from 1 to ${QUEUE_TARGETS.maxRunsAtOnce}.`,
  limitDiffers: (name, limit) => `${name} takes ${limit} runs at once already: a new queue keeps that, and feeds set changes it.`,
  notFound: (name) => `Nothing feeds ${name} yet: it gets its limit when the first queue that feeds it is made.`,
});

/** A refused request: the admin API's status and code, and the sentence. Nothing was written. */
export class FeedsRefusal extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'FeedsRefusal';
    this.status = status;
    this.code = code;
  }
}

/**
 * What a feeds text names: { name, kind, pool } (pool null for the browser), or undefined. Exactly `browser`, or
 * `pool:` and a pool name of the protocol's name format.
 */
export function parseFeeds(text) {
  if (text === BROWSER) return { name: BROWSER, kind: 'browser', pool: null };
  if (typeof text !== 'string' || !text.startsWith(POOL_PREFIX)) return undefined;
  const pool = text.slice(POOL_PREFIX.length);
  return matchesFormat('name', pool) ? { name: text, kind: 'pool', pool } : undefined;
}

/** A limit as a request gives it (a JSON number, or digits from a form or a command line): 1 to maxRunsAtOnce, or undefined. */
export function parseLimit(value) {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]{1,6}$/.test(value) ? Number(value) : Number.NaN;
  return Number.isInteger(n) && n >= 1 && n <= QUEUE_TARGETS.maxRunsAtOnce ? n : undefined;
}

const COLUMNS = 'name, kind, pool, run_limit, set_at, set_by';
const iso = (d) => (d === null || d === undefined ? null : d.toISOString());
const setByOf = (by) => String(by.createdBy).slice(0, 256);

/** Runs fn(client) in a transaction; a throw rolls back. */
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

/** The target a name names, without ASCII case (its row), or undefined; lock: FOR UPDATE. */
export async function findTarget(db, name, { lock = false } = {}) {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM queue_targets WHERE ${foldSql('name')} = $1${lock ? ' FOR UPDATE' : ''}`, [foldName(name)]);
  return rows[0];
}

/**
 * Inside a transaction: the target `feeds` names ({ name, kind, pool }), made with `limit` when nothing feeds it yet.
 * Resolves to { target (its row), made }. Throws FeedsRefusal limit_needed (400) when it is new and no limit came,
 * limit_differs (409) when it exists with another limit. Two transactions that make the same target at once make one
 * row: the second waits for the first (ON CONFLICT) and reads it.
 * @param {{ query: Function }} client
 * @param {{ name: string, kind: string, pool: string | null }} feeds
 * @param {number | undefined} limit
 * @param {{ createdBy: string }} by who sets the limit
 * @param {string} field how the caller names the limit in the refusal
 */
export async function ensureTarget(client, feeds, limit, by, field = 'limit') {
  for (let i = 0; i < 2; i++) {
    const found = await findTarget(client, feeds.name);
    if (found !== undefined) {
      if (limit !== undefined && limit !== found.run_limit) throw new FeedsRefusal(409, 'limit_differs', TARGET_TEXTS.limitDiffers(found.name, found.run_limit));
      return { target: found, made: false };
    }
    if (limit === undefined) throw new FeedsRefusal(400, 'limit_needed', TARGET_TEXTS.limitNeeded(feeds.name, field));
    const inserted = await client.query(
      `INSERT INTO queue_targets (name, kind, pool, run_limit, set_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
      [feeds.name, feeds.kind, feeds.pool, limit, setByOf(by)],
    );
    if (inserted.rows.length === 1) return { target: inserted.rows[0], made: true };
  }
  throw new Error('a target that was made is gone');
}

/**
 * The audit event of a first limit: queue.feeds.limit with the limit as `to` and no `from`, written by the caller as
 * the last change of the transaction that made the target (audit.mjs: the sequence's lock taken last).
 * @param {{ query: Function }} client
 * @param {{ name: string, run_limit: number }} target the row ensureTarget made
 * @param {{ fields: object }} by who set it
 */
export async function recordFirstLimit(client, target, by) {
  await recordEvent(client, 'queue.feeds.limit', { ...by.fields, feeds: target.name, to: target.run_limit });
}

/**
 * The audit event of a queue made: queue.create with the queue's name as stored and what it feeds, written by the caller
 * at the end of the transaction that made the queue, after the event of a first limit when there is one. Every way a
 * queue is made writes it: the admin API, the console (makeQueue) and queue-key (queue-key.mjs).
 * @param {{ query: Function }} client
 * @param {string} queue the name as the INSERT returned it
 * @param {string} feeds the target's name
 * @param {{ fields: object }} by who made it
 */
export async function recordQueueMade(client, queue, feeds, by) {
  await recordEvent(client, 'queue.create', { ...by.fields, queue, feeds });
}

/**
 * Makes a work queue that feeds `feeds`, in one transaction on db: the target (made with `limit` when nothing feeds it
 * yet), then the queue, then the events, the last statements: when the target was made here the event of its first
 * limit (recordFirstLimit), then always queue.create (recordQueueMade). The caller has checked the name and parsed
 * feeds and limit. Resolves to { name, createdAt, feeds, limit, feedsMade }. Throws FeedsRefusal: limit_needed,
 * limit_differs, name_taken (409); nothing is written then.
 * @param {{ connect: Function }} db
 * @param {{ name: string, feeds: { name: string, kind: string, pool: string | null }, limit?: number,
 *   by: { fields: object, createdBy: string }, field?: string }} request
 */
export async function makeQueue(db, { name, feeds, limit, by, field = 'limit' }) {
  return inTransaction(db, async (client) => {
    const { target, made } = await ensureTarget(client, feeds, limit, by, field);
    let rows;
    try {
      ({ rows } = await client.query('INSERT INTO queues (name, target) VALUES ($1, $2) RETURNING name, created_at', [name, target.name]));
    } catch (err) {
      if (err?.code === '23505') throw new FeedsRefusal(409, 'name_taken', QUEUE_NAME_TAKEN);
      throw err;
    }
    if (made) await recordFirstLimit(client, target, by);
    await recordQueueMade(client, rows[0].name, target.name, by);
    return { name: rows[0].name, createdAt: iso(rows[0].created_at), feeds: target.name, limit: target.run_limit, feedsMade: made };
  });
}

/**
 * Sets the limit on runs at once of a target, in one transaction on db: its row locked, changed, and the audit event
 * queue.feeds.limit (from, to) as the last statement. The same limit again changes nothing and writes no event.
 * Resolves to { feeds, limit, from, changed, setAt, setBy }. Throws FeedsRefusal not_found (404) when nothing feeds it.
 * @param {{ connect: Function }} db
 * @param {{ feeds: { name: string }, limit: number, by: { fields: object, createdBy: string } }} request
 */
export async function setTargetLimit(db, { feeds, limit, by }) {
  return inTransaction(db, async (client) => {
    const row = await findTarget(client, feeds.name, { lock: true });
    if (row === undefined) throw new FeedsRefusal(404, 'not_found', TARGET_TEXTS.notFound(feeds.name));
    if (row.run_limit === limit) return { feeds: row.name, limit, from: limit, changed: false, setAt: iso(row.set_at), setBy: row.set_by };
    const { rows: [updated] } = await client.query(
      'UPDATE queue_targets SET run_limit = $2, set_at = now(), set_by = $3 WHERE name = $1 RETURNING run_limit, set_at, set_by',
      [row.name, limit, setByOf(by)],
    );
    await recordEvent(client, 'queue.feeds.limit', { ...by.fields, feeds: row.name, from: row.run_limit, to: limit });
    return { feeds: row.name, limit: updated.run_limit, from: row.run_limit, changed: true, setAt: iso(updated.set_at), setBy: updated.set_by };
  });
}

/**
 * Each target with its limit, its queues, and the items in progress and ready (new) across them: one statement, each
 * queue's two counts on items_queue_status_idx (queue, status, id). The metrics read it too (metrics.mjs).
 */
export const TARGET_COUNTS_SQL = `SELECT t.name, t.run_limit, t.set_at, t.set_by,
       coalesce(array_agg(q.name ORDER BY q.name) FILTER (WHERE q.name IS NOT NULL), '{}') AS queues,
       coalesce(sum(c.in_progress), 0)::bigint AS in_progress, coalesce(sum(c.ready), 0)::bigint AS ready
  FROM queue_targets t
  LEFT JOIN queues q ON q.target = t.name
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE i.status = 'in_progress') AS in_progress, count(*) FILTER (WHERE i.status = 'new') AS ready
      FROM items i WHERE i.queue = q.name AND i.status IN ('new', 'in_progress')
  ) c ON true
 GROUP BY t.name, t.run_limit, t.set_at, t.set_by
 ORDER BY t.name`;

/** What each row of TARGET_COUNTS_SQL says: { feeds, limit, inProgress, ready, queues, setAt, setBy }. */
export const targetOf = (r) => ({
  feeds: r.name, limit: r.run_limit, inProgress: Number(r.in_progress), ready: Number(r.ready), queues: [...r.queues], setAt: iso(r.set_at), setBy: r.set_by,
});

/** Every target, by name: what `feeds list`, GET /v1/admin/feeds and the console show. */
export async function listTargets(db) {
  const { rows } = await db.query(TARGET_COUNTS_SQL);
  return rows.map(targetOf);
}
