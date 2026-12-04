import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createMasker } from '../src/secrets/mask.js';
import { installInterrupts } from '../src/steps/interrupts.js';
import { runSteps, type StepContext } from '../src/steps/run.js';
import type { Interrupt } from '../src/types.js';

const rejections: unknown[] = [];
const CLOSE = { role: 'button', name: 'Close' };

/** A step context over `page` with these overlay handlers installed. */
async function withHandlers(page: Page, interrupts: Interrupt[]): Promise<StepContext> {
  return {
    page, script: { startUrl: 'about:blank', steps: [] }, vars: {}, masker: createMasker([]), violations: [], interrupts: await installInterrupts(page, interrupts),
    policy: { startUrl: 'about:blank', navHosts: [], subresourceHosts: [], login: [], allowedSubmits: [] },
    defaultTimeoutMs: 8000,
  };
}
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
        // Above the handler's own 1 s look inside the overlay and its 5 s click, so its click fails while the action still waits.
        defaultTimeoutMs: 8000,
      };
      const r = await runSteps(ctx, [{ intent: 'Go', click: { css: '#go' } }]);
      if (r.ok) throw new Error('expected failure');
      expect(r.failure.message).toMatch(/Timeout 8000ms exceeded/);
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

  it('clicks the dismiss control inside the overlay, never a control of the same name that comes first on the page', async () => {
    const page = await browser.newPage();
    try {
      // The decoy comes first in the document and is not covered: a click on the first match anywhere would hit it.
      await page.setContent(
        '<button id="decoy" onclick="window.decoyClicks = (window.decoyClicks || 0) + 1">Close</button><button id="go">Go</button>'
        + '<div id="banner" style="position:fixed;left:0;right:0;bottom:0;height:80px;background:#fff">Cookies <button onclick="this.parentElement.remove()">Close</button></div>',
      );
      const ctx = await withHandlers(page, [{ target: { css: '#banner' }, click: CLOSE }]);
      const r = await runSteps(ctx, [{ intent: 'Go', click: { css: '#go' } }]);
      expect(r.ok).toBe(true);
      expect(await page.evaluate(() => (window as unknown as { decoyClicks?: number }).decoyClicks ?? 0)).toBe(0);
      expect(await page.locator('#banner').count()).toBe(0);
      expect(r.state.log[0]).not.toHaveProperty('note');
    } finally {
      await page.close();
    }
  }, 20_000);

  it('a dismiss control outside its overlay (a backdrop as target) is clicked on the page, with a warning on the step', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(
        '<div id="backdrop" style="position:fixed;inset:0;background:rgba(0,0,0,.5)"></div>'
        + '<button id="dismiss" style="position:fixed;top:10px;right:10px;z-index:2" onclick="document.getElementById(\'backdrop\').remove(); this.remove()">Close</button>'
        + '<button id="go">Go</button><button id="next">Next</button>',
      );
      const ctx = await withHandlers(page, [{ target: { css: '#backdrop' }, click: CLOSE }]);
      const r = await runSteps(ctx, [{ intent: 'Go', click: { css: '#go' } }, { intent: 'Next', click: { css: '#next' } }]);
      expect(r.ok).toBe(true);
      expect(await page.locator('#backdrop').count()).toBe(0);
      expect(r.state.log[0].note).toBe(
        'the overlay css=#backdrop has no role=button[name="Close"] inside it: the first one on the page was clicked; write a target that contains the dismiss control',
      );
      // The step during which it happened, and no other.
      expect(r.state.log[1]).not.toHaveProperty('note');
    } finally {
      await page.close();
    }
  }, 20_000);

  it('a handler whose target is its dismiss control (what AI repair records when it cannot tell the overlay) clicks it without a warning', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(
        '<button id="go">Go</button><div id="banner" style="position:fixed;left:0;right:0;bottom:0;height:80px;background:#fff">'
        + '<button onclick="this.parentElement.remove()">Close</button></div>',
      );
      const ctx = await withHandlers(page, [{ target: CLOSE, click: CLOSE }]);
      const r = await runSteps(ctx, [{ intent: 'Go', click: { css: '#go' } }]);
      expect(r.ok).toBe(true);
      expect(await page.locator('#banner').count()).toBe(0);
      expect(r.state.log[0]).not.toHaveProperty('note');
    } finally {
      await page.close();
    }
  }, 20_000);
});
