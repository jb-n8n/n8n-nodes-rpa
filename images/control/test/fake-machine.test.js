// The fake machine (protocol/fake-machine.mjs) against a stand-in for RPA Control's service listener: it answers the
// challenge with its key, sends heartbeats, opens a data channel on `open` with a signature the service checks, runs
// an in-process runner over it that refuses a second run as busy, and stops on `revoked`. node:test, no dependencies.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { CONTROL_PATHS } from '../protocol/limits.mjs';
import {
  message, newChannelId, newNonce, newSecret, parseDataRequest, parseEnrollRequest, parseMachineMessage, secretHash, signedText,
  verifySignature,
} from '../protocol/messages.mjs';
import { acceptUpgrade } from '../protocol/ws.mjs';
import { FakeMachine, InProcessRunner } from '../protocol/fake-machine.mjs';

const MACHINE_ID = 'f3c1a8e0-5b7d-4c2e-9a61-0d4e8b2f7c39';
const POLICY_HASH = 'd'.repeat(64);

/**
 * The service side, as much as these tests need: the machine leg (challenge, auth checked against the registered key,
 * welcome, heartbeats) and data channels (signature checked against the open's nonce).
 */
async function startService({ publicKey }) {
  const s = { heartbeats: [], authTexts: [], machine: undefined, channels: new Map(), data: undefined, refused: [] };
  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const sockets = new Set();
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket);
    const path = req.url ?? '';
    if (path === CONTROL_PATHS.machine) {
      const conn = acceptUpgrade(req, socket, head);
      const nonce = newNonce();
      conn.sendText(message.challenge(nonce));
      conn.on('text', (text) => {
        const m = parseMachineMessage(text);
        if (m.type === 'auth') {
          const signed = signedText('machine', { machine: m.machine, nonce });
          s.authTexts.push(signed);
          if (m.machine !== MACHINE_ID || !verifySignature(publicKey, signed, m.signature)) {
            s.refused.push('auth');
            conn.close(4401, 'unauthorized');
            return;
          }
          s.machine = conn;
          conn.sendText(message.welcome({ machine: MACHINE_ID, name: 'BOTPC-01', pool: 'finance' }));
        } else {
          s.heartbeats.push(m);
        }
      });
      return;
    }
    let request;
    try {
      request = parseDataRequest(path, req.headers);
    } catch {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const pending = s.channels.get(request.channel);
    const signed = pending && signedText('data', { machine: request.machine, channel: request.channel, nonce: pending.nonce });
    if (!pending || request.machine !== MACHINE_ID || !verifySignature(publicKey, signed, request.signature)) {
      s.refused.push('data');
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    s.channels.delete(request.channel);
    s.data = acceptUpgrade(req, socket, head, { maxMessageBytes: 72 * 1024 * 1024 });
    pending.resolve(s.data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  s.url = `http://127.0.0.1:${server.address().port}`;
  /** Sends `open` and resolves with the service side of the data channel once the machine has opened it. */
  s.open = () => {
    const channel = newChannelId();
    const nonce = newNonce();
    const opened = new Promise((resolve) => s.channels.set(channel, { nonce, resolve }));
    s.machine.sendText(message.open(channel, nonce));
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
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  return check();
};

const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(opts = {}) {
  const machine = new FakeMachine({ machineId: MACHINE_ID, policyHash: POLICY_HASH, ...opts });
  const service = await startService({ publicKey: opts.registeredKey ?? machine.publicKey });
  cleanup.push(() => service.close(), () => machine.close());
  return { machine, service };
}

test('answers the challenge with a signature the registered key verifies', async () => {
  const { machine, service } = await setup();
  const welcome = await machine.connect(service.url);
  assert.deepEqual(welcome, { type: 'welcome', machine: MACHINE_ID, name: 'BOTPC-01', pool: 'finance' });
  assert.equal(service.authTexts.length, 1);
  assert.match(service.authTexts[0], new RegExp(`^rpa-control/1\nmachine\n${MACHINE_ID}\n[0-9a-f]{64}$`));
  assert.deepEqual(service.refused, []);
});

test('a machine whose key is not the registered one is refused', async () => {
  const other = FakeMachine.generateKey();
  const { machine, service } = await setup({ registeredKey: new FakeMachine({ machineId: MACHINE_ID, privateKey: other.privateKey }).publicKey });
  await assert.rejects(machine.connect(service.url), (e) => e.code === 4401 && e.reason === 'unauthorized');
  assert.deepEqual(service.refused, ['auth']);
});

test('sends a heartbeat at once after the welcome and then every interval', async () => {
  const { machine, service } = await setup({ heartbeatMs: 30, version: '0.3.0-beta.1', mode: 'signedIn', session: 'active' });
  await machine.connect(service.url);
  assert.ok(await until(() => service.heartbeats.length >= 3), 'three heartbeats');
  for (const hb of service.heartbeats) {
    assert.deepEqual(hb, {
      type: 'heartbeat', version: '0.3.0-beta.1', protocol: 'rpa-control/1', mode: 'signedIn', session: 'active', busy: false, policyHash: POLICY_HASH,
    });
  }
  assert.equal(machine.heartbeats, service.heartbeats.length);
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
  conn.close(1000, '');
  assert.ok(await until(() => machine.channel === undefined && service.heartbeats.at(-1).channel === undefined), 'the channel is gone');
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

test('stops on revoked', async () => {
  const { machine, service } = await setup({ heartbeatMs: 60_000 });
  await machine.connect(service.url);
  const revoked = once(machine, 'revoked');
  const closed = once(machine, 'close');
  service.machine.sendText(message.revoked());
  service.machine.close(4410, 'machine_revoked');
  await revoked;
  const [info] = await closed;
  assert.deepEqual(info, { code: 4410, reason: 'machine_revoked' });
  assert.equal(machine.connected, false);
});

test('makes an enrollment body whose proofs verify, also for a new key signed by the current one', () => {
  const current = FakeMachine.generateKey();
  const machine = new FakeMachine();
  const token = newSecret('enrollmentToken');
  const body = parseEnrollRequest(machine.enrollBody({ token, name: 'BOTPC-01', currentKey: current.privateKey }));
  const fields = { name: 'BOTPC-01', publicKey: machine.publicKey, tokenHash: secretHash(token) };
  assert.equal(body.publicKey, machine.publicKey);
  assert.equal(verifySignature(machine.publicKey, signedText('enroll', fields), body.proof), true);
  const currentKey = new FakeMachine({ privateKey: current.privateKey }).publicKey;
  assert.equal(verifySignature(currentKey, signedText('enroll-current-key', fields), body.currentKeyProof), true);
  assert.equal(verifySignature(currentKey, signedText('enroll', fields), body.currentKeyProof), false);
  assert.equal(Object.hasOwn(parseEnrollRequest(machine.enrollBody({ token, name: 'BOTPC-01' })), 'currentKeyProof'), false);
});
