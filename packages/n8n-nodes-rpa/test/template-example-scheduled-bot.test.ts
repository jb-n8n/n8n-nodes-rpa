// RPA example: Scheduled bot with self-repair.
import { describe, expect, it } from 'vitest';
import { type IDataObject } from 'n8n-workflow';
import { type TaskResult } from 'n8n-rpa-engine';
import { nodeOutputs } from '../nodes/Playwright/description/io.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { approvedStepsCall, approvedStepsPicker, RUN_TABLE, RUN_TABLE_COLUMNS, RUN_TABLE_FIRST_COLUMNS, STEPS_TABLE } from '../nodes/Playwright/rows.js';
import { FAILURE_SENTENCE } from '../nodes/Playwright/import/workflow.js';
import { agentOk, fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { harness } from './harness.js';
import { BOT_NAME, COLOUR, DATA_TABLE, FILES, NODE_TYPE, STICKY, byName, evaluate, load, stamp, loadInN8n, render, sticky, table, targets } from './template-harness.js';

/** Get pending's versions (RPA: Approved steps, want versions), less the empty item: FEED_VERSIONS in template-src/snippets.js. */
const VERSIONS = "($('Get pending').isExecuted ? $('Get pending').all().map((i) => i.json).filter((r) => r.status) : [])";
/** The version in use, the highest active one: VERSION_IN_USE. */
const IN_USE = `Math.max(0, ...${VERSIONS}.filter((r) => r.status === 'active').map((r) => Number(r.version) || 0))`;
const AI_REPAIR = `={{ ((rows, inUse) => rows.filter((r) => (r.status === 'failed' ? !(Number(r.version) <= inUse) : r.status === 'pending' && DateTime.fromISO(r.expiresAt) > $now)).length === 0)(${VERSIONS}, ${IN_USE}) }}`;

describe('example-scheduled-bot.json', () => {
  const t = load('example-scheduled-bot.json');
  const run = byName(t, 'Run steps');
  it('has the colour-coded stickies: Set once (green, credential map), Change per site (gold, checklist, no colour word in its title: n8n has no orange), First run and Why signed steps (grey)', () => {
    expect(sticky(t, 'About this workflow').color).toBe(COLOUR.grey);
    expect(sticky(t, 'Set once').color).toBe(COLOUR.green);
    expect(sticky(t, 'Change per site').color).toBe(COLOUR.gold);
    expect(sticky(t, 'Change per site').content.split('\n')[0]).toBe('### Change per site');
    expect(sticky(t, 'First run').color).toBe(COLOUR.grey);
    expect(sticky(t, 'Why signed steps').color).toBe(COLOUR.grey);
    const map = sticky(t, 'Set once').content;
    for (const s of ['**RPA Browser**: Run steps', '**RPA Site Login**: Run steps', '**RPA Step Verification**: Run steps', '**RPA Step Signing**: Sign steps in RPA: Approve by email only','**Chat model**', '**Alert on failure**', 'RPA: Approve by email', 'the run log table is created on the first run', 'In **Get pending** and in **Run steps → Approved Steps Workflow**, choose **RPA: Approved steps**.']) {
      expect(map).toContain(s);
    }
    // The workflow that runs the bot checks approvals and never holds the key that makes them.
    expect(map).not.toContain('**RPA Step Signing**: Run steps');
    const checklist = sticky(t, 'Change per site').content;
    for (const s of ['**Bot Name**', '**RPA Site Login**', '**Goal**', '**Options → ID Pattern**', 'nothing else']) expect(checklist).toContain(s);
    // The bot's name is set in one place, Bot Name, which takes no expression.
    expect(checklist).toContain('1. **Bot Name** on **Run steps** (typed, never an expression)\n');
    expect(checklist).not.toContain('Settings');
    // A different Site Login needs its own copy of RPA: Approve by email, and the copy's Approve steps must call it.
    expect(checklist).toContain('in your copy of RPA: Approve by email: the signature binds the credential), and point **Approve steps** at that copy (it signs with its own Site Login)');
    // The workflows have names, not the numbers they had up to 0.2.0.
    for (const note of t.nodes.filter((n: { type: string }) => n.type === 'n8n-nodes-base.stickyNote')) expect(note.parameters.content).not.toMatch(/\bworkflow \d/);
    expect(checklist).not.toMatch(/\bfour\b/);
    // No row yet: Run steps builds version 1 itself (Steps From: An Approved Bot, AI Repair on).
    expect(sticky(t, 'First run').content).toContain('With no approved version yet, **RPA: Approved steps** gives **Run steps** no row');
    // While version 1 waits for approval the scheduled runs report that no version is approved (NO_APPROVED_VERSION): expected.
    expect(sticky(t, 'First run').content).toContain('While version 1 waits for approval, AI Repair is off, so scheduled runs end with the configuration error that no version of the bot is approved yet. That is expected until you approve.');
    expect(sticky(t, 'Why signed steps').content).toMatch(/script_untrusted/);
    expect(sticky(t, 'Why signed steps').content).toContain('Keep **Steps From** on **An Approved Bot**');
    // Accepted risk: the version Run steps expects comes from the table it guards, so a table editor can roll back.
    expect(sticky(t, 'Why signed steps').content).toContain('Anyone who can edit the playwright_steps table can switch the feed back to an earlier approved version.');
  });
  it('Every 6 hours → Get pending → Run steps, with the chat model on the Model input', () => {
    // The top branch first (v1 order): the run log's table, created when it is missing, then the feed. No steps table:
    // the approved steps come from RPA: Approved steps.
    expect(targets(t, 'Every 6 hours')).toEqual([['Create run log table', 'Get pending']]);
    expect(targets(t, 'Create run log table')).toEqual([]);
    expect(byName(t, 'Create run log table').position[1]).toBeLessThan(byName(t, 'Get pending').position[1]);
    expect(JSON.stringify(t.nodes.filter((n) => n.type === DATA_TABLE))).not.toContain(STEPS_TABLE);
    expect(targets(t, 'Get pending')).toEqual([['Run steps']]);
    // No node before Run steps reads the active row: Run steps gets it itself.
    expect(t.nodes.map((n) => n.name)).not.toContain('Get active steps');
    expect(targets(t, 'Chat model', 'ai_languageModel')).toEqual([['Run steps']]);
  });
  it("the bot's name is set in one place, Run steps → Bot Name: no Settings node, and every node that names the bot reads it there", () => {
    expect(t.nodes.map((n) => n.name)).not.toContain('Settings');
    const text = JSON.stringify(t.nodes);
    // No node reads a Settings node, nor a name from any node's output.
    expect(text).not.toContain("$('Settings')");
    expect(text).not.toMatch(/\.json\.name\b/);
    // Every read of a bot's name is Run steps → Bot Name: Get pending 1, Log run 1, Alert on failure 4 (subject, text and
    // the two waiting sentences), Log failed run 1, Stop and Error 3.
    expect(text.match(/\.params\.botName/g)).toHaveLength(10);
    expect(text.split(BOT_NAME)).toHaveLength(11);
    const reads = Object.fromEntries(t.nodes.map((n) => [n.name, JSON.stringify(n.parameters).split(BOT_NAME).length - 1]).filter(([, k]) => k));
    expect(reads).toEqual({ 'Get pending': 1, 'Log run': 1, 'Alert on failure': 4, 'Log failed run': 1, 'Stop and Error': 3 });
    expect(table(byName(t, 'Log run')).columns?.value?.name).toBe(`={{ ${BOT_NAME} }}`);
    expect(String(byName(t, 'Log failed run').parameters.jsonOutput)).toContain(`name: ${BOT_NAME},`);
    expect(String(byName(t, 'Stop and Error').parameters.errorMessage)).toContain(`name: ${BOT_NAME},`);
    // Bot Name itself is typed (it takes no expression).
    expect(run.parameters.botName).toBe('example-feed');
  });
  it('Get pending: RPA: Approved steps asked for every version of the bot named in Run steps → Bot Name, without its steps', () => {
    const n = byName(t, 'Get pending');
    expect(n).toMatchObject({ type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2 });
    expect(n.parameters).toEqual(approvedStepsCall(undefined, `={{ ${BOT_NAME} }}`, 'versions'));
  });
  it('Run steps runs an approved bot: Bot Name typed, RPA: Approved steps to pick, nothing mapped from a row, once per run, AI Repair off while a version holds it', () => {
    expect(run).toMatchObject({ type: NODE_TYPE, typeVersion: 2.1, onError: 'continueErrorOutput', executeOnce: true });
    expect(run.parameters).toEqual({
      ...stamp('scheduledBot'),
      operation: 'runSteps',
      runsOn: 'browser',
      stepsFrom: 'approved',
      botName: 'example-feed',
      approvedStepsWorkflow: approvedStepsPicker(undefined),
      aiRepair: AI_REPAIR,
      goal: 'Read every current notice and hold bulletin for this location (IDs look like N26-0417). The section may be renamed or moved in the menu; skip archived bulletins.',
      options: {
        idPattern: 'N26-\\d{4}',
        totalPattern: 'Showing \\d+-\\d+ of (\\d+)',
        saveTrace: 'onFailure',
      },
    });
  });
  it('the AI Repair expression is off only while an unexpired pending row exists (bootstrap item, expired rows and other states do not count)', () => {
    /** Get pending's items: the rows of the name with their status, and an active row of `inUse` when given. */
    const at = (rows: IDataObject[], inUse?: number) => evaluate(AI_REPAIR, {
      $: (name: string) => {
        expect(name).toBe('Get pending');
        return { isExecuted: true, all: () => [...rows, ...(inUse === undefined ? [] : [{ status: 'active', version: inUse }])].map((json) => ({ json })) };
      },
      DateTime: { fromISO: (s: unknown) => new Date(String(s)) },
      $now: new Date('2026-10-06T12:00:00.000Z'),
    });
    expect(at([])).toBe(true);
    expect(at([{}])).toBe(true);
    expect(at([{ status: 'pending', version: 2, expiresAt: '2026-10-07T12:00:00.000Z' }], 1)).toBe(false);
    expect(at([{ status: 'pending', version: 2, expiresAt: '2026-10-05T12:00:00.000Z' }], 1)).toBe(true);
    expect(at([{ status: 'pending', version: 2, expiresAt: '2026-10-05T12:00:00.000Z' }, { status: 'pending', version: 3, expiresAt: '2026-10-09T00:00:00.000Z' }])).toBe(false);
    // Rows that hold nothing, whatever their expiresAt: the active, superseded, rejected and expired ones.
    for (const status of ['active', 'superseded', 'rejected', 'expired']) expect(at([{ status, version: 9, expiresAt: '2026-10-09T00:00:00.000Z' }], 1), status).toBe(true);
    // Approved but not signed (RPA: Approve by email marks it failed): AI Repair stays off while that row is newer than
    // the version in use (the highest active one), whatever its expiresAt, so a repair that would fail the same way is
    // not paid for every 6 hours.
    expect(at([{ status: 'failed', version: 4 }], 3)).toBe(false);
    expect(at([{ status: 'failed', version: 1 }])).toBe(false);
    expect(at([{ status: 'failed', version: 4 }], 5)).toBe(true);
    expect(at([{ status: 'failed', version: 4 }], 4)).toBe(true);
    expect(at([{ status: 'failed', version: 4 }, { status: 'active', version: 2 }], 5)).toBe(true);
  });
  it('Data → Log run → destination; Repaired Steps → Approve steps; the error output, index 2, → Alert on failure → Log failed run → Write failed run row → Stop and Error', () => {
    expect(nodeOutputs('runSteps', run.parameters.aiRepair)).toHaveLength(2); // so n8n appends the error output at index 2
    expect(targets(t, 'Run steps')).toEqual([['Log run'], ['Approve steps'], ['Alert on failure']]);
    expect(t.connections['Run steps'].main[2][0]).toEqual({ node: 'Alert on failure', type: 'main', index: 0 });
    expect(targets(t, 'Log run')).toEqual([['Send data to destination']]);
    expect(targets(t, 'Alert on failure')).toEqual([['Log failed run']]);
    expect(targets(t, 'Log failed run')).toEqual([['Write failed run row']]);
    expect(targets(t, 'Write failed run row')).toEqual([['Stop and Error']]);
    expect(targets(t, 'Stop and Error')).toEqual([]);
    // As in the workflow the import form hands over: the row is written column by column, and a row that cannot be
    // written still ends the run at Stop and Error.
    expect(byName(t, 'Log failed run')).toMatchObject({ type: 'n8n-nodes-base.set', parameters: { mode: 'raw' } });
    expect(byName(t, 'Write failed run row')).toMatchObject({ type: DATA_TABLE, onError: 'continueRegularOutput' });
    expect(table(byName(t, 'Write failed run row'))).toMatchObject({ operation: 'insert', dataTableId: { value: RUN_TABLE }, columns: { mappingMode: 'autoMapInputData' } });
    expect(table(byName(t, 'Write failed run row')).columns?.schema?.map((c) => c.id)).toEqual(RUN_TABLE_COLUMNS.map((c) => c.name));
    expect(byName(t, 'Stop and Error')).toMatchObject({ type: 'n8n-nodes-base.stopAndError', parameters: { errorType: 'errorMessage' } });
    expect(byName(t, 'Send data to destination').type).toBe('n8n-nodes-base.noOp');
    expect(byName(t, 'Approve steps')).toMatchObject({
      type: 'n8n-nodes-base.executeWorkflow',
      parameters: { source: 'database', workflowId: { cachedResultName: FILES['approve-by-email.json'] }, options: { waitForSubWorkflow: false } },
    });
  });
  it('n8n keeps every Run steps parameter on load and gives the node a Model input, then Data, Repaired Steps and Error', () => {
    const loaded = loadInN8n(run);
    expect(loaded.parameters).toMatchObject(run.parameters);
    expect(loaded.inputs).toEqual(['main', 'ai_languageModel']);
    expect(loaded.outputs).toEqual(['Data', 'Repaired Steps', 'Error']);
  });
  it('Log run and Log failed run write one run row each, from a real Data item and a real error item (duration and tokens included)', async () => {
    expect(table(byName(t, 'Log run'))).toMatchObject({ operation: 'insert', dataTableId: { value: RUN_TABLE }, columns: { mappingMode: 'defineBelow' } });
    // Only the first ten columns: a table made by an earlier version has them, so the data feed never fails on one.
    expect(Object.keys(table(byName(t, 'Log run')).columns?.value ?? {})).toEqual(RUN_TABLE_FIRST_COLUMNS.map((c) => c.name));
    /** The columns Create run log table reports: every column of a new table, unless another list is given. */
    const row = (name: string, json: IDataObject, runItem: IDataObject = json, columns: unknown = RUN_TABLE_COLUMNS) => {
      const scope = {
        $json: json, $execution: { id: 'exec-9' },
        $: (node: string) => ({
          item: { json: node === 'Run steps' ? runItem : {} },
          params: node === 'Run steps' ? run.parameters : {},
          first: () => ({ json: node === 'Create run log table' ? { name: RUN_TABLE, columns } : {} }),
        }),
      };
      if (name === 'Log failed run') return evaluate(String(byName(t, name).parameters.jsonOutput), scope) as IDataObject;
      return Object.fromEntries(Object.entries(table(byName(t, name)).columns?.value ?? {}).map(([col, v]) => [col, typeof v === 'string' && v.startsWith('=') ? evaluate(v, scope) : v]));
    };
    // What Run steps really emits for an engine result (Data item or error item), with AI Repair on and a model connected.
    const steps = {
      name: 'example-feed', version: 2, startUrl: 'https://example.com/list',
      steps: [{ intent: 'Open the list', goto: 'https://example.com/list' }, { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'N26-\\d{4}' } }],
    };
    const runParams = {
      operation: 'runSteps', steps, startUrl: 'https://example.com/list', requireSignedSteps: false, aiRepair: true, goal: 'Read every item in the list.',
      options: { name: 'example-feed', idPattern: 'N26-\\d{4}', saveTrace: 'never' },
    };
    const emitted = async (result: TaskResult, params: Record<string, unknown> = runParams): Promise<IDataObject> => {
      const ctx = harness({
        params, rawParameters: params, credentials: { playwrightBrowserApi: { mode: 'local', headless: true } }, continueOnFail: true,
        model: { bindTools: () => ({ invoke: async () => ({ content: 'done', tool_calls: [] }) }) },
      });
      return (await executeRunSteps(ctx, fakeEngine(() => result)))[0][0].json;
    };
    const ROWS = [{ id: 'N26-0001' }, { id: 'N26-0002' }];

    const script = await emitted(scriptOk({ name: 'example-feed', version: 2, hash: 'h2', verified: true, confirmed: true, rows: ROWS, durationMs: 1200 }));
    expect(row('Log run', script)).toEqual({
      name: 'example-feed', lane: 'script', version: 2, hash: 'h2', confirmed: true, rowCount: 2, durationMs: 1200, llmTokens: 0, code: '', executionId: 'exec-9',
    });
    const agent = await emitted(agentOk({ rows: ROWS, confirmed: true, llmCalls: 3, tokens: 5400, durationMs: 21_000 }));
    expect(row('Log run', agent)).toMatchObject({ lane: 'agent', version: 2, confirmed: true, rowCount: 2, durationMs: 21_000, llmTokens: 5400, code: '' });

    const failure = await emitted(taskFail('drift_detected', 'Open the list: no match', { lane: 'agent', version: 3, hash: 'h3', llmCalls: 2, tokens: 3100, durationMs: 4200 }));
    const guidance = String((failure.details as IDataObject).guidance);
    expect(guidance).not.toBe('');
    expect(row('Log failed run', { success: true }, failure)).toEqual({
      name: 'example-feed', code: 'drift_detected', message: 'Open the list: no match', guidance, file: '', account: '',
      lane: 'agent', version: 3, hash: 'h3', confirmed: false, rowCount: 0, durationMs: 4200, llmTokens: 3100, executionId: 'exec-9',
    });
    // A table made by an earlier version: only the columns it has, so the row is written and the run still stops.
    const older = RUN_TABLE_FIRST_COLUMNS.map((c) => ({ name: c.name, type: c.type }));
    expect(row('Log failed run', { success: true }, failure, older)).toEqual({
      name: 'example-feed', lane: 'agent', version: 3, hash: 'h3', confirmed: false, rowCount: 0, durationMs: 4200, llmTokens: 3100, code: 'drift_detected', executionId: 'exec-9',
    });
    // No list of columns at all: the ten every table has.
    for (const none of [null, []]) expect(Object.keys(row('Log failed run', { success: true }, failure, none)).sort()).toEqual(RUN_TABLE_FIRST_COLUMNS.map((c) => c.name).sort());
    // A long message is cut to 1,000 characters.
    const long = { ...failure, message: 'x'.repeat(1500) };
    expect(String(row('Log failed run', {}, long).message)).toBe(`${'x'.repeat(999)}…`);
    const config = await emitted(scriptOk(), { ...runParams, steps: '{' });
    expect((config.details as IDataObject).configError).toBe(true);
    expect(row('Log failed run', { success: true }, config)).toMatchObject({ code: 'config_error', version: 0, hash: '', lane: '', durationMs: 0, llmTokens: 0 });
  });
  it('Alert on failure names the code (config_error for configuration errors), the bot in Run steps → Bot Name and the message', () => {
    const p = byName(t, 'Alert on failure').parameters as { subject: string; text: string; options: { fileAttachments: string } };
    const scope = (json: IDataObject) => ({ $json: json, $execution: { id: 'exec-9' }, $binary: {}, $: (node: string) => ({ params: node === 'Run steps' ? run.parameters : {} }) });
    const drift = { error: 'drift_detected: Open the list: no match', message: 'Open the list: no match', details: { code: 'drift_detected', version: 3, lane: 'script' } };
    expect(render(p.subject, scope(drift))).toBe('RPA drift_detected on example-feed');
    expect(render(p.text, scope(drift))).toMatch(/^drift_detected on example-feed \(steps v3, script lane\)\n\nOpen the list: no match\n/);
    const config = { error: 'Steps is not valid JSON', message: 'Steps is not valid JSON', details: { configError: true, code: null } };
    expect(render(p.subject, scope(config))).toBe('RPA config_error on example-feed');
    expect(p.options.fileAttachments).toContain('$binary.trace');
  });
  describe('a failure ends at Stop and Error, and names steps that wait for approval', () => {
    const NOW = new Date('2026-10-06T12:00:00.000Z');
    const drift = {
      error: 'drift_detected: detect afterLogin: none of logged_in, login_failed appeared', message: 'detect afterLogin: none of logged_in, login_failed appeared',
      details: { code: 'drift_detected', version: 2, lane: 'script', guidance: 'The site changed. Turn on AI Repair, or fix the steps.' },
    };
    // Get pending's items (want versions): the rows of the name with their status, or one empty item.
    const PENDING = [{ status: 'pending', version: 3, expiresAt: '2026-10-07T12:00:00.000Z' }, { status: 'pending', version: 9, expiresAt: '2026-10-01T12:00:00.000Z' }, {}];
    const PENDING_FOR_BRACKETS = [{ status: 'pending', version: 3, expiresAt: '2026-10-07T12:00:00.000Z' }];
    const WAITING = 'Steps version 3 for example-feed are waiting for approval, so AI Repair is off until they are approved, rejected or expire. To approve them, open the approval email that RPA: Approve by email sent and click Approve; the next run uses them.';
    const scope = (json: IDataObject, pending: IDataObject[]) => ({
      $json: json, $execution: { id: 'exec-9' }, $binary: {}, $now: NOW, DateTime: { fromISO: (v: unknown) => new Date(String(v)) },
      $: (node: string) => ({
        isExecuted: true,
        item: { json },
        params: node === 'Run steps' ? run.parameters : {},
        first: (branch?: number) => {
          if (node === 'Run steps') expect(branch).toBe(2);
          return { json };
        },
        all: () => (node === 'Get pending' ? pending : []).map((p) => ({ json: p })),
      }),
    });
    const stop = String(byName(t, 'Stop and Error').parameters.errorMessage);
    const alert = String((byName(t, 'Alert on failure').parameters as { text: string }).text);

    it('Stop and Error words a failure as the workflow the import form hands over does', () => {
      expect(stop).toContain(`(${FAILURE_SENTENCE})(`);
      expect(evaluate(stop, scope(drift, []))).toBe('The run failed: drift_detected on example-feed. Detect afterLogin: none of logged_in, login_failed appeared. What to do: The site changed. Turn on AI Repair, or fix the steps.');
      const config = { error: 'Steps is not valid JSON', message: 'Steps is not valid JSON', details: { configError: true, code: null, guidance: '' } };
      expect(evaluate(stop, scope(config, []))).toBe('The run failed: config_error on example-feed. Steps is not valid JSON.');
      // What reaches n8n's error view holds no angle brackets of its own.
      expect(String(evaluate(stop, scope(drift, PENDING_FOR_BRACKETS)))).not.toMatch(/[<>]/);
    });
    it('while steps wait for approval, Stop and Error and the alert name the newest version waiting and how to approve it', () => {
      expect(evaluate(stop, scope(drift, PENDING))).toBe(`The run failed: drift_detected on example-feed. Detect afterLogin: none of logged_in, login_failed appeared. ${WAITING} What to do: The site changed. Turn on AI Repair, or fix the steps.`);
      expect(render(alert, scope(drift, PENDING))).toBe('drift_detected on example-feed (steps v2, script lane)\n\n'
        + `detect afterLogin: none of logged_in, login_failed appeared\n${WAITING}\nWhat to do: The site changed. Turn on AI Repair, or fix the steps.\nExecution: exec-9\n\n`
        + 'The error codes are explained in docs/reference/errors.md in the n8n-nodes-rpa repository.');
      // Expired rows and the bootstrap item do not count.
      for (const pending of [[], [PENDING[1], PENDING[2]]]) {
        expect(render(alert, scope(drift, pending))).not.toContain('waiting for approval');
        expect(evaluate(stop, scope(drift, pending))).not.toContain('waiting for approval');
      }
    });
    it('while a failed row holds AI Repair, Stop and Error and the alert say why and how to let it repair again', () => {
      const FAILED = [{ status: 'failed', version: 4 }, { status: 'active', version: 2, expiresAt: '2026-10-09T00:00:00.000Z' }];
      const HELD = 'Steps version 4 for example-feed were approved but could not be signed (RPA: Approve by email mailed the approver why), so AI Repair is off: a new repair would fail the same way. Once the cause is fixed, delete that row (status failed) in playwright_steps, and the next run repairs again.';
      expect(evaluate(stop, scope(drift, FAILED))).toBe(`The run failed: drift_detected on example-feed. Detect afterLogin: none of logged_in, login_failed appeared. ${HELD} What to do: The site changed. Turn on AI Repair, or fix the steps.`);
      expect(render(alert, scope(drift, FAILED))).toContain(`\n${HELD}\nWhat to do:`);
      expect(render(alert, scope(drift, FAILED))).not.toContain('waiting for approval');
      // A failed row is never counted as waiting, and both sentences come when both hold.
      expect(evaluate(stop, scope(drift, [...FAILED, PENDING[0]]))).toContain(`${WAITING} ${HELD}`);
      // Once a version above it is in use (the highest active row), the failed row holds nothing, and an active row
      // never counts as waiting.
      const passed = [...FAILED, { status: 'active', version: 5 }];
      expect(evaluate(stop, scope(drift, passed))).toBe('The run failed: drift_detected on example-feed. Detect afterLogin: none of logged_in, login_failed appeared. What to do: The site changed. Turn on AI Repair, or fix the steps.');
      expect(render(alert, scope(drift, passed))).not.toMatch(/waiting for approval|could not be signed/);
    });
    it('the alert says what to do, and points to errors.md when the message itself says it', () => {
      expect(render(alert, scope(drift, []))).toContain('\nWhat to do: The site changed. Turn on AI Repair, or fix the steps.\n');
      const plain = { ...drift, details: { ...drift.details, guidance: '' } };
      expect(render(alert, scope(plain, []))).toContain('\nWhat to do: see docs/reference/errors.md in the n8n-nodes-rpa repository.\n');
    });
  });
  it('needs at most 9 working nodes: stickies, the chat model, the table creation and the destination placeholder not counted', () => {
    const working = t.nodes
      .filter((n) => ![STICKY, '@n8n/n8n-nodes-langchain.lmChatAnthropic', 'n8n-nodes-base.noOp'].includes(n.type) && (n.parameters as { operation?: string }).operation !== 'create')
      .map((n) => n.name);
    expect(working.sort()).toEqual([
      'Alert on failure', 'Approve steps', 'Every 6 hours', 'Get pending', 'Log failed run', 'Log run', 'Run steps', 'Stop and Error', 'Write failed run row',
    ]);
    // 17 nodes in total: 5 stickies, the chat model, the 9 working nodes, the run log's table creation and the destination placeholder.
    expect(t.nodes).toHaveLength(17);
    expect(t.nodes.filter((n) => n.type === STICKY)).toHaveLength(5);
    expect(t.nodes.filter((n) => n.type === 'n8n-nodes-base.noOp').map((n) => n.name)).toEqual(['Send data to destination']);
  });
});
