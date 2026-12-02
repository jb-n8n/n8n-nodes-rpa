// What the offline commands read and write (setup/command.mts): a file that is a folder, missing or too large, JSON
// with a byte order mark, an MCP tool's answer without usable text, and --out. Each command answers in its own words:
// the envelopes are pinned here as they are.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_IMPORT_JSON_BYTES } from '../../engine/src/import/read.js';
import { EXIT, runCli } from '../setup/cli.mjs';
import { loadEntryTemplate } from '../setup/entry.mjs';

const dir = mkdtempSync(join(tmpdir(), 'rpa-cli-input-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const folder = join(dir, 'a-folder');
mkdirSync(folder);
const missing = join(dir, 'missing.json');
let n = 0;
/** A file of `bytes` bytes (sparse: nothing is written). */
const sized = (bytes: number) => {
  const path = join(dir, `large-${n++}.json`);
  writeFileSync(path, '');
  truncateSync(path, bytes);
  return path;
};
const file = (content: string) => {
  const path = join(dir, `input-${n++}.json`);
  writeFileSync(path, content);
  return path;
};

let out = '';
beforeEach(() => {
  out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

async function envelope(argv: string[]) {
  out = '';
  const code = await runCli([...argv, '--json']);
  return { code, env: JSON.parse(out) };
}
const failed = (command: string, code: string, message: string, fix: string, decidedBy = 'agent') => ({ ok: false, command, error: { code, message, fix, decidedBy } });

const COPY_ARGS = ['--name', 'RPA: Coding agent access (Lakeside)', '--site-login-id', 'Site2bbbbbbbbbbb', '--site-login-name', 'Lakeside'];

describe('the file a command reads', () => {
  it('steps check: a folder, a missing file, a file too large', async () => {
    const fix = 'Give the path of a step document, such as bot.steps.json.';
    expect(await envelope(['steps', 'check', folder])).toEqual({ code: EXIT.problems, env: failed('steps check', 'FILE_NOT_READ', 'The step document is not a file.', fix) });
    expect(await envelope(['steps', 'check', missing])).toEqual({
      code: EXIT.problems, env: failed('steps check', 'FILE_NOT_READ', 'The step document could not be read: there is no such file, or this user may not read it.', fix),
    });
    expect(await envelope(['steps', 'check', sized(MAX_IMPORT_JSON_BYTES + 1)])).toEqual({
      code: EXIT.problems,
      env: failed('steps check', 'FILE_TOO_LARGE', `The step document is larger than ${MAX_IMPORT_JSON_BYTES / 1024 / 1024} MiB, so it was not read (as Import steps).`, 'Give a smaller step document: at most 200 steps.'),
    });
  });

  it('explain: a folder, a missing file, a file too large', async () => {
    const notRead = failed('explain', 'FILE_NOT_READ', 'The file could not be read: there is no such file, or this user may not read it.', 'Give the path of the file that holds what get_workflow_execution returned, or - to read it from standard input.');
    expect(await envelope(['explain', folder])).toEqual({ code: EXIT.problems, env: notRead });
    expect(await envelope(['explain', missing])).toEqual({ code: EXIT.problems, env: notRead });
    expect(await envelope(['explain', sized(64 * 1024 * 1024 + 1)])).toEqual({
      code: EXIT.problems,
      env: failed('explain', 'FILE_TOO_LARGE', 'The input is larger than 64 MiB, so it was not read.', "Read the execution with the RPA node's data only: includeData true, nodeNames with the RPA node's name, truncateData 1."),
    });
  });

  it('workflow copy-entry: a folder, a missing file, a file too large', async () => {
    const fix = "Give the file you saved get_workflow_details' answer in.";
    expect(await envelope(['workflow', 'copy-entry', folder, ...COPY_ARGS])).toEqual({
      code: EXIT.problems, env: failed('workflow copy-entry', 'FILE_NOT_READ', 'The file could not be read: it is missing, or it is a folder.', fix),
    });
    expect(await envelope(['workflow', 'copy-entry', missing, ...COPY_ARGS])).toEqual({
      code: EXIT.problems, env: failed('workflow copy-entry', 'FILE_NOT_READ', 'The file could not be read: it is missing, or this user may not read it.', fix),
    });
    expect(await envelope(['workflow', 'copy-entry', sized(4 * 1024 * 1024 + 1), ...COPY_ARGS])).toEqual({
      code: EXIT.problems, env: failed('workflow copy-entry', 'FILE_TOO_LARGE', 'The file is too large for an entry (over 4 MB).', fix),
    });
  });

  it('site-login sheet --from: a folder, a missing file, a file too large', async () => {
    const fix = "Give the path of a file that holds the try's answer.";
    expect(await envelope(['site-login', 'sheet', '--from', folder])).toEqual({ code: EXIT.problems, env: failed('site-login sheet', 'FILE_NOT_READ', 'The --from file is not a file.', fix) });
    expect(await envelope(['site-login', 'sheet', '--from', missing])).toEqual({
      code: EXIT.problems, env: failed('site-login sheet', 'FILE_NOT_READ', 'The --from file could not be read: there is no such file, or this user may not read it.', fix),
    });
    expect(await envelope(['site-login', 'sheet', '--from', sized(1024 * 1024 + 1)])).toEqual({
      code: EXIT.problems, env: failed('site-login sheet', 'FILE_TOO_LARGE', 'The --from file is too large for a try result (over 1 MB).', "Give the try's answer alone, as RPA: Coding agent access returned it."),
    });
  });

  it('one code per condition across every command: FILE_NOT_READ and FILE_TOO_LARGE, never NOT_READ or TOO_LARGE', () => {
    const setupDir = join(__dirname, '..', 'setup');
    for (const name of readdirSync(setupDir).filter((f) => f.endsWith('.mts'))) {
      expect(readFileSync(join(setupDir, name), 'utf8'), name).not.toMatch(/'(NOT_READ|TOO_LARGE)'/);
    }
  });

  it('JSON with a byte order mark is read as JSON', async () => {
    const steps = file(`\uFEFF${JSON.stringify({ startUrl: 'https://example.com/', steps: [{ intent: 'Open the home page', goto: 'https://example.com/' }] })}`);
    expect((await envelope(['steps', 'check', steps])).env.ok).toBe(true);
    const tryResult = file(`\uFEFF${JSON.stringify({ ok: true, command: 'try', data: { siteLoginNeeds: { sites: ['example.com'] } } })}`);
    expect((await envelope(['site-login', 'sheet', '--from', tryResult])).env.ok).toBe(true);
    expect((await envelope(['explain', file(`\uFEFF${JSON.stringify({ rows: [] })}`)])).env.error.code).toBe('NO_RPA_FAILURE');
  });
});

describe('an MCP tool\'s answer without usable text', () => {
  it('workflow copy-entry says which: no text, or text that is not JSON', async () => {
    const fix = 'Read the entry with get_workflow_details({ workflowId: "<the entry\'s id>" }), save its whole answer to a file, and give that file.';
    const notEntry = (why: string) => failed('workflow copy-entry', 'NOT_THE_ENTRY', `This is not RPA: Coding agent access as get_workflow_details returns it: ${why}.`, fix);
    expect(await envelope(['workflow', 'copy-entry', file(JSON.stringify({ content: [{ type: 'image' }] })), ...COPY_ARGS])).toEqual({ code: EXIT.problems, env: notEntry('it holds no workflow') });
    expect(await envelope(['workflow', 'copy-entry', file(JSON.stringify({ content: [{ type: 'text', text: 'not json' }] })), ...COPY_ARGS])).toEqual({ code: EXIT.problems, env: notEntry('its text is not JSON') });
  });

  it('explain: not an execution', async () => {
    const notExecution = failed(
      'explain', 'NOT_AN_EXECUTION', 'This is not an n8n execution or run log rows.',
      'Give what get_workflow_execution returned ({ execution, data }), the REST API\'s execution, or the rows get_data_table_rows returned from playwright_runs.',
    );
    for (const answer of [{ content: [] }, { content: [{ type: 'text', text: 'not json' }] }]) {
      expect(await envelope(['explain', file(JSON.stringify(answer))])).toEqual({ code: EXIT.problems, env: notExecution });
    }
  });
});

describe('--out', () => {
  it('an empty name is a usage error; a missing folder is FILE_NOT_WRITTEN', async () => {
    const entryArgs = ['workflow', 'copy-entry', file(JSON.stringify({ workflow: loadEntryTemplate() })), ...COPY_ARGS];
    const notWritten = (command: string) => failed(command, 'FILE_NOT_WRITTEN', 'The --out file could not be written: its folder is missing, or this user may not write there.', 'Give a file in a folder this user may write to.');
    const usage = (command: string) => ({ ok: false, command, error: { code: 'USAGE', message: '--out needs a file name.', fix: 'Run npx n8n-nodes-rpa help for the commands and their options.', decidedBy: 'agent' } });
    const newArgs = ['workflow', 'new', '--pattern', 'one-bot-schedule', '--bot', 'Orders'];
    expect(await envelope([...newArgs, '--out', ' '])).toEqual({ code: EXIT.usage, env: usage('workflow new') });
    expect(await envelope([...newArgs, '--out', join(dir, 'no-such-folder', 'x.js')])).toEqual({ code: EXIT.problems, env: notWritten('workflow new') });
    expect(await envelope([...entryArgs, '--out', ' '])).toEqual({ code: EXIT.usage, env: usage('workflow copy-entry') });
    expect(await envelope([...entryArgs, '--out', join(dir, 'no-such-folder', 'x.js')])).toEqual({ code: EXIT.problems, env: notWritten('workflow copy-entry') });
    const taken = file('');
    expect(await envelope([...entryArgs, '--out', taken])).toEqual({
      code: EXIT.problems,
      env: failed('workflow copy-entry', 'FILE_EXISTS', 'The --out file is there already: workflow copy-entry never writes over a file.', 'Give the name of a new file, or remove that one first.'),
    });
  });
});
