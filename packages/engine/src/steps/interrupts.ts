import type { Locator as PwLocator, Page } from 'playwright-core';
import type { Interrupt } from '../types.js';
import { build, describeLocator, isVisibleNow } from './locator.js';

/** Lets signIn switch overlay handlers off while credentials are typed. */
export interface InterruptHandle {
  /** Clicks any declared overlay that is visible now (only inside the overlay), then removes the handlers. */
  pause(): Promise<void>;
  /** Re-installs the handlers. Does nothing unless paused. */
  resume(): Promise<void>;
  /**
   * The overlay whose dismiss has not succeeded since the last call, and why (its last failure, or that the click was
   * still waiting), or undefined; then forgets it. runSteps adds it to a step that timed out, so the failure names the overlay.
   */
  takeDismissFailure(): string | undefined;
}

/** Overlays that may appear before any action (cookie banners, "what's new" modals). Primary locators only. */
export async function installInterrupts(page: Page, interrupts: Interrupt[] = []): Promise<InterruptHandle> {
  const installed: PwLocator[] = [];
  /** The last overlay whose dismiss did not succeed (or is still waiting), for takeDismissFailure. */
  let dismissFailure: string | undefined;
  /** Why each overlay's last dismiss failed: Playwright calls the handler again while the overlay stays. */
  const lastFailure = new Map<Interrupt, string>();
  const add = async () => {
    for (const it of interrupts) {
      const target = build(page, it.target);
      await page.addLocatorHandler(
        target,
        async () => {
          const which = `the overlay ${describeLocator(it.target)} was not closed with ${describeLocator(it.click)}`;
          dismissFailure = `${which}: ${lastFailure.get(it) ?? 'the dismiss click was still waiting'}`;
          // Never thrown: Playwright calls the handler without catching, so a failure here (the page closed under it, or
          // a dismiss button that never shows) would be an unhandled rejection in the n8n process. The action that
          // triggered it still waits for the overlay and fails on its own if it stays; the failure is kept for its message.
          try {
            await build(page, it.click).first().click({ timeout: 5000 });
            dismissFailure = undefined;
            lastFailure.delete(it);
          } catch (err) {
            const why = (err instanceof Error ? err.message : String(err)).split('\n')[0];
            lastFailure.set(it, why);
            dismissFailure = `${which}: ${why}`;
          }
        },
        { noWaitAfter: true },
      );
      installed.push(target);
    }
  };
  await add();
  let paused = false;
  return {
    async pause() {
      if (paused) return;
      // Clear what is already showing, clicking only inside the overlay so a first-match click can never hit the login form.
      // Best-effort: a failure here must not leave handlers half-removed, so every step is guarded and `paused` is set regardless.
      for (const it of interrupts) {
        try {
          if (await isVisibleNow(page, it.target)) await build(build(page, it.target), it.click).first().click({ timeout: 5000 });
        } catch { /* keep going */ }
      }
      for (const l of installed.splice(0)) await page.removeLocatorHandler(l).catch(() => undefined);
      paused = true;
    },
    async resume() {
      if (!paused) return;
      paused = false;
      if (!page.isClosed()) await add();
    },
    takeDismissFailure() {
      const note = dismissFailure;
      dismissFailure = undefined;
      return note;
    },
  };
}
