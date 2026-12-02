import type { Page } from 'playwright-core';

const PAGE_CLOSED = 'the page was closed';

/**
 * Runs `evaluate` (a page.evaluate on `page`) and settles once the page closes. Playwright's page.evaluate has no timeout,
 * and one sent while the main frame is between two documents (right after a form was posted, or a click that navigates)
 * waits for the next document. When the page closes in that gap (a cancelled run, the run's time budget, a lost browser)
 * the evaluate never settles, so the step waiting on it, and the run, would never end. Every page.evaluate in the engine
 * goes through here.
 */
export function evaluateWhileOpen<R>(page: Page, evaluate: (page: Page) => Promise<R>): Promise<R> {
  if (page.isClosed()) return Promise.reject(new Error(PAGE_CLOSED));
  let onClose: (() => void) | undefined;
  const closed = new Promise<never>((_, reject) => {
    onClose = () => reject(new Error(PAGE_CLOSED));
    page.once('close', onClose);
  });
  return Promise.race([evaluate(page), closed]).finally(() => {
    if (onClose) page.off('close', onClose);
  });
}

/** Whether the page's document has finished parsing; false when it cannot be read (between documents, or closed). */
export const documentLoaded = (page: Page): Promise<boolean> =>
  evaluateWhileOpen(page, (p) => p.evaluate(() => document.readyState !== 'loading')).catch(() => false);
