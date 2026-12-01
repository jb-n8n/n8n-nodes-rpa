// Options → Sign-Ins Per Hour: the sign-ins of each account in the last hour, kept beside the login breaker in the guard
// store (guard-store.ts: Redis when the node shares it across workers, else this process's memory store), by the
// breaker's key (siteLoginKey: the Site Login's id and a hash of the username). Every sign-in counts, the ones that
// worked too, so that trying steps again and again cannot sign in to a real account more often than the setting allows.
// Read, checked and written only while the caller holds the account's run lock (runGuarded's call), so two runs never
// both take the last sign-in of the hour.
import type { GuardStore } from './guard-store.js';

export const HOUR_MS = 60 * 60 * 1000;
/** The agent entry's default: 10 sign-ins of one account an hour. */
export const DEFAULT_SIGN_INS_PER_HOUR = 10;

export const SIGN_IN_BUDGET_SPENT = (limit: number, used: number, minutes: number) =>
  `This account signed in ${used} ${used === 1 ? 'time' : 'times'} in the last hour and may sign in ${limit} ${limit === 1 ? 'time' : 'times'} an hour (Options → Sign-Ins Per Hour), so no sign-in was tried. The next one is allowed in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
export const SIGN_IN_BUDGET_FIX =
  'Wait until the hour has passed, or ask the person whether to raise Options → Sign-Ins Per Hour on the node (a site may lock an account that signs in too often).';

/** What takeSignIns took: when, and how many (nothing when there is no limit). */
export type Taken = { ok: true; at?: string; count?: number };

/**
 * Takes `count` sign-ins of the account `key` from its budget of `limit` an hour: recorded at `now` when they fit, else
 * nothing is recorded and the answer says how many minutes until the oldest one in the hour leaves it. A limit of 0 means
 * no budget. Under the account's run lock only.
 */
export async function takeSignIns(store: GuardStore, key: string, count: number, limit: number, now: Date = new Date()): Promise<Taken | { ok: false; message: string }> {
  if (limit <= 0 || count <= 0) return { ok: true };
  const since = now.getTime() - HOUR_MS;
  const recent = (await store.getSignIns(key)).filter((t) => Date.parse(t) > since).sort();
  if (recent.length + count > limit) {
    const freeAt = Date.parse(recent[Math.max(0, recent.length + count - limit - 1)] ?? now.toISOString()) + HOUR_MS;
    return { ok: false, message: SIGN_IN_BUDGET_SPENT(limit, recent.length, Math.max(1, Math.ceil((freeAt - now.getTime()) / 60_000))) };
  }
  const at = now.toISOString();
  await store.setSignIns(key, [...recent, ...Array.from({ length: count }, () => at)], HOUR_MS);
  return { ok: true, at, count };
}

/** Gives back what takeSignIns took when the run stopped before any step (nothing signed in). Under the run lock only. */
export async function giveBackSignIns(store: GuardStore, key: string, taken: Taken): Promise<void> {
  if (!taken.at || !taken.count) return;
  const times = await store.getSignIns(key);
  let left = taken.count;
  const kept = times.filter((t) => (t === taken.at && left > 0 ? (left--, false) : true));
  await store.setSignIns(key, kept, HOUR_MS);
}

/**
 * Runs `call` with `count` sign-ins of the account taken first (takeSignIns), or answers `{ budget }` with the message
 * when they do not fit. They are given back when `signedInNone` says the call signed in nothing. Under the account's run
 * lock only (runGuarded's call), so two runs never both take the last sign-in of the hour.
 */
export async function withSignIns<R>(
  guard: { store: GuardStore; key: string }, count: number, limit: number, call: () => Promise<R>, signedInNone: (r: R) => boolean,
): Promise<R | { budget: string }> {
  const taken = await takeSignIns(guard.store, guard.key, count, limit);
  if (!taken.ok) return { budget: taken.message };
  const r = await call();
  if (signedInNone(r)) await giveBackSignIns(guard.store, guard.key, taken);
  return r;
}
