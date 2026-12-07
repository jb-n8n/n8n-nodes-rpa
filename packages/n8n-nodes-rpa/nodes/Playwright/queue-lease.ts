// Keep Queue Item Locked (Run Steps): a short lock on the work queue item that the run renews while it is alive. The
// item's lock is set to LEASE_SECONDS from RPA Queue's clock when Run Steps starts on the item, again every
// RENEW_EVERY_MS while it waits and runs, and once more when it ends, so the nodes after it have LEASE_SECONDS to reach
// Complete Queue Item. When the n8n worker that runs it is lost, nothing renews the lock: it runs out within
// LEASE_SECONDS, RPA Queue puts the item in review and its place in the feed is free again. RPA Queue gets no code of
// its own for it: each renewal is an Extend Queue Item Lock (queue-client.ts extendQueueItem).
//
// Only a renewal answered lock_lost ends the run: RPA Queue no longer holds the item for this execution (its lock ran
// out, or a person decided it), so the run is cancelled at once (`signal`). Any other failure (no answer, a server error,
// no leader for a while) changes nothing: the next turn tries again. The lock token goes only to RPA Queue, in the
// body of the request; nothing here logs it.
import { extendQueueItem, QueueError, type QueueClient } from './queue-client.js';

/** How long each renewal sets the item's lock for, in seconds from RPA Queue's clock. Not a setting. */
export const LEASE_SECONDS = 120;
/** How often the lock is renewed while Run Steps waits and runs: a third of the lease, so two turns may fail before it ends. */
export const RENEW_EVERY_MS = 40_000;

export interface QueueLease {
  /** Aborts when RPA Queue answers a renewal lock_lost: the run must stop at once. */
  readonly signal: AbortSignal;
  /** Whether RPA Queue answered a renewal lock_lost. */
  readonly lost: boolean;
  /**
   * Stops the turns, waits for the renewal in flight, then renews once more (unless the lock is lost), so the nodes after
   * Run Steps have LEASE_SECONDS to reach Complete Queue Item. Never throws.
   */
  end(): Promise<void>;
}

/**
 * Starts keeping item `id` locked with its lock token: the first renewal goes at once, then one every RENEW_EVERY_MS,
 * never two at a time. `cancel` (the execution's cancel signal) ends a renewal in flight at once.
 */
export function startQueueLease(c: QueueClient, id: string, lockToken: string, cancel?: AbortSignal): QueueLease {
  const lost = new AbortController();
  let inFlight: Promise<void> | undefined;
  const renew = (): Promise<void> => {
    if (lost.signal.aborted) return Promise.resolve();
    if (inFlight) return inFlight;
    const sent = extendQueueItem(c, id, lockToken, LEASE_SECONDS, cancel).then(
      () => undefined,
      (error: unknown) => {
        // Only lock_lost stops the run; anything else is tried again at the next turn.
        if (error instanceof QueueError && error.code === 'lock_lost') lost.abort();
      },
    );
    inFlight = sent.finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
  void renew();
  const timer = setInterval(() => void renew(), RENEW_EVERY_MS);
  return {
    signal: lost.signal,
    get lost() {
      return lost.signal.aborted;
    },
    async end() {
      clearInterval(timer);
      await inFlight;
      await renew();
    },
  };
}
