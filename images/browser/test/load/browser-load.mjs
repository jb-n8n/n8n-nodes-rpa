#!/usr/bin/env node
// The browser service under load, for the capacity page (docs/reference/capacity.md). Started by
// images/browser/test/load/browser-load.sh, which builds the rpa-browser image from this tree and makes the gate's
// token. Everything goes through the real gate: sessions connect as the RPA node connects, with the engine's own copy of
// playwright-core (packages/engine) and the engine's connect options (packages/engine/src/browser/session.ts: the token
// as a Bearer header, a connect timeout of 10 s, and on the gate's busy or draining answer a new try after 1 s ±20 %).
// The engine's openSession is not used: it needs a portal policy and blocks the private address the test's page is on.
//
// Each session does one fixed piece of work, again and again with 0.5 s between: open the test's form page (served by
// this process on the address of Docker's default bridge, no outside site), fill five fields, submit, read the 50 rows
// of the table that answers and check that it holds what was submitted, and take a full-page screenshot.
//
// Phases, one replica at a time (docker run, hardened like the compose stack: no capabilities, no privilege
// escalation, no swap, a process limit):
//   sweep     A replica with 8 sessions allowed (BROWSER_GATE_MAX_SESSIONS=8), 8 GiB and 2 CPUs, so the memory limit
//             does not bind at the documented 1 GiB a session. Its memory and CPU (docker stats) idle; while 5
//             sessions connect one after the other and close (connect to a usable page, alone); with 1, 2, 4, 6 and 8
//             sessions open and working (RPA_BLOAD_STEP_S each, peak and steady); and after all have closed (20 s and
//             about 80 s later). Its processes by name and their memory: idle, with 8 working, after the close.
//   limit     A replica with the product's defaults: 4 sessions, 4 GiB (the compose stack's limit and the chart's) and
//             2 CPUs (the chart's request), on RPA_BLOAD_PORT. Full of working sessions: its memory and CPU for 20 s;
//             the answer to one more connection and how fast it comes; a waiting client (retrying as the engine
//             does) against a session that closes, five times; 8 clients that connect, hold and close as fast as
//             they can for 20 s with 2 sessions free; and requests the gate must refuse for each other reason (no
//             token, a launch option it does not allow, an upgrade that is not WebSocket).
//   restart   The same replica, still full, gets SIGTERM (a rolling restart's stop). For 8 s new connections and
//             /healthz are tried while the open sessions go on working; then they close, the replica exits, and a new
//             replica starts on the same port. A client that started waiting during the drain gets a session from it.
//
// Invariants (a broken one fails the run): no replica ever holds more sessions than its limit (as the clients count
// them and as the gate's gauge says); no connection is accepted while the replica drains, and no session open at the
// SIGTERM is cut before it closes; the drained replica exits with 0 once its sessions closed; the gate's counters
// (sessions accepted, refusals by reason) equal what the clients were answered. Times, memory and CPU are reported,
// never judged.
//
// Prints one table (Markdown) and writes it and a JSON file into RPA_BLOAD_OUT. Neither holds the token. Exits 1 when
// an invariant broke, 2 when the measurement could not be made.
//
// Settings (environment, set by browser-load.sh): RPA_BLOAD_IMAGE, RPA_BLOAD_ENV_FILE (the docker env file with the
// gate's token), RPA_BLOAD_TOKEN_FILE, RPA_BLOAD_METRICS_TOKEN_FILE (the metrics token, mounted into each replica),
// RPA_BLOAD_PAGE_HOST (the bridge's gateway address), RPA_BLOAD_LABEL (a label for
// the replicas), RPA_BLOAD_OUT. RPA_BLOAD_STEP_S: the steady part of each sweep level (30 s); RPA_BLOAD_PORT: the limit
// and restart replicas' port on 127.0.0.1 (41980). Node 22 or later; the only dependency is the engine's playwright-core.
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';

const env = process.env;
function stop(message) {
  process.stderr.write(`browser-load: ${message}\n`);
  process.exit(2);
}
const number = (name, fallback, min, max) => {
  const v = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
  if (!Number.isInteger(v) || v < min || v > max) stop(`${name} must be a whole number from ${min} to ${max}`);
  return v;
};
const IMAGE = env.RPA_BLOAD_IMAGE ?? '';
if (!IMAGE) stop('RPA_BLOAD_IMAGE must name the rpa-browser image');
const ENV_FILE = env.RPA_BLOAD_ENV_FILE ?? '';
if (!ENV_FILE) stop('RPA_BLOAD_ENV_FILE must name the env file with the gate token');
let TOKEN = '';
try {
  TOKEN = readFileSync(env.RPA_BLOAD_TOKEN_FILE ?? '', 'utf8').trim();
} catch {
  stop('RPA_BLOAD_TOKEN_FILE must name a readable file');
}
if (TOKEN.length < 32) stop('RPA_BLOAD_TOKEN_FILE must hold a token of at least 32 characters');
// The metrics token: the file is mounted into each replica (BROWSER_GATE_METRICS_TOKEN_FILE) and sent on every /metrics read.
const METRICS_TOKEN_FILE = env.RPA_BLOAD_METRICS_TOKEN_FILE ?? '';
let METRICS_TOKEN = '';
try {
  METRICS_TOKEN = readFileSync(METRICS_TOKEN_FILE, 'utf8').trim();
} catch {
  stop('RPA_BLOAD_METRICS_TOKEN_FILE must name a readable file');
}
if (!/^rpa_mt_[A-Za-z0-9_-]{43,}$/.test(METRICS_TOKEN)) stop('RPA_BLOAD_METRICS_TOKEN_FILE must hold a metrics token (rpa_mt_ and at least 43 base64url characters)');
/** Where the image's gate writes its health token (BROWSER_GATE_HEALTH_TOKEN_FILE's default). */
const HEALTH_TOKEN_FILE = '/tmp/rpa-browser/health-token';
const PAGE_HOST = env.RPA_BLOAD_PAGE_HOST ?? '';
if (!/^\d+\.\d+\.\d+\.\d+$/.test(PAGE_HOST)) stop('RPA_BLOAD_PAGE_HOST must be an IPv4 address');
const LABEL = env.RPA_BLOAD_LABEL ?? '';
if (!/^[a-z0-9.-]+=[A-Za-z0-9._-]+$/.test(LABEL)) stop('RPA_BLOAD_LABEL must be name=value');
const out = env.RPA_BLOAD_OUT ?? '';
if (!out) stop('RPA_BLOAD_OUT must name a folder');
const STEP_S = number('RPA_BLOAD_STEP_S', 30, 5, 300);
const PORT = number('RPA_BLOAD_PORT', 41980, 1024, 65535);

const { chromium } = createRequire(new URL('../../../../packages/engine/package.json', import.meta.url))('playwright-core');

// The engine's connect (packages/engine/src/browser/session.ts): CONNECT_TIMEOUT_MS, SESSION_RETRY_MS and GATE_NO_SESSION.
const CONNECT_TIMEOUT_MS = 10_000;
const retryMs = () => Math.round(1_000 * (0.8 + 0.4 * Math.random()));
const GATE_NO_SESSION = /\s503\b[^\n]*\n\s*rpa-browser (busy|draining)\b/;

// The replicas. A: the sweep, so the memory limit does not bind at 1 GiB a session; B: the product's defaults.
const SWEEP_LEVELS = [1, 2, 4, 6, 8];
const SWEEP_REPLICA = { sessions: 8, memory: '8g', cpus: '2', pids: 2048 };
const DEFAULT_REPLICA = { sessions: 4, memory: '4g', cpus: '2', pids: 1024, drainSeconds: 60 };
const ALONE_SAMPLES = 5;
const IDLE_S = 15;
const AFTER_CLOSE_WAIT_S = 20;
const AFTER_CLOSE_S = 10;
const AFTER_CLOSE_LATER_S = 90;
const THINK_MS = 500;
const BUSY_PROBES = 20;
const BUSY_CONNECTS = 5;
const HANDOFFS = 5;
const STORM_CLIENTS = 8;
const STORM_FREE = 2;
const STORM_S = 20;
const REFUSAL_PROBES = 3;
const FULL_S = 20;
const DRAIN_PROBE_S = 8;
const ROWS = 50;
const REASONS = ['capacity', 'draining', 'unauthorized', 'forbidden', 'bad_request'];

const failures = [];
const problems = [];
const result = { environment: {}, replicas: {}, phases: {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scrub = (s) => String(s).split(TOKEN).join('<token>').split(METRICS_TOKEN).join('<metrics token>');
const firstLine = (e) => scrub(e?.message ?? e).split('\n').filter(Boolean).slice(0, 2).join(' / ').slice(0, 300);
const log = (m) => process.stdout.write(`browser-load: ${m}\n`);
const round = (x, d = 0) => (x === undefined || x === null || Number.isNaN(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
function pct(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
}
const summary = (values) => (values.length ? { n: values.length, p50: pct(values, 50), p95: pct(values, 95), max: pct(values, 100) } : null);

// ---- docker

function docker(args, timeout = 300_000) {
  return new Promise((resolve) => {
    execFile('docker', args, { timeout, maxBuffer: 32 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: scrub(stderr) });
    });
  });
}
async function dockerOk(args, what) {
  const r = await docker(args);
  if (r.code !== 0) throw new Error(`${what}: ${r.stderr.trim().split('\n')[0]}`);
  return r.stdout.trim();
}

function httpGet(port, path, headers = {}, timeout = 5_000) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, timeout, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Starts a replica and waits until /healthz answers 200 (the gate and the run-server both up), asked with the health
 * token the gate wrote in the container. Returns its record: { name, id, port, metricsPort, health, readyMs, tally,
 * open, maxOpen }, where `health` is the Authorization header for /healthz. `port` 0 publishes the gate on a free port.
 */
async function startReplica(name, spec, port = 0) {
  const envArgs = [];
  if (spec.sessions !== DEFAULT_REPLICA.sessions) envArgs.push('-e', `BROWSER_GATE_MAX_SESSIONS=${spec.sessions}`);
  if (spec.drainSeconds) envArgs.push('-e', `BROWSER_GATE_DRAIN_SECONDS=${spec.drainSeconds}`);
  const container = `${LABEL.split('=')[1].toLowerCase().replace(/[^a-z0-9-]/g, '-')}-${name}`;
  const started = Date.now();
  const id = await dockerOk(['run', '-d', '--name', container, '--label', LABEL, '--env-file', ENV_FILE, ...envArgs,
    '-e', 'BROWSER_GATE_METRICS_TOKEN_FILE=/run/secrets/rpa-browser/metrics-token',
    '--mount', `type=bind,src=${METRICS_TOKEN_FILE},dst=/run/secrets/rpa-browser/metrics-token,readonly`,
    '-p', port ? `127.0.0.1:${port}:3000` : '127.0.0.1::3000', '-p', '127.0.0.1::9464',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--memory', spec.memory, '--memory-swap', spec.memory, '--cpus', spec.cpus, '--pids-limit', String(spec.pids), IMAGE], `docker run ${name}`);
  const published = async (p) => {
    const mapped = (await dockerOk(['port', id, `${p}/tcp`], `docker port ${name}`)).split('\n')[0];
    return Number(mapped.slice(mapped.lastIndexOf(':') + 1));
  };
  const replica = { name, id, spec, port: await published(3000), metricsPort: await published(9464), tally: newTally(), open: new Set(), maxOpen: 0 };
  for (const until = Date.now() + 90_000; ; await sleep(200)) {
    if (!replica.health) {
      const read = await docker(['exec', id, 'cat', HEALTH_TOKEN_FILE], 10_000);
      if (read.code === 0 && /^rpa_ht_[A-Za-z0-9_-]{43}$/.test(read.stdout.trim())) replica.health = { Authorization: `Bearer ${read.stdout.trim()}` };
    }
    const h = replica.health ? await httpGet(replica.port, '/healthz', replica.health).catch(() => null) : null;
    if (h?.status === 200) break;
    if (Date.now() > until) throw new Error(`replica ${name} did not answer /healthz 200 within 90 s; its log:\n${(await logsOf(id)).slice(-2000)}`);
  }
  replica.readyMs = Date.now() - started;
  log(`replica ${name} ready in ${replica.readyMs} ms (${spec.sessions} sessions, ${spec.memory}, ${spec.cpus} CPUs)`);
  return replica;
}
const logsOf = async (id) => { const r = await docker(['logs', id], 30_000); return scrub(`${r.stdout}${r.stderr}`); };
const removeReplica = (r) => docker(['rm', '-f', '-v', r.id], 60_000);

/**
 * The container's own cgroup files, read inside it: the memory peak since start, the OOM kills, and the memory now split
 * into anonymous memory (the processes') and file cache (Chromium's files in /tmp among them). Unknown values are null.
 */
async function cgroupFacts(r) {
  const peak = await docker(['exec', r.id, 'cat', '/sys/fs/cgroup/memory.peak'], 20_000);
  const events = await docker(['exec', r.id, 'cat', '/sys/fs/cgroup/memory.events'], 20_000);
  const stat = await docker(['exec', r.id, 'cat', '/sys/fs/cgroup/memory.stat'], 20_000);
  const field = (text, name) => { const m = new RegExp(`^${name} (\\d+)$`, 'm').exec(text); return m ? Number(m[1]) : null; };
  const mibOf = (bytes) => (bytes === null ? null : round(bytes / 1048576));
  return {
    memoryPeakMiB: peak.code === 0 && /^\d+$/.test(peak.stdout.trim()) ? mibOf(Number(peak.stdout.trim())) : null,
    oomKills: field(events.stdout, 'oom_kill'), anonMiB: mibOf(field(stat.stdout, 'anon')), fileMiB: mibOf(field(stat.stdout, 'file')),
  };
}

/**
 * The container's processes grouped by name (/proc/<pid>/comm, never the command line: the run-server's holds its
 * secret path), with their resident memory (VmRSS; shared pages count in each process, so the sum overstates).
 * Sorted by memory; null when it cannot be read.
 */
async function processesOf(r) {
  const script = 'for d in /proc/[0-9]*; do printf "%s|%s\\n" "$(cat "$d/comm" 2>/dev/null)" "$(grep -s "^VmRSS:" "$d/status")"; done';
  const res = await docker(['exec', r.id, 'sh', '-c', script], 30_000);
  if (res.code !== 0) return null;
  const groups = new Map();
  for (const line of res.stdout.split('\n')) {
    const [name, rss] = line.split('|');
    if (!name) continue;
    const kib = Number(/(\d+)\s*kB/.exec(rss ?? '')?.[1] ?? 0);
    const g = groups.get(name) ?? { name, count: 0, kib: 0, largestKib: 0 };
    g.count += 1;
    g.kib += kib;
    g.largestKib = Math.max(g.largestKib, kib);
    groups.set(name, g);
  }
  return [...groups.values()].sort((a, b) => b.kib - a.kib)
    .map((g) => ({ name: g.name, count: g.count, rssMiB: round(g.kib / 1024), largestMiB: round(g.largestKib / 1024) }));
}

const UNITS = { B: 1, KB: 1e3, KIB: 1024, MB: 1e6, MIB: 1048576, GB: 1e9, GIB: 1073741824, TB: 1e12, TIB: 1099511627776 };
function toMiB(text) {
  const m = /^\s*([\d.]+)\s*([A-Za-z]+)\s*$/.exec(text ?? '');
  const unit = m && UNITS[m[2].toUpperCase()];
  return unit ? (Number(m[1]) * unit) / 1048576 : null;
}

/** docker stats of one container, streamed (about one sample a second): memory (as docker stats counts it), CPU cores, PIDs. */
function statsStream(r) {
  const samples = [];
  const child = spawn('docker', ['stats', '--format', '{{json .}}', r.id], { stdio: ['ignore', 'pipe', 'ignore'] });
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const raw of lines) {
      // Between refreshes docker stats writes terminal control sequences; the JSON object is what is left.
      const line = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
      const at = line.indexOf('{');
      if (at < 0) continue;
      try {
        const s = JSON.parse(line.slice(at));
        const mem = toMiB(String(s.MemUsage ?? '').split('/')[0]);
        const cpu = Number.parseFloat(String(s.CPUPerc ?? '').replace('%', ''));
        if (mem === null || !Number.isFinite(cpu)) continue;
        samples.push({ t: Date.now(), memMiB: mem, cpu: cpu / 100, pids: Number(s.PIDs) });
      } catch {
        // A partial line: skipped.
      }
    }
  });
  return { samples, stop: () => child.kill() };
}
/** Memory, CPU and PIDs of the samples in [from, to]: the peak, the median (steady) and the mean CPU. */
function windowOf(stats, from, to) {
  const s = stats.samples.filter((x) => x.t >= from && x.t <= to);
  if (!s.length) return null;
  const mem = s.map((x) => x.memMiB);
  const cpu = s.map((x) => x.cpu);
  return {
    samples: s.length,
    memMiB: { steady: round(pct(mem, 50)), peak: round(Math.max(...mem)) },
    cpuCores: { mean: round(cpu.reduce((a, b) => a + b, 0) / cpu.length, 2), peak: round(Math.max(...cpu), 2) },
    pidsMax: Math.max(...s.map((x) => x.pids).filter(Number.isFinite)),
  };
}

// ---- the gate

const newTally = () => ({ sessions: 0, capacity: 0, draining: 0, unauthorized: 0, forbidden: 0, bad_request: 0, unknown: 0 });

async function metrics(r) {
  const { status, body } = await httpGet(r.metricsPort, '/metrics', { Authorization: `Bearer ${METRICS_TOKEN}` });
  if (status !== 200) throw new Error(`/metrics answered ${status}`);
  const v = (name) => {
    const line = body.split('\n').find((l) => l.startsWith(`${name} `));
    return line === undefined ? undefined : Number(line.slice(name.length + 1));
  };
  return {
    active: v('rpa_browser_sessions_active'), capacity: v('rpa_browser_sessions_capacity'), draining: v('rpa_browser_draining'),
    sessionsTotal: v('rpa_browser_sessions_total'), refused: Object.fromEntries(REASONS.map((x) => [x, v(`rpa_browser_refused_total{reason="${x}"}`)])),
  };
}

/** Reads the gate's gauge every 250 ms until stopped: the most sessions it reported open, and every reading above its limit. */
function watchGauge(r) {
  let on = true;
  r.gaugeMax = 0;
  r.gaugeOver = [];
  const loop = (async () => {
    while (on) {
      const m = await metrics(r).catch(() => null);
      if (m && Number.isFinite(m.active)) {
        r.gaugeMax = Math.max(r.gaugeMax, m.active);
        if (m.active > m.capacity) r.gaugeOver.push(m.active);
      }
      await sleep(250);
    }
  })();
  return async () => { on = false; await loop; };
}

/**
 * One raw upgrade request to the gate (no client library), timed. `kind` says what is sent: 'session' (the token and a
 * WebSocket upgrade), 'unauthorized' (a wrong token), 'forbidden' (the token and a launch option of the wrong type),
 * 'bad_request' (the token and an upgrade to something else). The answer is counted in the replica's tally.
 */
function rawUpgrade(r, kind, tally = r.tally) {
  const headers = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', Authorization: `Bearer ${TOKEN}` };
  if (kind === 'unauthorized') headers.Authorization = `Bearer ${'0'.repeat(TOKEN.length)}`;
  if (kind === 'forbidden') headers['x-playwright-launch-options'] = '{"headless":"yes"}';
  if (kind === 'bad_request') headers.Upgrade = 'h2c';
  return new Promise((resolve) => {
    const t0 = performance.now();
    let settled = false;
    const done = (status, state) => {
      if (settled) return;
      settled = true;
      const ms = Math.round(performance.now() - t0);
      let as = 'unknown';
      if (kind === 'session') {
        if (status === 503 && (state === 'busy' || state === 'draining')) as = state === 'busy' ? 'capacity' : 'draining';
        else if (status > 0) as = 'sessions';
      } else if ((kind === 'unauthorized' && status === 401) || (kind === 'forbidden' && status === 403) || (kind === 'bad_request' && status === 400)) as = kind;
      if (tally) tally[as] += 1;
      resolve({ status, state, ms, as });
    };
    const req = request({ host: '127.0.0.1', port: r.port, path: '/', headers, timeout: 15_000 });
    req.on('upgrade', (res, socket) => { socket.destroy(); done(res.statusCode, res.headers['x-rpa-browser']); });
    req.on('response', (res) => { res.resume(); done(res.statusCode, res.headers['x-rpa-browser']); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => done(0, undefined));
    req.end();
  });
}

/** One connect as the engine makes it. Resolves { browser, ms, startedAt } or { refused: 'capacity'|'draining', ms } or { error, ms }. */
async function attempt(r, tally = r.tally) {
  const startedAt = Date.now();
  try {
    const browser = await chromium.connect(`ws://127.0.0.1:${r.port}/`, { headers: { Authorization: `Bearer ${TOKEN}` }, timeout: CONNECT_TIMEOUT_MS });
    if (tally) tally.sessions += 1;
    return { browser, ms: Date.now() - startedAt, startedAt };
  } catch (err) {
    const m = GATE_NO_SESSION.exec(String(err?.message ?? err));
    const refused = m ? (m[1] === 'busy' ? 'capacity' : 'draining') : undefined;
    if (tally) tally[refused ?? 'unknown'] += 1;
    return refused ? { refused, ms: Date.now() - startedAt } : { error: firstLine(err), ms: Date.now() - startedAt };
  }
}

/**
 * Connects, retrying as the engine does on the gate's busy or draining answer (and, with `anyError`, on every other
 * failure too, as a client behind a balancer would get another replica), until `untilMs`. Resolves the attempt that
 * got a session, with `answers` (how the earlier tries were answered), or throws.
 */
async function connectWaiting(r, { untilMs, tally = r.tally, anyError = false, target = () => r }) {
  const answers = {};
  for (;;) {
    const a = await attempt(target(), tally);
    if (a.browser) return { ...a, answers };
    const key = a.refused ?? 'connection failed';
    answers[key] = (answers[key] ?? 0) + 1;
    if (!a.refused && !anyError) throw new Error(`connect failed: ${a.error}`);
    if (Date.now() > untilMs) throw new Error(`no session within the wait (answers: ${JSON.stringify(answers)})`);
    await sleep(retryMs());
  }
}

// ---- sessions and their work

/** A session from a successful attempt: counted open on its replica until it is closed; a context and a page. */
async function sessionFrom(r, a) {
  const s = { browser: a.browser, replica: r, closing: false, lost: false, working: false, cycles: [], errors: [], connectMs: a.ms, startedAt: a.startedAt };
  r.open.add(s);
  r.maxOpen = Math.max(r.maxOpen, r.open.size);
  if (r.open.size > r.spec.sessions) failures.push(`replica ${r.name}: ${r.open.size} sessions open at once, its limit is ${r.spec.sessions}`);
  a.browser.on('disconnected', () => {
    if (s.closing) return;
    s.lost = true;
    s.lostAt = Date.now();
    r.open.delete(s);
  });
  const context = await a.browser.newContext({ viewport: { width: 1280, height: 800 } });
  s.page = await context.newPage();
  s.usableMs = Date.now() - a.startedAt;
  return s;
}
/** A session, or throws: up to three connects (a connect may time out on a busy host). */
async function openSession(r) {
  let last;
  for (let i = 0; i < 3; i++) {
    const a = await attempt(r);
    if (a.browser) return sessionFrom(r, a);
    last = a.refused ? `refused ${a.refused}` : a.error;
    await sleep(1_000);
  }
  throw new Error(`replica ${r.name}: no session after 3 connects (${last})`);
}

let page = '';
let pagesServed = 0;
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const FORM = `<!doctype html><html><head><meta charset="utf-8"><title>New order</title><style>
body{font-family:sans-serif;margin:2em;background:#f6f7f9}form{display:grid;gap:.8em;max-width:32em;background:#fff;padding:1.5em;border-radius:6px}
label{display:grid;gap:.3em}input,select,textarea{padding:.4em;font-size:1em}button{padding:.6em;font-size:1em;background:#2a5bd7;color:#fff;border:0}
</style></head><body><h1>New order</h1><form method="post" action="/submit">
<label>Customer <input name="customer" required></label><label>Reference <input name="reference" required></label>
<label>Quantity <input name="quantity" type="number" min="1"></label>
<label>Region <select name="region"><option>North</option><option>South</option><option>East</option><option>West</option></select></label>
<label>Notes <textarea name="notes" rows="3"></textarea></label><button type="submit">Save</button></form></body></html>`;
function answerPage(fields) {
  const rows = [];
  for (let i = 0; i < ROWS; i++) {
    const ref = i === 0 ? fields.get('reference') ?? '' : `L-${1000 + i}`;
    const qty = i === 0 ? fields.get('quantity') ?? '' : String((i * 7) % 31);
    rows.push(`<tr><td>${i + 1}</td><td>${escapeHtml(ref)}</td><td>${escapeHtml(fields.get('region') ?? '')}</td><td>${escapeHtml(qty)}</td><td>${(i * 13.37).toFixed(2)}</td></tr>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>Saved</title><style>body{font-family:sans-serif;margin:2em}
table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.3em .6em}tr:nth-child(even){background:#eef}</style></head><body>
<h1>Saved for ${escapeHtml(fields.get('customer') ?? '')}</h1><table id="lines"><thead><tr><th>#</th><th>Reference</th><th>Region</th><th>Quantity</th><th>Amount</th></tr></thead>
<tbody>${rows.join('')}</tbody></table></body></html>`;
}
/** The test's page server, on the bridge's gateway address only. */
function startPageServer() {
  const server = createServer((req, res) => {
    pagesServed += 1;
    if (req.method === 'GET' && req.url === '/form') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(FORM);
    }
    if (req.method === 'POST' && req.url === '/submit') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { if (body.length < 65536) body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(answerPage(new URLSearchParams(body)));
      });
      return undefined;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('not found\n');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, PAGE_HOST, () => {
      page = `http://${PAGE_HOST}:${server.address().port}`;
      resolve(server);
    });
  });
}

let cycleNo = 0;
/** The fixed piece of work: open the form, fill it, submit, read the table and check it, take a screenshot. Resolves its ms. */
async function cycle(p) {
  const ref = `R-${++cycleNo}-${Math.random().toString(36).slice(2, 8)}`;
  const t0 = Date.now();
  await p.goto(`${page}/form`, { timeout: 30_000 });
  await p.fill('input[name=customer]', 'Load test customer');
  await p.fill('input[name=reference]', ref);
  await p.fill('input[name=quantity]', '7');
  await p.selectOption('select[name=region]', 'East');
  await p.fill('textarea[name=notes]', 'Measured by the browser load test.');
  await Promise.all([p.waitForURL(/\/submit$/, { timeout: 30_000 }), p.click('button[type=submit]')]);
  const rows = await p.$$eval('#lines tbody tr', (trs) => trs.map((tr) => [...tr.cells].map((c) => c.textContent)));
  if (rows.length !== ROWS || rows[0][1] !== ref || rows[0][3] !== '7') throw new Error(`the table did not hold what was submitted (${rows.length} rows)`);
  const png = await p.screenshot({ fullPage: true });
  if (png.length < 1000) throw new Error(`a screenshot of ${png.length} bytes`);
  return Date.now() - t0;
}
/** Starts the session's work loop: one cycle after another, THINK_MS between, until stopped or the session is lost. */
function work(s) {
  s.working = true;
  s.loop = (async () => {
    while (s.working && !s.lost) {
      try {
        const ms = await cycle(s.page);
        s.cycles.push({ t: Date.now(), ms });
      } catch (err) {
        if (!s.working) break;
        s.errors.push({ t: Date.now(), error: firstLine(err) });
        if (s.lost) break;
        await sleep(1_000);
      }
      await sleep(THINK_MS);
    }
  })();
}
/** Stops the work, then closes the session; counted closed from the moment the close starts. Resolves when the close did. */
async function closeSession(s) {
  s.working = false;
  s.closing = true;
  s.replica.open.delete(s);
  s.closeCalledAt = Date.now();
  await s.loop?.catch(() => {});
  s.closeStartedAt = Date.now();
  await s.browser.close().catch(() => {});
  s.closedAt = Date.now();
}
const cyclesIn = (sessions, from, to) => sessions.flatMap((s) => s.cycles.filter((c) => c.t >= from && c.t <= to).map((c) => c.ms));
const errorsIn = (sessions, from, to) => sessions.flatMap((s) => s.errors.filter((e) => e.t >= from && e.t <= to));

/** The gate's counters against the clients' tally: each refusal reason equal, sessions equal (up to unknown answers), the sums equal. */
function checkCounters(r, m) {
  const t = r.tally;
  const ours = t.sessions + REASONS.reduce((a, x) => a + t[x], 0) + t.unknown;
  const gates = m.sessionsTotal + REASONS.reduce((a, x) => a + m.refused[x], 0);
  const check = { gate: { sessions: m.sessionsTotal, refused: m.refused, total: gates }, clients: { ...t, total: ours }, held: true };
  const problem = (text) => { check.held = false; failures.push(`replica ${r.name}: ${text}`); };
  for (const x of REASONS) if (m.refused[x] !== t[x]) problem(`the gate counted ${m.refused[x]} refusals for ${x}, the clients were answered ${t[x]}`);
  if (m.sessionsTotal < t.sessions || m.sessionsTotal > t.sessions + t.unknown) problem(`the gate counted ${m.sessionsTotal} sessions, the clients got ${t.sessions} (and ${t.unknown} answers of unknown kind)`);
  if (gates !== ours) problem(`the gate's counts add up to ${gates}, the clients made ${ours} connects`);
  return check;
}

// ---- phases

async function phaseSweep() {
  const r = await startReplica('sweep', SWEEP_REPLICA);
  result.replicas.sweep = { ...SWEEP_REPLICA, readyMs: r.readyMs };
  const stats = statsStream(r);
  const stopGauge = watchGauge(r);
  const phase = { levels: [] };
  result.phases.sweep = phase;
  const all = [];
  try {
    await sleep(5_000);
    const idleFrom = Date.now();
    await sleep(IDLE_S * 1000);
    phase.idle = windowOf(stats, idleFrom, Date.now());
    if (!phase.idle) problems.push('docker stats gave no samples of the sweep replica');
    phase.idleCgroup = await cgroupFacts(r);
    phase.idleProcesses = await processesOf(r);

    // Connect to a usable page with nothing else open, and the first piece of work (the page must load: else stop).
    const alone = [];
    for (let i = 0; i < ALONE_SAMPLES; i++) {
      const s = await openSession(r);
      let firstCycleMs;
      try {
        firstCycleMs = await cycle(s.page);
      } catch (err) {
        await closeSession(s);
        throw Object.assign(new Error(`the browser could not do the work against the test's page at ${page}: ${firstLine(err)}`), { fatal: true });
      }
      alone.push({ connectMs: s.connectMs, usableMs: s.usableMs, firstCycleMs });
      await closeSession(s);
      await sleep(1_000);
    }
    phase.alone = { connectMs: summary(alone.map((a) => a.connectMs)), usableMs: summary(alone.map((a) => a.usableMs)), firstCycleMs: summary(alone.map((a) => a.firstCycleMs)) };
    await sleep(5_000);

    for (const n of SWEEP_LEVELS) {
      const from = Date.now();
      const joins = [];
      while (all.length < n) {
        const s = await openSession(r);
        joins.push({ alreadyWorking: all.length, connectMs: s.connectMs, usableMs: s.usableMs });
        all.push(s);
        work(s);
      }
      const rampEnd = Date.now();
      await sleep(STEP_S * 1000);
      const to = Date.now();
      // Steady: the samples after the last session joined and its first pieces of work began.
      const steadyFrom = Math.min(rampEnd + 5_000, to - 1_000);
      const steady = windowOf(stats, steadyFrom, to);
      const whole = windowOf(stats, from, to);
      const cycles = cyclesIn(all, rampEnd, to);
      phase.levels.push({
        sessions: n, joins, rampSeconds: round((rampEnd - from) / 1000, 1),
        memMiB: { steady: steady?.memMiB.steady ?? null, peak: whole?.memMiB.peak ?? null },
        cpuCores: { mean: steady?.cpuCores.mean ?? null, peak: whole?.cpuCores.peak ?? null },
        pidsMax: whole?.pidsMax ?? null,
        cycleMs: summary(cycles), cyclesPerMinute: round((cycles.length / ((to - rampEnd) / 60_000)), 1),
        errors: errorsIn(all, from, to).length, sessionsLost: all.filter((s) => s.lost).length,
      });
      log(`sweep: ${n} sessions working: ${JSON.stringify(phase.levels.at(-1).memMiB)} MiB, ${JSON.stringify(phase.levels.at(-1).cpuCores)} cores`);
    }
    const errors = all.flatMap((s) => s.errors.map((e) => e.error));
    phase.errorKinds = [...new Set(errors)].slice(0, 10);
    const facts = await cgroupFacts(r);
    phase.memoryPeakSinceStartMiB = facts.memoryPeakMiB;
    phase.oomKills = facts.oomKills;
    phase.fullCgroup = facts;
    phase.fullProcesses = await processesOf(r);

    const closing = Date.now();
    await Promise.all(all.map(closeSession));
    phase.closeAllMs = Date.now() - closing;
    await sleep(AFTER_CLOSE_WAIT_S * 1000);
    const afterFrom = Date.now();
    await sleep(AFTER_CLOSE_S * 1000);
    phase.afterClose = windowOf(stats, afterFrom, Date.now());
    phase.afterCloseCgroup = await cgroupFacts(r);
    // Later still: does what stayed after the close go on its own?
    await sleep((AFTER_CLOSE_LATER_S - AFTER_CLOSE_WAIT_S - 2 * AFTER_CLOSE_S) * 1000);
    const laterFrom = Date.now();
    await sleep(AFTER_CLOSE_S * 1000);
    phase.afterCloseLater = windowOf(stats, laterFrom, Date.now());
    phase.afterCloseLaterSeconds = [round((laterFrom - closing) / 1000), round((Date.now() - closing) / 1000)];
    phase.afterCloseLaterCgroup = await cgroupFacts(r);
    phase.afterCloseLaterProcesses = await processesOf(r);
    phase.afterCloseSeconds = [AFTER_CLOSE_WAIT_S, AFTER_CLOSE_WAIT_S + AFTER_CLOSE_S];

    // Memory per session: the steady memory above idle, divided by the sessions, and the least-squares slope.
    const idle = phase.idle?.memMiB.steady ?? 0;
    const pts = phase.levels.filter((l) => l.memMiB.steady !== null).map((l) => [l.sessions, l.memMiB.steady]);
    phase.memMiBPerSession = pts.map(([n, m]) => ({ sessions: n, aboveIdle: round((m - idle) / n) }));
    if (pts.length >= 2) {
      const mx = pts.reduce((a, [x]) => a + x, 0) / pts.length;
      const my = pts.reduce((a, [, y]) => a + y, 0) / pts.length;
      phase.memMiBSlope = round(pts.reduce((a, [x, y]) => a + (x - mx) * (y - my), 0) / pts.reduce((a, [x]) => a + (x - mx) ** 2, 0));
    }
    phase.cpuCoresPerSession = phase.levels.map((l) => ({ sessions: l.sessions, mean: l.cpuCores.mean === null ? null : round(l.cpuCores.mean / l.sessions, 2) }));
  } finally {
    await stopGauge();
    stats.stop();
    phase.maxOpen = { clients: r.maxOpen, gauge: r.gaugeMax, limit: r.spec.sessions };
    if (r.gaugeOver.length) failures.push(`replica sweep: the gate's gauge said ${Math.max(...r.gaugeOver)} sessions open, its limit is ${r.spec.sessions}`);
    for (const s of all) if (!s.closing) await closeSession(s);
    const m = await metrics(r).catch(() => null);
    if (m) phase.counters = checkCounters(r, m);
    await removeReplica(r);
  }
}

/** The limit phase leaves its replica running and full for the restart phase; returns it with its working sessions. */
async function phaseLimit() {
  const r = await startReplica('defaults', DEFAULT_REPLICA, PORT);
  result.replicas.defaults = { ...DEFAULT_REPLICA, port: PORT, readyMs: r.readyMs };
  const phase = {};
  result.phases.limit = phase;
  r.stats = statsStream(r);
  r.stopGauge = watchGauge(r);
  const held = [];
  const m0 = await metrics(r);
  phase.capacity = m0.capacity;
  if (m0.capacity !== DEFAULT_REPLICA.sessions) problems.push(`the default replica reports a capacity of ${m0.capacity}, not ${DEFAULT_REPLICA.sessions}`);
  const from = Date.now();
  while (held.length < r.spec.sessions) {
    const s = await openSession(r);
    held.push(s);
    work(s);
  }
  await sleep(3_000);
  const fullFrom = Date.now();
  await sleep(FULL_S * 1000);
  phase.full = windowOf(r.stats, fullFrom, Date.now());
  phase.fullCycleMs = summary(cyclesIn(held, fullFrom, Date.now()));

  // One more connection: the raw answer and its time, then as the engine sees it.
  const probes = [];
  for (let i = 0; i < BUSY_PROBES; i++) { probes.push(await rawUpgrade(r, 'session')); await sleep(100); }
  phase.oneMore = {
    raw: { answers: tallyOf(probes.map((p) => `${p.status} ${p.state ?? ''}`.trim())), ms: summary(probes.map((p) => p.ms)) },
    accepted: probes.filter((p) => p.as === 'sessions').length,
  };
  const connects = [];
  for (let i = 0; i < BUSY_CONNECTS; i++) connects.push(await attempt(r));
  for (const c of connects) if (c.browser) { const s = await sessionFrom(r, c); held.push(s); work(s); }
  phase.oneMore.engine = { answers: tallyOf(connects.map((c) => c.refused ?? (c.browser ? 'a session' : c.error))), ms: summary(connects.map((c) => c.ms)) };
  if (phase.oneMore.accepted) failures.push(`replica defaults: ${phase.oneMore.accepted} upgrades accepted with every session in use`);

  // A waiting client against a session that closes.
  phase.handoffs = [];
  for (let i = 0; i < HANDOFFS; i++) {
    const waiting = connectWaiting(r, { untilMs: Date.now() + 60_000 });
    await sleep(2_500);
    const victim = held.shift();
    await closeSession(victim);
    const w = await waiting;
    const s = await sessionFrom(r, w);
    phase.handoffs.push({ fromCloseMs: w.startedAt + w.ms - victim.closeStartedAt, fromCloseToUsableMs: w.startedAt + s.usableMs - victim.closeStartedAt, closeMs: victim.closedAt - victim.closeStartedAt, earlierAnswers: w.answers });
    held.push(s);
    work(s);
  }
  phase.handoff = {
    fromCloseMs: summary(phase.handoffs.map((h) => h.fromCloseMs)),
    fromCloseToUsableMs: summary(phase.handoffs.map((h) => h.fromCloseToUsableMs)),
    closeMs: summary(phase.handoffs.map((h) => h.closeMs)),
    usableMsAsTheLastOfTheReplica: summary(held.slice(-HANDOFFS).map((s) => s.usableMs)),
  };

  // Contention: two sessions free, 8 clients that connect, hold and close as fast as they can.
  for (let i = 0; i < STORM_FREE; i++) await closeSession(held.shift());
  const storm = { grants: 0, capacity: 0, draining: 0, other: 0, held: [] };
  const stormEnd = Date.now() + STORM_S * 1000;
  await Promise.all(Array.from({ length: STORM_CLIENTS }, async () => {
    while (Date.now() < stormEnd) {
      const a = await attempt(r);
      if (a.browser) {
        storm.grants += 1;
        const s = { browser: a.browser, replica: r, closing: false, lost: false, cycles: [], errors: [] };
        r.open.add(s);
        r.maxOpen = Math.max(r.maxOpen, r.open.size);
        if (r.open.size > r.spec.sessions) failures.push(`replica defaults: ${r.open.size} sessions open at once during the contention, its limit is ${r.spec.sessions}`);
        await sleep(200 + Math.random() * 800);
        await closeSession(s);
      } else if (a.refused) {
        storm[a.refused] += 1;
        await sleep(retryMs());
      } else {
        storm.other += 1;
        await sleep(retryMs());
      }
    }
  }));
  phase.contention = { clients: STORM_CLIENTS, free: STORM_FREE, seconds: STORM_S, grants: storm.grants, busy: storm.capacity, draining: storm.draining, other: storm.other };
  while (held.length < r.spec.sessions) {
    const s = await openSession(r);
    held.push(s);
    work(s);
  }

  // The other refusals, for the counters.
  const refusals = {};
  for (const kind of ['unauthorized', 'forbidden', 'bad_request']) {
    const answers = [];
    for (let i = 0; i < REFUSAL_PROBES; i++) answers.push(await rawUpgrade(r, kind));
    refusals[kind] = tallyOf(answers.map((a) => String(a.status)));
  }
  phase.refusals = refusals;
  await sleep(3_000);
  const to = Date.now();
  phase.replica = windowOf(r.stats, from, to);
  phase.cycleMs = summary(cyclesIn(held, from, to));
  phase.errors = errorsIn(held, from, to).length;
  const facts = await cgroupFacts(r);
  phase.memoryPeakSinceStartMiB = facts.memoryPeakMiB;
  phase.oomKills = facts.oomKills;
  return { r, held };
}
const tallyOf = (values) => values.reduce((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});

async function phaseRestart({ r, held }) {
  const phase = {};
  result.phases.restart = phase;
  const termAt = Date.now();
  await dockerOk(['kill', '--signal', 'TERM', r.id], 'docker kill --signal TERM');
  // New connections and /healthz while the replica drains; the open sessions go on working.
  const probes = [];
  const health = [];
  let lastConnect = 0;
  while (Date.now() - termAt < DRAIN_PROBE_S * 1000) {
    const p = await rawUpgrade(r, 'session');
    probes.push({ at: Date.now() - termAt, ...p });
    if (Date.now() - lastConnect >= 1_000) {
      lastConnect = Date.now();
      const a = await attempt(r);
      probes.push({ at: Date.now() - termAt, status: a.browser ? 'session' : a.refused ?? 'error', as: a.browser ? 'sessions' : a.refused ?? 'unknown', engine: true, ms: a.ms });
      if (a.browser) await a.browser.close().catch(() => {});
      const h = await httpGet(r.port, '/healthz', r.health).catch((e) => ({ status: 0, body: e.message }));
      health.push(`${h.status} ${String(h.body).trim()}`);
    }
    await sleep(250);
  }
  const accepted = probes.filter((p) => p.as === 'sessions');
  const firstDraining = probes.find((p) => p.as === 'draining');
  phase.probes = {
    count: probes.length, answers: tallyOf(probes.map((p) => (p.engine ? `engine: ${p.status}` : `${p.status} ${p.state ?? ''}`.trim()))),
    drainingAnswerMs: summary(probes.filter((p) => p.as === 'draining' && !p.engine).map((p) => p.ms)),
    firstDrainingMsAfterTerm: firstDraining?.at ?? null, accepted: accepted.length, healthz: tallyOf(health),
  };
  if (accepted.length) failures.push(`replica defaults: ${accepted.length} connections accepted while it drained`);
  const during = cyclesIn(held, termAt, Date.now());
  phase.openSessions = {
    count: held.length, cyclesDuringTheDrain: during.length, cycleMs: summary(during),
    errorsDuringTheDrain: errorsIn(held, termAt, Date.now()).length, lost: held.filter((s) => s.lost).length,
  };
  phase.openSessions.idleWhileDraining = held.filter((s) => !s.cycles.some((c) => c.t > termAt)).length;
  if (phase.openSessions.lost) failures.push(`replica defaults: ${phase.openSessions.lost} sessions open at the SIGTERM were cut while it drained`);

  // The gate's counters, read before the last sessions close (then the gate exits).
  await r.stopGauge();
  if (r.gaugeOver.length) failures.push(`replica defaults: the gate's gauge said ${Math.max(...r.gaugeOver)} sessions open, its limit is ${r.spec.sessions}`);
  phase.maxOpen = { clients: r.maxOpen, gauge: r.gaugeMax, limit: r.spec.sessions };
  const m = await metrics(r);
  phase.drainingGauge = m.draining;
  phase.counters = checkCounters(r, m);

  // A client that waits from now on, through the drain and the restart (not counted: the counters are read).
  let next = r;
  const waitFrom = Date.now();
  const waiting = connectWaiting(r, { untilMs: Date.now() + 180_000, tally: null, anyError: true, target: () => next });
  const closeFrom = Date.now();
  await Promise.all(held.map(closeSession));
  const lastClosed = Date.now();
  phase.closeMs = lastClosed - closeFrom;
  for (const until = Date.now() + (DEFAULT_REPLICA.drainSeconds + 30) * 1000; Date.now() < until; await sleep(100)) {
    const state = await docker(['inspect', r.id, '--format', '{{.State.Running}} {{.State.ExitCode}}'], 20_000);
    if (state.stdout.trim().startsWith('false')) { phase.exit = { code: Number(state.stdout.trim().split(' ')[1]), msAfterTheLastClose: Date.now() - lastClosed, msAfterTerm: Date.now() - termAt }; break; }
  }
  r.stats.stop();
  const logs = await logsOf(r.id);
  phase.drainedLogLine = /browser-gate: drained, no sessions open; exiting/.test(logs);
  if (!phase.exit) failures.push(`replica defaults: still running ${DEFAULT_REPLICA.drainSeconds + 30} s after its last session closed`);
  else if (phase.exit.code !== 0) failures.push(`replica defaults: exited with ${phase.exit.code} after the drain`);
  if (!phase.drainedLogLine) failures.push('replica defaults: its log has no "drained, no sessions open" line');
  await removeReplica(r);

  // The replacement, on the same port.
  next = await startReplica('replacement', DEFAULT_REPLICA, PORT);
  phase.replacementReadyMs = next.readyMs;
  try {
    const w = await waiting;
    const s = await sessionFrom(next, w);
    phase.waiter = { waitedMs: w.startedAt + w.ms - waitFrom, usableMsAfterTerm: w.startedAt + s.usableMs - termAt, earlierAnswers: w.answers };
    await closeSession(s);
  } catch (err) {
    problems.push(`the client waiting through the restart: ${firstLine(err)}`);
  } finally {
    await removeReplica(next);
  }
}

async function measure() {
  const server = await startPageServer();
  const version = await docker(['version', '--format', '{{.Server.Version}}'], 30_000);
  const size = await docker(['image', 'inspect', IMAGE, '--format', '{{.Size}}'], 30_000);
  result.environment = {
    cpus: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30), kernel: release(), docker: version.stdout.trim(),
    commit: env.GITHUB_SHA ?? null, imageMiB: round(Number(size.stdout.trim()) / 1048576), stepSeconds: STEP_S, thinkMs: THINK_MS,
    playwrightCore: chromium.version?.() ?? null,
  };
  try {
    result.environment.playwrightCore = createRequire(new URL('../../../../packages/engine/package.json', import.meta.url))('playwright-core/package.json').version;
  } catch {
    // Not exported: the version stays unknown in the report.
  }
  try {
    for (const [name, run] of [['sweep', phaseSweep], ['limit and restart', async () => phaseRestart(await phaseLimit())]]) {
      const t = Date.now();
      log(`phase ${name}`);
      try {
        await run();
      } catch (err) {
        problems.push(`phase ${name}: ${firstLine(err)}`);
        process.stderr.write(`browser-load: phase ${name} failed: ${scrub(err?.stack ?? err)}\n`);
        if (err?.fatal) break;
      }
      log(`phase ${name} took ${round((Date.now() - t) / 1000)} s`);
    }
  } finally {
    result.environment.pagesServed = pagesServed;
    server.close();
  }
}

// ---- the table

function table() {
  const r = result;
  const e = r.environment;
  const rows = [];
  const add = (k, v) => rows.push([k, v]);
  const ms = (s) => (s ? `p50 ${s.p50} ms, max ${s.max} ms (${s.n})` : '-');
  const mib = (x) => (x === null || x === undefined ? '-' : `${x} MiB`);
  add('Host', `${e.cpus} CPUs, ${e.memoryGiB} GiB, kernel ${e.kernel}, Docker ${e.docker}${e.commit ? `, commit ${e.commit.slice(0, 8)}` : ''}; image ${e.imageMiB} MiB; playwright-core ${e.playwrightCore}`);
  add('The work of one session', `open a form page, fill 5 fields, submit, read a table of ${ROWS} rows, full-page screenshot; again after ${e.thinkMs} ms`);
  const sw = r.phases.sweep;
  if (sw) {
    add(`Sweep replica: ${SWEEP_REPLICA.sessions} sessions allowed, ${SWEEP_REPLICA.memory}, ${SWEEP_REPLICA.cpus} CPUs, ${SWEEP_REPLICA.pids} PIDs`, `ready ${r.replicas.sweep?.readyMs} ms after docker run`);
    if (sw.idle) add('0 sessions (idle)', `memory ${mib(sw.idle.memMiB.steady)}; CPU ${sw.idle.cpuCores.mean} cores; PIDs ${sw.idle.pidsMax}`);
    if (sw.alone) add('Connect to a usable page, alone; the first piece of work', `connect ${ms(sw.alone.connectMs)}; usable page ${ms(sw.alone.usableMs)}; first work ${ms(sw.alone.firstCycleMs)}`);
    for (const l of sw.levels ?? []) {
      add(`${l.sessions} ${l.sessions === 1 ? 'session' : 'sessions'} working`, `memory steady ${mib(l.memMiB.steady)}, peak ${mib(l.memMiB.peak)}; CPU mean ${l.cpuCores.mean}, peak ${l.cpuCores.peak} cores; PIDs ${l.pidsMax}; a piece of work ${ms(l.cycleMs)}, ${l.cyclesPerMinute} a minute in all; errors ${l.errors}, sessions lost ${l.sessionsLost}`);
    }
    const full = (sw.levels ?? []).flatMap((l) => l.joins).filter((j) => j.alreadyWorking >= SWEEP_REPLICA.sessions - 2).map((j) => j.usableMs);
    if (full.length) add(`Connect to a usable page with ${SWEEP_REPLICA.sessions - 2} or ${SWEEP_REPLICA.sessions - 1} sessions working`, ms(summary(full)));
    if (sw.memMiBPerSession) add('Memory per session above idle (steady)', `${sw.memMiBPerSession.map((x) => `${x.sessions}: ${x.aboveIdle} MiB`).join('; ')}; slope ${mib(sw.memMiBSlope)} a session`);
    if (sw.cpuCoresPerSession) add('CPU per session (mean)', sw.cpuCoresPerSession.map((x) => `${x.sessions}: ${x.mean} cores`).join('; '));
    add('Memory peak since start (the container\'s cgroup); OOM kills', `${mib(sw.memoryPeakSinceStartMiB)}; ${sw.oomKills ?? '-'}`);
    const split = (c) => (c ? `anonymous ${mib(c.anonMiB)}, file cache ${mib(c.fileMiB)}` : '-');
    add('Memory by kind (cgroup): idle; 8 working; after all closed', `${split(sw.idleCgroup)}; ${split(sw.fullCgroup)}; ${split(sw.afterCloseCgroup)}`);
    if (sw.afterClose) add(`After all closed (${sw.afterCloseSeconds?.join(' to ')} s after the close)`, `memory ${mib(sw.afterClose.memMiB.steady)} (idle before: ${mib(sw.idle?.memMiB.steady)}); CPU ${sw.afterClose.cpuCores.mean} cores; PIDs ${sw.afterClose.pidsMax}; closing all took ${sw.closeAllMs} ms`);
    if (sw.afterCloseLater) add(`After all closed (${sw.afterCloseLaterSeconds?.join(' to ')} s after the close)`, `memory ${mib(sw.afterCloseLater.memMiB.steady)}; ${split(sw.afterCloseLaterCgroup)}; PIDs ${sw.afterCloseLater.pidsMax}`);
    const procs = (list) => (list ? list.slice(0, 4).map((x) => `${x.name} ×${x.count} ${x.rssMiB} MiB (largest ${x.largestMiB})`).join(', ') : '-');
    add('Processes by name, resident memory: idle', procs(sw.idleProcesses));
    add('Processes by name, resident memory: 8 working', procs(sw.fullProcesses));
    add(`Processes by name, resident memory: ${sw.afterCloseLaterSeconds?.[1] ?? '-'} s after the close`, procs(sw.afterCloseLaterProcesses));
    if (sw.errorKinds?.length) add('Sweep: errors seen', sw.errorKinds.join('; '));
    if (sw.maxOpen) add('Sweep: most sessions open at once (clients; gate gauge; limit)', `${sw.maxOpen.clients}; ${sw.maxOpen.gauge}; ${sw.maxOpen.limit}`);
    if (sw.counters) add('Sweep: the gate\'s counters; the clients\'', `${sw.counters.gate.sessions} sessions, refused ${JSON.stringify(sw.counters.gate.refused)}; ${sw.counters.clients.sessions} sessions, ${sw.counters.clients.unknown} unknown; ${sw.counters.held ? 'equal' : 'NOT equal'}`);
  }
  const li = r.phases.limit;
  if (li) {
    add(`Default replica: ${DEFAULT_REPLICA.sessions} sessions, ${DEFAULT_REPLICA.memory}, ${DEFAULT_REPLICA.cpus} CPUs, ${DEFAULT_REPLICA.pids} PIDs, drain ${DEFAULT_REPLICA.drainSeconds} s`, `capacity ${li.capacity}; ready ${r.replicas.defaults?.readyMs} ms after docker run`);
    if (li.full) add(`Default replica, ${DEFAULT_REPLICA.sessions} sessions working (${FULL_S} s)`, `memory steady ${mib(li.full.memMiB.steady)}, peak ${mib(li.full.memMiB.peak)}; CPU mean ${li.full.cpuCores.mean}, peak ${li.full.cpuCores.peak} cores; PIDs ${li.full.pidsMax}; a piece of work ${ms(li.fullCycleMs)}`);
    if (li.replica) add('Default replica, the whole limit phase', `memory steady ${mib(li.replica.memMiB.steady)}, peak ${mib(li.replica.memMiB.peak)} (cgroup peak ${mib(li.memoryPeakSinceStartMiB)}, OOM kills ${li.oomKills ?? '-'}); CPU mean ${li.replica.cpuCores.mean}, peak ${li.replica.cpuCores.peak} cores; PIDs ${li.replica.pidsMax}; a piece of work ${ms(li.cycleMs)}; errors ${li.errors}`);
    if (li.oneMore) add('One more connection, full: the raw answer; through the client library', `${JSON.stringify(li.oneMore.raw.answers)} in ${ms(li.oneMore.raw.ms)}; ${JSON.stringify(li.oneMore.engine.answers)} in ${ms(li.oneMore.engine.ms)}`);
    if (li.handoff) add('A waiting client, a session closes: from the close to its session; to its usable page', `${ms(li.handoff.fromCloseMs)}; ${ms(li.handoff.fromCloseToUsableMs)} (the close itself ${ms(li.handoff.closeMs)})`);
    if (li.handoff) add('Connect to a usable page as the last session of the full replica', ms(li.handoff.usableMsAsTheLastOfTheReplica));
    if (li.contention) add(`${li.contention.clients} clients for ${li.contention.free} free sessions, ${li.contention.seconds} s`, `${li.contention.grants} sessions, ${li.contention.busy} busy answers, ${li.contention.other} other`);
    if (li.refusals) add('No token; a launch option refused; not a WebSocket upgrade', `${JSON.stringify(li.refusals.unauthorized)}; ${JSON.stringify(li.refusals.forbidden)}; ${JSON.stringify(li.refusals.bad_request)}`);
  }
  const re = r.phases.restart;
  if (re) {
    if (re.maxOpen) add('Most sessions open at once (clients; gate gauge; limit)', `${re.maxOpen.clients}; ${re.maxOpen.gauge}; ${re.maxOpen.limit}`);
    if (re.probes) add(`SIGTERM with ${re.openSessions?.count} sessions working: new connections for ${DRAIN_PROBE_S} s`, `${JSON.stringify(re.probes.answers)}; draining answered in ${ms(re.probes.drainingAnswerMs)}, the first ${re.probes.firstDrainingMsAfterTerm} ms after the SIGTERM; accepted ${re.probes.accepted}; /healthz ${JSON.stringify(re.probes.healthz)}`);
    if (re.openSessions) add('The sessions open at the SIGTERM', `${re.openSessions.cyclesDuringTheDrain} pieces of work done while draining (${ms(re.openSessions.cycleMs)}), errors ${re.openSessions.errorsDuringTheDrain}, sessions with no work done ${re.openSessions.idleWhileDraining}, cut ${re.openSessions.lost}`);
    if (re.exit) add('The drained replica', `exit ${re.exit.code} ${re.exit.msAfterTheLastClose} ms after its last session closed (${re.exit.msAfterTerm} ms after the SIGTERM); "drained" in its log: ${re.drainedLogLine}`);
    if (re.replacementReadyMs !== undefined) add('The replacement replica on the same port', `ready ${re.replacementReadyMs} ms after docker run`);
    if (re.waiter) add('A client waiting from the drain on', `got a session ${re.waiter.waitedMs} ms after it started waiting, a usable page ${re.waiter.usableMsAfterTerm} ms after the SIGTERM; answers before: ${JSON.stringify(re.waiter.earlierAnswers)}`);
    if (re.counters) add('Default replica: the gate\'s counters; the clients\'', `${re.counters.gate.sessions} sessions, refused ${JSON.stringify(re.counters.gate.refused)}; ${re.counters.clients.sessions} sessions, refused capacity ${re.counters.clients.capacity}, draining ${re.counters.clients.draining}, unauthorized ${re.counters.clients.unauthorized}, forbidden ${re.counters.clients.forbidden}, bad_request ${re.counters.clients.bad_request}, unknown ${re.counters.clients.unknown}; ${re.counters.held ? 'equal' : 'NOT equal'}`);
  }
  add('Pages served to the browsers', String(e.pagesServed ?? '-'));
  if (problems.length) add('Measurement problems', problems.join('; '));
  add('Invariants', failures.length ? `FAILED: ${[...new Set(failures)].join('; ')}` : 'all held');
  return ['| Measure | Result |', '|---|---|', ...rows.map(([k, v]) => `| ${k} | ${scrub(String(v)).replaceAll('|', '/')} |`)].join('\n');
}

let status = 0;
try {
  await measure();
  status = failures.length ? 1 : problems.length ? 2 : 0;
} catch (err) {
  process.stderr.write(`browser-load: the measurement failed: ${scrub(err?.stack ?? err)}\n`);
  problems.push(`the measurement failed: ${firstLine(err)}`);
  status = failures.length ? 1 : 2;
} finally {
  result.failures = [...new Set(failures)];
  result.problems = problems;
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'browser-load.json'), scrub(`${JSON.stringify(result, null, 2)}\n`));
  const text = table();
  writeFileSync(join(out, 'browser-load.md'), `${text}\n`);
  process.stdout.write(`\n${text}\n`);
  for (const f of result.failures) process.stderr.write(`FAIL: ${f}\n`);
  for (const p of problems) process.stderr.write(`PROBLEM: ${p}\n`);
}
process.exitCode = status;
setTimeout(() => process.exit(status), 1_500).unref();
