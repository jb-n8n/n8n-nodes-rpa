import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { Browser, BrowserContext } from 'playwright-core';
import { startRedirectGuard } from '../src/browser/redirects.js';

/** A browser-level CDP session that records what the guard sends; no browser behind it. */
class FakeCdp extends EventEmitter {
  readonly sent: { method: string; params?: Record<string, unknown> }[] = [];
  detached = false;
  /** Answers for Target.getTargetInfo by target id: a promise the test settles, or none (rejects: not a target). */
  readonly targetInfo = new Map<string, Promise<unknown>>();
  /** The answer to Target.disposeBrowserContext. */
  disposeAnswer: () => Promise<unknown> = () => Promise.resolve({});
  send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, params });
    if (method === 'Target.getTargetInfo') {
      return this.targetInfo.get(String(params?.targetId)) ?? Promise.reject(new Error('no such target'));
    }
    if (method === 'Target.disposeBrowserContext') return this.disposeAnswer();
    return Promise.resolve({});
  }
  detach(): Promise<void> {
    this.detached = true;
    return Promise.resolve();
  }
  methods(): string[] {
    return this.sent.map((s) => s.method);
  }
  /** Where a call stands among those sent; -1 when it was not sent. */
  at(method: string): number {
    return this.methods().indexOf(method);
  }
  answered(method: 'Fetch.failRequest' | 'Fetch.continueRequest'): string[] {
    return this.sent.filter((s) => s.method === method).map((s) => String(s.params?.requestId));
  }
}

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

const paused = (requestId: string, frameId: string, more: { networkId?: string; redirectedRequestId?: string } = {}) => ({
  requestId, frameId, networkId: more.networkId ?? `n-${requestId}`, redirectedRequestId: more.redirectedRequestId,
  resourceType: 'Document', request: { url: 'https://portal.test/next', method: 'GET' },
});

/** What Target.getTargetInfo answers for a frame of this session's context, of another context, or for no target. */
const info = {
  ours: { targetInfo: { browserContextId: 'ours', type: 'page', url: 'https://portal.test/' } },
  foreign: { targetInfo: { browserContextId: 'theirs', type: 'page', url: 'https://elsewhere.test/' } },
  unknown: { targetInfo: undefined },
} as const;

async function guardOn(shared: boolean, onPolicy: () => Promise<boolean>, more: { pagesThrow?: boolean; sealedLookupMs?: number; adopt?: false } = {}) {
  const cdp = new FakeCdp();
  const browser = { newBrowserCDPSession: async () => cdp } as unknown as Browser;
  // The page session adopt() opens to learn which browser context is this session's.
  const pageSession = { send: async () => info.ours, detach: async () => undefined };
  const pages = () => {
    if (more.pagesThrow) throw new Error('the context is gone');
    return [];
  };
  const context = { pages, newCDPSession: async () => pageSession } as unknown as BrowserContext;
  const guard = await startRedirectGuard(browser, context, {
    shared, onPolicy, decide: async () => 'continue', closed: () => false, onLost: () => undefined,
    sealedLookupMs: more.sealedLookupMs,
  });
  if (more.adopt !== false) await guard.adopt({} as never);
  return { cdp, guard };
}

describe('the guard sealed, for a context that did not close (Local Browser)', () => {
  it('a paused request is failed, its late decision is not acted on, and a request paused after the seal is failed', async () => {
    const policy = deferred<boolean>();
    const { cdp, guard } = await guardOn(false, () => policy.promise);
    cdp.emit('Fetch.requestPaused', paused('r1', 'f1'));
    await settle();
    expect(cdp.answered('Fetch.failRequest')).toEqual([]);

    await guard.seal();
    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1']);
    policy.resolve(true);
    await settle();
    cdp.emit('Fetch.requestPaused', paused('r2', 'f1'));
    await settle();

    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1', 'r2']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });

  it('a request from a frame the browser names as another context\'s is failed too, before and after the seal', async () => {
    const policy = deferred<boolean>();
    const { cdp, guard } = await guardOn(false, () => policy.promise);
    cdp.targetInfo.set('f-foreign', Promise.resolve(info.foreign));
    cdp.emit('Fetch.requestPaused', paused('r1', 'f-foreign'));
    await settle();

    await guard.seal();
    cdp.emit('Fetch.requestPaused', paused('r2', 'f-foreign'));
    await settle();

    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1', 'r2']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });

  it('interception stays on: no Fetch.disable and no detach, also when detach() is called after the seal', async () => {
    const { cdp, guard } = await guardOn(false, async () => true);
    await guard.seal();
    await guard.detach();
    cdp.emit('Fetch.requestPaused', paused('r1', 'f1'));
    await settle();

    expect(cdp.methods()).not.toContain('Fetch.disable');
    expect(cdp.detached).toBe(false);
    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });
});

describe('the guard sealed, for a context that did not close (shared browser)', () => {
  const cases = [
    { owner: 'foreign', outcome: 'continued' },
    { owner: 'ours', outcome: 'failed' },
    { owner: 'unknown', outcome: 'failed' },
  ] as const;

  it.each(cases)('a request whose frame is $owner, paused before the seal, is $outcome', async ({ owner, outcome }) => {
    const lookup = deferred<unknown>();
    const { cdp, guard } = await guardOn(true, async () => true);
    // The frame lookup is still out when the seal comes.
    cdp.targetInfo.set('f1', lookup.promise);
    cdp.emit('Fetch.requestPaused', paused('r1', 'f1'));
    await settle();

    const sealing = guard.seal();
    lookup.resolve(info[owner]);
    await sealing;
    await settle();

    expect(cdp.answered(outcome === 'continued' ? 'Fetch.continueRequest' : 'Fetch.failRequest')).toEqual(['r1']);
    expect(cdp.answered(outcome === 'continued' ? 'Fetch.failRequest' : 'Fetch.continueRequest')).toEqual([]);
  });

  it.each(cases)('a request whose frame is $owner, paused after the seal, is $outcome', async ({ owner, outcome }) => {
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.targetInfo.set('f1', Promise.resolve(info[owner]));
    await guard.seal();
    cdp.emit('Fetch.requestPaused', paused('r1', 'f1'));
    await settle();

    expect(cdp.answered(outcome === 'continued' ? 'Fetch.continueRequest' : 'Fetch.failRequest')).toEqual(['r1']);
    expect(cdp.answered(outcome === 'continued' ? 'Fetch.failRequest' : 'Fetch.continueRequest')).toEqual([]);
  });

  it("a hop after the seal goes on when its chain is another context's and is failed when it is this session's", async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.targetInfo.set('f-foreign', Promise.resolve(info.foreign));
    cdp.targetInfo.set('f-ours', Promise.resolve(info.ours));
    cdp.emit('Fetch.requestPaused', paused('first-theirs', 'f-foreign', { networkId: 'chain-theirs' }));
    cdp.emit('Fetch.requestPaused', paused('first-ours', 'f-ours', { networkId: 'chain-ours' }));
    await settle();
    expect(cdp.answered('Fetch.continueRequest').sort()).toEqual(['first-ours', 'first-theirs']);

    await guard.seal();
    // Hops whose frame is no target any more: only the chain tells whose they are.
    cdp.emit('Fetch.requestPaused', paused('hop-theirs', 'f-gone', { networkId: 'chain-theirs', redirectedRequestId: 'first-theirs' }));
    cdp.emit('Fetch.requestPaused', paused('hop-ours', 'f-gone', { networkId: 'chain-ours', redirectedRequestId: 'first-ours' }));
    await settle();

    expect(cdp.answered('Fetch.continueRequest').sort()).toEqual(['first-ours', 'first-theirs', 'hop-theirs']);
    expect(cdp.answered('Fetch.failRequest')).toEqual(['hop-ours']);
  });

  it('a request whose owner lookup fails is failed', async () => {
    const { cdp, guard } = await guardOn(true, async () => true, { pagesThrow: true });
    await guard.seal();
    cdp.emit('Fetch.requestPaused', paused('r1', 'f-nowhere'));
    await settle();

    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });

  it('a request whose owner lookup does not answer is failed once the lookup bound passes, before and after the seal', async () => {
    const { cdp, guard } = await guardOn(true, async () => true, { sealedLookupMs: 50 });
    cdp.targetInfo.set('f-silent', new Promise(() => undefined));
    cdp.emit('Fetch.requestPaused', paused('r1', 'f-silent'));
    await settle();

    await guard.seal();
    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1']);
    cdp.emit('Fetch.requestPaused', paused('r2', 'f-silent'));
    await wait(200);

    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1', 'r2']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });
});

describe('the guard ending for a context that did not close (sealAndEnd)', () => {
  it('shared browser: the context is disposed from the browser side before Fetch is turned off and the guard detaches; confirmed', async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    expect(await guard.sealAndEnd(1000)).toBe(true);

    const dispose = cdp.sent.find((s) => s.method === 'Target.disposeBrowserContext');
    expect(dispose?.params).toEqual({ browserContextId: 'ours' });
    expect(cdp.at('Target.disposeBrowserContext')).toBeLessThan(cdp.at('Fetch.disable'));
    expect(cdp.detached).toBe(true);
  });

  it('shared browser: a dispose the browser refuses is not confirmed, and Fetch is turned off and the guard detaches all the same', async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.disposeAnswer = () => Promise.reject(new Error('Failed to find context'));
    expect(await guard.sealAndEnd(1000)).toBe(false);

    expect(cdp.at('Target.disposeBrowserContext')).toBeGreaterThanOrEqual(0);
    expect(cdp.at('Target.disposeBrowserContext')).toBeLessThan(cdp.at('Fetch.disable'));
    expect(cdp.detached).toBe(true);
  });

  it('shared browser: a dispose that never answers is given up after its bound, not confirmed, and the guard ends all the same', async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.disposeAnswer = () => new Promise(() => undefined);
    const t0 = Date.now();
    expect(await guard.sealAndEnd(100)).toBe(false);

    expect(Date.now() - t0).toBeLessThan(2000);
    expect(cdp.at('Target.disposeBrowserContext')).toBeLessThan(cdp.at('Fetch.disable'));
    expect(cdp.detached).toBe(true);
  });

  it('shared browser: a guard that never learned its context sends no dispose, is not confirmed, and ends all the same', async () => {
    const { cdp, guard } = await guardOn(true, async () => true, { adopt: false });
    expect(await guard.sealAndEnd(1000)).toBe(false);

    expect(cdp.at('Target.disposeBrowserContext')).toBe(-1);
    expect(cdp.at('Fetch.disable')).toBeGreaterThanOrEqual(0);
    expect(cdp.detached).toBe(true);
  });

  it('shared browser: a request paused while the dispose is out is answered by the sealed rule before Fetch is turned off', async () => {
    const { cdp, guard } = await guardOn(true, async () => true, { sealedLookupMs: 50 });
    const disposed = deferred<unknown>();
    cdp.disposeAnswer = () => disposed.promise;
    cdp.targetInfo.set('f-silent', new Promise(() => undefined));
    const ending = guard.sealAndEnd(1000);
    await settle();
    cdp.emit('Fetch.requestPaused', paused('r1', 'f-silent'));
    disposed.resolve({});
    expect(await ending).toBe(true);

    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
    expect(cdp.sent.findIndex((s) => s.method === 'Fetch.failRequest')).toBeLessThan(cdp.at('Fetch.disable'));
  });

  it('Local Browser: sealed only; no dispose, no Fetch.disable and no detach, and nothing is confirmed', async () => {
    const { cdp, guard } = await guardOn(false, async () => true);
    expect(await guard.sealAndEnd(1000)).toBe(false);

    expect(cdp.at('Target.disposeBrowserContext')).toBe(-1);
    expect(cdp.at('Fetch.disable')).toBe(-1);
    expect(cdp.detached).toBe(false);
  });
});
