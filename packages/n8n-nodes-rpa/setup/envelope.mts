// The envelope every command but setup answers with (--json), its exit codes, and printing it. A leaf of the command
// modules: cli.mts routes to the commands, and each command builds its Outcome with these.
import { CLI_USAGE } from './options.mjs';

export const EXIT = { ok: 0, usage: 1, problems: 2, runFailed: 4 } as const;

export interface EnvelopeError {
  code: string;
  message: string;
  fix: string;
  /** Who acts on the fix: the agent itself, or a person it asks. */
  decidedBy: 'agent' | 'person';
}
/** What a command answers. A failure may carry the data that explains it (steps check: every problem). */
export type Envelope<T> = { ok: true; command: string; data: T } | { ok: false; command: string; error: EnvelopeError; data?: T };

/** A command's answer, and what it prints without --json. */
export interface Outcome {
  env: Envelope<unknown>;
  text?: string;
  /** A command whose exit codes differ from exitOf's (check layout: 1 for findings, 2 when it could not look). */
  exit?: number;
}

/** The exit code of an envelope: 0 ok, 1 a usage error, 4 a run that failed (explain), 2 any other problem in the input. */
function exitOf(env: Envelope<unknown>): number {
  if (env.ok) return EXIT.ok;
  if (env.error.code === 'USAGE') return EXIT.usage;
  if (env.error.code === 'RUN_FAILED') return EXIT.runFailed;
  return EXIT.problems;
}

/**
 * Prints an envelope: with --json one line of JSON on stdout; else `text` (stdout when ok, stderr when not), or for a
 * failure without text its message and fix. Returns the exit code.
 */
export function respond<T>(env: Envelope<T>, json: boolean, text?: string): number {
  if (json) process.stdout.write(`${JSON.stringify(env)}\n`);
  else if (env.ok) {
    if (text !== undefined) process.stdout.write(`${text}\n`);
  } else process.stderr.write(`${text ?? `${env.error.message}\nFix: ${env.error.fix}`}\n`);
  return exitOf(env);
}

/** Text from a file or a document, fit for one line on a terminal: control characters and line separators removed. */
export const printable = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '');

/** A usage error: the message, then the usage text (without --json). Never names what was typed. */
export function usageError(command: string, message: string, usage = CLI_USAGE): Outcome {
  return {
    env: { ok: false, command, error: { code: 'USAGE', message, fix: 'Run npx n8n-nodes-rpa help for the commands and their options.', decidedBy: 'agent' } },
    text: `${message}\n\n${usage}`,
  };
}
