// Options → Sign-Ins Per Hour (nodes/Playwright/sign-in-budget.ts): withSignIns takes the sign-ins before the call,
// refuses without calling when they do not fit, and gives them back when the call signed in nothing.
import { beforeEach, describe, expect, it } from 'vitest';
import { memoryGuardStore, resetMemoryGuardStoreForTests } from '../nodes/Playwright/guard-store.js';
import { SIGN_IN_BUDGET_FIX, SIGN_IN_BUDGET_TOO_LOW_FIX, takeSignIns, withSignIns } from '../nodes/Playwright/sign-in-budget.js';

const KEY = 'site-login:test-account';
const guard = () => ({ store: memoryGuardStore(), key: KEY });
beforeEach(() => resetMemoryGuardStoreForTests());

describe('withSignIns', () => {
  it('takes the sign-ins, then calls', async () => {
    let calledWith: number | undefined;
    const r = await withSignIns(guard(), 2, 3, async () => {
      calledWith = (await memoryGuardStore().getSignIns(KEY)).length;
      return 'ran';
    }, () => false);
    expect(r).toBe('ran');
    expect(calledWith).toBe(2);
    expect(await memoryGuardStore().getSignIns(KEY)).toHaveLength(2);
  });

  it('answers { budget } without calling when they do not fit', async () => {
    await withSignIns(guard(), 2, 2, async () => 'ran', () => false);
    let called = false;
    const r = await withSignIns(guard(), 1, 2, async () => {
      called = true;
      return 'ran';
    }, () => false);
    expect(called).toBe(false);
    expect(r).toEqual({ budget: expect.stringMatching(/^This account signed in 2 times in the last hour and may sign in 2 times an hour/), fix: SIGN_IN_BUDGET_FIX });
    expect(await memoryGuardStore().getSignIns(KEY)).toHaveLength(2);
  });

  it('gives them back when the call signed in nothing', async () => {
    await withSignIns(guard(), 1, 5, async () => 'ran', () => false);
    const r = await withSignIns(guard(), 2, 5, async () => 'nothing', (x) => x === 'nothing');
    expect(r).toBe('nothing');
    expect(await memoryGuardStore().getSignIns(KEY)).toHaveLength(1);
  });

  it('takes nothing with no limit, or for a call that does not sign in', async () => {
    expect(await withSignIns(guard(), 1, 0, async () => 'ran', () => false)).toBe('ran');
    expect(await withSignIns(guard(), 0, 1, async () => 'ran', () => false)).toBe('ran');
    expect(await memoryGuardStore().getSignIns(KEY)).toEqual([]);
  });
});

describe('takeSignIns', () => {
  const NOW = new Date('2026-12-01T12:00:00.000Z');
  const at = (hhmm: string) => `2026-12-01T${hhmm}:00.000Z`;

  it('with sign-ins spread across the hour, says in how many minutes the ones needed leave it', async () => {
    // 10:50 left the hour already; 11:10, 11:25 and 11:40 are in it.
    await memoryGuardStore().setSignIns(KEY, [at('11:25'), at('10:50'), at('11:40'), at('11:10')], 60 * 60 * 1000);
    const one = await takeSignIns(memoryGuardStore(), KEY, 1, 3, NOW);
    expect(one).toEqual({ ok: false, message: expect.stringMatching(/^This account signed in 3 times in the last hour and may sign in 3 times an hour .* The next one is allowed in 10 minutes\.$/), fix: SIGN_IN_BUDGET_FIX });
    // Two at once (an import's run and its replay): 11:10 and 11:25 must leave.
    const two = await takeSignIns(memoryGuardStore(), KEY, 2, 3, NOW);
    expect(two).toEqual({ ok: false, message: expect.stringMatching(/The next 2 are allowed in 25 minutes\.$/), fix: SIGN_IN_BUDGET_FIX });
    // One minute before 11:40 leaves: 1 minute, never 0.
    const late = await takeSignIns(memoryGuardStore(), KEY, 3, 3, new Date(at('12:39').replace(':00.000Z', ':30.000Z')));
    expect(late).toEqual({ ok: false, message: expect.stringMatching(/The next 3 are allowed in 1 minute\.$/), fix: SIGN_IN_BUDGET_FIX });
    // At 12:10:30 the 11:10 one has left: one more fits.
    expect(await takeSignIns(memoryGuardStore(), KEY, 1, 3, new Date('2026-12-01T12:10:30.000Z'))).toMatchObject({ ok: true, count: 1 });
  });

  it('more sign-ins than the setting allows at all: says so up front, whatever the hour holds', async () => {
    const r = await takeSignIns(memoryGuardStore(), KEY, 2, 1, NOW);
    expect(r).toEqual({ ok: false, message: expect.stringMatching(/needs 2 sign-ins of this account.*Sign-Ins Per Hour.* allows 1 an hour.*must be at least 2/), fix: SIGN_IN_BUDGET_TOO_LOW_FIX });
    expect(r.ok ? '' : r.message).not.toMatch(/allowed in/);
    expect(await memoryGuardStore().getSignIns(KEY)).toEqual([]);
  });
});
