// A sign-in step never reports success while the site still asks for the sign-in to be finished. The sample site's MFA
// "Code by email" against the browser guide's sample bot, whose sign-in types an authenticator code from the Site
// Login's TOTP Secret: after the password the site moves to its code-by-email page (listed in the Site Login, as
// many-accounts.md has it), which has no field for that code. The sign-in step ends auth_blocked there, saying what the
// site asks for and what the Site Login has, and types nothing more; AI Repair does not start. Also the reverse (an
// authenticator code asked of steps that wait for a code from the One-Time Code Workflow), a Site Login with no code at
// all, and the pages the steps after the sign-in answer themselves.
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX, startPortal } from 'n8n-rpa-sandbox/testing.js';
import { openSession, type Session } from '../src/browser/session.js';
import { classifyFailure } from '../src/classify/classify.js';
import { runTask } from '../src/lane/task.js';
import { signInUnfinished } from '../src/messages.js';
import { createMasker } from '../src/secrets/mask.js';
import { runSteps, type StepContext } from '../src/steps/run.js';
import type { CodeProvider, PortalPolicy, PortalSecrets, Script, Step } from '../src/types.js';
import { fakeModel } from './fake-model.js';
import { baselineScript, LOCAL, policyFor, SECRETS, SIGN_IN_STEPS, signedLaneInput } from './helpers.js';
import { bound } from './timing.js';

const SAMPLE = readFileSync(new URL('../../../docs/samples/sandbox-line-items.steps.json', import.meta.url), 'utf8');
/** The Site Login without a TOTP Secret. */
const NO_SEED: PortalSecrets = { username: SECRETS.username, password: SECRETS.password };
const OPEN_SERVICE: Step = { intent: 'Open Service', click: { role: 'link', name: 'Service', exact: true, within: { role: 'navigation' } } };

let portal: Awaited<ReturnType<typeof startPortal>>;
let session: Session | undefined;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });
beforeEach(() => { portal.reset(); });
afterEach(async () => { await session?.close(); session = undefined; });

/** The sample site's login pages, and its code-by-email page as many-accounts.md lists it. */
const policy = (): PortalPolicy => {
  const p = policyFor(portal);
  return { ...p, login: [...p.login, { host: portal.host, path: SANDBOX.codeMail.page }], readPosts: [{ host: portal.host, path: '/sap*/bc/gui/sap/its/webgui' }] };
};
/** The browser guide's sample bot, on this sandbox. */
const sample = (): Script => JSON.parse(SAMPLE.split('http://sandbox:8080').join(portal.url)) as Script;

async function atLogin(secrets: PortalSecrets, over: Partial<StepContext> = {}): Promise<StepContext> {
  session = await openSession({ endpoint: LOCAL, policy: policy(), masker: createMasker([]) });
  await session.page.goto(`${portal.url}/acme/login`);
  return {
    page: session.page, script: baselineScript(portal.url), policy: policy(), secrets, vars: {},
    masker: createMasker([secrets.username, secrets.password, secrets.totpSecret]), defaultTimeoutMs: 3000, violations: session.violations, ...over,
  };
}
const unfinished = (path: string, title: string, field: string, source: Parameters<typeof signInUnfinished>[4]) =>
  `detected:mfa_other: ${signInUnfinished(`${portal.host}${path}`, title, field, 3, source)}`;

describe('a sign-in that is still waiting for another kind of code', () => {
  it('"Code by email" on the sample site and a Site Login with only a TOTP Secret: the sign-in step stops auth_blocked, typing no code', async () => {
    portal.setState({ mfa: 'email' });
    const script = sample();
    const ctx = await atLogin(SECRETS, { script });
    const t0 = Date.now();
    const r = await runSteps(ctx, script.steps);
    if (r.ok) throw new Error('expected failure');
    const title = await ctx.page.title();
    expect(title).toMatch(/^Verify it's you/);
    expect(r.failure).toEqual({
      index: 0, intent: 'Sign in with an authentication code',
      message: unfinished(SANDBOX.codeMail.page, title, 'Form Label "Authentication code"', 'totp secret'),
    });
    expect(r.failure.message).toContain("This step types an authenticator app's code, made from the Site Login's TOTP Secret.");
    expect(classifyFailure({ violations: ctx.violations, failure: r.failure })).toBe('auth_blocked');
    expect(r.state.log.map((e) => e.status)).toEqual(['failed']);
    expect(new URL(ctx.page.url()).pathname).toBe(SANDBOX.codeMail.page);
    // One password, no code mail asked for, no code typed.
    expect(portal.state()).toMatchObject({ logins: 1, codeMails: 0, emailCodeRejects: 0, emailCodeAccepts: 0 });
    expect(ctx.violations).toEqual([]);
    // It waited the step timeout for the code field (a little below: timers round).
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3000 - 100);
  });

  it('through the script lane with AI Repair set up, the run ends auth_blocked on the sign-in step and the model is never called', async () => {
    portal.setState({ mfa: 'email' });
    const model = fakeModel([]);
    const r = await runTask({
      // Signed as an approval stores it: the sample file has no version of its own.
      ...signedLaneInput({ ...sample(), version: 1 }, { policy: policy(), secrets: SECRETS, endpoint: LOCAL, defaultStepTimeoutMs: 3000 }),
      repair: { model, goal: 'Export the line items' },
    });
    expect(r).toMatchObject({ ok: false, code: 'auth_blocked', lane: 'script', failure: { index: 0, intent: 'Sign in with an authentication code' } });
    if (r.ok) throw new Error('expected failure');
    expect(r.message).toContain(`the sign-in did not finish: the site asks for another kind of code or second factor on its sign-in page ${portal.host}${SANDBOX.codeMail.page}`);
    expect(r.message).not.toContain('drift');
    expect(model.invocations).toHaveLength(0);
    expect(portal.state()).toMatchObject({ logins: 1, codeMails: 0 });
    expect(JSON.stringify(r)).not.toContain(SECRETS.password);
    expect(JSON.stringify(r)).not.toContain(SECRETS.totpSecret);
  });

  it('the reverse: the site asks for an authenticator code, the steps wait for the code from the email and the Site Login has no TOTP Secret', async () => {
    portal.setState({ mfa: 'totp' });
    const provider = vi.fn<CodeProvider>(async () => '123456');
    const emailSignIn: Step = {
      intent: 'Sign in',
      signIn: {
        username: { label: 'Partner user ID' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' },
        totp: { field: { label: 'Code from the email', exact: true }, submit: { role: 'button', name: 'Verify' }, source: 'workflow' },
      },
    };
    const ctx = await atLogin(NO_SEED, { codeProvider: provider });
    const r = await runSteps(ctx, [emailSignIn, OPEN_SERVICE]);
    if (r.ok) throw new Error('expected failure');
    const title = await ctx.page.title();
    expect(r.failure).toEqual({ index: 0, intent: 'Sign in', message: unfinished('/acme/mfa', title, 'Form Label "Code from the email"', 'workflow, no totp secret') });
    expect(r.failure.message).toContain('This step types the code from the One-Time Code Workflow, and the Site Login has no TOTP Secret.');
    expect(classifyFailure({ violations: ctx.violations, failure: r.failure })).toBe('auth_blocked');
    expect(provider).not.toHaveBeenCalled();
    expect(new URL(ctx.page.url()).pathname).toBe('/acme/mfa');
  });

  it('a Site Login with no code at all: a code by email asked of steps that type an authenticator code, and no TOTP Secret', async () => {
    portal.setState({ mfa: 'email' });
    const ctx = await atLogin(NO_SEED);
    const r = await runSteps(ctx, [...SIGN_IN_STEPS, OPEN_SERVICE]);
    if (r.ok) throw new Error('expected failure');
    const title = await ctx.page.title();
    expect(r.failure).toEqual({ index: 0, intent: 'Sign in', message: unfinished(SANDBOX.codeMail.page, title, 'Form Label "Authentication code"', 'no totp secret') });
    expect(r.failure.message).toContain("This step types an authenticator app's code, and the Site Login has no TOTP Secret to make it.");
    expect(classifyFailure({ violations: ctx.violations, failure: r.failure })).toBe('auth_blocked');
    expect(portal.state()).toMatchObject({ logins: 1, codeMails: 0 });
  });

  it('a page the steps right after the sign-in answer is theirs: a detect check that shows on the code-by-email page reports it', async () => {
    portal.setState({ mfa: 'email' });
    const [signIn] = SIGN_IN_STEPS;
    const check: Step = {
      intent: 'Check sign-in worked',
      detect: { name: 'afterLogin', checks: { logged_in: { css: 'body[data-page=home]' }, mfa_email: { css: 'body[data-page=mfa-email]' } }, require: 'logged_in' },
    };
    const script: Script = { ...baselineScript(portal.url), steps: [signIn, check, OPEN_SERVICE] };
    const ctx = await atLogin(SECRETS, { script });
    const r = await runSteps(ctx, script.steps);
    if (r.ok) throw new Error('expected failure');
    expect(r.failure).toEqual({ index: 1, intent: 'Check sign-in worked', message: 'detected:mfa_email' });
    expect(r.state.log.map((e) => e.status)).toEqual(['ok', 'failed']);
  });

  it('a code field that shows only after 5 s on the code page is waited for, up to the step timeout, and the code is typed', async () => {
    portal.setState({ mfa: 'totp' });
    const ctx = await atLogin(SECRETS, { defaultTimeoutMs: 12_000 });
    // A slow code page: its form is hidden as the page parses it, and shows 6 s later.
    await ctx.page.addInitScript(() => {
      if (!location.pathname.endsWith('/mfa')) return;
      const held = new MutationObserver(() => {
        const form = document.querySelector('form');
        if (!form) return;
        held.disconnect();
        form.hidden = true;
        setTimeout(() => { form.hidden = false; }, 6000);
      });
      held.observe(document, { childList: true, subtree: true });
    });
    const t0 = Date.now();
    const r = await runSteps(ctx, SIGN_IN_STEPS);
    if (!r.ok) throw new Error(r.failure.message);
    expect(r.state.detected.afterLogin).toBe('logged_in');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(6000);
    expect(Date.now() - t0).toBeLessThan(bound(20_000));
  }, 40_000);
});
