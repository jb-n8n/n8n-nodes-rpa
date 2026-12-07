// `npx n8n-nodes-rpa workflow new --pattern <name> --bot <name>`: a ready-to-fill bot workflow, as Workflow SDK code for
// the n8n MCP's create_workflow_from_code (the default) or as JSON for n8n's import, with what is left to fill
// (data.fill). Offline: the patterns are the repository's own files (template-src/patterns/<name>/), bundled into
// dist/setup.mjs when it is built (Vite's ?raw import). Their JSON was built from the code with @n8n/workflow-sdk
// (scripts/build-patterns.mjs), which the command itself never runs. Every pattern runs only approved steps: no Sign
// Steps node, no approver, Run steps with Steps From set to An Approved Bot (it gets the bot's approved version from RPA:
// Approved steps itself and checks its approval), and every setting that must be typed at its default. Credentials are
// placeholders, bound by id: the MCP otherwise picks the first credential of each type.
import manyLoginsCode from '../template-src/patterns/many-logins-code-export/workflow.js?raw';
import manyLoginsJson from '../template-src/patterns/many-logins-code-export/workflow.json?raw';
import oneBotCode from '../template-src/patterns/one-bot-schedule/workflow.js?raw';
import oneBotJson from '../template-src/patterns/one-bot-schedule/workflow.json?raw';
import desktopCode from '../template-src/patterns/desktop-bot/workflow.js?raw';
import desktopJson from '../template-src/patterns/desktop-bot/workflow.json?raw';
import repairCode from '../template-src/patterns/bot-with-repair/workflow.js?raw';
import repairJson from '../template-src/patterns/bot-with-repair/workflow.json?raw';
import desktopRepairCode from '../template-src/patterns/desktop-bot-with-repair/workflow.js?raw';
import desktopRepairJson from '../template-src/patterns/desktop-bot-with-repair/workflow.json?raw';
import queueAddCode from '../template-src/patterns/queue-add-items/workflow.js?raw';
import queueAddJson from '../template-src/patterns/queue-add-items/workflow.json?raw';
import queueWorkCode from '../template-src/patterns/queue-work-items/workflow.js?raw';
import queueWorkJson from '../template-src/patterns/queue-work-items/workflow.json?raw';
import queueWorkBrowserCode from '../template-src/patterns/queue-work-items-browser/workflow.js?raw';
import queueWorkBrowserJson from '../template-src/patterns/queue-work-items-browser/workflow.json?raw';
import queueSubmitCode from '../template-src/patterns/queue-submit-and-status/workflow.js?raw';
import queueSubmitJson from '../template-src/patterns/queue-submit-and-status/workflow.json?raw';
import { readArgs, usageAnswer, writeNewFile } from './command.mjs';
import { usageError, type Outcome } from './envelope.mjs';
import { WORKFLOW_NEW_USAGE } from './options.mjs';
import { PAYLOAD_HINT } from '../nodes/Playwright/description/queues.js';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';

const COMMAND = 'workflow new';

/** The bot's name in a pattern's files, until `workflow new` writes the one it is given. */
export const BOT_TOKEN = '__BOT_NAME__';
/**
 * A bot's name: the Name its steps were imported under. Letters and digits of any script, spaces and `_ . -`, starting and
 * ending with a letter or a digit, at most 95 characters. It goes into the code and the JSON written with JSON.stringify,
 * and into an n8n parameter as it is, where no character it allows can start an expression.
 */
export const BOT_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N} _.-]{0,93}[\p{L}\p{N}])?$/u;

/** One thing left to fill in a pattern: the node, the field (a path in its parameters, or credentials.<type>), and why. */
export interface Fill {
  node: string;
  field: string;
  why: string;
  /** Who fills it: the agent (through the MCP), or the person, whom the agent asks. */
  decidedBy: 'agent' | 'person';
}
export interface Pattern {
  name: string;
  summary: string;
  code: string;
  json: string;
  fill: readonly Fill[];
}

const bindById = (type: string, what: string): string =>
  `${what} Bind it by its id: list_credentials({ type: '${type}' }), then newCredential('<its name>', '<its id>'). With several, ask the person which; never leave it to the MCP, which picks the first of the type.`;
const SCHEDULE: Fill = { node: 'On a schedule', field: 'rule', why: 'When the bot runs: every day at 6:00 as it comes. Set the time the person asked for.', decidedBy: 'agent' };
const BROWSER: Fill = { node: 'Run steps', field: 'credentials.playwrightBrowserApi', why: bindById('playwrightBrowserApi', 'The RPA Browser: the browser service the bot runs on.'), decidedBy: 'agent' };
const siteLogin = (extra = ''): Fill => ({
  node: 'Run steps',
  field: 'credentials.playwrightSiteLoginApi',
  why: bindById('playwrightSiteLoginApi', `The RPA Site Login the bot was approved with: the signature binds its id, so another one fails script_untrusted.${extra}`),
  decidedBy: 'agent',
});
const DESKTOP_RUNNER: Fill = { node: 'Run steps', field: 'credentials.rpaDesktopRunnerApi', why: bindById('rpaDesktopRunnerApi', 'The RPA Desktop Runner of the Windows machine the bot runs on.'), decidedBy: 'agent' };
const DESKTOP_VARIABLES: Fill = {
  node: 'Run steps',
  field: 'options.variables',
  why: 'One variable per {{var.name}} the steps use, with its value or an expression that reads the item. Never a secret: a secret goes in an RPA Secret Variables credential that the person makes, bound on Run steps by its id (rpaSecretVariablesApi).',
  decidedBy: 'agent',
};
/** The Goal and the chat model of a pattern that repairs itself. */
const GOAL: Fill = { node: 'Run steps', field: 'goal', why: 'What the bot is for, in plain words: the chat model reads it when it repairs the steps.', decidedBy: 'agent' };
const CHAT_MODEL: Fill = {
  node: 'Chat model',
  field: 'credentials.anthropicApi',
  why: bindById('anthropicApi', 'The model provider\'s credential. For another provider, put its chat model node in place of Chat model.'),
  decidedBy: 'agent',
};
const VERIFY: Fill = {
  node: 'Run steps',
  field: 'credentials.rpaStepVerifyApi',
  why: bindById('rpaStepVerifyApi', 'The RPA Step Verification the setup command made: Run Steps checks the approval with its public keys. Never bind RPA Step Signing here: a workflow that runs a bot checks its approval and cannot make one.'),
  decidedBy: 'agent',
};

/** For a pattern that leaves the One-Time Code Workflow out of Options: an agent adds it when the site sends a code. */
/**
 * RPA: Approve by email and RPA: One-time sign-in code with the approvals in a project of their own (setup --profile
 * enterprise): the agent's n8n user does not see them, and n8n lets no workflow of another project call them as they
 * ship, so a person wires them into a bot.
 */
const APPROVALS_ELSEWHERE = 'With the approvals in a project of their own (setup --profile enterprise), you do not see it and a bot of yours may not call it: leave this to the person, who wires it into the bot.';

const CODE_WORKFLOW: Fill = {
  node: 'Run steps',
  field: 'options.codeWorkflowId',
  why: `Only when the site sends a one-time code at sign-in (by email, or one a person types) and the RPA Site Login has no TOTP Secret: add Options → One-Time Code Workflow, ${SHIPPED_WORKFLOWS.oneTimeCode.name}, which the person imports, sets up and publishes: its id from search_workflows, as { __rl: true, mode: 'id', value: '<its id>' }. Typed, never an expression. Without it, a sign-in that asks for a code cannot finish. Leave it out otherwise. ${APPROVALS_ELSEWHERE}`,
  decidedBy: 'agent',
};

/**
 * RPA: Approved steps where a pattern calls it: Run steps' Approved Steps Workflow (Steps From → An Approved Bot: the
 * node asks it for the bot's approved version itself), and Get pending's Workflow (want pending). The bot never reads
 * playwright_steps itself, which may be in another project.
 */
const approvedSteps = (node: 'Run steps' | 'Get pending'): Fill => ({
  node,
  field: node === 'Run steps' ? 'approvedStepsWorkflow' : 'workflowId',
  why: `${SHIPPED_WORKFLOWS.approvedSteps.name}, which the setup command made and published: its id from the entry's doctor (the item ${SHIPPED_WORKFLOWS.approvedSteps.name}, its id), as { __rl: true, mode: 'id', value: '<its id>' }. search_workflows lists it only when your n8n user may open its project, which it should not. ${node === 'Run steps'
    ? 'Typed, never an expression. Leave Steps From on An Approved Bot and Bot Name, typed, as they are: never map Steps, Signature or Approved By from a read of playwright_steps instead.'
    : 'Never replace this node with a read of playwright_steps.'}`,
  decidedBy: 'agent',
});

/** The work queue both queue patterns use: the same name on each. */
const QUEUE = (other: string, node = 'Add queue items'): Fill => ({
  node,
  field: 'queue',
  why: `The work queue's name in RPA Queue, the same as on the bot's ${other} workflow: 1 to 63 letters, digits, dots, underscores or hyphens. The person names it; the RPA Queue credential's client key must name it too.`,
  decidedBy: 'person',
});
/**
 * The RPA Queue credential of a queue pattern: what the RPA Queue Trigger and the work queue nodes read. npx n8n-nodes-rpa setup --queue makes it.
 */
const QUEUE_CREDENTIAL = (node: string, what: string): Fill => ({ node, field: 'credentials.rpaQueueApi', why: bindById('rpaQueueApi', what), decidedBy: 'agent' });
/** What every queue pattern's Items at Once is: the trigger's most, so that the queue's limit on runs at once decides. */
const ITEMS_AT_ONCE_WHY = 'How many items of the queue this workflow works at the same time at most: 100 as it comes, the most there is, so the queue\'s limit on runs at once decides (set when the queue was made, changed with control feeds set).';
/** The nodes of a queue worker pattern that use the RPA Queue credential, besides the trigger. */
const QUEUE_NODES = 'Run steps (for Keep Queue Item Locked), Defer a minute or two, Complete done, Complete business failure and Complete system failure';
/** What a queue worker pattern does with a run refused for lack of capacity, said once for both. */
const QUEUE_DEFERS =
  'A run refused because no free machine or browser session took it defers the item for a minute or two with its attempt, so a short lack of capacity never fails it; '
  + 'after 30 deferrals (MAX_DEFERRALS in the code, Send to Review After on Defer a minute or two) RPA Queue puts it in review, with the reason that it was deferred too often and nothing ran, where a person runs it again.';
/** What a queue worker pattern does once RPA Queue does nothing more with the item, said once for both. */
const QUEUE_TELLS =
  'Once the item is final (done, failed or review), Tell the requester hands it to a workflow the person picks, which tells whoever asked; it comes off, with no workflow picked, and its failure leaves the outcome as recorded.';
/** Tell the requester of a queue worker pattern: the workflow that tells, the person's. */
const QUEUE_TELL: Fill = {
  node: 'Tell the requester',
  field: 'workflowId',
  why: "The workflow that tells whoever asked for the work (a chat message, a mail, a ticket), which the person makes: its id from search_workflows, as { __rl: true, mode: 'id', value: '<its id>' }, then turn the node on. It gets queue, id, reference, status, failureKind, result, error and payload, and is not waited for. Off as it comes, so nobody is told. The person decides who is told and how.",
  decidedBy: 'person',
};
/** A Header Auth credential of a webhook of queue-submit-and-status. */
const headerAuth = (node: 'Submit' | 'Status'): Fill => ({
  node,
  field: 'credentials.httpHeaderAuth',
  why: bindById('httpHeaderAuth', `The Header Auth credential the requester's system sends with each ${node === 'Submit' ? 'request' : 'status request'}: a header name and a long random value, which the person makes. Never leave the webhook open.`),
  decidedBy: 'agent',
});
/** The path of a webhook of queue-submit-and-status. */
const webhookPath = (node: 'Submit' | 'Status'): Fill => ({
  node,
  field: 'path',
  why: `The path of the ${node === 'Submit' ? 'request' : 'status'} webhook's address: one that no other workflow on this n8n uses, such as the queue's name followed by ${node === 'Submit' ? '-submit' : '-status'}.`,
  decidedBy: 'agent',
});

/** The variables of a queue worker's Run steps: read from the item's payload. */
const QUEUE_VARIABLES: Fill = {
  node: 'Run steps',
  field: 'options.variables',
  why: 'One variable per {{var.name}} the steps use, read from the item\'s payload, such as {{ $(\'RPA Queue Trigger\').first().json.payload.amount }}. Never a secret: a secret goes in an RPA Secret Variables credential that the person makes, bound on Run steps by its id (rpaSecretVariablesApi).',
  decidedBy: 'agent',
};
/** The business rule of a queue worker pattern. */
const QUEUE_RULE: Fill = {
  node: 'Refused by a business rule?',
  field: 'conditions',
  why: 'The business rule, as a condition on what the steps read ($json): true is a business failure, final and never tried again. It is false until then, so every run that worked is Done. The person says what the rule is.',
  decidedBy: 'person',
};
/** A Write May Have Gone Out on Complete system failure of a queue worker pattern. */
const QUEUE_SUBMITTED: Fill = {
  node: 'Complete system failure',
  field: 'submitted',
  why: 'A Write May Have Gone Out. As it comes, a failed run that says nothing was written sends the item back to run again, and every other failure sends it to review, where a person decides, instead of a second run that could write twice. If the steps can write (save, send, submit) without Run Steps knowing it, set it to true. A run refused for lack of capacity never comes here: Defer a minute or two gives the item back, and RPA Queue puts it in review after too many deferrals. The person decides.',
  decidedBy: 'person',
};

export const PATTERNS: readonly Pattern[] = [
  {
    name: 'one-bot-schedule',
    summary: 'one browser bot on a schedule, with a run log.',
    code: oneBotCode,
    json: oneBotJson,
    fill: [SCHEDULE, approvedSteps('Run steps'), BROWSER, siteLogin(), VERIFY, CODE_WORKFLOW],
  },
  {
    name: 'many-logins-code-export',
    summary: 'one browser bot for many logins in turn: the One-Time Code Workflow, optional exports per login, each file written to n8n\'s file folder, a run log.',
    code: manyLoginsCode,
    json: manyLoginsJson,
    fill: [
      SCHEDULE,
      {
        node: 'Get accounts',
        field: 'dataTableId',
        why: 'The table with one row per login (username, password, totpSecret, and a true or false column per optional export), or the person\'s own database node in its place; then the node is turned on. It holds passwords: the person picks it, and you never read it.',
        decidedBy: 'person',
      },
      approvedSteps('Run steps'),
      BROWSER,
      siteLogin(' Its Username, Password and TOTP Secret are expressions that read each login\'s item, such as {{ $json.username ?? \'<a test account>\' }}: the person sets them (npx n8n-nodes-rpa site-login sheet).'),
      VERIFY,
      {
        node: 'Run steps',
        field: 'options.codeWorkflowId',
        why: `The One-Time Code Workflow, ${SHIPPED_WORKFLOWS.oneTimeCode.name}, which the person imports, sets up and publishes: its id from search_workflows, as { __rl: true, mode: 'id', value: '<its id>' }. Typed, never an expression. Leave it empty when each login's TOTP Secret makes the code. ${APPROVALS_ELSEWHERE}`,
        decidedBy: 'agent',
      },
      {
        node: 'Run steps',
        field: 'options.variables',
        why: 'One variable per optional export: the variable each optional group was approved with (Steps that run only when a variable is true, on the review page), its value read from the login\'s row, such as {{ $json.exportSales }}, true or false. Remove exportSales when the steps have no optional group.',
        decidedBy: 'agent',
      },
      {
        node: 'Write the export',
        field: 'fileName',
        why: 'Where each file goes, as <login>_<file name>: n8n\'s file folder, /home/node/.n8n-files in n8n\'s Docker image, or a folder in it that is there (Write the export makes none; a file it cannot write is a run log row). Ask the person where n8n runs otherwise.',
        decidedBy: 'agent',
      },
    ],
  },
  {
    name: 'desktop-bot',
    summary: 'one Windows desktop bot on a schedule, with a run log.',
    code: desktopCode,
    json: desktopJson,
    fill: [
      SCHEDULE,
      approvedSteps('Run steps'),
      DESKTOP_RUNNER,
      VERIFY,
      DESKTOP_VARIABLES,
    ],
  },
  {
    name: 'bot-with-repair',
    summary:
      'one browser bot on a schedule that repairs itself with AI; repaired steps go to RPA: Approve by email for a person, with a run log. '
      + 'AI repair repairs a download only in steps with one download step (steps check warns otherwise): steps with several run, but without repair.',
    code: repairCode,
    json: repairJson,
    fill: [
      SCHEDULE,
      approvedSteps('Get pending'),
      approvedSteps('Run steps'),
      BROWSER,
      siteLogin(),
      VERIFY,
      CODE_WORKFLOW,
      GOAL,
      CHAT_MODEL,
      {
        node: 'Approve steps',
        field: 'workflowId',
        why: `${SHIPPED_WORKFLOWS.approveByEmail.name}, which the person imports and publishes with the same RPA Site Login on its Sign steps: its id from search_workflows, as { __rl: true, mode: 'id', value: '<its id>' }. Never run it yourself. ${APPROVALS_ELSEWHERE}`,
        decidedBy: 'agent',
      },
    ],
  },
  {
    name: 'desktop-bot-with-repair',
    summary:
      'one Windows desktop bot on a schedule that repairs itself with AI; repaired steps go to RPA: Approve by email for a person, with a run log. '
      + 'A repair runs no step that writes: when it stops before one, the work of that run was not done, and the run ends as failed (Not done, waits for approval) with why. '
      + 'Under the instance policy\'s signing.required a desktop bot does not repair itself: a change fails drift_detected.',
    code: desktopRepairCode,
    json: desktopRepairJson,
    fill: [
      SCHEDULE,
      approvedSteps('Get pending'),
      approvedSteps('Run steps'),
      DESKTOP_RUNNER,
      VERIFY,
      DESKTOP_VARIABLES,
      GOAL,
      CHAT_MODEL,
      {
        node: 'Approve steps',
        field: 'workflowId',
        why: `${SHIPPED_WORKFLOWS.approveByEmail.name}, which the person imports and publishes. Desktop steps are signed without an RPA Site Login, so it signs them whichever Site Login its Sign steps holds. Its id from search_workflows, as { __rl: true, mode: 'id', value: '<its id>' }. Never run it yourself. ${APPROVALS_ELSEWHERE}`,
        decidedBy: 'agent',
      },
    ],
  },
  {
    name: 'queue-add-items',
    summary: 'reads the work of one bot from a table on a schedule and adds one RPA Queue item per row, never twice for the same reference; queue-work-items or queue-work-items-browser works the queue.',
    code: queueAddCode,
    json: queueAddJson,
    fill: [
      { ...SCHEDULE, why: 'When the work is read: every day at 6:00 as it comes. Set the time the person asked for.' },
      {
        node: 'Get work',
        field: 'dataTableId',
        why: 'The table with one row per unit of work, each with its own reference column, or the person\'s own node in its place (a sheet, a database); then the node is turned on. The person picks it.',
        decidedBy: 'person',
      },
      QUEUE('queue-work-items or queue-work-items-browser'),
      {
        node: 'Add queue items',
        field: 'reference',
        why: 'Each row\'s own key, unique in the queue, such as an invoice number: {{ $json.reference }} as it comes, or the column that holds it. RPA Queue skips a row whose reference the queue holds already (added false, with the id of the item that holds it), so a second run adds nothing twice. A row without a reference is added every time.',
        decidedBy: 'agent',
      },
      {
        node: 'Add queue items',
        field: 'payload',
        why: `What the bot needs from the row, as a JSON object: the whole row as it comes, or only its columns the bot reads. ${PAYLOAD_HINT}`,
        decidedBy: 'agent',
      },
      QUEUE_CREDENTIAL('Add queue items', 'The RPA Queue credential whose client key names the queue.'),
    ],
  },
  {
    name: 'queue-submit-and-status',
    summary:
      'takes a request on a webhook, adds it to an RPA Queue queue and answers at once (202, its id, its reference and added: false when the queue held the reference already); a second webhook answers its status by reference (200, 404 for no such item, or 503 when RPA Queue could not be asked). '
      + 'Both ask for a Header Auth credential, a request sent twice with one reference adds one job, and no answer holds the payload or an error text. queue-work-items or queue-work-items-browser works the queue and tells the requester.',
    code: queueSubmitCode,
    json: queueSubmitJson,
    fill: [
      webhookPath('Submit'),
      headerAuth('Submit'),
      QUEUE('queue-work-items or queue-work-items-browser', 'Add queue item'),
      QUEUE_CREDENTIAL('Add queue item', 'The RPA Queue credential whose client key names the queue. Bind the same one on Get queue item.'),
      webhookPath('Status'),
      headerAuth('Status'),
      { ...QUEUE('queue-work-items or queue-work-items-browser', 'Get queue item'), why: 'The same queue as on Add queue item, typed in.' },
      QUEUE_CREDENTIAL('Get queue item', 'The RPA Queue credential of Add queue item.'),
    ],
  },
  {
    name: 'queue-work-items',
    summary:
      'one Windows desktop bot through RPA Control that works the items of an RPA Queue queue, one execution per item from the RPA Queue Trigger, and completes each: done, a business failure, or a system failure. '
      + 'The item runs again only when the run says nothing was written; a bot that writes before it can fail sends it to review instead. '
      + 'Run steps waits at most 30 seconds for a free machine and keeps the item locked while it waits and runs (Keep Queue Item Locked), so a lost n8n worker frees its item and its place on a machine within about 2 minutes. '
      + `${QUEUE_DEFERS} ${QUEUE_TELLS}`,
    code: queueWorkCode,
    json: queueWorkJson,
    fill: [
      QUEUE('queue-add-items', 'RPA Queue Trigger'),
      QUEUE_CREDENTIAL('RPA Queue Trigger', `The RPA Queue credential whose client key names the queue. Bind the same one on ${QUEUE_NODES}. Run steps reads RPA Control for the machines as well.`),
      {
        node: 'RPA Queue Trigger',
        field: 'itemsAtOnce',
        why: `${ITEMS_AT_ONCE_WHY} That limit should be at most the machines of the pool and the executions n8n runs at once: an item that waits in n8n for a free execution past its Lock Time goes to review. Lower Items at Once only to keep this workflow below the limit. Ask the person.`,
        decidedBy: 'agent',
      },
      approvedSteps('Run steps'),
      {
        node: 'Run steps',
        field: 'pool',
        why: 'The pool of Windows machines in RPA Control the bot runs on, typed in, never an expression (the RPA node\'s List Machines shows the machines of each pool). Ask the person which.',
        decidedBy: 'person',
      },
      {
        node: 'Run steps',
        field: 'credentials.rpaControlApi',
        why: bindById('rpaControlApi', 'The RPA Control credential whose client key names the pool: the Windows machines connect to RPA Control. It is not the RPA Queue credential of the queue\'s nodes.'),
        decidedBy: 'agent',
      },
      VERIFY,
      QUEUE_VARIABLES,
      QUEUE_RULE,
      QUEUE_SUBMITTED,
      QUEUE_TELL,
    ],
  },
  {
    name: 'queue-work-items-browser',
    summary:
      'one browser bot that works the items of an RPA Queue queue, one execution per item from the RPA Queue Trigger, and completes each: done, a business failure, or a system failure. '
      + 'The item runs again only when the run says nothing was written; a bot that writes before it can fail sends it to review instead. '
      + `${QUEUE_DEFERS} A browser service that cannot be reached (browser_unavailable) is a system failure that counts an attempt, so an outage shows. ${QUEUE_TELLS}`,
    code: queueWorkBrowserCode,
    json: queueWorkBrowserJson,
    fill: [
      QUEUE('queue-add-items', 'RPA Queue Trigger'),
      QUEUE_CREDENTIAL('RPA Queue Trigger', `The RPA Queue credential whose client key names the queue. Bind the same one on ${QUEUE_NODES}.`),
      {
        node: 'RPA Queue Trigger',
        field: 'itemsAtOnce',
        why: `${ITEMS_AT_ONCE_WHY} That limit should be at most the browser sessions of the browser service and the executions n8n runs at once: an item that waits in n8n for a free execution past its Lock Time goes to review. Lower Items at Once only to keep this workflow below the limit, such as to the Site Login accounts the items use when they are fewer (a second run of one account at the same time is refused busy, and the item deferred). Ask the person.`,
        decidedBy: 'agent',
      },
      approvedSteps('Run steps'),
      BROWSER,
      siteLogin(),
      VERIFY,
      CODE_WORKFLOW,
      QUEUE_VARIABLES,
      QUEUE_RULE,
      QUEUE_SUBMITTED,
      QUEUE_TELL,
    ],
  },
];

/** A pattern's code with the bot's name: only the one line `const BOT = '__BOT_NAME__';` holds it. */
export const codeFor = (p: Pattern, bot: string): string => p.code.replace(`const BOT = '${BOT_TOKEN}';`, () => `const BOT = ${JSON.stringify(bot)};`);
/** A pattern's workflow with the bot's name, as n8n imports it: the token sits inside JSON strings, so the name goes in as JSON string text. */
export const workflowFor = (p: Pattern, bot: string): unknown => JSON.parse(p.json.split(BOT_TOKEN).join(JSON.stringify(bot).slice(1, -1))) as unknown;

const NEXT = {
  code: [
    'Fill in data.fill: bind each credential by its id (list_credentials), then pass the code to create_workflow_from_code in the project the setup command worked in.',
    'Then validate_workflow, get_workflow_details, and publish_workflow when the person agrees.',
  ],
  json: ['Fill in data.fill, then the person imports the file in n8n: Workflows → Import from File.'],
};

/** `workflow new` with its arguments (after `workflow new`). */
export function workflowNew(argv: string[]): Outcome {
  const args = readArgs(COMMAND, argv, WORKFLOW_NEW_USAGE, { pattern: { type: 'string' }, bot: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' } });
  if ('env' in args) return args;
  const { values, positionals } = args;
  if (values.help) return usageAnswer(COMMAND, WORKFLOW_NEW_USAGE);
  if (positionals.length) return usageError(COMMAND, 'workflow new takes no arguments: give --pattern and --bot.', WORKFLOW_NEW_USAGE);
  const pattern = PATTERNS.find((p) => p.name === values.pattern);
  if (!pattern) return usageError(COMMAND, `Give --pattern, one of: ${PATTERNS.map((p) => p.name).join(', ')}.`, WORKFLOW_NEW_USAGE);
  const bot = values.bot;
  if (bot === undefined || !BOT_NAME.test(bot)) {
    return usageError(COMMAND, 'Give --bot, the name the bot\'s steps were imported under: letters and digits of any script, spaces and _ . -, starting and ending with a letter or a digit, at most 95 characters.', WORKFLOW_NEW_USAGE);
  }
  const format = values.format ?? 'code';
  if (format !== 'code' && format !== 'json') return usageError(COMMAND, '--format must be code (Workflow SDK code, the default) or json.', WORKFLOW_NEW_USAGE);

  const code = format === 'code' ? codeFor(pattern, bot) : undefined;
  const workflow = format === 'json' ? workflowFor(pattern, bot) : undefined;
  const content = code ?? `${JSON.stringify(workflow, null, 2)}\n`;
  const base = { pattern: pattern.name, bot, format, summary: pattern.summary, fill: pattern.fill, next: NEXT[format] };
  if (values.out !== undefined) {
    const notWritten = writeNewFile(COMMAND, WORKFLOW_NEW_USAGE, values.out, content);
    if (notWritten) return notWritten;
    const lines = [`Wrote the ${format === 'code' ? 'Workflow SDK code' : 'workflow JSON'} of ${pattern.name} for ${bot}. Fill in:`, ...pattern.fill.map((f) => `  ${f.node}, ${f.field}: ${f.why}`)];
    return { env: { ok: true, command: COMMAND, data: { ...base, written: true } }, text: lines.join('\n') };
  }
  return { env: { ok: true, command: COMMAND, data: { ...base, ...(code !== undefined ? { code } : { workflow }) } }, text: content.replace(/\n$/, '') };
}
