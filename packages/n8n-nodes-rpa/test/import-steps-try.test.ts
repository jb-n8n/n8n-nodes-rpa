// Import Steps with Options → Try Only (the agent entry's try): the engine's tryDraft behind the breaker and the run
// lock, AI Repair off whatever the node says, Options → Allow Private Network as the person set it, nothing on Repaired Steps, every answer one
// Data item, and Options → Sign-Ins Per Hour taken per account in the workflow's static data.
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { afterEach, describe, expect, it } from 'vitest';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { IDataObject } from 'n8n-workflow';
import * as real from 'n8n-rpa-engine';
import type { AdoptInput, AdoptResult, TryInput, TryOutcome, TryResult } from 'n8n-rpa-engine';
import type { ICredentialDataDecryptedObject } from 'n8n-workflow';
import { resetGuardsForTests } from '../nodes/Playwright/guard.js';
import { executeImportSteps } from '../nodes/Playwright/operations/importSteps.js';
import { memoryGuardStore, type GuardStore } from '../nodes/Playwright/guard-store.js';
import { siteLoginKey } from '../nodes/Playwright/guard.js';
import { SIGN_IN_BUDGET_FIX, SIGN_IN_BUDGET_TOO_LOW_FIX } from '../nodes/Playwright/sign-in-budget.js';
import { guardStoreOnClient, type GuardClient } from '../nodes/Playwright/redis-store.js';
import { fakeEngine } from './fake-engine.js';
import { nodeContext, SITE_LOGIN_ID, siteLoginData } from './feed-fixtures.js';
import { SECRETS } from './fixtures.js';

afterEach(() => resetGuardsForTests());

const SITE = { url: 'https://portal.example.com', host: 'portal.example.com' };
/** The account's key in the guard store: the breaker's (Site Login id and a hash of the username). */
const ACCOUNT = siteLoginKey(SITE_LOGIN_ID, SECRETS.username);
const signInsNow = () => memoryGuardStore().getSignIns(ACCOUNT);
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

const tried = (o: Partial<TryResult> = {}, signInTried = true): TryOutcome => ({
  ok: true, result: { ran: 2, upTo: 2, total: 3, trace: [], notTried: [{ step: 3, why: 'it submits a form (submit)' }], foundRequests: [], files: [], ...o }, signInTried,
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
  it('tries the steps once, with AI repair off, and puts nothing on Repaired Steps', async () => {
    const { engine, tries } = tryEngine();
    const { out } = await run(params(DOC), engine);
    expect(tries).toHaveLength(1);
    const [input] = tries;
    expect(input).not.toHaveProperty('repair');
    expect(input.siteLogin).toBe(true);
    expect(input.saveTrace).toBe('never');
    expect(out[1]).toEqual([]);
    expect(out[0]).toHaveLength(1);
    expect(out[0][0].json).toMatchObject({
      name: 'orders', setup: { browser: 'playwrightBrowserApi credential', siteLogin: expect.any(String), codeWorkflow: false, version: PACKAGE_VERSION },
      try: { ran: 2, upTo: 2, notTried: [{ step: 3, why: 'it submits a form (submit)' }] },
    });
    expect(JSON.stringify(out)).not.toContain(SECRETS.password);
  });

  it('a Site Login with no sign-in pages listed: the try is told, so the pages it needs name the Login Page URL too', async () => {
    const { engine, tries } = tryEngine();
    await run(params(DOC), engine);
    expect(tries[0]).not.toHaveProperty('defaultLoginPage');
    await run(params(DOC), engine, { credentials: { ...CREDS, playwrightSiteLoginApi: { ...siteLoginData(SITE), login: '' } } });
    expect(tries[1]).toMatchObject({ defaultLoginPage: true, policy: { login: [{ host: SITE.host, path: '/acme/login' }] } });
  });

  it('Allow Private Network as the person set it, a private address only for the hosts the person named', async () => {
    const { engine, tries } = tryEngine();
    // On, with a Site Login: a private address only for the credential's sites.
    await run(params(DOC), engine);
    expect(tries[0].policy).toMatchObject({ allowPrivateNetwork: true, navHosts: [SITE.host], privateHosts: [SITE.host] });
    // On, without a Site Login: only for Also Allow These Sites as typed on the node, never for the start URL's host,
    // which comes from the agent's request or the document.
    await run(params(DOC, { allowedHosts: 'intranet.example' }), engine, { credentials: { playwrightBrowserApi: CREDS.playwrightBrowserApi } });
    expect(tries[1].policy).toMatchObject({ allowPrivateNetwork: true, navHosts: [SITE.host, 'intranet.example'], privateHosts: ['intranet.example'] });
    await run(params(DOC, {}, { startUrl: `${SITE.url}/x` }), engine, { credentials: { playwrightBrowserApi: CREDS.playwrightBrowserApi } });
    expect(tries[2].policy).toMatchObject({ allowPrivateNetwork: true, navHosts: [SITE.host], privateHosts: [] });
    // Off (the default).
    await run(params(DOC, { allowPrivateNetwork: false }), engine);
    expect(tries[3].policy.allowPrivateNetwork).toBe(false);
    await run(params(DOC, { allowPrivateNetwork: undefined }), engine, { credentials: { playwrightBrowserApi: CREDS.playwrightBrowserApi } });
    expect(tries[4].policy.allowPrivateNetwork).toBe(false);
  });

  it("Debug Trace as the person set it: passed to the try, and the engine's trace comes back as binary trace, not scrubbed again", async () => {
    // tryDraft scrubs its trace as a try's itself, with the run's masker (engine test/try-trace.test.ts): the node attaches
    // it as it came, so a try's trace is scrubbed once as a try's, not three times.
    const traceFile = Buffer.from(zipSync({ 'trace.trace': strToU8('scrubbed by the engine') }));
    const { engine, tries } = tryEngine(() => ({ ...tried({ stopped: { code: 'drift_detected', message: 'gone' } }), traceFile }));
    let scrubs = 0;
    const counting = Object.assign(engine, { scrubTrace: (...args: Parameters<typeof real.scrubTrace>) => { scrubs++; return real.scrubTrace(...args); } });
    const { out } = await run(params(DOC, { saveTrace: 'onFailure' }), counting);
    expect(tries[0].saveTrace).toBe('onFailure');
    expect(scrubs).toBe(0);
    const item = out[0][0];
    expect(item.json).toMatchObject({ traceRef: 'trace', try: { stopped: { code: 'drift_detected' } } });
    expect(item.binary?.trace).toMatchObject({ fileName: 'orders-try-trace.zip', mimeType: 'application/zip' });
    expect(Buffer.from(item.binary?.trace?.data ?? '', 'base64').equals(traceFile)).toBe(true);
    // Never: none asked for, and none attached even when one comes back.
    const { out: none } = await run(params(DOC, { saveTrace: 'never' }), engine);
    expect(tries[1].saveTrace).toBe('never');
    expect(none[0][0].binary).toBeUndefined();
    expect(none[0][0].json).not.toHaveProperty('traceRef');
  });

  it('masks the username as a whole word in its own case, as a run does: a site name that starts with it stays readable', async () => {
    const zeta = { ...CREDS, playwrightSiteLoginApi: { ...siteLoginData(SITE), username: 'zeta' } };
    const note = 'opened zetacorp.example, signed in as zeta';
    const { engine } = tryEngine(() => tried({ trace: [{ step: 1, intent: 'Sign in', status: 'ok', note }] }));
    const { out } = await run(params(DOC), engine, { credentials: zeta });
    const shown = String(((out[0][0].json.try as IDataObject).trace as IDataObject[])[0].note);
    expect(shown).toContain('zetacorp.example');
    expect(shown).not.toMatch(/\bzeta\b(?!corp)/);
  });

  it("an import's failure trace keeps a site name that starts with the username, and masks the username", async () => {
    const zeta = { ...CREDS, playwrightSiteLoginApi: { ...siteLoginData(SITE), username: 'zeta' } };
    const trace = Buffer.from(zipSync({ 'trace.trace': strToU8('opened zetacorp.example, signed in as zeta') }));
    const engine = Object.assign(fakeEngine(() => { throw new Error('no runTask'); }), {
      adoptDraft: async (): Promise<AdoptResult> => ({ ok: false, code: 'drift_detected', message: 'Open orders: no element', violations: [], log: [], blockedRequests: [], durationMs: 1, lane: 'script', trace }),
    });
    const doc = { ...DOC, steps: DOC.steps.slice(0, 2) };
    const out = await executeImportSteps(nodeContext({ params: { ...params(doc, { tryOnly: false, saveTrace: 'onFailure' }), aiRepair: false }, credentials: zeta, continueOnFail: true }), engine);
    const kept = strFromU8(unzipSync(new Uint8Array(Buffer.from(out[0][0].binary?.trace?.data ?? '', 'base64')))['trace.trace']);
    expect(kept).toContain('zetacorp.example');
    expect(kept).not.toMatch(/\bzeta\b(?!corp)/);
  });

  it('with no step document it runs nothing and says what the node has', async () => {
    const { engine, tries } = tryEngine();
    const { out } = await run(params(undefined), engine, { credentials: { playwrightBrowserApi: CREDS.playwrightBrowserApi } });
    expect(tries).toHaveLength(0);
    expect(out[0].map((i) => i.json)).toEqual([{ setup: { browser: 'playwrightBrowserApi credential', siteLogin: null, codeWorkflow: false, version: PACKAGE_VERSION } }]);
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
    // Kept in the guard store beside the breaker, by the account's key (no username in it); static data holds nothing.
    expect(await signInsNow()).toHaveLength(10);
    expect(staticData).toEqual({});
    // An hour later the oldest have left the hour.
    const hourAgo = new Date(Date.now() - 61 * 60 * 1000).toISOString();
    await memoryGuardStore().setSignIns(ACCOUNT, Array.from({ length: 10 }, () => hourAgo), 60_000);
    const later = await run(params(DOC), engine, { staticData });
    expect(later.out[0][0].json.try).toBeDefined();
  });

  it('two tries of one account at once cannot both take the last sign-in of the hour: the run lock holds the check', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { engine, tries } = tryEngine(async () => { await gate; return tried(); });
    const runs = [run(params(DOC, { signInsPerHour: 1 }), engine), run(params(DOC, { signInsPerHour: 1 }), engine)];
    // The one turned away by the lock answers while the other still holds it, waiting at the gate.
    await Promise.race(runs);
    release();
    const answers = (await Promise.all(runs)).map((r) => r.out[0][0].json);
    expect(tries).toHaveLength(1);
    expect(answers.filter((a) => a.try)).toHaveLength(1);
    expect(answers.find((a) => !a.try)?.refused).toMatchObject({ code: 'BUSY' });
    expect(await signInsNow()).toHaveLength(1);
    const third = await run(params(DOC, { signInsPerHour: 1 }), engine);
    expect(third.out[0][0].json.refused).toMatchObject({ code: 'SIGN_IN_BUDGET' });
  });

  it('in queue mode, with RPA Redis shared across workers, the budget lives in Redis', async () => {
    const data = new Map<string, string>();
    const client: GuardClient = {
      get: async (key) => data.get(key) ?? null,
      set: async (key, value, options) => { if (options?.condition === 'NX' && data.has(key)) return null; data.set(key, value); return 'OK'; },
      eval: async (_s, { keys: [key], arguments: [value] }) => (data.get(key) === value ? Number(data.delete(key)) : 0),
      del: async (key) => Number(data.delete(key)),
      quit: async () => undefined,
      destroy: () => {},
    };
    const { engine, tries } = tryEngine();
    const p = { ...params(DOC, { signInsPerHour: 2 }), shareAcrossWorkers: true };
    const credentials = { ...CREDS, playwrightRedisApi: { host: 'redis' } };
    const deps = { executionsMode: 'queue', redis: async (): Promise<GuardStore> => guardStoreOnClient(client) };
    for (let k = 0; k < 3; k++) await executeImportSteps(nodeContext({ params: p, credentials }), engine, deps);
    expect(tries).toHaveLength(2);
    const keys = [...data.keys()].filter((k) => k.includes('signins'));
    expect(keys).toHaveLength(1);
    expect(JSON.parse(data.get(keys[0])!)).toHaveLength(2);
    expect(keys[0]).not.toContain(SECRETS.username);
    expect(await signInsNow()).toEqual([]);
  });

  it('a try that signs in nowhere takes nothing from the budget; the setting may raise or remove the limit', async () => {
    const { engine, tries } = tryEngine();
    const noSignIn = { ...DOC, steps: DOC.steps.slice(1) };
    for (let k = 0; k < 12; k++) await run(params(noSignIn), engine);
    expect(await signInsNow()).toEqual([]);
    for (let k = 0; k < 12; k++) await run(params(DOC, { signInsPerHour: 0 }), engine);
    expect(tries).toHaveLength(24);
    expect(await signInsNow()).toEqual([]);
  });

  it('a login the site rejects opens the breaker: the next try is refused before any sign-in, decided by the person', async () => {
    const { engine, tries } = tryEngine(() => tried({ stopped: { code: 'login_failed', message: 'Sign in: the site rejected the login' } }));
    const staticData: IDataObject = {};
    await run(params(DOC), engine, { staticData });
    const { out } = await run(params(DOC), engine, { staticData });
    expect(tries).toHaveLength(1);
    expect(out[0][0].json.refused).toMatchObject({ code: 'LOCKED_OUT', decidedBy: 'person' });
  });

  it('a try that stopped on a login page before typing anything opens no breaker, whatever the page said', async () => {
    const outcomes = [
      tried({ ran: 1, stopped: { code: 'account_locked', message: 'Open orders: too many failed attempts' } }, false),
      tried({ ran: 1, stopped: { code: 'login_failed', message: 'Open orders: the site rejected the login' } }, false),
    ];
    for (const outcome of outcomes) {
      resetGuardsForTests();
      const { engine, tries } = tryEngine(() => outcome);
      const staticData: IDataObject = {};
      await run(params(DOC), engine, { staticData });
      const { out } = await run(params(DOC), engine, { staticData });
      expect(tries, outcome.ok ? outcome.result.stopped?.code : '').toHaveLength(2);
      expect(out[0][0].json.refused).toBeUndefined();
      expect(staticData).toEqual({});
    }
  });

  it('an import whose replay never typed the login opens no breaker; one that typed it does', async () => {
    const failure = (over: Partial<Extract<AdoptResult, { ok: false }>>): AdoptResult => ({
      ok: false, code: 'account_locked', message: 'Open orders: too many failed attempts', violations: [], log: [], blockedRequests: [], durationMs: 1, lane: 'script', ...over,
    });
    const adopting = (result: AdoptResult) => {
      const adoptions: AdoptInput[] = [];
      const engine = Object.assign(fakeEngine(() => { throw new Error('no runTask'); }), {
        adoptDraft: async (input: AdoptInput): Promise<AdoptResult> => { adoptions.push(input); return result; },
      });
      return { engine, adoptions };
    };
    const doc = { ...DOC, steps: DOC.steps.slice(0, 2) };
    const p = { ...params(doc, { tryOnly: false }), aiRepair: false };
    const cases: [boolean, AdoptResult][] = [
      [false, failure({ credentialsSubmitted: false })],
      [false, failure({})],
      [true, failure({ credentialsSubmitted: true })],
      // The proof's replay, after a draft run that signed in and passed.
      [true, failure({ message: `${real.IMPORT_PROOF_FAILED}. Reason: Sign in: too many failed attempts` })],
    ];
    for (const [typed, result] of cases) {
      resetGuardsForTests();
      const { engine, adoptions } = adopting(result);
      const staticData: IDataObject = {};
      await executeImportSteps(nodeContext({ params: p, credentials: CREDS, staticData, continueOnFail: true }), engine);
      const out = await executeImportSteps(nodeContext({ params: p, credentials: CREDS, staticData, continueOnFail: true }), engine);
      const code = ((out[0][0].json.details as IDataObject).drafts as IDataObject[])[0].code;
      expect(adoptions, `typed: ${typed}`).toHaveLength(typed ? 1 : 2);
      expect(code, `typed: ${typed}`).toBe(typed ? 'locked_out' : 'account_locked');
    }
  });

  it('a corrected login keeps the breaker open until it is typed: a budget refusal or a try that typed nothing clears nothing', async () => {
    const corrected = { ...CREDS, playwrightSiteLoginApi: siteLoginData(SITE, 'corrected-password') };
    const notTyped = tried({ ran: 1, stopped: { code: 'policy_violation', message: 'Sign in: signIn refused: not listed' } }, false);
    for (const second of ['not typed', 'budget'] as const) {
      resetGuardsForTests();
      const staticData: IDataObject = {};
      const rejected = tryEngine(() => tried({ ran: 1, stopped: { code: 'login_failed', message: 'Sign in: the site rejected the login' } }));
      await run(params(DOC), rejected.engine, { staticData });
      if (second === 'budget') await memoryGuardStore().setSignIns(ACCOUNT, [new Date().toISOString()], 60 * 60 * 1000);
      const next = tryEngine(() => notTyped);
      const { out } = await run(params(DOC, second === 'budget' ? { signInsPerHour: 1 } : {}), next.engine, { credentials: corrected, staticData });
      if (second === 'budget') expect(out[0][0].json.refused).toMatchObject({ code: 'SIGN_IN_BUDGET' });
      else expect(out[0][0].json.try).toBeDefined();
      // The rejected login is still refused: its breaker was not cleared.
      const again = tryEngine();
      const { out: locked } = await run(params(DOC), again.engine, { staticData });
      expect(again.tries, second).toHaveLength(0);
      expect(locked[0][0].json.refused, second).toMatchObject({ code: 'LOCKED_OUT' });
    }
  });

  it('an import that needs more sign-ins than the setting allows says so up front, and that waiting does not help', async () => {
    const engine = Object.assign(fakeEngine(() => { throw new Error('no runTask'); }), {
      adoptDraft: async (): Promise<AdoptResult> => { throw new Error('not replayed'); },
    });
    const doc = { ...DOC, steps: DOC.steps.slice(0, 2) };
    const p = { ...params(doc, { tryOnly: false, signInsPerHour: 1 }), aiRepair: false };
    const out = await executeImportSteps(nodeContext({ params: p, credentials: CREDS, continueOnFail: true }), engine);
    const details = out[0][0].json.details as IDataObject;
    expect(details).toMatchObject({ code: 'sign_in_budget', guidance: SIGN_IN_BUDGET_TOO_LOW_FIX, decidedBy: 'person' });
    expect(String(out[0][0].json.error)).toMatch(/needs 2 sign-ins of this account.*must be at least 2/);
    expect(String(out[0][0].json.error)).not.toMatch(/allowed in/);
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
    // Its own code, not locked_out: the agent entry answers SIGN_IN_BUDGET, decided by the person.
    const details = out[0][0].json.details as IDataObject;
    expect(details).toMatchObject({ code: 'sign_in_budget', guidance: SIGN_IN_BUDGET_FIX, decidedBy: 'person' });
    expect((details.drafts as IDataObject[])[0]).toMatchObject({ code: 'sign_in_budget' });
    expect(String(out[0][0].json.error)).not.toMatch(/locked_out/);
    expect(real.tryableUpTo).toBeTypeOf('function');
  });
});

describe('the budget gives back what was not used', () => {
  it('a try that ran no step (refused before any browser) takes nothing from the hour', async () => {
    const { engine } = tryEngine(() => ({ ok: true, result: { ran: 0, upTo: 2, total: 3, trace: [], notTried: [], foundRequests: [], files: [], stopped: { code: 'policy_violation', message: 'off the list' } }, signInTried: false }));
    const staticData: IDataObject = {};
    for (let k = 0; k < 12; k++) await run(params(DOC), engine, { staticData });
    expect(await signInsNow()).toEqual([]);
  });

  it('a try the Site Login refused at the sign-in, before anything was typed, takes nothing from the hour', async () => {
    const refusedAtSignIn = tried({ ran: 1, stopped: { code: 'policy_violation', message: 'Sign in: signIn refused: portal.example.com/acme/login is not listed' } }, false);
    const { engine, tries } = tryEngine(() => refusedAtSignIn);
    const staticData: IDataObject = {};
    for (let k = 0; k < 12; k++) {
      const { out } = await run(params(DOC), engine, { staticData });
      expect(out[0][0].json.try, `try ${k + 1}`).toMatchObject({ ran: 1, stopped: { code: 'policy_violation' } });
    }
    expect(tries).toHaveLength(12);
    expect(await signInsNow()).toEqual([]);
    // Nor does it touch the breaker: the next try that reaches the sign-in runs and counts.
    const reached = tryEngine(() => tried({ ran: 1, stopped: { code: 'drift_detected', message: 'Open orders: no element' } }));
    const { out } = await run(params(DOC), reached.engine, { staticData });
    expect(out[0][0].json.try).toBeDefined();
    expect(await signInsNow()).toHaveLength(1);
  });

  it('a try that reached the sign-in counts, whatever came after: the site rejected the login, or a later step failed', async () => {
    const outcomes = [
      tried({ ran: 1, stopped: { code: 'login_failed', message: 'Sign in: the site rejected the login' } }),
      tried({ ran: 2, stopped: { code: 'drift_detected', message: 'Open orders: no element' } }),
    ];
    for (const outcome of outcomes) {
      resetGuardsForTests();
      await memoryGuardStore().setSignIns(ACCOUNT, [], 60_000);
      const { engine } = tryEngine(() => outcome);
      await run(params(DOC), engine, { staticData: {} });
      expect(await signInsNow()).toHaveLength(1);
    }
  });
});
