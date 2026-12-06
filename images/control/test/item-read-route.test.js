// The read of one work queue item on RPA Queue's service listener: GET /v1/items/<id> and
// GET /v1/queues/<queue>/items?reference=<text>. First with a stand-in key lookup and pool (who is refused, before what,
// and what the query may hold), then on a database through the queue routes themselves (the answer, the scope, the
// payload and its record).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FINAL_STATUSES } from '../protocol/limits.mjs';
import { newSecret, parseQueueClaimAnswer } from '../protocol/messages.mjs';
import { ADMIN_KEY_ACTOR } from '../src/admin.mjs';
import { createClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { itemReadRoute } from '../src/item-read-route.mjs';
import { QUEUE_MESSAGES } from '../src/queues.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { ROLES } from '../src/role.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, makeQueues, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';

const NO_ITEM = { error: 'not_found', message: 'There is no such item.' };
const NO_ROUTE = { error: 'not_found', message: 'There is no such route.' };
const FORBIDDEN = { error: 'forbidden', message: QUEUE_MESSAGES.forbidden };
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => Object.hasOwn(o, k)).map((k) => [k, o[k]]));

test('an item is final in done, failed and review', () => {
  assert.deepEqual(FINAL_STATUSES, ['done', 'failed', 'review']);
});

/** The route alone on a listener, with a stand-in key lookup, a pool that answers `rows` and counts its queries, and an audit that records. */
async function withRoute(fn, { keys = {}, lookupFails = false, rows = [] } = {}) {
  const { log } = memoryLog();
  const service = createListener('service', { log, proxies: proxyList([]) });
  let lookups = 0;
  const queries = [];
  const emitted = [];
  const route = itemReadRoute({
    pool: { query: async (sql, params) => { queries.push({ sql, params }); return { rows: typeof rows === 'function' ? rows(sql, params) : rows }; } },
    lookupClientKey: async (key) => {
      lookups++;
      if (lookupFails) throw new Error('database down');
      return keys[key];
    },
    audit: { emit: (event, fields) => { emitted.push({ event, fields }); } },
    log,
  });
  service.route('GET', { prefix: '/v1/queues/' }, route);
  service.route('GET', { prefix: '/v1/items/' }, route);
  await new Promise((resolve) => service.server.listen({ host: '127.0.0.1', port: 0 }, resolve));
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const ask = async (path, headers = {}) => {
    const res = await fetch(`${base}${path}`, { headers, redirect: 'manual' });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: JSON.parse(text) };
  };
  try {
    await fn({ ask, lookups: () => lookups, queries, emitted });
  } finally {
    await new Promise((resolve) => { service.server.close(resolve); service.server.closeAllConnections?.(); });
  }
}

const KEY = newSecret('clientKey');
const AUDIT = newSecret('clientKey');
const READ_ONLY = newSecret('clientKey');
const KEYS = {
  [KEY]: { id: 'k', queues: ['Invoices'], pools: [] },
  [AUDIT]: { id: 'a', queues: ['invoices'], pools: [], audit: true },
  [READ_ONLY]: { id: 'r', queues: ['invoices'], pools: [], readOnly: true, readPools: ['finance'] },
};
const auth = (key) => ({ Authorization: `Bearer ${key}` });
const PATHS = ['/v1/items/42', '/v1/items/42?payload=true', '/v1/queues/invoices/items?reference=INV-1', '/v1/queues/invoices/next', '/v1/items/42?x=1'];

test('no key, a key that is not one and an unknown key are 401 in the queue routes\' words, before the path and the query are read; a failed lookup is 500', async () => {
  await withRoute(async ({ ask, lookups, queries }) => {
    for (const path of PATHS) {
      for (const headers of [{}, { Authorization: 'Bearer nope' }, auth(newSecret('clientKey'))]) {
        const r = await ask(path, headers);
        assert.deepEqual([r.status, r.json], [401, { error: 'unauthorized', message: QUEUE_MESSAGES.unauthorized }], `${path} ${JSON.stringify(headers)}`);
        assert.equal(r.headers.get('www-authenticate'), 'Bearer');
      }
    }
    assert.equal(lookups(), PATHS.length, 'only the well-formed keys are looked up');
    assert.deepEqual(queries, []);
  }, { keys: KEYS });
  await withRoute(async ({ ask, queries }) => {
    const r = await ask('/v1/items/42', auth(KEY));
    assert.deepEqual([r.status, r.json.error], [500, 'internal_error']);
    assert.deepEqual(queries, []);
  }, { lookupFails: true });
});

test('an audit key and a read-only key are refused 403 by name, as on the queue routes, before the path and the query, with no query', async () => {
  await withRoute(async ({ ask, queries }) => {
    for (const path of PATHS) {
      assert.deepEqual(pick(await ask(path, auth(AUDIT)), ['status', 'json']), { status: 403, json: { error: 'forbidden', message: QUEUE_MESSAGES.audit_key } }, path);
      assert.deepEqual(pick(await ask(path, auth(READ_ONLY)), ['status', 'json']), { status: 403, json: { error: 'forbidden', message: QUEUE_MESSAGES.read_only_key } }, path);
    }
    assert.deepEqual(queries, []);
  }, { keys: KEYS });
});

test('a path that is not a read is 404 no such route; a query with anything but reference and payload=true is 400; neither reads the database', async () => {
  await withRoute(async ({ ask, queries }) => {
    for (const path of ['/v1/queues/invoices/next', '/v1/items/42/complete', '/v1/items/', '/v1/queues/invoices/items/']) {
      const r = await ask(path, auth(KEY));
      assert.deepEqual([r.status, r.json], [404, NO_ROUTE], path);
    }
    const refused = {
      '/v1/items/42?x=1': 'The request is not valid: the query holds a parameter this read does not take.',
      '/v1/items/42?reference=INV-1': 'The request is not valid: the query holds a parameter this read does not take.',
      '/v1/items/42?payload=false': 'The request is not valid: the query parameter payload is missing or not valid.',
      '/v1/items/42?payload=true&payload=true': 'The request is not valid: the query parameter payload is missing or not valid.',
      '/v1/queues/invoices/items': 'The request is not valid: the query parameter reference is missing or not valid.',
      '/v1/queues/invoices/items?reference=': 'The request is not valid: the query parameter reference is missing or not valid.',
      '/v1/queues/invoices/items?reference=a&reference=a': 'The request is not valid: the query parameter reference is missing or not valid.',
      [`/v1/queues/invoices/items?reference=${'r'.repeat(257)}`]: 'The request is not valid: the query parameter reference is missing or not valid.',
      '/v1/queues/invoices/items?reference=a%0Ab': 'The request is not valid: the query parameter reference is missing or not valid.',
      '/v1/queues/invoices/items?reference=a%ZZ': 'The request is not valid: the query parameter reference is missing or not valid.',
      '/v1/queues/invoices/items?reference=a&watcher=w': 'The request is not valid: the query holds a parameter this read does not take.',
    };
    for (const [path, message] of Object.entries(refused)) {
      const r = await ask(path, auth(KEY));
      assert.deepEqual([r.status, r.json], [400, { error: 'invalid_message', message }], path);
    }
    assert.deepEqual(queries, []);
  }, { keys: KEYS });
});

test('by reference, a queue the key does not name is 403 as an add answers, with no query', async () => {
  await withRoute(async ({ ask, queries }) => {
    const r = await ask('/v1/queues/orders/items?reference=INV-1', auth(KEY));
    assert.deepEqual([r.status, r.json], [403, FORBIDDEN]);
    assert.deepEqual(queries, []);
  }, { keys: KEYS });
});

test('by id, an item of a queue the key does not name takes the same one read as an id that does not exist, and gets the same answer', async () => {
  const row = (queue) => ({
    id: '42', queue, reference: 'INV-1', status: 'done', attempts: 1, deferrals: 0, failure_kind: null, outcome: 'done',
    created_at: new Date(), updated_at: new Date(), locked_until: null, defer_until: null, result: null, error: null,
  });
  const answers = {};
  for (const [name, rows] of [['none', []], ['other', [row('orders')]], ['mine', [row('INVOICES')]]]) {
    await withRoute(async ({ ask, queries }) => {
      answers[name] = await ask('/v1/items/42', auth(KEY));
      assert.equal(queries.length, 1, `${name}: one read`);
      assert.deepEqual(queries[0].params, ['42']);
    }, { keys: KEYS, rows });
  }
  assert.deepEqual([answers.other.status, answers.other.json], [404, NO_ITEM]);
  assert.equal(answers.other.text, answers.none.text, 'byte for byte');
  assert.equal(answers.other.status, answers.none.status);
  assert.equal(answers.mine.status, 200, 'the queue name is compared without ASCII case');
  // An id that can be no item's (not a positive bigint) is the same answer, with no read.
  await withRoute(async ({ ask, queries }) => {
    for (const id of ['abc', '042', '0', '99999999999999999999']) {
      const r = await ask(`/v1/items/${id}`, auth(KEY));
      assert.equal(r.text, answers.none.text, id);
    }
    assert.deepEqual(queries, []);
  }, { keys: KEYS });
});

// ---- on a database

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
const REFERENCE = 'a b/c?d&e=ü';

/**
 * RPA Queue on a fresh database with the queues `Web` and `Desk`, each feeding a target of its own; a client key for
 * `Web` (keyForWeb), one for `Desk`, an audit key and a read-only key.
 */
async function withItems(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await makeQueues(pool, ['Web', ['Desk', 'pool:desk']]);
    const make = async (name, over) => (await createClientKey(pool, { name, by: ADMIN_KEY_ACTOR, ...over })).secret;
    const keyForWeb = await make('web', { queues: ['Web'] });
    const keyForDesk = await make('desk', { queues: ['Desk'] });
    const auditKey = await make('siem', { audit: true });
    const readOnlyKey = await make('scaler', { pools: ['finance'], readOnly: true });
    const control = createControl({ config: config(), pool, log: memoryLog().log });
    await control.listen(LOOPBACK);
    const service = control.address('service');
    const call = async (method, path, key, body) => {
      const headers = { Authorization: `Bearer ${key}` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(`${service}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, text, body: text ? JSON.parse(text) : undefined };
    };
    const get = (path, key) => call('GET', path, key);
    const add = async (items, queue, key) => {
      const r = await call('POST', `/v1/queues/${queue}/items`, key, { items });
      assert.equal(r.status, 200, r.text);
      return r.body.added.map((a) => a.id);
    };
    const claim = async (queue, key) => {
      const r = await call('POST', `/v1/queues/${queue}/next`, key, { max: 10, waitMs: 0, lockSeconds: 600, watcher: 'w1', limit: 100 });
      assert.equal(r.status, 200, r.text);
      return parseQueueClaimAnswer(r.text).items;
    };
    const events = async (name) => (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = $1 ORDER BY seq", [name])).rows.map((r) => r.event);
    try {
      await fn({ pool, control, keyForWeb, keyForDesk, auditKey, readOnlyKey, call, get, add, claim, events });
    } finally {
      await control.close(0);
    }
  });
}

test('a key reads an item of its queue by id and by reference', { skip: dbSkip }, async () => {
  await withItems(async ({ keyForWeb, get, add, claim, call }) => {
    const [id] = await add([{ reference: REFERENCE, payload: { order: 7 } }], 'Web', keyForWeb);
    const [c] = await claim('Web', keyForWeb);
    assert.equal((await call('POST', `/v1/items/${c.id}/complete`, keyForWeb, { lockToken: c.lockToken, outcome: 'done', result: { n: 1 } })).status, 200);
    const byId = await get(`/v1/items/${id}`, keyForWeb);
    assert.equal(byId.status, 200, byId.text);
    assert.deepEqual(pick(byId.body, ['queue', 'status', 'final', 'result']), { queue: 'Web', status: 'done', final: true, result: { n: 1 } });
    assert.equal('payload' in byId.body, false);
    assert.deepEqual(Object.keys(byId.body).sort(), ['attempt', 'createdAt', 'deferrals', 'final', 'id', 'queue', 'reference', 'result', 'status', 'updatedAt']);
    assert.deepEqual(pick(byId.body, ['id', 'reference', 'attempt', 'deferrals']), { id, reference: REFERENCE, attempt: 1, deferrals: 0 });
    for (const t of [byId.body.createdAt, byId.body.updatedAt]) assert.equal(new Date(t).toISOString(), t);
    assert.ok(!byId.text.includes(c.lockToken), 'never the lock token');
    // The queue in another letter case, the reference with characters that need escaping.
    const byRef = await get(`/v1/queues/web/items?reference=${encodeURIComponent(REFERENCE)}`, keyForWeb);
    assert.equal(byRef.status, 200, byRef.text);
    assert.equal(byRef.body.id, byId.body.id);
    assert.deepEqual(byRef.body, byId.body);
  });
});

test('an item of a queue the key does not name answers as an id that does not exist', { skip: dbSkip }, async () => {
  await withItems(async ({ keyForWeb, keyForDesk, get, add }) => {
    const [idInDesk] = await add([{ reference: 'D-1', payload: {} }], 'Desk', keyForDesk);
    assert.equal((await get(`/v1/items/${idInDesk}`, keyForDesk)).status, 200);
    const other = await get(`/v1/items/${idInDesk}`, keyForWeb);
    const none = await get('/v1/items/999999999', keyForWeb);
    assert.equal(other.status, 404);
    assert.deepEqual(other.body, none.body);
    assert.equal(other.text, none.text);
    assert.deepEqual(other.body, NO_ITEM);
  });
});

test('by reference: a queue the key does not name and one that does not exist are the same 403; a reference the queue does not hold is 404', { skip: dbSkip }, async () => {
  await withItems(async ({ keyForWeb, keyForDesk, get, add, pool }) => {
    await add([{ reference: 'D-1', payload: {} }], 'Desk', keyForDesk);
    const notNamed = await get('/v1/queues/Desk/items?reference=D-1', keyForWeb);
    assert.deepEqual([notNamed.status, notNamed.body], [403, FORBIDDEN]);
    // A key that names a queue no one made.
    const ghost = (await createClientKey(pool, { name: 'ghost', queues: ['Ghost'], by: ADMIN_KEY_ACTOR })).secret;
    const missing = await get('/v1/queues/ghost/items?reference=D-1', ghost);
    assert.equal(missing.text, notNamed.text);
    const absent = await get('/v1/queues/Web/items?reference=D-1', keyForWeb);
    assert.deepEqual([absent.status, absent.body], [404, NO_ITEM]);
  });
});

test('the payload comes only when asked for, and the read is recorded', { skip: dbSkip }, async () => {
  await withItems(async ({ keyForWeb, get, add, events }) => {
    const [id] = await add([{ reference: 'P-1', payload: { order: 7 } }], 'Web', keyForWeb);
    const plain = await get(`/v1/items/${id}`, keyForWeb);
    assert.equal('payload' in plain.body, false);
    const byRefPlain = await get('/v1/queues/Web/items?reference=P-1', keyForWeb);
    assert.equal('payload' in byRefPlain.body, false);
    const r = await get(`/v1/items/${id}?payload=true`, keyForWeb);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.payload, { order: 7 });
    let peeks = [];
    for (let i = 0; i < 250 && peeks.length === 0; i++) {
      peeks = await events('queue.peek');
      if (peeks.length === 0) await sleep(20);
    }
    assert.equal(peeks.length, 1);
    const [peek] = peeks;
    assert.ok(peek.actor.startsWith('client-key:'), peek.actor);
    assert.deepEqual([peek.queue, peek.items, 'watcher' in peek], ['Web', [id], false]);
    assert.doesNotMatch(JSON.stringify(peek), /order/, 'never the payload');
    const byRef = await get('/v1/queues/Web/items?reference=P-1&payload=true', keyForWeb);
    assert.deepEqual(byRef.body.payload, { order: 7 });
    for (let i = 0; i < 250 && peeks.length < 2; i++) {
      peeks = await events('queue.peek');
      if (peeks.length < 2) await sleep(20);
    }
    assert.equal(peeks.length, 2, 'each read of a payload, none without one');
  });
});

test('final, the review reason, the lock and the defer time follow the status', { skip: dbSkip }, async () => {
  await withItems(async ({ pool, control, keyForWeb, get, add, claim, call }) => {
    const [a, b, c, d] = await add([{ payload: {} }, { payload: {} }, { payload: {} }, { payload: {} }], 'Web', keyForWeb);
    const newOne = await get(`/v1/items/${a}`, keyForWeb);
    assert.deepEqual(pick(newOne.body, ['status', 'final', 'attempt', 'reason', 'lockedUntil']), { status: 'new', final: false, attempt: 0 });
    const held = Object.fromEntries((await claim('Web', keyForWeb)).map((i) => [i.id, i]));
    const inProgress = await get(`/v1/items/${a}`, keyForWeb);
    assert.deepEqual(pick(inProgress.body, ['status', 'final', 'attempt']), { status: 'in_progress', final: false, attempt: 1 });
    assert.equal(inProgress.body.lockedUntil, held[a].lockedUntil);
    const until = new Date(Date.now() + 600_000).toISOString();
    assert.equal((await call('POST', `/v1/items/${b}/defer`, keyForWeb, { lockToken: held[b].lockToken, until })).status, 200);
    const deferred = await get(`/v1/items/${b}`, keyForWeb);
    assert.deepEqual(pick(deferred.body, ['status', 'final', 'deferUntil', 'deferrals', 'lockedUntil']), { status: 'deferred', final: false, deferUntil: until, deferrals: 1 });
    const failure = { lockToken: held[c].lockToken, outcome: 'system', submitted: true, error: 'The portal timed out.' };
    assert.equal((await call('POST', `/v1/items/${c}/complete`, keyForWeb, failure)).status, 200);
    const submitted = await get(`/v1/items/${c}`, keyForWeb);
    assert.deepEqual(pick(submitted.body, ['status', 'final', 'reason', 'failureKind', 'error']), {
      status: 'review', final: true, reason: 'submitted', failureKind: 'system', error: 'The portal timed out.',
    });
    await pool.query("UPDATE items SET locked_until = now() - interval '1 second' WHERE id = $1", [d]);
    assert.equal((await control.queues.sweep()).review, 1);
    const expired = await get(`/v1/items/${d}`, keyForWeb);
    assert.deepEqual(pick(expired.body, ['status', 'final', 'reason', 'lockedUntil']), { status: 'review', final: true, reason: 'lock_expired' });
    const business = await call('POST', `/v1/items/${a}/complete`, keyForWeb, { lockToken: held[a].lockToken, outcome: 'business', error: 'Blocked.' });
    assert.deepEqual(pick(business.body, ['status', 'final']), { status: 'failed', final: true });
    assert.deepEqual(pick((await get(`/v1/items/${a}`, keyForWeb)).body, ['status', 'final', 'failureKind', 'reason']), { status: 'failed', final: true, failureKind: 'business' });
  });
});

test('an item an admin cancelled while it waited reads as failed, failure kind cancelled, final, by id and by reference', { skip: dbSkip }, async () => {
  await withItems(async ({ control, keyForWeb, get, add }) => {
    const [waiting, deferred] = await add([{ reference: 'X-1', payload: {} }, { reference: 'X-2', payload: {}, deferUntil: new Date(Date.now() + 3_600_000).toISOString() }], 'Web', keyForWeb);
    for (const id of [waiting, deferred]) {
      const res = await fetch(`${control.address('admin')}/v1/admin/items/${id}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN_KEY}` } });
      assert.equal(res.status, 200, await res.text());
    }
    for (const [id, reference] of [[waiting, 'X-1'], [deferred, 'X-2']]) {
      const byId = await get(`/v1/items/${id}`, keyForWeb);
      assert.equal(byId.status, 200, byId.text);
      assert.deepEqual(pick(byId.body, ['status', 'final', 'failureKind', 'attempt', 'reason', 'deferUntil', 'lockedUntil', 'error']), { status: 'failed', final: true, failureKind: 'cancelled', attempt: 0 });
      const byRef = await get(`/v1/queues/Web/items?reference=${reference}`, keyForWeb);
      assert.deepEqual(byRef.body, byId.body);
    }
  });
});

test('an audit key and a read-only key are refused by name', { skip: dbSkip }, async () => {
  await withItems(async ({ keyForWeb, auditKey, readOnlyKey, get, add }) => {
    const [id] = await add([{ reference: 'R-1', payload: {} }], 'Web', keyForWeb);
    for (const path of [`/v1/items/${id}`, '/v1/queues/Web/items?reference=R-1']) {
      const refused = await get(path, auditKey);
      assert.deepEqual([refused.status, refused.body], [403, { error: 'forbidden', message: QUEUE_MESSAGES.audit_key }], path);
      const readOnly = await get(path, readOnlyKey);
      assert.deepEqual([readOnly.status, readOnly.body], [403, { error: 'forbidden', message: QUEUE_MESSAGES.read_only_key }], path);
    }
  });
});
