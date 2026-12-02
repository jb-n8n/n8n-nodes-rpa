// The admin API (admin listener) and the break-glass admin key. The refusals need no database: a stand-in pool fails
// the test if it is asked anything. The tests that need Postgres are skipped, with a message, when
// RPA_CONTROL_TEST_DATABASE_URL is not set, and run in CI's control-db job (Postgres 16 and 17, direct and through
// PgBouncer), where RPA_CONTROL_REQUIRE_DB=1 makes a missing database a failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { secretHash } from '../protocol/messages.mjs';
import { ConfigError, loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { machineIdOf } from '../src/enroll.mjs';
import { issueSecret, lookupClientKey } from '../src/secrets.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, raw, TEST_PASSWORD } from './service-helpers.js';

const FUTURE = '2999-01-01T00:00:00Z';
const ADMIN_KEY = issueSecret('adminKey').secret;
const DB_URL = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`;

/** Settings with the admin key file holding `key` (no key: the admin key is off). */
function adminConfig({ key, expires = FUTURE, env = {} } = {}) {
  const files = { '/run/secrets/db-url': DB_URL, '/run/secrets/admin-key': key };
  return loadConfig(
    {
      RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com',
      RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url',
      ...(key === undefined ? {} : { RPA_CONTROL_ADMIN_KEY_FILE: '/run/secrets/admin-key', RPA_CONTROL_ADMIN_KEY_EXPIRES: expires }),
      ...env,
    },
    { readFile: (path) => files[path] },
  );
}

/** A stand-in pool that fails the test if anything asks it. */
const noDatabase = () => ({
  query: () => assert.fail('the database was asked'),
  connect: () => assert.fail('the database was asked'),
  end: async () => {},
});

async function call(base, method, path, { key, body } = {}) {
  const headers = {};
  if (key !== undefined) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

async function withControl(fn, { config = adminConfig({ key: ADMIN_KEY }), pool = noDatabase(), machines } = {}) {
  const mem = memoryLog();
  const control = createControl({ config, pool, log: mem.log, ...(machines ? { machines } : {}) });
  await control.listen(LOOPBACK);
  try {
    await fn({ admin: control.address('admin'), service: control.address('service'), mem });
  } finally {
    await control.close(0);
  }
}

const ROUTES = [
  ['GET', '/v1/admin/tokens'],
  ['POST', '/v1/admin/tokens'],
  ['DELETE', '/v1/admin/tokens/11111111-1111-4111-8111-111111111111'],
  ['GET', '/v1/admin/machines'],
  ['POST', '/v1/admin/machines/pc-01/revoke'],
  ['POST', '/v1/admin/machines/pc-01/unknown'],
  ['GET', '/v1/admin/client-keys'],
  ['POST', '/v1/admin/client-keys'],
  ['GET', '/v1/admin/queues'],
  ['POST', '/v1/admin/queues'],
];

async function refusedEverywhere(admin, key) {
  for (const [method, path] of ROUTES) {
    const r = await call(admin, method, path, { key, body: method === 'POST' ? { pool: 'finance' } : undefined });
    assert.equal(r.status, 401, `${method} ${path}`);
    assert.equal(r.json.error, 'unauthorized');
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
}

// ---- without a database

test('with no admin key configured, every admin route refuses every key before it asks the database', async () => {
  await withControl(async ({ admin }) => refusedEverywhere(admin, ADMIN_KEY), { config: adminConfig() });
});

test('an expired admin key is refused', async () => {
  await withControl(async ({ admin }) => refusedEverywhere(admin, ADMIN_KEY), { config: adminConfig({ key: ADMIN_KEY, expires: '2020-01-01T00:00:00Z' }) });
});

test('another key, a key of another kind, a lowercase bearer or two Authorization headers are refused', async () => {
  await withControl(async ({ admin, mem }) => {
    for (const key of [issueSecret('adminKey').secret, issueSecret('clientKey').secret, `${ADMIN_KEY}x`]) await refusedEverywhere(admin, key);
    const lower = await fetch(`${admin}/v1/admin/tokens`, { headers: { Authorization: `bearer ${ADMIN_KEY}` } });
    assert.equal(lower.status, 401);
    const twice = await raw(admin, `GET /v1/admin/tokens HTTP/1.1\r\nHost: x\r\nConnection: close\r\nAuthorization: Bearer ${ADMIN_KEY}\r\nAuthorization: Bearer ${ADMIN_KEY}\r\n\r\n`);
    assert.match(twice.data, /^HTTP\/1\.1 401 /);
    assert.ok(!mem.text().includes(ADMIN_KEY), 'the admin key is in no log line');
  });
});

test('the admin API is on the admin listener only', async () => {
  await withControl(async ({ service }) => {
    for (const [method, path] of ROUTES) assert.equal((await call(service, method, path, { key: ADMIN_KEY })).status, 404, `${method} ${path}`);
  });
});

test('the admin key setting: a file with an expiry, holding an admin key; only its hash is kept, and never shown', () => {
  const c = adminConfig({ key: ADMIN_KEY });
  assert.equal(c.adminKey.expiresAt, '2999-01-01T00:00:00.000Z');
  assert.equal(c.adminKey.hash, secretHash(ADMIN_KEY));
  for (const shown of [JSON.stringify(c), inspect(c, { depth: 5 })]) {
    assert.ok(!shown.includes(ADMIN_KEY) && !shown.includes(secretHash(ADMIN_KEY)), shown);
  }
  assert.equal(adminConfig().adminKey, undefined, 'off without the file');
  assert.throws(() => adminConfig({ key: ADMIN_KEY, expires: '' }), (e) => e instanceof ConfigError && /RPA_CONTROL_ADMIN_KEY_EXPIRES is required/.test(e.message));
  assert.throws(() => adminConfig({ env: { RPA_CONTROL_ADMIN_KEY_EXPIRES: FUTURE } }), /without RPA_CONTROL_ADMIN_KEY_FILE/);
  for (const bad of ['tomorrow', '2027-01-31', '2027-01-31T00:00:00', '2027-02-31T00:00:00Z']) {
    assert.throws(() => adminConfig({ key: ADMIN_KEY, expires: bad }), /RFC 3339/, bad);
  }
  for (const wrong of [issueSecret('clientKey').secret, 'rpa_ak_short']) {
    assert.throws(() => adminConfig({ key: wrong }), (e) => /must hold an admin key/.test(e.message) && !e.message.includes(wrong));
  }
});

// ---- with a database

/** A registry stand-in that records which machines were dropped and the status each row had at that moment. */
function fakeRegistry(pool, live = []) {
  const dropped = [];
  return {
    dropped,
    listMachines: () => live,
    async dropMachine(id) {
      const { rows } = await pool.query('SELECT status FROM machines');
      dropped.push({ id, statusThen: rows.map((r) => r.status) });
    },
  };
}

async function withDatabaseControl(fn, env = {}) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const machines = fakeRegistry(pool);
    await withControl((ctx) => fn({ ...ctx, pool, machines }), { config: adminConfig({ key: ADMIN_KEY, env }), pool, machines });
  });
}

const addMachine = async (pool, name, status = 'active') =>
  (await pool.query("INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'Finance', $2, $3) RETURNING id", [name, `key-of-${name}`, status])).rows[0].id;

test('every use of the admin key is a key.use audit event, written before the action', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    assert.equal((await call(admin, 'GET', '/v1/admin/machines', { key: ADMIN_KEY })).status, 200);
    assert.equal((await call(admin, 'POST', '/v1/admin/tokens', { key: ADMIN_KEY, body: { pool: 'x y' } })).status, 400);
    await call(admin, 'GET', '/v1/admin/tokens', { key: issueSecret('adminKey').secret });
    const { rows } = await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'key.use' ORDER BY seq");
    assert.deepEqual(rows.map((r) => r.event.action), ['machines.list', 'tokens.create']);
    for (const { event } of rows) assert.ok(!JSON.stringify(event).includes(ADMIN_KEY));
  });
});

test('a token is shown once, when it is made; the list holds no token and no hash', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool, mem }) => {
    const made = await call(admin, 'POST', '/v1/admin/tokens', { key: ADMIN_KEY, body: { pool: 'Finance', uses: 50, hours: 48 } });
    assert.equal(made.status, 201);
    assert.match(made.json.token, /^rpa_et_[A-Za-z0-9_-]{43}$/);
    assert.equal(made.json.pool, 'Finance');
    assert.equal(made.json.uses, 50);
    const list = await call(admin, 'GET', '/v1/admin/tokens', { key: ADMIN_KEY });
    const text = JSON.stringify(list.json);
    assert.ok(!text.includes(made.json.token) && !text.includes(secretHash(made.json.token)));
    assert.deepEqual(list.json.tokens.map((t) => [t.id, t.usesLeft]), [[made.json.id, 50]]);
    assert.ok(!mem.text().includes(made.json.token), 'the token is in no log line');
    const over = await call(admin, 'POST', '/v1/admin/tokens', { key: ADMIN_KEY, body: { pool: 'Finance', uses: 501 } });
    assert.equal(over.status, 400);
    assert.equal(over.json.error, 'invalid_message');
    assert.equal((await call(admin, 'DELETE', `/v1/admin/tokens/${made.json.id}`, { key: ADMIN_KEY })).status, 200);
    assert.deepEqual((await call(admin, 'GET', '/v1/admin/tokens', { key: ADMIN_KEY })).json.tokens, []);
    assert.equal((await pool.query('SELECT uses_left FROM tokens')).rows[0].uses_left, 0);
  });
});

test('revoke and release write the row first, then drop the machine\'s connection; approve activates a pending machine', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool, machines }) => {
    const id = await addMachine(pool, 'PC-01');
    const revoked = await call(admin, 'POST', '/v1/admin/machines/pc-01/revoke', { key: ADMIN_KEY });
    assert.equal(revoked.status, 200);
    assert.deepEqual(revoked.json, { machineId: machineIdOf(id), name: 'PC-01', pool: 'Finance', status: 'revoked' });
    assert.deepEqual(machines.dropped, [{ id: machineIdOf(id), statusThen: ['revoked'] }]);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM revoked_keys WHERE public_key = $1', ['key-of-PC-01'])).rows[0].n, 1);
    assert.equal((await call(admin, 'POST', '/v1/admin/machines/pc-01/revoke', { key: ADMIN_KEY })).status, 409);

    const released = await call(admin, 'POST', '/v1/admin/machines/PC-01/release', { key: ADMIN_KEY });
    assert.equal(released.json.status, 'released');
    assert.deepEqual(machines.dropped[1], { id: machineIdOf(id), statusThen: ['released'] });

    const pendingId = await addMachine(pool, 'pc-02', 'pending');
    const approved = await call(admin, 'POST', '/v1/admin/machines/pc-02/approve', { key: ADMIN_KEY });
    assert.equal(approved.json.status, 'active');
    assert.equal(machines.dropped.length, 2, 'approving drops nothing');
    assert.equal((await pool.query('SELECT status FROM machines WHERE id = $1', [pendingId])).rows[0].status, 'active');
    assert.equal((await call(admin, 'POST', '/v1/admin/machines/pc-02/approve', { key: ADMIN_KEY })).status, 409);
    assert.equal((await call(admin, 'POST', '/v1/admin/machines/pc-09/revoke', { key: ADMIN_KEY })).status, 404);

    const { rows } = await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' LIKE 'machine.%' ORDER BY seq");
    assert.deepEqual(rows.map((r) => r.event.event), ['machine.revoke', 'machine.release', 'machine.approve']);
  });
});

test('the machine list holds every row with its connection as the registry reports it', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const on = await addMachine(pool, 'pc-01');
    await addMachine(pool, 'pc-02', 'pending');
    const machines = fakeRegistry(pool, [{ machineId: machineIdOf(on), online: true, busy: false }]);
    await withControl(async ({ admin }) => {
      const r = await call(admin, 'GET', '/v1/admin/machines', { key: ADMIN_KEY });
      assert.deepEqual(r.json.machines.map((m) => [m.name, m.status, m.connection]), [
        ['pc-01', 'active', { machineId: machineIdOf(on), online: true, busy: false }],
        ['pc-02', 'pending', null],
      ]);
    }, { config: adminConfig({ key: ADMIN_KEY }), pool, machines });
  });
});

test('a client key is handed out once, bound to the public host name; only the bare key is stored and looked up', { skip: dbSkip }, async () => {
  for (const [hosts, bound] of [['rpa.example.com', 'rpa.example.com'], ['rpa.example.com:8443,other.example.com', 'rpa.example.com:8443']]) {
    await withDatabaseControl(async ({ admin, pool, mem }) => {
      const made = await call(admin, 'POST', '/v1/admin/client-keys', { key: ADMIN_KEY, body: { name: 'n8n-prod', pools: ['Finance'], queues: ['invoices'] } });
      assert.equal(made.status, 201);
      const m = /^(rpa_ck_[A-Za-z0-9_-]{43})@(.+)$/.exec(made.json.clientKey);
      assert.ok(m, 'rpa_ck_…@host');
      assert.equal(m[2], bound);
      assert.deepEqual(await lookupClientKey(pool, m[1]), { id: made.json.id, name: 'n8n-prod', pools: ['Finance'], queues: ['invoices'] });
      assert.equal(await lookupClientKey(pool, made.json.clientKey), undefined, 'the bound form is not a key');
      const list = await call(admin, 'GET', '/v1/admin/client-keys', { key: ADMIN_KEY });
      assert.ok(!JSON.stringify(list.json).includes(m[1]) && !JSON.stringify(list.json).includes(secretHash(m[1])));
      assert.deepEqual(list.json.clientKeys.map((k) => k.name), ['n8n-prod']);
      assert.ok(!mem.text().includes(m[1]), 'the key is in no log line');
      for (const body of [{ name: 'n8n' }, { name: 'n8n', pools: ['a b'] }, { name: 'n8n', pools: ['A', 'a'] }, { name: 'n8n', pools: ['a'], expiresAt: '2020-01-01T00:00:00.000Z' }]) {
        const r = await call(admin, 'POST', '/v1/admin/client-keys', { key: ADMIN_KEY, body });
        assert.equal(r.status, 400, JSON.stringify(body));
      }
    }, { RPA_CONTROL_PUBLIC_HOSTS: hosts });
  }
});
