// /metrics: Prometheus text from fixed names, counts only. RPA Control's series and, with the feeds option (RPA Queue),
// the work queues' (queue items and what queues feed). The text-format tests use a stand-in pool, the timeout test
// the stand-in Postgres server of pg-stub.js; the tests that seed secrets into every table and that read the plans of
// the outbox's queries need Postgres: they are skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set,
// and run in CI's control-db job (Postgres 16 and 17, direct and through PgBouncer), where RPA_CONTROL_REQUIRE_DB=1
// makes a missing database a failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { auditStatus } from '../src/audit.mjs';
import { migrate } from '../src/db.mjs';
import { createMetrics, METRIC_NAMES, metricName, metricNames, metricsRoute, OLDEST_READY_SQL } from '../src/metrics.mjs';
import { ROLES } from '../src/role.mjs';
import { createControl, createPool } from '../src/server.mjs';
import { dbSkip, makeQueues, withDatabase } from './helpers.js';
import { startPgStub } from './pg-stub.js';
import { get, getMetrics, LOOPBACK, memoryLog, METRICS_TOKEN_PATH, TEST_METRICS_TOKEN, testConfig, testFiles, withToken } from './service-helpers.js';
import { loadConfig } from '../src/config.mjs';

/**
 * A stand-in pool whose clients answer the statistics transaction by the table each query reads. Records the
 * statements and how each client was released (true: destroyed).
 */
function fakePool({ fail = false, queues = [], feeds = [], machines = [], oldest = [], outbox = { pending: 0, abandoned: 0, lag: null } } = {}) {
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
          if (/FROM queue_targets/.test(text)) return { rows: feeds };
          if (/ready_at/.test(text)) return { rows: oldest };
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
function parse(text, names = METRIC_NAMES) {
  assert.ok(text.endsWith('\n'));
  const samples = [];
  for (const line of text.trimEnd().split('\n')) {
    if (line.startsWith('#')) {
      const m = /^# (HELP|TYPE) ([a-z_]+) (.+)$/.exec(line);
      assert.ok(m, `comment line ${line}`);
      assert.ok(names.includes(m[2]), `known name in ${line}`);
      if (m[1] === 'TYPE') assert.equal(m[3], m[2].endsWith('_total') ? 'counter' : 'gauge', line);
      continue;
    }
    const m = /^([a-z_]+)(?:\{(.*)\})? (-?[0-9.e+]+)$/.exec(line);
    assert.ok(m, `sample line ${line}`);
    assert.ok(names.includes(m[1]), `known name ${m[1]}`);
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
  assert.equal(s.filter((x) => x.name === 'rpa_control_runs_waiting').length, 0, 'no pool, no sample');
  assert.equal(value(s, 'rpa_control_leader'), 0);
  assert.equal(value(s, 'rpa_control_data_channel_open_timeouts_total'), 0);
  metrics.provide({ machinesConnected: () => 3, channelsOpen: () => 2, runsWaiting: () => [{ poolKey: 'a', name: 'A', runsWaiting: 5 }], leader: () => true, openTimeouts: () => 7 });
  s = parse(await metrics.render());
  assert.equal(value(s, 'rpa_control_machines_connected'), 3);
  assert.equal(value(s, 'rpa_control_channels_open'), 2);
  assert.equal(value(s, 'rpa_control_runs_waiting', 'pool="A"'), 5, 'a pool only the line knows is shown by its live name');
  assert.equal(value(s, 'rpa_control_leader'), 1);
  assert.equal(value(s, 'rpa_control_data_channel_open_timeouts_total'), 7, 'a counter');
  assert.throws(() => metrics.provide({ clientKeys: () => 1 }), /not a metric source/);
  metrics.provide({ runsWaiting: () => 'x' });
  s = parse(await metrics.render());
  assert.equal(s.filter((x) => x.name === 'rpa_control_runs_waiting').length, 0, 'a source that gives no rows shows none');
  metrics.provide({ runsWaiting: () => { throw new Error('boom'); } });
  s = parse(await metrics.render());
  assert.equal(s.filter((x) => x.name === 'rpa_control_runs_waiting').length, 0, 'a source that throws does not break the scrape');
  metrics.provide({ channelsOpen: () => { throw new Error('boom'); } });
  s = parse(await metrics.render());
  assert.equal(value(s, 'rpa_control_channels_open'), 0, 'a source that throws counts 0 and does not break the scrape');
});

test('the database numbers: machines by status and the outbox in RPA Control; queue items by queue and status in RPA Queue', async () => {
  const queues = [
    { queue: 'invoices', status: 'new', n: '7' },
    { queue: 'invoices', status: 'in_progress', n: '2' },
    { queue: 'odd "name"\\\nx', status: 'review', n: '1' },
  ];
  const pool = fakePool({
    machines: [{ pool: 'finance', key: 'finance', status: 'active', n: '4' }, { pool: 'finance', key: 'finance', status: 'pending', n: '1' }],
    queues,
    outbox: { pending: '12', abandoned: '1', lag: '42.5' },
  });
  const metrics = createMetrics({ pool, cacheMs: 0 });
  const s = parse(await metrics.render());
  assert.equal(value(s, 'rpa_control_database_up'), 1);
  assert.equal(value(s, 'rpa_control_machines', 'pool="finance",status="active"'), 4);
  assert.equal(value(s, 'rpa_control_machines', 'pool="finance",status="pending"'), 1);
  assert.equal(value(s, 'rpa_control_machines', 'pool="finance",status="revoked"'), 0, 'every status, also when 0');
  assert.equal(value(s, 'rpa_control_machines', 'pool="finance",status="released"'), 0);
  assert.equal(value(s, 'rpa_control_audit_outbox_pending'), 12);
  assert.equal(value(s, 'rpa_control_audit_outbox_abandoned'), 1);
  assert.equal(value(s, 'rpa_control_audit_outbox_lag_seconds'), 42.5);
  // RPA Queue's work queues: their items by queue and status.
  const q = parse(await createMetrics({ pool: fakePool({ queues }), cacheMs: 0, machines: false, feeds: true, prefix: ROLES.queue.metricsPrefix }).render(), metricNames('rpa_queue_'));
  assert.equal(value(q, 'rpa_queue_items', 'queue="invoices",status="new"'), 7);
  assert.equal(value(q, 'rpa_queue_items', 'queue="invoices",status="in_progress"'), 2);
  assert.equal(value(q, 'rpa_queue_items', 'queue="odd \\"name\\"\\\\\\nx",status="review"'), 1, 'label values escaped');
});

test('RPA Control: the work queues\' series are absent, not 0, and neither the queues nor what they feed is read', async () => {
  const pool = fakePool({ queues: [{ queue: 'invoices', status: 'new', n: '7' }], feeds: [{ name: 'browser', run_limit: 4, in_progress: '1', ready: '2' }] });
  const text = await createMetrics({ pool, cacheMs: 0, machines: ROLES.control.machines, feeds: ROLES.control.workQueues, prefix: ROLES.control.metricsPrefix }).render();
  const s = parse(text, metricNames('rpa_control_'));
  assert.equal(value(s, 'rpa_control_database_up'), 1);
  for (const name of ['rpa_control_queue_items', 'rpa_control_items', 'rpa_control_feeds_limit', 'rpa_control_feeds_in_progress', 'rpa_control_feeds_demand', 'rpa_control_feeds_may_run', 'rpa_control_feeds_read_up']) {
    assert.equal(s.filter((x) => x.name === name).length, 0, `${name}: no sample`);
    assert.doesNotMatch(text, new RegExp(`^# (?:HELP|TYPE) ${name} `, 'm'), `${name}: no HELP or TYPE line`);
  }
  assert.doesNotMatch(text, /invoices|browser|queue=|feeds=/, 'no queue and nothing a queue feeds');
  assert.equal(pool.statements.filter((t) => /\bqueues\b|queue_targets|\bitems\b/.test(t)).length, 0, 'no read of the queues, their items or what they feed');
  // Its names hold no series of the work queues either.
  assert.ok(metricNames(ROLES.control.metricsPrefix).every((n) => !/queue|items|feeds/.test(n)), metricNames(ROLES.control.metricsPrefix).join(' '));
});

test('RPA Queue: rpa_queue_oldest_ready_seconds has one sample per queue, 0 for a queue with none; RPA Control has none and reads none', async () => {
  const oldest = [{ queue: 'empty', seconds: '0' }, { queue: 'invoices', seconds: '95' }];
  const pool = fakePool({ oldest });
  const text = await createMetrics({ pool, cacheMs: 0, machines: false, feeds: true, prefix: ROLES.queue.metricsPrefix }).render();
  const s = parse(text, metricNames('rpa_queue_'));
  assert.equal(value(s, 'rpa_queue_oldest_ready_seconds', 'queue="invoices"'), 95);
  assert.equal(value(s, 'rpa_queue_oldest_ready_seconds', 'queue="empty"'), 0, 'a sample of 0, not an absent series');
  assert.match(text, /^# TYPE rpa_queue_oldest_ready_seconds gauge$/m);
  assert.match(text, /^# HELP rpa_queue_oldest_ready_seconds How long the oldest work queue item that can be handed out now has been able to be handed out, by queue \(0 for a queue with none\)\.$/m);
  assert.deepEqual(pool.statements.filter((t) => /ready_at/.test(t)), [OLDEST_READY_SQL], 'one read, in the scrape\'s read-only transaction');
  assert.ok(pool.statements.indexOf(OLDEST_READY_SQL) > pool.statements.indexOf('BEGIN READ ONLY'));
  assert.ok(metricNames('rpa_queue_').includes('rpa_queue_oldest_ready_seconds'));
  // The read: new items only, the first by ready_at of each queue, every queue with a row.
  assert.match(OLDEST_READY_SQL, /FROM queues q\s+LEFT JOIN LATERAL \(SELECT i\.ready_at FROM items i WHERE i\.queue = q\.name AND i\.status = 'new' ORDER BY i\.ready_at LIMIT 1\) o ON true/);
  // RPA Control: no such series, and no read of it.
  const control = fakePool({ oldest });
  const c = await createMetrics({ pool: control, cacheMs: 0, machines: ROLES.control.machines, feeds: ROLES.control.workQueues, prefix: ROLES.control.metricsPrefix }).render();
  assert.doesNotMatch(c, /oldest_ready/);
  assert.equal(control.statements.filter((t) => /ready_at/.test(t)).length, 0);
  assert.ok(!metricNames(ROLES.control.metricsPrefix).some((n) => /oldest_ready/.test(n)));
});

test('without an audit address nothing waits for delivery: pending and lag are 0 and not read, abandoned events are counted', async () => {
  const outbox = { pending: '12', abandoned: '3', lag: '42.5' };
  const reads = (pool) => pool.statements.filter((text) => /\baudit_outbox\b/.test(text));
  const off = fakePool({ outbox });
  let s = parse(await createMetrics({ pool: off, cacheMs: 0, audit: { endpoint: undefined, retentionDays: 30 } }).render());
  assert.equal(value(s, 'rpa_control_audit_outbox_pending'), 0);
  assert.equal(value(s, 'rpa_control_audit_outbox_lag_seconds'), 0, 'an alert on the lag does not fire for an install that delivers nowhere');
  assert.equal(value(s, 'rpa_control_audit_outbox_abandoned'), 3);
  assert.equal(reads(off).length, 1, 'one read of the outbox');
  assert.match(reads(off)[0], /WHERE abandoned_at IS NOT NULL$/);
  // With an address: the three are read.
  const on = fakePool({ outbox });
  s = parse(await createMetrics({ pool: on, cacheMs: 0, audit: { endpoint: { host: 'siem.example.com' }, retentionDays: 30 } }).render());
  assert.equal(value(s, 'rpa_control_audit_outbox_pending'), 12);
  assert.equal(value(s, 'rpa_control_audit_outbox_lag_seconds'), 42.5);
  assert.equal(value(s, 'rpa_control_audit_outbox_abandoned'), 3);
  assert.equal(reads(on).length, 3);
  // The help texts say so.
  const text = await createMetrics({ pool: fakePool(), cacheMs: 0 }).render();
  assert.match(text, /^# HELP rpa_control_audit_outbox_pending .*0 when no audit address is set/m);
  assert.match(text, /^# HELP rpa_control_audit_outbox_lag_seconds .*0 when none waits, or when no audit address is set/m);
});

test('RPA Queue: rpa_queue_ names, and the machine side\'s series are absent, not 0, and the machines table is not read', async () => {
  const pool = fakePool({ machines: [{ status: 'active', n: '4' }], queues: [{ queue: 'invoices', status: 'new', n: '7' }] });
  const metrics = createMetrics({ pool, cacheMs: 0, machines: ROLES.queue.machines, feeds: ROLES.queue.workQueues, prefix: ROLES.queue.metricsPrefix });
  metrics.provide({ leader: () => true, auditDelivered: () => 2 });
  const text = await metrics.render();
  const s = parse(text, metricNames('rpa_queue_'));
  for (const part of ['machines_connected', 'channels_open', 'runs_waiting', 'data_channel_open_timeouts_total', 'machines']) {
    for (const name of [`rpa_queue_${part}`, `rpa_control_${part}`]) {
      assert.equal(s.filter((x) => x.name === name).length, 0, `${name}: no sample`);
      assert.doesNotMatch(text, new RegExp(`^# (?:HELP|TYPE) ${name} `, 'm'), `${name}: no HELP or TYPE line`);
    }
  }
  assert.doesNotMatch(text, /rpa_control_/, 'no name of RPA Control');
  assert.equal(pool.statements.filter((t) => /FROM machines/.test(t)).length, 0, 'no read of the machines table');
  assert.equal(value(s, 'rpa_queue_database_up'), 1);
  assert.equal(value(s, 'rpa_queue_leader'), 1);
  assert.equal(value(s, 'rpa_queue_audit_delivered_total'), 2);
  assert.equal(value(s, 'rpa_queue_items', 'queue="invoices",status="new"'), 7, 'queue_items without the word twice');
  assert.equal(value(s, 'rpa_queue_audit_outbox_abandoned'), 0);
  assert.match(text, /^# TYPE rpa_queue_audit_delivered_total counter$/m);
  assert.match(text, /^# HELP rpa_queue_service_connections Connections open on the service listener of this replica \(RPA_QUEUE_SERVICE_MAX_CONNECTIONS holds at most\)\.$/m);
  // A source given anyway changes nothing.
  metrics.provide({ machinesConnected: () => 3, runsWaiting: () => 5 });
  const again = parse(await metrics.render(), metricNames('rpa_queue_'));
  assert.equal(again.filter((x) => x.name === 'rpa_queue_machines_connected' || x.name === 'rpa_queue_runs_waiting').length, 0);
  // RPA Control, the default in a checkout, has them, and no queue items.
  const control = fakePool({ queues: [{ queue: 'invoices', status: 'new', n: '7' }] });
  const on = parse(await createMetrics({ pool: control, cacheMs: 0 }).render());
  assert.equal(on.filter((x) => x.name === 'rpa_control_runs_waiting' || x.name === 'rpa_control_machines').length, 0, 'no pool, no sample');
  assert.equal(on.filter((x) => x.name === 'rpa_control_queue_items').length, 0);
  assert.equal(control.statements.filter((t) => /FROM queues/.test(t)).length, 0, 'no read of the queues');
});

test('metric names: the prefix and the part, the prefix\'s own word not repeated; this image\'s names are RPA Control\'s', () => {
  assert.equal(metricName('rpa_queue_', 'queue_items'), 'rpa_queue_items');
  assert.equal(metricName('rpa_control_', 'queue_items'), 'rpa_control_queue_items');
  assert.equal(metricName('rpa_queue_', 'leader'), 'rpa_queue_leader');
  assert.equal(metricName('rpa_control_', 'leader'), 'rpa_control_leader');
  assert.equal(metricName('rpa_queue_', 'audit_outbox_pending'), 'rpa_queue_audit_outbox_pending');
  assert.deepEqual(METRIC_NAMES, metricNames(ROLES.control.metricsPrefix), 'a checkout has no role file, so it is RPA Control');
  const queue = metricNames(ROLES.queue.metricsPrefix);
  assert.equal(new Set(queue).size, queue.length, 'no two series share a name');
  assert.ok(queue.every((n) => /^rpa_queue_[a-z_]+$/.test(n)), queue.join(' '));
  assert.ok(queue.includes('rpa_queue_items') && queue.includes('rpa_queue_leader'));
  // RPA Control has no work queues: no queue items and no feeds series among its names.
  const control = metricNames(ROLES.control.metricsPrefix);
  assert.ok(!control.includes('rpa_control_queue_items') && control.includes('rpa_control_machines'), control.join(' '));
  assert.ok(control.every((n) => !/_feeds_/.test(n)), control.join(' '));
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
    const r = await getMetrics(control.address('admin'));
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
  await metricsRoute({ render: async () => { throw new Error('secret detail'); } }, () => true)({}, res);
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(res.body), { error: 'internal_error', message: 'RPA Control could not answer this request.' });
});

test('GET /metrics of the service: with no audit address the pending and lag gauges are 0 and not read; with one they are read', async () => {
  const outbox = { pending: '12', abandoned: '3', lag: '42.5' };
  const audited = { RPA_CONTROL_AUDIT_URL: 'https://siem.example.com/collector', RPA_CONTROL_AUDIT_HMAC_KEY_FILE: '/run/secrets/audit-hmac' };
  for (const [env, pending, lag, outboxReads] of [
    [{}, 0, 0, 1],
    [audited, 12, 42.5, 3],
  ]) {
    const { log } = memoryLog();
    const pool = fakePool({ outbox });
    // deliverAudit: false, so no delivery starts and the only reads of the outbox are the scrape's.
    const control = createControl({ config: testConfig(env), pool, log, deliverAudit: false });
    assert.equal(control.config.audit.endpoint === undefined, env !== audited);
    await control.listen(LOOPBACK);
    try {
      const r = await getMetrics(control.address('admin'));
      assert.equal(r.status, 200);
      const s = parse(r.body);
      assert.equal(value(s, 'rpa_control_database_up'), 1);
      assert.equal(value(s, 'rpa_control_audit_outbox_pending'), pending);
      assert.equal(value(s, 'rpa_control_audit_outbox_lag_seconds'), lag);
      assert.equal(value(s, 'rpa_control_audit_outbox_abandoned'), 3);
      const reads = pool.statements.filter((text) => /\baudit_outbox\b/.test(text));
      assert.equal(reads.length, outboxReads, `reads of the outbox: ${reads.join(' | ')}`);
      if (outboxReads === 1) assert.match(reads[0], /WHERE abandoned_at IS NOT NULL$/);
    } finally {
      await control.close(100);
    }
  }
});

test('GET /metrics of the service: rpa_control_service_connections is the service listener\'s open connections; a count that cannot be read leaves its sample out', async () => {
  const { log } = memoryLog();
  const control = createControl({ config: testConfig(), pool: fakePool(), log, deliverAudit: false });
  await control.listen(LOOPBACK);
  const { hostname, port } = new URL(control.address('service'));
  const held = [];
  try {
    // Two connections that send nothing: open until the request head's limit (10 s), longer than this test.
    for (let i = 0; i < 2; i++) {
      held.push(await new Promise((resolve, reject) => {
        const socket = connect(Number(port), hostname, () => resolve(socket));
        socket.on('error', reject);
      }));
    }
    // The listener counts each once it has accepted it.
    const end = performance.now() + 3000;
    while ((await control.service.connections()) < 2) {
      assert.ok(performance.now() < end, 'the listener counts the two connections');
      await new Promise((r) => setTimeout(r, 5));
    }
    const r = await getMetrics(control.address('admin'));
    assert.equal(r.status, 200);
    const shown = value(parse(r.body), 'rpa_control_service_connections');
    assert.ok(shown >= 2, `at least the two held connections: ${shown}`);
    // Nothing else reaches the service listener here (the scrape is on the admin listener): the count is the same.
    assert.equal(shown, await control.service.connections());
  } finally {
    for (const s of held) s.destroy();
    await control.close(100);
  }

  const metrics = createMetrics({ pool: fakePool(), cacheMs: 0 });
  assert.equal(value(parse(await metrics.render()), 'rpa_control_service_connections'), 0, 'until a listener provides it, 0');
  metrics.provide({ serviceConnections: async () => 7 });
  assert.equal(value(parse(await metrics.render()), 'rpa_control_service_connections'), 7, 'a count read at the scrape');
  for (const unread of [async () => undefined, async () => { throw new Error('boom'); }, () => -1]) {
    metrics.provide({ serviceConnections: unread });
    const text = await metrics.render();
    assert.equal(value(parse(text), 'rpa_control_service_connections'), undefined, 'no sample rather than a wrong number');
    assert.match(text, /^# HELP rpa_control_service_connections Connections open on the service listener of this replica \(RPA_CONTROL_SERVICE_MAX_CONNECTIONS holds at most\)\.$/m);
    assert.equal(value(parse(text), 'rpa_control_machines_connected'), 0, 'the other numbers are still shown');
  }
});

test('runs waiting and machines by pool: a pool with nothing waiting is 0, one spelling per pool, labels escaped', async () => {
  const pool = fakePool({
    machines: [
      { pool: 'a', key: 'a', status: 'active', n: '2' },
      { pool: 'a', key: 'a', status: 'pending', n: '1' },
      { pool: 'b', key: 'b', status: 'revoked', n: '1' },
      // A name the format of the names would not allow, to see the escaping of a pool label (the stored name of an
      // enrolled pool is a name of A-Z a-z 0-9 . _ -, so this only reaches the metrics by the database).
      { pool: 'odd "name"\\\nx', key: 'odd "name"\\\nx', status: 'active', n: '1' },
    ],
  });
  const metrics = createMetrics({ pool, cacheMs: 0 });
  // The line's rows, as the leader reads them: a is held as a machine of it enrolled (A), and its waiters are counted once.
  metrics.provide({
    runsWaiting: () => [
      { poolKey: 'a', name: 'A', online: 2, free: 0, runsWaiting: 3 },
      { poolKey: 'odd "name"\\\nx', name: 'odd "name"\\\nx', online: 1, free: 1, runsWaiting: 0 },
    ],
  });
  const text = await metrics.render();
  const s = parse(text);
  assert.equal(value(s, 'rpa_control_runs_waiting', 'pool="a"'), 3, 'the stored spelling, not the live one');
  assert.equal(value(s, 'rpa_control_runs_waiting', 'pool="b"'), 0, 'a pool with machines and nothing waiting shows 0');
  assert.equal(s.filter((x) => x.name === 'rpa_control_runs_waiting').length, 3, 'one sample per pool, no second one for A');
  assert.equal(value(s, 'rpa_control_machines', 'pool="a",status="active"'), 2);
  assert.equal(value(s, 'rpa_control_machines', 'pool="a",status="pending"'), 1);
  assert.equal(value(s, 'rpa_control_machines', 'pool="b",status="revoked"'), 1);
  assert.equal(value(s, 'rpa_control_machines', 'pool="b",status="active"'), 0, 'every status of every pool, also when 0');
  assert.equal(s.filter((x) => x.name === 'rpa_control_machines').length, 12, 'three pools of four statuses');
  assert.ok(text.includes('rpa_control_runs_waiting{pool="odd \\"name\\"\\\\\\nx"} 0'), text);
  assert.ok(text.includes('rpa_control_machines{pool="odd \\"name\\"\\\\\\nx",status="active"} 1'), text);
  assert.ok(text.split('\n').every((l) => l === '' || /^(# (HELP|TYPE) |rpa_control_[a-z_]+(\{.*\})? -?[0-9.e+]+$)/.test(l)), 'a line feed in a name never splits a line');
});

test('when the database cannot be read the pools of the last good read stay, with the line\'s numbers', async () => {
  const good = fakePool({ machines: [{ pool: 'Finance', key: 'finance', status: 'active', n: '1' }] });
  const sick = fakePool({ fail: true });
  let broken = false;
  const metrics = createMetrics({ pool: { connect: () => (broken ? sick.connect() : good.connect()) }, cacheMs: 0 });
  metrics.provide({ runsWaiting: () => [{ poolKey: 'finance', name: 'finance', runsWaiting: 2 }] });
  assert.equal(value(parse(await metrics.render()), 'rpa_control_runs_waiting', 'pool="Finance"'), 2);
  broken = true;
  const after = parse(await metrics.render());
  assert.equal(value(after, 'rpa_control_database_up'), 0);
  assert.equal(value(after, 'rpa_control_runs_waiting', 'pool="Finance"'), 2, 'the spelling of the last good read');
  assert.equal(after.filter((x) => x.name === 'rpa_control_machines').length, 0);
});

test('machines by pool read from PostgreSQL: pools that differ in ASCII case are one pool, shown by one spelling', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await pool.query(
      `INSERT INTO machines (name, pool, public_key, status) VALUES
         ('m1', 'Finance', 'k1', 'active'), ('m2', 'finance', 'k2', 'revoked'), ('m3', 'FINANCE', 'k3', 'active'), ('m4', 'hr', 'k4', 'pending')`,
    );
    const s = parse(await createMetrics({ pool, cacheMs: 0 }).render());
    const machines = s.filter((x) => x.name === 'rpa_control_machines');
    const finance = [...new Set(machines.filter((x) => /^pool="f/i.test(x.labels)).map((x) => x.labels.split(',')[0]))];
    assert.equal(finance.length, 1, `one spelling for Finance, finance and FINANCE: ${finance.join(' ')}`);
    assert.equal(value(s, 'rpa_control_machines', `${finance[0]},status="active"`), 2);
    assert.equal(value(s, 'rpa_control_machines', `${finance[0]},status="revoked"`), 1);
    assert.equal(value(s, 'rpa_control_machines', 'pool="hr",status="pending"'), 1);
    assert.equal(s.filter((x) => x.name === 'rpa_control_runs_waiting').length, 2, 'a pool with machines and nothing waiting is 0');
    assert.ok(s.filter((x) => x.name === 'rpa_control_runs_waiting').every((x) => x.value === 0));
  });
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
      'finance',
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
    await makeQueues(pool, ['invoices', 'empty']);
    await pool.query(`INSERT INTO items (queue, reference, payload) VALUES ('invoices', $1, $2), ('invoices', NULL, '{}')`, [`ref-${marker}`, JSON.stringify({ secret: marker, token })]);
    await pool.query(`INSERT INTO audit_outbox (source, source_instance, source_seq, event, created_at) VALUES ($1, gen_random_uuid(), 0, $2, now() - interval '90 seconds')`, [
      `source-${marker}`,
      JSON.stringify({ type: 'bot.run', note: marker }),
    ]);

    // RPA Control's scrape (the machines) and RPA Queue's (the work queues and what they feed), on the same rows.
    const text = await createMetrics({ pool, cacheMs: 0 }).render();
    const queueText = await createMetrics({ pool, cacheMs: 0, machines: false, feeds: true, prefix: ROLES.queue.metricsPrefix }).render();
    const s = parse(text);
    const q = parse(queueText, metricNames('rpa_queue_'));
    for (const needle of [marker, token, clientKey, sha(token), sha(clientKey), 'rpa_et_', 'rpa_ck_', 'pool-', 'machine-', 'admin-']) {
      assert.ok(!text.includes(needle), `no ${needle} in the metrics`);
      assert.ok(!queueText.includes(needle), `no ${needle} in RPA Queue's metrics`);
    }
    // The only label names are pool, status, queue and feeds; the only queue names are the queues', the only feeds browser.
    for (const { labels } of [...s, ...q]) {
      for (const pair of labels === '' ? [] : labels.split(/,(?=[a-z]+=)/)) assert.match(pair, /^(status|queue|feeds|pool)="[a-z_]+"$/);
    }
    assert.equal(value(s, 'rpa_control_database_up'), 1);
    assert.equal(value(s, 'rpa_control_machines', 'pool="finance",status="active"'), 1);
    assert.equal(value(s, 'rpa_control_machines', 'pool="finance",status="pending"'), 1);
    assert.equal(s.filter((x) => x.name === 'rpa_control_queue_items').length, 0, 'RPA Control shows no queue');
    assert.equal(value(q, 'rpa_queue_items', 'queue="invoices",status="new"'), 2);
    assert.equal(value(q, 'rpa_queue_items', 'queue="empty",status="new"'), 0, 'a queue with no items shows 0');
    assert.equal(value(q, 'rpa_queue_feeds_demand', 'feeds="browser"'), 2);
    assert.equal(value(s, 'rpa_control_audit_outbox_pending'), 1);
    assert.ok(value(s, 'rpa_control_audit_outbox_lag_seconds') >= 89, 'lag is the age of the oldest undelivered event');
  });
});

/** Every node of an EXPLAIN (FORMAT JSON) plan, its subplans included. */
function planNodes(node) {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

/** The plan the database makes for a statement now, as its nodes. */
async function plan(pool, text, values) {
  const { rows } = await pool.query(`EXPLAIN (FORMAT JSON) ${text}`, values);
  const raw = rows[0]['QUERY PLAN'];
  return planNodes((typeof raw === 'string' ? JSON.parse(raw) : raw)[0].Plan);
}

/** A plan in one line, for the test's log: each node's type and the index or table it reads. */
const planLine = (nodes) => nodes.map((n) => [n['Node Type'], n['Index Name'] ?? n['Relation Name']].filter(Boolean).join(' ')).join(' > ');

/** The partial indexes on the events waiting for delivery (0001, 0005, 0010), and the one on abandoned events (0012). */
const OUTBOX_INDEXES = new Set(['audit_outbox_pending_idx', 'audit_outbox_undelivered_seq_idx', 'audit_outbox_undelivered_source_idx', 'audit_outbox_abandoned_idx']);

test('the outbox numbers of a scrape and of control audit are read through partial indexes, never the whole outbox', { skip: dbSkip, timeout: 120_000 }, async (t) => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    // An outbox that has delivered for a while: many delivered events of about 800 bytes, few waiting, few abandoned.
    const fill = (n, outcome) => pool.query(
      `INSERT INTO audit_outbox (source, source_instance, source_seq, event, delivered_at, abandoned_at)
       SELECT 'rpa-control', $2::uuid, g, jsonb_build_object('event', 'bot.run', 'id', gen_random_uuid()::text, 'pad', repeat('x', 800)),
              CASE WHEN $3::text = 'delivered' THEN now() END, CASE WHEN $3::text = 'abandoned' THEN now() END
         FROM generate_series(0, $1::int - 1) AS g`,
      [n, randomUUID(), outcome],
    );
    await fill(40_000, 'delivered');
    await fill(200, 'waiting');
    await fill(200, 'abandoned');
    await pool.query('ANALYZE audit_outbox');

    // The statements a scrape runs, as it runs them.
    const seen = [];
    const recording = {
      async connect() {
        const client = await pool.connect();
        return {
          query: (q) => {
            seen.push(q.text);
            return client.query(q);
          },
          release: (destroy) => client.release(destroy),
        };
      },
    };
    const delivering = { endpoint: { host: 'siem.example.com' }, retentionDays: 30 };
    const s = parse(await createMetrics({ pool: recording, cacheMs: 0, audit: delivering }).render());
    assert.equal(value(s, 'rpa_control_database_up'), 1);
    assert.equal(value(s, 'rpa_control_audit_outbox_pending'), 200);
    assert.equal(value(s, 'rpa_control_audit_outbox_abandoned'), 200);
    assert.ok(value(s, 'rpa_control_audit_outbox_lag_seconds') >= 0);
    const scrape = seen.filter((text) => /\baudit_outbox\b/.test(text));
    const which = (text) => (/abandoned_at IS NOT NULL/.test(text) ? 'abandoned' : /LIMIT 1/.test(text) ? 'lag' : 'pending');
    assert.deepEqual(scrape.map(which).sort(), ['abandoned', 'lag', 'pending']);
    const abandonedRead = scrape.find((text) => which(text) === 'abandoned');

    // The statements of control audit, with the id of the request's own key.use event to leave out.
    const asked = [];
    const db = {
      query: (text, values) => {
        asked.push([text, values]);
        return pool.query(text, values);
      },
    };
    const status = await auditStatus(db, delivering, { except: randomUUID() });
    assert.deepEqual([status.backlog, status.abandoned], [200, 200]);
    assert.match(status.oldestUndeliveredAt, /^\d{4}-/);
    const byHand = asked.filter(([text]) => /\baudit_outbox\b/.test(text));
    assert.equal(byHand.length, 1);

    const reads = [
      ...scrape.map((text) => [`scrape ${which(text)}`, text, []]),
      ['control audit', byHand[0][0], byHand[0][1]],
    ];
    for (const [name, text, values] of reads) {
      const nodes = await plan(pool, text, values);
      t.diagnostic(`${name}: ${planLine(nodes)}`);
      assert.deepEqual(nodes.filter((n) => /Seq Scan/.test(n['Node Type'])).map((n) => n['Relation Name']), [], `${name}: no sequential scan`);
      const indexes = nodes.map((n) => n['Index Name']).filter(Boolean);
      assert.ok(indexes.length > 0, `${name}: reads an index`);
      for (const index of indexes) assert.ok(OUTBOX_INDEXES.has(index), `${name}: ${index} holds only the rows it counts`);
    }
    assert.ok((await plan(pool, abandonedRead, [])).some((n) => n['Index Name'] === 'audit_outbox_abandoned_idx'), 'abandoned events through their own index');

    // Without an address: one read, the abandoned events; nothing waits for delivery.
    seen.length = 0;
    const off = parse(await createMetrics({ pool: recording, cacheMs: 0, audit: { endpoint: undefined, retentionDays: 30 } }).render());
    assert.deepEqual(seen.filter((text) => /\baudit_outbox\b/.test(text)), [abandonedRead]);
    assert.equal(value(off, 'rpa_control_audit_outbox_pending'), 0);
    assert.equal(value(off, 'rpa_control_audit_outbox_lag_seconds'), 0);
    assert.equal(value(off, 'rpa_control_audit_outbox_abandoned'), 200);
  });
});

test('the oldest ready item of each queue is read through items_ready_idx, one row per queue however deep the queue', { skip: dbSkip, timeout: 120_000 }, async (t) => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await makeQueues(pool, ['deep', 'later', 'empty']);
    // deep: 20,000 items ready for 1 to 20,000 seconds, every second one of them in progress; later: 5,000 deferred.
    await pool.query("INSERT INTO items (queue, ready_at) SELECT 'deep', now() - g * interval '1 second' FROM generate_series(1, 20000) g");
    await pool.query("UPDATE items SET status = 'in_progress', attempts = 1, lock_token = gen_random_uuid(), locked_until = now() + interval '1 hour', claimed_by = gen_random_uuid(), watcher = 'w1' WHERE queue = 'deep' AND id % 2 = 0");
    await pool.query("INSERT INTO items (queue, status, defer_until, ready_at) SELECT 'later', 'deferred', now() + g * interval '1 second', now() + g * interval '1 second' FROM generate_series(1, 5000) g");
    await pool.query('ANALYZE items');
    const nodes = await plan(pool, OLDEST_READY_SQL);
    t.diagnostic(planLine(nodes));
    assert.deepEqual(nodes.filter((n) => /Seq Scan/.test(n['Node Type']) && n['Relation Name'] === 'items').length, 0, `no sequential scan of items: ${planLine(nodes)}`);
    assert.ok(nodes.some((n) => n['Index Name'] === 'items_ready_idx'), `through items_ready_idx: ${planLine(nodes)}`);
    assert.ok(!nodes.some((n) => n['Node Type'] === 'Sort' && (n['Sort Key'] ?? []).some((k) => k.includes('ready_at'))), 'no sort of the items');
    const { rows } = await pool.query(OLDEST_READY_SQL);
    const by = Object.fromEntries(rows.map((r) => [r.queue, Number(r.seconds)]));
    assert.deepEqual(Object.keys(by), ['deep', 'empty', 'later']);
    assert.ok(by.deep >= 19_998 && by.deep < 20_100, `the oldest new item of deep: ${by.deep}`);
    assert.equal(by.later, 0, 'deferred items cannot be handed out yet');
    assert.equal(by.empty, 0);
  });
});

// ---- The metrics token

const OTHER_TOKEN = `rpa_mt_${'Ii'.repeat(21)}I`;

test('/metrics takes a token of METRICS_TOKEN_FILE alone: without one, with a wrong one, the health token or the admin key, it is 401 unauthorized with WWW-Authenticate: Bearer, before anything is read', async () => {
  const { log } = memoryLog();
  const pool = fakePool();
  const adminKey = `rpa_ak_${'Mz'.repeat(21)}M`;
  const files = (path) => ({ [METRICS_TOKEN_PATH]: TEST_METRICS_TOKEN, '/run/secrets/admin-key': adminKey })[path] ?? 'postgres://u@127.0.0.1:1/d';
  const config = loadConfig({
    RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url', RPA_CONTROL_METRICS_TOKEN_FILE: METRICS_TOKEN_PATH,
    RPA_CONTROL_ADMIN_KEY_FILE: '/run/secrets/admin-key', RPA_CONTROL_ADMIN_KEY_EXPIRES: '2999-01-01T00:00:00Z',
  }, { readFile: files });
  const control = createControl({ config, pool, log, deliverAudit: false });
  await control.listen(LOOPBACK);
  const base = control.address('admin');
  try {
    const refusals = [];
    for (const init of [{}, withToken(OTHER_TOKEN), withToken(control.healthToken), withToken(adminKey), { headers: { authorization: TEST_METRICS_TOKEN } }]) {
      for (const method of ['GET', 'HEAD']) {
        const r = await get(base, '/metrics', { ...init, method });
        assert.equal(r.status, 401, `${method} ${JSON.stringify(init)}`);
        assert.equal(r.headers.get('www-authenticate'), 'Bearer');
        if (method === 'GET') refusals.push(r.body);
      }
    }
    assert.equal(new Set(refusals).size, 1, 'one answer for every wrong credential');
    const body = JSON.parse(refusals[0]);
    assert.deepEqual(Object.keys(body).sort(), ['error', 'message']);
    assert.equal(body.error, 'unauthorized');
    assert.match(body.message, /^RPA Control answers \/metrics only with a metrics token/);
    assert.equal(pool.connects, 0, 'nothing read for a refused scrape');
    assert.equal((await getMetrics(base)).status, 200, 'the token opens /metrics');
    assert.equal((await get(base, '/healthz', withToken(TEST_METRICS_TOKEN))).status, 401, 'the metrics token does not open /healthz');
    assert.equal((await get(base, '/v1/admin/tokens', withToken(TEST_METRICS_TOKEN))).status, 401, 'nor the admin API');
  } finally {
    await control.close(100);
  }
});

test('/metrics without METRICS_TOKEN_FILE: every call is 401, whatever it sends', async () => {
  const { log } = memoryLog();
  const control = createControl({ config: testConfig({ RPA_CONTROL_METRICS_TOKEN_FILE: '' }), pool: fakePool(), log, deliverAudit: false });
  assert.equal(control.config.metricsToken, undefined);
  await control.listen(LOOPBACK);
  try {
    for (const token of [TEST_METRICS_TOKEN, OTHER_TOKEN, control.healthToken]) {
      const r = await getMetrics(control.address('admin'), {}, token);
      assert.equal(r.status, 401);
      assert.equal(JSON.parse(r.body).error, 'unauthorized');
    }
  } finally {
    await control.close(100);
  }
});

test('METRICS_TOKEN_FILE with two lines: both tokens open /metrics while the token is changed', async () => {
  const { log } = memoryLog();
  const files = (path) => (path === METRICS_TOKEN_PATH ? `${TEST_METRICS_TOKEN}\n${OTHER_TOKEN}\n` : testFiles('postgres://u@127.0.0.1:1/d')(path));
  const config = loadConfig({ RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url', RPA_CONTROL_METRICS_TOKEN_FILE: METRICS_TOKEN_PATH }, { readFile: files });
  assert.equal(config.metricsToken.tokens, 2);
  const control = createControl({ config, pool: fakePool(), log, deliverAudit: false });
  await control.listen(LOOPBACK);
  try {
    for (const token of [TEST_METRICS_TOKEN, OTHER_TOKEN]) assert.equal((await getMetrics(control.address('admin'), {}, token)).status, 200);
    assert.equal((await getMetrics(control.address('admin'), {}, `rpa_mt_${'ERE'.repeat(15)}`)).status, 401);
  } finally {
    await control.close(100);
  }
});
