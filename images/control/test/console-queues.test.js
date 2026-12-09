// The console's Queues page (src/console/pages/queues.mjs), RPA Queue's (RPA Control has none). Without a database: hostile queue names and references
// escaped, the reasons and the choices in words (with the warning where running an item again may repeat a write),
// what each role sees, the counts' cap. With a database (skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL
// is not set; CI's control-db job sets it), through the service as it runs (createControl, items added and claimed on
// the service listener): the counts and the oldest ready item, pagination and its bound, a queue's items in review and
// why; resolve by role (a viewer and an operator refused with 403, a signed-out request refused, no CSRF token
// refused), by an admin after the page that says what each choice does, with queue.item.resolve naming the person, a
// waiting claim woken, a second POST answered 409; no payload, result, error text or lock token in any page, log line
// or audit event; the queries on the index, never a scan of the items table; and the write refused with 503 when the
// replica stopped leading meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY_ACTOR } from '../src/admin.mjs';
import { createClientKey, rotateClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { ROLES } from '../src/role.mjs';
import { NotLeaderError, soleReplica } from '../src/leader.mjs';
import { createControl } from '../src/server.mjs';
import { CONSOLE_HEADERS } from '../src/console/console.mjs';
import { csrfToken } from '../src/console/csrf.mjs';
import { htmlText, renderPage, STYLESHEET } from '../src/console/html.mjs';
import {
  age, COUNT_CAP, feedsBody, pageQueues, queueForm, queuePageQuery, queuesBody, resolveBody, resolveChoices, REVIEW_REASONS, reviewBody, reviewQuery, shownCount,
} from '../src/console/pages/queues.mjs';
import { PAGE_SIZE } from '../src/console/pages/ui.mjs';
import { STATE_TEXTS } from '../src/pool-read.mjs';
import { CONSOLE_RIGHTS, createSession, SESSION_COOKIE } from '../src/console/session.mjs';
import { dbSkip, makeQueues, withDatabase } from './helpers.js';
import { get, LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';

const CONSOLE_URL = 'https://rpa-admin.example.com';
// Markup, quotes, a control character, a right-to-left mark and a right-to-left override (escapes: this file holds no
// such character itself).
const HOSTILE = '<img src=x onerror=alert(1)>"\'&\u{7}\u{200f}\u{202e}';
const FFFD = '\u{fffd}';
// In every payload, result and error text of the database tests: never in a page, a log line or an audit event.
const MARKER = 'marker-q8z1-business-data';

function config() {
  const files = {
    '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`,
    '/run/secrets/oidc-client-secret': 'a-client-secret-for-tests-only',
  };
  return loadConfig(
    {
      RPA_QUEUE_PUBLIC_HOSTS: 'rpa.example.com',
      RPA_QUEUE_DATABASE_URL_FILE: '/run/secrets/db-url',
      RPA_QUEUE_OIDC_ISSUER: 'https://idp.example.com/realm',
      RPA_QUEUE_OIDC_CLIENT_ID: 'rpa-console',
      RPA_QUEUE_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc-client-secret',
      RPA_QUEUE_CONSOLE_URL: CONSOLE_URL,
    },
    { readFile: (path) => files[path], role: ROLES.queue },
  );
}

const viewer = { name: 'Vera', role: 'viewer', csrf: 'c'.repeat(43) };
const operator = { name: 'Otto', role: 'operator', csrf: 'c'.repeat(43) };
const admin = { name: 'Ada', role: 'admin', csrf: 'c'.repeat(43) };
const firstPage = { prefix: '', state: undefined, page: 1, offset: 0 };
const NOW = Date.parse('2026-12-03T12:00:00Z');

/** No raw markup of a hostile value: escaped, with the control and bidirectional characters shown as U+FFFD. */
function assertEscaped(text, where) {
  assert.ok(!text.includes('<img'), `${where}: no markup from a value`);
  assert.doesNotMatch(text, /[\u{7}\u{200f}\u{202e}]/u, `${where}: no control or bidi character`);
  assert.ok(text.includes(`&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;${FFFD.repeat(3)}`), `${where}: the value, escaped`);
  assert.doesNotMatch(text, /<script|\sstyle=/i, `${where}: no script, no inline style`);
}

// ---- Without a database

test('the queue pages write hostile queue names and references escaped, with no script and no inline style', () => {
  const queue = { name: HOSTILE, feeds: 'browser', counts: { new: 2, review: 1 }, oldestReady: '2026-12-03T09:00:00.000Z' };
  const list = htmlText(queuesBody({ queues: [queue], total: 1, query: firstPage, nowMs: NOW, feeds: [], session: viewer }));
  assertEscaped(list, 'queues');
  assert.ok(list.includes(`href="/console/queues/review?queue=${new URLSearchParams({ queue: HOSTILE }).toString().slice('queue='.length).replace(/'/g, '&#39;')}"`), 'the name goes into the link encoded');
  const item = { id: '42', reference: HOSTILE, attempt: 1, deferrals: 0, reason: 'submitted', since: '2026-12-03T10:00:00.000Z' };
  assertEscaped(htmlText(reviewBody({ queue: { name: HOSTILE }, items: [item], total: 1, query: firstPage, session: admin })), 'review');
  assertEscaped(htmlText(resolveBody({ ...item, queue: HOSTILE }, { csrf: admin.csrf, retentionDays: 30 })), 'resolve');
  assertEscaped(renderPage(`In review in ${HOSTILE}`, ''), 'the title');
});

test('the list: each status counted up to 10,000, the oldest ready item\'s age in words, a link to the items in review', () => {
  assert.equal(COUNT_CAP, 10_000);
  assert.deepEqual([shownCount(0), shownCount(1234), shownCount(10_000), shownCount(10_001)], ['0', '1,234', '10,000', '10,000+']);
  const ago = (ms) => age(new Date(NOW - ms).toISOString(), NOW);
  assert.deepEqual([ago(30_000), ago(5 * 60_000), ago(3 * 3_600_000), ago(3 * 3_600_000 + 12 * 60_000), ago(86_400_000), ago(2 * 86_400_000 + 4 * 3_600_000)],
    ['under a minute', '5 min', '3 h', '3 h 12 min', '1 day', '2 days 4 h']);
  const queues = [
    { name: 'invoices', feeds: 'browser', counts: { new: 3, deferred: 1, in_progress: 2, review: 2, done: 10_001, failed: 0 }, oldestReady: new Date(NOW - 3_600_000).toISOString() },
    { name: 'orders', feeds: 'browser', counts: { new: 0, deferred: 0, in_progress: 0, review: 0, done: 0, failed: 0 }, oldestReady: null },
  ];
  const listed = (data) => htmlText(queuesBody({ feeds: [], session: viewer, ...data }));
  const text = listed({ queues, total: 2, query: firstPage, nowMs: NOW });
  assert.match(text, /<th scope="col">Queue<\/th><th scope="col">Ready<\/th><th scope="col">Oldest ready<\/th><th scope="col">Deferred<\/th><th scope="col">In progress<\/th><th scope="col">In review<\/th><th scope="col">Done<\/th><th scope="col">Failed<\/th>/);
  assert.match(text, /<th scope="row">invoices<\/th><td>3<\/td><td>1 h ago<br>.*<\/td><td>1<\/td><td>2<\/td><td><a href="\/console\/queues\/review\?queue=invoices">2<span class="visually-hidden"> in review in invoices<\/span><\/a><\/td><td>10,000\+<\/td><td>0<\/td>/);
  assert.match(text, /<th scope="row">orders<\/th><td>0<\/td><td><span class="muted">none ready<\/span><\/td>(<td>0<\/td>){5}/, 'none in review: no link');
  assert.match(text, /An item's payload is never shown here/);
  assert.match(listed({ queues: [], total: 0, query: firstPage }), /There are no work queues yet/);
  assert.match(listed({ queues: [], total: 0, query: { ...firstPage, prefix: 'x' } }), /No queue matches this search/);
});

test('what the queues feed: a Feeds column, and per thing fed the runs at once, in progress and ready; only an admin gets the forms', () => {
  assert.equal(CONSOLE_RIGHTS['feeds.set'], 'admin');
  assert.equal(CONSOLE_RIGHTS['queues.create'], 'admin');
  const queues = [
    { name: 'invoices', feeds: 'browser', counts: { new: 3 }, oldestReady: null },
    { name: 'payroll', feeds: 'pool:finance', counts: {}, oldestReady: null },
  ];
  const feeds = [
    { feeds: 'browser', limit: 4, inProgress: 3, ready: 12, queues: ['invoices', 'orders'], followed: false, machinesOnline: null, mayRunNow: 4 },
    { feeds: `pool:${HOSTILE}`, limit: 2, inProgress: 0, ready: 0, queues: [], followed: false, machinesOnline: null, mayRunNow: 2, state: 'not_followed', stateText: STATE_TEXTS.not_followed },
  ];
  const body = (session) => htmlText(queuesBody({ queues, total: 2, query: firstPage, nowMs: NOW, feeds, session, product: 'RPA Queue' }));
  const a = body(admin);
  assert.match(a, /<th scope="col">Failed<\/th><th scope="col">Feeds<\/th><\/tr>/, 'the Feeds column comes last');
  assert.match(a, /<th scope="row">invoices<\/th>.*<td><code>browser<\/code><br><span class="muted">the browser service<\/span><\/td>/s);
  assert.match(a, /<th scope="row">payroll<\/th>.*<td><code>pool:finance<\/code><br><span class="muted">Windows pool finance<\/span><\/td>/s);
  assert.match(a, /<th scope="col">Feeds<\/th><th scope="col">Runs at once<\/th><th scope="col">May run now<\/th><th scope="col">Machines online<\/th><th scope="col">In progress<\/th><th scope="col">Ready<\/th><th scope="col">Queues<\/th><th scope="col">Change<\/th>/);
  assert.match(a, /<th scope="row"><code>browser<\/code><br><span class="muted">the browser service<\/span><\/th><td>4<\/td><td>4<\/td><td><span class="muted">not a pool<\/span><\/td><td>3<\/td><td>12<\/td><td>invoices, orders<\/td>/);
  assert.match(a, /<\/th><td>2<\/td><td>2<\/td><td><span class="muted">not followed<\/span><\/td><td>0<\/td><td>0<\/td>/, 'a pool not followed: its limit alone');
  assert.doesNotMatch(a, /machines are followed, what may run now/, 'no pool is followed: no word about it');
  assert.match(a, /<form class="inline" method="post" action="\/console\/queues\/feeds"><input type="hidden" name="csrf" value="c{43}"><input type="hidden" name="feeds" value="browser">/);
  assert.match(a, /<form class="make" method="post" action="\/console\/queues"/);
  assert.match(a, /A lower limit stops no run/);
  assertEscaped(a, 'what the queues feed');
  for (const session of [viewer, operator]) {
    const v = body(session);
    assert.doesNotMatch(v, /method="post"|>Change</, session.role);
    assert.match(v, /making a queue and changing the runs at once needs the admin role/, session.role);
    assert.match(v, /<td>4<\/td><td>4<\/td><td><span class="muted">not a pool<\/span><\/td><td>3<\/td><td>12<\/td>/, `${session.role} sees the numbers`);
  }
  assert.match(htmlText(feedsBody({ feeds: [], session: admin })), /No queue feeds anything yet/);
  // A pool whose machines are followed: what may run now and the machines online, and the state in words when it
  // cannot be followed, escaped as everything else.
  const followed = htmlText(feedsBody({
    feeds: [
      { feeds: 'pool:finance', limit: 3, inProgress: 1, ready: 4, queues: ['payroll'], followed: true, machinesOnline: 2, mayRunNow: 2, state: 'answered' },
      { feeds: `pool:${HOSTILE}`, limit: 3, inProgress: 0, ready: 1, queues: [], followed: true, machinesOnline: null, mayRunNow: 0, state: 'unreachable', stateText: STATE_TEXTS.unreachable },
    ],
    session: viewer,
  }));
  assert.match(followed, /<code>pool:finance<\/code><br><span class="muted">Windows pool finance<\/span><\/th><td>3<\/td><td>2<\/td><td>2<\/td><td>1<\/td><td>4<\/td><td>payroll<\/td>/);
  assert.match(followed, /<\/th><td>3<\/td><td>0<br><span class="muted">RPA Control cannot be reached or did not answer in time: nothing is handed out to this pool until it answers\.<\/span><\/td><td><span class="muted">unknown<\/span><\/td>/);
  assert.match(followed, /For a Windows pool whose machines are followed, what may run now is the smaller of the runs at once and what its machines online can take now/);
  assertEscaped(followed, 'what the queues feed, followed');
  const form = htmlText(queueForm({ csrf: admin.csrf, values: { name: HOSTILE, feeds: 'browser', limit: '4' }, product: 'RPA Queue' }));
  assert.match(form, /<input id="limit" name="limit" type="number" min="1" max="10000" step="1" value="4"/);
  assertEscaped(form, 'the queue form after a refusal');
});

test('in review: why in words, the latest known reason, the deferrals beside the attempt; only an admin gets Resolve, and resolving is the admin\'s right', () => {
  assert.equal(CONSOLE_RIGHTS['items.resolve'], 'admin');
  // Every right there is: one that no page uses is not kept, so none grants anything by accident.
  assert.deepEqual(Object.keys(CONSOLE_RIGHTS).sort(), [
    'client-keys.create', 'client-keys.revoke', 'client-keys.revoke-value', 'client-keys.rotate', 'feeds.set', 'items.resolve', 'machines.approve', 'machines.release',
    'machines.revoke', 'queues.create', 'sessions.end', 'tokens.create', 'tokens.revoke', 'view',
  ]);
  assert.deepEqual(REVIEW_REASONS, {
    submitted: 'Failed after a write may have gone out', deferred: 'Deferred too often: nothing ran on its last try', lock_expired: 'Its lock ran out with no result',
  });
  const items = [
    { id: '7', reference: 'INV-7', attempt: 2, deferrals: 3, reason: 'submitted', since: '2026-12-03T10:00:00.000Z' },
    { id: '8', reference: null, attempt: 1, deferrals: 0, reason: 'lock_expired', since: '2026-12-03T10:05:00.000Z' },
    { id: '9', reference: 'INV-9', attempt: 0, deferrals: 30, reason: 'deferred', since: '2026-12-03T10:10:00.000Z' },
  ];
  const body = (session) => htmlText(reviewBody({ queue: { name: 'invoices' }, items, total: 3, query: firstPage, session }));
  for (const session of [viewer, operator]) {
    assert.doesNotMatch(body(session), /\/resolve|>Actions<|method="post"/, session.role);
    assert.match(body(session), /resolving an item needs the admin role/);
  }
  const a = body(admin);
  assert.match(a, /<th scope="col">Attempt<\/th><th scope="col">Deferrals<\/th><th scope="col">Why<\/th>/);
  assert.match(a, /<th scope="row"><code>7<\/code><\/th><td>INV-7<\/td><td>2<\/td><td>3<\/td><td>Failed after a write may have gone out<\/td><td><time datetime="2026-12-03T10:00:00.000Z">/);
  assert.match(a, /<th scope="row"><code>8<\/code><\/th><td><span class="muted">none<\/span><\/td><td>1<\/td><td>0<\/td><td>Its lock ran out with no result<\/td>/);
  assert.match(a, /<th scope="row"><code>9<\/code><\/th><td>INV-9<\/td><td>0<\/td><td>30<\/td><td>Deferred too often: nothing ran on its last try<\/td>/);
  assert.match(a, /<a href="\/console\/items\/7\/resolve">Resolve<span class="visually-hidden"> item 7<\/span><\/a>/);
  assert.match(a, /The reason is the latest known one/);
  assert.doesNotMatch(a, /method="post"/, 'the list changes nothing: Resolve opens a page first');
});

test('the resolve page says what each choice does, and warns that running the item again may repeat the write', () => {
  const submitted = { id: '7', queue: 'invoices', reference: 'INV-7', attempt: 2, deferrals: 3, reason: 'submitted', since: '2026-12-03T10:00:00.000Z' };
  const [again, done, failed] = resolveChoices(submitted).map(([to, label, text]) => [to, label, htmlText(text)]);
  assert.deepEqual([again[0], again[1], done[0], done[1], failed[0], failed[1]], ['new', 'Run it again', 'done', 'Mark it done', 'failed', 'Mark it failed']);
  assert.match(again[2], /as attempt 3\. <strong>The run said a write may have gone out, so running the item again may do that write twice\.<\/strong>/);
  assert.match(done[2], /Nothing runs it again/);
  assert.match(failed[2], /Nothing runs it again, and it counts as a system failure/);
  const page = htmlText(resolveBody(submitted, { csrf: admin.csrf, retentionDays: 30 }));
  assert.match(page, /The run reported a system failure after a write may have gone out/);
  assert.match(page, /<dt>Attempt<\/dt><dd>2<\/dd><dt>Deferrals<\/dt><dd>3<\/dd><dt>Why<\/dt>/);
  assert.match(page, /may hold the change already\. Check the target system first, then choose\./);
  for (const to of ['new', 'done', 'failed']) {
    assert.match(page, new RegExp(`<form class="inline" method="post" action="/console/items/7/resolve"><input type="hidden" name="csrf" value="${admin.csrf}"><input type="hidden" name="to" value="${to}"><button type="submit"[^>]* aria-describedby="choice-${to}">`), to);
  }
  // Running again an item that may have written something is the dangerous choice, and styled so.
  const runAgain = (danger) => new RegExp(`<input type="hidden" name="to" value="new"><button type="submit"${danger ? ' class="danger"' : ''} aria-describedby="choice-new">Run it again</button>`);
  assert.match(page, runAgain(true));
  assert.match(page, /deleted after the queue's retention time \(30 days\)/);
  assert.match(page, /<a href="\/console\/queues\/review\?queue=invoices">Cancel<\/a>/);
  const expired = htmlText(resolveBody({ ...submitted, reason: 'lock_expired' }, { csrf: admin.csrf, retentionDays: 1 }));
  assert.match(expired, /The run's result is unknown: it may have done all, part or none of its work/);
  assert.match(expired, /<strong>The run's result is unknown, so running the item again may repeat work it did\.<\/strong>/);
  assert.doesNotMatch(expired, /write twice/);
  assert.match(expired, /Check the target system first, then choose\./);
  assert.match(expired, runAgain(true));
  // Deferred too often: nothing ran on its last try, so there is nothing to check first, and no warning.
  const deferred = { ...submitted, attempt: 0, deferrals: 30, reason: 'deferred' };
  const late = htmlText(resolveBody(deferred, { csrf: admin.csrf, retentionDays: 1 }));
  assert.match(late, /<dt>Attempt<\/dt><dd>0<\/dd><dt>Deferrals<\/dt><dd>30<\/dd><dt>Why<\/dt><dd>Deferred too often: nothing ran on its last try<\/dd>/);
  assert.match(late, /Its workflow deferred it 30 times because no machine or browser session was free, and then gave up\. Nothing ran on its last try, so there is nothing to check in the target system first\. Run it again once a machine or browser session is free\./);
  assert.doesNotMatch(late, /Check the target system first|write twice|<strong>/);
  // Nothing ran on its last try: running it again is the safe choice, with no danger style.
  assert.match(late, runAgain(false));
  assert.doesNotMatch(late, /class="danger"/);
  assert.match(htmlText(resolveChoices(deferred)[0][2]), /as attempt 1\. Nothing ran on its last try, and it may be deferred as often again\./);
  assert.match(htmlText(resolveBody({ ...deferred, deferrals: 1 }, { csrf: admin.csrf, retentionDays: 1 })), /deferred it 1 time because/);
  assert.match(STYLESHEET, /ul\.choices\{/);
});

// ---- With a database

/**
 * A replica's leadership that leads, with checked writes that a test can turn off (a replica that stopped leading
 * meanwhile: every transaction is refused with not_leader); reads and single statements pass.
 */
function switchableLeader(pool, state) {
  const fenced = {
    query: (...args) => pool.query(...args),
    async connect() {
      const client = await pool.connect();
      return {
        query: (text, values) => (state.fenced && /^\s*BEGIN/i.test(text) ? Promise.reject(new NotLeaderError()) : client.query(text, values)),
        release: (err) => client.release(err),
      };
    },
  };
  return { ...soleReplica(pool), fenced };
}

/**
 * The service on a fresh database with the queues `invoices` and a hostile name, a client key for `invoices`, and
 * helpers: add, claim and complete items on the service listener, sign in to the console, read events.
 */
async function withQueuePages(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await makeQueues(pool, ['invoices', HOSTILE]);
    const key = (await createClientKey(pool, { name: 'n8n', queues: ['invoices'], by: ADMIN_KEY_ACTOR })).secret;
    const mem = memoryLog();
    const state = { fenced: false };
    const control = createControl({ config: config(), pool, log: mem.log, deliverAudit: false, leader: switchableLeader(pool, state) });
    await control.listen(LOOPBACK);
    const service = control.address('service');
    const base = control.address('admin');
    const call = async (path, body) => {
      const res = await fetch(`${service}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      return JSON.parse(text);
    };
    const add = async (items) => (await call('/v1/queues/invoices/items', { items })).added.map((a) => a.id);
    const claim = async (body = {}) => (await call('/v1/queues/invoices/next', { max: 10, waitMs: 0, lockSeconds: 600, watcher: 'w1', limit: 100, ...body })).items;
    const complete = (item, body) => call(`/v1/items/${item.id}/complete`, { lockToken: item.lockToken, ...body });
    const signedIn = (role, subject = `${role}-1`, name = role[0].toUpperCase() + role.slice(1)) => createSession(pool, { subject, name, role, issuer: 'https://idp.example.com/realm' });
    const events = async (kind) => (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = $1 ORDER BY seq", [kind])).rows.map((r) => r.event);
    const status = async (id) => (await pool.query('SELECT status FROM items WHERE id = $1', [id])).rows[0]?.status;
    try {
      await fn({ base, pool, mem, control, state, add, claim, complete, call, signedIn, events, status });
    } finally {
      await control.close(0);
    }
  });
}

/**
 * Two items in review of `invoices`, with the marker in their payloads, results and error texts: one whose run
 * reported a system failure after a write (submitted), one whose lock ran out (lock_expired). Their claims' tokens too.
 */
async function twoInReview({ add, claim, complete, pool, control }) {
  await add([{ reference: 'INV-1', payload: { m: MARKER } }, { reference: 'INV-2', payload: { m: MARKER } }]);
  const [a, b] = await claim();
  await complete(a, { outcome: 'system', submitted: true, error: MARKER, result: { m: MARKER } });
  await pool.query("UPDATE items SET locked_until = now() - interval '1 second' WHERE id = $1", [b.id]);
  await control.queues.sweep();
  return { submitted: a, expired: b, tokens: [a.lockToken, b.lockToken] };
}

const withSession = (session, init = {}) => ({ ...init, headers: { cookie: `${SESSION_COOKIE}=${session}`, ...(init.headers ?? {}) } });
const page = (base, path, session) => get(base, path, session === undefined ? {} : withSession(session));
/** A POST of a console form: the session's CSRF token unless csrf is given (null: none). */
function post(base, path, session, fields = {}, { csrf = session === undefined ? null : csrfToken(session) } = {}) {
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...(csrf === null ? {} : { csrf }), ...fields }).toString(),
  };
  return get(base, path, session === undefined ? init : withSession(session, init));
}
const until = async (check, ms, what) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`${what} did not happen within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

function assertPage(r, status, where) {
  assert.equal(r.status, status, `${where}: ${r.body.slice(0, 400)}`);
  for (const [name, value] of Object.entries(CONSOLE_HEADERS)) assert.equal(r.headers.get(name), value, `${where}: ${name}`);
  assert.match(r.body, /<main>/, `${where}: a main landmark`);
}

test('queues: the counts per status and the oldest ready item, 100 to a page by name, search, the page number bounded', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueuePages(async ({ base, pool, add, claim, signedIn }) => {
    await add([{ payload: {} }, { payload: {} }, { payload: {} }, { payload: {}, deferUntil: new Date(Date.now() + 3_600_000).toISOString() }]);
    await claim({ max: 1 });
    await pool.query("UPDATE items SET created_at = now() - interval '3 hours' WHERE queue = 'invoices' AND status = 'new' AND id = (SELECT min(id) FROM items WHERE queue = 'invoices' AND status = 'new')");
    // More done items than the count shows exactly.
    await pool.query("INSERT INTO items (queue, status, attempts) SELECT 'invoices', 'done', 1 FROM generate_series(1, $1::int)", [COUNT_CAP + 5]);
    const v = await signedIn('viewer');
    const list = await page(base, '/console/queues', v);
    assertPage(list, 200, 'the list');
    assert.match(list.body, /<h1>Queues \(2\)<\/h1>/);
    assert.match(list.body, /<th scope="row">invoices<\/th><td>2<\/td><td>3 h ago<br>.*?<\/td><td>1<\/td><td>1<\/td><td>0<\/td><td>10,000\+<\/td><td>0<\/td>/);
    assertEscaped(list.body, 'a queue named with markup');
    assert.match(list.body, /<a href="\/console\/queues" aria-current="page">Queues<\/a>/, 'in the navigation');
    assert.match((await page(base, '/console', v)).body, /<a href="\/console\/queues">Queues<\/a>: the work queues/, 'on the first page');
    // 150 more queues: two pages; a search by the start of the name, without regard to case.
    await pool.query("INSERT INTO queues (name, target) SELECT 'q-' || lpad(g::text, 3, '0'), 'browser' FROM generate_series(1, 150) g");
    const first = await page(base, '/console/queues', v);
    assert.match(first.body, /<h1>Queues \(152\)<\/h1>/);
    // Each page has the one row of what the queues feed (browser) above its queues.
    assert.equal((first.body.match(/<tr>\n<th scope="row">/g) ?? []).length, PAGE_SIZE + 1);
    assert.match(first.body, /Showing 1 to 100 of 152\. Page 1 of 2\./);
    assert.equal(((await page(base, '/console/queues?page=2', v)).body.match(/<tr>\n<th scope="row">/g) ?? []).length, 52 + 1);
    assert.match((await page(base, '/console/queues?q=Q-1', v)).body, /<h1>Queues \(51\)<\/h1>/);
    assert.match((await page(base, '/console/queues?q=q_', v)).body, /<h1>Queues \(0\)<\/h1>/, '_ is no wildcard');
    const past = await page(base, '/console/queues?page=9', v);
    assertPage(past, 200, 'a page past the last');
    assert.match(past.body, /<h1>Queues \(152\)<\/h1>[\s\S]*Page 9 is past the last page, 2\./, 'the total holds on a page with no queue');
    for (const bad of ['page=10001', 'page=0', 'page=x', 'q=%3Cx%3E', 'q=a&q=b']) assertPage(await page(base, `/console/queues?${bad}`, v), 400, bad);
    // Signed out: the list sends the browser to sign in.
    const out = await page(base, '/console/queues');
    assert.equal(out.status, 303);
    assert.match(out.headers.get('location'), /^\/console\/login\?return=%2Fconsole%2Fqueues/);
  });
});

test('queues: a queue\'s items in review with why (a deferred one too) and since when; no payload, result, error text or lock token on any page', { skip: dbSkip, timeout: 60_000 }, async (t) => {
  await withQueuePages(async (env) => {
    const { base, pool, signedIn } = env;
    const { submitted, expired, tokens } = await twoInReview(env);
    // A third, deferred 30 times before its workflow's defer sent it to review (outcome deferred, its attempt given back).
    const deferred = (await pool.query("INSERT INTO items (queue, reference, status, attempts, deferrals, outcome) VALUES ('invoices', 'INV-3', 'review', 0, 30, 'deferred') RETURNING id::text AS id")).rows[0];
    // An item of the hostile queue, in review, with a hostile reference (written directly: the add route refuses it).
    const hostile = (await pool.query("INSERT INTO items (queue, reference, status, attempts, outcome, failure_kind, payload) VALUES ($1, $1, 'review', 1, 'system', 'system', $2) RETURNING id::text AS id", [HOSTILE, JSON.stringify({ m: MARKER })])).rows[0].id;
    const v = await signedIn('viewer');
    const a = await signedIn('admin');
    const list = await page(base, '/console/queues', v);
    assert.match(list.body, /<a href="\/console\/queues\/review\?queue=invoices">3<span/);
    const review = await page(base, '/console/queues/review?queue=INVOICES', v);
    assertPage(review, 200, 'in review, the name without regard to case');
    assert.match(review.body, /<h1>In review in invoices \(3\)<\/h1>/);
    assert.match(review.body, new RegExp(`<code>${submitted.id}</code></th><td>INV-1</td><td>1</td><td>0</td><td>Failed after a write may have gone out</td><td><time`));
    assert.match(review.body, new RegExp(`<code>${expired.id}</code></th><td>INV-2</td><td>1</td><td>0</td><td>Its lock ran out with no result</td><td><time`));
    assert.match(review.body, new RegExp(`<code>${deferred.id}</code></th><td>INV-3</td><td>0</td><td>30</td><td>Deferred too often: nothing ran on its last try</td><td><time`));
    assert.doesNotMatch(review.body, /\/resolve/, 'no Resolve for a viewer');
    const forAdmin = await page(base, '/console/queues/review?queue=invoices', a);
    assert.match(forAdmin.body, new RegExp(`<a href="/console/items/${submitted.id}/resolve">Resolve`));
    const hostileReview = await page(base, `/console/queues/review?${new URLSearchParams({ queue: HOSTILE })}`, a);
    assertPage(hostileReview, 200, 'the hostile queue');
    assertEscaped(hostileReview.body, 'a hostile queue and reference');
    const confirm = await page(base, `/console/items/${hostile}/resolve`, a);
    assertEscaped(confirm.body, 'the resolve page of a hostile item');
    const confirmSubmitted = await page(base, `/console/items/${submitted.id}/resolve`, a);
    assert.match(confirmSubmitted.body, /<dt>Attempt<\/dt><dd>1<\/dd><dt>Deferrals<\/dt><dd>0<\/dd>/);
    const confirmDeferred = await page(base, `/console/items/${deferred.id}/resolve`, a);
    assert.match(confirmDeferred.body, /<dt>Attempt<\/dt><dd>0<\/dd><dt>Deferrals<\/dt><dd>30<\/dd><dt>Why<\/dt><dd>Deferred too often: nothing ran on its last try<\/dd>/);
    assert.match(confirmDeferred.body, /there is nothing to check in the target system first/);
    for (const [where, r] of [['list', list], ['review', review], ['review (admin)', forAdmin], ['hostile', hostileReview], ['confirm', confirm],
      ['confirm (submitted)', confirmSubmitted], ['confirm (deferred)', confirmDeferred], ['confirm (expired)', await page(base, `/console/items/${expired.id}/resolve`, a)]]) {
      assert.ok(!r.body.includes(MARKER), `${where}: no payload, result or error text`);
      for (const token of tokens) assert.ok(!r.body.includes(token), `${where}: no lock token`);
    }
    // Other refusals: no such queue, no queue named, two names, a name longer than a queue's.
    for (const q of ['queue=nope', '', 'queue=invoices&queue=invoices', `queue=${'a'.repeat(129)}`]) assertPage(await page(base, `/console/queues/review?${q}`, v), 404, q);
    assertPage(await page(base, '/console/queues/review?queue=invoices&page=10001', v), 400, 'the page bounded');
    t.diagnostic(`review page: ${review.body.length} bytes`);
  });
});

test('queues: resolve is an admin\'s, after the page that says what each choice does; refused by role, signed out and without CSRF; the event names the person', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueuePages(async (env) => {
    const { base, pool, mem, control, call, signedIn, events, status } = env;
    const { submitted, expired, tokens } = await twoInReview(env);
    const v = await signedIn('viewer');
    const o = await signedIn('operator');
    const a = await signedIn('admin', 'adm-1', 'Ada <admin>');
    const path = `/console/items/${submitted.id}/resolve`;
    // Signed out: the page sends the browser to sign in; the POST is refused.
    assert.equal((await page(base, path)).status, 303);
    assertPage(await post(base, path, undefined, { to: 'new' }), 401, 'a signed-out POST');
    // A viewer and an operator: neither the page nor the POST.
    assertPage(await page(base, path, v), 403, 'a viewer opens the page');
    assertPage(await post(base, path, v, { to: 'new' }), 403, 'a viewer resolves');
    assertPage(await page(base, path, o), 403, 'an operator opens the page');
    assertPage(await post(base, path, o, { to: 'done' }), 403, 'an operator resolves');
    // An admin without the CSRF token, with a wrong one, or with no choice.
    assertPage(await post(base, path, a, { to: 'new' }, { csrf: null }), 403, 'no CSRF token');
    assertPage(await post(base, path, a, { to: 'new' }, { csrf: 'x'.repeat(43) }), 403, 'a wrong CSRF token');
    for (const fields of [{}, { to: 'later' }, { to: 'review' }]) assertPage(await post(base, path, a, fields), 400, JSON.stringify(fields));
    assert.equal(await status(submitted.id), 'review', 'nothing changed');
    assert.deepEqual(await events('queue.item.resolve'), []);
    const refusals = await until(async () => {
      const found = await events('console.refused');
      return found.length >= 6 && found;
    }, 5000, 'the refusal events');
    assert.deepEqual(new Set(refusals.map((e) => e.reason)), new Set(['role', 'csrf']));
    assert.ok(refusals.filter((e) => e.reason === 'role').every((e) => e.need === 'admin'));

    // The page says what each choice does; it changes nothing.
    const confirm = await page(base, path, a);
    assertPage(confirm, 200, 'the resolve page');
    assert.match(confirm.body, /<h1>Resolve item \d+\?<\/h1>/);
    assert.match(confirm.body, /may do that write twice/);
    assert.match((await page(base, `/console/items/${expired.id}/resolve`, a)).body, /The run's result is unknown/);
    assert.equal(await status(submitted.id), 'review');

    // Run it again: a claim waiting on the queue is woken and gets it, as attempt 2.
    const waiting = call('/v1/queues/invoices/next', { max: 1, waitMs: 10_000, lockSeconds: 60, watcher: 'w2', limit: 1 });
    await until(() => control.queues.waiting === 1, 5000, 'the claim waits');
    const t0 = Date.now();
    const resolved = await post(base, path, a, { to: 'new' });
    assertPage(resolved, 200, 'an admin resolves to new');
    assert.match(resolved.body, new RegExp(`Item ${submitted.id} \\(INV-1\\) of invoices is ready again`));
    const woken = await waiting;
    assert.deepEqual(woken.items.map((i) => [i.id, i.attempt]), [[submitted.id, 2]]);
    assert.ok(Date.now() - t0 < 5000, 'woken, not timed out');
    const [event] = await events('queue.item.resolve');
    assert.deepEqual(
      [event.actor, event.user, event.via, event.queue, event.item, event.from, event.to, event.attempt, event.reason],
      ['user:adm-1', { subject: 'adm-1', name: 'Ada <admin>', role: 'admin' }, 'console', 'invoices', { id: submitted.id, reference: 'INV-1' }, 'review', 'new', 1, 'console'],
    );
    // The same form again: decided already, nothing changed, no second event.
    const again = await post(base, path, a, { to: 'done' });
    assertPage(again, 409, 'a second POST');
    assert.match(again.body, /is in progress now, not in review: it was decided already, so nothing was changed/);
    assert.equal((await events('queue.item.resolve')).length, 1);
    assertPage(await page(base, path, a), 409, 'its page, decided already');
    // Done and failed; failed keeps the item's failure kind, else system.
    assertPage(await post(base, `/console/items/${expired.id}/resolve`, a, { to: 'failed' }), 200, 'to failed');
    assert.deepEqual((await pool.query('SELECT status, failure_kind FROM items WHERE id = $1', [expired.id])).rows[0], { status: 'failed', failure_kind: 'system' });
    const third = (await pool.query("INSERT INTO items (queue, status, attempts, outcome, failure_kind) VALUES ('invoices', 'review', 1, 'system', 'system') RETURNING id::text AS id")).rows[0].id;
    assertPage(await post(base, `/console/items/${third}/resolve`, a, { to: 'done' }), 200, 'to done');
    assert.deepEqual((await pool.query('SELECT status, failure_kind FROM items WHERE id = $1', [third])).rows[0], { status: 'done', failure_kind: null });
    assert.deepEqual((await events('queue.item.resolve')).map((e) => [e.to, e.reason, e.actor]), [['new', 'console', 'user:adm-1'], ['failed', 'console', 'user:adm-1'], ['done', 'console', 'user:adm-1']]);
    // No such item.
    for (const id of ['999999', '0', '01', '9'.repeat(20)]) {
      assertPage(await page(base, `/console/items/${id}/resolve`, a), 404, `the page of ${id}`);
      assertPage(await post(base, `/console/items/${id}/resolve`, a, { to: 'done' }), 404, `a POST to ${id}`);
    }
    // Nothing of an item's business data or its lock token in an audit event or a log line.
    const outbox = (await pool.query('SELECT event::text AS text FROM audit_outbox')).rows.map((r) => r.text).join('\n');
    for (const [where, text] of [['the audit events', outbox], ['the log', mem.text()]]) {
      assert.ok(!text.includes(MARKER), `${where}: no payload, result or error text`);
      for (const token of tokens) assert.ok(!text.includes(token), `${where}: no lock token`);
    }
    assert.ok(mem.entries().some((e) => e.msg === 'queue item resolved' && e.via === 'console' && e.to === 'new'), 'the resolve is logged');
  });
});

test('queues: a queue made on the console writes queue.create with the person, the queue and what it feeds, in the transaction that made it', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueuePages(async ({ base, pool, signedIn, events }) => {
    const o = await signedIn('operator');
    const a = await signedIn('admin', 'adm-1', 'Ada');
    const queueNames = async () => (await pool.query('SELECT name FROM queues ORDER BY name')).rows.map((r) => r.name);
    const before = await queueNames();
    // Refused: by role, without CSRF, a name that is taken, a new thing fed without its limit. No queue, no event.
    assertPage(await post(base, '/console/queues', o, { name: 'orders', feeds: 'browser' }), 403, 'an operator');
    assertPage(await post(base, '/console/queues', a, { name: 'orders', feeds: 'browser' }, { csrf: null }), 403, 'no CSRF token');
    assertPage(await post(base, '/console/queues', a, { name: 'INVOICES', feeds: 'browser' }), 409, 'a name that is taken');
    assertPage(await post(base, '/console/queues', a, { name: 'payroll', feeds: 'pool:Finance' }), 400, 'no limit for a new thing fed');
    assert.deepEqual(await queueNames(), before);
    assert.deepEqual(await events('queue.create'), []);
    // Made: a queue of a thing fed that exists, and one whose thing fed is new (its first limit just before it).
    assertPage(await post(base, '/console/queues', a, { name: 'orders', feeds: 'browser' }), 201, 'orders');
    assertPage(await post(base, '/console/queues', a, { name: 'payroll', feeds: 'pool:Finance', limit: '2' }), 201, 'payroll');
    const created = await events('queue.create');
    const user = { subject: 'adm-1', name: 'Ada', role: 'admin' };
    assert.deepEqual(created.map((e) => [e.actor, e.queue, e.feeds, e.user, e.via]), [['user:adm-1', 'orders', 'browser', user, 'console'], ['user:adm-1', 'payroll', 'pool:Finance', user, 'console']]);
    const [first] = await events('queue.feeds.limit');
    assert.deepEqual([first.feeds, first.to, created[1].seq], ['pool:Finance', 2, first.seq + 1], 'the first limit, then the queue');
  });
});

test('client keys: ending a key or one of its values in the console ends the claims it has waiting, with 401, at once', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueuePages(async ({ base, pool, control, signedIn }) => {
    const service = control.address('service');
    const claim = (secret, watcher) => fetch(`${service}/v1/queues/invoices/next`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ max: 1, waitMs: 20_000, lockSeconds: 600, watcher, limit: 1 }),
    }).then(async (res) => ({ status: res.status, body: await res.json() }));
    const waitingFor = async (secret, watcher) => {
      const before = control.queues.waiting;
      const answer = claim(secret, watcher);
      await until(() => control.queues.waiting > before, 10_000, 'the claim waits');
      // In an object: awaiting this waits for the claim to wait, not for its answer.
      return { answer };
    };
    const unauthorized = { status: 401, body: { error: 'unauthorized', message: 'The client key is not valid.' } };
    const a = await signedIn('admin');
    // One value of a key with two.
    const two = await createClientKey(pool, { name: 'two-values', queues: ['invoices'], by: ADMIN_KEY_ACTOR });
    const next = await rotateClientKey(pool, two.id, { by: ADMIN_KEY_ACTOR });
    const { answer: oldValue } = await waitingFor(two.secret, 'w-old');
    const { answer: newValue } = await waitingFor(next.secret, 'w-new');
    let t0 = Date.now();
    const valueEnded = await post(base, `/console/client-keys/${two.id}/values/${two.values[0].id}/revoke`, a);
    assertPage(valueEnded, 200, 'a value ended');
    assert.match(valueEnded.body, /; 1 waiting claim was ended\. The other value keeps working/);
    assert.deepEqual(await oldValue, unauthorized);
    assert.ok(Date.now() - t0 < 5_000, 'ended, not timed out');
    assert.equal(control.queues.waiting, 1, 'the other value still waits');
    // The whole key.
    const one = await createClientKey(pool, { name: 'one-value', queues: ['invoices'], by: ADMIN_KEY_ACTOR });
    const { answer: waiting } = await waitingFor(one.secret, 'w-one');
    t0 = Date.now();
    const ended = await post(base, `/console/client-keys/${one.id}/revoke`, a);
    assertPage(ended, 200, 'a key ended');
    assert.match(ended.body, /; 1 waiting claim was ended\./);
    assert.deepEqual(await waiting, unauthorized);
    assert.ok(Date.now() - t0 < 5_000, 'ended, not timed out');
    control.queues.endAll();
    assert.equal((await newValue).status, 503);
  });
});

test('queues: the write goes through the leader\'s check: a replica that stopped leading meanwhile answers 503 and changes nothing', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueuePages(async (env) => {
    const { base, state, signedIn, events, status } = env;
    const { submitted } = await twoInReview(env);
    const a = await signedIn('admin');
    state.fenced = true;
    const r = await post(base, `/console/items/${submitted.id}/resolve`, a, { to: 'done' });
    assert.equal(r.status, 503, r.body);
    assert.equal(r.headers.get('retry-after'), '1');
    assert.equal(JSON.parse(r.body).error, 'not_leader');
    assert.equal(await status(submitted.id), 'review');
    assert.deepEqual(await events('queue.item.resolve'), []);
  });
});

/** The plan of a statement under enable_seqscan off: every node, flattened. */
async function planNodes(pool, { text, values }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${text}`, values);
    await client.query('COMMIT');
    const nodes = [];
    const walk = (n) => {
      nodes.push(n);
      for (const c of n.Plans ?? []) walk(c);
    };
    walk(rows[0]['QUERY PLAN'][0].Plan);
    return nodes;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

test('queues: the page\'s one statement and the review list read the items table by its index, never a scan of it', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueuePages(async ({ pool }) => {
    await pool.query("INSERT INTO items (queue, status, attempts) SELECT 'invoices', (ARRAY['new','done','failed','review'])[1 + g % 4], 1 FROM generate_series(1, 2000) g");
    await pool.query("UPDATE items SET outcome = 'system', failure_kind = 'system' WHERE status = 'review'");
    await pool.query('ANALYZE items');
    for (const [what, statement] of [
      ['the queues page', queuePageQuery({ prefix: '', limit: PAGE_SIZE, offset: 0 })],
      ['the queues page, searched', queuePageQuery({ prefix: 'inv', limit: PAGE_SIZE, offset: 0 })],
      ['the review list', reviewQuery('invoices', { limit: PAGE_SIZE, offset: 0 })],
    ]) {
      const nodes = await planNodes(pool, statement);
      const onItems = nodes.filter((n) => n['Relation Name'] === 'items');
      assert.ok(onItems.length > 0, `${what}: reads items`);
      for (const n of onItems) assert.notEqual(n['Node Type'], 'Seq Scan', `${what}: ${JSON.stringify(onItems.map((x) => [x['Node Type'], x['Index Name']]))}`);
    }
    // And the statement answers what pageQueues reads: one row per queue and status, with the total.
    const { total, queues } = await pageQueues(pool, { prefix: '', limit: PAGE_SIZE, offset: 0 });
    assert.equal(total, 2);
    assert.deepEqual(queues.find((q) => q.name === 'invoices').counts, { new: 500, deferred: 0, in_progress: 0, done: 500, failed: 500, review: 500 });
  });
});
