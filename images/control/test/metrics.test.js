// /metrics: Prometheus text from fixed names, counts only. The text-format tests use a stand-in pool, the timeout test
// the stand-in Postgres server of pg-stub.js; the test that
// seeds secrets into every table needs Postgres: it is skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is
// not set, and runs in CI's control-db job (Postgres 16 and 17, direct and through PgBouncer), where
// RPA_CONTROL_REQUIRE_DB=1 makes a missing database a failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { migrate } from '../src/db.mjs';
import { createMetrics, METRIC_NAMES, metricsRoute } from '../src/metrics.mjs';
import { createControl, createPool } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { startPgStub } from './pg-stub.js';
import { get, LOOPBACK, memoryLog, testConfig } from './service-helpers.js';

/**
 * A stand-in pool whose clients answer the statistics transaction by the table each query reads. Records the
 * statements and how each client was released (true: destroyed).
 */
function fakePool({ fail = false, queues = [], machines = [], outbox = { pending: 0, abandoned: 0, lag: null } } = {}) {
  const pool = {
    connects: 0,
    statements: [],
    releases: [],
    async connect() {
      pool.connects++;
      return {
        async query({ text }) {
          pool.statements.push(text);
          if (/^(BEGIN|SET LOCAL|COMMIT)/.test(text)) return { rows: [] };
          if (fail) throw Object.assign(new Error('the database system is shutting down'), { code: '57P03' });
          if (/FROM machines/.test(text)) return { rows: machines };
          if (/FROM queues/.test(text)) return { rows: queues };
          if (/FROM audit_outbox/.test(text)) return { rows: [outbox] };
          throw new Error(`unexpected query ${text}`);
        },
        release(destroy) {
          pool.releases.push(destroy === true);
        },
      };
    },
  };
  return pool;
}

/** Every sample line: name, labels, value. Comment lines are checked to be HELP or TYPE of a known name. */
function parse(text) {
  assert.ok(text.endsWith('\n'));
  const samples = [];
  for (const line of text.trimEnd().split('\n')) {
    if (line.startsWith('#')) {
      const m = /^# (HELP|TYPE) ([a-z_]+) (.+)$/.exec(line);
      assert.ok(m, `comment line ${line}`);
      assert.ok(METRIC_NAMES.includes(m[2]), `known name in ${line}`);
      if (m[1] === 'TYPE') assert.equal(m[3], m[2].endsWith('_total') ? 'counter' : 'gauge', line);
      continue;
    }
    const m = /^([a-z_]+)(?:\{(.*)\})? (-?[0-9.e+]+)$/.exec(line);
    assert.ok(m, `sample line ${line}`);
    assert.ok(METRIC_NAMES.includes(m[1]), `known name ${m[1]}`);
    samples.push({ name: m[1], labels: m[2] ?? '', value: Number(m[3]) });
  }
  return samples;
}
const value = (samples, name, labels = '') => samples.find((s) => s.name === name && s.labels === labels)?.value;

test('the live numbers come from what later parts provide; until then they are 0', async () => {
  const metrics = createMetrics({ pool: fakePool(), cacheMs: 0 });
  let s = parse(await metrics.render());
  assert.equal(value(s, 'rpa_control_machines_connected'), 0);
  assert.equal(value(s, 'rpa_control_channels_open'), 0);
  assert.equal(value(s, 'rpa_control_runs_waiting'), 0);
  assert.equal(value(s, 'rpa_control_leader'), 0);
  assert.equal(value(s, 'rpa_control_data_channel_open_timeouts_total'), 0);
  metrics.provide({ machinesConnected: () => 3, channelsOpen: () => 2, runsWaiting: () => 5, leader: () => true, openTimeouts: () => 7 });
  s = parse(await metrics.render());
  assert.equal(value(s, 'rpa_control_machines_connected'), 3);
  assert.equal(value(s, 'rpa_control_channels_open'), 2);
  assert.equal(value(s, 'rpa_control_runs_waiting'), 5);
  assert.equal(value(s, 'rpa_control_leader'), 1);
  assert.equal(value(s, 'rpa_control_data_channel_open_timeouts_total'), 7, 'a counter');
  assert.throws(() => metrics.provide({ clientKeys: () => 1 }), /not a metric source/);
  metrics.provide({ runsWaiting: () => 'x' });
  s = parse(await metrics.render());
  assert.equal(value(s, 'rpa_control_runs_waiting'), 0, 'a source that gives no number counts 0');
  metrics.provide({ channelsOpen: () => { throw new Error('boom'); } });
  s = parse(await metrics.render());
  assert.equal(value(s, 'rpa_control_channels_open'), 0, 'a source that throws counts 0 and does not break the scrape');
});

test('the database numbers: machines by status, queue items by queue and status, the outbox', async () => {
  const pool = fakePool({
    machines: [{ status: 'active', n: '4' }, { status: 'pending', n: '1' }],
    queues: [
      { queue: 'invoices', status: 'new', n: '7' },
      { queue: 'invoices', status: 'in_progress', n: '2' },
      { queue: 'odd "name"\\\nx', status: 'review', n: '1' },
    ],
    outbox: { pending: '12', abandoned: '1', lag: '42.5' },
  });
  const metrics = createMetrics({ pool, cacheMs: 0 });
  const s = parse(await metrics.render());
  assert.equal(value(s, 'rpa_control_database_up'), 1);
  assert.equal(value(s, 'rpa_control_machines', 'status="active"'), 4);
  assert.equal(value(s, 'rpa_control_machines', 'status="pending"'), 1);
  assert.equal(value(s, 'rpa_control_machines', 'status="revoked"'), 0, 'every status, also when 0');
  assert.equal(value(s, 'rpa_control_machines', 'status="released"'), 0);
  assert.equal(value(s, 'rpa_control_queue_items', 'queue="invoices",status="new"'), 7);
  assert.equal(value(s, 'rpa_control_queue_items', 'queue="invoices",status="in_progress"'), 2);
  assert.equal(value(s, 'rpa_control_queue_items', 'queue="odd \\"name\\"\\\\\\nx",status="review"'), 1, 'label values escaped');
  assert.equal(value(s, 'rpa_control_audit_outbox_pending'), 12);
  assert.equal(value(s, 'rpa_control_audit_outbox_abandoned'), 1);
  assert.equal(value(s, 'rpa_control_audit_outbox_lag_seconds'), 42.5);
});

test('a database that fails: database_up 0, the live numbers shown, no error text', async () => {
  const metrics = createMetrics({ pool: fakePool({ fail: true }), cacheMs: 0 });
  metrics.provide({ machinesConnected: () => 2 });
  const text = await metrics.render();
  const s = parse(text);
  assert.equal(value(s, 'rpa_control_database_up'), 0);
  assert.equal(value(s, 'rpa_control_machines_connected'), 2);
  assert.equal(s.filter((x) => x.name === 'rpa_control_machines').length, 0, 'no stale or made-up database numbers');
  assert.ok(!text.includes('shutting down') && !text.includes('57P03'));
});

test('a read that fails destroys its connection', async () => {
  const pool = fakePool({ fail: true });
  await createMetrics({ pool, cacheMs: 0 }).render();
  assert.deepEqual(pool.releases, [true]);
});

test('a database that stops answering: the scrape answers within its bound, database_up 0', { timeout: 10_000 }, async () => {
  const stub = await startPgStub({ mode: 'hang' });
  const { log } = memoryLog();
  const pool = createPool(testConfig({}, stub.url()).database, { log, timeouts: { connectMs: 300 } });
  try {
    const metrics = createMetrics({ pool, cacheMs: 0, timeoutMs: 200 });
    const t0 = Date.now();
    const s = parse(await metrics.render());
    assert.ok(Date.now() - t0 < 1000, `answered after ${Date.now() - t0} ms`);
    assert.equal(value(s, 'rpa_control_database_up'), 0);
  } finally {
    await pool.end(1000);
    await stub.close();
  }
});

test('GET /metrics: Prometheus text type, no-store; a render that throws is 500 internal_error with no detail', async () => {
  const { log } = memoryLog();
  const control = createControl({ config: testConfig(), pool: fakePool(), log });
  await control.listen(LOOPBACK);
  try {
    const r = await get(control.address('admin'), '/metrics');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    parse(r.body);
  } finally {
    await control.close(100);
  }
  const res = {
    headers: {},
    writeHead(status, headers) {
      this.status = status;
      Object.assign(this.headers, headers);
    },
    end(body) {
      this.body = body;
    },
  };
  await metricsRoute({ render: async () => { throw new Error('secret detail'); } })({}, res);
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(res.body), { error: 'internal_error', message: 'RPA Control could not answer this request.' });
});

test('a scrape flood is one read-only transaction per cacheMs, with a statement timeout set in it', async () => {
  const pool = fakePool();
  const metrics = createMetrics({ pool, cacheMs: 60_000, timeoutMs: 3000 });
  await Promise.all(Array.from({ length: 10 }, () => metrics.render()));
  assert.equal(pool.connects, 1);
  assert.equal(pool.statements[0], 'BEGIN READ ONLY');
  assert.equal(pool.statements[1], 'SET LOCAL statement_timeout = 3000');
  assert.equal(pool.statements.at(-1), 'COMMIT');
  assert.deepEqual(pool.releases, [false], 'a good connection goes back to the pool');
});

test('metrics carry no secret and no name of one: tokens, keys, hashes, machine names, payloads', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const sha = (s) => createHash('sha256').update(s).digest('hex');
    const token = 'rpa_et_' + 'T'.repeat(43);
    const clientKey = 'rpa_ck_' + 'K'.repeat(43);
    const marker = 'MARKER-should-never-appear';
    const t = await pool.query(
      `INSERT INTO tokens (hash, pool, uses_left, expires_at, created_by) VALUES ($1, $2, 1, now() + interval '1 hour', $3) RETURNING id`,
      [sha(token), `pool-${marker}`, `admin-${marker}`],
    );
    await pool.query(`INSERT INTO machines (name, pool, public_key, status, enrolled_by_token) VALUES ($1, $2, $3, 'active', $4), ($5, $2, $3 || '-2', 'pending', NULL)`, [
      `machine-${marker}`,
      `pool-${marker}`,
      `key-${marker}`,
      t.rows[0].id,
      `machine2-${marker}`,
    ]);
    await pool.query(`INSERT INTO client_keys (hash, name, pools, queues, created_by) VALUES ($1, $2, ARRAY[$3::text], ARRAY['invoices'], $4)`, [
      sha(clientKey),
      `key-name-${marker}`,
      `pool-${marker}`,
      `admin-${marker}`,
    ]);
    await pool.query(`INSERT INTO queues (name) VALUES ('invoices'), ('empty')`);
    await pool.query(`INSERT INTO items (queue, reference, payload) VALUES ('invoices', $1, $2), ('invoices', NULL, '{}')`, [`ref-${marker}`, JSON.stringify({ secret: marker, token })]);
    await pool.query(`INSERT INTO audit_outbox (source, source_instance, source_seq, event, created_at) VALUES ($1, gen_random_uuid(), 0, $2, now() - interval '90 seconds')`, [
      `source-${marker}`,
      JSON.stringify({ type: 'bot.run', note: marker }),
    ]);

    const metrics = createMetrics({ pool, cacheMs: 0 });
    const text = await metrics.render();
    const s = parse(text);
    for (const needle of [marker, token, clientKey, sha(token), sha(clientKey), 'rpa_et_', 'rpa_ck_', 'pool-', 'machine-', 'admin-']) {
      assert.ok(!text.includes(needle), `no ${needle} in the metrics`);
    }
    // The only label names are status and queue; the only queue names are the queues'.
    for (const { labels } of s) {
      for (const pair of labels === '' ? [] : labels.split(/,(?=[a-z]+=)/)) assert.match(pair, /^(status|queue)="[a-z_]+"$/);
    }
    assert.equal(value(s, 'rpa_control_database_up'), 1);
    assert.equal(value(s, 'rpa_control_machines', 'status="active"'), 1);
    assert.equal(value(s, 'rpa_control_machines', 'status="pending"'), 1);
    assert.equal(value(s, 'rpa_control_queue_items', 'queue="invoices",status="new"'), 2);
    assert.equal(value(s, 'rpa_control_queue_items', 'queue="empty",status="new"'), 0, 'a queue with no items shows 0');
    assert.equal(value(s, 'rpa_control_audit_outbox_pending'), 1);
    assert.ok(value(s, 'rpa_control_audit_outbox_lag_seconds') >= 89, 'lag is the age of the oldest undelivered event');
  });
});
