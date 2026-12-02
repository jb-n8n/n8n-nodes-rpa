// A minimal RFC 6455 WebSocket for the fake machine and the tests: the handshake, the frame format, and a connection
// that sends and receives text messages. Zero dependencies (RPA Control itself uses the ws package). Binary messages
// are received and passed on; extensions are not used.

import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { CONTROL_LIMITS } from './limits.mjs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = Object.freeze({ continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa });

export const acceptKey = (key) => createHash('sha1').update(key + GUID).digest('base64');
export const newKey = () => randomBytes(16).toString('base64');

/** One frame. A client masks its frames (`mask: true`), a server does not. */
export function encodeFrame(opcode, payload, mask) {
  const len = payload.length;
  const head = Buffer.alloc(2 + (len < 126 ? 0 : len < 65_536 ? 2 : 8) + (mask ? 4 : 0));
  head[0] = 0x80 | (opcode & 0x0f);
  let at = 2;
  if (len < 126) head[1] = len;
  else if (len < 65_536) { head[1] = 126; head.writeUInt16BE(len, 2); at = 4; }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); at = 10; }
  if (!mask) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  const key = randomBytes(4);
  key.copy(head, at);
  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) body[i] = payload[i] ^ key[i & 3];
  return Buffer.concat([head, body]);
}

/** Splits a byte stream into frames and joins fragmented messages; a message over maxMessageBytes throws. */
export class FrameReader {
  #buf = Buffer.alloc(0);
  #parts = [];
  #partsBytes = 0;
  #partOpcode = 0;

  constructor(expectMasked, maxMessageBytes) {
    this.expectMasked = expectMasked;
    this.maxMessageBytes = maxMessageBytes;
  }

  push(chunk) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    const out = [];
    for (;;) {
      const frame = this.#next();
      if (!frame) return out;
      if (frame.opcode >= 0x8) {
        if (!frame.fin || frame.payload.length > 125) throw new Error('invalid control frame');
        out.push(frame);
        continue;
      }
      if (frame.opcode === OPCODE.continuation) {
        if (!this.#partOpcode) throw new Error('continuation without a message');
      } else {
        if (this.#partOpcode) throw new Error('new message inside a fragmented one');
        this.#partOpcode = frame.opcode;
      }
      this.#partsBytes += frame.payload.length;
      if (this.#partsBytes > this.maxMessageBytes) throw new Error(`message larger than ${this.maxMessageBytes} bytes`);
      this.#parts.push(frame.payload);
      if (frame.fin) {
        out.push({ fin: true, opcode: this.#partOpcode, payload: Buffer.concat(this.#parts) });
        this.#parts = [];
        this.#partsBytes = 0;
        this.#partOpcode = 0;
      }
    }
  }

  #next() {
    const b = this.#buf;
    if (b.length < 2) return undefined;
    if ((b[0] & 0x70) !== 0) throw new Error('reserved bits set');
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    if (masked !== this.expectMasked) throw new Error(masked ? 'server frames must not be masked' : 'client frames must be masked');
    let len = b[1] & 0x7f;
    let at = 2;
    if (len === 126) {
      if (b.length < 4) return undefined;
      len = b.readUInt16BE(2);
      at = 4;
    } else if (len === 127) {
      if (b.length < 10) return undefined;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(this.maxMessageBytes)) throw new Error(`message larger than ${this.maxMessageBytes} bytes`);
      len = Number(big);
      at = 10;
    }
    if (len > this.maxMessageBytes) throw new Error(`message larger than ${this.maxMessageBytes} bytes`);
    const keyAt = at;
    if (masked) at += 4;
    if (b.length < at + len) return undefined;
    let payload = Buffer.from(b.subarray(at, at + len));
    if (masked) for (let i = 0; i < len; i++) payload[i] ^= b[keyAt + (i & 3)];
    this.#buf = b.subarray(at + len);
    return { fin, opcode, payload };
  }
}

/**
 * One WebSocket connection over an upgraded socket. `client`: this end masks what it sends and expects unmasked
 * frames. Events: text (string), binary (Buffer), close ({ code, reason }), once.
 */
export class WsConnection extends EventEmitter {
  #socket;
  #client;
  #reader;
  #closed = false;
  #closeInfo = { code: 1006, reason: '' };
  #head;
  #started = false;

  /** `paused`: nothing is read (and no event emitted) until start(), so the caller can attach its listeners first. */
  constructor(socket, { client, head, maxMessageBytes = CONTROL_LIMITS.maxControlMessageBytes, paused = false }) {
    super();
    this.#socket = socket;
    this.#client = client;
    this.#reader = new FrameReader(!client, maxMessageBytes);
    this.#head = head;
    socket.on('error', () => undefined);
    if (!paused) queueMicrotask(() => this.start());
    else socket.pause?.();
  }

  /** Starts reading: the bytes that came with the upgrade answer first. */
  start() {
    if (this.#started) return this;
    this.#started = true;
    const socket = this.#socket;
    socket.on('data', (chunk) => this.#onData(chunk));
    // The peer is gone once it ends its side: no half-open connection.
    socket.on('end', () => socket.destroy());
    socket.on('close', () => {
      if (this.#closed) return;
      this.#closed = true;
      this.emit('close', this.#closeInfo);
    });
    if (this.#head?.length) this.#onData(this.#head);
    socket.resume?.();
    if (socket.destroyed && !this.#closed) {
      this.#closed = true;
      this.emit('close', this.#closeInfo);
    }
    return this;
  }

  get closed() {
    return this.#closed;
  }

  #onData(chunk) {
    let frames;
    try {
      frames = this.#reader.push(chunk);
    } catch {
      this.close(1002, 'protocol error');
      return;
    }
    for (const f of frames) {
      if (f.opcode === OPCODE.text) this.emit('text', f.payload.toString('utf8'));
      else if (f.opcode === OPCODE.binary) this.emit('binary', f.payload);
      else if (f.opcode === OPCODE.ping) this.#send(OPCODE.pong, f.payload);
      else if (f.opcode === OPCODE.close) {
        this.#closeInfo = f.payload.length >= 2 ? { code: f.payload.readUInt16BE(0), reason: f.payload.subarray(2).toString('utf8') } : { code: 1005, reason: '' };
        this.#send(OPCODE.close, f.payload.subarray(0, 2));
        this.#socket.end();
      }
    }
  }

  #send(opcode, payload) {
    if (!this.#socket.destroyed && this.#socket.writable) this.#socket.write(encodeFrame(opcode, payload, this.#client));
  }

  sendText(text) {
    this.#send(OPCODE.text, Buffer.from(text, 'utf8'));
  }

  /** Sends a close frame with the code and reason, and ends the socket. */
  close(code = 1000, reason = '') {
    if (this.#closed) return;
    this.#closeInfo = { code, reason };
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    this.#send(OPCODE.close, payload);
    this.#socket.end();
    setTimeout(() => this.#socket.destroy(), 1000).unref();
  }

  destroy() {
    this.#socket.destroy();
  }
}

/** The server side: answers the upgrade request with 101 (and `headers`) and returns the connection. */
export function acceptUpgrade(req, socket, head, { headers = {}, maxMessageBytes } = {}) {
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(String(req.headers['sec-websocket-key'] ?? ''))}\r\n${extra}\r\n`);
  return new WsConnection(socket, { client: false, head, maxMessageBytes });
}

/** An answer other than 101: the status, and the body when there is one (the protocol's JSON error). */
export class UpgradeRefusedError extends Error {
  constructor(status, body) {
    super(`the upgrade was refused with HTTP ${status}`);
    this.name = 'UpgradeRefusedError';
    this.status = status;
    this.body = body;
  }
}

/**
 * The client side: opens `url` (ws:, wss:, http: or https:) as a WebSocket with `headers`. `tls` is passed to the TLS
 * connection (ca, servername). Resolves with the connection, paused (attach listeners, then call start()), and the
 * 101's headers; rejects with UpgradeRefusedError.
 */
export function openWebSocket(url, { headers = {}, tls = {}, maxMessageBytes } = {}) {
  const u = new URL(url);
  const secure = u.protocol === 'wss:' || u.protocol === 'https:';
  const key = newKey();
  return new Promise((resolve, reject) => {
    const req = (secure ? httpsRequest : httpRequest)({
      host: u.hostname, port: u.port || (secure ? 443 : 80), path: `${u.pathname}${u.search}`, method: 'GET',
      headers: { ...headers, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
      ...(secure ? tls : {}),
    });
    req.on('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== acceptKey(key)) {
        socket.destroy();
        reject(new Error('the answer is not a valid WebSocket upgrade'));
        return;
      }
      resolve({ conn: new WsConnection(socket, { client: true, head, maxMessageBytes, paused: true }), headers: res.headers });
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => reject(new UpgradeRefusedError(res.statusCode, Buffer.concat(chunks).toString('utf8'))));
    });
    req.on('error', reject);
    req.end();
  });
}
