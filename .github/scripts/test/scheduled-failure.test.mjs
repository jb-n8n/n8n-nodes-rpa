// A scheduled workflow tells someone when it fails: GitHub itself notifies only whoever last edited the cron line. Every
// workflow with a `schedule:` trigger has one job that calls .github/scripts/scheduled-failure.sh on a scheduled run when
// any other job of it did not succeed, and that job alone may write issues. The script's own behaviour is tested with a
// fake gh. What this does NOT prove: that the job's `if:` evaluates as written on GitHub, that the token can open the issue
// (the repository could turn issues off), or that anyone reads the issue.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, workflow, workflowFiles } from './wiring.mjs';

const SCRIPT = join(ROOT, '.github/scripts/scheduled-failure.sh');
const CALL = /\.github\/scripts\/scheduled-failure\.sh "([^"]+)" "([^"]+)"/;
// Scheduled workflows without such a job, and why.
const EXEMPT = {
  'scorecard.yml':
    "publish_results makes the OpenSSF API verify this workflow file, and its rules for what the file may hold are not ours to test; its result is a score in the Security tab, and a run that fails shows there and on the push to main that changed it",
};

const scheduled = () => workflowFiles().map(workflow).filter((wf) => wf.top.some((l) => /^ {2}schedule:\s*$/.test(l)));
const notifiers = (wf) => Object.keys(wf.jobs).filter((id) => wf.jobs[id].some((l) => CALL.test(l) || l.includes('scheduled-failure.sh')));
/** The lines of the `permissions:` block at `indent` spaces in `lines`, or [] when there is none. */
function permissions(lines, indent) {
  const start = lines.findIndex((l) => new RegExp(`^ {${indent}}permissions:`).test(l));
  if (start < 0) return [];
  const own = lines[start].replace(/^\s*permissions:\s*/, '');
  if (own) return [own];
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() && l.search(/\S/) <= indent) break;
    out.push(l.trim());
  }
  return out;
}
const writesIssues = (perms) => perms.some((p) => /^issues:\s*write\b/.test(p) || /^write-all\b/.test(p));

test('every scheduled workflow has one job that reports a failed scheduled run, and only that job writes issues', () => {
  const problems = [];
  const titles = new Map();
  const found = scheduled();
  assert.ok(found.length >= 4, `only ${found.length} scheduled workflows found`);
  for (const wf of found) {
    if (wf.file in EXEMPT) continue;
    const ids = notifiers(wf);
    if (ids.length !== 1) {
      problems.push(`${wf.file}: has a schedule, and ${ids.length} jobs call .github/scripts/scheduled-failure.sh (want 1). Copy ci.yml's nightly-failed job, with its own issue title, or add the workflow to EXEMPT with the reason.`);
      continue;
    }
    const [id] = ids;
    const lines = wf.jobs[id];
    const text = lines.join('\n');
    const cond = lines.find((l) => /^ {4}if:/.test(l)) ?? '';
    for (const part of ['always()', "github.event_name == 'schedule'", "contains(needs.*.result, 'failure')", "contains(needs.*.result, 'cancelled')", "contains(needs.*.result, 'skipped')"]) {
      if (!cond.includes(part)) problems.push(`${wf.file} ${id}: its if: lacks ${part}`);
    }
    const needs = /^ {4}needs: \[([^\]]*)\]/m.exec(text)?.[1].split(',').map((s) => s.trim()) ?? [];
    const others = Object.keys(wf.jobs).filter((j) => j !== id);
    if ([...needs].sort().join() !== others.sort().join()) problems.push(`${wf.file} ${id}: needs [${needs.join(', ')}], not every other job [${others.join(', ')}]`);
    if (!writesIssues(permissions(lines, 4))) problems.push(`${wf.file} ${id}: has no issues: write in its permissions`);
    for (const env of ['GH_TOKEN', 'GH_REPO', 'NEEDS', 'RUN_URL']) if (!new RegExp(`^\\s+${env}:`, 'm').test(text)) problems.push(`${wf.file} ${id}: the step sets no ${env}`);
    if (!/uses: actions\/checkout@/.test(text)) problems.push(`${wf.file} ${id}: does not check out the script`);
    const call = lines.map((l) => CALL.exec(l)).find(Boolean);
    if (!call) problems.push(`${wf.file} ${id}: calls the script without "<issue title>" "<what ran>"`);
    else if (titles.has(call[1])) problems.push(`${wf.file} ${id}: the issue title "${call[1]}" is ${titles.get(call[1])}'s too`);
    else titles.set(call[1], wf.file);
  }
  for (const wf of workflowFiles().map(workflow)) {
    if (writesIssues(permissions(wf.top, 0))) problems.push(`${wf.file}: the workflow's own permissions write issues; give issues: write to the reporting job only`);
    const allowed = found.some((s) => s.file === wf.file) && !(wf.file in EXEMPT) ? notifiers(wf) : [];
    for (const id of Object.keys(wf.jobs)) {
      if (!allowed.includes(id) && writesIssues(permissions(wf.jobs[id], 4))) problems.push(`${wf.file} ${id}: writes issues, and is not the job that reports a failed scheduled run`);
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
  const call = workflow('ci.yml').jobs['nightly-failed'].map((l) => CALL.exec(l)).find(Boolean);
  assert.deepEqual(call?.slice(1), ['Nightly CI failed on main', 'nightly CI run on main']);
});

/** Runs the script with a fake gh that logs its arguments and answers `issue list` with `issues`. */
function run(issues, needs = { build: { result: 'failure', outputs: {} }, lint: { result: 'success', outputs: {} }, e2e: { result: 'skipped', outputs: {} } }) {
  const dir = mkdtempSync(join(tmpdir(), 'scheduled-failure-'));
  const log = join(dir, 'gh.log');
  writeFileSync(
    join(dir, 'gh'),
    `#!/usr/bin/env bash\nprintf '%s\\x1f' "$@" >>"${log}"; printf '\\x1e' >>"${log}"\nif [ "$1 $2" = "issue list" ]; then printf '%s' "$FAKE_ISSUES"; fi\n`,
  );
  chmodSync(join(dir, 'gh'), 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_ISSUES: JSON.stringify(issues), NEEDS: JSON.stringify(needs), RUN_URL: 'https://github.com/o/r/actions/runs/1' };
  const r = spawnSync('bash', [SCRIPT, 'Nightly X failed on main', 'nightly X run on main'], { env, encoding: 'utf8' });
  const calls = r.status === 0 ? readFileSync(log, 'utf8').split('\x1e').slice(0, -1).map((l) => l.split('\x1f').slice(0, -1)) : [];
  return { ...r, calls };
}
const BODY = 'The nightly X run on main did not pass: https://github.com/o/r/actions/runs/1\n\nJobs that did not succeed:\n- `build`: failure\n- `e2e`: skipped';

test('no open issue of that title: the script opens one that names the run and every job that did not succeed', () => {
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls[1], ['issue', 'create', '--title', 'Nightly X failed on main', '--body', BODY]);
});

test('an open issue of exactly that title: the script comments on it', () => {
  const r = run([{ number: 7, title: 'Re: Nightly X failed on main' }, { number: 9, title: 'Nightly X failed on main' }]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls[1], ['issue', 'comment', '9', '--body', BODY]);
});

test('an open issue whose title only contains that title is not it: the script opens a new one', () => {
  const r = run([{ number: 7, title: 'Nightly X failed on main (old)' }]);
  assert.deepEqual(r.calls[1]?.slice(0, 2), ['issue', 'create']);
});

test('without NEEDS or a title the script stops before it calls gh', () => {
  const r = spawnSync('bash', [SCRIPT, 'only a title'], { env: { ...process.env, NEEDS: '{}', RUN_URL: 'x' }, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  const noNeeds = spawnSync('bash', [SCRIPT, 'a', 'b'], { env: { ...process.env, NEEDS: '', RUN_URL: 'x' }, encoding: 'utf8' });
  assert.notEqual(noNeeds.status, 0);
  assert.match(execFileSync('git', ['ls-files', '-s', '.github/scripts/scheduled-failure.sh'], { cwd: ROOT, encoding: 'utf8' }), /^100755 /, 'the script is executable in git');
});
