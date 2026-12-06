// The approval-by-email workflow's desktop approval for an AI repair: the whole list with what changed and the proof
// status per step, the comparison and the write ticks only from an approved version whose signature fits. With that
// version, what changed comes from the comparison only ("as approved / changed from / not in version N"); without it,
// from the run's own report ("retargeted / added by AI repair (as reported by the run)").
import { describe, expect, it } from 'vitest';
import * as engine from 'n8n-rpa-engine';
import type { IDataObject } from 'n8n-workflow';
import { EXPECTED } from '../../engine/test/fixtures/erp-steps.js';
import { repairStopReport } from '../../engine/src/desktop/repair/stop-report.js';
import { approvedStepTexts, desktopRepairEvidenceLine } from '../nodes/Playwright/format.js';
import { readSnippets } from '../scripts/build-templates.mjs';
import { desktopRepairedStepsJson } from '../nodes/Playwright/output.js';
import { stepSigner } from './step-keys.js';
import { byName, evaluate, jsonFormFields, load, render } from './template-harness.js';

const count = (text: string, part: string) => text.split(part).length - 1;
const t = load('approve-by-email.json');
const ask = byName(t, 'Ask for approval (desktop steps)').parameters as Record<string, unknown>;

/** Version 1 as approved (Save, step 16, a write) and its row as the steps table holds it. */
const v1Row = (() => {
  const p = engine.desktopProposal(EXPECTED);
  const s = engine.signDesktopSteps({ proposal: p, key: stepSigner(), approverId: 'owner@example.com', reviewedDigest: engine.proposalDigest(p), writeSteps: [16] });
  if (!s.ok) throw new Error(s.reasons.join('; '));
  return { name: 'erp-1', version: 1, status: 'active', steps: JSON.stringify(s.row.steps), signature: s.row.signature, approvedBy: 'owner@example.com', hash: s.row.hash };
})();

/** Version 2 as a repair proposes it: step 9 retargeted to Find (and what `edit` does after), no write marks, the proof's numbers. */
function repairVersion(
  proof: IDataObject = { replayed: 15, stoppedAt: 16, stoppedBecause: 'declared write', changedSteps: [9], addedSteps: [] },
  edit: (steps: typeof EXPECTED.steps) => typeof EXPECTED.steps = (x) => x,
) {
  const doc = structuredClone(EXPECTED);
  doc.version = 2;
  doc.steps[8] = { intent: 'Click Find', click: { uia: { window: { exe: 'erpdemo.exe', title: 'ERP Demo - Line items' }, path: [{ controlType: 'Button', automationId: 'btnFind', name: 'Find' }] } } };
  doc.steps = edit(doc.steps);
  const steps = engine.parseDesktopScript(doc);
  const proposal = {
    name: 'erp-1', baseVersion: 1, version: 2, steps, hash: engine.scriptHash(steps), changes: engine.desktopProposal(steps).changes, safetyFlags: engine.desktopSafetyFlags(steps),
    evidence: { count: 0, total: null, diff: { missing: [], extra: [] }, proof }, screenshots: {},
  };
  return proposal as never;
}

/** The Repaired steps item of that version. */
const repairItem = (...args: Parameters<typeof repairVersion>): IDataObject => desktopRepairedStepsJson(engine, repairVersion(...args), undefined, ['password']);

/**
 * What Check the approved version (Sign Steps, Check Only) gives for version 1's row: whether its signature fits and,
 * only when it does, the words of its steps (approvedStepTexts, as Check Only builds them; sign-steps.test.ts checks that).
 */
const checkOf = (fits: boolean) => ({
  checkOnly: true, approvedVersion: { version: 1, desktop: true, signatureFits: fits, ...(fits ? { stepTexts: approvedStepTexts(engine, JSON.parse(v1Row.steps)) } : {}) },
});
const scope = (item: IDataObject, fits: boolean | 'none', inUse: number[] = [1], baseStatus = 'active') => ({
  $: (name: string) => {
    if (name === 'The active version') return { isExecuted: true, all: () => (inUse.length ? inUse.map((version) => ({ json: { ...v1Row, version, status: 'active' } })) : [{ json: {} }]) };
    if (name === 'Settings') return { item: { json: { approvalTimeoutHours: 72 } } };
    if (name === 'The approved version') return { isExecuted: true, all: () => (fits === 'none' ? [] : [{ json: { ...v1Row, status: baseStatus } }]) };
    if (name === 'Check the approved version') return { isExecuted: true, all: () => (fits === 'none' ? [] : [{ json: checkOf(fits) }]) };
    return { item: { json: item } };
  },
});
const stepLine = (message: string, n: number) => message.split('\n').find((l) => l.startsWith(`${n}. `)) ?? '';

describe('the approval-by-email workflow: a desktop AI repair', () => {
  describe('where the repair stopped (an unsigned line from the caller)', () => {
    const LABEL = 'Where the repair stopped (as reported by the run): ';
    const mail = (stopLine: unknown) => render(String(ask.message), scope({ ...repairItem(), ...(stopLine === undefined ? {} : { stopLine }) }, true));
    const stopLineOf = (message: string) => message.split('\n').find((l) => l.startsWith(LABEL));

    it('shows the engine\'s longest real sentence whole, and nothing when the item has none (no empty line, no "undefined")', () => {
      const exe = 'Acme ERP Suite (x64) Enterprise Edition.exe';
      const longest = repairStopReport({ index: 8, reason: 'no_write_control', why: 'x', exe }, { stoppedAt: 4, stoppedBecause: 'looks like a write' }).stopLine;
      expect(longest.length).toBeLessThan(1500);
      expect(stopLineOf(mail(longest))).toBe(LABEL + longest);
      for (const absent of [undefined, '', '   ']) {
        const m = mail(absent);
        expect(m).not.toContain('Where the repair stopped');
        expect(m).not.toContain('undefined');
        expect(m).not.toMatch(/\n\n\n/);
      }
    });

    it('shows only a string: an object, a number or an array is left out', () => {
      for (const odd of [{ toString: 'x', a: 1 }, 42, ['a'], null, true]) {
        const m = mail(odd);
        expect(m).not.toContain('Where the repair stopped');
        expect(m).not.toContain('[object Object]');
      }
    });

    it('cuts a 5,000-character line to a fixed length', () => {
      const line = stopLineOf(mail('x'.repeat(5000)));
      expect(line).toBe(LABEL + 'x'.repeat(1500));
    });

    it('turns <, > and & into look-alike characters, keeps one line, and leaves no markup', () => {
      const line = stopLineOf(mail('a <b>bold</b> & "quoted"\nsecond line <script>'))!;
      expect(line).not.toMatch(/[<>&]/);
      expect(line).toContain('\u2039b\u203abold\u2039/b\u203a \uff06 "quoted" second line \u2039script\u203a');
    });
  });

  it('lists every step with its change mark and proof status, compares with the verified version 1 and starts its write ticked', () => {
    const item = repairItem();
    const message = render(String(ask.message), scope(item, true));
    // The proof and the instruction to mark writes: the run's own list of the steps it changed is not beside the
    // comparison, here or in the details.
    // Each says "as reported by the run" once, in its label.
    const proofAndMark = 'Proven in a fresh start of ErpDemo.exe: steps 1 to 15 ran; step 16 was found and not run (a write step). Check every step, and mark each step that saves, posts or submits as a write.';
    expect(message).toContain(`\nRepaired by AI (as reported by the run): ${proofAndMark}\n`);
    expect(message).toContain(`\nEvidence (as reported by the run): ${proofAndMark}\n`);
    const repairedLine = message.split('\n').find((l) => l.startsWith('Repaired by AI'))!;
    expect(count(repairedLine, '(as reported by the run)'), repairedLine).toBe(1);
    expect(message).not.toContain('The run reports that');
    expect(message).not.toContain('⚠ Version');
    expect(message).not.toContain('⚠ The run did not report');
    expect(message).toContain('erp-1: changed from the approved version 1: step 9: ');
    expect(message).toContain('(which steps are writes is not compared: you tick them again)');
    expect(message).toContain('Version 1 marked as writes, on steps the repair did not change: step 16. They start ticked.');
    expect(stepLine(message, 1)).toMatch(/\[as approved in version 1; ran in the proof\]$/);
    expect(stepLine(message, 9)).toMatch(/\[changed from version 1; ran in the proof\]$/);
    expect(stepLine(message, 16)).toMatch(/\[as approved in version 1; found in the proof, not run\]$/);
    expect(stepLine(message, 17)).toMatch(/\[as approved in version 1; not run in the proof\]$/);
    expect(message).toContain('tick the steps that save, send or submit (the ones your approved version marked start ticked on the steps the repair did not change: check them)');
    const fields = jsonFormFields(String(ask.jsonOutput), scope(item, true));
    const boxes = fields.find((f) => f.fieldType === 'checkbox')!;
    expect(boxes.fieldOptions!.values.map((v) => v.option)).toEqual(['Step 4: Press Enter in Password', 'Step 16: Click Save']);
    expect(boxes.defaultValue).toBe('Step 16: Click Save');
    expect(fields.find((f) => f.fieldType === 'text')!.defaultValue).toBeUndefined();
    expect(render(String((ask.options as IDataObject).responseFormDescription), scope(item, true))).toContain('the ones your approved version marked start ticked');
  });

  it('PROOF_PART keeps the proof part of the evidence line desktopRepairEvidenceLine builds, drops the run\'s list and "(as reported by the run)", and ends with the instruction to mark writes', () => {
    const piece = readSnippets().get('PROOF_PART');
    if (!piece) throw new Error('no PROOF_PART in snippets.js');
    const proofPart = evaluate(`={{ ${piece} }}`, {}) as (line: unknown) => string;
    const MARK = 'Check every step, and mark each step that saves, posts or submits as a write.';
    const cases: [IDataObject, string][] = [
      [{ replayed: 15, stoppedAt: 16, stoppedBecause: 'declared write', changedSteps: [9], addedSteps: [] }, 'steps 1 to 15 ran; step 16 was found and not run (a write step).'],
      [{ replayed: 13, stoppedAt: 14, stoppedBecause: 'looks like a write', changedSteps: [9, 13], addedSteps: [12, 14] }, 'steps 1 to 13 ran; step 14 was found and not run (it looks like a write).'],
      [{ replayed: 17, stoppedAt: null, changedSteps: [9], addedSteps: [] }, 'steps 1 to 17 ran (every step).'],
      [{ replayed: 0, stoppedAt: 1, stoppedBecause: 'declared write', changedSteps: [], addedSteps: [1] }, 'no step ran; step 1 was found and not run (a write step).'],
    ];
    for (const [proof, ran] of cases) {
      const line = desktopRepairEvidenceLine(repairVersion(proof));
      // The full line names the run's list and says it is the run's report; the cut leaves the proof and the
      // instruction, nothing of the list, and leaves "as reported by the run" to the email's labels.
      expect(line).toContain(' The run reports that AI repair retargeted ');
      expect(line).toContain('Proven in a fresh start of ErpDemo.exe (as reported by the run): ');
      const cut = proofPart(line);
      expect(cut, line).toBe(`Proven in a fresh start of ErpDemo.exe: ${ran} ${MARK}`);
      expect(cut).not.toMatch(/retargeted|added|reports that|taken out/);
      expect(count(cut, 'as reported by the run')).toBe(0);
      // The email's line with it: the label says it once.
      const item = repairItem(proof);
      const repairedLine = render(String(ask.message), scope(item, true)).split('\n').find((l) => l.startsWith('Repaired by AI'))!;
      expect(repairedLine).toBe(`Repaired by AI (as reported by the run): ${cut}`);
      expect(count(repairedLine, 'as reported by the run')).toBe(1);
    }
  });

  it('a repair that folded a menu step: the comparison alone says what changed, labels every step and runs in step order, with no warning when the run named the same steps', () => {
    // As the repair folds a menu header: version 1's step 12 (Click File) is gone, Click Reports and Click Continue are
    // new, step 13 is retargeted. The run reports steps 9 and 13 retargeted and 12 and 14 added, and no step taken out:
    // an honest report, whose step 12 the comparison calls changed (File to Reports), not added.
    const MAIN = { exe: 'erpdemo.exe', title: 'ERP Demo - Line items' };
    const item = repairItem(
      { replayed: 13, stoppedAt: 14, stoppedBecause: 'looks like a write', changedSteps: [9, 13], addedSteps: [12, 14] },
      (steps) => [
        ...steps.slice(0, 11),
        { intent: 'Click Reports', click: { uia: { window: MAIN, path: [{ controlType: 'MenuItem', name: 'Reports' }] } } },
        { intent: 'Click Export line items...', click: { uia: { window: { exe: 'erpdemo.exe', title: 'Reports' }, path: [{ controlType: 'MenuItem', name: 'Export line items...' }] } } },
        { intent: 'Click Continue', click: { uia: { window: { exe: 'ErpDemo.exe', title: 'Confirm export' }, path: [{ controlType: 'Button', automationId: 'btnConfirmExport', name: 'Continue' }] } } },
        ...steps.slice(13),
      ],
    );
    expect((item.steps as { steps: unknown[] }).steps).toHaveLength(18);
    const message = render(String(ask.message), scope(item, true));
    const proofOnly = 'Proven in a fresh start of ErpDemo.exe (as reported by the run): steps 1 to 13 ran; step 14 was found and not run (it looks like a write).';
    const proofCut = 'Proven in a fresh start of ErpDemo.exe: steps 1 to 13 ran; step 14 was found and not run (it looks like a write).';
    const mark = 'Check every step, and mark each step that saves, posts or submits as a write.';
    expect(message).toContain(`Repaired by AI (as reported by the run): ${proofCut} ${mark}\n`);
    expect(message).toContain(`\nEvidence (as reported by the run): ${proofCut} ${mark}\n`);
    expect(message).not.toContain('The run reports that');
    expect(message).not.toContain('every other step');
    // The comparison: step 12 changed (File to Reports), steps 9 and 13 changed, step 14 added. The run named the same
    // steps now (9, 12, 13 and 14), only step 12 as added: no warning.
    expect(message).toMatch(/\nerp-1: changed from the approved version 1: added: step 14; step 9: [^\n]*; step 12: [^\n]*; step 13: [^\n]*\. 18 steps now, 17 in the approved version\. \(which steps are writes is not compared: you tick them again\)\n/);
    expect(message).not.toContain('⚠ The run did not report');
    // Each step as it was and as it is now, in the order of the steps now.
    const at = (s: string) => message.indexOf(s);
    const order = ['\nStep 9 was: ', '\nStep 9 is now: ', '\nStep 12 was: Click File ', '\nStep 12 is now: Click Reports ', '\nStep 13 was: ', '\nStep 13 is now: ', '\nStep 14 (added) is now: Click Continue '];
    for (const s of order) expect(at(s), s).toBeGreaterThan(0);
    expect(order.map(at)).toEqual([...order.map(at)].sort((x, y) => x - y));
    // Every label from the comparison; whether the proof ran the step stays the proof's.
    for (const n of [1, 8, 10, 11]) expect(stepLine(message, n), String(n)).toMatch(/\[as approved in version 1; ran in the proof\]$/);
    for (const n of [9, 12, 13]) expect(stepLine(message, n), String(n)).toMatch(/\[changed from version 1; ran in the proof\]$/);
    expect(stepLine(message, 14)).toMatch(/\[not in version 1; found in the proof, not run\]$/);
    for (const n of [15, 17, 18]) expect(stepLine(message, n), String(n)).toMatch(/\[as approved in version 1; not run in the proof\]$/);
    expect(message).not.toContain('by AI repair (as reported by the run)');
    expect(message).toContain('Version 1 marked as writes, on steps the repair did not change: step 17. They start ticked.');
    // The review page: the same lines, in the same order.
    const page = render(String((ask.options as IDataObject).responseFormDescription), scope(item, true));
    const onPage = order.map((s) => page.indexOf(s.replace(/ $/, '')));
    for (const k of onPage) expect(k).toBeGreaterThan(0);
    expect(onPage).toEqual([...onPage].sort((x, y) => x - y));
    // No verified version: the run's report, as its own, and the labels from it.
    const none = render(String(ask.message), scope(item, false));
    expect(none).toContain(`Repaired by AI (as reported by the run): ${proofOnly} The run reports that AI repair retargeted steps 9 and 13 and added steps 12 and 14. It does not report steps taken out: check every step, and mark each step that saves, posts or submits as a write.\n`);
    expect(stepLine(none, 12)).toMatch(/\[added by AI repair \(as reported by the run\); ran in the proof\]$/);
    expect(stepLine(none, 13)).toMatch(/\[retargeted by AI repair \(as reported by the run\); ran in the proof\]$/);
    expect(none).not.toContain('⚠ The run did not report');
    expect(none).not.toContain('was: ');
  });

  it('the email and the review page show the step the repair retargeted as it was in version 1 and as it is now, in the words of the details of every step', () => {
    const item = repairItem();
    // Before: version 1's step 9 as Check the approved version words it from the stored row. Now: the item's change list
    // (the details of every step), which Sign Steps builds again from the steps before it signs.
    const was = engine.describeDesktopStep((JSON.parse(v1Row.steps) as { steps: never[] }).steps[8]);
    const now = String((item.changes as { now: string }[])[8].now);
    expect(was).toMatch(/^Click Search \(click "Button" id "btnSearch" name "Search" in window app "erpdemo\.exe" title "ERP Demo - Line items" or /);
    expect(now).toMatch(/^Click Find \(click "Button" id "btnFind" name "Find" in window app "erpdemo\.exe"/);
    const message = render(String(ask.message), scope(item, true));
    expect(message).toContain(`(which steps are writes is not compared: you tick them again)\nStep 9 was: ${was}\nStep 9 is now: ${now}\nVersion 1 marked as writes`);
    expect(message).toContain(`\nStep 9: ${now}\n`);
    // The review page: the same lines, escaped as HTML, before what a tick does.
    const html = (x: string) => x.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
    const page = render(String((ask.options as IDataObject).responseFormDescription), scope(item, true));
    expect(page).toMatch(/^Steps version 2 for erp-1\.\nerp-1: changed from the approved version 1: step 9: /);
    expect(page).toContain(` (which steps are writes is not compared: you tick them again)\nStep 9 was: ${html(was)}\nStep 9 is now: ${html(now)}\n Tick the steps that save, send or submit`);
    // No version that fits: no "was" in either.
    for (const fits of [false, 'none'] as const) {
      for (const out of [render(String(ask.message), scope(item, fits)), render(String((ask.options as IDataObject).responseFormDescription), scope(item, fits))]) {
        expect(out).not.toContain('was: ');
        expect(out).not.toContain('changed from the approved version');
      }
    }
  });

  it('a version whose signature does not fit (or none) is not compared, nothing starts ticked, and the item\'s own claims only label steps', () => {
    for (const fits of [false, 'none'] as const) {
      const item = repairItem();
      const message = render(String(ask.message), scope(item, fits));
      expect(message).toContain('erp-1: could not be compared with an approved version 1 whose signature fits: read every step, and tick its writes yourself.');
      expect(message).toContain('No step starts ticked.');
      // The run's report, as its own, and claiming nothing about the steps it does not name.
      expect(message).toContain('Repaired by AI (as reported by the run): Proven in a fresh start of ErpDemo.exe (as reported by the run): steps 1 to 15 ran; step 16 was found and not run (a write step). The run reports that AI repair retargeted step 9 and added no step. It does not report steps taken out: check every step, and mark each step that saves, posts or submits as a write.\n');
      expect(message).not.toContain('every other step');
      expect(stepLine(message, 9)).toMatch(/\[retargeted by AI repair \(as reported by the run\); ran in the proof\]$/);
      expect(stepLine(message, 16)).toMatch(/\[unchanged, as the repair reports it; found in the proof, not run\]$/);
      expect(message).toContain('(none is ticked for you)');
      const fields = jsonFormFields(String(ask.jsonOutput), scope(item, fits));
      // No write starts ticked (AI Repair starts ticked on every approval form, as the node defaults it).
      expect(fields.some((f) => f.fieldLabel !== 'AI Repair' && f.defaultValue !== undefined)).toBe(false);
    }
    // An item that hides its change: step 9 differs from the verified version, whatever the proof claims.
    const hiding = repairItem({ replayed: 15, stoppedAt: 16, stoppedBecause: 'declared write', changedSteps: [], addedSteps: [] });
    expect(stepLine(render(String(ask.message), scope(hiding, true)), 9)).toMatch(/\[changed from version 1; ran in the proof\]$/);
  });

  it('a repaired document nested deeper than 64 levels is not compared and starts nothing ticked; the engine refuses to sign it, naming the limit', () => {
    const item = repairItem();
    let deep: unknown = 'x';
    for (let k = 0; k < 3000; k++) deep = { n: deep };
    const doc = item.steps as { steps: IDataObject[] };
    doc.steps[0] = { ...doc.steps[0], deep } as IDataObject;
    const fields = jsonFormFields(String(ask.jsonOutput), scope(item, true));
    expect(fields.some((f) => f.fieldLabel !== 'AI Repair' && f.defaultValue !== undefined)).toBe(false);
    expect(() => engine.parseDesktopScript(item.steps)).toThrow('A step document may nest objects and lists at most 64 levels deep.');
  });

  it('a base that is no longer the version in use: a warning, no comparison, no ticks; claims that differ from the comparison: a warning', () => {
    for (const [inUse, status] of [[[3], 'superseded'], [[], 'superseded']] as [number[], string][]) {
      const item = repairItem();
      const message = render(String(ask.message), scope(item, true, inUse, status));
      expect(message).toContain(`⚠ Version 1 is no longer the one in use${inUse.length ? ' (version 3 is)' : ''}: the steps are not compared with it and no step starts ticked. Read every step.`);
      expect(message).toContain('could not be compared with an approved version 1');
      expect(message).toContain('(none is ticked for you)');
      expect(jsonFormFields(String(ask.jsonOutput), scope(item, true, inUse, status)).some((f) => f.fieldLabel !== 'AI Repair' && f.defaultValue !== undefined)).toBe(false);
    }
    // A run that leaves out a step that differs (step 9), and one that claims a step that does not differ (step 5, as
    // changed or as added): the warning, once, before the comparison.
    const WARN = '⚠ The run did not report every step that differs from version 1, or reported a step that does not differ: what changed is the comparison below. Read every step.';
    for (const claims of [{ changedSteps: [], addedSteps: [] }, { changedSteps: [9, 5], addedSteps: [] }, { changedSteps: [9], addedSteps: [5] }]) {
      const message = render(String(ask.message), scope(repairItem({ replayed: 15, stoppedAt: 16, stoppedBecause: 'declared write', ...claims }), true));
      expect(message, JSON.stringify(claims)).toContain(`\n${WARN}\nerp-1: changed from the approved version 1: step 9: `);
      expect(message.split(WARN)).toHaveLength(2);
    }
    // The same steps, in another order or with one named twice: no warning.
    for (const claims of [{ changedSteps: [9, 9], addedSteps: [] }, { changedSteps: [], addedSteps: [9] }]) {
      expect(render(String(ask.message), scope(repairItem({ replayed: 15, stoppedAt: 16, stoppedBecause: 'declared write', ...claims }), true)), JSON.stringify(claims)).not.toContain('⚠ The run did not report');
    }
  });

  it('the approval-by-email workflow sends a desktop repair for approval only as a higher version than the one in use; otherwise it records a refusal and stops with why', () => {
    const higher = String((byName(t, 'Higher than the version in use?').parameters as { conditions: { conditions: { leftValue: string }[] } }).conditions.conditions[0]!.leftValue);
    const check = (version: number, active: (number | undefined)[], repair = true) => evaluate(higher, { $: (name: string) => (name === 'The active version'
      ? { all: () => active.map((v) => ({ json: v === undefined ? {} : { version: v } })) } : { item: { json: { version, ...(repair ? { evidence: { proof: {} } } : {}) } } }) });
    expect(check(2, [1])).toBe(true);
    expect(check(1, [undefined])).toBe(true);
    expect(check(2, [2])).toBe(false);
    expect(check(2, [3])).toBe(false);
    // An import is approved as before (the import form gives it the next version; an approved import may replace a
    // higher one).
    expect(check(1, [2], false)).toBe(true);
    expect(byName(t, 'Record refusal').parameters).toMatchObject({ operation: 'update', columns: { value: { status: 'rejected' } } });
    expect(String((byName(t, 'Not a higher version').parameters as { errorMessage: string }).errorMessage)).toContain("'repaired desktop steps version '");
  });

  it('an import\'s desktop email reads as before: no repair line, no step labels, none ticked', () => {
    const p = engine.desktopProposal(EXPECTED);
    const item = desktopRepairedStepsJson(engine, p);
    const message = render(String(ask.message), scope(item, 'none'));
    expect(message).toContain('Not tried by the import: read every step before you approve.');
    expect(message).not.toContain('Repaired by AI');
    expect(message).not.toMatch(/\]\n/);
    expect(message).toContain('(none is ticked for you)');
  });

  it('a row target: the Repaired steps item, the email\'s steps and its change list name the grid, the column, the value or variable and the cell; a secret never', () => {
    const GRID = { controlType: 'DataGrid', automationId: 'gridResults' };
    const row = (column: string, equals: string, cell?: string) => ({ uia: { path: [GRID, { row: { column, equals, ...(cell ? { cell } : {}) } }] } });
    const steps = engine.parseDesktopScript({
      surface: 'desktop', name: 'erp-1', version: 2, app: { exe: 'ErpDemo.exe' },
      steps: [
        { intent: 'Open the document', doubleClick: row('Document', '{{var.document}}') },
        { intent: 'Pick the first document', click: row('Document', '1000-0007') },
        { intent: 'Read its status', read: { target: row('Document', '{{var.document}}', 'Status'), as: 'status' } },
        { intent: 'Pick by PIN', click: row('Customer', '{{var.pin}}') },
      ],
    });
    const proposal = {
      name: 'erp-1', baseVersion: 1, version: 2, steps, hash: engine.scriptHash(steps), changes: engine.desktopProposal(steps).changes, safetyFlags: engine.desktopSafetyFlags(steps),
      evidence: { count: 0, total: null, diff: { missing: [], extra: [] }, proof: { replayed: 0, stoppedAt: 1, stoppedBecause: 'declared write', changedSteps: [1], addedSteps: [] } }, screenshots: {},
    };
    const item = desktopRepairedStepsJson(engine, proposal as never, undefined, ['pin']);
    const where = 'the row of "gridResults" where';
    // The Repaired steps item (what the review page and Sign Steps read).
    expect((item.reviewSteps as { text: string }[]).map((r) => r.text)).toEqual([
      `Double-click ${where} "Document" is the variable document`,
      `Click ${where} "Document" is "1000-0007"`,
      `Read the "Status" cell of ${where} "Document" is the variable document`,
      `Click ${where} "Customer" is a secret value`,
    ]);
    // The email's numbered steps.
    const message = render(String(ask.message), scope(item, 'none'));
    expect(stepLine(message, 1)).toMatch(new RegExp(`^1\\. Double-click ${where} "Document" is the variable document `));
    expect(stepLine(message, 2)).toMatch(new RegExp(`^2\\. Click ${where} "Document" is "1000-0007" `));
    expect(stepLine(message, 3)).toMatch(new RegExp(`^3\\. Read the "Status" cell of ${where} "Document" is the variable document `));
    expect(stepLine(message, 4)).toMatch(new RegExp(`^4\\. Click ${where} "Customer" is a secret value `));
    // Its change list (the details of every step): the grid, the row's condition as the signed steps hold it, the cell.
    // As the email shows text: ">" as "›", and a zero-width space after each dot, so that nothing in it becomes a link.
    const mailed = (text: string) => text.split('>').join('›').split('.').join('.\u200b');
    expect(message).toContain(mailed('Step 1: Open the document (double-click "DataGrid" id "gridResults" > row where "Document" is "{{var.document}}")'));
    expect(message).toContain(mailed('Step 2: Pick the first document (click "DataGrid" id "gridResults" > row where "Document" is "1000-0007")'));
    expect(message).toContain(mailed('Step 3: Read its status (read "DataGrid" id "gridResults" > row where "Document" is "{{var.document}}", its "Status" cell as "status")'));
    expect(message).not.toContain('without a name');
  });
});
