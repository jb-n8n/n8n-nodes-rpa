// AI repair of steps every login shares (one run per login, the login's own account in each address): the repair of one
// login must give steps that work for every login, and a repair whose result is clearly worse than the approved steps'
// (an export with no rows) is never proven. Against a small stock site (stock-portal.ts) with the release that renames
// the export button.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runScriptLane } from '../src/lane/script-lane.js';
import { runTask, type TaskInput, type TaskResult } from '../src/lane/task.js';
import { signSteps, type SignedStepsRow } from '../src/proposal/proposal.js';
import { proveScript } from '../src/prove/prove.js';
import { createMasker } from '../src/secrets/mask.js';
import type { Script, Step } from '../src/types.js';
import { clickNamed, done, fakeModel, refByName, type FakeTurn } from './fake-model.js';
import { APPROVER, LOCAL, signedLaneInput, TEST_KEY, TEST_VERIFY } from './helpers.js';
import { STOCK_LOGINS, STOCK_ROWS, startStockPortal, stockPolicy, stockSecrets, stockSteps, stockVars, type StockLogin, type StockPortal } from './stock-portal.js';

let portal: StockPortal;
beforeAll(async () => { portal = await startStockPortal(); });
afterAll(async () => { await portal.close(); });
beforeEach(() => { portal.reset(); });

const [NORTH, SOUTH] = STOCK_LOGINS;
const GOAL = "Open this login's account, go to Exports, tick New, Demo and Used, export the stock file and download the CSV.";
const json = (x: unknown) => JSON.stringify(x);

function task(login: StockLogin, steps: Script, model?: ReturnType<typeof fakeModel>): TaskInput {
  return signedLaneInput(steps, {
    policy: stockPolicy(portal), secrets: stockSecrets(login), endpoint: LOCAL, defaultStepTimeoutMs: 3000, vars: stockVars(login),
    ...(model ? { repair: { model, goal: GOAL } } : {}),
  });
}
const approve = (r: TaskResult): SignedStepsRow => {
  if (!r.ok || r.lane !== 'agent' || !r.proposal) throw new Error(json(r).slice(0, 1500));
  const signed = signSteps({ proposal: r.proposal, key: TEST_KEY, approverId: APPROVER, policy: stockPolicy(portal), secrets: stockSecrets(NORTH), reviewedDigest: r.digest ?? '' });
  if (!signed.ok) throw new Error(signed.reasons.join('; '));
  return signed.row;
};
/** A signed row run by another login on the script lane (no model). */
const runAs = (login: StockLogin, row: SignedStepsRow) => runScriptLane({
  script: row.steps, trust: { required: true, signature: row.signature, approvedBy: row.approvedBy, verify: TEST_VERIFY },
  policy: stockPolicy(portal), secrets: stockSecrets(login), endpoint: LOCAL, defaultStepTimeoutMs: 3000, vars: stockVars(login),
});
const rowsOf = (r: { files?: { facts?: { rows: number | null } }[] }) => r.files?.[0]?.facts?.rows;

describe('the stock site', () => {
  it('the approved steps download every row for each login, without a model', async () => {
    for (const login of STOCK_LOGINS) {
      const r = await runTask(task(login, stockSteps(portal), fakeModel([])));
      if (!r.ok || r.lane !== 'script') throw new Error(json(r).slice(0, 800));
      expect(r.files.map((f) => f.fileName)).toEqual([`stock-${login.code}.csv`]);
      expect(rowsOf(r)).toBe(STOCK_ROWS);
    }
  });
});

describe('a repair never proves an empty result', () => {
  it('the proof refuses an export whose file has no data rows, though the file passes its checks', async () => {
    const steps = stockSteps(portal);
    // The approved steps with three clicks that untick the boxes: the export has its header and no rows.
    const untick = (name: string): Step => ({ intent: `Click ${name}`, click: { role: 'checkbox', name, exact: true } });
    const script: Script = { ...steps, steps: [...steps.steps.slice(0, 7), untick('New'), untick('Demo'), untick('Used'), ...steps.steps.slice(7)] };
    const r = await proveScript({
      script, policy: stockPolicy(portal), secrets: stockSecrets(NORTH), vars: stockVars(NORTH), output: {}, endpoint: LOCAL,
      masker: createMasker([NORTH.username, NORTH.password]), defaultStepTimeoutMs: 3000, budgetMs: 30_000, agentRows: [], expectFile: true,
    });
    expect(r.ok).toBe(false);
    expect(r.reasons).toEqual(['the proof downloaded a file with no data rows, and an empty result cannot confirm repaired steps']);
  });

  it('the agent is told a file with no data rows does not count, and may download again once it fixed the page', async () => {
    portal.setState({ exportButton: 'Download report' });
    // The agent unticks the three ticked boxes, exports and downloads: an empty file. It is told so, ticks them again,
    // exports and downloads the full file.
    const box = (name: string): FakeTurn => clickNamed(name);
    const model = fakeModel([
      box('New'), box('Demo'), box('Used'), clickNamed('Download report'), clickNamed('Click here to download', 'download'),
      clickNamed('Exports'), clickNamed('Download report'), clickNamed('Click here to download', 'download'), done('found', 'the stock file'),
    ]);
    const r = await runTask(task(NORTH, stockSteps(portal), model));
    expect(model.texts[5]).toContain('no data rows');
    if (!r.ok || r.lane !== 'agent') throw new Error(json(r).slice(0, 1500));
    expect(r.prove?.ok).toBe(true);
    expect(rowsOf(r)).toBe(STOCK_ROWS);
  });

  it('a repair that ends with an empty file only is not proven and delivers nothing', async () => {
    portal.setState({ exportButton: 'Download report' });
    const model = fakeModel([
      clickNamed('New'), clickNamed('Demo'), clickNamed('Used'), clickNamed('Download report'), clickNamed('Click here to download', 'download'),
      done('found', 'the stock file'), done('not_found', 'the file is empty'),
      // The engine reopens the work's start once (the first attempt ended without the data); the agent gives up there too.
      done('not_found', 'the file is empty'),
    ]);
    const r = await runTask(task(NORTH, stockSteps(portal), model));
    expect(r).toMatchObject({ ok: false, lane: 'agent', code: 'not_found' });
    expect(model.texts[5]).toContain('no data rows');
    expect(r).not.toHaveProperty('proposal');
    expect(r).not.toHaveProperty('files');
  });
});


describe("a repair by one login works for every login", () => {
  it("the repaired steps name no value of the login that repaired them, and the next login's run needs no model", async () => {
    portal.setState({ exportButton: 'Download report' });
    const model = fakeModel([clickNamed('Download report'), clickNamed('Click here to download', 'download'), done('found', 'the stock file')]);
    const healed = await runTask(task(NORTH, stockSteps(portal), model));
    if (!healed.ok || healed.lane !== 'agent' || !healed.proposal) throw new Error(json(healed).slice(0, 1500));
    expect(rowsOf(healed)).toBe(STOCK_ROWS);
    const steps = json(healed.proposal.steps);
    // Neither the account code in the addresses nor the one-time file address is in the steps.
    expect(steps).not.toContain(NORTH.code);
    expect(steps).not.toMatch(/files\//);
    expect(steps).not.toContain(NORTH.account);
    const v2 = approve(healed);
    for (const login of [SOUTH, NORTH]) {
      const r = await runAs(login, v2);
      if (!r.ok) throw new Error(json(r).slice(0, 800));
      expect(r.files.map((f) => f.fileName)).toEqual([`stock-${login.code}.csv`]);
      expect(rowsOf(r)).toBe(STOCK_ROWS);
    }
  });
});

describe('a repair keeps to the approved steps: boxes it can see, no exploration in the steps', () => {
  it('the agent sees which boxes are ticked, so it leaves them; nothing after the download becomes a step', async () => {
    portal.setState({ exportButton: 'Download report' });
    const model = fakeModel([
      clickNamed('Download report'), clickNamed('Click here to download', 'download'),
      // After the file: back to Exports and a look at a box. Exploration, not part of the result.
      clickNamed('Exports'), clickNamed('New'), done('found', 'the stock file'),
    ]);
    const healed = await runTask(task(NORTH, stockSteps(portal), model));
    expect(model.texts[0]).toMatch(/checkbox "New" checked=true/);
    expect(model.texts[4]).toMatch(/checkbox "New" checked=false/);
    if (!healed.ok || healed.lane !== 'agent' || !healed.proposal) throw new Error(json(healed).slice(0, 1500));
    const steps = healed.proposal.steps.steps;
    expect(steps.map((s) => s.intent).slice(7)).toEqual(['Click Download report', 'Download with Click here to download']);
    expect(steps.slice(0, 7)).toEqual(stockSteps(portal).steps.slice(0, 7));
  });

  it('a box clicked to check it and clicked back, or unticked before an empty export, leaves no step', async () => {
    portal.setState({ exportButton: 'Download report' });
    const model = fakeModel([
      clickNamed('Demo'), clickNamed('Demo'),
      clickNamed('New'), clickNamed('Demo'), clickNamed('Used'), clickNamed('Download report'), clickNamed('Click here to download', 'download'),
      clickNamed('Exports'), clickNamed('Download report'), clickNamed('Click here to download', 'download'), done('found', 'the stock file'),
    ]);
    const healed = await runTask(task(NORTH, stockSteps(portal), model));
    expect(model.texts[1]).toMatch(/checkbox "Demo" checked=false/);
    expect(model.texts[2]).toMatch(/checkbox "Demo" checked=true/);
    expect(model.texts[7]).toContain('no data rows');
    if (!healed.ok || healed.lane !== 'agent' || !healed.proposal) throw new Error(json(healed).slice(0, 1500));
    expect(healed.proposal.steps.steps.map((s) => s.intent).slice(7)).toEqual(['Click Download report', 'Download with Click here to download']);
    expect(rowsOf(healed)).toBe(STOCK_ROWS);
  });

  it('a repair that unticks a box the approved steps tick is refused, even with rows in the file', async () => {
    portal.setState({ exportButton: 'Download report' });
    const model = fakeModel([clickNamed('Used'), clickNamed('Download report'), clickNamed('Click here to download', 'download'), done('found', 'the stock file')]);
    const r = await runTask(task(NORTH, stockSteps(portal), model));
    expect(r.ok).toBe(false);
    expect(r).not.toHaveProperty('proposal');
    expect(r.ok ? '' : r.message).toContain('step "Untick Used" would untick a box the approved step "Tick Used" ticks');
  });

  it('an export moved into a closed menu: the agent sees the menu closed, opens it, and the steps work for every login', async () => {
    portal.setState({ exportButton: 'Download report', exportsNav: 'menu' });
    const model = fakeModel([
      clickNamed('Reports'), clickNamed('Stock exports'), clickNamed('Download report'), clickNamed('Click here to download', 'download'),
      done('found', 'the stock file'),
    ]);
    const healed = await runTask(task(SOUTH, stockSteps(portal), model));
    expect(model.texts[0]).toMatch(/summary "Reports" expanded=false/);
    expect(model.texts[1]).toMatch(/summary "Reports" expanded=true/);
    if (!healed.ok || healed.lane !== 'agent' || !healed.proposal) throw new Error(json(healed).slice(0, 1500));
    expect(json(healed.proposal.steps)).not.toContain(SOUTH.code);
    const v2 = approve(healed);
    for (const login of STOCK_LOGINS) {
      const r = await runAs(login, v2);
      if (!r.ok) throw new Error(json(r).slice(0, 800));
      expect(rowsOf(r)).toBe(STOCK_ROWS);
    }
  });
});
