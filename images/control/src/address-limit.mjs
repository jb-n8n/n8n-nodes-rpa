// A count per client address over a window, in this replica's memory, for the console's sign-in (console/console.mjs):
// its refused callbacks and the sign-ins it starts. The address is the one the listener gives a request (http.mjs
// clientAddress: the connection's own, or the client a trusted proxy of RPA_CONTROL_TRUSTED_PROXIES reports), counted
// by http.mjs addressBucket (an IPv4 address, an IPv6 /64). An address that reaches the limit is answered 429 for the
// rest of its window. The counts are not state the service needs: losing them on a restart, or on a takeover by the
// other replica, loses nothing.
import { addressBucket } from './http.mjs';

/**
 * A count per address over a window: note(address) counts one; forgive(address) takes one back (a count already at 0,
 * or a window that has ended, stays as it is); waitFor(address) is the seconds until the address may try again, or 0
 * while it is under the limit. A window starts at the address's first count and ends windowMs later.
 * @param {{ limit: number, windowMs: number, addresses?: number, now?: () => number }} options addresses: counted at
 *   once at most (past it, the oldest count is dropped)
 */
export function createAddressLimit({ limit, windowMs, addresses = 10_000, now = Date.now }) {
  /** bucket -> { count, until }, in the order first counted. */
  const counts = new Map();
  return {
    waitFor(address) {
      const c = counts.get(addressBucket(address));
      const t = now();
      if (c === undefined || c.until <= t || c.count < limit) return 0;
      return Math.max(1, Math.ceil((c.until - t) / 1000));
    },
    note(address) {
      const key = addressBucket(address);
      const t = now();
      let c = counts.get(key);
      if (c === undefined || c.until <= t) {
        counts.delete(key);
        if (counts.size >= addresses) {
          for (const [k, v] of counts) if (v.until <= t) counts.delete(k);
          if (counts.size >= addresses) counts.delete(counts.keys().next().value);
        }
        c = { count: 0, until: t + windowMs };
        counts.set(key, c);
      }
      c.count++;
    },
    forgive(address) {
      const c = counts.get(addressBucket(address));
      if (c !== undefined && c.until > now() && c.count > 0) c.count--;
    },
    /** Addresses counted now (for tests). */
    get size() {
      return counts.size;
    },
  };
}
