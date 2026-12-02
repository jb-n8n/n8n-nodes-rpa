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

/** The CodeQL configuration codeql.yml gives the init step (`config: |`), as its lines. */
function configBlock(text) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => /^\s*config:\s*\|\s*$/.test(l));
  assert.ok(at >= 0, 'codeql.yml gives the init step a config block');
  const indent = /^(\s*)/.exec(lines[at])[1].length;
  const end = lines.findIndex((l, i) => i > at && l.trim() !== '' && /^(\s*)/.exec(l)[1].length <= indent);
  return lines.slice(at + 1, end < 0 ? undefined : end);
}

/** The `paths-ignore` entries of the CodeQL configuration, in order. */
function pathsIgnore(lines) {
  const start = lines.findIndex((l) => /^\s*paths-ignore:\s*$/.test(l));
  assert.ok(start >= 0, 'the CodeQL configuration has a paths-ignore list');
  const indent = /^(\s*)/.exec(lines[start])[1].length;
  const out = [];
  for (const line of lines.slice(start + 1)) {
    const m = /^(\s*)-\s*(.+?)\s*$/.exec(line);
    if (!m || m[1].length <= indent) break;
    out.push(m[2].replace(/^"(.*)"$/, '$1'));
  }
  return out;
}

test('CodeQL leaves out exactly the sample site, test folders, the acceptance suite, dependencies and build output', () => {
  const text = readFileSync(CODEQL, 'utf8');
  const config = configBlock(text);
  assert.deepEqual(pathsIgnore(config), Object.keys(IGNORED));
  // Nothing else in the configuration narrows what is scanned: no second list, no `paths`, no other config file.
  assert.equal(config.filter((l) => /^\s*paths-ignore:/.test(l)).length, 1);
  assert.equal(config.filter((l) => /^\s*paths:/.test(l)).length, 0);
  assert.doesNotMatch(text, /^\s*config-file:/m);
});
