// Pattern queue-work-items-browser: one browser bot that works the items of an RPA Queue work queue, one execution per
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
// the item back with its attempt. After MAX_DEFERRALS deferrals (30 as it comes, the one number to change), RPA Queue
// puts it in review instead (Send to Review After on that node), with the reason that it was deferred too often and
// nothing ran, where a person runs it again. A browser service that cannot be reached (browser_unavailable) is a
// system failure that counts an attempt, so an outage shows.
//
// Once RPA Queue does nothing more with the item by itself (final: done, failed or review), What to tell and Tell the
// requester hand it to the workflow the person picks, which tells whoever asked; an item that runs again tells nobody
// yet. Then A system failure? ends a system failure's execution as failed (Stop and Error).
//
// Run steps runs the approved version of the browser steps on the browser service, signed in with the RPA Site Login the
// steps were approved with: with Steps From set to An Approved Bot, it asks RPA: Approved steps for the active row of
// playwright_steps, which only a person's approval writes, and runs it only once its approval checks out. It keeps the
// item locked while it runs (Keep Queue Item Locked), so an item whose n8n worker is lost goes to review within about 2
// minutes. RPA Queue keeps each item's outcome, error, attempts and deferrals, so this workflow keeps no run log of its own.
//
// Fill in (workflow new lists these as data.fill): the queue and the RPA Queue credential on the RPA Queue Trigger
// (the same credential on every queue node), RPA: Approved steps in Run steps' Approved Steps Workflow, the RPA Browser, the RPA Site
// Login, RPA Step Verification, the RPA Queue credential and the variables on Run steps, the business rule on Refused by a business rule?,
// whether a write may have gone out on Complete system failure, and the workflow that tells the requester on Tell the
// requester.

const BOT = '__BOT_NAME__';

// [shared: approved steps]
// RPA: Approved steps, the workflow the setup command made, picked by its id. Run steps (Steps From: An Approved Bot)
// calls it itself, once per run, for the newest approved version of the bot named in Bot Name, and runs that version
// only once its approval checks out. The bot never reads playwright_steps.
const APPROVED_STEPS_WORKFLOW = { __rl: true, mode: 'list', value: '', cachedResultName: 'RPA: Approved steps' };
// [end shared: approved steps]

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

// Keep Queue Item Locked: Run steps sets the item's lock to 2 minutes as it starts, before it waits for a free browser
// session, renews it every 40 seconds while it waits and runs, and once more when it ends. When the n8n worker is lost,
// the item goes to review within about 2 minutes and its place in the queue's limit is free again. A renewal that RPA
// Queue refuses (lock_lost) stops the run, and the item comes out on the error output with code lock_lost.
const runSteps = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2.1,
  config: {
    name: 'Run steps',
    parameters: {
      operation: 'runSteps',
      runsOn: 'browser',
      stepsFrom: 'approved',
      botName: BOT,
      approvedStepsWorkflow: APPROVED_STEPS_WORKFLOW,
      aiRepair: false,
      keepQueueItemLocked: true,
      queueItemId: ITEM_ID,
      lockToken: LOCK_TOKEN,
      options: {},
    },
    // Bind each by its id (list_credentials), never by type alone: the signature binds the Site Login's id.
    credentials: {
      playwrightBrowserApi: newCredential('RPA Browser'),
      playwrightSiteLoginApi: newCredential('RPA Site Login'),
      rpaStepVerifyApi: newCredential('RPA Step Verification'),
      rpaQueueApi: newCredential('RPA Queue'),
    },
    onError: 'continueErrorOutput',
    notes: "Runs the approved browser steps of the bot with its Site Login, with the item's payload in Options → Variables, and keeps the item locked while it runs (Keep Queue Item Locked). Data: what the steps read. error: a failed run, with details.nothingWritten when nothing was written.",
  },
});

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

const fillIn = sticky(`### Fill in
- **RPA Queue Trigger**: the queue, the same as on the bot's queue-add-items workflow, and the RPA Queue credential (the same on every queue node here). How many items run at the same time is the queue's limit on runs at once, set when the queue was made and changed with control feeds set. Items at Once is 100, its most, so that limit decides. Lower it only to keep this workflow below the limit, such as to the Site Login accounts the items use when they are fewer: a second run of one account at the same time is deferred.
- **Run steps → Approved Steps Workflow**: RPA: Approved steps, picked from the list.
- **Run steps**: the RPA Browser, the RPA Site Login the steps were approved with, RPA Step Verification, the RPA Queue credential, and in Options → Variables one per {{var.name}} the steps use, read from the item: {{ $('RPA Queue Trigger').first().json.payload.<name> }}. A secret goes in an RPA Secret Variables credential instead.
- **Refused by a business rule?** (the person): the rule. False until then, so every run that worked is Done.
- **Complete system failure** (the person): see below.
- **Tell the requester** (the person): the workflow that tells whoever asked, then turn the node on. Until then nobody is told.
Keep Steps From on An Approved Bot: the bot runs only what a person approved.`, [], { name: 'Fill in', color: 4, width: 600, height: 600, position: [0, -640] });

export default workflow('rpa-pattern-queue-work-items-browser', `RPA bot: ${BOT}`, { executionOrder: 'v1' })
  .add(fillIn)
  .add(howItWorks)
  .add(howTelling)
  .add(rpaQueueTrigger)
  .to(runSteps)
  .add(runSteps.output(0).to(refusedByARule))
  .add(refusedByARule.output(0).to(completeBusinessFailure.to(isThisTheEnd)))
  .add(refusedByARule.output(1).to(completeDone.to(isThisTheEnd)))
  .add(runSteps.output(1).to(refusedForCapacity))
  .add(refusedForCapacity.output(0).to(deferAMinuteOrTwo.to(isThisTheEnd)))
  .add(refusedForCapacity.output(1).to(completeSystemFailure.to(isThisTheEnd)))
  .add(isThisTheEnd.output(0).to(whatToTell.to(tellTheRequester.to(aSystemFailure))))
  .add(isThisTheEnd.output(1).to(aSystemFailure))
  .add(aSystemFailure.output(0).to(stopFailedItem));
