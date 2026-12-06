import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScriptLaneInput, ScriptRun } from '../src/lane/script-lane.js';
import type { ProveInput, ProveResult } from '../src/prove/prove.js';
import { adoptDraft, statedIdPattern, type AdoptInput } from '../src/import/adopt.js';
import { runDraft } from '../src/lane/draft.js';
import { runTask, type TaskInput, type TaskResult } from '../src/lane/task.js';
import { checkTrust } from '../src/lane/trust.js';
import { buildProposal, filesEvidenceText, proposalDigest, UNVERIFIED_COUNT_FLAG } from '../src/proposal/proposal.js';
import { createMasker } from '../src/secrets/mask.js';
import { msUntilNextWindow } from '../src/secrets/totp.js';
import { scriptHash } from '../src/sign.js';
import { CANCELLED } from '../src/lane/script-lane.js';
import { IMPORT_EMPTY, IMPORT_NOT_ADOPTABLE, IMPORT_ROWS_NEED_ID, importCannotProve, ROWS_WITHHELD, IMPORT_PROOF_FAILED, IMPORT_REFUSES_WRITES, NOT_KEY_PAIR_APPROVAL, REPAIR_NEEDS_ID_AND_EXTRACT, UNSIGNED_WRITES } from '../src/messages.js';
import type { CodeProvider, PortalPolicy, Script, Step } from '../src/types.js';
import { fakeModel } from './fake-model.js';
import { ERP_CHECK, LOCAL, policyFor, SECRETS, TEST_VERIFY } from './helpers.js';

// No browser opens in this file: openSession is recorded and refused, the script lane and the proof are scripted per test.
const { sessions, lane, prove, task } = vi.hoisted(() => ({
  sessions: [] as unknown[],
  /** One-shot: the next runTask (draft mode's inner run) returns this result instead of running. */
  task: { next: undefined as unknown },
  /**
   * One-shot: the next startScriptLane returns this run instead of running (or the run this function gives, called with
   * the lane's input). Every call's input is recorded.
   */
  lane: { next: undefined as ScriptRun | ((input: ScriptLaneInput) => Promise<ScriptRun>) | undefined, seen: [] as ScriptLaneInput[] },
  /** The next proveScript result (default: a passing file proof). Every call's input is recorded. */
  prove: { next: undefined as ProveResult | undefined, seen: [] as ProveInput[] },
}));
vi.mock('../src/browser/session.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/browser/session.js')>();
  return {
    ...mod,
    openSession: async (opts: unknown) => {
      sessions.push(opts);
      throw new mod.BrowserUnavailableError('no browser in this test');
    },
  };
});
vi.mock('../src/lane/script-lane.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/lane/script-lane.js')>();
  return {
    ...mod,
    startScriptLane: async (input: ScriptLaneInput, opts?: Parameters<typeof mod.startScriptLane>[1]) => {
      // A code provider is a function: kept as is, beside the cloned rest.
      const { codeProvider, ...rest } = input;
      lane.seen.push({ ...structuredClone({ ...rest, signal: undefined }), ...(codeProvider ? { codeProvider } : {}) });
      const next = lane.next;
      lane.next = undefined;
      if (typeof next === 'function') return { run: await next(input) };
      return next ? { run: next } : mod.startScriptLane(input, opts);
    },
  };
});
vi.mock('../src/lane/task.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/lane/task.js')>();
  return {
    ...mod,
    runTask: async (input: Parameters<typeof mod.runTask>[0]) => {
      const next = task.next;
      task.next = undefined;
      return next ? (next as Awaited<ReturnType<typeof mod.runTask>>) : mod.runTask(input);
    },
  };
});
vi.mock('../src/prove/prove.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/prove/prove.js')>();
  return {
    ...mod,
    proveScript: async (input: ProveInput) => {
      prove.seen.push(input);
      const next = prove.next;
      prove.next = undefined;
      return next ?? passingFileProof();
    },
  };
});

const URL0 = 'http://portal.test';
const POLICY: PortalPolicy = { ...policyFor({ url: URL0, host: 'portal.test' }), allowedSubmits: [{ host: 'portal.test', path: '/acme/reports/export', method: 'POST' }] };
const SIGN_IN: Step = {
  intent: 'Sign in',
  signIn: { username: { label: 'Partner user ID' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } },
};
const DOWNLOAD: Step = { intent: 'Download with Export', download: { trigger: { role: 'button', name: 'Export' }, mime: ['text/csv'], check: ERP_CHECK } };
const EXTRACT: Step = { intent: 'Read the notices', extract: { scope: { css: 'main' }, idPattern: 'N26-\\d{4}' } };

function draftOf(steps: Step[]): Script {
  return { name: 'imported', version: 1, startUrl: `${URL0}/acme/login`, steps: [{ intent: 'Open the login page', goto: `${URL0}/acme/login` }, SIGN_IN, ...steps] };
}
const fileDraft = (extra: Step[] = []) => draftOf([...extra, DOWNLOAD]);
const adoptInput = (draft: Script, over: Partial<AdoptInput> = {}): AdoptInput => ({ draft, policy: POLICY, secrets: SECRETS, endpoint: LOCAL, ...over });
const taskInput = (script: unknown, over: Partial<TaskInput> = {}): TaskInput => ({ script, trust: { required: false }, policy: POLICY, secrets: SECRETS, endpoint: LOCAL, ...over });

function passingFileProof(): ProveResult {
  return {
    ok: true, rows: [], total: null, reasons: [], diff: { missing: [], extra: [] }, policyViolation: false, readPosts: [],
    file: { fileName: 'LINEITEMS_1000_2026-09-01_2026-09-30.csv', mimeType: 'text/csv', bytes: 120, columns: ['Document'], rows: 3 },
  };
}
const FILE = { fileName: 'LINEITEMS_1000.csv', mimeType: 'text/csv', data: Buffer.from('Document\n1\n'), binaryName: 'file_3' };
/** A script-lane success that read rows, downloaded a file and captured a screenshot. */
function laneSuccess(): ScriptRun {
  return {
    result: {
      ok: true, lane: 'script', name: 'imported', version: 1, hash: 'h', rows: [{ id: 'N26-0001', text: 'row' }], files: [FILE],
      outputs: [{ index: 2, verb: 'screenshot', binary: { name: 'screenshot_2', fileName: 's.png', mimeType: 'image/png', data: Buffer.from('png') } }],
      log: [], violations: [], blockedRequests: [], page: { url: `${URL0}/home`, title: 'Home', status: 200 }, verified: false, confirmed: false,
      writes: [], submitted: false, durationMs: 5,
    },
  };
}
const laneFailureRun = (code: 'policy_violation' | 'drift_detected', message: string): ScriptRun => ({
  result: { ok: false, code, message, violations: [], log: [], blockedRequests: [], durationMs: 5, version: 1, hash: 'h' },
});

beforeEach(() => {
  task.next = undefined;
  sessions.length = 0;
  lane.next = undefined;
  lane.seen.length = 0;
  prove.next = undefined;
  prove.seen.length = 0;
});

describe('adoption never writes', () => {
  const writers: [string, Step][] = [
    ['a submit', { intent: 'Send', submit: { button: { role: 'button', name: 'Send' }, path: '/acme/reports/export' } }],
    ['a download through a form', { intent: 'Export', download: { trigger: { role: 'button', name: 'Export CSV' }, via: { path: '/acme/reports/export' }, check: ERP_CHECK } }],
    ['a submit inside paginate', {
      intent: 'Every page', paginate: { next: { text: 'Next' }, until: 'absent', max: 3, each: [{ intent: 'Send', submit: { button: { text: 'Go' }, path: '/acme/reports/export' } }] },
    } as Step],
  ];
  it.each(writers)('a draft with %s is refused before the browser, without a proposal', async (_name, step) => {
    const r = await adoptDraft(adoptInput(fileDraft([step])));
    expect(r).toMatchObject({ ok: false, code: 'policy_violation', message: IMPORT_REFUSES_WRITES });
    expect(r).not.toHaveProperty('proposal');
    // Draft mode on its own refuses it too (defence in depth): no lane, no session.
    const t = await runDraft(taskInput(fileDraft([step])));
    expect(t).toMatchObject({ ok: false, code: 'policy_violation', message: IMPORT_REFUSES_WRITES, configError: true });
    expect(lane.seen).toEqual([]);
    expect(sessions).toEqual([]);
    expect(prove.seen).toEqual([]);
  });

  it('every adoption session uses the no-write policy, and a write the lane hits ends without a proof or proposal', async () => {
    lane.next = laneFailureRun('policy_violation', 'Click Export: a blocked request was attempted (POST portal.test/acme/reports/export)');
    const r = await adoptDraft(adoptInput(fileDraft()));
    expect(r).toMatchObject({ ok: false, code: 'policy_violation' });
    expect(r).not.toHaveProperty('proposal');
    expect(prove.seen).toEqual([]);
    const [seen] = lane.seen;
    expect(seen.policy).toMatchObject({ allowedSubmits: [], writeMode: 'fatal', frameHostWrites: false, submitsFromSteps: false, refuseDestructiveNavigation: true });
    expect(seen.policy.writeWindow).toBeUndefined();
    // The proof runs under the no-write policy too.
    lane.next = laneSuccess();
    await adoptDraft(adoptInput(fileDraft(), { policy: { ...POLICY, writeWindow: { step: 2, maxPosts: 3, hosts: ['portal.test'] } } }));
    expect(prove.seen[0].policy).toMatchObject({ allowedSubmits: [], writeMode: 'fatal', submitsFromSteps: false });
    expect(prove.seen[0].policy.writeWindow).toBeUndefined();
  });

  it('a script-lane success that says a write left the browser never becomes a proposal', async () => {
    const run = laneSuccess();
    if (run.result.ok) run.result.submitted = true;
    lane.next = run;
    const r = await adoptDraft(adoptInput(fileDraft()));
    expect(r).toMatchObject({ ok: false, code: 'policy_violation', message: IMPORT_REFUSES_WRITES });
    expect(prove.seen).toEqual([]);
  });

  it('a proof that hits a blocked request is a policy violation without a proposal', async () => {
    lane.next = laneSuccess();
    prove.next = { ...passingFileProof(), ok: false, reasons: ['prove attempted a blocked request'], policyViolation: true };
    const r = await adoptDraft(adoptInput(fileDraft()));
    expect(r).toMatchObject({ ok: false, code: 'policy_violation' });
    expect(r).not.toHaveProperty('proposal');
  });
});

describe('draft mode', () => {
  it('draft mode allows signIn but nothing else unsigned', async () => {
    lane.next = laneSuccess();
    const r = await runDraft(taskInput(fileDraft()));
    expect(r.ok).toBe(true);
    const [seen] = lane.seen;
    expect(seen.trust).toEqual({ required: false, allowUnsignedWrites: true });
    // The gate the lane runs admits the sign-in under that trust...
    expect(checkTrust(seen.script, seen.trust, { policy: seen.policy, firstRun: false })).toEqual({ ok: true, signed: false });
    // ...and the same document outside draft mode, unsigned, is refused before the browser as before.
    const plain = await runTask(taskInput(fileDraft()));
    expect(plain).toMatchObject({ ok: false, code: 'script_untrusted', message: UNSIGNED_WRITES });
    expect(sessions).toEqual([]);
  });

  it('nothing is delivered from an adoption run', async () => {
    lane.next = laneSuccess();
    const r = await runDraft(taskInput(fileDraft()));
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.rows).toEqual([]);
    expect(r.files).toEqual([]);
    expect(r.outputs).toEqual([]);
    // adoptDraft returns only the proposal and what describes it.
    lane.next = laneSuccess();
    const a = await adoptDraft(adoptInput(fileDraft()));
    if (!a.ok) throw new Error(JSON.stringify(a));
    expect(Object.keys(a).sort()).toEqual(['digest', 'durationMs', 'lane', 'llmCalls', 'ok', 'proposal']);
    expect(JSON.stringify(a)).not.toContain('N26-0001');
  });

  it('a draft the import gave another version (a change) is proposed at that version, still with no base', async () => {
    lane.next = laneSuccess();
    const a = await adoptDraft(adoptInput({ ...fileDraft(), version: 2 }));
    if (!a.ok) throw new Error(JSON.stringify(a));
    expect(a.proposal).toMatchObject({ version: 2, baseVersion: null });
    expect(a.proposal.steps.version).toBe(2);
    expect(a.proposal.hash).toBe(scriptHash(a.proposal.steps));
    expect(a.digest).toBe(proposalDigest(a.proposal));
  });

  it('empty or unparseable drafts are refused before the browser', async () => {
    expect(await runDraft(taskInput([]))).toMatchObject({ ok: false, code: 'policy_violation', message: IMPORT_EMPTY, configError: true });
    expect(await runDraft(taskInput({ steps: [{ intent: 'x', bogus: 1 }] }))).toMatchObject({ ok: false, code: 'policy_violation', configError: true });
    expect(await runDraft(taskInput('{"steps":[]}'))).toMatchObject({ ok: false, code: 'policy_violation' });
    expect(lane.seen).toEqual([]);
    expect(sessions).toEqual([]);
  });

  it('trust input never reaches draft mode, and runTask ignores a draft key of any value', async () => {
    lane.next = laneSuccess();
    const bogus = { required: true, signature: 'not-a-signature', approvedBy: 'x', verify: TEST_VERIFY, expect: { name: 'other', version: 9 } };
    // DraftTaskInput has no trust; one smuggled in from untyped code is not read.
    const r = await runDraft({ ...taskInput(fileDraft()), trust: bogus } as never);
    expect(r.ok).toBe(true);
    expect(lane.seen[0].trust).toEqual({ required: false, allowUnsignedWrites: true });
    // runTask has no draft mode: whatever `draft` holds, the document meets the ordinary gate with the caller's trust.
    for (const draft of [true, 'true', 1, {}, [true]]) {
      expect(await runTask({ ...taskInput(fileDraft()), draft } as never)).toMatchObject({ ok: false, code: 'script_untrusted', message: UNSIGNED_WRITES });
      expect(await runTask({ ...taskInput(fileDraft(), { trust: bogus }), draft } as never)).toMatchObject({ ok: false, code: 'script_untrusted', message: NOT_KEY_PAIR_APPROVAL });
    }
    expect(lane.seen.filter((s) => s.trust.allowUnsignedWrites === true)).toHaveLength(1);
    expect(sessions).toEqual([]);
    // Draft mode is not part of the package: only adoptDraft reaches it.
    const api = await import('../src/index.js');
    expect(api).toHaveProperty('adoptDraft');
    for (const name of ['runDraft', 'draftWrites', 'adoptableKind']) expect(api).not.toHaveProperty(name);
  });
});

describe('what can be adopted', () => {
  const UNCHECKED = 'the download in step 3 has no check that names the file or its columns (check.name or check.columns), so the replay cannot tell the right file from a wrong one';
  const cases: [string, Script, AdoptInput['output'] | undefined, string][] = [
    ['no rows and no file', draftOf([{ intent: 'Open Reports', click: { role: 'link', name: 'Reports' } }]), undefined, IMPORT_NOT_ADOPTABLE],
    ['an ID Pattern but no extract step', draftOf([{ intent: 'Open Reports', click: { role: 'link', name: 'Reports' } }]), { idPattern: 'N26-\\d{4}' },
      `${IMPORT_NOT_ADOPTABLE} Rows need an ID Pattern and an extract or table step.`],
    ['a download without a check', draftOf([{ intent: 'Export', download: { trigger: { role: 'button', name: 'Export' } } }]), undefined, importCannotProve('download 1 file', UNCHECKED)],
    ['a check that names neither the file nor its columns', draftOf([{ intent: 'Export', download: { trigger: { role: 'button', name: 'Export' }, check: { minRows: 1 } } }]), undefined,
      importCannotProve('download 1 file', UNCHECKED)],
    ['a download and an extract', draftOf([EXTRACT, DOWNLOAD]), { idPattern: 'N26-\\d{4}' },
      importCannotProve('read rows and download 1 file', 'a replay proves rows or files, not both in one step list')],
    ['a download inside paginate', draftOf([{ intent: 'Pages', paginate: { next: { text: 'Next' }, until: 'absent', max: 2, each: [DOWNLOAD] } } as Step]), undefined,
      importCannotProve('download 1 file', 'a download or screenshot inside paginate (step 3) repeats, so the replay cannot tell what to expect')],
    ['a PDF beside two downloads', draftOf([DOWNLOAD, { intent: 'Save', pdf: {} } as Step, DOWNLOAD]), undefined,
      importCannotProve('download 2 files and save 1 PDF', 'a replay cannot prove a PDF or read step (step 4)')],
  ];
  it.each(cases)('a non-adoptable draft (%s) says what the steps do and why they cannot be proved', async (_name, draft, output, message) => {
    const r = await adoptDraft(adoptInput(draft, output ? { output } : {}));
    expect(r).toMatchObject({ ok: false, code: 'policy_violation', adoptable: false, configError: true, message });
    expect(lane.seen).toEqual([]);
    expect(sessions).toEqual([]);
  });

  it('the texts', () => {
    expect(IMPORT_NOT_ADOPTABLE).toBe('These steps read no rows, download no file and take no screenshot, so there is nothing to prove: the draft is returned for review but cannot be signed.');
    expect(importCannotProve('download 3 files', 'reasons')).toBe('These steps download 3 files, but reasons: the draft is returned for review but cannot be signed.');
  });

  it('several checked downloads, or a screenshot, are proved together: each file and screenshot with its step number', async () => {
    const shot = { intent: 'Keep a screenshot', screenshot: { capture: 'viewport' } } as Step;
    const csv = (step: number) => ({ step, fileName: 'LINEITEMS_1000.csv', mimeType: 'text/csv', bytes: 120, columns: ['Document'], rows: 3 });
    // draftOf puts the start page and the sign-in first: the steps given here are steps 3 on.
    const cases: [Step[], ReturnType<typeof csv>[], number[]][] = [[[DOWNLOAD, DOWNLOAD], [csv(3), csv(4)], []], [[shot, DOWNLOAD], [csv(4)], [3]], [[shot], [], [3]]];
    for (const [steps, files, screenshots] of cases) {
      lane.next = laneSuccess();
      prove.next = { ok: true, rows: [], total: null, reasons: [], diff: { missing: [], extra: [] }, policyViolation: false, readPosts: [], files, screenshots };
      const r = await adoptDraft(adoptInput(draftOf(steps)));
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(prove.seen.at(-1)).toMatchObject({ expectFiles: true });
      expect(prove.seen.at(-1)!.expectFile).toBeUndefined();
      expect(r.proposal.evidence).toEqual({ count: 0, total: null, diff: { missing: [], extra: [] }, files, screenshots });
      // A file is the evidence, as for one download: no "count unverified" flag.
      expect(r.proposal.safetyFlags).not.toContain(UNVERIFIED_COUNT_FLAG);
      expect(r.digest).toBe(proposalDigest(r.proposal));
    }
    // A proof whose evidence Sign Steps would not take is no proof: the one rule (filesEvidenceProblem) for both.
    lane.next = laneSuccess();
    prove.next = { ok: true, rows: [], total: null, reasons: [], diff: { missing: [], extra: [] }, policyViolation: false, readPosts: [], files: [csv(3)], screenshots: [] };
    const short = await adoptDraft(adoptInput(draftOf([DOWNLOAD, DOWNLOAD])));
    expect(short).toMatchObject({ ok: false, code: 'incomplete', message: `${IMPORT_PROOF_FAILED}. Reason: the download of step 4 is missing` });
    expect(filesEvidenceText({ files: [{ step: 3, fileName: 'a.csv', mimeType: 'text/csv', bytes: 12, columns: null, rows: 2 }, { step: 7, fileName: 'b.xlsx', mimeType: 'application/zip', bytes: 900, columns: null, rows: null }], screenshots: [5] }))
      .toBe('Proven in a fresh browser: step 3 downloaded "a.csv" (text/csv, 12 bytes, 2 rows), step 5 took a screenshot and step 7 downloaded "b.xlsx" (application/zip, 900 bytes); every file passed the checks its step declares');
    expect(filesEvidenceText({ files: [], screenshots: [4] })).toBe('Proven in a fresh browser: step 4 took a screenshot');
    // One row is "1 row".
    expect(filesEvidenceText({ files: [{ step: 2, fileName: 'one.csv', mimeType: 'text/csv', bytes: 23, columns: null, rows: 1 }], screenshots: [] }))
      .toBe('Proven in a fresh browser: step 2 downloaded "one.csv" (text/csv, 23 bytes, 1 row); every file passed the checks its step declares');
  });

  it('a rows draft with an ID Pattern and an extract step is adopted; its proof judges rows', async () => {
    lane.next = laneSuccess();
    prove.next = { ok: true, rows: [{ id: 'N26-0001' }], total: 1, reasons: [], diff: { missing: [], extra: ['N26-0001'] }, policyViolation: false, readPosts: [] };
    const r = await adoptDraft(adoptInput(draftOf([EXTRACT]), { output: { idPattern: 'N26-\\d{4}' } }));
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(prove.seen[0].expectFile).toBeUndefined();
    expect(prove.seen[0].output).toEqual({ idPattern: 'N26-\\d{4}' });
    // There are no agent rows to compare with: the evidence carries no ID list.
    expect(r.proposal.evidence).toEqual({ count: 1, total: 1, diff: { missing: [], extra: [] } });
  });

  it('steps that state their own ID Pattern are adopted with it: nothing else is asked; an ID Pattern given wins', async () => {
    const table: Step = { intent: 'Read the grid', extractTable: { table: { role: 'grid' }, idPattern: '19\\d{8}' } };
    const paged: Step = { intent: 'Pages', paginate: { next: { text: 'Next' }, until: 'absent', max: 2, each: [EXTRACT] } } as Step;
    expect(statedIdPattern(draftOf([EXTRACT]))).toBe('N26-\\d{4}');
    expect(statedIdPattern(draftOf([paged, EXTRACT]))).toBe('N26-\\d{4}');
    expect(statedIdPattern(draftOf([paged, table]))).toBe('(?:N26-\\d{4})|(?:19\\d{8})');
    expect(statedIdPattern(draftOf([EXTRACT, { intent: 'Read more', extract: { scope: { css: 'main' }, item: { css: 'li' } } }]))).toBeUndefined();
    expect(statedIdPattern(draftOf([DOWNLOAD]))).toBeUndefined();
    const cases: [AdoptInput['output'], string][] = [[undefined, 'N26-\\d{4}'], [{ requiredFields: ['id'] }, 'N26-\\d{4}'], [{ idPattern: 'N26-\\d+' }, 'N26-\\d+']];
    for (const [output, want] of cases) {
      lane.next = laneSuccess();
      prove.next = { ok: true, rows: [{ id: 'N26-0001' }], total: 1, reasons: [], diff: { missing: [], extra: [] }, policyViolation: false, readPosts: [] };
      const r = await adoptDraft(adoptInput(draftOf([paged]), output ? { output } : {}));
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(prove.seen.at(-1)!.output).toEqual({ ...output, idPattern: want });
      expect(lane.seen.at(-1)!.output).toEqual({ ...output, idPattern: want });
    }
  });

  it('rows without an ID Pattern are refused before the browser, and the refusal names the field', async () => {
    const plain: Step = { intent: 'Read the list', extract: { scope: { css: 'main' }, item: { css: 'li' } } };
    for (const draft of [draftOf([plain]), draftOf([EXTRACT, plain])]) {
      const r = await adoptDraft(adoptInput(draft));
      expect(r).toMatchObject({ ok: false, code: 'policy_violation', adoptable: false, configError: true, message: IMPORT_ROWS_NEED_ID });
    }
    expect(IMPORT_ROWS_NEED_ID).toContain('Give each extract and extractTable step an idPattern');
    expect(lane.seen).toEqual([]);
    expect(sessions).toEqual([]);
  });
});

describe('the adoption flow', () => {
  it('a clean run is proved in a fresh browser with no model and becomes version 1', async () => {
    lane.next = laneSuccess();
    const model = fakeModel([]);
    const r = await adoptDraft(adoptInput(fileDraft(), { vars: { company: '1000' }, saveTrace: 'never', repair: { model, goal: 'export' } }));
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r).toMatchObject({ lane: 'script', llmCalls: 0 });
    expect(model.invocations).toEqual([]);
    expect(prove.seen).toHaveLength(1);
    const p = prove.seen[0];
    expect(p).toMatchObject({ expectFile: true, trace: false, vars: { company: '1000' }, agentRows: [] });
    expect(p.checkFallbacksFrom).toBeUndefined();
    expect(p.storageState).toBeUndefined();
    expect(p.script).toEqual(fileDraft());
    expect(r.proposal).toMatchObject({ name: 'imported', baseVersion: null, version: 1, steps: fileDraft() });
    expect(r.proposal.evidence.file?.rows).toBe(3);
    expect(r.proposal.safetyFlags).toContain('new download step');
    expect(r.proposal.changes.every((c) => c.was === null)).toBe(true);
    expect(r.digest).toBe(proposalDigest(r.proposal));
  });

  it('a draft without a version is proved and proposed as version 1', async () => {
    lane.next = laneSuccess();
    const { version: _v, ...unversioned } = fileDraft();
    const r = await adoptDraft(adoptInput(unversioned as Script));
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(prove.seen[0].script.version).toBe(1);
    expect(r.proposal.version).toBe(1);
  });

  it('a sign-in that takes its code from a workflow: the run and the proof ask it through the adoption, and a code it gave makes the proof wait from its own start', async () => {
    let answeredAt = 0;
    const provider: CodeProvider = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      answeredAt = Date.now();
      return '123456';
    };
    const totp = { field: { label: 'Authentication code' }, submit: { role: 'button', name: 'Verify' }, source: 'workflow' as const };
    const draft = fileDraft();
    draft.steps = draft.steps.map((s) => ('signIn' in s ? { ...s, signIn: { ...s.signIn, totp } } : s));
    const { totpSecret: _seed, ...noSeed } = SECRETS;
    let runEnd = 0;
    lane.next = async (input) => {
      // The run asks the code provider the adoption gave it: the workflow's own answer.
      expect(await input.codeProvider?.({ requestedAt: new Date().toISOString() })).toBe('123456');
      await new Promise((resolve) => setTimeout(resolve, 20));
      runEnd = Date.now();
      return laneSuccess();
    };
    const r = await adoptDraft(adoptInput(draft, { secrets: noSeed, codeProvider: provider, codeTimeoutMs: 45_000 }));
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(lane.seen[0]).toMatchObject({ codeTimeoutMs: 45_000 });
    expect(prove.seen[0]).toMatchObject({ codeTimeoutMs: 45_000 });
    // Counted from the proof's start, after the run: later than the answer, and later still than the question.
    expect(answeredAt).toBeGreaterThan(0);
    expect(prove.seen[0].freshTotpAfter).toBeGreaterThanOrEqual(runEnd);
    // The adoption's own code time, for the next adoption, is no earlier than that.
    expect(r.codeTypedAt).toBeGreaterThanOrEqual(prove.seen[0].freshTotpAfter ?? Infinity);
    expect(await prove.seen[0].codeProvider?.({ requestedAt: new Date().toISOString() })).toBe('123456');
    expect(r.proposal.steps.steps.find((s) => 'signIn' in s)).toMatchObject({ signIn: { totp: { source: 'workflow' } } });
    // A run the site asked no code: the provider was never asked, the proof does not wait, and no code is reported.
    lane.next = laneSuccess();
    const quiet = await adoptDraft(adoptInput(draft, { secrets: noSeed, codeProvider: provider }));
    expect(quiet.ok).toBe(true);
    expect(prove.seen[1].freshTotpAfter).toBeUndefined();
    expect(quiet).not.toHaveProperty('codeTypedAt');
  });

  describe('sign-in codes from the TOTP Secret: the proof never types the run\'s, the next adoption never types the adoption\'s', () => {
    const codeDraft = (): Script => {
      const draft = fileDraft();
      const totp = { field: { label: 'Authentication code' }, submit: { role: 'button', name: 'Verify' } };
      draft.steps = draft.steps.map((s) => ('signIn' in s ? { ...s, signIn: { ...s.signIn, totp } } : s));
      return draft;
    };
    const ranClean = (over: { codeTypedAt?: unknown } = {}): TaskResult => ({ ...(laneSuccess().result as Extract<TaskResult, { lane: 'script'; ok: true }>), ...over } as TaskResult);
    const proofTyped = (codeTypedAt: number | null): ProveResult => ({ ...passingFileProof(), codeTypedAt });

    it('a run that typed a code: the proof waits for the window after that code; steps without a code step never wait', async () => {
      const typedAt = Date.now() - 4000;
      task.next = ranClean({ codeTypedAt: typedAt });
      expect((await adoptDraft(adoptInput(codeDraft()))).ok).toBe(true);
      expect(prove.seen[0].freshTotpAfter).toBe(typedAt);
      task.next = ranClean({ codeTypedAt: typedAt });
      expect((await adoptDraft(adoptInput(fileDraft()))).ok).toBe(true);
      expect(prove.seen[1].freshTotpAfter).toBeUndefined();
    });

    it('a run the site asked no code: the proof does not wait', async () => {
      task.next = ranClean({ codeTypedAt: null });
      expect((await adoptDraft(adoptInput(codeDraft()))).ok).toBe(true);
      expect(prove.seen[0].freshTotpAfter).toBeUndefined();
    });

    it('a run that does not say whether it typed a code counts as having typed one just now', async () => {
      const before = Date.now();
      task.next = ranClean();
      expect((await adoptDraft(adoptInput(codeDraft()))).ok).toBe(true);
      expect(prove.seen[0].freshTotpAfter).toBeGreaterThanOrEqual(before);
      // Without a TOTP Secret no code can come from it.
      const { totpSecret: _seed, ...noSeed } = SECRETS;
      task.next = ranClean();
      expect((await adoptDraft(adoptInput(codeDraft(), { secrets: noSeed }))).ok).toBe(true);
      expect(prove.seen[1].freshTotpAfter).toBeUndefined();
    });

    it.each([['NaN', NaN], ['a string', String(Date.now() - 4000)], ['0', 0], ['a negative time', -1], ['a future time', Date.now() + 3_600_000]])(
      'a reported code time that is %s counts as not known: the proof waits from now',
      async (_label, codeTypedAt) => {
        const before = Date.now();
        task.next = ranClean({ codeTypedAt });
        expect((await adoptDraft(adoptInput(codeDraft()))).ok).toBe(true);
        expect(prove.seen[0].freshTotpAfter).toBeGreaterThanOrEqual(before);
        expect(prove.seen[0].freshTotpAfter).toBeLessThanOrEqual(Date.now());
      },
    );

    it('the adoption reports the later of its run\'s and its proof\'s codes, none when neither typed one, and now after a run that failed', async () => {
      const runCode = Date.now() - 40_000;
      const proofCode = Date.now() - 1000;
      task.next = ranClean({ codeTypedAt: runCode });
      prove.next = proofTyped(proofCode);
      expect(await adoptDraft(adoptInput(codeDraft()))).toMatchObject({ ok: true, codeTypedAt: proofCode });
      task.next = ranClean({ codeTypedAt: null });
      prove.next = proofTyped(null);
      expect(await adoptDraft(adoptInput(codeDraft()))).not.toHaveProperty('codeTypedAt');
      // A run refused before its browser opened typed nothing; any other failed run may have typed a code.
      task.next = { ok: false, code: 'policy_violation', message: 'refused', configError: true, lane: 'script', violations: [], log: [], blockedRequests: [], durationMs: 1 } satisfies TaskResult;
      expect(await adoptDraft(adoptInput(codeDraft()))).not.toHaveProperty('codeTypedAt');
      const before = Date.now();
      lane.next = laneFailureRun('drift_detected', 'Click Export: no element');
      const failed = await adoptDraft(adoptInput(codeDraft()));
      expect(failed).toMatchObject({ ok: false, code: 'drift_detected' });
      expect(failed.codeTypedAt).toBeGreaterThanOrEqual(before);
    });

    it('after an earlier code on the same Site Login, the run waits for the next window: a cancel ends that wait before the run starts', async () => {
      // Far enough from the end of a window that the wait outlasts the cancel below.
      if (msUntilNextWindow(Date.now()) < 1000) await new Promise((resolve) => setTimeout(resolve, msUntilNextWindow(Date.now()) + 100));
      for (const earlier of [Date.now(), NaN]) {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 30);
        const t0 = Date.now();
        lane.next = laneSuccess();
        expect(await adoptDraft(adoptInput(codeDraft(), { freshTotpAfter: earlier, signal: ac.signal }))).toMatchObject({ ok: false, code: 'incomplete', message: CANCELLED });
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(lane.seen).toEqual([]);
      }
      // A code from an earlier window, or steps without a code step: the run starts at once.
      const t0 = Date.now();
      lane.next = laneSuccess();
      expect((await adoptDraft(adoptInput(codeDraft(), { freshTotpAfter: Date.now() - 60_000 }))).ok).toBe(true);
      lane.next = laneSuccess();
      expect((await adoptDraft(adoptInput(fileDraft(), { freshTotpAfter: Date.now() }))).ok).toBe(true);
      expect(lane.seen).toHaveLength(2);
      expect(Date.now() - t0).toBeLessThan(1000);
    });
  });

  it('a failed proof reports its reason and gives no proposal', async () => {
    lane.next = laneSuccess();
    prove.next = { ...passingFileProof(), ok: false, reasons: ['Download with Export: no file arrived'], failureCode: 'drift_detected' };
    const r = await adoptDraft(adoptInput(fileDraft()));
    expect(r).toMatchObject({ ok: false, code: 'incomplete', lane: 'script', message: `${IMPORT_PROOF_FAILED}. Reason: Download with Export: no file arrived` });
    expect(r).not.toHaveProperty('proposal');
    // A login failure in the proof keeps its code (the node's login breaker).
    lane.next = laneSuccess();
    prove.next = { ...passingFileProof(), ok: false, reasons: ['Sign in: rejected'], failureCode: 'login_failed' };
    expect(await adoptDraft(adoptInput(fileDraft()))).toMatchObject({ ok: false, code: 'login_failed' });
  });

  it('a repair whose proof failed names the proof, not Deliver Unconfirmed Rows', async () => {
    // The scripted run stands in for the agent lane's failure: adoptDraft reads only its message.
    lane.next = { result: { ok: false, code: 'incomplete', message: `${ROWS_WITHHELD}. Reason: a zero-row proof cannot confirm recorded steps`, violations: [], log: [], blockedRequests: [], durationMs: 1 } };
    const r = await adoptDraft(adoptInput(draftOf([EXTRACT]), { output: { idPattern: 'N26-\\d{4}' }, repair: { model: fakeModel([]), goal: 'rows' } }));
    expect(r).toMatchObject({ ok: false, code: 'incomplete', message: `${IMPORT_PROOF_FAILED}. Reason: a zero-row proof cannot confirm recorded steps` });
  });

  it('a cancelled adoption does not start the proof', async () => {
    const ac = new AbortController();
    lane.next = laneSuccess();
    // The run itself finished; the caller cancelled right after.
    const r = adoptDraft(adoptInput(fileDraft(), { signal: ac.signal }));
    ac.abort();
    expect(await r).toMatchObject({ ok: false, code: 'incomplete', message: CANCELLED });
    expect(prove.seen).toEqual([]);
  });

  it('a healed draft is proposed as a first version: the whole document is reviewed', async () => {
    // The agent lane's proposal is built on the draft as its base (version 2, base 1), as runTask's repair path builds it.
    const healed: Script = { ...fileDraft(), version: 2 };
    healed.steps.splice(2, 0, { intent: 'Click G/L Line Items', click: { role: 'button', name: 'G/L Line Items', exact: true } });
    const agentProposal = buildProposal({ base: fileDraft(), script: healed, prove: passingFileProof(), safetyFlags: ['repair flag'], masker: createMasker([]) });
    // Against the draft, the approver would see only the one step the repair added.
    expect(agentProposal.changes).toHaveLength(1);
    expect(agentProposal.baseVersion).toBe(1);
    task.next = {
      ok: true, lane: 'agent', name: 'imported', version: 1, hash: 'h', rows: [], files: [], page: { url: URL0, title: '', status: 200 }, outputs: [],
      confirmed: true, proposal: agentProposal, digest: proposalDigest(agentProposal), agentLog: [], log: [], violations: [], blockedRequests: [],
      tokens: 10, llmCalls: 3, durationMs: 1, note: 'done', transcript: [], submitted: false,
    } satisfies TaskResult;
    const r = await adoptDraft(adoptInput(fileDraft(), { repair: { model: fakeModel([]), goal: 'export' } }));
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r).toMatchObject({ lane: 'agent', llmCalls: 3 });
    const p = r.proposal;
    expect(p).toMatchObject({ name: 'imported', baseVersion: null, version: 1 });
    expect(p.steps).toEqual({ ...healed, version: 1 });
    expect(p.hash).toBe(scriptHash(p.steps));
    expect(p.changes).toHaveLength(p.steps.steps.length);
    expect(p.changes.every((c) => c.was === null)).toBe(true);
    expect(p.safetyFlags).toContain('new download step');
    expect(p.safetyFlags).toContain('new host: portal.test');
    expect(p.safetyFlags).toContain('repair flag');
    expect(new Set(p.safetyFlags).size).toBe(p.safetyFlags.length);
    expect(p.evidence).toEqual(agentProposal.evidence);
    expect(r.digest).toBe(proposalDigest(p));
    expect(r.digest).not.toBe(proposalDigest(agentProposal));
  });

  it('an adoption failure carries no transcript or agent log (page snapshots)', async () => {
    task.next = {
      ok: false, code: 'not_found', message: 'the agent did not find the data: gone', lane: 'agent', violations: [], log: [], blockedRequests: [], durationMs: 1,
      transcript: [{ role: 'user', content: '<page_content>secret page</page_content>' }], agentLog: [{ tool: 'look', ok: true, url: URL0 }], llmCalls: 2, tokens: 5,
    } satisfies TaskResult;
    const r = await adoptDraft(adoptInput(fileDraft(), { repair: { model: fakeModel([]), goal: 'export' } }));
    expect(r).toMatchObject({ ok: false, code: 'not_found', message: 'the agent did not find the data: gone', lane: 'agent', llmCalls: 2 });
    expect(r).not.toHaveProperty('transcript');
    expect(r).not.toHaveProperty('agentLog');
    expect(JSON.stringify(r)).not.toContain('secret page');
  });

  it('a drift without a model returns the step error as drift_detected', async () => {
    lane.next = laneFailureRun('drift_detected', 'Click Line Item Report: no element matches text "Line Item Report"');
    const r = await adoptDraft(adoptInput(fileDraft()));
    expect(r).toMatchObject({ ok: false, code: 'drift_detected', lane: 'script', message: 'Click Line Item Report: no element matches text "Line Item Report"' });
    expect(prove.seen).toEqual([]);
  });

  it('a draft repair cannot work on runs without the model: its drift says why', async () => {
    // A rows draft with a table read is adoptable, but repair records only extract steps.
    const table: Step = { intent: 'Read the grid', extractTable: { table: { role: 'grid' }, idPattern: '19\\d{8}' } };
    lane.next = laneFailureRun('drift_detected', 'Read the grid: no table');
    const model = fakeModel([]);
    const r = await adoptDraft(adoptInput(draftOf([table]), { output: { idPattern: '19\\d{8}' }, repair: { model, goal: 'rows' } }));
    expect(r).toMatchObject({ ok: false, code: 'drift_detected', message: `Read the grid: no table (${REPAIR_NEEDS_ID_AND_EXTRACT})` });
    expect(model.invocations).toEqual([]);
  });

  it('policy violations in the draft end the adoption before the browser', async () => {
    const offsite = draftOf([{ intent: 'Leave', goto: 'https://elsewhere.test/x' }, DOWNLOAD]);
    const r = await adoptDraft(adoptInput(offsite));
    expect(r).toMatchObject({ ok: false, code: 'policy_violation' });
    expect(r.ok ? '' : r.message).toContain('elsewhere.test');
    // signIn without a Site Login is a policy violation too.
    const noLogin = await adoptDraft(adoptInput(fileDraft(), { secrets: undefined }));
    expect(noLogin).toMatchObject({ ok: false, code: 'policy_violation' });
    expect(lane.seen).toEqual([]);
    expect(sessions).toEqual([]);
  });
});
