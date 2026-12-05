// Pattern queue-add-items: reads the work of one bot from a table on a schedule and adds one item per row to an RPA
// Queue work queue, each with its reference. The queue-work-items pattern works the queue. Workflow SDK code for the
// n8n MCP's create_workflow_from_code (npx n8n-nodes-rpa workflow new --pattern queue-add-items --bot <name> writes it
// with the bot's name in BOT). The SDK's functions are globals there.
//
// Never twice for the same reference: RPA Queue skips a row whose reference the queue holds already, and Add queue
// items gives it out with added false and the id of the item that holds it, not as an error. So running this workflow
// again, by hand or after a failure, adds only what is not there yet. A row without a reference is added every time.
// It runs no steps, so it signs nothing and reads no approved steps.
//
// Fill in (workflow new lists these as data.fill): the time on On a schedule; Get work (the person); the queue, the
// reference, the payload and the RPA Queue credential on Add queue items, bound by its id. Add queue items is node
// version 2.1, which reads RPA Queue.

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

// The rows of work: the person's table, or their own node in its place (a sheet, a database, a mailbox).
const getWork = node({
  type: 'n8n-nodes-base.dataTable',
  version: 1.1,
  config: {
    name: 'Get work',
    parameters: { resource: 'row', operation: 'get', dataTableId: { __rl: true, mode: 'list', value: '' }, returnAll: true },
    disabled: true,
    notes: 'One item per unit of work, each with its own reference column. Off until the person picks the table and turns it on.',
  },
});

const addQueueItems = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2.1,
  config: {
    name: 'Add queue items',
    parameters: {
      operation: 'addQueueItems',
      queue: '',
      reference: expr(`{{ $json.reference }}`),
      payload: expr(`{{ $json }}`),
    },
    credentials: { rpaQueueApi: newCredential('RPA Queue') },
    onError: 'continueErrorOutput',
    notes: `One queue item per row for ${BOT}. A row whose reference the queue holds already comes out with added false and the id of that item: skipped, never added twice.`,
  },
});

const stopAndError = node({
  type: 'n8n-nodes-base.stopAndError',
  version: 1,
  config: {
    name: 'Stop and Error',
    parameters: {
      errorType: 'errorMessage',
      errorMessage: expr(`{{ 'Add queue items did not add ' + $input.all().length + ' of the rows. The first: ' + $json.error + ' Running the workflow again is safe: a row whose reference the queue holds already is skipped, not added twice.' }}`),
    },
    notes: 'Ends a run with rows not added as failed, so it shows in Executions and an Error Workflow runs.',
  },
});

const fillIn = sticky(`### Fill in
- **On a schedule**: when the work is read.
- **Get work** (the person): the table with one row per unit of work, then turn it on. Or put their own node in its place.
- **Add queue items**: the queue, the same as on the bot's queue-work-items workflow; the RPA Queue credential; the reference, each row's own key (an invoice number, a case id); the payload, what the bot needs from the row.
Never a secret in a payload: RPA Queue stores it and shows it to its admins.
Running it twice adds nothing twice: a row whose reference the queue holds already is skipped. A row without a reference is added every time.`, [], { name: 'Fill in', color: 4, width: 520, height: 380, position: [0, -500] });

export default workflow('rpa-pattern-queue-add-items', `RPA bot: ${BOT}, add to queue`, { executionOrder: 'v1' })
  .add(fillIn)
  .add(runNow)
  .to(getWork)
  .to(addQueueItems)
  .add(onASchedule)
  .to(getWork)
  .add(addQueueItems.output(1).to(stopAndError));
