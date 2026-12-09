// The instance policy in the node: through the node's own execute() and credential tests, with the engine replaced.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICredentialDataDecryptedObject, ICredentialsDecrypted, ICredentialTestFunctions, IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import * as real from 'n8n-rpa-engine';
import type { TaskInput, TaskResult } from 'n8n-rpa-engine';
import { FakeRunner } from '../../engine/test/fake-runner.js';
import { browserTestResult, desktopRunnerTestResult, redisTestResult } from '../nodes/Playwright/credential-tests.js';
import type { NodeContext } from '../nodes/Playwright/context.js';
import type { Engine } from '../nodes/Playwright/engine.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { readInstancePolicy } from '../nodes/Playwright/policy.js';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { harness, type HarnessOptions } from './harness.js';
import { okResult, PNG, quickParams } from './quick-fixtures.js';
import { STEP_SIGNING_DATA } from './step-keys.js';

/** The engine the node loads (loadEngine): the reader fingerprints keys with it, and the operations run with it. */
const loaded = vi.hoisted(() => ({ engine: undefined as unknown }));
vi.mock('../nodes/Playwright/engine.js', () => ({ loadEngine: async () => loaded.engine }));

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const json = (v: unknown) => JSON.stringify(v);
const node = new Playwright();
const exec = (ctx: NodeContext) => node.execute.call(ctx as unknown as IExecuteFunctions);
const failure = (ctx: NodeContext) => exec(ctx).then(() => undefined, (e: unknown) => e as Error);
const details = (item: INodeExecutionData) => item.json.details as IDataObject;

/** An engine whose browser runs are scripted, and whose import entry points count their calls and never run. */
function engineFor(run: (input: TaskInput, call: number) => TaskResult | Promise<TaskResult> = () => scriptOk()) {
  const tries = vi.fn(async () => {
    throw new Error('not used');
  });
  const adoptions = vi.fn(async () => {
    throw new Error('not used');
  });
  const desktopRuns = vi.fn(async () => {
    throw new Error('not used');
  });
  const engine = Object.assign(fakeEngine(run), { tryDraft: tries, adoptDraft: adoptions, runDesktopTask: desktopRuns });
  loaded.engine = engine;
  return { engine, tries, adoptions, desktopRuns };
}

const LISTED = { mode: 'playwright', wsUrl: 'ws://browser:3000/' };
const UNLISTED = { mode: 'playwright', wsUrl: 'wss://browser.other.example:3000/' };
const ONLY_LISTED = json({ version: 1, services: { browser: [{ url: 'ws://browser:3000' }] } });
const STEPS = { name: 'items', version: 1, startUrl: 'https://example.com/list', steps: [{ intent: 'Open', goto: 'https://example.com/list' }] };
const RUN_STEPS = { operation: 'runSteps', steps: STEPS, startUrl: 'https://example.com/list', requireSignedSteps: false, aiRepair: false, goal: '', options: { saveTrace: 'never' } };
const IMPORT = {
  operation: 'importSteps', source: 'steps', inputFrom: 'text', sourceText: json({ name: 'orders', startUrl: 'https://example.com/login', steps: [{ intent: 'Open', goto: 'https://example.com/orders' }] }),
  stepsName: 'orders', startUrl: '', aiRepair: false, goal: '', idPattern: '', options: { saveTrace: 'never' },
};
const ctxOf = (params: Record<string, unknown>, o: Partial<HarnessOptions> = {}) => harness({ params, continueOnFail: true, ...o });

const dir = mkdtempSync(join(tmpdir(), 'rpa-policy-node-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  vi.unstubAllEnvs();
  engineFor();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('instance policy: the node', () => {
  it('stops every operation before any item runs when the policy is set but invalid', async () => {
    vi.stubEnv('RPA_POLICY', '{"version":1,"version":1}');
    const { engine, tries, desktopRuns } = engineFor();
    for (const params of [quickParams('screenshot'), RUN_STEPS, IMPORT, { operation: 'signSteps' }]) {
      const error = await failure(harness({ params, items: [{ json: {} }, { json: {} }] }));
      expect(error?.message, String(params.operation)).toBe(
        'policy_invalid: The instance policy in RPA_POLICY is not valid: the key "version" appears twice at the top level (line 1, column 14). Nothing runs until it is fixed.',
      );
    }
    expect(engine.calls).toHaveLength(0);
    expect(tries).not.toHaveBeenCalled();
    expect(desktopRuns).not.toHaveBeenCalled();
  });

  it('stops every operation when signing.required is true and signing.trustedKeys lists no key: that policy is not valid', async () => {
    const policy = json({ version: 1, signing: { required: true } });
    vi.stubEnv('RPA_POLICY', policy);
    const { engine, tries, desktopRuns } = engineFor();
    for (const params of [quickParams('screenshot'), { ...RUN_STEPS, requireSignedSteps: true }, IMPORT, { operation: 'signSteps' }]) {
      const error = await failure(harness({ params, items: [{ json: {} }] }));
      expect(error?.message, String(params.operation)).toBe(
        'policy_invalid: The instance policy in RPA_POLICY is not valid: signing.required is true and signing.trustedKeys lists no key: with approvals required, the policy must name the keys that make them. Add the fingerprint of the key that approves steps: npx n8n-nodes-rpa keys trust <fingerprint> --policy-file <the policy file>. Nothing runs until it is fixed.',
      );
    }
    const out = await exec(ctxOf({ ...RUN_STEPS, requireSignedSteps: true }, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(details(out[0][0])).toMatchObject({ code: 'policy_invalid', policyHash: sha256(policy) });
    expect(engine.calls).toHaveLength(0);
    expect(tries).not.toHaveBeenCalled();
    expect(desktopRuns).not.toHaveBeenCalled();
  });

  it('under continue-on-fail gives every input item a policy_invalid error item on the Data output', async () => {
    vi.stubEnv('RPA_POLICY', '{"version":1,"version":1}');
    const { engine } = engineFor();
    const out = await exec(ctxOf({ ...RUN_STEPS, aiRepair: true }, { items: [{ json: {} }, { json: {} }] }));
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual([]);
    expect(out[0].map((i) => i.pairedItem)).toEqual([[{ item: 0 }], [{ item: 1 }]]);
    expect(out[0][0].json.error).toMatch(/^policy_invalid: The instance policy in RPA_POLICY is not valid/);
    expect(details(out[0][0])).toMatchObject({ code: 'policy_invalid', policyHash: sha256('{"version":1,"version":1}') });
    expect(engine.calls).toHaveLength(0);
  });

  it('refuses an unlisted RPA Browser in every operation that opens one, before the browser is reached', async () => {
    vi.stubEnv('RPA_POLICY', ONLY_LISTED);
    const refusal = "instance policy: the RPA Browser credential's address wss://browser.other.example:3000 is not one of the services.browser addresses";
    const { engine, tries, adoptions } = engineFor();
    const credentials = { playwrightBrowserApi: UNLISTED };
    const [shot] = await exec(ctxOf(quickParams('screenshot'), { credentials }));
    expect(shot[0].json.message).toContain(refusal);
    const [run] = await exec(ctxOf(RUN_STEPS, { credentials }));
    expect(run[0].json.message).toContain(refusal);
    const [imported] = await exec(ctxOf(IMPORT, { credentials }));
    expect(imported[0].json.message).toContain(refusal);
    const [tried] = await exec(ctxOf({ ...IMPORT, options: { tryOnly: true, saveTrace: 'never' } }, { credentials }));
    expect((tried[0].json.refused as IDataObject).message).toContain(refusal);
    expect(engine.calls).toHaveLength(0);
    expect(tries).not.toHaveBeenCalled();
    expect(adoptions).not.toHaveBeenCalled();
    // The listed browser is reached.
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(1);
  });

  it('refuses a direct desktop runner with desktop.direct false before its credential is read', async () => {
    vi.stubEnv('RPA_POLICY', json({ version: 1, desktop: { direct: false } }));
    const { desktopRuns } = engineFor();
    const desktop = { surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click', click: { uia: { path: [{ controlType: 'Button', automationId: 'ok' }] } } }] };
    const ctx = ctxOf({ ...RUN_STEPS, runsOn: 'desktop', steps: desktop, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: { connectionLine: 'not read' } } });
    const read = vi.spyOn(ctx, 'getCredentials');
    const [items] = await exec(ctx);
    expect(items[0].json.message).toContain('instance policy: direct desktop runners are turned off on this n8n instance');
    expect(read).not.toHaveBeenCalledWith('rpaDesktopRunnerApi', expect.anything());
    expect(desktopRuns).not.toHaveBeenCalled();
  });

  it('signing.required: Run Steps with Require Signed Steps off or Allow Unsigned Writes on is refused before any credential, browser or machine; on, it runs as before', async () => {
    vi.stubEnv('RPA_POLICY', json({ version: 1, signing: { required: true, trustedKeys: ['cd'.repeat(32)] } }));
    const { engine, desktopRuns } = engineFor();
    const desktop = { surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click', click: { uia: { path: [{ controlType: 'Button', automationId: 'ok' }] } } }] };
    const runner = { url: 'wss://runner.example.com:8765', token: 'runner-token-0123456789abcdef', fingerprint: 'ab'.repeat(32) };
    const off = 'instance policy: signing.required is true on this n8n instance, so Run Steps runs only approved steps, and Require Signed Steps is off on this node. Turn on Require Signed Steps on this node, or have an administrator change the instance policy.';
    const writes = "instance policy: signing.required is true on this n8n instance, so Run Steps runs only approved steps, and Allow Unsigned Writes is on in this node's Options. Turn off Allow Unsigned Writes on this node, or have an administrator change the instance policy.";
    const withWrites = { requireSignedSteps: true, options: { saveTrace: 'never', allowUnsignedWrites: true } };
    for (const [params, message] of [
      [RUN_STEPS, off],
      [{ ...RUN_STEPS, ...withWrites }, writes],
      [{ ...RUN_STEPS, runsOn: 'desktop', steps: desktop, startUrl: '' }, off],
      [{ ...RUN_STEPS, runsOn: 'desktop', steps: desktop, startUrl: '', ...withWrites }, writes],
      // A first run too: Require Signed Steps off is refused whatever the steps.
      [{ ...RUN_STEPS, steps: '', aiRepair: true, goal: 'Read the items' }, off],
    ] as const) {
      const ctx = ctxOf(params, { credentials: { playwrightBrowserApi: LISTED, rpaDesktopRunnerApi: runner, rpaSecretVariablesApi: { pairs: 'not read' } } });
      const read = vi.spyOn(ctx, 'getCredentials');
      const [items] = await exec(ctx);
      expect(items[0].json.message).toBe(message);
      expect(details(items[0])).toMatchObject({ configError: true });
      expect(read).not.toHaveBeenCalled();
    }
    // Without continue-on-fail the execution stops with the same sentence.
    expect((await failure(ctxOf(RUN_STEPS, { continueOnFail: false, credentials: { playwrightBrowserApi: LISTED } })))?.message).toBe(off);
    expect(engine.calls).toHaveLength(0);
    expect(desktopRuns).not.toHaveBeenCalled();
    // Require Signed Steps on (its default) and Allow Unsigned Writes off: the run goes ahead, browser and desktop.
    await exec(ctxOf({ ...RUN_STEPS, requireSignedSteps: true }, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(1);
    expect(engine.calls[0].trust).toMatchObject({ required: true, allowUnsignedWrites: false });
    const { requireSignedSteps: _default, ...unsaved } = RUN_STEPS;
    await exec(ctxOf(unsaved, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(2);
    await exec(ctxOf({ ...RUN_STEPS, runsOn: 'desktop', steps: desktop, startUrl: '', requireSignedSteps: true }, { credentials: { rpaDesktopRunnerApi: runner } }));
    expect(desktopRuns).toHaveBeenCalledTimes(1);
  });

  it('signing.required: a browser first run and a browser AI repair still run (the no-write policy holds them)', async () => {
    vi.stubEnv('RPA_POLICY', json({ version: 1, signing: { required: true, trustedKeys: ['cd'.repeat(32)] } }));
    const { engine } = engineFor();
    const credentials = { playwrightBrowserApi: LISTED };
    const options = { saveTrace: 'never', name: 'items', idPattern: 'SKU-\\d{4}' };
    const reads = { ...STEPS, steps: [...STEPS.steps, { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'SKU-\\d{4}' } }] };
    await exec(ctxOf({ ...RUN_STEPS, requireSignedSteps: true, steps: '', aiRepair: true, goal: 'Read the items', options }, { credentials, model: {} }));
    await exec(ctxOf({ ...RUN_STEPS, requireSignedSteps: true, steps: reads, aiRepair: true, goal: 'Read the items', options }, { credentials, model: {} }));
    expect(engine.calls).toHaveLength(2);
    expect(engine.calls[0]).toMatchObject({ script: null, trust: { required: true } });
    for (const call of engine.calls) {
      expect(call.repair).toBeDefined();
      expect(call.repair).not.toHaveProperty('held');
    }
  });

  it('signing.required false or left out: Run Steps with Require Signed Steps off runs as before', async () => {
    for (const policy of [{ version: 1, signing: { required: false } }, { version: 1, signing: { trustedKeys: ['cd'.repeat(32)] } }]) {
      vi.stubEnv('RPA_POLICY', json(policy));
      const { engine } = engineFor();
      await exec(ctxOf({ ...RUN_STEPS, options: { saveTrace: 'never', allowUnsignedWrites: true } }, { credentials: { playwrightBrowserApi: LISTED } }));
      expect(engine.calls).toHaveLength(1);
      expect(engine.calls[0].trust).toMatchObject({ required: false, allowUnsignedWrites: true });
    }
  });

  it('puts the policy hash on Run Steps Data items and on every error item, on no other item, and nowhere without a policy', async () => {
    const text = json({ version: 1 });
    const credentials = { playwrightBrowserApi: LISTED };
    const runSteps = async (result: TaskResult) => {
      engineFor(() => result);
      return (await exec(ctxOf(RUN_STEPS, { credentials })))[0][0].json;
    };
    const screenshot = async () => {
      engineFor(() => okResult({ outputs: [{ index: 1, verb: 'screenshot', binary: { name: 'screenshot_1', fileName: 'screenshot_1.png', mimeType: 'image/png', data: PNG } }] }) as never);
      return (await exec(ctxOf(quickParams('screenshot'), { credentials })))[0][0].json;
    };
    expect(await runSteps(scriptOk())).not.toHaveProperty('policyHash');
    expect(details({ json: await runSteps(taskFail('site_down', 'down')) })).not.toHaveProperty('policyHash');
    vi.stubEnv('RPA_POLICY', text);
    expect((await runSteps(scriptOk())).policyHash).toBe(sha256(text));
    const failed = await runSteps(taskFail('site_down', 'down'));
    expect(Object.keys(failed).sort()).toEqual(['details', 'error', 'message']);
    expect(details({ json: failed }).policyHash).toBe(sha256(text));
    const shot = await screenshot();
    expect(shot.error).toBeUndefined();
    expect(shot).not.toHaveProperty('policyHash');
  });

  it('reads the policy once per node execution for every item, and again on the next execution', async () => {
    const file = join(dir, 'policy.json');
    const first = json({ version: 1 });
    writeFileSync(file, first);
    vi.stubEnv('RPA_POLICY_FILE', file);
    const { engine } = engineFor((_, call) => {
      // Changed while the first item runs: the rest of this execution keeps what it read.
      if (call === 0) writeFileSync(file, '{"version":1,"services":{"browser":[]}}');
      return scriptOk();
    });
    const [items] = await exec(ctxOf(RUN_STEPS, { items: [{ json: {} }, { json: {} }], credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(2);
    expect(items.map((i) => i.json.policyHash)).toEqual([sha256(first), sha256(first)]);
    // The next execution reads the file again: no browser is allowed now.
    const [next] = await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(next[0].json.message).toContain('instance policy:');
    expect(details(next[0]).policyHash).toBe(sha256('{"version":1,"services":{"browser":[]}}'));
    expect(engine.calls).toHaveLength(2);
  });
});

describe('Require Instance Policy: a secret is not used on a process without a valid policy', () => {
  const SITE_PASSWORD = 'Site-Pass-7731-secret';
  const SECRET_VALUE = 'Var-Secret-4419-value';
  const REQUIRED = 'policy_invalid: The RPA Site Login credential has Require Instance Policy on, so it requires an instance policy, and this n8n process has none (RPA_POLICY_FILE and RPA_POLICY are not set). Nothing ran.';
  const REQUIRED_VARS = REQUIRED.replace('RPA Site Login', 'RPA Secret Variables');
  /** Credential data that records the name of every field (but `then`, which every await of it looks up) the node reads from it. */
  function recorded(data: ICredentialDataDecryptedObject) {
    const reads: string[] = [];
    const proxy = new Proxy(data, { get: (t, k, r) => { if (typeof k === 'string' && k !== 'then') reads.push(k); return Reflect.get(t, k, r); } });
    return { proxy, reads };
  }
  const siteLogin = (requireInstancePolicy?: boolean) =>
    recorded({ loginUrl: 'https://example.com/login', username: 'site-user', password: SITE_PASSWORD, ...(requireInstancePolicy === undefined ? {} : { requireInstancePolicy }) });
  const secretVariables = (requireInstancePolicy?: boolean) =>
    recorded({ variables: { values: [{ name: 'pw', value: SECRET_VALUE }] }, ...(requireInstancePolicy === undefined ? {} : { requireInstancePolicy }) });
  const DESKTOP = { surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click', click: { uia: { path: [{ controlType: 'Button', automationId: 'ok' }] } } }] };
  const SIGNING = { playwrightScriptSigningApi: STEP_SIGNING_DATA };
  const SIGN = { operation: 'signSteps', approved: true, approverId: 'approver@example.com', approverAllowlist: 'approver@example.com' };
  /** The item's error and details, checked to hold no secret value. */
  const refusedWith = (item: INodeExecutionData, message: string) => {
    expect(item.json.error).toBe(message);
    expect(details(item).code).toBe('policy_invalid');
    expect(json(item)).not.toContain(SITE_PASSWORD);
    expect(json(item)).not.toContain(SECRET_VALUE);
  };

  it('Run Steps in a browser: the Site Login with the switch on is refused without a policy, and only the switch is read', async () => {
    const { engine } = engineFor();
    const login = siteLogin(true);
    const [items] = await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED, playwrightSiteLoginApi: login.proxy } }));
    refusedWith(items[0], REQUIRED);
    expect(login.reads).toEqual(['requireInstancePolicy']);
    expect(engine.calls).toHaveLength(0);
    // Without continue-on-fail the execution stops with the same message.
    const error = await failure(harness({ params: RUN_STEPS, credentials: { playwrightBrowserApi: LISTED, playwrightSiteLoginApi: siteLogin(true).proxy } }));
    expect(error?.message).toBe(REQUIRED);
    expect(engine.calls).toHaveLength(0);
  });

  it('Run Steps: Secret Variables with the switch on are refused without a policy, before the browser and before the steps run', async () => {
    const { engine } = engineFor();
    const vars = secretVariables(true);
    const [items] = await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED, rpaSecretVariablesApi: vars.proxy } }));
    refusedWith(items[0], REQUIRED_VARS);
    expect(vars.reads).toEqual(['requireInstancePolicy']);
    expect(engine.calls).toHaveLength(0);
  });

  it('desktop steps: Secret Variables with the switch on are refused before the runner credential is read', async () => {
    const { desktopRuns } = engineFor();
    const vars = secretVariables(true);
    const ctx = ctxOf({ ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: { connectionLine: 'not read' }, rpaSecretVariablesApi: vars.proxy } });
    const read = vi.spyOn(ctx, 'getCredentials');
    const [items] = await exec(ctx);
    refusedWith(items[0], REQUIRED_VARS);
    expect(vars.reads).toEqual(['requireInstancePolicy']);
    expect(read).not.toHaveBeenCalledWith('rpaDesktopRunnerApi', expect.anything());
    expect(desktopRuns).not.toHaveBeenCalled();
  });

  it('AI Repair: the Site Login with the switch on is refused before any repair', async () => {
    const { engine } = engineFor();
    const login = siteLogin(true);
    const [items] = await exec(ctxOf({ ...RUN_STEPS, steps: '', aiRepair: true, goal: 'Read the orders' }, { credentials: { playwrightBrowserApi: LISTED, playwrightSiteLoginApi: login.proxy } }));
    refusedWith(items[0], REQUIRED);
    expect(login.reads).toEqual(['requireInstancePolicy']);
    expect(engine.calls).toHaveLength(0);
  });

  it('Import Steps and its try: the Site Login with the switch on is refused', async () => {
    const { engine, tries, adoptions } = engineFor();
    const login = siteLogin(true);
    const [imported] = await exec(ctxOf(IMPORT, { credentials: { playwrightBrowserApi: LISTED, playwrightSiteLoginApi: login.proxy } }));
    refusedWith(imported[0], REQUIRED);
    const tryLogin = siteLogin(true);
    const [tried] = await exec(ctxOf({ ...IMPORT, options: { tryOnly: true, saveTrace: 'never' } }, { credentials: { playwrightBrowserApi: LISTED, playwrightSiteLoginApi: tryLogin.proxy } }));
    expect((tried[0].json.refused as IDataObject).message).toBe(REQUIRED);
    expect(json(tried[0])).not.toContain(SITE_PASSWORD);
    expect([...login.reads, ...tryLogin.reads]).toEqual(['requireInstancePolicy', 'requireInstancePolicy']);
    expect(engine.calls).toHaveLength(0);
    expect(tries).not.toHaveBeenCalled();
    expect(adoptions).not.toHaveBeenCalled();
  });

  it('Sign Steps: the Site Login with the switch on is refused; Check Only, which never reads it, still answers', async () => {
    const login = siteLogin(true);
    const [signed] = await exec(ctxOf(SIGN, { credentials: { ...SIGNING, playwrightSiteLoginApi: login.proxy } }));
    refusedWith(signed[0], REQUIRED);
    expect(login.reads).toEqual(['requireInstancePolicy']);
    const unread = siteLogin(true);
    const [checked] = await exec(ctxOf({ ...SIGN, checkOnly: true }, { credentials: { ...SIGNING, playwrightSiteLoginApi: unread.proxy } }));
    expect(checked[0].json).toMatchObject({ checkOnly: true, siteLogin: 'playwrightSiteLoginApi credential' });
    expect(unread.reads).toEqual([]);
  });

  it('with a valid policy the switch changes nothing: the run goes on and carries the policy hash', async () => {
    const text = json({ version: 1 });
    vi.stubEnv('RPA_POLICY', text);
    const { engine } = engineFor();
    const [items] = await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED, playwrightSiteLoginApi: siteLogin(true).proxy, rpaSecretVariablesApi: secretVariables(true).proxy } }));
    expect(items[0].json.error).toBeUndefined();
    expect(items[0].json.policyHash).toBe(sha256(text));
    expect(engine.calls).toHaveLength(1);
  });

  it('off (the default, and every credential saved before the switch) runs as today without a policy', async () => {
    const { engine } = engineFor();
    for (const on of [false, undefined]) {
      const [items] = await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED, playwrightSiteLoginApi: siteLogin(on).proxy, rpaSecretVariablesApi: secretVariables(on).proxy } }));
      expect(items[0].json.error, String(on)).toBeUndefined();
    }
    expect(engine.calls).toHaveLength(2);
  });
});

describe('the policy hash goes to the browser service', () => {
  it('Run Steps hands the engine the hash of a valid policy for the browser, and none without a policy', async () => {
    const { engine } = engineFor();
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls[0].endpoint).not.toHaveProperty('policyHash');
    const text = json({ version: 1, services: { browser: [{ url: 'ws://browser:3000' }] } });
    vi.stubEnv('RPA_POLICY', text);
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls[1].endpoint).toMatchObject({ mode: 'playwright', wsUrl: 'ws://browser:3000/', policyHash: sha256(text) });
  });
});

describe('instance policy: no value from the file reaches a message, an item or the console', () => {
  const MARKER = 'S3cr3t-Value-0042';
  const pem = (body: string) => `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----\n`;
  const service = (entry: unknown) => json({ version: 1, services: { browser: [entry] } });
  const INVALID: [string, string][] = [
    ['unknown key', json({ version: 1, x: MARKER })],
    ['version', json({ version: MARKER })],
    ['desktop.direct', json({ version: 1, desktop: { direct: MARKER } })],
    ['desktop.evidence', json({ version: 1, desktop: { evidence: MARKER } })],
    ['trusted key text', json({ version: 1, signing: { trustedKeys: [MARKER] } })],
    ['trusted key PEM', json({ version: 1, signing: { trustedKeys: [pem(`MCowBQYDK2VwAyEA${MARKER}`)] } })],
    ['private key', json({ version: 1, signing: { trustedKeys: [`-----BEGIN PRIVATE KEY-----\n${MARKER}\n-----END PRIVATE KEY-----`] } })],
    ['url user', service({ url: `wss://u:${MARKER}@b.example.com` })],
    ['url query', service({ url: `wss://b.example.com/?t=${MARKER}` })],
    ['url fragment', service({ url: `wss://b.example.com/#${MARKER}` })],
    ['url path', service({ url: `wss://b.example.com/${MARKER}` })],
    ['url star', service({ url: `wss://*.${MARKER}.example.com` })],
    ['url space', service({ url: `wss://${MARKER}.example.com ` })],
    ['url scheme', service({ url: `ftp://${MARKER}.example.com` })],
    ['not a url', service({ url: `${MARKER} x` })],
    ['fingerprint', service({ url: 'wss://b.example.com', fingerprints: [MARKER] })],
    ['fingerprint without TLS', service({ url: `ws://${MARKER}.example.com`, fingerprints: ['ab'.repeat(32)] })],
    ['duplicate address', json({ version: 1, services: { browser: [{ url: `wss://${MARKER}.example.com` }, { url: `wss://${MARKER}.example.com:443` }] } })],
    ['duplicate key', `{"version":1,"desktop":{"direct":"${MARKER}","direct":"${MARKER}"}}`],
    ['bad escape', `{"version":1,"x":"${MARKER}\\q"}`],
    ['control character', `{"version":1,"x":"${MARKER}\u0001"}`],
    ['open text', `{"version":1,"x":"${MARKER}`],
    ['trailing text', `{"version":1} ${MARKER}`],
    ['unexpected character', `{"version":${MARKER}}`],
    ['byte order mark', `﻿{"version":1,"x":"${MARKER}"}`],
    ['too large', `{"version":1,"x":"${MARKER.repeat(20_000)}"}`],
  ];

  it.each(INVALID)('%s', async (_, text) => {
    const writes = [
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m)),
      vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write'),
    ];
    const state = await readInstancePolicy({ env: { RPA_POLICY: text } });
    expect(state.state).toBe('invalid');
    expect(json(state)).not.toContain(MARKER);
    vi.stubEnv('RPA_POLICY', text);
    const error = await failure(harness({ params: quickParams('screenshot') }));
    expect(error?.message).toMatch(/^policy_invalid: /);
    expect(error?.message).not.toContain(MARKER);
    expect(json(await exec(ctxOf(quickParams('screenshot'))))).not.toContain(MARKER);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });
});

describe('instance policy: credential tests', () => {
  const policy = (text?: string) => () => readInstancePolicy({ env: text === undefined ? {} : { RPA_POLICY: text } });
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
  });
  /** A local stand-in for a browser service that counts connections and closes each at once. */
  async function standIn(): Promise<{ url: string; connections: () => number }> {
    let n = 0;
    server = createServer((socket) => {
      n++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return { url: `ws://127.0.0.1:${(server!.address() as AddressInfo).port}/`, connections: () => n };
  }
  /** A browser engine whose openSession only counts its calls. */
  const stubBrowser = () => {
    const openSession = vi.fn(async () => ({ close: async () => undefined }));
    return { openSession, engine: { openSession, createMasker: real.createMasker, PLAYWRIGHT_VERSION: real.PLAYWRIGHT_VERSION } as unknown as Pick<Engine, 'openSession' | 'createMasker' | 'PLAYWRIGHT_VERSION'> };
  };

  it('the RPA Browser test does not connect to an address the policy does not list', async () => {
    const browser = await standIn();
    const refused = await browserTestResult({ mode: 'playwright', wsUrl: browser.url, token: 'stored-token' }, real, 1500, policy(ONLY_LISTED));
    expect(refused.status).toBe('Error');
    expect(refused.message).toContain(`instance policy: the RPA Browser credential's address ${browser.url.slice(0, -1)} is not one of the services.browser addresses`);
    expect(browser.connections()).toBe(0);
    // Without a policy the same test connects, as it always has.
    await browserTestResult({ mode: 'playwright', wsUrl: browser.url, token: 'stored-token' }, real, 1500, policy());
    expect(browser.connections()).toBeGreaterThan(0);
  });

  it('the RPA Browser test refuses a query, Local Browser and an invalid policy before it opens anything', async () => {
    const { engine, openSession } = stubBrowser();
    const query = await browserTestResult({ mode: 'playwright', wsUrl: 'ws://browser:3000/?launch-options={}' }, engine, 1500, policy(ONLY_LISTED));
    expect(query.message).toContain("instance policy: the RPA Browser credential's Endpoint URL holds a query (?) or a fragment (#)");
    const local = await browserTestResult({ mode: 'local' }, engine, 1500, policy(ONLY_LISTED));
    expect(local.message).toContain('instance policy: the RPA Browser credential uses Local Browser');
    const invalid = await browserTestResult({ mode: 'playwright', wsUrl: 'ws://browser:3000/' }, engine, 1500, policy('{"version":2}'));
    expect(invalid).toEqual({ status: 'Error', message: 'policy_invalid: The instance policy in RPA_POLICY is not valid: "version" must be the number 1. Nothing runs until it is fixed.' });
    expect(openSession).not.toHaveBeenCalled();
    expect(await browserTestResult({ mode: 'local' }, engine, 1500, policy())).toMatchObject({ status: 'OK' });
    expect(await browserTestResult({ mode: 'playwright', wsUrl: 'ws://browser:3000/' }, engine, 1500, policy(ONLY_LISTED))).toMatchObject({ status: 'OK' });
    expect(openSession).toHaveBeenCalledTimes(2);
  });

  it('the RPA Browser test sends the policy hash, so a browser service that requires one takes its session', async () => {
    const { engine, openSession } = stubBrowser();
    await browserTestResult({ mode: 'playwright', wsUrl: 'ws://browser:3000/' }, engine, 1500, policy(ONLY_LISTED));
    await browserTestResult({ mode: 'playwright', wsUrl: 'ws://browser:3000/' }, engine, 1500, policy());
    const sent = openSession.mock.calls.map((call) => (call as unknown as [{ endpoint: IDataObject }])[0].endpoint);
    expect(sent[0]).toMatchObject({ mode: 'playwright', wsUrl: 'ws://browser:3000/', policyHash: sha256(ONLY_LISTED) });
    expect(sent[1]).not.toHaveProperty('policyHash');
  });

  it('the RPA Desktop Runner test does not connect when desktop.direct is false or the policy is invalid', async () => {
    const runner = await FakeRunner.start();
    try {
      const off = await desktopRunnerTestResult(runner.endpoint, real, policy(json({ version: 1, desktop: { direct: false } })));
      expect(off).toEqual({ status: 'Error', message: expect.stringContaining('instance policy: direct desktop runners are turned off') });
      const invalid = await desktopRunnerTestResult(runner.endpoint, real, policy('{"version":2}'));
      expect(invalid.message).toMatch(/^policy_invalid: /);
      expect(runner.tcpConnections).toBe(0);
      expect(await desktopRunnerTestResult(runner.endpoint, real, policy())).toMatchObject({ status: 'OK' });
      expect(runner.tcpConnections).toBe(1);
    } finally {
      await runner.close();
    }
  });

  it('the RPA Redis test does not connect when the policy is invalid or cannot be read', async () => {
    const ping = vi.fn(async () => {});
    const invalid = await redisTestResult({ host: 'redis.example.com', password: 'stored' }, ping, policy('{"version":2}'));
    expect(invalid).toEqual({ status: 'Error', message: 'policy_invalid: The instance policy in RPA_POLICY is not valid: "version" must be the number 1. Nothing runs until it is fixed.' });
    const unreadable = await redisTestResult({ host: 'redis.example.com' }, ping, () => readInstancePolicy({ env: { RPA_POLICY_FILE: '/nonexistent/rpa-policy.json' } }));
    expect(unreadable.message).toMatch(/^policy_invalid: /);
    expect(ping).not.toHaveBeenCalled();
    // Without a policy, and with a valid one, it connects as it always has.
    expect(await redisTestResult({ host: 'redis.example.com' }, ping, policy())).toMatchObject({ status: 'OK' });
    expect(await redisTestResult({ host: 'redis.example.com' }, ping, policy(ONLY_LISTED))).toMatchObject({ status: 'OK' });
    expect(ping).toHaveBeenCalledTimes(2);
  });

  it("the node's Test buttons read the instance policy of the n8n process", async () => {
    vi.stubEnv('RPA_POLICY', '{"version":2}');
    loaded.engine = { ...stubBrowser().engine, probeRunner: vi.fn(), runnerConnected: real.runnerConnected };
    const test = node.methods.credentialTest;
    const call = (method: keyof typeof test, data: IDataObject) => test[method].call({} as ICredentialTestFunctions, { data } as unknown as ICredentialsDecrypted);
    expect((await call('browserTest', { mode: 'local' })).message).toMatch(/^policy_invalid: /);
    expect((await call('desktopRunnerTest', { url: 'wss://runner.example.com:8765', token: 't', fingerprint: 'ab'.repeat(32) })).message).toMatch(/^policy_invalid: /);
    expect((loaded.engine as { probeRunner: ReturnType<typeof vi.fn> }).probeRunner).not.toHaveBeenCalled();
    expect((await call('guardRedisTest', { host: '127.0.0.1', port: 1 })).message).toMatch(/^policy_invalid: /);
  });
});
