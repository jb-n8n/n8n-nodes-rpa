// Failure evidence of desktop runs on the node's side: the masked picture and the control list as binaries of the failed
// item (screenshot, controls) with details.evidence; none and nothing asked of the runner when the node stops the
// workflow (the error says none was kept) or when the instance policy sets desktop.evidence to "off"; at most 10 failed
// items of a node run carry it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IDataObject, NodeOperationError } from 'n8n-workflow';
import type { DesktopTaskInput } from 'n8n-rpa-engine';
import { DEMO_PASSWORD, DEMO_USER, FAKE_PNG, FakeRunner } from '../../engine/test/fake-runner.js';
import { MAX_EVIDENCE_ITEMS } from '../nodes/Playwright/evidence.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { APPROVER } from './fixtures.js';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { harness } from './harness.js';
import { STEP_VERIFY_DATA, stepSignature } from './step-keys.js';

const uia = (automationId: string, controlType = 'Edit') => ({ uia: { path: [{ controlType, automationId }] } });
const FAILS = {
  surface: 'desktop', name: 'erp-orders', version: 2, app: { exe: 'ErpDemo.exe' },
  steps: [
    { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
    { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
    { intent: 'Click Help', click: uia('btnHelp', 'Button'), timeoutMs: 300 },
  ],
};
/** When every approval here was made: one time for the file, so the same steps always get the same signature. */
const SIGNED_AT = new Date();
const VARIABLES = { values: [{ name: 'user', value: DEMO_USER }, { name: 'password', value: DEMO_PASSWORD }] };

function params(steps: unknown): Record<string, unknown> {
  // A key-pair approval for the harness's instance; desktop approvals bind no Site Login.
  const signature = stepSignature(steps, { approvedBy: APPROVER, at: SIGNED_AT });
  return {
    operation: 'runSteps', runsOn: 'desktop', steps, startUrl: '', requireSignedSteps: true, signature, approvedBy: APPROVER, aiRepair: false, goal: '',
    options: { saveTrace: 'never', variables: VARIABLES, timeout: 2000 },
  };
}
const details = (json: IDataObject) => json.details as IDataObject;

let runner: FakeRunner | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await runner?.close();
  runner = undefined;
});
const creds = () => ({ rpaDesktopRunnerApi: { ...runner!.endpoint }, rpaStepVerifyApi: STEP_VERIFY_DATA });
const methods = () => runner!.requests.map((q) => q.method);

describe('desktop failure evidence on the failed item', () => {
  it('with On Error continuing: binary screenshot (the runner\'s masked picture) and controls, details.evidence; no typed value in either', async () => {
    runner = await FakeRunner.start();
    const [data] = await executeRunSteps(harness({ params: params(FAILS), credentials: creds(), continueOnFail: true }), fakeEngine(() => scriptOk()));
    const item = data[0]!;
    expect(details(item.json)).toMatchObject({ code: 'drift_detected', evidence: 'picture', stepIntent: 'Click Help' });
    expect(details(item.json).noPicture).toBeUndefined();
    expect(item.binary?.screenshot).toMatchObject({ fileName: 'erp-orders-failure.png', mimeType: 'image/png', data: FAKE_PNG });
    expect(item.binary?.controls).toMatchObject({ fileName: 'erp-orders-controls.txt', mimeType: 'text/plain' });
    const controls = Buffer.from(String(item.binary!.controls!.data), 'base64').toString('utf8');
    expect(controls).toMatch(/^Window: "ERP Demo - Sign in"/);
    expect(controls).toContain('#txtUser value="[secret]"');
    expect(controls).not.toContain(DEMO_USER);
    expect(controls).not.toContain(DEMO_PASSWORD);
    expect(JSON.stringify(item.json)).not.toContain(DEMO_USER);
    // Through the masked look, never the runner's unmasked screenshot.
    expect(methods()).toContain('look');
    expect(methods()).not.toContain('screenshot');
  });

  it('when the node stops the workflow, n8n keeps no failed item: nothing is taken and the error says none was kept', async () => {
    runner = await FakeRunner.start();
    const error = await executeRunSteps(harness({ params: params(FAILS), credentials: creds() }), fakeEngine(() => scriptOk())).then(
      () => { throw new Error('expected the workflow to stop'); },
      (e: unknown) => e as NodeOperationError,
    );
    expect(error.context).toMatchObject({ code: 'drift_detected', evidence: 'not_kept' });
    expect(methods()).not.toContain('look');
    expect(methods()).not.toContain('screenshot');
  });

  it('desktop.evidence "off" in the instance policy: no evidence, nothing asked of the runner, and no field', async () => {
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, desktop: { evidence: 'off' } }));
    runner = await FakeRunner.start();
    const [data] = await executeRunSteps(harness({ params: params(FAILS), credentials: creds(), continueOnFail: true }), fakeEngine(() => scriptOk()));
    expect(details(data[0]!.json).code).toBe('drift_detected');
    expect(details(data[0]!.json).evidence).toBeUndefined();
    expect(data[0]!.binary).toBeUndefined();
    expect(methods()).not.toContain('look');
    const error = await executeRunSteps(harness({ params: params(FAILS), credentials: creds() }), fakeEngine(() => scriptOk())).then(
      () => { throw new Error('expected the workflow to stop'); },
      (e: unknown) => e as NodeOperationError,
    );
    expect(error.context.evidence).toBeUndefined();
  });

  it(`at most ${MAX_EVIDENCE_ITEMS} failed items of one node run carry it; the rest say limit`, async () => {
    const asked: DesktopTaskInput[] = [];
    const eng = {
      ...fakeEngine(() => scriptOk()),
      runDesktopTask: async (input: DesktopTaskInput) => {
        asked.push(input);
        return input.evidence === 'take'
          ? taskFail('drift_detected', 'Step 3 (Click Help): no element matched', { evidence: 'text', controls: 'Window: "W" (w.exe)', noPicture: 'a window title shows a value the run masks' })
          : taskFail('drift_detected', 'Step 3 (Click Help): no element matched', input.evidence ? { evidence: input.evidence } : {});
      },
    };
    const items = Array.from({ length: MAX_EVIDENCE_ITEMS + 2 }, () => ({ json: {} }));
    const [data] = await executeRunSteps(harness({ params: params(FAILS), items, credentials: { rpaDesktopRunnerApi: { url: 'wss://runner.example.com:8765', token: 'runner-token-0123456789abcdef', fingerprint: 'ab'.repeat(32) }, rpaStepVerifyApi: STEP_VERIFY_DATA }, continueOnFail: true }), eng);
    expect(asked.map((a) => a.evidence)).toEqual([...Array(MAX_EVIDENCE_ITEMS).fill('take'), 'limit', 'limit']);
    expect(data.map((d) => details(d.json).evidence)).toEqual([...Array(MAX_EVIDENCE_ITEMS).fill('text'), 'limit', 'limit']);
    expect(details(data[0]!.json).noPicture).toBe('a window title shows a value the run masks');
    expect(data[0]!.binary?.controls).toBeDefined();
    expect(data[0]!.binary?.screenshot).toBeUndefined();
    expect(data.at(-1)!.binary).toBeUndefined();
  });
});
