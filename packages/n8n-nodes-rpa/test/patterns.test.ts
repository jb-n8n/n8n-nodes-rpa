// The workflow patterns (template-src/patterns/<name>/) and `npx n8n-nodes-rpa workflow new`: each pattern's Workflow
// SDK code builds and validates offline with @n8n/workflow-sdk as the n8n MCP's create_workflow_from_code does, its JSON
// is what the code builds and imports as a well-formed workflow, and it runs only approved steps: no Sign Steps, no
// approver, Run steps with Steps From → An Approved Bot, every setting that must be typed literal at its default, no secret.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateWorkflow } from '@n8n/workflow-sdk';
import { USE_CASE_WORDS } from 'n8n-rpa-engine';
import { Workflow, type INodeParameters, type INodeProperties, type INodeTypes } from 'n8n-workflow';
import { afterAll, describe, expect, it } from 'vitest';
import { LOG_FAILED_ROW, LOG_RUN_ROW, STOP_MESSAGE } from '../nodes/Playwright/import/workflow.js';
import { PAYLOAD_HINT, SUBMITTED_DEFAULT } from '../nodes/Playwright/description/queues.js';
import { loadControlProtocol } from '../nodes/Playwright/control.js';
import { causeOf, GUIDANCE, NO_FREE_MACHINE_GUIDANCE } from '../nodes/Playwright/guidance.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { repairStopFields } from '../nodes/Playwright/operations/runDesktopSteps.js';
import { RpaQueueTrigger } from '../nodes/RpaQueueTrigger/RpaQueueTrigger.node.js';
import { SIGNING_REQUIRED_DESKTOP_REPAIR } from '../nodes/Playwright/policy.js';
import { approvedStepsCall, approvedStepsPicker, RUN_TABLE, RUN_TABLE_COLUMNS, STEPS_TABLE, STEPS_TABLE_COLUMNS } from '../nodes/Playwright/rows.js';
import { builderOf, patternJson, readPatterns } from '../scripts/build-patterns.mjs';
import { EXIT } from '../setup/envelope.mjs';
import { BOT_NAME, BOT_TOKEN, codeFor, PATTERNS, workflowFor, workflowNew } from '../setup/patterns.mjs';
import { WORKFLOW_NEW_USAGE } from '../setup/options.mjs';
import { tablesNotMadeFirst } from './tables-made-first.js';
import { evaluate } from './template-harness.js';

interface Node { id: string; name: string; type: string; typeVersion: number; position: [number, number]; parameters: Record<string, unknown>; credentials?: Record<string, unknown>; disabled?: boolean; onError?: string; executeOnce?: boolean; notes?: string }
interface Flow { name: string; nodes: Node[]; connections: Record<string, Record<string, { node: string; type: string; index: number }[][]>>; settings?: Record<string, unknown> }

const RPA = 'n8n-nodes-rpa.playwright';
const STICKY = 'n8n-nodes-base.stickyNote';
const description = new Playwright().description;
const OPTION_NAMES = new Set(((description.properties.find((p) => p.name === 'options')?.options ?? []) as INodeProperties[]).map((o) => o.name));
const PARAMETER_NAMES = new Set(description.properties.map((p) => p.name));
/**
 * n8n's node types as the MCP's validation gets them: the RPA node's real description, nothing else known. (The SDK has
 * its own n8n-workflow, 2.45's, so the type is the SDK's.)
 */
const nodeTypesProvider = {
  getByName: (type: string) => (type === RPA ? { description } : undefined),
  getByNameAndVersion: (type: string) => (type === RPA ? { description } : undefined),
  getKnownTypes: () => ({}),
} as unknown as NonNullable<Parameters<typeof validateWorkflow>[1]>['nodeTypesProvider'];

/** The bots on a schedule, each with its run log. */
const NAMES = ['bot-with-repair', 'desktop-bot', 'desktop-bot-with-repair', 'many-logins-code-export', 'one-bot-schedule'];
/** The bots that repair themselves with AI: Run steps has Data, Repaired Steps and error. */
const REPAIRS = ['bot-with-repair', 'desktop-bot-with-repair'];
/**
 * The work queue patterns: one adds the work from a table, one takes a request on a webhook and answers its status, and
 * two work it (desktop steps, browser steps).
 */
const QUEUE_NAMES = ['queue-add-items', 'queue-submit-and-status', 'queue-work-items', 'queue-work-items-browser'];
const ALL = [...NAMES, ...QUEUE_NAMES].sort();
/** The patterns that only add work and run no steps. */
const ADDS_ONLY = ['queue-add-items', 'queue-submit-and-status'];
/** The patterns whose workflow runs the bot's steps: every one but those that only add work. */
const RUNS_STEPS = ALL.filter((n) => !ADDS_ONLY.includes(n));
const TRIGGER = 'n8n-nodes-rpa.rpaQueueTrigger';
const WEBHOOK = 'n8n-nodes-base.webhook';
/** The trigger's own most for Items at Once, as its field says: the queue patterns set it, so the queue's limit on runs at once decides. */
const ITEMS_AT_ONCE_MOST = new RpaQueueTrigger().description.properties.find((p) => p.name === 'itemsAtOnce')?.typeOptions?.maxValue;
/** Each pattern's workflow name: the bot's, and what queue-add-items and queue-submit-and-status do after it. */
const workflowName = (name: string, bot: string) =>
  ({ 'queue-add-items': `RPA bot: ${bot}, add to queue`, 'queue-submit-and-status': `RPA bot: ${bot}, submit and status` })[name] ?? `RPA bot: ${bot}`;
const BOT = 'line-item export';
/** The codes of a Run Steps error that queue-work-items and queue-work-items-browser defer: a run refused for lack of capacity. */
const CAPACITY_REFUSALS = ['busy'];
const built = readPatterns();
const flowOf = (name: string): Flow => workflowFor(PATTERNS.find((p) => p.name === name)!, BOT) as Flow;
const byName = (w: Flow, name: string): Node => {
  const n = w.nodes.find((x) => x.name === name);
  if (!n) throw new Error(`no node named "${name}" (have: ${w.nodes.map((x) => x.name).join(', ')})`);
  return n;
};
const targets = (w: Flow, from: string, output = 0, type = 'main') => (w.connections[from]?.[type]?.[output] ?? []).map((c) => c.node);
const rpaNodes = (w: Flow) => w.nodes.filter((n) => n.type === RPA);
/**
 * A pattern's workflow as a graph: a node by its name, the nodes an output of a node leads to, and the path from an output
 * of a node, one node after the other while each leads to one, up to the first If node (included).
 */
const graph = (name: string) => {
  const w = flowOf(name);
  const next = (from: string, output = 0) => targets(w, from, output);
  const path = (from: string, output = 0) => {
    const out: string[] = [];
    for (let at = next(from, output); at.length === 1 && !out.includes(at[0]); at = next(at[0])) {
      out.push(at[0]);
      if (byName(w, at[0]).type === 'n8n-nodes-base.if') break;
    }
    return out;
  };
  return { node: (n: string) => byName(w, n), next, path };
};
/** Every string in a value, with its path. */
function strings(value: unknown, path = ''): [string, string][] {
  if (typeof value === 'string') return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => strings(v, `${path}[${i}]`));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => strings(v, path ? `${path}.${k}` : k));
  return [];
}
const options = (n: Node) => (n.parameters.options ?? {}) as Record<string, unknown>;
/**
 * Run steps as every pattern that runs steps sets it: Steps From → An Approved Bot, the bot's name typed in Bot Name, and
 * RPA: Approved steps picked from the list in Approved Steps Workflow (setup fills its id).
 */
const APPROVED_RUN = { operation: 'runSteps', stepsFrom: 'approved', botName: BOT, approvedStepsWorkflow: approvedStepsPicker(undefined) };
/** What Steps From → An Approved Bot hides on Run Steps, as the node's description says: no pattern sets any of it. */
const hiddenWhenApproved = (props: INodeProperties[], key: string) =>
  props.filter((p) => ((p.displayOptions?.hide?.[key] ?? []) as unknown[]).includes('approved')).map((p) => p.name);
const HIDDEN_FIELDS = hiddenWhenApproved(description.properties, 'stepsFrom');
const HIDDEN_OPTIONS = hiddenWhenApproved((description.properties.find((p) => p.name === 'options')?.options ?? []) as INodeProperties[], '/stepsFrom');
/** Text with its line breaks and comment marks as single spaces: a sentence may wrap. */
const oneLine = (text: string) => text.replace(/\n(\/\/)?/g, ' ').replace(/\s+/g, ' ');

describe('the patterns: SDK code the MCP takes, JSON n8n imports', () => {
  it('are the nine patterns, each with its code and the JSON its code builds (pnpm --filter n8n-nodes-rpa templates writes it)', () => {
    expect(built.map((p) => p.name)).toEqual(ALL);
    expect(PATTERNS.map((p) => p.name).sort()).toEqual(ALL);
    for (const p of built) {
      expect(p.before, `template-src/patterns/${p.name}/workflow.json is stale: run pnpm --filter n8n-nodes-rpa templates`).toBe(p.after);
      const own = PATTERNS.find((x) => x.name === p.name)!;
      expect(own.code).toBe(p.code);
      expect(own.json).toBe(p.after);
      // The usage lists each one.
      expect(WORKFLOW_NEW_USAGE).toMatch(new RegExp(`^ +${p.name} `, 'm'));
    }
  });

  it.each(ALL)('%s builds and validates as create_workflow_from_code does: no error, no warning', (name) => {
    const { code } = built.find((p) => p.name === name)!;
    const builder = builderOf(code);
    const graph = builder.validate({ nodeTypesProvider });
    expect(graph.errors).toEqual([]);
    expect(graph.warnings).toEqual([]);
    const json = validateWorkflow(builder.toJSON(), { nodeTypesProvider, allowDisconnectedNodes: true, allowNoTrigger: true });
    expect(json.errors).toEqual([]);
    expect(json.warnings).toEqual([]);
    // The bot's name is in one place only: the line workflow new writes it into.
    expect(code.split(BOT_TOKEN)).toHaveLength(2);
    expect(code).toContain(`const BOT = '${BOT_TOKEN}';`);
    // With a name in, it builds the same workflow with that name (and the pattern's stamp, which its JSON carries).
    expect(patternJson(name, codeFor(PATTERNS.find((p) => p.name === name)!, BOT))).toEqual(flowOf(name));
  });

  it.each(ALL)('%s imports as a well-formed workflow', (name) => {
    const w = flowOf(name);
    expect(w.name).toBe(workflowName(name, BOT));
    expect(w).not.toHaveProperty('id');
    expect(w.settings).toMatchObject({ executionOrder: 'v1' });
    expect(new Set(w.nodes.map((n) => n.name)).size).toBe(w.nodes.length);
    expect(new Set(w.nodes.map((n) => n.id)).size).toBe(w.nodes.length);
    for (const [from, byType] of Object.entries(w.connections)) {
      expect(byName(w, from).type).not.toBe(STICKY);
      for (const [type, outputs] of Object.entries(byType)) for (const out of outputs) for (const c of out) {
        expect(byName(w, c.node).type).not.toBe(STICKY);
        expect(c.type).toBe(type);
      }
    }
    for (const m of JSON.stringify(w.nodes).matchAll(/\$\('([^']+)'\)/g)) byName(w, m[1]);
    expect(tablesNotMadeFirst(w as never)).toEqual([]);
    // n8n loads it: every node, with the RPA node's real description.
    const types = { getByName: (t: string) => (t === RPA ? { description } : { description: { properties: [], inputs: ['main'], outputs: ['main'], version: 1 } }), getByNameAndVersion: (t: string) => (t === RPA ? { description } : { description: { properties: [], inputs: ['main'], outputs: ['main'], version: 1 } }), getKnownTypes: () => ({}) } as unknown as INodeTypes;
    const loaded = new Workflow({ nodes: structuredClone(w.nodes) as never, connections: w.connections as never, active: false, nodeTypes: types });
    for (const n of rpaNodes(w)) {
      // What n8n keeps of the RPA node's parameters is what the pattern gives it: nothing is dropped as not shown.
      expect(loaded.getNode(n.name)!.parameters).toMatchObject(n.parameters as INodeParameters);
      for (const key of Object.keys(n.parameters)) expect(PARAMETER_NAMES, `${n.name}: ${key}`).toContain(key);
      for (const key of Object.keys(options(n))) expect(OPTION_NAMES, `${n.name}: options.${key}`).toContain(key);
      // A bot on a schedule: every RPA node's failure reaches the run log. The queue patterns: the work queue tests below.
      if (NAMES.includes(name)) expect(n.onError).toBe('continueErrorOutput');
    }
    // The tables: only their own columns.
    const columns: Record<string, string[]> = { [STEPS_TABLE]: STEPS_TABLE_COLUMNS.map((c) => c.name), [RUN_TABLE]: RUN_TABLE_COLUMNS.map((c) => c.name) };
    for (const n of w.nodes.filter((x) => x.type === 'n8n-nodes-base.dataTable' && x.parameters.resource === 'row' && !['Get accounts', 'Get work'].includes(x.name))) {
      const p = n.parameters as { dataTableId: { value: string }; filters?: { conditions: { keyName: string }[] }; columns?: { schema?: { id: string }[] } };
      expect(columns[p.dataTableId.value], n.name).toBeDefined();
      for (const c of p.filters?.conditions ?? []) expect(columns[p.dataTableId.value]).toContain(c.keyName);
      expect((p.columns?.schema ?? []).map((s) => s.id), n.name).toEqual(p.columns?.schema ? columns[RUN_TABLE] : []);
    }
    // Words a person reads: no use-case word, and Playwright only where it is a stored identifier.
    for (const n of w.nodes) {
      expect(n.name).not.toMatch(USE_CASE_WORDS);
      expect(`${n.notes ?? ''} ${String(n.parameters.content ?? '')}`, n.name).not.toMatch(USE_CASE_WORDS);
    }
    expect(JSON.stringify(w).replaceAll(RPA, '').replaceAll(STEPS_TABLE, '').replaceAll(RUN_TABLE, '').match(/playwright/gi) ?? []).toEqual([]);
    // No sticky covers a node.
    for (const st of w.nodes.filter((n) => n.type === STICKY)) {
      const [x, y] = st.position;
      const { width = 240, height = 160 } = st.parameters as { width?: number; height?: number };
      for (const n of w.nodes.filter((m) => m.type !== STICKY)) expect(n.position[0] + 100 > x && n.position[0] < x + width && n.position[1] + 100 > y && n.position[1] < y + height, `${st.name} covers ${n.name}`).toBe(false);
    }
  });

  it.each(NAMES)('%s runs the approved row of its bot, on a schedule, with the run log', (name) => {
    const w = flowOf(name);
    const [run] = rpaNodes(w);
    expect(rpaNodes(w)).toHaveLength(1);
    expect(run.name).toBe('Run steps');
    // Triggers: by hand and on a schedule (on), each through the run log's table first.
    expect(byName(w, 'On a schedule')).toMatchObject({ type: 'n8n-nodes-base.scheduleTrigger' });
    expect(byName(w, 'On a schedule').disabled).toBeUndefined();
    for (const t of ['Run the bot', 'On a schedule']) expect(targets(w, t)).toEqual(['Create run log table']);
    // The approved row: Run steps asks RPA: Approved steps for the newest active version of this bot itself (Steps From
    // → An Approved Bot). No node reads it for Run steps, and the bot reads and makes no steps table.
    expect(w.nodes.map((n) => n.name)).not.toContain('Get active steps');
    expect(w.nodes.filter((n) => n.type === 'n8n-nodes-base.executeWorkflow' && JSON.stringify(n.parameters).includes('"active"'))).toEqual([]);
    expect(JSON.stringify(w.nodes.filter((n) => n.type === 'n8n-nodes-base.dataTable'))).not.toContain(STEPS_TABLE);
    expect(run.parameters).toMatchObject(APPROVED_RUN);
    for (const key of HIDDEN_FIELDS) expect(run.parameters, key).not.toHaveProperty(key);
    for (const key of HIDDEN_OPTIONS) expect(options(run), `options.${key}`).not.toHaveProperty(key);
    // The run log, as the workflow the import form hands over writes it. A bot that repairs itself says first, in a
    // failure's message, which repaired version waits for approval (Waiting version first, below).
    const errorOutput = REPAIRS.includes(name) ? 2 : 1;
    expect(targets(w, 'Run steps', 0)).toContain('Log run');
    if (REPAIRS.includes(name)) {
      expect(targets(w, 'Run steps', errorOutput)).toEqual(['Waiting version first']);
      expect(targets(w, 'Waiting version first')).toEqual(['Log failed run']);
    } else expect(targets(w, 'Run steps', errorOutput)).toEqual(['Log failed run']);
    expect(targets(w, 'Log run')).toEqual(['Write run row']);
    expect(targets(w, 'Log failed run')).toEqual(['Write failed run row']);
    expect(targets(w, 'Write failed run row')).toEqual(['Stop and Error']);
    expect(byName(w, 'Log run').parameters.jsonOutput).toBe(LOG_RUN_ROW);
    expect(byName(w, 'Log failed run').parameters.jsonOutput).toBe(LOG_FAILED_ROW);
    expect(byName(w, 'Stop and Error').parameters.errorMessage).toBe(STOP_MESSAGE);
    for (const write of ['Write run row', 'Write failed run row']) expect(byName(w, write).parameters).toMatchObject({ resource: 'row', operation: 'insert', dataTableId: { value: RUN_TABLE }, columns: { mappingMode: 'autoMapInputData' } });
    expect(byName(w, 'Write failed run row').onError).toBe('continueRegularOutput');
  });
});

describe('the patterns run only approved steps', () => {
  const SIGN_FIELDS = ['approved', 'approverFrom', 'approvalFormPage', 'approverId', 'approverAllowlist', 'writeSteps', 'optionalGroups', 'allowedRequests', 'checkOnly'];

  it.each(ALL)('%s: no Sign Steps node, no approver field, no address', (name) => {
    const w = flowOf(name);
    for (const n of rpaNodes(w)) {
      expect(n.parameters.operation).not.toBe('signSteps');
      for (const f of SIGN_FIELDS) expect(n.parameters, `${n.name}: ${f}`).not.toHaveProperty(f);
    }
    expect(JSON.stringify(w)).not.toMatch(/approverAllowlist|approvalFormPage|approverId|"signSteps"/);
    expect(JSON.stringify(w)).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(built.find((p) => p.name === name)!.code).not.toMatch(/signSteps|approverAllowlist|[\w.+-]+@[\w-]+\.[\w.]+/);
  });

  it.each(ALL)('%s: every setting that must be typed is typed, at its default; Options is never one expression', (name) => {
    expect(rpaNodes(flowOf(name)).filter((n) => n.parameters.operation === 'runSteps')).toHaveLength(RUNS_STEPS.includes(name) ? 1 : 0);
    for (const n of rpaNodes(flowOf(name))) {
      // The work queue operations have no Options and no steps.
      if (n.parameters.operation === 'runSteps') {
        // The approved version of the bot, fetched by the node: the name and the workflow typed, never an expression. No
        // Steps, Signature or Approved By mapped from a read of the steps (Steps From → An Approved Bot hides them).
        expect(n.parameters).toMatchObject(APPROVED_RUN);
        expect(HIDDEN_FIELDS).toEqual(expect.arrayContaining(['steps', 'requireSignedSteps', 'signature', 'approvedBy']));
        expect(HIDDEN_OPTIONS).toEqual(expect.arrayContaining(['name', 'expectedVersion', 'allowUnsignedWrites']));
        for (const key of HIDDEN_FIELDS) expect(n.parameters, `${n.name}: ${key}`).not.toHaveProperty(key);
        for (const key of HIDDEN_OPTIONS) expect(options(n), `${n.name}: options.${key}`).not.toHaveProperty(key);
        expect(typeof n.parameters.options).toBe('object');
      } else expect(n.parameters, n.name).not.toHaveProperty('options');
      const o = options(n);
      for (const key of ['allowPrivateNetwork', 'allowUnsignedWrites', 'deliverUnconfirmed', 'breakerResetKey', 'repairResetKey', 'showModelScreenshots', 'tryOnly', 'signInsPerHour']) {
        expect(o, `${n.name}: options.${key}`).not.toHaveProperty(key);
      }
      // The One-Time Code Workflow, where it is: the workflow picker, typed, empty until it is filled in.
      if ('codeWorkflowId' in o) expect(o.codeWorkflowId).toEqual({ __rl: true, mode: 'list', value: '', cachedResultName: 'RPA: One-time sign-in code' });
      // No setting at all is an expression where n8n refuses one (noDataExpression).
      const literalOnly = description.properties.filter((p) => p.noDataExpression).map((p) => p.name);
      for (const key of literalOnly) if (key in n.parameters) expect(String(n.parameters[key]), key).not.toMatch(/^=/);
    }
  });

  it.each(ALL)('%s: holds no secret: no credential value, no typed password, credentials only as placeholders', (name) => {
    const w = flowOf(name);
    for (const n of w.nodes) expect(n.credentials ?? {}, n.name).toEqual({});
    for (const [path, value] of strings(w.nodes.map((n) => n.parameters))) {
      const key = path.split('.').pop() ?? '';
      // Lock Token is the claimed item's, read from the RPA Queue Trigger: no secret is typed there.
      if (key.endsWith('lockToken')) expect(value, path).toBe("={{ $('RPA Queue Trigger').first().json.lockToken }}");
      else if (/password|secret|token|totp/i.test(key)) expect(value, path).toBe('');
    }
    for (const n of rpaNodes(w)) {
      for (const v of ((options(n).variables as { values?: { name: string; value: string }[] } | undefined)?.values ?? [])) expect(v.value).toMatch(/^$|^=\{\{ \$json\.\w+ \}\}$/);
    }
    const { code } = built.find((p) => p.name === name)!;
    // In the code, every credential is newCredential('<display name>') with no id: it is bound by id when filled in.
    const creds = [...code.matchAll(/newCredential\(([^)]*)\)/g)].map((m) => m[1]);
    expect(creds.length).toBeGreaterThan(0);
    for (const c of creds) expect(c).toMatch(/^'[^',]+'$/);
  });
});

describe('many-logins-code-export', () => {
  const w = flowOf('many-logins-code-export');
  const run = byName(w, 'Run steps');

  it('loops over the logins: Get accounts (the person\'s, off until picked) gives one item each, and Run steps runs every item', () => {
    expect(targets(w, 'Create run log table')).toEqual(['Get accounts']);
    expect(targets(w, 'Get accounts')).toEqual(['Run steps']);
    expect(byName(w, 'Get accounts')).toMatchObject({ disabled: true, parameters: { resource: 'row', operation: 'get', returnAll: true, dataTableId: { value: '' } } });
    expect(run.executeOnce).toBeUndefined();
    // Every login runs the one approved version of the bot, which Run steps fetches itself, not from the login's item.
    expect(run.parameters).toMatchObject(APPROVED_RUN);
    expect(run.parameters).not.toHaveProperty('steps');
  });

  it('takes the code from the One-Time Code Workflow and makes exports optional through Options → Variables', () => {
    expect(options(run).codeWorkflowId).toMatchObject({ __rl: true, value: '' });
    expect(options(run).variables).toEqual({ values: [{ name: 'exportSales', value: '={{ $json.exportSales }}' }] });
  });

  it('writes each file to /home/node/.n8n-files, named after its login, and saves no execution data', () => {
    expect(targets(w, 'Run steps', 0)).toEqual(['Log run', 'One item per file']);
    expect(byName(w, 'One item per file')).toMatchObject({ type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'files', include: 'selectedOtherFields', fieldsToInclude: 'account, name, version, hash', options: { includeBinary: true } } });
    expect(targets(w, 'One item per file')).toEqual(['Write the export']);
    const write = byName(w, 'Write the export');
    expect(write).toMatchObject({ type: 'n8n-nodes-base.readWriteFile', parameters: { operation: 'write', dataPropertyName: '={{ $json.files.binaryProperty }}' } });
    expect(write.parameters.fileName).toMatch(/^=\/home\/node\/\.n8n-files\/\{\{/);
    expect(w.settings).toMatchObject({ saveDataErrorExecution: 'none', saveDataSuccessExecution: 'none', saveManualExecutions: false });
  });

  it('a file that cannot be written (a folder that is not there) is a run log row, and the run goes on to the failed logins', () => {
    // n8n runs Run steps' branches top to bottom (executionOrder v1): the exports before the failed logins, whose
    // branch ends in Stop and Error. A write that stopped the run there left the failed logins out of the run log.
    expect(byName(w, 'One item per file').position[1]).toBeLessThan(byName(w, 'Log failed run').position[1]);
    const write = byName(w, 'Write the export');
    expect(write.onError).toBe('continueErrorOutput');
    expect(targets(w, 'Write the export', 0)).toEqual([]);
    expect(targets(w, 'Write the export', 1)).toEqual(['Log failed export']);
    expect(targets(w, 'Log failed export')).toEqual(['Write failed export row']);
    // It does not stop the run: the failed logins' branch comes after, and ends it.
    expect(targets(w, 'Write failed export row')).toEqual([]);
    expect(byName(w, 'Write failed export row')).toMatchObject({
      onError: 'continueRegularOutput',
      parameters: { resource: 'row', operation: 'insert', dataTableId: { value: RUN_TABLE }, columns: { mappingMode: 'autoMapInputData' } },
    });
    // The item n8n gives on the error output: the input item (the login, its file, and the name, version and hash of the
    // steps that ran, which One item per file keeps from Run steps' Data) with the error.
    const item = { account: 'pine-ops', name: BOT, version: 3, hash: 'h3', files: { fileName: 'sales.csv', binaryProperty: 'data' }, error: 'The file "/home/node/.n8n-files/portal-b/pine-ops_sales.csv" is not writable.' };
    const all = RUN_TABLE_COLUMNS.map((c) => ({ name: c.name }));
    const ran: Record<string, Record<string, unknown>> = { 'Create run log table': { columns: all } };
    const scope = (json: Record<string, unknown>, have = ran) => ({ $json: json, $execution: { id: '77' }, $: (name: string) => ({ first: () => ({ json: have[name] ?? {} }) }) });
    const row = evaluate(String(byName(w, 'Log failed export').parameters.jsonOutput), scope(item)) as Record<string, unknown>;
    expect(row).toMatchObject({ name: BOT, code: 'config_error', account: 'pine-ops', file: 'sales.csv', version: 3, hash: 'h3', executionId: '77' });
    expect(row.message).toBe('Write the export did not write sales.csv of pine-ops: The file "/home/node/.n8n-files/portal-b/pine-ops_sales.csv" is not writable.');
    expect(String(row.guidance)).toMatch(/Write the export.+File Path and Name.+\/home\/node\/\.n8n-files.+a folder that is there/);
    expect(Object.keys(row).sort()).toEqual(RUN_TABLE_COLUMNS.map((c) => c.name).sort());
    // Only the columns the table has (one made by an earlier version has fewer); an error given as an object.
    const fewer = evaluate(String(byName(w, 'Log failed export').parameters.jsonOutput), scope({ account: 'pine-ops', name: BOT, error: { message: 'no access' } }, { ...ran, 'Create run log table': { columns: [{ name: 'name' }, { name: 'code' }, { name: 'message' }] } }));
    expect(fewer).toEqual({ name: BOT, code: 'config_error', message: 'Write the export did not write the file of pine-ops: no access' });
  });
});

describe('desktop-bot, bot-with-repair and desktop-bot-with-repair', () => {
  it('desktop-bot runs on the RPA Desktop Runner, with no browser credential', () => {
    const run = byName(flowOf('desktop-bot'), 'Run steps');
    expect(run.parameters).toMatchObject({ runsOn: 'desktop', aiRepair: false });
    expect(built.find((p) => p.name === 'desktop-bot')!.code).toMatch(/rpaDesktopRunnerApi: newCredential\('RPA Desktop Runner'\)/);
    expect(built.find((p) => p.name === 'desktop-bot')!.code).not.toMatch(/playwrightBrowserApi|playwrightSiteLoginApi/);
    // Its AI Repair is off: the sticky sends a bot that repairs itself to the pattern that wires it.
    expect(String(byName(flowOf('desktop-bot'), 'Fill in').parameters.content)).toContain('For a bot that repairs itself with AI, use the desktop-bot-with-repair pattern instead.');
  });

  it('bot-with-repair: a chat model on Run steps, AI Repair off while a repaired version waits, repairs to RPA: Approve by email without waiting', () => {
    const w = flowOf('bot-with-repair');
    expect(targets(w, 'Chat model', 0, 'ai_languageModel')).toEqual(['Run steps']);
    expect(byName(w, 'Run steps').parameters.aiRepair).toBe("={{ $('Get pending').all().filter(i => i.json.hash && DateTime.fromISO(i.json.expiresAt) > $now).length === 0 }}");
    expect(byName(w, 'Get pending').parameters).toEqual(approvedStepsCall(undefined, BOT, 'pending'));
    // Get pending may give several rows: Run steps runs once for them all.
    expect(byName(w, 'Run steps').executeOnce).toBe(true);
    expect(targets(w, 'Run steps', 1)).toEqual(['Approve steps']);
    expect(byName(w, 'Approve steps').parameters).toMatchObject({ workflowId: { value: '', cachedResultName: 'RPA: Approve by email' }, options: { waitForSubWorkflow: false } });
    // n8n gives Run steps three outputs here: Data, Repaired Steps and error.
    expect(Object.keys(w.connections['Run steps'].main)).toHaveLength(3);
  });

  it('desktop-bot-with-repair: desktop steps on the RPA Desktop Runner, a chat model, the same Get pending guard as bot-with-repair, repairs to RPA: Approve by email without waiting', () => {
    const w = flowOf('desktop-bot-with-repair');
    const run = byName(w, 'Run steps');
    expect(run.parameters).toMatchObject({ runsOn: 'desktop', goal: '' });
    expect(run.parameters).not.toHaveProperty('desktopConnection');
    // The guard: AI Repair is off while a repaired version waits, with the expression of bot-with-repair.
    expect(run.parameters.aiRepair).toBe(byName(flowOf('bot-with-repair'), 'Run steps').parameters.aiRepair);
    expect(byName(w, 'Get pending').parameters).toEqual(approvedStepsCall(undefined, BOT, 'pending'));
    expect(byName(w, 'Get pending').executeOnce).toBe(true);
    expect(targets(w, 'Create run log table')).toEqual(['Get pending']);
    expect(targets(w, 'Get pending')).toEqual(['Run steps']);
    // Get pending may give several rows: Run steps runs once for them all.
    expect(run.executeOnce).toBe(true);
    expect(targets(w, 'Chat model', 0, 'ai_languageModel')).toEqual(['Run steps']);
    expect(byName(w, 'Chat model').type).toBe(byName(flowOf('bot-with-repair'), 'Chat model').type);
    expect(targets(w, 'Run steps', 1)).toEqual(['Approve steps']);
    expect(byName(w, 'Approve steps').parameters).toMatchObject({ workflowId: { value: '', cachedResultName: 'RPA: Approve by email' }, options: { waitForSubWorkflow: false } });
    expect(Object.keys(w.connections['Run steps'].main)).toHaveLength(3);
    const { code } = built.find((p) => p.name === 'desktop-bot-with-repair')!;
    expect(code).toMatch(/rpaDesktopRunnerApi: newCredential\('RPA Desktop Runner'\)/);
    expect(code).not.toMatch(/playwrightBrowserApi|playwrightSiteLoginApi|codeWorkflowId/);
    // The fill list: the desktop runner, the Goal, the model and the approval workflow, and no browser credential.
    const fill = PATTERNS.find((p) => p.name === 'desktop-bot-with-repair')!.fill;
    expect(fill.map((f) => `${f.node} ${f.field}`)).toEqual([
      'On a schedule rule', 'Get pending workflowId', 'Run steps approvedStepsWorkflow', 'Run steps credentials.rpaDesktopRunnerApi', 'Run steps credentials.rpaStepVerifyApi',
      'Run steps options.variables', 'Run steps goal', 'Chat model credentials.anthropicApi', 'Approve steps workflowId',
    ]);
    expect(fill.find((f) => f.node === 'Approve steps')!.why).toContain('Desktop steps are signed without an RPA Site Login, so it signs them whichever Site Login its Sign steps holds.');
  });

  it('desktop-bot-with-repair: a repair that stopped before a step that writes is logged and ends the run as not done, with what becomes of the work', () => {
    const w = flowOf('desktop-bot-with-repair');
    // The node: a desktop repair says where it stopped only when it stopped, and then gives no Data (runDesktopSteps.ts).
    expect(repairStopFields({ stopReason: null, stoppedAtStep: null, stopLine: '' })).toEqual({});
    expect(repairStopFields({ stopReason: 'declared_write', stoppedAtStep: 9, stopLine: 'x' })).toEqual({ stopReason: 'declared_write', stoppedAtStep: 9, stopLine: 'x' });
    // Approve steps passes the item on (n8n does not wait for the approval): Stopped before the end? reads its stopReason.
    expect(targets(w, 'Approve steps')).toEqual(['Stopped before the end?']);
    const stopped = byName(w, 'Stopped before the end?');
    expect(stopped).toMatchObject({ type: 'n8n-nodes-base.if', typeVersion: 2.2 });
    const condition = (stopped.parameters.conditions as { conditions: { leftValue: string; operator: { type: string; operation: string } }[] }).conditions[0];
    expect(condition.operator).toMatchObject({ type: 'boolean', operation: 'true' });
    expect(evaluate(condition.leftValue, { $json: { stopReason: 'declared_write', stoppedAtStep: 9 } })).toBe(true);
    expect(evaluate(condition.leftValue, { $json: { version: 4 } })).toBe(false);
    // True: the run log row, then the run ends as failed. False (the proof ran every step): Data has the values, and nothing more.
    expect(targets(w, 'Stopped before the end?', 0)).toEqual(['Log stopped run']);
    expect(targets(w, 'Stopped before the end?', 1)).toEqual([]);
    expect(targets(w, 'Log stopped run')).toEqual(['Write stopped run row']);
    expect(targets(w, 'Write stopped run row')).toEqual(['Not done, waits for approval']);
    expect(byName(w, 'Write stopped run row')).toMatchObject({ onError: 'continueRegularOutput', parameters: { resource: 'row', operation: 'insert', dataTableId: { value: RUN_TABLE }, columns: { mappingMode: 'autoMapInputData' } } });
    expect(byName(w, 'Not done, waits for approval').type).toBe('n8n-nodes-base.stopAndError');
    // What the person reads: the work was NOT done, the repaired version waits for approval, and what becomes of this run.
    const item = { name: 'erp-post', baseVersion: 3, version: 4, stopReason: 'declared_write', stoppedAtStep: 9, llmTokens: 2100 };
    const ran: Record<string, Record<string, unknown>> = { 'Create run log table': { columns: RUN_TABLE_COLUMNS.map((c) => ({ name: c.name })) }, 'Stopped before the end?': item };
    const scope = { $json: item, $execution: { id: '91' }, $: (name: string) => ({ first: () => ({ json: ran[name] ?? {} }) }) };
    const said = 'Not done: the app changed, and erp-post stopped before step 9, so the work of this run was not done. AI repair made version 4 of the steps, which waits for approval by email and does not run before. This run is not tried again: while version 4 waits, a run meets the same change and fails; once it is approved, the next run uses it, on the schedule or when someone runs the bot.';
    expect(evaluate(String(byName(w, 'Not done, waits for approval').parameters.errorMessage), scope)).toBe(said);
    const row = evaluate(String(byName(w, 'Log stopped run').parameters.jsonOutput), scope) as Record<string, unknown>;
    expect(row).toEqual({
      name: 'erp-post', code: '', message: said, guidance: 'Approve or reject version 4 from the approval email. Once it is approved, run the bot again if the work of this run cannot wait for the schedule.',
      // The hash of version 3 is not on Repaired Steps' item (its hash is version 4's): the row leaves it empty.
      file: '', account: '', lane: 'agent', version: 3, hash: '', confirmed: null, rowCount: null, durationMs: null, llmTokens: 2100, executionId: '91',
    });
    // Only the columns the table has, as every run log row.
    const fewer = evaluate(String(byName(w, 'Log stopped run').parameters.jsonOutput), { ...scope, $: (name: string) => ({ first: () => ({ json: name === 'Create run log table' ? { columns: [{ name: 'name' }, { name: 'message' }] } : ran[name] ?? {} }) }) });
    expect(fewer).toEqual({ name: 'erp-post', message: said });
    // The sticky says the three outcomes and where a form's answer goes.
    const sees = oneLine(String(byName(w, 'What a person sees').parameters.content));
    for (const text of ['**Done** (Data)', '**Stopped, waiting for approval**', 'so the work of this run was not done', 'The approval does not run the bot; the next run after it uses the approved version.', '**Failed** (error)',
      'With a Form Trigger in place of the schedule, answer at the end of each branch, never before the run: for stopped, say the work was NOT done, that repaired steps wait for approval by email, and to send it again once they are approved.']) {
      expect(sees, text).toContain(text);
    }
  });

  it.each(REPAIRS)('%s: a run that fails while a repaired version waits for approval says so first, in its message, its run log row and Stop and Error', (name) => {
    const w = flowOf(name);
    const first = byName(w, 'Waiting version first');
    expect(first).toMatchObject({ type: 'n8n-nodes-base.set', parameters: { mode: 'raw' } });
    expect(first.executeOnce).toBeUndefined();
    const NOW = new Date('2026-12-04T10:00:00.000Z');
    const failed = { message: 'Step 7 (Click Search): no element matched', details: { code: 'drift_detected', name: BOT, guidance: 'Correct that step.', lane: 'script', version: 1, hash: 'h1' } };
    const pending = (rows: Record<string, unknown>[]) => ({
      $json: failed, $now: NOW, DateTime: { fromISO: (v: unknown) => new Date(String(v)) },
      $: (node: string) => { expect(node).toBe('Get pending'); return { all: () => rows.map((json) => ({ json })) }; },
    });
    const waits = [{ name: BOT, version: 2, hash: 'h2', status: 'pending', expiresAt: '2026-12-06T10:00:00.000Z' }];
    const said = 'Version 2 of the steps waits for approval by email: this run met the same change and failed, and nothing is tried again until version 2 is approved. Step 7 (Click Search): no element matched';
    const out = evaluate(String(first.parameters.jsonOutput), pending(waits)) as Record<string, unknown>;
    expect(out).toEqual({ ...failed, message: said });
    // The run log row and Stop and Error take that message: the waiting version comes before the guidance.
    const columns = RUN_TABLE_COLUMNS.map((c) => ({ name: c.name }));
    const row = evaluate(String(byName(w, 'Log failed run').parameters.jsonOutput), { $json: out, $execution: { id: '17' }, $: () => ({ first: () => ({ json: { columns } }) }) }) as Record<string, unknown>;
    expect(row).toMatchObject({ code: 'drift_detected', message: said, guidance: 'Correct that step.' });
    const stop = evaluate(String(byName(w, 'Stop and Error').parameters.errorMessage), { $: () => ({ all: () => [{ json: row }] }) });
    expect(stop).toBe(`The run failed: drift_detected on ${BOT}. ${said}. What to do: Correct that step.`);
    // Another failure while a version waits: it says the version waits and that AI repair was off.
    const busy = evaluate(String(first.parameters.jsonOutput), { ...pending(waits), $json: { ...failed, details: { ...failed.details, code: 'runner_unavailable' } } }) as Record<string, unknown>;
    expect(busy.message).toBe('Version 2 of the steps waits for approval by email, so AI repair was off in this run. Step 7 (Click Search): no element matched');
    // Nothing waits (none, expired, a row without a hash): the item as it is.
    for (const rows of [[], [{ ...waits[0], expiresAt: '2026-12-01T10:00:00.000Z' }], [{ version: 2 }]]) {
      expect(evaluate(String(first.parameters.jsonOutput), pending(rows))).toEqual(failed);
    }
    // Several waiting: the newest.
    expect((evaluate(String(first.parameters.jsonOutput), pending([...waits, { ...waits[0], version: 3, hash: 'h3' }])) as Record<string, unknown>).message).toMatch(/^Version 3 of the steps waits for approval by email: /);
  });

  it('desktop-bot-with-repair says that under signing.required a desktop bot does not repair itself', () => {
    const p = PATTERNS.find((x) => x.name === 'desktop-bot-with-repair')!;
    // The node holds the repair back under signing.required, and the drift says why (runDesktopSteps.ts).
    expect(SIGNING_REQUIRED_DESKTOP_REPAIR).toMatch(/^AI repair did not run because signing\.required is true on this n8n instance/);
    expect(p.summary).toContain("Under the instance policy's signing.required a desktop bot does not repair itself: a change fails drift_detected.");
    expect(oneLine(String(byName(flowOf(p.name), 'Fill in').parameters.content))).toContain("Under the instance policy's signing.required a desktop bot does not repair itself: a change fails drift_detected.");
    expect(oneLine(p.code)).toContain("Under the instance policy's signing.required, a desktop bot does not repair itself");
  });
});

describe('the work queue patterns: queue-add-items adds the work, queue-work-items and queue-work-items-browser work it', () => {
  const ITEM_ID = "={{ $('RPA Queue Trigger').first().json.id }}";
  const LOCK_TOKEN = "={{ $('RPA Queue Trigger').first().json.lockToken }}";
  /** The two patterns that work the queue: desktop steps through RPA Control, and browser steps. */
  const WORKERS = ['queue-work-items', 'queue-work-items-browser'];
  /** The one condition of an If node: its expression and operator. */
  const conditionOf = (n: Node) => {
    const c = n.parameters.conditions as { combinator: string; conditions: { leftValue: string; operator: { type: string; operation: string } }[] };
    expect(c.combinator).toBe('and');
    expect(c.conditions).toHaveLength(1);
    expect(c.conditions[0].operator).toMatchObject({ type: 'boolean', operation: 'true' });
    return c.conditions[0].leftValue;
  };
  const QUEUE_DEFERS =
    'A run refused because no free machine or browser session took it defers the item for a minute or two with its attempt, so a short lack of capacity never fails it; '
    + 'after 30 deferrals (MAX_DEFERRALS in the code, Send to Review After on Defer a minute or two) RPA Queue puts it in review, with the reason that it was deferred too often and nothing ran, where a person runs it again.';
  /** The RPA nodes of a queue pattern that talk to RPA Queue, with the RPA Queue credential. */
  const QUEUE_NODE_NAMES = ['Add queue items', 'Defer a minute or two', 'Complete done', 'Complete business failure', 'Complete system failure'];
  /** A pattern's SDK code for one node, from its `node({` to the next one. */
  const nodeCode = (name: string, nodeName: string) => {
    const { code } = built.find((p) => p.name === name)!;
    const at = code.indexOf(`name: '${nodeName}'`);
    expect(at, `${name}: ${nodeName}`).toBeGreaterThan(-1);
    const start = Math.max(code.lastIndexOf('node({', at), code.lastIndexOf('trigger({', at));
    const end = code.slice(at).search(/\n(?:const |\/\/ \[)/);
    return code.slice(start, end < 0 ? undefined : at + end);
  };

  it('queue-add-items: on a schedule or by hand, Get work (the person\'s, off until picked) gives one queue item per row, each with its reference', () => {
    const w = flowOf('queue-add-items');
    for (const t of ['Run the bot', 'On a schedule']) expect(targets(w, t)).toEqual(['Get work']);
    expect(byName(w, 'Get work')).toMatchObject({ disabled: true, parameters: { resource: 'row', operation: 'get', returnAll: true, dataTableId: { value: '' } } });
    expect(targets(w, 'Get work')).toEqual(['Add queue items']);
    expect(rpaNodes(w).map((n) => n.name)).toEqual(['Add queue items']);
    const add = byName(w, 'Add queue items');
    // One item per row (no Execute Once), the queue left for the person, the row's reference and the row as the payload.
    expect(add.executeOnce).toBeUndefined();
    expect(add.parameters).toMatchObject({ operation: 'addQueueItems', queue: '', reference: '={{ $json.reference }}', payload: '={{ $json }}' });
    expect(add.parameters).not.toHaveProperty('queueOptions');
    // It runs no steps and reads no approved steps.
    expect(w.nodes.some((n) => n.type === 'n8n-nodes-base.executeWorkflow')).toBe(false);
    expect(PATTERNS.find((p) => p.name === 'queue-add-items')!.summary).toContain('adds one RPA Queue item per row, never twice for the same reference; queue-work-items or queue-work-items-browser works the queue.');
  });

  it('every queue pattern reads RPA Queue: the trigger at version 1.1 and the work queue nodes at 2.1, each with the RPA Queue credential; RPA Control only where machines run', () => {
    for (const name of ['queue-add-items', ...WORKERS]) {
      const w = flowOf(name);
      for (const n of rpaNodes(w).filter((x) => QUEUE_NODE_NAMES.includes(x.name))) {
        expect(n.typeVersion, `${name}: ${n.name}`).toBe(2.1);
        expect(nodeCode(name, n.name), `${name}: ${n.name}`).toContain("rpaQueueApi: newCredential('RPA Queue')");
        expect(nodeCode(name, n.name), `${name}: ${n.name}`).not.toContain('rpaControlApi');
        // No parameter says which credential a queue node reads.
        expect(n.parameters, `${name}: ${n.name}`).not.toHaveProperty('queueCredential');
      }
      const code = built.find((p) => p.name === name)!.code;
      const json = PATTERNS.find((p) => p.name === name)!.json;
      expect(json, name).not.toContain('queueCredential');
      expect(code, name).not.toContain('queueCredential');
      // The fill names the RPA Queue credential by its id, on the trigger or on Add queue items.
      const fill = PATTERNS.find((p) => p.name === name)!.fill.find((f) => f.field === 'credentials.rpaQueueApi')!;
      expect(fill, name).toMatchObject({ node: name === 'queue-add-items' ? 'Add queue items' : 'RPA Queue Trigger', decidedBy: 'agent' });
      expect(fill.why, name).toMatch(/^The RPA Queue credential whose client key names the queue\./);
    }
    for (const name of WORKERS) {
      expect(byName(flowOf(name), 'RPA Queue Trigger').typeVersion, name).toBe(1.1);
      expect(nodeCode(name, 'RPA Queue Trigger'), name).toContain("rpaQueueApi: newCredential('RPA Queue')");
      expect(nodeCode(name, 'RPA Queue Trigger'), name).not.toContain('rpaControlApi');
      expect(byName(flowOf(name), 'Run steps').typeVersion, name).toBe(2.1);
    }
    // queue-add-items and the browser worker hold no RPA Control at all; the desktop worker only on Run steps.
    for (const name of ['queue-add-items', 'queue-work-items-browser']) {
      const p = built.find((x) => x.name === name)!;
      expect(p.code, name).not.toContain('rpaControlApi');
      expect(PATTERNS.find((x) => x.name === name)!.fill.map((f) => f.field), name).not.toContain('credentials.rpaControlApi');
    }
    const desktop = built.find((x) => x.name === 'queue-work-items')!.code;
    expect(desktop.match(/rpaControlApi: newCredential\('RPA Control'\)/g)).toHaveLength(1);
    expect(nodeCode('queue-work-items', 'Run steps')).toContain("rpaControlApi: newCredential('RPA Control')");
    const control = PATTERNS.find((x) => x.name === 'queue-work-items')!.fill.filter((f) => f.field === 'credentials.rpaControlApi');
    expect(control.map((f) => f.node)).toEqual(['Run steps']);
    expect(control[0].why).toContain('The RPA Control credential whose client key names the pool');
  });

  it('queue-add-items: a row whose reference the queue holds is skipped, never added twice; a refused add stops the run as failed', () => {
    const w = flowOf('queue-add-items');
    const add = byName(w, 'Add queue items');
    expect(String(add.notes)).toMatch(/reference the queue holds already comes out with added false and the id of that item: skipped, never added twice/);
    expect(String(byName(w, 'Fill in').parameters.content)).toMatch(/Running it twice adds nothing twice: a row whose reference the queue holds already is skipped\. A row without a reference is added every time\./);
    // Data: each row's item, added or skipped; nothing more to do. error: the rows not added, and the run fails.
    expect(add.onError).toBe('continueErrorOutput');
    expect(targets(w, 'Add queue items', 0)).toEqual([]);
    expect(targets(w, 'Add queue items', 1)).toEqual(['Stop and Error']);
    const message = evaluate(String(byName(w, 'Stop and Error').parameters.errorMessage), { $json: { error: 'queue_not_found: no queue named work.' }, $input: { all: () => [{}, {}] } });
    expect(message).toBe('Add queue items did not add 2 of the rows. The first: queue_not_found: no queue named work. Running the workflow again is safe: a row whose reference the queue holds already is skipped, not added twice.');
    // The payload fill warns of secrets as the node does.
    expect(PATTERNS.find((p) => p.name === 'queue-add-items')!.fill.find((f) => f.field === 'payload')!.why).toContain(PAYLOAD_HINT);
  });

  it.each(WORKERS)('%s: the RPA Queue Trigger claims one item per execution; Run steps runs the approved steps and keeps the item locked', (name) => {
    const w = flowOf(name);
    const trigger = byName(w, 'RPA Queue Trigger');
    expect(trigger).toMatchObject({ type: TRIGGER, typeVersion: 1.1, parameters: { queue: '', itemsAtOnce: ITEMS_AT_ONCE_MOST } });
    expect(trigger.notes).toBe("Claims one item of the queue per execution. The queue's limit on runs at once decides how many run at the same time: set when the queue was made, changed with control feeds set. Lower Items at Once only to keep this workflow below it. A run that finds no free machine or browser session defers its item.");
    // No other trigger: an item comes only from a claim.
    expect(w.nodes.filter((n) => /trigger/i.test(n.type)).map((n) => n.name)).toEqual(['RPA Queue Trigger']);
    // No node between the claim and the run: Run steps itself keeps the item locked (no Extend Queue Item Lock).
    expect(targets(w, 'RPA Queue Trigger')).toEqual(['Run steps']);
    expect(rpaNodes(w).filter((n) => n.parameters.operation === 'extendQueueItem')).toEqual([]);
    expect(w.nodes.map((n) => n.name)).not.toContain('Extend lock');
    // Run steps fetches the approved version of the bot itself (Steps From → An Approved Bot), and keeps the trigger's
    // item locked while it waits and runs, with the RPA Queue credential.
    expect(byName(w, 'Run steps').parameters).toMatchObject({ ...APPROVED_RUN, aiRepair: false, keepQueueItemLocked: true, queueItemId: ITEM_ID, lockToken: LOCK_TOKEN });
    expect(nodeCode(name, 'Run steps')).toContain("rpaQueueApi: newCredential('RPA Queue')");
    expect(byName(w, 'Run steps').notes).toContain('keeps the item locked while it runs (Keep Queue Item Locked)');
    for (const key of HIDDEN_FIELDS) expect(byName(w, 'Run steps').parameters, key).not.toHaveProperty(key);
    expect(built.find((p) => p.name === name)!.code).not.toMatch(/rpaDesktopRunnerApi/);
    // It keeps no run log of its own: RPA Control keeps each item's outcome, error, attempts and deferrals.
    expect(JSON.stringify(w)).not.toContain(RUN_TABLE);
  });

  it('both queue workers set Items at Once to the trigger\'s own most, so the queue\'s limit on runs at once decides how many run', () => {
    expect(ITEMS_AT_ONCE_MOST).toBeTypeOf('number');
    for (const name of WORKERS) {
      const p = built.find((x) => x.name === name)!;
      expect(p.code, name).toContain(`parameters: { queue: '', itemsAtOnce: ${ITEMS_AT_ONCE_MOST} },`);
      expect(byName(JSON.parse(p.before) as Flow, 'RPA Queue Trigger').parameters.itemsAtOnce, name).toBe(ITEMS_AT_ONCE_MOST);
      expect(byName(flowOf(name), 'RPA Queue Trigger').parameters.itemsAtOnce, name).toBe(ITEMS_AT_ONCE_MOST);
    }
  });

  it('queue-work-items runs desktop steps through RPA Control on a pool; queue-work-items-browser runs browser steps with the Site Login they were approved with', () => {
    const runOf = (name: string) => byName(flowOf(name), 'Run steps');
    /** The code of a pattern's own Run steps, between the shared blocks. */
    const runCode = (name: string) => {
      const { code } = built.find((p) => p.name === name)!;
      return code.slice(code.indexOf('const runSteps = node({'), code.indexOf('// [shared: queue outcomes]'));
    };
    expect(runOf('queue-work-items').parameters).toMatchObject({ runsOn: 'desktop', desktopConnection: 'control', controlTarget: 'pool', pool: '', waitForMachine: 30 });
    // The desktop run waits at most 30 seconds for a free machine: a run refused busy is deferred, and comes back.
    expect(runOf('queue-work-items').notes).toContain('waiting at most 30 seconds for one');
    // The browser keeps the node's own wait for a free session.
    expect(runOf('queue-work-items-browser').parameters).not.toHaveProperty('waitForMachine');
    expect(runCode('queue-work-items')).toContain("rpaControlApi: newCredential('RPA Control')");
    expect(built.find((p) => p.name === 'queue-work-items')!.code).not.toMatch(/playwrightBrowserApi|playwrightSiteLoginApi/);
    const browser = runOf('queue-work-items-browser');
    expect(browser.parameters).toMatchObject({ runsOn: 'browser' });
    for (const key of ['desktopConnection', 'controlTarget', 'pool']) expect(browser.parameters).not.toHaveProperty(key);
    expect(runCode('queue-work-items-browser')).toContain("playwrightBrowserApi: newCredential('RPA Browser')");
    expect(runCode('queue-work-items-browser')).toContain("playwrightSiteLoginApi: newCredential('RPA Site Login')");
    // The browser's run needs no RPA Control: only the queue's nodes do.
    expect(runCode('queue-work-items-browser')).not.toContain('rpaControlApi');
    // What each leaves to fill.
    const fills = (name: string) => PATTERNS.find((p) => p.name === name)!.fill.map((f) => `${f.node} ${f.field}`);
    const QUEUE_FILLS = ['RPA Queue Trigger queue', 'RPA Queue Trigger credentials.rpaQueueApi', 'RPA Queue Trigger itemsAtOnce', 'Run steps approvedStepsWorkflow'];
    const END_FILLS = ['Run steps options.variables', 'Refused by a business rule? conditions', 'Complete system failure submitted', 'Tell the requester workflowId'];
    expect(fills('queue-work-items')).toEqual([...QUEUE_FILLS, 'Run steps pool', 'Run steps credentials.rpaControlApi', 'Run steps credentials.rpaStepVerifyApi', ...END_FILLS]);
    expect(fills('queue-work-items-browser')).toEqual([
      ...QUEUE_FILLS, 'Run steps credentials.playwrightBrowserApi', 'Run steps credentials.playwrightSiteLoginApi', 'Run steps credentials.rpaStepVerifyApi',
      'Run steps options.codeWorkflowId', ...END_FILLS,
    ]);
    const atOnce = (name: string) => PATTERNS.find((p) => p.name === name)!.fill.find((f) => f.field === 'itemsAtOnce')!.why;
    for (const name of WORKERS) expect(atOnce(name), name).toContain(`${ITEMS_AT_ONCE_MOST} as it comes, the most there is, so the queue's limit on runs at once decides (set when the queue was made, changed with control feeds set).`);
    expect(atOnce('queue-work-items')).toContain('That limit should be at most the machines of the pool and the executions n8n runs at once');
    expect(atOnce('queue-work-items-browser')).toContain('such as to the Site Login accounts the items use when they are fewer (a second run of one account at the same time is refused busy, and the item deferred)');
    const queue = (name: string) => PATTERNS.find((p) => p.name === name)!.fill.find((f) => f.field === 'credentials.rpaQueueApi')!.why;
    expect(queue('queue-work-items')).toContain('Bind the same one on Run steps (for Keep Queue Item Locked), Defer a minute or two, Complete done, Complete business failure and Complete system failure. Run steps reads RPA Control for the machines as well.');
    expect(queue('queue-work-items-browser')).toContain('Bind the same one on Run steps (for Keep Queue Item Locked), Defer a minute or two, Complete done, Complete business failure and Complete system failure.');
    for (const name of WORKERS) expect(queue(name), name).not.toContain('Extend lock');
    // The Fill in sticky names the RPA Queue credential on Run steps.
    for (const name of WORKERS) expect(String(byName(flowOf(name), 'Fill in').parameters.content), name).toContain('RPA Step Verification, the RPA Queue credential, and in Options → Variables');
  });

  it.each(WORKERS)('%s: every claimed item reaches Complete Queue Item (done, a business failure, a system failure) or Defer a minute or two', (name) => {
    const w = flowOf(name);
    const completes = rpaNodes(w).filter((n) => n.parameters.operation === 'completeQueueItem');
    expect(completes.map((n) => [n.name, n.parameters.outcome]).sort()).toEqual([
      ['Complete business failure', 'business'], ['Complete done', 'done'], ['Complete system failure', 'system'],
    ]);
    // Thirteen nodes and the three stickies: nothing but the queue, the steps, the outcomes and the telling.
    expect(w.nodes.filter((n) => n.type !== STICKY).map((n) => n.name).sort()).toEqual([
      'A system failure?', 'Complete business failure', 'Complete done', 'Complete system failure', 'Defer a minute or two', 'Is this the end?',
      'RPA Queue Trigger', 'Refused by a business rule?', 'Refused for lack of capacity?', 'Run steps', 'Stop and Error', 'Tell the requester', 'What to tell',
    ]);
    // Each finds the item by the trigger's, with .first(): one execution holds one item.
    for (const n of [...completes, byName(w, 'Run steps'), byName(w, 'Defer a minute or two')]) expect(n.parameters, n.name).toMatchObject({ queueItemId: ITEM_ID, lockToken: LOCK_TOKEN });
    // The run's data: a business rule (false until a person writes it) decides between business failure and done.
    expect(targets(w, 'Run steps', 0)).toEqual(['Refused by a business rule?']);
    const rule = byName(w, 'Refused by a business rule?');
    expect(rule).toMatchObject({ type: 'n8n-nodes-base.if', typeVersion: 2.2 });
    expect(conditionOf(rule)).toBe('={{ false }}');
    expect(targets(w, 'Refused by a business rule?', 0)).toEqual(['Complete business failure']);
    expect(targets(w, 'Refused by a business rule?', 1)).toEqual(['Complete done']);
    // Every RPA node after the claim that can fail before its outcome is recorded sends its error to Complete system
    // failure; Run steps' error passes Refused for lack of capacity? first, whose false output goes there.
    // A lock_lost from Keep Queue Item Locked comes out there too.
    expect(byName(w, 'Run steps').onError).toBe('continueErrorOutput');
    expect(targets(w, 'Run steps', 1)).toEqual(['Refused for lack of capacity?']);
    expect(targets(w, 'Refused for lack of capacity?', 0)).toEqual(['Defer a minute or two']);
    expect(targets(w, 'Refused for lack of capacity?', 1)).toEqual(['Complete system failure']);
    // A Complete or a Defer that fails stops the execution (n8n's default): its error is the outcome not recorded, and the
    // item goes to review when its lock runs out.
    for (const n of [...completes, byName(w, 'Defer a minute or two')]) expect(n.onError, n.name).toBeUndefined();
    // Every outcome recorded goes on to Is this the end? (below); only Stop and Error ends a branch.
    for (const n of ['Complete done', 'Complete business failure', 'Complete system failure', 'Defer a minute or two']) expect(targets(w, n), n).toEqual(['Is this the end?']);
    expect(targets(w, 'Stop and Error')).toEqual([]);
    // Nothing is left without an outcome: every node but the stickies is on the way from the trigger.
    const reached = new Set<string>(['RPA Queue Trigger']);
    for (let grew = true; grew; ) {
      grew = false;
      for (const from of [...reached]) for (const out of w.connections[from]?.main ?? []) for (const c of out) if (!reached.has(c.node)) grew = reached.add(c.node).size > 0;
    }
    expect([...reached].sort()).toEqual(w.nodes.filter((n) => n.type !== STICKY).map((n) => n.name).sort());
  });

  it.each(WORKERS)('%s: a system failure runs again only when the run says nothing was written; every other one goes to review by default', (name) => {
    const w = flowOf(name);
    const system = byName(w, 'Complete system failure') as Node & { notesInFlow?: boolean };
    // The node's own defaults, written out: the error of the item that comes in, and A Write May Have Gone Out on
    // unless it is a Run Steps error that says nothing was written.
    expect(system.parameters).toMatchObject({ outcome: 'system', errorText: "={{ $json.error ?? '' }}", submitted: SUBMITTED_DEFAULT });
    const submitted = (json: Record<string, unknown>) => evaluate(String(system.parameters.submitted), { $json: json });
    expect(submitted({ error: 'timeout', details: { code: 'timeout', nothingWritten: true } })).toBe(false);
    expect(submitted({ error: 'timeout', details: { code: 'timeout' } })).toBe(true);
    expect(submitted({ error: 'lock_lost: the lock ran out.', details: { code: 'lock_lost' } })).toBe(true);
    expect(submitted({})).toBe(true);
    expect(system.notesInFlow).toBe(true);
    expect(system.notes).toBe('Nothing written: the item runs again. Any other failure goes to review (A Write May Have Gone Out is on by default). If your steps can write without Run Steps knowing it, set it to true.');
    const sticky = String(byName(w, 'Every item reaches Complete').parameters.content);
    expect(sticky).toContain('**Run steps** keeps the item locked while it runs (**Keep Queue Item Locked**): 2 minutes at a time, renewed every 40 seconds. If the n8n worker is lost, the item goes to review within about 2 minutes. If RPA Queue no longer holds the item, the run stops with code lock_lost and the item stays with a person.');
    expect(sticky).not.toContain('Extend lock');
    expect(sticky).toContain('A run that says nothing was written sends the item back to run again. For every other failure **A Write May Have Gone Out** is on by default: the item then goes to review, where a person decides, instead of a second run that could write twice.');
    expect(sticky).toContain('If your steps can write (save, send, submit) without Run Steps knowing it, set the field to true.');
    expect(sticky).toContain('**The nodes after Run steps** have 2 minutes to reach Complete. A node you add between them that can take longer needs an Extend Queue Item Lock before it.');
    expect(sticky).toContain('**If this workflow fails before the item is completed** (Complete done cannot reach RPA Queue, say), the execution fails and the item goes to review when its lock runs out.');
    const fill = PATTERNS.find((p) => p.name === name)!.fill.find((f) => f.node === 'Complete system failure')!;
    expect(fill).toMatchObject({ field: 'submitted', decidedBy: 'person' });
    expect(fill.why).toContain('A run refused for lack of capacity never comes here: Defer a minute or two gives the item back, and RPA Queue puts it in review after too many deferrals.');
    // The execution ends as failed, with the item and what RPA Queue made of it: Complete system failure's answer, whatever
    // the item that reaches Stop and Error is.
    const answered: Record<string, Record<string, unknown>> = { 'Complete system failure': { id: 'qi-7', status: 'new', attempt: 1 } };
    const message = evaluate(String(byName(w, 'Stop and Error').parameters.errorMessage), { $json: { error: 'other' }, $: (n: string) => ({ first: () => ({ json: answered[n] }) }) });
    expect(message).toBe('Queue item qi-7 failed. RPA Queue recorded a system failure and set it to new (new: it runs again; review: a person decides; failed: no attempts left). Its error is on the item in RPA Queue.');
  });

  it.each(WORKERS)('%s: a run refused for lack of capacity, with nothing written, is deferred 60 to 120 seconds with its attempt, and RPA Control sends it to review after 30 deferrals; nothing else is deferred', async (name) => {
    const w = flowOf(name);
    const rule = byName(w, 'Refused for lack of capacity?');
    expect(rule).toMatchObject({ type: 'n8n-nodes-base.if', typeVersion: 2.2 });
    const leftValue = conditionOf(rule);
    // The set of codes is written once, in this condition.
    const written = /^=\{\{ \[([^\]]*)\]\.includes\(\$json\.details\?\.code\) && \$json\.details\?\.nothingWritten === true \}\}$/.exec(leftValue);
    expect(written, leftValue).not.toBeNull();
    const codes = [...written![1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(codes).toEqual(CAPACITY_REFUSALS);
    const refused = (json: Record<string, unknown>) => evaluate(leftValue, { $json: json });
    for (const code of Object.keys(GUIDANCE)) {
      expect(refused({ error: `${code}: x`, details: { code, nothingWritten: true } }), code).toBe(CAPACITY_REFUSALS.includes(code));
      // A write that may have gone out is never deferred: it goes to Complete system failure, and so to review.
      expect(refused({ error: `${code}: x`, details: { code } }), code).toBe(false);
    }
    // Through RPA Control: no free machine within the wait (no_free_machine) is busy, with nothing written. On the
    // browser: no free browser session is busy too (cause no_free_session), with nothing written.
    expect(refused({ error: 'busy: No machine of pool invoices was free in RPA Control within the wait of 300 s (no_free_machine).', details: { code: 'busy', controlError: 'no_free_machine', nothingWritten: true } })).toBe(true);
    expect(refused({ error: 'busy: no browser session was free.', details: { code: 'busy', cause: 'no_free_session', nothingWritten: true } })).toBe(true);
    // A browser service that cannot be reached is not a lack of capacity: browser_unavailable goes to Complete system
    // failure, nothing written, so RPA Control counts the attempt and gives the item back as its next one (or fails it
    // once the attempts are used up): an outage shows, and never waits as deferrals.
    const unreachable = { error: 'browser_unavailable: the browser service did not answer.', details: { code: 'browser_unavailable', nothingWritten: true } };
    expect(refused(unreachable)).toBe(false);
    expect(evaluate(String(byName(w, 'Complete system failure').parameters.submitted), { $json: unreachable })).toBe(false);
    // A configuration error item has no code.
    expect(refused({ error: 'Pool is empty.', details: { configError: true, nothingWritten: true } })).toBe(false);
    // A run that lost its item's lock (Keep Queue Item Locked) is never deferred, and A Write May Have Gone Out stays on:
    // the item stays in review for a person.
    const lockLost = { error: 'lock_lost: RPA Queue no longer holds queue item qi-7.', details: { code: 'lock_lost', itemId: 'qi-7' } };
    expect(refused(lockLost)).toBe(false);
    expect(evaluate(String(byName(w, 'Complete system failure').parameters.submitted), { $json: lockLost })).toBe(true);
    expect(refused({})).toBe(false);
    // Defer a minute or two: the trigger's item, given back until 60 seconds and up to 60 more at random from now, so
    // that items deferred together do not come back together. RPA Control takes 30 s ahead of its own clock at the
    // least: a minute leaves room for a clock that differs.
    const defer = byName(w, 'Defer a minute or two');
    expect(defer.parameters).toEqual(expect.objectContaining({
      operation: 'deferQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN, deferUntil: '={{ $now.plus({ seconds: 60 + Math.floor(Math.random() * 61) }).toISO() }}', maxDeferrals: 30,
    }));
    const now = Date.parse('2026-12-04T10:00:00.000Z');
    const $now = { plus: ({ seconds }: { seconds: number }) => ({ toISO: () => new Date(now + seconds * 1000).toISOString() }) };
    const ahead = (random: number) => Date.parse(String(evaluate(String(defer.parameters.deferUntil), { $now, Math: { floor: Math.floor, random: () => random } }))) - now;
    expect([ahead(0), ahead(0.5), ahead(0.999999)]).toEqual([60_000, 90_000, 120_000]);
    const { minDeferSeconds } = (await loadControlProtocol()).queue.limits;
    expect(ahead(0)).toBeGreaterThanOrEqual(2 * minDeferSeconds * 1000);
    expect(defer).toMatchObject({
      notesInFlow: true,
      notes: 'Gives the item back to the queue for 60 to 120 seconds, with its attempt: a run that found no free machine or browser session does not fail the item. After 30 deferrals (Send to Review After), RPA Queue puts it in review instead, where a person runs it again.',
    });
    // Send to Review After: RPA Control takes the defer as the node sends it, with maxDeferrals 30 (in its range), and
    // decides there: deferred below it, review at it, with the reason deferred. The node's own field takes the number.
    const protocol = await loadControlProtocol();
    expect(protocol.queue.parseDefer(JSON.stringify({ lockToken: 'tok', until: '2026-12-04T10:01:00.000Z', maxDeferrals: defer.parameters.maxDeferrals })))
      .toEqual({ lockToken: 'tok', until: '2026-12-04T10:01:00.000Z', maxDeferrals: 30 });
    expect(Number(defer.parameters.maxDeferrals)).toBeLessThanOrEqual(protocol.queue.limits.maxDeferrals);
    // After the Defer node only Is this the end? follows: an item RPA Control put in review raises its own alert (the audit
    // event, RPA: Operations' mail), and the requester is told as for any final item; a deferred one tells nobody yet.
    expect(targets(w, 'Defer a minute or two')).toEqual(['Is this the end?']);
    // The pattern says it: its summary, the sticky, the fills.
    const p = PATTERNS.find((x) => x.name === name)!;
    expect(p.summary).toContain(QUEUE_DEFERS);
    const sticky = String(byName(w, 'Every item reaches Complete').parameters.content);
    expect(sticky).toContain('**Refused for lack of capacity?**: when no free machine or browser session took the run, nothing ran. **Defer a minute or two** gives the item back with its attempt, so a short wait for capacity never fails an item.');
    expect(sticky).toContain('After 30 deferrals (**Send to Review After** on **Defer a minute or two**), RPA Queue puts the item in review instead, with the reason that it was deferred too often and nothing ran, where a person runs it again once a machine or browser session is free.');
    expect(p.fill.find((f) => f.field === 'credentials.rpaQueueApi')!.why).toContain('Defer a minute or two');
    // No node writes the review's words itself: no error text of its own, and no Complete Queue Item that sends an item
    // to review although nothing ran.
    expect(JSON.stringify(w)).not.toMatch(/tries over more than|Complete to review|Deferred too often/);
  });

  it('every code Run Steps gives is decided, a lack of capacity or not, so a new capacity refusal is not forgotten', () => {
    // Why each other code is not deferred: waiting does not fix it, or a person must look first.
    const NOT_CAPACITY: Record<string, string> = {
      login_failed: 'the login is wrong', account_locked: 'the account is locked', auth_blocked: 'a second factor', site_down: 'the site, tried again as a system failure',
      browser_unavailable: 'also a wrong RPA Browser credential or a browser service that cannot be reached', drift_detected: 'the app changed',
      not_found: 'the page or data', incomplete: 'the run broke', script_untrusted: 'the approval', policy_violation: 'a rule', locked_out: 'the login breaker',
      password_change_failed: 'the password', runner_unavailable: 'the runner or RPA Control', not_started: 'an earlier item of the session',
    };
    expect([...CAPACITY_REFUSALS, ...Object.keys(NOT_CAPACITY)].sort()).toEqual(Object.keys(GUIDANCE).sort());
    expect(CAPACITY_REFUSALS.filter((c) => c in NOT_CAPACITY)).toEqual([]);
    // busy is the code of RPA Control's no_free_machine, as the errors reference gives it.
    expect(causeOf('busy', 'No machine of pool invoices was free in RPA Control within the wait of 300 s (no_free_machine).')?.guidance('')).toBe(NO_FREE_MACHINE_GUIDANCE);
  });

  it('they name the same queue: each fill says so, and the person names it', () => {
    const add = PATTERNS.find((p) => p.name === 'queue-add-items')!.fill.find((f) => f.field === 'queue')!;
    expect(add).toMatchObject({ node: 'Add queue items', decidedBy: 'person' });
    expect(add.why).toContain("the same as on the bot's queue-work-items or queue-work-items-browser workflow");
    for (const name of WORKERS) {
      const work = PATTERNS.find((p) => p.name === name)!.fill.find((f) => f.field === 'queue')!;
      expect(work, name).toMatchObject({ node: 'RPA Queue Trigger', decidedBy: 'person' });
      expect(work.why, name).toContain("the same as on the bot's queue-add-items workflow");
    }
  });

  for (const name of WORKERS) {
    it(`${name}: every end leads to "Is this the end?", and telling comes after Complete`, () => {
      const g = graph(name);
      for (const end of ['Complete done', 'Complete business failure', 'Complete system failure', 'Defer a minute or two'])
        expect(g.next(end)).toEqual(['Is this the end?']);
      expect(g.path('Is this the end?', 0)).toEqual(['What to tell', 'Tell the requester', 'A system failure?']);
      expect(g.next('Is this the end?', 1)).toEqual(['A system failure?']);
      expect(g.next('A system failure?', 0)).toEqual(['Stop and Error']);
      expect(g.node('Tell the requester')).toMatchObject({ disabled: true });
      expect((g.node('Tell the requester').parameters.options as { waitForSubWorkflow?: boolean }).waitForSubWorkflow).toBe(false);
    });

    it(`${name}: the requester is told only once the item is final, and a failure to tell leaves the execution as it would end without it`, () => {
      const w = flowOf(name);
      // Is this the end? reads final from Complete's or Defer's answer.
      const end = conditionOf(byName(w, 'Is this the end?'));
      expect(end).toBe('={{ $json.final }}');
      expect(evaluate(end, { $json: { id: 'qi-7', status: 'review', final: true } })).toBe(true);
      expect(evaluate(end, { $json: { id: 'qi-7', status: 'new', final: false } })).toBe(false);
      // Tell the requester: no workflow picked, off, not waited for, and On Error Continue, so that a workflow that cannot
      // start passes the item on to A system failure? as well.
      expect(byName(w, 'Tell the requester')).toMatchObject({
        type: 'n8n-nodes-base.executeWorkflow', disabled: true, onError: 'continueRegularOutput',
        parameters: { source: 'database', workflowId: { __rl: true, mode: 'list', value: '' }, options: { waitForSubWorkflow: false } },
      });
      // A system failure? reads whether Complete system failure ran, not the item that comes in (the told item, or an error).
      const failed = conditionOf(byName(w, 'A system failure?'));
      for (const ran of [true, false]) expect(evaluate(failed, { $json: { error: 'the workflow that tells failed' }, $: () => ({ isExecuted: ran }) })).toBe(ran);
      expect(targets(w, 'A system failure?', 1)).toEqual([]);
      // What to tell: the item's fields, from the trigger and from RPA Queue's answer.
      const fields = (byName(w, 'What to tell').parameters.assignments as { assignments: { name: string; value: string }[] }).assignments;
      expect(fields.map((f) => f.name)).toEqual(['queue', 'id', 'reference', 'status', 'failureKind', 'result', 'error', 'payload']);
      const trigger = { id: 'qi-7', queue: 'invoices', reference: 'INV-1', payload: { amount: 5 } };
      const told = (ran: Record<string, Record<string, unknown>[]>, answer: Record<string, unknown>) =>
        Object.fromEntries(fields.map((f) => [f.name, evaluate(f.value, {
          $json: answer,
          $: (n: string) => ({ isExecuted: n in ran || n === 'RPA Queue Trigger', first: (output = 0) => ({ json: n === 'RPA Queue Trigger' ? trigger : ran[n][output] }) }),
        })]));
      const read = { invoice: 'INV-1', total: 5 };
      expect(told({ 'Run steps': [read], 'Refused by a business rule?': [read], 'Complete done': [{}] }, { id: 'qi-7', status: 'done', final: true }))
        .toEqual({ queue: 'invoices', id: 'qi-7', reference: 'INV-1', status: 'done', failureKind: null, result: read, error: null, payload: { amount: 5 } });
      expect(told({ 'Run steps': [read], 'Refused by a business rule?': [read], 'Complete business failure': [{}] }, { id: 'qi-7', status: 'failed', failureKind: 'business', final: true }))
        .toMatchObject({ status: 'failed', failureKind: 'business', result: read, error: 'A business rule refused the item.' });
      // A system failure: the error Complete system failure recorded, from Run steps (past Refused for lack of capacity?),
      // a lock_lost included.
      expect(told({ 'Refused for lack of capacity?': [{}, { error: 'timeout: the run took too long.' }], 'Complete system failure': [{}] }, { id: 'qi-7', status: 'review', failureKind: 'system', final: true }))
        .toMatchObject({ status: 'review', failureKind: 'system', result: null, error: 'timeout: the run took too long.' });
      expect(told({ 'Refused for lack of capacity?': [{}, { error: 'lock_lost: the lock ran out.' }], 'Complete system failure': [{}] }, { id: 'qi-7', status: 'review', failureKind: 'system', final: true }))
        .toMatchObject({ result: null, error: 'lock_lost: the lock ran out.' });
      expect(JSON.stringify(byName(w, 'What to tell').parameters)).not.toContain('Extend lock');
      // Deferred too often: in review, nothing ran.
      expect(told({ 'Defer a minute or two': [{}] }, { id: 'qi-7', status: 'review', final: true })).toMatchObject({ status: 'review', failureKind: null, result: null, error: null });
      // The stickies say what to fill in and what happens.
      expect(String(byName(w, 'Fill in').parameters.content)).toContain('- **Tell the requester** (the person): the workflow that tells whoever asked, then turn the node on. Until then nobody is told.');
      const sticky = String(byName(w, 'Tell whoever asked').parameters.content);
      expect(sticky).toContain('An item that goes back to the queue tells nobody yet: its last run does.');
      expect(sticky).toContain('when that workflow fails, the item\'s outcome stands: it was recorded before.');
      expect(sticky).toContain('When an administrator decides an item in review, or cancels one that waits, no workflow runs for it, so nobody is told from here.');
      expect(PATTERNS.find((p) => p.name === name)!.fill.find((f) => f.node === 'Tell the requester')).toMatchObject({ field: 'workflowId', decidedBy: 'person' });
    });
  }

  it('queue-submit-and-status: both webhooks ask for a header credential and no answer holds a payload or an error text', () => {
    const g = graph('queue-submit-and-status');
    for (const w of ['Submit', 'Status']) expect(g.node(w).parameters.authentication).toBe('headerAuth');
    for (const a of ['Answer accepted', 'Answer status', 'Answer refused', 'Answer not found', 'Answer unavailable'])
      expect(JSON.stringify(g.node(a).parameters)).not.toMatch(/payload|\.error\b|errorText/);
  });

  it('queue-submit-and-status: Submit adds and answers 202 at once, once per reference; Status reads the item without its payload and answers 200, 404 or 503', () => {
    const w = flowOf('queue-submit-and-status');
    const g = graph('queue-submit-and-status');
    expect(byName(w, 'Submit')).toMatchObject({ type: WEBHOOK, parameters: { httpMethod: 'POST', responseMode: 'responseNode' } });
    expect(byName(w, 'Status')).toMatchObject({ type: WEBHOOK, parameters: { httpMethod: 'GET', responseMode: 'responseNode' } });
    // Each webhook has its own path and its own fixed webhook id, so the JSON is the same on every build.
    expect(byName(w, 'Submit').parameters.path).not.toBe(byName(w, 'Status').parameters.path);
    const ids = w.nodes.filter((n) => n.type === WEBHOOK).map((n) => (n as Node & { webhookId?: string }).webhookId);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
    // Submit → Add queue item → Answer accepted; its error output → Answer refused → Stop and Error (submit).
    expect(g.next('Submit')).toEqual(['Add queue item']);
    expect(g.next('Add queue item', 0)).toEqual(['Answer accepted']);
    expect(g.path('Add queue item', 1)).toEqual(['Answer refused', 'Stop and Error (submit)']);
    const add = byName(w, 'Add queue item');
    expect(add).toMatchObject({ onError: 'continueErrorOutput', parameters: { operation: 'addQueueItems', queue: '' } });
    expect(evaluate(String(add.parameters.reference), { $json: { body: { reference: 'INV-1' } }, $execution: { id: '81' } })).toBe('INV-1');
    expect(evaluate(String(add.parameters.reference), { $json: { body: {} }, $execution: { id: '81' } })).toBe('81');
    expect(evaluate(String(add.parameters.payload), { $json: { body: { payload: { amount: 5 } } } })).toEqual({ amount: 5 });
    expect(evaluate(String(add.parameters.payload), { $json: { body: {} } })).toEqual({});
    // The answers: their code, and their body from the item that comes in.
    const answer = (name: string, json: Record<string, unknown>) => {
      const p = byName(w, name).parameters as { respondWith: string; responseBody: string; options: { responseCode: number } };
      expect(p.respondWith).toBe('json');
      return [p.options.responseCode, evaluate(p.responseBody, { $json: json })];
    };
    // Added, or held already by that reference (added false, the id of the item that holds it): one job either way, and no
    // status it does not know (Status tells where the item is).
    for (const added of [true, false]) expect(answer('Answer accepted', { queue: 'invoices', id: 'qi-7', reference: 'INV-1', added })).toEqual([202, { id: 'qi-7', reference: 'INV-1', added }]);
    expect(answer('Answer refused', { error: 'forbidden: the key does not name the queue.', details: { code: 'forbidden' } })).toEqual([503, { code: 'not_added' }]);
    // Status → Get queue item → Answer status; its error output → No such item?: not_found, or no reference → Answer not
    // found; any other error (RPA Queue could not be asked) → Answer unavailable → Stop and Error (status).
    expect(g.next('Status')).toEqual(['Get queue item']);
    expect(g.next('Get queue item', 0)).toEqual(['Answer status']);
    expect(g.next('Get queue item', 1)).toEqual(['No such item?']);
    expect(g.next('No such item?', 0)).toEqual(['Answer not found']);
    expect(g.path('No such item?', 1)).toEqual(['Answer unavailable', 'Stop and Error (status)']);
    const noSuch = byName(w, 'No such item?');
    expect(noSuch).toMatchObject({ type: 'n8n-nodes-base.if', typeVersion: 2.2 });
    const c = noSuch.parameters.conditions as { combinator: string; conditions: { leftValue: string; operator: { type: string; operation: string } }[] };
    expect(c.conditions).toHaveLength(1);
    expect(c.conditions[0].operator).toMatchObject({ type: 'boolean', operation: 'true' });
    // The error item of Get queue item holds the code in details.code; a request without a reference is refused before
    // anything is sent (a configuration error, no code).
    const notFound = (error: Record<string, unknown>, query: Record<string, unknown> = { reference: 'INV-1' }) =>
      evaluate(c.conditions[0].leftValue, { $json: error, $: () => ({ first: () => ({ json: { query } }) }) });
    expect(notFound({ error: 'not_found: no such item.', details: { code: 'not_found' } })).toBe(true);
    expect(notFound({ error: 'Give a Reference.', details: { configError: true } }, {})).toBe(true);
    for (const code of ['not_leader', 'unreachable']) expect(notFound({ error: `${code}: x`, details: { code } }), code).toBe(false);
    const get = byName(w, 'Get queue item');
    expect(get).toMatchObject({ onError: 'continueErrorOutput', parameters: { operation: 'getQueueItem', findBy: 'reference', queue: '' } });
    expect(get.parameters).not.toHaveProperty('queueOptions');
    expect(evaluate(String(get.parameters.reference), { $json: { query: { reference: 'INV-1' } } })).toBe('INV-1');
    const item = { id: 'qi-7', queue: 'invoices', reference: 'INV-1', status: 'failed', final: true, attempt: 3, failureKind: 'system', error: 'timeout', result: null, payload: { amount: 5 } };
    expect(answer('Answer status', item)).toEqual([200, { reference: 'INV-1', status: 'failed', final: true, failureKind: 'system', result: null }]);
    expect(answer('Answer status', { id: 'qi-8', reference: 'INV-2', status: 'done', final: true, result: { total: 5 } })).toEqual([200, { reference: 'INV-2', status: 'done', final: true, failureKind: null, result: { total: 5 } }]);
    expect(answer('Answer not found', { error: 'not_found: no such item.' })).toEqual([404, { code: 'not_found' }]);
    for (const code of ['not_leader', 'unreachable']) expect(answer('Answer unavailable', { error: `${code}: x`, details: { code } }), code).toEqual([503, { code: 'unavailable' }]);
    // Nothing else: no Wait, no resume address, and no store of its own.
    expect(w.nodes.filter((n) => n.type !== STICKY).map((n) => n.name).sort()).toEqual([
      'Add queue item', 'Answer accepted', 'Answer not found', 'Answer refused', 'Answer status', 'Answer unavailable', 'Get queue item', 'No such item?', 'Status',
      'Stop and Error (status)', 'Stop and Error (submit)', 'Submit',
    ]);
    expect(JSON.stringify(w)).not.toMatch(/resumeUrl|\$execution\.resume/);
    // What is left to fill: each webhook's path and credential, and the queue and the RPA Queue credential on both queue nodes.
    expect(PATTERNS.find((p) => p.name === 'queue-submit-and-status')!.fill.map((f) => `${f.node} ${f.field}`)).toEqual([
      'Submit path', 'Submit credentials.httpHeaderAuth', 'Add queue item queue', 'Add queue item credentials.rpaQueueApi',
      'Status path', 'Status credentials.httpHeaderAuth', 'Get queue item queue', 'Get queue item credentials.rpaQueueApi',
    ]);
    expect(String(byName(w, 'Fill in').parameters.content)).toContain('Never a secret or an n8n resume address in a payload');
  });
});

describe('npx n8n-nodes-rpa workflow new', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rpa-workflow-new-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const FORBIDDEN_FILL = /requireSignedSteps|allowUnsignedWrites|allowPrivateNetwork|deliverUnconfirmed|breakerResetKey|repairResetKey|showModelScreenshots|approver|approval|signature|approvedBy|^steps$|password|totpSecret|token/i;

  it('prints SDK code by default, with the bot\'s name and what is left to fill, each fill a node and field of the pattern', () => {
    for (const p of PATTERNS) {
      const r = workflowNew(['--pattern', p.name, '--bot', BOT]);
      expect(r.env).toMatchObject({ ok: true, command: 'workflow new', data: { pattern: p.name, bot: BOT, format: 'code' } });
      const data = (r.env as { data: { code: string; fill: { node: string; field: string; why: string; decidedBy: string }[] } }).data;
      expect(data.code).toBe(codeFor(p, BOT));
      expect(data.code).toContain(`const BOT = ${JSON.stringify(BOT)};`);
      expect(data.code).not.toContain(BOT_TOKEN);
      expect(r.text).toBe(data.code.replace(/\n$/, ''));
      const w = flowOf(p.name);
      expect(data.fill.length).toBeGreaterThan(2);
      for (const f of data.fill) {
        const n = byName(w, f.node);
        expect(['agent', 'person']).toContain(f.decidedBy);
        expect(f.why.length).toBeGreaterThan(20);
        expect(f.field, `${p.name}: ${f.node} ${f.field}`).not.toMatch(FORBIDDEN_FILL);
        if (f.field.startsWith('credentials.')) {
          expect(n.type === RPA || n.type === TRIGGER || n.type === WEBHOOK || n.type.includes('lmChat'), f.node).toBe(true);
          expect(f.why).toMatch(/by its id/);
        } else {
          // A field the pattern sets, or an RPA option it leaves for the agent to add (desktop variables).
          const at = f.field.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), n.parameters);
          if (at === undefined) expect(n.type === RPA && f.field.startsWith('options.') && OPTION_NAMES.has(f.field.slice('options.'.length)), `${p.name}: ${f.node} ${f.field}`).toBe(true);
        }
        // The sticky a person reads names every node to fill.
        expect(String(byName(w, 'Fill in').parameters.content)).toContain(`**${f.node}`);
      }
      // Every credential in the code is listed to bind.
      for (const m of p.code.matchAll(/(\w+): newCredential\(/g)) expect(data.fill.map((f) => f.field)).toContain(`credentials.${m[1]}`);
    }
  });

  it('every pattern that runs steps binds RPA Step Verification on Run steps and never RPA Step Signing: a workflow that runs a bot cannot approve one', () => {
    for (const p of PATTERNS) {
      expect(p.code + p.json, p.name).not.toContain('playwrightScriptSigningApi');
      expect(p.fill.map((f) => f.field), p.name).not.toContain('credentials.playwrightScriptSigningApi');
      if (!RUNS_STEPS.includes(p.name)) {
        // queue-add-items runs no steps: no step credential at all.
        expect(p.code, p.name).not.toMatch(/rpaStepVerifyApi|rpaDesktopRunnerApi|playwrightBrowserApi|playwrightSiteLoginApi/);
        continue;
      }
      // The code binds the credentials (the JSON leaves them to pick): only the verify credential, never the signing one.
      expect(p.code, p.name).toContain("rpaStepVerifyApi: newCredential('RPA Step Verification')");
      expect(p.code + p.json, p.name).not.toContain('playwrightScriptSigningApi');
      expect(String(byName(flowOf(p.name), 'Fill in').parameters.content), p.name).toContain('RPA Step Verification');
      expect(p.fill.map((f) => f.field), p.name).toContain('credentials.rpaStepVerifyApi');
      expect(p.fill.map((f) => f.field), p.name).not.toContain('credentials.playwrightScriptSigningApi');
    }
  });

  it('every browser pattern lists the One-Time Code Workflow to fill: a site that sends a code cannot sign in without it', () => {
    for (const name of ['one-bot-schedule', 'many-logins-code-export', 'bot-with-repair', 'queue-work-items-browser']) {
      const fill = PATTERNS.find((p) => p.name === name)!.fill;
      expect(fill.some((f) => f.node === 'Run steps' && f.field === 'options.codeWorkflowId'), name).toBe(true);
    }
  });

  it('RPA: Approve by email and the One-Time Code Workflow: with the approvals in a project of their own, left to the person', () => {
    const fills = PATTERNS.flatMap((p) => p.fill).filter((f) => f.field === 'options.codeWorkflowId' || f.node === 'Approve steps');
    expect(fills.length).toBeGreaterThan(0);
    for (const f of fills) expect(f.why, f.node).toContain('With the approvals in a project of their own (setup --profile enterprise), you do not see it and a bot of yours may not call it: leave this to the person, who wires it into the bot.');
  });

  it('every pattern that runs steps lists RPA: Approved steps to pick on each of its calls, by its id: the bot never reads playwright_steps', () => {
    for (const p of PATTERNS) {
      // Its calls: an Execute Workflow node that picks it (Get pending), and Run steps' Approved Steps Workflow.
      const calls = flowOf(p.name).nodes.flatMap((n) => {
        if (n.type === 'n8n-nodes-base.executeWorkflow' && (n.parameters.workflowId as { cachedResultName?: string }).cachedResultName === 'RPA: Approved steps') return [`${n.name} workflowId`];
        if (n.type === RPA && n.parameters.stepsFrom === 'approved') return [`${n.name} approvedStepsWorkflow`];
        return [];
      });
      expect(calls.length > 0, p.name).toBe(RUNS_STEPS.includes(p.name));
      if (RUNS_STEPS.includes(p.name)) expect(calls, p.name).toContain('Run steps approvedStepsWorkflow');
      const listed = p.fill.filter((f) => calls.includes(`${f.node} ${f.field}`));
      expect(listed.map((f) => `${f.node} ${f.field}`).sort(), p.name).toEqual([...calls].sort());
      // Its id from the entry's doctor: the reader is not available in MCP, and the agent's user may not open its project.
      for (const f of listed) {
        expect(f.why).toContain("RPA: Approved steps, which the setup command made and published: its id from the entry's doctor (the item RPA: Approved steps, its id), as { __rl: true, mode: 'id', value: '<its id>' }");
        if (f.node === 'Run steps') expect(f.why).toContain('Typed, never an expression. Leave Steps From on An Approved Bot and Bot Name, typed, as they are');
      }
    }
  });

  it('--format json gives the workflow, as n8n imports it', () => {
    const r = workflowNew(['--pattern', 'desktop-bot', '--bot', BOT, '--format', 'json', '--json']);
    expect(r.env.ok).toBe(true);
    expect((r.env as { data: { workflow: unknown } }).data.workflow).toEqual(flowOf('desktop-bot'));
    expect(JSON.parse(r.text!)).toEqual(flowOf('desktop-bot'));
  });

  it('--out writes a new file, never over one', () => {
    const out = join(dir, 'bot.workflow.js');
    const r = workflowNew(['--pattern', 'one-bot-schedule', '--bot', BOT, '--out', out]);
    expect(r.env).toMatchObject({ ok: true, data: { written: true } });
    expect(r.env).not.toHaveProperty('data.code');
    expect(readFileSync(out, 'utf8')).toBe(codeFor(PATTERNS.find((p) => p.name === 'one-bot-schedule')!, BOT));
    expect(r.text).toMatch(/Fill in:\n {2}On a schedule, rule: /);
    const again = workflowNew(['--pattern', 'one-bot-schedule', '--bot', BOT, '--out', out]);
    expect(again.env).toMatchObject({ ok: false, error: { code: 'FILE_EXISTS', decidedBy: 'agent' } });
    const json = join(dir, 'bot.workflow.json');
    expect(workflowNew(['--pattern', 'one-bot-schedule', '--bot', BOT, '--format', 'json', '--out', json]).env.ok).toBe(true);
    expect(JSON.parse(readFileSync(json, 'utf8'))).toEqual(flowOf('one-bot-schedule'));
    const missing = workflowNew(['--pattern', 'one-bot-schedule', '--bot', BOT, '--out', join(dir, 'no-such-folder', 'x.js')]);
    expect(missing.env).toMatchObject({ ok: false, error: { code: 'FILE_NOT_WRITTEN' } });
    expect(existsSync(join(dir, 'no-such-folder'))).toBe(false);
  });

  it('refuses a bot name that could end a string or start an expression, an unknown pattern or format, and never echoes them', () => {
    for (const bot of ["x'; evil()", '={{ 1 }}', 'a{{b}}', ' lead', 'trail ', '', 'x'.repeat(96), 'line\nbreak', 'name$', 'a/b']) {
      expect(BOT_NAME.test(bot), bot).toBe(false);
      const r = workflowNew(['--pattern', 'one-bot-schedule', '--bot', bot]);
      expect(r.env).toMatchObject({ ok: false, command: 'workflow new', error: { code: 'USAGE' } });
      if (bot) expect(JSON.stringify(r)).not.toContain(bot);
    }
    for (const bot of ['a', 'line-item-export', 'Sales report 2', 'x.y_z', 'x'.repeat(95), 'Müller-Bericht', '견적 내보내기', 'Отчёт 2']) expect(BOT_NAME.test(bot), bot).toBe(true);
    for (const p of PATTERNS) {
      expect(codeFor(p, '견적 내보내기')).toContain('const BOT = "견적 내보내기";');
      expect((workflowFor(p, 'Müller-Bericht') as { name: string }).name).toBe(workflowName(p.name, 'Müller-Bericht'));
    }
    for (const argv of [['--bot', BOT], ['--pattern', 'sk-typed-secret-0123', '--bot', BOT], ['--pattern', 'desktop-bot', '--bot', BOT, '--format', 'yaml'], ['--pattern', 'desktop-bot'], ['extra', '--pattern', 'desktop-bot', '--bot', BOT], ['--token', 'x']]) {
      const r = workflowNew(argv);
      expect(r.env).toMatchObject({ ok: false, error: { code: 'USAGE', decidedBy: 'agent' } });
      expect(JSON.stringify(r)).not.toContain('sk-typed-secret-0123');
    }
    expect(workflowNew(['--help']).text).toBe(WORKFLOW_NEW_USAGE);
  });

  it('exit codes: 0 ok, 1 usage, 2 a file it may not write (and site-login sheet\'s)', async () => {
    const { runCli } = await import('../setup/cli.mjs');
    const write = process.stdout.write.bind(process.stdout);
    const ewrite = process.stderr.write.bind(process.stderr);
    let out = '';
    process.stdout.write = ((c: string) => ((out += c), true)) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(await runCli(['workflow', 'new', '--pattern', 'one-bot-schedule', '--bot', BOT, '--json'])).toBe(EXIT.ok);
      expect(JSON.parse(out)).toMatchObject({ ok: true, command: 'workflow new' });
      expect(await runCli(['workflow', 'new', '--json'])).toBe(EXIT.usage);
      expect(await runCli(['workflow', 'old'])).toBe(EXIT.usage);
      const taken = join(dir, 'taken.js');
      writeFileSync(taken, 'x');
      expect(await runCli(['workflow', 'new', '--pattern', 'one-bot-schedule', '--bot', BOT, '--out', taken])).toBe(EXIT.problems);
      expect(readFileSync(taken, 'utf8')).toBe('x');
      // A `setup` after workflow is its argument, not the setup command.
      expect(await runCli(['workflow', 'new', '--bot', 'setup'])).toBe(EXIT.usage);
      expect(await runCli(['site-login', 'sheet', 'setup'])).toBe(EXIT.usage);
      expect(await runCli(['site-login', 'sheet', '--json'])).toBe(EXIT.ok);
      expect(await runCli(['site-login', 'list'])).toBe(EXIT.usage);
    } finally {
      process.stdout.write = write;
      process.stderr.write = ewrite;
    }
  });
});
