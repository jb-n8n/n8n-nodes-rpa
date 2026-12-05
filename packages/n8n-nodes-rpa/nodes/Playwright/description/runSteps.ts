import type { INodeProperties } from 'n8n-workflow';
import { RUNS_ON_DEFAULT, RUNS_ON_DEFAULT_V2, RUNS_ON_NAMES, RUNS_ON_OPERATIONS, SHARE_ACROSS_WORKERS, type RunsOn } from '../config.js';

const runSteps = { show: { operation: ['runSteps'] } };
/** displayOptions keys for a field that differs between the node's versions (n8n reads @version from the node's typeVersion). */
export const VERSION_1 = { '@version': [1] };
export const VERSION_2_ON = { '@version': [{ _cnd: { gte: 2 } }] };

type Show = NonNullable<NonNullable<INodeProperties['displayOptions']>['show']>;
/** Before version 2 and from it on: every version is in exactly one of the two. */
export const SPLIT_AT_VERSION_2: [Show, Show] = [{ '@version': [{ _cnd: { lt: 2 } }] }, { '@version': [{ _cnd: { gte: 2 } }] }];

/**
 * A field that a credential slot's displayOptions name, as two definitions that never show together (each adds one of
 * `apart` to the field's `show`, and together they show exactly where the field did). n8n's rule for which credentials a
 * node uses (getActiveCredentialTypes) fills in the default of a field defined once even where it does not show, but a
 * field defined more than once only where one of its definitions shows, as a run sees it; so with two definitions n8n's
 * rule for which credentials a node uses agrees with what the node reads, and merging them into one would undo that.
 */
export function definedTwice(field: INodeProperties, apart: [Show, Show]): INodeProperties[] {
  return apart.map((show) => ({ ...field, displayOptions: { ...field.displayOptions, show: { ...field.displayOptions?.show, ...show } } }));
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
 * also hides Start URL, which only browser steps read. The default shows everything, so a node saved before this field
 * keeps every credential and value it holds. Typed, never an expression: n8n reads it to decide which credentials to keep.
 * It only ever hides (n8n drops a hidden field's value), and only what a desktop run never reads.
 */
export const RUNS_ON_PROPERTY: INodeProperties = {
  displayName: 'Runs On',
  name: 'runsOn',
  type: 'options',
  noDataExpression: true,
  default: RUNS_ON_DEFAULT,
  options: (['browserAndDesktop', 'browser', 'desktop'] as RunsOn[]).map((value) => ({ name: RUNS_ON_NAMES[value], value })),
  description: 'This only chooses which credentials and fields the node asks for, and the steps themselves decide where they run',
  hint: 'Choosing A browser or A Windows desktop app removes a credential whose slot it hides',
  displayOptions: { show: { operation: [...RUNS_ON_OPERATIONS], ...VERSION_1 } },
};

/** Runs On in version 2: the same field, starting at A browser, so a new node shows the browser's slots only. */
export const RUNS_ON_PROPERTY_V2: INodeProperties = {
  ...RUNS_ON_PROPERTY,
  default: RUNS_ON_DEFAULT_V2,
  // Read first on a new node, before anything is chosen (W6-12): what the choice does, then what changing it costs.
  hint: 'The node shows only the credentials this choice uses. Changing it later removes a credential from a slot it hides',
  displayOptions: { show: { operation: [...RUNS_ON_OPERATIONS], ...VERSION_2_ON } },
};

/**
 * Version 2 only (Run Steps and Import Steps): whether the RPA Redis slot shows. Typed, never an expression: n8n reads it
 * to decide which credentials to keep. Off (the default) the node runs as a version 1 node without RPA Redis
 * (guard-store.ts redisAttached). A Windows desktop app hides it, as it hides RPA Redis.
 */
export const SHARE_ACROSS_WORKERS_PROPERTY: INodeProperties = {
  displayName: 'Share Login Breaker Across Workers (RPA Redis)',
  name: SHARE_ACROSS_WORKERS,
  type: 'boolean',
  default: false,
  noDataExpression: true,
  description:
    'Whether the login breaker, the run lock and the record of a failed AI repair are kept in Redis, so that every n8n worker shares them. Turn it on when n8n runs in queue mode and the node has a Site Login or AI Repair, then attach an RPA Redis credential.',
  displayOptions: { show: { operation: [...RUNS_ON_OPERATIONS], ...VERSION_2_ON }, hide: { runsOn: ['desktop'] } },
};

/**
 * The same switch in version 1: never shown, always on, so a version 1 node shows and keeps RPA Redis as it always did.
 * Without it n8n would read version 2's default (off) when it works out which credentials a version 1 node keeps
 * (getActiveCredentialTypes fills in the defaults of fields that are not shown, except for a name used twice).
 */
export const SHARE_ACROSS_WORKERS_V1_PROPERTY: INodeProperties = {
  displayName: SHARE_ACROSS_WORKERS_PROPERTY.displayName,
  name: SHARE_ACROSS_WORKERS,
  type: 'hidden',
  default: true,
  displayOptions: { show: { operation: [...RUNS_ON_OPERATIONS], ...VERSION_1 } },
};

/**
 * Signature and Approved By, as each version shows them: on the Parameters tab in version 1, on the node's Settings tab in
 * version 2 (isNodeSetting). Names and stored values are the same in both: n8n keeps a Settings tab field in the node's
 * parameters, and the run reads it as before.
 */
function signedFields(): INodeProperties[] {
  const fields: INodeProperties[] = [
    {
      displayName: 'Signature',
      name: 'signature',
      type: 'string',
      default: '',
      description: 'The signature Sign Steps recorded, for example {{ $json.signature }}. A non-empty signature is always checked, even with Require Signed Steps off.',
    },
    {
      displayName: 'Approved By',
      name: 'approvedBy',
      type: 'string',
      default: '',
      description: 'Who approved the steps, as Sign Steps recorded it, for example {{ $json.approvedBy }}',
    },
  ];
  return [
    ...fields.map((f) => ({ ...f, displayOptions: { show: { ...runSteps.show, ...VERSION_1 }, ...FROM_INPUT } })),
    ...fields.map((f) => ({ ...f, isNodeSetting: true, displayOptions: { show: { ...runSteps.show, ...VERSION_2_ON }, ...FROM_INPUT } })),
  ];
}

/**
 * Steps From → An Approved Bot hides what the node then fills in itself from the approved row (operations/approvedBot.ts):
 * Steps, Require Signed Steps (always on), its notice, Signature and Approved By (both versions), and Options → Name,
 * Expected Version and Allow Unsigned Writes (always off). The run reads none of them in that mode.
 */
const FROM_INPUT = { hide: { stepsFrom: ['approved'] } };
const fromApprovedBot = { show: { operation: ['runSteps'], stepsFrom: ['approved'] } };
/** Steps From and the two fields An Approved Bot shows. Typed, never an expression: item data never picks the bot. */
const stepsFromProperties: INodeProperties[] = [
  // The RPA Step Signing slot hides on it (Playwright.node.ts).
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
  }, SPLIT_AT_VERSION_2),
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
  // The RPA Desktop Runner and RPA Control slots hide on it (Playwright.node.ts).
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
  }, SPLIT_AT_VERSION_2),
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
    description:
      'How long the run waits when every machine it may use is busy. If none is free by then, nothing runs and the item fails with no_free_machine. The wait and the run together last at most 600 seconds, whatever this field says (it takes up to 3,600): the steps get Options → Max Seconds after the wait, or what is left of the 600 seconds when that is less.',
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
  ...signedFields(),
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
