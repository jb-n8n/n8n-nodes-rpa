// Failure evidence of a desktop run (desktop/evidence.ts): the runner's masked picture and the masked text view, taken
// once right after the failing step through `look` (never the unmasked `screenshot` method), dropped when AI repair
// succeeds, capped, and never a reason for the run to fail otherwise.
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatModel } from '../src/agent/model.js';
import {
  EVIDENCE_MAX_PICTURE_BYTES, EVIDENCE_MAX_TEXT, EVIDENCE_NO_TIME, EVIDENCE_PICTURE_TOO_LARGE, EVIDENCE_SECRETS_WITHHELD, EVIDENCE_TEXT_CUT, failureEvidence,
} from '../src/desktop/evidence.js';
import { PICTURE_MASK_TOO_MANY, PICTURE_MAX_MASK_TEXTS, RUNNER_TOO_OLD_FOR_PICTURES, type DesktopSurface, type DesktopView } from '../src/desktop/surface.js';
import { runDesktopTask, type DesktopTaskInput, type DesktopTaskResult } from '../src/desktop/task.js';
import { desktopProposal, signDesktopSteps } from '../src/proposal/desktop.js';
import { proposalDigest } from '../src/proposal/proposal.js';
import { createMasker } from '../src/secrets/mask.js';
import { signScript } from '../src/sign.js';
import type { DesktopLocator, DesktopScript } from '../src/types.js';
import { call, V2_TURNS } from './erp-v2-turns.js';
import { fakeModel } from './fake-model.js';
import { DEMO_PASSWORD, DEMO_USER, ERP_POLICY, FAKE_PNG, FakeRunner, type FakeRunnerOptions } from './fake-runner.js';
import { EXPECTED, VARS as ERP_VARS } from './fixtures/erp-steps.js';

const KEY = 'desktop-signing-key-0123456789abcdef';
const WHO = 'ops@example.com';
const uia = (automationId: string, controlType = 'Edit'): DesktopLocator => ({ uia: { path: [{ controlType, automationId }] } });
const doc = (steps: unknown[]) => ({ surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps });
const VARS = { user: DEMO_USER, password: DEMO_PASSWORD };
/** Types the user name and the password, then fails: the button it clicks is not there. */
const FAILS_AFTER_TYPING = doc([
  { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
  { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
  { intent: 'Click Help', click: uia('btnHelp', 'Button'), timeoutMs: 300 },
]);

let runner: FakeRunner | undefined;
afterEach(async () => {
  await runner?.close();
  runner = undefined;
});

const signed = (d: unknown) => ({ required: true, signature: signScript(d, KEY, { approvedBy: WHO }).signature, approvedBy: WHO, key: KEY });
async function run(more: Partial<DesktopTaskInput> = {}, opts: Partial<FakeRunnerOptions> = {}, d: unknown = FAILS_AFTER_TYPING): Promise<DesktopTaskResult> {
  runner ??= await FakeRunner.start(opts);
  return runDesktopTask({ script: d, trust: signed(d), runner: runner.endpoint, vars: VARS, secretVars: ['password'], defaultStepTimeoutMs: 2000, budgetMs: 60_000, ...more });
}
const failed = (r: DesktopTaskResult) => {
  if (r.ok) throw new Error('expected a failure');
  return r;
};
const methods = () => runner!.requests.map((q) => q.method);

describe('desktop failure evidence', () => {
  it('a failed step carries the runner\'s masked picture and the masked controls; the typed values and the secret are masked or covered', async () => {
    const r = failed(await run({ evidence: 'take' }));
    expect(r.code).toBe('drift_detected');
    expect(r.evidence).toBe('picture');
    expect(r.screenshot?.equals(Buffer.from(FAKE_PNG, 'base64'))).toBe(true);
    expect(r.noPicture).toBeUndefined();
    expect(r.controls).toMatch(/^Window: "ERP Demo - Sign in" \(/);
    expect(r.controls).toContain('#txtUser value="[secret]"');
    expect(r.controls).toContain('#txtPassword value=(hidden)');
    // The picture came from `look`, after the failing step and before run.end; the unmasked `screenshot` never ran.
    expect(methods()).not.toContain('screenshot');
    const looks = runner!.requests.filter((q) => q.method === 'look');
    expect(looks).toHaveLength(1);
    expect(methods().indexOf('look')).toBeLessThan(methods().lastIndexOf('run.end'));
    // The runner is told every value to cover: the secret variable and each typed value; never the step-signing key.
    const mask = looks[0]!.params.mask as string[];
    expect(mask).toEqual(expect.arrayContaining([DEMO_PASSWORD, DEMO_USER, runner!.token]));
    expect(mask).not.toContain(KEY);
    // Nothing of the evidence holds a typed value or the secret.
    const text = JSON.stringify({ ...r, screenshot: undefined });
    expect(text).not.toContain(DEMO_PASSWORD);
    expect(text).not.toContain(DEMO_USER);
    // The run's own failure is the step's, as without evidence.
    const plain = failed(await run());
    expect({ code: plain.code, message: plain.message }).toEqual({ code: r.code, message: r.message });
  });

  it('none when not asked for: no look, no field', async () => {
    const r = failed(await run());
    expect(r.evidence).toBeUndefined();
    expect(r.screenshot).toBeUndefined();
    expect(r.controls).toBeUndefined();
    expect(methods()).not.toContain('look');
  });

  it('not_kept and limit say why there is none and ask the runner for nothing', async () => {
    for (const mode of ['not_kept', 'limit'] as const) {
      runner?.requests.splice(0);
      const r = failed(await run({ evidence: mode }));
      expect(r.evidence).toBe(mode);
      expect(r.screenshot).toBeUndefined();
      expect(r.controls).toBeUndefined();
      expect(methods()).not.toContain('look');
      expect(methods()).not.toContain('screenshot');
    }
  });

  it('controls only, with the reason, when the runner cannot make a safe picture or is older than look', async () => {
    const refused = failed(await run({ evidence: 'take' }, { lookRefusal: 'a window title shows a value the run masks' }));
    expect(refused.evidence).toBe('text');
    expect(refused.screenshot).toBeUndefined();
    expect(refused.noPicture).toBe('a window title shows a value the run masks');
    expect(refused.controls).toContain('Window: "ERP Demo - Sign in"');
    await runner!.close();
    runner = undefined;
    const old = failed(await run({ evidence: 'take' }, { noLookMethod: true }));
    expect(old.evidence).toBe('text');
    expect(old.noPicture).toBe(RUNNER_TOO_OLD_FOR_PICTURES);
    expect(methods()).not.toContain('screenshot');
  });

  it('more values to cover than the runner checks: no picture and no partial list sent', async () => {
    const many = Object.fromEntries(Array.from({ length: PICTURE_MAX_MASK_TEXTS + 1 }, (_, i) => [`s${i}`, `secret-value-${i}`]));
    const r = failed(await run({ evidence: 'take', vars: { ...VARS, ...many }, secretVars: ['password', ...Object.keys(many)] }));
    expect(r.evidence).toBe('text');
    expect(r.noPicture).toBe(PICTURE_MASK_TOO_MANY);
    expect(methods()).not.toContain('look');
    expect(JSON.stringify(r)).not.toContain('secret-value-');
  });

  it('unsigned steps with secret variables: the controls only, and no secret value goes to the runner to cover', async () => {
    const d = doc([
      { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
      { intent: 'Click Help', click: uia('btnHelp', 'Button'), timeoutMs: 300 },
    ]);
    const r = failed(await run({ evidence: 'take', trust: { required: false } }, {}, d));
    expect(r.evidence).toBe('text');
    expect(r.noPicture).toBe(EVIDENCE_SECRETS_WITHHELD);
    expect(r.controls).toContain('Window: ');
    expect(methods()).not.toContain('look');
    expect(JSON.stringify(runner!.requests)).not.toContain(DEMO_PASSWORD);
    // Unsigned steps without secret variables may have a picture: nothing of a secret is at stake.
    const plain = failed(await run({ evidence: 'take', trust: { required: false }, secretVars: [] }, {}, d));
    expect(plain.evidence).toBe('picture');
  });

  it('with less than 15 s of the run left, the controls only, and the runner is not asked for a picture', async () => {
    const r = failed(await run({ evidence: 'take', budgetMs: 10_000 }));
    expect(r.evidence).toBe('text');
    expect(r.noPicture).toBe(EVIDENCE_NO_TIME);
    expect(methods()).not.toContain('look');
  });

  it('a failure before the first step (the app is not allowed) has no evidence', async () => {
    const r = failed(await run({ evidence: 'take' }, {}, { ...FAILS_AFTER_TYPING, app: { exe: 'C:\\Windows\\notepad.exe' } }));
    expect(r.code).toBe('policy_violation');
    expect(r.evidence).toBeUndefined();
  });
});

describe('failureEvidence limits', () => {
  const item = (i: number) => ({ ref: `e${i}`, depth: 1, controlType: 'Text', name: `row ${i} ${'x'.repeat(60)}`, fullName: '', automationId: '', className: '', enabled: true });
  const surface = (view: DesktopView): DesktopSurface => ({
    isClosed: () => false, windows: async () => [], view: async () => view,
  }) as unknown as DesktopSurface;
  const masker = createMasker([]);

  it('cuts the controls at 12,000 characters with a marker, never the picture', async () => {
    const view: DesktopView = { window: { title: 'Big', exe: 'big.exe' }, truncated: true, items: Array.from({ length: 400 }, (_, i) => item(i)), picture: { mime: 'image/png', base64: FAKE_PNG, width: 1, height: 1, masked: 0 } };
    const e = await failureEvidence(surface(view), masker, { mode: 'take', msLeft: 60_000 });
    expect(e.evidence).toBe('picture');
    expect(e.controls!.length).toBe(EVIDENCE_MAX_TEXT);
    expect(e.controls!.endsWith(EVIDENCE_TEXT_CUT)).toBe(true);
    expect(e.controls).toContain('(cut short: too many elements)');
  });

  it('drops a picture over 4 MB instead of cutting it', async () => {
    const big = Buffer.alloc(EVIDENCE_MAX_PICTURE_BYTES + 1).toString('base64');
    const view: DesktopView = { window: { title: 'W', exe: 'w.exe' }, truncated: false, items: [item(1)], picture: { mime: 'image/png', base64: big, width: 1280, height: 1024, masked: 0 } };
    const e = await failureEvidence(surface(view), masker, { mode: 'take', msLeft: 60_000 });
    expect(e).toEqual({ evidence: 'text', controls: expect.stringContaining('row 1'), noPicture: EVIDENCE_PICTURE_TOO_LARGE });
  });

  it('a view that fails gives no evidence and does not throw', async () => {
    const broken = { isClosed: () => false, windows: async () => [], view: async () => { throw new Error('gone'); } } as unknown as DesktopSurface;
    expect(await failureEvidence(broken, masker, { mode: 'take', msLeft: 60_000 })).toEqual({});
    const closed = { isClosed: () => true } as unknown as DesktopSurface;
    expect(await failureEvidence(closed, masker, { mode: 'take', msLeft: 60_000 })).toEqual({});
  });
});

describe('failure evidence and AI repair', () => {
  const ERP_KEY = 'desktop-signing-key-0123456789abcdef';
  const CLICK_SIGN_IN: DesktopScript = (() => {
    const d = structuredClone(EXPECTED);
    d.steps[3] = { intent: 'Click Sign in', click: { uia: { window: { exe: 'erpdemo.exe', title: 'ERP Demo - Sign in' }, path: [{ controlType: 'Button', automationId: 'btnSignIn', name: 'Sign in' }] } } };
    return d;
  })();
  const erpSigned = () => {
    const p = desktopProposal(CLICK_SIGN_IN);
    const s = signDesktopSteps({ proposal: p, key: ERP_KEY, approverId: 'owner@example.com', reviewedDigest: proposalDigest(p), writeSteps: [16] });
    if (!s.ok) throw new Error(s.reasons.join('; '));
    return { script: JSON.parse(JSON.stringify(s.row.steps)) as unknown, trust: { required: true, signature: s.row.signature, approvedBy: 'owner@example.com', key: ERP_KEY } };
  };
  const repairRun = async (model: ChatModel) => {
    runner = await FakeRunner.start({ app: 'erp', policy: ERP_POLICY, erpUi: 'v2' });
    return runDesktopTask({
      ...erpSigned(), runner: runner.endpoint, vars: ERP_VARS, secretVars: ['password'], defaultStepTimeoutMs: 400, budgetMs: 120_000, evidence: 'take',
      repair: { model, goal: 'Export the line items of a company as a CSV file' },
    });
  };

  it('is taken before the repair looks, and dropped when the repair succeeds', async () => {
    const r = await repairRun(fakeModel(V2_TURNS));
    if (!r.ok || r.lane !== 'agent') throw new Error(`expected a repair, got ${r.ok ? r.lane : `${r.code}: ${r.message}`}`);
    expect('evidence' in r || 'controls' in r || 'screenshot' in r).toBe(false);
    // The evidence's look was the first look of the run, before any repair-mode act.
    const first = runner!.requests.findIndex((q) => q.method === 'look');
    const repairAct = runner!.requests.findIndex((q) => q.method === 'act' && q.params.mode === 'repair');
    expect(first).toBeGreaterThan(-1);
    if (repairAct > -1) expect(first).toBeLessThan(repairAct);
  });

  it('stays on the item when the repair does not fix it', async () => {
    const r = failed(await repairRun(fakeModel([call('give_up', { reason: 'no control does what Sign in did' })])));
    expect(r.message).toContain('AI repair did not fix it');
    expect(r.evidence).toBe('picture');
    expect(r.controls).toContain('Window: ');
  });
});
