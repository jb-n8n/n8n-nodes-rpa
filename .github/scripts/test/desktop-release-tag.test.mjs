// The version and tag rule of the Windows package's release workflow (.github/scripts/desktop-release-tag.mjs), and
// that the workflow's one inline copy of it (the release job has no checkout) is the same text and gives the same
// answers. The rule is what an MSI version can carry; desktop/installer/test holds it to ConvertTo-RpaMsiVersion.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TAG_ERE, VERSION_ERE, checkRef, versionProblem } from '../desktop-release-tag.mjs';

const SCRIPT = fileURLToPath(new URL('../desktop-release-tag.mjs', import.meta.url));
const WORKFLOW = fileURLToPath(new URL('../../workflows/desktop-release.yml', import.meta.url));

const ACCEPTED = ['0.3.0', '0.3.8999', '0.0.0', '0.2.0', '10.20.30', '255.255.8999', '0.3.0-beta.1', '0.3.0-beta.12', '0.3.0-beta.999', '1.0.0-beta.3', '0.1.0-beta.1', '255.255.0-beta.999'];

for (const version of ACCEPTED) {
  test(`accepted: the version and the tag ${version}`, () => {
    assert.equal(versionProblem(version), null);
    assert.deepEqual(checkRef(`refs/tags/desktop-v${version}`, version), { tag: `desktop-v${version}`, prerelease: version.includes('-beta.') });
  });
}

// [version, a word the sentence says about the part that is wrong]
const REFUSED_VERSIONS = [
  ['0.3.1-beta.1', /patch number .* must be 0/],
  ['0.3.0-beta.1000', /beta number 1000 .* above 999/],
  ['0.0.0-beta.1', /not a beta version an MSI can carry/],
  ['0.3.9000', /patch number 9000 .* not below 9000/],
  ['0.3.9999', /patch number 9999 .* not below 9000/],
  ['256.0.0', /major number 256 .* above 255/],
  ['0.256.0', /minor number 256 .* above 255/],
  ['256.0.0-beta.1', /major number 256 .* above 255/],
  ['0.3.0-beta.0', /beta number of .* must be 1 or higher/],
  ['0.3.0-beta.01', /beta number 01 .* leading zero/],
  ['01.3.0', /major number 01 .* leading zero/],
  ['0.03.0', /minor number 03 .* leading zero/],
  ['0.3.00', /patch number 00 .* leading zero/],
  ['0.3.0-rc.1', /suffix "-rc\.1" .* is not -beta\.N/],
  ['0.3.0-beta', /suffix "-beta" .* is not -beta\.N/],
  ['0.3.0-beta.', /suffix "-beta\." .* is not -beta\.N/],
  ['0.3.0-beta.1.2', /suffix .* is not -beta\.N/],
  ['0.3.0-beta.-1', /suffix .* is not -beta\.N/],
  ['0.3.0-Beta.1', /suffix .* is not -beta\.N/],
  ['0.3.0-alpha.1', /suffix .* is not -beta\.N/],
  ['0.3.0-', /suffix .* is not -beta\.N/],
  ['0.3.0-beta.1-beta.2', /suffix .* is not -beta\.N/],
  ['0.3.0-beta.1\n', /suffix .* is not -beta\.N/],
  ['0.3.0+build', /is not major\.minor\.patch/],
  ['0.3.0-beta.1+build', /suffix .* is not -beta\.N/],
  ['0.3.0\n', /is not major\.minor\.patch/],
  ['0.3.0 ', /is not major\.minor\.patch/],
  [' 0.3.0', /is not major\.minor\.patch/],
  ['0.3', /is not major\.minor\.patch/],
  ['0.3.0.1', /is not major\.minor\.patch/],
  ['v0.3.0', /is not major\.minor\.patch/],
  ['٠.٣.٠', /is not major\.minor\.patch/],
  ['0.3.0-beta.١', /suffix .* is not -beta\.N/],
  ['', /is not major\.minor\.patch/],
];

for (const [version, says] of REFUSED_VERSIONS) {
  test(`refused: the version ${JSON.stringify(version)} says which part is wrong`, () => {
    assert.match(versionProblem(version) ?? '', says);
    assert.throws(() => checkRef(`refs/tags/desktop-v${version}`, '0.3.0'), says, 'as a tag');
    assert.throws(() => checkRef('refs/tags/desktop-v0.3.0', version), says, 'as the props version');
  });
}

test('a props version that is missing is refused', () => {
  for (const version of [undefined, null, 3]) assert.throws(() => checkRef('refs/tags/desktop-v0.3.0', version), /the version is missing/);
});

test('a tag that is not exactly desktop-v and the props version is refused', () => {
  for (const [ref, version] of [
    ['refs/tags/desktop-v0.3.1', '0.3.0'], ['refs/tags/desktop-v0.2.0', '0.3.0'], ['refs/tags/desktop-v0.3.0-beta.1', '0.3.0'],
    ['refs/tags/desktop-v0.3.0', '0.3.0-beta.1'], ['refs/tags/desktop-v0.3.0-beta.2', '0.3.0-beta.1'], ['refs/tags/desktop-v0.3.0-beta.10', '0.3.0-beta.1'],
    ['refs/tags/desktop-v0.4.0-beta.1', '0.3.0-beta.1'],
  ]) {
    assert.throws(() => checkRef(ref, version), new RegExp(`does not match desktop/Directory\\.Build\\.props version ${version.replaceAll('.', '\\.')}`), ref);
  }
});

const NOT_TAGS = [
  'refs/heads/desktop-v0.3.0', 'refs/heads/desktop-v0.3.0-beta.1', 'refs/pull/1/merge', 'refs/tags/v0.3.0', 'refs/tags/xdesktop-v0.3.0',
  'refs/tags/desktop-0.3.0', 'desktop-v0.3.0', 'desktop-v0.3.0-beta.1', '', ' refs/tags/desktop-v0.3.0',
];
for (const ref of NOT_TAGS) {
  test(`refused: the ref ${JSON.stringify(ref)} is no desktop-v tag`, () => {
    assert.throws(() => checkRef(ref, '0.3.0'), /only from a desktop-v<major>\.<minor>\.<patch> or desktop-v<major>\.<minor>\.<patch>-beta\.<N> tag, not from/);
  });
}

test('other trailing characters and extra lines on the ref are refused', () => {
  for (const ref of ['refs/tags/desktop-v0.3.0/x', 'refs/tags/desktop-v0.3.0\nrefs/tags/desktop-v0.3.0', 'refs/tags/desktop-v0.3.0\n-beta.1', 'refs/tags/desktop-v\n0.3.0']) {
    assert.throws(() => checkRef(ref, '0.3.0'));
  }
});

test('a ref that is not a string is refused', () => {
  for (const ref of [undefined, null, 3, {}]) assert.throws(() => checkRef(ref, '0.3.0'), /only from a desktop-v/);
});

function run(env, ...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
}

test('the command line: exit 0 and one line for a tag, exit 1 and a workflow error for a refusal', () => {
  const ok = run({ REF: 'refs/tags/desktop-v0.3.0-beta.2', VERSION: '0.3.0-beta.2' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, 'desktop-v0.3.0-beta.2: a prerelease\n');
  const final = run({ REF: 'refs/tags/desktop-v0.3.0', VERSION: '0.3.0' });
  assert.equal(final.status, 0, final.stderr);
  assert.equal(final.stdout, 'desktop-v0.3.0: a release\n');
  const mismatch = run({ REF: 'refs/tags/desktop-v0.3.0-beta.2', VERSION: '0.3.0' });
  assert.equal(mismatch.status, 1);
  const bad = run({ REF: 'refs/tags/desktop-v0.3.1-beta.1', VERSION: '0.3.1-beta.1' });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^::error::desktop\/Directory\.Build\.props: the patch number of the beta version 0\.3\.1-beta\.1 must be 0/);
  assert.equal(run({ VERSION: '0.3.0' }).status, 1);
  assert.equal(run({ REF: 'refs/tags/desktop-v0.3.0' }).status, 1);
});

test('the command line with the argument version checks the version only', () => {
  const ok = run({ VERSION: '0.3.0-beta.1' }, 'version');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '0.3.0-beta.1: a version the Windows package can have\n');
  const bad = run({ VERSION: '0.3.9000' }, 'version');
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^::error::desktop\/Directory\.Build\.props: the patch number 9000 /);
  assert.equal(run({}, 'version').status, 1);
});

test('a refusal message cannot start a workflow command of its own', () => {
  for (const ref of ['refs/tags/desktop-v0.3.0\n::set-output name=x::y', 'refs/tags/desktop-v0.3.0-beta.1\r\n::error::x', 'refs/heads/x\n::warning::y']) {
    const bad = run({ REF: ref, VERSION: '0.3.0' });
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout.split('\n').filter((l) => l !== '').length, 1, ref);
    assert.ok(!bad.stdout.includes('\n::'));
  }
});

// The release job has no checkout, so it cannot call the script; its inline pattern is this one's text.
const workflow = readFileSync(WORKFLOW, 'utf8');
const lines = workflow.split('\n');

test('the release job checks the tag with the same pattern as the script', () => {
  const uses = lines.filter((l) => l.includes('=~ ') && l.includes('refs/tags/desktop-v'));
  assert.equal(uses.length, 1, 'one inline tag pattern in the workflow');
  assert.ok(uses[0].includes(`[[ "$REF" =~ ${TAG_ERE} ]]`), uses[0]);
});

// The release job's inline limits, run in bash over the same ref and version tables as the script: the same answer.
function inlineAnswer(ref) {
  const start = lines.findIndex((l) => l.includes('[[ "$REF" =~ ') && l.includes('refs/tags/desktop-v'));
  const end = lines.findIndex((l, i) => i > start && l.includes('test "$version" = "$CHECKED_VERSION"'));
  assert.ok(start > 0 && end > start, 'the inline tag check is found');
  // From the pattern's line to the line before the comparison with the check job's version; the error branches `exit`.
  const body = lines.slice(start, end).map((l) => l.replace(/^\s+/, '')).filter((l) => !l.startsWith('#')).join('\n');
  const r = spawnSync('bash', ['-c', `set -euo pipefail\nREF="$1"\n${body}\nprintf '%s|%s' "$version" "$prerelease"`, 'probe', ref], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout : null;
}

test('the inline check accepts and refuses the same refs as the script (bash)', () => {
  const versions = [...ACCEPTED, ...REFUSED_VERSIONS.map(([v]) => v).filter((v) => /^[\x20-\x7e\n]*$/.test(v) && v !== '')];
  for (const version of versions) {
    const ref = `refs/tags/desktop-v${version}`;
    let expected = null;
    try { const { prerelease } = checkRef(ref, version); expected = `${version}|${prerelease}`; } catch { /* refused */ }
    assert.equal(inlineAnswer(ref), expected, JSON.stringify(ref));
  }
  for (const ref of [...NOT_TAGS, 'refs/tags/desktop-v0.3.0/x', 'refs/tags/desktop-v0.3.0\nrefs/tags/desktop-v0.3.0']) assert.equal(inlineAnswer(ref), null, JSON.stringify(ref));
});

test('the inline pattern matches what the script reads (bash)', () => {
  const probe = 'if [[ "$1" =~ ' + TAG_ERE + ' ]]; then printf "%s|%s" "${BASH_REMATCH[1]}" "${BASH_REMATCH[5]}"; else printf no; fi';
  const bash = (ref) => execFileSync('bash', ['-c', probe, 'probe', ref], { encoding: 'utf8' });
  assert.equal(bash('refs/tags/desktop-v0.3.0'), '0.3.0|');
  assert.equal(bash('refs/tags/desktop-v0.3.0-beta.12'), '0.3.0-beta.12|-beta.12');
  assert.equal(bash('refs/tags/desktop-v0.3.0\n'), 'no');
});

test('the version pattern is a part of the tag pattern', () => {
  assert.equal(TAG_ERE, `^refs/tags/desktop-v(${VERSION_ERE.slice(1, -1)})$`);
});

test('the check job reads the props version loosely and lets the script say what is wrong', () => {
  const reads = lines.filter((l) => l.includes('desktop/Directory.Build.props') && l.includes('grep -oE'));
  assert.equal(reads.length, 1);
  assert.ok(reads[0].includes("grep -oE '<Version>[^<]*</Version>' desktop/Directory.Build.props"), reads[0]);
});

test('the check job calls the script for a tag, or for the version alone in a dry run, with the ref in env', () => {
  const calls = lines.filter((l) => l.includes('node .github/scripts/desktop-release-tag.mjs')).map((l) => l.trim());
  assert.deepEqual(calls, ['VERSION="$version" node .github/scripts/desktop-release-tag.mjs version', 'VERSION="$version" node .github/scripts/desktop-release-tag.mjs']);
  const at = workflow.indexOf(calls[0]);
  const step = workflow.slice(workflow.lastIndexOf('- name:', at), at);
  assert.match(step, /env:\n\s+REF: \$\{\{ github\.ref \}\}\n/);
});

test('a prerelease tag starts the workflow: the trigger is still desktop-v*', () => {
  assert.ok(workflow.includes("tags: ['desktop-v*']"));
});

test('the release is a prerelease only when the release job parsed a beta tag, and is never marked latest', () => {
  assert.equal(lines.filter((l) => l.includes('--latest=false')).length, 1);
  assert.equal(lines.filter((l) => l.includes('"--prerelease=$PRERELEASE"')).length, 1);
  assert.ok(workflow.includes('PRERELEASE: ${{ steps.check.outputs.prerelease }}'));
  assert.ok(workflow.includes('[ "$PRERELEASE" = true ] || [ "$PRERELEASE" = false ]'));
});
