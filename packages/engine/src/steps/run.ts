import type { Page } from 'playwright-core';
import type { AllowedSubmit, WriteWindow } from '../browser/session.js';
import { maskClipped, type Masker } from '../secrets/mask.js';
import type {
  CodeProvider, DesktopStep, Locator, PortalPolicy, PortalSecrets, RunState, Script, Step, StepLogEntry, StepsResult, StepWhen, Violation,
} from '../types.js';
import { withRowCondition } from '../desktop/rows.js';
import type { InterruptHandle } from './interrupts.js';
import { HANDLERS, type AnyVerb } from './handlers/index.js';
import { desktopVerbOf, groupValue, verbOf } from './parse.js';
import { renderLocators } from './render-locators.js';
import { registerSecretFills } from '../secrets/secret-fills.js';
import { renderVars } from '../secrets/render.js';
import type { SecretTypingLimit } from '../secrets/secret-targets.js';
import { ControlNotFound, PolicyError } from './errors.js';
import { shownMessage } from './urls.js';
import { BLOCKED_STOP, groupSkipped, networkSentence, signedStepMessage } from '../messages.js';
import { allowedRequestsOf } from '../policy/submits.js';
import { surfaceOf } from '../surface/browser.js';
import type { Surface } from '../surface/surface.js';

/**
 * What a step handler works with. `page` may be replaced (popup). `violations` is the session's live list:
 * handlers push policy refusals here, and any fatal entry stops the run. Secrets are only for signIn.
 */
export interface StepContext {
  page: Page;
  /** What the runner drives. Absent: the browser surface over `page` (surfaceOf), which follows a page a popup step replaced. */
  surface?: Surface;
  script: Script;
  policy: PortalPolicy;
  /** Site Login secrets, only for signIn; absent without a Site Login. */
  secrets?: PortalSecrets;
  /** Supplies the one-time code for a signIn whose totp.source is 'workflow'; absent: such a signIn fails (auth_blocked). */
  codeProvider?: CodeProvider;
  /** How long signIn waits for codeProvider, in ms. Default DEFAULT_CODE_TIMEOUT_MS (120 s). */
  codeTimeoutMs?: number;
  /** True when the trust gate verified a signature for these steps (script lane); only then does a fill with `secret` type. */
  signed?: boolean;
  /**
   * The RPA Secret Variables credential's May Be Typed Into for a browser run (secretTypingLimit): a step that types one
   * of its values checks the page's and the field's frame's host first (steps/secret-target.ts). Absent: no limit.
   */
  secretTyping?: SecretTypingLimit;
  vars: Record<string, string>;
  masker: Masker;
  defaultTimeoutMs: number;
  violations: Violation[];
  /** Overlay handlers of the current page; signIn pauses them while typing credentials. */
  interrupts?: InterruptHandle;
  /** Text That Means No Results (case-insensitive regex): extract stops waiting for rows once the scope shows it. */
  emptyPattern?: string;
  /** Index of the top-level step being run (runSteps sets it; nested paginate steps keep their parent's). Binary names use it. */
  stepIndex?: number;
  /** The top-level step being run (set with stepIndex): a handler compares it with its own step to know it is not nested. */
  topStep?: Step;
  /** True only while runSteps runs the top-level step at policy.writeWindow.step (set and cleared by runSteps). */
  writeStep?: boolean;
  /** The session's Fill and Submit window (Session.writeWindow), when the policy has one. */
  writeWindow?: WriteWindow;
  /**
   * Session.armSubmit: the submit and download handlers open a window for their own declared target around their
   * click; an allowed submission is admitted only through such a window (at most 3). Absent: none is ever admitted.
   */
  armSubmit?: (target: AllowedSubmit | null) => void;
  /**
   * Session.armAllow: runSteps opens the window of a top-level step's signed `allow` entries around the step, until the
   * network is quiet after it. Absent: such a write is never admitted.
   */
  armAllow?: (targets: readonly AllowedSubmit[] | null) => WriteWindow | null;
  /** Session.noteStep: told the index of each top-level step as it starts (the import's test run attributes writes to it). */
  noteStep?: (index: number) => void;
  /** Called around each top-level step that runs (Session.stepHooks): named trace groups, and a marker for live views over CDP. */
  stepHooks?: StepHooks;
}
const HOOK_LABEL_MAX = 160;
/** Never throws into the step: a failed hook does not fail the run. Labels are masked and clipped to HOOK_LABEL_MAX. */
export interface StepHooks {
  start(page: Page, label: string): Promise<void>;
  end(page: Page, ok: boolean, label: string): Promise<void>;
}
export type Handler = (ctx: StepContext, step: Step, state: RunState, timeoutMs: number) => Promise<number | void>;

export function newRunState(): RunState {
  return { rows: [], evidence: [], downloads: [], outputs: [], detected: {}, lastCheckpoint: -1, log: [], credentialsSubmitted: false, submitClicked: false, extractRan: false, attributeFields: [], submitted: false };
}

export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => undefined);
}

/**
 * Playwright names what took a click on a later line of its call log ("<div id="menu" class="open">…</div> intercepts
 * pointer events"); the first line only says it timed out. Keep the tag and id: an open menu or a banner over the control is
 * something to close. The call log is not an API: the agent-tools tests pin this against the bundled Playwright.
 */
function coverHint(raw: string): string {
  if (!raw.includes('intercepts pointer events')) return '';
  const cover = /<([a-z][a-z0-9-]{0,20})\b([^>]*)>[^\n]*intercepts pointer events/i.exec(raw);
  if (!cover) return '';
  const id = /(?:^|\s)id="([\w-]{1,40})"/.exec(cover[2])?.[1];
  return `: another element covers it (${cover[1].toLowerCase()}${id ? `#${id}` : ''}); close or move it first`;
}

/** The single choke point for step failure messages: first line, URLs shown without query string, masked, capped. */
function messageOf(err: unknown, masker: Masker): string {
  const raw = err instanceof Error ? err.message : String(err);
  return shownMessage(networkSentence(raw.split('\n')[0]) + coverHint(raw), masker).slice(0, 500);
}

/**
 * A step that timed out while an overlay's dismiss had failed (interrupts.ts): the message names the overlay, which
 * Playwright's own timeout message does not.
 */
function withDismissNote(message: string, err: unknown, ctx: StepContext): string {
  const note = ctx.interrupts?.takeDismissFailure();
  const timedOut = err instanceof Error && (err.name === 'TimeoutError' || /\bTimeout \d+ms exceeded\b/.test(err.message));
  if (!note || !timedOut) return message;
  return `${message}; ${shownMessage(note, ctx.masker)}`.slice(0, 500);
}

/** A locator with every text in it masked (kind, name, frame, within, fallbacks). */
function maskedLocator(loc: Locator, masker: Masker): Locator {
  const walk = (v: unknown): unknown =>
    typeof v === 'string' ? masker.mask(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(loc) as Locator;
}

/** A readTable step's note when the runner returned cells empty: which columns (from 0), never a value. */
function hiddenColumnsNote(columns: readonly number[]): string {
  return `hiddenColumns ${columns.join(', ')}: cells of password or credential-like fields there came back empty`;
}

/** The log entry's `output` for a step that produced one: read values, or the binary name (never the bytes). */
function logOutput(state: RunState, verb: AnyVerb, outputsBefore: number, downloadsBefore: number): StepLogEntry['output'] | undefined {
  // A desktop expectFile returns its file the way a download does.
  if ((verb === 'download' || verb === 'expectFile') && state.downloads.length > downloadsBefore) return { binary: state.downloads[state.downloads.length - 1].binaryName };
  // A table's counts only: its cells go to the run outputs, never to the log.
  if (verb === 'readTable' && state.outputs.length > outputsBefore) {
    const t = state.outputs[state.outputs.length - 1].table;
    return t ? { table: { rows: t.rowCount, columns: t.columns.length, ...(t.hiddenColumns ? { hiddenColumns: [...t.hiddenColumns] } : {}) } } : undefined;
  }
  if ((verb === 'screenshot' || verb === 'pdf' || verb === 'read') && state.outputs.length > outputsBefore) {
    const o = state.outputs[state.outputs.length - 1];
    return {
      ...(o.text !== undefined ? { text: o.text } : {}), ...(o.html !== undefined ? { html: o.html } : {}),
      ...(o.title !== undefined ? { title: o.title } : {}), ...(o.url !== undefined ? { url: o.url } : {}),
      ...(o.binary ? { binary: o.binary.name } : {}), ...(o.truncated ? { truncated: true } : {}),
    };
  }
  return undefined;
}

/**
 * Whether a step's `when` holds now. `visible` and `hidden` look once, without waiting. A variable condition reads the
 * run variable as renderVars does (an unset one throws `missing input "x"`, one that holds a secret is refused) and
 * compares it with the literal text.
 */
async function conditionMet(when: StepWhen, surface: Surface, ctx: StepContext): Promise<boolean> {
  if ('visible' in when) return surface.isVisible(when.visible);
  if ('hidden' in when) return !(await surface.isVisible(when.hidden));
  const value = renderVars(`{{var.${when.var}}}`, ctx.vars, ctx.masker);
  return 'equals' in when ? value === when.equals : value !== when.notEquals;
}

/** The log note of a step skipped because its `when` was not met (an optional step that failed notes its error instead). */
export const CONDITION_NOT_MET = 'condition not met';

/**
 * Runs steps in order. `afterStep` is awaited with the index of each top-level step the run got past (it passed, or
 * was skipped because its `when` condition was not met or because it is optional), before the next step starts.
 */
export async function runSteps(
  ctx: StepContext, steps: Step[], state: RunState = newRunState(),
  opts: {
    nested?: boolean; afterStep?: (index: number) => void | Promise<void>; startAt?: number;
    /** How stepHooks labels a step: "Step N: intent" by default, "AI: intent" for agent actions, "Proof: intent" in prove. */
    label?: 'AI' | 'Proof';
    /** Upper bound for every step's timeout (agent actions); the steps themselves keep none. */
    maxTimeoutMs?: number;
  } = {},
): Promise<StepsResult> {
  const surface = surfaceOf(ctx);
  // Every variable a secret fill types is masked from the first step on, not only once its own step runs.
  if (!opts.nested) registerSecretFills(steps, ctx.vars, ctx.masker);
  // Step hooks take a Playwright page: they belong to browser runs only.
  const hooks = surface.kind === 'browser' ? ctx.stepHooks : undefined;
  // startAt 1: the lane already ran step 0 (the start page) and logged it.
  for (let i = opts.startAt ?? 0; i < steps.length; i++) {
    const step = steps[i];
    if (!opts.nested) {
      ctx.stepIndex = i;
      ctx.topStep = step;
      ctx.noteStep?.(i);
      // The marker belongs to the step that set it: a later step never inherits it (RunState.clickedTrigger).
      delete state.clickedTrigger;
    }
    // Log entries carry the top-level step index: steps nested in paginate log under their paginate step.
    const at = ctx.stepIndex ?? i;
    const log = (status: StepLogEntry['status'], ms: number, more: Pick<StepLogEntry, 'note' | 'candidate' | 'output'> = {}) => {
      state.log.push({ index: at, intent: step.intent, status, ms, ...more });
    };
    const outputsBefore = state.outputs.length;
    const downloadsBefore = state.downloads.length;
    const t0 = Date.now();
    let lastError: unknown;
    const timeout = Math.min(step.timeoutMs ?? ctx.defaultTimeoutMs, opts.maxTimeoutMs ?? Infinity);
    let hookLabel: string | undefined;
    const skipUnmet = async () => {
      log('skipped', 0, { note: CONDITION_NOT_MET });
      if (!opts.nested) await opts.afterStep?.(i);
    };
    const endHook = async (ok: boolean) => {
      if (hookLabel !== undefined) await hooks?.end(ctx.page, ok, hookLabel).catch(() => undefined);
    };
    // A top-level step's signed allowed requests pass only once the step really runs (its group and conditions held),
    // from right before its handler until the network has settled after it (every request it started done, up to the
    // step's timeout: watchNetwork's settled), so a request its click starts late, even after a slow one, still belongs
    // to it. A skipped step admits nothing. The import's test run watches the network from the step's start (no window:
    // it allows nothing) and waits for quiet after the step (at most 2 s, long-lived requests not waited for:
    // watchNetwork's quiet), so a late request is recorded against it.
    const allowed = !opts.nested && surface.kind === 'browser' ? allowedRequestsOf(step, ctx.script.startUrl) : [];
    const learning = !opts.nested && surface.kind === 'browser' && ctx.policy.learnWrites === true;
    let net = learning ? watchNetwork(ctx.page.context()) : undefined;
    let allowWin: WriteWindow | null = null;
    const arm = () => {
      if (!allowed.length || !ctx.armAllow) return;
      net ??= watchNetwork(ctx.page.context());
      allowWin = ctx.armAllow(allowed);
    };
    const disarm = () => {
      const opened = allowWin as WriteWindow | null;
      if (!opened) return;
      allowWin = null;
      ctx.armAllow?.(null);
      if (opened.posts.length) state.submitted = true;
    };
    // The allowed-request window keeps its own wait: the quiet wait's 2 s cap never shortens it.
    const holdsWindow = allowed.length > 0 && ctx.armAllow !== undefined;
    const quietAfter = async () => { await (holdsWindow ? net?.settled(timeout) : net?.quiet(timeout))?.catch(() => undefined); };
    try {
    try {
      // An optional group runs only when its variable is true (any case, spaces trimmed): false or no value skips it
      // before anything else. The lane refused any other value before the browser opened.
      const group = !opts.nested && step.runIf !== undefined ? groupValue(ctx.vars[step.runIf]) : undefined;
      if (step.runIf !== undefined && group !== undefined && group !== 'true') {
        log('skipped', 0, { note: groupSkipped(step.runIf, group === 'unset' ? 'unset' : 'false') });
        await opts.afterStep?.(i);
        continue;
      }
      // A variable condition is checked first, so a skipped step never needs its own locators' variables.
      const when = step.when;
      const byVar = when !== undefined && 'var' in when;
      if (byVar && !(await conditionMet(when, surface, ctx))) {
        await skipUnmet();
        continue;
      }
      // {{var.x}} in a locator is rendered for this run into a copy; the step itself keeps its template.
      const live = renderLocators(step, ctx.vars, ctx.masker);
      if (!byVar && live.when && !(await conditionMet(live.when, surface, ctx))) {
        await skipUnmet();
        continue;
      }
      if (hooks && !opts.nested) {
        hookLabel = maskClipped(ctx.masker, opts.label ? `${opts.label}: ${step.intent}` : `Step ${at + 1}: ${step.intent}`, HOOK_LABEL_MAX);
        await hooks.start(ctx.page, hookLabel).catch(() => undefined);
      }
      // Desktop steps are a different document (DesktopScript): their verbs include key and expectFile.
      const verb: AnyVerb = surface.kind === 'browser' ? verbOf(step) : desktopVerbOf(step);
      const handler = HANDLERS[surface.kind][verb];
      if (!handler) throw new Error(`step type "${verb}" has no handler${surface.kind === 'browser' ? '' : ` for the ${surface.kind} surface`}`);
      // The write window belongs to one top-level step; nested (paginate) runs never get it.
      ctx.writeStep = !opts.nested && ctx.policy.writeWindow !== undefined && ctx.policy.writeWindow.step === i;
      let candidate: number | void;
      ctx.interrupts?.takeDismissFailure(); // a dismiss that failed during an earlier step is not this step's
      ctx.interrupts?.takeDismissWarning(); // nor one that clicked outside its overlay
      arm();
      try {
        candidate = await handler(ctx, live, state, timeout);
      } finally {
        ctx.writeStep = false;
      }
      // Open until the network has settled after the handler: a request the step started late still passes.
      await quietAfter();
      disarm();
      if (live.expect) await surface.checkExpect(live.expect, timeout);
      if (step.checkpoint && !opts.nested) state.lastCheckpoint = i;
      const output = logOutput(state, verb, outputsBefore, downloadsBefore);
      // An overlay dismissed during the step with a control outside it (interrupts.ts): the warning stays on the step.
      const outside = ctx.interrupts?.takeDismissWarning();
      const notes = [output?.table?.hiddenColumns ? hiddenColumnsNote(output.table.hiddenColumns) : undefined, outside && shownMessage(outside, ctx.masker)];
      const note = notes.filter((n): n is string => !!n).join('; ') || undefined;
      log('ok', Date.now() - t0, { ...(typeof candidate === 'number' ? { candidate } : {}), ...(output ? { output } : {}), ...(note ? { note } : {}) });
      await endHook(true);
    } catch (err) {
      lastError = err;
      // A failed step's window closes first: nothing more passes while the run waits for its requests to settle.
      disarm();
      await quietAfter();
      await endHook(false);
      // Signed steps: no Find-by advice, their owner cannot edit the step (signedStepMessage).
      const dismissed = withDismissNote(messageOf(err, ctx.masker), err, ctx);
      // A desktop row target's failure names its condition from the signed step: a {{var.name}}, never the rendered value.
      const shown = surface.kind === 'desktop' ? withRowCondition(dismissed, err, step as unknown as DesktopStep, ctx.masker) : dismissed;
      const message = ctx.signed ? signedStepMessage(shown) : shown;
      // A run limit (`limit: …`) always ends the run as incomplete: `optional` never swallows it, nor an error that says
      // it is never skipped (a row target that matched several rows, or a refused hidden column).
      if (step.optional && !message.startsWith('limit: ') && (err as { neverSkipped?: unknown } | null)?.neverSkipped !== true) {
        log('skipped', Date.now() - t0, { note: message });
      } else if (!ctx.violations.some((v) => v.fatal)) {
        log('failed', Date.now() - t0, { note: message });
        // The control that was not there, for the lane's one look at what the page shows instead (steps/page-offers.ts).
        // Masked like every text the run returns: a rendered locator can hold a run variable's value.
        const missing = err instanceof ControlNotFound && !opts.nested && surface.kind === 'browser' ? { missing: maskedLocator(err.locator, ctx.masker) } : {};
        return { ok: false, state, failure: { index: i, intent: step.intent, message }, ...missing };
      }
    }
    if (ctx.violations.some((v) => v.fatal)) {
      const message = lastError instanceof PolicyError ? messageOf(lastError, ctx.masker) : BLOCKED_STOP;
      const last = state.log[state.log.length - 1];
      if (last && last.index === at) { last.status = 'failed'; last.note = message; }
      else log('failed', Date.now() - t0, { note: message });
      return { ok: false, state, failure: { index: i, intent: step.intent, message } };
    }
    } finally {
      disarm();
      net?.stop();
    }
    if (!opts.nested) await opts.afterStep?.(i);
  }
  return { ok: true, state };
}

import { watchNetwork } from './handlers/basic.js';
import './handlers/data.js';
import './handlers/auth.js';
import './handlers/files.js';
import './handlers/capture.js';
import './handlers/input.js';
