// Data channels: GET /v1/data/<channel id>, which a machine opens after an `open`, and the relay that joins it to the
// waiting worker's connection.
//
// The relay is a stream of frames, not of messages: a frame's header is read and checked (the 72 MiB limit of a message
// across its fragments, at most maxFragments fragments, no empty fragment but the last, a control frame of at most 125
// bytes and never fragmented, frames from a client masked), then its payload is passed on as it arrives, unmasked toward
// the other side (RPA Control is the server of both), with back pressure: when the other side's socket is full, reading
// stops until it drains. No message and no data frame is ever held whole. Frames pass unchanged: the same opcode, the
// same fin bit, the same payload. Pings are answered to their sender; pongs are dropped; a close is never forwarded:
// the closing side gets its close answered with 1000, the other side gets 1001 and an empty reason. The service's own
// frames go between the relayed ones: a pong waits for the end of a data frame being written to that side, and a side
// whose data frame is cut short by the channel's end gets no close frame (its connection ends).
//
// A data channel is accepted once, within openTimeoutMs of its open, from the machine the open was sent to, with that
// machine's signature over the data text (audience, machine id, channel id, the open's nonce) for one of the public
// host names.
import { ControlProtocolError } from '../protocol/errors.mjs';
import { CONTROL_ERRORS, CONTROL_LIMITS } from '../protocol/limits.mjs';
import { parseDataRequest, requestHeaders, signedText, verifySignature } from '../protocol/messages.mjs';
import { acceptKey, isWebSocketKey, OPCODE } from '../protocol/ws.mjs';
import { refuseUpgrade } from './http.mjs';
import { audienceOfHost } from './machine-leg.mjs';

/** Close codes the relay ends a side with. */
export const CLOSE = Object.freeze({ normal: 1000, goingAway: 1001, protocolError: 1002, tooBig: 1009 });
/** The longest frame header: 2 bytes, 8 of length, 4 of mask. */
const MAX_HEADER = 14;
/**
 * The most bytes a socket may hold unsent for a pong to be written to it: a few control frames (2 bytes of header and
 * at most 125 of payload each). A peer that sends pings and does not read gets no more pongs until it reads.
 */
export const MAX_PONG_BACKLOG_BYTES = 4 * (2 + 125);

class Breach extends Error {
  constructor(closeCode) {
    super('the peer broke the frame rules');
    this.closeCode = closeCode;
  }
}

/** The header of an unmasked frame of `len` bytes. */
function frameHeader(fin, opcode, len) {
  const head = Buffer.alloc(len < 126 ? 2 : len < 65_536 ? 4 : 10);
  head[0] = (fin ? 0x80 : 0) | opcode;
  if (len < 126) head[1] = len;
  else if (len < 65_536) {
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return head;
}

/** bytes XOR the mask key, the key starting at `offset`. */
function unmask(bytes, key, offset) {
  const out = Buffer.allocUnsafe(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] ^ key[(offset + i) & 3];
  return out;
}

/**
 * A frame header at the start of buf: undefined while incomplete, else { fin, opcode, len, key, size }. Throws Breach.
 * A size limit is checked here, on the declared length, before any of the payload is read.
 */
function readHeader(buf, maxMessageBytes, messageBytes) {
  if (buf.length < 2) return undefined;
  if ((buf[0] & 0x70) !== 0) throw new Breach(CLOSE.protocolError);
  if ((buf[1] & 0x80) === 0) throw new Breach(CLOSE.protocolError);
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  let len = buf[1] & 0x7f;
  let at = 2;
  if (len === 126) {
    if (buf.length < 4) return undefined;
    len = buf.readUInt16BE(2);
    at = 4;
  } else if (len === 127) {
    if (buf.length < 10) return undefined;
    const big = buf.readBigUInt64BE(2);
    if (opcode < 0x8 && big > BigInt(maxMessageBytes - messageBytes)) throw new Breach(CLOSE.tooBig);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Breach(CLOSE.tooBig);
    len = Number(big);
    at = 10;
  }
  if (opcode >= 0x8) {
    if (![OPCODE.close, OPCODE.ping, OPCODE.pong].includes(opcode) || !fin || len > 125) throw new Breach(CLOSE.protocolError);
  } else if (opcode !== OPCODE.continuation && opcode !== OPCODE.text && opcode !== OPCODE.binary) {
    throw new Breach(CLOSE.protocolError);
  } else if (messageBytes + len > maxMessageBytes) {
    throw new Breach(CLOSE.tooBig);
  }
  if (buf.length < at + 4) return undefined;
  return { fin, opcode, len, key: Buffer.from(buf.subarray(at, at + 4)), size: at + 4 };
}

/**
 * Relays the frames a client sends on `from` to `to`, unmasked, one by one and as a stream. onControl(opcode, payload)
 * gets every close, ping and pong (not relayed); onBreach(closeCode) a breach of the frame rules, after which nothing
 * more is read. `head`: bytes already read from `from`. Returns { stop(), stats: { peakBuffered }, midFrame, pong(payload) }:
 * peakBuffered is the most bytes `to` held unsent after a write of the relay; midFrame and pong let the service's own
 * frames toward `to` go between the relayed frames.
 */
export function relayFrames(from, to, {
  head,
  maxMessageBytes = CONTROL_LIMITS.maxDataMessageBytes,
  maxFragments = CONTROL_LIMITS.maxFragments,
  onControl,
  onBreach,
}) {
  const stats = { peakBuffered: 0 };
  let header = Buffer.alloc(0);
  /** The data frame whose payload is streaming: { key, left, offset, fin }. */
  let data;
  /** The control frame being read: { opcode, key, len, parts, got }. */
  let control;
  let inMessage = false;
  let messageBytes = 0;
  let fragments = 0;
  let stopped = false;
  let waiting = false;
  /** The payload of a pong to write to `to` once the data frame being written to it ends (only the latest). */
  let pongDue;

  const resume = () => {
    waiting = false;
    if (!stopped) from.resume();
  };
  const write = (bytes) => {
    if (bytes.length === 0) return;
    const ok = to.write(bytes);
    stats.peakBuffered = Math.max(stats.peakBuffered, to.writableLength ?? 0);
    if (!ok && !waiting) {
      waiting = true;
      from.pause();
      to.once('drain', resume);
    }
  };

  /** A data frame's header was read: checked against the message it belongs to, and written on unmasked. */
  function startData(h) {
    if (h.opcode === OPCODE.continuation ? !inMessage : inMessage) throw new Breach(CLOSE.protocolError);
    if (!h.fin && h.len === 0) throw new Breach(CLOSE.protocolError);
    fragments++;
    if (fragments > maxFragments) throw new Breach(CLOSE.tooBig);
    inMessage = !h.fin;
    messageBytes += h.len;
    write(frameHeader(h.fin, h.opcode, h.len));
    data = { key: h.key, left: h.len, offset: 0, fin: h.fin };
    if (h.len === 0) endData();
  }

  function endData() {
    if (data.fin) {
      messageBytes = 0;
      fragments = 0;
    }
    data = undefined;
    if (pongDue !== undefined) {
      const payload = pongDue;
      pongDue = undefined;
      answerPing(to, payload);
    }
  }

  function consume(chunk) {
    let at = 0;
    while (at < chunk.length && !stopped) {
      if (data) {
        const n = Math.min(data.left, chunk.length - at);
        write(unmask(chunk.subarray(at, at + n), data.key, data.offset));
        data.offset += n;
        data.left -= n;
        at += n;
        if (data.left === 0) endData();
        continue;
      }
      if (control) {
        const n = Math.min(control.len - control.got, chunk.length - at);
        control.parts.push(chunk.subarray(at, at + n));
        control.got += n;
        at += n;
        if (control.got === control.len) {
          const c = control;
          control = undefined;
          onControl(c.opcode, unmask(Buffer.concat(c.parts), c.key, 0));
        }
        continue;
      }
      const before = header.length;
      const take = Math.min(MAX_HEADER - before, chunk.length - at);
      header = Buffer.concat([header, chunk.subarray(at, at + take)]);
      const h = readHeader(header, maxMessageBytes, messageBytes);
      if (!h) {
        at += take;
        continue;
      }
      at += h.size - before;
      header = Buffer.alloc(0);
      if (h.opcode >= 0x8) {
        control = { opcode: h.opcode, key: h.key, len: h.len, parts: [], got: 0 };
        if (h.len === 0) {
          control = undefined;
          onControl(h.opcode, Buffer.alloc(0));
        }
      } else startData(h);
    }
  }

  const onData = (chunk) => {
    try {
      consume(chunk);
    } catch (err) {
      if (!(err instanceof Breach)) throw err;
      stop();
      onBreach(err.closeCode);
    }
  };

  function stop() {
    if (stopped) return;
    stopped = true;
    from.off('data', onData);
    to.off('drain', resume);
  }

  from.on('data', onData);
  if (head?.length) onData(head);
  from.resume();
  return {
    stop,
    stats,
    /** Whether a data frame's header went to `to` and not yet all of its payload: no other frame may go there now. */
    get midFrame() {
      return data !== undefined;
    },
    /** Answers a ping of `to`'s peer: at once between frames, else when the data frame being written to `to` ends. */
    pong(payload) {
      if (data === undefined) answerPing(to, payload);
      else pongDue = payload;
    },
  };
}

/** Sends a close frame (unmasked: RPA Control is the server) and ends the socket; destroyed after 1 s at most. */
export function writeClose(socket, code, reason = '') {
  if (socket.destroyed) return;
  const r = Buffer.from(reason, 'utf8').subarray(0, 123);
  const payload = Buffer.alloc(2 + r.length);
  payload.writeUInt16BE(code, 0);
  r.copy(payload, 2);
  socket.end(Buffer.concat([frameHeader(true, OPCODE.close, payload.length), payload]));
  const timer = setTimeout(() => socket.destroy(), CONTROL_LIMITS.closeHandshakeTimeoutMs);
  timer.unref?.();
}

/** Ends the socket without a close frame (one cannot follow a frame cut short); destroyed after 1 s at most. */
function endWithoutClose(socket) {
  if (socket.destroyed) return;
  socket.end();
  const timer = setTimeout(() => socket.destroy(), CONTROL_LIMITS.closeHandshakeTimeoutMs);
  timer.unref?.();
}

/** An unmasked frame from the service: a text message or a pong. */
export const serverFrame = (opcode, payload) => Buffer.concat([frameHeader(true, opcode, payload.length), payload]);

/**
 * Answers a ping (its payload is at most 125 bytes: the frame rules refuse a longer one) while the socket holds fewer
 * than MAX_PONG_BACKLOG_BYTES unsent; over that the pong is dropped. Returns whether it was written.
 */
export function answerPing(socket, payload) {
  if (socket.destroyed || payload.length > 125 || socket.writableLength >= MAX_PONG_BACKLOG_BYTES) return false;
  socket.write(serverFrame(OPCODE.pong, payload));
  return true;
}

/**
 * Joins a waiting worker to a machine's data channel: sends the worker `ready` (one text message), then relays frames
 * both ways. When either side closes, breaks the frame rules or drops, both sides are closed (the other with 1001 and
 * an empty reason) and onEnd({ runnerBusy, by, closeCode }) is called once: runnerBusy when the worker closed with
 * runner_busy's close code; by: the side that ended it, 'worker', 'machine' (a close, a breach of the frame rules or a
 * drop) or 'service' (close()); closeCode: the code of that side's close frame (absent without one: a breach, a drop,
 * the service). Returns { close(code, { reason, machineCode }) }, which ends the channel from the service's side: the worker is
 * closed with the code and the reason, the machine with machineCode (default: the code).
 */
export function joinChannel({ worker, machine, machineHead, ready, onEnd, maxMessageBytes = CONTROL_LIMITS.maxDataMessageBytes }) {
  let ended = false;
  /** socket -> the relay that writes to it: the service's own frames to a socket go between that relay's frames. */
  const into = new Map();
  // A close frame goes between frames. When a data frame toward that side is cut short, no frame can follow it: the
  // connection is ended without one, and the peer sees it end abnormally instead of a close inside the frame.
  const closeSide = (socket, code, reason) => {
    if (into.get(socket)?.midFrame) endWithoutClose(socket);
    else writeClose(socket, code, reason);
  };
  const end = ({ workerClose, workerReason = '', machineClose, runnerBusy = false, by, closeCode }) => {
    if (ended) return;
    ended = true;
    for (const r of into.values()) r.stop();
    closeSide(worker, workerClose, workerReason);
    closeSide(machine, machineClose);
    onEnd(closeCode === undefined ? { runnerBusy, by } : { runnerBusy, by, closeCode });
  };
  const side = (self, other, isWorker, head) => {
    const onControl = (opcode, payload) => {
      if (opcode === OPCODE.ping) {
        const toSelf = into.get(self);
        if (toSelf) toSelf.pong(payload);
        else answerPing(self, payload);
      }
      if (opcode !== OPCODE.close) return;
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : undefined;
      const runnerBusy = isWorker && code === CONTROL_ERRORS.runner_busy.close;
      end(isWorker
        ? { workerClose: CLOSE.normal, machineClose: CLOSE.goingAway, runnerBusy, by: 'worker', closeCode: code }
        : { workerClose: CLOSE.goingAway, machineClose: CLOSE.normal, by: 'machine', closeCode: code });
    };
    const by = isWorker ? 'worker' : 'machine';
    const onBreach = (closeCode) => end(isWorker ? { workerClose: closeCode, machineClose: CLOSE.goingAway, by } : { workerClose: CLOSE.goingAway, machineClose: closeCode, by });
    into.set(other, relayFrames(self, other, { head, maxMessageBytes, onControl, onBreach }));
    self.on('error', () => {});
    // An upgraded socket of the HTTP server allows half-open: the peer's end of its side is the end of the channel.
    const gone = () => end({ workerClose: CLOSE.goingAway, machineClose: CLOSE.goingAway, by });
    self.on('end', gone);
    self.on('close', gone);
  };
  worker.write(serverFrame(OPCODE.text, Buffer.from(ready, 'utf8')));
  side(worker, machine, true, undefined);
  side(machine, worker, false, machineHead);
  return {
    close: (code = CLOSE.goingAway, { reason = '', machineCode = code } = {}) => end({ workerClose: code, workerReason: reason, machineClose: machineCode, by: 'service' }),
  };
}

const MESSAGES = Object.freeze({
  unauthorized: 'The data channel was not opened by the machine it was offered to, or not in time.',
  invalid_message: 'A data channel is /v1/data/ and a channel id, upgraded to a WebSocket.',
});

/**
 * The data channels the service waits for: expect() after an open, upgrade() for GET /v1/data/<channel>.
 * isLive(entry): whether the entry an open was sent on is still the machine's live leg (not dropped, detached or
 * replaced); a data channel for any other is refused, and its open is cancelled with code 'machine_gone'.
 * @param {{ log: any, publicHosts: readonly string[], isLive: (entry: any) => boolean, openTimeoutMs?: number }} options
 */
export function createDataChannels({ log, publicHosts, isLive, openTimeoutMs = CONTROL_LIMITS.openTimeoutMs }) {
  /** channel id -> { entry, nonce, resolve, reject, timer } */
  const pending = new Map();

  const signedBy = (p, channel, signature) => publicHosts.map(audienceOfHost).some((audience) => {
    try {
      return verifySignature(p.entry.key, signedText('data', { audience, machineId: p.entry.machineId, channel, nonce: p.nonce }), signature);
    } catch {
      return false;
    }
  });

  const api = {
    /**
     * Waits for the machine of `entry` to open `channel`, signing `nonce`. Resolves with { socket, head } (the
     * upgraded socket, answered 101, and the bytes that came with the upgrade); rejects after openTimeoutMs, or on
     * cancel(channel).
     */
    expect(channel, { entry, nonce }) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(channel);
          reject(Object.assign(new Error('the machine did not open the data channel in time'), { code: 'open_timeout' }));
        }, openTimeoutMs);
        pending.set(channel, { entry, nonce, resolve, reject, timer });
      });
    },

    /** Rejects the pending open of `channel` with `code` (default 'cancelled'). */
    cancel(channel, code = 'cancelled') {
      const p = pending.get(channel);
      if (!p) return;
      pending.delete(channel);
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error('the open was cancelled'), { code }));
    },

    /** Rejects every pending open sent to the machine with `code`: the machine was dropped or its leg closed. */
    cancelMachine(machineId, code) {
      for (const [channel, p] of [...pending]) if (p.entry.machineId === machineId) api.cancel(channel, code);
    },

    get pending() {
      return pending.size;
    },

    /** GET /v1/data/<channel>: 401 unless signed as the open asked, 400 for another path, then 101. */
    upgrade(req, socket, head, ctx) {
      let request;
      try {
        request = parseDataRequest(ctx.path, requestHeaders(req));
        if (req.url !== ctx.path) throw new ControlProtocolError('invalid_message', 'channel');
      } catch (err) {
        if (!(err instanceof ControlProtocolError)) throw err;
        const code = err.code === 'unauthorized' ? 'unauthorized' : 'invalid_message';
        refuseUpgrade(socket, CONTROL_ERRORS[code].http, code, MESSAGES[code]);
        return;
      }
      const p = pending.get(request.channel);
      if (!p || p.entry.machineId !== request.machineId || !signedBy(p, request.channel, request.signature)) {
        log.info('upgrade refused', { listener: 'service', path: '/v1/data/', status: 401, error: 'unauthorized' });
        refuseUpgrade(socket, 401, 'unauthorized', MESSAGES.unauthorized);
        return;
      }
      if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || !isWebSocketKey(req.headers['sec-websocket-key'])) {
        refuseUpgrade(socket, 400, 'invalid_message', MESSAGES.invalid_message);
        return;
      }
      // Signed by the machine, but on a leg that is no longer its live one: refused, and the open given up at once.
      if (!isLive(p.entry)) {
        log.info('upgrade refused', { listener: 'service', path: '/v1/data/', status: 401, error: 'unauthorized' });
        refuseUpgrade(socket, 401, 'unauthorized', MESSAGES.unauthorized);
        api.cancel(request.channel, 'machine_gone');
        return;
      }
      pending.delete(request.channel);
      clearTimeout(p.timer);
      socket.pause();
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}\r\nCache-Control: no-store\r\n\r\n`);
      p.resolve({ socket, head });
    },

    /** Rejects every pending open (the stop). */
    close() {
      for (const channel of [...pending.keys()]) api.cancel(channel);
    },
  };
  return api;
}
