// Every test the root `test` script runs (`pnpm test`, serially, on a laptop) also runs in some job of ci.yml, which
// splits it: a clause added to the root script, or a workspace package with a `test` script, that no job runs fails here.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const rootPackage = JSON.parse(read('package.json'));
// ci.yml without its comment lines: a command named only in a comment runs nowhere.
const ci = read('.github/workflows/ci.yml').split('\n').filter((l) => !/^\s*#/.test(l));
const ciText = ci.join('\n');

/** The workspace's packages (pnpm-workspace.yaml: a directory or dir/*), with their names and scripts. */
function workspacePackages() {
  const globs = [];
  let inPackages = false;
  for (const line of read('pnpm-workspace.yaml').split('\n')) {
    if (/^packages:/.test(line)) inPackages = true;
    else if (/^\S/.test(line)) inPackages = false;
    else if (inPackages) {
      const m = /^\s*-\s*["']?([^"'#\s]+)["']?/.exec(line);
      if (m) globs.push(m[1]);
    }
  }
  assert.ok(globs.length > 0, 'no packages in pnpm-workspace.yaml');
  const dirs = globs.flatMap((g) => {
    if (g.startsWith('!')) throw new Error(`teach this test pnpm-workspace.yaml's exclusions: ${g}`);
    if (!g.includes('*')) return [g];
    assert.match(g, /^[^*]+\/\*$/, `teach this test the workspace glob ${g}`);
    const parent = g.slice(0, -2);
    return existsSync(join(ROOT, parent)) ? readdirSync(join(ROOT, parent)).map((d) => `${parent}/${d}`) : [];
  });
  return dirs
    .filter((d) => existsSync(join(ROOT, d, 'package.json')))
    .map((dir) => ({ dir, ...JSON.parse(read(`${dir}/package.json`)) }));
}

/** ci.yml's recursive runs of `test`, with the packages each excludes. */
const recursiveRuns = () =>
  ci.filter((l) => /\bpnpm -r\b.*\btest\s*$/.test(l)).map((l) => ({ line: l.trim(), excluded: [...l.matchAll(/--filter '!([^']+)'/g)].map((m) => m[1]) }));

/** Jobs that run one package's vitest suite directly (the engine's shards): its `test` script must be just `vitest run`. */
const directRuns = (name) => ci.filter((l) => l.includes(`pnpm --filter ${name} exec vitest run`));

const clauses = rootPackage.scripts.test.split('&&').map((c) => c.trim());

test('the root test script is made of clauses this test knows', () => {
  for (const clause of clauses) {
    assert.ok(/^pnpm -r( --workspace-concurrency=1)? test$/.test(clause) || /^node --test "[^"]+"$/.test(clause), `teach ci.yml and this test the root test clause: ${clause}`);
  }
  assert.ok(clauses.some((c) => c.startsWith('pnpm -r')), 'the root test script runs no workspace tests');
});

test("each `node --test` clause of the root test script runs in a ci.yml job", () => {
  for (const clause of clauses.filter((c) => c.startsWith('node --test'))) {
    assert.ok(ciText.includes(`run: ${clause}`), `no ci.yml step runs: ${clause}`);
  }
});

test("each workspace package with a `test` script runs in exactly one ci.yml job, and the root's own script in none", () => {
  const runs = recursiveRuns();
  assert.ok(runs.length > 0, 'ci.yml runs no `pnpm -r ... test`');
  for (const run of runs) {
    // An exclusion-only filter selects the root project too, whose `test` is every suite again.
    assert.ok(run.excluded.includes(rootPackage.name), `${run.line} must exclude the root (--filter '!${rootPackage.name}')`);
  }
  for (const pkg of workspacePackages().filter((p) => p.scripts?.test)) {
    const byRecursive = runs.filter((r) => !r.excluded.includes(pkg.name)).length;
    const byDirect = directRuns(pkg.name).length > 0 ? 1 : 0;
    assert.equal(byRecursive + byDirect, 1, `${pkg.dir} (${pkg.name}): run by ${byRecursive + byDirect} ci.yml jobs, not 1`);
    if (byDirect) assert.equal(pkg.scripts.test, 'vitest run', `${pkg.dir}'s test script changed; ci.yml runs \`vitest run --shard\` in its place`);
  }
});

test('the engine runs as two shards that together are its whole suite', () => {
  assert.match(ciText, /shard: \[1, 2\]/);
  assert.match(ciText, /pnpm --filter n8n-rpa-engine exec vitest run --shard=\$\{\{ matrix\.shard \}\}\/2/);
});
