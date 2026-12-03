// The Chromium install action (.github/actions/install-chromium/action.yml) restores the browser cache on every run and
// saves it on the default branch only: a pull request that saved would leave its own copy, which no other pull request
// can read, and enough of them evict the copy on the default branch. Plain actions/cache@ restores and saves.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './wiring.mjs';

const ACTION = '.github/actions/install-chromium/action.yml';
const usesLines = (text) => text.split('\n').filter((line) => /^\s*(-\s+)?uses:/.test(line));

test('the action never uses actions/cache in its restore-and-save form', () => {
  const plain = usesLines(read(ACTION)).filter((line) => /uses:\s+actions\/cache@/.test(line));
  assert.deepEqual(plain, []);
});

test('the action restores the cache, and saves only on the default branch after a miss', () => {
  const text = read(ACTION);
  assert.equal(usesLines(text).filter((line) => /actions\/cache\/restore@[0-9a-f]{40}/.test(line)).length, 1);
  const saves = text.split(/\n(?=    - )/).filter((step) => /uses:\s+actions\/cache\/save@/.test(step));
  assert.equal(saves.length, 1);
  const condition = /^\s*if:\s*(.+)$/m.exec(saves[0])?.[1] ?? '';
  assert.match(condition, /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
  assert.match(condition, /steps\.restore\.outputs\.cache-hit != 'true'/);
  assert.match(condition, /inputs\.cache == 'true'/);
});
