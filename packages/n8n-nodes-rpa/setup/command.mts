// What the offline commands (every one but setup) share: reading their flags, answering --help, a failure envelope,
// reading the file they are given and its JSON, unwrapping an n8n MCP tool's answer, and writing --out.
import { closeSync, constants, fstatSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { usageError, type EnvelopeError, type Outcome } from './envelope.mjs';

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

type Flag = { type: 'string'; multiple?: boolean } | { type: 'boolean' };
type Values<F extends Record<string, Flag>> = {
  [K in keyof F]?: F[K] extends { multiple: true } ? string[] : F[K]['type'] extends 'string' ? string : boolean;
} & { json?: boolean; help?: boolean };

/**
 * A command's flags: its own (`flags`), with --json and --help (-h), which every command takes. A usage error when a
 * flag is unknown, or (for a command with flags that take a value) given without its value.
 */
export function readArgs<F extends Record<string, Flag>>(
  command: string, argv: string[], usage: string, flags: F = {} as F,
): { values: Values<F>; positionals: string[] } | Outcome {
  const options: ParseArgsOptionsConfig = { json: { type: 'boolean' }, ...flags, help: { type: 'boolean', short: 'h' } };
  try {
    const { values, positionals } = parseArgs({ args: argv, options, strict: true, allowPositionals: true });
    return { values: values as Values<F>, positionals };
  } catch {
    const takesValues = Object.values(flags).some((f) => f.type === 'string');
    return usageError(command, takesValues ? 'Unknown option, or an option without its value.' : 'Unknown option.', usage);
  }
}

/** A command's answer to --help: its usage, as data and as text. */
export const usageAnswer = (command: string, usage: string): Outcome => ({ env: { ok: true, command, data: { usage } }, text: usage });

/** A command's failure: its code, message and fix, and who acts on the fix (the agent unless said). */
export const failure = (command: string, code: string, message: string, fix: string, decidedBy: EnvelopeError['decidedBy'] = 'agent'): Outcome => ({
  env: { ok: false, command, error: { code, message, fix, decidedBy } },
});

/**
 * A file's text, or the command's answer when it was not read: `notFile` (a folder, say), `tooLarge` (over `maxBytes`),
 * or `unreadable` (no such file, or this user may not read it). The path is opened once, and checked and read through
 * that handle: what is not a regular file is never read, a file put in its place meanwhile is never the one read, and
 * more than `maxBytes` read is `tooLarge`.
 */
export function readTextFile(path: string, maxBytes: number, notRead: { notFile: Outcome; tooLarge: Outcome; unreadable: Outcome }): string | Outcome {
  let fd: number;
  try {
    // Non-blocking, so that opening a named pipe does not wait for a writer (it is then not a file).
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EISDIR') return notRead.notFile;
    // Nothing is opened or read after this: it only picks the answer for a folder or a pipe this user may not open.
    try {
      return statSync(path).isFile() ? notRead.unreadable : notRead.notFile;
    } catch {
      return notRead.unreadable;
    }
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return notRead.notFile;
    if (stat.size > maxBytes) return notRead.tooLarge;
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const got = readSync(fd, chunk, 0, chunk.length, null);
      if (got === 0) break;
      size += got;
      if (size > maxBytes) return notRead.tooLarge;
      chunks.push(chunk.subarray(0, got));
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return notRead.unreadable;
  } finally {
    closeSync(fd);
  }
}

/**
 * Standard input's text, read as `readTextFile` reads a file: `tooLarge` as soon as more than `maxBytes` came in (the
 * rest is not read), `unreadable` when it cannot be read.
 */
export async function readStdinText(maxBytes: number, notRead: { tooLarge: Outcome; unreadable: Outcome }): Promise<string | Outcome> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) return notRead.tooLarge;
      chunks.push(chunk);
    }
  } catch {
    return notRead.unreadable;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The JSON in a file's text (a byte order mark at its start is left out), or undefined when it is not JSON. */
export function parseJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text.replace(/^\uFEFF/, '')) as unknown };
  } catch {
    return undefined;
  }
}

/**
 * What an n8n MCP tool's whole answer holds: its structuredContent, or the JSON in its first text content. Anything
 * that is not such an answer is given back as it is. `noText` when the answer has neither, `notJson` when its text is
 * not JSON.
 */
export function toolAnswer(input: unknown): { value: unknown } | { problem: 'noText' | 'notJson' } {
  if (!isObj(input) || !(isObj(input.structuredContent) || Array.isArray(input.content))) return { value: input };
  if (isObj(input.structuredContent)) return { value: input.structuredContent };
  const text = (input.content as unknown[]).map((c) => (isObj(c) && c.type === 'text' && typeof c.text === 'string' ? c.text : undefined)).find((t) => t !== undefined);
  if (text === undefined) return { problem: 'noText' };
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return { problem: 'notJson' };
  }
}

/**
 * Writes `content` to the new file --out names, never over a file: the file is created only if nothing is there, in one
 * step, so also not over one that appears meanwhile. The command's answer when it did not; undefined when it wrote it.
 */
export function writeNewFile(command: string, usage: string, out: string, content: string): Outcome | undefined {
  if (!out.trim()) return usageError(command, '--out needs a file name.', usage);
  try {
    writeFileSync(out, content, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return failure(command, 'FILE_EXISTS', `The --out file is there already: ${command} never writes over a file.`, 'Give the name of a new file, or remove that one first.');
    return failure(command, 'FILE_NOT_WRITTEN', 'The --out file could not be written: its folder is missing, or this user may not write there.', 'Give a file in a folder this user may write to.');
  }
  return undefined;
}
