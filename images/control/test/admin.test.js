// The admin API (admin listener) and the break-glass admin key. The refusals need no database: a stand-in pool fails
// the test if it is asked anything. The tests that need Postgres are skipped, with a message, when
// RPA_CONTROL_TEST_DATABASE_URL is not set, and run in CI's control-db job (Postgres 16 and 17, direct and through
// PgBouncer), where RPA_CONTROL_REQUIRE_DB=1 makes a missing database a failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { inspect } from 'node:util';
import { encodeRunMetadata, secretHash } from '../protocol/messages.mjs';
import { openWebSocket, UpgradeRefusedError } from '../protocol/ws.mjs';
import { ConfigError, loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { issueSecret, lookupClientKey } from '../src/secrets.mjs';
import { adminKeyFingerprint, adminRoutes } from '../src/admin.mjs';
import { ClientKeyError, revokeClientKeyValue, rotateClientKey } from '../src/client-keys.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { createLeader, NotLeaderError } from '../src/leader.mjs';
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
  assert.match(expired.text(), /until RPA Control is started again with RPA_CONTROL_ADMIN_KEY_EXPIRES set to a future time/);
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
  assert.deepEqual(c.adminKey.hashes, [secretHash(ADMIN_KEY)]);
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

// ---- the admin key changed with two replicas: two keys in the file

const NEXT_ADMIN_KEY = issueSecret('adminKey').secret;

test('the admin key file may hold two keys, one per line, while the key is changed; three, or a line that is not a key, are refused without being shown', () => {
  for (const text of [`${ADMIN_KEY}\n${NEXT_ADMIN_KEY}\n`, `${ADMIN_KEY}\r\n\r\n  ${NEXT_ADMIN_KEY}  \r\n`]) {
    const c = adminConfig({ key: text });
    assert.deepEqual(c.adminKey.hashes, [secretHash(ADMIN_KEY), secretHash(NEXT_ADMIN_KEY)]);
    for (const shown of [JSON.stringify(c), inspect(c, { depth: 5 })]) {
      for (const s of [ADMIN_KEY, NEXT_ADMIN_KEY]) assert.ok(!shown.includes(s) && !shown.includes(secretHash(s)), shown);
    }
  }
  const third = issueSecret('adminKey').secret;
  const client = issueSecret('clientKey').secret;
  for (const text of [`${ADMIN_KEY}\n${NEXT_ADMIN_KEY}\n${third}`, `${ADMIN_KEY}\n${client}`, `${ADMIN_KEY} ${NEXT_ADMIN_KEY}`]) {
    assert.throws(
      () => adminConfig({ key: text }),
      (e) => e instanceof ConfigError && /must hold an admin key/.test(e.message) && ![ADMIN_KEY, NEXT_ADMIN_KEY, third, client].some((s) => e.message.includes(s)),
      JSON.stringify(text.length),
    );
  }
});

test('with two keys in the file both are accepted, each use is a key.use event, and any other key is still refused', async () => {
  const mem = memoryLog();
  const listener = createListener('admin', { log: mem.log, proxies: proxyList([]) });
  const written = [];
  // Only the key.use events reach the database here: the machine list comes from the registry stand-in.
  const pool = {
    query: async (text, values) => {
      assert.match(text, /INSERT INTO audit_outbox/);
      written.push(JSON.parse(values[2]));
      return { rows: [{ source_seq: String(written.length - 1) }] };
    },
    connect: () => assert.fail('no transaction is needed'),
  };
  adminRoutes(listener, { pool, config: adminConfig({ key: `${ADMIN_KEY}\n${NEXT_ADMIN_KEY}\n` }), log: mem.log, registry: { list: async () => [] }, workerLeg: {} });
  listener.server.listen(0, '127.0.0.1');
  await once(listener.server, 'listening');
  const base = `http://127.0.0.1:${listener.server.address().port}`;
  try {
    for (const key of [ADMIN_KEY, NEXT_ADMIN_KEY]) assert.equal((await call(base, 'GET', '/v1/admin/machines', { key })).status, 200);
    for (const key of [issueSecret('adminKey').secret, `${NEXT_ADMIN_KEY}x`]) assert.equal((await call(base, 'GET', '/v1/admin/machines', { key })).status, 401);
  } finally {
    await listener.drain(100);
    await listener.closeRemaining(100);
  }
  assert.deepEqual(written.map((e) => [e.event, e.action, e.outcome]), [['key.use', 'machines.list', 'ok'], ['key.use', 'machines.list', 'ok']]);
  // Which line of the file was used: the first 16 hex characters of SHA-256 over the key's hash (lowercase hex), as an
  // operator computes it from the file; never the key or its hash.
  const fingerprint = (key) => createHash('sha256').update(createHash('sha256').update(key, 'utf8').digest('hex'), 'utf8').digest('hex').slice(0, 16);
  assert.deepEqual(written.map((e) => e.fingerprint), [fingerprint(ADMIN_KEY), fingerprint(NEXT_ADMIN_KEY)]);
  assert.notEqual(written[0].fingerprint, written[1].fingerprint, 'the two lines are told apart');
  for (const s of [ADMIN_KEY, NEXT_ADMIN_KEY]) for (const e of written) assert.ok(!secretHash(s).includes(e.fingerprint), 'no part of a key hash');
  for (const shown of [JSON.stringify(written), mem.text()]) for (const s of [ADMIN_KEY, NEXT_ADMIN_KEY]) assert.ok(!shown.includes(s) && !shown.includes(secretHash(s)));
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
    for (const { event } of rows) assert.equal(event.fingerprint, adminKeyFingerprint(secretHash(ADMIN_KEY)), 'the fingerprint of the key line used');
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
    assert.deepEqual(Object.keys(list.json).sort(), ['endedNotShown', 'tokens']);
    assert.equal(list.json.endedNotShown, 0);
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
      assert.deepEqual([r.status, r.json.error, r.json.message], [404, 'not_found', 'There is no enrollment token with this id (control token list shows the ids).'], id);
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
    const again = await call(admin, 'POST', '/v1/admin/machines/pc-01/revoke', { key: ADMIN_KEY });
    assert.deepEqual([again.status, again.json.error, again.json.message], [409, 'invalid_state', 'The machine is revoked already: there is nothing to revoke.']);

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
    const twice = await call(admin, 'POST', '/v1/admin/machines/pc-02/approve', { key: ADMIN_KEY });
    assert.deepEqual([twice.status, twice.json.error, twice.json.message], [409, 'invalid_state', 'The machine is active: only a machine pending approval can be approved.']);
    const releasedAgain = await call(admin, 'POST', '/v1/admin/machines/PC-01/release', { key: ADMIN_KEY });
    assert.deepEqual([releasedAgain.status, releasedAgain.json.message], [409, 'The machine is released already: there is nothing to release.']);
    const approveReleased = await call(admin, 'POST', '/v1/admin/machines/PC-01/approve', { key: ADMIN_KEY });
    assert.equal(approveReleased.json.message, 'The machine is released: only a machine pending approval can be approved.');
    const none = await call(admin, 'POST', '/v1/admin/machines/pc-09/revoke', { key: ADMIN_KEY });
    assert.deepEqual([none.status, none.json.error, none.json.message], [404, 'not_found', 'There is no machine of this name (control machines lists them).']);
    const keyNone = await call(admin, 'POST', '/v1/admin/client-keys/not-an-id/revoke', { key: ADMIN_KEY });
    assert.deepEqual([keyNone.status, keyNone.json.message], [404, 'There is no such client key, or no such value of it (a value revoked before is gone).']);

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
    assert.equal(r.json.approveNewMachines, false, 'approval off by default');
  });
  await withDatabaseControl(async ({ admin }) => {
    const r = await call(admin, 'GET', '/v1/admin/machines', { key: ADMIN_KEY });
    assert.deepEqual(r.json, { machines: [], approveNewMachines: true });
  }, { RPA_CONTROL_APPROVE_NEW_MACHINES: '1' });
});

test('the token list shows every token that can still be used, then the newest ended ones up to 200, and how many ended ones it leaves out', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    // n tokens of a pool, made ageMinutes (and 1 to n more) ago, valid for hours from then.
    const add = (n, { pool: name, uses, hours, ageMinutes }) => pool.query(
      `INSERT INTO tokens (hash, pool, uses_left, created_at, expires_at, created_by)
       SELECT encode(sha256(convert_to($1::text || g::text, 'UTF8')), 'hex'), $1::text, $2::int, c, c + make_interval(hours => $3::int), 'test'
         FROM (SELECT g, now() - make_interval(mins => $4::int + g) AS c FROM generate_series(1, $5::int) g) s`,
      [name, uses, hours, ageMinutes, n],
    );
    // Oldest first: 5 tokens that can be used, older than every ended one; then 250 used up and 10 expired.
    await add(5, { pool: 'erp', uses: 1, hours: 168, ageMinutes: 5000 });
    await add(250, { pool: 'used', uses: 0, hours: 24, ageMinutes: 1000 });
    await add(10, { pool: 'gone', uses: 3, hours: 1, ageMinutes: 120 });
    const list = (await call(admin, 'GET', '/v1/admin/tokens', { key: ADMIN_KEY })).json;
    assert.equal(list.tokens.length, 200);
    assert.deepEqual(list.tokens.slice(0, 5).map((t) => [t.pool, t.ended]), Array(5).fill(['erp', false]), 'the old tokens that can be used come first');
    assert.ok(list.tokens.slice(5).every((t) => t.ended), 'then ended ones');
    assert.deepEqual(list.tokens.slice(5, 15).map((t) => t.pool), Array(10).fill('gone'), 'the newest ended first');
    const times = list.tokens.slice(5).map((t) => Date.parse(t.createdAt));
    assert.deepEqual(times, [...times].sort((a, b) => b - a));
    assert.equal(list.endedNotShown, 265 - 200);
    // More tokens that can be used than the list's 200: every one of them is shown, and no ended one.
    await add(230, { pool: 'wave', uses: 2, hours: 24, ageMinutes: 0 });
    const big = (await call(admin, 'GET', '/v1/admin/tokens', { key: ADMIN_KEY })).json;
    assert.equal(big.tokens.length, 235);
    assert.ok(big.tokens.every((t) => !t.ended));
    assert.equal(big.endedNotShown, 260);
  });
});

test('a client key is handed out once, bound to the public host name; only the bare key is stored and looked up', { skip: dbSkip }, async () => {
  for (const [hosts, bound] of [['rpa.example.com', 'rpa.example.com'], ['rpa.example.com:8443,other.example.com', 'rpa.example.com:8443']]) {
    await withDatabaseControl(async ({ admin, pool, mem }) => {
      const made = await call(admin, 'POST', '/v1/admin/client-keys', { key: ADMIN_KEY, body: { name: 'n8n-prod', pools: ['Finance'] } });
      assert.equal(made.status, 201);
      const m = /^(rpa_ck_[A-Za-z0-9_-]{43})@(.+)$/.exec(made.json.clientKey);
      assert.ok(m, 'rpa_ck_…@host');
      assert.equal(m[2], bound);
      assert.deepEqual(await lookupClientKey(pool, m[1]), { id: made.json.id, name: 'n8n-prod', pools: ['Finance'], queues: [], audit: false, readOnly: false, valueId: made.json.valueId, expiresAt: null });
      assert.equal((await pool.query('SELECT hash FROM client_keys')).rows[0].hash, secretHash(m[1]), 'stored as its hash');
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

test('key create and key rotate with an expiry the database refuses as not after creation answer 400 with the words for a time in the past, and change nothing', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const mem = memoryLog();
    const listener = createListener('admin', { log: mem.log, proxies: proxyList([]) });
    // The service's clock a minute behind the database's: an expiry 5 s ahead of the service passes its own check, and
    // is before the time the database records as the value's creation.
    const behind = () => Date.now() - 60_000;
    adminRoutes(listener, { pool, config: adminConfig({ key: ADMIN_KEY }), log: mem.log, registry: { list: async () => [] }, workerLeg: {}, now: behind });
    listener.server.listen(0, '127.0.0.1');
    await once(listener.server, 'listening');
    const base = `http://127.0.0.1:${listener.server.address().port}`;
    const words = 'expiresAt must be a time in the future, such as 2027-01-31T00:00:00.000Z.';
    const refusal = (r) => [r.status, r.json.error, r.json.message];
    try {
      const past = await call(base, 'POST', '/v1/admin/client-keys', { key: ADMIN_KEY, body: { name: 'n8n-prod', pools: ['Finance'], expiresAt: '2020-01-01T00:00:00.000Z' } });
      assert.deepEqual(refusal(past), [400, 'invalid_message', words], 'a time in the past, refused by the service');
      const made = await call(base, 'POST', '/v1/admin/client-keys', { key: ADMIN_KEY, body: { name: 'n8n-prod', pools: ['Finance'], expiresAt: new Date(behind() + 5000).toISOString() } });
      assert.deepEqual(refusal(made), [400, 'invalid_message', words], 'refused by the database, with the same answer');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM client_keys')).rows[0].n, 0, 'no key was made');
      const k = await call(base, 'POST', '/v1/admin/client-keys', { key: ADMIN_KEY, body: { name: 'n8n-prod', pools: ['Finance'] } });
      assert.equal(k.status, 201);
      const rotated = await call(base, 'POST', `/v1/admin/client-keys/${k.json.id}/rotate`, { key: ADMIN_KEY, body: { expiresAt: new Date(behind() + 5000).toISOString() } });
      assert.deepEqual(refusal(rotated), [400, 'invalid_message', words], 'a rotation refused by the database, with the same answer');
      const { rows } = await pool.query('SELECT next_value_id FROM client_keys WHERE id = $1', [k.json.id]);
      assert.equal(rows[0].next_value_id, null, 'no second value was made');
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_outbox WHERE event->>'event' IN ('client-key.create', 'client-key.rotate')")).rows[0].n, 1, 'only the key that was made has an event');
    } finally {
      await listener.drain(100);
      await listener.closeRemaining(100);
    }
  });
});

/**
 * A worker's connect to the service listener with a client key, waiting for a machine in the pool (or as query says):
 * the open socket or the refusal.
 */
async function workerConnect(service, key, query = 'pool=Finance&waitMs=60000') {
  try {
    const { conn } = await openWebSocket(`${service}/v1/connect?${query}`, {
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

test('the pool list: each pool with a machine pending or active or a run waiting, its active machines, those online and free here, the runs waiting and the longest wait', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ control, admin, service, pool, mem }) => {
    await addMachine(pool, 'PC-01');
    await addMachine(pool, 'PC-02', 'pending');
    const insert = (name, poolName, status) => pool.query('INSERT INTO machines (name, pool, public_key, status) VALUES ($1, $2, $3, $4) RETURNING id::text AS id', [name, poolName, `key-of-${name}`, status]).then((r) => r.rows[0].id);
    const hr = await insert('HR-01', 'HR', 'active');
    // A pool whose only machine was revoked, with nothing waiting: not listed.
    await insert('OLD-01', 'Gone', 'revoked');
    const row = (p) => [p.pool, p.active, p.online, p.free, p.runsWaiting, p.runsWaitingForMachine, p.longestWaitMs];
    const before = await call(admin, 'GET', '/v1/admin/pools', { key: ADMIN_KEY });
    assert.equal(before.status, 200);
    assert.equal(before.headers.get('cache-control'), 'no-store');
    assert.deepEqual(before.json.pools.map(row), [['Finance', 1, 0, 0, 0, 0, null], ['HR', 1, 0, 0, 0, 0, null]]);

    // HR-01 connected and free; in Finance, where no machine is online, one run waits for the pool and one for PC-01.
    await attachLeg(control, pool, hr, []);
    control.registry.heartbeat(hr, { version: '0.4.0', busy: false });
    const key = await addClientKey(pool, 'n8n');
    const byPool = await workerConnect(service, key.secret);
    const byMachine = await workerConnect(service, key.secret, 'machine=PC-01&waitMs=60000');
    assert.ok(byPool.conn && byMachine.conn, 'both wait');
    const r = await call(admin, 'GET', '/v1/admin/pools', { key: ADMIN_KEY });
    assert.equal(r.status, 200);
    const [finance, hrRow] = r.json.pools;
    assert.deepEqual(Object.keys(finance), ['pool', 'active', 'online', 'free', 'runsWaiting', 'runsWaitingForMachine', 'longestWaitMs']);
    assert.deepEqual(row({ ...finance, longestWaitMs: 'n' }), ['Finance', 1, 0, 0, 2, 1, 'n']);
    assert.ok(Number.isSafeInteger(finance.longestWaitMs) && finance.longestWaitMs >= 0 && finance.longestWaitMs < 60_000, `${finance.longestWaitMs}`);
    assert.deepEqual(row(hrRow), ['HR', 1, 1, 1, 0, 0, null]);
    assert.equal(r.json.pools.length, 2);

    // Every read is a key.use event, and a pool name is in no log line.
    const { rows } = await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'key.use' ORDER BY seq");
    assert.deepEqual(rows.map((x) => x.event.action), ['pools.list', 'pools.list']);
    for (const name of ['Finance', 'Gone']) assert.ok(!mem.text().includes(name), `${name} is in no log line`);
    // Without the admin key: 401 and no numbers.
    const refused = await call(admin, 'GET', '/v1/admin/pools', { key: issueSecret('clientKey').secret });
    assert.deepEqual([refused.status, refused.json.error, refused.json.pools], [401, 'unauthorized', undefined]);
    byPool.conn.destroy();
    byMachine.conn.destroy();
  });
});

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

// ---- key rotation: two values of a client key

/** A client key made through the admin API: its id, its first value's id and the bare key. */
async function madeKey(admin, body = { name: 'n8n-prod', pools: ['Finance'] }) {
  const r = await call(admin, 'POST', '/v1/admin/client-keys', { key: ADMIN_KEY, body });
  assert.equal(r.status, 201);
  return { id: r.json.id, valueId: r.json.valueId, secret: r.json.clientKey.split('@')[0] };
}
const rotate = (admin, id, body = {}) => call(admin, 'POST', `/v1/admin/client-keys/${id}/rotate`, { key: ADMIN_KEY, body });
const revokeValue = (admin, id, valueId) => call(admin, 'POST', `/v1/admin/client-keys/${id}/values/${valueId}/revoke`, { key: ADMIN_KEY });
const listKeys = async (admin) => (await call(admin, 'GET', '/v1/admin/client-keys', { key: ADMIN_KEY })).json.clientKeys;
const eventsOf = async (pool, kind) => (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = $1 ORDER BY seq", [kind])).rows.map((r) => r.event);
const bare = (bound) => bound.split('@')[0];

test('key rotation: the new value is shown once and stored hashed; old and new both work until the old is revoked, then the new one alone', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool, mem }) => {
    const k = await madeKey(admin);
    const r = await rotate(admin, k.id, { expiresAt: '2999-06-30T00:00:00.000Z' });
    assert.equal(r.status, 201);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(r.json.clientKey, /^rpa_ck_[A-Za-z0-9_-]{43}@rpa\.example\.com$/);
    const next = bare(r.json.clientKey);
    assert.notEqual(next, k.secret);
    assert.deepEqual(Object.keys(r.json).sort(), ['clientKey', 'id', 'name', 'oldValue', 'pools', 'queues', 'value']);
    assert.equal(r.json.oldValue.id, k.valueId);
    assert.notEqual(r.json.value.id, k.valueId);
    assert.equal(r.json.value.expiresAt, '2999-06-30T00:00:00.000Z');

    // Both values work, each known by its id; the row holds their hashes only.
    assert.deepEqual(await lookupClientKey(pool, k.secret), { id: k.id, name: 'n8n-prod', pools: ['Finance'], queues: [], audit: false, readOnly: false, valueId: k.valueId, expiresAt: null });
    assert.deepEqual(await lookupClientKey(pool, next), { id: k.id, name: 'n8n-prod', pools: ['Finance'], queues: [], audit: false, readOnly: false, valueId: r.json.value.id, expiresAt: '2999-06-30T00:00:00.000Z' });
    const row = (await pool.query('SELECT hash, next_hash, to_jsonb(client_keys)::text AS everything FROM client_keys')).rows[0];
    assert.deepEqual([row.hash, row.next_hash], [secretHash(k.secret), secretHash(next)]);
    assert.ok(!row.everything.includes(next) && !row.everything.includes(k.secret), 'no value in the row');
    const listed = await listKeys(admin);
    assert.deepEqual(listed[0].values.map((v) => [v.id, v.expiresAt, v.expired, v.connections]), [[k.valueId, null, false, 0], [r.json.value.id, '2999-06-30T00:00:00.000Z', false, 0]]);
    for (const s of [k.secret, next]) assert.ok(!JSON.stringify(listed).includes(s) && !JSON.stringify(listed).includes(secretHash(s)));

    // The old value revoked: refused like an unknown key, its hash gone from the row; the new one takes its place.
    const ended = await revokeValue(admin, k.id, k.valueId);
    assert.equal(ended.status, 200);
    assert.deepEqual(Object.keys(ended.json).sort(), ['id', 'name', 'value']);
    assert.equal(ended.json.value.id, k.valueId);
    assert.match(ended.json.value.revokedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(await lookupClientKey(pool, k.secret), undefined);
    assert.equal((await lookupClientKey(pool, next)).valueId, r.json.value.id);
    assert.deepEqual((await pool.query('SELECT hash, next_hash FROM client_keys')).rows[0], { hash: secretHash(next), next_hash: null });
    const after = (await listKeys(admin))[0];
    assert.deepEqual(after.values.map((v) => v.id), [r.json.value.id]);
    assert.equal(after.expiresAt, '2999-06-30T00:00:00.000Z', "the key's expiry is its first value's");

    // A second revoke of that value finds nothing; the only value cannot be revoked on its own; the slot is free again.
    const again = await revokeValue(admin, k.id, k.valueId);
    assert.deepEqual([again.status, again.json.error], [404, 'not_found']);
    const last = await revokeValue(admin, k.id, r.json.value.id);
    assert.deepEqual([last.status, last.json.error], [409, 'last_value']);
    assert.ok(await lookupClientKey(pool, next), 'a refused request changes nothing');
    const third = await rotate(admin, k.id);
    assert.equal(third.status, 201, 'a later rotation');
    assert.equal(third.json.value.expiresAt, '2999-06-30T00:00:00.000Z', "without expiresAt it keeps the key's expiry");

    // Every change is an event and every use a key.use event; no event or log line holds a value or its hash.
    const rotations = await eventsOf(pool, 'client-key.rotate');
    assert.equal(rotations.length, 2);
    assert.deepEqual([rotations[0].actor, rotations[0].clientKey, rotations[0].value, rotations[0].oldValue], [
      'admin-key', { id: k.id, name: 'n8n-prod' }, { id: r.json.value.id, expiresAt: '2999-06-30T00:00:00.000Z' }, { id: k.valueId },
    ]);
    assert.deepEqual((await eventsOf(pool, 'client-key.revoke-value')).map((e) => [e.clientKey.id, e.value]), [[k.id, { id: k.valueId }]]);
    assert.deepEqual((await eventsOf(pool, 'client-key.create')).map((e) => e.value), [{ id: k.valueId }]);
    assert.deepEqual((await eventsOf(pool, 'key.use')).map((e) => e.action).filter((a) => a.startsWith('client-keys.')), [
      'client-keys.create', 'client-keys.rotate', 'client-keys.list', 'client-keys.revoke-value', 'client-keys.list',
      'client-keys.revoke-value', 'client-keys.revoke-value', 'client-keys.rotate',
    ]);
    const everything = JSON.stringify((await pool.query('SELECT event FROM audit_outbox')).rows) + mem.text();
    for (const s of [k.secret, next, bare(third.json.clientKey)]) assert.ok(!everything.includes(s) && !everything.includes(secretHash(s)));
  });
});

test('two rotations at once, through the API or the function the console calls: one value is made and the rest refused; never three values, none lost', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    const k = await madeKey(admin);
    const both = await Promise.all([rotate(admin, k.id), rotate(admin, k.id)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
    const made = both.find((r) => r.status === 201);
    assert.equal(both.find((r) => r.status === 409).json.error, 'two_values');
    assert.equal(both.find((r) => r.status === 409).json.clientKey, undefined, 'the refused one shows no value');
    assert.ok(await lookupClientKey(pool, k.secret), 'the old value still works');
    assert.equal((await lookupClientKey(pool, bare(made.json.clientKey))).valueId, made.json.value.id, 'the value shown works');
    assert.equal((await rotate(admin, k.id)).status, 409, 'a third is refused while there are two');

    const k2 = await madeKey(admin, { name: 'n8n-two', pools: ['Finance'] });
    const many = await Promise.allSettled(Array.from({ length: 5 }, () => rotateClientKey(pool, k2.id, { actor: 'admin-key' })));
    const won = many.filter((s) => s.status === 'fulfilled');
    assert.equal(won.length, 1);
    for (const s of many.filter((x) => x.status === 'rejected')) assert.ok(s.reason instanceof ClientKeyError && s.reason.code === 'two_values', String(s.reason));
    assert.equal((await pool.query('SELECT next_hash FROM client_keys WHERE id = $1', [k2.id])).rows[0].next_hash, secretHash(won[0].value.secret));
    assert.equal((await eventsOf(pool, 'client-key.rotate')).length, 2, 'a refused rotation leaves no event');

    // Two revokes of the old value at once: one ends it, the other finds nothing; the new value stays.
    const ends = await Promise.all([revokeValue(admin, k.id, k.valueId), revokeValue(admin, k.id, k.valueId)]);
    assert.deepEqual(ends.map((r) => r.status).sort(), [200, 404]);
    assert.ok(await lookupClientKey(pool, bare(made.json.clientKey)));
    assert.equal(await lookupClientKey(pool, k.secret), undefined);
  });
});

test("revoking a value ends the connections it opened with 4401 unauthorized, and no others; the list counts each value's open connections", { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, service, pool }) => {
    await addMachine(pool, 'PC-01');
    const k = await madeKey(admin);
    const r = await rotate(admin, k.id);
    const next = bare(r.json.clientKey);
    const onOld = await workerConnect(service, k.secret);
    const onNew = await workerConnect(service, next);
    assert.ok(onOld.conn && onNew.conn, 'both values connect');
    assert.deepEqual((await listKeys(admin))[0].values.map((v) => v.connections), [1, 1]);
    assert.equal((await revokeValue(admin, k.id, k.valueId)).status, 200);
    const closed = await onOld.closed;
    assert.deepEqual([closed.code, closed.reason], [4401, 'unauthorized']);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(onNew.conn.closed, false, "the new value's connection stays");
    const refused = await workerConnect(service, k.secret);
    assert.deepEqual([refused.status, refused.error], [401, 'unauthorized']);
    assert.deepEqual((await listKeys(admin))[0].values.map((v) => [v.id, v.connections]), [[r.json.value.id, 1]]);
    onNew.conn.destroy();
  });
});

test('a value past its expiry is refused exactly like an unknown one, and the connections it opened end; the other value goes on', { skip: dbSkip, timeout: 30_000 }, async () => {
  await withDatabaseControl(async ({ admin, service, pool }) => {
    await addMachine(pool, 'PC-01');
    const soon = new Date(Date.now() + 3000).toISOString();
    const k = await madeKey(admin, { name: 'n8n-prod', pools: ['Finance'], expiresAt: soon });
    // An expiry of its own: without one the new value would end with the key.
    const r = await rotate(admin, k.id, { expiresAt: '2999-06-30T00:00:00.000Z' });
    const next = bare(r.json.clientKey);
    const onOld = await workerConnect(service, k.secret);
    const onNew = await workerConnect(service, next);
    assert.ok(onOld.conn && onNew.conn);
    const closed = await Promise.race([onOld.closed, new Promise((resolve) => setTimeout(() => resolve({ code: 'still open' }), 10_000))]);
    assert.deepEqual([closed.code, closed.reason], [4401, 'unauthorized']);
    assert.ok(Date.now() >= Date.parse(soon), 'not before its expiry');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(onNew.conn.closed, false, "the other value's connection stays");
    const expired = await workerConnect(service, k.secret);
    const unknown = await workerConnect(service, issueSecret('clientKey').secret);
    assert.deepEqual([expired.status, expired.error], [401, 'unauthorized']);
    assert.deepEqual([expired.status, expired.error], [unknown.status, unknown.error], 'the same answer as an unknown key');
    assert.equal(await lookupClientKey(pool, k.secret), undefined);
    assert.ok(await lookupClientKey(pool, next));
    assert.deepEqual((await listKeys(admin))[0].values.map((v) => [v.id, v.expired]), [[k.valueId, true], [r.json.value.id, false]]);
    onNew.conn.destroy();
  });
});

test("key rotate without expiresAt keeps the key's expiry, with it the time given; a key with no expiry stays without; scopes stay as they are", { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    const ENDS = '2999-03-01T00:00:00.000Z';
    const LATER = '2999-09-01T00:00:00.000Z';
    const k = await madeKey(admin, { name: 'n8n-prod', pools: ['Finance'], expiresAt: ENDS });
    const r = await rotate(admin, k.id);
    assert.equal(r.status, 201);
    assert.equal(r.json.value.expiresAt, ENDS, "the answer says the new value's expiry: the key's");
    const next = bare(r.json.clientKey);
    assert.equal((await lookupClientKey(pool, next)).expiresAt, ENDS);
    assert.ok(await lookupClientKey(pool, k.secret), 'both values work until the old one is revoked');
    // The steps of a rotation: once the old value is revoked, the key still ends on its date.
    assert.equal((await revokeValue(admin, k.id, k.valueId)).status, 200);
    const after = (await listKeys(admin)).find((x) => x.id === k.id);
    assert.equal(after.expiresAt, ENDS);
    assert.deepEqual(after.values.map((v) => [v.id, v.expiresAt]), [[r.json.value.id, ENDS]]);
    // With expiresAt the admin gives the new value its time, later or earlier.
    const given = await rotate(admin, k.id, { expiresAt: LATER });
    assert.equal(given.json.value.expiresAt, LATER);
    assert.equal((await lookupClientKey(pool, bare(given.json.clientKey))).expiresAt, LATER);

    const open = await madeKey(admin, { name: 'no-end', pools: ['Finance'] });
    const openRotated = await rotate(admin, open.id);
    assert.equal(openRotated.json.value.expiresAt, null, 'a key with no expiry stays without');
    assert.equal((await lookupClientKey(pool, bare(openRotated.json.clientKey))).expiresAt, null);

    // A read-only key and an audit key: the new value reaches exactly what the key reached, and keeps its expiry.
    for (const body of [{ name: 'scaler', pools: ['Finance'], readOnly: true, expiresAt: ENDS }, { name: 'n8n-audit', audit: true, expiresAt: ENDS }]) {
      const made = await madeKey(admin, body);
      const before = (await listKeys(admin)).find((x) => x.id === made.id);
      const rotated = await rotate(admin, made.id);
      assert.equal(rotated.json.value.expiresAt, ENDS, body.name);
      const now = (await listKeys(admin)).find((x) => x.id === made.id);
      assert.deepEqual([now.pools, now.queues, now.audit, now.readOnly, now.expiresAt], [before.pools, before.queues, before.audit, before.readOnly, before.expiresAt], body.name);
      const reach = (found) => ({ ...found, valueId: undefined, expiresAt: undefined });
      assert.deepEqual(reach(await lookupClientKey(pool, bare(rotated.json.clientKey))), reach(await lookupClientKey(pool, made.secret)), body.name);
    }

    // The audit event carries the new value's expiry, as the answer does.
    const events = await eventsOf(pool, 'client-key.rotate');
    assert.deepEqual(events.map((e) => e.value.expiresAt), [ENDS, LATER, null, ENDS, ENDS]);
  });
});

test('a rotated value stops working at the expiry it kept; a key whose value has expired is rotated only with an expiry given', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    // The lookup uses the database's clock: every time of the row is moved back by the same interval rather than waiting,
    // so the row stays as valid as it was (each expiry after its creation).
    const later = (id, interval) => pool.query(
      `UPDATE client_keys SET created_at = created_at - $2::interval, value_created_at = value_created_at - $2::interval,
              expires_at = expires_at - $2::interval, next_created_at = next_created_at - $2::interval,
              next_expires_at = next_expires_at - $2::interval
        WHERE id = $1`, [id, interval],
    );
    const ends = new Date(Date.now() + 3_600_000).toISOString();
    const k = await madeKey(admin, { name: 'n8n-prod', pools: ['Finance'], expiresAt: ends });
    const r = await rotate(admin, k.id);
    assert.equal(r.json.value.expiresAt, ends);
    const next = bare(r.json.clientKey);
    await later(k.id, '59 minutes');
    assert.ok(await lookupClientKey(pool, next), 'a minute before the expiry it works');
    await later(k.id, '2 minutes');
    assert.equal(await lookupClientKey(pool, next), undefined, 'past the expiry the new value is refused');
    assert.equal(await lookupClientKey(pool, k.secret), undefined, 'and so is the old one');
    assert.deepEqual((await listKeys(admin))[0].values.map((v) => v.expired), [true, true]);

    // A key whose only value has expired: without an expiry the rotation is refused and changes nothing.
    const old = await madeKey(admin, { name: 'old', pools: ['Finance'], expiresAt: ends });
    await later(old.id, '2 hours');
    const refused = await rotate(admin, old.id);
    assert.deepEqual([refused.status, refused.json.error], [409, 'key_expired']);
    assert.equal(refused.json.clientKey, undefined, 'no value is shown');
    assert.equal((await pool.query('SELECT next_hash FROM client_keys WHERE id = $1', [old.id])).rows[0].next_hash, null, 'nothing changed');
    assert.equal(await lookupClientKey(pool, old.secret), undefined);
    // With an expiry given, the admin gives the key a new end in the same command.
    const renewed = await rotate(admin, old.id, { expiresAt: '2999-03-01T00:00:00.000Z' });
    assert.equal(renewed.status, 201);
    assert.equal(renewed.json.value.expiresAt, '2999-03-01T00:00:00.000Z');
    assert.ok(await lookupClientKey(pool, bare(renewed.json.clientKey)));
    assert.deepEqual((await eventsOf(pool, 'client-key.rotate')).map((e) => e.value.expiresAt), [ends, '2999-03-01T00:00:00.000Z'], 'the refusal left no event');
  });
});

test('rotate and the end of a value need the admin key and a known key; a revoked key cannot be rotated; a past expiry is refused; a refusal changes nothing', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    const k = await madeKey(admin);
    for (const key of [undefined, issueSecret('adminKey').secret, k.secret]) {
      assert.equal((await call(admin, 'POST', `/v1/admin/client-keys/${k.id}/rotate`, { key, body: {} })).status, 401);
      assert.equal((await call(admin, 'POST', `/v1/admin/client-keys/${k.id}/values/${k.valueId}/revoke`, { key })).status, 401);
    }
    const past = await rotate(admin, k.id, { expiresAt: '2020-01-01T00:00:00.000Z' });
    assert.deepEqual([past.status, past.json.error], [400, 'invalid_message']);
    const unknownId = '22222222-2222-4222-8222-222222222222';
    for (const path of [`${unknownId}/rotate`, 'not-an-id/rotate', `${k.id}/values/${unknownId}/revoke`, `${k.id}/values/not-an-id/revoke`, `${unknownId}/values/${k.valueId}/revoke`, `${k.id}/values/${k.valueId}/other`]) {
      const r = await call(admin, 'POST', `/v1/admin/client-keys/${path}`, { key: ADMIN_KEY, body: {} });
      assert.deepEqual([r.status, r.json.error], [404, 'not_found'], path);
    }
    assert.equal((await pool.query('SELECT next_hash FROM client_keys')).rows[0].next_hash, null, 'nothing changed');
    assert.equal((await call(admin, 'POST', `/v1/admin/client-keys/${k.id}/revoke`, { key: ADMIN_KEY })).status, 200);
    const late = await rotate(admin, k.id);
    assert.deepEqual([late.status, late.json.error], [409, 'key_revoked']);
    assert.equal((await eventsOf(pool, 'client-key.rotate')).length, 0);
  });
});

test('a rotation and the end of a value are leader writes: a replica that lost the lead changes nothing and records nothing', { skip: dbSkip }, async () => {
  await withDatabaseControl(async ({ admin, pool }) => {
    const k = await madeKey(admin);
    const r = await rotate(admin, k.id);
    const a = createLeader({ pool, log: memoryLog().log, holder: 'replica-a' });
    try {
      await a.tick();
      assert.equal(a.isLeader(), true);
      // The other replica takes the lease over; a has not noticed yet.
      await pool.query("UPDATE leader SET epoch = epoch + 1, holder = 'replica-b', renewed_at = now() WHERE id");
      await assert.rejects(revokeClientKeyValue(a.fenced, k.id, k.valueId, { actor: 'admin-key' }), NotLeaderError);
      await assert.rejects(rotateClientKey(a.fenced, k.id, { actor: 'admin-key' }), NotLeaderError);
    } finally {
      a.close();
    }
    const row = (await pool.query('SELECT value_id, next_value_id FROM client_keys')).rows[0];
    assert.deepEqual(row, { value_id: k.valueId, next_value_id: r.json.value.id });
    assert.equal((await eventsOf(pool, 'client-key.revoke-value')).length, 0);
    assert.equal((await eventsOf(pool, 'client-key.rotate')).length, 1);
  });
});
