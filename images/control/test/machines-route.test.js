// GET /v1/machines and GET /v1/pools on the service listener: the machines and the capacity of the pools a client key
// may use, answered to the client key and to nothing else. First with a stand-in registry, capacity and key lookup and
// no database; then read-only keys on a database: made by the admin API, reading these two lists of their pools, and
// refused everywhere else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import { CONTROL_PATHS } from '../protocol/limits.mjs';
import { encodeRunMetadata, newSecret } from '../protocol/messages.mjs';
import { openWebSocket, UpgradeRefusedError } from '../protocol/ws.mjs';
import { ClientKeyRequestError, createClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { machinesRoute, poolsRoute } from '../src/machines-route.mjs';
import { createRegistry } from '../src/registry.mjs';
import { issueSecret, lookupClientKey } from '../src/secrets.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { fakePool, get, getMetrics, LOOPBACK, memoryLog, METRICS_TOKEN_PATH, raw, TEST_METRICS_TOKEN, TEST_PASSWORD, testConfig } from './service-helpers.js';

const POLICY_HASH = 'c'.repeat(64);
const row = (name, pool, extra = {}) => ({
  machineId: `id-${name}`, name, pool, status: 'active', version: '0.3.0', online: true, busy: false, lastSeen: '2026-12-02T09:30:00.000Z', ...extra,
});
const MACHINES = [
  row('win-01', 'Finance', { busy: true, policyHash: POLICY_HASH }),
  row('win-02', 'finance', { online: false, lastSeen: null, status: 'revoked' }),
  row('win-03', 'hr', { status: 'pending', online: false }),
  row('win-04', 'ops'),
];

async function withRoute(fn, { keys = {}, machines = MACHINES, lookupFails = false } = {}) {
  const { log } = memoryLog();
  const service = createListener('service', { log, proxies: proxyList([]) });
  let lookups = 0;
  service.route('GET', CONTROL_PATHS.machines, machinesRoute({
    registry: { list: async () => machines },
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
    await fn({ base, lookups: () => lookups });
  } finally {
    await new Promise((resolve) => { service.server.close(resolve); service.server.closeAllConnections?.(); });
  }
}

const ask = async (base, headers = {}) => {
  const res = await fetch(`${base}${CONTROL_PATHS.machines}`, { headers, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: JSON.parse(text) };
};

test('the protocol names the path', () => {
  assert.equal(CONTROL_PATHS.machines, '/v1/machines');
});

test('a client key sees the machines of its pools only, names compared without ASCII case', async () => {
  const key = newSecret('clientKey');
  await withRoute(async ({ base }) => {
    const r = await ask(base, { Authorization: `Bearer ${key}` });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(r.json.machines.map((m) => m.name), ['win-01', 'win-02']);
    assert.deepEqual(r.json.machines[0], {
      name: 'win-01', pool: 'Finance', status: 'active', version: '0.3.0', online: true, busy: true, lastSeen: '2026-12-02T09:30:00.000Z', policyHash: POLICY_HASH,
    });
    // Offline, revoked, never seen: shown as they are, with no policy hash where the service has none.
    assert.deepEqual(r.json.machines[1], { name: 'win-02', pool: 'finance', status: 'revoked', version: '0.3.0', online: false, busy: false, lastSeen: null });
  }, { keys: { [key]: { id: 'k1', pools: ['FINANCE'], queues: ['q'] } } });
});

test('a key with other pools, or queues only, sees nothing of them; an answer holds no id and nothing else', async () => {
  const hr = newSecret('clientKey');
  const queuesOnly = newSecret('clientKey');
  await withRoute(async ({ base }) => {
    const a = await ask(base, { Authorization: `Bearer ${hr}` });
    assert.deepEqual(a.json.machines.map((m) => m.name), ['win-03']);
    assert.deepEqual(Object.keys(a.json), ['machines']);
    assert.ok(a.json.machines.every((m) => !('machineId' in m) && !('id' in m)));
    assert.doesNotMatch(a.text, /id-win|publicKey|address|rpa_ck_/);
    assert.deepEqual((await ask(base, { Authorization: `Bearer ${queuesOnly}` })).json, { machines: [] });
  }, { keys: { [hr]: { id: 'k2', pools: ['hr'], queues: [] }, [queuesOnly]: { id: 'k3', pools: [], queues: ['q'] } } });
});

test('a read-only key sees the machines of the pools it reads, never of the pools a key reaches', async () => {
  const key = newSecret('clientKey');
  await withRoute(async ({ base }) => {
    const r = await ask(base, { Authorization: `Bearer ${key}` });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.machines.map((m) => m.name), ['win-03']);
  }, { keys: { [key]: { id: 'k4', pools: ['finance'], queues: [], audit: false, readOnly: true, readPools: ['HR'] } } });
});

test('a missing, malformed, unknown, admin or token key is 401 unauthorized and learns nothing', async () => {
  const known = newSecret('clientKey');
  await withRoute(async ({ base, lookups }) => {
    for (const headers of [{}, { Authorization: 'Bearer nope' }, { Authorization: `Bearer ${newSecret('adminKey')}` }, { Authorization: `Bearer ${newSecret('enrollmentToken')}` }, { Authorization: `bearer ${known}` }, { Authorization: `Bearer ${newSecret('clientKey')}` }]) {
      const r = await ask(base, headers);
      assert.equal(r.status, 401);
      assert.equal(r.json.error, 'unauthorized');
      assert.equal(r.headers.get('www-authenticate'), 'Bearer');
      assert.doesNotMatch(r.text, /win-0/);
    }
    // Only a well-formed client key reached the lookup (the unknown one).
    assert.equal(lookups(), 1);
  }, { keys: { [known]: { id: 'k1', pools: ['finance'], queues: [] } } });
});

test('two Authorization headers are 401, the valid key first or second (moved here from the queue routes\' test, which runs in RPA Queue)', async () => {
  const key = newSecret('clientKey');
  const other = newSecret('clientKey');
  await withRoute(async ({ base }) => {
    const port = new URL(base).port;
    for (const keys of [[key, other], [other, key], [key, key]]) {
      // Over a real HTTP/1.1 connection, the headers exactly as written (fetch would join two Authorization headers).
      const r = await raw(base, `GET ${CONTROL_PATHS.machines} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${keys.map((k) => `Authorization: Bearer ${k}\r\n`).join('')}Connection: close\r\n\r\n`);
      assert.match(r.data, /^HTTP\/1\.1 401 /, r.data);
      assert.match(r.data, /"error":"unauthorized"/);
    }
    assert.match((await raw(base, `GET ${CONTROL_PATHS.machines} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\nConnection: close\r\n\r\n`)).data, /^HTTP\/1\.1 200 /);
  }, { keys: { [key]: { id: 'k1', pools: ['finance'], queues: [] }, [other]: { id: 'k2', pools: ['hr'], queues: [] } } });
});

test('a database failure is internal_error, never a list', async () => {
  const key = newSecret('clientKey');
  await withRoute(async ({ base }) => {
    const r = await ask(base, { Authorization: `Bearer ${key}` });
    assert.equal(r.status, 500);
    assert.equal(r.json.error, 'internal_error');
    assert.doesNotMatch(r.text, /database down|win-0/);
  }, { keys: {}, lookupFails: true });
});

test('the registry list carries the policy hash a heartbeat declared', async () => {
  const { log } = memoryLog();
  const store = { listMachines: async () => [{ id: 'm1', name: 'win-01', pool: 'finance', status: 'active', version: '0.3.0', lastSeen: null }] };
  const registry = createRegistry({ store, log, flushMs: 3_600_000 });
  try {
    assert.equal((await registry.list())[0].policyHash, undefined);
    registry.attach({ machineId: 'm1', name: 'win-01', pool: 'finance', leg: { end() {}, send() {}, probe() {} } }, 0);
    registry.heartbeat('m1', { version: '0.3.0', mode: 'unattended', session: 'active', busy: false, policyHash: POLICY_HASH });
    assert.equal((await registry.list())[0].policyHash, POLICY_HASH);
  } finally {
    await registry.close();
  }
});

test('the service process serves it on the service listener only, and the admin key does not open it', async () => {
  const control = createControl({ config: testConfig(), pool: fakePool(), log: memoryLog().log });
  await control.listen(LOOPBACK);
  try {
    const service = control.address('service');
    const answer = await get(service, CONTROL_PATHS.machines);
    assert.equal(answer.status, 401);
    assert.equal(JSON.parse(answer.body).error, 'unauthorized');
    assert.equal((await get(service, CONTROL_PATHS.machines, { headers: { Authorization: `Bearer ${newSecret('adminKey')}` } })).status, 401);
    assert.equal((await get(control.address('admin'), CONTROL_PATHS.machines)).status, 404);
  } finally {
    await control.close(100);
  }
});

test('the service process serves the pools on the service listener only, and the admin key does not open them', async () => {
  const control = createControl({ config: testConfig(), pool: fakePool(), log: memoryLog().log });
  await control.listen(LOOPBACK);
  try {
    const service = control.address('service');
    const answer = await get(service, CONTROL_PATHS.pools);
    assert.equal(answer.status, 401);
    assert.equal(JSON.parse(answer.body).error, 'unauthorized');
    assert.equal((await get(service, CONTROL_PATHS.pools, { headers: { Authorization: `Bearer ${newSecret('adminKey')}` } })).status, 401);
    assert.equal((await get(control.address('admin'), CONTROL_PATHS.pools)).status, 404);
  } finally {
    await control.close(100);
  }
});

// ---- GET /v1/pools, without a database

/** The machines table's read of the admin API's pool list (admin.mjs listPools), by folded name. */
const STORED = [
  { key: 'finance', pool: 'Finance', active: 2, enrolled: 2 },
  { key: 'hr', pool: 'hr', active: 1, enrolled: 1 },
  { key: 'ops', pool: 'ops', active: 0, enrolled: 1 },
];
/** What the replica that leads holds now (workerLeg.capacity, pools.mjs). */
const LIVE = [
  { poolKey: 'finance', name: 'Finance', online: 2, free: 1, runsWaiting: 3, runsWaitingForMachine: 1, longestWaitMs: 4200 },
  { poolKey: 'hr', name: 'hr', online: 1, free: 1, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null },
  { poolKey: 'claims', name: 'claims', online: 0, free: 0, runsWaiting: 1, runsWaitingForMachine: 0, longestWaitMs: 900 },
];
const FINANCE = { pool: 'Finance', active: 2, online: 2, free: 1, runsWaiting: 3, runsWaitingForMachine: 1, longestWaitMs: 4200 };
const CLAIMS = { pool: 'claims', active: 0, online: 0, free: 0, runsWaiting: 1, runsWaitingForMachine: 0, longestWaitMs: 900 };
const HR = { pool: 'hr', active: 1, online: 1, free: 1, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null };
const OPS = { pool: 'ops', active: 0, online: 0, free: 0, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null };

async function withPools(fn, { keys = {}, lookupFails = false, dbFails = false, state = { leading: true } } = {}) {
  const mem = memoryLog();
  const service = createListener('service', { log: mem.log, proxies: proxyList([]), leading: () => state.leading });
  const queries = [];
  service.route('GET', CONTROL_PATHS.pools, poolsRoute({
    db: {
      query: async (sql) => {
        queries.push(sql);
        if (dbFails) throw new Error('database down');
        // A replica that stops leading while it reads: set by the test.
        if (state.stopsWhileReading) state.leading = false;
        return { rows: STORED };
      },
    },
    leading: () => state.leading,
    workerLeg: { capacity: () => LIVE },
    lookupClientKey: async (key) => {
      if (lookupFails) throw new Error('database down');
      return keys[key];
    },
    log: mem.log,
  }));
  await new Promise((resolve) => service.server.listen({ host: '127.0.0.1', port: 0 }, resolve));
  const base = `http://127.0.0.1:${service.server.address().port}`;
  try {
    await fn({ base, queries, mem });
  } finally {
    await new Promise((resolve) => { service.server.close(resolve); service.server.closeAllConnections?.(); });
  }
}

const askPools = async (base, headers = {}, query = '') => {
  const res = await fetch(`${base}${CONTROL_PATHS.pools}${query}`, { headers, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: JSON.parse(text) };
};

test('the protocol names the pools path', () => {
  assert.equal(CONTROL_PATHS.pools, '/v1/pools');
});

test('a client key reads the capacity of its pools only, in the admin pool list\'s fields, names compared without ASCII case; the answer says it is not read-only', async () => {
  const key = newSecret('clientKey');
  await withPools(async ({ base, mem }) => {
    const r = await askPools(base, { Authorization: `Bearer ${key}` });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    // By folded name, as the admin pool list: claims (a run waits, no machine enrolled), then Finance. A full key of the
    // pools gets the answer too, with readOnly false.
    assert.deepEqual(r.json, { readOnly: false, pools: [CLAIMS, FINANCE] });
    // A pool name in the request changes nothing: the pools are the stored key's.
    assert.deepEqual((await askPools(base, { Authorization: `Bearer ${key}` }, '?pool=hr&pools=ops')).json, { readOnly: false, pools: [CLAIMS, FINANCE] });
    assert.doesNotMatch(r.text, /hr|ops|poolKey|"key"|rpa_ck_/);
    // No log line names a pool.
    assert.doesNotMatch(mem.text(), /finance|claims/i);
  }, { keys: { [key]: { id: 'k1', pools: ['FINANCE', 'claims', 'nowhere'], queues: ['q'] } } });
});

test('a read-only key reads the pools it reads, never the pools a key reaches, and the answer says it is read-only; a key with queues only reads none, with no query', async () => {
  const readOnly = newSecret('clientKey');
  const queuesOnly = newSecret('clientKey');
  await withPools(async ({ base, queries }) => {
    assert.deepEqual((await askPools(base, { Authorization: `Bearer ${readOnly}` })).json, { readOnly: true, pools: [HR, OPS] });
    const before = queries.length;
    assert.deepEqual((await askPools(base, { Authorization: `Bearer ${queuesOnly}` })).json, { readOnly: false, pools: [] });
    assert.equal(queries.length, before, 'no query for a key with no pool');
  }, {
    keys: {
      // Its pools name Finance here, which the database never lets a read-only key do: only its read pools count.
      [readOnly]: { id: 'k2', pools: ['finance'], queues: [], audit: false, readOnly: true, readPools: ['hr', 'OPS'] },
      [queuesOnly]: { id: 'k3', pools: [], queues: ['q'] },
    },
  });
});

test('the pools: an audit key is 403 forbidden; a missing, malformed, unknown, admin or token key 401; a failed lookup or read 500, with no list', async () => {
  const audit = newSecret('clientKey');
  const known = newSecret('clientKey');
  await withPools(async ({ base, queries }) => {
    const refused = await askPools(base, { Authorization: `Bearer ${audit}` });
    assert.deepEqual([refused.status, refused.json.error], [403, 'forbidden']);
    for (const headers of [{}, { Authorization: 'Bearer nope' }, { Authorization: `Bearer ${newSecret('adminKey')}` }, { Authorization: `Bearer ${newSecret('enrollmentToken')}` }, { Authorization: `bearer ${known}` }, { Authorization: `Bearer ${newSecret('clientKey')}` }]) {
      const r = await askPools(base, headers);
      assert.equal(r.status, 401);
      assert.equal(r.json.error, 'unauthorized');
      assert.equal(r.headers.get('www-authenticate'), 'Bearer');
    }
    assert.deepEqual(queries, [], 'nothing is read for a refused key');
  }, { keys: { [audit]: { id: 'a', pools: [], queues: [], audit: true }, [known]: { id: 'k', pools: ['finance'], queues: [] } } });
  await withPools(async ({ base }) => {
    const r = await askPools(base, { Authorization: `Bearer ${known}` });
    assert.deepEqual([r.status, r.json.error], [500, 'internal_error']);
  }, { lookupFails: true });
  await withPools(async ({ base, mem }) => {
    const r = await askPools(base, { Authorization: `Bearer ${known}` });
    assert.deepEqual([r.status, r.json.error], [500, 'internal_error']);
    assert.doesNotMatch(r.text, /Finance|database down/);
    assert.doesNotMatch(mem.text(), /finance/i);
  }, { keys: { [known]: { id: 'k', pools: ['finance'], queues: [] } }, dbFails: true });
});

test('the pools: a replica that does not lead answers 503 not_leader, also one that stopped leading while it read, never its own numbers', async () => {
  const key = newSecret('clientKey');
  const state = { leading: false };
  await withPools(async ({ base, queries }) => {
    const before = await askPools(base, { Authorization: `Bearer ${key}` });
    assert.deepEqual([before.status, before.json.error, before.headers.get('retry-after')], [503, 'not_leader', '1']);
    assert.deepEqual(queries, [], 'the listener refused it before the key was looked up');
    Object.assign(state, { leading: true, stopsWhileReading: true });
    const during = await askPools(base, { Authorization: `Bearer ${key}` });
    assert.deepEqual([during.status, during.json.error], [503, 'not_leader']);
    assert.doesNotMatch(during.text, /pools|Finance/);
  }, { keys: { [key]: { id: 'k', pools: ['finance'], queues: [] } }, state });
});

// ---- read-only keys, with a database

function freePort() {
  return new Promise((resolve) => {
    const probe = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const ADMIN_KEY = issueSecret('adminKey').secret;
async function call(base, method, path, body) {
  const headers = { Authorization: `Bearer ${ADMIN_KEY}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

/** A control on a fresh, migrated database with the admin key on. */
async function withLive(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const port = await freePort();
    const mem = memoryLog();
    const files = { '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`, '/run/secrets/admin-key': ADMIN_KEY, [METRICS_TOKEN_PATH]: TEST_METRICS_TOKEN };
    const config = loadConfig(
      {
        RPA_CONTROL_PUBLIC_HOSTS: `127.0.0.1:${port}`, RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url',
        RPA_CONTROL_ADMIN_KEY_FILE: '/run/secrets/admin-key', RPA_CONTROL_ADMIN_KEY_EXPIRES: '2999-01-01T00:00:00Z',
        RPA_CONTROL_METRICS_TOKEN_FILE: METRICS_TOKEN_PATH,
      },
      { readFile: (path) => files[path] },
    );
    const control = createControl({ config, pool, log: mem.log, deliverAudit: false });
    await control.listen({ service: { host: '127.0.0.1', port }, admin: LOOPBACK.admin });
    try {
      await fn({ pool, control, mem, service: control.address('service'), admin: control.address('admin') });
    } finally {
      await control.close(0);
    }
  });
}

test('client keys: a read-only key reads its pools only, names no queue, is no audit key, and never changes kind', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const made = await createClientKey(pool, { name: 'scaler', pools: ['Finance', 'hr'], readOnly: true, actor: 'test' });
    assert.deepEqual([made.readOnly, made.audit, made.pools, made.queues], [true, false, ['Finance', 'hr'], []]);
    // Its pools are kept apart from the pools a key reaches (migration 0015), and only readPools hands them out.
    assert.deepEqual((await pool.query('SELECT pools, queues, read_pools FROM client_keys WHERE id = $1', [made.id])).rows, [{ pools: [], queues: [], read_pools: ['Finance', 'hr'] }]);
    const found = await lookupClientKey(pool, made.secret);
    assert.deepEqual([found.readOnly, found.pools, found.queues, found.audit, found.readPools], [true, [], [], false, ['Finance', 'hr']]);
    const plain = await lookupClientKey(pool, (await createClientKey(pool, { name: 'n8n', pools: ['finance'], actor: 'test' })).secret);
    assert.equal(plain.readOnly, false);
    assert.equal(Object.hasOwn(plain, 'readPools'), false);
    for (const request of [
      { readOnly: true }, { readOnly: true, pools: [] }, { readOnly: true, queues: ['q'] }, { readOnly: true, pools: ['finance'], queues: ['q'] },
      { readOnly: true, audit: true }, { readOnly: true, audit: true, pools: ['finance'] }, { readOnly: 'yes', pools: ['finance'] },
    ]) {
      await assert.rejects(createClientKey(pool, { name: 'k', actor: 'test', ...request }), (err) => err instanceof ClientKeyRequestError && err.code === 'invalid_message', JSON.stringify(request));
    }
    // The database holds the same rules, whatever the code does: no pool to reach, no queue, no audit, and the kind
    // and the pools read never change.
    await assert.rejects(pool.query("UPDATE client_keys SET pools = '{finance}' WHERE id = $1", [made.id]), (e) => e.code === '23514' && e.constraint === 'client_keys_read_only_alone');
    await assert.rejects(pool.query("UPDATE client_keys SET queues = '{q}' WHERE id = $1", [made.id]), (e) => e.code === '23514' && e.constraint === 'client_keys_read_only_alone');
    for (const value of ['{finance}', '{}']) {
      await assert.rejects(pool.query('UPDATE client_keys SET read_pools = $2 WHERE id = $1', [made.id, value]), { code: '23001' });
    }
    await assert.rejects(pool.query("UPDATE client_keys SET pools = '{}', read_pools = '{finance}' WHERE name = 'n8n'"), { code: '23001' });
    const insert = 'INSERT INTO client_keys (hash, name, pools, audit, read_pools, created_by) VALUES ($1, $2, $3, $4, $5, $6)';
    await assert.rejects(pool.query(insert, ['a'.repeat(64), 'x', ['finance'], false, ['hr'], 'test']), (e) => e.constraint === 'client_keys_read_only_alone');
    await assert.rejects(pool.query(insert, ['b'.repeat(64), 'x', [], true, ['hr'], 'test']), (e) => e.constraint === 'client_keys_read_only_alone');
    await assert.rejects(pool.query(insert, ['c'.repeat(64), 'x', [], false, [null], 'test']), (e) => e.constraint === 'client_keys_read_pools_no_null');
    const event = (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'client-key.create' AND event->'clientKey'->>'id' = $1", [made.id])).rows[0].event;
    assert.deepEqual([event.clientKey.readOnly, event.clientKey.pools, event.clientKey.queues], [true, ['Finance', 'hr'], []]);
  });
});

test('a read-only key through the admin API: it reads the machines and capacity of its pools, and is refused everywhere else; revoked or expired, it is 401', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withLive(async ({ pool, service, admin, mem }) => {
    await pool.query(`INSERT INTO machines (name, pool, public_key, status) VALUES ('PC-01', 'Finance', 'key-of-PC-01', 'active'),
      ('PC-02', 'hr', 'key-of-PC-02', 'active'), ('PC-03', 'ops', 'key-of-PC-03', 'pending')`);
    const made = await call(admin, 'POST', '/v1/admin/client-keys', { name: 'scaler', pools: ['finance', 'claims'], readOnly: true });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.deepEqual([made.json.readOnly, made.json.audit, made.json.pools, made.json.queues], [true, false, ['finance', 'claims'], []]);
    const key = made.json.clientKey.split('@')[0];
    for (const body of [
      { name: 'k', readOnly: true }, { name: 'k', readOnly: true, pools: ['finance'], queues: ['q'] },
      { name: 'k', readOnly: true, audit: true, pools: ['finance'] }, { name: 'k', readOnly: 1, pools: ['finance'] },
    ]) {
      const r = await call(admin, 'POST', '/v1/admin/client-keys', body);
      assert.deepEqual([r.status, r.json.error], [400, 'invalid_message'], JSON.stringify(body));
    }
    const listed = (await call(admin, 'GET', '/v1/admin/client-keys')).json.clientKeys.find((k) => k.id === made.json.id);
    assert.deepEqual([listed.readOnly, listed.pools, listed.queues], [true, ['finance', 'claims'], []]);
    const plain = await call(admin, 'POST', '/v1/admin/client-keys', { name: 'n8n', pools: ['finance'] });
    assert.equal(plain.json.readOnly, false);

    // A run that waits for a machine of Finance (none is online), with the key for pools.
    const { conn: waiting } = await openWebSocket(`${service}/v1/connect?pool=finance&waitMs=600000`, {
      headers: { Authorization: `Bearer ${plain.json.clientKey.split('@')[0]}`, 'X-RPA-Run': encodeRunMetadata({ workflowId: 'wf1', executionId: 'ex1', mode: 'run', hash: 'a'.repeat(64) }) },
    });
    waiting.start();
    try {
      const read = async (path, k = key) => {
        const res = await fetch(`${service}${path}`, { headers: { Authorization: `Bearer ${k}` } });
        const text = await res.text();
        return { status: res.status, text, json: JSON.parse(text) };
      };
      let pools;
      for (let i = 0; i < 100; i++) {
        pools = await read(CONTROL_PATHS.pools);
        if (pools.json.pools?.[0]?.runsWaiting === 1) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(pools.status, 200);
      assert.equal(pools.json.readOnly, true, 'the answer says the key is read-only');
      // Finance only: hr and ops are other pools; claims, of the key, has no machine and no run waiting.
      assert.equal(pools.json.pools.length, 1);
      const [finance] = pools.json.pools;
      assert.equal(typeof finance.longestWaitMs, 'number');
      assert.deepEqual({ ...finance, longestWaitMs: 0 }, { pool: 'Finance', active: 1, online: 0, free: 0, runsWaiting: 1, runsWaitingForMachine: 0, longestWaitMs: 0 });
      assert.deepEqual((await read(`${CONTROL_PATHS.pools}?pool=hr`)).json.pools.map((p) => p.pool), ['Finance'], 'a pool in the request changes nothing');
      assert.deepEqual((await read(CONTROL_PATHS.machines)).json.machines.map((m) => m.name), ['PC-01']);
      // The full key of the pool reads the same capacity, and the answer says it is not read-only.
      const full = await read(CONTROL_PATHS.pools, plain.json.clientKey.split('@')[0]);
      assert.deepEqual([full.status, full.json.readOnly, full.json.pools.map((p) => p.pool)], [200, false, ['Finance']]);

      // Everywhere else: 403 forbidden, by name where the route refuses audit keys by name.
      const forbidden = 'This client key is read-only: it only reads the machines and capacity of its pools.';
      const connect = await openWebSocket(`${service}/v1/connect?pool=finance&waitMs=0`, { headers: { Authorization: `Bearer ${key}` } }).then(() => assert.fail('upgraded'), (e) => e);
      assert.ok(connect instanceof UpgradeRefusedError);
      assert.deepEqual([connect.status, JSON.parse(connect.body).error, JSON.parse(connect.body).message], [403, 'forbidden', forbidden]);
      // RPA Control has no work queues: the review list and the queue routes are paths that do not exist (RPA Queue
      // refuses a read-only key there by name: queues.test.js).
      const review = await read(CONTROL_PATHS.review);
      assert.deepEqual([review.status, review.json.error], [404, 'not_found']);
      const add = await fetch(`${service}/v1/queues/invoices/items`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [{ payload: {} }] }) });
      assert.deepEqual([add.status, (await add.json()).error], [404, 'not_found']);
      const posted = await fetch(`${service}${CONTROL_PATHS.audit}`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-ndjson' }, body: '{}\n' });
      assert.equal(posted.status, 403);
      // The admin API never takes it.
      const adminPools = await fetch(`${admin}/v1/admin/pools`, { headers: { Authorization: `Bearer ${key}` } });
      assert.equal(adminPools.status, 401);

      // No log line names a pool. The scrape names one only as the pool label of two series, and never a key.
      assert.doesNotMatch(mem.text(), /finance|claims/i);
      const scraped = await getMetrics(admin);
      assert.equal(scraped.status, 200);
      const scrape = scraped.body;
      for (const line of scrape.split('\n').filter((l) => /finance|claims/i.test(l))) assert.match(line, /^rpa_control_(runs_waiting|machines)\{pool="[^"]*"/, line);
      assert.doesNotMatch(scrape, /rpa_ck_|win-0|\bk1\b/);

      // Revoked: 401 on both, as any revoked key.
      assert.equal((await call(admin, 'POST', `/v1/admin/client-keys/${made.json.id}/revoke`)).status, 200);
      for (const path of [CONTROL_PATHS.pools, CONTROL_PATHS.machines]) assert.equal((await read(path)).status, 401, path);
      // Expired: 401 on both, as any expired key.
      const expiring = await call(admin, 'POST', '/v1/admin/client-keys', { name: 'scaler-2', pools: ['finance'], readOnly: true });
      const expiringKey = expiring.json.clientKey.split('@')[0];
      assert.equal((await read(CONTROL_PATHS.pools, expiringKey)).status, 200);
      await pool.query("UPDATE client_keys SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1", [expiring.json.id]);
      for (const path of [CONTROL_PATHS.pools, CONTROL_PATHS.machines]) assert.equal((await read(path, expiringKey)).status, 401, path);
    } finally {
      waiting.destroy();
    }
  });
});
