// Every conditional skip in a test file names the job that makes it run, or says that none does and why. The scanner in
// wiring.mjs finds, outside comments and string literals: vitest's skipIf( and runIf(, node:test's { skip: ... } and
// { skip } (also `skip:` starting a line of an options object written over several lines), a t.skip( or ctx.skip( (its
// condition is the if on its line), Pester's -Skip:( ... ) and Set-ItResult -Skipped, a C# early return on
// OperatingSystem, Environment or RuntimeInformation, xUnit's Assert.Skip and Skip.If, an xUnit `Skip =` set under an if
// on its line (an attribute that skips itself on some systems), and an early return on the
// environment (process.env, or env after `const { env } = process`), with the return on the if's line or the next. A
// skip is identified by its file and its condition as written, with messages (string literals holding a space)
// shortened to '…'; a second skip with the same condition in the same file needs no new row. Each row of SKIPS says
// where the condition is false (the test runs):
//   env  [VARIABLE, value]: the job that claims the file (claims.mjs) sets the variable to exactly that value (a string,
//        or a RegExp the value must match) on every step that runs the file, or at job level; and the test's folder
//        reads it as process.env.VARIABLE (whole name);
//   os   the runner's system: checked against the job's runs-on;
//   why  a property of the runner no text can show (an IPv6 loopback, an administrator account, a build output): only
//        the job's existence is checked;
//   none no job makes it run, and the reason.
// A skip that matches no row fails, and so does a row that matches no skip (remove it).
// What this does NOT prove: that the value un-skips the test (the row says what the test wants; a value set by an
// expression, as SANDBOX_UI5 is on the nightly run only, is pinned as the expression), that the job runs on the event
// you care about, that the test passes when it runs, or that a `why` is true of the runner; a skip the scanner does not
// know (a return before the assertions on some other condition, a skip in a helper a test calls, a condition split
// over lines) is not seen. Deliberate edits a reviewer sees are out of scope: emptying a row's reason, deleting this file.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CLAIMS, claimedSteps } from './claims.mjs';
import { ROOT, envMap, escapeRegExp, jobParts, matches, read, scan, testFiles, workflow } from './wiring.mjs';

const LINUX_PACKAGES = { job: 'ci.yml packages', os: 'linux' };
const WINDOWS = { job: 'desktop.yml windows', os: 'windows' };
const CONTROL_DB_URL = (role) => new RegExp(`^postgres://rpa_control_${role}:\\$\\{\\{ env\\.RPA_CONTROL_${role.toUpperCase()}_PASSWORD \\}\\}@localhost:(5432|6432)/rpa_control$`);

// [file, condition, where it is false]
const SKIPS = [
  // vitest
  ['packages/engine/test/e2e-sap-ui5.browser.test.ts', '!process.env.SANDBOX_UI5', { job: 'ci.yml engine', env: ['SANDBOX_UI5', "${{ github.event_name == 'schedule' && '1' || '' }}"] }],
  ['packages/n8n-nodes-rpa/test/guard-store.test.ts', '!process.env.REDIS_URL', { job: 'ci.yml packages', env: ['REDIS_URL', 'redis://localhost:6379/15'] }],
  ['packages/n8n-nodes-rpa/test/description.test.ts', '!existsSync(DIST_NODE)', { job: 'ci.yml packages', why: "the package's test script compiles the node before vitest runs" }],
  ['packages/n8n-nodes-rpa/test/lazy-engine.test.ts', '!built', { job: 'ci.yml packages', why: "the package's test script compiles the node before vitest runs" }],
  ['packages/n8n-nodes-rpa/test/setup-bundle.test.ts', '!built', { job: 'ci.yml packages', why: "the package's test script compiles the node and bundles dist/setup.mjs before vitest runs" }],
  ['packages/n8n-nodes-rpa/test/cli-input-swap.test.ts', "process.platform === 'win32'", LINUX_PACKAGES],
  ['packages/n8n-nodes-rpa/test/cli-input-swap.test.ts', "process.getuid?.() === 0 || process.platform === 'win32'", { job: 'ci.yml packages', os: 'linux', why: 'and the runner is not root' }],
  ['packages/n8n-nodes-rpa/test/cli-input-swap.test.ts', 'process.getuid?.() === 0', { job: 'ci.yml packages', why: 'the runner is not root' }],
  ['packages/n8n-nodes-rpa/test/redis-sentinel.integration.test.ts', '!PROJECT', { job: 'ci.yml packages', env: ['REDIS_SENTINEL_TEST_PROJECT', 'rpa-redis-sentinel'] }],
  ['packages/n8n-nodes-rpa/test/policy.test.ts', "process.platform === 'win32'", LINUX_PACKAGES],
  ['packages/n8n-nodes-rpa/test/policy.test.ts', "process.platform === 'win32' || process.getuid?.() === 0", { job: 'ci.yml packages', os: 'linux', why: 'and the runner is not root' }],
  ['packages/n8n-nodes-rpa/test/site-login-secrets.test.ts', 'noIsolatedVmBuild(engineName)', { job: 'ci.yml packages', why: "the job's Node 24 leg (matrix node 24) has a build of isolated-vm 7, n8n's vm expression engine; the Node 22 leg skips that engine's block" }],
  ['packages/eval/acceptance/acceptance.test.ts', '!LIVE', { none: 'a live model needs ANTHROPIC_API_KEY, and CI holds no secrets by policy (ci.yml and publish.yml set it empty); run by hand' }],
  // node:test
  ['deploy/scripts/test/desktop-testbed.test.mjs', "!PWSH && process.env.RPA_REQUIRE_PWSH !== '1' && '…'", { job: 'ci.yml packages', env: ['RPA_REQUIRE_PWSH', '1'] }],
  ['images/browser/test/container.test.js', 'skip', { job: 'ci.yml browser-image', env: ['RPA_DOCKER_TESTS', '1'] }],
  ['images/browser/test/entrypoint.test.js', 'skip', { job: 'ci.yml browser-image', env: ['RPA_DOCKER_TESTS', '1'] }],
  ['images/control/test/machines-route.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/migrations.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/migrations.test.js', '!supported', { job: 'ci.yml control-db', why: 'the Postgres 16 and 17 images have the ICU locale provider (the run log shows the test ran)' }],
  ['images/control/test/migrations.test.js', "lowered !== 'ı'", { job: 'ci.yml control-db', why: 'those servers apply the Turkish ICU locale (the run log shows the test ran)' }],
  ['images/control/test/schema.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/schema.test.js', 'appSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_APP_DATABASE_URL', CONTROL_DB_URL('app')] }],
  ['images/control/test/admin.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/audit.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/audit-intake.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/connect.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/console-auth.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/console-pages.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/console-queues.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/console-browser.test.js', 'browserSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_PLAYWRIGHT_CORE', "${{ matrix.postgres == 17 && format('{0}/packages/engine/node_modules/playwright-core', github.workspace) || '' }}"] }],
  // Skipped without a Keycloak, and otherwise without a database (dbSkip): the job starts one and sets both.
  ['images/control/test/console-keycloak.test.js', 'keycloakSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_KEYCLOAK_URL', 'https://localhost:8443'] }],
  ['images/control/test/connect-named.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/enroll.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/machine-leg.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/leader.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/admin-forward.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/metrics.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/queues.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/review-route.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/item-read-route.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/server.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/queue-role.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/owner.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/queue-key.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/queue-targets.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/queue-pool-read.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/control/test/server.test.js', "!POSIX && '…'", { job: 'ci.yml control-db', os: 'linux' }],
  ['images/control/test/config.test.js', "process.platform === 'win32' && '…'", { job: 'ci.yml control-db', os: 'linux' }],
  // control-db runs the whole test folder, where image.test.js skips without an image; control-image builds both images
  // and runs that file alone with RPA_QUEUE_IMAGE and RPA_CONTROL_IMAGE set to them (one skip per image, one condition).
  ['images/control/test/image.test.js', 'skip', { job: 'ci.yml control-image', why: 'the job builds both targets and runs this file with RPA_QUEUE_IMAGE and RPA_CONTROL_IMAGE set to them (rpa-queue:ci, rpa-control:ci)' }],
  ['images/control/test/verify.test.js', 'dbSkip', { job: 'ci.yml control-db', env: ['RPA_CONTROL_TEST_DATABASE_URL', CONTROL_DB_URL('owner')] }],
  ['images/browser/gate/test/ecs.test.js', "process.platform === 'win32' ? '…' : false", LINUX_PACKAGES],
  ['images/browser/gate/test/gate.test.js', "process.platform === 'win32' ? '…' : false", LINUX_PACKAGES],
  ['images/browser/gate/test/gate.test.js', '!(await connectHangs())', { job: 'ci.yml packages', why: "a connect to the blackhole address hangs on the Linux runner's network" }],
  ['images/browser/gate/test/gate.test.js', '!(await hasIpv6Loopback())', { job: 'ci.yml packages', why: 'the Linux runner has an IPv6 loopback' }],
  ['images/browser/gate/test/gate.test.js', "!others.includes('::1')", { job: 'ci.yml packages', why: 'the Linux runner has an IPv6 loopback' }],
  ['images/browser/gate/test/gate.test.js', 'others.length === 0', { job: 'ci.yml packages', why: 'the Linux runner has an address besides 127.0.0.1' }],
  ['images/browser/gate/test/gate.test.js', 'other === undefined', { job: 'ci.yml packages', why: 'the Linux runner has an address besides 127.0.0.1' }],
  ['images/browser/host/test/host.test.js', "WINDOWS && '…'", LINUX_PACKAGES],
  ['images/browser/host/test/host.test.js', "(WINDOWS || process.getuid() === 0) && '…'", { job: 'ci.yml packages', os: 'linux', why: 'and the runner is not root' }],
  ['images/browser/host/test/host.test.js', "!WINDOWS && '…'", WINDOWS],
  ['images/browser/host/test/host.test.js', '/EADDRNOTAVAIL|EAFNOSUPPORT/.test(err.message)', { job: 'ci.yml packages', why: 'the Linux runner has an IPv6 loopback' }],
  ['images/browser/host/test/host.test.js', "!volumeJunction(target.folder, join(temp, 'link'))", { job: 'desktop.yml windows', why: 'the Windows runner lets the test make a junction (the run log does not say which tests Pester or node skipped there)' }],
  // Pester (desktop.yml's windows job is the only one that runs it)
  ['desktop/installer/test/RpaInstall.Tests.ps1', "$env:OS -ne 'Windows_NT'", WINDOWS],
  ['desktop/installer/test/RpaInstall.Tests.ps1', '-not $script:Admin', { job: 'desktop.yml windows', why: "the runner's account is an administrator" }],
  ['desktop/installer/test/RpaInstall.Tests.ps1', '-not $admin', { job: 'desktop.yml windows', why: "the runner's account is an administrator" }],
  ['desktop/installer/test/RpaInstall.Tests.ps1', "$env:OS -ne 'Windows_NT' -or [bool](Get-Command Get-Service -ErrorAction SilentlyContinue | ForEach-Object { Get-Service -Name '…' -ErrorAction SilentlyContinue })", { job: 'desktop.yml windows', os: 'windows', why: 'and the installer tests run before the job installs, so no RPA Supervisor service is registered (the step fails on any skip)' }],
  ['desktop/installer/test/RpaInstall.Tests.ps1', "$env:OS -ne 'Windows_NT' -or [bool](Get-Command Get-NetFirewallRule -ErrorAction SilentlyContinue | ForEach-Object { Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue }) -or [bool](Get-Command Get-Service -ErrorAction SilentlyContinue | ForEach-Object { Get-Service -Name '…' -ErrorAction SilentlyContinue })", { job: 'desktop.yml windows', os: 'windows', why: "and the installer tests run before the job installs, so neither an install's inbound rules nor its service exist (the step fails on any skip)" }],
  // C#
  ['desktop/runner/test/Rpa.Runner.Core.Tests/PolicyTests.cs', '!OperatingSystem.IsLinux()', { job: 'desktop.yml core-tests', os: 'linux' }],
  // WindowsFact and WindowsTheory: core-tests (Linux) leaves their Category Windows out; the windows job runs them.
  ['desktop/runner/test/Rpa.Supervisor.Core.Tests/MachineKeyWindowsTests.cs', '!OperatingSystem.IsWindows()', WINDOWS],
  ['desktop/runner/test/Rpa.Supervisor.Core.Tests/ProtectedFileWindowsTests.cs', '!OperatingSystem.IsWindows()', WINDOWS],
];

/** Every conditional skip of every test file: file -> condition -> line numbers. */
function skipsFound() {
  const out = new Map();
  for (const file of testFiles()) {
    for (const s of scan(file, read(file))) {
      if (s.kind !== 'conditional') continue;
      const key = `${file}\n${s.cond}`;
      out.set(key, [...(out.get(key) ?? []), s.line]);
    }
  }
  return out;
}

/** The problems of an env row: the variable's value on every step of the claiming job that runs the file. */
function envProblems(file, where, at) {
  const [name, want] = where.env;
  const row = CLAIMS.find(([glob]) => matches(glob, file));
  if (!row || `${row[1]} ${row[2]}` !== where.job) return [`${at}: an env row names the job that claims the file (${row ? `${row[1]} ${row[2]}` : 'none'}), not ${where.job}`];
  const claimed = claimedSteps(row[1], row[2], row[3]);
  if (!claimed?.steps.length) return [`${at}: no step of ${where.job} runs the file's command`];
  const problems = [];
  const jobEnv = envMap(jobParts(claimed.lines).own, 4);
  for (const step of claimed.steps) {
    const stepEnv = envMap(step, 8);
    const value = stepEnv.has(name) ? stepEnv.get(name) : jobEnv.get(name);
    const ok = value !== undefined && (want instanceof RegExp ? want.test(value) : value === want);
    if (!ok) problems.push(`${at}: the step that runs it in ${where.job} sets ${name} to ${value === undefined ? 'nothing' : JSON.stringify(value)}, not ${want instanceof RegExp ? want : JSON.stringify(want)} (on the step or the job)`);
  }
  const folder = dirname(file);
  const reads = new RegExp(`process\\.env(?:\\.${escapeRegExp(name)}\\b|\\[\\s*['"]${escapeRegExp(name)}['"]\\s*\\])`);
  if (!readdirSync(join(ROOT, folder)).some((f) => /\.(m?[jt]s)$/.test(f) && reads.test(read(join(folder, f))))) problems.push(`${at}: no file in ${folder} reads process.env.${name}, so it cannot be what un-skips the test`);
  return problems;
}

test('every conditional skip in a test file is listed in SKIPS, and every row of SKIPS still matches one', () => {
  const found = skipsFound();
  assert.ok(found.size >= 20, `the scanner found only ${found.size} conditional skips`);
  const listed = new Set(SKIPS.map(([file, cond]) => `${file}\n${cond}`));
  const problems = [];
  for (const [key, lines] of found) {
    if (listed.has(key)) continue;
    const [file, cond] = key.split('\n');
    problems.push(
      `${file}:${lines.join(',')}: the skip condition \`${cond}\` is not in SKIPS (.github/scripts/test/test-skips.test.mjs). ` +
        `Add ['${file}', ${JSON.stringify(cond)}, { job: '<workflow>.yml <job>', env: ['<VARIABLE>', '<the value the job sets>'] }], ` +
        `or { job, os: 'linux' | 'windows' }, { job, why: '<what of the runner makes it run>' }, or { none: '<why no job runs it>' }.`,
    );
  }
  for (const key of listed) if (!found.has(key)) problems.push(`SKIPS lists \`${key.replaceAll('\n', '`: `')}\`, which no test file has any more: remove the row`);
  assert.equal(problems.length, 0, `\n${problems.join('\n')}`);
});

test('each row names a job that exists, and its condition is false there as far as the workflow text shows', () => {
  const problems = [];
  for (const [file, cond, where] of SKIPS) {
    const at = `${file} \`${cond}\``;
    if (where.none !== undefined) {
      if (where.job || where.env || where.os) problems.push(`${at}: a "none" row names no job, variable or system`);
      if (!where.none.trim()) problems.push(`${at}: say why no job runs it`);
      continue;
    }
    const [wfName, job] = where.job.split(' ');
    const lines = workflow(wfName)?.jobs[job];
    if (!lines) {
      problems.push(`${at}: ${where.job} does not exist; name the job that runs this test now`);
      continue;
    }
    if (!where.env && !where.os && !where.why) problems.push(`${at}: say what makes it run there (env, os or why)`);
    if (where.env) problems.push(...envProblems(file, where, at));
    if (where.os) {
      const runsOn = lines.find((l) => /^ {4}runs-on:/.test(l)) ?? '';
      const want = where.os === 'linux' ? /ubuntu/ : /windows/;
      if (!want.test(runsOn)) problems.push(`${at}: ${where.job} does not run on ${where.os} (${runsOn.trim() || 'no runs-on'})`);
    }
  }
  assert.equal(problems.length, 0, `\n${problems.join('\n')}`);
});

// The skips no job runs, by name: a new `none` row must be added here too, so it is a decision a reviewer sees. No
// count of rows or sites is pinned: pull requests built in parallel would each change the same number.
const NO_JOB = [
  'packages/eval/acceptance/acceptance.test.ts: !LIVE',
];

test('no row is listed twice, and the skips no job runs are the ones NO_JOB names', (t) => {
  const found = skipsFound();
  const keys = SKIPS.map(([file, cond]) => `${file}: ${cond}`);
  const twice = keys.filter((k, i) => keys.indexOf(k) !== i);
  assert.deepEqual(twice, [], 'SKIPS lists these twice: remove one');
  const none = SKIPS.filter(([, , w]) => w.none !== undefined).map(([file, cond]) => `${file}: ${cond}`);
  assert.deepEqual([...none].sort(), [...NO_JOB].sort(), 'the rows with `none` differ from NO_JOB: a skip no job runs is added (or removed) in both, by name');
  const sites = [...found.values()].reduce((n, lines) => n + lines.length, 0);
  t.diagnostic(`${SKIPS.length} rows, ${sites} skip sites; ${none.length} rows that no job runs`);
});
