// The node runs on the Windows package of its own minor version and of the one before (docs/reference/compatibility.md,
// "The Windows package"). RELEASE_0_2_0 is what the 0.2.0 runner has (tag desktop-v0.2.0, RunnerService's dispatch and
// the params each method reads): a fake runner with only that runs plain bots and AI repair through the engine. An
// older runner, or one with another protocol, is refused before any run begins, with what to upgrade.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { probeRunner } from '../src/desktop/client.js';
import { OLDEST_RUNNER_VERSION, PROTOCOL_VERSION, runnerVersionTooOld } from '../src/desktop/protocol.js';
import { runDesktopTask, type DesktopTaskInput, type DesktopTaskResult } from '../src/desktop/task.js';
import { runnerOtherProtocol, runnerTooOld, runnerTooOldFor } from '../src/messages.js';
import { desktopProposal, signDesktopSteps } from '../src/proposal/desktop.js';
import { proposalDigest } from '../src/proposal/proposal.js';
import { signScript } from '../src/sign.js';
import type { DesktopLocator, DesktopScript } from '../src/types.js';
import { fakeModel, type FakeTurn } from './fake-model.js';
import { call, on, V2_TURNS } from './erp-v2-turns.js';
import { DEMO_PASSWORD, DEMO_USER, ERP_POLICY, FakeRunner, type FakeRunnerOptions } from './fake-runner.js';
import { EXPECTED, VARS as ERP_VARS } from './fixtures/erp-steps.js';

/** The 0.2.0 runner's methods, each with the params it reads (desktop-v0.2.0: RunnerService.Dispatch and each method). */
const RELEASE_0_2_0: Record<string, readonly string[]> = {
  hello: [],
  'run.begin': ['runId', 'leaseMs'],
  'run.heartbeat': ['runId'],
  'run.end': ['runId', 'reserveFor', 'reserveMs'],
  'app.launch': ['runId', 'app'],
  snapshot: ['runId', 'window', 'maxNodes', 'maxDepth'],
  isVisible: ['runId', 'target'],
  resolve: ['runId', 'target', 'timeoutMs'],
  act: ['runId', 'target', 'action', 'value', 'segments', 'write', 'mode', 'timeoutMs'],
  windows: ['runId'],
  'file.retrieve': ['runId', 'pattern', 'timeoutMs', 'maxBytes'],
  screenshot: ['runId'],
  look: ['runId', 'window', 'maxNodes', 'maxDepth', 'labelStart', 'mask', 'maxEdge'],
  'clipboard.read': ['runId'],
};
const AS_0_2_0: FakeRunnerOptions = { version: '0.2.0', release: RELEASE_0_2_0 };
/** The methods added to the runner since 0.2.0 (table.read: readTable steps). A 0.2.0 runner answers them -32601. */
const ADDED_SINCE_0_2_0 = ['table.read'];

const KEY = 'desktop-signing-key-0123456789abcdef';
const WHO = 'ops@example.com';
const uia = (automationId: string, controlType = 'Edit'): DesktopLocator => ({ uia: { path: [{ controlType, automationId }] } });
const inSaveAs = (automationId: string, controlType: string): DesktopLocator => ({ uia: { window: { title: 'Save As' }, path: [{ controlType, automationId }] } });
const doc = (steps: unknown[]) => ({ surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps });
/** A plain bot: launch, sign in, search, wait, read, export into {{$exportDir}}, return the file. */
const PLAIN = doc([
  { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
  { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
  { intent: 'Sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('txtSearch') } },
  { intent: 'Search for the customer', fill: { field: uia('txtSearch'), value: 'ACME' } },
  { intent: 'Run the search', click: uia('btnSearch', 'Button') },
  { intent: 'Wait for the first row', waitFor: { target: { uia: { path: [{ controlType: 'DataGrid', automationId: 'gridResults' }, { controlType: 'DataItem', index: 0 }] } } } },
  { intent: 'Read the count', read: { target: uia('lblCount', 'Text'), as: 'count' } },
  { intent: 'Open Export', click: uia('btnExport', 'Button') },
  { intent: 'Type the file name', fill: { field: inSaveAs('1001', 'Edit'), value: '{{$exportDir}}\\orders.csv' } },
  { intent: 'Save', click: inSaveAs('1', 'Button') },
  { intent: 'Return the CSV', expectFile: { pattern: '^orders\\.csv$', check: { columns: ['Order', 'Customer'], minRows: 2 } } },
]);
const VARS = { user: DEMO_USER, password: DEMO_PASSWORD };

let runner: FakeRunner | undefined;
afterEach(async () => {
  await runner?.close();
  runner = undefined;
});

const signed = (d: unknown) => ({ required: true, signature: signScript(d, KEY, { approvedBy: WHO }).signature, approvedBy: WHO, key: KEY });
async function runPlain(opts: FakeRunnerOptions): Promise<DesktopTaskResult> {
  runner = await FakeRunner.start(opts);
  return runDesktopTask({ script: PLAIN, trust: signed(PLAIN), runner: runner.endpoint, vars: VARS, defaultStepTimeoutMs: 2000 });
}

/** ERP Demo's v1 steps, signed with Save declared a write, signing in by a click (as the repair e2e test does). */
function signedErp(): { script: unknown; trust: DesktopTaskInput['trust'] } {
  const script: DesktopScript = structuredClone(EXPECTED);
  script.steps[3] = { intent: 'Click Sign in', click: { uia: { window: { exe: 'erpdemo.exe', title: 'ERP Demo - Sign in' }, path: [{ controlType: 'Button', automationId: 'btnSignIn', name: 'Sign in' }] } } };
  const p = desktopProposal(script);
  const s = signDesktopSteps({ proposal: p, key: KEY, approverId: WHO, reviewedDigest: proposalDigest(p), writeSteps: [16] });
  if (!s.ok) throw new Error(s.reasons.join('; '));
  return { script: JSON.parse(JSON.stringify(s.row.steps)) as unknown, trust: { required: true, signature: s.row.signature, approvedBy: WHO, key: KEY } };
}
/** ERP Demo v2 on a 0.2.0 runner: step 9 drifts and AI repair plays `turns`. */
async function runRepair(turns: FakeTurn[]): Promise<DesktopTaskResult> {
  runner = await FakeRunner.start({ ...AS_0_2_0, app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
  return runDesktopTask({
    ...signedErp(), runner: runner.endpoint, vars: ERP_VARS, secretVars: ['password'], defaultStepTimeoutMs: 400, budgetMs: 120_000,
    repair: { model: fakeModel(turns), goal: 'Export the line items of a company as a CSV file' },
  });
}

describe('the runner protocol has grown since 0.2.0 only by the methods listed', () => {
  // A method added to the runner answers -32601 on a 0.2 machine: the engine refuses a step set that needs it before
  // run.begin (needsRunner03 gets a line, the run fails as runner_unavailable, naming the side to upgrade), and the
  // compatibility page a row. Then RELEASE_0_2_0 stays as it is and ADDED_SINCE_0_2_0 grows.
  it('the runner in this checkout and the engine\'s protocol name the 0.2.0 runner\'s methods and the ones added since', () => {
    const service = readFileSync(new URL('../../../desktop/runner/src/Rpa.Runner.Core/RunnerService.cs', import.meta.url), 'utf8');
    const dispatched = [...service.matchAll(/^\s*"([a-zA-Z.]+)" => /gm)].map((m) => m[1]);
    expect(dispatched.sort()).toEqual([...Object.keys(RELEASE_0_2_0), ...ADDED_SINCE_0_2_0].sort());
    const protocol = readFileSync(new URL('../src/desktop/protocol.ts', import.meta.url), 'utf8');
    const block = protocol.slice(protocol.indexOf('export interface RunnerMethods {'), protocol.indexOf('export type RunnerMethod ='));
    const declared = [...block.matchAll(/^ {2}'?([a-zA-Z.]+)'?: \{/gm)].map((m) => m[1]);
    expect(declared.sort()).toEqual([...Object.keys(RELEASE_0_2_0), ...ADDED_SINCE_0_2_0].sort());
  });

  // A 0.2.0 runner answers table.read "method not found" only when the step runs, and ignores a condition key it does
  // not know (Model.cs ParseCond at desktop-v0.2.0): a step set that uses either never starts on it.
  const READ_ORDERS = { intent: 'Read every order', readTable: { target: uia('gridResults', 'DataGrid'), as: 'orders' } };
  const OPEN_ORDER = { intent: 'Open the order', doubleClick: { uia: { path: [{ controlType: 'DataGrid', automationId: 'gridResults' }, { row: { column: 'Order', equals: 'ORD-1001' } }] } } };
  for (const [what, step, kind] of [
    ['a readTable step', READ_ORDERS, 'a readTable step'],
    ['a row target', OPEN_ORDER, "a row target (a grid row named by a column's value)"],
  ] as const) {
    it(`${what} on a 0.2.0 runner is refused before run.begin, naming the step kind and the Windows package it needs; no step runs`, async () => {
      const d = doc([...PLAIN.steps.slice(0, 5), step]);
      runner = await FakeRunner.start(AS_0_2_0);
      const r = await runDesktopTask({ script: d, trust: signed(d), runner: runner.endpoint, vars: VARS, defaultStepTimeoutMs: 2000 });
      if (r.ok) throw new Error('expected a failure');
      expect({ code: r.code, message: r.message }).toEqual({ code: 'runner_unavailable', message: runnerTooOldFor(kind, '0.3.0') });
      expect(r.message).toContain('upgrade the Windows package on that machine');
      expect(r.log).toEqual([]);
      expect(runner.methods()).toEqual(['hello']);
    });
  }

  it('a 0.3.0 runner, or a pre-release of it, runs them', async () => {
    for (const version of ['0.3.0', '0.3.0-rc.1', '0.4.2']) {
      const d = doc([...PLAIN.steps.slice(0, 5), READ_ORDERS]);
      runner = await FakeRunner.start({ version });
      const r = await runDesktopTask({ script: d, trust: signed(d), runner: runner.endpoint, vars: VARS, defaultStepTimeoutMs: 2000 });
      expect(r.ok, version).toBe(true);
      await runner.close();
      runner = undefined;
    }
  });
});

describe('a 0.3 node on a 0.2.0 runner', () => {
  it('runs a plain desktop bot: launch, typing, clicks, a wait, a read, a file, run.end', async () => {
    const r = await runPlain(AS_0_2_0);
    if (!r.ok) throw new Error(`expected success, got ${r.code}: ${r.message}`);
    expect(r.log.map((e) => e.status)).toEqual(Array(11).fill('ok'));
    expect(r.outputs.map((o) => [o.as, o.text])).toEqual([['count', '2 results']]);
    expect(r.files.map((f) => f.fileName)).toEqual(['orders.csv']);
    const methods = runner!.methods();
    expect(methods.slice(0, 3)).toEqual(['hello', 'run.begin', 'app.launch']);
    expect(methods.at(-1)).toBe('run.end');
    expect(runner!.run).toBeUndefined();
  });

  it('runs AI repair and its proof: repair and probe acts, run.end with a reservation, all with 0.2.0\'s params', async () => {
    const r = await runRepair(V2_TURNS);
    if (!r.ok) throw new Error(`expected a repair, got ${r.code}: ${r.message}`);
    expect(r.lane).toBe('agent');
    const acts = runner!.requests.filter((q) => q.method === 'act').map((q) => q.params.mode ?? 'step');
    expect(new Set(acts)).toEqual(new Set(['step', 'repair', 'probe']));
    expect(runner!.requests.some((q) => q.method === 'run.end' && q.params.reserveFor !== undefined)).toBe(true);
  });

  it('AI repair checks the five languages\' words itself: a 0.2.0 runner reads only the English ones', async () => {
    const r = await runRepair([
      () => {
        runner!.addToWindow('ERP Demo - Line items', { controlType: 'TabItem', automationId: 'tabSave', name: 'Speichern' });
        runner!.addToWindow('ERP Demo - Line items', { controlType: 'MenuItem', name: 'Löschen' });
        return { name: 'look', args: {} };
      },
      on('select_item', 'TabItem', 'Speichern'),
      on('expand', 'MenuItem', 'Löschen'),
      call('give_up', { reason: 'only a save and a delete are left' }),
    ]);
    if (r.ok) throw new Error('expected a failure');
    expect(r.agentLog?.map((a) => [a.tool, a.ok])).toEqual([['look', true], ['select_item', false], ['expand', false], ['give_up', true]]);
    expect(r.agentLog?.[1]?.note).toMatch(/^refused: its name or id reads like a write .*Speichern.*, so AI repair does not select e\d+$/);
    expect(r.agentLog?.[2]?.note).toMatch(/^refused: its name or id reads like .*Löschen.*, so AI repair does not expand e\d+$/);
    const targets = runner!.requests.filter((q) => q.method === 'act').map((q) => JSON.stringify(q.params.target ?? {}));
    expect(targets.filter((t) => t.includes('Speichern') || t.includes('tabSave') || t.includes('Löschen'))).toEqual([]);
  });
});

describe('a runner the node does not run on is refused before any run begins', () => {
  it('a runner older than 0.2.0, or one without a version, is runner_unavailable and names the Windows package upgrade', async () => {
    for (const version of ['0.1.9', '0.0.0', '0.0.0-fake', 'dev', null]) {
      const r = await runPlain({ version });
      if (r.ok) throw new Error(`expected a refusal for ${version}`);
      expect({ code: r.code, message: r.message }).toEqual({ code: 'runner_unavailable', message: runnerTooOld(version ?? undefined, OLDEST_RUNNER_VERSION) });
      expect(r.message).toContain('upgrade the Windows package on that machine');
      expect(runner!.methods()).toEqual(['hello']);
      await runner!.close();
      runner = undefined;
    }
  });

  it('a runner with another protocol is runner_unavailable: a newer one names the node upgrade, an older one the Windows package', async () => {
    const newer = await runPlain({ protocol: PROTOCOL_VERSION + 1, version: '0.4.0' });
    if (newer.ok) throw new Error('expected a refusal');
    expect({ code: newer.code, message: newer.message }).toEqual({ code: 'runner_unavailable', message: runnerOtherProtocol(String(PROTOCOL_VERSION + 1), PROTOCOL_VERSION, true) });
    expect(newer.message).toContain('upgrade the RPA node (n8n-nodes-rpa) in n8n');
    expect(runner!.methods()).toEqual(['hello']);
    await runner!.close();
    const older = await runPlain({ protocol: 0 });
    if (older.ok) throw new Error('expected a refusal');
    expect({ code: older.code, message: older.message }).toEqual({ code: 'runner_unavailable', message: runnerOtherProtocol('0', PROTOCOL_VERSION, false) });
    expect(older.message).toContain('upgrade the Windows package on that machine');
  });

  it('the credential test (probeRunner) refuses the same runners with the same sentences, and closes', async () => {
    for (const [opts, message] of [
      [{ version: '0.1.0' }, runnerTooOld('0.1.0', OLDEST_RUNNER_VERSION)],
      [{ version: null }, runnerTooOld(undefined, OLDEST_RUNNER_VERSION)],
      [{ protocol: 2 }, runnerOtherProtocol('2', PROTOCOL_VERSION, true)],
    ] as const) {
      runner = await FakeRunner.start(opts);
      await expect(probeRunner(runner.endpoint)).rejects.toThrow(message);
      expect(runner.methods()).toEqual(['hello']);
      await runner.close();
      runner = undefined;
    }
    runner = await FakeRunner.start(AS_0_2_0);
    expect((await probeRunner(runner.endpoint)).runner.version).toBe('0.2.0');
  });

  it('reads a version as major.minor.patch: 0.2.0 and later run, a pre-release or build of 0.2.0 too', () => {
    for (const ok of ['0.2.0', '0.2.1', '0.3.0', '0.3.0-fake', '0.2.0-rc.1', '0.2.0+abc', '1.0.0', '0.10.0']) expect(runnerVersionTooOld(ok), ok).toBe(false);
    for (const old of ['0.1.9', '0.0.0', '0.1.99', '', '0.2', 'v0.2.0', '0.2.0 ', '00000000001.0.0', undefined, 2, null]) expect(runnerVersionTooOld(old), String(old)).toBe(true);
  });
});
