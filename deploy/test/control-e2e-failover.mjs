// Checks of the RPA Control end-to-end test's failover cases (deploy/test/control-e2e.sh), read from logs saved to files:
// a fake machine's (deploy/test/fake-machine.mjs, saved with `docker compose logs --timestamps`: one line per event,
// each starting with the time Docker received it) and RPA Control's
// (one JSON object per line, with `time`). <t0> is the moment the test broke something, in milliseconds since the epoch
// (the containers share the host's clock). Prints what it measured; exits 1 with the reason when a check fails, and 3
// (with no output) when `back` finds the connections not back yet, so the script can wait for them.
//
//   node control-e2e-failover.mjs back <t0> <machine log>
//       The machine's leg was welcomed again after t0, and the run's data channel, dropped after t0, was resumed: RPA
//       Control joins a resumed channel only once the worker has connected again with resume=<channel>, so that line is
//       the worker's connection back too. Each within CONNECTIONS_BACK_S of t0.
//   node control-e2e-failover.mjs steps <steps> <runs> <machine log>
//       Exactly <runs> runs ran long-* steps on the machine, and each ran every one of long-01 .. long-<steps> exactly
//       once, counted where the runner ran them.
//   node control-e2e-failover.mjs handover <t0> <old leader log> <new leader log> <killed|fenced|released>
//       The other replica took the lease over after t0 under the next epoch. fenced and released: the old leader logged
//       that it stopped leading, for that reason, before the new one logged that it leads, so the two never led at once.
//       killed: the old leader's process is gone (it logs nothing more), and only the epoch is checked.
import { readFileSync } from 'node:fs';

/** The plan's bound: the machine's and the worker's connections are back this soon after a replica is lost. */
const CONNECTIONS_BACK_S = 30;

const [mode, ...args] = process.argv.slice(2);

function fail(message) {
  process.stderr.write(`FAIL: ${message}\n`);
  process.exit(1);
}
const seconds = (ms) => (ms / 1000).toFixed(1);
const lines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean);

/** The fake machine's lines: { at (ms), text }. Lines that are not "<time> [<machine>] <text>" are skipped. */
function machineLines(file) {
  const out = [];
  for (const line of lines(file)) {
    const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) \[[^\]]+\] (.*)$/.exec(line);
    if (m) out.push({ at: Date.parse(m[1]), text: m[2] });
  }
  return out;
}

/** RPA Control's lines about leadership: { at, msg, epoch, reason }. */
function leaderLines(file) {
  const out = [];
  for (const line of lines(file)) {
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (j.msg === 'leading' || j.msg === 'stopped leading') out.push({ at: Date.parse(j.time), msg: j.msg, epoch: j.epoch, reason: j.reason });
  }
  return out;
}

const t0Of = (text) => {
  const t0 = Number(text);
  if (!Number.isInteger(t0) || t0 <= 0) fail(`<t0> must be milliseconds since the epoch, not ${JSON.stringify(text)}`);
  return t0;
};

if (mode === 'back') {
  const [t0Text, file] = args;
  const t0 = t0Of(t0Text);
  const after = machineLines(file).filter((l) => l.at >= t0);
  const welcome = after.find((l) => l.text.startsWith('welcome: '));
  const held = after.map((l) => /^data channel ([0-9a-f]+) dropped: held for a resume$/.exec(l.text)).find(Boolean);
  const resumed = held && after.find((l) => l.text === `data channel ${held[1]} resumed`);
  if (!welcome || !resumed) process.exit(3);
  const leg = welcome.at - t0;
  const channel = resumed.at - t0;
  console.log(`connections back: the machine's leg ${seconds(leg)} s, the worker's (the run's data channel ${held[1]} resumed) ${seconds(channel)} s after it`);
  if (leg > CONNECTIONS_BACK_S * 1000) fail(`the machine's leg came back ${seconds(leg)} s after it, not within ${CONNECTIONS_BACK_S} s`);
  if (channel > CONNECTIONS_BACK_S * 1000) fail(`the run's data channel resumed ${seconds(channel)} s after it, not within ${CONNECTIONS_BACK_S} s`);
} else if (mode === 'steps') {
  const [stepsText, runsText, file] = args;
  const steps = Number(stepsText);
  const runs = Number(runsText);
  if (!Number.isInteger(steps) || steps < 1 || !Number.isInteger(runs) || runs < 1) fail('usage: steps <steps> <runs> <machine log>');
  /** runId -> (step -> times it ran), in the order the runs came. */
  const byRun = new Map();
  for (const { text } of machineLines(file)) {
    const m = /^step (long-\d+) run (\S+)$/.exec(text);
    if (!m) continue;
    if (!byRun.has(m[2])) byRun.set(m[2], new Map());
    const counts = byRun.get(m[2]);
    counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  }
  if (byRun.size !== runs) fail(`${byRun.size} run(s) ran long steps on the machine, not ${runs}: a run was started again, or one never reached the machine`);
  const want = Array.from({ length: steps }, (_, i) => `long-${String(i + 1).padStart(2, '0')}`);
  for (const [runId, counts] of byRun) {
    const wrong = [...new Set([...want, ...counts.keys()])].filter((s) => counts.get(s) !== 1 || !want.includes(s));
    const said = (s) => (want.includes(s) ? `${s} ran ${counts.get(s) ?? 0} time(s)` : `${s} is not one of its ${steps} steps`);
    if (wrong.length) fail(`run ${runId}: ${wrong.map(said).join(', ')}; every step must run exactly once`);
  }
  const [lastRun] = [...byRun.keys()].slice(-1);
  console.log(`every step ran exactly once on the machine: ${steps} steps of run ${lastRun}${runs > 1 ? ` (and of the ${runs - 1} long run(s) before it)` : ''}`);
} else if (mode === 'handover') {
  const [t0Text, oldFile, newFile, how] = args;
  const t0 = t0Of(t0Text);
  if (!['killed', 'fenced', 'released'].includes(how)) fail('usage: handover <t0> <old leader log> <new leader log> <killed|fenced|released>');
  const old = leaderLines(oldFile);
  const before = old.filter((l) => l.msg === 'leading' && l.at < t0).at(-1);
  if (!before) fail('the old leader never logged that it leads before t0');
  const lead = leaderLines(newFile).find((l) => l.msg === 'leading' && l.at >= t0);
  if (!lead) fail('the other replica did not log that it leads after t0');
  if (lead.epoch !== before.epoch + 1) fail(`the other replica leads under epoch ${lead.epoch}, not ${before.epoch + 1} (the old leader's ${before.epoch} plus one)`);
  if (how === 'killed') {
    console.log(`the other replica took the lease over ${seconds(lead.at - t0)} s after the kill (epoch ${before.epoch} -> ${lead.epoch}, ${lead.reason})`);
  } else {
    const stop = old.find((l) => l.msg === 'stopped leading' && l.at >= t0);
    if (!stop) fail(`the old leader did not log that it stopped leading after t0 (expected: ${how})`);
    if (stop.reason !== how || stop.epoch !== before.epoch) fail(`the old leader stopped leading as ${stop.reason} under epoch ${stop.epoch}, not ${how} under ${before.epoch}`);
    if (!(stop.at < lead.at)) fail(`two leaders: the other replica led at +${seconds(lead.at - t0)} s, before the old one stopped at +${seconds(stop.at - t0)} s`);
    console.log(`no two leaders: the old leader stopped leading (${how}, epoch ${stop.epoch}) ${seconds(stop.at - t0)} s after t0, the other led (epoch ${lead.epoch}, ${lead.reason}) ${seconds(lead.at - t0)} s after it, ${seconds(lead.at - stop.at)} s later`);
  }
} else {
  fail('usage: control-e2e-failover.mjs back <t0> <machine log> | steps <steps> <runs> <machine log> | handover <t0> <old> <new> <killed|fenced|released>');
}
