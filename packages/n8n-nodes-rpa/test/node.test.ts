import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { NOT_REPAIRED_STEPS } from '../nodes/Playwright/operations/signSteps.js';
import { STEPS_EMPTY_NEEDS_REPAIR } from '../nodes/Playwright/operations/runSteps.js';
import type { ICredentialTestFunctions, IExecuteFunctions } from 'n8n-workflow';
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import type { NodeContext } from '../nodes/Playwright/context.js';
import { redisTestResult, rpaControlTestResult, scriptSigningResult, siteLoginTestResult, stepVerifyResult } from '../nodes/Playwright/credential-tests.js';
import { loadControlProtocol, RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL } from '../nodes/Playwright/control.js';
import { loadEngine } from '../nodes/Playwright/engine.js';
import { STEP_VERIFY_CREDENTIAL } from '../nodes/Playwright/step-credentials.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { harness } from './harness.js';
import { STEP_SIGNING_DATA, STEP_VERIFY_DATA } from './step-keys.js';

// Compile-time check (tsconfig.test.json): n8n's execute context satisfies the narrow context the operations use.
const asContext = (f: IExecuteFunctions): NodeContext => f;
void asContext;

const node = new Playwright();
const d = node.description;
const testContext = {} as ICredentialTestFunctions;
const exec = (ctx: NodeContext) => node.execute.call(ctx as unknown as IExecuteFunctions);

describe('RPA node', () => {
  it('is the generic RPA node: one version, 2.1, RPA icon, self-hosted only, not an AI tool', () => {
    expect(d).toMatchObject({ displayName: 'RPA', name: 'playwright', version: 2.1, icon: { light: 'file:rpa.svg', dark: 'file:rpa.svg' } });
    expect(d.defaultVersion).toBeUndefined();
    expect(d.description).toMatch(/Self-hosted only\.$/);
    expect(d.usableAsTool).toBeUndefined();
  });
  it('names its credentials with literals equal to CREDENTIALS, each tested by a method the node implements', () => {
    expect(d.credentials?.map((c) => c.name)).toEqual([
      CREDENTIALS.browser, CREDENTIALS.siteLogin, CREDENTIALS.signing, CREDENTIALS.redis, CREDENTIALS.desktopRunner, RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL, CREDENTIALS.secretVariables,
      STEP_VERIFY_CREDENTIAL,
      // Import Steps' three slots it only passes on to the workflow file: after the entries Run Steps reads through.
      STEP_VERIFY_CREDENTIAL, CREDENTIALS.desktopRunner, RPA_CONTROL_CREDENTIAL,
    ]);
    expect(d.credentials?.map((c) => [c.name, c.testedBy])).toEqual([
      [CREDENTIALS.browser, 'browserTest'], [CREDENTIALS.siteLogin, 'siteLoginTest'], [CREDENTIALS.signing, 'scriptSigningTest'], [CREDENTIALS.redis, 'guardRedisTest'],
      [CREDENTIALS.desktopRunner, 'desktopRunnerTest'], [RPA_CONTROL_CREDENTIAL, 'rpaControlTest'], [RPA_QUEUE_CREDENTIAL, 'rpaQueueTest'], [CREDENTIALS.secretVariables, 'secretVariablesTest'],
      [STEP_VERIFY_CREDENTIAL, 'stepVerifyTest'], [STEP_VERIFY_CREDENTIAL, 'stepVerifyTest'], [CREDENTIALS.desktopRunner, 'desktopRunnerTest'],
      [RPA_CONTROL_CREDENTIAL, 'rpaControlTest'],
    ]);
    for (const c of d.credentials ?? []) expect(Object.keys(node.methods.credentialTest)).toContain(c.testedBy);
  });
  it('has no secret parameters', () => {
    const walk = (items: readonly unknown[]): void => {
      for (const item of items) {
        const o = item as { typeOptions?: { password?: boolean }; options?: unknown[]; values?: unknown[] };
        expect(o.typeOptions?.password).toBeUndefined();
        walk(o.options ?? []);
        walk(o.values ?? []);
      }
    };
    walk(d.properties);
  });
  it('the Redis test reports OK, or an unreachable message without the run wording', async () => {
    expect(await redisTestResult({}, async () => {})).toMatchObject({ status: 'OK' });
    expect(await redisTestResult({}, async () => { throw new Error('boom'); })).toEqual({ status: 'Error', message: 'boom' });
  });
  it('guardRedisTest on a closed port says the server could not be reached, not that no login was tried', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const r = await node.methods.credentialTest.guardRedisTest.call(testContext, { id: 'c3', name: 'Redis', type: 'playwrightRedisApi', data: { host: '127.0.0.1', port } });
    expect(r.status).toBe('Error');
    expect(r.message).toMatch(/^The Redis server could not be reached \(.+\)\.$/);
    expect(r.message).not.toContain('no login');
  });
  it('the Site Login, Step Signing and Step Verification tests return what the credential-test helpers return', async () => {
    const siteLogin = { loginUrl: 'https://example.com/login', username: 'u', password: 'p' };
    expect(await node.methods.credentialTest.siteLoginTest.call(testContext, { id: 'c1', name: 'Site', type: 'playwrightSiteLoginApi', data: siteLogin }))
      .toEqual(siteLoginTestResult(siteLogin));
    const signing = STEP_SIGNING_DATA;
    expect(await node.methods.credentialTest.scriptSigningTest.call(testContext, { id: 'c2', name: 'Key', type: 'playwrightScriptSigningApi', data: signing }))
      .toEqual(scriptSigningResult(signing, await loadEngine()));
    const verify = STEP_VERIFY_DATA;
    expect(await node.methods.credentialTest.stepVerifyTest.call(testContext, { id: 'c4', name: 'Verify', type: STEP_VERIFY_CREDENTIAL, data: verify }))
      .toEqual(stepVerifyResult(verify, await loadEngine()));
  });
  it("the RPA Control test returns what the credential-test helper returns, with RPA Control's protocol module: a refusal and a pass", async () => {
    const refused = { url: 'http://rpa.example.com', clientKey: 'rpa_ck_x' };
    const r = await node.methods.credentialTest.rpaControlTest.call(testContext, { id: 'c4', name: 'RPA Control', type: RPA_CONTROL_CREDENTIAL, data: refused });
    expect(r).toEqual(await rpaControlTestResult(refused, await loadControlProtocol()));
    expect(r.status).toBe('Error');
    // A stand-in that answers as RPA Control does: the worker leg 400 invalid_message. Any other request fails the test.
    const stray: string[] = [];
    const control = createHttpServer((req, res) => (stray.push(req.url ?? ''), res.writeHead(401).end('{"error":"unauthorized","message":"x"}')));
    control.on('upgrade', (_req, socket: Socket) => {
      const body = JSON.stringify({ error: 'invalid_message', message: 'machine or pool is missing' });
      socket.end(`HTTP/1.1 400 X\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    });
    await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = control.address() as AddressInfo;
      const data = { url: `http://127.0.0.1:${port}`, clientKey: `rpa_ck_${randomBytes(32).toString('base64url')}@127.0.0.1:${port}` };
      const passed = await node.methods.credentialTest.rpaControlTest.call(testContext, { id: 'c4', name: 'RPA Control', type: RPA_CONTROL_CREDENTIAL, data });
      expect(passed).toEqual({ status: 'OK', message: `Connected to RPA Control at http://127.0.0.1:${port}: it accepted the client key.` });
      expect(passed).toEqual(await rpaControlTestResult(data, await loadControlProtocol()));
      expect(stray).toEqual([]);
    } finally {
      control.closeAllConnections();
      await new Promise<void>((resolve) => control.close(() => resolve()));
    }
  });
  it('the RPA Control slot shows on Run Steps Through RPA Control unless Runs On is A browser, and on List Machines; the RPA Desktop Runner slot when Direct; RPA Queue on the work queue operations and on Run Steps with Keep Queue Item Locked', () => {
    expect(d.credentials?.find((c) => c.name === RPA_CONTROL_CREDENTIAL)).toEqual({
      name: 'rpaControlApi', displayName: 'RPA Control', required: false, testedBy: 'rpaControlTest',
      displayOptions: { show: { operation: ['runSteps', 'listMachines'] }, hide: { runsOn: ['browser'], desktopConnection: ['direct'] } },
    });
    expect(d.credentials?.find((c) => c.name === 'rpaQueueApi')).toEqual({
      name: 'rpaQueueApi', displayName: 'RPA Queue', required: false, testedBy: 'rpaQueueTest',
      displayOptions: {
        show: { operation: ['addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'getQueueItem', 'extendQueueItem', 'deferQueueItem', 'listReviewItems', 'runSteps'] },
        hide: { keepQueueItemLocked: [false] },
      },
    });
    expect(d.credentials?.find((c) => c.name === CREDENTIALS.desktopRunner)?.displayOptions).toEqual({ show: { operation: ['runSteps'] }, hide: { runsOn: ['browser'], desktopConnection: ['control'] } });
  });
  it('execute dispatches Run Steps: empty steps with AI Repair off is a configuration error, before any browser', async () => {
    const params = { operation: 'runSteps', steps: '', startUrl: 'https://example.com/', requireSignedSteps: false, aiRepair: false, options: {} };
    const out = await exec(harness({ params, rawParameters: params, credentials: { playwrightBrowserApi: { mode: 'local', headless: true } }, continueOnFail: true }));
    expect(out).toHaveLength(1);
    expect(out[0]).toHaveLength(1);
    expect(JSON.stringify(out[0][0].json)).toContain(STEPS_EMPTY_NEEDS_REPAIR);
    expect(out[0][0].json.details).toMatchObject({ configError: true });
  });
  it('execute dispatches Sign Steps: an item that is not a Repaired steps item is refused', async () => {
    const params = { operation: 'signSteps', approved: true, approverId: 'ops@example.com', approverAllowlist: 'ops@example.com' };
    const ctx = harness({
      params, rawParameters: params, items: [{ json: { name: 'feed', version: 2 } }],
      credentials: { playwrightScriptSigningApi: STEP_SIGNING_DATA }, continueOnFail: true,
    });
    const out = await exec(ctx);
    expect(out).toHaveLength(1);
    expect(out[0][0].json.error).toBe(
      `Sign Steps refused: ${NOT_REPAIRED_STEPS}`,
    );
  });
  it('execute dispatches Import Steps: an empty Name is a configuration error, before anything is read', async () => {
    const params = { operation: 'importSteps', source: 'chrome', inputFrom: 'text', sourceText: '{}', stepsName: '', options: {} };
    const out = await exec(harness({ params, rawParameters: params, credentials: { playwrightBrowserApi: { mode: 'local', headless: true } }, continueOnFail: true }));
    expect(out).toHaveLength(2);
    expect(out[0][0].json.error).toBe('Name is required: it names the imported steps.');
    expect(out[0][0].json.details).toMatchObject({ configError: true });
    expect(out[1]).toEqual([]);
  });
  it('execute refuses an unknown operation', async () => {
    const params = { operation: 'approve' };
    await expect(exec(harness({ params, rawParameters: params }))).rejects.toThrow('Unknown operation "approve"');
  });
  it('the build empties dist before compiling, so files of deleted sources never ship', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: { build: string } };
    const steps = pkg.scripts.build.split('&&').map((x) => x.trim());
    const clean = steps.indexOf('node scripts/clean.mjs');
    expect(clean).toBeGreaterThanOrEqual(0);
    expect(clean).toBeLessThan(steps.indexOf('tsc -p tsconfig.json'));
    expect(readFileSync(new URL('../scripts/clean.mjs', import.meta.url), 'utf8')).toMatch(/rmSync\(.*dist.*recursive: true, force: true/s);
  });
});

// n8n's NodeCredentials.vue (getCredentialsFieldLabel) uses the description's displayName when set; otherwise a node
// with several credential types shows the bare "Credential" label for some of them, so users cannot tell the slots apart.
describe('RPA node credential labels', () => {
  it('names every credential slot with its credential type name (the "RPA" prefix)', () => {
    expect(new Playwright().description.credentials?.map((c) => c.displayName)).toEqual([
      'RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Redis', 'RPA Desktop Runner', 'RPA Control', 'RPA Queue', 'RPA Secret Variables', 'RPA Step Verification',
      'RPA Step Verification (only passed on to the workflow file)', 'RPA Desktop Runner (only passed on to the workflow file)', 'RPA Control (only passed on to the workflow file)',
    ]);
  });
});
