// Lease-row leadership: two replicas in one test process, each with its own pools, on one database. One leads; a
// leader that stops renewing is taken over after the lease with epoch + 1 and one control.failover event; a leader cut
// off from Postgres fences itself at 7 s on its own clock, before the other can take over at 10 s on the database's; a
// write with an old epoch fails, also when the takeover would commit between the check and the write, and also from a
// paused process that wakes after its lease ended; a planned stop hands over at once; both replicas answer /healthz
// (with the health token); the one that does not lead answers 503 not_leader with Retry-After: 1, and an admin request
// without the admin key 401 before it would pass it on.
//
// The tests that need Postgres are skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set, and run in
// CI's control-db job (Postgres 16 and 17, direct and through PgBouncer in transaction mode, so the lease and the
// FOR KEY SHARE check are proven through a pooler too), where RPA_CONTROL_REQUIRE_DB=1 makes a missing database a
// failure. The clock a replica fences by is injected where the test needs the exact boundary; the database's clock is
// moved by moving renewed_at back, as time passing would. Two tests run on real time with shorter lease times of the
// same proportions, to show the order of the fence and the takeover end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createNetServer, connect as netConnect } from 'node:net';
import { publicKeyText, secretHash, signedText, signText } from '../protocol/messages.mjs';
import { openWebSocket, UpgradeRefusedError } from '../protocol/ws.mjs';
import { createAudit, recordEvent } from '../src/audit.mjs';
import { migrate } from '../src/db.mjs';
import { createLeader, LEASE, NotLeaderError } from '../src/leader.mjs';
import { createControl, createPool } from '../src/server.mjs';
import { createToken } from '../src/tokens.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { adminKeyEnv, fakePool, get, getHealth, getMetrics, LOOPBACK, memoryLog, TEST_ADMIN_KEY, testConfig, withToken } from './service-helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) assert.fail(`not within ${ms} ms: ${what}`);
    await sleep(20);
  }
}

/** Lease times of the same proportions as LEASE, five times shorter: for the two tests that run on real time. */
const FAST = Object.freeze({ renewMs: 600, fenceMs: 1_400, takeoverMs: 2_000, holdMs: 400 });

/** A clock a test moves by hand (milliseconds, as performance.now()). */
function manualClock() {
  const clock = { t: 1_000_000, now: () => clock.t };
  return clock;
}

// ---- without a database

test('the lease times: renew every 3 s, fence at 7 s, takeover after 10 s; a leader fences before anyone can take over', () => {
  assert.equal(LEASE.renewMs, 3_000);
  assert.equal(LEASE.fenceMs, 7_000);
  assert.equal(LEASE.takeoverMs, 10_000);
  // Two renewals are tried before the fence; the fence comes 3 s before a takeover is possible; a paused leader's open
  // transaction is ended by the database well within those 3 s.
  assert.ok(2 * LEASE.renewMs < LEASE.fenceMs);
  assert.equal(LEASE.takeoverMs - LEASE.fenceMs, 3_000);
  assert.ok(LEASE.holdMs < LEASE.takeoverMs - LEASE.fenceMs);
  for (const [k, v] of Object.entries(LEASE)) assert.equal(FAST[k] * 5, v, `FAST keeps the proportion of ${k}`);
});

/** A leader stand-in that leads while `state.leading` is true (no database). */
function standIn(pool, state) {
  return { isLeader: () => state.leading, fenced: pool, subscribe: () => () => {}, start: async () => {}, release: async () => {}, close: () => {} };
}

/** The answer of a replica that does not lead: both causes, since the log of that replica says which one it is. */
const NOT_LEADER = 'This replica of RPA Control does not lead: another replica leads, or this one cannot reach its database (its log says which); try again.';

test('a replica that does not lead answers every request but /healthz and /metrics with 503 not_leader and Retry-After: 1', async () => {
  const state = { leading: false };
  const pool = fakePool();
  const control = createControl({ config: testConfig(adminKeyEnv()), pool, log: memoryLog().log, leader: standIn(pool, state) });
  await control.listen(LOOPBACK);
  try {
    const service = control.address('service');
    const admin = control.address('admin');
    const refused = async (base, path, init) => {
      const r = await get(base, path, init);
      assert.equal(r.status, 503, `${init?.method ?? 'GET'} ${path}`);
      assert.equal(r.headers.get('retry-after'), '1', path);
      assert.equal(JSON.parse(r.body).error, 'not_leader', path);
      assert.equal(JSON.parse(r.body).message, NOT_LEADER, path);
      assert.equal(r.headers.get('cache-control'), 'no-store');
    };
    await refused(service, '/v1/enroll', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    await refused(service, '/v1/machines', { headers: { Authorization: 'Bearer rpa_ck_x' } });
    // The pools' capacity: never this replica's own empty numbers.
    await refused(service, '/v1/pools', { headers: { Authorization: 'Bearer rpa_ck_x' } });
    // The admin API with the admin key: checked here, then passed on, and no leader answers (this test has none).
    const key = withToken(TEST_ADMIN_KEY);
    await refused(admin, '/v1/admin/tokens', key);
    await refused(admin, '/v1/admin/machines/PC-01/revoke', { ...key, method: 'POST' });
    await refused(admin, '/v1/admin/pools', key);
    // Without it: the leader's 401, here, before anything is passed on.
    for (const path of ['/v1/admin/tokens', '/v1/admin/pools']) {
      const r = await get(admin, path);
      assert.equal(r.status, 401, path);
      assert.equal(JSON.parse(r.body).error, 'unauthorized');
      assert.equal(r.headers.get('www-authenticate'), 'Bearer');
    }
    for (const path of ['/v1/machine', '/v1/connect?pool=finance', '/v1/data/0123456789abcdef0123456789abcdef']) {
      const e = await openWebSocket(`${service}${path}`).then(() => assert.fail(`${path} was upgraded`), (err) => err);
      assert.ok(e instanceof UpgradeRefusedError, `${path}: ${e}`);
      assert.equal(e.status, 503, path);
      assert.equal(e.headers['retry-after'], '1', path);
      assert.equal(JSON.parse(e.body).error, 'not_leader', path);
      assert.equal(JSON.parse(e.body).message, NOT_LEADER, path);
    }
    for (const which of ['service', 'admin']) assert.equal((await getHealth(control, which)).status, 200);
    for (const base of [service, admin]) assert.equal((await get(base, '/healthz')).status, 401, 'without the token, on this replica too');
    assert.equal((await get(admin, '/metrics')).status, 401);
    const metrics = await getMetrics(admin);
    assert.equal(metrics.status, 200);
    assert.match(metrics.body, /^rpa_control_leader 0$/m);
    // A path neither listener has is still 404, and a wrong method 405: leadership is checked for real routes only.
    assert.equal((await get(service, '/nothing')).status, 404);
    assert.equal((await get(service, '/v1/enroll')).status, 405);

    state.leading = true;
    assert.equal((await get(service, '/v1/machines')).status, 401, 'the leader serves (no key: 401)');
    assert.equal((await get(service, '/v1/pools')).status, 401, 'the leader serves the pools too (no key: 401)');
    assert.match((await getMetrics(admin)).body, /^rpa_control_leader 1$/m);
  } finally {
    await control.close(0);
  }
});

test('the docs: the README has a Two replicas section with the lease times, and the audit page has control.failover', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const start = readme.indexOf('\n### Two replicas\n');
  assert.ok(start >= 0, 'a Two replicas section');
  const section = readme.slice(start, readme.indexOf('\n## ', start + 1));
  for (const words of [/3 s/, /7 s/, /10 s/, /`rpa_control_leader`/, /`control\.failover`/, /503/, /`not_leader`/, /1012/]) assert.match(section, words);
  const page = readFileSync(new URL('../../../docs/reference/audit-events.md', import.meta.url), 'utf8');
  assert.match(page, /^\| `control\.failover` \|/m);
});

/**
 * A lease connection with no database: a free lease to take, and renewals that answer, or (failNext) time out after
 * their time limit on the manual clock.
 */
function leaseStub(clock) {
  const stub = { renewals: [], failNext: 0 };
  const answer = (q) => {
    const text = typeof q === 'string' ? q : q.text;
    if (text.includes('wait_ms')) return { rows: [{ epoch: '0', holder: null, wait_ms: 0 }] };
    if (text.includes('FOR UPDATE')) return { rows: [{ epoch: '0', holder: null }] };
    if (text.includes('SET epoch')) return { rows: [{ epoch: '1' }] };
    if (text.includes('INSERT INTO audit_outbox')) return { rows: [{ source_seq: '0' }] };
    return { rows: [], rowCount: 0 };
  };
  stub.query = async (q) => {
    if (!(q?.text ?? '').includes('SET renewed_at')) return answer(q);
    stub.renewals.push({ at: clock.t, timeout: q.query_timeout });
    if (stub.failNext > 0) {
      stub.failNext -= 1;
      clock.t += q.query_timeout;
      throw new Error('Query read timeout');
    }
    return { rows: [], rowCount: 1 };
  };
  stub.connect = async () => ({ query: async (q) => answer(q), release: () => {} });
  return stub;
}

test('a renewal that times out is tried again after a third of the renewal time, so the leader still leads', async () => {
  const clock = manualClock();
  const stub = leaseStub(clock);
  const mem = memoryLog();
  const leader = createLeader({ pool: stub, leasePool: stub, log: mem.log, holder: 'test-host/a', now: clock.now });
  try {
    const t0 = clock.t;
    assert.equal(await leader.tick(), LEASE.renewMs);
    assert.equal(leader.isLeader(), true);

    clock.t = t0 + LEASE.renewMs;
    stub.failNext = 1;
    const wait = await leader.tick();
    assert.equal(stub.renewals[0].timeout, LEASE.renewMs / 3, 'a renewal gets 1 s');
    assert.equal(wait, LEASE.renewMs / 3, 'and after a failed one the next comes 1 s later');
    assert.match(mem.text(), /"msg":"could not reach the leader row"/);
    // A full renewMs wait would have put the next try at the fence.
    assert.ok(clock.t + LEASE.renewMs >= t0 + LEASE.fenceMs);

    clock.t += wait;
    assert.equal(await leader.tick(), LEASE.renewMs, 'the next renewal goes through');
    clock.t = t0 + LEASE.fenceMs;
    leader.check();
    assert.equal(leader.isLeader(), true, 'past the first renewal\'s fence it still leads');
    clock.t = stub.renewals[1].at + LEASE.fenceMs;
    assert.equal(leader.isLeader(), false, 'and fences 7 s after the renewal that went through');
  } finally {
    leader.close();
  }
});

test('a fence timer that fires before its time on the clock waits out the rest: the leader fences without a renewal round', async () => {
  const clock = manualClock();
  const stub = leaseStub(clock);
  const mem = memoryLog();
  // The next renewal round is a minute away, so only the fence timer can stop this leader.
  const times = { renewMs: 60_000, fenceMs: 60, takeoverMs: 120, holdMs: 30 };
  const leader = createLeader({ pool: stub, leasePool: stub, log: mem.log, holder: 'test-host/a', now: clock.now, times });
  const changes = [];
  leader.subscribe((change) => changes.push(change));
  try {
    await leader.start();
    assert.equal(leader.isLeader(), true);
    // The manual clock stands still: the timer (60 ms of real time) fires before the lease is over on the clock.
    await sleep(200);
    assert.equal(leader.isLeader(), true, 'a timer that fired early does not fence');
    assert.equal(changes.filter((c) => !c.leading).length, 0);
    // The clock passes the lease. No round and no call of check(): the timer that was set again fences.
    clock.t += times.fenceMs;
    await until(() => changes.some((c) => !c.leading && c.reason === 'fenced'), 2_000, 'the leader fences by its own timer once the clock has passed the lease');
    assert.match(mem.text(), /"msg":"stopped leading"/);
  } finally {
    leader.close();
  }
});

// ---- with a database

/** A pool on the test's database, with the service's error handling and time limits. */
function poolFor(name, max = 3, log = memoryLog().log) {
  const u = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
  u.pathname = `/${name}`;
  return createPool({ connectionString: u.toString(), poolMax: max }, { log });
}

/** The lease as the database has it. */
const leaseRow = async (db) => (await db.query('SELECT epoch::int AS epoch, holder FROM leader')).rows[0];
/** The lease's renewed_at as the database keeps it (microseconds), to compare on the database's own clock. */
const renewedAt = async (db) => (await db.query('SELECT renewed_at::text AS t FROM leader')).rows[0].t;
/** How long after `since` (a renewed_at of renewedAt) the lease was renewed or taken last, on the database's clock, in ms. */
const renewedSince = async (db, since) => Number((await db.query('SELECT extract(epoch FROM renewed_at - $1::timestamptz) * 1000 AS ms FROM leader', [since])).rows[0].ms);
/** Moves renewed_at back by an hour: on the database's clock the lease has run out. */
const expire = (db) => db.query("UPDATE leader SET renewed_at = renewed_at - interval '1 hour'");
const failovers = async (db) => (await db.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'control.failover' ORDER BY seq")).rows.map((r) => r.event);
const marker = async (db, key) => (await db.query('SELECT 1 FROM settings WHERE key = $1', [key])).rows.length === 1;
const write = (db, key) => db.query("INSERT INTO settings (key, value) VALUES ($1, '{}'::jsonb)", [key]);

/**
 * Two replicas a and b on a fresh, migrated database, each with its own pools (as two processes), a pool of the test's
 * own (db), and the leaders' change events. fn({ db, a, b, events, replica }); replica(options) makes another.
 */
async function withReplicas(fn, { times = LEASE, clocks = {} } = {}) {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {} });
    const pools = [];
    const leaders = [];
    const events = [];
    const replica = (label, { now, writes, lease } = {}) => {
      const mem = memoryLog();
      const p = writes ?? poolFor(name, 3, mem.log);
      const l = lease ?? poolFor(name, 1, mem.log);
      pools.push(p, l);
      const leader = createLeader({ pool: p, leasePool: l, log: mem.log, holder: `test-host/${label}`, times, ...(now ? { now } : {}) });
      leader.subscribe((change) => events.push({ who: label, ...change, at: performance.now() }));
      leader.mem = mem;
      leader.rawPool = p;
      leaders.push(leader);
      return leader;
    };
    const db = poolFor(name, 2);
    pools.push(db);
    try {
      await fn({ db, a: replica('a', { now: clocks.a }), b: replica('b', { now: clocks.b }), events, replica, name, poolFor: (max) => { const p = poolFor(name, max); pools.push(p); return p; } });
    } finally {
      for (const l of leaders) l.close();
      for (const p of pools) await p.end();
    }
  });
}

test('one of two replicas leads; the other follows; taking the free lease writes control.failover from epoch 0', { skip: dbSkip }, async () => {
  await withReplicas(async ({ db, a, b }) => {
    await a.tick();
    await b.tick();
    assert.equal(a.isLeader(), true);
    assert.equal(b.isLeader(), false);
    assert.equal(a.epoch, 1);
    assert.deepEqual(await leaseRow(db), { epoch: 1, holder: 'test-host/a' });
    await a.tick();
    await b.tick();
    assert.equal(a.isLeader(), true, 'a renews');
    assert.equal(b.isLeader(), false, 'b does not take a lease that is renewed');
    const [event] = await failovers(db);
    assert.equal((await failovers(db)).length, 1);
    assert.equal(event.actor, 'replica:test-host/a');
    assert.deepEqual([event.from, event.to, event.reason, event.alert], [{ epoch: 0, holder: null }, { epoch: 1, holder: 'test-host/a' }, 'released', undefined]);
    assert.match(a.mem.text(), /"msg":"leading".*"epoch":1/);
    assert.equal(b.mem.lines.length, 0, 'a follower that finds the lease renewed logs nothing');
  });
});

test('a leader that is killed is taken over within the lease (10 s, here 2 s) with epoch + 1 and one control.failover', { skip: dbSkip, timeout: 20_000 }, async () => {
  await withReplicas(async ({ db, a, b, events }) => {
    await a.start();
    await b.start();
    assert.equal(a.isLeader(), true);
    // kill -9: a stops without a word (no release, no fence of its own); its lease is no longer renewed. The awaited
    // tick ends any round in flight (tick() hands back a round its timer started) and renews; close() then stops the
    // timer before it runs again, so the renewed_at read next is a's last.
    await a.tick();
    const killedAt = performance.now();
    a.close();
    const lastRenewal = await renewedAt(db);
    await until(() => b.isLeader(), FAST.takeoverMs + FAST.renewMs + 2_000, 'b leads');
    // Not before the lease ran out, on the database's clock as the product judges it: the takeover sets renewed_at to
    // its own now(), which passed the check renewed_at <= now() - takeoverMs. Exact, so no slack.
    const heldMs = await renewedSince(db, lastRenewal);
    assert.ok(heldMs >= FAST.takeoverMs, `not before the lease ran out on the database's clock (${heldMs} ms)`);
    // Soon after it, on this clock: killedAt comes after the last renewal, so this bound can only be generous.
    const tookMs = events.find((e) => e.who === 'b' && e.leading).at - killedAt;
    assert.ok(tookMs <= FAST.takeoverMs + 1_000, `within the lease and a moment (${tookMs} ms)`);
    assert.deepEqual(await leaseRow(db), { epoch: 2, holder: 'test-host/b' });
    const all = await failovers(db);
    assert.equal(all.length, 2, 'one for the first lease, one for the takeover');
    assert.deepEqual([all[1].from, all[1].to, all[1].reason, all[1].alert], [{ epoch: 1, holder: 'test-host/a' }, { epoch: 2, holder: 'test-host/b' }, 'expired', true]);
  }, { times: FAST });
});

test('a leader whose own clock passes 7 s since its last renewal fences: before that it leads, at 7 s it does not, and the takeover records it as expired', { skip: dbSkip }, async () => {
  const clock = manualClock();
  await withReplicas(async ({ db, a, b, events }) => {
    await a.tick();
    assert.equal(a.isLeader(), true);
    clock.t += LEASE.fenceMs - 1;
    a.check();
    assert.equal(a.isLeader(), true, 'at 6.999 s it still leads');
    clock.t += 1;
    assert.equal(a.isLeader(), false, 'at 7 s it no longer leads, whether or not its timer ran');
    a.check();
    assert.deepEqual(events.map((e) => [e.who, e.leading, e.reason]), [['a', true, 'released'], ['a', false, 'fenced']]);
    assert.match(a.mem.text(), /"level":"error".*"msg":"stopped leading".*"reason":"fenced"/);
    // a leaves the row as it is (an unplanned loss): b waits out the lease and records it as expired, with an alert.
    await sleep(100);
    assert.deepEqual(await leaseRow(db), { epoch: 1, holder: 'test-host/a' });
    await b.tick();
    assert.equal(b.isLeader(), false, 'not before the lease ran out on the database clock');
    await expire(db);
    await b.tick();
    assert.equal(b.isLeader(), true);
    assert.equal(b.epoch, 2);
    const last = (await failovers(db)).at(-1);
    assert.deepEqual([last.from, last.to, last.reason, last.alert], [{ epoch: 1, holder: 'test-host/a' }, { epoch: 2, holder: 'test-host/b' }, 'expired', true]);
    // a's writes are refused by its own check, without asking the database.
    await assert.rejects(a.fenced.query("INSERT INTO settings (key, value) VALUES ('x', '{}')"), NotLeaderError);
    assert.equal(await marker(db, 'x'), false);
  }, { clocks: { a: clock.now } });
});

/** A TCP proxy to the test database that can be cut: cut() stops passing bytes both ways and takes no connection. */
async function cuttableProxy() {
  const target = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
  const pairs = new Set();
  let cut = false;
  const server = createNetServer((client) => {
    if (cut) return client.destroy();
    const upstream = netConnect(Number(target.port || 5432), target.hostname);
    const pair = { client, upstream };
    pairs.add(pair);
    for (const s of [client, upstream]) s.on('error', () => {});
    client.on('data', (d) => !cut && upstream.write(d));
    upstream.on('data', (d) => !cut && client.write(d));
    const done = () => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on('close', done);
    upstream.on('close', done);
    return undefined;
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url(name) {
      const u = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
      u.hostname = '127.0.0.1';
      u.port = String(server.address().port);
      u.pathname = `/${name}`;
      return u.toString();
    },
    /** Packets dropped from now on: the connections stay open and silent, as a network partition leaves them. */
    cut() {
      cut = true;
    },
    close() {
      for (const p of pairs) {
        p.client.destroy();
        p.upstream.destroy();
      }
      return new Promise((r) => server.close(r));
    },
  };
}

// Half the real times: at FAST's 600 ms between fence and takeover, a busy CI runner's late timers ate most of it.
const HALF = Object.freeze({ renewMs: 1_500, fenceMs: 3_500, takeoverMs: 5_000, holdMs: 1_000 });

test('a leader cut off from Postgres fences at 7 s (here 3.5 s), before the other replica takes over at 10 s (here 5 s)', { skip: dbSkip, timeout: 30_000 }, async () => {
  const proxy = await cuttableProxy();
  try {
    await withDatabase(async (pool, name) => {
      await migrate(pool, { log: () => {} });
      const events = [];
      const make = (label, url) => {
        const log = memoryLog().log;
        const p = createPool({ connectionString: url, poolMax: 2 }, { log, timeouts: { queryMs: 60_000 } });
        const l = createPool({ connectionString: url, poolMax: 1 }, { log, timeouts: { queryMs: 60_000 } });
        const leader = createLeader({ pool: p, leasePool: l, log, holder: `test-host/${label}`, times: HALF });
        leader.subscribe((c) => events.push({ who: label, ...c, at: performance.now() }));
        return { leader, pools: [p, l] };
      };
      const direct = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
      direct.pathname = `/${name}`;
      const a = make('a', proxy.url(name));
      const b = make('b', direct.toString());
      try {
        await a.leader.start();
        await b.leader.start();
        assert.equal(a.leader.isLeader(), true);
        // The awaited tick ends any round in flight and renews; the cut right after it drops every later renewal of
        // a's (no byte passes the proxy), so the renewed_at read next is a's last.
        await a.leader.tick();
        const cutAt = performance.now();
        proxy.cut();
        const lastRenewal = await renewedAt(pool);
        await until(() => b.leader.isLeader(), 20_000, 'b leads');
        const fenced = events.find((e) => e.who === 'a' && !e.leading);
        const led = events.find((e) => e.who === 'b' && e.leading);
        assert.equal(fenced?.reason, 'fenced');
        // The exact 7 s is the manual-clock test's; here: on its own, well before the takeover could happen.
        assert.ok(fenced.at - cutAt < HALF.fenceMs + 1_000, `a fenced ${Math.round(fenced.at - cutAt)} ms after its last renewal`);
        // b took over only when the lease ran out, on the database's clock as the product judges it (exact, no slack).
        const heldMs = await renewedSince(pool, lastRenewal);
        assert.ok(heldMs >= HALF.takeoverMs, `b took over only when the lease ran out (${heldMs} ms on the database's clock)`);
        assert.ok(fenced.at < led.at, `a stopped leading before b started (${Math.round(led.at - fenced.at)} ms between)`);
      } finally {
        for (const r of [a, b]) r.leader.close();
        await proxy.close();
        for (const r of [a, b]) for (const p of r.pools) await p.end();
      }
    });
  } finally {
    await proxy.close().catch(() => {});
  }
});

test('a write with an old epoch fails: a paused leader that wakes after the takeover writes nothing, whatever its own clock says', { skip: dbSkip }, async () => {
  const clock = manualClock(); // a's clock does not move: it was paused
  await withReplicas(async ({ db, a, b, events }) => {
    await a.tick();
    await a.fenced.query("INSERT INTO settings (key, value) VALUES ('before', '{}')");
    assert.equal(await marker(db, 'before'), true, 'the leader writes');
    await expire(db);
    await b.tick();
    assert.equal(b.isLeader(), true);
    assert.equal(a.isLeader(), true, "a's own clock has not moved: it still thinks it leads");
    await assert.rejects(a.fenced.query("INSERT INTO settings (key, value) VALUES ('after', '{}')"), (err) => err instanceof NotLeaderError && err.code === 'not_leader');
    assert.equal(await marker(db, 'after'), false, 'nothing written');
    assert.equal(a.isLeader(), false, 'the refusal tells a it lost the lease');
    assert.deepEqual(events.filter((e) => e.who === 'a').map((e) => [e.leading, e.reason]), [[true, 'released'], [false, 'taken']]);
    // Also through a client and an explicit transaction, as enrollment and the admin API write.
    const client = await a.fenced.connect();
    try {
      await assert.rejects(client.query('BEGIN'), NotLeaderError);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }, { clocks: { a: clock.now } });
});

test('the takeover cannot commit between the check and the write: it waits for the write, whose next one then fails', { skip: dbSkip }, async () => {
  await withReplicas(async ({ db, a, b }) => {
    await a.tick();
    const client = await a.fenced.connect();
    try {
      await client.query('BEGIN'); // the check: the leader row locked FOR KEY SHARE with a's epoch
      await expire(db); // a renewal does not wait for a write; neither does this
      let tookOver = false;
      const takeover = b.tick().then(() => (tookOver = true));
      await sleep(300);
      assert.equal(tookOver, false, 'the takeover waits for the write in progress');
      assert.equal((await leaseRow(db)).epoch, 1, 'and has not committed');
      await write(client, 'in-flight');
      await client.query('COMMIT');
      await takeover;
      assert.equal(b.isLeader(), true);
      assert.equal(b.epoch, 2);
    } finally {
      client.release();
    }
    assert.equal(await marker(db, 'in-flight'), true, 'the write that held the check committed, under the epoch it checked');
    await assert.rejects(a.fenced.query("INSERT INTO settings (key, value) VALUES ('next', '{}')"), NotLeaderError);
    assert.equal(await marker(db, 'next'), false);
  });
});

test('without the lock the same order lets an old leader write after the takeover (what FOR KEY SHARE prevents)', { skip: dbSkip }, async () => {
  await withReplicas(async ({ db, a, b, poolFor: extra }) => {
    await a.tick();
    const raw = extra(1);
    const c = await raw.connect();
    try {
      await c.query('BEGIN');
      const seen = await c.query('SELECT epoch::int AS epoch FROM leader WHERE id AND holder = $1', ['test-host/a']);
      assert.equal(seen.rows[0].epoch, 1, 'a comparison alone: the epoch matches');
      await expire(db);
      await b.tick(); // nothing holds it back
      assert.equal(b.epoch, 2);
      await write(c, 'stale');
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    assert.equal(await marker(db, 'stale'), true, 'the stale write went through: the comparison raced with the takeover');
  });
});

test('a leader paused inside a write: the database ends its transaction, the takeover goes on, and the write fails when it wakes', { skip: dbSkip, timeout: 20_000 }, async () => {
  const clock = manualClock();
  await withReplicas(async ({ db, a, b }) => {
    await a.tick();
    const client = await a.fenced.connect();
    try {
      await client.query('BEGIN');
      // a pauses here (a stop of the world, a frozen VM) with the leader row locked; its lease runs out.
      await expire(db);
      const t0 = performance.now();
      await b.tick();
      for (let i = 0; i < 5 && !b.isLeader(); i++) await b.tick();
      assert.equal(b.isLeader(), true, 'b took over once the database ended the idle transaction');
      assert.ok(performance.now() - t0 < LEASE.renewMs + 2_000, `in ${Math.round(performance.now() - t0)} ms`);
      // a wakes and goes on with its write.
      await assert.rejects(write(client, 'woke'));
    } finally {
      client.release(true);
    }
    assert.equal(await marker(db, 'woke'), false, 'nothing written');
  }, { clocks: { a: clock.now }, times: { ...LEASE, holdMs: 300 } });
});

test('a planned stop gives up the lease: the other replica takes it at its next try, without waiting for the lease to run out', { skip: dbSkip }, async () => {
  await withReplicas(async ({ db, a, b, events }) => {
    await a.tick();
    await b.tick();
    assert.equal(b.isLeader(), false);
    await a.release();
    assert.equal(a.isLeader(), false);
    assert.deepEqual(await leaseRow(db), { epoch: 1, holder: null });
    await b.tick();
    assert.equal(b.isLeader(), true, 'at once');
    assert.equal(b.epoch, 2);
    const last = (await failovers(db)).at(-1);
    assert.deepEqual([last.from, last.to, last.reason, last.alert], [{ epoch: 1, holder: null }, { epoch: 2, holder: 'test-host/b' }, 'released', undefined]);
    assert.deepEqual(events.filter((e) => e.who === 'a').map((e) => [e.leading, e.reason]), [[true, 'released'], [false, 'released']]);
    await a.tick();
    assert.equal(a.isLeader(), false, 'a stopped replica takes nothing back');
  });
});

test('a renewal does not wait for a write in progress, so a long write cannot make the leader fence itself', { skip: dbSkip }, async () => {
  await withReplicas(async ({ a }) => {
    await a.tick();
    const client = await a.fenced.connect();
    try {
      await client.query('BEGIN');
      const t0 = performance.now();
      assert.equal(await a.tick(), LEASE.renewMs, 'the renewal went through (a failed one is tried again sooner)');
      assert.ok(performance.now() - t0 < 1_000, 'renewed at once');
      assert.equal(a.isLeader(), true);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });
});

test('two controls: both answer /healthz, the follower answers 503, the leader that fences closes its sockets with 1012, a stop hands over', { skip: dbSkip, timeout: 30_000 }, async () => {
  const clock = manualClock();
  await withReplicas(async ({ db, a, b }) => {
    const controls = [];
    const control = (leader) => {
      const c = createControl({ config: testConfig(), pool: leader.rawPool, log: memoryLog().log, leader });
      controls.push(c);
      return c;
    };
    const ca = control(a);
    const cb = control(b);
    try {
      await a.tick();
      await b.tick();
      for (const c of controls) await c.listen(LOOPBACK);
      for (const c of controls) for (const which of ['service', 'admin']) assert.equal((await getHealth(c, which)).status, 200);
      assert.equal((await get(ca.address('service'), '/v1/machines')).status, 401, 'the leader serves');
      const r = await get(cb.address('service'), '/v1/machines');
      assert.deepEqual([r.status, r.headers.get('retry-after'), JSON.parse(r.body).error], [503, '1', 'not_leader']);
      assert.match((await getMetrics(ca.address('admin'))).body, /^rpa_control_leader 1$/m);
      assert.match((await getMetrics(cb.address('admin'))).body, /^rpa_control_leader 0$/m);

      // A machine leg on the leader (connected, not yet signed in), then the leader fences.
      const { conn } = await openWebSocket(`${ca.address('service')}/v1/machine`);
      const closed = new Promise((resolve) => conn.on('close', resolve));
      conn.start();
      clock.t += LEASE.fenceMs;
      a.check();
      assert.deepEqual(await closed, { code: 1012, reason: 'not_leader' });
      assert.equal((await get(ca.address('service'), '/v1/machines')).status, 503, 'a fenced leader serves nothing');

      // The other replica takes over once the lease ran out on the database's clock, and serves.
      await expire(db);
      await b.tick();
      assert.equal((await get(cb.address('service'), '/v1/machines')).status, 401);
      // Its planned stop gives the lease up at once.
      await cb.close(0);
      assert.equal((await leaseRow(db)).holder, null);
    } finally {
      for (const c of controls) await c.close(0);
    }
  }, { clocks: { a: clock.now } });
});

test('an enrollment answered not_leader after its body was read leaves nothing behind, and the same request to the leader enrolls', { skip: dbSkip }, async () => {
  const clock = manualClock();
  await withReplicas(async ({ db, a, b }) => {
    const logs = [memoryLog(), memoryLog()];
    const ca = createControl({ config: testConfig(), pool: a.rawPool, log: logs[0].log, leader: a });
    const cb = createControl({ config: testConfig(), pool: b.rawPool, log: logs[1].log, leader: b });
    try {
      await a.tick();
      for (const c of [ca, cb]) await c.listen(LOOPBACK);
      const { token } = await createToken(db, { pool: 'finance', uses: 1, createdBy: 'test' });
      const { privateKey, publicKey: keyObject } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const publicKey = publicKeyText(keyObject);
      const fields = { audience: 'rpa.example.com:443', name: 'BOTPC-07', publicKey, tokenHash: secretHash(token) };
      const body = JSON.stringify({ token, name: 'BOTPC-07', publicKey, proof: signText(privateKey, signedText('enroll', fields)) });
      const enroll = (c) => fetch(`${c.address('service')}/v1/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
        .then(async (r) => ({ status: r.status, retryAfter: r.headers.get('retry-after'), json: await r.json() }));
      const count = async (sql, values = []) => Number((await db.query(sql, values)).rows[0].n);
      const state = async () => ({
        machines: await count('SELECT count(*) AS n FROM machines'),
        withKey: await count('SELECT count(*) AS n FROM machines WHERE public_key = $1', [publicKey]),
        revokedKeys: await count('SELECT count(*) AS n FROM revoked_keys'),
        usesLeft: (await db.query('SELECT uses_left FROM tokens WHERE hash = $1', [secretHash(token)])).rows[0].uses_left,
        audit: await count("SELECT count(*) AS n FROM audit_outbox WHERE event->>'event' = 'machine.enroll'"),
      });

      // b takes the lease over; a's own clock has not moved, so it still thinks it leads, takes the request and reads
      // its body, and only the check after BEGIN finds the lease gone.
      await expire(db);
      await b.tick();
      assert.equal(a.isLeader(), true);
      const before = await state();
      const refused = await enroll(ca);
      assert.deepEqual([refused.status, refused.retryAfter, refused.json.error], [503, '1', 'not_leader']);
      assert.equal(a.isLeader(), false, 'the refused check tells a it lost the lease');
      // Nothing is spent or kept: no machine, no key, the token's use, no audit event. The proof is a signature over
      // fields that do not change (no nonce, no time), and RPA Control keeps no record of proofs it saw.
      assert.deepEqual(await state(), before);
      assert.equal(before.withKey, 0);
      assert.equal(before.usesLeft, 1);
      assert.ok(!logs[0].text().includes(token), 'the refused replica logs no token');

      // The same body, unchanged, to the leader: one enrollment, one use of the one-use token.
      const enrolled = await enroll(cb);
      assert.equal(enrolled.status, 200);
      assert.deepEqual([enrolled.json.name, enrolled.json.pool, enrolled.json.status], ['BOTPC-07', 'finance', 'active']);
      const after = await state();
      assert.deepEqual([after.withKey, after.usesLeft, after.audit], [1, 0, before.audit + 1]);
    } finally {
      await ca.close(0);
      await cb.close(0);
    }
  }, { clocks: { a: clock.now } });
});

test('audit delivery belongs to the leader: a follower sends nothing, and a request in flight is cut off when the leader stops leading', { skip: dbSkip }, async () => {
  const clock = manualClock();
  await withReplicas(async ({ db, a, b }) => {
    await a.tick();
    await b.tick();
    await recordEvent(db, 'machine.connect', { actor: 'machine:m', machine: { id: 'm', name: 'PC-01', pool: 'finance' } });
    const posts = [];
    const post = (endpoint, body, { signal }) => new Promise((resolve, reject) => {
      posts.push({ body, signal, resolve });
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })));
    });
    const settings = { endpoint: { url: 'https://siem.example.com/collector', host: 'siem.example.com', hmacKey: 'k'.repeat(32) }, retentionDays: 30 };
    const onB = createAudit({ pool: b.rawPool, settings, log: memoryLog().log, leader: b, post });
    const onA = createAudit({ pool: a.rawPool, settings, log: memoryLog().log, leader: a, post });
    assert.equal((await onB.tick()).delivered, 0);
    assert.equal(posts.length, 0, 'the follower sent nothing');

    const round = onA.tick();
    await until(() => posts.length === 1, 5_000, 'the leader sends');
    clock.t += LEASE.fenceMs;
    a.check(); // a stops leading while its request is out
    const r = await round;
    assert.deepEqual([r.delivered, r.failed], [0, 0]);
    assert.equal(posts[0].signal.aborted, true, 'the request was cut off');
    const rows = (await db.query('SELECT delivered_at, attempts, last_error FROM audit_outbox')).rows;
    assert.ok(rows.every((row) => row.delivered_at === null && row.attempts === 0 && row.last_error === null), 'nothing noted by a replica that no longer leads');

    // b leads once the lease ran out, and delivers them.
    await expire(db);
    await b.tick();
    assert.equal(b.isLeader(), true);
    const next = onB.tick();
    await until(() => posts.length === 2, 5_000, 'b sends');
    posts[1].resolve(200);
    const waiting = Number((await db.query('SELECT count(*) AS n FROM audit_outbox')).rows[0].n);
    assert.equal((await next).delivered, waiting);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM audit_outbox WHERE delivered_at IS NULL')).rows[0].n), 0);
    await onA.close();
    await onB.close();
  }, { clocks: { a: clock.now } });
});
