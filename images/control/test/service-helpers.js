// Shared by the tests of the service process (listeners, health, metrics, server): a log kept in memory, a config
// without files, HTTP helpers and a stand-in pool. No database.
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { createLogger } from '../src/log.mjs';
import { ROLES } from '../src/role.mjs';

/** A log in memory. waitFor(predicate) resolves once the lines satisfy it (checked on every line), or rejects after ms. */
export function memoryLog() {
  const lines = [];
  const waiters = [];
  const log = createLogger({
    write: (line) => {
      lines.push(line);
      for (const w of [...waiters]) {
        if (w.predicate(lines)) {
          waiters.splice(waiters.indexOf(w), 1);
          clearTimeout(w.timer);
          w.resolve();
        }
      }
    },
  });
  const waitFor = (predicate, ms = 5000) =>
    predicate(lines)
      ? Promise.resolve()
      : new Promise((resolve, reject) => {
          const w = { predicate, resolve };
          w.timer = setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            reject(new Error(`log lines not as expected after ${ms} ms: ${lines.join('\n')}`));
          }, ms);
          waiters.push(w);
        });
  return { log, lines, text: () => lines.join('\n'), entries: () => lines.map((l) => JSON.parse(l)), waitFor };
}

export const TEST_PASSWORD = 'wrong-pass-123';

/** The metrics token of the test configs (synthetic: low entropy, made here so that no file holds it). */
export const TEST_METRICS_TOKEN = `rpa_mt_${'Mz'.repeat(21)}M`;
/** Where the test configs' metrics token file is said to be (no file is read). */
export const METRICS_TOKEN_PATH = '/run/secrets/metrics-token';

/**
 * Where the test configs' health token file is: a folder of this test process's own, so that start() in tests run at
 * once in other processes writes no file another reads.
 */
export const TEST_HEALTH_TOKEN_FILE = join(tmpdir(), `rpa-test-${process.pid}`, 'health-token');

/** An admin key for the tests that set RPA_CONTROL_ADMIN_KEY_FILE to ADMIN_KEY_PATH (synthetic, as the token above). */
export const TEST_ADMIN_KEY = `rpa_ak_${'Mz'.repeat(21)}M`;
export const ADMIN_KEY_PATH = '/run/secrets/admin-key';
/** The settings of that admin key, with an expiry far ahead, for testConfig and queueConfig (prefix: the role's). */
export const adminKeyEnv = (prefix = 'RPA_CONTROL_') => ({ [`${prefix}ADMIN_KEY_FILE`]: ADMIN_KEY_PATH, [`${prefix}ADMIN_KEY_EXPIRES`]: '2999-01-01T00:00:00Z' });

/**
 * A reader of the test configs' files: the metrics token file holds TEST_METRICS_TOKEN, the admin key file
 * TEST_ADMIN_KEY, every other file `url`.
 */
export const testFiles = (url) => (path) => (path === METRICS_TOKEN_PATH ? `${TEST_METRICS_TOKEN}\n` : path === ADMIN_KEY_PATH ? `${TEST_ADMIN_KEY}\n` : url);

/** A config whose database URL file is a fixed string (no file is read), with the test metrics token. */
export function testConfig(env = {}, url = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`) {
  return loadConfig(
    { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url', RPA_CONTROL_METRICS_TOKEN_FILE: METRICS_TOKEN_PATH, RPA_CONTROL_HEALTH_TOKEN_FILE: TEST_HEALTH_TOKEN_FILE, ...env },
    { readFile: testFiles(url) },
  );
}

/** The same for RPA Queue: its RPA_QUEUE_ settings, read with its role (the work queues run only there). */
export function queueConfig(env = {}, url = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`) {
  return loadConfig(
    { RPA_QUEUE_PUBLIC_HOSTS: 'rpa.example.com', RPA_QUEUE_DATABASE_URL_FILE: '/run/secrets/db-url', RPA_QUEUE_METRICS_TOKEN_FILE: METRICS_TOKEN_PATH, RPA_QUEUE_HEALTH_TOKEN_FILE: TEST_HEALTH_TOKEN_FILE, ...env },
    { readFile: testFiles(url), role: ROLES.queue },
  );
}

/** The request options that carry a token: { headers: { authorization: Bearer <token> } }, merged with init. */
export const withToken = (token, init = {}) => ({ ...init, headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}` } });

/** GET (or init.method) /healthz on a listener of a control (createControl or start), with its health token. */
export const getHealth = (control, which, init = {}) => get(control.address(which), '/healthz', withToken(control.healthToken, init));

/** GET /metrics on the admin listener at `base`, with the test metrics token (or `token`). */
export const getMetrics = (base, init = {}, token = TEST_METRICS_TOKEN) => get(base, '/metrics', withToken(token, init));

/** The Authorization header line of a raw request with the control's health token (for raw()). */
export const healthLine = (control) => `Authorization: Bearer ${control.healthToken}\r\n`;
/** The same with the test metrics token. */
export const METRICS_LINE = `Authorization: Bearer ${TEST_METRICS_TOKEN}\r\n`;

/** The 401 /healthz and /metrics answer without a valid token, as the tests compare it: status, code, WWW-Authenticate. */
export function assertTokenRefusal(r, message) {
  if (r.status !== 401) throw new Error(`${message ?? 'the answer'}: ${r.status}, not 401`);
  if (r.headers.get('www-authenticate') !== 'Bearer') throw new Error(`${message ?? 'the answer'}: no WWW-Authenticate: Bearer`);
  if (r.body !== '' && JSON.parse(r.body).error !== 'unauthorized') throw new Error(`${message ?? 'the answer'}: not unauthorized`);
}

export const LOOPBACK = Object.freeze({ service: { host: '127.0.0.1', port: 0 }, admin: { host: '127.0.0.1', port: 0 } });

/** A stand-in pg pool: query() answers, fails or hangs as `mode.state` says, and counts calls. */
export function fakePool(mode = { state: 'ok' }) {
  const pool = {
    calls: 0,
    async query() {
      pool.calls++;
      if (mode.state === 'ok') return { rows: [{ ok: 1 }] };
      if (mode.state === 'hang') return new Promise(() => {});
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
    },
    async connect() {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
    },
    async end() {},
  };
  return pool;
}

export async function get(base, path, init = {}) {
  const res = await fetch(`${base}${path}`, { redirect: 'manual', ...init });
  return { status: res.status, headers: res.headers, body: await res.text() };
}

/**
 * Opens a connection, sends `parts` ([delayMs, text] pairs, or one text) and resolves with everything the server sent
 * and how the connection ended: { data, closedBy: 'server' | 'timeout', ms }.
 */
export function raw(base, parts, { waitMs = 5000 } = {}) {
  const { hostname, port } = new URL(base);
  const steps = typeof parts === 'string' ? [[0, parts]] : parts;
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let data = '';
    const timers = [];
    const socket = connect(Number(port), hostname, () => {
      for (const [delay, text] of steps) timers.push(setTimeout(() => socket.writable && socket.write(text), delay));
    });
    const done = (closedBy) => {
      timers.forEach(clearTimeout);
      clearTimeout(limit);
      socket.destroy();
      resolve({ data, closedBy, ms: Date.now() - t0 });
    };
    socket.setEncoding('latin1');
    socket.on('data', (d) => (data += d));
    socket.on('close', () => done('server'));
    socket.on('error', (err) => (err.code === 'ECONNRESET' ? done('server') : reject(err)));
    const limit = setTimeout(() => done('timeout'), waitMs);
  });
}

export const upgradeRequest = (path, extra = '', method = 'GET') =>
  `${method} ${path} HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
  `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extra}\r\n`;
