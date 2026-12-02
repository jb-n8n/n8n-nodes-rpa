import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { documentLoaded, evaluateWhileOpen } from '../src/steps/page-evaluate.js';

/**
 * A page whose evaluate never settles, as Playwright's page.evaluate does when the page closes while the main frame is
 * between two documents (a sign-in form posted, then the run cancelled): it waits for the next document forever.
 */
type FakePage = Page & { shut(): void; listenerCount(event: string): number };
function stuckPage(): FakePage {
  const events = new EventEmitter();
  let closed = false;
  return Object.assign(events, {
    isClosed: () => closed,
    evaluate: () => new Promise(() => undefined),
    shut() { closed = true; events.emit('close'); },
  }) as unknown as FakePage;
}

describe('evaluateWhileOpen', () => {
  it('settles when the page closes while the evaluate waits for a document', async () => {
    const page = stuckPage();
    const pending = evaluateWhileOpen(page, (p) => p.evaluate(() => document.readyState));
    page.shut();
    await expect(pending).rejects.toThrow('the page was closed');
    expect(page.listenerCount('close')).toBe(0);
  });
  it('refuses at once on a page that is already closed, and passes a result through', async () => {
    const page = stuckPage();
    page.shut();
    await expect(evaluateWhileOpen(page, (p) => p.evaluate(() => 1))).rejects.toThrow('the page was closed');
    const open = Object.assign(new EventEmitter(), { isClosed: () => false, evaluate: async () => 42 }) as unknown as Page & EventEmitter;
    await expect(evaluateWhileOpen(open, (p) => p.evaluate(() => 42))).resolves.toBe(42);
    expect(open.listenerCount('close')).toBe(0);
  });
  it('documentLoaded answers false, never hangs, when the page closes mid-navigation', async () => {
    const page = stuckPage();
    const loaded = documentLoaded(page);
    page.shut();
    await expect(loaded).resolves.toBe(false);
  });
});
