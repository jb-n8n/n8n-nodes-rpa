// The command's subcommands (setup/cli.mts): help lists every one, an unknown one is a usage error (exit 1) that never
// echoes what was typed, --json gives the envelope, and `setup` is what it was: its --help is byte for byte today's.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noPlaywright, playwrightFolders } from '../scripts/no-playwright.mjs';
import { EXIT, respond, runCli } from '../setup/cli.mjs';
import { EXPLAIN_USAGE, GUIDE_USAGE, SITE_LOGIN_SHEET_USAGE, STEPS_CHECK_USAGE, WORKFLOW_COPY_ENTRY_USAGE, WORKFLOW_NEW_USAGE } from '../setup/options.mjs';
import { CLI, run } from './fixtures/fake-n8n-api.js';

let out = '';
let err = '';
beforeEach(() => {
  out = '';
  err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((err += String(chunk)), true));
});
afterEach(() => vi.restoreAllMocks());

const ROUTED = ['setup', 'steps check', 'explain', 'guide', 'workflow new', 'workflow copy-entry', 'site-login sheet', 'help'];

describe('npx n8n-nodes-rpa <command>', () => {
  it('help lists every subcommand, with the envelope and the exit codes', async () => {
    for (const argv of [['help'], ['--help'], ['-h']]) {
      out = '';
      expect(await runCli(argv)).toBe(EXIT.ok);
      for (const name of ROUTED) expect(out, argv.join(' ')).toMatch(new RegExp(`^  ${name}\\b`, 'm'));
      expect(out).toContain('--json');
      expect(out.replace(/\s+/g, ' ')).toMatch(/0 ok, 1 usage, 2 problems in the input, 4 a failed run explained/);
    }
  });

  it('help --json lists the same subcommands as data', async () => {
    expect(await runCli(['help', '--json'])).toBe(EXIT.ok);
    const env = JSON.parse(out);
    expect(env).toMatchObject({ ok: true, command: 'help' });
    expect(env.data.commands.map((c: { name: string }) => c.name)).toEqual(ROUTED);
    for (const c of env.data.commands) expect(c.usage).toMatch(/^npx n8n-nodes-rpa /);
  });

  it('help <command> prints that command\'s usage', async () => {
    expect(await runCli(['help', 'steps'])).toBe(EXIT.ok);
    expect(out).toMatch(/^Usage: npx n8n-nodes-rpa steps check <file>/);
  });

  it('help workflow lists both workflow commands, workflow new and workflow copy-entry', async () => {
    expect(await runCli(['help', 'workflow'])).toBe(EXIT.ok);
    expect(out).toMatch(/^Usage: npx n8n-nodes-rpa workflow new/);
    expect(out).toMatch(/\nUsage: npx n8n-nodes-rpa workflow copy-entry/);
    out = '';
    expect(await runCli(['help', 'workflow', '--json'])).toBe(EXIT.ok);
    expect(JSON.parse(out).data.commands.map((c: { name: string }) => c.name)).toEqual(['workflow new', 'workflow copy-entry']);
    out = '';
    expect(await runCli(['help', 'workflow', 'copy-entry', '--json'])).toBe(EXIT.ok);
    expect(JSON.parse(out).data.commands.map((c: { name: string }) => c.name)).toEqual(['workflow copy-entry']);
  });

  it('the exit codes the help gives apply to every command except setup, which keeps its own', async () => {
    expect(await runCli(['help'])).toBe(EXIT.ok);
    expect(out.replace(/\s+/g, ' ')).toMatch(/Exit codes \(every command except setup, which keeps its own as in 0\.1\.0\): 0 ok, 1 usage, 2 problems in the input, 4 a failed run explained \(explain\)\./);
  });

  it('an unknown subcommand, none, or steps without check: exit 1 USAGE, and what was typed is never echoed', async () => {
    for (const argv of [['sk-typed-secret-0123'], [], ['steps'], ['steps', 'sk-typed-secret-0123'], ['help', 'sk-typed-secret-0123']]) {
      out = '';
      err = '';
      expect(await runCli(argv), argv.join(' ')).toBe(EXIT.usage);
      expect(err).toMatch(/Usage: npx n8n-nodes-rpa/);
      expect(out + err).not.toContain('sk-typed-secret');
    }
    out = '';
    expect(await runCli(['sk-typed-secret-0123', '--json'])).toBe(EXIT.usage);
    const env = JSON.parse(out);
    expect(env).toEqual({ ok: false, command: 'unknown', error: { code: 'USAGE', message: expect.stringMatching(/^Unknown command/), fix: expect.stringMatching(/help/), decidedBy: 'agent' } });
    expect(out).not.toContain('sk-typed-secret');
  });

  it('guide prints the guide for agents (test/agents-doc.test.ts checks its text)', async () => {
    expect(await runCli(['guide'])).toBe(EXIT.ok);
    expect(out).toMatch(/^# AGENTS\.md/);
    out = '';
    expect(await runCli(['guide', '--json'])).toBe(EXIT.ok);
    expect(JSON.parse(out)).toMatchObject({ ok: true, command: 'guide' });
  });

  it('setup gets the line when setup comes before any other command\'s word, flags and their values first included', async () => {
    const setup = vi.fn(async () => 0);
    for (const argv of [['setup'], ['setup', '--help'], ['--verbose', 'setup'], ['--url', 'http://localhost:5678', 'setup']]) {
      setup.mockClear();
      expect(await runCli(argv, { setup })).toBe(0);
      expect(setup, argv.join(' ')).toHaveBeenCalledWith(argv);
    }
    // A file named setup after steps check or explain, and help about setup, are not setup's.
    setup.mockClear();
    for (const argv of [['steps', 'check', 'setup', '--json'], ['steps', 'check', '--json', 'setup'], ['explain', 'setup', '--json'], ['explain', '--json', 'setup'], ['help', 'setup'], ['--help', 'setup'], ['guide', 'setup']]) {
      out = '';
      const code = await runCli(argv, { setup });
      expect(setup, argv.join(' ')).not.toHaveBeenCalled();
      if (argv.includes('steps') || argv.includes('explain')) {
        expect(code).toBe(EXIT.problems);
        expect(JSON.parse(out).error.code).toBe('FILE_NOT_READ');
      }
    }
    out = '';
    expect(await runCli(['help', 'setup'], { setup })).toBe(EXIT.ok);
    expect(out).toMatch(/^Usage: npx n8n-nodes-rpa setup /);
  });
});

// Each offline command reads its own flags (setup/command.mts readArgs): --help answers with its usage, and an unknown flag
// is a usage error that says whether the command has flags that take a value.
const OFFLINE = [
  { argv: ['steps', 'check'], usage: STEPS_CHECK_USAGE, takesValues: true },
  { argv: ['explain'], usage: EXPLAIN_USAGE, takesValues: false },
  { argv: ['guide'], usage: GUIDE_USAGE, takesValues: false },
  { argv: ['workflow', 'new'], usage: WORKFLOW_NEW_USAGE, takesValues: true },
  { argv: ['workflow', 'copy-entry'], usage: WORKFLOW_COPY_ENTRY_USAGE, takesValues: true },
  { argv: ['site-login', 'sheet'], usage: SITE_LOGIN_SHEET_USAGE, takesValues: true },
];

describe('the offline commands\' flags', () => {
  it('--help and -h answer with the command\'s usage, as text and as data', async () => {
    for (const c of OFFLINE) {
      const command = c.argv.join(' ');
      for (const flag of ['--help', '-h']) {
        out = '';
        expect(await runCli([...c.argv, flag]), command).toBe(EXIT.ok);
        expect(out, command).toBe(`${c.usage}\n`);
        out = '';
        expect(await runCli([...c.argv, flag, '--json']), command).toBe(EXIT.ok);
        expect(JSON.parse(out), command).toEqual({ ok: true, command, data: { usage: c.usage } });
      }
    }
  });

  it('an unknown flag is a usage error with the command\'s usage, never echoing the flag', async () => {
    for (const c of OFFLINE) {
      const command = c.argv.join(' ');
      const message = c.takesValues ? 'Unknown option, or an option without its value.' : 'Unknown option.';
      out = '';
      err = '';
      expect(await runCli([...c.argv, '--sk-typed-secret-0123']), command).toBe(EXIT.usage);
      expect(err, command).toBe(`${message}\n\n${c.usage}\n`);
      out = '';
      expect(await runCli([...c.argv, '--sk-typed-secret-0123', '--json']), command).toBe(EXIT.usage);
      expect(JSON.parse(out), command).toEqual({
        ok: false, command, error: { code: 'USAGE', message, fix: 'Run npx n8n-nodes-rpa help for the commands and their options.', decidedBy: 'agent' },
      });
      expect(out + err).not.toContain('sk-typed-secret');
    }
  });

  it('help --help lists the commands, as help alone does', async () => {
    expect(await runCli(['help', '--help'])).toBe(EXIT.ok);
    const listed = out;
    out = '';
    expect(await runCli(['help'])).toBe(EXIT.ok);
    expect(listed).toBe(out);
  });
});

describe('respond: the envelope and the exit code', () => {
  const failed = (code: string) => ({ ok: false as const, command: 'x', error: { code, message: 'm', fix: 'f', decidedBy: 'agent' as const } });
  it('ok is 0, USAGE 1, RUN_FAILED 4, any other error 2', () => {
    expect(EXIT).toEqual({ ok: 0, usage: 1, problems: 2, runFailed: 4 });
    expect(respond({ ok: true, command: 'x', data: {} }, true)).toBe(0);
    expect(respond(failed('USAGE'), true)).toBe(1);
    expect(respond(failed('RUN_FAILED'), true)).toBe(4);
    expect(respond(failed('NOT_JSON'), true)).toBe(2);
  });
  it('--json prints one JSON line on stdout; without it, an error goes to stderr with its fix', () => {
    respond(failed('NOT_JSON'), true);
    expect(out.trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.parse(out)).toEqual(failed('NOT_JSON'));
    out = '';
    respond(failed('NOT_JSON'), false);
    expect(out).toBe('');
    expect(err).toBe('m\nFix: f\n');
  });
});

describe('the built command (dist/setup.mjs)', () => {
  it('setup --help is byte for byte what it was before the subcommands', async () => {
    const r = await run(['setup', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(readFileSync(new URL('./fixtures/setup-help.txt', import.meta.url), 'utf8'));
  });

  it('routes the subcommands, and bundles no Playwright', async () => {
    const help = await run(['help']);
    expect(help.code).toBe(0);
    for (const name of ROUTED) expect(help.stdout).toMatch(new RegExp(`^  ${name}\\b`, 'm'));
    expect((await run(['nope'])).code).toBe(1);
    expect(readFileSync(CLI, 'utf8')).not.toMatch(/playwright-core/);
  });

  it('the build stops at the first import of Playwright, with the reason', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rpa-no-playwright-'));
    try {
      const entry = join(dir, 'entry.mjs');
      writeFileSync(entry, "import { chromium } from 'playwright-core';\nconsole.log(chromium);\n");
      const bundle = build({ root: dir, configFile: false, logLevel: 'silent', plugins: [noPlaywright], build: { ssr: entry, write: false } });
      await expect(bundle).rejects.toThrow(/dist\/setup\.mjs reaches Playwright \(playwright-core, from .*entry\.mjs\)/);
      expect(playwrightFolders(['/x/node_modules/fflate', '/x/node_modules/playwright-core', '/x/node_modules/@playwright/test'])).toEqual(['/x/node_modules/playwright-core', '/x/node_modules/@playwright/test']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
