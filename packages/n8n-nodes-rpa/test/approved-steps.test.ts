// RPA: Approved steps, the one way a shipped workflow reads approved steps, and the guard that keeps it so: a Data Table
// node on playwright_steps is only in the approval workflows (RPA: Import and approve a bot, RPA: Approve by email), in
// the reader and in RPA: Operations. Every other shipped workflow (the examples, the coding agent access, the one-time
// sign-in code, the patterns) and the workflow Import Steps writes call the reader instead (the patterns and that
// workflow through Run Steps with Steps From → An Approved Bot, which calls it itself), so a bot reads the table of
// the project where the approvals are, whichever project the bot is in (n8n finds a Data Table by name in the
// workflow's own project).
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Draft, FlowNode, UiPathFlow } from 'n8n-rpa-engine';
import { buildWorkflow, type WorkflowJson } from '../nodes/Playwright/import/workflow.js';
import { RPA_NODE_TYPE } from '../nodes/Playwright/node-type.js';
import { APPROVED_STEPS_WANTS, APPROVED_STEPS_WORKFLOW, approvedStepsCall, approvedStepsPicker, STEPS_TABLE, STEPS_TABLE_COLUMNS } from '../nodes/Playwright/rows.js';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { approvedStepsSettings, approvedStepsValue } from '../setup/approved-steps.mjs';
import { entryNodes } from '../setup/entry.mjs';
import { tablesNotMadeFirst } from './tables-made-first.js';
import { byName, evaluate, load, targets, type Template } from './template-harness.js';

const TEMPLATES = new URL('../templates/', import.meta.url);
const PATTERNS = new URL('../template-src/patterns/', import.meta.url);
const READER = SHIPPED_WORKFLOWS.approvedSteps.file;
/** The shipped workflows that may hold a Data Table node on playwright_steps. */
const MAY_USE_THE_TABLE: string[] = [SHIPPED_WORKFLOWS.importForm.file, SHIPPED_WORKFLOWS.approveByEmail.file, READER, SHIPPED_WORKFLOWS.operations.file];

type Flow = { name: string; nodes: { name: string; type: string; parameters: Record<string, unknown> }[] };
/** The nodes of a workflow that name playwright_steps as a value: a table to make, read, write or list. */
function onTheTable(w: Flow): string[] {
  const names = (v: unknown): boolean => v === STEPS_TABLE || (Array.isArray(v) ? v.some(names) : typeof v === 'object' && v !== null && Object.values(v).some(names));
  return w.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote' && names(n.parameters)).map((n) => n.name);
}
/** Every Execute Workflow call of RPA: Approved steps in a workflow. */
const calls = (w: Flow) => w.nodes.filter((n) => n.type === 'n8n-nodes-base.executeWorkflow' && (n.parameters.workflowId as { cachedResultName?: string; mode?: string })?.cachedResultName === APPROVED_STEPS_WORKFLOW);
/** Every Run Steps node of a workflow, and those that call RPA: Approved steps themselves (Steps From → An Approved Bot). */
const runs = (w: Flow) => w.nodes.filter((n) => n.type === RPA_NODE_TYPE && n.parameters.operation === 'runSteps');
const approvedRuns = (w: Flow) => runs(w).filter((n) => n.parameters.stepsFrom === 'approved');

const shippedTemplates = readdirSync(TEMPLATES).filter((f) => f.endsWith('.json')).sort();
const patterns = readdirSync(PATTERNS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const pattern = (name: string): Flow => JSON.parse(readFileSync(new URL(`${name}/workflow.json`, PATTERNS), 'utf8')) as Flow;

// The workflow Import Steps writes, for a browser bot, a desktop bot, both in one flow, and a bot for many accounts.
const draft = (name: string): Draft => ({ name, script: { name, version: 1, startUrl: 'https://portal.example.com/', steps: [{ intent: 'Open', goto: 'https://portal.example.com/' }] } }) as unknown as Draft;
const desktop = (name: string) => ({
  name, writeCandidates: [], variables: [], secretVariables: [],
  script: { surface: 'desktop' as const, name, version: 1, app: { exe: 'App.exe' }, steps: [{ intent: 'Click', click: { uia: { path: [{ name: 'x' }] } } }] },
});
const flowOf = (nodes: FlowNode[]): UiPathFlow => ({ name: 'Hand built', nodes });
const generated: [string, WorkflowJson][] = [
  ['browser', buildWorkflow(flowOf([{ kind: 'browser', sequence: 1, displayName: 'bot', draft: 'bot' }]), [draft('bot')], { name: 'bot', source: 'chrome' })],
  ['desktop', buildWorkflow(flowOf([{ kind: 'desktop', sequence: 1, displayName: 'd', draft: 'd' }]), [], { name: 'd', desktopDrafts: [desktop('d')], source: 'recording' })],
  ['both', buildWorkflow(flowOf([{ kind: 'browser', sequence: 1, displayName: 'Web' }, { kind: 'desktop', sequence: 2, displayName: 'Desk' }]), [draft('u-1')], { name: 'u', desktopDrafts: [desktop('u-2')] })],
  ['many accounts', buildWorkflow(flowOf([{ kind: 'browser', sequence: 1, displayName: 'bot', draft: 'bot' }]), [draft('bot')], { name: 'bot', source: 'steps', accounts: true, approvedStepsWorkflow: 'wf-approved' })],
];

describe('playwright_steps is read and written only by the approval workflows, the reader and RPA: Operations', () => {
  it.each(shippedTemplates)('%s', (file) => {
    const used = onTheTable(load(file));
    if (MAY_USE_THE_TABLE.includes(file)) expect(used.length, file).toBeGreaterThan(0);
    else expect(used, file).toEqual([]);
  });
  it.each(patterns)('the pattern %s', (name) => {
    expect(onTheTable(pattern(name))).toEqual([]);
    // queue-add-items and queue-submit-and-status only add queue items: they run no steps, so they read none.
    expect(approvedRuns(pattern(name)).length > 0).toBe(!['queue-add-items', 'queue-submit-and-status'].includes(name));
  });
  it.each(generated)('the workflow Import Steps writes (%s)', (_, w) => {
    expect(onTheTable(w as unknown as Flow)).toEqual([]);
    expect(approvedRuns(w as unknown as Flow).length).toBeGreaterThan(0);
    expect(calls(w as unknown as Flow)).toEqual([]);
  });
  it('the guard sees a read, a create and a list of the table', () => {
    const t = load('example-scheduled-bot.json');
    expect(onTheTable(t)).toEqual([]);
    const read = structuredClone(t);
    read.nodes.push({ id: 'x', name: 'A read', type: 'n8n-nodes-base.dataTable', typeVersion: 1.1, position: [0, 900], parameters: { resource: 'row', operation: 'get', dataTableId: { __rl: true, mode: 'name', value: STEPS_TABLE } } });
    read.nodes.push({ id: 'y', name: 'A create', type: 'n8n-nodes-base.dataTable', typeVersion: 1.1, position: [0, 1100], parameters: { resource: 'table', operation: 'create', tableName: STEPS_TABLE } });
    read.nodes.push({ id: 'z', name: 'A list', type: 'n8n-nodes-base.dataTable', typeVersion: 1.1, position: [0, 1300], parameters: { resource: 'table', operation: 'list', options: { filterName: STEPS_TABLE } } });
    expect(onTheTable(read)).toEqual(['A read', 'A create', 'A list']);
  });
  it('every call of RPA: Approved steps asks for one of its wants, with a name and a want only', () => {
    const all: Flow[] = [...shippedTemplates.map((f) => load(f)), ...patterns.map(pattern), ...generated.map(([, w]) => w as unknown as Flow)];
    let n = 0;
    for (const w of all) for (const c of calls(w)) {
      n += 1;
      const inputs = c.parameters.workflowInputs as { value: { name: string; want: string }; schema: { id: string }[] };
      expect(APPROVED_STEPS_WANTS, `${w.name}: ${c.name}`).toContain(inputs.value.want);
      expect(inputs.schema.map((s) => s.id), `${w.name}: ${c.name}`).toEqual(['name', 'want']);
      expect(c.parameters, `${w.name}: ${c.name}`).toEqual(approvedStepsCall(undefined, inputs.value.name, inputs.value.want as (typeof APPROVED_STEPS_WANTS)[number]));
    }
    // The scheduled bot example (1: Get pending), the coding agent access (3) and the patterns (2: Get pending in
    // bot-with-repair and desktop-bot-with-repair). Every Run steps calls the reader itself (Steps From → An Approved
    // Bot): the next test. None asks for the active row to map it into a Run steps.
    expect(n).toBe(6);
  });
  it('every Run steps of a shipped template, a pattern or a generated workflow runs an approved bot: its name and RPA: Approved steps typed, nothing mapped from a read of the steps', () => {
    const all: Flow[] = [...shippedTemplates.map((f) => load(f)), ...patterns.map(pattern), ...generated.map(([, w]) => w as unknown as Flow)];
    let n = 0;
    for (const w of all) for (const r of runs(w)) {
      n += 1;
      const at = `${w.name}: ${r.name}`;
      expect(r.parameters.stepsFrom, at).toBe('approved');
      // Bot Name and Approved Steps Workflow are taken only as typed: an expression there stops the run.
      expect(typeof r.parameters.botName, at).toBe('string');
      expect(String(r.parameters.botName), at).not.toMatch(/^=|\{\{/);
      expect(String(r.parameters.botName).length, at).toBeGreaterThan(0);
      expect([approvedStepsPicker(undefined), approvedStepsPicker('wf-approved')], at).toContainEqual(r.parameters.approvedStepsWorkflow);
      // What An Approved Bot hides is never written: no Steps, Signature or Approved By mapped from a read of the steps.
      for (const key of ['steps', 'requireSignedSteps', 'unsignedNotice', 'signature', 'approvedBy']) expect(r.parameters, `${at}: ${key}`).not.toHaveProperty(key);
      for (const key of ['name', 'expectedVersion', 'allowUnsignedWrites']) expect(r.parameters.options ?? {}, `${at}: options.${key}`).not.toHaveProperty(key);
    }
    // The scheduled bot example and the one-time sign-in code (2), one in each pattern but queue-add-items (7), and in the
    // generated workflows: browser, desktop, both (2) and many accounts.
    expect(n).toBe(14);
  });
  it('no shipped template maps Steps, Signature, Approved By or Expected Version into a Run steps by expression', () => {
    // The shape before Steps From (a read of the active row, its fields mapped into Run steps) is never shipped again: a
    // Run steps that holds one of these as an expression fails here, whatever the node before it is called. Sign Steps
    // nodes sign and check rows, and map them on purpose.
    for (const f of shippedTemplates) for (const n of runs(load(f))) {
      const p = n.parameters as Record<string, unknown> & { options?: Record<string, unknown> };
      for (const value of [p.steps, p.signature, p.approvedBy, p.options?.expectedVersion]) expect(typeof value === 'string' && value.startsWith('='), `${f}: ${n.name}`).toBe(false);
    }
  });
  it('every shipped Import Steps node that writes a bot is one the setup command gives the reader: no bot is handed over with its call unpicked', () => {
    // Writes a bot: Import Steps, not Try Only (a try writes no workflow). The setup command sets Options → Approved
    // Steps Workflow on each of these (setup-entries.test.ts "RPA: Approved steps" checks it after a run); a new one fails here
    // until it does too.
    const writers = shippedTemplates.flatMap((f) => load(f).nodes
      .filter((n) => n.type === 'n8n-nodes-rpa.playwright' && n.parameters.operation === 'importSteps' && (n.parameters.options as { tryOnly?: unknown } | undefined)?.tryOnly !== true)
      .map((n) => `${f}: ${n.name}`));
    expect(writers.sort()).toEqual([`${SHIPPED_WORKFLOWS.codingAgentAccess.file}: Import for approval`, `${SHIPPED_WORKFLOWS.importForm.file}: Import steps`].sort());
    const reader = { id: 'w-reader', name: APPROVED_STEPS_WORKFLOW };
    const entry = entryNodes(undefined, {
      header: { id: 'h', name: 'header' }, signing: { id: 's', name: 'signing' }, approvedSteps: reader,
      facts: { emailApproval: false, approver: '', notifyApprovers: false, approvalSiteLoginId: '', approvalSiteLogin: '' },
    });
    expect(entry.find((n) => n.name === 'Import for approval')!.parameters.options.approvedStepsWorkflowId).toEqual(approvedStepsValue(reader));
    expect(entry.find((n) => n.name === 'Try steps')!.parameters.options).not.toHaveProperty('approvedStepsWorkflowId');
  });
});

describe('RPA: Approved steps', () => {
  const t: Template = load(READER);
  type Rows = Record<string, unknown>[];
  /** Answer as n8n evaluates it: Called's item, and the rows the read that ran returned. */
  const answer = (want: string, name: string, ran: { 'Rows of the name'?: Rows; 'Every row'?: Rows } = {}) => (evaluate(String(byName(t, 'Answer').parameters.jsonOutput), {
    $: (node: string) => {
      if (node === 'Called') return { first: () => ({ json: { name, want } }) };
      const rows = ran[node as keyof typeof ran];
      return { isExecuted: rows !== undefined, all: () => (rows ?? []).map((json) => ({ json })) };
    },
  }) as { rows: Rows }).rows;
  const row = (version: number, status: string, over: Record<string, unknown> = {}) => ({
    id: version, name: 'orders', version, steps: `{"v":${version}}`, hash: `h${version}`, signature: `s${version}`, approvedBy: 'approver@example.com', approvedAt: '2026-11-01T00:00:00.000Z', status, expiresAt: '2026-12-10T00:00:00.000Z', ...over,
  });
  const ROWS = [row(1, 'superseded'), row(2, 'active'), row(3, 'rejected'), row(4, 'pending'), row(5, 'failed'), row(6, 'expired')];

  it('is called by another workflow with name and want, and only by the workflows of its own project', () => {
    expect(t.name).toBe(APPROVED_STEPS_WORKFLOW);
    expect(byName(t, 'Called')).toMatchObject({ type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, parameters: { inputSource: 'workflowInputs', workflowInputs: { values: [{ name: 'name' }, { name: 'want' }] } } });
    expect(t.nodes.filter((n) => /trigger|webhook|form/i.test(n.type)).map((n) => n.name)).toEqual(['Called']);
    // Least privilege: what it returns is how a bot works and who approved it. Never "any workflow", which on an n8n
    // several teams share lets each read the others'; a caller of another project is let in by id (workflowsFromAList).
    expect(t.settings).toEqual({ executionOrder: 'v1', saveDataSuccessExecution: 'none', availableInMCP: false, callerPolicy: 'workflowsFromSameOwner' });
    expect(byName(t, 'About this workflow').parameters.content).toContain('**This workflow can be called by: workflows in the same project.**');
  });
  it('the setup command makes it with the template\'s settings, never "any workflow" (an update keeps the settings in n8n: setup/sync.mts)', () => {
    expect(approvedStepsSettings()).toEqual({ executionOrder: 'v1', saveDataSuccessExecution: 'none', availableInMCP: false, callerPolicy: 'workflowsFromSameOwner' });
  });
  it('saves no successful execution, which would hold the steps it returned, and still saves a failed one (n8n\'s default)', () => {
    expect(t.settings).toMatchObject({ saveDataSuccessExecution: 'none' });
    expect(t.settings).not.toHaveProperty('saveDataErrorExecution');
    const doc = readFileSync(new URL('../../../docs/reference/templates.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
    expect(doc).toContain('**It saves no successful execution.** Each one would hold the approved steps it returned, one more for every run of every bot. Failed executions are still saved.');
  });
  it('only reads: it lists the tables, reads rows, and makes, writes and deletes nothing', () => {
    const tables = t.nodes.filter((n) => n.type === 'n8n-nodes-base.dataTable');
    expect(tables.map((n) => [n.name, n.parameters.resource, n.parameters.operation])).toEqual([
      ['Steps table', 'table', 'list'], ['Every row', 'row', 'get'], ['Rows of the name', 'row', 'get'],
    ]);
    expect(t.nodes.map((n) => n.type).filter((x) => !['n8n-nodes-base.stickyNote', 'n8n-nodes-base.executeWorkflowTrigger', 'n8n-nodes-base.dataTable', 'n8n-nodes-base.if', 'n8n-nodes-base.set', 'n8n-nodes-base.splitOut'].includes(x))).toEqual([]);
    for (const n of tables) expect(n.onError, n.name).toBeUndefined();
  });
  it('reads rows only when its project has playwright_steps: before the first approval it answers no row and makes no table', () => {
    expect(targets(t, 'Called')).toEqual([['Steps table']]);
    expect(byName(t, 'Steps table').parameters).toEqual({ resource: 'table', operation: 'list', returnAll: true, options: { filterName: STEPS_TABLE } });
    expect(byName(t, 'Steps table')).toMatchObject({ alwaysOutputData: true, executeOnce: true });
    expect(targets(t, 'Steps table')).toEqual([['Table there?']]);
    expect(targets(t, 'Table there?')).toEqual([['Every bot?'], ['Answer']]);
    expect(targets(t, 'Every bot?')).toEqual([['Every row'], ['Rows of the name']]);
    for (const read of ['Every row', 'Rows of the name']) expect(targets(t, read)).toEqual([['Answer']]);
    expect(targets(t, 'Answer')).toEqual([['Rows']]);
    // The name filter of n8n's list matches part of a name: only a table of exactly this name counts.
    const there = (names: string[]) => evaluate(String((byName(t, 'Table there?').parameters.conditions as { conditions: { leftValue: string }[] }).conditions[0].leftValue), {
      $: () => ({ all: () => names.map((name) => ({ json: name ? { name } : {} })) }),
    });
    expect(there([STEPS_TABLE])).toBe(true);
    expect(there(['playwright_steps_old', ''])).toBe(false);
    expect(there([''])).toBe(false);
    // The check of the templates finds a read of a table no node made: here every read is behind Table there?.
    expect(tablesNotMadeFirst(t).sort()).toEqual(['Every row uses playwright_steps', 'Rows of the name uses playwright_steps']);
    // No table: no read ran, and the answer is no row (Rows then gives n8n's one empty item, as a Data Table read does).
    for (const want of APPROVED_STEPS_WANTS) expect(answer(want, 'orders')).toEqual([]);
    expect(byName(t, 'Rows')).toMatchObject({ type: 'n8n-nodes-base.splitOut', alwaysOutputData: true, parameters: { fieldToSplitOut: 'rows' } });
  });
  it('active: the newest active row of the name with its signed steps, and nothing else of it', () => {
    expect(answer('active', 'orders', { 'Rows of the name': [...ROWS, row(7, 'active', { name: 'other' })] })).toEqual([
      { name: 'orders', version: 2, steps: '{"v":2}', signature: 's2', approvedBy: 'approver@example.com' },
    ]);
    expect(answer('active', 'orders', { 'Rows of the name': [row(2, 'active'), row(8, 'active'), row(4, 'pending')] }).map((r) => r.version)).toEqual([8]);
    expect(answer('active', 'orders', { 'Rows of the name': [row(4, 'pending')] })).toEqual([]);
    expect(answer('active', 'orders', { 'Rows of the name': [{}] })).toEqual([]);
  });
  it('pending: the rows that wait for a decision or failed to sign, without steps or signature', () => {
    expect(answer('pending', 'orders', { 'Rows of the name': ROWS })).toEqual([
      { name: 'orders', version: 4, status: 'pending', expiresAt: '2026-12-10T00:00:00.000Z', hash: 'h4' },
      { name: 'orders', version: 5, status: 'failed', expiresAt: '2026-12-10T00:00:00.000Z', hash: 'h5' },
    ]);
  });
  it('versions: every row of the name, version and state only; status: the same, with the newest active row\'s signed steps', () => {
    const lean = ROWS.map((r) => ({ name: r.name, version: r.version, status: r.status, expiresAt: r.expiresAt }));
    expect(answer('versions', 'orders', { 'Rows of the name': ROWS })).toEqual(lean);
    expect(answer('status', 'orders', { 'Rows of the name': ROWS })).toEqual(lean.map((r) => (r.version === 2 ? { ...r, steps: '{"v":2}', signature: 's2', approvedBy: 'approver@example.com' } : r)));
    expect(JSON.stringify(answer('versions', 'orders', { 'Rows of the name': ROWS }))).not.toMatch(/steps|signature|hash/);
  });
  it('list: every bot\'s rows, version and state only; another want, or a name with no rows: no row', () => {
    const every = [...ROWS, row(1, 'active', { name: 'invoices' }), { name: '' }];
    expect(answer('list', '', { 'Every row': every }).map((r) => [r.name, r.version, r.status])).toEqual([...ROWS.map((r) => [r.name, r.version, r.status]), ['invoices', 1, 'active']]);
    expect(JSON.stringify(answer('list', '', { 'Every row': every }))).not.toMatch(/steps|signature|hash/);
    expect(answer('sign', 'orders', { 'Rows of the name': ROWS })).toEqual([]);
    expect(answer('active', 'invoices', { 'Rows of the name': [] })).toEqual([]);
  });
  it('the row filter is the caller\'s name, as a literal or an expression, and the reads are the table\'s own columns', () => {
    const p = byName(t, 'Rows of the name').parameters as { filters: { conditions: { keyName: string; condition: string; keyValue: string }[] } };
    expect(p.filters.conditions).toEqual([{ keyName: 'name', condition: 'eq', keyValue: "={{ $('Called').first().json.name }}" }]);
    expect(STEPS_TABLE_COLUMNS.map((c) => c.name)).toEqual(expect.arrayContaining(['name', 'version', 'steps', 'signature', 'approvedBy', 'status', 'expiresAt', 'hash']));
  });
});
