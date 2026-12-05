// The machine leg of rpa-control/1: GET /v1/machine on the service listener, upgraded to a WebSocket.
//
// Before anything else of a connection is looked at, the machine connections are counted: the leg holds at most
// maxMachines (three quarters of the service listener's connections, http.mjs connectionShares), so that runs, work
// queue claims and short requests always have room. Every connection of this leg that is open counts, signed in or
// not, until its socket has closed: a machine that connects again while the service still holds its earlier leg is
// refused at the limit until that leg has closed (as soon as the machine's own close or the end of its TCP connection
// arrives; for a leg whose connection went silent, once no heartbeat came for offlineAfterMs). Then the per-address
// limit (the address the listener counts: the connection's, or the one a trusted proxy reports; IPv6 by /64) and the
// total of unauthenticated connections are checked. Over any of the three: 429 too_many_connections with Retry-After,
// each with its own message. Then the service sends one challenge with a nonce of this connection, and the machine has
// authTimeoutMs to answer one `auth`; any other message before the welcome, of a known type or not, closes the leg
// with invalid_message, and nothing over maxPreAuthMessageBytes is read.
//
// The auth: the machine id's stored row and the signature over the machine text (protocol, purpose, audience, machine
// id, this connection's nonce), where the audience is one of the configured public host names (never the request's
// Host). The nonce is accepted once: it belongs to this connection, and a second auth on it (also with the other,
// malleated form of the signature) closes the leg. Only when the signature verifies does the row's status count:
// pending, revoked and released close with their codes. A second connection for a machine id that is connected: the
// first is pinged; with a pong within duplicateProbeMs the second is closed with machine_duplicate and the event
// machine.duplicate is recorded, otherwise the first is closed and the second accepted.
//
// After the welcome: control messages up to maxControlMessageBytes, at most maxMachineMessages in any
// machineMessageWindowMs (more: rate_limited); a ping every pingIntervalMs; no heartbeat for offlineAfterMs on the
// service's clock closes the leg. A heartbeat's `channel` is a claim: it counts when the service opened that channel
// for this machine on this leg, or keeps a record of it as a resumable channel of this machine (channel-records.mjs:
// the machine holds it for a resume on any of its legs, and the records are read from the database at its sign-in, so
// a replica that leads after a failover knows them). Any other channel, one of another machine's records included,
// closes the leg with invalid_message. A type this version does not know is ignored. Every close uses the protocol's
// close code and the error code as its reason.
import { randomBytes } from 'node:crypto';
import { ControlProtocolError } from '../protocol/errors.mjs';
import { CONTROL_LIMITS } from '../protocol/limits.mjs';
import { closeFor, message, newNonce, parseMachineMessage, publicKeyObject, signedText, verifySignature } from '../protocol/messages.mjs';
import { acceptUpgrade, isWebSocketKey } from '../protocol/ws.mjs';
import { addressBucket, refuseUpgrade } from './http.mjs';
import { ROLES } from './role.mjs';

// The machine side runs in RPA Control alone (role.mjs: RPA Queue has none), so its texts name RPA Control.
const PRODUCT = ROLES.control.product;
const setting = (suffix) => `${ROLES.control.settingsPrefix}${suffix}`;

/** The limits of the machine leg: the protocol's constants. Tests pass shorter times. */
export const MACHINE_LEG_LIMITS = Object.freeze({
  authTimeoutMs: CONTROL_LIMITS.authTimeoutMs,
  pingIntervalMs: CONTROL_LIMITS.pingIntervalMs,
  offlineAfterMs: CONTROL_LIMITS.offlineAfterMs,
  duplicateProbeMs: CONTROL_LIMITS.duplicateProbeMs,
  maxMachineMessages: CONTROL_LIMITS.maxMachineMessages,
  machineMessageWindowMs: CONTROL_LIMITS.machineMessageWindowMs,
  maxUnauthenticatedPerAddress: CONTROL_LIMITS.maxUnauthenticatedPerAddress,
  maxUnauthenticatedTotal: CONTROL_LIMITS.maxUnauthenticatedTotal,
  maxPreAuthMessageBytes: CONTROL_LIMITS.maxPreAuthMessageBytes,
  maxControlMessageBytes: CONTROL_LIMITS.maxControlMessageBytes,
});

const MESSAGES = Object.freeze({
  too_many_connections: 'Too many connections from this address have not authenticated yet.',
  too_many_machines:
    `${PRODUCT} holds as many machines as its connection limit allows (three quarters of ${setting('SERVICE_MAX_CONNECTIONS')}, so that runs keep room); try again later.`,
  invalid_message: 'The machine leg takes a WebSocket upgrade.',
});

/** The close for a stored status other than active. */
const STATUS_CLOSE = Object.freeze({ pending: 'machine_pending', revoked: 'machine_revoked', released: 'machine_released' });

/** The audience line of a configured public host name: the port is always written, 443 when the setting has none. */
export const audienceOfHost = (host) => (/:[0-9]+$/.test(host) ? host : `${host}:443`);

/**
 * @param {{ registry: ReturnType<import('./registry.mjs').createRegistry>, log: ReturnType<import('./log.mjs').createLogger>,
 *   publicHosts: readonly string[], limits?: Partial<typeof MACHINE_LEG_LIMITS>, now?: () => number,
 *   records?: ReturnType<import('./channel-records.mjs').createChannelRecords>, maxMachines?: number }} options
 *   publicHosts: config.publicHosts, read at each auth; now: the monotonic clock in ms; records: the records of
 *   resumable channels (without them only the channels opened on the leg count); maxMachines: the connections this leg
 *   holds at most (the service listener's shares.machines; none when absent)
 * @returns {{ upgrade: Function, close: () => Promise<void>, readonly unauthenticated: number, readonly open: number }}
 */
export function createMachineLeg({ registry, log, publicHosts, limits = {}, now = () => performance.now(), records, maxMachines = Infinity }) {
  const L = { ...MACHINE_LEG_LIMITS, ...limits };
  /** Unauthenticated connections by address bucket, and in all. */
  const perAddress = new Map();
  let unauthenticated = 0;
  /** Every open connection of this leg, for the stop. */
  const conns = new Set();
  /** Machine ids whose duplicate probe is running. */
  const probing = new Set();

  const audiences = () => publicHosts.map(audienceOfHost);

  /** Whether the signature is the key's over the machine text for one of the public host names. */
  function verifies(key, machineId, nonce, signature) {
    return audiences().some((audience) => {
      try {
        return verifySignature(key, signedText('machine', { audience, machineId, nonce }), signature);
      } catch {
        return false;
      }
    });
  }

  const tooMany = (socket, ctx, text) => {
    log.info('upgrade refused', { listener: 'service', path: ctx.path, status: 429, error: 'too_many_connections' });
    refuseUpgrade(socket, 429, 'too_many_connections', text, { 'Retry-After': String(CONTROL_LIMITS.retryAfterSeconds) });
  };

  function upgrade(req, socket, head, ctx) {
    // Machines never take the room runs, claims and short requests need.
    if (conns.size >= maxMachines) return tooMany(socket, ctx, MESSAGES.too_many_machines);
    const bucket = addressBucket(ctx.address);
    if ((perAddress.get(bucket) ?? 0) >= L.maxUnauthenticatedPerAddress || unauthenticated >= L.maxUnauthenticatedTotal) {
      return tooMany(socket, ctx, MESSAGES.too_many_connections);
    }
    if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || !isWebSocketKey(req.headers['sec-websocket-key'])) {
      refuseUpgrade(socket, 400, 'invalid_message', MESSAGES.invalid_message);
      return;
    }
    const conn = acceptUpgrade(req, socket, head, { headers: { 'Cache-Control': 'no-store' }, maxMessageBytes: L.maxPreAuthMessageBytes });
    run(conn, bucket);
  }

  function run(conn, bucket) {
    conns.add(conn);
    perAddress.set(bucket, (perAddress.get(bucket) ?? 0) + 1);
    unauthenticated++;
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      unauthenticated--;
      const n = perAddress.get(bucket) - 1;
      if (n === 0) perAddress.delete(bucket);
      else perAddress.set(bucket, n);
    };

    // challenged -> checking (one auth received) -> welcomed; ended once a close was sent.
    let state = 'challenged';
    let entry;
    let offlineTimer;
    let pingTimer;
    const recent = [];
    const nonce = newNonce();

    /** Closes the leg; from now on the machine is not counted connected. code: an error code, or a close code. */
    const end = (code) => {
      if (state === 'ended') return;
      state = 'ended';
      if (entry) registry.detach(entry.machineId, leg);
      const close = typeof code === 'number' ? { code, reason: '' } : closeFor(code);
      conn.close(close.code, close.reason);
    };

    const leg = {
      send: (text) => conn.sendText(text),
      /** Closes with an error code's close; machine_revoked is preceded by `revoked`. */
      end(code) {
        if (code === 'machine_revoked' && state === 'welcomed') conn.sendText(message.revoked());
        end(code);
      },
      /** Pings; resolves to whether the matching pong came within ms. */
      probe(ms) {
        return new Promise((resolve) => {
          const payload = randomBytes(8);
          const done = (alive) => {
            clearTimeout(timer);
            conn.off('pong', onPong);
            conn.off('close', onClose);
            resolve(alive);
          };
          const onPong = (p) => p.equals(payload) && done(true);
          const onClose = () => done(false);
          const timer = setTimeout(() => done(false), ms);
          conn.on('pong', onPong);
          conn.on('close', onClose);
          conn.ping(payload);
        });
      },
    };

    const authTimer = setTimeout(() => end('auth_timeout'), L.authTimeoutMs);

    const armOffline = () => {
      clearTimeout(offlineTimer);
      offlineTimer = setTimeout(() => {
        log.info('machine offline: no heartbeat', { machineId: entry.machineId });
        end(1001);
      }, L.offlineAfterMs);
    };

    /** Refuses a message the parser refused: too_large or invalid_message (an unknown type before the welcome too). */
    const refuse = (err) => {
      if (!(err instanceof ControlProtocolError)) {
        log.error('a machine leg message failed', { error: err });
        return end('internal_error');
      }
      return end(err.code === 'too_large' ? 'too_large' : 'invalid_message');
    };

    async function check(auth) {
      // Taken before the first wait: a drop (revoke, release) that lands while this sign-in waits makes attach refuse.
      const dropCount = registry.dropCount(auth.machineId);
      let row;
      try {
        row = await registry.findMachine(auth.machineId);
      } catch (err) {
        log.error('could not look up a machine', { error: err });
        return end('internal_error');
      }
      if (state !== 'checking') return undefined;
      const key = row && publicKeyObject(row.publicKey);
      if (!key || !verifies(key, auth.machineId, nonce, auth.signature)) return end('unauthorized');
      clearTimeout(authTimer);
      uncount();
      if (row.status !== 'active') return end(STATUS_CLOSE[row.status] ?? 'unauthorized');

      if (probing.has(row.id)) {
        registry.record({ type: 'machine.duplicate', machineId: row.id, name: row.name, pool: row.pool });
        return end('machine_duplicate');
      }
      const existing = registry.get(row.id);
      if (existing) {
        probing.add(row.id);
        let alive;
        try {
          alive = await existing.leg.probe(L.duplicateProbeMs);
        } finally {
          probing.delete(row.id);
        }
        if (state !== 'checking') return undefined;
        if (alive && registry.get(row.id) === existing) {
          registry.record({ type: 'machine.duplicate', machineId: row.id, name: row.name, pool: row.pool });
          return end('machine_duplicate');
        }
        if (registry.get(row.id) === existing) {
          log.info('machine leg replaced: the earlier one did not answer its ping', { machineId: row.id });
          registry.detach(row.id, existing.leg);
          existing.leg.end('machine_duplicate');
        }
      }
      if (records) {
        // The machine's resumable channels, so a heartbeat naming one it holds for a resume counts on this leg.
        try {
          await records.loadMachine(row.id);
        } catch (err) {
          log.error('could not read the records of a machine\'s resumable channels', { machineId: row.id, error: err });
          return end('internal_error');
        }
        if (state !== 'checking') return undefined;
      }
      return welcome(row, dropCount, key);
    }

    /** The machine was dropped while its sign-in waited: the leg ends as the stored status now says. */
    async function endDropped(machineId) {
      let row;
      try {
        row = await registry.findMachine(machineId);
      } catch (err) {
        log.error('could not look up a machine', { error: err });
        return end('internal_error');
      }
      log.info('machine dropped while signing in', { machineId });
      return end(STATUS_CLOSE[row?.status] ?? 'unauthorized');
    }

    function welcome(row, dropCount, key) {
      let text;
      try {
        text = message.welcome({ machineId: row.id, name: row.name, pool: row.pool });
      } catch (err) {
        log.error('a stored machine cannot be welcomed: its name or pool is not of the protocol format', { machineId: row.id, error: err });
        return end('internal_error');
      }
      // Attached first, and only when the machine was not dropped since this sign-in read its row.
      entry = registry.attach({ machineId: row.id, name: row.name, pool: row.pool, key, leg }, dropCount);
      if (!entry) return endDropped(row.id);
      state = 'welcomed';
      conn.maxMessageBytes = L.maxControlMessageBytes;
      conn.sendText(text);
      pingTimer = setInterval(() => conn.ping(), L.pingIntervalMs);
      armOffline();
      log.info('machine connected', { machineId: row.id });
      return undefined;
    }

    /** At most maxMachineMessages in any machineMessageWindowMs, on the monotonic clock. */
    const overRate = () => {
      const t = now();
      while (recent.length > 0 && t - recent[0] >= L.machineMessageWindowMs) recent.shift();
      if (recent.length >= L.maxMachineMessages) return true;
      recent.push(t);
      return false;
    };

    function onWelcomed(text) {
      if (overRate()) return end('rate_limited');
      let m;
      try {
        m = parseMachineMessage(text, { authenticated: true });
      } catch (err) {
        if (err instanceof ControlProtocolError && err.code === 'unknown_type') return undefined;
        return refuse(err);
      }
      // A heartbeat (the only known type after the welcome). Its channel is a claim, checked against our record.
      if (m.channel !== undefined && !entry.openedChannels.has(m.channel) && !records?.holds(entry.machineId, m.channel)) return end('invalid_message');
      registry.heartbeat(entry.machineId, m);
      armOffline();
      return undefined;
    }

    conn.on('text', (text) => {
      if (state === 'welcomed') return onWelcomed(text);
      if (state !== 'challenged') return end('invalid_message');
      let m;
      try {
        m = parseMachineMessage(text, { authenticated: false });
      } catch (err) {
        return refuse(err);
      }
      state = 'checking';
      check(m).catch((err) => {
        log.error('a machine leg auth failed', { error: err });
        end('internal_error');
      });
      return undefined;
    });
    conn.on('binary', () => end('invalid_message'));
    conn.on('close', () => {
      state = 'ended';
      clearTimeout(authTimer);
      clearTimeout(offlineTimer);
      clearInterval(pingTimer);
      uncount();
      conns.delete(conn);
      if (entry) {
        registry.detach(entry.machineId, leg);
        log.info('machine disconnected', { machineId: entry.machineId });
      }
    });

    conn.sendText(message.challenge(nonce));
  }

  return {
    upgrade,
    get unauthenticated() {
      return unauthenticated;
    },
    /** The connections of this leg that are open, signed in or not (the count maxMachines holds). */
    get open() {
      return conns.size;
    },
    /**
     * The stop, or this replica stopped leading: every leg is closed with not_leader's close (the machines connect again,
     * to the replica that leads). The leg goes on taking connections if the replica leads again.
     */
    async close() {
      const open = [...conns];
      const closed = open.map((conn) => new Promise((resolve) => (conn.closed ? resolve() : conn.once('close', resolve))));
      const close = closeFor('not_leader');
      for (const conn of open) conn.close(close.code, close.reason);
      await Promise.all(closed);
    },
  };
}
