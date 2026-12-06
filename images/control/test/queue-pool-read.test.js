// RPA Queue follows the machines of the Windows pools its queues feed (src/pool-read.mjs; its settings in config.mjs,
// the claim in queues.mjs). Without a database: the rule over a table of cases, the strict read of an answer, each state
// against a stand-in RPA Control over HTTPS with a private CA (answered, refused, unreachable, not in the answer,
// unreadable), a redirect not followed, an answer over the size cap, a certificate of another CA, fail closed once the
// last answer is older than 15 s, a read that fails unreachable keeps a good answer until then (RPA Control's replica that
// does not lead answers 503) and is tried again sooner, a refusal replaces it at once, an answer for a key that is not
// read-only is refused and replaces it at once too, a replica that does not lead asks
// nothing (and has 0 places until its first answer
// once it leads), a rise wakes, one log line per change of state and never the key, an error text or the answer, the
// views, and the metrics. With a database (skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set; CI's
// control-db jobs set it), through the service as it runs (createControl in RPA Queue's role): nothing handed out and
// nothing spent while the pool's machine is off, a machine that comes back takes the waiting claim within one interval,
// the browser service untouched, the fields of GET /v1/admin/feeds, and the metrics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { QUEUE_POOL_READ } from '../protocol/limits.mjs';
import { ADMIN_KEY_ACTOR } from '../src/admin.mjs';
import { createClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { createMetrics } from '../src/metrics.mjs';
import { createPoolRead, KEY_NOT_READ_ONLY_TEXT, parseAnswer, placesBy, poolOf, readPools, STATE_TEXTS } from '../src/pool-read.mjs';
import { ROLES } from '../src/role.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { createControl, createPool } from '../src/server.mjs';
import { TARGET_COUNTS_SQL } from '../src/targets.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { get, getMetrics, LOOPBACK, memoryLog, METRICS_TOKEN_PATH, TEST_METRICS_TOKEN, TEST_PASSWORD } from './service-helpers.js';
import { issuedCertificate, testCa } from './tls-helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms, what) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`${what} did not happen within ${ms} ms`);
    await sleep(10);
  }
};

// RPA Control's private CA, and a certificate it issued for 127.0.0.1; another CA that RPA Queue does not trust.
const CA = testCa('RPA Control test CA');
const CONTROL_TLS = issuedCertificate(CA, 'rpa-control.example.com');
const STRANGER_TLS = issuedCertificate(testCa('Another CA'), 'rpa-control.example.com');
const KEY = issueSecret('clientKey').secret;
const KEY_TAIL = KEY.slice('rpa_ck_'.length);
// In every refusal the stand-in sends: never in a log line.
const MARKER = 'marker-p1-answer-text';
/** Short times for the tests; the answer's age and the size cap as the service has them unless a test says otherwise. */
const FAST = Object.freeze({ intervalMs: 20, retryMs: 20, requestTimeoutMs: 1_000 });

/** An entry of GET /v1/pools as RPA Control sends it. */
const entry = (pool, online, free, runsWaiting = 0) => ({ pool, active: online, online, free, runsWaiting, runsWaitingForMachine: 0, longestWaitMs: runsWaiting > 0 ? 1000 : null });

/**
 * A stand-in RPA Control's service listener over HTTPS: it records each request (method, path, Authorization) and
 * answers what `server.answer` gives ({ status?, headers?, body? }, or 'hang' for no answer).
 */
async function standIn(tls = CONTROL_TLS) {
  const server = createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    server.requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
    const a = server.answer(req);
    if (a === 'hang') return;
    const body = typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {});
    res.writeHead(a.status ?? 200, { 'content-type': 'application/json', ...(a.headers ?? {}) });
    res.end(body);
  });
  server.requests = [];
  server.answer = () => ({ body: { readOnly: true, pools: [] } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.url = `https://127.0.0.1:${server.address().port}`;
  server.stop = () => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return server;
}

/** A leadership that a test switches: { isLeader, subscribe, set(leading) }. */
function fakeLeader(leading = true) {
  const fns = new Set();
  let on = leading;
  return {
    isLeader: () => on,
    subscribe(fn) {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    set(v) {
      on = v;
      for (const fn of [...fns]) fn({ leading: v });
    },
  };
}

/** The pool targets as the database holds them: what the state lines and the wakes name. */
const TARGETS = [{ name: 'pool:Finance', pool: 'Finance' }, { name: 'pool:hr', pool: 'hr' }];
const targetsDb = (rows = TARGETS) => ({ queries: 0, async query() { this.queries++; return { rows }; } });

/** A read of the stand-in's pools, closed by the test (t.after). ca: null for none (the public CAs alone). */
function reader(t, server, { leader = fakeLeader(), times = FAST, now, log = memoryLog(), ca = CA.cert, request } = {}) {
  const r = createPoolRead({
    settings: { url: server?.url ?? 'https://127.0.0.1:1', key: KEY, ...(ca === null ? {} : { ca }) },
    db: targetsDb(), log: log.log, leader, times, ...(now ? { now } : {}), ...(request ? { request } : {}),
  });
  t.after(() => r.close());
  return r;
}
const stateOf = (r, target = 'pool:Finance', limit = 10, inProgress = 0) => r.view(target, limit, inProgress).state;

// ---- Without a database

test('the rule: what a pool\'s machines can take, over a table of cases', () => {
  // [what, online, free, runsWaiting, inProgress, places]
  for (const [what, online, free, runsWaiting, inProgress, places] of [
    ['the machine is off', 0, 0, 0, 0, 0],
    ['the machine is off with an item of these queues still in progress', 0, 0, 0, 1, 0],
    ['one machine, free', 1, 1, 0, 0, 1],
    ['one machine, running an item of these queues: nothing more', 1, 0, 0, 1, 1],
    ['two machines, one busy with other work', 2, 1, 0, 0, 1],
    ['two machines, one busy with other work and one running an item of these queues', 2, 0, 0, 1, 1],
    ['one machine busy with other work, the run of an item of these queues waiting for it', 1, 0, 1, 1, 0],
    ['a run of other work waiting', 2, 1, 1, 0, 0],
    ['an item handed out whose run has not reached a machine yet', 2, 2, 0, 1, 2],
    ['more runs waiting than machines free', 1, 1, 3, 0, 0],
    ['three machines free, two items handed out on their way', 3, 3, 0, 2, 3],
  ]) {
    assert.equal(placesBy({ online, free, runsWaiting }, inProgress), places, what);
  }
  assert.equal(poolOf('pool:Finance'), 'Finance');
  assert.equal(poolOf('browser'), undefined);
  assert.equal(QUEUE_POOL_READ.freshMs, 15_000);
});

test('the strict read of an answer: anything but RPA Control\'s answer makes the whole answer unreadable', () => {
  const ok = parseAnswer(Buffer.from(JSON.stringify({ readOnly: true, pools: [entry('Finance', 3, 1, 2), entry('hr', 0, 0)] })));
  assert.equal(ok.state, 'answered');
  assert.deepEqual(ok.pools.get('finance'), { pool: 'Finance', online: 3, free: 1, runsWaiting: 2 }, 'by the name without ASCII case');
  assert.deepEqual(parseAnswer(Buffer.from('{"readOnly":true,"pools":[]}')).pools.size, 0);
  const bad = (body) => assert.deepEqual(parseAnswer(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))), { state: 'unreadable', reason: 'invalid_answer' }, String(JSON.stringify(body)));
  for (const body of [
    'not json', '', '[]', 'null', '{"pools":{}}', '{}',
    { readOnly: true, pools: [null] }, { readOnly: true, pools: [[]] }, { readOnly: true, pools: [{ ...entry('Finance', 1, 1), pool: 'fi nance' }] }, { readOnly: true, pools: [{ ...entry('Finance', 1, 1), pool: 7 }] },
    { readOnly: true, pools: [entry('Finance', 1, 1), entry('FINANCE', 1, 1)] },
    { readOnly: true, pools: [entry('Finance', -1, 0)] }, { readOnly: true, pools: [entry('Finance', 1.5, 1)] }, { readOnly: true, pools: [{ ...entry('Finance', 1, 1), free: '1' }] },
    { readOnly: true, pools: [{ ...entry('Finance', 1, 1), runsWaiting: null }] }, { readOnly: true, pools: [{ pool: 'Finance', online: 1, free: 1 }] },
    { readOnly: true, pools: [entry('Finance', 1, 2)] }, { readOnly: true, pools: [entry('Finance', 2 ** 53, 0)] },
  ]) bad(body);
  assert.deepEqual(parseAnswer(Buffer.from([0x7b, 0xff, 0x7d])), { state: 'unreadable', reason: 'invalid_answer' }, 'not UTF-8');
  // A well-formed answer for a key that is not read-only (readOnly false, missing, or not the boolean true) is refused;
  // one that is not well formed stays unreadable, whatever it says of the key.
  const notReadOnly = { state: 'refused', reason: 'key_not_read_only' };
  for (const body of [
    { readOnly: false, pools: [entry('Finance', 1, 1)] }, { pools: [entry('Finance', 1, 1)] }, { pools: [] },
    { readOnly: 'true', pools: [entry('Finance', 1, 1)] }, { readOnly: 1, pools: [] },
  ]) assert.deepEqual(parseAnswer(Buffer.from(JSON.stringify(body))), notReadOnly, JSON.stringify(body));
  assert.deepEqual(parseAnswer(Buffer.from(JSON.stringify({ readOnly: false, pools: [entry('Finance', 1, 2)] }))), { state: 'unreadable', reason: 'invalid_answer' });
  assert.deepEqual(parseAnswer(Buffer.from('{"readOnly":false}')), { state: 'unreadable', reason: 'invalid_answer' });
});

test('each state against a stand-in RPA Control over HTTPS, with what a person sees of it', async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  server.answer = () => ({ body: { readOnly: true, pools: [entry('finance', 3, 3)] } });
  const r = reader(t, server);
  await until(() => stateOf(r) === 'answered', 5_000, 'the first answer');
  assert.deepEqual(server.requests[0], { method: 'GET', path: '/v1/pools', authorization: `Bearer ${KEY}` });
  // Followed and answered: the smaller of the limit and what the machines can take.
  assert.deepEqual(r.view('pool:Finance', 5, 0), { followed: true, machinesOnline: 3, mayRunNow: 3, state: 'answered' });
  assert.equal(r.view('pool:Finance', 1, 0).mayRunNow, 1, 'a limit below the machines online');
  assert.equal(r.view('pool:Finance', 5, 1).mayRunNow, 3, 'an item handed out on its way takes one of the three');
  assert.equal(r.places('pool:Finance', 0), 3);
  assert.equal(r.places('pool:finance', 0), 3, 'the pool\'s name without ASCII case');
  // The browser service: its limit alone, always.
  assert.equal(r.places('browser', 2), Infinity);
  assert.deepEqual(r.view('browser', 4, 2), { followed: false, machinesOnline: null, mayRunNow: 4 });
  // A pool the answer does not name.
  assert.deepEqual(r.view('pool:hr', 5, 0), { followed: true, machinesOnline: null, mayRunNow: 0, state: 'not_in_answer', stateText: STATE_TEXTS.not_in_answer });
  assert.equal(r.places('pool:hr', 0), 0);
  assert.equal(r.knows, true);
  for (const [answer, state] of [
    [{ status: 401, body: { error: 'unauthorized', message: MARKER } }, 'refused'],
    [{ status: 403, body: { error: 'forbidden', message: MARKER } }, 'refused'],
    [{ status: 503, headers: { 'retry-after': '1' }, body: { error: 'not_leader', message: MARKER } }, 'unreachable'],
    [{ status: 429, body: { error: 'rate_limited', message: MARKER } }, 'unreachable'],
    [{ status: 404, body: { error: 'not_found', message: MARKER } }, 'unreadable'],
    [{ body: `${MARKER} is not JSON` }, 'unreadable'],
    [{ body: { readOnly: true, pools: [entry('finance', 1, 2)] } }, 'unreadable'],
    [{ body: { readOnly: true, pools: [entry('finance', 0, 0)] } }, 'answered'],
  ]) {
    server.answer = () => answer;
    await until(() => stateOf(r) === state, 5_000, `the state ${state} after ${JSON.stringify(answer)}`);
    const v = r.view('pool:Finance', 5, 0);
    assert.equal(r.places('pool:Finance', 0), 0, `${state}: 0 places`);
    if (state === 'answered') {
      assert.deepEqual(v, { followed: true, machinesOnline: 0, mayRunNow: 0, state: 'answered' }, 'the machine is off');
    } else {
      assert.deepEqual(v, { followed: true, machinesOnline: null, mayRunNow: 0, state, stateText: STATE_TEXTS[state] });
    }
  }
});

test('a redirect is not followed: the answer cannot be read, and the address it names is never asked', async (t) => {
  const elsewhere = await standIn();
  t.after(() => elsewhere.stop());
  elsewhere.answer = () => ({ body: { readOnly: true, pools: [entry('finance', 3, 3)] } });
  const server = await standIn();
  t.after(() => server.stop());
  server.answer = () => ({ status: 302, headers: { location: `${elsewhere.url}/v1/pools` }, body: '' });
  const log = memoryLog();
  const r = reader(t, server, { log });
  await until(() => stateOf(r) === 'unreadable' && server.requests.length >= 3, 5_000, 'three reads');
  assert.equal(elsewhere.requests.length, 0, 'nothing was sent to the address of the redirect');
  assert.equal(r.places('pool:Finance', 0), 0);
  assert.ok(log.entries().some((e) => e.feeds === 'pool:Finance' && e.state === 'unreadable' && e.reason === 'HTTP 302'), log.text());
});

test('an answer over the size cap cannot be read; under it, the same answer is read', async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  server.answer = () => ({ body: { readOnly: true, pools: [entry('finance', 2, 2)], padding: 'x'.repeat(4_096) } });
  const log = memoryLog();
  const small = reader(t, server, { log, times: { ...FAST, maxAnswerBytes: 1_024 } });
  await until(() => stateOf(small) === 'unreadable', 5_000, 'the answer refused for its size');
  assert.ok(log.entries().some((e) => e.feeds === 'pool:Finance' && e.reason === 'EFBIG'), log.text());
  assert.equal(small.places('pool:Finance', 0), 0);
  const large = reader(t, server, { times: { ...FAST, maxAnswerBytes: 8_192 } });
  await until(() => stateOf(large) === 'answered', 5_000, 'the same answer under a larger cap');
  assert.equal(large.places('pool:Finance', 0), 2);
});

test('unreachable: no answer in time, nobody listening, a certificate of another CA, and the public CAs alone for a private one', async (t) => {
  const slow = await standIn();
  t.after(() => slow.stop());
  slow.answer = () => 'hang';
  const log = memoryLog();
  const hung = reader(t, slow, { log, times: { ...FAST, requestTimeoutMs: 200 } });
  await until(() => stateOf(hung) === 'unreachable', 5_000, 'no answer in time');
  assert.ok(log.entries().some((e) => e.feeds === 'pool:Finance' && e.state === 'unreachable' && e.reason === 'ETIMEDOUT'), log.text());
  assert.equal(hung.places('pool:Finance', 0), 0);
  // Nobody listening at the address.
  const gone = await standIn();
  const url = gone.url;
  await gone.stop();
  const nobody = reader(t, { url });
  await until(() => stateOf(nobody) === 'unreachable', 5_000, 'nobody listening');
  // A server whose certificate another CA issued: refused in the TLS handshake, its answer never read.
  const stranger = await standIn(STRANGER_TLS);
  t.after(() => stranger.stop());
  stranger.answer = () => ({ body: { readOnly: true, pools: [entry('finance', 3, 3)] } });
  const wrongCa = reader(t, stranger);
  await until(() => stateOf(wrongCa) === 'unreachable', 5_000, 'the stranger refused');
  assert.equal(stranger.requests.length, 0, 'no request reached it: the handshake failed first');
  // Without RPA_QUEUE_CONTROL_CA_FILE only the public CAs are trusted: the private CA's certificate is refused too.
  const right = await standIn();
  t.after(() => right.stop());
  const publicOnly = reader(t, right, { ca: null });
  await until(() => stateOf(publicOnly) === 'unreachable', 5_000, 'a private CA without the CA file');
  assert.equal(right.requests.length, 0);
});

test('fail closed: with no answer newer than 15 s a followed pool has 0 places', async (t) => {
  let clock = 1_000;
  let asked = 0;
  const request = async () => {
    asked++;
    return parseAnswer(Buffer.from(JSON.stringify({ readOnly: true, pools: [entry('Finance', 2, 2)] })));
  };
  // One read only: the interval is longer than the test.
  const r = reader(t, undefined, { now: () => clock, request, times: { intervalMs: 3_600_000 } });
  await until(() => asked === 1 && stateOf(r) === 'answered', 5_000, 'the first answer');
  assert.equal(r.places('pool:Finance', 0), 2);
  clock += QUEUE_POOL_READ.freshMs;
  assert.equal(r.places('pool:Finance', 0), 2, '15 s after it was asked for: still used');
  clock += 1;
  assert.equal(r.places('pool:Finance', 0), 0, 'older than 15 s: none');
  assert.deepEqual(r.view('pool:Finance', 5, 0), { followed: true, machinesOnline: null, mayRunNow: 0, state: 'unreachable', stateText: STATE_TEXTS.unreachable });
  assert.equal(asked, 1);
});

/** A pool's state lines in the log: [level, state, from, reason]. */
const linesOf = (log, feeds = 'pool:Finance') => log.entries().filter((e) => e.feeds === feeds).map((e) => [e.level, e.state, e.from, e.reason]);

test('a read that ends unreachable keeps a good answer until it is 15 s old: a 503, no answer in time, nobody listening', async (t) => {
  const good = await standIn();
  t.after(() => good.stop());
  good.answer = () => ({ body: { readOnly: true, pools: [entry('Finance', 2, 2), entry('hr', 1, 1)] } });
  const busy = await standIn();
  t.after(() => busy.stop());
  busy.answer = () => ({ status: 503, headers: { 'retry-after': '1' }, body: { error: 'not_leader', message: MARKER } });
  const slow = await standIn();
  t.after(() => slow.stop());
  slow.answer = () => 'hang';
  const gone = await standIn();
  const goneUrl = gone.url;
  await gone.stop();
  for (const [what, failing, reason] of [['a 503', busy.url, 'HTTP 503'], ['no answer in time', slow.url, 'ETIMEDOUT'], ['nobody listening', goneUrl, 'ECONNREFUSED']]) {
    let clock = 1_000;
    // Each read goes to the RPA Control the test points it at.
    const to = { url: good.url };
    let reads = 0;
    const request = async (s, limits) => {
      const out = await readPools({ ...s, url: to.url }, limits);
      reads++;
      return out;
    };
    // n reads more: the one before the last is then counted (the next read starts only after it).
    const more = async (n) => {
      const at = reads;
      await until(() => reads >= at + n, 5_000, `${what}: ${n} reads`);
    };
    const log = memoryLog();
    const r = reader(t, undefined, { log, now: () => clock, request, times: { ...FAST, requestTimeoutMs: 200 } });
    await until(() => stateOf(r) === 'answered', 5_000, `${what}: the first answer`);
    to.url = failing;
    await more(3);
    clock += QUEUE_POOL_READ.freshMs;
    await more(2);
    assert.deepEqual(r.view('pool:Finance', 5, 0), { followed: true, machinesOnline: 2, mayRunNow: 2, state: 'answered' }, `${what}: the answer of 15 s ago is used`);
    assert.equal(r.places('pool:Finance', 0), 2);
    assert.deepEqual(linesOf(log), [['info', 'answered', null, undefined]], `${what}: no line while the answer is kept`);
    assert.ok(!log.entries().some((e) => e.level === 'warn'), `${what}: no warning: ${log.text()}`);
    // Older than 15 s: unreachable, one line with the reason of the last failed read.
    clock += 1;
    assert.equal(r.places('pool:Finance', 0), 0, `${what}: older than 15 s, none`);
    assert.equal(stateOf(r), 'unreachable');
    await more(3);
    assert.deepEqual(linesOf(log), [['info', 'answered', null, undefined], ['warn', 'unreachable', 'answered', reason]], `${what}: ${log.text()}`);
    // Answered again: one line.
    to.url = good.url;
    await until(() => stateOf(r) === 'answered', 5_000, `${what}: answered again`);
    await more(2);
    assert.equal(r.places('pool:Finance', 0), 2);
    assert.deepEqual(linesOf(log), [['info', 'answered', null, undefined], ['warn', 'unreachable', 'answered', reason], ['info', 'answered', 'unreachable', undefined]], what);
    r.close();
  }
});

test('a refused key and an answer that cannot be read replace a good answer at once', async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  const good = { body: { readOnly: true, pools: [entry('Finance', 2, 2), entry('hr', 1, 1)] } };
  server.answer = () => good;
  const log = memoryLog();
  const r = reader(t, server, { log });
  // The next read after a change: the one after it starts only once it counted.
  const next = async () => {
    const at = server.requests.length;
    await until(() => server.requests.length >= at + 2, 5_000, 'two reads');
  };
  await until(() => stateOf(r) === 'answered', 5_000, 'the first answer');
  await next();
  server.answer = () => ({ status: 401, body: { error: 'unauthorized', message: MARKER } });
  await next();
  assert.equal(stateOf(r), 'refused', 'refused at the first read, with a good answer of a moment ago');
  assert.equal(r.places('pool:Finance', 0), 0);
  server.answer = () => good;
  await until(() => stateOf(r) === 'answered', 5_000, 'answered again');
  await next();
  server.answer = () => ({ body: `${MARKER} is not JSON` });
  await next();
  assert.equal(stateOf(r), 'unreadable', 'unreadable at the first read, with a good answer of a moment ago');
  assert.equal(r.places('pool:Finance', 0), 0);
  assert.deepEqual(linesOf(log), [
    ['info', 'answered', null, undefined],
    ['warn', 'refused', 'answered', 'HTTP 401'],
    ['info', 'answered', 'refused', undefined],
    ['warn', 'unreadable', 'answered', 'invalid_answer'],
  ]);
});

test('an answer for a key that is not read-only is refused, replaces a good answer at once, and the pool gets nothing; the field true is answered', async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  const pools = [entry('Finance', 2, 2), entry('hr', 1, 1)];
  server.answer = () => ({ body: { readOnly: true, pools } });
  const log = memoryLog();
  const r = reader(t, server, { log });
  // The next read after a change: the one after it starts only once it counted.
  const next = async () => {
    const at = server.requests.length;
    await until(() => server.requests.length >= at + 2, 5_000, 'two reads');
  };
  await until(() => stateOf(r) === 'answered', 5_000, 'the first answer');
  assert.equal(r.places('pool:Finance', 0), 2);
  for (const [what, body] of [['readOnly false', { readOnly: false, pools }], ['readOnly missing', { pools }]]) {
    await next();
    assert.equal(stateOf(r), 'answered', `${what}: answered before`);
    server.answer = () => ({ body });
    await next();
    // At the first read, with a good answer of a moment ago: not kept for 15 s.
    assert.equal(stateOf(r), 'refused', `${what}: refused at the first read`);
    assert.equal(r.places('pool:Finance', 0), 0, `${what}: nothing is handed out`);
    assert.equal(r.places('pool:hr', 0), 0, `${what}: to no pool`);
    assert.deepEqual(r.view('pool:Finance', 5, 0), { followed: true, machinesOnline: null, mayRunNow: 0, state: 'refused', stateText: KEY_NOT_READ_ONLY_TEXT }, what);
    server.answer = () => ({ body: { readOnly: true, pools } });
    await until(() => stateOf(r) === 'answered', 5_000, `${what}: answered again`);
    assert.equal(r.places('pool:Finance', 0), 2);
  }
  assert.deepEqual(linesOf(log), [
    ['info', 'answered', null, undefined],
    ['warn', 'refused', 'answered', 'key_not_read_only'],
    ['info', 'answered', 'refused', undefined],
    ['warn', 'refused', 'answered', 'key_not_read_only'],
    ['info', 'answered', 'refused', undefined],
  ]);
  // The log line says what to do; the key is never in it.
  const refusal = log.entries().find((e) => e.feeds === 'pool:Finance' && e.reason === 'key_not_read_only');
  assert.match(refusal.msg, /the key in RPA_QUEUE_CONTROL_KEY_FILE is not a read-only key \(control key create --read-only --pools <names> makes one\)/);
  assert.match(KEY_NOT_READ_ONLY_TEXT, /^The key in RPA_QUEUE_CONTROL_KEY_FILE is not a read-only key, and RPA Queue takes a read-only key only: /);
  assert.notEqual(KEY_NOT_READ_ONLY_TEXT, STATE_TEXTS.refused, 'a 401 or 403 keeps its own sentence');
  const text = log.text();
  for (const secret of [KEY, KEY_TAIL]) assert.ok(!text.includes(secret), 'no key in the log');
});

test('two replicas of RPA Control, one answering not_leader: the pool stays answered, no warning, and a machine that comes back wakes the claims', async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  let pools = [entry('Finance', 1, 0), entry('hr', 1, 1)];
  let n = 0;
  // Every other request reaches the replica that does not lead.
  server.answer = () => (n++ % 2 === 1 ? { status: 503, headers: { 'retry-after': '1' }, body: { error: 'not_leader', message: MARKER } } : { body: { readOnly: true, pools } });
  const log = memoryLog();
  const r = reader(t, server, { log });
  const rises = [];
  r.onRise((target) => rises.push(target));
  await until(() => stateOf(r) === 'answered', 5_000, 'the first answer');
  assert.equal(r.places('pool:Finance', 0), 0, 'the machine is busy');
  const watch = async (reads) => {
    const at = server.requests.length;
    await until(() => {
      assert.equal(stateOf(r), 'answered', 'never leaves answered');
      return server.requests.length >= at + reads;
    }, 5_000, `${reads} reads`);
  };
  await watch(10);
  assert.deepEqual(rises, ['pool:Finance', 'pool:hr'], 'the first answer, once each');
  // The machine is free again: one wake, and a claim then has its place, whichever replica the reads reach.
  pools = [entry('Finance', 1, 1), entry('hr', 1, 1)];
  await until(() => r.places('pool:Finance', 0) === 1, 5_000, 'the place');
  await watch(10);
  assert.equal(r.places('pool:Finance', 0), 1);
  assert.deepEqual(rises, ['pool:Finance', 'pool:hr', 'pool:Finance']);
  assert.ok(server.requests.length >= 20 && n >= 20);
  assert.ok(!log.entries().some((e) => e.level === 'warn'), log.text());
  assert.deepEqual(linesOf(log), [['info', 'answered', null, undefined]]);
});

test('after a read that ends unreachable the next one comes after retryMs; after any other, after intervalMs', async (t) => {
  const answer = parseAnswer(Buffer.from(JSON.stringify({ readOnly: true, pools: [entry('Finance', 1, 1)] })));
  const failed = { state: 'unreachable', reason: 'HTTP 503' };
  // The outcome of each read in turn: unreachable with no answer to keep, answered, unreachable with the answer kept, refused.
  const outcomes = [failed, answer, failed, { state: 'refused', reason: 'HTTP 401' }, answer];
  const at = [];
  const request = async () => {
    at.push(performance.now());
    return outcomes[Math.min(at.length - 1, outcomes.length - 1)];
  };
  const r = reader(t, undefined, { request, times: { intervalMs: 1_000, retryMs: 20 } });
  await until(() => at.length >= 5, 5_000, 'five reads');
  const gaps = at.slice(1, 5).map((v, i) => v - at[i]);
  assert.ok(gaps[0] < 500, `after the first read failed: ${gaps[0]} ms`);
  assert.ok(gaps[1] >= 990, `after a good answer: ${gaps[1]} ms`);
  assert.ok(gaps[2] < 500, `after a failed read with a good answer kept: ${gaps[2]} ms`);
  assert.ok(gaps[3] >= 990, `after a refusal: ${gaps[3]} ms`);
  r.close();
});

test('the first read of a run fails: unreachable at once, there is no answer to keep', async (t) => {
  let asked = 0;
  const request = async () => {
    asked++;
    return { state: 'unreachable', reason: 'HTTP 503' };
  };
  const log = memoryLog();
  const r = reader(t, undefined, { log, request, times: { intervalMs: 3_600_000, retryMs: 3_600_000 } });
  await until(() => asked === 1 && stateOf(r) === 'unreachable', 5_000, 'the first read');
  assert.equal(r.places('pool:Finance', 0), 0);
  assert.deepEqual(r.view('pool:Finance', 5, 0), { followed: true, machinesOnline: null, mayRunNow: 0, state: 'unreachable', stateText: STATE_TEXTS.unreachable });
  assert.deepEqual(linesOf(log), [['warn', 'unreachable', null, 'HTTP 503']]);
  assert.equal(asked, 1);
});

test('a replica that does not lead asks nothing; once it leads it has 0 places until the first answer; it stops asking when it stops leading', async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  server.answer = () => ({ body: { readOnly: true, pools: [entry('finance', 2, 2)] } });
  const leader = fakeLeader(false);
  const r = reader(t, server, { leader, times: { ...FAST, requestTimeoutMs: 300 } });
  await sleep(300);
  assert.equal(server.requests.length, 0, 'the replica that does not lead asks nothing');
  assert.equal(r.knows, false);
  assert.equal(r.places('pool:Finance', 0), 0);
  assert.equal(stateOf(r), 'waiting');
  // It leads: the first answer is held back, and until it comes nothing is handed out.
  server.answer = () => 'hang';
  leader.set(true);
  await until(() => server.requests.length === 1, 5_000, 'the first request');
  assert.equal(r.knows, true);
  assert.equal(stateOf(r), 'waiting');
  assert.equal(r.places('pool:Finance', 0), 0, 'no answer yet');
  assert.deepEqual(r.view('pool:Finance', 5, 0), { followed: true, machinesOnline: null, mayRunNow: 0, state: 'waiting', stateText: STATE_TEXTS.waiting });
  server.answer = () => ({ body: { readOnly: true, pools: [entry('finance', 2, 2)] } });
  await until(() => stateOf(r) === 'answered', 5_000, 'an answer');
  assert.equal(r.places('pool:Finance', 0), 2);
  // It stops leading: no more requests, and nothing it had is used.
  leader.set(false);
  assert.equal(r.places('pool:Finance', 0), 0);
  assert.equal(stateOf(r), 'waiting');
  await sleep(50);
  const asked = server.requests.length;
  await sleep(300);
  assert.equal(server.requests.length, asked, 'no request after it stopped leading');
  // And after the stop, never again.
  leader.set(true);
  await until(() => server.requests.length > asked, 5_000, 'reads again when it leads again');
  r.close();
  await sleep(50);
  const closed = server.requests.length;
  leader.set(false);
  leader.set(true);
  await sleep(200);
  assert.equal(server.requests.length, closed, 'nothing after close');
});

test('a rise wakes: what a pool can take going up calls onRise; the same answer again does not', async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  let answer = { readOnly: true, pools: [entry('Finance', 0, 0)] };
  server.answer = () => ({ body: answer });
  const r = reader(t, server);
  const rises = [];
  r.onRise((target) => rises.push(target));
  const reads = async (n) => {
    const at = server.requests.length;
    await until(() => server.requests.length >= at + n, 5_000, `${n} reads`);
    await sleep(30);
  };
  await until(() => stateOf(r) === 'answered', 5_000, 'the first answer');
  await reads(3);
  assert.deepEqual(rises, ['pool:Finance'], 'the first answer, once; pool:hr is not in the answer');
  answer = { readOnly: true, pools: [entry('Finance', 1, 1)] };
  await reads(3);
  assert.deepEqual(rises, ['pool:Finance', 'pool:Finance'], 'the machine came back');
  answer = { readOnly: true, pools: [entry('Finance', 1, 0)] };
  await reads(3);
  assert.equal(rises.length, 2, 'the machine became busy: no rise');
  answer = { readOnly: true, pools: [entry('Finance', 1, 1)] };
  await reads(3);
  assert.equal(rises.length, 3, 'free again');
  answer = { readOnly: true, pools: [entry('Finance', 1, 1, 1)] };
  await reads(3);
  assert.equal(rises.length, 3, 'a run waiting: no rise');
  server.answer = () => ({ status: 401, body: {} });
  await until(() => stateOf(r) === 'refused', 5_000, 'refused');
  server.answer = () => ({ body: answer });
  await until(() => stateOf(r) === 'answered', 5_000, 'answered again');
  await reads(2);
  assert.equal(rises.length, 4, 'answered again after a refusal');
});

test('one log line per change of a pool\'s state, and never the key, an error text or the answer', async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  server.answer = () => ({ body: { readOnly: true, pools: [entry('Finance', 1, 1)], note: MARKER } });
  const log = memoryLog();
  const r = reader(t, server, { log });
  const reads = async (n) => {
    const at = server.requests.length;
    await until(() => server.requests.length >= at + n, 5_000, `${n} reads`);
    await sleep(30);
  };
  await until(() => stateOf(r) === 'answered', 5_000, 'answered');
  await reads(3);
  server.answer = () => ({ status: 401, body: { error: 'unauthorized', message: MARKER } });
  await until(() => stateOf(r) === 'refused', 5_000, 'refused');
  await reads(3);
  server.answer = () => ({ body: `${MARKER} not JSON` });
  await until(() => stateOf(r) === 'unreadable', 5_000, 'unreadable');
  await reads(3);
  server.answer = () => ({ body: { readOnly: true, pools: [entry('Finance', 1, 1)] } });
  await until(() => stateOf(r) === 'answered', 5_000, 'answered again');
  await reads(3);
  const lines = log.entries().filter((e) => e.feeds === 'pool:Finance');
  assert.deepEqual(lines.map((e) => [e.level, e.state, e.from, e.reason]), [
    ['info', 'answered', null, undefined],
    ['warn', 'refused', 'answered', 'HTTP 401'],
    ['warn', 'unreadable', 'refused', 'invalid_answer'],
    ['info', 'answered', 'unreadable', undefined],
  ]);
  assert.equal(lines[0].online, 1);
  // pool:hr is in no answer: its line says so without a reason; a refusal or an unreadable answer holds for every pool.
  assert.deepEqual(log.entries().filter((e) => e.feeds === 'pool:hr').map((e) => [e.state, e.from, 'reason' in e]), [
    ['not_in_answer', null, false],
    ['refused', 'not_in_answer', true],
    ['unreadable', 'refused', true],
    ['not_in_answer', 'unreadable', false],
  ]);
  const text = log.text();
  for (const secret of [KEY, KEY_TAIL, MARKER]) assert.ok(!text.includes(secret), `no ${secret === MARKER ? 'answer or error text' : 'key'} in the log`);
});

test('RPA Queue without RPA Control\'s address follows no pool: every pool has its limit alone, and nothing is asked', (t) => {
  const db = targetsDb();
  const r = createPoolRead({ db, log: memoryLog().log, leader: fakeLeader() });
  t.after(() => r.close());
  assert.equal(r.following, false);
  assert.equal(r.knows, true);
  assert.equal(r.places('pool:Finance', 3), Infinity);
  assert.deepEqual(r.view('pool:Finance', 3, 1), { followed: false, machinesOnline: null, mayRunNow: 3, state: 'not_followed', stateText: STATE_TEXTS.not_followed });
  assert.deepEqual(r.view('browser', 2, 0), { followed: false, machinesOnline: null, mayRunNow: 2 });
  assert.equal(db.queries, 0, 'no read of anything');
  assert.match(STATE_TEXTS.not_followed, /RPA_QUEUE_CONTROL_URL is not set/);
});

test('readPools: the key goes in the Authorization header alone, to /v1/pools of the address, and an answer is read in full', async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  server.answer = () => ({ body: { readOnly: true, pools: [entry('finance', 4, 1, 1)] } });
  const out = await readPools({ url: server.url, key: KEY, ca: CA.cert }, { timeoutMs: 2_000, maxBytes: 65_536 });
  assert.equal(out.state, 'answered');
  assert.deepEqual(out.pools.get('finance'), { pool: 'finance', online: 4, free: 1, runsWaiting: 1 });
  assert.deepEqual(server.requests, [{ method: 'GET', path: '/v1/pools', authorization: `Bearer ${KEY}` }]);
  // A signal that aborts ends it, as the end of a lead does.
  server.answer = () => 'hang';
  const controller = new AbortController();
  const pending = readPools({ url: server.url, key: KEY, ca: CA.cert }, { timeoutMs: 10_000, maxBytes: 65_536, signal: controller.signal });
  await until(() => server.requests.length === 2, 5_000, 'the second request');
  controller.abort();
  assert.equal((await pending).state, 'unreachable');
});

/** A stand-in pool for the metrics read: the feeds' counts, and nothing else of note. */
function metricsPool(feeds) {
  return {
    async connect() {
      return {
        async query({ text }) {
          if (/^(BEGIN|SET LOCAL|COMMIT)/.test(text)) return { rows: [] };
          if (text === TARGET_COUNTS_SQL) return { rows: feeds };
          if (/FROM audit_outbox/.test(text)) return { rows: [{ pending: 0, abandoned: 0, lag: null }] };
          return { rows: [] };
        },
        release() {},
      };
    },
  };
}

test('metrics: what may run now for every thing fed, and whether a followed pool\'s read is good; none on a replica that does not lead', async (t) => {
  const feeds = [
    { name: 'browser', run_limit: 4, set_at: new Date(), set_by: 'admin-key', queues: ['web'], in_progress: '1', ready: '0' },
    { name: 'pool:Finance', run_limit: 3, set_at: new Date(), set_by: 'admin-key', queues: ['payroll'], in_progress: '0', ready: '2' },
    { name: 'pool:hr', run_limit: 2, set_at: new Date(), set_by: 'admin-key', queues: ['people'], in_progress: '0', ready: '1' },
  ];
  const answer = parseAnswer(Buffer.from(JSON.stringify({ readOnly: true, pools: [entry('finance', 1, 1)] })));
  const leader = fakeLeader();
  const r = reader(t, undefined, { leader, request: async () => answer, times: { intervalMs: 3_600_000 } });
  await until(() => stateOf(r) === 'answered', 5_000, 'the first answer');
  const metrics = createMetrics({ pool: metricsPool(feeds), cacheMs: 0, machines: false, feeds: true, prefix: ROLES.queue.metricsPrefix, follow: r });
  const text = await metrics.render();
  assert.match(text, /^# TYPE rpa_queue_feeds_may_run gauge$/m);
  assert.match(text, /^# TYPE rpa_queue_feeds_read_up gauge$/m);
  assert.match(text, /^rpa_queue_feeds_may_run\{feeds="browser"\} 4$/m);
  assert.match(text, /^rpa_queue_feeds_may_run\{feeds="pool:Finance"\} 1$/m, 'one machine online and free, under the limit of 3');
  assert.match(text, /^rpa_queue_feeds_may_run\{feeds="pool:hr"\} 0$/m, 'not in the answer');
  assert.match(text, /^rpa_queue_feeds_read_up\{feeds="pool:Finance"\} 1$/m);
  assert.match(text, /^rpa_queue_feeds_read_up\{feeds="pool:hr"\} 0$/m);
  assert.doesNotMatch(text, /rpa_queue_feeds_read_up\{feeds="browser"\}/, 'the browser service is never followed');
  // The replica that does not lead says nothing of them.
  leader.set(false);
  const other = await metrics.render();
  assert.match(other, /^# TYPE rpa_queue_feeds_may_run gauge$/m);
  assert.doesNotMatch(other, /^rpa_queue_feeds_(?:may_run|read_up)\{/m);
  assert.match(other, /^rpa_queue_feeds_limit\{feeds="pool:Finance"\} 3$/m, 'the database\'s series stay');
  // Without RPA Control's address: the limit, and no followed pool.
  const plain = await createMetrics({ pool: metricsPool(feeds), cacheMs: 0, machines: false, feeds: true, prefix: ROLES.queue.metricsPrefix }).render();
  assert.match(plain, /^rpa_queue_feeds_may_run\{feeds="pool:Finance"\} 3$/m);
  assert.doesNotMatch(plain, /^rpa_queue_feeds_read_up\{/m);
});

// ---- With a database

const ADMIN_KEY = issueSecret('adminKey').secret;

/** RPA Queue's settings, with RPA Control's address and the key bound to it, and a private CA. */
function settings(controlUrl) {
  const files = {
    '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`,
    '/run/secrets/admin-key': ADMIN_KEY,
    '/run/secrets/control-key': `${KEY}@${controlUrl.slice('https://'.length)}\n`,
    '/run/secrets/control-ca.pem': CA.cert,
    [METRICS_TOKEN_PATH]: TEST_METRICS_TOKEN,
  };
  return loadConfig(
    {
      RPA_QUEUE_PUBLIC_HOSTS: 'rpa-queue.example.com',
      RPA_QUEUE_DATABASE_URL_FILE: '/run/secrets/db-url',
      RPA_QUEUE_ADMIN_KEY_FILE: '/run/secrets/admin-key',
      RPA_QUEUE_ADMIN_KEY_EXPIRES: '2999-01-01T00:00:00Z',
      RPA_QUEUE_METRICS_TOKEN_FILE: METRICS_TOKEN_PATH,
      RPA_QUEUE_CONTROL_URL: controlUrl,
      RPA_QUEUE_CONTROL_KEY_FILE: '/run/secrets/control-key',
      RPA_QUEUE_CONTROL_CA_FILE: '/run/secrets/control-ca.pem',
    },
    { readFile: (path) => files[path], role: ROLES.queue },
  );
}

async function call(base, method, path, { auth = ADMIN_KEY, body } = {}) {
  const headers = {};
  if (auth !== undefined) headers.Authorization = `Bearer ${auth}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

function poolFor(name, max) {
  const u = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
  u.pathname = `/${name}`;
  return createPool({ connectionString: u.toString(), poolMax: max }, { log: memoryLog().log });
}

test('through the service: nothing handed out and nothing spent while the pool\'s machine is off; it comes back and takes the waiting claim at once, with every other read answered not_leader', { skip: dbSkip, timeout: 60_000 }, async (t) => {
  const server = await standIn();
  t.after(() => server.stop());
  let pools = [entry('finance', 0, 0)];
  // RPA Control as two replicas behind one address: every other request reaches the one that does not lead.
  let n = 0;
  server.answer = () => (n++ % 2 === 1 ? { status: 503, headers: { 'retry-after': '1' }, body: { error: 'not_leader', message: MARKER } } : { body: { readOnly: true, pools } });
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role: ROLES.queue });
    const p = poolFor(name, 4);
    const log = memoryLog();
    const control = createControl({
      config: settings(server.url), pool: p, log: log.log, deliverAudit: false, metrics: { cacheMs: 0 }, queues: { claimGraceMs: 100 }, poolRead: { times: { intervalMs: 50 } },
    });
    try {
      await control.listen(LOOPBACK);
      const admin = control.address('admin');
      const service = control.address('service');
      for (const [queue, feeds, limit] of [['payroll', 'pool:finance', 3], ['web', 'browser', 2]]) {
        const r = await call(admin, 'POST', '/v1/admin/queues', { body: { name: queue, feeds, limit } });
        assert.equal(r.status, 201, r.text);
      }
      const key = (await createClientKey(pool, { name: 'n8n', queues: ['payroll', 'web'], by: ADMIN_KEY_ACTOR })).secret;
      const svc = async (path, body) => {
        const r = await call(service, 'POST', path, { auth: key, body });
        assert.equal(r.status, 200, `${path}: ${r.text}`);
        return r.json;
      };
      const claim = async (queue, { waitMs = 0, watcher = 'w1' } = {}) => (await svc(`/v1/queues/${queue}/next`, { max: 10, waitMs, lockSeconds: 600, watcher, limit: 100 })).items;
      await svc('/v1/queues/payroll/items', { items: [{ payload: { n: 1 } }, { payload: { n: 2 } }] });
      await svc('/v1/queues/web/items', { items: [{ payload: {} }] });
      await until(() => control.poolRead.view('pool:finance', 3, 0).state === 'answered', 5_000, 'the first answer');
      assert.ok(server.requests.every((q) => q.authorization === `Bearer ${KEY}` && q.path === '/v1/pools'));

      // The machine is off: nothing is handed out, and the items are as they were (no attempt, no deferral).
      assert.deepEqual(await claim('payroll'), []);
      const untouched = (await pool.query("SELECT status, attempts, deferrals FROM items WHERE queue = 'payroll' ORDER BY id")).rows;
      assert.deepEqual(untouched, [{ status: 'new', attempts: 0, deferrals: 0 }, { status: 'new', attempts: 0, deferrals: 0 }]);
      // The browser service has its limit alone.
      assert.equal((await claim('web')).length, 1);
      const listed = (await call(admin, 'GET', '/v1/admin/feeds')).json.feeds;
      const browser = listed.find((f) => f.feeds === 'browser');
      const finance = listed.find((f) => f.feeds === 'pool:finance');
      assert.deepEqual([browser.limit, browser.inProgress, browser.ready, browser.queues, browser.followed, browser.machinesOnline, browser.mayRunNow, 'state' in browser], [2, 1, 0, ['web'], false, null, 2, false]);
      assert.deepEqual([finance.limit, finance.inProgress, finance.ready, finance.queues, finance.followed, finance.machinesOnline, finance.mayRunNow, finance.state, 'stateText' in finance],
        [3, 0, 2, ['payroll'], true, 0, 0, 'answered', false]);
      let metrics = (await getMetrics(admin)).body;
      assert.match(metrics, /^rpa_queue_feeds_may_run\{feeds="pool:finance"\} 0$/m);
      assert.match(metrics, /^rpa_queue_feeds_read_up\{feeds="pool:finance"\} 1$/m);
      assert.match(metrics, /^rpa_queue_feeds_may_run\{feeds="browser"\} 2$/m);

      // A claim waits; the machine comes back: the claim gets an item within about one interval, not after its wait.
      const waiting = claim('payroll', { waitMs: 20_000, watcher: 'w2' });
      await until(() => control.queues.takingPart('pool:finance').payroll > 0, 5_000, 'the claim waits with room');
      const t0 = Date.now();
      pools = [entry('finance', 1, 1)];
      const got = await waiting;
      assert.equal(got.length, 1, 'one machine: one item');
      assert.ok(Date.now() - t0 < 2_000, `taken in ${Date.now() - t0} ms`);
      // RPA Control now says the machine is busy (with this item): nothing more.
      pools = [entry('finance', 1, 0)];
      await sleep(200);
      assert.deepEqual(await claim('payroll', { watcher: 'w3' }), []);
      metrics = (await getMetrics(admin)).body;
      assert.match(metrics, /^rpa_queue_feeds_may_run\{feeds="pool:finance"\} 1$/m);
      assert.match(metrics, /^rpa_queue_feeds_read_up\{feeds="pool:finance"\} 1$/m, 'the reads that reached the replica that does not lead changed nothing');
      assert.ok(n >= 4, `${n} requests`);
      assert.ok(!log.entries().some((e) => e.feeds === 'pool:finance' && e.level === 'warn'), log.text());

      // The key is refused: the state in words, 0 places, and the run in progress goes on.
      server.answer = () => ({ status: 401, body: { error: 'unauthorized', message: MARKER } });
      await until(() => control.poolRead.view('pool:finance', 3, 1).state === 'refused', 5_000, 'refused');
      const refused = (await call(admin, 'GET', '/v1/admin/feeds')).json.feeds.find((f) => f.feeds === 'pool:finance');
      assert.deepEqual([refused.followed, refused.machinesOnline, refused.mayRunNow, refused.state, refused.stateText], [true, null, 0, 'refused', STATE_TEXTS.refused]);
      metrics = (await getMetrics(admin)).body;
      assert.match(metrics, /^rpa_queue_feeds_read_up\{feeds="pool:finance"\} 0$/m);
      const done = await call(service, 'POST', `/v1/items/${got[0].id}/complete`, { auth: key, body: { lockToken: got[0].lockToken, outcome: 'done' } });
      assert.equal(done.status, 200, 'a lower number stops no run');
      assert.deepEqual(await claim('payroll', { watcher: 'w4' }), [], 'nothing handed out while refused');
      const left = (await pool.query("SELECT status, attempts, deferrals FROM items WHERE queue = 'payroll' AND status <> 'done'")).rows;
      assert.deepEqual(left, [{ status: 'new', attempts: 0, deferrals: 0 }], 'the item left waits, untouched');
      const text = log.text();
      assert.ok(!text.includes(KEY_TAIL) && !text.includes(MARKER), 'no key and no answer in the log');
      assert.ok(log.entries().some((e) => e.feeds === 'pool:finance' && e.state === 'refused' && e.reason === 'HTTP 401'));
    } finally {
      await control.close(0);
      await p.end();
    }
  });
});
