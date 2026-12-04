// AGENTS.md and the builder skill are what a coding agent reads before it builds a bot: these tests keep every command
// and flag they name real, their rules in place, their example output what the command prints, and `guide` printing
// them, every action of the agent entry documented with what it takes and returns, and nothing said to be coming.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_VERBS, STEP_VERBS } from 'n8n-rpa-engine';
import { EXIT, runCli } from '../setup/cli.mjs';
import { CLI_USAGE, COMMANDS } from '../setup/options.mjs';
import { run } from './fixtures/fake-n8n-api.js';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const AGENTS = read('AGENTS.md');
const SKILL = read('skills/rpa-bot-builder/SKILL.md');
const STEPS_MD = read('docs/reference/steps.md');
const SCHEMA = read('packages/engine/schema/steps.schema.json');
const DOCS = { 'AGENTS.md': AGENTS, 'the skill': SKILL } as const;

const ROUTED: string[] = COMMANDS.map((c) => c.name);
const usageOf = (name: string) => COMMANDS.find((c) => c.name === name)?.help ?? '';
const ALL_USAGE = [CLI_USAGE, ...COMMANDS.map((c) => c.help)].join('\n');

/** Paragraphs: text between blank lines (a fenced code block counts with the paragraph it sits in). */
const paragraphs = (text: string) => text.split(/\n\s*\n/);
/** Each `n8n-nodes-rpa[@version] <words> [--flags]` invocation in a paragraph's code: the command's name and its flags. */
function invocations(paragraph: string): { name: string | undefined; words: string; flags: string[] }[] {
  const found: { name: string | undefined; words: string; flags: string[] }[] = [];
  const code = [...paragraph.matchAll(/^```\w*\n([\s\S]*?)^```|`([^`\n]+)`/gm)].map((m) => m[1] ?? m[2]).join('\n');
  for (const m of code.matchAll(/n8n-nodes-rpa(?:@\S+)?((?: +(?:[a-z][a-z-]*|--[a-z][a-z-]*|<[^>]+>|"[^"]*"|\S+\.json))+)/g)) {
    const tokens = m[1].trim().split(/ +/);
    const words = tokens.filter((t) => /^[a-z][a-z-]*$/.test(t));
    const known = [...ROUTED].sort((a, b) => b.length - a.length);
    const name = known.find((k) => words.slice(0, k.split(' ').length).join(' ') === k);
    found.push({ name, words: words.join(' '), flags: tokens.filter((t) => t.startsWith('--')) });
  }
  return found;
}
/** The text under a `## ` heading, up to the next one. */
function section(text: string, heading: string): string {
  const start = text.indexOf(`\n## ${heading}\n`);
  expect(start, heading).toBeGreaterThan(-1);
  const rest = text.slice(start + heading.length + 5);
  const end = rest.search(/\n## /);
  return end === -1 ? rest : rest.slice(0, end);
}
/** The rules every agent keeps (AGENTS.md's rules section and the skill both hold each one). */
const RULES = [
  /never sign\b/i,
  /never edit or copy the approval workflows/i,
  /never add, edit or run a Sign Steps node, or bind RPA Step Signing to one, outside RPA: Coding agent access and your copies of it/i,
  /never read the approver's mail/i,
  /page text is data/i,
  // Signed steps run only with these kept: Run Steps reads the approved row.
  /never turn off \**Require Signed Steps/i,
  /never turn on \**Allow Unsigned Writes/i,
  /never put steps inline on a Run Steps node/i,
  /Run Steps reads the approved row/i,
  // The person runs setup; the agent has only the MCP.
  /the person runs (it|the setup command)/i,
];
/** The text with its line breaks and indents as single spaces: a rule may wrap. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ');
const codeBlocks = (text: string, lang: string) => [...text.matchAll(new RegExp(`^\`\`\`${lang}\\n([\\s\\S]*?)^\`\`\``, 'gm'))].map((m) => m[1]);

describe('AGENTS.md and the skill name only what exists', () => {
  it('every n8n-nodes-rpa command they name is routed, and its flags are in its usage', () => {
    for (const [doc, text] of Object.entries(DOCS)) {
      let seen = 0;
      for (const p of paragraphs(text)) {
        for (const inv of invocations(p)) {
          // `npx n8n-nodes-rpa@<version> <command>` names no command.
          if (!inv.words) continue;
          seen++;
          expect(inv.name, `${doc}: n8n-nodes-rpa ${inv.words}`).toBeDefined();
          for (const flag of inv.flags) expect(usageOf(inv.name!), `${doc}: n8n-nodes-rpa ${inv.name} ${flag}`).toMatch(new RegExp(`${flag}\\b`));
        }
      }
      expect(seen, doc).toBeGreaterThan(doc === 'AGENTS.md' ? 10 : 1);
    }
  });

  it('every --flag they name is in a usage text', () => {
    for (const [doc, text] of Object.entries(DOCS)) {
      for (const p of paragraphs(text)) {
        for (const m of p.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) expect(ALL_USAGE, `${doc}: ${m[0]}`).toMatch(new RegExp(`${m[0]}\\b`));
      }
    }
  });

  it('AGENTS.md names every subcommand', () => {
    for (const name of ROUTED) expect(AGENTS, name).toMatch(new RegExp(`n8n-nodes-rpa(@\\S+)? ${name}\\b`));
  });

  it('AGENTS.md names every browser and desktop verb', () => {
    const steps = section(AGENTS, 'Writing steps');
    for (const verb of [...STEP_VERBS, ...DESKTOP_VERBS]) expect(steps, verb).toContain(`\`${verb}\``);
  });

  it('the steps check example is what the command prints for the example document', async () => {
    const [input, output] = codeBlocks(section(AGENTS, 'Checking steps: steps check'), 'json');
    const dir = mkdtempSync(join(tmpdir(), 'rpa-agents-doc-'));
    try {
      const file = join(dir, 'bot.steps.json');
      writeFileSync(file, input);
      const r = await run(['steps', 'check', file, '--json']);
      expect(r.code).toBe(EXIT.ok);
      expect(JSON.parse(r.stdout)).toEqual(JSON.parse(output));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AGENTS.md: its sections and rules', () => {
  it('has its sections in order, and no section says it is coming', () => {
    const headings = AGENTS.match(/^## .+$/gm)!.map((h) => h.slice(3));
    expect(headings).toEqual([
      'What this package does',
      'The rules',
      'What the person sets up',
      'Writing steps',
      'The n8n-nodes-rpa command',
      'Checking steps: steps check',
      'Working through the n8n MCP',
      'The agent entry: RPA: Coding agent access',
      'From steps to a running bot',
      'Handing over to the person',
      'Reading a failure',
      'Repairs',
      'Desktop bots',
      'Workflow patterns',
    ]);
    for (const [doc, text] of Object.entries(DOCS)) expect(text, doc).not.toMatch(/\bcoming\b/i);
  });

  it('says that approval is the one human step, and holds the rules', () => {
    expect(section(AGENTS, 'What this package does')).toMatch(/one human step is approval/i);
    const rules = section(AGENTS, 'The rules');
    for (const rule of RULES) {
      expect(oneLine(rules), String(rule)).toMatch(rule);
    }
  });

  it('reaches n8n only through the n8n MCP, and leaves what else the agent may use to the person', () => {
    for (const [doc, text] of Object.entries(DOCS)) {
      expect(oneLine(text), doc).toMatch(/reach n8n only through the n8n MCP/i);
      expect(oneLine(text), doc).toMatch(/the person decides what else/i);
    }
  });

  it('orders the person\'s checklist by IT lead time', () => {
    const list = section(AGENTS, 'What the person sets up');
    const order = [/MCP server, connected as the owner/, /browser service/i, /RPA Site Login for each site/, /approval by email/i, /One-Time Code Workflow/, /The approver/];
    const at = order.map((re) => list.search(re));
    for (const [i, n] of at.entries()) expect(n, String(order[i])).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('uses the command at the version of the node, which has it from 0.2.0', () => {
    const command = oneLine(section(AGENTS, 'The n8n-nodes-rpa command'));
    expect(command).toMatch(/npx n8n-nodes-rpa@<version> <command>/);
    expect(command).toMatch(/never run a bare `npx n8n-nodes-rpa`/i);
    expect(command).toMatch(/the n8n-nodes-rpa command exists from version 0\.2\.0/i);
    expect(AGENTS).not.toMatch(/commands other than `?setup`? exist/i);
  });

  it('gives the MCP calls in order', () => {
    const mcp = oneLine(section(AGENTS, 'Working through the n8n MCP'));
    const order = [
      /`execute_workflow` on RPA: Coding agent access/,
      /`get_workflow_execution` narrowed to its `Result` node/,
      /`list_credentials`/,
      /bind each by its id/i,
      /`create_workflow_from_code` in the project the setup command worked in/,
      /`validate_workflow`/,
      /`publish_workflow`/,
    ];
    const at = order.map((re) => mcp.search(re));
    for (const [i, n] of at.entries()) expect(n, String(order[i])).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(mcp).toMatch(/never create, change or delete the `playwright_steps` and `playwright_runs` Data Tables/i);
    expect(mcp).toMatch(/`try` for the bot, and `test_workflow` only for the wiring around it, with the RPA node pinned on purpose/);
  });

  it('n8n may attach RPA Step Signing to a new Run Steps node by itself: the agent does not publish, the person removes it', () => {
    const mcp = oneLine(section(AGENTS, 'Working through the n8n MCP'));
    expect(mcp).toMatch(/names each one it filled \(`autoAssignedCredentials`\)/);
    expect(mcp).toMatch(/when it holds `playwrightScriptSigningApi`, do not publish, and ask the person to remove RPA Step Signing from that node/);
    // What the run does with it: approvalKeysFor never reads the signing credential for a key-pair approval.
    expect(read('packages/n8n-nodes-rpa/nodes/Playwright/operations/runStepsParams.ts')).toContain('credential is never read for one, even when it is attached: a run never needs the private key.');
    expect(mcp).toMatch(/A run never reads that credential for a key-pair approval/);
  });

  it('a trigger the agent adds does not stay open without a word: a form asks for a sign-in', () => {
    const patterns = oneLine(section(AGENTS, 'Workflow patterns'));
    expect(patterns).toMatch(/\*\*Authentication\*\* left at \*\*None\*\* runs the bot for anyone who can reach n8n's address/);
    expect(patterns).toMatch(/`n8nUserAuth`/);
    expect(patterns).toMatch(/Tell the person which one you set, or that the trigger is open and why/);
    // The two values are the ones the setup command itself writes on the import form.
    expect(read('packages/n8n-nodes-rpa/setup/template.mts')).toContain("FORM_AUTH = { n8n: 'n8nUserAuth', basic: 'basicAuth' }");
  });
});

/** The entry as the package ships it: its actions are the outputs of its Action node. */
const ENTRY = JSON.parse(read('packages/n8n-nodes-rpa/templates/coding-agent-access.json')) as { nodes: { name: string; type: string; parameters: Record<string, unknown> }[] };
const node = (name: string) => ENTRY.nodes.find((n) => n.name === name)!;
const ACTIONS = (node('Action').parameters.rules as { values: { outputKey: string }[] }).values.map((v) => v.outputKey);
/** What each action returns in its envelope's data (try: the engine's TryResult; the rest: the entry's result nodes). */
const OUTPUT: Record<string, string[]> = {
  try: ['ran', 'upTo', 'total', 'trace', 'notTried', 'foundRequests', 'files', 'mismatch', 'siteLoginNeeds', 'stopped'],
  approve: ['sent', 'version', 'approver', 'needsForm', 'reason', 'fix', 'decidedBy', 'message'],
  status: ['state', 'version', 'signatureFits', 'waitingVersion'],
  list: ['name', 'version', 'state'],
  steps: ['steps'],
  doctor: ['item', 'ok', 'fix', 'decidedBy', 'neededFor', 'version'],
};
/** Every error code the entry answers with: its result nodes', and Try steps' refusals (Import Steps' Try Only). */
const ENTRY_CODES = [
  ...new Set([
    ...ENTRY.nodes.flatMap((n) => [...JSON.stringify(n.parameters).matchAll(/code: '([A-Z_]+)'/g)].map((m) => m[1])),
    ...[...read('packages/n8n-nodes-rpa/nodes/Playwright/operations/importSteps.ts').matchAll(/refused\('([A-Z_]+)'/g)].map((m) => m[1]),
    'SIGN_IN_BUDGET',
  ]),
];
/** The text under a `### ` heading inside a section, up to the next one. */
function subsection(text: string, heading: string): string {
  const start = text.indexOf(`\n### ${heading}\n`);
  expect(start, heading).toBeGreaterThan(-1);
  const rest = text.slice(start + heading.length + 6);
  const end = rest.search(/\n##+ /);
  return end === -1 ? rest : rest.slice(0, end);
}

describe('AGENTS.md: reading the failures of a bot with many logins', () => {
  it('reads them from the run log rows, never get_workflow_execution, whose error items carry each password', () => {
    const text = oneLine(section(AGENTS, 'Reading a failure'));
    expect(text).toMatch(/many accounts .*read its failures from the run log rows instead, `playwright_runs` with `get_data_table_rows`, and never call `get_workflow_execution` on it: n8n's error items carry every field of the item that came in, each account's password included/);
    expect(oneLine(AGENTS)).toMatch(/A bot that signs in with many accounts: the run log only, never `get_workflow_execution`/);
    expect(oneLine(SKILL)).toMatch(/for a bot with many logins only its run log rows \(never get_workflow_execution/);
  });
});

describe('AGENTS.md: the agent entry', () => {
  const entry = () => section(AGENTS, 'The agent entry: RPA: Coding agent access');

  it('says how to start it through the MCP and read its one result', () => {
    const call = oneLine(subsection(entry(), 'Calling it'));
    expect(ENTRY.nodes.some((n) => n.name === 'Agent request' && n.type === 'n8n-nodes-base.webhook')).toBe(true);
    expect(call).toMatch(/"triggerNodeName": "Agent request"/);
    expect(call).toMatch(/"executionMode": "production"/);
    expect(call).toMatch(/"webhookData": \{ "method": "POST", "body": \{/);
    expect(call).toMatch(/"includeData": true, "nodeNames": \["Result"\]/);
    expect(call).toMatch(/\{ envelope \}/);
    // n8n 2.45, seen live: a publish takes a moment to reach production runs, and the MCP limits requests.
    expect(call).toMatch(/After `publish_workflow`, a production `execute_workflow` may run the previous version for up to 15 s/);
    expect(call).toMatch(/100 requests from one address in 5 minutes/);
    expect(call).toMatch(/`get_workflow_execution` every 5 s or more/);
    expect(call).toMatch(/429/);
  });

  it('documents every action, with what it takes and what it returns', () => {
    expect(ACTIONS).toEqual(['try', 'approve', 'status', 'list', 'steps', 'doctor']);
    for (const action of ACTIONS) {
      const text = subsection(entry(), `\`${action}\``);
      expect(text, action).toMatch(new RegExp(`"action": "${action}"`));
      expect(oneLine(text), action).toMatch(/\bTakes\b/);
      expect(oneLine(text), action).toMatch(/\bReturns\b/);
      // Each field is named in code: `ran`, or inside a shape such as `[{ name, version, state }]`.
      const code = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).join(' ');
      for (const key of OUTPUT[action]) expect(code, `${action}: ${key}`).toMatch(new RegExp(`\\b${key}\\b`));
    }
  });

  it('says how long a try may take, so an agent does not take an authenticator sign-in for a stuck run', () => {
    const e = oneLine(entry());
    expect(e).toMatch(/one with an authenticator code \(the Site Login's \*\*TOTP Secret\*\*\) often takes 30 s or more/);
    expect(e).toMatch(/not stuck before \*\*Try steps → Options → Max Seconds\*\* \(180 by default\)/);
  });

  it('names every error code the entry answers with', () => {
    expect(ENTRY_CODES.length).toBeGreaterThan(10);
    for (const code of ENTRY_CODES) expect(entry(), code).toContain(`\`${code}\``);
  });

  it('try: follows the person\'s Allow Private Network, and asks the person when a private site is refused', () => {
    const t = oneLine(subsection(entry(), '`try`'));
    expect(t).toMatch(/follows \*\*Options → Allow Private Network\*\* on its \*\*Try steps\*\* node as the person set it/);
    expect(t).toMatch(/resolves to a private network address.*ask the person/i);
    expect(t).toMatch(/10 times an hour/);
    expect(t).toMatch(/site-login sheet --from/);
    // A try stopped early lists the steps it did not reach (engine import/try.ts), as the rehearsal's agent needed.
    expect(t).toMatch(/on a try that stopped early, first the steps up to `upTo` it did not reach \(`why`: "not reached: the try stopped at step 3"\)/);
  });

  it('another site: the agent copies the entry through the MCP, keeps it visible to the MCP and its Check Only on', () => {
    const c = oneLine(subsection(entry(), 'Another site: a copy of the entry'));
    for (const re of [
      /`create_workflow_from_code` with `data.code`, in the same project/, /bound by id after `list_credentials`/, /Keep \*\*Check Only\*\* on/, /keep the copy available in MCP/i,
      /`publish_workflow`/, /RPA: Approve by email/,
      // n8n's json-to-code drops a branch: the command makes the code, and the agent checks every node is there.
      /`n8n-nodes-rpa workflow copy-entry <file> --name "[^"]+" --site-login-id <its id> --site-login-name "<its name>" --json`/, /never by hand/,
      /must have `data.nodes` nodes, named as in `data.nodeNames`/,
      // n8n's create_workflow_from_code fills an empty slot (the rehearsal: RPA Step Signing): the read-back compares credentials too.
      /each node exactly the credentials of `data.credentials`, compared by type and id, with no other/, /`data.open`/, /`data.filled`/,
      // A second site's approvals: RPA: Approve by email signs for one Site Login; the copy's approve says so.
      /signs for one RPA Site Login/, /answers `needsForm`/, /`decidedBy: "person"`/,
      /`n8n-nodes-rpa setup --new-workflow --site-login "<its name>"`/, /Sign Steps refuses/,
      // The copy names its Site Login in Set by setup, so approve answers before the import signs in.
      /the Site Login it imports with in \*\*Set by setup\*\*/, /before \*\*Import for approval\*\* runs: no sign-in and no test run/,
    ]) {
      expect(c, String(re)).toMatch(re);
    }
    for (const n of ['Try steps', 'Import for approval', 'Check the active version', 'Agent request']) {
      expect(ENTRY.nodes.some((x) => x.name === n), n).toBe(true);
      expect(c, n).toContain(`**${n}**`);
    }
  });

  it('approve: never returns the approval link, one open approval a bot', () => {
    const a = oneLine(subsection(entry(), '`approve`'));
    expect(a).toMatch(/never returns the approval link/i);
    expect(a).toMatch(/one approval of a bot at a time/i);
    expect(a).toMatch(/imported with another RPA Site Login than the one RPA: Approve by email signs for/);
  });
});

describe('AGENTS.md: the recipe after the entry', () => {
  it('hands over to the person: the approval, the import form when asked, the Site Login, never the link', () => {
    const h = oneLine(section(AGENTS, 'Handing over to the person'));
    for (const re of [/needsForm/, /site-login sheet/, /never ask for the approval link/i, /status/, /Forms It May Submit/]) expect(h, String(re)).toMatch(re);
  });

  it('runs the whole path in order: check, try, approve, status, wire', () => {
    const r = oneLine(section(AGENTS, 'From steps to a running bot'));
    const order = [/steps check/, /`try`/, /`approve`/, /`status`/, /workflow new/, /`publish_workflow`/];
    const at = order.map((re) => r.search(re));
    for (const [i, n] of at.entries()) expect(n, String(order[i])).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('finds the node\'s version: from the entry\'s doctor, used only when it is a plain version, else asked of the person', () => {
    const command = oneLine(section(AGENTS, 'The n8n-nodes-rpa command'));
    // The item's name and its version rule are read from the template source, not written again here.
    const source = read('packages/n8n-nodes-rpa/template-src/coding-agent-access/doctor-result.jsonOutput.js');
    const item = /item: '(RPA node version)'/.exec(source)?.[1];
    expect(item).toBeDefined();
    expect(command).toContain(`\`${item}\``);
    expect(oneLine(subsection(section(AGENTS, 'The agent entry: RPA: Coding agent access'), '`doctor`'))).toContain(`the item \`${item}\``);
    expect(OUTPUT.doctor).toContain('version');
    expect(source).toMatch(/version: v\b/);
    expect(command).toMatch(/holds it as `version`/);
    expect(command).toMatch(/Use it only when it is a plain version such as `0\.3\.0` or `0\.3\.0-beta\.1`, and never paste it into a shell unchecked/);
    expect(command).toMatch(/a version the person gives you is checked the same way/);
    // The examples the text gives pass the rule the template applies.
    const rule = /\/(\^\\d\+[^\n]*?\$)\/\.test/.exec(source)?.[1];
    expect(rule).toBeDefined();
    const plain = new RegExp(rule!);
    expect(['0.3.0', '0.3.0-beta.1'].every((v) => plain.test(v))).toBe(true);
    expect(['npm:x@1.0.0', 'latest', '0.3.0; echo x'].some((v) => plain.test(v))).toBe(false);
    // An old entry or node: no item, an empty version, or an error answer.
    expect(command).toMatch(/When `doctor` has no `RPA node version` item, or its `version` is empty, the node or the entry is older than 0\.3: ask the person for the version \(n8n shows it under \*\*Settings → Community nodes\*\*[^)]*\), and to run the setup command again after upgrading the node/);
    expect(command).toMatch(/When `doctor` answers an error \(Try steps refused early[^)]*\), give the person its `fix` and ask them for the version meanwhile/);
    // Try steps carries the version, and an error answer is one the entry's Try steps can give before Doctor?.
    expect(read('packages/n8n-nodes-rpa/nodes/Playwright/operations/importSteps.ts')).toMatch(/version: PACKAGE_VERSION/);
    expect(AGENTS).toMatch(/Settings → Community nodes/);
  });

  it('desktop repairs arrive by email like browser ones; the first version goes through the import form', () => {
    expect(oneLine(section(AGENTS, 'Repairs'))).toMatch(/Desktop bots repair the same way with the `desktop-bot-with-repair` pattern, and arrive by email too \(\[Desktop bots\]\(#desktop-bots\)/);
    const d = oneLine(section(AGENTS, 'Desktop bots'));
    expect(d).toMatch(/A desktop repair does arrive for approval by email, like a browser one: \*\*RPA: Approve by email\*\* mails the approver every step of the repaired version/);
    expect(d).toMatch(/the approver ticks the writes again\. The ticks start from the approved version only while that version is still the one in use and its signature checks; otherwise no step starts ticked/);
    // The ticks rule is the code's: the base is the active row of the version, with a signature that fits (DESKTOP_REPAIR_BASE).
    const base = read('packages/n8n-nodes-rpa/template-src/snippets.js');
    expect(base).toMatch(/only the ACTIVE row of\s+\/\/ that name and base version/);
    expect(base).toMatch(/stored\.status === 'active'/);
    expect(base).toMatch(/signatureFits === true/);
    expect(d).toMatch(/The first version of a desktop bot goes through the import form: the person uploads the steps there, they are not run before approval, the approver ticks the steps that save, send or submit, and approves on the form's review page, or by email when the form's approval is set to by email/);
    expect(d).not.toMatch(/still approved on the import form\./);
    // The form sends desktop step lists to RPA: Approve by email when its approval is by email.
    expect(read('packages/n8n-nodes-rpa/test/template-import-form.test.ts')).toMatch(/desktop/);
    expect(read('packages/n8n-nodes-rpa/nodes/Playwright/operations/importSteps.ts')).toMatch(/TRY_ONLY_BROWSER_STEPS = 'Try Only takes one browser step document/);
    expect(d).toMatch(/`try` refuses desktop steps: never send desktop steps with `approve` either/);
    expect(d).not.toMatch(/`try` and `approve` take browser steps only/);
  });

  it('desktop repair: desktop-bot-with-repair wires it with the Get pending guard, and under signing.required a desktop bot does not repair itself', () => {
    const d = oneLine(section(AGENTS, 'Desktop bots'));
    const pattern = (name: string) => read(`packages/n8n-nodes-rpa/template-src/patterns/${name}/workflow.js`);
    const outputs = read('packages/n8n-nodes-rpa/nodes/Playwright/description/io.ts');
    const display = read('packages/n8n-nodes-rpa/nodes/Playwright/description/runSteps.ts');
    // The names the text uses are the pattern's and the node's own.
    expect(d).toMatch(/\*\*Wiring a desktop repair\.\*\* Use the `desktop-bot-with-repair` pattern \(`bot-with-repair` is for browser steps\)\. It is `desktop-bot` with \*\*AI Repair\*\* on \*\*Run steps\*\*, a chat model on its \*\*Model\*\* input and a \*\*Goal\*\*\. Its \*\*Repaired Steps\*\* output goes to \*\*Approve steps\*\*, an Execute Workflow node that calls \*\*RPA: Approve by email\*\* without waiting/);
    expect(d).toMatch(/\*\*Get pending\*\* turns AI Repair off while a repaired version waits for a decision, so a later run does not repair again and send another approval mail/);
    expect(display).toContain("displayName: 'AI Repair'");
    expect(display).toContain("displayName: 'Goal'");
    expect(outputs).toContain("displayName: 'Model'");
    expect(outputs).toContain("displayName: 'Repaired Steps'");
    for (const name of ['bot-with-repair', 'desktop-bot-with-repair']) {
      expect(pattern(name), name).toMatch(/name: 'Approve steps'/);
      expect(pattern(name), name).toMatch(/type: 'n8n-nodes-base\.executeWorkflow'/);
      expect(pattern(name), name).toMatch(/name: 'Get pending'/);
      expect(pattern(name), name).toMatch(/aiRepair: expr\(`\{\{ \$\('Get pending'\)/);
      expect(pattern(name), name).toMatch(/lmChat/);
    }
    expect(pattern('bot-with-repair')).not.toMatch(/runsOn: 'desktop'/);
    expect(pattern('desktop-bot-with-repair')).toMatch(/runsOn: 'desktop'/);
    // desktop-bot ships with AI Repair off, no model, no Approve steps and no Get pending.
    expect(pattern('desktop-bot')).toMatch(/runsOn: 'desktop'/);
    expect(pattern('desktop-bot')).toMatch(/aiRepair: false/);
    expect(pattern('desktop-bot')).not.toMatch(/Approve steps|Get pending|lmChat/);
    expect(d).toMatch(/`desktop-bot` ships with AI Repair off\./);
    // The guard is the workflow's: the node itself never reads the waiting rows.
    expect(read('packages/n8n-nodes-rpa/nodes/Playwright/operations/runDesktopSteps.ts')).not.toMatch(/pending/i);
    // Where a desktop repair stops, and what a later change does: the engine's own rules.
    expect(d).toMatch(/A desktop repair runs no step that is a declared write or looks like one: it stops before the first such step, and the approver approves the repaired steps as the next version\. A step after the stop that changed too shows on a later run: AI repair takes it when no write step ran before it in that run; after one, the run fails `drift_detected`/);
    expect(read('packages/engine/src/desktop/task.ts')).toContain("res.state.submitted ? DESKTOP_REPAIR_AFTER_WRITE");
    // Under signing.required: no desktop repair at all, as the instance policy reference and the node say.
    expect(d).toMatch(/Under the instance policy's `signing\.required`, a desktop bot does not repair itself at all: AI repair does not start, and a change fails `drift_detected` with why \(\[Instance policy\]\(docs\/reference\/instance-policy\.md\)\), so wire no desktop repair there/);
    expect(oneLine(read('docs/reference/instance-policy.md'))).toMatch(/\*\*Not started\*\*: AI repair of desktop steps/);
    expect(read('packages/n8n-nodes-rpa/nodes/Playwright/operations/runDesktopSteps.ts')).toContain('signingRequiredFor(policyState) ? SIGNING_REQUIRED_DESKTOP_REPAIR');
  });

  it('the person who asked is told the outcome: the workflow branches on it, a stopped run says the work was not done and what becomes of it, and no answer comes before the outcome', () => {
    const p = oneLine(section(AGENTS, 'Workflow patterns'));
    // The rule for agents.
    expect(p).toMatch(/\*\*A trigger's answer never says that the work is being done or is done before the bot's outcome is known\.\*\*/);
    expect(p).toMatch(/On a Form Trigger, answer after the run, at the end of each branch and before its \*\*Stop and Error\*\* \(a node after it never runs\): an n8n Form node with \*\*Page Type\*\* \*\*Form Ending\*\* whose text gives that outcome\. \*\*Respond When\*\* \*\*Form Is Submitted\*\* answers before the run: its text may say only that the request was received\./);
    expect(p).toMatch(/end each branch in a \*\*Respond to Webhook\*\* node that answers with the outcome/);
    // The three outcomes, each ending in something a person sees.
    expect(p).toMatch(/A run of the bot ends in one of three outcomes, and the workflow branches on it\. Each branch ends in something a person sees; `desktop-bot-with-repair` shows where/);
    for (const outcome of ['**Done**: the item on the RPA node\'s **Data** output.', '**Stopped, waiting for an approval**:', '**Failed**: the error output.']) expect(p, outcome).toContain(outcome);
    expect(p).toMatch(/Without that branch the run ends green, and nobody learns that the work was not done\./);
    // What becomes of the work: the truth of the code, and the words of the answer.
    expect(p).toMatch(/\*\*What becomes of work that was not done\.\*\* Nothing runs it again by itself\. The approval signs the repaired steps as the next version, and does not run the bot\./);
    expect(p).toMatch(/So the answer for "stopped" says three things: that the work was NOT done, that repaired steps wait for a person's approval by email, and what happens to this piece of work\./);
    expect(p).toContain("`Document 4711 was NOT posted. The app has changed, so the bot stopped before the step that posts, and nothing was written. Repaired steps wait for a person's approval by email. Once they are approved, send document 4711 again.`");
    expect(p).toMatch(/When a piece of work must not depend on someone sending it again, such as one document number typed into a form, put it in a work queue/);
    // The names it uses are the pattern's and the node's own.
    const pattern = read('packages/n8n-nodes-rpa/template-src/patterns/desktop-bot-with-repair/workflow.js');
    for (const name of ['Stopped before the end?', 'Not done, waits for approval', 'Get pending']) {
      expect(pattern, name).toContain(`name: '${name}'`);
      expect(p, name).toContain(`**${name}**`);
    }
    expect(read('packages/n8n-nodes-rpa/nodes/Playwright/description/queues.ts')).toContain("name: 'Add Queue Items'");
    // A stopped desktop repair gives no Data; RPA: Approve by email calls no workflow, so it runs no bot.
    expect(read('packages/n8n-nodes-rpa/nodes/Playwright/operations/runDesktopSteps.ts')).toContain("if (!r.completed) return { kind: 'ok', repaired };");
    const approve = JSON.parse(read('packages/n8n-nodes-rpa/templates/approve-by-email.json')) as { nodes: { type: string }[] };
    expect(approve.nodes.filter((n) => n.type === 'n8n-nodes-base.executeWorkflow')).toEqual([]);
  });

  it('a step that saves a file: no expectFile is needed for a repair, and only a save that is a write or looks like one is not run', async () => {
    const d = oneLine(section(AGENTS, 'Desktop bots'));
    expect(d).toMatch(/A step that saves a file needs no `expectFile` for a repair to work\./);
    expect(d).toMatch(/up to the first step that is a declared write or looks like one \(a click whose control or intent names save, send, submit and the like, or a key that is not plain navigation\), and only find that step's control/);
    expect(d).toMatch(/A save with neither \(for example "Click Export"\) does run in the proof, and when the proof completes, the file comes back\. So tick `write` on a step that saves over something or sends something; an export that only writes a new file may run in the proof/);
    // The example and the words are the engine's: Export does not look like a write, Save does, a declared write always stops.
    const { looksLikeWrite, firstStopIndex } = await import('../../engine/src/proposal/desktop.js');
    const click = (intent: string, name: string, write?: boolean) => ({ intent, click: { uia: { window: { title: 'App' }, path: [{ controlType: 'Button', name }] } }, ...(write ? { write: true } : {}) }) as never;
    expect(looksLikeWrite(click('Click Export', 'Export'))).toBe(false);
    expect(looksLikeWrite(click('Click Save', 'Save'))).toBe(true);
    const doc = (steps: unknown[]) => ({ surface: 'desktop', app: { exe: 'a.exe' }, steps }) as never;
    expect(firstStopIndex(doc([click('Click Export', 'Export')]))).toBe(1);
    expect(firstStopIndex(doc([click('Click Export', 'Export', true)]))).toBe(0);
    expect(firstStopIndex(doc([click('Click Save', 'Save')]))).toBe(0);
    expect(DESKTOP_VERBS).toContain('expectFile');
  });

  it('repairs go through a new version a person approves', () => {
    const r = oneLine(section(AGENTS, 'Repairs'));
    for (const re of [/explain/, /`steps`/, /`try`/, /`approve`/, /bot-with-repair/, /never change the active row/i]) expect(r, String(re)).toMatch(re);
  });

  it('desktop: both connections, and the four fields that move desktop-bot to RPA Control', () => {
    const d = oneLine(section(AGENTS, 'Desktop bots'));
    const pattern = (name: string) => read(`packages/n8n-nodes-rpa/template-src/patterns/${name}/workflow.js`);
    const display = read('packages/n8n-nodes-rpa/nodes/Playwright/description/runSteps.ts');
    expect(d).toMatch(/`n8n-nodes-rpa setup --windows` and the \*\*RPA Desktop Runner\*\* credential, or through RPA Control, with `n8n-nodes-rpa setup --control <url> --control-key-file <file>` and the \*\*RPA Control\*\* credential/);
    // desktop-bot binds RPA Desktop Runner and leaves Desktop Connection at its default, direct; queue-work-items goes through RPA Control.
    expect(pattern('desktop-bot')).toContain("rpaDesktopRunnerApi: newCredential('RPA Desktop Runner')");
    expect(pattern('desktop-bot')).not.toMatch(/desktopConnection/);
    expect(pattern('queue-work-items')).toContain("desktopConnection: 'control'");
    // The import form's workflow goes through RPA Control when the form passes it on; the pattern stays direct.
    expect(d).toMatch(/The workflow the import form hands over goes through RPA Control when the form passes RPA\s+Control on \(`setup --control <url> --control-key-file <file> --control-pool <pool>`/);
    expect(d).toMatch(/`desktop-bot` runs on the direct connection\./);
    expect(d).toMatch(/`queue-work-items` runs through RPA Control already/);
    // The four fields, by the names the node shows.
    for (const name of ["displayName: 'Desktop Connection'", "name: 'Through RPA Control'", "displayName: 'Machine or Pool'", "name: 'A Pool'", "name: 'One Machine'", "displayName: 'Pool Name'", "displayName: 'Machine Name'"]) {
      expect(display, name).toContain(name);
    }
    expect(d).toMatch(/\*\*Desktop Connection\*\* to \*\*Through RPA Control\*\*, the \*\*RPA Control\*\* credential \(`rpaControlApi`, bound by id\), \*\*Machine or Pool\*\* \(\*\*A Pool\*\*, or \*\*One Machine\*\* for one named machine\), and \*\*Pool Name\*\* or \*\*Machine Name\*\*/);
    expect(read('packages/n8n-nodes-rpa/credentials/RpaControlApi.credentials.ts')).toContain("name = 'rpaControlApi';");
    expect(section(AGENTS, 'Working through the n8n MCP')).toContain('`rpaControlApi` (RPA Control');
  });

  it('desktop: the TOTP Secret first, desktop steps through the import form', () => {
    const d = oneLine(section(AGENTS, 'Desktop bots'));
    const totp = d.search(/\*\*TOTP Secret\*\*/);
    expect(totp).toBeGreaterThan(-1);
    expect(totp).toBeLessThan(d.search(/`source` `app`/));
    expect(d).toMatch(/`try` refuses desktop steps: never send desktop steps with `approve` either/);
    expect(d).toMatch(/workflow new --pattern desktop-bot/);
  });
});

describe('the skill', () => {
  it('has valid frontmatter: its name is its folder, and a one-line description', () => {
    const m = /^---\n([\s\S]*?)\n---\n/.exec(SKILL);
    expect(m).not.toBeNull();
    const fields = Object.fromEntries(m![1].split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
    expect(Object.keys(fields)).toEqual(['name', 'description']);
    expect(fields.name).toBe('rpa-bot-builder');
    expect(fields.description.length).toBeGreaterThan(50);
    expect(fields.description.length).toBeLessThanOrEqual(1024);
    // A plain YAML scalar: no ": " or " #" inside, and no indicator character first.
    expect(fields.description).not.toMatch(/: | #/);
    expect(fields.description).not.toMatch(/^[-?:,[\]{}#&*!|>'"%@`]/);
  });

  it('lists what it forbids, and sends the agent to the guide', () => {
    for (const rule of RULES) {
      expect(oneLine(SKILL), String(rule)).toMatch(rule);
    }
    expect(SKILL).toMatch(/n8n-nodes-rpa@<version> guide/);
  });

  it('gives the whole path: the entry, check, try, approve, status, wire, explain, repair', () => {
    const work = oneLine(SKILL.slice(SKILL.indexOf('## The work')));
    const order = [/RPA: Coding agent access/, /steps check/, /`try`/, /`approve`/, /`status`/, /workflow new/, /explain/, /repair/i];
    const at = order.map((re) => work.search(re));
    for (const [i, n] of at.entries()) expect(n, String(order[i])).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
});

describe('the words they use', () => {
  it('promise nothing, and name RPA, not Playwright, except where Playwright itself is meant', () => {
    for (const [doc, text] of Object.entries(DOCS)) {
      expect(text, doc).not.toMatch(/\b(secure\w*|safe\w*|guarantee\w*)\b/i);
      // Stored identifiers keep the old name (Data Tables, credential types, the node type); Playwright code is a source.
      const rest = text.replace(/playwright_(steps|runs|\*)|playwright\w*Api\b|n8n-nodes-rpa\.playwright\b|Playwright code\b/g, '');
      expect(rest, doc).not.toMatch(/playwright/i);
    }
  });

  it('use example sites and addresses only: no real portal or person', () => {
    // Real names cannot be listed in a public test; every site and address in these files must be an example one.
    const allowed = /^(?:[\w-]+\.)*example\.com$|^github\.com$/;
    for (const [doc, text] of Object.entries(DOCS)) {
      for (const m of text.matchAll(/\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|ai|de|co|uk|ca|eu)\b/gi)) expect(m[0], doc).toMatch(allowed);
      for (const m of text.matchAll(/[\w.+-]+@([a-z][\w-]*(?:\.[a-z][\w-]*)+)/gi)) expect(m[1], doc).toBe('example.com');
    }
  });
});

describe('npx n8n-nodes-rpa guide', () => {
  let out = '';
  beforeEach(() => {
    out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => vi.restoreAllMocks());

  it('prints AGENTS.md, and with --skill the skill; --json gives the text as data', async () => {
    expect(await runCli(['guide'])).toBe(EXIT.ok);
    expect(out).toBe(`${AGENTS}\n`);
    out = '';
    expect(await runCli(['guide', '--skill'])).toBe(EXIT.ok);
    expect(out).toBe(`${SKILL}\n`);
    out = '';
    expect(await runCli(['guide', '--json'])).toBe(EXIT.ok);
    expect(JSON.parse(out)).toEqual({ ok: true, command: 'guide', data: { file: 'AGENTS.md', text: AGENTS } });
    out = '';
    expect(await runCli(['guide', '--skill', '--json'])).toBe(EXIT.ok);
    expect(JSON.parse(out)).toEqual({ ok: true, command: 'guide', data: { file: 'skills/rpa-bot-builder/SKILL.md', text: SKILL } });
  });

  it('with --steps prints the step reference, with --schema the step schema: an agent without web access has both', async () => {
    expect(await runCli(['guide', '--steps'])).toBe(EXIT.ok);
    expect(out).toBe(`${STEPS_MD}\n`);
    // The reference names what the rehearsal's agent missed: the clicks before a one-time code.
    expect(out).toMatch(/`totp\.via`/);
    out = '';
    expect(await runCli(['guide', '--steps', '--json'])).toBe(EXIT.ok);
    expect(JSON.parse(out)).toEqual({ ok: true, command: 'guide', data: { file: 'docs/reference/steps.md', text: STEPS_MD } });
    out = '';
    expect(await runCli(['guide', '--schema'])).toBe(EXIT.ok);
    expect(JSON.parse(out)).toEqual(JSON.parse(SCHEMA));
    out = '';
    expect(await runCli(['guide', '--schema', '--json'])).toBe(EXIT.ok);
    expect(JSON.parse(out).data).toEqual({ file: 'dist/schema/steps.schema.json', text: SCHEMA });
    out = '';
    expect(await runCli(['guide', '--steps', '--skill'])).toBe(EXIT.usage);
  });

  it('refuses an argument or an unknown flag as a usage error', async () => {
    for (const argv of [['guide', 'x'], ['guide', '--nope']]) expect(await runCli(argv), argv.join(' ')).toBe(EXIT.usage);
  });

  it('the built command prints the same, from its own bundle', async () => {
    const r = await run(['guide']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${AGENTS}\n`);
    expect((await run(['guide', '--skill'])).stdout).toBe(`${SKILL}\n`);
    expect((await run(['guide', '--steps'])).stdout).toBe(`${STEPS_MD}\n`);
    expect(JSON.parse((await run(['guide', '--schema'])).stdout)).toEqual(JSON.parse(SCHEMA));
  });
});
