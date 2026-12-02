// The test double's WebSocket (protocol/ws.mjs): frame lengths at every size boundary, fragments, masking, refusals
// and their close codes, pings, header injection, and a large message in reasonable time. node:test, no dependencies.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { acceptUpgrade, CLOSE, encodeFrame, FrameReader, OPCODE, openWebSocket, refuseUpgrade, UpgradeRefusedError } from '../protocol/ws.mjs';

const MiB = 1024 * 1024;

test('frames of 0, 125, 126, 65,535, 65,536 and 70,000 bytes read back, masked and not', () => {
  for (const len of [0, 125, 126, 65_535, 65_536, 70_000]) {
    for (const mask of [true, false]) {
      const payload = Buffer.alloc(len, 0x61 + (len % 26));
      const frame = encodeFrame(OPCODE.binary, payload, mask);
      const headLen = len < 126 ? 2 : len < 65_536 ? 4 : 10;
      assert.equal(frame.length, headLen + (mask ? 4 : 0) + len);
      const reader = new FrameReader(mask, 1024 * 1024);
      // One byte at a time for the small ones, in uneven chunks for the large ones.
      const step = len < 200 ? 1 : 4093;
      const out = [];
      for (let i = 0; i < frame.length; i += step) out.push(...reader.push(frame.subarray(i, i + step)));
      assert.equal(out.length, 1, `${len} ${mask}`);
      assert.equal(out[0].opcode, OPCODE.binary);
      assert.ok(out[0].payload.equals(payload), `${len} ${mask}`);
    }
  }
});

test('a masked frame is unmasked with its key, whatever the length modulo 4', () => {
  for (const len of [1, 2, 3, 4, 5, 6, 7]) {
    const payload = Buffer.from('abcdefg'.slice(0, len));
    const frame = encodeFrame(OPCODE.text, payload, true);
    assert.notDeepEqual(frame.subarray(-len), payload);
    assert.equal(new FrameReader(true, 100).push(frame)[0].payload.toString(), payload.toString());
  }
});

test('fragments are joined, with control frames between them', () => {
  const reader = new FrameReader(false, 100);
  const out = [
    ...reader.push(encodeFrame(OPCODE.text, Buffer.from('hel'), false, false)),
    ...reader.push(encodeFrame(OPCODE.ping, Buffer.from('p'), false)),
    ...reader.push(encodeFrame(OPCODE.continuation, Buffer.from('lo'), false, true)),
  ];
  assert.deepEqual(out.map((f) => [f.opcode, f.payload.toString()]), [[OPCODE.ping, 'p'], [OPCODE.text, 'hello']]);
});

test('protocol breaches throw with 1002, an oversized message with 1009', () => {
  const breach = (bytes, expectMasked = false, max = 100) => {
    try {
      new FrameReader(expectMasked, max).push(bytes);
      return 'none';
    } catch (e) {
      return e.closeCode;
    }
  };
  const reserved = encodeFrame(OPCODE.text, Buffer.from('x'), false);
  reserved[0] |= 0x40;
  assert.equal(breach(reserved), CLOSE.protocolError);
  assert.equal(breach(encodeFrame(OPCODE.text, Buffer.from('x'), true)), CLOSE.protocolError, 'a masked frame from a server');
  assert.equal(breach(encodeFrame(OPCODE.text, Buffer.from('x'), false), true), CLOSE.protocolError, 'an unmasked frame from a client');
  assert.equal(breach(encodeFrame(OPCODE.continuation, Buffer.from('x'), false)), CLOSE.protocolError);
  assert.equal(breach(encodeFrame(OPCODE.ping, Buffer.alloc(126), false), false, 1000), CLOSE.protocolError);
  assert.equal(breach(encodeFrame(0x3, Buffer.from('x'), false)), CLOSE.protocolError, 'an unknown opcode');
  assert.equal(breach(encodeFrame(OPCODE.text, Buffer.alloc(101), false)), CLOSE.tooBig);
  assert.equal(breach(Buffer.concat([encodeFrame(OPCODE.text, Buffer.alloc(60), false, false), encodeFrame(OPCODE.continuation, Buffer.alloc(60), false)])), CLOSE.tooBig);
  // A length field of 2^63 is refused before any byte of it arrives.
  const huge = Buffer.from([0x82, 127, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  assert.equal(breach(huge), CLOSE.tooBig);
  assert.equal(breach(encodeFrame(OPCODE.text, Buffer.alloc(100), false)), 'none');
});

test('a 64 MiB message in 64 KiB chunks is read in under 2 seconds', () => {
  const frame = encodeFrame(OPCODE.text, Buffer.alloc(64 * MiB, 0x61), true);
  const reader = new FrameReader(true, 72 * MiB);
  const started = performance.now();
  const out = [];
  for (let i = 0; i < frame.length; i += 65_536) out.push(...reader.push(frame.subarray(i, i + 65_536)));
  const ms = performance.now() - started;
  assert.equal(out.length, 1);
  assert.equal(out[0].payload.length, 64 * MiB);
  assert.ok(ms < 2000, `${ms.toFixed(0)} ms`);
});

// ---- over a socket

const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** A server that hands each upgrade to `onUpgrade(req, socket, head)`. */
async function serve(onUpgrade) {
  const server = createServer((_req, res) => res.end());
  const sockets = new Set();
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket);
    onUpgrade(req, socket, head);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => new Promise((resolve) => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return `ws://127.0.0.1:${server.address().port}`;
}

async function pair(options = {}) {
  let server;
  const accepted = new Promise((resolve) => { server = resolve; });
  const url = await serve((req, socket, head) => server(acceptUpgrade(req, socket, head, options)));
  const { conn } = await openWebSocket(`${url}/x`);
  cleanup.push(() => conn.destroy());
  conn.start();
  return { client: conn, server: await accepted };
}

test('text both ways, a ping is answered with a pong, and a close carries its code and reason', async () => {
  const { client, server } = await pair();
  const got = once(server, 'text');
  client.sendText('héllo');
  assert.deepEqual(await got, ['héllo']);
  const pong = once(server, 'pong');
  server.ping(Buffer.from('p1'));
  assert.equal((await pong)[0].toString(), 'p1');
  const closed = once(client, 'close');
  server.close(4410, 'machine_revoked');
  assert.deepEqual((await closed)[0], { code: 4410, reason: 'machine_revoked' });
});

test('text that is not UTF-8 closes the connection with 1007', async () => {
  const url = await serve((req, socket, head) => {
    acceptUpgrade(req, socket, head);
    // Raw bytes: a text frame holding 0xff.
    socket.write(encodeFrame(OPCODE.text, Buffer.from([0x61, 0xff]), false));
  });
  const { conn } = await openWebSocket(`${url}/x`);
  cleanup.push(() => conn.destroy());
  const texts = [];
  conn.on('text', (t) => texts.push(t));
  const closed = once(conn, 'close');
  conn.start();
  assert.equal((await closed)[0].code, CLOSE.invalidData);
  assert.deepEqual(texts, []);
});

test('a message over the limit closes with 1009', async () => {
  const { client, server } = await pair({ maxMessageBytes: 1000 });
  const closed = once(server, 'close');
  client.sendText('x'.repeat(1001));
  assert.equal((await closed)[0].code, CLOSE.tooBig);
});

test('header values with CR, LF or NUL are refused, in both directions', async () => {
  const url = await serve((req, socket, head) => {
    assert.throws(() => acceptUpgrade(req, socket, head, { headers: { 'X-A': 'a\r\nX-Injected: 1' } }), TypeError);
    refuseUpgrade(socket, 400, { error: 'invalid_message', message: '' });
  });
  await assert.rejects(openWebSocket(`${url}/x`, { headers: { 'X-A': 'a\nb' } }), TypeError);
  await assert.rejects(openWebSocket(`${url}/x`, { headers: { 'X-A': 'a\0b' } }), TypeError);
  await assert.rejects(openWebSocket(`${url}/x`), (e) => e instanceof UpgradeRefusedError && e.status === 400 && JSON.parse(e.body).error === 'invalid_message');
});

test('a large message waits for the socket to drain and arrives whole', async () => {
  const { client, server } = await pair({ maxMessageBytes: 72 * MiB });
  const texts = [];
  const both = new Promise((resolve) => server.on('text', (t) => { texts.push(t); if (texts.length === 2) resolve(); }));
  client.sendText('a'.repeat(8 * MiB));
  assert.ok(client.bufferedAmount > 0, 'the socket did not take it all at once');
  client.sendText('b');
  await both;
  assert.deepEqual(texts.map((t) => t.length), [8 * MiB, 1]);
});
