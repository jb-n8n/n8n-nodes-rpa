import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { NODE_VERSION } from '../nodes/Playwright/config.js';
import { NO_MODEL } from '../nodes/Playwright/operations/common.js';
import { USE_CASE_WORDS } from 'n8n-rpa-engine';
import {
  NodeHelpers, Workflow, type INode, type INodeCredentialDescription, type INodeParameters, type INodeProperties, type INodePropertyOptions, type INodeType, type INodeTypes,
} from 'n8n-workflow';
import { AGENT_OUT_OF_BUDGET, CODE_WORKFLOW_REJECTED_TWICE, GROUP_VAR_INVALID_WORDS, groupVarInvalid, TOTP_CODE_REFUSED, CODE_WORKFLOW_SAME_CODE, networkSentence, parseScript, VALUE_NOT_TAKEN, valueNotTaken, WENT_IN_CIRCLES } from 'n8n-rpa-engine';
import { INPUTS_EXPRESSION, nodeInputs, nodeOutputs, OUTPUTS_EXPRESSION } from '../nodes/Playwright/description/io.js';
import { OPERATIONS, properties, RPA_CONTROL_OPERATIONS, SUBTITLE, URL_HINT } from '../nodes/Playwright/description/index.js';
import { ALL_OPERATIONS, ID_PATTERN_OPTION, QUICK_OPERATIONS } from '../nodes/Playwright/description/options.js';
import { ITEM_ID_DEFAULT, LOCK_TOKEN_DEFAULT, queueProperties, QUEUE_SERVICE_OPERATIONS } from '../nodes/Playwright/description/queues.js';
import {
  definedTwice, KEEP_QUEUE_ITEM_LOCKED_DESCRIPTION, KEEP_QUEUE_ITEM_LOCKED_HINT, SHARE_ACROSS_WORKERS_PROPERTY, STEPS_PLACEHOLDER, UNSIGNED_NOTICE,
} from '../nodes/Playwright/description/runSteps.js';
import { CODE_REFUSED_GUIDANCE, CODE_REFUSED_WORDS, CODE_WORKFLOW_GUIDANCE, GUIDANCE, guidanceFor, LOCKED_AFTER_CODE_GUIDANCE, LOCKED_AFTER_CODE_WORDS, SEVERAL_MAILS_GUIDANCE, LOGIN_PAGE_GUIDANCE, NO_TOTP_SECRET_GUIDANCE, PASSWORD_CHANGED_GUIDANCE, REPAIR_HELD_GUIDANCE, REPAIR_HELD_WORDS, REPAIR_STOPPED_GUIDANCE, REPAIR_STOPPED_WORDS, SAYS_WHAT_TO_DO, SITE_ADDRESS_GUIDANCE, VALUE_NOT_TAKEN_GUIDANCE, writeMarkGuidance, GROUP_VAR_WORDS, configGuidanceFor, GROUP_VAR_GUIDANCE, CONFIG_GUIDANCE, TOTP_REFUSED_WORDS, TOTP_REFUSED_GUIDANCE } from '../nodes/Playwright/errors.js';
import { runnerAppNotAllowed, secretAppNotListed, secretHostNotListed } from '../../engine/src/messages.js';
import { SITE_LOGIN_PASSWORD_CHANGED, siteLoginLockedOut, siteLoginLockedOutAfterCode } from '../nodes/Playwright/execute.js';
import { COMPILERS, quickFieldNames, type QuickOp } from '../nodes/Playwright/operations/quick.js';
import { executeRunSteps, STEPS_EMPTY_NEEDS_REPAIR } from '../nodes/Playwright/operations/runSteps.js';
import { readRunStepsParams } from '../nodes/Playwright/operations/runStepsParams.js';
import { DISPATCH, Playwright } from '../nodes/Playwright/Playwright.node.js';
import { repairHeld } from '../nodes/Playwright/repair-stop.js';
import { fakeEngine } from './fake-engine.js';
import { harness } from './harness.js';
import { runParameters } from './n8n-harness.js';

const node = new Playwright();
const d = node.description;
const AI_REPAIR_EXPRESSION = "={{ $('Get pending').all().filter(i => i.json.hash && DateTime.fromISO(i.json.expiresAt) > $now).length === 0 }}";
const MAIN = { type: 'main', displayName: '' };
const MODEL = { type: 'ai_languageModel', displayName: 'Model', maxConnections: 1, required: false };
const DATA = { type: 'main', displayName: 'Data' };
const REPAIRED = { type: 'main', displayName: 'Repaired Steps' };
/** [operation, raw AI Repair value, has the Model input and the Repaired Steps output] */
const CASES: [unknown, unknown, boolean][] = [
  ['runSteps', true, true], ['runSteps', AI_REPAIR_EXPRESSION, true], ['runSteps', '={{ false }}', true],
  ['runSteps', false, false], ['runSteps', undefined, false], ['signSteps', true, false], [undefined, true, false],
];
/** The expert operations, after the quick ones: Run Steps, Sign Steps, then Import Steps. */
const EXPERT = ['runSteps', 'signSteps', 'importSteps'];
/** List Machines, the work queue operations and List Review Items close the menu: they talk only to their service, open no browser and have no Options. */
const LAST = RPA_CONTROL_OPERATIONS;
const SPEC_OPERATIONS = [
  { value: 'screenshot', action: 'Take a screenshot of a page' },
  { value: 'getPage', action: 'Get the text, HTML or title of a page' },
  { value: 'pdf', action: 'Save a page as PDF' },
  { value: 'extract', action: 'Extract a table or list from a page' },
  { value: 'fillForm', action: 'Fill in and submit a form' },
  { value: 'download', action: 'Download a file from a page' },
  { value: 'runSteps', action: 'Run a list of browser or desktop steps' },
  { value: 'signSteps', action: 'Sign a repaired step list' },
  { value: 'importSteps', action: 'Import steps from a recording, code or a UiPath bot' },
  { value: 'listMachines', action: 'List the Windows machines of RPA Control' },
  { value: 'addQueueItems', action: 'Add items to a work queue' },
  { value: 'getNextQueueItem', action: 'Claim the next items of a work queue' },
  { value: 'completeQueueItem', action: 'Complete a claimed queue item' },
  { value: 'getQueueItem', action: 'Get a queue item as it is now' },
  { value: 'extendQueueItem', action: 'Extend the lock of a claimed queue item' },
  { value: 'deferQueueItem', action: 'Give a claimed queue item back until a later time' },
  { value: 'listReviewItems', action: 'List the work queue items waiting for a person' },
];
const operationValues = (OPERATIONS.options as INodePropertyOptions[]).map((o) => String(o.value));
const optionEntries = (d.properties.find((p) => p.name === 'options')?.options ?? []) as INodeProperties[];
const option = (name: string): INodeProperties => {
  const o = optionEntries.find((x) => x.name === name);
  if (!o) throw new Error(`no option "${name}"`);
  return o;
};
const body = (expression: string): string => {
  expect(expression.startsWith('={{') && expression.endsWith('}}')).toBe(true);
  return expression.slice(3, -2);
};

/** Every UI string of a property tree: names, labels, descriptions, hints, placeholders, actions, option names. */
function uiTexts(items: readonly unknown[]): string[] {
  const out: string[] = [];
  const visit = (item: unknown): void => {
    if (typeof item !== 'object' || item === null) return;
    const o = item as Record<string, unknown>;
    for (const key of ['displayName', 'name', 'description', 'hint', 'placeholder', 'action']) if (typeof o[key] === 'string') out.push(o[key] as string);
    for (const key of ['options', 'values']) if (Array.isArray(o[key])) (o[key] as unknown[]).forEach(visit);
  };
  items.forEach(visit);
  return out;
}

/** n8n's own connection logic: a Workflow holding one RPA node, as the editor and the executor build it. */
function n8nConnections(parameters: INodeParameters, type: INodeType = node): { inputs: string[]; outputs: string[] } {
  const d = type.description;
  const nodeTypes = { getByName: () => type, getByNameAndVersion: () => type, getKnownTypes: () => ({}) } as unknown as INodeTypes;
  const workflow = new Workflow({
    nodes: [{ id: 'n1', name: 'Run steps', type: 'n8n-nodes-rpa.playwright', typeVersion: NODE_VERSION, position: [0, 0], parameters, onError: 'continueErrorOutput' }],
    connections: {}, active: false, nodeTypes,
  });
  const loaded = workflow.getNode('Run steps');
  if (!loaded) throw new Error('n8n did not load the node');
  return {
    inputs: NodeHelpers.getNodeInputs(workflow, loaded, d).map((c) => (typeof c === 'string' ? c : c.type)),
    outputs: NodeHelpers.getNodeOutputs(workflow, loaded, d).map((c) => (typeof c === 'string' ? c : String(c.displayName))),
  };
}

describe('operations', () => {
  it('lists the operations in menu order with their action texts; Run Steps, Sign Steps and Import Steps start with "Advanced:"', () => {
    expect(d.properties[0]).toBe(OPERATIONS);
    expect(OPERATIONS).toMatchObject({ displayName: 'Operation', name: 'operation', type: 'options', noDataExpression: true });
    expect(operationValues).toEqual(SPEC_OPERATIONS.map((s) => s.value).filter((v) => operationValues.includes(v)));
    expect(operationValues.slice(-(EXPERT.length + LAST.length))).toEqual([...EXPERT, ...LAST]);
    for (const o of OPERATIONS.options as INodePropertyOptions[]) {
      expect(o.action).toBe(SPEC_OPERATIONS.find((s) => s.value === o.value)?.action);
      if (EXPERT.includes(String(o.value))) expect(o.description).toMatch(/^Advanced: /);
    }
  });
  it('names the operation in the subtitle', () => {
    const subtitle = (operation: string) => new Function('$parameter', `return (${body(SUBTITLE)});`)({ operation }) as unknown;
    expect(subtitle('runSteps')).toBe('Run Steps');
    expect(subtitle('signSteps')).toBe('Sign Steps');
    expect(subtitle('importSteps')).toBe('Import Steps');
  });
  it('shows every property and every option only for the operations it names', () => {
    // The version stamp (type hidden) is never shown, and is kept for every operation: it names none.
    for (const p of d.properties.filter((x) => x.name !== 'operation' && x.type !== 'hidden')) {
      const ops = p.displayOptions?.show?.operation;
      expect(Array.isArray(ops) && ops.length > 0, p.name).toBe(true);
      for (const op of ops ?? []) expect(operationValues).toContain(op);
    }
    // The queue fields are one definition each. The one exception: Item ID and Lock Token have a second definition for
    // Run Steps with Keep Queue Item Locked on, the same field but for where it shows, which never shows on a queue
    // operation. The queue operations' own comes first, so the workflow builders read it.
    const KEPT_FOR_RUN_STEPS = ['queueItemId', 'lockToken'];
    for (const p of queueProperties) {
      const defs = d.properties.filter((x) => x.name === p.name);
      if (!KEPT_FOR_RUN_STEPS.includes(p.name)) {
        expect(defs, p.name).toHaveLength(1);
        continue;
      }
      expect(defs, p.name).toHaveLength(2);
      expect(defs[0], p.name).toEqual(p);
      expect({ ...defs[1], displayOptions: undefined }, p.name).toEqual({ ...p, displayOptions: undefined });
      expect(defs[1].displayOptions, p.name).toEqual({ show: { operation: ['runSteps'], keepQueueItemLocked: [true] } });
      for (const op of QUEUE_SERVICE_OPERATIONS) expect(NodeHelpers.displayParameter({ operation: op, keepQueueItemLocked: true }, defs[1], null, d), `${p.name} on ${op}`).toBe(false);
    }
    for (const o of optionEntries) {
      const ops = o.displayOptions?.show?.['/operation'];
      expect(Array.isArray(ops) && ops.length > 0, o.name).toBe(true);
      for (const op of ops ?? []) expect(operationValues).toContain(op);
    }
  });
});

describe('Run Steps and Sign Steps fields', () => {
  const field = (name: string) => {
    const p = d.properties.find((x) => x.name === name);
    if (!p) throw new Error(`no property "${name}"`);
    return p;
  };
  it('Run Steps shows Steps, Start URL, Require Signed Steps and AI Repair, and Signature and Approved By on the Settings tab; Goal only with AI Repair on', () => {
    // As n8n shows a Run Steps node with nothing else set: the Parameters tab, then the Settings tab.
    const shown = (settings: boolean) => {
      const nodeTypes = { getByName: () => node, getByNameAndVersion: () => node, getKnownTypes: () => ({}) } as unknown as INodeTypes;
      const n = { id: 'n1', name: 'RPA', type: 'n8n-nodes-rpa.playwright', typeVersion: NODE_VERSION, position: [0, 0] as [number, number], parameters: { operation: 'runSteps' } };
      const loaded = new Workflow({ nodes: [n], connections: {}, active: false, nodeTypes }).getNode('RPA')!;
      return d.properties
        .filter((p) => p.name !== 'operation' && p.type !== 'notice' && p.type !== 'hidden' && !!p.isNodeSetting === settings)
        .filter((p) => NodeHelpers.displayParameter(loaded.parameters, p, loaded, d))
        .filter((p) => !p.displayOptions?.show?.aiRepair)
        .map((p) => p.name);
    };
    expect(shown(false)).toEqual(['runsOn', 'stepsFrom', 'steps', 'startUrl', 'requireSignedSteps', 'aiRepair', 'keepQueueItemLocked', 'shareAcrossWorkers', 'options']);
    // Signature and Approved By, which the import sets, are on the node's Settings tab: one definition each.
    expect(shown(true)).toEqual(['signature', 'approvedBy']);
    for (const name of ['signature', 'approvedBy']) {
      const defs = d.properties.filter((p) => p.name === name);
      expect(defs, name).toHaveLength(1);
      expect(defs[0], name).toMatchObject({ type: 'string', default: '', isNodeSetting: true });
      expect(defs[0].displayOptions, name).toEqual({ show: { operation: ['runSteps'] }, hide: { stepsFrom: ['approved'] } });
    }
    expect(field('signature').displayName).toBe('Signature');
    expect(field('approvedBy').displayName).toBe('Approved By');
    expect(field('requireSignedSteps')).toMatchObject({ displayName: 'Require Signed Steps', type: 'boolean', default: true, noDataExpression: true });
    expect(field('aiRepair')).toMatchObject({ displayName: 'AI Repair', type: 'boolean', default: false });
    expect(field('goal').displayOptions?.show).toEqual({ operation: ['runSteps'], aiRepair: [true] });
    expect(field('unsignedNotice')).toMatchObject({ type: 'notice', displayName: UNSIGNED_NOTICE, displayOptions: { show: { operation: ['runSteps'], requireSignedSteps: [false] }, hide: { stepsFrom: ['approved'] } } });
    expect(UNSIGNED_NOTICE).toBe('Unsigned steps run as written. Only turn this off for steps you typed here.');
    expect(field('steps')).toMatchObject({ displayName: 'Steps (JSON)', type: 'json', default: '' });
  });
  it('Steps From and Desktop Connection are two definitions each, split by Runs On A Windows desktop app; Share Login Breaker Across Workers two, split by Browser and desktop apps', () => {
    const defs = (name: string) => d.properties.filter((p) => p.name === name);
    // The first everywhere else the field shows, the second only on A Windows desktop app; the rest is the same.
    const [from, fromDesktop] = defs('stepsFrom');
    expect(defs('stepsFrom')).toHaveLength(2);
    expect(from.displayOptions).toEqual({ show: { operation: ['runSteps'] }, hide: { runsOn: ['desktop'] } });
    expect(fromDesktop.displayOptions).toEqual({ show: { operation: ['runSteps'], runsOn: ['desktop'] } });
    expect({ ...fromDesktop, displayOptions: undefined }).toEqual({ ...from, displayOptions: undefined });
    // Desktop Connection: A browser hides the first already; the second drops that hide, which can no longer match.
    const [connection, connectionDesktop] = defs('desktopConnection');
    expect(defs('desktopConnection')).toHaveLength(2);
    expect(connection.displayOptions).toEqual({ show: { operation: ['runSteps'] }, hide: { runsOn: ['browser', 'desktop'] } });
    expect(connectionDesktop.displayOptions).toEqual({ show: { operation: ['runSteps'], runsOn: ['desktop'] } });
    expect({ ...connectionDesktop, displayOptions: undefined }).toEqual({ ...connection, displayOptions: undefined });
    // Share Login Breaker Across Workers: A Windows desktop app hides both.
    expect(SHARE_ACROSS_WORKERS_PROPERTY).toMatchObject({ name: 'shareAcrossWorkers', type: 'boolean', default: false, noDataExpression: true });
    expect(SHARE_ACROSS_WORKERS_PROPERTY.displayOptions).toEqual({ show: { operation: ['runSteps', 'importSteps'] }, hide: { runsOn: ['desktop'] } });
    expect(defs('shareAcrossWorkers')).toEqual(definedTwice(SHARE_ACROSS_WORKERS_PROPERTY, 'runsOn', ['browserAndDesktop']));
    expect(defs('shareAcrossWorkers').map((p) => p.displayOptions)).toEqual([
      { show: { operation: ['runSteps', 'importSteps'] }, hide: { runsOn: ['desktop', 'browserAndDesktop'] } },
      { show: { operation: ['runSteps', 'importSteps'], runsOn: ['browserAndDesktop'] } },
    ]);
  });
  it('Import Steps hides Start URL, AI Repair, Goal and ID Pattern for an RPA Recording only', () => {
    const field = (name: string) => {
      const p = d.properties.find((x) => x.name === name && x.displayOptions?.show?.operation?.includes('importSteps'));
      if (!p) throw new Error(`no Import Steps property "${name}"`);
      return p;
    };
    const importOnly = { show: { operation: ['importSteps'] } };
    const notRecording = { show: { operation: ['importSteps'] }, hide: { source: ['recording'] } };
    expect(field('startUrl').displayOptions).toEqual(notRecording);
    expect(field('aiRepair').displayOptions).toEqual(notRecording);
    expect(field('idPattern').displayOptions).toEqual(notRecording);
    expect(field('goal').displayOptions).toEqual({ show: { operation: ['importSteps'], aiRepair: [true] }, hide: { source: ['recording'] } });
    // What every other field of the operation shows is as before: the source, the name and the notice for all sources.
    expect(field('source').displayOptions).toEqual(importOnly);
    expect(field('stepsName').displayOptions).toEqual(importOnly);
  });
  it('Expected File shows only with AI Repair, not for A Windows desktop app, and lists the six file types', () => {
    const f = field('expectedFile');
    expect(f).toMatchObject({ displayName: 'Expected File (First Version)', type: 'fixedCollection' });
    expect(f.displayOptions).toEqual({ show: { operation: ['runSteps'], aiRepair: [true] }, hide: { runsOn: ['desktop'] } });
    const values = (f.options as { name: string; values: INodeProperties[] }[])[0].values;
    expect(values.map((v) => v.displayName)).toEqual(['File Type', 'File Name Pattern (Regex)', 'Minimum Size (Bytes)', 'Required Columns', 'Minimum Rows']);
    expect((values[0].options as INodePropertyOptions[]).map((o) => o.name)).toEqual(['CSV', 'Excel (XLSX)', 'PDF', 'Text', 'JSON', 'ZIP']);
    expect(f.description).toBe('Used when AI repair builds the first version of steps that download a file. Steps that already exist carry their own checks on the download step (check).');
  });
  it('the Steps placeholder is a valid 3-step document', () => {
    expect(field('steps').placeholder).toBe(STEPS_PLACEHOLDER);
    expect(parseScript(JSON.parse(STEPS_PLACEHOLDER)).steps).toHaveLength(3);
  });
  it('Sign Steps shows Approved (hint "Off records a rejection"), Approver, Approval Form Page, Approved By, Approver Allowlist, Write Steps, Optional Groups, Allowed Requests, AI Repair, Pictures, Check Only and Re-Sign a 0.2 Approval', () => {
    const sign = d.properties.filter((p) => p.displayOptions?.show?.operation?.includes('signSteps') && p.name !== 'options').map((p) => p.name);
    expect(sign).toEqual([
      'signInputNotice', 'approved', 'approverFrom', 'approvalFormPage', 'approverId', 'approverAllowlist', 'writeSteps', 'optionalGroups', 'allowedRequests', 'aiRepairAllowed', 'picturesAllowed', 'checkOnly', 'resignHmac',
    ]);
    // The approver's AI choices from the review page, signed in a key-pair approval: AI repair on and pictures off unless chosen.
    expect(field('aiRepairAllowed')).toMatchObject({ displayName: 'AI Repair', type: 'boolean', default: true });
    // Every approval is a key-pair approval, so no hint says which ones carry the choice.
    expect(field('aiRepairAllowed').hint).toBeUndefined();
    expect(field('picturesAllowed')).toMatchObject({ displayName: 'Pictures', type: 'boolean', default: false });
    expect(field('picturesAllowed').hint).toBeUndefined();
    // Check Only hides nothing: the template sets it with an expression, and n8n drops a field an expression's value hides.
    expect(field('checkOnly')).toMatchObject({ displayName: 'Check Only', type: 'boolean', default: false, hint: 'On signs and records nothing', displayOptions: { show: { operation: ['signSteps'] } } });
    expect(d.properties.filter((p) => p.displayOptions?.show?.checkOnly !== undefined || p.displayOptions?.hide?.checkOnly !== undefined)).toEqual([]);
    // Re-signing an approval made on another n8n is a mode of signing, so it is set directly, as the allowlist is.
    expect(field('resignHmac')).toMatchObject({ displayName: 'Re-Sign an Approval', type: 'boolean', default: false, noDataExpression: true, displayOptions: { show: { operation: ['signSteps'] } } });
    // Approved By stays the default, so a node saved before the choice existed keeps working as it did.
    expect(field('approverFrom')).toMatchObject({ displayName: 'Approver', type: 'options', default: 'approvedBy' });
    expect((field('approverFrom').options as { value: string }[]).map((o) => o.value)).toEqual(['approvedBy', 'formSignIn']);
    // Which page is the approval is security configuration: a literal, as the allowlist.
    expect(field('approvalFormPage')).toMatchObject({ displayName: 'Approval Form Page', type: 'string', default: 'Review and approve', noDataExpression: true });
    expect(field('writeSteps')).toMatchObject({ displayName: 'Write Steps', type: 'string', default: '', placeholder: '7, 9', hint: 'Desktop steps only. Leave empty when no step saves, posts or submits.' });
    expect(field('approved')).toMatchObject({ displayName: 'Approved', type: 'boolean', default: false, hint: 'Off records a rejection' });
    expect(field('approverId').displayName).toBe('Approved By');
    // Optional in the editor: with one address on the allowlist, an empty Approved By is that address (signSteps.ts).
    expect(field('approverId').required).not.toBe(true);
    expect(field('approverId').description).toBe(
      'Who decided: an address on the Approver Allowlist. Leave it empty when the allowlist holds one address: that address is recorded. With more than one, it is required. Not used when Approver is who signed in to n8n.',
    );
    expect(field('approverAllowlist').displayName).toBe('Approver Allowlist');
  });
  it('declares the Run Steps and Sign Steps options with their names, operations and limits', () => {
    // Filtered to the entries shown for Run Steps or Sign Steps, so the quick-operation options do not change this list.
    const forRunOrSign = optionEntries.filter((o) => (o.displayOptions?.show?.['/operation'] ?? []).some((op) => op === 'runSteps' || op === 'signSteps'));
    expect(forRunOrSign.map((o) => o.name)).toEqual([
      'timeout', 'maxSeconds', 'waitForSession', 'viewport', 'allowedHosts', 'allowPrivateNetwork', 'idPattern', 'totalPattern', 'requiredFields', 'emptyPattern',
      'variables', 'name', 'expectedVersion', 'allowUnsignedWrites', 'deliverUnconfirmed', 'maxActions', 'maxTokens', 'showModelScreenshots', 'repairResetKey', 'codeWorkflowId', 'codeTimeout', 'breakerResetKey',
      'saveTrace', 'maxItems',
    ]);
    for (const name of ['deliverUnconfirmed', 'maxActions', 'maxTokens', 'repairResetKey']) expect(option(name).displayOptions?.show).toEqual({ '/operation': ['runSteps'], '/aiRepair': [true] });
    expect(option('maxItems').displayOptions?.show).toEqual({ '/operation': ALL_OPERATIONS }); // every operation, quick ones included
    expect(option('timeout')).toMatchObject({ displayName: 'Timeout (Seconds)', default: 30 });
    expect(option('maxSeconds')).toMatchObject({ default: 180, typeOptions: { minValue: 10, maxValue: 600 } });
    expect(option('waitForSession')).toMatchObject({
      displayName: 'Wait for a Free Browser Session (Seconds)', type: 'number', default: 300, typeOptions: { minValue: 0, maxValue: 600, numberPrecision: 0 },
    });
    expect(option('waitForSession').description).toBe(
      "How long the run waits when every session of the browser service is in use, at most 600 seconds. 0 means one try and no waiting. If none is free by then, nothing runs and the item fails with no_free_session. Max Seconds starts once the run has a session. Work that arrives in bursts, or more work than the bots can take at once, belongs in a work queue: a waiting run holds an n8n execution and the caller's connection.",
    );
    expect(option('viewport')).toMatchObject({ type: 'fixedCollection', default: { size: { width: 1280, height: 800 } } });
    expect(option('allowedHosts').displayName).toBe('Also Allow These Sites');
    expect(option('totalPattern').displayName).toBe('Stated Total Pattern (Regex)');
    expect(option('emptyPattern').displayName).toBe('Text That Means No Results (Regex)');
    expect(option('variables').hint).toBe('Not n8n expressions; {{var.name}} is replaced inside steps.');
    expect(option('maxActions')).toMatchObject({ default: 40, typeOptions: { minValue: 1, maxValue: 200 } });
    expect(option('maxTokens')).toMatchObject({ default: 200000, typeOptions: { minValue: 1000, maxValue: 1000000 } });
    expect(option('repairResetKey')).toMatchObject({ displayName: 'AI Repair Reset Key', type: 'string', default: '', noDataExpression: true });
    // Desktop AI repair only (hidden when the node runs browser steps only), on by default, typed.
    expect(option('showModelScreenshots')).toMatchObject({ displayName: 'Show the Model Screenshots', type: 'boolean', default: false, noDataExpression: true });
    expect(option('showModelScreenshots').displayOptions).toEqual({ show: { '/operation': ['runSteps'], '/aiRepair': [true] }, hide: { '/runsOn': ['browser'] } });
    expect(option('showModelScreenshots').description).toContain('Must be set directly, not with an expression.');
    expect(option('saveTrace')).toMatchObject({ displayName: 'Debug Trace', default: 'onFailure' });
    expect(option('maxItems')).toMatchObject({ default: 100, typeOptions: { minValue: 1 } });
  });
  it('Wait for a Free Browser Session shows for Run Steps with browser steps and for the quick operations, never for desktop steps, Import Steps or Sign Steps', () => {
    const entry = option('waitForSession');
    const shown = (root: INodeParameters) => NodeHelpers.displayParameter({}, entry, { typeVersion: NODE_VERSION }, d, root);
    for (const op of [...QUICK_OPERATIONS, 'runSteps']) expect(shown({ operation: op }), op).toBe(true);
    expect(shown({ operation: 'runSteps', runsOn: 'browser' })).toBe(true);
    expect(shown({ operation: 'runSteps', runsOn: 'browserAndDesktop' })).toBe(true);
    expect(shown({ operation: 'runSteps', runsOn: 'desktop' })).toBe(false);
    // Import Steps keeps the engine's 60 s: a person waits at its form.
    for (const op of ['importSteps', 'signSteps']) expect(shown({ operation: op, runsOn: 'browser' }), op).toBe(false);
  });
  it('on desktop, a Run Steps node offers exactly the options a desktop run reads; every other Runs On offers what it did, and Import Steps what it passes on', () => {
    // As n8n shows the Options of a stored node: by its parameters as a run sees them (defaults filled in).
    // An option of two entries (one for Run Steps, one for Import Steps) is offered once: the two never show together.
    const offered = (parameters: INodeParameters): string[] => {
      const stored: INode = { id: 'n1', name: 'RPA', type: 'n8n-nodes-rpa.playwright', typeVersion: NODE_VERSION, position: [0, 0], parameters: { operation: 'runSteps', ...parameters } };
      const root = runParameters(stored);
      const names = optionEntries.filter((o) => NodeHelpers.displayParameter({}, o, stored, d, root)).map((o) => o.name);
      expect(names, 'each option once').toEqual([...new Set(names)]);
      return names;
    };
    const DESKTOP = ['timeout', 'maxSeconds', 'variables', 'name', 'expectedVersion', 'allowUnsignedWrites', 'maxItems'];
    const DESKTOP_AI_REPAIR = ['timeout', 'maxSeconds', 'variables', 'name', 'expectedVersion', 'allowUnsignedWrites', 'maxActions', 'maxTokens', 'showModelScreenshots', 'repairResetKey', 'maxItems'];
    const IMPORT = [
      'timeout', 'maxSeconds', 'viewport', 'allowedHosts', 'allowPrivateNetwork', 'variables', 'codeWorkflowId', 'codeTimeout', 'approvedStepsWorkflowId', 'version', 'tryOnly', 'signInsPerHour',
      'approvedBeforeHandOver', 'importFormName', 'importFormAddress', 'handOverAccounts', 'handOverPool', 'breakerResetKey', 'saveTrace', 'maxItems',
    ];
    const EVERY = [
      'timeout', 'maxSeconds', 'waitForSession', 'viewport', 'allowedHosts', 'allowPrivateNetwork', 'idPattern', 'totalPattern', 'requiredFields', 'emptyPattern',
      'variables', 'name', 'expectedVersion', 'allowUnsignedWrites', 'deliverUnconfirmed', 'maxActions', 'maxTokens', 'showModelScreenshots', 'repairResetKey', 'codeWorkflowId', 'codeTimeout', 'breakerResetKey',
      'saveTrace', 'maxItems',
    ];
    expect(offered({ runsOn: 'desktop' })).toEqual(DESKTOP);
    expect(offered({ runsOn: 'desktop', aiRepair: true })).toEqual(DESKTOP_AI_REPAIR);
    // Steps From → An Approved Bot also hides Name, Expected Version and Allow Unsigned Writes.
    expect(offered({ runsOn: 'desktop', stepsFrom: 'approved' })).toEqual(['timeout', 'maxSeconds', 'variables', 'maxItems']);
    expect(offered({ runsOn: 'browserAndDesktop', aiRepair: true })).toEqual(EVERY);
    // Runs On set by an expression (only a hand-written file holds one) hides nothing, as for the credential slots.
    expect(offered({ runsOn: '={{ "desktop" }}', aiRepair: true })).toEqual(EVERY);
    // A browser: everything but the desktop repair's screenshots.
    expect(offered({ runsOn: 'browser', aiRepair: true })).toEqual(EVERY.filter((n) => n !== 'showModelScreenshots'));
    // Import Steps shares Runs On: on desktop it never adopts nor tries a step list (no browser, no Site Login) and writes
    // none of Viewport, Login Breaker Reset Key and Debug Trace into the workflow file, so they go there too. Also Allow
    // These Sites, Allow Private Network, One-Time Code Workflow and Code Timeout stay: a desktop import writes them into
    // the workflow file's browser Run steps.
    expect(offered({ operation: 'importSteps', runsOn: 'browserAndDesktop' })).toEqual(IMPORT);
    expect(offered({ operation: 'importSteps', runsOn: 'desktop' })).toEqual(IMPORT.filter((n) => !['viewport', 'breakerResetKey', 'saveTrace'].includes(n)));
    // Without Runs On: A browser.
    expect(offered({ aiRepair: true })).toEqual(EVERY.filter((n) => n !== 'showModelScreenshots'));
    // The quick operations have no Runs On: a value left in a hand-written file hides none of theirs.
    expect(offered({ operation: 'extract', runsOn: 'desktop' })).toEqual(offered({ operation: 'extract' }));
  });
  it("n8n keeps a saved Also Allow These Sites, Allow Private Network, One-Time Code Workflow and Code Timeout for a browser Run Steps node and for Import Steps, and leaves them out for a desktop Run Steps node", () => {
    const FOUR = { allowedHosts: 'cdn.example.com', allowPrivateNetwork: true, codeWorkflowId: { __rl: true, mode: 'id', value: 'wf-code-1' }, codeTimeout: 45 };
    const saved = (operation: string, runsOn: string): INodeParameters => ({ operation, runsOn, options: { ...FOUR, maxSeconds: 90 } });
    // n8n's getNodeParameters as the Workflow constructor calls it before a run (defaults filled in), and as the editor
    // saves a node (without defaults): the Options it keeps.
    const kept = (parameters: INodeParameters, returnDefaults: boolean): INodeParameters => {
      const n: INode = { id: 'n1', name: 'RPA', type: 'n8n-nodes-rpa.playwright', typeVersion: NODE_VERSION, position: [0, 0], parameters };
      return NodeHelpers.getNodeParameters(d.properties, parameters, returnDefaults, false, n, d)!.options as INodeParameters;
    };
    for (const returnDefaults of [true, false]) {
      const at = returnDefaults ? 'run' : 'save';
      for (const [operation, runsOn] of [['runSteps', 'browser'], ['runSteps', 'browserAndDesktop'], ['importSteps', 'desktop'], ['importSteps', 'browser'], ['importSteps', 'browserAndDesktop']]) {
        expect(kept(saved(operation, runsOn), returnDefaults), `${operation} ${runsOn}, ${at}`).toEqual({ ...FOUR, maxSeconds: 90 });
      }
      // A desktop Run Steps node: the four are left out, the options a desktop run reads stay.
      expect(kept(saved('runSteps', 'desktop'), returnDefaults), at).toEqual({ maxSeconds: 90 });
      // Runs On set by an expression hides nothing.
      expect(kept(saved('runSteps', '={{ "desktop" }}'), returnDefaults), at).toEqual({ ...FOUR, maxSeconds: 90 });
    }
  });
  it('ID Pattern carries its description text verbatim', () => {
    expect(option('idPattern')).toBe(ID_PATTERN_OPTION);
    expect(ID_PATTERN_OPTION).toMatchObject({
      displayName: 'ID Pattern (Regex)', name: 'idPattern', type: 'string', default: '', placeholder: 'INV-\\d{4}',
      description: 'Optional. A regular expression that matches the ID every record has, such as INV-\\d{4} for INV-0417. When set, the node keeps only rows whose ID matches, and removes duplicates by ID. To check the count against a total the page states, set Stated Total Pattern. Leave empty to return everything found. Required for AI repair.',
      hint: 'Not sure? Paste one real ID into regex101.com and describe its shape: digits \\d, letters [A-Z], repeats {4}.',
    });
  });
  it('marks every literal-only parameter noDataExpression (Require Signed Steps, Approver Allowlist, Allow Private Network, Allow Unsigned Writes, Deliver Unconfirmed Rows, Login Breaker Reset Key, One-Time Code Workflow)', () => {
    expect(field('requireSignedSteps').noDataExpression).toBe(true);
    expect(field('approverAllowlist').noDataExpression).toBe(true); // literal-only at run time too (signSteps.ts literalRaw)
    for (const name of ['allowPrivateNetwork', 'allowUnsignedWrites', 'deliverUnconfirmed', 'breakerResetKey', 'codeWorkflowId']) expect(option(name).noDataExpression, name).toBe(true);
    expect(option('breakerResetKey').description).toMatch(/not an expression/);
  });
  it('Import Steps names RPA: Approved steps for the workflow it writes in one option, the same selector as One-Time Code Workflow', () => {
    expect(option('approvedStepsWorkflowId')).toMatchObject({
      displayName: 'Approved Steps Workflow', type: 'workflowSelector', default: '', noDataExpression: true, displayOptions: { show: { '/operation': ['importSteps'] } },
    });
    expect(option('approvedStepsWorkflowId').description).toBe(
      'The workflow RPA: Approved steps, which returns the approved version of a bot. The workflow Import Steps writes calls it to get the steps it runs, instead of reading the steps table itself, so that it can run in another project than the approvals. The setup command sets it. Empty: the written workflow names it on each node that calls it, to be picked there. Must be set directly, not with an expression.',
    );
    // It sits after the One-Time Code Workflow and its timeout, the other workflow Import Steps hands on.
    const names = optionEntries.map((o) => o.name);
    expect(names.indexOf('approvedStepsWorkflowId')).toBe(names.lastIndexOf('codeTimeout') + 1);
  });
  it('the options a new user sets say the common case first: Start URL, Variables, Login Breaker Reset Key', () => {
    expect(field('startUrl').description).toBe(
      "Browser steps only: where the run starts when the steps do not say, and the site it may visit. Required without a Site Login; with one, it must be one of the credential's Sites the Browser May Open.",
    );
    expect(option('variables').description).toBe(
      'Values for {{var.name}} in the steps. In Run Steps, a password or another secret goes in an RPA Secret Variables credential instead: a value here is masked only where a secret fill or a desktop step types it.',
    );
    expect(option('breakerResetKey').description).toBe(
      "With a Site Login, a failed login stops further logins until its username, password or TOTP Secret is changed, which gets one try. If the login was right, or the account is unlocked now, change this value (for example to today's date) to allow the next login. Type it, not an expression: a login that fails stays blocked for the rest of the execution.",
    );
  });
  it('Allow Unsigned Writes says what it hands over', () => {
    expect(option('allowUnsignedWrites').description).toBe(
      'Whether unsigned steps may sign in, submit a form or download through a form. With this on, whoever can set the steps drives the Site Login and, on a login page that copies typed values into the page, can read its password out through step outcomes. Turn it on only when everyone who can set the steps is trusted with that credential. Must be set directly, not with an expression.',
    );
  });
  it('the option shapes are the ones readRunStepsParams reads (if this fails, align operations/runSteps.ts with the description)', () => {
    const params = {
      operation: 'runSteps', steps: '[{"intent":"Open the page","goto":"https://example.com/"}]', startUrl: 'https://example.com/', requireSignedSteps: false,
      signature: '', approvedBy: '', aiRepair: true, goal: 'Read the table',
      options: {
        timeout: 20, maxSeconds: 120, viewport: { size: { width: 1024, height: 700 } }, allowedHosts: 'cdn.example.com, img.example.com', allowPrivateNetwork: true,
        idPattern: 'INV-\\d{4}', totalPattern: '(\\d+) results', requiredFields: 'title, date', emptyPattern: 'No results found',
        variables: { values: [{ name: 'from', value: '2026-01-01' }] }, name: 'invoices', expectedVersion: '3', allowUnsignedWrites: true, deliverUnconfirmed: true,
        maxActions: 50, maxTokens: 300000, codeWorkflowId: 'wf-code-1', codeTimeout: 60, breakerResetKey: '2026-10-06', saveTrace: 'always', maxItems: 5,
      },
    };
    const p = readRunStepsParams(harness({ params, rawParameters: params }), 0);
    expect(p.steps).toEqual({ kind: 'steps', raw: [{ intent: 'Open the page', goto: 'https://example.com/' }] });
    expect(p).toMatchObject({
      startUrl: 'https://example.com/', requireSignedSteps: false, aiRepair: true, goal: 'Read the table', vars: { from: '2026-01-01' }, name: 'invoices',
      expectedVersion: 3, allowUnsignedWrites: true, deliverUnconfirmed: true, maxActions: 50, maxTokens: 300000, breakerResetKey: '2026-10-06',
      codeWorkflowId: 'wf-code-1', codeTimeoutMs: 60000,
      output: { idPattern: 'INV-\\d{4}', totalPattern: '(\\d+) results', requiredFields: ['title', 'date'], emptyPattern: 'No results found' },
      common: {
        timeoutMs: 20000, maxSeconds: 120, viewport: { width: 1024, height: 700 }, allowedHosts: ['cdn.example.com', 'img.example.com'],
        allowPrivateNetwork: true, saveTrace: 'always',
      },
    });
  });
});

describe('dynamic inputs and outputs', () => {
  it.each(CASES)('operation %s, AI Repair %s → Model input and Repaired Steps output: %s', (operation, aiRepair, extra) => {
    expect(nodeInputs(operation, aiRepair)).toEqual(extra ? [MAIN, MODEL] : [MAIN]);
    expect(nodeOutputs(operation, aiRepair)).toEqual(extra ? [DATA, REPAIRED] : [DATA]);
  });
  it('the inputs and outputs expressions evaluate to exactly what the pure functions return', () => {
    const evaluate = (expression: string, raw: Record<string, unknown>) => new Function('$rawParameter', `return (${body(expression)});`)(raw) as unknown;
    for (const [operation, aiRepair] of CASES) {
      expect(evaluate(INPUTS_EXPRESSION, { operation, aiRepair })).toEqual(nodeInputs(operation, aiRepair));
      expect(evaluate(OUTPUTS_EXPRESSION, { operation, aiRepair })).toEqual(nodeOutputs(operation, aiRepair));
    }
  });
  it('reads the raw parameters, so an expression-valued AI Repair is never resolved to decide the connections', () => {
    for (const e of [INPUTS_EXPRESSION, OUTPUTS_EXPRESSION]) {
      expect(e).toContain('$rawParameter.operation, $rawParameter.aiRepair');
      expect(e).not.toContain('$parameter');
      expect(body(e)).not.toContain('}}'); // n8n's expression splitter must see one {{ … }}
    }
    expect(d.inputs).toBe(INPUTS_EXPRESSION);
    expect(d.outputs).toBe(OUTPUTS_EXPRESSION);
  });
  it("n8n computes the data feed's connections: Model input, then Data, Repaired Steps and the error output at index 2", () => {
    expect(n8nConnections({ operation: 'runSteps', aiRepair: AI_REPAIR_EXPRESSION })).toEqual({ inputs: ['main', 'ai_languageModel'], outputs: ['Data', 'Repaired Steps', 'Error'] });
    expect(n8nConnections({ operation: 'runSteps', aiRepair: true })).toEqual({ inputs: ['main', 'ai_languageModel'], outputs: ['Data', 'Repaired Steps', 'Error'] });
    expect(n8nConnections({ operation: 'runSteps', aiRepair: false })).toEqual({ inputs: ['main'], outputs: ['Success', 'Error'] });
    expect(n8nConnections({ operation: 'signSteps' })).toEqual({ inputs: ['main'], outputs: ['Success', 'Error'] });
  });
  it('n8n computes Import Steps\' connections: the Model input with AI Repair at its default (on), and always Data and Repaired Steps', () => {
    expect(n8nConnections({ operation: 'importSteps' })).toEqual({ inputs: ['main', 'ai_languageModel'], outputs: ['Data', 'Repaired Steps', 'Error'] });
    expect(n8nConnections({ operation: 'importSteps', aiRepair: false })).toEqual({ inputs: ['main'], outputs: ['Data', 'Repaired Steps', 'Error'] });
  });
  // n8n evaluates Function.prototype.toString() of the compiled functions, so the dist build (CommonJS, what n8n loads) is
  // checked too. `pnpm test` compiles dist first.
  const DIST_NODE = new URL('../dist/nodes/Playwright/Playwright.node.js', import.meta.url);
  it.skipIf(!existsSync(DIST_NODE))('the compiled node n8n loads gives the same connections', () => {
    const compiled = createRequire(import.meta.url)(DIST_NODE.pathname) as { Playwright: new () => INodeType };
    const built = new compiled.Playwright();
    expect(n8nConnections({ operation: 'runSteps', aiRepair: AI_REPAIR_EXPRESSION }, built)).toEqual({ inputs: ['main', 'ai_languageModel'], outputs: ['Data', 'Repaired Steps', 'Error'] });
    expect(n8nConnections({ operation: 'runSteps', aiRepair: false }, built)).toEqual({ inputs: ['main'], outputs: ['Success', 'Error'] });
  });
  it('at run time an expression-valued AI Repair always yields two output arrays, even when it resolves to false', async () => {
    const engine = fakeEngine(() => {
      throw new Error('no run may start: the steps are empty');
    });
    const params = (aiRepair: unknown) => ({
      operation: 'runSteps', steps: '', startUrl: 'https://example.com/', requireSignedSteps: false, aiRepair, goal: 'Read the table',
      options: { name: 'feed', idPattern: 'INV-\\d{4}' },
    });
    const credentials = { playwrightBrowserApi: { mode: 'local', headless: true } };
    const run = (resolved: unknown, raw: unknown) =>
      executeRunSteps(harness({ params: params(resolved), rawParameters: params(raw), credentials, continueOnFail: true }), engine);

    const resolvedFalse = await run(false, AI_REPAIR_EXPRESSION);
    expect(resolvedFalse).toHaveLength(2);
    expect(resolvedFalse[1]).toEqual([]);
    expect(JSON.stringify(resolvedFalse[0])).toContain(STEPS_EMPTY_NEEDS_REPAIR);

    const resolvedTrue = await run(true, AI_REPAIR_EXPRESSION); // no chat model connected
    expect(resolvedTrue).toHaveLength(2);
    expect(JSON.stringify(resolvedTrue[0])).toContain(NO_MODEL);

    expect(await run(false, false)).toHaveLength(1);
    expect(engine.calls).toEqual([]);
  });
});

describe('Desktop Connection: how desktop steps reach a Windows machine', () => {
  const field = (name: string) => {
    const p = d.properties.find((x) => x.name === name);
    if (!p) throw new Error(`no property "${name}"`);
    return p;
  };
  /** What n8n shows of a Run Steps node with these parameters (its defaults filled in): the Parameters tab and the slots. */
  const view = (parameters: INodeParameters) => {
    const nodeTypes = { getByName: () => node, getByNameAndVersion: () => node, getKnownTypes: () => ({}) } as unknown as INodeTypes;
    const n = { id: 'n1', name: 'RPA', type: 'n8n-nodes-rpa.playwright', typeVersion: NODE_VERSION, position: [0, 0] as [number, number], parameters: { operation: 'runSteps', ...parameters } };
    const loaded = new Workflow({ nodes: [n], connections: {}, active: false, nodeTypes }).getNode('RPA')!;
    return {
      fields: d.properties
        .filter((p) => p.name !== 'operation' && p.type !== 'notice' && p.type !== 'hidden' && !p.isNodeSetting)
        .filter((p) => NodeHelpers.displayParameter(loaded.parameters, p, loaded, d))
        .map((p) => p.name),
      slots: (d.credentials ?? []).filter((c) => NodeHelpers.displayParameter(loaded.parameters, c, loaded, d)).map((c) => String(c.displayName)),
    };
  };
  const CONTROL_FIELDS = ['controlTarget', 'pool', 'machine', 'waitForMachine'];

  it('Direct is the default and Through RPA Control the other choice, typed in, never an expression', () => {
    expect(field('desktopConnection')).toMatchObject({ displayName: 'Desktop Connection', type: 'options', default: 'direct', noDataExpression: true });
    expect((field('desktopConnection').options as INodePropertyOptions[]).map((o) => [o.name, o.value])).toEqual([['Direct', 'direct'], ['Through RPA Control', 'control']]);
  });

  it('Machine or Pool and the name are typed in; Wait for a Free Machine is 300 seconds unless set, at most 3,600, and says the wait and the run last 600 seconds at most', () => {
    expect(field('controlTarget')).toMatchObject({ displayName: 'Machine or Pool', type: 'options', default: 'pool', noDataExpression: true });
    expect((field('controlTarget').options as INodePropertyOptions[]).map((o) => [o.name, o.value])).toEqual([['A Pool', 'pool'], ['One Machine', 'machine']]);
    expect(field('pool')).toMatchObject({ displayName: 'Pool Name', type: 'string', default: '', required: true, noDataExpression: true });
    expect(field('machine')).toMatchObject({ displayName: 'Machine Name', type: 'string', default: '', required: true, noDataExpression: true });
    expect(field('waitForMachine')).toMatchObject({ displayName: 'Wait for a Free Machine (Seconds)', type: 'number', default: 300, typeOptions: { minValue: 0, maxValue: 3600, numberPrecision: 0 } });
    expect(field('waitForMachine').description).toBe(
      "How long the run waits when every machine it may use is busy. If none is free by then, nothing runs and the item fails with no_free_machine. The wait and the run together last at most 600 seconds, whatever this field says (it takes up to 3,600): the steps get Options → Max Seconds after the wait, or what is left of the 600 seconds when that is less. Work that arrives in bursts, or more work than the bots can take at once, belongs in a work queue: a waiting run holds an n8n execution and the caller's connection.",
    );
  });

  it('shows on Run Steps unless Runs On is A browser; Machine or Pool and the wait only Through RPA Control', () => {
    expect(view({ runsOn: 'browser' }).fields).not.toContain('desktopConnection');
    // Without Runs On: A browser.
    expect(view({}).fields).not.toContain('desktopConnection');
    expect(view({ runsOn: 'browserAndDesktop' }).fields.slice(0, 2)).toEqual(['runsOn', 'desktopConnection']);
    const direct = view({ runsOn: 'desktop' }).fields;
    expect(direct.slice(0, 2)).toEqual(['runsOn', 'desktopConnection']);
    expect(direct.filter((f) => CONTROL_FIELDS.includes(f))).toEqual([]);
    expect(view({ runsOn: 'desktop', desktopConnection: 'control' }).fields.slice(0, 5)).toEqual(['runsOn', 'desktopConnection', 'controlTarget', 'pool', 'waitForMachine']);
    expect(view({ runsOn: 'desktop', desktopConnection: 'control', controlTarget: 'machine' }).fields.slice(0, 5)).toEqual(['runsOn', 'desktopConnection', 'controlTarget', 'machine', 'waitForMachine']);
    // A browser hides the connection, and with it everything that hangs on it.
    expect(view({ runsOn: 'browser', desktopConnection: 'control' }).fields.filter((f) => f === 'desktopConnection' || CONTROL_FIELDS.includes(f))).toEqual([]);
  });

  it('Direct shows the RPA Desktop Runner slot, Through RPA Control the RPA Control slot', () => {
    expect(view({ runsOn: 'desktop' }).slots).toEqual(['RPA Step Signing', 'RPA Desktop Runner', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(view({ runsOn: 'desktop', desktopConnection: 'control' }).slots).toEqual(['RPA Step Signing', 'RPA Control', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(view({ runsOn: 'browserAndDesktop', desktopConnection: 'control' }).slots).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Control', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(view({ runsOn: 'browserAndDesktop' }).slots).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Desktop Runner', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(view({ runsOn: 'browserAndDesktop', shareAcrossWorkers: true }).slots).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Redis', 'RPA Desktop Runner', 'RPA Secret Variables', 'RPA Step Verification']);
    // Without Runs On: A browser, so neither desktop slot.
    expect(view({}).slots).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Secret Variables', 'RPA Step Verification']);
  });

  it('Keep Queue Item Locked, off unless set, shows Item ID, Lock Token and the RPA Queue slot on a browser and on a desktop run', () => {
    const keeps = d.properties.filter((p) => p.name === 'keepQueueItemLocked');
    expect(keeps).toHaveLength(2);
    for (const k of keeps) {
      expect(k).toMatchObject({ displayName: 'Keep Queue Item Locked', type: 'boolean', default: false, noDataExpression: true, description: KEEP_QUEUE_ITEM_LOCKED_DESCRIPTION, hint: KEEP_QUEUE_ITEM_LOCKED_HINT });
    }
    expect(KEEP_QUEUE_ITEM_LOCKED_DESCRIPTION).toBe(
      'Whether Run Steps keeps the claimed work queue item locked while it waits and runs, renewing a 2-minute lock every 40 seconds. If the n8n worker is lost, the item goes to review within about 2 minutes.',
    );
    for (const runsOn of [{}, { runsOn: 'desktop', desktopConnection: 'control' }, { runsOn: 'browserAndDesktop' }]) {
      const off = view(runsOn);
      expect(off.fields, JSON.stringify(runsOn)).toContain('keepQueueItemLocked');
      expect(off.fields.filter((f) => f === 'queueItemId' || f === 'lockToken')).toEqual([]);
      expect(off.slots).not.toContain('RPA Queue');
      const on = view({ ...runsOn, keepQueueItemLocked: true });
      expect(on.fields.filter((f) => f === 'queueItemId' || f === 'lockToken'), JSON.stringify(runsOn)).toEqual(['queueItemId', 'lockToken']);
      expect(on.slots, JSON.stringify(runsOn)).toContain('RPA Queue');
    }
    // Extend Queue Item Lock stays, and says that Run Steps does it by itself with the switch on.
    expect((OPERATIONS.options as INodePropertyOptions[]).find((o) => o.value === 'extendQueueItem')!.description).toBe(
      'Keep a claimed item locked for longer while its bot still runs. Run Steps does this by itself while it runs when Keep Queue Item Locked is on',
    );
    // The same Item ID and Lock Token as the queue operations: names and defaults.
    const second = (name: string) => d.properties.filter((p) => p.name === name).map((p) => [p.default, p.displayOptions]);
    expect(second('queueItemId').at(-1)).toEqual([ITEM_ID_DEFAULT, { show: { operation: ['runSteps'], keepQueueItemLocked: [true] } }]);
    expect(second('lockToken').at(-1)).toEqual([LOCK_TOKEN_DEFAULT, { show: { operation: ['runSteps'], keepQueueItemLocked: [true] } }]);
  });
});

describe('credentials', () => {
  const shown = (operation: string) => (d.credentials ?? []).filter((c) => NodeHelpers.displayParameter({ operation }, c, null, d)).map((c) => c.name);
  it('Browser on every operation except Sign Steps; Site Login on Run, Sign and Import Steps; Step Signing on Run and Sign Steps only; Step Verification on Run Steps, and on Import Steps only to pass on; Redis on Run and Import Steps; Desktop Runner and RPA Control on Run Steps, and on Import Steps only to pass on; Secret Variables only on Run Steps', () => {
    // RPA Queue on Run Steps only with Keep Queue Item Locked on: here no value at all, which n8n does not hide.
    expect(shown('runSteps')).toEqual(['playwrightBrowserApi', 'playwrightSiteLoginApi', 'playwrightScriptSigningApi', 'playwrightRedisApi', 'rpaDesktopRunnerApi', 'rpaControlApi', 'rpaQueueApi', 'rpaSecretVariablesApi', 'rpaStepVerifyApi']);
    const queueOnRun = (keep: boolean) => NodeHelpers.displayParameter({ operation: 'runSteps', keepQueueItemLocked: keep }, (d.credentials ?? []).find((c) => c.name === 'rpaQueueApi')!, null, d);
    expect([queueOnRun(false), queueOnRun(true)]).toEqual([false, true]);
    // Sign Steps: Check Only checks a stored approval with RPA Step Verification, as a run does.
    expect(shown('signSteps')).toEqual(['playwrightSiteLoginApi', 'playwrightScriptSigningApi', 'rpaStepVerifyApi']);
    // Step Verification, Desktop Runner and RPA Control only to pass on to the workflow file; Step Signing never: the
    // workflow that runs the bot checks its approval and cannot make one.
    expect(shown('importSteps')).toEqual(['playwrightBrowserApi', 'playwrightSiteLoginApi', 'playwrightRedisApi', 'rpaStepVerifyApi', 'rpaDesktopRunnerApi', 'rpaControlApi']);
    const passOn = (d.credentials ?? []).filter((c) => c.displayOptions?.show?.operation?.includes('importSteps') && !c.displayOptions.show.operation.includes('runSteps'));
    expect(passOn.map((c) => c.displayName)).toEqual([
      'RPA Step Verification (only passed on to the workflow file)', 'RPA Desktop Runner (only passed on to the workflow file)', 'RPA Control (only passed on to the workflow file)',
    ]);
    // n8n reads a credential through the first entry of its type: for Step Verification, Desktop Runner and RPA Control
    // that entry is not shown on Import Steps, so a read there fails instead of handing the import a credential it never
    // uses: Import Steps cannot reach a Windows machine or RPA Control with what it passes on.
    for (const type of ['rpaStepVerifyApi', 'rpaDesktopRunnerApi', 'rpaControlApi', 'playwrightScriptSigningApi']) {
      const first = (d.credentials ?? []).find((c) => c.name === type)!;
      expect(NodeHelpers.displayParameter({ operation: 'importSteps' }, first, null, d), type).toBe(false);
    }
    // They talk only to their service and run no browser: List Machines to RPA Control, the work queue operations and
    // List Review Items to RPA Queue.
    expect(shown('listMachines')).toEqual(['rpaControlApi']);
    for (const op of QUEUE_SERVICE_OPERATIONS) expect(shown(op), op).toEqual(['rpaQueueApi']);
    expect([...QUEUE_SERVICE_OPERATIONS, 'listMachines'].sort()).toEqual([...LAST].sort());
    const entry = (type: string) => (d.credentials ?? []).find((c) => c.name === type)!;
    expect(entry('rpaControlApi').displayOptions).toEqual({ show: { operation: ['runSteps', 'listMachines'] }, hide: { runsOn: ['browser'], desktopConnection: ['direct'] } });
    expect(entry('rpaQueueApi').displayOptions).toEqual({
      show: { operation: ['addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'getQueueItem', 'extendQueueItem', 'deferQueueItem', 'listReviewItems', 'runSteps'] },
      hide: { keepQueueItemLocked: [false] },
    });
    expect(shown('screenshot')).toEqual(['playwrightBrowserApi']); // quick operations take no Site Login
  });
  it('no credential is marked required (runtime checks per operation: Run Steps needs RPA Browser or RPA Desktop Runner by the steps\' surface)', () => {
    expect((d.credentials ?? []).map((c) => [c.name, c.required])).toEqual([
      ['playwrightBrowserApi', false], ['playwrightSiteLoginApi', false], ['playwrightScriptSigningApi', false], ['playwrightRedisApi', false],
      ['rpaDesktopRunnerApi', false], ['rpaControlApi', false], ['rpaQueueApi', false], ['rpaSecretVariablesApi', false], ['rpaStepVerifyApi', false], ['rpaStepVerifyApi', false], ['rpaDesktopRunnerApi', false],
      ['rpaControlApi', false],
    ]);
  });
});

describe('wording and guidance', () => {
  it('no UI text contains a use-case word', () => {
    const texts = [
      d.displayName, d.description, String(d.subtitle), ...(d.credentials ?? []).map((c) => String(c.displayName)), ...uiTexts(d.properties), ...Object.values(GUIDANCE),
    ];
    for (const t of texts) expect(t, t).not.toMatch(USE_CASE_WORDS);
  });
  it('GUIDANCE is the guidance table, verbatim', () => {
    expect(GUIDANCE).toEqual({
      login_failed: 'The site rejected the username or password. Correct them in the RPA Site Login credential, or, when its Username and Password are expressions, in the data they read: the next run tries once more. If they were right, type a new value (any text, such as today\'s date) in Options → Login Breaker Reset Key.',
      account_locked: 'The site says the account is locked. Unlock it with the site owner, then change Options → Login Breaker Reset Key.',
      auth_blocked: 'The site asked for a second factor that this run could not answer; the message says which. A push message or a hardware key needs a person to sign in.',
      site_down: 'The site did not answer, returned a server error, or the first page did not finish loading in time. Try again later.',
      browser_unavailable: 'The browser server could not be reached or was rejected. Check the RPA Browser credential (README: Where the browser runs).',
      drift_detected: 'A step did not find what it expected; the message says which step, what it looked for and, for a browser control that is not there, what the page shows instead. Correct that step, or record it again, and approve the new version. Browser and desktop steps can also repair themselves with AI Repair, and a repaired version runs once a person approves it.',
      not_found: "The page or the data the run looked for is not there; the message says which. A page (HTTP 404 or 410): open its address in a browser, then correct the URL or the steps' start site. Data (the Goal of AI Repair, or the value a desktop step looks for in a row): check on the site that it exists, and if it does, correct the Goal or the value. The error item's details.log shows the steps that ran.",
      incomplete: "The run stopped before it had all the data; the message says what stopped it. A limit (Options → Max Seconds, a paginate step's max pages, a download's size): raise it if the larger result is expected. Fewer rows than the page states, or none: open the page and check that the rows are there, then check Options → Stated Total Pattern, ID Pattern and Text That Means No Results. Files downloaded before the stop are on the error item, and its details.log shows how far the run got.",
      script_untrusted: 'Nothing ran: the steps are not signed, or their signature does not fit this node (another signing key, Site Login, n8n instance, name, version or start site), or their approval expired or was revoked, or their row was changed after they were approved. The message names the reason. Approve the steps again after reading every step, or set the node up as it was when they were signed.',
      policy_violation: 'The run tried something its rules do not allow and stopped; the message says what was refused. If that was meant, change the rule that refused it where it is kept: in the RPA Site Login, the RPA Secret Variables credential, this node\'s Options, or the desktop runner\'s policy on the Windows machine. For a desktop step that saves or sends, the rule is its mark as a write, set when its steps are approved.',
      locked_out: 'Correct the username, password or TOTP Secret in the RPA Site Login credential, or, when they are expressions, in the data they read, and run again: a changed login gets one try. If the login was right, or the account is unlocked now, type a new value (any text) in Options → Login Breaker Reset Key.',
      busy: 'Another run using this Site Login or desktop runner is in progress. This run was skipped.',
      password_change_failed: 'The site did not confirm the new password: its change-password page came back, or still showed when the wait for its answer ran out (then the new password may or may not be in force). The login breaker stays closed. Keep the pending password, and check the site\'s password rules and the run variable that holds it.',
      runner_unavailable: 'n8n could not use the desktop runner; the message says why. Check the RPA Desktop Runner credential, then run rpa status on the runner machine.',
      not_started: 'One Session for All Items stopped before this item, so none of its steps ran: an earlier item failed, the connection ended, or the time left would not fit it. The message says which. Run these items again in another execution, or use queue items for work that does not fit one run.',
    });
  });
  it('the guidance for a cause the message names: the code workflow, no TOTP Secret, an unlisted login page, a password changed in this execution', () => {
    expect(CODE_WORKFLOW_GUIDANCE).toBe('The One-Time Code Workflow gave no code; the message says why. Run that workflow by itself until it returns one item with a code field, publish it, then run again.');
    expect(NO_TOTP_SECRET_GUIDANCE).toBe(
      'The site asked for a one-time code and the RPA Site Login has no TOTP Secret. Put the authenticator\'s seed in its TOTP Secret. To take the code from a workflow instead, set Options → One-Time Code Workflow (steps you wrote also need "source": "workflow" in the sign-in step).',
    );
    expect(LOGIN_PAGE_GUIDANCE).toBe(
      'The sign-in stopped at an address that is not listed as a login page. Add the address the message names to Pages Where the Password May Be Typed in the RPA Site Login, then run again.',
    );
    expect(PASSWORD_CHANGED_GUIDANCE).toBe('A run changed this Site Login\'s password earlier in this execution. Store the new password where the Site Login reads it, then run again.');
    const notListed = 'Sign in: signIn refused: the username field\'s form posts to example.com/login, which is not listed in the Site Login under Pages Where the Password May Be Typed.';
    expect(guidanceFor('policy_violation', notListed)).toBe(LOGIN_PAGE_GUIDANCE);
    expect(guidanceFor('policy_violation', 'Blocked: the page tried to open cdn.other.com, which is not allowed.')).toBe(GUIDANCE.policy_violation);
    expect(guidanceFor('locked_out', SITE_LOGIN_PASSWORD_CHANGED)).toBe(PASSWORD_CHANGED_GUIDANCE);
    // The engine's sentences for a site the browser could not reach, and for a value a field did not take.
    expect(guidanceFor('site_down', networkSentence('page.goto: net::ERR_NAME_NOT_RESOLVED at http://sandbox:8080/acme/login'))).toBe(SITE_ADDRESS_GUIDANCE);
    expect(guidanceFor('site_down', 'Open: page.goto: net::ERR_CONNECTION_REFUSED at http://a/')).toBe(SITE_ADDRESS_GUIDANCE);
    expect(guidanceFor('site_down', 'HTTP 503 at the start page')).toBe(GUIDANCE.site_down);
    expect(guidanceFor('policy_violation', `Step 2 (Type into From): ${valueNotTaken('"From"', '"x"', 'locator.fill: Error: Malformed value')}`)).toBe(VALUE_NOT_TAKEN_GUIDANCE);
    for (const g of [SITE_ADDRESS_GUIDANCE, VALUE_NOT_TAKEN_GUIDANCE]) expect(g).not.toMatch(/[<>]/);
    // A desktop step that pressed a protected button or key without its write mark. The runner's refusals of that
    // kind (its source, the only place the words are made) all say "needs write: true"; the guidance names the step.
    const runner = readFileSync(new URL('../../../desktop/runner/src/Rpa.Runner.Core/RunnerService.cs', import.meta.url), 'utf8');
    const writeRefusals = [...runner.matchAll(/PolicyRefused\(\$?"([^"]*write: true[^"]*)"\)/g)].map((m) => m[1]);
    expect(writeRefusals.length).toBeGreaterThanOrEqual(4);
    for (const r of writeRefusals) expect(r).toContain('needs write: true');
    const refused = 'Step 9 (Click Post): the target is a declared write control and needs write: true';
    expect(runner).toContain('is a declared write control and needs write: true');
    expect(guidanceFor('policy_violation', refused)).toBe(writeMarkGuidance('9'));
    expect(writeMarkGuidance('9')).toContain('tick step 9 under "Which of these steps save, send or submit?"');
    expect(guidanceFor('policy_violation', 'the key Enter could reach a declared write control of this run and needs write: true (only Tab, arrows, Home, End, PageUp, PageDown and Escape do not)')).toBe(writeMarkGuidance());
    expect(writeMarkGuidance()).not.toMatch(/[<>]|undefined/);
    // W6-13: a message that already says what to do gets no guidance after it. Pinned to the engine's builders, the only
    // place those words are made: each builder's text has one of the words, and the general guidance stays for the rest.
    for (const said of [secretHostNotListed('sandbox:8080'), secretAppNotListed('ErpDemo.exe'), runnerAppNotAllowed('ErpDemo.exe')]) {
      expect(SAYS_WHAT_TO_DO.some((w) => said.includes(w)), said).toBe(true);
      expect(guidanceFor('policy_violation', `Type the PIN: ${said}`)).toBe('');
    }
    expect(secretHostNotListed('sandbox:8080')).toContain('List it there only if the value is meant for it.');
    expect(secretAppNotListed('ErpDemo.exe')).toContain('Add ErpDemo.exe there, or remove the credential from this node.');
    expect(runnerAppNotAllowed('ErpDemo.exe')).toContain('On the Windows machine, allow it');
    expect(guidanceFor('login_failed', secretHostNotListed('a'))).toBe(GUIDANCE.login_failed);
    // errors.ts matches the engine's text by its words (the node never loads the engine to read a constant).
    expect(VALUE_NOT_TAKEN).toBe(' did not take the value ');
    // An optional group's variable that is neither true nor false: a configuration error that points at Options → Variables.
    expect(GROUP_VAR_WORDS).toBe(GROUP_VAR_INVALID_WORDS);
    expect(configGuidanceFor(groupVarInvalid('exportSales', 9, 14))).toBe(GROUP_VAR_GUIDANCE);
    expect(configGuidanceFor('Steps is empty')).toBe(CONFIG_GUIDANCE);
    // A code made from the TOTP Secret that the site refused has guidance of its own, not "no TOTP Secret".
    expect(TOTP_CODE_REFUSED.startsWith(TOTP_REFUSED_WORDS)).toBe(true);
    expect(guidanceFor('auth_blocked', `Sign in: detected:mfa_totp: ${TOTP_CODE_REFUSED}`)).toBe(TOTP_REFUSED_GUIDANCE);
    expect(guidanceFor('locked_out', siteLoginLockedOut('example.com'))).toBe(GUIDANCE.locked_out);
    // A code the site refused, and the one-time sign-in code workflow's several-mails stop, each get guidance that
    // fits; pinned to the engine's words.
    expect(CODE_REFUSED_WORDS).toEqual([CODE_WORKFLOW_REJECTED_TWICE, CODE_WORKFLOW_SAME_CODE.split(';')[0]]);
    expect(CODE_WORKFLOW_SAME_CODE).toContain(CODE_REFUSED_WORDS[1]);
    for (const m of CODE_REFUSED_WORDS) expect(guidanceFor('auth_blocked', `Sign in: detected:mfa_code: ${m}`)).toBe(CODE_REFUSED_GUIDANCE);
    // Not from the code workflow: the words alone do not count.
    expect(guidanceFor('auth_blocked', `Sign in: ${CODE_WORKFLOW_REJECTED_TWICE}`)).toBe(GUIDANCE.auth_blocked);
    const several = 'Sign in: detected:mfa_code: the one-time code workflow failed: it stopped with an error: Several code mails arrived for this sign-in (2, different codes), so none was used.';
    expect(guidanceFor('auth_blocked', several)).toBe(SEVERAL_MAILS_GUIDANCE);
    expect(guidanceFor('auth_blocked', 'Sign in: detected:mfa_code: the one-time code workflow did not return a code within 120 s')).toBe(CODE_WORKFLOW_GUIDANCE);
    for (const g of [CODE_REFUSED_GUIDANCE, SEVERAL_MAILS_GUIDANCE, LOCKED_AFTER_CODE_GUIDANCE]) for (const w of ['sender', 'subjectHas', 'mailFor', 'codePattern']) expect(g, w).toContain(w);
    expect(CODE_REFUSED_GUIDANCE).toContain('Options → Login Breaker Reset Key');
    expect(siteLoginLockedOutAfterCode('example.com')).toContain(LOCKED_AFTER_CODE_WORDS);
    expect(guidanceFor('locked_out', siteLoginLockedOutAfterCode('example.com'))).toBe(LOCKED_AFTER_CODE_GUIDANCE);
    // No message names a version: the history of the breaker is in the changelog.
    for (const text of [...Object.values(GUIDANCE), CODE_WORKFLOW_GUIDANCE, NO_TOTP_SECRET_GUIDANCE, LOGIN_PAGE_GUIDANCE, PASSWORD_CHANGED_GUIDANCE]) {
      expect(text, text).not.toMatch(/\d+\.\d+\.\d+/);
    }
  });
  it('a self-repair that stopped (in circles, or out of actions or tokens) gets its own guidance', () => {
    // The engine's words, copied in errors.ts: the node never loads the engine to read a constant.
    expect(REPAIR_STOPPED_WORDS).toEqual([` ${WENT_IN_CIRCLES}: `, `${AGENT_OUT_OF_BUDGET}: the token budget`, `${AGENT_OUT_OF_BUDGET}: the action budget`]);
    expect(REPAIR_STOPPED_GUIDANCE).toBe(
      "Self-repair did not find the data and stopped; the message says why and what it used. The next runs do not try again until you act. Find the data on the site yourself, then say where it is now in the Goal on the RPA node (for example the menu and the section's name), or change the steps on the import form: either one lets it try again. To let it try again unchanged, type a new value (any text) in Options → AI Repair Reset Key.",
    );
    const circles = 'the repair went in circles: it did the same action on the same page 4 times without finding anything new. It used 16 chat model calls and 66,827 tokens.';
    expect(guidanceFor('incomplete', circles)).toBe(REPAIR_STOPPED_GUIDANCE);
    expect(guidanceFor('incomplete', 'the agent ran out of budget: the token budget of 200000 ran out. It used 37 chat model calls and 200,492 tokens.')).toBe(REPAIR_STOPPED_GUIDANCE);
    expect(guidanceFor('incomplete', 'the agent ran out of budget: the action budget of 40 ran out. It used 40 chat model calls and 90,000 tokens.')).toBe(REPAIR_STOPPED_GUIDANCE);
    // Time and cancellation keep the general guidance (Max Seconds); so does any other code.
    expect(guidanceFor('incomplete', 'the agent ran out of budget: the time budget ran out. It used 3 chat model calls and 9,000 tokens.')).toBe(GUIDANCE.incomplete);
    expect(guidanceFor('incomplete', 'the agent ran out of budget: the run was cancelled')).toBe(GUIDANCE.incomplete);
    expect(guidanceFor('not_found', circles)).toBe(GUIDANCE.not_found);
    expect(REPAIR_STOPPED_GUIDANCE).not.toMatch(/[<>]|\d+\.\d+\.\d+/);
  });
  it('a run whose repair was held (a repair of these steps already failed) gets its own guidance, by the words of its sentence', () => {
    expect(REPAIR_HELD_GUIDANCE).toBe(
      'A repair of these steps already failed, so this run did not call the chat model. Find the data on the site yourself, then say where it is now in the Goal on the RPA node, or change the steps on the import form: either one lets it try again. To let it try again unchanged, type a new value (any text) in Options → AI Repair Reset Key.',
    );
    for (const [version, first] of [[3, false], [null, false], [null, true]] as const) {
      const held = repairHeld(version, first);
      expect(held).toContain(REPAIR_HELD_WORDS);
      expect(guidanceFor('drift_detected', `Read the items: not found (${held})`)).toBe(REPAIR_HELD_GUIDANCE);
    }
    expect(repairHeld(3, false)).toBe(
      'a repair already failed for steps version 3, so AI Repair did not run: change the Goal, approve a new version of the steps, or change AI Repair Reset Key in Options, to let it try again',
    );
    expect(repairHeld(null, true)).toBe(
      'a repair already failed for the first version of these steps, so AI Repair did not run: change the Goal, approve a new version of the steps, or change AI Repair Reset Key in Options, to let it try again',
    );
    expect(guidanceFor('incomplete', repairHeld(3, false))).toBe(GUIDANCE.incomplete);
  });
});

describe('quick operations', () => {
  const ops = OPERATIONS.options as INodePropertyOptions[];
  const values = ops.map((o) => String(o.value));
  const quick = values.filter((v) => !EXPERT.includes(v) && !LAST.includes(v));
  const SPEC: [string, string][] = [
    ['screenshot', 'Take a screenshot of a page'], ['getPage', 'Get the text, HTML or title of a page'], ['pdf', 'Save a page as PDF'],
    ['extract', 'Extract a table or list from a page'], ['fillForm', 'Fill in and submit a form'], ['download', 'Download a file from a page'],
    ['runSteps', 'Run a list of browser or desktop steps'], ['signSteps', 'Sign a repaired step list'],
    ['importSteps', 'Import steps from a recording, code or a UiPath bot'], ['listMachines', 'List the Windows machines of RPA Control'],
    ['addQueueItems', 'Add items to a work queue'], ['getNextQueueItem', 'Claim the next items of a work queue'],
    ['completeQueueItem', 'Complete a claimed queue item'], ['getQueueItem', 'Get a queue item as it is now'], ['extendQueueItem', 'Extend the lock of a claimed queue item'],
    ['deferQueueItem', 'Give a claimed queue item back until a later time'], ['listReviewItems', 'List the work queue items waiting for a person'],
  ];

  it('lists the operations in menu order with their actions; Screenshot is first and the default', () => {
    expect(ops.map((o) => [o.value, o.action])).toEqual(SPEC.filter(([v]) => values.includes(v)));
    expect(values[0]).toBe('screenshot');
    expect(values.slice(-(EXPERT.length + LAST.length))).toEqual([...EXPERT, ...LAST]);
    expect(OPERATIONS.default).toBe('screenshot');
  });
  it('QUICK_OPERATIONS, COMPILERS and DISPATCH cover exactly the operations in the list', () => {
    expect(QUICK_OPERATIONS).toEqual(quick);
    expect(Object.keys(COMPILERS).sort()).toEqual([...quick].sort());
    expect(Object.keys(DISPATCH).sort()).toEqual([...values].sort());
  });
  it('every quick operation has at least one field of its own (description/<op>.ts, read by quickFieldNames)', () => {
    // Exceptions: none. An operation with only URL and Options would list itself here with the reason.
    const NO_FIELDS = new Set<string>();
    for (const op of QUICK_OPERATIONS.filter((o) => !NO_FIELDS.has(o))) expect(quickFieldNames(op as QuickOp).length, op).toBeGreaterThan(0);
  });
  it('the URL field: required, every quick operation, placeholder and hint', () => {
    const url = properties.find((p) => p.name === 'url');
    expect(url).toMatchObject({ type: 'string', required: true, placeholder: 'https://example.com/pricing', displayOptions: { show: { operation: quick } } });
    expect(url?.hint).toBe('Only this site is visited. Other sites are blocked. Add more under Options → Also Allow These Sites.');
    expect(URL_HINT).toBe(url?.hint);
  });
  it('quick operations offer only the RPA Browser credential: no Site Login, no Step Signing', () => {
    const creds = new Playwright().description.credentials ?? [];
    const shownFor = (c: INodeCredentialDescription, op: string) => {
      const show = c.displayOptions?.show?.operation;
      const hide = c.displayOptions?.hide?.operation;
      return (show === undefined || show.includes(op)) && !(hide?.includes(op) ?? false);
    };
    for (const op of quick) {
      expect(creds.filter((c) => shownFor(c, op)).map((c) => c.name), op).toEqual(['playwrightBrowserApi']);
    }
  });
  it('Wait Until: Load (default), DOM Content Loaded, Network Idle (warns that it can hang)', () => {
    const collection = properties.find((p) => p.name === 'options');
    const waitUntil = (collection?.options as INodeProperties[]).find((o) => o.name === 'waitUntil');
    expect(waitUntil?.default).toBe('load');
    expect((waitUntil?.options as INodePropertyOptions[]).map((o) => [o.name, o.value])).toEqual([
      ['Load', 'load'], ['DOM Content Loaded', 'domcontentloaded'], ['Network Idle', 'networkidle'],
    ]);
    expect((waitUntil?.options as INodePropertyOptions[])[2].description).toMatch(/can hang on pages that poll/i);
  });
  it('the Options collection is shown for every operation, and each entry names only operations that exist', () => {
    const collection = properties.find((p) => p.name === 'options');
    // List Machines only talks to RPA Control: no browser, so none of the Options.
    expect(collection?.displayOptions?.show?.operation).toEqual(expect.arrayContaining(values.filter((v) => !LAST.includes(v))));
    for (const op of LAST) expect(collection?.displayOptions?.show?.operation).not.toContain(op);
    for (const entry of collection?.options as INodeProperties[]) {
      for (const op of entry.displayOptions?.show?.['/operation'] ?? []) expect(values, `${entry.name} → ${String(op)}`).toContain(op);
    }
  });
  it('the subtitle names the selected operation', () => {
    const subtitle = String(new Playwright().description.subtitle);
    const body = subtitle.replace(/^=\{\{/, '').replace(/\}\}$/, '');
    const evaluate = new Function('$parameter', `return (${body});`) as ($parameter: Record<string, unknown>) => unknown;
    expect(evaluate({ operation: 'screenshot' })).toBe('Screenshot');
    expect(evaluate({ operation: 'runSteps' })).toBe('Run Steps');
    expect(evaluate({ operation: 'signSteps' })).toBe('Sign Steps');
  });
});
