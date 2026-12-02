import type { BrowserContext, Locator as PwLocator, Request } from 'playwright-core';
import { describeForUser, formPostsElsewhere, locatorNotFound, notHttp, offListSite, PASSWORD_FILL_REFUSED, PASSWORD_FILL_REFUSED_STEPS, secretFillValue, UNSIGNED_SECRET_FILL, valueNotTaken } from '../../messages.js';
import { renderVars, SECRET_FILL_VALUE } from '../../secrets/render.js';
import { renderSecretValue } from '../../secrets/secret-fills.js';
import type { Locator, RunState, Step } from '../../types.js';
import { ControlNotFound, PolicyError } from '../errors.js';
import { formTarget as formTargetInPage, type FormTarget } from '../form-target.js';
import { build, resolveUnique } from '../locator.js';
import { typeSecret } from '../secret-target.js';
import { shownUrl } from '../urls.js';
import { poll, sleep } from '../poll.js';
import { settle, type Handler, type StepContext } from '../run.js';
import { registerHandlers } from './index.js';

type S<K extends string> = Extract<Step, Record<K, unknown>>;

/** Network quiet that ends the write window: nothing in flight for this long. */
const QUIET_MS = 500;
/** The longest wait for quiet after a step, whatever its timeout: a page that polls never goes quiet. */
export const QUIET_CAP_MS = 2000;
/** A request open this long is long-lived (a long poll, a stream): the wait for quiet no longer counts it. */
const LONG_LIVED_MS = 2000;
/** Requests that stay open by design: never waited for. */
const STREAMS = new Set(['eventsource', 'websocket']);

/**
 * Requests of a browser context from now on.
 *
 * `quiet` (the wait after a step of the import's test run) resolves once nothing started since then is still in flight
 * and nothing changed for QUIET_MS, when the context closes (cancel, budget, disconnect), or after timeoutMs capped at
 * QUIET_CAP_MS, whichever comes first. An event stream, a WebSocket, and a request open longer than LONG_LIVED_MS are
 * not waited for. A navigation stays in flight until its document arrives, so this also covers "waits for the next page
 * load" (up to the cap).
 *
 * `settled` (the end of a signed step's allowed-request window) is the window's own wait, never shortened by that cap:
 * every request started since then counts, however long it is open, and it resolves once none is in flight and nothing
 * changed for QUIET_MS, when the context closes, or after timeoutMs (the step's timeout). So a follow-up post the page
 * sends after a slow request of the step (seconds after the click) is still inside the window.
 *
 * A request the click starts reaches the session's route handler while it is in flight, so neither wait can end before
 * the session has decided on it.
 */
export function watchNetwork(context: BrowserContext) {
  /** Every request in flight, with when it started and whether it is a stream. */
  const inFlight = new Map<Request, { at: number; stream: boolean }>();
  /** The last start or end of any request (settled), and of a request that is not a stream (quiet). */
  let lastChange = Date.now();
  let lastCounted = lastChange;
  let closed = false;
  const changed = (stream: boolean) => {
    lastChange = Date.now();
    if (!stream) lastCounted = lastChange;
  };
  const started = (r: Request) => {
    const stream = STREAMS.has(r.resourceType());
    inFlight.set(r, { at: Date.now(), stream });
    changed(stream);
  };
  const ended = (r: Request) => {
    const was = inFlight.get(r);
    if (was && inFlight.delete(r)) changed(was.stream);
  };
  const gone = () => { closed = true; };
  /** Requests still in flight that the quiet wait counts: not a stream, not long-lived yet. */
  const waitingFor = (now: number): number => {
    let n = 0;
    for (const { at, stream } of inFlight.values()) if (!stream && now - at < LONG_LIVED_MS) n++;
    return n;
  };
  context.on('request', started);
  context.on('requestfinished', ended);
  context.on('requestfailed', ended);
  context.on('close', gone);
  const waitUntil = async (until: number, done: (now: number) => boolean) => {
    while (!closed && Date.now() < until) {
      if (done(Date.now())) return;
      await sleep(Math.max(1, Math.min(50, until - Date.now())));
    }
  };
  return {
    async quiet(timeoutMs: number): Promise<void> {
      await waitUntil(Date.now() + Math.min(timeoutMs, QUIET_CAP_MS), (now) => waitingFor(now) === 0 && now - lastCounted >= QUIET_MS);
    },
    async settled(timeoutMs: number): Promise<void> {
      await waitUntil(Date.now() + timeoutMs, (now) => inFlight.size === 0 && now - lastChange >= QUIET_MS);
    },
    stop() {
      context.off('request', started);
      context.off('requestfinished', ended);
      context.off('requestfailed', ended);
      context.off('close', gone);
    },
  };
}

/**
 * Where clicking this element submits its form (steps/form-target.ts: null when it submits nothing, so it is not
 * pre-checked). This is an early, readable refusal only: the session enforces the window hosts on every request
 * whatever this returns.
 */
function formTarget(locator: PwLocator): Promise<FormTarget | null> {
  return locator.evaluate(formTargetInPage, false);
}

/** Fails the step before the click when the form would POST to a host outside the window. */
async function assertFormTarget(ctx: StepContext, locator: PwLocator): Promise<void> {
  const hosts = ctx.policy.writeWindow?.hosts ?? [];
  const target = await formTarget(locator);
  if (!target || target.method !== 'POST') return;
  let host: string;
  let where = '';
  if (URL.canParse(target.action)) {
    const u = new URL(target.action);
    host = u.protocol === 'http:' || u.protocol === 'https:' ? u.host : u.protocol;
    where = shownUrl(target.action);
  } else {
    host = 'an address that is not a URL';
  }
  if (hosts.includes(host)) return;
  // Masked first, then capped: a secret across the cap is never left half visible.
  ctx.violations.push({ kind: 'write', url: ctx.masker.mask(where).slice(0, 300), method: 'POST', fatal: true });
  throw new PolicyError(formPostsElsewhere(ctx.masker.mask(host).slice(0, 300), hosts));
}

/** Opening and closing one of the session's write windows: Fill and Submit's, or a declared step's own (Session.armSubmit). */
export interface WindowGate { open(): void; close(): void }

/**
 * Runs `act` (a click) with `win` open and closes it however that ends; no window, no gate. With `quietMs` the window
 * stays open until network quiet after the click (at most quietMs): requests the click started reach the session's
 * route handler while in flight, so they are decided before the window closes.
 */
export async function withWindow<T>(ctx: StepContext, win: WindowGate | undefined, act: () => Promise<T>, quietMs?: number): Promise<T> {
  const net = quietMs === undefined ? undefined : watchNetwork(ctx.page.context());
  win?.open();
  try {
    const out = await act();
    await net?.quiet(quietMs as number);
    return out;
  } finally {
    win?.close();
    net?.stop();
  }
}

type ClickOptions = { timeout: number; modifiers?: ('Control' | 'Shift' | 'Alt')[] };

/** The submit click with the write window open: check the target, open, click, wait for quiet, always close. */
async function clickInWriteWindow(ctx: StepContext, locator: PwLocator, state: RunState, options: ClickOptions): Promise<void> {
  const win = ctx.writeWindow;
  const { timeout } = options;
  if (!win || !ctx.policy.writeWindow) throw new Error('the write window is not available in this session');
  // Playwright's actionability wait (visible, stable, enabled) happens outside the window: it covers only the real click.
  // The form target is read once the control is actionable, right before the window opens.
  await locator.click({ ...options, trial: true });
  await assertFormTarget(ctx, locator);
  try {
    await withWindow(ctx, win, () => locator.click(options), timeout);
  } finally {
    if (win.posts.length > 0) state.submitted = true;
  }
  await settle(ctx.page);
}

/**
 * Whether the element fill/selectOption actually types into is a password input; with `clear`, a password input found
 * there also loses its value. The control is found the way playwright-core 1.63 retargets for fill and selectOption
 * ('follow-label'): an element that is not a form control, a control role or contenteditable is replaced by its
 * closest button/[role=button]/[role=checkbox]/[role=radio], and then, if still not a control, by the control of its
 * enclosing label. So a locator on a label (`{ text: 'Password' }`, `label[for=pw]`) is checked against the input.
 */
export async function passwordControl(locator: PwLocator, clear: boolean): Promise<boolean> {
  return locator.evaluate((node, wipe) => {
    let el: Element | null = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!el) return false;
    const editable = (e: Element) => e instanceof HTMLElement && e.isContentEditable;
    if (!el.matches('input, textarea, select') && !editable(el)) el = el.closest('button, [role=button], [role=checkbox], [role=radio]') ?? el;
    if (!el.matches('a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=radio]') && !editable(el)) {
      const control = el.closest('label')?.control;
      if (control) el = control;
    }
    if (!(el instanceof HTMLInputElement) || el.type !== 'password') return false;
    if (wipe) el.value = '';
    return true;
  }, clear);
}

/** A step that would type into a password field fails, fatal: the run stops. `message` defaults to fill's refusal. */
export function refusePassword(ctx: StepContext, message = ctx.policy.writeWindow ? PASSWORD_FILL_REFUSED : PASSWORD_FILL_REFUSED_STEPS): never {
  ctx.violations.push({ kind: 'signin', url: ctx.masker.mask(shownUrl(ctx.page.url())).slice(0, 300), fatal: true });
  throw new PolicyError(message);
}

/**
 * fill/select never type into a password input: only signIn types passwords. Checked before
 * typing, and again afterwards, because a field can turn into a password input on focus: then its value is cleared and
 * the step fails the same way. A fill with `secret` skips both checks: it is the one step that may type a password.
 */
async function withoutPasswords(ctx: StepContext, locator: PwLocator, act: () => Promise<unknown>, allowPassword = false): Promise<void> {
  if (allowPassword) return void await act();
  if (await passwordControl(locator, false)) refusePassword(ctx);
  try {
    await act();
  } finally {
    // Also after a failed fill: whatever was typed into a field that is now a password input is wiped, and the refusal wins.
    if (await passwordControl(locator, true).catch(() => false)) refusePassword(ctx);
  }
}

const goto: Handler = async (ctx, step, _state, timeout) => {
  const s = step as S<'goto'>;
  const parsed = new URL(renderVars(s.goto, ctx.vars, ctx.masker), ctx.script.startUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    ctx.violations.push({ kind: 'host', url: ctx.masker.mask(`${parsed.protocol}${parsed.pathname}`).slice(0, 300), fatal: true });
    throw new PolicyError(notHttp(parsed.protocol));
  }
  if (!ctx.policy.navHosts.includes(parsed.host)) {
    ctx.violations.push({ kind: 'host', url: parsed.origin + parsed.pathname, host: parsed.host, fatal: true });
    throw new PolicyError(offListSite(parsed.host, ctx.policy.navHosts));
  }
  const url = parsed.toString();
  const res = await ctx.page.goto(url, { timeout, waitUntil: s.waitUntil ?? 'domcontentloaded' });
  if (res && res.status() >= 500) throw new Error(`HTTP ${res.status()} at ${shownUrl(url)}`);
};

const PLAYWRIGHT_MODIFIERS = { Ctrl: 'Control', Shift: 'Shift', Alt: 'Alt' } as const;

const click: Handler = async (ctx, step, state, timeout) => {
  const s = step as S<'click'>;
  const { locator, candidate } = await resolveUnique(ctx.page, s.click, timeout);
  const options: ClickOptions = { timeout, ...(s.modifiers ? { modifiers: s.modifiers.map((m) => PLAYWRIGHT_MODIFIERS[m]) } : {}) };
  if (ctx.writeStep) {
    await clickInWriteWindow(ctx, locator, state, options);
    return candidate;
  }
  await locator.click(options);
  await settle(ctx.page);
  return candidate;
};

/**
 * The value of a fill with `secret`: only for signed steps, exactly one {{var.name}} template, never a Site Login
 * credential (renderVars refuses it), and added to the run's masker before anything is typed (runSteps already added it
 * at run start: registerSecretFills).
 */
function renderSecretFill(ctx: StepContext, template: string): string {
  if (!ctx.signed) {
    ctx.violations.push({ kind: 'signin', url: ctx.masker.mask(shownUrl(ctx.page.url())).slice(0, 300), fatal: true });
    throw new PolicyError(UNSIGNED_SECRET_FILL);
  }
  const m = SECRET_FILL_VALUE.exec(template);
  if (!m) throw new Error(secretFillValue('fill.value'));
  return renderSecretValue(m[1], template, ctx.vars, ctx.masker);
}

const fill: Handler = async (ctx, step, _state, timeout) => {
  const s = step as S<'fill'>;
  const secret = s.fill.secret === true;
  // Before the page is touched: an unsigned or malformed secret fill never locates its field.
  const value = secret ? renderSecretFill(ctx, s.fill.value) : undefined;
  const { locator, candidate } = await resolveUnique(ctx.page, s.fill.field, timeout);
  // A secret fill types a value of the RPA Secret Variables credential only where its May Be Typed Into allows
  // (typeSecret). A plain fill never types one: renderVars refuses every value the masker holds.
  await withoutPasswords(ctx, locator, () => (value !== undefined ? typeSecret(ctx, locator, value, timeout) : locator.fill(renderVars(s.fill.value, ctx.vars, ctx.masker), { timeout }).catch((err: unknown) => {
    // The field's type refuses the value (Playwright: "Malformed value", for example text in a date field): the step
    // does not fit the field, the page did not change. Said with the field and the value as the step writes them.
    const raw = err instanceof Error ? err.message.split('\n')[0] : String(err);
    if (!/Malformed value/i.test(raw)) throw err;
    throw new Error(valueNotTaken(fieldShown(s.fill.field), JSON.stringify(Array.from(String(s.fill.value)).slice(0, 80).join('')), raw));
  })), secret);
  return candidate;
};

/** A field as a person names it: its accessible name, label, visible text or test id, else its selector; quoted. */
function fieldShown(loc: Locator): string {
  const name = 'role' in loc ? (loc.name ?? loc.role) : 'label' in loc ? loc.label : 'text' in loc ? loc.text : 'testId' in loc ? loc.testId : loc.css;
  return JSON.stringify(Array.from(String(name)).slice(0, 80).join(''));
}

const select: Handler = async (ctx, step, _state, timeout) => {
  const s = step as S<'select'>;
  const { locator, candidate } = await resolveUnique(ctx.page, s.select.field, timeout);
  await withoutPasswords(ctx, locator, () => locator.selectOption(
    Array.isArray(s.select.value) ? s.select.value.map((v) => renderVars(v, ctx.vars, ctx.masker)) : renderVars(s.select.value, ctx.vars, ctx.masker), { timeout },
  ));
  return candidate;
};

const check: Handler = async (ctx, step, _state, timeout) => {
  const s = step as S<'check'>;
  const { locator, candidate } = await resolveUnique(ctx.page, s.check.field, timeout);
  await locator.setChecked(s.check.checked ?? true, { timeout });
  return candidate;
};

const waitFor: Handler = async (ctx, step, _state, timeout) => {
  const w = (step as S<'waitFor'>).waitFor;
  if (w.response) {
    const needle = w.response.urlContains;
    await ctx.page.waitForResponse((r) => r.url().includes(needle), { timeout });
  }
  if (!w.target) return;
  const target = w.target;
  if (w.minCount) {
    const min = w.minCount;
    const ok = await poll(async () => (await build(ctx.page, target).count()) >= min, timeout);
    if (!ok) throw new Error(`waited for at least ${min} matching elements`);
  } else {
    const state = w.state ?? 'visible';
    try {
      await build(ctx.page, target).first().waitFor({ state, timeout });
    } catch (err) {
      // A control that did not show: the same failure as a click's, so the run looks once at what the page shows instead.
      if ((state === 'visible' || state === 'attached') && err instanceof Error && err.name === 'TimeoutError' && !ctx.page.isClosed()) {
        throw new ControlNotFound(locatorNotFound(describeForUser(target), shownUrl(ctx.page.url()), Math.max(1, Math.round(timeout / 1000))), target);
      }
      throw err;
    }
  }
  if (w.hasText) {
    const text = w.hasText;
    // A closed page (cancel, budget, disconnect) ends the wait now instead of polling until the step timeout.
    const read = () => build(ctx.page, target).first().innerText().catch((err: unknown) => {
      if (ctx.page.isClosed()) throw err;
      return '';
    });
    const ok = await poll(async () => ((await read()) || '').includes(text), timeout);
    if (!ok) throw new Error(`waited for text "${text}"`);
  }
};

registerHandlers('browser', { goto, click, fill, select, check, waitFor });
