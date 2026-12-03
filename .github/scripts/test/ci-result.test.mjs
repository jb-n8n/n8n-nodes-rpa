// .github/scripts/ci-result.mjs: the outcome of ci.yml's required `test` job for each combination of its needs' results.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decide } from '../ci-result.mjs';

const SCRIPT = fileURLToPath(new URL('../ci-result.mjs', import.meta.url));
// As ci.yml's `test` job calls it.
const SPECS = ['packages', 'engine:engine', 'acceptance:acceptance'];
const CLASSES = { engine: 'true', acceptance: 'true', packages: 'true', deploy: 'true', browser_image: 'true', images: 'true', n8n_image: 'true', control_db: 'true', control_image: 'true', control_e2e: 'true' };

/** The needs context: `changes` with its result and outputs, then each job's result. */
function needs({ changes = 'success', outputs = {}, packages = 'success', engine = 'success', acceptance = 'success' } = {}) {
  // A job that did not succeed has no outputs (GitHub gives an empty object).
  return {
    changes: { result: changes, outputs: changes === 'success' ? { ...CLASSES, ...outputs } : {} },
    packages: { result: packages, outputs: {} },
    engine: { result: engine, outputs: {} },
    acceptance: { result: acceptance, outputs: {} },
  };
}

// [what happened, needs, the outcome of `test`]
const CASES = [
  ['every job succeeded', needs(), true],
  ['a docs-only change: engine and acceptance skipped by the filter', needs({ outputs: { engine: 'false', acceptance: 'false' }, engine: 'skipped', acceptance: 'skipped' }), true],
  ['one engine shard failed', needs({ engine: 'failure' }), false],
  ['packages failed', needs({ packages: 'failure' }), false],
  ['acceptance cancelled (its time limit)', needs({ acceptance: 'cancelled' }), false],
  ['packages cancelled', needs({ packages: 'cancelled' }), false],
  ['packages skipped (it has no class: never a filter skip)', needs({ packages: 'skipped' }), false],
  ['engine skipped although changes said engine=true (its need failed or its condition was wrong)', needs({ engine: 'skipped' }), false],
  ['changes failed: engine and acceptance ran and passed, but the filter is broken', needs({ changes: 'failure' }), false],
  ['changes failed and engine was skipped (no outputs: never a filter skip)', needs({ changes: 'failure', engine: 'skipped', acceptance: 'skipped' }), false],
  ['changes cancelled', needs({ changes: 'cancelled', engine: 'skipped', acceptance: 'skipped' }), false],
  ['changes skipped', needs({ changes: 'skipped', engine: 'skipped', acceptance: 'skipped' }), false],
  ['a filter skip next to a failure', needs({ outputs: { engine: 'false' }, engine: 'skipped', acceptance: 'failure' }), false],
  ['skipped with an output that is neither true nor false', needs({ outputs: { engine: '' }, engine: 'skipped' }), false],
];

for (const [name, n, want] of CASES) {
  test(`${name}: test ${want ? 'passes' : 'fails'}`, () => {
    const { ok, lines } = decide(n, SPECS);
    assert.equal(ok, want, lines.join('\n'));
  });
}

test('a need the job was not told about fails it', () => {
  const n = { ...needs(), control: { result: 'success', outputs: {} } };
  assert.equal(decide(n, SPECS).ok, false);
});

test('a job it was told about that is not a need fails it', () => {
  assert.equal(decide(needs(), [...SPECS, 'control']).ok, false);
});

test('as a command: the exit code and an error annotation per failed need', () => {
  const run = (n) => spawnSync(process.execPath, [SCRIPT, ...SPECS], { env: { ...process.env, NEEDS: JSON.stringify(n) }, encoding: 'utf8' });
  const good = run(needs({ outputs: { engine: 'false' }, engine: 'skipped' }));
  assert.equal(good.status, 0, good.stdout);
  assert.match(good.stdout, /ok {3}engine: skipped \(nothing it reads changed: engine=false\)/);
  const bad = run(needs({ engine: 'failure' }));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^::error::FAIL engine: failure$/m);
  const garbage = spawnSync(process.execPath, [SCRIPT, ...SPECS], { env: { ...process.env, NEEDS: 'not json' }, encoding: 'utf8' });
  assert.equal(garbage.status, 1);
});
