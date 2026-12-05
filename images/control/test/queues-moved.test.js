// RPA Control makes no new work queue (role.mjs: newQueues false; the queues are RPA Queue's now). Without a database:
// queue create and a client key that reaches a queue are refused 409 queues_moved in one sentence, behind the admin key
// and after its key.use event, with nothing else written; createClientKey refuses such a key before anything is written;
// the console's key form has no Queues field; queuesShown asks the database whether a queue exists, and RPA Queue
// always shows the page. With a database (skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set; CI's
// control-db job sets it): on a database where a queue and keys that reach it were made before (as RPA Control 0.3.0
// made them), every route of the queues keeps working in RPA Control (add, peek, claim, extend, complete, defer, the
// review list, the sweeper, the admin's list, review list and resolve, the metrics, the keys' list, rotation and
// revocation), while a new queue and a new key for one are refused and nothing is made; the console shows the Queues
// page and its link with the deprecation line only while a queue exists, and answers its paths as unknown ones without.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQueueClaimAnswer } from '../protocol/messages.mjs';
import { ADMIN_KEY_ACTOR, ADMIN_MESSAGES } from '../src/admin.mjs';
import { CLIENT_KEY_ERRORS, createClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { queuesShown } from '../src/console/console.mjs';
import { htmlText, renderPage } from '../src/console/html.mjs';
import { keyForm, keysBody } from '../src/console/pages/keys.mjs';
import { createSession, SESSION_COOKIE } from '../src/console/session.mjs';
import { migrate } from '../src/db.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { QUEUES_DEPRECATED, QUEUES_MOVED, ROLES } from '../src/role.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { get, LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';

const ADMIN_KEY = issueSecret('adminKey').secret;
const DB_URL = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`;
const CONSOLE_URL = 'https://rpa-admin.example.com';

/** Settings with the admin key and the console's single sign-on, read for a role (RPA Control unless given). */
function config(role = ROLES.control) {
  const P = role.settingsPrefix;
  const files = { '/run/secrets/db-url': DB_URL, '/run/secrets/admin-key': ADMIN_KEY, '/run/secrets/oidc-client-secret': 'a-client-secret-for-tests-only' };
  return loadConfig(
    {
      [`${P}PUBLIC_HOSTS`]: 'rpa.example.com',
      [`${P}DATABASE_URL_FILE`]: '/run/secrets/db-url',
      [`${P}ADMIN_KEY_FILE`]: '/run/secrets/admin-key',
      [`${P}ADMIN_KEY_EXPIRES`]: '2999-01-01T00:00:00Z',
      [`${P}OIDC_ISSUER`]: 'https://idp.example.com/realm',
      [`${P}OIDC_CLIENT_ID`]: 'rpa-console',
      [`${P}OIDC_CLIENT_SECRET_FILE`]: '/run/secrets/oidc-client-secret',
      [`${P}CONSOLE_URL`]: CONSOLE_URL,
    },
    { readFile: (path) => files[path], role },
  );
}

/**
 * A pool that takes audit events (recordEvent's insert, as the admin key's key.use writes it) and nothing else: it
 * records them, and any other statement fails the request it belongs to.
 */
function auditOnlyPool() {
  const pool = {
    events: [],
    others: [],
    async query(text, values) {
      if (/INSERT INTO audit_outbox/.test(text)) {
        pool.events.push(JSON.parse(values[2]));
        return { rows: [{ source_seq: String(pool.events.length) }] };
      }
      pool.others.push(text);
      throw new Error('a statement other than an audit event');
    },
    async connect() {
      pool.others.push('connect');
      throw new Error('a transaction');
    },
    end: async () => {},
  };
  return pool;
}

async function withControl(cfg, pool, fn) {
  const mem = memoryLog();
  const control = createControl({ config: cfg, pool, log: mem.log, deliverAudit: false });
  await control.listen(LOOPBACK);
  try {
    await fn({ control, service: control.address('service'), admin: control.address('admin'), mem });
  } finally {
    await control.close(0);
  }
}

async function call(base, method, path, { auth, body } = {}) {
  const headers = {};
  if (auth !== undefined) headers.Authorization = `Bearer ${auth}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : undefined };
}

// ---- Without a database

test('the sentence: one, naming RPA Queue, the same from the admin API, a client key and queue-key', () => {
  assert.equal(QUEUES_MOVED, 'Work queues live in RPA Queue now: RPA Control makes no new queue and no client key that reaches one, and serves the queues made before for this release only.');
  assert.equal(ADMIN_MESSAGES.queues_moved, QUEUES_MOVED);
  assert.deepEqual(CLIENT_KEY_ERRORS.queues_moved, { status: 409, message: QUEUES_MOVED });
  assert.equal(QUEUES_MOVED.split('. ').length, 1, 'one sentence');
  assert.equal(QUEUES_DEPRECATED, 'Work queues inside RPA Control are deprecated: new queues are made in RPA Queue, and this release is the last that serves them.');
  assert.deepEqual([ROLES.control.newQueues, ROLES.control.machines, ROLES.queue.newQueues, ROLES.queue.machines], [false, true, true, false]);
});

test('RPA Control: queue create is refused 409 queues_moved behind the admin key, after the key.use event and nothing else', async () => {
  const pool = auditOnlyPool();
  await withControl(config(), pool, async ({ admin }) => {
    for (const body of [{ name: 'invoices' }, { name: 'payroll' }]) {
      const r = await call(admin, 'POST', '/v1/admin/queues', { auth: ADMIN_KEY, body });
      assert.equal(r.status, 409, r.text);
      assert.deepEqual(r.json, { error: 'queues_moved', message: QUEUES_MOVED });
      assert.equal(r.headers.get('cache-control'), 'no-store');
    }
    assert.deepEqual(pool.events.map((e) => [e.event, e.action, e.outcome]), [['key.use', 'queues.create', 'ok'], ['key.use', 'queues.create', 'ok']]);
    // Without the admin key, or with a wrong one: 401, as on every admin route, before the refusal.
    assert.equal((await call(admin, 'POST', '/v1/admin/queues', { body: { name: 'invoices' } })).status, 401);
    assert.equal((await call(admin, 'POST', '/v1/admin/queues', { auth: issueSecret('adminKey').secret, body: { name: 'invoices' } })).status, 401);
    assert.equal(pool.events.filter((e) => e.outcome === 'ok').length, 2, 'no further key.use ok');
    assert.deepEqual(pool.others, [], 'no other statement: no queue was read or written');
  });
});

test('RPA Control: a client key that reaches a queue is refused 409 queues_moved before anything is written; a key for pools alone is not', async () => {
  const pool = auditOnlyPool();
  await withControl(config(), pool, async ({ admin }) => {
    for (const body of [
      { name: 'n8n', queues: ['invoices'] },
      { name: 'n8n', pools: ['finance'], queues: ['invoices'] },
      { name: 'n8n', pools: [], queues: ['invoices', 'orders'] },
    ]) {
      const r = await call(admin, 'POST', '/v1/admin/client-keys', { auth: ADMIN_KEY, body });
      assert.equal(r.status, 409, JSON.stringify(body));
      assert.deepEqual(r.json, { error: 'queues_moved', message: QUEUES_MOVED }, JSON.stringify(body));
    }
    assert.deepEqual(pool.events.map((e) => e.action), Array(3).fill('client-keys.create'));
    assert.deepEqual(pool.others, [], 'no transaction: nothing was made');
    // A key for pools alone goes on to the database (which this pool refuses): it is not the role's refusal.
    const pools = await call(admin, 'POST', '/v1/admin/client-keys', { auth: ADMIN_KEY, body: { name: 'n8n', pools: ['finance'] } });
    assert.notEqual(pools.json?.error, 'queues_moved');
    assert.ok(pool.others.length > 0, 'it went on to the database');
  });
});

test('createClientKey: with newQueues false a key with queues is queues_moved before the database; a request wrong in itself is 400 first', async () => {
  const noDatabase = { connect: () => assert.fail('the database was asked') };
  for (const request of [{ queues: ['invoices'] }, { pools: ['finance'], queues: ['invoices'] }, { audit: false, queues: ['q'], expiresAt: '2999-01-01T00:00:00.000Z' }]) {
    await assert.rejects(
      createClientKey(noDatabase, { name: 'k', ...request, by: ADMIN_KEY_ACTOR, newQueues: false }),
      (err) => err.code === 'queues_moved' && err.status === 409 && err.message === QUEUES_MOVED,
      JSON.stringify(request),
    );
  }
  // The request's own rules speak first, in either image: a wrong name, a read-only key with queues, an audit key with
  // queues, an expiry in the past.
  for (const [request, field] of [
    [{ name: '-bad', queues: ['invoices'] }, 'name'],
    [{ name: 'k', readOnly: true, pools: ['finance'], queues: ['q'] }, 'queues'],
    [{ name: 'k', audit: true, queues: ['q'] }, 'audit'],
    [{ name: 'k', queues: ['q'], expiresAt: '2000-01-01T00:00:00.000Z' }, 'expiresAt'],
  ]) {
    await assert.rejects(createClientKey(noDatabase, { ...request, by: ADMIN_KEY_ACTOR, newQueues: false }), (err) => err.code === 'invalid_message' && err.field === field, JSON.stringify(request));
  }
  // RPA Queue's refusal of pools comes before: a key for pools and queues there is machines_off.
  await assert.rejects(createClientKey(noDatabase, { name: 'k', pools: ['finance'], queues: ['q'], by: ADMIN_KEY_ACTOR, machines: false, newQueues: true }), (err) => err.code === 'machines_off');
});

test('the console of RPA Control: the key form has no Queues field and speaks of pools only; the navigation links Queues only when told', () => {
  const session = { name: 'Ada', role: 'admin', csrf: 'c'.repeat(43) };
  const form = htmlText(keyForm({ csrf: session.csrf, machines: true, queues: false }));
  assert.doesNotMatch(form, /name="queues"/);
  assert.match(form, /name="pools"/);
  assert.match(form, /It reaches only the pools you name/);
  const body = htmlText(keysBody({ keys: [], total: 0, query: { prefix: '', state: undefined, page: 1, offset: 0 }, session, connections: () => 0, queues: false }));
  assert.doesNotMatch(body, /name="queues"/);
  assert.doesNotMatch(renderPage('Client keys', '', { session, queues: false }), /href="\/console\/queues"/);
  assert.match(renderPage('Client keys', '', { session, queues: true }), /href="\/console\/queues"/);
  assert.match(htmlText(keyForm({ csrf: session.csrf })), /It reaches only the pools and queues you name/, 'both, where both are made');
});

test('queuesShown: RPA Queue always, without asking; RPA Control only while the database holds a queue', async () => {
  const asked = [];
  const holding = (any) => ({ query: async (text) => (asked.push(text), { rows: [{ any }] }) });
  assert.equal(await queuesShown({ query: () => assert.fail('asked') }, ROLES.queue), true);
  assert.equal(await queuesShown(holding(true), ROLES.control), true);
  assert.equal(await queuesShown(holding(false), ROLES.control), false);
  assert.deepEqual(asked, ['SELECT EXISTS (SELECT 1 FROM queues) AS any', 'SELECT EXISTS (SELECT 1 FROM queues) AS any']);
});

// ---- With a database

test('RPA Control on a database with a queue and keys made before: every queue route works; a new queue or key for one is refused and nothing is made', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    // As RPA Control 0.3.0 made them: a queue, a key for it alone, and one for a pool and the queue.
    await pool.query("INSERT INTO queues (name) VALUES ('invoices')");
    const queueOnly = await createClientKey(pool, { name: 'n8n', queues: ['invoices'], by: ADMIN_KEY_ACTOR });
    const both = (await createClientKey(pool, { name: 'both', pools: ['finance'], queues: ['invoices'], by: ADMIN_KEY_ACTOR })).secret;
    const key = queueOnly.secret;
    await withControl(config(), pool, async ({ control, service, admin }) => {
      const adminCall = (method, path, body) => call(admin, method, path, { auth: ADMIN_KEY, body });
      const post = (path, body, auth = key) => call(service, 'POST', path, { auth, body });

      // Nothing new.
      assert.deepEqual((await adminCall('POST', '/v1/admin/queues', { name: 'payroll' })).json.error, 'queues_moved');
      assert.deepEqual((await adminCall('POST', '/v1/admin/queues', { name: 'invoices' })).json.error, 'queues_moved', 'not even a name that exists');
      assert.equal((await adminCall('POST', '/v1/admin/client-keys', { name: 'new', queues: ['invoices'] })).json.error, 'queues_moved');
      const counts = async () => (await pool.query('SELECT (SELECT count(*)::int FROM queues) AS queues, (SELECT count(*)::int FROM client_keys) AS keys')).rows[0];
      assert.deepEqual(await counts(), { queues: 1, keys: 2 }, 'nothing made');

      // The admin's list, and a key for pools alone, as before.
      const list = await adminCall('GET', '/v1/admin/queues');
      assert.equal(list.status, 200);
      assert.deepEqual(list.json.queues.map((q) => q.name), ['invoices']);
      assert.equal((await adminCall('POST', '/v1/admin/client-keys', { name: 'pools-only', pools: ['finance'] })).status, 201);

      // The queue path, with both keys made before.
      const added = await post('/v1/queues/invoices/items', { items: [{ reference: 'A-1', payload: { n: 1 } }, { payload: { n: 2 } }, { payload: { n: 3 } }, { payload: { n: 4 } }] });
      assert.equal(added.status, 200, added.text);
      assert.equal(added.json.added.length, 4);
      const peeked = await post('/v1/queues/invoices/next', { max: 5, waitMs: 0, lockSeconds: 60, watcher: 'w1', limit: 5, peek: true });
      assert.equal(parseQueueClaimAnswer(peeked.text).items.length, 4, 'peek');
      const claimed = await post('/v1/queues/invoices/next', { max: 4, waitMs: 0, lockSeconds: 600, watcher: 'w1', limit: 100 }, both);
      assert.equal(claimed.status, 200, claimed.text);
      const [a, b, c, d] = parseQueueClaimAnswer(claimed.text).items;
      assert.ok(a && b && c && d, 'four items claimed');
      const extended = await post(`/v1/items/${a.id}/extend`, { lockToken: a.lockToken, lockSeconds: 900 }, both);
      assert.deepEqual([extended.status, extended.json.status], [200, 'in_progress']);
      const done = await post(`/v1/items/${a.id}/complete`, { lockToken: a.lockToken, outcome: 'done', result: {} }, both);
      assert.deepEqual([done.status, done.json.status], [200, 'done']);
      const deferred = await post(`/v1/items/${b.id}/defer`, { lockToken: b.lockToken, until: new Date(Date.now() + 600_000).toISOString() }, both);
      assert.deepEqual([deferred.status, deferred.json.status], [200, 'deferred']);
      const review = await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'system', submitted: true }, both);
      assert.deepEqual([review.status, review.json.status], [200, 'review']);
      const reviewList = await call(service, 'GET', '/v1/review', { auth: key });
      assert.equal(reviewList.status, 200, reviewList.text);
      assert.deepEqual(reviewList.json.items.map((i) => i.id), [c.id]);
      const adminReview = await adminCall('GET', '/v1/admin/queues/invoices/items?status=review');
      assert.equal(adminReview.status, 200, adminReview.text);
      const resolved = await adminCall('POST', `/v1/admin/items/${c.id}/resolve`, { to: 'failed' });
      assert.deepEqual([resolved.status, resolved.json.status], [200, 'failed']);
      // The sweeper: the deferred item is ready again once its time has come.
      await pool.query('UPDATE items SET defer_until = now() - interval \'1 second\' WHERE id = $1', [b.id]);
      assert.equal((await control.queues.sweep()).ready, 1);
      // The metrics count the queue.
      assert.match((await get(admin, '/metrics')).body, /^rpa_control_queue_items\{queue="invoices",status="new"\} 1$/m);

      // The keys made before: listed, rotated (the new value reaches the queue), revoked.
      const keys = await adminCall('GET', '/v1/admin/client-keys');
      assert.deepEqual(keys.json.clientKeys.map((k) => k.name).sort(), ['both', 'n8n', 'pools-only']);
      const rotated = await adminCall('POST', `/v1/admin/client-keys/${queueOnly.id}/rotate`, {});
      assert.equal(rotated.status, 201, rotated.text);
      assert.deepEqual(rotated.json.queues, ['invoices']);
      const next = rotated.json.clientKey.split('@')[0];
      assert.equal((await post('/v1/queues/invoices/items', { items: [{ payload: {} }] }, next)).status, 200, 'the new value reaches the queue');
      assert.equal((await post(`/v1/items/${d.id}/complete`, { lockToken: d.lockToken, outcome: 'business' }, both)).status, 200);
      assert.equal((await adminCall('POST', `/v1/admin/client-keys/${queueOnly.id}/revoke`)).status, 200);
      assert.equal((await post('/v1/queues/invoices/items', { items: [{ payload: {} }] }, next)).status, 401, 'a revoked key is refused');
      assert.deepEqual((await counts()).queues, 1, 'still the one queue');
    });
  });
});

/** The console on a fresh database (RPA Control unless role is given), signed in as an admin; queues: made before. */
async function withConsole({ queues = [], role = ROLES.control }, fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    for (const name of queues) await pool.query('INSERT INTO queues (name) VALUES ($1)', [name]);
    await withControl(config(role), pool, async ({ admin }) => {
      const session = await createSession(pool, { subject: 'admin-1', name: 'Ada', role: 'admin', issuer: 'https://idp.example.com/realm' });
      const page = (path) => get(admin, path, { headers: { cookie: `${SESSION_COOKIE}=${session}` } });
      await fn({ pool, page });
    });
  });
}

test('the console of RPA Control without a queue: no Queues page or link, its paths answered as unknown ones', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withConsole({}, async ({ page, pool }) => {
    const home = await page('/console');
    assert.equal(home.status, 200, home.body.slice(0, 300));
    assert.doesNotMatch(home.body, /\/console\/queues/, 'no link, in the page or the navigation');
    const unknown = await page('/console/never-a-page');
    assert.equal(unknown.status, 404);
    for (const path of ['/console/queues', '/console/queues/review?queue=invoices', '/console/items/1/resolve']) {
      const r = await page(path);
      assert.equal(r.status, 404, path);
      assert.equal(r.body, unknown.body, `${path}: the page of an unknown path`);
    }
    // A queue that appears (made before, restored from a backup): the page is there at the next request.
    await pool.query("INSERT INTO queues (name) VALUES ('invoices')");
    assert.match((await page('/console')).body, /href="\/console\/queues"/);
    assert.equal((await page('/console/queues')).status, 200);
  });
});

test('the console of RPA Control with a queue made before: the Queues page and its links, with the deprecation line once', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withConsole({ queues: ['invoices'] }, async ({ page }) => {
    const home = await page('/console');
    assert.match(home.body, /<a href="\/console\/queues">Queues<\/a>: the work queues/);
    const list = await page('/console/queues');
    assert.equal(list.status, 200, list.body.slice(0, 300));
    assert.match(list.body, /<h1>Queues \(1\)<\/h1>/);
    assert.equal(list.body.split(QUEUES_DEPRECATED).length - 1, 1, 'the deprecation line, once');
    assert.match(list.body, /<th scope="row">invoices<\/th>/);
    assert.equal((await page('/console/queues/review?queue=invoices')).status, 200);
    // The key form makes no key for a queue.
    assert.doesNotMatch((await page('/console/client-keys')).body, /name="queues"/);
  });
});

test('the console of RPA Queue: the Queues page without a deprecation line, also with no queue; the key form has the Queues field', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withConsole({ role: ROLES.queue }, async ({ page }) => {
    const home = (await page('/console')).body;
    assert.match(home, /href="\/console\/queues"/);
    // The page names the service of the config the console was started with: what the RPA Queue image shows.
    assert.match(home, /<title>Console - RPA Queue<\/title>/);
    assert.match(home, /the keys n8n uses to reach RPA Queue\./);
    assert.ok(!home.includes('RPA Control'), 'no word of RPA Control');
    const list = await page('/console/queues');
    assert.equal(list.status, 200, list.body.slice(0, 300));
    assert.ok(!list.body.includes(QUEUES_DEPRECATED));
    assert.match(list.body, /There are no work queues yet/);
    const keys = (await page('/console/client-keys')).body;
    assert.match(keys, /name="queues"/);
    assert.doesNotMatch(keys, /name="pools"/);
  });
});
