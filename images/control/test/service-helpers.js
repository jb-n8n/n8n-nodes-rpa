// Shared by the tests of the service process (listeners, health, metrics, server): a log kept in memory, a config
// without files, HTTP helpers and a stand-in pool. No database.
import { connect } from 'node:net';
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

/** A config whose database URL file is a fixed string (no file is read). */
export function testConfig(env = {}, url = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`) {
  return loadConfig(
    { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url', ...env },
    { readFile: () => url },
  );
}

/** The same for RPA Queue: its RPA_QUEUE_ settings, read with its role (the work queues run only there). */
export function queueConfig(env = {}, url = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`) {
  return loadConfig(
    { RPA_QUEUE_PUBLIC_HOSTS: 'rpa.example.com', RPA_QUEUE_DATABASE_URL_FILE: '/run/secrets/db-url', ...env },
    { readFile: () => url, role: ROLES.queue },
  );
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
