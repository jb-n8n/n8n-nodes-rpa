import { afterEach, describe, expect, it } from 'vitest';
import { ExpressionError, NodeHelpers, Workflow, type ICredentialDataDecryptedObject, type IDataObject, type INodeExecutionData } from 'n8n-workflow';
import * as engineModule from 'n8n-rpa-engine';
import { PlaywrightSiteLoginApi } from '../credentials/PlaywrightSiteLoginApi.credentials.js';
import { CREDENTIALS, siteLoginConfig } from '../nodes/Playwright/config.js';
import { siteLoginTestResult } from '../nodes/Playwright/credential-tests.js';
import { BREAKER_KEY, resetGuardsForTests, siteLoginKey } from '../nodes/Playwright/guard.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { executeSignSteps } from '../nodes/Playwright/operations/signSteps.js';
import { repairedStepsJson } from '../nodes/Playwright/output.js';
import { APPROVER } from './fixtures.js';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { harness, type HarnessOptions } from './harness.js';

afterEach(() => resetGuardsForTests());

// RPA Site Login with external secrets (n8n's `$secrets`): a credential field holds `={{ $secrets.<provider>.<name> }}`
// and n8n resolves it when the node reads the credential. These tests resolve it the way n8n 2.45's credentials helper
// does (the real expression engine of n8n-workflow, the same `$secrets` proxy rules, the same error) over a stub store
// that stands in for a vault. What they cannot cover (a licensed n8n, a real vault, a worker) is in the reference.

/** Obviously synthetic values: this repository's secret scan reads every commit. */
const USER = 'portal-user-for-tests';
const PASSWORD = 'portal-password-for-tests';
const ROTATED = 'portal-password-rotated-for-tests';
const TOTP = 'JBSWY3DPEHPK3PXP';
const KEY = 'secrets-signing-key-0123456789abcdef';
const TOKEN = 'tok-5d8e3a71';
const SIGNATURE = 'ab'.repeat(32);
const LOGIN_URL = 'https://example.com/login';
const BROWSER = { mode: 'playwright', wsUrl: 'wss://browser.example.net/pw', token: TOKEN };
const REFERENCES = {
  loginUrl: LOGIN_URL, username: '={{ $secrets.vault.portal_user }}', password: '={{ $secrets.vault.portal_password }}', totpSecret: '={{ $secrets.vault.portal_totp }}',
};
const LITERALS = { loginUrl: LOGIN_URL, username: USER, password: PASSWORD, totpSecret: TOTP };
const IDS = { playwrightBrowserApi: 'browser-1', playwrightSiteLoginApi: 'site-a', playwrightScriptSigningApi: 'sign-1' };
const STEPS = {
  name: 'items', version: 3, startUrl: 'https://example.com/list',
  steps: [{ intent: 'Open the list', goto: 'https://example.com/list' }, { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'SKU-\\d{4}' } }],
};
const UNREAD = /secret could not be read/;

type Vault = Record<string, Record<string, string>>;
const vaultOf = (password = PASSWORD): Vault => ({ vault: { portal_user: USER, portal_password: password, portal_totp: TOTP } });
const noNode = { id: '1', name: 'credential', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [0, 0], parameters: {} } as never;
const noTypes = { getByName: () => ({ description: { properties: [] } }), getByNameAndVersion: () => ({ description: { properties: [] } }), getKnownTypes: () => ({}) } as never;

/** n8n-core's `$secrets`: a missing provider or secret is an error, never undefined (get-secrets-proxy.js). */
function secretsProxy(store: Vault | undefined): unknown {
  const unreadable = (description: string) => new ExpressionError('Could not load secrets', { description });
  return new Proxy({}, {
    get(_target, provider) {
      if (typeof provider !== 'string') return {};
      const secrets = store?.[provider];
      if (!secrets) throw unreadable('The credential in use pulls secrets from an external store that is not reachable');
      return new Proxy({}, {
        get(_inner, name) {
          if (typeof name !== 'string') return undefined;
          if (!(name in secrets)) throw unreadable('The credential in use tries to use secret from an external store that could not be found');
          return secrets[name];
        },
      });
    },
  });
}

/**
 * What ctx.getCredentials gives a node for a stored credential: defaults filled in (getNodeParameters), then every
 * expression resolved with `$secrets` (and `$item`, standing in for the item's `$json`, which needs n8n's full data proxy) available, as CredentialsHelper.applyDefaultsAndOverwrites
 * does. A failed resolution appends " [Error resolving credentials]" to the error, as n8n does.
 */
async function resolveLikeN8n(stored: ICredentialDataDecryptedObject, store: Vault | undefined, item: IDataObject = {}): Promise<ICredentialDataDecryptedObject> {
  const props = new PlaywrightSiteLoginApi().properties;
  const withDefaults = NodeHelpers.getNodeParameters(props, stored as never, true, false, null, null) ?? {};
  const workflow = new Workflow({ nodes: [noNode], connections: {}, active: false, nodeTypes: noTypes });
  const expression = workflow.expression as unknown as { acquireIsolate?: () => Promise<void>; releaseIsolate?: () => Promise<void> };
  await expression.acquireIsolate?.();
  try {
    return workflow.expression.getComplexParameterValue(noNode, withDefaults, 'internal', { $secrets: secretsProxy(store), $item: item } as never, undefined, undefined, {}) as ICredentialDataDecryptedObject;
  } catch (error) {
    if (error instanceof Error) error.message += ' [Error resolving credentials]';
    throw error;
  } finally {
    await expression.releaseIsolate?.();
  }
}

/** A node context whose Site Login is read through the n8n resolution above, at every call, so a rotated secret shows on the next run. */
function nodeWith(stored: ICredentialDataDecryptedObject, store: () => Vault | undefined, over: Pick<HarnessOptions, 'params'> & Partial<HarnessOptions>) {
  const h = harness({
    credentials: { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: LITERALS, playwrightScriptSigningApi: { secretKey: KEY } }, credentialIds: IDS, continueOnFail: true, ...over,
  });
  const read = h.getCredentials.bind(h);
  h.getCredentials = async (type: string, i?: number) => {
    if (type !== CREDENTIALS.siteLogin) return await read(type, i);
    return await resolveLikeN8n(stored, store(), (over.items ?? [{ json: {} }])[i ?? 0]?.json);
  };
  return h;
}

const signedParams = (over: Record<string, unknown> = {}) => ({
  operation: 'runSteps', steps: STEPS, startUrl: '', requireSignedSteps: true, signature: SIGNATURE, approvedBy: APPROVER, aiRepair: false, goal: '',
  options: { saveTrace: 'never', name: 'items', expectedVersion: 3 }, ...over,
});
const errorOf = (item: INodeExecutionData) => item.json.error as string | undefined;

describe('the test double resolves like n8n', () => {
  it('turns a $secrets reference into the stored value, and a missing one into n8n\'s error', async () => {
    expect(await resolveLikeN8n(REFERENCES, vaultOf())).toMatchObject({ username: USER, password: PASSWORD, totpSecret: TOTP, loginUrl: LOGIN_URL });
    await expect(resolveLikeN8n(REFERENCES, {})).rejects.toThrow('Could not load secrets [Error resolving credentials]');
    await expect(resolveLikeN8n({ ...REFERENCES, password: '={{ $secrets.vault.nope }}' }, vaultOf())).rejects.toThrow('Could not load secrets');
    // A value saved without the leading "=" is plain text to n8n: it is never resolved.
    expect((await resolveLikeN8n({ ...REFERENCES, password: '{{ $secrets.vault.portal_password }}' }, vaultOf())).password).toBe('{{ $secrets.vault.portal_password }}');
  });
});

describe('RPA Site Login fields that are $secrets expressions: Run Steps', () => {
  it('hands the engine the stored values, as a typed Site Login would, and binds the credential id, not a value', async () => {
    const viaVault = fakeEngine(() => scriptOk());
    const typed = fakeEngine(() => scriptOk());
    const h = nodeWith(REFERENCES, () => vaultOf(), { params: signedParams() });
    await executeRunSteps(h, viaVault);
    await executeRunSteps(harness({ params: signedParams(), credentials: { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: LITERALS, playwrightScriptSigningApi: { secretKey: KEY } }, credentialIds: IDS }), typed);
    expect(viaVault.calls[0].secrets).toEqual({ username: USER, password: PASSWORD, totpSecret: TOTP });
    expect(viaVault.calls[0].secrets).toEqual(typed.calls[0].secrets);
    expect(viaVault.calls[0].policy).toEqual(typed.calls[0].policy);
    expect(viaVault.calls[0].trust).toEqual(typed.calls[0].trust);
    expect(viaVault.calls[0].trust.expect).toEqual({ name: 'items', version: 3, siteLoginId: 'site-a' });
  });

  it('a username that is an item expression and a password from the vault: each item signs in as its own account', async () => {
    const stored = { ...REFERENCES, username: '={{ $item.account }}' };
    const engine = fakeEngine(() => scriptOk());
    const items = [{ json: { account: 'first-account-for-tests' } }, { json: { account: 'second-account-for-tests' } }];
    const out = await executeRunSteps(nodeWith(stored, () => vaultOf(), { params: signedParams(), items }), engine);
    expect(out[0].map(errorOf)).toEqual([undefined, undefined]);
    expect(engine.calls.map((c) => c.secrets)).toEqual([
      { username: 'first-account-for-tests', password: PASSWORD, totpSecret: TOTP }, { username: 'second-account-for-tests', password: PASSWORD, totpSecret: TOTP },
    ]);
  });

  it('a rotated secret reaches the next run; the signature binding stays as it was', async () => {
    let vault = vaultOf();
    const engine = fakeEngine(() => scriptOk());
    const staticData: IDataObject = {};
    const run = async () => await executeRunSteps(nodeWith(REFERENCES, () => vault, { params: signedParams(), staticData }), engine);
    await run();
    vault = vaultOf(ROTATED);
    await run();
    expect(engine.calls.map((c) => c.secrets?.password)).toEqual([PASSWORD, ROTATED]);
    expect(engine.calls[1].trust).toEqual(engine.calls[0].trust);
  });

  it('a rotated password gets one new try after the site refused the old one, and a run before the rotation stays locked out', async () => {
    let vault = vaultOf();
    const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
    const staticData: IDataObject = {};
    const run = async () => (await executeRunSteps(nodeWith(REFERENCES, () => vault, { params: signedParams(), staticData }), engine))[0];
    expect(errorOf((await run())[0])).toMatch(/^login_failed/);
    expect(errorOf((await run())[0])).toMatch(/^locked_out/);
    expect(engine.calls).toHaveLength(1);
    expect(Object.keys(staticData[BREAKER_KEY] as IDataObject)).toEqual([siteLoginKey('site-a', USER)]);
    vault = vaultOf(ROTATED);
    expect(errorOf((await run())[0])).toMatch(/^login_failed/);
    expect(engine.calls).toHaveLength(2);
    expect(engine.calls[1].secrets?.password).toBe(ROTATED);
    // Neither secret is kept in static data.
    expect(JSON.stringify(staticData)).not.toContain(PASSWORD);
    expect(JSON.stringify(staticData)).not.toContain(ROTATED);
  });

  it('masks the secrets as a typed Site Login does: the engine masker gets the resolved values', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(nodeWith(REFERENCES, () => vaultOf(), { params: signedParams() }), engine);
    const { password, totpSecret, username } = engine.calls[0].secrets ?? {};
    const masker = engineModule.createMasker([password, totpSecret], { username });
    const shown = masker.mask(`typed ${PASSWORD}, key ${TOTP}, base64 ${Buffer.from(PASSWORD).toString('base64')}, user ${USER}`);
    for (const secret of [PASSWORD, TOTP, Buffer.from(PASSWORD).toString('base64')]) expect(shown).not.toContain(secret);
    expect(shown).toBe(engineModule.createMasker([PASSWORD, TOTP], { username: USER }).mask(`typed ${PASSWORD}, key ${TOTP}, base64 ${Buffer.from(PASSWORD).toString('base64')}, user ${USER}`));
  });
});

describe('a secret that cannot be read never reaches the browser', () => {
  const noLogin = (out: INodeExecutionData[][], engine: { calls: unknown[] }) => {
    expect(engine.calls).toHaveLength(0);
    return out[0][0];
  };

  it('a secret missing from the store, or a store n8n cannot reach (not licensed, not connected): the item says the secret could not be read', async () => {
    for (const store of [{}, undefined, { vault: { portal_user: USER, portal_totp: TOTP } }] as (Vault | undefined)[]) {
      const engine = fakeEngine(() => scriptOk());
      const item = noLogin(await executeRunSteps(nodeWith(REFERENCES, () => store, { params: signedParams() }), engine), engine);
      expect(errorOf(item)).toMatch(UNREAD);
      expect(errorOf(item)).toMatch(/no sign-in was tried/i);
      expect(errorOf(item)).toContain('Could not load secrets');
      expect(JSON.stringify(item)).not.toMatch(/\$secrets/);
    }
  });

  it('a field that still holds the expression text is refused, never typed: with or without the "=", in the user name, the password and the TOTP Secret', async () => {
    const text = '{{ $secrets.vault.portal_password }}';
    for (const field of ['username', 'password', 'totpSecret']) {
      for (const stored of [`=${text}`, text, `prefix-${text}`, `={{ $secrets["vault"]["portal_password"] }}`]) {
        // n8n handed the node the text as it is (no external secrets in this process, or the "=" was lost).
        const engine = fakeEngine(() => scriptOk());
        const h = harness({
          params: signedParams(), credentialIds: IDS, continueOnFail: true,
          credentials: { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: { ...LITERALS, [field]: stored }, playwrightScriptSigningApi: { secretKey: KEY } },
        });
        const item = noLogin(await executeRunSteps(h, engine), engine);
        expect(errorOf(item), `${field} ${stored}`).toMatch(UNREAD);
        expect(errorOf(item), field).toContain({ username: 'Username', password: 'Password', totpSecret: 'TOTP Secret' }[field]);
      }
    }
  });

  it('a secret that is empty in the store is a missing password, not a login', async () => {
    const engine = fakeEngine(() => scriptOk());
    const item = noLogin(await executeRunSteps(nodeWith(REFERENCES, () => vaultOf(''), { params: signedParams() }), engine), engine);
    expect(errorOf(item)).toBe('Username and Password are required');
  });

  it('no error carries a value of the store', async () => {
    const engine = fakeEngine(() => scriptOk());
    const item = noLogin(await executeRunSteps(nodeWith(REFERENCES, () => ({ vault: { portal_user: USER } }), { params: signedParams() }), engine), engine);
    for (const secret of [PASSWORD, TOTP, KEY, TOKEN]) expect(JSON.stringify(item)).not.toContain(secret);
  });
});

describe('RPA Site Login with $secrets: Sign Steps and the credential test', () => {
  const sign = fakeEngine(() => {
    throw new Error('Sign Steps never opens a browser');
  });
  const item = () => ({ json: repairedStepsJson(sign, { name: 'items', baseVersion: 1, version: 2, steps: { ...STEPS, version: 2 }, hash: engineModule.scriptHash({ ...STEPS, version: 2 }), evidence: { count: 3, total: 3, diff: { missing: [], extra: [] } }, changes: [], safetyFlags: [], screenshots: {} }) });
  const signParams = { operation: 'signSteps', approved: true, approverId: APPROVER, approverAllowlist: APPROVER };

  it('signs for the Site Login by its id: the signature does not depend on any value read from the store', async () => {
    const records: unknown[] = [];
    for (const password of [PASSWORD, ROTATED]) {
      const h = nodeWith(REFERENCES, () => vaultOf(password), { params: signParams, items: [item()] });
      const out = await executeSignSteps(h, sign, () => new Date('2026-12-02T09:00:00.000Z'));
      expect(out[0][0].json.status).toBe('active');
      records.push(out[0][0].json.signature);
    }
    expect(records[0]).toBe(records[1]);
    expect(engineModule.verifyScript({ ...STEPS, version: 2 }, KEY, { approvedBy: APPROVER, siteLoginId: 'site-a', signature: records[0] as string })).toBe(true);
  });

  it('refuses to sign when a field is a $secrets expression n8n could not resolve, and says so', async () => {
    for (const store of [{}, undefined] as (Vault | undefined)[]) {
      const h = nodeWith(REFERENCES, () => store, { params: signParams, items: [item()] });
      const out = await executeSignSteps(h, sign, () => new Date('2026-12-02T09:00:00.000Z'));
      expect(String(out[0][0].json.error ?? out[0][0].json.message)).toMatch(UNREAD);
      expect(out[0][0].json.signature).toBeUndefined();
    }
  });

  it('Test connection checks the sites and the shape, on the values n8n resolved, and shows none of them', async () => {
    const resolved = await resolveLikeN8n(REFERENCES, vaultOf());
    const result = siteLoginTestResult(resolved);
    expect(result.status).toBe('OK');
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    for (const text of ['={{ $secrets.vault.portal_password }}', '{{ $secrets.vault.portal_password }}']) {
      const unresolved = siteLoginTestResult({ ...LITERALS, password: text });
      expect(unresolved.status).toBe('Error');
      expect(unresolved.message).toMatch(UNREAD);
    }
  });
});

describe('siteLoginConfig and expression text', () => {
  it('reads resolved values like typed ones', () => {
    expect(siteLoginConfig(LITERALS).secrets).toEqual({ username: USER, password: PASSWORD, totpSecret: TOTP });
  });
  it('a password that merely contains braces or a dollar sign is still a password', () => {
    expect(siteLoginConfig({ ...LITERALS, password: 'pa{{ss}}$secrets' }).secrets.password).toBe('pa{{ss}}$secrets');
    expect(siteLoginConfig({ ...LITERALS, password: '=starts-with-equals' }).secrets.password).toBe('=starts-with-equals');
  });
});
