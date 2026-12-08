// What a work queue in RPA Queue feeds, and the limit on runs at once (targets.mjs, the claim in queues.mjs, migration
// 0017). Without a database: the share-out of free places (placesFor), the forms of feeds and limit, the refusal texts,
// the migration's range against QUEUE_TARGETS, and RPA Control's refusal of the feeds routes (409 queues_off, the body
// not read). With a database (skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set; CI's
// control-db jobs set it), through the service as it runs (createControl, items added, claimed and completed on the
// service listener): a limit shared by the queues that feed one thing, and not by those of another; claims at once on
// two replicas never hand out more than the limit; a free place goes to the queue whose next item has been ready
// longest, by priority inside a queue, so no queue starves; a queue with no claim waiting holds nothing back, but for a
// short turn after its last poll (not when its caller went away); a claim whose watcher holds its own Items at Once
// takes no part; a lower limit cancels nothing, a higher one wakes the waiting claims; a complete wakes a claim of
// another queue within a second, and so does a limit raised through the replica that does not lead; the admin API's
// and the console's refusals; the counts on items_queue_status_idx; and the metrics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { QUEUE_TARGETS } from '../protocol/limits.mjs';
import { ADMIN_KEY_ACTOR, ADMIN_MESSAGES } from '../src/admin.mjs';
import { createClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { csrfToken } from '../src/console/csrf.mjs';
import { createSession, SESSION_COOKIE } from '../src/console/session.mjs';
import { migrate } from '../src/db.mjs';
import { createLeader } from '../src/leader.mjs';
import { placesFor, TARGET_IN_PROGRESS_SQL, TARGET_NEXT_SQL } from '../src/queues.mjs';
import { ROLES } from '../src/role.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { createControl, createPool } from '../src/server.mjs';
import { FEEDS_FORMS, parseFeeds, parseLimit, TARGET_COUNTS_SQL, TARGET_TEXTS } from '../src/targets.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { get, getMetrics, LOOPBACK, memoryLog, METRICS_TOKEN_PATH, TEST_METRICS_TOKEN, TEST_PASSWORD } from './service-helpers.js';

const ADMIN_KEY = issueSecret('adminKey').secret;
const CONSOLE_URL = 'https://rpa-admin.example.com';
const ANY_TARGET = { acceptTarget: () => true };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Settings with the admin key and the console's single sign-on, read for role (RPA Queue unless given). */
function settings(role = ROLES.queue) {
  const P = role.settingsPrefix;
  const files = {
    '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`,
    '/run/secrets/admin-key': ADMIN_KEY,
    '/run/secrets/oidc-client-secret': 'a-client-secret-for-tests-only',
    [METRICS_TOKEN_PATH]: TEST_METRICS_TOKEN,
  };
  return loadConfig(
    {
      [`${P}PUBLIC_HOSTS`]: 'rpa-queue.example.com',
      [`${P}DATABASE_URL_FILE`]: '/run/secrets/db-url',
      [`${P}ADMIN_KEY_FILE`]: '/run/secrets/admin-key',
      [`${P}ADMIN_KEY_EXPIRES`]: '2999-01-01T00:00:00Z',
      [`${P}METRICS_TOKEN_FILE`]: METRICS_TOKEN_PATH,
      [`${P}OIDC_ISSUER`]: 'https://idp.example.com/realm',
      [`${P}OIDC_CLIENT_ID`]: 'rpa-console',
      [`${P}OIDC_CLIENT_SECRET_FILE`]: '/run/secrets/oidc-client-secret',
      [`${P}CONSOLE_URL`]: CONSOLE_URL,
    },
    { readFile: (path) => files[path], role },
  );
}

async function call(base, method, path, { auth = ADMIN_KEY, body, signal } = {}) {
  const headers = {};
  if (auth !== undefined) headers.Authorization = `Bearer ${auth}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

const until = async (check, ms, what) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`${what} did not happen within ${ms} ms`);
    await sleep(10);
  }
};

/** Whether a promise has settled, without waiting for it. */
async function settled(promise) {
  const mark = Symbol('pending');
  return (await Promise.race([promise.then(() => true, () => true), new Promise((r) => setImmediate(() => r(mark)))])) !== mark;
}

// ---- Without a database

test('placesFor: each free place goes to the queue whose next item has been ready longest, one at a time, each queue at most its room', () => {
  const at = (s) => new Date(Date.UTC(2026, 11, 5, 9, 0, s)).toISOString();
  const row = (queue, id, readyS, priority = 0) => ({ queue, id: String(id), priority, ready_at: at(readyS) });
  const next = [row('a', 1, 10), row('a', 2, 30), row('a', 3, 50), row('b', 4, 20), row('b', 5, 40), row('b', 6, 60)];
  const rooms = new Map([['a', 10], ['b', 10]]);
  // In order of ready time: a1 (10), b4 (20), a2 (30), b5 (40), a3 (50), b6 (60).
  assert.equal(placesFor('a', 10, 1, rooms, next), 1);
  assert.equal(placesFor('b', 10, 1, rooms, next), 0, 'the one place goes to a, whose head is older');
  assert.equal(placesFor('b', 10, 2, rooms, next), 1);
  assert.equal(placesFor('a', 10, 5, rooms, next), 3);
  assert.equal(placesFor('b', 10, 5, rooms, next), 2);
  assert.equal(placesFor('a', 2, 5, rooms, next), 2, 'stops at what the claim wants');
  // A queue takes at most its room; the place it cannot take goes on to the next.
  assert.equal(placesFor('b', 10, 2, new Map([['a', 1], ['b', 10]]), next), 1);
  assert.equal(placesFor('b', 10, 3, new Map([['a', 1], ['b', 10]]), next), 2);
  // A queue with nothing ready, or not taking part, takes nothing.
  assert.equal(placesFor('b', 10, 3, new Map([['b', 10]]), next.filter((r) => r.queue === 'a')), 0);
  assert.equal(placesFor('b', 10, 1, new Map([['b', 10]]), next), 1, 'a takes no part: b gets the place');
  // Inside a queue, priority first: a's head is its priority item, ready later than b's.
  const prio = [row('a', 1, 10), row('a', 7, 45, 5), row('b', 4, 20)];
  assert.equal(placesFor('b', 10, 1, rooms, prio), 1, 'a\'s next item (priority 5) has been ready since 45, b\'s since 20');
  assert.equal(placesFor('a', 10, 2, rooms, prio), 1);
  // The same time: the older id first.
  const tie = [row('a', 9, 10), row('b', 8, 10)];
  assert.equal(placesFor('b', 10, 1, rooms, tie), 1);
  assert.equal(placesFor('a', 10, 1, rooms, tie), 0);
  assert.equal(placesFor('a', 10, 0, rooms, next), 0, 'no free place');
});

test('what a queue feeds and the limit: their forms, the refusals in one sentence, and the migration\'s range is QUEUE_TARGETS', () => {
  assert.deepEqual(parseFeeds('browser'), { name: 'browser', kind: 'browser', pool: null });
  assert.deepEqual(parseFeeds('pool:Finance'), { name: 'pool:Finance', kind: 'pool', pool: 'Finance' });
  for (const bad of ['Browser', 'pool:', 'pool:fi nance', 'pool:-x', `pool:${'a'.repeat(64)}`, 'windows', '', undefined, 3]) assert.equal(parseFeeds(bad), undefined, String(bad));
  assert.deepEqual([parseLimit(1), parseLimit(10_000), parseLimit('25')], [1, 10_000, 25]);
  for (const bad of [0, 10_001, 2.5, -1, '0', '1e3', ' 3', '', null, undefined]) assert.equal(parseLimit(bad), undefined, String(bad));
  assert.equal(QUEUE_TARGETS.maxRunsAtOnce, 10_000);
  assert.ok(QUEUE_TARGETS.claimGraceMs >= 1_000 && QUEUE_TARGETS.claimGraceMs <= 10_000, 'a few seconds: a trigger\'s next poll');
  const sql = readFileSync(new URL('../migrations/0017_queue_targets.sql', import.meta.url), 'utf8');
  assert.match(sql, new RegExp(`CHECK \\(run_limit BETWEEN 1 AND ${QUEUE_TARGETS.maxRunsAtOnce}\\)`));
  assert.match(sql, new RegExp(`1 to\\n-- ${QUEUE_TARGETS.maxRunsAtOnce.toLocaleString('en-US')}, QUEUE_TARGETS\\.maxRunsAtOnce`));
  assert.equal(FEEDS_FORMS, 'browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control)');
  assert.equal(TARGET_TEXTS.feeds('RPA Queue'), 'feeds must be browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control): a queue in RPA Queue names what it feeds.');
  assert.equal(TARGET_TEXTS.limit, 'limit must be a whole number from 1 to 10000: the most runs at once.');
  assert.equal(TARGET_TEXTS.limitNeeded('browser', 'limit'), 'Nothing feeds browser yet, so limit must come with it: the most runs at once, a whole number from 1 to 10000.');
  assert.equal(TARGET_TEXTS.limitDiffers('browser', 4), 'browser takes 4 runs at once already: a new queue keeps that, and feeds set changes it.');
  assert.equal(TARGET_TEXTS.notFound('pool:hr'), 'Nothing feeds pool:hr yet: it gets its limit when the first queue that feeds it is made.');
  // The docs say the turn and the range as the code has them.
  const doc = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');
  for (const path of ['images/control/README.md', 'docs/reference/rpa-control-protocol.md']) {
    assert.ok(doc(path).includes(`its turn for ${QUEUE_TARGETS.claimGraceMs / 1000} seconds after its last`), `${path}: the turn`);
  }
  assert.ok(doc('images/control/README.md').includes(`(\`--limit <n>\`, 1 to ${QUEUE_TARGETS.maxRunsAtOnce.toLocaleString('en-US')})`));
  assert.ok(doc('docs/reference/monitoring.md').includes('`rpa_queue_feeds_limit`, the limit on runs at once'));
});

test('RPA Control refuses the feeds routes with 409 queues_off, whatever the body, after the key.use event', async () => {
  const pool = {
    events: [],
    async query(text, values) {
      if (/INSERT INTO audit_outbox/.test(text)) {
        pool.events.push(JSON.parse(values[2]));
        return { rows: [{ source_seq: String(pool.events.length) }] };
      }
      throw new Error('a statement other than an audit event');
    },
    connect: async () => {
      throw new Error('a transaction');
    },
    end: async () => {},
  };
  const control = createControl({ config: settings(ROLES.control), pool, log: memoryLog().log, deliverAudit: false });
  await control.listen(LOOPBACK);
  try {
    const admin = control.address('admin');
    const refused = { error: 'queues_off', message: ADMIN_MESSAGES.queues_off };
    // The body is not read: one wrong in itself is refused the same way.
    for (const [method, path, body, action] of [
      ['POST', '/v1/admin/feeds', { feeds: 'browser', limit: 2 }, 'feeds.set'],
      ['POST', '/v1/admin/feeds', { feeds: 'windows', limit: 2 }, 'feeds.set'],
      ['POST', '/v1/admin/feeds', { feeds: 'browser', limit: 0 }, 'feeds.set'],
      ['GET', '/v1/admin/feeds', undefined, 'feeds.list'],
      ['POST', '/v1/admin/queues', { name: 'invoices', feeds: 'browser', limit: 2 }, 'queues.create'],
    ]) {
      const before = pool.events.length;
      const r = await call(admin, method, path, { body });
      assert.deepEqual([r.status, r.json], [409, refused], `${method} ${path} ${JSON.stringify(body)}`);
      assert.deepEqual(pool.events.slice(before).map((e) => [e.event, e.action]), [['key.use', action]], `${method} ${path}: its key.use event`);
    }
  } finally {
    await control.close(0);
  }
});

// ---- With a database

/** A pool on the test's database. */
function poolFor(name, max) {
  const u = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
  u.pathname = `/${name}`;
  return createPool({ connectionString: u.toString(), poolMax: max }, { log: memoryLog().log });
}

/** The helpers of one replica: the admin API, and the service with the client key. */
function helpersOf(control, key) {
  const service = control.address('service');
  const admin = control.address('admin');
  const svc = async (path, body, signal) => {
    const r = await call(service, 'POST', path, { auth: key, body, signal });
    assert.equal(r.status, 200, `${path}: ${r.text}`);
    return r.json;
  };
  return {
    control,
    service,
    admin,
    adminCall: (method, path, body) => call(admin, method, path, { body }),
    add: async (queue, items) => (await svc(`/v1/queues/${queue}/items`, { items })).added.map((a) => a.id),
    claim: async (queue, { max = 10, waitMs = 0, watcher = 'w1', limit = 100, signal } = {}) =>
      (await svc(`/v1/queues/${queue}/next`, { max, waitMs, lockSeconds: 600, watcher, limit }, signal)).items,
    complete: (item) => svc(`/v1/items/${item.id}/complete`, { lockToken: item.lockToken, outcome: 'done' }),
    takingPart: (target = 'browser') => control.queues.takingPart(target),
  };
}

/**
 * RPA Queue on a fresh database, `replicas` of it leading at once (each on its own pool: what two replicas on one
 * database do while a takeover is under way), the queues made through the admin API ([name, feeds, limit?]), and a
 * client key for all of them.
 */
async function withQueues(queues, fn, { replicas = 1, claimGraceMs = 100 } = {}) {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role: ROLES.queue });
    const made = [];
    try {
      for (let i = 0; i < replicas; i++) {
        const p = poolFor(name, 4);
        const control = createControl({ config: settings(), pool: p, log: memoryLog().log, deliverAudit: false, metrics: { cacheMs: 0 }, queues: { claimGraceMs } });
        made.push({ control, pool: p });
        await control.listen(LOOPBACK);
      }
      const first = made[0].control.address('admin');
      for (const [queue, feeds, limit] of queues) {
        const r = await call(first, 'POST', '/v1/admin/queues', { body: { name: queue, feeds, ...(limit === undefined ? {} : { limit }) } });
        assert.equal(r.status, 201, r.text);
      }
      const key = queues.length === 0 ? undefined : (await createClientKey(pool, { name: 'n8n', queues: queues.map(([q]) => q), by: ADMIN_KEY_ACTOR })).secret;
      const inProgress = async (target = 'browser') =>
        (await pool.query("SELECT count(*)::int AS n FROM items i JOIN queues q ON q.name = i.queue WHERE q.target = $1 AND i.status = 'in_progress'", [target])).rows[0].n;
      const readyAgo = (id, seconds) => pool.query('UPDATE items SET ready_at = now() - make_interval(secs => $2) WHERE id = $1', [id, seconds]);
      const sides = made.map((m) => helpersOf(m.control, key));
      await fn({ ...sides[0], replicas: sides, pool, inProgress, readyAgo, key });
    } finally {
      for (const m of made) {
        await m.control.close(0);
        await m.pool.end();
      }
    }
  });
}

test('a limit is shared by every queue that feeds one thing, and not by the queues of another', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueues([['invoices', 'browser', 3], ['orders', 'browser'], ['payroll', 'pool:finance', 1]], async ({ adminCall, add, claim, complete, inProgress }) => {
    const listed = (await adminCall('GET', '/v1/admin/queues')).json.queues;
    assert.deepEqual(listed.map((q) => [q.name, q.feeds]), [['invoices', 'browser'], ['orders', 'browser'], ['payroll', 'pool:finance']]);
    await add('orders', [{ payload: {} }, { payload: {} }, { payload: {} }]);
    await add('invoices', [{ payload: {} }, { payload: {} }, { payload: {} }, { payload: {} }, { payload: {} }]);
    // orders has no claim waiting: invoices takes every place.
    const first = await claim('invoices');
    assert.equal(first.length, 3, 'the limit, not the 5 ready nor the claim\'s 10');
    assert.equal(await inProgress(), 3);
    assert.deepEqual(await claim('orders'), [], 'the limit is reached across both queues');
    await complete(first[0]);
    const freed = await claim('orders');
    assert.equal(freed.length, 1, 'the place a complete freed; orders\' items have been ready longer');
    assert.equal(await inProgress(), 3);
    // Another thing fed has its own limit, whatever the browser service's holds.
    await add('payroll', [{ payload: {} }, { payload: {} }]);
    assert.equal((await claim('payroll')).length, 1);
    assert.equal(await inProgress('pool:finance'), 1);
    const feeds = (await adminCall('GET', '/v1/admin/feeds')).json.feeds;
    assert.deepEqual(feeds.map((f) => [f.feeds, f.limit, f.inProgress, f.ready, f.queues]), [['browser', 3, 3, 4, ['invoices', 'orders']], ['pool:finance', 1, 1, 1, ['payroll']]]);
    assert.equal(feeds[0].setBy, 'admin-key');
  });
});

test('claims at once on two connections and two replicas never hand out more than the limit, and the work gets done', { skip: dbSkip, timeout: 120_000 }, async () => {
  const LIMIT = 5;
  await withQueues([['q1', 'browser', LIMIT], ['q2', 'browser'], ['q3', 'browser']], async ({ replicas, add, pool, inProgress }) => {
    for (const q of ['q1', 'q2', 'q3']) await add(q, Array.from({ length: 40 }, (_, i) => ({ payload: { i } })));
    // The database's own count, read again and again while the claims run: never above the limit.
    let most = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        most = Math.max(most, await inProgress());
        await sleep(2);
      }
    })();
    const held = [];
    for (let round = 0; round < 10; round++) {
      const before = held.length;
      const claims = Array.from({ length: 12 }, (_, i) => replicas[i % 2].claim(`q${1 + (i % 3)}`, { max: 1 + (i % 4), watcher: `w${round}-${i}` }));
      // Completes at once with the claims: places freed while others are handed out.
      const done = held.splice(0, Math.ceil(held.length / 2));
      const completes = done.map((item, i) => replicas[i % 2].complete(item));
      const got = (await Promise.all(claims)).flat();
      await Promise.all(completes);
      assert.ok(got.length <= LIMIT - before + done.length, `round ${round}: ${got.length} handed out with ${before} held and ${done.length} completed`);
      held.push(...got);
      const now = await inProgress();
      assert.equal(now, held.length, `round ${round}: the count is what the claims hold`);
      assert.ok(now <= LIMIT, `round ${round}: ${now} in progress`);
    }
    sampling = false;
    await sampler;
    assert.ok(most <= LIMIT, `at most ${LIMIT} in progress at any time, seen ${most}`);
    assert.ok((await pool.query("SELECT count(*)::int AS n FROM items WHERE status = 'done'")).rows[0].n >= 5, 'the work got done');
  }, { replicas: 2, claimGraceMs: 1 });
});

test('a free place goes to the queue whose next item has been ready longest, priority first inside a queue, so no queue starves', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueues([['alpha', 'browser', 1], ['beta', 'browser'], ['gamma', 'browser']], async ({ add, claim, complete, takingPart, readyAgo }) => {
    await add('gamma', [{ payload: {} }]);
    const [g1] = await claim('gamma', { max: 1 });
    const [a1] = await add('alpha', [{ reference: 'a1', payload: {} }]);
    const [b1] = await add('beta', [{ reference: 'b1', payload: {} }]);
    const [a2] = await add('alpha', [{ reference: 'a2', payload: {}, priority: 5 }]);
    await readyAgo(a1, 30);
    await readyAgo(b1, 20);
    await readyAgo(a2, 10);
    const alpha = claim('alpha', { max: 1, waitMs: 20_000, watcher: 'wa' });
    const beta = claim('beta', { max: 1, waitMs: 20_000, watcher: 'wb' });
    await until(() => takingPart().alpha > 0 && takingPart().beta > 0, 5_000, 'both claims waiting with room');
    await complete(g1);
    // alpha's next item is a2 (priority 5), ready since 10 s ago; beta's b1 since 20 s ago.
    const gotB = await beta;
    assert.deepEqual(gotB.map((i) => i.id), [b1]);
    await sleep(100);
    assert.equal(await settled(alpha), false, 'alpha still waits: the one place is taken');
    await complete(gotB[0]);
    const gotA = await alpha;
    assert.deepEqual(gotA.map((i) => i.id), [a2], 'priority first inside a queue');

    // Both wait again: alpha's a1 (30 s) has been ready longer than beta's new b2 (5 s), so alpha goes first, then beta.
    const [b2] = await add('beta', [{ reference: 'b2', payload: {} }]);
    await readyAgo(b2, 5);
    const alpha2 = claim('alpha', { max: 1, waitMs: 20_000, watcher: 'wa' });
    const beta2 = claim('beta', { max: 1, waitMs: 20_000, watcher: 'wb' });
    await until(() => takingPart().alpha > 0 && takingPart().beta > 0, 5_000, 'both claims waiting with room');
    await complete(gotA[0]);
    const gotA2 = await alpha2;
    assert.deepEqual(gotA2.map((i) => i.id), [a1]);
    await sleep(100);
    assert.equal(await settled(beta2), false, 'beta waits its turn');
    await complete(gotA2[0]);
    assert.deepEqual((await beta2).map((i) => i.id), [b2], 'and gets it once alpha has nothing ready longer');
  });
});

test('a queue with no claim waiting holds no place back, but for a short turn after its last poll, and none when its caller went away', { skip: dbSkip, timeout: 60_000 }, async () => {
  const GRACE = 1_000;
  await withQueues([['on', 'browser', 1], ['off', 'browser']], async ({ add, claim, complete, takingPart, readyAgo, service, key }) => {
    const offIds = await add('off', [{ payload: {} }, { payload: {} }]);
    for (const id of offIds) await readyAgo(id, 60);
    await add('on', [{ payload: {} }, { payload: {} }, { payload: {} }]);
    // off's items have been ready longest, but nothing polls off (its workflow is switched off): on gets the place.
    const [first] = await claim('on', { max: 1 });
    assert.ok(first);
    assert.deepEqual(takingPart(), {}, 'nothing takes part once the claims ended');
    // off polls once and finds the place taken: its queue keeps a turn for the trigger's next poll.
    assert.deepEqual(await claim('off', { watcher: 'woff' }), []);
    assert.equal(takingPart().off, 10);
    await complete(first);
    assert.deepEqual(await claim('on', { max: 1 }), [], 'off\'s turn: its items have been ready longer');
    // off does not poll again: after the turn the place is on's.
    await until(() => takingPart().off === undefined, GRACE * 3, 'the turn ends');
    const [second] = await claim('on', { max: 1 });
    assert.ok(second, 'a switched-off workflow holds no place back');
    // A claim whose caller went away keeps no turn (second holds the place, so it waits, with room).
    const gone = new AbortController();
    const waiting = fetch(`${service}/v1/queues/off/next`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal: gone.signal,
      body: JSON.stringify({ max: 1, waitMs: 20_000, lockSeconds: 600, watcher: 'woff2', limit: 1 }),
    }).catch(() => undefined);
    await until(() => takingPart().off > 0, 5_000, 'off waits with room');
    gone.abort();
    await waiting;
    await until(() => takingPart().off === undefined, GRACE / 2, 'no turn kept for a caller that left');
  }, { claimGraceMs: GRACE });
});

test('a claim whose watcher holds its own Items at Once takes no part; its place goes to a queue that can take it', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueues([['own', 'browser', 2], ['other', 'browser']], async ({ control, add, claim, complete, takingPart, readyAgo }) => {
    for (const id of await add('own', [{ payload: {} }, { payload: {} }, { payload: {} }])) await readyAgo(id, 60);
    await add('other', [{ payload: {} }, { payload: {} }]);
    const [held] = await claim('own', { watcher: 'wo', limit: 1 });
    assert.ok(held);
    // The workflow's next poll: Items at Once 1, held already, so no room.
    const waiting = claim('own', { watcher: 'wo', limit: 1, waitMs: 20_000 });
    await until(() => control.queues.waiting === 1, 5_000, 'the claim waits');
    await sleep(200);
    assert.equal(takingPart().own, undefined, 'a claim with no room takes no part');
    // own's items have been ready longer, but own cannot take a place now: other gets it.
    const got = await claim('other', { max: 5 });
    assert.equal(got.length, 1, 'the one free place of two');
    assert.equal(await settled(waiting), false);
    // own's item done: its watcher has room, and the place it freed is its own again.
    const t0 = Date.now();
    await complete(held);
    assert.equal((await waiting).length, 1);
    assert.ok(Date.now() - t0 < 1_000, 'woken by the complete');
  });
});

test('a limit lowered below what is in progress cancels nothing; claims wait until fewer are in progress; a raised limit wakes them', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueues([['lim', 'browser', 4]], async ({ adminCall, add, claim, complete, takingPart, inProgress, pool, service, key }) => {
    await add('lim', Array.from({ length: 6 }, () => ({ payload: {} })));
    const items = await claim('lim');
    assert.equal(items.length, 4);
    const lowered = await adminCall('POST', '/v1/admin/feeds', { feeds: 'browser', limit: 2 });
    assert.equal(lowered.status, 200, lowered.text);
    assert.deepEqual([lowered.json.feeds, lowered.json.limit, lowered.json.from, lowered.json.changed, lowered.json.setBy], ['browser', 2, 4, true, 'admin-key']);
    assert.equal(await inProgress(), 4, 'nothing cancelled');
    const extended = await call(service, 'POST', `/v1/items/${items[0].id}/extend`, { auth: key, body: { lockToken: items[0].lockToken, lockSeconds: 600 } });
    assert.equal(extended.status, 200, 'its lock still works');
    assert.deepEqual(await claim('lim'), []);
    await complete(items[0]);
    await complete(items[1]);
    assert.deepEqual(await claim('lim'), [], 'two in progress: the limit');
    await complete(items[2]);
    const one = await claim('lim');
    assert.equal(one.length, 1, 'one place under the limit');
    const waiting = claim('lim', { waitMs: 20_000, watcher: 'w2' });
    await until(() => takingPart().lim > 0, 5_000, 'the claim waits with room');
    const t0 = Date.now();
    const raised = await adminCall('POST', '/v1/admin/feeds', { feeds: 'browser', limit: 5 });
    assert.deepEqual([raised.status, raised.json.from, raised.json.limit], [200, 2, 5]);
    assert.equal((await waiting).length, 1, 'the one item left');
    assert.ok(Date.now() - t0 < 1_000, 'woken by the raised limit');
    // The same limit again changes nothing and writes nothing.
    const same = await adminCall('POST', '/v1/admin/feeds', { feeds: 'browser', limit: 5 });
    assert.deepEqual([same.status, same.json.changed], [200, false]);
    const events = (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'queue.feeds.limit' ORDER BY seq")).rows.map((r) => r.event);
    // The first limit (with the queue that made browser: no from), then the two changes.
    assert.deepEqual(events.map((e) => [e.actor, e.feeds, e.from, e.to]), [['admin-key', 'browser', undefined, 4], ['admin-key', 'browser', 4, 2], ['admin-key', 'browser', 2, 5]]);
    assert.equal('from' in events[0], false);
    // Refused: what nothing feeds, a feeds or limit that is not one.
    const unknown = await adminCall('POST', '/v1/admin/feeds', { feeds: 'pool:hr', limit: 2 });
    assert.deepEqual([unknown.status, unknown.json.error, unknown.json.message], [404, 'not_found', TARGET_TEXTS.notFound('pool:hr')]);
    for (const body of [{ feeds: 'Browser', limit: 2 }, { feeds: 'browser', limit: 0 }, { feeds: 'browser', limit: 10_001 }, { feeds: 'browser', limit: '3' }, { feeds: 'browser' }]) {
      const r = await adminCall('POST', '/v1/admin/feeds', body);
      assert.deepEqual([r.status, r.json.error], [400, 'invalid_message'], JSON.stringify(body));
    }
  });
});

test('a complete wakes a waiting claim of another queue of the same thing fed within a second', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueues([['first', 'browser', 1], ['second', 'browser']], async ({ add, claim, complete, takingPart }) => {
    await add('first', [{ payload: {} }]);
    await add('second', [{ payload: {} }]);
    const [held] = await claim('first', { max: 1 });
    const waiting = claim('second', { waitMs: 20_000 });
    await until(() => takingPart().second > 0, 5_000, 'the claim waits with room');
    const t0 = Date.now();
    await complete(held);
    assert.equal((await waiting).length, 1);
    assert.ok(Date.now() - t0 < 1_000, `woken in ${Date.now() - t0} ms`);
  });
});

test('two replicas: a limit raised through the one that does not lead wakes the claims waiting on the one that leads, within a second', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role: ROLES.queue });
    const made = [];
    const one = async (label) => {
      const p = poolFor(name, 3);
      const l = poolFor(name, 1);
      let address = null;
      const leader = createLeader({ pool: p, leasePool: l, log: memoryLog().log, holder: `test-host/${label}`, adminAddress: () => address });
      const control = createControl({ config: settings(), pool: p, log: memoryLog().log, leader, deliverAudit: false, forward: ANY_TARGET });
      await control.listen(LOOPBACK);
      address = control.address('admin').slice('http://'.length);
      const r = { leader, control, pools: [p, l] };
      made.push(r);
      return r;
    };
    try {
      const a = await one('a');
      const b = await one('b');
      await a.leader.tick();
      await b.leader.tick();
      assert.equal(a.leader.isLeader(), true);
      assert.equal(b.leader.isLeader(), false);
      await until(async () => (await pool.query('SELECT count(*)::int AS n FROM forward_key')).rows[0].n === 1, 5_000, 'the key between the replicas');
      const viaB = (method, path, body) => call(b.control.address('admin'), method, path, { body });
      for (const [queue, limit] of [['first', 1], ['second', undefined]]) {
        const r = await viaB('POST', '/v1/admin/queues', { name: queue, feeds: 'browser', ...(limit ? { limit } : {}) });
        assert.equal(r.status, 201, r.text);
      }
      const key = (await createClientKey(pool, { name: 'n8n', queues: ['first', 'second'], by: ADMIN_KEY_ACTOR })).secret;
      const onA = helpersOf(a.control, key);
      await onA.add('first', [{ payload: {} }]);
      await onA.add('second', [{ payload: {} }]);
      const [held] = await onA.claim('first', { max: 1 });
      assert.ok(held);
      const waiting = onA.claim('second', { waitMs: 20_000 });
      await until(() => onA.takingPart().second > 0, 5_000, 'the claim waits on the leader');
      const t0 = Date.now();
      const raised = await viaB('POST', '/v1/admin/feeds', { feeds: 'browser', limit: 2 });
      assert.equal(raised.status, 200, raised.text);
      assert.equal((await waiting).length, 1);
      assert.ok(Date.now() - t0 < 1_000, `woken in ${Date.now() - t0} ms`);
      // The replica that does not lead serves no claim and no complete: every wake happens where the claims wait.
      const refused = await call(b.control.address('service'), 'POST', `/v1/items/${held.id}/complete`, { auth: key, body: { lockToken: held.lockToken, outcome: 'done' } });
      assert.deepEqual([refused.status, refused.json.error], [503, 'not_leader']);
    } finally {
      for (const r of made) {
        r.leader.close();
        await r.control.close(0);
        for (const p of r.pools) await p.end();
      }
    }
  });
});

test('queue create in RPA Queue: what it feeds, and its refusals in one sentence; the first limit of each thing fed writes queue.feeds.limit', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueues([], async ({ adminCall, pool }) => {
    const make = (body) => adminCall('POST', '/v1/admin/queues', body);
    for (const [body, status, error, message] of [
      [{ name: 'x' }, 400, 'invalid_message', TARGET_TEXTS.feeds('RPA Queue')],
      [{ name: 'x', feeds: 'windows', limit: 2 }, 400, 'invalid_message', TARGET_TEXTS.feeds('RPA Queue')],
      [{ name: 'x', feeds: 'browser', limit: 0 }, 400, 'invalid_message', TARGET_TEXTS.limit],
      [{ name: 'x', feeds: 'browser', limit: '3' }, 400, 'invalid_message', TARGET_TEXTS.limit],
      [{ name: 'bad name', feeds: 'browser', limit: 3 }, 400, 'invalid_message', undefined],
      [{ name: 'x', feeds: 'browser' }, 400, 'limit_needed', TARGET_TEXTS.limitNeeded('browser', 'limit')],
    ]) {
      const r = await make(body);
      assert.deepEqual([r.status, r.json.error], [status, error], JSON.stringify(body));
      if (message !== undefined) assert.equal(r.json.message, message, JSON.stringify(body));
    }
    const made = await make({ name: 'x', feeds: 'browser', limit: 3 });
    assert.equal(made.status, 201, made.text);
    assert.deepEqual({ ...made.json, createdAt: undefined }, { name: 'x', createdAt: undefined, feeds: 'browser', limit: 3 });
    const differs = await make({ name: 'y', feeds: 'browser', limit: 4 });
    assert.deepEqual([differs.status, differs.json.error, differs.json.message], [409, 'limit_differs', TARGET_TEXTS.limitDiffers('browser', 3)]);
    const taken = await make({ name: 'X', feeds: 'browser' });
    assert.deepEqual([taken.status, taken.json.error], [409, 'name_taken'], 'a queue name without ASCII case');
    assert.equal((await make({ name: 'y', feeds: 'browser', limit: 3 })).status, 201, 'the same limit is no change');
    // A pool's name without ASCII case: one thing fed, as the pool is one pool.
    assert.deepEqual((await make({ name: 'p1', feeds: 'pool:Finance', limit: 2 })).json.feeds, 'pool:Finance');
    const p2 = await make({ name: 'p2', feeds: 'pool:finance' });
    assert.deepEqual([p2.status, p2.json.feeds, p2.json.limit], [201, 'pool:Finance', 2]);
    assert.deepEqual((await adminCall('GET', '/v1/admin/feeds')).json.feeds.map((f) => [f.feeds, f.limit, f.queues]), [['browser', 3, ['x', 'y']], ['pool:Finance', 2, ['p1', 'p2']]]);
    // One event for each first limit, written by the queue that made the thing fed; the second queue of each, and every
    // refused request, wrote none.
    const firsts = (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'queue.feeds.limit' ORDER BY seq")).rows.map((r) => r.event);
    assert.deepEqual(firsts.map((e) => [e.actor, e.feeds, e.to, 'from' in e]), [['admin-key', 'browser', 3, false], ['admin-key', 'pool:Finance', 2, false]]);
    // Every queue made writes queue.create with who made it, the queue and what it feeds, the second of a thing fed
    // too; a refused request writes none. A first limit comes just before the queue's own event.
    const created = (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'queue.create' ORDER BY seq")).rows.map((r) => r.event);
    assert.deepEqual(created.map((e) => [e.actor, e.queue, e.feeds]), [['admin-key', 'x', 'browser'], ['admin-key', 'y', 'browser'], ['admin-key', 'p1', 'pool:Finance'], ['admin-key', 'p2', 'pool:Finance']]);
    assert.equal(created[0].seq, firsts[0].seq + 1, 'the first limit, then the queue');
    assert.equal(created[2].seq, firsts[1].seq + 1);
    assert.ok(created.every((e) => e.user === undefined && e.via === undefined), 'with the admin key: no user');
  });
});

/** The plan of a statement under enable_seqscan off, after `before` (in the same transaction, rolled back): every node. */
async function planNodes(pool, text, values, before = []) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const s of before) await client.query(s);
    await client.query('SET LOCAL enable_seqscan = off');
    const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${text}`, values);
    const nodes = [];
    const walk = (n) => {
      nodes.push(n);
      for (const c of n.Plans ?? []) walk(c);
    };
    walk(rows[0]['QUERY PLAN'][0].Plan);
    return nodes;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

test('the counts a claim and the lists read are on items_queue_status_idx, never a scan of the items table', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueues([['q1', 'browser', 5], ['q2', 'browser'], ['q3', 'pool:finance', 1]], async ({ pool }) => {
    // Mostly finished items, as a queue that has run a while holds; an item in progress has its lock and claimer.
    await pool.query(`INSERT INTO items (queue, status, attempts, lock_token, locked_until, claimed_by, watcher)
      SELECT q, s, 1, CASE WHEN s = 'in_progress' THEN gen_random_uuid() END, CASE WHEN s = 'in_progress' THEN now() + interval '10 minutes' END,
             CASE WHEN s = 'in_progress' THEN gen_random_uuid() END, CASE WHEN s = 'in_progress' THEN 'w' END
        FROM (SELECT (ARRAY['q1','q2','q3'])[1 + g % 3] AS q, (ARRAY['new','done','done','done','in_progress','failed'])[1 + (g / 3) % 6] AS s FROM generate_series(1, 3000) g) x`);
    await pool.query('ANALYZE items');
    const indexes = (nodes) => nodes.filter((n) => n['Relation Name'] === 'items').map((n) => [n['Node Type'], n['Index Name']]);
    // A bitmap scan names its index on the node below the one that names the table.
    const used = (nodes) => nodes.map((n) => n['Index Name']).filter((i) => i !== undefined);
    // The count under the target's lock: with the partial indexes on in_progress items gone, it is items_queue_status_idx
    // that serves it (those may serve it as well while they exist).
    const count = await planNodes(pool, TARGET_IN_PROGRESS_SQL, [['q1', 'q2']], ['DROP INDEX items_lock_expiry_idx', 'DROP INDEX items_watcher_idx']);
    assert.ok(used(count).includes('items_queue_status_idx'), JSON.stringify(used(count)));
    for (const [what, text, values] of [
      ['the count', TARGET_IN_PROGRESS_SQL, [['q1', 'q2']]],
      ['the next items of the queues taking part', TARGET_NEXT_SQL, [['q1', 'q2'], 5]],
      ['feeds list, the console and the metrics', TARGET_COUNTS_SQL, []],
    ]) {
      const nodes = await planNodes(pool, text, values);
      const onItems = indexes(nodes);
      assert.ok(onItems.length > 0, `${what}: reads items`);
      for (const [type] of onItems) assert.notEqual(type, 'Seq Scan', `${what}: ${JSON.stringify(onItems)}`);
    }
    const counts = await planNodes(pool, TARGET_COUNTS_SQL, []);
    assert.ok(used(counts).includes('items_queue_status_idx'), JSON.stringify(used(counts)));
    // And the counts are right: as a plain count of the items says.
    const listed = (await pool.query(TARGET_COUNTS_SQL)).rows.map((r) => [r.name, r.run_limit, Number(r.in_progress), Number(r.ready), r.queues]);
    const plain = (await pool.query(`SELECT q.target, count(*) FILTER (WHERE i.status = 'in_progress')::int AS p, count(*) FILTER (WHERE i.status = 'new')::int AS r
      FROM items i JOIN queues q ON q.name = i.queue GROUP BY q.target ORDER BY q.target`)).rows;
    assert.deepEqual(listed, [['browser', 5, plain[0].p, plain[0].r, ['q1', 'q2']], ['pool:finance', 1, plain[1].p, plain[1].r, ['q3']]]);
    assert.ok(plain.every((r) => r.p > 0 && r.r > 0), 'each has items in progress and ready');
  });
});

test('metrics: per thing fed, the limit, the items in progress and the demand (ready plus in progress)', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueues([['m1', 'browser', 4], ['m2', 'browser'], ['m3', 'pool:finance', 1]], async ({ admin, add, claim }) => {
    await add('m1', [{ payload: {} }, { payload: {} }, { payload: {} }]);
    await add('m2', [{ payload: {} }, { payload: {} }, { payload: {}, deferUntil: new Date(Date.now() + 3_600_000).toISOString() }]);
    assert.equal((await claim('m1', { max: 2 })).length, 2);
    const text = (await getMetrics(admin)).body;
    assert.match(text, /^# HELP rpa_queue_feeds_limit The limit on runs at once of what work queues feed/m);
    assert.match(text, /^# TYPE rpa_queue_feeds_in_progress gauge$/m);
    assert.match(text, /^# TYPE rpa_queue_feeds_demand gauge$/m);
    assert.match(text, /^rpa_queue_feeds_limit\{feeds="browser"\} 4$/m);
    assert.match(text, /^rpa_queue_feeds_in_progress\{feeds="browser"\} 2$/m);
    assert.match(text, /^rpa_queue_feeds_demand\{feeds="browser"\} 5$/m, 'one ready in m1, two in m2, two in progress; the deferred one is not demand');
    assert.match(text, /^rpa_queue_feeds_limit\{feeds="pool:finance"\} 1$/m);
    assert.match(text, /^rpa_queue_feeds_in_progress\{feeds="pool:finance"\} 0$/m);
    assert.match(text, /^rpa_queue_feeds_demand\{feeds="pool:finance"\} 0$/m);
    assert.doesNotMatch(text, /rpa_control_feeds/);
  });
});

test('the console\'s Queues page in RPA Queue: what each queue feeds, and an admin makes a queue and changes a limit', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withQueues([['invoices', 'browser', 3]], async ({ admin, pool }) => {
    const session = (role) => createSession(pool, { subject: `${role}-1`, name: role, role, issuer: 'https://idp.example.com/realm' });
    const post = async (path, s, fields) => get(admin, path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${SESSION_COOKIE}=${s}` },
      body: new URLSearchParams({ csrf: csrfToken(s), ...fields }).toString(),
    });
    const [viewer, operator, chief] = [await session('viewer'), await session('operator'), await session('admin')];
    const list = await get(admin, '/console/queues', { headers: { cookie: `${SESSION_COOKIE}=${viewer}` } });
    assert.equal(list.status, 200);
    assert.match(list.body, /<th scope="col">Feeds<\/th><th scope="col">Runs at once<\/th><th scope="col">May run now<\/th><th scope="col">Machines online<\/th><th scope="col">In progress<\/th><th scope="col">Ready<\/th><th scope="col">Queues<\/th><\/tr>/);
    assert.match(list.body, /<th scope="row">invoices<\/th>.*<td><code>browser<\/code>/s);
    assert.doesNotMatch(list.body, /method="post" action="\/console\/queues/, 'a viewer gets no form');
    for (const [s, path, fields] of [[viewer, '/console/queues', { name: 'web', feeds: 'browser' }], [operator, '/console/queues', { name: 'web', feeds: 'browser' }], [operator, '/console/queues/feeds', { feeds: 'browser', limit: '5' }]]) {
      assert.equal((await post(path, s, fields)).status, 403, path);
    }
    const firstLimits = async () => (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'queue.feeds.limit' AND NOT event ? 'from' ORDER BY seq")).rows.map((r) => r.event);
    assert.deepEqual((await firstLimits()).map((e) => [e.actor, e.feeds, e.to]), [['admin-key', 'browser', 3]], 'invoices, made with the admin key');
    const made = await post('/console/queues', chief, { name: 'web', feeds: 'browser', limit: '' });
    assert.equal(made.status, 201, made.body);
    assert.match(made.body, /Work queue web is made\. It feeds browser, which takes 3 runs at once\./);
    assert.equal((await firstLimits()).length, 1, 'a second queue for browser writes none');
    const taken = await post('/console/queues', chief, { name: 'WEB', feeds: 'browser', limit: '' });
    assert.equal(taken.status, 409);
    assert.match(taken.body, /A queue of this name exists\. Nothing was made\./);
    const needed = await post('/console/queues', chief, { name: 'hr', feeds: 'pool:hr', limit: '' });
    assert.equal(needed.status, 400);
    assert.match(needed.body, /Nothing feeds pool:hr yet, so Runs at once must come with it: the most runs at once, a whole number from 1 to 10000\. Nothing was made\./);
    assert.match(needed.body, /<input id="name" name="name"[^>]* value="hr"/, 'the form again, with what was sent');
    assert.equal((await post('/console/queues', chief, { name: 'hr', feeds: 'pool', limit: '' })).status, 400);
    const hr = await post('/console/queues', chief, { name: 'hr', feeds: 'pool:hr', limit: '2' });
    assert.equal(hr.status, 201, hr.body);
    assert.match(hr.body, /It feeds pool:hr, which takes 2 runs at once, set now\./);
    const [, byPerson] = await firstLimits();
    assert.deepEqual([byPerson.actor, byPerson.via, byPerson.user.role, byPerson.feeds, byPerson.to], ['user:admin-1', 'console', 'admin', 'pool:hr', 2]);
    const set = await post('/console/queues/feeds', chief, { feeds: 'browser', limit: '5' });
    assert.equal(set.status, 200, set.body);
    assert.match(set.body, /browser takes 5 runs at once now \(it was 3\)\./);
    const [event] = (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'queue.feeds.limit' AND event ? 'from'")).rows.map((r) => r.event);
    assert.deepEqual([event.actor, event.via, event.user.role, event.feeds, event.from, event.to], ['user:admin-1', 'console', 'admin', 'browser', 3, 5]);
    assert.equal((await post('/console/queues/feeds', chief, { feeds: 'pool:none', limit: '2' })).status, 404);
  });
});
