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
// - get(machineId), entries(), poolEntries(poolKey), isOnline(entry), subscribe(fn): the live entries, those of one pool,
//   and their changes (the worker leg picks machines from them). An entry's `poolKey` is its pool name folded once, at
//   attach; its `channel` is the channel the service reserved it for, from its `open` until the channel closes;
//   `channelEndedAt` is when its last reservation ended (the monotonic clock; undefined until one has); `skip` keeps it
//   from being offered until its next heartbeat;
// - dropMachine(machineId, code): closes a machine's leg; `machine_revoked` first sends `revoked` (on revoke), and
//   `machine_released` closes with its close code (on release). Resolves to whether there was a leg;
// - list(): every stored machine with its state: online (a leg whose last heartbeat is within offlineAfterMs), busy (as
//   its heartbeat says, or holding a channel the service opened), lastSeen (the latest of the stored and the live time), policyHash (from its last heartbeat);
// - record(event): an event of the machine leg (machine.duplicate) is logged and handed to onEvent.
import { CONTROL_LIMITS } from '../protocol/limits.mjs';
import { foldName, foldSql, prefixPattern } from './names.mjs';

/** A stored machine id: the machines table keys rows by uuid. Anything else is no machine (and is never queried). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** How often heartbeats are written to machines.last_seen, in one statement for every machine that sent one. */
export const LAST_SEEN_FLUSH_MS = 10_000;

/**
 * The machines table as the registry reads and writes it. Every statement is one round trip through the pool.
 * @param {{ query: Function }} pool reads
 * @param {{ query: Function }} [writePool] writes (last_seen): the leader's checked writes (leader.mjs fenced)
 */
export function createMachineStore(pool, writePool = pool) {
  return {
    /**
     * The row of a machine id, or undefined (also for an id that is not a stored id's form). A machine whose key was
     * revoked (listed in revoked_keys, or the key of a revoked row) reads as revoked, whatever its own row says: a key
     * that an earlier build let two names hold stays refused under both once one of them is revoked.
     */
    async findMachine(machineId) {
      if (typeof machineId !== 'string' || !UUID.test(machineId)) return undefined;
      const r = await pool.query(
        `SELECT m.id::text AS id, m.name, m.pool, m.public_key,
                CASE WHEN m.status IN ('pending', 'active')
                      AND (EXISTS (SELECT 1 FROM revoked_keys k WHERE k.public_key = m.public_key)
                           OR EXISTS (SELECT 1 FROM machines o WHERE o.public_key = m.public_key AND o.status = 'revoked'))
                     THEN 'revoked' ELSE m.status END AS status
           FROM machines m WHERE m.id = $1`,
        [machineId],
      );
      const row = r.rows[0];
      return row && { id: row.id, name: row.name, pool: row.pool, publicKey: row.public_key, status: row.status };
    },
    /** Writes last_seen (and the version a heartbeat named) for each { id, seenAt: Date, version }. */
    async recordSeen(seen) {
      if (seen.length === 0) return;
      await writePool.query(
        `UPDATE machines AS m SET last_seen = v.seen, version = COALESCE(v.version, m.version)
           FROM unnest($1::uuid[], $2::timestamptz[], $3::text[]) AS v (id, seen, version)
          WHERE m.id = v.id AND (m.last_seen IS NULL OR m.last_seen < v.seen)`,
        [seen.map((s) => s.id), seen.map((s) => s.seenAt.toISOString()), seen.map((s) => s.version ?? null)],
      );
    },
    /** The row of a machine name, compared without ASCII case, or undefined: { id, name, pool, status }. */
    async findMachineByName(name) {
      const r = await pool.query(`SELECT id::text AS id, name, pool, status FROM machines WHERE ${foldSql('name')} = $1`, [foldName(name)]);
      return r.rows[0] && { id: r.rows[0].id, name: r.rows[0].name, pool: r.rows[0].pool, status: r.rows[0].status };
    },
    /** Whether any machine is enrolled in the pool (compared without ASCII case). */
    async poolExists(poolName) {
      const r = await pool.query(`SELECT 1 FROM machines WHERE ${foldSql('pool')} = $1 LIMIT 1`, [foldName(poolName)]);
      return r.rows.length > 0;
    },
    /** Every stored machine, by name without ASCII case. */
    async listMachines() {
      const r = await pool.query(`SELECT id::text AS id, name, pool, status, version, last_seen FROM machines ORDER BY ${foldSql('name')}, name`);
      return r.rows.map((row) => ({ id: row.id, name: row.name, pool: row.pool, status: row.status, version: row.version, lastSeen: row.last_seen }));
    },
    /**
     * One page of the stored machines, by name without ASCII case, and how many match: names starting with `prefix`,
     * with `status`, among `ids` or not among `notIds` (each optional). { total, rows }.
     */
    async pageMachines({ prefix = '', status, ids, notIds, limit, offset }) {
      const where = [];
      const values = [];
      const add = (sql, value) => {
        values.push(value);
        where.push(sql.replace('?', `$${values.length}`));
      };
      if (prefix !== '') add(`${foldSql('name')} LIKE ? ESCAPE '\\'`, prefixPattern(prefix));
      if (status !== undefined) add('status = ?', status);
      if (ids !== undefined) add('id = ANY(?::uuid[])', ids);
      if (notIds !== undefined) add('NOT (id = ANY(?::uuid[]))', notIds);
      const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const count = await pool.query(`SELECT count(*)::int AS n FROM machines ${filter}`, values);
      const r = await pool.query(
        `SELECT id::text AS id, name, pool, status, version, last_seen FROM machines ${filter}
          ORDER BY ${foldSql('name')}, name LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, limit, offset],
      );
      return { total: count.rows[0].n, rows: r.rows.map((row) => ({ id: row.id, name: row.name, pool: row.pool, status: row.status, version: row.version, lastSeen: row.last_seen })) };
    },
  };
}

/**
 * @param {{ store?: ReturnType<typeof createMachineStore>, pool?: { query: Function }, writePool?: { query: Function },
 *   log: ReturnType<import('./log.mjs').createLogger>,
 *   onEvent?: (event: { type: string, machineId: string }) => void, flushMs?: number, offlineAfterMs?: number,
 *   now?: () => number, wallClock?: () => Date }} options store: the machines table (default: createMachineStore(pool,
 *   writePool), writePool: where its writes go, the leader's checked writes);
 *   now: the monotonic clock in ms; wallClock: the time written to last_seen
 */
export function createRegistry({
  store,
  pool,
  writePool,
  log,
  onEvent = () => {},
  flushMs = LAST_SEEN_FLUSH_MS,
  offlineAfterMs = CONTROL_LIMITS.offlineAfterMs,
  now = () => performance.now(),
  wallClock = () => new Date(),
}) {
  const machines = store ?? createMachineStore(pool, writePool);
  /** @type {Map<string, any>} machine id -> entry */
  const live = new Map();
  /** folded pool name -> the live entries of that pool, in the order they attached */
  const byPool = new Map();
  const index = (entry) => {
    let set = byPool.get(entry.poolKey);
    if (!set) byPool.set(entry.poolKey, (set = new Set()));
    set.add(entry);
  };
  const unindex = (entry) => {
    const set = byPool.get(entry.poolKey);
    if (!set) return;
    set.delete(entry);
    if (set.size === 0) byPool.delete(entry.poolKey);
  };
  /** machine id -> how often it was dropped (one number per machine that ever was) */
  const drops = new Map();
  /** machine id -> { id, seenAt, version } not yet written */
  const unwritten = new Map();
  /**
   * Functions told of every change: { type: attach | heartbeat | detach | drop, machineId, name?, pool?, code? }. attach,
   * detach and a drop of a held leg name the machine (name and pool): the audit records them as machine.connect and
   * machine.disconnect.
   */
  const listeners = new Set();
  const notify = (change) => {
    for (const fn of listeners) {
      try {
        fn(change);
      } catch (err) {
        log.error('a registry listener failed', { error: err });
      }
    }
  };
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

  /** A stored row with what this replica knows live: online, busy, the newest last seen, the declared version. */
  function withLive(row) {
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
      // As the machine's last heartbeat declared it (declared, not verified); undefined until it sent one.
      policyHash: entry?.heartbeat?.policyHash,
    };
  }

  return {
    findMachine: (machineId) => machines.findMachine(machineId),
    findMachineByName: (name) => machines.findMachineByName(name),
    poolExists: (pool) => machines.poolExists(pool),

    /** Connected machines (authenticated legs) on this replica. */
    get size() {
      return live.size;
    },

    get(machineId) {
      return live.get(machineId);
    },

    /** Whether the entry's last heartbeat is within offlineAfterMs (a welcomed leg without a heartbeat is not). */
    isOnline: online,

    /** fn is called on every heartbeat, detach and drop; the result removes it. */
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    entries() {
      return live.values();
    },

    /** The live entries of one pool (its name folded), in the order they attached. */
    poolEntries(poolKey) {
      return byPool.get(poolKey)?.values() ?? [];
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
     * probe(ms). The registry adds poolKey, heartbeat, lastHeartbeatAt, lastSeenAt and openedChannels. `dropCount` is the
     * value of dropCount(machineId) the sign-in took before its first wait: when the machine was dropped since, nothing
     * is attached and the result is undefined (the test and the attach are one synchronous step).
     */
    attach(entry, dropCount) {
      if ((drops.get(entry.machineId) ?? 0) !== dropCount) return undefined;
      entry.poolKey = foldName(entry.pool);
      entry.openedChannels = new Set();
      entry.heartbeat = undefined;
      entry.lastHeartbeatAt = undefined;
      entry.lastSeenAt = undefined;
      entry.channel = undefined;
      entry.channelEndedAt = undefined;
      entry.skip = false;
      // A new leg of the machine replaces the one it had.
      const replaced = live.get(entry.machineId);
      if (replaced) unindex(replaced);
      live.set(entry.machineId, entry);
      index(entry);
      notify({ type: 'attach', machineId: entry.machineId, name: entry.name, pool: entry.pool });
      return entry;
    },

    /** Removes the entry, if it is still this leg's (a replaced leg does not remove its successor). */
    detach(machineId, leg) {
      const entry = live.get(machineId);
      if (entry && entry.leg === leg) {
        live.delete(machineId);
        unindex(entry);
        notify({ type: 'detach', machineId, name: entry.name, pool: entry.pool });
      }
    },

    /** A heartbeat arrived for an attached machine: kept as declared; last_seen is written with the next flush. */
    heartbeat(machineId, hb) {
      const entry = live.get(machineId);
      if (!entry) return;
      entry.heartbeat = hb;
      entry.lastHeartbeatAt = now();
      entry.lastSeenAt = wallClock();
      // A machine skipped (an open it did not answer, a channel that ended) is offered again after its next heartbeat.
      entry.skip = false;
      unwritten.set(machineId, { id: machineId, seenAt: entry.lastSeenAt, version: hb.version });
      notify({ type: 'heartbeat', machineId });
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
      if (entry) {
        live.delete(machineId);
        unindex(entry);
        entry.leg.end(code);
      }
      notify(entry ? { type: 'drop', machineId, code, name: entry.name, pool: entry.pool, held: true } : { type: 'drop', machineId, code });
      return entry !== undefined;
    },

    /** Every stored machine with its state on this replica: online, busy, lastSeen (RFC 3339 or null). */
    async list() {
      const rows = await machines.listMachines();
      return rows.map(withLive);
    },

    /**
     * One page of the stored machines with their state, as list() gives it, and how many match: { total, machines }.
     * state: pending, released, revoked (the stored status), online or offline (an active machine with or without a
     * live leg here); prefix: names that start with it, without regard to ASCII case.
     * @param {{ prefix?: string, state?: 'pending' | 'released' | 'revoked' | 'online' | 'offline', limit: number, offset: number }} query
     */
    async page({ prefix = '', state, limit, offset }) {
      const onlineIds = () => [...live.values()].filter(online).map((e) => e.machineId);
      const filter = state === 'online' ? { status: 'active', ids: onlineIds() }
        : state === 'offline' ? { status: 'active', notIds: onlineIds() }
          : state === undefined ? {} : { status: state };
      const { total, rows } = await machines.pageMachines({ prefix, ...filter, limit, offset });
      return { total, machines: rows.map(withLive) };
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
