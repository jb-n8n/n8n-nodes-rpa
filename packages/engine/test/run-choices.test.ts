// Optional groups and allowed requests in a real browser against the sandbox's public pages: a group skipped by its
// variable, a request allowed only on its own step, and the import's test run learning the writes it never sends.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
import { adoptDraft } from '../src/import/adopt.js';
import { runScriptLane, type ScriptLaneInput } from '../src/lane/script-lane.js';
import { effectivePolicy } from '../src/policy/derive.js';
import { signSteps } from '../src/proposal/proposal.js';
import { parseScript } from '../src/steps/parse.js';
import type { PortalPolicy, Script, Step } from '../src/types.js';
import { APPROVER, LOCAL, publicPolicy, signedLaneInput, TEST_KEY, TEST_VERIFY } from './helpers.js';

let portal: Awaited<ReturnType<typeof startPortal>>;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });
beforeEach(() => { portal.reset(); });

type Counters = { posts: { path: string }[]; collect: number };
const counters = async (): Promise<Counters> => (await fetch(`${portal.url}/public/api/counters`)).json() as Promise<Counters>;
const posted = async (path: string) => (await counters()).posts.filter((p) => p.path === path).length;

const open = (path: string): Step => ({ intent: `Open ${path}`, goto: `${portal.url}${path}` });
const csv: Step = { intent: 'Download the report', download: { trigger: { css: '#csv' }, mime: ['text/csv'], check: { name: '^report\\.csv$' } } };
const json: Step = { intent: 'Download the data', download: { trigger: { css: '#json' }, mime: ['application/json'], check: { name: '^data\\.json$' } } };
const exportPost: Step = { intent: 'Export by post', download: { trigger: { role: 'button', name: 'Export via POST' }, mime: ['text/csv'], check: { name: '^export\\.csv$' } } };

/** Signed steps without a Site Login, as Run Steps runs them: the steps' own targets on the start site. */
function signed(steps: Step[], vars: Record<string, string> = {}): ScriptLaneInput {
  const script: Script = { name: 'choices', version: 1, startUrl: `${portal.url}/public/files`, steps };
  return signedLaneInput(script, {
    endpoint: LOCAL, defaultStepTimeoutMs: 4000, vars,
    policy: publicPolicy(portal, { startUrl: `${portal.url}/public/files`, submitsFromSteps: true }),
  });
}

describe('optional groups at run time', () => {
  const steps = (): Step[] => [open('/public/files'), csv, { ...open('/public/files'), runIf: 'exportData' }, { ...json, runIf: 'exportData' }];

  it('false skips the group: its file is absent, the other is there, and the log and the output say why', async () => {
    const r = await runScriptLane(signed(steps(), { exportData: 'false' }));
    if (!r.ok) throw new Error(r.message);
    expect(r.files.map((f) => f.fileName)).toEqual(['report.csv']);
    expect(r.log.filter((e) => e.status === 'skipped').map((e) => [e.index, e.note])).toEqual([[2, 'exportData is false'], [3, 'exportData is false']]);
    expect(r.skippedGroups).toEqual([{ name: 'exportData', from: 3, to: 4, why: 'exportData is false' }]);
  });

  it('unset or blank skips the group too (simple by default), and says it was not set', async () => {
    for (const vars of [{}, { exportData: '' }, { exportData: '  ' }] as Record<string, string>[]) {
      const r = await runScriptLane(signed(steps(), vars));
      if (!r.ok) throw new Error(r.message);
      expect(r.files.map((f) => f.fileName), JSON.stringify(vars)).toEqual(['report.csv']);
      expect(r.log.filter((e) => e.status === 'skipped').map((e) => e.note)).toEqual(['exportData is not set', 'exportData is not set']);
      expect(r.skippedGroups).toEqual([{ name: 'exportData', from: 3, to: 4, why: 'exportData is not set' }]);
    }
  });

  it('true runs it, in any case and with spaces around it; False skips it', async () => {
    for (const value of ['true', ' TRUE ', 'True']) {
      const r = await runScriptLane(signed(steps(), { exportData: value }));
      if (!r.ok) throw new Error(r.message);
      expect(r.files.map((f) => f.fileName), value).toEqual(['report.csv', 'data.json']);
      expect(r.skippedGroups, value).toBeUndefined();
    }
    const off = await runScriptLane(signed(steps(), { exportData: ' False' }));
    if (!off.ok) throw new Error(off.message);
    expect(off.files.map((f) => f.fileName)).toEqual(['report.csv']);
  });

  it('any other value stops the run before the browser opens, as a configuration error that names Options → Variables', async () => {
    for (const value of ['yes', '1', 'no']) {
      const r = await runScriptLane(signed(steps(), { exportData: value }));
      expect(r, value).toMatchObject({
        ok: false, code: 'policy_violation', configError: true, log: [],
        message: 'steps 3 to 4 run only when exportData is true, and its value is neither true nor false: set exportData to true or false in Run Steps → Options → Variables, or leave it empty to skip them',
      });
    }
  });
});

describe('allowed requests at run time', () => {
  const allow = () => [{ method: 'POST', host: portal.host, path: '/public/files/export' }];

  it('a step with the request allowed sends it, and the run says it submitted', async () => {
    const r = await runScriptLane(signed([open('/public/files'), { ...exportPost, allow: allow() }]));
    if (!r.ok) throw new Error(r.message);
    expect(r.files.map((f) => f.fileName)).toEqual(['export.csv']);
    expect(r.submitted).toBe(true);
    expect(await posted('/public/files/export')).toBe(1);
  });

  it('without it the post is blocked and the error says how to allow it', async () => {
    const r = await runScriptLane(signed([open('/public/files'), exportPost]));
    expect(r).toMatchObject({ ok: false, code: 'policy_violation' });
    if (r.ok) return;
    expect(r.message).toContain(`To allow it, sign these steps again on the import form and add "2 POST ${portal.host}/public/files/export" under Other requests to allow`);
    expect(await posted('/public/files/export')).toBe(0);
  });

  it('a request allowed on another step does not pass on this one', async () => {
    const r = await runScriptLane(signed([{ ...open('/public/files'), allow: allow() }, csv, exportPost]));
    expect(r).toMatchObject({ ok: false, code: 'policy_violation' });
    expect(await posted('/public/files/export')).toBe(0);
  });
});

describe('the import\'s test run learns the writes its steps send, and never sends one', () => {
  const policy = (): PortalPolicy => publicPolicy(portal, { startUrl: `${portal.url}/public/files` });

  it('a form post that would leave the page stops the run: the steps come out partly replayed, and signed with the request they run', async () => {
    const draft: Script = { name: 'post-export', startUrl: `${portal.url}/public/files`, steps: [open('/public/files'), csv, exportPost] };
    const r = await adoptDraft({ draft, policy: policy(), endpoint: LOCAL, defaultStepTimeoutMs: 4000 });
    if (!r.ok) throw new Error(r.message);
    expect(r.proposal.evidence).toEqual({
      count: 0, total: null, diff: { missing: [], extra: [] }, stoppedAt: 3,
      blocked: [{ step: 3, method: 'POST', host: portal.host, path: '/public/files/export' }],
    });
    expect(r.proposal.changes.every((c) => c.was === null)).toBe(true);
    expect(await posted('/public/files/export')).toBe(0);

    // Approved with the request ticked: signed with it, and the signed steps send it on their first run.
    const allow = [{ step: 3, method: 'POST', host: portal.host, path: '/public/files/export' }];
    const own = { ...policy(), submitsFromSteps: true };
    const marked = parseScript({ ...r.proposal.steps, steps: r.proposal.steps.steps.map((s, i) => (i === 2 ? { ...s, allow: [{ method: 'POST', host: portal.host, path: '/public/files/export' }] } : s)) });
    const signedRow = signSteps({
      proposal: r.proposal, key: TEST_KEY, approverId: APPROVER, reviewedDigest: r.digest, allow,
      policy: effectivePolicy(own, marked, { signed: true, hasSecrets: false }),
    });
    if (!signedRow.ok) throw new Error(signedRow.reasons.join('; '));
    expect(signedRow.row.steps.steps[2].allow).toEqual([{ method: 'POST', host: portal.host, path: '/public/files/export' }]);
    // Without the request on the policy (no navigation host), signing refuses it.
    const refused = signSteps({ proposal: r.proposal, key: TEST_KEY, approverId: APPROVER, reviewedDigest: r.digest, allow, policy: { ...own, allowedSubmits: [] } });
    expect(refused.ok).toBe(false);

    const run = await runScriptLane({
      script: signedRow.row.steps, trust: { required: true, signature: signedRow.row.signature, approvedBy: APPROVER, verify: TEST_VERIFY },
      endpoint: LOCAL, defaultStepTimeoutMs: 4000, policy: own,
    });
    if (!run.ok) throw new Error(run.message);
    expect(run.files.map((f) => f.fileName)).toEqual(['report.csv', 'export.csv']);
    expect(await posted('/public/files/export')).toBe(1);
  });

  it('a background post is blocked and recorded, and the run goes on; a step that then fails fails the import, naming what was blocked', async () => {
    const search: Step[] = [open('/public/search'), { intent: 'Search', click: { css: '#go' } }, { intent: 'Wait for results', waitFor: { target: { text: '3 results' } }, timeoutMs: 1500 }, open('/public/files'), csv];
    const r = await adoptDraft({ draft: { name: 'search', startUrl: `${portal.url}/public/search`, steps: search }, policy: policy(), endpoint: LOCAL, defaultStepTimeoutMs: 4000 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain(`The test run blocked a request the steps send (it never sends one): step 2 POST ${portal.host}/public/api/search`);
    expect(await posted('/public/api/search')).toBe(0);
  });

  it('a request a step starts 50 ms after its click is recorded against that step, and allowed on it, it is sent', async () => {
    const late: Step[] = [open('/public/search-late'), { intent: 'Search', click: { css: '#go' } }, open('/public/files'), csv];
    const r = await adoptDraft({ draft: { name: 'late', startUrl: `${portal.url}/public/search-late`, steps: late }, policy: policy(), endpoint: LOCAL, defaultStepTimeoutMs: 4000 });
    if (!r.ok) throw new Error(r.message);
    expect(r.proposal.evidence.blocked).toEqual([{ step: 2, method: 'POST', host: portal.host, path: '/public/api/search' }]);
    expect(await posted('/public/api/search')).toBe(0);
    const allowed = { intent: 'Search', click: { css: '#go' }, allow: [{ method: 'POST', host: portal.host, path: '/public/api/search' }] } as Step;
    const run = await runScriptLane(signed([open('/public/search-late'), allowed, { intent: 'Wait for results', waitFor: { target: { text: '3 results' } } }]));
    if (!run.ok) throw new Error(run.message);
    expect(run.submitted).toBe(true);
    expect(await posted('/public/api/search')).toBe(1);
  });

  it('a page that posts 60 different requests: 50 listed, 10 counted, none sent', async () => {
    const draft: Script = { name: 'many', startUrl: `${portal.url}/public/many-posts`, steps: [open('/public/many-posts'), open('/public/files'), csv] };
    const r = await adoptDraft({ draft, policy: policy(), endpoint: LOCAL, defaultStepTimeoutMs: 4000 });
    if (!r.ok) throw new Error(r.message);
    expect(r.proposal.evidence.blocked).toHaveLength(50);
    expect(r.proposal.evidence.blockedMore).toBe(10);
    expect((await counters()).posts.filter((x) => x.path.startsWith('/public/api/item/'))).toHaveLength(0);
  });

  it('a refused destructive GET is never learned: the import fails with policy_violation and proposes no steps', async () => {
    const draft: Script = { name: 'delete', startUrl: `${portal.url}/public/files`, steps: [open('/public/files'), { intent: 'Open the delete page', goto: `${portal.url}/public/orders/delete` }, csv] };
    const r = await adoptDraft({ draft, policy: policy(), endpoint: LOCAL, defaultStepTimeoutMs: 4000 });
    expect(r).toMatchObject({ ok: false, code: 'policy_violation' });
    expect(r).not.toHaveProperty('proposal');
  });

  it('a background post the steps pass without: proven, with the request listed', async () => {
    const r = await adoptDraft({
      draft: { name: 'beacon', startUrl: `${portal.url}/public/beacon`, steps: [open('/public/beacon'), open('/public/files'), csv] }, policy: policy(), endpoint: LOCAL, defaultStepTimeoutMs: 4000,
    });
    if (!r.ok) throw new Error(r.message);
    expect(r.proposal.evidence.stoppedAt).toBeUndefined();
    expect(r.proposal.evidence.file).toMatchObject({ fileName: 'report.csv' });
    expect(r.proposal.evidence.blocked).toEqual([{ step: 1, method: 'POST', host: portal.host, path: '/public/collect' }]);
    expect((await counters()).collect).toBe(0);
  });
});
