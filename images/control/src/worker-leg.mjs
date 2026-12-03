// The worker leg of rpa-control/1: GET /v1/connect on the service listener, where an n8n worker asks for a machine.
//
// The checks, in the protocol's order: the client key, looked up before anything else of the request is parsed or
// decoded (a caller without a valid key gets 401 and learns nothing about the rest); the key's caps on waiting connects
// and open channels (429 rate_limited with Retry-After); the query and headers with the protocol's parser (400; resume
// is refused in version 1); the policy hash when RPA_CONTROL_REQUIRE_POLICY=1 (403 policy_invalid; only its presence
// is checked); the key's scope (403 forbidden, also for a machine or pool that does not exist; names compared without
// ASCII case); a revoked machine asked for by name (410); with waitMs=0, a free machine now (409 no_free_machine).
// The run metadata (X-RPA-Run) and the policy hash are declared, not verified: no decision depends on them, and they
// are never logged.
//
// Then 101 at once, a ping every pingIntervalMs while the worker waits in the line (pools.mjs), and, once a machine has
// opened its data channel, exactly one `ready` naming the machine and the channel; from the next message on, the
// connection is the pass-through (channels.mjs). A wait that ends without a machine closes with the error's close code
// and the code as reason: no_free_machine after waitMs, machine_revoked or machine_released when the machine asked for
// is revoked or released (a connect for a released machine is closed so at once), not_leader at the stop and when the
// replica stops leading (endAll; a connect that was looking things up meanwhile is refused with 503). waitMs counts
// only while the worker is in the line: a machine chosen within it has its openTimeoutMs to open the data channel, so
// waitMs=0 with a free machine gets that machine. An open not answered in time is logged with the machine id and
// counted (openTimeouts, for /metrics). A worker that closes with runner_busy keeps that machine from being offered
// until its next heartbeat. RPA Control never forwards a peer's close code.
//
// Client keys: the option lookupClientKey(presentedKey) resolves to { id, name, pools, queues, valueId, expiresAt } or
// undefined; the service passes lookupClientKey(db, presentedKey) of secrets.mjs, which reads the client_keys table. A
// key may have two values (client-keys.mjs): every connection remembers the value it authenticated with, so revoking
// one value (endKey with valueId) ends only the connections that value opened, and a connection whose value reaches its
// expiry ends within EXPIRY_SWEEP_MS, as for a revoked key.
//
// Channel records. Every data channel is recorded by the service itself as two audit events bot.run (audit.mjs): phase
// start, written once the machine has opened the channel and before the worker is sent `ready` (nothing is read from
// either side meanwhile), and phase end, when the channel ends however it ends. Both name the channel, the machine, the
// id and name of the client key that authenticated, and the run metadata and policy hash as the worker declared them.
// A channel whose start cannot be written is not opened: the worker is closed with internal_error, so no run passes
// without a record. Whatever the node sends or is set to log, each channel has its two records.
import { ControlProtocolError } from '../protocol/errors.mjs';
import { CONTROL_ERRORS, CONTROL_LIMITS } from '../protocol/limits.mjs';
import { closeFor, message, newChannelId, newNonce, parseClientKey, parseConnectRequest } from '../protocol/messages.mjs';
import { acceptKey, FrameReader, isWebSocketKey, OPCODE, WsProtocolError } from '../protocol/ws.mjs';
import { answerPing, CLOSE, createDataChannels, joinChannel, serverFrame, writeClose } from './channels.mjs';
import { refuseUpgrade } from './http.mjs';
import { foldName } from './names.mjs';
import { createPools } from './pools.mjs';

/** The limits of the worker leg: the protocol's constants, and the per-key caps (a choice of RPA Control). */
export const WORKER_LEG_LIMITS = Object.freeze({
  pingIntervalMs: CONTROL_LIMITS.pingIntervalMs,
  openTimeoutMs: CONTROL_LIMITS.openTimeoutMs,
  maxDataMessageBytes: CONTROL_LIMITS.maxDataMessageBytes,
  /** Connects of one client key waiting for a machine at once. */
  maxWaitingPerKey: 100,
  /** Data channels of one client key open at once. */
  maxChannelsPerKey: 100,
});

/** How often the connections are checked for a client key value that has reached its expiry. */
export const EXPIRY_SWEEP_MS = 1_000;

/**
 * Adds a channel id to the ids a machine leg was sent opens for (its heartbeat's `channel` claim is checked against
 * them), keeping the newest rememberedChannelIds: the most a machine is bound to remember of its own.
 */
function remember(ids, channel) {
  ids.add(channel);
  for (const old of ids) {
    if (ids.size <= CONTROL_LIMITS.rememberedChannelIds) break;
    ids.delete(old);
  }
}

/** The audit of a service that records nothing (tests of the leg alone). */
const NO_AUDIT = Object.freeze({ record: async () => {}, emit: async () => true });

const MESSAGES = Object.freeze({
  unauthorized: 'The client key is not valid.',
  rate_limited: 'This client key is over one of its caps.',
  invalid_message: 'The request does not follow the protocol.',
  resume: 'Resuming a data channel is not supported by this version.',
  too_large: 'A header of the request is too large.',
  policy_invalid: 'RPA Control requires the policy hash of the instance (X-RPA-Policy-Hash).',
  forbidden: 'This client key does not reach that machine or pool.',
  machine_revoked: 'The machine was revoked.',
  no_free_machine: 'No machine was free.',
  internal_error: 'RPA Control could not answer this request.',
  not_leader: 'This replica of RPA Control does not lead. Try again: the replica that leads answers.',
});

/**
 * @param {{ registry: ReturnType<import('./registry.mjs').createRegistry>, log: any, publicHosts: readonly string[],
 *   requirePolicy: boolean, lookupClientKey: (key: string) => Promise<{ id: string, pools: string[], queues: string[] } | undefined>,
 *   limits?: Partial<typeof WORKER_LEG_LIMITS>, audit?: { record: Function, emit: Function }, leading?: () => boolean }} options
 *   audit: where the channel records go (createAudit; default: nowhere); leading: whether this replica leads, checked
 *   again before the 101 (the listener checked it before the lookups; default: always)
 */
export function createWorkerLeg({ registry, log, publicHosts, requirePolicy, lookupClientKey, limits = {}, audit = NO_AUDIT, leading = () => true }) {
  const L = { ...WORKER_LEG_LIMITS, ...limits };
  /** Whether the entry is still its machine's live leg: an open sent on any other is never joined. */
  const isLive = (entry) => registry.get(entry.machineId) === entry;
  const data = createDataChannels({ log, publicHosts, isLive, openTimeoutMs: L.openTimeoutMs });
  /** client key id -> { waiting, channels } */
  const perKey = new Map();
  /** Waiting workers (in the line, or with an open on its way). */
  const waiters = new Set();
  /** channel id -> { machineId, handle } of the joined channels. */
  const active = new Map();
  const pools = createPools({ registry, open });
  /**
   * Client keys and client key values revoked on this replica: key or value id -> the sequence number of its
   * revocation. A connect notes the counter before it looks its key up and is refused if its key or the value it used was
   * revoked after that, so a connect in flight while either is revoked never reaches the wait. Only revoked ids are kept
   * (a few, never cleared).
   */
  let revocations = 0;
  const revokedAt = new Map();
  const revokedSince = (client, noted) => (revokedAt.get(client.id) ?? 0) > noted || (client.valueId !== undefined && (revokedAt.get(client.valueId) ?? 0) > noted);
  /** Whether the value a connection authenticated with has reached its expiry (this process's clock). */
  const expired = (client, at) => typeof client.expiresAt === 'string' && Date.parse(client.expiresAt) <= at;
  /** Opens a machine did not answer with its data channel in time, since the start. */
  let openTimeouts = 0;

  const counts = (id) => {
    let c = perKey.get(id);
    if (!c) perKey.set(id, (c = { waiting: 0, channels: 0 }));
    return c;
  };
  const release = (id) => {
    const c = perKey.get(id);
    if (c && c.waiting === 0 && c.channels === 0) perKey.delete(id);
  };
  const overCap = (id) => {
    const c = perKey.get(id);
    return c !== undefined && (c.waiting >= L.maxWaitingPerKey || c.channels >= L.maxChannelsPerKey);
  };

  function refuse(socket, code, text = MESSAGES[code]) {
    const status = CONTROL_ERRORS[code].http;
    const retry = status === 429 || status === 503 ? { 'Retry-After': String(CONTROL_LIMITS.retryAfterSeconds) } : {};
    log.info('upgrade refused', { listener: 'service', path: '/v1/connect', status, error: code });
    refuseUpgrade(socket, status, code, text, retry);
  }

  registry.subscribe((change) => {
    // A revoked or released machine is never offered again under its id: the waiters for it end with the drop's code.
    if (change.type === 'drop') {
      for (const w of pools.waitingFor(change.machineId)) endWait(w, change.code);
    }
    if (change.type === 'drop' || change.type === 'detach') {
      // Every data channel closes with its machine leg, and every open still pending on it is given up.
      for (const [, a] of active) if (a.machineId === change.machineId) a.handle.close();
      data.cancelMachine(change.machineId, change.type === 'drop' ? change.code : 'machine_gone');
    }
  });

  // A client key value that reaches its expiry while its connections are open: they end as for a revoked value.
  const sweep = setInterval(() => {
    const at = Date.now();
    const ended = endWhere((client) => expired(client, at));
    if (ended > 0) log.info('a client key value expired: its connections were ended', { ended });
  }, EXPIRY_SWEEP_MS);
  sweep.unref?.();

  async function connect(req, socket, head, ctx) {
    socket.on('error', () => {});
    let key;
    try {
      key = parseClientKey(req.headers);
    } catch {
      return refuse(socket, 'unauthorized');
    }
    let client;
    const noted = revocations;
    try {
      client = await lookupClientKey(key);
    } catch (err) {
      log.error('could not look up a client key', { error: err });
      return refuse(socket, 'internal_error');
    }
    if (!client) return refuse(socket, 'unauthorized');
    if (overCap(client.id)) return refuse(socket, 'rate_limited');

    const q = req.url.indexOf('?');
    let request;
    try {
      request = parseConnectRequest(q < 0 ? '' : req.url.slice(q + 1), req.headers);
    } catch (err) {
      if (!(err instanceof ControlProtocolError)) throw err;
      return refuse(socket, err.code === 'too_large' ? 'too_large' : 'invalid_message');
    }
    if (request.target.resume !== undefined) return refuse(socket, 'invalid_message', MESSAGES.resume);
    if (requirePolicy && request.policyHash === undefined) return refuse(socket, 'policy_invalid');

    const scope = new Set(client.pools.map(foldName));
    let target;
    let released = false;
    try {
      if (request.target.machine !== undefined) {
        const row = await registry.findMachineByName(request.target.machine);
        if (!row || !scope.has(foldName(row.pool))) return refuse(socket, 'forbidden');
        if (row.status === 'revoked') return refuse(socket, 'machine_revoked');
        released = row.status === 'released';
        target = pools.target({ machineId: row.id });
      } else {
        if (!scope.has(foldName(request.target.pool)) || !(await registry.poolExists(request.target.pool))) return refuse(socket, 'forbidden');
        target = pools.target({ pool: request.target.pool });
      }
    } catch (err) {
      log.error('could not look up the target of a connect', { error: err });
      return refuse(socket, 'internal_error');
    }
    if (request.waitMs === 0 && !released && !pools.hasFree(target)) return refuse(socket, 'no_free_machine');
    // Checked again: other connects of this key may have started waiting while this one looked things up.
    if (overCap(client.id)) return refuse(socket, 'rate_limited');
    if (socket.destroyed) return undefined;
    // The last checks after the last await: the key may have been revoked, or this replica may have stopped leading (and
    // closed its connections), while this connect looked things up.
    if (revokedSince(client, noted) || expired(client, Date.now())) return refuse(socket, 'unauthorized');
    if (!leading()) return refuse(socket, 'not_leader');
    if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || !isWebSocketKey(req.headers['sec-websocket-key'])) {
      return refuse(socket, 'invalid_message');
    }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}\r\nCache-Control: no-store\r\n\r\n`);
    if (released) {
      // The protocol answers machine_released only with its close code: the wait ends before it starts.
      const { code, reason } = closeFor('machine_released');
      writeClose(socket, code, reason);
      socket.resume();
      return undefined;
    }
    wait(socket, head, client, request, target, ctx?.address);
    return undefined;
  }

  /** The worker waits in the line: pinged, reading only pongs, pings and a close. */
  function wait(socket, head, client, request, target, address) {
    counts(client.id).waiting++;
    const waiter = { ...target, client, run: request.run, policyHash: request.policyHash, address, socket, done: false, left: false };
    waiter.gone = () => waiter.done || socket.destroyed;
    waiters.add(waiter);
    const reader = new FrameReader(true, CONTROL_LIMITS.maxPreAuthMessageBytes);
    const onData = (chunk) => {
      let frames;
      try {
        frames = reader.push(chunk);
      } catch (err) {
        return endWait(waiter, err instanceof WsProtocolError ? err.closeCode : 1002);
      }
      for (const f of frames) {
        if (f.opcode === OPCODE.ping) answerPing(socket, f.payload);
        else if (f.opcode === OPCODE.close) return endWait(waiter, 1000);
        else if (f.opcode !== OPCODE.pong) return endWait(waiter, 'invalid_message');
      }
      return undefined;
    };
    waiter.stopReading = () => socket.off('data', onData);
    socket.on('data', onData);
    socket.on('close', () => leaveWait(waiter));
    // The worker ended its side (the server's sockets allow half-open): it has left the line.
    socket.on('end', () => {
      if (waiter.done) return;
      leaveWait(waiter);
      socket.destroy();
    });
    waiter.pinger = setInterval(() => socket.write(serverFrame(OPCODE.ping, Buffer.alloc(0))), L.pingIntervalMs);
    waiter.deadline = performance.now() + request.waitMs;
    armExpiry(waiter);
    if (head?.length) onData(head);
    socket.resume();
    if (!waiter.done) pools.enqueue(waiter);
  }

  /**
   * The end of the wait counts only while the waiter is in the line. An open that is on its way is bounded by its own
   * time (openTimeoutMs), not by the wait: the timer stops at the open and runs again, for what is left, if the waiter
   * goes back to the line.
   */
  function armExpiry(waiter) {
    waiter.expiry = setTimeout(() => endWait(waiter, 'no_free_machine'), Math.max(0, waiter.deadline - performance.now()));
  }

  function leaveWait(waiter) {
    if (waiter.left) return;
    waiter.left = true;
    clearInterval(waiter.pinger);
    clearTimeout(waiter.expiry);
    pools.remove(waiter);
    waiters.delete(waiter);
    counts(waiter.client.id).waiting--;
    release(waiter.client.id);
  }

  /** Ends a wait: with an error code's close (and the code as reason), or a close code with an empty reason. */
  function endWait(waiter, code) {
    if (waiter.done) return;
    waiter.done = true;
    leaveWait(waiter);
    waiter.stopReading();
    const close = typeof code === 'number' ? { code, reason: '' } : closeFor(code);
    writeClose(waiter.socket, close.code, close.reason);
  }

  /** The line gave the waiter a machine: reserve it, send it `open`, and wait for its data channel. */
  function open(waiter, entry) {
    const channel = newChannelId();
    const nonce = newNonce();
    clearTimeout(waiter.expiry);
    entry.channel = channel;
    remember(entry.openedChannels, channel);
    entry.leg.send(message.open(channel, nonce));
    data.expect(channel, { entry, nonce }).then(
      (opened) => joined(waiter, entry, channel, opened),
      (err) => {
        if (entry.channel === channel) entry.channel = undefined;
        // Not opened in time: the machine waits for its next heartbeat, and the operator can see it.
        if (err.code === 'open_timeout') {
          entry.skip = true;
          openTimeouts++;
          log.warn('machine did not open its data channel', { machineId: entry.machineId });
        }
        // The machine asked for by id was revoked or released while its open was pending: the wait ends with that code.
        if ((err.code === 'machine_revoked' || err.code === 'machine_released') && waiter.machineId === entry.machineId) endWait(waiter, err.code);
        backToLine(waiter);
      },
    );
  }

  /**
   * A waiter whose open came to nothing goes back to the head of the line (unless it has left it), for what is left of
   * its wait; when nothing is left, the wait ends with no_free_machine.
   */
  function backToLine(waiter) {
    if (!waiter.gone() && waiter.deadline <= performance.now()) endWait(waiter, 'no_free_machine');
    if (waiter.gone()) {
      pools.pump();
      return;
    }
    armExpiry(waiter);
    pools.requeueFirst(waiter);
  }

  function joined(waiter, entry, channel, { socket, head }) {
    // Checked in the same step that pairs the sockets: the open's leg must still be the machine's live one.
    if (waiter.gone() || !isLive(entry)) {
      writeClose(socket, 1001);
      if (entry.channel === channel) entry.channel = undefined;
      // The machine holds that channel until it sees the close: not offered again before its next heartbeat.
      entry.skip = true;
      backToLine(waiter);
      return;
    }
    waiter.done = true;
    leaveWait(waiter);
    waiter.stopReading();
    // Nothing is read from the worker (or the machine, whose socket the data channels hand over paused) until the
    // channel's start is recorded and the relay takes both sides.
    waiter.socket.pause();
    const c = counts(waiter.client.id);
    c.channels++;
    const keyId = waiter.client.id;
    const record = {
      actor: `client-key:${keyId}`,
      channel,
      machine: { id: entry.machineId, name: entry.name, pool: entry.pool },
      clientKey: { id: keyId, name: waiter.client.name, value: waiter.client.valueId },
      run: waiter.run,
      policyHash: waiter.policyHash,
      address: waiter.address,
    };
    const openedAt = performance.now();
    /** The relay, once joined; until then a close of the service (stop, revoked key) is kept and applied after. */
    let handle;
    let closedEarly;
    const slot = {
      machineId: entry.machineId,
      keyId,
      client: waiter.client,
      handle: {
        close: (code = CLOSE.goingAway, options = {}) => {
          if (handle) handle.close(code, options);
          else closedEarly ??= { code, ...options };
        },
      },
    };
    active.set(channel, slot);
    const free = () => {
      active.delete(channel);
      c.channels--;
      release(keyId);
      if (entry.channel === channel) entry.channel = undefined;
      // Not offered again until its next heartbeat: the last one predates the channel, and the machine may not have
      // seen it close yet (or its runner refused the run as busy, which is told the same way).
      entry.skip = true;
      pools.pump();
    };
    let ended = false;
    const finish = (endedBy, extra = {}) => {
      if (ended) return;
      ended = true;
      free();
      audit.emit('bot.run', { ...record, phase: 'end', endedBy, durationMs: Math.round(performance.now() - openedAt), ...extra });
    };
    audit.record('bot.run', { ...record, phase: 'start' }).then(
      () => {
        const late = closedEarly ?? (waiter.socket.destroyed || socket.destroyed || !isLive(entry) ? {} : undefined);
        if (late) {
          writeClose(waiter.socket, late.code ?? CLOSE.goingAway, late.reason ?? '');
          writeClose(socket, late.machineCode ?? late.code ?? CLOSE.goingAway);
          finish(closedEarly ? 'service' : waiter.socket.destroyed ? 'worker' : 'machine');
          return;
        }
        const ready = message.ready({ machine: entry.name, channel, features: entry.heartbeat?.features });
        handle = joinChannel({
          worker: waiter.socket,
          machine: socket,
          machineHead: head,
          ready,
          maxMessageBytes: L.maxDataMessageBytes,
          onEnd: ({ runnerBusy, by }) => finish(by, runnerBusy ? { runnerBusy: true } : {}),
        });
        log.info('data channel opened', { machineId: entry.machineId, clientKeyId: keyId });
      },
      (err) => {
        // No record, no run: the worker is told it may try again, the machine sees its channel close.
        log.error('could not record the start of a run in the audit outbox; the channel is closed', { machineId: entry.machineId, error: err });
        const { code, reason } = closeFor('internal_error');
        writeClose(waiter.socket, code, reason);
        writeClose(socket, CLOSE.goingAway);
        free();
      },
    );
  }

  return {
    connect,
    data: data.upgrade,
    /** Workers waiting for a machine on this replica. */
    get waiting() {
      return waiters.size;
    },
    /** Data channels open on this replica. */
    get channelsOpen() {
      return active.size;
    },
    /** Opens a machine did not answer with its data channel within openTimeoutMs, on this replica since it started. */
    get openTimeouts() {
      return openTimeouts;
    },
    /**
     * A client key was revoked, or one value of it (valueId): its waiting connects and its open channels on this
     * replica (only those that value opened) end with the close code and reason of unauthorized, the same refusal a
     * worker gets for a key RPA Control does not know. The machine of a channel is closed with going away. Returns how
     * many connections ended.
     */
    endKey(keyId, { valueId } = {}) {
      revokedAt.set(valueId ?? keyId, ++revocations);
      return endWhere((client) => client.id === keyId && (valueId === undefined || client.valueId === valueId));
    },
    /** The waiting connects and open channels on this replica that a client key value opened. */
    valueConnections(valueId) {
      let n = 0;
      for (const w of waiters) if (w.client.valueId === valueId) n++;
      for (const [, a] of active) if (a.client.valueId === valueId) n++;
      return n;
    },
    endAll,
    /** The stop: endAll, and the line of waiters ends for good. */
    async close() {
      clearInterval(sweep);
      endAll();
      pools.close();
    },
  };

  /** Ends the waits and channels whose client key matches, as unauthorized. Returns how many. */
  function endWhere(matches) {
    const { code, reason } = closeFor('unauthorized');
    let ended = 0;
    for (const w of [...waiters]) {
      if (!matches(w.client)) continue;
      endWait(w, 'unauthorized');
      ended++;
    }
    for (const [, a] of [...active]) {
      if (!matches(a.client)) continue;
      a.handle.close(code, { reason, machineCode: CLOSE.goingAway });
      ended++;
    }
    return ended;
  }

  /**
   * This replica stopped leading (or stops): waiters and channels are closed with not_leader's close code, pending
   * opens are dropped. The leg goes on serving if the replica leads again.
   */
  function endAll() {
    const { code } = closeFor('not_leader');
    for (const w of [...waiters]) endWait(w, 'not_leader');
    for (const [, a] of [...active]) a.handle.close(code);
    data.close();
  }
}
