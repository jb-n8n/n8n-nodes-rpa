// RPA Queue: the role of the image built with --target queue (role.mjs), the work queues without the machine side.
// Without a database: the service listener answers every path of the machine side exactly as a path that never existed
// (byte for byte, plain and upgrade, asking nothing of the database), while in RPA Control those paths are live; the
// admin API refuses tokens, machines and pools (and a client key for pools or read-only) in one sentence behind the
// admin key; the console registers no Machines or Enrollment tokens page and links neither; /metrics has rpa_queue_
// names and leaves the machine series out. With a database (skipped, with a message, when
// RPA_CONTROL_TEST_DATABASE_URL is not set; CI's control-db job sets it): the queue path (queue create, add, peek,
// claim, extend, complete, defer, the review list, resolve) works through a key made in RPA Queue and a key made earlier
// for pools and queues; the rows of machines and tokens are left alone; the console on a signed-in session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQueueClaimAnswer } from '../protocol/messages.mjs';
import { ADMIN_KEY_ACTOR, ADMIN_MESSAGES, adminMessages, adminRoutes } from '../src/admin.mjs';
import { createAudit } from '../src/audit.mjs';
import { CLIENT_KEY_ERRORS, createClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { NO_MACHINES, ROLES } from '../src/role.mjs';
import { consoleRoutes, CONSOLE_HEADERS } from '../src/console/console.mjs';
import { csrfToken } from '../src/console/csrf.mjs';
import { htmlText, renderPage } from '../src/console/html.mjs';
import { keysBody } from '../src/console/pages/keys.mjs';
import { consolePages } from '../src/console/pages/pages.mjs';
import { createSession, SESSION_COOKIE } from '../src/console/session.mjs';
import { migrate } from '../src/db.mjs';
import { createListener, httpMessages, proxyList } from '../src/http.mjs';
import { queueMessages } from '../src/queues.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { get, LOOPBACK, memoryLog, raw, TEST_PASSWORD, upgradeRequest } from './service-helpers.js';

const ADMIN_KEY = issueSecret('adminKey').secret;
const CLIENT_KEY = issueSecret('clientKey').secret;
const DB_URL = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`;
const CONSOLE_URL = 'https://rpa-admin.example.com';

/**
 * Settings with the admin key and the console's single sign-on, read for a role: RPA Queue (the default here, with
 * RPA_QUEUE_ names) or RPA Control (RPA_CONTROL_ names).
 */
function config(role = ROLES.queue) {
  const P = role.settingsPrefix;
  const files = { '/run/secrets/db-url': DB_URL, '/run/secrets/admin-key': ADMIN_KEY, '/run/secrets/oidc-client-secret': 'a-client-secret-for-tests-only' };
  return loadConfig(
    {
      [`${P}PUBLIC_HOSTS`]: 'rpa-queue.example.com',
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
const queue = () => config(ROLES.queue);
const control = () => config(ROLES.control);

/** A pool that answers nothing and counts every time it is asked. */
function countingPool() {
  const refuse = async () => {
    pool.asked++;
    throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
  };
  const pool = { asked: 0, query: refuse, connect: refuse, end: async () => {} };
  return pool;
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

async function withControl(cfg, fn, pool = countingPool()) {
  const mem = memoryLog();
  const control = createControl({ config: cfg, pool, log: mem.log, deliverAudit: false });
  await control.listen(LOOPBACK);
  try {
    await fn({ control, service: control.address('service'), admin: control.address('admin'), pool, mem });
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

// ---- The service listener

/** The paths of the machine side, and a path that never existed on any version. */
const REMOVED = ['/v1/enroll', '/v1/machine', '/v1/connect', '/v1/data/0123456789abcdefABCDEF', '/v1/machines', '/v1/pools'];
const NEVER = '/v1/never-a-path';

/** The requests each path is tried with: plain GET, HEAD and POST (one promising a huge body), and upgrades. */
const REQUESTS = [
  ['GET', (p) => `GET ${p} HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: close\r\n\r\n`],
  ['GET with a client key', (p) => `GET ${p} HTTP/1.1\r\nHost: rpa.example.com\r\nAuthorization: Bearer ${CLIENT_KEY}\r\nConnection: close\r\n\r\n`],
  ['HEAD', (p) => `HEAD ${p} HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: close\r\n\r\n`],
  ['POST with a body', (p) => `POST ${p} HTTP/1.1\r\nHost: rpa.example.com\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`],
  ['POST promising a huge body', (p) => `POST ${p} HTTP/1.1\r\nHost: rpa.example.com\r\nContent-Type: application/json\r\nContent-Length: 100000000\r\n\r\n`],
  ['upgrade', (p) => upgradeRequest(p)],
  ['upgrade with a client key', (p) => upgradeRequest(p, `Authorization: Bearer ${CLIENT_KEY}\r\n`)],
  ['upgrade by POST', (p) => upgradeRequest(p, '', 'POST')],
];

/** An answer as it went over the wire, without the Date header (the one part that differs from second to second). */
const wire = (data) => data.replace(/^Date: [^\r\n]*\r\n/m, '');

test('RPA Queue: every path of the machine side is answered byte for byte as a path that never existed, plain and upgrade, with nothing asked of the database', async () => {
  await withControl(queue(), async ({ service, pool, control: running }) => {
    assert.equal(running.registry, undefined, 'no machine registry');
    for (const [kind, request] of REQUESTS) {
      const never = await raw(service, request(NEVER));
      assert.equal(never.closedBy, 'server', `${kind}: the connection is closed after the answer`);
      assert.match(never.data, /^HTTP\/1\.1 404 Not Found\r\n/, `${kind}: an unknown path is 404`);
      for (const path of REMOVED) {
        const r = await raw(service, request(path));
        assert.equal(wire(r.data), wire(never.data), `${kind} ${path}: the same answer as ${NEVER}`);
        assert.equal(r.closedBy, 'server', `${kind} ${path}: closed by the server, the body not waited for`);
      }
    }
    assert.equal(pool.asked, 0, 'no database query, no key lookup');
  });
});

test('RPA Queue: the paths it has answer as in RPA Control: /healthz, the queue and item routes, the review list and the audit intake', async () => {
  await withControl(queue(), async ({ service }) => {
    assert.notEqual((await get(service, '/healthz')).status, 404);
    for (const [method, path] of [['POST', '/v1/queues/invoices/items'], ['POST', '/v1/queues/invoices/next'], ['POST', '/v1/items/1/complete'], ['GET', '/v1/review'], ['POST', '/v1/audit']]) {
      const r = await call(service, method, path, method === 'POST' ? { body: {} } : {});
      assert.deepEqual([r.status, r.json.error], [401, 'unauthorized'], `${method} ${path}: there, and asks for a client key`);
    }
  });
});

test('RPA Control: the paths of the machine side are live, not 404', { timeout: 20_000 }, async () => {
  await withControl(control(), async ({ service }) => {
    const live = [
      ['POST /v1/enroll', `POST /v1/enroll HTTP/1.1\r\nHost: rpa.example.com\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`],
      ['GET /v1/machines', 'GET /v1/machines HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: close\r\n\r\n'],
      ['GET /v1/pools', 'GET /v1/pools HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: close\r\n\r\n'],
      ['upgrade /v1/machine', upgradeRequest('/v1/machine')],
      ['upgrade /v1/connect', upgradeRequest('/v1/connect')],
      ['upgrade /v1/data/', upgradeRequest('/v1/data/0123456789abcdefABCDEF')],
    ];
    for (const [what, request] of live) {
      const r = await raw(service, request, { waitMs: 1500 });
      assert.match(r.data, /^HTTP\/1\.1 [0-9]{3} /, `${what}: an answer`);
      assert.doesNotMatch(r.data, /^HTTP\/1\.1 404 /, `${what}: a route`);
    }
    assert.match((await raw(service, `GET ${NEVER} HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: close\r\n\r\n`)).data, /^HTTP\/1\.1 404 /);
  });
});

// ---- The admin API

/** The routes the admin API registers, as [method, path] (a prefix with an x after it). */
function registeredRoutes(cfg) {
  const listener = createListener('admin', { log: memoryLog().log, proxies: proxyList([]) });
  const recorded = [];
  const spy = {
    route(method, where, handler) {
      recorded.push(`${method} ${typeof where === 'string' ? where : `${where.prefix}x`}`);
      return listener.route(method, where, handler);
    },
  };
  adminRoutes(spy, { pool: countingPool(), config: cfg, log: memoryLog().log, registry: undefined, workerLeg: undefined });
  return recorded.sort();
}

test('RPA Queue: the admin API has the routes of RPA Control, each behind the admin key', () => {
  assert.deepEqual(registeredRoutes(queue()), registeredRoutes(control()));
});

const UUID = '00000000-0000-0000-0000-000000000001';
const MACHINE_SIDE = [
  ['GET', '/v1/admin/tokens', undefined, 'tokens.list'],
  ['POST', '/v1/admin/tokens', { pool: 'finance' }, 'tokens.create'],
  ['POST', `/v1/admin/tokens/${UUID}/revoke`, undefined, 'tokens.revoke'],
  ['GET', '/v1/admin/machines', undefined, 'machines.list'],
  ['GET', '/v1/admin/pools', undefined, 'pools.list'],
  ['POST', '/v1/admin/machines/PC-01/approve', undefined, 'machines.approve'],
  ['POST', '/v1/admin/machines/PC-01/release', undefined, 'machines.release'],
  ['POST', '/v1/admin/machines/PC-01/revoke', undefined, 'machines.revoke'],
];

test('RPA Queue: tokens, machines and pools are refused 409 machines_off in one sentence that names RPA Control, after the key.use event and nothing else', async () => {
  assert.equal(ADMIN_MESSAGES.machines_off, 'RPA Queue holds the work queues only, so it has no enrollment tokens, machines or pools: those are in RPA Control.');
  assert.equal(ADMIN_MESSAGES.machines_off, NO_MACHINES);
  const pool = auditOnlyPool();
  await withControl(queue(), async ({ admin }) => {
    for (const [method, path, body, action] of MACHINE_SIDE) {
      const before = pool.events.length;
      const r = await call(admin, method, path, { auth: ADMIN_KEY, body });
      assert.equal(r.status, 409, `${method} ${path}: ${r.text}`);
      assert.deepEqual(r.json, { error: 'machines_off', message: ADMIN_MESSAGES.machines_off }, `${method} ${path}`);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.deepEqual(pool.events.slice(before).map((e) => [e.event, e.action, e.outcome]), [['key.use', action, 'ok']], `${method} ${path}: its key.use event`);
    }
    // Without the admin key: 401, as on every admin route, and nothing written.
    const before = pool.events.length;
    for (const [method, path, body] of MACHINE_SIDE) assert.equal((await call(admin, method, path, { body })).status, 401, `${method} ${path}`);
    assert.equal(pool.events.length, before);
    assert.deepEqual(pool.others, [], 'no other statement: no token, machine or pool was read or written');
  }, pool);
});

test('RPA Queue: a client key for pools, or a read-only key, is refused 409 machines_off before anything is written', async () => {
  assert.equal(CLIENT_KEY_ERRORS.machines_off.status, 409);
  assert.equal(CLIENT_KEY_ERRORS.machines_off.message, 'RPA Queue holds the work queues only, so a client key here names queues or is an audit key: pools and read-only keys are in RPA Control.');
  const pool = auditOnlyPool();
  await withControl(queue(), async ({ admin }) => {
    for (const body of [
      { name: 'n8n', pools: ['finance'], queues: ['invoices'] },
      { name: 'n8n', pools: ['finance'], queues: [] },
      { name: 'scaler', pools: ['finance'], queues: [], readOnly: true },
    ]) {
      const r = await call(admin, 'POST', '/v1/admin/client-keys', { auth: ADMIN_KEY, body });
      assert.equal(r.status, 409, JSON.stringify(body));
      assert.deepEqual(r.json, { error: 'machines_off', message: CLIENT_KEY_ERRORS.machines_off.message }, JSON.stringify(body));
    }
    // A request wrong in itself is 400, as in RPA Control, before the role's refusal: a read-only key with no pool.
    const wrong = await call(admin, 'POST', '/v1/admin/client-keys', { auth: ADMIN_KEY, body: { name: 'scaler', pools: [], queues: [], readOnly: true } });
    assert.deepEqual([wrong.status, wrong.json.error], [400, 'invalid_message']);
    assert.deepEqual(pool.events.map((e) => e.action), Array(4).fill('client-keys.create'));
    assert.deepEqual(pool.others, [], 'no transaction: nothing was made');
  }, pool);
});

test('createClientKey: with machines false a key for queues or an audit key is checked as before; pools or read-only are machines_off', async () => {
  const noDatabase = { connect: () => assert.fail('the database was asked') };
  for (const request of [{ pools: ['finance'] }, { pools: ['finance'], queues: ['invoices'] }, { pools: ['finance'], readOnly: true }]) {
    await assert.rejects(createClientKey(noDatabase, { name: 'k', ...request, by: ADMIN_KEY_ACTOR, machines: false }), (err) => err.code === 'machines_off' && err.status === 409, JSON.stringify(request));
  }
  // The other rules still speak first for what they are about: a wrong name, no scope at all.
  await assert.rejects(createClientKey(noDatabase, { name: '-bad', queues: ['invoices'], by: ADMIN_KEY_ACTOR, machines: false }), (err) => err.code === 'invalid_message' && err.field === 'name');
  await assert.rejects(createClientKey(noDatabase, { name: 'k', by: ADMIN_KEY_ACTOR, machines: false }), (err) => err.code === 'invalid_message' && err.field === 'pools');
  // A read-only key with no pool, or an audit key with pools, is wrong in itself: 400 before the role's refusal.
  await assert.rejects(createClientKey(noDatabase, { name: 'k', readOnly: true, by: ADMIN_KEY_ACTOR, machines: false }), (err) => err.code === 'invalid_message' && err.field === 'pools');
  await assert.rejects(createClientKey(noDatabase, { name: 'k', audit: true, pools: ['finance'], by: ADMIN_KEY_ACTOR, machines: false }), (err) => err.code === 'invalid_message' && err.field === 'audit');
});

// ---- The console and /metrics

const adminSession = { name: 'Ada', role: 'admin', csrf: 'c'.repeat(43) };
const firstPage = { prefix: '', state: undefined, page: 1, offset: 0 };

/** The console paths consolePages registers, with the config given. */
function consolePaths(cfg) {
  const paths = [];
  const route = (method, where) => paths.push(typeof where === 'string' ? where : where.prefix);
  consolePages({ route, pool: countingPool(), config: cfg, log: memoryLog().log, registry: undefined, workerLeg: undefined, now: Date.now, queues: undefined });
  return paths;
}

test('RPA Queue: the console registers no Machines and no Enrollment tokens page; RPA Control registers both', () => {
  const off = consolePaths(queue());
  assert.deepEqual(off.filter((p) => p.startsWith('/console/machines') || p.startsWith('/console/tokens')), []);
  assert.ok(off.includes('/console/client-keys') && off.includes('/console/sessions'), 'the others stay');
  const on = consolePaths(control());
  assert.ok(on.includes('/console/machines') && on.includes('/console/tokens'));
});

test('RPA Queue: the navigation has no Machines or Enrollment tokens link, and the key form has no Pools field and no Read-only box', () => {
  const offNav = renderPage('Client keys', '', { session: adminSession, machines: false });
  assert.doesNotMatch(offNav, /href="\/console\/machines"|href="\/console\/tokens"/);
  for (const path of ['/console/client-keys', '/console/queues', '/console/sessions']) assert.match(offNav, new RegExp(`href="${path}"`));
  assert.match(renderPage('Client keys', '', { session: adminSession }), /href="\/console\/machines"[\s\S]*href="\/console\/tokens"/, 'RPA Control: both links');
  const offForm = htmlText(keysBody({ keys: [], total: 0, query: firstPage, session: adminSession, connections: () => 0, machines: false }));
  assert.doesNotMatch(offForm, /name="pools"|name="readOnly"/);
  assert.match(offForm, /name="queues"/);
  assert.match(offForm, /It reaches only the queues you name/);
  const onForm = htmlText(keysBody({ keys: [], total: 0, query: firstPage, session: adminSession, connections: () => 0 }));
  assert.match(onForm, /name="pools"[\s\S]*name="readOnly"/);
});

test('RPA Queue: /metrics has rpa_queue_ names and no series of the machine side', async () => {
  await withControl(queue(), async ({ admin }) => {
    const text = (await get(admin, '/metrics')).body;
    assert.doesNotMatch(text, /rpa_control_/, 'no name of RPA Control');
    for (const name of ['rpa_queue_machines_connected', 'rpa_queue_channels_open', 'rpa_queue_runs_waiting', 'rpa_queue_data_channel_open_timeouts_total', 'rpa_queue_machines']) {
      assert.doesNotMatch(text, new RegExp(`^(?:# (?:HELP|TYPE) )?${name}[ {]`, 'm'), name);
    }
    assert.match(text, /^rpa_queue_leader 1$/m);
    assert.match(text, /^rpa_queue_database_up 0$/m, 'the stand-in database does not answer');
    // The database's numbers (queue items, the outbox) are left out while it does not answer: the test with a
    // database below shows rpa_queue_items.
    assert.doesNotMatch(text, /_items[ {]/, 'no stale or made-up database numbers');
  });
});

test('RPA Queue: what a request renders names the role of the config it was started with, not the image\'s (a checkout is RPA Control)', async () => {
  const q = ROLES.queue;
  assert.equal(httpMessages(q).internal_error, 'RPA Queue could not answer this request.');
  assert.match(httpMessages(q).too_many_connections, /^RPA Queue keeps its last connections \(RPA_QUEUE_SERVICE_MAX_CONNECTIONS\)/);
  assert.match(queueMessages(q).crowded, /RPA Queue keeps its last connections/);
  assert.match(adminMessages(q).unauthorized, /unless RPA Queue is configured/);
  for (const texts of [httpMessages(q), queueMessages(q), adminMessages(q)]) {
    for (const [code, text] of Object.entries(texts)) {
      if (code !== 'machines_off' && code !== 'queues_moved') assert.ok(!text.includes('RPA Control'), `${code}: ${text}`);
    }
  }
  assert.match(renderPage('Client keys', '', { product: q.product }), /<title>Client keys - RPA Queue<\/title>[\s\S]*<a class="home" href="\/console">RPA Queue<\/a>/);
  await withControl(queue(), async ({ admin }) => {
    const r = await call(admin, 'GET', '/v1/admin/client-keys');
    assert.deepEqual([r.status, r.json.error], [401, 'unauthorized']);
    assert.equal(r.json.message, adminMessages(q).unauthorized);
  });
});

// ---- With a database

test('RPA Queue: the queue path works: queue create, add, peek, claim, extend, complete, defer, the review list and resolve, with a key made here and one made earlier for pools and queues', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    // Made by RPA Control 0.3.0, before the split: it names a pool and a queue.
    const earlier = (await createClientKey(pool, { name: 'earlier', pools: ['finance'], queues: ['invoices'], by: ADMIN_KEY_ACTOR })).secret;
    await withControl(queue(), async ({ service, admin }) => {
      const adminCall = (method, path, body) => call(admin, method, path, { auth: ADMIN_KEY, body });
      assert.equal((await adminCall('POST', '/v1/admin/queues', { name: 'invoices', feeds: 'browser', limit: 10 })).status, 201, 'queue create');
      const made = await adminCall('POST', '/v1/admin/client-keys', { name: 'n8n', pools: [], queues: ['invoices'] });
      assert.equal(made.status, 201, made.text);
      assert.deepEqual([made.json.pools, made.json.queues], [[], ['invoices']]);
      assert.match(made.json.clientKey, /^rpa_ck_[A-Za-z0-9_-]{43}@rpa-queue\.example\.com$/, 'bound to the first public host');
      const key = made.json.clientKey.split('@')[0];
      const post = (path, body, auth = key) => call(service, 'POST', path, { auth, body });

      const added = await post('/v1/queues/invoices/items', { items: [{ reference: 'A-1', payload: { n: 1 } }, { payload: { n: 2 } }, { payload: { n: 3 } }] });
      assert.equal(added.status, 200, added.text);
      assert.equal(added.json.added.length, 3);
      // RPA Control's rpa_control_queue_items is rpa_queue_items here: the prefix's own word is not repeated.
      const metrics = (await get(admin, '/metrics')).body;
      assert.match(metrics, /^rpa_queue_database_up 1$/m, metrics);
      assert.match(metrics, /^# HELP rpa_queue_items /m);
      assert.match(metrics, /^rpa_queue_items\{queue="invoices",status="new"\} 3$/m, metrics);
      assert.doesNotMatch(metrics, /rpa_queue_queue_items|rpa_control_/);
      const peeked = await post('/v1/queues/invoices/next', { max: 5, waitMs: 0, lockSeconds: 60, watcher: 'w1', limit: 5, peek: true });
      assert.equal(parseQueueClaimAnswer(peeked.text).items.length, 3, 'peek');
      // The key made earlier keeps its queue rights.
      const claimed = await post('/v1/queues/invoices/next', { max: 3, waitMs: 0, lockSeconds: 600, watcher: 'w1', limit: 100 }, earlier);
      assert.equal(claimed.status, 200, claimed.text);
      const [a, b, c] = parseQueueClaimAnswer(claimed.text).items;
      assert.ok(a && b && c, 'three items claimed');
      const extended = await post(`/v1/items/${a.id}/extend`, { lockToken: a.lockToken, lockSeconds: 900 }, earlier);
      assert.deepEqual([extended.status, extended.json.status], [200, 'in_progress']);
      const done = await post(`/v1/items/${a.id}/complete`, { lockToken: a.lockToken, outcome: 'done', result: {} }, earlier);
      assert.deepEqual([done.status, done.json.status], [200, 'done']);
      const until = new Date(Date.now() + 600_000).toISOString();
      const deferred = await post(`/v1/items/${b.id}/defer`, { lockToken: b.lockToken, until }, earlier);
      assert.deepEqual([deferred.status, deferred.json.status], [200, 'deferred']);
      const review = await post(`/v1/items/${c.id}/complete`, { lockToken: c.lockToken, outcome: 'system', submitted: true }, earlier);
      assert.deepEqual([review.status, review.json.status], [200, 'review']);
      const list = await call(service, 'GET', '/v1/review', { auth: key });
      assert.equal(list.status, 200, list.text);
      assert.deepEqual(list.json.items.map((i) => i.id), [c.id]);
      const resolved = await adminCall('POST', `/v1/admin/items/${c.id}/resolve`, { to: 'failed' });
      assert.deepEqual([resolved.status, resolved.json.status], [200, 'failed']);

      // The pool rights of the earlier key do nothing: the machine list and pool capacity do not exist.
      for (const path of ['/v1/machines', '/v1/pools']) assert.equal((await call(service, 'GET', path, { auth: earlier })).status, 404, path);
      // Key list (no open connections: there is no worker leg), the audit state and key revocation work as before.
      const keys = await adminCall('GET', '/v1/admin/client-keys');
      assert.equal(keys.status, 200);
      assert.deepEqual(keys.json.clientKeys.flatMap((k) => k.values.map((v) => v.connections)), [0, 0]);
      assert.equal((await adminCall('GET', '/v1/admin/audit')).status, 200);
      const revoked = await adminCall('POST', `/v1/admin/client-keys/${made.json.id}/revoke`);
      assert.equal(revoked.status, 200, revoked.text);
      assert.equal((await post('/v1/queues/invoices/items', { items: [{ payload: {} }] })).status, 401, 'a revoked key is refused');
    }, pool);
  });
});

test('RPA Queue leaves the rows of machines and tokens alone: inert there, and RPA Control still shows them', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await pool.query("INSERT INTO machines (name, pool, public_key, status) VALUES ('PC-01', 'finance', 'key-of-pc-01', 'active')");
    const count = async (table) => (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
    await withControl(control(), async ({ admin }) => {
      assert.equal((await call(admin, 'POST', '/v1/admin/tokens', { auth: ADMIN_KEY, body: { pool: 'finance' } })).status, 201);
    }, pool);
    await withControl(queue(), async ({ admin }) => {
      for (const path of ['/v1/admin/machines', '/v1/admin/tokens', '/v1/admin/pools']) {
        assert.equal((await call(admin, 'GET', path, { auth: ADMIN_KEY })).json.error, 'machines_off', path);
      }
      assert.equal((await call(admin, 'POST', '/v1/admin/machines/PC-01/revoke', { auth: ADMIN_KEY })).status, 409);
    }, pool);
    assert.deepEqual([await count('machines'), await count('tokens')], [1, 1], 'nothing deleted');
    assert.equal((await pool.query("SELECT status FROM machines WHERE name = 'PC-01'")).rows[0].status, 'active', 'nothing changed');
    await withControl(control(), async ({ admin }) => {
      const machines = await call(admin, 'GET', '/v1/admin/machines', { auth: ADMIN_KEY });
      assert.deepEqual(machines.json.machines.map((m) => [m.name, m.status]), [['PC-01', 'active']]);
      const tokens = await call(admin, 'GET', '/v1/admin/tokens', { auth: ADMIN_KEY });
      assert.equal(tokens.json.tokens.length, 1);
    }, pool);
  });
});

test('RPA Queue: the console on a signed-in session: no Machines or Enrollment tokens page or link, no line about machines waiting, keys for queues only', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await pool.query("INSERT INTO machines (name, pool, public_key, status) VALUES ('PC-02', 'finance', 'key-of-pc-02', 'pending')");
    const mem = memoryLog();
    const cfg = queue();
    const listener = createListener('admin', { log: mem.log, proxies: proxyList([]) });
    const audit = createAudit({ pool, settings: cfg.audit, log: mem.log });
    const ui = consoleRoutes(listener, { pool, config: cfg, log: mem.log, audit });
    await new Promise((resolve) => listener.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${listener.server.address().port}`;
    try {
      const session = await createSession(pool, { subject: 'admin-1', name: 'Ada', role: 'admin', issuer: 'https://idp.example.com/realm' });
      const cookie = { headers: { cookie: `${SESSION_COOKIE}=${session}` } };
      const home = await get(base, '/console', cookie);
      assert.equal(home.status, 200, home.body.slice(0, 300));
      for (const [name, value] of Object.entries(CONSOLE_HEADERS)) assert.equal(home.headers.get(name), value, name);
      assert.doesNotMatch(home.body, /\/console\/machines|\/console\/tokens/, 'no link, in the page or the navigation');
      assert.doesNotMatch(home.body, /wait for approval|waits for approval/, 'no line about machines waiting');
      assert.match(home.body, /href="\/console\/client-keys"/);
      for (const path of ['/console/machines', '/console/tokens', '/console/machines/PC-02/approve']) {
        const r = await get(base, path, cookie);
        assert.equal(r.status, 404, path);
        assert.doesNotMatch(r.body, /PC-02/, `${path}: nothing of the machine`);
      }
      const keys = await get(base, '/console/client-keys', cookie);
      assert.equal(keys.status, 200);
      assert.doesNotMatch(keys.body, /name="pools"|name="readOnly"|\/console\/machines/);
      const form = (fields) => get(base, '/console/client-keys', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE}=${session}`, 'content-type': 'application/x-www-form-urlencoded', origin: CONSOLE_URL },
        body: new URLSearchParams({ csrf: csrfToken(session), once: keys.body.match(/name="once" value="([^"]+)"/)[1], name: 'n8n', queues: 'invoices', expires: '', ...fields }).toString(),
      });
      const refused = await form({ pools: 'finance' });
      assert.equal(refused.status, 409, refused.body.slice(0, 300));
      assert.match(refused.body, /pools and read-only keys are in RPA Control/);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM client_keys')).rows[0].n, 0, 'nothing made');
      const made = await form({});
      assert.equal(made.status, 201, made.body.slice(0, 300));
      assert.match(made.body, /rpa_ck_[A-Za-z0-9_-]{43}@rpa-queue\.example\.com/);
    } finally {
      await ui.close();
      await audit.close();
      await listener.drain(0);
      await listener.closeRemaining(0);
    }
  });
});
