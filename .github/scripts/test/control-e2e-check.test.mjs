// deploy/test/control-e2e-check.mjs judges the runs of the end-to-end test through RPA Control. Its check for a machine
// killed must fail when a run waited for the dead machine.
// Run with: node --test ".github/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTROL_LIMITS } from '../../../images/control/protocol/limits.mjs';

const CHECK = fileURLToPath(new URL('../../../deploy/test/control-e2e-check.mjs', import.meta.url));

/** Writes a run's answer (an item and its HTTP status) as control-e2e.sh does; returns the file. */
function runFile(dir, name, item) {
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(item));
  writeFileSync(`${file}.status`, '200\n');
  return file;
}
const served = (machine, durationMs) => ({ machine, durationMs, values: { machine } });
const ran = (pattern, ...files) => spawnSync(process.execPath, [CHECK, 'ran', pattern, ...files], { encoding: 'utf8' });

test('runs after a machine was killed pass when each is served by a live machine within the open time-out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-check-'));
  const files = [
    runFile(dir, 'after-kill-1', served('e2e-machine-1', 900)),
    runFile(dir, 'after-kill-2', served('e2e-machine-3', CONTROL_LIMITS.openTimeoutMs - 1)),
  ];
  assert.equal(ran('e2e-machine-[13]', ...files).status, 0);
});

test('a run after the kill that waited the open time-out for the dead machine fails, though a live machine served it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-check-'));
  const files = [
    runFile(dir, 'after-kill-1', served('e2e-machine-1', 900)),
    runFile(dir, 'after-kill-2', served('e2e-machine-3', CONTROL_LIMITS.openTimeoutMs + 500)),
  ];
  const r = ran('e2e-machine-[13]', ...files);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /after-kill-2.*killed machine/);
});

test('a run after the kill with no durationMs fails (the time cannot be shown)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-check-'));
  const r = ran('e2e-machine-[13]', runFile(dir, 'after-kill-1', { machine: 'e2e-machine-1', values: { machine: 'e2e-machine-1' } }));
  assert.equal(r.status, 1);
});

test('a run served by the killed machine fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-check-'));
  const r = ran('e2e-machine-[13]', runFile(dir, 'after-kill-1', served('e2e-machine-2', 500)));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /e2e-machine-2/);
});

test('runs that are not after a kill have no time bound (they may wait for a free machine)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-check-'));
  const r = ran('e2e-machine-[123]', runFile(dir, 'ten-1', served('e2e-machine-2', CONTROL_LIMITS.openTimeoutMs * 3)));
  assert.equal(r.status, 0);
});
