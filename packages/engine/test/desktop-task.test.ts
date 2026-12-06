import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { connectRunner } from '../src/desktop/client.js';
import { createDesktopSurface } from '../src/desktop/surface.js';
import {
  DEFAULT_LEASE_MS, defaultBusyWaitMs, notStartedAfterFailure, ONE_SESSION_NO_FILES, runDesktopSession, runDesktopTask, type DesktopSessionInput, type DesktopTaskInput, type DesktopTaskResult,
} from '../src/desktop/task.js';
import type { ControlClock, ControlEndpoint } from '../src/desktop/control-client.js';
import { FakeControl } from './fake-control.js';
import { CANCELLED } from '../src/lane/script-lane.js';
import { runTask } from '../src/lane/task.js';
import { DESKTOP_STEPS_NEED_RUNNER, RUNNER_BUSY, TRUST_KEY_NOT_ACCEPTED, UNSIGNED_REQUIRED, UNSIGNED_SECRET_VARIABLE, desktopNotInteractive } from '../src/messages.js';
import { createMasker } from '../src/secrets/mask.js';
import type { DesktopLocator } from '../src/types.js';
import { NoRunError } from '../src/desktop/protocol.js';
import { runBinaryTooLarge, runnerAppMissing, runnerAppNotAllowed, runnerTooOldFor, secretAppNotListed } from '../src/messages.js';
import { MAX_RUN_BINARY_BYTES } from '../src/steps/limits.js';
import { MAX_EXPECTED_FILE_BYTES } from '../src/steps/parse.js';
import { newRunState, runSteps, type StepContext } from '../src/steps/run.js';
import { DEMO_PASSWORD, DEMO_POLICY, DEMO_USER, FakeRunner, RUNNER_MAX_FILE_BYTES } from './fake-runner.js';
import { selfSignedCert } from './fake-runner-cert.js';
import { signedTrust } from './helpers.js';

const WHO = 'ops@example.com';
const uia = (automationId: string, controlType = 'Edit'): DesktopLocator => ({ uia: { path: [{ controlType, automationId }] } });
const inSaveAs = (automationId: string, controlType: string): DesktopLocator => ({ uia: { window: { title: 'Save As' }, path: [{ controlType, automationId }] } });
const VARS = { user: DEMO_USER, password: DEMO_PASSWORD, customer: 'ACME' };

const SIGN_IN = [
  { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
  { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
  { intent: 'Sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('txtSearch') } },
];
const doc = (steps: unknown[], more: Record<string, unknown> = {}) => ({ surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps, ...more });

/** The end-to-end step set: launch, sign in, search, read, export into {{$exportDir}}, return the CSV. */
const E2E = doc([
  ...SIGN_IN,
  // A literal search term: a value typed from a variable would be masked out of the reads (see the M8 test).
  { intent: 'Search for the customer', fill: { field: uia('txtSearch'), value: 'ACME' } },
  // Enter in the search box would be refused: the window holds a declared write control (btnPost), so keys without
  // write: true are limited to navigation keys.
  { intent: 'Run the search', click: uia('btnSearch', 'Button') },
  { intent: 'Wait for the first row', waitFor: { target: { uia: { path: [{ controlType: 'DataGrid', automationId: 'gridResults' }, { controlType: 'DataItem', index: 0 }] } } } },
  { intent: 'Read the count', read: { target: uia('lblCount', 'Text'), as: 'count' } },
  { intent: 'Read the grid', read: { target: uia('gridResults', 'DataGrid'), as: 'orders' } },
  { intent: 'Open Export', click: uia('btnExport', 'Button') },
  { intent: 'Type the file name', fill: { field: inSaveAs('1001', 'Edit'), value: '{{$exportDir}}\\orders.csv' } },
  { intent: 'Save', click: inSaveAs('1', 'Button') },
  { intent: 'Return the CSV', expectFile: { pattern: '^orders\\.csv$', check: { columns: ['Order', 'Customer'], minRows: 2 } } },
]);

let runner: FakeRunner | undefined;
afterEach(async () => {
  await runner?.close();
  runner = undefined;
});

const signed = (d: unknown) => signedTrust(d, {}, { approvedBy: WHO });
async function run(d: unknown, more: Partial<DesktopTaskInput> = {}, opts: ConstructorParameters<typeof FakeRunner>[0] = {}): Promise<DesktopTaskResult> {
  runner ??= await FakeRunner.start(opts);
  return runDesktopTask({ script: d, trust: signed(d), runner: runner.endpoint, vars: VARS, defaultStepTimeoutMs: 2000, ...more });
}
const failed = (r: DesktopTaskResult) => {
  if (r.ok) throw new Error('expected a failure');
  return r;
};
const succeeded = (r: DesktopTaskResult) => {
  if (!r.ok) throw new Error(`expected success, got ${r.code}: ${r.message}`);
  if (r.lane !== 'script') throw new Error('expected the script lane');
  return r;
};

describe('desktop task: end to end on the fake runner', () => {
  it('launches, signs in, searches, reads, exports into {{$exportDir}} and returns the CSV as the step\'s file', async () => {
    const r = succeeded(await run(E2E));
    expect(r.lane).toBe('script');
    expect(r).toMatchObject({ name: 'erp-orders', version: 1, rows: [], verified: false, confirmed: false, submitted: false, violations: [], blockedRequests: [] });
    expect(r.page).toEqual({ url: 'desktop://ErpDemo.exe/ERP Demo - Orders', title: 'ERP Demo - Orders', status: null });
    expect(r.log.map((e) => e.status)).toEqual(Array(12).fill('ok'));
    expect(r.outputs.map((o) => [o.index, o.verb, o.as, o.text])).toEqual([
      [6, 'read', 'count', '2 results'],
      [7, 'read', 'orders', 'ORD-1001\tACME\tOpen\t120.00\nORD-1002\tACME\tClosed\t75.50'],
    ]);
    expect(r.files).toHaveLength(1);
    const [file] = r.files;
    expect({ fileName: file.fileName, mimeType: file.mimeType, binaryName: file.binaryName, facts: file.facts }).toEqual({
      fileName: 'orders.csv', mimeType: 'text/csv', binaryName: 'file_11', facts: { columns: ['Order', 'Customer', 'Status', 'Amount'], rows: 2 },
    });
    expect(file.data.toString()).toBe('Order,Customer,Status,Amount\nORD-1001,ACME,Open,120.00\nORD-1002,ACME,Closed,75.50\n');
    expect(r.log[11].output).toEqual({ binary: 'file_11' });

    // The protocol, in order: hello, run.begin, app.launch, the steps, run.end.
    const methods = runner!.methods();
    expect(methods.slice(0, 3)).toEqual(['hello', 'run.begin', 'app.launch']);
    expect(methods.at(-1)).toBe('run.end');
    const runId = runner!.requests[1].params.runId;
    expect(runner!.requests.slice(2).every((q) => q.params.runId === runId)).toBe(true);
    // The export path goes as segments: the runner fills the marker; the text stays text.
    const saveAs = runner!.requests.find((q) => q.method === 'act' && (q.params.target as { path: { automationId?: string }[] }).path[0].automationId === '1001');
    expect(saveAs?.params).toMatchObject({ action: 'type', segments: [{ exportDir: true }, { text: '\\orders.csv' }], mode: 'step' });
    expect(saveAs?.params).not.toHaveProperty('write');
    // run.end released the runner and deleted the export directory.
    expect(runner!.run).toBeUndefined();
    expect(existsSync(runner!.lastExportDir!)).toBe(false);
    // No typed secret in the result (the file aside, which is the app's data).
    const { files: _files, ...rest } = r;
    expect(JSON.stringify(rest)).not.toContain(DEMO_PASSWORD);
  });

  it('a variable whose value reads {{$exportDir}} stays literal text', async () => {
    const d = doc([{ intent: 'Type', fill: { field: uia('txtUser'), value: 'x{{var.user}}{{$exportDir}}' } }]);
    succeeded(await run(d, { vars: { user: '{{$exportDir}}' } }));
    const act = runner!.requests.find((q) => q.method === 'act');
    expect(act?.params.segments).toEqual([{ text: 'x{{$exportDir}}' }, { exportDir: true }]);
  });
});

describe('desktop task: each handler', () => {
  it('select, check (on and off), key, read and waitFor drive the app', async () => {
    const search = (n: number) => ({ intent: `Search ${n}`, click: uia('btnSearch', 'Button') });
    const count = (as: string) => ({ intent: `Read ${as}`, read: { target: uia('lblCount', 'Text'), as } });
    const d = doc([
      ...SIGN_IN,
      { intent: 'Status Closed', select: { field: uia('cmbStatus', 'ComboBox'), option: 'Closed' } },
      search(1), count('closed'),
      { intent: 'Open only', check: { field: uia('chkOpenOnly', 'CheckBox') } },
      search(2), count('closedOpen'),
      { intent: 'Not open only', check: { field: uia('chkOpenOnly', 'CheckBox'), checked: false } },
      { intent: 'Search by key', key: { key: 'Enter', target: uia('txtSearch') }, write: true },
      count('again'),
      { intent: 'Sign-in button gone', waitFor: { target: uia('btnSignIn', 'Button'), state: 'hidden' } },
    ]);
    const r = succeeded(await run(d));
    expect(Object.fromEntries(r.outputs.map((o) => [o.as, o.text]))).toEqual({ closed: '1 results', closedOpen: '0 results', again: '1 results' });
    const acts = runner!.requests.filter((q) => q.method === 'act').map((q) => [q.params.action, q.params.value ?? null]);
    expect(acts).toContainEqual(['select', 'Closed']);
    expect(acts).toContainEqual(['check', null]);
    expect(acts).toContainEqual(['uncheck', null]);
    expect(acts).toContainEqual(['key', 'Enter']);
    // Each acting step resolves first (the log keeps the candidate), then acts.
    expect(r.log.find((e) => e.intent === 'Status Closed')?.candidate).toBe(0);
  });

  it('a fallback that matches is used and logged as its candidate number; when and optional skip', async () => {
    const d = doc([
      { intent: 'Type via fallback', fill: { field: { ...uia('txtUserOld'), fallbacks: [uia('txtUser')] }, value: 'someone' } },
      { intent: 'Only on the main window', click: uia('btnSearch', 'Button'), when: { visible: uia('txtSearch') } },
      { intent: 'Optional and missing', click: uia('btnHelp', 'Button'), optional: true, timeoutMs: 300 },
    ]);
    const r = succeeded(await run(d));
    expect(r.log.map((e) => [e.status, e.candidate ?? null, e.note ?? null])).toEqual([
      ['ok', 1, null],
      ['skipped', null, 'condition not met'],
      ['skipped', null, 'no element matched Button #btnHelp in window "ERP Demo - Sign in"'],
    ]);
  });

  it('expectFile fails as incomplete when the app saved outside the export directory', async () => {
    const d = doc([
      ...SIGN_IN,
      { intent: 'Open Export', click: uia('btnExport', 'Button') },
      { intent: 'Type the file name', fill: { field: inSaveAs('1001', 'Edit'), value: 'C:\\Users\\bot\\orders.csv' } },
      { intent: 'Save', click: inSaveAs('1', 'Button') },
      { intent: 'Return the CSV', expectFile: { pattern: '^orders\\.csv$' }, timeoutMs: 300 },
    ]);
    const r = failed(await run(d));
    expect({ code: r.code, message: r.message, index: r.failure?.index }).toEqual({
      code: 'incomplete', message: 'Step 7 (Return the CSV): no file matching the pattern in the export directory', index: 6,
    });
  });

  it('the surface snapshot maps runner nodes to refs and never shows a password value', async () => {
    runner = await FakeRunner.start();
    const client = await connectRunner(runner.endpoint);
    await client.call('run.begin', { runId: 'snap', leaseMs: 5000 });
    await client.call('app.launch', { runId: 'snap', app: { exe: 'ErpDemo.exe' } });
    const surface = createDesktopSurface(client, 'snap', { exe: 'ErpDemo.exe' });
    await surface.rpc('act', { target: { path: [{ automationId: 'txtUser' }] }, action: 'type', segments: [{ text: 'someone' }], timeoutMs: 1000 });
    await surface.rpc('act', { target: { path: [{ automationId: 'txtPassword' }] }, action: 'type', segments: [{ text: DEMO_PASSWORD }], timeoutMs: 1000 });
    const snap = await surface.snapshot(createMasker([]), { refStart: 5 });
    expect(snap.url).toBe('desktop://ErpDemo.exe/ERP Demo - Sign in');
    expect(snap.elements.map((e) => [e.ref, e.role, e.name, e.value ?? null, e.valueHidden ?? null])).toEqual([
      ['e5', 'Window', 'ERP Demo - Sign in', null, null],
      ['e6', 'Edit', 'User name', 'someone', null],
      ['e7', 'Edit', 'Password', null, true],
      ['e8', 'Button', 'Sign in', null, null],
    ]);
    expect(snap.nextRef).toBe(9);
    expect(surface.refs.get('e7')).toBe('r2');
    expect(JSON.stringify(snap)).not.toContain(DEMO_PASSWORD);
    expect(snap.text).toBe('Window "ERP Demo - Sign in"\n  Edit "User name"\n  Edit "Password"\n  Button "Sign in"');
    expect(await surface.isVisible({ uia: { path: [{ automationId: 'btnSignIn' }] } } as never)).toBe(true);
    await client.call('run.end', { runId: 'snap' });
    await client.close();
  });
});

describe('desktop task: calls the runner takes as the real one does', () => {
  /** A surface and step context on a run of its own, as runDesktopTask builds them. */
  async function onRun(runId: string) {
    runner ??= await FakeRunner.start();
    const client = await connectRunner(runner.endpoint);
    await client.call('run.begin', { runId, leaseMs: 5000 });
    await client.call('app.launch', { runId, app: { exe: 'ErpDemo.exe' } });
    const surface = createDesktopSurface(client, runId, { exe: 'ErpDemo.exe' });
    const ctx: StepContext = {
      page: undefined as never, surface, script: doc([]) as never, policy: { startUrl: 'about:blank', navHosts: [], subresourceHosts: [], login: [], allowedSubmits: [] },
      vars: {}, masker: createMasker([]), defaultTimeoutMs: 1000, violations: [],
    };
    surface.trackStep(() => ctx.stepIndex);
    return { client, surface, ctx };
  }

  it('refreshWindow asks for the smallest valid snapshot and reads the window title', async () => {
    const { client, surface } = await onRun('title');
    await surface.refreshWindow();
    expect(surface.windowTitle()).toBe('ERP Demo - Sign in');
    expect(runner!.requests.at(-1)).toEqual({ method: 'snapshot', params: { runId: 'title', maxNodes: 1, maxDepth: 1 } });
    // The runner refuses maxDepth 0 (it takes 1 to 100), as the real one does.
    await expect(client.call('snapshot', { runId: 'title', maxNodes: 1, maxDepth: 0 })).rejects.toThrow('invalid params: maxDepth must be between 1 and 100');
    // No window left keeps the last title; any other runner error is thrown, not swallowed.
    runner!.lastApp!.windows = [];
    await surface.refreshWindow();
    expect(surface.windowTitle()).toBe('ERP Demo - Sign in');
    await client.call('run.end', { runId: 'title' });
    await expect(surface.refreshWindow()).rejects.toBeInstanceOf(NoRunError);
    await client.close();
  });

  it('expectFile with no binary room left fails with the run limit and never asks the runner for 0 bytes', async () => {
    const { client, ctx } = await onRun('room');
    const state = newRunState();
    // The run already holds its whole binary allowance (a stand-in buffer: only its length counts).
    state.downloads.push({ fileName: 'big.bin', mimeType: 'application/octet-stream', data: { length: MAX_RUN_BINARY_BYTES } as Buffer, binaryName: 'file_0' });
    const res = await runSteps(ctx, [{ intent: 'Return the CSV', expectFile: { pattern: '^orders\\.csv$' } }] as never, state);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.failure.message).toBe(runBinaryTooLarge(MAX_RUN_BINARY_BYTES + 1));
    expect(runner!.methods()).not.toContain('file.retrieve');
    // The runner refuses maxBytes 0, as the real one does.
    await expect(client.call('file.retrieve', { runId: 'room', pattern: 'x', timeoutMs: 100, maxBytes: 0 })).rejects.toThrow(/invalid params: maxBytes must be between 1 and/);
    await client.call('run.end', { runId: 'room' });
    await client.close();
  });

  it('file.retrieve asks for at most the room left, and the runner caps it at its policy', async () => {
    runner = await FakeRunner.start({ policy: { ...DEMO_POLICY, maxFileBytes: 64 } });
    const r = failed(await run(E2E));
    expect({ code: r.code, message: r.message }).toEqual({
      code: 'policy_violation', message: 'Step 12 (Return the CSV): the matching file is 82 bytes, over the limit of 64 bytes',
    });
    const asked = runner.requests.find((q) => q.method === 'file.retrieve');
    expect(asked?.params.maxBytes).toBe(MAX_EXPECTED_FILE_BYTES);
    expect(MAX_EXPECTED_FILE_BYTES).toBe(RUNNER_MAX_FILE_BYTES);
  });
});

describe('desktop task: refusals and runner errors', () => {
  it('runner_busy: fails as busy at once with busyWaitMs 0, and waits for the lock otherwise', async () => {
    runner = await FakeRunner.start();
    runner.holdLock();
    const r = failed(await run(doc(SIGN_IN), { busyWaitMs: 0 }));
    expect({ code: r.code, message: r.message }).toEqual({ code: 'busy', message: RUNNER_BUSY });
    expect(runner.methods().filter((m) => m === 'app.launch')).toEqual([]);
    setTimeout(() => { clearTimeout(runner!.run!.timer); runner!.run = undefined; }, 1200);
    succeeded(await run(doc(SIGN_IN), { busyWaitMs: 5000 }));
  });

  it('the default busy wait outlasts the lease, so a run left by a stopped n8n frees the runner in time', async () => {
    expect(defaultBusyWaitMs(DEFAULT_LEASE_MS)).toBe(DEFAULT_LEASE_MS + 15_000);
    expect(defaultBusyWaitMs(60_000)).toBe(75_000);
    // The stopped n8n's run had this run's lease; without busyWaitMs this run waits it out.
    runner = await FakeRunner.start();
    runner.holdLock(5000);
    const t0 = Date.now();
    succeeded(await run(doc(SIGN_IN), { leaseMs: 5000 }));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4500);
    expect(runner.expiredRuns).toEqual(['someone-else']);
  }, 15_000);

  it('not_found names the target and the window title; not_unique gives the count', async () => {
    const missing = failed(await run(doc([{ intent: 'Click Help', click: uia('btnHelp', 'Button'), timeoutMs: 300 }])));
    expect({ code: missing.code, message: missing.message }).toEqual({
      code: 'drift_detected', message: 'Step 1 (Click Help): no element matched Button #btnHelp in window "ERP Demo - Sign in"',
    });
    const twice = failed(await run(doc([{ intent: 'Type somewhere', fill: { field: { uia: { path: [{ controlType: 'Edit' }] } }, value: 'x' }, timeoutMs: 300 }])));
    expect({ code: twice.code, message: twice.message }).toEqual({ code: 'drift_detected', message: 'Step 1 (Type somewhere): Edit matches 2 elements' });
    const expectFails = failed(await run(doc([{ intent: 'Sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('txtSearch') }, timeoutMs: 300 }])));
    expect({ code: expectFails.code, message: expectFails.message }).toEqual({ code: 'drift_detected', message: 'Step 1 (Sign in): expected UI Automation Edit #txtSearch to be visible within 0.3 s' });
  });

  it('a locator that matches several elements, a disabled element and a copy of the app the run did not start: the step, then the runner\'s own words without their code', async () => {
    // Copies of what desktop/runner sends (RpcErrors.NotUnique, RetryableActionException.Disabled, WindowScope.RunWindows).
    const notUnique = 'found 2 buttons named "Copy". Add what tells them apart to the step\'s target: the window, a parent with an automationId, '
      + 'or a condition such as automationId or className. Target: {controlType="Button", name="Copy"}';
    const disabled = 'found the button with the id "btnSignIn" disabled. If a person can click it, target an enabled element inside it, or use key steps (Tab, Space). '
      + 'Target: {controlType="Button", automationId="btnSignIn"}';
    const otherCopy = 'found its window in a copy of ErpDemo.exe that this run did not start (most often one left open before the run). '
      + 'Close that copy on the runner machine (or end its process), then run again. Window: {title="ERP Demo - Sign in"}';
    runner = await FakeRunner.start();
    const click = doc([{ intent: 'Wait', waitFor: { target: uia('txtUser') }, optional: true, timeoutMs: 300 }, { intent: 'Click Copy', click: uia('btnSignIn', 'Button') }]);
    const cases: [string, number, string, string, string][] = [
      ['resolve', -32005, `not_unique: ${notUnique}`, 'drift_detected', `Step 2 (Click Copy): ${notUnique}`],
      ['act', -32007, `timeout: ${disabled}`, 'drift_detected', `Step 2 (Click Copy): ${disabled}`],
      ['resolve', -32003, `policy_refused: ${otherCopy}`, 'policy_violation', `Step 2 (Click Copy): ${otherCopy}`],
    ];
    for (const [method, code, message, shown, text] of cases) {
      runner.errorFor = { [method]: { code, message } };
      const r = failed(await run(click));
      expect({ code: r.code, message: r.message }).toEqual({ code: shown, message: text });
      // The step log keeps the runner's own words, code included.
      expect(r.log?.at(-1)?.note).toBe(message);
    }
    // Any other runner text comes through the same way; a text without a known code keeps all its words.
    runner.errorFor = { resolve: { code: -32005, message: 'not_unique: 3 matches' } };
    expect(failed(await run(click)).message).toBe('Step 2 (Click Copy): 3 matches');
    runner.errorFor = { resolve: { code: -32005, message: 'unknown: 3 matches' } };
    expect(failed(await run(click)).message).toBe('Step 2 (Click Copy): unknown: 3 matches');
  });

  it('policy_refused: a declared write control or a gated key without the write flag; with a signed write: true it runs', async () => {
    const post = (write: boolean) => doc([...SIGN_IN, { intent: 'Post', click: uia('btnPost', 'Button'), ...(write ? { write: true } : {}) }]);
    const refused = failed(await run(post(false)));
    expect({ code: refused.code, message: refused.message, submitted: refused.submitted }).toEqual({
      code: 'policy_violation', message: 'Step 4 (Post): Button #btnPost is a declared write control: the step must be a declared write', submitted: undefined,
    });
    expect(runner!.lastApp?.posted).toBe(0);
    const ok = succeeded(await run(post(true)));
    expect(ok.submitted).toBe(true);
    expect(runner!.lastApp?.posted).toBe(1);
    expect(runner!.requests.filter((q) => q.method === 'act' && q.params.write === true)).toHaveLength(1);
    const key = failed(await run(doc([...SIGN_IN, { intent: 'Save shortcut', key: { key: 'Ctrl+S' } }])));
    expect({ code: key.code, message: key.message }).toEqual({ code: 'policy_violation', message: 'Step 4 (Save shortcut): the gated key Ctrl+S needs write: true' });
    succeeded(await run(doc([...SIGN_IN, { intent: 'Save shortcut', key: { key: 'Ctrl+S' }, write: true }])));
    // A gated key with extra modifiers is gated too (apps often ignore them), as on the runner.
    const extra = failed(await run(doc([...SIGN_IN, { intent: 'Save shortcut', key: { key: 'Ctrl+Shift+S' } }])));
    expect(extra.message).toBe('Step 4 (Save shortcut): the gated key Ctrl+Shift+S needs write: true');
  });

  it('while a window holds a declared write control, keys without write: true are navigation keys only, as on the runner', async () => {
    // The sign-in window holds no write control: Enter signs in.
    const enter = { intent: 'Press Enter', key: { key: 'Enter', target: uia('txtSearch') } };
    const tab = { intent: 'Press Tab', key: { key: 'Tab', target: uia('txtSearch') } };
    const refused = failed(await run(doc([...SIGN_IN, enter])));
    expect({ code: refused.code, message: refused.message }).toEqual({
      code: 'policy_violation',
      message: 'Step 4 (Press Enter): the key Enter could reach a declared write control of this run and needs write: true (only Tab, arrows, Home, End, PageUp, PageDown and Escape do not)',
    });
    succeeded(await run(doc([...SIGN_IN, tab, { ...enter, write: true }])));
    // Without a target the key goes to the focused element, under the same rule.
    const focused = failed(await run(doc([...SIGN_IN, { intent: 'Press F5', key: { key: 'F5' } }])));
    expect(focused.message).toMatch(/^Step 4 \(Press F5\): the key F5 could reach a declared write control/);
  });

  it('an allowed app whose executable is missing is an installation problem (runner_unavailable), never drift', async () => {
    const r = failed(await run(doc(SIGN_IN), {}, { appMissing: true }));
    expect({ code: r.code, message: r.message }).toEqual({ code: 'runner_unavailable', message: runnerAppMissing('ErpDemo.exe') });
    expect(runner!.run).toBeUndefined();
  });

  it('a control that cannot take the action (the driver\'s invalid params) is drift, not incomplete', async () => {
    const typeIntoButton = failed(await run(doc([{ intent: 'Type into Sign in', fill: { field: uia('btnSignIn', 'Button'), value: 'x' } }])));
    expect({ code: typeIntoButton.code, message: typeIntoButton.message }).toEqual({
      code: 'drift_detected', message: 'Step 1 (Type into Sign in): the element does not take typed text',
    });
    const checkAnEdit = failed(await run(doc([{ intent: 'Tick the user name', check: { field: uia('txtUser') } }])));
    expect({ code: checkAnEdit.code, message: checkAnEdit.message }).toEqual({
      code: 'drift_detected', message: 'Step 1 (Tick the user name): the element cannot be checked or unchecked',
    });
  });

  it('read outputs (Data values and the log) are masked for the values the run typed from variables, as messages are', async () => {
    const d = doc([
      { intent: 'Type the user name', fill: { field: uia('txtUser'), value: 'id:{{var.user}}' } },
      { intent: 'Type a literal into the password', fill: { field: uia('txtPassword'), value: 'literal-text' } },
      { intent: 'Read the user name back', read: { target: uia('txtUser'), as: 'user' } },
      { intent: 'Read the button', read: { target: uia('btnSignIn', 'Button'), as: 'button' } },
    ]);
    const r = succeeded(await run(d));
    expect(r.outputs.map((o) => [o.as, o.text])).toEqual([['user', 'id:[secret]'], ['button', 'Sign in']]);
    expect(r.log[2].output).toEqual({ text: 'id:[secret]' });
    expect(JSON.stringify(r)).not.toContain(DEMO_USER);
    // A failed run's log is masked the same way.
    const f = failed(await run(doc([...d.steps as unknown[], { intent: 'Missing', click: uia('nothing', 'Button'), timeoutMs: 300 }])));
    expect(f.log[2].output).toEqual({ text: 'id:[secret]' });
    expect(JSON.stringify(f)).not.toContain(DEMO_USER);
  });

  it('secret variables: signed steps type one; it is masked everywhere, from the first step on, and refused anywhere else', async () => {
    const typedTexts = () => runner!.requests.filter((q) => q.method === 'act').flatMap((q) => ((q.params.segments ?? []) as { text?: string }[]).map((x) => x.text ?? ''));
    // Typed by a fill whose value is exactly the one template, and read back: the read shows [secret].
    const d = doc([...SIGN_IN, { intent: 'Read the title', read: { target: uia('lblCount', 'Text'), as: 'count' } }]);
    const r = succeeded(await run(d, { secretVars: ['password', 'user'] }));
    expect(typedTexts()).toEqual([DEMO_USER, DEMO_PASSWORD]);
    expect(JSON.stringify(r)).not.toContain(DEMO_PASSWORD);
    expect(JSON.stringify(r)).not.toContain(DEMO_USER);
    // A secret variable no step types is still masked: a runner message that quotes it shows [secret].
    const echo = failed(await run(doc([{ intent: 'Open it', click: uia('Pin-4711', 'Button'), timeoutMs: 300 }]), { vars: { ...VARS, pin: 'Pin-4711' }, secretVars: ['pin'] }));
    expect(echo.message).toContain('Button #[secret]');
    expect(JSON.stringify(echo)).not.toContain('Pin-4711');
    // With text around it or in a select option it is refused before anything is sent (desktop steps have no variable conditions).
    const uses = [
      { intent: 'Type the user name', fill: { field: uia('txtUser'), value: 'id:{{var.user}}' } },
      { intent: 'Status', select: { field: uia('cmbStatus', 'ComboBox'), option: '{{var.user}}' } },
    ];
    for (const step of uses) {
      runner!.requests.length = 0;
      const f = failed(await run(doc([step]), { secretVars: ['user'] }));
      expect(f.message, step.intent).toContain('an input value contains a credential secret');
      expect(JSON.stringify(f)).not.toContain(DEMO_USER);
      expect(runner!.requests.filter((q) => q.method === 'act')).toEqual([]);
    }
  });

  it('a choose step whose run variable is empty says so at once, before any wait, and sends nothing', async () => {
    runner = await FakeRunner.start();
    const step = { intent: 'Choose {{var.company_code}} in Company code', select: { field: uia('cmbStatus', 'ComboBox'), option: '{{var.company_code}}' } };
    const f = failed(await run(doc([step]), { vars: { ...VARS, company_code: '' } }));
    expect(f.message).toBe('Step 1 (Choose {{var.company_code}} in Company code): the run variable "company_code" is empty, so there is no item to choose: give it a value in Options → Variables of the RPA node');
    expect(runner!.requests.filter((q) => q.method === 'act')).toEqual([]);
  });

  it('secret variables: unsigned steps cannot type one (policy_violation), and nothing is typed', async () => {
    const d = doc(SIGN_IN);
    const f = failed(await run(d, { trust: { required: false }, secretVars: ['password'] }));
    expect({ code: f.code, message: f.message }).toEqual({ code: 'policy_violation', message: `Step 2 (Type the password): ${UNSIGNED_SECRET_VARIABLE}` });
    const typed = runner!.requests.filter((q) => q.method === 'act').map((q) => JSON.stringify(q.params));
    expect(typed.join()).not.toContain(DEMO_PASSWORD);
    expect(JSON.stringify(f)).not.toContain(DEMO_PASSWORD);
  });

  it('May Be Typed Into: an app the list does not name is refused before the runner is reached; a listed one runs; no list is as before', async () => {
    const d = doc(SIGN_IN);
    const refused = failed(await run(d, { secretVars: ['password'], secretTargets: { apps: ['Other.exe'], hosts: ['erp.example.com'] } }));
    expect({ code: refused.code, message: refused.message }).toEqual({ code: 'policy_violation', message: secretAppNotListed('ErpDemo.exe') });
    expect(runner!.tcpConnections).toBe(0);
    expect(JSON.stringify(refused)).not.toContain(DEMO_PASSWORD);
    // Hosts are for browser steps: a list with no app refuses every app.
    expect(failed(await run(d, { secretVars: ['password'], secretTargets: { apps: [], hosts: ['erp.example.com'] } })).code).toBe('policy_violation');
    expect(runner!.tcpConnections).toBe(0);
    // Listed (compared without case, by file name), or no list at all: the run types the password as before.
    succeeded(await run(d, { secretVars: ['password'], secretTargets: { apps: ['erpdemo.EXE'], hosts: [] } }));
    succeeded(await run(d, { secretVars: ['password'] }));
  });

  it('an app outside the runner policy is refused at launch', async () => {
    const r = failed(await run(doc(SIGN_IN, { app: { exe: 'C:\\Windows\\notepad.exe' } })));
    expect({ code: r.code, message: r.message }).toEqual({ code: 'policy_violation', message: runnerAppNotAllowed('notepad.exe') });
    expect(r.message).toContain('policy apply followed by the path of the recording\'s .policy-change.json file');
    expect(runner!.run).toBeUndefined();
  });

  it('typed values never appear in errors or logs, even from a runner that echoes them', async () => {
    const d = doc([
      { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
      { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
      { intent: 'Sign in', click: uia('btnSignIn', 'Button') },
      { intent: 'Open search', click: uia('txtSearch'), timeoutMs: 300 },
    ]);
    const r = failed(await run(d, { vars: { ...VARS, password: 'Wrong-pw-77' } }, { echoTypedInErrors: true }));
    expect(r.code).toBe('drift_detected');
    expect(r.message).toBe('Step 4 (Open search): no element matched Edit #txtSearch in window "ERP Demo - Sign in" (last typed: [secret])');
    const json = JSON.stringify(r);
    expect(json).not.toContain('Wrong-pw-77');
    expect(json).not.toContain(DEMO_USER);
    expect(runner!.lastApp?.signInFailures).toBe(1);
  });

  it('a locked or non-interactive desktop is runner_unavailable before any run begins', async () => {
    const locked = failed(await run(doc(SIGN_IN), {}, { session: { interactive: true, locked: true } }));
    expect({ code: locked.code, message: locked.message }).toEqual({ code: 'runner_unavailable', message: desktopNotInteractive(true) });
    expect(runner!.methods()).toEqual(['hello']);
  });

  it('a wrong fingerprint is runner_unavailable and the runner sees nothing', async () => {
    runner = await FakeRunner.start();
    const r = failed(await run(doc(SIGN_IN), { runner: { ...runner.endpoint, fingerprint: selfSignedCert().fingerprint } }));
    expect(r.code).toBe('runner_unavailable');
    expect(r.message).toMatch(/presented a certificate with fingerprint .* Nothing was sent\.$/);
    expect(r.configError).toBeUndefined();
    expect(runner.requests).toEqual([]);
    const bad = failed(await run(doc(SIGN_IN), { runner: { ...runner.endpoint, url: 'ws://127.0.0.1:1' } }));
    expect({ code: bad.code, configError: bad.configError }).toEqual({ code: 'runner_unavailable', configError: true });
  });

  it('the trust gate runs before anything connects', async () => {
    runner = await FakeRunner.start();
    const unsigned = failed(await runDesktopTask({ script: E2E, trust: { required: true }, runner: runner.endpoint }));
    expect({ code: unsigned.code, message: unsigned.message }).toEqual({ code: 'script_untrusted', message: UNSIGNED_REQUIRED });
    const tampered = failed(await runDesktopTask({ script: { ...E2E, app: { exe: 'Other.exe' } }, trust: signed(E2E), runner: runner.endpoint }));
    expect(tampered.code).toBe('script_untrusted');
    // A trust input with a shared key, from an untyped caller: a configuration error that never names the key.
    const keyed = failed(await runDesktopTask({ script: E2E, trust: { ...signed(E2E), key: 'a-shared-key-of-at-least-32-characters' } as never, runner: runner.endpoint }));
    expect({ code: keyed.code, message: keyed.message, configError: keyed.configError }).toEqual({ code: 'script_untrusted', message: TRUST_KEY_NOT_ACCEPTED, configError: true });
    expect(JSON.stringify(keyed)).not.toContain('a-shared-key-of-at-least-32-characters');
    const browserDoc = { name: 'x', version: 1, startUrl: 'https://example.com/', steps: [{ intent: 'x', click: { role: 'button', name: 'Go' } }] };
    const browser = failed(await runDesktopTask({ script: browserDoc, trust: { required: false }, runner: runner.endpoint }));
    expect(browser.code).toBe('policy_violation');
    expect(runner.tcpConnections).toBe(0);
  });

  it('the run budget and cancellation end the run and free the runner', async () => {
    const slow = doc([{ intent: 'Wait forever', waitFor: { target: uia('neverThere') }, timeoutMs: 60_000 }]);
    const r = failed(await run(slow, { budgetMs: 1000 }));
    expect({ code: r.code, message: r.message }).toEqual({ code: 'incomplete', message: 'run budget of 1000 ms ran out at "Wait forever"' });
    await new Promise((res) => setTimeout(res, 200));
    expect(runner!.run).toBeUndefined();
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 300);
    const c = failed(await run(slow, { signal: abort.signal }));
    expect({ code: c.code, message: c.message }).toEqual({ code: 'incomplete', message: CANCELLED });
  });
});

describe('the browser lane next to desktop step sets', () => {
  it('runTask refuses a desktop step set before any browser opens', async () => {
    const r = await runTask({
      script: E2E, trust: { required: false },
      policy: { startUrl: 'https://example.com/', navHosts: ['example.com'], subresourceHosts: [], login: [], allowedSubmits: [] },
      endpoint: { mode: 'playwright', wsUrl: 'ws://127.0.0.1:1/' },
    });
    expect(r).toMatchObject({ ok: false, code: 'policy_violation', message: `invalid steps: ${DESKTOP_STEPS_NEED_RUNNER}` });
  });
});

describe('desktop task: review follow-ups', () => {
  it('a run the runner dropped mid-step says its lease ran out', async () => {
    runner = await FakeRunner.start();
    setTimeout(() => runner!.expireRun(), 400);
    const r = failed(await run(doc([{ intent: 'Wait', waitFor: { target: uia('neverThere') }, timeoutMs: 5000 }])));
    expect({ code: r.code, message: r.message }).toEqual({
      code: 'runner_unavailable', message: 'Step 1 (Wait): no active run with this runId (the runner no longer has this run: its lease ran out or the runner restarted)',
    });
  });
});

describe('One Session for All Items', () => {
  /** Each item tries to sign in with its own values and reads the answer: the sign-in window stays, so every item can run. */
  const TRY = doc([
    { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
    { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
    { intent: 'Try to sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('lblError', 'Text') } },
    { intent: 'Read the answer', read: { target: uia('lblError', 'Text'), as: 'answer' } },
  ]);
  const ITEMS = [{ user: 'alice-one', password: 'Wrong-pass-1' }, { user: 'bob-two', password: 'Wrong-pass-2' }, { user: 'carol-three', password: 'Wrong-pass-3' }];
  const RIGHT = { user: DEMO_USER, password: DEMO_PASSWORD };
  const session = (d: unknown, items: Record<string, string>[], more: Partial<DesktopSessionInput> = {}) =>
    runDesktopSession({ script: d, trust: signed(d), runner: runner!.endpoint, items, defaultStepTimeoutMs: 2000, ...more });
  /** The text of every value typed, in order. */
  const typed = (r: FakeRunner) => r.requests.filter((q) => q.method === 'act').flatMap((q) => ((q.params.segments ?? []) as { text?: string }[]).flatMap((x) => (x.text ? [x.text] : [])));
  const count = (r: FakeRunner, method: string) => r.methods().filter((m) => m === method).length;
  type Answer = (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** Runs `before` as the runner receives a call, then answers it as the runner would. */
  const beforeAnswer = (r: FakeRunner, before: (method: string, params: Record<string, unknown>) => void | Promise<void>) => {
    const fake = r as unknown as { answer: Answer };
    const answer = fake.answer.bind(fake);
    fake.answer = async (m, params) => {
      await before(m, params);
      return answer(m, params);
    };
  };
  const typesText = (params: Record<string, unknown>, text: string) => ((params.segments ?? []) as { text?: string }[]).some((x) => x.text === text);

  it('three items, one session: one sign-in to the machine, one run, the app launched once, the steps once per item with its values', async () => {
    runner = await FakeRunner.start();
    const rs = await session(TRY, ITEMS);
    expect(rs.map((r) => succeeded(r).outputs.map((o) => [o.as, o.text]))).toEqual([[['answer', 'Wrong user name or password']], [['answer', 'Wrong user name or password']], [['answer', 'Wrong user name or password']]]);
    expect(['hello', 'run.begin', 'app.launch', 'run.end'].map((m) => count(runner!, m))).toEqual([1, 1, 1, 1]);
    expect(runner.tcpConnections).toBe(1);
    expect(typed(runner)).toEqual(['alice-one', 'Wrong-pass-1', 'bob-two', 'Wrong-pass-2', 'carol-three', 'Wrong-pass-3']);
    const runId = runner.requests.find((q) => q.method === 'run.begin')!.params.runId;
    expect(runner.requests.slice(1).every((q) => q.params.runId === runId)).toBe(true);
    expect(runner.lastApp?.signInFailures).toBe(3);
    expect(runner.methods().at(-1)).toBe('run.end');
    expect(runner.run).toBeUndefined();
  });

  it('a failed item is reported on its own: the items before it keep their results, and the rest are not started', async () => {
    runner = await FakeRunner.start();
    const rs = await session(TRY, [ITEMS[0], RIGHT, ITEMS[2]]);
    succeeded(rs[0]);
    expect(failed(rs[1])).toMatchObject({ code: 'drift_detected' });
    expect(failed(rs[1]).message).toMatch(/^Step 3 \(Try to sign in\)/);
    expect(failed(rs[2])).toMatchObject({ code: 'not_started', message: notStartedAfterFailure(2), log: [] });
    expect(rs[2]).not.toHaveProperty('submitted');
    // Nothing of item 3 reached the machine, and the run ended once.
    expect(typed(runner)).not.toContain('carol-three');
    expect(count(runner, 'run.end')).toBe(1);
    expect(notStartedAfterFailure(2)).toBe("Item 2 failed, and One Session for All Items stops at a failed item. None of this item's steps ran. Run the rest in another execution or use queue items.");
  });

  it('a value typed in item 1 is masked in item 2\'s error message and output, also when the runner echoes it', async () => {
    runner = await FakeRunner.start({ echoTypedInErrors: true });
    // Item 1 signs in; item 2's first step no longer finds the user name field, and the runner's error echoes the last
    // text typed, which is item 1's password.
    const rs = await session(doc(SIGN_IN), [RIGHT, { user: 'other-user-2', password: 'Other-pass-2' }, ITEMS[2]]);
    succeeded(rs[0]);
    const second = failed(rs[1]);
    expect(second.code).toBe('drift_detected');
    expect(second.message).toContain('(last typed: [secret])');
    expect(JSON.stringify(rs)).not.toContain(DEMO_PASSWORD);
    expect(failed(rs[2]).code).toBe('not_started');
  });

  it('the one budget covers every item: an item cut off by it fails, and the rest are not started', async () => {
    runner = await FakeRunner.start();
    beforeAnswer(runner, (m, params) => (m === 'act' && typesText(params, 'bob-two') ? new Promise((res) => setTimeout(res, 5000)) : undefined));
    const rs = await session(TRY, ITEMS, { budgetMs: 1500 });
    succeeded(rs[0]);
    expect(failed(rs[1])).toMatchObject({ code: 'incomplete', message: 'run budget of 1500 ms ran out at "Type the user name"' });
    expect(failed(rs[2]).code).toBe('not_started');
    expect(typed(runner)).not.toContain('carol-three');
  });

  it('an item starts only while the time left is at least what the slowest item so far took', async () => {
    runner = await FakeRunner.start();
    beforeAnswer(runner, (m, params) => (m === 'act' && Array.isArray(params.segments) ? new Promise((res) => setTimeout(res, 500)) : undefined));
    const rs = await session(TRY, ITEMS, { budgetMs: 3000 });
    succeeded(rs[0]);
    succeeded(rs[1]);
    const third = failed(rs[2]);
    expect(third.code).toBe('not_started');
    expect(third.message).toMatch(/^The time left of the run's 3 s would not fit another item: the slowest item so far took \d+ s\. None of this item's steps ran\. Run the rest in another execution or use queue items\.$/);
    expect(typed(runner)).not.toContain('carol-three');
    expect(count(runner, 'run.end')).toBe(1);
  });

  it('steps that return a file are refused for every item before anything connects', async () => {
    runner = await FakeRunner.start();
    const rs = await session(E2E, ITEMS);
    expect(rs.map((r) => [r.ok, !r.ok && r.code, !r.ok && r.message, !r.ok && r.configError])).toEqual(Array(3).fill([false, 'policy_violation', ONE_SESSION_NO_FILES, true]));
    expect(runner.tcpConnections).toBe(0);
  });

  // A 0.2 runner ignores a condition key it does not know: a row step that reached it would act on the grid, not the
  // row. So the 0.3 gate holds for every item, also for a later one, which sends no hello of its own.
  const ROW_KIND = "a row target (a grid row named by a column's value)";
  const OPEN_ORDER = { intent: 'Open the order', doubleClick: { uia: { path: [{ controlType: 'DataGrid', automationId: 'gridResults' }, { row: { column: 'Order', equals: 'ORD-1001' } }] } } };

  it('on a 0.2 runner, steps with a row target are refused at item 1 after hello alone, and the rest are not started', async () => {
    runner = await FakeRunner.start({ version: '0.2.0' });
    const d = doc([...TRY.steps, OPEN_ORDER]);
    const rs = await session(d, ITEMS);
    expect(failed(rs[0])).toMatchObject({ code: 'runner_unavailable', message: runnerTooOldFor(ROW_KIND, '0.3.0'), log: [] });
    // Nothing was written: no submit and a known outcome, so the node marks the item nothingWritten.
    expect(rs[0]).not.toHaveProperty('submitted');
    expect(rs[0]).not.toHaveProperty('outcomeUnknown');
    expect(rs.slice(1).map((r) => failed(r).code)).toEqual(['not_started', 'not_started']);
    expect(runner.methods()).toEqual(['hello']);
  });

  it('a later item of a session on a 0.2 runner whose steps hold a row target is refused before any of its steps; the item before it ran', async () => {
    runner = await FakeRunner.start({ version: '0.2.0' });
    // The items of a session share one step document: here it gains a row step after item 1, as the session reads item
    // 2's variables. Unsigned, so that the changed document still passes the approval check and reaches the gate.
    const d = doc([...TRY.steps]);
    let sentBefore = -1;
    const items = [ITEMS[0], ITEMS[1], ITEMS[2]];
    Object.defineProperty(items, 1, {
      get: () => {
        d.steps = [...TRY.steps, OPEN_ORDER];
        sentBefore = runner!.requests.length;
        return ITEMS[1];
      },
    });
    const rs = await runDesktopSession({ script: d, trust: { required: false }, runner: runner.endpoint, items, defaultStepTimeoutMs: 2000 });
    expect(succeeded(rs[0]).outputs.map((o) => [o.as, o.text])).toEqual([['answer', 'Wrong user name or password']]);
    expect(failed(rs[1])).toMatchObject({ code: 'runner_unavailable', message: runnerTooOldFor(ROW_KIND, '0.3.0'), log: [] });
    expect(rs[1]).not.toHaveProperty('submitted');
    expect(rs[1]).not.toHaveProperty('outcomeUnknown');
    expect(failed(rs[2])).toMatchObject({ code: 'not_started', message: notStartedAfterFailure(2) });
    // Nothing of item 2 reached the machine: after item 1, only the session's run.end.
    expect(sentBefore).toBeGreaterThan(0);
    expect(runner.requests.slice(sentBefore).map((q) => q.method)).toEqual(['run.end']);
    expect(typed(runner)).not.toContain('bob-two');
  });

  describe('through RPA Control', () => {
    const fakes: { close(): Promise<void> }[] = [];
    afterEach(async () => {
      for (const f of fakes.splice(0).reverse()) await f.close();
    });
    async function service(more: { resumable?: boolean } = {}) {
      const machine = await FakeRunner.start();
      fakes.push(machine);
      const control = await FakeControl.start({ machines: [{ name: 'win-01', pool: 'erp', runner: machine }], heartbeatMs: 60_000, ...more });
      fakes.push(control);
      return { control, machine };
    }
    const endpoint = (c: FakeControl): ControlEndpoint => ({ url: c.url, clientKey: c.clientKey, ca: c.ca, pool: 'erp', waitMs: 30_000, run: { workflowId: 'wf-7', executionId: '1234' } });
    /** A clock that never waits: its sleeps move its time. */
    const clock = (): ControlClock => {
      let t = 1_000_000;
      return { now: () => t, random: () => 0.5, sleep: async (ms) => { t += ms; }, setTimer: () => () => undefined };
    };
    const through = (c: FakeControl, items: Record<string, string>[]) =>
      runDesktopSession({ script: TRY, trust: signed(TRY), control: endpoint(c), items, defaultStepTimeoutMs: 2000 }, { controlClock: clock() });
    const acts = (r: FakeRunner) => count(r, 'act');

    it('one connection, one channel and one machine for every item; each result names them', async () => {
      const { control, machine } = await service();
      const rs = await through(control, ITEMS);
      expect(rs.map((r) => [r.ok, r.machine, r.channel])).toEqual(Array(3).fill([true, 'win-01', control.channels[0].channel]));
      expect(control.requests).toHaveLength(1);
      expect(control.channels).toHaveLength(1);
      expect(['run.begin', 'app.launch'].map((m) => count(machine, m))).toEqual([1, 1]);
    });

    it('a dropped connection that resumes: every item runs and no call is sent twice', async () => {
      const { control, machine } = await service({ resumable: true });
      let n = 0;
      beforeAnswer(machine, (m) => { if (m === 'act' && ++n === 6) control.dropWorker(); });
      const rs = await through(control, ITEMS);
      expect(rs.every((r) => r.ok)).toBe(true);
      expect(control.resumable[0].resumes).toBe(1);
      expect(acts(machine)).toBe(12);
      expect(typed(machine)).toEqual(['alice-one', 'Wrong-pass-1', 'bob-two', 'Wrong-pass-2', 'carol-three', 'Wrong-pass-3']);
      expect(count(machine, 'run.begin')).toBe(1);
    });

    it('a dropped connection that does not resume: the item under way has an unknown outcome, the rest are not started', async () => {
      const { control, machine } = await service();
      const requests = machine.requests;
      const push = requests.push.bind(requests);
      requests.push = (...items) => {
        const k = push(...items);
        if (items.some((q) => q.method === 'act') && requests.filter((q) => q.method === 'act').length === 6) machine.dropConnections();
        return k;
      };
      const rs = await through(control, ITEMS);
      expect(rs[0].ok).toBe(true);
      expect(failed(rs[1])).toMatchObject({ code: 'runner_unavailable', outcomeUnknown: true, machine: 'win-01' });
      expect(failed(rs[2])).toMatchObject({ code: 'not_started', message: notStartedAfterFailure(2) });
      expect(rs[2].outcomeUnknown).toBeUndefined();
      expect(control.requests).toHaveLength(1);
    });
  });
});
