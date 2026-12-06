#!/usr/bin/env node
// The work queues under load and under failure, for the capacity page (docs/reference/capacity.md). Started by
// images/control/test/load/queue-load.sh, which brings up RPA Queue (the image built from this tree), PostgreSQL 17
// and the end-to-end test's balancer, and runs this on the host. Everything goes through the real service: its HTTP
// API over TLS with client keys made by the admin command line (`entrypoint.sh control key create`, as an operator
// makes them), never through its code. The database is read with psql in its container, to count what the clients
// cannot see; it is written only to set up what would otherwise take hours or weeks (a million items waiting, items
// past their retention), and each such write is named below.
//
// Phases (RPA_QLOAD_PHASES picks some, in this order):
//   fill      200,000 items in adds of 100 from 8 producers at once; then 100 references, each added by 10 producers
//             at once. Invariants: the database holds every item once; each reference ends as one item, added by one
//             producer and answered as skipped, with that item's id, to the other nine.
//   drain     50 claimers (5 client keys, a watcher each) claim and complete the filled queue until it is empty.
//             Invariants: no item handed out twice, every item done exactly once (attempt 1), none left new or in
//             progress, and the database's counts equal the clients'.
//   poll      100 claims waiting on each of 4 client keys (the documented cap per key), idle; the 101st on a key is
//             refused 429. Then one item per waiting claim is added: the time until each is answered, and the leader's
//             memory and database connections while they wait.
//   dead      20,000 items claimed with a 30 s lock by claimers that then die, while 10 other claimers work on another
//             queue. The items are spread over queues of 10,000 (dead, dead-2, ...), each feeding a pool of its own: a
//             queue holds no more in progress than the most runs at once of what it feeds. Invariants: every one of the
//             20,000 ends in review because its lock ran out (outcome none, one queue.item.review event with reason
//             lock_expired each), the sweeper moves at most its batch per round; the other claimers' claim time before
//             and during the sweep is measured.
//   pg        A drain of 30,000 items, PostgreSQL restarted in the middle (docker restart). Invariants: RPA Control
//             goes on by itself; nothing is left new or in progress; every item is done or, when the answer of its
//             claim was lost, in review after its lock; no item handed out twice; done in the database equals done
//             as the clients saw it.
//   retention The filled queue's done items and the dead queues' review items are put 31 days back (an UPDATE of
//             updated_at: retention is days); the sweeper deletes the done ones in bounded batches while 10 claimers
//             work on another queue, and keeps the review ones. Measured for RPA_QLOAD_RETENTION_S.
//   deep      Claim time with 10,000 items waiting, with 1,000,000 more waiting, and with those 1,000,000 done and not
//             yet swept (the items are written with INSERT ... generate_series and one UPDATE: through the API a
//             million adds would take most of the run). Also the time of one /metrics read, which counts items.
//   shared    Claims on two queues that feed one thing, 20 claimers on each, 20 s a step: first two queues that feed a
//             pool each (pool:shared-apart-a and -b), then two that feed pool:shared with its limit far above the load
//             (10,000 runs at once), then with it at 5 (control feeds set). Claims and items per second, each queue's
//             items, claim and complete times, and the most items in progress across the two, read from the database
//             every 20 ms while the claimers run. Invariants: in progress never above the limit, no item handed out
//             twice, every complete taken, done in the database equals done as the clients saw it, none left in
//             progress.
//   failover  Two replicas behind the balancer; a drain of 30,000 items; the leader killed (docker kill) in the middle.
//             Invariants as for pg, plus: the other replica leads under the next epoch, never two at once.
//
// What the queues feed. Every queue feeds a Windows pool of its own name (pool:<queue>; RPA Queue does not look the
// pool up) with the most runs at once it takes (10,000), so a limit on runs at once is never what a phase runs into,
// and no two queues share a target's lock or its line of claim tries; only shared makes two queues feed one thing. A
// queue holds at most 4,000 items in progress (knee at 400 claimers of 10; at 1,000 claimers, its most, 10,000 and
// never more), but for dead's queues, which hold 10,000 each.
//
// The limits (not part of the weekly run: RPA_QLOAD_PHASES names them, on a fresh stack):
//   knee      The drain rate of one leader as the claimers grow (RPA_QLOAD_KNEE_STEPS, 50 a client key), each step
//             RPA_QLOAD_KNEE_STEP_S long on a queue kept full: items/s, claim and complete times as the clients and as
//             RPA Control's log saw them, and what was busy (CPU of RPA Control, PostgreSQL, the balancer, the host and
//             this process; RPA Control's database connections by state and wait). Then claims waiting on an empty
//             queue (10, 100, 400 of them) while one item is added every 500 ms: the claim tries and transactions each
//             item costs. Invariants: none handed out twice, every complete taken, done in the database equals done
//             as the clients saw it, none left in progress.
//   payload   Adds, claims and completes of payloads and results of 1 KiB, 64 KiB and the most the database stores
//             (262,143 bytes as compact JSON): rates, times, the leader's memory and the database's size. Claims of 50
//             of the largest at once, more and more of them together, and the leader's peak memory (stops at three
//             quarters of its limit). An item and a result of exactly 262,144 bytes (the documented maximum) taken,
//             and of one byte more refused 413 too_large. Invariants: as drain, for each size.
//   multi     20 queues at once: 19 filled and drained together (a producer and 5 claimers each), and one quiet queue
//             that gets an item every 500 ms and has one claim waiting. Invariants: as drain for each queue, and every
//             item of the quiet queue handed out within 10 s of its add (a busy queue never starves a quiet one).
//   defer     Under a drain of another queue: 30,000 items added with Defer Until (10,000 spread over a minute, 20,000
//             at one time), 1,000 items deferred by their claimer (POST /defer, 31 s ahead), and 2,000 items whose
//             30 s lock is extended every 10 s for 100 s, beside 200 that are never extended. Invariants: no item
//             handed out before its time, a deferred item's attempt given back, every extend taken, no extended item
//             ever in review, every item that was not extended in review once its lock ran out.
//
// Prints one table (Markdown) and writes it and a JSON file into RPA_QLOAD_OUT. Neither holds a payload, a key or a
// lock token. Exits 1 when an invariant broke, 2 when the measurement could not be made. Latencies and rates are
// reported, never judged; each phase has a deadline, so a hang fails it.
//
// Settings (environment, set by queue-load.sh): RPA_QLOAD_URL (https://<host>:<port>, the balancer), RPA_QLOAD_ADDRESS
// (the address that host name stands for here), RPA_QLOAD_CA_FILE, RPA_QLOAD_PROJECT (the compose project),
// RPA_QLOAD_COMPOSE (a script that runs docker compose with the stack's files), RPA_QLOAD_OUT, RPA_QLOAD_POSTGRES (the
// database's version, for the report). Sizes: RPA_QLOAD_FILL (200000), RPA_QLOAD_DEEP (1000000), RPA_QLOAD_DEAD (20000,
// at most 600000: a client key names at most 64 queues), RPA_QLOAD_FAILURE_ITEMS (30000), RPA_QLOAD_RETENTION_S (60),
// RPA_QLOAD_KNEE_STEPS (50,100,200,400), RPA_QLOAD_KNEE_STEP_S (40). RPA_QLOAD_PHASES: the weekly phases when unset.
// Node 22 or later, no dependency.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:https';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { QUEUE_LIMITS, QUEUE_NEXT, QUEUE_TARGETS } from '../../protocol/limits.mjs';
import { SWEEP } from '../../src/queues.mjs';

const env = process.env;
function stop(message) {
  process.stderr.write(`queue-load: ${message}\n`);
  process.exit(2);
}
const number = (name, fallback, min, max) => {
  const v = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
  if (!Number.isInteger(v) || v < min || v > max) stop(`${name} must be a whole number from ${min} to ${max}`);
  return v;
};

const url = env.RPA_QLOAD_URL ?? '';
if (!/^https:\/\/[a-z0-9.-]+:[0-9]+$/.test(url)) stop('RPA_QLOAD_URL must be https://<host>:<port>');
const host = new URL(url).hostname;
const address = env.RPA_QLOAD_ADDRESS || '127.0.0.1';
const ca = readFileSync(env.RPA_QLOAD_CA_FILE ?? '', 'utf8');
const project = env.RPA_QLOAD_PROJECT ?? '';
if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) stop('RPA_QLOAD_PROJECT must be a compose project name');
const composeScript = env.RPA_QLOAD_COMPOSE ?? '';
if (!composeScript) stop('RPA_QLOAD_COMPOSE must name the compose script');
const out = env.RPA_QLOAD_OUT ?? '';
if (!out) stop('RPA_QLOAD_OUT must name a folder');
const FILL = number('RPA_QLOAD_FILL', 200_000, 1_000, 5_000_000);
const DEEP = number('RPA_QLOAD_DEEP', 1_000_000, 10_000, 10_000_000);
const DEAD = number('RPA_QLOAD_DEAD', 20_000, 1_000, 600_000);
const FAILURE_ITEMS = number('RPA_QLOAD_FAILURE_ITEMS', 30_000, 3_000, 1_000_000);
const RETENTION_S = number('RPA_QLOAD_RETENTION_S', 60, 10, 3_600);
const KNEE_STEP_S = number('RPA_QLOAD_KNEE_STEP_S', 40, 10, 600);
const KNEE_STEPS = (env.RPA_QLOAD_KNEE_STEPS || '50,100,200,400').split(',').map((s) => Number(s.trim()));
if (!KNEE_STEPS.every((n) => Number.isInteger(n) && n >= 1 && n <= 1_000)) stop('RPA_QLOAD_KNEE_STEPS must be whole numbers from 1 to 1000, comma separated');
/** The weekly run's phases (the default); the limits are named in RPA_QLOAD_PHASES. */
const WEEKLY_PHASES = ['fill', 'drain', 'poll', 'dead', 'pg', 'retention', 'deep', 'shared', 'failover'];
const ALL_PHASES = [...WEEKLY_PHASES, 'knee', 'payload', 'multi', 'defer'];
const PHASES = (env.RPA_QLOAD_PHASES || WEEKLY_PHASES.join(',')).split(',').map((p) => p.trim());
for (const p of PHASES) if (!ALL_PHASES.includes(p)) stop(`RPA_QLOAD_PHASES: unknown phase ${p} (phases: ${ALL_PHASES.join(', ')})`);

// The sizes of the phases that are not settings.
const PRODUCERS = 8;
const DUPLICATE_REFERENCES = 100;
const DUPLICATE_PRODUCERS = 10;
const DRAIN_CLAIMERS = 50;
const DRAIN_KEYS = 5;
const POLL_KEYS = 4;
const DEAD_CLAIMERS = Math.ceil(DEAD / QUEUE_NEXT.maxLimit);
/** Dead: queues of at most QUEUE_TARGETS.maxRunsAtOnce items each (a queue holds no more in progress), filled in order. */
const DEAD_QUEUE_ITEMS = QUEUE_TARGETS.maxRunsAtOnce;
const DEAD_QUEUES = Array.from({ length: Math.ceil(DEAD / DEAD_QUEUE_ITEMS) }, (_, i) => (i === 0 ? 'dead' : `dead-${i + 1}`));
const DEAD_IN = `queue IN (${DEAD_QUEUES.map((q) => `'${q}'`).join(', ')})`;
const DEAD_LOCK_S = QUEUE_NEXT.minLockSeconds;
const LIVE_CLAIMERS = 10;
const FAILURE_CLAIMERS = 20;
const FAILURE_LOCK_S = 60;
const DEEP_SAMPLE = 2_000;
const DEEP_READY = 10_000;
/** Shared: claimers on each of the two queues, items kept ready in each before a step, a step's length, the small limit, how often in progress is read. */
const SHARED_CLAIMERS = 20;
const SHARED_READY = 12_000;
const SHARED_STEP_S = 20;
const SHARED_LOW_LIMIT = 5;
const SHARED_SAMPLE_MS = 20;
// The limits phases.
const POOL_MAX = 10;
/** Knee: claimers per client key (a key holds at most 100 claims at once); new items kept in the queue at each step. */
const KNEE_PER_KEY = 50;
const KNEE_READY = 120_000;
const KNEE_WARM_S = 5;
/** Knee, claims waiting on an empty queue: how many, and one item added every KNEE_IDLE_GAP_MS, KNEE_IDLE_ITEMS of them. */
const KNEE_IDLE_WAITERS = [10, 100, 400];
const KNEE_IDLE_ITEMS = 40;
const KNEE_IDLE_GAP_MS = 500;
/** PostgreSQL's backends report their counts when idle, at most 10 s later: waited before a count is read. */
const STATS_FLUSH_MS = 11_000;
/** Payload: the sizes (bytes of compact JSON text), items of each; the most the database stores is one byte under the documented maximum. */
const PAYLOAD_SIZES = [
  { name: '1k', bytes: 1_024, items: 5_000 },
  { name: '64k', bytes: 65_536, items: 2_000 },
  { name: '256k', bytes: QUEUE_LIMITS.maxPayloadBytes - 1, items: 1_000 },
];
const PAYLOAD_CLAIMERS = 10;
/** Payload: claims of QUEUE_NEXT.maxItems of the largest items at once, this many together, up to the limit's share below. */
const BURST_LEVELS = [1, 2, 4, 8, 16];
const BURST_STOP_SHARE = 0.75;
/** Multi: queues (the last is the quiet one), items of each busy queue, its claimers; the quiet queue's add gap and bound. */
const MULTI_QUEUES = 20;
const MULTI_ITEMS = 4_000;
const MULTI_CLAIMERS = 5;
const MULTI_KEYS = 4;
const QUIET_GAP_MS = 500;
const QUIET_IDLE_ITEMS = 10;
const QUIET_BOUND_MS = 10_000;
/** Defer: the background drain, the deferred adds (spread over DEFER_SPREAD_MS, and a burst at one time), the deferring claimers. */
const DEFER_LOAD_ITEMS = 60_000;
const DEFER_LOAD_CLAIMERS = 20;
const DEFER_SPREAD = 10_000;
const DEFER_SPREAD_MS = 60_000;
const DEFER_BURST = 20_000;
const DEFER_LEAD_MS = 40_000;
const DEFER_CLAIMERS = 20;
const DEFER_ROUTE_ITEMS = 1_000;
const DEFER_ROUTE_AHEAD_MS = QUEUE_LIMITS.minDeferSeconds * 1000 + 1_000;
/** Extend: items extended every EXTEND_EVERY_MS for EXTEND_FOR_MS (each lock QUEUE_NEXT.minLockSeconds), and items left alone. */
const EXTEND_ITEMS = 2_000;
const EXTEND_ABANDONED = 200;
const EXTEND_EVERY_MS = 10_000;
const EXTEND_FOR_MS = 100_000;
const EXTEND_AT_ONCE = 10;

// RPA Control's host name stands for the balancer's published port on this computer, as an /etc/hosts line would: TLS
// checks the certificate against that name.
const realLookup = dns.lookup;
dns.lookup = (name, options, callback) => realLookup(name === host ? address : name, options, callback);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms) => Math.round(ms / 100) / 10;
const say = (line) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`);
const mask = (secret) => {
  if (env.GITHUB_ACTIONS && secret) process.stdout.write(`::add-mask::${secret}\n`);
};
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

/** The value at the q quantile of numbers (nearest rank); null for none. */
function quantile(values, q) {
  if (values.length === 0) return null;
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}
/** p50, p95, p99 and max of milliseconds, rounded; null for none. */
function spread(values) {
  if (values.length === 0) return null;
  const r = (q) => Math.round(quantile(values, q) * 10) / 10;
  return { n: values.length, p50: r(0.5), p95: r(0.95), p99: r(0.99), max: r(1) };
}
const tally = (map, key, n = 1) => map.set(key, (map.get(key) ?? 0) + n);
const sortedObject = (map) => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]));
const fmt = (n) => (n === null || n === undefined ? '-' : Number(n).toLocaleString('en-US'));
const ms = (s) => (s ? `p50 ${s.p50} ms, p95 ${s.p95} ms, p99 ${s.p99} ms, max ${s.max} ms` : '-');

// ---- docker and the database

const execFileP = promisify(execFile);
const docker = async (...args) => (await execFileP('docker', args, { maxBuffer: 1 << 30 })).stdout;
const compose = async (...args) => (await execFileP(composeScript, args, { maxBuffer: 64 << 20 })).stdout;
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
const DB = `${project}-control-db-1`;

/** One statement through psql in the database's container (local socket, the service's own role); its rows as text. */
async function sql(statement) {
  const text = await withInput('docker', ['exec', '-i', DB, 'psql', '-U', 'rpa_control', '-d', 'rpa_control', '-qAtX', '-v', 'ON_ERROR_STOP=1', '-f', '-'], `${statement};\n`);
  return text.trim();
}
const sqlNumber = async (statement) => Number(await sql(statement));
/** Item counts of a queue (or of several together) by status. */
async function statusCounts(queue) {
  const where = Array.isArray(queue) ? `queue IN (${queue.map((q) => `'${q}'`).join(', ')})` : `queue = '${queue}'`;
  const rows = await sql(`SELECT status, count(*) FROM items WHERE ${where} GROUP BY status ORDER BY status`);
  return Object.fromEntries(rows.split('\n').filter(Boolean).map((l) => l.split('|')).map(([s, n]) => [s, Number(n)]));
}
/** Connections of RPA Control's role to its database, psql's own not counted. */
const dbConnections = () => sqlNumber("SELECT count(*) FROM pg_stat_activity WHERE datname = 'rpa_control' AND usename = 'rpa_control' AND pid <> pg_backend_pid()");

/** Resident memory of RPA Control's process (PID 1 of its container) in MiB, or null. */
async function rssMiB(i) {
  try {
    const m = /^VmRSS:\s+(\d+) kB$/m.exec(await docker('exec', replica(i), 'cat', '/proc/1/status'));
    return m ? Math.round(Number(m[1]) / 102.4) / 10 : null;
  } catch {
    return null;
  }
}

// /metrics on the replica's admin listener (127.0.0.1:8081 in its container, on no network), with the metrics token
// from the file RPA_QUEUE_METRICS_TOKEN_FILE names (queue-load.compose.yml), and how long it took.
const METRICS_JS = "const { readFileSync } = await import('node:fs'); const token = readFileSync(process.env.RPA_QUEUE_METRICS_TOKEN_FILE, 'utf8').split('\\n')[0]; const t = performance.now(); const r = await fetch('http://127.0.0.1:8081/metrics', { headers: { authorization: `Bearer ${token}` } }); const text = await r.text(); process.stdout.write(`${Math.round(performance.now() - t)}\\n${text}`);";
async function metrics(i) {
  const text = await withInput('docker', ['exec', '-i', replica(i), 'node', '--input-type=module', '-'], METRICS_JS);
  const nl = text.indexOf('\n');
  return { ms: Number(text.slice(0, nl)), text: text.slice(nl + 1) };
}
const metricValue = (text, line) => {
  const m = new RegExp(`^${line.replace(/[{}"=,]/g, (c) => `\\${c}`)} (\\S+)$`, 'm').exec(text);
  return m ? Number(m[1]) : null;
};

/** Which of the replicas lead now, by their rpa_queue_leader. */
async function leading(replicas) {
  const out = [];
  for (const i of replicas) {
    try {
      if (metricValue((await metrics(i)).text, 'rpa_queue_leader') === 1) out.push(i);
    } catch {
      // a replica that is down leads nothing
    }
  }
  return out;
}
/** The one replica that leads, waiting up to ms for there to be one. */
async function leader(replicas, ms = 60_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const l = await leading(replicas);
    if (l.length === 1) return l[0];
    if (Date.now() > deadline) throw new Error(`no single replica leads after ${ms / 1000} s (leading: ${l.join(', ') || 'none'})`);
    await sleep(500);
  }
}

/** The admin command line in a replica's container, as an operator runs it; the JSON answer. */
async function admin(i, ...args) {
  return JSON.parse(await docker('exec', replica(i), '/opt/rpa-queue/entrypoint.sh', 'control', ...args, '--json'));
}

// ---- the queue API, as a client sends it

/** A client: one client key, one watcher name, its own keep-alive connections. */
function client(key, watcher, sockets = 2) {
  return { key, watcher, agent: new Agent({ keepAlive: true, maxSockets: sockets, ca }) };
}

/** One POST; never throws: status 0 with a code when no answer came. ms: the time to the whole answer. */
function post(c, path, body, timeoutMs) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body);
    const started = performance.now();
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      resolve({ ...r, ms: performance.now() - started });
    };
    const req = request(new URL(path, url), {
      method: 'POST', agent: c.agent, ca, timeout: timeoutMs,
      headers: { authorization: `Bearer ${c.key}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('error', (e) => done({ status: 0, code: e.code ?? e.name }));
      res.on('end', () => {
        let json;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          json = undefined;
        }
        done({ status: res.statusCode, json, retryAfter: res.headers['retry-after'] });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('no answer in time'), { code: 'TIMEOUT' })));
    req.on('error', (e) => done({ status: 0, code: e.code ?? e.name }));
    req.end(payload);
  });
}

const answerLabel = (r) => (r.status === 0 ? `no answer (${r.code})` : `${r.status}${r.json?.error ? ` ${r.json.error}` : ''}`);
/** An answer after which the same request is sent again: no answer, 429, any 5xx (503 not_leader among them). */
const transient = (r) => r.status === 0 || r.status === 429 || r.status >= 500;

/** The answers of the phase that runs now, by route and status. */
let answers = new Map();

/**
 * Sends until an answer that is not transient, or giveUpMs passed: after 250 ms the first time, doubling to 2 s, with
 * up to 250 ms more at random (the protocol's 250 ms after not_leader, and a backoff for a database that is away).
 * ms: the time of the last try alone; tries: how many were sent.
 */
async function send(c, path, body, route, { timeoutMs = 40_000, giveUpMs = 240_000 } = {}) {
  const started = Date.now();
  for (let row = 0; ; row++) {
    const r = await post(c, path, body, timeoutMs);
    tally(answers, `${route} ${answerLabel(r)}`);
    if (!transient(r) || Date.now() - started > giveUpMs) return { ...r, tries: row + 1 };
    await sleep(Math.min(250 * 2 ** Math.min(row, 3), 2_000) + Math.random() * 250);
  }
}
const claimPath = (q) => `/v1/queues/${q}/next`;
const addPath = (q) => `/v1/queues/${q}/items`;
const completePath = (id) => `/v1/items/${id}/complete`;
const extendPath = (id) => `/v1/items/${id}/extend`;
const deferPath = (id) => `/v1/items/${id}/defer`;

/** Runs fn over 0..n-1, atOnce at a time. */
async function each(n, atOnce, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, n) }, async () => {
    while (next < n) await fn(next++);
  }));
}

/**
 * Adds count items (references prefix-0 ... , or from prefix-offset) in adds of perAdd (100) from the producers at once;
 * the add times. item(n) gives an item's other fields (a payload in place of { n }, a deferUntil).
 */
async function addItems(producers, queue, count, prefix, { perAdd = QUEUE_LIMITS.maxAddItems, item = () => ({}), offset = 0 } = {}) {
  const times = [];
  const batches = Math.ceil(count / perAdd);
  let added = 0;
  let skipped = 0;
  let next = 0;
  await Promise.all(producers.map(async (p) => {
    while (next < batches) {
      const b = next++;
      const from = b * perAdd;
      const items = [];
      for (let n = offset + from; n < offset + Math.min(count, from + perAdd); n++) items.push({ reference: `${prefix}-${n}`, payload: { n }, ...item(n) });
      const r = await send(p, addPath(queue), { items }, 'add');
      if (r.status !== 200) throw new Error(`an add to ${queue} was answered ${answerLabel(r)}`);
      times.push(r.ms);
      added += r.json.added.length;
      skipped += r.json.skipped.length;
    }
  }));
  return { times, added, skipped };
}

// ---- results

const result = {
  environment: {
    commit: env.GITHUB_SHA ?? null, runner: env.RUNNER_NAME ? `${env.RUNNER_OS} ${env.ImageOS ?? ''}`.trim() : null, cpus: cpus().length,
    memoryGiB: Math.round(totalmem() / 2 ** 30), node: process.version, postgres: env.RPA_QLOAD_POSTGRES ?? null,
    databasePoolMax: 10, sweep: SWEEP,
  },
  settings: { phases: PHASES, fill: FILL, deep: DEEP, dead: DEAD, failureItems: FAILURE_ITEMS, retentionSeconds: RETENTION_S, kneeSteps: KNEE_STEPS, kneeStepSeconds: KNEE_STEP_S },
  phases: {},
};
const failures = [];
const fail = (phase, message) => {
  failures.push(`${phase}: ${message}`);
  say(`FAIL ${phase}: ${message}`);
};
const check = (phase, ok, message) => {
  if (!ok) fail(phase, message);
  return ok;
};

/** The leader's memory and RPA Control's database connections, sampled every 2 s until stop(). */
function sampler(lead) {
  const s = { rss: [], conns: [] };
  let on = true;
  const running = (async () => {
    while (on) {
      const [r, c] = await Promise.all([rssMiB(lead), dbConnections().catch(() => null)]);
      if (r !== null) s.rss.push(r);
      if (c !== null) s.conns.push(c);
      await sleep(2_000);
    }
  })();
  return async () => {
    on = false;
    await running;
    return { rssMiB: s.rss.length ? { first: s.rss[0], peak: Math.max(...s.rss) } : null, dbConnectionsPeak: s.conns.length ? Math.max(...s.conns) : null };
  };
}

/**
 * Claimers that claim and complete (outcome done), recording every hand-out in `handed`. Each stops when until({ done,
 * empty }) says so (done: items completed by all; empty: this claimer's empty answers in a row), or at the deadline.
 * result: sent with every complete.
 */
async function drain({ phase, clients, queue, lockSeconds, max = 10, waitMs = 2_000, deadlineMs, until, handed, onDone, result: itemResult }) {
  const claimMs = [];
  const completeMs = [];
  const done = new Set();
  const lost = [];
  const unexpected = new Map();
  const deadline = Date.now() + deadlineMs;
  let hung = false;
  let withItems = 0;
  await Promise.all(clients.map(async (c) => {
    let empty = 0;
    while (!until({ done: done.size, empty })) {
      if (Date.now() > deadline) {
        hung = true;
        return;
      }
      const r = await send(c, claimPath(queue), { max, waitMs, lockSeconds, watcher: c.watcher, limit: max }, 'claim');
      if (r.status !== 200) {
        tally(unexpected, `claim ${answerLabel(r)}`);
        await sleep(1_000);
        continue;
      }
      claimMs.push(r.ms);
      const items = r.json.items;
      if (items.length === 0) {
        empty++;
        continue;
      }
      empty = 0;
      withItems++;
      for (const it of items) {
        handed.set(it.id, (handed.get(it.id) ?? 0) + 1);
        const cr = await send(c, completePath(it.id), { lockToken: it.lockToken, outcome: 'done', ...(itemResult ? { result: itemResult } : {}) }, 'complete');
        if (cr.status === 200) {
          completeMs.push(cr.ms);
          done.add(it.id);
          onDone?.(done.size);
        } else if (cr.status === 409) lost.push(it.id);
        else tally(unexpected, `complete ${answerLabel(cr)}`);
      }
    }
  }));
  if (hung) fail(phase, `the claimers did not finish within ${deadlineMs / 1000} s (${done.size} items done)`);
  return { claimMs, completeMs, done, lost, unexpected, withItems };
}

// ---- the phases

const keys = {};
let lead = 1;

/** A client key named name that reaches the queues, made with the admin command line; the key itself is masked. */
async function makeKey(name, queues) {
  const made = await admin(lead, 'key', 'create', '--queues', queues.join(','), '--name', name);
  const key = String(made.clientKey).split('@')[0];
  mask(key);
  keys[name] = key;
  return key;
}

/**
 * A work queue made with the admin command line, as an operator makes it; the JSON answer. It feeds a Windows pool of
 * its own name with the most runs at once RPA Queue takes, unless feeds names another; limit null: none given (the
 * second queue of a thing takes the limit set).
 */
async function makeQueue(name, feeds = `pool:${name}`, limit = QUEUE_TARGETS.maxRunsAtOnce) {
  return admin(lead, 'queue', 'create', name, '--feeds', feeds, ...(limit === null ? [] : ['--limit', String(limit)]));
}

async function phaseFill() {
  const phase = 'fill';
  // Two client keys, the producers shared between them in turn: the adds of one key take turns (one at a time).
  const k = [await makeKey('fill-1', ['fill']), await makeKey('fill-2', ['fill'])];
  const producers = Array.from({ length: PRODUCERS }, (_, i) => client(k[i % k.length], `p${i}`, 1));
  const stopSampling = sampler(lead);
  const t = Date.now();
  const add = await addItems(producers, 'fill', FILL, 'f');
  const tookMs = Date.now() - t;
  say(`fill: ${fmt(FILL)} items in ${seconds(tookMs)} s`);
  // The same reference from 10 producers at once, for 100 references.
  const dupProducers = Array.from({ length: DUPLICATE_PRODUCERS }, (_, i) => client(k[i % 2], `d${i}`, 1));
  let dupOk = 0;
  for (let r = 0; r < DUPLICATE_REFERENCES; r++) {
    const reference = `dup-${r}`;
    const got = await Promise.all(dupProducers.map((p, i) => send(p, addPath('fill'), { items: [{ reference, payload: { producer: i } }] }, 'add')));
    const added = got.flatMap((g) => g.json?.added ?? []);
    const skipped = got.flatMap((g) => g.json?.skipped ?? []);
    if (got.every((g) => g.status === 200) && added.length === 1 && skipped.length === DUPLICATE_PRODUCERS - 1 && skipped.every((s) => s.id === added[0].id)) dupOk++;
  }
  const sampled = await stopSampling();
  const counts = await statusCounts('fill');
  const dupRows = await sqlNumber("SELECT count(*) FROM items WHERE queue = 'fill' AND reference LIKE 'dup-%'");
  const distinctRefs = await sqlNumber("SELECT count(DISTINCT reference) FROM items WHERE queue = 'fill'");
  check(phase, add.added === FILL && add.skipped === 0, `the adds answered ${add.added} added and ${add.skipped} skipped, not ${FILL} and 0`);
  check(phase, counts.new === FILL + DUPLICATE_REFERENCES && Object.keys(counts).length === 1, `the queue holds ${JSON.stringify(counts)}, not ${FILL + DUPLICATE_REFERENCES} new`);
  check(phase, distinctRefs === FILL + DUPLICATE_REFERENCES, `${distinctRefs} distinct references`);
  check(phase, dupRows === DUPLICATE_REFERENCES, `${dupRows} items for ${DUPLICATE_REFERENCES} references added by ${DUPLICATE_PRODUCERS} producers each`);
  check(phase, dupOk === DUPLICATE_REFERENCES, `${DUPLICATE_REFERENCES - dupOk} of the ${DUPLICATE_REFERENCES} contested references were not one added and nine skipped with its id`);
  result.phases.fill = {
    items: FILL, producers: PRODUCERS, clientKeys: k.length, seconds: seconds(tookMs), itemsPerSecond: Math.round(FILL / (tookMs / 1000)), addsPerSecond: Math.round(add.times.length / (tookMs / 1000)),
    addMs: spread(add.times), contested: { references: DUPLICATE_REFERENCES, producersEach: DUPLICATE_PRODUCERS, endedAsOneItem: dupOk },
    ...sampled, answers: sortedObject(answers),
  };
}

async function phaseDrain() {
  const phase = 'drain';
  const ks = [];
  for (let i = 0; i < DRAIN_KEYS; i++) ks.push(await makeKey(`drain-${i + 1}`, ['fill']));
  const expected = (await statusCounts('fill')).new ?? 0;
  const clients = Array.from({ length: DRAIN_CLAIMERS }, (_, i) => client(ks[i % DRAIN_KEYS], `drain-${i}`, 1));
  const handed = new Map();
  const stopSampling = sampler(lead);
  const t = Date.now();
  const d = await drain({ phase, clients, queue: 'fill', lockSeconds: 300, deadlineMs: 1_800_000, handed, until: ({ done }) => done >= expected });
  const tookMs = Date.now() - t;
  const sampled = await stopSampling();
  say(`drain: ${fmt(d.done.size)} items in ${seconds(tookMs)} s`);
  const counts = await statusCounts('fill');
  const once = await sqlNumber("SELECT count(*) FROM items WHERE queue = 'fill' AND status = 'done' AND attempts = 1 AND outcome = 'done'");
  const twice = [...handed.values()].filter((n) => n > 1).length;
  check(phase, twice === 0, `${twice} items were handed out more than once`);
  check(phase, handed.size === expected, `${handed.size} distinct items handed out, not ${expected}`);
  check(phase, d.done.size === expected, `${d.done.size} items completed, not ${expected}`);
  check(phase, d.lost.length === 0, `${d.lost.length} completes were answered lock_lost`);
  check(phase, d.unexpected.size === 0, `unexpected answers: ${JSON.stringify(sortedObject(d.unexpected))}`);
  check(phase, counts.done === expected && Object.keys(counts).length === 1, `the queue holds ${JSON.stringify(counts)}, not ${expected} done`);
  check(phase, once === expected, `${once} items done at attempt 1, not ${expected}`);
  result.phases.drain = {
    items: expected, claimers: DRAIN_CLAIMERS, clientKeys: DRAIN_KEYS, claimMax: 10, seconds: seconds(tookMs), itemsPerSecond: Math.round(expected / (tookMs / 1000)),
    claimMs: spread(d.claimMs), completeMs: spread(d.completeMs), ...sampled, disk: await disk(), answers: sortedObject(answers),
  };
}

async function phasePoll() {
  const phase = 'poll';
  const cap = QUEUE_NEXT.maxWaitingClaims;
  const ks = [];
  for (let i = 0; i < POLL_KEYS; i++) ks.push(await makeKey(`poll-${i + 1}`, ['poll']));
  const producer = client(ks[0], 'poll-producer', 1);
  const idleRss = await rssMiB(lead);
  const idleConns = await dbConnections();
  // Each waiter keeps one claim waiting until it gets its item.
  const waiters = Array.from({ length: POLL_KEYS * cap }, (_, i) => ({ c: client(ks[i % POLL_KEYS], `poll-${i}`, 1), got: null, at: null }));
  let addedAt = null;
  const deadline = Date.now() + 180_000;
  const running = waiters.map(async (w) => {
    while (!w.got && Date.now() < deadline) {
      const r = await post(w.c, claimPath('poll'), { max: 1, waitMs: QUEUE_NEXT.maxWaitMs, lockSeconds: 300, watcher: w.c.watcher, limit: 1 }, 40_000);
      tally(answers, `claim ${answerLabel(r)}`);
      if (r.status === 200 && r.json.items.length === 1) {
        const it = r.json.items[0];
        w.got = it.id;
        w.at = performance.now();
        await send(w.c, completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
      } else if (r.status !== 200) await sleep(500);
    }
  });
  await sleep(5_000);
  const waitingRss = await rssMiB(lead);
  const waitingConns = await dbConnections();
  // The 101st waiting claim of a key.
  const over = await post(client(ks[0], 'poll-over', 1), claimPath('poll'), { max: 1, waitMs: 1_000, lockSeconds: 300, watcher: 'poll-over', limit: 1 }, 10_000);
  check(phase, over.status === 429 && over.json?.error === 'rate_limited' && over.retryAfter === '1', `the claim over ${cap} waiting on one key was answered ${answerLabel(over)}, Retry-After ${over.retryAfter}`);
  // One item per waiting claim, in adds of 100.
  addedAt = performance.now();
  await addItems([producer], 'poll', waiters.length, 'p');
  const addMs = performance.now() - addedAt;
  await Promise.all(running);
  const answered = waiters.filter((w) => w.got).map((w) => w.at - addedAt);
  const ids = new Set(waiters.map((w) => w.got).filter(Boolean));
  check(phase, answered.length === waiters.length, `${waiters.length - answered.length} of ${waiters.length} waiting claims got no item within 180 s`);
  check(phase, ids.size === answered.length, `${answered.length - ids.size} items went to two waiting claims`);
  result.phases.poll = {
    clientKeys: POLL_KEYS, waitingPerKey: cap, waiting: waiters.length, overCap: answerLabel(over),
    leaderRssMiB: { idle: idleRss, waiting: waitingRss }, dbConnections: { idle: idleConns, waiting: waitingConns },
    addAllMs: Math.round(addMs), answeredMsAfterFirstAdd: spread(answered), answers: sortedObject(answers),
  };
  say(`poll: ${answered.length} waiting claims answered, the last ${Math.round(Math.max(...answered))} ms after the first add`);
}

/**
 * Claimers that claim one item and complete it, each at most every 100 ms (a steady load beside what is measured),
 * recording when each claim that got an item was answered, and how long it took.
 */
function liveClaimers(clients, queue) {
  const samples = [];
  let on = true;
  const running = Promise.all(clients.map(async (c) => {
    while (on) {
      const pause = sleep(100);
      const r = await send(c, claimPath(queue), { max: 1, waitMs: 0, lockSeconds: 300, watcher: c.watcher, limit: 1 }, 'claim');
      if (r.status === 200 && r.json.items.length > 0) {
        samples.push({ at: Date.now(), ms: r.ms });
        for (const it of r.json.items) await send(c, completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
      }
      await pause;
    }
  }));
  return async () => {
    on = false;
    await running;
    return samples;
  };
}

async function phaseDead() {
  const phase = 'dead';
  const k = await makeKey('dead-1', [...DEAD_QUEUES, 'live']);
  const producers = Array.from({ length: 4 }, (_, i) => client(k, `dead-producer-${i}`, 1));
  // DEAD items in order over the dead queues, DEAD_QUEUE_ITEMS in each but the last; the references stay x-0 ... x-(DEAD-1).
  for (const [q, queue] of DEAD_QUEUES.entries()) {
    await addItems(producers, queue, Math.min(DEAD_QUEUE_ITEMS, DEAD - q * DEAD_QUEUE_ITEMS), 'x', { offset: q * DEAD_QUEUE_ITEMS });
  }
  await addItems(producers, 'live', 50_000, 'l');
  // A dying claimer holds QUEUE_NEXT.maxLimit items of one dead queue (DEAD_QUEUE_ITEMS is a whole number of them).
  const dying = Array.from({ length: DEAD_CLAIMERS }, (_, i) => ({ c: client(k, `dead-${i}`, 1), queue: DEAD_QUEUES[Math.floor((i * QUEUE_NEXT.maxLimit) / DEAD_QUEUE_ITEMS)] }));
  const claimed = new Set();
  await each(dying.length, 20, async (i) => {
    const { c, queue } = dying[i];
    for (let n = 0; n < QUEUE_NEXT.maxLimit / QUEUE_NEXT.maxItems; n++) {
      const r = await send(c, claimPath(queue), { max: QUEUE_NEXT.maxItems, waitMs: 0, lockSeconds: DEAD_LOCK_S, watcher: c.watcher, limit: QUEUE_NEXT.maxLimit }, 'claim');
      for (const it of r.json?.items ?? []) claimed.add(it.id);
    }
  });
  const claimedAt = Date.now();
  check(phase, claimed.size === DEAD, `the dying claimers got ${claimed.size} items, not ${DEAD}`);
  say(`dead: ${fmt(claimed.size)} items claimed for ${DEAD_LOCK_S} s by claimers that never complete them`);
  const live = Array.from({ length: LIVE_CLAIMERS }, (_, i) => client(k, `live-${i}`, 1));
  const stopLive = liveClaimers(live, 'live');
  const stopSampling = sampler(lead);
  // The review count, every second, until all are in review or the deadline.
  const series = [];
  const deadline = claimedAt + DEAD_LOCK_S * 1000 + Math.ceil(DEAD / SWEEP.batch) * SWEEP.intervalMs * 3 + 60_000;
  for (;;) {
    const n = await sqlNumber(`SELECT count(*) FROM items WHERE ${DEAD_IN} AND status = 'review'`);
    series.push({ at: Date.now(), n });
    if (n >= DEAD || Date.now() > deadline) break;
    await sleep(1_000);
  }
  const samples = await stopLive();
  const sampled = await stopSampling();
  const firstAt = series.find((s) => s.n > 0)?.at ?? null;
  const allAt = series.find((s) => s.n >= DEAD)?.at ?? null;
  const counts = await statusCounts(DEAD_QUEUES);
  const noOutcome = await sqlNumber(`SELECT count(*) FROM items WHERE ${DEAD_IN} AND status = 'review' AND outcome IS NULL`);
  const events = await sqlNumber(`SELECT count(*) FROM audit_outbox WHERE event->>'event' = 'queue.item.review' AND event->>'reason' = 'lock_expired' AND event->>'queue' IN (${DEAD_QUEUES.map((q) => `'${q}'`).join(', ')})`);
  // A sweeper batch is one transaction and writes its now() as updated_at on every item it moves: the batches, exactly.
  // Batches less than 2.5 s apart are one round's (a job takes at most 2 s and a batch; rounds start 5 s apart).
  const batches = (await sql(`SELECT round(extract(epoch FROM updated_at) * 1000), count(*) FROM items WHERE ${DEAD_IN} AND status = 'review' GROUP BY updated_at ORDER BY updated_at`))
    .split('\n').filter(Boolean).map((l) => l.split('|').map(Number)).map(([at, n]) => ({ at, n }));
  const rounds = [];
  for (const b of batches) {
    const last = rounds.at(-1);
    if (last && b.at - last.lastAt < 2_500) {
      last.n += b.n;
      last.batches++;
      last.lastAt = b.at;
    } else rounds.push({ n: b.n, batches: 1, firstAt: b.at, lastAt: b.at });
  }
  const roundGaps = rounds.slice(1).map((r, i) => r.firstAt - rounds[i].firstAt);
  check(phase, counts.review === DEAD && Object.keys(counts).length === 1, `the queue holds ${JSON.stringify(counts)}, not ${DEAD} in review`);
  check(phase, noOutcome === DEAD, `${noOutcome} of the items in review have no outcome (reason lock_expired), not ${DEAD}`);
  check(phase, events === DEAD, `${events} queue.item.review events with reason lock_expired, not ${DEAD}`);
  check(phase, batches.every((b) => b.n <= SWEEP.batch), `a sweeper batch moved ${Math.max(...batches.map((b) => b.n))} items, more than its ${SWEEP.batch}`);
  check(phase, rounds.every((r) => r.batches <= SWEEP.batchesPerRound), `a sweeper round took ${Math.max(...rounds.map((r) => r.batches))} batches, more than its ${SWEEP.batchesPerRound}`);
  const before = samples.filter((s) => firstAt === null || s.at < firstAt).map((s) => s.ms);
  const during = samples.filter((s) => firstAt !== null && s.at >= firstAt && (allAt === null || s.at <= allAt)).map((s) => s.ms);
  result.phases.dead = {
    items: DEAD, queues: DEAD_QUEUES.length, dyingClaimers: DEAD_CLAIMERS, lockSeconds: DEAD_LOCK_S, inReview: counts.review ?? 0, reviewEvents: events,
    firstInReviewSecondsAfterClaim: firstAt ? seconds(firstAt - claimedAt) : null, allInReviewSecondsAfterClaim: allAt ? seconds(allAt - claimedAt) : null,
    sweeperBatches: batches.length, itemsPerBatchMax: batches.length ? Math.max(...batches.map((b) => b.n)) : null,
    sweeperRounds: rounds.length, itemsPerRound: rounds.length ? { max: Math.max(...rounds.map((r) => r.n)), min: Math.min(...rounds.map((r) => r.n)) } : null,
    batchesPerRoundMax: rounds.length ? Math.max(...rounds.map((r) => r.batches)) : null, msBetweenRounds: spread(roundGaps),
    liveClaimMs: { beforeTheSweep: spread(before), duringTheSweep: spread(during) }, liveClaimers: LIVE_CLAIMERS, ...sampled, answers: sortedObject(answers),
  };
  say(`dead: ${fmt(counts.review ?? 0)} in review after ${rounds.length} sweeper rounds of ${batches.length} batches`);
}

/** A drain with a failure in its middle (pg, failover): what both have in common, and the invariants they share. */
async function failureDrain({ phase, queue, keyNames, replicas, onMiddle }) {
  const ks = [];
  for (const name of keyNames) ks.push(await makeKey(name, [queue]));
  const producers = Array.from({ length: 4 }, (_, i) => client(ks[i % ks.length], `${phase}-producer-${i}`, 1));
  await addItems(producers, queue, FAILURE_ITEMS, phase);
  const clients = Array.from({ length: FAILURE_CLAIMERS }, (_, i) => client(ks[i % ks.length], `${phase}-${i}`, 1));
  const handed = new Map();
  let middle = null;
  const doneTimes = [];
  const t = Date.now();
  const d = await drain({
    phase, clients, queue, lockSeconds: FAILURE_LOCK_S, deadlineMs: 900_000, handed,
    // Once the failure happened, a claimer stops after 3 empty answers in a row (nothing new is left to claim).
    until: ({ empty }) => middle !== null && middle.finished && empty >= 3,
    onDone: (n) => {
      doneTimes.push(Date.now());
      if (middle === null && n >= FAILURE_ITEMS / 3) {
        middle = { at: Date.now(), finished: false };
        onMiddle().then((info) => Object.assign(middle, info, { finished: true }), (e) => {
          fail(phase, `the failure could not be made: ${e.message}`);
          middle.finished = true;
        });
      }
    },
  });
  const tookMs = Date.now() - t;
  // Items whose claim was answered to no one: in progress until their lock runs out, then in review.
  const settleBy = Date.now() + FAILURE_LOCK_S * 1000 + 120_000;
  let counts = await statusCounts(queue);
  while ((counts.in_progress ?? 0) > 0 && Date.now() < settleBy) {
    await sleep(2_000);
    counts = await statusCounts(queue);
  }
  const doneDb = counts.done ?? 0;
  const review = counts.review ?? 0;
  const reviewIds = review === 0 ? [] : (await sql(`SELECT id FROM items WHERE queue = '${queue}' AND status = 'review'`)).split('\n').filter(Boolean);
  const reviewSeen = reviewIds.filter((id) => handed.has(id)).length;
  // The longest time without a complete from the failure on: how long the claimers stood still.
  let stallMs = null;
  if (middle) {
    const after = doneTimes.filter((x) => x >= middle.at - 1_000);
    stallMs = 0;
    for (let i = 1; i < after.length; i++) stallMs = Math.max(stallMs, after[i] - after[i - 1]);
    if (after.length > 0) stallMs = Math.max(stallMs, after[0] - middle.at);
  }
  const reviewNoOutcome = await sqlNumber(`SELECT count(*) FROM items WHERE queue = '${queue}' AND status = 'review' AND outcome IS NULL`);
  const twice = [...handed.values()].filter((n) => n > 1).length;
  check(phase, middle !== null, 'the drain ended before the failure was made');
  check(phase, (counts.new ?? 0) === 0 && (counts.in_progress ?? 0) === 0, `left in the queue: ${JSON.stringify(counts)}`);
  check(phase, doneDb + review === FAILURE_ITEMS, `done ${doneDb} and review ${review} are not the ${FAILURE_ITEMS} items`);
  check(phase, doneDb === d.done.size, `the database holds ${doneDb} done, the clients completed ${d.done.size}`);
  check(phase, twice === 0, `${twice} items were handed out more than once`);
  check(phase, reviewNoOutcome === review, `${review - reviewNoOutcome} items in review have an outcome`);
  check(phase, reviewSeen === 0, `${reviewSeen} items a claimer received ended in review (their complete did not get through)`);
  check(phase, d.lost.length === 0, `${d.lost.length} completes were answered lock_lost`);
  return {
    items: FAILURE_ITEMS, claimers: FAILURE_CLAIMERS, lockSeconds: FAILURE_LOCK_S, seconds: seconds(tookMs), done: doneDb,
    inReviewAfterTheLock: review, failureAfterDone: Math.round(FAILURE_ITEMS / 3),
    longestWithoutACompleteSeconds: stallMs === null ? null : seconds(stallMs),
    claimMs: spread(d.claimMs), completeMs: spread(d.completeMs), unexpected: sortedObject(d.unexpected), middle, replicas,
  };
}

async function phasePg() {
  const phase = 'pg';
  const before = await docker('inspect', '-f', '{{.RestartCount}}', replica(lead));
  const r = await failureDrain({
    phase, queue: 'pg', keyNames: ['pg-1', 'pg-2'], replicas: 1,
    onMiddle: async () => {
      say('pg: PostgreSQL restarts now');
      const t = Date.now();
      await docker('restart', '-t', '10', DB);
      const restartedS = seconds(Date.now() - t);
      // RPA Control leads again on its own: no one tells it.
      const t2 = Date.now();
      await leader([lead], 120_000);
      return { databaseRestartSeconds: restartedS, leadingAgainSecondsAfterRestart: seconds(Date.now() - t2) };
    },
  });
  const after = await docker('inspect', '-f', '{{.RestartCount}}', replica(lead));
  r.controlRestarts = Number(after) - Number(before);
  check(phase, r.controlRestarts === 0, `RPA Control's container restarted ${r.controlRestarts} times: the process did not live through the database's restart`);
  result.phases.pg = { ...r, answers: sortedObject(answers) };
  say(`pg: ${fmt(r.done)} done, ${fmt(r.inReviewAfterTheLock)} in review after their lock`);
}

async function phaseRetention() {
  const phase = 'retention';
  const k = await makeKey('retention-1', ['retention']);
  const producers = Array.from({ length: 4 }, (_, i) => client(k, `retention-producer-${i}`, 1));
  await addItems(producers, 'retention', 50_000, 'r');
  const doneBefore = await sqlNumber("SELECT count(*) FROM items WHERE queue = 'fill' AND status = 'done'");
  const reviewBefore = await sqlNumber(`SELECT count(*) FROM items WHERE ${DEAD_IN} AND status = 'review'`);
  // 31 days back: the queues' retention is 30 days, the least it can be is 1 day.
  const t0 = Date.now();
  await sql(`UPDATE items SET updated_at = now() - interval '31 days' WHERE queue = 'fill' OR ${DEAD_IN}`);
  const backdateS = seconds(Date.now() - t0);
  const live = Array.from({ length: LIVE_CLAIMERS }, (_, i) => client(k, `retention-live-${i}`, 1));
  const stopLive = liveClaimers(live, 'retention');
  const stopSampling = sampler(lead);
  const series = [];
  const started = Date.now();
  while (Date.now() - started < RETENTION_S * 1000) {
    series.push({ at: Date.now(), n: await sqlNumber("SELECT count(*) FROM items WHERE queue = 'fill'") });
    await sleep(1_000);
  }
  const samples = await stopLive();
  const sampled = await stopSampling();
  const deleted = doneBefore - series.at(-1).n;
  const deltas = [];
  // Samples less than 2.5 s apart see at most one round's deletes (a job takes at most 2 s and a batch).
  for (let i = 1; i < series.length; i++) if (series[i].at - series[i - 1].at < 2_500) deltas.push(series[i - 1].n - series[i].n);
  const reviewAfter = await sqlNumber(`SELECT count(*) FROM items WHERE ${DEAD_IN} AND status = 'review'`);
  const kept = await statusCounts('fill');
  const liveDone = await sqlNumber("SELECT count(*) FROM items WHERE queue = 'retention' AND status = 'done'");
  const liveCompleted = answers.get('complete 200') ?? 0;
  check(phase, reviewAfter === reviewBefore, `items in review past retention: ${reviewBefore} before, ${reviewAfter} after (review is kept)`);
  check(phase, Object.keys(kept).every((s) => s === 'done'), `the filled queue holds ${JSON.stringify(kept)}`);
  const perRound = SWEEP.batch * SWEEP.batchesPerRound;
  check(phase, deltas.every((n) => n <= perRound), `${Math.max(...deltas)} items deleted between two samples, more than one round's ${perRound}`);
  check(phase, liveDone === liveCompleted, `items done within retention were deleted: ${liveCompleted} completed, ${liveDone} done in the database`);
  const perSecond = deleted / RETENTION_S;
  result.phases.retention = {
    pastRetention: doneBefore, backdateSeconds: backdateS, measuredSeconds: RETENTION_S, deleted, deletedPerSecond: Math.round(perSecond),
    maxDeletedBetweenSamples: deltas.length ? Math.max(...deltas) : null,
    minutesToDeleteAllAtThisRate: perSecond > 0 ? Math.round((doneBefore / perSecond / 60) * 10) / 10 : null,
    reviewKept: reviewAfter, liveClaimMs: spread(samples.map((s) => s.ms)), ...sampled, answers: sortedObject(answers),
  };
  say(`retention: ${fmt(deleted)} deleted in ${RETENTION_S} s`);
}

async function phaseDeep() {
  const phase = 'deep';
  const k = await makeKey('deep-1', ['deep']);
  const clients = Array.from({ length: 10 }, (_, i) => client(k, `deep-${i}`, 1));
  const insert = async (n) => {
    const t = Date.now();
    await sql(`INSERT INTO items (queue, payload, status) SELECT 'deep', jsonb_build_object('n', g), 'new' FROM generate_series(1, ${n}) g`);
    return seconds(Date.now() - t);
  };
  /** DEEP_SAMPLE claims of one item, each completed; the claim times, the first 100 apart. */
  const sample = async () => {
    const times = [];
    let n = 0;
    await Promise.all(clients.map(async (c) => {
      while (n < DEEP_SAMPLE) {
        n++;
        const r = await send(c, claimPath('deep'), { max: 1, waitMs: 0, lockSeconds: 300, watcher: c.watcher, limit: 1 }, 'claim');
        if (r.status !== 200 || r.json.items.length !== 1) {
          fail(phase, `a claim with items waiting was answered ${answerLabel(r)} with ${r.json?.items?.length ?? 0} items`);
          return;
        }
        times.push(r.ms);
        const it = r.json.items[0];
        await send(c, completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
      }
    }));
    return { first100: spread(times.slice(0, 100)), all: spread(times) };
  };
  const metricsMs = async () => (await metrics(lead)).ms;
  const dead = async () => sqlNumber("SELECT n_dead_tup FROM pg_stat_user_tables WHERE relname = 'items'");
  const out = {};
  out.insertReadySeconds = await insert(DEEP_READY);
  out.ready = { waiting: DEEP_READY, claimMs: await sample(), metricsReadMs: await metricsMs() };
  out.insertDeepSeconds = await insert(DEEP);
  out.deep = { waiting: DEEP + DEEP_READY - DEEP_SAMPLE, claimMs: await sample(), metricsReadMs: await metricsMs() };
  // Those items done, as a drain would leave them (one UPDATE: dead row versions and dead entries in the claim index,
  // as a million claims and completes would leave them), then fresh items to claim.
  const t = Date.now();
  await sql("UPDATE items SET status = 'done', outcome = 'done', attempts = 1, updated_at = now() WHERE queue = 'deep' AND status = 'new'");
  out.markDoneSeconds = seconds(Date.now() - t);
  out.deadRowVersionsAfter = await dead();
  out.insertFreshSeconds = await insert(DEEP_READY);
  out.doneNotSwept = { done: await sqlNumber("SELECT count(*) FROM items WHERE queue = 'deep' AND status = 'done'"), waiting: DEEP_READY, claimMs: await sample(), metricsReadMs: await metricsMs() };
  out.deadRowVersionsAtTheEnd = await dead();
  out.answers = sortedObject(answers);
  result.phases.deep = out;
  say(`deep: claim p50 ${out.ready.claimMs.all?.p50} ms (10k), ${out.deep.claimMs.all?.p50} ms (1M waiting), ${out.doneNotSwept.claimMs.all?.p50} ms (1M done)`);
}

/**
 * The most items in progress across queues, read in the database every SHARED_SAMPLE_MS for forMs: { peak, reads }. One
 * psql session; its DO block reads each count under a snapshot of its own (READ COMMITTED), so each read is a state the
 * database committed.
 */
async function inProgressPeak(queues, forMs) {
  const row = await sql(`CREATE TEMP TABLE in_progress_peak (peak int, reads int);
DO $$
DECLARE
  most int := 0;
  taken int := 0;
  n int;
  stop_at timestamptz := clock_timestamp() + make_interval(secs => ${forMs / 1000});
BEGIN
  WHILE clock_timestamp() < stop_at LOOP
    SELECT count(*) INTO n FROM items WHERE queue IN (${queues.map((q) => `'${q}'`).join(', ')}) AND status = 'in_progress';
    most := greatest(most, n);
    taken := taken + 1;
    PERFORM pg_sleep(${SHARED_SAMPLE_MS / 1000});
  END LOOP;
  INSERT INTO in_progress_peak VALUES (most, taken);
END $$;
SELECT peak, reads FROM in_progress_peak`);
  const [peak, reads] = row.split('|').map(Number);
  return { peak, reads };
}

async function phaseShared() {
  const phase = 'shared';
  const apart = ['shared-apart-a', 'shared-apart-b'];
  const together = ['shared-a', 'shared-b'];
  const feeds = 'pool:shared';
  for (const q of apart) await makeQueue(q);
  await makeQueue(together[0], feeds);
  // The second queue of a thing gives no limit: it takes the one set.
  const second = await makeQueue(together[1], feeds, null);
  check(phase, second.feeds === feeds && second.limit === QUEUE_TARGETS.maxRunsAtOnce, `the second queue that feeds ${feeds} was made feeding ${second.feeds} at ${second.limit} runs at once, not at ${QUEUE_TARGETS.maxRunsAtOnce}`);
  const queues = [...apart, ...together];
  const ks = [await makeKey('shared-1', queues), await makeKey('shared-2', queues)];
  const producers = Array.from({ length: 4 }, (_, i) => client(ks[i % 2], `shared-producer-${i}`, 1));
  const handed = new Map();
  let added = 0;
  let completed = 0;
  const steps = [];
  /** SHARED_CLAIMERS claimers on each queue of pair for SHARED_STEP_S, the database read meanwhile. oneThing: the pair feeds one thing, whose limit is limit. */
  const step = async (name, pair, feedsText, limit, oneThing) => {
    // Each queue topped up to SHARED_READY, the two at once, so that their items' ready times interleave (a free place
    // goes to the queue whose next item has been ready longest).
    const tops = await Promise.all(pair.map(async (q, j) => {
      const missing = SHARED_READY - ((await statusCounts(q)).new ?? 0);
      if (missing <= 0) return 0;
      const a = await addItems(producers.filter((_, i) => i % pair.length === j), q, missing, `${name}-${q}`);
      check(phase, a.added === missing && a.skipped === 0, `${name}: a top-up of ${q} answered ${a.added} added and ${a.skipped} skipped, not ${missing} and 0`);
      return a.added;
    }));
    added += tops.reduce((x, y) => x + y, 0);
    answers = new Map();
    const clients = pair.map((q) => Array.from({ length: SHARED_CLAIMERS }, (_, i) => client(ks[i % 2], `${name}-${q}-${i}`, 1)));
    // Read from before the first claim until after the last can have ended (its wait, then its completes).
    const reading = inProgressPeak(pair, SHARED_STEP_S * 1000 + 6_000);
    await sleep(1_000);
    const t = Date.now();
    const to = t + SHARED_STEP_S * 1000;
    const per = await Promise.all(pair.map((queue, j) => drain({
      phase, clients: clients[j], queue, lockSeconds: 300, deadlineMs: SHARED_STEP_S * 1000 + 120_000, handed, until: () => Date.now() >= to,
    })));
    const tookS = (Date.now() - t) / 1000;
    const read = await reading;
    for (const c of clients.flat()) c.agent.destroy();
    const items = per.reduce((n, d) => n + d.done.size, 0);
    completed += items;
    const left = await statusCounts(pair);
    const ready = {};
    for (const q of pair) ready[q] = (await statusCounts(q)).new ?? 0;
    if (oneThing) check(phase, read.peak <= limit, `${name}: ${read.peak} items in progress across ${pair.join(' and ')} at one read of the database, above the limit of ${limit} runs at once`);
    check(phase, items > 0, `${name}: no item was handed out in ${SHARED_STEP_S} s`);
    check(phase, (left.in_progress ?? 0) === 0, `${name}: ${left.in_progress} items left in progress`);
    for (const [j, d] of per.entries()) {
      check(phase, d.lost.length === 0, `${name}, ${pair[j]}: ${d.lost.length} completes were answered lock_lost`);
      check(phase, d.unexpected.size === 0, `${name}, ${pair[j]}: unexpected answers ${JSON.stringify(sortedObject(d.unexpected))}`);
    }
    const claims = per.reduce((n, d) => n + d.claimMs.length, 0);
    const s = {
      step: name, feeds: feedsText, oneThing, limit, claimers: pair.length * SHARED_CLAIMERS, seconds: Math.round(tookS * 10) / 10,
      claimsPerSecond: Math.round(claims / tookS), claimsWithItemsPerSecond: Math.round(per.reduce((n, d) => n + d.withItems, 0) / tookS), itemsPerSecond: Math.round(items / tookS),
      itemsByQueue: Object.fromEntries(pair.map((q, j) => [q, per[j].done.size])), readyAtTheEnd: ready,
      claimMs: spread(per.flatMap((d) => d.claimMs)), completeMs: spread(per.flatMap((d) => d.completeMs)),
      inProgressPeak: read.peak, databaseReads: read.reads, answers: sortedObject(answers),
    };
    steps.push(s);
    say(`shared ${name}: ${fmt(s.claimsPerSecond)} claims/s, ${fmt(s.itemsPerSecond)} items/s (${pair.map((q, j) => `${q} ${fmt(per[j].done.size)}`).join(', ')}); in progress at most ${read.peak} (limit ${fmt(limit)}${oneThing ? ', shared' : ' each'})`);
  };
  await step('apart', apart, apart.map((q) => `pool:${q}`).join(', '), QUEUE_TARGETS.maxRunsAtOnce, false);
  await step('high', together, feeds, QUEUE_TARGETS.maxRunsAtOnce, true);
  const set = await admin(lead, 'feeds', 'set', feeds, '--limit', String(SHARED_LOW_LIMIT));
  check(phase, set.changed === true && set.limit === SHARED_LOW_LIMIT, `feeds set ${feeds} --limit ${SHARED_LOW_LIMIT} answered ${JSON.stringify(set)}`);
  await step('low', together, feeds, SHARED_LOW_LIMIT, true);
  for (const c of producers) c.agent.destroy();
  let once = 0;
  for (const q of queues) once += await done1(q);
  check(phase, handedTwice(handed) === 0, `${handedTwice(handed)} items were handed out more than once`);
  check(phase, handed.size === completed, `${handed.size} items handed out, ${completed} completed`);
  check(phase, once === completed, `the database holds ${once} done at attempt 1, the clients completed ${completed}`);
  result.phases.shared = { itemsAdded: added, itemsCompleted: completed, steps };
}

async function phaseFailover() {
  const phase = 'failover';
  await compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '300', '--scale', 'control=2', 'control', 'control-lb');
  const first = await leader([1, 2]);
  lead = first;
  const other = 3 - first;
  const epochBefore = await sqlNumber('SELECT epoch FROM leader');
  say(`failover: two replicas, replica ${first} leads under epoch ${epochBefore}`);
  const r = await failureDrain({
    phase, queue: 'failover', keyNames: ['failover-1', 'failover-2'], replicas: 2,
    onMiddle: async () => {
      say(`failover: replica ${first}, the leader, is killed now`);
      const t = Date.now();
      await docker('kill', replica(first));
      const next = await leader([other], 120_000);
      return { killed: first, otherLedSecondsAfterTheKill: seconds(Date.now() - t), leader: next };
    },
  });
  lead = other;
  const epochAfter = await sqlNumber('SELECT epoch FROM leader');
  const nowLeading = await leading([1, 2]);
  check(phase, epochAfter === epochBefore + 1, `the epoch went from ${epochBefore} to ${epochAfter}, not up by one`);
  check(phase, nowLeading.length === 1 && nowLeading[0] === other, `leading at the end: ${nowLeading.join(', ') || 'none'}, not replica ${other} alone`);
  result.phases.failover = { ...r, epoch: { before: epochBefore, after: epochAfter }, answers: sortedObject(answers) };
  say(`failover: ${fmt(r.done)} done, ${fmt(r.inReviewAfterTheLock)} in review after their lock`);
}

// ---- the limits: what was busy

const LB = `${project}-control-lb-1`;

async function createQueues(names) {
  for (const q of names) await makeQueue(q);
}

/** CPU time a container used since it started, in microseconds (cpu.stat of its cgroup), or null. */
async function cpuUsec(container) {
  try {
    const m = /^usage_usec (\d+)$/m.exec(await docker('exec', container, 'cat', '/sys/fs/cgroup/cpu.stat'));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** The host's CPU time in clock ticks, idle and all (/proc/stat), or null where there is none. */
function hostTicks() {
  try {
    const n = readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    return { idle: n[3] + (n[4] ?? 0), total: n.reduce((a, b) => a + b, 0) };
  } catch {
    return null;
  }
}

/** RPA Control's resident memory now and its peak since it started (VmRSS and VmHWM of its process), in MiB. */
async function memoryOf(i) {
  try {
    const text = await docker('exec', replica(i), 'cat', '/proc/1/status');
    const mib = (name) => {
      const m = new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(text);
      return m ? Math.round(Number(m[1]) / 102.4) / 10 : null;
    };
    return { rss: mib('VmRSS'), peak: mib('VmHWM') };
  } catch {
    return { rss: null, peak: null };
  }
}

/** A container's memory limit in MiB (memory.max of its cgroup), or null when it has none. */
async function memoryLimitMiB(container) {
  try {
    const text = (await docker('exec', container, 'cat', '/sys/fs/cgroup/memory.max')).trim();
    return /^\d+$/.test(text) ? Math.round(Number(text) / 2 ** 20) : null;
  } catch {
    return null;
  }
}

/** RPA Control's containers that died, were killed for memory or started since `since` (docker events), as lines. */
async function controlEvents(since) {
  try {
    const text = await docker('events', '--since', since, '--until', new Date().toISOString(), '--filter', 'type=container',
      '--filter', `label=com.docker.compose.project=${project}`, '--filter', 'label=com.docker.compose.service=control',
      '--filter', 'event=die', '--filter', 'event=oom', '--filter', 'event=start', '--format', '{{.Actor.Attributes.name}} {{.Action}} {{.Actor.Attributes.exitCode}}');
    return text.split('\n').map((l) => l.trim()).filter(Boolean);
  } catch (e) {
    return [`docker events failed: ${e.message.slice(0, 120)}`];
  }
}

/**
 * What was busy while a load ran, from now until the returned stop(): the CPU of RPA Control's leader, PostgreSQL and
 * the balancer (cores: CPU time over wall time, from their cgroups), of this process, and the host's busy share of all
 * its CPUs; every second, RPA Control's database connections in a query or a transaction (pg_stat_activity, any state
 * but idle) with what each waited on, and the leader's memory.
 */
function busy(i) {
  const t0 = performance.now();
  const host0 = hostTicks();
  const self0 = process.cpuUsage();
  const containers = () => Promise.all([cpuUsec(replica(i)), cpuUsec(DB), cpuUsec(LB)]);
  const first = containers();
  const inUse = [];
  const waits = new Map();
  const rss = [];
  let on = true;
  const running = (async () => {
    while (on) {
      const t = performance.now();
      const [rows, m] = await Promise.all([
        sql("SELECT state, coalesce(wait_event_type, '-') || ':' || coalesce(wait_event, '-'), count(*) FROM pg_stat_activity WHERE datname = 'rpa_control' AND usename = 'rpa_control' AND pid <> pg_backend_pid() GROUP BY 1, 2").catch(() => null),
        memoryOf(i),
      ]);
      if (rows !== null) {
        let n = 0;
        for (const [state, wait, count] of rows.split('\n').filter(Boolean).map((l) => l.split('|'))) {
          if (state === 'idle') continue;
          n += Number(count);
          tally(waits, `${state} ${wait}`, Number(count));
        }
        inUse.push(n);
      }
      if (m.rss !== null) rss.push(m.rss);
      await sleep(Math.max(0, 1_000 - (performance.now() - t)));
    }
  })();
  return async () => {
    on = false;
    await running;
    const wallUs = (performance.now() - t0) * 1000;
    const a = await first;
    const b = await containers();
    const host1 = hostTicks();
    const self = process.cpuUsage(self0);
    const cores = (k) => (a[k] === null || b[k] === null ? null : Math.round(((b[k] - a[k]) / wallUs) * 100) / 100);
    return {
      cpuCores: {
        control: cores(0), postgres: cores(1), balancer: cores(2), generator: Math.round(((self.user + self.system) / wallUs) * 100) / 100,
        hostBusyShare: host0 && host1 && host1.total > host0.total ? Math.round((1 - (host1.idle - host0.idle) / (host1.total - host0.total)) * 100) / 100 : null,
      },
      dbInUse: inUse.length ? {
        mean: Math.round((inUse.reduce((x, y) => x + y, 0) / inUse.length) * 10) / 10, max: Math.max(...inUse),
        atPoolMaxShare: Math.round((inUse.filter((n) => n >= POOL_MAX).length / inUse.length) * 100) / 100, samples: inUse.length,
      } : null,
      dbWaits: sortedObject(waits),
      leaderRssPeakMiB: rss.length ? Math.max(...rss) : null,
    };
  };
}

/** How long RPA Control took to answer each kind of queue request between two times, by its own log (field ms). */
const KINDS = [[/\/next$/, 'claim'], [/\/items$/, 'add'], [/\/complete$/, 'complete'], [/\/extend$/, 'extend'], [/\/defer$/, 'defer']];
async function serverMs(i, since, until) {
  let text;
  try {
    const r = await execFileP('docker', ['logs', '--since', since, '--until', until, replica(i)], { maxBuffer: 1 << 30 });
    text = r.stdout + r.stderr;
  } catch {
    return null;
  }
  const by = new Map();
  for (const line of text.split('\n')) {
    if (!line.includes('"msg":"request"')) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const kind = KINDS.find(([re]) => re.test(String(j.path)))?.[1];
    if (!kind || typeof j.ms !== 'number') continue;
    if (!by.has(kind)) by.set(kind, []);
    by.get(kind).push(j.ms);
  }
  return Object.fromEntries([...by].map(([k, v]) => [k, spread(v)]));
}

/** Claim tries (index scans of the claim index: one per try) and transactions of RPA Control's database, as last reported. */
const claimTries = () => sqlNumber("SELECT idx_scan FROM pg_stat_user_indexes WHERE indexrelname = 'items_claim_idx'");
const transactions = () => sqlNumber("SELECT xact_commit + xact_rollback FROM pg_stat_database WHERE datname = 'rpa_control'");

/** A JSON object of exactly `bytes` bytes as compact JSON text, {"d":"..."}, its text random (it does not compress). */
function blob(bytes) {
  const n = bytes - 8;
  const value = { d: randomBytes(Math.ceil((n * 3) / 4) + 3).toString('base64').slice(0, n) };
  if (Buffer.byteLength(JSON.stringify(value)) !== bytes) throw new Error(`a payload of ${bytes} bytes came out as ${Buffer.byteLength(JSON.stringify(value))}`);
  return value;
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
const disk = async () => ({ items: await diskOf('items'), auditOutbox: await diskOf('audit_outbox') });

const done1 = (queue) => sqlNumber(`SELECT count(*) FROM items WHERE queue = '${queue}' AND status = 'done' AND attempts = 1 AND outcome = 'done'`);
const handedTwice = (handed) => [...handed.values()].filter((n) => n > 1).length;

/** The invariants of a drain of `expected` items of one queue (as phaseDrain's), as problems; none when they held. */
async function drainProblems(queue, d, handed, expected) {
  const problems = [];
  const counts = await statusCounts(queue);
  const once = await done1(queue);
  const twice = handedTwice(handed);
  if (twice) problems.push(`${twice} items handed out more than once`);
  if (handed.size !== expected) problems.push(`${handed.size} distinct items handed out, not ${expected}`);
  if (d.done.size !== expected) problems.push(`${d.done.size} items completed, not ${expected}`);
  if (d.lost.length) problems.push(`${d.lost.length} completes answered lock_lost`);
  if (d.unexpected.size) problems.push(`unexpected answers ${JSON.stringify(sortedObject(d.unexpected))}`);
  if (counts.done !== expected || Object.keys(counts).length !== 1) problems.push(`the queue holds ${JSON.stringify(counts)}, not ${expected} done`);
  if (once !== expected) problems.push(`${once} items done at attempt 1, not ${expected}`);
  return problems;
}

// ---- the limits: the phases

async function phaseKnee() {
  const phase = 'knee';
  await createQueues(['knee', 'knee-idle']);
  const keyCount = Math.ceil(Math.max(...KNEE_STEPS, ...KNEE_IDLE_WAITERS) / KNEE_PER_KEY);
  const ks = [];
  for (let i = 0; i < keyCount; i++) ks.push(await makeKey(`knee-${i + 1}`, ['knee', 'knee-idle']));
  const producers = Array.from({ length: PRODUCERS }, (_, i) => client(ks[i % keyCount], `knee-producer-${i}`, 1));
  const handed = new Map();
  let added = 0;
  let completed = 0;
  const steps = [];
  for (const [s, n] of KNEE_STEPS.entries()) {
    const ready = (await statusCounts('knee')).new ?? 0;
    if (ready < KNEE_READY) {
      const a = await addItems(producers, 'knee', KNEE_READY - ready, `k${s}`);
      added += a.added;
      check(phase, a.added === KNEE_READY - ready && a.skipped === 0, `a top-up answered ${a.added} added and ${a.skipped} skipped, not ${KNEE_READY - ready} and 0`);
    }
    answers = new Map();
    const stepLoop = monitorEventLoopDelay({ resolution: 20 });
    stepLoop.enable();
    const clients = Array.from({ length: n }, (_, i) => client(ks[i % keyCount], `knee-${s}-${i}`, 1));
    const doneAt = [];
    const from = Date.now() + KNEE_WARM_S * 1000;
    const to = from + KNEE_STEP_S * 1000;
    // What was busy over the step after its warm-up, and RPA Control's own times for the same span.
    const watching = (async () => {
      await sleep(Math.max(0, from - Date.now()));
      const since = new Date().toISOString();
      const stopBusy = busy(lead);
      await sleep(Math.max(0, to - Date.now()));
      return { since, until: new Date().toISOString(), ...(await stopBusy()) };
    })();
    const d = await drain({
      phase, clients, queue: 'knee', lockSeconds: 300, deadlineMs: (KNEE_WARM_S + KNEE_STEP_S) * 1000 + 180_000, handed,
      until: () => Date.now() >= to, onDone: () => doneAt.push(Date.now()),
    });
    const { since, until, ...was } = await watching;
    stepLoop.disable();
    for (const c of clients) c.agent.destroy();
    completed += d.done.size;
    const inWindow = doneAt.filter((t) => t >= from && t < to).length;
    check(phase, d.lost.length === 0, `${n} claimers: ${d.lost.length} completes were answered lock_lost`);
    check(phase, d.unexpected.size === 0, `${n} claimers: unexpected answers ${JSON.stringify(sortedObject(d.unexpected))}`);
    const step = {
      claimers: n, clientKeys: Math.min(n, keyCount), seconds: KNEE_STEP_S, itemsPerSecond: Math.round(inWindow / KNEE_STEP_S),
      claimMs: spread(d.claimMs), completeMs: spread(d.completeMs), serverMs: await serverMs(lead, since, until), ...was,
      generatorLoopDelayMs: { p99: Math.round(stepLoop.percentile(99) / 1e6), max: Math.round(stepLoop.max / 1e6) }, answers: sortedObject(answers),
    };
    steps.push(step);
    say(`knee: ${n} claimers, ${fmt(step.itemsPerSecond)} items/s; CPU cores: RPA Control ${was.cpuCores.control}, PostgreSQL ${was.cpuCores.postgres}, this process ${was.cpuCores.generator}; host busy ${was.cpuCores.hostBusyShare}; database connections in use ${was.dbInUse?.mean}`);
  }
  const counts = await statusCounts('knee');
  const once = await done1('knee');
  const twice = handedTwice(handed);
  check(phase, twice === 0, `${twice} items were handed out more than once`);
  check(phase, handed.size === completed, `${handed.size} items handed out, ${completed} completed`);
  check(phase, (counts.done ?? 0) === completed && once === completed, `the database holds ${counts.done ?? 0} done (${once} at attempt 1), the clients completed ${completed}`);
  check(phase, (counts.in_progress ?? 0) === 0, `${counts.in_progress} items left in progress`);
  check(phase, (counts.done ?? 0) + (counts.new ?? 0) === added, `the queue holds ${JSON.stringify(counts)}, not ${added} items done or new`);
  const waiting = [];
  for (const [r, w] of KNEE_IDLE_WAITERS.entries()) waiting.push(await kneeWaiting(phase, ks, w, r));
  result.phases.knee = { itemsAdded: added, itemsCompleted: completed, steps, waitingClaims: waiting };
}

/**
 * w claims waiting on an empty queue (max 1, the longest wait), and one item added every KNEE_IDLE_GAP_MS: the claim
 * tries and transactions each item handed out cost the database, and the time from its add to its claim.
 */
async function kneeWaiting(phase, ks, w, round) {
  const queue = 'knee-idle';
  answers = new Map();
  const waiters = Array.from({ length: w }, (_, i) => client(ks[i % ks.length], `knee-idle-${round}-${i}`, 1));
  const producer = client(ks[0], `knee-idle-producer-${round}`, 1);
  const sentAt = new Map();
  const handed = new Map();
  const latency = [];
  let on = true;
  const running = waiters.map(async (c) => {
    while (on) {
      const r = await post(c, claimPath(queue), { max: 1, waitMs: QUEUE_NEXT.maxWaitMs, lockSeconds: 300, watcher: c.watcher, limit: 1 }, 40_000);
      if (on) tally(answers, `claim ${answerLabel(r)}`);
      if (r.status === 200) {
        for (const it of r.json.items) {
          handed.set(it.id, (handed.get(it.id) ?? 0) + 1);
          if (sentAt.has(it.reference)) latency.push(Date.now() - sentAt.get(it.reference));
          await send(c, completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
        }
      } else if (on) await sleep(500);
    }
  });
  await sleep(3_000 + STATS_FLUSH_MS);
  const [tries0, xacts0] = [await claimTries(), await transactions()];
  const stopBusy = busy(lead);
  const t0 = Date.now();
  for (let k = 0; k < KNEE_IDLE_ITEMS; k++) {
    const t = Date.now();
    const reference = `ki-${round}-${k}`;
    sentAt.set(reference, Date.now());
    const r = await send(producer, addPath(queue), { items: [{ reference, payload: { k } }] }, 'add');
    if (r.status !== 200) throw new Error(`an add to ${queue} was answered ${answerLabel(r)}`);
    await sleep(Math.max(0, KNEE_IDLE_GAP_MS - (Date.now() - t)));
  }
  const deadline = Date.now() + 60_000;
  while (handed.size < KNEE_IDLE_ITEMS && Date.now() < deadline) await sleep(200);
  const seconds_ = (Date.now() - t0) / 1000;
  const was = await stopBusy();
  on = false;
  for (const c of [...waiters, producer]) c.agent.destroy();
  await Promise.all(running);
  await sleep(STATS_FLUSH_MS);
  const [tries1, xacts1] = [await claimTries(), await transactions()];
  check(phase, handed.size === KNEE_IDLE_ITEMS, `${w} waiting claims: ${handed.size} of ${KNEE_IDLE_ITEMS} items handed out within 60 s`);
  check(phase, handedTwice(handed) === 0, `${w} waiting claims: ${handedTwice(handed)} items handed out more than once`);
  const out = {
    waitingClaims: w, items: KNEE_IDLE_ITEMS, everyMs: KNEE_IDLE_GAP_MS, seconds: Math.round(seconds_ * 10) / 10,
    claimTriesPerItem: Math.round((tries1 - tries0) / KNEE_IDLE_ITEMS), transactionsPerItem: Math.round((xacts1 - xacts0) / KNEE_IDLE_ITEMS),
    addToClaimMs: spread(latency), ...was, answers: sortedObject(answers),
  };
  say(`knee: ${w} claims waiting, ${out.claimTriesPerItem} claim tries and ${out.transactionsPerItem} transactions per item; add to claim p99 ${out.addToClaimMs?.p99} ms`);
  return out;
}

async function phasePayload() {
  const phase = 'payload';
  const queues = [...PAYLOAD_SIZES.map((s) => `payload-${s.name}`), 'payload-burst', 'payload-edge'];
  await createQueues(queues);
  const ks = [await makeKey('payload-1', queues), await makeKey('payload-2', queues)];
  const producers = Array.from({ length: 4 }, (_, i) => client(ks[i % 2], `payload-producer-${i}`, 1));
  // The stack's limit as a hard one, as in Kubernetes: no swap beside it (Docker otherwise leaves as much swap as memory).
  const limitMiB = await memoryLimitMiB(replica(lead));
  let memoryLimit = `${limitMiB} MiB, swap not limited`;
  if (limitMiB !== null) {
    try {
      await docker('update', '--memory', `${limitMiB}m`, '--memory-swap', `${limitMiB}m`, replica(lead));
      memoryLimit = `${limitMiB} MiB, no swap`;
    } catch (e) {
      memoryLimit += ` (${e.message.slice(0, 100)})`;
    }
  }
  const dbSize = async () => ({
    itemsMiB: Math.round((await sqlNumber("SELECT pg_total_relation_size('items')")) / 2 ** 20),
    databaseMiB: Math.round((await sqlNumber("SELECT pg_database_size('rpa_control')")) / 2 ** 20),
  });
  const phaseStart = new Date().toISOString();
  const sizes = [];
  for (const size of PAYLOAD_SIZES) {
    answers = new Map();
    const queue = `payload-${size.name}`;
    const payload = blob(size.bytes);
    // An add is at most QUEUE_LIMITS.maxAddBytes: fewer of the large items in one.
    const perAdd = Math.min(QUEUE_LIMITS.maxAddItems, Math.floor((QUEUE_LIMITS.maxAddBytes - 65_536) / (size.bytes + 128)));
    const mib = (size.items * size.bytes) / 2 ** 20;
    const db0 = await dbSize();
    const busyAdd = busy(lead);
    let t = Date.now();
    const add = await addItems(producers, queue, size.items, `pl-${size.name}`, { perAdd, item: () => ({ payload }) });
    const addS = (Date.now() - t) / 1000;
    const addWas = await busyAdd();
    const db1 = await dbSize();
    check(phase, add.added === size.items && add.skipped === 0, `${size.name}: the adds answered ${add.added} added and ${add.skipped} skipped, not ${size.items} and 0`);
    const clients = Array.from({ length: PAYLOAD_CLAIMERS }, (_, i) => client(ks[i % 2], `payload-${size.name}-${i}`, 1));
    const handed = new Map();
    const busyDrain = busy(lead);
    t = Date.now();
    const d = await drain({ phase, clients, queue, lockSeconds: 300, deadlineMs: 900_000, handed, result: payload, until: ({ done }) => done >= size.items });
    const drainS = (Date.now() - t) / 1000;
    const drainWas = await busyDrain();
    for (const c of clients) c.agent.destroy();
    const db2 = await dbSize();
    for (const p of await drainProblems(queue, d, handed, size.items)) fail(phase, `${size.name}: ${p}`);
    sizes.push({
      name: size.name, bytes: size.bytes, items: size.items, itemsPerAdd: perAdd,
      add: { seconds: Math.round(addS * 10) / 10, itemsPerSecond: Math.round(size.items / addS), mibPerSecond: Math.round((mib / addS) * 10) / 10, addMs: spread(add.times), ...addWas },
      drain: {
        claimers: PAYLOAD_CLAIMERS, claimMax: 10, seconds: Math.round(drainS * 10) / 10, itemsPerSecond: Math.round(size.items / drainS),
        mibPerSecondEachWay: Math.round((mib / drainS) * 10) / 10, claimMs: spread(d.claimMs), completeMs: spread(d.completeMs), ...drainWas,
      },
      databaseMiB: { before: db0, afterAdds: db1, afterCompletes: db2 },
      databaseKiBPerItem: { payload: Math.round(((db1.itemsMiB - db0.itemsMiB) * 1024) / size.items), result: Math.round(((db2.itemsMiB - db1.itemsMiB) * 1024) / size.items) },
      answers: sortedObject(answers),
    });
    say(`payload ${size.name}: add ${fmt(Math.round(size.items / addS))} items/s, claim and complete ${fmt(Math.round(size.items / drainS))} items/s; leader peak ${drainWas.leaderRssPeakMiB} MiB`);
  }

  // Claims of QUEUE_NEXT.maxItems of the largest items at once, more and more of them together: the leader's peak memory.
  answers = new Map();
  const largest = PAYLOAD_SIZES.at(-1).bytes;
  const largeBlob = blob(largest);
  const burstItems = BURST_LEVELS.reduce((a, b) => a + b, 0) * QUEUE_NEXT.maxItems;
  await addItems(producers, 'payload-burst', burstItems, 'pb', { perAdd: QUEUE_NEXT.maxItems, item: () => ({ payload: largeBlob }) });
  const burst = [];
  const burstHanded = new Map();
  let burstDone = 0;
  let stoppedBy = null;
  for (const [l, c] of BURST_LEVELS.entries()) {
    const before = await memoryOf(lead);
    if (before.peak !== null && limitMiB !== null && before.peak >= BURST_STOP_SHARE * limitMiB) {
      stoppedBy = `the leader's peak memory ${before.peak} MiB reached ${BURST_STOP_SHARE * 100} % of its ${limitMiB} MiB limit`;
      break;
    }
    const claimers = Array.from({ length: c }, (_, i) => client(ks[i % 2], `payload-burst-${l}-${i}`, 1));
    const since = new Date().toISOString();
    let sampling = true;
    const rss = [];
    const sampler = (async () => {
      while (sampling) {
        const m = await memoryOf(lead);
        if (m.rss !== null) rss.push(m.rss);
      }
    })();
    const got = await Promise.all(claimers.map((cl) => send(cl, claimPath('payload-burst'), { max: QUEUE_NEXT.maxItems, waitMs: 0, lockSeconds: 300, watcher: cl.watcher, limit: QUEUE_NEXT.maxLimit }, 'claim')));
    sampling = false;
    await sampler;
    const after = await memoryOf(lead);
    const events = await controlEvents(since);
    for (const [i, r] of got.entries()) {
      for (const it of r.json?.items ?? []) {
        burstHanded.set(it.id, (burstHanded.get(it.id) ?? 0) + 1);
        const cr = await send(claimers[i], completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
        if (cr.status === 200) burstDone++;
      }
    }
    for (const cl of claimers) cl.agent.destroy();
    burst.push({
      claimsAtOnce: c, answerMiBAtOnce: Math.round((c * QUEUE_NEXT.maxItems * largest) / 2 ** 20), items: got.reduce((n, r) => n + (r.json?.items?.length ?? 0), 0),
      answered: sortedObject(got.reduce((m, r) => tally(m, answerLabel(r)), new Map())), claimMs: spread(got.map((r) => r.ms)),
      leaderMiB: { rssBefore: before.rss, rssPeakSampled: rss.length ? Math.max(...rss) : null, rssSamples: rss.length, peakBefore: before.peak, peakAfter: after.peak },
      controlEvents: events,
    });
    say(`payload burst: ${c} claims of ${QUEUE_NEXT.maxItems} items of ${fmt(largest)} bytes at once; leader peak ${after.peak} MiB (before ${before.peak} MiB)`);
    if (events.some((e) => / (die|oom) /.test(`${e} `))) {
      stoppedBy = `RPA Control stopped: ${events.join('; ')}`;
      break;
    }
  }
  const burstCounts = await statusCounts('payload-burst');
  check(phase, handedTwice(burstHanded) === 0, `burst: ${handedTwice(burstHanded)} items handed out more than once`);
  check(phase, (burstCounts.done ?? 0) === burstDone, `burst: the database holds ${burstCounts.done ?? 0} done, the clients completed ${burstDone}`);

  // The documented maximum (QUEUE_LIMITS.maxPayloadBytes of compact JSON text) is taken; one byte more is refused 413.
  answers = new Map();
  const p = producers[0];
  const max = QUEUE_LIMITS.maxPayloadBytes;
  const atMax = await send(p, addPath('payload-edge'), { items: [{ reference: 'at-max', payload: blob(max) }] }, 'add');
  const pastMax = await send(p, addPath('payload-edge'), { items: [{ reference: 'past-max', payload: blob(max + 1) }] }, 'add');
  const pastRows = await sqlNumber("SELECT count(*) FROM items WHERE queue = 'payload-edge' AND reference = 'past-max'");
  const said = (r) => `${answerLabel(r)}${r.json?.message ? ` (${r.json.message})` : ''}`;
  check(phase, atMax.status === 200 && atMax.json?.added?.length === 1, `an item whose payload is ${fmt(max)} bytes of compact JSON, the documented maximum, was answered ${said(atMax)}`);
  check(phase, pastMax.status === 413 && pastMax.json?.error === 'too_large' && /items\.0\.payload/.test(pastMax.json?.message ?? ''), `an item whose payload is ${fmt(max + 1)} bytes was answered ${said(pastMax)}, not 413 too_large at items.0.payload`);
  check(phase, pastRows === 0, `the item over the maximum is in the queue (${pastRows})`);
  await send(p, addPath('payload-edge'), { items: [{ reference: 'result-edge', payload: { n: 1 } }] }, 'add');
  const edgeClaim = await send(p, claimPath('payload-edge'), { max: 10, waitMs: 0, lockSeconds: 300, watcher: 'payload-edge', limit: 10 }, 'claim');
  const edgeItems = edgeClaim.json?.items ?? [];
  const target = edgeItems.find((it) => it.reference === 'result-edge');
  let resultPast = null;
  let resultAt = null;
  if (!target) fail(phase, `the claim for the result's maximum was answered ${answerLabel(edgeClaim)} without the item`);
  else {
    resultPast = await send(p, completePath(target.id), { lockToken: target.lockToken, outcome: 'done', result: blob(max + 1) }, 'complete');
    resultAt = await send(p, completePath(target.id), { lockToken: target.lockToken, outcome: 'done', result: blob(max) }, 'complete');
    check(phase, resultPast.status === 413 && resultPast.json?.error === 'too_large' && /result/.test(resultPast.json?.message ?? ''), `a complete whose result is ${fmt(max + 1)} bytes was answered ${said(resultPast)}, not 413 too_large at result`);
    check(phase, resultAt.status === 200, `a complete whose result is ${fmt(max)} bytes of compact JSON, the documented maximum, was answered ${said(resultAt)}`);
  }
  for (const it of edgeItems) {
    if (it === target && resultAt?.status === 200) continue;
    await send(p, completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
  }
  for (const c of producers) c.agent.destroy();
  result.phases.payload = {
    leaderMemoryLimitMiB: limitMiB, memoryLimit, sizes,
    burst: { itemBytes: largest, itemsPerClaim: QUEUE_NEXT.maxItems, levels: burst, stoppedBy },
    documentedMaximum: { bytes: max, payloadAtMax: said(atMax), payloadPastMax: said(pastMax), resultPastMax: resultPast ? said(resultPast) : null, resultAtMax: resultAt ? said(resultAt) : null },
    controlEvents: await controlEvents(phaseStart), answers: sortedObject(answers),
  };
}

async function phaseMulti() {
  const phase = 'multi';
  const queues = Array.from({ length: MULTI_QUEUES }, (_, i) => `multi-${String(i + 1).padStart(2, '0')}`);
  const quiet = queues.at(-1);
  const busyQueues = queues.slice(0, -1);
  await createQueues(queues);
  const ks = [];
  for (let i = 0; i < MULTI_KEYS; i++) ks.push(await makeKey(`multi-${i + 1}`, queues));
  // The quiet queue: one claim waiting at all times, as a published queue trigger keeps one; an item every QUIET_GAP_MS.
  const quietClaimer = client(ks[0], 'multi-quiet', 1);
  const quietProducer = client(ks[1], 'multi-quiet-producer', 1);
  const sentAt = new Map();
  const whileBusy = new Map();
  const quietGot = new Map();
  const quietHanded = new Map();
  let quietOn = true;
  let busyNow = false;
  const quietClaiming = (async () => {
    while (quietOn) {
      const r = await post(quietClaimer, claimPath(quiet), { max: 1, waitMs: QUEUE_NEXT.maxWaitMs, lockSeconds: 300, watcher: quietClaimer.watcher, limit: 1 }, 40_000);
      if (r.status !== 200) {
        if (quietOn) {
          tally(answers, `claim ${answerLabel(r)}`);
          await sleep(250);
        }
        continue;
      }
      for (const it of r.json.items) {
        quietHanded.set(it.id, (quietHanded.get(it.id) ?? 0) + 1);
        quietGot.set(it.reference, Date.now() - sentAt.get(it.reference));
        await send(quietClaimer, completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
      }
    }
  })();
  let quietN = 0;
  const addQuiet = async () => {
    const t = Date.now();
    const reference = `q-${quietN++}`;
    sentAt.set(reference, t);
    whileBusy.set(reference, busyNow);
    const r = await send(quietProducer, addPath(quiet), { items: [{ reference, payload: { n: quietN } }] }, 'add');
    if (r.status !== 200) throw new Error(`an add to ${quiet} was answered ${answerLabel(r)}`);
    await sleep(Math.max(0, QUIET_GAP_MS - (Date.now() - t)));
  };
  for (let i = 0; i < QUIET_IDLE_ITEMS; i++) await addQuiet();
  // The busy queues: each filled by its producer while its claimers drain it, all at once; the quiet one keeps getting items.
  busyNow = true;
  const stopBusy = busy(lead);
  const t0 = Date.now();
  let busyRunning = true;
  const quietAdding = (async () => {
    while (busyRunning) await addQuiet();
  })();
  const per = await Promise.all(busyQueues.map(async (queue, q) => {
    const producer = client(ks[q % MULTI_KEYS], `${queue}-producer`, 1);
    const clients = Array.from({ length: MULTI_CLAIMERS }, (_, i) => client(ks[(q + i) % MULTI_KEYS], `${queue}-${i}`, 1));
    const handed = new Map();
    let lastDone = t0;
    const [add, d] = await Promise.all([
      addItems([producer], queue, MULTI_ITEMS, queue),
      drain({ phase, clients, queue, lockSeconds: 300, deadlineMs: 900_000, handed, until: ({ done }) => done >= MULTI_ITEMS, onDone: () => { lastDone = Date.now(); } }),
    ]);
    for (const c of [producer, ...clients]) c.agent.destroy();
    return { queue, add, d, handed, seconds: (lastDone - t0) / 1000 };
  }));
  busyRunning = false;
  await quietAdding;
  const was = await stopBusy();
  const busyS = Math.max(...per.map((r) => r.seconds));
  const deadline = Date.now() + 60_000;
  while (quietGot.size < sentAt.size && Date.now() < deadline) await sleep(200);
  quietOn = false;
  quietClaimer.agent.destroy();
  quietProducer.agent.destroy();
  await quietClaiming;
  for (const r of per) {
    if (r.add.added !== MULTI_ITEMS) fail(phase, `${r.queue}: ${r.add.added} items added, not ${MULTI_ITEMS}`);
    for (const p of await drainProblems(r.queue, r.d, r.handed, MULTI_ITEMS)) fail(phase, `${r.queue}: ${p}`);
  }
  const quietDone = await done1(quiet);
  const late = [...quietGot.values()].filter((ms) => ms > QUIET_BOUND_MS).length;
  check(phase, quietGot.size === sentAt.size, `the quiet queue: ${quietGot.size} of ${sentAt.size} items handed out`);
  check(phase, handedTwice(quietHanded) === 0, `the quiet queue: ${handedTwice(quietHanded)} items handed out more than once`);
  check(phase, quietDone === sentAt.size, `the quiet queue: ${quietDone} done at attempt 1, not ${sentAt.size}`);
  check(phase, late === 0, `the quiet queue: ${late} items handed out more than ${QUIET_BOUND_MS / 1000} s after their add (starved by the busy queues)`);
  const rates = per.map((r) => MULTI_ITEMS / r.seconds);
  const quietMs = (b) => spread([...quietGot].filter(([ref]) => whileBusy.get(ref) === b).map(([, ms]) => ms));
  result.phases.multi = {
    queues: MULTI_QUEUES, busyQueues: busyQueues.length, itemsEach: MULTI_ITEMS, claimersEach: MULTI_CLAIMERS, clientKeys: MULTI_KEYS,
    seconds: Math.round(busyS * 10) / 10, itemsPerSecondAll: Math.round((busyQueues.length * MULTI_ITEMS) / busyS),
    itemsPerSecondPerQueue: { min: Math.round(Math.min(...rates)), max: Math.round(Math.max(...rates)) },
    claimMs: spread(per.flatMap((r) => r.d.claimMs)), completeMs: spread(per.flatMap((r) => r.d.completeMs)), ...was,
    quiet: { items: sentAt.size, everyMs: QUIET_GAP_MS, addSentToClaimMs: { idle: quietMs(false), busy: quietMs(true) }, overBoundMs: QUIET_BOUND_MS, over: late },
    answers: sortedObject(answers),
  };
  say(`multi: ${fmt(result.phases.multi.itemsPerSecondAll)} items/s over ${busyQueues.length} queues; quiet queue add to claim p99 ${result.phases.multi.quiet.addSentToClaimMs.busy?.p99} ms while busy`);
}

async function phaseDefer() {
  const phase = 'defer';
  const queues = ['defer', 'defer-route', 'defer-load', 'extend'];
  await createQueues(queues);
  const ks = [await makeKey('defer-1', queues), await makeKey('defer-2', queues)];
  const producers = Array.from({ length: 4 }, (_, i) => client(ks[i % 2], `defer-producer-${i}`, 1));
  await addItems(producers, 'defer-load', DEFER_LOAD_ITEMS, 'dl');
  await addItems(producers, 'defer-route', DEFER_ROUTE_ITEMS, 'dr');
  await addItems(producers, 'extend', EXTEND_ITEMS + EXTEND_ABANDONED, 'ex');
  const phaseStart = new Date().toISOString();

  // The load beside it all: a drain of defer-load until the phase ends.
  const loadClients = Array.from({ length: DEFER_LOAD_CLAIMERS }, (_, i) => client(ks[i % 2], `defer-load-${i}`, 1));
  const loadHanded = new Map();
  let phaseOn = true;
  const stopBusy = busy(lead);
  const tLoad = Date.now();
  const loadDrain = drain({ phase, clients: loadClients, queue: 'defer-load', lockSeconds: 300, deadlineMs: 900_000, handed: loadHanded, until: () => !phaseOn });

  // Deferred items whose time came and are still deferred: how many at most, and how late the oldest (the sweeper's lag).
  let sampling = true;
  const overdue = { items: 0, seconds: 0 };
  const overdueSampling = (async () => {
    while (sampling) {
      const row = await sql("SELECT count(*), coalesce(extract(epoch FROM max(now() - defer_until)), 0) FROM items WHERE queue IN ('defer', 'defer-route') AND status = 'deferred' AND defer_until <= now()").catch(() => null);
      if (row) {
        const [n, s] = row.split('|').map(Number);
        overdue.items = Math.max(overdue.items, n);
        overdue.seconds = Math.max(overdue.seconds, Math.round(s * 10) / 10);
      }
      await sleep(500);
    }
  })();

  // 1. Items added with Defer Until: DEFER_SPREAD spread over DEFER_SPREAD_MS, DEFER_BURST all at one time.
  const t0 = Date.now() + DEFER_LEAD_MS;
  const spreadAt = (n) => t0 + Math.floor((n * DEFER_SPREAD_MS) / DEFER_SPREAD);
  const burstAt = t0 + Math.floor(DEFER_SPREAD_MS / 3);
  const dueOf = new Map();
  await addItems(producers, 'defer', DEFER_SPREAD, 'ds', { item: (n) => (dueOf.set(`ds-${n}`, spreadAt(n)), { deferUntil: new Date(spreadAt(n)).toISOString() }) });
  await addItems(producers, 'defer', DEFER_BURST, 'db', { item: (n) => (dueOf.set(`db-${n}`, burstAt), { deferUntil: new Date(burstAt).toISOString() }) });
  const addedBeforeDue = Date.now() < t0;
  const deferTotal = DEFER_SPREAD + DEFER_BURST;
  if (addedBeforeDue) {
    const counts = await statusCounts('defer');
    check(phase, counts.deferred === deferTotal && Object.keys(counts).length === 1, `the items added with Defer Until are held as ${JSON.stringify(counts)}, not ${deferTotal} deferred`);
  }
  const deferGot = new Map();
  const deferHanded = new Map();
  const early = [];
  const deferDeadline = t0 + DEFER_SPREAD_MS + 240_000;
  const deferClients = Array.from({ length: DEFER_CLAIMERS }, (_, i) => client(ks[i % 2], `defer-${i}`, 1));
  const deferClaiming = Promise.all(deferClients.map(async (c) => {
    while (deferGot.size < deferTotal && Date.now() < deferDeadline) {
      const r = await send(c, claimPath('defer'), { max: 10, waitMs: 5_000, lockSeconds: 300, watcher: c.watcher, limit: 10 }, 'claim');
      if (r.status !== 200) {
        await sleep(1_000);
        continue;
      }
      const at = Date.now();
      for (const it of r.json.items) {
        deferHanded.set(it.id, (deferHanded.get(it.id) ?? 0) + 1);
        const due = dueOf.get(it.reference);
        if (at < due) early.push(it.reference);
        deferGot.set(it.reference, { lateMs: at - due, burst: it.reference.startsWith('db-') });
        await send(c, completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
      }
    }
  }));

  // 2. Items deferred by their claimer (POST /defer, DEFER_ROUTE_AHEAD_MS ahead), claimed again and completed.
  const routeUntil = new Map();
  const routeSecond = new Map();
  const routeEarly = [];
  const routeBad = [];
  const routeDeadline = Date.now() + DEFER_ROUTE_AHEAD_MS + 300_000;
  const routeClients = Array.from({ length: 5 }, (_, i) => client(ks[i % 2], `defer-route-${i}`, 1));
  const routing = Promise.all(routeClients.map(async (c) => {
    while (routeSecond.size < DEFER_ROUTE_ITEMS && Date.now() < routeDeadline) {
      const r = await send(c, claimPath('defer-route'), { max: 10, waitMs: 5_000, lockSeconds: 300, watcher: c.watcher, limit: 10 }, 'claim');
      if (r.status !== 200) {
        await sleep(1_000);
        continue;
      }
      const at = Date.now();
      for (const it of r.json.items) {
        if (routeSecond.has(it.id)) routeBad.push('an item was handed out a third time');
        else if (routeUntil.has(it.id)) {
          if (at < routeUntil.get(it.id)) routeEarly.push(it.id);
          routeSecond.set(it.id, { lateMs: at - routeUntil.get(it.id), attempt: it.attempt });
          const cr = await send(c, completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
          if (cr.status !== 200) routeBad.push(`complete ${answerLabel(cr)}`);
        } else {
          if (it.attempt !== 1) routeBad.push(`a first claim was attempt ${it.attempt}`);
          const until = Date.now() + DEFER_ROUTE_AHEAD_MS;
          routeUntil.set(it.id, until);
          const dr = await send(c, deferPath(it.id), { lockToken: it.lockToken, until: new Date(until).toISOString() }, 'defer');
          if (dr.status !== 200 || dr.json?.status !== 'deferred') routeBad.push(`defer ${answerLabel(dr)}`);
        }
      }
    }
  }));

  // 3. Locks extended under load: all claimed with the shortest lock; EXTEND_ITEMS extended every EXTEND_EVERY_MS for
  // EXTEND_FOR_MS and then completed, EXTEND_ABANDONED never touched again.
  const holders = Array.from({ length: Math.ceil((EXTEND_ITEMS + EXTEND_ABANDONED) / QUEUE_NEXT.maxLimit) }, (_, i) => client(ks[i % 2], `extend-${i}`, EXTEND_AT_ONCE));
  const held = [];
  for (const c of holders) {
    for (let n = 0; n < QUEUE_NEXT.maxLimit / QUEUE_NEXT.maxItems; n++) {
      const r = await send(c, claimPath('extend'), { max: QUEUE_NEXT.maxItems, waitMs: 0, lockSeconds: QUEUE_NEXT.minLockSeconds, watcher: c.watcher, limit: QUEUE_NEXT.maxLimit }, 'claim');
      for (const it of r.json?.items ?? []) held.push({ c, id: it.id, lockToken: it.lockToken, lockedUntil: Date.parse(it.lockedUntil), firstLockedUntil: Date.parse(it.lockedUntil), extends: 0, late: false });
    }
  }
  check(phase, held.length === EXTEND_ITEMS + EXTEND_ABANDONED, `the extend claimers got ${held.length} items, not ${EXTEND_ITEMS + EXTEND_ABANDONED}`);
  const extended = held.slice(0, EXTEND_ITEMS);
  const abandoned = new Map(held.slice(EXTEND_ITEMS).map((h) => [h.id, h]));
  const extendMs = [];
  const lostBeforeRunOut = [];
  const extendBad = [];
  const extendEnd = Date.now() + EXTEND_FOR_MS;
  const byHolder = new Map();
  for (const h of extended) byHolder.set(h.c, [...(byHolder.get(h.c) ?? []), h]);
  // Each holder extends its items EXTEND_AT_ONCE at a time, every EXTEND_EVERY_MS. An extend sent after the lock it
  // extends ran out (this client was late) marks the item late: its lock_lost and its review are this test's, not a fault.
  const extending = Promise.all([...byHolder].map(async ([c, items]) => {
    while (Date.now() < extendEnd) {
      const round = Date.now();
      await each(items.length, EXTEND_AT_ONCE, async (k) => {
        const h = items[k];
        const sent = Date.now();
        if (sent >= h.lockedUntil) h.late = true;
        const r = await send(c, extendPath(h.id), { lockToken: h.lockToken, lockSeconds: QUEUE_NEXT.minLockSeconds }, 'extend');
        if (r.status === 200) {
          extendMs.push(r.ms);
          h.lockedUntil = Date.parse(r.json.lockedUntil);
          h.extends++;
        } else if (r.status === 409 && !h.late) lostBeforeRunOut.push(h.lockedUntil - sent);
        else if (r.status !== 409) extendBad.push(`extend ${answerLabel(r)}`);
      });
      await sleep(Math.max(0, EXTEND_EVERY_MS - (Date.now() - round)));
    }
    await each(items.length, EXTEND_AT_ONCE, async (k) => {
      const h = items[k];
      const r = await send(c, completePath(h.id), { lockToken: h.lockToken, outcome: 'done' }, 'complete');
      if (r.status !== 200 && !h.late) extendBad.push(`complete ${answerLabel(r)}`);
    });
  }));

  await Promise.all([deferClaiming, routing, extending]);
  // The items left alone: in review once their lock ran out and the sweeper came.
  const lastLock = Math.max(...[...abandoned.values()].map((h) => h.firstLockedUntil), 0);
  const reviewBy = lastLock + SWEEP.intervalMs * 6 + 30_000;
  while (((await statusCounts('extend')).review ?? 0) < EXTEND_ABANDONED && Date.now() < reviewBy) await sleep(1_000);
  phaseOn = false;
  const load = await loadDrain;
  const loadS = (Date.now() - tLoad) / 1000;
  sampling = false;
  await overdueSampling;
  const was = await stopBusy();
  for (const c of [...producers, ...loadClients, ...deferClients, ...routeClients, ...holders]) c.agent.destroy();

  // Invariants.
  check(phase, early.length === 0, `${early.length} items added with Defer Until were handed out before their time (for example ${early.slice(0, 3).join(', ')})`);
  check(phase, deferGot.size === deferTotal, `${deferGot.size} of ${deferTotal} items added with Defer Until were handed out`);
  check(phase, handedTwice(deferHanded) === 0, `${handedTwice(deferHanded)} items added with Defer Until were handed out more than once`);
  const deferDone = await done1('defer');
  check(phase, deferDone === deferTotal, `${deferDone} items added with Defer Until are done at attempt 1, not ${deferTotal}`);
  check(phase, routeEarly.length === 0, `${routeEarly.length} items deferred by their claimer were handed out again before their time`);
  check(phase, routeSecond.size === DEFER_ROUTE_ITEMS, `${routeSecond.size} of ${DEFER_ROUTE_ITEMS} items deferred by their claimer were handed out again`);
  const routeAttempt = [...routeSecond.values()].filter((s) => s.attempt !== 1).length;
  check(phase, routeAttempt === 0, `${routeAttempt} items deferred by their claimer came back as attempt 2 or more (a defer gives the attempt back)`);
  check(phase, routeBad.length === 0, `items deferred by their claimer: ${[...new Set(routeBad)].slice(0, 5).join('; ')} (${routeBad.length})`);
  const routeDone = await done1('defer-route');
  check(phase, routeDone === DEFER_ROUTE_ITEMS, `${routeDone} items deferred by their claimer are done at attempt 1, not ${DEFER_ROUTE_ITEMS}`);
  check(phase, lostBeforeRunOut.length === 0, `${lostBeforeRunOut.length} extends were answered lock_lost while the lock had not run out (by up to ${Math.round(Math.max(0, ...lostBeforeRunOut))} ms)`);
  check(phase, extendBad.length === 0, `extended items: ${[...new Set(extendBad)].slice(0, 5).join('; ')} (${extendBad.length})`);
  const late = extended.filter((h) => h.late);
  const statusOf = new Map((await sql("SELECT id, status FROM items WHERE queue = 'extend'")).split('\n').filter(Boolean).map((l) => l.split('|')));
  const notDone = extended.filter((h) => !h.late && statusOf.get(h.id) !== 'done');
  const sweptExtended = notDone.filter((h) => statusOf.get(h.id) === 'review').length;
  const abandonedNotInReview = [...abandoned.keys()].filter((id) => statusOf.get(id) !== 'review').length;
  check(phase, sweptExtended === 0, `${sweptExtended} items whose lock was extended in time went to review`);
  check(phase, notDone.length === 0, `${notDone.length} items whose lock was extended in time did not end done (${JSON.stringify(sortedObject(notDone.reduce((m, h) => tally(m, statusOf.get(h.id) ?? 'gone'), new Map())))})`);
  check(phase, abandonedNotInReview === 0, `${abandonedNotInReview} of the ${EXTEND_ABANDONED} items left alone are not in review after their lock ran out`);
  const reviewRows = (await sql("SELECT id, round(extract(epoch FROM updated_at) * 1000) FROM items WHERE queue = 'extend' AND status = 'review'")).split('\n').filter(Boolean).map((l) => l.split('|'));
  const reviewEvents = await sqlNumber("SELECT count(*) FROM audit_outbox WHERE event->>'event' = 'queue.item.review' AND event->>'queue' = 'extend'");
  const lateCompletes = await sqlNumber("SELECT count(*) FROM audit_outbox WHERE event->>'event' = 'queue.item.resolve' AND event->>'queue' = 'extend'");
  check(phase, reviewEvents >= EXTEND_ABANDONED && reviewEvents <= EXTEND_ABANDONED + late.length, `${reviewEvents} queue.item.review events for the extend queue, not ${EXTEND_ABANDONED} (one for each item left alone${late.length ? `, and up to ${late.length} for the items this test extended late` : ''})`);
  check(phase, lateCompletes <= late.length, `${lateCompletes} completes of extended items came after their lock ran out, though this test extended only ${late.length} late`);
  for (const p of (await drainProblems('defer-load', load, loadHanded, load.done.size)).filter((x) => !/holds|distinct/.test(x))) fail(phase, `defer-load: ${p}`);
  const loadCounts = await statusCounts('defer-load');
  check(phase, (loadCounts.in_progress ?? 0) === 0 && (loadCounts.done ?? 0) === load.done.size, `defer-load holds ${JSON.stringify(loadCounts)}, the clients completed ${load.done.size}`);

  const lates = (burst) => spread([...deferGot.values()].filter((g) => g.burst === burst).map((g) => g.lateMs));
  const reviewLate = reviewRows.filter(([id]) => abandoned.has(id)).map(([id, at]) => Number(at) - abandoned.get(id).firstLockedUntil);
  result.phases.defer = {
    deferUntil: {
      items: deferTotal, spread: DEFER_SPREAD, spreadOverSeconds: DEFER_SPREAD_MS / 1000, burst: DEFER_BURST, addedBeforeFirstDue: addedBeforeDue,
      handedOutLateMs: { spread: lates(false), burst: lates(true) }, early: early.length,
    },
    deferredByClaimer: { items: DEFER_ROUTE_ITEMS, aheadSeconds: DEFER_ROUTE_AHEAD_MS / 1000, handedOutLateMs: spread([...routeSecond.values()].map((s) => s.lateMs)), early: routeEarly.length, attemptNotGivenBack: routeAttempt },
    sweeperOverdueAtMost: overdue,
    extend: {
      items: EXTEND_ITEMS, abandoned: EXTEND_ABANDONED, lockSeconds: QUEUE_NEXT.minLockSeconds, everySeconds: EXTEND_EVERY_MS / 1000, forSeconds: EXTEND_FOR_MS / 1000,
      extends: extendMs.length, extendMs: spread(extendMs), lostBeforeRunOut: lostBeforeRunOut.length, extendedLateByThisTest: late.length,
      abandonedInReviewMsAfterLock: spread(reviewLate), sweptExtended,
    },
    loadBeside: { queue: 'defer-load', claimers: DEFER_LOAD_CLAIMERS, done: load.done.size, itemsPerSecond: Math.round(load.done.size / loadS), claimMs: spread(load.claimMs), completeMs: spread(load.completeMs) },
    ...was, controlEvents: await controlEvents(phaseStart), answers: sortedObject(answers),
  };
  say(`defer: Defer Until handed out late by p99 ${result.phases.defer.deferUntil.handedOutLateMs.spread?.p99} ms (spread), ${result.phases.defer.deferUntil.handedOutLateMs.burst?.p99} ms (burst); ${extendMs.length} extends; ${reviewRows.length} in review`);
}

/** Error lines of each replica's log over the whole run, by message. */
async function logErrors() {
  const errors = new Map();
  for (const i of [1, 2]) {
    let text;
    try {
      const r = await execFileP('docker', ['logs', replica(i)], { maxBuffer: 1 << 30 });
      text = r.stdout + r.stderr;
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.startsWith('{') || !line.includes('"level":"error"')) continue;
      try {
        tally(errors, `replica ${i}: ${JSON.parse(line).msg}`);
      } catch {
        // not a line of the service
      }
    }
  }
  return sortedObject(errors);
}

const PHASE_RUN = {
  fill: phaseFill, drain: phaseDrain, poll: phasePoll, dead: phaseDead, pg: phasePg, retention: phaseRetention, deep: phaseDeep, shared: phaseShared, failover: phaseFailover,
  knee: phaseKnee, payload: phasePayload, multi: phaseMulti, defer: phaseDefer,
};

async function measure() {
  lead = await leader([1]);
  for (const q of ['fill', 'poll', ...DEAD_QUEUES, 'live', 'pg', 'retention', 'deep', 'failover']) await makeQueue(q);
  result.environment.leaderIdleRssMiB = await rssMiB(lead);
  result.environment.leaderMemoryLimitMiB = await memoryLimitMiB(replica(lead));
  for (const p of PHASES) {
    answers = new Map();
    const t = Date.now();
    say(`phase ${p}`);
    try {
      await PHASE_RUN[p]();
    } catch (e) {
      fail(p, `the phase could not be measured: ${e.message}`);
      result.phases[p] = { ...(result.phases[p] ?? {}), error: e.message, answers: sortedObject(answers) };
    }
    result.phases[p] = { ...(result.phases[p] ?? {}), phaseSeconds: seconds(Date.now() - t) };
  }
  result.disk = await disk();
  result.logErrors = await logErrors();
  result.client = { loadProcessLoopDelayMs: { p99: Math.round(loop.percentile(99) / 1e6), max: Math.round(loop.max / 1e6) } };
}

function table() {
  const r = result;
  const p = r.phases;
  const rows = [['Host; PostgreSQL', `${r.environment.cpus} CPUs, ${r.environment.memoryGiB} GiB${r.environment.commit ? `, commit ${r.environment.commit.slice(0, 8)}` : ''}; ${r.environment.postgres ?? 'unknown'}; RPA Control's database pool ${r.environment.databasePoolMax}`]];
  const add = (k, v) => rows.push([k, v]);
  if (p.fill) {
    add(`Fill: ${fmt(p.fill.items)} items in adds of 100, ${p.fill.producers} producers over ${p.fill.clientKeys ?? 2} client keys`, `${p.fill.seconds} s: ${fmt(p.fill.itemsPerSecond)} items/s, ${fmt(p.fill.addsPerSecond)} adds/s; add ${ms(p.fill.addMs)}`);
    add('Fill: one reference added by 10 producers at once', `${p.fill.contested?.endedAsOneItem} of ${p.fill.contested?.references} references ended as one item`);
  }
  if (p.drain) {
    add(`Drain: ${fmt(p.drain.items)} items, ${p.drain.claimers} claimers over ${p.drain.clientKeys} keys, up to 10 a claim`, `${p.drain.seconds} s: ${fmt(p.drain.itemsPerSecond)} items/s`);
    add('Drain: claim; complete', `${ms(p.drain.claimMs)}; ${ms(p.drain.completeMs)}`);
    add('Drain: leader memory (RSS) peak; database connections peak', `${p.drain.rssMiB?.peak} MiB; ${p.drain.dbConnectionsPeak}`);
  }
  if (p.poll) {
    add(`Long polls: ${p.poll.waiting} claims waiting (${p.poll.waitingPerKey} on each of ${p.poll.clientKeys} keys)`, `leader RSS ${p.poll.leaderRssMiB?.idle} MiB idle, ${p.poll.leaderRssMiB?.waiting} MiB waiting; database connections ${p.poll.dbConnections?.idle} idle, ${p.poll.dbConnections?.waiting} waiting; claim ${p.poll.waitingPerKey + 1} on a key: ${p.poll.overCap}`);
    add('Long polls: answered after the first add', ms(p.poll.answeredMsAfterFirstAdd));
  }
  if (p.dead) {
    add(`Dead claimers: ${fmt(p.dead.items)} items locked ${p.dead.lockSeconds} s, never completed`, `${fmt(p.dead.inReview)} in review (${fmt(p.dead.reviewEvents)} lock_expired events); first ${p.dead.firstInReviewSecondsAfterClaim} s, all ${p.dead.allInReviewSecondsAfterClaim} s after the claim; ${p.dead.sweeperRounds} sweeper rounds of at most ${fmt(p.dead.itemsPerRound?.max)} items (${p.dead.sweeperBatches} batches of at most ${p.dead.itemsPerBatchMax})`);
    add('Dead claimers: other claims before; during the sweep', `${ms(p.dead.liveClaimMs?.beforeTheSweep)}; ${ms(p.dead.liveClaimMs?.duringTheSweep)}`);
  }
  for (const [name, label] of [['pg', 'PostgreSQL restarted'], ['failover', 'Leader killed (two replicas)']]) {
    const f = p[name];
    if (!f) continue;
    const m = f.middle ?? {};
    const what = name === 'pg' ? `database back in ${m.databaseRestartSeconds} s, RPA Control leading again ${m.leadingAgainSecondsAfterRestart} s later, container restarts ${f.controlRestarts}` : `the other replica led ${m.otherLedSecondsAfterTheKill} s after the kill (epoch ${f.epoch?.before} to ${f.epoch?.after})`;
    add(`${label} after ${fmt(f.failureAfterDone)} of ${fmt(f.items)} done`, `${what}; no complete for ${f.longestWithoutACompleteSeconds} s at most`);
    add(`${label}: how the items ended`, `${fmt(f.done)} done, ${fmt(f.inReviewAfterTheLock)} in review after their ${f.lockSeconds} s lock (claims answered to no one); answers: ${Object.entries(f.answers ?? {}).map(([k, v]) => `${fmt(v)} × ${k}`).join('; ')}`);
  }
  if (p.retention) {
    add(`Retention: ${fmt(p.retention.pastRetention)} done items past retention`, `${fmt(p.retention.deleted)} deleted in ${p.retention.measuredSeconds} s (${fmt(p.retention.deletedPerSecond)}/s, at most ${fmt(p.retention.maxDeletedBetweenSamples)} between two samples about 1 s apart); all would take ${p.retention.minutesToDeleteAllAtThisRate} min; review kept: ${fmt(p.retention.reviewKept)}`);
    add('Retention: other claims meanwhile', ms(p.retention.liveClaimMs));
  }
  if (p.deep) {
    const d = p.deep;
    add(`Deep backlog: claim with ${fmt(d.ready?.waiting)} waiting`, `${ms(d.ready?.claimMs?.all)}; /metrics ${d.ready?.metricsReadMs} ms`);
    add(`Deep backlog: claim with ${fmt(d.deep?.waiting)} waiting`, `${ms(d.deep?.claimMs?.all)}; /metrics ${d.deep?.metricsReadMs} ms (written in ${d.insertDeepSeconds} s)`);
    add(`Deep backlog: claim with ${fmt(d.doneNotSwept?.done)} done not yet swept, ${fmt(d.doneNotSwept?.waiting)} waiting`, `first 100 ${ms(d.doneNotSwept?.claimMs?.first100)}; all ${ms(d.doneNotSwept?.claimMs?.all)}; /metrics ${d.doneNotSwept?.metricsReadMs} ms; dead row versions ${fmt(d.deadRowVersionsAfter)} after the update, ${fmt(d.deadRowVersionsAtTheEnd)} at the end`);
  }
  const short = (s) => (s ? `p50 ${s.p50} ms, p99 ${s.p99} ms` : '-');
  for (const s of p.shared?.steps ?? []) {
    add(`Two queues ${s.oneThing ? `that feed one thing (${s.feeds}), ${fmt(s.limit)} runs at once` : `that feed a thing each (${s.feeds})`}, ${s.claimers} claimers, ${s.seconds} s`, `${fmt(s.claimsPerSecond)} claims/s (${fmt(s.claimsWithItemsPerSecond)} with items), ${fmt(s.itemsPerSecond)} items/s (${Object.entries(s.itemsByQueue).map(([q, n]) => `${q} ${fmt(n)}`).join(', ')}); claim ${short(s.claimMs)}; complete ${short(s.completeMs)}; in progress at most ${fmt(s.inProgressPeak)} (${fmt(s.databaseReads)} reads of the database)`);
  }
  const pct = (x) => (x === null || x === undefined ? '-' : `${Math.round(x * 100)} %`);
  const cpu = (w) => (w?.cpuCores ? `CPU cores: RPA Control ${w.cpuCores.control}, PostgreSQL ${w.cpuCores.postgres}, balancer ${w.cpuCores.balancer}, load process ${w.cpuCores.generator}; host ${pct(w.cpuCores.hostBusyShare)} busy` : '-');
  const pool = (w) => (w?.dbInUse ? `database connections in a query or transaction: mean ${w.dbInUse.mean}, max ${w.dbInUse.max}, all ${POOL_MAX} in ${pct(w.dbInUse.atPoolMaxShare)} of samples; waits: ${Object.entries(w.dbWaits ?? {}).slice(0, 3).map(([k, v]) => `${k} ${fmt(v)}`).join(', ') || 'none'}` : '-');
  if (p.knee) {
    for (const s of p.knee.steps ?? []) {
      add(`Knee: ${s.claimers} claimers over ${s.clientKeys} keys, ${s.seconds} s`, `${fmt(s.itemsPerSecond)} items/s; claim ${short(s.claimMs)}; complete ${short(s.completeMs)}; RPA Control's own time: claim ${short(s.serverMs?.claim)}, complete ${short(s.serverMs?.complete)}`);
      add(`Knee: ${s.claimers} claimers, what was busy`, `${cpu(s)}; ${pool(s)}; leader ${s.leaderRssPeakMiB} MiB at most; load process event loop p99 ${s.generatorLoopDelayMs?.p99} ms`);
    }
    for (const w of p.knee.waitingClaims ?? []) {
      add(`Claims waiting on an empty queue: ${w.waitingClaims}, one item added every ${w.everyMs} ms`, `${fmt(w.claimTriesPerItem)} claim tries and ${fmt(w.transactionsPerItem)} transactions per item; add to claim ${short(w.addToClaimMs)}; ${cpu(w)}`);
    }
  }
  if (p.payload) {
    for (const s of p.payload.sizes ?? []) {
      add(`Payload ${fmt(s.bytes)} bytes: ${fmt(s.items)} items added, ${s.itemsPerAdd} an add`, `${fmt(s.add.itemsPerSecond)} items/s, ${s.add.mibPerSecond} MiB/s; add ${short(s.add.addMs)}; leader ${s.add.leaderRssPeakMiB} MiB at most`);
      add(`Payload ${fmt(s.bytes)} bytes: claimed and completed with a result as large, ${s.drain.claimers} claimers`, `${fmt(s.drain.itemsPerSecond)} items/s, ${s.drain.mibPerSecondEachWay} MiB/s each way; claim ${short(s.drain.claimMs)}; complete ${short(s.drain.completeMs)}; leader ${s.drain.leaderRssPeakMiB} MiB at most; ${cpu(s.drain)}`);
      add(`Payload ${fmt(s.bytes)} bytes: database`, `items table ${fmt(s.databaseMiB.before.itemsMiB)} MiB before, ${fmt(s.databaseMiB.afterAdds.itemsMiB)} after the adds, ${fmt(s.databaseMiB.afterCompletes.itemsMiB)} after the completes (${fmt(s.databaseKiBPerItem.payload)} KiB an item for its payload, ${fmt(s.databaseKiBPerItem.result)} KiB for its result)`);
    }
    const b = p.payload.burst;
    if (b) {
      add(`Claims of ${b.itemsPerClaim} items of ${fmt(b.itemBytes)} bytes at once (leader limit ${p.payload.memoryLimit})`, `${(b.levels ?? []).map((l) => `${l.claimsAtOnce} at once (${l.answerMiBAtOnce} MiB of answers): peak ${l.leaderMiB.peakAfter} MiB, claim max ${l.claimMs?.max} ms${l.controlEvents?.length ? `, ${l.controlEvents.join(', ')}` : ''}`).join('; ')}${b.stoppedBy ? `; stopped: ${b.stoppedBy}` : ''}`);
    }
    const m = p.payload.documentedMaximum;
    if (m) add(`Payload and result of ${fmt(m.bytes)} bytes (the documented maximum); of one byte more`, `payload ${m.payloadAtMax}; result ${m.resultAtMax}; one more: payload ${m.payloadPastMax}, result ${m.resultPastMax}`);
  }
  if (p.multi?.quiet) {
    const m = p.multi;
    add(`${m.queues} queues at once: ${m.busyQueues} filled and drained (${fmt(m.itemsEach)} items, ${m.claimersEach} claimers each)`, `${m.seconds} s: ${fmt(m.itemsPerSecondAll)} items/s in all, ${fmt(m.itemsPerSecondPerQueue?.min)} to ${fmt(m.itemsPerSecondPerQueue?.max)} per queue; claim ${short(m.claimMs)}; complete ${short(m.completeMs)}; ${cpu(m)}`);
    add('The quiet queue: from an add to its claim, idle; while the others drained', `${ms(m.quiet?.addSentToClaimMs?.idle)}; ${ms(m.quiet?.addSentToClaimMs?.busy)}; over ${m.quiet?.overBoundMs / 1000} s: ${m.quiet?.over}`);
  }
  if (p.defer?.deferUntil) {
    const d = p.defer;
    add(`Defer Until: ${fmt(d.deferUntil?.spread)} items over ${d.deferUntil?.spreadOverSeconds} s, ${fmt(d.deferUntil?.burst)} at one time, beside a drain`, `handed out after their time by ${ms(d.deferUntil?.handedOutLateMs?.spread)} (spread); ${ms(d.deferUntil?.handedOutLateMs?.burst)} (at one time); before their time: ${d.deferUntil?.early}; due and not yet released at most ${fmt(d.sweeperOverdueAtMost?.items)} items, the oldest ${d.sweeperOverdueAtMost?.seconds} s`);
    add(`Deferred by the claimer (${d.deferredByClaimer?.aheadSeconds} s ahead), ${fmt(d.deferredByClaimer?.items)} items`, `handed out again after their time by ${ms(d.deferredByClaimer?.handedOutLateMs)}; before: ${d.deferredByClaimer?.early}; attempt not given back: ${d.deferredByClaimer?.attemptNotGivenBack}`);
    const e = d.extend ?? {};
    add(`Locks of ${e.lockSeconds} s extended every ${e.everySeconds} s for ${e.forSeconds} s: ${fmt(e.items)} items; ${fmt(e.abandoned)} left alone`, `${fmt(e.extends)} extends, ${short(e.extendMs)}; lost before the lock ran out: ${e.lostBeforeRunOut}; extended late by this test: ${e.extendedLateByThisTest}; extended items in review: ${e.sweptExtended}; the ones left alone in review ${ms(e.abandonedInReviewMsAfterLock)} after their lock ran out`);
    add('Defer and extend: the drain beside, what was busy', `${fmt(d.loadBeside?.itemsPerSecond)} items/s; claim ${short(d.loadBeside?.claimMs)}; ${cpu(d)}; ${pool(d)}`);
  }
  for (const name of ['payload', 'defer']) {
    if (p[name]?.controlEvents?.length) add(`RPA Control's container during ${name}`, p[name].controlEvents.join('; '));
  }
  for (const [label, d] of [['after the drain', p.drain?.disk], ['at the end', r.disk]]) {
    if (d?.items) add(`On disk ${label} (indexes and TOAST included)`, `items: ${fmt(d.items.rows)} rows, ${fmt(d.items.bytes)} bytes, ${fmt(d.items.bytesPerRow)} a row; audit_outbox: ${fmt(d.auditOutbox?.rows)} events, ${fmt(d.auditOutbox?.bytes)} bytes, ${fmt(d.auditOutbox?.bytesPerRow)} an event`);
  }
  add('Errors in RPA Control\'s log', Object.entries(r.logErrors ?? {}).map(([k, v]) => `${fmt(v)} × ${k}`).join('; ') || 'none');
  add('Load generator event loop delay', `p99 ${r.client?.loadProcessLoopDelayMs.p99} ms, max ${r.client?.loadProcessLoopDelayMs.max} ms`);
  add('Invariants', failures.length ? `FAILED: ${failures.join('; ')}` : 'all held');
  return ['| Measure | Result |', '|---|---|', ...rows.map(([k, v]) => `| ${k} | ${String(v).replaceAll('|', '/')} |`)].join('\n');
}

let status = 0;
try {
  await measure();
  status = failures.length ? 1 : 0;
} catch (e) {
  process.stderr.write(`queue-load: the measurement failed: ${e.stack ?? e}\n`);
  failures.push(`the measurement failed: ${e.message}`);
  status = 2;
} finally {
  result.failures = failures;
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'queue-load.json'), `${JSON.stringify(result, null, 2)}\n`);
  const text = table();
  writeFileSync(join(out, 'queue-load.md'), `${text}\n`);
  process.stdout.write(`\n${text}\n`);
  for (const f of failures) process.stderr.write(`FAIL: ${f}\n`);
}
process.exitCode = status;
setTimeout(() => process.exit(status), 1_500).unref();
