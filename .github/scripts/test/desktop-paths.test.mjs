// desktop.yml runs the Windows end-to-end step through RPA Control from the checkout's own service. It has to run when
// what that step starts changes, on a pull request and on a push to main alike.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DESKTOP = fileURLToPath(new URL('../../workflows/desktop.yml', import.meta.url));

/** The `paths:` list of one trigger (`pull_request` or `push`) of desktop.yml. */
function pathsOf(trigger) {
  const lines = readFileSync(DESKTOP, 'utf8').split('\n');
  const at = lines.findIndex((l) => l === `  ${trigger}:`);
  assert.ok(at > 0, `desktop.yml has a ${trigger} trigger`);
  const start = lines.findIndex((l, i) => i > at && l === '    paths:');
  assert.ok(start > at, `the ${trigger} trigger has a paths list`);
  const found = [];
  for (const line of lines.slice(start + 1)) {
    const m = /^      - "(.+)"\s*$/.exec(line);
    if (m) found.push(m[1]);
    else if (!/^\s*#/.test(line)) break;
  }
  return found;
}

// What the scenario step starts from the checkout (desktop/installer/test/Invoke-CiControlScenario.ps1).
const SCENARIO_INPUTS = [
  'images/control/src/**',
  'images/control/protocol/*.mjs',
  'images/control/migrations/**',
  'images/control/package.json',
  'images/control/package-lock.json',
  'deploy/test/tls-front.mjs',
];

for (const trigger of ['pull_request', 'push']) {
  for (const path of SCENARIO_INPUTS) {
    test(`${trigger}: a change to ${path} runs the desktop workflow`, () => assert.ok(pathsOf(trigger).includes(path)));
  }
}

test('a pull request and a push to main run the desktop workflow for the same paths', () => {
  assert.deepEqual(pathsOf('push'), pathsOf('pull_request'));
});

test('the desktop workflow runs nightly, and a push to main does not cancel the nightly run', () => {
  const text = readFileSync(DESKTOP, 'utf8');
  assert.match(text, /^  schedule:\n    - cron: "[^"]+"$/m);
  assert.match(text, /group: desktop-.*github\.event_name == 'schedule'/);
});

// Markdown alone does not start the heavy path-filtered workflows (GitHub's rules: patterns in order, a `!` pattern
// removes what the ones before it matched, a later pattern adds it back). A workflow that is skipped by a `paths:` filter
// reports nothing, so none of these may be a required check (they are not: see ci.yml's `changes` job for those).
const globToRegExp = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0002').replace(/\*/g, '[^/]*').replace(/\u0001/g, '(?:.*/)?').replace(/\u0002/g, '.*')}$`);
function starts(patterns, path) {
  let hit = false;
  for (const p of patterns) {
    if (p.startsWith('!')) { if (globToRegExp(p.slice(1)).test(path)) hit = false; }
    else if (globToRegExp(p).test(path)) hit = true;
  }
  return hit;
}
/** The `paths:` list of the pull_request trigger of any workflow. */
function prPaths(file) {
  const text = readFileSync(fileURLToPath(new URL(`../../workflows/${file}`, import.meta.url)), 'utf8');
  const at = text.indexOf('\n  pull_request:\n');
  const from = text.indexOf('\n    paths:\n', at) + '\n    paths:\n'.length;
  return [...text.slice(from).split('\n').reduce((acc, l) => (acc.done || (!/^\s*#/.test(l) && !/^      - "/.test(l)) ? { ...acc, done: true } : { ...acc, list: /^      - "(.+)"/.test(l) ? [...acc.list, /"(.+)"/.exec(l)[1]] : acc.list }), { list: [], done: false }).list];
}

for (const trigger of ['pull_request', 'push']) {
  test(`${trigger}: Markdown under desktop/ does not start the desktop workflow, code and the inputs still do`, () => {
    const paths = pathsOf(trigger);
    assert.equal(starts(paths, 'desktop/docs/notes.md'), false);
    assert.equal(starts(paths, 'desktop/installer/NOTES.md'), false);
    assert.equal(starts(paths, 'desktop/runner/src/Rpa.Runner.Core/RunnerHost.cs'), true);
    assert.equal(starts(paths, 'desktop/installer/build/Stage.ps1'), true);
    assert.equal(starts(paths, 'desktop/installer/msi/Rpa.wxs'), true);
    // Inputs that are Markdown: the runner's tests read desktop/README.md; Stage.ps1 copies THIRD-PARTY-NOTICES.md; the
    // installer's Pester tests compare docs/install/windows.md with the installer.
    for (const input of ['desktop/README.md', 'THIRD-PARTY-NOTICES.md', 'docs/install/windows.md']) assert.equal(starts(paths, input), true, input);
    assert.equal(starts(paths, 'docs/guides/browser-bot.md'), false);
  });
}

test('the n8n compatibility and kind workflows do not start for Markdown under images/ or deploy/', () => {
  const compat = prPaths('n8n-compat.yml');
  assert.equal(starts(compat, 'images/control/README.md'), false);
  assert.equal(starts(compat, 'images/control/src/db.mjs'), true);
  // The node package's README is packed into the image they test; AGENTS.md and the step reference too.
  for (const input of ['packages/n8n-nodes-rpa/README.md', 'AGENTS.md', 'docs/reference/steps.md']) assert.equal(starts(compat, input), true, input);
  const kind = prPaths('kind-e2e.yml');
  for (const md of ['deploy/terraform/modules/aws-ecs-browser/README.md', 'deploy/helm/rpa-browser/README.md', 'images/control/README.md']) assert.equal(starts(kind, md), false, md);
  for (const code of ['deploy/helm/rpa-browser/values.yaml', 'images/control/src/db.mjs', 'images/browser/Dockerfile', '.github/workflows/kind-e2e.yml']) assert.equal(starts(kind, code), true, code);
});
