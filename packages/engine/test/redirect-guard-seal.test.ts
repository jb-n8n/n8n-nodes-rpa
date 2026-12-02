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
  send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, params });
    if (method === 'Target.getTargetInfo') {
      return this.targetInfo.get(String(params?.targetId)) ?? Promise.reject(new Error('no such target'));
    }
    return Promise.resolve({});
  }
  detach(): Promise<void> {
    this.detached = true;
    return Promise.resolve();
  }
  methods(): string[] {
    return this.sent.map((s) => s.method);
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

const paused = (requestId: string, frameId: string) => ({
  requestId, frameId, networkId: `n-${requestId}`, resourceType: 'Document',
  request: { url: 'https://portal.test/next', method: 'GET' },
});

async function guardOn(shared: boolean, onPolicy: () => Promise<boolean>) {
  const cdp = new FakeCdp();
  const browser = { newBrowserCDPSession: async () => cdp } as unknown as Browser;
  // The page session adopt() opens to learn which browser context is this session's.
  const pageSession = { send: async () => ({ targetInfo: { browserContextId: 'ours' } }), detach: async () => undefined };
  const context = { pages: () => [], newCDPSession: async () => pageSession } as unknown as BrowserContext;
  const guard = await startRedirectGuard(browser, context, {
    shared, onPolicy, decide: async () => 'continue', closed: () => false, onLost: () => undefined,
  });
  await guard.adopt({} as never);
  return { cdp, guard };
}

describe('the guard sealed, for a context that did not close', () => {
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

  it('shared browser: a first URL nobody can tie to a session, paused before or after the seal, is failed, never let go', async () => {
    const lookup = deferred<unknown>();
    const { cdp, guard } = await guardOn(true, async () => true);
    // Its frame lookup is still out when the seal comes; it then finds the frame is no target (unattributed).
    cdp.targetInfo.set('f-unknown', lookup.promise);
    cdp.emit('Fetch.requestPaused', paused('r1', 'f-unknown'));
    await settle();

    await guard.seal();
    lookup.resolve({ targetInfo: undefined });
    await settle();
    cdp.emit('Fetch.requestPaused', paused('r2', 'f-other'));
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
