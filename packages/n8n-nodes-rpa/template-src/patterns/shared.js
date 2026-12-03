// The blocks every workflow pattern shares, each written once. A pattern (template-src/patterns/<name>/workflow.js) is
// Workflow SDK code the n8n MCP runs as one file, with nothing to import, so each pattern holds a copy of the blocks it
// uses, from its `// [shared: <block>]` line to its `// [end shared: <block>]` line. scripts/build-patterns.mjs
// (`pnpm --filter n8n-nodes-rpa templates`) writes them there from this file, then builds each pattern's JSON:
// edit a block here, never in a pattern. test/patterns-shared.test.ts fails when a pattern's copy differs.
//
// ${LOG_RUN_ROW}, ${LOG_FAILED_ROW} and ${STOP_MESSAGE} stand for the run log's expressions of
// nodes/Playwright/import/workflow.ts, without the = that expr() adds: the workflow the import form hands over writes
// the same run log, and the patterns take the expressions from there.

// [shared: triggers]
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
// [end shared: triggers]

// [shared: run log table]
// The run log's table, made when missing, before anything writes it (as the RPA workflows do). The bot never reads or
// writes playwright_steps: RPA: Approved steps returns its approved version.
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
// [end shared: run log table]

// [shared: active steps]
// The inputs of RPA: Approved steps (the workflow the setup command made, picked by its id): the bot's name and want.
const APPROVED_STEPS_INPUTS = [
  { id: 'name', displayName: 'name', required: false, defaultMatch: false, display: true, canBeUsedToMatch: true, type: 'string', removed: false },
  { id: 'want', displayName: 'want', required: false, defaultMatch: false, display: true, canBeUsedToMatch: true, type: 'string', removed: false },
];
// The newest approved version of the bot, from RPA: Approved steps: one row with its signed steps, or one empty item
// until a version is approved.
const getActiveSteps = node({
  type: 'n8n-nodes-base.executeWorkflow',
  version: 1.2,
  config: {
    name: 'Get active steps',
    parameters: {
      source: 'database',
      workflowId: { __rl: true, mode: 'list', value: '', cachedResultName: 'RPA: Approved steps' },
      workflowInputs: {
        mappingMode: 'defineBelow', value: { name: BOT, want: 'active' }, matchingColumns: [], schema: APPROVED_STEPS_INPUTS,
        attemptToConvertTypes: false, convertFieldsToString: true,
      },
      mode: 'once',
      options: { waitForSubWorkflow: true },
    },
    executeOnce: true,
    notes: 'The newest approved version of the bot from RPA: Approved steps, or one empty item until a person approves one.',
  },
});
// [end shared: active steps]

// [shared: run log]
// The run log's rows: only the columns the table has (a table made by an earlier version has fewer).
const LOG_RUN_ROW = expr(`${LOG_RUN_ROW}`);
const LOG_FAILED_ROW = expr(`${LOG_FAILED_ROW}`);
const STOP_MESSAGE = expr(`${STOP_MESSAGE}`);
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
