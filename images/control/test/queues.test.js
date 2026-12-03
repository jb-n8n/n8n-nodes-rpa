// Work queues (src/queues.mjs) against a fresh, migrated database, through the service and admin listeners: adding,
// claiming (with the long poll, the watcher's limit and the cap per key), complete (and its repeat), extend, defer,
// peek, the sweeper, the review routes of the admin API, and what is never recorded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUEUE_NEXT } from '../protocol/limits.mjs';
import { parseQueueAddAnswer, parseQueueClaimAnswer, parseQueueItemAnswer } from '../protocol/messages.mjs';
import { ADMIN_KEY_ACTOR } from '../src/admin.mjs';
import { createClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { createQueues, QUEUE_MESSAGES, reviewReason } from '../src/queues.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';

const ADMIN_KEY = issueSecret('adminKey').secret;
const DB_URL = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`;
const config = () => loadConfig(
  {
    RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com',
    RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url',
    RPA_CONTROL_ADMIN_KEY_FILE: '/run/secrets/admin-key',
    RPA_CONTROL_ADMIN_KEY_EXPIRES: '2999-01-01T00:00:00Z',
  },
  { readFile: (path) => ({ '/run/secrets/db-url': DB_URL, '/run/secrets/admin-key': ADMIN_KEY })[path] },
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

/**
 * A control on a fresh database with the queues `invoices` and `orders`, a client key for `invoices` (and `Orders` in
 * another case), one for `orders` only, and helpers that call the routes.
 */
async function withQueues(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await pool.query("INSERT INTO queues (name) VALUES ('invoices'), ('orders')");
    const key = (await createClientKey(pool, { name: 'n8n', queues: ['Invoices', 'ORDERS'], by: ADMIN_KEY_ACTOR })).secret;
    const other = (await createClientKey(pool, { name: 'other', queues: ['orders'], by: ADMIN_KEY_ACTOR })).secret;
    const auditKey = (await createClientKey(pool, { name: 'siem', audit: true, by: ADMIN_KEY_ACTOR })).secret;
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
      await fn({ pool, control, key, other, auditKey, post, addItems, claimItems, item, events, adminCall, call, service, admin, mem });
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
    assert.deepEqual(parseQueueItemAnswer(done.text), { id: c.id, status: 'done', attempt: 1 });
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
      { id, status: 'new', attempt: 1 },
      { id, status: 'new', attempt: 2 },
      { id, status: 'failed', attempt: 3, failureKind: 'system' },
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
      { id: a.id, status: 'failed', attempt: 1, failureKind: 'business' });
    assert.deepEqual((await post(`/v1/items/${b.id}/complete`, { lockToken: b.lockToken, outcome: 'system', submitted: true })).json,
      { id: b.id, status: 'review', attempt: 1, failureKind: 'system' });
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
    assert.deepEqual(late.json, { id: c.id, status: 'done', attempt: 1 });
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
      { id: a.id, status: 'failed', attempt: 1, failureKind: 'business' });
    assert.deepEqual((await post(`/v1/items/${b.id}/complete`, { lockToken: b.lockToken, outcome: 'system', submitted: false })).json,
      { id: b.id, status: 'new', attempt: 1 });
    assert.deepEqual((await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'system', submitted: true })).json,
      { id: c.id, status: 'review', attempt: 1, failureKind: 'system' });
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
    assert.deepEqual(deferred.json, { id: b.id, status: 'deferred', attempt: 0, deferUntil: later });
    assert.equal((await post(`/v1/items/${b.id}/complete`, { lockToken: b.lockToken, outcome: 'done' })).json.error, 'lock_lost');
    await pool.query("UPDATE items SET defer_until = now() - interval '1 second' WHERE id = $1", [b.id]);
    assert.equal((await control.queues.sweep()).ready, 1);
    assert.equal((await item(b.id)).status, 'new');
    const [again] = await claimItems();
    assert.deepEqual([again.id, again.attempt], [b.id, 1]);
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
    await until(() => control.queues.waiting === 1);
    control.queues.endAll();
    const r = await waiting;
    assert.deepEqual([r.status, r.json.error, r.headers.get('retry-after')], [503, 'not_leader', '1']);
    assert.deepEqual(await claimItems(), []);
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

// ---- without a database

test('an audit key is refused 403 by name on every queue route, before its path or body is read', async () => {
  const untouched = { query: () => assert.fail('no database read'), connect: () => assert.fail('no database write') };
  const looked = [];
  const queues = createQueues({
    pool: untouched, writes: untouched, log: memoryLog().log, audit: { emit: () => assert.fail('no event') }, sweepMs: 0,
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
      const req = { headers: { authorization: `Bearer ${secret}` }, on: () => assert.fail('body read'), once: () => assert.fail('body read') };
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

test('reviewReason: submitted when the claimer reported a system failure, else lock_expired', () => {
  assert.equal(reviewReason({ status: 'review', outcome: 'system' }), 'submitted');
  assert.equal(reviewReason({ status: 'review', outcome: null }), 'lock_expired');
});
