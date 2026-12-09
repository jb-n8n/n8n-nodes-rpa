// Every test the root `test` script runs (`pnpm test`, serially, on a laptop) also runs in some job of ci.yml, which
// splits it: a clause added to the root script, or a workspace package with a `test` script, that no job runs fails here.
// It also pins the guard tests of this folder and the step that runs them. Deliberate edits a reviewer sees are out of
// scope: deleting a guard file together with its entry in GUARDS, deleting this file.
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
  // The whole line: a trailing comment is not read, so `shard: [1] # was [1, 2]` does not pass.
  assert.match(ciText, /^ {8}shard: \[1, 2\]\s*$/m, 'the engine job has no line that is exactly `shard: [1, 2]`');
  assert.match(ciText, /pnpm --filter n8n-rpa-engine exec vitest run --shard=\$\{\{ matrix\.shard \}\}\/2/);
});

// The change filter's outputs, as ci.yml reads them. A key that drifts between changes.sh and the `changes` job's
// `outputs:` map is empty in the jobs that read it, and an empty output must run the job, never skip it.
const KEYS = /^KEYS="([^"]+)"$/m.exec(read('.github/scripts/changes.sh'))[1].split(' ');

/** ci.yml's jobs: id -> the lines of its block (comments dropped). */
function jobs() {
  const out = {};
  let current = null;
  let inJobs = false;
  for (const line of ci) {
    if (/^jobs:\s*$/.test(line)) inJobs = true;
    else if (inJobs && /^\S/.test(line)) inJobs = false;
    else if (inJobs && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line)) out[(current = line.trim().slice(0, -1))] = [];
    else if (inJobs && current) out[current].push(line);
  }
  return out;
}

test("the `changes` job's outputs are exactly the classes changes.sh prints", () => {
  const block = jobs().changes;
  const start = block.findIndex((l) => /^ {4}outputs:\s*$/.test(l));
  assert.ok(start >= 0, 'the changes job has no outputs');
  const keys = [];
  for (const line of block.slice(start + 1)) {
    const m = /^ {6}([a-z0-9_]+): \$\{\{ steps\.diff\.outputs\.([a-z0-9_]+) \}\}\s*$/.exec(line);
    if (!m) break;
    assert.equal(m[1], m[2], `the output ${m[1]} reads steps.diff.outputs.${m[2]}`);
    keys.push(m[1]);
  }
  assert.deepEqual([...keys].sort(), [...KEYS].sort());
});

test('every read of a filter output names a class, and an empty output runs the job (!= false, never == true)', () => {
  const reads = [...ciText.matchAll(/needs\.changes\.outputs\.([a-z0-9_]+)(\s*[!=]=\s*'[^']*')?/g)];
  assert.ok(reads.length >= 6, 'ci.yml reads fewer filter outputs than expected');
  for (const [all, key, cmp] of reads) {
    assert.ok(KEYS.includes(key), `${all}: ${key} is not a class of changes.sh (${KEYS.join(', ')})`);
    assert.equal(cmp?.replace(/\s+/g, ' ').trim(), "!= 'false'", `${all}: compare with != 'false', so a missing output runs the job`);
  }
});

test('the class each filtered test job reads in its if: is the class `test` is told about', () => {
  const all = jobs();
  const call = ci.find((l) => l.includes('node .github/scripts/ci-result.mjs'));
  assert.ok(call, 'no step runs ci-result.mjs');
  const specs = call.split('ci-result.mjs')[1].trim().split(/\s+/);
  const needs = /needs: \[([^\]]+)\]/.exec(all.test.join('\n'))[1].split(',').map((s) => s.trim());
  assert.deepEqual([...needs].sort(), ['changes', ...specs.map((s) => s.split(':')[0])].sort(), "test's needs and ci-result.mjs's arguments differ");
  for (const spec of specs) {
    const [job, cls] = spec.split(':');
    const cond = (all[job] ?? []).find((l) => /^ {4}if:/.test(l)) ?? '';
    const read = /needs\.changes\.outputs\.([a-z0-9_]+)/.exec(cond)?.[1];
    assert.equal(read, cls, `${job} reads ${read ?? 'no class'} in its if:, but ci-result.mjs is told ${cls ?? 'no class'}`);
  }
});

test('nightly-failed needs every other job of ci.yml', () => {
  const all = jobs();
  const needs = /needs: \[([^\]]+)\]/.exec(all['nightly-failed'].join('\n'))[1].split(',').map((s) => s.trim());
  assert.deepEqual([...needs].sort(), Object.keys(all).filter((j) => j !== 'nightly-failed').sort());
});

// The guard tests themselves: these files, run by this one step of the packages job, which nothing makes optional. A
// guard renamed, deleted or moved out of the glob, or a step given an if: or continue-on-error, fails here.
const GUARDS = [
  'changes.test.mjs', 'ci-coverage.test.mjs', 'codeql-paths.test.mjs', 'ci-result.test.mjs', 'control-e2e-check.test.mjs', 'desktop-paths.test.mjs', 'desktop-release-get-rpa.test.mjs',
  'desktop-release-msi.test.mjs', 'desktop-release-tag.test.mjs', 'prerelease.test.mjs', 'install-chromium.test.mjs',
  'scheduled-failure.test.mjs', 'test-claims.test.mjs', 'test-focus.test.mjs', 'test-skips.test.mjs',
];
const GUARD_STEP = '      - run: node --test ".github/scripts/test/*.test.mjs"';

test('the guard tests are these files, and one step of the packages job runs them as it is', () => {
  const files = readdirSync(join(ROOT, '.github/scripts/test')).filter((f) => f.endsWith('.test.mjs')).sort();
  assert.deepEqual(files, [...GUARDS].sort(), 'the guard test files changed: update GUARDS here as well');
  const packages = jobs().packages;
  assert.ok(packages, 'ci.yml has no packages job');
  assert.ok(!packages.some((l) => /^ {4}(if|continue-on-error):/.test(l)), 'the packages job has an if: or continue-on-error');
  const at = packages.indexOf(GUARD_STEP);
  assert.ok(at >= 0, `the packages job has no step that is exactly: ${GUARD_STEP.trim()}`);
  const next = packages.slice(at + 1).findIndex((l) => /^ {6}- /.test(l));
  const rest = packages.slice(at + 1, next < 0 ? undefined : at + 1 + next);
  assert.deepEqual(rest.filter((l) => l.trim()), [], 'the guard step has more keys than its run: (an if:, continue-on-error, ...)');
});
