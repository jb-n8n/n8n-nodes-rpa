import { chromium } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import { installInterrupts } from '../src/steps/interrupts.js';

const rejections: unknown[] = [];
const onRejection = (reason: unknown) => { rejections.push(reason); };
afterEach(() => { process.off('unhandledRejection', onRejection); rejections.length = 0; });

describe('overlay handlers', () => {
  it('a handler whose dismiss click fails (the page closed meanwhile) leaves no unhandled rejection behind', async () => {
    process.on('unhandledRejection', onRejection);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<div id="overlay" style="position:fixed;inset:0;background:#fff">News</div><button id="go">Go</button>');
      // The dismiss button never shows: the handler's click waits for it until the page closes under it.
      await installInterrupts(page, [{ target: { css: '#overlay' }, click: { css: '#overlay-close' } }]);
      const action = page.locator('#go').click({ timeout: 5000 }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500));
      await page.close();
      await action;
      await new Promise((r) => setTimeout(r, 200));
      expect(rejections).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});
