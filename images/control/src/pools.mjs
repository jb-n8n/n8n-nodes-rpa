// The line of workers waiting for a machine, and which machine is free.
//
// One line, first come first served: each pass goes through the waiters in order and gives the first one a free machine
// of its target (a machine by its id, or any machine of a pool, compared without ASCII case), so the waiters of each pool
// are served in the order they came. A machine is free when its leg is online (a heartbeat within the offline time),
// its last heartbeat says it is not busy and holds no channel, the service has not reserved it for a channel (from the
// `open` until that channel closes: a heartbeat that still says free does not release it), and it is not skipped (an
// open it did not answer, or a channel that ended, runner_busy or not: until its next heartbeat, since the last one
// predates the channel). Pending, revoked and released machines are never in the registry, so never offered. A waiter
// whose connection closed is removed before any open is sent for it.
import { foldName } from './names.mjs';

/**
 * @param {{ registry: ReturnType<import('./registry.mjs').createRegistry>, open: (waiter: any, entry: any) => void }} options
 *   open: called for a waiter and the machine it gets (the machine is already reserved by the caller's open)
 */
export function createPools({ registry, open }) {
  /** Waiters: { machineId? , pool? (folded), gone(): boolean } */
  const line = [];
  let pumping = false;
  let again = false;

  const free = (entry) => registry.isOnline(entry)
    && entry.heartbeat.busy === false
    && entry.heartbeat.channel === undefined
    && entry.channel === undefined
    && !entry.skip;

  const fits = (waiter, entry) => (waiter.machineId !== undefined ? entry.machineId === waiter.machineId : foldName(entry.pool) === waiter.pool);

  function candidate(waiter) {
    for (const entry of registry.entries()) if (fits(waiter, entry) && free(entry)) return entry;
    return undefined;
  }

  const remove = (waiter) => {
    const at = line.indexOf(waiter);
    if (at >= 0) line.splice(at, 1);
  };

  /** Gives free machines to the waiters, in order. Safe to call from inside open (it runs again after). */
  function pump() {
    if (pumping) {
      again = true;
      return;
    }
    pumping = true;
    try {
      do {
        again = false;
        for (const waiter of [...line]) {
          if (waiter.gone()) {
            remove(waiter);
            continue;
          }
          const entry = candidate(waiter);
          if (!entry) continue;
          remove(waiter);
          open(waiter, entry);
        }
      } while (again);
    } finally {
      pumping = false;
    }
  }

  const unsubscribe = registry.subscribe(() => pump());

  return {
    /** A target as the line keeps it: { machineId } for a machine, { pool: folded name } for a pool. */
    target: (t) => (t.machineId !== undefined ? { machineId: t.machineId } : { pool: foldName(t.pool) }),
    /** Whether a machine of the target is free now (for waitMs=0). */
    hasFree: (target) => candidate(target) !== undefined,
    /** At the back of the line. */
    enqueue(waiter) {
      line.push(waiter);
      pump();
    },
    /** At the head of the line again (an open its machine did not answer). */
    requeueFirst(waiter) {
      line.unshift(waiter);
      pump();
    },
    remove,
    pump,
    /** The waiters for one machine id (to end them when it is revoked). */
    waitingFor: (machineId) => line.filter((w) => w.machineId === machineId),
    get waiting() {
      return line.length;
    },
    close() {
      unsubscribe();
      line.length = 0;
    },
  };
}
