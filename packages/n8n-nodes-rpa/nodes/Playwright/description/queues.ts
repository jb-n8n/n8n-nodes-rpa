import type { INodeProperties, INodePropertyOptions } from 'n8n-workflow';

/** The work queue operations, in menu order (after List Machines): each talks only to the queue service. */
export const QUEUE_OPERATIONS = ['addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'getQueueItem', 'extendQueueItem', 'deferQueueItem'] as const;
export type QueueOperation = (typeof QUEUE_OPERATIONS)[number];
/** The operations that read the RPA Queue credential. */
export const QUEUE_SERVICE_OPERATIONS: readonly string[] = [...QUEUE_OPERATIONS, 'listReviewItems'];

/**
 * What a workflow author must do so that every item is completed (the node, the trigger's notice and the docs say it
 * alike): an item a workflow claims and never completes goes to review when its lock runs out.
 */
export const COMPLETE_EVERY_ITEM =
  'Every item a workflow claims must reach Complete Queue Item, on success and on failure: set On Error to Continue (using error output) on the nodes after the claim, and send that output to Complete Queue Item as a System Failure. An item that is never completed goes to review when its lock runs out, and a person must decide it.';

/** The rule of "A Write May Have Gone Out" (its default fails safe). */
export const SUBMITTED_RULE = 'System failures are tried again only when the bot says nothing was written; everything else goes to review.';

/** Never a secret in a payload: RPA Queue stores it, hands it to every claimer and shows it to its admins. */
export const PAYLOAD_HINT =
  'Never put a secret (a password, a token, a key) in a payload: RPA Queue stores it as given, hands it to every claimer and shows it to its admins. Put the name of an n8n credential in it instead.';

/** Include Payload of Get Queue Item: off unless set, and the read with it is in RPA Queue's audit trail (queue.peek). */
export const INCLUDE_PAYLOAD_DESCRIPTION =
  "Whether to output the item's payload too. The read is recorded in RPA Queue's audit trail.";

/** What the two wait settings (Wait for a Free Browser Session, Wait for a Free Machine) end with, in the same words. */
export const BURSTS_BELONG_IN_A_QUEUE =
  "Work that arrives in bursts, or more work than the bots can take at once, belongs in a work queue: a waiting run holds an n8n execution and the caller's connection.";

/** The lock time a claim asks for unless set: a bot run's wait for a machine (300 s by default) and its steps. */
export const DEFAULT_LOCK_SECONDS = 900;

/**
 * The most Send to Review After (Deferrals) takes: the protocol's maxDeferrals (QUEUE_LIMITS in RPA Control's
 * limits.mjs), which test/queues.test.ts holds this to.
 */
export const MAX_DEFERRALS_FIELD = 10_000;

/** Where Complete, Extend and Defer find the item by default: the RPA Queue Trigger's item, by n8n's item pairing. */
export const ITEM_ID_DEFAULT = "={{ $('RPA Queue Trigger').item.json.id }}";
export const LOCK_TOKEN_DEFAULT = "={{ $('RPA Queue Trigger').item.json.lockToken }}";
/** True unless the error item says positively that nothing was written (Run Steps' details.nothingWritten). */
export const SUBMITTED_DEFAULT = '={{ $json.details?.nothingWritten !== true }}';

export const QUEUE_OPERATION_OPTIONS: INodePropertyOptions[] = [
  {
    name: 'Add Queue Items',
    value: 'addQueueItems',
    action: 'Add items to a work queue',
    description: 'Add one queue item per input item; an item whose reference the queue holds already is reported, not added again',
  },
  {
    name: 'Get Next Queue Item',
    value: 'getNextQueueItem',
    action: 'Claim the next items of a work queue',
    description: `Claim up to Max Items items of a work queue, each with its lock token; an empty queue gives no item. ${COMPLETE_EVERY_ITEM}`,
  },
  {
    name: 'Complete Queue Item',
    value: 'completeQueueItem',
    action: 'Complete a claimed queue item',
    description: `Record a claimed item as done, a business failure or a system failure. ${COMPLETE_EVERY_ITEM}`,
  },
  {
    name: 'Get Queue Item',
    value: 'getQueueItem',
    action: 'Get a queue item as it is now',
    description: 'Get one item of a work queue by its ID or its reference: its status, whether it is final, its result and its error text',
  },
  {
    name: 'Extend Queue Item Lock',
    value: 'extendQueueItem',
    action: 'Extend the lock of a claimed queue item',
    description: 'Keep a claimed item locked for longer while its bot still runs. Run Steps does this by itself while it runs when Keep Queue Item Locked is on',
  },
  {
    name: 'Defer Queue Item',
    value: 'deferQueueItem',
    action: 'Give a claimed queue item back until a later time',
    description: 'Give a claimed item back, not to be claimed before a time (30 seconds to 30 days ahead); its attempt is not counted',
  },
];

const only = (...operation: QueueOperation[]) => ({ show: { operation: [...operation] } });
const HELD = ['completeQueueItem', 'extendQueueItem', 'deferQueueItem'] as const;

export const queueProperties: INodeProperties[] = [
  {
    displayName: 'Queue',
    name: 'queue',
    type: 'string',
    default: '',
    required: true,
    placeholder: 'invoices',
    description: "The work queue's name in RPA Queue: 1 to 63 letters, digits, dots, underscores or hyphens. The RPA Queue credential's client key must name it.",
    // Get Queue Item: only when it finds the item by its reference. Only `hide` narrows it, on the value that is not Find
    // By's default: n8n checks every field against the defaults of all fields, Find By's included where it does not show.
    displayOptions: { show: { operation: ['addQueueItems', 'getNextQueueItem', 'getQueueItem'] }, hide: { findBy: ['id'] } },
  },
  {
    displayName: 'Payload',
    name: 'payload',
    type: 'json',
    default: '{}',
    required: true,
    // Longer than a hint should be, on purpose: a warning about secrets belongs where the field is filled in, not in a tooltip.
    // eslint-disable-next-line @n8n/community-nodes/hint-max-length
    hint: PAYLOAD_HINT,
    description: 'What the bot needs to work the item, as a JSON object of at most 256 KiB, for example the invoice number and the amount',
    displayOptions: only('addQueueItems'),
  },
  {
    displayName: 'Reference',
    name: 'reference',
    type: 'string',
    default: '',
    placeholder: 'INV-2026-0042',
    hint: 'Strongly advised on Add Queue Items: with a reference, adding the same item again skips it instead of adding it twice',
    description:
      "The item's own key, unique in the queue, such as an invoice number: 1 to 256 characters. Add Queue Items skips an item whose reference the queue holds already and reports that item's id. Get Queue Item finds the item by it.",
    // Get Queue Item: only when it finds the item by its reference, where it is required (operations/queues.ts says so).
    // Narrowed by `hide` alone, as Queue is.
    displayOptions: { show: { operation: ['addQueueItems', 'getQueueItem'] }, hide: { findBy: ['id'] } },
  },
  {
    displayName: 'Find By',
    name: 'findBy',
    type: 'options',
    // Reference by default: Queue and Reference are hidden by `hide: { findBy: ['id'] }`, which a default of Item ID would
    // set off on every operation.
    default: 'reference',
    options: [
      { name: 'Reference', value: 'reference', description: 'The reference the item was added with, in its queue' },
      { name: 'Item ID', value: 'id', description: 'The ID RPA Queue gave the item, such as the ID Add Queue Items output' },
    ],
    description: 'How to find the item',
    displayOptions: only('getQueueItem'),
  },
  {
    displayName: 'Item ID',
    name: 'itemId',
    type: 'string',
    default: '',
    required: true,
    placeholder: '42',
    description: "The item's ID in RPA Queue, for example {{ $('Add Queue Items').item.json.id }}",
    displayOptions: { show: { operation: ['getQueueItem'], findBy: ['id'] } },
  },
  {
    displayName: 'Options',
    name: 'queueOptions',
    type: 'collection',
    placeholder: 'Add Option',
    default: {},
    displayOptions: only('addQueueItems', 'getQueueItem'),
    options: [
      {
        displayName: 'Priority',
        name: 'priority',
        type: 'number',
        default: 0,
        typeOptions: { minValue: 0, maxValue: 100, numberPrecision: 0 },
        description: 'From 0 (the default) to 100: a higher priority is claimed sooner; within a priority, the oldest first',
        displayOptions: { show: { '/operation': ['addQueueItems'] } },
      },
      {
        displayName: 'Defer Until',
        name: 'deferUntil',
        type: 'dateTime',
        default: '',
        description: 'Not claimed before this time, at most 30 days ahead. A time that has passed adds the item as ready.',
        displayOptions: { show: { '/operation': ['addQueueItems'] } },
      },
      {
        displayName: 'Include Payload',
        name: 'includePayload',
        type: 'boolean',
        default: false,
        description: INCLUDE_PAYLOAD_DESCRIPTION,
        displayOptions: { show: { '/operation': ['getQueueItem'] } },
      },
    ],
  },
  {
    displayName: 'Max Items',
    name: 'maxItems',
    type: 'number',
    default: 1,
    typeOptions: { minValue: 1, maxValue: 50, numberPrecision: 0 },
    description: 'How many items to claim at most, 1 to 50. Each comes out as its own item.',
    displayOptions: only('getNextQueueItem'),
  },
  {
    displayName: 'Lock Time (Seconds)',
    name: 'lockSeconds',
    type: 'number',
    default: DEFAULT_LOCK_SECONDS,
    typeOptions: { minValue: 30, maxValue: 3600, numberPrecision: 0 },
    hint: 'At most the lock limit of the queue is granted (3,600 seconds); lockSeconds on the item says how much',
    description:
      'How long the item stays locked for this workflow: long enough for the bot to wait for a machine and run. When it runs out before the item is completed, the item goes to review. Extend Queue Item Lock gives a longer run more time.',
    displayOptions: only('getNextQueueItem', 'extendQueueItem'),
  },
  {
    displayName: 'Item ID',
    name: 'queueItemId',
    type: 'string',
    default: ITEM_ID_DEFAULT,
    required: true,
    description:
      "The id of the claimed item, from the RPA Queue Trigger's item by default. With Get Next Queue Item instead, map its id, for example {{ $('Get Next Queue Item').item.json.id }}.",
    displayOptions: { show: { operation: [...HELD] } },
  },
  {
    displayName: 'Lock Token',
    name: 'lockToken',
    type: 'string',
    default: LOCK_TOKEN_DEFAULT,
    required: true,
    description:
      "The lockToken of the claimed item, from the RPA Queue Trigger's item by default. An item from a test run of the trigger has none: a test only shows the next item and claims nothing.",
    displayOptions: { show: { operation: [...HELD] } },
  },
  {
    displayName: 'Outcome',
    name: 'outcome',
    type: 'options',
    default: 'done',
    options: [
      { name: 'Done', value: 'done', description: 'The item was worked' },
      { name: 'Business Failure', value: 'business', description: 'A business rule refused the item: final, never tried again' },
      {
        name: 'System Failure',
        value: 'system',
        description: `Something broke. ${SUBMITTED_RULE}`,
      },
    ],
    description: COMPLETE_EVERY_ITEM,
    displayOptions: only('completeQueueItem'),
  },
  {
    displayName: 'Result',
    name: 'result',
    type: 'json',
    default: '{}',
    description: 'Optional: what the item gave, as a JSON object of at most 256 KiB, kept with the item. Never put a secret in it.',
    displayOptions: only('completeQueueItem'),
  },
  {
    displayName: 'Error Text',
    name: 'errorText',
    type: 'string',
    default: "={{ $json.error ?? '' }}",
    description: "Why the item failed, kept with the item (cut at 8,192 characters). By default the error of the item that comes in, such as Run Steps' error output.",
    displayOptions: { show: { operation: ['completeQueueItem'], outcome: ['business', 'system'] } },
  },
  {
    displayName: 'A Write May Have Gone Out',
    name: 'submitted',
    type: 'boolean',
    default: SUBMITTED_DEFAULT,
    description: `Whether a write (a form sent, a button pressed) may have gone out before it broke: the item then goes to review and is never tried again by itself. ${SUBMITTED_RULE} By default on, unless the item that comes in is a Run Steps error that says nothing was written (details.nothingWritten).`,
    displayOptions: { show: { operation: ['completeQueueItem'], outcome: ['system'] } },
  },
  {
    displayName: 'Defer Until',
    name: 'deferUntil',
    type: 'dateTime',
    default: '',
    required: true,
    description: 'When the item may be claimed again: 30 seconds to 30 days ahead. Its attempt is given back.',
    displayOptions: only('deferQueueItem'),
  },
  {
    displayName: 'Send to Review After (Deferrals)',
    name: 'maxDeferrals',
    type: 'number',
    default: 0,
    typeOptions: { minValue: 0, maxValue: MAX_DEFERRALS_FIELD, numberPrecision: 0 },
    hint: 'The output\'s status says what happened: deferred, or review',
    description:
      'When the item was deferred this often already, RPA Queue does not defer it again: it puts the item in review, where a person decides, with the reason that it was deferred too often, and gives its attempt back (nothing ran). 0: never.',
    displayOptions: only('deferQueueItem'),
  },
];
