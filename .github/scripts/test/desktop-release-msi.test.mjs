// The release publishes the MSI the desktop workflow built, by the same rules as the zips: downloaded by artifact id
// with the digest checked, compared with the SHA-256 the build computed, its version checked against the tag, listed
// with its .sha256, in the SBOMs and in the attestation, and never built again. These tests hold the two workflow
// files (.github/workflows/desktop-release.yml and desktop.yml) to that shape.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { msiVersion } from '../desktop-release-tag.mjs';
import { workflowStep } from '../workflow-step.mjs';

const read = (path) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const release = read('.github/workflows/desktop-release.yml');
const desktop = read('.github/workflows/desktop.yml');
const STEP_SCRIPT = fileURLToPath(new URL('../workflow-step.mjs', import.meta.url));

/** The lines of job `job` of a workflow (its own line included), as workflowStep finds it. */
function job(workflow, name) {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  assert.ok(start >= 0, `no job ${name}`);
  const end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
  return lines.slice(start, end < 0 ? undefined : end);
}

/** The lines that are not comments: a command named only in a comment runs nowhere. */
const code = (lines) => lines.filter((l) => !/^\s*#/.test(l));

// desktop/installer/msi/RpaMsi.Version.ps1's table in desktop/installer/test/RpaInstall.Msi.Tests.ps1.
const MSI_VERSIONS = [
  ['0.2.0', '0.2.0'], ['0.3.0', '0.3.0'], ['0.3.4', '0.3.4'], ['0.3.0-beta.1', '0.2.9001'], ['0.3.0-beta.2', '0.2.9002'],
  ['0.3.0-beta.12', '0.2.9012'], ['1.0.0-beta.3', '0.255.9003'], ['255.255.8999', '255.255.8999'], ['0.1.0-beta.999', '0.0.9999'],
];

test('the MSI version of a package version: a release is itself, a beta comes before it', () => {
  for (const [version, msi] of MSI_VERSIONS) assert.equal(msiVersion(version), msi, version);
  for (const bad of ['0.0.0-beta.1', '0.3.1-beta.1', '0.3.9000', '256.0.0', '0.3.0-rc.1', '']) assert.throws(() => msiVersion(bad), undefined, bad);
});

test('the release workflow maps a version to its MSI version as the MSI build does (bash)', () => {
  const run = workflowStep(release, 'verify', 'Check the MSI').run.split('\n');
  const at = run.indexOf('msi_version() {');
  assert.ok(at >= 0, 'the step Check the MSI has no msi_version function');
  const fn = run.slice(at, run.indexOf('}', at) + 1).join('\n');
  const bash = (v) => spawnSync('bash', ['-c', `${fn}\nmsi_version "$1"`, '_', v], { encoding: 'utf8' });
  for (const [version, msi] of MSI_VERSIONS) {
    const r = bash(version);
    assert.equal(r.status, 0, version);
    assert.equal(r.stdout, `${msi}\n`, version);
  }
  for (const bad of ['0.0.0-beta.1', '0.3.0-rc.1', 'x', '']) assert.notEqual(bash(bad).status, 0, bad);
});

const SHARED = ['The outputs name the MSI', 'Write the MSI reader', 'Check the MSI'];

test('the verify and release jobs check the MSI with the same steps', () => {
  for (const name of SHARED) {
    const verify = workflowStep(release, 'verify', name);
    const publish = workflowStep(release, 'release', name);
    assert.equal(publish.run, verify.run, name);
    assert.equal(publish.workingDirectory, verify.workingDirectory, name);
  }
  // The version each checks against: the tag's, as the check job and the release job's own check read it.
  assert.match(workflowStep(release, 'verify', 'Check the MSI').text, /\n {10}VERSION: \$\{\{ needs\.check\.outputs\.version \}\}\n/);
  assert.match(workflowStep(release, 'release', 'Check the MSI').text, /\n {10}VERSION: \$\{\{ steps\.check\.outputs\.version \}\}\n/);
  for (const jobName of ['verify', 'release']) {
    const text = workflowStep(release, jobName, 'Check the MSI').text;
    assert.match(text, /\n {8}id: msi\n/, jobName);
    assert.match(text, /\n {10}MSI_SHA256: \$\{\{ needs\.desktop\.outputs\.msi-sha256 \}\}\n/, jobName);
  }
  const check = workflowStep(release, 'verify', 'Check the MSI').run;
  for (const text of ['test "$actual" = "$MSI_SHA256"', '"ProductVersion=${expected}"', '"ProductName=RPA Runner ${VERSION}"',
    "'UpgradeCode={5A0A1DC9-5EC5-4D19-88D1-2286361522A2}'"]) assert.ok(check.includes(text), text);
});

test('the upgrade code the release checks is the one the MSI is built with', () => {
  assert.match(read('desktop/installer/msi/Rpa.wxs'), /UpgradeCode="5A0A1DC9-5EC5-4D19-88D1-2286361522A2"/i);
});

test('every artifact is downloaded by its id with the digest checked, never by name', () => {
  for (const [file, text] of [['desktop-release.yml', release], ['desktop.yml', desktop]]) {
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (!/^\s*(- )?uses: actions\/download-artifact@/.test(line)) return;
      const indent = line.search(/\S/) - (line.trim().startsWith('- ') ? 0 : 2); // the step's dash
      const body = [];
      for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > indent); j++) body.push(lines[j].trim());
      assert.ok(body.some((l) => /^artifact-ids: \$\{\{ (needs|steps)\.[a-z-]+\.outputs\.[a-z-]+-id \}\}$/.test(l)), `${file}:${i + 1} downloads without artifact-ids`);
      assert.ok(body.includes('digest-mismatch: error'), `${file}:${i + 1} downloads without digest-mismatch: error`);
      assert.ok(!body.some((l) => /^(name|pattern):/.test(l)), `${file}:${i + 1} downloads by name or pattern`);
    });
  }
  for (const jobName of ['verify', 'release']) {
    assert.ok(job(release, jobName).includes('          artifact-ids: ${{ needs.desktop.outputs.msi-artifact-id }}'), `${jobName} does not download the MSI by its id`);
  }
});

test('the release workflow never builds an MSI: it takes the desktop workflow\'s', () => {
  const lines = code(release.split('\n'));
  for (const line of lines) assert.doesNotMatch(line, /Build-Msi|dotnet (build|publish|msbuild)|wix (build|msi)|msbuild/i, line);
  // The only checkout is the check job's: the verify and release jobs run no code of the repository.
  assert.equal(lines.filter((l) => /uses: actions\/checkout@/.test(l)).length, 1);
  assert.ok(code(job(release, 'check')).some((l) => /uses: actions\/checkout@/.test(l)), 'the checkout is not in the check job');
  assert.deepEqual(code(job(release, 'desktop')).map((l) => l.trim()).filter((l) => l.startsWith('uses:')), ['uses: ./.github/workflows/desktop.yml']);
});

test('a release needs the green build and its checks', () => {
  const needs = (name) => /^ {4}needs: \[([^\]]*)\]$/m.exec(job(release, name).join('\n'))?.[1].split(',').map((s) => s.trim());
  assert.deepEqual(needs('verify'), ['check', 'desktop']);
  assert.deepEqual(needs('release'), ['environment-check', 'check', 'desktop', 'verify']);
  // No condition lets a job run after a job it needs failed (always(), failure(), !cancelled()), and no job's failure
  // is let pass.
  for (const name of ['desktop', 'verify', 'release']) {
    const keys = code(job(release, name)).filter((l) => /^ {4}(if|continue-on-error):/.test(l));
    assert.deepEqual(keys, name === 'release' ? ["    if: ${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/desktop-v') }}"] : [], name);
  }
  assert.ok(!code(desktop.split('\n')).some((l) => /^ {4}continue-on-error:/.test(l)), 'a job of desktop.yml has continue-on-error');
});

test('the MSI and its SBOM are attested, checked and released, with its SHA-256', () => {
  const text = job(release, 'release').join('\n');
  const attest = /uses: actions\/attest-build-provenance@[0-9a-f]{40}[^\n]*\n {8}with:\n {10}subject-path: \|\n((?: {12}.*\n)+)/.exec(text);
  assert.ok(attest, 'the release job has no attestation with a subject-path list');
  const subjects = attest[1].trim().split('\n').map((l) => l.trim().replace('${{ runner.temp }}/release/', ''));
  for (const name of ['rpa-windows-x64.msi', 'rpa-windows-x64.msi.cdx.json']) assert.ok(subjects.includes(name), `${name} is not attested`);

  const create = workflowStep(release, 'release', 'Create the GitHub Release').run;
  const command = /gh release create "\$tag" ((?:[^\n]*\\\n)+[^\n]*)/.exec(create);
  assert.ok(command, 'no gh release create');
  const files = command[1].replace(/\\\n/g, ' ').split(/\s+/).filter((w) => /^[A-Za-z][\w.-]*\.(zip|msi|ps1|sha256|json)$/.test(w));
  for (const name of ['rpa-windows-x64.msi', 'rpa-windows-x64.msi.sha256', 'rpa-windows-x64.msi.cdx.json']) assert.ok(files.includes(name), `${name} is not on the release`);
  // Every file on the release but a .sha256 is attested, and every attested file is on the release.
  assert.deepEqual(files.filter((f) => !f.endsWith('.sha256')).sort(), [...subjects].sort());
  for (const f of files.filter((f) => !f.endsWith('.sha256'))) {
    if (!f.endsWith('.cdx.json') && f !== 'Get-Rpa.ps1') assert.ok(files.includes(`${f}.sha256`), `${f} has no .sha256 on the release`);
  }

  const put = workflowStep(release, 'release', 'Put the MSI and its SHA-256 beside the package').run;
  assert.ok(put.includes(`printf '%s  rpa-windows-x64.msi' "$MSI_SHA256" > "$RUNNER_TEMP/release/rpa-windows-x64.msi.sha256"`));
  assert.ok(put.includes('sha256sum -c rpa-windows-x64.msi.sha256'));
  const sboms = workflowStep(release, 'release', 'Check the SBOMs').run;
  assert.ok(sboms.includes('test "${#files[@]}" -eq 3'), 'Check the SBOMs does not expect three files');
  assert.ok(sboms.includes('"rpa-windows-x64.msi:$MSI_SBOM_SHA256:msi-sbom-sha256"'), 'Check the SBOMs does not check the MSI\'s');
  // The checks come before the attestation, and the MSI's step before the release.
  const order = ['      - name: Check the MSI', '      - name: Put the MSI and its SHA-256 beside the package', '      - name: Check the SBOMs',
    '      - uses: actions/attest-build-provenance@', '      - name: Create the GitHub Release'].map((h) => job(release, 'release').findIndex((l) => l.startsWith(h)));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), `the release job's steps are out of order: ${order}`);
});

test('the SBOM step makes the MSI\'s SBOM with its custom action', () => {
  const sbom = workflowStep(release, 'verify', 'SBOMs (CycloneDX)');
  for (const text of ['PACKAGES: ${{ needs.check.outputs.msi-action-packages }}', 'CUSTOM_ACTION_SHA256: ${{ steps.msi-payload.outputs.custom-action-sha256 }}',
    'WIX_VERSION: ${{ steps.msi-payload.outputs.wix-version }}']) assert.ok(sbom.text.includes(text), text);
  for (const text of ['--source-name rpa-windows-x64.msi', 'rpa-msi-custom-action', 'msi-sha256=']) assert.ok(sbom.run.includes(text), text);
  assert.ok(job(release, 'verify').includes('      msi-sbom-sha256: ${{ steps.sbom.outputs.msi-sha256 }}'));
  assert.ok(job(release, 'check').includes('      msi-action-packages: ${{ steps.msi-action.outputs.packages }}'));
});

test('the release notes say which file is for what, with the MSI\'s version and hash', () => {
  const create = workflowStep(release, 'release', 'Create the GitHub Release');
  assert.ok(create.text.includes('          MSI_VERSION: ${{ steps.msi.outputs.version }}'));
  assert.ok(create.text.includes('          MSI_SHA256: ${{ needs.desktop.outputs.msi-sha256 }}'));
  for (const text of ["echo '### Which file is for what'", 'rpa-windows-x64.msi${tick} | Many machines', 'MSI version ${tick}${MSI_VERSION}${tick}',
    'sha256sum -c rpa-windows-x64.msi.sha256', '(Get-FileHash rpa-windows-x64.msi -Algorithm SHA256)', 'docs/install/windows-fleet.md']) assert.ok(create.run.includes(text), text);
});

test('the desktop workflow hands the MSI to the release, and runs the release\'s checks of it on every build', () => {
  for (const out of ['msi-artifact', 'msi-artifact-id', 'msi-sha256']) {
    assert.ok(desktop.includes(`      ${out}:\n`) && desktop.includes(`        value: \${{ jobs.windows.outputs.${out} }}`), `desktop.yml's workflow_call has no output ${out}`);
  }
  const step = workflowStep(desktop, 'msi', "The release workflow's checks of the MSI pass on this build").run;
  assert.ok(step.includes('node .github/scripts/workflow-step.mjs .github/workflows/desktop-release.yml verify "$step"'));
  const names = /for step in ((?:'[^']+' ?)+); do/.exec(step);
  assert.ok(names, 'the msi job names no steps of the release workflow');
  const ran = [...names[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(ran, ['Write the MSI reader', 'Check the MSI', 'The MSI holds the package and its custom action']);
  for (const name of ran) workflowStep(release, 'verify', name); // each exists, once
  // A change to either file runs the desktop workflow, and with it that step.
  for (const path of ['.github/workflows/desktop-release.yml', '.github/scripts/workflow-step.mjs']) {
    assert.equal(desktop.split('\n').filter((l) => l.trim() === `- '${path}'` || l.trim() === `- "${path}"` || l.trim() === `- ${path}`).length, 2, path);
  }
});

test('every action of the two workflows is pinned by a commit SHA', () => {
  for (const [file, text] of [['desktop-release.yml', release], ['desktop.yml', desktop]]) {
    for (const line of code(text.split('\n'))) {
      const m = /^\s*(?:- )?uses: (\S+)/.exec(line);
      if (!m || m[1].startsWith('./')) continue;
      assert.match(m[1], /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${file}: ${line.trim()}`);
    }
  }
});

test('the MSI reader refuses a file that is not an MSI, with a workflow error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rpa-msi-'));
  const reader = join(dir, 'rpa-msi.py');
  const bogus = join(dir, 'rpa-windows-x64.msi');
  try {
    const write = spawnSync('bash', ['-c', workflowStep(release, 'verify', 'Write the MSI reader').run], { env: { ...process.env, RUNNER_TEMP: dir }, encoding: 'utf8' });
    assert.equal(write.status, 0, write.stderr);
    for (const content of ['not an MSI', 'x'.repeat(4096), Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600)])]) {
      writeFileSync(bogus, content);
      const r = spawnSync('python3', ['-I', reader, 'read', bogus], { encoding: 'utf8' });
      assert.notEqual(r.status, 0);
      assert.match(r.stdout, /^::error::/m);
      assert.doesNotMatch(r.stdout, /^ProductVersion=/m);
    }
  } finally {
    for (const f of [reader, bogus]) try { unlinkSync(f); } catch { /* not written */ }
    rmdirSync(dir);
  }
});

test('workflow-step.mjs prints a step\'s run block, and a workflow error for a step that is not there', () => {
  const ok = spawnSync(process.execPath, [STEP_SCRIPT, fileURLToPath(new URL('../../workflows/desktop-release.yml', import.meta.url)), 'verify', 'Check the MSI'], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, workflowStep(release, 'verify', 'Check the MSI').run);
  assert.ok(ok.stdout.startsWith('set -euo pipefail\n'));
  const missing = spawnSync(process.execPath, [STEP_SCRIPT, fileURLToPath(new URL('../../workflows/desktop-release.yml', import.meta.url)), 'verify', 'No such step'], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /^::error::job verify has 0 steps named No such step, not one\n$/);
  assert.throws(() => workflowStep(release, 'nojob', 'Check the MSI'), /no job nojob/);
});
