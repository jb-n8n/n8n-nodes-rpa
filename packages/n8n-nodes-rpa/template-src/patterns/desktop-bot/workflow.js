// Pattern desktop-bot: one Windows desktop bot on a schedule, with a run log.
// Workflow SDK code for the n8n MCP's create_workflow_from_code (npx n8n-nodes-rpa workflow new --pattern desktop-bot
// --bot <name> writes it with the bot's name in BOT). The SDK's functions are globals there.
//
// Run steps runs the approved version of the desktop steps on the Windows machine of the RPA Desktop Runner: its steps,
// Signature, Approved By and Expected Version come from the active row of playwright_steps, which only a person's
// approval writes, as RPA: Approved steps returns it. Require Signed Steps stays on. AI Repair is off: for a desktop bot
// that repairs itself with AI, use the desktop-bot-with-repair pattern instead.
//
// Fill in (workflow new lists these as data.fill): the time on On a schedule; the RPA Desktop Runner and RPA Step
// Verification on Run steps, each bound by its id; RPA: Approved steps on Get active steps; one variable per {{var.name}} the steps use, in Options → Variables
// (never a secret there: a secret goes in an RPA Secret Variables credential, which the person makes).

const BOT = '__BOT_NAME__';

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

const runSteps = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2,
  config: {
    name: 'Run steps',
    parameters: {
      operation: 'runSteps',
      runsOn: 'desktop',
      steps: expr(`{{ $('Get active steps').first().json.steps ?? '' }}`),
      requireSignedSteps: true,
      signature: expr(`{{ $('Get active steps').first().json.signature }}`),
      approvedBy: expr(`{{ $('Get active steps').first().json.approvedBy }}`),
      aiRepair: false,
      options: { name: BOT, expectedVersion: expr(`{{ $('Get active steps').first().json.version }}`) },
    },
    // Bind each by its id (list_credentials), never by type alone.
    credentials: {
      rpaDesktopRunnerApi: newCredential('RPA Desktop Runner'),
      rpaStepVerifyApi: newCredential('RPA Step Verification'),
    },
    onError: 'continueErrorOutput',
    notes: 'Runs the approved desktop steps of the bot on the Windows machine. Data: what the steps read. error: a failed run, with details.code and details.guidance.',
  },
});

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

const fillIn = sticky(`### Fill in
- **On a schedule**: the time the bot runs.
- **Run steps**: the RPA Desktop Runner of the Windows machine, and RPA Step Verification.
- **Run steps → Options → Variables**: one per {{var.name}} the steps use. A secret goes in an RPA Secret Variables credential instead.
- **Get active steps**: RPA: Approved steps, picked from the list.
- Connect what uses the values the steps read to the Data output of **Run steps**.
Never turn off Require Signed Steps: the bot runs only what a person approved.
For a bot that repairs itself with AI, use the desktop-bot-with-repair pattern instead.`, [], { name: 'Fill in', color: 4, width: 460, height: 320, position: [0, -400] });

export default workflow('rpa-pattern-desktop-bot', `RPA bot: ${BOT}`, { executionOrder: 'v1' })
  .add(fillIn)
  .add(runNow)
  .to(createRunLogTable)
  .to(getActiveSteps)
  .to(runSteps)
  .add(onASchedule)
  .to(createRunLogTable)
  .add(runSteps.output(0).to(logRun.to(writeRunRow)))
  .add(runSteps.output(1).to(logFailedRun.to(writeFailedRunRow).to(stopAndError)));
