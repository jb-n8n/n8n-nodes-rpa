// The pool half of the scaling load test: n8n in queue mode with a pool of Windows machines of a fixed size, under a
// burst of desktop work (docker/test/load/scaling-load-pool.sh starts the stack and sets it up, then runs this on the
// runner). It measures what happens, and asserts nothing the guides say: the table shows it. The browser half is
// scaling-load.mjs; the sampling, the scaler and the reading of n8n's executions here are its own, for desktop runs.
//
// Fixed in every scenario: a pool of 2 machines that stays at 2. The machines are RPA Control's reference machine
// (images/control/protocol/fake-machine.mjs), run in this process as deploy/test/control-load.mjs runs them: each enrolls
// once with the script's token and keeps its key, connects to RPA Control's published port (its host name mapped to
// 127.0.0.1, as an /etc/hosts line would), and runs one run at a time; each of the bot's 10 steps takes a second on it,
// and each read answers with the machine's name. A machine switched off closes its connection as a machine that shuts
// down does, and connects again as before when it is switched on (no new enrollment). The bot is approved and signed,
// and run from An Approved Bot through RPA Control on the pool. A burst of SCALE_JOBS (60) webhook calls sent at once.
// n8n workers of 5 executions at once, two to start with.
//   P1. Direct, n8n at a fixed size: each call starts a workflow whose Run steps (the pattern's, with Wait for a Free
//       Machine 60 seconds: the default is 300) runs the bot on the pool. Two workers.
//   P2. Direct, n8n scales out: as P1, with the scaler below.
//   P3. Through RPA Queue, n8n at a fixed size: each call adds one item to a queue that feeds pool:<pool> with the
//       limit 2; the pattern queue-work-items (RPA Queue Trigger, Run steps with the pattern's own Wait for a Free
//       Machine of 30 seconds, Complete or Defer) works it. Two workers.
//   P4. Through RPA Queue, n8n scales out: as P3, with the scaler.
//   P6. As P3, with both machines switched off for the first OFF_S (60) seconds of the burst; RPA Queue does not follow
//       the pool's machines.
//   P5. As P6, with RPA Queue following the pool's machines: before it, RPA Queue and RPA Control are made again with
//       docker-compose.pool-follow.yml (docs/install/rpa-queue.md, section 8). It runs last, so that this is done once.
// The scaler stands in for an autoscaler of n8n's workers, as in scaling-load.mjs: when executions waited in Bull's wait
// list at two reads in a row, one more worker, at most one every 15 seconds, up to 6. The added workers are removed after
// the scenario.
//
// Every second or so, in parallel: n8n's queue figures (its metrics and the Bull lists), the workers, RPA Queue's items
// of the scenario (by status, their attempts and deferrals, how many were ever handed out or changed) and its
// rpa_queue_feeds_* metrics for the pool, RPA Control's pool (`control pools`: online, free, runs waiting and the
// longest wait), and the runs the machines hold. After each scenario: n8n's executions (when each was created, started
// and stopped, and what its Run steps put out: the data output, or the error output with its code and cause), the
// items, and every run the machines ran.
//
// A job's outcome is what Run steps put out, never the execution's status (Run steps has an error output, so a run
// refused busy still ends as a success in n8n): done when its data output names the machine that ran it, failed busy
// when its error output's cause is no_free_machine, failed otherwise for any other error. Through RPA Queue the item's
// status decides (done; review after too many deferrals is failed busy). Fails (exit 1) only when an invariant broke or
// the measurement could not be made: a job with no outcome, a machine with two runs at once or more runs on the pool at
// once than its machines, more items in progress than the limit, more jobs done than runs the machines finished or than
// 2 machines can run in the time, in P5 an item handed out, changed, or an attempt or deferral spent while no machine
// was on, counts that do not add up, a source that could not be read. Failed busy is a finding, not a failure. Writes
// scaling-load-pool.md (the table) and scaling-load-pool.json (every sample) to SCALE_OUT.
import { execFile } from 'node:child_process';
import dns from 'node:dns';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { FakeMachine, InProcessRunner } from '../../../images/control/protocol/fake-machine.mjs';
import { CONTROL_PATHS } from '../../../images/control/protocol/limits.mjs';
import { RESUME_FEATURE } from '../../../images/control/protocol/resumable.mjs';

const run = promisify(execFile);
const env = process.env;
const STATE = JSON.parse(readFileSync(env.SCALE_STATE, 'utf8'));
const OUT = env.SCALE_OUT;
const ROOT = env.SCALE_ROOT;
const PROJECT = env.SCALE_PROJECT;
const N8N = `http://127.0.0.1:${env.SCALE_N8N_PORT || '35678'}`;
const QUEUE = env.SCALE_QUEUE;
const POOL = env.SCALE_POOL;
const CONTROL_URL = env.SCALE_CONTROL_URL;
const CA = readFileSync(env.SCALE_CA_FILE, 'utf8');
const JOBS = Number(env.SCALE_JOBS || 60);
const MACHINES = 2;
const LIMIT = 2;
const STEP_MS = 1000;
const OFF_S = 60;
const WORKER_CONCURRENCY = 5;
const BASE_WORKERS = 2;
const MAX_WORKERS = 6;
const SAMPLE_MS = 1000;
const SCALER_STREAK = 2;
const SCALER_COOLDOWN_MS = 15_000;
const DEADLINE_MS = 15 * 60_000;
const QUIET_MS = 5 * 60_000;
const DEFAULT_WAIT_S = 300;
const FINISHED = ['success', 'error', 'crashed', 'canceled'];
const TERMINAL = ['done', 'failed', 'review'];
const FEEDS = `pool:${POOL}`;
const FOLLOW_FILE = join(ROOT, 'docker-compose.pool-follow.yml');

const ALL_SCENARIOS = [
  { id: 'P1', title: 'Direct, n8n at a fixed size', path: 'direct', scaler: false },
  { id: 'P2', title: 'Direct, n8n scales out', path: 'direct', scaler: true },
  { id: 'P3', title: 'RPA Queue, limit 2, n8n at a fixed size', path: 'queue', scaler: false },
  { id: 'P4', title: 'RPA Queue, limit 2, n8n scales out', path: 'queue', scaler: true },
  { id: 'P6', title: `RPA Queue, limit 2, machines off for the first ${OFF_S} s, pool not followed`, path: 'queue', scaler: false, off: true },
  { id: 'P5', title: `RPA Queue, limit 2, machines off for the first ${OFF_S} s, pool followed`, path: 'queue', scaler: false, off: true, follow: true },
];
const SCENARIOS = ALL_SCENARIOS.filter((s) => !env.SCALE_SCENARIOS || env.SCALE_SCENARIOS.split(',').includes(s.id));

for (const id of [STATE.direct?.id, STATE.add?.id, STATE.work?.id]) if (!/^[A-Za-z0-9]{1,32}$/.test(id ?? '')) throw new Error(`the state names no workflow id: ${JSON.stringify(STATE)}`);
if (!/^[A-Za-z0-9._-]{1,63}$/.test(QUEUE ?? '') || !/^[A-Za-z0-9._-]{1,63}$/.test(POOL ?? '')) throw new Error('SCALE_QUEUE or SCALE_POOL is not a name');
const CONTROL = new URL(CONTROL_URL);
if (CONTROL.protocol !== 'https:') throw new Error('SCALE_CONTROL_URL must be https://');

let following = false;
const composeArgs = () => ['compose', '--project-directory', ROOT, '-f', join(ROOT, 'docker-compose.yml'), '-f', join(ROOT, 'docker-compose.queue.yml'),
  '-f', env.SCALE_COMPOSE_FILE, ...(following ? ['-f', FOLLOW_FILE] : []), '--env-file', env.SCALE_ENV_FILE, '-p', PROJECT, '--profile', 'control'];
const docker = async (args, timeout = 20_000) => (await run('docker', args, { maxBuffer: 256 << 20, timeout })).stdout;
const compose = (args, timeout = 180_000) => docker([...composeArgs(), ...args], timeout);
const log = (line) => console.log(`scaling: ${line}`);
const secs = (ms) => (Number.isFinite(ms) ? Math.round(ms / 100) / 10 : null);

const ids = {};
async function containerOf(service) {
  const id = (await compose(['ps', '-q', service])).trim().split('\n')[0];
  if (!id) throw new Error(`the stack runs no ${service}`);
  return id;
}
async function refreshIds() {
  for (const [key, service] of [['postgres', 'postgres'], ['redis', 'redis'], ['queue', 'rpa-queue'], ['queueDb', 'rpa-queue-db'], ['control', 'control']]) ids[key] = await containerOf(service);
}

// --- the machines ---------------------------------------------------------------------------------------------------

// RPA Control's host name stands for its published port on this runner (docker-compose.queue.yml: 127.0.0.1).
const realLookup = dns.lookup;
dns.lookup = (name, options, callback) => realLookup(name === CONTROL.hostname ? '127.0.0.1' : name, options, callback);

/** Every run a machine held, in order: { machine, runId, begin, end, steps } (times: Date.now()). */
const machineRuns = [];
const NO_RUN = -32008;
const automationId = (target) => target?.path?.at(-1)?.automationId;
const WINDOW = { title: 'RPA scaling load test', exe: 'Notepad.exe' };

/** One machine of the pool: the reference machine with the reference runner, whose read steps take STEP_MS each. */
function makeMachine(name) {
  let current;
  const needRun = (p, r) => {
    if (!r.run || p.runId !== r.run.runId) throw InProcessRunner.error(NO_RUN, 'no_run', 'no_run: no active run with this runId');
  };
  const runner = new InProcessRunner({
    methods: {
      'app.launch': (p, r) => { needRun(p, r); return { pid: 4242 }; },
      resolve: (p, r) => { needRun(p, r); return { candidate: 0 }; },
      act: async (p, r) => {
        needRun(p, r);
        if (current) current.steps += 1;
        if (String(automationId(p.target) ?? '').startsWith('long-')) await sleep(STEP_MS);
        return p.action === 'read' ? { text: name } : {};
      },
      isVisible: (p, r) => { needRun(p, r); return { visible: true }; },
      snapshot: (p, r) => { needRun(p, r); return { window: WINDOW, nodes: [] }; },
      windows: (p, r) => { needRun(p, r); return { windows: [{ ...WINDOW, automationId: '', className: 'Notepad', foreground: true }] }; },
    },
  });
  const machine = new FakeMachine({ runner, tls: { ca: CA }, maxStartDelayMs: 0, features: [RESUME_FEATURE], frames: true });
  const heartbeatSoon = runner.onChange;
  runner.onChange = () => {
    if (runner.run && !current) {
      current = { machine: name, runId: runner.run.runId, begin: Date.now(), end: null, steps: 0 };
      machineRuns.push(current);
    } else if (!runner.run && current) {
      current.end = Date.now();
      current = undefined;
    }
    heartbeatSoon?.();
  };
  machine.on('parked', (p) => log(`${name} parked: ${p.code}`));
  return { name, machine, runner, busy: () => runner.run !== undefined };
}
const machines = [makeMachine('scaling-machine-1'), makeMachine('scaling-machine-2')];
const busyNow = () => machines.filter((m) => m.busy()).length;

/** POST /v1/enroll once: { status, text }. */
function enrollOnce(body) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(CONTROL_PATHS.enroll, CONTROL_URL), {
      method: 'POST', ca: CA, agent: false, timeout: 15_000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 15 s')));
    req.on('error', reject);
    req.end(body);
  });
}
async function enrollMachines() {
  const token = readFileSync(env.SCALE_TOKEN_FILE, 'utf8').trim();
  for (const m of machines) {
    const r = await enrollOnce(m.machine.enrollBody({ baseUrl: CONTROL_URL, token, name: m.name }));
    if (r.status !== 200) throw new Error(`${m.name} could not enroll: HTTP ${r.status} ${r.text.slice(0, 200)}`);
    const answer = JSON.parse(r.text);
    if (answer.name !== m.name || answer.status !== 'active' || typeof answer.machineId !== 'string') throw new Error(`${m.name} enrolled as ${answer.name}, ${answer.status}`);
    m.machine.machineId = answer.machineId;
    log(`${m.name} enrolled in pool ${answer.pool}`);
  }
}
const machinesOn = () => { for (const m of machines) m.machine.start(CONTROL_URL); };
const machinesOff = () => { for (const m of machines) m.machine.close(); };

// --- reading the sources -------------------------------------------------------------------------------------------

async function psql(container, user, db, sql) {
  return (await docker(['exec', container, 'psql', '-U', user, '-d', db, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql], 60_000)).trim();
}
const n8nSql = (sql) => psql(ids.postgres, 'n8n', 'n8n', sql);
const queueSql = (sql) => psql(ids.queueDb, 'rpa_queue', 'rpa_queue', sql);

/** The value of a Prometheus series with these labels (a subset), or undefined. */
function prom(text, name, labels = {}) {
  if (typeof text !== 'string') return undefined;
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z_:][\w:]*)(?:\{([^}]*)\})?\s+(\S+)/.exec(line);
    if (!m || m[1] !== name) continue;
    const have = Object.fromEntries([...(m[2] ?? '').matchAll(/(\w+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
    if (Object.entries(labels).every(([k, v]) => have[k] === v)) return Number(m[3]);
  }
  return undefined;
}
async function text(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}
async function bullLengths() {
  const out = await docker(['exec', ids.redis, 'sh', '-c', 'redis-cli llen bull:jobs:wait; redis-cli llen bull:jobs:active'], 10_000);
  const [wait, active] = out.trim().split(/\s+/).map(Number);
  if (!Number.isFinite(wait) || !Number.isFinite(active)) throw new Error(`redis-cli answered ${out.slice(0, 100)}`);
  return { wait, active };
}
/**
 * The queue's items (of one scenario, by its reference prefix, or all): how many in each status, their attempts and
 * deferrals, how many were ever handed out (a claim sets the lock token, which stays after the item is completed) and how
 * many changed since they were added.
 */
async function itemCounts(prefix) {
  const where = `queue = '${QUEUE}'${prefix ? ` AND reference LIKE '${prefix}-%'` : ''}`;
  const out = await queueSql(`SELECT status, count(*), coalesce(sum(attempts), 0), coalesce(sum(deferrals), 0), count(*) FILTER (WHERE lock_token IS NOT NULL), count(*) FILTER (WHERE updated_at > created_at) FROM items WHERE ${where} GROUP BY status`);
  const counts = { new: 0, deferred: 0, in_progress: 0, review: 0, done: 0, failed: 0, attempts: 0, deferrals: 0, handedOut: 0, changed: 0, all: 0 };
  for (const line of out.split('\n').filter(Boolean)) {
    const [status, n, attempts, deferrals, handedOut, changed] = line.split('|');
    counts[status] = Number(n);
    counts.all += Number(n);
    counts.attempts += Number(attempts);
    counts.deferrals += Number(deferrals);
    counts.handedOut += Number(handedOut);
    counts.changed += Number(changed);
  }
  return counts;
}
// With the metrics token from the file RPA_QUEUE_METRICS_TOKEN_FILE names (scaling-load.compose.yml), in the container.
const FEEDS_JS = "const { readFileSync } = await import('node:fs'); const token = readFileSync(process.env.RPA_QUEUE_METRICS_TOKEN_FILE, 'utf8').split('\\n')[0]; const r = await fetch('http://127.0.0.1:8081/metrics', { headers: { authorization: `Bearer ${token}` } }); process.stdout.write(await r.text());";
async function feedsMetrics() {
  const t = await docker(['exec', ids.queue, 'node', '--input-type=module', '-e', FEEDS_JS], 15_000);
  const labels = { feeds: FEEDS };
  return {
    limit: prom(t, 'rpa_queue_feeds_limit', labels) ?? null, inProgress: prom(t, 'rpa_queue_feeds_in_progress', labels) ?? null,
    demand: prom(t, 'rpa_queue_feeds_demand', labels) ?? null, mayRun: prom(t, 'rpa_queue_feeds_may_run', labels) ?? null,
    readUp: prom(t, 'rpa_queue_feeds_read_up', labels) ?? null,
  };
}
/** RPA Control's pool, as `control pools` shows it (the admin command line in its container). */
async function poolRow() {
  const out = await docker(['exec', ids.control, '/opt/rpa-control/entrypoint.sh', 'control', 'pools', '--json'], 20_000);
  const body = JSON.parse(out);
  const rows = Array.isArray(body) ? body : body.pools ?? [];
  const row = rows.find((r) => String(r.pool).toLowerCase() === POOL.toLowerCase());
  return { active: row?.active ?? 0, online: row?.online ?? 0, free: row?.free ?? 0, runsWaiting: row?.runsWaiting ?? 0, longestWaitMs: row?.longestWaitMs ?? null };
}
async function workerCounts() {
  const out = await docker(['ps', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--format', '{{.Label "com.docker.compose.service"}}\t{{.State}}\t{{.Status}}']);
  const rows = out.split('\n').filter(Boolean).map((l) => l.split('\t')).filter(([svc]) => /^n8n-worker/.test(svc));
  return { running: rows.filter(([, state]) => state === 'running').length, healthy: rows.filter(([, state, status]) => state === 'running' && /\(healthy\)/.test(status)).length };
}

const sourceErrors = {};
async function settled(name, p) {
  try {
    return await p;
  } catch (e) {
    sourceErrors[name] = (sourceErrors[name] ?? 0) + 1;
    if (sourceErrors[name] <= 3) console.error(`scaling: could not read ${name}: ${String(e.message).slice(0, 300)}`);
    return null;
  }
}
/** One sample of every source, read at once. t: seconds since t0; at and doneAt: when it began and ended (Date.now()). */
async function sample(t0, prefix) {
  const at = Date.now();
  const busyAtStart = busyNow();
  const [n8nText, bull, items, workers, feeds, pool] = await Promise.all([
    settled('n8n metrics', text(`${N8N}/metrics`)),
    settled('Bull lists', bullLengths()),
    settled('RPA Queue items', itemCounts(prefix)),
    settled('workers', workerCounts()),
    settled('RPA Queue metrics', feedsMetrics()),
    settled("RPA Control's pool", poolRow()),
  ]);
  return {
    t: Math.round((at - t0) / 100) / 10, at, doneAt: Date.now(),
    n8nWaiting: prom(n8nText, 'n8n_scaling_mode_queue_jobs_waiting') ?? null,
    n8nActive: prom(n8nText, 'n8n_scaling_mode_queue_jobs_active') ?? null,
    bullWait: bull?.wait ?? null, bullActive: bull?.active ?? null,
    workers: workers?.running ?? null, workersHealthy: workers?.healthy ?? null,
    machinesBusy: Math.max(busyAtStart, busyNow()),
    items, feeds, pool,
  };
}

// --- n8n's executions -----------------------------------------------------------------------------------------------

/** n8n stores run data in the `flatted` format: an array whose first entry is the root and whose strings are indexes. */
function unflatten(list) {
  const made = new Map();
  const get = (i) => {
    const v = list[i];
    if (v === null || typeof v !== 'object') return v;
    if (made.has(i)) return made.get(i);
    const copy = Array.isArray(v) ? [] : {};
    made.set(i, copy);
    for (const [k, x] of Object.entries(v)) copy[k] = typeof x === 'string' ? get(Number(x)) : x;
    return copy;
  };
  return get(0);
}
function runData(textData) {
  if (typeof textData !== 'string') return null;
  try {
    const v = JSON.parse(textData);
    return Array.isArray(v) ? unflatten(v) : v;
  } catch {
    return null;
  }
}
const iso = (v) => (v ? Date.parse(/[zZ]|[+-]\d\d(:?\d\d)?$/.test(v) ? v : `${v}Z`) : null);
const since = (t0) => `to_timestamp(${(t0 - 2000) / 1000})`;

async function finishedCount(workflowId, t0) {
  const out = await n8nSql(`SELECT count(*) FILTER (WHERE status IN (${FINISHED.map((s) => `'${s}'`).join(', ')})), count(*) FROM execution_entity WHERE "workflowId" = '${workflowId}' AND "createdAt" >= ${since(t0)}`);
  const [finished, all] = out.split('|').map(Number);
  return { finished, all };
}
/**
 * The executions of a workflow since t0: times, status, and what its Run steps put out. `run`: ran (the data output,
 * naming the machine whose runner answered the read), busy (the error output, cause no_free_machine), error (the error
 * output otherwise, or an execution that stopped in or before Run steps), none (Run steps did not run).
 */
async function executions(workflowId, t0) {
  const out = await n8nSql(`SELECT coalesce(json_agg(t ORDER BY t.id), '[]') FROM (SELECT e.id, e.status, e."createdAt" AS created, e."startedAt" AS started, e."stoppedAt" AS stopped, d.data FROM execution_entity e LEFT JOIN execution_data d ON d."executionId" = e.id WHERE e."workflowId" = '${workflowId}' AND e."createdAt" >= ${since(t0)}) t`);
  return JSON.parse(out).map((e) => {
    const data = runData(e.data);
    const step = data?.resultData?.runData?.['Run steps']?.[0];
    const ok = step?.data?.main?.[0]?.[0]?.json;
    const failed = step?.data?.main?.[1]?.[0]?.json;
    let outcome = 'none';
    let message = '';
    if (failed) {
      outcome = failed.details?.cause === 'no_free_machine' ? 'busy' : 'error';
      message = `${failed.details?.code ?? '-'}${failed.details?.controlError ? `/${failed.details.controlError}` : ''}: ${failed.error ?? ''}`;
    } else if (ok) {
      const named = typeof ok.machine === 'string' && ok.values?.machine === ok.machine;
      outcome = named ? 'ran' : 'error';
      if (!named) message = `the data output names no machine that ran it (machine ${JSON.stringify(ok.machine)}, read ${JSON.stringify(ok.values?.machine)})`;
    } else if (step?.error || data?.resultData?.error) {
      outcome = 'error';
      message = step?.error?.message ?? data?.resultData?.error?.message ?? '';
    }
    return {
      id: e.id, status: e.status, created: iso(e.created), started: iso(e.started), stopped: iso(e.stopped),
      hasData: data !== null, outcome, machine: ok?.machine ?? null, message: String(message).slice(0, 200), runStepsMs: step?.executionTime ?? null,
    };
  });
}

// --- the scaler (as scaling-load.mjs) --------------------------------------------------------------------------------

class Scaler {
  constructor(t0) { this.t0 = t0; this.extra = 0; this.streak = 0; this.lastAdd = -Infinity; this.pending = null; this.events = []; }
  onSample(s) {
    this.streak = (s.bullWait ?? 0) > 0 ? this.streak + 1 : 0;
    if (this.pending || this.streak < SCALER_STREAK || BASE_WORKERS + this.extra >= MAX_WORKERS || Date.now() - this.lastAdd < SCALER_COOLDOWN_MS) return;
    this.extra += 1;
    this.lastAdd = Date.now();
    const event = { t: s.t, workers: BASE_WORKERS + this.extra, bullWait: s.bullWait };
    this.events.push(event);
    log(`scaler: ${s.bullWait} executions wait in Bull at ${s.t} s: worker ${event.workers} added`);
    this.pending = compose(['--profile', 'scaler', 'up', '-d', '--no-deps', '--no-recreate', '--no-build', '--scale', `n8n-worker=${this.extra}`, 'n8n-worker'])
      .then(() => { event.startedT = Math.round((Date.now() - this.t0) / 100) / 10; })
      .catch((e) => { event.error = String(e.stderr || e.message).slice(-300); console.error(`scaling: the scaler could not add a worker: ${event.error}`); })
      .finally(() => { this.pending = null; });
  }
  async reset() {
    await this.pending;
    if (this.extra > 0) await compose(['--profile', 'scaler', 'rm', '-s', '-f', 'n8n-worker']);
    this.extra = 0;
  }
}

// --- one scenario ---------------------------------------------------------------------------------------------------

async function post(path, body) {
  try {
    const res = await fetch(`${N8N}/webhook/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    await res.text();
    return res.status;
  } catch (e) {
    return `error ${e.cause?.code ?? e.name}`;
  }
}
/** A first call, sent again while n8n has not registered the published webhook yet (404). */
async function postRegistered(path, body) {
  const until = Date.now() + 120_000;
  for (;;) {
    const status = await post(path, body);
    if (status !== 404 || Date.now() > until) return status;
    await sleep(2000);
  }
}
async function until(what, ms, check, every = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await check();
    if (r) return r;
    if (Date.now() > end) throw new Error(`${what}: not within ${Math.round(ms / 1000)} s`);
    await sleep(every);
  }
}
async function quiet() {
  return until('the stack did not get quiet (no execution in Bull, no run on a machine or waiting for one, no item to do)', QUIET_MS, async () => {
    const s = await sample(Date.now());
    const items = s.items ?? {};
    return s.bullWait === 0 && s.bullActive === 0 && busyNow() === 0 && s.pool?.runsWaiting === 0
      && (items.new ?? 0) + (items.deferred ?? 0) + (items.in_progress ?? 0) === 0 ? s : null;
  });
}
const online = (n, ms = 120_000) => until(`RPA Control lists ${n} of the pool's machines online`, ms, async () => ((await settled("RPA Control's pool", poolRow()))?.online === n ? true : null), 1000);

const median = (xs) => {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const max = (xs) => {
  const v = xs.filter((x) => Number.isFinite(x));
  return v.length ? Math.max(...v) : null;
};
const elapsed = (at, t0) => (Number.isFinite(at) ? at - t0 : null);
/** The most runs held at once (a sweep over begin and end), in all and on any one machine. */
function overlap(list) {
  const events = list.flatMap((r) => [[r.begin, 1, r.machine], [r.end ?? Infinity, -1, r.machine]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0;
  let most = 0;
  const per = {};
  let perMost = 0;
  for (const [, d, m] of events) {
    now += d;
    per[m] = (per[m] ?? 0) + d;
    most = Math.max(most, now);
    perMost = Math.max(perMost, per[m]);
  }
  return { most, perMachine: perMost };
}
/** When a series of samples changed its value: "v from t s", for the table. */
function changes(samples, of) {
  const out = [];
  for (const s of samples) {
    const v = of(s);
    if (v === null || v === undefined) continue;
    if (!out.length || out.at(-1).v !== v) out.push({ t: s.t, v });
  }
  return out;
}

async function itemsOf(prefix) {
  const out = await queueSql(`SELECT coalesce(json_agg(json_build_object('ref', reference, 'status', status, 'outcome', to_jsonb(i)->'outcome', 'deferrals', deferrals, 'attempts', attempts, 'created', created_at, 'updated', updated_at, 'error', left(error, 160)) ORDER BY id), '[]') FROM items i WHERE queue = '${QUEUE}' AND reference LIKE '${prefix}-%'`);
  return JSON.parse(out).map((i) => ({ ...i, created: iso(i.created), updated: iso(i.updated) }));
}

/** RPA Queue and RPA Control made again with docker-compose.pool-follow.yml (docs/install/rpa-queue.md, section 8, step 4). */
async function followPool() {
  following = true;
  await compose(['up', '-d', '--no-build', '--no-deps', 'rpa-queue', 'control'], 300_000);
  await until('RPA Queue and RPA Control are healthy again', 180_000, async () => {
    for (const svc of ['rpa-queue', 'control']) {
      const id = await containerOf(svc);
      if ((await docker(['inspect', '-f', '{{.State.Health.Status}}', id])).trim() !== 'healthy') return null;
    }
    return true;
  });
  await refreshIds();
  // The machines connect again by themselves, after their backoff.
  await online(MACHINES, 180_000);
  const f = await until('RPA Queue follows the pool: rpa_queue_feeds_read_up 1 and may run 2 with both machines on', 90_000, async () => {
    const m = await settled('RPA Queue metrics', feedsMetrics());
    return m?.readUp === 1 && m?.mayRun === MACHINES ? m : null;
  });
  log(`RPA Queue follows pool ${POOL}: read up ${f.readUp}, may run ${f.mayRun} of the limit ${f.limit}`);
}

async function scenario(sc) {
  log(`--- ${sc.id}. ${sc.title}`);
  const problems = [];
  await quiet();
  let offAt = null;
  let onAt = null;
  let beforeBurst = null;
  if (sc.off) {
    machinesOff();
    offAt = Date.now();
    await online(0);
    if (sc.follow) {
      beforeBurst = await until('RPA Queue sees the machines off: rpa_queue_feeds_may_run 0', 60_000, async () => {
        const m = await settled('RPA Queue metrics', feedsMetrics());
        return m?.mayRun === 0 ? m : null;
      }, 1000);
    }
    log(`both machines off: RPA Control lists none online after ${secs(Date.now() - offAt)} s${beforeBurst ? `; RPA Queue may run ${beforeBurst.mayRun}, read up ${beforeBurst.readUp}` : ''}`);
  }
  const samples = [];
  const t0 = Date.now();
  const scaler = sc.scaler ? new Scaler(t0) : null;
  let stop = false;
  const sampler = (async () => {
    while (!stop) {
      const started = Date.now();
      const s = await sample(t0, sc.path === 'queue' ? sc.id : undefined);
      samples.push(s);
      scaler?.onSample(s);
      await sleep(Math.max(0, SAMPLE_MS - (Date.now() - started)));
    }
  })();
  const backOn = sc.off ? sleep(OFF_S * 1000).then(() => { onAt = Date.now(); machinesOn(); log(`both machines switched on at ${secs(onAt - t0)} s`); }) : Promise.resolve();

  // The burst: every call at once.
  const path = sc.path === 'direct' ? STATE.direct.path : STATE.add.path;
  const answers = await Promise.all(Array.from({ length: JOBS }, (_, i) => post(path, { job: i, ref: `${sc.id}-${String(i).padStart(2, '0')}` })));
  const burstMs = Date.now() - t0;
  const notAnswered = answers.filter((a) => a !== 200);
  if (notAnswered.length) problems.push(`${notAnswered.length} of ${JOBS} webhook calls were not answered 200: ${[...new Set(notAnswered)].join(', ')}`);
  log(`${JOBS} calls sent in ${secs(burstMs)} s`);

  let timedOut = false;
  try {
    await backOn;
    await until('every job has an outcome', DEADLINE_MS, async () => {
      if (sc.path === 'direct') return (await finishedCount(STATE.direct.id, t0)).finished >= JOBS;
      const items = await itemsOf(sc.id);
      return items.length >= JOBS && items.every((i) => TERMINAL.includes(i.status));
    });
  } catch (e) {
    timedOut = true;
    problems.push(e.message);
  }
  stop = true;
  await sampler;
  const end = Date.now();
  const scalerEvents = scaler?.events ?? [];
  await scaler?.reset();

  // Outcomes: what Run steps put out (started directly), the item's status (through RPA Queue).
  const outcome = { done: 0, busy: 0, failedOther: 0, lost: 0 };
  const reasons = {};
  const why = (text) => { reasons[text] = (reasons[text] ?? 0) + 1; };
  let firstToLastMs = null;
  let botExecutions;
  let queue = null;
  if (sc.path === 'direct') {
    botExecutions = await executions(STATE.direct.id, t0);
    for (const e of botExecutions) {
      if (!FINISHED.includes(e.status)) outcome.lost += 1;
      else if (e.outcome === 'busy') outcome.busy += 1;
      else if (e.outcome === 'ran') outcome.done += 1;
      else {
        outcome.failedOther += 1;
        why(e.hasData ? e.message || `${e.status}, Run steps put out nothing` : `${e.status}, no run data`);
      }
    }
    if (botExecutions.length > JOBS) problems.push(`${botExecutions.length} executions for ${JOBS} calls`);
    outcome.lost += Math.max(0, JOBS - botExecutions.length);
    firstToLastMs = elapsed(max(botExecutions.map((e) => e.stopped)), t0);
  } else {
    const items = await itemsOf(sc.id);
    for (const i of items) {
      if (i.status === 'done') outcome.done += 1;
      else if (i.status === 'review' && i.outcome === 'deferred') outcome.busy += 1;
      else if (TERMINAL.includes(i.status)) {
        outcome.failedOther += 1;
        why(`${i.status}${i.error ? `: ${i.error}` : ''}`);
      } else outcome.lost += 1;
    }
    if (items.length > JOBS) problems.push(`${items.length} items for ${JOBS} calls`);
    outcome.lost += Math.max(0, JOBS - items.length);
    firstToLastMs = elapsed(max(items.filter((i) => TERMINAL.includes(i.status)).map((i) => i.updated)), t0);
    botExecutions = await executions(STATE.work.id, t0);
    const adds = await executions(STATE.add.id, t0);
    queue = {
      limit: LIMIT,
      deferrals: items.reduce((n, i) => n + (i.deferrals ?? 0), 0),
      itemsDeferredAtLeastOnce: items.filter((i) => (i.deferrals ?? 0) > 0).length,
      runs: botExecutions.length,
      runsRan: botExecutions.filter((e) => e.outcome === 'ran').length,
      runsRefusedBusy: botExecutions.filter((e) => e.outcome === 'busy').length,
      runsFailedOtherwise: botExecutions.filter((e) => e.outcome === 'error' || (FINISHED.includes(e.status) && e.status !== 'success')).length,
      addExecutions: adds.length,
      addFailed: adds.filter((e) => e.status !== 'success').length,
      inProgressMax: max(samples.map((s) => s.items?.in_progress)),
      readyMax: max(samples.map((s) => s.items?.new)),
      feedsLimitSeen: [...new Set(samples.map((s) => s.feeds?.limit).filter((x) => x !== null && x !== undefined))],
      feedsInProgressMax: max(samples.map((s) => s.feeds?.inProgress)),
      feedsDemandMax: max(samples.map((s) => s.feeds?.demand)),
      mayRun: changes(samples, (s) => s.feeds?.mayRun),
      readUp: changes(samples, (s) => s.feeds?.readUp),
    };
    for (const e of botExecutions) if (e.outcome === 'error') why(`a run of the pattern: ${e.message || e.status}`);
  }
  const total = outcome.done + outcome.busy + outcome.failedOther + outcome.lost;
  if (total !== JOBS) problems.push(`the outcomes add up to ${total}, not ${JOBS}`);
  if (outcome.lost) problems.push(`${outcome.lost} of ${JOBS} jobs have no outcome`);

  // What the machines ran in the scenario's time.
  const window = machineRuns.filter((r) => r.begin >= t0 - 1000 && r.begin <= end);
  const finishedRuns = window.filter((r) => r.end !== null);
  const fullRuns = finishedRuns.filter((r) => r.steps >= STATE.steps);
  const held = overlap(window);
  if (held.perMachine > 1) problems.push(`a machine held ${held.perMachine} runs at once`);
  if (held.most > MACHINES) problems.push(`${held.most} runs on the pool at once, more than its ${MACHINES} machines`);
  if (outcome.done > fullRuns.length) problems.push(`${outcome.done} jobs counted as done, but the machines ran the bot to its end ${fullRuns.length} times`);
  const shortest = fullRuns.length ? Math.min(...fullRuns.map((r) => r.end - r.begin)) : null;
  if (shortest !== null && firstToLastMs !== null && outcome.done * shortest > MACHINES * firstToLastMs * 1.05) {
    problems.push(`${outcome.done} jobs counted as done in ${secs(firstToLastMs)} s, more than ${MACHINES} machines can run at ${secs(shortest)} s each`);
  }

  // What was sampled.
  const metricsSource = samples.some((s) => s.n8nWaiting !== null) ? 'metrics' : 'bull';
  const waitingOf = (s) => (metricsSource === 'metrics' ? s.n8nWaiting : s.bullWait);
  const activeOf = (s) => (metricsSource === 'metrics' ? s.n8nActive : s.bullActive);
  if (samples.length < 10) problems.push(`only ${samples.length} samples`);
  for (const [name, read] of [['the Bull lists', (s) => s.bullWait], ['the workers', (s) => s.workers], ["RPA Control's pool", (s) => s.pool], ["RPA Queue's metrics", (s) => s.feeds], ["RPA Queue's items", (s) => s.items]]) {
    const n = samples.filter((s) => read(s) !== null && read(s) !== undefined).length;
    if (n < samples.length * 0.8) problems.push(`${name} read in ${n} of ${samples.length} samples`);
  }
  const controlBusyMax = max(samples.map((s) => (s.pool ? s.pool.online - s.pool.free : null)));
  if (controlBusyMax > MACHINES) problems.push(`RPA Control showed ${controlBusyMax} of the pool's machines not free, more than its ${MACHINES}`);
  if (queue) {
    if (!queue.feedsLimitSeen.length) problems.push("RPA Queue's rpa_queue_feeds_limit could not be read");
    else if (queue.feedsLimitSeen.some((l) => l !== LIMIT)) problems.push(`RPA Queue's limit read ${queue.feedsLimitSeen.join(', ')}, not ${LIMIT}`);
    if (queue.inProgressMax > LIMIT) problems.push(`${queue.inProgressMax} items in progress, more than the limit ${LIMIT}`);
    if (queue.feedsInProgressMax > LIMIT) problems.push(`rpa_queue_feeds_in_progress read ${queue.feedsInProgressMax}, more than the limit ${LIMIT}`);
    if (queue.addFailed) problems.push(`${queue.addFailed} of the executions that add an item failed`);
  }
  if (botExecutions.some((e) => FINISHED.includes(e.status) && e.status !== 'success' && !e.hasData)) problems.push('an execution that failed has no run data in n8n\'s database: its cause could not be read');

  // Machines off: what happened while none was on (the samples that ended before they were switched on).
  let off = null;
  if (sc.off) {
    const offSamples = samples.filter((s) => onAt === null || s.doneAt < onAt);
    const most = (of) => max(offSamples.map(of));
    off = {
      seconds: OFF_S, onAtS: onAt === null ? null : secs(onAt - t0), samples: offSamples.length,
      handedOutMax: most((s) => s.items?.handedOut), inProgressMax: most((s) => s.items?.in_progress), attemptsMax: most((s) => s.items?.attempts),
      deferralsMax: most((s) => s.items?.deferrals), changedMax: most((s) => s.items?.changed), newMax: most((s) => s.items?.new),
      mayRunMax: most((s) => s.feeds?.mayRun), controlRunsWaitingMax: most((s) => s.pool?.runsWaiting),
      runsStarted: botExecutions.filter((e) => onAt === null || (e.created ?? Infinity) < onAt).length,
      machineRuns: window.filter((r) => onAt === null || r.begin < onAt).length,
      firstWorkAfterOnS: onAt === null ? null : secs(Math.min(...botExecutions.map((e) => e.created).filter((c) => c >= onAt), Infinity) - onAt),
      firstMachineRunAfterOnS: onAt === null ? null : secs(Math.min(...window.map((r) => r.begin).filter((b) => b >= onAt), Infinity) - onAt),
    };
    if (off.firstWorkAfterOnS === Infinity) off.firstWorkAfterOnS = null;
    if (off.firstMachineRunAfterOnS === Infinity) off.firstMachineRunAfterOnS = null;
    if (offSamples.length < OFF_S / 2) problems.push(`only ${offSamples.length} samples while the machines were off`);
    if (sc.follow) {
      if (off.handedOutMax > 0) problems.push(`${off.handedOutMax} items were handed out while no machine was on`);
      if (off.inProgressMax > 0) problems.push(`${off.inProgressMax} items were in progress while no machine was on`);
      if (off.attemptsMax > 0) problems.push(`${off.attemptsMax} attempts were spent while no machine was on`);
      if (off.deferralsMax > 0) problems.push(`${off.deferralsMax} deferrals were spent while no machine was on`);
      if (off.changedMax > 0) problems.push(`${off.changedMax} items changed while no machine was on`);
      if (off.runsStarted > 0) problems.push(`${off.runsStarted} executions of the pattern started while no machine was on`);
      if (off.mayRunMax > 0) problems.push(`rpa_queue_feeds_may_run read ${off.mayRunMax} while no machine was on`);
    }
  }

  const slotWaits = botExecutions.map((e) => (e.started && e.created ? e.started - e.created : null));
  const ran = botExecutions.filter((e) => e.outcome === 'ran' && e.runStepsMs !== null);
  const workersOver = samples.map((s) => s.workers).filter((x) => x !== null);
  const result = {
    id: sc.id, title: sc.title, scaler: sc.scaler, off: sc.off === true, follow: sc.follow === true, timedOut, burstMs,
    n8n: {
      source: metricsSource,
      waitingMax: max(samples.map(waitingOf)), activeMax: max(samples.map(activeOf)),
      waitingLastS: samples.filter((x) => (waitingOf(x) ?? 0) > 0).at(-1)?.t ?? 0,
      bullWaitMax: max(samples.map((s) => s.bullWait)), bullActiveMax: max(samples.map((s) => s.bullActive)),
    },
    workers: { start: workersOver[0] ?? null, max: max(workersOver), added: scalerEvents.map((e) => ({ ...e, healthyT: samples.find((s) => s.t >= e.t && (s.workersHealthy ?? 0) >= e.workers)?.t ?? null })) },
    machines: {
      busyMax: held.most, perMachineMax: held.perMachine, runs: window.length, runsToTheEnd: fullRuns.length,
      runMs: { median: median(fullRuns.map((r) => r.end - r.begin)), shortest }, controlBusyMax,
      byMachine: Object.fromEntries(machines.map((m) => [m.name, fullRuns.filter((r) => r.machine === m.name).length])),
    },
    control: { runsWaitingMax: max(samples.map((s) => s.pool?.runsWaiting)), longestWaitS: secs(max(samples.map((s) => s.pool?.longestWaitMs))) },
    queue, off, beforeBurst, outcome, reasons,
    firstToLastS: secs(firstToLastMs),
    slotWaitS: { median: secs(median(slotWaits)), max: secs(max(slotWaits)) },
    runStepsS: { median: secs(median(ran.map((e) => e.runStepsMs))), max: secs(max(ran.map((e) => e.runStepsMs))) },
    executions: botExecutions.map(({ message, ...e }) => ({ ...e, ...(e.outcome === 'ran' ? {} : { message }) })),
    problems, samples,
  };
  log(`${sc.id}: done ${outcome.done}, busy ${outcome.busy}, failed otherwise ${outcome.failedOther}, lost ${outcome.lost}; n8n waiting max ${result.n8n.waitingMax}, active max ${result.n8n.activeMax}; machines busy max ${held.most}; RPA Control runs waiting max ${result.control.runsWaitingMax}, longest wait ${result.control.longestWaitS} s; workers ${result.workers.start} to ${result.workers.max}${queue ? `; items in progress max ${queue.inProgressMax}, deferrals ${queue.deferrals}` : ''}; first call to last outcome ${result.firstToLastS} s`);
  for (const p of problems) console.error(`scaling: ${sc.id}: ${p}`);
  return result;
}

// --- set up, warm up, run, report -----------------------------------------------------------------------------------

/** One bot alone, directly and through the queue: proves both paths and measures the bot by itself. */
async function warmUp() {
  const t0 = Date.now();
  const status = await postRegistered(STATE.direct.path, { job: -1, ref: 'warmup' });
  if (status !== 200) throw new Error(`the direct workflow's webhook answered ${status}`);
  await until('the bot alone, started directly, finished', 180_000, async () => (await finishedCount(STATE.direct.id, t0)).finished >= 1);
  const [direct] = await executions(STATE.direct.id, t0);
  if (direct?.outcome !== 'ran') throw new Error(`the bot alone, started directly, did not run: ${direct?.status} ${direct?.outcome} ${direct?.message ?? ''}`);
  const alone = machineRuns.filter((r) => r.begin >= t0 && r.end !== null).at(-1);
  log(`the bot alone, started directly: on ${direct.machine}, Run steps ${secs(direct.runStepsMs)} s, on the machine ${secs(alone ? alone.end - alone.begin : null)} s, waited ${secs(direct.started - direct.created)} s for a worker`);
  const q0 = Date.now();
  const added = await postRegistered(STATE.add.path, { job: -1, ref: 'warmup-1' });
  if (added !== 200) throw new Error(`the add workflow's webhook answered ${added}`);
  const [item] = await until('the bot alone, through RPA Queue, completed its item', 240_000, async () => {
    const items = await itemsOf('warmup');
    return items.length && TERMINAL.includes(items[0].status) ? items : null;
  });
  if (item.status !== 'done') throw new Error(`the bot alone, through RPA Queue, left its item ${item.status}: ${item.error ?? ''}`);
  const [queued] = await executions(STATE.work.id, q0);
  log(`the bot alone, through RPA Queue: item done ${secs(item.updated - q0)} s after the call, Run steps ${secs(queued?.runStepsMs)} s`);
  return { directRunStepsS: secs(direct.runStepsMs), machineS: secs(alone ? alone.end - alone.begin : null), queueItemS: secs(item.updated - q0), queueRunStepsS: secs(queued?.runStepsMs) };
}

const cell = (v) => (v === null || v === undefined ? '–' : String(v));
const series = (list) => (list?.length ? list.map((c) => `${c.v} from ${c.t} s`).join(', ') : '–');
function markdown(result) {
  const lines = [
    `n8n ${env.SCALE_N8N_VERSION || '?'} in queue mode. Pool: ${MACHINES} machines that stay at ${MACHINES} (RPA Control's reference machine, simulated on the runner). Bot: ${STATE.steps} desktop steps of about ${STEP_MS / 1000} s each, approved and signed, run from An Approved Bot through RPA Control; alone it took ${cell(result.warmUp?.machineS)} s on the machine and ${cell(result.warmUp?.directRunStepsS)} s in Run steps. Burst: ${JOBS} webhook calls at once. Workers: ${BASE_WORKERS} to start, ${WORKER_CONCURRENCY} executions each. RPA Queue: one queue that feeds ${FEEDS} with the limit ${LIMIT}. **Wait for a Free Machine: ${STATE.directWaitS} s started directly (P1, P2), for a short test (the default is ${DEFAULT_WAIT_S}); ${STATE.workWaitS} s in the pattern queue-work-items, as it comes (P3 to P6).**`,
    '',
    `Scaler (P2, P4): when executions waited in Bull's wait list at ${SCALER_STREAK} reads in a row, one more worker, at most one every ${SCALER_COOLDOWN_MS / 1000} s, up to ${MAX_WORKERS}. P5 and P6: both machines switched off before the burst and on again ${OFF_S} s after its first call; P5 with RPA Queue following the pool's machines (docker-compose.pool-follow.yml), P6 without.`,
    '',
    '| Scenario | Workers | n8n waiting, max | Last execution waiting in n8n | n8n active, max | Machines busy, max | RPA Control runs waiting, max / longest wait | Queue limit | Items in progress, max | Deferrals | Done | Failed busy | Failed otherwise | Lost | First call to last outcome | Wait for a worker slot, median / max | Run steps time, median / max | Bot on the machine, median |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of result.scenarios) {
    const q = s.queue;
    lines.push(`| ${s.id}. ${s.title} | ${cell(s.workers.start)}${s.workers.max !== s.workers.start ? ` to ${cell(s.workers.max)}` : ''} | ${cell(s.n8n.waitingMax)} | ${s.n8n.waitingLastS} s | ${cell(s.n8n.activeMax)} | ${cell(s.machines.busyMax)} of ${MACHINES} | ${cell(s.control.runsWaitingMax)} / ${cell(s.control.longestWaitS)} s | ${q ? q.limit : '–'} | ${q ? cell(q.inProgressMax) : '–'} | ${q ? cell(q.deferrals) : '–'} | ${s.outcome.done} | ${s.outcome.busy} | ${s.outcome.failedOther} | ${s.outcome.lost} | ${cell(s.firstToLastS)} s | ${cell(s.slotWaitS.median)} / ${cell(s.slotWaitS.max)} s | ${cell(s.runStepsS.median)} / ${cell(s.runStepsS.max)} s | ${cell(secs(s.machines.runMs.median))} s |`);
  }
  lines.push('');
  lines.push('n8n waiting and active count every execution in n8n\'s queue: through RPA Queue (P3 to P6) that includes the 60 short executions that add the items. Machines busy: the most runs the machines held at once (from the machines themselves). RPA Control runs waiting: `control pools`, the runs waiting for a machine of the pool and the longest wait it reported.');
  lines.push('');
  lines.push('A job\'s outcome is what Run steps put out, never the execution\'s status. Started directly, "Done" counts the runs whose data output names the machine that ran the bot, and "Failed busy" the runs whose error output has the cause no_free_machine: nothing ran, the work is kept nowhere, and n8n still shows the execution as a success. Through RPA Queue the item decides: "Failed busy" counts items sent to review after too many deferrals; a run refused busy there defers its item, counted under Deferrals. Run steps time: the wait for a free machine plus the bot, of the runs whose bot ran.');
  for (const s of result.scenarios) {
    const notes = [];
    if (s.scaler) notes.push(s.workers.added.length ? `workers added: ${s.workers.added.map((e) => `${e.workers} at ${e.t} s (healthy at ${cell(e.healthyT)} s)`).join(', ')}` : 'the scaler added no worker');
    notes.push(`the machines ran ${s.machines.runsToTheEnd} bots to the end (${Object.entries(s.machines.byMachine).map(([m, n]) => `${m} ${n}`).join(', ')}), shortest ${cell(secs(s.machines.runMs.shortest))} s; RPA Control showed at most ${cell(s.machines.controlBusyMax)} machines not free`);
    if (s.queue) {
      notes.push(`${s.queue.runs} runs of the pattern for ${JOBS} items: ${s.queue.runsRan} ran the bot, ${s.queue.runsRefusedBusy} refused busy (no_free_machine), ${s.queue.runsFailedOtherwise} failed otherwise; ${s.queue.itemsDeferredAtLeastOnce} items deferred at least once; items ready, max ${cell(s.queue.readyMax)}; rpa_queue_feeds_in_progress max ${cell(s.queue.feedsInProgressMax)}, demand max ${cell(s.queue.feedsDemandMax)}`);
      notes.push(`rpa_queue_feeds_may_run: ${series(s.queue.mayRun)}${s.follow ? `; rpa_queue_feeds_read_up: ${series(s.queue.readUp)}` : ''}`);
    }
    if (s.off) {
      const o = s.off;
      notes.push(`machines off until ${cell(o.onAtS)} s (${o.samples} samples): items handed out, max ${cell(o.handedOutMax)}; in progress, max ${cell(o.inProgressMax)}; attempts, max ${cell(o.attemptsMax)}; deferrals, max ${cell(o.deferralsMax)}; items changed, max ${cell(o.changedMax)}; items waiting as new, max ${cell(o.newMax)}; executions of the pattern started ${o.runsStarted}; RPA Control runs waiting, max ${cell(o.controlRunsWaitingMax)}; may run, max ${cell(o.mayRunMax)}. After the machines were on: first execution of the pattern ${cell(o.firstWorkAfterOnS)} s later, first run on a machine ${cell(o.firstMachineRunAfterOnS)} s later`);
    }
    if (s.n8n.source === 'metrics') notes.push(`Bull lists for comparison: waiting max ${cell(s.n8n.bullWaitMax)}, active max ${cell(s.n8n.bullActiveMax)}`);
    for (const [w, n] of Object.entries(s.reasons)) notes.push(`failed otherwise (${n}): ${w}`);
    for (const p of s.problems) notes.push(`**invariant: ${p}**`);
    lines.push(`- ${s.id}: ${notes.join('; ')}`);
  }
  for (const p of result.problems) lines.push(`- **${p}**`);
  return lines.join('\n');
}

const result = {
  commit: env.GITHUB_SHA ?? null, n8nVersion: env.SCALE_N8N_VERSION ?? null,
  settings: { jobs: JOBS, machines: MACHINES, limit: LIMIT, steps: STATE.steps, stepMs: STEP_MS, offS: OFF_S, workerConcurrency: WORKER_CONCURRENCY, baseWorkers: BASE_WORKERS, maxWorkers: MAX_WORKERS, directWaitS: STATE.directWaitS, workWaitS: STATE.workWaitS, defaultWaitS: DEFAULT_WAIT_S, scaler: { streak: SCALER_STREAK, cooldownS: SCALER_COOLDOWN_MS / 1000 }, sampleMs: SAMPLE_MS },
  warmUp: null, scenarios: [], machineRuns, problems: [],
};
function write() {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'scaling-load-pool.json'), `${JSON.stringify({ ...result, sourceErrors }, null, 2)}\n`);
  writeFileSync(join(OUT, 'scaling-load-pool.md'), `${markdown(result)}\n`);
}

try {
  await refreshIds();
  await enrollMachines();
  machinesOn();
  await online(MACHINES);
  log(`both machines online in pool ${POOL}`);
  result.warmUp = await warmUp();
  for (const sc of SCENARIOS) {
    if (sc.follow && !following) {
      await quiet();
      await followPool();
    }
    result.scenarios.push(await scenario(sc));
    write();
  }
} catch (e) {
  result.problems.push(`the measurement could not be made: ${e.message}`);
  console.error(`scaling: ${e.stack ?? e.message}`);
}
machinesOff();
write();
console.log(markdown(result));
const failed = result.problems.length + result.scenarios.reduce((n, s) => n + s.problems.length, 0);
process.exit(failed ? 1 : 0);
