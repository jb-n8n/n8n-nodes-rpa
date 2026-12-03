// Pattern many-logins-code-export: one browser bot that signs in with many logins in turn, takes the one-time code from
// the One-Time Code Workflow, runs optional exports per login and writes each file to n8n's file folder, with a run log.
// Workflow SDK code for the n8n MCP's create_workflow_from_code (npx n8n-nodes-rpa workflow new --pattern
// many-logins-code-export --bot <name> writes it with the bot's name in BOT). The SDK's functions are globals there.
//
// The loop over the logins: Get accounts gives one item per login, and Run steps runs the items one after the other,
// each signed in as its own account (the RPA Site Login's Username, Password and TOTP Secret are expressions that read
// the item: docs/guides/many-accounts.md). Every login runs the same approved steps: Steps, Signature, Approved By and
// Expected Version come from the active row of playwright_steps, as RPA: Approved steps returns it. Require Signed
// Steps stays on.
//
// The passwords travel in the items, so this workflow saves no execution data, and Get accounts is the person's to fill:
// never read the table it reads, and never fetch a whole execution of this workflow. Read failures from the run log.
//
// Fill in (workflow new lists these as data.fill): the time on On a schedule; Get accounts (the person); the RPA
// credentials on Run steps, each bound by its id; Options → One-Time Code Workflow on Run steps (a literal, never an
// expression); one variable per optional export in Options → Variables; where Write the export puts the files; and RPA:
// Approved steps on Get active steps.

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

// One item per login. The person picks the Data Table that holds the logins (or puts their own database node here) and
// turns this node on: it holds passwords. Until then the bot runs once, with the Site Login's fallback account.
const getAccounts = node({
  type: 'n8n-nodes-base.dataTable',
  version: 1.1,
  config: {
    name: 'Get accounts',
    parameters: { resource: 'row', operation: 'get', dataTableId: { __rl: true, mode: 'list', value: '' }, returnAll: true },
    disabled: true,
    notes: 'One item per login: username, password, totpSecret and one true/false column per optional export. Off until the person picks the table and turns it on.',
  },
});

const runSteps = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2,
  config: {
    name: 'Run steps',
    parameters: {
      operation: 'runSteps',
      runsOn: 'browser',
      steps: expr(`{{ $('Get active steps').first().json.steps ?? '' }}`),
      requireSignedSteps: true,
      signature: expr(`{{ $('Get active steps').first().json.signature }}`),
      approvedBy: expr(`{{ $('Get active steps').first().json.approvedBy }}`),
      aiRepair: false,
      options: {
        name: BOT,
        expectedVersion: expr(`{{ $('Get active steps').first().json.version }}`),
        // The workflow that returns each login's one-time code (RPA: One-time sign-in code), picked by its id: never an
        // expression.
        codeWorkflowId: { __rl: true, mode: 'list', value: '', cachedResultName: 'RPA: One-time sign-in code' },
        // An optional export runs only for a login whose item says true: the group's variable, named on the review page.
        variables: { values: [{ name: 'exportSales', value: expr('{{ $json.exportSales }}') }] },
      },
    },
    // Bind each by its id (list_credentials), never by type alone: the signature binds the Site Login's id.
    credentials: {
      playwrightBrowserApi: newCredential('RPA Browser'),
      playwrightSiteLoginApi: newCredential('RPA Site Login'),
      rpaStepVerifyApi: newCredential('RPA Step Verification'),
    },
    onError: 'continueErrorOutput',
    notes: 'Runs the approved steps once per login, one after the other. Data: each login\'s files. error: a failed login, with details.code, details.account and details.guidance.',
  },
});

// Each file a login downloaded, as its own item, then written to n8n's file folder as <login>_<file name>.
const oneItemPerFile = node({
  type: 'n8n-nodes-base.splitOut',
  version: 1.1,
  config: {
    name: 'One item per file',
    parameters: { fieldToSplitOut: 'files', include: 'selectedOtherFields', fieldsToInclude: 'account', options: { includeBinary: true } },
  },
});
const writeTheExport = node({
  type: 'n8n-nodes-base.readWriteFile',
  version: 1.1,
  config: {
    name: 'Write the export',
    parameters: {
      operation: 'write',
      fileName: expr(`/home/node/.n8n-files/{{ String($json.account ?? 'login').replace(/[^A-Za-z0-9@._-]/g, '_') }}_{{ String($json.files.fileName ?? 'export').replace(/[^A-Za-z0-9._ -]/g, '_') }}`),
      dataPropertyName: expr('{{ $json.files.binaryProperty }}'),
      options: {},
    },
    // A file it cannot write (a folder that is not there: it makes none) goes to its error output, and the other files
    // and the failed logins' branch still run.
    onError: 'continueErrorOutput',
    notes: "Writes each file to n8n's file folder (/home/node/.n8n-files in n8n's Docker image), or a folder in it that is there: it makes none. error: a file it could not write, logged to the run log.",
  },
});

// A file Write the export could not write, as a run log row (code config_error, as `explain` reads it): n8n gives the
// input item (the login and its file) with the error. The run goes on: the failed logins' branch comes after and ends it.
const logFailedExport = node({
  type: 'n8n-nodes-base.set',
  version: 3.4,
  config: {
    name: 'Log failed export',
    parameters: {
      mode: 'raw',
      jsonOutput: expr(`{{ ((row, have) => Object.fromEntries(Object.entries(row).filter(([k]) => have.includes(k))))({ name: $('Get active steps').first().json.name ?? '', code: 'config_error', message: ('Write the export did not write ' + ($json.files?.fileName || 'the file') + ' of ' + ($json.account || 'the login') + ': ' + (typeof $json.error === 'string' ? $json.error : String($json.error?.message ?? $json.message ?? 'n8n gave no reason'))).slice(0, 1000), guidance: "Check Write the export's File Path and Name: n8n's file folder (/home/node/.n8n-files in n8n's Docker image), or a folder that is there in it, where n8n may write. It makes no folder.", file: $json.files?.fileName ?? '', account: $json.account ?? '', lane: null, version: $('Get active steps').first().json.version ?? null, hash: $('Get active steps').first().json.hash ?? '', confirmed: null, rowCount: null, durationMs: null, llmTokens: null, executionId: $execution.id }, ((c) => (c.length ? c : ['name','lane','version','hash','confirmed','rowCount','durationMs','llmTokens','code','executionId']))([].concat($('Create run log table').first().json.columns ?? []).map((c) => c?.name).filter((n) => n))) }}`),
      options: {},
    },
    notes: 'The row Write failed export row writes to playwright_runs for each file Write the export could not write.',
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

const writeFailedExportRow = node({
  type: 'n8n-nodes-base.dataTable',
  version: 1.1,
  config: {
    name: 'Write failed export row',
    parameters: { resource: 'row', operation: 'insert', dataTableId: { __rl: true, mode: 'name', value: 'playwright_runs' }, columns: { mappingMode: 'autoMapInputData', value: null, matchingColumns: [], schema: RUN_LOG_SCHEMA }, options: {} },
    onError: 'continueRegularOutput',
    notes: 'The run goes on, to the logins that failed: their branch logs them and ends the run as failed.',
  },
});

const fillIn = sticky(`### Fill in
- **On a schedule**: the time the bot runs.
- **Get accounts** (the person): the table with one row per login, then turn it on. It holds passwords.
- **Run steps**: the RPA Browser, the RPA Site Login the bot was approved with (its Username, Password and TOTP Secret read the item), and RPA Step Verification.
- **Run steps → Options → One-Time Code Workflow**: RPA: One-time sign-in code, picked from the list.
- **Run steps → Options → Variables**: one per optional export, true or false from the login's row.
- **Write the export**: where the files go: n8n's file folder, or a folder in it that is there.
- **Get active steps**: RPA: Approved steps, picked from the list.
Executions are not saved: the passwords are in their items. Read failures from playwright_runs.`, [], { name: 'Fill in', color: 4, width: 520, height: 360, position: [0, -440] });

// No execution data is kept: the passwords are in the items (docs/guides/many-accounts.md, What it means for secrets).
export default workflow('rpa-pattern-many-logins-code-export', `RPA bot: ${BOT}`, {
  executionOrder: 'v1',
  saveDataErrorExecution: 'none',
  saveDataSuccessExecution: 'none',
  saveManualExecutions: false,
})
  .add(fillIn)
  .add(runNow)
  .to(createRunLogTable)
  .to(getActiveSteps)
  .to(getAccounts)
  .to(runSteps)
  .add(onASchedule)
  .to(createRunLogTable)
  .add(runSteps.output(0).to([logRun.to(writeRunRow), oneItemPerFile.to(writeTheExport)]))
  .add(writeTheExport.output(1).to(logFailedExport.to(writeFailedExportRow)))
  .add(runSteps.output(1).to(logFailedRun.to(writeFailedRunRow).to(stopAndError)));
