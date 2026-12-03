// The records of resumable data channels: RPA Control's own record of each channel it opened as resumable (the
// `channels` table, migration 0007), by which it routes a resume (worker-leg.mjs) and checks a machine's heartbeat
// (machine-leg.mjs). A heartbeat's `channel` is a claim that is compared with the record, never trusted in its place.
//
// A row is the channel id, the machine it was opened on, the client key that opened it, when it opened and how long it
// is kept (lease_until). It never holds the channel secret: the service makes the secret, hands it to the machine in
// `open` and to the worker in `ready`, and keeps it nowhere.
//
// How long a record lives. The service does not read the channel's frames, so it does not know the run's lease. The
// rule is: lease_until is RECORD_TIMES.leaseMs (600 s, the longest resume window of the protocol: the runner's longest
// lease) after the last time this replica saw the channel joined. It is written at the open, moved forward every
// RECORD_TIMES.renewMs (20 s) while a worker and the machine are joined on it, and never moved while the channel is
// down. So a record outlives a drop, or the loss of the replica that relayed the channel, by at most 600 s (at least
// 580 s), as the protocol caps it. A record ends earlier:
//   - at the channel's end: a close 1000 from either side of its first connection (a close on a connection that
//     resumed it decides nothing: a refused resume closes so, and it changes nothing on the channel);
//   - when its machine's heartbeat no longer names it while the channel is down (the machine stopped holding it), once
//     a heartbeat named it since the record was made here (a heartbeat sent before the machine opened the channel can
//     arrive after a quick drop) or it was read from the database at the machine's sign-in;
//   - when its client key is revoked, or its machine revoked or released;
//   - when its lease passed: every renewMs the leader deletes the rows past it (the sweep).
// Every write goes through the leader's checked writes (leader.mjs fenced): a replica that does not lead writes nothing,
// and its attempts are not logged. A record this replica holds in memory is the row plus what it saw of the channel
// (joined connections, a resume on its way); the replica that leads after a failover reads the rows at each machine's
// sign-in and at each resume.
import { CONTROL_LIMITS } from '../protocol/limits.mjs';
import { RESUME_LIMITS } from '../protocol/resumable.mjs';

/** Times of the records, in milliseconds. Constants, not settings. */
export const RECORD_TIMES = Object.freeze({
  /** A record is kept this long after the channel was last seen joined: the longest resume window. */
  leaseMs: RESUME_LIMITS.maxResumeWindowMs,
  /** How often the leases of joined channels move forward and rows past their lease are deleted. */
  renewMs: CONTROL_LIMITS.pingIntervalMs,
});

const CHANNEL = /^[0-9a-f]{32}$/;

/**
 * The channels table. Reads go to `pool`, writes to `writePool` (the leader's checked writes).
 * @param {{ query: Function }} pool
 * @param {{ query: Function }} [writePool]
 */
export function createChannelStore(pool, writePool = pool) {
  const seconds = (ms) => ms / 1000;
  return {
    /** Writes the record of a channel just opened as resumable. */
    async add({ channel, machineId, keyId }, leaseMs) {
      await writePool.query(
        `INSERT INTO channels (id, machine_id, client_key_id, lease_until)
         VALUES ($1, $2, $3, now() + make_interval(secs => $4::double precision))`,
        [channel, machineId, keyId, seconds(leaseMs)],
      );
    },
    /** The record of a channel whose lease has not passed: { channel, machineId, keyId, leftMs }, or undefined. */
    async find(channel) {
      if (typeof channel !== 'string' || !CHANNEL.test(channel)) return undefined;
      const r = await pool.query(
        `SELECT id, machine_id::text AS machine_id, client_key_id::text AS client_key_id,
                ceil(extract(epoch FROM lease_until - now()) * 1000)::bigint AS left_ms
           FROM channels WHERE id = $1 AND lease_until > now()`,
        [channel],
      );
      const row = r.rows[0];
      return row && { channel: row.id, machineId: row.machine_id, keyId: row.client_key_id, leftMs: Number(row.left_ms) };
    },
    /** The records of a machine whose lease has not passed: [{ channel, machineId, keyId }]. */
    async ofMachine(machineId) {
      const r = await pool.query(
        'SELECT id, client_key_id::text AS client_key_id FROM channels WHERE machine_id = $1 AND lease_until > now()',
        [machineId],
      );
      return r.rows.map((row) => ({ channel: row.id, machineId, keyId: row.client_key_id }));
    },
    /** Moves the lease of these channels forward. */
    async renew(channels, leaseMs) {
      if (channels.length === 0) return;
      await writePool.query('UPDATE channels SET lease_until = now() + make_interval(secs => $2::double precision) WHERE id = ANY($1::text[])', [channels, seconds(leaseMs)]);
    },
    async remove(channel) {
      await writePool.query('DELETE FROM channels WHERE id = $1', [channel]);
    },
    async removeMachine(machineId) {
      await writePool.query('DELETE FROM channels WHERE machine_id = $1', [machineId]);
    },
    async removeKey(keyId) {
      await writePool.query('DELETE FROM channels WHERE client_key_id = $1', [keyId]);
    },
    /** Deletes the rows whose lease passed; resolves to their channel ids. */
    async sweep() {
      const r = await writePool.query('DELETE FROM channels WHERE lease_until <= now() RETURNING id');
      return r.rows.map((row) => row.id);
    },
  };
}

/**
 * The records this replica keeps, over a store (createChannelStore, or a stand-in with the same methods).
 * onEnd(record): a record ended (deleted, swept or dropped with its machine or key); the worker leg ends a resume that
 * waits on it. A record: { channel, machineId, keyId, joins (connections joined now), confirmed, resuming }.
 * @param {{ store: ReturnType<typeof createChannelStore>, log: any, times?: typeof RECORD_TIMES }} options
 */
export function createChannelRecords({ store, log, times = RECORD_TIMES }) {
  /** channel id -> record */
  const byId = new Map();
  /** machine id -> Set of its records */
  const byMachine = new Map();
  const listeners = new Set();
  let ticking;

  /** A failed write: a replica that does not lead writes nothing and says nothing; any other failure is logged. */
  const failed = (what) => (err) => {
    if (err?.code !== 'not_leader') log.warn(`could not ${what}`, { error: err });
  };

  function keep(rec) {
    byId.set(rec.channel, rec);
    let set = byMachine.get(rec.machineId);
    if (!set) byMachine.set(rec.machineId, (set = new Set()));
    set.add(rec);
    return rec;
  }

  /** Forgets a record here (its row is the caller's) and tells the listeners. */
  function forget(rec) {
    if (byId.get(rec.channel) !== rec) return;
    byId.delete(rec.channel);
    const set = byMachine.get(rec.machineId);
    set?.delete(rec);
    if (set?.size === 0) byMachine.delete(rec.machineId);
    for (const fn of listeners) {
      try {
        fn(rec);
      } catch (err) {
        log.error('a channel record listener failed', { error: err });
      }
    }
  }

  /**
   * A record read from the database (written by the replica that led before, or by this one): the one kept here, or a
   * new one. signIn: read at its machine's sign-in, so the machine's next heartbeat says whether it still holds it.
   */
  function adopt({ channel, machineId, keyId }, { signIn = false } = {}) {
    const known = byId.get(channel);
    if (known) {
      if (signIn) known.confirmed = true;
      return known;
    }
    return keep({ channel, machineId, keyId, joins: 0, confirmed: true, resuming: false });
  }

  /** The channel ended: its record is forgotten and its row deleted. */
  function end(rec) {
    if (byId.get(rec.channel) !== rec) return;
    forget(rec);
    store.remove(rec.channel).catch(failed('delete the record of a resumable channel'));
  }

  async function tick() {
    const joined = [...byId.values()].filter((r) => r.joins > 0).map((r) => r.channel);
    await store.renew(joined, times.leaseMs).catch(failed('renew the records of resumable channels'));
    const swept = await store.sweep().catch((err) => {
      failed('delete the records of resumable channels whose time passed')(err);
      return [];
    });
    for (const channel of swept) {
      const rec = byId.get(channel);
      if (rec) forget(rec);
    }
  }

  const timer = setInterval(() => {
    ticking ??= tick().finally(() => {
      ticking = undefined;
    });
  }, times.renewMs);
  timer.unref?.();

  return {
    /** fn(record) when a record ends here; the result removes it. */
    onEnd(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    /** The record of a channel this replica holds, or undefined. */
    get: (channel) => byId.get(channel),

    /** Whether this replica holds a record of the channel for that machine (a heartbeat naming it counts). */
    holds: (machineId, channel) => byId.get(channel)?.machineId === machineId,

    /** The records of a machine this replica holds. */
    forMachine: (machineId) => [...(byMachine.get(machineId) ?? [])],

    /** Writes the record of a channel opened as resumable and keeps it. Rejects when the row was not written. */
    async add({ channel, machineId, keyId }) {
      await store.add({ channel, machineId, keyId }, times.leaseMs);
      return keep({ channel, machineId, keyId, joins: 0, confirmed: false, resuming: false });
    },

    /** The record of a channel as the database has it (lease not passed), kept here; undefined without one. */
    async lookup(channel) {
      const row = await store.find(channel);
      if (!row) return undefined;
      return { record: adopt(row), leftMs: row.leftMs };
    },

    /** A machine signs in: its records from the database are kept here, so its heartbeats naming them count. */
    async loadMachine(machineId) {
      for (const row of await store.ofMachine(machineId)) adopt(row, { signIn: true });
    },

    /**
     * A heartbeat of the machine arrived naming `named` (or no channel): a record it names is confirmed; a confirmed
     * record of that machine that is down (no connection joined, no resume on its way) and not named has ended.
     */
    heartbeat(machineId, named) {
      for (const rec of [...(byMachine.get(machineId) ?? [])]) {
        if (rec.channel === named) rec.confirmed = true;
        else if (rec.confirmed && rec.joins === 0 && !rec.resuming) end(rec);
      }
    },

    /** The channel ended: its record is forgotten and its row deleted. */
    end,

    /** The machine was revoked or released: its records end, here and in the database. */
    async endMachine(machineId) {
      for (const rec of [...(byMachine.get(machineId) ?? [])]) forget(rec);
      await store.removeMachine(machineId).catch(failed('delete the records of a machine\'s resumable channels'));
    },

    /** The client key was revoked: its records end, here and in the database. */
    async endKey(keyId) {
      for (const rec of [...byId.values()]) if (rec.keyId === keyId) forget(rec);
      await store.removeKey(keyId).catch(failed('delete the records of a client key\'s resumable channels'));
    },

    /** This replica stopped leading: it forgets every record (the rows stay for the replica that leads next). */
    clear() {
      for (const rec of [...byId.values()]) forget(rec);
    },

    /** One round of renewal and sweep now (tests). */
    tick: () => (ticking ??= tick().finally(() => {
      ticking = undefined;
    })),

    get size() {
      return byId.size;
    },

    /** Stops the renewal and the sweep (a round in progress is not waited for: its writes are bounded by the pool). */
    close() {
      clearInterval(timer);
    },
  };
}
