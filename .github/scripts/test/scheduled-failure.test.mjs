// A scheduled workflow tells someone when it fails: GitHub itself notifies only whoever last edited the cron line. A
// workflow is scheduled when its `on:` names `schedule` in any form; each has one job that calls
// .github/scripts/scheduled-failure.sh, and that job:
//   - has exactly the `if:` in REPORT_IF (always(), the schedule event, a need failed, was cancelled or was skipped);
//   - needs every other job of the workflow, and neither it nor its step has continue-on-error or a step `if:`;
//   - checks the script out, sets GH_TOKEN, GH_REPO, NEEDS and RUN_URL, and runs the script as the whole command with
//     an issue title of its own;
//   - is the only job anywhere that may write issues (`issues: write` or `write-all`, in a block or inline, at workflow
//     or job level).
// A scheduled workflow whose runs cancel each other keeps its scheduled runs in a group of their own, so a merge or a run
// started by hand does not cancel one and make it report. The script itself is tested with a fake gh, and the gh of the
// runner (the packages job runs on the image the reporting jobs run on) is checked to offer the --app filter it uses.
// What this does NOT prove: that GitHub evaluates the `if:` as written, that the token can open the issue (the
// repository could turn issues off), or that anyone reads it. Deliberate edits a reviewer sees are out of scope: adding a
// workflow to EXEMPT, `|| true` after the script, deleting this file.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, envMap, jobParts, keyValue, permissionTexts, runLines, workflow, workflowFiles, writesIssues } from './wiring.mjs';

const SCRIPT = join(ROOT, '.github/scripts/scheduled-failure.sh');
const CALL = /^\.github\/scripts\/scheduled-failure\.sh "([^"]+)" "([^"]+)"$/;
const REPORT_IF = "${{ always() && github.event_name == 'schedule' && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') || contains(needs.*.result, 'skipped')) }}";
// Scheduled workflows without such a job, and why.
const EXEMPT = {
  'desktop.yml':
    "desktop-release.yml calls this workflow and grants it contents: read only, and a called workflow's job cannot ask for more than its caller grants: a job with issues: write here would stop the release workflow from starting. A failed nightly run shows only in the Actions tab until the nightly run has a workflow of its own",
  'scorecard.yml':
    "publish_results makes the OpenSSF API verify this workflow file, and its rules for what the file may hold are not ours to test; its result is a score in the Security tab, and a run that fails shows there and on the push to main that changed it",
};

/** The `on:` part of a workflow: its line and the lines below it up to the next top-level key. */
function onBlock(wf) {
  const start = wf.top.findIndex((l) => /^["']?(on|true)["']?\s*:/.test(l));
  if (start < 0) return '';
  const out = [wf.top[start]];
  for (const l of wf.top.slice(start + 1)) {
    if (/^\S/.test(l)) break;
    out.push(l);
  }
  return out.join('\n');
}
const scheduled = () => workflowFiles().map(workflow).filter((wf) => /\bschedule\b/.test(onBlock(wf)));
const notifiers = (wf) => Object.keys(wf.jobs).filter((id) => wf.jobs[id].some((l) => l.includes('scheduled-failure.sh')));
/** A job's needs, inline (`needs: [a, b]`, `needs: a`) or as a block list. */
function needsOf(lines) {
  const i = lines.findIndex((l) => /^ {4}needs:/.test(l));
  if (i < 0) return [];
  const inline = lines[i].replace(/^ {4}needs:\s*/, '').trim();
  if (inline) return inline.replace(/^\[|\]$/g, '').split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const l of lines.slice(i + 1)) {
    const m = /^ {6}- (\S+)\s*$/.exec(l);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

test('every scheduled workflow has one job that reports a failed scheduled run, and only that job writes issues', () => {
  const problems = [];
  const titles = new Map();
  const found = scheduled();
  assert.ok(found.length >= 5, `only ${found.length} scheduled workflows found`);
  for (const wf of found) {
    if (wf.file in EXEMPT) continue;
    const ids = notifiers(wf);
    if (ids.length !== 1) {
      problems.push(
        `${wf.file}: has a schedule, and ${ids.length} jobs call .github/scripts/scheduled-failure.sh (want 1). Copy ci.yml's nightly-failed job ` +
          `(needs: every other job, the same if:, permissions contents: read and issues: write, the checkout and the step) with an issue title of its own, or add the workflow to EXEMPT with the reason.`,
      );
      continue;
    }
    const [id] = ids;
    const lines = wf.jobs[id];
    const { own, steps } = jobParts(lines);
    const at = `${wf.file} ${id}`;
    const cond = keyValue(own, 'if', 4);
    if (cond !== REPORT_IF) problems.push(`${at}: its if: is ${cond ?? 'missing'}, not ${REPORT_IF}`);
    if (keyValue(own, 'continue-on-error', 4) !== undefined) problems.push(`${at}: has continue-on-error`);
    const needs = needsOf(own);
    const others = Object.keys(wf.jobs).filter((j) => j !== id);
    const missing = others.filter((j) => !needs.includes(j));
    const extra = needs.filter((j) => !others.includes(j));
    if (missing.length) problems.push(`${at}: add ${missing.join(', ')} to its needs (it needs every other job of the workflow)`);
    if (extra.length) problems.push(`${at}: needs ${extra.join(', ')}, which is not a job of the workflow`);
    if (!permissionTexts(own).some(writesIssues)) problems.push(`${at}: has no issues: write in its permissions`);
    if (!steps.some((s) => runLines(s).length === 0 && s.some((l) => /uses: actions\/checkout@/.test(l)))) problems.push(`${at}: does not check out the script`);
    const reporting = steps.filter((s) => runLines(s).some((l) => l.includes('scheduled-failure.sh')));
    if (reporting.length !== 1) problems.push(`${at}: ${reporting.length} steps run the script (want 1)`);
    for (const step of reporting) {
      const run = runLines(step);
      const call = run.length === 1 ? CALL.exec(run[0]) : null;
      if (!call) problems.push(`${at}: the step's whole command must be .github/scripts/scheduled-failure.sh "<issue title>" "<what ran>", not ${JSON.stringify(run.join('; '))}`);
      else if (titles.has(call[1])) problems.push(`${at}: the issue title "${call[1]}" is ${titles.get(call[1])}'s too`);
      else titles.set(call[1], wf.file);
      if (keyValue(step, 'if', 8) !== undefined) problems.push(`${at}: the step has an if:`);
      if (keyValue(step, 'continue-on-error', 8) !== undefined) problems.push(`${at}: the step has continue-on-error`);
      const env = envMap(step, 8);
      for (const name of ['GH_TOKEN', 'GH_REPO', 'NEEDS', 'RUN_URL']) if (!env.has(name)) problems.push(`${at}: the step sets no ${name}`);
      if (env.get('NEEDS') !== '${{ toJSON(needs) }}') problems.push(`${at}: NEEDS is not \${{ toJSON(needs) }}`);
    }
    const cancels = /^\s+cancel-in-progress:\s*true\b/m.test(wf.top.join('\n'));
    const group = wf.top.find((l) => /^\s+group:/.test(l)) ?? '';
    if (cancels && !group.includes("github.event_name == 'schedule'")) problems.push(`${wf.file}: its runs cancel each other and its concurrency group does not keep the scheduled run apart (give it ci.yml's event suffix)`);
  }
  for (const wf of workflowFiles().map(workflow)) {
    if (permissionTexts(wf.top).some(writesIssues)) problems.push(`${wf.file}: the workflow's own permissions write issues; give issues: write to the reporting job only`);
    const allowed = found.some((s) => s.file === wf.file) && !(wf.file in EXEMPT) ? notifiers(wf) : [];
    for (const id of Object.keys(wf.jobs)) {
      if (!allowed.includes(id) && permissionTexts(wf.jobs[id]).some(writesIssues)) problems.push(`${wf.file} ${id}: writes issues, and is not the job that reports a failed scheduled run`);
    }
  }
  for (const file of Object.keys(EXEMPT)) {
    const wf = found.find((w) => w.file === file);
    if (!wf) problems.push(`EXEMPT lists ${file}, which has no schedule (or is gone): remove it`);
    else if (notifiers(wf).length) problems.push(`EXEMPT lists ${file}, which has a reporting job: remove it from EXEMPT`);
  }
  assert.equal(problems.length, 0, `\n${problems.join('\n')}`);
});

test("ci.yml's nightly issue keeps its title and wording", () => {
  const call = workflow('ci.yml').jobs['nightly-failed'].map((l) => CALL.exec(l.replace(/^\s*run:\s*/, ''))).find(Boolean);
  assert.deepEqual(call?.slice(1), ['Nightly CI failed on main', 'nightly CI run on main']);
});

test('the gh on this machine offers the --app filter of gh issue list that the script uses', (t) => {
  t.diagnostic(execFileSync('gh', ['--version'], { encoding: 'utf8' }).split('\n')[0]);
  assert.match(execFileSync('gh', ['issue', 'list', '--help'], { encoding: 'utf8' }), /--app string\s+Filter by GitHub App author/);
});

/**
 * Runs the script with a fake gh that logs its arguments and answers `issue list` with the open issues that match its
 * --app filter: each issue is { number, title, app } and `app` names the app that opened it (absent: a person).
 */
function run(issues, needs = { build: { result: 'failure', outputs: {} }, lint: { result: 'success', outputs: {} }, e2e: { result: 'skipped', outputs: {} } }) {
  const dir = mkdtempSync(join(tmpdir(), 'scheduled-failure-'));
  const log = join(dir, 'gh.log');
  writeFileSync(
    join(dir, 'gh'),
    [
      '#!/usr/bin/env bash',
      `printf '%s\\x1f' "$@" >>"${log}"; printf '\\x1e' >>"${log}"`,
      'if [ "$1" = --version ]; then echo "gh version 0.0.0 (fake)"; exit 0; fi',
      'app=""; prev=""; for a in "$@"; do if [ "$prev" = --app ]; then app="$a"; fi; prev="$a"; done',
      'if [ "$1 $2" = "issue list" ]; then FILTER="$app" node -e \'const all = JSON.parse(process.env.FAKE_ISSUES); const app = process.env.FILTER; process.stdout.write(JSON.stringify(all.filter((i) => !app || i.app === app).map(({ number, title }) => ({ number, title }))))\'; fi',
      '',
    ].join('\n'),
  );
  chmodSync(join(dir, 'gh'), 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_ISSUES: JSON.stringify(issues), NEEDS: JSON.stringify(needs), RUN_URL: 'https://github.com/o/r/actions/runs/1' };
  const r = spawnSync('bash', [SCRIPT, 'Nightly X failed on main', 'nightly X run on main'], { env, encoding: 'utf8' });
  const calls = r.status === 0 ? readFileSync(log, 'utf8').split('\x1e').slice(0, -1).map((l) => l.split('\x1f').slice(0, -1)) : [];
  return { ...r, calls, write: calls.find((c) => c[0] === 'issue' && c[1] !== 'list'), list: calls.find((c) => c[0] === 'issue' && c[1] === 'list') };
}
const BODY = 'The nightly X run on main did not pass: https://github.com/o/r/actions/runs/1\n\nJobs that did not succeed:\n- `build`: failure\n- `e2e`: skipped';

test('no open issue of that title: the script opens one that names the run and every job that did not succeed', () => {
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.write, ['issue', 'create', '--title', 'Nightly X failed on main', '--body', BODY]);
  assert.ok(r.list.join(' ').includes('--app github-actions'), r.list.join(' '));
});

test('an open issue of exactly that title that GitHub Actions opened: the script comments on it', () => {
  const r = run([{ number: 7, title: 'Re: Nightly X failed on main', app: 'github-actions' }, { number: 9, title: 'Nightly X failed on main', app: 'github-actions' }]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.write, ['issue', 'comment', '9', '--body', BODY]);
});

test("someone else's open issue of exactly that title is not it: the script opens its own", () => {
  const r = run([{ number: 12, title: 'Nightly X failed on main' }, { number: 13, title: 'Nightly X failed on main', app: 'some-other-app' }]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.write?.slice(0, 2), ['issue', 'create']);
});

test('an open issue whose title only contains that title is not it: the script opens a new one', () => {
  const r = run([{ number: 7, title: 'Nightly X failed on main (old)', app: 'github-actions' }]);
  assert.deepEqual(r.write?.slice(0, 2), ['issue', 'create']);
});

test('without NEEDS or a title the script stops before it calls gh', () => {
  const r = spawnSync('bash', [SCRIPT, 'only a title'], { env: { ...process.env, NEEDS: '{}', RUN_URL: 'x' }, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  const noNeeds = spawnSync('bash', [SCRIPT, 'a', 'b'], { env: { ...process.env, NEEDS: '', RUN_URL: 'x' }, encoding: 'utf8' });
  assert.notEqual(noNeeds.status, 0);
  assert.match(execFileSync('git', ['ls-files', '-s', '.github/scripts/scheduled-failure.sh'], { cwd: ROOT, encoding: 'utf8' }), /^100755 /, 'the script is executable in git');
});

test('the scheduled guard reads the forms a workflow may take', () => {
  const wf = (text) => {
    const lines = text.split('\n');
    return { top: lines, jobs: {} };
  };
  assert.match(onBlock(wf('on: { schedule: [{ cron: "1 1 * * *" }] }\npermissions: {}')), /schedule/);
  assert.match(onBlock(wf('"on":\n    schedule:\n        - cron: "1 1 * * *"')), /schedule/);
  assert.match(onBlock(wf('on: [push, schedule]')), /schedule/);
  assert.doesNotMatch(onBlock(wf('on:\n  push:\nconcurrency:\n  group: x-${{ github.event_name == \'schedule\' }}')), /schedule/);
  for (const text of ['permissions: { contents: read, issues: write }', 'permissions:\n  issues: write', 'permissions: write-all', "permissions:\n  issues: 'write'"]) {
    assert.ok(permissionTexts(text.split('\n')).some(writesIssues), text);
  }
  assert.ok(!permissionTexts(['permissions:', '  contents: read', '  issues: read']).some(writesIssues));
  assert.deepEqual(needsOf(['    needs:', '      - a', '      - b', '    runs-on: x']), ['a', 'b']);
  assert.deepEqual(needsOf(['    needs: [a, b]']), ['a', 'b']);
});
