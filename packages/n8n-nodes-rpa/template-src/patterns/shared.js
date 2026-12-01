// The blocks every workflow pattern shares, each written once. A pattern (template-src/patterns/<name>/workflow.js) is
// Workflow SDK code the n8n MCP runs as one file, with nothing to import, so each pattern holds a copy of the blocks it
// uses, from its `// [shared: <block>]` line to its `// [end shared: <block>]` line. scripts/build-patterns.mjs
// (`pnpm --filter n8n-nodes-rpa templates`) writes them there from this file, then builds each pattern's JSON:
// edit a block here, never in a pattern. test/patterns-shared.test.ts fails when a pattern's copy differs.

// [shared: triggers, tables and active steps]
const runNow = trigger({ type: 'n8n-nodes-base.manualTrigger', version: 1, config: { name: 'Run the bot' } });
const onASchedule = trigger({
  type: 'n8n-nodes-base.scheduleTrigger',
  version: 1.2,
  config: {
    name: 'On a schedule',
    parameters: { rule: { interval: [{ field: 'days', triggerAtHour: 6 }] } },
    notes: 'Every day at 6:00. Set the time the bot should run, then publish the workflow.',
  },
});

// The two tables, made when missing, before anything reads them (as the RPA workflows do). Never change their rows.
const createStepsTable = node({
  type: 'n8n-nodes-base.dataTable',
  version: 1.1,
  config: {
    name: 'Create steps table',
    parameters: {
      resource: 'table', operation: 'create', tableName: 'playwright_steps',
      columns: { column: [
        { name: 'name', type: 'string' }, { name: 'version', type: 'number' }, { name: 'steps', type: 'string' }, { name: 'hash', type: 'string' },
        { name: 'signature', type: 'string' }, { name: 'approvedBy', type: 'string' }, { name: 'approvedAt', type: 'string' }, { name: 'status', type: 'string' },
        { name: 'expiresAt', type: 'string' },
      ] },
      options: { createIfNotExists: true },
    },
    notes: 'Creates playwright_steps when it is missing, before Get active steps reads it.',
  },
});
const createRunLogTable = node({
  type: 'n8n-nodes-base.dataTable',
  version: 1.1,
  config: {
    name: 'Create run log table',
    parameters: {
      resource: 'table', operation: 'create', tableName: 'playwright_runs',
      columns: { column: [
        { name: 'name', type: 'string' }, { name: 'code', type: 'string' }, { name: 'message', type: 'string' }, { name: 'guidance', type: 'string' },
        { name: 'file', type: 'string' }, { name: 'account', type: 'string' }, { name: 'lane', type: 'string' }, { name: 'version', type: 'number' },
        { name: 'hash', type: 'string' }, { name: 'confirmed', type: 'boolean' }, { name: 'rowCount', type: 'number' }, { name: 'durationMs', type: 'number' },
        { name: 'llmTokens', type: 'number' }, { name: 'executionId', type: 'string' },
      ] },
      options: { createIfNotExists: true },
    },
    notes: 'Creates the run log playwright_runs when it is missing.',
  },
});

// The newest approved version of the bot: one row, or one empty item until a version is approved.
const getActiveSteps = node({
  type: 'n8n-nodes-base.dataTable',
  version: 1.1,
  config: {
    name: 'Get active steps',
    parameters: {
      resource: 'row', operation: 'get', dataTableId: { __rl: true, mode: 'name', value: 'playwright_steps' }, matchType: 'allConditions',
      filters: { conditions: [{ keyName: 'name', condition: 'eq', keyValue: BOT }, { keyName: 'status', condition: 'eq', keyValue: 'active' }] },
      returnAll: false, limit: 1, orderBy: true, orderByColumn: 'version', orderByDirection: 'DESC',
    },
    alwaysOutputData: true,
    executeOnce: true,
    notes: 'The newest active version of the bot, or one empty item until a person approves one.',
  },
});
// [end shared: triggers, tables and active steps]

// [shared: run log]
// The run log's rows: only the columns the table has (a table made by an earlier version has fewer).
const LOG_RUN_ROW = expr(`{{ ((row, have) => Object.fromEntries(Object.entries(row).filter(([k]) => have.includes(k))))({ name: $json.name ?? '', code: '', message: '', guidance: '', file: [].concat($json.files ?? []).map((f) => f?.fileName).filter((n) => n).join(', '), account: $json.account ?? '', lane: $json.lane ?? null, version: $json.version ?? null, hash: $json.hash ?? '', confirmed: Array.isArray($json.rows) ? $json.confirmed === true : null, rowCount: Array.isArray($json.rows) ? $json.rows.length : null, durationMs: $json.durationMs ?? null, llmTokens: $json.llmTokens ?? null, executionId: $execution.id }, ((c) => (c.length ? c : ['name','lane','version','hash','confirmed','rowCount','durationMs','llmTokens','code','executionId']))([].concat($('Create run log table').first().json.columns ?? []).map((c) => c?.name).filter((n) => n))) }}`);
const LOG_FAILED_ROW = expr(`{{ ((row, have) => Object.fromEntries(Object.entries(row).filter(([k]) => have.includes(k))))({ name: $json.details?.name ?? '', code: $json.details?.code || 'config_error', message: ((m) => (m.length > 1000 ? m.slice(0, 999).join('') + '…' : m.join('')))(Array.from(String($json.message ?? ''))), guidance: $json.details?.guidance ?? '', file: '', account: $json.details?.account ?? '', lane: $json.details?.lane ?? null, version: $json.details?.version ?? null, hash: $json.details?.hash ?? '', confirmed: null, rowCount: null, durationMs: $json.details?.lane ? ($json.details?.durationMs ?? null) : null, llmTokens: $json.details?.lane ? ($json.details?.llmTokens ?? null) : null, executionId: $execution.id }, ((c) => (c.length ? c : ['name','lane','version','hash','confirmed','rowCount','durationMs','llmTokens','code','executionId']))([].concat($('Create run log table').first().json.columns ?? []).map((c) => c?.name).filter((n) => n))) }}`);
const STOP_MESSAGE = expr(`{{ ((rows) => ((r) => 'The run failed: ' + (r.code || 'config_error') + ' on ' + (r.name || 'the steps') + '.' + (r.message ? ' ' + String(r.message).charAt(0).toUpperCase() + String(r.message).slice(1) + (/[.!?…]$/.test(String(r.message)) ? '' : '.') : '') + (r.guidance ? ' What to do: ' + r.guidance : '') + (r.message || r.guidance ? '' : ' Run steps in this execution has the message.'))(rows[0]) + (rows.length > 1 ? ' ' + (rows.length - 1) + ' more failed (' + rows.slice(1, 6).map((x) => x.code || 'config_error').join(', ') + (rows.length > 6 ? ', …' : '') + '): the run log has each one, with its account.' : ''))($('Log failed run').all().map((i) => i.json)) }}`);
const RUN_LOG_SCHEMA = [
  { id: 'name', displayName: 'name', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
  { id: 'code', displayName: 'code', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
  { id: 'message', displayName: 'message', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
  { id: 'guidance', displayName: 'guidance', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
  { id: 'file', displayName: 'file', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
  { id: 'account', displayName: 'account', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
  { id: 'lane', displayName: 'lane', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
  { id: 'version', displayName: 'version', required: false, defaultMatch: false, display: true, type: 'number', canBeUsedToMatch: true },
  { id: 'hash', displayName: 'hash', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
  { id: 'confirmed', displayName: 'confirmed', required: false, defaultMatch: false, display: true, type: 'boolean', canBeUsedToMatch: true },
  { id: 'rowCount', displayName: 'rowCount', required: false, defaultMatch: false, display: true, type: 'number', canBeUsedToMatch: true },
  { id: 'durationMs', displayName: 'durationMs', required: false, defaultMatch: false, display: true, type: 'number', canBeUsedToMatch: true },
  { id: 'llmTokens', displayName: 'llmTokens', required: false, defaultMatch: false, display: true, type: 'number', canBeUsedToMatch: true },
  { id: 'executionId', displayName: 'executionId', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
];

const logRun = node({ type: 'n8n-nodes-base.set', version: 3.4, config: { name: 'Log run', parameters: { mode: 'raw', jsonOutput: LOG_RUN_ROW, options: {} }, notes: 'The row Write run row writes to playwright_runs for each successful run.' } });
const writeRunRow = node({
  type: 'n8n-nodes-base.dataTable',
  version: 1.1,
  config: {
    name: 'Write run row',
    parameters: { resource: 'row', operation: 'insert', dataTableId: { __rl: true, mode: 'name', value: 'playwright_runs' }, columns: { mappingMode: 'autoMapInputData', value: null, matchingColumns: [], schema: RUN_LOG_SCHEMA }, options: {} },
  },
});
const logFailedRun = node({ type: 'n8n-nodes-base.set', version: 3.4, config: { name: 'Log failed run', parameters: { mode: 'raw', jsonOutput: LOG_FAILED_ROW, options: {} }, notes: 'The row Write failed run row writes for each failed run: the error code, the message and what to do.' } });
const writeFailedRunRow = node({
  type: 'n8n-nodes-base.dataTable',
  version: 1.1,
  config: {
    name: 'Write failed run row',
    parameters: { resource: 'row', operation: 'insert', dataTableId: { __rl: true, mode: 'name', value: 'playwright_runs' }, columns: { mappingMode: 'autoMapInputData', value: null, matchingColumns: [], schema: RUN_LOG_SCHEMA }, options: {} },
    onError: 'continueRegularOutput',
    notes: 'If the row cannot be written, the run still stops as failed.',
  },
});
const stopAndError = node({
  type: 'n8n-nodes-base.stopAndError',
  version: 1,
  config: { name: 'Stop and Error', parameters: { errorType: 'errorMessage', errorMessage: STOP_MESSAGE }, notes: 'Ends a failed run as failed, so it shows in Executions and an Error Workflow runs.' },
});
// [end shared: run log]
