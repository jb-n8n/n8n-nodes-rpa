import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { PAGE_CLOSED } from '../src/messages.js';
import { documentLoaded, evaluateWhileOpen, pageText } from '../src/steps/page-evaluate.js';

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
    await expect(pending).rejects.toThrow(PAGE_CLOSED);
    expect(page.listenerCount('close')).toBe(0);
  });
  it('refuses at once on a page that is already closed, and passes a result through', async () => {
    const page = stuckPage();
    page.shut();
    await expect(evaluateWhileOpen(page, (p) => p.evaluate(() => 1))).rejects.toThrow(PAGE_CLOSED);
    const open = Object.assign(new EventEmitter(), { isClosed: () => false, evaluate: async () => 42 }) as unknown as Page & EventEmitter;
    await expect(evaluateWhileOpen(open, (p) => p.evaluate(() => 42))).resolves.toBe(42);
    expect(open.listenerCount('close')).toBe(0);
  });
  it('documentLoaded answers false, and pageText rejects, never hang, when the page closes mid-navigation', async () => {
    const page = stuckPage();
    const loaded = documentLoaded(page);
    const text = pageText(page);
    page.shut();
    await expect(loaded).resolves.toBe(false);
    await expect(text).rejects.toThrow(PAGE_CLOSED);
  });
  it('a callback that throws at once: the error comes back as a rejection, no close listener is left, nothing is unhandled', async () => {
    const page = stuckPage();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(evaluateWhileOpen(page, () => { throw new Error('built wrong'); })).rejects.toThrow('built wrong');
      expect(page.listenerCount('close')).toBe(0);
      page.shut();
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

/**
 * Page-level and frame-level evaluates that do not go through evaluateWhileOpen, each with why it cannot hang. Element and
 * locator evaluates are not listed: they run on an element already found and reject when its document goes away.
 */
const ALLOWED: Record<string, { call: string; why: string }[]> = {
  'steps/page-offers.ts': [{ call: 'page.evaluate(readControls', why: 'raced against its own LOOK_MS timer' }],
  'steps/handlers/capture.ts': [{ call: 'frame.evaluate(documentShows)', why: "inside withTimeout, bounded by the step's timeout" }],
};

describe('every page-level evaluate in the engine can end', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => join(src, f));
  // A call on a page (page, this.page, ctx.page, the wrapper's p) or a frame (frame, current, mainFrame()).
  const CALL = /\b(?:page|this\.page|ctx\.page|p|frame|current|mainFrame\(\))\.(?:evaluate|evaluateHandle)\(/g;

  it('goes through evaluateWhileOpen, or is on the short list of calls bounded by a timer of their own', () => {
    const outside: string[] = [];
    for (const file of files) {
      const name = relative(src, file);
      if (name === 'steps/page-evaluate.ts') continue;
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        for (const m of line.matchAll(CALL)) {
          if (line.includes('evaluateWhileOpen(')) continue;
          if (ALLOWED[name]?.some((a) => line.slice(m.index).startsWith(a.call))) continue;
          outside.push(`${name}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(outside).toEqual([]);
  });
  it('the short list names calls that still exist', () => {
    for (const [name, calls] of Object.entries(ALLOWED)) {
      const text = readFileSync(join(src, name), 'utf8');
      for (const c of calls) expect(text, `${name}: ${c.call} (${c.why})`).toContain(c.call);
    }
  });
});
