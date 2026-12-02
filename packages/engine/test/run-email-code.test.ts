// The sample site's sign-in MFA "Code by email" (docs/samples/sandbox-email-code.steps.json's sign-in): the run clicks
// "Send me the code", the code provider reads the mail the site sent, and the run types it. After a rejected code the
// retry clicks "Send me the code" again and asks for the new code, never the same one again. A small SMTP server stands
// in for Mailpit.
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMailbox, startPortal, SANDBOX } from 'n8n-rpa-sandbox/testing.js';
import { openSession, type Session } from '../src/browser/session.js';
import { classifyFailure } from '../src/classify/classify.js';
import { CODE_WORKFLOW_SAME_CODE } from '../src/messages.js';
import { createMasker } from '../src/secrets/mask.js';
import { runSteps, type StepContext } from '../src/steps/run.js';
import type { CodeProvider, PortalPolicy, PortalSecrets, Step } from '../src/types.js';
import { LOCAL } from './helpers.js';

const SAMPLE = JSON.parse(readFileSync(new URL('../../../docs/samples/sandbox-email-code.steps.json', import.meta.url), 'utf8')) as { steps: Step[] };
const SIGN_IN = SAMPLE.steps[0];
const LANDED: Step = { intent: 'Check sign-in worked', waitFor: { target: { text: 'Lakeside Trading' } } };
const LAKESIDE: PortalSecrets = { username: SANDBOX.accounts.lakeside.username, password: SANDBOX.accounts.lakeside.password };
const TO = SANDBOX.codeMail.to['lakeside-ops'];

let mailbox: Awaited<ReturnType<typeof startMailbox>>;
let portal: Awaited<ReturnType<typeof startPortal>>;
let session: Session | undefined;
beforeAll(async () => {
  mailbox = await startMailbox();
  process.env.PORTAL_SMTP = mailbox.address;
  portal = await startPortal();
});
afterAll(async () => { await portal.close(); await mailbox.close(); delete process.env.PORTAL_SMTP; });
beforeEach(() => { portal.reset(); portal.setState({ mfa: 'email' }); mailbox.mails.length = 0; });
afterEach(async () => { await session?.close(); session = undefined; });

const policy = (): PortalPolicy => ({
  startUrl: `${portal.url}/acme/login`,
  navHosts: [portal.host],
  subresourceHosts: [],
  // The code page, where "Send me the code" and Verify post, is a login page as the Site Login lists it.
  login: ['/acme/login', SANDBOX.codeMail.page].map((path) => ({ host: portal.host, path })),
  allowedSubmits: [],
  allowPrivateNetwork: true,
});

async function atLogin(provider: CodeProvider): Promise<StepContext> {
  session = await openSession({ endpoint: LOCAL, policy: policy(), masker: createMasker([]) });
  await session.page.goto(`${portal.url}/acme/login`);
  return {
    page: session.page, script: { startUrl: policy().startUrl, steps: [], interrupts: [] }, policy: policy(), secrets: LAKESIDE, vars: {},
    masker: createMasker([LAKESIDE.username, LAKESIDE.password]), defaultTimeoutMs: 5000, violations: session.violations, codeProvider: provider,
  };
}

/** The newest code mailed to the account since `since`, as a code workflow would read it. */
const newestCode = async (since: number): Promise<string> => {
  for (let i = 0; i < 100; i++) {
    const mine = mailbox.mails.filter((m) => m.to === `<${TO}>` && m.at >= since);
    const code = mine.length ? /sign-in code is (\d{6})\./.exec(mine.at(-1)!.data)?.[1] : undefined;
    if (code) return code;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no code mail');
};

describe('sign-in with a code by email from the sample site', () => {
  it('clicks "Send me the code", gets the code the site mailed to the account, and signs in', async () => {
    const provider = vi.fn<CodeProvider>(async ({ requestedAt }) => newestCode(Date.parse(requestedAt)));
    const ctx = await atLogin(provider);
    const r = await runSteps(ctx, [SIGN_IN, LANDED]);
    if (!r.ok) throw new Error(r.failure.message);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(mailbox.mails.map((m) => m.to)).toEqual([`<${TO}>`]);
    // requestedAt is no later than the mail: a code workflow that takes only mail sent after it finds this one.
    expect(Date.parse(provider.mock.calls[0][0].requestedAt)).toBeLessThanOrEqual(mailbox.mails[0].at);
    expect(portal.state()).toMatchObject({ codeMails: 1, emailCodeAccepts: 1, emailCodeRejects: 0 });
    expect(ctx.violations).toEqual([]);
  });

  it('a rejected code: "Send me the code" again, a new requestedAt, the new code', async () => {
    let calls = 0;
    const provider = vi.fn<CodeProvider>(async ({ requestedAt }) => (++calls === 1 ? '000000' : newestCode(Date.parse(requestedAt))));
    const ctx = await atLogin(provider);
    const r = await runSteps(ctx, [SIGN_IN, LANDED]);
    if (!r.ok) throw new Error(r.failure.message);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(Date.parse(provider.mock.calls[1][0].requestedAt)).toBeGreaterThan(Date.parse(provider.mock.calls[0][0].requestedAt));
    expect(mailbox.mails).toHaveLength(2);
    expect(portal.state()).toMatchObject({ codeMails: 2, emailCodeAccepts: 1, emailCodeRejects: 1 });
  });

  it('the retry gets the same code back: it is not typed again, the run stops auth_blocked', async () => {
    let first: string | undefined;
    const provider = vi.fn<CodeProvider>(async ({ requestedAt }) => {
      if (first) return first;
      // A code the site will not take (the site's own code plus one), returned for both asks.
      const real = await newestCode(Date.parse(requestedAt));
      first = String((Number(real) + 1) % 1_000_000).padStart(6, '0');
      return first;
    });
    const ctx = await atLogin(provider);
    const r = await runSteps(ctx, [SIGN_IN, LANDED]);
    if (r.ok) throw new Error('expected failure');
    expect(r.failure.message).toBe(`detected:mfa_code: ${CODE_WORKFLOW_SAME_CODE}`);
    expect(classifyFailure({ violations: [], failure: r.failure })).toBe('auth_blocked');
    expect(portal.state()).toMatchObject({ emailCodeRejects: 1, emailCodeAccepts: 0 });
  });
});
