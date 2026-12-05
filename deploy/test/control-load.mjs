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
// With RPA_LOAD_SWEEP (machine counts, for example 1000,2000,4000,6000) it measures memory against machines instead of 4
// to 6, with both replicas' memory limited to MEMORY_LIMIT_MIB, the product's (docker update, no swap beside it), and
// their service listener's cap set to RPA_LOAD_SERVICE_MAX_CONNECTIONS (control-load.sh passes it on to the stack):
//   1. For each RPA_LOAD_DISPATCH count, every machine busy with a run and runs waiting (the leader's CPU); short runs
//      on each connection at the smallest count (the memory before and after).
//   2. Each count of RPA_LOAD_SWEEP: the machines enroll and connect (START_PER_SECOND a second), and during the
//      connect the leader's, the database's and this process's CPU, the host's busy share and every lease renewal that
//      failed; after SETTLE_MS the leader's resident memory, the machines it counts and its connections on the service
//      port; then M workers run one run after another for RPA_LOAD_STEADY_S, and the leader's peak memory meanwhile.
//   3. With RPA_LOAD_CAP_TEST (1, the default), the machines' share of the cap (MACHINE_SHARE: three quarters of it,
//      the rest is for runs, their data channels and short requests): the machines grow to the share and CAP_EXTRA
//      try past it. Reported: how many connected, how each extra was answered, whether a machine connected before lost
//      its connection, /healthz on the service listener and on the admin listener, whether a run opens and finishes;
//      the same after the extras leave.
// A count the leader did not hold (its container stopped by its memory limit, or it stopped leading) is reported as
// such, with docker's events and both replicas' leadership lines, and ends the sweep. A leader that stops leading in a
// dispatch window is reported in that window, and the sweep goes on with the replica that leads next. Who leads is
// read from each replica's /metrics (rpa_control_leader), every 2 s through the whole sweep. Last, with two counts or
// more, a straight line through the leader's memory against machines: the memory a machine costs, how many fit the
// limit, and the memory at the machine share.
// The sweep fails only on correctness: a step that ran twice, two replicas leading at once, a count the leader held
// with fewer machines connected than the count, and, with the machines at their share, /healthz on the service listener
// not answered 200 or a run that does not open and finish (the share exists so that both keep working).
//
// Prints one table (Markdown) and writes it and one JSON file into RPA_LOAD_OUT. Exits 1 only on correctness: a step
// that ran twice, two replicas leading at once, or a machine not welcomed again within 30 s of the kill. Memory and
// latency are reported, never judged. Exits 2 when the measurement could not be made.
//
// Settings (environment, set by control-load.sh): RPA_LOAD_URL (https://<host>:<port>, RPA Control's one address),
// RPA_LOAD_ADDRESS (the address that host name stands for here: the balancer's published port), RPA_LOAD_CA_FILE (the
// test CA), RPA_LOAD_PROJECT (the compose project), RPA_LOAD_OUT (a folder), RPA_LOAD_MACHINES (N, default 1000),
// RPA_LOAD_RUNS (M, default 100), RPA_LOAD_STEADY_S (default 60), RPA_LOAD_STEPS (default 120), RPA_LOAD_STEP_MS
// (default 1000), RPA_LOAD_POSTGRES (the database's version, for the report), RPA_LOAD_SWEEP, RPA_LOAD_SERVICE_MAX_CONNECTIONS
// (the cap the stack was started with, default 8192, the product's), RPA_LOAD_DISPATCH (machines:waiting pairs, default
// 300:100,1000:400, empty for none) and RPA_LOAD_CAP_TEST (1 or 0, default 1) (see above). Node 22 or later, no
// dependency; the engine must be built (pnpm --filter n8n-rpa-engine build).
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
const SWEEP = (env.RPA_LOAD_SWEEP ?? '').split(',').map((x) => x.trim()).filter(Boolean).map(Number);
if (!SWEEP.every((n, i) => Number.isInteger(n) && n >= 1 && n <= 20_000 && (i === 0 || n > SWEEP[i - 1]))) stop('RPA_LOAD_SWEEP must be increasing whole numbers from 1 to 20000, comma separated');
/** The service listener's cap the stack was started with (control-load.sh sets RPA_CONTROL_SERVICE_MAX_CONNECTIONS to it). */
const SERVICE_MAX_CONNECTIONS = number('RPA_LOAD_SERVICE_MAX_CONNECTIONS', 8192, 64, 65_536);
/** What RPA Control derives from that cap: the machines' share (three quarters) and the reserve for short requests. */
const MACHINE_SHARE = Math.floor((SERVICE_MAX_CONNECTIONS * 3) / 4);
const SHORT_REQUEST_RESERVE = Math.min(64, Math.floor(SERVICE_MAX_CONNECTIONS / 8));
if (SWEEP.some((n) => n > MACHINE_SHARE)) stop(`every count of RPA_LOAD_SWEEP must be at most the machines' share of the cap, ${MACHINE_SHARE}`);
/** Dispatch under saturation, (machines, runs waiting): every machine busy with a run, these runs waiting for one. */
const DISPATCH = (env.RPA_LOAD_DISPATCH ?? '300:100,1000:400').split(',').map((x) => x.trim()).filter(Boolean).map((x) => x.split(':').map(Number));
if (!DISPATCH.every((d) => d.length === 2 && d.every((n) => Number.isInteger(n) && n >= 1 && n <= MACHINE_SHARE))) stop('RPA_LOAD_DISPATCH must be machines:waiting pairs of whole numbers, comma separated');
if (!['0', '1'].includes(env.RPA_LOAD_CAP_TEST || '1')) stop('RPA_LOAD_CAP_TEST must be 0 or 1');
const CAP_TEST = (env.RPA_LOAD_CAP_TEST || '1') === '1';
if (M > (SWEEP.length ? SWEEP[0] : N)) stop('RPA_LOAD_RUNS must not be more than the machines (RPA_LOAD_MACHINES, or the first of RPA_LOAD_SWEEP): each run holds a machine');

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
const SERVICE_PORT = Number(new URL(url).port);
/** Sweep: machines started a second (all from the balancer's one address, which holds at most 64 not yet authenticated). */
const START_PER_SECOND = 200;
/** Sweep: the wait after the machines connected, before the leader's memory is read. */
const SETTLE_MS = 15_000;
/** Sweep: machines started past the machines' share of the cap. */
const CAP_EXTRA = 20;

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
  const found = await findLeader(60_000);
  if (typeof found !== 'number') stop(`no single replica leads after 60 s (leading: ${found})`);
  return found;
}

/**
 * The replica that leads now, waiting up to ms; or, when none or both lead then, which do as text. By each replica's
 * /metrics (rpa_control_leader 1; one that does not answer does not lead), not its log: a replica killed while it led
 * has no last line that says it stopped.
 */
async function findLeader(ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const leading = [];
    for (const i of REPLICAS) {
      if ((await metric(i, 'rpa_control_leader').catch(() => null)) === 1) leading.push(i);
    }
    if (leading.length === 1) return leading[0];
    if (Date.now() > deadline) return leading.join(', ') || 'none';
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
  machine.closes = 0;
  machine.on('close', () => machine.closes++);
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
async function oneRun(key, steps, stepMs, record, { waitMs = 120_000, timeoutMs = 180_000 } = {}) {
  const runId = `load-${++runSeq}-${randomBytes(4).toString('hex')}`;
  record.runId = runId;
  record.done = 0;
  const transport = new ControlTransport({ url, clientKey: key, ca, pool: POOL, waitMs, run: { workflowId: 'load', executionId: runId } }, { hash: RUN_HASH });
  const t = performance.now();
  let client;
  try {
    client = await connectRunner(transport, { timeoutMs });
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
  settings: { machines: N, runs: M, sweep: SWEEP, serviceMaxConnections: SERVICE_MAX_CONNECTIONS, machineShare: MACHINE_SHARE, shortRequestReserve: SHORT_REQUEST_RESERVE, dispatch: DISPATCH, capTest: CAP_TEST, steadySeconds: STEADY_S, steadySteps: STEADY_STEPS, steadyStepMs: STEADY_STEP_MS, failoverSteps: STEPS, failoverStepMs: STEP_MS, killAtStep: KILL_AT_STEP, clientKeys: Math.ceil(M / RUNS_PER_KEY) } };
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

// ---- the sweep (RPA_LOAD_SWEEP)

const DB = `${project}-control-db-1`;
/** Dispatch: how long a busy run holds its machine (one step), and the window measured once all are busy. */
const HOLD_MS = 100_000;
const DISPATCH_WINDOW_MS = 30_000;
/** Many runs on each connection: runs of one short step, CHURN_WORKERS at once, for CHURN_MS. */
const CHURN_WORKERS = 100;
const CHURN_MS = 120_000;
/** The replicas' memory limit, the product's (the chart and the compose stack), set again with no swap beside it. */
const MEMORY_LIMIT_MIB = 1_024;

/** Memory of a replica: RPA Control's resident memory now and its peak (VmRSS, VmHWM of PID 1), the container's limit and swap, in MiB. */
async function memoryOf(i) {
  const mib = (text, re) => {
    const m = re.exec(text);
    return m ? Math.round(Number(m[1]) / 102.4) / 10 : null;
  };
  try {
    const status = await docker('exec', replica(i), 'cat', '/proc/1/status');
    const cg = (await docker('exec', replica(i), 'sh', '-c', 'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.swap.current 2>/dev/null')).trim().split('\n');
    const toMiB = (v) => (/^\d+$/.test(v ?? '') ? Math.round(Number(v) / 2 ** 20) : v ?? null);
    return {
      rss: mib(status, /^VmRSS:\s+(\d+) kB$/m), peak: mib(status, /^VmHWM:\s+(\d+) kB$/m),
      limit: toMiB(cg[0]), swapLimit: toMiB(cg[1]), cgroupCurrent: toMiB(cg[2]), swapCurrent: toMiB(cg[3]),
    };
  } catch {
    return { rss: null, peak: null };
  }
}

/** CPU time of a replica's container since it started, in microseconds (cpu.stat of its cgroup), or null. */
async function cpuUsec(i) {
  try {
    const m = /^usage_usec (\d+)$/m.exec(await docker('exec', typeof i === 'number' ? replica(i) : i, 'cat', '/sys/fs/cgroup/cpu.stat'));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** Established TCP connections on the service port in a replica's network namespace (its /proc/net/tcp and tcp6). */
async function serviceConnections(i) {
  try {
    const text = await docker('exec', replica(i), 'cat', '/proc/net/tcp', '/proc/net/tcp6');
    const port = SERVICE_PORT.toString(16).toUpperCase().padStart(4, '0');
    let n = 0;
    for (const line of text.split('\n')) {
      const f = line.trim().split(/\s+/);
      if (f.length > 3 && f[1].endsWith(`:${port}`) && f[3] === '01') n++;
    }
    return n;
  } catch {
    return null;
  }
}

/** The image's own health check (healthcheck.mjs) in a replica: on the service listener, or the admin listener. */
async function health(i, adminListener) {
  const t = performance.now();
  try {
    await execFileP('docker', ['exec', replica(i), 'node', '/opt/rpa-control/healthcheck.mjs', ...(adminListener ? ['--admin-listener'] : [])], { timeout: 20_000 });
    return `healthy (${Math.round(performance.now() - t)} ms)`;
  } catch (e) {
    return `unhealthy: exit ${e.code ?? '?'} after ${Math.round(performance.now() - t)} ms`;
  }
}

/** When a replica's container started and whether it runs. */
async function stateOf(i) {
  const [startedAt, running] = (await docker('inspect', '-f', '{{.State.StartedAt}} {{.State.Running}}', replica(i))).trim().split(' ');
  return { startedAt, running: running === 'true' };
}

/** RPA Control's containers that died, were killed for memory or started since `since` (docker events), as lines. */
async function controlEvents(since) {
  try {
    const text = await docker('events', '--since', since, '--until', new Date().toISOString(), '--filter', 'type=container',
      '--filter', 'label=com.docker.compose.service=control', '--filter', 'event=die', '--filter', 'event=oom', '--filter', 'event=start',
      '--format', '{{.Actor.Attributes.name}} {{.Action}} {{.Actor.Attributes.exitCode}}');
    return text.split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`${project}-control-`));
  } catch (e) {
    return [`docker events failed: ${e.message.slice(0, 120)}`];
  }
}

/** One statement through psql in the database's container; its rows as text. */
async function sql(statement) {
  return (await withInput('docker', ['exec', '-i', DB, 'psql', '-U', 'rpa_control', '-d', 'rpa_control', '-qAtX', '-v', 'ON_ERROR_STOP=1', '-f', '-'], `${statement};\n`)).trim();
}

/** What the database holds on disk for a table (indexes and TOAST included), its rows, and the bytes a row. */
async function diskOf(table) {
  try {
    const [bytes, rows] = (await sql(`SELECT pg_total_relation_size('${table}'), (SELECT count(*) FROM ${table})`)).split('|').map(Number);
    return { bytes, rows, bytesPerRow: rows ? Math.round(bytes / rows) : null };
  } catch (e) {
    return { error: e.message.slice(0, 120) };
  }
}

const connectedNow = () => machines.filter((m) => m.connected).length;
const keysMade = [];
/** Client keys for the pool, made as they are needed; key k holds runs k * RUNS_PER_KEY to (k + 1) * RUNS_PER_KEY - 1. */
let keyChain = Promise.resolve();
function keyAt(lead, k) {
  // One after another, so callers at once never make the same key twice.
  const next = keyChain.then(async () => {
    while (keysMade.length <= k) {
      const made = await adminWhileLeading(lead, 'key', 'create', '--pools', POOL, '--name', `load-${keysMade.length + 1}`);
      const key = String(made.clientKey).split('@')[0];
      mask(key);
      keysMade.push(key);
    }
    return keysMade[k];
  });
  keyChain = next.catch(() => {});
  return next;
}

/**
 * The admin command line as admin() runs it, sent again (up to 90 s, on either replica) while no replica leads, as the
 * command's own answer asks; how often it was sent again is counted.
 */
const adminRetries = { sent: 0, longestMs: 0 };
async function adminWhileLeading(lead, ...args) {
  const t = Date.now();
  for (let n = 0; ; n++) {
    try {
      const answer = await admin(n % 2 === 0 ? lead : 3 - lead, ...args);
      adminRetries.longestMs = Math.max(adminRetries.longestMs, Date.now() - t);
      return answer;
    } catch (e) {
      if (!/No replica of RPA Control leads/.test(String(e.stderr ?? e.message)) || Date.now() - t > 90_000) throw e;
      adminRetries.sent++;
      await sleep(2_000);
    }
  }
}

/** The host's CPU ticks from /proc/stat (this process runs on the host): busy and all, or null. */
function hostTicks() {
  try {
    const f = readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    const all = f.reduce((a, b) => a + b, 0);
    return { busy: all - f[3] - (f[4] ?? 0), all };
  } catch {
    return null;
  }
}

/**
 * The leader's and the database's CPU (cores), the host's busy share and this load process's own event loop delay
 * over ms (the load runs on the same host, so a stall there is the host's, not RPA Control's), the leader's memory,
 * and the runs waiting it counts in the middle.
 */
async function cpuWindow(lead, ms) {
  const own = monitorEventLoopDelay({ resolution: 20 });
  own.enable();
  const [c0, d0, h0] = [await cpuUsec(lead), await cpuUsec(DB), hostTicks()];
  const t0 = performance.now();
  await sleep(ms / 2);
  const waiting = await metric(lead, 'rpa_control_runs_waiting').catch(() => null);
  await sleep(ms / 2);
  const [c1, d1, h1] = [await cpuUsec(lead), await cpuUsec(DB), hostTicks()];
  own.disable();
  const wallUs = (performance.now() - t0) * 1000;
  const cores = (a, b) => (a === null || b === null ? null : Math.round(((b - a) / wallUs) * 100) / 100);
  return {
    cpuCores: cores(c0, c1), databaseCpuCores: cores(d0, d1), hostBusyShare: h0 && h1 ? Math.round(((h1.busy - h0.busy) / (h1.all - h0.all)) * 100) / 100 : null,
    loadProcessLoopDelayMs: { p99: Math.round(own.percentile(99) / 1e6), max: Math.round(own.max / 1e6) }, runsWaiting: waiting, memory: await memoryOf(lead),
  };
}

function tallyRuns(runs, steps) {
  const outcomes = new Map();
  for (const r of runs) tally(outcomes, r.outcome === 'done' && !exactlyOnce(r, steps) ? 'done, but a step did not run exactly once' : r.outcome ?? 'did not end');
  return sortedObject(outcomes);
}

/** M workers, one run after another, for RPA_LOAD_STEADY_S: the leader's peak memory and connections meanwhile. */
async function runsAt(lead) {
  let peak = null;
  let peakConnections = null;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const [m, c] = await Promise.all([memoryOf(lead), serviceConnections(lead)]);
      if (m.rss !== null) peak = Math.max(peak ?? 0, m.rss);
      if (c !== null) peakConnections = Math.max(peakConnections ?? 0, c);
      await sleep(1_000);
    }
  })();
  const runs = [];
  const until = Date.now() + STEADY_S * 1000;
  await Promise.all(Array.from({ length: M }, async (_, w) => {
    const key = await keyAt(lead, Math.floor(w / RUNS_PER_KEY));
    while (Date.now() < until) runs.push(await oneRun(key, STEADY_STEPS, STEADY_STEP_MS, {}));
  }));
  sampling = false;
  await sampler;
  const opens = runs.filter((r) => r.openMs !== undefined).map((r) => r.openMs);
  return {
    workers: M, runs: runs.length, outcomes: tallyRuns(runs, STEADY_STEPS), openMs: { p50: Math.round(quantile(opens, 0.5)), p99: Math.round(quantile(opens, 0.99)) },
    leaderRssPeakMiB: peak, serviceConnectionsPeak: peakConnections,
  };
}

/** Every one of the machines busy with a run of one long step, and W runs waiting: the leader's CPU and memory. */
async function dispatchAt(lead, machinesBusy, waitingRuns) {
  const idle = await cpuWindow(lead, DISPATCH_WINDOW_MS);
  const own = monitorEventLoopDelay({ resolution: 20 });
  own.enable();
  const since = Date.now();
  const busyKeys = Math.ceil(machinesBusy / RUNS_PER_KEY);
  const held = Array.from({ length: machinesBusy }, () => ({}));
  // A run whose client key could not be made ends with that as its outcome, so no promise here is left rejected.
  const run = async (r, k, ...rest) => {
    try {
      return await oneRun(await keyAt(lead, k), ...rest);
    } catch (e) {
      r.outcome = `no client key: ${String(e.message).split('\n').at(-2) ?? e.message}`.slice(0, 160);
      return r;
    }
  };
  const holding = held.map((r, w) => run(r, Math.floor(w / RUNS_PER_KEY), 1, HOLD_MS, r));
  const openBy = Date.now() + 120_000;
  while (held.some((r) => r.outcome === undefined && !r.begun) && Date.now() < openBy) await sleep(250);
  const begun = held.filter((r) => r.begun).length;
  const waiting = Array.from({ length: waitingRuns }, () => ({}));
  const waits = waiting.map((r, w) => run(r, busyKeys + Math.floor(w / RUNS_PER_KEY), 1, 10, r, { waitMs: 300_000, timeoutMs: 360_000 }));
  await sleep(5_000);
  const saturated = await cpuWindow(lead, DISPATCH_WINDOW_MS);
  await Promise.allSettled([...holding, ...waits]);
  own.disable();
  return {
    machines: machinesBusy, runsWaiting: waitingRuns, busyRunsBegun: begun, idle, saturated,
    loadProcessLoopDelayMs: { p99: Math.round(own.percentile(99) / 1e6), max: Math.round(own.max / 1e6) }, log: await logSummary(since),
    busyOutcomes: tallyRuns(held, 1), waitingOutcomes: tallyRuns(waiting, 1),
  };
}

/** Runs of one short step, CHURN_WORKERS at once for CHURN_MS, so each machine serves many runs on its connection. */
async function churn(lead) {
  const runs = [];
  const until = Date.now() + CHURN_MS;
  await Promise.all(Array.from({ length: CHURN_WORKERS }, async (_, w) => {
    const key = await keyAt(lead, Math.floor(w / RUNS_PER_KEY));
    while (Date.now() < until) runs.push(await oneRun(key, 1, 10, {}));
  }));
  return { workers: CHURN_WORKERS, seconds: CHURN_MS / 1000, runs: runs.length, outcomes: tallyRuns(runs, 1) };
}

async function sweep() {
  result.sweep = { cap: SERVICE_MAX_CONNECTIONS, machineShare: MACHINE_SHARE, shortRequestReserve: SHORT_REQUEST_RESERVE, limitMiB: MEMORY_LIMIT_MIB, steps: [], dispatch: [] };
  const stopWatch = watchLeaders();
  try {
    await sweepCounts();
  } finally {
    const both = await stopWatch();
    result.sweep.leaderReads = both.reads;
    if (both.twice.length) failures.push(`two replicas said rpa_control_leader 1 at once, ${both.twice.length} time(s), first at ${both.twice[0]}`);
  }
}

/** Both replicas' rpa_control_leader every 2 s until the returned function is called: when both said 1 at once. */
function watchLeaders() {
  let on = true;
  const twice = [];
  let reads = 0;
  const done = (async () => {
    while (on) {
      const v = await Promise.all(REPLICAS.map((i) => metric(i, 'rpa_control_leader').catch(() => null)));
      reads++;
      if (v.every((x) => x === 1)) twice.push(new Date().toISOString());
      await sleep(2_000);
    }
  })();
  return async () => {
    on = false;
    await done;
    return { twice, reads };
  };
}

/** CPU over a stretch of the sweep: the returned function ends it. The leader's, the database's, this process's, the host's. */
function cpuSpan(lead) {
  const begin = (async () => ({ leader: await cpuUsec(lead), db: await cpuUsec(DB), host: hostTicks(), own: process.cpuUsage(), t: performance.now(), at: Date.now() }))();
  return async () => {
    const a = await begin;
    const [leader, db, host, own] = [await cpuUsec(lead), await cpuUsec(DB), hostTicks(), process.cpuUsage()];
    const wallUs = (performance.now() - a.t) * 1000;
    const cores = (x, y) => (x === null || y === null ? null : Math.round(((y - x) / wallUs) * 100) / 100);
    return {
      seconds: seconds(wallUs / 1000), leaderCpuCores: cores(a.leader, leader), databaseCpuCores: cores(a.db, db),
      loadProcessCpuCores: Math.round(((own.user + own.system - a.own.user - a.own.system) / wallUs) * 100) / 100,
      hostBusyShare: a.host && host ? Math.round(((host.busy - a.host.busy) / (host.all - a.host.all)) * 100) / 100 : null,
      log: await logSummary(a.at),
    };
  };
}

async function sweepCounts() {
  let lead;
  let startedAt;
  let passSince;
  /** Enrollment tokens of enrollmentTokenMaxUses uses each, made as grow needs them. */
  const tokens = [];
  let enrolled = 0;
  /**
   * Machines up to target connecting: the ones made before that are stopped start again, new ones are made and
   * enrolled; START_PER_SECOND start a second.
   */
  const grow = async (target) => {
    const again = machines.slice(0, target).filter((m) => m.stopped);
    const fresh = [];
    while (machines.length < target) {
      const m = makeMachine(`load-${String(machines.length + 1).padStart(5, '0')}`);
      machines.push(m);
      fresh.push(m);
    }
    while (tokens.length * CONTROL_LIMITS.enrollmentTokenMaxUses < enrolled + fresh.length) {
      const t = await adminWhileLeading(lead, 'token', '--pool', POOL, '--uses', String(CONTROL_LIMITS.enrollmentTokenMaxUses), '--hours', '3');
      mask(t.token);
      tokens.push(t.token);
    }
    const t = Date.now();
    await pool(fresh, ENROLL_AT_ONCE, async (m) => enroll(m, tokens[Math.floor(enrolled++ / CONTROL_LIMITS.enrollmentTokenMaxUses)]));
    const enrollSeconds = seconds(Date.now() - t);
    const starting = Date.now();
    const quarter = START_PER_SECOND / 4;
    const all = [...again, ...fresh];
    for (let i = 0; i < all.length; i += quarter) {
      for (const m of all.slice(i, i + quarter)) m.start(url);
      await sleep(250);
    }
    return { fresh, enrollSeconds, starting };
  };
  /** Null while the leader holds; else how it did not: its container stopped or started again, or it stopped leading. */
  const holds = async () => {
    const st = await stateOf(lead).catch(() => null);
    if (!st || !st.running || st.startedAt !== startedAt) return 'its container stopped or started again';
    return (await metric(lead, 'rpa_control_leader').catch(() => null)) === 0 ? 'it stopped leading' : null;
  };
  /** Waits until target machines are connected (300 s at most), then SETTLE_MS; null, or how the leader did not hold. */
  const settle = async (target) => {
    const deadline = Date.now() + 300_000;
    while (connectedNow() < target && Date.now() < deadline) {
      const h = await holds();
      if (h) return h;
      await sleep(2_000);
    }
    await sleep(SETTLE_MS);
    return holds();
  };
  const idleAt = async () => ({
    memory: await memoryOf(lead), countedByLeader: await metric(lead, 'rpa_control_machines_connected').catch(() => null), serviceConnections: await serviceConnections(lead),
  });
  /** How the leader did not hold: docker's events and both logs since the sweep began, and its last fatal lines. */
  const notHeld = async (how) => ({
    how, events: await controlEvents(passSince), logLines: await crashLines(lead), log: await logSummary(Date.parse(passSince)),
  });
  /** A count held: the machines connected now must be all of it. */
  const allThere = (target, when) => {
    const n = connectedNow();
    if (n < target) failures.push(`${target} machines: the leader held, but ${n} of ${target} machines were connected ${when}`);
  };

  const sw = result.sweep;
  sw.memoryLimit = await limitMemory(MEMORY_LIMIT_MIB);
  const found = await findLeader(60_000);
  if (typeof found !== 'number') throw new Error(`no single replica leads (leading: ${found})`);
  lead = found;
  await sleep(3_000);
  startedAt = (await stateOf(lead)).startedAt;
  passSince = new Date().toISOString();
  sw.leader = lead;
  sw.idle = await memoryOf(lead);
  say(`replica ${lead} leads, ${sw.idle.rss} MiB with no machine; cap ${SERVICE_MAX_CONNECTIONS}, machine share ${MACHINE_SHARE}, reserve ${SHORT_REQUEST_RESERVE}`);
  const dispatchCounts = DISPATCH.map(([m]) => m);
  const targets = [...new Set([...dispatchCounts, ...SWEEP])].sort((x, y) => x - y);
  let churned = dispatchCounts.length === 0;
  let how = null;
  for (const target of targets) {
    const step = { machines: target, measured: SWEEP.includes(target) };
    sw.steps.push(step);
    const span = cpuSpan(lead);
    const { enrollSeconds, starting } = await grow(target);
    how = await settle(target);
    Object.assign(step, { enrollSeconds, connectSeconds: seconds(Date.now() - starting - SETTLE_MS), connected: connectedNow(), connect: await span() });
    if (!how) {
      step.idle = await idleAt();
      allThere(target, 'after they connected');
    }
    // Many runs on each machine's connection, at the smallest dispatch count: the memory before and after.
    if (!how && !churned) {
      churned = true;
      step.churn = await churn(lead);
      await sleep(SETTLE_MS);
      step.afterChurn = await idleAt();
      step.churn.runsPerMachine = Math.round((step.churn.runs / target) * 10) / 10;
      how = await holds();
    }
    if (!how && dispatchCounts.includes(target)) {
      const [, w] = DISPATCH.find(([m]) => m === target);
      const d = await dispatchAt(lead, target, w);
      sw.dispatch.push(d);
      // A leader that stopped leading in the window: the sweep goes on with the replica that leads next.
      const h = await holds();
      if (h) {
        d.didNotHold = { how: h, nextLeader: await findLeader(60_000) };
        if (typeof d.didNotHold.nextLeader === 'number') {
          lead = d.didNotHold.nextLeader;
          startedAt = (await stateOf(lead)).startedAt;
          how = await settle(target);
        } else how = `${h}, and no single replica led next (${d.didNotHold.nextLeader})`;
      }
      say(`dispatch: ${target} machines busy, ${w} runs waiting: leader CPU ${d.saturated.cpuCores} cores (idle ${d.idle.cpuCores}), host ${d.saturated.hostBusyShare}${d.didNotHold ? `; the leader did not hold: ${d.didNotHold.how}` : ''}`);
    }
    if (!how && step.measured) {
      step.runs = await runsAt(lead);
      how = await holds();
      if (!how) allThere(target, 'after the runs');
    }
    if (how) step.didNotHold = await notHeld(how);
    say(`${target} machines: ${step.connected} connected; leader ${step.idle?.memory?.rss} MiB idle${step.runs ? `, ${step.runs.leaderRssPeakMiB} MiB with ${M} runs` : ''}; connect: leader ${step.connect.leaderCpuCores} cores, host ${step.connect.hostBusyShare}, load process ${step.connect.loadProcessCpuCores} cores${how ? `; DID NOT HOLD: ${how}` : ''}`);
    if (how) break;
  }
  if (!how && CAP_TEST) {
    sw.shareTest = await shareTest(lead, grow, holds);
    const h = await holds();
    if (h) sw.shareTest.didNotHold = await notHeld(h);
  }
  sw.fit = fit(sw.steps.filter((st) => st.measured), sw.idle, MEMORY_LIMIT_MIB);
  sw.audit = await diskOf('audit_outbox');
}

/** The end of a sweep, also when it failed: both logs since it began, steps run twice, the load process's own delay. */
async function sweepEnd() {
  if (result.sweep) result.sweep.log = await logSummary(sweepStartMs).catch((e) => ({ error: e.message.slice(0, 120) }));
  if (result.sweep) result.sweep.adminRetries = adminRetries;
  const twice = [...stepsRun].filter(([, counts]) => [...counts.values()].some((n) => n > 1)).map(([runId]) => runId);
  if (twice.length > 0) failures.push(`${twice.length} run(s) had a step run more than once: ${twice.slice(0, 5).join(', ')}`);
  result.client = { machineLegRefusals: sortedObject(legRefusals), loadProcessLoopDelayMs: { p99: Math.round(loop.percentile(99) / 1e6), max: Math.round(loop.max / 1e6) } };
}
const sweepStartMs = Date.now();

/**
 * What both replicas logged since a time (ms): each change of leadership as a line, lease renewals that failed and
 * every warning and error by count (refusals of a connection or request are left out: the table counts them apart).
 */
async function logSummary(sinceMs) {
  const leadership = [];
  const leaseFailures = new Map();
  const errors = new Map();
  const warnings = new Map();
  for (const i of REPLICAS) {
    for (const l of await logOf(i).catch(() => [])) {
      if (!(l.at >= sinceMs)) continue;
      if (l.msg === 'leading' || l.msg === 'stopped leading') leadership.push(`${l.time.slice(11, 23)} replica ${i} ${l.msg} (${l.reason ?? ''}${l.epoch !== undefined ? `, epoch ${l.epoch}` : ''})`);
      else if (l.msg === 'could not reach the leader row') tally(leaseFailures, `replica ${i}${l.leading ? ' (leading)' : ''}: ${l.error?.code ?? l.error?.message ?? 'error'}`);
      if (l.msg === 'upgrade refused' || l.msg === 'request') continue;
      if (l.level === 'error') tally(errors, `replica ${i}: ${l.msg}${l.error?.code ? ` (${l.error.code})` : ''}`);
      else if (l.level === 'warn') tally(warnings, `replica ${i}: ${l.msg}${l.error?.code ? ` (${l.error.code})` : ''}`);
    }
  }
  leadership.sort();
  return { leadership, leaseRenewalFailures: sortedObject(leaseFailures), errors: sortedObject(errors), warnings: sortedObject(warnings) };
}

/**
 * Both replicas' memory limit set to mib with no swap beside it (Docker otherwise leaves as much swap as memory, and a
 * Kubernetes limit has none), or, where the kernel does not limit swap, the memory alone; what was done.
 */
async function limitMemory(mib) {
  try {
    for (const i of REPLICAS) await docker('update', '--memory', `${mib}m`, '--memory-swap', `${mib}m`, replica(i));
    return `${mib} MiB, no swap`;
  } catch (e) {
    for (const i of REPLICAS) await docker('update', '--memory', `${mib}m`, replica(i));
    return `${mib} MiB, swap not limited (${e.message.slice(0, 100)})`;
  }
}

/** The last lines of a replica's output that tell why it stopped (V8's heap messages, fatal errors). */
async function crashLines(i) {
  try {
    const r = await execFileP('docker', ['logs', '--tail', '200', replica(i)], { maxBuffer: 64 << 20 });
    return (r.stdout + r.stderr).split('\n').filter((l) => /heap|FATAL|out of memory|Allocation failed/i.test(l)).slice(-5).map((l) => l.slice(0, 200));
  } catch {
    return [];
  }
}

/**
 * The machines' share of the cap: the machines grow to MACHINE_SHARE, then CAP_EXTRA more try past it. What the leader
 * holds, how the connects in the window were answered, whether a machine already connected lost its connection,
 * /healthz on both listeners and a run, with the extras trying and again after they left. /healthz on the service
 * listener not answering 200, or a run that does not open and finish, while the machines are at their share, fails
 * the sweep; not judged while the leader does not hold (that is reported as such).
 */
async function shareTest(lead, grow, holds) {
  const t = Date.now();
  await grow(MACHINE_SHARE);
  const deadline = Date.now() + 300_000;
  while (connectedNow() < MACHINE_SHARE && Date.now() < deadline) await sleep(2_000);
  await sleep(SETTLE_MS);
  const share = machines.slice(0, MACHINE_SHARE);
  const atShare = {
    machines: MACHINE_SHARE, connected: connectedNow(), connectSeconds: seconds(Date.now() - t - SETTLE_MS),
    serviceConnections: await serviceConnections(lead), countedByLeader: await metric(lead, 'rpa_control_machines_connected').catch(() => null), memory: await memoryOf(lead),
  };
  const refusalsBefore = new Map(legRefusals);
  const closesBefore = share.reduce((n, m) => n + m.closes, 0);
  const { fresh: extras } = await grow(machines.length + CAP_EXTRA);
  // Until the number connected stays put for 20 s (90 s at most); the extras go on trying meanwhile.
  const stillBy = Date.now() + 90_000;
  let last = -1;
  let still = Date.now();
  while (Date.now() < stillBy && Date.now() - still < 20_000) {
    const n = connectedNow();
    if (n !== last) {
      last = n;
      still = Date.now();
    }
    await sleep(1_000);
  }
  const answers = new Map();
  for (const [k, v] of legRefusals) if (v > (refusalsBefore.get(k) ?? 0)) answers.set(k, v - (refusalsBefore.get(k) ?? 0));
  /** /healthz on both listeners and a run of one step, judged: the service listener's 200 and the run are required. */
  const check = async (when) => {
    const run = await oneRun(await keyAt(lead, 0), 1, 10, {}, { waitMs: 30_000, timeoutMs: 45_000 });
    const c = {
      healthServiceListener: await health(lead, false), healthAdminListener: await health(lead, true),
      aRun: run.outcome === 'done' && exactlyOnce(run, 1) ? `opened in ${Math.round(run.openMs)} ms and finished` : `${run.outcome} after ${run.attempts ?? '?'} connects`,
    };
    const how = await holds();
    if (how) {
      c.notJudged = `the leader did not hold: ${how}`;
      return c;
    }
    if (!c.healthServiceListener.startsWith('healthy')) failures.push(`with the machines at their share (${MACHINE_SHARE}) ${when}, /healthz on the service listener did not answer 200 (${c.healthServiceListener}): the probes of the chart would take the leader out; the machines' share and the reserve for short requests are meant to prevent it`);
    if (!c.aRun.endsWith('finished')) failures.push(`with the machines at their share (${MACHINE_SHARE}) ${when}, a run did not open and finish (${c.aRun}): the share is meant to leave room for runs`);
    return c;
  };
  const withExtras = {
    connected: connectedNow(), shareConnected: share.filter((m) => m.connected).length, extras: extras.length, extrasConnected: extras.filter((m) => m.connected).length,
    serviceConnections: await serviceConnections(lead), countedByLeader: await metric(lead, 'rpa_control_machines_connected').catch(() => null), memory: await memoryOf(lead),
    answersInTheWindow: sortedObject(answers), shareMachinesThatLostTheirConnection: share.reduce((n, m) => n + m.closes, 0) - closesBefore,
    ...(await check('and the extras trying')),
  };
  for (const m of extras) m.close();
  await sleep(20_000);
  const afterExtras = {
    connected: connectedNow(), serviceConnections: await serviceConnections(lead), shareMachinesThatLostTheirConnection: share.reduce((n, m) => n + m.closes, 0) - closesBefore,
    ...(await check('after the extras left')),
  };
  say(`share: ${atShare.connected} of ${MACHINE_SHARE} connected; ${withExtras.extrasConnected} of ${extras.length} extras connected; service health ${withExtras.healthServiceListener}; a run: ${withExtras.aRun}`);
  return { cap: SERVICE_MAX_CONNECTIONS, share: MACHINE_SHARE, reserve: SHORT_REQUEST_RESERVE, atShare, withExtras, afterExtras };
}

/**
 * A straight line through the leader's resident memory against machines (none, then each count of the sweep, before
 * any run at that count; two counts at least): the memory a machine costs, the memory at the machines' share of the cap
 * idle and with runs in flight (the most the runs added at any count), and how many machines fit the limit by memory.
 */
function fit(steps, idle0, limitMiB) {
  if (!idle0) return null;
  const pts = [[0, idle0.rss], ...steps.filter((s) => s.idle?.memory?.rss != null).map((s) => [s.machines, s.idle.memory.rss])].filter(([, y]) => y != null);
  if (pts.length < 3) return null;
  const n = pts.length;
  const mx = pts.reduce((a, [x]) => a + x, 0) / n;
  const my = pts.reduce((a, [, y]) => a + y, 0) / n;
  const slope = pts.reduce((a, [x, y]) => a + (x - mx) * (y - my), 0) / pts.reduce((a, [x]) => a + (x - mx) ** 2, 0);
  const intercept = my - slope * mx;
  const runsExtra = Math.max(0, ...steps.filter((s) => s.runs?.leaderRssPeakMiB != null && s.idle?.memory?.rss != null).map((s) => s.runs.leaderRssPeakMiB - s.idle.memory.rss));
  const atShare = intercept + slope * MACHINE_SHARE;
  const r = (x) => Math.round(x);
  return {
    points: pts, kibPerMachine: Math.round(slope * 1024 * 10) / 10, interceptMiB: r(intercept), limitMiB, share: MACHINE_SHARE,
    atShareIdleMiB: r(atShare), atShareWithRunsMiB: r(atShare + runsExtra), runsAddedMiB: r(runsExtra),
    roomAtShareIdleMiB: r(limitMiB - atShare), roomAtShareWithRunsMiB: r(limitMiB - atShare - runsExtra),
    machinesThatFitIdle: slope > 0 ? r((limitMiB - intercept) / slope) : null, machinesThatFitWithRuns: slope > 0 ? r((limitMiB - intercept - runsExtra) / slope) : null,
  };
}

function sweepTable() {
  const r = result;
  const sw = r.sweep ?? {};
  const rows = [['Host; PostgreSQL', `${r.environment.cpus} CPUs, ${r.environment.memoryGiB} GiB${r.environment.commit ? `, commit ${r.environment.commit.slice(0, 8)}` : ''}; ${r.environment.postgres ?? 'unknown'}`]];
  const mem = (m) => (m ? `RSS ${m.rss} MiB (peak ${m.peak}), container ${m.cgroupCurrent} MiB of ${m.limit}, swap ${m.swapCurrent}` : '-');
  const counts = (o) => Object.entries(o ?? {}).map(([k, v]) => `${v} × ${k}`).join('; ') || 'none';
  const outcomes = (o) => Object.entries(o ?? {}).map(([k, v]) => `${v} ${k}`).join(', ');
  const cpu = (c) => (c ? `leader ${c.leaderCpuCores} cores, database ${c.databaseCpuCores}, load process ${c.loadProcessCpuCores}, host ${Math.round((c.hostBusyShare ?? 0) * 100)} % busy over ${c.seconds} s; lease renewals that failed: ${counts(c.log?.leaseRenewalFailures)}${c.log?.leadership?.length ? `; leadership: ${c.log.leadership.join(', ')}` : ''}` : '-');
  rows.push(['Service listener cap; machines\' share; reserve for short requests', `${fmtN(SERVICE_MAX_CONNECTIONS)}; ${fmtN(MACHINE_SHARE)}; ${SHORT_REQUEST_RESERVE} (as set for this stack, and derived from it)`]);
  rows.push(['Memory limit; leader with no machine', `${sw.memoryLimit ?? '-'}; replica ${sw.leader ?? '-'}, ${mem(sw.idle)}`]);
  for (const s of sw.steps ?? []) {
    const at = `${fmtN(s.machines)} machines`;
    rows.push([`${at}: enroll; connect; connected`, `${s.enrollSeconds} s; ${s.connectSeconds} s; ${fmtN(s.connected)} (leader counts ${s.idle?.countedByLeader ?? '-'}, ${s.idle?.serviceConnections ?? '-'} connections on its service port)`]);
    rows.push([`${at}: during the connect`, cpu(s.connect)]);
    if (s.idle) rows.push([`${at}: leader memory, idle`, mem(s.idle.memory)]);
    if (s.churn) rows.push([`${at}: after ${fmtN(s.churn.runs)} short runs (${s.churn.runsPerMachine} a machine)`, `${mem(s.afterChurn?.memory)}; outcomes ${outcomes(s.churn.outcomes)}`]);
    if (s.runs) rows.push([`${at}: ${s.runs.workers} runs at once for ${STEADY_S} s`, `${s.runs.runs} runs (${outcomes(s.runs.outcomes)}); open p50 ${s.runs.openMs.p50} ms, p99 ${s.runs.openMs.p99} ms; leader RSS ${s.runs.leaderRssPeakMiB} MiB at most; ${s.runs.serviceConnectionsPeak} connections at most`]);
    if (s.didNotHold) rows.push([`${at}: the leader DID NOT HOLD`, stoppedText(s.didNotHold)]);
  }
  for (const d of sw.dispatch ?? []) {
    rows.push([`Dispatch: ${fmtN(d.machines)} machines all busy, ${d.runsWaiting} runs waiting`, `leader CPU ${d.saturated.cpuCores} cores (${d.idle.cpuCores} with the machines idle and none waiting); runs waiting counted ${d.saturated.runsWaiting}; database ${d.saturated.databaseCpuCores} cores; host ${Math.round((d.saturated.hostBusyShare ?? 0) * 100)} % busy; RSS ${d.saturated.memory?.rss} MiB (peak ${d.saturated.memory?.peak}); ${d.busyRunsBegun} busy runs began; busy runs: ${outcomes(d.busyOutcomes)}; waiting runs: ${outcomes(d.waitingOutcomes)}; load process loop delay p99 ${d.loadProcessLoopDelayMs?.p99} ms, max ${d.loadProcessLoopDelayMs?.max} ms (${d.saturated.loadProcessLoopDelayMs?.max} ms in the window)${d.log?.leadership?.length ? `; leadership meanwhile: ${d.log.leadership.join(', ')}` : ''}${d.log && Object.keys(d.log.leaseRenewalFailures).length ? `; lease renewals that failed: ${counts(d.log.leaseRenewalFailures)}` : ''}${d.didNotHold ? `; THE LEADER DID NOT HOLD: ${d.didNotHold.how}, replica leading next: ${d.didNotHold.nextLeader}` : ''}`]);
  }
  const t = sw.shareTest;
  if (t) {
    const s = `the machines' share (${fmtN(t.share)} of ${fmtN(t.cap)})`;
    rows.push([`At ${s}`, `${fmtN(t.atShare.connected)} connected in ${t.atShare.connectSeconds} s (leader counts ${t.atShare.countedByLeader}, ${t.atShare.serviceConnections} connections on its service port); ${mem(t.atShare.memory)}`]);
    rows.push([`${t.withExtras.extras} machines more, past ${s}`, `${t.withExtras.extrasConnected} of them connected; ${fmtN(t.withExtras.connected)} machines connected, ${fmtN(t.withExtras.shareConnected)} of the share (leader counts ${t.withExtras.countedByLeader}, ${t.withExtras.serviceConnections} connections on its service port); machine connects answered in the window: ${counts(t.withExtras.answersInTheWindow)}; machines of the share that lost their connection: ${t.withExtras.shareMachinesThatLostTheirConnection}; ${mem(t.withExtras.memory)}`]);
    rows.push([`At ${s}, the extras trying`, `/healthz on the service listener ${t.withExtras.healthServiceListener}, on the admin listener ${t.withExtras.healthAdminListener}; a run ${t.withExtras.aRun}${t.withExtras.notJudged ? ` (not judged: ${t.withExtras.notJudged})` : ''}`]);
    rows.push([`At ${s}, after the extras left`, `${fmtN(t.afterExtras.connected)} machines connected, ${t.afterExtras.serviceConnections} connections on the service port; machines of the share that lost their connection: ${t.afterExtras.shareMachinesThatLostTheirConnection}; /healthz on the service listener ${t.afterExtras.healthServiceListener}, on the admin listener ${t.afterExtras.healthAdminListener}; a run ${t.afterExtras.aRun}${t.afterExtras.notJudged ? ` (not judged: ${t.afterExtras.notJudged})` : ''}`]);
    if (t.didNotHold) rows.push([`At ${s}: the leader DID NOT HOLD`, stoppedText(t.didNotHold)]);
  }
  const f = sw.fit;
  if (f) rows.push([`Memory against machines (a straight line through ${f.points.length} counts, none included)`, `${f.kibPerMachine} KiB a machine; machines that fit ${f.limitMiB} MiB by memory: ${fmtN(f.machinesThatFitIdle)} idle, ${fmtN(f.machinesThatFitWithRuns)} with ${M} runs, beside the machines' share of ${fmtN(f.share)}; at the share ${fmtN(f.atShareIdleMiB)} MiB idle, ${fmtN(f.atShareWithRunsMiB)} MiB with ${M} runs (room ${f.roomAtShareIdleMiB} MiB, ${f.roomAtShareWithRunsMiB} MiB)`]);
  if (sw.audit) rows.push(['Audit events stored (audit_outbox, indexes included)', `${fmtN(sw.audit.rows)} events, ${fmtN(sw.audit.bytes)} bytes, ${fmtN(sw.audit.bytesPerRow)} bytes an event`]);
  if (sw.log) {
    rows.push(['Leadership (both replicas, whole sweep)', sw.log.leadership?.join('; ') || (sw.log.error ? `not read: ${sw.log.error}` : 'none logged')]);
    rows.push(['Lease renewals that failed; errors logged', `${counts(sw.log.leaseRenewalFailures)}; ${counts(sw.log.errors)}`]);
    rows.push(['Warnings logged', counts(sw.log.warnings)]);
  }
  rows.push(['Leader reads of both replicas (/metrics, every 2 s)', `${fmtN(sw.leaderReads)}`]);
  if (sw.adminRetries?.sent) rows.push(['Admin commands sent again while no replica led', `${sw.adminRetries.sent} times; the longest took ${seconds(sw.adminRetries.longestMs)} s`]);
  rows.push(['Machine legs refused (whole test)', counts(r.client?.machineLegRefusals)]);
  rows.push(['Load generator event loop delay', `p99 ${r.client?.loadProcessLoopDelayMs?.p99} ms, max ${r.client?.loadProcessLoopDelayMs?.max} ms`]);
  rows.push(['Correctness', failures.length ? `FAILED: ${failures.join('; ')}` : `no step ran twice, never two leaders at once, every count the leader held had all its machines${t ? ", and at the machines' share /healthz answered 200 and a run opened and finished" : ''}`]);
  return ['| Measure | Result |', '|---|---|', ...rows.map(([k, v]) => `| ${k} | ${String(v).replaceAll('|', '/')} |`)].join('\n');
}
/** A stop of the leader as text: docker's events, whether its container lived on, the leadership lines, who led next. */
function stoppedText(st) {
  return [
    st.how ?? null,
    st.events?.length ? `docker: ${st.events.join(', ')}` : 'docker: no death, kill or start',
    st.logLines?.length ? st.logLines.join(' / ') : null,
    st.log?.leadership?.length ? `leadership: ${st.log.leadership.slice(-4).join(', ')}` : null,
    st.log?.leaseRenewalFailures && Object.keys(st.log.leaseRenewalFailures).length ? `lease renewals that failed: ${Object.entries(st.log.leaseRenewalFailures).map(([k, v]) => `${v} × ${k}`).join(', ')}` : null,
    st.nextLeader === undefined ? null : `replica leading next: ${st.nextLeader}`,
  ].filter(Boolean).join('; ');
}
const fmtN = (n) => (n === null || n === undefined ? '-' : Number(n).toLocaleString('en-US'));

function table() {
  if (SWEEP.length) return sweepTable();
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
  await (SWEEP.length ? sweep() : measure());
  if (SWEEP.length) await sweepEnd();
  result.failures = failures;
  status = failures.length ? 1 : 0;
} catch (e) {
  process.stderr.write(`control-load: the measurement failed: ${e.stack ?? e}\n`);
  if (SWEEP.length) await sweepEnd().catch(() => {});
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
