import { chromium, type Browser } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createMasker } from '../src/secrets/mask.js';
import { installInterrupts } from '../src/steps/interrupts.js';
import { runSteps, type StepContext } from '../src/steps/run.js';

const rejections: unknown[] = [];
const onRejection = (reason: unknown) => { rejections.push(reason); };
afterEach(() => { process.off('unhandledRejection', onRejection); rejections.length = 0; });

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser.close(); });

/** A page an overlay covers whose dismiss button (#overlay-close) never shows. */
const COVERED = '<div id="overlay" style="position:fixed;inset:0;background:#fff">News</div><button id="go">Go</button>';
const NEVER_CLOSES = [{ target: { css: '#overlay' }, click: { css: '#overlay-close' } }];

describe('overlay handlers', () => {
  it('a dismiss click that fails while the page stays open: no unhandled rejection, and the step that timed out names the overlay', async () => {
    process.on('unhandledRejection', onRejection);
    const page = await browser.newPage();
    try {
      await page.setContent(COVERED);
      const interrupts = await installInterrupts(page, NEVER_CLOSES);
      const ctx: StepContext = {
        page, script: { startUrl: 'about:blank', steps: [] }, vars: {}, masker: createMasker([]), violations: [], interrupts,
        policy: { startUrl: 'about:blank', navHosts: [], subresourceHosts: [], login: [], allowedSubmits: [] },
        // Above the handler's own 5 s, so its click fails while the action still waits.
        defaultTimeoutMs: 7000,
      };
      const r = await runSteps(ctx, [{ intent: 'Go', click: { css: '#go' } }]);
      if (r.ok) throw new Error('expected failure');
      expect(r.failure.message).toMatch(/Timeout 7000ms exceeded/);
      expect(r.failure.message).toMatch(/; the overlay css=#overlay was not closed with css=#overlay-close: .*Timeout 5000ms exceeded/);
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      expect(rejections).toEqual([]);
      // Taken once: the next step's failure does not repeat it.
      expect(interrupts.takeDismissFailure()).toBeUndefined();
    } finally {
      await page.close();
    }
  }, 20_000);

  it('a dismiss click that fails because the page closed under it leaves no unhandled rejection behind', async () => {
    process.on('unhandledRejection', onRejection);
    const page = await browser.newPage();
    await page.setContent(COVERED);
    await installInterrupts(page, NEVER_CLOSES);
    const action = page.locator('#go').click({ timeout: 5000 }).catch(() => undefined);
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    await page.close();
    await action;
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    expect(rejections).toEqual([]);
  });

  it('a dismiss that worked leaves nothing to report', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent('<div id="overlay" style="position:fixed;inset:0;background:#fff"><button id="overlay-close" onclick="this.parentElement.remove()">Close</button></div><button id="go">Go</button>');
      const interrupts = await installInterrupts(page, NEVER_CLOSES);
      await page.locator('#go').click({ timeout: 5000 });
      expect(interrupts.takeDismissFailure()).toBeUndefined();
    } finally {
      await page.close();
    }
  });
});
