// The command's subcommands (setup/cli.mts): help lists every one, an unknown one is a usage error (exit 1) that never
// echoes what was typed, --json gives the envelope, and `setup` is what it was: its --help is byte for byte today's.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXIT, respond, runCli } from '../setup/cli.mjs';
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

const ROUTED = ['setup', 'steps check', 'guide', 'help'];

describe('npx n8n-nodes-rpa <command>', () => {
  it('help lists every subcommand, with the envelope and the exit codes', async () => {
    for (const argv of [['help'], ['--help'], ['-h']]) {
      out = '';
      expect(await runCli(argv)).toBe(EXIT.ok);
      for (const name of ROUTED) expect(out, argv.join(' ')).toMatch(new RegExp(`^  ${name}\\b`, 'm'));
      expect(out).toContain('--json');
      expect(out).toMatch(/0 ok, 1 usage, 2 problems in the input/);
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

  it('guide: a placeholder until the guide arrives', async () => {
    expect(await runCli(['guide'])).toBe(EXIT.ok);
    expect(out).toMatch(/the agent guide arrives in a later version/i);
    out = '';
    expect(await runCli(['guide', '--json'])).toBe(EXIT.ok);
    expect(JSON.parse(out)).toMatchObject({ ok: true, command: 'guide' });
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
});
