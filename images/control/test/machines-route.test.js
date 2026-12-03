// GET /v1/machines on the service listener: the machines of the pools a client key may use, answered to the client key
// and to nothing else. A stand-in registry and key lookup; no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTROL_PATHS } from '../protocol/limits.mjs';
import { newSecret } from '../protocol/messages.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { machinesRoute } from '../src/machines-route.mjs';
import { createRegistry } from '../src/registry.mjs';
import { createControl } from '../src/server.mjs';
import { fakePool, get, LOOPBACK, memoryLog, testConfig } from './service-helpers.js';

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
