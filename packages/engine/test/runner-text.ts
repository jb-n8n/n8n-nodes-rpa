// The runner's own words, read from its source, so the engine's parsing of them is tested against the real text.
import { readFileSync } from 'node:fs';

const SOURCE = new URL('../../../desktop/runner/src/Rpa.Runner.Core/RunnerService.cs', import.meta.url);

/**
 * The refusal CheckProbe throws for a command while the policy lists no write control of the app, as the runner sends
 * it (with its `policy_refused: ` prefix): `exe` null is the runner's fallback, "this app".
 */
export function noWriteControlRefusal(exe: string | null): string {
  const line = readFileSync(SOURCE, 'utf8').split('\n').find((l) => l.includes('the policy lists no write control of'));
  const literal = line && /\$"(.*)"\);\s*$/.exec(line)?.[1];
  if (!literal) throw new Error('the runner no longer says "the policy lists no write control of": update the engine\'s NO_WRITE_CONTROL_REFUSAL');
  return `policy_refused: ${literal.replace('{exe ?? "this app"}', exe ?? 'this app')}`;
}

/** The refusal CheckProbe throws for a command whose name has no letter (an icon-only button), as the runner sends it. */
export function namelessCommandRefusal(): string {
  const line = readFileSync(SOURCE, 'utf8').split('\n').find((l) => l.includes('its name has no letter'));
  const literal = line && /PolicyRefused\("(.*)"\);\s*$/.exec(line)?.[1];
  if (!literal) throw new Error('the runner no longer says "its name has no letter": update namelessCommandRefusal');
  return `policy_refused: ${literal}`;
}

const GRID_READER =new URL('../../../desktop/runner/src/Rpa.Runner.Core/Ui/GridReader.cs', import.meta.url);

/**
 * One of GridReader's sentences (TooManyRows, RowsItSays, TooManyColumns, TooMuchText, NoRows, Unnumbered …) with its
 * {0}, {1} … filled in, as the runner formats it: the fake runner's table.read answers with the runner's own words.
 */
export function gridText(name: string, ...args: (string | number)[]): string {
  const source = readFileSync(GRID_READER, 'utf8');
  const one = new RegExp(`public const string ${name} =\\s*"((?:[^"\\\\]|\\\\.)*)";`).exec(source)?.[1];
  if (one === undefined) throw new Error(`GridReader.cs no longer has the sentence ${name}`);
  return one.replace(/\{(\d+)\}/g, (_, i: string) => String(args[Number(i)]));
}
