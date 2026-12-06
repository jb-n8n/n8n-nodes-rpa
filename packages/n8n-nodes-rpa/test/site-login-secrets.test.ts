import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ExpressionError, type ICredentialDataDecryptedObject, type IDataObject, type INodeExecutionData } from 'n8n-workflow';
import * as engineModule from 'n8n-rpa-engine';
import { CREDENTIALS, siteLoginConfig } from '../nodes/Playwright/config.js';
import { siteLoginTestResult } from '../nodes/Playwright/credential-tests.js';
import { BREAKER_KEY, resetGuardsForTests, siteLoginKey } from '../nodes/Playwright/guard.js';
import { siteLoginData } from '../nodes/Playwright/operations/common.js';
import { executeImportSteps } from '../nodes/Playwright/operations/importSteps.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { executeSignSteps } from '../nodes/Playwright/operations/signSteps.js';
import { repairedStepsJson } from '../nodes/Playwright/output.js';
import { APPROVER } from './fixtures.js';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { harness, type HarnessOptions } from './harness.js';
import { ENGINES, resolveForNode, resolveForTest, useEngine, type Store } from './n8n-credential-resolver.js';
import { STEP_PRIVATE_KEY, STEP_SIGNING_DATA, STEP_VERIFY_DATA, stepSignature, verifiesWithStepKey } from './step-keys.js';

afterEach(() => resetGuardsForTests());

// RPA Site Login with external secrets (n8n's `$secrets`): a credential field holds `={{ $secrets.<store>.<name> }}` and
// n8n resolves it when the node reads the credential. These tests give the node its Site Login the way n8n does
// (./n8n-credential-resolver.ts: n8n's expression engines, a real `$json`, n8n-core's `$secrets` rules) over a stub store
// that stands in for a vault. Not covered: a licensed n8n, a real store, a queue-mode worker and a sub-workflow
// (the reference says so); those are the manual check of the release checklist.

/** Obviously synthetic values: this repository's secret scan reads every commit. */
const USER = 'portal-user-for-tests';
const PASSWORD = 'portal-password-for-tests';
const ROTATED = 'portal-password-rotated-for-tests';
const TOTP = 'JBSWY3DPEHPK3PXP';
const TOTP_ROTATED = 'JBSWY3DPEHPK3PXQ';
const TOKEN = 'tok-5d8e3a71';
const LOGIN_URL = 'https://example.com/login';
const BROWSER = { mode: 'playwright', wsUrl: 'wss://browser.example.net/pw', token: TOKEN };
const REFERENCES = {
  loginUrl: LOGIN_URL, username: '={{ $secrets.vault.portal_user }}', password: '={{ $secrets.vault.portal_password }}', totpSecret: '={{ $secrets.vault.portal_totp }}',
};
const LITERALS = { loginUrl: LOGIN_URL, username: USER, password: PASSWORD, totpSecret: TOTP };
const IDS = { playwrightBrowserApi: 'browser-1', playwrightSiteLoginApi: 'site-a', playwrightScriptSigningApi: 'sign-1', rpaStepVerifyApi: 'verify-1' };
const STEPS = {
  name: 'items', version: 3, startUrl: 'https://example.com/list',
  steps: [{ intent: 'Open the list', goto: 'https://example.com/list' }, { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'SKU-\\d{4}' } }],
};
/** A key-pair approval of STEPS for the Site Login 'site-a' on the harness's instance. */
const SIGNATURE = stepSignature(STEPS, { approvedBy: APPROVER, siteLoginId: 'site-a' });
const UNREAD = /secret could not be read/;
const NOT_REACHABLE = 'the credential in use pulls secrets from an external store that is not reachable';
const NOT_FOUND = 'the credential in use tries to use secret from an external store that could not be found';

const vaultOf = (over: Record<string, unknown> = {}): Store => ({ vault: { portal_user: USER, portal_password: PASSWORD, portal_totp: TOTP, ...over } });
const errorOf = (item: INodeExecutionData) => item.json.error as string | undefined;

type Read = (item: number) => Promise<ICredentialDataDecryptedObject>;
/**
 * A node context whose Site Login is read through `read` at every call, so a rotated secret shows on the next run. It
 * holds RPA Step Signing for Sign Steps and RPA Step Verification for Run Steps.
 */
function node(read: Read, over: Pick<HarnessOptions, 'params'> & Partial<HarnessOptions>) {
  const h = harness({
    credentials: { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: LITERALS, playwrightScriptSigningApi: STEP_SIGNING_DATA, rpaStepVerifyApi: STEP_VERIFY_DATA },
    credentialIds: IDS, continueOnFail: true, ...over,
  });
  const original = h.getCredentials.bind(h);
  h.getCredentials = async (type: string, i?: number) => (type === CREDENTIALS.siteLogin ? await read(i ?? 0) : await original(type, i));
  return h;
}
/** The stored credential, read as n8n reads it for the item, from the store as it is at that moment. */
const nodeWith = (stored: ICredentialDataDecryptedObject, store: () => Store | undefined, over: Pick<HarnessOptions, 'params'> & Partial<HarnessOptions>) =>
  node(async (i) => await resolveForNode(stored, store(), over.items ?? [{ json: {} }], i), over);

const signedParams = (over: Record<string, unknown> = {}) => ({
  operation: 'runSteps', steps: STEPS, startUrl: '', requireSignedSteps: true, signature: SIGNATURE, approvedBy: APPROVER, aiRepair: false, goal: '',
  options: { saveTrace: 'never', name: 'items', expectedVersion: 3 }, ...over,
});
const typed = () => harness({
  params: signedParams(), credentials: { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: LITERALS, rpaStepVerifyApi: STEP_VERIFY_DATA }, credentialIds: IDS,
});

// n8n's vm engine runs in isolated-vm 7, which has no build for Node 22 (it needs Node 24 or later), so its block is
// skipped below Node 24; legacy and quickjs run on every Node. CI's packages job runs on Node 22 and on Node 24.
const nodeMajor = Number(process.versions.node.split('.')[0]);
const noIsolatedVmBuild = (engine: string) => engine === 'vm' && nodeMajor < 24;

for (const engineName of ENGINES) {
  describe.skipIf(noIsolatedVmBuild(engineName))(`RPA Site Login with $secrets, n8n's ${engineName} expression engine: Run Steps`, () => {
    beforeAll(async () => await useEngine(engineName));
    afterAll(async () => await useEngine('legacy'));

    it('hands the engine the stored values as a typed Site Login would, and binds the credential id, not a value', async () => {
      const viaStore = fakeEngine(() => scriptOk());
      const direct = fakeEngine(() => scriptOk());
      await executeRunSteps(nodeWith(REFERENCES, () => vaultOf(), { params: signedParams() }), viaStore);
      await executeRunSteps(typed(), direct);
      expect(viaStore.calls[0].secrets).toEqual({ username: USER, password: PASSWORD, totpSecret: TOTP });
      expect(viaStore.calls[0].secrets).toEqual(direct.calls[0].secrets);
      expect(viaStore.calls[0].policy).toEqual(direct.calls[0].policy);
      expect(viaStore.calls[0].trust).toEqual(direct.calls[0].trust);
      expect(viaStore.calls[0].trust.expect).toEqual({ name: 'items', version: 3, siteLoginId: 'site-a' });
    });

    it('a secret chosen by an item under a fixed prefix, and text mixed with a reference: each item signs in as its own account', async () => {
      const stored = {
        ...REFERENCES, username: '={{ $json.account }}', password: "={{ $secrets.vault['portal_' + $json.account] }}", totpSecret: "=prefix-{{ $secrets.vault['totp_' + $json.account] }}",
      };
      const store = { vault: { portal_first: 'first-password-for-tests', portal_second: 'second-password-for-tests', totp_first: 'one', totp_second: 'two' } };
      const items = [{ json: { account: 'first' } }, { json: { account: 'second' } }];
      const engine = fakeEngine(() => scriptOk());
      const out = await executeRunSteps(nodeWith(stored, () => store, { params: signedParams(), items }), engine);
      expect(out[0].map(errorOf)).toEqual([undefined, undefined]);
      expect(engine.calls.map((c) => c.secrets)).toEqual([
        { username: 'first', password: 'first-password-for-tests', totpSecret: 'prefix-one' }, { username: 'second', password: 'second-password-for-tests', totpSecret: 'prefix-two' },
      ]);
    });

    it('a secret n8n cannot read stops the item before any sign-in, and says why', async () => {
      const cases: [string, Store | undefined, string[] | undefined, string][] = [
        ['a secret missing from the store', vaultOf({ portal_password: undefined, portal_user: USER }), undefined, NOT_FOUND],
        ['a store that is not connected', {}, undefined, NOT_REACHABLE],
        ['no external secrets set up (not licensed)', undefined, undefined, NOT_REACHABLE],
        ["a store the credential's project may not use", vaultOf(), ['other'], NOT_REACHABLE],
      ];
      for (const [label, store, accessible, why] of cases) {
        const stored = label.startsWith('a secret missing') ? { ...REFERENCES, password: '={{ $secrets.vault.nope }}' } : REFERENCES;
        const engine = fakeEngine(() => scriptOk());
        const staticData: IDataObject = {};
        const h = node(async (i) => await resolveForNode(stored, store, [{ json: {} }], i, accessible), { params: signedParams(), staticData });
        const out = await executeRunSteps(h, engine);
        expect(engine.calls, label).toHaveLength(0);
        expect(errorOf(out[0][0]), label).toMatch(UNREAD);
        expect(errorOf(out[0][0]), label).toContain('Could not load secrets');
        expect(errorOf(out[0][0])?.toLowerCase(), label).toContain(why);
        expect(errorOf(out[0][0]), label).not.toContain('[Error resolving credentials]');
        expect(JSON.stringify(out), label).not.toMatch(/\$secrets/);
        // The breaker is left as it was: a store that fails is no failed login.
        expect(staticData, label).toEqual({});
      }
    });
  });
}

describe('a rotated secret', () => {
  const run = async (stored: ICredentialDataDecryptedObject, vault: () => Store, engine: ReturnType<typeof fakeEngine>, staticData: IDataObject) =>
    (await executeRunSteps(nodeWith(stored, vault, { params: signedParams(), staticData }), engine))[0];

  it('reaches the next run; the signature binding and the breaker key stay as they were', async () => {
    let vault = vaultOf();
    const engine = fakeEngine(() => scriptOk());
    const staticData: IDataObject = {};
    await run(REFERENCES, () => vault, engine, staticData);
    vault = vaultOf({ portal_password: ROTATED });
    await run(REFERENCES, () => vault, engine, staticData);
    expect(engine.calls.map((c) => c.secrets?.password)).toEqual([PASSWORD, ROTATED]);
    expect(engine.calls[1].trust).toEqual(engine.calls[0].trust);
  });

  it('a password the site refused gets one new try once it is rotated; before that the account stays locked out', async () => {
    let vault = vaultOf();
    const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
    const staticData: IDataObject = {};
    expect(errorOf((await run(REFERENCES, () => vault, engine, staticData))[0])).toMatch(/^login_failed/);
    expect(errorOf((await run(REFERENCES, () => vault, engine, staticData))[0])).toMatch(/^locked_out/);
    expect(engine.calls).toHaveLength(1);
    expect(Object.keys(staticData[BREAKER_KEY] as IDataObject)).toEqual([siteLoginKey('site-a', USER)]);
    vault = vaultOf({ portal_password: ROTATED });
    expect(errorOf((await run(REFERENCES, () => vault, engine, staticData))[0])).toMatch(/^login_failed/);
    expect(engine.calls).toHaveLength(2);
    expect(engine.calls[1].secrets?.password).toBe(ROTATED);
  });

  it('a rotated TOTP Secret gets one new try as well', async () => {
    let vault = vaultOf();
    const engine = fakeEngine(() => taskFail('auth_blocked', "Sign in: detected:mfa_totp: the site refused the code made from the Site Login's TOTP Secret: check that it is this account's key, and that the n8n host's clock is right"));
    const staticData: IDataObject = {};
    await run(REFERENCES, () => vault, engine, staticData);
    expect(errorOf((await run(REFERENCES, () => vault, engine, staticData))[0])).toMatch(/^locked_out/);
    expect(engine.calls).toHaveLength(1);
    vault = vaultOf({ portal_totp: TOTP_ROTATED });
    await run(REFERENCES, () => vault, engine, staticData);
    expect(engine.calls).toHaveLength(2);
    expect(engine.calls[1].secrets?.totpSecret).toBe(TOTP_ROTATED);
  });

  it('a new user name is another account, with its own breaker', async () => {
    let vault = vaultOf();
    const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
    const staticData: IDataObject = {};
    await run(REFERENCES, () => vault, engine, staticData);
    vault = vaultOf({ portal_user: 'other-user-for-tests' });
    expect(errorOf((await run(REFERENCES, () => vault, engine, staticData))[0])).toMatch(/^login_failed/);
    expect(engine.calls).toHaveLength(2);
    expect(Object.keys(staticData[BREAKER_KEY] as IDataObject).sort()).toEqual([siteLoginKey('site-a', USER), siteLoginKey('site-a', 'other-user-for-tests')].sort());
  });

  it('is in no output item and in no static data (the breaker keeps a salted hash of the login, never the values)', async () => {
    const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
    const staticData: IDataObject = {};
    const out = await run(REFERENCES, () => vaultOf(), engine, staticData);
    const text = JSON.stringify([out, staticData]);
    for (const secret of [PASSWORD, TOTP]) expect(text).not.toContain(secret);
    expect(JSON.stringify(staticData[BREAKER_KEY])).toContain('"salt"');
    expect((out[0].json.details as IDataObject).account).toBe(USER);
  });
});

describe('a secret that cannot be read never reaches the browser: text n8n left in a field', () => {
  // What a field holds when n8n did not resolve it (no external secrets in this process, or the "=" was lost). The shapes
  // are the ones a reviewer tried against n8n's own detector.
  const SHAPES = [
    '{{ $secrets.vault.pw }}', '{{$secrets.vault.pw}}', '{{ $secrets["vault"]["p}w"] }}', '{{ {a:1}.a && $secrets.vault.pw }}',
    '{{ (() => { return $secrets.vault.pw })() }}', '{{ $SECRETS.vault.pw }}', '{{ $secrets.vault.pw }', '{{ {{ $secrets.vault.pw }} }}', '{{\n$secrets.vault.pw\n}}',
    '$secrets.vault.pw', '{ $secrets.vault.pw }', '=$secrets.vault.pw', '={{ $secrets["vault"].pw }}', 'prefix-{{ $secrets.vault.pw }}', '{{ $secrets [ "vault" ] }}',
  ];
  const FIELDS = [['username', 'Username'], ['password', 'Password'], ['totpSecret', 'TOTP Secret']] as const;

  it('every shape in every field is refused by siteLoginConfig, naming the field', () => {
    for (const [field, label] of FIELDS) {
      for (const shape of SHAPES) {
        expect(() => siteLoginConfig({ ...LITERALS, [field]: shape }), `${field} ${shape}`).toThrow(new RegExp(`^The ${label} of the RPA Site Login still holds a \\$secrets reference: its secret could not be read, so no sign-in was tried`));
      }
    }
  });

  it('the run never reaches the engine, and the credential test fails the same way', async () => {
    for (const [field] of FIELDS) {
      for (const shape of SHAPES) {
        const engine = fakeEngine(() => scriptOk());
        const h = harness({
          params: signedParams(), credentialIds: IDS, continueOnFail: true,
          credentials: { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: { ...LITERALS, [field]: shape }, rpaStepVerifyApi: STEP_VERIFY_DATA },
        });
        const out = await executeRunSteps(h, engine);
        expect(engine.calls, `${field} ${shape}`).toHaveLength(0);
        expect(errorOf(out[0][0]), `${field} ${shape}`).toMatch(UNREAD);
        const test = siteLoginTestResult({ ...LITERALS, [field]: shape });
        expect([test.status, test.message], `${field} ${shape}`).toEqual(['Error', expect.stringMatching(UNREAD)]);
      }
    }
  });

  it('a password that only looks a little like a reference is still a password', () => {
    for (const plain of ['{{ not a reference }}', 'pa{{ss}}$secrets', '=starts-with-equals', '$secretsauce1', 'my $secrets are safe', '{{ $json.password }}', 'a$secrets']) {
      expect(siteLoginConfig({ ...LITERALS, password: plain }).secrets.password, plain).toBe(plain);
    }
  });
});

describe('what n8n hands over that is not text', () => {
  const store = { vault: { portal_user: USER, portal_password: PASSWORD, portal_totp: TOTP, num: 1234, obj: { a: 'b' }, empty: '', nothing: null } } as Store;
  const read = async (over: Record<string, unknown>) => await resolveForNode({ ...REFERENCES, ...over } as ICredentialDataDecryptedObject, store);

  it('a TOTP Secret that is present but not text is refused before any sign-in', async () => {
    for (const reference of ['={{ $secrets.vault.num }}', '={{ $secrets.vault.obj }}', '={{ $secrets.vault.nothing }}']) {
      const engine = fakeEngine(() => scriptOk());
      const h = node(async (i) => await resolveForNode({ ...REFERENCES, totpSecret: reference }, store, [{ json: {} }], i), { params: signedParams() });
      const out = await executeRunSteps(h, engine);
      expect(engine.calls, reference).toHaveLength(0);
      expect(errorOf(out[0][0]), reference).toMatch(/^The TOTP Secret of the RPA Site Login came back as something other than text, so no sign-in was tried/);
    }
    for (const value of [null, {}, [], 123, true]) {
      expect(() => siteLoginConfig({ ...LITERALS, totpSecret: value } as never), String(value)).toThrow(/something other than text/);
    }
  });

  it('an empty or missing TOTP Secret is a Site Login without one: the run goes on and the site decides', async () => {
    for (const totpSecret of ['', undefined]) {
      expect(siteLoginConfig({ ...LITERALS, totpSecret } as never).secrets).toEqual({ username: USER, password: PASSWORD });
    }
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(node(async (i) => await resolveForNode({ ...REFERENCES, totpSecret: '={{ $secrets.vault.empty }}' }, store, [{ json: {} }], i), { params: signedParams() }), engine);
    expect(engine.calls[0].secrets).toEqual({ username: USER, password: PASSWORD });
  });

  it('a Username or Password that came back empty or not as text says so, and that the reference may be wrong', async () => {
    for (const field of ['username', 'password']) {
      for (const reference of ['={{ $secrets.vault.empty }}', '={{ $secrets.vault.num }}', '={{ $secrets.vault.obj }}', '={{ $secrets.vault.nothing }}']) {
        const engine = fakeEngine(() => scriptOk());
        const h = node(async (i) => await resolveForNode({ ...REFERENCES, [field]: reference }, store, [{ json: {} }], i), { params: signedParams() });
        const out = await executeRunSteps(h, engine);
        expect(engine.calls, `${field} ${reference}`).toHaveLength(0);
        expect(errorOf(out[0][0]), `${field} ${reference}`).toMatch(/^Username and Password are required: one came back empty or not as text\. If it is a \$secrets reference/);
      }
    }
    expect((await read({})).password).toBe(PASSWORD);
  });
});

describe('the error n8n throws when it cannot read a secret', () => {
  const reading = (failure: unknown) => ({ getCredentials: async () => await Promise.reject(failure) }) as never;
  const unread = (message: string, description?: string) => new ExpressionError(message, description === undefined ? {} : { description });

  it("keeps n8n's message and its description, and drops the suffix n8n adds", async () => {
    const error = unread('Could not load secrets [Error resolving credentials]', 'The credential in use tries to use secret from an external store that could not be found');
    const failure = await siteLoginData(reading(error), 0).catch((e: unknown) => e as Error);
    expect(failure.message).toBe(
      "The RPA Site Login's secret could not be read (Could not load secrets: The credential in use tries to use secret from an external store that could not be found), so no sign-in was tried. Check that external secrets is set up on this n8n (and on every worker) and that the secret exists.",
    );
    expect(failure.message).not.toContain('[Error resolving credentials]');
    expect(failure.name).toBe('ConfigError');
  });

  it('also names the error of Engine v2, which has no external secrets', async () => {
    const failure = await siteLoginData(reading(new Error('External secrets ($secrets) are not supported on Engine v2 yet')), 0).catch((e: unknown) => e as Error);
    expect(failure.message).toMatch(/^The RPA Site Login's secret could not be read \(External secrets \(\$secrets\) are not supported on Engine v2 yet\), so no sign-in was tried/);
  });

  it('lets any other error through unchanged, whatever words it has', async () => {
    for (const failure of [
      new Error('Redis AUTH failed: wrong secret for user default'), new Error('AWS Secrets Manager: ThrottlingException'), new Error('Could not load secrets from the vault'),
      unread('Node "RPA" does not have any credentials of type "playwrightSiteLoginApi" set'), 'secret', undefined, { message: 'Could not load secrets' },
    ]) {
      await expect(siteLoginData(reading(failure), 0), String(failure)).rejects.toBe(failure);
    }
    // An error that merely contains "secret" in an item field's name (a different failure of the same resolution).
    const item = new Error('Cannot read properties of undefined (reading "secret") [Error resolving credentials]');
    await expect(siteLoginData(reading(item), 0)).rejects.toBe(item);
  });

  it('through n8n: a Site Login read from items that cannot be evaluated is not called a secret failure', async () => {
    const h = nodeWith({ ...REFERENCES, username: '={{ $json.creds.secret }}' }, () => vaultOf(), { params: signedParams(), items: [{ json: {} }] });
    const engine = fakeEngine(() => scriptOk());
    const out = await executeRunSteps(h, engine);
    expect(engine.calls).toHaveLength(0);
    expect(errorOf(out[0][0])).not.toMatch(UNREAD);
  });
});

describe('Import Steps reads the Site Login through the same path', () => {
  const doc = {
    name: 'orders', startUrl: 'https://example.com/login',
    steps: [{ intent: 'Sign in', signIn: { username: { label: 'User' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } } }],
  };
  const params = (tryOnly: boolean) => ({
    operation: 'importSteps', source: 'steps', inputFrom: 'text', sourceText: JSON.stringify(doc), stepsName: 'orders', startUrl: '', aiRepair: false, goal: '', idPattern: '',
    options: { tryOnly, saveTrace: 'never' },
  });
  for (const [label, tryOnly] of [['Import Steps (import)', false], ['Import Steps with Try Only', true]] as const) {
    it(`${label}: an unread secret stops the item with the unread message and no engine call`, async () => {
      let calls = 0;
      const engine = Object.assign(fakeEngine(() => { calls++; throw new Error('no run'); }), {
        tryDraft: async () => { calls++; throw new Error('no try'); }, adoptDraft: async () => { calls++; throw new Error('no adopt'); }, runTask: async () => { calls++; throw new Error('no run'); },
      });
      const h = node(async (i) => await resolveForNode(REFERENCES, {}, [{ json: {} }], i), { params: params(tryOnly) });
      const out = await executeImportSteps(h, engine);
      expect(calls).toBe(0);
      expect(JSON.stringify(out)).toMatch(UNREAD);
      expect(JSON.stringify(out)).not.toContain('[Error resolving credentials]');
    });
  }
});

describe('Sign Steps and the credential test with $secrets', () => {
  const sign = fakeEngine(() => {
    throw new Error('Sign Steps never opens a browser');
  });
  const item = () => ({
    json: repairedStepsJson(sign, {
      name: 'items', baseVersion: 1, version: 2, steps: { ...STEPS, version: 2 }, hash: engineModule.scriptHash({ ...STEPS, version: 2 }),
      evidence: { count: 3, total: 3, diff: { missing: [], extra: [] } }, changes: [], safetyFlags: [], screenshots: {},
    }),
  });
  const signParams = { operation: 'signSteps', approved: true, approverId: APPROVER, approverAllowlist: APPROVER };
  const NOW = () => new Date('2026-12-02T09:00:00.000Z');

  it('signs for the Site Login by its id: the signature does not depend on any value read from the store', async () => {
    const signatures: string[] = [];
    for (const password of [PASSWORD, ROTATED]) {
      const out = await executeSignSteps(nodeWith(REFERENCES, () => vaultOf({ portal_password: password }), { params: signParams, items: [item()] }), sign, NOW);
      expect(out[0][0].json.status).toBe('active');
      signatures.push(out[0][0].json.signature as string);
    }
    expect(signatures[0]).toBe(signatures[1]);
    expect(verifiesWithStepKey({ ...STEPS, version: 2 }, signatures[0], { approvedBy: APPROVER, siteLoginId: 'site-a', now: NOW() })).toBe(true);
  });

  it('refuses to sign when n8n cannot read a secret, with the unread message', async () => {
    for (const store of [{}, undefined] as (Store | undefined)[]) {
      const out = await executeSignSteps(nodeWith(REFERENCES, () => store, { params: signParams, items: [item()] }), sign, NOW);
      expect(String(out[0][0].json.error ?? out[0][0].json.message)).toMatch(UNREAD);
      expect(out[0][0].json.signature).toBeUndefined();
    }
  });

  it('signs with an empty resolved Username and Password (no sign-in happens), but not with an unread reference', async () => {
    const empty = { ...REFERENCES, username: '={{ $secrets.vault.empty }}', password: '={{ $secrets.vault.empty }}' };
    const out = await executeSignSteps(nodeWith(empty, () => vaultOf({ empty: '' }), { params: signParams, items: [item()] }), sign, NOW);
    expect(out[0][0].json.status).toBe('active');
    const text: string[] = [];
    for (const shape of ['{{ $secrets.vault.pw }}', '=$secrets.vault.pw']) {
      const h = harness({ params: signParams, items: [item()], credentials: { playwrightScriptSigningApi: STEP_SIGNING_DATA, playwrightSiteLoginApi: { ...LITERALS, password: shape } }, credentialIds: IDS, continueOnFail: true });
      const refused = await executeSignSteps(h, sign, NOW);
      text.push(String(refused[0][0].json.message));
      expect(refused[0][0].json.signature).toBeUndefined();
    }
    expect(text.every((t) => UNREAD.test(t))).toBe(true);
  });

  it('masks the resolved secrets in what it shows, as it masks typed ones: steps that type them are refused and never echoed', async () => {
    const typing = { ...STEPS, version: 2, steps: [...STEPS.steps, { intent: 'Type the code', fill: { field: { label: 'Code' }, value: PASSWORD } }, { intent: 'Type the key', fill: { field: { label: 'Key' }, value: TOTP } }] };
    const typedItem = { json: repairedStepsJson(sign, { name: 'items', baseVersion: 1, version: 2, steps: typing, hash: engineModule.scriptHash(typing), evidence: { count: 3, total: 3, diff: { missing: [], extra: [] } }, changes: [], safetyFlags: [], screenshots: {} }) };
    const out = await executeSignSteps(nodeWith(REFERENCES, () => vaultOf(), { params: signParams, items: [typedItem] }), sign, NOW);
    expect(out[0][0].json.signature).toBeUndefined();
    expect(String(out[0][0].json.message)).toMatch(/^Sign Steps refused: /);
    for (const secret of [PASSWORD, TOTP, STEP_PRIVATE_KEY]) expect(JSON.stringify(out)).not.toContain(secret);
  });

  it("Test connection: the values n8n resolved are checked and shown nowhere; an unread secret is n8n's own message", async () => {
    const resolved = await resolveForTest(REFERENCES, vaultOf());
    const result = siteLoginTestResult(resolved);
    expect(result.status).toBe('OK');
    for (const secret of [PASSWORD, TOTP, USER]) expect(JSON.stringify(result)).not.toContain(secret);
    // n8n's tester returns the message of the error it gets, here without the suffix a run's read adds.
    const failure = await resolveForTest(REFERENCES, {}).catch((e: unknown) => e as Error);
    expect(failure.message).toBe('Could not load secrets');
    // It does not apply the project's restriction on stores, which only a run's read does: the first run is the real check.
    expect((await resolveForTest(REFERENCES, vaultOf())).password).toBe(PASSWORD);
    await expect(resolveForNode(REFERENCES, vaultOf(), [{ json: {} }], 0, ['other'])).rejects.toThrow('Could not load secrets');
  });
});
