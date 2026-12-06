// The service process: the database pool, start, close, the listeners' addresses, and main (settings, signals, exit
// codes, one log line on a failed start). The stand-in Postgres server of pg-stub.js plays the database, in this
// process or for a child process; the last test needs Postgres: it is skipped, with a message, when
// RPA_CONTROL_TEST_DATABASE_URL is not set, and runs in CI's control-db job (Postgres 16 and 17, direct and through
// PgBouncer), where RPA_CONTROL_REQUIRE_DB=1 makes a missing database a failure. The signal tests send POSIX signals to
// a child process; they are skipped on Windows, and the CI jobs that run this file are on Linux.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { loadMigrations, migrate, MigrationError } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { createControl, createPool, runMain, start } from '../src/server.mjs';
import { ROLES } from '../src/role.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { startPgStub } from './pg-stub.js';
import { fakePool, get, getHealth, LOOPBACK, memoryLog, raw, TEST_PASSWORD, testConfig, upgradeRequest, withToken } from './service-helpers.js';
import { testCertificate } from './tls-helpers.js';

const SERVER = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const POSIX = process.platform !== 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A port that was free a moment ago. */
async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('the pool: a connection the server ends while it is checked out is logged by code and does not crash the process', { timeout: 10_000 }, async () => {
  const stub = await startPgStub();
  const { log, text, waitFor } = memoryLog();
  const pool = createPool(testConfig({}, stub.url()).database, { log });
  try {
    const client = await pool.connect();
    stub.kill();
    await waitFor((lines) => lines.some((l) => l.includes('database connection error')));
    client.release(true);
    assert.match(text(), /"code":"57P01"/);
    assert.ok(!text().includes(TEST_PASSWORD));
    assert.equal((await pool.query('SELECT 1')).rows[0]['?column?'], '1', 'a new connection works');
  } finally {
    await pool.end(1000);
    await stub.close();
  }
});

test('the pool shows no password: util.inspect at any depth, JSON.stringify, the control around it', async () => {
  const stub = await startPgStub();
  const { log } = memoryLog();
  const config = testConfig({}, stub.url());
  const pool = createPool(config.database, { log });
  try {
    await pool.query('SELECT 1');
    const control = createControl({ config, pool, log });
    for (const text of [inspect(pool, { depth: Infinity, showHidden: true }), JSON.stringify(pool), inspect(control.pool, { depth: Infinity }), JSON.stringify({ pool: control.pool, config: control.config })]) {
      assert.ok(!text.includes(TEST_PASSWORD), `no password in ${text.slice(0, 200)}`);
    }
  } finally {
    await pool.end(1000);
    await stub.close();
  }
});

test('start: a database that never answers fails the start within its bound', { timeout: 10_000 }, async () => {
  for (const mode of ['hang', 'silent']) {
    const stub = await startPgStub({ mode });
    const { log } = memoryLog();
    const t0 = Date.now();
    try {
      await assert.rejects(
        start(testConfig({}, stub.url()), { log, listen: LOOPBACK, startTimeoutMs: 500, timeouts: { connectMs: 300, closeMs: 300 } }),
        (err) => err.code === 'ETIMEDOUT' || /timeout/i.test(err.message),
      );
      assert.ok(Date.now() - t0 < 2000, `${mode}: failed after ${Date.now() - t0} ms`);
    } finally {
      await stub.close();
    }
  }
});

test('start: with a database at the schema of this build, both listeners serve /healthz', { timeout: 10_000 }, async () => {
  const stub = await startPgStub();
  const { log, entries } = memoryLog();
  let control;
  try {
    control = await start(testConfig({ RPA_CONTROL_APPROVE_NEW_MACHINES: '1' }, stub.url()), { log, listen: LOOPBACK });
    for (const which of ['service', 'admin']) assert.equal((await getHealth(control, which)).status, 200, which);
    const started = entries().find((e) => e.msg === 'started');
    assert.equal(started.schema, (await loadMigrations()).at(-1).version, 'the last migration of this build');
    assert.deepEqual(started.publicHosts, ['rpa.example.com']);
    assert.equal(started.leader, false, 'another replica holds the lease: this one follows, and /healthz is still true');
    assert.equal(started.requirePolicy, false, 'the switches in force: requirePolicy');
    assert.equal(started.approveNewMachines, true, 'the switches in force: approveNewMachines (RPA_CONTROL_APPROVE_NEW_MACHINES=1)');
    assert.equal(started.role, 'control', 'the role that runs: a checkout is RPA Control');
    // RPA Control has no work queues: a queue path does not exist.
    const add = await get(control.address('service'), '/v1/queues/invoices/items', { method: 'POST', body: '{}' });
    assert.deepEqual([add.status, JSON.parse(add.body).error], [404, 'not_found']);
    assert.equal(control.queues, undefined, 'no work queues');
  } finally {
    await control?.close(100);
    await stub.close();
  }
});

test('start: a health token file that cannot be written safely stops the start, in one sentence that names the setting and not the path', { timeout: 10_000 }, async () => {
  const stub = await startPgStub();
  const open = mkdtempSync(join(tmpdir(), 'rpa-control-health-'));
  chmodSync(open, 0o755);
  try {
    for (const [path, code] of [[join(open, 'health-token'), 'EFOLDER'], [join(open, 'health-token', 'x'), undefined]]) {
      const config = testConfig({ RPA_CONTROL_HEALTH_TOKEN_FILE: path }, stub.url());
      if (code === undefined) writeFileSync(join(open, 'health-token'), 'a file where its folder would be');
      await assert.rejects(start(config, { log: memoryLog().log, listen: LOOPBACK }), (err) => {
        assert.match(err.message, /^cannot write the health token file RPA_CONTROL_HEALTH_TOKEN_FILE \([A-Z]+\): /);
        if (code !== undefined) assert.equal(err.code, code);
        assert.ok(!err.message.includes(open), 'no path in the message');
        return true;
      });
    }
    assert.throws(() => testConfig({ RPA_CONTROL_HEALTH_TOKEN_FILE: 'health-token' }), /^ConfigError: RPA_CONTROL_HEALTH_TOKEN_FILE must be an absolute path to a file$/);
  } finally {
    await stub.close();
  }
});

test('start: a database of the other service is refused before the service starts, in one sentence naming both', { timeout: 10_000 }, async () => {
  for (const [role, owner, env] of [
    [ROLES.queue, 'control', { RPA_QUEUE_PUBLIC_HOSTS: 'rpa-queue.example.com', RPA_QUEUE_DATABASE_URL_FILE: '/run/secrets/db-url' }],
    [ROLES.control, 'queue', { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url' }],
  ]) {
    const stub = await startPgStub({ owner, leader: 'free' });
    try {
      const config = loadConfig(env, { readFile: () => stub.url(), role });
      const theirs = owner === 'queue' ? 'RPA Queue' : 'RPA Control';
      await assert.rejects(start(config, { log: memoryLog().log, listen: LOOPBACK }), (err) =>
        err instanceof MigrationError && err.code === 'owner' &&
        err.message === `the database belongs to ${theirs}, and this is ${role.product}: RPA Queue and RPA Control each need a database of their own`);
      assert.equal(stub.queries.some((q) => /leader|INSERT|UPDATE/.test(q)), false, `${role.product} took no lease and wrote nothing`);
    } finally {
      await stub.close();
    }
  }
});

test('start: RPA Queue says its role in the start line, serves /healthz, and enrollment is a path that does not exist', { timeout: 10_000 }, async () => {
  const stub = await startPgStub({ owner: 'queue' });
  const { log, entries } = memoryLog();
  let control;
  try {
    const config = loadConfig(
      { RPA_QUEUE_PUBLIC_HOSTS: 'rpa-queue.example.com', RPA_QUEUE_DATABASE_URL_FILE: '/run/secrets/db-url' },
      { readFile: () => stub.url(), role: ROLES.queue },
    );
    control = await start(config, { log, listen: LOOPBACK });
    const started = entries().find((e) => e.msg === 'started');
    assert.equal(started.role, 'queue', 'the role that runs');
    assert.equal('requirePolicy' in started, false, 'no switch of the machine side');
    assert.equal('approveNewMachines' in started, false);
    assert.equal(started.controlUrl, null, 'no RPA_QUEUE_CONTROL_URL: no pool\'s machines followed');
    assert.equal(control.poolRead.following, false);
    for (const which of ['service', 'admin']) assert.equal((await getHealth(control, which)).status, 200, which);
    assert.equal(control.registry, undefined, 'no machine registry');
    const enroll = await get(control.address('service'), '/v1/enroll', { method: 'POST', body: '{}' });
    assert.deepEqual([enroll.status, JSON.parse(enroll.body).error], [404, 'not_found']);
  } finally {
    await control?.close(100);
    await stub.close();
  }
});

test('start: the lease connection, once broken, connects again within a renewal\'s second, so the renewal after it fits before the fence', { timeout: 20_000 }, async () => {
  // The lease is free: the service leads. Its connection is then cut, and the database takes new connections without
  // answering them until the first renewal has failed. With the pool's 5 s to connect, that renewal (3 s after the
  // last) would fail only 8 s after the last one, past the fence at 7 s; with a renewal's 1 s it fails 4 s after it,
  // and the try 1 s later reaches the database again.
  const stub = await startPgStub({ leader: 'free' });
  const { log, entries } = memoryLog();
  let control;
  try {
    control = await start(testConfig({}, stub.url()), { log, listen: LOOPBACK });
    assert.ok(entries().some((e) => e.msg === 'leading'), 'it leads');
    stub.mode = 'silent';
    stub.kill();
    const cut = Date.now();
    while (!entries().some((e) => e.msg === 'could not reach the leader row') && Date.now() - cut < 9_000) await sleep(20);
    const failedAfter = Date.now() - cut;
    stub.mode = 'ok';
    // Past the fence of the last renewal before the cut.
    await sleep(Math.max(0, cut + 7_500 - Date.now()));
    assert.deepEqual(entries().filter((e) => e.msg === 'stopped leading').map((e) => e.reason), [], `the leader did not fence (the first renewal failed ${failedAfter} ms after the cut)`);
  } finally {
    await control?.close(100);
    await stub.close();
  }
});

test('listen: a listener that cannot bind names its setting, and the other one is closed', async () => {
  const blocker = createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const taken = blocker.address().port;
  try {
    for (const [addresses, re] of [
      [{ service: { host: '127.0.0.1', port: taken }, admin: { host: '127.0.0.1', port: 0 } }, /service listener cannot listen on RPA_CONTROL_SERVICE_LISTEN \(EADDRINUSE\)/],
      [{ service: { host: '127.0.0.1', port: 0 }, admin: { host: '192.0.2.1', port: 0 } }, /admin listener cannot listen on RPA_CONTROL_ADMIN_LISTEN \(EADDRNOTAVAIL\)/],
    ]) {
      const control = createControl({ config: testConfig(), pool: fakePool(), log: memoryLog().log });
      await assert.rejects(control.listen(addresses), re);
      assert.equal(control.service.server.listening, false);
      assert.equal(control.admin.server.listening, false);
    }
  } finally {
    blocker.close();
  }
});

test('close: health fails at once, requests in progress get the grace period, then onClose runs last first, bounded, past a failure', { timeout: 10_000 }, async () => {
  const { log, text } = memoryLog();
  const control = createControl({ config: testConfig(), pool: fakePool(), log, closeTimeoutMs: 200 });
  await control.listen(LOOPBACK);
  const order = [];
  control.onClose(() => order.push('first'));
  control.onClose(() => {
    order.push('throws');
    throw new Error('close step failed');
  });
  control.onClose(() => new Promise(() => order.push('hangs')));
  control.onClose(() => order.push('last'));
  // A request whose head never ends holds the grace period.
  const held = raw(control.address('service'), [[0, 'GET /healthz HTTP/1.1\r\n']], { waitMs: 5000 });
  await sleep(50);
  const t0 = Date.now();
  const closing = control.close(300);
  assert.equal(control.close(300), closing, 'a second close is the same close');
  assert.equal((await control.health.check()).ok, false, 'health fails from the first moment');
  await closing;
  const took = Date.now() - t0;
  assert.ok(took >= 250 && took < 1500, `grace 300 ms plus a 200 ms close step: ${took} ms`);
  assert.equal((await held).closedBy, 'server');
  assert.deepEqual(order, ['last', 'hangs', 'throws', 'first']);
  assert.match(text(), /"msg":"error while stopping","error":\{"code":"ETIMEDOUT"/);
  assert.match(text(), /close step failed/);
});

test('close: returns within its bound while a database query hangs', { timeout: 10_000 }, async () => {
  const stub = await startPgStub();
  const { log } = memoryLog();
  try {
    const control = await start(testConfig({}, stub.url()), { log, listen: LOOPBACK, timeouts: { closeMs: 300 } });
    stub.mode = 'hang';
    const stuck = control.pool.query({ text: 'SELECT 1', query_timeout: 60_000 });
    stuck.catch(() => {});
    await sleep(50);
    const t0 = Date.now();
    await control.close(100);
    assert.ok(Date.now() - t0 < 1500, `closed after ${Date.now() - t0} ms (grace 100 ms, pool close at most 300 ms)`);
  } finally {
    await stub.close();
  }
});

/** A process stand-in for runMain: records exit codes; signals are emitted on it. */
function fakeProcess() {
  const proc = new EventEmitter();
  proc.exits = [];
  proc.exitCode = undefined;
  proc.exited = new Promise((resolve) => {
    proc.exit = (code) => {
      proc.exits.push(code);
      resolve(code);
    };
  });
  return proc;
}

test('main: a failed start exits 1 with exactly one log line that names no secret', { timeout: 15_000 }, async () => {
  const hang = await startPgStub({ mode: 'hang' });
  const urlFile = join(mkdtempSync(join(tmpdir(), 'rpa-control-main-')), 'db-url');
  const cases = [
    ['an inline secret', { RPA_CONTROL_ADMIN_KEY: TEST_PASSWORD }, undefined, /RPA_CONTROL_ADMIN_KEY is a secret/],
    ['a database that refuses', {}, 'postgres://rpa_control_app:wrong-pass-123@127.0.0.1:1/rpa_control', /"cannot start","error":\{"code":"ECONNREFUSED"/],
    ['a database that never answers', {}, hang.url(), /"cannot start","error":\{"code":"ETIMEDOUT"/],
    ['a port in the URL that is not one', {}, 'postgres://rpa_control_app:wrong-pass-123@127.0.0.1:5432/rpa_control?port=abc', /RPA_CONTROL_DATABASE_URL_FILE must hold/],
  ];
  try {
    for (const [name, env, url, re] of cases) {
      if (url) writeFileSync(urlFile, url);
      const { log, lines } = memoryLog();
      const proc = fakeProcess();
      runMain({
        env: { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: urlFile, ...env },
        log,
        proc,
        startControl: (config, options) => start(config, { ...options, listen: LOOPBACK, startTimeoutMs: 500 }),
      });
      assert.equal(proc.exitCode, 1, `${name}: exit code 1 from the start`);
      assert.equal(await proc.exited, 1, name);
      assert.equal(lines.length, 1, `${name}: one line, got ${lines.join('\n')}`);
      assert.match(lines[0], re, name);
      assert.ok(!lines[0].includes(TEST_PASSWORD), `${name}: no secret`);
    }
  } finally {
    await hang.close();
  }
});

test('main: a start that ends without a result (a lost promise) exits 1 with one log line', async () => {
  const { log, lines } = memoryLog();
  const proc = fakeProcess();
  runMain({ env: { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: 'postgres://u@127.0.0.1/d' }, log, proc, startControl: () => new Promise(() => {}) });
  proc.emit('beforeExit', 1);
  assert.equal(await proc.exited, 1);
  assert.deepEqual(lines.map((l) => JSON.parse(l).msg), ['cannot start: the start ended without a result']);
});

test('main: a stop signal during the start stops the service once it has started, with exit code 0', { timeout: 5_000 }, async () => {
  const { log, entries } = memoryLog();
  const proc = fakeProcess();
  let finishStart;
  let closed = false;
  runMain({
    env: { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: 'postgres://u@127.0.0.1/d' },
    log,
    proc,
    startControl: () => new Promise((resolve) => (finishStart = resolve)),
  });
  proc.emit('SIGTERM', 'SIGTERM');
  assert.equal(closed, false);
  finishStart({ close: async () => (closed = true) });
  assert.equal(await proc.exited, 0);
  assert.equal(closed, true, 'the control was closed');
  assert.deepEqual(entries().map((e) => e.msg), ['stopping']);
});

test('main: unknown settings are logged at error level and the start goes on', async () => {
  const { log, entries } = memoryLog();
  const proc = fakeProcess();
  let started = false;
  runMain({
    env: { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: 'postgres://u@127.0.0.1/d', RPA_CONTROL_QUEUE_SWEEP_SECONDS: '5' },
    log,
    proc,
    startControl: async () => {
      started = true;
      return { close: async () => {} };
    },
  });
  await sleep(10);
  assert.equal(started, true);
  assert.deepEqual(entries().map((e) => [e.level, e.msg]), [['error', 'RPA_CONTROL_QUEUE_SWEEP_SECONDS is not a setting of this version and is ignored']]);
  proc.emit('SIGTERM', 'SIGTERM');
  assert.equal(await proc.exited, 0);
});

test('main: with RPA_CONTROL_TLS_POST_QUANTUM=require one line at start says so; with prefer nothing is said', async () => {
  const served = testCertificate('rpa.example.com');
  const linesAtStart = async (mode) => {
    const { log, entries } = memoryLog();
    const proc = fakeProcess();
    let started = false;
    runMain({
      env: {
        RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com',
        RPA_CONTROL_DATABASE_URL: 'postgres://u@127.0.0.1/d',
        RPA_CONTROL_TLS_CERT_FILE: served.certFile,
        RPA_CONTROL_TLS_KEY_FILE: served.keyFile,
        ...(mode === undefined ? {} : { RPA_CONTROL_TLS_POST_QUANTUM: mode }),
      },
      log,
      proc,
      startControl: async () => {
        started = true;
        return { close: async () => {} };
      },
    });
    await sleep(10);
    assert.equal(started, true, String(mode));
    proc.emit('SIGTERM', 'SIGTERM');
    assert.equal(await proc.exited, 0);
    return entries().filter((e) => e.msg !== 'stopping').map((e) => [e.level, e.msg]);
  };
  assert.deepEqual(await linesAtStart('require'), [[
    'info',
    'the service listener accepts only TLS 1.3 with a hybrid post-quantum key exchange (RPA_CONTROL_TLS_POST_QUANTUM=require: X25519MLKEM768, SecP256r1MLKEM768, SecP384r1MLKEM1024) and refuses every other client',
  ]]);
  assert.deepEqual(await linesAtStart('prefer'), []);
  assert.deepEqual(await linesAtStart(undefined), []);
});

/** Opens an upgraded connection: resolves with the socket and a promise of its close, once the 101 arrived. */
function upgraded(base, path) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname, () => socket.write(upgradeRequest(path)));
    const closed = new Promise((r) => socket.on('close', () => r(Date.now())));
    let data = '';
    socket.on('error', () => {});
    socket.setEncoding('latin1').on('data', (d) => {
      data += d;
      if (data.includes('\r\n\r\n')) (/^HTTP\/1\.1 101 /.test(data) ? resolve({ socket, closed }) : reject(new Error(data)));
    });
  });
}

test('stop: upgraded sockets held open do not hold it: the closers run, what is left is destroyed, the pool is closed, exit code 0', { timeout: 15_000 }, async () => {
  // The lease is free: the service leads, so it takes the upgrades, and gives the lease up at the stop.
  const stub = await startPgStub({ leader: 'free' });
  const urlFile = join(mkdtempSync(join(tmpdir(), 'rpa-control-stop-')), 'db-url');
  writeFileSync(urlFile, stub.url());
  const { log, entries } = memoryLog();
  const proc = fakeProcess();
  const legSockets = [];
  let control;
  let closerRan = false;
  let started;
  const running = new Promise((resolve) => (started = resolve));
  try {
    runMain({
      env: { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: urlFile },
      log,
      proc,
      stopDeadlineMs: 5000,
      startControl: async (config, options) => {
        control = await start(config, { ...options, listen: LOOPBACK });
        const accept = (track) => (req, socket) => {
          if (track) legSockets.push(socket);
          socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
        };
        // A leg that closes its sockets at the stop, and one that forgets to.
        control.service.upgrade('/v1/audit', accept(true));
        control.service.upgrade('/v1/enroll', accept(false));
        control.onClose(() => {
          closerRan = true;
          for (const socket of legSockets) socket.destroy();
        });
        started();
        return control;
      },
    });
    await running;
    const closedByLeg = await upgraded(control.address('service'), '/v1/audit');
    const forgotten = await upgraded(control.address('service'), '/v1/enroll');
    assert.ok(stub.connections >= 1, 'the pool holds a connection');
    assert.equal(proc.listenerCount('SIGTERM'), 1, 'running: the stop signals are handled');
    const t0 = Date.now();
    proc.emit('SIGTERM', 'SIGTERM');
    assert.equal(await proc.exited, 0, entries().map((e) => e.msg).join(', '));
    const took = Date.now() - t0;
    assert.ok(took < 3000, `stopped after ${took} ms (no requests in progress; 1 s for the connections left)`);
    assert.equal(closerRan, true, 'the closer ran');
    assert.ok((await closedByLeg.closed) - t0 < 500, 'the closer closed its socket at once');
    assert.ok((await forgotten.closed) - t0 < took + 100, 'the socket no closer closed was destroyed');
    for (let i = 0; i < 50 && stub.connections > 0; i++) await sleep(20);
    assert.equal(stub.connections, 0, 'the pool was closed');
    assert.deepEqual(entries().map((e) => e.msg), ['leading', 'started', 'stopping', 'stopped leading']);
    assert.equal(entries().find((e) => e.msg === 'started').leader, true);
    assert.ok(stub.queries.some((q) => q.startsWith('UPDATE leader SET holder = NULL')), 'the lease was given up');
  } finally {
    await control?.close(100); // the same close when the stop ran; a stop for a test that failed before it
    await stub.close();
  }
});

// ---- The real process, in a child ----

/** Starts `node --disable-sigusr1 src/server.mjs` with the stub as its database; resolves once it logged "started". */
async function child(stub, env = {}) {
  // A free port can be taken by another process between the question and the start: such a start is tried again,
  // unless the test chose the port itself.
  const chosen = 'RPA_CONTROL_SERVICE_LISTEN' in env || 'RPA_CONTROL_ADMIN_LISTEN' in env;
  for (let attempt = 1; ; attempt += 1) {
    const c = await childOnce(stub, env);
    if (c.ready || chosen || attempt === 3 || !`${c.out.stdout}${c.out.stderr}`.includes('EADDRINUSE')) return c;
    await c.exited;
  }
}
async function childOnce(stub, env) {
  const dir = mkdtempSync(join(tmpdir(), 'rpa-control-child-'));
  writeFileSync(join(dir, 'db-url'), stub ? stub.url() : 'postgres://rpa_control_app:wrong-pass-123@127.0.0.1:1/rpa_control');
  const servicePort = await freePort();
  // The system may hand out the port just closed again: the two listeners need two ports.
  let adminPort = await freePort();
  while (adminPort === servicePort) adminPort = await freePort();
  const p = spawn(process.execPath, ['--disable-sigusr1', SERVER], {
    env: {
      RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com',
      RPA_CONTROL_DATABASE_URL_FILE: join(dir, 'db-url'),
      RPA_CONTROL_SERVICE_LISTEN: `127.0.0.1:${servicePort}`,
      RPA_CONTROL_ADMIN_LISTEN: `127.0.0.1:${adminPort}`,
      RPA_CONTROL_HEALTH_TOKEN_FILE: join(dir, 'health', 'health-token'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  p.stdout.setEncoding('utf8').on('data', (d) => (out.stdout += d));
  p.stderr.setEncoding('utf8').on('data', (d) => (out.stderr += d));
  let gone = false;
  const exited = new Promise((resolve) =>
    p.on('exit', (code, signal) => {
      gone = true;
      resolve({ code, signal });
    }),
  );
  const lines = () => out.stdout.split('\n').filter((l) => l !== '');
  // Started, or exited, or 8 s passed: whichever is first.
  const deadline = Date.now() + 8000;
  while (!out.stdout.includes('"started"') && !gone && Date.now() < deadline) await sleep(20);
  const ready = out.stdout.includes('"started"');
  const healthFile = join(dir, 'health', 'health-token');
  return { p, out, exited, lines, ready, service: `http://127.0.0.1:${servicePort}`, healthFile, healthToken: () => readFileSync(healthFile, 'utf8').trim() };
}

test('process: SIGTERM, SIGINT and SIGHUP stop it with exit code 0', { skip: !POSIX && 'POSIX signals', timeout: 30_000 }, async () => {
  const stub = await startPgStub();
  try {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      const c = await child(stub);
      assert.ok(c.ready, `started: ${c.out.stdout}${c.out.stderr}`);
      assert.equal((await get(c.service, '/healthz', withToken(c.healthToken()))).status, 200, 'the token of its file opens /healthz');
      c.p.kill(signal);
      assert.deepEqual(await c.exited, { code: 0, signal: null }, signal);
      assert.equal(existsSync(c.healthFile), false, `${signal}: the health token file is removed at a clean stop`);
      assert.deepEqual(c.lines().map((l) => JSON.parse(l).msg), ['started', 'stopping'], signal);
      assert.equal(c.out.stderr, '');
    }
  } finally {
    await stub.close();
  }
});

test('process: a second signal during the stop exits at once with code 1', { skip: !POSIX && 'POSIX signals', timeout: 20_000 }, async () => {
  const stub = await startPgStub();
  try {
    const c = await child(stub);
    assert.ok(c.ready, `started: ${c.out.stdout}${c.out.stderr}`);
    const held = raw(c.service, [[0, 'GET /healthz HTTP/1.1\r\n']], { waitMs: 8000 }); // holds the 5 s grace
    await sleep(100);
    c.p.kill('SIGTERM');
    await sleep(200);
    const t0 = Date.now();
    c.p.kill('SIGTERM');
    assert.deepEqual(await c.exited, { code: 1, signal: null });
    assert.ok(Date.now() - t0 < 2000, `exited ${Date.now() - t0} ms after the second signal`);
    assert.match(c.out.stdout, /stopping now: a second signal arrived during the stop/);
    await held;
  } finally {
    await stub.close();
  }
});

test('process: SIGUSR1 neither opens the inspector nor ends the process', { skip: !POSIX && 'POSIX signals', timeout: 20_000 }, async () => {
  const stub = await startPgStub();
  try {
    const c = await child(stub);
    assert.ok(c.ready, `started: ${c.out.stdout}${c.out.stderr}`);
    c.p.kill('SIGUSR1');
    // Still serving after the signal, and it then stops normally on SIGTERM.
    assert.equal((await get(c.service, '/healthz', withToken(c.healthToken()))).status, 200);
    c.p.kill('SIGTERM');
    assert.deepEqual(await c.exited, { code: 0, signal: null });
    // Node announces an inspector it opens, or fails to open, on stderr; the port may be another process's.
    assert.ok(!/Debugger listening|inspector/i.test(c.out.stderr), c.out.stderr);
    assert.deepEqual(c.lines().map((l) => JSON.parse(l).msg), ['started', 'stopping']);
  } finally {
    await stub.close();
  }
});

test('process: a listener that cannot bind stops the start with one log line and exit code 1', { timeout: 20_000 }, async () => {
  const stub = await startPgStub();
  const blocker = createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  try {
    const c = await child(stub, { RPA_CONTROL_SERVICE_LISTEN: `127.0.0.1:${blocker.address().port}` });
    assert.equal(c.ready, false);
    assert.deepEqual(await c.exited, { code: 1, signal: null });
    assert.equal(c.lines().length, 1, c.out.stdout);
    assert.match(c.lines()[0], /"cannot start","error":\{"code":"EADDRINUSE","message":"the service listener cannot listen on RPA_CONTROL_SERVICE_LISTEN \(EADDRINUSE\)"/);
    assert.ok(!c.out.stdout.includes(TEST_PASSWORD));
  } finally {
    blocker.close();
    await stub.close();
  }
});

/** A config for the database the test created: the test URL with the database name swapped. */
function configFor(name) {
  const u = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
  u.pathname = `/${name}`;
  return loadConfig({ RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url' }, { readFile: () => u.toString() });
}

test('start against Postgres: refuses a schema behind this build, then serves /healthz once migrated', { skip: dbSkip }, async () => {
  await withDatabase(async (pool, name) => {
    const { log, text } = memoryLog();
    const config = configFor(name);
    await assert.rejects(start(config, { log, listen: LOOPBACK }), (err) => err instanceof MigrationError && err.code === 'behind');
    await migrate(pool, { log: () => {} });
    const control = await start(config, { log, listen: LOOPBACK });
    try {
      for (const which of ['service', 'admin']) assert.equal((await getHealth(control, which)).status, 200, which);
      assert.equal(control.leader.isLeader(), true, 'alone on the database, it takes the free lease at start');
    } finally {
      await control.close(100);
    }
    assert.equal((await pool.query('SELECT holder FROM leader')).rows[0].holder, null, 'and gives it up at the stop');
    const password = decodeURIComponent(new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL).password);
    if (password) assert.ok(!text().includes(password), 'the start log holds no password');
  });
});
