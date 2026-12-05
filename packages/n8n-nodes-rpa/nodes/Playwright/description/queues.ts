import type { INodeProperties, INodePropertyOptions } from 'n8n-workflow';
import { definedTwice } from './runSteps.js';

/** The work queue operations, in menu order (after List Machines): each talks only to the queue service. */
export const QUEUE_OPERATIONS = ['addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'extendQueueItem', 'deferQueueItem'] as const;
export type QueueOperation = (typeof QUEUE_OPERATIONS)[number];
/** The operations that read the RPA Queue credential from version 2.1 (config.ts QUEUE_CREDENTIAL_VERSION) on, RPA Control's before. */
export const QUEUE_SERVICE_OPERATIONS: readonly string[] = [...QUEUE_OPERATIONS, 'listReviewItems'];
/** Shown on version 2.1 and later, and before it (a node without a version is version 1). */
const FROM_2_1 = { '@version': [{ _cnd: { gte: 2.1 } }] };
const BEFORE_2_1 = { '@version': [{ _cnd: { lt: 2.1 } }] };

/**
 * Version 2.1 and later, on the operations above: the credential type they read, rpaQueueApi. Never shown, and never
 * saved (it always holds its default, which n8n leaves out of a saved node); n8n fills it in when it loads the node.
 * Its only reader is the RPA Control slot's `hide` (Playwright.node.ts): n8n joins the keys of `show` with AND and those
 * of `hide` with OR, so "a queue operation on version 2.1" takes a field of its own. The RPA Control slot cannot be split
 * instead: n8n reads a credential through the first entry of its type, and that entry must show wherever RPA Control is
 * read (Run Steps and List Machines on every version, the queue operations before 2.1). Two definitions, the work queue
 * operations and List Review Items, as runSteps.ts definedTwice says why.
 */
export const QUEUE_CREDENTIAL_PROPERTIES: INodeProperties[] = definedTwice(
  {
    displayName: 'Queue Credential',
    name: 'queueCredential',
    type: 'hidden',
    default: 'rpaQueueApi',
    displayOptions: { show: { operation: [...QUEUE_SERVICE_OPERATIONS], ...FROM_2_1 } },
  },
  [{ operation: [...QUEUE_OPERATIONS] }, { operation: ['listReviewItems'] }],
);

/** A field as version 2 and earlier show it, and as version 2.1 shows it with texts that name RPA Queue. */
function byVersion(field: INodeProperties, from21: Partial<INodeProperties>): INodeProperties[] {
  const show = field.displayOptions?.show ?? {};
  return [
    { ...field, displayOptions: { ...field.displayOptions, show: { ...show, ...BEFORE_2_1 } } },
    { ...field, ...from21, displayOptions: { ...field.displayOptions, show: { ...show, ...FROM_2_1 } } },
  ];
}

/**
 * What a workflow author must do so that every item is completed (the node, the trigger's notice and the docs say it
 * alike): an item a workflow claims and never completes goes to review when its lock runs out.
 */
export const COMPLETE_EVERY_ITEM =
  'Every item a workflow claims must reach Complete Queue Item, on success and on failure: set On Error to Continue (using error output) on the nodes after the claim, and send that output to Complete Queue Item as a System Failure. An item that is never completed goes to review when its lock runs out, and a person must decide it.';

/** The rule of "A Write May Have Gone Out" (its default fails safe). */
export const SUBMITTED_RULE = 'System failures are tried again only when the bot says nothing was written; everything else goes to review.';

/** Never a secret in a payload: RPA Control stores it, hands it to every claimer and shows it to its admins. */
export const PAYLOAD_HINT =
  'Never put a secret (a password, a token, a key) in a payload: RPA Control stores it as given, hands it to every claimer and shows it to its admins. Put the name of an n8n credential in it instead.';
/** The same, from version 2.1 on: RPA Queue holds the queues. */
export const PAYLOAD_HINT_QUEUE =
  'Never put a secret (a password, a token, a key) in a payload: RPA Queue stores it as given, hands it to every claimer and shows it to its admins. Put the name of an n8n credential in it instead.';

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
    // One text for every version (n8n has one operation list per node type): version 2.1 adds to RPA Queue, earlier ones to RPA Control.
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
    name: 'Extend Queue Item Lock',
    value: 'extendQueueItem',
    action: 'Extend the lock of a claimed queue item',
    description: 'Keep a claimed item locked for longer while its bot still runs',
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
  ...QUEUE_CREDENTIAL_PROPERTIES,
  ...byVersion({
    displayName: 'Queue',
    name: 'queue',
    type: 'string',
    default: '',
    required: true,
    placeholder: 'invoices',
    description:
      "The work queue's name in RPA Control: 1 to 63 letters, digits, dots, underscores or hyphens. The RPA Control credential's client key must name it.",
    displayOptions: only('addQueueItems', 'getNextQueueItem'),
  }, {
    description: "The work queue's name in RPA Queue: 1 to 63 letters, digits, dots, underscores or hyphens. The RPA Queue credential's client key must name it.",
  }),
  ...byVersion({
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
  }, {
    // eslint-disable-next-line @n8n/community-nodes/hint-max-length
    hint: PAYLOAD_HINT_QUEUE,
  }),
  {
    displayName: 'Reference',
    name: 'reference',
    type: 'string',
    default: '',
    placeholder: 'INV-2026-0042',
    hint: 'Strongly advised: with a reference, adding the same item again skips it instead of adding it twice',
    description:
      "The item's own key, unique in the queue, such as an invoice number: 1 to 256 characters. An item whose reference the queue holds already is skipped and reported with that item's id.",
    displayOptions: only('addQueueItems'),
  },
  {
    displayName: 'Options',
    name: 'queueOptions',
    type: 'collection',
    placeholder: 'Add Option',
    default: {},
    displayOptions: only('addQueueItems'),
    options: [
      {
        displayName: 'Priority',
        name: 'priority',
        type: 'number',
        default: 0,
        typeOptions: { minValue: 0, maxValue: 100, numberPrecision: 0 },
        description: 'From 0 (the default) to 100: a higher priority is claimed sooner; within a priority, the oldest first',
      },
      {
        displayName: 'Defer Until',
        name: 'deferUntil',
        type: 'dateTime',
        default: '',
        description: 'Not claimed before this time, at most 30 days ahead. A time that has passed adds the item as ready.',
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
  ...byVersion({
    displayName: 'Send to Review After (Deferrals)',
    name: 'maxDeferrals',
    type: 'number',
    default: 0,
    typeOptions: { minValue: 0, maxValue: MAX_DEFERRALS_FIELD, numberPrecision: 0 },
    hint: 'The output\'s status says what happened: deferred, or review',
    description:
      'When the item was deferred this often already, RPA Control does not defer it again: it puts the item in review, where a person decides, with the reason that it was deferred too often, and gives its attempt back (nothing ran). 0: never. Needs RPA Control of this version or later.',
    displayOptions: only('deferQueueItem'),
  }, {
    description:
      'When the item was deferred this often already, RPA Queue does not defer it again: it puts the item in review, where a person decides, with the reason that it was deferred too often, and gives its attempt back (nothing ran). 0: never.',
  }),
];
