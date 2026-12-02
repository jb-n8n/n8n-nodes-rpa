// Why a desktop AI repair stops: a machine-readable stopReason on the result, and one plain sentence for the person.
// The case of issue 80: the policy lists no write control of the app, so the runner will not click a command before
// approval, and the repair stops at the first changed command instead of repairing every change.
import { afterEach, describe, expect, it } from 'vitest';
import { runDesktopTask, type DesktopRepairSuccess, type DesktopTaskInput, type DesktopTaskResult } from '../src/desktop/task.js';
import { REPAIR_STOP_REASONS, repairStopSentence } from '../src/desktop/repair/session.js';
import { desktopProposal, signDesktopSteps } from '../src/proposal/desktop.js';
import { proposalDigest } from '../src/proposal/proposal.js';
import { fakeModel } from './fake-model.js';
import { V2_TURNS } from './erp-v2-turns.js';
import { ERP_POLICY, FakeRunner, type FakePolicy } from './fake-runner.js';
import { EXPECTED, VARS } from './fixtures/erp-steps.js';

const KEY = 'desktop-signing-key-0123456789abcdef';
const OWNER = 'owner@example.com';
let runner: FakeRunner | undefined;
afterEach(async () => {
  await runner?.close();
  runner = undefined;
});

const NO_WRITE_CONTROLS: FakePolicy = { ...ERP_POLICY, writeControls: [] };

async function repairWith(policy: FakePolicy) {
  runner = await FakeRunner.start({ app: 'erp', policy, erpUi: 'v2' });
  const script = structuredClone(EXPECTED);
  script.steps[3] = { intent: 'Click Sign in', click: { uia: { window: { exe: 'erpdemo.exe', title: 'ERP Demo - Sign in' }, path: [{ controlType: 'Button', automationId: 'btnSignIn', name: 'Sign in' }] } } };
  const p = desktopProposal(script);
  const signed = signDesktopSteps({ proposal: p, key: KEY, approverId: OWNER, reviewedDigest: proposalDigest(p), writeSteps: [16] });
  if (!signed.ok) throw new Error(signed.reasons.join('; '));
  const input: DesktopTaskInput = {
    script: JSON.parse(JSON.stringify(signed.row.steps)) as unknown, trust: { required: true, signature: signed.row.signature, approvedBy: OWNER, key: KEY },
    runner: runner.endpoint, vars: VARS, secretVars: ['password'], defaultStepTimeoutMs: 400, budgetMs: 120_000,
    repair: { model: fakeModel(V2_TURNS), goal: 'Export the line items of a company as a CSV file' },
  };
  return runDesktopTask(input);
}

const repaired = (r: DesktopTaskResult): DesktopRepairSuccess => {
  if (!r.ok || r.lane !== 'agent') throw new Error(`expected a repair, got ${JSON.stringify(r).slice(0, 300)}`);
  return r;
};

describe('the repair says why it stopped', () => {
  it('no write control listed: it stops at the first changed command and says why and what to add', async () => {
    const out = repaired(await repairWith(NO_WRITE_CONTROLS));
    // The first change (Find, step 9) is the command the runner would not click; the later changes were not repaired.
    expect(out.stopReason).toBe('no_write_control');
    expect(out.stoppedAtStep).toBe(9);
    expect(out.completed).toBe(false);
    expect(out.proof.changedSteps).toEqual([9]);
    expect(out.stopLine).toBe(
      'The repair stopped at step 9 because the policy of ErpDemo.exe lists no write control, so no command of the app is clicked before approval; '
      + 'add the app\'s write controls (the buttons that save, post or submit) to its policy entry (in the recorder: Allow this app...), then run the repair again to fix the rest.',
    );
    expect(out.note).toContain(out.stopLine);
  });

  it('write controls listed: the repair goes on past a changed command and has no such reason', async () => {
    const out = repaired(await repairWith(ERP_POLICY));
    expect(out.stopReason).not.toBe('no_write_control');
    expect(out.proof.changedSteps).toEqual([9, 13]);
  });

  it('the stop reasons are one closed set, each with a plain sentence', () => {
    expect([...REPAIR_STOP_REASONS]).toEqual(['declared_write', 'looks_like_write', 'held_for_approval', 'no_write_control']);
    for (const reason of REPAIR_STOP_REASONS) {
      const s = repairStopSentence({ index: 4, reason, why: 'x' }, 'ErpDemo.exe');
      expect(s).toMatch(/^The repair stopped at step 5 because /);
      expect(s).not.toContain('\n');
    }
  });
});
