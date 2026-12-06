// A per-address limit on what a caller without an identity can make RPA Control do: the console's sign-in start and
// refused callbacks (console/console.mjs) and refused enrollments (enroll.mjs). Each counts events per address
// (http.mjs addressBucket: an IPv4 address, an IPv6 /64) in a fixed window that starts at the address's first event;
// past `limit` events the address is answered 429 for the rest of the window, before anything is checked or sent on.
// The address is the one the listener decided (http.mjs clientAddress): the connection's own, or behind a proxy of
// TRUSTED_PROXIES the client address that proxy reported, so a caller cannot choose the address it is counted under,
// and one address's events never hold back another's. The counts are this replica's own and are not state: losing them
// on a restart or a failover loses nothing.
import { addressBucket } from './http.mjs';

/** Addresses counted at once at most, unless given; past it the windows that ended are dropped, then the oldest. */
export const MAX_COUNTED_ADDRESSES = 10_000;

/**
 * @param {{ limit: number, windowMs: number, maxAddresses?: number, now?: () => number }} options limit: events an
 *   address may cause in a window; more are refused until the window ends
 * @returns {{ blockedFor(address: string): number, note(address: string): void }} blockedFor: the seconds until the
 *   address may try again (at least 1), or 0 when it is under the limit; note: counts one event of the address
 */
export function createAddressLimit({ limit, windowMs, maxAddresses = MAX_COUNTED_ADDRESSES, now = Date.now }) {
  // bucket -> { count, until }, in the order they were first counted.
  const counts = new Map();
  return {
    blockedFor(address) {
      const f = counts.get(addressBucket(address));
      const t = now();
      if (f === undefined || f.until <= t || f.count < limit) return 0;
      return Math.max(1, Math.ceil((f.until - t) / 1000));
    },
    note(address) {
      const key = addressBucket(address);
      const t = now();
      let f = counts.get(key);
      if (f === undefined || f.until <= t) {
        counts.delete(key);
        if (counts.size >= maxAddresses) {
          for (const [k, v] of counts) if (v.until <= t) counts.delete(k);
          if (counts.size >= maxAddresses) counts.delete(counts.keys().next().value);
        }
        f = { count: 0, until: t + windowMs };
        counts.set(key, f);
      }
      f.count++;
    },
  };
}
