// /healthz, the two listeners and the start path. The listener tests use a stand-in pool; the start test needs
// Postgres: it is skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set, and runs in CI's control-db
// job (Postgres 16 and 17, direct and through PgBouncer), where RPA_CONTROL_REQUIRE_DB=1 makes a missing database a
// failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { connect } from 'node:net';
import { migrate, MigrationError } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { createHealth } from '../src/health.mjs';
import { createControl, createPool, start } from '../src/server.mjs';
import { createLogger } from '../src/log.mjs';
import { dbSkip, withDatabase } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A stand-in pg pool: query() answers, fails or hangs as `mode.state` says, and counts calls. */
function fakePool(mode = { state: 'ok' }) {
  const pool = {
    calls: 0,
    async query() {
      pool.calls++;
      if (mode.state === 'ok') return { rows: [{ ok: 1 }] };
      if (mode.state === 'hang') return new Promise(() => {});
      const err = new Error('connect ECONNREFUSED 127.0.0.1:5432');
      err.code = 'ECONNREFUSED';
      throw err;
    },
    async end() {},
  };
  return pool;
}

function memoryLog() {
  const lines = [];
  const log = createLogger({ write: (line) => lines.push(line) });
  return { log, lines, text: () => lines.join('\n') };
}

const CONFIG_FILES = { '/run/secrets/db-url': 'postgres://rpa_control_app:pw-health-test-only@127.0.0.1:1/rpa_control' };
const testConfig = (env = {}) =>
  loadConfig(
    { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url', ...env },
    { readFile: (p) => CONFIG_FILES[p] },
  );
const LOOPBACK = { service: { host: '127.0.0.1', port: 0 }, admin: { host: '127.0.0.1', port: 0 } };

async function withControl(fn, { pool = fakePool(), config = testConfig() } = {}) {
  const { log, lines, text } = memoryLog();
  const control = createControl({ config, pool, log, health: { cacheMs: 0, timeoutMs: 1000 } });
  await control.listen(LOOPBACK);
  try {
    await fn({ control, pool, lines, text, service: control.address('service'), admin: control.address('admin') });
  } finally {
    await control.close();
  }
}

async function get(base, path, init = {}) {
  const res = await fetch(`${base}${path}`, { redirect: 'manual', ...init });
  return { status: res.status, headers: res.headers, body: await res.text() };
}

/** Sends raw bytes and returns everything the server answers until it closes the connection. */
function raw(base, text) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname, () => socket.write(text));
    let answer = '';
    socket.setEncoding('latin1');
    socket.on('data', (d) => (answer += d));
    socket.on('end', () => resolve(answer));
    socket.on('error', reject);
    socket.setTimeout(5000, () => reject(new Error(`no close; got ${JSON.stringify(answer)}`)));
  });
}

const upgradeRequest = (path, extra = '') =>
  `GET ${path} HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
  `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extra}\r\n`;

test('health: ok with a database that answers; unavailable when it fails, hangs or the process is stopping', async () => {
  const mode = { state: 'ok' };
  const pool = fakePool(mode);
  const health = createHealth({ pool, timeoutMs: 50, cacheMs: 0 });
  assert.deepEqual(await health.check(), { ok: true, database: true, stopping: false });
  mode.state = 'fail';
  assert.deepEqual(await health.check(), { ok: false, database: false, stopping: false });
  mode.state = 'hang';
  const t0 = Date.now();
  assert.deepEqual(await health.check(), { ok: false, database: false, stopping: false });
  assert.ok(Date.now() - t0 < 1000, 'a hanging database is a timeout, not a hanging probe');
  mode.state = 'ok';
  health.stopping();
  assert.deepEqual(await health.check(), { ok: false, database: true, stopping: true });
});

test('health: one database query at a time, and its answer reused for cacheMs', async () => {
  const pool = fakePool();
  const health = createHealth({ pool, cacheMs: 60_000 });
  await Promise.all(Array.from({ length: 20 }, () => health.check()));
  await health.check();
  assert.equal(pool.calls, 1, 'a flood of probes is one query');
});

test('/healthz answers on both listeners: 200 ok, or 503 with nothing about why', async () => {
  const mode = { state: 'ok' };
  await withControl(
    async ({ service, admin }) => {
      for (const base of [service, admin]) {
        const ok = await get(base, '/healthz');
        assert.equal(ok.status, 200);
        assert.deepEqual(JSON.parse(ok.body), { status: 'ok' });
        assert.equal(ok.headers.get('cache-control'), 'no-store');
        assert.equal(ok.headers.get('content-type'), 'application/json; charset=utf-8');
        const head = await get(base, '/healthz', { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(head.body, '');
      }
      mode.state = 'fail';
      for (const base of [service, admin]) {
        const down = await get(base, '/healthz');
        assert.equal(down.status, 503);
        assert.deepEqual(JSON.parse(down.body), { status: 'unavailable' }, 'no error text, host or code');
      }
    },
    { pool: fakePool(mode) },
  );
});

test('admin routes are 404 on the service listener, and service routes 404 on the admin listener', async () => {
  await withControl(async ({ control, service, admin }) => {
    control.admin.route('GET', '/v1/admin/machines', (req, res, ctx) => ctx.json(200, { machines: [] }));
    control.service.route('POST', '/v1/enroll', (req, res, ctx) => ctx.json(200, { ok: true }));
    control.service.upgrade('/v1/machine', (req, socket) => socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n'));

    assert.equal((await get(admin, '/v1/admin/machines')).status, 200);
    assert.equal((await get(admin, '/metrics')).status, 200);
    assert.equal((await get(service, '/v1/enroll', { method: 'POST', body: '{}' })).status, 200);

    for (const path of ['/v1/admin/machines', '/metrics', '/v1/admin/', '/console']) {
      const r = await get(service, path);
      assert.equal(r.status, 404, `${path} on the service listener`);
      assert.deepEqual(JSON.parse(r.body), { error: 'not_found', message: 'There is nothing at this path on this listener.' });
    }
    for (const path of ['/v1/enroll', '/v1/connect', '/v1/queues/q/items', '/v1/audit']) {
      const r = await get(admin, path, { method: 'POST', body: '{}' });
      assert.equal(r.status, 404, `${path} on the admin listener`);
    }
    // The machine leg's upgrade: served on the service listener, refused (404, connection closed) on the admin one.
    assert.match(await raw(service, upgradeRequest('/v1/machine')), /^HTTP\/1\.1 101 /);
    assert.match(await raw(admin, upgradeRequest('/v1/machine')), /^HTTP\/1\.1 404 [^]*"error":"not_found"/);
  });
});

test('a route cannot be put on the other listener: registering one throws', async () => {
  const { log } = memoryLog();
  const control = createControl({ config: testConfig(), pool: fakePool(), log });
  const handler = () => {};
  assert.throws(() => control.service.route('GET', '/v1/admin/machines', handler), /admin listener/);
  assert.throws(() => control.service.route('GET', '/metrics', handler), /admin listener/);
  assert.throws(() => control.service.route('GET', '/console', handler), /not a path of the service listener/);
  assert.throws(() => control.admin.route('POST', '/v1/enroll', handler), /service listener/);
  assert.throws(() => control.admin.route('GET', { prefix: '/v1/data/' }, handler), /service listener/);
  assert.throws(() => control.admin.upgrade('/v1/machine', handler), /service listener/);
  assert.throws(() => control.service.route('GET', '/healthz', handler), /already/);
  assert.throws(() => control.service.route('GET', '/v1/connect/../admin', handler), /path/);
});

test('unknown paths, upgrades and methods: 404 or 405 with the error shape, nothing echoed', async () => {
  await withControl(async ({ service, admin }) => {
    const r = await get(service, '/v1/nothing?key=rpa_ck_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz');
    assert.equal(r.status, 404);
    assert.ok(!r.body.includes('rpa_ck_'), 'the query is not echoed');
    assert.match(await raw(service, upgradeRequest('/v1/elsewhere')), /^HTTP\/1\.1 404 /);
    const m = await get(admin, '/metrics', { method: 'POST', body: 'x' });
    assert.equal(m.status, 405);
    assert.equal(m.headers.get('allow'), 'GET, HEAD');
    assert.deepEqual(JSON.parse(m.body).error, 'method_not_allowed');
    // Paths are matched as written: no percent-decoding, no dot segments, no absolute form.
    assert.equal((await get(admin, '/%6Detrics')).status, 404);
    assert.match(await raw(admin, 'GET http://rpa.example.com/metrics HTTP/1.1\r\nHost: rpa.example.com\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 404 /);
  });
});

test('logs: never the Authorization header, the query, X-RPA-Run, a secret or a malformed request', async () => {
  const secret = 'rpa_ck_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  await withControl(async ({ service, admin, text, lines }) => {
    await get(service, `/healthz?token=${secret}`, {
      headers: { authorization: `Bearer ${secret}`, 'x-rpa-run': Buffer.from(JSON.stringify({ bot: 'payroll' })).toString('base64') },
    });
    await get(admin, `/v1/nope/${secret}`, { headers: { authorization: `Bearer ${secret}` } });
    await raw(service, `GET /healthz HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${secret}\r\nBad Header\r\n\r\n`);
    await raw(service, upgradeRequest('/v1/elsewhere', `Authorization: Bearer ${secret}\r\n`));
    await sleep(20);
    const all = text();
    assert.ok(lines.length >= 3, 'requests are logged');
    for (const line of lines) JSON.parse(line);
    assert.ok(!all.includes(secret), 'no secret');
    assert.ok(!/bearer/i.test(all), 'no Authorization');
    assert.ok(!all.includes('token='), 'no query');
    assert.ok(!all.includes('payroll') && !all.includes('eyJ'), 'no run metadata, decoded or not');
    assert.ok(!all.includes('Bad Header'), 'no raw bytes of a malformed request');
    assert.match(all, /"path":"\/v1\/nope\/\[redacted\]"/, 'a secret in a path is redacted');
  });
});

test('createPool: every client carries an error listener for its whole life, and errors log a code, not a secret', () => {
  const { log, text } = memoryLog();
  const config = testConfig();
  const pool = createPool(config.database, { log });
  try {
    const client = new EventEmitter();
    pool.emit('connect', client);
    assert.ok(client.listenerCount('error') >= 1, 'listener attached at connect, so it holds while checked out');
    const err = Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
    assert.doesNotThrow(() => client.emit('error', err));
    assert.doesNotThrow(() => pool.emit('error', err, client));
    assert.match(text(), /57P01/);
    assert.ok(!text().includes('pw-health-test-only'));
    assert.equal(pool.options.max, 10);
  } finally {
    pool.end().catch(() => {});
  }
});

test('/healthz is 503 when the database cannot be reached (a real pool, nothing listening)', async () => {
  const { log } = memoryLog();
  const config = testConfig();
  const pool = createPool(config.database, { log, connectionTimeoutMillis: 500 });
  try {
    await withControl(async ({ service }) => {
      const r = await get(service, '/healthz');
      assert.equal(r.status, 503);
      assert.ok(!r.body.includes('127.0.0.1') && !r.body.includes('ECONNREFUSED'));
    }, { pool, config });
  } finally {
    await pool.end();
  }
});

/** A config for the database the test created: the test URL with the database name swapped. */
function configFor(name) {
  const u = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
  u.pathname = `/${name}`;
  return loadConfig(
    { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url' },
    { readFile: () => u.toString() },
  );
}

test('start: refuses a database whose schema is behind, then serves /healthz once migrated', { skip: dbSkip }, async () => {
  await withDatabase(async (pool, name) => {
    const { log, text } = memoryLog();
    const config = configFor(name);
    await assert.rejects(start(config, { log, listen: LOOPBACK }), (err) => err instanceof MigrationError && err.code === 'behind');
    await migrate(pool, { log: () => {} });
    const control = await start(config, { log, listen: LOOPBACK });
    try {
      for (const which of ['service', 'admin']) {
        const r = await get(control.address(which), '/healthz');
        assert.equal(r.status, 200, which);
      }
    } finally {
      await control.close();
    }
    const password = decodeURIComponent(new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL).password);
    if (password) assert.ok(!text().includes(password), 'the start log holds no password');
  });
});
