// AGENTS.md and the builder skill are what a coding agent reads before it builds a bot: these tests keep every command
// and flag they name real, their rules in place, their example output what the command prints, and `guide` printing
// them. Commands that are not built yet may be named only in a paragraph that says they are coming.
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
const DOCS = { 'AGENTS.md': AGENTS, 'the skill': SKILL } as const;

/** Commands the plan adds later (Tasks 5 and 6): named only where the paragraph says they are coming. */
const COMING = ['explain', 'workflow new', 'site-login sheet'];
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
    const known = [...ROUTED, ...COMING].sort((a, b) => b.length - a.length);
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
  /never add, edit or run a Sign Steps node, or bind RPA Step Signing to one/i,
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
  it('every n8n-nodes-rpa command they name is routed, or said to be coming, and its flags are in its usage', () => {
    for (const [doc, text] of Object.entries(DOCS)) {
      let seen = 0;
      for (const p of paragraphs(text)) {
        for (const inv of invocations(p)) {
          // `npx n8n-nodes-rpa@<version> <command>` names no command.
          if (!inv.words) continue;
          seen++;
          expect(inv.name, `${doc}: n8n-nodes-rpa ${inv.words}`).toBeDefined();
          if (COMING.includes(inv.name!)) {
            expect(p, `${doc}: n8n-nodes-rpa ${inv.name} is not built yet, so its paragraph says it is coming`).toMatch(/\bcoming\b/i);
            continue;
          }
          for (const flag of inv.flags) expect(usageOf(inv.name!), `${doc}: n8n-nodes-rpa ${inv.name} ${flag}`).toMatch(new RegExp(`${flag}\\b`));
        }
      }
      expect(seen, doc).toBeGreaterThan(doc === 'AGENTS.md' ? 10 : 1);
    }
  });

  it('every --flag they name is in a usage text', () => {
    for (const [doc, text] of Object.entries(DOCS)) {
      for (const p of paragraphs(text)) {
        if (/\bcoming\b/i.test(p)) continue;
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
  it('has its sections in order, the ones not built yet marked coming', () => {
    const headings = AGENTS.match(/^## .+$/gm)!.map((h) => h.slice(3));
    expect(headings).toEqual([
      'What this package does',
      'The rules',
      'What the person sets up',
      'Writing steps',
      'Checking steps: steps check',
      'Working through the n8n MCP',
      'Trying steps on the site (coming)',
      'Sending steps for approval (coming)',
      'Reading a failure (coming)',
      'Workflow patterns (coming)',
    ]);
  });

  it('says that approval is the one human step, and holds the rules', () => {
    expect(section(AGENTS, 'What this package does')).toMatch(/one human step is approval/i);
    const rules = section(AGENTS, 'The rules');
    for (const rule of RULES) {
      expect(oneLine(rules), String(rule)).toMatch(rule);
    }
  });

  it('orders the person\'s checklist by IT lead time', () => {
    const list = section(AGENTS, 'What the person sets up');
    const order = [/MCP server, connected as the owner/, /browser service/i, /RPA Site Login for each site/, /approval by email/i, /One-Time Code Workflow/, /The approver/];
    const at = order.map((re) => list.search(re));
    for (const [i, n] of at.entries()) expect(n, String(order[i])).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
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

  it('refuses an argument or an unknown flag as a usage error', async () => {
    for (const argv of [['guide', 'x'], ['guide', '--nope']]) expect(await runCli(argv), argv.join(' ')).toBe(EXIT.usage);
  });

  it('the built command prints the same, from its own bundle', async () => {
    const r = await run(['guide']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${AGENTS}\n`);
    expect((await run(['guide', '--skill'])).stdout).toBe(`${SKILL}\n`);
  });
});
