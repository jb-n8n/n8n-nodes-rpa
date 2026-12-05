// The line of workers waiting for a machine, and which machine is free.
//
// One line, first come first served: a free machine goes to the waiter that came first among those whose target it
// fits (a machine by its id, or any machine of a pool, compared without ASCII case), so the waiters of each pool are
// served in the order they came. A machine is free when its leg is online (a heartbeat within the offline time), its
// last heartbeat says it is not busy and holds no channel, the service has not reserved it for a channel (from the
// `open` until that channel closes: a heartbeat that still says free does not release it), and it is not skipped (an
// open it did not answer, or a channel that ended, runner_busy or not: until its next heartbeat, since the last one
// predates the channel). Pending, revoked and released machines are never in the registry, so never offered. A waiter
// whose connection closed is removed before any open is sent for it.
//
// Which free machine: for a pool, the one whose last channel ended longest ago (an open that came to nothing counts as
// a channel that ended; a machine that never had one comes first; ties by connection order), so a machine whose runs
// end at once does not draw the runs while others are free. A waiter for one machine by id waits for that machine.
//
// The cost. The line is kept by target, each in order, and the registry keeps each pool's machines with the pool name
// folded once, at attach. The work runs only on the events that can give a waiter a machine:
// - a heartbeat (the machine may have come online, become not busy, stopped naming a channel, or lost its skip): that
//   one machine is looked at, and when it is free it goes to the first waiter of its id or of its pool;
// - a waiter that arrives (enqueue) or is put back at the head (requeueFirst): the machines of its target are looked
//   over once;
// - a reservation that ended without a skip (offer, from the worker leg): that one machine, as for a heartbeat.
// A machine stops being free with no event (it goes offline): nothing needs doing then.
//
// What each pool has now (capacity, for the admin API's and the console's pool list): read from the registry's entries
// and the line in one synchronous pass, with the test above, so a pool never shows more free machines than online ones,
// nor a waiter that has gone. A waiter for one machine counts under that machine's pool (its target carries the pool's
// folded name). A waiter whose machine is opening its data channel has left the line and is not counted.
import { foldName } from './names.mjs';

/**
 * @param {{ registry: ReturnType<import('./registry.mjs').createRegistry>, open: (waiter: any, entry: any) => void }} options
 *   open: called for a waiter and the machine it gets (the machine is already reserved by the caller's open)
 */
export function createPools({ registry, open }) {
  /**
   * Waiters: { machineId?, poolKey? (a machine's folded pool), pool? (folded), since? (when the wait began, the
   * monotonic clock), gone(): boolean }. The line by target: machine id or folded pool -> waiters in order.
   */
  const forMachine = new Map();
  const forPool = new Map();
  /** The waiters in the line. */
  const line = new Set();
  /** A waiter's place in the one line: enqueue counts up from 1, requeueFirst down from 0. */
  let back = 0;
  let front = 1;
  /** Machines looked at since the start (whether free): what a change costs, for the tests. */
  let looks = 0;
  /** The work not done yet, in order: { waiter } to find a machine for, or { entry } to give to a waiter. */
  const work = [];
  let working = false;

  /** Whether the machine is free, given whether it is online (taken once by the caller). */
  const isFree = (entry, online) =>
    registry.get(entry.machineId) === entry
      && online
      && entry.heartbeat.busy === false
      && entry.heartbeat.channel === undefined
      && entry.channel === undefined
      && !entry.skip;
  const free = (entry) => {
    looks++;
    return isFree(entry, registry.isOnline(entry));
  };

  const queues = (waiter) => (waiter.machineId !== undefined ? [forMachine, waiter.machineId] : [forPool, waiter.pool]);

  const remove = (waiter) => {
    if (!line.delete(waiter)) return;
    const [map, key] = queues(waiter);
    const q = map.get(key);
    const at = q.indexOf(waiter);
    q.splice(at, 1);
    if (q.length === 0) map.delete(key);
  };

  /** The first waiter of a target that has not gone; the gone ones before it leave the line. */
  function head(map, key) {
    const q = map.get(key);
    while (q !== undefined && q.length > 0) {
      if (!q[0].gone()) return q[0];
      remove(q[0]);
    }
    return undefined;
  }

  /** The free machine a waiter of the target would get: by id, that machine; for a pool, the one longest unused. */
  function best(target) {
    if (target.machineId !== undefined) {
      const entry = registry.get(target.machineId);
      return entry !== undefined && free(entry) ? entry : undefined;
    }
    let pick;
    for (const entry of registry.poolEntries(target.pool)) {
      if (free(entry) && (pick === undefined || (entry.channelEndedAt ?? -Infinity) < (pick.channelEndedAt ?? -Infinity))) pick = entry;
    }
    return pick;
  }

  /** A machine that may be free goes to the waiter that came first among those of its id and of its pool. */
  function give(entry) {
    if (!free(entry)) return;
    const a = head(forMachine, entry.machineId);
    const b = head(forPool, entry.poolKey);
    const waiter = a === undefined ? b : b === undefined || a.order < b.order ? a : b;
    if (waiter === undefined) return;
    remove(waiter);
    open(waiter, entry);
  }

  /** A waiter that came into the line: the free machines of its target go out until it has one or none is left. */
  function seek(waiter) {
    while (line.has(waiter)) {
      if (waiter.gone()) {
        remove(waiter);
        return;
      }
      const entry = best(waiter);
      if (entry === undefined) return;
      // To the first waiter of that machine's targets: this one, unless one that came before it is still there.
      give(entry);
    }
  }

  /** Does the work in order. Safe to call from inside open: the work it adds is done after. */
  function run(item) {
    work.push(item);
    if (working) return;
    working = true;
    try {
      while (work.length > 0) {
        const next = work.shift();
        if (next.waiter !== undefined) seek(next.waiter);
        else give(next.entry);
      }
    } finally {
      working = false;
    }
  }

  function add(waiter, first) {
    remove(waiter);
    const [map, key] = queues(waiter);
    let q = map.get(key);
    if (q === undefined) map.set(key, (q = []));
    if (first) {
      waiter.order = --front;
      q.unshift(waiter);
    } else {
      waiter.order = ++back;
      q.push(waiter);
    }
    line.add(waiter);
    run({ waiter });
  }

  const unsubscribe = registry.subscribe((change) => {
    if (change.type !== 'heartbeat') return;
    const entry = registry.get(change.machineId);
    if (entry !== undefined) run({ entry });
  });

  return {
    /**
     * A target as the line keeps it: { machineId, poolKey? } for a machine (poolKey: its pool, folded, when given), and
     * { pool: folded name } for a pool.
     */
    target: (t) => (t.machineId !== undefined
      ? { machineId: t.machineId, ...(t.pool !== undefined ? { poolKey: foldName(t.pool) } : {}) }
      : { pool: foldName(t.pool) }),
    /** Whether a machine of the target is free now (for waitMs=0). */
    hasFree: (target) => best(target) !== undefined,
    /** At the back of the line. */
    enqueue: (waiter) => add(waiter, false),
    /** At the head of the line again (an open its machine did not answer). */
    requeueFirst: (waiter) => add(waiter, true),
    remove,
    /** A machine whose reservation ended without a skip: offered to the line now if it is free. */
    offer: (entry) => run({ entry }),
    /** The waiters for one machine id (to end them when it is revoked). */
    waitingFor: (machineId) => [...(forMachine.get(machineId) ?? [])],
    get waiting() {
      return line.size;
    },
    /** Machines looked at since the start. */
    get looks() {
      return looks;
    },
    /**
     * Each pool that has a live machine or a waiter, now, in one synchronous pass: [{ poolKey, name (as a live machine
     * of it enrolled; undefined without one), online, free, runsWaiting, runsWaitingForMachine, longestWaitMs (null
     * when none waits) }]. at: the monotonic clock now. Counts no look.
     */
    capacity(at) {
      const rows = new Map();
      const row = (key) => {
        let r = rows.get(key);
        if (r === undefined) rows.set(key, (r = { poolKey: key, name: undefined, online: 0, free: 0, runsWaiting: 0, runsWaitingForMachine: 0, since: undefined }));
        return r;
      };
      for (const entry of registry.entries()) {
        const r = row(entry.poolKey);
        r.name ??= entry.pool;
        // Online is taken once and the free test uses it: never more free than online.
        const online = registry.isOnline(entry);
        if (online) r.online++;
        if (isFree(entry, online)) r.free++;
      }
      for (const w of line) {
        if (w.gone()) continue;
        const key = w.machineId !== undefined ? w.poolKey ?? registry.get(w.machineId)?.poolKey : w.pool;
        if (key === undefined) continue;
        const r = row(key);
        r.runsWaiting++;
        if (w.machineId !== undefined) r.runsWaitingForMachine++;
        if (typeof w.since === 'number' && (r.since === undefined || w.since < r.since)) r.since = w.since;
      }
      return [...rows.values()].map(({ since, ...r }) => ({ ...r, longestWaitMs: since === undefined ? null : Math.max(0, Math.round(at - since)) }));
    },
    close() {
      unsubscribe();
      forMachine.clear();
      forPool.clear();
      line.clear();
      work.length = 0;
    },
  };
}
