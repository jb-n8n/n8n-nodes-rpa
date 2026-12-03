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
