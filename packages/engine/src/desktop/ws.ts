// A minimal RFC 6455 WebSocket: the handshake key check and the frame format, for text messages over a socket the
// caller already secured. Node's built-in WebSocket offers no hook to check the server certificate before the upgrade
// request (with its Authorization header) is sent, and the desktop runner client must pin the certificate first; this
// keeps that in our hands without a new dependency. Binary messages and extensions are not used by the protocol.
// The reader keeps the frame rules of rpa-control/1 (docs/reference/rpa-control-protocol.md), on the direct connection
// to a runner too: every size limit is checked on a frame's declared length when its header arrives, before the payload
// is buffered; a control frame over 125 bytes or fragmented closes with 1002 at its header; a message has at most
// MAX_FRAGMENTS frames (more: 1009) and no empty fragment but the last (1002). RPA Control's test double has its own
// copy of these rules: images/control/protocol/ws.mjs. Pings are answered through PingAnswers, which bounds what a peer
// that sends pings and reads nothing can make this end hold.

import { createHash, randomBytes } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;
/** Close codes this end sends: going away (cancel, a timeout of its own), and a peer's breach of the frame rules. */
export const WS_CLOSE = { goingAway: 1001, protocolError: 1002, invalidData: 1007, tooBig: 1009 } as const;
/**
 * Bytes a socket may hold unsent when a ping arrives, at most. More means the peer does not read what it is sent: the
 * connection ends, so a peer cannot grow this process's memory by sending pings and reading nothing.
 */
export const MAX_UNSENT_BYTES = 64 * 1024;
/**
 * Pings that may arrive while the answer to an earlier one is still unsent, at most. Only the latest of them is answered
 * (RFC 6455 section 5.5.3 allows that); more is a flood, and the connection ends.
 */
export const MAX_PINGS_WHILE_UNSENT = 1024;
/**
 * Frames of one fragmented message, at most (rpa-control/1's maxFragments; the engine's control-protocol.ts has the same
 * value, and test/desktop-control.test.ts keeps the two equal: this file cannot import that one, which imports client.ts).
 */
export const MAX_FRAGMENTS = 8192;

/** A close code a peer may send (RFC 6455 section 7.4): 1000 to 1003, 1007 to 1014, 3000 to 4999. Any other: answer 1002. */
export const isValidCloseCode = (code: number): boolean =>
  Number.isInteger(code) && ((code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999));

/** The Sec-WebSocket-Accept value for a Sec-WebSocket-Key. */
export function acceptKey(key: string): string {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/** A fresh Sec-WebSocket-Key: 16 random bytes, base64. */
export function newKey(): string {
  return randomBytes(16).toString('base64');
}

/** One frame. Client frames are masked (`mask: true`), server frames are not. */
export function encodeFrame(opcode: number, payload: Buffer, mask: boolean): Buffer {
  const len = payload.length;
  const headLen = 2 + (len < 126 ? 0 : len < 65_536 ? 2 : 8) + (mask ? 4 : 0);
  const head = Buffer.alloc(headLen);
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

export interface Frame { fin: boolean; opcode: number; payload: Buffer }

/** What PingAnswers writes to: a socket, or any Writable. */
export interface PongSink {
  readonly writableLength: number;
  readonly destroyed: boolean;
  readonly writable: boolean;
  write(chunk: Buffer, callback: (err?: Error | null) => void): boolean;
}

/**
 * Answers a peer's pings without letting them pile up: while one answer is unsent (its write has not called back), a
 * new ping only replaces the payload to answer next, so at most one pong waits at a time. answer() returns false when
 * the peer is not reading (the socket holds more than MAX_UNSENT_BYTES unsent) or floods (more than
 * MAX_PINGS_WHILE_UNSENT pings while an answer is unsent): the caller ends the connection.
 */
export class PingAnswers {
  #unsent = false;
  #next: Buffer | undefined;
  #waiting = 0;

  constructor(private readonly sink: PongSink, private readonly mask: boolean) {}

  answer(payload: Buffer): boolean {
    if (this.sink.writableLength > MAX_UNSENT_BYTES) return false;
    if (this.#unsent) {
      this.#next = payload;
      return ++this.#waiting <= MAX_PINGS_WHILE_UNSENT;
    }
    this.#send(payload);
    return true;
  }

  #send(payload: Buffer): void {
    if (this.sink.destroyed || !this.sink.writable) return;
    this.#unsent = true;
    this.sink.write(encodeFrame(OPCODE.pong, payload, this.mask), () => {
      this.#unsent = false;
      this.#waiting = 0;
      const next = this.#next;
      this.#next = undefined;
      if (next) this.#send(next);
    });
  }
}

/** The peer broke the frame rules; `closeCode` is what the connection is closed with (1002, or 1009 for a size). */
export class WsProtocolError extends Error {
  constructor(message: string, public readonly closeCode: number = WS_CLOSE.protocolError) {
    super(message);
    this.name = 'WsProtocolError';
  }
}

/**
 * Splits a byte stream into frames and joins fragmented messages. `expectMasked`: whether the peer must mask (a server
 * reading a client). Messages over `maxMessageBytes` or with more than `maxFragments` frames are a protocol error
 * (closeCode 1009), so a peer cannot make us hold unbounded data; both are checked when a frame's header arrives.
 */
export class FrameReader {
  /** Bytes not yet consumed, as received: joined only once they hold a whole frame (no quadratic copying). */
  private chunks: Buffer[] = [];
  private pending = 0;
  private buf: Buffer = Buffer.alloc(0);
  /** Bytes the next frame needs before parsing is worth trying (0: unknown yet). */
  private need = 0;
  private parts: Buffer[] = [];
  private partsBytes = 0;
  private partOpcode = 0;

  constructor(private readonly expectMasked: boolean, private readonly maxMessageBytes: number, private readonly maxFragments: number = MAX_FRAGMENTS) {}

  /**
   * Feeds bytes; returns complete messages (text/binary joined) and control frames, in order. With `stopAfter`, reading
   * stops after the first frame for which it returns true: the bytes after it stay here for drain().
   */
  push(chunk: Buffer, stopAfter?: (frame: Frame) => boolean): Frame[] {
    this.chunks.push(chunk);
    this.pending += chunk.length;
    const out: Frame[] = [];
    if (this.pending < this.need) return out;
    this.buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.pending);
    this.chunks = [];
    this.pending = 0;
    const keep = () => {
      if (this.buf.length) { this.chunks = [this.buf]; this.pending = this.buf.length; }
      this.buf = Buffer.alloc(0);
      return out;
    };
    for (;;) {
      const frame = this.next();
      if (!frame) return keep();
      if (frame.opcode >= 0x8) {
        out.push(frame);
        if (stopAfter?.(frame)) return keep();
        continue;
      }
      if (frame.opcode === OPCODE.continuation) {
        if (!this.partOpcode) throw new WsProtocolError('continuation without a message');
      } else {
        if (this.partOpcode) throw new WsProtocolError('new message inside a fragmented one');
        this.partOpcode = frame.opcode;
      }
      if (!frame.fin && frame.payload.length === 0) throw new WsProtocolError('empty fragment');
      if (this.parts.length >= this.maxFragments) throw new WsProtocolError(`more than ${this.maxFragments} fragments`, WS_CLOSE.tooBig);
      this.partsBytes += frame.payload.length;
      this.parts.push(frame.payload);
      if (frame.fin) {
        const message: Frame = { fin: true, opcode: this.partOpcode, payload: this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts) };
        out.push(message);
        this.parts = [];
        this.partsBytes = 0;
        this.partOpcode = 0;
        if (stopAfter?.(message)) return keep();
      }
    }
  }

  /** The bytes received but not read yet (after a push that stopped), taken out of the reader. */
  drain(): Buffer {
    const rest = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.pending);
    this.chunks = [];
    this.pending = 0;
    this.need = 0;
    return rest;
  }

  private next(): Frame | undefined {
    const b = this.buf;
    this.need = 0;
    if (b.length < 2) return undefined;
    const fin = (b[0] & 0x80) !== 0;
    if ((b[0] & 0x70) !== 0) throw new WsProtocolError('reserved bits set');
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    if (masked !== this.expectMasked) throw new WsProtocolError(masked ? 'server frames must not be masked' : 'client frames must be masked');
    if (opcode >= 0x8) {
      // A control frame: checked on its header, so a long one is never buffered.
      if (opcode !== OPCODE.close && opcode !== OPCODE.ping && opcode !== OPCODE.pong) throw new WsProtocolError('unknown opcode');
      if (!fin || (b[1] & 0x7f) > 125) throw new WsProtocolError('invalid control frame');
    } else if (opcode !== OPCODE.continuation && opcode !== OPCODE.text && opcode !== OPCODE.binary) {
      throw new WsProtocolError('unknown opcode');
    }
    let len = b[1] & 0x7f;
    let at = 2;
    if (len === 126) {
      if (b.length < 4) return undefined;
      len = b.readUInt16BE(2);
      at = 4;
    } else if (len === 127) {
      if (b.length < 10) return undefined;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(this.maxMessageBytes)) throw new WsProtocolError(`message larger than ${this.maxMessageBytes} bytes`, WS_CLOSE.tooBig);
      len = Number(big);
      at = 10;
    }
    // The whole message so far, checked before the payload is buffered.
    if (opcode < 0x8 && this.partsBytes + len > this.maxMessageBytes) throw new WsProtocolError(`message larger than ${this.maxMessageBytes} bytes`, WS_CLOSE.tooBig);
    const keyAt = at;
    if (masked) at += 4;
    if (b.length < at + len) { this.need = at + len; return undefined; }
    let payload = b.subarray(at, at + len);
    if (masked) {
      const key = b.subarray(keyAt, keyAt + 4);
      const plain = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) plain[i] = payload[i] ^ key[i & 3];
      payload = plain;
    } else {
      payload = Buffer.from(payload);
    }
    this.buf = b.subarray(at + len);
    return { fin, opcode, payload };
  }
}
