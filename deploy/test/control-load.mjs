#!/usr/bin/env node
// RPA Control under load, for the capacity page (docs/reference/capacity.md): N simulated machines and M runs at once
// against two replicas behind the round-robin balancer of the end-to-end test, then a kill of the replica that leads.
// Started by deploy/test/control-load.sh, which brings up the end-to-end test's stack (control-e2e.compose.yml: RPA
// Control as two replicas, its PostgreSQL, the HAProxy balancer) without n8n and without its three machines.
//
// The machines are RPA Control's reference machine (images/control/protocol/fake-machine.mjs), N of them in this
// process, each with its own key, enrolled by the protocol's rule (an answer 503 not_leader is sent again) and kept
// connected; they announce the resumable data channel. The runs go through the engine's own worker side (the built
// packages/engine: ControlTransport and RunnerClient, what the RPA node runs in an n8n worker), so a run is opened,
// resumed and judged as n8n's would be. Each step a machine's runner runs is counted by run and step: a step that ran
// twice shows. This process runs on the host and dials the balancer's published port; RPA Control's host name is
// mapped to it below, as an /etc/hosts line would.
//
//   1. The replica that leads, and its resident memory (VmRSS of its process) with no machine connected.
//   2. Enrollment tokens and client keys through the admin command line in the leader's container (never printed).
//   3. N machines enroll (ENROLL_AT_ONCE at a time), then connect, each after the protocol's random start delay of up
//      to 5 s; the leader's memory with N connected.
//   4. Steady load: M workers, each running one run after another (STEADY_STEPS steps of STEADY_STEP_MS) for
//      RPA_LOAD_STEADY_S: the time each run takes to open its channel (from the worker's first connect to `ready`,
//      retries after 503 not_leader included), and the leader's peak memory.
//   5. Failover: M long runs (RPA_LOAD_STEPS steps of RPA_LOAD_STEP_MS) on a resumable channel; once each has run
//      KILL_AT_STEP steps, `docker kill` of the leader. The runs last two minutes, longer than the slowest open, so all
//      M are in flight at the kill. When the other replica led, when 50 %, 99 % and 100 % of the
//      machines were welcomed again, how each run ended.
//   6. From both replicas' logs: every refusal by path and code, every lease renewal that failed, every stop of a
//      leader and why.
//
// Prints one table (Markdown) and writes it and one JSON file into RPA_LOAD_OUT. Exits 1 only on correctness: a step
// that ran twice, two replicas leading at once, or a machine not welcomed again within 30 s of the kill. Memory and
// latency are reported, never judged. Exits 2 when the measurement could not be made.
//
// Settings (environment, set by control-load.sh): RPA_LOAD_URL (https://<host>:<port>, RPA Control's one address),
// RPA_LOAD_ADDRESS (the address that host name stands for here: the balancer's published port), RPA_LOAD_CA_FILE (the
// test CA), RPA_LOAD_PROJECT (the compose project), RPA_LOAD_OUT (a folder), RPA_LOAD_MACHINES (N, default 1000),
// RPA_LOAD_RUNS (M, default 100), RPA_LOAD_STEADY_S (default 60), RPA_LOAD_STEPS (default 120), RPA_LOAD_STEP_MS
// (default 1000), RPA_LOAD_POSTGRES (the database's version, for the report). Node 22 or later, no dependency; the
// engine must be built (pnpm --filter n8n-rpa-engine build).
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:https';
import { cpus, totalmem } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { FakeMachine, InProcessRunner } from '../../images/control/protocol/fake-machine.mjs';
import { CONTROL_LIMITS, CONTROL_PATHS } from '../../images/control/protocol/limits.mjs';
import { notLeaderAgainMs, parseErrorAnswer } from '../../images/control/protocol/messages.mjs';
import { RESUME_FEATURE } from '../../images/control/protocol/resumable.mjs';
import { connectRunner } from '../../packages/engine/dist/desktop/client.js';
import { ControlTransport } from '../../packages/engine/dist/desktop/control-client.js';

const env = process.env;
const number = (name, fallback, min, max) => {
  const v = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
  if (!Number.isInteger(v) || v < min || v > max) stop(`${name} must be a whole number from ${min} to ${max}`);
  return v;
};
function stop(message) {
  process.stderr.write(`control-load: ${message}\n`);
  process.exit(2);
}

const url = env.RPA_LOAD_URL ?? '';
if (!/^https:\/\/[a-z0-9.-]+:[0-9]+$/.test(url)) stop('RPA_LOAD_URL must be https://<host>:<port>');
const host = new URL(url).hostname;
const address = env.RPA_LOAD_ADDRESS || '127.0.0.1';
const ca = readFileSync(env.RPA_LOAD_CA_FILE ?? '', 'utf8');
const project = env.RPA_LOAD_PROJECT ?? '';
if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) stop('RPA_LOAD_PROJECT must be a compose project name');
const out = env.RPA_LOAD_OUT ?? '';
if (!out) stop('RPA_LOAD_OUT must name a folder');
const N = number('RPA_LOAD_MACHINES', 1000, 1, 20_000);
const M = number('RPA_LOAD_RUNS', 100, 1, 2_000);
const STEADY_S = number('RPA_LOAD_STEADY_S', 60, 5, 3_600);
const STEPS = number('RPA_LOAD_STEPS', 120, 5, 600);
const STEP_MS = number('RPA_LOAD_STEP_MS', 1_000, 10, 60_000);
if (M > N) stop('RPA_LOAD_RUNS must not be more than RPA_LOAD_MACHINES: each run holds a machine');

/** Enrollments sent at once. */
const ENROLL_AT_ONCE = 25;
/** Steady load: steps per run and their length, so a machine gets far fewer than 10 channels a minute. */
const STEADY_STEPS = 5;
const STEADY_STEP_MS = 2_000;
/** Failover: the leader is killed once every run has run this many steps. */
const KILL_AT_STEP = 3;
/** The bound of the end-to-end test (control-e2e-failover.mjs): a machine is back this soon after the kill. */
const BACK_WITHIN_S = 30;
/** Runs per client key: a key holds at most 100 channels and 100 waiting connects at once (worker-leg.mjs). */
const RUNS_PER_KEY = 50;
/** The run's lease (run.begin), also its resumable channel's window: the engine's default through RPA Control. */
const LEASE_MS = 60_000;
const POOL = 'load';
const RUN_HASH = 'a'.repeat(64);

// RPA Control's host name stands for the balancer's published port on this computer (an /etc/hosts line would do the
// same): the machines' and the workers' TLS checks the certificate against that name, and the machines sign it.
const realLookup = dns.lookup;
dns.lookup = (name, options, callback) => realLookup(name === host ? address : name, options, callback);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms) => Math.round(ms / 100) / 10;
const say = (line) => process.stdout.write(`${line}\n`);
const mask = (secret) => {
  if (env.GITHUB_ACTIONS && secret) process.stdout.write(`::add-mask::${secret}\n`);
};
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

/** The value at the q quantile of numbers (nearest rank); null for none. */
function quantile(values, q) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}
const tally = (map, key, n = 1) => map.set(key, (map.get(key) ?? 0) + n);
const sortedObject = (map) => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]));

// ---- docker

const execFileP = promisify(execFile);
const docker = async (...args) => (await execFileP('docker', args, { maxBuffer: 512 << 20 })).stdout;
/** A command with stdin, its stdout. */
function withInput(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`${cmd} ${args[0]}: exit ${code}: ${stderr.trim().slice(0, 300)}`))));
    child.stdin.end(input);
  });
}
const replica = (i) => `${project}-control-${i}`;
const REPLICAS = [1, 2];

/** Resident memory of RPA Control's process (PID 1 of its container) in MiB, or null. */
async function rssMiB(i) {
  try {
    const m = /^VmRSS:\s+(\d+) kB$/m.exec(await docker('exec', replica(i), 'cat', '/proc/1/status'));
    return m ? Math.round(Number(m[1]) / 102.4) / 10 : null;
  } catch {
    return null;
  }
}

/** A number from the replica's /metrics (control-e2e-waiting.mjs, inside its container). */
const metric = async (i, name) => Number((await withInput('docker', ['exec', '-i', replica(i), 'node', '--input-type=module', '-', name], WAITING)).trim());
const WAITING = readFileSync(new URL('./control-e2e-waiting.mjs', import.meta.url), 'utf8');

/** A replica's log: one JSON object per line. */
async function logOf(i) {
  const text = await execFileP('docker', ['logs', replica(i)], { maxBuffer: 1 << 30 }).then((r) => r.stdout + r.stderr);
  const lines = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const j = JSON.parse(line);
      lines.push({ ...j, at: Date.parse(j.time) });
    } catch {
      // not a log line of the service
    }
  }
  return lines;
}

/** The replica that leads now, by its log: the last of its leadership lines is `leading`. Waits up to 60 s. */
async function leader() {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const leading = [];
    for (const i of REPLICAS) {
      const last = (await logOf(i)).filter((l) => l.msg === 'leading' || l.msg === 'stopped leading').at(-1);
      if (last?.msg === 'leading') leading.push(i);
    }
    if (leading.length === 1) return leading[0];
    if (Date.now() > deadline) stop(`no single replica leads after 60 s (leading: ${leading.join(', ') || 'none'})`);
    await sleep(1_000);
  }
}

/** The admin command line in the leader's container, as an operator runs it; the JSON answer. */
async function admin(lead, ...args) {
  return JSON.parse(await docker('exec', replica(lead), '/opt/rpa-control/entrypoint.sh', 'control', ...args, '--json'));
}

// ---- machines

/** runId -> (step -> times a runner ran it). */
const stepsRun = new Map();
const NO_RUN = -32008;
const methods = {
  act: async (p, r) => {
    if (!r.run || p.runId !== r.run.runId) throw InProcessRunner.error(NO_RUN, 'no_run', 'no_run: no active run with this runId');
    const step = String(p.target?.path?.at(-1)?.automationId ?? '-');
    if (!stepsRun.has(p.runId)) stepsRun.set(p.runId, new Map());
    tally(stepsRun.get(p.runId), step);
    await sleep(Number.isInteger(p.stepMs) ? p.stepMs : 0);
    return { text: 'ok' };
  },
};

/** How each connect of a machine leg that did not end in a welcome ended, by status or close code and error code. */
const legRefusals = new Map();
const events = { held: 0, resumed: 0, dataOpenRetries: 0, channelErrors: new Map() };

/** The reference machine; it counts how each of its connects that was not welcomed ended. */
class LoadMachine extends FakeMachine {
  welcomes = [];

  connect(baseUrl) {
    return super.connect(baseUrl).catch((e) => {
      tally(legRefusals, e.status !== undefined ? `HTTP ${e.status} ${e.reason ?? ''}`.trim() : e.code !== undefined && e.reason !== undefined ? `close ${e.code} ${e.reason}`.trim() : `no answer (${e.code ?? e.name})`);
      throw e;
    });
  }
}

function makeMachine(name) {
  const machine = new LoadMachine({ runner: new InProcessRunner({ methods }), tls: { ca }, features: [RESUME_FEATURE], frames: true });
  machine.name = name;
  machine.on('welcome', () => machine.welcomes.push(Date.now()));
  machine.on('held', () => events.held++);
  machine.on('resumed', () => events.resumed++);
  machine.on('dataOpenRetry', () => events.dataOpenRetries++);
  machine.on('channelError', (e) => tally(events.channelErrors, `${e.code ?? e.name}${e.status ? ` ${e.status}` : ''}`));
  return machine;
}

/** POST /v1/enroll once, on a connection of its own: its status and body. */
function enrollOnce(body) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(CONTROL_PATHS.enroll, url), {
      method: 'POST', ca, agent: false, timeout: 30_000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('no answer within 30 s'), { code: 'TIMEOUT' })));
    req.on('error', reject);
    req.end(body);
  });
}

const enrollAnswers = new Map();
/** One enrollment by the protocol's rule (deploy/test/fake-machine.mjs): sent again only after 503 not_leader. */
async function enroll(machine, token) {
  const body = machine.enrollBody({ baseUrl: url, token, name: machine.name });
  const started = performance.now();
  for (;;) {
    const r = await enrollOnce(body);
    let code = null;
    try {
      code = parseErrorAnswer(r.text).error;
    } catch {
      // a 200, or a body that is not an error of the protocol
    }
    tally(enrollAnswers, `HTTP ${r.status}${code ? ` ${code}` : ''}`);
    if (r.status === 200) {
      const answer = JSON.parse(r.text);
      if (answer.status !== 'active') throw new Error(`${machine.name} enrolled as ${answer.status}`);
      machine.machineId = answer.machineId;
      return;
    }
    const waitMs = notLeaderAgainMs({ status: r.status, code, elapsedMs: Math.floor(performance.now() - started), limitMs: CONTROL_LIMITS.connectTimeoutMs, random: Math.random() });
    if (waitMs === null) throw new Error(`${machine.name}: enrollment refused, HTTP ${r.status} ${code ?? ''}`);
    await sleep(waitMs);
  }
}

/** Runs fn over items, `atOnce` at a time. */
async function pool(items, atOnce, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

// ---- runs, through the engine's worker side

const stepId = (n) => `s${String(n).padStart(3, '0')}`;
let runSeq = 0;

/**
 * One run on the pool, as the RPA node runs it through RPA Control: connect until `ready` (the channel is open), hello,
 * run.begin with the lease, `steps` steps, run.end. `record` gets openMs, attempts, done (steps answered) and the
 * outcome ('done' or how it ended).
 */
async function oneRun(key, steps, stepMs, record) {
  const runId = `load-${++runSeq}-${randomBytes(4).toString('hex')}`;
  record.runId = runId;
  record.done = 0;
  const transport = new ControlTransport({ url, clientKey: key, ca, pool: POOL, waitMs: 120_000, run: { workflowId: 'load', executionId: runId } }, { hash: RUN_HASH });
  const t = performance.now();
  let client;
  try {
    client = await connectRunner(transport, { timeoutMs: 180_000 });
  } catch (e) {
    record.attempts = transport.attempts;
    record.outcome = `not opened: ${e.code ?? e.name}`;
    return record;
  }
  record.openMs = performance.now() - t;
  record.attempts = transport.attempts;
  let lease;
  try {
    await client.hello(30_000);
    transport.runLease(LEASE_MS);
    await client.call('run.begin', { runId, leaseMs: LEASE_MS });
    record.begun = true;
    lease = client.startLease(runId, LEASE_MS);
    for (let s = 1; s <= steps; s++) {
      await client.call('act', { runId, target: { path: [{ automationId: stepId(s) }] }, action: 'read', stepMs }, stepMs + 90_000);
      record.done = s;
    }
    await client.call('run.end', { runId }, 30_000);
    record.outcome = 'done';
  } catch (e) {
    record.outcome = `${e.name}: ${String(e.message).slice(0, 160)}`;
  } finally {
    lease?.stop();
    await client.close();
  }
  return record;
}

/** Whether a run that ended 'done' ran each of its steps exactly once on a machine. */
function exactlyOnce(record, steps) {
  const counts = stepsRun.get(record.runId) ?? new Map();
  return counts.size === steps && [...counts.values()].every((n) => n === 1);
}

// ---- the measurement

const result = {
  environment: {
    commit: env.GITHUB_SHA ?? null, runner: env.RUNNER_NAME ? `${env.RUNNER_OS} ${env.ImageOS ?? ''}`.trim() : null, cpus: cpus().length,
    memoryGiB: Math.round(totalmem() / 2 ** 30), node: process.version, postgres: env.RPA_LOAD_POSTGRES ?? null,
  },
  settings: { machines: N, runs: M, steadySeconds: STEADY_S, steadySteps: STEADY_STEPS, steadyStepMs: STEADY_STEP_MS, failoverSteps: STEPS, failoverStepMs: STEP_MS, killAtStep: KILL_AT_STEP, clientKeys: Math.ceil(M / RUNS_PER_KEY) } };
const failures = [];
const machines = [];

async function measure() {
  const lead = await leader();
  const other = 3 - lead;
  say(`replica ${lead} leads`);
  await sleep(3_000);
  const idle = await rssMiB(lead);
  say(`its resident memory with no machine connected: ${idle} MiB`);

  // Tokens of 500 uses at most (the protocol's limit), client keys of RUNS_PER_KEY runs each.
  const tokens = [];
  for (let left = N; left > 0; left -= CONTROL_LIMITS.enrollmentTokenMaxUses) {
    const t = await admin(lead, 'token', '--pool', POOL, '--uses', String(Math.min(left, CONTROL_LIMITS.enrollmentTokenMaxUses)), '--hours', '2');
    mask(t.token);
    tokens.push(t.token);
  }
  const keys = [];
  for (let k = 0; k < result.settings.clientKeys; k++) {
    const made = await admin(lead, 'key', 'create', '--pools', POOL, '--name', `load-${k + 1}`);
    const key = String(made.clientKey).split('@')[0];
    mask(key);
    keys.push(key);
  }
  say(`${tokens.length} enrollment token(s) and ${keys.length} client key(s) for pool ${POOL}`);

  for (let i = 0; i < N; i++) machines.push(makeMachine(`load-${String(i + 1).padStart(5, '0')}`));
  const enrollStart = Date.now();
  let enrolled = 0;
  await pool(machines, ENROLL_AT_ONCE, async (m) => {
    await enroll(m, tokens[Math.floor(enrolled++ / CONTROL_LIMITS.enrollmentTokenMaxUses)]);
  });
  const enrollMs = Date.now() - enrollStart;
  say(`${N} machines enrolled in ${seconds(enrollMs)} s, ${ENROLL_AT_ONCE} at a time`);

  const connectStart = Date.now();
  for (const m of machines) m.start(url);
  const welcomed = () => machines.filter((m) => m.welcomes.length > 0).length;
  while (welcomed() < N) {
    if (Date.now() - connectStart > 300_000) stop(`${welcomed()} of ${N} machines connected after 300 s`);
    await sleep(250);
  }
  const firstWelcomes = machines.map((m) => m.welcomes[0] - connectStart);
  say(`${N} machines connected: half after ${seconds(quantile(firstWelcomes, 0.5))} s, all after ${seconds(Math.max(...firstWelcomes))} s`);
  await sleep(10_000);
  const counted = await metric(lead, 'rpa_control_machines_connected');
  const loaded = await rssMiB(lead);
  say(`the leader counts ${counted} machines connected; its resident memory: ${loaded} MiB`);
  result.machines = {
    enrollSeconds: seconds(enrollMs), enrollAtOnce: ENROLL_AT_ONCE, enrollAnswers: sortedObject(enrollAnswers),
    connectSecondsHalf: seconds(quantile(firstWelcomes, 0.5)), connectSecondsAll: seconds(Math.max(...firstWelcomes)), countedByLeader: counted,
  };
  result.memory = { idleMiB: idle, connectedMiB: loaded, perMachineKiB: idle && loaded ? Math.round(((loaded - idle) * 1024) / N) : null };

  // Memory of the leader through the runs, every second.
  let peak = loaded ?? 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const v = await rssMiB(lead);
      if (v !== null && v > peak) peak = v;
      await sleep(1_000);
    }
  })();

  // Steady load: M workers, one run after another.
  say(`steady load: ${M} runs at once for ${STEADY_S} s (${STEADY_STEPS} steps of ${STEADY_STEP_MS} ms each)`);
  const steady = [];
  const steadyUntil = Date.now() + STEADY_S * 1000;
  await Promise.all(Array.from({ length: M }, async (_, w) => {
    while (Date.now() < steadyUntil) steady.push(await oneRun(keys[Math.floor(w / RUNS_PER_KEY)], STEADY_STEPS, STEADY_STEP_MS, {}));
  }));
  const opened = steady.filter((r) => r.openMs !== undefined);
  const opens = opened.map((r) => r.openMs);
  const firstTry = opened.filter((r) => r.attempts === 1).map((r) => r.openMs);
  const steadyOutcomes = new Map();
  for (const r of steady) tally(steadyOutcomes, r.outcome === 'done' && !exactlyOnce(r, STEADY_STEPS) ? 'done, but a step did not run exactly once' : r.outcome);
  result.steady = {
    runs: steady.length, outcomes: sortedObject(steadyOutcomes),
    openMs: { p50: Math.round(quantile(opens, 0.5)), p95: Math.round(quantile(opens, 0.95)), p99: Math.round(quantile(opens, 0.99)), max: Math.round(Math.max(...opens)) },
    connectsPerOpen: Math.round((steady.reduce((n, r) => n + (r.attempts ?? 0), 0) / steady.length) * 100) / 100,
    // Opens whose first connect reached the leader, and the slowest opens with the connects each took.
    openMsFirstConnect: { runs: firstTry.length, p50: Math.round(quantile(firstTry, 0.5)), p95: Math.round(quantile(firstTry, 0.95)), p99: Math.round(quantile(firstTry, 0.99)) },
    slowestOpens: [...opened].sort((a, b) => b.openMs - a.openMs).slice(0, 5).map((r) => ({ ms: Math.round(r.openMs), connects: r.attempts })),
  };
  say(`${steady.length} runs; opening a channel took p50 ${result.steady.openMs.p50} ms, p95 ${result.steady.openMs.p95} ms, p99 ${result.steady.openMs.p99} ms`);

  // Failover: M long runs; the leader killed once each has run KILL_AT_STEP steps.
  say(`failover: ${M} runs of ${STEPS} steps of ${STEP_MS} ms; the leader is killed once each has run ${KILL_AT_STEP} steps`);
  const long = Array.from({ length: M }, () => ({}));
  const running = long.map((r, w) => oneRun(keys[Math.floor(w / RUNS_PER_KEY)], STEPS, STEP_MS, r));
  const killDeadline = Date.now() + 180_000;
  while (!long.every((r) => r.done >= KILL_AT_STEP || r.outcome !== undefined) && Date.now() < killDeadline) await sleep(100);
  sampling = false;
  await sampler;
  result.memory.peakDuringRunsMiB = peak;
  const inFlight = long.filter((r) => r.begun && r.outcome === undefined).length;
  const killedAt = Date.now();
  await docker('kill', replica(lead));
  say(`killed replica ${lead}, the leader, with ${inFlight} runs in flight`);

  // Every machine welcomed again, and every run ended.
  const settled = Promise.allSettled(running);
  const backBy = killedAt + 90_000;
  const back = () => machines.filter((m) => m.welcomes.some((t) => t >= killedAt)).length;
  while (back() < N && Date.now() < backBy) await sleep(250);
  await Promise.race([settled, sleep(300_000)]);
  await sleep(10_000);
  const after = await rssMiB(other);

  const backMs = machines.map((m) => m.welcomes.find((t) => t >= killedAt)).filter((t) => t !== undefined).map((t) => t - killedAt);
  const logs = { [lead]: await logOf(lead), [other]: await logOf(other) };
  const before = logs[lead].filter((l) => l.msg === 'leading' && l.at < killedAt).at(-1);
  const took = logs[other].find((l) => l.msg === 'leading' && l.at >= killedAt);
  const failoverOutcomes = new Map();
  let exact = 0;
  for (const r of long) {
    if (r.outcome === 'done' && exactlyOnce(r, STEPS)) exact++;
    else tally(failoverOutcomes, r.outcome === 'done' ? 'done, but a step did not run exactly once' : `${r.outcome ?? 'did not end'} (after ${r.done} of ${STEPS} steps)`);
  }
  const longOpens = long.filter((r) => r.openMs !== undefined).map((r) => r.openMs);
  result.failover = {
    killedReplica: lead, runsInFlightAtKill: inFlight,
    openMs: { p50: Math.round(quantile(longOpens, 0.5)), p95: Math.round(quantile(longOpens, 0.95)), p99: Math.round(quantile(longOpens, 0.99)) },
    otherLedSeconds: took ? seconds(took.at - killedAt) : null, epoch: took ? { from: before?.epoch ?? null, to: took.epoch } : null,
    machinesBackSeconds: { p50: seconds(quantile(backMs, 0.5)), p99: seconds(quantile(backMs, 0.99)), all: backMs.length === N ? seconds(Math.max(...backMs)) : null, back: backMs.length, of: N },
    runsExactlyOnce: exact, runsOtherwise: sortedObject(failoverOutcomes),
    resumes: { held: events.held, resumed: events.resumed, dataOpenRetries: events.dataOpenRetries, channelErrors: sortedObject(events.channelErrors) },
    newLeaderMiB: after,
  };
  if (!took) failures.push('the other replica did not log that it leads after the kill');
  else if (before && took.epoch !== before.epoch + 1) failures.push(`the other replica leads under epoch ${took.epoch}, not ${before.epoch + 1}`);
  if (backMs.length < N) failures.push(`${N - backMs.length} of ${N} machines were not welcomed again within 90 s of the kill`);
  const late = backMs.filter((ms) => ms > BACK_WITHIN_S * 1000).length;
  if (late > 0) failures.push(`${late} machine(s) were welcomed again more than ${BACK_WITHIN_S} s after the kill`);

  // Correctness over the whole test: no step ran twice; the replicas never led at once.
  const twice = [...stepsRun].filter(([, counts]) => [...counts.values()].some((n) => n > 1)).map(([runId]) => runId);
  if (twice.length > 0) failures.push(`${twice.length} run(s) had a step run more than once: ${twice.slice(0, 5).join(', ')}`);
  const end = Date.now();
  const intervals = REPLICAS.map((i) => {
    const spans = [];
    for (const l of logs[i].filter((x) => x.msg === 'leading' || x.msg === 'stopped leading')) {
      if (l.msg === 'leading') spans.push({ from: l.at, to: undefined, epoch: l.epoch });
      else if (spans.at(-1) && spans.at(-1).to === undefined) spans.at(-1).to = l.at;
    }
    for (const s of spans) s.to ??= i === lead ? killedAt : end;
    return spans;
  });
  for (const a of intervals[0]) {
    for (const b of intervals[1]) {
      if (a.from < b.to && b.from < a.to) failures.push(`two replicas led at once: epoch ${a.epoch} on replica 1 and epoch ${b.epoch} on replica 2`);
    }
  }

  // What both replicas logged: refusals, lease renewals that failed, stops of a leader.
  const refusals = new Map();
  const leaseFailures = new Map();
  const stops = new Map();
  const errors = new Map();
  for (const i of REPLICAS) {
    for (const l of logs[i]) {
      // A data channel's path names its channel: counted together.
      const path = String(l.path ?? '').replace(/^\/v1\/data\/.*/, '/v1/data/<channel>');
      if (l.msg === 'upgrade refused') tally(refusals, `${path} ${l.status} ${l.error ?? ''}`.trim());
      else if (l.msg === 'request' && l.status >= 400) tally(refusals, `${l.method} ${path} ${l.status}`);
      else if (l.msg === 'could not reach the leader row') tally(leaseFailures, `replica ${i}${l.leading ? ' (leading)' : ''}: ${l.error?.code ?? l.error?.message ?? 'error'}`);
      else if (l.msg === 'stopped leading') tally(stops, `replica ${i}: ${l.reason}`);
      if (l.level === 'error') tally(errors, `replica ${i}: ${l.msg}`);
    }
  }
  const enrollMsServer = logs[lead].filter((l) => l.msg === 'request' && l.path === CONTROL_PATHS.enroll && l.status === 200).map((l) => l.ms);
  result.logs = {
    refusals: sortedObject(refusals), leaseRenewalFailures: sortedObject(leaseFailures), stoppedLeading: sortedObject(stops), errors: sortedObject(errors),
    enrollMsOnLeader: { p50: quantile(enrollMsServer, 0.5), p99: quantile(enrollMsServer, 0.99) },
  };
  result.client = {
    machineLegRefusals: sortedObject(legRefusals),
    loadProcessLoopDelayMs: { p99: Math.round(loop.percentile(99) / 1e6), max: Math.round(loop.max / 1e6) },
  };
  result.failures = failures;
}

function table() {
  const r = result;
  const f = r.failover ?? {};
  const rows = [
    ['Host; PostgreSQL', `${r.environment.cpus} CPUs, ${r.environment.memoryGiB} GiB${r.environment.commit ? `, commit ${r.environment.commit.slice(0, 8)}` : ''}; ${r.environment.postgres ?? 'unknown'}`],
    ['Machines (N), runs at once (M)', `${N}, ${M} (${r.settings.clientKeys} client key(s))`],
    ['Enroll N machines', `${r.machines?.enrollSeconds} s, ${ENROLL_AT_ONCE} at a time`],
    ['Connect N machines (each after a random 0 to 5 s)', `half ${r.machines?.connectSecondsHalf} s, all ${r.machines?.connectSecondsAll} s`],
    ['Leader memory (RSS): none connected, N connected', `${r.memory?.idleMiB} MiB, ${r.memory?.connectedMiB} MiB`],
    ['Memory per connected machine', `${r.memory?.perMachineKiB} KiB`],
    ['Leader peak memory during the runs', `${r.memory?.peakDuringRunsMiB} MiB`],
    [`Open a run's channel, M in flight (${r.steady?.runs} runs)`, `p50 ${r.steady?.openMs.p50} ms, p95 ${r.steady?.openMs.p95} ms, p99 ${r.steady?.openMs.p99} ms`],
    ['Connects per opened run (retries after 503 included)', `${r.steady?.connectsPerOpen}`],
    [`Open a run's channel when the first connect reached the leader (${r.steady?.openMsFirstConnect.runs} runs)`, `p50 ${r.steady?.openMsFirstConnect.p50} ms, p95 ${r.steady?.openMsFirstConnect.p95} ms, p99 ${r.steady?.openMsFirstConnect.p99} ms`],
    ['Slowest opens (ms, connects)', (r.steady?.slowestOpens ?? []).map((o) => `${o.ms} (${o.connects})`).join(', ')],
    ['Leader killed: the other led after', `${f.otherLedSeconds} s (epoch ${f.epoch?.from} to ${f.epoch?.to})`],
    ['Machines connected again after the kill: 50 %, 99 %, 100 %', `${f.machinesBackSeconds?.p50} s, ${f.machinesBackSeconds?.p99} s, ${f.machinesBackSeconds?.all ?? `only ${f.machinesBackSeconds?.back} of ${N}`} s`],
    ['Runs that finished with every step once', `${f.runsExactlyOnce} of ${M} (${f.runsInFlightAtKill} in flight at the kill)`],
    ['Runs that ended otherwise', Object.entries(f.runsOtherwise ?? {}).map(([k, v]) => `${v}: ${k}`).join('; ') || 'none'],
    ['New leader memory with N connected again', `${f.newLeaderMiB} MiB`],
    ['Refusals (both replicas, whole test)', Object.entries(r.logs?.refusals ?? {}).map(([k, v]) => `${v} × ${k}`).join('; ') || 'none'],
    ['Lease renewals that failed; leaders stopped', `${Object.entries(r.logs?.leaseRenewalFailures ?? {}).map(([k, v]) => `${v} × ${k}`).join('; ') || 'none'}; ${Object.entries(r.logs?.stoppedLeading ?? {}).map(([k, v]) => `${v} × ${k}`).join('; ') || 'none'}`],
    ['Load generator event loop delay', `p99 ${r.client?.loadProcessLoopDelayMs.p99} ms, max ${r.client?.loadProcessLoopDelayMs.max} ms`],
    ['Correctness', failures.length ? `FAILED: ${failures.join('; ')}` : 'no step ran twice, never two leaders, every machine back within 30 s'],
  ];
  return ['| Measure | Result |', '|---|---|', ...rows.map(([k, v]) => `| ${k} | ${String(v).replaceAll('|', '/')} |`)].join('\n');
}

let status = 0;
try {
  await measure();
  status = failures.length ? 1 : 0;
} catch (e) {
  process.stderr.write(`control-load: the measurement failed: ${e.stack ?? e}\n`);
  result.failures = [...failures, `the measurement failed: ${e.message}`];
  status = 2;
} finally {
  for (const m of machines) m.close();
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'control-load.json'), `${JSON.stringify(result, null, 2)}\n`);
  const text = table();
  writeFileSync(join(out, 'control-load.md'), `${text}\n`);
  say(`\n${text}\n`);
  for (const f of failures) process.stderr.write(`FAIL: ${f}\n`);
}
// The machines' sockets close within a second; then the process ends with the status, whatever is still open.
process.exitCode = status;
setTimeout(() => process.exit(status), 1_500).unref();
