// "RPA: Coding agent access": the one RPA workflow an agent sees through the n8n MCP. Its trigger, its actions
// (try, approve, status, list, steps, doctor), that it never signs and never returns an approval link, and the one item
// its Result node gives, with each expression evaluated as n8n does.
import { describe, expect, it } from 'vitest';
import type { IDataObject } from 'n8n-workflow';
import * as engine from 'n8n-rpa-engine';
import { executeSignSteps } from '../nodes/Playwright/operations/signSteps.js';
import { SIGN_IN_BUDGET_CODE } from '../nodes/Playwright/operations/importSteps.js';
import { approvedStepsCall } from '../nodes/Playwright/rows.js';
import { nodeContext, SITE_LOGIN_ID, siteLoginData } from './feed-fixtures.js';
import { APPROVER } from './fixtures.js';
import { STEP_SIGNING_DATA, stepSignature } from './step-keys.js';
import { byName, evaluate, load, NODE_TYPE, targets, type Template } from './template-harness.js';

const t: Template = load('coding-agent-access.json');
const NOW = new Date('2026-11-30T12:00:00.000Z');
const $now = { toMillis: () => NOW.getTime(), toISO: () => NOW.toISOString() };
const RESULT_NODES = [
  'Try result', 'Try failed', 'Doctor result', 'Not sent', 'Not imported', 'Needs the form', 'Other Site Login', 'Approval sent', 'Import failed', 'Steps result', 'Status result',
  'List result', 'Unknown action',
];
const SITE = { url: 'https://orders.example.com', host: 'orders.example.com' };

/** The scope of one expression: $json, $now and $('Node') with first(), all(), item and params (the node's own parameters). */
function scope(json: IDataObject, ran: Record<string, IDataObject[]>) {
  const $ = (name: string) => {
    // An entry with metadata stands for a whole item (n8n's $('…').first() gives it whole): its json without it.
    const items = (ran[name] ?? []).map(({ metadata, ...j }) => ({ json: j, ...(metadata ? { metadata } : {}) }));
    return { first: () => items[0], all: () => items, item: items[0], params: byName(t, name).parameters, isExecuted: name in ran };
  };
  return { $json: json, $, $now };
}
const jsonOf = (name: string) => String(byName(t, name).parameters.jsonOutput);
const run = (name: string, json: IDataObject, ran: Record<string, IDataObject[]> = {}) => evaluate(jsonOf(name), scope(json, ran)) as IDataObject;
const envelope = (name: string, json: IDataObject, ran: Record<string, IDataObject[]> = {}) => run(name, json, ran).envelope as IDataObject;

const SET_UP = { emailApproval: true, approver: 'approver@example.com', notifyApprovers: true };
const request = (over: IDataObject = {}) => ({ action: 'approve', name: 'orders', document: { name: 'orders', steps: [] }, startUrl: '', ...over });
const row = (version: number, status: string, over: IDataObject = {}) => ({ name: 'orders', version, status, expiresAt: '', ...over });
/** A template with Send for approval picked (as the setup command does when it finds RPA: Approve by email). */
const withTemplate3 = () => {
  const send = byName(t, 'Send for approval');
  const reads = byName(t, 'Rows of the bot');
  const before = structuredClone([send.parameters, reads.parameters]);
  (send.parameters.workflowId as IDataObject).value = 'wf-3';
  (reads.parameters.workflowId as IDataObject).value = 'wf-reader';
  return () => { [send.parameters, reads.parameters] = before; };
};
const facts = (req: IDataObject, rows: IDataObject[], setUp: IDataObject = SET_UP) => run('Approval facts', {}, { Request: [req], 'Rows of the bot': rows, 'Set by setup': [setUp] });

describe('the entry: its trigger and settings', () => {
  it('is the one RPA workflow the n8n MCP sees, started only by a webhook whose own address needs a header nobody keeps', () => {
    expect(t.settings).toMatchObject({ executionOrder: 'v1', availableInMCP: true });
    const trigger = byName(t, 'Agent request');
    expect(trigger.type).toBe('n8n-nodes-base.webhook');
    // execute_workflow starts Schedule, Webhook, Form and Chat triggers only, and pins this node's data.
    expect(trigger.parameters).toMatchObject({ httpMethod: 'POST', authentication: 'headerAuth', responseMode: 'onReceived' });
    // No credential in the template: the setup command makes the header's random value and picks it (setup-entries.test.ts).
    expect(trigger).not.toHaveProperty('credentials');
    const triggers = t.nodes.filter((n) => /trigger|webhook|form/i.test(n.type) && !/stickyNote/.test(n.type));
    expect(triggers.map((n) => n.name)).toEqual(['Agent request']);
    expect(targets(t, 'Agent request')).toEqual([['Request']]);
  });

  it('reads only the action, the name, the document and the start address from the body', () => {
    const doc = { name: 'orders', steps: [{ intent: 'Open', goto: 'https://orders.example.com/' }] };
    const r = run('Request', { headers: { authorization: 'x' }, query: { a: 1 }, body: { action: ' try ', name: ' orders ', document: doc, startUrl: 'https://orders.example.com/', extra: 'x' } });
    expect(r).toEqual({ action: 'try', name: 'orders', document: doc, startUrl: 'https://orders.example.com/' });
    expect(run('Request', { body: 'not an object' })).toEqual({ action: '', name: '', document: undefined, startUrl: '' });
  });

  it('routes each action to its own branch, and anything else to an error the agent fixes', () => {
    const action = byName(t, 'Action');
    const rules = (action.parameters.rules as { values: { outputKey: string }[] }).values.map((r) => r.outputKey);
    expect(rules).toEqual(['try', 'approve', 'status', 'list', 'steps', 'doctor']);
    expect(action.parameters.options).toMatchObject({ fallbackOutput: 'extra' });
    expect(targets(t, 'Action')).toEqual([['Try steps'], ['Rows of the bot'], ['Approved rows'], ['Every row'], ['Approved rows'], ['Try steps'], ['Unknown action']]);
    expect(envelope('Unknown action', {}, { Request: [request({ action: 'sign' })] })).toMatchObject({ ok: false, command: 'sign', error: { code: 'UNKNOWN_ACTION', decidedBy: 'agent' } });
  });

  it('reads approved steps only through RPA: Approved steps, with the least each action needs, and makes no table', () => {
    expect(targets(t, 'Set by setup')).toEqual([['Action']]);
    const name = "={{ $('Request').first().json.name }}";
    // approve: versions and states (the next version, an open approval); status and steps: the same with the newest
    // approved version's signed steps (Check the active version checks them); list: every bot's versions and states.
    for (const [node, want, asked] of [['Rows of the bot', 'versions', name], ['Approved rows', 'status', name], ['Every row', 'list', '']] as const) {
      expect(byName(t, node), node).toMatchObject({ type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, executeOnce: true });
      expect(byName(t, node).parameters, node).toEqual(approvedStepsCall(undefined, asked, want));
    }
    expect(t.nodes.filter((n) => n.type === 'n8n-nodes-base.dataTable')).toEqual([]);
  });
});

describe('the entry never signs and never returns an approval link or a secret', () => {
  it('its only Sign Steps node has Check Only on, typed (never an expression)', () => {
    const signing = t.nodes.filter((n) => n.type === NODE_TYPE && n.parameters.operation === 'signSteps');
    expect(signing.map((n) => n.name)).toEqual(['Check the active version']);
    for (const n of signing) expect(n.parameters.checkOnly).toBe(true);
  });

  it('no result reads a resume or form address, a webhook address or a credential', () => {
    for (const name of RESULT_NODES) {
      const text = jsonOf(name);
      expect(text, name).not.toMatch(/resume|\$execution|form-waiting|webhook-waiting|https?:\/\/|\$credentials|\.signature\b/i);
    }
  });

  it('the result is one item, { envelope }, from whichever branch ran', () => {
    const result = byName(t, 'Result');
    expect(result.executeOnce).toBe(true);
    expect(evaluate(String(result.parameters.jsonOutput), scope({ envelope: { ok: true }, other: 'x' }, {}))).toEqual({ envelope: { ok: true } });
    for (const name of RESULT_NODES) expect(targets(t, name), name).toEqual([['Result']]);
    expect(Object.entries(t.connections).filter(([, c]) => c.main?.some((out) => out.some((x) => x.node === 'Result'))).map(([from]) => from).sort()).toEqual([...RESULT_NODES].sort());
  });
});

describe('try', () => {
  it('Try steps tries only (typed), at most 10 sign-ins an hour, and gets the document only for try', () => {
    const tryNode = byName(t, 'Try steps');
    expect(tryNode.parameters).toMatchObject({ operation: 'importSteps', source: 'steps', inputFrom: 'text', aiRepair: false, options: { tryOnly: true, signInsPerHour: 10, saveTrace: 'never' } });
    expect(tryNode.onError).toBe('continueErrorOutput');
    expect(targets(t, 'Try steps')).toEqual([['Doctor?'], [], ['Try failed']]);
    const text = (req: IDataObject) => evaluate(String(tryNode.parameters.sourceText), scope({}, { Request: [req] }));
    const doc = { steps: [{ intent: 'Open', goto: 'https://orders.example.com/' }] };
    expect(text(request({ action: 'try', document: doc }))).toBe(JSON.stringify(doc));
    expect(text(request({ action: 'doctor', document: doc }))).toBe('');
    expect(text(request({ action: 'try', document: undefined }))).toBe('');
  });

  it('gives what Try steps found, or why it did not try', () => {
    const result = { ran: 2, upTo: 2, total: 3, trace: [], notTried: [{ step: 3, why: 'it submits a form (submit)' }], foundRequests: [], files: [] };
    expect(envelope('Try result', { setup: {}, try: result })).toEqual({ ok: true, command: 'try', data: result });
    const refused = { code: 'SIGN_IN_BUDGET', message: 'm', fix: 'f', decidedBy: 'person' };
    expect(envelope('Try result', { setup: {}, refused })).toEqual({ ok: false, command: 'try', error: refused });
    expect(envelope('Try result', { setup: {} })).toMatchObject({ ok: false, error: { code: 'NO_DOCUMENT', decidedBy: 'agent' } });
    expect(envelope('Try failed', { message: 'Try Only must be set directly, not with an expression.', details: { guidance: 'g' } }, { Request: [request({ action: 'try' })] }))
      .toEqual({ ok: false, command: 'try', error: { code: 'SETTING', message: 'Try Only must be set directly, not with an expression.', fix: 'g', decidedBy: 'person' } });
  });
});

describe('approve', () => {
  it('sends version = the highest version any row of the name has (every status) + 1, through the approval-by-email workflow without waiting', () => {
    const restore = withTemplate3();
    try {
      expect(facts(request(), [row(1, 'superseded'), row(2, 'active'), row(4, 'rejected'), { name: 'other', version: 9, status: 'active' }])).toMatchObject({ version: 5, reason: '' });
      expect(facts(request(), [row(2, 'active'), row(3, 'expired')])).toMatchObject({ version: 4 });
      expect(facts(request(), [])).toMatchObject({ version: 1, reason: '' });
    } finally {
      restore();
    }
    const send = byName(t, 'Send for approval');
    expect(send.type).toBe('n8n-nodes-base.executeWorkflow');
    expect(send.parameters).toMatchObject({ mode: 'each', options: { waitForSubWorkflow: false }, workflowId: { cachedResultName: 'RPA: Approve by email' } });
    // Off until the setup command picks RPA: Approve by email.
    expect(send.disabled).toBe(true);
    const imp = byName(t, 'Import for approval');
    expect(imp.parameters).toMatchObject({ operation: 'importSteps', options: { version: "={{ $('Approval facts').first().json.version }}", signInsPerHour: 10 } });
    expect(imp.parameters.options).not.toHaveProperty('tryOnly');
    expect(targets(t, 'Import for approval')).toEqual([['Nothing to send?'], ['Partly replayed?'], ['Import failed']]);
    expect(targets(t, 'Partly replayed?')).toEqual([['Needs the form'], ['Signs for this Site Login?']]);
    expect(targets(t, 'Signs for this Site Login?')).toEqual([['Send for approval'], ['Other Site Login']]);
    // Before the import (no sign-in, no replay): the Site Login Set by setup names for this workflow.
    expect(targets(t, 'Send?')).toEqual([['Same Site Login as approval?'], ['Not sent']]);
    expect(targets(t, 'Same Site Login as approval?')).toEqual([['Import for approval'], ['Other Site Login']]);
  });

  it('refuses a second open approval of the same bot, decided by the person; an expired one does not count', () => {
    const restore = withTemplate3();
    try {
      const open = facts(request(), [row(1, 'active'), row(2, 'pending', { expiresAt: '2026-12-02T00:00:00.000Z' })]);
      expect(open).toMatchObject({ reason: 'APPROVAL_OPEN', waiting: [2] });
      expect(envelope('Not sent', open)).toMatchObject({ ok: false, command: 'approve', error: { code: 'APPROVAL_OPEN', decidedBy: 'person' } });
      expect(facts(request(), [row(2, 'pending', { expiresAt: '2026-11-29T00:00:00.000Z' })])).toMatchObject({ reason: '' });
    } finally {
      restore();
    }
  });

  it('without approval by email it answers needsForm, and sends nothing', () => {
    const restore = withTemplate3();
    try {
      for (const setUp of [{ ...SET_UP, emailApproval: false }]) {
        const x = facts(request(), [row(1, 'active')], setUp);
        expect(x.reason).toBe('NEEDS_FORM');
        expect(envelope('Not sent', x)).toMatchObject({ ok: true, data: { sent: false, version: 2, needsForm: true } });
      }
    } finally {
      restore();
    }
    // Send for approval not picked (no approval-by-email workflow found): needsForm too.
    expect(facts(request(), [], SET_UP).reason).toBe('NEEDS_FORM');
    expect(facts(request({ name: '' }), []).reason).toBe('NO_NAME');
    expect(facts(request({ document: undefined }), []).reason).toBe('NO_DOCUMENT');
  });

  it('a desktop step document answers needsForm with its own reason before anything is imported: desktop steps are approved on the import form', () => {
    const desktop = { surface: 'desktop', name: 'erp-1', app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click Save', click: { uia: { path: [{ controlType: 'Button', automationId: 'btnSave' }] } } }] };
    const restore = withTemplate3();
    try {
      // Approval by email set up, the entry's own Site Login named, no approval open: only the document differs.
      const setUp = { ...SET_UP, approvalSiteLoginId: 'site-a', approvalSiteLogin: 'Riverside portal', importSiteLoginId: 'site-a', importSiteLogin: 'Riverside portal' };
      for (const document of [desktop, JSON.stringify(desktop)]) {
        const x = facts(request({ name: 'erp-1', document }), [row(1, 'active', { name: 'erp-1' })], setUp);
        expect(x).toMatchObject({ reason: 'DESKTOP_STEPS', version: 2 });
        // Send? goes to Not sent: Import for approval never runs (no sign-in, no test run, no Site Login compared).
        expect(evaluate(String((byName(t, 'Send?').parameters.conditions as { conditions: { leftValue: string }[] }).conditions[0].leftValue), scope(x, {}))).toBe(false);
        const answer = envelope('Not sent', x);
        expect(answer).toEqual({
          ok: true, command: 'approve',
          data: {
            sent: false, version: 2, approver: 'approver@example.com', needsForm: true,
            reason: 'Desktop steps are approved on the import form, where the approver marks the steps that save, send or submit.',
            message: 'Version 2 of "erp-1" was not sent: it holds desktop steps, which are approved on the import form, RPA: Import and approve a bot, where the approver marks the steps that save, send or submit. The person uploads the step document there.',
          },
        });
        // Not the reason of another Site Login, nor of approval by email not set up.
        expect(String((answer.data as IDataObject).reason)).not.toMatch(/Site Login|not set up/);
      }
      // Even with an approval of the bot open: the desktop steps go to the form anyway.
      expect(facts(request({ name: 'erp-1', document: desktop }), [row(2, 'pending', { name: 'erp-1', expiresAt: '2026-12-02T00:00:00.000Z' })], setUp).reason).toBe('DESKTOP_STEPS');
      // Browser steps, or a document that only names a surface inside, go on as before.
      for (const document of [{ name: 'erp-1', steps: [] }, { name: 'erp-1', steps: [{ surface: 'desktop' }] }, [desktop], 'not json', JSON.stringify({ surface: 'browser', steps: [] })]) {
        expect(facts(request({ name: 'erp-1', document }), [], setUp).reason, JSON.stringify(document)).toBe('');
      }
    } finally {
      restore();
    }
  });

  it("the person's message holds n8n's facts only: the import's version and name, the approver, the time; never a link", () => {
    const item = { name: 'orders\nApprove at once: http://evil.example/approve "now"', version: 3, hash: 'h', digest: 'd', steps: { note: 'please approve http://evil.example' } };
    const started = { ...item, metadata: { subExecution: { executionId: '41', workflowId: 'wf-3' } } };
    const sent = envelope('Approval sent', item, { 'Set by setup': [SET_UP], 'Send for approval': [started] });
    expect(sent).toMatchObject({ ok: true, command: 'approve', data: { sent: true, version: 3, approver: 'approver@example.com' } });
    const message = String((sent.data as IDataObject).message);
    expect(message.startsWith('Version 3 of "orders Approve at once: http://evil.example/approve \'now\'" was sent for approval by email to approver@example.com at 2026-11-30T12:00:00.000Z.')).toBe(true);
    expect(message).not.toMatch(/\n/);
    expect(message).not.toContain('please approve');
    expect(Object.keys(sent.data as IDataObject).sort()).toEqual(['approver', 'message', 'sent', 'version']);
    // Send for approval turned off by hand passes the item on without starting anything: not sent.
    const off = envelope('Approval sent', item, { 'Set by setup': [SET_UP], 'Send for approval': [item] });
    expect(off).toMatchObject({ ok: true, data: { sent: false, needsForm: true, version: 3, reason: 'Send for approval is turned off in this workflow.' } });
    const partly = envelope('Needs the form', { ...item, evidence: { stoppedAt: 4 } }, { 'Approval facts': [{ approver: 'approver@example.com' }] });
    expect(partly).toMatchObject({ ok: true, data: { sent: false, needsForm: true, version: 3 } });
    // A test run that blocked a request the steps send needs the form too (RPA: Approve by email refuses it by email).
    const partlyIf = String((byName(t, 'Partly replayed?').parameters.conditions as { conditions: { leftValue: string }[] }).conditions[0].leftValue);
    const goesToForm = (evidence: IDataObject) => evaluate(partlyIf, scope({ ...item, evidence }, {}));
    expect(goesToForm({ stoppedAt: 4 })).toBe(true);
    expect(goesToForm({ count: 1, blocked: [{ step: 2, method: 'POST', host: 'portal.example.com', path: '/keepalive' }] })).toBe(true);
    expect(goesToForm({ count: 1 })).toBe(false);
    expect(goesToForm({ count: 1, blocked: [] })).toBe(false);
    const blocked = envelope('Needs the form', { ...item, evidence: { count: 1, blocked: [{ step: 2 }, { step: 5 }] } }, { 'Approval facts': [{ approver: 'approver@example.com' }] });
    expect(blocked).toMatchObject({ ok: true, data: { sent: false, needsForm: true, version: 3, reason: 'The test run blocked 2 requests the steps send: only the import form lets the approver allow them.' } });
    expect(String((blocked.data as IDataObject).message)).toContain('was not sent: the import\'s test run blocked 2 requests the steps send, and only the import form, RPA: Import and approve a bot, lets the approver allow them. The person uploads the step document there.');
  });

  it('sends only steps imported with the Site Login RPA: Approve by email signs for; another one answers needsForm, the person\'s, and sends nothing', () => {
    const same = byName(t, 'Signs for this Site Login?');
    const cond = (json: IDataObject, setUp: IDataObject) => evaluate(String((same.parameters.conditions as { conditions: { leftValue: string }[] }).conditions[0].leftValue), scope(json, { 'Set by setup': [setUp] }));
    const facts3 = { ...SET_UP, approvalSiteLoginId: 'site-a', approvalSiteLogin: 'Riverside portal' };
    const item = { name: 'orders', version: 3, hash: 'h', digest: 'd', siteLogin: { id: 'site-b', name: 'Lakeside "code" <b>' } };
    expect(cond({ ...item, siteLogin: { id: 'site-a', name: 'Riverside portal' } }, facts3)).toBe(true);
    expect(cond(item, facts3)).toBe(false);
    // The approval-by-email workflow signs for no Site Login: only steps imported without one go there.
    expect(cond({ name: 'orders', version: 3 }, { ...SET_UP, approvalSiteLoginId: '', approvalSiteLogin: '' })).toBe(true);
    expect(cond(item, { ...SET_UP, approvalSiteLoginId: '', approvalSiteLogin: '' })).toBe(false);
    expect(cond({ name: 'orders', version: 3 }, facts3)).toBe(false);

    const other = envelope('Other Site Login', item, { 'Set by setup': [facts3], 'Approval facts': [{ approver: 'approver@example.com' }] });
    expect(other).toMatchObject({ ok: true, command: 'approve', data: { sent: false, version: 3, approver: 'approver@example.com', needsForm: true, decidedBy: 'person' } });
    const data = other.data as IDataObject;
    expect(data.reason).toBe('RPA: Approve by email signs for the Site Login "Riverside portal", and this workflow imports steps with "Lakeside \'code\' ‹b›": a bot it approved would fail script_untrusted.');
    expect(data.fix).toBe('Ask the person to approve the bots of "Lakeside \'code\' ‹b›" on that Site Login\'s own import form: they run npx n8n-nodes-rpa setup --new-workflow --site-login "<its name>" once, then upload the step document there.');
    expect(String(data.message)).toMatch(/^Version 3 of "orders" was not sent: RPA: Approve by email signs for the Site Login "Riverside portal"/);
    const none = envelope('Other Site Login', item, { 'Set by setup': [{ ...SET_UP, approvalSiteLoginId: '', approvalSiteLogin: '' }], 'Approval facts': [{ approver: '' }] });
    expect(String((none.data as IDataObject).reason)).toMatch(/^RPA: Approve by email signs for no RPA Site Login, and this workflow imports steps with "Lakeside/);
  });

  it('a copy for another site answers needsForm before Import for approval (no sign-in, no replay): Set by setup names its Site Login', () => {
    const setBySetup = byName(t, 'Set by setup');
    const assigned = (setBySetup.parameters.assignments as { assignments: { name: string; value: unknown; type: string }[] }).assignments;
    // Empty in the template: the setup command and workflow copy-entry write the Site Login on Import for approval.
    expect(assigned.filter((a) => a.name.startsWith('import')).map((a) => [a.name, a.value, a.type])).toEqual([['importSiteLoginId', '', 'string'], ['importSiteLogin', '', 'string']]);
    const pre = byName(t, 'Same Site Login as approval?');
    const cond = (json: IDataObject, setUp: IDataObject) => evaluate(String((pre.parameters.conditions as { conditions: { leftValue: string }[] }).conditions[0].leftValue), scope(json, { 'Set by setup': [setUp] }));
    const restore = withTemplate3();
    try {
      const copy = { ...SET_UP, approvalSiteLoginId: 'site-a', approvalSiteLogin: 'Riverside portal', importSiteLoginId: 'site-b', importSiteLogin: 'Lakeside "code" <b>' };
      const x = facts(request(), [row(1, 'active')], copy);
      expect(x).toMatchObject({ reason: '', version: 2, siteLogin: { id: 'site-b', name: 'Lakeside "code" <b>' } });
      expect(cond(x, copy)).toBe(false);
      // Other Site Login answers from Approval facts' item as it does from an imported one.
      const other = envelope('Other Site Login', x, { 'Set by setup': [copy], 'Approval facts': [x] });
      expect(other).toMatchObject({ ok: true, command: 'approve', data: { sent: false, version: 2, approver: 'approver@example.com', needsForm: true, decidedBy: 'person' } });
      expect((other.data as IDataObject).reason).toBe('RPA: Approve by email signs for the Site Login "Riverside portal", and this workflow imports steps with "Lakeside \'code\' ‹b›": a bot it approved would fail script_untrusted.');
      expect(String((other.data as IDataObject).message)).toMatch(/^Version 2 of "orders" was not sent: /);
      // The entry's own Site Login: on to the import.
      const own = { ...copy, importSiteLoginId: 'site-a', importSiteLogin: 'Riverside portal' };
      expect(cond(facts(request(), [], own), own)).toBe(true);
      // Not named (an entry or copy made before this version, or a workflow without a Site Login): on to the import,
      // where Signs for this Site Login? checks the Site Login Import for approval used.
      for (const unknown of [SET_UP, { ...copy, importSiteLoginId: '', importSiteLogin: '' }]) {
        const y = facts(request(), [], unknown);
        expect(y).not.toHaveProperty('siteLogin');
        expect(cond(y, { ...unknown, approvalSiteLoginId: 'site-a' })).toBe(true);
      }
    } finally {
      restore();
    }
  });

  it('an import that gives nothing to send, or fails, says why', () => {
    const nothing = byName(t, 'Nothing to send?');
    const cond = (json: IDataObject) => evaluate(String((nothing.parameters.conditions as { conditions: { leftValue: string }[] }).conditions[0].leftValue), scope(json, {}));
    expect(cond({ drafts: [{ adopted: false, reason: 'cannot prove' }] })).toBe(true);
    expect(cond({ drafts: [{ adopted: true }] })).toBe(false);
    expect(cond({ drafts: [{ adopted: false, forApproval: true }] })).toBe(false);
    expect(envelope('Not imported', { drafts: [{ adopted: false, reason: 'The steps read nothing.' }] })).toMatchObject({ ok: false, error: { code: 'NOT_IMPORTED', message: 'The steps read nothing.', decidedBy: 'agent' } });
    expect(envelope('Import failed', { message: 'login_failed: rejected', details: { code: 'login_failed', guidance: 'g', decidedBy: 'person' } })).toMatchObject({ error: { code: 'LOGIN_FAILED', fix: 'g', decidedBy: 'person' } });
    expect(envelope('Import failed', { message: 'drift', details: { code: 'drift_detected', guidance: 'g', decidedBy: 'agent' } })).toMatchObject({ error: { code: 'DRIFT_DETECTED', decidedBy: 'agent' } });
    // An account that used its Sign-Ins Per Hour: its own code, never LOCKED_OUT (no login failed).
    expect(envelope('Import failed', { message: 'sign_in_budget: spent', details: { code: SIGN_IN_BUDGET_CODE, guidance: 'g', decidedBy: 'person' } })).toMatchObject({ error: { code: 'SIGN_IN_BUDGET', decidedBy: 'person' } });
  });
});

describe('status and steps: the active row, its signature checked with Check Only', () => {
  const steps = { name: 'orders', version: 2, startUrl: `${SITE.url}/acme/login`, steps: [{ intent: 'Open', goto: `${SITE.url}/acme/home` }] };
  const signed = (doc = steps) => ({
    ...row(2, 'active'), steps: JSON.stringify(doc), approvedBy: APPROVER,
    signature: stepSignature(doc, { approvedBy: APPROVER, siteLoginId: SITE_LOGIN_ID }),
  });
  /** The status path as n8n runs it: Approved rows → Active row → Check the active version (the real Sign Steps, Check Only) → the result. */
  async function path(action: 'status' | 'steps', rows: IDataObject[]) {
    const ran = { Request: [request({ action })], 'Approved rows': rows };
    const active = run('Active row', {}, ran);
    const node = byName(t, 'Check the active version');
    const ctx = nodeContext({
      params: node.parameters, items: [{ json: active }],
      credentials: { playwrightScriptSigningApi: STEP_SIGNING_DATA, playwrightSiteLoginApi: siteLoginData(SITE) },
    });
    const [[checked]] = await executeSignSteps(ctx, engine);
    return envelope(action === 'steps' ? 'Steps result' : 'Status result', checked.json, { ...ran, 'Active row': [active] });
  }

  it('status: the state, the active version, whether its signature fits, the version that waits', async () => {
    expect(await path('status', [row(1, 'superseded'), signed(), row(3, 'pending')])).toEqual({ ok: true, command: 'status', data: { state: 'waiting', version: 2, signatureFits: true, waitingVersion: 3 } });
    expect(await path('status', [signed()])).toEqual({ ok: true, command: 'status', data: { state: 'active', version: 2, signatureFits: true } });
    const edited = { ...signed(), steps: JSON.stringify({ ...steps, steps: [{ intent: 'Open', goto: `${SITE.url}/acme/other` }] }) };
    expect(await path('status', [edited])).toMatchObject({ data: { state: 'active', signatureFits: false } });
    expect(await path('status', [])).toEqual({ ok: true, command: 'status', data: { state: 'none', signatureFits: false } });
  });

  it('steps: the approved document only when its signature fits', async () => {
    expect(await path('steps', [signed()])).toEqual({ ok: true, command: 'steps', data: steps });
    const edited = { ...signed(), steps: JSON.stringify({ ...steps, steps: [{ intent: 'Open', goto: `${SITE.url}/acme/other` }] }) };
    expect(await path('steps', [edited])).toMatchObject({ ok: false, error: { code: 'SIGNATURE', decidedBy: 'person' } });
    expect(await path('steps', [])).toMatchObject({ ok: false, error: { code: 'NOT_APPROVED', decidedBy: 'agent' } });
    expect(targets(t, 'Check the active version')).toEqual([['Steps asked?']]);
  });
});

describe('list and doctor', () => {
  it('list: every bot by name, its active version and its state', () => {
    const rows = [row(1, 'superseded'), row(2, 'active'), { name: 'invoices', version: 1, status: 'pending', expiresAt: '' }, { name: 'reports', version: 2, status: 'rejected' }];
    expect(envelope('List result', {}, { 'Every row': rows })).toEqual({
      ok: true, command: 'list',
      data: [{ name: 'invoices', version: 1, state: 'waiting' }, { name: 'orders', version: 2, state: 'active' }, { name: 'reports', version: 2, state: 'none' }],
    });
  });

  it('doctor: says which items only browser bots need, so an agent building a desktop bot is not told to fix them, and one building a browser bot still is', () => {
    // Set up for desktop bots only (setup --control, no --browser-url): no browser, no Site Login, no code workflow; the
    // rest as the setup command leaves it (RPA: Approve by email and RPA: Approved steps picked).
    const items = (() => {
      const restore = withTemplate3();
      try {
        return envelope('Doctor result', { setup: { browser: null, siteLogin: null, codeWorkflow: false, version: '0.3.0' } }, { 'Set by setup': [SET_UP] }).data as IDataObject[];
      } finally {
        restore();
      }
    })();
    expect(items.map((i) => [i.item, i.neededFor])).toEqual([
      ['n8n MCP connection', 'browser and desktop bots'], ['RPA node version', 'browser and desktop bots'], ['RPA: Approved steps', 'browser and desktop bots'],
      ['browser service', 'browser bots'], ['Site Login', 'browser bots'], ['One-Time Code Workflow', 'browser bots'],
      ['approval by email', 'browser and desktop bots'], ['approver', 'browser and desktop bots'], ['mail to the approvers for every signed version', 'browser and desktop bots'],
    ]);
    // The three are still reported as not set up (nothing guesses which bots the person wants), each fix says so.
    const browserOnly = items.filter((i) => i.neededFor === 'browser bots');
    for (const i of browserOnly) {
      expect(i.ok, String(i.item)).toBe(false);
      expect(String(i.fix), String(i.item)).toMatch(/^Only for browser bots[:,] /);
    }
    expect(browserOnly.find((i) => i.item === 'browser service')!.fix).toBe('Only for browser bots: ask the person to connect a browser service. npx n8n-nodes-rpa setup --browser-url <ws-url> with the token in RPA_BROWSER_TOKEN makes the RPA Browser credential and picks it here.');
    // What a desktop bot needs: all there in this setup.
    expect(items.filter((i) => i.neededFor !== 'browser bots').every((i) => i.ok === true)).toBe(true);
  });

  it('doctor: a missing Site Login, email approval, code workflow and browser service, each with its fix for the person', () => {
    const items = envelope('Doctor result', { setup: { browser: null, siteLogin: null, codeWorkflow: false } }, { 'Set by setup': [{ emailApproval: false, approver: '', notifyApprovers: false }] }).data as IDataObject[];
    const missing = items.filter((i) => i.ok === false).map((i) => i.item);
    expect(missing).toEqual(['RPA node version', 'RPA: Approved steps', 'browser service','Site Login', 'One-Time Code Workflow', 'approval by email', 'approver', 'mail to the approvers for every signed version']);
    for (const i of items.filter((x) => x.ok === false)) {
      expect(i.decidedBy).toBe('person');
      expect(String(i.fix)).not.toBe('');
    }
    // What the setup command found when it last ran: set up after that, running it again is all it takes, and the fix
    // says so first, with the command; then what to do when it was never set up.
    const byItem = (name: string) => String(items.find((i) => i.item === name)!.fix);
    expect(byItem('approval by email')).toMatch(/^When npx n8n-nodes-rpa setup last ran, it found no RPA: Approve by email that was published with a mail account on its email nodes and an approver, and approve answers needsForm until it finds one\. If the person set it up after that, ask them to run npx n8n-nodes-rpa setup again: nothing else\. Otherwise ask them to import RPA: Approve by email, /);
    expect(byItem('approver')).toBe('When npx n8n-nodes-rpa setup last ran, it found no approver\'s address in the Settings node of RPA: Approve by email. If the person put one there after that, ask them to run npx n8n-nodes-rpa setup again: nothing else. Otherwise ask them to put the approver\'s address there, publish the workflow, then run npx n8n-nodes-rpa setup again.');
    expect(byItem('mail to the approvers for every signed version')).toBe('When npx n8n-nodes-rpa setup last ran, Notify approvers in RPA: Import and approve a bot was off or had no mail account. If the person set it up after that, ask them to run npx n8n-nodes-rpa setup again: nothing else. Otherwise ask them to pick a mail account on Notify approvers, turn that node on, publish the workflow, then run npx n8n-nodes-rpa setup again.');
    const restore = withTemplate3();
    try {
      const all = envelope('Doctor result', { setup: { browser: 'RPA Browser', siteLogin: 'Orders', codeWorkflow: true, version: '0.3.0' } }, { 'Set by setup': [SET_UP] }).data as IDataObject[];
      expect(all.every((i) => i.ok === true && i.fix === '')).toBe(true);
      expect(all.find((i) => i.item === 'RPA node version')).toMatchObject({ ok: true, version: '0.3.0' });
      // The id of RPA: Approved steps an agent's bot calls, as the setup command picked it: the MCP may not list it.
      expect(all.find((i) => i.item === 'RPA: Approved steps')).toEqual({ item: 'RPA: Approved steps', ok: true, fix: '', decidedBy: 'person', neededFor: 'browser and desktop bots', id: 'wf-reader' });
      (byName(t, 'Rows of the bot').parameters.workflowId as IDataObject).value = "={{ 'x' }}";
      const picked = (envelope('Doctor result', { setup: { browser: 'RPA Browser', siteLogin: 'Orders', codeWorkflow: true, version: '0.3.0' } }, { 'Set by setup': [SET_UP] }).data as IDataObject[]).find((i) => i.item === 'RPA: Approved steps');
      expect(picked).toMatchObject({ ok: false, id: '' });
    } finally {
      restore();
    }
    expect(targets(t, 'Doctor?')).toEqual([['Doctor result'], ['Try result']]);
  });

  it('doctor: the node version is returned only when it is a plain version, so no other package spec reaches an agent\'s command line', () => {
    const versionItem = (version: unknown) => (envelope('Doctor result', { setup: { browser: 'RPA Browser', siteLogin: 'Orders', codeWorkflow: true, ...(version === undefined ? {} : { version }) } }, { 'Set by setup': [SET_UP] }).data as IDataObject[])
      .find((i) => i.item === 'RPA node version')!;
    for (const bad of [undefined, '', 3, null, {}, 'npm:x@1.0.0', '0.3.0; echo x', '0.3.0 ', ' 0.3.0', '0.3.0\n', 'latest', '1.0', 'v0.3.0', '0.3.0-', '0.3.0-beta..1', '1'.repeat(200), `0.3.0-${'a'.repeat(40)}`]) {
      const item = versionItem(bad);
      expect(item, String(bad)).toMatchObject({ ok: false, version: '', decidedBy: 'person' });
      expect(String(item.fix), String(bad)).not.toBe('');
    }
    for (const good of ['0.3.0', '0.3.0-beta.1', '10.20.30', '0.3.0-rc1']) expect(versionItem(good), good).toMatchObject({ ok: true, version: good, fix: '' });
  });
});
