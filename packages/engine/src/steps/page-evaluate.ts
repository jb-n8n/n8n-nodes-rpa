import type { Page } from 'playwright-core';
import { PAGE_CLOSED } from '../messages.js';

/**
 * Runs `evaluate` (an evaluate on `page` or one of its frames) and settles once the page closes. Playwright's
 * page.evaluate, frame.evaluate and frame.evaluateHandle have no timeout, and one sent while the frame is between two
 * documents (right after a form was posted, or a click that navigates) waits for the next document. When the page closes
 * in that gap (a cancelled run, the run's time budget, a lost browser) the evaluate never settles, so the step waiting on
 * it, and the run, would never end.
 *
 * Covered: every page-level and frame-level evaluate in the engine goes through here, except two that are bounded by a
 * timer of their own; test/page-evaluate.test.ts reads the sources and holds that list. Not covered: evaluates on a
 * locator or an element handle. They run on an element that was already found, in a document that exists, and reject
 * when that document or the context goes away.
 */
export function evaluateWhileOpen<R>(page: Page, evaluate: (page: Page) => Promise<R>): Promise<R> {
  if (page.isClosed()) return Promise.reject(new Error(PAGE_CLOSED));
  let onClose: (() => void) | undefined;
  const closed = new Promise<never>((_, reject) => {
    onClose = () => reject(new Error(PAGE_CLOSED));
    page.once('close', onClose);
  });
  // Started inside the chain, so a callback that throws at once still removes the listener.
  return Promise.race([Promise.resolve().then(() => evaluate(page)), closed]).finally(() => {
    if (onClose) page.off('close', onClose);
  });
}

/** Whether the page's document has finished parsing; false when it cannot be read (between documents, or closed). */
export const documentLoaded = (page: Page): Promise<boolean> =>
  evaluateWhileOpen(page, (p) => p.evaluate(() => document.readyState !== 'loading')).catch(() => false);

/** The page's visible text (document.body.innerText; '' without a body). Rejects as evaluateWhileOpen does. */
export const pageText = (page: Page): Promise<string> =>
  evaluateWhileOpen(page, (p) => p.evaluate(() => document.body?.innerText ?? ''));
