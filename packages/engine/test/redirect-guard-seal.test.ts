import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { Browser, BrowserContext } from 'playwright-core';
import { startRedirectGuard } from '../src/browser/redirects.js';

/** A browser-level CDP session that records what the guard sends, and when; no browser behind it. */
class FakeCdp extends EventEmitter {
  readonly sent: { method: string; params?: Record<string, unknown>; ms: number }[] = [];
  readonly t0 = Date.now();
  detached = false;
  /** Answers for Target.getTargetInfo by target id: a promise the test settles, or none (rejects: not a target). */
  readonly targetInfo = new Map<string, Promise<unknown>>();
  /** The answer to Target.disposeBrowserContext. */
  disposeAnswer: () => Promise<unknown> = () => Promise.resolve({});
  /** How long every other reply takes (a slow link). */
  replyMs = 0;
  send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, params, ms: Date.now() - this.t0 });
    if (method === 'Target.getTargetInfo') {
      return this.targetInfo.get(String(params?.targetId)) ?? Promise.reject(new Error('no such target'));
    }
    if (method === 'Target.disposeBrowserContext') return this.disposeAnswer();
    if (this.replyMs === 0) return Promise.resolve({});
    return new Promise((resolve) => { setTimeout(() => resolve({}), this.replyMs); });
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
  /** Where the answer to this request stands among the calls sent; -1 when it was not answered. */
  answerAt(requestId: string): number {
    return this.sent.findIndex((s) => s.method.startsWith('Fetch.') && s.params?.requestId === requestId);
  }
  answered(method: 'Fetch.failRequest' | 'Fetch.continueRequest'): string[] {
    return this.sent.filter((s) => s.method === method).map((s) => String(s.params?.requestId));
  }
  closed(): string[] {
    return this.sent.filter((s) => s.method === 'Target.closeTarget').map((s) => String(s.params?.targetId));
  }
}

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const never = () => new Promise<never>(() => undefined);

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

/** A page of this session's context, whose frame tree a lookup may read. */
const fakePage = () => {
  const main = {};
  return { mainFrame: () => main, frames: () => [main] };
};

async function guardOn(
  shared: boolean,
  onPolicy: () => Promise<boolean>,
  more: { pagesThrow?: boolean; adopt?: false; pages?: unknown[]; pageSession?: () => Promise<unknown> } = {},
) {
  const cdp = new FakeCdp();
  const browser = { newBrowserCDPSession: async () => cdp } as unknown as Browser;
  // The page session adopt() opens to learn which browser context is this session's.
  const adoptSession = { send: async () => info.ours, detach: async () => undefined };
  const adoptPage = {};
  const lookupSessions: number[] = [];
  const pages = () => {
    if (more.pagesThrow) throw new Error('the context is gone');
    return more.pages ?? [];
  };
  const newCDPSession = async (target: unknown) => {
    if (target === adoptPage) return adoptSession;
    lookupSessions.push(Date.now() - cdp.t0);
    return more.pageSession ? more.pageSession() : never();
  };
  const context = { pages, newCDPSession } as unknown as BrowserContext;
  const guard = await startRedirectGuard(browser, context, {
    shared, onPolicy, decide: async () => 'continue', closed: () => false, onLost: () => undefined,
  });
  if (more.adopt !== false) await guard.adopt(adoptPage as never);
  return { cdp, guard, lookupSessions };
}

describe('the guard sealed, for a context that did not close (Local Browser)', () => {
  it('a paused request is failed, its late decision is not acted on, and a request paused after the seal is failed', async () => {
    const policy = deferred<boolean>();
    const { cdp, guard } = await guardOn(false, () => policy.promise);
    cdp.emit('Fetch.requestPaused', paused('r1', 'f1'));
    await settle();
    expect(cdp.answered('Fetch.failRequest')).toEqual([]);

    expect(await guard.sealAndEnd(1000)).toBe(false);
    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1']);
    policy.resolve(true);
    await settle();
    cdp.emit('Fetch.requestPaused', paused('r2', 'f1'));
    await settle();

    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1', 'r2']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });

  it("a request from a frame the browser names as another context's is failed too, before and after the seal", async () => {
    const policy = deferred<boolean>();
    const { cdp, guard } = await guardOn(false, () => policy.promise);
    cdp.targetInfo.set('f-foreign', Promise.resolve(info.foreign));
    cdp.emit('Fetch.requestPaused', paused('r1', 'f-foreign'));
    await settle();

    await guard.sealAndEnd(1000);
    cdp.emit('Fetch.requestPaused', paused('r2', 'f-foreign'));
    await settle();

    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1', 'r2']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });

  it('interception stays on: no dispose, no page closed, no Fetch.disable and no detach, also when detach() is called after', async () => {
    const { cdp, guard } = await guardOn(false, async () => true);
    expect(await guard.sealAndEnd(1000)).toBe(false);
    await guard.detach();
    cdp.emit('Fetch.requestPaused', paused('r1', 'f1'));
    await settle();

    expect(cdp.at('Target.disposeBrowserContext')).toBe(-1);
    expect(cdp.at('Target.closeTarget')).toBe(-1);
    expect(cdp.at('Fetch.disable')).toBe(-1);
    expect(cdp.detached).toBe(false);
    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1']);
  });
});

describe('the guard sealed, for a context that did not close (shared browser, disposal not confirmed)', () => {
  const cases = [
    { owner: 'foreign', outcome: 'continued' },
    { owner: 'ours', outcome: 'failed' },
    { owner: 'unknown', outcome: 'failed' },
  ] as const;
  const outcomeOf = (cdp: FakeCdp, requestId: string) =>
    (cdp.answered('Fetch.continueRequest').includes(requestId) ? 'continued' : cdp.answered('Fetch.failRequest').includes(requestId) ? 'failed' : 'none');

  it.each(cases)('a request whose frame is $owner, paused before the seal, is $outcome', async ({ owner, outcome }) => {
    const lookup = deferred<unknown>();
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.disposeAnswer = never;
    // The frame lookup is still out when the seal comes.
    cdp.targetInfo.set('f1', lookup.promise);
    cdp.emit('Fetch.requestPaused', paused('r1', 'f1'));
    await settle();

    const ending = guard.sealAndEnd(300);
    lookup.resolve(info[owner]);
    await settle();
    expect(outcomeOf(cdp, 'r1')).toBe(outcome);
    await ending;

    expect(cdp.answered('Fetch.continueRequest').length + cdp.answered('Fetch.failRequest').length).toBe(1);
  });

  it.each(cases)('a request whose frame is $owner, paused after the seal, is $outcome', async ({ owner, outcome }) => {
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.disposeAnswer = never;
    cdp.targetInfo.set('f1', Promise.resolve(info[owner]));
    const ending = guard.sealAndEnd(300);
    await settle();
    cdp.emit('Fetch.requestPaused', paused('r1', 'f1'));
    await settle();
    expect(outcomeOf(cdp, 'r1')).toBe(outcome);
    await ending;

    expect(cdp.answered('Fetch.continueRequest').length + cdp.answered('Fetch.failRequest').length).toBe(1);
  });

  it("a hop after the seal goes on when its chain is another context's and is failed when it is this session's", async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.disposeAnswer = never;
    cdp.targetInfo.set('f-foreign', Promise.resolve(info.foreign));
    cdp.targetInfo.set('f-ours', Promise.resolve(info.ours));
    cdp.emit('Fetch.requestPaused', paused('first-theirs', 'f-foreign', { networkId: 'chain-theirs' }));
    cdp.emit('Fetch.requestPaused', paused('first-ours', 'f-ours', { networkId: 'chain-ours' }));
    await settle();
    expect(cdp.answered('Fetch.continueRequest').sort()).toEqual(['first-ours', 'first-theirs']);

    const ending = guard.sealAndEnd(300);
    // Hops whose frame is no target any more: only the chain tells whose they are.
    cdp.emit('Fetch.requestPaused', paused('hop-theirs', 'f-gone', { networkId: 'chain-theirs', redirectedRequestId: 'first-theirs' }));
    cdp.emit('Fetch.requestPaused', paused('hop-ours', 'f-gone', { networkId: 'chain-ours', redirectedRequestId: 'first-ours' }));
    await settle();
    await ending;

    expect(cdp.answered('Fetch.continueRequest').sort()).toEqual(['first-ours', 'first-theirs', 'hop-theirs']);
    expect(cdp.answered('Fetch.failRequest')).toEqual(['hop-ours']);
  });

  it('a request whose owner lookup fails is failed', async () => {
    const { cdp, guard } = await guardOn(true, async () => true, { pagesThrow: true });
    cdp.disposeAnswer = never;
    const ending = guard.sealAndEnd(300);
    await settle();
    cdp.emit('Fetch.requestPaused', paused('r1', 'f-nowhere'));
    await settle();
    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1']);
    await ending;

    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });

  it('a request whose owner lookup has not answered by the deadline is failed before Fetch.disable, held or paused after the seal', async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.disposeAnswer = never;
    cdp.targetInfo.set('f-silent', never());
    cdp.emit('Fetch.requestPaused', paused('r1', 'f-silent'));
    await settle();

    const ending = guard.sealAndEnd(200);
    await settle();
    cdp.emit('Fetch.requestPaused', paused('r2', 'f-silent'));
    await ending;

    expect(cdp.answered('Fetch.failRequest').sort()).toEqual(['r1', 'r2']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
    expect(cdp.answerAt('r1')).toBeLessThan(cdp.at('Fetch.disable'));
    expect(cdp.answerAt('r2')).toBeLessThan(cdp.at('Fetch.disable'));
  });

  it("a held request of this session whose owner is found during the ending is failed before Fetch.disable", async () => {
    const lookup = deferred<unknown>();
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.disposeAnswer = () => Promise.reject(new Error('Failed to find context'));
    cdp.targetInfo.set('f1', lookup.promise);
    cdp.emit('Fetch.requestPaused', paused('r1', 'f1'));
    await settle();

    const ending = guard.sealAndEnd(1000);
    await wait(50);
    lookup.resolve(info.ours);
    await ending;

    expect(cdp.answered('Fetch.failRequest')).toEqual(['r1']);
    expect(cdp.answerAt('r1')).toBeLessThan(cdp.at('Fetch.disable'));
  });

  it('a first URL with no known chain, paused once interception is being turned off, is failed', async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.disposeAnswer = () => Promise.reject(new Error('Failed to find context'));
    await guard.sealAndEnd(300);
    cdp.emit('Fetch.requestPaused', paused('late', 'f-unknown'));
    await settle();

    expect(cdp.answered('Fetch.failRequest')).toEqual(['late']);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });
});

describe('the guard ending for a context that did not close (shared browser)', () => {
  /** Target discovery: this session's page and worker, and another context's page. */
  const discover = (cdp: FakeCdp) => {
    cdp.emit('Target.targetCreated', { targetInfo: { targetId: 'page-ours', type: 'page', browserContextId: 'ours' } });
    cdp.emit('Target.targetCreated', { targetInfo: { targetId: 'worker-ours', type: 'service_worker', browserContextId: 'ours' } });
    cdp.emit('Target.targetCreated', { targetInfo: { targetId: 'page-theirs', type: 'page', browserContextId: 'theirs' } });
  };

  it('confirmed: the context is disposed before Fetch is turned off and the guard detaches; no page is closed', async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    discover(cdp);
    expect(await guard.sealAndEnd(1000)).toBe(true);

    const dispose = cdp.sent.find((s) => s.method === 'Target.disposeBrowserContext');
    expect(dispose?.params).toEqual({ browserContextId: 'ours' });
    expect(cdp.at('Target.disposeBrowserContext')).toBeLessThan(cdp.at('Fetch.disable'));
    expect(cdp.closed()).toEqual([]);
    expect(cdp.detached).toBe(true);
  });

  it("refused: not confirmed; this session's pages are closed after the dispose and before Fetch.disable, and the guard detaches", async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    discover(cdp);
    cdp.disposeAnswer = () => Promise.reject(new Error('Failed to find context'));
    expect(await guard.sealAndEnd(1000)).toBe(false);

    expect(cdp.closed()).toEqual(['page-ours']);
    expect(cdp.at('Target.disposeBrowserContext')).toBeLessThan(cdp.at('Target.closeTarget'));
    expect(cdp.at('Target.closeTarget')).toBeLessThan(cdp.at('Fetch.disable'));
    expect(cdp.detached).toBe(true);
  });

  it("no answer: given up at the deadline, not confirmed; this session's pages are closed before Fetch.disable", async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    discover(cdp);
    cdp.disposeAnswer = never;
    expect(await guard.sealAndEnd(100)).toBe(false);

    expect(cdp.closed()).toEqual(['page-ours']);
    expect(cdp.at('Target.closeTarget')).toBeLessThan(cdp.at('Fetch.disable'));
    expect(cdp.detached).toBe(true);
  });

  it('a guard that never learned its context sends no dispose and closes no page, is not confirmed, and ends all the same', async () => {
    const { cdp, guard } = await guardOn(true, async () => true, { adopt: false });
    discover(cdp);
    expect(await guard.sealAndEnd(1000)).toBe(false);

    expect(cdp.at('Target.disposeBrowserContext')).toBe(-1);
    expect(cdp.closed()).toEqual([]);
    expect(cdp.at('Fetch.disable')).toBeGreaterThanOrEqual(0);
    expect(cdp.detached).toBe(true);
  });

  it('Fetch.disable is sent by the deadline: a dispose that never answers, lookups that hang, slow replies and a new request every 100 ms', async () => {
    const { cdp, guard } = await guardOn(true, async () => true);
    discover(cdp);
    cdp.disposeAnswer = never;
    cdp.replyMs = 400;
    cdp.targetInfo.set('f-silent', never());
    for (let i = 0; i < 5; i++) cdp.emit('Fetch.requestPaused', paused(`held-${i}`, 'f-silent'));
    await settle();
    const start = Date.now() - cdp.t0;
    let n = 0;
    const flood = setInterval(() => cdp.emit('Fetch.requestPaused', paused(`new-${n++}`, 'f-silent')), 100);
    try {
      void guard.sealAndEnd(500);
      await wait(800);
    } finally {
      clearInterval(flood);
    }

    const disable = cdp.sent.find((s) => s.method === 'Fetch.disable');
    expect(disable).toBeDefined();
    expect(disable!.ms - start).toBeLessThan(600);
    // Every request paused before it was answered before it, and failed (unsure).
    const before = cdp.sent.slice(0, cdp.at('Fetch.disable'));
    const paused0 = [...Array(5).keys()].map((i) => `held-${i}`);
    for (const id of paused0) expect(before.some((s) => s.method === 'Fetch.failRequest' && s.params?.requestId === id)).toBe(true);
    expect(cdp.answered('Fetch.continueRequest')).toEqual([]);
  });

  it('confirmed: a held first URL nobody can tie to a session then goes on, and a held hop of this session is failed', async () => {
    const disposed = deferred<unknown>();
    const { cdp, guard } = await guardOn(true, async () => true);
    cdp.disposeAnswer = () => disposed.promise;
    cdp.targetInfo.set('f-ours', Promise.resolve(info.ours));
    cdp.emit('Fetch.requestPaused', paused('first-ours', 'f-ours', { networkId: 'chain-ours' }));
    await settle();
    // Another context's same-process frame: no target, found in none of this session's frame trees; its lookup hangs.
    cdp.targetInfo.set('f-same-process', never());
    const ending = guard.sealAndEnd(1000);
    await settle();
    cdp.emit('Fetch.requestPaused', paused('theirs', 'f-same-process'));
    cdp.emit('Fetch.requestPaused', paused('hop-ours', 'f-same-process', { networkId: 'chain-ours', redirectedRequestId: 'first-ours' }));
    await settle();
    expect(cdp.answered('Fetch.failRequest')).toEqual(['hop-ours']);
    disposed.resolve({});

    expect(await ending).toBe(true);
    expect(cdp.answered('Fetch.continueRequest')).toEqual(['first-ours', 'theirs']);
    expect(cdp.answerAt('theirs')).toBeLessThan(cdp.at('Fetch.disable'));
  });

  it('a lookup that comes back after the guard ended opens no page session, and one opened after the end is detached', async () => {
    const lateTarget = deferred<unknown>();
    const lateSession = deferred<unknown>();
    const detachedLate: string[] = [];
    const { cdp, guard, lookupSessions } = await guardOn(true, async () => true, {
      pages: [fakePage()],
      pageSession: () => lateSession.promise,
    });
    cdp.disposeAnswer = () => Promise.reject(new Error('Failed to find context'));
    // r1: its frame lookup is still out at the end. r2: its page session is still being opened at the end.
    cdp.targetInfo.set('f-late', lateTarget.promise);
    cdp.emit('Fetch.requestPaused', paused('r1', 'f-late'));
    cdp.emit('Fetch.requestPaused', paused('r2', 'f-same-process'));
    await settle();
    expect(lookupSessions.length).toBe(1);

    expect(await guard.sealAndEnd(100)).toBe(false);
    lateSession.resolve({ send: never, detach: async () => { detachedLate.push('r2'); } });
    lateTarget.resolve(info.unknown);
    await wait(20);

    expect(lookupSessions.length).toBe(1);
    expect(detachedLate).toEqual(['r2']);
    expect(cdp.answered('Fetch.failRequest').sort()).toEqual(['r1', 'r2']);
  });
});
