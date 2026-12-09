// RPA: Approve by email, and its emails.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { changeList, reviewChanges, reviewSteps } from '../nodes/Playwright/format.js';
import { describeStep, rowTargetWords, stepChanges } from 'n8n-rpa-engine';
import { APPROVER } from './fixtures.js';
import { type IDataObject } from 'n8n-workflow';
import { parseScript, parseStepPrivateKey, scriptHash, signApproval, verifySignedSteps, type Proposal, type Script } from 'n8n-rpa-engine';
import { nodeOutputs } from '../nodes/Playwright/description/io.js';
import { executeSignSteps } from '../nodes/Playwright/operations/signSteps.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { repairedStepsJson } from '../nodes/Playwright/output.js';
import { RUN_TABLE, RUN_TABLE_COLUMNS, STEPS_TABLE, STEPS_TABLE_COLUMNS } from '../nodes/Playwright/rows.js';
import { readSnippets } from '../scripts/build-templates.mjs';
import { fakeEngine } from './fake-engine.js';
import { harness } from './harness.js';
import { STEP_SIGNING_DATA } from './step-keys.js';
import { COLOUR, LEFT_OUT_HEADING, NODE_TYPE, NOT_REPLAYED_LINE, SETTINGS_NAME, STICKY, byName, evaluate, expectChecklist, stamp, jsonFormFields, load, loadInN8n, render, signedIn, sticky, table, targets } from './template-harness.js';

/** The approval-by-email workflow's Supersede filter: up to the approved version, or every version for a first version (no base). */
const SUPERSEDE_UP_TO = "={{ $('Repaired steps received').item.json.baseVersion === null ? 2147483647 : $('Repaired steps received').item.json.version }}";
const EXPIRES_AT = "={{ $now.plus({ hours: $('Settings').item.json.approvalTimeoutHours }).toISO() }}";
/** The approval-by-email workflow takes the approver from its Settings everywhere except the Approver Allowlist, which must be typed. */
const SETTINGS_APPROVER = "={{ $('Settings').item.json.approver }}";

/**
 * What the approval-by-email workflow's approval emails make of an address in text from the steps, so that mail
 * programs do not make a link of it: a zero-width space (U+200B) inside "://" and after each ".".
 */
const unlinked = (address: string) => address.split('://').join(':\u200b//').split('.').join('.\u200b');
/**
 * The AI choices both approval forms end with, as Sign Steps' own defaults: AI Repair ticked, Pictures not. Each a tick
 * box whose one option says in plain words what it allows.
 */
const AI_REPAIR = 'Allowed. When a step no longer finds what it needs a chat model may propose changed steps; they run only after a person approves them';
const PICTURES = 'Allowed. An AI repair may send screenshots of the app windows to the chat model with secrets covered; browser steps never send any';
const AI_FIELDS = [
  { fieldLabel: 'AI Repair', fieldType: 'checkbox', fieldOptions: { values: [{ option: AI_REPAIR }] }, defaultValue: AI_REPAIR },
  { fieldLabel: 'Pictures', fieldType: 'checkbox', fieldOptions: { values: [{ option: PICTURES }] } },
];
/** $('…') of a node that did not run, for an email rendered without the nodes before it. */
const NOT_RUN = () => ({ isExecuted: false, all: () => [] });

describe('approve-by-email.json', () => {
  const t = load('approve-by-email.json');
  const conditions = (name: string) => table(byName(t, name)).filters?.conditions ?? [];
  it('says "version N" in its note, subjects and texts, never "vN", and an import is not always version 1', () => {
    const t = load('approve-by-email.json');
    const text = JSON.stringify(t);
    expect(text).not.toMatch(/[Ss]teps v\{\{/);
    expect(text).not.toContain('An import is always version 1');
    expect(sticky(t, t.nodes.find((n) => n.type === STICKY && String(n.parameters.content).includes('Supersede older versions'))!.name).content).toContain('An import gets the next version of its name.');
  });

  it('receives the Repaired steps item with its screenshots and emails evidence, changes and red safety flags with attachments', () => {
    expect(byName(t, 'Repaired steps received')).toMatchObject({ type: 'n8n-nodes-base.executeWorkflowTrigger', parameters: { inputSource: 'passthrough' } });
    const email = byName(t, 'Email repaired steps').parameters;
    expect(email).toMatchObject({ operation: 'send', emailFormat: 'html', options: { fileAttachments: '={{ $json.attachmentNames }}' } });
    for (const field of ['evidenceLine', 'changeList', 'safetyLine', 'hash']) expect(String(email.html)).toMatch(new RegExp(`(\\$json|\\bj)\\.${field}\\b`));
    expect(String(email.html)).toContain('color:#b00020');
  });
  it('trigger → Settings → (first) the tables, Mark pending, The approved version and its check, (then) Desktop steps? → one desktop email, or the review email and Ask for approval → Timed out? → Sign steps', () => {
    expect(targets(t, 'Repaired steps received')).toEqual([['Settings']]);
    // v1 order runs the topmost child's branch first: the tables exist and the row is pending before an email goes out.
    expect(targets(t, 'Settings')).toEqual([['Create steps table', 'Desktop steps?']]);
    expect(byName(t, 'Create steps table').position[1]).toBeLessThan(byName(t, 'Desktop steps?').position[1]);
    expect(targets(t, 'Create steps table')).toEqual([['Create run log table']]);
    // Steps whose name and version another row already holds stop here, before any row is written or mail sent.
    expect(targets(t, 'Create run log table')).toEqual([['Rows of this version']]);
    expect(targets(t, 'Rows of this version')).toEqual([['Version taken?']]);
    expect(targets(t, 'Version taken?')).toEqual([['Version taken'], ['Mark pending']]);
    expect(targets(t, 'Mark pending')).toEqual([['The approved version']]);
    expect(targets(t, 'The approved version')).toEqual([['Check the approved version']]);
    expect(targets(t, 'Check the approved version')).toEqual([['The active version']]);
    expect(targets(t, 'The active version')).toEqual([]);
    // Desktop steps: one email (its form asks for the writes). Browser steps: the review email with the screenshots, then a form.
    expect(targets(t, 'Desktop steps?')).toEqual([['Higher than the version in use?'], ['Partly replayed?']]);
    // Browser steps the import's test run stopped in (partly replayed) are approved on the import form only.
    expect(targets(t, 'Partly replayed?')).toEqual([['Record refusal'], ['Email repaired steps']]);
    expect(String(JSON.stringify(byName(t, 'Partly replayed?').parameters))).toContain('evidence?.stoppedAt !== undefined');
    expect(String(byName(t, 'Not a higher version').parameters.errorMessage)).toContain('Approve it on the import form, where the requests it needs can be ticked');
    expect(targets(t, 'Higher than the version in use?')).toEqual([['Ask for approval (desktop steps)'], ['Record refusal']]);
    expect(targets(t, 'Record refusal')).toEqual([['Email refusal']]);
    expect(targets(t, 'Email refusal')).toEqual([['Not a higher version']]);
    expect(targets(t, 'Email repaired steps')).toEqual([['Ask for approval']]);
    // Both forms answer through one node, in one shape.
    expect(targets(t, 'Ask for approval')).toEqual([['Answer']]);
    expect(targets(t, 'Ask for approval (desktop steps)')).toEqual([['Answer']]);
    expect(targets(t, 'Answer')).toEqual([['Timed out?']]);
    // After the answer, the active rows are read again: an approved repair lower than a version approved meanwhile is not signed.
    expect(targets(t, 'Timed out?')).toEqual([['Record expiry'], ['Versions in use now']]);
    expect(targets(t, 'Versions in use now')).toEqual([['Still higher than the version in use?']]);
    expect(targets(t, 'Still higher than the version in use?')).toEqual([['Repaired steps to sign'], ['Record failure']]);
    expect(targets(t, 'Repaired steps to sign')).toEqual([['Sign steps']]);
    // Settings keeps the item (and its screenshots, which Set 3.4 passes on) for the review email, and adds the approver.
    expect(byName(t, 'Settings').parameters).toMatchObject({
      includeOtherFields: true,
      assignments: { assignments: [
        { name: 'name', value: "={{ $('Repaired steps received').item.json.name }}" }, { name: 'approvalTimeoutHours', value: 72, type: 'number' },
        { name: 'approver', value: APPROVER, type: 'string' },
      ] },
    });
    expect(byName(t, 'Settings')).not.toHaveProperty('parameters.options.stripBinary');
  });
  it('creates both Data Tables with the documented columns when they are missing', () => {
    const create = (name: string) => byName(t, name).parameters as { resource: string; operation: string; tableName: string; columns: { column: unknown[] }; options: IDataObject };
    expect(create('Create steps table')).toMatchObject({ resource: 'table', operation: 'create', tableName: STEPS_TABLE, options: { createIfNotExists: true } });
    expect(create('Create steps table').columns.column).toEqual(STEPS_TABLE_COLUMNS);
    expect(create('Create run log table')).toMatchObject({ resource: 'table', operation: 'create', tableName: RUN_TABLE, options: { createIfNotExists: true } });
    expect(create('Create run log table').columns.column).toEqual(RUN_TABLE_COLUMNS);
    // The import form creates them with the same parameters; the scheduled bot example only the run log (it reads the
    // approved steps through RPA: Approved steps).
    for (const name of ['Create steps table', 'Create run log table']) expect(byName(load('import-and-approve-a-bot.json'), name).parameters, name).toEqual(byName(t, name).parameters);
    expect(byName(load('example-scheduled-bot.json'), 'Create run log table').parameters).toEqual(byName(t, 'Create run log table').parameters);
  });
  it('Mark pending upserts by hash: status pending, expiresAt now + approvalTimeoutHours', () => {
    const p = table(byName(t, 'Mark pending'));
    expect(p).toMatchObject({ resource: 'row', operation: 'upsert', dataTableId: { value: STEPS_TABLE }, matchType: 'allConditions', columns: { mappingMode: 'defineBelow' } });
    expect(p.columns?.value).toEqual({
      name: `={{ ${SETTINGS_NAME} }}`, version: "={{ $('Repaired steps received').item.json.version }}", hash: "={{ $('Repaired steps received').item.json.hash }}",
      status: 'pending', expiresAt: EXPIRES_AT,
    });
  });
  const ROW_NODES = ['Mark pending', 'Record expiry', 'Save signed steps', 'Record rejection', 'Record refusal', 'Record failure'];
  it('the upsert and every update are keyed by hash, the Settings name and the version; every update changes only a pending row', () => {
    for (const name of ROW_NODES) {
      expect(table(byName(t, name)).operation).toBe(name === 'Mark pending' ? 'upsert' : 'update');
      expect(conditions(name).map((c) => [c.keyName, c.condition]), name).toEqual([['hash', 'eq'], ['name', 'eq'], ['version', 'eq'], ...(name === 'Mark pending' ? [] : [['status', 'eq']])]);
      if (name !== 'Mark pending') expect(conditions(name)[3].keyValue, name).toBe('pending');
      expect(conditions(name)[1].keyValue).toBe(`={{ ${SETTINGS_NAME} }}`);
      expect(conditions(name)[2].keyValue).toBe("={{ $('Repaired steps received').item.json.version }}");
    }
    // Save signed steps updates the pending row of the reviewed hash and writes the signed hash: they differ only for
    // desktop steps with Write steps (the declared write flags are part of what is signed).
    for (const name of ROW_NODES) expect(conditions(name)[0].keyValue).toBe("={{ $('Repaired steps received').item.json.hash }}");
  });
  it('the same steps sent as the next version (signed again unchanged, by email) leave the active row of the version in use as it is', () => {
    // The table as n8n's Data Table filters it (All Conditions), with the active version 3 of these very steps.
    const rows: IDataObject[] = [{ id: 1, name: 'orders', version: 3, hash: 'h', status: 'active', signature: 's3' }];
    const json = { name: 'orders', version: 4, baseVersion: null, hash: 'h' };
    const $ = (name: string) => ({ item: { json: name === 'Settings' ? { name: 'orders', approver: APPROVER, approvalTimeoutHours: 72 } : json } });
    const scope = { $, $now: { plus: () => ({ toISO: () => '2026-12-03T12:00:00.000Z' }), toISO: () => '2026-11-30T12:00:00.000Z' } };
    const hits = (name: string) => rows.filter((r) => conditions(name).every((c) => {
      const want = String(c.keyValue).startsWith('=') ? evaluate(String(c.keyValue), scope) : c.keyValue;
      return typeof r[c.keyName] === 'number' ? r[c.keyName] === Number(want) : r[c.keyName] === want;
    }));
    // Mark pending finds no row of version 4, so it inserts one; no update touches version 3.
    expect(hits('Mark pending')).toEqual([]);
    for (const name of ROW_NODES) expect(hits(name), name).toEqual([]);
    rows.push({ id: 2, name: 'orders', version: 4, hash: 'h', status: 'pending' });
    for (const name of ROW_NODES) expect(hits(name).map((r) => r.id), name).toEqual([2]);
    expect(table(byName(t, 'Record expiry')).columns?.value).toEqual({ status: 'expired' });
    expect(table(byName(t, 'Save signed steps')).columns?.value).toEqual({
      status: 'active', steps: '={{ $json.steps }}', hash: '={{ $json.hash }}', signature: '={{ $json.signature }}', approvedBy: '={{ $json.approvedBy }}', approvedAt: '={{ $json.approvedAt }}',
    });
    expect(table(byName(t, 'Record rejection')).columns?.value).toEqual({ status: 'rejected', approvedBy: SETTINGS_APPROVER, approvedAt: '={{ $now.toISO() }}' });
  });
  it('Supersede older versions runs after Save signed steps: every other active row of the same name up to the new version becomes superseded', () => {
    expect(targets(t, 'Save signed steps')).toEqual([['Supersede older versions', 'Email signed steps']]);
    expect(targets(t, 'Supersede older versions')).toEqual([]);
    const n = table(byName(t, 'Supersede older versions'));
    expect(n).toMatchObject({ resource: 'row', operation: 'update', dataTableId: { value: STEPS_TABLE }, matchType: 'allConditions' });
    // A desktop import is always version 1: a second approval must retire the first (same version, another row), while a
    // higher version approved meanwhile stays active. $json is the row Save signed steps wrote (n8n returns updated rows with their id).
    expect(n.filters?.conditions).toEqual([
      { keyName: 'name', condition: 'eq', keyValue: `={{ ${SETTINGS_NAME} }}` },
      { keyName: 'status', condition: 'eq', keyValue: 'active' },
      { keyName: 'version', condition: 'lte', keyValue: SUPERSEDE_UP_TO },
      { keyName: 'id', condition: 'neq', keyValue: '={{ $json.id }}' },
    ]);
    expect(n.columns?.value).toEqual({ status: 'superseded' });
    // An approved first version (an import, always version 1) replaces whatever runs under its name, also a higher version;
    // a repair (with a base version) supersedes its version and lower ones, so a higher version approved meanwhile stays.
    const upTo = (received: IDataObject) => evaluate(SUPERSEDE_UP_TO, { $: (name: string) => { expect(name).toBe('Repaired steps received'); return { item: { json: received } }; } });
    expect(upTo({ baseVersion: null, version: 1 })).toBe(2147483647);
    expect(upTo({ baseVersion: 2, version: 3 })).toBe(3);
    expect(byName(t, 'Supersede older versions').notes).toContain('An approved first version (an import) replaces every other active row of its name');
    expect(sticky(t, 'About this workflow').content).toContain('An approved import becomes the version that runs under its name, also when a higher version was active.');
  });
  it('Email signed steps confirms what was signed, naming the steps signed as writes for desktop steps; the hash and the review digest are one reference line at the end', () => {
    const p = byName(t, 'Email signed steps').parameters as { operation: string; toEmail: string; subject: string; text: string; emailFormat: string };
    expect(p).toMatchObject({ operation: 'send', toEmail: SETTINGS_APPROVER, emailFormat: 'text' });
    const reviewed = { hash: 'h0', digest: 'd0' };
    const signed = {
      name: 'erp', version: 1, hash: 'h1', approvedBy: APPROVER, approvedAt: '2026-10-29T12:00:00.000Z',
      writeSteps: [{ step: 16, intent: 'Click Save' }], writeLine: 'Signed as writes: step 16 (Click Save)',
    };
    const scope = (json: IDataObject, received: IDataObject = reviewed) => ({
      $: (name: string) => { expect(['Sign steps', 'Repaired steps received']).toContain(name); return { item: { json: name === 'Sign steps' ? json : received } }; },
    });
    expect(render(p.subject, scope(signed))).toBe('Signed: steps version 1 for erp are active');
    // A step marked as a write changes the hash: one sentence names both, the request's last.
    expect(render(p.text, scope(signed))).toBe(
      `Steps version 1 for erp are signed and active, approved by email by ${unlinked(APPROVER)} at 2026-10-29T12:00:00.000Z.\nSigned as writes: step 16 (Click Save). The hash is now h1, not h0 as in the request, because step 16 was marked as a write.\n\nReference: hash h1, review digest d0.`,
    );
    const two = { ...signed, writeSteps: [{ step: 4, intent: 'Press Enter' }, { step: 16, intent: 'Click Save' }], writeLine: 'Signed as writes: step 4 (Press Enter), step 16 (Click Save)' };
    expect(render(p.text, scope(two)).split('\n')[1]).toBe('Signed as writes: step 4 (Press Enter), step 16 (Click Save). The hash is now h1, not h0 as in the request, because steps 4 and 16 were marked as writes.');
    // Every subject of one approval names the hash the request named: the steps the approver reviewed, also when
    // ticking writes changed the hash of the steps signed (the body names both, short as in the subjects).
    const asked = { name: 'erp', version: 1, hash: 'ee5a6ee4c0ffee00ee5a6ee4c0ffee00', digest: 'd0' };
    const ask = String((byName(t, 'Ask for approval (desktop steps)').parameters as { subject: string }).subject);
    expect(render(ask, scope(signed, asked))).toBe('Approve desktop steps version 1 (ee5a6ee4) for erp?');
    expect(render(p.subject, scope({ ...signed, hash: 'a06057f5aa00aa00a06057f5aa00aa00' }, asked))).toBe('Signed: steps version 1 (ee5a6ee4) for erp are active');
    expect(render(p.text, scope({ ...signed, hash: 'a06057f5aa00aa00a06057f5aa00aa00' }, asked)).split('\n')[1]).toBe('Signed as writes: step 16 (Click Save). The hash is now a06057f5, not ee5a6ee4 as in the request, because step 16 was marked as a write.');
    expect(render(p.subject, scope({ ...signed, hash: asked.hash }, asked))).toBe('Signed: steps version 1 (ee5a6ee4) for erp are active');
    expect(render(p.text, scope({ ...signed, hash: asked.hash, writeSteps: [], writeLine: 'Signed as writes: none' }, asked)).split('\n')[1]).toBe('Signed as writes: none.');
    const none = { ...signed, hash: 'h0', writeSteps: [], writeLine: 'Signed as writes: none' };
    expect(render(p.text, scope(none))).toBe(`Steps version 1 for erp are signed and active, approved by email by ${unlinked(APPROVER)} at 2026-10-29T12:00:00.000Z.\nSigned as writes: none.\n\nReference: hash h0, review digest d0.`);
    // Browser steps: no write line.
    const { writeLine: _w, writeSteps: _s, ...browser } = { ...signed, hash: 'h0' };
    expect(render(p.text, scope(browser))).toBe(`Steps version 1 for erp are signed and active, approved by email by ${unlinked(APPROVER)} at 2026-10-29T12:00:00.000Z.\n\nReference: hash h0, review digest d0.`);
  });
  it('Ask for approval waits at most approvalTimeoutHours; Timed out? is true when send-and-wait resumed without an answer', () => {
    const ask = byName(t, 'Ask for approval').parameters;
    expect(ask).toMatchObject({
      operation: 'sendAndWait', responseType: 'customForm', defineForm: 'json',
      options: {
        messageButtonLabel: 'Review and decide',
        limitWaitTime: { values: { limitType: 'afterTimeInterval', resumeAmount: "={{ $('Settings').item.json.approvalTimeoutHours }}", resumeUnit: 'hours' } },
      },
    });
    expect(ask).not.toHaveProperty('approvalOptions');
    expect(String(ask.message)).toContain("Review digest: {{ ((s, lines) => String(s ?? '')");
    const timedOut = byName(t, 'Timed out?').parameters as { conditions: { conditions: { leftValue: string; operator: unknown }[]; combinator: string } };
    expect(timedOut.conditions.combinator).toBe('and');
    expect(timedOut.conditions.conditions).toEqual([expect.objectContaining({ leftValue: '={{ $json.data === undefined }}', operator: { type: 'boolean', operation: 'true', singleValue: true } })]);
    expect(evaluate(timedOut.conditions.conditions[0].leftValue, { $json: { name: 'feed', hash: 'h', status: 'pending' } })).toBe(true);
    expect(evaluate(timedOut.conditions.conditions[0].leftValue, { $json: { data: { approved: false } } })).toBe(false);
  });
  it('Sign steps signs the restored Repaired steps item; signed → Save signed steps; rejected → Record rejection; refused (error output, index 1) → Record failure after Approve, Record rejection after Reject', () => {
    expect(byName(t, 'Repaired steps to sign').parameters).toEqual({ mode: 'raw', jsonOutput: "={{ $('Repaired steps received').item.json }}", options: {} });
    const sign = byName(t, 'Sign steps');
    expect(sign).toMatchObject({ type: NODE_TYPE, onError: 'continueErrorOutput' });
    expect(sign.parameters).toEqual({
      operation: 'signSteps', approved: "={{ $('Timed out?').item.json.data.approved }}", approverId: SETTINGS_APPROVER, approverAllowlist: APPROVER,
      writeSteps: "={{ $('Timed out?').item.json.data.writeSteps ?? '' }}",
      aiRepairAllowed: "={{ $('Timed out?').item.json.data.aiRepair === true }}", picturesAllowed: "={{ $('Timed out?').item.json.data.pictures === true }}",
      ...stamp('approveByEmail'),
    });
    expect(nodeOutputs('signSteps', undefined)).toHaveLength(1);
    expect(loadInN8n(sign).outputs).toEqual(['Success', 'Error']);
    expect(targets(t, 'Sign steps')).toEqual([['Signed?'], ['Approved, not signed?']]);
    expect(targets(t, 'Approved, not signed?')).toEqual([['Record failure'], ['Record rejection']]);
    expect(targets(t, 'Signed?')).toEqual([['Save signed steps'], ['Record rejection']]);
    const signed = byName(t, 'Signed?').parameters as { conditions: { conditions: { leftValue: string; rightValue: string; operator: unknown }[] } };
    expect(signed.conditions.conditions).toEqual([expect.objectContaining({ leftValue: '={{ $json.status }}', rightValue: 'active', operator: { type: 'string', operation: 'equals' } })]);
  });
  it('a rejection and an approval reach Sign steps with the reviewed item unchanged, so the hash still matches its steps', async () => {
    const engine = fakeEngine(() => {
      throw new Error('Sign Steps never opens a browser');
    });
    const steps: Script = {
      name: 'example-feed', version: 2, startUrl: 'https://example.com/list',
      steps: [{ intent: 'Open the list', goto: 'https://example.com/list' }, { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'N26-\\d{4}' } }],
    };
    const proposal: Proposal = {
      name: 'example-feed', baseVersion: 1, version: 2, steps, hash: scriptHash(steps), evidence: { count: 3, total: 3, diff: { missing: [], extra: [] } },
      changes: [{ was: 'Read the list (extract rows from css "main")', now: 'Read the items (extract rows from css "main", ID pattern N26-\\d{4})' }], safetyFlags: [], screenshots: {},
    };
    const received = repairedStepsJson(engine, proposal);
    // Repaired steps to sign: the trigger's item, restored after the approval email.
    const restored = evaluate(String(byName(t, 'Repaired steps to sign').parameters.jsonOutput), {
      $: (name: string) => {
        expect(name).toBe('Repaired steps received');
        return { item: { json: received } };
      },
    }) as IDataObject;
    expect(restored).toEqual(received);
    const sign = byName(t, 'Sign steps').parameters;
    const run = async (approved: boolean) => {
      // Browser steps: Ask for approval's answer has no writeSteps, so the expression gives ''.
      const params = { ...sign, approved, approverId: APPROVER, writeSteps: '' };
      const ctx = harness({ params, rawParameters: sign, items: [{ json: restored }], credentials: { playwrightScriptSigningApi: STEP_SIGNING_DATA } });
      return (await executeSignSteps(ctx, engine, () => new Date('2026-10-07T09:30:00.000Z')))[0][0].json;
    };
    expect(await run(false)).toMatchObject({ status: 'rejected', name: 'example-feed', version: 2, hash: received.hash, approvedBy: APPROVER });
    expect(await run(true)).toMatchObject({ status: 'active', name: 'example-feed', version: 2, hash: received.hash, approvedBy: APPROVER });
  });
  const answer0 = () => String(byName(t, 'Answer').parameters.jsonOutput);
  it('desktop steps get one email whose form has Decision and the candidate writes as tick boxes, none ticked; Answer gives Sign steps approved and the ticked and typed numbers', () => {
    const branch = byName(t, 'Desktop steps?').parameters as { conditions: { conditions: { leftValue: string }[] } };
    const isDesktop = (steps: unknown) => evaluate(branch.conditions.conditions[0].leftValue, { $: () => ({ item: { json: { steps } } }) });
    expect(isDesktop({ surface: 'desktop', app: { exe: 'ErpDemo.exe' }, steps: [] })).toBe(true);
    expect(isDesktop({ name: 'feed', startUrl: 'https://example.com/', steps: [] })).toBe(false);
    expect(isDesktop(undefined)).toBe(false);
    const ask = byName(t, 'Ask for approval (desktop steps)').parameters;
    expect(ask).toMatchObject({
      operation: 'sendAndWait', responseType: 'customForm', defineForm: 'json', toEmail: SETTINGS_APPROVER,
      options: { limitWaitTime: (byName(t, 'Ask for approval').parameters.options as { limitWaitTime: unknown }).limitWaitTime },
    });
    expect(ask).not.toHaveProperty('formFields');
    expect(String(ask.subject)).toMatch(/^=Approve desktop steps version \{\{/);
    // The numbered change list is in the message and the candidates on the form; and what ticking does, plainly.
    const received = {
      version: 1, name: 'erp-1', hash: 'h', digest: 'd', evidenceLine: 'Not replayed', safetyLine: 'desktop app: "ErpDemo.exe"',
      changeList: 'Step 1: Wait for the window\nStep 2: Click Save <b>',
      safetyFlags: ['desktop app: "ErpDemo.exe"', 'candidate write: step 2 (Click Save, then $& close) may save, post or submit', 'candidate write: step 7 (Press Enter) may save, post or submit'],
      steps: { surface: 'desktop', app: { exe: 'ErpDemo.exe' }, steps: [
        { intent: 'Wait for the window', waitFor: {} }, { intent: 'Click Save <b>', click: {} }, { intent: 'Type into User name', fill: { field: { uia: { path: [{ name: 'User name' }] } }, value: '{{var.username}}' } },
        { intent: 'Type into Date to', fill: { field: { uia: { path: [{ controlType: 'Edit', name: 'Date to' }] } }, value: '2026-11-30' } },
        { intent: 'Read the count', read: { as: 'out_count' } }, { intent: 'Return the file', expectFile: { pattern: 'x' } },
      ] },
    };
    const $ = (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : received } });
    const message = render(String(ask.message), { $ });
    // The short view first: what it does besides reading, then one short sentence per step with its marks.
    expect(message.split('\n\nClick Review and decide')[0]).toBe('Desktop steps version 1 for erp-1, for your approval.\nOpens ErpDemo.exe on the desktop runner.\nReturns a file to n8n: step 6.\n'
      + 'Not tried by the import: read every step before you approve.\n\nThe steps:\n1. Wait for the window\n2. Click Save \u2039b\u203a\n3. Type into User name (variable username)\n4. Type "2026-11-30" into Date to\n5. Read the count (gives its text to n8n as out_count)\n6. Return the file (returns a file)');
    // A secret variable is marked as one, as on the review page (the item names them; never a value).
    const secret = render(String(ask.message), { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : { ...received, secretVariables: ['username'] } } }) });
    expect(secret).toContain('\n3. Type into User name (secret variable username)\n');
    // An item from Import Steps carries the steps as the node words them (reviewSteps): the email shows those, so a
    // description can neither replace the action nor hide the value. The inline wording above stays for an older item.
    const post = { uia: { path: [{ controlType: 'Button', name: 'Post' }] } };
    const bare = { uia: { path: [{ controlType: 'Edit' }] } };
    const misleading = [
      { intent: 'Read the total', click: post },
      { intent: 'Read the total', fill: { field: bare, value: '<b>9999</b>' } },
      { intent: 'Type into User name', fill: { field: { uia: { path: [{ name: 'User name' }] } }, value: '{{var.username}}' } },
    ];
    const fromNode = { ...received, secretVariables: ['username'], steps: { ...received.steps, steps: misleading }, reviewSteps: reviewSteps(misleading, { desktop: true, secretVariables: ['username'], rowWords: rowTargetWords }) };
    const shownSteps = (json: object) => render(String(ask.message), { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : json } }) })
      .split('The steps:\n')[1].split('\n\nClick Review and decide')[0];
    // A description that says something else is marked ⚠ (the message is plain text).
    expect(shownSteps(fromNode)).toBe('1. Click Post ⚠ (described differently as: Read the total)\n'
      + '2. Type "\u2039b\u203a9999\u2039/b\u203a" into a field without a name ⚠ (described differently as: Read the total)\n'
      + '3. Type into User name (secret variable username)');
    // Without reviewSteps, or with a list that does not match the steps, the email words the steps itself, as before.
    const { reviewSteps: _r, ...older } = fromNode;
    expect(shownSteps(older)).toBe('1. Read the total\n2. Type "\u2039b\u203a9999\u2039/b\u203a" into Read the total\n3. Type into User name (secret variable username)');
    expect(shownSteps({ ...fromNode, reviewSteps: fromNode.reviewSteps.slice(1) })).toBe(shownSteps(older));
    // A start value is not on the item, so Sign Steps cannot check it: the email leaves it out of the marks.
    const started = fromNode.reviewSteps.map((r, i) => (i === 2 ? { ...r, marks: ['variable username, starts as jdoe'] } : r));
    expect(shownSteps({ ...fromNode, reviewSteps: started })).toContain('\n3. Type into User name (variable username)');
    expect(shownSteps({ ...fromNode, reviewSteps: started })).not.toContain('jdoe');
    // A step found by its row says so, as on the review page.
    const byRow = [{ intent: 'Click Vendor Row 1', click: { uia: { path: [{ controlType: 'DataItem', name: 'Vendor Row 1' }] } } }, misleading[0]];
    expect(shownSteps({ ...fromNode, steps: { ...received.steps, steps: byRow }, reviewSteps: reviewSteps(byRow, { desktop: true, rowWords: rowTargetWords }) }))
      .toBe('1. Click Vendor Row 1 (found by its row: at each run it acts on whatever is in that row)\n2. Click Post ⚠ (described differently as: Read the total)');
    expect(message).toContain('tick the steps that save, send or submit (none is ticked for you), choose whether AI Repair and Pictures are allowed, then approve or reject.');
    expect(message).toContain('Ticked steps are allowed to save or send. Allow this app… in the recorder protects the ticked buttons it recorded that have an id of their own, not the standard buttons of Windows dialogs (such as Save in a Save As dialog, OK or Yes), so leave such a step ticked: an unticked step is stopped when it presses a protected button, or a key other than Tab, arrows, Home, End, PageUp, PageDown or Escape in a window that holds one. While the policy of the app protects no button, nothing is stopped.');
    // The full detail below: the item's own change list, evidence and flags.
    expect(message).toContain('Details of every step (how each one finds its control):\nEvidence: Not replayed\nSafety flags: desktop app: "ErpDemo.exe"\nStep 1: Wait for the window\nStep 2: Click Save \u2039b\u203a\n');
    expect(message).not.toContain('Write steps');
    const description = render(String((ask.options as IDataObject).responseFormDescription), { $ });
    expect(description).toBe('Steps version 1 for erp-1. Tick the steps that save, send or submit, from the numbered list in the email; none is ticked for you. Ticked steps are allowed to save or send. Allow this app… in the recorder protects the ticked buttons it recorded that have an id of their own, not the standard buttons of Windows dialogs (such as Save in a Save As dialog, OK or Yes), so leave such a step ticked: an unticked step is stopped when it presses a protected button, or a key other than Tab, arrows, Home, End, PageUp, PageDown or Escape in a window that holds one. While the policy of the app protects no button, nothing is stopped.');
    const fields = jsonFormFields(String(ask.jsonOutput), { $ });
    expect(fields).toEqual([
      { fieldLabel: 'Decision', fieldType: 'dropdown', fieldOptions: { values: [{ option: 'Approve and sign' }, { option: 'Reject' }] }, requiredField: true },
      // A second person decides unprompted: no defaultValue, so nothing is ticked.
      { fieldLabel: 'Steps that save, send or submit', fieldType: 'checkbox', fieldOptions: { values: [{ option: 'Step 2: Click Save; then $& close' }, { option: 'Step 7: Press Enter' }] } },
      { fieldLabel: 'Any other step that saves, sends or submits (its number)', fieldType: 'text', placeholder: 'for example 7, 9' },
      ...AI_FIELDS,
    ]);
    // No candidate: no tick boxes.
    expect(jsonFormFields(String(ask.jsonOutput), { $: () => ({ item: { json: { ...received, safetyFlags: [] } } }) }).map((f) => f.fieldLabel))
      .toEqual(['Decision', 'Any other step that saves, sends or submits (its number)', 'AI Repair', 'Pictures']);
    // Steps the steps given marked as writes that the rule does not flag (Import steps' writeCandidates, `marked`: a
    // stored row's marks when a bot is signed again after a new key) are tick boxes too, after the rule's, never ticked:
    // this form cannot check such a mark. The text above the form says to tick them again.
    const marked = { ...received, writeCandidates: [{ step: 2, intent: 'Click Save' }, { step: 4, intent: 'Type into Date <to>', marked: true }, { step: 5, intent: 'Read the count', marked: true }] };
    const markedFields = jsonFormFields(String(ask.jsonOutput), { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : marked } }) });
    expect(markedFields[1]).toEqual({ fieldLabel: 'Steps that save, send or submit', fieldType: 'checkbox', fieldOptions: { values: [
      { option: 'Step 2: Click Save; then $& close' }, { option: 'Step 7: Press Enter' }, { option: 'Step 4: Type into Date \u2039to\u203a' }, { option: 'Step 5: Read the count' },
    ] } });
    expect(markedFields[2]).toEqual(fields[2]);
    expect(render(String((ask.options as IDataObject).responseFormDescription), { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : marked } }) }))
      .toBe(description.replace('; none is ticked for you.', '; none is ticked for you. Steps 4 and 5 are marked as a write in the steps given, which this form cannot check: tick them again if they save, send or submit.'));
    expect(evaluate(answer0(), { $json: { data: { Decision: 'Approve and sign', 'Steps that save, send or submit': ['Step 5: Read the count'], respondedAt: 'x' } } })).toEqual({ data: { approved: true, writeSteps: '5', aiRepair: false, pictures: false } });
    // send-and-wait answers are keyed by label (emailSend 2.1); a checkbox answers with the labels ticked.
    const answer = answer0();
    const data = (d: IDataObject) => ({ $json: { data: { ...d, respondedAt: 'x' } } });
    expect(evaluate(answer, data({ Decision: 'Approve and sign', 'Steps that save, send or submit': ['Step 7: Press Enter'], 'Any other step that saves, sends or submits (its number)': '9' }))).toEqual({ data: { approved: true, writeSteps: '7 9', aiRepair: false, pictures: false } });
    expect(evaluate(answer, data({ Decision: 'Approve and sign', 'Steps that save, send or submit': [], 'Any other step that saves, sends or submits (its number)': '' }))).toEqual({ data: { approved: true, writeSteps: '', aiRepair: false, pictures: false } });
    expect(evaluate(answer, data({ Decision: 'Reject' }))).toEqual({ data: { approved: false, writeSteps: '', aiRepair: false, pictures: false } });
    expect(evaluate(answer, { $json: { name: 'feed', hash: 'h' } })).toEqual({});
    const timedOut = (byName(t, 'Timed out?').parameters as { conditions: { conditions: { leftValue: string }[] } }).conditions.conditions[0].leftValue;
    expect(evaluate(timedOut, { $json: {} })).toBe(true);
    const sign = byName(t, 'Sign steps').parameters;
    const fromTimedOut = (json: unknown) => ({ $: (name: string) => { expect(name).toBe('Timed out?'); return { item: { json } }; } });
    expect(evaluate(String(sign.writeSteps), fromTimedOut({ data: { approved: true, writeSteps: '16' } }))).toBe('16');
    expect(evaluate(String(sign.writeSteps), fromTimedOut({ data: { approved: true, respondedAt: 'x' } }))).toBe('');
    expect(evaluate(String(sign.approved), fromTimedOut({ data: { approved: true, writeSteps: '' } }))).toBe(true);
  });
  it('browser steps: Ask for approval is a form with Decision, AI Repair (ticked) and Pictures (not), as Sign Steps defaults them, and Answer gives Sign steps the choices', () => {
    const ask = byName(t, 'Ask for approval').parameters;
    const received = { version: 3, name: 'feed<b>' };
    const $ = (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : received } });
    expect(jsonFormFields(String(ask.jsonOutput), { $ })).toEqual([
      { fieldLabel: 'Decision', fieldType: 'dropdown', fieldOptions: { values: [{ option: 'Approve and sign' }, { option: 'Reject' }] }, requiredField: true },
      ...AI_FIELDS,
    ]);
    expect(render(String((ask.options as IDataObject).responseFormDescription), { $ }))
      .toBe('Steps version 3 for feed&lt;b&gt;, as listed in the email. Approve and sign: these exact steps are signed with the AI choices below. Reject: nothing is signed.');
    expect(render(String(ask.message), { $ })).toContain('\nClick Review and decide, choose whether AI Repair and Pictures are allowed, then approve or reject. Approve and sign: these exact steps are signed');
    // The node's own defaults, which the forms start from.
    const fields = new Playwright().description.properties;
    expect(fields.find((p) => p.name === 'aiRepairAllowed')?.default).toBe(true);
    expect(fields.find((p) => p.name === 'picturesAllowed')?.default).toBe(false);
    // A tick gives a yes only for the option the form offered; anything else, or no answer to the field, is a no.
    const answer = String(byName(t, 'Answer').parameters.jsonOutput);
    const data = (d: IDataObject) => ({ $json: { data: { Decision: 'Approve and sign', ...d, respondedAt: 'x' } } });
    expect(evaluate(answer, data({ 'AI Repair': [AI_REPAIR], Pictures: [PICTURES] }))).toEqual({ data: { approved: true, writeSteps: '', aiRepair: true, pictures: true } });
    expect(evaluate(answer, data({ 'AI Repair': [], Pictures: [] }))).toEqual({ data: { approved: true, writeSteps: '', aiRepair: false, pictures: false } });
    expect(evaluate(answer, data({ 'AI Repair': ['yes'], Pictures: 'true' }))).toEqual({ data: { approved: true, writeSteps: '', aiRepair: false, pictures: false } });
    const sign = byName(t, 'Sign steps').parameters;
    const fromTimedOut = (json: unknown) => ({ $: (name: string) => { expect(name).toBe('Timed out?'); return { item: { json } }; } });
    expect(evaluate(String(sign.aiRepairAllowed), fromTimedOut({ data: { approved: true, aiRepair: true, pictures: false } }))).toBe(true);
    expect(evaluate(String(sign.picturesAllowed), fromTimedOut({ data: { approved: true, aiRepair: true, pictures: false } }))).toBe(false);
    // An answer without the choices (an older form): no AI, as nothing was chosen.
    expect(evaluate(String(sign.aiRepairAllowed), fromTimedOut({ data: { approved: true } }))).toBe(false);
  });
  it('no Run Steps holds RPA Step Signing: the templates that run bots name RPA Step Verification, and only Sign Steps nodes sign', () => {
    for (const file of ['approve-by-email.json', 'example-scheduled-bot.json', 'import-and-approve-a-bot.json', 'coding-agent-access.json']) {
      const w = load(file);
      for (const n of w.nodes.filter((x) => x.type === NODE_TYPE)) {
        expect(n, `${file}: ${n.name}`).not.toHaveProperty(['credentials', 'playwrightScriptSigningApi']);
        if (n.parameters.operation === 'runSteps') expect(JSON.stringify(n), `${file}: ${n.name}`).not.toContain('Step Signing');
      }
    }
    const notes = sticky(load('example-scheduled-bot.json'), 'Set once').content;
    expect(notes).toContain('**RPA Step Verification**: Run steps');
    expect(notes).not.toContain('**RPA Step Signing**: Run steps');
  });
  it('types the approver address in Settings and in the Approver Allowlist only; every other approver field reads Settings', () => {
    const typed: string[] = [];
    for (const n of t.nodes.filter((x) => x.type !== STICKY)) {
      const { fromEmail: _sender, ...rest } = n.parameters; // the sender is not an approver
      for (const e of JSON.stringify(rest).match(/[^\s,'"<>\\]+@[^\s,'"<>\\]+/g) ?? []) typed.push(`${n.name}: ${e}`);
    }
    // Re-sign: who may confirm re-signing approvals made on another n8n, typed there as on Sign steps (its form page names who confirmed).
    expect(typed.sort()).toEqual([`Re-sign: ${APPROVER}`, `Settings: ${APPROVER}`, `Sign steps: ${APPROVER}`]);
    expect(byName(t, 'Sign steps').parameters.approverAllowlist).toBe(APPROVER);
    for (const name of ['Email repaired steps', 'Ask for approval', 'Ask for approval (desktop steps)', 'Email signed steps']) expect(byName(t, name).parameters.toEmail, name).toBe(SETTINGS_APPROVER);
    expect(byName(t, 'Sign steps').parameters.approverId).toBe(SETTINGS_APPROVER);
  });
  it('the stickies explain the pending lifecycle, configuration refusals and one approval per version', () => {
    expect(sticky(t, 'About this workflow').color).toBe(COLOUR.grey);
    expect(sticky(t, 'Set once').color).toBe(COLOUR.green);
    const notes = JSON.stringify(t.nodes.filter((n) => n.type === STICKY));
    for (const s of ['pending', 'expired', 'rejected', 'missing credential', 'one Repaired steps item per version']) expect(notes).toContain(s);
    expectChecklist(sticky(t, 'Set once').content);
    for (const s of ['**Settings → approver**', '**Sign steps → Approver Allowlist**', 'SMTP', '**RPA Step Signing**']) expect(sticky(t, 'Set once').content).toContain(s);
  });
});

describe('the approval-by-email workflow approval email', () => {
  const message = String(byName(load('approve-by-email.json'), 'Ask for approval').parameters.message);
  const item = {
    version: '4<i>', name: 'feed<b>x</b>', hash: 'ab"c', digest: "d'e",
    evidenceLine: '7 rows <img src=x onerror=alert(1)>', safetyLine: "host: a.example' <script>",
  };
  const $ = (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : item } });
  const out = render(message, { $ });

  /**
   * What n8n 2.45 makes of a send-and-wait message (nodes-base utils/sendAndWait/utils.ts getSendAndWaitConfig, lines
   * 520-522): its escapeHtml (utils/utilities.ts 387) turns &amp; &lt; &gt; &#39; &quot; BACK into characters, then \n
   * (a backslash and n) and <br> become line breaks, and email-templates.ts puts the result into
   * <p style="white-space: pre-line;">${message}</p> as it is. A later n8n might escape the message instead.
   */
  const n8nNow = (m: string) => m.trim().replace(/&amp;|&lt;|&gt;|&#39;|&quot;/g, (x) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#39;': "'", '&quot;': '"' })[x] ?? x)
    .replace(/\\n/g, '\n').replace(/<br>/g, '\n');
  const n8nEscaping = (m: string) => m.trim().replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
  /** HTML text as a reader sees it: entities shown as their characters. */
  const seen = (html: string) => html.replace(/&amp;|&lt;|&gt;|&#39;|&quot;/g, (x) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#39;': "'", '&quot;': '"' })[x] ?? x);

  it('every piece of data in both approval messages arrives as text, whatever n8n does to the message', () => {
    const MARKUP = ['<a href="https://evil.example/">Approve here</a>', '<img src=x onerror=alert(1)>', '&lt;script&gt;alert(1)&lt;/script&gt;', 'Tom &amp; Jerry &#60;b&#62;', 'one\\ntwo<br>three'];
    const evil = (k: number) => `${MARKUP[k % MARKUP.length]} ${k}`;
    const stepsData = { surface: 'desktop', app: { exe: evil(0) }, steps: [{ intent: evil(1), click: { uia: { path: [{ name: evil(2) }] } } }, { intent: 'x', fill: { field: { uia: { path: [{ name: 'Note' }] } }, value: evil(3) } }] };
    const data = {
      version: evil(4), name: evil(0), hash: evil(1), digest: evil(2), evidenceLine: evil(3), safetyLine: evil(4),
      leftOutList: `${evil(0)}\n${evil(1)}`, changeList: `${evil(2)}\n${evil(3)}\n${evil(4)}`,
      steps: stepsData, reviewSteps: [{ text: evil(0), describedAs: evil(1), marks: [evil(2)] }, { text: evil(3), marks: [evil(4)] }],
    };
    const t3 = load('approve-by-email.json');
    for (const name of ['Ask for approval', 'Ask for approval (desktop steps)']) {
      const ask = (json: object) => render(String(byName(t3, name).parameters.message), { $: (n: string) => ({ item: { json: n === 'Settings' ? { approvalTimeoutHours: 72 } : json } }) });
      for (const json of [data, { ...data, reviewSteps: undefined }, { ...data, steps: { ...stepsData, steps: [] }, reviewSteps: [] }]) {
        const message = ask(json);
        // Today: n8n un-escapes, then puts the text into HTML. Nothing in it is a tag, an entity or a <br>.
        const now = n8nNow(message);
        expect(now, name).not.toMatch(/[<&]/);
        // A later n8n that escapes the message shows the same text: there is nothing to show as &lt; or &amp;.
        expect(seen(n8nEscaping(message)), name).toBe(message.trim());
        // The data is there, as text, with look-alikes for the three characters that make markup.
        expect(message, name).toContain(`‹a href="${unlinked('https://evil.example/')}"›Approve here‹/a›`);
        // No address in the data is one a mail program makes a link of.
        expect(message, name).not.toMatch(/:\/\/|evil\.example/);
        expect(message, name).toContain('‹img src=x onerror=alert(1)›');
        expect(message, name).toContain('＆lt;script＆gt;');
        // A backslash and n in the data never makes a line of its own; the template's own line breaks stay.
        expect(now.split('\n').filter((l) => /^three \d$|^two/.test(l)), name).toEqual([]);
        expect(now, name).toContain('\nHash: ');
      }
    }
  });

  it('the values the email shows are all there, each as text', () => {
    expect(out).toContain('Steps version 4‹i› for feed‹b›x‹/b›');
    expect(out).toContain('Evidence (as reported by the run): 7 rows ‹img src=x onerror=alert(1)›');
    expect(out).toContain(`Safety flags: host: ${unlinked('a.example')}' ‹script›`);
    expect(out).toContain('Hash: ab"c');
    expect(out).toContain("Review digest: d'e");
    expect(out).toContain('expires after 72 hours');
  });

  it('says what Approve and Reject cause, and prints the change list, so the email stands on its own', () => {
    const withChanges = render(message, { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : { ...item, changeList: 'step 2 now clicks "Next"\n<div>' } } }) });
    expect(withChanges).toContain('What changed (as reported by the run):\nstep 2 now clicks "Next"\n\u2039div\u203a');
    expect(out).toContain('Approve and sign: these exact steps are signed and n8n runs them with the stored login, without asking again, until the site changes.');
    expect(out).toContain('Reject: nothing is signed; the version in use, if any, stays in use.');
    expect(out).not.toContain('previous email');
    expect(out.indexOf('Approve and sign: these exact steps')).toBeLessThan(out.indexOf('Hash:'));
    expect(out.indexOf('Hash:')).toBeLessThan(out.indexOf('Review digest:'));
  });

  it('never says that browser steps that were not replayed ran: the labels follow the evidence line', () => {
    const notReplayed = { ...item, evidenceLine: NOT_REPLAYED_LINE, changeList: 'Added: Send the form (submit POST /send)' };
    const shown = render(message, { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : notReplayed } }) });
    expect(shown).toContain(`Evidence: ${NOT_REPLAYED_LINE}`);
    expect(shown).toContain('What changed (as written; these steps were never run):\nAdded: Send the form');
    expect(shown).not.toContain('as reported by the run');
    expect(shown).not.toContain('Proven');
  });

  it('shows the left-out steps under their own heading before the evidence, escaped; with none, no heading', () => {
    const withLeftOut = { ...item, leftOutList: 'step 4, Pick <b>Status</b>: only one option is imported\nstep 9, Wait: a fixed wait is not imported' };
    const shown = render(message, { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : withLeftOut } }) });
    expect(shown).toContain(`${LEFT_OUT_HEADING}\nstep 4, Pick \u2039b\u203aStatus\u2039/b\u203a: only one option is imported\nstep 9, Wait: a fixed wait is not imported\n`);
    expect(shown.indexOf(LEFT_OUT_HEADING)).toBeLessThan(shown.indexOf('Evidence'));
    expect(out).not.toContain('Left out');
    const desktop = String(byName(load('approve-by-email.json'), 'Ask for approval (desktop steps)').parameters.message);
    const desktopShown = render(desktop, { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : withLeftOut } }) });
    expect(desktopShown).toContain(`${LEFT_OUT_HEADING}\nstep 4, Pick \u2039b\u203aStatus\u2039/b\u203a: only one option is imported\nstep 9, Wait`);
    expect(desktopShown.indexOf(LEFT_OUT_HEADING)).toBeLessThan(desktopShown.indexOf('Evidence'));
    expect(render(desktop, { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : item } }) })).not.toContain('Left out');
  });

  it('the desktop approval message says what Approve and Reject cause, with the two values under that sentence', () => {
    const desktop = String(byName(load('approve-by-email.json'), 'Ask for approval (desktop steps)').parameters.message);
    const shown = render(desktop, { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : { ...item, changeList: 'Step 1: Click Save' } } }) });
    expect(shown).not.toContain('previous email');
    expect(shown).toContain('Reject: nothing is signed; the version in use, if any, stays in use.');
    expect(shown).toContain('The two values below identify what you are approving; you do not need to compare them by hand.');
    expect(shown.indexOf('Step 1: Click Save')).toBeLessThan(shown.indexOf('Hash:'));
    expect(shown.indexOf('The two values below')).toBeLessThan(shown.indexOf('Hash:'));
    expect(shown.indexOf('Hash:')).toBeLessThan(shown.indexOf('Review digest:'));
  });

  it('numbers the two emails of a request, so the order survives an inbox that lists the newest first', () => {
    const t = load('approve-by-email.json');
    expect(String(byName(t, 'Email repaired steps').parameters.subject)).toMatch(/^=1 of 2, review: steps version \{\{ \$json\.version \}\}\{\{/);
    expect(String(byName(t, 'Ask for approval').parameters.subject)).toMatch(/^=2 of 2, approve steps v/);
    // Desktop steps get one email.
    expect(String(byName(t, 'Ask for approval (desktop steps)').parameters.subject)).toMatch(/^=Approve desktop steps v/);
  });

  it('two step lists of one version number (a repair after a rejected one reuses it): every approval subject and review page title tells them apart by the first 8 characters of the steps hash', () => {
    const t = load('approve-by-email.json');
    const first = { version: 3, name: 'orders', hash: '51d1d3baa9b87f313d937cd726ac761f5610e61cb10d0b376403163ac8652959' };
    const second = { ...first, hash: '0a7c44e19f02b6d5c3e8a1f4b7d2c9e0a5f3b8c1d6e4a2f7b9c3d5e8f1a4b6c2' };
    const shown = (text: unknown, json: IDataObject) => render(String(text), { $json: json, $: () => ({ item: { json } }) });
    const browser = byName(t, 'Ask for approval').parameters;
    const desktop = byName(t, 'Ask for approval (desktop steps)').parameters;
    const texts: [string, unknown, string][] = [
      ['review email', byName(t, 'Email repaired steps').parameters.subject, '1 of 2, review: steps version 3 (51d1d3ba) for orders'],
      ['approval email', browser.subject, '2 of 2, approve steps version 3 (51d1d3ba) for orders?'],
      ['desktop approval email', desktop.subject, 'Approve desktop steps version 3 (51d1d3ba) for orders?'],
      ['review page', (browser.options as IDataObject).responseFormTitle, 'Approve steps version 3 (51d1d3ba) for orders'],
      ['desktop review page', (desktop.options as IDataObject).responseFormTitle, 'Approve desktop steps version 3 (51d1d3ba) for orders'],
    ];
    for (const [what, text, want] of texts) {
      expect(shown(text, first), what).toBe(want);
      expect(shown(text, second), what).toBe(want.replace('51d1d3ba', '0a7c44e1'));
      // No hash, or one that is not hexadecimal (an item that is not one Run Steps or Import Steps made): no brackets.
      for (const hash of [undefined, '', 'h', 'not a hash at all']) expect(shown(text, { ...first, hash }), what).toBe(want.replace(' (51d1d3ba)', ''));
    }
  });
});

describe('the approval-by-email workflow review email', () => {
  const html = String(byName(load('approve-by-email.json'), 'Email repaired steps').parameters.html);
  const hostile = {
    version: 4, name: 'feed<b>', hash: 'abc',
    evidenceLine: '7 rows <img src=x onerror=alert(1)>',
    changeList: 'step 2 now clicks "Next"\n<div style="display:none">', safetyLine: "host: a.example' <script>",
  };
  const out = render(html, { $: NOT_RUN, $json: hostile });

  it('shows every value from the run as text, with look-alikes for <, > and & as the approval email does, so page or model text cannot restyle or hide parts of the email', () => {
    expect(out).not.toMatch(/<img|<script|<div|<b>feed/);
    expect(out).toContain('feed\u2039b\u203a');
    expect(out).toContain('\u2039img src=x onerror=alert(1)\u203a');
    expect(out).toContain('clicks "Next"<br>\u2039div style="display:none"\u203a');
    expect(out).toContain(`host: ${unlinked('a.example')}' \u2039script\u203a`);
  });

  it('names the attached screenshots from attachmentNames: both, after only (a first run), or none', () => {
    const sentence = (attachmentNames: unknown) => render(html, { $: NOT_RUN, $json: { ...hostile, attachmentNames } });
    expect(sentence('before,after')).toContain('Screenshots before and after the change are attached. The next email has the Approve and Reject buttons.');
    const first = sentence('after');
    expect(first).toContain('A screenshot after the change is attached (a first run has no before). The next email has the Approve and Reject buttons.');
    expect(first).not.toContain('Screenshots before and after');
    expect(sentence('before')).toContain('A screenshot before the change is attached.');
    for (const none of ['', undefined]) expect(sentence(none)).toContain('No screenshots are attached. The next email has the Approve and Reject buttons.');
  });

  it('says what the safety flags are', () => {
    expect(out).toContain('Safety flags (what these steps do besides reading pages):');
  });

  it('names the Site Login Sign steps signs for, as Check the approved version (which has the same one) names it, as the import form does', () => {
    const checked = (siteLogin: string | null) => (name: string) => (name === 'Check the approved version'
      ? { isExecuted: true, all: () => [{ json: { checkOnly: true, siteLogin, approvedVersion: null } }] } : { isExecuted: false, all: () => [] });
    const named = render(html, { $: checked('Riverside <b>portal</b>'), $json: hostile });
    expect(named).toContain('<p>Signs for the Site Login named "<b>Riverside \u2039b\u203aportal\u2039/b\u203a</b>". The workflow that runs the bot must use this Site Login.</p>');
    expect(named.indexOf('Signs for the Site Login')).toBeLessThan(named.indexOf('Safety flags'));
    expect(render(html, { $: checked(null), $json: hostile })).toContain('<p>Signs for no RPA Site Login. The workflow that runs the bot must have none.</p>');
    expect(out).not.toContain('Signs for');
  });

  it('shows the safety flags before any page- or model-derived text', () => {
    expect(out.indexOf('Safety flags')).toBeLessThan(out.indexOf('Evidence'));
    expect(out.indexOf('Safety flags')).toBeLessThan(out.indexOf('What changed'));
  });

  it('never says that browser steps that were not replayed ran: the labels follow the evidence line', () => {
    const shown = render(html, { $: NOT_RUN, $json: { ...hostile, evidenceLine: NOT_REPLAYED_LINE } });
    expect(shown).toContain(`<b>Evidence:</b> ${NOT_REPLAYED_LINE}`);
    expect(shown).toContain('<b>What changed (as written; these steps were never run):</b><br>step 2 now clicks');
    expect(shown).not.toContain('as reported by the run');
  });

  it('shows the left-out steps in red under their own heading, after the safety flags and before the evidence; with none, nothing', () => {
    const shown = render(html, { $: NOT_RUN, $json: { ...hostile, leftOutList: 'step 4, Pick <b>Status</b>: only one option\nstep 9, Wait' } });
    expect(shown).toContain(`<p style="color:#b00020"><b>${LEFT_OUT_HEADING}</b><br>step 4, Pick \u2039b\u203aStatus\u2039/b\u203a: only one option<br>step 9, Wait</p>`);
    expect(shown.indexOf('Safety flags')).toBeLessThan(shown.indexOf(LEFT_OUT_HEADING));
    expect(shown.indexOf(LEFT_OUT_HEADING)).toBeLessThan(shown.indexOf('Evidence'));
    expect(out).not.toContain('Left out');
  });

  it('says the evidence and the change list are as reported by the run (Sign Steps recomputes only the safety flags)', () => {
    expect(out).toContain('<b>Evidence (as reported by the run):</b> 7 rows');
    expect(out).toContain('<b>What changed (as reported by the run):</b><br>step 2 now clicks');
  });
});

describe('the approval-by-email workflow emails lead with what browser steps do (reviewSteps), as the review page does', () => {
  const t3 = load('approve-by-email.json');
  const html = String(byName(t3, 'Email repaired steps').parameters.html);
  const message = String(byName(t3, 'Ask for approval').parameters.message);
  const steps = [
    { intent: 'Type the first day of September 2026 into From', fill: { field: { label: 'From', exact: true }, value: '2026-09-01' } },
    { intent: 'Click Export <b>.', click: { role: 'button', name: 'Export <b>' } },
    { intent: 'Read every page', paginate: { next: { text: 'Next' }, until: 'absent', max: 3, each: [{ intent: 'Read the total', click: { role: 'button', name: 'Delete' } }] } },
  ];
  const reviewed = reviewSteps(steps, { desktop: false, shownUrl: (u: string) => u });
  const item = {
    name: 'line-items', version: 1, hash: 'h', digest: 'd', safetyLine: 'host: a.example', evidenceLine: 'Proven in a fresh browser: 8 rows',
    changeList: 'Added: Type the first day of September 2026 into From (fill label "From" exact with "2026-09-01")', steps: { startUrl: 'https://a.example/', steps }, reviewSteps: reviewed,
  };
  const ask = (json: object) => render(message, { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : json } }) });

  it('the review email: the sentences built from the steps, a description that names another action in red, a harmless one in grey, then the change list in the details', () => {
    const out = render(html, { $: NOT_RUN, $json: item });
    expect(out).toContain('<ol><li>Type into From: "2026-09-01" <i style="color:#7e8186">(the author calls it: Type the first day of September 2026 into From)</i></li>'
      + '<li>Click Export \u2039b\u203a</li>'
      + '<li>Page through with Next, at most 3 pages, 1 step on each <i style="color:#7e8186">(the author calls it: Read every page)</i>'
      + '<ul><li>On each page: Click Delete <b style="color:#b00020">(described differently as: Read the total)</b></li></ul></li></ol>');
    // What the steps do comes before the evidence and the change list, which stay as they are.
    expect(out.indexOf('<b>The steps</b>')).toBeLessThan(out.indexOf('Evidence'));
    expect(out.indexOf('<b>The steps</b>')).toBeLessThan(out.indexOf('What changed'));
    expect(out).toContain('<b>What changed (as reported by the run):</b><br>Added: Type the first day of September 2026 into From (fill label "From" exact with "2026-09-01")');
    expect(out).not.toMatch(/<b>Export|<b>feed/);
  });

  it('the approval email: the same sentences, ⚠ before a description that names another action or site', () => {
    const out = ask(item);
    expect(out).toContain('\nThe steps (what each one does, built from the step):\n'
      + '1. Type into From: "2026-09-01" (the author calls it: Type the first day of September 2026 into From)\n'
      + '2. Click Export \u2039b\u203a\n'
      + '3. Page through with Next, at most 3 pages, 1 step on each (the author calls it: Read every page)\n'
      + '   On each page: Click Delete ⚠ (described differently as: Read the total)\nEvidence');
    expect(out.indexOf('The steps')).toBeLessThan(out.indexOf('What changed'));
  });

  it('an item without reviewSteps (from Run Steps or older), or with a list that does not fit the steps, shows the change list alone, as before', () => {
    const { reviewSteps: _r, ...older } = item;
    for (const json of [older, { ...item, reviewSteps: reviewed.slice(1) }, { ...item, reviewSteps: [] }]) {
      expect(render(html, { $: NOT_RUN, $json: json })).not.toContain('The steps');
      expect(ask(json)).not.toContain('The steps');
      expect(ask(json)).toContain('What changed (as reported by the run):');
    }
  });

  it('the emails write the label themselves and show each field escaped: a marker, brackets or angle brackets inside a name, a value or a description change nothing', () => {
    const MARK = ' (described differently as: ';
    const odd = [
      { intent: `Open the list${MARK}Click Pay now) <b>`, fill: { field: { label: 'Amount' }, value: '1' } },
      { intent: 'Click it', click: { role: 'button', name: `Save${MARK}Delete all) <i>` } },
    ];
    const json = { ...item, steps: { startUrl: 'https://a.example/', steps: odd }, reviewSteps: reviewSteps(odd, { desktop: false, shownUrl: (u: string) => u }) };
    const page = render(html, { $: NOT_RUN, $json: json });
    expect(page).toContain('<li>Type into Amount: "1" <b style="color:#b00020">(described differently as: Open the list (described differently as: Click Pay now) \u2039b\u203a)</b></li>'
      + '<li>Click "Save (described differently as: Delete all) \u2039i\u203a" <i style="color:#7e8186">(the author calls it: Click it)</i></li>');
    expect(ask(json)).toContain('1. Type into Amount: "1" ⚠ (described differently as: Open the list (described differently as: Click Pay now) \u2039b\u203a)\n'
      + '2. Click "Save (described differently as: Delete all) \u2039i\u203a" (the author calls it: Click it)\n');
    // Desktop steps: the one approval email, the same way.
    const desktop = String(byName(t3, 'Ask for approval (desktop steps)').parameters.message);
    const dsteps = [{ intent: `Read it${MARK}x) <b>`, click: { uia: { path: [{ controlType: 'Button', name: `Post${MARK}y) <i>` }] } } }];
    const djson = { name: 'erp', version: 1, steps: { surface: 'desktop', app: { exe: 'App.exe' }, steps: dsteps }, reviewSteps: reviewSteps(dsteps, { desktop: true, rowWords: rowTargetWords }) };
    const dshown = render(desktop, { $: (name: string) => ({ item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : djson } }) });
    expect(dshown).toContain('\n1. Click "Post (described differently as: y) \u2039i\u203a" ⚠ (described differently as: Read it (described differently as: x) \u2039b\u203a)\n');
  });

  it('What changed: left out of both emails for an import (every entry Added, every step listed); for a repair, each entry from the step\'s sentence', () => {
    // An import: the change list is every step again, as Added, led by the author's description. Not shown.
    const imported = { ...item, changes: steps.map((s) => ({ was: null, now: String(s.intent) })) };
    expect(render(html, { $: NOT_RUN, $json: imported })).not.toContain('What changed');
    expect(ask(imported)).not.toContain('What changed');
    expect(ask(imported)).toContain(`\nSafety flags: host: ${unlinked('a.example')}\n\nClick Review and decide, `);
    // Without the step list (an item from Run Steps), or with one that does not fit, the change list stays as before.
    const { reviewSteps: _r, ...older } = imported;
    expect(render(html, { $: NOT_RUN, $json: older })).toContain('<b>What changed (as reported by the run):</b><br>Added: Type the first day');
    expect(ask(older)).toContain('\nWhat changed (as reported by the run):\nAdded: Type the first day');
    // A repair: each entry names its step by number, with the sentence built from the step and the description marked.
    const base = { startUrl: 'https://a.example/', steps: [steps[0], { intent: 'Click Export', click: { role: 'button', name: 'Export' } }] };
    const now = { startUrl: 'https://a.example/', steps: [steps[0], { intent: 'Read the total', click: { role: 'button', name: 'Delete' } }, { intent: 'Open the list', goto: 'https://a.example/list' }] };
    const changes = stepChanges(parseScript(base), parseScript(now));
    const repair = { ...item, baseVersion: 1, version: 2, steps: now, changes, changeList: changeList({ changes } as unknown as Proposal), reviewSteps: undefined,
      reviewChanges: reviewChanges({ describeStep }, now.steps, changes, { shownUrl: (u: string) => u, startUrl: now.startUrl }) };
    expect(repair.reviewChanges).toEqual([
      { change: 'Changed', step: 2, text: 'Click Delete', describedAs: 'Read the total', was: 'Click Export (click role "button" name "Export")' },
      { change: 'Added', step: 3, text: 'Open a.example/list', describedAs: 'Open the list', quiet: true },
    ]);
    // Without the version it repairs in playwright_steps (The approved version found no signed row), the run's change list.
    const noBase = { $json: repair, $: () => ({ isExecuted: true, all: () => [{ json: {} }] }) };
    expect(render(html, noBase)).toContain('<b>What changed (as reported by the run):</b><br>'
      + 'Changed: step 2, Click Delete <b style="color:#b00020">(described differently as: Read the total)</b> <i style="color:#7e8186">(was: Click Export (click role "button" name "Export"))</i><br>'
      + `Added: step 3, Open ${unlinked('a.example/list')} <i style="color:#7e8186">(the author calls it: Open the list)</i></p>`);
    expect(ask(repair)).toContain('\nWhat changed (as reported by the run):\n'
      + 'Changed: step 2, Click Delete ⚠ (described differently as: Read the total) (was: Click Export (click role "button" name "Export"))\n'
      + `Added: step 3, Open ${unlinked('a.example/list')} (the author calls it: Open the list)\n\nClick Review and decide, `);
    // A removed step keeps the run's words: there is no step to build a sentence from.
    const removed = stepChanges(parseScript(now), parseScript(base));
    const back = reviewChanges({ describeStep }, base.steps, removed, { shownUrl: (u: string) => u });
    expect(back.find((c) => c.change === 'Removed')).toEqual({ change: 'Removed', was: 'Open the list (go to "https://a.example/list")' });
    expect(ask({ ...repair, changes: removed, reviewChanges: back })).toContain(`Removed: Open the list (go to "${unlinked('https://a.example/list')}")`);
  });

  it('both approval emails show text from the steps through one function: look-alikes for <, > and &, and no address a mail program makes a link of', () => {
    const desktopMessage = String(byName(t3, 'Ask for approval (desktop steps)').parameters.message);
    const fns = (text: string) => [...text.matchAll(/\(\(s, lines\) => String\(s \?\? ''\)[\s\S]*?split\('\.'\)\.join\('\.\\u200b'\)\)\)/g)].map((m) => m[0]);
    const all = [...fns(html), ...fns(message), ...fns(desktopMessage)];
    expect(all.length).toBeGreaterThan(20);
    expect(new Set(all).size).toBe(1);
    // No other escaping is left in them: the review email showed &lt; where the approval email showed ‹.
    for (const text of [html, message, desktopMessage]) {
      expect(text).not.toContain("'&lt;'");
      expect(text).not.toMatch(/\.replace\(\/\[&<>/);
    }
    // A description that holds a link, and addresses in a value and a goto.
    const LINK = '<a href="http://evil.example/x">http://evil.example/x</a>';
    const linked = [
      { intent: LINK, click: { role: 'button', name: 'Pay' } },
      { intent: 'Type the address', fill: { field: { label: 'Site' }, value: 'see www.evil.example/pay' } },
      { intent: 'Open the shop', goto: 'https://shop.example/cart' },
    ];
    const json = { ...item, name: 'feed.example', steps: { startUrl: 'https://shop.example/', steps: linked }, reviewSteps: reviewSteps(linked, { desktop: false, shownUrl: (u: string) => u, startUrl: 'https://shop.example/' }),
      changeList: `Added: ${LINK}`, evidenceLine: 'Proven at https://shop.example/cart', leftOutList: 'step 2, go to http://evil.example/y' };
    const review = render(html, { $: NOT_RUN, $json: json });
    const approval = ask(json);
    // What a plain-text view of the HTML shows (tags removed): the same text.
    const plain = review.replace(/<[^>]*>/g, ' ');
    for (const [name, text] of [['review email', plain], ['approval email', approval]] as const) {
      expect(text, name).not.toMatch(/:\/\/|evil\.example|shop\.example|www\.evil/);
      expect(text, name).toContain(`\u2039a href="${unlinked('http://evil.example/x')}"\u203a${unlinked('http://evil.example/x')}\u2039/a\u203a`);
      expect(text, name).toContain(unlinked('www.evil.example/pay'));
      expect(text, name).toContain(`Open ${unlinked('shop.example/cart')}`);
    }
    expect(review).not.toMatch(/<a |href="http:\/\//);
    // A file name stays as it is.
    expect(ask({ ...item, evidenceLine: 'downloaded "report.csv" and ErpDemo.exe' })).toContain('downloaded "report.csv" and ErpDemo.exe');
    // Only the emails: the review page and what is signed keep the address as it is.
    expect(json.reviewSteps[2].text).toBe('Open shop.example/cart');
    expect(String(byName(load('import-and-approve-a-bot.json'), 'Review and approve').parameters.jsonOutput)).not.toContain('u200b');
  });

  it('Sign Steps checks the sentences the emails showed: the item goes to Sign steps whole, reviewSteps included', () => {
    expect(byName(t3, 'Repaired steps to sign').parameters.jsonOutput).toBe("={{ $('Repaired steps received').item.json }}");
  });
});

describe('the approval-by-email workflow emails of a repair: the whole repaired bot, and what changed from the approved version, only when its signature fits', () => {
  const t3 = load('approve-by-email.json');
  const html = String(byName(t3, 'Email repaired steps').parameters.html);
  const message = String(byName(t3, 'Ask for approval').parameters.message);
  const engine = fakeEngine(() => {
    throw new Error('no run');
  });
  const SITE = 'site-login-1';
  // Version 1 as approved, and the model's repair: a pop-up dismissed first, then the section under its new name.
  const base: Script = {
    name: 'notices', version: 1, startUrl: 'https://a.example/',
    steps: [
      { intent: 'Open the portal', goto: 'https://a.example/' },
      { intent: 'Open Service', click: { role: 'link', name: 'Service' } },
      { intent: 'Read the notices', extract: { scope: { css: 'main' }, idPattern: 'N26-\\d{4}' } },
    ],
  };
  const now: Script = {
    ...base, version: 2,
    steps: [base.steps[0], { intent: 'Dismiss Remind me later', click: { role: 'button', name: 'Remind me later' } }, { intent: 'Open Resources', click: { role: 'link', name: 'Resources' } }, base.steps[2]],
  };
  const proposal: Proposal = {
    name: 'notices', baseVersion: 1, version: 2, steps: now, hash: scriptHash(now), evidence: { count: 7, total: 7, diff: { missing: [], extra: [] } },
    changes: stepChanges(parseScript(base), parseScript(now)), safetyFlags: [], screenshots: {},
  };
  const item = repairedStepsJson(engine, proposal, 'before,after', { byModel: true });
  const credentials = { playwrightScriptSigningApi: STEP_SIGNING_DATA, playwrightSiteLoginApi: { loginUrl: 'https://a.example/login', username: 'u-1', password: 'p-1' } };
  /** Version 1 signed by Sign steps (approved, with this Site Login), as Save signed steps writes it to playwright_steps. */
  const approvedRow = async (): Promise<IDataObject> => {
    const first = { ...proposal, baseVersion: null, version: 1, steps: base, hash: scriptHash(base), changes: stepChanges(undefined, parseScript(base)) };
    const out = await executeSignSteps(harness({
      params: { operation: 'signSteps', approved: true, approverId: APPROVER, approverAllowlist: APPROVER }, items: [{ json: repairedStepsJson(engine, first) }],
      credentials, credentialIds: { playwrightSiteLoginApi: SITE }, continueOnFail: true,
    }), engine);
    expect(out[0][0].json.status, String(out[0][0].json.message)).toBe('active');
    return { id: 3, ...out[0][0].json };
  };
  /** What Check the approved version (Sign Steps, Check Only, the node's own parameters) gives for the rows found. */
  const checked = async (rows: IDataObject[]): Promise<IDataObject[]> => {
    const out = await executeSignSteps(harness({
      params: byName(t3, 'Check the approved version').parameters, items: rows.map((json) => ({ json })), credentials,
      credentialIds: { playwrightSiteLoginApi: SITE }, continueOnFail: true,
    }), engine);
    return out[0].map((o) => o.json);
  };
  /** The scope both emails get: the item, the rows The approved version found and what Check the approved version said. */
  const scope = async (json: IDataObject, rows: IDataObject[]) => {
    const checks = await checked(rows);
    return {
      $json: json,
      $: (name: string) => (name === 'The approved version'
        ? { isExecuted: true, all: () => rows.map((r) => ({ json: r })) }
        : name === 'Check the approved version'
        ? { isExecuted: true, all: () => checks.map((r) => ({ json: r })) }
        : { item: { json: name === 'Settings' ? { approvalTimeoutHours: 72 } : json } }),
    };
  };
  const COMPARED = 'notices: changed from the approved version 1: added: step 2; step 2 (now step 3): description "Open Service" → "Open Resources", control name "Service" → "Resources". 4 steps now, 3 in the approved version.';
  /**
   * Each step the comparison names, as it was in version 1 (the words Check the approved version built from the stored
   * row) and as it is now (the item's step list): the added step 2, and step 2 that is now step 3.
   */
  const BEFORE_AND_NOW = ['Step 2 (added) is now: Click Remind me later', 'Step 2 was: Click Service', 'Step 2 is now step 3: Click Resources'];
  const NOT_COMPARED = 'Not compared: no approved version 1 of notices was found whose signature fits, so these steps could not be compared with an approved version. Read every step.';

  it('The approved version reads only an approved, signed row of the version the repair started from; Check the approved version checks its signature and signs nothing', () => {
    const n = byName(t3, 'The approved version');
    expect(n).toMatchObject({ type: 'n8n-nodes-base.dataTable', alwaysOutputData: true });
    expect(table(n)).toMatchObject({ resource: 'row', operation: 'get', dataTableId: { value: STEPS_TABLE }, matchType: 'allConditions', returnAll: true });
    expect(table(n).filters?.conditions).toEqual([
      { keyName: 'name', condition: 'eq', keyValue: `={{ ${SETTINGS_NAME} }}` },
      { keyName: 'version', condition: 'eq', keyValue: "={{ $('Repaired steps received').item.json.baseVersion ?? 0 }}" },
      { keyName: 'status', condition: 'neq', keyValue: 'pending' },
      { keyName: 'status', condition: 'neq', keyValue: 'rejected' },
      { keyName: 'status', condition: 'neq', keyValue: 'expired' },
      { keyName: 'signature', condition: 'neq', keyValue: '' },
      { keyName: 'approvedBy', condition: 'neq', keyValue: '' },
    ]);
    expect(targets(t3, 'The approved version')).toEqual([['Check the approved version']]);
    expect(targets(t3, 'Check the approved version')).toEqual([['The active version']]);
    expect(byName(t3, 'Check the approved version')).toMatchObject({
      type: NODE_TYPE, onError: 'continueRegularOutput', parameters: { operation: 'signSteps', checkOnly: true },
    });
    expect(sticky(t3, 'Set once').content).toContain('Pick **RPA Step Signing** and **RPA Site Login** on **Sign steps** and **Check the approved version** (the Site Login Run steps uses). Only this workflow holds RPA Step Signing: Run steps holds **RPA Step Verification**.');
  });

  it('a verified row: the review email lists every step, labels the model\'s descriptions as the AI\'s and a kept one as the approved version\'s, and says what changed as the review page does', async () => {
    const out = render(html, await scope(item, [await approvedRow()]));
    // Step 1 was kept from version 1, whose author no record names: never "the author", who may have been the AI.
    expect(out).toContain('<ol><li>Open a.​example <i style="color:#7e8186">(as approved in version 1: Open the portal)</i></li>'
      + '<li>Click Remind me later <i style="color:#7e8186">(the AI describes it as: Dismiss Remind me later)</i></li>'
      + '<li>Click Resources <i style="color:#7e8186">(the AI describes it as: Open Resources)</i></li>'
      + '<li>Read the notices</li></ol>');
    expect(out).toContain(`<p><b>What changed:</b> ${[COMPARED, ...BEFORE_AND_NOW].join('<br>')}</p>`);
    expect(out).not.toContain('Not compared');
    expect(out).not.toContain('reports it changed');
  });

  it('a verified row: the approval email, the same list and the same words', async () => {
    const out = render(message, await scope(item, [await approvedRow()]));
    expect(out).toContain('\nThe steps (what each one does, built from the step):\n'
      + '1. Open a.​example (as approved in version 1: Open the portal)\n'
      + '2. Click Remind me later (the AI describes it as: Dismiss Remind me later)\n'
      + '3. Click Resources (the AI describes it as: Open Resources)\n'
      + '4. Read the notices\nEvidence (as reported by the run): Proven in a fresh browser: 7 of 7 rows\n');
    expect(out).toContain(`\nWhat changed: ${[COMPARED, ...BEFORE_AND_NOW].join('\n')}\n\nClick Review and decide, `);
  });

  it('a verified row: the review page says what changed, with each step as it was and as it is now, escaped as HTML', async () => {
    const description = String((byName(t3, 'Ask for approval').parameters.options as IDataObject).responseFormDescription);
    const page = render(description, await scope(item, [await approvedRow()]));
    const html = (x: string) => x.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
    expect(page).toBe(`Steps version 2 for notices, as listed in the email.\nWhat changed: ${[COMPARED, ...BEFORE_AND_NOW].map(html).join('\n')}\n`
      + ' Approve and sign: these exact steps are signed with the AI choices below. Reject: nothing is signed.');
    // Without a verified row: as before, nothing about what changed.
    expect(render(description, await scope(item, []))).toBe('Steps version 2 for notices, as listed in the email. Approve and sign: these exact steps are signed with the AI choices below. Reject: nothing is signed.');
  });

  it('what a step was comes from the stored row whose signature fits, in the words Check the approved version built from it, never from the item', async () => {
    const row = await approvedRow();
    // The item says the old step 2 was something harmless, in every field it has: the emails and the page do not use any.
    const lying = {
      ...item,
      changes: (item.changes as IDataObject[]).map((c) => ({ ...c, was: c.was === null ? null : 'Click Close (click role "button" name "Close")' })),
      reviewChanges: (item.reviewChanges as IDataObject[]).map((c) => ({ ...c, was: 'Click Close' })),
      stepTexts: ['Click Close'], approvedVersion: { stepTexts: ['Click Close'] },
    };
    const s = await scope(lying, [row]);
    const description = String((byName(t3, 'Ask for approval').parameters.options as IDataObject).responseFormDescription);
    for (const out of [render(html, s), render(message, s), render(description, s)]) {
      expect(out).toContain('Step 2 was: Click Service');
      expect(out).not.toContain('Click Close');
    }
    // A check that gives no words for the row (a node from before they existed): no "was", and the email says so.
    const words = await scope(item, [row]);
    const without = {
      ...words,
      $: (name: string) => (name === 'Check the approved version'
        ? { isExecuted: true, all: () => (words.$(name) as { all: () => { json: IDataObject }[] }).all().map((c) => ({ json: { ...c.json, approvedVersion: { ...(c.json.approvedVersion as IDataObject), stepTexts: undefined } } })) }
        : words.$(name)),
    };
    const out = render(message, without);
    expect(out).toContain(`\nWhat changed: ${COMPARED}\nThe approved version's words for these steps cannot be shown here: read every step.\n`);
    expect(out).not.toMatch(/Step \d+ (?:\(\w+\) )?was: /);
  });

  it('before and after are bounded: at most 10 steps, each text one line of at most 400 characters, and a line says how many more', () => {
    const piece = readSnippets().get('STEPS_BEFORE_AND_NOW');
    if (!piece) throw new Error('no STEPS_BEFORE_AND_NOW in snippets.js');
    const lines = evaluate(`={{ ${piece} }}`, {}) as (pairs: unknown, was: unknown, now: unknown) => string[];
    const was = Array.from({ length: 30 }, (_, k) => `old ${k + 1}`);
    const now = Array.from({ length: 30 }, (_, k) => `new ${k + 1}`);
    const pairs = Array.from({ length: 12 }, (_, k) => [k, k]);
    const out = lines(pairs, was, now);
    expect(out).toHaveLength(21);
    expect(out.slice(0, 2)).toEqual(['Step 1 was: old 1', 'Step 1 is now: new 1']);
    expect(out[20]).toBe('Before and after are shown for the first 10 of these 12 steps; the other 2 are not shown here: read every step.');
    // Removed (numbered as in the approved version), added (as now), moved and changed: in the order of the steps now,
    // a removed step at the place it had, before a step now at that place.
    expect(lines([[4, null], [null, 6], [2, 3]], was, now)).toEqual(['Step 3 was: old 3', 'Step 3 is now step 4: new 4', 'Step 5 (removed) was: old 5', 'Step 7 (added) is now: new 7']);
    expect(lines([[null, 10], [7, 7], [6, 6]], was, now)).toEqual(['Step 7 was: old 7', 'Step 7 is now: new 7', 'Step 8 was: old 8', 'Step 8 is now: new 8', 'Step 11 (added) is now: new 11']);
    expect(lines([[null, 2], [2, null]], was, now)).toEqual(['Step 3 (removed) was: old 3', 'Step 3 (added) is now: new 3']);
    // The first 10 in that order.
    expect(lines([[null, 20], ...Array.from({ length: 11 }, (_, k) => [k, k])], was, now)[19]).toBe('Step 10 is now: new 10');
    // One line each, cut at 400 characters.
    const long = ['a\nb\u2028c  d', 'x'.repeat(1000)];
    expect(lines([[0, 1]], long, long)).toEqual(['Step 1 was: a b c d', `Step 1 is now step 2: ${'x'.repeat(400)}…`]);
    // A text that is missing, or not text: one line, and no "was" at all.
    for (const [w, n] of [[undefined, now], [was, null], [[], now], [[42], now]]) expect(lines([[0, 0]], w, n)).toEqual(["The approved version's words for these steps cannot be shown here: read every step."]);
    expect(lines([], was, now)).toEqual([]);
    expect(lines(undefined, was, now)).toEqual([]);
  });

  it('no comparison from a row nothing verified: an edited row, a rejected or pending row, a row with no signature, no row, no check', async () => {
    const row = await approvedRow();
    // An edit that makes the repair look small: the stored version 1 already "has" the new steps.
    const edited = { ...row, steps: JSON.stringify({ ...base, steps: now.steps }) };
    const cases: [string, IDataObject[]][] = [
      ['edited steps', [edited]],
      ['rejected', [{ ...row, status: 'rejected' }]], ['pending', [{ ...row, status: 'pending' }]], ['expired', [{ ...row, status: 'expired' }]],
      ['no signature', [{ ...row, signature: '' }]], ['another version', [{ ...row, version: 3 }]], ['another name', [{ ...row, name: 'other' }]],
      ['no row', [{}]], ['nothing', []],
    ];
    for (const [what, rows] of cases) {
      const s = await scope(item, rows);
      const page = render(html, s);
      const text = render(message, s);
      expect(page, what).toContain(`<p><b>${NOT_COMPARED.replace('Not compared:', 'Not compared:</b>')}</p><p><b>What the repair reports it changed:</b><br>`);
      expect(text, what).toContain(`\n${NOT_COMPARED}\nWhat the repair reports it changed:\nChanged: step 2, Click Remind me later (the AI describes it as: Dismiss Remind me later)`);
      // The whole bot is still listed, and nothing says "changed from" or "unchanged from" an approved version.
      for (const out of [page, text]) {
        expect(out, what).toContain('Click Resources');
        expect(out, what).not.toMatch(/(?:changed|unchanged) from the approved version/);
        // Nor a step as it "was": there is no verified version to take it from.
        expect(out, what).not.toMatch(/Step \d+ (?:\(\w+\) )?was: /);
      }
    }
    // A check that did not run (the node errored and gave nothing), or a check of other rows: no comparison either.
    const unchecked = { $json: item, $: (name: string) => (name === 'The approved version' ? { isExecuted: true, all: () => [{ json: row }] } : name === 'Check the approved version' ? { isExecuted: false, all: () => [] } : { item: { json: item } }) };
    expect(render(html, unchecked)).toContain('Not compared:');
    // A verified row next to an edited one: the verified one is compared with.
    expect(render(message, await scope(item, [edited, row]))).toContain(`\nWhat changed: ${COMPARED}`);
    // The superseded row of that version counts when its signature fits.
    expect(render(message, await scope(item, [{ ...row, status: 'superseded' }]))).toContain(`\nWhat changed: ${COMPARED}`);
  });

  it('a step that moved and changed is named with both numbers', async () => {
    const moved: Script = { ...base, version: 2, steps: [base.steps[0], base.steps[2], { ...base.steps[1], click: { role: 'link', name: 'Services' } }] };
    const json = repairedStepsJson(engine, { ...proposal, steps: moved, hash: scriptHash(moved), changes: stepChanges(parseScript(base), parseScript(moved)) }, '', { byModel: true });
    const out = render(message, await scope(json, [await approvedRow()]));
    expect(out).toMatch(/\nWhat changed: notices: changed from the approved version 1: .*step 2 \(now step 3\): control name "Service" → "Services"/);
  });

  it('text from the steps and the stored row goes through the email\'s one function: look-alikes, no links', async () => {
    const odd: Script = { ...now, steps: [now.steps[0], { intent: 'Open <b>x</b> & http://evil.example/', click: { role: 'button', name: 'Go <i>' } }, now.steps[3]] };
    const json = repairedStepsJson(engine, { ...proposal, steps: odd, hash: scriptHash(odd), changes: stepChanges(parseScript(base), parseScript(odd)) }, '', { byModel: true });
    const s = await scope(json, [await approvedRow()]);
    for (const out of [render(html, s), render(message, s)]) {
      const compared = out.split('What changed:')[1] ?? '';
      expect(compared).toContain('‹i›');
      expect(compared).not.toMatch(/<i>|<b>x|evil\.example|:\/\//);
    }
  });

  it('an item made before reviewSteps shows the run\'s change list as before; Sign steps never reads the stored row', async () => {
    const { reviewSteps: _r, ...older } = item;
    const s = await scope(older, [await approvedRow()]);
    expect(render(html, s)).toContain('<b>What changed (as reported by the run):</b><br>');
    expect(render(html, s)).not.toContain('The steps');
    // Sign steps signs the item as it arrived; nothing it reads comes from The approved version or its check.
    expect(byName(t3, 'Repaired steps to sign').parameters.jsonOutput).toBe("={{ $('Repaired steps received').item.json }}");
    expect(JSON.stringify(byName(t3, 'Sign steps').parameters)).not.toMatch(/approved version/i);
  });
});

describe('the comparison runs in n8n as it runs here', () => {
  it('no expression that holds COMPARE_STEPS uses optional chaining on an indexed value (n8n 2.45 gave undefined there, live)', () => {
    let blocks = 0;
    for (const file of ['approve-by-email.json', 'import-and-approve-a-bot.json']) {
      const text = JSON.stringify(load(file).nodes.map((n) => n.parameters));
      for (const m of JSON.parse(`[${JSON.stringify(text)}]`)[0].matchAll(/\{\{([\s\S]*?)\}\}/g)) {
        if (!m[1].includes('const canon')) continue;
        blocks += 1;
        expect(m[1], file).not.toMatch(/\]\?\./);
      }
    }
    expect(blocks).toBeGreaterThanOrEqual(4);
  });
});

describe('approve-by-email.json refuses a version another row of the name already holds', () => {
  const t3 = load('approve-by-email.json');
  const NOW = Date.parse('2026-11-30T12:00:00.000Z');
  const taken = (item: { hash: string; version: number }, rows: { hash: string; status: string; expiresAt?: string }[]) => evaluate(
    String((byName(t3, 'Version taken?').parameters.conditions as { conditions: { leftValue: string }[] }).conditions[0].leftValue),
    {
      $: (name: string) => (name === 'Rows of this version' ? { all: () => rows.map((json) => ({ json })) } : { item: { json: item } }),
      $now: { toMillis: () => NOW },
    },
  );
  it('other steps active, superseded or waiting at this version: refused with a stop, before Mark pending', () => {
    for (const status of ['active', 'superseded', 'pending']) expect(taken({ hash: 'b', version: 3 }, [{ hash: 'a', status }]), status).toBe(true);
    expect(taken({ hash: 'b', version: 3 }, [{ hash: 'a', status: 'pending', expiresAt: '2026-12-02T00:00:00.000Z' }])).toBe(true);
    expect(byName(t3, 'Version taken').type).toBe('n8n-nodes-base.stopAndError');
    expect(String(byName(t3, 'Version taken').parameters.errorMessage)).toContain('already has other steps in playwright_steps');
    expect(byName(t3, 'Version taken?').executeOnce).toBe(true);
    const rows = table(byName(t3, 'Rows of this version'));
    expect(rows.filters?.conditions.map((c) => c.keyName)).toEqual(['name', 'version']);
    expect(rows.filters?.conditions[0].keyValue).toBe("={{ $('Settings').item.json.name }}");
  });
  it('the same steps while their own row still waits for the approver: refused, so a second approval cannot settle the first', () => {
    expect(taken({ hash: 'a', version: 3 }, [{ hash: 'a', status: 'pending' }])).toBe(true);
    expect(taken({ hash: 'a', version: 3 }, [{ hash: 'a', status: 'pending', expiresAt: '2026-12-02T00:00:00.000Z' }])).toBe(true);
  });
  it('the same steps sent again after their own row stopped waiting, a rejected or expired version, or no row: sent as before', () => {
    expect(taken({ hash: 'a', version: 3 }, [{ hash: 'a', status: 'pending', expiresAt: '2026-11-29T00:00:00.000Z' }])).toBe(false);
    expect(taken({ hash: 'a', version: 3 }, [{ hash: 'a', status: 'expired' }, { hash: 'a', status: 'rejected' }, { hash: 'a', status: 'failed' }])).toBe(false);
    expect(taken({ hash: 'b', version: 3 }, [{ hash: 'a', status: 'rejected' }, { hash: 'c', status: 'expired' }])).toBe(false);
    expect(taken({ hash: 'b', version: 3 }, [{} as { hash: string; status: string }])).toBe(false);
    // A pending row past its expiresAt no longer waits (as Approval facts and the data feed read it): not taken.
    expect(taken({ hash: 'b', version: 3 }, [{ hash: 'a', status: 'pending', expiresAt: '2026-11-29T00:00:00.000Z' }])).toBe(false);
  });
});

describe('approve-by-email.json: what cannot be approved by email, a signature Sign steps refuses, and a late approval', () => {
  const t3 = load('approve-by-email.json');
  const NOW = Date.parse('2026-11-30T12:00:00.000Z');
  const cond = (name: string) => String((byName(t3, name).parameters.conditions as { conditions: { leftValue: string }[] }).conditions[0].leftValue);
  const item = (over: IDataObject = {}): IDataObject => ({ name: 'orders', version: 4, baseVersion: 3, hash: 'h4', steps: { steps: [] }, evidence: { count: 1, total: 1, diff: { missing: [], extra: [] } }, ...over });
  /** n8n's $() for these expressions: the trigger's item, Settings, Timed out?'s answer, rows of the table and Sign steps' outputs. */
  const scope = (j: IDataObject, o: { rows?: IDataObject[]; active?: IDataObject[]; approved?: boolean; refused?: string } = {}) => ({
    $: (name: string) => ({
      isExecuted: name !== 'Sign steps' || o.refused !== undefined,
      item: { json: name === 'Settings' ? { name: j.name, approver: APPROVER } : name === 'Timed out?' ? { data: { approved: o.approved ?? true } } : j },
      all: (branch?: number) => (
        name === 'Rows of this version' ? o.rows ?? []
          : name === 'Versions in use now' ? o.active ?? [{}]
          : name === 'Sign steps' && branch === 1 && o.refused !== undefined ? [{ error: o.refused, message: o.refused }]
          : []
      ).map((json) => ({ json })),
    }),
    $now: { toMillis: () => NOW, toISO: () => new Date(NOW).toISOString() },
  });

  it('browser steps whose test run blocked a request they send are refused as partly replayed ones are, with the reason, and the approver is told', () => {
    const blocked = item({ baseVersion: null, version: 1, evidence: { count: 1, total: 1, diff: { missing: [], extra: [] }, blocked: [{ step: 3, method: 'POST', host: 'portal.example.com', path: '/keepalive' }] } });
    expect(evaluate(cond('Partly replayed?'), scope(blocked))).toBe(true);
    expect(evaluate(cond('Partly replayed?'), scope(item({ evidence: { stoppedAt: 2, blocked: [{ step: 2 }] } })))).toBe(true);
    expect(evaluate(cond('Partly replayed?'), scope(item()))).toBe(false);
    expect(evaluate(cond('Partly replayed?'), scope(item({ evidence: { count: 1, total: 1, diff: { missing: [], extra: [] }, blocked: [] } })))).toBe(false);
    const said = render(String(byName(t3, 'Not a higher version').parameters.errorMessage), scope(blocked));
    expect(said).toBe("Not sent for approval: the import's test run of steps version 1 for orders blocked a request they send, and approval by email cannot allow one: approved by email, the steps would stop at it on every run. Approve it on the import form, where the requests it needs can be ticked. Nothing was signed.");
    // Record refusal → Email refusal (to the approver, the same sentence; a mail that fails does not hide the stop) → Not a higher version.
    expect(targets(t3, 'Record refusal')).toEqual([['Email refusal']]);
    expect(targets(t3, 'Email refusal')).toEqual([['Not a higher version']]);
    const mail = byName(t3, 'Email refusal');
    expect(mail).toMatchObject({ type: 'n8n-nodes-base.emailSend', onError: 'continueRegularOutput', parameters: { toEmail: SETTINGS_APPROVER, emailFormat: 'text' } });
    expect(render(String(mail.parameters.text), scope(blocked))).toBe(said);
    expect(render(String(mail.parameters.subject), scope(blocked))).toBe('Not sent for approval: steps version 1 for orders');
  });

  it('a signature Sign steps refuses after Approve is not a rejection: the row is failed and the approver gets why, with the list to fix', () => {
    expect(targets(t3, 'Sign steps')).toEqual([['Signed?'], ['Approved, not signed?']]);
    expect(targets(t3, 'Approved, not signed?')).toEqual([['Record failure'], ['Record rejection']]);
    expect(evaluate(cond('Approved, not signed?'), scope(item(), { approved: true }))).toBe(true);
    expect(evaluate(cond('Approved, not signed?'), scope(item(), { approved: false }))).toBe(false);
    expect(targets(t3, 'Record failure')).toEqual([['Email not signed']]);
    const record = table(byName(t3, 'Record failure'));
    expect(record).toMatchObject({ resource: 'row', operation: 'update', dataTableId: { value: STEPS_TABLE }, matchType: 'allConditions' });
    expect(record.filters?.conditions.map((c) => [c.keyName, c.condition, c.keyValue])).toEqual([
      ['hash', 'eq', "={{ $('Repaired steps received').item.json.hash }}"], ['name', 'eq', `={{ ${SETTINGS_NAME} }}`],
      ['version', 'eq', "={{ $('Repaired steps received').item.json.version }}"], ['status', 'eq', 'pending'],
    ]);
    expect(record.columns?.value).toEqual({ status: 'failed', approvedBy: SETTINGS_APPROVER, approvedAt: '={{ $now.toISO() }}' });
    expect(byName(t3, 'Record failure').alwaysOutputData).toBe(true);
    const mail = byName(t3, 'Email not signed');
    expect(mail).toMatchObject({ type: 'n8n-nodes-base.emailSend', executeOnce: true, parameters: { toEmail: SETTINGS_APPROVER, emailFormat: 'text' } });
    const notOnList = scope(item(), { refused: 'Sign Steps refused: Approved By is not on the Approver Allowlist' });
    expect(render(String(mail.parameters.subject), notOnList)).toBe('Not signed: steps version 4 for orders');
    // With a hash as the steps have it, the subject names it as the request's subject did.
    expect(render(String(mail.parameters.subject), scope(item({ hash: 'ee5a6ee4c0ffee00ee5a6ee4c0ffee00' }), { refused: 'x' }))).toBe('Not signed: steps version 4 (ee5a6ee4) for orders');
    const text = render(String(mail.parameters.text), notOnList);
    // Text from the refusal and the approver's address as plain text: a zero-width space after each "." and ":".
    const plain = (x: string) => x.replace(/[.:]/g, (ch) => `${ch}\u200b`);
    expect(text).toBe(`Steps version 4 for orders were approved by email but could not be signed: ${plain('Sign Steps refused: Approved By is not on the Approver Allowlist')}. In RPA: Approve by email, Settings → approver is ${APPROVER.split('.').join('.​')}: type that same address in Sign steps → Approver Allowlist, and publish the workflow.\n`
      + 'Nothing was signed, and the version in use keeps running. The row of version 4 in playwright_steps is now failed: while it is newer than the version in use, RPA example: Scheduled bot with self-repair does not repair orders again. When the cause is fixed, delete that row, or send the steps again.');
    const other = render(String(mail.parameters.text), scope(item(), { refused: 'Sign Steps refused: the steps changed after review' }));
    expect(other.split('\n')[0]).toBe(`Steps version 4 for orders were approved by email but could not be signed: ${plain('Sign Steps refused: the steps changed after review')}.`);
  });

  it('an approval that comes after a higher version was approved meanwhile is not signed: the row is failed and the approver is told why', () => {
    expect(targets(t3, 'Timed out?')).toEqual([['Record expiry'], ['Versions in use now']]);
    expect(targets(t3, 'Versions in use now')).toEqual([['Still higher than the version in use?']]);
    expect(targets(t3, 'Still higher than the version in use?')).toEqual([['Repaired steps to sign'], ['Record failure']]);
    const now = table(byName(t3, 'Versions in use now'));
    expect(byName(t3, 'Versions in use now').alwaysOutputData).toBe(true);
    expect(now).toMatchObject({ resource: 'row', operation: 'get', dataTableId: { value: STEPS_TABLE }, returnAll: true });
    expect(now.filters?.conditions).toEqual([{ keyName: 'name', condition: 'eq', keyValue: `={{ ${SETTINGS_NAME} }}` }, { keyName: 'status', condition: 'eq', keyValue: 'active' }]);
    expect(byName(t3, 'Still higher than the version in use?').executeOnce).toBe(true);
    const higher = (j: IDataObject, active: IDataObject[], approved = true) => evaluate(cond('Still higher than the version in use?'), scope(j, { active, approved }));
    expect(higher(item(), [{ version: 3 }])).toBe(true);
    expect(higher(item(), [{}])).toBe(true);
    expect(higher(item(), [{ version: 5 }])).toBe(false);
    expect(higher(item(), [{ version: 3 }, { version: 4 }])).toBe(false);
    expect(higher(item({ evidence: { proof: {} } }), [{ version: 6 }])).toBe(false);
    // A rejection still goes to Sign steps (it records it), and an import (no base version) replaces what runs, as before.
    expect(higher(item(), [{ version: 5 }], false)).toBe(true);
    expect(higher(item({ baseVersion: null }), [{ version: 5 }])).toBe(true);
    const text = render(String(byName(t3, 'Email not signed').parameters.text), scope(item(), { active: [{ version: 5 }, { version: 2 }] }));
    expect(text.split('\n')[0]).toBe('Steps version 4 for orders were approved by email but could not be signed: version 5 of orders was approved meanwhile and is the one in use, so version 4 would never run.');
  });

  it('the same steps already active at this version are not sent again: the answer says so, and nothing changes', () => {
    const taken = (rows: IDataObject[]) => evaluate(cond('Version taken?'), scope(item(), { rows }));
    expect(taken([{ hash: 'h4', status: 'active' }])).toBe(true);
    expect(taken([{ hash: 'h4', status: 'pending' }])).toBe(true);
    expect(taken([{ hash: 'h4', status: 'rejected' }, { hash: 'h4', status: 'failed' }])).toBe(false);
    const stop = String(byName(t3, 'Version taken').parameters.errorMessage);
    expect(render(stop, scope(item(), { rows: [{ hash: 'h4', status: 'active', version: 4 }] }))).toBe('Not sent for approval: these steps of orders are already approved as version 4, and they are the ones in use. Nothing changed.');
    expect(render(stop, scope(item(), { rows: [{ hash: 'h9', status: 'active', version: 4 }] }))).toBe('Not sent for approval: version 4 of orders already has other steps in playwright_steps. Send the steps as the next version (one more than the highest version of the name). Nothing was signed.');
    expect(render(stop, scope(item(), { rows: [{ hash: 'h4', status: 'pending', version: 4 }] }))).toBe('Not sent for approval: these steps of orders already wait for the approver as version 4. Wait for that answer. Nothing was signed.');
  });

  it('two approvals of the same steps: the second is refused, and the active row the first made survives a later timeout', () => {
    /** playwright_steps as n8n's Data Table filters it (All Conditions); each node's update writes its status. */
    const rows: IDataObject[] = [];
    const j = item();
    const at = (name: string): IDataObject[] => {
      const s = scope(j, { rows: rows.filter((r) => r.name === 'orders' && r.version === 4) });
      const want = (v: unknown) => (typeof v === 'string' && v.startsWith('=') ? evaluate(v, { ...s, $now: { ...s.$now, plus: () => ({ toISO: () => '2026-12-03T12:00:00.000Z' }) } }) : v);
      return rows.filter((r) => (table(byName(t3, name)).filters?.conditions ?? []).every((c) => {
        const v = want(c.keyValue);
        const same = typeof r[c.keyName] === 'number' ? r[c.keyName] === Number(v) : r[c.keyName] === v;
        return c.condition === 'eq' ? same : c.condition === 'neq' ? !same : false;
      }));
    };
    const settle = (name: string) => { for (const r of at(name)) r.status = (table(byName(t3, name)).columns?.value as IDataObject).status; };
    const markPending = () => {
      const hit = at('Mark pending');
      if (hit.length) for (const r of hit) Object.assign(r, { status: 'pending' });
      else rows.push({ id: rows.length + 1, name: 'orders', version: 4, hash: 'h4', status: 'pending' });
    };
    const taken = () => evaluate(cond('Version taken?'), scope(j, { rows: rows.filter((r) => r.version === 4) }));
    // The first approval is sent: its row waits.
    expect(taken()).toBe(false);
    markPending();
    // A second approval of the same steps is refused while it waits.
    expect(taken()).toBe(true);
    // Two that overlapped (both read the table before either wrote): both wait on the one row.
    markPending();
    expect(rows).toHaveLength(1);
    // The first is approved: the row is active.
    settle('Save signed steps');
    expect(rows[0].status).toBe('active');
    // The other times out, is rejected, refused or fails later: the active row stays as it is.
    for (const name of ['Record expiry', 'Record rejection', 'Record refusal', 'Record failure', 'Save signed steps']) {
      settle(name);
      expect(rows[0].status, name).toBe('active');
    }
    // And once active, the same steps are not sent again.
    expect(taken()).toBe(true);
  });
});

describe('approve-by-email.json: Re-sign approvals', () => {
  const t = load('approve-by-email.json');
  const engine = fakeEngine(() => {
    throw new Error('Sign Steps never opens a browser');
  });
  const NOW = new Date('2026-12-03T09:00:00.000Z');
  // Made here, PEM text at run time: no file holds a key block (the secret scan reads every literal).
  const pair = generateKeyPairSync('ed25519');
  const PRIVATE = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
  const PUBLIC = pair.publicKey.export({ format: 'pem', type: 'spki' }) as string;
  const KEY_ID = 'approvals-2026-12-03';
  /** Another key pair, which this workflow's RPA Step Verification does not hold. */
  const OTHER_PRIVATE = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
  const BEFORE_THE_PAGE = "<p>Only approvals made with the key pair of this workflow's RPA Step Signing are re-signed. An approval of another key pair, or one not signed with a key pair, is approved again on the import form instead.</p>";
  const CREDENTIALS = {
    playwrightScriptSigningApi: { keyId: KEY_ID, privateKey: PRIVATE },
    rpaStepVerifyApi: { keys: { values: [{ keyId: KEY_ID, publicKey: PUBLIC, use: 'instance' }] } },
    playwrightSiteLoginApi: { loginUrl: 'https://erp.example.com/login', username: 'u', password: 'p' },
  };
  const IDS = { playwrightSiteLoginApi: 'site-a', rpaStepVerifyApi: 'verify-1', playwrightScriptSigningApi: 'signing-1' };
  const doc = (name: string, version: number): Script => ({
    name, version, startUrl: 'https://erp.example.com/list', steps: [{ intent: 'Open the list', goto: 'https://erp.example.com/list' }],
  });
  /**
   * An active row as the steps table holds it: the steps as text (indented, as some rows are), with a key-pair approval
   * made on the n8n `instance` (n8n-old: brought over with a restore) for the Site Login `siteLoginId`, with `privateKey`.
   */
  const pairRow = (id: number, name: string, version: number, o: { instance?: string; siteLoginId?: string; privateKey?: string } = {}): IDataObject => {
    const steps = doc(name, version);
    const signer = { kid: KEY_ID, key: parseStepPrivateKey(o.privateKey ?? PRIVATE, 'Private Key'), instance: o.instance ?? 'n8n-old', days: 30, ai: { repair: true, pictures: false } };
    const { hash, signature } = signApproval(steps, signer, { approvedBy: APPROVER, siteLoginId: o.siteLoginId ?? 'site-a', at: new Date('2026-12-01T08:00:00.000Z') });
    return { id, name, version, steps: JSON.stringify(steps, null, 2), hash, signature, approvedBy: APPROVER, approvedAt: '2026-12-01T08:00:00.000Z', status: 'active' };
  };
  /** A row as release 0.2 wrote it: a shared-key signature of 64 hex characters, which no run accepts. */
  const sharedKeyRow = (id: number, name: string, version: number): IDataObject => ({ ...pairRow(id, name, version), signature: 'ab'.repeat(32) });
  const ROWS: IDataObject[] = [
    pairRow(1, 'orders', 3),
    pairRow(2, 'stock', 1, { privateKey: OTHER_PRIVATE }),
    pairRow(3, 'prices', 2, { instance: 'instance-1', siteLoginId: 'site-b' }),
    { ...pairRow(4, 'invoices', 5), steps: JSON.stringify(doc('invoices', 6)) },
    sharedKeyRow(5, 'parcels', 1),
  ];
  const params = (name: string, $: unknown) => Object.fromEntries(Object.entries(byName(t, name).parameters).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('=') ? evaluate(v, { $ }) : v]));
  const run = async (name: string, items: IDataObject[], $: (n: string) => unknown, instanceId?: string) => (await executeSignSteps(harness({
    params: params(name, $), rawParameters: byName(t, name).parameters, items: items.map((json) => ({ json })), continueOnFail: true,
    credentials: CREDENTIALS, credentialIds: IDS, credentialNames: { playwrightSiteLoginApi: 'ERP login' }, instanceId,
    evaluateExpression: (expression) => evaluate(expression, { $ }),
  }), engine, () => NOW))[0].map((i) => i.json);
  /** $('…') for the nodes that ran, each with its items. */
  const ran = (outputs: Record<string, IDataObject[]>) => (name: string) => {
    const items = outputs[name];
    if (!items) throw new Error(`${name} has not run`);
    return { isExecuted: true, first: () => ({ json: items[0] }), all: () => items.map((json) => ({ json })) };
  };

  it('is a form with n8n sign-in that makes the steps table, then reads every active row and checks each with Check Only', () => {
    const form = byName(t, 'Re-sign approvals');
    expect(form.type).toBe('n8n-nodes-base.formTrigger');
    expect(form.parameters).toMatchObject({ authentication: 'n8nUserAuth', requireExecuteAccess: true });
    expect(JSON.stringify(form.parameters.formFields)).toContain(JSON.stringify(BEFORE_THE_PAGE).slice(1, -1));
    // No word of shared keys or their last day is left anywhere in the workflow but the stored name of Re-Sign an Approval.
    expect(JSON.stringify(t).replace(/"resignHmac"/g, '')).not.toMatch(/hmac|acceptHmacUntil|pw-steps\/2|0\.2 approval/i);
    // An address with values for its fields is refused first (n8n would fill the confirmation from it).
    expect(targets(t, 'Re-sign approvals')).toEqual([['Plain address?']]);
    expect(targets(t, 'Plain address?')).toEqual([['Steps table'], ['Address with values']]);
    const plain = (byName(t, 'Plain address?').parameters as { conditions: { conditions: { leftValue: string }[] } }).conditions.conditions[0].leftValue;
    expect(evaluate(plain, { $json: { formQueryParameters: {} } })).toBe(true);
    expect(evaluate(plain, { $json: { formQueryParameters: { resign: 'Re-sign these approvals' } } })).toBe(false);
    expect(byName(t, 'Steps table').parameters).toEqual(byName(t, 'Create steps table').parameters);
    expect(targets(t, 'Steps table')).toEqual([['Active approvals']]);
    expect(table(byName(t, 'Active approvals'))).toMatchObject({ operation: 'get', returnAll: true, filters: { conditions: [{ keyName: 'status', condition: 'eq', keyValue: 'active' }] } });
    expect(byName(t, 'Check approvals').parameters).toMatchObject({ operation: 'signSteps', checkOnly: true });
    expect(targets(t, 'Any to re-sign?')).toEqual([['Confirm re-signing'], ['Nothing to re-sign']]);
    expect(targets(t, 'Confirmed?')).toEqual([['Rows to re-sign'], ['Nothing re-signed']]);
    expect(targets(t, 'Re-sign')).toEqual([['Save re-signed']]);
    // A save that fails, for any reason, goes to Not saved, never on to Re-signed.
    expect(byName(t, 'Save re-signed').onError).toBe('continueErrorOutput');
    expect(targets(t, 'Save re-signed')).toEqual([['Re-signed'], ['Not saved']]);
    expect(byName(t, 'Re-sign').parameters).toMatchObject({ resignHmac: true, approverFrom: 'formSignIn', approvalFormPage: 'Confirm re-signing', approverAllowlist: APPROVER });
  });

  it('lists only the active rows made on another n8n with this key pair, re-signs them on one confirmation, and writes only the signature: the steps stay byte-identical', async () => {
    // A key-pair row made on this n8n is never listed, though it verifies.
    const here = pairRow(6, 'labels', 1, { instance: 'instance-1' });
    const active = [...ROWS, here];
    const checks = await run('Check approvals', active, ran({}));
    expect(checks.map((c) => [(c.approvedVersion as IDataObject).signatureFits, (c.approvedVersion as IDataObject).otherInstance])).toEqual([
      [false, true], [false, undefined], [false, undefined], [false, undefined], [false, undefined], [true, undefined],
    ]);
    const $list = ran({ 'Active approvals': active, 'Check approvals': checks });
    const found = evaluate(String(byName(t, 'Approvals to re-sign').parameters.jsonOutput), { $: $list }) as { rows: IDataObject[]; doubles: string[] };
    const { rows, doubles } = found;
    expect(rows).toEqual([ROWS[0]]);
    expect(doubles).toEqual([]);
    const any = byName(t, 'Any to re-sign?').parameters as { conditions: { conditions: { leftValue: string }[] } };
    expect(evaluate(any.conditions.conditions[0].leftValue, { $json: { rows } })).toBe(true);
    expect(evaluate(any.conditions.conditions[0].leftValue, { $json: { rows: [] } })).toBe(false);

    // The page: the rows, what re-signing binds them to, and one question.
    const $page = ran({ 'Approvals to re-sign': [found] });
    const fields = jsonFormFields(String(byName(t, 'Confirm re-signing').parameters.jsonOutput), { $: $page });
    expect(fields.map((x) => x.fieldName ?? x.fieldType)).toEqual(['html', 'resign']);
    expect(fields[0].html).toContain(`<li>orders, version 3, approved by ${APPROVER} at 2026-12-01T08:00:00.000Z, bound to the RPA Site Login ERP login (id site-a), which it keeps</li>`);
    expect(fields[0].html).not.toContain('Another RPA Site Login:');
    for (const other of ['stock', 'prices', 'invoices', 'parcels', 'labels']) expect(fields[0].html).not.toContain(other);
    expect(fields[0].html).toContain('Re-signing binds each to this n8n and to the RPA Site Login of this workflow: the same steps, version, approver and AI choices, and no later expiry.');
    // Where the operator decides: what to do with an approval not recognised.
    expect(fields[0].html).toContain('If you do not recognise one, choose Change nothing, and add it to Revoked Versions in RPA Step Verification or delete its row.');
    expect(fields[0].html).not.toMatch(/HMAC|0\.2|Legacy/);
    expect(fields[0].html).not.toContain('resignedBy');
    // A row without an approval time lists none.
    const noTime = jsonFormFields(String(byName(t, 'Confirm re-signing').parameters.jsonOutput), { $: ran({ 'Approvals to re-sign': [{ rows: [{ ...ROWS[0], approvedAt: '' }], doubles: [] }] }) });
    expect(noTime[0].html).toContain(`<li>orders, version 3, approved by ${APPROVER}</li>`);
    expect(fields[1]).toMatchObject({ fieldType: 'dropdown', requiredField: true, fieldOptions: { values: [{ option: 'Re-sign these approvals' }, { option: 'Change nothing' }] } });
    const confirmed = byName(t, 'Confirmed?').parameters as { conditions: { conditions: { leftValue: string }[] } };
    expect(evaluate(confirmed.conditions.conditions[0].leftValue, { $json: { resign: 'Change nothing' } })).toBe(false);
    const answer = { resign: 'Re-sign these approvals', user: signedIn(APPROVER) };
    expect(evaluate(confirmed.conditions.conditions[0].leftValue, { $json: answer })).toBe(true);

    // One row each, re-signed by who confirmed.
    const $sign = ran({ 'Approvals to re-sign': [{ rows, doubles }], 'Confirm re-signing': [answer] });
    expect(evaluate(String(byName(t, 'Rows to re-sign').parameters.jsonOutput), { $: $sign })).toEqual({ rows });
    expect(byName(t, 'One row each').parameters).toEqual({ fieldToSplitOut: 'rows', options: {} });
    const out = await run('Re-sign', rows, $sign);
    expect(out).toEqual([{ id: 1, name: 'orders', version: 3, signature: expect.stringMatching(/^pw3\./), approvedBy: APPROVER, reboundFrom: 'n8n-old', resignedBy: APPROVER }]);

    // Save re-signed: the row of that id while it is still active, and only its signature.
    const save = table(byName(t, 'Save re-signed'));
    expect(save.filters?.conditions.map((c) => [c.keyName, c.condition, String(c.keyValue).startsWith('=') ? evaluate(String(c.keyValue), { $json: out[0] }) : c.keyValue])).toEqual([['id', 'eq', 1], ['status', 'eq', 'active']]);
    expect(Object.keys(save.columns?.value ?? {})).toEqual(['signature']);
    const after: IDataObject = { ...ROWS[0], signature: evaluate(String(save.columns?.value.signature), { $json: out[0] }) as string };
    expect(after.steps).toBe(ROWS[0].steps);
    // The row keeps its id, name, version, approver and approval time; who confirmed is not stored in it.
    expect(after).toEqual({ ...ROWS[0], signature: after.signature });
    // A run reads it as it reads any key-pair approval, from the same stored text.
    const checked = verifySignedSteps(JSON.parse(String(after.steps)), String(after.signature), { keys: [PUBLIC], trusted: 'any-candidate', siteLogin: 'site-a', instance: 'instance-1', now: NOW });
    expect(checked.ok && checked.statement).toMatchObject({ name: 'orders', version: 3, by: APPROVER, hash: ROWS[0].hash, rebound: { instance: 'n8n-old' }, bind: { instance: 'instance-1' } });
    // A refused row (an error item) matches no row.
    expect(evaluate(String(save.filters?.conditions[0].keyValue), { $json: { error: 'x', message: 'y' } })).toBe(0);

    // The last page: what was re-signed and what was not. A row whose signature is not a key-pair one is refused.
    const refused = await run('Re-sign', [ROWS[1], ROWS[4]], $sign);
    expect(refused.map((r) => String(r.message))).toEqual([expect.stringMatching(/^Sign Steps refused: /), expect.stringContaining('(not_key_pair)')]);
    const message = evaluate(String(byName(t, 'Re-signed').parameters.completionMessage), { $: ran({ 'Re-sign': [...out, ...refused], 'Approvals to re-sign': [{ rows, doubles }] }) }) as string;
    // Who confirmed, once: the output's resignedBy, which the row does not store.
    expect(message).toContain(`Re-signed 1: orders version 3 (made on another n8n, now bound to this one). Confirmed by ${APPROVER}.`);
    expect(message).toContain('Not re-signed, each keeps its approval as it was: Sign Steps refused: ');
    expect(message).not.toMatch(/HMAC|Legacy/);

    // A save that fails: n8n's reason, and those rows keep their approval as it was.
    const failedSave = [{ error: 'The data table "playwright_steps" was not found' }, { error: 'The data table "playwright_steps" was not found' }];
    const notSaved = evaluate(String(byName(t, 'Not saved').parameters.completionMessage), { $input: { all: () => failedSave.map((json) => ({ json })) } }) as string;
    expect(notSaved).toBe('Not saved: 2 rows keep their approval as it was. n8n said: The data table &quot;playwright_steps&quot; was not found.\nOpen this form again once that is fixed: only the rows still listed are re-signed.');
  });

  it('shows the RPA Site Login each approval is bound to and the one re-signing binds it to, marked when they differ', async () => {
    // returns was approved on n8n-old for another Site Login (site-b): listed, and marked.
    const other = pairRow(9, 'returns', 2, { siteLoginId: 'site-b' });
    const active = [ROWS[0], other];
    const checks = await run('Check approvals', active, ran({}));
    expect(checks.map((c) => (c.approvedVersion as IDataObject).siteLogins)).toEqual([
      { approval: 'site-a', here: 'site-a', same: true },
      { approval: 'site-b', here: 'site-a', same: false },
    ]);
    const found = evaluate(String(byName(t, 'Approvals to re-sign').parameters.jsonOutput), { $: ran({ 'Active approvals': active, 'Check approvals': checks }) }) as { rows: IDataObject[]; doubles: string[] };
    expect(found).toEqual({
      rows: [ROWS[0], other], doubles: [],
      siteLogins: [{ approval: 'site-a', here: 'site-a', same: true }, { approval: 'site-b', here: 'site-a', same: false }], siteLogin: 'ERP login',
    });
    const html = String(jsonFormFields(String(byName(t, 'Confirm re-signing').parameters.jsonOutput), { $: ran({ 'Approvals to re-sign': [found] }) })[0].html);
    // The same Site Login: named, and kept.
    expect(html).toContain(`<li>orders, version 3, approved by ${APPROVER} at 2026-12-01T08:00:00.000Z, bound to the RPA Site Login ERP login (id site-a), which it keeps</li>`);
    // Another Site Login: marked, with the one it was approved for and the one re-signing binds it to.
    expect(html).toContain(`<li>returns, version 2, approved by ${APPROVER} at 2026-12-01T08:00:00.000Z. <strong>Another RPA Site Login:</strong> approved for the RPA Site Login with id site-b, re-signing binds it to the RPA Site Login ERP login (id site-a)</li>`);
    expect(html).toContain('One marked Another RPA Site Login was approved for a different Site Login, and once re-signed runs with the Site Login of this workflow instead.');
    // Without an approval Site Login, or without one on this workflow, the page says so.
    const none = String(jsonFormFields(String(byName(t, 'Confirm re-signing').parameters.jsonOutput), {
      $: ran({ 'Approvals to re-sign': [{ rows: [other], doubles: [], siteLogins: [{ approval: '', here: 'site-a', same: false }], siteLogin: null }] }),
    })[0].html);
    expect(none).toContain('<strong>Another RPA Site Login:</strong> approved for no RPA Site Login, re-signing binds it to the RPA Site Login with id site-a</li>');

    // What the page shows is what Re-sign does: the new approval is bound to this workflow's Site Login, and names the source's.
    const answer = { resign: 'Re-sign these approvals', user: signedIn(APPROVER) };
    const out = await run('Re-sign', [other], ran({ 'Approvals to re-sign': [found], 'Confirm re-signing': [answer] }));
    expect(out).toEqual([expect.objectContaining({ id: 9, name: 'returns', version: 2, reboundFrom: 'n8n-old', signature: expect.stringMatching(/^pw3\./) })]);
    const checked = verifySignedSteps(JSON.parse(String(other.steps)), String(out[0].signature), { keys: [PUBLIC], trusted: 'any-candidate', siteLogin: 'site-a', instance: 'instance-1', now: NOW });
    expect(checked.ok && checked.statement).toMatchObject({ bind: { siteLogin: 'site-a', instance: 'instance-1' }, rebound: { siteLogin: 'site-b', instance: 'n8n-old' } });
  });

  it('leaves out and names a bot with two active rows, and says why nothing is listed', async () => {
    // labels has two active rows made on n8n-old: neither is listed, and the page names it.
    const labels = [pairRow(7, 'labels', 1), pairRow(8, 'labels', 2)];
    const active = [ROWS[0], ...labels];
    const checks = await run('Check approvals', active, ran({}));
    expect(checks.map((c) => (c.approvedVersion as IDataObject).otherInstance)).toEqual([true, true, true]);
    const found = evaluate(String(byName(t, 'Approvals to re-sign').parameters.jsonOutput), { $: ran({ 'Active approvals': active, 'Check approvals': checks }) }) as { rows: IDataObject[]; doubles: string[] };
    expect(found).toEqual({ rows: [ROWS[0]], doubles: ['labels'], siteLogins: [{ approval: 'site-a', here: 'site-a', same: true }], siteLogin: 'ERP login' });
    const html = String(jsonFormFields(String(byName(t, 'Confirm re-signing').parameters.jsonOutput), { $: ran({ 'Approvals to re-sign': [found] }) })[0].html);
    expect(html.indexOf('made on another n8n with the same key pair as the RPA Step Signing of this workflow')).toBeLessThan(html.indexOf('<li>orders, version 3'));
    expect(html).toContain('<p>Not listed, as the steps table holds more than one active row of each: labels. Keep one active row of each, then open this page again.</p>');
    expect(html).not.toContain('<li>labels');

    // Nothing to list: the page says why, and names the bots left out.
    const none = evaluate(String(byName(t, 'Nothing to re-sign').parameters.completionMessage), { $json: { rows: [], doubles: ['labels', '<b>'] } }) as string;
    expect(none).toContain('Not listed, as the steps table holds more than one active row of each: labels, &lt;b&gt;.');
    expect(none).toContain('No active approval made on another n8n with the same key pair as the RPA Step Signing of this workflow would run here but for that. Approvals of another key pair, and approvals not signed with a key pair, are approved again here, never re-signed.');
    expect(none).not.toMatch(/HMAC|Legacy/);
    const nothing = String(byName(t, 'Nothing re-signed').parameters.completionMessage);
    expect(nothing).toBe('No approval was changed. Approvals made on another n8n do not run here until they are re-signed.');
  });
});
