// The Queues page: each work queue, 100 to a page by name, with how many items it holds in each status and when its
// oldest ready item was added; search by the start of the name. A queue's items in review: id, reference, attempt,
// deferrals (how often a workflow deferred it), why it is in review (failed after a write may have gone out, deferred
// too often, or its lock ran out) and since when, 100 to a page. An admin resolves an item in review to new, done or failed,
// after a page that says what each choice does (queues.mjs resolve, the function the admin API's route calls: one
// implementation, the audit event queue.item.resolve naming the person, via: console, reason: console).
//
// What is never shown, to any role: an item's payload, result or error text (business data a client sent, read only
// through the admin API's item route with the admin key, which records each use) and its lock token (never selected).
// A reference and a queue name are shown to every role: they are a client's own key and name, written to audit events
// too (rpa-control-protocol.md, Work queues).
//
// The queries use items_queue_status_idx (queue, status, id) and never scan the items table: the counts of a page are
// one statement, the page's queue names crossed with the statuses, each count a lateral subquery capped at
// COUNT_CAP + 1 rows (a queue with more shows "10,000+"), and the oldest ready item a lateral subquery of one row.
//
// In RPA Control (role.mjs: no new queues) these pages are there only while it holds a work queue (console.mjs
// queuesShown; otherwise every path below answers as an unknown console path), and the list says in one line that
// those queues are deprecated (QUEUES_DEPRECATED).
//
//   GET  /console/queues                       the list (viewer)
//   GET  /console/queues/review?queue=<name>   a queue's items in review (viewer; the Resolve links for an admin)
//   GET  /console/items/<id>/resolve           the page that says what each choice does (admin)
//   POST /console/items/<id>/resolve           resolves it (admin; the form's to: new, done or failed)
import { consoleActor } from '../../admin.mjs';
import { QUEUE_ITEM_STATUSES } from '../../../protocol/limits.mjs';
import { foldName, foldSql, prefixPattern } from '../../names.mjs';
import { RESOLVE_TO, isItemId, reviewReason } from '../../queues.mjs';
import { QUEUES_DEPRECATED } from '../../role.mjs';
import { html } from '../html.mjs';
import { CONSOLE_RIGHTS, hasRole } from '../session.mjs';
import { PAGE_SIZE, counted, empty, listQuery, notice, pager, postButton, problem, queryString, time } from './ui.mjs';

const BASE = '/console/queues';
const REVIEW = `${BASE}/review`;
const RESOLVE_PATH = /^\/console\/items\/([0-9]{1,19})\/resolve$/;
/** A status's count is exact up to this; past it the page says "10,000+". */
export const COUNT_CAP = 10_000;
/** The statuses in the order the list shows them, with their column headings. */
export const STATUS_COLUMNS = Object.freeze([
  ['new', 'Ready'],
  ['deferred', 'Deferred'],
  ['in_progress', 'In progress'],
  ['review', 'In review'],
  ['done', 'Done'],
  ['failed', 'Failed'],
]);
/** A status in words, as a sentence says it. */
const STATUS_WORDS = Object.freeze({ new: 'ready', deferred: 'deferred', in_progress: 'in progress', review: 'in review', done: 'done', failed: 'failed' });
/** Why an item is in review (queues.mjs reviewReason), in words. */
export const REVIEW_REASONS = Object.freeze({
  submitted: 'Failed after a write may have gone out',
  deferred: 'Deferred too often: nothing ran on its last try',
  lock_expired: 'Its lock ran out with no result',
});
/** A queue name in a query: one value, 1 to 128 characters (the queues table's own limit). */
const QUEUE_NAME_MAX = 128;

/**
 * The statement of one page of the queues: { text, values }. Every row is the page's total and, when the page has
 * queues, one queue, one status, that status's count (at most COUNT_CAP + 1) and the queue's oldest ready item's time.
 * With no queue on the page, one row with the total only. Ordered by name, as the page is (the same collation).
 */
export function queuePageQuery({ prefix = '', limit, offset }) {
  const values = [prefix === '' ? null : prefixPattern(prefix), limit, offset, QUEUE_ITEM_STATUSES, COUNT_CAP + 1];
  const filter = `($1::text IS NULL OR ${foldSql('name')} LIKE $1 ESCAPE '\\')`;
  const text = `WITH page AS (SELECT name FROM queues WHERE ${filter} ORDER BY name LIMIT $2 OFFSET $3)
SELECT t.total, r.name, r.status, r.n, r.oldest
  FROM (SELECT count(*)::int AS total FROM queues WHERE ${filter}) t
  LEFT JOIN (
    SELECT p.name, s.status, c.n, o.created_at AS oldest
      FROM page p
      LEFT JOIN LATERAL (SELECT i.created_at FROM items i WHERE i.queue = p.name AND i.status = 'new' ORDER BY i.id LIMIT 1) o ON true
      CROSS JOIN unnest($4::text[]) AS s(status)
      CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM (SELECT 1 FROM items i WHERE i.queue = p.name AND i.status = s.status LIMIT $5) x) c
  ) r ON true
 ORDER BY r.name`;
  return { text, values };
}

/** One page of the queues, by name, and how many match: { total, queues: [{ name, counts, oldestReady }] }. */
export async function pageQueues(db, { prefix = '', limit, offset }) {
  const { text, values } = queuePageQuery({ prefix, limit, offset });
  const { rows } = await db.query(text, values);
  const byName = new Map();
  for (const r of rows) {
    if (r.name === null) continue;
    let q = byName.get(r.name);
    if (q === undefined) {
      q = { name: r.name, counts: {}, oldestReady: r.oldest === null ? null : r.oldest.toISOString() };
      byName.set(r.name, q);
    }
    q.counts[r.status] = r.n;
  }
  return { total: rows[0]?.total ?? 0, queues: [...byName.values()] };
}

/** The statement of a queue's items in review, oldest first: { text, values }. Never the payload, result, error or token. */
export function reviewQuery(queue, { limit, offset }) {
  return {
    text: "SELECT id::text AS id, reference, attempts, deferrals, outcome, updated_at FROM items WHERE queue = $1 AND status = 'review' ORDER BY id LIMIT $2 OFFSET $3",
    values: [queue, limit, offset],
  };
}

/** One page of a queue's items in review and how many there are: { total, items }. */
export async function pageReview(db, queue, { limit, offset }) {
  const count = await db.query("SELECT count(*)::int AS n FROM items WHERE queue = $1 AND status = 'review'", [queue]);
  const { text, values } = reviewQuery(queue, { limit, offset });
  const { rows } = await db.query(text, values);
  return { total: count.rows[0].n, items: rows.map(reviewed) };
}

/** An item in review as the pages show it. */
const reviewed = (r) => ({ id: r.id, reference: r.reference, attempt: r.attempts, deferrals: r.deferrals, reason: reviewReason(r), since: r.updated_at.toISOString() });

/** The queue of a name, as stored ({ name, retentionDays }), or undefined. Names are compared without ASCII case. */
export async function findQueue(db, name) {
  const { rows } = await db.query(`SELECT name, retention_days FROM queues WHERE ${foldSql('name')} = $1`, [foldName(name)]);
  return rows[0] === undefined ? undefined : { name: rows[0].name, retentionDays: rows[0].retention_days };
}

/** An item as the resolve page shows it: { id, queue, reference, status, attempt, deferrals, reason, since }, or undefined. */
export async function findItem(db, id) {
  if (!isItemId(id)) return undefined;
  const { rows } = await db.query('SELECT id::text AS id, queue, reference, status, attempts, deferrals, outcome, updated_at FROM items WHERE id = $1', [id]);
  const r = rows[0];
  if (r === undefined) return undefined;
  return { ...reviewed(r), queue: r.queue, status: r.status };
}

/** A count as the list shows it: the number, or "10,000+" past the cap. */
export const shownCount = (n) => (n > COUNT_CAP ? `${COUNT_CAP.toLocaleString('en-US')}+` : n.toLocaleString('en-US'));

/** How long ago a time was, in words: "under a minute", "5 min", "3 h 12 min", "2 days 4 h". */
export function age(iso, nowMs) {
  const minutes = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 60_000));
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return `${days} ${days === 1 ? 'day' : 'days'}${rest === 0 ? '' : ` ${rest} h`}`;
}

/** The link to a queue's items in review. */
const reviewLink = (name, page) => `${REVIEW}${queryString({ queue: name, page })}`;

/** The search form of the list (a GET: it changes nothing). */
function search(prefix) {
  return html`<form class="filters" method="get" action="${BASE}" role="search">
<div><label for="q">Name starts with</label><input id="q" name="q" value="${prefix ?? ''}" maxlength="64" autocomplete="off"></div>
<div><button type="submit">Search</button></div>
</form>`;
}

/** The list page's body. */
export function queuesBody({ queues, total, query, nowMs = Date.now() }) {
  const rows = queues.map((q) => {
    const cells = STATUS_COLUMNS.map(([status]) => {
      const n = q.counts[status] ?? 0;
      if (status === 'review' && n > 0) return html`<td><a href="${reviewLink(q.name)}">${shownCount(n)}<span class="visually-hidden"> in review in ${q.name}</span></a></td>`;
      return html`<td>${shownCount(n)}</td>`;
    });
    const oldest = q.oldestReady === null ? html`<span class="muted">none ready</span>` : html`${age(q.oldestReady, nowMs)} ago<br><span class="muted">${time(q.oldestReady)}</span>`;
    return html`<tr>
<th scope="row">${q.name}</th>${cells.slice(0, 1)}<td>${oldest}</td>${cells.slice(1)}
</tr>`;
  });
  const filtered = query.prefix !== '';
  const table = queues.length === 0
    ? empty(filtered, 'There are no work queues yet.', 'No queue matches this search.', total)
    : html`<div class="scroll"><table>
<caption>Work queues, by name${filtered ? ', matching the search' : ''}: the items in each status (counted up to ${COUNT_CAP.toLocaleString('en-US')}), and how long the oldest ready item has waited since it was added. An item's payload is never shown here.</caption>
<thead><tr><th scope="col">Queue</th><th scope="col">Ready</th><th scope="col">Oldest ready</th>${STATUS_COLUMNS.slice(1).map(([, label]) => html`<th scope="col">${label}</th>`)}</tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
  return html`${search(query.prefix)}${table}${pager({ action: BASE, page: query.page, total, params: { q: query.prefix } })}`;
}

/** A queue's items in review: the page's body. */
export function reviewBody({ queue, items, total, query, session }) {
  const canResolve = hasRole(session.role, CONSOLE_RIGHTS['items.resolve']);
  const rows = items.map((i) => html`<tr>
<th scope="row"><code>${i.id}</code></th><td>${i.reference ?? html`<span class="muted">none</span>`}</td><td>${i.attempt}</td><td>${i.deferrals}</td><td>${REVIEW_REASONS[i.reason]}</td><td>${time(i.since)}</td>
${canResolve ? html`<td class="actions"><a href="/console/items/${i.id}/resolve">Resolve<span class="visually-hidden"> item ${i.id}</span></a></td>` : ''}
</tr>`);
  const table = items.length === 0
    ? empty(false, 'No item of this queue is in review.', '', total)
    : html`<div class="scroll"><table>
<caption>Items of ${queue.name} in review, oldest first: a person decides what happens to each. The reason is the latest known one. An item's payload is never shown here.</caption>
<thead><tr><th scope="col">ID</th><th scope="col">Reference</th><th scope="col">Attempt</th><th scope="col">Deferrals</th><th scope="col">Why</th><th scope="col">In review since</th>${canResolve ? html`<th scope="col">Actions</th>` : ''}</tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
  const note = canResolve ? '' : html`<p class="muted">You can look; resolving an item needs the admin role.</p>`;
  return html`<p><a href="${BASE}">All queues</a></p>${note}${table}${pager({ action: REVIEW, page: query.page, total, params: { queue: queue.name } })}`;
}

/** What each choice does to an item in review, with the warning where it matters, for the resolve page. */
export function resolveChoices(item) {
  const again = item.reason === 'submitted'
    ? html`<strong>The run said a write may have gone out, so running the item again may do that write twice.</strong>`
    : item.reason === 'deferred'
      ? html`Nothing ran on its last try, and it may be deferred as often again.`
      : html`<strong>The run's result is unknown, so running the item again may repeat work it did.</strong>`;
  return [
    ['new', 'Run it again', html`The next claim of the queue takes it, as attempt ${item.attempt + 1}. ${again}`],
    ['done', 'Mark it done', html`Nothing runs it again. Choose this when the target system shows the work was done.`],
    ['failed', 'Mark it failed', html`Nothing runs it again, and it counts as a system failure. Choose this when the work was not done and the queue must not try it again.`],
  ];
}

/**
 * The resolve page: the item, why it is in review, and a button for each choice. Run it again is styled as dangerous
 * unless the item was deferred too often: nothing ran on its last try, so running it again is the safe choice.
 */
export function resolveBody(item, { csrf, retentionDays }) {
  const why = item.reason === 'submitted'
    ? html`The run reported a system failure after a write may have gone out: the target system may hold the change already. Check the target system first, then choose.`
    : item.reason === 'deferred'
      ? html`Its workflow deferred it ${item.deferrals} ${item.deferrals === 1 ? 'time' : 'times'} because no machine or browser session was free, and then gave up. Nothing ran on its last try, so there is nothing to check in the target system first. Run it again once a machine or browser session is free.`
      : html`Its lock ran out before the run reported anything. The run's result is unknown: it may have done all, part or none of its work. Check the target system first, then choose.`;
  const choices = resolveChoices(item).map(([to, label, text]) => html`<li>${postButton({ action: `/console/items/${item.id}/resolve`, label, csrf, fields: { to }, danger: to === 'new' && item.reason !== 'deferred', describedBy: `choice-${to}` })} <span id="choice-${to}">${text}</span></li>`);
  return html`<dl><dt>Queue</dt><dd>${item.queue}</dd><dt>Reference</dt><dd>${item.reference ?? html`<span class="muted">none</span>`}</dd><dt>Attempt</dt><dd>${item.attempt}</dd><dt>Deferrals</dt><dd>${item.deferrals}</dd><dt>Why</dt><dd>${REVIEW_REASONS[item.reason]}</dd><dt>In review since</dt><dd>${time(item.since)}</dd></dl>
<p>${why}</p>
<ul class="choices">${choices}</ul>
<p class="muted">Done and failed items are deleted after the queue's retention time (${retentionDays} ${retentionDays === 1 ? 'day' : 'days'}).</p>
<div class="buttons"><a href="${reviewLink(item.queue)}">Cancel</a></div>`;
}

/**
 * Registers the Queues page, a queue's items in review and the resolve action.
 * @param {{ route: Function, pool: any, log: any, now: () => number, queues: { resolve: Function }, newQueues?: boolean }} deps
 *   queues: the service's work queues (queues.mjs createQueues), whose resolve also wakes the claims waiting on the
 *   queue; newQueues: false in RPA Control (role.mjs), whose list says its queues are deprecated
 */
export function queuePages({ route: pageRoute, pool, log, now, queues, newQueues = true }) {
  // Every page here is there only while the console shows the Queues page (console.mjs queuesShown).
  const route = (method, path, access, handler) => pageRoute(method, path, access, (req, res, ctx) => (ctx.queuesShown === false ? ctx.notFound() : handler(req, res, ctx)));
  const deprecated = newQueues ? '' : notice(html`<p>${QUEUES_DEPRECATED}</p>`);
  route('GET', BASE, { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const query = listQuery(ctx.query, { states: [] });
    if (query.problem) return ctx.page(400, 'Queues', problem(html`<p>${query.problem}</p><p><a href="${BASE}">Show all queues</a></p>`), { current: BASE });
    const { total, queues: list } = await pageQueues(pool, { prefix: query.prefix, limit: PAGE_SIZE, offset: query.offset });
    return ctx.page(200, counted('Queues', total), html`${deprecated}${queuesBody({ queues: list, total, query, nowMs: now() })}`, { current: BASE });
  });

  const noQueue = (ctx) => ctx.page(404, 'No such queue', problem(html`<p>There is no queue of this name.</p><p><a href="${BASE}">Back to queues</a></p>`), { current: BASE });

  route('GET', REVIEW, { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const names = ctx.query.getAll('queue');
    const query = listQuery(new URLSearchParams(ctx.query.getAll('page').map((p) => ['page', p])), { states: [] });
    if (query.problem) return ctx.page(400, 'Items in review', problem(html`<p>${query.problem}</p><p><a href="${BASE}">Back to queues</a></p>`), { current: BASE });
    if (names.length !== 1 || names[0].length === 0 || [...names[0]].length > QUEUE_NAME_MAX) return noQueue(ctx);
    const queue = await findQueue(pool, names[0]);
    if (queue === undefined) return noQueue(ctx);
    const { total, items } = await pageReview(pool, queue.name, { limit: PAGE_SIZE, offset: query.offset });
    return ctx.page(200, counted(`In review in ${queue.name}`, total), reviewBody({ queue, items, total, query, session: ctx.session }), { current: BASE });
  });

  const noItem = (ctx) => ctx.page(404, 'No such item', problem(html`<p>There is no item with this id. A done or failed item is deleted after its queue's retention time.</p><p><a href="${BASE}">Back to queues</a></p>`), { current: BASE });
  /** The answer for an item no longer in review: someone, or its claimer's late complete, decided it already. */
  const decided = (ctx, item) => ctx.page(409, 'Decided already', problem(html`<p>Item ${item.id} of ${item.queue} is ${STATUS_WORDS[item.status] ?? item.status} now, not in review: it was decided already, so nothing was changed.</p><p><a href="${reviewLink(item.queue)}">Back to the items in review</a></p>`), { current: BASE });

  route('GET', { prefix: '/console/items/' }, { role: CONSOLE_RIGHTS['items.resolve'] }, async (req, res, ctx) => {
    const m = RESOLVE_PATH.exec(ctx.path);
    const item = m ? await findItem(pool, m[1]) : undefined;
    if (item === undefined) return noItem(ctx);
    if (item.status !== 'review') return decided(ctx, item);
    const queue = await findQueue(pool, item.queue);
    return ctx.page(200, `Resolve item ${item.id}?`, resolveBody(item, { csrf: ctx.session.csrf, retentionDays: queue.retentionDays }), { current: BASE });
  });

  route('POST', { prefix: '/console/items/' }, { role: CONSOLE_RIGHTS['items.resolve'] }, async (req, res, ctx) => {
    const m = RESOLVE_PATH.exec(ctx.path);
    if (!m || !isItemId(m[1])) return noItem(ctx);
    const to = ctx.form.getAll('to');
    if (to.length !== 1 || !RESOLVE_TO.includes(to[0])) {
      return ctx.page(400, 'Not resolved', problem(html`<p>Choose new, done or failed on the item's page. Nothing was changed.</p><p><a href="/console/items/${m[1]}/resolve">Back to the item</a></p>`), { current: BASE });
    }
    const by = consoleActor(ctx.session);
    const result = await queues.resolve(pool, m[1], to[0], { fields: by.fields, reason: 'console' });
    if (result.error === 404) return noItem(ctx);
    if (result.error === 409) return decided(ctx, { id: m[1], queue: result.queue, status: result.status });
    const item = result.item;
    log.info('queue item resolved', { queue: item.queue, item: String(item.id), to: item.status, attempt: item.attempts, via: 'console' });
    const what = { new: 'is ready again: the next claim takes it', done: 'is done', failed: 'is failed' }[item.status];
    return ctx.page(200, 'Resolved', notice(html`<p>Item ${String(item.id)}${item.reference === null ? '' : html` (${item.reference})`} of ${item.queue} ${what}.</p><p><a href="${reviewLink(item.queue)}">Back to the items in review</a></p>`), { current: BASE });
  });
}
