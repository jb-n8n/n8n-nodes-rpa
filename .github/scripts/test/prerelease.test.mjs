// What a pre-release tag (v0.3.0-beta.1, browser-v0.3.0-beta.1) publishes, read from the workflows: npm under the
// dist-tag next with provenance, never latest; a GitHub Release marked prerelease whose install line names the version;
// images with their own version tag and sha-<commit> only, never latest or a moving minor tag. And the install guides
// that send a user to the Releases page pick the latest release that is not a pre-release, and offer no beta. The Windows package's
// release (desktop-release.yml) has its own guard: desktop-release-tag.test.mjs.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const PUBLISH = read('.github/workflows/publish.yml');
const IMAGES = read('.github/workflows/browser-image.yml');
const publishLines = PUBLISH.split('\n').map((l) => l.trim());

/** Runs bash lines with GITHUB_REF_NAME set; the exit status and what the lines printed. */
function bash(body, ref) {
  const r = spawnSync('bash', ['-c', `set -euo pipefail\n${body}`], { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_REF_NAME: ref } });
  return { ok: r.status === 0, out: r.stdout };
}

test('publish.yml starts on a v* tag and each of its tag checks accepts a pre-release', () => {
  assert.ok(PUBLISH.includes("tags: ['v*']"));
  const checks = publishLines.filter((l) => l.startsWith('[[ "${GITHUB_REF_NAME}" =~ ^v'));
  assert.equal(checks.length, 3, 'the test, pack and github-release jobs check the tag');
  for (const check of checks) {
    for (const ok of ['v0.3.0-beta.1', 'v0.3.0', 'v0.2.0']) assert.equal(bash(check, ok).ok, true, `${ok}: ${check}`);
    for (const no of ['0.3.0-beta.1', 'v0.3', 'browser-v0.3.0-beta.1', 'v0.3.0-beta.1/x']) assert.equal(bash(check, no).ok, false, `${no}: ${check}`);
  }
});

test('npm: a pre-release is published under the dist-tag next with provenance, a release under latest', () => {
  const start = publishLines.indexOf('dist_tag=latest');
  assert.ok(start > 0, 'the dist-tag is chosen in the Publish step');
  const choice = publishLines.slice(start, start + 2).join('\n');
  assert.equal(publishLines[start + 1], 'if [[ "$GITHUB_REF_NAME" == *-* ]]; then dist_tag=next; fi');
  assert.equal(bash(`${choice}\nprintf %s "$dist_tag"`, 'v0.3.0-beta.1').out, 'next');
  assert.equal(bash(`${choice}\nprintf %s "$dist_tag"`, 'v0.3.0').out, 'latest');
  const publishes = publishLines.filter((l) => /\bnpm publish\b/.test(l) && !l.startsWith('#'));
  assert.deepEqual(publishes, ['npm publish "./$TARBALL" --provenance --access public --tag "$dist_tag"']);
});

test('GitHub Release: a pre-release tag makes a prerelease, never the latest release', () => {
  const start = publishLines.indexOf('prerelease=()');
  assert.ok(start > 0);
  const choice = publishLines.slice(start, start + 2).join('\n');
  assert.equal(bash(`${choice}\nprintf %s "\${prerelease[*]:-}"`, 'v0.3.0-beta.1').out, '--prerelease');
  assert.equal(bash(`${choice}\nprintf %s "\${prerelease[*]:-}"`, 'v0.3.0').out, '');
  const create = PUBLISH.slice(PUBLISH.indexOf('gh release create "$GITHUB_REF_NAME"'));
  assert.ok(create.includes('"${prerelease[@]}"'));
  assert.ok(!/--latest(?!=false)/.test(create), 'no --latest that would mark a prerelease latest');
});

test('the release notes install the tag\'s version in n8n, not the package name alone (which installs latest)', () => {
  const install = publishLines.filter((l) => l.includes('Community nodes → Install'));
  assert.equal(install.length, 1);
  assert.ok(install[0].includes('package ${tick}n8n-nodes-rpa@${GITHUB_REF_NAME#v}${tick}'), install[0]);
});

test('images: a pre-release tag pushes its own version and sha-<commit>, never latest or a minor tag', () => {
  assert.ok(IMAGES.includes("tags: ['browser-v*']"));
  const metas = IMAGES.split(/\n\s+- name: /).filter((s) => s.includes('uses: docker/metadata-action@'));
  assert.equal(metas.length, 3, 'rpa-browser, RPA Queue and RPA Control');
  for (const meta of metas) {
    assert.match(meta, /\n\s+flavor: latest=false\n/);
    const tags = /\n\s+tags: \|\n((?:[ \t]+type=.*(?:\n|$))+)/.exec(meta)?.[1].trim().split('\n').map((l) => l.trim());
    assert.deepEqual(tags, ['type=match,pattern=^browser-v(.*)$,group=1', 'type=sha,prefix=sha-']);
  }
  assert.equal(/^browser-v(.*)$/.exec('browser-v0.3.0-beta.1')[1], '0.3.0-beta.1');
  const guards = IMAGES.split('\n').filter((l) => l.includes('=~ ^refs/tags/browser-v')).map((l) => l.trim().replace(/; then$/, ''));
  assert.equal(guards.length, 2);
  for (const guard of guards) {
    const probe = (ref) => spawnSync('bash', ['-c', `REF="$1"; ${guard.replace(/^if /, '')}`, 'probe', ref]).status === 0;
    assert.equal(probe('refs/tags/browser-v0.3.0-beta.1'), true, guard);
    assert.equal(probe('refs/tags/browser-v0.3'), false, guard);
  }
  assert.ok(!IMAGES.includes('gh release'), 'the image workflow makes no GitHub Release');
});

test('the guides that pick the version from the Releases page skip pre-releases and offer no beta', () => {
  for (const path of ['docs/install/windows.md', 'docs/guides/desktop-bot.md']) {
    const text = read(path).replace(/\s+/g, ' ');
    const at = [...text.matchAll(/latest Windows release/g)].map((m) => m.index);
    assert.ok(at.length > 0, `${path} names the latest Windows release`);
    for (const i of at) {
      const sentence = text.slice(i, text.indexOf('. ', i));
      assert.match(sentence, /not marked Pre-release/, `${path}: ${sentence}`);
      assert.match(sentence, /such as `\d+\.\d+\.\d+`/, `${path}: ${sentence}`);
      assert.doesNotMatch(sentence, /beta/i, `${path}: ${sentence}`);
    }
  }
});
