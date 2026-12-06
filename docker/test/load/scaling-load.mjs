// n8n in queue mode with a browser service of a fixed size, under a burst of work (docker/test/load/scaling-load.sh
// starts the stack and sets it up, then runs this on the runner). It measures what happens, and asserts nothing the
// guides say: the table shows it.
//
// Fixed in every scenario: the browser service at 4 sessions (BROWSER_GATE_MAX_SESSIONS); a bot of about 10 seconds on
// the sample site (approved and signed, run from An Approved Bot); a burst of SCALE_JOBS (60) webhook calls sent at
// once; Options → Wait for a Free Browser Session 60 seconds on Run steps (the default is 300, so a run here gives up
// five times sooner than with the default); n8n workers of 5 executions at once, two to start with.
//   A. Direct, n8n at a fixed size: each call starts the bot's workflow (a webhook, then Run steps). Two workers.
//   B. Direct, n8n scales out: as A, with the scaler below.
//   C. Through RPA Queue, n8n at a fixed size: each call adds one item to a queue that feeds the browser with the limit
//      4; the pattern queue-work-items-browser (RPA Queue Trigger, Run steps, Complete or Defer) works it. Two workers.
//   D. Through RPA Queue, n8n scales out: as C, with the scaler.
//   E. The limit above what the browser service has: as C, after `control feeds set browser --limit 10`.
// The scaler stands in for an autoscaler of n8n's workers: every second it reads the length of Bull's wait list
// (bull:jobs:wait in n8n's Redis, the executions waiting in n8n's queue); when executions waited at two reads in a row,
// it starts one more worker (`docker compose up --scale n8n-worker=<n>`), at most one every 15 seconds, up to 6 workers
// in all. It never removes one while the scenario runs; the added workers are removed after it.
//
// Every second or so, in parallel: n8n's Prometheus metrics (its queue figures, when this n8n has them) and the Bull
// lists in Redis; the gate's metrics (sessions in use, refusals); the workers running and healthy; RPA Queue's items by
// status (its database) and its rpa_queue_feeds_* metrics. After each scenario: n8n's executions (its database: when
// each was created, started and stopped, and what Run steps said) and, through RPA Queue, the items.
//
// Fails (exit 1) only when an invariant broke or the measurement could not be made: a job with no outcome, more sessions
// in use than 4, in C and D more items in progress than the limit, counts that do not add up, a source that could not
// be read. busy failures are findings, not failures. Writes scaling-load.md (the table) and scaling-load.json (every
// sample) to SCALE_OUT.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const env = process.env;
const STATE = JSON.parse(readFileSync(env.SCALE_STATE, 'utf8'));
const OUT = env.SCALE_OUT;
const ROOT = env.SCALE_ROOT;
const PROJECT = env.SCALE_PROJECT;
const N8N = `http://127.0.0.1:${env.SCALE_N8N_PORT || '35678'}`;
const GATE_METRICS = `http://127.0.0.1:${env.SCALE_GATE_METRICS_PORT || '39464'}/metrics`;
// The gate opens its metrics port only with a metrics token, and every read sends it (the file scaling-load.sh made).
const GATE_METRICS_AUTH = { Authorization: `Bearer ${readFileSync(env.SCALE_GATE_METRICS_TOKEN_FILE, 'utf8').trim()}` };
const QUEUE = env.SCALE_QUEUE;
const JOBS = Number(env.SCALE_JOBS || 60);
const SESSIONS = 4;
const WORKER_CONCURRENCY = 5;
const BASE_WORKERS = 2;
const MAX_WORKERS = 6;
const SAMPLE_MS = 1000;
const SCALER_STREAK = 2;
const SCALER_COOLDOWN_MS = 15_000;
const DEADLINE_MS = 10 * 60_000;
const QUIET_MS = 4 * 60_000;
const DEFAULT_WAIT_S = 300;
const FINISHED = ['success', 'error', 'crashed', 'canceled'];

const ALL_SCENARIOS = [
  { id: 'A', title: 'Direct, n8n at a fixed size', path: 'direct', scaler: false },
  { id: 'B', title: 'Direct, n8n scales out', path: 'direct', scaler: true },
  { id: 'C', title: 'RPA Queue, limit 4, n8n at a fixed size', path: 'queue', scaler: false, limit: 4 },
  { id: 'D', title: 'RPA Queue, limit 4, n8n scales out', path: 'queue', scaler: true, limit: 4 },
  { id: 'E', title: 'RPA Queue, limit 10 (above the 4 sessions)', path: 'queue', scaler: false, limit: 10 },
];
const SCENARIOS = ALL_SCENARIOS.filter((s) => !env.SCALE_SCENARIOS || env.SCALE_SCENARIOS.split(',').includes(s.id));

for (const id of [STATE.direct?.id, STATE.add?.id, STATE.work?.id]) if (!/^[A-Za-z0-9]{1,32}$/.test(id ?? '')) throw new Error(`the state names no workflow id: ${JSON.stringify(STATE)}`);
if (!/^[A-Za-z0-9._-]{1,63}$/.test(QUEUE ?? '')) throw new Error('SCALE_QUEUE is not a queue name');

const COMPOSE = ['compose', '--project-directory', ROOT, '-f', join(ROOT, 'docker-compose.yml'), '-f', join(ROOT, 'docker-compose.queue.yml'),
  '-f', env.SCALE_COMPOSE_FILE, '--env-file', env.SCALE_ENV_FILE, '-p', PROJECT];
const docker = async (args, timeout = 20_000) => (await run('docker', args, { maxBuffer: 256 << 20, timeout })).stdout;
const compose = (args, timeout = 180_000) => docker([...COMPOSE, ...args], timeout);
const log = (line) => console.log(`scaling: ${line}`);

const ids = {};
async function containerOf(service) {
  const id = (await compose(['ps', '-q', service])).trim().split('\n')[0];
  if (!id) throw new Error(`the stack runs no ${service}`);
  return id;
}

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
async function text(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}
async function bullLengths() {
  const out = await docker(['exec', ids.redis, 'sh', '-c', 'redis-cli llen bull:jobs:wait; redis-cli llen bull:jobs:active'], 10_000);
  const [wait, active] = out.trim().split(/\s+/).map(Number);
  if (!Number.isFinite(wait) || !Number.isFinite(active)) throw new Error(`redis-cli answered ${out.slice(0, 100)}`);
  return { wait, active };
}
async function itemCounts() {
  const out = await queueSql(`SELECT status, count(*) FROM items WHERE queue = '${QUEUE}' GROUP BY status`);
  const counts = { new: 0, deferred: 0, in_progress: 0, review: 0, done: 0, failed: 0 };
  for (const line of out.split('\n').filter(Boolean)) {
    const [status, n] = line.split('|');
    counts[status] = Number(n);
  }
  return counts;
}
// With the metrics token from the file RPA_QUEUE_METRICS_TOKEN_FILE names (scaling-load.compose.yml), in the container.
const FEEDS_JS = "const { readFileSync } = await import('node:fs'); const token = readFileSync(process.env.RPA_QUEUE_METRICS_TOKEN_FILE, 'utf8').split('\\n')[0]; const r = await fetch('http://127.0.0.1:8081/metrics', { headers: { authorization: `Bearer ${token}` } }); process.stdout.write(await r.text());";
async function feedsMetrics() {
  const t = await docker(['exec', ids.queue, 'node', '--input-type=module', '-e', FEEDS_JS], 15_000);
  const labels = { feeds: 'browser' };
  return { limit: prom(t, 'rpa_queue_feeds_limit', labels), inProgress: prom(t, 'rpa_queue_feeds_in_progress', labels), demand: prom(t, 'rpa_queue_feeds_demand', labels) };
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
let sampleNo = 0;
/** One sample of every source, read at once. t: seconds since t0. */
async function sample(t0) {
  const feedsDue = sampleNo++ % 2 === 0;
  const at = Date.now();
  const [n8nText, gateText, bull, items, workers, feeds] = await Promise.all([
    settled('n8n metrics', text(`${N8N}/metrics`)),
    settled('gate metrics', text(GATE_METRICS, GATE_METRICS_AUTH)),
    settled('Bull lists', bullLengths()),
    settled('RPA Queue items', itemCounts()),
    settled('workers', workerCounts()),
    feedsDue ? settled('RPA Queue metrics', feedsMetrics()) : Promise.resolve(undefined),
  ]);
  return {
    t: Math.round((at - t0) / 100) / 10,
    n8nWaiting: prom(n8nText, 'n8n_scaling_mode_queue_jobs_waiting') ?? null,
    n8nActive: prom(n8nText, 'n8n_scaling_mode_queue_jobs_active') ?? null,
    bullWait: bull?.wait ?? null,
    bullActive: bull?.active ?? null,
    sessions: prom(gateText, 'rpa_browser_sessions_active') ?? null,
    capacity: prom(gateText, 'rpa_browser_sessions_capacity') ?? null,
    refusedCapacity: prom(gateText, 'rpa_browser_refused_total', { reason: 'capacity' }) ?? null,
    workers: workers?.running ?? null,
    workersHealthy: workers?.healthy ?? null,
    items,
    ...(feeds ? { feeds } : {}),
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
/** The executions of a workflow since t0: times, status, and what its Run steps said. */
async function executions(workflowId, t0) {
  const out = await n8nSql(`SELECT coalesce(json_agg(t ORDER BY t.id), '[]') FROM (SELECT e.id, e.status, e."createdAt" AS created, e."startedAt" AS started, e."stoppedAt" AS stopped, d.data FROM execution_entity e LEFT JOIN execution_data d ON d."executionId" = e.id WHERE e."workflowId" = '${workflowId}' AND e."createdAt" >= ${since(t0)}) t`);
  return JSON.parse(out).map((e) => {
    const data = runData(e.data);
    const step = data?.resultData?.runData?.['Run steps']?.[0];
    const message = data?.resultData?.error?.message ?? step?.error?.message ?? step?.data?.main?.[1]?.[0]?.json?.error ?? '';
    const busy = typeof e.data === 'string' && e.data.includes('no_free_session');
    const errorOut = (step?.data?.main?.[1] ?? []).length > 0;
    return {
      id: e.id, status: e.status, created: iso(e.created), started: iso(e.started), stopped: iso(e.stopped),
      hasData: data !== null, busy, errorOut, message: String(message).slice(0, 160), runStepsMs: step?.executionTime ?? null,
    };
  });
}

// --- the scaler -----------------------------------------------------------------------------------------------------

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
async function until(what, ms, check) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await check();
    if (r) return r;
    if (Date.now() > end) throw new Error(`${what}: not within ${Math.round(ms / 1000)} s`);
    await sleep(2000);
  }
}
async function quiet() {
  return until('the stack did not get quiet (no execution in Bull, no session, no item to do)', QUIET_MS, async () => {
    const s = await sample(Date.now());
    const items = s.items ?? {};
    return s.bullWait === 0 && s.bullActive === 0 && s.sessions === 0 && (items.new ?? 0) + (items.deferred ?? 0) + (items.in_progress ?? 0) === 0 ? s : null;
  });
}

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
const secs = (ms) => (Number.isFinite(ms) ? Math.round(ms / 100) / 10 : null);
const elapsed = (at, t0) => (Number.isFinite(at) ? at - t0 : null);

async function itemsOf(prefix) {
  const out = await queueSql(`SELECT coalesce(json_agg(json_build_object('ref', reference, 'status', status, 'outcome', to_jsonb(i)->'outcome', 'deferrals', deferrals, 'attempts', attempts, 'created', created_at, 'updated', updated_at, 'error', left(error, 160)) ORDER BY id), '[]') FROM items i WHERE queue = '${QUEUE}' AND reference LIKE '${prefix}-%'`);
  return JSON.parse(out).map((i) => ({ ...i, created: iso(i.created), updated: iso(i.updated) }));
}
const TERMINAL = ['done', 'failed', 'review', 'abandoned'];

async function scenario(sc) {
  log(`--- ${sc.id}. ${sc.title}`);
  const problems = [];
  await quiet();
  const samples = [];
  const t0 = Date.now();
  const scaler = sc.scaler ? new Scaler(t0) : null;
  let stop = false;
  const sampler = (async () => {
    while (!stop) {
      const started = Date.now();
      const s = await sample(t0);
      samples.push(s);
      scaler?.onSample(s);
      await sleep(Math.max(0, SAMPLE_MS - (Date.now() - started)));
    }
  })();

  // The burst: every call at once.
  const path = sc.path === 'direct' ? STATE.direct.path : STATE.add.path;
  const answers = await Promise.all(Array.from({ length: JOBS }, (_, i) => post(path, { job: i, ref: `${sc.id}-${String(i).padStart(2, '0')}` })));
  const burstMs = Date.now() - t0;
  const notAnswered = answers.filter((a) => a !== 200);
  if (notAnswered.length) problems.push(`${notAnswered.length} of ${JOBS} webhook calls were not answered 200: ${[...new Set(notAnswered)].join(', ')}`);
  log(`${JOBS} calls sent in ${secs(burstMs)} s`);

  // Until every job has an outcome, or the deadline.
  let timedOut = false;
  try {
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
  const scalerEvents = scaler?.events ?? [];
  await scaler?.reset();

  // Outcomes.
  const outcome = { done: 0, busy: 0, failedOther: 0, lost: 0 };
  const reasons = {};
  let firstToLastMs = null;
  let botExecutions;
  let queue = null;
  if (sc.path === 'direct') {
    botExecutions = await executions(STATE.direct.id, t0);
    // The execution's own status is not the job's outcome: Run steps has an error output, so an execution whose run was
    // refused busy still ends "success". What its Run steps said decides.
    for (const e of botExecutions) {
      if (!FINISHED.includes(e.status)) outcome.lost += 1;
      else if (e.busy) outcome.busy += 1;
      else if (e.status === 'success' && !e.errorOut) outcome.done += 1;
      else {
        outcome.failedOther += 1;
        const why = e.hasData ? e.message || e.status : `${e.status}, no run data`;
        reasons[why] = (reasons[why] ?? 0) + 1;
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
        const why = `${i.status}${i.error ? `: ${i.error}` : ''}`;
        reasons[why] = (reasons[why] ?? 0) + 1;
      } else outcome.lost += 1;
    }
    if (items.length > JOBS) problems.push(`${items.length} items for ${JOBS} calls`);
    outcome.lost += Math.max(0, JOBS - items.length);
    firstToLastMs = elapsed(max(items.filter((i) => TERMINAL.includes(i.status)).map((i) => i.updated)), t0);
    botExecutions = await executions(STATE.work.id, t0);
    const adds = await executions(STATE.add.id, t0);
    queue = {
      limit: sc.limit,
      deferrals: items.reduce((n, i) => n + (i.deferrals ?? 0), 0),
      itemsDeferredAtLeastOnce: items.filter((i) => (i.deferrals ?? 0) > 0).length,
      runs: botExecutions.length,
      runsRefusedBusy: botExecutions.filter((e) => e.busy).length,
      runsFailedOtherwise: botExecutions.filter((e) => e.status !== 'success' && !e.busy).length,
      addExecutions: adds.length,
      addFailed: adds.filter((e) => e.status !== 'success').length,
      inProgressMax: max(samples.map((s) => s.items?.in_progress)),
      readyMax: max(samples.map((s) => s.items?.new)),
      feedsLimitSeen: [...new Set(samples.map((s) => s.feeds?.limit).filter((x) => x !== undefined))],
      feedsInProgressMax: max(samples.map((s) => s.feeds?.inProgress)),
      feedsDemandMax: max(samples.map((s) => s.feeds?.demand)),
    };
  }
  const total = outcome.done + outcome.busy + outcome.failedOther + outcome.lost;
  if (total !== JOBS) problems.push(`the outcomes add up to ${total}, not ${JOBS}`);
  if (outcome.lost) problems.push(`${outcome.lost} of ${JOBS} jobs have no outcome`);

  // What was sampled.
  const metricsSource = samples.some((s) => s.n8nWaiting !== null) ? 'metrics' : 'bull';
  const waitingOf = (s) => (metricsSource === 'metrics' ? s.n8nWaiting : s.bullWait);
  const activeOf = (s) => (metricsSource === 'metrics' ? s.n8nActive : s.bullActive);
  const sessionsMax = max(samples.map((s) => s.sessions));
  const capacity = [...new Set(samples.map((s) => s.capacity).filter((x) => x !== null))];
  const refused = samples.map((s) => s.refusedCapacity).filter((x) => x !== null);
  if (samples.length < 10) problems.push(`only ${samples.length} samples`);
  for (const [name, key] of [['the gate\'s sessions', 'sessions'], ['the Bull lists', 'bullWait'], ['the workers', 'workers']]) {
    const read = samples.filter((s) => s[key] !== null).length;
    if (read < samples.length * 0.8) problems.push(`${name} read in ${read} of ${samples.length} samples`);
  }
  if (sessionsMax > SESSIONS) problems.push(`${sessionsMax} browser sessions in use, more than ${SESSIONS}`);
  if (capacity.some((c) => c !== SESSIONS)) problems.push(`the gate said its capacity was ${capacity.join(', ')}, not ${SESSIONS}`);
  if (queue) {
    const wanted = sc.limit;
    if (queue.feedsLimitSeen.length && queue.feedsLimitSeen.some((l) => l !== wanted)) problems.push(`RPA Queue's limit read ${queue.feedsLimitSeen.join(', ')}, not ${wanted}`);
    if (!queue.feedsLimitSeen.length) problems.push("RPA Queue's rpa_queue_feeds_limit could not be read");
    if (sc.limit <= SESSIONS && queue.inProgressMax > sc.limit) problems.push(`${queue.inProgressMax} items in progress, more than the limit ${sc.limit}`);
    if (sc.limit <= SESSIONS && queue.feedsInProgressMax > sc.limit) problems.push(`rpa_queue_feeds_in_progress read ${queue.feedsInProgressMax}, more than the limit ${sc.limit}`);
    if (queue.addFailed) problems.push(`${queue.addFailed} of the executions that add an item failed`);
  }
  if (botExecutions.some((e) => FINISHED.includes(e.status) && e.status !== 'success' && !e.hasData)) problems.push('an execution that failed has no run data in n8n\'s database: its cause could not be read');
  // The bots that ran: not refused busy, and nothing on the error output. Their count is checked against what the
  // sessions can do in the time, so that a job counted as done without its bot having run is seen.
  const ran = botExecutions.filter((e) => e.status === 'success' && !e.busy && !e.errorOut && e.runStepsMs !== null);
  const shortest = ran.length ? Math.min(...ran.map((e) => e.runStepsMs)) : null;
  // The bot's own time is the warm-up's, alone and with no wait: the shortest run of a burst may have waited. A tenth
  // off, because Run steps takes a little longer than it holds a session.
  const botMs = botAloneS ? botAloneS * 1000 * 0.9 : null;
  if (botMs !== null && firstToLastMs !== null && outcome.done * botMs > SESSIONS * firstToLastMs) {
    problems.push(`${outcome.done} jobs counted as done in ${secs(firstToLastMs)} s, more than ${SESSIONS} sessions can run at ${secs(botMs)} s each`);
  }

  const slotWaits = botExecutions.map((e) => (e.started && e.created ? e.started - e.created : null));
  const workersOver = samples.map((s) => s.workers).filter((x) => x !== null);
  const result = {
    id: sc.id, title: sc.title, scaler: sc.scaler, timedOut, burstMs,
    n8n: {
      source: metricsSource,
      waitingMax: max(samples.map(waitingOf)), activeMax: max(samples.map(activeOf)),
      waitingLastS: samples.filter((x) => (waitingOf(x) ?? 0) > 0).at(-1)?.t ?? 0,
      bullWaitMax: max(samples.map((s) => s.bullWait)), bullActiveMax: max(samples.map((s) => s.bullActive)),
      metricsWaitingMax: max(samples.map((s) => s.n8nWaiting)), metricsActiveMax: max(samples.map((s) => s.n8nActive)),
    },
    workers: { start: workersOver[0] ?? null, max: max(workersOver), added: scalerEvents.map((e) => ({ ...e, healthyT: samples.find((s) => s.t >= e.t && (s.workersHealthy ?? 0) >= e.workers)?.t ?? null })) },
    sessions: { max: sessionsMax, mean: Math.round((samples.reduce((n, x) => n + (x.sessions ?? 0), 0) / Math.max(1, samples.length)) * 100) / 100, capacity: capacity[0] ?? null, refusedAtCapacity: refused.length ? refused.at(-1) - refused[0] : null },
    queue,
    outcome,
    reasons,
    firstToLastS: secs(firstToLastMs),
    slotWaitS: { median: secs(median(slotWaits)), max: secs(max(slotWaits)) },
    runStepsS: { median: secs(median(ran.map((e) => e.runStepsMs))), max: secs(max(ran.map((e) => e.runStepsMs))) },
    waitedOverThreeQuarters: ran.filter((e) => e.runStepsMs - (shortest ?? 0) > STATE.waitForSessionS * 750).length,
    executions: botExecutions.map(({ message, ...e }) => ({ ...e, ...(e.status === 'success' ? {} : { message }) })),
    problems,
    samples,
  };
  log(`${sc.id}: done ${outcome.done}, busy ${outcome.busy}, failed otherwise ${outcome.failedOther}, lost ${outcome.lost}; n8n waiting max ${result.n8n.waitingMax}, active max ${result.n8n.activeMax} (${metricsSource}); sessions max ${sessionsMax}; workers ${result.workers.start} to ${result.workers.max}${queue ? `; items in progress max ${queue.inProgressMax}, deferrals ${queue.deferrals}` : ''}; first job to last outcome ${result.firstToLastS} s`);
  for (const p of problems) console.error(`scaling: ${sc.id}: ${p}`);
  return result;
}

// --- set up, warm up, run, report -----------------------------------------------------------------------------------

async function setLimit(limit) {
  const out = await docker(['exec', ids.queue, '/opt/rpa-queue/entrypoint.sh', 'control', 'feeds', 'set', 'browser', '--limit', String(limit)], 60_000);
  log(`control feeds set browser --limit ${limit}: ${out.trim().split('\n').at(-1)}`);
  // RPA Queue reuses one read of its numbers for a few seconds: the scenario starts when the metric shows the new limit.
  for (let i = 0; i < 30; i += 1) {
    if ((await feedsMetrics().catch(() => null))?.limit === limit) return;
    await sleep(1_000);
  }
  throw new Error(`rpa_queue_feeds_limit did not read ${limit} within 30 s of the change`);
}

/** One bot alone, directly and through the queue: proves both paths and measures the bot by itself. */
async function warmUp() {
  const t0 = Date.now();
  const status = await postRegistered(STATE.direct.path, { job: -1, ref: 'warmup' });
  if (status !== 200) throw new Error(`the direct workflow's webhook answered ${status}`);
  await until('the bot alone, started directly, finished', 180_000, async () => (await finishedCount(STATE.direct.id, t0)).finished >= 1);
  const [direct] = await executions(STATE.direct.id, t0);
  if (direct?.status !== 'success') throw new Error(`the bot alone, started directly, did not succeed: ${direct?.status} ${direct?.message ?? ''}`);
  log(`the bot alone, started directly: Run steps ${secs(direct.runStepsMs)} s, waited ${secs(direct.started - direct.created)} s for a worker`);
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
  return { directRunStepsS: secs(direct.runStepsMs), queueItemS: secs(item.updated - q0), queueRunStepsS: secs(queued?.runStepsMs) };
}

const cell = (v) => (v === null || v === undefined ? '–' : String(v));
function markdown(result) {
  const lines = [
    `n8n ${env.SCALE_N8N_VERSION || '?'} in queue mode. Browser service: ${SESSIONS} sessions in all (BROWSER_GATE_MAX_SESSIONS). Bot: about 10 s on the sample site, approved and signed; alone it took ${cell(result.warmUp?.directRunStepsS)} s in Run steps. Burst: ${JOBS} webhook calls at once. Workers: ${BASE_WORKERS} to start, ${WORKER_CONCURRENCY} executions each. **Wait for a Free Browser Session: ${STATE.waitForSessionS} s on Run steps, for a short test (the default is ${DEFAULT_WAIT_S}).**`,
    '',
    `Scaler (B, D): when executions waited in Bull's wait list at ${SCALER_STREAK} reads in a row, one more worker, at most one every ${SCALER_COOLDOWN_MS / 1000} s, up to ${MAX_WORKERS}. n8n's queue figures: ${[...new Set(result.scenarios.map((s) => s.n8n.source))].map((s) => (s === 'metrics' ? "n8n's Prometheus metrics (n8n_scaling_mode_queue_jobs_waiting and _active)" : "the Bull lists in Redis (bull:jobs:wait and bull:jobs:active): this n8n's metrics had no queue figures")).join('; ')}.`,
    '',
    '| Scenario | Workers | n8n waiting, max | Last execution waiting in n8n | n8n active, max | Sessions in use, max / mean | Gate refusals at capacity | Queue limit | Items in progress, max | Items ready, max | Deferrals | Done | Failed busy | Failed otherwise | Lost | First job to last outcome | Wait for a worker slot, median / max | Run steps time, median / max |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of result.scenarios) {
    const q = s.queue;
    lines.push(`| ${s.id}. ${s.title} | ${cell(s.workers.start)}${s.workers.max !== s.workers.start ? ` to ${cell(s.workers.max)}` : ''} | ${cell(s.n8n.waitingMax)} | ${s.n8n.waitingLastS} s | ${cell(s.n8n.activeMax)} | ${cell(s.sessions.max)} of ${cell(s.sessions.capacity)} / ${cell(s.sessions.mean)} | ${cell(s.sessions.refusedAtCapacity)} | ${q ? q.limit : '–'} | ${q ? cell(q.inProgressMax) : '–'} | ${q ? cell(q.readyMax) : '–'} | ${q ? cell(q.deferrals) : '–'} | ${s.outcome.done} | ${s.outcome.busy} | ${s.outcome.failedOther} | ${s.outcome.lost} | ${cell(s.firstToLastS)} s | ${cell(s.slotWaitS.median)} / ${cell(s.slotWaitS.max)} s | ${cell(s.runStepsS.median)} / ${cell(s.runStepsS.max)} s |`);
  }
  lines.push('');
  lines.push('n8n waiting and active count every execution in n8n\'s queue: through RPA Queue (C to E) that includes the 60 short executions that add the items. Last execution waiting in n8n: the last sample, from the first call, with an execution waiting. Sessions in use, mean: over the samples from the first call to the last outcome.');
  lines.push('');
  lines.push('Wait for a worker slot: from the execution\'s creation to its start on a worker (n8n\'s execution data). Run steps time: the wait for a free browser session plus the bot, of the runs whose bot ran. Started directly, "Failed busy" counts the runs that waited their whole wait for a session and were refused: nothing ran, the work is kept nowhere, and n8n still shows the execution as a success when the node\'s error output is on. Through RPA Queue, "Failed busy" counts items sent to review after too many deferrals; a run refused busy there defers its item, counted under Deferrals.');
  for (const s of result.scenarios) {
    const notes = [];
    if (s.scaler) notes.push(s.workers.added.length ? `workers added: ${s.workers.added.map((e) => `${e.workers} at ${e.t} s (healthy at ${cell(e.healthyT)} s)`).join(', ')}` : 'the scaler added no worker');
    if (s.queue) notes.push(`${s.queue.runs} runs for ${JOBS} items, ${s.queue.runsRefusedBusy} refused busy, ${s.queue.runsFailedOtherwise} failed otherwise; ${s.queue.itemsDeferredAtLeastOnce} items deferred at least once; rpa_queue_feeds_in_progress max ${cell(s.queue.feedsInProgressMax)}, demand max ${cell(s.queue.feedsDemandMax)}`);
    notes.push(`${s.waitedOverThreeQuarters} runs got a session after more than three quarters of the wait`);
    if (s.n8n.source === 'metrics') notes.push(`Bull lists for comparison: waiting max ${cell(s.n8n.bullWaitMax)}, active max ${cell(s.n8n.bullActiveMax)}`);
    for (const [why, n] of Object.entries(s.reasons)) notes.push(`failed otherwise (${n}): ${why}`);
    for (const p of s.problems) notes.push(`**invariant: ${p}**`);
    lines.push(`- ${s.id}: ${notes.join('; ') || 'nothing more'}`);
  }
  for (const p of result.problems) lines.push(`- **${p}**`);
  return lines.join('\n');
}

// The bot's time alone, from the warm-up: what a scenario checks its count of jobs done against.
let botAloneS = null;
const result = { commit: env.GITHUB_SHA ?? null, n8nVersion: env.SCALE_N8N_VERSION ?? null, settings: { jobs: JOBS, sessions: SESSIONS, workerConcurrency: WORKER_CONCURRENCY, baseWorkers: BASE_WORKERS, maxWorkers: MAX_WORKERS, waitForSessionS: STATE.waitForSessionS, defaultWaitForSessionS: DEFAULT_WAIT_S, scaler: { streak: SCALER_STREAK, cooldownS: SCALER_COOLDOWN_MS / 1000 }, sampleMs: SAMPLE_MS }, warmUp: null, scenarios: [], problems: [] };
function write() {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'scaling-load.json'), `${JSON.stringify({ ...result, sourceErrors }, null, 2)}\n`);
  writeFileSync(join(OUT, 'scaling-load.md'), `${markdown(result)}\n`);
}

try {
  for (const [key, service] of [['postgres', 'postgres'], ['redis', 'redis'], ['queue', 'rpa-queue'], ['queueDb', 'rpa-queue-db']]) ids[key] = await containerOf(service);
  result.warmUp = await warmUp();
  botAloneS = result.warmUp?.directRunStepsS ?? null;
  let limit = 4;
  for (const sc of SCENARIOS) {
    if (sc.limit && sc.limit !== limit) {
      await setLimit(sc.limit);
      limit = sc.limit;
    }
    result.scenarios.push(await scenario(sc));
    write();
  }
} catch (e) {
  result.problems.push(`the measurement could not be made: ${e.message}`);
  console.error(`scaling: ${e.stack ?? e.message}`);
}
write();
console.log(markdown(result));
const failed = result.problems.length + result.scenarios.reduce((n, s) => n + s.problems.length, 0);
process.exit(failed ? 1 : 0);
