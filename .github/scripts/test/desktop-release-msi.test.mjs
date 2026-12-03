// The release publishes the MSI the desktop workflow built as it publishes the zips: downloaded by artifact id with
// the digest checked, compared with the SHA-256 the build computed, in verify and again in release, with its .sha256,
// its SBOM and the attestation, and never built or run. It does not read the MSI's tables: the desktop workflow's
// windows job does, right after the build (desktop/installer/test/Test-CiMsi.ps1). These tests hold the two workflow
// files to that shape.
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

/** The lines that are not comments: a command named only in a comment runs nowhere. */
const code = (lines) => lines.filter((l) => !/^\s*#/.test(l));

test('verify and release check the MSI\'s outputs and the MSI the same way', () => {
  const name = 'The outputs name the Windows package';
  assert.equal(step(release, 'release', name).run, step(release, 'verify', name).run, name);
  for (const text of ['test "$MSI_ARTIFACT" = rpa-windows-msi', '[[ "$MSI_ARTIFACT_ID" =~ ^[1-9][0-9]*$ ]]', '[[ "$MSI_SHA256" =~ ^[0-9a-f]{64}$ ]]']) {
    assert.ok(step(release, 'verify', name).run.includes(text), text);
  }
  const checks = [step(release, 'verify', 'Check the package'), step(release, 'release', 'Check the tag, the package and the notes')];
  const msiLines = (run) => run.split('\n').filter((l) => l.includes('/msi/') || l.includes('MSI_SHA256'));
  const verifyLines = msiLines(checks[0].run);
  assert.ok(verifyLines.some((l) => l.startsWith('test "$actual" = "$MSI_SHA256"')), 'verify does not compare the MSI with msi-sha256');
  assert.ok(verifyLines.some((l) => l.includes('[ "${#msi[@]}" -eq 1 ]') && l.includes('[ ! -L "$RUNNER_TEMP/msi/rpa-windows-x64.msi" ]')), 'verify does not check for one regular file');
  for (const line of verifyLines.filter((l) => !l.startsWith('echo'))) assert.ok(msiLines(checks[1].run).includes(line), `release lacks: ${line}`);
  for (const check of checks) assert.ok(check.text.includes('          MSI_SHA256: ${{ needs.desktop.outputs.msi-sha256 }}'));
  // The release writes the .sha256 file from the hash it compared the MSI with.
  assert.ok(checks[1].run.includes(`printf '%s  rpa-windows-x64.msi' "$MSI_SHA256" > rpa-windows-x64.msi.sha256`));
});

test('every artifact is downloaded by its id with the digest checked, the MSI in verify and in release', () => {
  const lines = release.split('\n');
  let downloads = 0;
  lines.forEach((line, i) => {
    if (!/^ {6}- uses: actions\/download-artifact@/.test(line)) return;
    downloads++;
    const body = [];
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || /^ {8}/.test(lines[j])); j++) body.push(lines[j].trim());
    assert.ok(body.some((l) => /^artifact-ids: \$\{\{ needs\.[a-z]+\.outputs\.[a-z-]+-id \}\}$/.test(l)), `line ${i + 1} downloads without artifact-ids`);
    assert.ok(body.includes('digest-mismatch: error'), `line ${i + 1} downloads without digest-mismatch: error`);
    assert.ok(!body.some((l) => /^(name|pattern):/.test(l)), `line ${i + 1} downloads by name or pattern`);
  });
  assert.equal(downloads, 6, 'the package and the MSI in verify and in release, the notes and the SBOMs');
  for (const jobName of ['verify', 'release']) {
    assert.equal(job(release, jobName).filter((l) => l === '          artifact-ids: ${{ needs.desktop.outputs.msi-artifact-id }}').length, 1, jobName);
  }
});

test('the release workflow builds nothing, reads no MSI and runs nothing from an artifact', () => {
  const lines = code(release.split('\n'));
  // The check job runs the tag rule of its checkout; the jobs that handle the artifacts run no code but the runner's tools.
  for (const line of code([...job(release, 'verify'), ...job(release, 'release')])) {
    assert.doesNotMatch(line, /(^|[\s;&|("])(python3?|pwsh|powershell|msiexec|msiinfo|wine|dotnet|node|Build-Msi)(\.exe|\.ps1)?(\s|$)/, line);
    // A downloaded file is only read: never a command, sourced, or made executable.
    assert.doesNotMatch(line, /(^\s*|[;&|(]\s*|\b(bash|sh|source|exec)\s+|\.\s+)"?\$\{?RUNNER_TEMP\}?\/(package|msi|release|sbom|notes|unpacked)\//, line);
    assert.doesNotMatch(line, /chmod\b/, line);
  }
  assert.equal(lines.filter((l) => /uses: actions\/checkout@/.test(l)).length, 1, 'more than one checkout');
  assert.ok(code(job(release, 'check')).some((l) => /uses: actions\/checkout@/.test(l)), 'the checkout is not in the check job');
  assert.deepEqual(code(job(release, 'desktop')).map((l) => l.trim()).filter((l) => l.startsWith('uses:')), ['uses: ./.github/workflows/desktop.yml']);
});

test('a release needs the green build and both checks', () => {
  const needs = (name) => /^ {4}needs: \[([^\]]*)\]$/m.exec(job(release, name).join('\n'))?.[1].split(',').map((s) => s.trim());
  assert.deepEqual(needs('verify'), ['check', 'desktop']);
  assert.deepEqual(needs('release'), ['environment-check', 'check', 'desktop', 'verify']);
  for (const name of ['desktop', 'verify', 'release']) {
    const keys = code(job(release, name)).filter((l) => /^ {4}(if|continue-on-error):/.test(l));
    assert.deepEqual(keys, name === 'release' ? ["    if: ${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/desktop-v') }}"] : [], name);
  }
  assert.ok(!code(desktop.split('\n')).some((l) => /^ {4}continue-on-error:/.test(l)), 'a job of desktop.yml has continue-on-error');
});

test('the MSI, its .sha256 and its SBOM are released, and every released file but a .sha256 is attested', () => {
  const text = job(release, 'release').join('\n');
  const attest = /uses: actions\/attest-build-provenance@[0-9a-f]{40}[^\n]*\n {8}with:\n {10}subject-path: \|\n((?: {12}.*\n)+)/.exec(text);
  assert.ok(attest, 'the release job has no attestation with a subject-path list');
  const subjects = attest[1].trim().split('\n').map((l) => l.trim().replace('${{ runner.temp }}/release/', ''));
  const create = step(release, 'release', 'Create the GitHub Release').run;
  const command = /gh release create "\$tag" ((?:[^\n]*\\\n)+[^\n]*)/.exec(create);
  assert.ok(command, 'no gh release create');
  const files = command[1].replace(/\\\n/g, ' ').split(/\s+/).filter((w) => /^[A-Za-z][\w.-]*\.(zip|msi|ps1|sha256|json)$/.test(w));
  for (const name of ['rpa-windows-x64.msi', 'rpa-windows-x64.msi.sha256', 'rpa-windows-x64.msi.cdx.json']) assert.ok(files.includes(name), `${name} is not on the release`);
  assert.deepEqual(files.filter((f) => !f.endsWith('.sha256')).sort(), [...subjects].sort());
  const sboms = step(release, 'release', 'Check the SBOMs').run;
  assert.ok(sboms.includes('test "${#files[@]}" -eq 3'), 'Check the SBOMs does not expect three files');
  assert.ok(sboms.includes('"rpa-windows-x64.msi:$MSI_SBOM_SHA256:msi-sbom-sha256"'), 'Check the SBOMs does not check the MSI\'s');
  assert.ok(step(release, 'verify', 'SBOMs (CycloneDX)').run.includes('--source-name rpa-windows-x64.msi'));
});

test('the release notes say which file is for what, with the MSI\'s version and hash', () => {
  const create = step(release, 'release', 'Create the GitHub Release');
  assert.ok(create.text.includes('          MSI_VERSION: ${{ needs.desktop.outputs.msi-version }}'));
  assert.ok(create.text.includes('          MSI_SHA256: ${{ needs.desktop.outputs.msi-sha256 }}'));
  for (const text of ["echo '### Which file is for what'", 'MSI version ${tick}${MSI_VERSION}${tick}', 'sha256sum -c rpa-windows-x64.msi.sha256',
    '(Get-FileHash rpa-windows-x64.msi -Algorithm SHA256)', 'docs/install/windows-fleet.md']) assert.ok(create.run.includes(text), text);
});

test('the desktop workflow checks the MSI\'s tables right after the build, and hands the MSI to the release', () => {
  for (const out of ['msi-artifact', 'msi-artifact-id', 'msi-sha256', 'msi-version']) {
    assert.ok(desktop.includes(`        value: \${{ jobs.windows.outputs.${out} }}`), `desktop.yml's workflow_call has no output ${out}`);
  }
  const windows = job(desktop, 'windows');
  const at = (head) => windows.findIndex((l) => l === `      - name: ${head}`);
  const order = ['Build the MSI', 'Check the MSI against the package', 'Upload the MSI'].map(at);
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `the windows job's MSI steps are missing or out of order: ${order}`);
  const check = step(desktop, 'windows', 'Check the MSI against the package');
  assert.ok(check.run.includes('& desktop/installer/test/Test-CiMsi.ps1 -Msi "$env:OUT\\msi\\rpa-windows-x64.msi" -Zip "$env:OUT\\package\\rpa-windows-x64.zip"'));
  assert.doesNotMatch(check.text, /\n {8}(if|continue-on-error):/);
  // The script maps the version with the build's own function, and checks the name, the upgrade code and the files.
  const script = read('desktop/installer/test/Test-CiMsi.ps1');
  for (const text of ['RpaMsi.Version.ps1', 'ConvertTo-RpaMsiVersion $version', 'ProductName = "RPA Runner $version"', 'RpaPackageDir', 'by path and size']) {
    assert.ok(script.includes(text), text);
  }
  const upgradeCode = /\$upgradeCode = '\{([0-9A-F-]{36})\}'/.exec(script)?.[1];
  assert.ok(upgradeCode && new RegExp(`UpgradeCode="${upgradeCode}"`, 'i').test(read('desktop/installer/msi/Rpa.wxs')), 'Test-CiMsi.ps1 checks another upgrade code than Rpa.wxs sets');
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
