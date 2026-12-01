// Options → Sign-Ins Per Hour (nodes/Playwright/sign-in-budget.ts): withSignIns takes the sign-ins before the call,
// refuses without calling when they do not fit, and gives them back when the call signed in nothing.
import { beforeEach, describe, expect, it } from 'vitest';
import { memoryGuardStore, resetMemoryGuardStoreForTests } from '../nodes/Playwright/guard-store.js';
import { withSignIns } from '../nodes/Playwright/sign-in-budget.js';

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
    expect(r).toEqual({ budget: expect.stringMatching(/^This account signed in 2 times in the last hour and may sign in 2 times an hour/) });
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
