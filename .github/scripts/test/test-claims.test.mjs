// Every test file in the repository is claimed by a job that runs it. The file list is `git ls-files` (plus new files git
// does not ignore) filtered by TEST_FILE in wiring.mjs: *.test.*, *.spec.*, *Tests.cs, the desktop *.Tests.csproj and
// *.Scenario.csproj projects, *.Tests.ps1, *.tftest.hcl, *.bats, test scripts (tests/*.sh, test/*.sh) and smoke scripts.
// Each file must match exactly one row of CLAIMS below, and each row is checked against the text of its workflow:
//   - the job exists in that workflow, and a line of it (comments and step names not counted) holds the row's command;
//   - vitest: the package script or job line that runs vitest picks the row's config, and the file matches that config's
//     `include` and none of its `exclude` (paths relative to the package);
//   - node --test: the glob in the package's `test` script or in the job's line matches the file;
//   - a pnpm package: the job runs `pnpm -r ... test` without excluding it, or `pnpm --filter <name> test`;
//   - C#: the project is in desktop/Rpa.Desktop.sln and in a `dotnet test` (or `dotnet .../<Name>.dll`) line of the job;
//   - deploy: every leg of the deploy job makes a target that runs the file, and deploy/Makefile's target does.
// What this does NOT prove: that the step runs (an `if:`, `continue-on-error`, a path filter, the change filter or a
// matrix can still keep it from running, and a job may be skipped on the event you care about); that the command
// succeeds or finds the file at run time (a glob is matched here, not by the shell or the test runner); that a test
// inside the file runs (skips are test-skips.test.mjs's, focus marks test-focus.test.mjs's); that a vitest config with
// computed include or exclude lists means what its literal strings say (such a config fails here until this test is
// taught it); or anything about a test file these patterns do not name (a test hidden in a helper file, or a script
// a workflow runs under another name). A file a workflow runs that is not named like a test is not looked for.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { ROOT, matches, read, testFiles, workflow } from './wiring.mjs';

/** The job runs this workspace package's `test` script (`pnpm -r ... test` without excluding it, or `pnpm --filter <name> test`). */
const pnpmTest = (name) => ({ pnpmTest: name });

// [glob, workflow, job, how the job runs the file]. One row per group of files; a file matches exactly one row.
const CLAIMS = [
  ['packages/engine/test/**/*.test.ts', 'ci.yml', 'engine', { step: 'pnpm --filter n8n-rpa-engine exec vitest run', vitest: { dir: 'packages/engine', config: 'vitest.config.ts' } }],
  ['packages/n8n-nodes-rpa/test/**/*.test.ts', 'ci.yml', 'packages', { ...pnpmTest('n8n-nodes-rpa'), vitest: { dir: 'packages/n8n-nodes-rpa', script: 'test', config: 'vitest.config.mts' } }],
  ['packages/eval/test/**/*.test.ts', 'ci.yml', 'packages', { ...pnpmTest('n8n-rpa-eval'), vitest: { dir: 'packages/eval', script: 'test', config: 'vitest.config.ts' } }],
  ['packages/eval/acceptance/**/*.test.ts', 'ci.yml', 'acceptance', { step: 'pnpm acceptance', rootScript: ['acceptance', 'pnpm --filter n8n-rpa-eval acceptance'], vitest: { dir: 'packages/eval', script: 'acceptance', config: 'vitest.acceptance.config.ts' } }],
  ['sandbox/portal/test/**/*.test.js', 'ci.yml', 'packages', { ...pnpmTest('n8n-rpa-sandbox'), nodeTest: { dir: 'sandbox/portal', glob: 'test/**/*.test.js' } }],
  ['images/browser/gate/test/**/*.test.js', 'ci.yml', 'packages', { ...pnpmTest('n8n-rpa-gate'), nodeTest: { dir: 'images/browser/gate', glob: 'test/**/*.test.js' } }],
  ['images/browser/host/test/**/*.test.js', 'ci.yml', 'packages', { ...pnpmTest('n8n-rpa-gate'), nodeTest: { dir: 'images/browser/gate', glob: '../host/test/**/*.test.js' } }],
  // The docker tests (RPA_DOCKER_TESTS=1). The gate package's `../test/**` glob also runs them in packages, where they skip.
  ['images/browser/test/*.test.js', 'ci.yml', 'browser-image', { nodeTest: { glob: 'images/browser/test/*.test.js' } }],
  ['images/control/test/**/*.test.js', 'ci.yml', 'control-db', { ...pnpmTest('n8n-rpa-control'), nodeTest: { dir: 'images/control', glob: 'test/**/*.test.js' } }],
  ['deploy/scripts/test/*.test.mjs', 'ci.yml', 'packages', { nodeTest: { glob: 'deploy/scripts/test/*.test.mjs' } }],
  ['.github/scripts/test/*.test.mjs', 'ci.yml', 'packages', { nodeTest: { glob: '.github/scripts/test/*.test.mjs' } }],
  ['deploy/terraform/*/*/tests/*.tftest.hcl', 'ci.yml', 'deploy', { make: 'terraform', recipe: 'terraform -chdir="$$root" test' }],
  ['deploy/terraform/*/*/tests/chart.sh', 'ci.yml', 'deploy', { make: 'terraform', recipe: '"$$root/tests/chart.sh"' }],
  ['deploy/helm/rpa-browser/tests/render.sh', 'ci.yml', 'deploy', { make: 'helm', recipe: 'helm/rpa-browser/tests/render.sh' }],
  ['deploy/test/kind-e2e.sh', 'kind-e2e.yml', 'kind-e2e', { step: 'deploy/test/kind-e2e.sh' }],
  ['docker/test/n8n-compat.sh', 'n8n-compat.yml', 'n8n', { step: 'docker/test/n8n-compat.sh "$VERSION"' }],
  // The C# unit tests run on Linux here and again in desktop.yml's windows job.
  ['desktop/runner/test/Rpa.Runner.Core.Tests/*', 'desktop.yml', 'core-tests', { dotnetTest: 'desktop/runner/test/Rpa.Runner.Core.Tests' }],
  ['desktop/runner/test/Rpa.Supervisor.Core.Tests/*', 'desktop.yml', 'core-tests', { dotnetTest: 'desktop/runner/test/Rpa.Supervisor.Core.Tests' }],
  ['desktop/recorder/test/Rpa.Recorder.Core.Tests/*', 'desktop.yml', 'core-tests', { dotnetTest: 'desktop/recorder/test/Rpa.Recorder.Core.Tests' }],
  ['desktop/runner/test/Rpa.Runner.Scenario/*.csproj', 'desktop.yml', 'windows', { dll: 'desktop/runner/test/Rpa.Runner.Scenario' }],
  ['desktop/recorder/test/Rpa.Recorder.Scenario/*.csproj', 'desktop.yml', 'windows', { dll: 'desktop/recorder/test/Rpa.Recorder.Scenario' }],
  ['desktop/installer/test/*.Tests.ps1', 'desktop.yml', 'windows', { step: 'Invoke-Pester desktop/installer/test' }],
  ['desktop/installer/test/browser-smoke.mjs', 'desktop.yml', 'windows', { step: 'desktop/installer/test/browser-smoke.mjs' }],
];

const FILES = testFiles();
const pkgJson = (dir) => JSON.parse(read(`${dir}/package.json`));
/** A job's lines that can hold a command: comment lines are gone already; step names are not commands. */
const commandLines = (wf, job) => wf.jobs[job].filter((l) => !/^\s*(-\s+)?name:/.test(l));

/** The string literals of a vitest config's `include` or `exclude` array, null when it has none. */
function vitestList(text, key) {
  const m = new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`).exec(text);
  if (!m) return null;
  const items = m[1].split(',').map((s) => s.trim()).filter(Boolean);
  for (const item of items) assert.match(item, /^'[^']*'$|^"[^"]*"$/, `teach this test the ${key} entry ${item} (only string literals are read)`);
  return items.map((s) => s.slice(1, -1));
}

/** The problems of one file's claim, as messages (empty when the workflow text bears the claim out). */
function check(file, [glob, wfName, job, how], wf) {
  const problems = [];
  const where = `${wfName} job ${job}`;
  const lines = commandLines(wf, job);
  const text = lines.join('\n');
  const say = (m) => problems.push(`${file} (claimed by ${glob} -> ${where}): ${m}`);
  if (how.step && !text.includes(how.step)) say(`no line of the job runs \`${how.step}\``);
  if (how.rootScript) {
    const [name, cmd] = how.rootScript;
    if (!(pkgJson('.').scripts?.[name] ?? '').includes(cmd)) say(`the root package.json's ${name} script does not run \`${cmd}\``);
  }
  if (how.pnpmTest) {
    const name = how.pnpmTest;
    const recursive = lines.filter((l) => /\bpnpm -r\b.*\btest\s*$/.test(l) && !l.includes(`--filter '!${name}'`));
    const direct = lines.filter((l) => new RegExp(`\\bpnpm --filter ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} test\\s*$`).test(l));
    if (recursive.length + direct.length === 0) say(`the job runs ${name}'s test script neither by \`pnpm -r ... test\` nor by \`pnpm --filter ${name} test\``);
  }
  if (how.vitest) {
    const { dir, script, config } = how.vitest;
    const command = script ? (pkgJson(dir).scripts?.[script] ?? '').split('&&').pop().trim() : lines.find((l) => l.includes(how.step)) ?? '';
    if (!/\bvitest run\b/.test(command)) say(`\`${command}\` (${script ? `${dir}'s ${script} script` : 'the job'}) does not run \`vitest run\``);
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
    const command = dir === '.' ? lines.find((l) => /\bnode --test\b/.test(l) && l.includes(`"${runGlob}"`)) : pkgJson(dir).scripts?.test;
    if (!command || !/\bnode --test\b/.test(command) || !command.includes(`"${runGlob}"`)) say(`no \`node --test "${runGlob}"\` in ${dir === '.' ? 'the job' : `${dir}'s test script`}`);
    if (!matches(posix.normalize(posix.join(dir, runGlob)), file)) say(`"${runGlob}" (from ${dir}) does not match it`);
  }
  if (how.make) {
    const legs = lines.map((l) => /^\s*make_targets:\s*["']?([^"'#]+?)["']?\s*$/.exec(l)?.[1]).filter(Boolean);
    const literal = lines.map((l) => /\bmake -C deploy ([a-z][a-z ]*?)\s*$/.exec(l)?.[1]).filter(Boolean);
    const targets = legs.length ? legs : literal;
    if (!text.includes('make -C deploy')) say('the job runs no `make -C deploy`');
    const runs = (t) => t.split(/\s+/).some((x) => x === how.make || x === 'check');
    if (targets.length === 0) say('the job names no make targets (make_targets: in its matrix, or make -C deploy <targets>)');
    else if (how.make === 'terraform' ? !targets.every(runs) : !targets.some(runs)) say(`${how.make === 'terraform' ? 'not every leg' : 'no leg'} makes ${how.make} or check (legs: ${targets.join(' | ')})`);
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
  if (how.dotnetTest || how.dll) {
    const project = how.dotnetTest ?? how.dll;
    const name = posix.basename(project);
    const inSln = read('desktop/Rpa.Desktop.sln').replaceAll('\\', '/').includes(`"${posix.relative('desktop', project)}/${name}.csproj"`);
    if (!inSln) say(`${name}.csproj is not in desktop/Rpa.Desktop.sln, which the job builds before it runs the tests with --no-build`);
    const ran = how.dotnetTest
      ? lines.some((l) => new RegExp(`\\bdotnet test ${project.replace(/[.]/g, '\\.')}(\\s|/|$)`).test(l))
      : lines.some((l) => new RegExp(`\\bdotnet ${project.replace(/[.]/g, '\\.')}/bin/\\S*/${name.replace(/[.]/g, '\\.')}\\.dll\\b`).test(l));
    if (!ran) say(how.dotnetTest ? `no \`dotnet test ${project}\` line in the job` : `no \`dotnet ${project}/bin/.../${name}.dll\` line in the job`);
  }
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
      problems.push(`${file}: no job claims it. Wire it into a job, then add a row to CLAIMS in .github/scripts/test/test-claims.test.mjs: ['<glob>', '<workflow>.yml', '<job id>', { how the job runs it }].`);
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
    const wf = row && workflow(row[1]);
    if (wf?.jobs[row[2]]) problems.push(...check(file, row, wf));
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
  assert.ok(existsSync(join(ROOT, 'deploy/Makefile')));
});
