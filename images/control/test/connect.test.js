// The worker leg (src/worker-leg.mjs), the data channels (src/channels.mjs) and the pools (src/pools.mjs): the client
// key first, the request's checks in the protocol's order, the wait for a free machine (first come first served, the
// open's 10 s rule, a busy runner), `ready` and the pass-through, the per-key caps, and the relay of frames. The
// machines are the protocol's reference machine (protocol/fake-machine.mjs); the worker is the protocol's WebSocket
// client (protocol/ws.mjs). The machines table and the client keys are stand-ins in memory, except in the test marked
// "database", which runs against Postgres (RPA_CONTROL_TEST_DATABASE_URL; the control-db jobs of CI).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { Duplex } from 'node:stream';
import { CONTROL_LIMITS } from '../protocol/limits.mjs';
import { dataAuthorization, dataPath, encodeRunMetadata, newSecret, publicKeyObject, publicKeyText, secretHash, signedText, signText } from '../protocol/messages.mjs';
import { encodeFrame, FrameReader, OPCODE, openWebSocket, UpgradeRefusedError } from '../protocol/ws.mjs';
import { FakeMachine } from '../protocol/fake-machine.mjs';
import { RESUME_FEATURE } from '../protocol/resumable.mjs';
import { createChannelRecords, createChannelStore, RECORD_TIMES } from '../src/channel-records.mjs';
import { joinChannel, MAX_PONG_BACKLOG_BYTES, relayFrames } from '../src/channels.mjs';
import { migrate } from '../src/db.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { createMachineLeg } from '../src/machine-leg.mjs';
import { createRegistry } from '../src/registry.mjs';
import { soleReplica } from '../src/leader.mjs';
import { createControl } from '../src/server.mjs';
import { lookupClientKey } from '../src/secrets.mjs';
import { createWorkerLeg, WORKER_LEG_LIMITS } from '../src/worker-leg.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { fakePool, LOOPBACK, memoryLog, raw, testConfig, upgradeRequest } from './service-helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The promise, or a failure after ms; the timer goes with the promise, so nothing keeps the test file running. */
const within = (promise, ms, what) => {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};
/**
 * Resolves once cond() holds, checked every 5 ms; fails after ms. The check stops with the failure: a check that went on
 * after it would keep the test file running for ever.
 */
const until = async (cond, ms, what) => {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() >= end) throw new Error(`${what}: not within ${ms} ms`);
    await sleep(5);
  }
};
const RUN = encodeRunMetadata({ workflowId: 'wf1', executionId: 'ex1', mode: 'run', hash: 'a'.repeat(64) });
const POLICY_HASH = 'b'.repeat(64);

function machine({ name = 'win-01', pool = 'finance', status = 'active' } = {}) {
  const { privateKey } = FakeMachine.generateKey();
  return { id: randomUUID(), name, pool, status, privateKey, publicKey: publicKeyText(privateKey) };
}

const fold = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** The machines table in memory. */
function memoryStore(rows, gate) {
  return {
    async findMachine(id) {
      const m = rows.find((r) => r.id === id);
      return m && { id: m.id, name: m.name, pool: m.pool, publicKey: m.publicKey, status: m.status };
    },
    async findMachineByName(name) {
      const m = rows.find((r) => fold(r.name) === fold(name));
      return m && { id: m.id, name: m.name, pool: m.pool, status: m.status };
    },
    async poolExists(pool) {
      await gate;
      return rows.some((r) => fold(r.pool) === fold(pool));
    },
    async recordSeen() {},
    async listMachines() {
      return [];
    },
  };
}

/**
 * The channels table in memory (the methods of createChannelStore): rows by channel id, each with its lease as a time
 * on Date.now(). expire(channel) makes a row's lease pass.
 */
function memoryChannels() {
  const rows = new Map();
  const live = (r) => r.leaseUntil > Date.now();
  const strip = ({ channel, machineId, keyId }) => ({ channel, machineId, keyId });
  return {
    rows,
    expire: (channel) => { rows.get(channel).leaseUntil = 0; },
    async add({ channel, machineId, keyId }, leaseMs) {
      if (rows.has(channel)) throw Object.assign(new Error('duplicate key value violates unique constraint "channels_pkey"'), { code: '23505' });
      rows.set(channel, { channel, machineId, keyId, openedAt: Date.now(), leaseUntil: Date.now() + leaseMs });
    },
    async find(channel) {
      const r = rows.get(channel);
      return r && live(r) ? { ...strip(r), leftMs: r.leaseUntil - Date.now() } : undefined;
    },
    async ofMachine(machineId) {
      return [...rows.values()].filter((r) => r.machineId === machineId && live(r)).map(strip);
    },
    async renew(channels, leaseMs) {
      for (const c of channels) if (rows.has(c)) rows.get(c).leaseUntil = Date.now() + leaseMs;
    },
    async remove(channel) {
      rows.delete(channel);
    },
    async removeMachine(machineId) {
      for (const [c, r] of rows) if (r.machineId === machineId) rows.delete(c);
    },
    async removeKey(keyId) {
      for (const [c, r] of rows) if (r.keyId === keyId) rows.delete(c);
    },
    async sweep() {
      const gone = [...rows.values()].filter((r) => !live(r)).map((r) => r.channel);
      for (const c of gone) rows.delete(c);
      return gone;
    },
  };
}

/** An audit that keeps what it is given, in order: { type, event }. */
function memoryAudit() {
  const events = [];
  return {
    events,
    record: async (type, event) => { events.push({ type, event }); },
    emit: async (type, event) => { events.push({ type, event }); return true; },
  };
}

/**
 * The service listener with the machine leg, the worker leg and the data channels, at http://127.0.0.1:<port> (its
 * public host). keys: client keys and their scope ({ pools }). channels: the store of the records of resumable channels
 * (default: one in memory); resumable: false runs the service without them (it does not offer the feature).
 */
async function withService(fn, { rows = [], keys = {}, requirePolicy = false, limits = {}, poolGate, channels = memoryChannels(), resumable = true, leading } = {}) {
  const memory = memoryLog();
  const registry = createRegistry({ store: memoryStore(rows, poolGate), log: memory.log });
  const publicHosts = [];
  const records = resumable ? createChannelRecords({ store: channels, log: memory.log }) : undefined;
  const machineLeg = createMachineLeg({ registry, log: memory.log, publicHosts, records });
  const lookups = [];
  const lookupClientKey = async (presented) => {
    lookups.push(presented);
    const k = keys[presented];
    return k && { id: k.id ?? `key-${Object.keys(keys).indexOf(presented)}`, pools: k.pools, queues: [], ...(k.readOnly ? { readOnly: true, readPools: k.readPools } : {}) };
  };
  const audit = memoryAudit();
  const workerLeg = createWorkerLeg({ registry, log: memory.log, publicHosts, requirePolicy, lookupClientKey, limits, audit, records, leading });
  const listener = createListener('service', { log: memory.log, proxies: proxyList([]) });
  listener.upgrade('/v1/machine', machineLeg.upgrade);
  listener.upgrade('/v1/connect', workerLeg.connect);
  listener.upgrade({ prefix: '/v1/data/' }, workerLeg.data);
  listener.server.listen(0, '127.0.0.1');
  await once(listener.server, 'listening');
  const { port } = listener.server.address();
  publicHosts.push(`127.0.0.1:${port}`);
  const base = `http://127.0.0.1:${port}`;
  const machines = [];
  const workers = [];

  /** A machine, connected and with its first heartbeat in. */
  const online = async (row, options = {}) => {
    const m = new FakeMachine({ machineId: row.id, privateKey: row.privateKey, ...options });
    machines.push(m);
    if (options.busy) m.runner.holdRun();
    await m.connect(base);
    await until(() => !(!registry.get(row.id)?.heartbeat), 3000, 'the first heartbeat');
    return m;
  };

  /** A worker's connect: { conn, texts, pings, closed, ready() } or the refusal { status, error, headers }. */
  const worker = async (key, query, headers = {}) => {
    let opened;
    try {
      opened = await openWebSocket(`${base}/v1/connect?${query}`, {
        headers: { ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }), 'X-RPA-Run': RUN, ...headers },
        maxMessageBytes: CONTROL_LIMITS.maxDataMessageBytes,
      });
    } catch (e) {
      if (!(e instanceof UpgradeRefusedError)) throw e;
      return { status: e.status, error: JSON.parse(e.body).error, body: e.body, headers: e.headers };
    }
    const w = { conn: opened.conn, headers: opened.headers, texts: [], pings: 0 };
    workers.push(w);
    w.closed = new Promise((resolve) => w.conn.on('close', resolve));
    w.conn.on('text', (t) => w.texts.push(t));
    w.conn.on('ping', () => w.pings++);
    w.conn.start();
    w.ready = async (ms = 3000) => {
      await until(() => w.texts.length > 0 || w.conn.closed, ms, 'ready');
      if (w.texts.length === 0) throw new Error('closed before ready');
      return JSON.parse(w.texts[0]);
    };
    /** One JSON-RPC call through the pass-through. */
    w.call = async (id, method, params = {}) => {
      const before = w.texts.length;
      w.conn.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      await until(() => !(w.texts.length === before), 3000, 'the answer');
      return JSON.parse(w.texts[before]);
    };
    return w;
  };
  try {
    await fn({ base, port, registry, workerLeg, machineLeg, online, worker, lookups, memory, audit, records, channels });
  } finally {
    for (const w of workers) w.conn.destroy();
    for (const m of machines) m.close();
    records?.close();
    await workerLeg.close();
    await machineLeg.close();
    await registry.close();
    await listener.drain(100);
    await listener.closeRemaining(100);
  }
}

const KEY = newSecret('clientKey');
const OTHER_KEY = newSecret('clientKey');

test('the limits are the protocol constants, and the per-key caps have defaults', () => {
  assert.equal(WORKER_LEG_LIMITS.pingIntervalMs, CONTROL_LIMITS.pingIntervalMs);
  assert.equal(WORKER_LEG_LIMITS.openTimeoutMs, CONTROL_LIMITS.openTimeoutMs);
  assert.equal(WORKER_LEG_LIMITS.maxDataMessageBytes, CONTROL_LIMITS.maxDataMessageBytes);
  assert.ok(Number.isInteger(WORKER_LEG_LIMITS.maxWaitingPerKey) && WORKER_LEG_LIMITS.maxWaitingPerKey > 0);
  assert.ok(Number.isInteger(WORKER_LEG_LIMITS.maxChannelsPerKey) && WORKER_LEG_LIMITS.maxChannelsPerKey > 0);
});

test('client keys are looked up by the SHA-256 of the whole key and compared timing-safe; nothing else is sent', async () => {
  const key = newSecret('clientKey');
  const queries = [];
  const pool = {
    rows: [],
    async query(sql, params) {
      queries.push({ sql, params });
      return { rows: pool.rows };
    },
  };
  const lookup = (k) => lookupClientKey(pool, k);
  assert.equal(await lookup(key), undefined);
  assert.deepEqual(queries[0].params, [secretHash(key)]);
  assert.match(queries[0].sql, /revoked_at IS NULL/);
  assert.match(queries[0].sql, /expires_at IS NULL OR expires_at > now\(\)/);
  pool.rows = [{ id: 'k1', name: 'team-a', hash: secretHash(key), value_id: 'v1', expires_at: null, next_hash: null, pools: ['finance'], queues: ['q'] }];
  assert.deepEqual(await lookup(key), { id: 'k1', name: 'team-a', pools: ['finance'], queues: ['q'], audit: false, readOnly: false, valueId: 'v1', expiresAt: null });
  // The key's second value (a rotation) is found too, as itself.
  pool.rows = [{ id: 'k1', name: 'team-a', hash: secretHash(OTHER_KEY), value_id: 'v1', expires_at: null, next_hash: secretHash(key), next_value_id: 'v2', next_expires_at: new Date(0), pools: ['finance'], queues: ['q'] }];
  assert.deepEqual(await lookup(key), { id: 'k1', name: 'team-a', pools: ['finance'], queues: ['q'], audit: false, readOnly: false, valueId: 'v2', expiresAt: '1970-01-01T00:00:00.000Z' });
  // A row that is not the key's hash (a stand-in that answers anything) is not taken.
  pool.rows = [{ id: 'k1', hash: secretHash(OTHER_KEY), pools: ['finance'], queues: [] }];
  assert.equal(await lookup(key), undefined);
  // A string that is not a client key (an enrollment token, say) is refused without a query.
  const before = queries.length;
  assert.equal(await lookup(newSecret('enrollmentToken')), undefined);
  assert.equal(queries.length, before);
});

test('the client key comes first: without a valid one the answer is 401, whatever else the request holds', async () => {
  const row = machine();
  await withService(async ({ worker, lookups }) => {
    const broken = { 'X-RPA-Run': '!!not base64!!', 'X-RPA-Policy-Hash': 'nope' };
    for (const [key, query, headers] of [
      [undefined, 'pool=finance', {}],
      [OTHER_KEY, 'pool=finance', {}],
      [OTHER_KEY, 'pool=finance&pool=x&waitMs=-1', broken],
      ['rpa_ck_short', 'machine=../../etc', broken],
    ]) {
      const r = await worker(key, query, headers);
      assert.equal(r.status, 401, `${query}`);
      assert.equal(r.error, 'unauthorized');
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.doesNotMatch(r.body, /finance|etc|base64|nope/);
    }
    const lowercase = await worker(undefined, 'pool=finance', { Authorization: `bearer ${KEY}` });
    assert.equal(lowercase.status, 401, 'the scheme is case-sensitive');
    assert.deepEqual(lookups, [OTHER_KEY, OTHER_KEY], 'a malformed key is never looked up');
  }, { rows: [row], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a read-only key is refused 403 forbidden by name, before its caps and its request are read, whatever its pools', async () => {
  const fin = machine();
  await withService(async ({ worker, online, workerLeg }) => {
    await online(fin);
    // Its pools hold the machine's pool here, which the database never lets a read-only key do: refused by kind.
    for (const query of ['pool=finance', 'machine=win-01', 'pool=finance&waitMs=nope', `resume=${'0'.repeat(32)}`]) {
      const r = await worker(KEY, query);
      assert.deepEqual([r.status, r.error], [403, 'forbidden'], query);
      assert.equal(JSON.parse(r.body).message, 'This client key is read-only: it only reads the machines and capacity of its pools.');
    }
    assert.equal(workerLeg.waiting, 0, 'nothing waits');
  }, { rows: [fin], keys: { [KEY]: { pools: ['finance'], readOnly: true, readPools: ['finance'] } } });
});

test('after the key: an unknown resume, the policy hash when required, the scope (names without ASCII case)', async () => {
  const fin = machine();
  const hr = machine({ name: 'hr-01', pool: 'hr' });
  await withService(async ({ worker, online }) => {
    const unknown = await worker(KEY, `resume=${'0'.repeat(32)}`, { 'X-RPA-Policy-Hash': POLICY_HASH });
    assert.deepEqual([unknown.status, unknown.error], [404, 'channel_unknown']);
    assert.deepEqual((await worker(KEY, `resume=${'0'.repeat(32)}`)).error, 'policy_invalid', 'a resume needs the policy hash as a connect does');
    const noPolicy = await worker(KEY, 'pool=finance');
    assert.deepEqual([noPolicy.status, noPolicy.error], [403, 'policy_invalid']);
    const h = { 'X-RPA-Policy-Hash': POLICY_HASH };
    for (const query of ['pool=hr', 'machine=hr-01', 'machine=nobody', 'pool=nowhere']) {
      const r = await worker(KEY, query, h);
      assert.deepEqual([r.status, r.error], [403, 'forbidden'], query);
    }
    // The machine is offered again after the heartbeat that follows the channel's end: a short gap keeps that quick.
    await online(fin, { minHeartbeatGapMs: 50 });
    const w = await worker(KEY, 'pool=FINANCE', h);
    assert.equal((await w.ready()).machine, 'win-01');
    w.conn.destroy();
    const byName = await worker(KEY, 'machine=WIN-01', h);
    assert.equal((await byName.ready(5000)).machine, 'win-01');
  }, { rows: [fin, hr], keys: { [KEY]: { pools: ['Finance'] } }, requirePolicy: true });
});

test('101 at once, pings while waiting, then one ready naming the machine and channel, then JSON-RPC passes through', async () => {
  const row = machine();
  await withService(async ({ worker, online }) => {
    const m = await online(row, { busy: true });
    const w = await worker(KEY, 'pool=finance');
    assert.equal(w.headers['cache-control'], 'no-store');
    await sleep(150);
    assert.ok(w.pings >= 1, 'pinged while waiting');
    assert.equal(w.texts.length, 0);
    m.runner.endRun();
    const ready = await w.ready();
    assert.deepEqual(Object.keys(ready).sort(), ['channel', 'machine', 'type']);
    assert.equal(ready.type, 'ready');
    assert.equal(ready.machine, 'win-01');
    assert.match(ready.channel, /^[0-9a-f]{32}$/);
    assert.equal(m.channel, ready.channel, 'the machine holds that channel');
    const hello = await w.call(1, 'hello');
    assert.deepEqual(hello, { jsonrpc: '2.0', id: 1, result: { protocol: 1, runner: { version: '0.3.0', os: 'fake', session: { interactive: true, locked: false } } } });
    const begun = await w.call(2, 'run.begin', { runId: 'r1', leaseMs: 60_000 });
    assert.equal(begun.result.exportDir, 'C:\\RPA\\export\\r1');
  }, { rows: [row], keys: { [KEY]: { pools: ['finance'] } }, limits: { pingIntervalMs: 50 } });
});

test('a pool serves its waiters first come, first served', async () => {
  const row = machine();
  await withService(async ({ worker, online }) => {
    const m = await online(row, { busy: true });
    const first = await worker(KEY, 'pool=finance');
    await sleep(20);
    const second = await worker(KEY, 'pool=finance');
    await sleep(20);
    m.runner.endRun();
    assert.equal((await first.ready()).machine, 'win-01');
    await sleep(150);
    assert.equal(second.texts.length, 0, 'the second waits');
  }, { rows: [row], keys: { [KEY]: { pools: ['finance'] } } });
});

test('no_free_machine: at once as 409 with waitMs=0, and as close 4503 when the wait ends', async () => {
  const row = machine();
  await withService(async ({ worker, online }) => {
    await online(row, { busy: true });
    for (const query of ['pool=finance&waitMs=0', 'machine=win-01&waitMs=0']) {
      const now = await worker(KEY, query);
      assert.deepEqual([now.status, now.error], [409, 'no_free_machine'], query);
    }
    const w = await worker(KEY, 'pool=finance&waitMs=200');
    const closed = await within(w.closed, 3000, 'the close');
    assert.deepEqual([closed.code, closed.reason], [4503, 'no_free_machine']);
  }, { rows: [row], keys: { [KEY]: { pools: ['finance'] } } });
});

test('waitMs=0 with a free machine: the worker gets that machine, its open has its own time, and the machine is not skipped', async () => {
  const a = machine();
  await withService(async ({ worker, registry, port }) => {
    const m = standIn(registry, a, port);
    const w = await worker(KEY, 'pool=finance&waitMs=0');
    assert.equal(w.status, undefined, 'answered 101');
    const open = await m.opened();
    await sleep(50); // the wait of 0 ms is long over when the machine dials
    const conn = await m.dataChannel(open);
    assert.ok(!(conn instanceof Error), 'the data channel is accepted');
    assert.equal((await w.ready()).machine, 'win-01');
    assert.equal(registry.get(a.id).skip, false, 'the machine is not skipped');
    conn.destroy();
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a wait that runs out while its open is pending: the open decides, within its own time', async () => {
  const a = machine();
  const b = machine({ name: 'win-02' });
  await withService(async ({ worker, registry, port }) => {
    const ma = standIn(registry, a, port);
    const w = await worker(KEY, 'machine=win-01&waitMs=100');
    const open = await ma.opened();
    await sleep(250);
    assert.equal(w.conn.closed, false, 'not ended while its open is pending');
    const conn = await ma.dataChannel(open);
    assert.ok(!(conn instanceof Error), 'the data channel is accepted');
    assert.equal((await w.ready()).machine, 'win-01');
    conn.destroy();
    // An open that is never answered: the wait, over by then, ends with no_free_machine when the open's time ends.
    const mb = standIn(registry, b, port);
    const wb = await worker(KEY, 'machine=win-02&waitMs=100');
    await mb.opened();
    await sleep(250);
    assert.equal(wb.conn.closed, false, 'still waiting for the open');
    const closed = await within(wb.closed, 3000, 'the close');
    assert.deepEqual([closed.code, closed.reason], [4503, 'no_free_machine']);
    assert.equal(mb.opens.length, 1, 'no second open');
  }, { rows: [a, b], keys: { [KEY]: { pools: ['finance'] } }, limits: { openTimeoutMs: 1000 } });
});

test('machine_revoked: 410 for a revoked machine by name, and close 4410 for a waiter when its machine is revoked', async () => {
  const revoked = machine({ name: 'gone', status: 'revoked' });
  const row = machine();
  await withService(async ({ worker, online, registry }) => {
    const r = await worker(KEY, 'machine=gone');
    assert.deepEqual([r.status, r.error], [410, 'machine_revoked']);
    await online(row, { busy: true });
    const w = await worker(KEY, 'machine=win-01');
    await sleep(50);
    row.status = 'revoked';
    await registry.dropMachine(row.id, 'machine_revoked');
    const closed = await within(w.closed, 3000, 'the close');
    assert.deepEqual([closed.code, closed.reason], [4410, 'machine_revoked']);
  }, { rows: [revoked, row], keys: { [KEY]: { pools: ['finance'] } } });
});

test('machine_released: a waiter for a released machine ends with close 4404, and a new connect for it is closed the same way', async () => {
  const row = machine();
  const b = machine({ name: 'win-02' });
  await withService(async ({ worker, online, registry, workerLeg, port }) => {
    await online(row, { busy: true });
    const w = await worker(KEY, 'machine=win-01');
    await until(() => workerLeg.waiting === 1, 3000, 'the wait');
    row.status = 'released';
    await registry.dropMachine(row.id, 'machine_released');
    const closed = await within(w.closed, 3000, 'the close');
    assert.deepEqual([closed.code, closed.reason], [4404, 'machine_released']);
    const again = await worker(KEY, 'machine=win-01');
    assert.equal(again.status, undefined, 'answered 101');
    const closedAgain = await within(again.closed, 3000, 'the close of a new connect');
    assert.deepEqual([closedAgain.code, closedAgain.reason], [4404, 'machine_released']);
    assert.deepEqual(again.texts, []);
    assert.equal(workerLeg.waiting, 0);
    // A waiter whose open is pending when its machine is released ends the same way.
    const mb = standIn(registry, b, port);
    const wb = await worker(KEY, 'machine=win-02');
    await mb.opened();
    b.status = 'released';
    await registry.dropMachine(b.id, 'machine_released');
    const closedB = await within(wb.closed, 3000, 'the close');
    assert.deepEqual([closedB.code, closedB.reason], [4404, 'machine_released']);
  }, { rows: [row, b], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a waiter that closed is never sent an open', async () => {
  const row = machine();
  await withService(async ({ worker, online }) => {
    const m = await online(row, { busy: true });
    const opens = [];
    m.on('open', (c) => opens.push(c));
    const w = await worker(KEY, 'pool=finance');
    w.conn.close(1000, '');
    await within(w.closed, 3000, 'the close');
    await sleep(50);
    m.runner.endRun();
    await sleep(300);
    assert.deepEqual(opens, []);
  }, { rows: [row], keys: { [KEY]: { pools: ['finance'] } } });
});

test('an open the machine does not answer puts the waiter back at the head; that machine waits for its next heartbeat', async () => {
  const dead = machine({ name: 'dead-01' });
  const live = machine({ name: 'live-01' });
  await withService(async ({ worker, online }) => {
    // Acts on no open at all, and sends no heartbeat for a minute after its first.
    await online(dead, { maxChannelAttempts: 0, heartbeatMs: 60_000 });
    const m = await online(live, { busy: true });
    const first = await worker(KEY, 'pool=finance');
    await sleep(50);
    const second = await worker(KEY, 'pool=finance');
    await sleep(400);
    assert.equal(first.texts.length, 0);
    m.runner.endRun();
    assert.equal((await first.ready()).machine, 'live-01', 'the first waiter, back at the head, gets the live machine');
    await sleep(150);
    assert.equal(second.texts.length, 0, 'the dead machine is not offered again before its next heartbeat');
  }, { rows: [dead, live], keys: { [KEY]: { pools: ['finance'] } }, limits: { openTimeoutMs: 300 } });
});

test('each open a machine does not answer in time leaves a log line naming the machine, and is counted', async () => {
  const a = machine();
  await withService(async ({ worker, registry, workerLeg, port, memory }) => {
    const m = standIn(registry, a, port);
    const w = await worker(KEY, 'pool=finance');
    await m.opened();
    const said = () => memory.entries().filter((e) => e.msg === 'machine did not open its data channel' && e.machineId === a.id).length;
    await until(() => said() === 1, 3000, 'the first log line');
    assert.equal(workerLeg.openTimeouts, 1);
    registry.heartbeat(a.id, { version: '0.3.0', busy: false });
    await until(() => m.opens.length === 2, 3000, 'the second open');
    await until(() => said() === 2, 3000, 'the second log line');
    assert.equal(workerLeg.openTimeouts, 2);
    w.conn.destroy();
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } }, limits: { openTimeoutMs: 100 } });
});

test('the channel ids a machine leg remembers are bounded by rememberedChannelIds; a heartbeat naming the newest counts', async () => {
  const row = machine();
  await withService(async ({ worker, online, registry }) => {
    await online(row, { minHeartbeatGapMs: 50 });
    const ids = registry.get(row.id).openedChannels;
    const old = Array.from({ length: 2000 }, () => randomBytes(16).toString('hex'));
    for (const id of old) ids.add(id);
    const w = await worker(KEY, 'pool=finance');
    const { channel } = await w.ready();
    assert.equal(ids.size, CONTROL_LIMITS.rememberedChannelIds);
    assert.ok(ids.has(channel), 'the newest is kept');
    assert.ok(!ids.has(old[0]), 'the oldest are let go');
    assert.ok(ids.has(old.at(-1)));
    await until(() => registry.get(row.id)?.heartbeat?.channel === channel, 3000, 'a heartbeat naming the channel');
  }, { rows: [row], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a worker closing with runner_busy: that machine is not offered again until its next heartbeat', async () => {
  const row = machine();
  await withService(async ({ worker, online }) => {
    await online(row, { minHeartbeatGapMs: 1000, heartbeatMs: 60_000 });
    const first = await worker(KEY, 'pool=finance');
    await first.ready();
    first.conn.close(4423, 'runner_busy');
    await within(first.closed, 3000, 'the close');
    const second = await worker(KEY, 'pool=finance');
    await sleep(300);
    assert.equal(second.texts.length, 0, 'skipped until the next heartbeat');
    assert.equal((await second.ready(5000)).machine, 'win-01');
  }, { rows: [row], keys: { [KEY]: { pools: ['finance'] } } });
});

test('per-key caps on waiting connects and open channels: 429 rate_limited with Retry-After', async () => {
  const a = machine();
  const b = machine({ name: 'win-02' });
  await withService(async ({ worker, online }) => {
    const m = await online(a, { busy: true });
    const waiting = await worker(KEY, 'pool=finance');
    const over = await worker(KEY, 'pool=finance');
    assert.deepEqual([over.status, over.error, over.headers['retry-after']], [429, 'rate_limited', '1']);
    const other = await worker(OTHER_KEY, 'machine=win-01&waitMs=100');
    assert.equal(other.status, undefined, 'another key has its own count');
    m.runner.endRun();
    await waiting.ready();
    await online(b);
    const second = await worker(KEY, 'machine=win-02');
    assert.deepEqual([second.status, second.error], [429, 'rate_limited'], 'one channel open already');
  }, { rows: [a, b], keys: { [KEY]: { pools: ['finance'] }, [OTHER_KEY]: { pools: ['finance'] } }, limits: { maxWaitingPerKey: 1, maxChannelsPerKey: 1 } });
});

test('a data channel needs the signature of the machine the open was sent to', async () => {
  const row = machine();
  await withService(async ({ base }) => {
    const channel = randomBytes(16).toString('hex');
    for (const auth of [undefined, `RPA-Signature ${row.id} ${'A'.repeat(86)}`]) {
      const r = await openWebSocket(`${base}/v1/data/${channel}`, { headers: auth ? { Authorization: auth } : {} }).catch((e) => e);
      assert.ok(r instanceof UpgradeRefusedError);
      assert.deepEqual([r.status, JSON.parse(r.body).error], [401, 'unauthorized']);
    }
  }, { rows: [row] });
});

/**
 * A machine leg held by the test instead of a machine: attached as the machine leg attaches one, with a first heartbeat
 * that says free. `opens` collects the opens sent on it; dataChannel(open) opens that channel signed as the machine would.
 */
function standIn(registry, row, port) {
  const opens = [];
  const leg = { send: (text) => opens.push(JSON.parse(text)), end() {}, probe: async () => false };
  const entry = registry.attach({ machineId: row.id, name: row.name, pool: row.pool, key: publicKeyObject(row.publicKey), leg }, registry.dropCount(row.id));
  registry.heartbeat(row.id, { version: '0.3.0', busy: false });
  const dataChannel = (open) => {
    const signature = signText(row.privateKey, signedText('data', { audience: `127.0.0.1:${port}`, machineId: row.id, channel: open.channel, nonce: open.nonce }));
    return openWebSocket(`http://127.0.0.1:${port}${dataPath(open.channel)}`, { headers: { Authorization: dataAuthorization(row.id, signature) } })
      .then(({ conn }) => conn, (e) => e);
  };
  const opened = async () => {
    await until(() => !(opens.length === 0), 3000, 'an open');
    return opens[opens.length - 1];
  };
  return { entry, leg, opens, opened, dataChannel };
}

test('a machine dropped while its open is pending is not joined: its data channel is refused, and a waiter for it ends as revoked', async () => {
  const a = machine();
  const b = machine({ name: 'win-02' });
  await withService(async ({ worker, registry, port }) => {
    const m = standIn(registry, a, port);
    const w = await worker(KEY, 'pool=finance');
    const open = await m.opened();
    a.status = 'revoked';
    await registry.dropMachine(a.id, 'machine_revoked');
    const refused = await m.dataChannel(open);
    assert.ok(refused instanceof UpgradeRefusedError, 'the data channel of a dropped machine is refused');
    assert.equal(refused.status, 401);
    await sleep(100);
    assert.deepEqual(w.texts, [], 'the worker is not sent ready for that machine');

    // A waiter for that one machine, whose open is pending when it is revoked, ends with machine_revoked.
    const mb = standIn(registry, b, port);
    const wb = await worker(KEY, 'machine=win-02');
    await mb.opened();
    b.status = 'revoked';
    await registry.dropMachine(b.id, 'machine_revoked');
    const closed = await within(wb.closed, 3000, 'the close');
    assert.deepEqual([closed.code, closed.reason], [4410, 'machine_revoked']);
  }, { rows: [a, b], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a machine whose leg closed while its open is pending is not joined; the waiter is served by the next machine of the pool', async () => {
  const a = machine();
  const b = machine({ name: 'win-02' });
  await withService(async ({ worker, registry, port }) => {
    const ma = standIn(registry, a, port);
    const w = await worker(KEY, 'pool=finance');
    const open = await ma.opened();
    registry.detach(a.id, ma.leg);
    const refused = await ma.dataChannel(open);
    assert.ok(refused instanceof UpgradeRefusedError, 'the data channel of a detached machine is refused');
    assert.equal(refused.status, 401);
    const mb = standIn(registry, b, port);
    const conn = await mb.dataChannel(await mb.opened());
    assert.ok(!(conn instanceof Error), 'the next machine opens its channel');
    assert.equal((await w.ready()).machine, 'win-02');
    conn.destroy();
  }, { rows: [a, b], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a data channel for an open sent on a leg that a new leg of the same machine replaced is refused', async () => {
  const a = machine();
  await withService(async ({ worker, registry, port }) => {
    const old = standIn(registry, a, port);
    const w = await worker(KEY, 'pool=finance');
    const open = await old.opened();
    // The machine signs in again: its new leg replaces the old one, which is not detached as the current entry.
    const now = standIn(registry, a, port);
    const refused = await old.dataChannel(open);
    assert.ok(refused instanceof UpgradeRefusedError, 'the open of the replaced leg is refused');
    assert.equal(refused.status, 401);
    await sleep(100);
    assert.deepEqual(w.texts, []);
    // The waiter is back in the line at once, and the new leg is sent its own open.
    const conn = await now.dataChannel(await now.opened());
    assert.ok(!(conn instanceof Error));
    assert.equal((await w.ready()).machine, 'win-01');
    conn.destroy();
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } } });
});

test('after a channel ends, its machine is not offered again until a heartbeat that came after the end', async () => {
  const a = machine();
  await withService(async ({ worker, registry, port }) => {
    const m = standIn(registry, a, port);
    const first = await worker(KEY, 'pool=finance');
    const conn = await m.dataChannel(await m.opened());
    await first.ready();
    first.conn.destroy();
    await until(() => !(registry.get(a.id).channel !== undefined), 3000, 'the end of the channel');
    conn.destroy();
    // The machine's last heartbeat, from before the open, still says free: it is stale.
    const second = await worker(KEY, 'pool=finance');
    await sleep(150);
    assert.equal(m.opens.length, 1, 'no open before the machine has said it is free again');
    registry.heartbeat(a.id, { version: '0.3.0', busy: false });
    await until(() => !(m.opens.length < 2), 3000, 'the second open');
    second.conn.destroy();
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a pool\'s run goes to the free machine whose last channel ended longest ago: three free machines are used in turn', async () => {
  const rows = [machine(), machine({ name: 'win-02' }), machine({ name: 'win-03' })];
  await withService(async ({ worker, registry, port }) => {
    const standIns = rows.map((row) => standIn(registry, row, port));
    const opens = () => standIns.reduce((n, m) => n + m.opens.length, 0);
    const used = [];
    for (let i = 0; i < 4; i++) {
      const w = await worker(KEY, 'pool=finance');
      await until(() => opens() === i + 1, 3000, 'the open');
      const at = standIns.findIndex((m, k) => m.opens.length > used.filter((u) => u === k).length);
      const conn = await standIns[at].dataChannel(standIns[at].opens.at(-1));
      assert.ok(!(conn instanceof Error), 'the data channel is accepted');
      assert.equal((await w.ready()).machine, rows[at].name);
      used.push(at);
      w.conn.destroy();
      conn.destroy();
      await until(() => registry.get(rows[at].id).channel === undefined, 3000, 'the end of the channel');
      // The machine says it is free again after the channel's end.
      registry.heartbeat(rows[at].id, { version: '0.3.0', busy: false });
    }
    assert.deepEqual(used.map((k) => rows[k].name), ['win-01', 'win-02', 'win-03', 'win-01']);
  }, { rows, keys: { [KEY]: { pools: ['finance'] } } });
});

test('a data channel is joined once, and only by the machine the open went to, with its signature and its id', async () => {
  const a = machine();
  const b = machine({ name: 'win-02' });
  await withService(async ({ worker, registry, port }) => {
    const ma = standIn(registry, a, port);
    standIn(registry, b, port);
    const w = await worker(KEY, 'machine=win-01');
    const open = await ma.opened();
    const sign = (row, machineId) => signText(row.privateKey, signedText('data', { audience: `127.0.0.1:${port}`, machineId, channel: open.channel, nonce: open.nonce }));
    const dial = async (machineId, signature) => {
      const r = await openWebSocket(`http://127.0.0.1:${port}${dataPath(open.channel)}`, { headers: { Authorization: dataAuthorization(machineId, signature) } }).catch((e) => e);
      if (!(r instanceof UpgradeRefusedError)) r.conn?.destroy();
      return r instanceof UpgradeRefusedError ? [r.status, JSON.parse(r.body).error] : 'accepted';
    };
    // While the open is pending: another machine as itself, another machine's key under the id asked, and the
    // signature of the machine asked under another machine's id.
    assert.deepEqual(await dial(b.id, sign(b, b.id)), [401, 'unauthorized'], 'another machine');
    assert.deepEqual(await dial(a.id, sign(b, a.id)), [401, 'unauthorized'], 'another machine\'s key');
    assert.deepEqual(await dial(b.id, sign(a, a.id)), [401, 'unauthorized'], 'the signature asked for, under another id');
    assert.deepEqual(w.texts, []);
    const conn = await ma.dataChannel(open);
    assert.ok(!(conn instanceof Error), 'the machine asked joins');
    assert.equal((await w.ready()).machine, 'win-01');
    assert.deepEqual(await dial(a.id, sign(a, a.id)), [401, 'unauthorized'], 'the same signature again');
    conn.destroy();
  }, { rows: [a, b], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a header given more than once is refused: the worker connect and the data channel answer 401 to two Authorization headers, the valid one first or second, and nothing is joined', async () => {
  const a = machine();
  await withService(async ({ base, port, worker, registry, lookups }) => {
    const m = standIn(registry, a, port);
    // Over a real HTTP/1.1 connection, the headers exactly as written.
    const twice = (path, values, extra = '') => raw(base, upgradeRequest(path, `${values.map((v) => `Authorization: ${v}\r\n`).join('')}${extra}`));
    for (const values of [[`Bearer ${KEY}`, `Bearer ${OTHER_KEY}`], [`Bearer ${OTHER_KEY}`, `Bearer ${KEY}`], [`Bearer ${KEY}`, `Bearer ${KEY}`]]) {
      const r = await twice('/v1/connect?pool=finance', values, `X-RPA-Run: ${RUN}\r\n`);
      assert.match(r.data, /^HTTP\/1\.1 401 /, r.data);
      assert.match(r.data, /"error":"unauthorized"/);
    }
    assert.deepEqual(lookups, [], 'refused before any key is looked up');
    assert.deepEqual(m.opens, [], 'no open was sent to the machine');

    // The data channel of a pending open: the machine's signature, with another Authorization before or after it.
    const w = await worker(KEY, 'pool=finance');
    const open = await m.opened();
    const signature = signText(a.privateKey, signedText('data', { audience: `127.0.0.1:${port}`, machineId: a.id, channel: open.channel, nonce: open.nonce }));
    const valid = dataAuthorization(a.id, signature);
    const other = dataAuthorization(a.id, 'A'.repeat(86));
    for (const values of [[valid, other], [other, valid], [valid, valid]]) {
      const r = await twice(dataPath(open.channel), values);
      assert.match(r.data, /^HTTP\/1\.1 401 /, r.data);
      assert.match(r.data, /"error":"unauthorized"/);
    }
    await sleep(50);
    assert.deepEqual(w.texts, [], 'the worker is not joined');
    // The open is still pending: the machine's data channel with the header once is joined.
    const conn = await m.dataChannel(open);
    assert.ok(!(conn instanceof Error), 'the refused requests did not use the open up');
    assert.equal((await w.ready()).machine, 'win-01');
    conn.destroy();
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a data channel opened after the time of its open is refused, and the waiter is not joined to it', async () => {
  const a = machine();
  await withService(async ({ worker, registry, port }) => {
    const m = standIn(registry, a, port);
    const w = await worker(KEY, 'pool=finance');
    const open = await m.opened();
    await sleep(300);
    const late = await m.dataChannel(open);
    assert.ok(late instanceof UpgradeRefusedError, 'refused');
    assert.equal(late.status, 401);
    await sleep(50);
    assert.deepEqual(w.texts, []);
    assert.equal(w.conn.closed, false, 'the worker still waits');
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } }, limits: { openTimeoutMs: 100 } });
});

test('a worker that closes frees its waiting place and, once joined, its channel: the key\'s caps count it no more', async () => {
  const a = machine();
  await withService(async ({ worker, registry, workerLeg, port }) => {
    const first = await worker(KEY, 'pool=finance');
    await until(() => workerLeg.waiting === 1, 3000, 'the wait');
    first.conn.close(1000, '');
    await within(first.closed, 3000, 'the close');
    await until(() => workerLeg.waiting === 0, 3000, 'the waiting place freed');
    const m = standIn(registry, a, port);
    const second = await worker(KEY, 'pool=finance');
    assert.equal(second.status, undefined, 'a new connect of that key is not over its cap on waiting');
    const conn = await m.dataChannel(await m.opened());
    await second.ready();
    assert.equal(workerLeg.channelsOpen, 1);
    second.conn.destroy();
    await until(() => workerLeg.channelsOpen === 0, 3000, 'the channel freed');
    const third = await worker(KEY, 'pool=finance');
    assert.equal(third.status, undefined, 'a new connect of that key is not over its cap on channels');
    conn.destroy();
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } }, limits: { maxWaitingPerKey: 1, maxChannelsPerKey: 1 } });
});

test('the service listener serves the worker leg and the data channels', async () => {
  const control = createControl({ config: testConfig(), pool: fakePool(), log: memoryLog().log });
  await control.listen(LOOPBACK);
  try {
    const base = control.address('service');
    for (const path of ['/v1/connect?pool=finance', `/v1/data/${'0'.repeat(32)}`]) {
      const r = await openWebSocket(`${base}${path}`).catch((e) => e);
      assert.ok(r instanceof UpgradeRefusedError, path);
      assert.equal(r.status, 401, path);
    }
  } finally {
    await control.close(100);
  }
});

// ---- the resumable data channel

/** The header by which a worker announces the resumable channel. */
const ANNOUNCE = Object.freeze({ 'X-RPA-Features': RESUME_FEATURE });
/** A machine that announces the resumable channel, with heartbeats that follow its changes quickly. */
const RESUMING = Object.freeze({ features: [RESUME_FEATURE], minHeartbeatGapMs: 20 });
const SECRET_SHAPE = /rpa_ch_[A-Za-z0-9_-]{43}/;

/**
 * Frees machine `m` of its channel: once the service has closed the machine's side of it (RPA Control closes it with
 * 1001, so the machine holds it for a resume), ends the hold, as the end of the machine's window does.
 */
async function free(m) {
  await until(() => m.channel === undefined || m.held !== undefined, 3000, 'the machine\'s side of the channel closed');
  m.endHeld();
  await until(() => m.channel === undefined, 3000, 'the machine free');
}

/** A resumable channel on machine `m`: the worker, its ready, and the run begun on it. */
async function openResumable(worker, query = 'pool=finance', key = KEY) {
  const w = await worker(key, query, ANNOUNCE);
  const ready = await w.ready();
  assert.equal((await w.call(1, 'run.begin', { runId: 'r1', leaseMs: 60_000 })).result.exportDir, 'C:\\RPA\\export\\r1');
  return { w, ready };
}

test('a channel is resumable only when the worker, the machine and the service all support it; open and ready say so with one secret', async () => {
  const a = machine();
  const b = machine({ name: 'hr-01', pool: 'hr' });
  const c = machine({ name: 'ops-01', pool: 'ops' });
  await withService(async ({ worker, online, channels }) => {
    const ma = await online(a, RESUMING);
    const mb = await online(b, { minHeartbeatGapMs: 20 });
    const mc = await online(c, RESUMING);
    // All three: channelFeatures and the same new secret in open (to the machine) and ready (to the worker).
    const { ready } = await openResumable(worker);
    assert.deepEqual(ready.channelFeatures, [RESUME_FEATURE]);
    assert.match(ready.channelSecret, new RegExp(`^${SECRET_SHAPE.source}$`));
    assert.deepEqual(ready.features, [RESUME_FEATURE], 'the machine\'s features as before');
    assert.equal(ma.offers.length, 1);
    assert.deepEqual([ma.offers[0].resumable, ma.offers[0].channel], [true, ready.channel]);
    assert.equal(ma.offers[0].channelSecret, ready.channelSecret, 'the machine and the worker get the same secret');
    assert.deepEqual([...channels.rows.values()].map((r) => [r.channel, r.machineId, r.keyId]), [[ready.channel, a.id, 'key-0']]);
    // A machine that does not announce it: version 1's channel, no secret anywhere.
    const w2 = await worker(KEY, 'pool=hr', ANNOUNCE);
    const r2 = await w2.ready();
    assert.deepEqual(Object.keys(r2).sort(), ['channel', 'machine', 'type']);
    assert.deepEqual([mb.offers[0].resumable, mb.offers[0].channelSecret], [false, undefined]);
    // A worker that does not announce it: the same.
    const w3 = await worker(KEY, 'pool=ops');
    const r3 = await w3.ready();
    assert.deepEqual(Object.keys(r3).sort(), ['channel', 'features', 'machine', 'type']);
    assert.deepEqual([mc.offers[0].resumable, mc.offers[0].channelSecret], [false, undefined]);
    assert.equal(channels.rows.size, 1, 'only the resumable channel has a record');
    // Each channel gets its own secret.
    mc.runner.endRun();
    w3.conn.destroy();
    await until(() => mc.channel === undefined, 3000, 'the end of the ops channel');
    const r4 = await (await worker(KEY, 'pool=ops', ANNOUNCE)).ready(5000);
    assert.notEqual(r4.channelSecret, ready.channelSecret);
  }, { rows: [a, b, c], keys: { [KEY]: { pools: ['finance', 'hr', 'ops'] } } });
});

test('a service without the records offers nothing: no channelFeatures, X-RPA-Features ignored, a resume refused with 400', async () => {
  const a = machine();
  await withService(async ({ worker, online }) => {
    const m = await online(a, RESUMING);
    const w = await worker(KEY, 'pool=finance', { 'X-RPA-Features': 'NOT A TOKEN' });
    assert.deepEqual(Object.keys(await w.ready()).sort(), ['channel', 'features', 'machine', 'type']);
    assert.equal(m.offers[0].resumable, false);
    const r = await worker(KEY, `resume=${'0'.repeat(32)}`);
    assert.deepEqual([r.status, r.error], [400, 'invalid_message']);
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } }, resumable: false });
});

test('X-RPA-Features malformed or given twice is 400 invalid_message; resume goes alone', async () => {
  const a = machine();
  await withService(async ({ worker, base }) => {
    for (const value of ['resumable-channel,,x', 'Resumable-Channel', 'a_b']) {
      const r = await worker(KEY, 'pool=finance', { 'X-RPA-Features': value });
      assert.deepEqual([r.status, r.error], [400, 'invalid_message'], value);
    }
    const twice = await raw(base, upgradeRequest('/v1/connect?pool=finance', `Authorization: Bearer ${KEY}\r\nX-RPA-Run: ${RUN}\r\nX-RPA-Features: ${RESUME_FEATURE}\r\nX-RPA-Features: ${RESUME_FEATURE}\r\n`));
    assert.match(twice.data, /^HTTP\/1\.1 400 /);
    assert.match(twice.data, /"error":"invalid_message"/);
    const channel = randomBytes(16).toString('hex');
    for (const query of [`resume=${channel}&waitMs=0`, `resume=${channel}&pool=finance`, `resume=${channel}&machine=win-01`, `resume=${channel}&resume=${channel}`]) {
      const r = await worker(KEY, query);
      assert.deepEqual([r.status, r.error], [400, 'invalid_message'], query);
    }
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } } });
});

test('a dropped channel resumes with the same key: routed by the record to its machine, ready names the feature without a secret, the run goes on', async () => {
  const a = machine();
  const b = machine({ name: 'win-02' });
  await withService(async ({ worker, online, audit, channels }) => {
    const ma = await online(a, RESUMING);
    const { w, ready } = await openResumable(worker, 'machine=win-01');
    // Another machine of the pool is free; it must not get the resume, whatever it says.
    const mb = await online(b, RESUMING);
    await until(() => ma.heartbeats > 1 && ma.channel === ready.channel, 3000, 'a heartbeat naming the channel');
    const held = once(ma, 'held');
    w.conn.destroy();
    await within(held, 3000, 'the machine holds the channel');
    assert.equal(channels.rows.has(ready.channel), true, 'a drop keeps the record');

    const r = await worker(KEY, `resume=${ready.channel}`, { 'X-RPA-Policy-Hash': POLICY_HASH });
    const again = await r.ready();
    assert.deepEqual(again, { type: 'ready', machine: 'win-01', channel: ready.channel, features: [RESUME_FEATURE], channelFeatures: [RESUME_FEATURE] });
    assert.equal(ma.channel, ready.channel);
    assert.equal((await r.call(2, 'run.heartbeat', { runId: 'r1' })).result !== undefined, true, 'the runner still holds the run');
    assert.deepEqual(ma.runner.requests.map((q) => q.method), ['run.begin', 'run.heartbeat'], 'nothing ran twice');
    assert.deepEqual(mb.offers, [], 'the other machine got nothing');
    // Each connection has its start and end; the resumed one says so, with the key that resumed.
    const starts = audit.events.filter((e) => e.type === 'bot.run' && e.event.phase === 'start');
    assert.deepEqual(starts.map((e) => [e.event.channel, e.event.resumed, e.event.clientKey.id]), [[ready.channel, undefined, 'key-0'], [ready.channel, true, 'key-0']]);
    assert.equal(starts[1].event.policyHash, POLICY_HASH);
  }, { rows: [a, b], keys: { [KEY]: { pools: ['finance'] } } });
});

test('one answer for an unknown channel, another key\'s, one opened without the feature and one past its time: 404 channel_unknown', async () => {
  const a = machine();
  const b = machine({ name: 'win-02' });
  await withService(async ({ worker, online, channels }) => {
    await online(a, RESUMING);
    await online(b, { minHeartbeatGapMs: 20 });
    const { w, ready } = await openResumable(worker, 'machine=win-01');
    const plain = await worker(KEY, 'machine=win-02', ANNOUNCE);
    const plainReady = await plain.ready();
    w.conn.destroy();
    plain.conn.destroy();
    const answers = [];
    const ask = async (key, channel) => {
      const r = await worker(key, `resume=${channel}`);
      answers.push({ status: r.status, body: r.body, cache: r.headers['cache-control'], retry: r.headers['retry-after'] });
    };
    await ask(OTHER_KEY, ready.channel);
    await ask(KEY, randomBytes(16).toString('hex'));
    await ask(KEY, plainReady.channel);
    assert.equal(channels.rows.has(ready.channel), true, 'another key\'s attempt changed nothing');
    channels.expire(ready.channel);
    await ask(KEY, ready.channel);
    assert.equal(answers.length, 4);
    for (const a2 of answers) assert.deepEqual(a2, answers[0]);
    assert.equal(answers[0].status, 404);
    assert.equal(answers[0].cache, 'no-store');
    assert.equal(JSON.parse(answers[0].body).error, 'channel_unknown');
    assert.doesNotMatch(answers[0].body, new RegExp(`${ready.channel}|win-0|${a.id}`), 'the answer names nothing of the channel');
  }, { rows: [a, b], keys: { [KEY]: { pools: ['finance'] }, [OTHER_KEY]: { pools: ['finance'] } } });
});

test('a resume before the machine is back waits on the open connection, and goes to the machine once its heartbeat names the channel', async () => {
  const a = machine();
  await withService(async ({ worker, online, registry, base }) => {
    const m = await online(a, RESUMING);
    const { w, ready } = await openResumable(worker);
    // The machine's leg closes (as when the replica that held it is lost): it holds the channel, the worker drops.
    const held = once(m, 'held');
    registry.get(a.id).leg.end(1001);
    await within(held, 3000, 'the machine holds the channel');
    await within(w.closed, 3000, 'the worker\'s connection closes with the machine leg');
    const resumes = [];
    m.on('resume', (ch) => resumes.push(ch));
    const r = await worker(KEY, `resume=${ready.channel}`);
    assert.equal(r.status, undefined, '101 at once');
    // Longer than the open time: that counts from the resume sent to the machine, not from the 101 (after a failover
    // the machine connects again with its own backoff).
    await sleep(1500);
    assert.deepEqual(r.texts, [], 'no ready while the machine is away');
    assert.equal(r.conn.closed, false, 'still waiting');
    assert.ok(r.pings >= 1, 'pinged while it waits');
    await m.connect(base);
    const again = await r.ready();
    assert.deepEqual([again.channel, again.channelFeatures, again.channelSecret], [ready.channel, [RESUME_FEATURE], undefined]);
    assert.deepEqual(resumes, [ready.channel]);
    assert.ok((await r.call(2, 'run.heartbeat', { runId: 'r1' })).result, 'the same run');
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } }, limits: { pingIntervalMs: 50, openTimeoutMs: 1000 } });
});

test('a resume the machine does not act on within the open time ends with 4440 channel_unknown; the record stays while the machine names it', async () => {
  const a = machine();
  await withService(async ({ worker, online, channels }) => {
    // Its one channel attempt a minute is spent on the open, so it ignores the resume.
    const m = await online(a, { ...RESUMING, maxChannelAttempts: 1 });
    const { w, ready } = await openResumable(worker);
    w.conn.destroy();
    await within(once(m, 'held'), 3000, 'held');
    const resumes = [];
    m.on('resume', (ch) => resumes.push(ch));
    const r = await worker(KEY, `resume=${ready.channel}`);
    const closed = await within(r.closed, 3000, 'the close of the resume');
    assert.deepEqual([closed.code, closed.reason], [4440, 'channel_unknown']);
    assert.deepEqual(resumes, [ready.channel], 'the machine was sent resume');
    assert.deepEqual(r.texts, []);
    assert.equal(channels.rows.has(ready.channel), true, 'the machine still holds the channel');
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } }, limits: { openTimeoutMs: 200 } });
});

test('a heartbeat that names a channel recorded for another machine closes that machine\'s leg with invalid_message', async () => {
  const a = machine();
  const b = machine({ name: 'win-02' });
  await withService(async ({ worker, online, registry }) => {
    await online(a, RESUMING);
    const mb = await online(b, RESUMING);
    const { ready } = await openResumable(worker, 'machine=win-01');
    const closed = once(mb, 'close');
    // b claims a's channel.
    mb.channel = ready.channel;
    mb.runner.holdRun();
    const [info] = await within(closed, 3000, 'the close of b\'s leg');
    assert.deepEqual([info.code, info.reason], [4400, 'invalid_message']);
    assert.ok(registry.get(a.id), 'a stays connected');
  }, { rows: [a, b], keys: { [KEY]: { pools: ['finance'] } } });
});

test('the record ends with the channel: a close 1000, the machine no longer naming it, its time, a revoked key or machine', async () => {
  const a = machine();
  await withService(async ({ worker, online, channels, records, workerLeg, registry }) => {
    const m = await online(a, RESUMING);
    const next = async () => {
      await free(m);
      await until(() => registry.get(a.id)?.heartbeat?.channel === undefined, 3000, 'a heartbeat without the channel');
      await sleep(30);
      return openResumable(worker);
    };
    const gone = (channel, what) => until(() => !channels.rows.has(channel) && records.get(channel) === undefined, 3000, what);

    // A close 1000 from the worker on the first connection is the channel's end.
    let { w, ready } = await openResumable(worker);
    w.conn.close(1000, '');
    await gone(ready.channel, 'the record after a close 1000');
    assert.equal((await worker(KEY, `resume=${ready.channel}`)).status, 404);

    // A drop keeps it until the machine's heartbeat no longer names the channel.
    ({ w, ready } = await next());
    await until(() => registry.get(a.id).heartbeat.channel === ready.channel, 3000, 'a heartbeat naming it');
    w.conn.destroy();
    await within(once(m, 'held'), 3000, 'held');
    await sleep(50);
    assert.equal(channels.rows.has(ready.channel), true);
    m.endHeld();
    await gone(ready.channel, 'the record once the machine stopped naming it');

    // Past its time, the sweep deletes it.
    ({ w, ready } = await next());
    w.conn.destroy();
    await within(once(m, 'held'), 3000, 'held');
    channels.expire(ready.channel);
    await records.tick();
    await gone(ready.channel, 'the record past its time');

    // A revoked key.
    ({ w, ready } = await next());
    workerLeg.endKey('key-0');
    await gone(ready.channel, 'the record of a revoked key');

    // A revoked machine.
    await free(m);
    ({ w, ready } = await openResumable(worker, 'pool=finance', OTHER_KEY));
    await registry.dropMachine(a.id, 'machine_revoked');
    await gone(ready.channel, 'the record of a revoked machine');
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] }, [OTHER_KEY]: { pools: ['finance'] } } });
});

test('the lease of a joined channel moves forward; a dropped one keeps the time it had', async () => {
  const a = machine();
  await withService(async ({ worker, online, channels, records }) => {
    const m = await online(a, RESUMING);
    const { w, ready } = await openResumable(worker);
    const row = channels.rows.get(ready.channel);
    assert.ok(Math.abs(row.leaseUntil - Date.now() - RECORD_TIMES.leaseMs) < 1000, 'a lease of 600 s from the open');
    row.leaseUntil -= 60_000;
    await records.tick();
    assert.ok(row.leaseUntil > Date.now() + RECORD_TIMES.leaseMs - 1000, 'renewed while joined');
    w.conn.destroy();
    await within(once(m, 'held'), 3000, 'held');
    row.leaseUntil -= 60_000;
    const before = row.leaseUntil;
    await records.tick();
    assert.equal(row.leaseUntil, before, 'not renewed while down');
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } } });
  assert.equal(RECORD_TIMES.leaseMs, 600_000, 'the longest resume window');
  assert.equal(RECORD_TIMES.renewMs, CONTROL_LIMITS.pingIntervalMs);
});

test('the channel secret is in no log line, audit event or record', async () => {
  const a = machine();
  await withService(async ({ worker, online, memory, audit, channels, registry }) => {
    const m = await online(a, RESUMING);
    const { w, ready } = await openResumable(worker);
    const secret = ready.channelSecret;
    w.conn.destroy();
    await within(once(m, 'held'), 3000, 'held');
    const r = await worker(KEY, `resume=${ready.channel}`);
    await r.ready();
    registry.get(a.id).leg.end(1001);
    await sleep(100);
    const everything = [memory.text(), JSON.stringify(audit.events), JSON.stringify([...channels.rows.values()])].join('\n');
    assert.ok(everything.includes(ready.channel), 'the channel itself is recorded');
    assert.equal(everything.includes(secret), false);
    assert.doesNotMatch(everything, /rpa_ch_/);
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } } });
});

test('after a failover the replica that leads next routes a resume by the record: the machine connects to it, the worker resumes there', async () => {
  const a = machine();
  const shared = memoryChannels();
  const keys = { [KEY]: { pools: ['finance'] } };
  await withService(async (first) => {
    const m = await first.online(a, RESUMING);
    const { w, ready } = await openResumable(first.worker);
    // The first replica stops leading: every connection closes; the machine holds the channel.
    const held = once(m, 'held');
    first.workerLeg.endAll();
    await first.machineLeg.close();
    await within(held, 3000, 'held');
    const closed = await within(w.closed, 3000, 'the worker\'s close');
    assert.equal(closed.code, 1012, 'not_leader\'s close code');
    assert.equal(shared.rows.has(ready.channel), true, 'the row stays for the next leader');
    await withService(async (second) => {
      const r = await second.worker(KEY, `resume=${ready.channel}`);
      assert.equal(r.status, undefined, 'the next leader knows the channel by its row alone');
      await m.connect(second.base);
      const again = await r.ready();
      assert.equal(again.channel, ready.channel);
      assert.ok((await r.call(2, 'run.heartbeat', { runId: 'r1' })).result, 'the same run, through the next leader');
      assert.deepEqual(m.runner.requests.map((q) => q.method), ['run.begin', 'run.heartbeat']);
    }, { rows: [a], keys, channels: shared });
  }, { rows: [a], keys, channels: shared });
});

test('a resume on the replica that does not lead is answered 503 not_leader, before anything is looked up', async () => {
  const pool = fakePool();
  const leader = { ...soleReplica(pool), isLeader: () => false };
  const control = createControl({ config: testConfig(), pool, log: memoryLog().log, leader });
  await control.listen(LOOPBACK);
  try {
    const before = pool.calls;
    const e = await openWebSocket(`${control.address('service')}/v1/connect?resume=${'0'.repeat(32)}`, { headers: { Authorization: `Bearer ${KEY}`, 'X-RPA-Run': RUN } }).catch((err) => err);
    assert.ok(e instanceof UpgradeRefusedError);
    assert.deepEqual([e.status, e.headers['retry-after'], JSON.parse(e.body).error], [503, '1', 'not_leader']);
    assert.equal(pool.calls, before, 'neither the key nor the record was looked up');
  } finally {
    await control.close(0);
  }
});

test('a resume whose replica stopped leading while it looked the record up is answered 503 not_leader', async () => {
  const a = machine();
  const state = { leading: true };
  await withService(async ({ worker, online, channels }) => {
    const m = await online(a, RESUMING);
    const { w, ready } = await openResumable(worker);
    w.conn.destroy();
    await within(once(m, 'held'), 3000, 'held');
    const find = channels.find;
    channels.find = async (channel) => {
      state.leading = false;
      return find(channel);
    };
    const r = await worker(KEY, `resume=${ready.channel}`);
    assert.deepEqual([r.status, r.error, r.headers['retry-after']], [503, 'not_leader', '1']);
    assert.equal(JSON.parse(r.body).message, 'This replica of RPA Control does not lead: another replica leads, or this one cannot reach its database (its log says which); try again.');
    assert.equal(channels.rows.has(ready.channel), true, 'the row stays for the replica that leads');
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } }, leading: () => state.leading });
});

// ---- the relay

/** Two TCP connections through a local server: [client end, server end] of each. */
async function socketPairs(n) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const pairs = [];
  for (let i = 0; i < n; i++) {
    const accepted = once(server, 'connection');
    const client = connect(server.address().port, '127.0.0.1');
    const connected = once(client, 'connect');
    const [serverEnd] = await accepted;
    await connected;
    pairs.push([client, serverEnd]);
  }
  server.close();
  return pairs;
}

/** Collects the unmasked frames a client end receives (the relay is the server toward it). */
function frames(socket) {
  const got = [];
  socket.on('data', (c) => {
    // Raw frames, one by one (the protocol's FrameReader would join the fragments).
    got.push(c);
  });
  return {
    async all(minBytes) {
      await until(() => !(Buffer.concat(got).length < minBytes), 3000, 'the frames');
      const buf = Buffer.concat(got);
      const out = [];
      let at = 0;
      while (at < buf.length) {
        const fin = (buf[at] & 0x80) !== 0;
        const opcode = buf[at] & 0x0f;
        const len = buf[at + 1] & 0x7f;
        assert.ok(len < 126 && (buf[at + 1] & 0x80) === 0, 'small unmasked frames in this test');
        out.push({ fin, opcode, payload: buf.subarray(at + 2, at + 2 + len).toString('latin1') });
        at += 2 + len;
      }
      return out;
    },
  };
}

test('the relay passes frames unchanged (fragments, opcodes), answers pings to their sender and never forwards a close', async () => {
  const [[workerClient, workerEnd], [machineClient, machineEnd]] = await socketPairs(2);
  const ended = [];
  joinChannel({ worker: workerEnd, machine: machineEnd, ready: '{"type":"ready"}', onEnd: (info) => ended.push(info) });
  const atMachine = frames(machineClient);
  const atWorker = frames(workerClient);
  workerClient.write(encodeFrame(OPCODE.text, Buffer.from('hel'), true, false));
  workerClient.write(encodeFrame(OPCODE.continuation, Buffer.from('lo'), true, true));
  workerClient.write(encodeFrame(OPCODE.binary, Buffer.from('xy'), true));
  workerClient.write(encodeFrame(OPCODE.ping, Buffer.from('p1'), true));
  assert.deepEqual(await atMachine.all(2 + 3 + 2 + 2 + 2 + 2), [
    { fin: false, opcode: OPCODE.text, payload: 'hel' },
    { fin: true, opcode: OPCODE.continuation, payload: 'lo' },
    { fin: true, opcode: OPCODE.binary, payload: 'xy' },
  ]);
  const toWorker = await atWorker.all(2 + 16 + 2 + 2);
  assert.deepEqual(toWorker, [{ fin: true, opcode: OPCODE.text, payload: '{"type":"ready"}' }, { fin: true, opcode: OPCODE.pong, payload: 'p1' }]);
  // The machine closes with a code of its own: the worker gets 1001 and an empty reason, never that code.
  const close = Buffer.alloc(2);
  close.writeUInt16BE(4000);
  machineClient.write(encodeFrame(OPCODE.close, close, true));
  const atWorkerAll = await atWorker.all(2 + 16 + 2 + 2 + 2 + 2);
  assert.deepEqual(atWorkerAll[2].opcode, OPCODE.close);
  assert.equal(Buffer.from(atWorkerAll[2].payload, 'latin1').readUInt16BE(0), 1001);
  assert.equal(atWorkerAll[2].payload.length, 2, 'an empty reason');
  assert.deepEqual(ended, [{ runnerBusy: false, by: 'machine', closeCode: 4000 }], 'the caller learns the code of the side that closed');
  workerClient.destroy();
  machineClient.destroy();
});

test('a worker closing with 4423 is told to the caller as runner_busy', async () => {
  const [[workerClient, workerEnd], [machineClient, machineEnd]] = await socketPairs(2);
  const ended = [];
  joinChannel({ worker: workerEnd, machine: machineEnd, ready: '{"type":"ready"}', onEnd: (info) => ended.push(info) });
  const close = Buffer.from([0x11, 0x47]); // 4423
  workerClient.write(encodeFrame(OPCODE.close, Buffer.concat([close, Buffer.from('runner_busy')]), true));
  await until(() => !(ended.length === 0), 3000, 'the end');
  assert.deepEqual(ended, [{ runnerBusy: true, by: 'worker', closeCode: 4423 }]);
  workerClient.destroy();
  machineClient.destroy();
});

/** The head of a masked binary frame of `size` bytes, with the 8-byte length. */
function bigFrameHead(size, key) {
  const head = Buffer.alloc(14);
  head[0] = 0x82;
  head[1] = 0x80 | 127;
  head.writeBigUInt64BE(BigInt(size), 2);
  key.copy(head, 10);
  return head;
}
const masked = (plain, key) => Buffer.from(plain.map((byte, i) => byte ^ key[i & 3]));

test('a ping answered while a large frame streams to the same socket: the pong goes after that frame, and every frame parses', async () => {
  const [[workerClient, workerEnd], [machineClient, machineEnd]] = await socketPairs(2);
  joinChannel({ worker: workerEnd, machine: machineEnd, ready: '{"type":"ready"}', onEnd: () => {} });
  const reader = new FrameReader(false, CONTROL_LIMITS.maxDataMessageBytes);
  const got = [];
  let received = 0;
  let broken;
  workerClient.on('data', (chunk) => {
    received += chunk.length;
    try {
      got.push(...reader.push(chunk));
    } catch (err) {
      broken = err;
    }
  });
  const size = 1024 * 1024;
  const plain = randomBytes(size);
  const key = randomBytes(4);
  const body = masked(plain, key);
  machineClient.write(bigFrameHead(size, key));
  const piece = CONTROL_LIMITS.minFragmentBytes;
  for (let at = 0; at < size / 2; at += piece) machineClient.write(body.subarray(at, at + piece));
  await until(() => received >= 2 + 16 + 10 + size / 2, 3000, 'half the frame at the worker');
  workerClient.write(encodeFrame(OPCODE.ping, Buffer.from('p1'), true));
  await sleep(50); // the ping is read while the frame is still being written to the worker
  for (let at = size / 2; at < size; at += piece) machineClient.write(body.subarray(at, at + piece));
  await until(() => got.length >= 3 || broken !== undefined, 5000, 'three frames');
  assert.equal(broken, undefined);
  assert.deepEqual(got.map((f) => f.opcode), [OPCODE.text, OPCODE.binary, OPCODE.pong]);
  assert.ok(got[1].payload.equals(plain), 'the frame unchanged');
  assert.equal(got[2].payload.toString(), 'p1');
  workerClient.destroy();
  machineClient.destroy();
});

test('a channel ended while a frame streams to a side: no close frame lands inside that frame, the connection just ends', async () => {
  const [[workerClient, workerEnd], [machineClient, machineEnd]] = await socketPairs(2);
  const handle = joinChannel({ worker: workerEnd, machine: machineEnd, ready: '{"type":"ready"}', onEnd: () => {} });
  const atWorker = [];
  workerClient.on('data', (chunk) => atWorker.push(chunk));
  const workerEnded = once(workerClient, 'end');
  const atMachine = frames(machineClient);
  const key = randomBytes(4);
  const part = randomBytes(100 * 1024);
  machineClient.write(bigFrameHead(1024 * 1024, key));
  machineClient.write(masked(part, key));
  const expected = 2 + 16 + 10 + part.length;
  await until(() => Buffer.concat(atWorker).length >= expected, 3000, 'part of the frame at the worker');
  handle.close(4401, { reason: 'unauthorized', machineCode: 1001 });
  await within(workerEnded, 3000, 'the end of the worker connection');
  assert.equal(Buffer.concat(atWorker).length, expected, 'nothing written after the part of the frame');
  // The machine, toward which no frame was open, gets its close frame.
  const [closeFrame] = await atMachine.all(4);
  assert.equal(closeFrame.opcode, OPCODE.close);
  assert.equal(Buffer.from(closeFrame.payload, 'latin1').readUInt16BE(0), 1001);
  workerClient.destroy();
  machineClient.destroy();
});

test('a peer that sends pings and never reads does not make the service hold pongs without bound; data still passes', async () => {
  // The worker's end of the channel as a stream whose writes never complete: a peer that does not read.
  const worker = new Duplex({ read() {}, write() {} });
  const [[machineClient, machineEnd]] = await socketPairs(1);
  joinChannel({ worker, machine: machineEnd, ready: '{"type":"ready"}', onEnd: () => {} });
  let peak = 0;
  for (let i = 0; i < 10_000; i++) {
    worker.push(encodeFrame(OPCODE.ping, Buffer.alloc(125, 0x70), true));
    peak = Math.max(peak, worker.writableLength);
  }
  await sleep(50);
  peak = Math.max(peak, worker.writableLength);
  assert.ok(peak <= MAX_PONG_BACKLOG_BYTES + 2 + 125, `held ${peak} bytes toward a peer that does not read`);
  const atMachine = frames(machineClient);
  worker.push(encodeFrame(OPCODE.text, Buffer.from('still here'), true));
  assert.deepEqual(await atMachine.all(2 + 10), [{ fin: true, opcode: OPCODE.text, payload: 'still here' }]);
  worker.destroy();
  machineClient.destroy();
});

test('a 60 MiB message passes as a stream: bytes unchanged, never buffered whole', { timeout: 60_000 }, async () => {
  const [[from, fromEnd], [to, toEnd]] = await socketPairs(2);
  const breaches = [];
  const relay = relayFrames(fromEnd, toEnd, { onControl: () => {}, onBreach: (code) => breaches.push(code) });
  const size = 60 * 1024 * 1024;
  const sent = createHash('sha256');
  const got = createHash('sha256');
  let received = 0;
  let header;
  const done = new Promise((resolve) => {
    to.on('data', (chunk) => {
      let c = chunk;
      if (!header) {
        header = c.subarray(0, 10);
        c = c.subarray(10);
      }
      got.update(c);
      received += c.length;
      if (received === size) resolve();
    });
  });
  // The sender streams one binary frame of 60 MiB, masked, 1 MiB at a time, as fast as the relay takes it.
  const key = randomBytes(4);
  const head = Buffer.alloc(14);
  head[0] = 0x82;
  head[1] = 0x80 | 127;
  head.writeBigUInt64BE(BigInt(size), 2);
  key.copy(head, 10);
  from.write(head);
  for (let at = 0; at < size; at += 1024 * 1024) {
    const plain = randomBytes(1024 * 1024);
    sent.update(plain);
    const masked = Buffer.allocUnsafe(plain.length);
    for (let i = 0; i < plain.length; i++) masked[i] = plain[i] ^ key[(at + i) & 3];
    if (!from.write(masked)) await once(from, 'drain');
  }
  await within(done, 50_000, 'all bytes');
  assert.deepEqual([header[0], header[1], header.readBigUInt64BE(2)], [0x82, 127, BigInt(size)], 'the same frame, unmasked');
  assert.equal(got.digest('hex'), sent.digest('hex'));
  assert.deepEqual(breaches, []);
  assert.ok(relay.stats.peakBuffered < 1024 * 1024, `held at most ${relay.stats.peakBuffered} bytes`);
  from.destroy();
  to.destroy();
});

test('the relay refuses a message over its limit on the frame header (1009) and an unmasked frame from a client (1002)', async () => {
  const [[from, fromEnd], [to, toEnd]] = await socketPairs(2);
  const breaches = [];
  relayFrames(fromEnd, toEnd, { maxMessageBytes: 1000, onControl: () => {}, onBreach: (code) => breaches.push(code) });
  const head = Buffer.from([0x82, 0x80 | 126, 0x03, 0xe9, 1, 2, 3, 4]); // 1001 bytes declared, nothing sent yet
  from.write(head);
  await until(() => !(breaches.length === 0), 3000, 'the refusal');
  assert.deepEqual(breaches, [1009]);

  const [[from2, fromEnd2], [to2, toEnd2]] = await socketPairs(2);
  const breaches2 = [];
  relayFrames(fromEnd2, toEnd2, { onControl: () => {}, onBreach: (code) => breaches2.push(code) });
  from2.write(encodeFrame(OPCODE.text, Buffer.from('x'), false));
  await until(() => !(breaches2.length === 0), 3000, 'the refusal');
  assert.deepEqual(breaches2, [1002]);
  for (const s of [from, to, from2, to2]) s.destroy();
});

// ---- database

test('endKey ends one key\'s waiting connects and open channels with close 4401 unauthorized, and no other key\'s', async () => {
  const row = machine();
  await withService(async ({ worker, online, workerLeg, registry }) => {
    await online(row);
    const open = await worker(KEY, 'machine=win-01');
    await open.ready();
    const waiting = await worker(KEY, 'pool=finance');
    const other = await worker(OTHER_KEY, 'pool=finance');
    await sleep(50);
    assert.equal(workerLeg.endKey('k-leaked'), 2);
    for (const w of [open, waiting]) {
      const closed = await within(w.closed, 3000, 'the close');
      assert.deepEqual([closed.code, closed.reason], [4401, 'unauthorized']);
    }
    await sleep(100);
    assert.equal(other.conn.closed, false, 'the other key still waits');
    assert.equal(workerLeg.waiting, 1);
    assert.equal(workerLeg.channelsOpen, 0);
    assert.ok(registry.get(row.id), 'the machine stays connected');
    assert.equal(workerLeg.endKey('k-leaked'), 0, 'nothing is left to end');
  }, { rows: [row], keys: { [KEY]: { id: 'k-leaked', pools: ['finance'] }, [OTHER_KEY]: { id: 'k-other', pools: ['finance'] } } });
});

test('a connect in flight while its key is revoked is refused and never waits', async () => {
  const row = machine();
  let release;
  const poolGate = new Promise((resolve) => { release = resolve; });
  await withService(async ({ worker, workerLeg }) => {
    const connecting = worker(KEY, 'pool=finance');
    try {
      await sleep(100); // the key is looked up; the pool lookup is held open
      assert.equal(workerLeg.endKey('k-leaked'), 0, 'nothing waits yet');
    } finally {
      release();
    }
    const refused = await within(connecting, 3000, 'the refusal');
    assert.deepEqual([refused.status, refused.error], [401, 'unauthorized']);
    assert.equal(workerLeg.waiting, 0);
    const later = await worker(KEY, 'pool=finance&waitMs=0');
    assert.equal(later.status, 409, 'a connect that started after is judged by its own lookup (this stand-in still knows the key)');
  }, { rows: [row], keys: { [KEY]: { id: 'k-leaked', pools: ['finance'] } }, poolGate });
});

test('database: a client key is found by its hash while it is neither revoked nor expired', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool);
    const live = newSecret('clientKey');
    const revoked = newSecret('clientKey');
    const expired = newSecret('clientKey');
    const insert = 'INSERT INTO client_keys (hash, name, pools, created_by, created_at, expires_at, revoked_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::text, value_id::text';
    const t = (h) => new Date(Date.now() + h * 3600_000);
    const expiresAt = t(1);
    const { id, value_id: valueId } = (await pool.query(insert, [secretHash(live), 'live', ['Finance'], 'admin', t(-2), expiresAt, null])).rows[0];
    await pool.query(insert, [secretHash(revoked), 'revoked', ['finance'], 'admin', t(-2), null, t(-1)]);
    await pool.query(insert, [secretHash(expired), 'expired', ['finance'], 'admin', t(-2), t(-1), null]);
    const lookup = (k) => lookupClientKey(pool, k);
    assert.deepEqual(await lookup(live), { id, name: 'live', pools: ['Finance'], queues: [], audit: false, readOnly: false, valueId, expiresAt: expiresAt.toISOString() });
    assert.equal(await lookup(revoked), undefined);
    assert.equal(await lookup(expired), undefined);
    assert.equal(await lookup(newSecret('clientKey')), undefined);
  });
});

test('the channel store reads from the pool and writes only through the leader\'s checked writes', async () => {
  const reads = [];
  const writes = [];
  const pool = { query: async (sql) => { reads.push(sql); return { rows: [] }; } };
  const fenced = { query: async (sql) => { writes.push(sql); return { rows: [] }; } };
  const store = createChannelStore(pool, fenced);
  const ch = 'a'.repeat(32);
  await store.add({ channel: ch, machineId: randomUUID(), keyId: randomUUID() }, RECORD_TIMES.leaseMs);
  await store.find(ch);
  await store.ofMachine(randomUUID());
  await store.renew([ch], RECORD_TIMES.leaseMs);
  await store.renew([], RECORD_TIMES.leaseMs);
  await store.remove(ch);
  await store.removeMachine(randomUUID());
  await store.removeKey(randomUUID());
  await store.sweep();
  assert.equal(await store.find('not a channel'), undefined, 'an id out of format is not looked up');
  assert.ok(reads.every((sql) => /^\s*SELECT/.test(sql)), 'reads only select');
  assert.equal(reads.length, 2);
  assert.deepEqual(writes.map((sql) => sql.trim().split(/\s+/)[0]), ['INSERT', 'UPDATE', 'DELETE', 'DELETE', 'DELETE', 'DELETE']);
  // A replica that does not lead: the write is refused, the record is not kept, nothing is logged.
  const memory = memoryLog();
  const notLeader = { query: async () => { throw Object.assign(new Error('not the leader'), { code: 'not_leader' }); } };
  const records = createChannelRecords({ store: createChannelStore(pool, notLeader), log: memory.log });
  try {
    await assert.rejects(records.add({ channel: ch, machineId: randomUUID(), keyId: randomUUID() }), { code: 'not_leader' });
    assert.equal(records.size, 0);
    await records.tick();
    assert.equal(memory.text(), '');
  } finally {
    records.close();
  }
});

test('database: the channel store keeps a record for its lease, moves it, and deletes it by channel, machine, key or time', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool);
    const owner = async (n) => {
      const m = await pool.query("INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'finance', 'k-' || $1, 'active') RETURNING id::text", [`win-0${n}`]);
      const k = await pool.query("INSERT INTO client_keys (hash, name, pools, created_by) VALUES ($1, 'k', '{finance}', 'admin') RETURNING id::text", [String(n).repeat(64)]);
      return { machineId: m.rows[0].id, keyId: k.rows[0].id };
    };
    const one = await owner(1);
    const two = await owner(2);
    const store = createChannelStore(pool);
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(32));
    await store.add({ channel: a, ...one }, RECORD_TIMES.leaseMs);
    await store.add({ channel: b, ...one }, RECORD_TIMES.leaseMs);
    await store.add({ channel: c, ...two }, RECORD_TIMES.leaseMs);
    await store.add({ channel: d, machineId: two.machineId, keyId: one.keyId }, RECORD_TIMES.leaseMs);
    await assert.rejects(store.add({ channel: a, ...one }, RECORD_TIMES.leaseMs), { code: '23505' });
    const found = await store.find(a);
    assert.deepEqual({ ...found, leftMs: undefined }, { channel: a, ...one, leftMs: undefined });
    assert.ok(found.leftMs > RECORD_TIMES.leaseMs - 5000 && found.leftMs <= RECORD_TIMES.leaseMs, `${found.leftMs}`);
    assert.deepEqual((await store.ofMachine(one.machineId)).map((r) => r.channel).sort(), [a, b]);
    assert.equal(await store.find('e'.repeat(32)), undefined);

    // Past its lease: not found, and swept.
    await pool.query("UPDATE channels SET opened_at = now() - interval '1 hour', lease_until = now() - interval '1 second' WHERE id = $1", [b]);
    assert.equal(await store.find(b), undefined);
    assert.deepEqual((await store.ofMachine(one.machineId)).map((r) => r.channel), [a]);
    await store.renew([b], RECORD_TIMES.leaseMs);
    assert.ok(await store.find(b), 'renew moves the lease forward');
    await pool.query("UPDATE channels SET opened_at = now() - interval '1 hour', lease_until = now() - interval '1 second' WHERE id = $1", [b]);
    assert.deepEqual(await store.sweep(), [b]);
    assert.deepEqual(await store.sweep(), []);

    await store.removeKey(one.keyId);
    assert.deepEqual((await pool.query('SELECT id FROM channels ORDER BY id')).rows.map((r) => r.id), [c]);
    await store.add({ channel: a, ...one }, RECORD_TIMES.leaseMs);
    await store.remove(a);
    await store.removeMachine(two.machineId);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM channels')).rows[0].n, 0);
  });
});

test('database: a channel opened, dropped and resumed through the channels table, with no secret in it', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool);
    const a = machine();
    await pool.query("INSERT INTO machines (id, name, pool, public_key, status) VALUES ($1, $2, 'finance', $3, 'active')", [a.id, a.name, a.publicKey]);
    const keyId = (await pool.query("INSERT INTO client_keys (hash, name, pools, created_by) VALUES ($1, 'k', '{finance}', 'admin') RETURNING id::text", [secretHash(KEY)])).rows[0].id;
    await withService(async ({ worker, online }) => {
      const m = await online(a, RESUMING);
      const { w, ready } = await openResumable(worker);
      const rows = (await pool.query('SELECT * FROM channels')).rows;
      assert.deepEqual(rows.map((r) => [r.id, r.machine_id, r.client_key_id]), [[ready.channel, a.id, keyId]]);
      assert.equal(JSON.stringify(rows).includes(ready.channelSecret), false);
      w.conn.destroy();
      await within(once(m, 'held'), 3000, 'held');
      const r = await worker(KEY, `resume=${ready.channel}`);
      assert.equal((await r.ready()).channel, ready.channel);
      r.conn.close(1000, '');
      await free(m);
      const end = performance.now() + 3000;
      while ((await pool.query('SELECT count(*)::int AS n FROM channels')).rows[0].n !== 0) {
        assert.ok(performance.now() < end, 'the row deleted once the machine no longer names the channel');
        await sleep(20);
      }
    }, { rows: [a], keys: { [KEY]: { id: keyId, pools: ['finance'] } }, channels: createChannelStore(pool) });
  });
});
