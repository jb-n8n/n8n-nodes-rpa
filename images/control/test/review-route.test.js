// GET /v1/review on RPA Queue's service listener: the work queue items in review of the queues a client key names. First
// with a stand-in key lookup and pool (who is refused, and before what), then on a database through the queue routes
// themselves (the three reasons, the scope, the cap and what an item never shows).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTROL_PATHS, QUEUE_LIMITS } from '../protocol/limits.mjs';
import { newSecret, parseQueueClaimAnswer } from '../protocol/messages.mjs';
import { ADMIN_KEY_ACTOR } from '../src/admin.mjs';
import { createClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { QUEUE_MESSAGES } from '../src/queues.mjs';
import { reviewRoute } from '../src/review-route.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { ROLES } from '../src/role.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, makeQueues, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';

const FORBIDDEN = { error: 'forbidden', message: 'This client key is an audit key: it only posts audit events.' };

test('the protocol names the path and the cap', () => {
  assert.equal(CONTROL_PATHS.review, '/v1/review');
  assert.equal(QUEUE_LIMITS.maxReviewItems, 100);
});

/** The route alone on a listener, with a stand-in key lookup and a pool that counts its queries. */
async function withRoute(fn, { keys = {}, lookupFails = false } = {}) {
  const { log } = memoryLog();
  const service = createListener('service', { log, proxies: proxyList([]) });
  let lookups = 0;
  const queries = [];
  service.route('GET', CONTROL_PATHS.review, reviewRoute({
    pool: { query: async (sql, params) => { queries.push({ sql, params }); return { rows: [{ total: 0 }] }; } },
    lookupClientKey: async (key) => {
      lookups++;
      if (lookupFails) throw new Error('database down');
      return keys[key];
    },
    log,
  }));
  await new Promise((resolve) => service.server.listen({ host: '127.0.0.1', port: 0 }, resolve));
  const base = `http://127.0.0.1:${service.server.address().port}`;
  try {
    await fn({ base, lookups: () => lookups, queries });
  } finally {
    await new Promise((resolve) => { service.server.close(resolve); service.server.closeAllConnections?.(); });
  }
}

const ask = async (base, headers = {}) => {
  const res = await fetch(`${base}${CONTROL_PATHS.review}`, { headers, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: JSON.parse(text) };
};

test('no key, a key that is not one and an unknown key are 401 in the queue routes\' words; a failed lookup is 500', async () => {
  await withRoute(async ({ base, lookups, queries }) => {
    for (const headers of [{}, { Authorization: 'Bearer nope' }, { Authorization: `Bearer ${newSecret('clientKey')}` }]) {
      const r = await ask(base, headers);
      assert.deepEqual([r.status, r.json], [401, { error: 'unauthorized', message: QUEUE_MESSAGES.unauthorized }], JSON.stringify(headers));
      assert.equal(r.headers.get('www-authenticate'), 'Bearer');
    }
    assert.equal(lookups(), 1, 'only the well-formed key is looked up');
    assert.deepEqual(queries, []);
  });
  await withRoute(async ({ base, queries }) => {
    const r = await ask(base, { Authorization: `Bearer ${newSecret('clientKey')}` });
    assert.deepEqual([r.status, r.json.error], [500, 'internal_error']);
    assert.deepEqual(queries, []);
  }, { lookupFails: true });
});

test('an audit key is refused 403 by name, as on the queue routes, and a key that names no queue gets an empty list, with no query', async () => {
  const audit = newSecret('clientKey');
  const pools = newSecret('clientKey');
  const keys = { [audit]: { id: 'a', queues: [], pools: [], audit: true }, [pools]: { id: 'p', queues: [], pools: ['finance'] } };
  await withRoute(async ({ base, queries }) => {
    const refused = await ask(base, { Authorization: `Bearer ${audit}` });
    assert.deepEqual([refused.status, refused.json], [403, FORBIDDEN]);
    assert.equal(FORBIDDEN.message, QUEUE_MESSAGES.audit_key);
    const empty = await ask(base, { Authorization: `Bearer ${pools}` });
    assert.deepEqual([empty.status, empty.json], [200, { items: [], total: 0 }]);
    assert.deepEqual(queries, []);
  }, { keys });
});

test('a read-only key is refused 403 by name, whatever its lists hold, with no query', async () => {
  const readOnly = newSecret('clientKey');
  const keys = { [readOnly]: { id: 'r', queues: ['invoices'], pools: [], audit: false, readOnly: true, readPools: ['finance'] } };
  await withRoute(async ({ base, queries }) => {
    const refused = await ask(base, { Authorization: `Bearer ${readOnly}` });
    assert.deepEqual([refused.status, refused.json], [403, { error: 'forbidden', message: QUEUE_MESSAGES.read_only_key }]);
    assert.deepEqual(queries, []);
  }, { keys });
});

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

/**
 * RPA Queue on a fresh database with the queues `invoices`, `orders` and `hr`, each feeding a target of its own; a client key for `Invoices` and `ORDERS`
 * (other case), one for `hr` only, one that names pools only and an audit key.
 */
async function withReview(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await makeQueues(pool, ['invoices', ['orders', 'pool:orders'], ['hr', 'pool:hr']]);
    const make = async (name, over) => (await createClientKey(pool, { name, by: ADMIN_KEY_ACTOR, ...over })).secret;
    const key = await make('n8n', { queues: ['Invoices', 'ORDERS'] });
    const hr = await make('hr', { queues: ['hr'] });
    const poolsOnly = await make('pools', { pools: ['finance'] });
    const auditKey = await make('siem', { audit: true });
    const control = createControl({ config: config(), pool, log: memoryLog().log });
    await control.listen(LOOPBACK);
    const service = control.address('service');
    const call = async (method, path, auth, body) => {
      const headers = { Authorization: `Bearer ${auth}` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(`${service}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
    };
    const review = (auth = key) => call('GET', CONTROL_PATHS.review, auth);
    const add = async (items, queue = 'invoices', auth = key) => {
      const r = await call('POST', `/v1/queues/${queue}/items`, auth, { items });
      assert.equal(r.status, 200, r.text);
    };
    const claim = async (queue = 'invoices', auth = key) => {
      const r = await call('POST', `/v1/queues/${queue}/next`, auth, { max: 10, waitMs: 0, lockSeconds: 600, watcher: 'w1', limit: 100 });
      assert.equal(r.status, 200, r.text);
      return parseQueueClaimAnswer(r.text).items;
    };
    try {
      await fn({ pool, control, key, hr, poolsOnly, auditKey, call, review, add, claim });
    } finally {
      await control.close(0);
    }
  });
}

test('the three ways into review: a system failure after a write is submitted, a defer past its maxDeferrals is deferred, a lock that ran out is lock_expired; oldest first', { skip: dbSkip }, async () => {
  await withReview(async ({ pool, control, key, call, review, add, claim }) => {
    assert.deepEqual((await review()).json, { items: [], total: 0 });
    await add([{ reference: 'INV-1', payload: { password: 'Planted-1a2b' } }, { payload: {} }, { payload: {} }, { reference: 'INV-4', payload: {} }]);
    const [a, b, c, d] = await claim();
    const submitted = await call('POST', `/v1/items/${a.id}/complete`, key, { lockToken: a.lockToken, outcome: 'system', submitted: true, error: 'Planted-3c4d' });
    assert.equal(submitted.json.status, 'review', submitted.text);
    await pool.query("UPDATE items SET locked_until = now() - interval '1 second' WHERE id = $1", [b.id]);
    assert.equal((await control.queues.sweep()).review, 1);
    // The third is done: never listed.
    assert.equal((await call('POST', `/v1/items/${c.id}/complete`, key, { lockToken: c.lockToken, outcome: 'done', result: { note: 'Planted-5e6f' } })).status, 200);
    // The fourth was deferred twice already; a defer that allows two sends it to review, its attempt given back.
    await pool.query('UPDATE items SET deferrals = 2 WHERE id = $1', [d.id]);
    const until = new Date(Date.now() + 120_000).toISOString();
    const gaveUp = await call('POST', `/v1/items/${d.id}/defer`, key, { lockToken: d.lockToken, until, maxDeferrals: 2 });
    assert.deepEqual(gaveUp.json, { id: d.id, status: 'review', final: true, attempt: 0, deferrals: 2 }, gaveUp.text);
    // The submitted one went in first and the deferred one last; make that so to the microsecond, whatever the clock did.
    await pool.query("UPDATE items SET updated_at = now() - interval '1 minute' WHERE id = $1", [a.id]);
    await pool.query("UPDATE items SET updated_at = now() + interval '1 second' WHERE id = $1", [d.id]);
    const r = await review();
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.items.map(({ since, ...rest }) => rest), [
      { queue: 'invoices', id: a.id, reference: 'INV-1', attempt: 1, deferrals: 0, reason: 'submitted' },
      { queue: 'invoices', id: b.id, attempt: 1, deferrals: 0, reason: 'lock_expired' },
      { queue: 'invoices', id: d.id, reference: 'INV-4', attempt: 0, deferrals: 2, reason: 'deferred' },
    ]);
    assert.equal(r.json.total, 3);
    for (const i of r.json.items) {
      assert.equal(new Date(i.since).toISOString(), i.since);
      assert.ok(Math.abs(Date.parse(i.since) - Date.now()) < 5 * 60_000);
    }
    // Never a payload, a result, an error text or a lock token.
    assert.doesNotMatch(r.text, /Planted|lockToken|payload|result|error/);
    for (const t of [a.lockToken, b.lockToken, d.lockToken]) assert.ok(!r.text.includes(t));
  });
});

test('a key sees its own queues only, names without ASCII case; a pools-only key an empty list; an audit key 403', { skip: dbSkip }, async () => {
  await withReview(async ({ pool, hr, poolsOnly, auditKey, review }) => {
    await pool.query(`INSERT INTO items (queue, status, attempts, outcome) VALUES
      ('invoices', 'review', 1, 'system'), ('orders', 'review', 2, NULL), ('hr', 'review', 1, NULL), ('invoices', 'new', 0, NULL)`);
    const mine = await review();
    assert.deepEqual(mine.json.items.map((i) => [i.queue, i.attempt, i.reason]).sort(), [['invoices', 1, 'submitted'], ['orders', 2, 'lock_expired']]);
    assert.equal(mine.json.total, 2);
    assert.deepEqual((await review(hr)).json.items.map((i) => i.queue), ['hr']);
    assert.deepEqual((await review(poolsOnly)).json, { items: [], total: 0 });
    const refused = await review(auditKey);
    assert.deepEqual([refused.status, refused.json], [403, FORBIDDEN]);
  });
});

test('at most 100 items in one answer, the oldest in review first, with the total of all', { skip: dbSkip }, async () => {
  await withReview(async ({ pool, review }) => {
    // 130 items, the first added the most recent in review.
    await pool.query(`INSERT INTO items (queue, reference, status, attempts, updated_at)
      SELECT 'invoices', 'R-' || n, 'review', 1, now() - n * interval '1 second' FROM generate_series(1, 130) AS n`);
    const r = await review();
    assert.equal(r.json.total, 130);
    assert.equal(r.json.items.length, QUEUE_LIMITS.maxReviewItems);
    assert.deepEqual(r.json.items.slice(0, 2).map((i) => i.reference), ['R-130', 'R-129']);
    assert.equal(r.json.items.at(-1).reference, 'R-31');
    const since = r.json.items.map((i) => Date.parse(i.since));
    assert.deepEqual(since, [...since].sort((x, y) => x - y));
  });
});
