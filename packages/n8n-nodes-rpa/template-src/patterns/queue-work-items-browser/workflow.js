// Pattern queue-work-items-browser: one browser bot that works the items of an RPA Control work queue, one execution per
// item, and completes each one: done, a business failure or a system failure. The queue-add-items pattern fills the
// queue; queue-work-items is the same workflow for desktop steps, and the two share their blocks
// (template-src/patterns/shared.js). Workflow SDK code for the n8n MCP's create_workflow_from_code (npx n8n-nodes-rpa
// workflow new --pattern queue-work-items-browser --bot <name> writes it with the bot's name in BOT). The SDK's
// functions are globals there.
//
// The RPA Queue Trigger claims an item and starts one execution with it (its id, lockToken, reference, attempt,
// deferrals and payload). Every item a workflow claims must reach Complete Queue Item, so every node after the claim
// that can fail sends its error output to Complete system failure: an item that is never completed goes to review when
// its lock runs out. The one exception: a run refused because no free machine or browser session took it (a browser
// session, or the Site Login account in another run), with nothing written, goes to Defer a minute or two, which gives
// the item back with its attempt. After MAX_DEFERRALS deferrals (30 as it comes, the one number to change), Complete to
// review sends it to a person with why instead. A browser service that cannot be reached (browser_unavailable) is a
// system failure that counts an attempt, so an outage shows.
//
// Run steps runs the approved version of the browser steps on the browser service, signed in with the RPA Site Login the
// steps were approved with: its steps, Signature, Approved By and Expected Version come from the active row of
// playwright_steps, which only a person's approval writes, as RPA: Approved steps returns it. Require Signed Steps stays
// on. RPA Control keeps each item's outcome, error, attempts and deferrals, so this workflow keeps no run log of its own.
//
// Fill in (workflow new lists these as data.fill): the queue and the RPA Control credential on the RPA Queue Trigger
// (the same credential on every queue node), RPA: Approved steps on Get active steps, the RPA Browser, the RPA Site
// Login, RPA Step Verification and the variables on Run steps, the business rule on Refused by a business rule?, and
// whether a write may have gone out on Complete system failure.

const BOT = '__BOT_NAME__';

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
      options: { name: BOT, expectedVersion: expr(`{{ $('Get active steps').first().json.version }}`) },
    },
    // Bind each by its id (list_credentials), never by type alone: the signature binds the Site Login's id.
    credentials: {
      playwrightBrowserApi: newCredential('RPA Browser'),
      playwrightSiteLoginApi: newCredential('RPA Site Login'),
      rpaStepVerifyApi: newCredential('RPA Step Verification'),
    },
    onError: 'continueErrorOutput',
    notes: "Runs the approved browser steps of the bot with its Site Login, with the item's payload in Options → Variables. Data: what the steps read. error: a failed run, with details.nothingWritten when nothing was written.",
  },
});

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

const fillIn = sticky(`### Fill in
- **RPA Queue Trigger**: the queue, the same as on the bot's queue-add-items workflow, and the RPA Control credential (the same on every queue node here). Items at Once: how many items run at the same time, at most the browser sessions, the Site Login accounts the items use and the executions n8n runs at once for this workflow.
- **Get active steps**: RPA: Approved steps, picked from the list.
- **Run steps**: the RPA Browser, the RPA Site Login the steps were approved with, RPA Step Verification, and in Options → Variables one per {{var.name}} the steps use, read from the item: {{ $('RPA Queue Trigger').first().json.payload.<name> }}. A secret goes in an RPA Secret Variables credential instead.
- **Refused by a business rule?** (the person): the rule. False until then, so every run that worked is Done.
- **Complete system failure** (the person): see below.
Never turn off Require Signed Steps: the bot runs only what a person approved.`, [], { name: 'Fill in', color: 4, width: 600, height: 600, position: [0, -640] });

export default workflow('rpa-pattern-queue-work-items-browser', `RPA bot: ${BOT}`, { executionOrder: 'v1' })
  .add(fillIn)
  .add(howItWorks)
  .add(rpaQueueTrigger)
  .to(getActiveSteps)
  .to(extendLock)
  .to(runSteps)
  .add(extendLock.output(1).to(completeSystemFailure))
  .add(runSteps.output(0).to(refusedByARule))
  .add(refusedByARule.output(0).to(completeBusinessFailure))
  .add(refusedByARule.output(1).to(completeDone))
  .add(runSteps.output(1).to(refusedForCapacity))
  .add(refusedForCapacity.output(0).to(deferredTooOften))
  .add(deferredTooOften.output(0).to(completeToReview.to(stopInReview)))
  .add(deferredTooOften.output(1).to(deferAMinuteOrTwo))
  .add(refusedForCapacity.output(1).to(completeSystemFailure.to(stopFailedItem)));
