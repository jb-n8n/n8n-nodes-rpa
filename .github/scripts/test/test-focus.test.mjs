// No test file focuses the run on some tests or turns tests off whatever the run: no `.only` (describe, it, test,
// suite, bench, chained as in it.concurrent.only, or `only: true` in an options object), fdescribe or fit, no skip
// that holds in every run (describe/it/test.skip, xit, xdescribe, xtest, `skip: true` or a bare message in an options
// object on one line or several, a t.skip() or Set-ItResult -Skipped without an if on its line, Pester's bare -Skip or
// -Pending), no todo (`.todo`, `todo:` in an options object, `t.todo()` in a node:test body), and no xUnit `Skip =`
// ([Fact], [Theory] or [InlineData], on the attribute's line or a later one) without an if on its line. Comment lines, trailing comments and text
// inside string literals are not read (wiring.mjs's scanner). A conditional skip is test-skips.test.mjs's.
// What this does NOT prove: a focus or skip written in a way the scanner does not know (a mark built at run time, a
// vitest `--testNamePattern`, a CLI filter in a workflow, a test file excluded from its runner, `describe['only']`), or
// one split over lines so the mark and its condition are apart. Deliberate edits a reviewer sees are out of scope:
// adding an entry to ALLOWED, deleting this file.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read, scan, testFiles } from './wiring.mjs';

// `<file>:<what>` -> why it may stay. Empty: nothing needs one.
const ALLOWED = {};

test('no test file has a focus mark, an unconditional skip or a todo', () => {
  const problems = [];
  const used = new Set();
  for (const file of testFiles()) {
    for (const s of scan(file, read(file))) {
      if (s.kind !== 'unconditional') continue;
      const key = `${file}:${s.what}`;
      if (key in ALLOWED) used.add(key);
      else problems.push(`${file}:${s.line}: ${s.what}. Remove it, or make the skip conditional and list it in test-skips.test.mjs.`);
    }
  }
  for (const key of Object.keys(ALLOWED)) if (!used.has(key)) problems.push(`ALLOWED lists ${key}, which no test file has any more: remove it`);
  assert.equal(problems.length, 0, `\n${problems.join('\n')}`);
});

// The marks are built from parts, so this file holds none of them itself.
const mark = (...parts) => parts.join('');
const kinds = (path, lines) => scan(path, lines.join('\n')).map((s) => (s.kind === 'unconditional' ? s.what : `if ${s.cond}`));

test('the scanner finds each kind of mark on one line, and not the same words in a message or a comment', () => {
  const js = [
    mark('describe', '.only', "('a', () => {});"),
    mark('it', '.skip', "('b', () => {});"),
    mark('test', '.todo', "('c');"),
    mark('f', 'it', "('d', () => {});"),
    mark('x', 'describe', "('e', () => {});"),
    mark("test('f', { ", 'only', ': true }, () => {});'),
    mark("test('g', { ", 'skip', ": 'not yet' }, () => {});"),
    mark("test('h', { ", 'skip', ': true }, () => {});'),
    mark("test('i', { ", 'todo', ": 'later' }, () => {});"),
    mark("test('j', (t) => { t", '.skip', "('x'); });"),
    mark("it('does not fit (or none)', () => {}); // describe", '.only', '('),
    mark('// it', '.only', "('k', () => {});"),
    mark("test('l', { ", 'skip', ": process.platform === 'win32' && 'no SIGTERM' }, () => {});"),
    mark("if (!process.env.X) return t", '.skip', "('needs X');"),
  ];
  assert.deepEqual(kinds('a.test.ts', js), [
    'describe.only', 'it.skip', 'test.todo', 'fit', 'xdescribe', 'only: true', "skip: '…'", 'skip: true', "todo: 'later'",
    't.skip() without an if on its line', "if process.platform === 'win32' && '…'", 'if !process.env.X',
  ]);
  const ps1 = [mark("It 'a' ", '-Skip', ' {'), mark("It 'b' ", '-Skip:', '$true {'), mark("It 'c' ", '-Skip:', "($env:OS -ne 'Windows_NT') {"), mark('  Set-ItResult ', '-Skipped', " -Because 'x'")];
  assert.deepEqual(kinds('a.Tests.ps1', ps1), ['-Skip', '-Skip:$true', "if $env:OS -ne 'Windows_NT'", 'Set-ItResult without an if on its line']);
  const cs = [mark('[Fact(', 'Skip', ' = "flaky")]'), mark('if (!OperatingSystem.IsLinux()) ', 'return;'), mark('        if (!OperatingSystem.IsWindows()) ', 'Skip', ' = "needs Windows";')];
  assert.deepEqual(kinds('ATests.cs', cs), ['Skip = … (xUnit)', 'if !OperatingSystem.IsLinux()', 'if !OperatingSystem.IsWindows()']);
});

test('the scanner finds marks in ordinary formatted code: objects over lines, chained modifiers, a body, a later line', () => {
  // A node:test options object over several lines, as a formatter writes a long call.
  assert.deepEqual(kinds('a.test.js', ["test('a', {", mark('  ', 'skip', ": !process.env.X && 'needs X',"), '  timeout: 5000,', '}, () => {});']), ["if !process.env.X && '…'"]);
  assert.deepEqual(kinds('a.test.js', ["test('b', {", mark('  ', 'skip', ': true,'), '}, () => {});']), ['skip: true']);
  assert.deepEqual(kinds('a.test.js', ["test('c', {", mark('  ', 'only', ': true,'), mark('  ', 'todo', ": 'x',"), '}, () => {});']), ['only: true', "todo: 'x'"]);
  // node:test's todo from inside a running test.
  assert.deepEqual(kinds('a.test.js', ["test('d', (t) => {", mark('  t', '.todo', "('later');"), '});']), ['t.todo()']);
  // vitest's chained modifiers.
  assert.deepEqual(kinds('a.test.ts', [mark('it', '.concurrent', '.only', "('e', () => {});"), mark('describe', '.sequential', '.skip', "('f', () => {});")]), ['it.concurrent.only', 'describe.sequential.skip']);
  // xUnit's Skip on a later line of the attribute, and on [InlineData].
  assert.deepEqual(kinds('ATests.cs', ['[Fact(', mark('    ', 'Skip', ' = "flaky")]'), 'public void A() {}', mark('[InlineData(1, ', 'Skip', ' = "x")]')]), ['Skip = … (xUnit)', 'Skip = … (xUnit)']);
  // An early return on the environment: on the if's line, on the next line, and through `const { env } = process`.
  assert.deepEqual(kinds('a.test.js', [mark('  if (!process.env.X) ', 'return;')]), ['if !process.env.X']);
  assert.deepEqual(kinds('a.test.js', ['  if (!process.env.Y) {', mark('    ', 'return;'), '  }']), ['if !process.env.Y']);
  assert.deepEqual(kinds('a.test.js', ['  const { env } = process;', mark('  if (!env.Z) ', 'return;')]), ['if !env.Z']);
  // Not marks: an import of `skip`, a shorthand on its own line, a property named like one, a return on another condition.
  assert.deepEqual(kinds('a.test.js', ["import { skip, sleep } from './docker.js';", '  skip,', "const r = { skipped: 1, onlyOnce: true };", '  if (!found) return;']), []);
});
