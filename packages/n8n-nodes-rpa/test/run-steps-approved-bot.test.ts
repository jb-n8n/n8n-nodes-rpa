// Run Steps → Steps From → An Approved Bot: the node asks the Approved Steps Workflow (RPA: Approved steps) for the bot's
// newest approved version itself, once per run of the node, with the mechanism One-Time Code Workflow uses (n8n's
// executeWorkflow, so the called workflow's caller policy applies), and runs the row through the same approval check
// as steps mapped in. A stored node without the field takes its steps from its input, as before.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NodeHelpers, Workflow, type ExecuteWorkflowData, type ICredentialDataDecryptedObject, type IDataObject, type IExecuteWorkflowInfo, type INode, type INodeExecutionData, type INodeProperties,
  type INodeTypes,
} from 'n8n-workflow';
import { checkTrust, signStatement, statementFor, type Script, type StatementFields, type TaskInput } from 'n8n-rpa-engine';
import { NODE_VERSION } from '../nodes/Playwright/config.js';
import { resetGuardsForTests } from '../nodes/Playwright/guard.js';
import { approvedBotFor } from '../nodes/Playwright/operations/approvedBot.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { readRunStepsParams, SIGNING_NOT_USED } from '../nodes/Playwright/operations/runStepsParams.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { agentOk, fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { APPROVER } from './fixtures.js';
import { harness, type HarnessOptions } from './harness.js';
import { runParameters } from './n8n-harness.js';
import { STEP_SIGNING_DATA, STEP_VERIFY_DATA, stepSignature } from './step-keys.js';

afterEach(() => resetGuardsForTests());

// Golden strings are written out here on purpose (tests assert them verbatim, not through the constants).
const BROWSER = { mode: 'playwright', wsUrl: 'wss://browser.example.net/pw', token: 'tok-approved-1' };
const SITE_LOGIN = { loginUrl: 'https://example.com/login', username: 'site-user-1', password: 'site-pass-1' };
const SIGNING_TYPE = 'playwrightScriptSigningApi';
const VERIFY_TYPE = 'rpaStepVerifyApi';
/** RPA Step Verification with the test public key: what a run of an approved bot checks its approval with. */
const VERIFY = STEP_VERIFY_DATA;
const CREDS = { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: SITE_LOGIN, [VERIFY_TYPE]: VERIFY };
const IDS = { playwrightBrowserApi: 'browser-1', playwrightSiteLoginApi: 'site-a', [VERIFY_TYPE]: 'verify-1', [SIGNING_TYPE]: 'sign-1' };
const STEPS: Script = {
  name: 'orders', version: 4, startUrl: 'https://example.com/list',
  steps: [
    { intent: 'Open the list', goto: 'https://example.com/list' },
    { intent: 'Read the orders', extract: { scope: { css: 'main' }, idPattern: 'ORD-\\d{4}' } },
  ],
};
/** When every approval here was made: one time for the file, so the same steps always get the same signature. */
const SIGNED_AT = new Date();
/** A key-pair approval with the test key pair for the harness's instance, bound to the Site Login 'site-a' the browser tests attach. */
const sign = (doc: unknown) => stepSignature(doc, { approvedBy: APPROVER, siteLoginId: 'site-a', at: SIGNED_AT });
/** A desktop approval: desktop signatures bind the app, never a Site Login (a desktop run has none). */
const signDesktop = (doc: unknown) => stepSignature(doc, { approvedBy: APPROVER, at: SIGNED_AT });
/** The row RPA: Approved steps answers for want 'active': name, version, steps (JSON text), signature and approvedBy. */
const ROW = { name: 'orders', version: 4, steps: JSON.stringify(STEPS), signature: sign(STEPS), approvedBy: APPROVER };
const PICKED = { __rl: true, mode: 'list', value: 'wf-approved', cachedResultName: 'RPA: Approved steps' };
const GOAL = 'Read every order; IDs look like ORD-1001.';
const STUB_MODEL = { bindTools: () => ({ invoke: async () => ({ content: 'done', tool_calls: [] }) }) };

const params = (over: Record<string, unknown> = {}, options: Record<string, unknown> = {}): Record<string, unknown> => ({
  operation: 'runSteps', stepsFrom: 'approved', botName: 'orders', approvedStepsWorkflow: PICKED, startUrl: '', aiRepair: false, goal: '',
  options: { saveTrace: 'never', ...options }, ...over,
});

type Sub = (info: IExecuteWorkflowInfo, items: INodeExecutionData[] | undefined) => Promise<ExecuteWorkflowData>;
const answering = (items: INodeExecutionData[]): Sub => async () => ({ executionId: 'sub-1', data: [items] });
const rowItem = (over: Record<string, unknown> = {}): INodeExecutionData => ({ json: { ...ROW, ...over } as IDataObject });
const failing = (message: string): Sub => async () => { throw new Error(message); };

function ctx(sub: Sub, over: Partial<HarnessOptions> = {}) {
  const calls: { info: IExecuteWorkflowInfo; items: INodeExecutionData[] | undefined }[] = [];
  const h = harness({
    params: params(), credentials: CREDS, credentialIds: IDS, continueOnFail: true,
    executeWorkflow: async (info, items) => { calls.push({ info, items }); return sub(info, items); },
    ...over,
  });
  return { h, calls };
}
/** An engine whose browser run is the real trust gate: a refusal is the script_untrusted failure, anything else runs. */
const gateEngine = () => fakeEngine((input: TaskInput) => {
  const gate = checkTrust(input.script, input.trust, { policy: input.policy, firstRun: false });
  return gate.ok ? scriptOk({ name: 'orders', version: 4 }) : taskFail('script_untrusted', gate.message);
});
const errorOf = (item: INodeExecutionData) => item.json.error as string | undefined;
const details = (item: INodeExecutionData) => item.json.details as IDataObject;
const UNFIT = (what: string) => `The Approved Steps Workflow did not answer with an approved version of this bot: ${what}. Check that Approved Steps Workflow is RPA: Approved steps.`;
const NOT_RUN = (why: string) => `The Approved Steps Workflow could not be run: ${why}.`;

describe('Steps From: the fields', () => {
  const d = new Playwright().description;
  const nodeTypes = { getByName: () => new Playwright(), getByNameAndVersion: () => new Playwright(), getKnownTypes: () => ({}) } as unknown as INodeTypes;
  /** The fields n8n shows for a Run Steps node (Goal and the other AI Repair fields left out), by tab. */
  const shown = (parameters: Record<string, unknown>, settings: boolean) => {
    const n = { id: 'n1', name: 'RPA', type: 'n8n-nodes-rpa.playwright', typeVersion: NODE_VERSION, position: [0, 0] as [number, number], parameters: { operation: 'runSteps', ...parameters } };
    const loaded = new Workflow({ nodes: [n], connections: {}, active: false, nodeTypes }).getNode('RPA')!;
    return d.properties
      .filter((p) => p.name !== 'operation' && p.type !== 'notice' && p.type !== 'hidden' && !!p.isNodeSetting === settings)
      .filter((p) => NodeHelpers.displayParameter(loaded.parameters, p, loaded, d))
      .filter((p) => !p.displayOptions?.show?.aiRepair)
      .map((p) => p.name);
  };
  const optionEntries = (d.properties.find((p) => p.name === 'options')?.options ?? []) as INodeProperties[];
  const offered = (parameters: Record<string, unknown>): string[] => {
    const stored: INode = { id: 'n1', name: 'RPA', type: 'n8n-nodes-rpa.playwright', typeVersion: NODE_VERSION, position: [0, 0], parameters: { operation: 'runSteps', ...parameters } };
    const root = runParameters(stored);
    return [...new Set(optionEntries.filter((o) => NodeHelpers.displayParameter({}, o, stored, d, root)).map((o) => o.name))];
  };
  const field = (name: string) => d.properties.find((p) => p.name === name)!;

  it('Steps From is typed, This Node\'s Input by default, with two values', () => {
    expect(field('stepsFrom')).toMatchObject({
      displayName: 'Steps From', type: 'options', noDataExpression: true, default: 'input', description: 'Where the steps this node runs come from',
      options: [
        { name: "This Node's Input", value: 'input', description: 'Steps, Signature and Approved By are set on this node, usually mapped from a node before it' },
        { name: 'An Approved Bot', value: 'approved', description: 'The node gets the newest approved version of the bot from the Approved Steps Workflow, and runs it only if its approval checks out' },
      ],
      displayOptions: { show: { operation: ['runSteps'] } },
    });
    expect(field('botName')).toMatchObject({
      displayName: 'Bot Name', type: 'string', noDataExpression: true, required: true, default: '',
      description: 'The name the bot was approved under. Type it in: an expression is refused.', displayOptions: { show: { operation: ['runSteps'], stepsFrom: ['approved'] } },
    });
    expect(field('approvedStepsWorkflow')).toMatchObject({
      displayName: 'Approved Steps Workflow', type: 'workflowSelector', noDataExpression: true, required: true, default: '',
      description: 'The workflow RPA: Approved steps, which returns the newest approved version of a bot. The node calls it once per run, and its setting This workflow can be called by decides whether this workflow may. Must be set directly, not with an expression.',
      displayOptions: { show: { operation: ['runSteps'], stepsFrom: ['approved'] } },
    });
  });

  it('Steps From comes first after the desktop fields; An Approved Bot shows Bot Name and the workflow instead of Steps, Require Signed Steps, Signature and Approved By', () => {
    // Keep Queue Item Locked comes after AI Repair whatever Steps From and Runs On say: it is defined after the work queue
    // fields, whose Item ID and Lock Token it shows, and before Share Login Breaker Across Workers and Options.
    expect(shown({}, false)).toEqual(['runsOn', 'stepsFrom', 'steps', 'startUrl', 'requireSignedSteps', 'aiRepair', 'keepQueueItemLocked', 'shareAcrossWorkers', 'options']);
    // Signature and Approved By are on the Settings tab.
    expect(shown({}, true)).toEqual(['signature', 'approvedBy']);
    expect(shown({ stepsFrom: 'approved' }, false)).toEqual(['runsOn', 'stepsFrom', 'botName', 'approvedStepsWorkflow', 'startUrl', 'aiRepair', 'keepQueueItemLocked', 'shareAcrossWorkers', 'options']);
    expect(shown({ stepsFrom: 'approved' }, true)).toEqual([]);
    // Each field defined twice shows once.
    const both = { runsOn: 'browserAndDesktop' };
    expect(shown(both, false)).toEqual(['runsOn', 'desktopConnection', 'oneSessionForAllItems', 'stepsFrom', 'steps', 'startUrl', 'requireSignedSteps', 'aiRepair', 'keepQueueItemLocked', 'shareAcrossWorkers', 'options']);
    expect(shown({ ...both, stepsFrom: 'approved' }, false)).toEqual(['runsOn', 'desktopConnection', 'oneSessionForAllItems', 'stepsFrom', 'botName', 'approvedStepsWorkflow', 'startUrl', 'aiRepair', 'keepQueueItemLocked', 'shareAcrossWorkers', 'options']);
    expect(shown({ runsOn: 'desktop' }, false)).toEqual(['runsOn', 'desktopConnection', 'oneSessionForAllItems', 'stepsFrom', 'steps', 'requireSignedSteps', 'aiRepair', 'keepQueueItemLocked', 'options']);
    // The notice of unsigned steps goes with Require Signed Steps.
    expect(field('unsignedNotice').displayOptions).toEqual({ show: { operation: ['runSteps'], requireSignedSteps: [false] }, hide: { stepsFrom: ['approved'] } });
  });

  it('An Approved Bot does not offer Options → Name, Expected Version and Allow Unsigned Writes; This Node\'s Input offers them as before', () => {
    for (const name of ['name', 'expectedVersion', 'allowUnsignedWrites']) {
      expect(offered({})).toContain(name);
      expect(offered({ stepsFrom: 'input' })).toContain(name);
      expect(offered({ stepsFrom: 'approved' })).not.toContain(name);
    }
    // Nothing else changes.
    expect(offered({ stepsFrom: 'approved' })).toEqual(offered({}).filter((n) => !['name', 'expectedVersion', 'allowUnsignedWrites'].includes(n)));
  });

  it('a node without the field reads its steps from its fields and calls no workflow', async () => {
    const old = { operation: 'runSteps', steps: STEPS, startUrl: '', requireSignedSteps: true, signature: ROW.signature, approvedBy: APPROVER, aiRepair: false, goal: '', options: { name: 'orders', expectedVersion: '4' } };
    // Without executeWorkflow in the harness, a call would throw.
    const h = harness({ params: old, credentials: CREDS, credentialIds: IDS });
    expect(await approvedBotFor(h)).toBeUndefined();
    expect(readRunStepsParams(h, 0)).toEqual(readRunStepsParams(harness({ params: { ...old, stepsFrom: 'input' }, credentials: CREDS, credentialIds: IDS }), 0));
    const engine = gateEngine();
    const [data] = await executeRunSteps(h, engine);
    expect(errorOf(data[0])).toBeUndefined();
    expect(engine.calls[0].trust).toMatchObject({ required: true, signature: ROW.signature, expect: { name: 'orders', version: 4, siteLoginId: 'site-a' } });
  });
});

describe('Steps From → An Approved Bot: the fetch', () => {
  it('calls the picked workflow once per run with { name, want: active }, however many items, and runs the row\'s steps through the approval check', async () => {
    const { h, calls } = ctx(answering([rowItem()]), { items: [{ json: { a: 1 } }, { json: { a: 2 } }, { json: { a: 3 } }] });
    const engine = gateEngine();
    const [data] = await executeRunSteps(h, engine);
    expect(calls).toEqual([{ info: { id: 'wf-approved' }, items: [{ json: { name: 'orders', want: 'active' } }] }]);
    expect(data.map(errorOf)).toEqual([undefined, undefined, undefined]);
    expect(engine.calls).toHaveLength(3);
    for (const input of engine.calls) {
      expect(input.script).toEqual(STEPS);
      expect(input.trust).toMatchObject({
        required: true, signature: ROW.signature, approvedBy: APPROVER, allowUnsignedWrites: false, expect: { name: 'orders', version: 4, siteLoginId: 'site-a' },
      });
    }
    // The output is what a run of mapped steps gives: the run's name and version.
    expect(data[0].json).toMatchObject({ name: 'orders', version: 4 });
  });

  it('a workflow picked by ID, and a plain ID, are called the same way', async () => {
    for (const approvedStepsWorkflow of [{ __rl: true, mode: 'id', value: ' wf-approved ' }, 'wf-approved']) {
      const { h, calls } = ctx(answering([rowItem()]), { params: params({ approvedStepsWorkflow }) });
      await executeRunSteps(h, gateEngine());
      expect(calls.map((c) => c.info)).toEqual([{ id: 'wf-approved' }]);
    }
  });

  it('the row\'s version may arrive as text of digits, as a Data Table number can', async () => {
    const { h } = ctx(answering([rowItem({ version: ' 4 ' })]));
    const engine = gateEngine();
    const [data] = await executeRunSteps(h, engine);
    expect(errorOf(data[0])).toBeUndefined();
    expect(engine.calls[0].trust.expect).toMatchObject({ version: 4 });
  });

  it('what the node holds in its hidden fields is never read: the steps, the signature and the name come from the row, signed steps are required and unsigned writes refused', async () => {
    const other = { ...STEPS, name: 'other', steps: [{ intent: 'Open', goto: 'https://example.com/other' }] };
    const stale = params(
      { steps: other, requireSignedSteps: false, signature: sign(other), approvedBy: 'someone@example.com' },
      { name: 'other', expectedVersion: '9', allowUnsignedWrites: true },
    );
    const { h } = ctx(answering([rowItem()]), { params: stale });
    const engine = gateEngine();
    const [data] = await executeRunSteps(h, engine);
    expect(errorOf(data[0])).toBeUndefined();
    expect(engine.calls[0].script).toEqual(STEPS);
    expect(engine.calls[0].trust).toMatchObject({ required: true, signature: ROW.signature, approvedBy: APPROVER, allowUnsignedWrites: false, expect: { name: 'orders', version: 4 } });
  });

  it('Bot Name and Approved Steps Workflow are typed: an expression in either is refused before any call', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ botName: '={{ $json.bot }}' }, 'Bot Name must be set directly, not with an expression.'],
      [{ approvedStepsWorkflow: { __rl: true, mode: 'id', value: '={{ $json.workflow }}' } }, 'Approved Steps Workflow must be set directly, not with an expression.'],
      [{ approvedStepsWorkflow: '={{ $json.workflow }}' }, 'Approved Steps Workflow must be set directly, not with an expression.'],
      [{ stepsFrom: '={{ "approved" }}' }, 'Steps From must be set directly, not with an expression.'],
    ];
    for (const [over, message] of cases) {
      const p = params(over);
      const { h, calls } = ctx(answering([rowItem()]), { params: { ...p, botName: 'orders' }, rawParameters: p });
      const engine = gateEngine();
      const [data] = await executeRunSteps(h, engine);
      expect(errorOf(data[0]), message).toBe(message);
      expect(calls, message).toHaveLength(0);
      expect(engine.calls, message).toHaveLength(0);
    }
  });

  it('an empty Bot Name or Approved Steps Workflow, and an unknown Steps From, are configuration errors', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ botName: '  ' }, 'Bot Name is empty: type the name the bot was approved under.'],
      [{ approvedStepsWorkflow: { __rl: true, mode: 'list', value: '' } }, 'Approved Steps Workflow is empty: pick the workflow RPA: Approved steps.'],
      [{ approvedStepsWorkflow: '' }, 'Approved Steps Workflow is empty: pick the workflow RPA: Approved steps.'],
      [{ stepsFrom: 'table' }, "Steps From must be This Node's Input or An Approved Bot."],
    ];
    for (const [over, message] of cases) {
      const { h, calls } = ctx(answering([rowItem()]), { params: params(over) });
      const [data] = await executeRunSteps(h, gateEngine());
      expect(errorOf(data[0]), message).toBe(message);
      expect(details(data[0]), message).toMatchObject({ configError: true, code: null, nothingWritten: true });
      expect(calls, message).toHaveLength(0);
    }
  });
});

describe('Steps From → An Approved Bot: what it refuses', () => {
  const run = async (sub: Sub, over: Partial<HarnessOptions> = {}) => {
    const { h, calls } = ctx(sub, over);
    const engine = gateEngine();
    const [data] = await executeRunSteps(h, engine);
    return { data, engine, calls };
  };

  it('no approved version yet (no item, or the one empty item n8n gives), with AI Repair off: a configuration error that says what to do, nothing runs', async () => {
    for (const sub of [answering([]), answering([{ json: {} }]), async () => ({ executionId: 'sub-1', data: [] }) as ExecuteWorkflowData]) {
      const { data, engine } = await run(sub);
      expect(errorOf(data[0])).toBe('No version of the bot "orders" is approved yet: approve one with the import form, or check Bot Name.');
      expect(details(data[0])).toMatchObject({ configError: true, code: null, name: 'orders', nothingWritten: true });
      expect(engine.calls).toHaveLength(0);
    }
  });

  it('no approved version yet, with AI Repair on: a first run, as with empty Steps, named Bot Name', async () => {
    const engine = fakeEngine(() => agentOk());
    const { h } = ctx(answering([{ json: {} }]), { model: STUB_MODEL, params: params({ aiRepair: true, goal: GOAL }, { idPattern: 'ORD-\\d{4}' }) });
    await executeRunSteps(h, engine);
    expect(engine.calls).toHaveLength(1);
    expect(engine.calls[0].script).toBeNull();
    expect(engine.calls[0].repair).toMatchObject({ goal: GOAL, name: 'orders' });
    expect(engine.calls[0].trust).toMatchObject({ required: true, signature: '', allowUnsignedWrites: false });
  });

  it('more than one item is refused, naming how many', async () => {
    const { data, engine } = await run(answering([rowItem(), rowItem({ version: 3 })]));
    expect(errorOf(data[0])).toBe(UNFIT('it returned 2 items, and returns one at most'));
    expect(engine.calls).toHaveLength(0);
  });

  it('a row for another bot is refused, without its name', async () => {
    const { data, engine } = await run(answering([rowItem({ name: 'payroll-export' })]));
    expect(errorOf(data[0])).toBe(UNFIT('its answer is for another bot'));
    expect(JSON.stringify(data)).not.toContain('payroll-export');
    expect(engine.calls).toHaveLength(0);
  });

  it('a field missing, empty or not text, or a version that is not a whole number: names the field, never the content', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ name: undefined }, 'its answer has no name field of text'],
      [{ name: 7 }, 'its answer has no name field of text'],
      [{ steps: undefined }, 'its answer has no steps field of text'],
      [{ steps: { steps: STEPS.steps } }, 'its answer has no steps field of text'],
      [{ signature: '' }, 'its answer has no signature field of text'],
      [{ signature: 12345 }, 'its answer has no signature field of text'],
      [{ approvedBy: null }, 'its answer has no approvedBy field of text'],
      [{ version: undefined }, 'its answer has no version field of a whole number'],
      [{ version: 'four-secret' }, 'its answer has no version field of a whole number'],
      [{ version: 4.5 }, 'its answer has no version field of a whole number'],
      [{ version: -4 }, 'its answer has no version field of a whole number'],
      [{ steps: '{"steps": [ secret-looking text' }, 'its steps field is not a step document with steps'],
      [{ steps: '[]' }, 'its steps field is not a step document with steps'],
      [{ steps: '{"name":"orders","steps":[]}' }, 'its steps field is not a step document with steps'],
      [{ steps: '"secret-looking text"' }, 'its steps field is not a step document with steps'],
    ];
    for (const [over, what] of cases) {
      const { data, engine } = await run(answering([rowItem(over)]));
      expect(errorOf(data[0]), what).toBe(UNFIT(what));
      expect(details(data[0]), what).toMatchObject({ configError: true, name: 'orders' });
      expect(JSON.stringify(data), what).not.toMatch(/secret-looking|four-secret/);
      expect(engine.calls, what).toHaveLength(0);
    }
  });

  it('a workflow n8n will not run: the node\'s own sentence for each case, never the other workflow\'s error text', async () => {
    const cases: [string, string][] = [
      ['Workflow is not active and cannot be executed.', 'it is not published: open it and click Publish'],
      ['The sub-workflow (wf-approved) cannot be called by this workflow', "its setting This workflow can be called by does not let this workflow call it: add this workflow's ID to its list"],
      ['Target workflow ID wf-approved may not be called', "its setting This workflow can be called by does not let this workflow call it: add this workflow's ID to its list"],
      ['Workflow does not exist.', 'it was not found: pick it again'],
      ['Workflow timed out after 30 seconds', 'it did not answer within 60 seconds'],
      ['Node "Rows of the name" failed: row 17 holds pw3.secret-looking', 'it stopped with an error: open its executions to see why'],
    ];
    for (const [thrown, why] of cases) {
      const { data, engine, calls } = await run(failing(thrown));
      expect(errorOf(data[0]), thrown).toBe(NOT_RUN(why));
      expect(details(data[0]), thrown).toMatchObject({ configError: true, code: null, name: 'orders', nothingWritten: true });
      expect(JSON.stringify(data), thrown).not.toContain('secret-looking');
      expect(calls, thrown).toHaveLength(1);
      expect(engine.calls, thrown).toHaveLength(0);
    }
  });

  it('a workflow that does not answer in time is refused, without waiting for it any longer', async () => {
    const h = harness({ params: params(), credentials: CREDS, credentialIds: IDS, executeWorkflow: () => new Promise<ExecuteWorkflowData>(() => undefined) });
    expect(await approvedBotFor(h, 20)).toEqual({ kind: 'refused', name: 'orders', message: NOT_RUN('it did not answer within 60 seconds') });
  });

  it('every item is refused with the same message, and without Continue On Fail the first one stops the node', async () => {
    const { data } = await run(failing('Workflow does not exist.'), { items: [{ json: {} }, { json: {} }] });
    expect(data.map(errorOf)).toEqual([NOT_RUN('it was not found: pick it again'), NOT_RUN('it was not found: pick it again')]);
    const { h } = ctx(failing('Workflow does not exist.'), { continueOnFail: false });
    await expect(executeRunSteps(h, gateEngine())).rejects.toThrow(NOT_RUN('it was not found: pick it again'));
  });

  it('a tampered row is refused by the approval check: changed steps, or a version that is not the signed one', async () => {
    const changed = { ...STEPS, steps: [...STEPS.steps, { intent: 'Open the admin page', goto: 'https://example.com/admin' }] };
    const edited = await run(answering([rowItem({ steps: JSON.stringify(changed) })]));
    expect(details(edited.data[0])).toMatchObject({ code: 'script_untrusted' });
    const older = await run(answering([rowItem({ version: 5 })]));
    expect(older.engine.calls[0].trust.expect).toMatchObject({ version: 5 });
    expect(details(older.data[0])).toMatchObject({ code: 'script_untrusted' });
    // A row with no signature check at all is never run: the signature field is required text.
    const unsigned = await run(answering([rowItem({ signature: '' })]));
    expect(unsigned.engine.calls).toHaveLength(0);
  });
});

describe('Steps From → An Approved Bot: desktop steps', () => {
  const DESKTOP = {
    surface: 'desktop', name: 'erp-orders', version: 2, app: { exe: 'ErpDemo.exe' },
    steps: [{ intent: 'Search', fill: { field: { uia: { path: [{ controlType: 'Edit', automationId: 'q' }] } }, value: 'ACME' } }],
  };
  const DESKTOP_ROW = { name: 'erp-orders', version: 2, steps: JSON.stringify(DESKTOP), signature: signDesktop(DESKTOP), approvedBy: APPROVER };
  const RUNNER = { url: 'wss://runner.example.com:8765', token: 'runner-token-1', fingerprint: 'ab'.repeat(32) };
  const DESKTOP_CREDS = { rpaDesktopRunnerApi: RUNNER, [VERIFY_TYPE]: VERIFY };
  const desktopParams = (over: Record<string, unknown> = {}) => params({ runsOn: 'desktop', botName: 'erp-orders', ...over });
  /** An engine whose desktop run is the real desktop trust gate. */
  const desktopEngine = () => {
    const base = fakeEngine(() => scriptOk());
    const seen: { script: unknown; trust: TaskInput['trust'] }[] = [];
    const engine = {
      ...base,
      seen,
      runDesktopTask: async (input: { script: unknown; trust: TaskInput['trust'] }) => {
        seen.push(input);
        const gate = base.checkDesktopTrust(input.script, input.trust);
        return taskFail(gate.ok ? 'incomplete' : 'script_untrusted', gate.ok ? 'approval accepted' : gate.message) as never;
      },
    };
    return engine;
  };

  it('a desktop row runs on the desktop runner with the same approval settings', async () => {
    const engine = desktopEngine();
    const { h, calls } = ctx(answering([{ json: DESKTOP_ROW }]), { params: desktopParams(), credentials: DESKTOP_CREDS, credentialIds: {} });
    const [data] = await executeRunSteps(h, engine);
    expect(calls).toHaveLength(1);
    expect(errorOf(data[0])).toBe('incomplete: approval accepted');
    expect(engine.seen[0].script).toEqual(DESKTOP);
    expect(engine.seen[0].trust).toMatchObject({ required: true, signature: DESKTOP_ROW.signature, approvedBy: APPROVER, allowUnsignedWrites: false, expect: { name: 'erp-orders', version: 2 } });
    // Tampered: another app.
    const tampered = desktopEngine();
    const bad = ctx(answering([{ json: { ...DESKTOP_ROW, steps: JSON.stringify({ ...DESKTOP, app: { exe: 'Other.exe' } }) } }]), { params: desktopParams(), credentials: DESKTOP_CREDS, credentialIds: {} });
    const [refused] = await executeRunSteps(bad.h, tampered);
    expect(details(refused[0])).toMatchObject({ code: 'script_untrusted' });
  });

  it('Through RPA Control the row\'s desktop steps take the RPA Control path (here: its credential is asked for)', async () => {
    const { h } = ctx(answering([{ json: DESKTOP_ROW }]), {
      params: desktopParams({ desktopConnection: 'control', controlTarget: 'pool', pool: 'erp' }), credentials: { [VERIFY_TYPE]: VERIFY }, credentialIds: {},
    });
    const [data] = await executeRunSteps(h, desktopEngine());
    expect(errorOf(data[0])).toBe('These are desktop steps (surface "desktop") and Desktop Connection is Through RPA Control: attach an RPA Control credential.');
  });

  it('One Session for All Items: one call for the whole session, and every item runs the row\'s steps', async () => {
    const sessions: { script: unknown; trust: TaskInput['trust']; items: unknown[] }[] = [];
    const base = fakeEngine(() => scriptOk());
    const engine = {
      ...base,
      // The real desktop trust gate: an approval it refuses fails every item script_untrusted.
      runDesktopSession: async (input: { script: unknown; trust: TaskInput['trust']; items: unknown[] }) => {
        sessions.push(input);
        const gate = base.checkDesktopTrust(input.script, input.trust);
        return input.items.map(() => (gate.ok ? taskFail('incomplete', 'session ran') : taskFail('script_untrusted', gate.message))) as never;
      },
    };
    const { h, calls } = ctx(answering([{ json: DESKTOP_ROW }]), {
      params: desktopParams({ oneSessionForAllItems: true }), credentials: DESKTOP_CREDS, credentialIds: {}, items: [{ json: {} }, { json: {} }],
    });
    const [data] = await executeRunSteps(h, engine);
    expect(calls).toHaveLength(1);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].script).toEqual(DESKTOP);
    expect(sessions[0].items).toHaveLength(2);
    expect(sessions[0].trust).toMatchObject({ required: true, signature: DESKTOP_ROW.signature, expect: { name: 'erp-orders', version: 2 } });
    expect(data.map(errorOf)).toEqual(['incomplete: session ran', 'incomplete: session ran']);
    // Tampered (another app): the approval does not verify, and no item runs.
    const bad = ctx(answering([{ json: { ...DESKTOP_ROW, steps: JSON.stringify({ ...DESKTOP, app: { exe: 'Other.exe' } }) } }]), {
      params: desktopParams({ oneSessionForAllItems: true }), credentials: DESKTOP_CREDS, credentialIds: {}, items: [{ json: {} }, { json: {} }],
    });
    const [refused] = await executeRunSteps(bad.h, engine);
    expect(refused.map((d) => details(d).code)).toEqual(['script_untrusted', 'script_untrusted']);
  });

  it('One Session for All Items with no approved version: every item refused, the first with the reason', async () => {
    const { h } = ctx(answering([]), { params: desktopParams({ oneSessionForAllItems: true }), credentials: DESKTOP_CREDS, credentialIds: {}, items: [{ json: {} }, { json: {} }] });
    const [data] = await executeRunSteps(h, { ...fakeEngine(() => scriptOk()), runDesktopSession: async () => { throw new Error('no session expected'); } });
    expect(errorOf(data[0])).toBe('No version of the bot "erp-orders" is approved yet: approve one with the import form, or check Bot Name.');
    expect(errorOf(data[1])).toBe('One Session for All Items did not start: item 1 was refused, so no item ran.');
  });
});

describe('Steps From → An Approved Bot: RPA Step Signing is never read', () => {
  // Key pairs are made here and their PEM text at run time: no file holds a key block (the secret scan reads every literal).
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const PEM = publicKey.export({ format: 'pem', type: 'spki' }) as string;
  const KEY_PAIR_VERIFY = { keys: { values: [{ keyId: 'approvals-2026', publicKey: PEM, use: 'instance' }] } };
  /** A pw3 approval of the steps for this instance and the Site Login 'site-a', approved now for 30 days. */
  const pw3 = (doc: unknown) => {
    const at = Math.floor(Date.now() / 1000);
    const fields: StatementFields = { kid: 'approvals-2026', siteLogin: 'site-a', instance: 'instance-1', by: APPROVER, at, exp: at + 30 * 86_400, ai: { repair: true, pictures: false } };
    return signStatement(statementFor(doc, fields), privateKey);
  };
  /** A browser run of the approved row, counting every credential read by type. */
  const run = async (row: Record<string, unknown>, credentials: Record<string, ICredentialDataDecryptedObject>, over: Record<string, unknown> = {}) => {
    const reads: string[] = [];
    const { h } = ctx(answering([rowItem(row)]), {
      params: params(over), credentials: { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: SITE_LOGIN, ...credentials },
      itemCredentials: (type) => { reads.push(type); return undefined; },
    });
    const engine = gateEngine();
    const [data] = await executeRunSteps(h, engine);
    return { data, engine, reads, hints: h.hints.map((x) => x.message) };
  };
  const STORED_SIGNING = { [SIGNING_TYPE]: STEP_SIGNING_DATA };

  it('a key-pair row runs with RPA Step Verification and no signing credential; one stored on the node is not read and gives no hint', async () => {
    const row = { signature: pw3(STEPS) };
    for (const credentials of [{ [VERIFY_TYPE]: KEY_PAIR_VERIFY }, { [VERIFY_TYPE]: KEY_PAIR_VERIFY, ...STORED_SIGNING }]) {
      const { data, engine, reads, hints } = await run(row, credentials);
      expect(errorOf(data[0])).toBeUndefined();
      expect(engine.calls[0].trust).toMatchObject({ required: true, verify: { keys: [PEM], instance: 'instance-1' } });
      expect('key' in engine.calls[0].trust).toBe(false);
      expect(reads).not.toContain(SIGNING_TYPE);
      expect(hints).toEqual([]);
    }
  });

  it("This Node's Input is unchanged: a key-pair approval mapped in runs with RPA Step Verification, and an RPA Step Signing credential on the node is not read but gets its hint", async () => {
    const mapped = { stepsFrom: 'input', steps: STEPS, requireSignedSteps: true, signature: pw3(STEPS), approvedBy: APPROVER, options: { saveTrace: 'never', name: 'orders', expectedVersion: '4' } };
    for (const over of [mapped, { ...mapped, stepsFrom: undefined }]) {
      const { data, engine, reads, hints } = await run({}, { [VERIFY_TYPE]: KEY_PAIR_VERIFY, ...STORED_SIGNING }, over);
      expect(errorOf(data[0])).toBeUndefined();
      expect(engine.calls[0].trust).toMatchObject({ verify: { keys: [PEM], instance: 'instance-1' } });
      expect('key' in engine.calls[0].trust).toBe(false);
      expect(reads).not.toContain(SIGNING_TYPE);
      expect(hints).toEqual([SIGNING_NOT_USED]);
    }
  });
});

describe('Steps From → An Approved Bot: a signature that is not a key-pair approval', () => {
  afterEach(() => vi.unstubAllEnvs());
  /** The signature column as release 0.2 wrote it: 64 hex characters, no `pw3.`. */
  const OLD = 'ab'.repeat(32);
  const NOT_KEY_PAIR =
    "script_untrusted: The approval of these steps is not accepted (not_key_pair): it is not signed with a key pair. Approve the bot again: open the import form, leave Bot file empty and type the bot's name, or sign its steps with Sign Steps.";
  const FINGERPRINT = createHash('sha256').update(generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' })).digest('hex');
  /** No policy, and policies that require signed steps, list trusted keys or allow AI: none makes the row run. */
  const POLICIES: (object | undefined)[] = [
    undefined, { version: 1 }, { version: 1, signing: { required: true, trustedKeys: [FINGERPRINT] } }, { version: 1, signing: { trustedKeys: [FINGERPRINT] } }, { version: 1, ai: 'on' },
  ];
  /** The row's credentials: RPA Step Verification with the test public key, and an RPA Step Signing credential stored on the node. */
  const WITH_SIGNING = { [VERIFY_TYPE]: VERIFY, [SIGNING_TYPE]: STEP_SIGNING_DATA };

  it('a browser bot is refused before its browser opens, with script_untrusted and not_key_pair, and no credential that holds a key is read', async () => {
    for (const policy of POLICIES) {
      if (policy) vi.stubEnv('RPA_POLICY', JSON.stringify(policy));
      else vi.unstubAllEnvs();
      const reads: string[] = [];
      // The engine's trust gate comes before the browser: a run it lets through is counted as a browser that opened.
      let opened = 0;
      const engine = fakeEngine((input: TaskInput) => {
        const gate = checkTrust(input.script, input.trust, { policy: input.policy, firstRun: false });
        if (!gate.ok) return taskFail('script_untrusted', gate.message);
        opened++;
        return scriptOk({ name: 'orders', version: 4 });
      });
      const { h, calls } = ctx(answering([rowItem({ signature: OLD })]), {
        credentials: { ...CREDS, ...WITH_SIGNING }, itemCredentials: (type) => { reads.push(type); return undefined; },
      });
      const [data] = await executeRunSteps(h, engine);
      const label = JSON.stringify(policy ?? null);
      expect(calls, label).toHaveLength(1);
      expect(errorOf(data[0]), label).toBe(NOT_KEY_PAIR);
      expect(details(data[0]), label).toMatchObject({ code: 'script_untrusted', name: 'orders', version: 4, nothingWritten: true });
      expect(opened, label).toBe(0);
      expect(engine.calls[0].trust, label).toMatchObject({ required: true, signature: OLD, allowUnsignedWrites: false });
      expect('verify' in engine.calls[0].trust, label).toBe(false);
      expect('key' in engine.calls[0].trust, label).toBe(false);
      expect(reads, label).not.toContain(SIGNING_TYPE);
      expect(reads, label).not.toContain(VERIFY_TYPE);
      // The signing slot is hidden with An Approved Bot: no hint about it either.
      expect(h.hints, label).toEqual([]);
    }
  });

  it('a desktop bot is refused the same way, and its runner is never asked to run anything', async () => {
    const DESKTOP = {
      surface: 'desktop', name: 'erp-orders', version: 2, app: { exe: 'ErpDemo.exe' },
      steps: [{ intent: 'Search', fill: { field: { uia: { path: [{ controlType: 'Edit', automationId: 'q' }] } }, value: 'ACME' } }],
    };
    const RUNNER = { url: 'wss://runner.example.com:8765', token: 'runner-token-1', fingerprint: 'ab'.repeat(32) };
    for (const policy of POLICIES) {
      if (policy) vi.stubEnv('RPA_POLICY', JSON.stringify(policy));
      else vi.unstubAllEnvs();
      const base = fakeEngine(() => scriptOk());
      let ran = 0;
      const engine = {
        ...base,
        // The engine's desktop trust gate comes before the runner is reached: a run it lets through is counted.
        runDesktopTask: async (input: { script: unknown; trust: TaskInput['trust'] }) => {
          const gate = base.checkDesktopTrust(input.script, input.trust);
          if (!gate.ok) return taskFail('script_untrusted', gate.message) as never;
          ran++;
          return taskFail('incomplete', 'ran') as never;
        },
      };
      const row = { name: 'erp-orders', version: 2, steps: JSON.stringify(DESKTOP), signature: OLD, approvedBy: APPROVER };
      const { h } = ctx(answering([{ json: row }]), { params: params({ runsOn: 'desktop', botName: 'erp-orders' }), credentials: { rpaDesktopRunnerApi: RUNNER, ...WITH_SIGNING }, credentialIds: {} });
      const [data] = await executeRunSteps(h, engine);
      const label = JSON.stringify(policy ?? null);
      expect(errorOf(data[0]), label).toBe(NOT_KEY_PAIR);
      expect(details(data[0]), label).toMatchObject({ code: 'script_untrusted' });
      expect(ran, label).toBe(0);
      expect(base.calls, label).toHaveLength(0);
    }
  });
});
