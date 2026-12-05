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
// In RPA Queue each queue feeds the browser service or one Windows pool (targets.mjs): the list shows what each feeds,
// and a table of what the queues feed shows for each its limit on runs at once, what may run now (for a Windows pool
// whose machines RPA Queue follows, the smaller of the limit and what the machines can take, with the machines online,
// and in words why nothing may run when the pool cannot be followed: pool-read.mjs), and the items in progress and
// ready across its queues. An admin makes a queue there (name, what it feeds, and the runs at once when nothing feeds that
// yet) and changes a limit, through the functions the admin API calls (targets.mjs makeQueue, queues.mjs setLimit,
// with its audit event queue.feeds.limit naming the person).
//
// In RPA Control (role.mjs: no new queues) these pages are there only while it holds a work queue (console.mjs
// queuesShown; otherwise every path below answers as an unknown console path), and the list says in one line that
// those queues are deprecated (QUEUES_DEPRECATED). It has no Feeds column, no table of what queues feed, and no form.
//
//   GET  /console/queues                       the list (viewer); in RPA Queue what the queues feed, and the forms (admin)
//   POST /console/queues                       makes a work queue (admin; RPA Queue only)
//   POST /console/queues/feeds                 changes a limit on runs at once (admin; RPA Queue only)
//   GET  /console/queues/review?queue=<name>   a queue's items in review (viewer; the Resolve links for an admin)
//   GET  /console/items/<id>/resolve           the page that says what each choice does (admin)
//   POST /console/items/<id>/resolve           resolves it (admin; the form's to: new, done or failed)
import { consoleActor } from '../../admin.mjs';
import { QUEUE_ITEM_STATUSES, QUEUE_TARGETS } from '../../../protocol/limits.mjs';
import { matchesFormat } from '../../../protocol/messages.mjs';
import { foldName, foldSql, prefixPattern } from '../../names.mjs';
import { RESOLVE_TO, isItemId, reviewReason } from '../../queues.mjs';
import { IMAGE_ROLE, QUEUES_DEPRECATED, ROLES } from '../../role.mjs';
import { FEEDS_FORMS, FeedsRefusal, listTargets, makeQueue, parseFeeds, parseLimit, POOL_PREFIX } from '../../targets.mjs';
import { html } from '../html.mjs';
import { CONSOLE_RIGHTS, hasRole } from '../session.mjs';
import { PAGE_SIZE, counted, empty, listQuery, notice, pager, postButton, problem, queryString, time } from './ui.mjs';

const BASE = '/console/queues';
const REVIEW = `${BASE}/review`;
const FEEDS_PATH = `${BASE}/feeds`;
/** How the console's forms name the limit on runs at once, in a refusal. */
export const LIMIT_FIELD = 'Runs at once';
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
  const text = `WITH page AS (SELECT name, target FROM queues WHERE ${filter} ORDER BY name LIMIT $2 OFFSET $3)
SELECT t.total, r.name, r.target, r.status, r.n, r.oldest
  FROM (SELECT count(*)::int AS total FROM queues WHERE ${filter}) t
  LEFT JOIN (
    SELECT p.name, p.target, s.status, c.n, o.created_at AS oldest
      FROM page p
      LEFT JOIN LATERAL (SELECT i.created_at FROM items i WHERE i.queue = p.name AND i.status = 'new' ORDER BY i.id LIMIT 1) o ON true
      CROSS JOIN unnest($4::text[]) AS s(status)
      CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM (SELECT 1 FROM items i WHERE i.queue = p.name AND i.status = s.status LIMIT $5) x) c
  ) r ON true
 ORDER BY r.name`;
  return { text, values };
}

/** One page of the queues, by name, and how many match: { total, queues: [{ name, feeds, counts, oldestReady }] } (feeds: null for a queue that feeds nothing). */
export async function pageQueues(db, { prefix = '', limit, offset }) {
  const { text, values } = queuePageQuery({ prefix, limit, offset });
  const { rows } = await db.query(text, values);
  const byName = new Map();
  for (const r of rows) {
    if (r.name === null) continue;
    let q = byName.get(r.name);
    if (q === undefined) {
      q = { name: r.name, feeds: r.target ?? null, counts: {}, oldestReady: r.oldest === null ? null : r.oldest.toISOString() };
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

/** What a queue feeds, in a cell: its name as stored, and what it is in words. */
function feedsCell(name) {
  if (name === null || name === undefined) return html`<span class="muted">nothing</span>`;
  const f = parseFeeds(name);
  const what = f === undefined ? '' : f.kind === 'browser' ? 'the browser service' : html`Windows pool ${f.pool}`;
  return html`<code>${name}</code>${what === '' ? '' : html`<br><span class="muted">${what}</span>`}`;
}

/**
 * The form that makes a work queue (RPA Queue, an admin): values as sent after a refusal.
 * @param {{ csrf: string, values?: { name?: string | null, feeds?: string | null, limit?: string | null }, product?: string }} data
 */
export function queueForm({ csrf, values = {}, product = IMAGE_ROLE.product }) {
  return html`<h2 id="make">Make a work queue</h2>
<p>A queue in ${product} feeds the browser service or one Windows pool. What it feeds is named when it is made and never changes. The first queue that feeds a thing gives its runs at once, the most items of all its queues in progress at the same time.</p>
<form class="make" method="post" action="${BASE}" aria-labelledby="make">
<input type="hidden" name="csrf" value="${csrf}">
<div><label for="name">Name</label><input id="name" name="name" required maxlength="63" value="${values.name ?? ''}" autocomplete="off" aria-describedby="name-help"><span id="name-help" class="muted">For example invoices</span></div>
<div><label for="feeds">Feeds</label><input id="feeds" name="feeds" required maxlength="68" value="${values.feeds ?? ''}" autocomplete="off" aria-describedby="feeds-help"><span id="feeds-help" class="muted">browser, or pool: and the pool's name in ${ROLES.control.product}, for example pool:finance</span></div>
<div><label for="limit">${LIMIT_FIELD}</label><input id="limit" name="limit" type="number" min="1" max="${QUEUE_TARGETS.maxRunsAtOnce}" step="1" value="${values.limit ?? ''}" aria-describedby="limit-help"><span id="limit-help" class="muted">Needed when no queue feeds it yet; otherwise leave it empty to keep the one set</span></div>
<div><button type="submit">Make queue</button></div>
</form>`;
}

/** What may run now, in a cell: the number, and the state in words when the pool cannot be followed (pool-read.mjs). */
function mayRunCell(f) {
  const n = (f.mayRunNow ?? f.limit).toLocaleString('en-US');
  return f.stateText === undefined || f.state === 'not_followed' ? html`${n}` : html`${n}<br><span class="muted">${f.stateText}</span>`;
}

/** The machines online of a thing fed, in a cell: a number for a pool that is followed and answered, else why not. */
function onlineCell(f) {
  if (typeof f.machinesOnline === 'number') return html`${f.machinesOnline.toLocaleString('en-US')}`;
  if (typeof f.feeds !== 'string' || !f.feeds.startsWith(POOL_PREFIX)) return html`<span class="muted">not a pool</span>`;
  return html`<span class="muted">${f.followed === true ? 'unknown' : 'not followed'}</span>`;
}

/**
 * What the queues feed (RPA Queue): each with its runs at once, what may run now and the machines online, the items in
 * progress and ready across its queues, and for an admin a form that changes the runs at once.
 * @param {{ feeds: Array<{ feeds: string, limit: number, inProgress: number, ready: number, queues: string[], followed?: boolean,
 *   machinesOnline?: number | null, mayRunNow?: number, state?: string, stateText?: string }>, session: { role: string, csrf: string } }} data
 */
export function feedsBody({ feeds, session }) {
  const canSet = hasRole(session.role, CONSOLE_RIGHTS['feeds.set']);
  if (feeds.length === 0) return html`<h2>What the queues feed</h2><p class="muted">No queue feeds anything yet.</p>`;
  const rows = feeds.map((f) => html`<tr>
<th scope="row">${feedsCell(f.feeds)}</th><td>${f.limit.toLocaleString('en-US')}</td><td>${mayRunCell(f)}</td><td>${onlineCell(f)}</td><td>${f.inProgress.toLocaleString('en-US')}</td><td>${f.ready.toLocaleString('en-US')}</td><td>${f.queues.length === 0 ? html`<span class="muted">none</span>` : f.queues.join(', ')}</td>
${canSet ? html`<td class="actions"><form class="inline" method="post" action="${FEEDS_PATH}"><input type="hidden" name="csrf" value="${session.csrf}"><input type="hidden" name="feeds" value="${f.feeds}"><label class="visually-hidden" for="limit-${f.feeds}">${LIMIT_FIELD} for ${f.feeds}</label><input id="limit-${f.feeds}" name="limit" type="number" min="1" max="${QUEUE_TARGETS.maxRunsAtOnce}" step="1" required value="${f.limit}"><button type="submit">Set<span class="visually-hidden"> runs at once for ${f.feeds}</span></button></form></td>` : ''}
</tr>`);
  const note = canSet
    ? html`<p class="muted">A lower limit stops no run: the runs in progress go on, and claims hand out nothing more until fewer are in progress.</p>`
    : html`<p class="muted">You can look; making a queue and changing the runs at once needs the admin role.</p>`;
  const followed = feeds.some((f) => f.followed === true)
    ? html`<p class="muted">For a Windows pool whose machines are followed, what may run now is the smaller of the runs at once and what its machines online can take now, less the work on them that did not come from these queues. A lower number stops no run.</p>`
    : '';
  return html`<h2>What the queues feed</h2>
<div class="scroll"><table>
<caption>What the work queues feed, by name: the most runs at once a person set, shared by every queue that feeds it, what may run now, the machines online of a Windows pool whose machines are followed, and the items in progress and ready across those queues.</caption>
<thead><tr><th scope="col">Feeds</th><th scope="col">${LIMIT_FIELD}</th><th scope="col">May run now</th><th scope="col">Machines online</th><th scope="col">In progress</th><th scope="col">Ready</th><th scope="col">Queues</th>${canSet ? html`<th scope="col">Change</th>` : ''}</tr></thead>
<tbody>${rows}</tbody>
</table></div>${followed}${note}`;
}

/** The list page's body. feeds (RPA Queue only): what the queues feed, with session for the forms an admin gets. */
export function queuesBody({ queues, total, query, nowMs = Date.now(), feeds, session, product = IMAGE_ROLE.product }) {
  const showFeeds = feeds !== undefined;
  const rows = queues.map((q) => {
    const cells = STATUS_COLUMNS.map(([status]) => {
      const n = q.counts[status] ?? 0;
      if (status === 'review' && n > 0) return html`<td><a href="${reviewLink(q.name)}">${shownCount(n)}<span class="visually-hidden"> in review in ${q.name}</span></a></td>`;
      return html`<td>${shownCount(n)}</td>`;
    });
    const oldest = q.oldestReady === null ? html`<span class="muted">none ready</span>` : html`${age(q.oldestReady, nowMs)} ago<br><span class="muted">${time(q.oldestReady)}</span>`;
    return html`<tr>
<th scope="row">${q.name}</th>${cells.slice(0, 1)}<td>${oldest}</td>${cells.slice(1)}${showFeeds ? html`<td>${feedsCell(q.feeds)}</td>` : ''}
</tr>`;
  });
  const filtered = query.prefix !== '';
  const table = queues.length === 0
    ? empty(filtered, 'There are no work queues yet.', 'No queue matches this search.', total)
    : html`<div class="scroll"><table>
<caption>Work queues, by name${filtered ? ', matching the search' : ''}: the items in each status (counted up to ${COUNT_CAP.toLocaleString('en-US')}), and how long the oldest ready item has waited since it was added${showFeeds ? ', and what the queue feeds' : ''}. An item's payload is never shown here.</caption>
<thead><tr><th scope="col">Queue</th><th scope="col">Ready</th><th scope="col">Oldest ready</th>${STATUS_COLUMNS.slice(1).map(([, label]) => html`<th scope="col">${label}</th>`)}${showFeeds ? html`<th scope="col">Feeds</th>` : ''}</tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
  const list = html`${search(query.prefix)}${table}${pager({ action: BASE, page: query.page, total, params: { q: query.prefix } })}`;
  if (!showFeeds) return list;
  const make = hasRole(session.role, CONSOLE_RIGHTS['queues.create']) ? queueForm({ csrf: session.csrf, product }) : '';
  return html`${feedsBody({ feeds, session })}${make}<h2>Queues</h2>${list}`;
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
 * Registers the Queues page, a queue's items in review and the resolve action; in RPA Queue also making a queue and
 * changing a limit on runs at once.
 * @param {{ route: Function, pool: any, log: any, now: () => number, queues: { resolve: Function, setLimit: Function },
 *   newQueues?: boolean, config?: { role?: { product: string } } }} deps
 *   queues: the service's work queues (queues.mjs createQueues), whose resolve and setLimit also wake the claims that
 *   wait; newQueues: false in RPA Control (role.mjs), whose list says its queues are deprecated
 */
export function queuePages({ route: pageRoute, pool, log, now, queues, newQueues = true, config }) {
  const product = (config?.role ?? IMAGE_ROLE).product;
  // Every page here is there only while the console shows the Queues page (console.mjs queuesShown).
  const route = (method, path, access, handler) => pageRoute(method, path, access, (req, res, ctx) => (ctx.queuesShown === false ? ctx.notFound() : handler(req, res, ctx)));
  const deprecated = newQueues ? '' : notice(html`<p>${QUEUES_DEPRECATED}</p>`);
  route('GET', BASE, { role: CONSOLE_RIGHTS.view }, async (req, res, ctx) => {
    const query = listQuery(ctx.query, { states: [] });
    if (query.problem) return ctx.page(400, 'Queues', problem(html`<p>${query.problem}</p><p><a href="${BASE}">Show all queues</a></p>`), { current: BASE });
    const { total, queues: list } = await pageQueues(pool, { prefix: query.prefix, limit: PAGE_SIZE, offset: query.offset });
    const feeds = newQueues ? (queues.feedsNow ?? ((list) => list))(await listTargets(pool)) : undefined;
    return ctx.page(200, counted('Queues', total), html`${deprecated}${queuesBody({ queues: list, total, query, nowMs: now(), feeds, session: ctx.session, product })}`, { current: BASE });
  });

  if (newQueues) {
    const back = html`<p><a href="${BASE}">Back to queues</a></p>`;
    const notMade = (ctx, status, message, values) => ctx.page(status, 'The queue was not made', html`${problem(html`<p>${message} Nothing was made.</p>`)}${queueForm({ csrf: ctx.session.csrf, values, product })}${back}`, { current: BASE });

    route('POST', BASE, { role: CONSOLE_RIGHTS['queues.create'] }, async (req, res, ctx) => {
      const f = ctx.form;
      const values = { name: f.get('name'), feeds: f.get('feeds'), limit: f.get('limit') };
      const name = values.name ?? '';
      if (!matchesFormat('name', name)) return notMade(ctx, 400, 'A queue name is 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.', values);
      const feeds = parseFeeds(values.feeds ?? '');
      if (feeds === undefined) return notMade(ctx, 400, `Feeds must be ${FEEDS_FORMS}.`, values);
      const limitText = (values.limit ?? '').trim();
      const limit = limitText === '' ? undefined : parseLimit(limitText);
      if (limitText !== '' && limit === undefined) return notMade(ctx, 400, `${LIMIT_FIELD} must be a whole number from 1 to ${QUEUE_TARGETS.maxRunsAtOnce}: the most runs at once.`, values);
      let made;
      try {
        made = await makeQueue(pool, { name, feeds, limit, by: consoleActor(ctx.session), field: LIMIT_FIELD });
      } catch (err) {
        if (!(err instanceof FeedsRefusal)) throw err;
        return notMade(ctx, err.status, err.message, values);
      }
      log.info('work queue made', { queue: made.name, feeds: made.feeds, via: 'console' });
      return ctx.page(201, 'Work queue made', html`${notice(html`<p>Work queue ${made.name} is made. It feeds ${made.feeds}, which takes ${made.limit} runs at once${made.feedsMade ? ', set now' : ''}.</p>`)}<p>A client key reaches it once it names it: make one on <a href="/console/client-keys">Client keys</a>.</p>${back}`, { current: BASE });
    });

    route('POST', FEEDS_PATH, { role: CONSOLE_RIGHTS['feeds.set'] }, async (req, res, ctx) => {
      const notSet = (status, message) => ctx.page(status, 'The limit was not changed', html`${problem(html`<p>${message} Nothing was changed.</p>`)}${back}`, { current: BASE });
      const feeds = parseFeeds(ctx.form.get('feeds') ?? '');
      if (feeds === undefined) return notSet(400, `Feeds must be ${FEEDS_FORMS}.`);
      const limit = parseLimit((ctx.form.get('limit') ?? '').trim());
      if (limit === undefined) return notSet(400, `${LIMIT_FIELD} must be a whole number from 1 to ${QUEUE_TARGETS.maxRunsAtOnce}: the most runs at once.`);
      let set;
      try {
        set = await queues.setLimit(pool, feeds, limit, consoleActor(ctx.session));
      } catch (err) {
        if (!(err instanceof FeedsRefusal)) throw err;
        return notSet(err.status, err.message);
      }
      const what = !set.changed
        ? html`${set.feeds} takes ${set.limit} runs at once already: nothing changed.`
        : html`${set.feeds} takes ${set.limit} runs at once now (it was ${set.from}).${set.limit < set.from ? ' The runs in progress go on: claims hand out nothing more until fewer are in progress.' : ''}`;
      return ctx.page(200, 'Runs at once', html`${notice(html`<p>${what}</p>`)}${back}`, { current: BASE });
    });
  }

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
