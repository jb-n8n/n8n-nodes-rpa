// The fake machine (protocol/fake-machine.mjs) against a stand-in for RPA Control's service listener: it answers the
// one challenge with its key, sends heartbeats, opens a data channel on `open` with a signature the service checks,
// runs an in-process runner over it that refuses a second run as busy, follows the order-of-messages rules, and
// reconnects or stops as the reconnect table says. node:test, no dependencies.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { CONTROL_PATHS } from '../protocol/limits.mjs';
import {
  audienceOf, message, newChannelId, newNonce, newSecret, parseDataRequest, parseEnrollRequest, parseMachineMessage, secretHash,
  signedText, verifySignature,
} from '../protocol/messages.mjs';
import { acceptUpgrade, refuseUpgrade } from '../protocol/ws.mjs';
import { FakeMachine, InProcessRunner } from '../protocol/fake-machine.mjs';

const MACHINE_ID = 'f3c1a8e0-5b7d-4c2e-9a61-0d4e8b2f7c39';
const POLICY_HASH = 'd'.repeat(64);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The service side, as much as these tests need. `auto`: each machine leg gets a challenge, its auth is checked
 * against the registered key, and it gets a welcome; without it a test drives `legs` itself. `refuse(n)`: an HTTP
 * refusal { status, body, headers } for the n-th machine leg, or undefined to accept it. Data channels are checked
 * against the open's nonce.
 */
async function startService({ publicKey, auto = true, refuse = () => undefined }) {
  const s = { heartbeats: [], authTexts: [], legs: [], machine: undefined, channels: new Map(), data: [], refused: [], legCount: 0, dataUpgrades: 0 };
  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const sockets = new Set();
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket);
    const path = req.url ?? '';
    if (path === CONTROL_PATHS.machine) {
      const refusal = refuse(s.legCount++);
      if (refusal) {
        refuseUpgrade(socket, refusal.status, refusal.body ?? '', refusal.headers ?? {});
        return;
      }
      const conn = acceptUpgrade(req, socket, head, { maxMessageBytes: 4096 });
      s.legs.push(conn);
      conn.closes = [];
      conn.on('close', (info) => conn.closes.push(info));
      if (!auto) return;
      const nonce = newNonce();
      let authenticated = false;
      conn.sendText(message.challenge(nonce));
      conn.on('text', (text) => {
        const m = parseMachineMessage(text, { authenticated });
        if (m.type === 'auth') {
          const signed = signedText('machine', { audience: audienceOf(s.url), machineId: m.machineId, nonce });
          s.authTexts.push(signed);
          if (m.machineId !== MACHINE_ID || !verifySignature(publicKey, signed, m.signature)) {
            s.refused.push('auth');
            conn.close(4401, 'unauthorized');
            return;
          }
          authenticated = true;
          s.machine = conn;
          conn.sendText(message.welcome({ machineId: MACHINE_ID, name: 'BOTPC-01', pool: 'finance' }));
        } else {
          s.heartbeats.push(m);
        }
      });
      return;
    }
    s.dataUpgrades++;
    let request;
    try {
      request = parseDataRequest(path, req.headers);
    } catch {
      refuseUpgrade(socket, 401);
      return;
    }
    const pending = s.channels.get(request.channel);
    const signed = pending && signedText('data', { audience: audienceOf(s.url), machineId: request.machineId, channel: request.channel, nonce: pending.nonce });
    if (!pending || request.machineId !== MACHINE_ID || !verifySignature(publicKey, signed, request.signature)) {
      s.refused.push('data');
      refuseUpgrade(socket, 401);
      return;
    }
    s.channels.delete(request.channel);
    const conn = acceptUpgrade(req, socket, head, { maxMessageBytes: 72 * 1024 * 1024 });
    s.data.push(conn);
    pending.resolve(conn);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  s.url = `http://127.0.0.1:${server.address().port}`;
  /** Sends `open` on `leg` and resolves with the service side of the data channel once the machine has opened it. */
  s.open = (leg = s.machine) => {
    const channel = newChannelId();
    const nonce = newNonce();
    const opened = new Promise((resolve) => s.channels.set(channel, { nonce, resolve }));
    leg.sendText(message.open(channel, nonce));
    return opened.then((conn) => ({ channel, conn }));
  };
  s.close = () => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close(() => resolve());
  });
  return s;
}

/** One JSON-RPC call over the service side of a data channel. */
function call(conn, id, method, params) {
  return new Promise((resolve) => {
    const onText = (text) => {
      const reply = JSON.parse(text);
      if (reply.id !== id) return;
      conn.off('text', onText);
      resolve(reply);
    };
    conn.on('text', onText);
    conn.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
}

const until = async (check, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(5);
  return check();
};

const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(opts = {}, serviceOpts = {}) {
  const machine = new FakeMachine({ machineId: MACHINE_ID, policyHash: POLICY_HASH, minHeartbeatGapMs: 0, ...opts });
  const service = await startService({ publicKey: opts.registeredKey ?? machine.publicKey, ...serviceOpts });
  cleanup.push(() => service.close(), () => machine.close());
  return { machine, service };
}

/** A machine whose leg the test drives: it resolves with the leg once the machine has connected. */
async function manual(opts = {}) {
  const { machine, service } = await setup(opts, { auto: false });
  const connected = machine.connect(service.url).catch((e) => e);
  assert.ok(await until(() => service.legs.length === 1));
  const leg = service.legs[0];
  const texts = [];
  leg.on('text', (t) => texts.push(JSON.parse(t)));
  return { machine, service, leg, texts, connected };
}

/** Challenge, the machine's auth, and a welcome for it. */
async function welcome(leg, texts, machineId = MACHINE_ID) {
  leg.sendText(message.challenge(newNonce()));
  assert.ok(await until(() => texts.some((t) => t.type === 'auth')));
  leg.sendText(message.welcome({ machineId, name: 'BOTPC-01', pool: 'finance' }));
}

test('answers the challenge with a signature the registered key verifies, for the host it dialled', async () => {
  const { machine, service } = await setup();
  const welcomed = await machine.connect(service.url);
  assert.deepEqual(welcomed, { type: 'welcome', machineId: MACHINE_ID, name: 'BOTPC-01', pool: 'finance' });
  assert.equal(service.authTexts.length, 1);
  const port = new URL(service.url).port;
  assert.match(service.authTexts[0], new RegExp(`^rpa-control/1\nmachine\n127\\.0\\.0\\.1:${port}\n${MACHINE_ID}\n[0-9a-f]{64}$`));
  assert.deepEqual(service.refused, []);
});

test('the audience is the host, lowercase, with the port only when it is not 443', () => {
  assert.equal(audienceOf('https://RPA.Example.com'), 'rpa.example.com');
  assert.equal(audienceOf('https://rpa.example.com:443/x'), 'rpa.example.com');
  assert.equal(audienceOf('wss://rpa.example.com:8443'), 'rpa.example.com:8443');
  assert.equal(audienceOf('http://rpa.example.com'), 'rpa.example.com:80');
});

test('a machine whose key is not the registered one is refused', async () => {
  const other = FakeMachine.generateKey();
  const { machine, service } = await setup({ registeredKey: new FakeMachine({ machineId: MACHINE_ID, privateKey: other.privateKey }).publicKey });
  await assert.rejects(machine.connect(service.url), (e) => e.code === 4401 && e.reason === 'unauthorized');
  assert.deepEqual(service.refused, ['auth']);
});

test('sends a heartbeat at once after the welcome and then every interval', async () => {
  const { machine, service } = await setup({ heartbeatMs: 30, version: '0.3.0-beta.1', mode: 'signedIn', session: 'active', features: ['later-thing'] });
  await machine.connect(service.url);
  assert.ok(await until(() => service.heartbeats.length >= 3), 'three heartbeats');
  for (const hb of service.heartbeats) {
    assert.deepEqual(hb, {
      type: 'heartbeat', version: '0.3.0-beta.1', protocol: 'rpa-control/1', mode: 'signedIn', session: 'active', busy: false, policyHash: POLICY_HASH, features: ['later-thing'],
    });
  }
  assert.equal(machine.heartbeats, service.heartbeats.length);
});

test('changes in quick succession give one heartbeat after the gap, not one each', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, minHeartbeatGapMs: 300 });
  await machine.connect(service.url);
  assert.ok(await until(() => service.heartbeats.length === 1));
  for (let i = 0; i < 10; i++) {
    machine.runner.holdRun(`r${i}`);
    machine.runner.endRun();
  }
  machine.runner.holdRun('last');
  await sleep(150);
  assert.equal(service.heartbeats.length, 1, 'none within the gap');
  assert.ok(await until(() => service.heartbeats.length === 2));
  await sleep(400);
  assert.equal(service.heartbeats.length, 2);
  assert.equal(service.heartbeats[1].busy, true);
});

test('opens the data channel on open; a second run is refused as busy until the first ends', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000 });
  await machine.connect(service.url);
  const { channel, conn } = await service.open();
  assert.deepEqual(service.refused, []);
  assert.equal((await call(conn, 1, 'hello', {})).result.protocol, 1);
  assert.deepEqual((await call(conn, 2, 'run.begin', { runId: 'r1', leaseMs: 60_000 })).result, { exportDir: 'C:\\RPA\\export\\r1' });
  assert.ok(await until(() => service.heartbeats.some((h) => h.busy && h.channel === channel)), 'a heartbeat says busy, with the channel');
  const busy = await call(conn, 3, 'run.begin', { runId: 'r2', leaseMs: 60_000 });
  assert.deepEqual(busy.error, { code: -32001, message: 'runner_busy: another run holds the lock', data: { name: 'runner_busy' } });
  // The run's own id is busy too, as the real runner answers.
  assert.equal((await call(conn, 4, 'run.begin', { runId: 'r1', leaseMs: 60_000 })).error.code, -32001);
  assert.deepEqual((await call(conn, 5, 'run.end', { runId: 'r1' })).result, {});
  assert.ok((await call(conn, 6, 'run.begin', { runId: 'r2', leaseMs: 60_000 })).result);
  assert.deepEqual(machine.runner.requests.map((r) => r.method), ['hello', 'run.begin', 'run.begin', 'run.begin', 'run.end', 'run.begin']);
});

test('a run ends when its data channel closes, and the machine says it is free', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000 });
  await machine.connect(service.url);
  const { conn } = await service.open();
  await call(conn, 1, 'run.begin', { runId: 'r1', leaseMs: 60_000 });
  assert.equal(machine.runner.holding, true);
  conn.close(1000, '');
  assert.ok(await until(() => machine.channel === undefined && !machine.runner.holding), 'no channel, no run');
  assert.ok(await until(() => service.heartbeats.at(-1).busy === false && service.heartbeats.at(-1).channel === undefined));
  // The machine takes the next open.
  const next = await service.open();
  assert.ok((await call(next.conn, 1, 'run.begin', { runId: 'r2', leaseMs: 60_000 })).result);
});

test('every data channel closes with the machine leg', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000 });
  await machine.connect(service.url);
  const { conn } = await service.open();
  await call(conn, 1, 'run.begin', { runId: 'r1', leaseMs: 60_000 });
  const dataClosed = once(conn, 'close');
  service.machine.close(1012, 'not_leader');
  await dataClosed;
  assert.ok(await until(() => !machine.runner.holding && machine.channel === undefined));
});

test('a runner told to be busy refuses every run, and says so in its heartbeat', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, runner: new InProcessRunner({ busy: true }) });
  await machine.connect(service.url);
  assert.ok(await until(() => service.heartbeats.length > 0), 'a heartbeat');
  assert.equal(service.heartbeats[0].busy, true);
  const { conn } = await service.open();
  assert.equal((await call(conn, 1, 'run.begin', { runId: 'r1', leaseMs: 60_000 })).error.code, -32001);
});

test('a data channel signed for another nonce is refused', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000 });
  await machine.connect(service.url);
  // The machine signs the nonce of the open it got; the service expects another one for this channel.
  const channel = newChannelId();
  service.channels.set(channel, { nonce: newNonce(), resolve: () => assert.fail('opened') });
  service.machine.sendText(message.open(channel, newNonce()));
  assert.ok(await until(() => service.refused.includes('data')), 'refused');
});

test('makes an enrollment body whose proofs verify, also for a new key signed by the current one', () => {
  const current = FakeMachine.generateKey();
  const machine = new FakeMachine();
  const token = newSecret('enrollmentToken');
  const baseUrl = 'https://rpa.example.com';
  const body = parseEnrollRequest(machine.enrollBody({ baseUrl, token, name: 'BOTPC-01', currentKey: current.privateKey }));
  const fields = { audience: 'rpa.example.com', name: 'BOTPC-01', publicKey: machine.publicKey, tokenHash: secretHash(token) };
  assert.equal(body.publicKey, machine.publicKey);
  assert.equal(verifySignature(machine.publicKey, signedText('enroll', fields), body.proof), true);
  assert.equal(verifySignature(machine.publicKey, signedText('enroll', { ...fields, audience: 'rpa.example.net' }), body.proof), false);
  const currentKey = new FakeMachine({ privateKey: current.privateKey }).publicKey;
  assert.equal(verifySignature(currentKey, signedText('enroll-current-key', fields), body.currentKeyProof), true);
  assert.equal(verifySignature(currentKey, signedText('enroll', fields), body.currentKeyProof), false);
  assert.equal(Object.hasOwn(parseEnrollRequest(machine.enrollBody({ baseUrl, token, name: 'BOTPC-01' })), 'currentKeyProof'), false);
});

// ---- the order of messages

test('a welcome before the challenge is ignored; the auth and welcome that follow count', async () => {
  const { machine, leg, texts, connected } = await manual();
  leg.sendText(message.welcome({ machineId: MACHINE_ID, name: 'BOTPC-01', pool: 'finance' }));
  await sleep(50);
  assert.equal(machine.connected, false);
  await welcome(leg, texts);
  assert.deepEqual((await connected).type, 'welcome');
  assert.equal(machine.connected, true);
});

test('a second challenge closes the leg', async () => {
  const { leg, connected } = await manual();
  leg.sendText(message.challenge(newNonce()));
  leg.sendText(message.challenge(newNonce()));
  const e = await connected;
  assert.equal(e.code, 4400);
  assert.equal(e.reason, 'invalid_message');
});

test('a challenge after the welcome closes the leg', async () => {
  const { machine, leg, texts } = await manual();
  await welcome(leg, texts);
  assert.ok(await until(() => machine.connected));
  const closed = once(machine, 'close');
  leg.sendText(message.challenge(newNonce()));
  assert.deepEqual((await closed)[0], { code: 4400, reason: 'invalid_message' });
});

test('a welcome for another machine id closes the leg; a second welcome is ignored', async () => {
  const other = await manual();
  await welcome(other.leg, other.texts, 'another-machine');
  assert.equal((await other.connected).code, 4400);

  const { machine, leg, texts } = await manual();
  await welcome(leg, texts);
  assert.ok(await until(() => machine.connected));
  leg.sendText(message.welcome({ machineId: 'another-machine', name: 'OTHER', pool: 'x' }));
  await sleep(50);
  assert.equal(machine.connected, true);
  assert.deepEqual(leg.closes, []);
});

test('an open before the welcome, or while a channel is held, is ignored; a resume is ignored in version 1', async () => {
  const { machine, service, leg, texts } = await manual({ heartbeatMs: 60_000 });
  leg.sendText(message.challenge(newNonce()));
  assert.ok(await until(() => texts.some((t) => t.type === 'auth')));
  leg.sendText(message.open(newChannelId(), newNonce()));
  await sleep(50);
  assert.equal(service.dataUpgrades, 0, 'no data channel before the welcome');
  leg.sendText(message.welcome({ machineId: MACHINE_ID, name: 'BOTPC-01', pool: 'finance' }));
  assert.ok(await until(() => machine.connected));
  const { channel } = await service.open(leg);
  assert.ok(await until(() => machine.channel === channel));
  leg.sendText(message.open(newChannelId(), newNonce()));
  leg.sendText(message.resume(channel, newNonce()));
  await sleep(50);
  assert.equal(service.dataUpgrades, 1, 'one data channel');
  assert.equal(machine.channel, channel);
});

test('a type this version does not know is ignored; a broken message closes the leg', async () => {
  const { machine, leg, texts } = await manual();
  await welcome(leg, texts);
  assert.ok(await until(() => machine.connected));
  leg.sendText('{"type":"drain"}');
  await sleep(50);
  assert.equal(machine.connected, true);
  const closed = once(machine, 'close');
  leg.sendText('not json');
  assert.deepEqual((await closed)[0], { code: 4400, reason: 'invalid_message' });
});

test('a machine that hears nothing for the silence timeout closes the leg; pings keep it open', async () => {
  const { machine, leg, texts } = await manual({ silenceMs: 150, heartbeatMs: 60_000 });
  await welcome(leg, texts);
  assert.ok(await until(() => machine.connected));
  const timer = setInterval(() => leg.ping(), 40);
  await sleep(300);
  assert.equal(machine.connected, true, 'pings keep it open');
  clearInterval(timer);
  const [info] = await once(machine, 'close');
  assert.equal(info.code, 1001);
});

// ---- reconnecting

test('revoked: the machine closes the leg and stops connecting', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: () => 10 });
  machine.start(service.url);
  await once(machine, 'welcome');
  const stopped = once(machine, 'stopped');
  service.machine.sendText(message.revoked());
  assert.deepEqual((await stopped)[0], { reason: 'machine_revoked' });
  await sleep(100);
  assert.equal(service.legCount, 1, 'no new leg');
  assert.equal(machine.connected, false);
});

test('a close with 1012 or machine_duplicate is retried; machine_revoked and machine_released stop', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: () => 10 });
  machine.start(service.url);
  await once(machine, 'welcome');
  service.machine.close(1012, 'not_leader');
  await once(machine, 'welcome');
  service.machine.close(4409, 'machine_duplicate');
  await once(machine, 'welcome');
  assert.equal(service.legCount, 3);
  const stopped = once(machine, 'stopped');
  service.machine.close(4404, 'machine_released');
  assert.deepEqual((await stopped)[0], { reason: 'machine_released' });
});

test('pending approval waits the pending time; a 503 with Retry-After retries no sooner; a proxy 404 stops', async () => {
  const waits = [];
  const refusals = [
    { status: 503, body: { error: 'not_leader', message: '' }, headers: { 'Retry-After': '1' } },
    undefined,
  ];
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: (action, attempt, retryAfter) => { waits.push({ action, attempt, retryAfter }); return 10; } }, { refuse: (n) => refusals[n] });
  machine.start(service.url);
  await once(machine, 'welcome');
  assert.deepEqual(waits, [{ action: 'retry', attempt: 0, retryAfter: 1 }]);
  service.machine.close(4403, 'machine_pending');
  await once(machine, 'welcome');
  assert.deepEqual(waits.at(-1), { action: 'pending', attempt: 0, retryAfter: undefined });
  machine.close();

  const proxied = await setup({ reconnectDelay: () => 10 }, { refuse: () => ({ status: 404, body: '<html>not found</html>' }) });
  proxied.machine.start(proxied.service.url);
  assert.deepEqual((await once(proxied.machine, 'stopped'))[0], { reason: 'HTTP 404' });
});
