// /healthz: the check, its answer on both listeners, its recovery when a database stops answering and comes back, and
// its connection of its own, which a work pool with every connection busy does not touch (against the stand-in
// Postgres server of pg-stub.js). No real database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHealth } from '../src/health.mjs';
import { createControl, createPool, start } from '../src/server.mjs';
import { startPgStub } from './pg-stub.js';
import { fakePool, get, LOOPBACK, memoryLog, testConfig } from './service-helpers.js';

test('health: ok with a database that answers; unavailable when it fails, hangs or the process is stopping', { timeout: 10_000 }, async () => {
  const mode = { state: 'ok' };
  const health = createHealth({ pool: fakePool(mode), timeoutMs: 50, cacheMs: 0 });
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

test('/healthz on both listeners: 200 ok; 503 with Retry-After and nothing about why', async () => {
  const mode = { state: 'ok' };
  const { log } = memoryLog();
  const control = createControl({ config: testConfig(), pool: fakePool(mode), log, health: { cacheMs: 0 } });
  await control.listen(LOOPBACK);
  try {
    for (const which of ['service', 'admin']) {
      const base = control.address(which);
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
    for (const which of ['service', 'admin']) {
      const down = await get(control.address(which), '/healthz');
      assert.equal(down.status, 503);
      assert.equal(down.headers.get('retry-after'), '5');
      assert.deepEqual(JSON.parse(down.body), { status: 'unavailable' }, 'no error text, host or code');
    }
  } finally {
    await control.close(100);
  }
});

test('/healthz is 503 when the database cannot be reached, and says nothing about it', async () => {
  const { log } = memoryLog();
  const config = testConfig(); // 127.0.0.1:1, where nothing listens
  const pool = createPool(config.database, { log, timeouts: { connectMs: 500 } });
  const control = createControl({ config, pool, log });
  await control.listen(LOOPBACK);
  try {
    const r = await get(control.address('service'), '/healthz');
    assert.equal(r.status, 503);
    assert.ok(!r.body.includes('127.0.0.1') && !r.body.includes('ECONNREFUSED'));
  } finally {
    await control.close(100);
  }
});

test('a database that stops answering: ten hung probes do not pile up in the pool, and health is ok again within a second of its return', { timeout: 20_000 }, async () => {
  const stub = await startPgStub();
  const { log } = memoryLog();
  // A pool with room for all ten: if a hung probe kept its connection, the pool would hold ten.
  const config = testConfig({ RPA_CONTROL_DATABASE_POOL_MAX: '10' }, stub.url());
  const pool = createPool(config.database, { log, timeouts: { connectMs: 300, queryMs: 300 } });
  const health = createHealth({ pool, timeoutMs: 50, cacheMs: 0 });
  try {
    assert.equal((await health.check()).ok, true);
    stub.mode = 'hang';
    for (let i = 0; i < 10; i++) assert.equal((await health.check()).ok, false, `hung probe ${i + 1}`);
    assert.ok(pool.totalCount <= 2, `a hung probe's connection is destroyed: the pool holds ${pool.totalCount}`);
    stub.mode = 'ok';
    const back = Date.now();
    let ok = false;
    while (!ok && Date.now() - back < 1000) ok = (await health.check()).ok;
    assert.ok(ok, 'health is ok again');
    assert.ok(Date.now() - back < 1000, `ok again after ${Date.now() - back} ms`);
  } finally {
    await pool.end(1000);
    await stub.close();
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Times a GET of /healthz: its status and how long it took. */
async function timedHealth(base) {
  const t0 = Date.now();
  const r = await get(base, '/healthz');
  return { status: r.status, ms: Date.now() - t0 };
}

test('/healthz is 200 while every connection of the work pool is held: the check has a connection of its own', { timeout: 15_000 }, async () => {
  const stub = await startPgStub();
  const { log } = memoryLog();
  let control;
  const held = [];
  try {
    control = await start(testConfig({ RPA_CONTROL_DATABASE_POOL_MAX: '2' }, stub.url()), { log, listen: LOOPBACK, timeouts: { closeMs: 300 } });
    assert.notEqual(control.healthPool, control.pool, 'start gives the health check a pool of its own');
    // Every connection of the work pool, taken and held, as busy work would hold them.
    held.push(await control.pool.connect(), await control.pool.connect());
    assert.equal(control.pool.totalCount, 2);
    assert.equal(control.pool.idleCount, 0, 'the work pool has no free connection');
    for (const which of ['service', 'admin']) {
      const r = await timedHealth(control.address(which));
      assert.equal(r.status, 200, `${which}: a busy work pool is not an unhealthy replica`);
      assert.ok(r.ms < 1000, `${which}: answered in ${r.ms} ms, not after a wait for the work pool`);
    }
    assert.equal(control.healthPool.totalCount, 1, 'the check used its one connection');
  } finally {
    for (const c of held) c.release();
    await control?.close(100);
    await stub.close();
  }
});

test('/healthz on its own connection is 503 within its time limit when the database stops answering, and when it is gone', { timeout: 20_000 }, async () => {
  const stub = await startPgStub();
  const { log } = memoryLog();
  let control;
  try {
    control = await start(testConfig({}, stub.url()), { log, listen: LOOPBACK, timeouts: { connectMs: 500, closeMs: 300 } });
    const base = control.address('service');
    assert.equal((await timedHealth(base)).status, 200);
    // Stops answering: the check's own query runs into its 2 s limit.
    stub.mode = 'hang';
    await sleep(1_100); // past the 1 s for which an answer is reused
    const hung = await timedHealth(base);
    assert.equal(hung.status, 503);
    assert.ok(hung.ms < 2_500, `answered after ${hung.ms} ms: the limit is 2 s`);
    // Gone: every connection ended, and new ones refused.
    stub.mode = 'refuse';
    stub.kill();
    await sleep(1_100);
    const gone = await timedHealth(base);
    assert.equal(gone.status, 503);
    assert.ok(gone.ms < 2_500, `answered after ${gone.ms} ms: the limit is 2 s`);
  } finally {
    await control?.close(100);
    await stub.close();
  }
});

test('the stop closes the health check\'s connection with the work pool', { timeout: 15_000 }, async () => {
  const stub = await startPgStub();
  const { log } = memoryLog();
  let control;
  try {
    control = await start(testConfig({}, stub.url()), { log, listen: LOOPBACK, timeouts: { closeMs: 300 } });
    assert.equal((await get(control.address('service'), '/healthz')).status, 200);
    assert.equal(control.healthPool.totalCount, 1, 'the check holds its connection, idle, between probes');
    await control.close(100);
    assert.equal(control.healthPool.totalCount, 0, 'the check\'s pool was closed');
    for (let i = 0; i < 50 && stub.connections > 0; i++) await sleep(20);
    assert.equal(stub.connections, 0, 'no connection of the replica is left open on the database');
  } finally {
    await control?.close(100);
    await stub.close();
  }
});
