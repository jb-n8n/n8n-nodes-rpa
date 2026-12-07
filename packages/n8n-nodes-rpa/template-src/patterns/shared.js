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

// [shared: approved steps]
// RPA: Approved steps, the workflow the setup command made, picked by its id. Run steps (Steps From: An Approved Bot)
// calls it itself, once per run, for the newest approved version of the bot named in Bot Name, and runs that version
// only once its approval checks out. The bot never reads playwright_steps.
const APPROVED_STEPS_WORKFLOW = { __rl: true, mode: 'list', value: '', cachedResultName: 'RPA: Approved steps' };
// [end shared: approved steps]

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
// The item the RPA Queue Trigger claimed, read with .first(): one execution holds one item, read the same way by every
// node after the trigger, however n8n pairs the items between. The trigger and every work queue node read the RPA
// Queue credential.
const ITEM_ID = expr(`{{ $('RPA Queue Trigger').first().json.id }}`);
const LOCK_TOKEN = expr(`{{ $('RPA Queue Trigger').first().json.lockToken }}`);

const rpaQueueTrigger = trigger({
  type: 'n8n-nodes-rpa.rpaQueueTrigger',
  version: 1.1,
  config: {
    name: 'RPA Queue Trigger',
    parameters: { queue: '', itemsAtOnce: 100 },
    credentials: { rpaQueueApi: newCredential('RPA Queue') },
    notes: "Claims one item of the queue per execution. The queue's limit on runs at once decides how many run at the same time: set when the queue was made, changed with control feeds set. Lower Items at Once only to keep this workflow below it. A run that finds no free machine or browser session defers its item.",
  },
});
// [end shared: queue item]

// [shared: queue outcomes]
// How often an item may be deferred for lack of capacity before RPA Queue puts it in review for a person (Send to
// Review After on Defer a minute or two): the one number to change. Each deferral waits 60 to 120 seconds, so 30 is
// more than half an hour without a free machine or browser session.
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

// A minute or two: RPA Queue takes 30 seconds to 30 days ahead of its own clock, so the least, a minute, leaves room for
// a clock that differs; up to a minute more at random, so that items deferred together do not come back together. Send
// to Review After: once the item was deferred MAX_DEFERRALS times, RPA Queue does not defer it again but puts it in
// review, reason deferred (nothing ran on its last try), where the console, List Review Items and RPA: Operations say so
// and a person runs it again; its output's status says review then.
const deferAMinuteOrTwo = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2.1,
  config: {
    name: 'Defer a minute or two',
    parameters: {
      operation: 'deferQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN,
      deferUntil: expr(`{{ $now.plus({ seconds: 60 + Math.floor(Math.random() * 61) }).toISO() }}`),
      maxDeferrals: MAX_DEFERRALS,
    },
    credentials: { rpaQueueApi: newCredential('RPA Queue') },
    notesInFlow: true,
    notes: `Gives the item back to the queue for 60 to 120 seconds, with its attempt: a run that found no free machine or browser session does not fail the item. After ${MAX_DEFERRALS} deferrals (Send to Review After), RPA Queue puts it in review instead, where a person runs it again.`,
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
  version: 2.1,
  config: {
    name: 'Complete done',
    parameters: { operation: 'completeQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN, outcome: 'done' },
    credentials: { rpaQueueApi: newCredential('RPA Queue') },
    notes: 'Records the item as done in RPA Queue.',
  },
});

// The error text of a business failure, kept with the item and handed to whoever is told.
const BUSINESS_FAILURE_TEXT = 'A business rule refused the item.';

const completeBusinessFailure = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2.1,
  config: {
    name: 'Complete business failure',
    parameters: { operation: 'completeQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN, outcome: 'business', errorText: BUSINESS_FAILURE_TEXT },
    credentials: { rpaQueueApi: newCredential('RPA Queue') },
    notes: 'Records the item as a business failure: final, never tried again.',
  },
});

// Every failure after the claim but a lack of capacity: Run steps' error output. The default of A Write May Have Gone
// Out: on, unless the item that comes in is a Run Steps error that says nothing was written. A lock_lost error never
// says so, so its item stays in review for a person.
const completeSystemFailure = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2.1,
  config: {
    name: 'Complete system failure',
    parameters: {
      operation: 'completeQueueItem', queueItemId: ITEM_ID, lockToken: LOCK_TOKEN, outcome: 'system',
      errorText: expr(`{{ $json.error ?? '' }}`),
      submitted: expr(`{{ $json.details?.nothingWritten !== true }}`),
    },
    credentials: { rpaQueueApi: newCredential('RPA Queue') },
    notesInFlow: true,
    notes: 'Nothing written: the item runs again. Any other failure goes to review (A Write May Have Gone Out is on by default). If your steps can write without Run Steps knowing it, set it to true.',
  },
});

const howItWorks = sticky(`### Every item reaches Complete
- **Run steps** keeps the item locked while it runs (**Keep Queue Item Locked**): 2 minutes at a time, renewed every 40 seconds. If the n8n worker is lost, the item goes to review within about 2 minutes. If RPA Queue no longer holds the item, the run stops with code lock_lost and the item stays with a person.
- **Complete system failure** gets every other failure after the claim. A run that says nothing was written sends the item back to run again. For every other failure **A Write May Have Gone Out** is on by default: the item then goes to review, where a person decides, instead of a second run that could write twice. If your steps can write (save, send, submit) without Run Steps knowing it, set the field to true.
- **Refused for lack of capacity?**: when no free machine or browser session took the run, nothing ran. **Defer a minute or two** gives the item back with its attempt, so a short wait for capacity never fails an item.
- After ${MAX_DEFERRALS} deferrals (**Send to Review After** on **Defer a minute or two**), RPA Queue puts the item in review instead, with the reason that it was deferred too often and nothing ran, where a person runs it again once a machine or browser session is free.
- **Complete business failure** is final: the item is never tried again.
- **The nodes after Run steps** have 2 minutes to reach Complete. A node you add between them that can take longer needs an Extend Queue Item Lock before it.
- **If this workflow fails before the item is completed** (Complete done cannot reach RPA Queue, say), the execution fails and the item goes to review when its lock runs out.`, [], { name: 'Every item reaches Complete', color: 7, width: 600, height: 600, position: [640, -640] });
// [end shared: queue outcomes]

// [shared: tell the requester]
// After Complete or Defer, whoever asked for the work is told, once RPA Queue does nothing more with the item by itself:
// every end of the item leads to Is this the end?, which reads final from RPA Queue's answer (true for done, failed and
// review). An item that goes back to the queue tells nobody yet: its last run does. Tell the requester calls the
// workflow the person picks (a chat message, a mail, a ticket): n8n does the telling, and RPA has no notifier. It comes
// off with no workflow picked, and passes the item on while off. It does not wait for that workflow, and a failure to
// start it goes on as well (On Error: Continue): the outcome was recorded before, and the execution ends as it would
// without the step. A system failure? then ends a system failure's execution as failed, reading Complete system
// failure's answer, whatever came before it.
const isThisTheEnd = node({
  type: 'n8n-nodes-base.if',
  version: 2.2,
  config: {
    name: 'Is this the end?',
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{ id: 'item-final', leftValue: expr(`{{ $json.final }}`), rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
        combinator: 'and',
      },
      options: {},
    },
    notes: 'True when RPA Queue does nothing more with the item by itself: done, failed, or in review for a person. False when it runs again.',
  },
});

// What the workflow that tells gets. The result: what the steps read, when the run gave data (done or a business
// failure). The error: the business rule's text, or the error Complete system failure recorded, which came from Run
// steps' error output through the false output of Refused for lack of capacity?.
const whatToTell = node({
  type: 'n8n-nodes-base.set',
  version: 3.4,
  config: {
    name: 'What to tell',
    // Above the line from Is this the end?'s false output to A system failure?, which runs under them.
    position: [1344, 96],
    parameters: {
      mode: 'manual',
      assignments: {
        assignments: [
          { id: 'tell-queue', name: 'queue', value: expr(`{{ $('RPA Queue Trigger').first().json.queue }}`), type: 'string' },
          { id: 'tell-id', name: 'id', value: expr(`{{ $json.id }}`), type: 'string' },
          { id: 'tell-reference', name: 'reference', value: expr(`{{ $('RPA Queue Trigger').first().json.reference }}`), type: 'string' },
          { id: 'tell-status', name: 'status', value: expr(`{{ $json.status }}`), type: 'string' },
          { id: 'tell-failure-kind', name: 'failureKind', value: expr(`{{ $json.failureKind ?? null }}`), type: 'string' },
          { id: 'tell-result', name: 'result', value: expr(`{{ $('Refused by a business rule?').isExecuted ? $('Run steps').first().json : null }}`), type: 'object' },
          {
            id: 'tell-error',
            name: 'error',
            value: expr(`{{ $('Complete business failure').isExecuted ? '${BUSINESS_FAILURE_TEXT}' : $('Complete system failure').isExecuted ? ($('Refused for lack of capacity?').first(1)?.json.error ?? null) : null }}`),
            type: 'string',
          },
          { id: 'tell-payload', name: 'payload', value: expr(`{{ $('RPA Queue Trigger').first().json.payload }}`), type: 'object' },
        ],
      },
      options: {},
    },
    notes: 'The item as Tell the requester hands it on: queue, id, reference, status, failureKind, result, error and payload.',
  },
});

const tellTheRequester = node({
  type: 'n8n-nodes-base.executeWorkflow',
  version: 1.2,
  config: {
    name: 'Tell the requester',
    position: [1568, 96],
    parameters: {
      source: 'database',
      workflowId: { __rl: true, mode: 'list', value: '' },
      mode: 'once',
      options: { waitForSubWorkflow: false },
    },
    disabled: true,
    onError: 'continueRegularOutput',
    notes: 'Off until the person picks the workflow that tells whoever asked (a chat message, a mail, a ticket). It does not wait for it, and a failure there leaves the outcome as recorded.',
  },
});

const aSystemFailure = node({
  type: 'n8n-nodes-base.if',
  version: 2.2,
  config: {
    name: 'A system failure?',
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{ id: 'system-failure', leftValue: expr(`{{ $('Complete system failure').isExecuted }}`), rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
        combinator: 'and',
      },
      options: {},
    },
    notes: 'True when the item ended in Complete system failure: its execution then ends as failed.',
  },
});

const stopFailedItem = node({
  type: 'n8n-nodes-base.stopAndError',
  version: 1,
  config: {
    name: 'Stop and Error',
    parameters: {
      errorType: 'errorMessage',
      errorMessage: expr(`{{ 'Queue item ' + $('Complete system failure').first().json.id + ' failed. RPA Queue recorded a system failure and set it to ' + $('Complete system failure').first().json.status + ' (new: it runs again; review: a person decides; failed: no attempts left). Its error is on the item in RPA Queue.' }}`),
    },
    notes: 'Ends a failed item\'s execution as failed, so it shows in Executions and an Error Workflow runs.',
  },
});

const howTelling = sticky(`### Tell whoever asked
- **Is this the end?** is true once RPA Queue does nothing more with the item by itself: done, failed, or in review for a person. An item that goes back to the queue tells nobody yet: its last run does.
- **What to tell** gathers the item's queue, id, reference, status, failureKind, result (what the steps read), error and payload.
- **Tell the requester** (the person): pick the workflow that tells whoever asked, such as a chat message, a mail or a ticket, then turn the node on. Until then it is off and passes the item on. It does not wait for that workflow, and when that workflow fails, the item's outcome stands: it was recorded before.
- **A system failure?** then ends the execution as failed after a system failure, so it shows in Executions and an Error Workflow runs.
- When an administrator decides an item in review, or cancels one that waits, no workflow runs for it, so nobody is told from here. Get Queue Item shows how it ended.`, [], { name: 'Tell whoever asked', color: 5, width: 600, height: 420, position: [1280, -460] });
// [end shared: tell the requester]
