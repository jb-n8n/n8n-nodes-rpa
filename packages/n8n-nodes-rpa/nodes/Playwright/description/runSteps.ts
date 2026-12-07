import type { INodeProperties } from 'n8n-workflow';
import { RUNS_ON_DEFAULT, RUNS_ON_NAMES, RUNS_ON_OPERATIONS, SHARE_ACROSS_WORKERS, type RunsOn } from '../config.js';
import { BURSTS_BELONG_IN_A_QUEUE, queueProperties } from './queues.js';

const runSteps = { show: { operation: ['runSteps'] } };

type Conditions = NonNullable<NonNullable<INodeProperties['displayOptions']>['show']>;

/**
 * A field that a credential slot's displayOptions name, as two definitions that never show together and together show
 * exactly where the field did: the second where `key` is one of `values`, the first everywhere else the field shows (its
 * `show` of `key` without them, or its `hide` of `key` with them). n8n's rule for which credentials a node uses
 * (getActiveCredentialTypes) fills in the default of a field defined once even where it does not show, but a field
 * defined more than once only where one of its definitions shows, as a run sees it; so with two definitions n8n's rule
 * for which credentials a node uses agrees with what the node reads, and merging them into one would undo that. Name,
 * type and default are the same in both. `values` must not be among the field's own `hide` of `key`.
 */
export function definedTwice(field: INodeProperties, key: string, values: string[]): INodeProperties[] {
  const show: Conditions = { ...field.displayOptions?.show };
  const hide: Conditions = { ...field.displayOptions?.hide };
  const shownOn = show[key];
  const first = shownOn
    ? { show: { ...show, [key]: shownOn.filter((v) => typeof v !== 'string' || !values.includes(v)) }, hide }
    : { show, hide: { ...hide, [key]: [...(hide[key] ?? []), ...values] } };
  // Where `key` is one of `values`, the field's own hide of `key` (other values) can no longer match.
  const { [key]: _hiddenOn, ...hideElse } = hide;
  const second = { show: { ...show, [key]: values }, hide: hideElse };
  const tidy = (o: { show: Conditions; hide: Conditions }): INodeProperties['displayOptions'] => ({
    ...(Object.keys(o.show).length ? { show: o.show } : {}), ...(Object.keys(o.hide).length ? { hide: o.hide } : {}),
  });
  return [{ ...field, displayOptions: tidy(first) }, { ...field, displayOptions: tidy(second) }];
}

export const UNSIGNED_NOTICE = 'Unsigned steps run as written. Only turn this off for steps you typed here.';
/** What n8n's workflow builders read instead of the notice for people: an agent never turns signing off (AGENTS.md). */
export const SIGNED_STEPS_BUILDER_HINT =
  'Keep it on: a person approves every version. A coding agent never turns it off, never turns on Allow Unsigned Writes, and never types steps here.';
export const STEPS_PLACEHOLDER = JSON.stringify(
  [
    { intent: 'Open the price list', goto: 'https://example.com/pricing' },
    { intent: 'Read the price table', extractTable: { table: { css: 'table.results' } } },
    { intent: 'Take a screenshot', screenshot: { capture: 'viewport' } },
  ],
  null,
  2,
);

/** The file types Expected File offers: display name and the key into the engine's MIME table. */
const FILE_TYPES: [string, string][] = [['CSV', 'csv'], ['Excel (XLSX)', 'xlsx'], ['PDF', 'pdf'], ['Text', 'text'], ['JSON', 'json'], ['ZIP', 'zip']];

/**
 * Expected File (First Version): the file a first version must download. Run Steps (with AI Repair) and Import Steps
 * show it; both read it with operations/runSteps.ts expectedDownload.
 */
export function expectedFileProperty(displayOptions: INodeProperties['displayOptions'], description: string): INodeProperties {
  return {
    displayName: 'Expected File (First Version)',
    name: 'expectedFile',
    type: 'fixedCollection',
    default: {},
    description,
    displayOptions,
    options: [
      {
        displayName: 'Expected File',
        name: 'file',
        values: [
          {
            displayName: 'File Type',
            name: 'fileType',
            type: 'multiOptions',
            default: [],
            description: 'The kinds of file the download may be. Empty means the default list.',
            options: FILE_TYPES.map(([name, value]) => ({ name, value })),
          },
          {
            displayName: 'File Name Pattern (Regex)',
            name: 'namePattern',
            type: 'string',
            default: '',
            placeholder: '^LINEITEMS_',
            description: 'A regular expression the downloaded file name must match',
          },
          { displayName: 'Minimum Size (Bytes)', name: 'minBytes', type: 'number', default: 0, description: 'The smallest the file may be. 0 means no minimum.' },
          {
            displayName: 'Required Columns',
            name: 'requiredColumns',
            type: 'string',
            default: '',
            placeholder: 'Document, Amount',
            description: 'Comma-separated column headings the file must have (CSV and Excel)',
          },
          { displayName: 'Minimum Rows', name: 'minRows', type: 'number', default: 0, description: 'The fewest data rows the file may have. 0 means no minimum.' },
        ],
      },
    ],
  };
}

/**
 * Runs On (Run Steps and Import Steps): which credential slots the node shows, and on Run Steps A Windows desktop app
 * also hides Start URL, which only browser steps read. It starts at A browser, so a new node shows the browser's slots
 * only. Typed, never an expression: n8n reads it to decide which credentials to keep. It only ever hides (n8n drops a
 * hidden field's value), and only what a desktop run never reads. Two definitions, Run Steps and Import Steps, as
 * definedTwice says why.
 */
export const RUNS_ON_PROPERTY: INodeProperties = {
  displayName: 'Runs On',
  name: 'runsOn',
  type: 'options',
  noDataExpression: true,
  default: RUNS_ON_DEFAULT,
  options: (['browserAndDesktop', 'browser', 'desktop'] as RunsOn[]).map((value) => ({ name: RUNS_ON_NAMES[value], value })),
  description: 'This only chooses which credentials and fields the node asks for, and the steps themselves decide where they run',
  // Read first on a new node, before anything is chosen (W6-12): what the choice does, then what changing it costs.
  hint: 'The node shows only the credentials this choice uses. Changing it later removes a credential from a slot it hides',
  displayOptions: { show: { operation: [...RUNS_ON_OPERATIONS] } },
};

/**
 * Run Steps and Import Steps: whether the RPA Redis slot shows. Typed, never an expression: n8n reads it to decide which
 * credentials to keep. Off (the default) the node runs without RPA Redis (guard-store.ts redisAttached). A Windows
 * desktop app hides it, as it hides RPA Redis. Two definitions, Runs On Browser and desktop apps and the rest, as
 * definedTwice says why.
 */
export const SHARE_ACROSS_WORKERS_PROPERTY: INodeProperties = {
  displayName: 'Share Login Breaker Across Workers (RPA Redis)',
  name: SHARE_ACROSS_WORKERS,
  type: 'boolean',
  default: false,
  noDataExpression: true,
  description:
    'Whether the login breaker, the run lock and the record of a failed AI repair are kept in Redis, so that every n8n worker shares them. Turn it on when n8n runs in queue mode and the node has a Site Login or AI Repair, then attach an RPA Redis credential.',
  displayOptions: { show: { operation: [...RUNS_ON_OPERATIONS] }, hide: { runsOn: ['desktop'] } },
};

/**
 * Steps From → An Approved Bot hides what the node then fills in itself from the approved row (operations/approvedBot.ts):
 * Steps, Require Signed Steps (always on), its notice, Signature and Approved By, and Options → Name,
 * Expected Version and Allow Unsigned Writes (always off). The run reads none of them in that mode.
 */
const FROM_INPUT = { hide: { stepsFrom: ['approved'] } };
const fromApprovedBot = { show: { operation: ['runSteps'], stepsFrom: ['approved'] } };
/**
 * Signature and Approved By, on the node's Settings tab (isNodeSetting). n8n keeps a Settings tab field in the node's
 * parameters, and the run reads it there.
 */
const signedFields: INodeProperties[] = [
  {
    displayName: 'Signature',
    name: 'signature',
    type: 'string',
    default: '',
    description: 'The signature Sign Steps recorded, for example {{ $json.signature }}. A non-empty signature is always checked, even with Require Signed Steps off.',
    isNodeSetting: true,
    displayOptions: { ...runSteps, ...FROM_INPUT },
  },
  {
    displayName: 'Approved By',
    name: 'approvedBy',
    type: 'string',
    default: '',
    description: 'Who approved the steps, as Sign Steps recorded it, for example {{ $json.approvedBy }}',
    isNodeSetting: true,
    displayOptions: { ...runSteps, ...FROM_INPUT },
  },
];

/** Steps From and the two fields An Approved Bot shows. Typed, never an expression: item data never picks the bot. */
const stepsFromProperties: INodeProperties[] = [
  // The RPA Step Signing slot hides on it (Playwright.node.ts): two definitions, Runs On A Windows desktop app and the rest.
  ...definedTwice({
    displayName: 'Steps From',
    name: 'stepsFrom',
    type: 'options',
    noDataExpression: true,
    default: 'input',
    options: [
      {
        name: "This Node's Input",
        value: 'input',
        description: 'Steps, Signature and Approved By are set on this node, usually mapped from a node before it',
      },
      {
        name: 'An Approved Bot',
        value: 'approved',
        description: 'The node gets the newest approved version of the bot from the Approved Steps Workflow, and runs it only if its approval checks out',
      },
    ],
    description: 'Where the steps this node runs come from',
    displayOptions: runSteps,
  }, 'runsOn', ['desktop']),
  {
    displayName: 'Bot Name',
    name: 'botName',
    type: 'string',
    noDataExpression: true,
    required: true,
    default: '',
    placeholder: 'invoices-example',
    description: 'The name the bot was approved under. Type it in: an expression is refused.',
    displayOptions: fromApprovedBot,
  },
  {
    displayName: 'Approved Steps Workflow',
    name: 'approvedStepsWorkflow',
    // The same selector as Options → One-Time Code Workflow, read the same way (operations/codeWorkflow.ts literalWorkflowId).
    type: 'workflowSelector',
    noDataExpression: true,
    required: true,
    default: '',
    description:
      'The workflow RPA: Approved steps, which returns the newest approved version of a bot. The node calls it once per run, and its setting This workflow can be called by decides whether this workflow may. Must be set directly, not with an expression.',
    displayOptions: fromApprovedBot,
  },
];

/** Wait for a Free Machine when it is not set, and the most it may be, in seconds. */
export const WAIT_FOR_MACHINE_DEFAULT_S = 300;
export const WAIT_FOR_MACHINE_MAX_S = 3600;
/** One Session for All Items: the parameter's name (operations/runDesktopSteps.ts runDesktopSession). */
export const ONE_SESSION = 'oneSessionForAllItems';

/**
 * Desktop Connection and what Through RPA Control needs (operations/runStepsParams.ts readDesktopConnection). Direct is
 * the default, so a node saved before these fields runs on its RPA Desktop Runner as it did. Every field but the wait is
 * typed in, never an expression: the connection decides which credential slot shows, and item data never chooses the
 * machine a run goes to. A browser hides them all (a desktop run never reads them then).
 */
const desktopConnection = (show: Record<string, string[]> = {}): INodeProperties['displayOptions'] => ({ show: { operation: ['runSteps'], ...show }, hide: { runsOn: ['browser'] } });
export const desktopConnectionProperties: INodeProperties[] = [
  // The RPA Desktop Runner and RPA Control slots hide on it (Playwright.node.ts): two definitions, Runs On A Windows desktop
  // app and Browser and desktop apps.
  ...definedTwice({
    displayName: 'Desktop Connection',
    name: 'desktopConnection',
    type: 'options',
    noDataExpression: true,
    default: 'direct',
    options: [
      { name: 'Direct', value: 'direct', description: 'n8n connects to the desktop runner of one Windows machine, with the RPA Desktop Runner credential' },
      { name: 'Through RPA Control', value: 'control', description: 'The Windows machines connect to RPA Control, and n8n asks it for a free machine, with the RPA Control credential' },
    ],
    description: 'How desktop steps reach a Windows machine. Browser steps do not use it.',
    displayOptions: desktopConnection(),
  }, 'runsOn', ['desktop']),
  {
    displayName: 'Machine or Pool',
    name: 'controlTarget',
    type: 'options',
    noDataExpression: true,
    default: 'pool',
    options: [
      { name: 'A Pool', value: 'pool', description: 'The run takes any free machine of the pool' },
      { name: 'One Machine', value: 'machine', description: 'The run waits for this machine only' },
    ],
    description: 'Where the run may go: any machine of a pool, or one machine by its name',
    displayOptions: desktopConnection({ desktopConnection: ['control'] }),
  },
  {
    displayName: 'Pool Name',
    name: 'pool',
    type: 'string',
    noDataExpression: true,
    required: true,
    default: '',
    placeholder: 'erp',
    description: 'The pool as RPA Control names it. Type it in: an expression is refused.',
    displayOptions: desktopConnection({ desktopConnection: ['control'], controlTarget: ['pool'] }),
  },
  {
    displayName: 'Machine Name',
    name: 'machine',
    type: 'string',
    noDataExpression: true,
    required: true,
    default: '',
    placeholder: 'win-01',
    description: 'The machine as RPA Control names it. Type it in: an expression is refused.',
    displayOptions: desktopConnection({ desktopConnection: ['control'], controlTarget: ['machine'] }),
  },
  {
    displayName: 'Wait for a Free Machine (Seconds)',
    name: 'waitForMachine',
    type: 'number',
    default: WAIT_FOR_MACHINE_DEFAULT_S,
    typeOptions: { minValue: 0, maxValue: WAIT_FOR_MACHINE_MAX_S, numberPrecision: 0 },
    description: `How long the run waits when every machine it may use is busy. If none is free by then, nothing runs and the item fails with no_free_machine. The wait and the run together last at most 600 seconds, whatever this field says (it takes up to 3,600): the steps get Options → Max Seconds after the wait, or what is left of the 600 seconds when that is less. ${BURSTS_BELONG_IN_A_QUEUE}`,
    displayOptions: desktopConnection({ desktopConnection: ['control'] }),
  },
  {
    displayName: 'One Session for All Items',
    name: ONE_SESSION,
    type: 'boolean',
    noDataExpression: true,
    default: false,
    description:
      "Whether every input item runs in one session on one machine: one sign-in, one start of the app, then the steps once per item with that item's Variables. Only Options → Variables may differ between items. The session stops at the first failed item, and the items after it fail with not_started. Must be set directly, not with an expression.",
    displayOptions: desktopConnection(),
  },
];

/** Keep Queue Item Locked: the parameter's name (operations/runSteps.ts, queue-lease.ts). */
export const KEEP_QUEUE_ITEM_LOCKED = 'keepQueueItemLocked';
/** What Keep Queue Item Locked does, in the words the field and the docs use. */
export const KEEP_QUEUE_ITEM_LOCKED_DESCRIPTION =
  'Whether Run Steps keeps the claimed work queue item locked while it waits and runs, renewing a 2-minute lock every 40 seconds. If the n8n worker is lost, the item goes to review within about 2 minutes.';
/** What Keep Queue Item Locked needs, under the field. */
export const KEEP_QUEUE_ITEM_LOCKED_HINT =
  'Needs Item ID, Lock Token and an RPA Queue credential. Does not work with One Session for All Items.';

/**
 * Keep Queue Item Locked and the item it keeps locked (queue-lease.ts). Typed, never an expression: it decides whether
 * the RPA Queue slot shows on Run Steps (Playwright.node.ts), so two definitions, A Windows desktop app and the rest, as
 * definedTwice says why. On, it shows Item ID and Lock Token of the queue operations, with their names and defaults:
 * the same fields, a second definition each for Run Steps. They come after the queue operations' own, so that n8n's
 * workflow builders (the MCP's get_node_types) still read those first.
 */
export const keepQueueItemLockedProperties: INodeProperties[] = [
  ...definedTwice({
    displayName: 'Keep Queue Item Locked',
    name: KEEP_QUEUE_ITEM_LOCKED,
    type: 'boolean',
    noDataExpression: true,
    default: false,
    description: KEEP_QUEUE_ITEM_LOCKED_DESCRIPTION,
    hint: KEEP_QUEUE_ITEM_LOCKED_HINT,
    displayOptions: runSteps,
  }, 'runsOn', ['desktop']),
  ...queueProperties
    .filter((p) => p.name === 'queueItemId' || p.name === 'lockToken')
    .map((p): INodeProperties => ({ ...p, displayOptions: { show: { operation: ['runSteps'], [KEEP_QUEUE_ITEM_LOCKED]: [true] } } })),
];

export const runStepsProperties: INodeProperties[] = [
  ...desktopConnectionProperties,
  ...stepsFromProperties,
  {
    displayName: 'Steps (JSON)',
    name: 'steps',
    type: 'json',
    default: '',
    placeholder: STEPS_PLACEHOLDER,
    description:
      'A step document { name?, version?, startUrl?, steps: [...] } or a bare array of steps, as JSON text or an object. Map it from an item with an expression, for example {{ $json.steps }}. Empty means a first run, which needs AI Repair.',
    hint: 'Verbs and JSON shape: docs/reference/steps.md in the repository',
    displayOptions: { ...runSteps, ...FROM_INPUT },
  },
  {
    displayName: 'Start URL',
    name: 'startUrl',
    type: 'string',
    default: '',
    placeholder: 'https://example.com/account',
    description:
      "Browser steps only: where the run starts when the steps do not say, and the site it may visit. Required without a Site Login; with one, it must be one of the credential's Sites the Browser May Open.",
    // A desktop run never reads it (runDesktopSteps.ts), so hiding it, and n8n dropping its value, changes no run.
    displayOptions: { ...runSteps, hide: { runsOn: ['desktop'] } },
  },
  {
    displayName: 'Require Signed Steps',
    name: 'requireSignedSteps',
    type: 'boolean',
    default: true,
    noDataExpression: true,
    description: 'Whether the steps must carry a valid Signature and Approved By from Sign Steps. Must be set directly, not with an expression.',
    // The notice below reaches people only: n8n's workflow builders (the MCP's get_node_types) read this instead.
    builderHint: { propertyHint: SIGNED_STEPS_BUILDER_HINT },
    displayOptions: { ...runSteps, ...FROM_INPUT },
  },
  {
    displayName: UNSIGNED_NOTICE,
    name: 'unsignedNotice',
    type: 'notice',
    default: '',
    displayOptions: { show: { operation: ['runSteps'], requireSignedSteps: [false] }, ...FROM_INPUT },
  },
  ...signedFields,
  {
    displayName: 'AI Repair',
    name: 'aiRepair',
    type: 'boolean',
    default: false,
    description:
      'Whether a connected chat model repairs the run when the page no longer matches the steps. Repaired steps come out on the Repaired Steps output and never run until Sign Steps signs them.',
    displayOptions: runSteps,
  },
  {
    displayName: 'Goal',
    name: 'goal',
    type: 'string',
    typeOptions: { rows: 3 },
    default: '',
    placeholder: 'Read every invoice in the list. Invoice IDs look like INV-0417.',
    description: 'What the data is, in plain words. The chat model uses it when it repairs the steps or builds the first version.',
    displayOptions: { show: { operation: ['runSteps'], aiRepair: [true] } },
  },
  // Browser steps only: a desktop run never reads it (runDesktopSteps.ts), so hiding it, and n8n dropping its value, changes no run.
  expectedFileProperty(
    { show: { operation: ['runSteps'], aiRepair: [true] }, hide: { runsOn: ['desktop'] } },
    'Used when AI repair builds the first version of steps that download a file. Steps that already exist carry their own checks on the download step (check).',
  ),
];
