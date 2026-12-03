// The test double's WebSocket (protocol/ws.mjs): frame lengths at every size boundary, fragments, masking, refusals
// and their close codes, pings, header injection, and a large message in reasonable time. node:test, no dependencies.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { createServer, request } from 'node:http';
import {
  acceptKey, acceptUpgrade, CLOSE, CLOSE_HANDSHAKE_TIMEOUT_MS, encodeFrame, FrameReader, HANDSHAKE_TIMEOUT_MS, MAX_REFUSAL_BODY_BYTES, OPCODE,
  openWebSocket, refuseUpgrade, UpgradeRefusedError, WsConnection,
} from '../protocol/ws.mjs';
import { CONTROL_LIMITS } from '../protocol/limits.mjs';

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
    // On the wire the payload is XORed with the frame's own key (bytes 2 to 5 of a short masked frame). Compared with
    // that, not with "differs from the payload": a random key whose first byte is 0 leaves a one-byte payload as it is.
    const key = frame.subarray(2, 6);
    assert.deepEqual(frame.subarray(-len), Buffer.from(payload.map((b, k) => b ^ key[k % 4])));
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
  for (const bit of [0x40, 0x20, 0x10]) {
    const reserved = encodeFrame(OPCODE.text, Buffer.from('x'), false);
    reserved[0] |= bit;
    assert.equal(breach(reserved), CLOSE.protocolError, `reserved bit ${bit}`);
  }
  assert.equal(breach(Buffer.concat([encodeFrame(OPCODE.text, Buffer.from('a'), false, false), encodeFrame(OPCODE.text, Buffer.from('b'), false)])), CLOSE.protocolError, 'a new message inside a fragmented one');
  assert.equal(breach(Buffer.concat([encodeFrame(OPCODE.ping, Buffer.from('p'), false, false)])), CLOSE.protocolError, 'a fragmented ping');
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

const breachOf = (frames, { expectMasked = false, max = 1000, maxFragments } = {}) => {
  const reader = new FrameReader(expectMasked, max, maxFragments);
  try {
    for (const f of frames) reader.push(f);
    return 'none';
  } catch (e) {
    return e.closeCode;
  }
};

test('a message has at most maxFragments fragments (more: 1009), and no empty fragment but the last (1002)', () => {
  assert.equal(CONTROL_LIMITS.maxFragments, 8192);
  const frag = (n, last) => [
    encodeFrame(OPCODE.text, Buffer.from('a'), false, false),
    ...Array.from({ length: n - 2 }, () => encodeFrame(OPCODE.continuation, Buffer.from('a'), false, false)),
    encodeFrame(OPCODE.continuation, last, false, true),
  ];
  assert.equal(breachOf(frag(8192, Buffer.from('a')), { max: MiB }), 'none');
  assert.equal(breachOf(frag(8193, Buffer.from('a')), { max: MiB }), CLOSE.tooBig);
  assert.equal(breachOf(frag(3, Buffer.alloc(0))), 'none', 'an empty last fragment');
  assert.equal(breachOf([encodeFrame(OPCODE.text, Buffer.alloc(0), false, true)]), 'none', 'an empty message');
  assert.equal(breachOf([encodeFrame(OPCODE.text, Buffer.alloc(0), false, false)]), CLOSE.protocolError, 'an empty first fragment');
  assert.equal(breachOf([encodeFrame(OPCODE.text, Buffer.from('a'), false, false), encodeFrame(OPCODE.continuation, Buffer.alloc(0), false, false)]), CLOSE.protocolError);
  assert.equal(breachOf(frag(4, Buffer.from('a')), { maxFragments: 3 }), CLOSE.tooBig);
});

test('a control frame over 125 bytes is refused on its header, before its payload arrives', () => {
  for (const opcode of [OPCODE.ping, OPCODE.pong, OPCODE.close]) {
    // The header of a 126-byte control frame and nothing else.
    assert.equal(breachOf([Buffer.from([0x80 | opcode, 126, 0, 126])]), CLOSE.protocolError);
    assert.equal(breachOf([Buffer.from([0x80 | opcode, 127, 0, 0, 0, 0, 0, 0, 0, 126])]), CLOSE.protocolError);
  }
  // A fragmented ping, header only.
  assert.equal(breachOf([Buffer.from([OPCODE.ping, 1])]), CLOSE.protocolError);
  // A data frame over the limit, header only.
  assert.equal(breachOf([Buffer.from([0x81, 126, 0x03, 0xe9])], { max: 1000 }), CLOSE.tooBig);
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

test('a leading BOM in a text message reaches the listener, which can refuse it', async () => {
  const url = await serve((req, socket, head) => {
    acceptUpgrade(req, socket, head);
    socket.write(encodeFrame(OPCODE.text, Buffer.from('﻿{"type":"revoked"}', 'utf8'), false));
  });
  const { conn } = await openWebSocket(`${url}/x`);
  cleanup.push(() => conn.destroy());
  const got = once(conn, 'text');
  conn.start();
  const [text] = await got;
  assert.equal(text.charCodeAt(0), 0xfeff);
});

test('a close frame with an invalid code is answered with 1002', async () => {
  for (const code of [0, 999, 1004, 1005, 1006, 1015, 2999, 5000, 65535]) {
    const url = await serve((req, socket, head) => {
      acceptUpgrade(req, socket, head);
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      socket.write(encodeFrame(OPCODE.close, payload, false));
    });
    const { conn } = await openWebSocket(`${url}/x`);
    cleanup.push(() => conn.destroy());
    const closed = once(conn, 'close');
    conn.start();
    assert.equal((await closed)[0].code, CLOSE.protocolError, String(code));
  }
  for (const code of [1000, 1003, 1007, 1014, 3000, 4999]) {
    const url = await serve((req, socket, head) => {
      acceptUpgrade(req, socket, head);
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      socket.write(encodeFrame(OPCODE.close, payload, false));
    });
    const { conn } = await openWebSocket(`${url}/x`);
    cleanup.push(() => conn.destroy());
    const closed = once(conn, 'close');
    conn.start();
    assert.equal((await closed)[0].code, code, String(code));
  }
});

test('an upgrade without a well-formed Sec-WebSocket-Key gets 400, not 101', async () => {
  const results = [];
  const url = await serve((req, socket, head) => results.push(acceptUpgrade(req, socket, head)));
  const { port } = new URL(url);
  for (const key of ['bad', 'AAAAAAAAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAAAA', `${'A'.repeat(22)}==x`]) {
    const status = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/x', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' } });
      req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
      req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 400, key);
  }
  assert.deepEqual(results, [undefined, undefined, undefined, undefined]);
});

test('a peer that pings and does not read is cut off once the pong backlog is full', () => {
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false, writable: true, writableLength: 0,
    write: () => false, end() {}, pause() {}, resume() {},
    destroy() { this.destroyed = true; this.emit('close'); },
  });
  const conn = new WsConnection(socket, { client: false, paused: true });
  const closed = [];
  conn.on('close', (info) => closed.push(info));
  conn.start();
  for (let i = 0; i < 300 && !socket.destroyed; i++) socket.emit('data', encodeFrame(OPCODE.ping, Buffer.from('p'), true));
  assert.equal(socket.destroyed, true);
  assert.equal(closed.length, 1);
});

test('a refusal body is read up to 64 KiB', async () => {
  const url = await serve((_req, socket) => {
    const body = 'x'.repeat(4 * MiB);
    socket.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  });
  await assert.rejects(openWebSocket(`${url}/x`), (e) => e instanceof UpgradeRefusedError && e.status === 502 && e.body.length === MAX_REFUSAL_BODY_BYTES);
  assert.equal(MAX_REFUSAL_BODY_BYTES, 64 * 1024);
  assert.equal(MAX_REFUSAL_BODY_BYTES, CONTROL_LIMITS.maxRefusalBodyBytes);
});

test('a refusal keeps every header line, so a header given twice is seen twice', async () => {
  const url = await serve((_req, socket) => refuseUpgrade(socket, 503, { error: 'not_leader', message: '' }, { 'Retry-After': '7', 'retry-after': '9' }));
  const e = await openWebSocket(`${url}/x`).catch((x) => x);
  assert.ok(e instanceof UpgradeRefusedError);
  assert.deepEqual(e.headerValues('Retry-After'), ['7', '9']);
  assert.deepEqual(e.headerValues('X-Other'), []);
});

test('a handshake that gets no answer fails after the timeout, by default the protocol\'s connect timeout', async () => {
  assert.equal(HANDSHAKE_TIMEOUT_MS, CONTROL_LIMITS.connectTimeoutMs);
  const url = await serve(() => undefined);
  const started = Date.now();
  await assert.rejects(openWebSocket(`${url}/x`, { handshakeTimeoutMs: 100 }), /no answer to the WebSocket handshake/);
  assert.ok(Date.now() - started < 2000);
});

test('a refusal whose body ends before its Content-Length is no answer, at once', { timeout: 10_000 }, async () => {
  const url = await serve((_req, socket) => {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 100\r\n\r\n0123456789');
    setTimeout(() => socket.destroy(), 20);
  });
  const started = Date.now();
  const e = await openWebSocket(`${url}/x`, { handshakeTimeoutMs: 5000 }).catch((x) => x);
  assert.ok(!(e instanceof UpgradeRefusedError), 'not read as a refusal');
  assert.match(e.message, /the refusal ended before its body did/);
  assert.ok(Date.now() - started < 2000, 'not left to the timeout');
});

test('the connect timeout runs from the dial to the end of a refusal\'s body: a body that trickles in fails', { timeout: 10_000 }, async () => {
  const url = await serve((_req, socket) => {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 1000\r\n\r\n');
    const drip = setInterval(() => (socket.destroyed ? clearInterval(drip) : socket.write('x')), 20);
    socket.on('close', () => clearInterval(drip));
  });
  const started = Date.now();
  await assert.rejects(openWebSocket(`${url}/x`, { handshakeTimeoutMs: 200 }), /no answer to the WebSocket handshake within 200 ms/);
  const took = Date.now() - started;
  assert.ok(took >= 150 && took < 2000, `${took} ms`);
});

test('a peer that sends a close frame and holds the connection is cut off after the close handshake limit', { timeout: 10_000 }, async () => {
  assert.equal(CLOSE_HANDSHAKE_TIMEOUT_MS, CONTROL_LIMITS.closeHandshakeTimeoutMs);
  const url = await serve((req, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}\r\n\r\n`);
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(1012, 0);
    socket.write(encodeFrame(OPCODE.close, payload, false));
    // Never ends its side and never reads.
    socket.pause();
  });
  const { conn } = await openWebSocket(`${url}/x`);
  cleanup.push(() => conn.destroy());
  const started = Date.now();
  const closed = once(conn, 'close');
  conn.start();
  const [info] = await closed;
  const took = Date.now() - started;
  assert.equal(info.code, 1012);
  assert.ok(took >= CLOSE_HANDSHAKE_TIMEOUT_MS - 100 && took < CLOSE_HANDSHAKE_TIMEOUT_MS + 2000, `${took} ms`);
});

test('a 101 that names a sub-protocol or an extension the client did not offer is refused', async () => {
  for (const headers of [{ 'Sec-WebSocket-Protocol': 'rpa-control' }, { 'Sec-WebSocket-Extensions': 'permessage-deflate' }]) {
    const url = await serve((req, socket, head) => acceptUpgrade(req, socket, head, { headers }));
    await assert.rejects(openWebSocket(`${url}/x`), /sub-protocol or an extension/, JSON.stringify(headers));
  }
  const url = await serve((req, socket, head) => acceptUpgrade(req, socket, head));
  const { conn } = await openWebSocket(`${url}/x`);
  conn.destroy();
});

test('the message limit can be raised on an open connection (4 KiB before authentication, more after it)', async () => {
  const { client, server } = await pair();
  client.maxMessageBytes = 4096;
  const closed = once(client, 'close');
  const got = [];
  client.on('text', (t) => got.push(t.length));
  server.sendText('a'.repeat(4096));
  await once(client, 'text');
  client.maxMessageBytes = 8192;
  assert.equal(client.maxMessageBytes, 8192);
  server.sendText('b'.repeat(8192));
  await once(client, 'text');
  server.sendText('c'.repeat(8193));
  const [info] = await closed;
  assert.equal(info.code, CLOSE.tooBig);
  assert.equal(client.initiatedClose, true);
  assert.deepEqual(got, [4096, 8192]);
});

test('a close reason that is not UTF-8 is answered with 1007, a 1-byte close payload with 1002', async () => {
  for (const [payload, expected] of [[Buffer.from([0x03, 0xe8, 0xff]), CLOSE.invalidData], [Buffer.from([0x03]), CLOSE.protocolError]]) {
    const url = await serve((req, socket, head) => {
      acceptUpgrade(req, socket, head);
      socket.write(encodeFrame(OPCODE.close, payload, false));
    });
    const { conn } = await openWebSocket(`${url}/x`);
    cleanup.push(() => conn.destroy());
    const closed = once(conn, 'close');
    conn.start();
    assert.equal((await closed)[0].code, expected, payload.toString('hex'));
  }
});

test('while the socket is full, frames wait and go out in order on drain', () => {
  const written = [];
  let full = true;
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false, writable: true, writableLength: 0,
    write(frame) { written.push(frame); return !full; }, end() {}, pause() {}, resume() {}, destroy() { this.destroyed = true; },
  });
  const conn = new WsConnection(socket, { client: false, paused: true });
  conn.sendText('one');
  conn.sendText('two');
  conn.sendText('three');
  assert.equal(written.length, 1, 'nothing more is written until the socket drains');
  assert.ok(conn.bufferedAmount > 0);
  full = false;
  socket.emit('drain');
  const reader = new FrameReader(false, 100);
  assert.deepEqual(written.flatMap((f) => reader.push(f)).map((f) => f.payload.toString()), ['one', 'two', 'three']);
});
