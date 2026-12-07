import { createHash, X509Certificate } from 'node:crypto';
import type { Server } from 'node:https';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVER } from './fixtures.js';
import type { ICredentialTestFunctions, IDataObject, NodeOperationError } from 'n8n-workflow';
import * as engine from 'n8n-rpa-engine';
import { controlOutcomeUnknown } from '../../engine/src/desktop/control-client.js';
import { NOT_STARTED_CANCELLED, notStartedAfterFailure, notStartedConnectionEnded, notStartedNoTime } from '../../engine/src/desktop/task.js';
import { FakeControl, type FakeControlOptions } from '../../engine/test/fake-control.js';
import { DEMO_PASSWORD, DEMO_USER, FakeRunner } from '../../engine/test/fake-runner.js';
import { selfSignedCert } from '../../engine/test/fake-runner-cert.js';
import { RpaDesktopRunnerApi } from '../credentials/RpaDesktopRunnerApi.credentials.js';
import { loadControlProtocol, rpaControlKeyElsewhere } from '../nodes/Playwright/control.js';
import { desktopRunnerTestResult, rpaControlTestResult } from '../nodes/Playwright/credential-tests.js';
import { readInstancePolicy } from '../nodes/Playwright/policy.js';
import { MACHINE_REVOKED_GUIDANCE, NO_FREE_MACHINE_GUIDANCE, OUTCOME_UNKNOWN_GUIDANCE } from '../nodes/Playwright/errors.js';
import { SUBMITTED_DEFAULT } from '../nodes/Playwright/description/queues.js';
import { DESKTOP_STEPS_NEED_CONTROL_CREDENTIAL } from '../nodes/Playwright/operations/runDesktopSteps.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { CONTROL_TARGET_EMPTY, WAIT_FOR_MACHINE_INVALID } from '../nodes/Playwright/operations/runStepsParams.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { harness, type HarnessOptions } from './harness.js';
import { at, fakeQueueControl, newClientKey, ok, refusedWith, type FakeQueueControl, type QueueHandler } from './queue-control-fake.js';
import { STEP_SIGNING_DATA, STEP_VERIFY_DATA, stepSignature } from './step-keys.js';

// Golden strings are written out here on purpose (tests assert them verbatim, not through the constants).
/** When every approval here was made: one time for the file, so the same steps always get the same signature. */
const SIGNED_AT = new Date();
/** RPA Step Verification with the test public key: what a run of signed steps checks their approval with. */
const VERIFY = STEP_VERIFY_DATA;
const uia = (automationId: string, controlType = 'Edit') => ({ uia: { path: [{ controlType, automationId }] } });
const DESKTOP_STEPS = {
  surface: 'desktop', name: 'erp-orders', version: 2, app: { exe: 'ErpDemo.exe' },
  steps: [
    { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
    { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
    { intent: 'Sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('txtSearch') } },
    { intent: 'Search', fill: { field: uia('txtSearch'), value: 'ACME' } },
    { intent: 'Run the search', click: uia('btnSearch', 'Button') },
    { intent: 'Read the count', read: { target: uia('lblCount', 'Text'), as: 'count' } },
    { intent: 'Open Export', click: uia('btnExport', 'Button') },
    { intent: 'Type the file name', fill: { field: { uia: { window: { title: 'Save As' }, path: [{ controlType: 'Edit', automationId: '1001' }] } }, value: '{{$exportDir}}\\orders.csv' } },
    { intent: 'Save', click: { uia: { window: { title: 'Save As' }, path: [{ controlType: 'Button', automationId: '1' }] } } },
    { intent: 'Return the CSV', expectFile: { pattern: '^orders\\.csv$' } },
  ],
};
const BROWSER_STEPS = { name: 'items', version: 1, startUrl: 'https://example.com/list', steps: [{ intent: 'Open', goto: 'https://example.com/list' }] };
const VARIABLES = { values: [{ name: 'user', value: DEMO_USER }, { name: 'password', value: DEMO_PASSWORD }] };

let runner: FakeRunner | undefined;
let fakes: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await runner?.close();
  runner = undefined;
  for (const f of fakes.splice(0).reverse()) await f.close();
});
const track = <T extends { close(): Promise<void> }>(f: T): T => { fakes.push(f); return f; };

function params(steps: unknown, over: Record<string, unknown> = {}): Record<string, unknown> {
  // A key-pair approval for the harness's instance; desktop approvals bind no Site Login. Runs On shows every slot, so
  // the steps alone decide where they run (its default, A browser, hides the runner slot).
  const signature = stepSignature(steps, { approvedBy: APPROVER, at: SIGNED_AT });
  return {
    operation: 'runSteps', runsOn: 'browserAndDesktop', steps, startUrl: '', requireSignedSteps: true, signature, approvedBy: APPROVER, aiRepair: false, goal: '',
    options: { saveTrace: 'never', variables: VARIABLES, timeout: 2000 }, ...over,
  };
}
const ctx = (credentials: HarnessOptions['credentials'], p: Record<string, unknown>) => harness({ params: p, credentials, continueOnFail: true });
const details = (json: IDataObject) => json.details as IDataObject;

describe('RPA Desktop Runner credential', () => {
  it('asks for the Connection Line (masked), or the runner URL, the token (masked) and the certificate fingerprint, none required by itself', () => {
    const c = new RpaDesktopRunnerApi();
    expect({ name: c.name, displayName: c.displayName }).toEqual({ name: 'rpaDesktopRunnerApi', displayName: 'RPA Desktop Runner' });
    const fields = c.properties.filter((p) => p.type !== 'notice');
    expect(fields.map((p) => [p.name, p.displayName, p.required === true, p.typeOptions?.password === true])).toEqual([
      ['connectionLine', 'Connection Line', false, true], ['url', 'Runner URL', false, false], ['token', 'Token', false, true], ['fingerprint', 'Certificate Fingerprint', false, false],
    ]);
    expect(fields[1].placeholder).toBe('wss://runner.example.com:8765');
  });

  it('the credential test works with the Connection Line alone, and says what is wrong with a line without repeating it', async () => {
    runner = await FakeRunner.start();
    const { host } = new URL(runner.endpoint.url);
    const hex = runner.endpoint.fingerprint.replace(/:/g, '');
    const line = `rpa-runner://${host}/rpa/v1#token=${runner.endpoint.token}&fingerprint=${hex}`;
    expect(await desktopRunnerTestResult({ connectionLine: line }, engine)).toEqual({ status: 'OK', message: 'Connected to the desktop runner (its Windows session is ready for a run)' });
    const wrongKind = await desktopRunnerTestResult({ connectionLine: line.replace('rpa-runner://', 'rpa-browser://').replace('/rpa/v1#', '/#') }, engine);
    expect(wrongKind.status).toBe('Error');
    expect(wrongKind.message).toContain("is the browser's line (rpa-browser://)");
    expect(wrongKind.message).not.toContain(runner.endpoint.token);
    expect(runner.tcpConnections).toBe(1);
  });

  it('the credential test connects (pinned), calls hello and reports the session', async () => {
    runner = await FakeRunner.start();
    expect(await desktopRunnerTestResult(runner.endpoint, engine)).toEqual({ status: 'OK', message: 'Connected to the desktop runner (its Windows session is ready for a run)' });
    runner.session = { interactive: true, locked: true };
    expect(await desktopRunnerTestResult(runner.endpoint, engine)).toEqual({ status: 'OK', message: 'Connected to the desktop runner (its Windows session is locked: a run fails until it is unlocked)' });
    const node = new Playwright();
    const viaNode = await node.methods.credentialTest.desktopRunnerTest.call({} as ICredentialTestFunctions, {
      id: 'd1', name: 'Runner', type: 'rpaDesktopRunnerApi', data: { ...runner.endpoint },
    });
    expect(viaNode.status).toBe('OK');
  });

  it('the credential test reports a wrong fingerprint, a refused token and a missing field', async () => {
    runner = await FakeRunner.start();
    const wrong = await desktopRunnerTestResult({ ...runner.endpoint, fingerprint: selfSignedCert().fingerprint }, engine);
    expect(wrong.status).toBe('Error');
    expect(wrong.message).toContain('which is not the fingerprint in the RPA Desktop Runner credential. Nothing was sent.');
    expect(runner.requests).toEqual([]);
    expect(await desktopRunnerTestResult({ ...runner.endpoint, token: 'nope' }, engine)).toEqual({
      status: 'Error', message: `The desktop runner at ${runner.url}/rpa/v1 refused the token. Check the Token in the RPA Desktop Runner credential.`,
    });
    expect(await desktopRunnerTestResult({ ...runner.endpoint, fingerprint: '' }, engine)).toEqual({
      status: 'Error', message: 'The RPA Desktop Runner credential needs the Certificate Fingerprint the runner prints at start.',
    });
    expect((await desktopRunnerTestResult({ ...runner.endpoint, url: 'ws://127.0.0.1:8765' }, engine)).message).toBe(
      'The desktop runner URL must start with wss://: plain ws:// is refused.',
    );
  });

  it('the credential test refuses a runner no run would use, in the run\'s words: older than the oldest, no version, another protocol', async () => {
    const answer = async (opts: { version?: string | null; protocol?: number }) => {
      runner = await FakeRunner.start(opts);
      const r = await desktopRunnerTestResult(runner.endpoint, engine);
      expect(runner.methods()).toEqual(['hello']);
      await runner.close();
      runner = undefined;
      return r;
    };
    expect(await answer({ version: '0.3.0' })).toEqual({
      status: 'Error',
      message: "the desktop runner on that machine reports version 0.3.0; this node needs the Windows package 0.4.0 or later: upgrade the Windows package on that machine to this node's version",
    });
    expect(await answer({ version: null })).toEqual({
      status: 'Error',
      message: "the desktop runner on that machine reports no version; this node needs the Windows package 0.4.0 or later: upgrade the Windows package on that machine to this node's version",
    });
    expect(await answer({ protocol: 2 })).toEqual({
      status: 'Error',
      message: "the desktop runner speaks protocol 2, newer than this node's 1: upgrade the RPA node (n8n-nodes-rpa) in n8n to the version of the Windows package on that machine",
    });
    expect((await answer({ version: '0.4.0' })).status).toBe('OK');
  });
});

describe('Run Steps routes by the steps\' surface', () => {
  it('signed desktop steps run on the desktop runner: Data carries the read values and the expected file', async () => {
    runner = await FakeRunner.start();
    const eng = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(
      ctx({ rpaDesktopRunnerApi: { ...runner.endpoint }, rpaStepVerifyApi: VERIFY }, params(DESKTOP_STEPS)), eng,
    );
    expect(eng.calls).toHaveLength(0); // the browser lane never ran
    expect(data).toHaveLength(1);
    const json = data[0].json;
    expect(json.error).toBeUndefined();
    expect(json).toMatchObject({ url: 'desktop://ErpDemo.exe/ERP Demo - Orders', title: 'ERP Demo - Orders', status: null, name: 'erp-orders', version: 2, lane: 'script', values: { count: '2 results' } });
    expect(json.files).toEqual([{ fileName: 'orders.csv', mimeType: 'text/csv', bytes: 82, binaryProperty: 'file_9' }]);
    expect(data[0].binary?.file_9).toMatchObject({ fileName: 'orders.csv', mimeType: 'text/csv' });
    expect(JSON.stringify(json)).not.toContain(DEMO_PASSWORD);
  });

  it('a readTable step\'s rows go to Data as tables.<as>, beside the read values; the log has only its counts', async () => {
    runner = await FakeRunner.start();
    const steps = {
      ...DESKTOP_STEPS,
      steps: [...DESKTOP_STEPS.steps.slice(0, 6), { intent: 'Read every order', readTable: { target: uia('gridResults', 'DataGrid'), as: 'orders' } }],
    };
    const [data] = await executeRunSteps(
      ctx({ rpaDesktopRunnerApi: { ...runner.endpoint }, rpaStepVerifyApi: VERIFY }, params(steps)), fakeEngine(() => scriptOk()),
    );
    const json = data[0].json;
    expect(json.error).toBeUndefined();
    expect(json.values).toEqual({ count: '2 results' });
    expect(json.tables).toEqual({
      orders: {
        columns: ['Order', 'Customer', 'Status', 'Amount'], rowCount: 2,
        rows: [
          { Order: 'ORD-1001', Customer: 'ACME', Status: 'Open', Amount: '120.00' },
          { Order: 'ORD-1002', Customer: 'ACME', Status: 'Closed', Amount: '75.50' },
        ],
      },
    });
    expect(JSON.stringify(json.log)).not.toContain('ORD-1001');
    expect(JSON.stringify(json)).not.toContain(DEMO_PASSWORD);
  });

  it('desktop steps without the RPA Desktop Runner credential are refused, naming it, before anything connects', async () => {
    runner = await FakeRunner.start();
    const eng = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ playwrightBrowserApi: { mode: 'local' }, rpaStepVerifyApi: VERIFY }, params(DESKTOP_STEPS)), eng);
    expect(data[0].json.error).toBe('These are desktop steps (surface "desktop"): they run on a desktop runner. Attach an RPA Desktop Runner credential.');
    expect(details(data[0].json)).toMatchObject({ configError: true });
    expect(eng.calls).toHaveLength(0);
    expect(runner.tcpConnections).toBe(0);
  });

  it('browser steps with only the RPA Desktop Runner credential are refused, naming RPA Browser', async () => {
    runner = await FakeRunner.start();
    const eng = fakeEngine(() => scriptOk());
    const [data] = await executeRunSteps(ctx({ rpaDesktopRunnerApi: { ...runner.endpoint }, rpaStepVerifyApi: VERIFY }, params(BROWSER_STEPS)), eng);
    expect(data[0].json.error).toBe('These are browser steps: they run in a browser. Attach an RPA Browser credential.');
    expect(eng.calls).toHaveLength(0);
    expect(runner.tcpConnections).toBe(0);
  });

  it('Runs On only chooses the slots: the steps still decide where they run, and a slot it hides is named in the message', async () => {
    runner = await FakeRunner.start();
    const eng = fakeEngine(() => scriptOk());
    const both = { rpaDesktopRunnerApi: { ...runner.endpoint }, playwrightBrowserApi: { mode: 'local' }, rpaStepVerifyApi: VERIFY };
    // Desktop steps on a node set to A browser: n8n hides (and drops) the runner slot, so the node does not use it.
    const [onBrowser] = await executeRunSteps(ctx(both, params(DESKTOP_STEPS, { runsOn: 'browser' })), eng);
    expect(onBrowser[0].json.error).toBe(
      'These are desktop steps (surface "desktop"): they run on a desktop runner. Attach an RPA Desktop Runner credential. Its slot shows when Runs On is A Windows desktop app or Browser and desktop apps.',
    );
    // Browser steps on a node set to A Windows desktop app.
    const [onDesktop] = await executeRunSteps(ctx(both, params(BROWSER_STEPS, { runsOn: 'desktop' })), eng);
    expect(onDesktop[0].json.error).toBe(
      'These are browser steps: they run in a browser. Attach an RPA Browser credential. Its slot shows when Runs On is A browser or Browser and desktop apps.',
    );
    expect(eng.calls).toHaveLength(0);
    expect(runner.tcpConnections).toBe(0);
    // When the slot shows, the message stands as it was.
    const [missing] = await executeRunSteps(ctx({ rpaStepVerifyApi: VERIFY }, params(DESKTOP_STEPS, { runsOn: 'desktop' })), eng);
    expect(missing[0].json.error).toBe('These are desktop steps (surface "desktop"): they run on a desktop runner. Attach an RPA Desktop Runner credential.');
    // Desktop steps on a node set to A Windows desktop app run on the runner, never in a browser.
    const [ran] = await executeRunSteps(ctx(both, params(DESKTOP_STEPS, { runsOn: 'desktop' })), eng);
    expect(ran[0].json.error).toBeUndefined();
    expect(ran[0].json).toMatchObject({ name: 'erp-orders', values: { count: '2 results' } });
    expect(eng.calls).toHaveLength(0);
  });

  it('desktop steps refuse a Site Login, and Deliver Unconfirmed Rows with AI Repair', async () => {
    runner = await FakeRunner.start();
    const eng = fakeEngine(() => scriptOk());
    const desktopCreds = { rpaDesktopRunnerApi: { ...runner.endpoint }, rpaStepVerifyApi: VERIFY };
    const [withLogin] = await executeRunSteps(
      ctx({ ...desktopCreds, playwrightSiteLoginApi: { loginUrl: 'https://example.com/login', username: 'u', password: 'p' } }, params(DESKTOP_STEPS)), eng,
    );
    expect(withLogin[0].json.error).toBe('Desktop steps do not use an RPA Site Login yet: remove it from this node.');
    const unconfirmed = params(DESKTOP_STEPS, { aiRepair: true, goal: 'Export the orders' });
    (unconfirmed.options as IDataObject).deliverUnconfirmed = true;
    const [withRepair] = await executeRunSteps(ctx(desktopCreds, unconfirmed), eng);
    expect(withRepair[0].json.error).toBe('Deliver Unconfirmed Rows applies to browser steps only: turn it off for desktop steps.');
    expect(runner.tcpConnections).toBe(0);
  });

  it('unsigned or tampered desktop steps are script_untrusted; a runner failure is a run error item', async () => {
    runner = await FakeRunner.start();
    const eng = fakeEngine(() => scriptOk());
    const creds = { rpaDesktopRunnerApi: { ...runner.endpoint }, rpaStepVerifyApi: VERIFY };
    const tampered = { ...params(DESKTOP_STEPS), steps: { ...DESKTOP_STEPS, app: { exe: 'Other.exe' } } };
    const [bad] = await executeRunSteps(ctx(creds, tampered), eng);
    expect(details(bad[0].json)).toMatchObject({ code: 'script_untrusted', lane: 'script' });
    expect(runner.tcpConnections).toBe(0);
    const missing = { ...DESKTOP_STEPS, steps: [{ intent: 'Click Help', click: uia('btnHelp', 'Button'), timeoutMs: 300 }] };
    const [drift] = await executeRunSteps(ctx(creds, params(missing)), eng);
    expect(drift[0].json.error).toBe('drift_detected: Step 1 (Click Help): no element matched Button #btnHelp in window "ERP Demo - Sign in"');
    expect(details(drift[0].json)).toMatchObject({ code: 'drift_detected', lane: 'script', stepIntent: 'Click Help', submitted: false });
  });
});

describe('desktop steps with the RPA Secret Variables credential', () => {
  const secretCreds = (runnerEndpoint: object) => ({
    rpaDesktopRunnerApi: { ...runnerEndpoint }, rpaStepVerifyApi: VERIFY,
    rpaSecretVariablesApi: { variables: { values: [{ name: 'password', value: DEMO_PASSWORD }] } },
  });
  const onlyUser = { saveTrace: 'never', variables: { values: [{ name: 'user', value: DEMO_USER }] }, timeout: 2000 };
  it('signed steps type the password from the credential; nothing in the output shows it', async () => {
    runner = await FakeRunner.start();
    const [data] = await executeRunSteps(ctx(secretCreds(runner.endpoint), { ...params(DESKTOP_STEPS), options: onlyUser }), fakeEngine(() => scriptOk()));
    expect(data[0].json.error).toBeUndefined();
    const typed = runner.requests.filter((q) => q.method === 'act').flatMap((q) => ((q.params.segments ?? []) as { text?: string }[]).map((x) => x.text ?? ''));
    expect(typed).toContain(DEMO_PASSWORD);
    expect(JSON.stringify(data)).not.toContain(DEMO_PASSWORD);
  });
  it('unsigned steps cannot type it: policy_violation, nothing typed', async () => {
    runner = await FakeRunner.start();
    const unsignedParams = { ...params(DESKTOP_STEPS), requireSignedSteps: false, signature: '', approvedBy: '', options: onlyUser };
    const [data] = await executeRunSteps(ctx(secretCreds(runner.endpoint), unsignedParams), fakeEngine(() => scriptOk()));
    expect(data[0].json.error).toBe('policy_violation: Step 2 (Type the password): Unsigned steps cannot type a secret variable. Sign them with Sign Steps; Allow Unsigned Writes does not cover it.');
    expect(JSON.stringify(runner.requests)).not.toContain(DEMO_PASSWORD);
  });
  it('May Be Typed Into: an app it does not list is refused before the runner is reached; a listed app runs as before', async () => {
    runner = await FakeRunner.start();
    const limited = (mayBeTypedInto: string) => {
      const c = secretCreds(runner!.endpoint);
      return { ...c, rpaSecretVariablesApi: { ...c.rpaSecretVariablesApi, mayBeTypedInto } };
    };
    const p = { ...params(DESKTOP_STEPS), options: onlyUser };
    const [refused] = await executeRunSteps(ctx(limited('Other.exe\nerp.example.com'), p), fakeEngine(() => scriptOk()));
    expect(refused[0].json.error).toBe("policy_violation: The RPA Secret Variables credential's May Be Typed Into does not list ErpDemo.exe, so this run may not start it. Add ErpDemo.exe there, or remove the credential from this node.");
    expect(details(refused[0].json)).toMatchObject({ code: 'policy_violation', lane: 'script', submitted: false });
    expect(runner.tcpConnections).toBe(0);
    expect(JSON.stringify(refused)).not.toContain(DEMO_PASSWORD);
    const [ok] = await executeRunSteps(ctx(limited('erpdemo.exe'), p), fakeEngine(() => scriptOk()));
    expect(ok[0].json.error).toBeUndefined();
    const typed = runner.requests.filter((q) => q.method === 'act').flatMap((q) => ((q.params.segments ?? []) as { text?: string }[]).map((x) => x.text ?? ''));
    expect(typed).toContain(DEMO_PASSWORD);
  });
  it('a password nobody supplied fails as a missing variable, and the message says where a secret goes', async () => {
    runner = await FakeRunner.start();
    const creds = { rpaDesktopRunnerApi: { ...runner.endpoint }, rpaStepVerifyApi: VERIFY };
    const [data] = await executeRunSteps(ctx(creds, { ...params(DESKTOP_STEPS), options: onlyUser }), fakeEngine(() => scriptOk()));
    expect(data[0].json.error).toContain('missing input "password" (a secret goes in an RPA Secret Variables credential, any other value in Options → Variables)');
  });
});

describe('desktop steps elsewhere in the node', () => {
  it('Sign Steps refuses desktop steps that were not reviewed as they are (a crafted digest, a base version)', async () => {
    const { executeSignSteps } = await import('../nodes/Playwright/operations/signSteps.js');
    // The safety flags and line, and the shown change list, are the recomputed ones (Sign Steps checks those first); the
    // digest and the change list itself are not.
    const safetyFlags = engine.desktopSafetyFlags(engine.parseDesktopScript(DESKTOP_STEPS));
    const item = {
      name: 'erp-orders', baseVersion: 1, version: 2, steps: DESKTOP_STEPS, hash: engine.scriptHash(DESKTOP_STEPS), digest: 'd'.repeat(64), safetyFlags, changes: [],
      evidence: { count: 0, total: null, diff: { missing: [], extra: [] } }, safetyLine: safetyFlags.join('; '), changeList: 'No step changes',
    };
    const p = { operation: 'signSteps', approved: true, approverId: APPROVER, approverAllowlist: APPROVER };
    const out = await executeSignSteps(harness({ params: p, items: [{ json: item }], credentials: { playwrightScriptSigningApi: STEP_SIGNING_DATA }, continueOnFail: true }), engine);
    const error = String(out[0][0].json.error);
    expect(error).toContain('the repaired steps changed after they were reviewed');
    expect(error).toContain('a desktop proposal without the proof of an AI repair must be a first version');
    expect(error).toContain('the change list does not show every step of the steps, in order, as added');
  });

  it('Run Steps with desktop steps refuses configured row checks', async () => {
    runner = await FakeRunner.start();
    const p = params(DESKTOP_STEPS);
    const [data] = await executeRunSteps(ctx({ rpaDesktopRunnerApi: { ...runner.endpoint }, rpaStepVerifyApi: VERIFY }, { ...p, options: { ...(p.options as object), idPattern: 'ORD-\\d+' } }), fakeEngine(() => scriptOk()));
    expect(data[0].json.error).toBe('Row checks (ID Pattern, Stated Total Pattern, Required Fields, Text That Means No Results) do not apply to desktop steps: clear them.');
    expect(runner.tcpConnections).toBe(0);
  });
});

describe('desktop steps through RPA Control', () => {
  /** RPA Control (the engine's stand-in) in front of one fake runner per machine, all in the pool "erp". */
  async function service(names: string[] = ['win-01'], more: Partial<FakeControlOptions> = {}) {
    const runners = await Promise.all(names.map(() => FakeRunner.start()));
    runners.forEach(track);
    const control = track(await FakeControl.start({ machines: names.map((name, i) => ({ name, pool: 'erp', runner: runners[i] })), heartbeatMs: 60_000, ...more }));
    return { control, runners };
  }
  /** The RPA Control credential for the stand-in: its URL, the client key bound to its address, and its certificate. */
  const credential = (c: FakeControl, over: IDataObject = {}) => ({ url: `https://localhost:${c.port}`, clientKey: `${c.clientKey}@localhost:${c.port}`, ca: c.ca, ...over });
  const throughControl = (over: Record<string, unknown> = {}) =>
    params(DESKTOP_STEPS, { runsOn: 'desktop', desktopConnection: 'control', controlTarget: 'pool', pool: 'erp', waitForMachine: 30, ...over });
  const creds = (c: FakeControl, over: IDataObject = {}) => ({ rpaControlApi: credential(c, over), rpaStepVerifyApi: VERIFY });

  it('runs on a free machine of the pool: Data names the machine; RPA Control gets the pool, the wait and the run; the client key is in no output', async () => {
    const { control, runners } = await service();
    const [data] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
    const json = data[0].json;
    expect(json.error).toBeUndefined();
    expect(json).toMatchObject({ name: 'erp-orders', version: 2, lane: 'script', values: { count: '2 results' }, machine: 'win-01', channel: control.channels[0].channel });
    expect(control.requests).toHaveLength(1);
    const [req] = control.requests;
    expect(req.target).toEqual({ pool: 'erp' });
    expect(req.waitMs).toBeGreaterThan(25_000);
    expect(req.waitMs).toBeLessThanOrEqual(30_000);
    expect(req.run).toMatchObject({ workflowId: 'wf-1', executionId: 'exec-1', mode: 'run', bot: 'erp-orders', version: 2 });
    expect(runners[0].requests.some((q) => q.method === 'run.begin')).toBe(true);
    expect(JSON.stringify(data)).not.toContain(control.clientKey);
    expect(JSON.stringify(data)).not.toContain('rpa_ck_');
  });

  it('One Machine asks RPA Control for that machine by its name', async () => {
    const { control } = await service(['win-01', 'win-02']);
    const [data] = await executeRunSteps(ctx(creds(control), throughControl({ controlTarget: 'machine', machine: 'win-02' })), fakeEngine(() => scriptOk()));
    expect(data[0].json.error).toBeUndefined();
    expect(data[0].json.machine).toBe('win-02');
    expect(control.requests.map((q) => q.target)).toEqual([{ machine: 'win-02' }]);
  });

  it('an expression in Desktop Connection, Machine or Pool, or the name is refused before anything connects', async () => {
    const { control } = await service();
    const rows: [Record<string, unknown>, string][] = [
      [{ pool: '={{ $json.pool }}' }, 'Pool Name must be set directly, not with an expression.'],
      // n8n drops the "=" of a field that takes no expression: the text that is left is refused too.
      [{ pool: '{{ $json.pool }}' }, 'Pool Name must be set directly, not with an expression.'],
      [{ controlTarget: 'machine', machine: '={{ $json.machine }}' }, 'Machine Name must be set directly, not with an expression.'],
      [{ controlTarget: '={{ "machine" }}', machine: 'win-01' }, 'Machine or Pool must be set directly, not with an expression.'],
      [{ desktopConnection: '={{ "control" }}' }, 'Desktop Connection must be set directly, not with an expression.'],
    ];
    for (const [raw, message] of rows) {
      // What the expressions resolve to: values that would run.
      const resolved = throughControl({ pool: 'erp', machine: 'win-01', controlTarget: raw.controlTarget ? 'machine' : 'pool' });
      const h = harness({ params: resolved, rawParameters: throughControl(raw), credentials: creds(control), continueOnFail: true });
      const [data] = await executeRunSteps(h, fakeEngine(() => scriptOk()));
      expect(data[0].json.error, message).toBe(message);
      expect(details(data[0].json)).toMatchObject({ configError: true });
    }
    expect(control.requests).toHaveLength(0);
  });

  it('without the RPA Control credential, with an empty name or a wait out of range: a configuration error that says what to fix, nothing sent', async () => {
    const { control } = await service();
    const run = async (c: HarnessOptions['credentials'], p: Record<string, unknown>) => String((await executeRunSteps(ctx(c, p), fakeEngine(() => scriptOk())))[0][0].json.error);
    expect(await run({ rpaStepVerifyApi: VERIFY }, throughControl())).toBe(DESKTOP_STEPS_NEED_CONTROL_CREDENTIAL);
    expect(DESKTOP_STEPS_NEED_CONTROL_CREDENTIAL).toBe('These are desktop steps (surface "desktop") and Desktop Connection is Through RPA Control: attach an RPA Control credential.');
    expect(await run(creds(control), throughControl({ pool: '  ' }))).toBe(CONTROL_TARGET_EMPTY('Pool Name'));
    expect(CONTROL_TARGET_EMPTY('Pool Name')).toBe('Pool Name is empty: type the name RPA Control knows it by.');
    expect(await run(creds(control), throughControl({ controlTarget: 'machine', machine: '' }))).toBe(CONTROL_TARGET_EMPTY('Machine Name'));
    for (const wait of [-1, 3601, 1.5, 'soon']) expect(await run(creds(control), throughControl({ waitForMachine: wait })), String(wait)).toBe(WAIT_FOR_MACHINE_INVALID);
    expect(WAIT_FOR_MACHINE_INVALID).toBe('Wait for a Free Machine must be a whole number of seconds from 0 to 3,600.');
    expect(control.requests).toHaveLength(0);
  });

  it('a Client Key stored for another address is refused, and nothing is sent', async () => {
    const { control } = await service();
    const [data] = await executeRunSteps(ctx(creds(control, { clientKey: `${control.clientKey}@rpa.example.com` }), throughControl()), fakeEngine(() => scriptOk()));
    expect(data[0].json.error).toBe(rpaControlKeyElsewhere('rpa.example.com:443', `localhost:${control.port}`));
    expect(JSON.stringify(data)).not.toContain(control.clientKey);
    expect(control.requests).toHaveLength(0);
  });

  it('no machine free within the wait: busy with no_free_machine, and the guidance says what to do', async () => {
    const { control, runners } = await service();
    runners[0].holdLock();
    const [data] = await executeRunSteps(ctx(creds(control), throughControl({ waitForMachine: 0 })), fakeEngine(() => scriptOk()));
    const d = details(data[0].json);
    expect(d).toMatchObject({ code: 'busy', controlError: 'no_free_machine', guidance: NO_FREE_MACHINE_GUIDANCE });
    // The same fields a browser run refused for want of a session has: code busy, nothingWritten, and details.cause.
    expect(d).toMatchObject({ code: 'busy', nothingWritten: true, cause: 'no_free_machine' });
    expect(d.outcomeUnknown).toBeUndefined();
    expect(String(data[0].json.error)).toContain('(no_free_machine)');
    expect(control.requests).toHaveLength(1);
  });

  it('a revoked machine: runner_unavailable with machine_revoked, and the guidance says to choose another', async () => {
    const { control } = await service();
    control.revoke('win-01');
    const [data] = await executeRunSteps(ctx(creds(control), throughControl({ controlTarget: 'machine', machine: 'win-01' })), fakeEngine(() => scriptOk()));
    expect(details(data[0].json)).toMatchObject({ code: 'runner_unavailable', controlError: 'machine_revoked', guidance: MACHINE_REVOKED_GUIDANCE });
    expect(String(data[0].json.error)).toContain('(machine_revoked)');
  });

  it('a connection lost during the run: the item and its error say the outcome is unknown, and the run is not sent again', async () => {
    const { control, runners } = await service();
    const requests = runners[0].requests;
    const push = requests.push.bind(requests);
    requests.push = (...items) => {
      const n = push(...items);
      if (items.some((q) => q.method === 'act')) runners[0].dropConnections();
      return n;
    };
    const [data] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
    const d = details(data[0].json);
    expect(d).toMatchObject({ code: 'runner_unavailable', outcomeUnknown: true, machine: 'win-01', guidance: OUTCOME_UNKNOWN_GUIDANCE });
    expect(String(data[0].json.error)).toContain(controlOutcomeUnknown('win-01'));
    expect(OUTCOME_UNKNOWN_GUIDANCE).not.toMatch(/try again|safe/i);
    expect(control.requests).toHaveLength(1);
  });

  it('details.nothingWritten only when nothing was written: a refusal before the run or no machine, never a lost connection or a run that threw', async () => {
    const { control, runners } = await service();
    // The client key bound elsewhere: refused before anything is sent.
    const [elsewhere] = await executeRunSteps(ctx(creds(control, { clientKey: `${control.clientKey}@rpa.example.com` }), throughControl()), fakeEngine(() => scriptOk()));
    expect(details(elsewhere[0].json)).toMatchObject({ configError: true, nothingWritten: true });
    // No machine free within the wait: nothing ran.
    runners[0].holdLock();
    const [busy] = await executeRunSteps(ctx(creds(control), throughControl({ waitForMachine: 0 })), fakeEngine(() => scriptOk()));
    expect(details(busy[0].json)).toMatchObject({ code: 'busy', nothingWritten: true });
    // The engine threw: the node cannot know, so the item does not say nothing was written.
    const throws = { ...fakeEngine(() => scriptOk()), runDesktopTask: async () => Promise.reject(new Error('the runner went away')) };
    const [threw] = await executeRunSteps(ctx(creds(control), throughControl()), throws);
    expect(details(threw[0].json).configError).toBe(true);
    expect('nothingWritten' in details(threw[0].json)).toBe(false);
  });

  it('a lost connection during the run never says nothing was written', async () => {
    const { control, runners } = await service();
    const requests = runners[0].requests;
    const push = requests.push.bind(requests);
    requests.push = (...items) => {
      const n = push(...items);
      if (items.some((q) => q.method === 'act')) runners[0].dropConnections();
      return n;
    };
    const [data] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
    expect(details(data[0].json)).toMatchObject({ outcomeUnknown: true });
    expect('nothingWritten' in details(data[0].json)).toBe(false);
  });

  it('a failure that stops the workflow names the machine, the channel, RPA Control\'s code and an unknown outcome in the error\'s context', async () => {
    const { control, runners } = await service();
    const requests = runners[0].requests;
    const push = requests.push.bind(requests);
    requests.push = (...items) => {
      const n = push(...items);
      if (items.some((q) => q.method === 'act')) runners[0].dropConnections();
      return n;
    };
    const stops = (p: Record<string, unknown>) => executeRunSteps(harness({ params: p, credentials: creds(control) }), fakeEngine(() => scriptOk())).then(
      () => { throw new Error('expected the workflow to stop'); },
      (e: unknown) => e as NodeOperationError,
    );
    const lost = await stops(throughControl());
    expect(lost.message).toContain('the connection through RPA Control to machine "win-01" ended or stopped answering during the run, so its outcome is unknown');
    expect(lost.context).toMatchObject({ code: 'runner_unavailable', machine: 'win-01', channel: control.channels[0].channel, outcomeUnknown: true });
    expect(lost.description).toBe(`runner_unavailable: ${OUTCOME_UNKNOWN_GUIDANCE}`);
    runners[0].holdLock();
    const busy = await stops(throughControl({ waitForMachine: 0 }));
    expect(busy.context).toMatchObject({ code: 'busy', controlError: 'no_free_machine', cause: 'no_free_machine', nothingWritten: true });
    expect(busy.context.outcomeUnknown).toBeUndefined();
    expect(busy.context.machine).toBeUndefined();
  });

  it('a node without Desktop Connection runs directly on the RPA Desktop Runner, and an attached RPA Control credential is not used', async () => {
    const { control } = await service();
    runner = await FakeRunner.start();
    const saved = params(DESKTOP_STEPS, { runsOn: 'desktop' });
    const h = harness({ params: saved, credentials: { rpaDesktopRunnerApi: { ...runner.endpoint }, ...creds(control) }, continueOnFail: true });
    const [data] = await executeRunSteps(h, fakeEngine(() => scriptOk()));
    expect(data[0].json.error).toBeUndefined();
    expect(data[0].json).toMatchObject({ name: 'erp-orders', values: { count: '2 results' } });
    expect(data[0].json.machine).toBeUndefined();
    expect(runner.requests.filter((q) => q.method === 'run.begin').map((q) => q.params.leaseMs)).toEqual([30_000]);
    expect(control.requests).toHaveLength(0);
  });

  describe('the instance policy', () => {
    afterEach(() => vi.unstubAllEnvs());
    /** Counts the TCP connections the stand-in accepts. */
    const connections = (c: FakeControl) => {
      let n = 0;
      (c as unknown as { server: Server }).server.on('connection', () => n++);
      return () => n;
    };
    const listing = (url: string, fingerprints?: string[]) => JSON.stringify({ version: 1, services: { control: [{ url, ...(fingerprints ? { fingerprints } : {}) }] } });

    it('refuses a run to an RPA Control address services.control does not list, before anything connects; a listed one runs', async () => {
      const { control } = await service();
      const connected = connections(control);
      vi.stubEnv('RPA_POLICY', listing('https://control.example.com'));
      const [refused] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
      expect(refused[0].json.error).toBe(
        `instance policy: the RPA Control credential's address https://localhost:${control.port} is not one of the services.control addresses this n8n instance allows. Use an RPA Control credential for an allowed address, or ask the n8n administrator.`,
      );
      expect(details(refused[0].json)).toMatchObject({ configError: true });
      // A listed address whose CA Certificate is not the one the policy pins.
      vi.stubEnv('RPA_POLICY', listing(`https://localhost:${control.port}`, ['ab'.repeat(32)]));
      const [pinned] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
      expect(pinned[0].json.error).toBe(`instance policy: the RPA Control credential must pin one of the certificate fingerprints services.control lists for https://localhost:${control.port}, and it pins another.`);
      expect(connected()).toBe(0);
      expect(control.requests).toHaveLength(0);
      vi.stubEnv('RPA_POLICY', listing(`https://localhost:${control.port}`, [new X509Certificate(control.ca).fingerprint256]));
      const [ran] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
      expect(ran[0].json.error).toBeUndefined();
      expect(ran[0].json.machine).toBe('win-01');
    });

    it('sends the SHA-256 of the instance policy it runs under to RPA Control, and none without a policy', async () => {
      const { control } = await service();
      const policy = listing(`https://localhost:${control.port}`);
      vi.stubEnv('RPA_POLICY', policy);
      const [ran] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
      expect(ran[0].json.error).toBeUndefined();
      const hash = createHash('sha256').update(policy, 'utf8').digest('hex');
      expect(control.requests[0].policyHash).toBe(hash);
      // keyFingerprint names a public key that signed the steps: steps signed with the shared signing key have none.
      expect(control.requests[0].run.keyFingerprint).toBeUndefined();
      vi.unstubAllEnvs();
      const [none] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
      expect(none[0].json.error).toBeUndefined();
      expect(control.requests[1].policyHash).toBeUndefined();
    });

    it('an RPA Control that requires the policy hash runs a node under a policy, and refuses one without a policy with what to set', async () => {
      const { control } = await service(['win-01'], { requirePolicy: true });
      vi.stubEnv('RPA_POLICY', listing(`https://localhost:${control.port}`));
      const [ran] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
      expect(ran[0].json.error).toBeUndefined();
      expect(ran[0].json.machine).toBe('win-01');
      vi.unstubAllEnvs();
      const message = "RPA Control requires the RPA policy hash of this n8n instance (policy_invalid): set the instance's RPA policy.";
      const [refused] = await executeRunSteps(ctx(creds(control), throughControl()), fakeEngine(() => scriptOk()));
      expect(refused[0].json.error).toBe(message);
      expect(details(refused[0].json)).toMatchObject({ configError: true, controlError: 'policy_invalid' });
      const stopped = await executeRunSteps(harness({ params: throughControl(), credentials: creds(control) }), fakeEngine(() => scriptOk())).then(
        () => { throw new Error('expected the workflow to stop'); },
        (e: unknown) => e as NodeOperationError,
      );
      expect(stopped.message).toBe(message);
      expect(stopped.context).toMatchObject({ configError: true, controlError: 'policy_invalid' });
      expect(control.refusals).toEqual([{ status: 403, code: 'policy_invalid' }, { status: 403, code: 'policy_invalid' }]);
    });

    it('refuses the RPA Control credential test to an address it does not list, and an invalid policy, before anything connects', async () => {
      const { control } = await service();
      const connected = connections(control);
      const protocol = await loadControlProtocol();
      const policy = (text?: string) => () => readInstancePolicy({ env: text === undefined ? {} : { RPA_POLICY: text } });
      const refused = await rpaControlTestResult(credential(control), protocol, {}, policy(listing('https://control.example.com')));
      expect(refused).toEqual({ status: 'Error', message: expect.stringContaining(`instance policy: the RPA Control credential's address https://localhost:${control.port} is not one of`) });
      const invalid = await rpaControlTestResult(credential(control), protocol, {}, policy('{"version":2}'));
      expect(invalid.message).toMatch(/^policy_invalid: /);
      expect(connected()).toBe(0);
      // Without a policy the test connects, as before (the stand-in is not a whole RPA Control, so it does not pass).
      await rpaControlTestResult(credential(control), protocol, { resolve: async () => ({ address: '127.0.0.1', family: 4 }) }, policy());
      expect(connected()).toBeGreaterThan(0);
      for (const r of [refused, invalid]) expect(JSON.stringify(r)).not.toContain(control.clientKey);
    });

    it('with pinned fingerprints, a CA Certificate that also holds a CA the policy does not pin is refused before anything connects; both pinned runs', async () => {
      const { control } = await service();
      const connected = connections(control);
      const other = selfSignedCert('other-ca');
      const pinned = new X509Certificate(control.ca).fingerprint256;
      const url = `https://localhost:${control.port}`;
      const another = `instance policy: the RPA Control credential must pin one of the certificate fingerprints services.control lists for ${url}, and it pins another.`;
      for (const ca of [`${control.ca}\n${other.cert}`, `${other.cert}\n${control.ca}`]) {
        vi.stubEnv('RPA_POLICY', listing(url, [pinned]));
        const [run] = await executeRunSteps(ctx(creds(control, { ca }), throughControl()), fakeEngine(() => scriptOk()));
        expect(run[0].json.error).toBe(another);
        const test = await rpaControlTestResult(credential(control, { ca }), await loadControlProtocol(), {}, () => readInstancePolicy({ env: { RPA_POLICY: listing(url, [pinned]) } }));
        expect(test).toEqual({ status: 'Error', message: another });
      }
      expect(connected()).toBe(0);
      expect(control.requests).toHaveLength(0);
      vi.stubEnv('RPA_POLICY', listing(url, [pinned, other.fingerprint]));
      const [ran] = await executeRunSteps(ctx(creds(control, { ca: `${control.ca}\n${other.cert}` }), throughControl()), fakeEngine(() => scriptOk()));
      expect(ran[0].json.error).toBeUndefined();
      expect(ran[0].json.machine).toBe('win-01');
    });
  });
});

describe('One Session for All Items', () => {
  /** Each item tries to sign in with its own values and reads the answer: the sign-in window stays, so every item can run. */
  const TRY = {
    surface: 'desktop', name: 'erp-try', version: 1, app: { exe: 'ErpDemo.exe' },
    steps: [
      { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
      { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
      { intent: 'Try to sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('lblError', 'Text') } },
      { intent: 'Read the answer', read: { target: uia('lblError', 'Text'), as: 'answer' } },
    ],
  };
  const USERS = [{ user: 'alice-one', password: 'Wrong-pass-1' }, { user: 'bob-two', password: 'Wrong-pass-2' }, { user: 'carol-three', password: 'Wrong-pass-3' }];
  const RIGHT = { user: DEMO_USER, password: DEMO_PASSWORD };
  /** Run Steps with the option on, Variables from each item, and `over(i)` laid over item i's parameters. */
  const sessionParams = (users: { user: string; password: string }[], over: (i: number) => Record<string, unknown> = () => ({})) => (i: number) => {
    const base = params(TRY, { runsOn: 'desktop', oneSessionForAllItems: true });
    const variables = { values: [{ name: 'user', value: users[i].user }, { name: 'password', value: users[i].password }] };
    return { ...base, options: { saveTrace: 'never', timeout: 2, variables }, ...over(i) };
  };
  const sessionCtx = (credentials: HarnessOptions['credentials'], users: { user: string; password: string }[], over?: (i: number) => Record<string, unknown>, continueOnFail = true) =>
    harness({ params: sessionParams(users, over), items: users.map(() => ({ json: {} })), credentials, continueOnFail });
  const creds = () => ({ rpaDesktopRunnerApi: { ...runner!.endpoint }, rpaStepVerifyApi: VERIFY });
  const count = (r: FakeRunner, method: string) => r.methods().filter((m) => m === method).length;

  it('three items, one session: one Data item per input item, in order and paired; the runner began one run and launched the app once', async () => {
    runner = await FakeRunner.start();
    const [data] = await executeRunSteps(sessionCtx(creds(), USERS), fakeEngine(() => scriptOk()));
    expect(data.map((d) => [d.json.error, d.json.values, d.pairedItem])).toEqual(USERS.map((_, i) => [undefined, { answer: 'Wrong user name or password' }, [{ item: i }]]));
    expect(['hello', 'run.begin', 'app.launch', 'run.end'].map((m) => count(runner!, m))).toEqual([1, 1, 1, 1]);
    expect(runner.tcpConnections).toBe(1);
    expect(runner.lastApp?.signInFailures).toBe(3);
  });

  it('a failed item is reported on its own; the items after it are not_started, submitted false', async () => {
    runner = await FakeRunner.start();
    const [data] = await executeRunSteps(sessionCtx(creds(), [USERS[0], RIGHT, USERS[2]]), fakeEngine(() => scriptOk()));
    expect(data).toHaveLength(3);
    expect(data[0].json.error).toBeUndefined();
    expect(details(data[1].json)).toMatchObject({ code: 'drift_detected', stepIntent: 'Try to sign in' });
    expect(data[2].json.error).toBe("not_started: Item 2 failed, and One Session for All Items stops at a failed item. None of this item's steps ran. Run the rest in another execution or use queue items.");
    expect(details(data[2].json)).toMatchObject({ code: 'not_started', submitted: false, nothingWritten: true });
    // The failed item wrote nothing (no write step) and its outcome is known: nothing written, as for one run.
    expect(details(data[1].json)).toMatchObject({ submitted: false, nothingWritten: true });
    expect(data[2].pairedItem).toEqual([{ item: 2 }]);
    expect(JSON.stringify(runner.requests)).not.toContain('carol-three');
    expect(JSON.stringify(data)).not.toContain(DEMO_PASSWORD);
  });

  /** A session whose engine returns these results, one per item, as runDesktopSession builds a failure. */
  const sessionOf = (results: unknown[]) => ({ ...fakeEngine(() => scriptOk()), runDesktopSession: async () => results as never });
  const failure = (code: string, message: string, extra: IDataObject = {}) => ({ ok: false, code, message, log: [], durationMs: 0, violations: [], blockedRequests: [], lane: 'script', ...extra });
  /** Complete Queue Item's default for A Write May Have Gone Out, as n8n evaluates it on the item that comes in. */
  const writeMayHaveGoneOut = new Function('$json', `return (${/^=\{\{ (.*) \}\}$/.exec(SUBMITTED_DEFAULT)?.[1]});`) as ($json: IDataObject) => unknown;

  it('every not_started item says nothing was written, whatever stopped the session; Complete Queue Item then gives it back to the queue', async () => {
    runner = await FakeRunner.start();
    const cases: [string, unknown][] = [
      [notStartedAfterFailure(1), failure('drift_detected', 'Step 3 (Try to sign in): no element matched', { submitted: true })],
      [notStartedConnectionEnded(1), scriptOk()],
      [notStartedNoTime(180_000, 170_000), scriptOk()],
      [NOT_STARTED_CANCELLED, scriptOk()],
    ];
    for (const [why, first] of cases) {
      const [data] = await executeRunSteps(sessionCtx(creds(), USERS), sessionOf([first, failure('not_started', why), failure('not_started', why)]));
      for (const d of data.slice(1)) {
        expect(details(d.json), why).toMatchObject({ code: 'not_started', submitted: false, nothingWritten: true });
        // A System Failure with nothing written goes back to the queue while it has attempts left.
        expect(writeMayHaveGoneOut(d.json), why).toBe(false);
      }
    }
    expect(runner.tcpConnections).toBe(0);
  });

  it('the failed item says nothing was written by the rule of an item run by itself: not after a write, not when its outcome is unknown', async () => {
    runner = await FakeRunner.start();
    const failedWith = async (extra: IDataObject) => {
      const [data] = await executeRunSteps(sessionCtx(creds(), USERS.slice(0, 2)), sessionOf([failure('drift_detected', 'Step 3 (Try to sign in): no element matched', extra), failure('not_started', notStartedAfterFailure(1))]));
      expect(details(data[1].json)).toMatchObject({ code: 'not_started', nothingWritten: true });
      return data[0].json;
    };
    const none = await failedWith({});
    expect(details(none)).toMatchObject({ code: 'drift_detected', nothingWritten: true });
    expect(writeMayHaveGoneOut(none)).toBe(false);
    // After a write: a System Failure that a write may have gone out sends the item to review.
    const wrote = await failedWith({ submitted: true });
    expect(details(wrote)).toMatchObject({ code: 'drift_detected', submitted: true });
    expect('nothingWritten' in details(wrote)).toBe(false);
    expect(writeMayHaveGoneOut(wrote)).toBe(true);
    // The connection ended during the item: the node cannot know, so to review as well.
    const unknown = await failedWith({ outcomeUnknown: true, machine: 'win-01' });
    expect(details(unknown)).toMatchObject({ outcomeUnknown: true });
    expect('nothingWritten' in details(unknown)).toBe(false);
    expect(writeMayHaveGoneOut(unknown)).toBe(true);
  });

  it('an item refused before the session starts says nothing was written, as one run refused before it starts; a session that threw does not', async () => {
    runner = await FakeRunner.start();
    // Item 3 differs: every item is refused before anything connects, and Complete Queue Item gives each back to the queue.
    const [refused] = await executeRunSteps(sessionCtx(creds(), USERS, (i) => (i === 2 ? { approvedBy: 'someone@example.com' } : {})), fakeEngine(() => scriptOk()));
    for (const d of refused) {
      expect(details(d.json)).toMatchObject({ configError: true, nothingWritten: true });
      expect(writeMayHaveGoneOut(d.json)).toBe(false);
    }
    expect(runner.tcpConnections).toBe(0);
    // The session threw: the node cannot know what ran, so a write may have gone out.
    const [threw] = await executeRunSteps(sessionCtx(creds(), USERS), { ...fakeEngine(() => scriptOk()), runDesktopSession: async () => Promise.reject(new Error('the runner went away')) });
    for (const d of threw) {
      expect(details(d.json).configError).toBe(true);
      expect('nothingWritten' in details(d.json)).toBe(false);
      expect(writeMayHaveGoneOut(d.json)).toBe(true);
    }
  });

  it('without Continue On Fail, the first failed item stops the execution with its own error', async () => {
    runner = await FakeRunner.start();
    const error = await executeRunSteps(sessionCtx(creds(), [USERS[0], RIGHT, USERS[2]], undefined, false), fakeEngine(() => scriptOk())).then(() => undefined, (e: unknown) => e as NodeOperationError);
    expect(error?.message).toMatch(/^drift_detected: Step 3 \(Try to sign in\)/);
  });

  it('everything but Variables must be the same for every item: the item that differs is named, and nothing connects', async () => {
    runner = await FakeRunner.start();
    const other = await FakeRunner.start();
    track(other);
    const otherSteps = { ...TRY, steps: TRY.steps.slice(0, 3) };
    const cases: [string, (i: number) => Record<string, unknown>, HarnessOptions['credentials']?][] = [
      ['steps', (i) => (i === 2 ? params(otherSteps, { runsOn: 'desktop', oneSessionForAllItems: true }) : {})],
      ['approval settings (Require Signed Steps, Signature, Approved By, Options → Name, Expected Version, Allow Unsigned Writes)', (i) => (i === 2 ? { approvedBy: 'someone@example.com' } : {})],
      ['Desktop Connection, Machine or Pool, or Wait for a Free Machine', (i) => ({ desktopConnection: 'control', controlTarget: 'pool', pool: 'erp', waitForMachine: i === 2 ? 60 : 30 }), { rpaControlApi: { url: 'https://rpa.example.com', clientKey: `rpa_ck_${'A'.repeat(43)}@rpa.example.com` }, rpaStepVerifyApi: VERIFY }],
      ['Max Seconds or Step Timeout', (i) => (i === 2 ? { options: { saveTrace: 'never', timeout: 3, variables: { values: [{ name: 'user', value: 'x' }, { name: 'password', value: 'y' }] } } } : {})],
    ];
    for (const [what, over, credentials] of cases) {
      const [data] = await executeRunSteps(sessionCtx(credentials ?? creds(), USERS, over), fakeEngine(() => scriptOk()));
      const message = `One Session for All Items runs the same steps on one machine for every item, but item 3 has other ${what} than item 1. Only Options → Variables may differ between items: make the rest the same, or turn One Session for All Items off.`;
      expect(data.map((d) => d.json.error), what).toEqual([
        'One Session for All Items did not start: item 3 was refused, so no item ran.', 'One Session for All Items did not start: item 3 was refused, so no item ran.', message,
      ]);
    }
    // A runner credential whose fields an item's data resolves elsewhere is a difference too.
    const h = harness({
      params: sessionParams(USERS), items: USERS.map(() => ({ json: {} })), credentials: creds(), continueOnFail: true,
      itemCredentials: (type, i) => (type === 'rpaDesktopRunnerApi' && i === 1 ? { ...other.endpoint } : undefined),
    });
    const [moved] = await executeRunSteps(h, fakeEngine(() => scriptOk()));
    expect(moved[1].json.error).toBe('One Session for All Items runs the same steps on one machine for every item, but item 2 has other RPA Desktop Runner or RPA Control credential than item 1. Only Options → Variables may differ between items: make the rest the same, or turn One Session for All Items off.');
    expect(runner.tcpConnections).toBe(0);
    expect(other.tcpConnections).toBe(0);
  });

  it('refuses AI Repair, steps that return a file, browser steps and an expression for the switch, before anything connects', async () => {
    runner = await FakeRunner.start();
    const refused = async (over: (i: number) => Record<string, unknown>, rawParameters?: Record<string, unknown>) => {
      const h = harness({ params: sessionParams(USERS, over), items: USERS.map(() => ({ json: {} })), credentials: creds(), continueOnFail: true, ...(rawParameters ? { rawParameters } : {}) });
      const [data] = await executeRunSteps(h, fakeEngine(() => scriptOk()));
      return data[0].json.error;
    };
    expect(await refused(() => ({ aiRepair: true, goal: 'Try each user' }))).toBe('AI Repair does not work with One Session for All Items: a repair starts the app afresh in a run of its own. Turn one of them off.');
    expect(await refused(() => params(DESKTOP_STEPS, { runsOn: 'desktop', oneSessionForAllItems: true }))).toBe(engine.ONE_SESSION_NO_FILES);
    expect(await refused(() => ({ ...params(BROWSER_STEPS, { oneSessionForAllItems: true }), runsOn: 'browserAndDesktop' }))).toBe('One Session for All Items applies to desktop steps only: turn it off for browser steps.');
    expect(await refused(() => ({}), { ...sessionParams(USERS)(0), oneSessionForAllItems: '={{ $json.many }}' })).toBe('One Session for All Items must be set directly, not with an expression.');
    expect(runner.tcpConnections).toBe(0);
  });

  it('through RPA Control: one connection, one channel and one machine for every item, each Data item naming them', async () => {
    const machine = track(await FakeRunner.start());
    const control = track(await FakeControl.start({ machines: [{ name: 'win-01', pool: 'erp', runner: machine }], heartbeatMs: 60_000 }));
    const credential = { url: `https://localhost:${control.port}`, clientKey: `${control.clientKey}@localhost:${control.port}`, ca: control.ca };
    const h = sessionCtx({ rpaControlApi: credential, rpaStepVerifyApi: VERIFY }, USERS, () => ({ desktopConnection: 'control', controlTarget: 'pool', pool: 'erp', waitForMachine: 30 }));
    const [data] = await executeRunSteps(h, fakeEngine(() => scriptOk()));
    expect(data.map((d) => [d.json.error, d.json.machine, d.json.channel])).toEqual(Array(3).fill([undefined, 'win-01', control.channels[0].channel]));
    expect(control.requests).toHaveLength(1);
    expect(['run.begin', 'app.launch'].map((m) => count(machine, m))).toEqual([1, 1]);
  });
});

// Keep Queue Item Locked on desktop steps: the same lease as a browser run (run-steps.test.ts), around the desktop run
// and its wait for a free machine. The desktop run is the engine's, stood in for here; the RPA Queue is a stand-in on
// 127.0.0.1. Only setInterval is fake.
describe('desktop steps: Keep Queue Item Locked', () => {
  const ITEM = 'qi-9';
  const LOCK = 'tok-qi-9';
  const KEEP = { keepQueueItemLocked: true, queueItemId: ITEM, lockToken: LOCK };
  const RUNNER = { url: 'wss://runner.example.com:8765', token: 'runner-token-1', fingerprint: 'ab'.repeat(32) };
  const NO_MACHINE_YET = 'No machine of pool erp was free in RPA Control within the wait of 300 s (no_free_machine).';
  const LOCK_LOST_MESSAGE =
    'RPA Queue no longer holds queue item qi-9 for this workflow (lock_lost), so Run Steps stopped its run: its lock ran out or a person decided it. A write may have gone out before the run stopped. Do not run its work again from this execution: check the item in RPA Queue, where a person decides an item in review.';
  const extended = ok({ id: ITEM, status: 'in_progress', final: false, attempt: 1, lockedUntil: at('2026-12-03T10:02:00Z'), lockSeconds: 120 });
  const lockLost = refusedWith(409, 'lock_lost');
  const queues: FakeQueueControl[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(queues.splice(0).map((q) => q.close()));
  });
  const queue = async (handler: QueueHandler) => {
    const q = await fakeQueueControl(handler);
    queues.push(q);
    return q;
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(done()).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
  };
  const aborted = (signal: AbortSignal | undefined) => new Promise<void>((resolve) => {
    if (!signal || signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  /** An engine whose desktop run is `run`, given the run's cancel signal; `calls` counts the runs. */
  const desktopEngine = (run: (signal: AbortSignal | undefined) => Promise<unknown>) => {
    const signals: (AbortSignal | undefined)[] = [];
    const e = {
      ...fakeEngine(() => { throw new Error('no browser run here'); }),
      runDesktopTask: async (input: { signal?: AbortSignal }) => {
        signals.push(input.signal);
        return (await run(input.signal)) as never;
      },
      runDesktopSession: async () => {
        throw new Error('no session here');
      },
    };
    return { engine: e, signals };
  };
  const keepCtx = (q: FakeQueueControl | undefined, over: Record<string, unknown> = {}, continueOnFail = true) => harness({
    params: params(DESKTOP_STEPS, { runsOn: 'desktop', ...KEEP, ...over }),
    credentials: { rpaDesktopRunnerApi: RUNNER, rpaStepVerifyApi: VERIFY, ...(q ? { rpaQueueApi: q.credential(newClientKey()) } : {}) },
    continueOnFail,
  });

  it('renews at once, every 40 s while the run waits and runs, and once more at the end, with lockSeconds 120 and the item\'s lock token', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const q = await queue(() => extended);
    let finish: (() => void) | undefined;
    const { engine, signals } = desktopEngine(() => new Promise((resolve) => { finish = () => resolve(scriptOk()); }));
    const run = executeRunSteps(keepCtx(q), engine);
    await until(() => q.seen.length === 1 && signals.length === 1);
    vi.advanceTimersByTime(40_000);
    await until(() => q.seen.length === 2);
    vi.advanceTimersByTime(40_000);
    await until(() => q.seen.length === 3);
    finish!();
    const [data] = await run;
    expect(data[0].json.error).toBeUndefined();
    const protocol = await loadControlProtocol();
    expect(q.seen.map((s) => [s.path, protocol.queue.parseExtend(s.text)])).toEqual(Array.from({ length: 4 }, () => [`/v1/items/${ITEM}/extend`, { lockToken: LOCK, lockSeconds: 120 }]));
    expect(signals[0]?.aborted).toBe(false);
  });

  it('a lock_lost while the run waits for a free machine cancels it: lock_lost, not busy, never nothingWritten', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const q = await queue((_, n) => (n === 1 ? extended : lockLost));
    const { engine, signals } = desktopEngine(async (signal) => {
      await aborted(signal);
      return { ...taskFail('busy', NO_MACHINE_YET), controlError: 'no_free_machine', noWrite: true };
    });
    const run = executeRunSteps(keepCtx(q), engine);
    await until(() => q.seen.length === 1 && signals.length === 1);
    vi.advanceTimersByTime(40_000);
    const [data] = await run;
    expect(signals[0]?.aborted).toBe(true);
    expect(data[0].json.error).toBe(`lock_lost: ${LOCK_LOST_MESSAGE}`);
    expect(details(data[0].json)).toMatchObject({ code: 'lock_lost', itemId: ITEM, name: 'erp-orders' });
    expect(details(data[0].json)).not.toHaveProperty('nothingWritten');
    expect(details(data[0].json)).not.toHaveProperty('controlError');
    expect(q.seen).toHaveLength(2);
  });

  it('a lock_lost is lock_lost though the desktop run returned ok, and no Data comes out', async () => {
    const q = await queue(() => lockLost);
    const { engine } = desktopEngine(async (signal) => {
      await aborted(signal);
      return scriptOk();
    });
    const [data] = await executeRunSteps(keepCtx(q), engine);
    expect(data).toHaveLength(1);
    expect(details(data[0].json)).toMatchObject({ code: 'lock_lost' });
    expect(details(data[0].json)).not.toHaveProperty('nothingWritten');
  });

  it('a renewal refused otherwise does not stop the run', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const q = await queue((_, n) => (n === 2 ? refusedWith(429, 'rate_limited') : extended));
    let finish: (() => void) | undefined;
    const { engine, signals } = desktopEngine(() => new Promise((resolve) => { finish = () => resolve(scriptOk()); }));
    const run = executeRunSteps(keepCtx(q), engine);
    await until(() => q.seen.length === 1 && signals.length === 1);
    vi.advanceTimersByTime(40_000);
    await until(() => q.seen.length === 2);
    expect(signals[0]?.aborted).toBe(false);
    finish!();
    const [data] = await run;
    expect(data[0].json.error).toBeUndefined();
    expect(q.seen).toHaveLength(3);
  });

  it('off: no request and no RPA Queue credential read; on without one: a configuration error before the run', async () => {
    const q = await queue(() => extended);
    const h = keepCtx(q, { keepQueueItemLocked: false });
    const read: string[] = [];
    const getCredentials = h.getCredentials.bind(h);
    h.getCredentials = async (type: string, i?: number) => {
      read.push(type);
      return getCredentials(type, i);
    };
    const off = desktopEngine(async () => scriptOk());
    const [ran] = await executeRunSteps(h, off.engine);
    expect(ran[0].json.error).toBeUndefined();
    expect(off.signals).toHaveLength(1);
    expect(read).not.toContain('rpaQueueApi');
    expect(q.seen).toEqual([]);
    const none = desktopEngine(async () => scriptOk());
    const [refused] = await executeRunSteps(keepCtx(undefined), none.engine);
    expect(refused[0].json.error).toBe('Keep Queue Item Locked needs an RPA Queue credential: attach the one the RPA Queue Trigger uses, or turn Keep Queue Item Locked off.');
    expect(details(refused[0].json)).toMatchObject({ configError: true, nothingWritten: true });
    expect(none.signals).toEqual([]);
  });

  it('refused with One Session for All Items, before anything connects or runs', async () => {
    const q = await queue(() => extended);
    const { engine, signals } = desktopEngine(async () => scriptOk());
    const items = [{ json: {} }, { json: {} }];
    const h = harness({
      params: params(DESKTOP_STEPS, { runsOn: 'desktop', oneSessionForAllItems: true, ...KEEP }), items,
      credentials: { rpaDesktopRunnerApi: RUNNER, rpaStepVerifyApi: VERIFY, rpaQueueApi: q.credential(newClientKey()) }, continueOnFail: true,
    });
    const [data] = await executeRunSteps(h, engine);
    const message = 'Keep Queue Item Locked does not work with One Session for All Items: each item needs its own lock while it runs. Turn one of them off.';
    expect(data.map((d) => d.json.error)).toEqual([message, message]);
    expect(data.map((d) => details(d.json))).toEqual(items.map(() => expect.objectContaining({ configError: true, nothingWritten: true })));
    expect(signals).toEqual([]);
    expect(q.seen).toEqual([]);
    const thrown = harness({ params: params(DESKTOP_STEPS, { runsOn: 'desktop', oneSessionForAllItems: true, ...KEEP }), credentials: { rpaDesktopRunnerApi: RUNNER, rpaStepVerifyApi: VERIFY, rpaQueueApi: q.credential(newClientKey()) } });
    await expect(executeRunSteps(thrown, engine)).rejects.toThrow(message);
  });
});
