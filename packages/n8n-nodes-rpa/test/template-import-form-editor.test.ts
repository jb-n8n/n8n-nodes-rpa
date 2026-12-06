// RPA: Import and approve a bot and the step editor: the two nodes that serve the page (the same bytes for every visit,
// no expression, no credential, no Data Table), the address the setup command gives each copy, the link on the review
// page and on the change page (the steps in its fragment), and the way edited steps come back from the review page of a
// new import: through Import steps again, never straight to Sign steps, then Sign steps' check (which signs nothing)
// and the review page again; a check Sign steps refuses ends on a page that says why. The page itself is in
// step-editor.test.ts.
import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';
import { buildEditorPage } from '../scripts/build-editor.mjs';
import { EDITOR_PAGE, withEditorPage } from '../scripts/build-templates.mjs';
import { EDITOR_NODE, templateNodes, updatedNodes } from '../setup/template.mjs';
import { executeSignSteps } from '../nodes/Playwright/operations/signSteps.js';
import { harness } from './harness.js';
import { STEP_SIGNING_DATA } from './step-keys.js';
import { template5 as t, NOT_ADOPTABLE, REVIEW, byName, changePath, completion, escapeHtml, evaluate, importEngine, jsonFormFields, load, nodesRan, render, resolved, runImport, settingsJson, targets } from './template-harness.js';

const PAGE_NODE = 'Step editor page';
const PATH = '0d5f0b6e-3c8a-4c55-9a3e-2f1f9c1d7a10';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EDIT = 'Check the edited steps instead';
const DOC = { startUrl: 'https://erp.example.com/acme/login', steps: [{ intent: 'Open the report', goto: '/acme/reports' }, { intent: 'Type "$&" <b>', fill: { field: { label: 'Name' }, value: 'Ada & <i>' } }] };

/** Every string in a value, at any depth. */
const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : v !== null && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
/** `$` with the Step editor node at `path` (the template ships it with none, as a copy n8n's editor has not given one). */
const withPath = (ran: Record<string, INodeExecutionData[][]>, path = PATH) => {
  const r = nodesRan(ran);
  return (name: string) => (name === EDITOR_NODE ? { ...r(name), params: { ...r(name).params, path } } : r(name));
};
const list = (steps: unknown, name = 'line-item-export'): INodeExecutionData => ({ json: { name, version: 1, steps: steps as IDataObject } });
/** The review page of a new import of these step lists. */
const fresh = (lists: INodeExecutionData[]): Record<string, INodeExecutionData[][]> => ({ Settings: [[{ json: { name: 'line-item-export', source: 'Step document', ...settingsJson() } }]], 'Import steps': [[{ json: {} }], lists] });
const reviewOf = (ran: Record<string, INodeExecutionData[][]>, path = PATH) => jsonFormFields(String(byName(t, REVIEW).parameters.jsonOutput), { $: withPath(ran, path) });
/** The links of an html field: each address (entities undone) with its words. */
const links = (html: unknown) => [...String(html).matchAll(/<a href="([^"]+)" target="_blank" rel="noopener noreferrer">([^<]+)<\/a>/g)].map((m) => ({ href: m[1].replace(/&(amp|#39);/g, (_, x: string) => (x === 'amp' ? '&' : "'")), text: m[2] }));
const stepsIn = (href: string) => JSON.parse(decodeURIComponent(href.split('#steps=')[1])) as unknown;

describe('import-and-approve-a-bot.json: the step editor', () => {
  it('serves the page from two nodes that read nothing of the request: GET, no path or webhook id in the template, no expression, no credential, no Data Table', () => {
    const hook = byName(t, EDITOR_NODE);
    const page = byName(t, PAGE_NODE);
    expect(hook).toMatchObject({ type: 'n8n-nodes-base.webhook', typeVersion: 2.1, parameters: { httpMethod: 'GET', path: '', responseMode: 'responseNode', options: {} } });
    // n8n's editor gives each copy imported in it an id and a path of its own; n8n 2.45 keeps a path a template holds,
    // and a second copy with the same path would not publish.
    expect(hook).not.toHaveProperty('webhookId');
    expect(page).toMatchObject({
      type: 'n8n-nodes-base.respondToWebhook', typeVersion: 1.4,
      parameters: {
        respondWith: 'text',
        options: {
          responseHeaders: {
            entries: [
              { name: 'Content-Type', value: 'text/html; charset=utf-8' }, { name: 'X-Content-Type-Options', value: 'nosniff' }, { name: 'Referrer-Policy', value: 'no-referrer' },
              { name: 'Cache-Control', value: 'no-store' }, { name: 'X-Frame-Options', value: 'DENY' },
            ],
          },
        },
      },
    });
    for (const n of [hook, page]) {
      expect(strings(n.parameters).filter((s) => s.startsWith('=')), n.name).toEqual([]);
      expect((n as unknown as Record<string, unknown>).credentials, n.name).toBeUndefined();
    }
    expect(String(page.parameters.responseBody)).toMatch(/^<!doctype html>/);
    // The branch is these two nodes alone: nothing else runs on a visit, and nothing else leads into them.
    expect(targets(t, EDITOR_NODE)).toEqual([[PAGE_NODE]]);
    expect(targets(t, PAGE_NODE)).toEqual([]);
    for (const [from, byType] of Object.entries(t.connections)) {
      if (from === EDITOR_NODE) continue;
      for (const out of Object.values(byType)) for (const c of out.flat()) expect([EDITOR_NODE, PAGE_NODE], from).not.toContain(c.node);
    }
    // Only the link reads the node, and only its path.
    expect([...new Set(JSON.stringify(t.nodes).match(/\$\('Step editor'\)[.\w]*/g))]).toEqual(["$('Step editor').params.path"]);
    expect(EDITOR_PAGE).toEqual({ template: 'import-and-approve-a-bot.json', node: PAGE_NODE, parameter: 'responseBody' });
  });

  it('holds the page exactly as scripts/build-editor.mjs builds it now (pnpm templates writes it)', async () => {
    const built = await buildEditorPage();
    expect(byName(t, PAGE_NODE).parameters.responseBody).toBe(built);
    const text = JSON.stringify(load('import-and-approve-a-bot.json'), null, 2);
    expect((await withEditorPage(text, built)).after).toBe(text);
  }, 120_000);

  it('the setup command gives each copy it makes an address of its own, and an update keeps the one a copy has', () => {
    const editor = (nodes: Record<string, any>[]) => nodes.find((n) => n.name === EDITOR_NODE)!;
    const a = editor(templateNodes('ops@example.com', 'n8n', false));
    const b = editor(templateNodes('ops@example.com', 'n8n', false));
    expect(a.parameters.path).toMatch(UUID);
    expect(a.webhookId).toBe(a.parameters.path);
    expect(b.parameters.path).not.toBe(a.parameters.path);
    expect(a.parameters).toEqual({ ...byName(t, EDITOR_NODE).parameters, path: a.parameters.path });
    // An update keeps the address: one this command gave, or one n8n's editor gave on import (its id is its path).
    const copy = { nodes: templateNodes('ops@example.com', 'n8n', false) };
    expect(editor(updatedNodes(copy))).toMatchObject({ webhookId: editor(copy.nodes).webhookId, parameters: { path: editor(copy.nodes).parameters.path } });
    const imported = { nodes: t.nodes.map((n) => (n.name === EDITOR_NODE ? { ...n, webhookId: PATH, parameters: { ...n.parameters, path: PATH } } : n)) };
    expect(editor(updatedNodes(imported))).toMatchObject({ webhookId: PATH, parameters: { path: PATH } });
    // A copy made through n8n's API: an id and no path, where n8n serves it at its id.
    const viaApi = { nodes: t.nodes.map((n) => (n.name === EDITOR_NODE ? { ...n, webhookId: 'w-1' } : n)) };
    expect(editor(updatedNodes(viaApi))).toMatchObject({ webhookId: 'w-1', parameters: { path: 'w-1' } });
    // A form of an earlier version, without the node, gets a new one.
    const older = editor(updatedNodes({ nodes: t.nodes.filter((n) => n.name !== EDITOR_NODE && n.name !== PAGE_NODE) }));
    expect(older.parameters.path).toMatch(UUID);
    expect(older.webhookId).toBe(older.parameters.path);
  });

  it('the review page of a new import of one list: a link with its steps in the fragment, the box for edited steps and the choice to check them', () => {
    const fields = reviewOf(fresh([list(DOC)]));
    const [line, box] = fields.slice(-2);
    expect(box).toEqual({ fieldLabel: `Edited steps (JSON). Only with ${EDIT}.`, fieldName: 'editedSteps', fieldType: 'textarea', requiredField: false });
    const [link] = links(line.html);
    expect(link.text).toBe('Open these steps in the step editor');
    // The form's own address (its waiting page's, FORM_EXECUTION), the node's path, then the steps: never sent to n8n.
    expect(link.href.startsWith(`http://localhost:5720/webhook/${PATH}#steps=`)).toBe(true);
    expect(stepsIn(link.href)).toEqual(DOC);
    expect(String(line.html)).toContain(`To use edited steps, paste them in the box below and choose ${EDIT}: the import checks them and tries them again and shows this page again. Nothing is signed until you approve.`);
    expect(fields.find((f) => f.fieldName === 'decision_0')?.fieldOptions?.values.map((v) => v.option)).toEqual(['Approve and sign', 'Reject', EDIT]);
    // The block is last: the decision comes before it.
    expect(fields.findIndex((f) => f.fieldName === 'decision_0')).toBe(fields.length - 3);
  });

  it('without a path no link, and a line says how to get one; past 512 KiB the page is linked without the steps', () => {
    const none = reviewOf(fresh([list(DOC)]), '').at(-2)!;
    expect(links(none.html)).toEqual([]);
    expect(String(none.html)).toContain('To get the step editor link here, open the Step editor node of this workflow in n8n once and save the workflow, or run npx n8n-nodes-rpa setup.');
    const big = { ...DOC, steps: [{ intent: 'x'.repeat(530_000), goto: '/acme/reports' }] };
    const large = reviewOf(fresh([list(big)])).at(-2)!;
    expect(links(large.html)).toEqual([{ href: `http://localhost:5720/webhook/${PATH}`, text: 'the step editor' }]);
    expect(String(large.html)).toContain('These steps are too large for a link');
  });

  it('several step lists, or a change of an approved bot: a link for each list, no box and no choice to check edits; a line says how instead', () => {
    const fields = reviewOf(fresh([list(DOC, 'a<b>'), list({ ...DOC, startUrl: 'https://erp.example.com/b' }, 'b')]));
    expect(fields.some((f) => f.fieldName === 'editedSteps')).toBe(false);
    const line = fields.at(-1)!;
    expect(links(line.html).map((l) => l.text)).toEqual(['Open a&lt;b&gt; in the step editor', 'Open b in the step editor']);
    expect(stepsIn(links(line.html)[1].href)).toEqual({ ...DOC, startUrl: 'https://erp.example.com/b' });
    expect(String(line.html)).toContain('To use edited steps, choose Reject and upload each step list again on the import form.');
    for (const k of [0, 1]) expect(fields.find((f) => f.fieldName === `decision_${k}`)?.fieldOptions?.values.map((v) => v.option)).toEqual(['Approve and sign', 'Reject']);
    // A change of an approved bot keeps its own way: Change the steps as JSON on the import form.
    const { ran } = changePath('line-item-export', [{ id: 1, name: 'line-item-export', version: 2, steps: JSON.stringify(DOC), status: 'active' }]);
    const changed = reviewOf({ ...ran, 'Import steps': [[{ json: {} }], [list(DOC)]] });
    expect(changed.some((f) => f.fieldName === 'editedSteps')).toBe(false);
    expect(String(changed.at(-1)!.html)).toContain('To use edited steps, choose Reject, then on the import form leave Bot file empty, type the bot\'s name and choose Change the steps as JSON.');
    expect(changed.find((f) => f.fieldName === 'decision_0')?.fieldOptions?.values.map((v) => v.option)).toEqual(['Approve and sign', 'Reject']);
  });

  it('a step list\'s name with markup in it is shown as text, in the editor link and wherever the review page names the list', () => {
    // A step document's name comes from whoever submits the import (a coding agent, a pasted file).
    const IMG = '<img src=x onerror=alert(1)>';
    const SCRIPT = '"><script>';
    const htmlOf = (fields: ReturnType<typeof reviewOf>) => fields.filter((f) => f.fieldType === 'html').map((f) => String(f.html)).join('\n');
    const two = reviewOf(fresh([list(DOC, IMG), list(DOC, SCRIPT)]));
    const page = htmlOf(two);
    expect(page).not.toMatch(/<img|<script|onerror=alert\(1\)>/i);
    expect(links(two.at(-1)!.html).map((l) => l.text)).toEqual([`Open ${escapeHtml(IMG)} in the step editor`, `Open ${escapeHtml(SCRIPT)} in the step editor`]);
    expect(page).toContain(`<h3>1 of 2: ${escapeHtml(IMG)}, version 1</h3>`);
    expect(page).toContain(`<h3>2 of 2: ${escapeHtml(SCRIPT)}, version 1</h3>`);
    // Field labels are text, not html: n8n escapes < and > in them (n8n-workflow tryToParseJsonToFormFields).
    expect(two.find((f) => f.fieldName === 'decision_0')?.fieldLabel).toBe(`${IMG}: Decision`);
    expect(two.find((f) => f.fieldName === 'decision_1')?.fieldLabel).toBe(`${SCRIPT}: Decision`);
    // One list of that name, with and without an editor path: no tag either, and the link names no list.
    for (const path of [PATH, '']) {
      const one = reviewOf(fresh([list(DOC, IMG)]), path);
      expect(htmlOf(one), path).not.toMatch(/<img|<script|onerror=alert\(1\)>/i);
      expect(links(one.at(-2)!.html).map((l) => l.text)).toEqual(path ? ['Open these steps in the step editor'] : []);
    }
  });

  it('the change page links the approved steps, beside its box for changed steps', () => {
    const { $ } = changePath('line-item-export', [{ id: 1, name: 'line-item-export', version: 2, steps: JSON.stringify(DOC), status: 'active' }]);
    const html = String(jsonFormFields(String(byName(t, 'Change or sign again').parameters.jsonOutput), { $: (n: string) => (n === EDITOR_NODE ? { ...$(n), params: { path: PATH } } : $(n)) })[0].html);
    const [link] = links(html);
    expect(link.text).toBe('Open these steps in the step editor');
    expect(stepsIn(link.href)).toEqual(DOC);
  });

  it('edited steps from the review page go through Import steps again, as a step document; Approve and Reject go on as before', async () => {
    const edited = { ...DOC, steps: [DOC.steps[0]] };
    const ran = fresh([list(DOC)]);
    const after = (answer: IDataObject) => ({ ...ran, [REVIEW]: [[{ json: answer }]] });
    const leftValue = (byName(t, 'Edited steps?').parameters as { conditions: { conditions: { leftValue: string }[] } }).conditions.conditions[0].leftValue;
    expect(byName(t, 'Edited steps?')).toMatchObject({ type: 'n8n-nodes-base.if', typeVersion: 2.2 });
    const edits = after({ decision_0: EDIT, editedSteps: JSON.stringify(edited) });
    expect(evaluate(leftValue, { $: nodesRan(edits) })).toBe(true);
    for (const decision of ['Approve and sign', 'Reject']) expect(evaluate(leftValue, { $: nodesRan(after({ decision_0: decision, editedSteps: 'ignored' })) })).toBe(false);
    // Never toward Sign steps: The edited steps, The steps as a file, The upload, Import steps, and the review page again.
    expect(targets(t, 'Edited steps?')).toEqual([['The edited steps'], ['Versions now']]);
    expect(targets(t, 'The edited steps')).toEqual([['The steps as a file']]);
    expect(targets(t, 'The steps as a file')).toEqual([['The upload']]);
    expect(targets(t, 'The upload')).toEqual([['Import steps']]);
    const set = (byName(t, 'The edited steps').parameters as { assignments: { assignments: { name: string; value: string; type: string }[] } }).assignments.assignments;
    expect(set.map((a) => [a.name, a.type])).toEqual([['steps', 'string']]);
    const text = evaluate(set[0].value, { $: nodesRan(edits) }) as string;
    expect(text).toBe(JSON.stringify(edited));
    // The steps as a file (Convert to Text File, as the change path uses it) and The upload: a step document, the form's name.
    const file = { json: {}, binary: { bot: { data: Buffer.from(text, 'utf8').toString('base64'), mimeType: 'text/plain', fileName: 'steps.json', bytes: Buffer.byteLength(text) } } };
    const $ = nodesRan({ ...edits, 'The steps as a file': [[file]] });
    const json: IDataObject = {};
    let binary: INodeExecutionData['binary'];
    for (const a of (byName(t, 'The upload').parameters.assignments as { assignments: { name: string; value: string; type: string }[] }).assignments) {
      const v = evaluate(a.value, { $ });
      if (a.type === 'binary') binary = { [a.name]: v as NonNullable<INodeExecutionData['binary']>[string] };
      else json[a.name] = v as string;
    }
    expect(json).toMatchObject({ name: 'line-item-export', source: 'Step document' });
    const upload: INodeExecutionData = { json, binary };
    expect(resolved(upload, edits)).toMatchObject({ source: 'steps', stepsName: 'line-item-export' });
    // Import steps reads the edited document: one step now.
    const [data] = await runImport(upload, () => NOT_ADOPTABLE, edits);
    expect(data[0].json.error).toBeUndefined();
    expect(data[0].json.report).toMatchObject({ source: 'steps', steps: 1 });
  });
  /**
   * Sign steps as n8n runs it after `ran`: its parameters resolved per item as n8n resolves them, on the items Rows to
   * check gives it (The approved version's rows), with the test key pair and no Site Login. `over`: parameters to set.
   * A parameter that reads the review page before it ran is left out (a check never reads it).
   */
  async function signStepsAfter(ran: Record<string, INodeExecutionData[][]>, rows: IDataObject[], over: IDataObject = {}) {
    const $ = nodesRan(ran);
    const sign = { ...byName(t, 'Sign steps').parameters, ...over };
    const params = (i: number) => Object.fromEntries(Object.entries(sign).flatMap(([k, v]) => {
      if (typeof v !== 'string' || !v.startsWith('=')) return [[k, v]];
      try {
        return [[k, evaluate(v, { $, $itemIndex: i })]];
      } catch {
        return [];
      }
    }));
    const out = await executeSignSteps(harness({
      params, rawParameters: sign, items: rows.map((json) => ({ json })), continueOnFail: true, credentials: { playwrightScriptSigningApi: STEP_SIGNING_DATA },
      evaluateExpression: (expression, i) => evaluate(expression, { $, $itemIndex: i }),
    }), importEngine(() => NOT_ADOPTABLE));
    return { params, out: out[0].map((i) => i.json) };
  }
  const cond = (name: string) => (byName(t, name).parameters as { conditions: { conditions: { leftValue: string }[] } }).conditions.conditions[0].leftValue;

  it('edited steps checked on a new import: Sign steps only checks (it signs and records nothing), and the run ends on the review page again, with the edited steps', async () => {
    const edited = { ...DOC, steps: [DOC.steps[0]] };
    // The review page answered: check the edited steps instead.
    const answered = { ...fresh([list(DOC)]), [REVIEW]: [[{ json: { decision_0: EDIT, editedSteps: JSON.stringify(edited) } }]] };
    // Import steps again, on the edited document (every later node reads its last run), then the check before the page:
    // The approved version (a new import: nothing runs under the name, one empty row) and Rows to check.
    const reimported: Record<string, INodeExecutionData[][]> = { ...answered, 'The edited steps': [[{ json: { steps: JSON.stringify(edited) } }]], 'Import steps': [[{ json: {} }], [list(edited)]] };
    const approved = evaluate(String(byName(t, 'The approved version').parameters.jsonOutput), { $: nodesRan(reimported) }) as IDataObject;
    expect(approved.rows).toEqual([{}]);
    const rows = approved.rows as IDataObject[];
    const ran = { ...reimported, 'The approved version': [[{ json: approved }]], 'Rows to check': [rows.map((json) => ({ json }))] };
    expect(targets(t, 'Rows to check')).toEqual([['Sign steps']]);
    // The review page has run, and Sign steps still only checks: Step lists to sign has not run. Approved is false.
    const { params, out } = await signStepsAfter(ran, rows);
    expect(params(0)).toMatchObject({ checkOnly: true, approved: false });
    expect(out).toEqual([{ checkOnly: true, siteLogin: null, approvedVersion: null }]);
    const after = { ...ran, 'Sign steps': [out.map((json) => ({ json })), []] };
    // Checked? (the check's item), then Change page next? (Import steps has run: the review page), never Signed?.
    expect(evaluate(cond('Checked?'), { $json: out[0] })).toBe(true);
    expect(targets(t, 'Checked?')).toEqual([['Change page next?'], ['Signed?']]);
    expect(evaluate(cond('Change page next?'), { $: nodesRan(after) })).toBe(false);
    expect(targets(t, 'Change page next?')[1]).toEqual([REVIEW]);
    // The review page again: the page of the edited steps, as a first import of them shows it after the same check, not
    // the page of the steps before.
    const again = reviewOf(after);
    const checked = { 'The approved version': after['The approved version'], 'Rows to check': after['Rows to check'], 'Sign steps': after['Sign steps'] };
    expect(again).toEqual(reviewOf({ ...fresh([list(edited)]), ...checked }));
    expect(again).not.toEqual(reviewOf({ ...fresh([list(DOC)]), ...checked }));
    expect(again.find((f) => f.fieldName === 'decision_0')?.fieldOptions?.values.map((v) => v.option)).toEqual(['Approve and sign', 'Reject', EDIT]);
    // Then Approve and sign on that page signs the edited steps through Step lists to sign: Check Only off only there.
    const signing = { ...after, [REVIEW]: [[{ json: { decision_0: 'Approve and sign' } }]], 'Step lists': [[{ json: { lists: [] } }]], 'Step lists to sign': [[]] };
    expect(evaluate(String(byName(t, 'Sign steps').parameters.checkOnly), { $: nodesRan(signing) })).toBe(false);
  });

  it('a check Sign steps refuses ends on Not checked, which says why and that nothing was signed, never on a bare Form Submitted; a refused signing is left to the last page', async () => {
    expect(targets(t, 'Sign steps')).toEqual([['Checked?'], ['Check refused?']]);
    expect(targets(t, 'Check refused?')).toEqual([['Not checked'], []]);
    expect(byName(t, 'Check refused?')).toMatchObject({ type: 'n8n-nodes-base.if', typeVersion: 2.2 });
    expect(byName(t, 'Not checked')).toMatchObject({ type: 'n8n-nodes-base.form', parameters: { operation: 'completion', respondWith: 'text', completionTitle: 'Nothing was signed' } });
    // The check refused (Step lists to sign has not run) and nothing passed it: the page. A signing's refusals, or a
    // check that passed for another row, go on as before (the last page lists a signing's refusals).
    const refusedAt = (listsToSign: boolean, passed: number) => evaluate(cond('Check refused?'), {
      $: (n: string) => (n === 'Step lists to sign' ? { isExecuted: listsToSign } : n === 'Sign steps' ? { isExecuted: true, all: (branch = 0) => (branch === 0 ? Array.from({ length: passed }, () => ({ json: {} })) : []) } : { isExecuted: true }),
    });
    expect([refusedAt(false, 0), refusedAt(false, 1), refusedAt(true, 0)]).toEqual([true, false, false]);
    // A real refusal: more rows to check than Sign steps' Max Items (as with more running versions than that), so the
    // check refuses every row.
    const ran = fresh([list(DOC)]);
    const rows: IDataObject[] = [{}, { name: 'line-item-export-1', version: 1, steps: JSON.stringify(DOC), signature: '' }];
    const { params, out } = await signStepsAfter({ ...ran, 'Rows to check': [rows.map((json) => ({ json }))] }, rows, { options: { maxItems: 1 } });
    expect(params(0).checkOnly).toBe(true);
    expect(out).toHaveLength(2);
    for (const j of out) expect(typeof j.error).toBe('string');
    const page = render(completion('Not checked').completionMessage, { $json: out[0], $: nodesRan(ran) });
    expect(page).toBe(`${escapeHtml(String(out[0].error))}\nNothing was signed.\nDetails are in the error output of Sign steps in this execution.`);
    // A reason is escaped; on a change, the version that runs is named and keeps running.
    const HOSTILE = '<img src=x onerror=alert(1)>';
    const changed = render(completion('Not checked').completionMessage, { $json: { error: HOSTILE }, $: nodesRan({ 'The bot to change': [[{ json: { found: true, name: 'feed <b>', version: 3 } }]] }) });
    expect(changed).toBe(`${escapeHtml(HOSTILE)}\nNothing was signed or changed: ${escapeHtml('feed <b>')} version 3 keeps running.\nDetails are in the error output of Sign steps in this execution.`);
  });
});
