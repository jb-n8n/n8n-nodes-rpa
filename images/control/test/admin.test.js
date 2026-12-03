// The admin API (admin listener) and the break-glass admin key. The refusals need no database: a stand-in pool fails
// the test if it is asked anything. The tests that need Postgres are skipped, with a message, when
// RPA_CONTROL_TEST_DATABASE_URL is not set, and run in CI's control-db job (Postgres 16 and 17, direct and through
// PgBouncer), where RPA_CONTROL_REQUIRE_DB=1 makes a missing database a failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { inspect } from 'node:util';
import { encodeRunMetadata, secretHash } from '../protocol/messages.mjs';
import { openWebSocket, UpgradeRefusedError } from '../protocol/ws.mjs';
import { ConfigError, loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { issueSecret, lookupClientKey } from '../src/secrets.mjs';
import { adminRoutes } from '../src/admin.mjs';
import { createListener, proxyList } from '../src/http.mjs';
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

async function withControl(fn, { config = adminConfig({ key: ADMIN_KEY }), pool = noDatabase() } = {}) {
  const mem = memoryLog();
  const control = createControl({ config, pool, log: mem.log });
  await control.listen(LOOPBACK);
  try {
    await fn({ control, admin: control.address('admin'), service: control.address('service'), mem });
  } finally {
    await control.close(0);
  }
}

/** An admin listener that is not listening, with the admin API registered on it: the routes it registered. */
function registeredRoutes() {
  const listener = createListener('admin', { log: memoryLog().log, proxies: proxyList([]) });
  const recorded = [];
  const spy = {
    route(method, where, handler) {
      recorded.push([method, typeof where === 'string' ? where : `${where.prefix}x`]);
      return listener.route(method, where, handler);
    },
  };
  adminRoutes(spy, { pool: noDatabase(), config: adminConfig({ key: ADMIN_KEY }), log: memoryLog().log, registry: {}, workerLeg: {} });
  return recorded;
}

// Every route the admin API registers, taken from the listener's route table: a route added without the admin key's
// check is in this list and fails the refusal tests below.
const ROUTES = registeredRoutes();

test('the route table holds the admin API: at least the token, machine, client key and queue routes', () => {
  assert.ok(ROUTES.length >= 10, JSON.stringify(ROUTES));
  for (const part of ['tokens', 'machines', 'client-keys', 'queues']) assert.ok(ROUTES.some(([, path]) => path.includes(`/v1/admin/${part}`)), part);
});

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
    for (const key of [undefined, issueSecret('adminKey').secret, issueSecret('clientKey').secret, `${ADMIN_KEY}x`]) await refusedEverywhere(admin, key);
    const lower = await fetch(`${admin}/v1/admin/tokens`, { headers: { Authorization: `bearer ${ADMIN_KEY}` } });
    assert.equal(lower.status, 401);
    const twice = await raw(admin, `GET /v1/admin/tokens HTTP/1.1\r\nHost: x\r\nConnection: close\r\nAuthorization: Bearer ${ADMIN_KEY}\r\nAuthorization: Bearer ${ADMIN_KEY}\r\n\r\n`);
    assert.match(twice.data, /^HTTP\/1\.1 401 /);
    assert.ok(!mem.text().includes(ADMIN_KEY), 'the admin key is in no log line');
  });
});

test('a request without the admin key is refused before its body is read: a malformed body or a promised huge one still gets 401', async () => {
  await withControl(async ({ admin }) => {
    for (const [method, path] of ROUTES.filter(([m]) => m === 'POST')) {
      for (const key of [undefined, `${ADMIN_KEY}x`]) {
        const auth = key === undefined ? '' : `Authorization: Bearer ${key}\r\n`;
        const bad = await raw(admin, `${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${auth}Content-Type: application/json\r\nContent-Length: 1\r\n\r\n{`);
        assert.match(bad.data, /^HTTP\/1\.1 401 /, `malformed body: ${method} ${path}`);
        const huge = await raw(admin, `${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${auth}Content-Type: application/json\r\nContent-Length: 100000000\r\n\r\n`);
        assert.match(huge.data, /^HTTP\/1\.1 401 /, `huge body: ${method} ${path}`);
      }
    }
  });
});

test('a key that expires while the service runs is refused from then on; the service warns once at start about a key that is already expired', async () => {
  let clock = Date.parse('2030-01-01T00:00:00Z');
  const mem = memoryLog();
  const listener = createListener('admin', { log: mem.log, proxies: proxyList([]) });
  adminRoutes(listener, { pool: noDatabase(), config: adminConfig({ key: ADMIN_KEY, expires: '2030-01-01T01:00:00Z' }), log: mem.log, registry: { list: async () => [] }, workerLeg: {}, now: () => clock });
  assert.doesNotMatch(mem.text(), /admin key expired/, 'no warning for a key that is valid at start');
  listener.server.listen(0, '127.0.0.1');
  await once(listener.server, 'listening');
  const base = `http://127.0.0.1:${listener.server.address().port}`;
  try {
    // The database is never reached by the refusal; the machine list needs only the registry stand-in and the event write.
    clock = Date.parse('2030-01-01T02:00:00Z');
    const late = await call(base, 'GET', '/v1/admin/tokens', { key: ADMIN_KEY });
    assert.equal(late.status, 401, 'refused once its expiry passed');
    assert.equal(late.json.error, 'unauthorized');
  } finally {
    await listener.drain(100);
    await listener.closeRemaining(100);
  }
  const expired = memoryLog();
  adminRoutes(createListener('admin', { log: expired.log, proxies: proxyList([]) }), { pool: noDatabase(), config: adminConfig({ key: ADMIN_KEY, expires: '2020-01-01T00:00:00Z' }), log: expired.log, registry: {}, workerLeg: {} });
  assert.equal(expired.text().split('the admin key expired').length - 1, 1);
  assert.ok(!expired.text().includes(ADMIN_KEY));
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

async function withDatabaseControl(fn, env = {}) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await withControl((ctx) => fn({ ...ctx, pool }), { config: adminConfig({ key: ADMIN_KEY, env }), pool });
  });
}

/**
 * Puts a stand-in leg for the machine into the control's registry, as the machine leg does after a welcome. `ends`
 * receives each close code the registry ends it with, and the machine's stored status at that moment.
 */
async function attachLeg(control, pool, machineId, ends) {
  const { rows } = await pool.query('SELECT name, pool FROM machines WHERE id = $1', [machineId]);
  const leg = {
    send() {},
    probe: async () => true,
    end(code) {
      ends.push(pool.query('SELECT status FROM machines WHERE id = $1', [machineId]).then((r) => ({ code, statusThen: r.rows[0].status })));
    },
  };
  assert.ok(control.registry.attach({ machineId, name: rows[0].name, pool: rows[0].pool, leg }, control.registry.dropCount(machineId)));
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
    assert.deepEqual(list.json.tokens.map((t) => [t.id, t.usesLeft, t.ended]), [[made.json.id, 50, false]]);
    assert.deepEqual(Object.keys(list.json.tokens[0]).sort(), ['createdAt', 'createdBy', 'ended', 'expiresAt', 'id', 'pool', 'usesLeft']);
    assert.ok(!mem.text().includes(made.json.token), 'the token is in no log line');
    const over = await call(admin, 'POST', '/v1/admin/tokens', { key: ADMIN_KEY, body: { pool: 'Finance', uses: 501 } });
    assert.equal(over.status, 400);
    assert.equal(over.json.error, 'invalid_message');
  });
});

test('an enrollment token can be ended once: the list says ended, a repeat answers the same and writes no second event, an unknown id is 404', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    const made = await call(admin, 'POST', '/v1/admin/tokens', { key: ADMIN_KEY, body: { pool: 'Finance', uses: 5 } });
    const path = `/v1/admin/tokens/${made.json.id}/revoke`;
    for (const key of [undefined, issueSecret('adminKey').secret]) assert.equal((await call(admin, 'POST', path, { key })).status, 401);
    assert.equal((await pool.query('SELECT uses_left FROM tokens')).rows[0].uses_left, 5, 'a refused request changes nothing');
    const first = await call(admin, 'POST', path, { key: ADMIN_KEY });
    const second = await call(admin, 'POST', path, { key: ADMIN_KEY });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    assert.deepEqual(first.json, { id: made.json.id, pool: 'Finance', ended: true });
    assert.deepEqual(second.json, first.json);
    assert.equal((await pool.query('SELECT uses_left FROM tokens')).rows[0].uses_left, 0);
    const { rows } = await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'token.revoke'");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].event.token, { id: made.json.id, pool: 'Finance' });
    assert.ok(!JSON.stringify(rows[0].event).includes(made.json.token));
    const list = await call(admin, 'GET', '/v1/admin/tokens', { key: ADMIN_KEY });
    assert.deepEqual(list.json.tokens.map((t) => [t.id, t.usesLeft, t.ended]), [[made.json.id, 0, true]]);
    for (const id of ['22222222-2222-4222-8222-222222222222', 'not-an-id']) {
      const r = await call(admin, 'POST', `/v1/admin/tokens/${id}/revoke`, { key: ADMIN_KEY });
      assert.deepEqual([r.status, r.json.error], [404, 'not_found'], id);
    }
    assert.equal((await call(admin, 'POST', `/v1/admin/tokens/${made.json.id}/other`, { key: ADMIN_KEY })).status, 404);
  });
});

test('revoke and release write the row first, then drop the machine\'s leg in the registry; approve activates a pending machine', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ control, admin, pool }) => {
    const id = await addMachine(pool, 'PC-01');
    const ends = [];
    await attachLeg(control, pool, id, ends);
    const revoked = await call(admin, 'POST', '/v1/admin/machines/pc-01/revoke', { key: ADMIN_KEY });
    assert.equal(revoked.status, 200);
    assert.deepEqual(revoked.json, { machineId: id, name: 'PC-01', pool: 'Finance', status: 'revoked' });
    assert.deepEqual(await Promise.all(ends), [{ code: 'machine_revoked', statusThen: 'revoked' }]);
    assert.equal(control.registry.get(id), undefined, 'no leg held');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM revoked_keys WHERE public_key = $1', ['key-of-PC-01'])).rows[0].n, 1);
    assert.equal((await call(admin, 'POST', '/v1/admin/machines/pc-01/revoke', { key: ADMIN_KEY })).status, 409);

    await attachLeg(control, pool, id, ends);
    const released = await call(admin, 'POST', '/v1/admin/machines/PC-01/release', { key: ADMIN_KEY });
    assert.equal(released.json.status, 'released');
    assert.deepEqual((await Promise.all(ends))[1], { code: 'machine_released', statusThen: 'released' });
    assert.equal(control.registry.get(id), undefined);

    const pendingId = await addMachine(pool, 'pc-02', 'pending');
    await attachLeg(control, pool, pendingId, ends);
    const approved = await call(admin, 'POST', '/v1/admin/machines/pc-02/approve', { key: ADMIN_KEY });
    assert.equal(approved.json.status, 'active');
    assert.equal(ends.length, 2, 'approving drops nothing');
    assert.ok(control.registry.get(pendingId), 'its leg stays');
    assert.equal((await pool.query('SELECT status FROM machines WHERE id = $1', [pendingId])).rows[0].status, 'active');
    assert.equal((await call(admin, 'POST', '/v1/admin/machines/pc-02/approve', { key: ADMIN_KEY })).status, 409);
    assert.equal((await call(admin, 'POST', '/v1/admin/machines/pc-09/revoke', { key: ADMIN_KEY })).status, 404);

    // The admin's changes (the legs attached here also write machine.connect and machine.disconnect).
    const { rows } = await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' IN ('machine.revoke', 'machine.release', 'machine.approve') ORDER BY seq");
    assert.deepEqual(rows.map((r) => r.event.event), ['machine.revoke', 'machine.release', 'machine.approve']);
  });
});

test('the machine list holds every stored machine, online and busy as the registry knows them', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ control, admin, pool }) => {
    const on = await addMachine(pool, 'pc-01');
    await addMachine(pool, 'PC-02', 'pending');
    await attachLeg(control, pool, on, []);
    control.registry.heartbeat(on, { version: '0.3.1', busy: true });
    const r = await call(admin, 'GET', '/v1/admin/machines', { key: ADMIN_KEY });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.machines.map((m) => [m.name, m.status, m.version, m.online, m.busy]), [
      ['pc-01', 'active', '0.3.1', true, true],
      ['PC-02', 'pending', null, false, false],
    ]);
    assert.equal(r.json.machines[0].machineId, on);
    assert.match(r.json.machines[0].lastSeen, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(r.json.machines[1].lastSeen, null);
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

/** A worker's connect to the service listener with a client key, waiting for a machine in the pool: the open socket or the refusal. */
async function workerConnect(service, key) {
  try {
    const { conn } = await openWebSocket(`${service}/v1/connect?pool=Finance&waitMs=60000`, {
      headers: { Authorization: `Bearer ${key}`, 'X-RPA-Run': encodeRunMetadata({ workflowId: 'wf1', executionId: 'ex1', mode: 'run', hash: 'a'.repeat(64) }) },
    });
    const w = { conn, closed: new Promise((resolve) => conn.on('close', resolve)) };
    conn.start();
    return w;
  } catch (e) {
    if (!(e instanceof UpgradeRefusedError)) throw e;
    return { status: e.status, error: JSON.parse(e.body).error };
  }
}

const addClientKey = async (pool, name) => {
  const { secret, hash } = issueSecret('clientKey');
  const id = (await pool.query("INSERT INTO client_keys (hash, name, pools, created_by) VALUES ($1, $2, '{Finance}', 'test') RETURNING id", [hash, name])).rows[0].id;
  return { id, secret };
};

test('revoking a client key needs the admin key: a refused request changes nothing', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    const leaked = await addClientKey(pool, 'leaked');
    for (const key of [undefined, issueSecret('adminKey').secret, issueSecret('clientKey').secret]) {
      const r = await call(admin, 'POST', `/v1/admin/client-keys/${leaked.id}/revoke`, { key });
      assert.equal(r.status, 401);
    }
    assert.equal((await pool.query('SELECT revoked_at FROM client_keys WHERE id = $1', [leaked.id])).rows[0].revoked_at, null);
    assert.ok(await lookupClientKey(pool, leaked.secret), 'the key still works');
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_outbox WHERE event->>'event' = 'client-key.revoke'")).rows[0].n, 0);
  });
});

test('revoking a client key turns it off: the lookup misses it, its connections end with 4401 unauthorized, another key\'s stay, a new connect is refused', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, service, pool, mem }) => {
    await addMachine(pool, 'PC-01');
    const leaked = await addClientKey(pool, 'leaked');
    const other = await addClientKey(pool, 'other');
    const onLeaked = await workerConnect(service, leaked.secret);
    const onOther = await workerConnect(service, other.secret);
    assert.ok(onLeaked.conn && onOther.conn, 'both connected');

    const r = await call(admin, 'POST', `/v1/admin/client-keys/${leaked.id}/revoke`, { key: ADMIN_KEY });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(r.json).sort(), ['id', 'name', 'revokedAt']);
    assert.equal(r.json.id, leaked.id);
    assert.equal(await lookupClientKey(pool, leaked.secret), undefined);
    assert.ok(await lookupClientKey(pool, other.secret));
    const closed = await onLeaked.closed;
    assert.deepEqual([closed.code, closed.reason], [4401, 'unauthorized']);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(onOther.conn.closed, false, 'the other key\'s connection stays');
    const again = await workerConnect(service, leaked.secret);
    assert.deepEqual([again.status, again.error], [401, 'unauthorized']);
    assert.equal((await workerConnect(service, issueSecret('clientKey').secret)).status, 401, 'the same refusal as an unknown key');

    const list = await call(admin, 'GET', '/v1/admin/client-keys', { key: ADMIN_KEY });
    assert.equal(list.json.clientKeys.find((k) => k.id === leaked.id).revokedAt, r.json.revokedAt);
    const { rows } = await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'client-key.revoke'");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].event.clientKey, { id: leaked.id, name: 'leaked' });
    for (const shown of [JSON.stringify(rows[0].event), mem.text()]) assert.ok(!shown.includes(leaked.secret) && !shown.includes(secretHash(leaked.secret)));
    onOther.conn.destroy();
  });
});

test('a second revoke of a client key answers the same and changes nothing; an unknown id is 404', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    const leaked = await addClientKey(pool, 'leaked');
    const path = `/v1/admin/client-keys/${leaked.id}/revoke`;
    const first = await call(admin, 'POST', path, { key: ADMIN_KEY });
    const second = await call(admin, 'POST', path, { key: ADMIN_KEY });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(second.json, first.json);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_outbox WHERE event->>'event' = 'client-key.revoke'")).rows[0].n, 1);
    for (const id of ['22222222-2222-4222-8222-222222222222', 'not-an-id']) {
      const r = await call(admin, 'POST', `/v1/admin/client-keys/${id}/revoke`, { key: ADMIN_KEY });
      assert.deepEqual([r.status, r.json.error], [404, 'not_found'], id);
    }
    assert.equal((await call(admin, 'POST', `/v1/admin/client-keys/${leaked.id}/other`, { key: ADMIN_KEY })).status, 404);
  });
});
