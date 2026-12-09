// The room the service listener keeps (src/http.mjs connectionShares and crowded): machine control connections hold at
// most three quarters of RPA_CONTROL_SERVICE_MAX_CONNECTIONS, so that runs always have room, and the listener's last
// connections are kept for short requests (/healthz, an add, a complete). Through real listeners at the smallest
// setting, 64 (48 machines; the last 8 kept): the machine leg with the protocol's reference machine, the worker leg and
// its data channels, work queue routes over a stand-in database, and /healthz; then the service as server.mjs wires it,
// and the count over TLS. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { connect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { FakeMachine } from '../protocol/fake-machine.mjs';
import { CONTROL_LIMITS } from '../protocol/limits.mjs';
import { encodeRunMetadata, newSecret, publicKeyText, secretHash } from '../protocol/messages.mjs';
import { openWebSocket, UpgradeRefusedError } from '../protocol/ws.mjs';
import { endpointMessages, newHealthToken, tokenGate } from '../src/endpoint-tokens.mjs';
import { createHealth, healthRoute } from '../src/health.mjs';
import { connectionShares, createListener, MESSAGES, proxyList } from '../src/http.mjs';
import { createMachineLeg } from '../src/machine-leg.mjs';
import { createQueues, queueMessages } from '../src/queues.mjs';
import { ROLES } from '../src/role.mjs';
import { createRegistry } from '../src/registry.mjs';
import { createControl } from '../src/server.mjs';
import { createWorkerLeg } from '../src/worker-leg.mjs';
import { fakePool, LOOPBACK, memoryLog, raw, testConfig, upgradeRequest } from './service-helpers.js';
import { testCertificate } from './tls-helpers.js';

/** The refusal of a machine over the machine leg's share. */
const MACHINES_FULL =
  'RPA Control holds as many machines as its connection limit allows (three quarters of RPA_CONTROL_SERVICE_MAX_CONNECTIONS, so that runs keep room); try again later.';
/** The refusal of an upgrade while the listener keeps its last connections for short requests. */
const KEPT = 'RPA Control keeps its last connections (RPA_CONTROL_SERVICE_MAX_CONNECTIONS) for short requests, and the others are in use; try again.';
/** The answer to a claim that would wait meanwhile. */
const CLAIM_KEPT = 'No item is ready, and RPA Queue keeps its last connections for short requests, so this claim does not wait; try again.';

const KEY = newSecret('clientKey');
const RUN = encodeRunMetadata({ workflowId: 'wf1', executionId: 'ex1', mode: 'run', hash: 'a'.repeat(64) });
const WORKER_HEADERS = { Authorization: `Bearer ${KEY}`, 'X-RPA-Run': RUN };
/** A claim that may wait up to 20 s for an item. */
const CLAIM = { max: 1, waitMs: 20_000, lockSeconds: 60, watcher: 'w1', limit: 1 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Resolves once cond() (sync or async) holds, checked every 5 ms; fails after ms. */
const until = async (cond, ms, what) => {
  const end = performance.now() + ms;
  while (!(await cond())) {
    if (performance.now() >= end) throw new Error(`${what}: not within ${ms} ms`);
    await sleep(5);
  }
};
/** The connections a server counts (the number its maxConnections is checked against). */
const connectionsOf = (server) => new Promise((resolve, reject) => server.getConnections((err, n) => (err ? reject(err) : resolve(n))));

function machine(name, pool = 'finance') {
  const { privateKey } = FakeMachine.generateKey();
  return { id: randomUUID(), name, pool, privateKey, publicKey: publicKeyText(privateKey) };
}

/** The machines table in memory: every row is active. */
function memoryStore(rows) {
  const fold = (s) => s.toLowerCase();
  return {
    async findMachine(id) {
      const m = rows.find((r) => r.id === id);
      return m && { id: m.id, name: m.name, pool: m.pool, publicKey: m.publicKey, status: 'active' };
    },
    async findMachineByName(name) {
      const m = rows.find((r) => fold(r.name) === fold(name));
      return m && { id: m.id, name: m.name, pool: m.pool, status: 'active' };
    },
    async poolExists(pool) {
      return rows.some((r) => fold(r.pool) === fold(pool));
    },
    async recordSeen() {},
    async listMachines() {
      return [];
    },
  };
}

/**
 * A stand-in database for the queue routes: one queue, invoices, feeding the browser service with room to spare; an add
 * inserts items that a claim then takes in order (the target's share-out reads them as the next items), and a complete
 * finishes the item it names. Every statement the routes send that is not one of these (BEGIN, COMMIT, the advisory
 * locks) answers no rows.
 */
function standInDatabase() {
  const ready = [];
  const claimed = new Map();
  let nextId = 1;
  const client = {
    async query(text, params = []) {
      if (/^INSERT INTO items/.test(text)) {
        const id = nextId++;
        ready.push({ id, payload: JSON.parse(params[2]), readyAt: new Date() });
        return { rows: [{ id }] };
      }
      if (/^SELECT count\(\*\)::int AS n FROM items/.test(text)) return { rows: [{ n: 0 }] };
      // The key still holds (the first statement of each transaction of a queue route).
      if (/^SELECT 1 AS holds FROM client_keys/.test(text)) return { rows: [{ holds: 1 }] };
      if (/FROM queue_targets t WHERE t\.name = \$1/.test(text)) return { rows: [{ name: 'browser', run_limit: 10_000, queues: ['invoices'] }] };
      if (/^SELECT p\.queue, h\.id, h\.priority, h\.ready_at/.test(text)) {
        return { rows: ready.slice(0, params[1]).map((r) => ({ queue: 'invoices', id: String(r.id), priority: 0, ready_at: r.readyAt })) };
      }
      if (/^UPDATE items i SET status = 'in_progress'/.test(text)) {
        const rows = ready.splice(0, params[1]).map((r) => ({
          id: r.id, reference: null, payload: r.payload, priority: 0, attempts: 1, lock_token: randomUUID(), locked_until: new Date(Date.now() + 60_000),
        }));
        for (const row of rows) claimed.set(String(row.id), row);
        return { rows };
      }
      if (/FROM items i JOIN queues q/.test(text)) {
        const r = claimed.get(String(params[0]));
        return {
          rows: r === undefined ? [] : [{
            id: r.id, queue: 'invoices', reference: null, status: 'in_progress', attempts: 1, lock_token: r.lock_token, locked_until: r.locked_until,
            expired: false, outcome: null, failure_kind: null, defer_until: null, max_attempts: 3, visibility_s: 3600,
          }],
        };
      }
      if (/^UPDATE items SET status = \$2/.test(text)) {
        return { rows: [{ id: params[0], queue: 'invoices', reference: null, status: params[1], attempts: 1, failure_kind: params[2], locked_until: null, defer_until: null }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  return {
    pool: { query: async () => ({ rows: [{ name: 'invoices', max_attempts: 3, visibility_s: 3600, target: 'browser' }] }) },
    writes: { query: async () => ({ rows: [] }), connect: async () => client },
  };
}

/**
 * One request on a connection of its own, closed after the answer (no keep-alive connection is left to count):
 * { status, headers, json, ms }.
 */
function ask(base, method, path, { key, body } = {}) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const headers = {
      ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }),
      ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
    };
    const req = request(`${base}${path}`, { method, agent: false, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (data += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: data ? JSON.parse(data) : undefined, ms: performance.now() - t0 }));
    });
    req.on('error', reject);
    req.end(text);
  });
}

/** A WebSocket upgrade by the protocol's client: { conn } when it was taken, or the refusal { status, json, retryAfter }. */
async function upgradeTo(base, path, headers = {}) {
  try {
    const { conn } = await openWebSocket(`${base}${path}`, { headers, maxMessageBytes: CONTROL_LIMITS.maxDataMessageBytes });
    return { conn };
  } catch (e) {
    if (!(e instanceof UpgradeRefusedError)) throw e;
    return { status: e.status, json: JSON.parse(e.body), retryAfter: e.headerValues('retry-after') };
  }
}

/** The body of a raw HTTP answer (raw() of service-helpers.js), parsed. */
const bodyOf = (data) => JSON.parse(data.slice(data.indexOf('\r\n\r\n') + 4));

/** Every `upgrade refused` line with 429 holds the fields of the existing ones, and nothing else. */
function refusalsLogged(memory) {
  const lines = memory.entries().filter((e) => e.msg === 'upgrade refused' && e.status === 429);
  for (const line of lines) {
    assert.deepEqual(Object.keys(line).sort(), ['error', 'level', 'listener', 'msg', 'path', 'status', 'time']);
    assert.equal(line.error, 'too_many_connections');
  }
  return lines;
}

/**
 * The service listener with maxConnections 64, wired as server.mjs wires it: the machine leg with the listener's
 * machine share, the worker leg and data channels, the queue routes with the listener's crowded(), and /healthz.
 * rows: the machines table; KEY reaches the pools finance and hr and the queue invoices.
 */
/** The health token of withRoom's /healthz. */
const ROOM_HEALTH_TOKEN = newHealthToken();

async function withRoom(fn, { rows = [] } = {}) {
  const memory = memoryLog();
  const registry = createRegistry({ store: memoryStore(rows), log: memory.log });
  const publicHosts = [];
  const service = createListener('service', { log: memory.log, proxies: proxyList([]), maxConnections: 64 });
  const machineLeg = createMachineLeg({ registry, log: memory.log, publicHosts, maxMachines: service.shares.machines });
  const lookupClientKey = async (presented) => (presented === KEY ? { id: 'key-1', name: 'n8n', pools: ['finance', 'hr'], queues: ['invoices'] } : undefined);
  const workerLeg = createWorkerLeg({ registry, log: memory.log, publicHosts, requirePolicy: false, lookupClientKey });
  const db = standInDatabase();
  // The work queues are RPA Queue's (role.mjs); one listener holds both sides here, so that the room each kind of
  // connection keeps is tested against the other's.
  const queues = createQueues({
    pool: db.pool, writes: db.writes, log: memory.log, audit: { emit: () => {} }, sweepMs: 0, lookupClientKey, crowded: service.crowded, role: ROLES.queue,
  });
  const healthGate = tokenGate({ hashes: [secretHash(ROOM_HEALTH_TOKEN)], log: memory.log, path: '/healthz', message: endpointMessages(ROLES.control).health });
  service.route('GET', '/healthz', healthRoute(createHealth({ pool: fakePool(), cacheMs: 0 }), healthGate));
  service.upgrade('/v1/machine', machineLeg.upgrade);
  service.upgrade('/v1/connect', workerLeg.connect);
  service.upgrade({ prefix: '/v1/data/' }, workerLeg.data);
  service.route('POST', { prefix: '/v1/queues/' }, queues.queueRoute);
  service.route('POST', { prefix: '/v1/items/' }, queues.itemRoute);
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  const { port } = service.server.address();
  publicHosts.push(`127.0.0.1:${port}`);
  const base = `http://127.0.0.1:${port}`;
  const machines = [];
  const conns = [];

  /** A machine of `rows`, connected (resolves with it at its welcome; rejects with the refusal). */
  const online = async (row, options = {}) => {
    const m = new FakeMachine({ machineId: row.id, privateKey: row.privateKey, ...options });
    machines.push(m);
    await m.connect(base);
    return m;
  };
  /** A worker's connect with KEY: { conn } (started) or the refusal. */
  const connectWorker = async (query) => {
    const r = await upgradeTo(base, `/v1/connect?${query}`, WORKER_HEADERS);
    if (r.conn) conns.push(r.conn);
    return r;
  };
  try {
    await fn({ base, service, registry, machineLeg, workerLeg, queues, memory, machines, online, connectWorker, connections: () => connectionsOf(service.server) });
  } finally {
    for (const c of conns) c.destroy();
    for (const m of machines) m.close();
    await workerLeg.close();
    await machineLeg.close();
    await registry.close();
    await queues.close();
    await service.drain(100);
    await service.closeRemaining(100);
  }
}

test('the shares: machines hold three quarters (rounded down), the last 64 or an eighth (whichever is less) are kept', () => {
  assert.deepEqual(connectionShares(8192), { machines: 6144, reserve: 64 });
  assert.deepEqual(connectionShares(64), { machines: 48, reserve: 8 });
  assert.deepEqual(connectionShares(128), { machines: 96, reserve: 16 });
  assert.deepEqual(connectionShares(100), { machines: 75, reserve: 12 });
  assert.deepEqual(connectionShares(65_536), { machines: 49_152, reserve: 64 });
  assert.equal(MESSAGES.too_many_connections, KEPT);
  assert.equal(queueMessages(ROLES.queue).crowded, CLAIM_KEPT);
});

test('a listener without maxConnections has no shares and is never crowded', async () => {
  const listener = createListener('service', { log: memoryLog().log, proxies: proxyList([]) });
  assert.equal(listener.shares, undefined);
  assert.equal(await listener.crowded(), false);
  const capped = createListener('service', { log: memoryLog().log, proxies: proxyList([]), maxConnections: 64 });
  assert.deepEqual(capped.shares, { machines: 48, reserve: 8 });
  assert.equal(await capped.crowded(), false, 'a listener with no connection has room');
});

test('machines hold at most three quarters of the listener: the next is refused 429 with Retry-After and its own message; one leaving lets the next in', { timeout: 60_000 }, async () => {
  const rows = Array.from({ length: 49 }, (_, i) => machine(`win-${i}`));
  await withRoom(async ({ base, registry, machineLeg, memory, online }) => {
    const connected = await Promise.all(rows.slice(0, 48).map((r) => online(r)));
    assert.equal(registry.size, 48);
    assert.equal(machineLeg.open, 48);

    await assert.rejects(online(rows[48]), (e) => {
      assert.deepEqual([e.status, e.reason, e.retryAfterSeconds], [429, 'too_many_connections', 1]);
      return true;
    });
    const refused = await upgradeTo(base, '/v1/machine');
    assert.deepEqual([refused.status, refused.json, refused.retryAfter], [429, { error: 'too_many_connections', message: MACHINES_FULL }, ['1']]);
    assert.ok(refusalsLogged(memory).some((l) => l.path === '/v1/machine'), 'the refusal is logged');
    assert.equal(registry.size, 48, 'nobody signed in over the share');

    // One leaves: the next connects.
    connected[0].close();
    await until(() => machineLeg.open === 47 && registry.size === 47, 3000, 'the leg closed');
    await online(rows[48]);
    assert.equal(registry.size, 48);
  }, { rows });
});

test('a machine that connects again in place of itself at the share is refused only while its earlier leg is open', { timeout: 60_000 }, async () => {
  const rows = Array.from({ length: 48 }, (_, i) => machine(`win-${i}`));
  await withRoom(async ({ base, registry, machineLeg, machines, online }) => {
    const connected = await Promise.all(rows.map((r) => online(r)));
    assert.equal(machineLeg.open, 48);
    // The same machine again (a restart of its supervisor), retrying every 20 ms while it is refused.
    const asked = [];
    const again = new FakeMachine({
      machineId: rows[5].id, privateKey: rows[5].privateKey, maxStartDelayMs: 0,
      reconnectDelay: (action, attempt, retryAfterSeconds) => {
        asked.push([action, retryAfterSeconds]);
        return 20;
      },
    });
    machines.push(again);
    const refused = once(again, 'reconnecting');
    again.start(base);
    await refused;
    assert.deepEqual(asked[0], ['retry', 1], 'refused 429 with Retry-After: 1 while its earlier leg is open');
    assert.ok(registry.get(rows[5].id), 'the earlier leg is still signed in');
    // Its earlier leg ends: its next try gets in.
    const welcomed = once(again, 'welcome');
    connected[5].close();
    await welcomed;
    assert.equal(registry.size, 48);
    assert.equal(machineLeg.open, 48);
  }, { rows });
});

test('with machines at their share, a run still goes through (a worker connect and its data channel), and /healthz answers on the service listener', { timeout: 60_000 }, async () => {
  const rows = Array.from({ length: 48 }, (_, i) => machine(`win-${i}`));
  await withRoom(async ({ base, registry, machineLeg, workerLeg, online, connectWorker }) => {
    await Promise.all(rows.map((r) => online(r)));
    assert.equal(machineLeg.open, 48);
    await until(() => rows.every((r) => registry.get(r.id)?.heartbeat !== undefined), 5000, 'every first heartbeat');

    const w = await connectWorker('pool=finance');
    assert.ok(w.conn, `the connect is taken: ${JSON.stringify(w.json)}`);
    const nextText = () => new Promise((resolve) => w.conn.once('text', resolve));
    let text = nextText();
    w.conn.start();
    const ready = JSON.parse(await text);
    assert.equal(ready.type, 'ready');
    assert.equal(workerLeg.channelsOpen, 1, 'the machine opened its data channel');
    text = nextText();
    w.conn.sendText(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'hello', params: {} }));
    assert.equal(JSON.parse(await text).result.protocol, 1, 'the run passes through');

    const health = await ask(base, 'GET', '/healthz', { key: ROOM_HEALTH_TOKEN });
    assert.deepEqual([health.status, health.json], [200, { status: 'ok' }]);
  }, { rows });
});

test('with the listener full but for its last 8: upgrades and a claim that would wait are refused 429 at once; a claim that finds an item, an add, a complete and /healthz are answered', { timeout: 60_000 }, async () => {
  // 40 machines and 16 waiting connects: 56 long-lived connections, 64 - 8.
  const rows = [...Array.from({ length: 41 }, (_, i) => machine(`win-${i}`)), machine('hr-01', 'hr')];
  await withRoom(async ({ base, queues, workerLeg, machineLeg, memory, online, connectWorker, connections }) => {
    await Promise.all(rows.slice(0, 40).map((r) => online(r)));
    const waiting = [];
    for (let i = 0; i < 16; i++) {
      const w = await connectWorker('pool=hr');
      assert.ok(w.conn, `connect ${i + 1} is taken: ${JSON.stringify(w.json)}`);
      w.conn.start();
      waiting.push(w.conn);
    }
    await until(() => workerLeg.waiting === 16, 3000, 'sixteen connects waiting');
    await until(async () => (await connections()) === 56, 3000, 'the listener counts 56');

    // Every upgrade is refused with the listener's own message: a connect, a data channel, and a machine although
    // machines hold less than their share.
    const connect = await connectWorker('pool=hr');
    assert.deepEqual([connect.status, connect.json, connect.retryAfter], [429, { error: 'too_many_connections', message: KEPT }, ['1']]);
    const data = await upgradeTo(base, `/v1/data/${'0'.repeat(32)}`);
    assert.deepEqual([data.status, data.json.error, data.json.message], [429, 'too_many_connections', KEPT]);
    assert.ok(machineLeg.open < 48);
    const machineUpgrade = await upgradeTo(base, '/v1/machine');
    assert.deepEqual([machineUpgrade.status, machineUpgrade.json.message], [429, KEPT]);
    await assert.rejects(online(rows[40]), (e) => e.status === 429 && e.reason === 'too_many_connections');
    const logged = refusalsLogged(memory);
    for (const path of ['/v1/connect', '/v1/machine']) assert.ok(logged.some((l) => l.path === path), `${path} refusal logged`);

    // A claim that finds nothing is answered at once instead of waiting.
    const empty = await ask(base, 'POST', '/v1/queues/invoices/next', { key: KEY, body: CLAIM });
    assert.deepEqual([empty.status, empty.json, empty.headers['retry-after']], [429, { error: 'rate_limited', message: CLAIM_KEPT }, '1']);
    assert.ok(empty.ms < 5000, `answered at once (${Math.round(empty.ms)} ms), not after its wait`);
    assert.equal(queues.waiting, 0);

    // Short requests are served: an add, a claim that finds the item, its complete, /healthz.
    const added = await ask(base, 'POST', '/v1/queues/invoices/items', { key: KEY, body: { items: [{ payload: { n: 1 } }] } });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    const id = added.json.added[0].id;
    const claimed = await ask(base, 'POST', '/v1/queues/invoices/next', { key: KEY, body: CLAIM });
    assert.equal(claimed.status, 200, JSON.stringify(claimed.json));
    assert.deepEqual(claimed.json.items.map((i) => [i.id, i.payload]), [[id, { n: 1 }]]);
    const done = await ask(base, 'POST', `/v1/items/${id}/complete`, { key: KEY, body: { lockToken: claimed.json.items[0].lockToken, outcome: 'done' } });
    assert.deepEqual([done.status, done.json.status], [200, 'done']);
    const health = await ask(base, 'GET', '/healthz', { key: ROOM_HEALTH_TOKEN });
    assert.equal(health.status, 200);

    // One waiting connect leaves: an upgrade is taken again.
    waiting[0].destroy();
    await until(async () => workerLeg.waiting === 15 && (await connections()) <= 55, 3000, 'the connect left');
    const back = await connectWorker('pool=hr');
    assert.ok(back.conn, `taken again: ${JSON.stringify(back.json)}`);
  }, { rows });
});

/** A connection that has sent an upgrade to `path` and got its 101 (a machine that has not signed in, for example). */
function holdUpgrade(base, path) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    let data = '';
    const socket = connect(Number(port), hostname, () => socket.write(upgradeRequest(path)));
    socket.setEncoding('latin1');
    socket.on('error', reject);
    socket.on('data', (d) => {
      data += d;
      if (!data.includes('\r\n\r\n')) return;
      if (/^HTTP\/1\.1 101 /.test(data)) resolve(socket);
      else reject(new Error(`not taken: ${data.split('\r\n')[0]}`));
    });
  });
}

/** A TCP connection that sends nothing. */
function holdTcp(port) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => resolve(socket));
    socket.on('error', reject);
  });
}

test('the service as server.mjs wires it (RPA_CONTROL_SERVICE_MAX_CONNECTIONS=64): 48 machine connections, then the last 8 kept for short requests', { timeout: 30_000 }, async () => {
  const memory = memoryLog();
  const control = createControl({ config: testConfig({ RPA_CONTROL_SERVICE_MAX_CONNECTIONS: '64' }), pool: fakePool(), log: memory.log, health: { cacheMs: 0 } });
  await control.listen(LOOPBACK);
  const service = control.address('service');
  const port = Number(new URL(service).port);
  const held = [];
  try {
    assert.deepEqual(control.service.shares, { machines: 48, reserve: 8 });
    // Machine connections that have not signed in count too.
    for (let i = 0; i < 48; i++) held.push(await holdUpgrade(service, '/v1/machine'));
    const machine49 = await raw(service, upgradeRequest('/v1/machine'));
    assert.match(machine49.data, /^HTTP\/1\.1 429 /);
    assert.match(machine49.data, /\r\nRetry-After: 1\r\n/);
    assert.deepEqual(bodyOf(machine49.data), { error: 'too_many_connections', message: MACHINES_FULL });
    // A worker's connect still reaches its leg (it has no client key here: 401), and /healthz answers.
    assert.match((await raw(service, upgradeRequest('/v1/connect'))).data, /^HTTP\/1\.1 401 /);
    assert.equal((await ask(service, 'GET', '/healthz', { key: control.healthToken })).status, 200);

    // Eight more connections: 56 in all, the last 8 left.
    for (let i = 0; i < 8; i++) held.push(await holdTcp(port));
    await until(async () => (await connectionsOf(control.service.server)) === 56, 3000, 'the listener counts 56');
    const connect = await raw(service, upgradeRequest('/v1/connect'));
    assert.match(connect.data, /^HTTP\/1\.1 429 /);
    assert.match(connect.data, /\r\nRetry-After: 1\r\n/);
    assert.deepEqual(bodyOf(connect.data), { error: 'too_many_connections', message: KEPT });
    assert.equal((await ask(service, 'GET', '/healthz', { key: control.healthToken })).status, 200, '/healthz answers on the service listener');
    assert.equal((await ask(control.address('admin'), 'GET', '/healthz', { key: control.healthToken })).status, 200);
    assert.ok(refusalsLogged(memory).length >= 2);
  } finally {
    for (const s of held) s.destroy();
    await control.close(100);
  }
});

test('over TLS the count is the server\'s own: a connection still in its handshake counts, and a closed one leaves the count', { timeout: 30_000 }, async () => {
  const cert = testCertificate('rpa.example.com');
  const service = createListener('service', { log: memoryLog().log, proxies: proxyList([]), maxConnections: 64, tls: { cert: cert.cert, key: cert.key } });
  let reached = 0;
  service.upgrade('/v1/connect', (req, socket) => {
    reached++;
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  // A short request of the test's own, on a path the service listener may have.
  service.route('GET', '/v1/review', (req, res, ctx) => ctx.json(200, { status: 'ok' }));
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  const { port } = service.server.address();
  /** Sends text over a TLS connection of its own; resolves with what came back until the listener closed it. */
  const overTls = (text) => new Promise((resolve, reject) => {
    let data = '';
    const socket = tlsConnect({ host: '127.0.0.1', port, ca: cert.cert, servername: 'rpa.example.com' }, () => socket.write(text));
    socket.setEncoding('latin1');
    socket.on('data', (d) => (data += d));
    socket.on('error', (err) => (err.code === 'ECONNRESET' ? resolve(data) : reject(err)));
    socket.on('close', () => resolve(data));
  });
  const held = [];
  try {
    // 28 connections that never start their handshake and 28 whose handshake is done: 56.
    for (let i = 0; i < 28; i++) held.push(await holdTcp(port));
    for (let i = 0; i < 28; i++) {
      held.push(await new Promise((resolve, reject) => {
        const s = tlsConnect({ host: '127.0.0.1', port, ca: cert.cert, servername: 'rpa.example.com' }, () => resolve(s));
        s.on('error', reject);
      }));
    }
    await until(async () => (await connectionsOf(service.server)) === 56, 3000, 'the listener counts 56');
    const refused = await overTls(upgradeRequest('/v1/connect'));
    assert.match(refused, /^HTTP\/1\.1 429 /);
    assert.deepEqual(bodyOf(refused), { error: 'too_many_connections', message: KEPT });
    assert.equal(reached, 0);
    assert.match(await overTls('GET /v1/review HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 200 /);

    for (const s of held) s.destroy();
    await until(async () => (await connectionsOf(service.server)) === 0, 3000, 'every closed connection left the count');
    assert.match(await overTls(upgradeRequest('/v1/connect')), /^HTTP\/1\.1 101 /);
    assert.equal(reached, 1);
  } finally {
    for (const s of held) s.destroy();
    await service.drain(100);
    await service.closeRemaining(100);
  }
});
