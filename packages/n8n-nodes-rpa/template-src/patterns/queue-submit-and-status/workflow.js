// Pattern queue-submit-and-status: takes a request for one bot's work on a webhook, adds it to an RPA Queue work queue
// and answers at once, and answers its status on a second webhook. queue-work-items or queue-work-items-browser works
// the queue and tells the requester when the work ends. Workflow SDK code for the n8n MCP's create_workflow_from_code
// (npx n8n-nodes-rpa workflow new --pattern queue-submit-and-status --bot <name> writes it with the bot's name in BOT).
// The SDK's functions are globals there.
//
// Submit (POST) adds the body's payload with the body's reference, or the execution's id when it has none, and answers
// 202 with the item's id, its reference and added (true for a new item, false when the queue held the reference
// already). A reference the queue holds already is not added again: Add queue item gives the id of the item that holds
// it, so a request sent twice adds one job. Status tells where the item is. An add RPA Queue refuses answers 503 with a
// code and no detail, then ends the execution as failed, so it shows in Executions. Status (GET, ?reference=) reads the
// item with Get Queue Item, without its payload, and answers 200 with its reference, status, final, failure kind and
// result. No such item, or no reference, answers 404. When RPA Queue could not be asked, it answers 503 with a code and
// no detail and ends the execution as failed. No answer holds the payload or an error text. Both webhooks answer only a
// call with the header of their Header Auth credential.
//
// Never a secret in a payload, and never an n8n resume address: RPA Queue stores the payload as given, hands it to
// every claimer and shows it to its admins.
//
// Fill in (workflow new lists these as data.fill): the path and the Header Auth credential of Submit and of Status, and
// the queue and the RPA Queue credential on Add queue item and Get queue item.

const BOT = '__BOT_NAME__';

const submit = trigger({
  type: 'n8n-nodes-base.webhook',
  version: 2.1,
  config: {
    name: 'Submit',
    parameters: { httpMethod: 'POST', path: 'rpa-queue-submit', authentication: 'headerAuth', responseMode: 'responseNode', options: {} },
    credentials: { httpHeaderAuth: newCredential('Header Auth') },
    webhookId: 'd4339200-b018-4bde-bdef-16af6056870b',
    notes: 'A request: { reference, payload } in the body. It answers only a call with the header of its Header Auth credential.',
  },
});

const addQueueItem = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2.1,
  config: {
    name: 'Add queue item',
    parameters: {
      operation: 'addQueueItems',
      queue: '',
      reference: expr(`{{ $json.body.reference || $execution.id }}`),
      payload: expr(`{{ $json.body.payload ?? {} }}`),
    },
    credentials: { rpaQueueApi: newCredential('RPA Queue') },
    onError: 'continueErrorOutput',
    notes: `One queue item for ${BOT}. A reference the queue holds already comes out with added false and the id of that item: one job, never two.`,
  },
});

const answerAccepted = node({
  type: 'n8n-nodes-base.respondToWebhook',
  version: 1.1,
  config: {
    name: 'Answer accepted',
    parameters: {
      respondWith: 'json',
      responseBody: expr(`{{ { id: $json.id, reference: $json.reference, added: $json.added } }}`),
      options: { responseCode: 202 },
    },
    notes: '202: the request is in the queue. added is false when the queue held the reference already. Status tells where the item is.',
  },
});

const answerRefused = node({
  type: 'n8n-nodes-base.respondToWebhook',
  version: 1.1,
  config: {
    name: 'Answer refused',
    parameters: {
      respondWith: 'json',
      responseBody: expr(`{{ { code: 'not_added' } }}`),
      options: { responseCode: 503 },
    },
    notes: '503 with a code and no detail: the request was not added. Why is in this execution.',
  },
});

const stopNotAdded = node({
  type: 'n8n-nodes-base.stopAndError',
  version: 1,
  config: {
    name: 'Stop and Error (submit)',
    parameters: {
      errorType: 'errorMessage',
      errorMessage: expr(`{{ 'Add queue item did not add the request: ' + $json.error }}`),
    },
    notes: 'Ends the execution as failed after the answer, so a request that was not added shows in Executions and an Error Workflow runs.',
  },
});

const status = trigger({
  type: 'n8n-nodes-base.webhook',
  version: 2.1,
  config: {
    name: 'Status',
    parameters: { httpMethod: 'GET', path: 'rpa-queue-status', authentication: 'headerAuth', responseMode: 'responseNode', options: {} },
    credentials: { httpHeaderAuth: newCredential('Header Auth') },
    webhookId: 'd6f17ddd-3c6d-4dde-a125-a43a76658bcb',
    notes: 'A status request: ?reference= in the address. It answers only a call with the header of its Header Auth credential.',
  },
});

const getQueueItem = node({
  type: 'n8n-nodes-rpa.playwright',
  version: 2.1,
  config: {
    name: 'Get queue item',
    parameters: {
      operation: 'getQueueItem',
      findBy: 'reference',
      queue: '',
      reference: expr(`{{ $json.query.reference }}`),
    },
    credentials: { rpaQueueApi: newCredential('RPA Queue') },
    onError: 'continueErrorOutput',
    notes: 'The item as RPA Queue has it now, by its reference. Include Payload stays off: the answer never holds it.',
  },
});

const answerStatus = node({
  type: 'n8n-nodes-base.respondToWebhook',
  version: 1.1,
  config: {
    name: 'Answer status',
    parameters: {
      respondWith: 'json',
      responseBody: expr(`{{ { reference: $json.reference, status: $json.status, final: $json.final, failureKind: $json.failureKind ?? null, result: $json.result ?? null } }}`),
      options: { responseCode: 200 },
    },
    notes: '200: where the request is. The work is done or failed only once final is true.',
  },
});

const answerNotFound = node({
  type: 'n8n-nodes-base.respondToWebhook',
  version: 1.1,
  config: {
    name: 'Answer not found',
    parameters: {
      respondWith: 'json',
      responseBody: expr(`{{ { code: 'not_found' } }}`),
      options: { responseCode: 404 },
    },
    notes: '404: the queue holds no request with this reference, or none was given.',
  },
});

// Get queue item's error output: no such item (not_found), or a request without a reference (refused before anything
// was sent), is a 404. Any other error means RPA Queue could not be asked (it is down, or the workflow is not filled
// in): a 503, never a 404 that would say the job does not exist.
const noSuchItem = node({
  type: 'n8n-nodes-base.if',
  version: 2.2,
  config: {
    name: 'No such item?',
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{
          id: 'no-such-item',
          leftValue: expr(`{{ $json.details?.code === 'not_found' || !$('Status').first().json.query?.reference }}`),
          rightValue: '',
          operator: { type: 'boolean', operation: 'true', singleValue: true },
        }],
        combinator: 'and',
      },
      options: {},
    },
    notes: 'True when the queue holds no item with this reference, or none was given. False when RPA Queue could not be asked.',
  },
});

const answerUnavailable = node({
  type: 'n8n-nodes-base.respondToWebhook',
  version: 1.1,
  config: {
    name: 'Answer unavailable',
    parameters: {
      respondWith: 'json',
      responseBody: expr(`{{ { code: 'unavailable' } }}`),
      options: { responseCode: 503 },
    },
    notes: '503 with a code and no detail: RPA Queue could not be asked. Why is in this execution.',
  },
});

const stopNotAsked = node({
  type: 'n8n-nodes-base.stopAndError',
  version: 1,
  config: {
    name: 'Stop and Error (status)',
    parameters: {
      errorType: 'errorMessage',
      errorMessage: expr(`{{ 'Get queue item could not ask RPA Queue: ' + $json.error }}`),
    },
    notes: 'Ends the execution as failed after the answer, so a status request RPA Queue could not answer shows in Executions and an Error Workflow runs.',
  },
});

const fillIn = sticky(`### Fill in
- **Submit** and **Status**: a Header Auth credential each, the same one or two, with a header name and a long random value that only the requester's system knows. And each one's path: one that no other workflow on this n8n uses.
- **Add queue item**: the queue, the same as on the bot's queue-work-items or queue-work-items-browser workflow, and the RPA Queue credential.
- **Get queue item**: the same queue and the same RPA Queue credential.
Never a secret or an n8n resume address in a payload: RPA Queue stores it, hands it to every bot that claims it and shows it to its admins.`, [], { name: 'Fill in', color: 4, width: 520, height: 380, position: [0, -460] });

const howItAnswers = sticky(`### How it answers
- **Submit** (POST, { reference, payload }): **Answer accepted**, 202 with { id, reference, added }. Without a reference, the execution's id is the reference. A reference the queue holds already gives that item's id and added false: a request sent twice adds one job. Status tells where the item is.
- **Answer refused**: 503 with a code and no detail, then the execution fails, so it shows.
- **Status** (GET, ?reference=): **Answer status**, 200 with { reference, status, final, failureKind, result }. **No such item?** sends a missing item or reference to **Answer not found**, 404, and any other error to **Answer unavailable**, 503 with a code and no detail, then the execution fails.
- No answer holds the payload or an error text.
- The bot's workflow tells the requester when the work ends.`, [], { name: 'How it answers', color: 7, width: 560, height: 380, position: [560, -460] });

export default workflow('rpa-pattern-queue-submit-and-status', `RPA bot: ${BOT}, submit and status`, { executionOrder: 'v1' })
  .add(fillIn)
  .add(howItAnswers)
  .add(submit)
  .to(addQueueItem)
  .add(addQueueItem.output(0).to(answerAccepted))
  .add(addQueueItem.output(1).to(answerRefused.to(stopNotAdded)))
  .add(status)
  .to(getQueueItem)
  .add(getQueueItem.output(0).to(answerStatus))
  .add(getQueueItem.output(1).to(noSuchItem))
  .add(noSuchItem.output(0).to(answerNotFound))
  .add(noSuchItem.output(1).to(answerUnavailable.to(stopNotAsked)));
