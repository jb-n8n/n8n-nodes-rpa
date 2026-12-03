// The tag rule of the Windows package's release workflow (.github/scripts/desktop-release-tag.mjs), and that the
// workflow's one inline copy of it (the release job has no checkout) is the same text.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TAG_ERE, VERSION_ERE, checkRef } from '../desktop-release-tag.mjs';

const SCRIPT = fileURLToPath(new URL('../desktop-release-tag.mjs', import.meta.url));
const WORKFLOW = fileURLToPath(new URL('../../workflows/desktop-release.yml', import.meta.url));

test('a plain version tag is accepted and is not a prerelease', () => {
  assert.deepEqual(checkRef('refs/tags/desktop-v0.3.0', '0.3.0'), { tag: 'desktop-v0.3.0', prerelease: false });
  assert.deepEqual(checkRef('refs/tags/desktop-v10.20.30', '10.20.30'), { tag: 'desktop-v10.20.30', prerelease: false });
});

test('a beta tag of a beta props version is accepted and is a prerelease', () => {
  for (const version of ['0.3.0-beta.1', '0.3.0-beta.12', '0.3.0-beta.100']) {
    assert.deepEqual(checkRef(`refs/tags/desktop-v${version}`, version), { tag: `desktop-v${version}`, prerelease: true });
  }
});

const REFUSED = [
  'refs/tags/desktop-v0.3.0-rc.1',
  'refs/tags/desktop-v0.3.0-beta',
  'refs/tags/desktop-v0.3.0-beta.',
  'refs/tags/desktop-v0.3.0-beta.0',
  'refs/tags/desktop-v0.3.0-beta.01',
  'refs/tags/desktop-v0.3.0-beta.1.2',
  'refs/tags/desktop-v0.3.0-beta.-1',
  'refs/tags/desktop-v0.3.0-beta.1-beta.2',
  'refs/tags/desktop-v0.3.0-Beta.1',
  'refs/tags/desktop-v0.3.0-alpha.1',
  'refs/tags/desktop-v0.3.0+build',
  'refs/tags/desktop-v0.3.0+build.5',
  'refs/tags/desktop-v0.3.0-beta.1+build',
  'refs/tags/desktop-v0.3.0-',
  'refs/tags/desktop-v0.3.0.',
  'refs/tags/desktop-v0.3.0 ',
  'refs/tags/desktop-v0.3.0\n',
  'refs/tags/desktop-v0.3.0-beta.1\n',
  'refs/tags/desktop-v0.3.0\n-beta.1',
  'refs/tags/desktop-v0.3.0\nrefs/tags/desktop-v0.3.0',
  'refs/tags/desktop-v0.3',
  'refs/tags/desktop-v0.3.0.1',
  'refs/tags/desktop-v0.3.x',
  'refs/tags/desktop-v',
  'refs/tags/desktop-v-beta.1',
  'refs/tags/desktop-0.3.0',
  'refs/tags/v0.3.0',
  'refs/tags/xdesktop-v0.3.0',
  'refs/tags/desktop-v0.3.0/x',
  'refs/heads/desktop-v0.3.0',
  'refs/heads/desktop-v0.3.0-beta.1',
  'refs/pull/1/merge',
  'desktop-v0.3.0',
  'desktop-v0.3.0-beta.1',
  'refs/tags/desktop-v٠.٣.٠',
  'refs/tags/desktop-v0.3.0-beta.١',
  '',
];
for (const ref of REFUSED) {
  test(`refused: ${JSON.stringify(ref)}`, () => {
    assert.throws(() => checkRef(ref, '0.3.0'), /only from a desktop-v<major>\.<minor>\.<patch> or desktop-v<major>\.<minor>\.<patch>-beta\.<N> tag, not from/);
  });
}

test('a tag that is not exactly desktop-v and the props version is refused', () => {
  for (const ref of ['refs/tags/desktop-v0.3.1', 'refs/tags/desktop-v0.2.0', 'refs/tags/desktop-v0.3.1-beta.1', 'refs/tags/desktop-v1.3.0-beta.1', 'refs/tags/desktop-v0.3.0-beta.1', 'refs/tags/desktop-v0.3.0-beta.2']) {
    assert.throws(() => checkRef(ref, '0.3.0'), /does not match desktop\/Directory\.Build\.props version 0\.3\.0/);
  }
  // A beta props version needs the beta tag: the plain tag of its final release does not match, nor another beta.
  for (const ref of ['refs/tags/desktop-v0.3.0', 'refs/tags/desktop-v0.3.0-beta.2', 'refs/tags/desktop-v0.3.0-beta.10', 'refs/tags/desktop-v0.3.1-beta.1']) {
    assert.throws(() => checkRef(ref, '0.3.0-beta.1'), /does not match desktop\/Directory\.Build\.props version 0\.3\.0-beta\.1/);
  }
});

test('a props version that is not major.minor.patch or major.minor.patch-beta.N is refused', () => {
  for (const version of ['', '0.3', '0.3.0-rc.1', '0.3.0-beta', '0.3.0-beta.0', '0.3.0-beta.01', '0.3.0-beta.1.2', '0.3.0+build', '0.3.0\n', '0.3.0-beta.1\n', 'x', undefined]) {
    assert.throws(() => checkRef('refs/tags/desktop-v0.3.0', version), /<Version>/, JSON.stringify(version));
  }
});

test('a ref that is not a string is refused', () => {
  for (const ref of [undefined, null, 3, {}]) assert.throws(() => checkRef(ref, '0.3.0'), /only from a desktop-v/);
});

function run(env) {
  return spawnSync(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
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
  const bad = run({ REF: 'refs/tags/desktop-v0.3.0-rc.1', VERSION: '0.3.0' });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^::error::the Windows package is released only from a desktop-v<major>\.<minor>\.<patch> or desktop-v<major>\.<minor>\.<patch>-beta\.<N> tag, not from/);
  const missing = run({ VERSION: '0.3.0' });
  assert.equal(missing.status, 1);
  const noVersion = run({ REF: 'refs/tags/desktop-v0.3.0' });
  assert.equal(noVersion.status, 1);
});

test('a refusal message cannot start a workflow command of its own', () => {
  const bad = run({ REF: 'refs/tags/desktop-v0.3.0\n::set-output name=x::y', VERSION: '0.3.0' });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout.split('\n').filter((l) => l !== '').length, 1);
  assert.ok(!bad.stdout.includes('\n::set-output'));
});

// The release job has no checkout, so it cannot call the script; its inline pattern is this one's text.
const workflow = readFileSync(WORKFLOW, 'utf8');

test('the release job checks the tag with the same pattern as the script', () => {
  const uses = workflow.split('\n').filter((l) => l.includes('=~ ') && l.includes('refs/tags/desktop-v'));
  assert.equal(uses.length, 1, 'one inline tag pattern in the workflow');
  assert.ok(uses[0].includes(`[[ "$REF" =~ ${TAG_ERE} ]]`), uses[0]);
});

test('the inline pattern accepts and refuses what the script does (bash)', () => {
  const probe = 'if [[ "$1" =~ ' + TAG_ERE + ' ]]; then printf "%s|%s" "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"; else printf no; fi';
  const bash = (ref) => execFileSync('bash', ['-c', probe, 'probe', ref], { encoding: 'utf8' });
  assert.equal(bash('refs/tags/desktop-v0.3.0'), '0.3.0|');
  assert.equal(bash('refs/tags/desktop-v0.3.0-beta.12'), '0.3.0-beta.12|-beta.12');
  for (const ref of REFUSED.filter((r) => r.startsWith('refs/tags/desktop-v') && /^[\x20-\x7e\n]*$/.test(r))) {
    assert.equal(bash(ref), 'no', JSON.stringify(ref));
  }
});

test('the check job reads the props version with the same version pattern as the script', () => {
  const body = VERSION_ERE.slice(1, -1);
  const reads = workflow.split('\n').filter((l) => l.includes('desktop/Directory.Build.props') && l.includes('grep -oE'));
  assert.equal(reads.length, 1);
  assert.ok(reads[0].includes(`grep -oE '<Version>${body}</Version>' desktop/Directory.Build.props`), reads[0]);
});

test('the check job calls the script once, with the ref in env and the version from its own variable', () => {
  const calls = workflow.split('\n').filter((l) => l.includes('node .github/scripts/desktop-release-tag.mjs'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].trim(), 'VERSION="$version" node .github/scripts/desktop-release-tag.mjs');
  const at = workflow.indexOf(calls[0]);
  const step = workflow.slice(workflow.lastIndexOf('- name:', at), at);
  assert.match(step, /env:\n\s+REF: \$\{\{ github\.ref \}\}\n/);
});

test('a prerelease tag starts the workflow: the trigger is still desktop-v*', () => {
  assert.ok(workflow.includes("tags: ['desktop-v*']"));
});

test('the release is a prerelease only when the release job parsed a beta tag, and is never marked latest', () => {
  assert.equal(workflow.split('\n').filter((l) => l.includes('--latest=false')).length, 1);
  assert.equal(workflow.split('\n').filter((l) => l.includes('"--prerelease=$PRERELEASE"')).length, 1);
  assert.ok(workflow.includes('PRERELEASE: ${{ steps.check.outputs.prerelease }}'));
  assert.ok(workflow.includes('[ "$PRERELEASE" = true ] || [ "$PRERELEASE" = false ]'));
});
