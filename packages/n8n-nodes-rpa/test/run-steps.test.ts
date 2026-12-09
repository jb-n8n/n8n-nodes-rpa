import { createHash, generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODE_REFUSED_GUIDANCE, CODE_WORKFLOW_GUIDANCE, CONFIG_GUIDANCE, GROUP_VAR_GUIDANCE, GUIDANCE, TOTP_REFUSED_GUIDANCE, LOCKED_AFTER_CODE_GUIDANCE, NO_FREE_SESSION_GUIDANCE, NO_TOTP_SECRET_GUIDANCE,
} from '../nodes/Playwright/errors.js';
import { APPROVER } from './fixtures.js';
import { NodeHelpers, NodeOperationError, type ICredentialDataDecryptedObject, type IDataObject, type INodeExecutionData } from 'n8n-workflow';
import {
  checkTrust, describeStep, isEmptySteps, MAX_BUDGET_MS, proposalDigest, scriptHash, signStatement, statementFor, type Proposal, type Script, type StatementFields, type TaskInput,
} from 'n8n-rpa-engine';
import { ConfigError, MAX_SECONDS } from '../nodes/Playwright/config.js';
import { memoryGuardStore, type GuardStore } from '../nodes/Playwright/guard-store.js';
import { BREAKER_KEY, loginFingerprints, resetGuardsForTests, siteLoginKey } from '../nodes/Playwright/guard.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { parseStepsParam, readRunStepsParams, SIGNING_NOT_USED } from '../nodes/Playwright/operations/runStepsParams.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { loadControlProtocol } from '../nodes/Playwright/control.js';
import { agentOk, fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { harness, type HarnessOptions } from './harness.js';
import { at, fakeQueueControl, newClientKey, ok, refusedWith, type FakeQueueControl, type QueueHandler } from './queue-control-fake.js';
import { STEP_PUBLIC_KEY, STEP_SIGNING_DATA, STEP_VERIFY_DATA, stepSignature } from './step-keys.js';

afterEach(() => resetGuardsForTests());

// Golden strings are written out here on purpose (tests assert them verbatim, not through the constants).
const TOKEN = 'tok-5d8e3a71';
const USER = 'site-user-7c1';
const PASS = 'site-pass-9f2';
const GOAL = 'Read every item; IDs look like SKU-1001.';
const BROWSER = { mode: 'playwright', wsUrl: 'wss://browser.example.net/pw', token: TOKEN };
const SITE_LOGIN = { loginUrl: 'https://example.com/login', username: USER, password: PASS };
const BROWSER_ONLY = { playwrightBrowserApi: BROWSER };
/** The browser, the Site Login 'site-a' and RPA Step Verification with the test public key: what a signed run checks its approval with. */
const ALL = { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: SITE_LOGIN, rpaStepVerifyApi: STEP_VERIFY_DATA };
const IDS = { playwrightBrowserApi: 'browser-1', playwrightSiteLoginApi: 'site-a', playwrightScriptSigningApi: 'sign-1', rpaStepVerifyApi: 'verify-1' };
const STEPS: Script = {
  name: 'items', version: 3, startUrl: 'https://example.com/list',
  steps: [
    { intent: 'Open the list', goto: 'https://example.com/list' },
    { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'SKU-\\d{4}' } },
  ],
};
const PROPOSAL: Proposal = {
  name: 'items', baseVersion: 3, version: 4, steps: { ...STEPS, version: 4 }, hash: 'd4'.repeat(32),
  evidence: { count: 3, total: 3, diff: { missing: [], extra: [] } }, changes: [{ was: 'Read the items', now: 'Read the product list' }],
  // The engine flags only what is new compared with the base: nothing, on an unchanged host. Run Steps lists every host.
  safetyFlags: [], screenshots: { before: Buffer.from('before'), after: Buffer.from('after') }, trace: Buffer.from('trace'),
};
/** When every approval params() gives is made: one time for the file, so the same steps always get the same signature. */
const SIGNED_AT = new Date();
/** A key-pair approval of `doc` with the test key pair, for the Site Login 'site-a' on the harness's instance. */
const approvalOf = (doc: unknown): string => stepSignature(doc, { approvedBy: APPROVER, siteLoginId: 'site-a', at: SIGNED_AT });
const SIGNATURE = approvalOf(STEPS);
/**
 * The Signature params() gives Steps: their own approval when they can carry one (a document with a name and a
 * version), else SIGNATURE. So AI repair, which a run allows only as far as the approval does, is allowed for the steps
 * a test gives.
 */
function signatureFor(steps: unknown): string {
  const doc = typeof steps === 'object' && steps !== null ? (steps as { name?: unknown; version?: unknown }) : undefined;
  if (typeof doc?.name !== 'string' || typeof doc.version !== 'number') return SIGNATURE;
  try {
    return approvalOf(doc);
  } catch {
    return SIGNATURE;
  }
}
const STUB_MODEL = { bindTools: () => ({ invoke: async () => ({ content: 'done', tool_calls: [] }) }) };
const NO_MODEL = 'AI repair is on but no chat model is connected. Connect one to the Model input.';

function params(over: Record<string, unknown> = {}, options: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operation: 'runSteps', steps: STEPS, startUrl: '', requireSignedSteps: true, signature: signatureFor('steps' in over ? over.steps : STEPS), approvedBy: APPROVER, aiRepair: false, goal: '',
    options: { saveTrace: 'never', ...options }, ...over,
  };
}
const unsigned = (over: Record<string, unknown> = {}, options: Record<string, unknown> = {}) =>
  params({ requireSignedSteps: false, signature: '', approvedBy: '', startUrl: 'https://example.com/list', ...over }, options);
const repairParams = (over: Record<string, unknown> = {}, options: Record<string, unknown> = {}) =>
  params({ aiRepair: true, goal: GOAL, ...over }, { name: 'items', idPattern: 'SKU-\\d{4}', ...options });
const ctx = (over: Partial<HarnessOptions> = {}) => harness({ params: params(), credentials: ALL, credentialIds: IDS, ...over });
const errorOf = (item: INodeExecutionData) => item.json.error as string | undefined;
const details = (item: INodeExecutionData) => item.json.details as IDataObject;
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ json: { i } }));

const REDIS_CRED = { host: 'redis.internal', port: 6380, password: 'redis-pass-1' };
const QUEUE_NEEDS_REDIS =
  "n8n runs in queue mode, so Run Steps and Import Steps with an RPA Site Login need an RPA Redis credential: without it the login breaker and run lock would not be shared between workers. Turn on Share Login Breaker Across Workers (RPA Redis) and attach an RPA Redis credential (the Redis that n8n's queue uses works).";

describe('Run Steps: the guard store (Redis, queue mode)', () => {
  it('queue mode without Redis is a configuration error, before the browser', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine, { executionsMode: 'queue' });
    expect(errorOf(data[0])).toBe(QUEUE_NEEDS_REDIS);
    expect(details(data[0])).toMatchObject({ configError: true });
    expect(engine.calls).toHaveLength(0);
  });
  it('queue mode without a Site Login needs no Redis', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ params: unsigned(), credentials: BROWSER_ONLY }), engine, { executionsMode: 'queue' });
    expect(engine.calls).toHaveLength(1);
  });
  it("without queue mode and without Redis, the memory store is used (a held lock still turns the run away)", async () => {
    await memoryGuardStore().acquireLock(siteLoginKey('site-a', USER), 60_000);
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine, { executionsMode: 'regular' });
    expect(errorOf(data[0])).toBe('busy: another run using this Site Login is in progress');
    expect(engine.calls).toHaveLength(0);
  });
  it('with a Redis credential, each item opens its own store from the credential and closes it', async () => {
    const opened: unknown[] = [];
    const closed: number[] = [];
    const redis = async (credentials: unknown): Promise<GuardStore> => {
      opened.push(credentials);
      const n = opened.length;
      return { ...memoryGuardStore(), close: async () => { closed.push(n); } };
    };
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(
      ctx({ items: many(2), params: params({ shareAcrossWorkers: true }), credentials: { ...ALL, playwrightRedisApi: REDIS_CRED }, credentialIds: { ...IDS, playwrightRedisApi: 'redis-1' } }), engine,
      { redis, executionsMode: 'queue' },
    );
    expect(opened).toEqual([REDIS_CRED, REDIS_CRED]);
    expect(closed).toEqual([1, 2]);
    expect(engine.calls).toHaveLength(2);
  });
  it('with Share Login Breaker Across Workers off the node runs without RPA Redis: the credential is never opened', async () => {
    const opened: unknown[] = [];
    const redis = async (credentials: unknown): Promise<GuardStore> => {
      opened.push(credentials);
      return memoryGuardStore();
    };
    const withRedis = { credentials: { ...ALL, playwrightRedisApi: REDIS_CRED }, credentialIds: { ...IDS, playwrightRedisApi: 'redis-1' }, continueOnFail: true };
    const engine = fakeEngine(() => scriptOk());
    const [queued] = await executeRunSteps(ctx(withRedis), engine, { redis, executionsMode: 'queue' });
    expect(errorOf(queued[0])).toBe(QUEUE_NEEDS_REDIS);
    const [regular] = await executeRunSteps(ctx(withRedis), engine, { redis, executionsMode: 'regular' });
    expect(errorOf(regular[0])).toBeUndefined();
    expect(opened).toEqual([]);
    // Turned on, it opens the credential.
    await executeRunSteps(ctx({ ...withRedis, params: params({ shareAcrossWorkers: true }) }), engine, { redis, executionsMode: 'queue' });
    expect(opened).toEqual([REDIS_CRED]);
    expect(engine.calls).toHaveLength(2);
  });
  it('an unreachable Redis is a configuration error and no login is tried', async () => {
    const redis = async (): Promise<GuardStore> => { throw new ConfigError('The Redis server could not be reached (ECONNREFUSED), so no login was tried.'); };
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(
      ctx({ params: params({ shareAcrossWorkers: true }), credentials: { ...ALL, playwrightRedisApi: REDIS_CRED }, credentialIds: { ...IDS, playwrightRedisApi: 'redis-1' }, continueOnFail: true }), engine, { redis },
    );
    expect(errorOf(data[0])).toBe('The Redis server could not be reached (ECONNREFUSED), so no login was tried.');
    expect(engine.calls).toHaveLength(0);
  });
  it('a Redis command that fails mid-run is the item error, not an unhandled rejection', async () => {
    const store: GuardStore = { ...memoryGuardStore(), acquireLock: () => Promise.reject(new Error('The client is closed')) };
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(
      ctx({ params: params({ shareAcrossWorkers: true }), credentials: { ...ALL, playwrightRedisApi: REDIS_CRED }, credentialIds: { ...IDS, playwrightRedisApi: 'redis-1' }, continueOnFail: true }), engine,
      { redis: async () => store },
    );
    expect(errorOf(data[0])).toContain('The client is closed');
    expect(engine.calls).toHaveLength(0);
  });
});

describe('Run Steps: trust and engine input', () => {
  it('a signed run requires the signature and binds name, version and the Site Login id', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ params: params({}, { name: 'items', expectedVersion: 3 }) }), engine);
    const input = engine.calls[0];
    expect(input.trust).toEqual({
      required: true, signature: SIGNATURE, approvedBy: APPROVER, allowUnsignedWrites: false,
      verify: { keys: [STEP_PUBLIC_KEY], trusted: 'any-candidate', instance: 'instance-1' },
      expect: { name: 'items', version: 3, siteLoginId: 'site-a' },
    });
    expect(input.script).toEqual(STEPS);
    expect(input.secrets).toEqual({ username: USER, password: PASS });
    expect(input.policy).toMatchObject({ startUrl: 'https://example.com/login', navHosts: ['example.com'], writeMode: 'fatal', allowPrivateNetwork: false });
    expect(input.endpoint).toEqual({ ...BROWSER, sessionWaitMs: 300_000 });
    expect(input.repair).toBeUndefined();
    expect(input).toMatchObject({ budgetMs: 180_000, defaultStepTimeoutMs: 30_000, viewport: { width: 1280, height: 800 }, saveTrace: 'never', vars: {} });
  });
  it('an unsigned run without a Site Login uses the Start URL allowlist, no secrets and no output checks', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ params: unsigned(), credentials: BROWSER_ONLY }), engine);
    const input = engine.calls[0];
    expect(input.trust).toEqual({ required: false, signature: '', approvedBy: '', allowUnsignedWrites: false, expect: {} });
    expect(input.secrets).toBeUndefined();
    expect(input.output).toBeUndefined();
    expect(input.policy).toMatchObject({ startUrl: 'https://example.com/list', navHosts: ['example.com'], subresourceHosts: '*', writeMode: 'block', allowPrivateNetwork: false });
  });
  it('passes Allow Unsigned Writes, Variables, the output checks and the limits', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({
      credentials: BROWSER_ONLY,
      params: unsigned({}, {
        allowUnsignedWrites: true, variables: { values: [{ name: 'from', value: '2026-01-01' }] }, idPattern: 'SKU-\\d{4}',
        totalPattern: 'Showing (\\d+) results', requiredFields: 'title, price', emptyPattern: 'No results found',
        timeout: 5, maxSeconds: 999, viewport: { size: { width: 1024, height: 700 } }, saveTrace: 'always',
      }),
    }), engine);
    expect(engine.calls[0]).toMatchObject({
      trust: { allowUnsignedWrites: true }, vars: { from: '2026-01-01' },
      output: { idPattern: 'SKU-\\d{4}', totalPattern: 'Showing (\\d+) results', requiredFields: ['title', 'price'], emptyPattern: 'No results found' },
      defaultStepTimeoutMs: 5000, budgetMs: 600_000, viewport: { width: 1024, height: 700 }, saveTrace: 'always',
    });
  });
  it("Max Seconds' limit equals the engine's run budget cap", () => {
    expect(MAX_SECONDS * 1000).toBe(MAX_BUDGET_MS);
  });
  it('clamps the viewport to the bounds the UI allows: width 320–3840, height 240–2160', () => {
    const viewport = (size: Record<string, unknown>) => readRunStepsParams(ctx({ params: params({}, { viewport: { size } }) }), 0).common.viewport;
    expect(viewport({ width: 200, height: 200 })).toEqual({ width: 320, height: 240 });
    expect(viewport({ width: 4000, height: 4000 })).toEqual({ width: 3840, height: 2160 });
    expect(viewport({ width: 320, height: 2160 })).toEqual({ width: 320, height: 2160 });
    expect(viewport({ width: 'wide', height: null })).toEqual({ width: 1280, height: 800 });
  });
  it('refuses a variable name the steps could not name, as the RPA Secret Variables credential does', () => {
    const read = (name: string) => () => readRunStepsParams(ctx({ params: params({}, { variables: { values: [{ name, value: 'x' }] } }) }), 0);
    for (const name of ['2026', 'from-date', 'a b']) {
      expect(read(name)).toThrow(`Variable name "${name}" may only use letters, digits and underscores, and may not start with a digit`);
    }
    expect(read('from_2026')()).toMatchObject({ vars: { from_2026: 'x' } });
  });
  it('reads the documented defaults', () => {
    const p = readRunStepsParams(ctx(), 0);
    expect(p).toMatchObject({
      requireSignedSteps: true, aiRepair: false, allowUnsignedWrites: false, deliverUnconfirmed: false, maxActions: 40, maxTokens: 200_000,
      breakerResetKey: '', name: '', vars: {},
      common: { timeoutMs: 30_000, maxSeconds: 180, viewport: { width: 1280, height: 800 }, allowedHosts: [], allowPrivateNetwork: false, saveTrace: 'never' },
    });
    expect(p.output).toBeUndefined();
    expect(p.expectedVersion).toBeUndefined();
  });
  it('Steps as JSON text or as an object reach the engine as the same document; text is parsed once', async () => {
    const engine = fakeEngine(() => scriptOk());
    for (const steps of [STEPS, JSON.stringify(STEPS), JSON.stringify(JSON.stringify(STEPS))]) await executeRunSteps(ctx({ params: params({ steps }) }), engine);
    expect(engine.calls[0].script).toEqual(STEPS);
    expect(engine.calls[1].script).toEqual(STEPS);
    expect(engine.calls[2].script).toBe(JSON.stringify(STEPS));
  });
  it('invalid JSON in Steps is a configuration error and nothing runs', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ params: params({ steps: '{ "steps": [' }), continueOnFail: true }), engine);
    expect(errorOf(data[0])).toMatch(/^Steps is not valid JSON: /);
    expect(details(data[0])).toMatchObject({ configError: true, code: null });
    expect(data[0].pairedItem).toEqual([{ item: 0 }]);
    await expect(executeRunSteps(ctx({ params: params({ steps: '{ "steps": [' }) }), engine)).rejects.toThrow(/^Steps is not valid JSON: /);
    expect(engine.calls).toHaveLength(0);
  });
  it('an invalid or overlong ID Pattern is a configuration error', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [bad] = await executeRunSteps(ctx({ continueOnFail: true, params: params({}, { idPattern: 'SKU-(' }) }), engine);
    expect(errorOf(bad[0])).toMatch(/^ID Pattern is not a valid regular expression: .+\. Example: INV-\\d\{4\}\.$/);
    const [long] = await executeRunSteps(ctx({ continueOnFail: true, params: params({}, { idPattern: 'a'.repeat(501) }) }), engine);
    expect(errorOf(long[0])).toBe('ID Pattern is longer than 500 characters.');
    expect(engine.calls).toHaveLength(0);
  });
  it('a Signature that is not a key-pair approval (64 hex, as 0.2 wrote) reaches the engine with no keys, and the engine refuses it, an RPA Step Signing credential attached or not', async () => {
    const OLD = 'ab'.repeat(32);
    for (const credentials of [ALL, { ...ALL, playwrightScriptSigningApi: STEP_SIGNING_DATA }]) {
      const reads: string[] = [];
      const engine = gateEngine();
      const [data] = await executeRunSteps(ctx({ continueOnFail: true, credentials, params: params({ signature: OLD }), itemCredentials: (type) => { reads.push(type); return undefined; } }), engine);
      expect('key' in engine.calls[0].trust).toBe(false);
      expect('verify' in engine.calls[0].trust).toBe(false);
      expect(engine.calls[0].trust.signature).toBe(OLD);
      // Neither credential that holds a key is read for it.
      expect(reads).not.toContain('playwrightScriptSigningApi');
      expect(reads).not.toContain('rpaStepVerifyApi');
      expect(errorOf(data[0])).toBe(
        "script_untrusted: The approval of these steps is not accepted (not_key_pair): it is not signed with a key pair. Approve the bot again: open the import form, leave Bot file empty and type the bot's name, or sign its steps with Sign Steps.",
      );
      expect(details(data[0])).toMatchObject({ code: 'script_untrusted', name: 'items', version: 3, hash: scriptHash(STEPS) });
    }
  });
});

describe('Run Steps: where the allowlist comes from', () => {
  it('no Start URL and no Site Login is a configuration error', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ continueOnFail: true, credentials: BROWSER_ONLY, params: unsigned({ startUrl: '' }) }), engine);
    expect(errorOf(data[0])).toBe('Run Steps needs a Start URL or a Site Login');
    expect(details(data[0]).configError).toBe(true);
    expect(engine.calls).toHaveLength(0);
  });
  it('a file: Start URL fails policy_violation with the golden message', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ continueOnFail: true, credentials: BROWSER_ONLY, params: unsigned({ startUrl: 'file:///etc/passwd' }) }), engine);
    expect(errorOf(data[0])).toBe('policy_violation: URL must start with http:// or https:// (got "file:").');
    expect(details(data[0]).configError).toBeUndefined();
    expect(details(data[0]).code).toBe('policy_violation');
    expect(engine.calls).toHaveLength(0);
  });
  it('Also Allow These Sites with a Site Login is a configuration error', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ continueOnFail: true, params: params({}, { allowedHosts: 'cdn.example.com' }) }), engine);
    expect(errorOf(data[0])).toBe('Also Allow These Sites must be empty when a Site Login is attached: the Site Login credential sets the allowed sites.');
    expect(engine.calls).toHaveLength(0);
  });
});

describe('Data Table values with the wrong types', () => {
  it('Expected Version "3" is 3; "3.5", "abc" and 3.5 are configuration errors; empty is unset', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ params: params({}, { expectedVersion: '3' }) }), engine);
    expect(engine.calls[0].trust.expect?.version).toBe(3);
    await executeRunSteps(ctx({ params: params({}, { expectedVersion: '' }) }), engine);
    expect(engine.calls[1].trust.expect?.version).toBeUndefined();
    for (const bad of ['3.5', 'abc', 3.5]) {
      const [data] = await executeRunSteps(ctx({ params: params({}, { expectedVersion: bad }), continueOnFail: true }), engine);
      expect(errorOf(data[0])).toBe('Expected Version must be a whole number');
    }
    expect(engine.calls).toHaveLength(2);
  });
  it('Expected Version accepts digits only: " 7 " and 0 are whole numbers; "0x3", "1e0", "-1", -1 and true are not', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ params: params({}, { expectedVersion: ' 7 ' }) }), engine);
    await executeRunSteps(ctx({ params: params({}, { expectedVersion: 0 }) }), engine);
    expect(engine.calls.map((c) => c.trust.expect?.version)).toEqual([7, 0]);
    for (const bad of ['0x3', '1e0', '-1', -1, true]) {
      const [data] = await executeRunSteps(ctx({ params: params({}, { expectedVersion: bad }), continueOnFail: true }), engine);
      expect({ bad, error: errorOf(data[0]) }).toEqual({ bad, error: 'Expected Version must be a whole number' });
    }
    expect(engine.calls).toHaveLength(2);
  });
  it('a null or undefined Signature is absent', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ params: params({ signature: null, approvedBy: null }) }), engine);
    await executeRunSteps(ctx({ params: params({ signature: undefined }) }), engine);
    expect(engine.calls.map((c) => c.trust.signature)).toEqual(['', '']);
    expect(engine.calls[0].trust.approvedBy).toBe('');
  });
  it('a numeric Signature reaches the engine as text', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ params: params({ signature: 12345 }) }), engine);
    expect(engine.calls[0].trust.signature).toBe('12345');
  });
  it('the bootstrap item {} resolves Steps to "": a first run with AI Repair, a configuration error without', async () => {
    // Steps = {{ $('Get active steps').item.json.steps ?? '' }} on the {} item that alwaysOutputData produces.
    const engine = fakeEngine(() => agentOk());
    const first = { steps: '', signature: '', approvedBy: '' };
    await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams(first) }), engine);
    expect(engine.calls[0].script).toBeNull();
    expect(engine.calls[0].repair).toMatchObject({ goal: GOAL, name: 'items', alreadyRan: false, deliverUnconfirmed: false, agentBudget: { maxActions: 40, maxTokens: 200_000 } });
    const [data] = await executeRunSteps(ctx({ continueOnFail: true, params: params(first) }), engine);
    expect(errorOf(data[0])).toBe('Steps is empty. Add steps, or turn on AI Repair to build them from the Goal.');
    expect(engine.calls).toHaveLength(1);
  });
  it('agrees with the engine on what counts as empty steps', () => {
    const step = { intent: 'Open the list', goto: 'https://example.com/list' };
    for (const v of [undefined, null, '', '   ', [], { steps: [] }, { name: 'x', steps: [] }, {}, { steps: [step] }, [step]]) {
      expect({ v, empty: parseStepsParam(v).kind === 'empty' }).toEqual({ v, empty: isEmptySteps(v) });
    }
    expect(parseStepsParam('[]').kind).toBe('empty');
    expect(parseStepsParam('{"steps":[]}').kind).toBe('empty');
    expect(parseStepsParam('{}')).toEqual({ kind: 'steps', raw: {} });
  });
});

describe('literal-only switches set by expressions', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['Require Signed Steps', { requireSignedSteps: '={{ $json.signed }}' }],
    ['Allow Private Network', { options: { allowPrivateNetwork: '={{ $json.private }}' } }],
    ['Allow Unsigned Writes', { options: { allowUnsignedWrites: '={{ true }}' } }],
    ['Deliver Unconfirmed Rows', { options: { deliverUnconfirmed: '={{ true }}' } }],
  ];
  for (const [label, raw] of cases) {
    it(`${label} set with an expression is a configuration error before any run`, async () => {
      const engine = fakeEngine(() => scriptOk());
      const resolved = params();
      const rawParameters = { ...resolved, ...raw, options: { ...(resolved.options as IDataObject), ...((raw.options as IDataObject | undefined) ?? {}) } };
      const [data] = await executeRunSteps(ctx({ rawParameters, continueOnFail: true }), engine);
      expect(errorOf(data[0])).toBe(`${label} must be set directly, not with an expression.`);
      expect(details(data[0]).configError).toBe(true);
      expect(engine.calls).toHaveLength(0);
    });
  }
});

describe('literal-only switches as real n8n saves them: noDataExpression strips the "="', () => {
  // n8n 2.41 (node-helpers getNodeParameters) slices the leading "=" off an expression in a noDataExpression parameter,
  // so "={{ true }}" reaches the node raw as "{{ true }}". A literal switch is a boolean: any string is refused.
  const cases: [string, Record<string, unknown>][] = [
    ['Require Signed Steps', { requireSignedSteps: '{{ false }}' }],
    ['Allow Private Network', { options: { allowPrivateNetwork: '{{ true }}' } }],
    ['Allow Unsigned Writes', { options: { allowUnsignedWrites: '{{ true }}' } }],
    ['Deliver Unconfirmed Rows', { options: { deliverUnconfirmed: '{{ true }}' } }],
  ];
  for (const [label, raw] of cases) {
    it(`${label} saved as the stripped form "{{ … }}" is a configuration error before any run`, async () => {
      const engine = fakeEngine(() => scriptOk());
      const resolved = params();
      const rawParameters = { ...resolved, ...raw, options: { ...(resolved.options as IDataObject), ...((raw.options as IDataObject | undefined) ?? {}) } };
      const [data] = await executeRunSteps(ctx({ params: rawParameters, rawParameters, continueOnFail: true }), engine);
      expect(errorOf(data[0])).toBe(`${label} must be set directly, not with an expression.`);
      expect(details(data[0]).configError).toBe(true);
      expect(engine.calls).toHaveLength(0);
    });
  }
  it('a literal boolean, or the switch left unset, still runs', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ params: params({}, { allowPrivateNetwork: false, allowUnsignedWrites: true }), continueOnFail: true }), engine);
    expect(errorOf(data[0])).toBeUndefined();
    expect(engine.calls).toHaveLength(1);
  });
});

describe('literal-only switches under an expression-valued Options collection', () => {
  it('Options set by one expression is refused: n8n would read each switch under it as its default and silently ignore the expression', async () => {
    const engine = fakeEngine(() => scriptOk());
    const resolved = params({}, { allowUnsignedWrites: true });
    const rawParameters = { ...resolved, options: '={{ { allowUnsignedWrites: true, saveTrace: "never" } }}' };
    const h = ctx({ params: resolved, rawParameters, continueOnFail: true });
    // The harness reads paths as n8n 2.41 does (lodash get on the raw parameters): nothing under an expression string.
    expect(h.getNodeParameter('options.allowUnsignedWrites', 0, false)).toBe(false);
    expect(h.getNodeParameter('options', 0, {})).toEqual(resolved.options);
    const [data] = await executeRunSteps(h, engine);
    expect(errorOf(data[0])).toBe('Allow Unsigned Writes must be set directly, not with an expression.');
    expect(details(data[0]).configError).toBe(true);
    expect(engine.calls).toHaveLength(0);
  });

  it('Options set by one expression holding only Show the Model Screenshots is refused as well', async () => {
    const engine = fakeEngine(() => scriptOk());
    const resolved = params();
    const rawParameters = { ...resolved, options: '={{ { showModelScreenshots: true } }}' };
    const [data] = await executeRunSteps(ctx({ params: resolved, rawParameters, continueOnFail: true }), engine);
    expect(errorOf(data[0])).toMatch(/must be set directly, not with an expression\.$/);
    expect(details(data[0]).configError).toBe(true);
    expect(engine.calls).toHaveLength(0);
  });

  it('a node saved before 0.3 that never added Show the Model Screenshots sends no screenshot: n8n fills in no default for it', async () => {
    // As n8n loads a saved node: the Options the owner added, and no showModelScreenshots among them.
    const saved = { operation: 'runSteps', runsOn: 'desktop', aiRepair: true, goal: 'Export', options: { saveTrace: 'never', maxSeconds: 60 } };
    const d = new Playwright().description;
    const loaded = NodeHelpers.getNodeParameters(d.properties, saved, true, false, { parameters: saved } as never, d) as IDataObject;
    expect(loaded.options).not.toHaveProperty('showModelScreenshots');
    expect(readRunStepsParams(ctx({ params: { ...params(), options: loaded.options } }), 0).showModelScreenshots).toBe(false);
    // Added and left on, it is saved, and it stays on.
    const on = { ...saved, options: { ...saved.options, showModelScreenshots: true } };
    const kept = NodeHelpers.getNodeParameters(d.properties, on, false, false, { parameters: on } as never, d) as IDataObject;
    expect((kept.options as IDataObject).showModelScreenshots).toBe(true);
  });

  // Regression: a whole-Options expression is dropped by n8n, so every switch under it reads as its default
  it('real n8n (Workflow → getNodeParameters) replaces an expression-valued Options with defaults: the switches fail closed', async () => {
    const raw = { operation: 'runSteps', options: '={{ { allowUnsignedWrites: true, allowPrivateNetwork: true, deliverUnconfirmed: true } }}' };
    const d = new Playwright().description;
    const normalized = NodeHelpers.getNodeParameters(d.properties, raw, true, false, { parameters: raw } as never, d) as IDataObject;
    expect(typeof normalized.options).toBe('object');
    for (const k of ['allowUnsignedWrites', 'allowPrivateNetwork', 'deliverUnconfirmed']) expect((normalized.options as IDataObject)[k]).not.toBe(true);
    // Show the Model Screenshots is absent too, so the node's fallback applies: off.
    expect((normalized.options as IDataObject).showModelScreenshots).toBeUndefined();
    expect(readRunStepsParams(ctx({ params: { ...params(), options: normalized.options } }), 0).showModelScreenshots).toBe(false);
    // What the node receives runs with every switch at its default (off): nothing the expression asked for is applied.
    const engine = fakeEngine(() => scriptOk());
    const resolved = params();
    const [data] = await executeRunSteps(ctx({ params: { ...resolved, options: normalized.options }, continueOnFail: true }), engine);
    expect(errorOf(data[0])).toBeUndefined();
    expect(engine.calls[0].policy.allowPrivateNetwork).not.toBe(true);
  });
});

describe('breaker and lock: only with a Site Login, keyed by its credential id and username', () => {
  it('siteLoginKey is site-login:<id>:<16 hex of the username>, the same whatever its case and surrounding spaces', () => {
    expect(siteLoginKey('abc', 'Jo.Smith')).toMatch(/^site-login:abc:[0-9a-f]{16}$/);
    expect(siteLoginKey('abc', ' jo.smith ')).toBe(siteLoginKey('abc', 'Jo.Smith'));
    expect(siteLoginKey('abc', 'jo.smith')).not.toBe(siteLoginKey('abc', 'al.jones'));
    expect(siteLoginKey('abc', 'jo.smith')).not.toBe(siteLoginKey('abd', 'jo.smith'));
    expect(siteLoginKey('abc', 'jo.smith')).not.toContain('jo.smith');
  });
  it('a Site Login credential without an id is a configuration error and never keys "site-login:"', async () => {
    await memoryGuardStore().acquireLock(siteLoginKey('', USER), 60_000); // were the empty key used, this run would answer busy
    const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
    const h = ctx({ continueOnFail: true, credentialIds: { ...IDS, playwrightSiteLoginApi: '' } });
    const [data] = await executeRunSteps(h, engine);
    expect(errorOf(data[0])).toBe('The RPA Site Login credential has no id. Save the credential, then select it again on this node.');
    expect(details(data[0]).configError).toBe(true);
    expect(data[0].pairedItem).toEqual([{ item: 0 }]);
    expect(engine.calls).toHaveLength(0);
    expect(h.staticData[BREAKER_KEY]).toBeUndefined();
  });
  it('without a Site Login there is no lock and no breaker', async () => {
    expect(await memoryGuardStore().acquireLock(siteLoginKey('site-a', USER), 60_000)).not.toBeNull();
    const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
    const h = ctx({ credentials: BROWSER_ONLY, params: unsigned(), continueOnFail: true });
    await executeRunSteps(h, engine);
    await executeRunSteps(h, engine);
    expect(engine.calls).toHaveLength(2);
    expect(h.staticData[BREAKER_KEY]).toBeUndefined();
  });
  it('a held lock on the Site Login turns the run away as busy, whatever the node name', async () => {
    await memoryGuardStore().acquireLock(siteLoginKey('site-a', USER), 60_000);
    const engine = fakeEngine(() => scriptOk());
    for (const nodeName of ['Run steps', 'Run steps (copy)']) {
      const [data] = await executeRunSteps(ctx({ nodeName, continueOnFail: true }), engine);
      expect(errorOf(data[0])).toBe('busy: another run using this Site Login is in progress');
    }
    expect(engine.calls).toHaveLength(0);
  });
  it('a login failure on item 1 stops items 2 and 3 with locked_out, and another node on the same credential too', async () => {
    const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
    const h = ctx({ items: many(3), continueOnFail: true });
    const [data] = await executeRunSteps(h, engine);
    expect(engine.calls).toHaveLength(1);
    expect(data.map(errorOf)).toEqual([
      'login_failed: the site rejected the sign-in',
      'locked_out: A previous login of this account on example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.',
      'locked_out: A previous login of this account on example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.',
    ]);
    expect(data.map((d) => d.pairedItem)).toEqual([[{ item: 0 }], [{ item: 1 }], [{ item: 2 }]]);
    expect(Object.keys(h.staticData[BREAKER_KEY] as IDataObject)).toEqual([siteLoginKey('site-a', USER)]);
    const [other] = await executeRunSteps(ctx({ nodeName: 'Another node', staticData: {}, continueOnFail: true }), engine);
    expect(errorOf(other[0])).toBe('locked_out: A previous login of this account on example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.');
    expect(engine.calls).toHaveLength(1);
  });
});

describe('a one-time code the site refused opens the login breaker for that login', () => {
  const REJECTED = 'Sign in: detected:mfa_code: the site rejected the one-time code from the workflow twice';
  const SAME = 'Sign in: detected:mfa_code: the one-time code workflow returned the code the site rejected; it was not typed again';
  const AFTER = 'locked_out: A previous login of this account on example.com failed on a one-time code the site refused, so no login was tried.';
  const NO_CODE = [
    'Sign in: detected:mfa_code: the one-time code workflow did not return a code within 120 s',
    'Sign in: detected:mfa_code: the one-time code workflow failed: it stopped with an error: Several code mails arrived for this sign-in (2, different codes), so none was used. Let the logins that share this mailbox sign in one after another.',
    'Sign in: detected:mfa_totp: the site asked for a one-time code and the Site Login has no TOTP Secret',
  ];

  for (const [label, message] of [['rejected twice', REJECTED], ['the same code given back', SAME]] as const) {
    it(`${label}: auth_blocked, then later items and runs of that account are locked_out until a new reset key`, async () => {
      const engine = fakeEngine(() => taskFail('auth_blocked', message));
      const h = ctx({ items: many(2), continueOnFail: true });
      const [data] = await executeRunSteps(h, engine);
      expect(engine.calls).toHaveLength(1);
      expect(data.map(errorOf)).toEqual([`auth_blocked: ${message.replace('detected:mfa_code: ', '')}`, AFTER]);
      expect(details(data[0]).guidance).toBe(CODE_REFUSED_GUIDANCE);
      expect(details(data[1]).guidance).toBe(LOCKED_AFTER_CODE_GUIDANCE);
      const record = (h.staticData[BREAKER_KEY] as IDataObject)[siteLoginKey('site-a', USER)] as IDataObject;
      expect(record).toMatchObject({ code: 'auth_blocked' });
      // Only a new reset key opens it: the same login (nothing corrected) stays out in the next execution.
      const next = fakeEngine(() => scriptOk());
      const [still] = await executeRunSteps(ctx({ staticData: h.staticData, continueOnFail: true }), next);
      expect(still.map(errorOf)).toEqual([AFTER]);
      expect(next.calls).toHaveLength(0);
      const [reset] = await executeRunSteps(ctx({ params: params({}, { breakerResetKey: 'after-the-code-fix' }), staticData: h.staticData, continueOnFail: true }), next);
      expect(reset.map(errorOf)).toEqual([undefined]);
      expect(next.calls).toHaveLength(1);
    });
  }

  it('a code made from the TOTP Secret that the site refused opens the breaker like a wrong password: a corrected key gets one try', async () => {
    const TOTP_REFUSED = "Sign in: detected:mfa_totp: the site refused the code made from the Site Login's TOTP Secret: check that it is this account's key, and that the n8n host's clock is right";
    const withKey = (totpSecret: string) => ({ ...ALL, playwrightSiteLoginApi: { ...SITE_LOGIN, totpSecret } });
    const engine = fakeEngine(() => taskFail('auth_blocked', TOTP_REFUSED));
    const h = ctx({ items: many(2), continueOnFail: true, credentials: withKey('KRSXG5CTMVRXEZLU') });
    const [data] = await executeRunSteps(h, engine);
    expect(engine.calls).toHaveLength(1);
    expect(data.map(errorOf)).toEqual([`auth_blocked: ${TOTP_REFUSED.replace('detected:mfa_totp: ', '')}`, 'locked_out: A previous login of this account on example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.']);
    expect(details(data[0]).guidance).toBe(TOTP_REFUSED_GUIDANCE);
    expect(TOTP_REFUSED_GUIDANCE).toContain('TOTP Secret');
    const record = (h.staticData[BREAKER_KEY] as IDataObject)[siteLoginKey('site-a', USER)] as IDataObject;
    expect(record).toMatchObject({ code: 'login_failed' });
    expect(record.login).toBeDefined();
    // The same key stays out; the corrected key gets its one try, without a reset key.
    const next = fakeEngine(() => scriptOk());
    const [still] = await executeRunSteps(ctx({ staticData: h.staticData, continueOnFail: true, credentials: withKey('KRSXG5CTMVRXEZLU') }), next);
    expect(next.calls).toHaveLength(0);
    expect(still.map((d) => details(d).code)).toEqual(['locked_out']);
    const [fixed] = await executeRunSteps(ctx({ staticData: h.staticData, continueOnFail: true, credentials: withKey('JBSWY3DPEHPK3PXP') }), next);
    expect(fixed.map(errorOf)).toEqual([undefined]);
    expect(next.calls).toHaveLength(1);
  });
  it('no code at all (a timeout, several mails, no TOTP Secret) opens nothing: the next item tries again', async () => {
    for (const message of NO_CODE) {
      resetGuardsForTests();
      const engine = fakeEngine(() => taskFail('auth_blocked', message));
      const h = ctx({ items: many(2), continueOnFail: true });
      const [data] = await executeRunSteps(h, engine);
      expect(engine.calls, message).toHaveLength(2);
      expect(data.map((d) => details(d).code), message).toEqual(['auth_blocked', 'auth_blocked']);
      expect(h.staticData[BREAKER_KEY] ?? {}, message).toEqual({});
    }
  });
});

describe('one Site Login, many accounts: a username and password set by expressions, resolved per item', () => {
  const ACCOUNTS = ['ann.north', 'bob.harbor', 'cy.lake'];
  const WRONG = 'wrong-pass-1';
  /** The Site Login as each item resolves it: item i signs in as ACCOUNTS[i % 3], item `wrong` with a wrong password. */
  const perAccount = (wrong?: number) => (type: string, i: number) =>
    type === 'playwrightSiteLoginApi' ? { ...SITE_LOGIN, username: ACCOUNTS[i % 3], password: i === wrong ? WRONG : `pass-${ACCOUNTS[i % 3]}` } : undefined;
  const rejectWrong = () => fakeEngine((input) => (input.secrets?.password === WRONG ? taskFail('login_failed', 'the site rejected the sign-in') : scriptOk()));
  const LOCKED = 'locked_out: A previous login of this account on example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.';
  const users = (engine: ReturnType<typeof fakeEngine>) => engine.calls.map((c) => c.secrets?.username);

  it("each item signs in as its own account, and item 2's rejected login stops neither item 1 nor item 3, now or later", async () => {
    const engine = rejectWrong();
    const h = ctx({ items: many(3), itemCredentials: perAccount(1), continueOnFail: true });
    const [data] = await executeRunSteps(h, engine);
    expect(users(engine)).toEqual(ACCOUNTS);
    expect(data.map(errorOf)).toEqual([undefined, 'login_failed: the site rejected the sign-in', undefined]);
    expect(Object.keys(h.staticData[BREAKER_KEY] as IDataObject)).toEqual([siteLoginKey('site-a', 'bob.harbor')]);
    // The next execution: item 2 is held back (the same wrong password), items 1 and 3 sign in.
    const next = rejectWrong();
    const [again] = await executeRunSteps(ctx({ items: many(3), itemCredentials: perAccount(1), staticData: h.staticData, continueOnFail: true }), next);
    expect(again.map(errorOf)).toEqual([undefined, LOCKED, undefined]);
    expect(users(next)).toEqual(['ann.north', 'cy.lake']);
    // Item 2 with a corrected password gets its one try, and its breaker is cleared.
    const fixed = rejectWrong();
    const [ok] = await executeRunSteps(ctx({ items: many(3), itemCredentials: perAccount(), staticData: h.staticData, continueOnFail: true }), fixed);
    expect(ok.map(errorOf)).toEqual([undefined, undefined, undefined]);
    expect(h.staticData[BREAKER_KEY]).toEqual({});
  });
  it('each item says which account it was: the user name on the Data item and on the error item, never the password', async () => {
    const [data] = await executeRunSteps(ctx({ items: many(3), itemCredentials: perAccount(1), continueOnFail: true }), rejectWrong());
    expect(data.map((d) => (d.json.details as IDataObject | undefined)?.account ?? d.json.account)).toEqual(ACCOUNTS);
    const text = JSON.stringify(data.map((d) => d.json));
    for (const p of [WRONG, ...ACCOUNTS.map((a) => `pass-${a}`)]) expect(text).not.toContain(p);
    // Without a Site Login there is no account.
    const [plain] = await executeRunSteps(ctx({ credentials: BROWSER_ONLY, params: unsigned() }), fakeEngine(() => scriptOk()));
    expect(plain[0].json).not.toHaveProperty('account');
  });
  it('a lock held for one account turns away only that account', async () => {
    await memoryGuardStore().acquireLock(siteLoginKey('site-a', 'bob.harbor'), 60_000);
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ items: many(3), itemCredentials: perAccount(), continueOnFail: true }), engine);
    expect(data.map(errorOf)).toEqual([undefined, 'busy: another run using this Site Login is in progress', undefined]);
    expect(users(engine)).toEqual(['ann.north', 'cy.lake']);
  });
  it("a password changed for one account stops only that account's later items in the execution", async () => {
    const engine = fakeEngine((input) => scriptOk(input.secrets?.username === 'ann.north' ? { passwordChanged: true } : {}));
    const [data] = await executeRunSteps(ctx({ items: many(4), itemCredentials: perAccount(), continueOnFail: true }), engine);
    expect(data[0].json.passwordChanged).toBe(true);
    expect(data.slice(1, 3).map(errorOf)).toEqual([undefined, undefined]);
    expect(errorOf(data[3])).toMatch(/^locked_out: The password of this account was changed earlier in this execution/);
    expect(users(engine)).toEqual(ACCOUNTS);
  });
  it('a record under the key of 0.1.0, site-login:<credential id> without an account part, is ignored: every account runs', async () => {
    const staticData: IDataObject = { [BREAKER_KEY]: { 'site-login:site-a': { code: 'account_locked', at: '2026-10-01T00:00:00.000Z', resetKey: '', message: 'locked' } } };
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ items: many(3), itemCredentials: perAccount(), staticData, continueOnFail: true }), engine);
    expect(data.map(errorOf)).toEqual([undefined, undefined, undefined]);
    expect(users(engine)).toEqual(ACCOUNTS);
    // A breaker under the account's own key still stops that account.
    const login = await loginFingerprints({ username: 'ann.north', password: 'pass-ann.north' }).create();
    const now: IDataObject = { [BREAKER_KEY]: { [siteLoginKey('site-a', 'ann.north')]: { code: 'login_failed', at: '2026-10-01T00:00:00.000Z', resetKey: '', message: 'rejected', login } } };
    const [own] = await executeRunSteps(ctx({ items: many(1), itemCredentials: perAccount(), staticData: now, continueOnFail: true }), rejectWrong());
    expect(errorOf(own[0])).toBe(LOCKED);
    expect(details(own[0]).guidance).toBe(GUIDANCE.locked_out);
  });
});

describe('Login Breaker Reset Key is literal-only and cannot reset the breaker item by item', () => {
  const LOCKED = 'locked_out: A previous login of this account on example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.';
  const EXPRESSION = 'Login Breaker Reset Key must be set directly, not with an expression.';
  // Each item resolves its own key, as {{ $json.id }} would: before the fix every new key reset the breaker.
  const perItem = (i: number) => params({}, { breakerResetKey: `id-${i}` });
  const rawCases: [string, unknown][] = [
    ['an expression', '={{ $json.id }}'],
    ['the stripped form n8n saves for noDataExpression', '{{ $json.id }}'],
    ['an expression inside literal text', 'reset-{{ $json.id }}'],
  ];
  for (const [label, rawKey] of rawCases) {
    it(`${label} is a configuration error on every item before any login`, async () => {
      const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
      const rawParameters = params({}, { breakerResetKey: rawKey });
      const h = ctx({ params: perItem, rawParameters, items: many(3), continueOnFail: true });
      const [data] = await executeRunSteps(h, engine);
      expect(data.map(errorOf)).toEqual([EXPRESSION, EXPRESSION, EXPRESSION]);
      expect(data.every((d) => details(d).configError === true)).toBe(true);
      expect(engine.calls).toHaveLength(0);
      expect(h.staticData[BREAKER_KEY]).toBeUndefined();
    });
  }
  it('Options set by one expression is refused for the reset key too', async () => {
    const engine = fakeEngine(() => scriptOk());
    const rawParameters = { ...params(), options: '={{ { breakerResetKey: $json.id } }}' };
    const [data] = await executeRunSteps(ctx({ params: perItem, rawParameters, items: many(2), continueOnFail: true }), engine);
    expect(errorOf(data[0])).toMatch(/must be set directly, not with an expression\.$/);
    expect(engine.calls).toHaveLength(0);
  });
  const literalCases: [string, Partial<HarnessOptions>][] = [
    ['the key is read once per execution (item 0), even if items were to resolve differently', { params: perItem, rawParameters: params({}, { breakerResetKey: 'id-0' }) }],
    ['a literal key: item 1 login_failed, items 2 and 3 locked_out, exactly one login attempt', { params: params({}, { breakerResetKey: '2026-10-07' }) }],
  ];
  for (const [label, keyed] of literalCases) {
    it(label, async () => {
      const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
      // A breaker from an earlier execution under the old reset key: the new literal key resets it once.
      const staticData: IDataObject = {
        [BREAKER_KEY]: { [siteLoginKey('site-a', USER)]: { code: 'login_failed', at: '2026-10-01T00:00:00.000Z', resetKey: 'old', message: 'rejected' } },
      };
      const [data] = await executeRunSteps(ctx({ ...keyed, items: many(3), staticData, continueOnFail: true }), engine);
      expect(engine.calls).toHaveLength(1);
      expect(data.map(errorOf)).toEqual(['login_failed: the site rejected the sign-in', LOCKED, LOCKED]);
    });
  }
  it('a breaker tripped in this execution is not reset by another node with a different key in the same execution', async () => {
    const engine = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
    const first = ctx({ params: params({}, { breakerResetKey: 'k1' }), continueOnFail: true });
    await executeRunSteps(first, engine);
    expect(engine.calls).toHaveLength(1);
    // Same execution (shared per-execution context and static data), another node with its own literal key.
    const second = ctx({ nodeName: 'Another node', params: params({}, { breakerResetKey: 'k2' }), staticData: first.staticData, continueOnFail: true });
    const [data] = await executeRunSteps({ ...second, getContext: first.getContext }, engine);
    expect(errorOf(data[0])).toBe(LOCKED);
    expect(engine.calls).toHaveLength(1);
    // The next execution with the new key resets it, as documented.
    const next = ctx({ params: params({}, { breakerResetKey: 'k2' }), staticData: first.staticData, continueOnFail: true });
    await executeRunSteps(next, engine);
    expect(engine.calls).toHaveLength(2);
  });
});

describe('Max Items', () => {
  const message = (n: number, max: number) => `This node received ${n} items, more than Options → Max Items (${max}). Nothing ran.`;
  it('100 items run', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ items: many(100) }), engine);
    expect(engine.calls).toHaveLength(100);
    expect(data).toHaveLength(100);
  });
  it('101 items fail before any run', async () => {
    const engine = fakeEngine(() => scriptOk());
    await expect(executeRunSteps(ctx({ items: many(101) }), engine)).rejects.toThrow(message(101, 100));
    expect(engine.calls).toHaveLength(0);
  });
  it('101 items with continue-on-fail give one configuration error item per input item', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ items: many(101), continueOnFail: true }), engine);
    expect(data).toHaveLength(101);
    expect(new Set(data.map(errorOf))).toEqual(new Set([message(101, 100)]));
    expect(data.every((d) => details(d).configError === true)).toBe(true);
    expect(data.map((d) => d.pairedItem)).toEqual(data.map((_, item) => [{ item }]));
    expect(engine.calls).toHaveLength(0);
  });
  it('honours Options → Max Items', async () => {
    const engine = fakeEngine(() => scriptOk());
    await expect(executeRunSteps(ctx({ items: many(3), params: params({}, { maxItems: 2 }) }), engine)).rejects.toThrow(message(3, 2));
  });
});

describe('AI repair', () => {
  it('passes the model, Goal, Name, clamped budgets and Deliver Unconfirmed Rows', async () => {
    const engine = fakeEngine(() => agentOk());
    await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams({}, { maxActions: 10_000, maxTokens: 5, deliverUnconfirmed: true }) }), engine);
    const repair = engine.calls[0].repair;
    expect(repair).toMatchObject({ goal: GOAL, name: 'items', agentBudget: { maxActions: 200, maxTokens: 1000 }, deliverUnconfirmed: true, alreadyRan: false });
    expect(typeof repair?.model.bindTools).toBe('function');
  });
  const FILE_STEPS: Script = {
    name: 'lineitems', version: 1, startUrl: 'https://example.com/list',
    steps: [
      { intent: 'Open the list', goto: 'https://example.com/list' },
      { intent: 'Export', download: { trigger: { role: 'button', name: 'Export' } } },
    ],
  };
  it('Expected File becomes RepairInput.download', async () => {
    const engine = fakeEngine(() => agentOk());
    const expectedFile = { file: { fileType: ['csv'], namePattern: '^LINEITEMS_', minBytes: '', requiredColumns: 'Document, Amount ,', minRows: 1 } };
    await executeRunSteps(ctx({ model: STUB_MODEL, params: params({ aiRepair: true, goal: GOAL, steps: '', expectedFile }, { name: 'lineitems' }) }), engine);
    expect(engine.calls[0].repair?.download).toEqual({ mime: ['text/csv'], check: { name: '^LINEITEMS_', columns: ['Document', 'Amount'], minRows: 1 } });
  });
  it('no Expected File field set leaves RepairInput.download out', async () => {
    const engine = fakeEngine(() => agentOk());
    await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams({ expectedFile: { file: { fileType: [], namePattern: '', minBytes: 0.5, requiredColumns: ' ', minRows: 0 } } }) }), engine);
    expect(engine.calls[0].repair).not.toHaveProperty('download');
  });
  it('an Expected File the download step rules refuse is a configuration error before the browser', async () => {
    const engine = fakeEngine(() => agentOk());
    const run = async (file: Record<string, unknown>) => {
      const expectedFile = { file: { fileType: ['csv'], namePattern: '', minBytes: 0, requiredColumns: '', minRows: 0, ...file } };
      const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: params({ aiRepair: true, goal: GOAL, steps: '', expectedFile }, { name: 'lineitems' }) }), engine);
      expect(details(data[0])).toMatchObject({ configError: true });
      return errorOf(data[0]);
    };
    expect(await run({ namePattern: '(' })).toBe('Expected File: File Name Pattern (check.name) is not a valid regex');
    expect(await run({ requiredColumns: Array.from({ length: 51 }, (_, i) => `C${i}`).join(',') }))
      .toBe('Expected File: Required Columns (check.columns) must be 1 to 50 strings of at most 200 characters');
    expect(await run({ requiredColumns: 'x'.repeat(201) })).toBe('Expected File: Required Columns (check.columns) must be 1 to 50 strings of at most 200 characters');
    expect(await run({ namePattern: '^A', minBytes: 300_000_000 })).toBe('Expected File: Minimum Size (check.minBytes) must be between 1 and 209715200');
    expect(await run({ namePattern: '^A', minRows: 2_000_000_000 })).toBe('Expected File: Minimum Rows (check.minRows) must be a whole number from 0 to 1000000000');
    expect(engine.calls).toHaveLength(0);
  });
  it('an unrepairable download document is a configuration error before the browser', async () => {
    const engine = fakeEngine(() => agentOk());
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: params({ aiRepair: true, goal: GOAL, steps: FILE_STEPS }, { name: 'lineitems' }) }), engine);
    expect(engine.calls).toHaveLength(0);
    expect(errorOf(data[0])).toBe('AI repair of a download needs a check on the download step that names the file or its columns (check.name or check.columns).');
  });
  it('a file success delivers the file binary under its compiled name', async () => {
    const engine = fakeEngine(() => agentOk({ files: [{ fileName: 'LINEITEMS_1.csv', mimeType: 'text/csv', data: Buffer.from('Document\n1\n'), binaryName: 'file_1' }] }));
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, params: params({ aiRepair: true, goal: GOAL, steps: { ...FILE_STEPS, steps: [FILE_STEPS.steps[0], { intent: 'Export', download: { trigger: { role: 'button', name: 'Export' }, check: { name: '^LINEITEMS_' } } }] } }, { name: 'lineitems' }) }), engine);
    expect(Object.keys(data[0].binary ?? {})).toEqual(['file_1']);
    expect(data[0].json.files).toEqual([{ fileName: 'LINEITEMS_1.csv', mimeType: 'text/csv', bytes: 11, binaryProperty: 'file_1' }]);
  });
  it('a Goal is required when AI Repair is on', async () => {
    const engine = fakeEngine(() => agentOk());
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: repairParams({ goal: '  ' }) }), engine);
    expect(errorOf(data[0])).toBe('Goal is required when AI Repair is on');
    expect(engine.calls).toHaveLength(0);
  });
  it('one repair per execution: a later item is sent with alreadyRan', async () => {
    const engine = fakeEngine((_input, call) =>
      call === 0 ? agentOk({ llmCalls: 3, proposal: PROPOSAL }) : taskFail('drift_detected', 'Read the items: drifted (AI repair already ran in this execution)'));
    const [data, repaired] = await executeRunSteps(ctx({ model: STUB_MODEL, items: many(2), continueOnFail: true, params: repairParams() }), engine);
    expect(engine.calls.map((c) => c.repair?.alreadyRan)).toEqual([false, true]);
    expect(repaired).toHaveLength(1);
    expect(errorOf(data[1])).toBe('drift_detected: Read the items: drifted (AI repair already ran in this execution)');
  });
  it('one repair per execution: a later run of the node in the same execution is sent with alreadyRan; a new execution is not', async () => {
    const engine = fakeEngine(() => agentOk({ proposal: PROPOSAL }));
    const h = ctx({ model: STUB_MODEL, params: repairParams() });
    await executeRunSteps(h, engine);
    await executeRunSteps(h, engine); // e.g. inside Loop Over Items: same execution, the node runs again
    await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams() }), engine);
    expect(engine.calls.map((c) => c.repair?.alreadyRan)).toEqual([false, true, false]);
  });
  it('agent-lane results that spent no model effort do not use up the repair', async () => {
    const before = [
      taskFail('drift_detected', 'repair cannot record field extraction yet: update the steps by hand', { lane: 'agent' }),
      taskFail('browser_unavailable', 'Could not connect to the browser server', { lane: 'agent', llmCalls: 0 }),
      taskFail('site_down', 'HTTP 503 at https://example.com/list', { lane: 'agent' }),
      taskFail('incomplete', 'run cancelled', { lane: 'agent', llmCalls: 0, tokens: 0 }),
    ];
    const engine = fakeEngine((_input, call) => before[call] ?? agentOk());
    await executeRunSteps(ctx({ model: STUB_MODEL, items: many(5), continueOnFail: true, params: repairParams({ steps: '', signature: '', approvedBy: '' }) }), engine);
    expect(engine.calls.map((c) => c.repair?.alreadyRan)).toEqual([false, false, false, false, false]);
  });
  it('model effort uses up the repair: a failure after a model call, or a result with repaired steps', async () => {
    for (const first of [taskFail('incomplete', 'the proof did not pass', { lane: 'agent', llmCalls: 1 }), agentOk({ llmCalls: 0, proposal: PROPOSAL })]) {
      const engine = fakeEngine((_input, call) => (call === 0 ? first : agentOk()));
      await executeRunSteps(ctx({ model: STUB_MODEL, items: many(2), continueOnFail: true, params: repairParams() }), engine);
      expect(engine.calls.map((c) => c.repair?.alreadyRan)).toEqual([false, true]);
    }
  });
  it('a script-lane success with AI Repair on never fetches the model', async () => {
    const h = ctx({ model: STUB_MODEL, params: repairParams() });
    await executeRunSteps(h, fakeEngine(() => scriptOk()));
    expect(h.modelRequests).toBe(0);
  });
  it('a script-lane result or an engine configuration error does not use up the repair', async () => {
    const engine = fakeEngine((_input, call) =>
      call === 0 ? scriptOk() : call === 1 ? taskFail('policy_violation', 'AI repair needs an ID Pattern and an extract step.', { configError: true, lane: 'agent' }) : agentOk());
    await executeRunSteps(ctx({ model: STUB_MODEL, items: many(3), continueOnFail: true, params: repairParams() }), engine);
    expect(engine.calls.map((c) => c.repair?.alreadyRan)).toEqual([false, false, false]);
  });
  it('repair preconditions are configuration errors before the lock and before any run', async () => {
    await memoryGuardStore().acquireLock(siteLoginKey('site-a', USER), 60_000); // a held lock would answer busy: the precondition comes first
    const engine = fakeEngine(() => agentOk());
    const submit = { ...STEPS, steps: [...STEPS.steps, { intent: 'Send the form', submit: { host: 'example.com', path: '/send', button: { css: 'button' } } }] };
    const cases: [Record<string, unknown>, Record<string, unknown>, string][] = [
      [{}, { idPattern: '' }, 'AI repair needs an ID Pattern and an extract step.'],
      [{ steps: { ...STEPS, steps: [STEPS.steps[0]] } }, {}, 'AI repair needs an ID Pattern and an extract step.'],
      [{ steps: submit }, {}, 'AI repair is not available for steps that submit forms or download through a form.'],
      [{ steps: '', signature: '', approvedBy: '' }, { name: '  ' }, 'A first run needs a name: set Options → Name.'],
    ];
    for (const [over, options, message] of cases) {
      const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: repairParams(over, options) }), engine);
      expect(errorOf(data[0])).toBe(message);
      expect(details(data[0])).toMatchObject({ configError: true, code: null, submitted: false });
    }
    expect(engine.calls).toHaveLength(0);
  });
  it('repair refused after a write: a policy_violation failure that says the run submitted', async () => {
    const refused = 'AI repair is not available for steps that submit forms or download through a form.';
    const engine = fakeEngine(() => taskFail('policy_violation', refused, { submitted: true, failure: { index: 2, intent: 'Read the items', message: 'drifted' } }));
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: repairParams() }), engine);
    expect(errorOf(data[0])).toBe(`policy_violation: ${refused}`);
    expect(details(data[0])).toMatchObject({ code: 'policy_violation', lane: 'script', stepIntent: 'Read the items', submitted: true });
    expect(details(data[0]).configError).toBeUndefined();
    const err = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams() }), engine).catch((e: unknown) => e);
    expect((err as NodeOperationError).message).toBe(`policy_violation: ${refused}`);
    expect((err as NodeOperationError).context).toMatchObject({ code: 'policy_violation', submitted: true });
  });
  it('an engine configuration error after a write still says the run submitted', async () => {
    const refused = 'AI repair is not available for steps that submit forms or download through a form.';
    const engine = fakeEngine(() => taskFail('policy_violation', refused, { configError: true, submitted: true }));
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: repairParams() }), engine);
    expect(data[0].json).toEqual({
      error: refused, message: refused,
      details: { configError: true, code: null, name: 'items', version: null, hash: '', lane: null, log: [], submitted: true, guidance: CONFIG_GUIDANCE },
    });
    const err = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams() }), engine).catch((e: unknown) => e);
    expect((err as NodeOperationError).message).toBe(refused);
    expect((err as NodeOperationError).context).toMatchObject({ configError: true, code: null, submitted: true });
  });
  it('withheld agent rows: the engine message, with its reason, is the error', async () => {
    const withheld = 'the repaired steps did not pass the proof, so the rows were not delivered (turn on Options → Deliver Unconfirmed Rows to receive them). Reason: 2 rows missing';
    const engine = fakeEngine(() => taskFail('incomplete', withheld, { lane: 'agent', llmCalls: 3 }));
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: repairParams() }), engine);
    expect(errorOf(data[0])).toBe(`incomplete: ${withheld}. The next runs do not try AI Repair again for these steps until the Goal, the steps or AI Repair Reset Key change.`);
    expect(details(data[0])).toMatchObject({ lane: 'agent', submitted: false });
  });
  it('AI Repair on without a model: drift says to connect one, and empty steps are a configuration error', async () => {
    const drift = 'Read the items: Visible Text "Next" matches 3 elements. Use a more specific locator; it must match exactly one.';
    const engine = fakeEngine(() => taskFail('drift_detected', drift));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true, params: repairParams() }), engine);
    expect(engine.calls[0].repair).toBeUndefined();
    expect(errorOf(data[0])).toBe(`drift_detected: ${drift} (${NO_MODEL})`);
    const [empty] = await executeRunSteps(ctx({ continueOnFail: true, params: repairParams({ steps: '' }) }), engine);
    expect(errorOf(empty[0])).toBe(NO_MODEL);
    expect(details(empty[0]).configError).toBe(true);
    expect(engine.calls).toHaveLength(1);
  });
  it('an engine configuration error becomes a configuration error item', async () => {
    const engine = fakeEngine(() => taskFail('policy_violation', 'AI repair needs an ID Pattern and an extract step.', { configError: true, lane: 'agent' }));
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: repairParams() }), engine);
    expect(data[0].json).toEqual({
      error: 'AI repair needs an ID Pattern and an extract step.', message: 'AI repair needs an ID Pattern and an extract step.',
      // The engine said no write left: a queue item's Complete may let it be tried again.
      details: { configError: true, code: null, name: 'items', version: null, hash: '', lane: null, log: [], submitted: false, guidance: CONFIG_GUIDANCE, nothingWritten: true },
    });
  });
});

// details.nothingWritten: present only when the node knows nothing was written, so that Complete Queue Item's default
// ("A Write May Have Gone Out" unless the item says nothing was written) fails safe.
describe('Run Steps says when nothing was written (details.nothingWritten)', () => {
  it('a failure after which the engine says no write left carries it, on the item and on the error', async () => {
    const engine = fakeEngine(() => taskFail('drift_detected', 'no element matched', { submitted: false }));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    expect(details(data[0])).toMatchObject({ code: 'drift_detected', submitted: false, nothingWritten: true });
    const err = await executeRunSteps(ctx({}), engine).catch((e: unknown) => e);
    expect((err as NodeOperationError).context).toMatchObject({ code: 'drift_detected', nothingWritten: true });
  });
  it('a failure after a write never carries it', async () => {
    const engine = fakeEngine(() => taskFail('incomplete', 'run cancelled', { submitted: true }));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    expect(details(data[0])).toMatchObject({ submitted: true });
    expect('nothingWritten' in details(data[0])).toBe(false);
  });
  it('a refusal before the run carries it: nothing ran', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ continueOnFail: true, params: repairParams({ steps: '', aiRepair: false }) }), engine);
    expect(details(data[0])).toMatchObject({ configError: true, nothingWritten: true });
    expect(engine.calls).toHaveLength(0);
  });
  it('an engine refusal after a write never carries it, and says submitted', async () => {
    const engine = fakeEngine(() => taskFail('policy_violation', 'AI repair needs an ID Pattern and an extract step.', { configError: true, lane: 'agent', submitted: true }));
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: repairParams() }), engine);
    expect(details(data[0])).toMatchObject({ configError: true, submitted: true });
    expect('nothingWritten' in details(data[0])).toBe(false);
  });
  it('a run that threw does not carry it: the node cannot know', async () => {
    const engine = fakeEngine(() => {
      throw new Error('the browser went away');
    });
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    expect(details(data[0]).configError).toBe(true);
    expect('nothingWritten' in details(data[0])).toBe(false);
  });
});

// Options → Wait for a Free Browser Session: the engine's session wait, before Max Seconds, and a run still waiting when
// it ends is busy (no_free_session), shaped like a desktop run that found no free machine (no_free_machine).
describe('Run Steps: Wait for a Free Browser Session', () => {
  const NO_SESSION = 'No browser session of the browser service at wss://browser.example.net/pw was free within the wait of 300 s (no_free_session).';
  const waitOf = async (options: Record<string, unknown>) => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ params: unsigned({}, options), credentials: BROWSER_ONLY }), engine);
    return engine.calls[0].endpoint.sessionWaitMs;
  };
  it('is 300 seconds unless set, whole seconds from 0 to 600, and goes to the engine as sessionWaitMs', async () => {
    expect(await waitOf({})).toBe(300_000);
    expect(await waitOf({ waitForSession: 0 })).toBe(0);
    expect(await waitOf({ waitForSession: 45 })).toBe(45_000);
    expect(await waitOf({ waitForSession: '120' })).toBe(120_000);
    expect(await waitOf({ waitForSession: 12.7 })).toBe(12_000);
    // Out of range or not a number: clamped, or the default, as Max Seconds is.
    expect(await waitOf({ waitForSession: 5000 })).toBe(600_000);
    expect(await waitOf({ waitForSession: -5 })).toBe(0);
    expect(await waitOf({ waitForSession: 'soon' })).toBe(300_000);
  });
  it('does not change Max Seconds: the engine starts the budget once the run has a session', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ params: unsigned({}, { maxSeconds: 60, waitForSession: 600 }), credentials: BROWSER_ONLY }), engine);
    expect(engine.calls[0]).toMatchObject({ budgetMs: 60_000, endpoint: { sessionWaitMs: 600_000 } });
  });
  it("the Site Login's lock lasts the wait, then Max Seconds, then the grace", async () => {
    const ttls: number[] = [];
    const base = memoryGuardStore();
    const redis = async (): Promise<GuardStore> => ({ ...base, acquireLock: (key, ttl) => { ttls.push(ttl); return base.acquireLock(key, ttl); } });
    const withRedis = { credentials: { ...ALL, playwrightRedisApi: REDIS_CRED }, credentialIds: { ...IDS, playwrightRedisApi: 'redis-1' } };
    await executeRunSteps(ctx({ ...withRedis, params: params({ shareAcrossWorkers: true }, { maxSeconds: 120, waitForSession: 200 }) }), fakeEngine(() => scriptOk()), { redis, executionsMode: 'queue' });
    await executeRunSteps(ctx({ ...withRedis, params: params({ shareAcrossWorkers: true }, { maxSeconds: 120 }) }), fakeEngine(() => scriptOk()), { redis, executionsMode: 'queue' });
    expect(ttls).toEqual([200_000 + 120_000 + 60_000, 300_000 + 120_000 + 60_000]);
  });
  it('no free session within the wait: busy with cause no_free_session, nothing written, and guidance about capacity, never the credential', async () => {
    const engine = fakeEngine(() => taskFail('busy', NO_SESSION, { cause: 'no_free_session' }));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    expect(errorOf(data[0])).toBe(`busy: ${NO_SESSION}`);
    const d = details(data[0]);
    expect(d).toMatchObject({ code: 'busy', cause: 'no_free_session', nothingWritten: true, submitted: false, message: NO_SESSION, guidance: NO_FREE_SESSION_GUIDANCE });
    expect(d.controlError).toBeUndefined();
    expect(NO_FREE_SESSION_GUIDANCE).toBe(
      'No session of the browser service was free for the whole wait, so nothing ran: every session was in use, or the browser service was shutting down. Run it later; if it keeps happening, raise Options → Wait for a Free Browser Session (at most 600 seconds), add browser capacity (more replicas or more sessions per replica), or start fewer runs at once.',
    );
    expect(NO_FREE_SESSION_GUIDANCE).not.toMatch(/credential|token/i);
    const err = await executeRunSteps(ctx({}), engine).catch((e: unknown) => e);
    expect((err as NodeOperationError).message).toBe(`busy: ${NO_SESSION}`);
    expect((err as NodeOperationError).description).toBe(`busy: ${NO_FREE_SESSION_GUIDANCE}`);
    expect((err as NodeOperationError).context).toMatchObject({ code: 'busy', cause: 'no_free_session', nothingWritten: true });
  });
  it('the other ways a browser is not there keep browser_unavailable and its guidance, with no cause', async () => {
    for (const message of [
      'The browser server at wss://browser.example.net/pw refused the token. Check the Token in the RPA Browser credential.',
      'Could not connect to the browser server at wss://browser.example.net/pw.',
    ]) {
      const [data] = await executeRunSteps(ctx({ continueOnFail: true }), fakeEngine(() => taskFail('browser_unavailable', message)));
      expect(details(data[0])).toMatchObject({ code: 'browser_unavailable', guidance: GUIDANCE.browser_unavailable });
      expect(details(data[0]).cause).toBeUndefined();
    }
  });
});

describe('AI repair on steps it cannot repair (several downloads)', () => {
  const dl = (name: string) => ({ intent: `Download ${name}`, download: { trigger: { role: 'link', name }, check: { name } } });
  const TWO: Script = { name: 'items', version: 3, startUrl: 'https://example.com/list', steps: [{ intent: 'Open the list', goto: 'https://example.com/list' }, dl('A'), dl('B')] };
  const OFF = 'AI repair does not run on these steps: it repairs a download only in steps with exactly one download step, outside paginate, and no extract step';
  it('the steps run with AI Repair left on, and the Data item says why it did not run', async () => {
    const engine = fakeEngine(() => scriptOk({ repairOff: OFF }));
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams({ steps: TWO }) }), engine);
    expect(engine.calls).toHaveLength(1);
    expect(engine.calls[0].repair).toBeDefined();
    expect(data[0].json.repairOff).toBe(OFF);
    const [plain] = await executeRunSteps(ctx(), fakeEngine(() => scriptOk()));
    expect(plain[0].json).not.toHaveProperty('repairOff');
  });
  it('a failed run says it in its details too', async () => {
    const engine = fakeEngine(() => taskFail('drift_detected', `step 2 failed (${OFF})`, { repairOff: OFF }));
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: repairParams({ steps: TWO }) }), engine);
    expect(details(data[0])).toMatchObject({ code: 'drift_detected', repairOff: OFF });
  });
});

describe('optional groups: a skipped group in the output, and a wrong value as a configuration error', () => {
  it('the Data item says which groups were skipped and why', async () => {
    const skippedGroups = [{ name: 'exportSales', from: 9, to: 14, why: 'exportSales is not set' }];
    const [data] = await executeRunSteps(ctx(), fakeEngine(() => scriptOk({ skippedGroups })));
    expect(data[0].json.skippedGroups).toEqual(skippedGroups);
    const [none] = await executeRunSteps(ctx(), fakeEngine(() => scriptOk()));
    expect(none[0].json).not.toHaveProperty('skippedGroups');
  });
  it('a value other than true or false is a configuration error whose guidance points at Options → Variables, not the Site Login', async () => {
    const wrong = 'steps 9 to 14 run only when exportSales is true, and its value is neither true nor false: set exportSales to true or false in Run Steps → Options → Variables, or leave it empty to skip them';
    const engine = fakeEngine(() => taskFail('policy_violation', wrong, { configError: true }));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    expect(data[0].json).toMatchObject({ error: wrong, details: { configError: true, code: null, guidance: GROUP_VAR_GUIDANCE } });
    expect(GROUP_VAR_GUIDANCE).toBe('An optional group\'s run variable is neither true nor false. Set it to true or false in Run Steps → Options → Variables (an expression may read the item), or leave it empty to skip the group\'s steps.');
    expect(GROUP_VAR_GUIDANCE).not.toContain('Site Login');
    const err = await executeRunSteps(ctx(), engine).catch((e: unknown) => e);
    expect((err as NodeOperationError).description).toBe(GROUP_VAR_GUIDANCE);
    // Other configuration errors keep the general guidance.
    const [other] = await executeRunSteps(ctx({ continueOnFail: true }), fakeEngine(() => taskFail('policy_violation', 'Steps is empty', { configError: true })));
    expect(details(other[0]).guidance).toBe(CONFIG_GUIDANCE);
  });
});

describe('a repair that failed does not try again until a person acts', () => {
  const NOT_AGAIN = 'The next runs do not try AI Repair again for these steps until the Goal, the steps or AI Repair Reset Key change.';
  const HELD_V3 = 'a repair already failed for steps version 3, so AI Repair did not run: change the Goal, approve a new version of the steps, or change AI Repair Reset Key in Options, to let it try again';
  const HELD_GUIDANCE = 'A repair of these steps already failed, so this run did not call the chat model. Find the data on the site yourself, then say where it is now in the Goal on the RPA node, or change the steps on the import form: either one lets it try again. To let it try again unchanged, type a new value (any text) in Options → AI Repair Reset Key.';
  const OUT_OF_TOKENS = 'the agent ran out of budget: the token budget of 1000 ran out. It used 1 chat model call and 3,210 tokens.';
  const DRIFT = 'Read the items: no element matches';
  /** The engine as it answers: a held repair reports the drift with the reason; otherwise `first` (a repair's result). */
  const engineThat = (first: Parameters<typeof fakeEngine>[0]) => fakeEngine((input, call) => {
    if (input.repair?.held) return taskFail('drift_detected', `${DRIFT} (${input.repair.held})`);
    return first(input, call);
  });
  const failing = () => engineThat(() => taskFail('incomplete', OUT_OF_TOKENS, { lane: 'agent', llmCalls: 1, tokens: 3210 }));
  const run = (engine: ReturnType<typeof fakeEngine>, over: Partial<HarnessOptions> = {}, deps: Parameters<typeof executeRunSteps>[2] = {}) =>
    executeRunSteps(ctx({ model: STUB_MODEL, continueOnFail: true, params: repairParams(), ...over }), engine, deps);
  const held = (engine: ReturnType<typeof fakeEngine>) => engine.calls.map((c) => c.repair?.held);

  it('a repair that fails after a model call is remembered: the next run does not call the model and says why, in one sentence', async () => {
    const staticData: IDataObject = {};
    const engine = failing();
    const [first] = await run(engine, { staticData });
    expect(errorOf(first[0])).toBe(`incomplete: ${OUT_OF_TOKENS} ${NOT_AGAIN}`);
    // The record holds no message, no step, no site data: when, the reset key, the version, the code and what it used.
    const records = staticData.playwrightRepairStops as Record<string, IDataObject>;
    expect(Object.values(records)).toEqual([{ at: expect.any(String), resetKey: '', version: 3, code: 'incomplete', llmCalls: 1, tokens: 3210 }]);
    expect(Object.keys(records)[0]).toMatch(/^repair:[0-9a-f]{24}$/);
    const [second] = await run(engine, { staticData });
    expect(held(engine)).toEqual([undefined, HELD_V3]);
    expect(errorOf(second[0])).toBe(`drift_detected: ${DRIFT} (${HELD_V3})`);
    expect(details(second[0]).guidance).toBe(HELD_GUIDANCE);
  });

  it('a first build that failed holds the next first build, with its own words', async () => {
    const engine = failing();
    const first = repairParams({ steps: '', signature: '', approvedBy: '' });
    await run(engine, { params: first });
    await run(engine, { params: first });
    expect(held(engine)).toEqual([undefined,
      'a repair already failed for the first version of these steps, so AI Repair did not run: change the Goal, approve a new version of the steps, or change AI Repair Reset Key in Options, to let it try again']);
  });

  it('a new version of the steps, a new Goal or another workflow tries again', async () => {
    const engine = failing();
    await run(engine);
    await run(engine, { params: repairParams({ steps: { ...STEPS, version: 4 } }, { expectedVersion: '4' }) });
    await run(engine, { params: repairParams({ goal: `${GOAL} They are under Reports now.` }) });
    await run(engine, { workflowId: 'wf-2' });
    expect(held(engine)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('a Goal that is an expression holds by its text as saved, not by the value it gives each run or item', async () => {
    // The Goal built from the time, an account or item data gives another text each run: keyed on that, every run would
    // pay for a repair that already failed. The record is keyed on the expression as written; changing it tries again.
    const staticData: IDataObject = {};
    const engine = failing();
    const saved = '={{ "Read the items of " + $json.account + " on " + $now.toISODate() }}';
    const asRun = (goal: string, raw = saved) => {
      const resolved = repairParams({ goal });
      return run(engine, { staticData, params: resolved, rawParameters: { ...resolved, goal: raw } });
    };
    await asRun('Read the items of north on 2026-11-30');
    await asRun('Read the items of south on 2026-12-01');
    expect(held(engine)).toEqual([undefined, HELD_V3]);
    await asRun('Read the items of south on 2026-12-01 under Reports', '={{ "Read the items of " + $json.account + " under Reports" }}');
    expect(held(engine)[2]).toBeUndefined();
    // A typed Goal keeps its own text as the key, as before: the same as giving it as the value.
    const typed: IDataObject = {};
    const typedEngine = failing();
    await run(typedEngine, { staticData: typed });
    await run(typedEngine, { staticData: typed, params: repairParams(), rawParameters: repairParams() });
    expect(held(typedEngine)).toEqual([undefined, HELD_V3]);
  });

  it('a new AI Repair Reset Key lets it try again and clears the record; a repair that fails again is held under the new key', async () => {
    const staticData: IDataObject = {};
    const engine = failing();
    await run(engine, { staticData });
    const withKey = (k: string) => repairParams({}, { repairResetKey: k });
    await run(engine, { staticData, params: withKey(' 2026-11-16 ') });
    expect(held(engine)).toEqual([undefined, undefined]);
    // It failed again under the new key: held while the key stays, whatever spaces surround it.
    await run(engine, { staticData, params: withKey('2026-11-16') });
    expect(held(engine)[2]).toBe(HELD_V3);
    expect(Object.values(staticData.playwrightRepairStops as IDataObject)).toEqual([expect.objectContaining({ resetKey: '2026-11-16' })]);
    // Back to empty is a change too.
    await run(engine, { staticData, params: withKey('') });
    expect(held(engine)[3]).toBeUndefined();
  });

  it('AI Repair Reset Key is typed, never an expression', async () => {
    const engine = failing();
    const [data] = await run(engine, { params: repairParams({}, { repairResetKey: '={{ $now }}' }) });
    expect(errorOf(data[0])).toMatch(/AI Repair Reset Key/);
    expect(engine.calls).toHaveLength(0);
  });

  it('kept across a restart in static data, and written back to static data when only this process knows it', async () => {
    const staticData: IDataObject = {};
    const engine = failing();
    await run(engine, { staticData });
    resetGuardsForTests(); // n8n restarted: only static data remembers
    await run(engine, { staticData });
    // A manual run whose static data n8n did not save: this process remembers, and writes it back.
    const fresh: IDataObject = {};
    await run(engine, { staticData: fresh });
    expect(held(engine)).toEqual([undefined, HELD_V3, HELD_V3]);
    expect(Object.keys(fresh.playwrightRepairStops as IDataObject)).toHaveLength(1);
    // A held run where static data already has the record leaves static data as it was (n8n saves it only on a change).
    const before = staticData.playwrightRepairStops;
    await run(engine, { staticData });
    expect(staticData.playwrightRepairStops).toBe(before);
  });

  it('a record kept under another reset key in this process does not undo the one static data holds under the current key', async () => {
    const staticData: IDataObject = {};
    const engine = failing();
    await run(engine, { staticData, params: repairParams({}, { repairResetKey: 'a' }) });
    // A manual run under key b, whose static data n8n did not save, failed too: this process now knows the b record.
    await run(engine, { staticData: {}, params: repairParams({}, { repairResetKey: 'b' }) });
    await run(engine, { staticData, params: repairParams({}, { repairResetKey: 'a' }) });
    expect(held(engine)).toEqual([undefined, undefined, HELD_V3]);
  });

  it('which failures are remembered: any after a model call, and rows without proven steps; not a cancel, a login, a configuration error or no model call', async () => {
    const remembered = [
      taskFail('not_found', 'the agent did not find the data: gone. It used 4 chat model calls and 9,000 tokens.', { lane: 'agent', llmCalls: 4 }),
      taskFail('incomplete', 'model unavailable: overloaded. It used 2 chat model calls and 5,000 tokens.', { lane: 'agent', llmCalls: 2 }),
      agentOk({ llmCalls: 3 }), // Deliver Unconfirmed Rows: rows, but no proven steps
    ];
    for (const result of remembered) {
      resetGuardsForTests();
      const engine = engineThat(() => result);
      await run(engine);
      await run(engine);
      expect(held(engine)[1]).toBe(HELD_V3);
    }
    const controller = new AbortController();
    controller.abort();
    const forgotten: [Parameters<typeof fakeEngine>[0], Partial<HarnessOptions>][] = [
      [() => taskFail('incomplete', 'run cancelled. It used 2 chat model calls and 4,000 tokens.', { lane: 'agent', llmCalls: 2 }), { signal: controller.signal }],
      [() => taskFail('login_failed', "the site rejected the agent's sign-in: wrong. It used 2 chat model calls and 4,000 tokens.", { lane: 'agent', llmCalls: 2 }), { credentials: BROWSER_ONLY, params: repairParams({ requireSignedSteps: false, signature: '', approvedBy: '', startUrl: 'https://example.com/list' }) }],
      [() => taskFail('policy_violation', 'AI repair needs an ID Pattern and an extract step.', { lane: 'agent', configError: true, llmCalls: 1 }), {}],
      [() => taskFail('site_down', 'HTTP 503 at https://example.com/list', { lane: 'agent', llmCalls: 0 }), {}],
      [() => taskFail('drift_detected', DRIFT), {}],
      [() => agentOk({ llmCalls: 3, proposal: PROPOSAL }), {}],
    ];
    for (const [result, over] of forgotten) {
      resetGuardsForTests();
      const engine = engineThat(result);
      await run(engine, over);
      await run(engine, { ...over, signal: undefined });
      expect(held(engine)).toEqual([undefined, undefined]);
    }
  });

  it('AI Repair off, or no model: nothing is read or written', async () => {
    const staticData: IDataObject = {};
    const engine = failing();
    await run(engine, { staticData });
    const off = fakeEngine(() => taskFail('drift_detected', DRIFT));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true, staticData, params: params() }), off);
    expect(errorOf(data[0])).toBe(`drift_detected: ${DRIFT}`);
    expect(off.calls[0].repair).toBeUndefined();
  });

  it('with RPA Redis shared across workers: kept in Redis, not static data, and another worker is held', async () => {
    const base = memoryGuardStore();
    let opened = 0;
    let closed = 0;
    const redis = async (): Promise<GuardStore> => { opened++; return { ...base, shared: true, close: async () => { closed++; } }; };
    const withRedis = { credentials: { ...BROWSER_ONLY, playwrightRedisApi: REDIS_CRED }, credentialIds: { ...IDS, playwrightRedisApi: 'redis-1' } };
    const p = repairParams({ shareAcrossWorkers: true, requireSignedSteps: false, signature: '', approvedBy: '', startUrl: 'https://example.com/list' });
    const staticData: IDataObject = {};
    const engine = failing();
    await run(engine, { ...withRedis, staticData, params: p }, { redis, executionsMode: 'queue' });
    expect(staticData).toEqual({});
    await run(engine, { ...withRedis, staticData: {}, params: p }, { redis, executionsMode: 'queue' });
    expect(held(engine)).toEqual([undefined, HELD_V3]);
    expect(closed).toBe(opened);
  });

  it('a Redis that cannot be read holds the repair (no model call) and says why; the run still runs its steps', async () => {
    const redis = async (): Promise<GuardStore> => { throw new ConfigError('The Redis server could not be reached (ECONNREFUSED), so no login was tried.'); };
    const withRedis = { credentials: { ...BROWSER_ONLY, playwrightRedisApi: REDIS_CRED }, credentialIds: { ...IDS, playwrightRedisApi: 'redis-1' } };
    const p = repairParams({ shareAcrossWorkers: true, requireSignedSteps: false, signature: '', approvedBy: '', startUrl: 'https://example.com/list' });
    const engine = failing();
    await run(engine, { ...withRedis, params: p }, { redis });
    expect(held(engine)).toEqual(['AI Repair did not run: whether a repair of these steps already failed could not be checked (The Redis server could not be reached (ECONNREFUSED))']);
  });

  it('queue mode without Redis and without a Site Login: no configuration error, static data untouched, this process remembers', async () => {
    const p = repairParams({ requireSignedSteps: false, signature: '', approvedBy: '', startUrl: 'https://example.com/list' });
    const staticData: IDataObject = {};
    const engine = failing();
    await run(engine, { credentials: BROWSER_ONLY, staticData, params: p }, { executionsMode: 'queue' });
    await run(engine, { credentials: BROWSER_ONLY, staticData, params: p }, { executionsMode: 'queue' });
    expect(staticData).toEqual({});
    expect(held(engine)).toEqual([undefined, HELD_V3]);
  });

  it('one repair per execution still has its own words; the record is not consulted then', async () => {
    const engine = engineThat((input, call) => (call === 0 ? taskFail('incomplete', OUT_OF_TOKENS, { lane: 'agent', llmCalls: 1 }) : taskFail('drift_detected', `${DRIFT} (AI repair already ran in this execution)`)));
    const [data] = await run(engine, { items: many(2) });
    expect(engine.calls.map((c) => [c.repair?.alreadyRan, c.repair?.held])).toEqual([[false, undefined], [true, undefined]]);
    expect(errorOf(data[1])).toBe(`drift_detected: ${DRIFT} (AI repair already ran in this execution)`);
  });
});

describe('outputs', () => {
  it('one output with AI Repair off; two with it on or set by an expression, even when it resolves to false', async () => {
    const engine = fakeEngine(() => scriptOk());
    expect(await executeRunSteps(ctx(), engine)).toHaveLength(1);
    expect(await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams() }), engine)).toHaveLength(2);
    const resolved = params({ aiRepair: false });
    const out = await executeRunSteps(ctx({ params: resolved, rawParameters: { ...resolved, aiRepair: '={{ $json.repair }}' } }), engine);
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual([]);
    expect(engine.calls[2].repair).toBeUndefined();
  });
  it('script lane: page facts, the step log with outputs, verified rows, files, blocked writes and binaries', async () => {
    const log = [
      { index: 0, intent: 'Open the list', status: 'ok' as const, ms: 10 },
      { index: 2, intent: 'Take a screenshot', status: 'ok' as const, ms: 30, output: { binary: 'screenshot_2' } },
    ];
    const engine = fakeEngine(() => scriptOk({
      name: 'items', version: 3, hash: 'c3'.repeat(32), verified: true, confirmed: true, submitted: true, log,
      rows: [{ id: 'SKU-1001', title: 'Widget' }],
      outputs: [{ index: 2, verb: 'screenshot', binary: { name: 'screenshot_2', fileName: 'screenshot_2.png', mimeType: 'image/png', data: Buffer.from('png') } }],
      files: [{ fileName: 'report.csv', mimeType: 'text/csv', data: Buffer.from('a,b\n'), binaryName: 'file_3' }],
      blockedRequests: [{ method: 'POST', host: 'collect.example.net', path: '/b' }],
      trace: Buffer.from('zip'),
    }));
    const [data] = await executeRunSteps(ctx(), engine);
    expect(data[0].json).toEqual({
      url: 'https://example.com/list', title: 'Items', status: 200, name: 'items', version: 3, hash: 'c3'.repeat(32), lane: 'script',
      confirmed: true, llmCalls: 0, durationMs: 1200, llmTokens: 0, log, rows: [{ id: 'SKU-1001', title: 'Widget' }],
      files: [{ fileName: 'report.csv', mimeType: 'text/csv', bytes: 4, binaryProperty: 'file_3' }],
      blockedRequests: [{ method: 'POST', host: 'collect.example.net', path: '/b' }], submitted: true, account: USER,
    });
    expect(Object.keys(data[0].binary ?? {}).sort()).toEqual(['file_3', 'screenshot_2', 'trace']);
    expect(data[0].binary?.screenshot_2).toMatchObject({ fileName: 'screenshot_2.png', mimeType: 'image/png' });
    expect(data[0].binary?.trace).toMatchObject({ fileName: 'items-trace.zip', mimeType: 'application/zip' });
    expect(data[0].pairedItem).toEqual([{ item: 0 }]);
  });
  it('without an extract step there is no rows key, and empty lists are left out', async () => {
    const [data] = await executeRunSteps(ctx(), fakeEngine(() => scriptOk({ rows: [], verified: false })));
    expect(Object.keys(data[0].json)).toEqual(['url', 'title', 'status', 'name', 'version', 'hash', 'lane', 'confirmed', 'llmCalls', 'durationMs', 'llmTokens', 'log', 'account']);
    expect(data[0].binary).toBeUndefined();
  });
  it('agent lane: rows go to Data, and the Repaired steps item goes to the second output', async () => {
    const engine = fakeEngine(() => agentOk({ rows: [{ id: 'SKU-1001' }], confirmed: true, llmCalls: 3, proposal: PROPOSAL }));
    const [data, repaired] = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams() }), engine);
    expect(data[0].json).toMatchObject({
      lane: 'agent', name: 'items', version: 3, hash: scriptHash(STEPS), confirmed: true, llmCalls: 3, durationMs: 20_000, llmTokens: 1000, rows: [{ id: 'SKU-1001' }],
    });
    expect(repaired).toHaveLength(1);
    expect(Object.keys(repaired[0].json)).toEqual([
      'name', 'baseVersion', 'version', 'steps', 'hash', 'digest', 'evidence', 'changes', 'safetyFlags', 'evidenceLine', 'changeList', 'safetyLine', 'reviewChanges', 'reviewSteps', 'attachmentNames',
    ]);
    // A repair: the change list as the approval emails show it. An entry that names no step keeps the run's words.
    expect(repaired[0].json.reviewChanges).toEqual([{ change: 'Changed', text: 'Read the product list', was: 'Read the items' }]);
    // The whole repaired bot, as the import's review page lists it: every step, not only the changed ones.
    expect(repaired[0].json.reviewSteps).toEqual([
      { text: 'Open example.com/list', describedAs: 'Open the list', quiet: true, marks: [] },
      { text: 'Read the items', marks: [] },
    ]);
    expect(repaired[0].json).toMatchObject({
      name: 'items', baseVersion: 3, version: 4, hash: 'd4'.repeat(32), digest: proposalDigest({ ...PROPOSAL, safetyFlags: ['host: example.com'] }), safetyFlags: ['host: example.com'], evidenceLine: 'Proven in a fresh browser: 3 of 3 rows',
      changeList: 'Changed: Read the items -> Read the product list', safetyLine: 'host: example.com', attachmentNames: 'before,after',
    });
    expect(repaired[0].json.steps).toEqual(JSON.parse(JSON.stringify(PROPOSAL.steps)));
    expect(repaired[0].binary?.before).toMatchObject({ fileName: 'before-v3.png', mimeType: 'image/png' });
    expect(repaired[0].binary?.after).toMatchObject({ fileName: 'after-v4.png', mimeType: 'image/png' });
    // The proof run's trace: the new steps replayed alone, for the reviewer (not in attachmentNames, which names the screenshots).
    expect(repaired[0].binary?.trace).toMatchObject({ fileName: 'items-v4-proof-trace.zip', mimeType: 'application/zip' });
    expect(repaired[0].pairedItem).toEqual([{ item: 0 }]);
    expect(JSON.stringify(repaired[0].json)).not.toMatch(/proposal/i);
  });
  it('a repair labels a description on a step the model wrote as the AI\'s, and only there', async () => {
    // The model kept step 1 from version 3 and added step 2: the change list names step 2 only.
    const added = { intent: 'Open Compliance', click: { role: 'link', name: 'Compliance' } };
    const steps = { ...STEPS, version: 4, steps: [STEPS.steps[0], added, STEPS.steps[1]] } as Script;
    const proposal = { ...PROPOSAL, steps, changes: [{ was: null, now: describeStep(added as never) }] };
    const [, repaired] = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams() }), fakeEngine(() => agentOk({ proposal })));
    expect(repaired[0].json.reviewSteps).toEqual([
      { text: 'Open example.com/list', describedAs: 'Open the list', quiet: true, marks: [] },
      { text: 'Click Compliance', describedAs: 'Open Compliance', quiet: true, byAi: true, marks: [] },
      { text: 'Read the items', marks: [] },
    ]);
  });
  it('a first run (empty steps) sends no Data item: its only output is the Repaired steps item', async () => {
    const engine = fakeEngine(() => agentOk({ rows: [{ id: 'SKU-1001' }, { id: 'SKU-1002' }], confirmed: true, llmCalls: 3, proposal: { ...PROPOSAL, baseVersion: null, version: 1 } }));
    const [data, repaired] = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams({ steps: '', signature: '', approvedBy: '' }) }), engine);
    expect(data).toEqual([]);
    expect(repaired).toHaveLength(1);
    expect(repaired[0].json).toMatchObject({ name: 'items', version: 1 });
    expect(repaired[0].pairedItem).toEqual([{ item: 0 }]);
  });
  it('an agent-lane success that submitted says so', async () => {
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams() }), fakeEngine(() => agentOk({ submitted: true })));
    expect(data[0].json.submitted).toBe(true);
    const [quiet] = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams() }), fakeEngine(() => agentOk()));
    expect('submitted' in quiet[0].json).toBe(false);
  });
  it('a failure is an error item with the code first, the step log, submitted and the binaries', async () => {
    const engine = fakeEngine(() => taskFail('incomplete', 'run cancelled', {
      failure: { index: 2, intent: 'Send the form', message: 'run cancelled' }, log: [{ index: 0, intent: 'Open the form', status: 'ok', ms: 5 }],
      submitted: true, screenshot: Buffer.from('png'), trace: Buffer.from('zip'), version: 3, hash: 'c3'.repeat(32),
    }));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    expect(data[0].json).toEqual({
      error: 'incomplete: run cancelled', message: 'run cancelled',
      details: {
        code: 'incomplete', message: 'run cancelled', name: 'items', version: 3, hash: 'c3'.repeat(32), lane: 'script', stepIntent: 'Send the form',
        traceRef: 'trace', durationMs: 900, llmTokens: 0, llmCalls: 0, log: [{ index: 0, intent: 'Open the form', status: 'ok', ms: 5 }], submitted: true,
        guidance: GUIDANCE.incomplete, account: USER,
      },
    });
    expect(data[0].error).toBeUndefined();
    expect(data[0].binary?.screenshot?.mimeType).toBe('image/png');
    expect(data[0].binary?.trace?.mimeType).toBe('application/zip');
  });
  it('a failure whose trace was too large to keep says so beside traceRef, and its error and message are unchanged', async () => {
    const note = 'The trace was larger than 32 MiB, so it was not kept.';
    const engine = fakeEngine(() => taskFail('drift_detected', 'step 2 (Open Service): element not found', { screenshot: Buffer.from('png'), traceNote: note }));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    expect(data[0].json).toMatchObject({ error: 'drift_detected: step 2 (Open Service): element not found', message: 'step 2 (Open Service): element not found' });
    expect(details(data[0])).toMatchObject({ code: 'drift_detected', traceRef: null, traceNote: note });
    expect(data[0].binary?.trace).toBeUndefined();
    expect(data[0].binary?.screenshot?.mimeType).toBe('image/png');
    // A failure with its trace has no note.
    const [kept] = await executeRunSteps(ctx({ continueOnFail: true }), fakeEngine(() => taskFail('drift_detected', 'step 2 (Open Service): element not found', { trace: Buffer.from('zip') })));
    expect(details(kept[0])).toMatchObject({ traceRef: 'trace' });
    expect(details(kept[0])).not.toHaveProperty('traceNote');
  });
  it('an agent-lane failure carries its duration and the chat model tokens it used (run log columns)', async () => {
    const engine = fakeEngine(() => taskFail('incomplete', 'the proof did not pass', { lane: 'agent', llmCalls: 4, tokens: 4321, durationMs: 15_000 }));
    const [data] = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams(), continueOnFail: true }), engine);
    expect(details(data[0])).toMatchObject({ code: 'incomplete', lane: 'agent', durationMs: 15_000, llmTokens: 4321, llmCalls: 4 });
  });
  it('without continue-on-fail the failure is thrown with the code first and the guidance as description', async () => {
    const err = await executeRunSteps(ctx(), fakeEngine(() => taskFail('site_down', 'HTTP 503 at the start page'))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NodeOperationError);
    expect((err as NodeOperationError).message).toBe('site_down: HTTP 503 at the start page');
    expect((err as NodeOperationError).description).toBe(
      'site_down: The site did not answer, returned a server error, or the first page did not finish loading in time. Try again later.',
    );
    // A message that says what to do itself: no description after it, and the item's guidance is empty (W6-13).
    const own = 'Type the PIN: A value from the RPA Secret Variables credential may not be typed on example.com: the credential\'s May Be Typed Into does not list it. List it there only if the value is meant for it.';
    const refused = await executeRunSteps(ctx(), fakeEngine(() => taskFail('policy_violation', own))).catch((e: unknown) => e);
    expect((refused as NodeOperationError).message).toBe(`policy_violation: ${own}`);
    expect((refused as NodeOperationError).description ?? null).toBeNull();
    const [items] = await executeRunSteps(ctx({ continueOnFail: true }), fakeEngine(() => taskFail('policy_violation', own)));
    expect(details(items[0])).toMatchObject({ code: 'policy_violation', guidance: '' });
  });
  it('an auth_blocked failure gets the description of its cause: the code workflow, no TOTP Secret, or neither', async () => {
    // [the engine's message, the message the node shows (without the engine's detected: mark), the description]
    const cases: [string, string, string][] = [
      ['Sign in: detected:mfa_code: the one-time code workflow failed: it is not published: open the workflow set in Options → One-Time Code Workflow and click Publish (Workflow is not active and cannot be executed.)',
        'Sign in: the one-time code workflow failed: it is not published: open the workflow set in Options → One-Time Code Workflow and click Publish (Workflow is not active and cannot be executed.)',
        `auth_blocked: ${CODE_WORKFLOW_GUIDANCE}`],
      ['Sign in: detected:mfa_code: the one-time code workflow did not return a code within 120 s', 'Sign in: the one-time code workflow did not return a code within 120 s', `auth_blocked: ${CODE_WORKFLOW_GUIDANCE}`],
      ['Sign in: detected:mfa_totp: the site asked for a one-time code and the Site Login has no TOTP Secret',
        'Sign in: the site asked for a one-time code and the Site Login has no TOTP Secret', `auth_blocked: ${NO_TOTP_SECRET_GUIDANCE}`],
      ['Sign in: detected:mfa_sms', 'Sign in: mfa_sms', 'auth_blocked: The site asked for a second factor that this run could not answer; the message says which. A push message or a hardware key needs a person to sign in.'],
      // A detect step that found the code page is not the missing seed: the steps have no code step.
      ['Check sign-in: detected:mfa_totp', 'Check sign-in: mfa_totp', 'auth_blocked: The site asked for a second factor that this run could not answer; the message says which. A push message or a hardware key needs a person to sign in.'],
    ];
    for (const [message, shown, description] of cases) {
      const err = await executeRunSteps(ctx(), fakeEngine(() => taskFail('auth_blocked', message))).catch((e: unknown) => e);
      expect((err as NodeOperationError).message, message).toBe(`auth_blocked: ${shown}`);
      expect((err as NodeOperationError).description, message).toBe(description);
    }
  });
  it('the error item shows the message without the engine\'s detected: mark, in every place it is read', async () => {
    const log = [
      { index: 0, intent: 'Open the start page', status: 'ok' as const, ms: 5 },
      { index: 1, intent: 'Sign in', status: 'failed' as const, ms: 9, note: 'detected:login_failed: the site sent the sign-in page back' },
      { index: 2, intent: 'Check the page', status: 'failed' as const, ms: 3, note: 'detected:account_locked' },
    ];
    const engine = fakeEngine(() => taskFail('login_failed', 'Sign in: detected:login_failed: the site sent the sign-in page back', { log }));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    const shown = 'Sign in: the site sent the sign-in page back';
    expect(data[0].json).toMatchObject({ error: `login_failed: ${shown}`, message: shown, details: { code: 'login_failed', message: shown, guidance: GUIDANCE.login_failed } });
    // The step log's notes too (the engine's own log keeps the mark, for its classification).
    expect((data[0].json.details as { log: unknown[] }).log).toEqual([log[0], { ...log[1], note: 'the site sent the sign-in page back' }, { ...log[2], note: 'account_locked' }]);
    expect(log[1].note).toBe('detected:login_failed: the site sent the sign-in page back');
    expect(JSON.stringify(data[0].json)).not.toContain('detected:');
  });
  it('every output item is paired with its input item', async () => {
    const engine = fakeEngine((_input, call) => (call === 0 ? scriptOk() : taskFail('not_found', 'the page or the data was not found')));
    const [data] = await executeRunSteps(ctx({ items: many(3), continueOnFail: true, params: (i) => (i === 2 ? params({ steps: '{' }) : params()) }), engine);
    expect(data.map((d) => d.pairedItem)).toEqual([[{ item: 0 }], [{ item: 1 }], [{ item: 2 }]]);
  });
});

describe('unexpected errors under continue-on-fail', () => {
  /** A harness whose prepareBinaryData throws on its first call (a full binary store, for example). */
  const failingBinary = (over: Partial<HarnessOptions> = {}) => {
    const h = ctx({ items: many(2), ...over });
    const prepare = h.helpers.prepareBinaryData.bind(h.helpers);
    let calls = 0;
    h.helpers.prepareBinaryData = async (...args: Parameters<typeof prepare>) => {
      if (calls++ === 0) throw new Error('binary store is full');
      return prepare(...args);
    };
    return h;
  };
  const withTrace = () => scriptOk({ trace: Buffer.from('zip') });
  it('a throw while building the Data item is a paired incomplete failure that keeps what the run did, never a throw or a copied input item', async () => {
    const [data] = await executeRunSteps(failingBinary({ continueOnFail: true }), fakeEngine(withTrace));
    expect(data).toHaveLength(2);
    expect(data[0].json).toMatchObject({
      error: 'incomplete: the run finished but its output could not be built: binary store is full', details: { code: 'incomplete', lane: 'script', submitted: false },
    });
    expect((data[0].json.details as IDataObject).configError).toBeUndefined();
    expect(data[0].pairedItem).toEqual([{ item: 0 }]);
    expect(data[1].json).toMatchObject({ lane: 'script' });
    expect(data[1].pairedItem).toEqual([{ item: 1 }]);
  });
  it('a throw while building a failure item or a Repaired steps item is a paired error item too', async () => {
    const failing = () => taskFail('incomplete', 'run cancelled', { screenshot: Buffer.from('png') });
    const [failed] = await executeRunSteps(failingBinary({ continueOnFail: true }), fakeEngine(failing));
    expect(failed.map((d) => d.json.error)).toEqual(['incomplete: run cancelled', 'incomplete: run cancelled']);
    expect((failed[0].json.details as IDataObject).traceRef).toBeNull(); // rebuilt without the binaries that failed to attach
    expect(failed.map((d) => d.pairedItem)).toEqual([[{ item: 0 }], [{ item: 1 }]]);
    const [data, repaired] = await executeRunSteps(
      failingBinary({ continueOnFail: true, model: STUB_MODEL, params: repairParams() }), fakeEngine(() => agentOk({ llmCalls: 1, proposal: PROPOSAL })),
    );
    expect(data[0].json.error).toBe('incomplete: the run finished but its output could not be built: binary store is full');
    expect(data[0].pairedItem).toEqual([{ item: 0 }]);
    expect(repaired).toHaveLength(1);
    expect(repaired[0].pairedItem).toEqual([{ item: 1 }]);
  });
  it('without continue-on-fail the same throw is a NodeOperationError', async () => {
    const err = await executeRunSteps(failingBinary(), fakeEngine(withTrace)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NodeOperationError);
    expect((err as NodeOperationError).message).toBe('incomplete: the run finished but its output could not be built: binary store is full');
  });
  it('a failure after a write keeps submitted: true when its output cannot be built', async () => {
    const wrote = () => scriptOk({ trace: Buffer.from('zip'), submitted: true, writes: [{ method: 'POST', host: 'example.com', path: '/f' }] });
    const [data] = await executeRunSteps(failingBinary({ continueOnFail: true }), fakeEngine(wrote));
    expect(data[0].json.details).toMatchObject({ code: 'incomplete', submitted: true, lane: 'script' });
    const failedAfterWrite = () => taskFail('incomplete', 'run cancelled', { screenshot: Buffer.from('png'), submitted: true });
    const [failed] = await executeRunSteps(failingBinary({ continueOnFail: true }), fakeEngine(failedAfterWrite));
    expect(failed[0].json.details).toMatchObject({ code: 'incomplete', submitted: true });
  });
});

describe('no message carries a token, a query string or a username', () => {
  it('across success, failure, policy and breaker items', async () => {
    const site = new URL('https://example.com/list?token=abc123');
    const at = `${site.origin}${site.pathname}`; // what the engine shows: origin + path, never the query
    const engine = fakeEngine((_input, call) => (call === 0 ? scriptOk({ page: { url: at, title: 'Items', status: 200 } }) : taskFail('site_down', `HTTP 503 at ${at}`)));
    const starts = [site.href, site.href, 'file:///etc/passwd?token=abc123', `https://${USER}:${PASS}@example.com/list?token=abc123`];
    const [unsignedOut] = await executeRunSteps(ctx({
      credentials: BROWSER_ONLY, items: many(starts.length), continueOnFail: true, params: (i) => unsigned({ startUrl: starts[i] }),
    }), engine);
    const login = fakeEngine(() => taskFail('login_failed', 'the site rejected the sign-in'));
    const [siteOut] = await executeRunSteps(ctx({ items: many(2), continueOnFail: true }), login);
    // The user name is on the items as `account` (which account a run was), and nowhere else: no message carries it.
    const accounts: unknown[] = [];
    const withoutAccount = (d: INodeExecutionData) => {
      const { account, ...json } = d.json;
      const details = json.details as IDataObject | undefined;
      accounts.push(account ?? details?.account);
      return details ? { ...json, details: { ...details, account: undefined } } : json;
    };
    const text = JSON.stringify([...unsignedOut, ...siteOut].map(withoutAccount));
    expect(accounts).toEqual([undefined, undefined, undefined, undefined, USER, USER]);
    for (const leak of [TOKEN, 'abc123', USER, PASS, '?token=']) expect(text).not.toContain(leak);
    expect(unsignedOut.map(errorOf)).toEqual([
      undefined,
      'site_down: HTTP 503 at https://example.com/list',
      'policy_violation: URL must start with http:// or https:// (got "file:").',
      expect.stringMatching(/^policy_violation: /),
    ]);
    expect(siteOut.map(errorOf)).toEqual(['login_failed: the site rejected the sign-in', 'locked_out: A previous login of this account on example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.']);
  });
});

describe('Run Steps: downloads refuse a CDP browser connection', () => {
  const MESSAGE =
    'Downloads need the Browser Server or Local Browser mode: a Chrome DevTools Protocol (CDP) connection cannot read downloaded files. Pick an RPA Browser credential in Browser Server mode for this node.';
  const CDP = { playwrightBrowserApi: { mode: 'cdp', wsUrl: 'wss://cdp.example.net/' } };
  const DOWNLOAD = { intent: 'Download the report', download: { trigger: { text: 'Export' }, mime: ['text/csv'], maxBytes: 1000 } };
  const withSteps = (steps: unknown[]) => unsigned({ steps: { ...STEPS, steps } });
  const expectedFile = { file: { fileType: ['csv'], namePattern: '^LINEITEMS_', minBytes: '', requiredColumns: '', minRows: 0 } };

  it('a CDP browser refuses steps with a download', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ continueOnFail: true, credentials: CDP, params: withSteps([...STEPS.steps, DOWNLOAD]) }), engine);
    expect(errorOf(data[0])).toBe(MESSAGE);
    expect(details(data[0])).toMatchObject({ configError: true });
    expect(engine.calls).toHaveLength(0);
  });
  it('a CDP browser refuses a download inside paginate', async () => {
    const engine = fakeEngine(() => scriptOk());
    const paginate = { intent: 'Page', paginate: { next: { text: 'Next' }, until: 'absent', max: 3, each: [DOWNLOAD] } };
    const [data] = await executeRunSteps(ctx({ continueOnFail: true, credentials: CDP, params: withSteps([paginate]) }), engine);
    expect(errorOf(data[0])).toBe(MESSAGE);
    expect(engine.calls).toHaveLength(0);
  });
  it('a CDP browser refuses a first run with an Expected File', async () => {
    const engine = fakeEngine(() => agentOk());
    const [data] = await executeRunSteps(
      ctx({ model: STUB_MODEL, continueOnFail: true, credentials: CDP, params: params({ aiRepair: true, goal: GOAL, steps: '', expectedFile }, { name: 'lineitems' }) }), engine);
    expect(errorOf(data[0])).toBe(MESSAGE);
    expect(engine.calls).toHaveLength(0);
  });
  it('without continue-on-fail the refusal throws a NodeOperationError', async () => {
    const engine = fakeEngine(() => scriptOk());
    await expect(executeRunSteps(ctx({ credentials: CDP, params: withSteps([DOWNLOAD]) }), engine)).rejects.toThrow(MESSAGE);
  });
  it('a CDP browser still runs steps without a download', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ credentials: CDP, params: unsigned() }), engine);
    expect(engine.calls).toHaveLength(1);
  });
  it('Browser Server mode runs a download as before', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx({ credentials: BROWSER_ONLY, params: withSteps([DOWNLOAD]) }), engine);
    expect(engine.calls).toHaveLength(1);
  });
});

describe('a forced password change (signIn.changePassword)', () => {
  const CHANGE_FAILED = 'Sign in: detected:password_change_failed';
  it('the Data item says passwordChanged when the sign-in set a new password, and nothing otherwise', async () => {
    const [changed] = await executeRunSteps(ctx(), fakeEngine(() => scriptOk({ passwordChanged: true })));
    expect(changed[0].json.passwordChanged).toBe(true);
    const [plain] = await executeRunSteps(ctx(), fakeEngine(() => scriptOk()));
    expect(plain[0].json).not.toHaveProperty('passwordChanged');
    const [agent] = await executeRunSteps(ctx({ model: STUB_MODEL, params: repairParams() }), fakeEngine(() => agentOk({ passwordChanged: true })));
    expect(agent[0].json.passwordChanged).toBe(true);
  });
  it('a run that fails after the change says passwordChanged in the error item and on the thrown error', async () => {
    const drift = 'Read the items: No element found';
    const engine = fakeEngine(() => taskFail('drift_detected', drift, { passwordChanged: true }));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    expect(details(data[0])).toMatchObject({ code: 'drift_detected', passwordChanged: true });
    const err = await executeRunSteps(ctx(), engine).catch((e: unknown) => e);
    expect((err as NodeOperationError).context).toMatchObject({ code: 'drift_detected', passwordChanged: true });
    const [other] = await executeRunSteps(ctx({ continueOnFail: true }), fakeEngine(() => taskFail('drift_detected', drift)));
    expect(details(other[0])).not.toHaveProperty('passwordChanged');
  });
  it('after a change, later items of the execution try no login with the old password and say passwordChanged, in both error modes', async () => {
    const CHANGED = 'locked_out: The password of this account was changed earlier in this execution, so no login was tried: store the new password where the Site Login reads it, then run again.';
    const engine = fakeEngine((_input, call) => (call === 0 ? scriptOk({ passwordChanged: true }) : taskFail('login_failed', 'the site rejected the sign-in')));
    const h = ctx({ items: many(3), continueOnFail: true });
    const [data] = await executeRunSteps(h, engine);
    expect(engine.calls).toHaveLength(1);
    expect(data[0].json.passwordChanged).toBe(true);
    expect(data.slice(1).map(errorOf)).toEqual([CHANGED, CHANGED]);
    for (const item of data.slice(1)) expect(details(item)).toMatchObject({ code: 'locked_out', passwordChanged: true });
    expect(h.staticData[BREAKER_KEY]).toBeUndefined();
    // A second node on the same Site Login in the same execution: no login either.
    const [other] = await executeRunSteps({ ...h, getNode: () => ({ ...h.getNode(), name: 'Another node' }) }, engine);
    expect(errorOf(other[0])).toBe(CHANGED);
    expect(engine.calls).toHaveLength(1);
    // Without continue-on-fail, item 1's error is thrown, and it carries passwordChanged.
    const strict = fakeEngine((_input, call) => (call === 0 ? scriptOk({ passwordChanged: true }) : taskFail('login_failed', 'the site rejected the sign-in')));
    const err = await executeRunSteps(ctx({ items: many(2) }), strict).catch((e: unknown) => e);
    expect((err as NodeOperationError).message).toBe(CHANGED);
    expect((err as NodeOperationError).context).toMatchObject({ code: 'locked_out', passwordChanged: true });
    expect(strict.calls).toHaveLength(1);
  });
  it('a run that changed the password does not open the login breaker when a later step fails as a login failure', async () => {
    for (const code of ['login_failed', 'account_locked'] as const) {
      const engine = fakeEngine(() => taskFail(code, 'Check sign-in worked: detected:login_failed', { passwordChanged: true }));
      const h = ctx({ continueOnFail: true });
      const [data] = await executeRunSteps(h, engine);
      expect(details(data[0]), code).toMatchObject({ code, passwordChanged: true });
      expect(h.staticData[BREAKER_KEY], code).toBeUndefined();
      // A fresh execution (same static data, new per-execution context) signs in.
      const later = fakeEngine(() => scriptOk());
      const [next] = await executeRunSteps(ctx({ staticData: h.staticData, continueOnFail: true }), later);
      expect(errorOf(next[0]), code).toBeUndefined();
      expect(later.calls, code).toHaveLength(1);
    }
  });
  it('password_change_failed does not open the login breaker: the next items still sign in', async () => {
    const engine = fakeEngine(() => taskFail('password_change_failed', CHANGE_FAILED));
    const h = ctx({ items: many(3), continueOnFail: true });
    const [data] = await executeRunSteps(h, engine);
    expect(engine.calls).toHaveLength(3);
    // Shown without the engine's detected: mark.
    expect(data.map(errorOf)).toEqual(Array(3).fill('password_change_failed: Sign in: password_change_failed'));
    expect(h.staticData[BREAKER_KEY]).toBeUndefined();
    const err = await executeRunSteps(ctx(), engine).catch((e: unknown) => e);
    expect((err as NodeOperationError).description).toBe(
      'password_change_failed: The site did not confirm the new password: its change-password page came back, or still showed when the wait for its answer ran out (then the new password may or may not be in force). The login breaker stays closed. Keep the pending password, and check the site\'s password rules and the run variable that holds it.',
    );
  });
});

describe('Run Steps: RPA Secret Variables', () => {
  const SECRET = 'Vault-pw-8c2e';
  const secretCred = (...values: { name: string; value: string }[]) => ({ rpaSecretVariablesApi: { variables: { values } } });
  const withSecrets = (options: Record<string, unknown>, ...values: { name: string; value: string }[]) =>
    ctx({ params: params({}, options), credentials: { ...ALL, ...secretCred(...values) }, credentialIds: { ...IDS, rpaSecretVariablesApi: 'secret-1' }, continueOnFail: true });
  it('merges the pairs into the run variables and names them as secret; Options → Variables stay plain', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(withSecrets({ variables: { values: [{ name: 'from', value: '2026-01-01' }] } }, { name: 'pw', value: SECRET }), engine);
    expect(engine.calls[0]).toMatchObject({ vars: { from: '2026-01-01', pw: SECRET }, secretVars: ['pw'] });
  });
  it('May Be Typed Into goes to the engine as secretTargets, hosts read as Also Allow These Sites reads them; empty is no limit', async () => {
    const withTargets = (mayBeTypedInto: string | undefined) =>
      ctx({
        params: params({}, {}), credentials: { ...ALL, rpaSecretVariablesApi: { variables: { values: [{ name: 'pw', value: SECRET }] }, ...(mayBeTypedInto === undefined ? {} : { mayBeTypedInto }) } },
        credentialIds: { ...IDS, rpaSecretVariablesApi: 'secret-1' }, continueOnFail: true,
      });
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(withTargets('ErpDemo.exe\nhttps://ERP.example.com/\nerp.example.com:443\nlogin.example.com:8443'), engine);
    expect(engine.calls[0]).toMatchObject({ secretVars: ['pw'], secretTargets: { apps: ['ErpDemo.exe'], hosts: ['erp.example.com', 'login.example.com:8443'] } });
    for (const empty of ['', ' \n ', undefined]) {
      await executeRunSteps(withTargets(empty), engine);
      expect(engine.calls.at(-1)?.secretTargets, String(empty)).toBeUndefined();
    }
    // A bad line or an expression stops the item before the engine runs, and shows no value.
    const calls = engine.calls.length;
    for (const [v, message] of [
      ['erp.example.com/login', 'Line 1 of May Be Typed Into in the RPA Secret Variables credential ("erp.example.com/login"): it is neither a program file name such as ErpDemo.exe nor a site host such as erp.example.com.'],
      [`${SECRET}.example.com`, "Line 1 of May Be Typed Into in the RPA Secret Variables credential: it holds one of this credential's values: list where they may be typed, not the values."],
      ['={{ $json.host }}', 'May Be Typed Into in the RPA Secret Variables credential must be typed in, not set with an expression.'],
    ]) {
      const [data] = await executeRunSteps(withTargets(v), engine);
      expect(errorOf(data[0])).toBe(message);
      expect(details(data[0])).toMatchObject({ configError: true });
      expect(JSON.stringify(data)).not.toContain(SECRET);
    }
    expect(engine.calls).toHaveLength(calls);
  });
  it('without the credential no variable is secret', async () => {
    const engine = fakeEngine(() => scriptOk());
    await executeRunSteps(ctx(), engine);
    expect(engine.calls[0].secretVars).toBeUndefined();
    expect(engine.calls[0].secretTargets).toBeUndefined();
  });
  it('a name in both places is a configuration error that names the variable, never its value, before the engine runs', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(withSecrets({ variables: { values: [{ name: 'pw', value: 'plain-one' }] } }, { name: 'pw', value: SECRET }), engine);
    expect(errorOf(data[0])).toBe('Variable "pw" is set both in Options → Variables and in the RPA Secret Variables credential: keep it in one of them.');
    expect(details(data[0])).toMatchObject({ configError: true });
    expect(engine.calls).toHaveLength(0);
    expect(JSON.stringify(data)).not.toContain(SECRET);
    expect(JSON.stringify(data)).not.toContain('plain-one');
  });
  it('a value shorter than 4 characters is a configuration error without the value', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(withSecrets({}, { name: 'pin', value: '9x1' }), engine);
    expect(errorOf(data[0])).toContain('The secret variable "pin" in the RPA Secret Variables credential is shorter than 4 characters');
    expect(JSON.stringify(data)).not.toContain('9x1');
    expect(engine.calls).toHaveLength(0);
  });
  it('a variable nobody supplied fails as before, and the message says where a secret goes', async () => {
    const engine = fakeEngine(() => taskFail('incomplete', 'Type the password: missing input "pw"'));
    const [data] = await executeRunSteps(ctx({ continueOnFail: true }), engine);
    expect(errorOf(data[0])).toBe(
      'incomplete: Type the password: missing input "pw" (a secret goes in an RPA Secret Variables credential, any other value in Options → Variables)',
    );
  });
});

// Key pairs are made here and their PEM text at run time: no file holds a key block (the secret scan reads every literal).
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey, pem: publicKey.export({ format: 'pem', type: 'spki' }) as string,
    fp: createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' })).digest('hex'),
  };
};
const PAIR_A = keyPair();
const PAIR_B = keyPair();
const VERIFY_TYPE = 'rpaStepVerifyApi';
const SIGNING_TYPE = 'playwrightScriptSigningApi';
type Cred = ICredentialDataDecryptedObject;
const verifyCredential = (over: Cred = {}): Cred => ({ keys: { values: [{ keyId: 'approvals-2026', publicKey: PAIR_A.pem, use: 'instance' }] }, ...over });
/** A pw3 envelope for `doc`, signed with A for this instance and the Site Login 'site-a', approved now for 30 days. */
const pw3Of = (doc: unknown, over: Partial<StatementFields> = {}, pair = PAIR_A) => {
  const at = Math.floor(Date.now() / 1000);
  const fields: StatementFields = { kid: 'approvals-2026', siteLogin: 'site-a', instance: 'instance-1', by: APPROVER, at, exp: at + 30 * 86_400, ai: { repair: true, pictures: false }, ...over };
  return signStatement(statementFor(doc, fields), pair.privateKey);
};
/** An engine whose browser run is the real trust gate: a refusal is the script_untrusted failure, anything else runs. */
const gateEngine = () => fakeEngine((input: TaskInput) => {
  const gate = checkTrust(input.script, input.trust, { policy: input.policy, firstRun: false });
  return gate.ok ? scriptOk({ name: 'items', version: 3 }) : taskFail('script_untrusted', gate.message);
});
/** Run Steps with the RPA Step Verification credential (and the browser and Site Login), counting every credential read by type. */
const pw3Run = async (signature: string, o: { credentials?: Record<string, Cred>; noVerify?: true; over?: Record<string, unknown>; options?: Record<string, unknown>; items?: number } = {}) => {
  const reads: string[] = [];
  const credentials = { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: SITE_LOGIN, ...(o.noVerify ? {} : { [VERIFY_TYPE]: verifyCredential() }), ...o.credentials };
  const h = harness({
    params: params({ signature, ...o.over }, o.options), credentials, credentialIds: { ...IDS, [VERIFY_TYPE]: 'verify-1' }, continueOnFail: true, ...(o.items ? { items: many(o.items) } : {}),
    itemCredentials: (type) => { reads.push(type); return undefined; },
  });
  const engine = gateEngine();
  const [data] = await executeRunSteps(h, engine);
  return { data, engine, reads, hints: h.hints };
};

describe('Run Steps: key-pair approvals (pw-steps/3) need only the RPA Step Verification credential', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('runs with the verify credential alone: its keys, any key it lists (no policy), the instance id; no signing key and no hint', async () => {
    const { data, engine, reads, hints } = await pw3Run(pw3Of(STEPS));
    expect(errorOf(data[0])).toBeUndefined();
    expect(engine.calls[0].trust).toEqual({
      required: true, signature: engine.calls[0].trust.signature, approvedBy: APPROVER, allowUnsignedWrites: false,
      verify: { keys: [PAIR_A.pem], trusted: 'any-candidate', instance: 'instance-1' }, expect: { siteLoginId: 'site-a' },
    });
    expect(reads).not.toContain(SIGNING_TYPE);
    expect(hints).toEqual([]);
  });
  it('never reads RPA Step Signing for a pw3 row, even when it is attached (one that could sign, or one whose data does not parse)', async () => {
    for (const signing of [STEP_SIGNING_DATA, { keyId: 'approvals-2026', privateKey: 'not read' }] as Cred[]) {
      const { data, engine, reads } = await pw3Run(pw3Of(STEPS), { credentials: { [SIGNING_TYPE]: signing } });
      expect(errorOf(data[0])).toBeUndefined();
      expect(reads).not.toContain(SIGNING_TYPE);
      expect('key' in engine.calls[0].trust).toBe(false);
    }
  });
  it('with RPA Step Signing attached, one hint per execution says this run did not use it and to take it off; the credential is still not read', async () => {
    const UNUSED = { message: SIGNING_NOT_USED, type: 'warning', location: 'outputPane' };
    for (const signing of [{ keyId: 'approvals-2026', privateKey: 'not read' }, STEP_SIGNING_DATA] as Cred[]) {
      const { data, reads, hints } = await pw3Run(pw3Of(STEPS), { credentials: { [SIGNING_TYPE]: signing }, items: 2 });
      expect(data.map(errorOf)).toEqual([undefined, undefined]);
      expect(reads).not.toContain(SIGNING_TYPE);
      expect(hints).toEqual([UNUSED]);
    }
    expect(SIGNING_NOT_USED).toBe(
      'This run did not use the RPA Step Signing credential attached to Run Steps: approvals are checked with RPA Step Verification. Take the credential off this node, so that the workflow that runs a bot does not hold a key that approves steps.',
    );
  });
  it('without the verify credential a pw3 row refuses, and the RPA Step Signing credential that approved it is no fallback', async () => {
    const approved = stepSignature(STEPS, { approvedBy: APPROVER, siteLoginId: 'site-a' });
    const { data, reads } = await pw3Run(approved, { noVerify: true, credentials: { [SIGNING_TYPE]: STEP_SIGNING_DATA } });
    expect(errorOf(data[0])).toBe(
      'script_untrusted: The steps carry a key-pair approval (pw-steps/3), and no RPA Step Verification credential is attached: attach the one that holds the public key of the RPA Step Signing credential that approved them.',
    );
    expect(reads).not.toContain(SIGNING_TYPE);
  });
  it('the policy\'s signing.trustedKeys is the trusted set: a key it does not list refuses with key_untrusted', async () => {
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, signing: { trustedKeys: [PAIR_B.fp] } }));
    const both = { [VERIFY_TYPE]: verifyCredential({ keys: { values: [{ keyId: 'approvals-2026', publicKey: PAIR_A.pem }, { keyId: 'second', publicKey: PAIR_B.pem }] } }) };
    const refused = await pw3Run(pw3Of(STEPS), { credentials: both });
    expect(refused.engine.calls[0].trust.verify?.trusted).toEqual([PAIR_B.fp]);
    expect(errorOf(refused.data[0])).toBe(
      "script_untrusted: The approval of these steps is not accepted (key_untrusted): the key that approved them is not trusted on this n8n instance: its fingerprint is not in signing.trustedKeys of the instance policy.",
    );
    const trusted = await pw3Run(pw3Of(STEPS, { kid: 'second' }, PAIR_B), { credentials: both });
    expect(errorOf(trusted.data[0])).toBeUndefined();
  });
  it('under signing.required with one trusted key, steps approved with another key refuse, even when RPA Step Verification holds that key', async () => {
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, signing: { required: true, trustedKeys: [PAIR_B.fp] } }));
    // The workflow's RPA Step Verification holds only key A, the key that approved the steps, as a This Instance key.
    const onlyA = { [VERIFY_TYPE]: verifyCredential({ keys: { values: [{ keyId: 'approvals-2026', publicKey: PAIR_A.pem }] } }) };
    const refused = await pw3Run(pw3Of(STEPS), { credentials: onlyA });
    expect(refused.engine.calls[0].trust.verify?.trusted).toEqual([PAIR_B.fp]);
    expect(errorOf(refused.data[0])).toBe(
      "script_untrusted: The approval of these steps is not accepted (key_untrusted): the key that approved them is not trusted on this n8n instance: its fingerprint is not in signing.trustedKeys of the instance policy.",
    );
    // The listed key approves.
    const both = { [VERIFY_TYPE]: verifyCredential({ keys: { values: [{ keyId: 'approvals-2026', publicKey: PAIR_A.pem }, { keyId: 'second', publicKey: PAIR_B.pem }] } }) };
    expect(errorOf((await pw3Run(pw3Of(STEPS, { kid: 'second' }, PAIR_B), { credentials: both })).data[0])).toBeUndefined();
    // Without a trusted key the policy is not valid: nothing runs, whatever key RPA Step Verification holds.
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, signing: { required: true } }));
    // (The node stops before any item on it: policy-node.test.ts. Called directly, the operation refuses the item.)
    const invalid = await pw3Run(pw3Of(STEPS), { credentials: onlyA }).catch((e: Error) => e);
    if (!(invalid instanceof Error)) expect(invalid.engine.calls).toHaveLength(0);
    expect(invalid instanceof Error ? invalid.message : errorOf(invalid.data[0])).toContain('policy_invalid: The instance policy in RPA_POLICY is not valid: signing.required is true and signing.trustedKeys lists no key');
  });
  it('refuses an approval for another instance or another Site Login (bind_mismatch), an expired one, and a revoked version', async () => {
    const reason = async (signature: string, credentials?: Record<string, Cred>) => errorOf((await pw3Run(signature, { credentials })).data[0])?.match(/\(([a-z_]+)\)/)?.[1];
    expect(await reason(pw3Of(STEPS, { instance: 'instance-2' }))).toBe('bind_mismatch');
    expect(await reason(pw3Of(STEPS, { siteLogin: 'site-b' }))).toBe('bind_mismatch');
    const past = Math.floor(Date.now() / 1000) - 10 * 86_400;
    expect(await reason(pw3Of(STEPS, { at: past, exp: past + 86_400 }))).toBe('statement_expired');
    expect(await reason(pw3Of(STEPS), { [VERIFY_TYPE]: verifyCredential({ revokedVersions: 'items: below 4' }) })).toBe('version_revoked');
  });
});

describe('Run Steps: desktop steps take the same approval keys', () => {
  it('a pw3 desktop row reaches the desktop task with the verify keys and the instance, and checkDesktopTrust refuses another instance', async () => {
    const DESKTOP = { surface: 'desktop', name: 'erp-orders', version: 2, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Search', fill: { field: { uia: { path: [{ controlType: 'Edit', automationId: 'q' }] } }, value: 'ACME' } }] };
    const runner = { url: 'wss://runner.example.com:8765', token: 'runner-token-1', fingerprint: 'ab'.repeat(32) };
    const seen: TaskInput['trust'][] = [];
    const run = async (signature: string) => {
      const base = fakeEngine(() => scriptOk());
      const engine = {
        ...base,
        runDesktopTask: async (input: { script: unknown; trust: TaskInput['trust'] }) => {
          seen.push(input.trust);
          const gate = base.checkDesktopTrust(input.script, input.trust);
          return taskFail(gate.ok ? 'incomplete' : 'script_untrusted', gate.ok ? 'approval accepted' : gate.message) as never;
        },
      };
      const h = harness({
        params: { operation: 'runSteps', runsOn: 'desktop', steps: DESKTOP, startUrl: '', requireSignedSteps: true, signature, approvedBy: APPROVER, aiRepair: false, goal: '', options: {} },
        credentials: { rpaDesktopRunnerApi: runner, [VERIFY_TYPE]: verifyCredential() }, continueOnFail: true,
      });
      const [data] = await executeRunSteps(h, engine);
      return errorOf(data[0]);
    };
    expect(await run(pw3Of(DESKTOP, { siteLogin: '' }))).toBe('incomplete: approval accepted');
    expect(seen[0]).toMatchObject({ verify: { keys: [PAIR_A.pem], trusted: 'any-candidate', instance: 'instance-1' } });
    expect('key' in seen[0]).toBe(false);
    expect(await run(pw3Of(DESKTOP, { siteLogin: '', instance: 'instance-2' }))).toMatch(/^script_untrusted: The approval of these steps is not accepted \(bind_mismatch\)/);
  });
});

// Keep Queue Item Locked: Run Steps renews the work queue item's lock (an extend of 120 seconds) as it starts, every 40
// seconds while it waits and runs, and once more when it ends, against a stand-in RPA Queue. Only setInterval is fake:
// the requests and their own time limits are real.
describe('Run Steps: Keep Queue Item Locked', () => {
  const ITEM = 'qi-7';
  const LOCK = 'tok-qi-7';
  const KEEP = { keepQueueItemLocked: true, queueItemId: ITEM, lockToken: LOCK };
  const LOCK_LOST_MESSAGE =
    'RPA Queue no longer holds queue item qi-7 for this workflow (lock_lost), so Run Steps stopped its run: its lock ran out or a person decided it. A write may have gone out before the run stopped. Do not run its work again from this execution: check the item in RPA Queue, where a person decides an item in review.';
  const NO_SESSION_YET = 'No browser session of the browser service at wss://browser.example.net/pw was free within the wait of 300 s (no_free_session).';
  const extended = ok({ id: ITEM, status: 'in_progress', final: false, attempt: 1, lockedUntil: at('2026-12-03T10:02:00Z'), lockSeconds: 120 });
  const lockLost = refusedWith(409, 'lock_lost');
  const servers: FakeQueueControl[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });
  const queue = async (handler: QueueHandler) => {
    const c = await fakeQueueControl(handler);
    servers.push(c);
    return c;
  };
  /** Real time passing, for the requests: until `done` holds, then a little more so their answers are read. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(done()).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
  };
  const aborted = (signal: AbortSignal | undefined) => new Promise<void>((resolve) => {
    if (!signal || signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const keepCtx = (c: FakeQueueControl | undefined, over: Partial<HarnessOptions> = {}) =>
    harness({ params: unsigned(KEEP), credentials: { ...BROWSER_ONLY, ...(c ? { rpaQueueApi: c.credential(newClientKey()) } : {}) }, ...over });
  const extendsOf = async (c: FakeQueueControl) => {
    const protocol = await loadControlProtocol();
    return c.seen.map((s) => ({ path: s.path, body: protocol.queue.parseExtend(s.text) }));
  };

  it('renews at once, every 40 s while it runs and once more at the end: lockSeconds 120 and the item\'s lock token', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const c = await queue(() => extended);
    let finish: (() => void) | undefined;
    const engine = fakeEngine(() => new Promise((resolve) => { finish = () => resolve(scriptOk()); }));
    const run = executeRunSteps(keepCtx(c), engine);
    // The first renewal goes while the run waits for its browser session: it does not wait for the run.
    await until(() => c.seen.length === 1 && engine.calls.length === 1);
    vi.advanceTimersByTime(39_999);
    await new Promise((r) => setTimeout(r, 30));
    expect(c.seen).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await until(() => c.seen.length === 2);
    vi.advanceTimersByTime(40_000);
    await until(() => c.seen.length === 3);
    finish!();
    const [data] = await run;
    expect(data[0].json).not.toHaveProperty('error');
    expect(await extendsOf(c)).toEqual(Array.from({ length: 4 }, () => ({ path: `/v1/items/${ITEM}/extend`, body: { lockToken: LOCK, lockSeconds: 120 } })));
    // Once the item is out, nothing renews it any more.
    vi.advanceTimersByTime(200_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(c.seen).toHaveLength(4);
    // The lock token goes only in the request's body: never in the output.
    expect(JSON.stringify(data)).not.toContain(LOCK);
  });

  it('a run that ends at once: the first renewal, then one last one, never two at a time', async () => {
    const c = await queue(() => extended);
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(keepCtx(c, { items: many(2) }), engine);
    expect(data.map((d) => d.json.error)).toEqual([undefined, undefined]);
    // Two items, each its own lease of the same queue item: two renewals each.
    expect(c.seen).toHaveLength(4);
    expect(engine.calls).toHaveLength(2);
  });

  it('a renewal answered lock_lost cancels the run at once; the item is lock_lost, never Data, never nothingWritten, though the engine returned ok', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const c = await queue((_, n) => (n === 1 ? extended : lockLost));
    let signal: AbortSignal | undefined;
    const engine = fakeEngine(async (input) => {
      signal = input.signal;
      await aborted(input.signal);
      return scriptOk({ submitted: false });
    });
    const run = executeRunSteps(keepCtx(c, { continueOnFail: true }), engine);
    await until(() => c.seen.length === 1 && engine.calls.length === 1);
    expect(signal?.aborted).toBe(false);
    vi.advanceTimersByTime(40_000);
    const [data] = await run;
    expect(signal?.aborted).toBe(true);
    expect(data).toHaveLength(1);
    expect(data[0].json.error).toBe(`lock_lost: ${LOCK_LOST_MESSAGE}`);
    expect(details(data[0])).toMatchObject({ code: 'lock_lost', message: LOCK_LOST_MESSAGE, itemId: ITEM, name: 'items' });
    expect(details(data[0])).not.toHaveProperty('nothingWritten');
    expect(details(data[0])).not.toHaveProperty('submitted');
    expect(String(details(data[0]).guidance)).toContain('keep RPA Queue reachable from the n8n workers');
    expect(data[0].pairedItem).toEqual([{ item: 0 }]);
    // No renewal after lock_lost, not even the last one.
    expect(c.seen).toHaveLength(2);
  });

  it('without Continue On Fail a lock_lost stops the execution with code lock_lost', async () => {
    const c = await queue(() => lockLost);
    const engine = fakeEngine(async (input) => {
      await aborted(input.signal);
      return scriptOk();
    });
    const thrown = await executeRunSteps(keepCtx(c), engine).then(() => undefined, (e: unknown) => e);
    expect(thrown).toBeInstanceOf(NodeOperationError);
    expect((thrown as NodeOperationError).message).toBe(`lock_lost: ${LOCK_LOST_MESSAGE}`);
    expect((thrown as NodeOperationError).context).toMatchObject({ code: 'lock_lost', itemId: ITEM });
    expect((thrown as NodeOperationError).context).not.toHaveProperty('nothingWritten');
  });

  it('a run cancelled while it waits for a free browser session is lock_lost, not busy: the pattern never defers it', async () => {
    // The first renewal is refused: the engine's wait for a session ends as it would, busy with nothing written.
    const c = await queue(() => lockLost);
    const engine = fakeEngine(async (input) => {
      await aborted(input.signal);
      return taskFail('busy', NO_SESSION_YET, { cause: 'no_free_session' });
    });
    const [data] = await executeRunSteps(keepCtx(c, { continueOnFail: true }), engine);
    expect(details(data[0]).code).toBe('lock_lost');
    expect(errorOf(data[0])).toBe(`lock_lost: ${LOCK_LOST_MESSAGE}`);
    expect(details(data[0])).not.toHaveProperty('nothingWritten');
    expect(details(data[0])).not.toHaveProperty('cause');
    expect(c.seen).toHaveLength(1);
  });

  it('a renewal that fails otherwise (rate limited, a server error) does not stop the run: the next turn tries again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    // At once: answered; at 40 s: rate limited (not sent again); at 80 s: a server error, then answered on its retry.
    const c = await queue((_, n) => (n === 2 ? refusedWith(429, 'rate_limited') : n === 3 ? refusedWith(500, 'internal_error') : extended));
    let finish: (() => void) | undefined;
    let signal: AbortSignal | undefined;
    const engine = fakeEngine((input) => new Promise((resolve) => {
      signal = input.signal;
      finish = () => resolve(scriptOk());
    }));
    const run = executeRunSteps(keepCtx(c), engine);
    await until(() => c.seen.length === 1 && engine.calls.length === 1);
    vi.advanceTimersByTime(40_000);
    await until(() => c.seen.length === 2);
    vi.advanceTimersByTime(40_000);
    await until(() => c.seen.length === 4);
    expect(signal?.aborted).toBe(false);
    finish!();
    const [data] = await run;
    expect(data[0].json).not.toHaveProperty('error');
    expect(c.seen).toHaveLength(5);
  }, 30_000);

  it('off: no request and the RPA Queue credential is never read, even when one is attached', async () => {
    const c = await queue(() => extended);
    const h = keepCtx(c, { params: unsigned({ ...KEEP, keepQueueItemLocked: false }) });
    const read: string[] = [];
    const getCredentials = h.getCredentials.bind(h);
    h.getCredentials = async (type: string, i?: number) => {
      read.push(type);
      return getCredentials(type, i);
    };
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(h, engine);
    expect(data[0].json).not.toHaveProperty('error');
    expect(read).not.toContain('rpaQueueApi');
    expect(c.seen).toEqual([]);
    // Not set at all: the same.
    const unset = Object.fromEntries(Object.entries(unsigned(KEEP)).filter(([k]) => k !== 'keepQueueItemLocked'));
    await executeRunSteps(keepCtx(c, { params: unset }), engine);
    expect(c.seen).toEqual([]);
  });

  it('on without an RPA Queue credential, or set by an expression: a configuration error for every item before any browser call', async () => {
    const engine = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(keepCtx(undefined, { continueOnFail: true, items: many(2) }), engine);
    expect(data.map(errorOf)).toEqual([
      'Keep Queue Item Locked needs an RPA Queue credential: attach the one the RPA Queue Trigger uses, or turn Keep Queue Item Locked off.',
      'Keep Queue Item Locked needs an RPA Queue credential: attach the one the RPA Queue Trigger uses, or turn Keep Queue Item Locked off.',
    ]);
    expect(data.map((d) => details(d))).toEqual(data.map(() => expect.objectContaining({ configError: true, nothingWritten: true })));
    expect(engine.calls).toHaveLength(0);
    await expect(executeRunSteps(keepCtx(undefined), engine)).rejects.toThrow('Keep Queue Item Locked needs an RPA Queue credential');
    const c = await queue(() => extended);
    const expression = keepCtx(c, { continueOnFail: true, rawParameters: { ...unsigned(KEEP), keepQueueItemLocked: '={{ true }}' } });
    const [refused] = await executeRunSteps(expression, engine);
    expect(errorOf(refused[0])).toBe('Keep Queue Item Locked must be set directly, not with an expression.');
    expect(engine.calls).toHaveLength(0);
    expect(c.seen).toEqual([]);
  });

  it('on with no lock token or no item id: a configuration error, nothing sent and nothing run', async () => {
    const c = await queue(() => extended);
    const engine = fakeEngine(() => scriptOk());
    const [noToken] = await executeRunSteps(keepCtx(c, { continueOnFail: true, params: unsigned({ ...KEEP, lockToken: '' }) }), engine);
    expect(errorOf(noToken[0])).toMatch(/^This item has no lock token/);
    expect(details(noToken[0])).toMatchObject({ configError: true, nothingWritten: true });
    const [noId] = await executeRunSteps(keepCtx(c, { continueOnFail: true, params: unsigned({ ...KEEP, queueItemId: '' }) }), engine);
    expect(errorOf(noId[0])).toMatch(/^Item ID is empty/);
    expect(c.seen).toEqual([]);
    expect(engine.calls).toHaveLength(0);
  });
});
