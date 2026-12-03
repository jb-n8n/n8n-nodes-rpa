// The machines this replica holds a machine leg for, and their stored rows.
//
// The registry is the service's own record of each connected machine: its leg, its last heartbeat (as the machine
// declared it: mode, session and features recorded as given), when that heartbeat arrived on the service's monotonic
// clock, and the data channels the service opened for it on this leg. A heartbeat's `channel` is only a claim, compared
// with that record. Heartbeats do not write to the database one by one: last_seen and version are written in one
// statement per flushMs for every machine that sent one.
//
// What other parts use:
// - findMachine(machineId): the stored row (id, name, pool, publicKey, status) for the machine leg's check;
// - get(machineId), entries(): the live entries (the worker leg picks machines from them);
// - dropMachine(machineId, code): closes a machine's leg; `machine_revoked` first sends `revoked` (on revoke), and
//   `machine_released` closes with its close code (on release). Resolves to whether there was a leg;
// - list(): every stored machine with its state: online (a leg whose last heartbeat is within offlineAfterMs), busy (as
//   its heartbeat says, or holding a channel the service opened), lastSeen (the latest of the stored and the live time);
// - record(event): an event of the machine leg (machine.duplicate) is logged and handed to onEvent.
import { CONTROL_LIMITS } from '../protocol/limits.mjs';
import { foldSql } from './names.mjs';

/** A stored machine id: the machines table keys rows by uuid. Anything else is no machine (and is never queried). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** How often heartbeats are written to machines.last_seen, in one statement for every machine that sent one. */
export const LAST_SEEN_FLUSH_MS = 10_000;

/**
 * The machines table as the registry reads and writes it. Every statement is one round trip through the pool.
 * @param {{ query: Function }} pool
 */
export function createMachineStore(pool) {
  return {
    /** The row of a machine id, or undefined (also for an id that is not a stored id's form). */
    async findMachine(machineId) {
      if (typeof machineId !== 'string' || !UUID.test(machineId)) return undefined;
      const r = await pool.query('SELECT id::text AS id, name, pool, public_key, status FROM machines WHERE id = $1', [machineId]);
      const row = r.rows[0];
      return row && { id: row.id, name: row.name, pool: row.pool, publicKey: row.public_key, status: row.status };
    },
    /** Writes last_seen (and the version a heartbeat named) for each { id, seenAt: Date, version }. */
    async recordSeen(seen) {
      if (seen.length === 0) return;
      await pool.query(
        `UPDATE machines AS m SET last_seen = v.seen, version = COALESCE(v.version, m.version)
           FROM unnest($1::uuid[], $2::timestamptz[], $3::text[]) AS v (id, seen, version)
          WHERE m.id = v.id AND (m.last_seen IS NULL OR m.last_seen < v.seen)`,
        [seen.map((s) => s.id), seen.map((s) => s.seenAt.toISOString()), seen.map((s) => s.version ?? null)],
      );
    },
    /** Every stored machine, by name without ASCII case. */
    async listMachines() {
      const r = await pool.query(`SELECT id::text AS id, name, pool, status, version, last_seen FROM machines ORDER BY ${foldSql('name')}, name`);
      return r.rows.map((row) => ({ id: row.id, name: row.name, pool: row.pool, status: row.status, version: row.version, lastSeen: row.last_seen }));
    },
  };
}

/**
 * @param {{ store?: ReturnType<typeof createMachineStore>, pool?: { query: Function }, log: ReturnType<import('./log.mjs').createLogger>,
 *   onEvent?: (event: { type: string, machineId: string }) => void, flushMs?: number, offlineAfterMs?: number,
 *   now?: () => number, wallClock?: () => Date }} options store: the machines table (default: createMachineStore(pool));
 *   now: the monotonic clock in ms; wallClock: the time written to last_seen
 */
export function createRegistry({
  store,
  pool,
  log,
  onEvent = () => {},
  flushMs = LAST_SEEN_FLUSH_MS,
  offlineAfterMs = CONTROL_LIMITS.offlineAfterMs,
  now = () => performance.now(),
  wallClock = () => new Date(),
}) {
  const machines = store ?? createMachineStore(pool);
  /** @type {Map<string, any>} machine id -> entry */
  const live = new Map();
  /** machine id -> how often it was dropped (one number per machine that ever was) */
  const drops = new Map();
  /** machine id -> { id, seenAt, version } not yet written */
  const unwritten = new Map();
  let flushing = Promise.resolve();
  let closed = false;

  const timer = setInterval(() => {
    flush();
  }, flushMs);
  timer.unref?.();

  function flush() {
    if (unwritten.size === 0) return flushing;
    const batch = [...unwritten.values()];
    unwritten.clear();
    flushing = flushing
      .then(() => machines.recordSeen(batch))
      .catch((err) => log.warn('could not record when machines were last seen', { error: err, machines: batch.length }));
    return flushing;
  }

  const online = (entry) => entry.lastHeartbeatAt !== undefined && now() - entry.lastHeartbeatAt < offlineAfterMs;

  return {
    findMachine: (machineId) => machines.findMachine(machineId),

    /** Connected machines (authenticated legs) on this replica. */
    get size() {
      return live.size;
    },

    get(machineId) {
      return live.get(machineId);
    },

    entries() {
      return live.values();
    },

    /**
     * How often the machine was dropped. A sign-in takes it before its first wait (the row's lookup) and gives it to
     * attach, so a drop that lands while the sign-in waits is never lost.
     */
    dropCount(machineId) {
      return drops.get(machineId) ?? 0;
    },

    /**
     * Adds the entry of a welcomed leg: { machineId, name, pool, leg } where leg has end(code), send(text) and
     * probe(ms). The registry adds heartbeat, lastHeartbeatAt, lastSeenAt and openedChannels. `dropCount` is the
     * value of dropCount(machineId) the sign-in took before its first wait: when the machine was dropped since, nothing
     * is attached and the result is undefined (the test and the attach are one synchronous step).
     */
    attach(entry, dropCount) {
      if ((drops.get(entry.machineId) ?? 0) !== dropCount) return undefined;
      entry.openedChannels = new Set();
      entry.heartbeat = undefined;
      entry.lastHeartbeatAt = undefined;
      entry.lastSeenAt = undefined;
      live.set(entry.machineId, entry);
      return entry;
    },

    /** Removes the entry, if it is still this leg's (a replaced leg does not remove its successor). */
    detach(machineId, leg) {
      const entry = live.get(machineId);
      if (entry && entry.leg === leg) live.delete(machineId);
    },

    /** A heartbeat arrived for an attached machine: kept as declared; last_seen is written with the next flush. */
    heartbeat(machineId, hb) {
      const entry = live.get(machineId);
      if (!entry) return;
      entry.heartbeat = hb;
      entry.lastHeartbeatAt = now();
      entry.lastSeenAt = wallClock();
      unwritten.set(machineId, { id: machineId, seenAt: entry.lastSeenAt, version: hb.version });
    },

    /**
     * Closes a machine's leg: `machine_revoked` (it is sent `revoked` first) or `machine_released`. Resolves to whether
     * this replica held a leg for it. The caller writes the new status first and drops after it: a sign-in that is in
     * flight then either reads the new status, or finds at attach that the machine was dropped and ends as the stored
     * status says.
     */
    async dropMachine(machineId, code) {
      if (code !== 'machine_revoked' && code !== 'machine_released') throw new TypeError('dropMachine takes machine_revoked or machine_released');
      drops.set(machineId, (drops.get(machineId) ?? 0) + 1);
      const entry = live.get(machineId);
      if (!entry) return false;
      live.delete(machineId);
      entry.leg.end(code);
      return true;
    },

    /** Every stored machine with its state on this replica: online, busy, lastSeen (RFC 3339 or null). */
    async list() {
      const rows = await machines.listMachines();
      return rows.map((row) => {
        const entry = live.get(row.id);
        const isOnline = entry !== undefined && online(entry);
        const stored = row.lastSeen ? new Date(row.lastSeen) : undefined;
        const latest = entry?.lastSeenAt && (!stored || entry.lastSeenAt > stored) ? entry.lastSeenAt : stored;
        return {
          machineId: row.id,
          name: row.name,
          pool: row.pool,
          status: row.status,
          version: entry?.heartbeat?.version ?? row.version ?? null,
          online: isOnline,
          busy: isOnline && (entry.heartbeat?.busy === true || entry.channel !== undefined),
          lastSeen: latest ? latest.toISOString() : null,
        };
      });
    },

    /** An event of the machine leg: logged by its type and machine id, and handed to onEvent. */
    record(event) {
      log.warn(event.type, { machineId: event.machineId });
      try {
        onEvent(event);
      } catch (err) {
        log.error('an event handler failed', { error: err });
      }
    },

    /** Writes the heartbeats not yet written. */
    flush,

    /** Stops the flush timer and writes what is left. */
    close() {
      if (closed) return flushing;
      closed = true;
      clearInterval(timer);
      return flush();
    },
  };
}
