// Why a desktop AI repair stops: a machine-readable stopReason on the result, and one plain sentence for the person.
// The case of issue 80: the policy lists no write control of the app, so the runner will not click a command before
// approval, and the repair stops at the first changed command instead of repairing every change.
import { afterEach, describe, expect, it } from 'vitest';
import { runDesktopTask, type DesktopRepairSuccess, type DesktopTaskInput, type DesktopTaskResult } from '../src/desktop/task.js';
import { NO_WRITE_CONTROL_REFUSAL, REPAIR_STOP_REASONS, refusedStop, repairStopSentence } from '../src/desktop/repair/session.js';
import { repairStopReport } from '../src/desktop/repair/stop-report.js';
import { desktopProposal, signDesktopSteps } from '../src/proposal/desktop.js';
import { proposalDigest } from '../src/proposal/proposal.js';
import type { DesktopScript } from '../src/types.js';
import { call, on, V2_TURNS } from './erp-v2-turns.js';
import { fakeModel, type FakeTurn } from './fake-model.js';
import { ERP_PASSWORD, ERP_POLICY, FakeRunner, type ErpChange, type FakePolicy } from './fake-runner.js';
import { EXPECTED, VARS } from './fixtures/erp-steps.js';
import { namelessCommandRefusal, noWriteControlRefusal } from './runner-text.js';
import { TEST_KEY, TEST_VERIFY } from './helpers.js';

const OWNER = 'owner@example.com';
let runner: FakeRunner | undefined;
afterEach(async () => {
  await runner?.close();
  runner = undefined;
});

const NO_WRITE_CONTROLS: FakePolicy = { ...ERP_POLICY, writeControls: [] };
const SIGN_IN_CLICK = { intent: 'Click Sign in', click: { uia: { window: { exe: 'erpdemo.exe', title: 'ERP Demo - Sign in' }, path: [{ controlType: 'Button', automationId: 'btnSignIn', name: 'Sign in' }] } } };

interface Opts { policy?: FakePolicy; turns?: FakeTurn[]; steps?: number; writeSteps?: number[]; secretVars?: string[]; changes?: ErpChange[]; refusalExe?: string | null; enter?: boolean; ui?: 'v1' | 'v2' }
async function repairWith(o: Opts = {}) {
  runner = await FakeRunner.start({ app: 'erp', policy: o.policy ?? ERP_POLICY, erpUi: o.ui ?? 'v2', ...(o.changes ? { erpChanges: o.changes } : {}) });
  if (o.refusalExe !== undefined) runner.refusalExe = o.refusalExe;
  const script: DesktopScript = structuredClone(EXPECTED);
  if (!o.enter) script.steps[3] = structuredClone(SIGN_IN_CLICK) as never;
  if (o.steps !== undefined) script.steps = script.steps.slice(0, o.steps);
  const p = desktopProposal(script);
  const signed = signDesktopSteps({ proposal: p, key: TEST_KEY, approverId: OWNER, reviewedDigest: proposalDigest(p), writeSteps: o.writeSteps ?? [16].filter((n) => n <= script.steps.length) });
  if (!signed.ok) throw new Error(signed.reasons.join('; '));
  const input: DesktopTaskInput = {
    script: JSON.parse(JSON.stringify(signed.row.steps)) as unknown, trust: { required: true, signature: signed.row.signature, approvedBy: OWNER, verify: TEST_VERIFY },
    runner: runner.endpoint, vars: VARS, secretVars: o.secretVars ?? ['password'], defaultStepTimeoutMs: 400, budgetMs: 120_000,
    repair: { model: fakeModel(o.turns ?? V2_TURNS), goal: 'Export the line items of a company as a CSV file' },
  };
  return runDesktopTask(input);
}

const repaired = (r: DesktopTaskResult): DesktopRepairSuccess => {
  if (!r.ok || r.lane !== 'agent') throw new Error(`expected a repair, got ${JSON.stringify(r).slice(0, 2500)}`);
  return r;
};

const FULL_NO_WRITE_CONTROL = (step: number, exe: string) =>
  `The repair stopped at step ${step} because the policy of ${exe} lists no write control, so the runner clicks no command of the app before approval. `
  + "To let the repair go further, list the app's write controls in the runner's machine policy. "
  + 'List EVERY control that changes data, whatever its label, including those the recording never clicked: once one is listed, AI repair may click any unlisted command before approval. '
  + 'Do it with a writeControls change file applied with rpa policy apply (Allow this app... in the recorder adds only the buttons it recorded).';

describe('no write control listed (issue 80)', () => {
  it('stops at the first changed command (a retargeted step) and says why, in full, in the note too', async () => {
    const out = repaired(await repairWith({ policy: NO_WRITE_CONTROLS }));
    // The first change (Find, step 9) is the command the runner would not click; the later changes were not repaired.
    expect(out).toMatchObject({ stopReason: 'no_write_control', stoppedAtStep: 9, completed: false });
    expect(out.proof.changedSteps).toEqual([9]);
    // The proof stops at the same step as the repair, held for approval: the same stop, said once.
    expect(out.stopLine).toBe(FULL_NO_WRITE_CONTROL(9, 'ErpDemo.exe'));
    expect(out.note).toContain(out.stopLine);
  });

  it('stops at an added step too (never clicked), with the same reason', async () => {
    const out = repaired(await repairWith({ policy: NO_WRITE_CONTROLS, turns: [on('add_step', 'Button', 'Find')] }));
    expect(out).toMatchObject({ stopReason: 'no_write_control', stoppedAtStep: 9 });
    expect(out.proof.addedSteps).toEqual([9]);
    expect(out.stopLine).toBe(FULL_NO_WRITE_CONTROL(9, 'ErpDemo.exe'));
  });

  it('write controls listed: the repair goes on past a changed command and has no such reason', async () => {
    const out = repaired(await repairWith());
    expect(out.stopReason).not.toBe('no_write_control');
    expect(out.proof.changedSteps).toEqual([9, 13]);
  });

  it('names the exe as the runner says it, with spaces and parentheses, and the script\'s exe when the runner says "this app"', async () => {
    expect(repaired(await repairWith({ policy: NO_WRITE_CONTROLS, refusalExe: 'Acme ERP (x64).exe' })).stopLine).toBe(FULL_NO_WRITE_CONTROL(9, 'Acme ERP (x64).exe'));
    await runner?.close();
    expect(repaired(await repairWith({ policy: NO_WRITE_CONTROLS, refusalExe: null })).stopLine).toBe(FULL_NO_WRITE_CONTROL(9, 'ErpDemo.exe'));
  });

  it('masks a secret in the runner\'s message everywhere the person reads it', async () => {
    const out = repaired(await repairWith({ policy: NO_WRITE_CONTROLS, refusalExe: `${ERP_PASSWORD}.exe` }));
    expect(out.stopReason).toBe('no_write_control');
    for (const text of [out.stopLine, out.note, JSON.stringify(out.proposal), JSON.stringify(out.log), JSON.stringify(out.transcript)]) expect(text).not.toContain(ERP_PASSWORD);
    expect(out.stopLine).toContain('lists no write control');
  });
});

describe('the engine parses the runner\'s own words', () => {
  it.each([['ErpDemo.exe'], ['SAP Business One.exe'], ['Acme ERP (x64).exe'], [null]])('matches the runner\'s refusal for %s', (exe) => {
    const m = NO_WRITE_CONTROL_REFUSAL.exec(noWriteControlRefusal(exe));
    expect(m?.[1]).toBe(exe ?? 'this app');
    // Without the code prefix too, and the stop it makes names the exe (the script's, for "this app").
    expect(NO_WRITE_CONTROL_REFUSAL.test(noWriteControlRefusal(exe).replace('policy_refused: ', ''))).toBe(true);
    const stop = refusedStop(3, noWriteControlRefusal(exe), { mask: (t) => t, appExe: 'App.exe', didNot: 'run' });
    expect(stop).toMatchObject({ index: 3, reason: 'no_write_control', exe: exe ?? 'App.exe' });
  });

  it('does not match another refusal, which is held for approval with its own words, said as run or as click', () => {
    const other = 'policy_refused: the window\'s title or text reads like a write (save, post, submit, confirm, ok and the like), so probe mode clicks nothing in it';
    expect(NO_WRITE_CONTROL_REFUSAL.test(other)).toBe(false);
    expect(refusedStop(0, other, { mask: (t) => t, appExe: 'A.exe', didNot: 'run' }).why).toMatch(/^the runner did not run it before approval \(/);
    expect(refusedStop(0, other, { mask: (t) => t, appExe: 'A.exe', didNot: 'click' }).why).toMatch(/^the runner did not click it before approval \(/);
  });

  it('a command whose name has no letter is held for approval, and the stop line carries the runner\'s whole sentence', () => {
    // The runner's text is cut at 200 characters in the stop: this one fits, so its way out (writeControls, or an
    // approved step) reaches the approver.
    const refusal = namelessCommandRefusal();
    expect(NO_WRITE_CONTROL_REFUSAL.test(refusal)).toBe(false);
    const stop = refusedStop(5, refusal, { mask: (t) => t, appExe: 'A.exe', didNot: 'click' });
    expect(stop).toMatchObject({ index: 5, reason: 'held_for_approval' });
    expect(repairStopSentence(stop)).toBe(`The repair stopped at step 6 because the runner did not click it before approval (${refusal}); the steps after it are repaired once this version is approved and the bot runs again.`);
    expect(refusal).toContain('list it under writeControls if it writes, or give the repair an approved step that clicks it');
  });
});

describe('each reason, through both ways a repair ends and the proof', () => {
  it('held_for_approval through an added step (Continue), with the proof at the same step for another reason', async () => {
    const out = repaired(await repairWith());
    expect(out).toMatchObject({ stopReason: 'held_for_approval', stoppedAtStep: 14 });
    expect(out.stopLine).toMatch(/^The repair stopped at step 14 because .* \(a click on|^The repair stopped at step 14 because /);
    expect(out.stopLine).toContain('The proof stopped at the same step because it looks like a write');
  });

  it('held_for_approval through a retargeted step: a control the repair does not click', async () => {
    const out = repaired(await repairWith({ turns: [on('use_target', 'Edit', 'Detail')] }));
    expect(out).toMatchObject({ stopReason: 'held_for_approval', stoppedAtStep: 9 });
    expect(out.stopLine).toContain('is not a control the repair clicks');
  });

  it('declared_write: the repair ran on to the declared Save and stopped there; the proof agrees, said once', async () => {
    const out = repaired(await repairWith({ ui: 'v1', changes: ['rename', 'menu'], turns: [V2_TURNS[0]!, call('escape'), ...V2_TURNS.slice(1, 3)] }));
    expect(out.proof.stoppedBecause).toBe('declared write');
    expect(out).toMatchObject({ stopReason: 'declared_write', stoppedAtStep: 16 });
    expect(out.stopLine).toBe('The repair stopped at step 16 because it is a declared write step, which was found and not run; the steps after it are repaired once this version is approved and the bot runs again.');
  });

  it('looks_like_write: the same stop with Save not ticked as a write', async () => {
    const out = repaired(await repairWith({ ui: 'v1', changes: ['rename', 'menu'], writeSteps: [], turns: [V2_TURNS[0]!, call('escape'), ...V2_TURNS.slice(1, 3)] }));
    expect(out).toMatchObject({ stopReason: 'looks_like_write', stoppedAtStep: 16 });
    expect(out.stopLine).toBe('The repair stopped at step 16 because it looks like a write (the review page flags it), so it was found and not run; the steps after it are repaired once this version is approved and the bot runs again.');
  });

  it('the proof stopped earlier than the repair: both are said, the earlier first; the repair\'s stop is the one carried', async () => {
    const out = repaired(await repairWith({ enter: true, changes: ['rename', 'menu', 'confirm', 'signInDiscard'] }));
    expect(out.proof).toMatchObject({ stoppedAt: 4, stoppedBecause: 'looks like a write' });
    expect(out.stoppedAtStep).toBe(14);
    expect(out.stopLine.indexOf('The proof, a fresh replay of the repaired steps, stopped at step 4 because it looks like a write')).toBe(0);
    expect(out.stopLine.indexOf('The repair stopped at step 14')).toBeGreaterThan(0);
  });

  it('only the proof stopped (the repair ran every step): the proof\'s stop fills the fields', async () => {
    // The sign-in Enter is flagged in the proof when the password is no secret variable; the steps end before Export.
    const out = repaired(await repairWith({ ui: 'v1', changes: ['rename', 'menu'], enter: true, secretVars: [], steps: 14, writeSteps: [], turns: [V2_TURNS[0]!, call('escape'), ...V2_TURNS.slice(1, 3)] }));
    expect(out.proof.stoppedAt).toBe(4);
    expect(out.completed).toBe(false);
    expect(out).toMatchObject({ stopReason: 'looks_like_write', stoppedAtStep: 4 });
    expect(out.stopLine).toBe('The proof, a fresh replay of the repaired steps, stopped at step 4 because it looks like a write (the review page flags it), so it was found and not run.');
  });

  it('a repair that ran every step in the proof has no stop reason, step or line', async () => {
    const out = repaired(await repairWith({ ui: 'v1', changes: ['rename', 'menu'], steps: 13, writeSteps: [], turns: [V2_TURNS[0]!, call('escape'), ...V2_TURNS.slice(1, 3)] }));
    expect(out).toMatchObject({ completed: true, stopReason: null, stoppedAtStep: null, stopLine: '' });
  });

  it('nothing stopped: null, empty', () => {
    expect(repairStopReport(null, { stoppedAt: null, stoppedBecause: null })).toEqual({ stopReason: null, stoppedAtStep: null, stopLine: '' });
  });
});

describe('the sentences', () => {
  it('the stop reasons are one closed set', () => {
    expect([...REPAIR_STOP_REASONS]).toEqual(['declared_write', 'looks_like_write', 'held_for_approval', 'no_write_control']);
  });

  it('each says "step N" with N one-based, on one line, also for step 1', () => {
    for (const reason of REPAIR_STOP_REASONS) {
      for (const index of [0, 4]) {
        const r = repairStopReport({ index, reason, why: 'x', exe: 'ErpDemo.exe' }, { stoppedAt: index + 1, stoppedBecause: 'held for approval' });
        expect(r).toMatchObject({ stopReason: reason, stoppedAtStep: index + 1 });
        expect(r.stopLine).toMatch(new RegExp(`^The repair stopped at step ${index + 1} because `));
        expect(r.stopLine).not.toContain('\n');
      }
    }
  });

  it('the no_write_control sentence says, in order: why, that listing lets the repair go further, that every control must be listed, where', () => {
    const s = repairStopSentence({ index: 8, reason: 'no_write_control', why: 'x', exe: 'ErpDemo.exe' });
    const at = ['lists no write control', 'To let the repair go further', 'List EVERY control that changes data', 'rpa policy apply'].map((w) => s.indexOf(w));
    expect(at.every((i) => i > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(s).toContain('whatever its label');
    expect(s).toContain('never clicked');
    expect(s).toContain('may click any unlisted command before approval');
    // The recorder is named only as the way to add recorded buttons.
    expect(s).toContain('Allow this app... in the recorder adds only the buttons it recorded');
  });
});
