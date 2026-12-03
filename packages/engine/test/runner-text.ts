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
