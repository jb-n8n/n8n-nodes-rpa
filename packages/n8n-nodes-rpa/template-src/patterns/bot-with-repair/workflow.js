// Pattern bot-with-repair: one browser bot on a schedule that repairs itself with AI when the site changes, with a run
// log. Workflow SDK code for the n8n MCP's create_workflow_from_code (npx n8n-nodes-rpa workflow new --pattern
// bot-with-repair --bot <name> writes it with the bot's name in BOT). The SDK's functions are globals there.
//
// Run steps runs the approved version of the bot (the active row of playwright_steps, as RPA: Approved steps returns it;
// Require Signed Steps stays on). When the page no longer matches, the chat model repairs the run and a fresh browser proves the repaired steps.
// They come out on Repaired Steps and never run until a person approves them: Approve steps hands them to RPA:
// Approve by email, which the person set up, and does not wait. This workflow signs nothing. While a repaired version
// waits for a decision (Get pending), AI Repair stays off, so each run does not repair again; a run that fails meanwhile
// says first, in its message and its run log row, which version waits (Waiting version first).
//
// AI repair repairs a download only in steps with exactly one download step, outside paginate, and no extract step
// (steps check warns otherwise). Steps with several downloads still run here, but without repair: each result says why
// in repairOff. Make one bot per file for a bot that repairs itself.
//
// Fill in (workflow new lists these as data.fill): the time on On a schedule; the RPA credentials on Run steps, each
// bound by its id; the Goal on Run steps; the chat model's credential; RPA: Approve by email on Approve steps; RPA:
// Approved steps on Get pending and Get active steps.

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

// Repaired versions waiting for a person's decision: while one has not expired, AI Repair is off on Run steps.
const getPending = node({
  type: 'n8n-nodes-base.executeWorkflow',
  version: 1.2,
  config: {
    name: 'Get pending',
    parameters: {
      source: 'database',
      workflowId: { __rl: true, mode: 'list', value: '', cachedResultName: 'RPA: Approved steps' },
      workflowInputs: {
        mappingMode: 'defineBelow', value: { name: BOT, want: 'pending' }, matchingColumns: [], schema: APPROVED_STEPS_INPUTS,
        attemptToConvertTypes: false, convertFieldsToString: true,
      },
      mode: 'once',
      options: { waitForSubWorkflow: true },
    },
    executeOnce: true,
    notes: 'Repaired steps waiting for a decision, from RPA: Approved steps. An unexpired one turns AI Repair off on Run steps.',
  },
});

const chatModel = languageModel({
  type: '@n8n/n8n-nodes-langchain.lmChatAnthropic',
  version: 1.5,
  config: {
    name: 'Chat model',
    parameters: { model: { __rl: true, mode: 'id', value: 'claude-sonnet-5-5' }, options: {} },
    credentials: { anthropicApi: newCredential('Anthropic') },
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
      aiRepair: expr(`{{ $('Get pending').all().filter(i => i.json.hash && DateTime.fromISO(i.json.expiresAt) > $now).length === 0 }}`),
      // What the bot is for, in plain words: the chat model reads it when it repairs the steps.
      goal: '',
      options: { name: BOT, expectedVersion: expr(`{{ $('Get active steps').first().json.version }}`) },
    },
    subnodes: { model: chatModel },
    // Bind each by its id (list_credentials), never by type alone: the signature binds the Site Login's id.
    credentials: {
      playwrightBrowserApi: newCredential('RPA Browser'),
      playwrightSiteLoginApi: newCredential('RPA Site Login'),
      rpaStepVerifyApi: newCredential('RPA Step Verification'),
    },
    onError: 'continueErrorOutput',
    notes: 'Runs the approved steps of the bot, and repairs them when the site changes. Data: the rows or files. Repaired Steps: a repaired version for approval. error: a failed run.',
  },
});

// Hands repaired steps to the approval workflow the person set up, without waiting: a person decides there.
const approveSteps = node({
  type: 'n8n-nodes-base.executeWorkflow',
  version: 1.2,
  config: {
    name: 'Approve steps',
    parameters: {
      source: 'database',
      workflowId: { __rl: true, mode: 'list', value: '', cachedResultName: 'RPA: Approve by email' },
      mode: 'once',
      options: { waitForSubWorkflow: false },
    },
    notes: 'Fire and forget: the approval waits for a person; this run finishes now.',
  },
});

// While a repaired version waits for approval (an unexpired row of Get pending, as Run steps' AI Repair reads it), a
// failure says so first, in its message: which version waits and, for drift_detected, that this run met the same change
// and nothing is tried again until that version is approved. Log failed run writes the message to the run log, and Stop
// and Error ends the run with it. Without one, the item goes on as it is.
const waitingFirst = node({
  type: 'n8n-nodes-base.set',
  version: 3.4,
  config: {
    name: 'Waiting version first',
    parameters: {
      mode: 'raw',
      jsonOutput: expr(`{{ ((w) => Object.assign({}, $json, { message: (w.length ? 'Version ' + Math.max(...w) + ' of the steps waits for approval by email' + ($json.details?.code === 'drift_detected' ? ': this run met the same change and failed, and nothing is tried again until version ' + Math.max(...w) + ' is approved. ' : ', so AI repair was off in this run. ') : '') + String($json.message ?? '') }))($('Get pending').all().filter((i) => i.json.hash && DateTime.fromISO(i.json.expiresAt) > $now).map((i) => Number(i.json.version)).filter((v) => Number.isInteger(v))) }}`),
      options: {},
    },
    notes: 'While a repaired version waits for approval, the failure\'s message says so first: the run log row and Stop and Error say it. Otherwise the item goes on as it is.',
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
- **Run steps**: the RPA Browser, the RPA Site Login the bot was approved with, and RPA Step Verification; and the Goal, in plain words.
- **Chat model**: the model provider's credential.
- **Approve steps**: RPA: Approve by email, picked from the list.
- **Get pending** and **Get active steps**: RPA: Approved steps, picked from the list.
Repaired steps never run until a person approves them there. Never turn off Require Signed Steps.
AI repair repairs a download only in steps with one download step: steps with several run without it.`, [], { name: 'Fill in', color: 4, width: 480, height: 320, position: [0, -400] });

export default workflow('rpa-pattern-bot-with-repair', `RPA bot: ${BOT}`, { executionOrder: 'v1' })
  .add(fillIn)
  .add(runNow)
  .to(createRunLogTable)
  .to(getPending)
  .to(getActiveSteps)
  .to(runSteps)
  .add(onASchedule)
  .to(createRunLogTable)
  .add(runSteps.output(0).to(logRun.to(writeRunRow)))
  .add(runSteps.output(1).to(approveSteps))
  .add(runSteps.output(2).to(waitingFirst.to(logFailedRun.to(writeFailedRunRow).to(stopAndError))));
