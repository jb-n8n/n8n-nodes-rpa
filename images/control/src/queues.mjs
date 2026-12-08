// Work queues (docs/reference/rpa-control-protocol.md, Work queues): the five routes on the service listener, the long
// poll of a claim, the sweeper, and the admin API's review routes. The service listener's reads, the review list and one
// item, are review-route.mjs and item-read-route.mjs.
//
//   POST /v1/queues/<queue>/items     adds 1 to 100 items in one transaction; a reference the queue holds is skipped
//   POST /v1/queues/<queue>/next      claims (or peeks at) items, waiting up to waitMs for one
//   POST /v1/items/<id>/complete      done, business or system (tried again while attempts are left, unless submitted)
//   POST /v1/items/<id>/extend        sets the lock from now again
//   POST /v1/items/<id>/defer         gives the item back until a time, and its attempt with it; counts the deferral;
//                                     to review instead once it was deferred maxDeferrals times, when the defer names it
//   GET  /v1/admin/queues/<queue>/items?status=<status>[&after=<id>]   the admin API: a queue's items by status
//   GET  /v1/admin/items/<id>                                          one item, with its payload and result
//   POST /v1/admin/items/<id>/resolve  { to: new | done | failed }      decides an item in review
//   POST /v1/admin/items/<id>/cancel                                   ends an item that waits (new or deferred)
//
// The console's Queues page (console/pages/queues.mjs) decides an item in review through the same resolve, its event
// naming the person signed in rather than the admin key.
//
// Who may: a client key reaches the queues its list names (names compared without ASCII case), and nothing else. The
// key is looked up before anything else of the request is read (401 unauthorized). An audit key, which only posts
// audit events, and a read-only key, which only reads its pools' machines and capacity, are refused by name right after
// (403 forbidden), whatever their lists hold. A queue the key does not name and a
// queue that does not exist get the same 403 forbidden; on the item routes, an item of a queue the key does not name
// gets 409 lock_lost, as an unknown id does, so nothing tells a caller which items exist.
//
// Cancel. An admin ends an item that waits, new or deferred: it becomes failed with the failure kind cancelled, and is
// never handed out. Cancel and claim both lock the item's row: a claim takes new items FOR UPDATE SKIP LOCKED, a cancel
// locks the row FOR UPDATE and decides on the row as it is once locked, so of a cancel and a claim of one item exactly
// one wins. An item a claimer holds (in progress) is never cancelled: 409 invalid_state. A waiting item holds no place
// of its target's limit; once cancelled it no longer counts as ready (demand), and the claims of its target are woken,
// as after a resolve.
//
// Locks. A claim locks each item it hands out for the lock asked, at most the queue's own (visibility_s), with a new
// random token. The token stays with the item after a complete, with the outcome the claimer reported, until the item
// is claimed again or deleted: a repeat of the complete with that token and outcome is answered 200 with the item as it
// is and applied once. A lock that runs out puts the item in review (the sweeper), never back to new: nobody reported
// a result, so a write may have gone out. The claimer's late complete is still taken (its token shows it is the
// claimer, and nobody else was handed the item); its extend and defer are lock_lost.
//
// The limit. A claim counts the items its client key and watcher hold in progress, inside its transaction, under a
// transaction-level advisory lock on that pair, so two claims of one watcher at once never hand out more than `limit`
// together. Items are taken with FOR UPDATE SKIP LOCKED: twenty claimers at once never share one.
//
// Runs at once (targets.mjs). A queue of RPA Queue feeds one target, the browser service or a Windows pool, whose limit on
// runs at once is shared by every queue that feeds it. A claim of such a queue then also takes a transaction-level
// advisory lock on the target (after the watcher's, always in that order), counts the items in progress across the
// target's queues (items_queue_status_idx), and hands out at most the limit minus that count, and at most what its
// watcher has room for. Which queue a free place goes to: the queue whose next item (priority, then oldest, as inside a
// queue) has been ready longest (items.ready_at: when it was added, the time it was deferred to, or when it became new
// again). Only queues with a claim waiting that has room take part (a claim whose watcher holds its limit has none),
// each for as many places as its claims have room; a queue keeps its turn for QUEUE_TARGETS.claimGraceMs after its last
// claim with room ended, for the trigger's next poll, unless the claim's caller went away. So a queue with no claim
// waiting never holds a place back. The places are shared out in that order, one at a time, and the claim takes those
// that fall to its queue; the claims of the other queues were woken by what freed the places. Tries of one target's
// claims run one after the other on this replica (no connection waits for the lock in vain), and the database lock keeps
// two replicas from ever handing out more than the limit together. Whatever frees a place or changes the share-out (a
// complete, a defer, a claim given back, a lock that ran out, a resolve, a raised limit, a queue that stops taking part)
// wakes the waiting claims of every queue of the target. A lowered limit cancels nothing: nothing is handed out until
// the count has fallen under it. For a Windows pool
// whose machines RPA Queue follows (pool-read.mjs), what is handed out is held under the smaller of the limit and what
// the pool's machines can take now, read from memory under the target's lock (0 while the pool cannot be followed:
// nothing is handed out and nothing is spent); when that may have risen, the claims of the pool's queues are woken.
//
// The long poll runs on the replica that leads (the other answers 503 not_leader before any of this runs) and holds no
// database connection while it waits: a waiting claim is a promise in memory, woken when an item of its queue may have
// become ready or one of its items left in_progress (an add, a complete, a defer, the sweeper, an admin's resolve), and
// tried again; it answers [] when waitMs runs out. A client key holds at most QUEUE_NEXT.maxWaitingClaims claims
// waiting at once (429 rate_limited); a peek answers at once and is not one of them. A waiting claim holds its
// connection, so a claim that found nothing does not start to wait while the service listener keeps its last
// connections for short requests (the option crowded, http.mjs): it is answered 429 rate_limited with Retry-After at
// once instead; a claim that finds items is answered with them as always. A replica that stops leading answers every
// waiting claim 503 not_leader; a stop answers them [] at once.
//
// The client key holds for the whole request, not only when it is looked up. Every transaction of a queue route (an
// add, each try of a claim, a complete, an extend, a defer) starts by reading the key's row FOR KEY SHARE, with the
// value the request authenticated with still valid (KEY_HOLDS_SQL): not revoked, the value not revoked and not past its
// expiry on the database's clock. A revoke takes the row FOR UPDATE, so the two are ordered: a claim that commits
// before the revocation commits took its items before it; any try after it finds the key gone and is answered 401
// unauthorized, the same answer as a request with no valid key, having claimed nothing. A peek checks the same before
// it reads. A waiting claim also ends at once, 401, when its key or its value is revoked on this replica, the one that
// leads (endKey, which the admin API and the console call after the revocation commits), or when its value reaches its
// expiry (this process's clock). Items a try claimed for a key whose revocation arrived while the try ran are given
// back, as for a caller that went away: the answer never left, so nobody holds their tokens.
//
// Adds take turns (ADD_TURNS): at most that many adds are read and worked at once, shared fairly between client keys
// (one key holds at most one of the two), the others wait in the order they came, before their body is read and
// holding no database connection. An add may be 16 MiB, and reading, decoding and
// parsing it takes several times that in memory, so the turns, not the number of callers, bound what adds hold.
//
// Deferrals. Each defer raises the item's deferrals by one. A claim, a complete, an extend and the sweeper keep it; a
// resolve to new (a person's "run it again") sets it back to 0, so the item gets its whole number of deferrals again.
// The claimed item and every view of an item that shows its attempts show it. A defer may name maxDeferrals: when the
// item was deferred that often already, it is not deferred again but goes to review (outcome deferred, reason
// deferred), its attempt given back as a defer gives it, since nothing ran. The caller names the number; RPA Queue
// sets no limit of its own, and a defer without it defers as before.
//
// What is recorded. Audit events (written in the transaction of the change, as its last statement): queue.item.failed,
// queue.item.review (reason submitted, deferred or lock_expired), queue.item.resolve (also for a cancel: from new or
// deferred, reason cancel), queue.feeds.limit (a limit on runs
// at once changed; the first is written where the queue is made, targets.mjs), and queue.peek (written on its own; also by
// a read of one item with its payload, item-read-route.mjs). Events
// and log lines name the queue, the item's id and reference, its status and attempt: never a payload, a result or an
// error text, which are kept only in the item's own fields.
import { timingSafeEqual } from 'node:crypto';
import { ControlProtocolError } from '../protocol/errors.mjs';
import { CONTROL_ERRORS, CONTROL_LIMITS, FINAL_STATUSES, QUEUE_ITEM_STATUSES, QUEUE_LIMITS, QUEUE_NEXT, QUEUE_TARGETS } from '../protocol/limits.mjs';
import {
  parseClientKey, parseItemPath, parseQueueAdd, parseQueueClaim, parseQueueComplete, parseQueueDefer, parseQueueExtend, parseQueuePath,
  requestHeaders,
} from '../protocol/messages.mjs';
import { isAddressLimited } from './address-limit.mjs';
import { recordEvent } from './audit.mjs';
import { readBody, utf8 } from './enroll.mjs';
import { foldName, foldSql } from './names.mjs';
import { IMAGE_ROLE } from './role.mjs';
import { FeedsRefusal, listTargets, parseFeeds, parseLimit, setTargetLimit, TARGET_TEXTS } from './targets.mjs';

/**
 * The sweeper: how often a round runs on the replica that leads, and how much each of its three jobs (locks that ran
 * out, deferred items whose time came, finished items past retention) takes in a round: one batch after another, each
 * its own statement and transaction, while a batch comes back full, for at most batchesPerRound batches and msPerJob.
 */
export const SWEEP = Object.freeze({ intervalMs: 5_000, batch: 500, batchesPerRound: 20, msPerJob: 2_000 });
/** The admin API's list: items per page at most. */
export const ADMIN_PAGE = 100;
/**
 * Adds read and worked at once; the next waits for a turn before its body is read. An add's body is at most
 * QUEUE_LIMITS.maxAddBytes (16 MiB), and at its largest one add holds about 110 MiB at its peak: the body as it
 * arrives (16 MiB) and joined into one buffer (16 MiB), the text (16 MiB, 32 MiB when a character needs two bytes in
 * memory), and the parsed JSON (up to about 48 MiB for ordinary payloads). The leader with every connection its
 * service listener allows by default (8,192) holds about 650 MiB, so two turns come to about 650 + 2 x 110 = 870 MiB,
 * under the container's 1 GiB, where three (980 MiB) would leave no room. A small add takes the same turns: it waits only while two adds are in progress, or
 * while its own client key has one in progress (fairness between client keys: one key holds one of the two turns).
 */
export const ADD_TURNS = 2;

/**
 * Whether the client key $1 still holds with its value $2: not revoked, and that value one of the key's, not past its
 * expiry. FOR KEY SHARE: a revoke or a value's revoke (client-keys.mjs, FOR UPDATE on the same row) waits for the
 * transaction that read it, and a transaction that reads it after the revoke committed finds no row.
 */
export const KEY_HOLDS_SQL = `SELECT 1 AS holds FROM client_keys
  WHERE id = $1::uuid AND revoked_at IS NULL
    AND ((value_id = $2::uuid AND (expires_at IS NULL OR expires_at > now()))
      OR (next_value_id = $2::uuid AND (next_expires_at IS NULL OR next_expires_at > now())))
  FOR KEY SHARE`;

/** A target's items in progress, across its queues ($1, their names): on items_queue_status_idx, one range per queue. */
export const TARGET_IN_PROGRESS_SQL = "SELECT count(*)::int AS n FROM items WHERE queue = ANY($1::text[]) AND status = 'in_progress'";
/**
 * The next items of the queues taking part ($1), at most $2 of each, in the order a claim takes them (items_claim_idx):
 * what the share-out of a target's free places reads.
 */
export const TARGET_NEXT_SQL = `SELECT p.queue, h.id, h.priority, h.ready_at
  FROM unnest($1::text[]) AS p(queue)
 CROSS JOIN LATERAL (SELECT i.id, i.priority, i.ready_at FROM items i WHERE i.queue = p.queue AND i.status = 'new' ORDER BY i.priority DESC, i.id LIMIT $2) h`;

/**
 * How many of `free` places fall to `queue` when they are shared out one at a time between the queues taking part:
 * each place goes to the queue whose next item has been ready longest (an older id first when two are equal), a queue
 * taking at most its room. Stops once `queue` has `want`. rooms: queue (as stored) → room; next: the rows of
 * TARGET_NEXT_SQL (queue, id, priority, ready_at).
 * @returns {number}
 */
export function placesFor(queue, want, free, rooms, next) {
  const lists = new Map();
  for (const r of next) {
    if (!rooms.has(r.queue)) continue;
    if (!lists.has(r.queue)) lists.set(r.queue, []);
    lists.get(r.queue).push(r);
  }
  for (const list of lists.values()) list.sort((a, b) => b.priority - a.priority || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const taken = new Map();
  let given = 0;
  let mine = 0;
  while (given < free && mine < want) {
    let best;
    for (const [q, list] of lists) {
      const at = taken.get(q) ?? 0;
      if (at >= list.length || at >= rooms.get(q)) continue;
      const head = list[at];
      const t = new Date(head.ready_at).getTime();
      if (best === undefined || t < best.t || (t === best.t && BigInt(head.id) < BigInt(best.id))) best = { q, t, id: head.id };
    }
    if (best === undefined) break;
    taken.set(best.q, (taken.get(best.q) ?? 0) + 1);
    given++;
    if (best.q === queue) mine++;
  }
  return mine;
}

/** The queue routes' messages for a role (role.mjs): those that name the service name the role's. */
export function queueMessages(role) {
  return Object.freeze({
    unauthorized: 'The client key is not valid.',
    forbidden: 'The client key does not reach this queue, or there is no such queue.',
    audit_key: 'This client key is an audit key: it only posts audit events.',
    read_only_key: 'This client key is read-only: it only reads the machines and capacity of its pools.',
    lock_lost: 'The lock token is not this item\'s, there is no such item, or its lock ran out.',
    rate_limited: `This client key has ${QUEUE_NEXT.maxWaitingClaims} claims waiting already.`,
    crowded: `No item is ready, and ${role.product} keeps its last connections for short requests, so this claim does not wait; try again.`,
    too_large: 'The request body is larger than this route accepts.',
    internal_error: `${role.product} could not answer this request.`,
    defer_window: `until must be ${QUEUE_LIMITS.minDeferSeconds} seconds to ${QUEUE_LIMITS.maxDeferSeconds / 86_400} days ahead of ${role.product}'s clock.`,
    add_window: `deferUntil must be at most ${QUEUE_LIMITS.maxDeferSeconds / 86_400} days ahead of ${role.product}'s clock.`,
  });
}
/** The image's (createQueues uses those of the role it is given). */
export const QUEUE_MESSAGES = queueMessages(IMAGE_ROLE);

/**
 * Why an item is in review, from its row (status review): `submitted` when its claimer reported a system failure after
 * a write may have gone out (outcome system); `deferred` when its claimer's defer found it deferred maxDeferrals times
 * already (outcome deferred: nothing ran on its last try); else `lock_expired` (its lock ran out with no result;
 * outcome NULL). These are the only three ways into review: an item whose attempts run out is failed, never in review.
 * An item whose lock ran out and whose claimer then reported a system failure after a write is `submitted`: what the
 * claimer said is the newer word (its audit trail keeps the one queue.item.review of the stay, lock_expired).
 * @param {{ outcome: string | null }} row
 * @returns {'submitted' | 'deferred' | 'lock_expired'}
 */
export const reviewReason = (row) => (row.outcome === 'system' ? 'submitted' : row.outcome === 'deferred' ? 'deferred' : 'lock_expired');

const RETRY_AFTER = Object.freeze({ 'Retry-After': '1' });
/** A database item id: a positive bigint written without a leading zero. Any other id of the format is no item. */
const ITEM_ID = /^[1-9][0-9]{0,18}$/;
const MAX_BIGINT = 9223372036854775807n;
/** Whether a path's id can be an item's: digits with no leading zero, within a bigint. */
export const isItemId = (id) => typeof id === 'string' && ITEM_ID.test(id) && BigInt(id) <= MAX_BIGINT;
/** What an item in review is resolved to. */
export const RESOLVE_TO = Object.freeze(['new', 'done', 'failed']);
/** What a cancel takes: an item that waits. */
export const CANCEL_FROM = Object.freeze(['new', 'deferred']);
/** The key.use action of a POST under /v1/admin/items/: items.cancel for a cancel, items.resolve for anything else. */
export const adminItemAction = (path) => (/\/cancel$/.test(path) ? 'items.cancel' : 'items.resolve');
/** The admin API's resolve, as its event names it: the admin key, reason admin. */
const ADMIN_RESOLVE = Object.freeze({ fields: Object.freeze({ actor: 'admin-key' }), reason: 'admin' });
/** The admin API's cancel, as its event names it: the admin key, reason cancel. */
const ADMIN_CANCEL = Object.freeze({ fields: Object.freeze({ actor: 'admin-key' }), reason: 'cancel' });
/** The admin API's change of a limit, as its event and the row name it: the admin key. */
const ADMIN_LIMIT = Object.freeze({ fields: Object.freeze({ actor: 'admin-key' }), createdBy: 'admin-key' });

/** Whether two lock tokens are the same, in constant time for tokens of the same length. */
function sameToken(stored, given) {
  if (typeof stored !== 'string' || typeof given !== 'string') return false;
  const a = Buffer.from(stored, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const iso = (d) => (d === null || d === undefined ? undefined : d.toISOString());

/** What complete, extend and defer answer: the item as it now is, and whether it is final (FINAL_STATUSES). */
function itemAnswer(row, lockSeconds) {
  const answer = { id: String(row.id), status: row.status, final: FINAL_STATUSES.includes(row.status), attempt: row.attempts, deferrals: row.deferrals };
  if (row.failure_kind !== null && row.failure_kind !== undefined) answer.failureKind = row.failure_kind;
  if (row.status === 'in_progress') Object.assign(answer, { lockedUntil: iso(row.locked_until), lockSeconds });
  if (row.status === 'deferred') answer.deferUntil = iso(row.defer_until);
  return answer;
}

/** Runs fn(client) in one transaction on `db` (the leader's checked writes); the client is dropped when it broke. */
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

/** A refusal of the request's body, in the protocol's words. */
class Refused extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The protocol's refusal of a body that does not parse: its code's status, naming the first wrong field. */
function refusedBody(err) {
  const where = err.field === '$'
    ? (err.code === 'too_large' ? 'the body is too large' : 'the body is not a JSON object')
    : `the field ${err.field} is ${err.code === 'too_large' ? 'too large' : 'missing or not valid'}`;
  return new Refused(CONTROL_ERRORS[err.code].http, err.code, `The request is not valid: ${where}.`);
}

/**
 * Turns of a fixed count, shared fairly between client keys: one key holds at most half of them (rounded up), and
 * never all of them when there is more than one. Turns are
 * given in the order asked, to the first in line whose key may hold one more: a key's adds keep their order among
 * themselves, and one that waits for its own key's turn takes no place another key could use. take(key, req, res)
 * resolves to the turn's release once one is given, or to undefined when the request's connection closed first: it
 * then holds no place. A turn that comes free while its next taker's connection has closed goes to the one after.
 */
export function createTurns(count) {
  const perKey = count > 1 ? Math.min(Math.ceil(count / 2), count - 1) : 1;
  let free = count;
  /** Turns held per key. */
  const heldBy = new Map();
  /** Those waiting, oldest first: { key, hand }, hand() gives it a turn (or nothing when its connection closed). */
  const waiting = [];
  const held = (key) => heldBy.get(key) ?? 0;
  const room = (key) => free > 0 && held(key) < perKey;
  const gone = (req) => req.destroyed || req.socket?.destroyed === true;
  /** A turn for key, and its release (callable once: a second call would give back a turn twice). */
  function grant(key) {
    free--;
    heldBy.set(key, held(key) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      free++;
      if (held(key) === 1) heldBy.delete(key);
      else heldBy.set(key, held(key) - 1);
      pass();
    };
  }
  /** Gives free turns to the first in line whose key has room; the others keep their places. */
  function pass() {
    for (let i = 0; i < waiting.length && free > 0;) {
      if (!room(waiting[i].key)) {
        i++;
        continue;
      }
      waiting.splice(i, 1)[0].hand();
    }
  }
  return {
    /** Turns in use. */
    get busy() {
      return count - free;
    },
    /** Requests waiting for a turn. */
    get waiting() {
      return waiting.length;
    },
    /** Turns one key may hold at once. */
    perKey,
    take(key, req, res) {
      if (gone(req)) return Promise.resolve(undefined);
      // No one in line has room (pass() gave every turn it could), so a taker with room is not ahead of anyone.
      if (room(key)) return Promise.resolve(grant(key));
      return new Promise((resolve) => {
        const entry = {
          key,
          hand: () => {
            res.off('close', left);
            resolve(gone(req) ? undefined : grant(key));
          },
        };
        const left = () => {
          const at = waiting.indexOf(entry);
          if (at !== -1) waiting.splice(at, 1);
          resolve(undefined);
        };
        waiting.push(entry);
        res.once('close', left);
      });
    },
  };
}

/** Reads and parses a body of at most maxBytes, or throws Refused. */
async function parsedBody(req, maxBytes, parse) {
  const bytes = await readBody(req, maxBytes);
  if (bytes === undefined) throw new Refused(413, 'too_large', QUEUE_MESSAGES.too_large);
  const text = utf8(bytes);
  try {
    if (text === undefined) throw new ControlProtocolError('invalid_message', '$');
    return parse(text);
  } catch (err) {
    if (err instanceof ControlProtocolError) throw refusedBody(err);
    throw err;
  }
}

/** A size check of the database (a JSON value's stored text is longer than its compact form): 413 at the field. */
function sizeRefusal(err, field) {
  if (err?.code === '23514' && /_size$/.test(err.constraint ?? '')) return new Refused(413, 'too_large', `The request is not valid: the field ${field} is too large as stored.`);
  return undefined;
}

/**
 * The work queues.
 * @param {{ pool: { query: Function }, writes: { query: Function, connect: Function }, log: any,
 *   lookupClientKey: (key: string, address?: string) => Promise<{ id: string, queues: string[], valueId?: string, expiresAt?: string | null } | undefined>,
 *   audit: { emit: (event: string, fields: object) => void }, leading?: () => boolean, actor?: () => string,
 *   now?: () => number, sweepMs?: number, sweepLimits?: typeof SWEEP, clock?: () => number,
 *   crowded?: () => Promise<boolean>, role?: typeof IMAGE_ROLE, claimGraceMs?: number,
 *   follow?: ReturnType<typeof import('./pool-read.mjs').createPoolRead> }} options role: the service's
 *   (config.role), whose name the messages give (the image's unless given); claimGraceMs: how long a queue keeps its turn
 *   after its last claim with room ended (QUEUE_TARGETS.claimGraceMs; tests make it short); pool: reads;
 *   writes: the leader's checked writes (leader.mjs fenced); actor: who the sweeper's events name (the replica); now:
 *   the wall clock the defer window is checked against; sweepMs: how often the sweeper runs (0: only when sweep() is
 *   called); sweepLimits: a round's batch, batches and time per job (tests make them small); clock: the monotonic
 *   clock a job's time is measured on; crowded: whether the service listener keeps its last connections for short
 *   requests now (http.mjs createListener's crowded; never, when absent); follow: RPA Queue's read of the machines of
 *   the Windows pools its queues feed (pool-read.mjs; without it every target has its limit alone)
 */
export function createQueues({
  pool, writes, log, lookupClientKey, audit, leading = () => true, actor = () => 'replica:unknown', now = Date.now, sweepMs = SWEEP.intervalMs,
  sweepLimits = SWEEP, clock = () => performance.now(), crowded = async () => false, role = IMAGE_ROLE,
  claimGraceMs = QUEUE_TARGETS.claimGraceMs, follow,
}) {
  const texts = queueMessages(role);
  /** Waiting claims: { queue (folded name), target (its name as stored), wake(reason) }. */
  const waiters = new Set();
  /** Waiting claims per client key id. */
  const waitingByKey = new Map();
  /** The adds' turns (ADD_TURNS). */
  const addTurns = createTurns(ADD_TURNS);
  let closed = false;

  /**
   * Wakes the claims waiting on a queue (its stored or folded name), and with a target the claims of every queue that
   * feeds it: an item may be ready, or a place free.
   */
  function notify(queue, target) {
    const folded = foldName(queue);
    for (const w of [...waiters]) if (w.queue === folded || (target != null && w.target === target)) w.wake('ready');
  }

  /** Wakes the claims waiting on every queue of a target, but `except`. */
  function wakeTarget(target, except) {
    for (const w of [...waiters]) if (w !== except && w.target === target) w.wake('ready');
  }

  // ---- the share-out of a target's places (see the top): who takes part, on this replica, the one that leads

  /**
   * Per target: its seats (a claim waiting on one of its queues: { queue, key, room, waiter }, room what its watcher had
   * room for at its last try) and its graces (a queue's turn kept after a claim with room ended: key → { queue, room,
   * timer }). key: the queue, the client key and the watcher.
   */
  const shares = new Map();
  const shareOf = (target) => {
    let s = shares.get(target);
    if (s === undefined) shares.set(target, (s = { seats: new Set(), graces: new Map() }));
    return s;
  };
  const tidy = (target) => {
    const s = shares.get(target);
    if (s !== undefined && s.seats.size === 0 && s.graces.size === 0) shares.delete(target);
  };

  /** The room of each queue taking part in a target's share-out now: queue (as stored) → room, none of them 0. */
  function roomsOf(target) {
    const rooms = new Map();
    const s = shares.get(target);
    if (s === undefined) return rooms;
    for (const seat of s.seats) if (seat.room > 0) rooms.set(seat.queue, (rooms.get(seat.queue) ?? 0) + seat.room);
    for (const g of s.graces.values()) rooms.set(g.queue, (rooms.get(g.queue) ?? 0) + g.room);
    return rooms;
  }

  /** A claim starts on a queue of a target: its seat, with the room of a grace it ends (its watcher's last poll). */
  function sit(target, queue, key, waiter) {
    const s = shareOf(target);
    const grace = s.graces.get(key);
    if (grace !== undefined) {
      clearTimeout(grace.timer);
      s.graces.delete(key);
    }
    const seat = { queue, key, room: grace?.room ?? 0, waiter };
    s.seats.add(seat);
    return seat;
  }

  /** A seat's room from its try; the target's other claims are woken when it drops to none (places they may take). */
  function seatRoom(target, seat, room) {
    const before = seat.room;
    seat.room = Math.max(0, room);
    if (before > 0 && seat.room === 0) wakeTarget(target, seat.waiter);
  }

  /**
   * A claim ends: its seat goes. With room left (keep) and its caller still there, its queue keeps a turn for
   * claimGraceMs. Room it gives up without taking items (taken: those its last try took) wakes the target's other claims.
   */
  function stand(target, seat, keep, taken) {
    const s = shares.get(target);
    if (s === undefined) return;
    s.seats.delete(seat);
    const old = s.graces.get(seat.key);
    if (old !== undefined) clearTimeout(old.timer);
    s.graces.delete(seat.key);
    // Another claim of the same watcher on the queue still waits: it holds the queue's turn itself.
    const seated = [...s.seats].some((other) => other.key === seat.key);
    if (keep > 0 && !closed && !seated) {
      const timer = setTimeout(() => {
        if (s.graces.get(seat.key)?.timer !== timer) return;
        s.graces.delete(seat.key);
        tidy(target);
        wakeTarget(target);
      }, claimGraceMs);
      timer.unref?.();
      s.graces.set(seat.key, { queue: seat.queue, room: keep, timer });
    } else {
      tidy(target);
    }
    if (keep + taken < seat.room) wakeTarget(target, seat.waiter);
  }

  /** Every turn kept is dropped (a stop, or this replica stops leading). */
  function dropGraces() {
    for (const s of shares.values()) for (const g of s.graces.values()) clearTimeout(g.timer);
    shares.clear();
  }

  /** Tries of one target's claims, one after the other on this replica: target → the end of the last try in line. */
  const targetTries = new Map();
  async function oneAtATime(target, fn) {
    const before = targetTries.get(target) ?? Promise.resolve();
    let done;
    const mine = new Promise((resolve) => {
      done = resolve;
    });
    const last = before.then(() => mine);
    targetTries.set(target, last);
    await before;
    try {
      return await fn();
    } finally {
      done();
      if (targetTries.get(target) === last) targetTries.delete(target);
    }
  }

  /**
   * How many runs a target takes at once now, given the items in progress across its queues: its limit, and for a
   * Windows pool whose machines RPA Queue follows (pool-read.mjs) the smaller of that and what the pool's machines can
   * take now (0 while the pool cannot be followed). Read from memory, under the claim's lock: no network call.
   */
  const placesOf = (target, inProgress) => (follow === undefined ? target.run_limit : Math.min(target.run_limit, follow.places(target.name, inProgress)));
  // What a pool's machines can take may have risen: the claims waiting on its queues look again.
  follow?.onRise((target) => wakeTarget(target));

  /** What `feeds list`, the admin API and the console show: each thing fed with what it may run now (pool-read.mjs view). */
  const feedsNow = (list) => (follow === undefined ? list : list.map((f) => ({ ...f, ...follow.view(f.feeds, f.limit, f.inProgress) })));

  /**
   * The client key of a request, or throws Refused 401 (looked up before anything else of the request). The lookup is
   * given the request's address (address-limit.mjs): one over its limit throws AddressLimited, answered 429.
   */
  async function clientOf(req, ctx) {
    let key;
    try {
      key = parseClientKey(requestHeaders(req));
    } catch {
      throw new Refused(401, 'unauthorized', texts.unauthorized);
    }
    let client;
    try {
      client = await lookupClientKey(key, ctx?.address);
    } catch (err) {
      if (isAddressLimited(err)) throw err;
      log.error('could not look up a client key', { error: err });
      throw new Refused(500, 'internal_error', texts.internal_error);
    }
    if (!client) throw new Refused(401, 'unauthorized', texts.unauthorized);
    // Refused by name, not left to an empty queue list (false where the database has no audit keys).
    if (client.audit === true) throw new Refused(403, 'forbidden', texts.audit_key);
    if (client.readOnly === true) throw new Refused(403, 'forbidden', texts.read_only_key);
    return client;
  }

  /**
   * Throws Refused 401 unless the request's client key still holds with the value it authenticated with
   * (KEY_HOLDS_SQL), read on `c`: in a transaction, the first statement, so a revoke is ordered with it.
   */
  async function keyHolds(c, client) {
    const { rows } = await c.query(KEY_HOLDS_SQL, [client.id, client.valueId ?? null]);
    if (rows.length === 0) throw new Refused(401, 'unauthorized', texts.unauthorized);
  }

  /** Whether the value a client key authenticated with has reached its expiry (this process's clock). */
  const expiredAt = (client) => (typeof client.expiresAt === 'string' ? Date.parse(client.expiresAt) : Infinity);

  const reaches = (client, queue) => client.queues.some((q) => foldName(q) === foldName(queue));

  /** The queue a path names, when the key reaches it: { name, max_attempts, visibility_s, target }, or throws 403. */
  async function queueOf(client, name) {
    if (!reaches(client, name)) throw new Refused(403, 'forbidden', texts.forbidden);
    const { rows } = await pool.query(`SELECT name, max_attempts, visibility_s, target FROM queues WHERE ${foldSql('name')} = $1`, [foldName(name)]);
    if (rows.length === 0) throw new Refused(403, 'forbidden', texts.forbidden);
    return rows[0];
  }

  /** A route: its refusals as answers, every other error to the listener (500, or 503 when it stopped leading). */
  const route = (handler) => async (req, res, ctx) => {
    try {
      return await handler(req, res, ctx);
    } catch (err) {
      if (err instanceof Refused) {
        if (res.headersSent || res.destroyed) return undefined;
        const headers = err.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : err.status === 429 ? RETRY_AFTER : undefined;
        return ctx.error(err.status, err.code, err.message, headers);
      }
      throw err;
    }
  };

  // ---- adding

  async function add(client, queue, request) {
    const at = now();
    const items = request.items.map((item, index) => {
      const time = item.deferUntil === undefined ? undefined : Date.parse(item.deferUntil);
      if (time !== undefined && time - at > QUEUE_LIMITS.maxDeferSeconds * 1000) {
        throw new Refused(400, 'invalid_message', `The request is not valid: items.${index}.deferUntil: ${texts.add_window}`);
      }
      const deferred = time !== undefined && time > at;
      return { ...item, index, status: deferred ? 'deferred' : 'new', deferUntil: deferred ? item.deferUntil : null };
    });
    const answer = await inTransaction(writes, async (c) => {
      await keyHolds(c, client);
      const added = [];
      const skipped = [];
      for (const item of items) {
        const values = [queue.name, item.reference ?? null, JSON.stringify(item.payload), item.priority ?? 0, item.status, item.deferUntil];
        let rows;
        try {
          ({ rows } = await c.query(
            `INSERT INTO items (queue, reference, payload, priority, status, defer_until, ready_at)
             VALUES ($1, $2, $3::jsonb, $4, $5, $6::timestamptz, COALESCE($6::timestamptz, now()))
             ON CONFLICT (queue, reference) WHERE reference IS NOT NULL DO NOTHING RETURNING id`,
            values,
          ));
        } catch (err) {
          throw sizeRefusal(err, `items.${item.index}.payload`) ?? err;
        }
        if (rows.length === 1) {
          added.push({ index: item.index, id: String(rows[0].id) });
          continue;
        }
        // The queue holds the reference: an earlier item, or one of this add.
        const held = await c.query('SELECT id FROM items WHERE queue = $1 AND reference = $2', [queue.name, item.reference]);
        if (held.rows.length !== 1) throw new Error('an item reference conflicted, and no item holds it');
        skipped.push({ index: item.index, reference: item.reference, id: String(held.rows[0].id) });
      }
      return { added, skipped };
    });
    if (answer.added.length > 0) notify(queue.name);
    return answer;
  }

  // ---- claiming

  /**
   * One try at a claim: the items handed out (none when nothing is ready, the watcher holds its limit, or no place of
   * the queue's target falls to this queue). seat: the claim's seat in its target's share-out.
   */
  async function claimOnce(client, queue, request, granted, seat) {
    return oneAtATime(queue.target, () => inTransaction(writes, (c) => claimIn(c, client, queue, request, granted, seat)));
  }

  /** The claim's statements, inside its transaction. */
  async function claimIn(c, client, queue, request, granted, seat) {
    // The key first, in this try's transaction: a try after its revocation committed claims nothing.
    await keyHolds(c, client);
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`rpa-control queue watcher\n${client.id}\n${request.watcher}`]);
    const held = await c.query(
      "SELECT count(*)::int AS n FROM items WHERE claimed_by = $1 AND watcher = $2 AND status = 'in_progress'",
      [client.id, request.watcher],
    );
    let room = Math.min(request.max, request.limit - held.rows[0].n);
    seatRoom(queue.target, seat, room);
    if (room <= 0) return [];
    // The target's lock, always after the watcher's: its count and share-out are one at a time on every replica.
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`rpa-queue target\n${queue.target}`]);
    const target = (await c.query(
      'SELECT t.name, t.run_limit, (SELECT array_agg(q.name) FROM queues q WHERE q.target = t.name) AS queues FROM queue_targets t WHERE t.name = $1',
      [queue.target],
    )).rows[0];
    if (target === undefined) return [];
    const busy = (await c.query(TARGET_IN_PROGRESS_SQL, [target.queues ?? []])).rows[0].n;
    const free = placesOf(target, busy) - busy;
    if (free <= 0) return [];
    const rooms = roomsOf(queue.target);
    // This claim's own queue takes part with its room (its seat has it), whatever else holds.
    rooms.set(queue.name, Math.max(rooms.get(queue.name) ?? 0, room));
    for (const q of rooms.keys()) if (!(target.queues ?? []).includes(q)) rooms.delete(q);
    const most = Math.min(free, Math.max(...rooms.values()));
    const next = (await c.query(TARGET_NEXT_SQL, [[...rooms.keys()], most])).rows;
    room = placesFor(queue.name, room, free, rooms, next);
    if (room <= 0) {
      // The free places fall to other queues: their claims may have waited for another reason, so they look again.
      for (const q of rooms.keys()) if (q !== queue.name) notify(q);
      return [];
    }
    const { rows } = await c.query(
      `UPDATE items i SET status = 'in_progress', attempts = i.attempts + 1, lock_token = gen_random_uuid(),
              locked_until = now() + make_interval(secs => $3), claimed_by = $4, watcher = $5, outcome = NULL, updated_at = now()
        WHERE i.id IN (SELECT id FROM items WHERE queue = $1 AND status = 'new' ORDER BY priority DESC, id LIMIT $2 FOR UPDATE SKIP LOCKED)
        RETURNING i.id, i.reference, i.payload, i.priority, i.attempts, i.deferrals, i.lock_token::text AS lock_token, i.locked_until`,
      [queue.name, room, granted, client.id, request.watcher],
    );
    rows.sort((a, b) => b.priority - a.priority || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    return rows.map((r) => ({
      id: String(r.id),
      ...(r.reference !== null ? { reference: r.reference } : {}),
      payload: r.payload,
      attempt: r.attempts,
      deferrals: r.deferrals,
      lockToken: r.lock_token,
      lockedUntil: iso(r.locked_until),
      lockSeconds: granted,
    }));
  }

  /**
   * Gives back the items of a claim whose answer never left: new again, the attempt and the lock undone, ready since
   * when they were before. Their places are free again: the claims of the queue's target are woken.
   */
  async function unclaim(queue, items) {
    await writes.query(
      `UPDATE items SET status = 'new', attempts = attempts - 1, lock_token = NULL, locked_until = NULL, claimed_by = NULL, watcher = NULL, updated_at = now()
        WHERE id = ANY($1::bigint[]) AND lock_token::text = ANY($2::text[]) AND status = 'in_progress'`,
      [items.map((i) => i.id), items.map((i) => i.lockToken)],
    );
    notify(queue.name, queue.target);
  }

  /** A peek: up to max items that are new, the next ones a claim would take, unchanged and without a lock. */
  async function peek(client, queue, request) {
    // A read, not a transaction: the key is checked again just before it, as a claim checks it in each try.
    await keyHolds(pool, client);
    const { rows } = await pool.query(
      "SELECT id, reference, payload, attempts, deferrals FROM items WHERE queue = $1 AND status = 'new' ORDER BY priority DESC, id LIMIT $2",
      [queue.name, request.max],
    );
    const items = rows.map((r) => ({ id: String(r.id), ...(r.reference !== null ? { reference: r.reference } : {}), payload: r.payload, attempt: r.attempts + 1, deferrals: r.deferrals }));
    audit.emit('queue.peek', { actor: `client-key:${client.id}`, queue: queue.name, watcher: request.watcher, items: items.map((i) => i.id) });
    return items;
  }

  /** A claim that waits: tries, and while nothing came and time is left, waits to be woken and tries again. */
  async function claim(req, res, client, queue, request) {
    const count = waitingByKey.get(client.id) ?? 0;
    if (count >= QUEUE_NEXT.maxWaitingClaims) throw new Refused(429, 'rate_limited', texts.rate_limited);
    waitingByKey.set(client.id, count + 1);
    const granted = Math.min(request.lockSeconds, queue.visibility_s);
    const deadline = performance.now() + request.waitMs;
    const expiry = expiredAt(client);
    let signalled = false;
    let waited = false;
    let ended;
    let wakeUp = () => {};
    const waiter = {
      queue: foldName(queue.name),
      target: queue.target,
      keyId: client.id,
      valueId: client.valueId,
      wake(reason) {
        signalled = true;
        if (reason !== 'ready') ended ??= reason;
        wakeUp();
      },
    };
    const gone = () => waiter.wake('gone');
    res.once('close', gone);
    waiters.add(waiter);
    // The queue takes part in its target's share-out while this claim waits with room; keep: the room it still has when
    // it ends as answered (none when its caller went away, or on a stop), for its queue's turn after it.
    const seat = sit(queue.target, queue.name, `${foldName(queue.name)}\n${client.id}\n${request.watcher}`, waiter);
    let keep = 0;
    let taken = 0;
    try {
      for (;;) {
        signalled = false;
        if (ended === 'not_leader') throw Object.assign(new Error('this replica stopped leading'), { code: 'not_leader' });
        if (ended === 'gone') return undefined;
        if (ended === 'closing') return [];
        // The key or its value was revoked, or the value reached its expiry, while this claim waited: refused as a
        // request without a valid key is.
        if (ended === 'unauthorized' || now() >= expiry) throw new Refused(401, 'unauthorized', texts.unauthorized);
        const items = await claimOnce(client, queue, request, granted, seat);
        // The caller went away, or the key was revoked, while the items were claimed: the answer never left, so nobody
        // holds their tokens. They are given back as they were, rather than left to run out into review.
        if (items.length > 0 && (ended === 'gone' || ended === 'unauthorized')) {
          await unclaim(queue, items).catch((err) => log.warn('could not give back the items of a claim that was not answered', { error: err }));
          if (ended === 'gone') return undefined;
          throw new Refused(401, 'unauthorized', texts.unauthorized);
        }
        if (ended === 'unauthorized') throw new Refused(401, 'unauthorized', texts.unauthorized);
        // The replica stopped leading while this try ran: with nothing claimed, the answer is 503 not_leader, as for
        // a claim that waited, and not an empty list. Items that were claimed are answered: their write went through.
        if (items.length === 0 && ended === 'not_leader') throw Object.assign(new Error('this replica stopped leading'), { code: 'not_leader' });
        const left = deadline - performance.now();
        if (items.length > 0 || left <= 0 || ended !== undefined || closed) {
          taken = items.length;
          if (ended === undefined && !closed) keep = seat.room - items.length;
          return items;
        }
        // Before the first wait: a waiting claim holds its connection, and the listener's last ones are kept for short
        // requests. A wake meanwhile is kept in `signalled`.
        if (!waited) {
          waited = true;
          if (await crowded()) throw new Refused(429, 'rate_limited', texts.crowded);
        }
        if (!signalled) {
          await new Promise((resolve) => {
            // Woken at the value's expiry too, if it comes first (expiry is Infinity for a value without one).
            const timer = setTimeout(resolve, Math.max(0, Math.min(left, expiry - now())));
            wakeUp = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wakeUp = () => {};
        }
      }
    } finally {
      waiters.delete(waiter);
      res.removeListener('close', gone);
      stand(queue.target, seat, Math.max(0, keep), taken);
      const n = (waitingByKey.get(client.id) ?? 1) - 1;
      if (n > 0) waitingByKey.set(client.id, n);
      else waitingByKey.delete(client.id);
    }
  }

  // ---- complete, extend, defer

  /** The item a path names, locked FOR UPDATE, with its queue's settings; undefined when there is none the key reaches. */
  async function lockedItem(c, client, id) {
    if (!isItemId(id)) return undefined;
    const { rows } = await c.query(
      `SELECT i.id, i.queue, i.reference, i.status, i.attempts, i.deferrals, i.lock_token::text AS lock_token, i.locked_until, i.locked_until <= now() AS expired,
              i.outcome, i.failure_kind, i.defer_until, q.max_attempts, q.visibility_s, q.target
         FROM items i JOIN queues q ON q.name = i.queue WHERE i.id = $1 FOR UPDATE OF i`,
      [id],
    );
    const row = rows[0];
    if (row === undefined || !reaches(client, row.queue)) return undefined;
    return row;
  }

  const lockLost = () => new Refused(409, 'lock_lost', texts.lock_lost);
  /** Whether the claimer still holds the item: in progress under this token, its lock not run out. */
  const holds = (row, token) => row !== undefined && row.status === 'in_progress' && !row.expired && sameToken(row.lock_token, token);

  async function complete(client, id, request) {
    let freed;
    const answer = await inTransaction(writes, async (c) => {
      await keyHolds(c, client);
      const row = await lockedItem(c, client, id);
      if (row === undefined || !sameToken(row.lock_token, request.lockToken)) throw lockLost();
      // A repeat of a complete that was applied: the same outcome is answered with the item as it is, applied once.
      if (row.outcome !== null) {
        if (row.outcome !== request.outcome) throw lockLost();
        return itemAnswer(row);
      }
      // In progress (its lock may have run out before the sweeper saw it), or in review because its lock ran out.
      if (row.status !== 'in_progress' && row.status !== 'review') throw lockLost();
      const lockRanOut = row.status === 'review' || row.expired;
      let status;
      let failureKind = null;
      if (request.outcome === 'done') status = 'done';
      else if (request.outcome === 'business') [status, failureKind] = ['failed', 'business'];
      else if (request.submitted === true) [status, failureKind] = ['review', 'system'];
      else if (row.attempts < row.max_attempts) status = 'new';
      else [status, failureKind] = ['failed', 'system'];
      let updated;
      try {
        ({ rows: [updated] } = await c.query(
          `UPDATE items SET status = $2, failure_kind = $3, outcome = $4, result = $5::jsonb, error = $6, locked_until = NULL, defer_until = NULL,
                  ready_at = CASE WHEN $2::text = 'new' THEN now() ELSE ready_at END, updated_at = now()
            WHERE id = $1 RETURNING id, queue, reference, status, attempts, deferrals, failure_kind, locked_until, defer_until`,
          [row.id, status, failureKind, request.outcome, request.result === undefined ? null : JSON.stringify(request.result), request.error ?? null],
        ));
      } catch (err) {
        throw sizeRefusal(err, 'result') ?? err;
      }
      const fields = {
        actor: `client-key:${client.id}`, queue: row.queue, item: { id: String(row.id), reference: row.reference ?? undefined }, status, attempt: row.attempts,
      };
      if (status === 'failed') await recordEvent(c, 'queue.item.failed', { ...fields, failureKind });
      if (row.status === 'review') {
        // The item was in review because its lock ran out: the claimer's late complete ends that review. A system failure
        // after a write keeps it in review, the same stay: its queue.item.review (lock_expired) stands, none is added.
        if (status !== 'review') {
          await recordEvent(c, 'queue.item.resolve', { ...fields, from: 'review', to: status, reason: 'late_complete', status: undefined });
        }
      } else if (status === 'review') {
        await recordEvent(c, 'queue.item.review', { ...fields, reason: 'submitted', failureKind, alert: true });
      }
      freed = row;
      log.info('queue item completed', { queue: row.queue, item: String(row.id), outcome: request.outcome, status, attempt: row.attempts, lockRanOut });
      return itemAnswer(updated);
    });
    if (freed !== undefined) notify(freed.queue, freed.target);
    return answer;
  }

  async function extend(client, id, request) {
    return inTransaction(writes, async (c) => {
      await keyHolds(c, client);
      const row = await lockedItem(c, client, id);
      if (!holds(row, request.lockToken)) throw lockLost();
      const granted = Math.min(request.lockSeconds, row.visibility_s);
      const { rows: [updated] } = await c.query(
        `UPDATE items SET locked_until = now() + make_interval(secs => $2), updated_at = now() WHERE id = $1
          RETURNING id, status, attempts, deferrals, failure_kind, locked_until, defer_until`,
        [row.id, granted],
      );
      return itemAnswer(updated, granted);
    });
  }

  async function defer(client, id, request) {
    const ahead = Date.parse(request.until) - now();
    if (ahead < QUEUE_LIMITS.minDeferSeconds * 1000 || ahead > QUEUE_LIMITS.maxDeferSeconds * 1000) {
      throw new Refused(400, 'invalid_message', `The request is not valid: until: ${texts.defer_window}`);
    }
    let freed;
    const answer = await inTransaction(writes, async (c) => {
      await keyHolds(c, client);
      const row = await lockedItem(c, client, id);
      if (!holds(row, request.lockToken)) throw lockLost();
      freed = row;
      if (request.maxDeferrals !== undefined && row.deferrals >= request.maxDeferrals) {
        // Deferred as often as its claimer allows: to review instead, with the attempt given back (nothing ran) and the
        // count as it is. The outcome deferred is the reason the review list and the console read; it also refuses a
        // complete with this token (lock_lost), as for any item whose outcome is recorded.
        const { rows: [updated] } = await c.query(
          `UPDATE items SET status = 'review', attempts = attempts - 1, locked_until = NULL, defer_until = NULL, outcome = 'deferred', updated_at = now()
            WHERE id = $1 RETURNING id, status, attempts, deferrals, failure_kind, locked_until, defer_until`,
          [row.id],
        );
        await recordEvent(c, 'queue.item.review', {
          actor: `client-key:${client.id}`, queue: row.queue, item: { id: String(row.id), reference: row.reference ?? undefined }, status: 'review',
          attempt: row.attempts, deferrals: row.deferrals, reason: 'deferred', alert: true,
        });
        log.info('queue item deferred too often, to review', { queue: row.queue, item: String(row.id), attempt: row.attempts, deferrals: row.deferrals });
        return itemAnswer(updated);
      }
      const { rows: [updated] } = await c.query(
        `UPDATE items SET status = 'deferred', defer_until = $2, ready_at = $2, attempts = attempts - 1, deferrals = deferrals + 1, locked_until = NULL,
                outcome = NULL, updated_at = now()
          WHERE id = $1 RETURNING id, status, attempts, deferrals, failure_kind, locked_until, defer_until`,
        [row.id, request.until],
      );
      return itemAnswer(updated);
    });
    notify(freed.queue, freed.target);
    return answer;
  }

  // ---- the routes of the service listener

  const queueRoute = route(async (req, res, ctx) => {
    const client = await clientOf(req, ctx);
    let path;
    try {
      path = parseQueuePath(ctx.path);
    } catch {
      return ctx.error(404, 'not_found', 'There is no such route.');
    }
    const queue = await queueOf(client, path.queue);
    if (path.action === 'items') {
      // The key and the queue are checked first; then the add waits for its turn (shared fairly between client keys,
      // so the key is known before anything else is read) with its body unread (TCP holds the sender back) and no
      // database connection. One that waits past the listener's request time limit is ended by
      // the listener; one whose caller goes away leaves the line.
      const release = await addTurns.take(client.id, req, res);
      if (release === undefined) return undefined;
      try {
        const request = await parsedBody(req, QUEUE_LIMITS.maxAddBytes, parseQueueAdd);
        return ctx.json(200, await add(client, queue, request));
      } finally {
        release();
      }
    }
    const request = await parsedBody(req, CONTROL_LIMITS.maxControlMessageBytes, parseQueueClaim);
    if (request.peek === true) return ctx.json(200, { items: await peek(client, queue, request) });
    const items = await claim(req, res, client, queue, request);
    if (items === undefined) return undefined;
    return ctx.json(200, { items });
  });

  const PARSERS = { complete: parseQueueComplete, extend: parseQueueExtend, defer: parseQueueDefer };
  const ACTIONS = { complete, extend, defer };
  const itemRoute = route(async (req, res, ctx) => {
    const client = await clientOf(req, ctx);
    let path;
    try {
      path = parseItemPath(ctx.path);
    } catch {
      return ctx.error(404, 'not_found', 'There is no such route.');
    }
    const request = await parsedBody(req, CONTROL_LIMITS.maxControlMessageBytes, PARSERS[path.action]);
    return ctx.json(200, await ACTIONS[path.action](client, path.id, request));
  });

  // ---- the sweeper

  // The three jobs of a round. Each takes one batch in one statement and transaction and resolves to the queues of the
  // items it moved with their targets ({ queue, target }, one entry per item; none for a deletion), so a job never holds
  // rows longer than one batch.
  const JOBS = {
    /** Locks that ran out: to review, with an alert event each, in the batch's own transaction. */
    review: () => inTransaction(writes, async (c) => {
      const { rows } = await c.query(
        `UPDATE items SET status = 'review', locked_until = NULL, updated_at = now()
          WHERE id IN (SELECT id FROM items WHERE status = 'in_progress' AND locked_until <= now() ORDER BY locked_until LIMIT $1 FOR UPDATE SKIP LOCKED)
          RETURNING id, queue, reference, attempts, (SELECT q.target FROM queues q WHERE q.name = items.queue) AS target`,
        [sweepLimits.batch],
      );
      for (const r of rows) {
        await recordEvent(c, 'queue.item.review', {
          actor: actor(), queue: r.queue, item: { id: String(r.id), reference: r.reference ?? undefined }, status: 'review', attempt: r.attempts, reason: 'lock_expired', alert: true,
        });
      }
      return rows.map((r) => ({ queue: r.queue, target: r.target }));
    }),
    /** Deferred items whose time came: new again. */
    ready: async () => (await writes.query(
      `UPDATE items SET status = 'new', defer_until = NULL, updated_at = now()
        WHERE id IN (SELECT id FROM items WHERE status = 'deferred' AND defer_until <= now() ORDER BY defer_until LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING queue, (SELECT q.target FROM queues q WHERE q.name = items.queue) AS target`,
      [sweepLimits.batch],
    )).rows.map((r) => ({ queue: r.queue, target: r.target })),
    /** Done and failed items past their queue's retention: deleted (review is kept until a person decides). */
    deleted: async () => {
      const r = await writes.query(
        `DELETE FROM items WHERE id IN (
           SELECT i.id FROM items i JOIN queues q ON q.name = i.queue
            WHERE i.status IN ('done', 'failed') AND i.updated_at < now() - make_interval(days => q.retention_days)
            LIMIT $1 FOR UPDATE OF i SKIP LOCKED)`,
        [sweepLimits.batch],
      );
      return Array.from({ length: r.rowCount ?? 0 });
    },
  };

  /**
   * One job's turn in a round: a batch, and another while the last came back full, at most batchesPerRound batches and
   * msPerJob (whichever comes first), and only while this replica leads. Reaching a bound is not an error: the rest
   * waits for the next round. The queues of moved items are woken after each batch. Resolves to the items it took.
   */
  async function sweepJob(name) {
    const started = clock();
    let items = 0;
    for (let batches = 0; batches < sweepLimits.batchesPerRound && leading(); ) {
      const moved = await JOBS[name]();
      batches++;
      items += moved.length;
      const seen = new Map();
      for (const m of moved) if (m?.queue) seen.set(m.queue, m.target);
      for (const [queue, target] of seen) notify(queue, target);
      if (moved.length < sweepLimits.batch || clock() - started >= sweepLimits.msPerJob) break;
    }
    return items;
  }

  /**
   * One round: locks that ran out go to review, deferred items whose time came to new, finished items past retention
   * away. A job that fails is logged and the other two still run; a replica that stops leading stops at its next batch.
   */
  async function sweep() {
    const counts = { review: 0, ready: 0, deleted: 0 };
    for (const name of Object.keys(counts)) {
      if (!leading()) break;
      try {
        counts[name] = await sweepJob(name);
      } catch (err) {
        if (err?.code !== 'not_leader') log.error('the queue sweeper failed', { job: name, error: err });
      }
    }
    if (counts.review > 0) log.warn('queue items went to review: their lock ran out', { count: counts.review });
    return counts;
  }

  let timer;
  let running;
  if (sweepMs > 0) {
    timer = setInterval(() => {
      if (running || closed || !leading()) return;
      running = sweep()
        .catch((err) => log.error('the queue sweeper failed', { error: err }))
        .finally(() => {
          running = undefined;
        });
    }, sweepMs);
    timer.unref?.();
  }

  // ---- resolving an item in review (the admin API's route and the console's page)

  /**
   * Decides an item in review: new (claimed again, as its next attempt), done, or failed (its failure kind kept, else
   * system). In one transaction on `db`, the leader's checked writes: the item, locked FOR UPDATE, and the audit event
   * queue.item.resolve with `by`'s fields and reason, as its last statement. The claims waiting on its queue, and on
   * every queue of its target, are woken. A claimer's late complete out of review is complete's, not this (reason
   * late_complete).
   * @param {{ query: Function, connect: Function }} db
   * @param {string} id the item's id as a path holds it
   * @param {'new' | 'done' | 'failed'} to
   * @param {{ fields: { actor: string }, reason: string }} by who decides, as the event names them: the admin key
   *   (ADMIN_RESOLVE) or a person signed in to the console (their fields, reason console)
   * @returns {Promise<{ item: object } | { error: 404 | 409, code: string, message: string, queue?: string, status?: string }>}
   *   queue and status: the item's, when it is not in review
   */
  async function resolve(db, id, to, by) {
    if (!RESOLVE_TO.includes(to)) throw new TypeError(`an item is resolved to new, done or failed, not ${to}`);
    if (!isItemId(id)) return { error: 404, code: 'not_found', message: 'There is no such item.' };
    const result = await inTransaction(db, async (c) => {
      const { rows } = await c.query(
        'SELECT id, queue, reference, status, attempts, failure_kind, (SELECT q.target FROM queues q WHERE q.name = items.queue) AS target FROM items WHERE id = $1 FOR UPDATE',
        [id],
      );
      const row = rows[0];
      if (row === undefined) return { error: 404, code: 'not_found', message: 'There is no such item.' };
      if (row.status !== 'review') return { error: 409, code: 'invalid_state', message: 'Only an item in review can be resolved.', queue: row.queue, status: row.status };
      const failureKind = to === 'failed' ? row.failure_kind ?? 'system' : null;
      // Run it again (new): the item gets its whole number of deferrals again, or its next defer would send it straight
      // back to review. Done and failed keep the count, as a record of what happened.
      const { rows: [updated] } = await c.query(
        `UPDATE items SET status = $2, failure_kind = $3, locked_until = NULL, defer_until = NULL,
                deferrals = CASE WHEN $2::text = 'new' THEN 0 ELSE deferrals END, ready_at = CASE WHEN $2::text = 'new' THEN now() ELSE ready_at END,
                updated_at = now() WHERE id = $1
          RETURNING id, queue, reference, status, attempts, deferrals, failure_kind, error, created_at, updated_at, locked_until, defer_until`,
        [row.id, to, failureKind],
      );
      await recordEvent(c, 'queue.item.resolve', {
        ...by.fields, queue: row.queue, item: { id: String(row.id), reference: row.reference ?? undefined }, from: 'review', to, attempt: row.attempts,
        reason: by.reason,
      });
      return { item: updated, target: row.target };
    });
    if (result.item !== undefined) notify(result.item.queue, result.target);
    return result;
  }

  // ---- cancelling an item that waits (the admin API's route)

  /**
   * Ends an item that waits (new or deferred): failed, failure kind cancelled, never handed out. In one transaction on
   * `db`, the leader's checked writes: the item, locked FOR UPDATE and decided on as it is once locked, and the audit
   * event queue.item.resolve (from its status, to failed, reason cancel, the admin key) as its last statement.
   *
   * Of a cancel and a claim of one new item, exactly one wins. The claim takes new items FOR UPDATE SKIP LOCKED. When the
   * cancel locks the row first, the claim skips it and the cancel ends it. When the claim locks it first, the cancel
   * waits for the claim's transaction and then reads the row as the claim left it, in progress: 409 invalid_state. A
   * claim that read the row as new before a cancel committed takes its lock only after that commit, finds it failed and
   * skips it. The sweeper's move of a deferred item to new is the same: one of the two goes first, and a cancel of an
   * item just made new still ends it.
   *
   * A waiting item holds no place of its target's limit (only items in progress count) and counted as ready in its
   * target's demand while it was new; once failed it counts as neither. The claims of its target are woken, as after a
   * resolve, since the share-out of the target's places reads each queue's next item.
   * @param {{ query: Function, connect: Function }} db
   * @param {string} id the item's id as a path holds it
   * @returns {Promise<{ item: object } | { error: 404 | 409, code: string, message: string }>}
   */
  async function cancel(db, id) {
    if (!isItemId(id)) return { error: 404, code: 'not_found', message: 'There is no such item.' };
    const result = await inTransaction(db, async (c) => {
      const { rows } = await c.query(
        'SELECT id, queue, reference, status, attempts, (SELECT q.target FROM queues q WHERE q.name = items.queue) AS target FROM items WHERE id = $1 FOR UPDATE',
        [id],
      );
      const row = rows[0];
      if (row === undefined) return { error: 404, code: 'not_found', message: 'There is no such item.' };
      if (!CANCEL_FROM.includes(row.status)) return { error: 409, code: 'invalid_state', message: 'Only an item that waits can be cancelled.' };
      const { rows: [updated] } = await c.query(
        `UPDATE items SET status = 'failed', failure_kind = 'cancelled', locked_until = NULL, defer_until = NULL, updated_at = now() WHERE id = $1
          RETURNING id, queue, reference, status, attempts, deferrals, failure_kind, error, created_at, updated_at, locked_until, defer_until`,
        [row.id],
      );
      await recordEvent(c, 'queue.item.resolve', {
        ...ADMIN_CANCEL.fields, queue: row.queue, item: { id: String(row.id), reference: row.reference ?? undefined }, from: row.status, to: 'failed',
        attempt: row.attempts, reason: ADMIN_CANCEL.reason,
      });
      return { item: updated, target: row.target, from: row.status };
    });
    if (result.item !== undefined) {
      log.info('queue item cancelled', { queue: result.item.queue, item: String(result.item.id), from: result.from, attempt: result.item.attempts });
      notify(result.item.queue, result.target);
    }
    return result;
  }

  // ---- a target's limit (the admin API's route and the console's page)

  /**
   * Sets the limit on runs at once of what queues feed (targets.mjs setTargetLimit: its row, its audit event
   * queue.feeds.limit), on `db`, the leader's checked writes. A raised limit wakes the claims of every queue of the
   * target; a lowered one cancels nothing. Throws FeedsRefusal not_found.
   * @param {{ connect: Function }} db
   * @param {{ name: string }} feeds parsed (targets.mjs parseFeeds)
   * @param {number} limit
   * @param {{ fields: object, createdBy: string }} by the admin key, or a person signed in to the console
   */
  async function setLimit(db, feeds, limit, by) {
    const set = await setTargetLimit(db, { feeds, limit, by });
    if (set.changed) log.info('limit on runs at once changed', { feeds: set.feeds, from: set.from, to: set.limit });
    if (set.changed && set.limit > set.from) wakeTarget(set.feeds);
    return set;
  }

  // ---- the admin API's review routes, and what queues feed

  /**
   * Adds the review routes and the routes of what queues feed to the admin listener, behind the admin key (guarded,
   * withBody: admin.mjs):
   *   GET  /v1/admin/queues/<queue>/items?status=<status>[&after=<id>]  a queue's items of one status, 100 by id: each
   *                                             with its reason when in review (reviewReason), never a payload or result
   *   GET  /v1/admin/items/<id>                 one item, with its payload and result
   *   POST /v1/admin/items/<id>/resolve  { to } decides an item in review (resolve)
   *   POST /v1/admin/items/<id>/cancel          ends an item that waits (cancel); no body is read
   *   GET  /v1/admin/feeds                      each target: its limit, queues, items in progress and ready (targets.mjs),
   *                                             and what it may run now, with a pool's machines online and state (feedsNow)
   *   POST /v1/admin/feeds  { feeds, limit }    sets a target's limit (setLimit)
   * @param {any} admin the admin listener
   * @param {{ guarded: Function, withBody: Function, db: { query: Function, connect: Function } }} api db: the writes the admin API uses
   */
  function adminRoutes(admin, { guarded, withBody, db }) {
    const ITEMS_OF = /^\/v1\/admin\/queues\/([^/]+)\/items$/;
    admin.route('GET', { prefix: '/v1/admin/queues/' }, guarded('queues.items', async (req, res, ctx) => {
      const m = ITEMS_OF.exec(ctx.path);
      if (!m) return ctx.error(404, 'not_found', 'There is no such item.');
      const status = ctx.query.get('status');
      if (!QUEUE_ITEM_STATUSES.includes(status)) return ctx.error(400, 'invalid_message', `status must be one of ${QUEUE_ITEM_STATUSES.join(', ')}.`);
      const after = ctx.query.get('after') ?? '0';
      if (after !== '0' && !isItemId(after)) return ctx.error(400, 'invalid_message', 'after must be an item id.');
      const queue = await pool.query(`SELECT name FROM queues WHERE ${foldSql('name')} = $1`, [foldName(m[1])]);
      if (queue.rows.length === 0) return ctx.error(404, 'not_found', 'There is no such queue.');
      const { rows } = await pool.query(
        `SELECT id, reference, status, attempts, deferrals, failure_kind, error, created_at, updated_at, locked_until, defer_until, outcome FROM items
          WHERE queue = $1 AND status = $2 AND id > $3 ORDER BY id LIMIT $4`,
        [queue.rows[0].name, status, after, ADMIN_PAGE + 1],
      );
      const page = rows.slice(0, ADMIN_PAGE).map((r) => listed(r));
      return ctx.json(200, { queue: queue.rows[0].name, status, items: page, ...(rows.length > ADMIN_PAGE ? { next: page[page.length - 1].id } : {}) });
    }));
    const ITEM = /^\/v1\/admin\/items\/([^/]+)$/;
    admin.route('GET', { prefix: '/v1/admin/items/' }, guarded('items.read', async (req, res, ctx) => {
      const m = ITEM.exec(ctx.path);
      if (!m || !isItemId(m[1])) return ctx.error(404, 'not_found', 'There is no such item.');
      const { rows } = await pool.query(
        `SELECT id, queue, reference, status, attempts, deferrals, failure_kind, error, created_at, updated_at, locked_until, defer_until, payload, result,
                priority, outcome, claimed_by, watcher FROM items WHERE id = $1`,
        [m[1]],
      );
      if (rows.length === 0) return ctx.error(404, 'not_found', 'There is no such item.');
      const r = rows[0];
      return ctx.json(200, {
        ...listed(r), queue: r.queue, priority: r.priority, payload: r.payload, result: r.result ?? null, outcome: r.outcome ?? null,
        claimedBy: r.claimed_by ?? null, watcher: r.watcher ?? null,
      });
    }));
    const RESOLVE = /^\/v1\/admin\/items\/([^/]+)\/resolve$/;
    const CANCEL = /^\/v1\/admin\/items\/([^/]+)\/cancel$/;
    admin.route('POST', { prefix: '/v1/admin/items/' }, guarded((ctx) => adminItemAction(ctx.path), async (req, res, ctx) => {
      const cancelled = CANCEL.exec(ctx.path);
      if (cancelled) {
        if (!isItemId(cancelled[1])) return ctx.error(404, 'not_found', 'There is no such item.');
        const result = await cancel(db, cancelled[1]);
        if (result.error) return ctx.error(result.error, result.code, result.message);
        return ctx.json(200, { ...listed(result.item), queue: result.item.queue });
      }
      return withBody(async (body) => {
        const m = RESOLVE.exec(ctx.path);
        if (!m || !isItemId(m[1])) return ctx.error(404, 'not_found', 'There is no such item.');
        if (!RESOLVE_TO.includes(body?.to)) return ctx.error(400, 'invalid_message', 'to must be new, done or failed.');
        const result = await resolve(db, m[1], body.to, ADMIN_RESOLVE);
        if (result.error) return ctx.error(result.error, result.code, result.message);
        return ctx.json(200, { ...listed(result.item), queue: result.item.queue });
      })(req, res, ctx);
    }));
    admin.route('GET', '/v1/admin/feeds', guarded('feeds.list', async (req, res, ctx) => {
      return ctx.json(200, { feeds: feedsNow(await listTargets(pool)) });
    }));
    admin.route('POST', '/v1/admin/feeds', guarded('feeds.set', withBody(async (body, ctx) => {
      const feeds = parseFeeds(body.feeds);
      if (feeds === undefined) return ctx.error(400, 'invalid_message', TARGET_TEXTS.feeds(role.product));
      const limit = typeof body.limit === 'number' ? parseLimit(body.limit) : undefined;
      if (limit === undefined) return ctx.error(400, 'invalid_message', TARGET_TEXTS.limit);
      try {
        return ctx.json(200, await setLimit(db, feeds, limit, ADMIN_LIMIT));
      } catch (err) {
        if (err instanceof FeedsRefusal) return ctx.error(err.status, err.code, err.message);
        throw err;
      }
    })));
  }

  /**
   * An item as the admin list shows it: never its payload or result. reason: why it is in review (reviewReason), for an
   * item in review only (the row must hold its outcome then).
   */
  function listed(r) {
    return {
      id: String(r.id),
      ...(r.reference !== null ? { reference: r.reference } : {}),
      status: r.status,
      attempts: r.attempts,
      deferrals: r.deferrals,
      ...(r.failure_kind !== null ? { failureKind: r.failure_kind } : {}),
      ...(r.status === 'review' ? { reason: reviewReason(r) } : {}),
      ...(r.error !== null ? { error: r.error } : {}),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
      ...(r.locked_until !== null ? { lockedUntil: iso(r.locked_until) } : {}),
      ...(r.defer_until !== null ? { deferUntil: iso(r.defer_until) } : {}),
    };
  }

  return {
    /** POST /v1/queues/<queue>/items and /next. */
    queueRoute,
    /** POST /v1/items/<id>/complete, /extend and /defer. */
    itemRoute,
    adminRoutes,
    /** resolve(db, id, to, by): decides an item in review (the console's Resolve). */
    resolve,
    /** setLimit(db, feeds, limit, by): a target's limit on runs at once (the console's Queues page). */
    setLimit,
    /** feedsNow(list): listTargets' rows with what each may run now (the console's Queues page). */
    feedsNow,
    sweep,
    notify,
    /** Claims waiting now (all keys). */
    get waiting() {
      return waiters.size;
    },
    /** The queues taking part in a target's share-out now, with their room: { queue: room } (what a test waits for). */
    takingPart(target) {
      return Object.fromEntries(roomsOf(target));
    },
    /** The adds: those read and worked now (at most ADD_TURNS), and those waiting for their turn. */
    get adds() {
      return { busy: addTurns.busy, waiting: addTurns.waiting };
    },
    /**
     * A client key was revoked, or one value of it (valueId), and the revocation committed: its claims waiting on this
     * replica (only those that value made) end at once with 401 unauthorized, as a request without a valid key is
     * answered. Returns how many ended.
     */
    endKey(keyId, { valueId } = {}) {
      let ended = 0;
      for (const w of [...waiters]) {
        if (w.keyId !== keyId || (valueId !== undefined && w.valueId !== valueId)) continue;
        w.wake('unauthorized');
        ended++;
      }
      return ended;
    },
    /** A replica that stops leading: every waiting claim is answered 503 not_leader. */
    endAll() {
      for (const w of [...waiters]) w.wake('not_leader');
      dropGraces();
    },
    /** The stop: the sweeper stops, and every waiting claim is answered at once with what it has (none). */
    async close() {
      closed = true;
      clearInterval(timer);
      for (const w of [...waiters]) w.wake('closing');
      dropGraces();
      await running;
    },
  };
}
