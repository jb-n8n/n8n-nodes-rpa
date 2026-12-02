#!/usr/bin/env node
// The outcome of ci.yml's `test` job, the one required check for the jobs it needs. GitHub skips a job whose need failed,
// and a skipped required check counts as passed, so the outcome is decided here from each need's result, never from
// GitHub's default:
//   - `changes` must have succeeded (when it did not, the jobs ran as if everything changed, and this still fails);
//   - a job that has a class must have succeeded, or have been skipped while `changes` succeeded and said its class is
//     false (a filter skip); skipped for any other reason (its own need failed), failed or cancelled fails;
//   - a job without a class must have succeeded.
// Usage: NEEDS='${{ toJSON(needs) }}' ci-result.mjs <job>[:<class>] ...   (every need of the job must be named)
// .github/scripts/test/ci-result.test.mjs tests it.
import { pathToFileURL } from 'node:url';

export function decide(needs, specs) {
  const lines = [];
  let ok = true;
  const fail = (line) => {
    ok = false;
    lines.push(`FAIL ${line}`);
  };
  const changes = needs.changes;
  if (!changes) fail('changes: not a need of this job');
  else if (changes.result !== 'success') fail(`changes: ${changes.result} (every class counts as changed)`);
  else lines.push('ok   changes: success');
  const named = new Set(['changes']);
  for (const spec of specs) {
    const [job, cls] = spec.split(':');
    named.add(job);
    const need = needs[job];
    if (!need) {
      fail(`${job}: not a need of this job`);
      continue;
    }
    const { result } = need;
    if (result === 'success') lines.push(`ok   ${job}: success`);
    else if (result === 'skipped' && cls && changes?.result === 'success' && changes.outputs?.[cls] === 'false') {
      lines.push(`ok   ${job}: skipped (nothing it reads changed: ${cls}=false)`);
    } else if (result === 'skipped') {
      const said = changes?.outputs?.[cls ?? ''];
      fail(`${job}: skipped, not by the change filter (${cls ? `${cls}=${said ?? 'unknown'}` : 'it has no class'}, changes ${changes?.result ?? 'missing'})`);
    } else fail(`${job}: ${result}`);
  }
  for (const job of Object.keys(needs)) if (!named.has(job)) fail(`${job}: a need this script was not told about`);
  return { ok, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let needs;
  try {
    needs = JSON.parse(process.env.NEEDS ?? '');
  } catch {
    console.log('::error::NEEDS is not the JSON of the needs context');
    process.exit(1);
  }
  const { ok, lines } = decide(needs, process.argv.slice(2));
  for (const line of lines) console.log(line.startsWith('FAIL') ? `::error::${line}` : line);
  process.exit(ok ? 0 : 1);
}
