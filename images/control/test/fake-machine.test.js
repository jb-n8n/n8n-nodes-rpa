// The fake machine (protocol/fake-machine.mjs) against a stand-in for RPA Control's service listener: it answers the
// one challenge with its key, sends heartbeats, opens a data channel on `open` with a signature the service checks,
// runs an in-process runner over it that refuses a second run as busy, follows the order-of-messages rules, and
// reconnects or stops as the reconnect table says. The stand-in service closes the leg with invalid_message on any
// message before the welcome other than one auth. With `frames`, it speaks a resumable channel's frames: its codec and
// window run every case of protocol/fixtures/resume, and the test plays the worker on the channel. node:test, no
// dependencies.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { CONTROL_LIMITS, CONTROL_PATHS } from '../protocol/limits.mjs';
import { ControlProtocolError } from '../protocol/errors.mjs';
import {
  audienceOf, closeFor, errorAnswer, message, newChannelId, newNonce, newSecret, parseDataRequest, parseEnrollRequest, parseMachineMessage, secretHash,
  signedText, verifySignature,
} from '../protocol/messages.mjs';
import { acceptKey, acceptUpgrade, encodeFrame, OPCODE, openWebSocket, refuseUpgrade } from '../protocol/ws.mjs';
import {
  ChannelGate, decodeResumableFrame, encodeResumableFrame, FakeMachine, InProcessRunner, ResumableChannelError, ResumableWindow, SYSTEM_CLOCK,
} from '../protocol/fake-machine.mjs';
import { withChannelOffer } from '../protocol/resumable.mjs';

const MACHINE_ID = 'f3c1a8e0-5b7d-4c2e-9a61-0d4e8b2f7c39';
const POLICY_HASH = 'd'.repeat(64);
const JUST_UNDER_1 = 0.9999999999999999;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A clock the test moves: its time starts at 0, and its timers fire only from advance(), in order. */
function fakeClock() {
  let t = 0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => {
      seq += 1;
      timers.set(seq, { at: t + ms, fn });
      return seq;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const [due] = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at);
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
      }
      t = end;
    },
  };
}

/**
 * The service side, as much as these tests need. `auto`: each machine leg gets a challenge, its auth is checked
 * against the registered key, and it gets a welcome; without it a test drives `legs` itself. `refuse(n)`: an HTTP
 * refusal { status, body, headers } for the n-th machine leg, { write(req, socket) } to answer it with raw bytes, or
 * undefined to accept it. Data channels are checked against the open's nonce; `dataAnswer(n, req, socket)` answers
 * the n-th data channel upgrade itself when it returns true.
 */
async function startService({ publicKey, auto = true, refuse = () => undefined, dataDelayMs = 0, dataAnswer = () => false }) {
  const s = { heartbeats: [], authTexts: [], legs: [], machine: undefined, channels: new Map(), data: [], refused: [], legCount: 0, dataUpgrades: 0 };
  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const sockets = new Set();
  server.on('upgrade', async (req, socket, head) => {
    sockets.add(socket);
    const path = req.url ?? '';
    if (path === CONTROL_PATHS.machine) {
      const refusal = refuse(s.legCount++);
      if (refusal?.write) {
        refusal.write(req, socket);
        return;
      }
      if (refusal) {
        refuseUpgrade(socket, refusal.status, refusal.body ?? '', refusal.headers ?? {});
        return;
      }
      const conn = acceptUpgrade(req, socket, head, { maxMessageBytes: CONTROL_LIMITS.maxControlMessageBytes });
      if (!conn) return;
      s.legs.push(conn);
      conn.closes = [];
      conn.on('close', (info) => conn.closes.push(info));
      if (!auto) return;
      const nonce = newNonce();
      let authenticated = false;
      conn.sendText(message.challenge(nonce));
      let authSeen = false;
      conn.on('text', (text) => {
        let m;
        try {
          // Before the welcome, at most 4 KiB (the parser's limit before authentication).
          m = parseMachineMessage(text, { authenticated });
        } catch (e) {
          if (!(e instanceof ControlProtocolError)) throw e;
          // After authentication a type this version does not know is ignored; before it, the only message a machine
          // may send is one auth, and anything else closes the leg.
          if (authenticated && e.code === 'unknown_type') return;
          s.refused.push(`message:${e.code}`);
          const close = closeFor(e.code === 'too_large' ? 'too_large' : 'invalid_message');
          conn.close(close.code, close.reason);
          return;
        }
        if (m.type === 'auth') {
          if (authSeen) {
            conn.close(4400, 'invalid_message');
            return;
          }
          authSeen = true;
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
    if (dataAnswer(s.dataUpgrades++, req, socket)) return;
    if (dataDelayMs) await sleep(dataDelayMs);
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
    if (!conn) return;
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

/** A machine (its first attempt not delayed unless a test says so) and a stand-in service. */
async function setup(opts = {}, serviceOpts = {}) {
  const machine = new FakeMachine({ machineId: MACHINE_ID, policyHash: POLICY_HASH, minHeartbeatGapMs: 0, maxStartDelayMs: 0, ...opts });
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

test('the audience is the host, lowercase, and the port, always written', () => {
  assert.equal(audienceOf('https://RPA.Example.com'), 'rpa.example.com:443');
  assert.equal(audienceOf('https://rpa.example.com:443/x'), 'rpa.example.com:443');
  assert.equal(audienceOf('wss://rpa.example.com:8443'), 'rpa.example.com:8443');
  assert.equal(audienceOf('http://localhost'), 'localhost:80');
  assert.throws(() => audienceOf('http://rpa.example.com'), ControlProtocolError);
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
  const fields = { audience: 'rpa.example.com:443', name: 'BOTPC-01', publicKey: machine.publicKey, tokenHash: secretHash(token) };
  assert.equal(body.publicKey, machine.publicKey);
  assert.equal(verifySignature(machine.publicKey, signedText('enroll', fields), body.proof), true);
  assert.equal(verifySignature(machine.publicKey, signedText('enroll', { ...fields, audience: 'rpa.example.net:443' }), body.proof), false);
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
  assert.deepEqual((await closed)[0], { code: 4400, reason: 'invalid_message', authSent: true, stableFor: (await closed)[0].stableFor, sentByMachine: true, revoked: false });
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
  const [info] = await closed;
  assert.equal(info.code, 4400);
  assert.equal(info.reason, 'invalid_message');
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
  assert.equal(info.sentByMachine, true);
});

// ---- reconnecting

test('revoked after the auth: the machine closes the leg with 1000 and is parked, then back to normal on a welcome', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: () => 10 });
  const seen = [];
  machine.on('reconnecting', (r) => seen.push(r.action));
  machine.start(service.url);
  await once(machine, 'welcome');
  const parked = once(machine, 'parked');
  const unparked = once(machine, 'unparked');
  const leg = service.machine;
  leg.sendText(message.revoked());
  const [state] = await parked;
  assert.equal(state.code, 'machine_revoked');
  assert.equal(state.nextAt - state.at, 10);
  assert.ok(await until(() => leg.closes.length === 1));
  assert.equal(leg.closes[0].code, 1000, 'the machine closes with 1000 after revoked');
  await unparked;
  assert.equal(service.legCount, 2, 'it asks again');
  assert.deepEqual(seen, ['parked']);
  assert.equal(machine.parked, undefined);
  assert.equal(machine.stopped, undefined);
  assert.equal(machine.connected, true);
});

test('a close with 1012 or machine_duplicate is retried; machine_released after the auth parks the machine', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: () => 10 });
  const seen = [];
  machine.on('reconnecting', (r) => seen.push(r.action));
  machine.start(service.url);
  await once(machine, 'welcome');
  service.machine.close(1012, 'not_leader');
  await once(machine, 'welcome');
  service.machine.close(4409, 'machine_duplicate');
  await once(machine, 'welcome');
  assert.equal(service.legCount, 3);
  const parked = once(machine, 'parked');
  service.machine.close(4404, 'machine_released');
  assert.equal((await parked)[0].code, 'machine_released');
  assert.deepEqual(seen, ['retry', 'retry', 'parked']);
  assert.equal(machine.stopped, undefined);
});

test('pending approval waits the pending time; a 503 with Retry-After retries no sooner; an HTTP refusal never stops the machine', async () => {
  const waits = [];
  const refusals = [
    { status: 503, body: { error: 'not_leader', message: '' }, headers: { 'Retry-After': '1' } },
    undefined,
  ];
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: (action, attempt, retryAfter) => { waits.push({ action, attempt, retryAfter }); return 10; } }, { refuse: (n) => refusals[n] });
  machine.start(service.url);
  await once(machine, 'welcome');
  // not_leader: the leader backoff, with the Retry-After as its floor.
  assert.deepEqual(waits, [{ action: 'leader', attempt: 0, retryAfter: 1 }]);
  service.machine.close(4403, 'machine_pending');
  await once(machine, 'welcome');
  // The not_leader before did not raise the attempt count.
  assert.deepEqual(waits.at(-1), { action: 'pending', attempt: 0, retryAfter: undefined });
  machine.close();

  // A proxy's page is not RPA Control speaking: wait the pending time again, however often it comes back.
  for (const status of [401, 403, 404, 410]) {
    const proxied = await setup({ reconnectDelay: () => 10 }, { refuse: () => ({ status, body: '<html>no</html>' }) });
    const seen = [];
    proxied.machine.on('reconnecting', (r) => seen.push(r.action));
    proxied.machine.start(proxied.service.url);
    assert.ok(await until(() => seen.length >= 3), `${status}: three attempts`);
    assert.deepEqual(seen.slice(0, 3), ['pending', 'pending', 'pending']);
    assert.equal(proxied.machine.stopped, undefined);
    proxied.machine.close();
  }
  // The upgrade carries no credential, so a body saying revoked or released can come from anything on the path: an HTTP
  // refusal is at most pending, whatever it says.
  for (const [status, error] of [[410, 'machine_revoked'], [404, 'machine_released'], [200, 'machine_revoked']]) {
    const said = await setup({ reconnectDelay: () => 10 }, { refuse: () => ({ status, body: { error, message: '' } }) });
    const seen = [];
    said.machine.on('reconnecting', (r) => seen.push(r.action));
    said.machine.start(said.service.url);
    assert.ok(await until(() => seen.length >= 3), `${status} ${error}: three attempts`);
    assert.deepEqual(seen.slice(0, 3), ['pending', 'pending', 'pending']);
    assert.equal(said.machine.stopped, undefined);
    said.machine.close();
  }
});

test('a Retry-After larger than the ceiling is read as maxRetryAfterSeconds; one that is not whole seconds, or given twice, is ignored', async () => {
  const cases = [[{ 'Retry-After': '99999999999' }, 3600], [{ 'Retry-After': '1.5' }, undefined], [{ 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' }, undefined],
    [{ 'Retry-After': '7', 'retry-after': '9' }, undefined], [{ 'Retry-After': '7' }, 7]];
  for (const [headers, expected] of cases) {
    const waits = [];
    const { machine, service } = await setup({ reconnectDelay: (action, attempt, retryAfter) => { waits.push(retryAfter); return 10; } }, {
      refuse: (n) => (n === 0 ? { status: 503, body: { error: 'not_leader', message: '' }, headers } : undefined),
    });
    machine.start(service.url);
    await once(machine, 'welcome');
    assert.deepEqual(waits, [expected], JSON.stringify(headers));
    machine.close();
  }
});

test('the default waits are the protocol\'s: pending 60 s and parked 60 minutes, each plus a random half of it', () => {
  const just = 0.9999999999999999;
  assert.equal(new FakeMachine({ random: () => 0 }).reconnectDelay('pending', 0, undefined), 60_000);
  assert.equal(new FakeMachine({ random: () => just }).reconnectDelay('pending', 0, undefined), 89_999);
  assert.equal(new FakeMachine({ random: () => 0 }).reconnectDelay('parked', 0, undefined), 3_600_000);
  assert.equal(new FakeMachine({ random: () => just }).reconnectDelay('parked', 0, undefined), 5_399_999);
  assert.equal(new FakeMachine({ random: () => 0 }).reconnectDelay('retry', 0, 3600), 3_600_000);
  assert.equal(new FakeMachine({ random: () => just }).reconnectDelay('retry', 0, 3600), 5_399_999);
});

test('revoked, or a close saying revoked or released, before the machine sent its auth is not believed', async () => {
  const { machine, leg } = await manual({ reconnectDelay: () => 10 });
  leg.sendText(message.revoked());
  await sleep(50);
  assert.equal(machine.stopped, undefined, 'a revoked before the auth is ignored');
  assert.deepEqual(leg.closes, []);

  const early = await setup({ reconnectDelay: () => 10 }, { auto: false });
  const seen = [];
  early.machine.on('reconnecting', (r) => seen.push(r.action));
  early.machine.start(early.service.url);
  assert.ok(await until(() => early.service.legs.length === 1));
  early.service.legs[0].close(4410, 'machine_revoked');
  assert.ok(await until(() => seen.length === 1));
  assert.deepEqual(seen, ['pending']);
  assert.equal(early.machine.parked, undefined);
});

test('a close saying revoked after the auth parks the machine, also without a reason', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: () => 10_000 });
  machine.start(service.url);
  await once(machine, 'welcome');
  const parked = once(machine, 'parked');
  service.machine.close(4410, '');
  assert.equal((await parked)[0].code, 'close 4410');
  assert.equal(machine.stopped, undefined);
});

test('known close codes without a reason follow their row: 4408, 4409 and 4401 retry, 4503, 4403 and 4423 are pending', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: () => 10 });
  const seen = [];
  machine.on('reconnecting', (r) => seen.push(r.action));
  machine.start(service.url);
  const codes = [4408, 4409, 4401, 4503, 4403, 4423];
  for (const [i, code] of codes.entries()) {
    assert.ok(await until(() => machine.connected), `connected before ${code}`);
    service.machine.close(code, '');
    assert.ok(await until(() => seen.length === i + 1), `reconnecting after ${code}`);
  }
  assert.deepEqual(seen, ['retry', 'retry', 'retry', 'pending', 'pending', 'pending']);
  assert.equal(machine.stopped, undefined);
});

test('the backoff starts again only after a leg stayed authenticated for stableAfterMs', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, stableAfterMs: 300, reconnectDelay: () => 10 });
  const attempts = [];
  machine.on('reconnecting', (r) => attempts.push(r.attempt));
  machine.start(service.url);
  for (let i = 0; i < 3; i++) {
    await once(machine, 'welcome');
    service.machine.close(4409, 'machine_duplicate');
  }
  await once(machine, 'welcome');
  assert.deepEqual(attempts, [0, 1, 2], 'a service that closes right after the welcome backs the machine off');
  await sleep(350);
  service.machine.close(4409, 'machine_duplicate');
  await once(machine, 'welcome');
  assert.deepEqual(attempts, [0, 1, 2, 0], 'a stable leg starts the backoff again');
});

const NOT_LEADER = (headers = {}) => ({ status: 503, body: { error: 'not_leader', message: '' }, headers });
const BROKEN = { write: (_req, socket) => socket.destroy() };

/** Starts the machine on a fake clock and waits each wait it announces, until `count` waits were announced. */
async function leaderRun(refusals, count) {
  const clock = fakeClock();
  const { machine, service } = await setup({ heartbeatMs: 600_000, random: () => 0.5, clock }, { refuse: (n) => refusals(n) });
  const seen = [];
  machine.on('reconnecting', (r) => seen.push({ ...r, at: clock.now() }));
  machine.start(service.url);
  for (let i = 0; i < count; i++) {
    assert.ok(await until(() => seen.length === i + 1), `wait ${i + 1}`);
    clock.advance(seen[i].delayMs);
  }
  return { machine, service, seen, clock };
}

test('not_leader waits by the leader backoff (Retry-After its floor) without raising the attempt count; any other end ends the row', { timeout: 10_000 }, async () => {
  const answers = [NOT_LEADER(), NOT_LEADER(), BROKEN, NOT_LEADER({ 'Retry-After': '1' }), NOT_LEADER()];
  const { machine, service, seen } = await leaderRun((n) => answers[n], 5);
  await once(machine, 'welcome');
  assert.deepEqual(seen.map(({ action, delayMs, attempt, leader }) => ({ action, delayMs, attempt, leader })), [
    { action: 'retry', delayMs: 250, attempt: 0, leader: true },
    { action: 'retry', delayMs: 500, attempt: 1, leader: true },
    // A connection error ends the row: the back-off, at its first step.
    { action: 'retry', delayMs: 500, attempt: 0, leader: undefined },
    // A new row: the leader backoff from its first step, Retry-After 1 s as the floor.
    { action: 'retry', delayMs: 1000, attempt: 0, leader: true },
    { action: 'retry', delayMs: 500, attempt: 1, leader: true },
  ]);
  // A welcome ends the row; a close 1012 not_leader (or 1012 with no code) starts a new one; the back-off's count was
  // raised once, by the connection error.
  service.machine.close(1012, 'not_leader');
  assert.ok(await until(() => seen.length === 6));
  assert.deepEqual({ ...seen[5], at: undefined }, { action: 'retry', delayMs: 250, attempt: 0, leader: true, at: undefined });
});

test('the leader backoff lasts leaderSearchMs from the first not_leader of a row, then the back-off goes on from its first step', { timeout: 20_000 }, async () => {
  assert.equal(CONTROL_LIMITS.leaderSearchMs, 60_000);
  const { machine, seen } = await leaderRun((n) => (n < 30 ? NOT_LEADER() : undefined), 30);
  await once(machine, 'welcome');
  const leader = seen.filter((r) => r.leader);
  // 250, 500, 1,000, 2,000, then 2,500 (half of the 5 s cap): the last not_leader within 60 s came at 58,750 ms.
  assert.equal(leader.length, 27);
  assert.deepEqual(leader.slice(0, 6).map((r) => r.delayMs), [250, 500, 1000, 2000, 2500, 2500]);
  assert.equal(leader.at(-1).at, 58_750);
  const after = seen.filter((r) => !r.leader);
  assert.deepEqual(after.map(({ at, delayMs, attempt }) => ({ at, delayMs, attempt })), [
    { at: 61_250, delayMs: 500, attempt: 0 },
    { at: 61_750, delayMs: 1000, attempt: 1 },
    { at: 62_750, delayMs: 2000, attempt: 2 },
  ]);
});

test('one data channel per open, and at most maxChannelAttempts a minute', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, maxChannelAttempts: 3 });
  await machine.connect(service.url);
  // The same open twice: one data channel.
  const channel = newChannelId();
  const nonce = newNonce();
  const opened = new Promise((resolve) => service.channels.set(channel, { nonce, resolve }));
  service.machine.sendText(message.open(channel, nonce));
  service.machine.sendText(message.open(channel, nonce));
  const conn = await opened;
  assert.ok(await until(() => machine.channel === channel));
  conn.close(1000, '');
  assert.ok(await until(() => machine.channel === undefined));
  service.machine.sendText(message.open(channel, nonce));
  await sleep(50);
  assert.equal(service.dataUpgrades, 1, 'an open for a channel id already tried is ignored');
  // Two more distinct opens use up the three attempts; the fourth is ignored.
  for (let i = 0; i < 2; i++) {
    const next = await service.open();
    assert.ok(await until(() => machine.channel === next.channel));
    next.conn.close(1000, '');
    assert.ok(await until(() => machine.channel === undefined));
  }
  service.machine.sendText(message.open(newChannelId(), newNonce()));
  await sleep(50);
  assert.equal(service.dataUpgrades, 3);
});

test('the stand-in service closes the leg on any message before the welcome other than one auth', async () => {
  const service = await startService({ publicKey: new FakeMachine().publicKey });
  cleanup.push(() => service.close());
  const heartbeat = message.heartbeat({ version: '0.3.0', mode: 'unattended', session: 'active', busy: false, policyHash: POLICY_HASH });
  for (const send of [['{"type":"drain"}'], ['not json'], [heartbeat], ['{"type":"auth"}']]) {
    const { conn } = await openWebSocket(new URL(CONTROL_PATHS.machine, service.url).href, {});
    const closed = once(conn, 'close');
    conn.once('text', () => { for (const t of send) conn.sendText(t); });
    conn.start();
    const [info] = await closed;
    assert.deepEqual([info.code, info.reason], [4400, 'invalid_message'], send[0]);
  }
});

test('an open while a channel is still opening is ignored', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000 }, { dataDelayMs: 100 });
  await machine.connect(service.url);
  const first = service.open();
  service.machine.sendText(message.open(newChannelId(), newNonce()));
  const { channel } = await first;
  assert.ok(await until(() => machine.channel === channel));
  await sleep(50);
  assert.equal(service.dataUpgrades, 1);
});

test('a data channel that opens after its machine leg closed is closed at once', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000 }, { dataDelayMs: 150 });
  await machine.connect(service.url);
  const opened = service.open();
  assert.ok(await until(() => service.dataUpgrades === 1));
  service.machine.close(1012, 'not_leader');
  const { conn } = await opened;
  await once(conn, 'close');
  assert.equal(machine.channel, undefined);
  assert.equal(machine.connected, false);
});

test('any message from the service, not only a ping, keeps the leg open', async () => {
  const { machine, leg, texts } = await manual({ silenceMs: 150, heartbeatMs: 60_000 });
  await welcome(leg, texts);
  assert.ok(await until(() => machine.connected));
  const timer = setInterval(() => leg.sendText('{"type":"drain"}'), 40);
  await sleep(300);
  clearInterval(timer);
  assert.equal(machine.connected, true);
});

// ---- limits and timing

/** A message of exactly `bytes` bytes: `obj` with a field this version does not know, padded. */
const padded = (obj, bytes) => {
  const bare = JSON.stringify({ ...obj, pad: '' });
  return JSON.stringify({ ...obj, pad: 'x'.repeat(bytes - Buffer.byteLength(bare)) });
};

test('until its welcome a machine takes messages of at most 4,096 bytes, the challenge and the welcome included; after it, more', async () => {
  const welcomeOf = { type: 'welcome', machineId: MACHINE_ID, name: 'BOTPC-01', pool: 'finance' };
  const challengeOf = () => ({ type: 'challenge', protocol: 'rpa-control/1', nonce: newNonce() });

  const bigWelcome = await manual();
  bigWelcome.leg.sendText(message.challenge(newNonce()));
  assert.ok(await until(() => bigWelcome.texts.some((t) => t.type === 'auth')));
  bigWelcome.leg.sendText(padded(welcomeOf, 4097));
  const e = await bigWelcome.connected;
  assert.deepEqual([e.code, e.sentByMachine], [1009, true]);
  assert.equal(bigWelcome.machine.connected, false);

  const bigChallenge = await manual();
  bigChallenge.leg.sendText(padded(challengeOf(), 4097));
  assert.equal((await bigChallenge.connected).code, 1009);
  assert.equal(bigChallenge.texts.length, 0, 'no auth');

  const { machine, leg, texts, connected } = await manual({ heartbeatMs: 60_000 });
  leg.sendText(padded(challengeOf(), 4096));
  assert.ok(await until(() => texts.some((t) => t.type === 'auth')));
  leg.sendText(padded(welcomeOf, 4096));
  assert.deepEqual(await connected, welcomeOf);
  leg.sendText(padded({ type: 'drain' }, 6097));
  await sleep(50);
  assert.equal(machine.connected, true);
  assert.deepEqual(leg.closes, []);
});

test('a leg with no welcome within the welcome timeout is closed by the machine, pings or not, and retried with the backoff', async () => {
  const { machine, leg, texts, connected } = await manual({ welcomeTimeoutMs: 200 });
  leg.sendText(message.challenge(newNonce()));
  assert.ok(await until(() => texts.some((t) => t.type === 'auth')));
  const started = Date.now();
  const pings = setInterval(() => leg.ping(), 30);
  const closed = await until(() => leg.closes.length === 1, 2000);
  clearInterval(pings);
  assert.ok(closed, 'the machine closed the leg');
  assert.ok(Date.now() - started >= 100, 'not before the timeout');
  assert.equal(leg.closes[0].code, 1001);
  const e = await connected;
  assert.deepEqual([e.code, e.authSent, e.sentByMachine], [1001, true, true]);
  assert.equal(machine.connected, false);

  const again = await setup({ welcomeTimeoutMs: 100, reconnectDelay: () => 10 }, { auto: false });
  const seen = [];
  again.machine.on('reconnecting', (r) => seen.push(r.action));
  again.machine.start(again.service.url);
  assert.ok(await until(() => seen.length >= 2), 'two attempts');
  assert.deepEqual(seen.slice(0, 2), ['retry', 'retry']);
});

test('a binary message on the machine leg closes it with invalid_message, before and after the welcome', async () => {
  const before = await manual();
  before.leg.sendBinary(Buffer.from(message.challenge(newNonce())));
  assert.ok(await until(() => before.leg.closes.length === 1));
  assert.deepEqual([before.leg.closes[0].code, before.leg.closes[0].reason], [4400, 'invalid_message']);
  assert.equal(before.texts.length, 0, 'no auth');

  const after = await manual({ heartbeatMs: 60_000 });
  await welcome(after.leg, after.texts);
  assert.ok(await until(() => after.machine.connected));
  after.leg.sendBinary(Buffer.from([1, 2, 3]));
  assert.ok(await until(() => after.leg.closes.length === 1));
  assert.deepEqual([after.leg.closes[0].code, after.leg.closes[0].reason], [4400, 'invalid_message']);
});

test('a machine whose key cannot sign closes the leg with 1011 and retries', async () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const { leg, connected } = await manual({ privateKey, registeredKey: new FakeMachine().publicKey });
  leg.sendText(message.challenge(newNonce()));
  const e = await connected;
  assert.deepEqual([e.code, e.sentByMachine, e.authSent], [1011, true, false]);
  assert.ok(await until(() => leg.closes.length === 1));
  assert.equal(leg.closes[0].code, 1011);
});

test('a machine that shuts down closes its leg with 1001', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000 });
  await machine.connect(service.url);
  const leg = service.machine;
  machine.close();
  assert.ok(await until(() => leg.closes.length === 1));
  assert.equal(leg.closes[0].code, 1001);
});

test('the first attempt after start waits random times maxStartDelayMs: at once at random 0, 4,999 ms just under 1', async () => {
  assert.equal(new FakeMachine().maxStartDelayMs, CONTROL_LIMITS.maxStartDelayMs);
  const now = await setup({ maxStartDelayMs: undefined, random: () => 0, heartbeatMs: 60_000, clock: fakeClock() });
  assert.equal(now.machine.maxStartDelayMs, 5000);
  now.machine.start(now.service.url);
  await once(now.machine, 'welcome');

  const clock = fakeClock();
  const late = await setup({ maxStartDelayMs: undefined, random: () => JUST_UNDER_1, heartbeatMs: 60_000, clock });
  late.machine.start(late.service.url);
  clock.advance(4998);
  await sleep(50);
  assert.equal(late.service.legCount, 0, 'no attempt before 4,999 ms');
  const welcomed = once(late.machine, 'welcome');
  clock.advance(1);
  await welcomed;
  assert.equal(late.service.legCount, 1);
});

test('the pending wait as the machine waits it: at random 0.5 no dial at 74,999 ms, a dial at 75,000 ms', { timeout: 10_000 }, async () => {
  const clock = fakeClock();
  const { machine, service } = await setup({ heartbeatMs: 60_000, random: () => 0.5, clock }, {
    refuse: (n) => (n === 0 ? { status: 403, body: '<html>no</html>' } : undefined),
  });
  const seen = [];
  machine.on('reconnecting', (r) => seen.push(r));
  machine.start(service.url);
  assert.ok(await until(() => seen.length === 1));
  assert.deepEqual(seen, [{ action: 'pending', delayMs: 75_000, attempt: 0 }]);
  clock.advance(74_999);
  await sleep(50);
  assert.equal(service.legCount, 1, 'no dial before the wait is over');
  const welcomed = once(machine, 'welcome');
  clock.advance(1);
  await welcomed;
  assert.equal(service.legCount, 2);
});

test('a parked machine asks again after 60 minutes plus a random part, as long as the answer repeats, and recovers on a welcome', { timeout: 10_000 }, async () => {
  const clock = fakeClock();
  const { machine, service } = await setup({ heartbeatMs: 60_000, random: () => 0.5, clock });
  const seen = [];
  const parked = [];
  machine.on('reconnecting', (r) => seen.push(r));
  machine.on('parked', (p) => parked.push(p));
  machine.start(service.url);
  await once(machine, 'welcome');
  clock.advance(1000);
  service.machine.close(4410, 'machine_revoked');
  assert.ok(await until(() => seen.length === 1));
  assert.deepEqual(seen[0], { action: 'parked', delayMs: 4_500_000, attempt: 0 });
  assert.deepEqual(parked, [{ code: 'machine_revoked', at: 1000, nextAt: 4_501_000 }]);
  assert.deepEqual(machine.parked, parked[0]);
  clock.advance(4_499_999);
  await sleep(50);
  assert.equal(service.legCount, 1, 'no dial before the parked wait is over');
  const unparked = once(machine, 'unparked');
  clock.advance(1);
  await unparked;
  assert.equal(service.legCount, 2);
  assert.equal(machine.parked, undefined);
  assert.equal(machine.connected, true);
  // The same answer again parks it again; nothing stops it.
  service.machine.close(4404, 'machine_released');
  assert.ok(await until(() => seen.length === 2));
  assert.equal(seen[1].action, 'parked');
  assert.equal(machine.parked.code, 'machine_released');
  assert.equal(machine.stopped, undefined);
});

test('a refusal that breaks off before its body ends is no answer: the machine backs off and dials again', { timeout: 10_000 }, async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: () => 10 }, {
    refuse: (n) => (n === 0 ? {
      write: (_req, socket) => {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 100\r\n\r\n0123456789');
        setTimeout(() => socket.destroy(), 20);
      },
    } : undefined),
  });
  const seen = [];
  machine.on('reconnecting', (r) => seen.push(r.action));
  machine.start(service.url);
  await once(machine, 'welcome');
  assert.deepEqual(seen, ['retry']);
  assert.equal(service.legCount, 2);
});

test('a data channel refusal that trickles in ends at the connect timeout, and the next open is acted on', { timeout: 10_000 }, async () => {
  const drips = [];
  const { machine, service } = await setup({ heartbeatMs: 60_000, connectTimeoutMs: 200 }, {
    dataAnswer: (n, _req, socket) => {
      if (n !== 0) return false;
      socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 1000\r\n\r\n');
      const drip = setInterval(() => (socket.destroyed ? clearInterval(drip) : socket.write('x')), 20);
      drips.push(drip);
      socket.on('close', () => clearInterval(drip));
      return true;
    },
  });
  cleanup.push(() => drips.forEach(clearInterval));
  await machine.connect(service.url);
  const failed = once(machine, 'channelError');
  service.machine.sendText(message.open(newChannelId(), newNonce()));
  const [e] = await failed;
  assert.match(e.message, /no answer to the WebSocket handshake within 200 ms/);
  const { channel } = await service.open();
  assert.ok(await until(() => machine.channel === channel), 'the next open is acted on');
});

/** dataAnswer for startService: the data channel upgrades `answer(n)` names get that status, with not_leader's body for 503. */
const refuseData = (answer) => (n, _req, socket) => {
  const status = answer(n);
  if (status === undefined) return false;
  if (status === 503) refuseUpgrade(socket, 503, errorAnswer('not_leader', 'This replica does not lead.'), { 'Retry-After': '1' });
  else refuseUpgrade(socket, status, errorAnswer('unauthorized', 'Refused.'));
  return true;
};

test('a data channel answered 503 not_leader is opened again on a new connection 250 ms later, not after Retry-After, and served', async () => {
  const clock = fakeClock();
  const { machine, service } = await setup({ clock, random: () => 0 }, { dataAnswer: refuseData((n) => (n < 2 ? 503 : undefined)) });
  await machine.connect(service.url);
  const retries = [];
  machine.on('dataOpenRetry', (r) => retries.push(r));

  const opening = service.open();
  assert.ok(await until(() => retries.length === 1));
  clock.advance(249);
  await sleep(20);
  assert.equal(service.dataUpgrades, 1, 'no new connection before 250 ms');
  clock.advance(1);
  assert.ok(await until(() => retries.length === 2));
  assert.equal(service.dataUpgrades, 2);
  clock.advance(250);
  const { channel, conn } = await opening;

  assert.equal(service.dataUpgrades, 3);
  assert.deepEqual(retries, [{ channel, status: 503, waitMs: 250, attempt: 1 }, { channel, status: 503, waitMs: 250, attempt: 2 }]);
  assert.ok(await until(() => machine.channel === channel));
  const reply = await call(conn, 1, 'hello', {});
  assert.equal(reply.id, 1);
});

test('a data channel answered 503 until the open time is over stops after 40 attempts 250 ms apart (27 at the most jitter)', async () => {
  for (const [random, waitMs, attempts] of [[0, 250, 40], [JUST_UNDER_1, 374, 27]]) {
    const clock = fakeClock();
    const { machine, service } = await setup({ clock, random: () => random }, { dataAnswer: refuseData(() => 503) });
    await machine.connect(service.url);
    const retries = [];
    machine.on('dataOpenRetry', (r) => retries.push(r));
    const failed = once(machine, 'channelError');

    service.machine.sendText(message.open(newChannelId(), newNonce()));
    for (let i = 1; i < attempts; i++) {
      assert.ok(await until(() => retries.length === i), `wait ${i}`);
      clock.advance(waitMs);
    }
    const [e] = await failed;

    assert.equal(e.status, 503);
    assert.equal(service.dataUpgrades, attempts);
    assert.deepEqual(retries.map((r) => r.waitMs), Array(attempts - 1).fill(waitMs));
    assert.ok((attempts - 1) * waitMs < CONTROL_LIMITS.openTimeoutMs && attempts * waitMs >= CONTROL_LIMITS.openTimeoutMs);
  }
});

test('a data channel refusal other than 503 is not tried again, also after a 503', async () => {
  for (const status of [400, 401, 404, 429, 500, 502, 504]) {
    const clock = fakeClock();
    const { machine, service } = await setup({ clock, random: () => 0 }, { dataAnswer: refuseData((n) => (n === 0 ? 503 : status)) });
    await machine.connect(service.url);
    const retries = [];
    machine.on('dataOpenRetry', (r) => retries.push(r));
    const failed = once(machine, 'channelError');

    service.machine.sendText(message.open(newChannelId(), newNonce()));
    assert.ok(await until(() => retries.length === 1));
    clock.advance(250);
    const [e] = await failed;

    assert.equal(e.status, status);
    assert.equal(service.dataUpgrades, 2, `${status}: two attempts`);
    assert.equal(retries.length, 1);
  }
});

test('a data channel that waits to open again stops when its machine leg closes', async () => {
  const clock = fakeClock();
  const { machine, service } = await setup({ clock, random: () => 0 }, { dataAnswer: refuseData(() => 503) });
  await machine.connect(service.url);
  const retries = [];
  machine.on('dataOpenRetry', (r) => retries.push(r));
  const failed = once(machine, 'channelError');

  service.machine.sendText(message.open(newChannelId(), newNonce()));
  assert.ok(await until(() => retries.length === 1));
  service.machine.close(1012, 'not_leader');
  assert.ok(await until(() => !machine.connected));
  clock.advance(250);
  const [e] = await failed;

  assert.equal(e.status, 503);
  assert.equal(service.dataUpgrades, 1);
});

test('a service that sends a close frame and holds the connection is cut off, and the machine dials again', { timeout: 10_000 }, async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, reconnectDelay: () => 10 }, {
    refuse: (n) => (n === 0 ? {
      write: (req, socket) => {
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}\r\n\r\n`);
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(1012, 0);
        socket.write(encodeFrame(OPCODE.close, payload, false));
        socket.pause();
      },
    } : undefined),
  });
  const seen = [];
  machine.on('reconnecting', (r) => seen.push(r.action));
  machine.start(service.url);
  await once(machine, 'welcome');
  assert.deepEqual(seen, ['retry']);
  assert.equal(service.legCount, 2);
});

test('a machine acts on at most 10 opens a minute and remembers the last 1,024 channel ids, on a monotonic clock', () => {
  assert.ok(Math.abs(SYSTEM_CLOCK.now() - performance.now()) < 1000, 'the default clock is monotonic, not the wall clock');
  assert.equal(new FakeMachine().clock.now, SYSTEM_CLOCK.now);
  let t = 0;
  const rate = new ChannelGate({ now: () => t });
  assert.deepEqual([rate.remembered, rate.perMinute], [CONTROL_LIMITS.rememberedChannelIds, CONTROL_LIMITS.maxChannelAttemptsPerMinute]);
  assert.deepEqual([rate.remembered, rate.perMinute], [1024, 10]);
  for (let i = 0; i < 10; i++) assert.equal(rate.mayAttempt(`r${i}`), true, `open ${i + 1} of the minute`);
  assert.equal(rate.mayAttempt('r10'), false, 'the eleventh in the minute');
  t = 59_999;
  assert.equal(rate.mayAttempt('r10'), false, 'still within the minute');
  t = 60_000;
  assert.equal(rate.mayAttempt('r10'), true, 'the first after the window');

  // One open every 6 s stays under the rate, so only the memory decides.
  let u = 0;
  const memory = new ChannelGate({ now: () => u });
  const act = (channel) => {
    u += 6000;
    return memory.mayAttempt(channel);
  };
  for (let i = 0; i < 1024; i++) assert.equal(act(`c${i}`), true);
  assert.equal(act('c0'), false, 'the oldest of 1,024 is remembered');
  assert.equal(act('c1023'), false, 'the newest is remembered');
  assert.equal(act('c1024'), true, 'the 1,025th id is acted on...');
  assert.equal(act('c0'), true, '...and the oldest is forgotten');
  assert.equal(act('c2'), false, 'the others are still remembered');
});

test('a path in the service URL is replaced by /v1: RPA Control is served at the root of its host', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000 });
  await machine.connect(`${service.url}/rpa/control/`);
  const { channel } = await service.open();
  assert.ok(await until(() => machine.channel === channel));
  assert.deepEqual(service.refused, []);
});

test('each heartbeat is timed from the last one sent, so none comes within the least gap', async () => {
  const { machine, service } = await setup({ heartbeatMs: 400, minHeartbeatGapMs: 300 });
  const sent = [];
  machine.on('heartbeat', () => sent.push(Date.now()));
  await machine.connect(service.url);
  await sleep(350);
  // A change: a heartbeat at once, 350 ms after the last; the next one is due 400 ms after it, not at 400 ms.
  machine.runner.holdRun('r1');
  await sleep(900);
  assert.ok(sent.length >= 3, `${sent.length} heartbeats`);
  const gaps = sent.slice(1).map((t, i) => t - sent[i]);
  for (const gap of gaps) assert.ok(gap >= 299, `a gap of ${gap} ms`);
});

test('the data channel cap, the connect timeout and the welcome timeout are the protocol\'s', async () => {
  const m = new FakeMachine();
  assert.equal(m.maxChannelAttempts, CONTROL_LIMITS.maxChannelAttemptsPerMinute);
  assert.equal(m.connectTimeoutMs, CONTROL_LIMITS.connectTimeoutMs);
  assert.equal(m.welcomeTimeoutMs, CONTROL_LIMITS.welcomeTimeoutMs);
  // An upgrade that gets no answer is given up after the connect timeout.
  const server = createServer();
  const sockets = new Set();
  server.on('upgrade', (_req, socket) => sockets.add(socket));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => new Promise((resolve) => {
    for (const s of sockets) s.destroy();
    server.close(() => resolve());
  }));
  const machine = new FakeMachine({ machineId: MACHINE_ID, connectTimeoutMs: 100 });
  const started = Date.now();
  await assert.rejects(machine.connect(`http://127.0.0.1:${server.address().port}`), /no answer to the WebSocket handshake within 100 ms/);
  assert.ok(Date.now() - started < 2000);
});

test('an open for a channel id tried before is ignored, also more than a minute later', async () => {
  let offset = 0;
  const { machine, service } = await setup({ heartbeatMs: 60_000, clock: { now: () => performance.now() + offset } });
  await machine.connect(service.url);
  const channel = newChannelId();
  const nonce = newNonce();
  const opened = new Promise((resolve) => service.channels.set(channel, { nonce, resolve }));
  service.machine.sendText(message.open(channel, nonce));
  const conn = await opened;
  conn.close(1000, '');
  assert.ok(await until(() => machine.channel === undefined));
  offset = 61_000;
  service.machine.sendText(message.open(channel, nonce));
  await sleep(50);
  assert.equal(service.dataUpgrades, 1, 'the id tried a minute ago is still ignored');
  const next = await service.open();
  assert.ok(await until(() => machine.channel === next.channel), 'a new id is taken');
});

// ---- the resumable channel's frames (frames: true)

const RESUME_FIXTURES = new URL('../protocol/fixtures/resume/', import.meta.url);
const resumeCases = (file) => JSON.parse(readFileSync(new URL(file, RESUME_FIXTURES), 'utf8')).cases;

/** { value } or { error: { code, field } }, as the fixtures write an outcome. */
function outcome(fn) {
  try {
    return { value: fn() };
  } catch (e) {
    if (e instanceof ResumableChannelError) return { error: { code: e.code, field: e.field } };
    throw e;
  }
}

/** A frame as the fixtures write it: the payload as text or hex, or by its size when the case pads it. */
function frameJson(f, padded) {
  if (f.kind === 'resume') return { kind: f.kind, lastReceived: f.lastReceived, secret: f.secret };
  if (f.kind !== 'data') return { ...f };
  const head = { kind: f.kind, seq: f.seq, ack: f.ack };
  if (padded) return typeof f.payload === 'string' ? { ...head, textBytes: Buffer.byteLength(f.payload) } : { ...head, binaryBytes: f.payload.length };
  return typeof f.payload === 'string' ? { ...head, text: f.payload } : { ...head, binary: Buffer.from(f.payload).toString('hex') };
}

/** A frame to encode from the fixtures' form. */
function frameOf(j, pad) {
  if (j.kind !== 'data') return j;
  let payload;
  if (pad) payload = pad.text ? 'A'.repeat(pad.count) : Buffer.alloc(pad.count, Number.parseInt(pad.byte, 16));
  else if (Array.isArray(j.textUnits)) payload = String.fromCharCode(...j.textUnits);
  else if (typeof j.text === 'string') payload = j.text;
  else payload = Buffer.from(j.binary, 'hex');
  return { kind: 'data', seq: j.seq, ack: j.ack, payload };
}

const caseBytes = (c) => {
  const head = Buffer.from(c.hex, 'hex');
  return c.pad ? Buffer.concat([head, Buffer.alloc(c.pad.count, Number.parseInt(c.pad.byte, 16))]) : head;
};

test('frames.json: the frame codec reads and writes every case as the engine and the RPA Supervisor do', () => {
  for (const c of resumeCases('frames.json')) {
    if (c.op === 'encode') {
      assert.deepEqual(outcome(() => encodeResumableFrame(frameOf(c.frame, c.pad)).toString('hex')), c.expect, c.name);
      continue;
    }
    assert.deepEqual(outcome(() => frameJson(decodeResumableFrame(caseBytes(c)), c.pad !== undefined)), c.expect, c.name);
    const value = c.expect.value;
    if (value && !c.pad) assert.equal(encodeResumableFrame(frameOf(value)).toString('hex'), c.hex, `${c.name}: writes back`);
    if (value && c.pad) assert.ok(encodeResumableFrame(decodeResumableFrame(caseBytes(c))).equals(caseBytes(c)), `${c.name}: writes back`);
  }
});

test('window.json: the window gives every step the result the shared cases say', () => {
  for (const c of resumeCases('window.json')) {
    const w = new ResumableWindow({ cap: c.cap, secret: c.secret });
    c.steps.forEach((s, i) => {
      const r = outcome(() => {
        switch (s.op) {
          case 'send': return w.send(s.bytes);
          case 'receive': return w.receive(s.seq, s.ack, s.bytes);
          case 'ack': return w.ack(s.ack);
          case 'ackDue': return w.ackDue();
          case 'takeAck': return w.takeAck();
          case 'drop': return w.drop();
          case 'reconnect': return w.reconnect();
          case 'resumed': return w.resumed(s.lastReceived);
          case 'resume': return w.resume(s.lastReceived, s.secret);
          case 'giveUp': return w.giveUp();
          case 'noresume': return w.peerGaveUp();
          case 'end': return w.end() ?? null;
          case 'state': return w.state();
          default: throw new Error(`unknown op ${s.op}`);
        }
      });
      assert.deepEqual(r.error ? r : r.value, s.expect, `${c.name}: step ${i} (${s.op})`);
    });
  }
});

/** The service sends `text(nonce)` (an open or a resume) on the machine leg; resolves with the data channel it opens. */
function machineOpens(service, channel, text) {
  const nonce = newNonce();
  const opened = new Promise((resolve) => service.channels.set(channel, { nonce, resolve }));
  service.machine.sendText(text(nonce));
  return opened;
}

/** The frames the machine sends on a data channel, decoded, as they come. */
function framesOf(conn) {
  const got = [];
  conn.on('binary', (b) => got.push(decodeResumableFrame(b)));
  return got;
}
const sendFrame = (conn, frame) => conn.sendBinary(encodeResumableFrame(frame));
const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
const answerOf = (f) => (f.kind === 'data' ? JSON.parse(f.payload) : undefined);

test('with frames: each request reaches the runner once across a drop; a wrong secret is refused and changes nothing; the resume sends what the worker lacks', async () => {
  const runner = new InProcessRunner({ methods: { slow: async () => { await sleep(150); return { done: true }; } } });
  const { machine, service } = await setup({ heartbeatMs: 60_000, features: ['resumable-channel'], frames: true, runner });
  await machine.connect(service.url);
  const channel = newChannelId();
  const secret = newSecret('channelSecret');
  const first = await machineOpens(service, channel, (nonce) => withChannelOffer(message.open(channel, nonce), { secret }));
  const got1 = framesOf(first);
  sendFrame(first, { kind: 'data', seq: 1, ack: 0, payload: rpc(1, 'run.begin', { runId: 'r1', leaseMs: 60_000 }) });
  assert.ok(await until(() => got1.length === 1));
  assert.deepEqual([got1[0].kind, got1[0].seq, got1[0].ack, answerOf(got1[0]).id], ['data', 1, 1, 1], 'the answer is data seq 1, acknowledging the request');
  // The connection drops (a close without an end) while the runner works on the next request.
  sendFrame(first, { kind: 'data', seq: 2, ack: 1, payload: rpc(2, 'slow', { runId: 'r1' }) });
  first.close(1001, '');
  assert.ok(await until(() => machine.held === channel), 'the machine holds the channel');
  assert.ok(await until(() => service.heartbeats.at(-1)?.channel === channel), 'its heartbeat names the channel');
  await sleep(200);

  const wrong = await machineOpens(service, channel, (nonce) => message.resume(channel, nonce));
  const gotWrong = framesOf(wrong);
  const wrongClosed = once(wrong, 'close');
  sendFrame(wrong, { kind: 'resume', lastReceived: 1, secret: newSecret('channelSecret') });
  await wrongClosed;
  assert.deepEqual(gotWrong, [{ kind: 'refuse', code: 'resume_refused' }]);
  assert.equal(machine.held, channel, 'a refused resume changes nothing: the channel is still held');

  const second = await machineOpens(service, channel, (nonce) => message.resume(channel, nonce));
  const got2 = framesOf(second);
  sendFrame(second, { kind: 'resume', lastReceived: 1, secret });
  assert.ok(await until(() => got2.length === 2));
  assert.deepEqual(got2[0], { kind: 'resumed', lastReceived: 2 }, 'the machine had the request of seq 2');
  assert.deepEqual([got2[1].kind, got2[1].seq, answerOf(got2[1]).result], ['data', 2, { done: true }], 'the answer made while the channel was down is sent');
  assert.equal(machine.held, undefined);
  // The worker sends seq 2 again: a duplicate, acknowledged at once, never handed to the runner.
  sendFrame(second, { kind: 'data', seq: 2, ack: 2, payload: rpc(2, 'slow', { runId: 'r1' }) });
  assert.ok(await until(() => got2.length === 3));
  assert.deepEqual(got2[2], { kind: 'ack', ack: 2 });
  sendFrame(second, { kind: 'data', seq: 3, ack: 2, payload: rpc(3, 'run.end', { runId: 'r1' }) });
  assert.ok(await until(() => got2.length === 4));
  assert.deepEqual([got2[3].seq, got2[3].ack, answerOf(got2[3]).result], [3, 3, {}]);
  const ended = once(second, 'close');
  sendFrame(second, { kind: 'end' });
  assert.equal((await ended)[0].code, 1000, 'an end is answered with a close 1000');
  assert.ok(await until(() => machine.channel === undefined), 'the channel is over');
  assert.deepEqual(runner.requests.map((r) => r.method), ['run.begin', 'slow', 'run.end'], 'each request reached the runner once');
});

test('with frames: a resumed connection whose first frame is not the resume is refused, and the channel waits on', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000, features: ['resumable-channel'], frames: true });
  await machine.connect(service.url);
  const channel = newChannelId();
  const secret = newSecret('channelSecret');
  const first = await machineOpens(service, channel, (nonce) => withChannelOffer(message.open(channel, nonce), { secret }));
  first.close(1001, '');
  assert.ok(await until(() => machine.held === channel));
  const bad = await machineOpens(service, channel, (nonce) => message.resume(channel, nonce));
  const got = framesOf(bad);
  const closed = once(bad, 'close');
  sendFrame(bad, { kind: 'data', seq: 1, ack: 0, payload: rpc(1, 'hello', {}) });
  assert.equal((await closed)[0].code, 4400);
  assert.deepEqual(got, [{ kind: 'refuse', code: 'invalid_message' }]);
  assert.equal(machine.held, channel);
  assert.deepEqual(machine.runner.requests, [], 'nothing reached the runner');
});
