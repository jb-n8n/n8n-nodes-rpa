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

const times = (n: number) => `${n} ${n === 1 ? 'time' : 'times'}`;
/** `count` sign-ins do not fit the hour yet: the oldest that must leave it first leave in `minutes`. */
export const SIGN_IN_BUDGET_SPENT = (limit: number, used: number, minutes: number, count = 1) =>
  `This account signed in ${times(used)} in the last hour and may sign in ${times(limit)} an hour (Options → Sign-Ins Per Hour), so no sign-in was tried. ${count === 1 ? 'The next one is' : `The next ${count} are`} allowed in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
/** A run that needs more sign-ins than the setting allows in any hour (an import signs in twice): waiting never helps. */
export const SIGN_IN_BUDGET_TOO_LOW = (limit: number, count: number) =>
  `This run needs ${count} sign-ins of this account, and Options → Sign-Ins Per Hour allows ${limit} an hour, so no sign-in was tried. The setting must be at least ${count} for this run.`;
export const SIGN_IN_BUDGET_FIX =
  'Wait until the hour has passed, or ask the person whether to raise Options → Sign-Ins Per Hour on the node (a site may lock an account that signs in too often).';
/** The fix for SIGN_IN_BUDGET_TOO_LOW: only the person's setting helps. */
export const SIGN_IN_BUDGET_TOO_LOW_FIX =
  'Waiting does not help: ask the person whether to raise Options → Sign-Ins Per Hour on the node to the number the message names (a site may lock an account that signs in too often).';
/** Why the sign-ins were not taken, and what to do. */
export interface BudgetRefusal { budget: string; fix: string }

/** What takeSignIns took: when, and how many (nothing when there is no limit). */
export type Taken = { ok: true; at?: string; count?: number };

/**
 * Takes `count` sign-ins of the account `key` from its budget of `limit` an hour: recorded at `now` when they fit, else
 * nothing is recorded and the answer says how many minutes until the oldest one in the hour leaves it. A limit of 0 means
 * no budget. Under the account's run lock only.
 */
export async function takeSignIns(store: GuardStore, key: string, count: number, limit: number, now: Date = new Date()): Promise<Taken | { ok: false; message: string; fix: string }> {
  if (limit <= 0 || count <= 0) return { ok: true };
  if (count > limit) return { ok: false, message: SIGN_IN_BUDGET_TOO_LOW(limit, count), fix: SIGN_IN_BUDGET_TOO_LOW_FIX };
  const since = now.getTime() - HOUR_MS;
  const recent = (await store.getSignIns(key)).filter((t) => Date.parse(t) > since).sort();
  if (recent.length + count > limit) {
    // The oldest recent.length + count - limit must leave the hour: the last of them decides (count <= limit, so it exists).
    const freeAt = Date.parse(recent[recent.length + count - limit - 1]) + HOUR_MS;
    return { ok: false, message: SIGN_IN_BUDGET_SPENT(limit, recent.length, Math.max(1, Math.ceil((freeAt - now.getTime()) / 60_000)), count), fix: SIGN_IN_BUDGET_FIX };
  }
  const at = now.toISOString();
  await store.setSignIns(key, [...recent, ...Array.from({ length: count }, () => at)], HOUR_MS);
  return { ok: true, at, count };
}

/**
 * Gives back what takeSignIns took, when the caller's `signedInNone` (withSignIns) says the call typed no login: a try
 * that was refused, ran no step or stopped before its sign-in typed anything (signInTried false), and an import whose
 * steps were refused before any browser opened (configError). Under the run lock only.
 */
export async function giveBackSignIns(store: GuardStore, key: string, taken: Taken): Promise<void> {
  if (!taken.at || !taken.count) return;
  const times = await store.getSignIns(key);
  let left = taken.count;
  const kept = times.filter((t) => (t === taken.at && left > 0 ? (left--, false) : true));
  await store.setSignIns(key, kept, HOUR_MS);
}

/**
 * Runs `call` with `count` sign-ins of the account taken first (takeSignIns), or answers `{ budget, fix }` with the
 * message and what to do when they do not fit. They are given back when `signedInNone` says the call signed in nothing. Under the account's run
 * lock only (runGuarded's call), so two runs never both take the last sign-in of the hour.
 */
export async function withSignIns<R>(
  guard: { store: GuardStore; key: string }, count: number, limit: number, call: () => Promise<R>, signedInNone: (r: R) => boolean,
): Promise<R | BudgetRefusal> {
  const taken = await takeSignIns(guard.store, guard.key, count, limit);
  if (!taken.ok) return { budget: taken.message, fix: taken.fix };
  const r = await call();
  if (signedInNone(r)) await giveBackSignIns(guard.store, guard.key, taken);
  return r;
}
