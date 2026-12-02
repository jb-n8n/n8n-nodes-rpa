// No test file focuses the run on some tests or turns tests off whatever the run: no `.only` (describe, it, test,
// suite, bench, or `{ only: true }`), fdescribe or fit, no skip that holds in every run (describe/it/test.skip, xit,
// xdescribe, xtest, `{ skip: true }` or a bare message, a t.skip() or Set-ItResult -Skipped without an if on its line,
// Pester's bare -Skip or -Pending), no todo (`.todo`, `{ todo }`), and no xUnit [Fact(Skip = ...)] or
// [Theory(Skip = ...)]. Comment lines and text inside string literals are not read (wiring.mjs's scanner). A
// conditional skip is test-skips.test.mjs's.
// What this does NOT prove: a focus or skip written in a way the scanner does not know (a mark built at run time, a
// vitest `--testNamePattern`, a CLI filter in a workflow, a test file excluded from its runner), or one split over lines
// so the mark and its condition are apart.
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

test('the scanner finds each kind of mark, and not the same words in a message or a comment', () => {
  const kinds = (path, text) => scan(path, text).map((s) => (s.kind === 'unconditional' ? s.what : `if ${s.cond}`));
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
  ].join('\n');
  assert.deepEqual(kinds('a.test.ts', js), [
    'describe.only', 'it.skip', 'test.todo', 'fit', 'xdescribe', 'only: true', "skip: '…'", 'skip: true', "todo: 'later'",
    't.skip() without an if on its line', "if process.platform === 'win32' && '…'", 'if !process.env.X',
  ]);
  const ps1 = [mark("It 'a' ", '-Skip', ' {'), mark("It 'b' ", '-Skip:', '$true {'), mark("It 'c' ", '-Skip:', "($env:OS -ne 'Windows_NT') {"), mark('  Set-ItResult ', '-Skipped', " -Because 'x'")].join('\n');
  assert.deepEqual(kinds('a.Tests.ps1', ps1), ['-Skip', '-Skip:$true', "if $env:OS -ne 'Windows_NT'", 'Set-ItResult without an if on its line']);
  const cs = [mark('[Fact(', 'Skip', ' = "flaky")]'), mark('if (!OperatingSystem.IsLinux()) ', 'return;')].join('\n');
  assert.deepEqual(kinds('ATests.cs', cs), ['[Fact(Skip = …)]', 'if !OperatingSystem.IsLinux()']);
});
