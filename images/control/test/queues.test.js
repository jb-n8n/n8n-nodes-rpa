// Work queues (src/queues.mjs, RPA Queue's: the queue role) against a fresh, migrated database, through the service and
// admin listeners, each queue feeding a target with room to spare (helpers.js makeQueues): adding,
// claiming (with the long poll, the watcher's limit and the cap per key), complete (and its repeat), extend, defer,
// peek, the sweeper, the review routes of the admin API, and what is never recorded. Without a database: the refusal
// of an audit key, and the adds' turns (a stand-in database that answers inserts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { QUEUE_NEXT } from '../protocol/limits.mjs';
import { parseQueueAddAnswer, parseQueueClaimAnswer, parseQueueItemAnswer } from '../protocol/messages.mjs';
import { ADMIN_KEY_ACTOR } from '../src/admin.mjs';
import { runAdminCli } from '../src/admin-cli.mjs';
import { createClientKey, revokeClientKey, rotateClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { ADD_TURNS, createQueues, createTurns, QUEUE_MESSAGES, reviewReason } from '../src/queues.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { createMetrics } from '../src/metrics.mjs';
import { ROLES } from '../src/role.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, makeQueues, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, raw, TEST_PASSWORD } from './service-helpers.js';

const ADMIN_KEY = issueSecret('adminKey').secret;
const DB_URL = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`;
const config = () => loadConfig(
  {
    RPA_QUEUE_PUBLIC_HOSTS: 'rpa.example.com',
    RPA_QUEUE_DATABASE_URL_FILE: '/run/secrets/db-url',
    RPA_QUEUE_ADMIN_KEY_FILE: '/run/secrets/admin-key',
    RPA_QUEUE_ADMIN_KEY_EXPIRES: '2999-01-01T00:00:00Z',
  },
  { readFile: (path) => ({ '/run/secrets/db-url': DB_URL, '/run/secrets/admin-key': ADMIN_KEY })[path], role: ROLES.queue },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(20);
  }
};
const ahead = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => Object.hasOwn(o, k)).map((k) => [k, o[k]]));

/**
 * RPA Queue on a fresh database with the queues `invoices` (feeding the browser service) and `orders` (feeding a pool of
 * its own, so the two never share a target's places), a client key for `invoices` (and `Orders` in another case), one
 * for `orders` only, and helpers that call the routes.
 */
async function withQueues(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await makeQueues(pool, ['invoices', ['orders', 'pool:orders']]);
    const key = (await createClientKey(pool, { name: 'n8n', queues: ['Invoices', 'ORDERS'], by: ADMIN_KEY_ACTOR })).secret;
    const other = (await createClientKey(pool, { name: 'other', queues: ['orders'], by: ADMIN_KEY_ACTOR })).secret;
    const auditKey = (await createClientKey(pool, { name: 'siem', audit: true, by: ADMIN_KEY_ACTOR })).secret;
    const readOnlyKey = (await createClientKey(pool, { name: 'scaler', pools: ['finance'], readOnly: true, by: ADMIN_KEY_ACTOR })).secret;
    const mem = memoryLog();
    const control = createControl({ config: config(), pool, log: mem.log });
    await control.listen(LOOPBACK);
    const service = control.address('service');
    const admin = control.address('admin');
    const call = async (base, method, path, { auth, body, raw } = {}) => {
      const headers = {};
      if (auth !== undefined) headers.Authorization = `Bearer ${auth}`;
      if (body !== undefined || raw !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(`${base}${path}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
      const text = await res.text();
      return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : undefined };
    };
    const post = (path, body, auth = key) => call(service, 'POST', path, { auth, body });
    const addItems = async (items, queue = 'invoices', auth = key) => {
      const r = await post(`/v1/queues/${queue}/items`, { items }, auth);
      assert.equal(r.status, 200, r.text);
      return parseQueueAddAnswer(r.text);
    };
    const claimItems = async (body = {}, queue = 'invoices', auth = key) => {
      const r = await post(`/v1/queues/${queue}/next`, { max: 10, waitMs: 0, lockSeconds: 600, watcher: 'w1', limit: 100, ...body }, auth);
      assert.equal(r.status, 200, r.text);
      return parseQueueClaimAnswer(r.text).items;
    };
    const item = (id) => pool.query('SELECT * FROM items WHERE id = $1', [id]).then((r) => r.rows[0]);
    const events = (name) => pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = $1 ORDER BY seq", [name]).then((r) => r.rows.map((x) => x.event));
    const adminCall = (method, path, body) => call(admin, method, path, { auth: ADMIN_KEY, body });
    try {
      await fn({ pool, control, key, other, auditKey, readOnlyKey, post, addItems, claimItems, item, events, adminCall, call, service, admin, mem });
    } finally {
      await control.close(0);
    }
  });
}

test('adding: items are added in order, a reference the queue holds is skipped with the id that holds it', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, item }) => {
    const first = await addItems([{ reference: 'A-17', payload: { n: 1 } }, { payload: { n: 2 }, priority: 5 }]);
    assert.equal(first.added.length, 2);
    assert.deepEqual(first.skipped, []);
    const again = await addItems([{ reference: 'A-18', payload: {} }, { reference: 'A-17', payload: { n: 9 } }, { reference: 'A-18', payload: {} }]);
    assert.deepEqual(again.added.map((a) => a.index), [0]);
    assert.deepEqual(again.skipped, [
      { index: 1, reference: 'A-17', id: first.added[0].id },
      { index: 2, reference: 'A-18', id: again.added[0].id },
    ]);
    // The skipped item changed nothing.
    assert.deepEqual((await item(first.added[0].id)).payload, { n: 1 });
    assert.equal((await item(first.added[1].id)).priority, 5);
  });
});

test('adding: a deferUntil ahead defers the item, one past 30 days is refused, one that has passed adds it ready', { skip: dbSkip }, async () => {
  await withQueues(async ({ post, addItems, claimItems, item }) => {
    const far = await post('/v1/queues/invoices/items', { items: [{ payload: {} }, { payload: {}, deferUntil: ahead(31 * 86_400) }] });
    assert.equal(far.status, 400);
    assert.equal(far.json.error, 'invalid_message');
    assert.match(far.json.message, /items\.1\.deferUntil/);
    const r = await addItems([{ payload: {}, deferUntil: ahead(3600) }, { payload: {}, deferUntil: '2020-01-01T00:00:00.000Z' }]);
    assert.equal((await item(r.added[0].id)).status, 'deferred');
    assert.equal((await item(r.added[1].id)).status, 'new');
    assert.deepEqual((await claimItems()).map((i) => i.id), [r.added[1].id]);
  });
});

test('who may: no key 401, a queue the key does not name and an unknown queue the same 403, names without ASCII case', { skip: dbSkip }, async () => {
  await withQueues(async ({ post, other, call, service }) => {
    const body = { items: [{ payload: {} }] };
    const none = await call(service, 'POST', '/v1/queues/invoices/items', { body });
    assert.equal(none.status, 401);
    assert.equal(none.json.error, 'unauthorized');
    const notNamed = await post('/v1/queues/invoices/items', body, other);
    const unknown = await post('/v1/queues/nope/items', body);
    assert.equal(notNamed.status, 403);
    assert.deepEqual(notNamed.json, unknown.json);
    assert.equal(unknown.json.error, 'forbidden');
    assert.equal((await post('/v1/queues/INVOICES/items', body)).status, 200);
    assert.equal((await post('/v1/queues/orders/items', body, other)).status, 200);
  });
});

test('an audit key is refused 403 by name on every queue route, and changes nothing', { skip: dbSkip }, async () => {
  await withQueues(async ({ post, addItems, claimItems, auditKey, pool }) => {
    await addItems([{ payload: {} }]);
    const [c] = await claimItems();
    const calls = [
      ['/v1/queues/invoices/items', { items: [{ payload: {} }] }],
      ['/v1/queues/invoices/next', { max: 1, waitMs: 0, lockSeconds: 60, watcher: 'w1', limit: 1 }],
      ['/v1/queues/invoices/next', { max: 1, waitMs: 0, lockSeconds: 60, watcher: 'w1', limit: 1, peek: true }],
      ['/v1/queues/nope/items', 'not even a body'],
      [`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'done' }],
      [`/v1/items/${c.id}/extend`, { lockToken: c.lockToken, lockSeconds: 60 }],
      [`/v1/items/${c.id}/defer`, { lockToken: c.lockToken, until: ahead(600) }],
    ];
    for (const [path, body] of calls) {
      const r = await post(path, body, auditKey);
      assert.deepEqual([r.status, r.json], [403, { error: 'forbidden', message: 'This client key is an audit key: it only posts audit events.' }], path);
    }
    const rows = (await pool.query('SELECT status, lock_token::text AS token FROM items ORDER BY id')).rows;
    assert.deepEqual(rows, [{ status: 'in_progress', token: c.lockToken }]);
    assert.equal((await pool.query("SELECT 1 FROM audit_outbox WHERE event->>'event' = 'queue.peek'")).rows.length, 0);
  });
});

test('a read-only key is refused 403 by name on every queue route and on the review list, and changes nothing', { skip: dbSkip }, async () => {
  await withQueues(async ({ post, call, service, addItems, claimItems, readOnlyKey, pool }) => {
    await addItems([{ payload: {} }]);
    const [c] = await claimItems();
    const forbidden = { error: 'forbidden', message: 'This client key is read-only: it only reads the machines and capacity of its pools.' };
    const calls = [
      ['/v1/queues/invoices/items', { items: [{ payload: {} }] }],
      ['/v1/queues/invoices/next', { max: 1, waitMs: 0, lockSeconds: 60, watcher: 'w1', limit: 1 }],
      ['/v1/queues/invoices/next', { max: 1, waitMs: 0, lockSeconds: 60, watcher: 'w1', limit: 1, peek: true }],
      ['/v1/queues/nope/items', 'not even a body'],
      [`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'done' }],
      [`/v1/items/${c.id}/extend`, { lockToken: c.lockToken, lockSeconds: 60 }],
      [`/v1/items/${c.id}/defer`, { lockToken: c.lockToken, until: ahead(600) }],
    ];
    for (const [path, body] of calls) {
      const r = await post(path, body, readOnlyKey);
      assert.deepEqual([r.status, r.json], [403, forbidden], path);
    }
    const review = await call(service, 'GET', '/v1/review', { auth: readOnlyKey });
    assert.deepEqual([review.status, review.json], [403, forbidden]);
    for (const path of [`/v1/items/${c.id}?payload=true`, '/v1/queues/invoices/items?reference=r-1&payload=true']) {
      const read = await call(service, 'GET', path, { auth: readOnlyKey });
      assert.deepEqual([read.status, read.json], [403, forbidden], path);
    }
    const rows = (await pool.query('SELECT status, lock_token::text AS token FROM items ORDER BY id')).rows;
    assert.deepEqual(rows, [{ status: 'in_progress', token: c.lockToken }]);
    assert.equal((await pool.query("SELECT 1 FROM audit_outbox WHERE event->>'event' = 'queue.peek'")).rows.length, 0);
  });
});

test('claiming: by priority, then oldest; the lock asked, up to the queue\'s (3,600 seconds unless set otherwise); attempt 1', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, item, pool }) => {
    const r = await addItems([{ reference: 'low', payload: { a: 1 } }, { reference: 'high', payload: { b: 2 }, priority: 9 }, { payload: {} }]);
    const items = await claimItems({ max: 2, lockSeconds: 3600 });
    assert.deepEqual(items.map((i) => i.reference), ['high', 'low']);
    assert.deepEqual(items[0].payload, { b: 2 });
    assert.equal(QUEUE_NEXT.defaultLockSeconds, 3600);
    for (const i of items) {
      assert.equal(i.attempt, 1);
      assert.equal(i.lockSeconds, QUEUE_NEXT.defaultLockSeconds);
      assert.ok(Math.abs(Date.parse(i.lockedUntil) - Date.now() - 3_600_000) < 60_000);
      const row = await item(i.id);
      assert.equal(row.status, 'in_progress');
      assert.equal(row.watcher, 'w1');
    }
    assert.equal((await item(r.added[2].id)).status, 'new');
    // A queue whose lock is set lower grants that much at most.
    await pool.query("UPDATE queues SET visibility_s = 900 WHERE name = 'invoices'");
    const [capped] = await claimItems({ max: 1, lockSeconds: 3600 });
    assert.equal(capped.lockSeconds, 900);
  });
});

test('twenty claimers at once never share an item', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, pool }) => {
    await addItems(Array.from({ length: 100 }, (_, i) => ({ payload: { i } })));
    const all = (await Promise.all(Array.from({ length: 20 }, (_, w) => claimItems({ watcher: `w${w}`, max: 10 })))).flat();
    const ids = all.map((i) => i.id);
    assert.equal(new Set(ids).size, ids.length, 'no item handed out twice');
    const held = await pool.query("SELECT count(*)::int AS n FROM items WHERE status = 'in_progress'");
    assert.equal(held.rows[0].n, ids.length);
    assert.equal(new Set(all.map((i) => i.lockToken)).size, ids.length, 'every claim a token of its own');
  });
});

test('the watcher\'s limit holds under two long polls of one watcher at once', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool }) => {
    const both = Promise.all([claimItems({ waitMs: 2000, max: 3, limit: 3 }), claimItems({ waitMs: 2000, max: 3, limit: 3 })]);
    await sleep(200);
    await addItems(Array.from({ length: 10 }, () => ({ payload: {} })));
    const [a, b] = await both;
    assert.equal(a.length + b.length, 3);
    const held = await pool.query("SELECT count(*)::int AS n FROM items WHERE status = 'in_progress' AND watcher = 'w1'");
    assert.equal(held.rows[0].n, 3);
    // Another watcher of the same key has a limit of its own.
    assert.equal((await claimItems({ watcher: 'w2', max: 5, limit: 5 })).length, 5);
    // A complete frees a place: the next claim of w1 gets one item.
    await post(`/v1/items/${a[0]?.id ?? b[0].id}/complete`, { lockToken: (a[0] ?? b[0]).lockToken, outcome: 'done' });
    assert.equal((await claimItems({ max: 3, limit: 3 })).length, 1);
  });
});

test('a long poll answers when an item is added, and with none when its wait runs out', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, control }) => {
    const t0 = Date.now();
    const empty = await claimItems({ waitMs: 300 });
    assert.deepEqual(empty, []);
    assert.ok(Date.now() - t0 >= 280);
    const waiting = claimItems({ waitMs: 10_000 });
    await until(() => control.queues.waiting === 1);
    const added = await addItems([{ payload: { late: true } }]);
    const t1 = Date.now();
    const got = await waiting;
    assert.deepEqual(got.map((i) => i.id), [added.added[0].id]);
    assert.ok(Date.now() - t1 < 5000, 'woken, not timed out');
    assert.equal(control.queues.waiting, 0);
  });
});

test('one client key holds at most 100 waiting claims; the next is 429 with Retry-After, a peek is not counted', { skip: dbSkip }, async () => {
  await withQueues(async ({ post, control, other }) => {
    const body = (n) => ({ max: 1, waitMs: 8000, lockSeconds: 60, watcher: `w${n}`, limit: 1 });
    const held = Array.from({ length: QUEUE_NEXT.maxWaitingClaims }, (_, n) => post('/v1/queues/invoices/next', body(n)));
    await until(() => control.queues.waiting === QUEUE_NEXT.maxWaitingClaims, 20_000);
    const over = await post('/v1/queues/invoices/next', body('x'));
    assert.equal(over.status, 429);
    assert.equal(over.json.error, 'rate_limited');
    assert.equal(over.headers.get('retry-after'), '1');
    const peek = await post('/v1/queues/invoices/next', { ...body('p'), peek: true });
    assert.equal(peek.status, 200);
    // Another key is not held back by this one's claims.
    assert.equal((await post('/v1/queues/orders/next', { ...body('o'), waitMs: 0 }, other)).status, 200);
    for (const r of await Promise.all(held)) assert.deepEqual(r.json, { items: [] });
  });
});

test('complete: done; a repeat with the same outcome answers the item as it is, another outcome is lock_lost', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, item, other }) => {
    await addItems([{ payload: {} }]);
    const [c] = await claimItems();
    const done = await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'done', result: { booked: 'B-9' } });
    assert.equal(done.status, 200);
    assert.deepEqual(parseQueueItemAnswer(done.text), { id: c.id, status: 'done', final: true, attempt: 1, deferrals: 0 });
    const repeat = await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'done', result: { other: true } });
    assert.equal(repeat.status, 200);
    assert.deepEqual(repeat.json, done.json);
    assert.deepEqual((await item(c.id)).result, { booked: 'B-9' }, 'applied once');
    const otherOutcome = await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'business', error: 'x' });
    assert.equal(otherOutcome.status, 409);
    assert.equal(otherOutcome.json.error, 'lock_lost');
    // A wrong token, an unknown id, an id of no item's form and a key that does not name the queue: the same answer.
    const lost = [
      await post(`/v1/items/${c.id}/complete`, { lockToken: 'llllllllllllllllllll', outcome: 'done' }),
      await post('/v1/items/999999/complete', { lockToken: c.lockToken, outcome: 'done' }),
      await post('/v1/items/abc/complete', { lockToken: c.lockToken, outcome: 'done' }),
      await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'done' }, other),
    ];
    for (const r of lost) assert.deepEqual([r.status, r.json.error], [409, 'lock_lost']);
    // A body the protocol refuses: 400 naming the field.
    const bad = await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'done', error: 'x' });
    assert.deepEqual([bad.status, bad.json.error], [400, 'invalid_message']);
    assert.match(bad.json.message, /error/);
  });
});

test('complete: a system failure with nothing submitted is tried again up to the queue\'s attempts, then failed', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, events }) => {
    const { added: [{ id }] } = await addItems([{ reference: 'R-1', payload: {} }]);
    const statuses = [];
    let stale;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const [c] = await claimItems();
      assert.deepEqual([c.id, c.attempt], [id, attempt]);
      if (stale) {
        // The token of the attempt before is lost: the item was claimed again.
        const old = await post(`/v1/items/${id}/complete`, { lockToken: stale, outcome: 'system' });
        assert.deepEqual([old.status, old.json.error], [409, 'lock_lost']);
      }
      stale = c.lockToken;
      const r = await post(`/v1/items/${id}/complete`, { lockToken: c.lockToken, outcome: 'system', error: 'The portal timed out.', submitted: false });
      statuses.push(r.json);
    }
    assert.deepEqual(statuses, [
      { id, status: 'new', final: false, attempt: 1, deferrals: 0 },
      { id, status: 'new', final: false, attempt: 2, deferrals: 0 },
      { id, status: 'failed', final: true, attempt: 3, deferrals: 0, failureKind: 'system' },
    ]);
    assert.deepEqual(await claimItems(), []);
    const [failed] = await events('queue.item.failed');
    assert.equal(failed.actor.startsWith('client-key:'), true);
    assert.deepEqual([failed.queue, failed.item, failed.status, failed.failureKind, failed.attempt], ['invoices', { id, reference: 'R-1' }, 'failed', 'system', 3]);
  });
});

test('complete: a business failure is final; a system failure after a write goes to review, never tried again', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, events }) => {
    await addItems([{ payload: {} }, { payload: {} }]);
    const [a, b] = await claimItems();
    assert.deepEqual((await post(`/v1/items/${a.id}/complete`, { lockToken: a.lockToken, outcome: 'business', error: 'Blocked.' })).json,
      { id: a.id, status: 'failed', final: true, attempt: 1, deferrals: 0, failureKind: 'business' });
    assert.deepEqual((await post(`/v1/items/${b.id}/complete`, { lockToken: b.lockToken, outcome: 'system', submitted: true })).json,
      { id: b.id, status: 'review', final: true, attempt: 1, deferrals: 0, failureKind: 'system' });
    assert.deepEqual(await claimItems(), []);
    const [review] = await events('queue.item.review');
    assert.deepEqual([review.reason, review.alert, review.item.id], ['submitted', true, b.id]);
    assert.equal((await events('queue.item.failed'))[0].failureKind, 'business');
  });
});

test('a lock that runs out goes to review, never new; extend and defer are lock_lost; the claimer\'s complete is still taken', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool, control, item, events }) => {
    await addItems([{ reference: 'slow', payload: {} }]);
    const [c] = await claimItems({ lockSeconds: 30 });
    await pool.query("UPDATE items SET locked_until = now() - interval '1 second' WHERE id = $1", [c.id]);
    // Before the sweeper ran: the lock has run out all the same.
    assert.equal((await post(`/v1/items/${c.id}/extend`, { lockToken: c.lockToken, lockSeconds: 60 })).json.error, 'lock_lost');
    assert.deepEqual(await control.queues.sweep(), { review: 1, ready: 0, deleted: 0 });
    assert.equal((await item(c.id)).status, 'review');
    assert.equal(reviewReason(await item(c.id)), 'lock_expired');
    const [event] = await events('queue.item.review');
    assert.deepEqual([event.reason, event.alert, event.item, event.actor.startsWith('replica:')], ['lock_expired', true, { id: c.id, reference: 'slow' }, true]);
    assert.deepEqual(await claimItems(), [], 'not handed out again');
    assert.equal((await post(`/v1/items/${c.id}/extend`, { lockToken: c.lockToken, lockSeconds: 60 })).json.error, 'lock_lost');
    assert.equal((await post(`/v1/items/${c.id}/defer`, { lockToken: c.lockToken, until: ahead(600) })).json.error, 'lock_lost');
    const late = await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'done' });
    assert.deepEqual(late.json, { id: c.id, status: 'done', final: true, attempt: 1, deferrals: 0 });
    // The late complete ended the review: recorded as a resolve by the claimer's key.
    const [resolved] = await events('queue.item.resolve');
    assert.deepEqual(
      [resolved.actor.startsWith('client-key:'), resolved.item, resolved.from, resolved.to, resolved.attempt, resolved.reason, 'status' in resolved],
      [true, { id: c.id, reference: 'slow' }, 'review', 'done', 1, 'late_complete', false],
    );
    // Its repeat is answered from the stored outcome and records nothing again.
    assert.deepEqual((await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'done' })).json, late.json);
    assert.equal((await events('queue.item.resolve')).length, 1);
  });
});

test('a late complete out of review: failed and new each end the review; a system failure after a write stays, with no second event', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool, control, item, events }) => {
    await addItems([{ payload: {} }, { payload: {} }, { payload: {} }]);
    const [a, b, c] = await claimItems();
    await pool.query("UPDATE items SET locked_until = now() - interval '1 second'");
    assert.equal((await control.queues.sweep()).review, 3);
    assert.deepEqual((await post(`/v1/items/${a.id}/complete`, { lockToken: a.lockToken, outcome: 'business', error: 'Blocked.' })).json,
      { id: a.id, status: 'failed', final: true, attempt: 1, deferrals: 0, failureKind: 'business' });
    assert.deepEqual((await post(`/v1/items/${b.id}/complete`, { lockToken: b.lockToken, outcome: 'system', submitted: false })).json,
      { id: b.id, status: 'new', final: false, attempt: 1, deferrals: 0 });
    assert.deepEqual((await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'system', submitted: true })).json,
      { id: c.id, status: 'review', final: true, attempt: 1, deferrals: 0, failureKind: 'system' });
    assert.equal((await item(c.id)).status, 'review');
    // Why c is in review now: its claimer's word, the newer one.
    assert.equal(reviewReason(await item(c.id)), 'submitted');
    const resolves = await events('queue.item.resolve');
    assert.deepEqual(resolves.map((e) => [e.item.id, e.to, e.reason]).sort(), [[a.id, 'failed', 'late_complete'], [b.id, 'new', 'late_complete']].sort());
    assert.deepEqual((await events('queue.item.failed')).map((e) => [e.item.id, e.failureKind]), [[a.id, 'business']]);
    // One review event per stay: the three of the sweeper, none for c's complete.
    const reviews = await events('queue.item.review');
    assert.deepEqual(reviews.map((e) => e.reason), ['lock_expired', 'lock_expired', 'lock_expired']);
    // The item given back is claimed again as its next attempt.
    const [again] = await claimItems({ watcher: 'w2' });
    assert.deepEqual([again.id, again.attempt], [b.id, 2]);
  });
});

test('extend sets the lock from now again, at most the queue\'s; defer gives the item back until a time in its window', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool, control, item }) => {
    await addItems([{ payload: {} }, { payload: {} }]);
    const [a, b] = await claimItems({ lockSeconds: 60 });
    await pool.query("UPDATE queues SET visibility_s = 900 WHERE name = 'invoices'");
    const extended = await post(`/v1/items/${a.id}/extend`, { lockToken: a.lockToken, lockSeconds: 3600 });
    const answer = parseQueueItemAnswer(extended.text);
    assert.deepEqual([answer.status, answer.lockSeconds], ['in_progress', 900], 'at most the queue\'s lock');
    assert.ok(Date.parse(answer.lockedUntil) > Date.parse(a.lockedUntil));
    // Under 30 seconds ahead, and over 30 days ahead: refused, the item still held.
    for (const outside of [ahead(10), ahead(31 * 86_400)]) {
      const r = await post(`/v1/items/${b.id}/defer`, { lockToken: b.lockToken, until: outside });
      assert.deepEqual([r.status, r.json.error], [400, 'invalid_message']);
      assert.match(r.json.message, /until/);
    }
    const later = ahead(600);
    const deferred = await post(`/v1/items/${b.id}/defer`, { lockToken: b.lockToken, until: later });
    assert.deepEqual(deferred.json, { id: b.id, status: 'deferred', final: false, attempt: 0, deferrals: 1, deferUntil: later });
    assert.equal((await post(`/v1/items/${b.id}/complete`, { lockToken: b.lockToken, outcome: 'done' })).json.error, 'lock_lost');
    await pool.query("UPDATE items SET defer_until = now() - interval '1 second' WHERE id = $1", [b.id]);
    assert.equal((await control.queues.sweep()).ready, 1);
    assert.equal((await item(b.id)).status, 'new');
    const [again] = await claimItems();
    assert.deepEqual([again.id, again.attempt, again.deferrals], [b.id, 1, 1]);
  });
});

test('deferrals: each defer counts one; a claim, a complete, an extend and the sweeper keep the count, a resolve to new sets it back to 0; every view of the item shows it', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool, control, item, adminCall, call, service, key }) => {
    const { added: [{ id }] } = await addItems([{ reference: 'D-1', payload: {} }]);
    const [first] = await claimItems();
    assert.deepEqual([first.attempt, first.deferrals], [1, 0], 'a new item was never deferred');
    // Three defers in a row, each claim the same attempt and one more deferral.
    let held = first;
    for (let n = 1; n <= 3; n++) {
      const deferred = await post(`/v1/items/${id}/defer`, { lockToken: held.lockToken, until: ahead(600) });
      assert.equal(deferred.status, 200, deferred.text);
      assert.deepEqual([deferred.json.status, deferred.json.attempt, deferred.json.deferrals], ['deferred', 0, n]);
      assert.equal((await item(id)).deferrals, n);
      await pool.query("UPDATE items SET defer_until = now() - interval '1 second' WHERE id = $1", [id]);
      assert.equal((await control.queues.sweep()).ready, 1);
      assert.equal((await item(id)).deferrals, n, 'the sweeper keeps it');
      [held] = await claimItems();
      assert.deepEqual([held.id, held.attempt, held.deferrals], [id, 1, n]);
    }
    // A peek shows it too.
    await post(`/v1/items/${id}/complete`, { lockToken: held.lockToken, outcome: 'system', submitted: false, error: 'x' });
    const peeked = await post('/v1/queues/invoices/next', { max: 1, waitMs: 0, lockSeconds: 60, watcher: 'editor', limit: 1, peek: true });
    assert.deepEqual(peeked.json.items.map((i) => [i.id, i.attempt, i.deferrals]), [[id, 2, 3]]);
    // A system failure tried again, an extend and a review keep it.
    const [second] = await claimItems();
    assert.deepEqual([second.attempt, second.deferrals], [2, 3]);
    const extended = await post(`/v1/items/${id}/extend`, { lockToken: second.lockToken, lockSeconds: 600 });
    assert.equal(extended.json.deferrals, 3);
    const review = await post(`/v1/items/${id}/complete`, { lockToken: second.lockToken, outcome: 'system', submitted: true, error: 'No free machine.' });
    assert.deepEqual([review.json.status, review.json.deferrals], ['review', 3]);
    // The admin API's list and item, and the review list of the client key.
    const list = await adminCall('GET', '/v1/admin/queues/invoices/items?status=review');
    assert.deepEqual(list.json.items.map((i) => [i.id, i.attempts, i.deferrals]), [[id, 2, 3]]);
    assert.equal((await adminCall('GET', `/v1/admin/items/${id}`)).json.deferrals, 3);
    const inReview = await call(service, 'GET', '/v1/review', { auth: key });
    assert.deepEqual(inReview.json.items.map((i) => [i.id, i.attempt, i.deferrals]), [[id, 2, 3]]);
    // A person's run it again (resolve to new) sets it back to 0: the item gets its whole number of deferrals again.
    const resolved = await adminCall('POST', `/v1/admin/items/${id}/resolve`, { to: 'new' });
    assert.deepEqual([resolved.json.status, resolved.json.deferrals], ['new', 0]);
    const [third] = await claimItems();
    assert.deepEqual([third.attempt, third.deferrals], [3, 0]);
    const once = await post(`/v1/items/${id}/defer`, { lockToken: third.lockToken, until: ahead(600) });
    assert.deepEqual([once.json.status, once.json.deferrals], ['deferred', 1]);
    await pool.query("UPDATE items SET defer_until = now() - interval '1 second' WHERE id = $1", [id]);
    await control.queues.sweep();
    const [fourth] = await claimItems();
    const done = await post(`/v1/items/${id}/complete`, { lockToken: fourth.lockToken, outcome: 'done' });
    assert.deepEqual(done.json, { id, status: 'done', final: true, attempt: 3, deferrals: 1 }, 'a complete keeps it');
    assert.equal((await item(id)).deferrals, 1);
  });
});

test('maxDeferrals: below it a defer defers; once the item was deferred that often, it goes to review (reason deferred), its attempt given back, with an alert; done and failed keep the count', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool, control, item, adminCall, call, service, key, events }) => {
    const { added: [{ id }, { id: other }] } = await addItems([{ reference: 'M-1', payload: {} }, { reference: 'M-2', payload: {} }]);
    let [held] = await claimItems({ max: 1 });
    // Two defers that allow two: both defer.
    for (let n = 1; n <= 2; n++) {
      const r = await post(`/v1/items/${id}/defer`, { lockToken: held.lockToken, until: ahead(600), maxDeferrals: 2 });
      assert.deepEqual(r.json, { id, status: 'deferred', final: false, attempt: 0, deferrals: n, deferUntil: r.json.deferUntil }, r.text);
      await pool.query("UPDATE items SET defer_until = now() - interval '1 second' WHERE id = $1", [id]);
      await control.queues.sweep();
      [held] = await claimItems({ max: 1 });
      assert.deepEqual([held.id, held.attempt, held.deferrals], [id, 1, n]);
    }
    assert.deepEqual(await events('queue.item.review'), [], 'no review while it may still be deferred');
    // The third: deferred twice already, so not deferred but in review, its attempt given back and its count as it was.
    const gaveUp = await post(`/v1/items/${id}/defer`, { lockToken: held.lockToken, until: ahead(600), maxDeferrals: 2 });
    assert.deepEqual(gaveUp.json, { id, status: 'review', final: true, attempt: 0, deferrals: 2 }, gaveUp.text);
    const row = await item(id);
    assert.deepEqual([row.status, row.outcome, row.attempts, row.deferrals, row.failure_kind, row.defer_until, row.locked_until], ['review', 'deferred', 0, 2, null, null, null]);
    assert.equal(reviewReason(row), 'deferred');
    const [event] = await events('queue.item.review');
    assert.deepEqual(
      [event.reason, event.alert, event.item, event.status, event.attempt, event.deferrals, event.actor.startsWith('client-key:'), event.failureKind],
      ['deferred', true, { id, reference: 'M-1' }, 'review', 1, 2, true, undefined],
    );
    // Not claimed again (the next claim takes the other item, held from here on); its complete, extend and defer with
    // the token are lock_lost.
    const [o] = await claimItems({ max: 1 });
    assert.equal(o.id, other);
    for (const [action, body] of [['complete', { outcome: 'done' }], ['complete', { outcome: 'system', submitted: true }], ['extend', { lockSeconds: 60 }], ['defer', { until: ahead(600) }]]) {
      assert.equal((await post(`/v1/items/${id}/${action}`, { lockToken: held.lockToken, ...body })).json.error, 'lock_lost', action);
    }
    // Every view says deferred: the review list of the client key, the admin API's item.
    const inReview = await call(service, 'GET', '/v1/review', { auth: key });
    assert.deepEqual(inReview.json.items.map((i) => [i.id, i.attempt, i.deferrals, i.reason]), [[id, 0, 2, 'deferred']]);
    assert.deepEqual([(await adminCall('GET', `/v1/admin/items/${id}`)).json.outcome, (await adminCall('GET', `/v1/admin/items/${id}`)).json.deferrals], ['deferred', 2]);
    // Run it again: back to 0, so a limit of two allows two defers again before the next review.
    assert.deepEqual((await adminCall('POST', `/v1/admin/items/${id}/resolve`, { to: 'new' })).json.deferrals, 0);
    [held] = await claimItems({ max: 1 });
    assert.deepEqual([held.id, held.attempt, held.deferrals], [id, 1, 0]);
    const again = await post(`/v1/items/${id}/defer`, { lockToken: held.lockToken, until: ahead(600), maxDeferrals: 2 });
    assert.deepEqual([again.json.status, again.json.deferrals], ['deferred', 1]);
    // A limit of 1 on an item deferred once: to review at once. Resolved done or failed, the count stays as a record.
    await pool.query("UPDATE items SET defer_until = now() - interval '1 second' WHERE id = $1", [id]);
    await control.queues.sweep();
    [held] = await claimItems({ max: 1 });
    assert.equal((await post(`/v1/items/${id}/defer`, { lockToken: held.lockToken, until: ahead(600), maxDeferrals: 1 })).json.status, 'review');
    assert.deepEqual((await adminCall('POST', `/v1/admin/items/${id}/resolve`, { to: 'failed' })).json.deferrals, 1);
    // Without maxDeferrals nothing changes: the other item, deferred however often, is deferred.
    await pool.query('UPDATE items SET deferrals = 10000 WHERE id = $1', [other]);
    assert.deepEqual((await post(`/v1/items/${other}/defer`, { lockToken: o.lockToken, until: ahead(600) })).json.deferrals, 10001);
    // A maxDeferrals out of its range is refused before anything changes.
    for (const bad of [0, 10_001, 1.5, '2']) {
      const r = await post(`/v1/items/${other}/defer`, { lockToken: o.lockToken, until: ahead(600), maxDeferrals: bad });
      assert.deepEqual([r.status, r.json.error], [400, 'invalid_message'], String(bad));
    }
  });
});

test('peek: at once whatever waitMs says, new items only, no lock, nothing changed, audited', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, events, item }) => {
    const empty = Date.now();
    const none = await post('/v1/queues/invoices/next', { max: 5, waitMs: 25_000, lockSeconds: 60, watcher: 'editor', limit: 1, peek: true });
    assert.deepEqual(none.json, { items: [] });
    assert.ok(Date.now() - empty < 5000);
    const r = await addItems([{ reference: 'P-1', payload: { p: 1 } }, { payload: {} }, { payload: {} }]);
    await claimItems({ max: 1 });
    const peeked = parseQueueClaimAnswer((await post('/v1/queues/invoices/next', { max: 5, waitMs: 0, lockSeconds: 60, watcher: 'editor', limit: 1, peek: true })).text).items;
    assert.deepEqual(peeked.map((i) => i.id), [r.added[1].id, r.added[2].id]);
    for (const i of peeked) {
      assert.equal(i.attempt, 1);
      assert.equal('lockToken' in i || 'lockedUntil' in i || 'lockSeconds' in i, false);
      assert.equal((await item(i.id)).status, 'new');
    }
    // A peek's event is written in a statement of its own, after the answer.
    await until(async () => (await events('queue.peek')).length === 2);
    const audited = await events('queue.peek');
    assert.deepEqual(audited.map((e) => [e.queue, e.watcher, e.items]), [['invoices', 'editor', []], ['invoices', 'editor', peeked.map((i) => i.id)]]);
  });
});

test('a claim waiting when the replica stops leading is answered 503 not_leader', { skip: dbSkip }, async () => {
  await withQueues(async ({ claimItems, post, control }) => {
    const waiting = post('/v1/queues/invoices/next', { max: 1, waitMs: 10_000, lockSeconds: 60, watcher: 'w1', limit: 1 });
    // The claim counts as waiting from before its first try, so the end may come during that try or during the wait:
    // the answer is the same.
    await until(() => control.queues.waiting === 1);
    control.queues.endAll();
    const r = await waiting;
    assert.deepEqual([r.status, r.json.error, r.headers.get('retry-after')], [503, 'not_leader', '1']);
    assert.deepEqual(await claimItems(), []);
  });
});

// ---- a client key revoked or expired while its claims wait

/**
 * A claim of `invoices` that waits with `secret` (watcher `watcher`), once the service holds it as waiting: { answer },
 * the promise of its answer (in an object, so that awaiting this does not wait for the answer itself).
 */
async function waitingClaim({ control, post }, secret, watcher) {
  const before = control.queues.waiting;
  const answer = post('/v1/queues/invoices/next', { max: 5, waitMs: 20_000, lockSeconds: 600, watcher, limit: 10 }, secret);
  await until(() => control.queues.waiting > before);
  return { answer };
}

/** The answer to a request with a client key the service does not know: what a refused waiting claim must match. */
const unknownKeyAnswer = async (post) => post('/v1/queues/invoices/next', { max: 1, waitMs: 0, lockSeconds: 600, watcher: 'w-unknown', limit: 1 }, issueSecret('clientKey').secret);

/** The parts of an answer a refusal for a key that is not valid is judged by. */
const refusal = (r) => ({ status: r.status, body: r.json, authenticate: r.headers.get('www-authenticate') });

test('a client key revoked through the admin API: its waiting claims end at once with 401, the answer of a key that is not valid, and nothing is claimed for it after', { skip: dbSkip }, async () => {
  await withQueues(async (q) => {
    const { pool, control, post, adminCall, addItems, item, key } = q;
    const leaving = await createClientKey(pool, { name: 'leaving', queues: ['invoices'], by: ADMIN_KEY_ACTOR });
    const { answer: first } = await waitingClaim(q, leaving.secret, 'w-leaving-1');
    const { answer: second } = await waitingClaim(q, leaving.secret, 'w-leaving-2');
    // Another key's claim on the same queue goes on waiting.
    const { answer: staying } = await waitingClaim(q, key, 'w-staying');
    const started = performance.now();
    const revoked = await adminCall('POST', `/v1/admin/client-keys/${leaving.id}/revoke`);
    assert.equal(revoked.status, 200, revoked.text);
    const answers = await Promise.all([first, second]);
    assert.ok(performance.now() - started < 2_000, 'ended at once, not when their wait ran out');
    const unknown = refusal(await unknownKeyAnswer(post));
    assert.deepEqual(unknown, { status: 401, body: { error: 'unauthorized', message: QUEUE_MESSAGES.unauthorized }, authenticate: 'Bearer' });
    for (const a of answers) assert.deepEqual(refusal(a), unknown);
    assert.equal(control.queues.waiting, 1, 'the other key still waits');
    // An item added now goes to the claim that still holds, never to the revoked key.
    const { added } = await addItems([{ payload: { n: 1 } }]);
    const got = await staying;
    assert.equal(got.status, 200, got.text);
    assert.deepEqual(parseQueueClaimAnswer(got.text).items.map((i) => i.id), [added[0].id]);
    const more = await addItems([{ payload: { n: 2 } }]);
    assert.deepEqual(refusal(await post('/v1/queues/invoices/next', { max: 5, waitMs: 0, lockSeconds: 600, watcher: 'w-leaving-1', limit: 10 }, leaving.secret)), unknown);
    assert.equal((await item(more.added[0].id)).status, 'new');
  });
});

test('a revocation this replica is not told of (committed by another) still stops every try: the waiting claim is answered 401 at its next try and claims nothing', { skip: dbSkip }, async () => {
  await withQueues(async (q) => {
    const { pool, post, addItems, item } = q;
    const leaving = await createClientKey(pool, { name: 'leaving', queues: ['invoices'], by: ADMIN_KEY_ACTOR });
    const { answer: waiting } = await waitingClaim(q, leaving.secret, 'w-leaving');
    // Revoked in the database only: no endKey reaches this replica's waiting claims.
    await revokeClientKey(pool, leaving.id, { by: ADMIN_KEY_ACTOR });
    // The add wakes the claim; its try reads the key in its own transaction and finds it revoked.
    const { added } = await addItems([{ payload: { n: 1 } }]);
    assert.deepEqual(refusal(await waiting), refusal(await unknownKeyAnswer(post)));
    const row = await item(added[0].id);
    assert.deepEqual([row.status, row.attempts, row.claimed_by], ['new', 0, null]);
  });
});

test('one value of a client key revoked: the claims that value made end with 401, those of the other value keep waiting and are handed items', { skip: dbSkip }, async () => {
  await withQueues(async (q) => {
    const { pool, control, post, adminCall, addItems } = q;
    const made = await createClientKey(pool, { name: 'rotating', queues: ['invoices'], by: ADMIN_KEY_ACTOR });
    const rotated = await rotateClientKey(pool, made.id, { by: ADMIN_KEY_ACTOR });
    const { answer: oldClaim } = await waitingClaim(q, made.secret, 'w-old');
    const { answer: newClaim } = await waitingClaim(q, rotated.secret, 'w-new');
    // The first value is revoked: the second takes its place in the key's row, and its claim must still hold there.
    const r = await adminCall('POST', `/v1/admin/client-keys/${made.id}/values/${made.values[0].id}/revoke`);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(refusal(await oldClaim), refusal(await unknownKeyAnswer(post)));
    assert.equal(control.queues.waiting, 1);
    const { added } = await addItems([{ payload: { n: 1 } }]);
    const got = await newClaim;
    assert.equal(got.status, 200, got.text);
    assert.deepEqual(parseQueueClaimAnswer(got.text).items.map((i) => i.id), [added[0].id]);
  });
});

test('a client key value that reaches its expiry while its claim waits: the claim ends with 401 within a second of it', { skip: dbSkip }, async () => {
  await withQueues(async (q) => {
    const { pool, control, post, key } = q;
    const expiresAt = new Date(Date.now() + 3_000).toISOString();
    const short = await createClientKey(pool, { name: 'short', queues: ['invoices'], expiresAt, by: ADMIN_KEY_ACTOR });
    const { answer: waiting } = await waitingClaim(q, short.secret, 'w-short');
    const { answer: staying } = await waitingClaim(q, key, 'w-staying');
    const r = await waiting;
    const late = Date.now() - Date.parse(expiresAt);
    assert.deepEqual(refusal(r), refusal(await unknownKeyAnswer(post)));
    assert.ok(late >= -50 && late < 1_000, `answered ${late} ms after the expiry`);
    assert.equal(control.queues.waiting, 1, 'a key without an expiry still waits');
    control.queues.endAll();
    assert.equal((await staying).status, 503);
  });
});

test('control key revoke (the command line, through the admin API) ends the key\'s waiting claims; a replica that stops leading answers the rest 503', { skip: dbSkip }, async () => {
  await withQueues(async (q) => {
    const { pool, control, post, admin, key } = q;
    const leaving = await createClientKey(pool, { name: 'leaving', queues: ['invoices'], by: ADMIN_KEY_ACTOR });
    const { answer: waiting } = await waitingClaim(q, leaving.secret, 'w-leaving');
    const { answer: staying } = await waitingClaim(q, key, 'w-staying');
    const { port } = new URL(admin);
    let out = '';
    let err = '';
    const code = await runAdminCli(['key', 'revoke', leaving.id], {
      env: { RPA_CONTROL_ADMIN_LISTEN: `127.0.0.1:${port}`, RPA_CONTROL_ADMIN_KEY_FILE: '/run/secrets/admin-key', RPA_CONTROL_ADMIN_KEY_EXPIRES: '2999-01-01T00:00:00Z' },
      readFile: (p) => ({ '/run/secrets/admin-key': `${ADMIN_KEY}\n` })[p],
      out: (s) => (out += `${s}\n`),
      err: (s) => (err += `${s}\n`),
    });
    assert.equal(code, 0, err);
    assert.match(out, /is revoked since/);
    assert.deepEqual(refusal(await waiting), refusal(await unknownKeyAnswer(post)));
    // The replica stops leading: the claim of the key that holds is answered 503 not_leader, as before.
    control.queues.endAll();
    const r = await staying;
    assert.deepEqual([r.status, r.json.error], [503, 'not_leader']);
  });
});

/**
 * A POST of `body` with `secret` whose head and first byte go now and whose rest goes with finish(): the route looks
 * the key up before it reads the body, so a revocation between the two comes after the lookup. finish() resolves to
 * the answer's status, JSON body and WWW-Authenticate.
 */
function slowPost(base, path, secret, body) {
  const text = JSON.stringify(body);
  const socket = connect(Number(new URL(base).port), '127.0.0.1');
  let data = '';
  socket.setEncoding('utf8');
  socket.on('data', (d) => (data += d));
  socket.on('error', () => {});
  const closed = new Promise((resolve) => socket.on('close', resolve));
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: rpa.example.com\r\nAuthorization: Bearer ${secret}\r\nContent-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text.slice(0, 1)}`,
  );
  return {
    async finish() {
      socket.write(text.slice(1));
      await closed;
      const at = data.indexOf('\r\n\r\n');
      return {
        status: Number(/^HTTP\/1\.1 ([0-9]{3}) /.exec(data)?.[1]),
        body: JSON.parse(data.slice(at + 4)),
        authenticate: /\r\nWWW-Authenticate: ([^\r]*)\r\n/i.exec(data.slice(0, at + 2))?.[1] ?? null,
      };
    },
  };
}

test('every queue route checks the key again where it acts: an add, a peek, a complete, an extend and a defer whose key was looked up before its revocation committed, and acted after, are refused 401 and change nothing', { skip: dbSkip }, async () => {
  await withQueues(async ({ pool, post, service, addItems, claimItems, item }) => {
    const leaving = await createClientKey(pool, { name: 'leaving', queues: ['invoices'], by: ADMIN_KEY_ACTOR });
    await addItems([{ payload: { n: 1 } }, { payload: { n: 2 } }], 'invoices', leaving.secret);
    const [held] = await claimItems({ max: 1 }, 'invoices', leaving.secret);
    const requests = [
      ['/v1/queues/invoices/items', { items: [{ payload: {} }] }],
      ['/v1/queues/invoices/next', { max: 5, waitMs: 0, lockSeconds: 60, watcher: 'editor', limit: 1, peek: true }],
      [`/v1/items/${held.id}/complete`, { lockToken: held.lockToken, outcome: 'done' }],
      [`/v1/items/${held.id}/extend`, { lockToken: held.lockToken, lockSeconds: 60 }],
      [`/v1/items/${held.id}/defer`, { lockToken: held.lockToken, until: ahead(600) }],
    ].map(([path, body]) => [path, slowPost(service, path, leaving.secret, body)]);
    // Each has its key looked up (a lookup is the first thing a route does, before it reads the body).
    await sleep(500);
    await revokeClientKey(pool, leaving.id, { by: ADMIN_KEY_ACTOR });
    const before = (await pool.query('SELECT count(*)::int AS n FROM items')).rows[0].n;
    const unknown = refusal(await unknownKeyAnswer(post));
    for (const [path, request] of requests) assert.deepEqual(await request.finish(), unknown, path);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM items')).rows[0].n, before, 'nothing was added');
    const row = await item(held.id);
    assert.deepEqual([row.status, row.lock_token, row.deferrals, row.outcome], ['in_progress', held.lockToken, 0, null]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_outbox WHERE event->>'event' = 'queue.peek'")).rows[0].n, 0, 'no peek was answered');
  });
});

test('admin: list a queue\'s items by status without payload, read one with it, resolve one in review', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, adminCall, events, call, admin, key }) => {
    await addItems([{ reference: 'X-1', payload: { secretish: 'payload-text' } }, { payload: {} }]);
    const [a, b] = await claimItems();
    await post(`/v1/items/${a.id}/complete`, { lockToken: a.lockToken, outcome: 'system', submitted: true, error: 'No answer after Save.' });
    const list = await adminCall('GET', '/v1/admin/queues/Invoices/items?status=review');
    assert.equal(list.status, 200);
    assert.equal(list.json.queue, 'invoices');
    assert.deepEqual(list.json.items.map((i) => [i.id, i.reference, i.status, i.attempts, i.failureKind, i.error]), [[a.id, 'X-1', 'review', 1, 'system', 'No answer after Save.']]);
    assert.doesNotMatch(list.text, /payload-text/);
    assert.equal((await adminCall('GET', '/v1/admin/queues/invoices/items?status=abandoned')).status, 400);
    assert.equal((await adminCall('GET', '/v1/admin/queues/nope/items?status=review')).status, 404);
    const one = await adminCall('GET', `/v1/admin/items/${a.id}`);
    assert.deepEqual([one.status, one.json.payload, one.json.outcome], [200, { secretish: 'payload-text' }, 'system']);
    // Only an item in review can be resolved.
    const notReview = await adminCall('POST', `/v1/admin/items/${b.id}/resolve`, { to: 'done' });
    assert.deepEqual([notReview.status, notReview.json.error], [409, 'invalid_state']);
    assert.equal((await adminCall('POST', `/v1/admin/items/${a.id}/resolve`, { to: 'later' })).status, 400);
    const resolved = await adminCall('POST', `/v1/admin/items/${a.id}/resolve`, { to: 'new' });
    assert.deepEqual([resolved.status, resolved.json.status], [200, 'new']);
    const [event] = await events('queue.item.resolve');
    assert.deepEqual([event.actor, event.item.id, event.from, event.to, event.reason], ['admin-key', a.id, 'review', 'new', 'admin']);
    // The admin key decides as the admin key: no person, not via the console (those are the console's resolve).
    assert.deepEqual([event.queue, event.item.reference, event.attempt, 'user' in event, 'via' in event], ['invoices', 'X-1', 1, false, false]);
    const [again] = await claimItems({ watcher: 'w2' });
    assert.deepEqual([again.id, again.attempt], [a.id, 2]);
    // Without the admin key, or with a client key: 401.
    for (const auth of [undefined, key]) {
      assert.equal((await call(admin, 'GET', '/v1/admin/queues/invoices/items?status=review', { auth })).status, 401);
      assert.equal((await call(admin, 'GET', `/v1/admin/items/${a.id}`, { auth })).status, 401);
      assert.equal((await call(admin, 'POST', `/v1/admin/items/${b.id}/resolve`, { auth, body: { to: 'done' } })).status, 401);
    }
  });
});

test('resolve(db, id, to, by): records by\'s fields and reason; only new, done or failed; an id that is no item is 404', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool, control, events, item }) => {
    await addItems([{ reference: 'R-1', payload: {} }]);
    const [a] = await claimItems();
    await post(`/v1/items/${a.id}/complete`, { lockToken: a.lockToken, outcome: 'system', submitted: true });
    await assert.rejects(control.queues.resolve(pool, a.id, 'review', { fields: { actor: 'x' }, reason: 'x' }), TypeError);
    for (const id of ['0', '01', 'x', '9'.repeat(20)]) assert.equal((await control.queues.resolve(pool, id, 'done', { fields: { actor: 'x' }, reason: 'x' })).error, 404, id);
    const by = { fields: { actor: 'user:s-1', user: { subject: 's-1', name: 'Ada', role: 'admin' }, via: 'console' }, reason: 'console' };
    const done = await control.queues.resolve(pool, a.id, 'done', by);
    assert.equal(done.item.status, 'done');
    assert.equal((await item(a.id)).failure_kind, null);
    const again = await control.queues.resolve(pool, a.id, 'new', by);
    assert.deepEqual([again.error, again.code, again.queue, again.status], [409, 'invalid_state', 'invoices', 'done']);
    const [event] = await events('queue.item.resolve');
    assert.deepEqual([event.actor, event.user, event.via, event.reason, event.to], ['user:s-1', by.fields.user, 'console', 'console', 'done']);
  });
});

test('admin: the list shows why an item is in review, as the review list does, and only for an item in review', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool, control, adminCall }) => {
    await addItems([{ reference: 'S-1', payload: {} }, { reference: 'L-1', payload: {} }, { reference: 'D-1', payload: {} }, { reference: 'B-1', payload: {} }]);
    const [s1, l1, d1, b1] = await claimItems();
    await post(`/v1/items/${s1.id}/complete`, { lockToken: s1.lockToken, outcome: 'system', submitted: true });
    await pool.query("UPDATE items SET locked_until = now() - interval '1 second' WHERE id = $1", [l1.id]);
    assert.equal((await control.queues.sweep()).review, 1);
    await pool.query('UPDATE items SET deferrals = 1 WHERE id = $1', [d1.id]);
    assert.equal((await post(`/v1/items/${d1.id}/defer`, { lockToken: d1.lockToken, until: ahead(600), maxDeferrals: 1 })).json.status, 'review');
    await post(`/v1/items/${b1.id}/complete`, { lockToken: b1.lockToken, outcome: 'business' });
    const review = await adminCall('GET', '/v1/admin/queues/invoices/items?status=review');
    assert.deepEqual(review.json.items.map((i) => [i.reference, i.reason]), [['S-1', 'submitted'], ['L-1', 'lock_expired'], ['D-1', 'deferred']]);
    const failed = await adminCall('GET', '/v1/admin/queues/invoices/items?status=failed');
    assert.deepEqual(failed.json.items.map((i) => [i.reference, i.failureKind, 'reason' in i]), [['B-1', 'business', false]]);
    assert.equal((await adminCall('GET', `/v1/admin/items/${s1.id}`)).json.reason, 'submitted');
  });
});

test('cancel takes a waiting item, new or deferred, and never one a bot holds; a cancelled item is never handed out', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, adminCall, events, item, call, admin, service, key, pool }) => {
    const r = await addItems([{ reference: 'C-1', payload: {} }, { reference: 'C-2', payload: {} }, { reference: 'C-3', payload: {}, deferUntil: ahead(3600) }]);
    const [a, b, d] = r.added.map((x) => x.id);
    const [held] = await claimItems({ max: 1 });
    assert.equal(held.id, a, 'a is in progress');
    const refused = await adminCall('POST', `/v1/admin/items/${a}/cancel`);
    assert.deepEqual([refused.status, refused.json], [409, { error: 'invalid_state', message: 'Only an item that waits can be cancelled.' }]);
    assert.equal((await item(a)).status, 'in_progress', 'the item a bot holds is as it was');
    const done = await adminCall('POST', `/v1/admin/items/${b}/cancel`);
    assert.equal(done.status, 200, done.text);
    assert.deepEqual(pick(done.json, ['id', 'queue', 'reference', 'status', 'failureKind', 'attempts']), { id: b, queue: 'invoices', reference: 'C-2', status: 'failed', failureKind: 'cancelled', attempts: 0 });
    assert.deepEqual(await claimItems({ max: 5, watcher: 'w2' }), [], 'b is never handed out');
    const deferred = await adminCall('POST', `/v1/admin/items/${d}/cancel`);
    assert.deepEqual([deferred.status, deferred.json.status, deferred.json.failureKind, 'deferUntil' in deferred.json], [200, 'failed', 'cancelled', false]);
    assert.deepEqual(pick(await item(d), ['status', 'failure_kind', 'defer_until']), { status: 'failed', failure_kind: 'cancelled', defer_until: null });
    // A cancelled item no longer waits; neither does a done one or one in review.
    assert.deepEqual([(await adminCall('POST', `/v1/admin/items/${b}/cancel`)).status, (await item(b)).failure_kind], [409, 'cancelled']);
    // No such item, and an id that is no item: 404.
    for (const id of ['999999999', '0', '01', 'x', '9'.repeat(20)]) {
      const none = await adminCall('POST', `/v1/admin/items/${id}/cancel`);
      assert.deepEqual([none.status, none.json], [404, { error: 'not_found', message: 'There is no such item.' }], id);
    }
    // queue.item.resolve: from the status it had, to failed, reason cancel, the admin key; key.use names items.cancel.
    const resolves = await events('queue.item.resolve');
    assert.deepEqual(resolves.map((e) => [e.actor, e.queue, e.item.id, e.item.reference, e.from, e.to, e.reason, e.attempt]), [
      ['admin-key', 'invoices', b, 'C-2', 'new', 'failed', 'cancel', 0],
      ['admin-key', 'invoices', d, 'C-3', 'deferred', 'failed', 'cancel', 0],
    ]);
    assert.ok((await events('key.use')).some((e) => e.action === 'items.cancel' && e.outcome === 'ok'));
    // It shows where a failed item shows, with its failure kind, and nowhere a waiting item or one in review shows.
    const failed = await adminCall('GET', '/v1/admin/queues/invoices/items?status=failed');
    assert.deepEqual(failed.json.items.map((i) => [i.id, i.failureKind, 'reason' in i]), [[b, 'cancelled', false], [d, 'cancelled', false]]);
    assert.deepEqual((await adminCall('GET', '/v1/admin/queues/invoices/items?status=new')).json.items, []);
    assert.deepEqual((await call(service, 'GET', '/v1/review', { auth: key })).json.items, []);
    const metrics = await createMetrics({ pool, cacheMs: 0, machines: false, feeds: true, prefix: ROLES.queue.metricsPrefix }).render();
    assert.match(metrics, /^rpa_queue_items\{queue="invoices",status="new"\} 0$/m);
    assert.match(metrics, /^rpa_queue_items\{queue="invoices",status="deferred"\} 0$/m);
    assert.match(metrics, /^rpa_queue_feeds_demand\{feeds="browser"\} 1$/m, 'the item in progress alone: the cancelled ones are no demand');
    // Without the admin key, or with a client key: 401, nothing changed.
    for (const auth of [undefined, key]) assert.equal((await call(admin, 'POST', `/v1/admin/items/${a}/cancel`, { auth })).status, 401);
    assert.equal((await item(a)).status, 'in_progress');
  });
});

test('a cancel and a claim of one waiting item at the same moment: exactly one wins', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, adminCall, post, item }) => {
    const wins = { cancel: 0, claim: 0 };
    for (let i = 0; i < 20; i++) {
      const { added: [{ id }] } = await addItems([{ payload: { i } }]);
      const [c, k] = await Promise.all([adminCall('POST', `/v1/admin/items/${id}/cancel`), claimItems({ max: 1 })]);
      assert.equal((c.status === 200) !== (k.length === 1), true, `round ${i}: cancel ${c.status}, claim ${k.length}`);
      const row = await item(id);
      if (c.status === 200) {
        wins.cancel++;
        assert.deepEqual([row.status, row.failure_kind], ['failed', 'cancelled']);
      } else {
        wins.claim++;
        assert.deepEqual([c.status, c.json.error, row.status, k[0].id], [409, 'invalid_state', 'in_progress', id]);
        assert.equal((await post(`/v1/items/${id}/complete`, { lockToken: k[0].lockToken, outcome: 'done' })).status, 200);
      }
    }
    assert.equal(wins.cancel + wins.claim, 20);
    assert.deepEqual(await claimItems({ max: 50 }), [], 'no cancelled item is ever handed out');
  });
});

test('rpa_queue_oldest_ready_seconds: how long the oldest item that can be handed out has been able to be, from when it could first be', { skip: dbSkip }, async () => {
  await withQueues(async ({ pool, control, addItems, claimItems, item }) => {
    await makeQueues(pool, ['empty']);
    const metrics = createMetrics({ pool, cacheMs: 0, machines: false, feeds: true, prefix: ROLES.queue.metricsPrefix });
    const gauge = async (queue) => {
      const m = new RegExp(`^rpa_queue_oldest_ready_seconds\\{queue="${queue}"\\} ([0-9]+)$`, 'm').exec(await metrics.render());
      return m === null ? undefined : Number(m[1]);
    };
    // invoices: one item added 90 seconds ago (its times moved back by 90 s).
    const { added: [{ id: web }] } = await addItems([{ payload: {} }]);
    await pool.query("UPDATE items SET created_at = created_at - interval '90 seconds', ready_at = ready_at - interval '90 seconds', updated_at = updated_at - interval '90 seconds' WHERE id = $1", [web]);
    // orders: one item added now with deferUntil an hour ahead.
    const { added: [{ id: desk }] } = await addItems([{ payload: {}, deferUntil: ahead(3600) }], 'orders');
    const waited = await gauge('invoices');
    assert.ok(waited >= 90 && waited < 150, `about 90: ${waited}`);
    assert.equal(await gauge('orders'), 0, 'a deferred item cannot be handed out yet');
    assert.equal(await gauge('empty'), 0, 'a queue with nothing waiting has a sample of 0, not an absent series');
    // An hour and ten seconds later (its times moved back by 3,610 s): the sweeper returns it to new, and it counts from
    // when it became due, not from when it was added.
    await pool.query(`UPDATE items SET created_at = created_at - interval '3610 seconds', ready_at = ready_at - interval '3610 seconds',
                      defer_until = defer_until - interval '3610 seconds', updated_at = updated_at - interval '3610 seconds' WHERE id = $1`, [desk]);
    assert.equal((await control.queues.sweep()).ready, 1);
    assert.equal((await item(desk)).status, 'new');
    const due = await gauge('orders');
    assert.ok(due >= 10 && due < 60, `about 10, not about 3,610: ${due}`);
    // An item in progress is not counted: invoices then has none that can be handed out.
    assert.deepEqual((await claimItems()).map((i) => i.id), [web]);
    assert.equal(await gauge('invoices'), 0);
  });
});

test('the sweeper deletes done and failed items past the queue\'s retention, and nothing else', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool, control, item }) => {
    await addItems([{ payload: {} }, { payload: {} }, { payload: {} }]);
    const [a, b, c] = await claimItems();
    await post(`/v1/items/${a.id}/complete`, { lockToken: a.lockToken, outcome: 'done' });
    await post(`/v1/items/${b.id}/complete`, { lockToken: b.lockToken, outcome: 'system', submitted: true });
    await pool.query("UPDATE items SET updated_at = now() - interval '31 days'");
    assert.equal((await control.queues.sweep()).deleted, 1);
    assert.equal(await item(a.id), undefined);
    assert.equal((await item(b.id)).status, 'review', 'review is kept until an admin resolves it');
    assert.equal((await item(c.id)).status, 'in_progress');
  });
});

test('no audit event or log line holds a payload, a result or an error text', { skip: dbSkip }, async () => {
  await withQueues(async ({ addItems, claimItems, post, pool, control, mem }) => {
    const marker = 'marker-7f3k2-not-for-logs';
    await addItems([{ reference: 'M-1', payload: { m: marker } }, { payload: { m: marker } }, { payload: { m: marker } }]);
    const [a, b, c] = await claimItems();
    await post(`/v1/items/${a.id}/complete`, { lockToken: a.lockToken, outcome: 'business', error: marker, result: { m: marker } });
    await post(`/v1/items/${b.id}/complete`, { lockToken: b.lockToken, outcome: 'system', submitted: true, error: marker });
    await pool.query("UPDATE items SET locked_until = now() - interval '1 second' WHERE id = $1", [c.id]);
    await control.queues.sweep();
    await post('/v1/queues/invoices/next', { max: 5, waitMs: 0, lockSeconds: 60, watcher: 'editor', limit: 1, peek: true });
    await until(async () => (await pool.query("SELECT 1 FROM audit_outbox WHERE event->>'event' = 'queue.peek'")).rows.length === 1);
    const outbox = await pool.query("SELECT event::text AS text FROM audit_outbox WHERE event->>'event' LIKE 'queue.%'");
    assert.ok(outbox.rows.length >= 4);
    for (const r of outbox.rows) assert.doesNotMatch(r.text, new RegExp(marker));
    assert.doesNotMatch(mem.text(), new RegExp(marker));
  });
});

test('a header given more than once is refused: two Authorization headers on a client key\'s routes are 401, the valid key first or second, and change nothing', { skip: dbSkip }, async () => {
  await withQueues(async ({ pool, key, other, auditKey, service }) => {
    const items = async () => (await pool.query('SELECT count(*)::int AS n FROM items')).rows[0].n;
    const posted = async () => (await pool.query("SELECT count(*)::int AS n FROM audit_outbox WHERE source LIKE 'rpa-node:%'")).rows[0].n;
    const event = { v: 1, id: randomUUID(), time: new Date().toISOString(), instance: randomUUID(), seq: 0, event: 'bot.run' };
    // Over a real HTTP/1.1 connection, the headers exactly as written (fetch would join two Authorization headers).
    const send = (method, path, keys, { type, body = '' } = {}) => raw(service, `${method} ${path} HTTP/1.1\r\nHost: rpa.example.com\r\n`
      + keys.map((k) => `Authorization: Bearer ${k}\r\n`).join('')
      + [].concat(type ?? []).map((t) => `Content-Type: ${t}\r\n`).join('')
      + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    const routes = [
      ['POST', '/v1/queues/invoices/items', key, { type: 'application/json', body: JSON.stringify({ items: [{ payload: { n: 1 } }] }) }],
      ['GET', '/v1/review', key, {}],
      ['POST', '/v1/audit', auditKey, { type: 'application/x-ndjson', body: `${JSON.stringify(event)}\n` }],
    ];
    for (const [method, path, valid, request] of routes) {
      for (const keys of [[valid, other], [other, valid], [valid, valid]]) {
        const r = await send(method, path, keys, request);
        assert.match(r.data, /^HTTP\/1\.1 401 /, `${method} ${path} with ${keys.map((k) => (k === valid ? 'the valid key' : 'another key')).join(', ')}: ${r.data}`);
        assert.match(r.data, /"error":"unauthorized"/);
      }
    }
    // Content-Type given twice on the audit intake: 400 invalid_message.
    const ndjson = 'application/x-ndjson';
    const typeTwice = await send('POST', '/v1/audit', [auditKey], { type: [ndjson, ndjson], body: `${JSON.stringify(event)}\n` });
    assert.match(typeTwice.data, /^HTTP\/1\.1 400 /, typeTwice.data);
    assert.match(typeTwice.data, /"error":"invalid_message"/);
    assert.equal(await items(), 0, 'no item was added');
    assert.equal(await posted(), 0, 'no audit event was stored');
    // The same requests with the header once are taken.
    for (const [method, path, valid, request] of routes) {
      const r = await send(method, path, [valid], request);
      assert.match(r.data, /^HTTP\/1\.1 200 /, `${method} ${path}: ${r.data}`);
    }
    assert.equal(await items(), 1);
    assert.equal(await posted(), 1);
  });
});

// ---- without a database

test('an audit key is refused 403 by name on every queue route, before its path or body is read', async () => {
  const untouched = { query: () => assert.fail('no database read'), connect: () => assert.fail('no database write') };
  const looked = [];
  const queues = createQueues({
    pool: untouched, writes: untouched, log: memoryLog().log, audit: { emit: () => assert.fail('no event') }, sweepMs: 0, role: ROLES.queue,
    // Its lists name a queue all the same: the refusal is by kind, not by an empty list.
    lookupClientKey: async (k) => {
      looked.push(k);
      return { id: '00000000-0000-4000-8000-000000000001', name: 'audit', pools: [], queues: ['invoices'], audit: true };
    },
  });
  const secret = issueSecret('clientKey').secret;
  const cases = [
    [queues.queueRoute, '/v1/queues/invoices/items'],
    [queues.queueRoute, '/v1/queues/invoices/next'],
    [queues.itemRoute, '/v1/items/1/complete'],
    [queues.itemRoute, '/v1/items/1/extend'],
    [queues.itemRoute, '/v1/items/1/defer'],
  ];
  try {
    for (const [handler, path] of cases) {
      // A request whose body cannot be read: reading it would throw.
      const req = { rawHeaders: ['Authorization', `Bearer ${secret}`], headers: { authorization: `Bearer ${secret}` }, on: () => assert.fail('body read'), once: () => assert.fail('body read') };
      const answers = [];
      await handler(req, { headersSent: false, destroyed: false, once: () => assert.fail('waited') }, {
        path,
        error: (status, code, message) => answers.push({ status, code, message }),
        json: () => assert.fail('answered 200'),
      });
      assert.deepEqual(answers, [{ status: 403, code: 'forbidden', message: QUEUE_MESSAGES.audit_key }], path);
    }
    assert.equal(QUEUE_MESSAGES.audit_key, 'This client key is an audit key: it only posts audit events.');
    assert.equal(looked.length, cases.length);
  } finally {
    await queues.close();
  }
});

test('a read-only key is refused 403 by name on every queue route, before its path or body is read', async () => {
  const untouched = { query: () => assert.fail('no database read'), connect: () => assert.fail('no database write') };
  const queues = createQueues({
    pool: untouched, writes: untouched, log: memoryLog().log, audit: { emit: () => assert.fail('no event') }, sweepMs: 0, role: ROLES.queue,
    // Its lists name a queue all the same (the database never holds such a key): the refusal is by kind, not by an empty list.
    lookupClientKey: async () => ({ id: '00000000-0000-4000-8000-000000000002', name: 'scaler', pools: [], queues: ['invoices'], audit: false, readOnly: true, readPools: ['finance'] }),
  });
  const secret = issueSecret('clientKey').secret;
  try {
    for (const [handler, path] of [
      [queues.queueRoute, '/v1/queues/invoices/items'],
      [queues.queueRoute, '/v1/queues/invoices/next'],
      [queues.itemRoute, '/v1/items/1/complete'],
      [queues.itemRoute, '/v1/items/1/extend'],
      [queues.itemRoute, '/v1/items/1/defer'],
    ]) {
      const req = { rawHeaders: ['Authorization', `Bearer ${secret}`], headers: { authorization: `Bearer ${secret}` }, on: () => assert.fail('body read'), once: () => assert.fail('body read') };
      const answers = [];
      await handler(req, { headersSent: false, destroyed: false, once: () => assert.fail('waited') }, {
        path,
        error: (status, code, message) => answers.push({ status, code, message }),
        json: () => assert.fail('answered 200'),
      });
      assert.deepEqual(answers, [{ status: 403, code: 'forbidden', message: QUEUE_MESSAGES.read_only_key }], path);
    }
    assert.equal(QUEUE_MESSAGES.read_only_key, 'This client key is read-only: it only reads the machines and capacity of its pools.');
  } finally {
    await queues.close();
  }
});

/**
 * The add route on a service listener of its own, over a stand-in database: the key and the queue are found, and each
 * add's transaction takes a connection from `writes` (counted: open now, most open at once) and inserts its items.
 * hold(): from then on a transaction waits after it took its connection, until the function hold() returns is called
 * (an add being worked).
 * limits: the listener's (a test of the request time limit passes short ones).
 */
async function withAddRoute(fn, limits = {}) {
  // Three client keys: A, B and C.
  const keys = Object.fromEntries(['A', 'B', 'C'].map((name) => [name, issueSecret('clientKey').secret]));
  const idOf = new Map(Object.entries(keys).map(([name, secret]) => [secret, `key-${name}`]));
  const db = { open: 0, most: 0, connects: 0, inserted: 0, held: undefined };
  let nextId = 1;
  const client = {
    query: async (text) => {
      if (/^INSERT INTO items/.test(text)) {
        db.inserted++;
        return { rows: [{ id: nextId++ }] };
      }
      // The key still holds (the first statement of each transaction).
      if (/^SELECT 1 AS holds FROM client_keys/.test(text)) return { rows: [{ holds: 1 }] };
      return { rows: [] };
    },
    release: () => {
      db.open--;
    },
  };
  const writes = {
    query: () => assert.fail('an add writes in a transaction'),
    connect: async () => {
      db.open++;
      db.connects++;
      db.most = Math.max(db.most, db.open);
      if (db.held) await db.held.promise;
      return client;
    },
  };
  const pool = { query: async () => ({ rows: [{ name: 'invoices', max_attempts: 3, visibility_s: 3600, target: 'browser' }] }) };
  const { log } = memoryLog();
  const queues = createQueues({
    pool, writes, log, audit: { emit: () => {} }, sweepMs: 0, role: ROLES.queue, lookupClientKey: async (k) => ({ id: idOf.get(k), queues: ['invoices'] }),
  });
  const service = createListener('service', { log, proxies: proxyList([]), limits });
  service.route('POST', { prefix: '/v1/queues/' }, queues.queueRoute);
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  const { port } = service.server.address();
  const body = (n = 1) => JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ reference: `r-${nextRef++}-${i}`, payload: { n: i } })) });
  let nextRef = 1;
  /** An add by hand, with client key `key` (A, B or C): the head and the first `sent` bytes of the body now, the rest with finish(). */
  const sendAdd = (text, { sent = text.length, key = 'A' } = {}) => {
    const socket = connect(port, '127.0.0.1');
    let data = '';
    socket.setEncoding('latin1');
    socket.on('data', (d) => (data += d));
    socket.on('error', () => {});
    const closed = new Promise((resolve) => socket.on('close', resolve));
    socket.write(
      `POST /v1/queues/invoices/items HTTP/1.1\r\nHost: rpa.example.com\r\nAuthorization: Bearer ${keys[key]}\r\nContent-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text.slice(0, sent)}`,
    );
    let settled = false;
    const answer = closed.then(() => {
      settled = true;
      return { status: Number(/^HTTP\/1\.1 ([0-9]{3}) /.exec(data)?.[1]), data };
    });
    return {
      finish: () => socket.write(text.slice(sent)),
      leave: () => socket.destroy(),
      answer,
      get settled() {
        return settled;
      },
    };
  };
  const hold = () => {
    let release;
    db.held = { promise: new Promise((resolve) => (release = resolve)) };
    return () => {
      db.held = undefined;
      release();
    };
  };
  try {
    await fn({ queues, db, body, sendAdd, hold });
  } finally {
    await new Promise((resolve) => {
      service.server.close(resolve);
      service.server.closeAllConnections();
    });
    await queues.close();
  }
}

const waitUntil = async (check, what, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await sleep(20);
  }
};

test('adds take turns: with every turn held by an add being read, the next waits unread, then completes when one ends', { timeout: 20_000 }, async () => {
  await withAddRoute(async ({ queues, db, body, sendAdd }) => {
    assert.equal(ADD_TURNS, 2);
    // Two adds whose bodies arrive slowly, of keys A and B: each holds a turn while it is read.
    const slow = ['A', 'B'].map((key) => sendAdd(body(3), { sent: 10, key }));
    await waitUntil(() => queues.adds.busy === ADD_TURNS, 'every turn is held');
    // An add of key C sends all of its body; it waits for a turn before any of it is read.
    const next = sendAdd(body(1), { key: 'C' });
    await waitUntil(() => queues.adds.waiting === 1, 'the next add waits');
    await sleep(200);
    assert.equal(next.settled, false, 'not answered while every turn is held');
    assert.equal(queues.adds.waiting, 1);
    assert.equal(db.connects, 0, 'no add has a database connection yet: the held ones are still being read, the next one waits');
    // One held add ends: its turn goes to the waiting one, which completes.
    slow[0].finish();
    assert.equal((await slow[0].answer).status, 200);
    const done = await next.answer;
    assert.equal(done.status, 200, done.data);
    assert.match(done.data, /"added":\[\{"index":0,"id":"[0-9]+"\}\]/);
    assert.equal(queues.adds.waiting, 0);
    slow[1].finish();
    assert.equal((await slow[1].answer).status, 200);
    assert.deepEqual(queues.adds, { busy: 0, waiting: 0 }, 'every turn came back');
    assert.equal(db.inserted, 3 + 1 + 3);
    assert.ok(db.most <= ADD_TURNS, `at most ${ADD_TURNS} adds had a database connection at once (${db.most})`);
  });
});

test('adds take turns fairly between client keys: one key holding its share does not hold back another key', { timeout: 20_000 }, async () => {
  await withAddRoute(async ({ queues, body, sendAdd }) => {
    // Key A holds its share (one of the two turns) with an add being read slowly.
    const slowA = sendAdd(body(1), { sent: 5, key: 'A' });
    await waitUntil(() => queues.adds.busy === 1, 'key A holds a turn');
    // A's next add waits behind its own, though a turn is free.
    const nextA = sendAdd(body(1), { key: 'A' });
    await waitUntil(() => queues.adds.waiting === 1, 'A\'s next add waits');
    // An add of key B is read at once and completes, past A's waiting add.
    const b = sendAdd(body(1), { key: 'B' });
    assert.equal((await b.answer).status, 200);
    assert.equal(nextA.settled, false, 'A\'s next add still waits for A\'s first');
    assert.deepEqual(queues.adds, { busy: 1, waiting: 1 });
    // A third add of A that goes away while it waits frees nothing it did not hold.
    const leaving = sendAdd(body(1), { key: 'A' });
    await waitUntil(() => queues.adds.waiting === 2, 'two adds of A wait');
    leaving.leave();
    await waitUntil(() => queues.adds.waiting === 1, 'the add that went away left the line');
    assert.equal(queues.adds.busy, 1, 'A\'s first add still holds its turn');
    await sleep(100);
    assert.equal(nextA.settled, false, 'and A\'s next add still waits for it');
    // A's first ends: A's next gets its turn.
    slowA.finish();
    assert.equal((await slowA.answer).status, 200);
    assert.equal((await nextA.answer).status, 200);
    assert.deepEqual(queues.adds, { busy: 0, waiting: 0 });
  });
});

test('adds take turns: a waiting add whose caller goes away leaves the line and takes no turn', { timeout: 20_000 }, async () => {
  await withAddRoute(async ({ queues, body, sendAdd }) => {
    const slow = ['A', 'B'].map((key) => sendAdd(body(1), { sent: 5, key }));
    await waitUntil(() => queues.adds.busy === ADD_TURNS, 'every turn is held');
    const gone = sendAdd(body(1), { key: 'C' });
    const stays = sendAdd(body(1), { key: 'C' });
    await waitUntil(() => queues.adds.waiting === 2, 'two adds wait');
    gone.leave();
    await waitUntil(() => queues.adds.waiting === 1, 'the add whose caller went away left the line');
    assert.equal(queues.adds.busy, ADD_TURNS, 'it freed no turn');
    for (const s of slow) s.finish();
    for (const s of slow) assert.equal((await s.answer).status, 200);
    assert.equal((await stays.answer).status, 200, 'the add behind it got its turn');
    assert.deepEqual(queues.adds, { busy: 0, waiting: 0 }, 'the add that left took no turn');
    assert.equal((await sendAdd(body(1), { key: 'C' }).answer).status, 200, 'and a new add is worked at once');
  });
});

test('adds take turns: a waiting add past the request time limit is ended by the listener and leaves the line', { timeout: 20_000 }, async () => {
  const limits = { headersTimeout: 300, requestTimeout: 600, connectionsCheckingInterval: 50 };
  await withAddRoute(async ({ queues, body, sendAdd, hold }) => {
    // The turns are held by adds being worked (their bodies are read, their transactions wait), which the request time
    // limit no longer covers.
    const letGo = hold();
    const working = ['A', 'B'].map((key) => sendAdd(body(1), { key }));
    await waitUntil(() => queues.adds.busy === ADD_TURNS, 'every turn is held');
    // A waiting add whose body has not all arrived: past the limit the listener ends it, as any slow request.
    const late = sendAdd(body(1), { sent: 5, key: 'C' });
    await waitUntil(() => queues.adds.waiting === 1, 'the add waits');
    const ended = await late.answer;
    assert.match(ended.data, /^HTTP\/1\.1 408 /, 'the listener\'s answer to a request not received in time');
    await waitUntil(() => queues.adds.waiting === 0, 'the ended add left the line');
    letGo();
    for (const w of working) assert.equal((await w.answer).status, 200);
    assert.deepEqual(queues.adds, { busy: 0, waiting: 0 });
  }, limits);
});

test('adds take turns: small adds of two keys are worked side by side, and many at once are all answered', { timeout: 20_000 }, async () => {
  await withAddRoute(async ({ queues, db, body, sendAdd }) => {
    // Two small adds of two keys at once are worked at the same time: each takes its connection while the other holds
    // its own, so neither waited for the other.
    let arrived = 0;
    let all;
    const together = new Promise((resolve) => (all = resolve));
    db.held = {
      get promise() {
        arrived++;
        if (arrived === ADD_TURNS) all();
        return together;
      },
    };
    const pair = ['A', 'B'].map((key) => sendAdd(body(1), { key }));
    const met = await Promise.race([together.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
    assert.equal(met, true, `the ${ADD_TURNS} small adds were worked at the same time`);
    assert.equal(queues.adds.waiting, 0, 'neither waited for a turn');
    db.held = undefined;
    for (const p of pair) assert.equal((await p.answer).status, 200);
    // Five times the turns at once, from three keys: every one is answered, never more than ADD_TURNS worked at once.
    const many = Array.from({ length: 5 * ADD_TURNS }, (_, i) => sendAdd(body(2), { key: 'ABC'[i % 3] }));
    for (const m of many) assert.equal((await m.answer).status, 200);
    assert.ok(db.most <= ADD_TURNS, `at most ${ADD_TURNS} at once (${db.most})`);
    assert.deepEqual(queues.adds, { busy: 0, waiting: 0 });
  });
});

test('createTurns: a key holds at most half of the turns (rounded up), and never all of them when there are more', () => {
  const share = (count) => createTurns(count).perKey;
  assert.deepEqual([1, 2, 3, 4, 5, 8].map(share), [1, 1, 2, 2, 3, 4]);
  assert.equal(createTurns(ADD_TURNS).perKey, 1);
});

test('reviewReason: submitted when the claimer reported a system failure, else lock_expired', () => {
  assert.equal(reviewReason({ status: 'review', outcome: 'system' }), 'submitted');
  assert.equal(reviewReason({ status: 'review', outcome: null }), 'lock_expired');
});
