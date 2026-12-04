import type { Locator as PwLocator, Page } from 'playwright-core';
import type { Interrupt } from '../types.js';
import { build, describeLocator, isVisibleNow } from './locator.js';

/** How long a handler waits for the dismiss control inside the overlay before it looks on the whole page. */
const INSIDE_WAIT_MS = 1000;

/**
 * The dismiss control inside the overlay: the first match of `click` inside `target`, or the overlay itself when the
 * two are the same locator (the agent's dismiss records the control as its own target when it cannot tell the overlay).
 */
function insideOverlay(page: Page, it: Interrupt): PwLocator {
  if (JSON.stringify(it.target) === JSON.stringify(it.click)) return build(page, it.target).first();
  return build(build(page, it.target), it.click).first();
}

/** The warning a step's log carries when a dismiss control was found only outside its overlay. */
const dismissedOutside = (it: Interrupt) =>
  `the overlay ${describeLocator(it.target)} has no ${describeLocator(it.click)} inside it: the first one on the page was clicked; ` +
  'write a target that contains the dismiss control';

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
  /**
   * The warnings (dismissedOutside) of the overlays dismissed with a control outside them since the last call, or
   * undefined; then forgets them. runSteps adds them to the log of the step during which it happened.
   */
  takeDismissWarning(): string | undefined;
}

/** Overlays that may appear before any action (cookie banners, "what's new" modals). Primary locators only. */
export async function installInterrupts(page: Page, interrupts: Interrupt[] = []): Promise<InterruptHandle> {
  const installed: PwLocator[] = [];
  /** The last overlay whose dismiss did not succeed (or is still waiting), for takeDismissFailure. */
  let dismissFailure: string | undefined;
  /** Why each overlay's last dismiss failed: Playwright calls the handler again while the overlay stays. */
  const lastFailure = new Map<Interrupt, string>();
  /** The overlays dismissed with a control outside them, for takeDismissWarning. */
  const outside = new Set<Interrupt>();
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
            // Inside the overlay first, as pause does, so a control of the same name elsewhere is not clicked. The page
            // only when the overlay holds none (a backdrop as target, the control beside it), with a warning on the step.
            const inside = insideOverlay(page, it);
            if (await inside.waitFor({ state: 'attached', timeout: INSIDE_WAIT_MS }).then(() => true, () => false)) {
              await inside.click({ timeout: 5000 });
            } else {
              await build(page, it.click).first().click({ timeout: 5000 });
              outside.add(it);
            }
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
    takeDismissWarning() {
      const note = outside.size ? [...outside].map(dismissedOutside).join('; ') : undefined;
      outside.clear();
      return note;
    },
  };
}
