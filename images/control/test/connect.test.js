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
import { joinChannel, MAX_PONG_BACKLOG_BYTES, relayFrames } from '../src/channels.mjs';
import { migrate } from '../src/db.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { createMachineLeg } from '../src/machine-leg.mjs';
import { createRegistry } from '../src/registry.mjs';
import { createControl } from '../src/server.mjs';
import { lookupClientKey } from '../src/secrets.mjs';
import { createWorkerLeg, WORKER_LEG_LIMITS } from '../src/worker-leg.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { fakePool, LOOPBACK, memoryLog, testConfig } from './service-helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (promise, ms, what) => Promise.race([promise, sleep(ms).then(() => { throw new Error(`${what}: not within ${ms} ms`); })]);
/** Resolves once cond() holds, checked every 5 ms; fails after ms. */
const until = (cond, ms, what) => within((async () => { while (!cond()) await sleep(5); })(), ms, what);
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
 * The service listener with the machine leg, the worker leg and the data channels, at http://127.0.0.1:<port> (its
 * public host). keys: client keys and their scope ({ pools }).
 */
async function withService(fn, { rows = [], keys = {}, requirePolicy = false, limits = {}, poolGate } = {}) {
  const memory = memoryLog();
  const registry = createRegistry({ store: memoryStore(rows, poolGate), log: memory.log });
  const publicHosts = [];
  const machineLeg = createMachineLeg({ registry, log: memory.log, publicHosts });
  const lookups = [];
  const lookupClientKey = async (presented) => {
    lookups.push(presented);
    const k = keys[presented];
    return k && { id: k.id ?? `key-${Object.keys(keys).indexOf(presented)}`, pools: k.pools, queues: [] };
  };
  const workerLeg = createWorkerLeg({ registry, log: memory.log, publicHosts, requirePolicy, lookupClientKey, limits });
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
    await within((async () => { while (!registry.get(row.id)?.heartbeat) await sleep(5); })(), 3000, 'the first heartbeat');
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
      await within((async () => { while (w.texts.length === 0) { if (w.conn.closed) throw new Error('closed before ready'); await sleep(5); } })(), ms, 'ready');
      return JSON.parse(w.texts[0]);
    };
    /** One JSON-RPC call through the pass-through. */
    w.call = async (id, method, params = {}) => {
      const before = w.texts.length;
      w.conn.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      await within((async () => { while (w.texts.length === before) await sleep(5); })(), 3000, 'the answer');
      return JSON.parse(w.texts[before]);
    };
    return w;
  };
  try {
    await fn({ base, port, registry, workerLeg, online, worker, lookups, memory });
  } finally {
    for (const w of workers) w.conn.destroy();
    for (const m of machines) m.close();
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
  pool.rows = [{ id: 'k1', name: 'team-a', hash: secretHash(key), pools: ['finance'], queues: ['q'] }];
  assert.deepEqual(await lookup(key), { id: 'k1', name: 'team-a', pools: ['finance'], queues: ['q'] });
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

test('after the key: resume is refused, the policy hash when required, the scope (names without ASCII case)', async () => {
  const fin = machine();
  const hr = machine({ name: 'hr-01', pool: 'hr' });
  await withService(async ({ worker, online }) => {
    assert.equal((await worker(KEY, `resume=${'0'.repeat(32)}`, { 'X-RPA-Policy-Hash': POLICY_HASH })).error, 'invalid_message');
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
    await within((async () => { while (opens.length === 0) await sleep(5); })(), 3000, 'an open');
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
    await within((async () => { while (registry.get(a.id).channel !== undefined) await sleep(5); })(), 3000, 'the end of the channel');
    conn.destroy();
    // The machine's last heartbeat, from before the open, still says free: it is stale.
    const second = await worker(KEY, 'pool=finance');
    await sleep(150);
    assert.equal(m.opens.length, 1, 'no open before the machine has said it is free again');
    registry.heartbeat(a.id, { version: '0.3.0', busy: false });
    await within((async () => { while (m.opens.length < 2) await sleep(5); })(), 3000, 'the second open');
    second.conn.destroy();
  }, { rows: [a], keys: { [KEY]: { pools: ['finance'] } } });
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
      await within((async () => { while (Buffer.concat(got).length < minBytes) await sleep(5); })(), 3000, 'the frames');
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
  assert.deepEqual(ended, [{ runnerBusy: false, by: 'machine' }]);
  workerClient.destroy();
  machineClient.destroy();
});

test('a worker closing with 4423 is told to the caller as runner_busy', async () => {
  const [[workerClient, workerEnd], [machineClient, machineEnd]] = await socketPairs(2);
  const ended = [];
  joinChannel({ worker: workerEnd, machine: machineEnd, ready: '{"type":"ready"}', onEnd: (info) => ended.push(info) });
  const close = Buffer.from([0x11, 0x47]); // 4423
  workerClient.write(encodeFrame(OPCODE.close, Buffer.concat([close, Buffer.from('runner_busy')]), true));
  await within((async () => { while (ended.length === 0) await sleep(5); })(), 3000, 'the end');
  assert.deepEqual(ended, [{ runnerBusy: true, by: 'worker' }]);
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
  await within((async () => { while (breaches.length === 0) await sleep(5); })(), 3000, 'the refusal');
  assert.deepEqual(breaches, [1009]);

  const [[from2, fromEnd2], [to2, toEnd2]] = await socketPairs(2);
  const breaches2 = [];
  relayFrames(fromEnd2, toEnd2, { onControl: () => {}, onBreach: (code) => breaches2.push(code) });
  from2.write(encodeFrame(OPCODE.text, Buffer.from('x'), false));
  await within((async () => { while (breaches2.length === 0) await sleep(5); })(), 3000, 'the refusal');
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
    await sleep(100); // the key is looked up; the pool lookup is held open
    assert.equal(workerLeg.endKey('k-leaked'), 0, 'nothing waits yet');
    release();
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
    const insert = 'INSERT INTO client_keys (hash, name, pools, created_by, created_at, expires_at, revoked_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::text';
    const t = (h) => new Date(Date.now() + h * 3600_000);
    const id = (await pool.query(insert, [secretHash(live), 'live', ['Finance'], 'admin', t(-2), t(1), null])).rows[0].id;
    await pool.query(insert, [secretHash(revoked), 'revoked', ['finance'], 'admin', t(-2), null, t(-1)]);
    await pool.query(insert, [secretHash(expired), 'expired', ['finance'], 'admin', t(-2), t(-1), null]);
    const lookup = (k) => lookupClientKey(pool, k);
    assert.deepEqual(await lookup(live), { id, name: 'live', pools: ['Finance'], queues: [] });
    assert.equal(await lookup(revoked), undefined);
    assert.equal(await lookup(expired), undefined);
    assert.equal(await lookup(newSecret('clientKey')), undefined);
  });
});
