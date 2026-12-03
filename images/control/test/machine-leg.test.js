// The machine leg (src/machine-leg.mjs) and the registry (src/registry.mjs): the challenge and the signed auth, the
// stored row's status, the nonce, the limits before and after authentication, liveness, the channel claim of a
// heartbeat, revocation and duplicates. The peer is the protocol's reference machine (protocol/fake-machine.mjs), or a
// raw client where a test needs a machine that misbehaves. The machines table is a stand-in in memory, except in the
// tests marked "database", which run against Postgres (RPA_CONTROL_TEST_DATABASE_URL; the control-db jobs of CI).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { CONTROL_LIMITS } from '../protocol/limits.mjs';
import { message, newChannelId, publicKeyText, signedText, signText } from '../protocol/messages.mjs';
import { encodeFrame, FrameReader, OPCODE } from '../protocol/ws.mjs';
import { FakeMachine, MachineRefusedError } from '../protocol/fake-machine.mjs';
import { migrate } from '../src/db.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { createMachineLeg, MACHINE_LEG_LIMITS } from '../src/machine-leg.mjs';
import { createMachineStore, createRegistry } from '../src/registry.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { fakePool, LOOPBACK, memoryLog, testConfig, upgradeRequest } from './service-helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const POLICY_HASH = 'c'.repeat(64);

/** A machine row and its key. */
function machine({ status = 'active', name = 'win-01', pool = 'finance' } = {}) {
  const { privateKey } = FakeMachine.generateKey();
  return { id: randomUUID(), name, pool, status, privateKey, publicKey: publicKeyText(privateKey) };
}

/** The machines table in memory: rows by id; seen collects what recordSeen wrote. */
function memoryStore(rows) {
  const seen = [];
  return {
    seen,
    async findMachine(id) {
      const m = rows.find((r) => r.id === id);
      return m && { id: m.id, name: m.name, pool: m.pool, publicKey: m.publicKey, status: m.status };
    },
    async recordSeen(batch) {
      seen.push(...batch);
    },
    async listMachines() {
      return rows.map((m) => ({ id: m.id, name: m.name, pool: m.pool, status: m.status, version: null, lastSeen: null }));
    },
  };
}

/** A service listener with the machine leg on it, at http://127.0.0.1:<port>, whose public host is that address. */
async function withLeg(fn, { rows = [], store = memoryStore(rows), limits = {}, registryOptions = {} } = {}) {
  const memory = memoryLog();
  const events = [];
  const registry = createRegistry({ store, log: memory.log, onEvent: (e) => events.push(e), ...registryOptions });
  const publicHosts = [];
  const leg = createMachineLeg({ registry, log: memory.log, publicHosts, limits });
  const listener = createListener('service', { log: memory.log, proxies: proxyList([]) });
  listener.upgrade('/v1/machine', leg.upgrade);
  listener.server.listen(0, '127.0.0.1');
  await once(listener.server, 'listening');
  const { port } = listener.server.address();
  publicHosts.push(`127.0.0.1:${port}`);
  const machines = [];
  const fake = (row, options = {}) => {
    const m = new FakeMachine({ machineId: row.id, privateKey: row.privateKey, policyHash: POLICY_HASH, ...options });
    machines.push(m);
    return m;
  };
  try {
    await fn({ base: `http://127.0.0.1:${port}`, port, registry, events, leg, store, memory, fake });
  } finally {
    for (const m of machines) m.close();
    await leg.close();
    await registry.close();
    await listener.drain(100);
    await listener.closeRemaining(100);
  }
}

/**
 * A machine leg driven by hand: frames are read with the protocol's FrameReader, pings are answered while
 * `answerPings` is true. texts holds the text messages received; closed resolves with the close frame's code and
 * reason (1006 when the connection ended without one).
 */
async function rawLeg(port) {
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(upgradeRequest('/v1/machine'));
  const reader = new FrameReader(false, 4 * 1024 * 1024);
  const leg = { socket, texts: [], pings: 0, answerPings: true, status: undefined, head: '' };
  let closeInfo;
  let waiter;
  leg.closed = new Promise((resolve) => {
    socket.on('close', () => resolve(closeInfo ?? { code: 1006, reason: '' }));
  });
  const head = new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      if (leg.status !== undefined) return feed(chunk);
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return undefined;
      leg.head = buf.subarray(0, end).toString('latin1');
      leg.status = Number(/^HTTP\/1\.1 (\d{3})/.exec(leg.head)?.[1]);
      resolve();
      if (leg.status === 101) feed(buf.subarray(end + 4));
      else leg.body = buf.subarray(end + 4).toString('utf8');
      return undefined;
    };
    socket.on('data', onData);
    socket.on('close', resolve);
  });
  socket.on('error', () => {});
  function feed(chunk) {
    for (const f of reader.push(chunk)) {
      if (f.opcode === OPCODE.text) leg.texts.push(JSON.parse(f.payload.toString('utf8')));
      else if (f.opcode === OPCODE.ping) {
        leg.pings++;
        if (leg.answerPings) socket.write(encodeFrame(OPCODE.pong, f.payload, true));
      } else if (f.opcode === OPCODE.close) {
        closeInfo = { code: f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005, reason: f.payload.subarray(2).toString('utf8') };
        socket.end();
      }
      waiter?.();
    }
  }
  leg.send = (text) => socket.write(encodeFrame(OPCODE.text, Buffer.from(text, 'utf8'), true));
  leg.sendBinary = (bytes) => socket.write(encodeFrame(OPCODE.binary, bytes, true));
  /** The n-th text message (from 0), once it has arrived. */
  leg.text = async (n = leg.texts.length, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (leg.texts.length <= n) {
      if (Date.now() > deadline || socket.destroyed) throw new Error(`no text message ${n} within ${ms} ms`);
      await new Promise((r) => {
        waiter = r;
        setTimeout(r, 20);
      });
    }
    return leg.texts[n];
  };
  await head;
  return leg;
}

/** Answers the challenge as the machine would: the signed text for this audience and nonce. */
async function authenticate(leg, row, port, { audience = `127.0.0.1:${port}` } = {}) {
  const challenge = await leg.text(0);
  assert.equal(challenge.type, 'challenge');
  const signature = signText(row.privateKey, signedText('machine', { audience, machineId: row.id, nonce: challenge.nonce }));
  leg.send(message.auth(row.id, signature));
  return { challenge, signature };
}

const heartbeat = (fields = {}) => message.heartbeat({ version: '0.3.0', mode: 'unattended', session: 'active', busy: false, policyHash: POLICY_HASH, ...fields });

/** Rejects unless the promise settles within ms. */
const within = (promise, ms, what) => Promise.race([promise, sleep(ms).then(() => { throw new Error(`${what}: not within ${ms} ms`); })]);
/** Resolves once cond() holds; fails after ms, and stops checking then (a check left running keeps the file running). */
const until = async (cond, ms, what) => {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() >= end) throw new Error(`${what}: not within ${ms} ms`);
    await sleep(10);
  }
};

/** The close code and reason a fake machine's connect() was refused with. */
async function refusedWith(promise) {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof MachineRefusedError, String(e));
    return { code: e.code, reason: e.reason, status: e.status };
  }
  throw new Error('the machine was welcomed');
}

test('the limits are the protocol constants', () => {
  assert.deepEqual(MACHINE_LEG_LIMITS, {
    authTimeoutMs: CONTROL_LIMITS.authTimeoutMs,
    pingIntervalMs: CONTROL_LIMITS.pingIntervalMs,
    offlineAfterMs: CONTROL_LIMITS.offlineAfterMs,
    duplicateProbeMs: CONTROL_LIMITS.duplicateProbeMs,
    maxMachineMessages: CONTROL_LIMITS.maxMachineMessages,
    machineMessageWindowMs: CONTROL_LIMITS.machineMessageWindowMs,
    maxUnauthenticatedPerAddress: CONTROL_LIMITS.maxUnauthenticatedPerAddress,
    maxUnauthenticatedTotal: CONTROL_LIMITS.maxUnauthenticatedTotal,
    maxPreAuthMessageBytes: CONTROL_LIMITS.maxPreAuthMessageBytes,
    maxControlMessageBytes: CONTROL_LIMITS.maxControlMessageBytes,
  });
});

test('a machine signing with its registered key is welcomed; its heartbeat is kept as declared, unknown values included', async () => {
  const row = machine();
  await withLeg(async ({ base, registry, store, fake }) => {
    const m = fake(row, { mode: 'remoteDesk', session: 'locked', features: ['next-thing'] });
    const welcome = await m.connect(base);
    assert.deepEqual({ ...welcome }, { type: 'welcome', machineId: row.id, name: 'win-01', pool: 'finance' });
    await until(() => registry.get(row.id)?.heartbeat, 3000, 'the heartbeat');
    const hb = registry.get(row.id).heartbeat;
    assert.equal(hb.mode, 'remoteDesk');
    assert.equal(hb.session, 'locked');
    assert.deepEqual(hb.features, ['next-thing']);
    assert.equal(registry.size, 1);
    await registry.flush();
    assert.deepEqual(store.seen.map((s) => [s.id, s.version]), [[row.id, '0.3.0']]);
  }, { rows: [row] });
});

test('unauthorized: a signature by another key, an unknown machine id, another audience', async () => {
  const row = machine();
  const other = machine({ name: 'win-02' });
  await withLeg(async ({ base, port, fake, registry }) => {
    const wrongKey = fake({ ...row, privateKey: other.privateKey });
    assert.deepEqual(await refusedWith(wrongKey.connect(base)), { code: 4401, reason: 'unauthorized', status: undefined });
    const unknown = fake({ ...other, id: randomUUID() });
    assert.equal((await refusedWith(unknown.connect(base))).reason, 'unauthorized');
    // The same service reached by another name: the machine signs for that name, which is not a public host.
    const elsewhere = fake(row);
    assert.equal((await refusedWith(elsewhere.connect(`http://localhost:${port}`))).reason, 'unauthorized');
    assert.equal(registry.size, 0);
  }, { rows: [row] });
});

test('a pending, revoked or released machine is refused with its code once its signature verifies, and only then', async () => {
  const rows = { pending: machine({ status: 'pending', name: 'p' }), revoked: machine({ status: 'revoked', name: 'r' }), released: machine({ status: 'released', name: 'x' }) };
  await withLeg(async ({ base, fake, registry }) => {
    assert.deepEqual(await refusedWith(fake(rows.pending).connect(base)), { code: 4403, reason: 'machine_pending', status: undefined });
    assert.deepEqual(await refusedWith(fake(rows.revoked).connect(base)), { code: 4410, reason: 'machine_revoked', status: undefined });
    assert.deepEqual(await refusedWith(fake(rows.released).connect(base)), { code: 4404, reason: 'machine_released', status: undefined });
    const impostor = fake({ ...rows.revoked, privateKey: machine().privateKey });
    assert.equal((await refusedWith(impostor.connect(base))).reason, 'unauthorized', 'without the key nobody learns the status');
    assert.equal(registry.size, 0);
  }, { rows: Object.values(rows) });
});

test('a nonce is accepted once: a captured auth fails on a new connection, and a second auth (malleated) closes the leg', async () => {
  const row = machine();
  await withLeg(async ({ port, registry }) => {
    const first = await rawLeg(port);
    const { signature } = await authenticate(first, row, port);
    assert.equal((await first.text(1)).type, 'welcome');

    // The same auth on a new connection: that connection's challenge has another nonce.
    const replay = await rawLeg(port);
    await replay.text(0);
    replay.send(message.auth(row.id, signature));
    assert.deepEqual(await within(replay.closed, 3000, 'the replay'), { code: 4401, reason: 'unauthorized' });

    // (r, n - s) is a second valid signature of the same text; it is not a second auth.
    const N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
    const raw = Buffer.from(signature, 'base64url');
    const s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
    const malleated = Buffer.concat([raw.subarray(0, 32), Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex')]).toString('base64url');
    first.send(message.auth(row.id, malleated));
    assert.deepEqual(await within(first.closed, 3000, 'the second auth'), { code: 4400, reason: 'invalid_message' });
    assert.equal(first.texts.filter((t) => t.type === 'welcome').length, 1);
    assert.equal(registry.size, 0);
  }, { rows: [row] });
});

test('no auth within the time to authenticate closes with auth_timeout', async () => {
  await withLeg(async ({ port }) => {
    const leg = await rawLeg(port);
    const t0 = Date.now();
    assert.equal((await leg.text(0)).type, 'challenge');
    assert.deepEqual(await within(leg.closed, 3000, 'the close'), { code: 4408, reason: 'auth_timeout' });
    assert.ok(Date.now() - t0 >= 180, 'not before the time');
  }, { limits: { authTimeoutMs: 200 } });
});

test('unauthenticated sockets: the 65th from one address, or one over the total, is refused with 429 and Retry-After', async () => {
  const row = machine();
  await withLeg(async ({ port }) => {
    const open = [];
    for (let i = 0; i < CONTROL_LIMITS.maxUnauthenticatedPerAddress; i++) open.push(await rawLeg(port));
    assert.ok(open.every((l) => l.status === 101));
    const over = await rawLeg(port);
    assert.equal(over.status, 429);
    assert.match(over.head, /\r\nRetry-After: 1(\r\n|$)/);
    assert.match(over.head, /\r\nCache-Control: no-store(\r\n|$)/);
    assert.equal(JSON.parse(over.body).error, 'too_many_connections');
    // An authenticated one no longer counts.
    await authenticate(open[0], row, port);
    assert.equal((await open[0].text(1)).type, 'welcome');
    assert.equal((await rawLeg(port)).status, 101);
    for (const l of open) l.socket.destroy();
  }, { rows: [row] });

  await withLeg(async ({ port }) => {
    assert.equal((await rawLeg(port)).status, 101);
    assert.equal((await rawLeg(port)).status, 101);
    const over = await rawLeg(port);
    assert.equal(over.status, 429);
    assert.equal(JSON.parse(over.body).error, 'too_many_connections');
  }, { limits: { maxUnauthenticatedTotal: 2 } });
});

test('size: a message over 4 KiB before the welcome closes the leg, and a control message over 1 MiB after it', async () => {
  const row = machine();
  await withLeg(async ({ port }) => {
    const before = await rawLeg(port);
    await before.text(0);
    before.send(JSON.stringify({ type: 'auth', pad: 'a'.repeat(CONTROL_LIMITS.maxPreAuthMessageBytes) }));
    assert.equal((await within(before.closed, 3000, 'the close')).code, 1009);

    const after = await rawLeg(port);
    await authenticate(after, row, port);
    assert.equal((await after.text(1)).type, 'welcome');
    after.send(heartbeat());
    // After the welcome the limit is 1 MiB: a larger message of a type this version does not know is taken and ignored.
    after.send(JSON.stringify({ type: 'later', pad: 'a'.repeat(2 * CONTROL_LIMITS.maxPreAuthMessageBytes) }));
    await sleep(150);
    assert.equal(after.socket.destroyed, false, 'over 4 KiB after the welcome is taken');
    after.send(' '.repeat(CONTROL_LIMITS.maxControlMessageBytes + 1));
    assert.equal((await within(after.closed, 3000, 'the close')).code, 1009);
  }, { rows: [row] });
});

test('before the welcome only one auth is taken: a heartbeat or a binary message closes with invalid_message', async () => {
  await withLeg(async ({ port }) => {
    const hb = await rawLeg(port);
    await hb.text(0);
    hb.send(heartbeat());
    assert.deepEqual(await within(hb.closed, 3000, 'the close'), { code: 4400, reason: 'invalid_message' });
    const binary = await rawLeg(port);
    await binary.text(0);
    binary.sendBinary(Buffer.from('{}'));
    assert.deepEqual(await within(binary.closed, 3000, 'the close'), { code: 4400, reason: 'invalid_message' });
  });
});

test('the 31st control message within the window closes the leg with rate_limited', async () => {
  const row = machine();
  await withLeg(async ({ port }) => {
    const leg = await rawLeg(port);
    await authenticate(leg, row, port);
    assert.equal((await leg.text(1)).type, 'welcome');
    for (let i = 0; i < CONTROL_LIMITS.maxMachineMessages; i++) leg.send(heartbeat());
    await sleep(200);
    assert.equal(leg.socket.destroyed, false, `${CONTROL_LIMITS.maxMachineMessages} messages are allowed`);
    leg.send(heartbeat());
    assert.deepEqual(await within(leg.closed, 3000, 'the close'), { code: 4429, reason: 'rate_limited' });
  }, { rows: [row] });
});

test('liveness: the service pings the leg, and a machine without a heartbeat for the offline time is closed', async () => {
  const row = machine();
  await withLeg(async ({ port, registry }) => {
    const leg = await rawLeg(port);
    await authenticate(leg, row, port);
    assert.equal((await leg.text(1)).type, 'welcome');
    leg.send(heartbeat());
    await sleep(150);
    assert.ok(registry.get(row.id), 'connected');
    const closed = await within(leg.closed, 3000, 'the close');
    assert.equal(closed.code, 1001);
    assert.ok(leg.pings >= 1, 'pinged while connected');
    assert.equal(registry.get(row.id), undefined);
  }, { rows: [row], limits: { offlineAfterMs: 400, pingIntervalMs: 100 } });
});

test('a heartbeat naming a channel the service did not open for that machine closes the leg with invalid_message', async () => {
  const row = machine();
  await withLeg(async ({ port, registry }) => {
    const leg = await rawLeg(port);
    await authenticate(leg, row, port);
    assert.equal((await leg.text(1)).type, 'welcome');
    const opened = newChannelId();
    leg.send(heartbeat());
    await until(() => registry.get(row.id)?.heartbeat, 3000, 'the heartbeat');
    registry.get(row.id).openedChannels.add(opened);
    leg.send(heartbeat({ busy: true, channel: opened }));
    await sleep(100);
    assert.equal(registry.get(row.id).heartbeat.channel, opened, 'a channel it opened counts');
    leg.send(heartbeat({ busy: true, channel: newChannelId() }));
    assert.deepEqual(await within(leg.closed, 3000, 'the close'), { code: 4400, reason: 'invalid_message' });
  }, { rows: [row] });
});

test('revocation sends revoked and drops the leg; release closes it with machine_released', async () => {
  const row = machine();
  const second = machine({ name: 'win-02' });
  await withLeg(async ({ base, registry, fake }) => {
    const m = fake(row);
    await m.connect(base);
    const revoked = once(m, 'revoked');
    assert.equal(await registry.dropMachine(row.id, 'machine_revoked'), true);
    await within(revoked, 3000, 'revoked');
    assert.equal(registry.get(row.id), undefined);

    const r = fake(second);
    await r.connect(base);
    const closed = once(r, 'close');
    assert.equal(await registry.dropMachine(second.id, 'machine_released'), true);
    const [info] = await within(closed, 3000, 'the close');
    assert.deepEqual([info.code, info.reason], [4404, 'machine_released']);
    assert.equal(await registry.dropMachine(second.id, 'machine_released'), false, 'no leg left');
  }, { rows: [row, second] });
});

test('a machine revoked while its sign-in waits is not welcomed: the leg ends as the stored status says', async () => {
  const row = machine();
  await withLeg(async ({ port, registry }) => {
    // A live leg whose ping is answered only when the test says so, so the sign-in below waits in its duplicate probe.
    let answer;
    const probed = new Promise((resolve) => {
      const standIn = { send() {}, end() {}, probe: () => new Promise((r) => { answer = r; resolve(); }) };
      registry.attach({ machineId: row.id, name: row.name, pool: row.pool, leg: standIn }, registry.dropCount(row.id));
    });
    const leg = await rawLeg(port);
    await authenticate(leg, row, port);
    await within(probed, 3000, 'the probe');
    // An admin revokes it: the status is written, then the machine is dropped.
    row.status = 'revoked';
    assert.equal(await registry.dropMachine(row.id, 'machine_revoked'), true);
    answer(false);
    assert.deepEqual(await within(leg.closed, 3000, 'the close'), { code: 4410, reason: 'machine_revoked' });
    assert.equal(leg.texts.some((t) => t.type === 'welcome'), false, 'no welcome');
    assert.equal(registry.get(row.id), undefined, 'no leg held');
  }, { rows: [row] });
});

test('a machine revoked while its row lookup is pending is not welcomed, even when the lookup returns the row as it was', async () => {
  const row = machine();
  const base = memoryStore([row]);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let asked;
  const lookupStarted = new Promise((resolve) => { asked = resolve; });
  let first = true;
  const store = {
    ...base,
    async findMachine(id) {
      const stale = await base.findMachine(id);
      if (first) {
        first = false;
        asked();
        await gate;
      }
      return stale;
    },
  };
  await withLeg(async ({ port, registry }) => {
    const leg = await rawLeg(port);
    await authenticate(leg, row, port);
    await within(lookupStarted, 3000, 'the lookup');
    // An admin revokes the machine now: the status is written and the machine dropped (no leg yet), then the lookup returns its old row.
    row.status = 'revoked';
    assert.equal(await registry.dropMachine(row.id, 'machine_revoked'), false);
    release();
    assert.deepEqual(await within(leg.closed, 3000, 'the close'), { code: 4410, reason: 'machine_revoked' });
    assert.equal(leg.texts.some((t) => t.type === 'welcome'), false, 'no welcome');
    assert.equal(registry.get(row.id), undefined, 'no leg held');
  }, { rows: [row], store });
});

test('a second connection for a connected machine id: closed with machine_duplicate while the first answers its ping', async () => {
  const row = machine();
  await withLeg(async ({ base, registry, events, fake }) => {
    const first = fake(row);
    await first.connect(base);
    const leg = registry.get(row.id).leg;
    assert.deepEqual(await refusedWith(fake(row).connect(base)), { code: 4409, reason: 'machine_duplicate', status: undefined });
    assert.deepEqual(events, [{ type: 'machine.duplicate', machineId: row.id, name: row.name, pool: row.pool }]);
    assert.equal(registry.get(row.id).leg, leg, 'the first stays');
  }, { rows: [row], limits: { duplicateProbeMs: 1000 } });
});

test('a second connection for a connected machine id replaces the first when the first does not answer its ping', async () => {
  const row = machine();
  await withLeg(async ({ base, port, registry, events, fake }) => {
    const first = await rawLeg(port);
    await authenticate(first, row, port);
    assert.equal((await first.text(1)).type, 'welcome');
    first.answerPings = false;
    const t0 = Date.now();
    await fake(row).connect(base);
    assert.ok(Date.now() - t0 >= 250, 'after the probe time');
    assert.equal((await within(first.closed, 3000, 'the first closed')).reason, 'machine_duplicate');
    assert.ok(registry.get(row.id));
    assert.deepEqual(events, []);
  }, { rows: [row], limits: { duplicateProbeMs: 300 } });
});

test('list(): every stored machine with online, busy and last seen; a machine without a leg is offline', async () => {
  const row = machine();
  const idle = machine({ name: 'win-02' });
  await withLeg(async ({ base, registry, fake }) => {
    const m = fake(row);
    m.runner.holdRun();
    await m.connect(base);
    await until(() => registry.get(row.id)?.heartbeat, 3000, 'the heartbeat');
    const list = await registry.list();
    const byName = Object.fromEntries(list.map((x) => [x.name, x]));
    assert.equal(byName['win-01'].online, true);
    assert.equal(byName['win-01'].busy, true);
    assert.match(byName['win-01'].lastSeen, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.deepEqual([byName['win-02'].online, byName['win-02'].busy, byName['win-02'].lastSeen], [false, false, null]);
  }, { rows: [row, idle] });
});

test('the service listener serves the machine leg: an upgrade to /v1/machine gets a challenge', async () => {
  const control = createControl({ config: testConfig(), pool: fakePool(), log: memoryLog().log });
  await control.listen(LOOPBACK);
  try {
    const leg = await rawLeg(Number(new URL(control.address('service')).port));
    assert.equal(leg.status, 101);
    assert.match(leg.head, /\r\nCache-Control: no-store(\r\n|$)/);
    const challenge = await leg.text(0);
    assert.equal(challenge.type, 'challenge');
    assert.equal(challenge.protocol, 'rpa-control/1');
    assert.match(challenge.nonce, /^[0-9a-f]{64}$/);
    assert.equal(typeof control.registry.list, 'function');
    leg.socket.destroy();
  } finally {
    await control.close(100);
  }
});

// ---- database

test('database: the stored row decides who is welcomed, and heartbeats reach last_seen in one batch', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool);
    const active = machine();
    const pending = machine({ status: 'pending', name: 'win-02' });
    for (const m of [active, pending]) {
      await pool.query('INSERT INTO machines (id, name, pool, public_key, status) VALUES ($1, $2, $3, $4, $5)', [m.id, m.name, m.pool, m.publicKey, m.status]);
    }
    const store = createMachineStore(pool);
    assert.equal(await store.findMachine('not-a-stored-id'), undefined);
    await withLeg(async ({ base, registry, fake }) => {
      const m = fake(active);
      await m.connect(base);
      assert.equal((await refusedWith(fake(pending).connect(base))).reason, 'machine_pending');
      await until(() => registry.get(active.id)?.heartbeat, 3000, 'the heartbeat');
      await registry.flush();
      const r = await pool.query('SELECT name, version, last_seen FROM machines ORDER BY name');
      assert.equal(r.rows[0].version, '0.3.0');
      assert.ok(r.rows[0].last_seen instanceof Date);
      assert.equal(r.rows[1].last_seen, null);
      const list = await registry.list();
      assert.deepEqual(list.map((x) => [x.name, x.status, x.online]), [['win-01', 'active', true], ['win-02', 'pending', false]]);
    }, { store });
  });
});
