// `npx n8n-nodes-rpa workflow new --pattern <name> --bot <name>`: a ready-to-fill bot workflow, as Workflow SDK code for
// the n8n MCP's create_workflow_from_code (the default) or as JSON for n8n's import, with what is left to fill
// (data.fill). Offline: the patterns are the repository's own files (template-src/patterns/<name>/), bundled into
// dist/setup.mjs when it is built (Vite's ?raw import). Their JSON was built from the code with @n8n/workflow-sdk
// (scripts/build-patterns.mjs), which the command itself never runs. Every pattern runs only approved steps: no Sign
// Steps node, no approver, Require Signed Steps on, and every setting that must be typed at its default. Credentials are
// placeholders, bound by id: the MCP otherwise picks the first credential of each type.
import { existsSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import manyLoginsCode from '../template-src/patterns/many-logins-code-export/workflow.js?raw';
import manyLoginsJson from '../template-src/patterns/many-logins-code-export/workflow.json?raw';
import oneBotCode from '../template-src/patterns/one-bot-schedule/workflow.js?raw';
import oneBotJson from '../template-src/patterns/one-bot-schedule/workflow.json?raw';
import desktopCode from '../template-src/patterns/desktop-bot/workflow.js?raw';
import desktopJson from '../template-src/patterns/desktop-bot/workflow.json?raw';
import repairCode from '../template-src/patterns/bot-with-repair/workflow.js?raw';
import repairJson from '../template-src/patterns/bot-with-repair/workflow.json?raw';
import { usageError, type Outcome } from './envelope.mjs';
import { WORKFLOW_NEW_USAGE } from './options.mjs';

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
const SIGNING: Fill = {
  node: 'Run steps',
  field: 'credentials.playwrightScriptSigningApi',
  why: bindById('playwrightScriptSigningApi', 'The RPA Step Signing key the bot was signed with (the setup command made it): Run Steps checks the signature with it.'),
  decidedBy: 'agent',
};

export const PATTERNS: readonly Pattern[] = [
  {
    name: 'one-bot-schedule',
    summary: 'one browser bot on a schedule, with a run log.',
    code: oneBotCode,
    json: oneBotJson,
    fill: [SCHEDULE, BROWSER, siteLogin(), SIGNING],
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
      BROWSER,
      siteLogin(' Its Username, Password and TOTP Secret are expressions that read each login\'s item, such as {{ $json.username ?? \'<a test account>\' }}: the person sets them (npx n8n-nodes-rpa site-login sheet).'),
      SIGNING,
      {
        node: 'Run steps',
        field: 'options.codeWorkflowId',
        why: 'The One-Time Code Workflow, RPA: 6 One-time code, which the person imports, sets up and publishes: its id from search_workflows, as { __rl: true, mode: \'id\', value: \'<its id>\' }. Typed, never an expression. Leave it empty when each login\'s TOTP Secret makes the code.',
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
        why: 'Where each file goes, as <login>_<file name>: n8n\'s file folder, /home/node/.n8n-files in n8n\'s Docker image. Ask the person where n8n runs otherwise.',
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
      { node: 'Run steps', field: 'credentials.rpaDesktopRunnerApi', why: bindById('rpaDesktopRunnerApi', 'The RPA Desktop Runner of the Windows machine the bot runs on.'), decidedBy: 'agent' },
      SIGNING,
      {
        node: 'Run steps',
        field: 'options.variables',
        why: 'One variable per {{var.name}} the steps use, with its value or an expression that reads the item. Never a secret: a secret goes in an RPA Secret Variables credential that the person makes, bound on Run steps by its id (rpaSecretVariablesApi).',
        decidedBy: 'agent',
      },
    ],
  },
  {
    name: 'bot-with-repair',
    summary: 'one browser bot on a schedule that repairs itself with AI; repaired steps go to RPA: 3 Approve steps for a person, with a run log.',
    code: repairCode,
    json: repairJson,
    fill: [
      SCHEDULE,
      BROWSER,
      siteLogin(),
      SIGNING,
      { node: 'Run steps', field: 'goal', why: 'What the bot is for, in plain words: the chat model reads it when it repairs the steps.', decidedBy: 'agent' },
      {
        node: 'Chat model',
        field: 'credentials.anthropicApi',
        why: bindById('anthropicApi', 'The model provider\'s credential. For another provider, put its chat model node in place of Chat model.'),
        decidedBy: 'agent',
      },
      {
        node: 'Approve steps',
        field: 'workflowId',
        why: 'RPA: 3 Approve steps, which the person imports and publishes with the same RPA Site Login on its Sign steps: its id from search_workflows, as { __rl: true, mode: \'id\', value: \'<its id>\' }. Never run it yourself.',
        decidedBy: 'agent',
      },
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

const failed = (code: string, message: string, fix: string): Outcome => ({ env: { ok: false, command: COMMAND, error: { code, message, fix, decidedBy: 'agent' } } });

/** `workflow new` with its arguments (after `workflow new`). */
export function workflowNew(argv: string[]): Outcome {
  let values: { pattern?: string; bot?: string; format?: string; out?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        json: { type: 'boolean' }, pattern: { type: 'string' }, bot: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch {
    return usageError(COMMAND, 'Unknown option, or an option without its value.', WORKFLOW_NEW_USAGE);
  }
  if (values.help) return { env: { ok: true, command: COMMAND, data: { usage: WORKFLOW_NEW_USAGE } }, text: WORKFLOW_NEW_USAGE };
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
    const out = values.out;
    if (!out.trim()) return usageError(COMMAND, '--out needs a file name.', WORKFLOW_NEW_USAGE);
    if (existsSync(out)) return failed('FILE_EXISTS', 'The --out file is there already: workflow new never writes over a file.', 'Give the name of a new file, or remove that one first.');
    try {
      // wx: never over a file that appeared since the check above.
      writeFileSync(out, content, { flag: 'wx' });
    } catch {
      return failed('FILE_NOT_WRITTEN', 'The --out file could not be written: its folder is missing, or this user may not write there.', 'Give a file in a folder this user may write to.');
    }
    const lines = [`Wrote the ${format === 'code' ? 'Workflow SDK code' : 'workflow JSON'} of ${pattern.name} for ${bot}. Fill in:`, ...pattern.fill.map((f) => `  ${f.node}, ${f.field}: ${f.why}`)];
    return { env: { ok: true, command: COMMAND, data: { ...base, written: true } }, text: lines.join('\n') };
  }
  return { env: { ok: true, command: COMMAND, data: { ...base, ...(code !== undefined ? { code } : { workflow }) } }, text: content.replace(/\n$/, '') };
}
