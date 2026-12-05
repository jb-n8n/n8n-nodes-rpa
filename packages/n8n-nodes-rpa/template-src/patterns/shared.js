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

// [shared: queue item]
// The item the RPA Queue Trigger claimed, read with .first(): one execution holds one item, and Get active steps in
// between is a call of another workflow, after which n8n's item pairing does not reach the trigger.
const ITEM_ID = expr(`{{ $('RPA Queue Trigger').first().json.id }}`);
const LOCK_TOKEN = expr(`{{ $('RPA Queue Trigger').first().json.lockToken }}`);

const rpaQueueTrigger = trigger({
  type: 'n8n-nodes-rpa.rpaQueueTrigger',
  version: 1,
  config: {
    name: 'RPA Queue Trigger',
    parameters: { queue: '', itemsAtOnce: 1 },
    credentials: { rpaControlApi: newCredential('RPA Control') },
    notes: 'Claims one item of the queue per execution. Items at Once: how many run at the same time. A run that finds no free machine or browser session defers its item.',
  },
});

// The lock runs from the claim; an execution can wait for a worker before it starts. This gives the item its whole
// time again, from now, before the run.
const extendLock = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2,
  config: {
    name: 'Extend lock',
    parameters: { operation: 'extendQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN, lockSeconds: 3600 },
    credentials: { rpaControlApi: newCredential('RPA Control') },
    onError: 'continueErrorOutput',
    notesInFlow: true,
    notes: 'One item is one transaction of under an hour; an item whose work outlasts its lock goes to review.',
  },
});
// [end shared: queue item]

// [shared: queue outcomes]
// How often an item may be deferred for lack of capacity before it goes to a person: the one number to change. Each
// deferral waits 60 to 120 seconds, so 30 is more than half an hour without a free machine or browser session.
const MAX_DEFERRALS = 30;

// The codes of a Run Steps error that refused the run for lack of capacity, written once, in the condition below: busy,
// when no machine of the pool, no browser session, the desktop runner or the Site Login account was free within the
// run's wait (details.cause no_free_machine or no_free_session; RPA Control's runner_busy comes out as busy too, and so
// does a browser service that is shutting down when the wait ends). Such an item is deferred, its attempt given back,
// and only when the error says nothing was written. browser_unavailable is not one: it says a wrong credential or a
// browser service that cannot be reached, which waiting does not fix, so it is a system failure that counts an attempt
// and an outage shows.
const refusedForCapacity = node({
  type: 'n8n-nodes-base.if',
  version: 2.2,
  config: {
    name: 'Refused for lack of capacity?',
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{
          id: 'capacity-refusal',
          leftValue: expr(`{{ ['busy'].includes($json.details?.code) && $json.details?.nothingWritten === true }}`),
          rightValue: '',
          operator: { type: 'boolean', operation: 'true', singleValue: true },
        }],
        combinator: 'and',
      },
      options: {},
    },
    notes: 'True when Run steps was refused before it ran because no free machine or browser session took it (code busy) and nothing was written.',
  },
});

// The item's deferrals, as RPA Control counts them and the claim handed them out (none from an RPA Control older than
// the count: 0, so it is deferred as before). At MAX_DEFERRALS, the next refusal sends it to a person instead.
const deferredTooOften = node({
  type: 'n8n-nodes-base.if',
  version: 2.2,
  config: {
    name: 'Deferred too often?',
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{
          id: 'deferral-limit',
          leftValue: expr(`{{ ($('RPA Queue Trigger').first().json.deferrals ?? 0) >= ${MAX_DEFERRALS} }}`),
          rightValue: '',
          operator: { type: 'boolean', operation: 'true', singleValue: true },
        }],
        combinator: 'and',
      },
      options: {},
    },
    notes: 'True when the item was deferred as often as the number in this condition allows: it goes to review with why, instead of another deferral.',
  },
});

// A minute or two: RPA Control takes 30 seconds to 30 days ahead of its own clock, so the least, a minute, leaves room for
// a clock that differs; up to a minute more at random, so that items deferred together do not come back together.
const deferAMinuteOrTwo = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2,
  config: {
    name: 'Defer a minute or two',
    parameters: {
      operation: 'deferQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN,
      deferUntil: expr(`{{ $now.plus({ seconds: 60 + Math.floor(Math.random() * 61) }).toISO() }}`),
    },
    credentials: { rpaControlApi: newCredential('RPA Control') },
    notes: 'Gives the item back to the queue for 60 to 120 seconds, with its attempt: a run that found no free machine or browser session does not fail the item.',
  },
});

// Past the deferrals allowed: a system failure with A Write May Have Gone Out on, the one way a workflow puts an item in
// review, where a person decides. Nothing ran: its error text says so, and why.
const DEFERRALS = `($('RPA Queue Trigger').first().json.deferrals ?? 0)`;
const NO_CAPACITY = `'No free machine or browser session after ' + (${DEFERRALS} + 1) + ' tries over more than ' + ${DEFERRALS} + ' minutes, so nothing ran.'`;
const completeToReview = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2,
  config: {
    name: 'Complete to review',
    parameters: {
      operation: 'completeQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN, outcome: 'system',
      errorText: expr(`{{ ${NO_CAPACITY} + ' Run it again once one is free.' }}`),
      submitted: true,
    },
    credentials: { rpaControlApi: newCredential('RPA Control') },
    notesInFlow: true,
    notes: 'Sends the item to review with why, where a person runs it again once a machine or browser session is free. A Write May Have Gone Out is on because that is how a workflow sends an item to review: nothing ran.',
  },
});

const stopInReview = node({
  type: 'n8n-nodes-base.stopAndError',
  version: 1,
  config: {
    name: 'Stop: in review',
    parameters: {
      errorType: 'errorMessage',
      errorMessage: expr(`{{ 'Queue item ' + $json.id + ' is in ' + $json.status + ': ' + ${NO_CAPACITY} + ' A person runs it again once one is free (Run it again on the Queues page of RPA Control\\'s console).' }}`),
    },
    notes: 'Ends the execution as failed, so the item that waited too long shows in Executions and an Error Workflow runs.',
  },
});

// False until a person writes the rule: every run that worked is Done until then.
const refusedByARule = node({
  type: 'n8n-nodes-base.if',
  version: 2.2,
  config: {
    name: 'Refused by a business rule?',
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{ id: 'business-rule', leftValue: expr(`{{ false }}`), rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
        combinator: 'and',
      },
      options: {},
    },
    notes: 'True when what the steps read says the item breaks a business rule (an amount over a limit, a closed account): a business failure, never tried again. False until a person writes the rule.',
  },
});

const completeDone = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2,
  config: {
    name: 'Complete done',
    parameters: { operation: 'completeQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN, outcome: 'done' },
    credentials: { rpaControlApi: newCredential('RPA Control') },
    notes: 'Records the item as done in RPA Control.',
  },
});

const completeBusinessFailure = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2,
  config: {
    name: 'Complete business failure',
    parameters: { operation: 'completeQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN, outcome: 'business', errorText: 'A business rule refused the item.' },
    credentials: { rpaControlApi: newCredential('RPA Control') },
    notes: 'Records the item as a business failure: final, never tried again.',
  },
});

// Every failure after the claim but a lack of capacity: Extend lock's and Run steps' error outputs. The default of A Write May Have Gone Out:
// on, unless the item that comes in is a Run Steps error that says nothing was written.
const completeSystemFailure = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2,
  config: {
    name: 'Complete system failure',
    parameters: {
      operation: 'completeQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN, outcome: 'system',
      errorText: expr(`{{ $json.error ?? '' }}`),
      submitted: expr(`{{ $json.details?.nothingWritten !== true }}`),
    },
    credentials: { rpaControlApi: newCredential('RPA Control') },
    notesInFlow: true,
    notes: 'Nothing written: the item runs again. Any other failure goes to review (A Write May Have Gone Out is on by default). If your steps can write without Run Steps knowing it, set it to true.',
  },
});

const stopFailedItem = node({
  type: 'n8n-nodes-base.stopAndError',
  version: 1,
  config: {
    name: 'Stop and Error',
    parameters: {
      errorType: 'errorMessage',
      errorMessage: expr(`{{ 'Queue item ' + $json.id + ' failed. RPA Control recorded a system failure and set it to ' + $json.status + ' (new: it runs again; review: a person decides; failed: no attempts left). Its error is on the item in RPA Control.' }}`),
    },
    notes: 'Ends a failed item\'s execution as failed, so it shows in Executions and an Error Workflow runs.',
  },
});

const howItWorks = sticky(`### Every item reaches Complete
- **Extend lock**: one item is one transaction of under an hour; an item whose work outlasts its lock goes to review.
- **Complete system failure** gets every other failure after the claim. A run that says nothing was written sends the item back to run again. For every other failure **A Write May Have Gone Out** is on by default: the item then goes to review, where a person decides, instead of a second run that could write twice. If your steps can write (save, send, submit) without Run Steps knowing it, set the field to true.
- **Refused for lack of capacity?**: when no free machine or browser session took the run, nothing ran. **Defer a minute or two** gives the item back with its attempt, so a short wait for capacity never fails an item.
- **Deferred too often?**: after ${MAX_DEFERRALS} deferrals (the number in its condition), **Complete to review** sends the item to review with why, where a person runs it again once a machine or browser session is free.
- **Complete business failure** is final: the item is never tried again.
- **If Extend lock fails**, the item goes to review although nothing ran: rare, and the safe side.
- **If this workflow fails before the item is completed** (Get active steps, say), the execution fails and the item goes to review when its lock runs out.`, [], { name: 'Every item reaches Complete', color: 7, width: 600, height: 600, position: [640, -640] });
// [end shared: queue outcomes]
