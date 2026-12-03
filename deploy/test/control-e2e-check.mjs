// Checks the answers of the RPA Control end-to-end test's runs (deploy/test/control-e2e.sh): each run's webhook answer
// is <file> (the RPA node's first item) and <file>.status (the HTTP status). Exits 1 with the reason on the first run
// that is not as expected. Prints machine names, codes and messages only: the engine masks the client key in what a run
// returns.
//
//   node control-e2e-check.mjs ran <pattern> <file>...      each run went through: it names a machine matching
//                                                           <pattern> (a regular expression), the machine whose runner
//                                                           answered the read is the one RPA Control made ready, and no
//                                                           run was refused as busy. A run whose file is named
//                                                           after-kill-* (made after a machine was killed) also took
//                                                           less than the time a machine has to open a data channel:
//                                                           a run offered to the dead machine waits that long for it,
//                                                           and is then served by another machine
//   node control-e2e-check.mjs refused <code> <file>        the run failed with RPA Control's error <code>
//   node control-e2e-check.mjs long <machine> <steps> <file>
//                                                           the long run (rpa-e2e-long) finished with its normal
//                                                           result: it went through on <machine>, and each of its
//                                                           <steps> reads gave the machine's name (s01, s02, ... and
//                                                           machine for the last)
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { CONTROL_LIMITS } from '../../images/control/protocol/limits.mjs';

const [mode, arg, ...files] = process.argv.slice(2);

function fail(message) {
  process.stderr.write(`FAIL: ${message}\n`);
  process.exit(1);
}

/** The run's answer: its status and item; fails when there is none. */
function answer(file) {
  const status = existsSync(`${file}.status`) ? readFileSync(`${file}.status`, 'utf8').trim() : 'none';
  let item;
  try {
    item = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    item = undefined;
  }
  const name = basename(file, '.json');
  if (status !== '200' || item === null || typeof item !== 'object') {
    const text = existsSync(file) ? readFileSync(file, 'utf8').slice(0, 600) : '';
    fail(`${name}: the webhook answered HTTP ${status}, not 200 with the RPA node's item${text ? `: ${text}` : ''}`);
  }
  return { name, item };
}

/** What a failed run says, in one line: its message, code and RPA Control's error. */
const said = (item) => {
  const d = item.details ?? {};
  return `${String(item.error ?? item.message ?? '').slice(0, 400)} (code ${d.code ?? '-'}, controlError ${d.controlError ?? '-'}${d.outcomeUnknown ? ', outcome unknown' : ''})`;
};

if (mode === 'ran') {
  if (!files.length) fail('usage: ran <pattern> <file>...');
  const want = new RegExp(`^(?:${arg})$`);
  const count = new Map();
  for (const file of files) {
    const { name, item } = answer(file);
    if (item.error !== undefined) fail(`${name}: the run failed: ${said(item)}`);
    if (typeof item.machine !== 'string' || !want.test(item.machine)) fail(`${name}: the run names machine ${JSON.stringify(item.machine)}, not one matching ${want}`);
    if (item.values?.machine !== item.machine) {
      fail(`${name}: RPA Control made ${item.machine} ready, but the read was answered by ${JSON.stringify(item.values?.machine)}`);
    }
    // The run's own wall time (durationMs) starts before RPA Control is asked for a machine. Offered to a dead machine,
    // a run waits the open time-out before another machine serves it.
    if (name.startsWith('after-kill-') && !(typeof item.durationMs === 'number' && item.durationMs < CONTROL_LIMITS.openTimeoutMs)) {
      fail(`${name}: the run took ${JSON.stringify(item.durationMs)} ms, not under ${CONTROL_LIMITS.openTimeoutMs} ms: RPA Control may have offered it to the killed machine and waited for it to open a data channel`);
    }
    count.set(item.machine, (count.get(item.machine) ?? 0) + 1);
  }
  const spread = [...count].sort().map(([m, n]) => `${m} ${n}`).join(', ');
  console.log(`${files.length} run(s) went through RPA Control and came back, none busy: ${spread}`);
} else if (mode === 'refused') {
  if (!arg || files.length !== 1) fail('usage: refused <code> <file>');
  const { name, item } = answer(files[0]);
  if (item.error === undefined) fail(`${name}: the run went through on ${item.machine}, but RPA Control should have refused it with ${arg}`);
  if (item.details?.controlError !== arg) fail(`${name}: the run failed, but not with ${arg}: ${said(item)}`);
  console.log(`${name}: refused with ${arg}, as expected: ${String(item.error).slice(0, 300)}`);
} else if (mode === 'long') {
  const [stepsText, file, ...rest] = files;
  const steps = Number(stepsText);
  if (!arg || !Number.isInteger(steps) || steps < 2 || !file || rest.length) fail('usage: long <machine> <steps> <file>');
  const { name, item } = answer(file);
  if (item.error !== undefined) fail(`${name}: the run failed: ${said(item)}`);
  if (item.machine !== arg) fail(`${name}: the run names machine ${JSON.stringify(item.machine)}, not ${arg}`);
  const keys = [...Array.from({ length: steps - 1 }, (_, i) => `s${String(i + 1).padStart(2, '0')}`), 'machine'];
  const wrong = keys.filter((k) => item.values?.[k] !== arg);
  if (wrong.length) fail(`${name}: ${wrong.length} of ${steps} reads did not give ${arg}: ${wrong.slice(0, 5).map((k) => `${k}=${JSON.stringify(item.values?.[k])}`).join(', ')}`);
  console.log(`${name}: the run finished with its normal result on ${arg}: all ${steps} reads, in ${JSON.stringify(item.durationMs)} ms`);
} else {
  fail('usage: control-e2e-check.mjs ran <pattern> <file>... | refused <code> <file> | long <machine> <steps> <file>');
}
