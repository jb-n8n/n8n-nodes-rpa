// The paths CodeQL leaves out (codeql.yml, the init step's `paths-ignore`) are exactly these, so a later edit cannot
// quietly leave product code out of the analysis: a change to the list changes this test, with its reason.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CODEQL = fileURLToPath(new URL('../../workflows/codeql.yml', import.meta.url));

/** Each path CodeQL leaves out, and why that is safe. */
const IGNORED = {
  // The sample site: a deliberately weak mock with attack pages for tests; SECURITY.md puts it out of scope.
  'sandbox/**': 'sample site',
  // Every folder named test or tests holds tests and their fixtures (the packages', the images', the desktop
  // projects', .github/scripts, deploy/scripts, deploy/test, docker/test, the Helm and Terraform tests). None is in an
  // npm package's `files`, copied into an image, or part of the Windows package.
  '**/test/**': 'tests',
  '**/tests/**': 'tests',
  // The acceptance suite: tests that drive the engine against the sample site.
  'packages/eval/acceptance/**': 'acceptance tests',
  // Installed dependencies and build output: not the repository's source (the source they are built from is scanned).
  '**/node_modules/**': 'dependencies',
  '**/dist/**': 'build output',
};

const indentOf = (line) => /^(\s*)/.exec(line)[1].length;
const skippable = (line) => line.trim() === '' || line.trim().startsWith('#');

/** Every CodeQL configuration block (`config: |`) of the workflow, each as its lines. Fails when there is none. */
function configBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  lines.forEach((line, at) => {
    if (!/^\s*config:\s*\|\s*$/.test(line)) return;
    const end = lines.findIndex((l, i) => i > at && l.trim() !== '' && indentOf(l) <= indentOf(line));
    blocks.push(lines.slice(at + 1, end < 0 ? undefined : end));
  });
  assert.ok(blocks.length > 0, 'codeql.yml gives the init step a config block');
  return blocks;
}

/** A list item's value as YAML reads it: without quotes, and without a trailing comment when it is not quoted. */
function itemValue(raw) {
  const quoted = /^"(.*)"\s*(#.*)?$/.exec(raw) ?? /^'(.*)'\s*(#.*)?$/.exec(raw);
  return quoted ? quoted[1] : raw.replace(/\s+#.*$/, '');
}

/**
 * The `paths-ignore` lists of one configuration block, each as its entries. Inside a list, blank lines and comment
 * lines are skipped, as YAML skips them; any other line indented deeper than the key that is not a `- item` fails.
 */
function pathsIgnoreLists(block) {
  const lists = [];
  block.forEach((line, at) => {
    const key = /^(\s*)paths-ignore:\s*(.*)$/.exec(line);
    if (!key) return;
    assert.ok(key[2] === '' || key[2].startsWith('#'), `paths-ignore is written one item per line, not as "${line.trim()}"`);
    const entries = [];
    for (const item of block.slice(at + 1)) {
      if (skippable(item)) continue;
      if (indentOf(item) <= key[1].length) break;
      const m = /^\s*-\s+(.+?)\s*$/.exec(item);
      assert.ok(m, `a line in paths-ignore that is not a "- item": "${item.trim()}"`);
      entries.push(itemValue(m[1]));
    }
    lists.push(entries);
  });
  return lists;
}

/** What CodeQL leaves out according to codeql.yml; fails on anything else that narrows or widens the scan. */
function ignoredPaths(text) {
  const blocks = configBlocks(text);
  const lists = blocks.flatMap(pathsIgnoreLists);
  assert.equal(lists.length, 1, 'one paths-ignore list in all of the CodeQL configuration');
  for (const block of blocks) assert.ok(!block.some((l) => /^\s*paths:/.test(l)), 'no paths list: it would narrow the scan');
  assert.doesNotMatch(text, /^\s*config-file:/m, 'no other configuration file');
  return lists[0];
}

test('CodeQL leaves out exactly the sample site, test folders, the acceptance suite, dependencies and build output', () => {
  assert.deepEqual(ignoredPaths(readFileSync(CODEQL, 'utf8')), Object.keys(IGNORED));
});

// The reader against edited copies of codeql.yml: each edit adds a path the way YAML still reads as part of the
// configuration, or writes the same list differently.
const real = readFileSync(CODEQL, 'utf8');
const LAST = '              - "**/dist/**"\n';
const SECOND_CONFIG = [
  '',
  '  other:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: github/codeql-action/init@915412ff23e8b7659517e607487dbeae018f2934 # v4.39.5',
  '        with:',
  '          config: |',
  '            paths-ignore:',
  '              - packages/**',
  '',
].join('\n');
const edit = (from, to) => {
  assert.ok(real.includes(from), `the edit applies: ${JSON.stringify(from)}`);
  return real.replace(from, to);
};

for (const [name, text] of [
  ['an entry after a comment line', () => edit(LAST, `${LAST}              # reason\n              - packages/**\n`)],
  ['an entry after a blank line', () => edit(LAST, `${LAST}\n              - packages/**\n`)],
  ['an entry with a trailing comment', () => edit(LAST, `${LAST}              - packages/** # reason\n`)],
  ['a second config block with another list', () => `${real.trimEnd()}\n${SECOND_CONFIG}`],
  ['a line in the list that is not an item', () => edit(LAST, `${LAST}              packages/**\n`)],
  ['a flow-style list', () => real.replace(/ {12}paths-ignore:\n( {14}- .*\n)+/, '            paths-ignore: [sandbox/**, packages/**]\n')],
  ['a paths list', () => edit('            paths-ignore:\n', '            paths:\n              - sandbox/**\n            paths-ignore:\n')],
  ['a configuration file', () => edit('          config: |\n', '          config-file: ./codeql-config.yml\n          config: |\n')],
]) {
  test(`the guard fails on ${name}`, () => {
    const edited = text();
    assert.notEqual(edited, real);
    assert.throws(() => assert.deepEqual(ignoredPaths(edited), Object.keys(IGNORED)));
  });
}

test('the guard reads list items written with single or double quotes as their values', () => {
  const quoted = edit('              - sandbox/**\n', "              - 'sandbox/**'\n").replace('              - packages/eval/acceptance/**\n', '              - "packages/eval/acceptance/**"\n');
  assert.notEqual(quoted, real);
  assert.deepEqual(ignoredPaths(quoted), Object.keys(IGNORED));
});

test('the guard fails when the workflow has no config block', () => {
  assert.throws(() => ignoredPaths(real.replace('          config: |\n', '          configuration: |\n')), /config block/);
});
