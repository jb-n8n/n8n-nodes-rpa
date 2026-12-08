// The worker leg of rpa-control/1: GET /v1/connect on the service listener, where an n8n worker asks for a machine.
//
// The checks, in the protocol's order: the client key, looked up before anything else of the request is parsed or
// decoded (a caller without a valid key gets 401 and learns nothing about the rest); an audit key (403 forbidden: it
// only posts audit events) and a read-only key (403 forbidden: it only reads its pools' machines and capacity); the
// key's caps on waiting connects
// and open channels (429 rate_limited with Retry-After); the query and headers with the protocol's parser (400; also a
// malformed or repeated X-RPA-Features); the policy hash when RPA_CONTROL_REQUIRE_POLICY=1 (403 policy_invalid; only
// its presence is checked); the key's scope (403 forbidden, also for a machine or pool that does not exist; names
// compared without ASCII case); a revoked machine asked for by name (410); with waitMs=0, a free machine now (409
// no_free_machine). The run metadata (X-RPA-Run) and the policy hash are declared, not verified: no decision depends
// on them, and they are never logged.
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
// Client keys: the option lookupClientKey(presentedKey, address) resolves to { id, name, pools, queues, valueId, expiresAt }
// or undefined; the service passes lookupClientKey(db, presentedKey) of secrets.mjs, which reads the client_keys table,
// behind its limit on refused credentials per address (address-limit.mjs: an address over it is refused 429
// rate_limited before the lookup). A
// key may have two values (client-keys.mjs): every connection remembers the value it authenticated with, so revoking
// one value (endKey with valueId) ends only the connections that value opened, and a connection whose value reaches its
// expiry ends within EXPIRY_SWEEP_MS, as for a revoked key.
//
// Channel records. Every data channel is recorded by the service itself as two audit events bot.run (audit.mjs): phase
// start, written once the machine has opened the channel and before the worker is sent `ready` (nothing is read from
// either side meanwhile), and phase end, when the channel ends however it ends. Both name the channel, the machine, the
// id and name of the client key that authenticated, and the run metadata and policy hash as the worker declared them.
// A channel whose start cannot be written is not opened: the worker is closed with internal_error, so no run passes
// without a record. Whatever the node sends or is set to log, each channel has its two records. A connection that
// resumes a channel has its own two, marked resumed.
//
// The resumable data channel (with the option `records`, channel-records.mjs; without it, resume=<channel> is refused
// with 400 as in a service without the feature). A channel runs with the feature `resumable-channel` only when the
// worker named it in X-RPA-Features, the machine's last heartbeat listed it in `features`, and this service keeps
// records. Then `open` and `ready` carry channelFeatures and a channel secret made for that channel; the secret exists
// only between the two messages (never stored, logged or put into an audit event or an error), and the channel's
// record (machine, client key, no secret) is written before `ready`, next to the start event: a channel whose record
// cannot be written is closed with internal_error. A close 1000 from either side of the channel's first connection is
// its end; any other end of a connection (another close, a break, the machine leg closing, the replica stopping) is a
// drop, after which the record stays for a resume (channel-records.mjs says how long).
//
// GET /v1/connect?resume=<channel>: the key, its caps, the query and headers (resume goes alone: with machine, pool or
// waitMs it is 400), the policy hash as for a connect; then the record, read from the database: a channel opened as
// resumable for this client key whose time has not passed. Without one, 404 channel_unknown, the same answer for an
// unknown channel, another key's, one past its time and one opened without the feature, after the same one lookup. Then
// 101 at once and pings while the worker waits, as for a connect. `resume` (with a new nonce) goes to the machine the
// record names, never to one a heartbeat or the worker names, once that machine's leg is welcomed and its heartbeat
// lists the feature and names the channel (after a failover the machine connects again first). Its data channel, signed
// over that nonce, is accepted within openTimeoutMs; then `ready` with channelFeatures and no secret, and the
// pass-through. When the machine does not open it in time, or the record ends or its time runs out first, the worker
// is closed with 4440 channel_unknown. A newer resume of a channel replaces one still waiting (closed with 1001). The
// machine, which holds the secret, checks it inside the channel: the service only routes.
import { ControlProtocolError } from '../protocol/errors.mjs';
import { isAddressLimited } from './address-limit.mjs';
import { CONTROL_ERRORS, CONTROL_LIMITS } from '../protocol/limits.mjs';
import { closeFor, message, newChannelId, newNonce, newSecret, parseClientKey, parseConnectRequest, requestHeaders } from '../protocol/messages.mjs';
import { parseFeaturesHeader, RESUME_ERRORS, RESUME_FEATURE, RESUME_SECRET_KIND, withChannelOffer } from '../protocol/resumable.mjs';
import { acceptKey, FrameReader, isWebSocketKey, OPCODE, WsProtocolError } from '../protocol/ws.mjs';
import { answerPing, CLOSE, createDataChannels, joinChannel, serverFrame, writeClose } from './channels.mjs';
import { refuseUpgrade } from './http.mjs';
import { foldName } from './names.mjs';
import { createPools } from './pools.mjs';
import { ROLES } from './role.mjs';

// The machine side runs in RPA Control alone (role.mjs: RPA Queue has none), so its texts name RPA Control.
const PRODUCT = ROLES.control.product;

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

/** The names of the parameters of a query (without "?"), as written. */
const queryNames = (query) => query.split('&').filter(Boolean).map((p) => (p.includes('=') ? p.slice(0, p.indexOf('=')) : p));

/** An error code of rpa-control/1 or of the resumable channel: its HTTP status and close code. */
const errorOf = (code) => CONTROL_ERRORS[code] ?? RESUME_ERRORS[code];

/** The audit of a service that records nothing (tests of the leg alone). */
const NO_AUDIT = Object.freeze({ record: async () => {}, emit: async () => true });

const MESSAGES = Object.freeze({
  unauthorized: 'The client key is not valid.',
  rate_limited: 'This client key is over one of its caps.',
  address_limited: 'Too many requests from this address were refused for a credential that is not valid; try again later.',
  invalid_message: 'The request does not follow the protocol.',
  resume: 'Resuming a data channel is not supported by this version.',
  too_large: 'A header of the request is too large.',
  policy_invalid: `${PRODUCT} requires the policy hash of the instance (X-RPA-Policy-Hash).`,
  forbidden: 'This client key does not reach that machine or pool.',
  read_only: 'This client key is read-only: it only reads the machines and capacity of its pools.',
  machine_revoked: 'The machine was revoked.',
  no_free_machine: 'No machine was free.',
  channel_unknown: `${PRODUCT} has no resumable channel of that id for this client key.`,
  internal_error: `${PRODUCT} could not answer this request.`,
  not_leader: `This replica of ${PRODUCT} does not lead: another replica leads, or this one cannot reach its database (its log says which); try again.`,
});

/**
 * @param {{ registry: ReturnType<import('./registry.mjs').createRegistry>, log: any, publicHosts: readonly string[],
 *   requirePolicy: boolean, lookupClientKey: (key: string) => Promise<{ id: string, pools: string[], queues: string[] } | undefined>,
 *   limits?: Partial<typeof WORKER_LEG_LIMITS>, audit?: { record: Function, emit: Function }, leading?: () => boolean,
 *   records?: ReturnType<import('./channel-records.mjs').createChannelRecords> }} options
 *   audit: where the channel records go (createAudit; default: nowhere); leading: whether this replica leads, checked
 *   again before the 101 (the listener checked it before the lookups; default: always); records: the records of
 *   resumable channels (default: none, and the service does not offer the feature)
 */
export function createWorkerLeg({ registry, log, publicHosts, requirePolicy, lookupClientKey, limits = {}, audit = NO_AUDIT, leading = () => true, records }) {
  const L = { ...WORKER_LEG_LIMITS, ...limits };
  /** Whether the entry is still its machine's live leg: an open sent on any other is never joined. */
  const isLive = (entry) => registry.get(entry.machineId) === entry;
  const data = createDataChannels({ log, publicHosts, isLive, openTimeoutMs: L.openTimeoutMs });
  /** client key id -> { waiting, channels } */
  const perKey = new Map();
  /** Waiting workers (in the line, or with an open on its way; also the ones waiting for a resume). */
  const waiters = new Set();
  /** channel id -> { machineId, keyId, handle } of the joined connections. */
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
  /** A key into `active` for each joined connection (a channel and its resumes are joined one after the other). */
  let joins = 0;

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
    const status = errorOf(code).http;
    const retry = status === 429 || status === 503 ? { 'Retry-After': String(CONTROL_LIMITS.retryAfterSeconds) } : {};
    log.info('upgrade refused', { listener: 'service', path: '/v1/connect', status, error: code });
    refuseUpgrade(socket, status, code, text, retry);
  }

  registry.subscribe((change) => {
    // A revoked or released machine is never offered again under its id: the waiters for it end with the drop's code,
    // and its resumable channels end (a resume waiting for it ends with channel_unknown).
    if (change.type === 'drop') {
      for (const w of pools.waitingFor(change.machineId)) endWait(w, change.code);
      records?.endMachine(change.machineId);
    }
    if (change.type === 'drop' || change.type === 'detach') {
      // Every data channel closes with its machine leg, and every open still pending on it is given up. A resumable
      // channel is only dropped by its leg closing (the machine holds it for a resume); a drop of the machine ends it.
      for (const [, a] of active) if (a.machineId === change.machineId) a.handle.close(CLOSE.goingAway, { ends: change.type === 'drop' });
      data.cancelMachine(change.machineId, change.type === 'drop' ? change.code : 'machine_gone');
    }
    if (change.type === 'heartbeat' && records) {
      // The record is compared with the claim: one the machine no longer names has ended; a resume waiting for this
      // machine goes out once the heartbeat names its channel.
      records.heartbeat(change.machineId, registry.get(change.machineId)?.heartbeat?.channel);
      for (const rec of records.forMachine(change.machineId)) if (rec.waiter) tryResume(rec.waiter);
    }
  });
  // A record that ended here (its machine stopped naming it, its time passed, its key or machine was revoked) ends the
  // resume waiting on it.
  records?.onEnd((rec) => {
    if (rec.waiter) endWait(rec.waiter, 'channel_unknown');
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
    // The headers as sent: one given more than once is refused (Node's req.headers keeps the first of some).
    const headers = requestHeaders(req);
    let key;
    try {
      key = parseClientKey(headers);
    } catch {
      return refuse(socket, 'unauthorized');
    }
    let client;
    const noted = revocations;
    try {
      client = await lookupClientKey(key, ctx?.address);
    } catch (err) {
      // An address over its limit of refused credentials (address-limit.mjs): 429 before any lookup.
      if (isAddressLimited(err)) return refuse(socket, 'rate_limited', MESSAGES.address_limited);
      log.error('could not look up a client key', { error: err });
      return refuse(socket, 'internal_error');
    }
    if (!client) return refuse(socket, 'unauthorized');
    // An audit key reaches no pool (migration 0010): it only posts audit events. A read-only key reaches none either
    // (its pools are in read_pools, migration 0015): it only reads. Both are refused by name, not left to the scope.
    if (client.audit) return refuse(socket, 'forbidden');
    if (client.readOnly) return refuse(socket, 'forbidden', MESSAGES.read_only);
    if (overCap(client.id)) return refuse(socket, 'rate_limited');

    const q = req.url.indexOf('?');
    const query = q < 0 ? '' : req.url.slice(q + 1);
    let request;
    let features = [];
    try {
      request = parseConnectRequest(query, headers);
      // A service without the feature ignores the header, as it ignores every header it does not know.
      if (records) features = parseFeaturesHeader(req.rawHeaders);
    } catch (err) {
      if (!(err instanceof ControlProtocolError)) throw err;
      return refuse(socket, err.code === 'too_large' ? 'too_large' : 'invalid_message');
    }
    if (request.target.resume !== undefined) {
      if (!records) return refuse(socket, 'invalid_message', MESSAGES.resume);
      // resume goes alone (the parser refuses it with machine or pool, or twice).
      if (queryNames(query).includes('waitMs')) return refuse(socket, 'invalid_message');
    }
    if (requirePolicy && request.policyHash === undefined) return refuse(socket, 'policy_invalid');
    if (request.target.resume !== undefined) return resume(req, socket, head, ctx, client, request, noted);

    const scope = new Set(client.pools.map(foldName));
    let target;
    let released = false;
    try {
      if (request.target.machine !== undefined) {
        const row = await registry.findMachineByName(request.target.machine);
        if (!row || !scope.has(foldName(row.pool))) return refuse(socket, 'forbidden');
        if (row.status === 'revoked') return refuse(socket, 'machine_revoked');
        released = row.status === 'released';
        // The machine's pool goes with the target: a waiter for one machine counts under its pool (pools.mjs capacity).
        target = pools.target({ machineId: row.id, pool: row.pool });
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
    wait(socket, head, client, request, target, ctx?.address, { features });
    return undefined;
  }

  /**
   * resume=<channel>: routed by the record alone. Unknown, another key's, past its time: one answer after one lookup,
   * so the answer tells a caller nothing about channels of other keys.
   */
  async function resume(req, socket, head, ctx, client, request, noted) {
    let found;
    try {
      found = await records.lookup(request.target.resume);
    } catch (err) {
      log.error('could not look up the record of a resumable channel', { error: err });
      return refuse(socket, 'internal_error');
    }
    if (!found || found.record.keyId !== client.id) return refuse(socket, 'channel_unknown');
    if (overCap(client.id)) return refuse(socket, 'rate_limited');
    if (socket.destroyed) return undefined;
    if (revokedSince(client, noted) || expired(client, Date.now())) return refuse(socket, 'unauthorized');
    if (!leading()) return refuse(socket, 'not_leader');
    if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || !isWebSocketKey(req.headers['sec-websocket-key'])) {
      return refuse(socket, 'invalid_message');
    }
    // The record may have ended while it was looked up.
    if (records.get(found.record.channel) !== found.record) return refuse(socket, 'channel_unknown');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}\r\nCache-Control: no-store\r\n\r\n`);
    wait(socket, head, client, request, { rec: found.record }, ctx?.address, { waitMs: found.leftMs });
    return undefined;
  }

  /**
   * The worker waits, pinged, reading only pongs, pings and a close: in the line for a machine (target: { machineId }
   * or { pool }), or for its channel to resume (target: { rec }, for at most waitMs, the record's time left).
   */
  function wait(socket, head, client, request, target, address, { features = [], waitMs = request.waitMs } = {}) {
    counts(client.id).waiting++;
    // since: when the wait began (the monotonic clock), for how long the longest waiter of a pool has waited. It decides
    // nothing: the order of the line and every time limit are as before.
    const waiter = { ...target, client, run: request.run, policyHash: request.policyHash, address, socket, features, done: false, left: false, since: performance.now() };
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
    waiter.deadline = performance.now() + waitMs;
    armExpiry(waiter);
    if (head?.length) onData(head);
    socket.resume();
    if (waiter.done) return;
    if (!waiter.rec) {
      pools.enqueue(waiter);
      return;
    }
    // A newer resume of the channel replaces one still waiting.
    const earlier = waiter.rec.waiter;
    waiter.rec.waiter = waiter;
    if (earlier) endWait(earlier, CLOSE.goingAway);
    tryResume(waiter);
  }

  /**
   * The end of the wait counts only while the waiter is in the line. An open that is on its way is bounded by its own
   * time (openTimeoutMs), not by the wait: the timer stops at the open and runs again, for what is left, if the waiter
   * goes back to the line. A resume's wait runs out with its record's time.
   */
  function armExpiry(waiter) {
    waiter.expiry = setTimeout(() => endWait(waiter, waiter.rec ? 'channel_unknown' : 'no_free_machine'), Math.max(0, waiter.deadline - performance.now()));
  }

  function leaveWait(waiter) {
    if (waiter.left) return;
    waiter.left = true;
    clearInterval(waiter.pinger);
    clearTimeout(waiter.expiry);
    pools.remove(waiter);
    waiters.delete(waiter);
    if (waiter.rec?.waiter === waiter) waiter.rec.waiter = undefined;
    counts(waiter.client.id).waiting--;
    release(waiter.client.id);
  }

  /** Ends a wait: with an error code's close (and the code as reason), or a close code with an empty reason. */
  function endWait(waiter, code) {
    if (waiter.done) return;
    waiter.done = true;
    leaveWait(waiter);
    waiter.stopReading();
    const close = typeof code === 'number' ? { code, reason: '' } : { code: errorOf(code).close, reason: code };
    writeClose(waiter.socket, close.code, close.reason);
  }

  /** The line gave the waiter a machine: reserve it, send it `open`, and wait for its data channel. */
  function open(waiter, entry) {
    const channel = newChannelId();
    const nonce = newNonce();
    clearTimeout(waiter.expiry);
    entry.channel = channel;
    remember(entry.openedChannels, channel);
    // Resumable only when the worker, the machine (its last heartbeat) and this service all support it. The secret is
    // made for this channel, sent in `open` and handed to `ready`, and kept nowhere.
    const resumable = records !== undefined && waiter.features.includes(RESUME_FEATURE) && entry.heartbeat?.features?.includes(RESUME_FEATURE) === true;
    const secret = resumable ? newSecret(RESUME_SECRET_KIND) : undefined;
    entry.leg.send(resumable ? withChannelOffer(message.open(channel, nonce), { secret }) : message.open(channel, nonce));
    data.expect(channel, { entry, nonce }).then(
      (opened) => joined(waiter, entry, channel, opened, { secret }),
      (err) => {
        // Not opened in time: the machine waits for its next heartbeat, and the operator can see it.
        unreserve(entry, channel, err.code === 'open_timeout');
        if (err.code === 'open_timeout') {
          openTimeouts++;
          log.warn('machine did not open its data channel', { machineId: entry.machineId });
        }
        // The machine asked for by id was revoked or released while its open was pending: the wait ends with that code.
        if ((err.code === 'machine_revoked' || err.code === 'machine_released') && waiter.machineId === entry.machineId) endWait(waiter, err.code);
        backToLine(waiter);
        // A machine not skipped may be free again at once: to the line, after the waiter is back at its head.
        pools.offer(entry);
      },
    );
  }

  /**
   * A resume goes to the machine of the record, once its leg is welcomed and its heartbeat lists the feature and names
   * the channel (the record decides the machine; the heartbeat only says the machine still holds the channel). One
   * resume is on its way at a time; a machine leg that closes before the data channel opens makes it wait for the next.
   */
  function tryResume(w) {
    const rec = w.rec;
    if (w.gone() || rec.resuming === w || records.get(rec.channel) !== rec) return;
    const entry = registry.get(rec.machineId);
    const hb = entry?.heartbeat;
    if (!hb || hb.channel !== rec.channel || !hb.features?.includes(RESUME_FEATURE)) return;
    const nonce = newNonce();
    // A data channel still awaited for an earlier resume of this channel is given up: only the newest is joined.
    data.cancel(rec.channel, 'replaced');
    rec.resuming = w;
    entry.leg.send(message.resume(rec.channel, nonce));
    data.expect(rec.channel, { entry, nonce }).then(
      (opened) => {
        if (rec.resuming === w) rec.resuming = false;
        joined(w, entry, rec.channel, opened, { rec });
      },
      (err) => {
        if (rec.resuming === w) rec.resuming = false;
        if (err.code === 'replaced' || w.gone()) return;
        if (err.code === 'open_timeout') {
          log.warn('machine did not open its data channel for a resume', { machineId: entry.machineId });
          endWait(w, 'channel_unknown');
          return;
        }
        // The machine's leg closed (or was replaced): the resume goes out again on its next one.
        tryResume(w);
      },
    );
  }

  /**
   * The machine's reservation for `channel` ends (its open came to nothing, or the channel ended): when, for the choice
   * among free machines (the one whose last channel ended longest ago); with `skip`, the machine is not offered again
   * until its next heartbeat.
   */
  function unreserve(entry, channel, skip) {
    if (entry.channel === channel) entry.channel = undefined;
    entry.channelEndedAt = performance.now();
    if (skip) entry.skip = true;
  }

  /**
   * A waiter whose open came to nothing goes back to the head of the line (unless it has left it), for what is left of
   * its wait; when nothing is left, the wait ends with no_free_machine.
   */
  function backToLine(waiter) {
    if (!waiter.gone() && waiter.deadline <= performance.now()) endWait(waiter, 'no_free_machine');
    if (waiter.gone()) return;
    armExpiry(waiter);
    pools.requeueFirst(waiter);
  }

  /**
   * The machine opened the data channel: the start is recorded (and, for a resumable channel, its record written), then
   * `ready` and the pass-through. `secret`: the channel was agreed resumable at this open; `rec`: this connection
   * resumes the channel of that record.
   */
  function joined(waiter, entry, channel, { socket, head }, { secret, rec: resumes } = {}) {
    // Checked in the same step that pairs the sockets: the open's leg must still be the machine's live one.
    if (waiter.gone() || !isLive(entry)) {
      writeClose(socket, 1001);
      if (resumes) {
        tryResume(waiter);
        return;
      }
      // The machine holds that channel until it sees the close: not offered again before its next heartbeat.
      unreserve(entry, channel, true);
      backToLine(waiter);
      return;
    }
    waiter.done = true;
    leaveWait(waiter);
    waiter.stopReading();
    // Nothing is read from the worker (or the machine, whose socket the data channels hand over paused) until the
    // channel's start is recorded and the relay takes both sides.
    waiter.socket.pause();
    entry.channel = channel;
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
      ...(resumes ? { resumed: true } : {}),
    };
    const openedAt = performance.now();
    const at = ++joins;
    /** The record of a resumable channel: the one resumed, or the one written below. */
    let rec = resumes;
    /** The relay, once joined; until then a close of the service (stop, revoked key) is kept and applied after. */
    let handle;
    let closedEarly;
    /** The service ends the channel for good (a revoked key or machine), not a drop. */
    let ends = false;
    const slot = {
      machineId: entry.machineId,
      keyId,
      client: waiter.client,
      // What the console shows as the machine's run in progress (declared by the worker, not verified).
      run: { bot: waiter.run?.bot, version: waiter.run?.version, since: new Date() },
      handle: {
        close: (code = CLOSE.goingAway, options = {}) => {
          if (options.ends) ends = true;
          if (handle) handle.close(code, options);
          else closedEarly ??= { code, ...options };
        },
      },
    };
    active.set(at, slot);
    const free = () => {
      active.delete(at);
      c.channels--;
      release(keyId);
      // Not offered again until its next heartbeat (which offers it): the last one predates the channel, and the machine
      // may not have seen it close yet (or its runner refused the run as busy, which is told the same way).
      unreserve(entry, channel, true);
    };
    let ended = false;
    const finish = (endedBy, extra = {}, closeCode = undefined) => {
      if (ended) return;
      ended = true;
      free();
      if (rec) {
        rec.joins--;
        // The channel's end: a close 1000 on its first connection, or the service's. A close on a connection that
        // resumed it decides nothing (the machine closes a refused resume so); any other end is a drop.
        if (ends || (!resumes && closeCode === CLOSE.normal)) records.end(rec);
      }
      audit.emit('bot.run', { ...record, phase: 'end', endedBy, durationMs: Math.round(performance.now() - openedAt), ...extra });
    };
    const writes = [audit.record('bot.run', { ...record, phase: 'start' })];
    if (secret !== undefined) writes.push(records.add({ channel, machineId: entry.machineId, keyId }).then((r) => { rec = r; }));
    Promise.allSettled(writes).then(([started, kept]) => {
      if (started.status === 'rejected' || kept?.status === 'rejected') {
        // No record, no run: the worker is told it may try again, the machine sees its channel close.
        if (started.status === 'rejected') log.error('could not record the start of a run in the audit outbox; the channel is closed', { machineId: entry.machineId, error: started.reason });
        else log.error('could not write the record of a resumable channel; the channel is closed', { machineId: entry.machineId, error: kept.reason });
        if (rec && !resumes) records.end(rec);
        const { code, reason } = closeFor('internal_error');
        writeClose(waiter.socket, code, reason);
        writeClose(socket, CLOSE.goingAway);
        free();
        return;
      }
      if (rec) rec.joins++;
      const late = closedEarly ?? (waiter.socket.destroyed || socket.destroyed || !isLive(entry) ? {} : undefined);
      if (late) {
        // The worker never got `ready` (nor the secret): nothing can resume this connection.
        if (!resumes) ends = true;
        writeClose(waiter.socket, late.code ?? CLOSE.goingAway, late.reason ?? '');
        writeClose(socket, late.machineCode ?? late.code ?? CLOSE.goingAway);
        finish(closedEarly ? 'service' : waiter.socket.destroyed ? 'worker' : 'machine');
        return;
      }
      const plain = message.ready({ machine: entry.name, channel, features: entry.heartbeat?.features });
      // The secret goes in the first ready only; the ready that answers a resume names the feature without it.
      const ready = secret !== undefined ? withChannelOffer(plain, { secret }) : resumes ? withChannelOffer(plain) : plain;
      handle = joinChannel({
        worker: waiter.socket,
        machine: socket,
        machineHead: head,
        ready,
        maxMessageBytes: L.maxDataMessageBytes,
        onEnd: ({ runnerBusy, by, closeCode }) => finish(by, runnerBusy ? { runnerBusy: true } : {}, closeCode),
      });
      log.info(resumes ? 'data channel resumed' : 'data channel opened', { machineId: entry.machineId, clientKeyId: keyId });
    });
  }

  return {
    connect,
    data: data.upgrade,
    /** Workers waiting for a machine, or for a channel to resume, on this replica. */
    get waiting() {
      return waiters.size;
    },
    /** Data channels open on this replica (a resumed channel counts again from its resume). */
    get channelsOpen() {
      return active.size;
    },
    /** Opens a machine did not answer with its data channel within openTimeoutMs, on this replica since it started. */
    get openTimeouts() {
      return openTimeouts;
    },
    /**
     * Each pool with a machine connected here or a run in the line for one, now (pools.mjs capacity): online and free
     * machines, runs waiting (and how many of them for one machine), and the longest wait in ms. Read by the admin API's
     * and the console's pool list on the replica that leads, which holds every connection.
     */
    capacity: () => pools.capacity(performance.now()),
    /**
     * A client key was revoked, or one value of it (valueId): its waiting connects and resumes and its open channels on
     * this replica (only those that value opened) end with the close code and reason of unauthorized, the same refusal
     * a worker gets for a key RPA Control does not know, and the records of those channels end (for a key: all its
     * resumable channels' records). The machine of a channel is closed with going away. Returns how many connections
     * ended.
     */
    endKey(keyId, { valueId } = {}) {
      revokedAt.set(valueId ?? keyId, ++revocations);
      const ended = endWhere((client) => client.id === keyId && (valueId === undefined || client.valueId === valueId));
      if (valueId === undefined) records?.endKey(keyId);
      return ended;
    },
    /** The waiting connects and open channels on this replica that a client key value opened. */
    valueConnections(valueId) {
      let n = 0;
      for (const w of waiters) if (w.client.valueId === valueId) n++;
      for (const [, a] of active) if (a.client.valueId === valueId) n++;
      return n;
    },
    /** The runs in progress on this replica, by machine id: { bot, version, since: Date } as the worker declared them. */
    runs() {
      const out = new Map();
      for (const [, a] of active) out.set(a.machineId, a.run);
      return out;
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
      // For good: the channel's record ends with it, so it cannot be resumed.
      a.handle.close(code, { reason, machineCode: CLOSE.goingAway, ends: true });
      ended++;
    }
    return ended;
  }

  /**
   * This replica stopped leading (or stops): waiters and channels are closed with not_leader's close code, pending
   * opens are dropped, and the records are forgotten here (their rows stay: the replica that leads next routes by
   * them). The leg goes on serving if the replica leads again.
   */
  function endAll() {
    const { code } = closeFor('not_leader');
    for (const w of [...waiters]) endWait(w, 'not_leader');
    for (const [, a] of [...active]) a.handle.close(code);
    data.close();
    records?.clear();
  }
}
