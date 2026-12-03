// Every test file in the repository is claimed by a job that runs it. The file list is `git ls-files` (plus new files git
// does not ignore) filtered by TEST_FILE in wiring.mjs: *.test.*, *.spec.*, *Tests.cs, the desktop *.Tests.csproj and
// *.Scenario.csproj projects, *.Tests.ps1, *.tftest.hcl, *.bats, test scripts (tests/*.sh, test/*.sh) and smoke scripts.
// Each file must match exactly one row of CLAIMS (claims.mjs), and each row is checked against the workflow text:
//   - the job exists, and one of its steps runs the row's command as a whole line (an added `|| true`, flag or filter
//     makes it another command); every step that does has no `if:` but one of STEP_IFS, and neither it nor the job has
//     `continue-on-error` (unless the row says why with nonGating);
//   - package scripts the row names (the package's `test` script, the root's `acceptance` script) are pinned whole;
//   - vitest: the command picks the row's config, and the file matches that config's `include` and none of its
//     `exclude` (paths relative to the package);
//   - node --test: the glob in the package's script or the job's command matches the file, without a dot folder (Node's
//     glob does not enter one);
//   - a pnpm package: the job runs `pnpm -r ... test` without excluding it, or `pnpm --filter <name> test`;
//   - C#: the project is in desktop/Rpa.Desktop.sln (the job builds it before it runs the tests with --no-build);
//   - deploy: every leg of the deploy job makes a target that runs the file, and deploy/Makefile's target does;
//   - a script a workflow or the Makefile starts by its path is executable in git;
//   - a ci.yml job that runs claimed tests gates pull requests: it is a check branch protection requires, or a need of
//     `test` that ci-result.mjs is told about, unless each of its rows says why not (notRequired) and it gates nothing.
// What this does NOT prove: that a job runs on the event you care about (a job-level `if:`, a path filter, the change
// filter or the matrix decide that; for ci.yml, ci-result.mjs fails `test` when a needed job is skipped for any reason
// but the change filter), that the command succeeds or finds the file at run time (globs are matched here, not by the
// shell or the runner), that the lines of a `run: |` block around the command let it fail the step, that a test inside
// the file runs (skips are test-skips.test.mjs's, focus marks test-focus.test.mjs's), that a vitest config with
// computed include or exclude lists means what its literal strings say (such a config fails here until this test is
// taught it), or anything about a test these patterns do not name (a test hidden in a helper file, a script run under
// another name). Deliberate edits a reviewer sees are out of scope: deleting this file or its row in ci-coverage's pin.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { CLAIMS, REQUIRED_JOBS, claimedSteps } from './claims.mjs';
import { ROOT, envMap, matches, read, testFiles, workflow } from './wiring.mjs';

const FILES = testFiles();
const pkgJson = (dir) => JSON.parse(read(`${dir}/package.json`));
const executable = (path) => /^100755 /.test(execFileSync('git', ['ls-files', '-s', '--', path], { cwd: ROOT, encoding: 'utf8' }));

/** The string literals of a vitest config's `include` or `exclude` array, null when it has none. */
function vitestList(text, key) {
  const m = new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`).exec(text);
  if (!m) return null;
  const items = m[1].split(',').map((s) => s.trim()).filter(Boolean);
  for (const item of items) assert.match(item, /^'[^']*'$|^"[^"]*"$/, `teach this test the ${key} entry ${item} (only string literals are read)`);
  return items.map((s) => s.slice(1, -1));
}

/** The problems of one file's claim, as messages (empty when the workflow text bears the claim out). */
function check(file, [glob, wfName, job, how]) {
  const problems = [];
  const say = (m) => problems.push(`${file} (claimed by ${glob} -> ${wfName} job ${job}): ${m}`);
  const claimed = claimedSteps(wfName, job, how);
  if (claimed.steps.length === 0) say(`no step of the job runs exactly \`${how.run}\` as a whole line`);
  for (const p of claimed.problems) say(p);
  if (how.rootScript) {
    const [name, cmd] = how.rootScript;
    if (pkgJson('.').scripts?.[name] !== cmd) say(`the root package.json's ${name} script is not \`${cmd}\``);
  }
  if (how.pnpmTest) {
    const name = how.pnpmTest;
    const recursive = /^pnpm -r\b.*\btest$/.test(how.run) && !how.run.includes(`--filter '!${name}'`);
    if (!recursive && how.run !== `pnpm --filter ${name} test`) say(`\`${how.run}\` does not run ${name}'s test script`);
    const dir = { 'n8n-nodes-rpa': 'packages/n8n-nodes-rpa', 'n8n-rpa-eval': 'packages/eval', 'n8n-rpa-sandbox': 'sandbox/portal', 'n8n-rpa-gate': 'images/browser/gate', 'n8n-rpa-control': 'images/control' }[name];
    if (!dir || pkgJson(dir).name !== name) say(`teach this test where the package ${name} is`);
    else if (pkgJson(dir).scripts?.test !== how.script) say(`${dir}'s test script is not \`${how.script}\``);
  }
  if (how.vitest) {
    const { dir, script, config, pinned } = how.vitest;
    const command = script ? (pkgJson(dir).scripts?.[script] ?? '').split('&&').pop().trim() : how.run;
    if (pinned && pkgJson(dir).scripts?.[script] !== pinned) say(`${dir}'s ${script} script is not \`${pinned}\``);
    if (!/\bvitest run\b/.test(command)) say(`\`${command}\` does not run \`vitest run\``);
    const chosen = /--config[= ](\S+)/.exec(command)?.[1];
    const defaults = readdirSync(join(ROOT, dir)).filter((f) => /^vitest\.config\.[cm]?[jt]s$/.test(f));
    if (chosen ? chosen !== config : defaults.length !== 1 || defaults[0] !== config) say(`vitest reads ${chosen ?? (defaults.join(', ') || 'no vitest.config.*')} there, not ${config}`);
    const cfg = read(`${dir}/${config}`);
    const rel = posix.relative(dir, file);
    const include = vitestList(cfg, 'include') ?? ['**/*.{test,spec}.{ts,mts,cts,js,mjs,cjs,tsx,jsx}'];
    const exclude = vitestList(cfg, 'exclude') ?? [];
    if (!include.some((g) => matches(g, rel))) say(`${dir}/${config} includes ${include.join(', ')}, which does not match ${rel}`);
    const hit = exclude.find((g) => matches(g, rel) || matches(`${g}/**`, rel));
    if (hit) say(`${dir}/${config} excludes it (${hit})`);
  }
  if (how.nodeTest) {
    const { dir = '.', glob: runGlob } = how.nodeTest;
    const command = dir === '.' ? how.run : how.script;
    if (!/^node --test\b/.test(command) || !command.includes(`"${runGlob}"`)) say(`\`${command}\` is not a \`node --test "${runGlob}"\``);
    const full = posix.normalize(posix.join(dir, runGlob));
    if (!matches(full, file)) say(`"${runGlob}" (from ${dir}) does not match it`);
    else if (!matches(full, file, { dot: false })) say(`it is in a dot folder, which "${runGlob}" does not enter in Node: move it`);
  }
  if (how.make) {
    const legs = claimed.lines.map((l) => /^\s*make_targets:\s*["']?([^"'#]+?)["']?\s*$/.exec(l)?.[1]).filter(Boolean);
    const runs = (t) => t.split(/\s+/).some((x) => x === how.make || x === 'check');
    if (legs.length === 0) say('the job has no make_targets: legs in its matrix');
    else if (how.make === 'terraform' ? !legs.every(runs) : !legs.some(runs)) say(`${how.make === 'terraform' ? 'not every leg' : 'no leg'} makes ${how.make} or check (legs: ${legs.join(' | ')})`);
    for (const step of claimed.steps) if (envMap(step, 8).get('MAKE_TARGETS') !== '${{ matrix.make_targets }}') say('the make step does not take MAKE_TARGETS from matrix.make_targets');
    const makefile = read('deploy/Makefile');
    const recipe = (name) => new RegExp(`^${name}:.*\\n((?:\\t.*\\n?)*)`, 'm').exec(makefile)?.[1] ?? '';
    if (!new RegExp(`^check:.*\\b${how.make}\\b`, 'm').test(makefile)) say(`deploy/Makefile's check target does not make ${how.make}`);
    if (!recipe(how.make).includes(how.recipe)) say(`deploy/Makefile's ${how.make} target does not run ${how.recipe}`);
    if (how.make === 'terraform') {
      const roots = /^TF_ROOTS :=.*\$\(wildcard ([^)]*)\)/m.exec(makefile)?.[1].split(/\s+/) ?? [];
      const root = posix.relative('deploy', file).replace(/\/tests\/[^/]+$/, '/');
      if (!roots.some((g) => matches(g, root))) say(`deploy/Makefile's TF_ROOTS (${roots.join(' ')}) does not cover ${root}`);
    }
  }
  if (how.project) {
    const name = posix.basename(how.project);
    if (!read('desktop/Rpa.Desktop.sln').replaceAll('\\', '/').includes(`"${posix.relative('desktop', how.project)}/${name}.csproj"`)) {
      say(`${name}.csproj is not in desktop/Rpa.Desktop.sln, which the job builds before it runs the tests with --no-build`);
    }
  }
  if (how.executable && !executable(file)) say('it is not executable in git (git update-index --chmod=+x), so its runner does not start it');
  return problems;
}

test('the repository has the test files this guard expects to see', () => {
  // A broken listing (no git, a wrong root) would make every other test here pass on nothing.
  assert.ok(FILES.length > 200, `only ${FILES.length} test files found`);
  for (const sample of ['packages/engine/test/schema.test.ts', 'desktop/installer/test/RpaInstall.Tests.ps1', 'deploy/test/kind-e2e.sh']) assert.ok(FILES.includes(sample), sample);
});

test('every test file matches exactly one claim', () => {
  const problems = [];
  for (const file of FILES) {
    const rows = CLAIMS.filter(([glob]) => matches(glob, file));
    if (rows.length === 0) {
      problems.push(`${file}: no job claims it. Wire it into a job, then add a row to CLAIMS in .github/scripts/test/claims.mjs: ['<glob>', '<workflow>.yml', '<job id>', { run: '<the command line that runs it>', ... }].`);
    } else if (rows.length > 1) problems.push(`${file}: claimed by ${rows.length} rows (${rows.map((r) => r[0]).join(', ')}); make the globs not overlap`);
  }
  assert.equal(problems.length, 0, `\n${problems.join('\n')}`);
});

test('every claim names a job that exists and claims at least one file', () => {
  const problems = [];
  for (const [glob, wfName, job] of CLAIMS) {
    const wf = workflow(wfName);
    if (!wf) problems.push(`${glob}: .github/workflows/${wfName} does not exist; name the workflow that runs these files`);
    else if (!wf.jobs[job]) problems.push(`${glob}: ${wfName} has no job ${job} (jobs: ${Object.keys(wf.jobs).join(', ')}); name the job that runs these files now`);
    if (!FILES.some((f) => matches(glob, f))) problems.push(`${glob}: matches no test file; remove the row`);
  }
  assert.equal(problems.length, 0, `\n${problems.join('\n')}`);
});

test('the workflow text bears out each claim', () => {
  const problems = [];
  for (const file of FILES) {
    const row = CLAIMS.find(([glob]) => matches(glob, file));
    if (row && workflow(row[1])?.jobs[row[2]]) problems.push(...check(file, row));
  }
  assert.equal(problems.length, 0, `\n${[...new Set(problems)].join('\n')}`);
});

test('every ci.yml job that runs claimed tests gates a pull request', () => {
  const ci = workflow('ci.yml');
  const testNeeds = /^ {4}needs: \[([^\]]*)\]/m.exec(ci.jobs.test.join('\n'))?.[1].split(',').map((s) => s.trim()) ?? [];
  const call = ci.jobs.test.find((l) => l.includes('.github/scripts/ci-result.mjs')) ?? '';
  const told = call.split('ci-result.mjs')[1]?.trim().split(/\s+/).map((s) => s.split(':')[0]) ?? [];
  const problems = [];
  for (const job of new Set(CLAIMS.filter(([, wf]) => wf === 'ci.yml').map(([, , job]) => job))) {
    const rows = CLAIMS.filter(([, wf, j]) => wf === 'ci.yml' && j === job);
    const ungated = rows.every(([, , , how]) => how.notRequired);
    if (ungated) {
      // Said to gate nothing: then it must not (a required check, or a need of `test`, contradicts the reason).
      if (REQUIRED_JOBS.includes(job) || testNeeds.includes(job)) problems.push(`ci.yml ${job}: its rows say notRequired, but it gates pull requests; drop notRequired`);
      continue;
    }
    if (rows.some(([, , , how]) => how.notRequired)) problems.push(`ci.yml ${job}: only some of its rows say notRequired`);
    if (REQUIRED_JOBS.includes(job)) continue;
    if (!testNeeds.includes(job) || !told.includes(job)) problems.push(`ci.yml ${job} runs claimed tests, but is not a need of test that ci-result.mjs is told about (needs: ${testNeeds.join(', ')}; told: ${told.join(', ')}), nor a required check (REQUIRED_JOBS in claims.mjs)`);
  }
  assert.equal(problems.length, 0, `\n${problems.join('\n')}`);
});

test('the files each job claims, counted', (t) => {
  const counts = {};
  for (const file of FILES) {
    const row = CLAIMS.find(([glob]) => matches(glob, file));
    if (row) counts[`${row[1]} ${row[2]}`] = (counts[`${row[1]} ${row[2]}`] ?? 0) + 1;
  }
  t.diagnostic(Object.entries(counts).map(([k, n]) => `${k}: ${n}`).join('; '));
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), FILES.length);
});

test('the glob matcher agrees with the test runners on the shapes the claims use', () => {
  assert.ok(matches('test/**/*.test.ts', 'test/a.test.ts'));
  assert.ok(matches('test/**/*.test.ts', 'test/x/y/a.test.ts'));
  assert.ok(!matches('test/**/*.test.ts', 'test/a.spec.ts'));
  assert.ok(!matches('images/browser/test/*.test.js', 'images/browser/test/x/a.test.js'));
  assert.ok(matches('**/*.{test,spec}.{ts,js}', 'src/a.spec.js'));
  assert.ok(!matches('desktop/runner/test/Rpa.Runner.Core.Tests/*', 'desktop/runner/test/Rpa.Runner.Core.Tests.old/A.cs'));
  // Node's glob enters no dot folder that a wildcard would match; a literal one in the pattern is fine.
  assert.ok(matches('sandbox/portal/test/**/*.test.js', 'sandbox/portal/test/.cases/x.test.js'));
  assert.ok(!matches('sandbox/portal/test/**/*.test.js', 'sandbox/portal/test/.cases/x.test.js', { dot: false }));
  assert.ok(matches('.github/scripts/test/*.test.mjs', '.github/scripts/test/a.test.mjs', { dot: false }));
});
