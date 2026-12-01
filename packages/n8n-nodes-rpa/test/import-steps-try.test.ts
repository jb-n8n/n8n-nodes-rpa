// Import Steps with Options → Try Only (the agent entry's try): the engine's tryDraft behind the breaker and the run
// lock, Allow Private Network and AI Repair off whatever the node says, nothing on Repaired Steps, every answer one
// Data item, and Options → Sign-Ins Per Hour taken per account in the workflow's static data.
import { afterEach, describe, expect, it } from 'vitest';
import type { IDataObject } from 'n8n-workflow';
import * as real from 'n8n-rpa-engine';
import type { AdoptInput, AdoptResult, TryInput, TryOutcome, TryResult } from 'n8n-rpa-engine';
import type { ICredentialDataDecryptedObject } from 'n8n-workflow';
import { resetGuardsForTests } from '../nodes/Playwright/guard.js';
import { executeImportSteps } from '../nodes/Playwright/operations/importSteps.js';
import { BUDGET_KEY } from '../nodes/Playwright/sign-in-budget.js';
import { fakeEngine } from './fake-engine.js';
import { nodeContext, siteLoginData } from './feed-fixtures.js';
import { SECRETS } from './fixtures.js';

afterEach(() => resetGuardsForTests());

const SITE = { url: 'https://portal.example.com', host: 'portal.example.com' };
const CREDS = { playwrightBrowserApi: { mode: 'local', headless: true }, playwrightSiteLoginApi: siteLoginData(SITE) };
const SIGN_IN = { intent: 'Sign in', signIn: { username: { label: 'User' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } } };
const DOC = {
  name: 'orders', startUrl: `${SITE.url}/acme/login`,
  steps: [SIGN_IN, { intent: 'Open orders', click: { role: 'link', name: 'Orders' } }, { intent: 'Send', submit: { button: { role: 'button', name: 'Send' }, path: '/send' } }],
};

const params = (doc: unknown, options: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  operation: 'importSteps', source: 'steps', inputFrom: 'text', sourceText: doc === undefined ? '' : JSON.stringify(doc), stepsName: 'orders', startUrl: '',
  aiRepair: true, goal: '', idPattern: '', options: { tryOnly: true, allowPrivateNetwork: true, saveTrace: 'never', ...options }, ...over,
});

const tried = (o: Partial<TryResult> = {}): TryOutcome => ({
  ok: true, result: { ran: 2, upTo: 2, total: 3, trace: [], notTried: [{ step: 3, why: 'it submits a form (submit)' }], foundRequests: [], files: [], ...o },
});

function tryEngine(answer: (input: TryInput) => TryOutcome | Promise<TryOutcome> = () => tried()) {
  const tries: TryInput[] = [];
  const adoptions: AdoptInput[] = [];
  const engine = Object.assign(fakeEngine(() => { throw new Error('a try never calls runTask'); }), {
    tryDraft: async (input: TryInput) => { tries.push(input); return answer(input); },
    adoptDraft: async (input: AdoptInput): Promise<AdoptResult> => { adoptions.push(input); throw new Error('a try never adopts'); },
  });
  return { engine, tries, adoptions };
}

async function run(p: Record<string, unknown>, engine: ReturnType<typeof tryEngine>['engine'], o: { credentials?: Record<string, ICredentialDataDecryptedObject>; staticData?: IDataObject } = {}) {
  const ctx = nodeContext({ params: p, credentials: o.credentials ?? CREDS, staticData: o.staticData });
  const out = await executeImportSteps(ctx, engine);
  return { out, ctx };
}

describe('Import Steps with Try Only', () => {
  it('tries the steps once, with Allow Private Network and AI repair off, and puts nothing on Repaired Steps', async () => {
    const { engine, tries } = tryEngine();
    const { out } = await run(params(DOC), engine);
    expect(tries).toHaveLength(1);
    const [input] = tries;
    expect(input.policy.allowPrivateNetwork).toBe(false);
    expect(input).not.toHaveProperty('repair');
    expect(input.siteLogin).toBe(true);
    expect(input.saveTrace).toBe('never');
    expect(out[1]).toEqual([]);
    expect(out[0]).toHaveLength(1);
    expect(out[0][0].json).toMatchObject({
      name: 'orders', setup: { browser: 'playwrightBrowserApi credential', siteLogin: expect.any(String), codeWorkflow: false },
      try: { ran: 2, upTo: 2, notTried: [{ step: 3, why: 'it submits a form (submit)' }] },
    });
    expect(JSON.stringify(out)).not.toContain(SECRETS.password);
  });

  it('with no step document it runs nothing and says what the node has', async () => {
    const { engine, tries } = tryEngine();
    const { out } = await run(params(undefined), engine, { credentials: { playwrightBrowserApi: CREDS.playwrightBrowserApi } });
    expect(tries).toHaveLength(0);
    expect(out[0].map((i) => i.json)).toEqual([{ setup: { browser: 'playwrightBrowserApi credential', siteLogin: null, codeWorkflow: false } }]);
  });

  it('says who acts when it cannot try: no browser (the person), a desktop or broken document (the agent)', async () => {
    const { engine, tries } = tryEngine();
    const noBrowser = await run(params(DOC), engine, { credentials: { playwrightSiteLoginApi: CREDS.playwrightSiteLoginApi } });
    expect(noBrowser.out[0][0].json.refused).toMatchObject({ code: 'BROWSER_MISSING', decidedBy: 'person' });
    const desktop = await run(params({ surface: 'desktop', app: { exe: 'erp.exe' }, steps: [{ intent: 'Open', launch: {} }] }), engine);
    expect(desktop.out[0][0].json.refused).toMatchObject({ code: 'DOCUMENT', decidedBy: 'agent' });
    const broken = await run({ ...params(DOC), sourceText: '{ not json' }, engine);
    expect(broken.out[0][0].json.refused).toMatchObject({ code: 'DOCUMENT', decidedBy: 'agent' });
    expect(tries).toHaveLength(0);
  });

  it('Try Only and Sign-Ins Per Hour must be typed, not expressions', async () => {
    const { engine } = tryEngine();
    for (const options of [{ tryOnly: '={{ true }}' }, { tryOnly: true, signInsPerHour: '={{ 100 }}' }]) {
      const ctx = nodeContext({ params: params(DOC, options), credentials: CREDS });
      await expect(executeImportSteps(ctx, engine)).rejects.toThrow(/must be set directly, not with an expression/);
    }
  });

  it('the budget: 10 sign-ins of one account an hour by default, successes included; the 11th is refused, decided by the person', async () => {
    const { engine, tries } = tryEngine();
    const staticData: IDataObject = {};
    for (let k = 0; k < 10; k++) {
      const { out } = await run(params(DOC), engine, { staticData });
      expect(out[0][0].json.try, `try ${k + 1}`).toBeDefined();
    }
    const { out } = await run(params(DOC), engine, { staticData });
    expect(tries).toHaveLength(10);
    expect(out[0][0].json.refused).toMatchObject({ code: 'SIGN_IN_BUDGET', decidedBy: 'person' });
    expect(String((out[0][0].json.refused as IDataObject).message)).toMatch(/signed in 10 times in the last hour/);
    // Kept beside the login breaker, by the breaker's account key: no username in it.
    expect(Object.keys(staticData)).toEqual([BUDGET_KEY]);
    expect(JSON.stringify(staticData)).not.toContain(SECRETS.username);
    // An hour later the oldest have left the hour.
    const hourAgo = new Date(Date.now() - 61 * 60 * 1000).toISOString();
    const budget = staticData[BUDGET_KEY] as Record<string, string[]>;
    staticData[BUDGET_KEY] = Object.fromEntries(Object.entries(budget).map(([k, v]) => [k, v.map(() => hourAgo)]));
    const later = await run(params(DOC), engine, { staticData });
    expect(later.out[0][0].json.try).toBeDefined();
  });

  it('a try that signs in nowhere takes nothing from the budget; the setting may raise or remove the limit', async () => {
    const { engine, tries } = tryEngine();
    const staticData: IDataObject = {};
    const noSignIn = { ...DOC, steps: DOC.steps.slice(1) };
    for (let k = 0; k < 12; k++) await run(params(noSignIn), engine, { staticData });
    expect(staticData[BUDGET_KEY]).toBeUndefined();
    for (let k = 0; k < 12; k++) await run(params(DOC, { signInsPerHour: 0 }), engine, { staticData });
    expect(tries).toHaveLength(24);
    const two = await run(params(DOC, { signInsPerHour: 1 }), engine, { staticData: {} });
    expect(two.out[0][0].json.try).toBeDefined();
  });

  it('a login the site rejects opens the breaker: the next try is refused before any sign-in, decided by the person', async () => {
    const { engine, tries } = tryEngine(() => tried({ stopped: { code: 'login_failed', message: 'Sign in: the site rejected the login' } }));
    const staticData: IDataObject = {};
    await run(params(DOC), engine, { staticData });
    const { out } = await run(params(DOC), engine, { staticData });
    expect(tries).toHaveLength(1);
    expect(out[0][0].json.refused).toMatchObject({ code: 'LOCKED_OUT', decidedBy: 'person' });
  });

  it('an import counts two sign-ins (its run and its replay) when Sign-Ins Per Hour is set', async () => {
    const adoptions: AdoptInput[] = [];
    const engine = Object.assign(fakeEngine(() => { throw new Error('no runTask'); }), {
      adoptDraft: async (input: AdoptInput): Promise<AdoptResult> => {
        adoptions.push(input);
        return { ok: false, code: 'drift_detected', message: 'Open orders: no element', violations: [], log: [], blockedRequests: [], durationMs: 1, lane: 'script' };
      },
    });
    const staticData: IDataObject = {};
    const doc = { ...DOC, steps: DOC.steps.slice(0, 2) };
    const p = { ...params(doc, { tryOnly: false, signInsPerHour: 3 }), aiRepair: false };
    const first = nodeContext({ params: p, credentials: CREDS, staticData, continueOnFail: true });
    await executeImportSteps(first, engine);
    const second = nodeContext({ params: p, credentials: CREDS, staticData, continueOnFail: true });
    const out = await executeImportSteps(second, engine);
    expect(adoptions).toHaveLength(1);
    expect(JSON.stringify(out[0][0].json)).toMatch(/signed in 2 times in the last hour and may sign in 3 times an hour/);
    expect(real.tryableUpTo).toBeTypeOf('function');
  });
});

describe('the budget gives back what was not used', () => {
  it('a try that ran no step (refused before any browser) takes nothing from the hour', async () => {
    const { engine } = tryEngine(() => ({ ok: true, result: { ran: 0, upTo: 2, total: 3, trace: [], notTried: [], foundRequests: [], files: [], stopped: { code: 'policy_violation', message: 'off the list' } } }));
    const staticData: IDataObject = {};
    for (let k = 0; k < 12; k++) await run(params(DOC), engine, { staticData });
    expect(staticData[BUDGET_KEY]).toEqual({});
  });
});
