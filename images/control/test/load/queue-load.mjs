#!/usr/bin/env node
// The work queues under load and under failure, for the capacity page (docs/reference/capacity.md). Started by
// images/control/test/load/queue-load.sh, which brings up RPA Control (the image built from this tree), PostgreSQL 17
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
//             queue. Invariants: every one of the 20,000 ends in review because its lock ran out (outcome none, one
//             queue.item.review event with reason lock_expired each), the sweeper moves at most its batch per round;
//             the other claimers' claim time before and during the sweep is measured.
//   pg        A drain of 30,000 items, PostgreSQL restarted in the middle (docker restart). Invariants: RPA Control
//             goes on by itself; nothing is left new or in progress; every item is done or, when the answer of its
//             claim was lost, in review after its lock; no item handed out twice; done in the database equals done
//             as the clients saw it.
//   retention The filled queue's done items and the dead queue's review items are put 31 days back (an UPDATE of
//             updated_at: retention is days); the sweeper deletes the done ones in bounded batches while 10 claimers
//             work on another queue, and keeps the review ones. Measured for RPA_QLOAD_RETENTION_S.
//   deep      Claim time with 10,000 items waiting, with 1,000,000 more waiting, and with those 1,000,000 done and not
//             yet swept (the items are written with INSERT ... generate_series and one UPDATE: through the API a
//             million adds would take most of the run). Also the time of one /metrics read, which counts items.
//   failover  Two replicas behind the balancer; a drain of 30,000 items; the leader killed (docker kill) in the middle.
//             Invariants as for pg, plus: the other replica leads under the next epoch, never two at once.
//
// Prints one table (Markdown) and writes it and a JSON file into RPA_QLOAD_OUT. Neither holds a payload, a key or a
// lock token. Exits 1 when an invariant broke, 2 when the measurement could not be made. Latencies and rates are
// reported, never judged; each phase has a deadline, so a hang fails it.
//
// Settings (environment, set by queue-load.sh): RPA_QLOAD_URL (https://<host>:<port>, the balancer), RPA_QLOAD_ADDRESS
// (the address that host name stands for here), RPA_QLOAD_CA_FILE, RPA_QLOAD_PROJECT (the compose project),
// RPA_QLOAD_COMPOSE (a script that runs docker compose with the stack's files), RPA_QLOAD_OUT, RPA_QLOAD_POSTGRES (the
// database's version, for the report). Sizes: RPA_QLOAD_FILL (200000), RPA_QLOAD_DEEP (1000000), RPA_QLOAD_DEAD
// (20000), RPA_QLOAD_FAILURE_ITEMS (30000), RPA_QLOAD_RETENTION_S (60). Node 22 or later, no dependency.
import { execFile, spawn } from 'node:child_process';
import dns from 'node:dns';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:https';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { QUEUE_LIMITS, QUEUE_NEXT } from '../../protocol/limits.mjs';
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
const DEAD = number('RPA_QLOAD_DEAD', 20_000, 1_000, 1_000_000);
const FAILURE_ITEMS = number('RPA_QLOAD_FAILURE_ITEMS', 30_000, 3_000, 1_000_000);
const RETENTION_S = number('RPA_QLOAD_RETENTION_S', 60, 10, 3_600);
const ALL_PHASES = ['fill', 'drain', 'poll', 'dead', 'pg', 'retention', 'deep', 'failover'];
const PHASES = (env.RPA_QLOAD_PHASES || ALL_PHASES.join(',')).split(',').map((p) => p.trim());
for (const p of PHASES) if (!ALL_PHASES.includes(p)) stop(`RPA_QLOAD_PHASES: unknown phase ${p} (phases: ${ALL_PHASES.join(', ')})`);

// The sizes of the phases that are not settings.
const PRODUCERS = 8;
const DUPLICATE_REFERENCES = 100;
const DUPLICATE_PRODUCERS = 10;
const DRAIN_CLAIMERS = 50;
const DRAIN_KEYS = 5;
const POLL_KEYS = 4;
const DEAD_CLAIMERS = Math.ceil(DEAD / QUEUE_NEXT.maxLimit);
const DEAD_LOCK_S = QUEUE_NEXT.minLockSeconds;
const LIVE_CLAIMERS = 10;
const FAILURE_CLAIMERS = 20;
const FAILURE_LOCK_S = 60;
const DEEP_SAMPLE = 2_000;
const DEEP_READY = 10_000;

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
/** Item counts of a queue by status. */
async function statusCounts(queue) {
  const rows = await sql(`SELECT status, count(*) FROM items WHERE queue = '${queue}' GROUP BY status ORDER BY status`);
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

// /metrics on the replica's admin listener (127.0.0.1:8081 in its container, on no network), and how long it took.
const METRICS_JS = "const t = performance.now(); const r = await fetch('http://127.0.0.1:8081/metrics'); const text = await r.text(); process.stdout.write(`${Math.round(performance.now() - t)}\\n${text}`);";
async function metrics(i) {
  const text = await withInput('docker', ['exec', '-i', replica(i), 'node', '--input-type=module', '-'], METRICS_JS);
  const nl = text.indexOf('\n');
  return { ms: Number(text.slice(0, nl)), text: text.slice(nl + 1) };
}
const metricValue = (text, line) => {
  const m = new RegExp(`^${line.replace(/[{}"=,]/g, (c) => `\\${c}`)} (\\S+)$`, 'm').exec(text);
  return m ? Number(m[1]) : null;
};

/** Which of the replicas lead now, by their rpa_control_leader. */
async function leading(replicas) {
  const out = [];
  for (const i of replicas) {
    try {
      if (metricValue((await metrics(i)).text, 'rpa_control_leader') === 1) out.push(i);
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
  return JSON.parse(await docker('exec', replica(i), '/opt/rpa-control/entrypoint.sh', 'control', ...args, '--json'));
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

/** Runs fn over 0..n-1, atOnce at a time. */
async function each(n, atOnce, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, n) }, async () => {
    while (next < n) await fn(next++);
  }));
}

/** Adds count items (references prefix-0 ... ) in adds of 100 from the producers at once; the add times. */
async function addItems(producers, queue, count, prefix) {
  const times = [];
  const batches = Math.ceil(count / QUEUE_LIMITS.maxAddItems);
  let added = 0;
  let skipped = 0;
  let next = 0;
  await Promise.all(producers.map(async (p) => {
    while (next < batches) {
      const b = next++;
      const from = b * QUEUE_LIMITS.maxAddItems;
      const items = [];
      for (let n = from; n < Math.min(count, from + QUEUE_LIMITS.maxAddItems); n++) items.push({ reference: `${prefix}-${n}`, payload: { n } });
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
  settings: { phases: PHASES, fill: FILL, deep: DEEP, dead: DEAD, failureItems: FAILURE_ITEMS, retentionSeconds: RETENTION_S },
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
 */
async function drain({ phase, clients, queue, lockSeconds, max = 10, waitMs = 2_000, deadlineMs, until, handed, onDone }) {
  const claimMs = [];
  const completeMs = [];
  const done = new Set();
  const lost = [];
  const unexpected = new Map();
  const deadline = Date.now() + deadlineMs;
  let hung = false;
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
      for (const it of items) {
        handed.set(it.id, (handed.get(it.id) ?? 0) + 1);
        const cr = await send(c, completePath(it.id), { lockToken: it.lockToken, outcome: 'done' }, 'complete');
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
  return { claimMs, completeMs, done, lost, unexpected };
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

async function phaseFill() {
  const phase = 'fill';
  const k = [await makeKey('fill-1', ['fill']), await makeKey('fill-2', ['fill'])];
  const producers = Array.from({ length: PRODUCERS }, (_, i) => client(k[i % 2], `p${i}`, 1));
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
    items: FILL, producers: PRODUCERS, seconds: seconds(tookMs), itemsPerSecond: Math.round(FILL / (tookMs / 1000)), addsPerSecond: Math.round(add.times.length / (tookMs / 1000)),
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
    claimMs: spread(d.claimMs), completeMs: spread(d.completeMs), ...sampled, answers: sortedObject(answers),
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
  const k = await makeKey('dead-1', ['dead', 'live']);
  const producers = Array.from({ length: 4 }, (_, i) => client(k, `dead-producer-${i}`, 1));
  await addItems(producers, 'dead', DEAD, 'x');
  await addItems(producers, 'live', 50_000, 'l');
  const dying = Array.from({ length: DEAD_CLAIMERS }, (_, i) => client(k, `dead-${i}`, 1));
  const claimed = new Set();
  await each(dying.length, 20, async (i) => {
    const c = dying[i];
    for (let n = 0; n < QUEUE_NEXT.maxLimit / QUEUE_NEXT.maxItems; n++) {
      const r = await send(c, claimPath('dead'), { max: QUEUE_NEXT.maxItems, waitMs: 0, lockSeconds: DEAD_LOCK_S, watcher: c.watcher, limit: QUEUE_NEXT.maxLimit }, 'claim');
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
    const n = await sqlNumber("SELECT count(*) FROM items WHERE queue = 'dead' AND status = 'review'");
    series.push({ at: Date.now(), n });
    if (n >= DEAD || Date.now() > deadline) break;
    await sleep(1_000);
  }
  const samples = await stopLive();
  const sampled = await stopSampling();
  const firstAt = series.find((s) => s.n > 0)?.at ?? null;
  const allAt = series.find((s) => s.n >= DEAD)?.at ?? null;
  const counts = await statusCounts('dead');
  const noOutcome = await sqlNumber("SELECT count(*) FROM items WHERE queue = 'dead' AND status = 'review' AND outcome IS NULL");
  const events = await sqlNumber("SELECT count(*) FROM audit_outbox WHERE event->>'event' = 'queue.item.review' AND event->>'reason' = 'lock_expired' AND event->>'queue' = 'dead'");
  // A sweeper batch is one transaction and writes its now() as updated_at on every item it moves: the batches, exactly.
  // Batches less than 2.5 s apart are one round's (a job takes at most 2 s and a batch; rounds start 5 s apart).
  const batches = (await sql("SELECT round(extract(epoch FROM updated_at) * 1000), count(*) FROM items WHERE queue = 'dead' AND status = 'review' GROUP BY updated_at ORDER BY updated_at"))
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
    items: DEAD, dyingClaimers: DEAD_CLAIMERS, lockSeconds: DEAD_LOCK_S, inReview: counts.review ?? 0, reviewEvents: events,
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
  const reviewBefore = await sqlNumber("SELECT count(*) FROM items WHERE queue = 'dead' AND status = 'review'");
  // 31 days back: the queues' retention is 30 days, the least it can be is 1 day.
  const t0 = Date.now();
  await sql("UPDATE items SET updated_at = now() - interval '31 days' WHERE queue IN ('fill', 'dead')");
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
  const reviewAfter = await sqlNumber("SELECT count(*) FROM items WHERE queue = 'dead' AND status = 'review'");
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

const PHASE_RUN = { fill: phaseFill, drain: phaseDrain, poll: phasePoll, dead: phaseDead, pg: phasePg, retention: phaseRetention, deep: phaseDeep, failover: phaseFailover };

async function measure() {
  lead = await leader([1]);
  await admin(lead, 'queue', 'create', 'fill');
  for (const q of ['poll', 'dead', 'live', 'pg', 'retention', 'deep', 'failover']) await admin(lead, 'queue', 'create', q);
  result.environment.leaderIdleRssMiB = await rssMiB(lead);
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
  result.logErrors = await logErrors();
  result.client = { loadProcessLoopDelayMs: { p99: Math.round(loop.percentile(99) / 1e6), max: Math.round(loop.max / 1e6) } };
}

function table() {
  const r = result;
  const p = r.phases;
  const rows = [['Host; PostgreSQL', `${r.environment.cpus} CPUs, ${r.environment.memoryGiB} GiB${r.environment.commit ? `, commit ${r.environment.commit.slice(0, 8)}` : ''}; ${r.environment.postgres ?? 'unknown'}; RPA Control's database pool ${r.environment.databasePoolMax}`]];
  const add = (k, v) => rows.push([k, v]);
  if (p.fill) {
    add(`Fill: ${fmt(p.fill.items)} items in adds of 100, ${p.fill.producers} producers`, `${p.fill.seconds} s: ${fmt(p.fill.itemsPerSecond)} items/s, ${fmt(p.fill.addsPerSecond)} adds/s; add ${ms(p.fill.addMs)}`);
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
