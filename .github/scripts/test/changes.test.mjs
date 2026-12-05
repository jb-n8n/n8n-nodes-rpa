// .github/scripts/changes.sh: which CI jobs a list of changed paths needs, and every class true whenever the range is
// not a pull request's. Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../changes.sh', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const KEYS = ['engine', 'acceptance', 'packages', 'deploy', 'browser_image', 'images', 'n8n_image', 'control_db', 'control_image', 'control_e2e'];

const parse = (out) => Object.fromEntries(out.trim().split('\n').map((l) => l.split('=')));
const classify = (paths) => parse(execFileSync('bash', [SCRIPT, '--stdin'], { input: paths.join('\n'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }));
const only = (...keys) => Object.fromEntries(KEYS.map((k) => [k, keys.includes(k) ? 'true' : 'false']));
const ALL = only(...KEYS);

test('prints one key=true|false line per class, in a fixed order', () => {
  const out = execFileSync('bash', [SCRIPT, '--stdin'], { input: 'docs/guides/browser-bot.md\n', encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
  assert.deepEqual(out.trim().split('\n').map((l) => l.split('=')[0]), KEYS);
  for (const line of out.trim().split('\n')) assert.match(line, /^[a-z0-9_]+=(true|false)$/);
});

// What runs for which change: one row per kind of change, with every class it makes true.
const CASES = [
  ['a guide only', ['docs/guides/browser-bot.md'], only('packages')],
  ['the changelog only', ['CHANGELOG.md'], only('packages')],
  ['a sample step document (the engine checks every one)', ['docs/samples/sandbox-rows.steps.json'], only('engine', 'packages')],
  ['the step reference (the engine checks its JSON blocks; the n8n image bundles it)', ['docs/reference/steps.md'], only('engine', 'packages', 'n8n_image')],
  ['the root README (the engine checks its JSON blocks)', ['README.md'], only('engine', 'packages')],
  ['AGENTS.md (the n8n image copies it)', ['AGENTS.md'], only('packages', 'n8n_image')],
  ['the engine (the n8n image bakes it into the node)', ['packages/engine/src/run.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the engine's package.json (the image tests use its playwright-core)", ['packages/engine/package.json'], only('engine', 'acceptance', 'packages', 'browser_image', 'n8n_image', 'control_e2e')],
  ['the node package', ['packages/n8n-nodes-rpa/nodes/Playwright/execute.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the node package's README (the npm package and the n8n image carry it; no run reads it)", ['packages/n8n-nodes-rpa/README.md'], only('packages', 'n8n_image')],
  ['the skill (the n8n image copies it)', ['skills/rpa-bot-builder/SKILL.md'], only('packages', 'n8n_image')],
  ["the control service's README (its tests read it; the image leaves it out)", ['images/control/README.md'], only('packages', 'control_db')],
  ["a Terraform module's README", ['deploy/terraform/modules/aws-ecs-browser/README.md'], only('packages')],
  ["the Helm chart's README", ['deploy/helm/rpa-browser/README.md'], only('packages')],
  ["the desktop runner's README", ['desktop/README.md'], only('packages')],
  ['a Markdown file under images/browser (the image copies none)', ['images/browser/NOTES.md'], only('packages')],
  ['one Markdown file and one code file: what the code file runs', ['deploy/terraform/modules/aws-ecs-browser/README.md', 'deploy/helm/rpa-browser/values.yaml'], only('packages', 'deploy')],
  ['a Markdown file and an image file: what the image file runs', ['docs/guides/browser-bot.md', 'images/browser/Dockerfile'], only('packages', 'browser_image', 'images')],
  ["the node package's templates (the engine checks their steps)", ['packages/n8n-nodes-rpa/templates/approve-by-email.json'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ['the eval package (it is not part of the node: no end-to-end run)', ['packages/eval/src/run.ts'], only('engine', 'acceptance', 'packages', 'n8n_image')],
  ['the sample site', ['sandbox/portal/erp.js'], only('engine', 'acceptance', 'packages', 'n8n_image')],
  ['the desktop runner', ['desktop/runner/src/Rpa.Runner.Core/RunnerHost.cs'], only('packages')],
  ["the desktop runner's service (the engine's tests read its refusal texts)", ['desktop/runner/src/Rpa.Runner.Core/RunnerService.cs'], only('packages', 'engine')],
  ['Stage.ps1 (the engine pins its Node and browser versions)', ['desktop/installer/build/Stage.ps1'], only('engine', 'packages')],
  ["the installer (the desktop runner module's Terraform test reads it)", ['desktop/installer/Install-Rpa.ps1'], only('packages', 'deploy')],
  ['the Helm chart', ['deploy/helm/rpa-browser/values.yaml'], only('packages', 'deploy')],
  ['the alert rules and the dashboard (promtool in make -C deploy check)', ['deploy/monitoring/rpa-alerts.yaml', 'deploy/monitoring/rpa-dashboard.json'], only('packages', 'deploy')],
  ['a deploy script', ['deploy/scripts/desktop-testbed.sh'], only('packages', 'deploy')],
  ["the browser image's Dockerfile", ['images/browser/Dockerfile'], only('packages', 'browser_image', 'images')],
  ['the gate', ['images/browser/gate/gate.mjs'], only('engine', 'acceptance', 'packages', 'browser_image', 'images', 'n8n_image')],
  ["the browser server's package.json (the engine pins the same playwright)", ['images/browser/server/package.json'], only('engine', 'packages', 'browser_image', 'images')],
  ['the control service (its database tests and the end-to-end test; its Node tests also run in packages)', ['images/control/src/db.mjs'], only('packages', 'control_db', 'control_image', 'control_e2e')],
  ['a control migration', ['images/control/migrations/0003_next.sql'], only('packages', 'control_db', 'control_image', 'control_e2e')],
  ["the control image's Dockerfile", ['images/control/Dockerfile'], only('packages', 'control_db', 'control_image', 'control_e2e')],
  ['the compose file (the image tests read it; the end-to-end test starts it)', ['docker-compose.yml'], only('packages', 'browser_image', 'control_e2e')],
  ['the queue-mode compose file (the end-to-end test starts it)', ['docker-compose.queue.yml'], only('packages', 'control_e2e')],
  ['the n8n Dockerfile (the end-to-end test builds it)', ['docker/n8n.Dockerfile'], only('packages', 'n8n_image', 'control_e2e')],
  ['the end-to-end test through RPA Control (deploy/ is make -C deploy check\'s)', ['deploy/test/control-e2e.sh'], only('packages', 'deploy', 'control_e2e')],
  ["the engine's transport through RPA Control", ['packages/engine/src/desktop/control-client.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the node's RPA Control credential", ['packages/n8n-nodes-rpa/nodes/Playwright/control.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the node's policy gate (a run through RPA Control passes it)", ['packages/n8n-nodes-rpa/nodes/Playwright/policy-gate.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the node's policy", ['packages/n8n-nodes-rpa/nodes/Playwright/policy.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the node's configuration", ['packages/n8n-nodes-rpa/nodes/Playwright/config.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the node's engine setup", ['packages/n8n-nodes-rpa/nodes/Playwright/engine.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the node's Run Steps properties", ['packages/n8n-nodes-rpa/nodes/Playwright/description/runSteps.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the node's class", ['packages/n8n-nodes-rpa/nodes/Playwright/Playwright.node.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ['the RPA Control credential', ['packages/n8n-nodes-rpa/credentials/RpaControlApi.credentials.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ["the engine's secret masking (the RPA Control client imports it)", ['packages/engine/src/secrets/mask.ts'], only('engine', 'acceptance', 'packages', 'n8n_image', 'control_e2e')],
  ['RPA Control\'s protocol module (the service runs it; the n8n image bakes it in)', ['images/control/protocol/limits.mjs'], only('packages', 'control_db', 'control_image', 'control_e2e')],
  ["the end-to-end test's TLS front", ['deploy/test/tls-front.mjs'], only('packages', 'deploy', 'control_e2e')],
  ["the end-to-end test's compose file", ['deploy/test/control-e2e.compose.yml'], only('packages', 'deploy', 'control_e2e')],
  ["the development compose file (the end-to-end test does not start it)", ['docker-compose.dev.yml'], only('packages', 'browser_image')],
  ['another workflow', ['.github/workflows/codeql.yml'], only('packages')],
  ['this workflow', ['.github/workflows/ci.yml'], ALL],
  ['a local action the jobs use (the Chromium install)', ['.github/actions/install-chromium/action.yml'], ALL],
  ['the change filter itself', ['.github/scripts/changes.sh'], ALL],
  ['the lockfile', ['pnpm-lock.yaml'], ALL],
  ['the root package.json', ['package.json'], ALL],
  ['.gitattributes (it changes how every file is checked out)', ['.gitattributes'], ALL],
  ['a nested .gitattributes', ['docs/.gitattributes'], ALL],
  ['a TypeScript file anywhere (the engine reads every .ts file)', ['deploy/scripts/new-helper.ts'], only('engine', 'packages', 'deploy')],
  ['docs and deploy together', ['docs/deploy/kubernetes.md', 'deploy/helm/rpa-browser/Chart.yaml'], only('packages', 'deploy')],
];

for (const [name, paths, want] of CASES) {
  test(`${name}: ${paths.join(', ')}`, () => assert.deepEqual(classify(paths), want));
}

// The n8n image the end-to-end test builds bundles the engine into the node package: every tracked file of both packages
// must run the end-to-end job, so a new file there cannot be missed.
test('every tracked file of the engine and the node package is an input of control_e2e', () => {
  const tracked = execFileSync('git', ['ls-files', '-z', 'packages/engine', 'packages/n8n-nodes-rpa'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(tracked.length > 50, `found only ${tracked.length}`);
  // Markdown is the exception: the package README is packed, but no run through RPA Control reads it.
  const missed = tracked.filter((p) => !p.endsWith('.md') && classify([p]).control_e2e !== 'true');
  assert.deepEqual(missed, []);
});

test('no paths at all: every class is true', () => assert.deepEqual(classify([]), ALL));

test('a path holding a byte that is not UTF-8 still matches (globs compare bytes, whatever the locale)', () => {
  const input = Buffer.concat([Buffer.from('docs/'), Buffer.from([0xff]), Buffer.from('.ts\n')]);
  for (const locale of ['C.UTF-8', 'en_US.UTF-8']) {
    const out = execFileSync('bash', [SCRIPT, '--stdin'], { input, encoding: 'utf8', env: { ...process.env, LC_ALL: locale, LANG: locale }, stdio: ['pipe', 'pipe', 'ignore'] });
    assert.equal(parse(out).engine, 'true', locale);
  }
});

// The engine suite reads files outside packages/engine by their path from the repository root. Every such path its tests
// name must make engine true: a test that starts reading another document must be added to the engine class.
test("every repository path the engine's tests name is an input of the engine class", () => {
  const dir = join(ROOT, 'packages/engine/test');
  const files = [];
  const walk = (d) => readdirSync(d).forEach((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : /\.(ts|js|mjs)$/.test(n) && files.push(join(d, n))));
  walk(dir);
  const named = new Set();
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue; // comments name documents they do not read
      for (const m of line.matchAll(/['"`]((?:\.\.\/){3})?((?:README|AGENTS|THIRD-PARTY-NOTICES|SECURITY|CHANGELOG)\.md|(?:docs|desktop|deploy|images|docker|skills|sandbox|packages\/(?!engine\/)[a-z0-9-]+)\/[A-Za-z0-9_./${}-]*)/g)) {
        named.add(m[2].replace(/\$\{[^}]*\}.*$/, 'x'));
      }
    }
  }
  assert.ok(named.size >= 5, `found only ${[...named].join(', ')}`);
  const missed = [...named].filter((p) => classify([p]).engine !== 'true');
  assert.deepEqual(missed, [], `${relative(ROOT, dir)} reads these, but changes.sh does not count them for the engine`);
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
}
const run = (cwd, event) => parse(execFileSync('bash', [SCRIPT], { cwd, encoding: 'utf8', env: { ...process.env, EVENT: event }, stdio: ['ignore', 'pipe', 'ignore'] }));

/** A repository whose HEAD is a pull request's merge commit: main gets a guide, the branch changes `changed`. */
function mergeRepo(changed) {
  const dir = mkdtempSync(join(tmpdir(), 'changes-'));
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'x\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'pr');
  for (const path of changed) {
    execFileSync('mkdir', ['-p', join(dir, path, '..')]);
    writeFileSync(join(dir, path), 'y\n');
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'change');
  git(dir, 'checkout', '-q', 'main');
  execFileSync('mkdir', ['-p', join(dir, 'docs')]);
  writeFileSync(join(dir, 'docs/other.md'), 'z\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'main moves on');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'merge', 'pr');
  return dir;
}

test("a pull request: the merge commit's changes against its base, not main's own", () => {
  assert.deepEqual(run(mergeRepo(['deploy/helm/rpa-browser/values.yaml']), 'pull_request'), only('packages', 'deploy'));
});

test('a rename counts as both paths', () => {
  const dir = mergeRepo(['deploy/old.txt']);
  git(dir, 'checkout', '-q', '-b', 'pr2');
  git(dir, 'mv', 'deploy/old.txt', 'docs/old.txt');
  git(dir, 'commit', '-q', '-m', 'move');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'merge 2', 'pr2');
  assert.equal(run(dir, 'pull_request').deploy, 'true');
});

for (const event of ['push', 'schedule', 'workflow_dispatch', '']) {
  test(`not a pull request (${event || 'no event'}): every class is true`, () => assert.deepEqual(run(mergeRepo(['docs/a.md']), event), ALL));
}

test('a pull request whose HEAD is not a merge commit: every class is true', () => {
  const dir = mergeRepo(['docs/a.md']);
  git(dir, 'checkout', '-q', 'pr');
  assert.deepEqual(run(dir, 'pull_request'), ALL);
});

test('a pull request whose parents were not fetched (a shallow clone of depth 1): every class is true', () => {
  const src = mergeRepo(['docs/a.md']);
  const dir = mkdtempSync(join(tmpdir(), 'changes-shallow-'));
  git(dir, 'clone', '-q', '--depth', '1', `file://${src}`, 'c');
  assert.deepEqual(run(join(dir, 'c'), 'pull_request'), ALL);
});
