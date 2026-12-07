// The node runs on the Windows package of its own release and later (docs/reference/compatibility.md, "The Windows
// package"). A runner with an older version or none, or with another protocol, is refused before any run begins, with
// what to upgrade.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { probeRunner } from '../src/desktop/client.js';
import { OLDEST_RUNNER_VERSION, PROTOCOL_VERSION, runnerVersionTooOld } from '../src/desktop/protocol.js';
import { runDesktopTask, type DesktopTaskResult } from '../src/desktop/task.js';
import { runnerOtherProtocol, runnerTooOld } from '../src/messages.js';
import type { DesktopLocator } from '../src/types.js';
import { DEMO_PASSWORD, DEMO_USER, FakeRunner, type FakeRunnerOptions } from './fake-runner.js';
import { signedTrust } from './helpers.js';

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

const signed = (d: unknown) => signedTrust(d, {}, { approvedBy: WHO });
async function runPlain(opts: FakeRunnerOptions): Promise<DesktopTaskResult> {
  runner = await FakeRunner.start(opts);
  return runDesktopTask({ script: PLAIN, trust: signed(PLAIN), runner: runner.endpoint, vars: VARS, defaultStepTimeoutMs: 2000 });
}

describe('a runner the node does not run on is refused before any run begins', () => {
  it('the oldest runner is the Windows package of this release (the <Version> of desktop/Directory.Build.props)', () => {
    const props = readFileSync(new URL('../../../desktop/Directory.Build.props', import.meta.url), 'utf8');
    expect([...props.matchAll(/<Version>(\d+\.\d+\.\d+)(?:-[^<]*)?<\/Version>/g)].map((m) => m[1])).toEqual([OLDEST_RUNNER_VERSION]);
  });

  it('a runner older than the oldest, or one without a version, is runner_unavailable and names the Windows package upgrade', async () => {
    for (const version of ['0.3.9', '0.3.0', '0.2.9', '0.2.0', '0.1.9', '0.0.0', '0.0.0-fake', 'dev', null]) {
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
      [{ version: '0.2.9' }, runnerTooOld('0.2.9', OLDEST_RUNNER_VERSION)],
      [{ version: null }, runnerTooOld(undefined, OLDEST_RUNNER_VERSION)],
      [{ protocol: 2 }, runnerOtherProtocol('2', PROTOCOL_VERSION, true)],
    ] as const) {
      runner = await FakeRunner.start(opts);
      await expect(probeRunner(runner.endpoint)).rejects.toThrow(message);
      expect(runner.methods()).toEqual(['hello']);
      await runner.close();
      runner = undefined;
    }
    runner = await FakeRunner.start({ version: OLDEST_RUNNER_VERSION });
    expect((await probeRunner(runner.endpoint)).runner.version).toBe(OLDEST_RUNNER_VERSION);
  });

  it('reads a version as major.minor.patch: the oldest and later run, a pre-release or build of the oldest too', () => {
    const o = OLDEST_RUNNER_VERSION;
    for (const ok of [o, `${o}-fake`, `${o}-rc.1`, `${o}+abc`, '0.99.0', '99.0.0']) expect(runnerVersionTooOld(ok), ok).toBe(false);
    for (const old of ['0.3.9', '0.3.0', '0.3.0-beta.1', '0.2.9', '0.2.0', '0.0.0', '0.1.99', '', '0.3', `v${o}`, `${o} `, '00000000001.0.0', undefined, 2, null]) expect(runnerVersionTooOld(old), String(old)).toBe(true);
  });
});
