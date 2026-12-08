// Limits per client address, in this replica's memory: a count per address (http.mjs addressBucket: an IPv4 address,
// an IPv6 /64) over a window, after which the address is answered 429 for the rest of that window. The address is the
// one the listener gives a request (http.mjs clientAddress: the connection's own, or the client a trusted proxy of
// RPA_CONTROL_TRUSTED_PROXIES reports). The counts are not state the service needs: losing them on a restart, or on a
// takeover by the other replica, loses nothing.
//
// Two uses. The console's sign-in (console/console.mjs) counts refused callbacks and sign-in starts with one each.
// The service counts refused credentials (createRefusals): a client key, an enrollment token or a console session
// cookie that is well formed but not valid, and a wrong health or metrics token. An address with REFUSALS.limit such
// refusals in REFUSALS.windowMs is answered 429 rate_limited with Retry-After for the rest of the window, before any
// lookup of its next credential: the database looks up no more credentials for that address until the window ends.
// Only refusals count: a request whose credential is valid never adds to the count, however many come from one
// address (n8n workers behind one NAT). And a credential this replica accepted in the last REFUSALS.acceptedMs is
// looked up as always even from an address over the limit, so a valid key keeps working while a bad one from the same
// address is held back. Only the SHA-256 of an accepted credential is kept, never the credential; one that is refused
// later (revoked, expired) is dropped at once.
import { secretHash } from '../protocol/messages.mjs';
import { addressBucket } from './http.mjs';

/**
 * The service's limit on refused credentials. limit refusals per address in windowMs; addresses counted at once at
 * most (past it, the oldest count is dropped); accepted credentials remembered for acceptedMs after their last use, at
 * most `accepted` of them (past it, the oldest is dropped).
 */
export const REFUSALS = Object.freeze({ limit: 100, windowMs: 60_000, addresses: 10_000, acceptedMs: 10 * 60_000, accepted: 10_000 });

/** The code of the error a limited lookup throws for an address over the limit (http.mjs answers it 429). */
export const ADDRESS_LIMITED = 'address_limited';

/** A lookup refused before it ran: the address is over the limit. retryAfter: seconds, at least 1. */
export class AddressLimited extends Error {
  constructor(retryAfter) {
    super('too many requests from this address were refused for a credential that is not valid');
    this.name = 'AddressLimited';
    this.code = ADDRESS_LIMITED;
    this.retryAfter = retryAfter;
  }
}

/** Whether err is a lookup refused for its address (AddressLimited). */
export const isAddressLimited = (err) => err?.code === ADDRESS_LIMITED;

/**
 * A count per address over a window: note(address) counts one; waitFor(address) is the seconds until the address may
 * try again, or 0 while it is under the limit. A window starts at the address's first count and ends windowMs later.
 * @param {{ limit: number, windowMs: number, addresses?: number, now?: () => number }} options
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
    /** Addresses counted now (for tests). */
    get size() {
      return counts.size;
    },
  };
}

/**
 * The service's refused credentials (see the top).
 *   waitFor(address, presented): seconds to answer 429 with before `presented` is looked up, or 0 to look it up (the
 *     address is under the limit, or presented is a credential accepted lately);
 *   refused(address, presented?): a credential from address was refused (presented, when given, is forgotten as accepted);
 *   accepted(presented): a credential was accepted.
 * @param {{ limits?: typeof REFUSALS, now?: () => number }} [options]
 */
export function createRefusals({ limits = REFUSALS, now = Date.now } = {}) {
  const counted = createAddressLimit({ limit: limits.limit, windowMs: limits.windowMs, addresses: limits.addresses, now });
  /** SHA-256 of an accepted credential -> until when it counts as accepted, in the order last accepted. */
  const accepted = new Map();
  const known = (presented) => {
    const hash = secretHash(presented);
    const until = accepted.get(hash);
    if (until === undefined) return false;
    if (until > now()) return true;
    accepted.delete(hash);
    return false;
  };
  return {
    waitFor(address, presented) {
      const wait = counted.waitFor(address);
      if (wait === 0 || (typeof presented === 'string' && known(presented))) return 0;
      return wait;
    },
    refused(address, presented) {
      counted.note(address);
      if (typeof presented === 'string') accepted.delete(secretHash(presented));
    },
    accepted(presented) {
      if (typeof presented !== 'string') return;
      const hash = secretHash(presented);
      accepted.delete(hash);
      if (accepted.size >= limits.accepted) accepted.delete(accepted.keys().next().value);
      accepted.set(hash, now() + limits.acceptedMs);
    },
  };
}

/**
 * A client key lookup behind the refusals: lookup(presented, address) throws AddressLimited when the address is over the
 * limit and the key is not one accepted lately, without looking it up; otherwise looks it up and counts the outcome.
 * A lookup that fails (the database) counts nothing. Without an address (a caller of the service's own) it only looks up.
 * @param {ReturnType<typeof createRefusals>} refusals
 * @param {(presented: string) => Promise<object | undefined>} lookup
 * @returns {(presented: string, address?: string) => Promise<object | undefined>}
 */
export function limitedLookup(refusals, lookup) {
  return async (presented, address) => {
    if (address === undefined) return lookup(presented);
    const wait = refusals.waitFor(address, presented);
    if (wait > 0) throw new AddressLimited(wait);
    const found = await lookup(presented);
    if (found) refusals.accepted(presented);
    else refusals.refused(address, presented);
    return found;
  };
}
