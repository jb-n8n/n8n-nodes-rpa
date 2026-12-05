// Lease-row leadership: which of RPA Control's replicas serves. One replica leads at a time. The others answer
// /healthz and /metrics and refuse everything else with 503 not_leader (http.mjs), so clients that back off reach the
// leader.
//
// The lease is the one row of the `leader` table (migration 0001): epoch, holder, renewed_at. Never a session lock, so
// it works through a connection pooler in transaction mode and survives a host that vanished without closing its
// connection. Every statement here is one statement or one transaction; only SET LOCAL-like settings (set_config with
// is_local) are used.
//
//   renew     every LEASE.renewMs (3 s) the leader sets renewed_at = now() where epoch and holder are still its own.
//             No row: another replica took over, and this one stops leading at once. A renewal that fails, or gets no
//             answer within renewMs / 3 (1 s), is tried again renewMs / 3 later, so one lost renewal leaves time for
//             another before the fence.
//   takeover  a replica that does not lead reads the row (without a lock) and, once holder is null (given up) or
//             renewed_at is LEASE.takeoverMs (10 s) old on the database's clock, locks the row FOR UPDATE, checks the
//             same again, raises epoch by one, names itself the holder and writes one control.failover audit event, in
//             one transaction. It then asks again when the lease could next run out, at most every renewMs.
//   fence     a leader that has not renewed within LEASE.fenceMs (7 s) of sending its last successful renewal, on its
//             own monotonic clock, stops leading: it closes every socket (the server listens for the change) and
//             refuses every request. It leaves the row as it is: the replica that takes over waits out the lease and
//             records the loss as expired, with an alert, which is what an unplanned loss is.
//   release   a planned stop (SIGTERM) sets holder to null at once: the other replica takes over at its next try (within
//             renewMs) instead of after takeoverMs.
//
// Every write a leader makes goes through `fenced` (the service is handed it instead of the pool): each transaction
// first locks the leader row FOR KEY SHARE where epoch and holder are this replica's, and fails with NotLeaderError
// (code not_leader) when there is no such row. The lock is held until the transaction ends, and a takeover's FOR
// UPDATE waits for it, so a takeover cannot commit between that check and the write: the write commits under the epoch
// it checked, before the takeover, or it fails. A comparison without the lock races with a takeover (the test shows
// it). FOR KEY SHARE and not FOR SHARE: the takeover's FOR UPDATE conflicts with both, but a renewal (an UPDATE of
// renewed_at only, which takes FOR NO KEY UPDATE) waits for a FOR SHARE and not for a FOR KEY SHARE, so a long write
// (a large audit backlog marked at once) cannot hold back the renewal and make the leader fence itself. A write
// transaction also sets idle_in_transaction_session_timeout to LEASE.holdMs (2 s): a leader paused inside a write
// (a GC pause, a frozen VM, a network partition) has that transaction ended by the database, so it holds back a takeover
// by at most that much, and when it wakes its write fails. A replica also checks its own clock before it asks the
// database, so a fenced replica refuses a write without a round trip.
//
// Clocks. A takeover is judged by the database's clock (renewed_at against now() in the same database), a fence by the
// replica's monotonic clock (performance.now(): not moved by NTP or an operator). The renewal's time on the database
// (the start of its transaction) is never before the replica measured "sent" on its own clock, so the earliest
// takeover (database: renewed_at + 10 s) comes at least 3 s after the fence (replica: sent + 7 s) as long as:
//   - the database's clock does not jump forward by 3 s or more during a lease (a failover of Postgres to a server
//     whose clock is 3 s or more ahead; keep the database servers on NTP), and the two clocks' rates differ by less
//     than 3 s in 10 s (any real clock does far better);
//   - the replica's fence timer fires within that margin. A replica paused for longer (a stop of the world, a frozen VM)
//     closes its sockets when it wakes, in the first turn of its event loop, and until then serves nothing: every new
//     request checks the clock (isLeader), and every write is refused by the database because the epoch moved.
// So two replicas never accept machine or worker connections at once, and a write of a replica that lost the lease
// never commits after the takeover, whatever the clocks do.
//
// What a machine or a worker sees during a takeover: the old leader closes its machine legs, waiting workers and data
// channels with close code 1012 and reason not_leader (or the connection just breaks, if the leader died); until the
// other replica leads, both answer 503 not_leader with Retry-After: 1; clients back off and retry (the protocol's
// reconnecting rules) and reach the new leader. It takes over 10 s after the old leader's last renewal (a follower asks
// again when the lease can next run out), so within 10 s of the old leader's loss; at its next try (3 s at most) after a
// planned stop. A run whose data channel closed has an unknown outcome and is
// not run again by the worker by itself.
import { hostname } from 'node:os';
import { AUDIT_INSTANCE, recordEvent } from './audit.mjs';
import { PRODUCT } from './role.mjs';

/** The lease's times, in milliseconds. Constants of the design, not settings. */
export const LEASE = Object.freeze({
  /** The leader renews this often; a replica that does not lead asks at most this often whether it can take over. */
  renewMs: 3_000,
  /** A leader that has not renewed within this of sending its last successful renewal stops leading (its own clock). */
  fenceMs: 7_000,
  /** A lease not renewed for this long can be taken over (the database's clock). 3 s after the fence. */
  takeoverMs: 10_000,
  /** How long a write transaction of the leader may sit idle before the database ends it (a paused leader). */
  holdMs: 2_000,
});

/** A write of a replica that does not lead (any more). */
export class NotLeaderError extends Error {
  constructor() {
    super(`this replica of ${PRODUCT} does not lead`);
    this.name = 'NotLeaderError';
    this.code = 'not_leader';
  }
}

/** This process's name in the leader row and the control.failover events: host name and the audit instance. */
export function replicaName(instance = AUDIT_INSTANCE) {
  return `${hostname().slice(0, 200) || 'host'}/${instance}`;
}

const SQL = Object.freeze({
  // When the lease can be taken: now (0) when it was given up, else when renewed_at is takeoverMs old. No lock.
  peek: `SELECT epoch, holder,
                CASE WHEN holder IS NULL THEN 0
                     ELSE GREATEST(0, ceil(extract(epoch FROM renewed_at - now()) * 1000) + $1::int)::int END AS wait_ms
           FROM leader WHERE id`,
  take: `SELECT epoch, holder FROM leader
          WHERE id AND (holder IS NULL OR renewed_at <= now() - make_interval(secs => $1::double precision))
          FOR UPDATE`,
  // admin_address: where the other replica passes admin requests on to (admin-forward.mjs); NULL when it cannot.
  raise: 'UPDATE leader SET epoch = epoch + 1, holder = $1, renewed_at = now(), admin_address = $2 WHERE id RETURNING epoch',
  renew: 'UPDATE leader SET renewed_at = now(), admin_address = $3 WHERE id AND epoch = $1 AND holder = $2',
  release: 'UPDATE leader SET holder = NULL, admin_address = NULL WHERE id AND epoch = $1 AND holder = $2',
  check: `SELECT set_config('idle_in_transaction_session_timeout', $3, true) AS hold
            FROM leader WHERE id AND epoch = $1 AND holder = $2 FOR KEY SHARE`,
});

const TX_START = /^\s*(?:BEGIN|START\s+TRANSACTION)\b/i;
const TX_END = /^\s*(?:COMMIT|ROLLBACK|END|ABORT)\b/i;
const textOf = (q) => (typeof q === 'string' ? q : q?.text ?? '');

/**
 * The leadership of one replica.
 * @param {{ pool: { query: Function, connect: Function }, leasePool?: { query: Function, connect: Function },
 *   log: ReturnType<import('./log.mjs').createLogger>, holder?: string, now?: () => number,
 *   times?: typeof LEASE, instance?: string, adminAddress?: () => string | null }} options
 *   pool: the service's pool, which `fenced` wraps for its writes; leasePool: the connection the lease is kept on (the
 *   service gives it one of its own, so a pool busy with the service's queries cannot delay a renewal); holder: this
 *   replica's name; now: the monotonic clock in ms (tests move it); times: LEASE (tests pass shorter ones of the same
 *   proportions); instance: the audit instance the control.failover event is written as; adminAddress: this replica's
 *   admin listener as the other replica reaches it ("10.1.2.3:8081", or null), written with the lease
 */
export function createLeader({ pool, leasePool = pool, log, holder = replicaName(), now = () => performance.now(), times = LEASE, instance = AUDIT_INSTANCE, adminAddress = () => null }) {
  let leading = false;
  /** The epoch this replica leads (or last led) under; null before it ever led. */
  let epoch = null;
  /** On the monotonic clock: leading counts until then (the last successful renewal's send + fenceMs). */
  let validUntil = -Infinity;
  /** The database could not be reached on the last try (logged once per run of failures). */
  let failing = false;
  let running = false;
  let stopped = false;
  let ticking;
  let tickTimer;
  let fenceTimer;
  const listeners = new Set();
  /** A renewal's time limit, and the wait before the next try after one failed: two tries fit before the fence. */
  const retryMs = times.renewMs / 3;

  const isLeader = () => leading && now() < validUntil;

  function notify(change) {
    for (const fn of listeners) {
      try {
        fn(change);
      } catch (err) {
        log.error('a leadership listener failed', { error: err });
      }
    }
  }

  function armFence() {
    clearTimeout(fenceTimer);
    if (!running || !leading) return;
    fenceTimer = setTimeout(check, Math.max(0, validUntil - now()) + 1);
    fenceTimer.unref?.();
  }

  function gain(newEpoch, sentAt, change) {
    leading = true;
    epoch = newEpoch;
    validUntil = sentAt + times.fenceMs;
    armFence();
    log.info('leading', { epoch, previousEpoch: change.from.epoch, reason: change.reason });
    notify({ leading: true, epoch, reason: change.reason });
  }

  /** Stops leading: fenced (no renewal in time), taken (another replica raised the epoch) or released (a stop). */
  function lose(reason) {
    if (!leading) return;
    leading = false;
    validUntil = -Infinity;
    clearTimeout(fenceTimer);
    if (reason === 'fenced') log.error('stopped leading', { epoch, reason, detail: `no renewal of the lease within ${times.fenceMs / 1000} s: every connection is closed` });
    else if (reason === 'taken') log.warn('stopped leading', { epoch, reason, detail: 'another replica took the lease over' });
    else log.info('stopped leading', { epoch, reason });
    notify({ leading: false, epoch, reason });
  }

  const giveUp = (e) => leasePool.query({ text: SQL.release, values: [e, holder], query_timeout: times.renewMs });

  /**
   * Fences when the monotonic clock has passed the lease (the timer calls it; tests call it after moving the clock).
   * A timer can fire a moment before its time on that clock: Node counts a timer in whole milliseconds of the event
   * loop's own time. Then this waits out the rest with a new timer. Without that the fence would be left to the next
   * renewal round, which can sit in a connection attempt to an unreachable database for seconds, past the takeover.
   */
  function check() {
    if (!leading) return;
    if (now() >= validUntil) lose('fenced');
    else armFence();
  }

  function unreachable(err) {
    // The line that says why a replica does not lead while it cannot reach its database (it answers not_leader then).
    const detail = leading
      ? `the database cannot be reached: this replica stops leading unless it renews the lease within ${times.fenceMs / 1000} s of the last renewal`
      : 'the database cannot be reached: this replica cannot lead until it can reach it';
    if (!failing) log.warn('could not reach the leader row', { error: err, leading, detail });
    failing = true;
  }

  /** Renews the lease. Resolves to whether the database answered (false: try again soon). */
  async function renew() {
    const sentAt = now();
    const e = epoch;
    let r;
    try {
      r = await leasePool.query({ text: SQL.renew, values: [e, holder, adminAddress()], query_timeout: retryMs });
    } catch (err) {
      unreachable(err);
      return false;
    }
    failing = false;
    if (!leading || epoch !== e) return true;
    if (r.rowCount === 0) {
      lose('taken');
      return true;
    }
    // A renewal that took long counts from when it was sent; one that came back after the fence is not a lease again.
    if (sentAt + times.fenceMs > validUntil) validUntil = sentAt + times.fenceMs;
    armFence();
    return true;
  }

  /** Takes the lease when it is free or ran out. Returns how long to wait before asking again (ms). */
  async function tryTakeover() {
    let peek;
    try {
      peek = (await leasePool.query({ text: SQL.peek, values: [times.takeoverMs], query_timeout: times.renewMs })).rows[0];
    } catch (err) {
      unreachable(err);
      return times.renewMs;
    }
    failing = false;
    const waitMs = Number(peek?.wait_ms ?? times.renewMs);
    if (peek === undefined || waitMs > 0) return Math.min(times.renewMs, Math.max(waitMs, 1));
    const sentAt = now();
    let client;
    let broken = false;
    let taken;
    try {
      client = await leasePool.connect();
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = ${Math.trunc(times.renewMs)}`);
      const row = (await client.query({ text: SQL.take, values: [times.takeoverMs / 1000], query_timeout: 2 * times.renewMs })).rows[0];
      if (row === undefined || stopped) {
        await client.query('ROLLBACK');
        return times.renewMs;
      }
      const from = { epoch: Number(row.epoch), holder: row.holder ?? null };
      const raised = Number((await client.query(SQL.raise, [holder, adminAddress()])).rows[0].epoch);
      const reason = from.holder === null ? 'released' : 'expired';
      await recordEvent(client, 'control.failover', {
        actor: `replica:${holder}`,
        reason,
        ...(reason === 'expired' ? { alert: true } : {}),
        from,
        to: { epoch: raised, holder },
      }, { instance });
      await client.query('COMMIT');
      taken = { epoch: raised, from, reason };
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => (broken = true));
      // Another replica's write held the row past lock_timeout: asked again at the next try.
      if (err?.code !== '55P03') unreachable(err);
      return times.renewMs;
    } finally {
      client?.release(broken ? true : undefined);
    }
    failing = false;
    if (stopped) {
      // Stopped while the takeover ran: give the lease straight back.
      await giveUp(taken.epoch).catch(() => {});
      return times.renewMs;
    }
    gain(taken.epoch, sentAt, taken);
    return times.renewMs;
  }

  async function round() {
    check();
    if (leading) return (await renew()) ? times.renewMs : retryMs;
    return tryTakeover();
  }

  /**
   * One round: a renewal when leading, else a try to take over. Resolves to the wait before the next round (ms). A
   * call while a round runs gets that round.
   */
  function tick() {
    if (stopped) return Promise.resolve(times.renewMs);
    ticking ??= round().finally(() => {
      ticking = undefined;
    });
    return ticking;
  }

  function schedule(ms) {
    if (!running) return;
    tickTimer = setTimeout(() => {
      tick().then(schedule, () => schedule(times.renewMs));
    }, ms);
    tickTimer.unref?.();
  }

  /** The service's writes: every transaction checks this replica's epoch with the leader row locked FOR KEY SHARE. */
  async function fence(client) {
    if (!isLeader()) throw new NotLeaderError();
    const e = epoch;
    const r = await client.query(SQL.check, [e, holder, String(Math.trunc(times.holdMs))]);
    if (r.rows.length === 0) {
      if (epoch === e) lose('taken');
      throw new NotLeaderError();
    }
  }

  /** Runs one statement in a transaction of its own, after the check. */
  async function fencedStatement(client, query, values) {
    await client.query('BEGIN');
    try {
      await fence(client);
      const result = await client.query(query, values);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  }

  const fenced = Object.freeze({
    /** One statement, checked in a transaction of its own. */
    async query(query, values) {
      if (!isLeader()) throw new NotLeaderError();
      const client = await pool.connect();
      let broken = false;
      try {
        return await fencedStatement(client, query, values);
      } catch (err) {
        if (err?.code !== 'not_leader') broken = true;
        throw err;
      } finally {
        client.release(broken ? true : undefined);
      }
    },
    /**
     * A client whose BEGIN is followed by the check (a refused check leaves the transaction for the caller to roll
     * back), and whose statements outside a transaction each run checked in one of their own.
     */
    async connect() {
      const client = await pool.connect();
      let inTransaction = false;
      return {
        async query(query, values) {
          const text = textOf(query);
          if (TX_START.test(text)) {
            const result = await client.query(query, values);
            inTransaction = true;
            await fence(client);
            return result;
          }
          if (TX_END.test(text)) {
            inTransaction = false;
            return client.query(query, values);
          }
          if (inTransaction) return client.query(query, values);
          return fencedStatement(client, query, values);
        },
        release: (destroy) => client.release(destroy),
      };
    },
  });

  return {
    holder,
    /** Whether this replica leads now: it holds the lease and its own clock has not passed the fence. */
    isLeader,
    /** The epoch this replica leads (or last led) under; null before it ever led. */
    get epoch() {
      return epoch;
    },
    fenced,
    /** fn({ leading, epoch, reason }) on every change; the result removes it. */
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    tick,
    check,
    /** Takes part: one round now (awaited, so the start knows whether it leads), then on its own. */
    async start() {
      if (running || stopped) return;
      running = true;
      const wait = await tick();
      schedule(wait);
      armFence();
    },
    /** A planned stop: stops leading, gives the lease up at once (bounded) and takes part no more. */
    async release() {
      const was = leading;
      const e = epoch;
      stopTimers();
      lose('released');
      if (was) {
        try {
          await giveUp(e);
        } catch (err) {
          log.warn('could not give the lease up; the other replica takes over when it runs out', { error: err });
        }
      }
    },
    /** Takes part no more, without a word to the database (what a killed process does). */
    close() {
      stopTimers();
    },
  };

  function stopTimers() {
    stopped = true;
    running = false;
    clearTimeout(tickTimer);
    clearTimeout(fenceTimer);
  }
}

/**
 * A replica on its own, for a control that runs against a database no other replica uses (the tests of single
 * parts): it always leads and its writes are not checked. The service itself (server.mjs start) always uses
 * createLeader.
 * @param {{ query: Function, connect: Function }} pool
 */
export function soleReplica(pool) {
  return {
    holder: null,
    isLeader: () => true,
    epoch: null,
    fenced: pool,
    subscribe: () => () => {},
    tick: async () => 0,
    check: () => {},
    start: async () => {},
    release: async () => {},
    close: () => {},
  };
}
