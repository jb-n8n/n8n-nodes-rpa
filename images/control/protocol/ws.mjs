// A minimal RFC 6455 WebSocket for the fake machine and the tests: the handshake, the frame format, and a connection
// that sends and receives messages. It is a zero-dependency test double, so the fakes run with plain `node --test`;
// RPA Control itself uses the ws package. The engine has its own client in packages/engine/src/desktop/ws.ts (the
// engine is packaged alone): this file follows that one's frame reader. Extensions are not used.

import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { CONTROL_LIMITS } from './limits.mjs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = Object.freeze({ continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa });
/** The close codes this file ends a connection with when the peer breaks the protocol. */
export const CLOSE = Object.freeze({ protocolError: 1002, invalidData: 1007, tooBig: 1009 });

export const acceptKey = (key) => createHash('sha1').update(key + GUID).digest('base64');
export const newKey = () => randomBytes(16).toString('base64');

/** One frame. A client masks its frames (`mask: true`), a server does not. */
export function encodeFrame(opcode, payload, mask, fin = true) {
  const len = payload.length;
  const head = Buffer.alloc(2 + (len < 126 ? 0 : len < 65_536 ? 2 : 8) + (mask ? 4 : 0));
  head[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  let at = 2;
  if (len < 126) head[1] = len;
  else if (len < 65_536) { head[1] = 126; head.writeUInt16BE(len, 2); at = 4; }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); at = 10; }
  if (!mask) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  const key = randomBytes(4);
  key.copy(head, at);
  return Buffer.concat([head, masked(payload, key)]);
}

/** The payload XORed with the 4-byte key, 4 bytes at a time where the length allows. */
function masked(payload, key) {
  const out = Buffer.allocUnsafe(payload.length);
  const k = key.readUInt32LE(0);
  const words = payload.length >>> 2;
  for (let i = 0; i < words; i++) out.writeUInt32LE((payload.readUInt32LE(i * 4) ^ k) >>> 0, i * 4);
  for (let i = words * 4; i < payload.length; i++) out[i] = payload[i] ^ key[i & 3];
  return out;
}

/** The peer broke the protocol; `closeCode` is what the connection is closed with. */
export class WsProtocolError extends Error {
  constructor(message, closeCode = CLOSE.protocolError) {
    super(message);
    this.name = 'WsProtocolError';
    this.closeCode = closeCode;
  }
}

/**
 * Splits a byte stream into frames and joins fragmented messages. Received chunks are kept as a list and joined only
 * once they hold a whole frame, so a large message costs one copy, not one per chunk. A message over maxMessageBytes
 * throws (close 1009).
 */
export class FrameReader {
  #chunks = [];
  #pending = 0;
  #buf = Buffer.alloc(0);
  /** Bytes the next frame needs before parsing is worth trying (0: not known yet). */
  #need = 0;
  #parts = [];
  #partsBytes = 0;
  #partOpcode = 0;

  constructor(expectMasked, maxMessageBytes) {
    this.expectMasked = expectMasked;
    this.maxMessageBytes = maxMessageBytes;
  }

  /** Feeds bytes; returns the complete messages (text and binary joined) and control frames, in order. */
  push(chunk) {
    this.#chunks.push(chunk);
    this.#pending += chunk.length;
    const out = [];
    if (this.#pending < this.#need) return out;
    this.#buf = this.#chunks.length === 1 ? this.#chunks[0] : Buffer.concat(this.#chunks, this.#pending);
    this.#chunks = [];
    this.#pending = 0;
    for (;;) {
      const frame = this.#next();
      if (!frame) {
        if (this.#buf.length) { this.#chunks = [this.#buf]; this.#pending = this.#buf.length; }
        this.#buf = Buffer.alloc(0);
        return out;
      }
      if (frame.opcode >= 0x8) {
        if (!frame.fin || frame.payload.length > 125) throw new WsProtocolError('invalid control frame');
        if (![OPCODE.close, OPCODE.ping, OPCODE.pong].includes(frame.opcode)) throw new WsProtocolError('unknown opcode');
        out.push(frame);
        continue;
      }
      if (frame.opcode === OPCODE.continuation) {
        if (!this.#partOpcode) throw new WsProtocolError('continuation without a message');
      } else {
        if (frame.opcode !== OPCODE.text && frame.opcode !== OPCODE.binary) throw new WsProtocolError('unknown opcode');
        if (this.#partOpcode) throw new WsProtocolError('new message inside a fragmented one');
        this.#partOpcode = frame.opcode;
      }
      this.#partsBytes += frame.payload.length;
      if (this.#partsBytes > this.maxMessageBytes) throw new WsProtocolError(`message larger than ${this.maxMessageBytes} bytes`, CLOSE.tooBig);
      this.#parts.push(frame.payload);
      if (frame.fin) {
        out.push({ fin: true, opcode: this.#partOpcode, payload: this.#parts.length === 1 ? this.#parts[0] : Buffer.concat(this.#parts) });
        this.#parts = [];
        this.#partsBytes = 0;
        this.#partOpcode = 0;
      }
    }
  }

  #next() {
    const b = this.#buf;
    this.#need = 0;
    if (b.length < 2) return undefined;
    if ((b[0] & 0x70) !== 0) throw new WsProtocolError('reserved bits set');
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const isMasked = (b[1] & 0x80) !== 0;
    if (isMasked !== this.expectMasked) throw new WsProtocolError(isMasked ? 'server frames must not be masked' : 'client frames must be masked');
    let len = b[1] & 0x7f;
    let at = 2;
    if (len === 126) {
      if (b.length < 4) return undefined;
      len = b.readUInt16BE(2);
      at = 4;
    } else if (len === 127) {
      if (b.length < 10) return undefined;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(this.maxMessageBytes)) throw new WsProtocolError(`message larger than ${this.maxMessageBytes} bytes`, CLOSE.tooBig);
      len = Number(big);
      at = 10;
    }
    if (len > this.maxMessageBytes) throw new WsProtocolError(`message larger than ${this.maxMessageBytes} bytes`, CLOSE.tooBig);
    const keyAt = at;
    if (isMasked) at += 4;
    if (b.length < at + len) { this.#need = at + len; return undefined; }
    const raw = b.subarray(at, at + len);
    const payload = isMasked ? masked(raw, b.subarray(keyAt, keyAt + 4)) : Buffer.from(raw);
    this.#buf = b.subarray(at + len);
    return { fin, opcode, payload };
  }
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * One WebSocket connection over an upgraded socket. `client`: this end masks what it sends and expects unmasked
 * frames. Events: text (string), binary (Buffer), ping, pong, close ({ code, reason }). Text and close reasons must be
 * valid UTF-8 (else close 1007); a message over maxMessageBytes closes with 1009; any other breach with 1002.
 */
export class WsConnection extends EventEmitter {
  #socket;
  #client;
  #reader;
  #closed = false;
  #closing = false;
  #closeInfo = { code: 1006, reason: '' };
  #head;
  #started = false;
  #queue = [];
  #waiting = false;

  /** `paused`: nothing is read (and no event emitted) until start(), so the caller can attach its listeners first. */
  constructor(socket, { client, head, maxMessageBytes = CONTROL_LIMITS.maxControlMessageBytes, paused = false }) {
    super();
    this.#socket = socket;
    this.#client = client;
    this.#reader = new FrameReader(!client, maxMessageBytes);
    this.#head = head;
    socket.on('error', () => undefined);
    socket.on('drain', () => this.#flush());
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
    socket.on('close', () => this.#ended());
    if (this.#head?.length) this.#onData(this.#head);
    socket.resume?.();
    if (socket.destroyed) this.#ended();
    return this;
  }

  #ended() {
    if (this.#closed) return;
    this.#closed = true;
    this.#queue = [];
    this.emit('close', this.#closeInfo);
  }

  get closed() {
    return this.#closed;
  }

  /** Bytes written to the socket and not yet sent, plus those waiting here for it to drain. */
  get bufferedAmount() {
    return (this.#socket.writableLength ?? 0) + this.#queue.reduce((n, b) => n + b.length, 0);
  }

  #onData(chunk) {
    if (this.#closing) return;
    let frames;
    try {
      frames = this.#reader.push(chunk);
    } catch (e) {
      this.close(e instanceof WsProtocolError ? e.closeCode : CLOSE.protocolError, '');
      return;
    }
    for (const f of frames) {
      if (this.#closing) return;
      if (f.opcode === OPCODE.text) {
        let text;
        try {
          text = UTF8.decode(f.payload);
        } catch {
          this.close(CLOSE.invalidData, '');
          return;
        }
        this.emit('text', text);
      } else if (f.opcode === OPCODE.binary) this.emit('binary', f.payload);
      else if (f.opcode === OPCODE.ping) {
        this.#send(OPCODE.pong, f.payload);
        this.emit('ping', f.payload);
      } else if (f.opcode === OPCODE.pong) this.emit('pong', f.payload);
      else if (f.opcode === OPCODE.close) this.#onClose(f.payload);
    }
  }

  #onClose(payload) {
    if (payload.length === 1) {
      this.close(CLOSE.protocolError, '');
      return;
    }
    let info = { code: 1005, reason: '' };
    if (payload.length >= 2) {
      try {
        info = { code: payload.readUInt16BE(0), reason: UTF8.decode(payload.subarray(2)) };
      } catch {
        this.close(CLOSE.invalidData, '');
        return;
      }
    }
    this.#closeInfo = info;
    if (!this.#closing) this.#send(OPCODE.close, payload.subarray(0, 2), true);
    this.#closing = true;
    this.#socket.end();
  }

  /** Writes a frame, or queues it while the socket's buffer is full (it is sent on "drain"). */
  #send(opcode, payload, force = false) {
    if (this.#socket.destroyed || !this.#socket.writable || (this.#closing && !force)) return;
    const frame = encodeFrame(opcode, payload, this.#client);
    if (this.#waiting) {
      this.#queue.push(frame);
      return;
    }
    if (!this.#socket.write(frame)) this.#waiting = true;
  }

  #flush() {
    this.#waiting = false;
    while (this.#queue.length && !this.#waiting) {
      if (!this.#socket.write(this.#queue.shift())) this.#waiting = true;
    }
    if (!this.#waiting) this.emit('drain');
  }

  sendText(text) {
    this.#send(OPCODE.text, Buffer.from(text, 'utf8'));
  }

  sendBinary(bytes) {
    this.#send(OPCODE.binary, bytes);
  }

  ping(payload = Buffer.alloc(0)) {
    this.#send(OPCODE.ping, payload);
  }

  /** Sends a close frame with the code and reason (at most 123 bytes of UTF-8), and ends the socket. */
  close(code = 1000, reason = '') {
    if (this.#closed || this.#closing) return;
    this.#closeInfo = { code, reason };
    const r = Buffer.from(reason, 'utf8').subarray(0, 123);
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this.#send(OPCODE.close, payload, true);
    this.#closing = true;
    this.#socket.end();
    setTimeout(() => this.#socket.destroy(), 1000).unref();
  }

  destroy() {
    this.#socket.destroy();
  }
}

/** A header value may not hold CR, LF or NUL: it would end the header line and let a value inject another. */
function headerLines(headers) {
  return Object.entries(headers).map(([k, v]) => {
    const value = String(v);
    if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(value) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k)) throw new TypeError(`invalid header ${JSON.stringify(k)}`);
    return `${k}: ${value}\r\n`;
  }).join('');
}

/** The server side: answers the upgrade request with 101 (and `headers`) and returns the connection. */
export function acceptUpgrade(req, socket, head, { headers = {}, maxMessageBytes } = {}) {
  const extra = headerLines(headers);
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(String(req.headers['sec-websocket-key'] ?? ''))}\r\n${extra}\r\n`);
  return new WsConnection(socket, { client: false, head, maxMessageBytes });
}

/** The server side: refuses an upgrade request with an HTTP status and a JSON body, and closes the socket. */
export function refuseUpgrade(socket, status, body = '', headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const extra = headerLines({ ...headers, ...(text ? { 'Content-Type': 'application/json' } : {}) });
  socket.end(`HTTP/1.1 ${status} Refused\r\n${extra}Content-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
}

/** An answer other than 101: the status, the headers, and the body when there is one (the protocol's JSON error). */
export class UpgradeRefusedError extends Error {
  constructor(status, body, headers = {}) {
    super(`the upgrade was refused with HTTP ${status}`);
    this.name = 'UpgradeRefusedError';
    this.status = status;
    this.body = body;
    this.headers = headers;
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
    headerLines(headers);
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
      res.on('end', () => reject(new UpgradeRefusedError(res.statusCode, Buffer.concat(chunks).toString('utf8'), res.headers)));
    });
    req.on('error', reject);
    req.end();
  });
}
