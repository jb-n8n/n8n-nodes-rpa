// `npx n8n-nodes-rpa steps check <file>`: the engine's checkDocument on a step document read from a file. Offline:
// the file is only read. The engine's parser is bundled into dist/setup.mjs from its own files (never the engine's
// index, which reaches Playwright; scripts/build-setup.mjs stops the build if anything does).
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { MAX_IMPORT_JSON_BYTES } from '../../engine/src/import/read.js';
import { checkDocument, type DocumentCheck, type Problem } from '../../engine/src/steps/check.js';
import { printable, usageError, type Outcome } from './envelope.mjs';
import { STEPS_CHECK_USAGE } from './options.mjs';

const COMMAND = 'steps check';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const failed = (code: string, message: string, fix: string): Outcome => ({ env: { ok: false, command: COMMAND, error: { code, message, fix, decidedBy: 'agent' } } });

function lineOf(p: Problem): string {
  const where = [p.step !== undefined ? `step ${p.step}` : 'the document', ...(p.field ? [printable(p.field)] : [])].join(', ');
  return `  ${p.level}, ${where}: ${printable(p.message)}${p.fix ? `\n    Fix: ${printable(p.fix)}` : ''}`;
}

/** The text form: the count, each problem, and how far a try runs the steps (when there is no error). */
function textOf(r: DocumentCheck): string {
  const errors = r.problems.filter((p) => p.level === 'error').length;
  const warnings = r.problems.length - errors;
  const counts = [errors ? plural(errors, 'error') : '', warnings ? plural(warnings, 'warning') : ''].filter(Boolean).join(' and ');
  const lines = [`${plural(r.steps, `${r.surface} step`)}: ${counts || 'no problems'}.`, ...r.problems.map(lineOf)];
  if (errors) return lines.join('\n');
  if (r.surface === 'desktop') lines.push('A try runs no step: a desktop step set goes to approval as written.');
  else {
    const { upTo, notTried } = r.tryable;
    lines.push(upTo === 0 ? 'A try runs no step.' : upTo === r.steps ? 'A try runs every step.' : `A try runs steps 1 to ${upTo}.`);
    for (const n of notTried) lines.push(`Not tried: step ${n.step}: ${n.why}`);
  }
  return lines.join('\n');
}

/** Reads the file: its JSON, or why not. */
function readDocument(path: string): { doc: unknown } | Outcome {
  let text: string;
  try {
    if (!statSync(path).isFile()) return failed('FILE_NOT_READ', 'The step document is not a file.', 'Give the path of a step document, such as bot.steps.json.');
    if (statSync(path).size > MAX_IMPORT_JSON_BYTES) return failed('TOO_LARGE', `The step document is larger than ${MAX_IMPORT_JSON_BYTES / 1024 / 1024} MiB, so it was not read (as Import steps).`, 'Give a smaller step document: at most 200 steps.');
    text = readFileSync(path, 'utf8');
  } catch {
    return failed('FILE_NOT_READ', 'The step document could not be read: there is no such file, or this user may not read it.', 'Give the path of a step document, such as bot.steps.json.');
  }
  try {
    return { doc: JSON.parse(text.replace(/^\uFEFF/, '')) as unknown };
  } catch {
    return failed('NOT_JSON', 'The step document is not valid JSON.', 'Give the steps as JSON, as Run Steps takes them: { "startUrl": "https://…", "steps": [ … ] }.');
  }
}

/** `steps check` with its arguments (after `steps check`). */
export function stepsCheck(argv: string[]): Outcome {
  let values: { 'start-url'?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { json: { type: 'boolean' }, 'start-url': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
      strict: true,
      allowPositionals: true,
    }));
  } catch {
    return usageError(COMMAND, 'Unknown option, or an option without its value.', STEPS_CHECK_USAGE);
  }
  if (values.help) return { env: { ok: true, command: COMMAND, data: { usage: STEPS_CHECK_USAGE } }, text: STEPS_CHECK_USAGE };
  if (positionals.length !== 1) return usageError(COMMAND, 'Give one step document: npx n8n-nodes-rpa steps check <file>.', STEPS_CHECK_USAGE);
  const startUrl = values['start-url'];
  if (startUrl !== undefined && !/^https?:\/\//i.test(startUrl)) return usageError(COMMAND, '--start-url must be an absolute http(s) address.', STEPS_CHECK_USAGE);

  const read = readDocument(positionals[0]);
  if ('env' in read) return read;
  const result = checkDocument(read.doc, startUrl !== undefined ? { startUrl } : {});
  const text = textOf(result);
  const errors = result.problems.filter((p) => p.level === 'error');
  if (!errors.length) return { env: { ok: true, command: COMMAND, data: result }, text };
  return {
    env: {
      ok: false,
      command: COMMAND,
      error: {
        code: 'STEP_PROBLEMS',
        message: `${plural(errors.length, 'error')} in the steps; the first: ${errors[0].message}`,
        fix: 'Fix each problem in data.problems (its step and field), then run steps check again.',
        decidedBy: 'agent',
      },
      data: result,
    },
    text,
  };
}
