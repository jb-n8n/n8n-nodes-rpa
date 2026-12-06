import type { INodeProperties } from 'n8n-workflow';
import { MAX_SECONDS } from '../config.js';
import { DEFAULT_FILE_TYPES, FILE_TYPES } from './download.js';
import { locatorProperty } from './locator.js';
import { BURSTS_BELONG_IN_A_QUEUE } from './queues.js';

/** Quick operations, in menu order. */
export const QUICK_OPERATIONS: string[] = [
  'screenshot',
  'getPage',
  'pdf',
  'extract',
  'fillForm',
  'download',
];
/** Every operation that opens a browser: all but Sign Steps ("all browser ops"), Import Steps included. */
export const BROWSER_OPERATIONS: string[] = [...QUICK_OPERATIONS, 'runSteps', 'importSteps'];
/** Every operation ("all operations": Max Items). */
export const ALL_OPERATIONS: string[] = [...BROWSER_OPERATIONS, 'signSteps'];
/**
 * Options → Wait for a Free Browser Session when it is not set, and the most it may be, in seconds. Run Steps and the
 * quick operations only: Import Steps, where a person waits at a form, keeps the engine's 60 s (SESSION_WAIT_MS).
 */
export const WAIT_FOR_SESSION_DEFAULT_S = 300;
export const WAIT_FOR_SESSION_MAX_S = 600;

/** Options only quick operations have. */
export const QUICK_OPTIONS: INodeProperties[] = [
  {
    displayName: 'Wait Until',
    name: 'waitUntil',
    type: 'options',
    default: 'load',
    options: [
      { name: 'Load', value: 'load', description: 'The page, its styles and images have loaded' },
      { name: 'DOM Content Loaded', value: 'domcontentloaded', description: 'The HTML is parsed; images may still be loading' },
      { name: 'Network Idle', value: 'networkidle', description: 'No network requests for 500 ms. Can hang on pages that poll.' },
    ],
    description: 'When the page counts as opened',
    displayOptions: { show: { '/operation': QUICK_OPERATIONS } },
  },
  locatorProperty({
    name: 'waitFor',
    displayName: 'Wait for Element',
    description: 'An element to wait for (visible) before acting',
    show: { '/operation': QUICK_OPERATIONS },
  }),
  {
    displayName: 'Put Output in Field',
    name: 'screenshotProperty',
    type: 'string',
    default: 'screenshot',
    description: 'Name of the binary field that receives the PNG',
    displayOptions: { show: { '/operation': ['screenshot'] } },
  },
  {
    displayName: 'Print Background',
    name: 'printBackground',
    type: 'boolean',
    default: false,
    description: 'Whether to print background colours and images',
    displayOptions: { show: { '/operation': ['pdf'] } },
  },
  {
    displayName: 'Put Output in Field',
    name: 'pdfProperty',
    type: 'string',
    default: 'pdf',
    description: 'Name of the binary field that receives the PDF',
    displayOptions: { show: { '/operation': ['pdf'] } },
  },
  {
    displayName: 'Output',
    name: 'outputMode',
    type: 'options',
    default: 'rowPerItem',
    options: [
      { name: 'One Item per Row', value: 'rowPerItem', description: 'Each row becomes its own item, with the page facts under _meta' },
      { name: 'All Rows in One Item', value: 'allInOne', description: 'One item with a rows list, rowCount and confirmed' },
    ],
    description: 'How the rows come out of the node',
    displayOptions: { show: { '/operation': ['extract'] } },
  },
  locatorProperty({
    name: 'nextPage',
    displayName: 'Next Page',
    description: 'The link or button that opens the next page of results. Leave empty to read the first page only.',
    show: { '/operation': ['extract'] },
  }),
  {
    displayName: 'Max Pages',
    name: 'maxPages',
    type: 'number',
    default: 10,
    typeOptions: { minValue: 1, maxValue: 100 },
    description: 'The most pages to read when Next Page is set. If a next page is still there after this many, the run fails as incomplete.',
    displayOptions: { show: { '/operation': ['extract'] } },
  },
  {
    displayName: 'Allowed File Types',
    name: 'allowedFileTypes',
    type: 'multiOptions',
    default: DEFAULT_FILE_TYPES,
    options: FILE_TYPES.map((t) => ({ name: t.name, value: t.value })),
    description: 'The file types the download may be, checked by the file contents. Files are never unpacked: a ZIP stays one file.',
    displayOptions: { show: { '/operation': ['download'] } },
  },
  {
    displayName: 'Max File Size',
    name: 'maxFileSizeMb',
    type: 'number',
    default: 50,
    typeOptions: { minValue: 0.01, maxValue: 200, numberPrecision: 2 },
    description: 'In MB (1 MB = 1,048,576 bytes), at most 200. A larger file fails the run as incomplete.',
    displayOptions: { show: { '/operation': ['download'] } },
  },
  {
    displayName: 'Put Output in Field',
    name: 'fileProperty',
    type: 'string',
    default: 'file',
    description: 'Name of the binary field that receives the downloaded file',
    displayOptions: { show: { '/operation': ['download'] } },
  },
];

const only = (operations: string[]) => ({ show: { '/operation': operations } });
const withAiRepair = { show: { '/operation': ['runSteps'], '/aiRepair': [true] } };
const LITERAL = 'Must be set directly, not with an expression.';

/**
 * The hide rule of the options a node does not offer when Runs On is A Windows desktop app, because nothing it does then
 * reads them: a desktop Run Steps run never reads them or refuses them (operations/runDesktopSteps.ts), and neither opens
 * a browser (the RPA Browser and RPA Site Login slots are hidden). On Import Steps, which shares Runs On, it hides only
 * Viewport, Login Breaker Reset Key and Debug Trace: with no browser and no Site Login it never adopts nor tries a step
 * list, and it writes none of them into the workflow file. Also Allow These Sites, Allow Private Network, One-Time Code
 * Workflow and Code Timeout hide on Run Steps only (notOnDesktop): a desktop import still writes them into the
 * workflow file's browser Run steps. Browser and desktop apps, A browser and a Runs On set by an expression show
 * everything, as do the quick operations, which have no Runs On. n8n leaves out the value of a hidden option, also
 * before a run.
 */
const NOT_ON_DESKTOP = { '/runsOn': ['desktop'] };
/**
 * An option that a desktop Run Steps node does not offer and Import Steps offers whatever its Runs On, as two entries of
 * the same name: one for Run Steps (and the quick operations it applies to) with NOT_ON_DESKTOP, and one for Import
 * Steps as before. One entry cannot say both: n8n hides an entry when any one of its hide rules matches. The two never
 * show together, and n8n reads every entry of a name and keeps the value of the one it shows.
 */
function notOnDesktop(entry: INodeProperties): INodeProperties[] {
  const show = entry.displayOptions?.show ?? {};
  const operations = (show['/operation'] ?? []) as string[];
  return [
    { ...entry, displayOptions: { show: { ...show, '/operation': operations.filter((o) => o !== 'importSteps') }, hide: NOT_ON_DESKTOP } },
    { ...entry, displayOptions: { show: { ...show, '/operation': ['importSteps'] } } },
  ];
}
/**
 * The hide rule of Name, Expected Version and Allow Unsigned Writes on Run Steps with Steps From → An Approved Bot: the
 * node then takes the name from Bot Name and the version from the approved row, and never allows unsigned writes.
 */
const WITH_APPROVED_BOT = { '/stepsFrom': ['approved'] };

/** The ID Pattern description text. */
export const ID_PATTERN_OPTION: INodeProperties = {
  displayName: 'ID Pattern (Regex)',
  name: 'idPattern',
  type: 'string',
  default: '',
  placeholder: 'INV-\\d{4}',
  description:
    'Optional. A regular expression that matches the ID every record has, such as INV-\\d{4} for INV-0417. When set, the node keeps only rows whose ID matches, and removes duplicates by ID. To check the count against a total the page states, set Stated Total Pattern. Leave empty to return everything found. Required for AI repair.',
  hint: 'Not sure? Paste one real ID into regex101.com and describe its shape: digits \\d, letters [A-Z], repeats {4}.',
  displayOptions: { ...only(['extract', 'runSteps']), hide: NOT_ON_DESKTOP },
};

/** The Options entries in display order. Each entry lists the operations it applies to. */
export const OPTION_ENTRIES: INodeProperties[] = [
  ...QUICK_OPTIONS,
  {
    displayName: 'Timeout (Seconds)',
    name: 'timeout',
    type: 'number',
    default: 30,
    typeOptions: { minValue: 1, maxValue: 300 },
    description: 'How long each step may wait for its page or element',
    displayOptions: only(BROWSER_OPERATIONS),
  },
  {
    displayName: 'Max Seconds',
    name: 'maxSeconds',
    type: 'number',
    default: 180,
    typeOptions: { minValue: 10, maxValue: MAX_SECONDS },
    // Import Steps' notice (IMPORT_NOTICE) says that an import takes about twice this per step list.
    description: 'One deadline for the whole run, AI repair and proof included',
    displayOptions: only(BROWSER_OPERATIONS),
  },
  {
    displayName: 'Wait for a Free Browser Session (Seconds)',
    name: 'waitForSession',
    type: 'number',
    default: WAIT_FOR_SESSION_DEFAULT_S,
    typeOptions: { minValue: 0, maxValue: WAIT_FOR_SESSION_MAX_S, numberPrecision: 0 },
    description: `How long the run waits when every session of the browser service is in use, at most 600 seconds. 0 means one try and no waiting. If none is free by then, nothing runs and the item fails with no_free_session. Max Seconds starts once the run has a session. ${BURSTS_BELONG_IN_A_QUEUE}`,
    // Browser runs only: desktop steps wait for a machine instead (Wait for a Free Machine).
    displayOptions: { show: { '/operation': [...QUICK_OPERATIONS, 'runSteps'] }, hide: { '/runsOn': ['desktop'] } },
  },
  {
    displayName: 'Viewport',
    name: 'viewport',
    type: 'fixedCollection',
    default: { size: { width: 1280, height: 800 } },
    description: 'Browser window size in pixels',
    options: [
      {
        name: 'size',
        displayName: 'Size',
        values: [
          { displayName: 'Width', name: 'width', type: 'number', default: 1280, typeOptions: { minValue: 320, maxValue: 3840 } },
          { displayName: 'Height', name: 'height', type: 'number', default: 800, typeOptions: { minValue: 240, maxValue: 2160 } },
        ],
      },
    ],
    displayOptions: { ...only(BROWSER_OPERATIONS), hide: NOT_ON_DESKTOP },
  },
  ...notOnDesktop({
    displayName: 'Also Allow These Sites',
    name: 'allowedHosts',
    type: 'string',
    default: '',
    placeholder: 'cdn.example.com, images.example.com',
    description:
      'Extra sites the browser may open or load files from, separated by commas. Exact hosts only, no wildcards. Leave empty when a Site Login is attached: the credential sets the allowed sites.',
    displayOptions: only(BROWSER_OPERATIONS),
  }),
  ...notOnDesktop({
    displayName: 'Allow Private Network',
    name: 'allowPrivateNetwork',
    type: 'boolean',
    default: false,
    noDataExpression: true,
    description: `Whether the allowed sites may be on a private network address, such as 10.x, 192.168.x or localhost. ${LITERAL}`,
    displayOptions: only(BROWSER_OPERATIONS),
  }),
  ID_PATTERN_OPTION,
  {
    displayName: 'Stated Total Pattern (Regex)',
    name: 'totalPattern',
    type: 'string',
    default: '',
    placeholder: '(\\d+) results',
    description: 'A regular expression whose first group is the total the page states, such as (\\d+) results. The row count must equal it; confirmed is true only then.',
    displayOptions: { ...only(['extract', 'runSteps']), hide: NOT_ON_DESKTOP },
  },
  {
    displayName: 'Required Fields',
    name: 'requiredFields',
    type: 'string',
    default: '',
    placeholder: 'title, date',
    description: 'Comma-separated row fields that must not be empty. A row missing one fails the run.',
    displayOptions: { show: { '/operation': ['extract', 'runSteps'] }, hide: { '/shape': ['table'], ...NOT_ON_DESKTOP } },
  },
  {
    displayName: 'Text That Means No Results (Regex)',
    name: 'emptyPattern',
    type: 'string',
    default: '',
    placeholder: 'No results found',
    description: 'Lets a run with no rows succeed, but only when the page shows text matching this (case-insensitive). Leave empty to treat zero rows as a failure.',
    displayOptions: { ...only(['extract', 'runSteps']), hide: NOT_ON_DESKTOP },
  },
  {
    displayName: 'Variables',
    name: 'variables',
    type: 'fixedCollection',
    typeOptions: { multipleValues: true },
    default: {},
    placeholder: 'Add Variable',
    description:
      'Values for {{var.name}} in the steps. In Run Steps, a password or another secret goes in an RPA Secret Variables credential instead: a value here is masked only where a secret fill or a desktop step types it.',
    hint: 'Not n8n expressions; {{var.name}} is replaced inside steps.',
    options: [
      {
        name: 'values',
        displayName: 'Variable',
        values: [
          { displayName: 'Name', name: 'name', type: 'string', default: '', placeholder: 'from' },
          { displayName: 'Value', name: 'value', type: 'string', default: '' },
        ],
      },
    ],
    displayOptions: only(['runSteps', 'importSteps']),
  },
  {
    displayName: 'Name',
    name: 'name',
    type: 'string',
    default: '',
    placeholder: 'invoices-example',
    description: 'Names the step list. Required for a first run (empty steps with AI Repair on). With signed steps, it must equal the signed name.',
    displayOptions: { ...only(['runSteps']), hide: WITH_APPROVED_BOT },
  },
  {
    displayName: 'Expected Version',
    name: 'expectedVersion',
    type: 'string',
    default: '',
    placeholder: '3',
    description: 'With signed steps, the signed version must equal this whole number. Map it from the newest active row, so an edited version column fails.',
    displayOptions: { ...only(['runSteps']), hide: WITH_APPROVED_BOT },
  },
  {
    displayName: 'Allow Unsigned Writes',
    name: 'allowUnsignedWrites',
    type: 'boolean',
    default: false,
    noDataExpression: true,
    description: `Whether unsigned steps may sign in, submit a form or download through a form. With this on, whoever can set the steps drives the Site Login and, on a login page that copies typed values into the page, can read its password out through step outcomes. Turn it on only when everyone who can set the steps is trusted with that credential. ${LITERAL}`,
    builderHint: { propertyHint: 'Keep it off. A coding agent never turns it on: a person approves every version of the steps instead.' },
    displayOptions: { ...only(['runSteps']), hide: WITH_APPROVED_BOT },
  },
  {
    displayName: 'Deliver Unconfirmed Rows',
    name: 'deliverUnconfirmed',
    type: 'boolean',
    default: false,
    noDataExpression: true,
    description: `Whether rows read during AI repair go to Data even when the proof in a fresh browser did not pass. ${LITERAL}`,
    displayOptions: { ...withAiRepair, hide: NOT_ON_DESKTOP },
  },
  {
    displayName: 'Max Agent Actions',
    name: 'maxActions',
    type: 'number',
    default: 40,
    typeOptions: { minValue: 1, maxValue: 200 },
    description: 'Most browser actions the chat model may take while repairing',
    displayOptions: withAiRepair,
  },
  {
    displayName: 'Max LLM Tokens',
    name: 'maxTokens',
    type: 'number',
    default: 200000,
    typeOptions: { minValue: 1000, maxValue: 1000000 },
    description: 'Most chat model tokens one run may use',
    displayOptions: withAiRepair,
  },
  {
    displayName: 'Show the Model Screenshots',
    name: 'showModelScreenshots',
    type: 'boolean',
    // Off unless someone turns it on: a node that never added this option sends no screenshot (runStepsParams.ts).
    default: false,
    noDataExpression: true,
    description: `Whether AI repair of desktop steps also shows the chat model screenshots of the app's windows, with a number on each control. Before a screenshot leaves the runner, black boxes cover password fields, the fields the run typed into and every control showing a value the run masks. Off, the model reads the text view of the controls only. A screenshot goes only when the approval (Pictures) and the instance policy allow it too. Browser steps never send screenshots. ${LITERAL}`,
    displayOptions: { show: { '/operation': ['runSteps'], '/aiRepair': [true] }, hide: { '/runsOn': ['browser'] } },
  },
  {
    displayName: 'AI Repair Reset Key',
    name: 'repairResetKey',
    type: 'string',
    default: '',
    noDataExpression: true,
    description:
      "A repair that failed does not try again for the same steps and Goal, so that each run does not pay for it. To let it try again, change this value (for example to today's date). A new approved version of the steps, or a new Goal, tries again by itself (a Goal that is an expression counts by the expression as written, not by its value each run). Type it, not an expression.",
    displayOptions: withAiRepair,
  },
  ...notOnDesktop({
    displayName: 'One-Time Code Workflow',
    name: 'codeWorkflowId',
    // n8n's workflow selector (as its Execute Workflow node), by list or by ID. A plain ID saved before arrives as text.
    type: 'workflowSelector',
    default: '',
    // A literal: the steps run whichever workflow it names (operations/runSteps.ts codeWorkflowOptions).
    noDataExpression: true,
    description:
      'The workflow that returns the sign-in\'s one-time code when the sign-in takes it from a workflow ("source": "workflow"). It starts with an Execute Workflow Trigger, gets requestedAt and returns one item whose code field holds 6 to 10 digits; publish it first. In Import Steps, a recorded sign-in then takes its code from it (a step document sets "source" itself); give Run Steps the same workflow. Must be set directly, not with an expression.',
    displayOptions: only(['runSteps', 'importSteps']),
  }),
  ...notOnDesktop({
    displayName: 'Code Timeout (Seconds)',
    name: 'codeTimeout',
    type: 'number',
    default: 120,
    typeOptions: { minValue: 1, maxValue: 300 },
    description: 'How long the sign-in waits for the One-Time Code Workflow. Max Seconds still bounds the whole run.',
    displayOptions: only(['runSteps', 'importSteps']),
  }),
  {
    displayName: 'Approved Steps Workflow',
    name: 'approvedStepsWorkflowId',
    // The same selector as One-Time Code Workflow: a workflow this node hands on, here to the workflow it writes.
    type: 'workflowSelector',
    default: '',
    // A literal: the workflow Import Steps writes calls whichever workflow it names (import/workflow.ts).
    noDataExpression: true,
    description:
      'The workflow RPA: Approved steps, which returns the approved version of a bot. The workflow Import Steps writes calls it to get the steps it runs, instead of reading the steps table itself, so that it can run in another project than the approvals. The setup command sets it. Empty: the written workflow names it on each node that calls it, to be picked there. Must be set directly, not with an expression.',
    displayOptions: only(['importSteps']),
  },
  {
    displayName: 'Version',
    name: 'version',
    type: 'number',
    default: 1,
    typeOptions: { minValue: 1, numberPrecision: 0 },
    description:
      'The version the imported steps get. 1 for a new bot. To change an approved bot, give one more than the highest version any row of its name has in the steps table (active, rejected or superseded), so the new steps are a new version under the same name and no two rows share a name and version: the import form does this. A version in a step document is never used.',
    displayOptions: only(['importSteps']),
  },
  {
    displayName: 'Try Only',
    name: 'tryOnly',
    type: 'boolean',
    default: false,
    noDataExpression: true,
    description: `Whether to only try a browser step document, for coding agents (the workflow RPA: Coding agent access): the steps up to the first one a try may not run (a submit, a download through a form, a secret fill, a password change) run once, with every write blocked and AI Repair off, and nothing goes to Repaired Steps or to approval. Allow Private Network applies as set on this node, and only to the Site Login's sites or Also Allow These Sites, never to a start URL alone. Debug Trace applies as set on this node. Data gets what happened to each step, the steps not tried and why, the requests the steps would send, the files they downloaded (names and sizes), on a mismatch the controls the page offers, and the Site Login changes the steps need. With no step document it runs nothing and says which credentials and options this node has. ${LITERAL}`,
    displayOptions: only(['importSteps']),
  },
  {
    displayName: 'Sign-Ins Per Hour',
    name: 'signInsPerHour',
    type: 'number',
    default: 10,
    typeOptions: { minValue: 0, numberPrecision: 0 },
    noDataExpression: true,
    description: `With a Site Login, the most sign-ins of one account in an hour, successful ones included: a try that reaches the sign-in counts one, an import two (its run and its replay). One more is refused before any sign-in. 0: no limit. Not added: 10 with Try Only, otherwise no limit. ${LITERAL}`,
    displayOptions: only(['importSteps']),
  },
  {
    displayName: 'Approved Before Hand-Over',
    name: 'approvedBeforeHandOver',
    type: 'boolean',
    default: false,
    description:
      'Whether this workflow approves the imported steps before it hands the workflow file over, as the import form does. When on, the notes in the workflow file do not ask to import and approve the steps.',
    displayOptions: only(['importSteps']),
  },
  {
    displayName: 'Import Form Name',
    name: 'importFormName',
    type: 'string',
    default: '',
    description:
      'The name of the workflow whose form imports and approves these steps. The notes in the workflow file send the reader there to change the steps or sign them again. Empty: RPA: Import and approve a bot. The import form sets it.',
    displayOptions: only(['importSteps']),
  },
  {
    displayName: 'Import Form Address',
    name: 'importFormAddress',
    type: 'string',
    default: '',
    description: "The address of that form (http or https), shown beside its name in the workflow file's notes. Empty: no address. The import form sets it.",
    displayOptions: only(['importSteps']),
  },
  {
    displayName: 'Hand Over a Place for Accounts',
    name: 'handOverAccounts',
    type: 'boolean',
    default: false,
    description:
      "Whether the workflow file reads the accounts of a bot that signs in to one Site Login with many accounts: a Get accounts node (a Data Table read, off until you pick the table) before each browser Run Steps, and a password change's new password from each account's item. A Site Login's own import form sets it.",
    displayOptions: only(['importSteps']),
  },
  {
    displayName: 'Pool Name for the Workflow File',
    name: 'handOverPool',
    type: 'string',
    default: '',
    noDataExpression: true,
    placeholder: 'erp',
    description:
      'With RPA Control (only passed on to the workflow file) picked: the pool, as RPA Control names it, that the desktop Run Steps of the workflow file go to. Empty: they go Through RPA Control with Pool Name left for you to fill in. The setup command sets it with --control-pool.',
    displayOptions: only(['importSteps']),
  },
  {
    displayName: 'Login Breaker Reset Key',
    name: 'breakerResetKey',
    type: 'string',
    default: '',
    noDataExpression: true,
    description:
      "With a Site Login, a failed login stops further logins until its username, password or TOTP Secret is changed, which gets one try. If the login was right, or the account is unlocked now, change this value (for example to today's date) to allow the next login. Type it, not an expression: a login that fails stays blocked for the rest of the execution.",
    displayOptions: { ...only(['runSteps', 'importSteps']), hide: NOT_ON_DESKTOP },
  },
  {
    displayName: 'Debug Trace',
    name: 'saveTrace',
    type: 'options',
    default: 'onFailure',
    options: [
      { name: 'On Failure', value: 'onFailure' },
      { name: 'Always', value: 'always' },
      { name: 'Never', value: 'never' },
    ],
    description: 'When to attach a scrubbed browser trace as binary "trace"',
    displayOptions: { ...only(BROWSER_OPERATIONS), hide: NOT_ON_DESKTOP },
  },
  {
    displayName: 'Max Items',
    name: 'maxItems',
    type: 'number',
    default: 100,
    typeOptions: { minValue: 1 },
    description: 'More input items than this fail the execution before any run',
    displayOptions: only(ALL_OPERATIONS),
  },
];

export const optionsProperty: INodeProperties = {
  displayName: 'Options',
  name: 'options',
  type: 'collection',
  placeholder: 'Add Option',
  default: {},
  options: OPTION_ENTRIES,
  displayOptions: { show: { operation: ALL_OPERATIONS } },
};
