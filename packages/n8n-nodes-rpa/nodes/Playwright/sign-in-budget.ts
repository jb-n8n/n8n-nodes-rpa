import type { IDataObject } from 'n8n-workflow';

/**
 * Where Import Steps keeps the sign-ins of each account (Options → Sign-Ins Per Hour), beside the login breaker
 * (guard.ts BREAKER_KEY) in the workflow's global static data: by the breaker's key (siteLoginKey: the Site Login's id and
 * a hash of the username), the times of the sign-ins in the last hour. Every sign-in counts, the ones that worked too,
 * so that trying steps again and again cannot sign in to a real account more often than the setting allows. n8n saves
 * static data when a non-manual execution ends (the agent entry runs in webhook mode).
 */
export const BUDGET_KEY = 'rpaSignInBudget';
export const HOUR_MS = 60 * 60 * 1000;
/** The agent entry's default: 10 sign-ins of one account an hour. */
export const DEFAULT_SIGN_INS_PER_HOUR = 10;

export const SIGN_IN_BUDGET_SPENT = (limit: number, used: number, minutes: number) =>
  `This account signed in ${used} ${used === 1 ? 'time' : 'times'} in the last hour and may sign in ${limit} ${limit === 1 ? 'time' : 'times'} an hour (Options → Sign-Ins Per Hour), so no sign-in was tried. The next one is allowed in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
export const SIGN_IN_BUDGET_FIX =
  'Wait until the hour has passed, or ask the person whether to raise Options → Sign-Ins Per Hour on the node (a site may lock an account that signs in too often).';

function times(staticData: IDataObject): Record<string, string[]> {
  const all = staticData[BUDGET_KEY];
  const out: Record<string, string[]> = {};
  if (typeof all !== 'object' || all === null || Array.isArray(all)) return out;
  for (const [k, v] of Object.entries(all)) {
    if (Array.isArray(v)) out[k] = v.filter((t): t is string => typeof t === 'string' && Number.isFinite(Date.parse(t)));
  }
  return out;
}

/**
 * Takes `count` sign-ins of the account `key` from its budget of `limit` an hour: recorded at `now` when they fit, else
 * nothing is recorded and the answer says how many minutes until the oldest one in the hour leaves it. A limit of 0
 * means no budget. Older times are dropped on every write (always a new top-level object: n8n's ObservableObject only
 * notices writes to the top level).
 */
export function takeSignIns(staticData: IDataObject, key: string, count: number, limit: number, now: Date = new Date()): { ok: true; at?: string } | { ok: false; message: string } {
  if (limit <= 0 || count <= 0) return { ok: true };
  const all = times(staticData);
  const since = now.getTime() - HOUR_MS;
  const recent = (all[key] ?? []).filter((t) => Date.parse(t) > since).sort();
  if (recent.length + count > limit) {
    const freeAt = Date.parse(recent[Math.max(0, recent.length + count - limit - 1)] ?? now.toISOString()) + HOUR_MS;
    return { ok: false, message: SIGN_IN_BUDGET_SPENT(limit, recent.length, Math.max(1, Math.ceil((freeAt - now.getTime()) / 60_000))) };
  }
  const kept: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(all)) {
    const fresh = list.filter((t) => Date.parse(t) > since);
    if (fresh.length) kept[k] = fresh;
  }
  kept[key] = [...recent, ...Array.from({ length: count }, () => now.toISOString())];
  staticData[BUDGET_KEY] = kept;
  return { ok: true, at: now.toISOString() };
}

/** Gives back what takeSignIns took at `at` when the run stopped before any browser opened (nothing signed in). */
export function giveBackSignIns(staticData: IDataObject, key: string, taken: { ok: true; at?: string }): void {
  if (!taken.at) return;
  const all = times(staticData);
  const list = (all[key] ?? []).filter((t) => t !== taken.at);
  if (list.length) all[key] = list;
  else delete all[key];
  staticData[BUDGET_KEY] = all;
}
