// The release checks Get-Rpa.ps1 by its SHA-256 as it checks the zips and the MSI: the desktop workflow's stage step
// takes the hash right after Stage.ps1 made the script, before any step installs or runs the package, and hands it on
// as get-rpa-sha256; the verify and release jobs compare the downloaded script with it before anything is attested
// or published. These tests hold the two workflow files to that shape.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (path) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const release = read('.github/workflows/desktop-release.yml');
const desktop = read('.github/workflows/desktop.yml');

/** The lines of job `name` of a workflow (a job at two spaces), its own line included. */
function job(workflow, name) {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  assert.ok(start >= 0, `no job ${name}`);
  const end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
  return lines.slice(start, end < 0 ? undefined : end);
}

/** The step of job `jobName` whose `- name:` is `name` (steps at six spaces): its lines, and its `run: |` block. */
function step(workflow, jobName, name) {
  const lines = job(workflow, jobName);
  const heads = lines.flatMap((l, i) => (l === `      - name: ${name}` ? [i] : []));
  assert.equal(heads.length, 1, `job ${jobName} has ${heads.length} steps named ${name}`);
  const next = lines.findIndex((l, i) => i > heads[0] && /^ {6}- /.test(l));
  const text = lines.slice(heads[0], next < 0 ? undefined : next);
  const at = text.indexOf('        run: |');
  const run = at < 0 ? [] : text.slice(at + 1).filter((l) => l.startsWith('          ') || l.trim() === '').map((l) => l.slice(10));
  return { text: text.join('\n'), run: run.join('\n') };
}

const HASH = '$getRpaSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath "$env:OUT\\package\\Get-Rpa.ps1").Hash.ToLowerInvariant()';
const OUTPUT = '"get-rpa-sha256=$getRpaSha256" | Out-File -Append -Encoding ascii -LiteralPath $env:GITHUB_OUTPUT';
const COMPARE = 'test "$actual" = "$GET_RPA_SHA256" || { echo "::error::Get-Rpa.ps1 has the SHA-256 $actual, not $GET_RPA_SHA256, the hash desktop.yml computed when it staged the script (get-rpa-sha256)"; exit 1; }';

test('the stage step takes the SHA-256 of Get-Rpa.ps1 right after Stage.ps1 made it, and the workflow hands it on', () => {
  const stage = step(desktop, 'windows', 'Stage the Windows package');
  assert.ok(stage.text.includes('        id: stage'), 'the stage step has no id stage');
  const lines = stage.run.split('\n');
  const staged = lines.findIndex((l) => l.startsWith('& desktop\\installer\\build\\Stage.ps1 '));
  assert.ok(staged >= 0, 'the stage step does not run Stage.ps1');
  // The first commands after Stage.ps1: nothing reads, unpacks or runs anything of the package before the hash.
  assert.equal(lines[staged + 1], HASH);
  assert.equal(lines[staged + 2], '"Get-Rpa.ps1 SHA-256 $getRpaSha256"');
  assert.equal(lines[staged + 3], OUTPUT);
  assert.ok(job(desktop, 'windows').includes('      get-rpa-sha256: ${{ steps.stage.outputs.get-rpa-sha256 }}'), 'the windows job has no output get-rpa-sha256');
  assert.ok(desktop.includes('        value: ${{ jobs.windows.outputs.get-rpa-sha256 }}'), "desktop.yml's workflow_call has no output get-rpa-sha256");
  // No step before the stage step runs the staged Get-Rpa.ps1 or an installer from the package.
  const windows = job(desktop, 'windows');
  const at = windows.indexOf('      - name: Stage the Windows package');
  for (const line of windows.slice(0, at)) assert.doesNotMatch(line, /out\\package|OUT\\package/, line);
});

test('verify and release compare Get-Rpa.ps1 with get-rpa-sha256 before anything is attested or published', () => {
  const name = 'The outputs name the Windows package';
  for (const jobName of ['verify', 'release']) {
    const outputs = step(release, jobName, name);
    assert.ok(outputs.text.includes('          GET_RPA_SHA256: ${{ needs.desktop.outputs.get-rpa-sha256 }}'), `${jobName}: ${name} does not take get-rpa-sha256`);
    assert.ok(outputs.run.includes('[[ "$GET_RPA_SHA256" =~ ^[0-9a-f]{64}$ ]]'), `${jobName}: ${name} does not check the shape of get-rpa-sha256`);
  }
  assert.equal(step(release, 'release', name).run, step(release, 'verify', name).run, name);

  const checks = { verify: step(release, 'verify', 'Check the package'), release: step(release, 'release', 'Check the tag, the package and the notes') };
  for (const [jobName, check] of Object.entries(checks)) {
    assert.ok(check.text.includes('          GET_RPA_SHA256: ${{ needs.desktop.outputs.get-rpa-sha256 }}'), `${jobName} does not take get-rpa-sha256`);
    const lines = check.run.split('\n');
    const hashed = lines.indexOf('actual="$(sha256sum Get-Rpa.ps1 | cut -d\' \' -f1)"');
    assert.ok(hashed >= 0, `${jobName} does not hash Get-Rpa.ps1`);
    assert.equal(lines[hashed + 1], COMPARE, `${jobName} does not compare Get-Rpa.ps1 with get-rpa-sha256 right after hashing it`);
    // Before the script's text is read for the version and the zips' hashes.
    assert.ok(hashed < lines.findIndex((l) => l.includes('< Get-Rpa.ps1')), `${jobName} reads Get-Rpa.ps1 before it compares its hash`);
  }

  // In the release job, the check comes before the attestation and the release.
  const releaseJob = job(release, 'release');
  const checkAt = releaseJob.indexOf('      - name: Check the tag, the package and the notes');
  const attestAt = releaseJob.findIndex((l) => /uses: actions\/attest-build-provenance@[0-9a-f]{40}/.test(l));
  const createAt = releaseJob.indexOf('      - name: Create the GitHub Release');
  assert.ok(checkAt > 0 && attestAt > checkAt && createAt > checkAt, `the check (${checkAt}) does not come before the attestation (${attestAt}) and the release (${createAt})`);
});
