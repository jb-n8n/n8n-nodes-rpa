// /healthz: the check, its answer on both listeners, and its recovery when a database stops answering and comes back
// (against the stand-in Postgres server of pg-stub.js). No real database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHealth } from '../src/health.mjs';
import { createControl, createPool } from '../src/server.mjs';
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
