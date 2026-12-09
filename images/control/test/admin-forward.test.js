// Admin requests on any replica: the admin listener of the replica that does not lead passes them on to the leader in
// an encrypted envelope and returns its answer. On the wire between the replicas there is no credential, path, body or
// answer in the clear; a tampered, replayed, stale, other-term or other-key envelope runs nothing; a target that is not
// a replica gets nothing readable and its answer is refused; the caller's address reaches the leader's handlers only
// through the envelope; a hop is never passed on again; no leader, a target not allowed and a leader that hangs give
// 503 not_leader within the time limit; the shared key, envelopes and header values are in no log line or audit event.
// Before it passes anything on, the replica that does not lead checks it itself: an admin request without a valid admin
// key gets the leader's 401 there, and a console request that is not a sign-in route and has no session cookie of the
// console's form gets the leader's redirect to sign-in or 401 there; /healthz and /metrics stay local, with their tokens.
//
// The tests without a database run two or three controls on one stand-in database (the leader row and the key are
// what the test sets). They all listen on 127.0.0.1, so they pass acceptTarget (the one test seam) to allow the
// loopback and other ports; the rule itself (targetAllowed) is tested on its own and on a replica without the seam.
// The caller's address is told apart from the replica's by a trusted proxy: the replica that passes requests on trusts
// 127.0.0.1, so a caller's X-Forwarded-For is its address there; the leader trusts no proxy. The tests with a database
// (skipped without RPA_CONTROL_TEST_DATABASE_URL; CI's control-db job runs them, direct and through PgBouncer) use the
// real lease, leader row, key table and audit outbox. Forwarding is the same in both images; the tests whose request
// makes a work queue run as RPA Queue (role.mjs), since RPA Control makes none, and the others as RPA Control.
// With a certificate and an admin listener that is not loopback-only, the hop is HTTPS: one test runs two replicas so,
// and checks that the wire shows not even the hop's path, and that a target with another certificate gets nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { connect, createServer as createNetServer } from 'node:net';
import {
  advertisedAdminAddress, envelopeAad, envelopeKeys, FORWARD, HOP_PATH, open, parseAdminAddress, seal, targetAllowed,
} from '../src/admin-forward.mjs';
import { loadConfig } from '../src/config.mjs';
import { ROLES } from '../src/role.mjs';
import { migrate } from '../src/db.mjs';
import { createLeader } from '../src/leader.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { createControl, createPool } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { get, getMetrics, LOOPBACK, memoryLog, METRICS_TOKEN_PATH, TEST_METRICS_TOKEN, TEST_PASSWORD, withToken } from './service-helpers.js';
import { testCertificate } from './tls-helpers.js';

const ADMIN_KEY = issueSecret('adminKey').secret;
const CALLER = '203.0.113.7';
const ANY_TARGET = { acceptTarget: () => true };

/**
 * Settings with an admin key, read for role (RPA Control unless given); env adds to them, with the role's prefix;
 * extraFiles adds files the settings can name (a certificate and its key).
 */
function adminConfig(env = {}, role = ROLES.control, extraFiles = {}) {
  const P = role.settingsPrefix;
  const files = {
    '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`, '/run/secrets/admin-key': ADMIN_KEY,
    [METRICS_TOKEN_PATH]: TEST_METRICS_TOKEN, '/run/secrets/oidc-secret': 'console-client-secret', ...extraFiles,
  };
  return loadConfig(
    {
      [`${P}PUBLIC_HOSTS`]: 'rpa.example.com',
      [`${P}DATABASE_URL_FILE`]: '/run/secrets/db-url',
      [`${P}ADMIN_KEY_FILE`]: '/run/secrets/admin-key',
      [`${P}ADMIN_KEY_EXPIRES`]: '2999-01-01T00:00:00Z',
      [`${P}METRICS_TOKEN_FILE`]: METRICS_TOKEN_PATH,
      ...env,
    },
    { readFile: (path) => files[path], role },
  );
}

/** One stand-in database for every replica: the leader row and the key as the test sets them, and what was written. */
function sharedDatabase() {
  const db = { row: undefined, key: randomBytes(32), events: [], queues: [] };
  const query = async (q, values) => {
    const text = typeof q === 'string' ? q : q.text;
    const v = values ?? q.values ?? [];
    if (text.includes('FROM forward_key')) return { rows: db.key ? [{ key: db.key }] : [] };
    if (text.includes('INSERT INTO forward_key')) {
      db.key ??= v[0];
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('FROM leader')) return { rows: db.row ? [db.row] : [] };
    if (text.includes('INSERT INTO audit_outbox')) {
      db.events.push(JSON.parse(v[2]));
      return { rows: [{ source_seq: String(db.events.length - 1) }] };
    }
    // What a new queue feeds (targets.mjs ensureTarget), as RETURNING gives it: nothing fed it before.
    if (text.includes('INSERT INTO queue_targets')) return { rows: [{ name: v[0], kind: v[1], pool: v[2], run_limit: v[3], set_at: new Date(0), set_by: v[4] }] };
    if (text.includes('INSERT INTO queues')) {
      db.queues.push(v[0]);
      return { rows: [{ name: v[0], created_at: new Date(0) }] };
    }
    if (text.includes('FROM queues')) return { rows: [{ name: 'invoices', created_at: new Date(0) }] };
    // The pool list's read of the machines table (admin.mjs listPools): two active machines of Finance.
    if (text.includes('FROM machines GROUP BY')) return { rows: [{ key: 'finance', pool: 'Finance', active: 2, enrolled: 2 }] };
    if (text.includes('INSERT INTO client_keys')) {
      // The row as RETURNING gives it: one value, no expiry, nothing revoked.
      const at = new Date(0);
      return {
        rows: [{
          id: randomUUID(), name: v[1], pools: v[2], queues: v[3], audit: v[4], read_pools: v[7], created_at: at, expires_at: null, revoked_at: null, created_by: v[6],
          value_id: randomUUID(), value_created_at: at, expired: false, next_value_id: null, next_created_at: null, next_expires_at: null, next_expired: false,
        }],
      };
    }
    return { rows: [], rowCount: 0 };
  };
  db.pool = { query, connect: async () => ({ query, release() {} }), end: async () => {} };
  return db;
}

/** A replica on the shared database whose leadership the test switches (state.leading); it leads under epoch 1. */
async function replica(db, name, { leading = false, env = {}, forward = ANY_TARGET, role, files } = {}) {
  const state = { leading };
  const leader = { holder: `test-host/${name}`, epoch: 1, isLeader: () => state.leading, fenced: db.pool, subscribe: () => () => {}, start: async () => {}, release: async () => {}, close: () => {} };
  const mem = memoryLog();
  const control = createControl({ config: adminConfig(env, role, files), pool: db.pool, log: mem.log, leader, deliverAudit: false, forward });
  await control.listen(LOOPBACK);
  const admin = control.address('admin');
  const requests = () => mem.entries().filter((e) => e.msg === 'request' && e.path.startsWith('/v1/admin') && e.path !== HOP_PATH).length;
  return { name, state, control, admin, mem, requests, adminAddress: admin.replace(/^https?:\/\//, ''), holder: leader.holder, port: Number(new URL(admin).port) };
}

/** The leader row as a live leader of `r` (epoch 1) leaves it; `address` instead of its own. */
const leads = (db, r, address = r.adminAddress) => {
  db.row = { holder: r.holder, epoch: '1', admin_address: address };
};

/** key: the admin key sent (null: none). */
async function call(base, method, path, { key = ADMIN_KEY, body, headers = {} } = {}) {
  const h = { ...headers };
  if (key !== null) h.Authorization = `Bearer ${key}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

/** The addresses the leader's refused-request count holds once its window is written. */
async function refusedAddresses(r, db) {
  await r.control.audit.flushRefused();
  return db.events.filter((x) => x.event === 'key.use' && x.outcome === 'refused').at(-1)?.addresses;
}

async function closeAll(...rs) {
  for (const r of rs) await r.control.close(0);
}

const notLeader = (r) => [r.status, r.headers.get('retry-after'), JSON.parse(r.text).error];

/** A TCP proxy to port that keeps every byte both ways. */
async function tap(port) {
  const bytes = [];
  const server = createNetServer((client) => {
    const up = connect(port, '127.0.0.1');
    client.on('data', (d) => {
      bytes.push(d);
      up.write(d);
    });
    up.on('data', (d) => {
      bytes.push(d);
      client.write(d);
    });
    for (const s of [client, up]) s.on('error', () => {});
    client.on('close', () => up.destroy());
    up.on('close', () => client.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { address: `127.0.0.1:${server.address().port}`, text: () => Buffer.concat(bytes).toString('latin1'), close: () => server.close() };
}

/** A request envelope as a replica makes it for leader `r` (epoch 1), under shared key; fields override. */
function envelope(shared, r, fields = {}, term = { holder: r.holder, epoch: '1' }) {
  const body = Buffer.from(JSON.stringify({ name: 'payroll', feeds: 'browser', limit: 2 }));
  const value = { m: 'POST', t: '/v1/admin/queues', h: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' }, b: body.toString('base64'), a: CALLER, at: Date.now(), ...fields };
  return seal(envelopeKeys(shared).request, envelopeAad('request', term), value);
}

async function hop(r, bytes) {
  const res = await fetch(`${r.admin}${HOP_PATH}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
}

// ---- without a database

test('an admin request to the replica that does not lead is answered by the leader, body and all', async () => {
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true, role: ROLES.queue });
  const b = await replica(db, 'b', { role: ROLES.queue });
  try {
    leads(db, a);
    const list = await call(b.admin, 'GET', '/v1/admin/queues');
    assert.equal(list.status, 200);
    assert.deepEqual(JSON.parse(list.text), { queues: [{ name: 'invoices', createdAt: '1970-01-01T00:00:00.000Z' }] });
    assert.equal(list.headers.get('cache-control'), 'no-store');
    const made = await call(b.admin, 'POST', '/v1/admin/queues', { body: { name: 'payroll', feeds: 'browser', limit: 2 } });
    assert.equal(made.status, 201, made.text);
    assert.deepEqual(db.queues, ['payroll'], 'the body reached the leader');
    assert.equal(a.requests(), 2, 'the leader ran both');
    // /healthz and /metrics stay local, each with its own token; without it, 401 here.
    assert.equal((await get(b.admin, '/healthz', withToken(b.control.healthToken))).status, 200);
    assert.match((await getMetrics(b.admin)).body, /^rpa_queue_leader 0$/m);
    assert.equal((await call(b.admin, 'GET', '/healthz', { key: null })).status, 401);
    assert.equal((await call(b.admin, 'GET', '/metrics')).status, 401, 'the admin key does not open /metrics');
    assert.equal((await get(b.admin, '/healthz', withToken(a.control.healthToken))).status, 401, 'nor the other replica\'s health token');
    assert.equal(a.requests(), 2);
    // The service listener does not pass anything on.
    const svc = await call(b.control.address('service'), 'POST', '/v1/queues/invoices/items', { body: { items: [] }, headers: { Authorization: 'Bearer rpa_ck_x' } });
    assert.deepEqual([svc.status, JSON.parse(svc.text).error], [503, 'not_leader']);
  } finally {
    await closeAll(a, b);
  }
});

test('the pool list asked of the replica that does not lead comes from the leader, with the machines and waits the leader holds', async () => {
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true });
  const b = await replica(db, 'b');
  const leg = () => ({ send() {}, end() {}, probe: async () => false });
  try {
    leads(db, a);
    // A holds a free machine of Finance. B holds one of another pool: an answer of B's own would show it.
    a.control.registry.attach({ machineId: 'm-a', name: 'PC-A', pool: 'Finance', leg: leg() }, a.control.registry.dropCount('m-a'));
    a.control.registry.heartbeat('m-a', { version: '0.4.0', busy: false });
    b.control.registry.attach({ machineId: 'm-b', name: 'PC-B', pool: 'Other', leg: leg() }, b.control.registry.dropCount('m-b'));
    b.control.registry.heartbeat('m-b', { version: '0.4.0', busy: false });
    const r = await call(b.admin, 'GET', '/v1/admin/pools');
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.text), { pools: [{ pool: 'Finance', active: 2, online: 1, free: 1, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null }] });
    assert.equal(a.requests(), 1, 'the leader ran it');
    // With no leader to pass it on to, B refuses: never its own numbers.
    db.row = undefined;
    assert.deepEqual(notLeader(await call(b.admin, 'GET', '/v1/admin/pools')), [503, '1', 'not_leader']);
  } finally {
    await closeAll(a, b);
  }
});

test('on the wire between the replicas there is no credential, path, body or answer in the clear', async () => {
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true });
  const b = await replica(db, 'b');
  const wire = await tap(a.port);
  try {
    leads(db, a, wire.address);
    const made = await call(b.admin, 'POST', '/v1/admin/client-keys', { body: { name: 'n8n-prod', pools: ['finance'] }, headers: { Cookie: 'rpa_session=s3cr3t-cookie' } });
    assert.equal(made.status, 201);
    const clientKey = JSON.parse(made.text).clientKey;
    assert.match(clientKey, /^rpa_ck_/);
    const seen = wire.text();
    assert.ok(seen.includes(`POST ${HOP_PATH} `), 'one POST to the hop path');
    for (const secret of [ADMIN_KEY, 'Bearer', 'rpa_session', 's3cr3t-cookie', '/v1/admin/client-keys', 'n8n-prod', 'finance', clientKey, clientKey.split('@')[0], 'rpa_ck_']) {
      assert.ok(!seen.includes(secret), `${secret.slice(0, 12)}... is not on the wire`);
    }
    // Nor in base64 (the envelope's plaintext carries the body so).
    assert.ok(!seen.includes(Buffer.from('{"name":"n8n-prod"').toString('base64').slice(0, 16)));
  } finally {
    await closeAll(a, b);
    wire.close();
  }
});

/** How many hops the leader `r` was asked to run. */
const hops = (r) => r.mem.entries().filter((e) => e.msg === 'request' && e.path === HOP_PATH).length;

/** An admin API request over HTTPS that trusts `ca` alone and checks the name rpa.example.com; key as for call(). */
function callTls(base, method, path, { ca, key = ADMIN_KEY, body, headers = {} }) {
  const { hostname, port } = new URL(base);
  const h = { ...headers };
  if (key !== null) h.Authorization = `Bearer ${key}`;
  const text = body === undefined ? undefined : JSON.stringify(body);
  if (text !== undefined) Object.assign(h, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)) });
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host: hostname, port, method, path, headers: h, ca, servername: 'rpa.example.com', agent: false }, (res) => {
      let answer = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (answer += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: new Headers(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), text: answer }));
    });
    req.on('error', reject);
    req.end(text);
  });
}

test('with a certificate and the admin listeners on every address the hop is HTTPS: it works, the wire shows nothing in clear, and a target with another certificate gets nothing', async () => {
  // DNS names only, as entrypoint.sh init makes them: the hop goes to an IP address and checks the first public host.
  const served = testCertificate('rpa.example.com', { ip: false });
  const other = testCertificate('rpa.example.com', { ip: false });
  const files = { '/run/secrets/tls_cert.pem': served.cert, '/run/secrets/tls_key.pem': served.key };
  const env = { RPA_CONTROL_TLS_CERT_FILE: '/run/secrets/tls_cert.pem', RPA_CONTROL_TLS_KEY_FILE: '/run/secrets/tls_key.pem', RPA_CONTROL_ADMIN_LISTEN: '9444' };
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true, env, files });
  const b = await replica(db, 'b', { env, files });
  const wire = await tap(a.port);
  let received = 0;
  const impostor = createHttpsServer({ cert: other.cert, key: other.key }, (req, res) => {
    received++;
    res.end();
  });
  await new Promise((r) => impostor.listen(0, '127.0.0.1', r));
  try {
    for (const r of [a, b]) assert.match(r.admin, /^https:\/\/127\.0\.0\.1:\d+$/, `${r.name}: the admin listener serves TLS`);
    leads(db, a, wire.address);
    const made = await callTls(b.admin, 'POST', '/v1/admin/client-keys', { ca: served.cert, body: { name: 'n8n-prod', pools: ['finance'] }, headers: { Cookie: 'rpa_session=s3cr3t-cookie' } });
    assert.equal(made.status, 201, made.text);
    const clientKey = JSON.parse(made.text).clientKey;
    assert.match(clientKey, /^rpa_ck_/);
    assert.equal(a.requests(), 1, 'the leader ran it, over its in-memory connection');
    assert.equal(hops(a), 1);
    const seen = wire.text();
    assert.equal(seen.charCodeAt(0), 0x16, 'the hop starts with a TLS handshake');
    for (const secret of [HOP_PATH, 'POST ', 'HTTP/1.1', ADMIN_KEY, 'Bearer', 'rpa_session', 's3cr3t-cookie', '/v1/admin/client-keys', 'n8n-prod', 'finance', clientKey, 'rpa_ck_']) {
      assert.ok(!seen.includes(secret), `${secret.slice(0, 12)}... is not on the wire`);
    }
    // A target that presents another certificate for the same name: the hop stops in the handshake, nothing is sent.
    db.row = { holder: 'test-host/a', epoch: '1', admin_address: `127.0.0.1:${impostor.address().port}` };
    assert.deepEqual(notLeader(await callTls(b.admin, 'GET', '/v1/admin/client-keys', { ca: served.cert })), [503, '1', 'not_leader']);
    assert.equal(received, 0, 'the impostor got no request');
    const unanswered = b.mem.entries().filter((e) => e.msg === 'the replica that leads did not answer an admin request passed on to it');
    assert.equal(unanswered.length, 1);
    assert.equal(typeof unanswered[0].error.code, 'string', 'the error code says why');
    assert.ok(!b.mem.text().includes('BEGIN') && !a.mem.text().includes('BEGIN'), 'no certificate or key in a log line');
  } finally {
    await closeAll(a, b);
    wire.close();
    impostor.close();
  }
});

test('a wrong admin key is refused by the replica that does not lead exactly as by the leader, before anything is passed on, and each counts its caller\'s address', async () => {
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true });
  const b = await replica(db, 'b', { env: { RPA_CONTROL_TRUSTED_PROXIES: '127.0.0.1' } });
  try {
    leads(db, a);
    const wrong = issueSecret('adminKey').secret;
    const direct = await call(a.admin, 'GET', '/v1/admin/tokens', { key: wrong });
    const through = await call(b.admin, 'GET', '/v1/admin/tokens', { key: wrong, headers: { 'X-Forwarded-For': CALLER } });
    assert.equal(through.status, 401);
    assert.equal(through.text, direct.text);
    assert.equal(through.headers.get('www-authenticate'), direct.headers.get('www-authenticate'));
    assert.equal((await call(b.admin, 'POST', '/v1/admin/client-keys', { key: null, body: { name: 'x' }, headers: { 'X-Forwarded-For': CALLER } })).status, 401, 'no key: 401 on that replica too');
    for (const key of [`rpa_ck_${'Mz'.repeat(21)}M`, TEST_METRICS_TOKEN, b.control.healthToken]) {
      assert.equal((await call(b.admin, 'GET', '/v1/admin/tokens', { key, headers: { 'X-Forwarded-For': CALLER } })).status, 401, 'no other credential opens the admin API');
    }
    assert.equal(hops(a), 0, 'nothing was passed on');
    assert.deepEqual(await refusedAddresses(a, db), ['127.0.0.1'], 'the leader counted its direct caller');
    assert.deepEqual(await refusedAddresses(b, db), [CALLER], 'the other replica counted the caller behind its trusted proxy');
    // From outside, no header sets the address: the old forwarding headers and any other are ignored.
    await call(a.admin, 'GET', '/v1/admin/tokens', { key: wrong, headers: { 'X-RPA-Forwarded-For': '198.51.100.9', 'X-Forwarded-For': '198.51.100.9' } });
    assert.deepEqual(await refusedAddresses(a, db), ['127.0.0.1']);
  } finally {
    await closeAll(a, b);
  }
});

test('the leader refuses a tampered, replayed, other-term, stale, other-key or self-pointing envelope, runs nothing, and says why once a minute', async () => {
  const db = sharedDatabase();
  const clock = { t: Date.now() };
  const a = await replica(db, 'a', { leading: true, forward: { ...ANY_TARGET, now: () => clock.t }, role: ROLES.queue });
  try {
    const keys = envelopeKeys(db.key);
    const good = envelope(db.key, a, { at: clock.t });
    const first = await hop(a, good.bytes);
    assert.equal(first.status, 200);
    const answer = open(keys.answer, envelopeAad('answer', { holder: a.holder, epoch: '1' }, good.nonce), first.body);
    assert.equal(answer.value.s, 201, 'the answer, sealed for that request');
    assert.equal(open(keys.answer, envelopeAad('answer', { holder: a.holder, epoch: '1' }, randomBytes(12)), first.body), undefined, 'and for no other');
    assert.deepEqual(db.queues, ['payroll']);
    const refused = async (bytes, what) => {
      const r = await hop(a, bytes);
      assert.deepEqual([r.status, r.headers.get('retry-after'), JSON.parse(r.body.toString()).error], [503, '1', 'not_leader'], what);
    };
    const tampered = Buffer.from(envelope(db.key, a, { at: clock.t }).bytes);
    tampered[20] ^= 1;
    await refused(tampered, 'tampered');
    await refused(good.bytes, 'replayed');
    await refused(envelope(db.key, a, { at: clock.t }, { holder: a.holder, epoch: '2' }).bytes, 'another epoch');
    await refused(envelope(db.key, a, { at: clock.t }, { holder: 'test-host/x', epoch: '1' }).bytes, 'another holder');
    await refused(envelope(db.key, a, { at: clock.t - FORWARD.maxSkewMs - 1_000 }).bytes, 'older than 30 s');
    await refused(envelope(db.key, a, { at: clock.t + FORWARD.maxSkewMs + 1_000 }).bytes, 'ahead by more than 30 s');
    await refused(envelope(randomBytes(32), a, { at: clock.t }).bytes, 'another key');
    await refused(envelope(db.key, a, { at: clock.t, t: HOP_PATH }).bytes, 'the hop path itself');
    await refused(Buffer.from('not an envelope'), 'garbage');
    await refused(seal(keys.answer, envelopeAad('request', { holder: a.holder, epoch: '1' }), { m: 'GET' }).bytes, 'the answer key');
    assert.deepEqual(db.queues, ['payroll'], 'nothing more ran');
    const warnings = () => a.mem.entries().filter((e) => e.level === 'warn' && e.msg.startsWith('an admin request passed on by another replica was refused'));
    assert.deepEqual(warnings().map((w) => w.reason).sort(), ['replay', 'tag', 'target', 'time'], 'one per reason');
    await refused(tampered, 'tampered again');
    assert.equal(warnings().length, 4, 'not again within a minute');
    clock.t += FORWARD.warningMs;
    await refused(Buffer.from(tampered), 'a minute later');
    assert.equal(warnings().length, 5);
    for (const line of a.mem.lines) {
      for (const secret of [ADMIN_KEY, db.key.toString('hex'), db.key.toString('base64'), good.bytes.toString('base64').slice(0, 24)]) assert.ok(!line.includes(secret));
    }
  } finally {
    await closeAll(a);
  }
});

test('a target that is not a replica gets nothing readable, and its answer, plain or garbage, gives 503 not_leader', async () => {
  const db = sharedDatabase();
  const received = [];
  const answers = ['{"queues":[]}', randomBytes(64)];
  const impostor = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${Buffer.concat(chunks).toString('latin1')}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(answers[received.length - 1] ?? 'x');
    });
  });
  await new Promise((r) => impostor.listen(0, '127.0.0.1', r));
  const b = await replica(db, 'b');
  try {
    db.row = { holder: 'test-host/a', epoch: '1', admin_address: `127.0.0.1:${impostor.address().port}` };
    for (let i = 0; i < answers.length; i++) {
      const r = await call(b.admin, 'POST', '/v1/admin/client-keys', { body: { name: 'n8n-prod', pools: ['finance'] }, headers: { Cookie: 'rpa_session=s3cr3t-cookie' } });
      assert.deepEqual(notLeader(r), [503, '1', 'not_leader']);
    }
    assert.equal(received.length, 2);
    for (const text of received) {
      assert.ok(text.startsWith(`POST ${HOP_PATH} `));
      for (const secret of [ADMIN_KEY, 's3cr3t-cookie', '/v1/admin/client-keys', 'n8n-prod']) assert.ok(!text.includes(secret));
    }
    assert.equal(b.mem.entries().filter((e) => e.msg.startsWith('the replica named as the leader gave an answer that does not decrypt')).length, 1);
  } finally {
    await closeAll(b);
    impostor.close();
  }
});

test('a request on the hop path at a replica that does not lead is answered 503 not_leader, never passed on', async () => {
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true });
  const b = await replica(db, 'b');
  try {
    leads(db, a);
    const r = await hop(b, envelope(db.key, a).bytes);
    assert.deepEqual([r.status, r.headers.get('retry-after')], [503, '1']);
    assert.equal(a.mem.entries().filter((e) => e.msg === 'request').length, 0, 'the leader got nothing');
  } finally {
    await closeAll(a, b);
  }
});

test('targets: only an IP address on this replica\'s own admin port, never the loopback, unspecified, link-local or a name', async () => {
  for (const [text, ok] of [['10.0.0.5:8081', true], ['[fd00::5]:8081', true], ['10.0.0.5:8082', false], ['127.0.0.1:8081', false], ['[::1]:8081', false],
    ['0.0.0.0:8081', false], ['[::]:8081', false], ['169.254.169.254:8081', false], ['[fe80::1]:8081', false]]) {
    assert.equal(targetAllowed(parseAdminAddress(text), 8081), ok, text);
  }
  for (const bad of [null, '', 'leader.example:8081', 'x:1', '10.0.0.5', '10.0.0.5:0', '10.0.0.5:70000']) assert.equal(parseAdminAddress(bad), undefined, String(bad));
  // A replica without the test seam refuses a loopback target and another port, before sending anything.
  const db = sharedDatabase();
  let reached = 0;
  const listener = createNetServer((s) => {
    reached++;
    s.destroy();
  });
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  const b = await replica(db, 'b', { forward: {} });
  try {
    for (const address of [`127.0.0.1:${listener.address().port}`, `127.0.0.1:${b.port}`, '10.255.255.1:1']) {
      db.row = { holder: 'test-host/a', epoch: '1', admin_address: address };
      assert.deepEqual(notLeader(await call(b.admin, 'GET', '/v1/admin/client-keys')), [503, '1', 'not_leader'], address);
    }
    assert.equal(reached, 0, 'nothing was sent');
    assert.equal(b.mem.entries().filter((e) => e.msg.startsWith('admin requests cannot be passed on')).length, 1, 'said once a minute');
  } finally {
    await closeAll(b);
    listener.close();
  }
});

test('no leader, the replica itself in the row, no address and a leader that hangs: 503 not_leader with Retry-After: 1, within the time limit', async () => {
  const db = sharedDatabase();
  const hung = createNetServer(() => {});
  await new Promise((r) => hung.listen(0, '127.0.0.1', r));
  const b = await replica(db, 'b', { forward: { ...ANY_TARGET, timeoutMs: 300 } });
  try {
    const refused = async (what) => {
      const t0 = Date.now();
      assert.deepEqual(notLeader(await call(b.admin, 'GET', '/v1/admin/client-keys')), [503, '1', 'not_leader'], what);
      return Date.now() - t0;
    };
    db.row = undefined; // no leader, or a row not renewed within the fence (the query leaves it out)
    await refused('no leader');
    db.row = { holder: b.holder, epoch: '1', admin_address: b.adminAddress };
    await refused('the row names this replica');
    db.row = { holder: 'test-host/a', epoch: '1', admin_address: null };
    await refused('no address');
    db.row = { holder: 'test-host/a', epoch: '1', admin_address: `127.0.0.1:${hung.address().port}` };
    const ms = await refused('a leader that does not answer');
    assert.ok(ms < 300 + 1_000, `within the time limit (${ms} ms)`);
  } finally {
    await closeAll(b);
    hung.close();
  }
});

test('the console on the replica that does not lead: only the sign-in routes and a session cookie of the console\'s form are passed on; anything else gets the leader\'s redirect or 401 there', async () => {
  const db = sharedDatabase();
  const oidc = {
    RPA_CONTROL_OIDC_ISSUER: 'https://idp.example.com', RPA_CONTROL_OIDC_CLIENT_ID: 'rpa-console', RPA_CONTROL_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc-secret',
    RPA_CONTROL_CONSOLE_URL: 'https://console.example.com',
  };
  const a = await replica(db, 'a', { leading: true, env: oidc });
  const b = await replica(db, 'b', { env: oidc });
  try {
    leads(db, a);
    const noRedirect = { redirect: 'manual' };
    // Answered on b without a hop, as the leader answers them.
    for (const [path, init] of [['/console', {}], ['/console/machines', {}], ['/console/no-such-page', {}], ['/console', { headers: { cookie: '__Host-rpa_console=not-a-session' } }]]) {
      const here = await get(b.admin, path, { ...noRedirect, ...init });
      const there = await get(a.admin, path, { ...noRedirect, ...init });
      assert.equal(here.status, 303, path);
      assert.equal(here.headers.get('location'), there.headers.get('location'), path);
      assert.match(here.headers.get('location'), /^\/console\/login\?return=/);
      assert.equal(here.headers.get('set-cookie'), there.headers.get('set-cookie'));
      assert.equal(here.body, '');
    }
    const logout = await get(b.admin, '/console/logout', { method: 'POST' });
    assert.equal(logout.status, 401);
    assert.equal(logout.body, (await get(a.admin, '/console/logout', { method: 'POST' })).body);
    assert.equal(hops(a), 0, 'nothing of it was passed on');
    // Passed on: a sign-in route, and a request with a session cookie of the console's form (the leader finds no such
    // session here and sends it to sign-in).
    assert.equal((await get(b.admin, '/console/callback?code=x&state=y')).status, 400, 'the leader refused the callback: no sign-in cookie');
    const session = await get(b.admin, '/console', { ...noRedirect, headers: { cookie: `__Host-rpa_console=${issueSecret('sessionCookie').secret}` } });
    assert.equal(session.status, 303);
    assert.equal(hops(a), 2, 'the two were passed on');
    // The signed-out page is no route of its own: without a session it is any console page, answered on b.
    const signedOut = await get(b.admin, '/console/signed-out', noRedirect);
    assert.equal(signedOut.status, 303);
    assert.match(signedOut.headers.get('location'), /^\/console\/login\?return=/);
    assert.equal(hops(a), 2, 'and not passed on');
  } finally {
    await closeAll(a, b);
  }
});

test('a body over the admin limit is refused 413 by the replica that does not lead, before anything is passed on', async () => {
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true });
  const b = await replica(db, 'b');
  try {
    leads(db, a);
    const r = await call(b.admin, 'POST', '/v1/admin/client-keys', { body: { name: 'x'.repeat(70 * 1024) } });
    assert.equal(r.status, 413);
    assert.equal(a.requests(), 0);
    assert.equal(a.mem.entries().filter((e) => e.msg === 'request').length, 0);
  } finally {
    await closeAll(a, b);
  }
});

test('hop-by-hop headers are not passed on; the caller\'s own headers are, and the answer\'s come back with Cache-Control: no-store', async () => {
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true });
  const b = await replica(db, 'b');
  let seen;
  // Only routes the replica has are passed on: both have this one; b's never runs.
  b.control.admin.route('GET', '/v1/admin/echo', () => assert.fail('the replica that does not lead ran it'));
  a.control.admin.route('GET', '/v1/admin/echo', (req, res) => {
    seen = req.rawHeaders;
    res.writeHead(207, { 'Content-Type': 'application/json', 'Set-Cookie': ['a=1', 'b=2'], 'Retry-After': '7', 'X-Extra': 'kept' });
    res.end('{"from":"leader"}');
  });
  try {
    leads(db, a);
    const raw = await new Promise((resolve, reject) => {
      const s = connect(b.port, '127.0.0.1', () => {
        s.write(['GET /v1/admin/echo?x=1 HTTP/1.1', 'Host: admin.example', `Authorization: Bearer ${ADMIN_KEY}`, 'Cookie: rpa_session=abc', 'Connection: keep-alive, X-Secret-Hop',
          'X-Secret-Hop: dropped', 'Keep-Alive: timeout=5', 'TE: trailers', 'Upgrade: h2c', 'Proxy-Authorization: Basic eDp5', `X-Forwarded-For: ${CALLER}`, 'Forwarded: for=198.51.100.1',
          'X-Real-IP: 198.51.100.2', 'X-Custom: kept', '', ''].join('\r\n'));
      });
      let data = '';
      s.on('data', (d) => {
        data += d;
        if (data.includes('{"from":"leader"}')) {
          s.destroy();
          resolve(data);
        }
      });
      s.on('error', reject);
      setTimeout(() => {
        s.destroy();
        reject(new Error(`no answer: ${data}`));
      }, 5_000).unref();
    });
    const names = [];
    const values = {};
    for (let i = 0; i < seen.length; i += 2) {
      names.push(seen[i].toLowerCase());
      values[seen[i].toLowerCase()] = seen[i + 1];
    }
    for (const gone of ['x-secret-hop', 'keep-alive', 'te', 'upgrade', 'proxy-authorization', 'x-forwarded-for', 'forwarded', 'x-real-ip', 'transfer-encoding']) {
      assert.ok(!names.includes(gone), `${gone} is not passed on`);
    }
    assert.equal(values.authorization, `Bearer ${ADMIN_KEY}`);
    assert.equal(values.cookie, 'rpa_session=abc');
    assert.equal(values['x-custom'], 'kept');
    const [head, body] = raw.split('\r\n\r\n');
    assert.match(head, /^HTTP\/1\.1 207 /);
    assert.equal((head.match(/^set-cookie: /gim) ?? []).length, 2);
    assert.match(head, /^retry-after: 7$/im);
    assert.match(head, /^x-extra: kept$/im);
    assert.match(head, /^cache-control: no-store$/im);
    assert.equal(body, '{"from":"leader"}');
    assert.ok(!b.mem.text().includes(ADMIN_KEY) && !b.mem.text().includes('rpa_session=abc'), 'no credential in a log line');
  } finally {
    await closeAll(a, b);
  }
});

test('after a takeover the next request goes to the new leader, also from the replica that led before', async () => {
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true });
  const b = await replica(db, 'b');
  const c = await replica(db, 'c');
  try {
    leads(db, a);
    assert.equal((await call(b.admin, 'GET', '/v1/admin/client-keys')).status, 200);
    assert.deepEqual([a.requests(), c.requests()], [1, 0]);
    a.state.leading = false;
    c.state.leading = true;
    leads(db, c);
    assert.equal((await call(b.admin, 'GET', '/v1/admin/client-keys')).status, 200);
    assert.equal((await call(a.admin, 'GET', '/v1/admin/client-keys')).status, 200);
    assert.deepEqual([a.requests(), c.requests()], [2, 2], 'a passed its request on too');
  } finally {
    await closeAll(a, b, c);
  }
});

test('the shared key is in no log line and no audit event', async () => {
  const db = sharedDatabase();
  const a = await replica(db, 'a', { leading: true });
  const b = await replica(db, 'b', { env: { RPA_CONTROL_TRUSTED_PROXIES: '127.0.0.1' }, forward: { ...ANY_TARGET, timeoutMs: 300 } });
  try {
    leads(db, a);
    await call(b.admin, 'GET', '/v1/admin/client-keys', { headers: { 'X-Forwarded-For': CALLER } });
    await call(b.admin, 'GET', '/v1/admin/tokens', { key: issueSecret('adminKey').secret, headers: { 'X-Forwarded-For': CALLER } });
    await hop(a, Buffer.from('garbage'));
    db.row = { holder: 'test-host/a', epoch: '1', admin_address: '127.0.0.1:1' };
    await call(b.admin, 'GET', '/v1/admin/client-keys');
    await a.control.audit.flushRefused();
    const keys = envelopeKeys(db.key);
    const all = [a.mem.text(), b.mem.text(), JSON.stringify(db.events)].join('\n');
    for (const k of [db.key, keys.request, keys.answer]) for (const form of [k.toString('hex'), k.toString('base64'), k.toString('base64url')]) assert.ok(!all.includes(form));
    assert.ok(db.events.length > 0);
  } finally {
    await closeAll(a, b);
  }
});

test('the address a replica writes: its bound address, else its database connection\'s local address, else its one interface; never a loopback', async () => {
  const pool = (localAddress) => ({ connect: async () => ({ connection: { stream: { localAddress } }, release() {} }) });
  const none = () => ({});
  const one = () => ({ lo: [{ address: '127.0.0.1', internal: true }], eth0: [{ address: '10.4.0.9', internal: false }, { address: 'fe80::1', internal: false }] });
  assert.equal(await advertisedAdminAddress({ address: '127.0.0.1', port: 8081 }, pool('10.0.0.5')), null, 'loopback only: nothing');
  assert.equal(await advertisedAdminAddress({ address: '::1', port: 8081 }, pool('10.0.0.5')), null);
  assert.equal(await advertisedAdminAddress({ address: '10.1.2.3', port: 8081 }, pool('10.0.0.5')), '10.1.2.3:8081', 'its own bound address');
  assert.equal(await advertisedAdminAddress({ address: '0.0.0.0', port: 8081 }, pool('10.0.0.5'), { interfaces: none }), '10.0.0.5:8081', 'the pod or task address');
  assert.equal(await advertisedAdminAddress({ address: '0.0.0.0', port: 8081 }, pool('::ffff:10.0.0.5'), { interfaces: none }), '10.0.0.5:8081');
  assert.equal(await advertisedAdminAddress({ address: '::', port: 8081 }, pool('fd00::5'), { interfaces: none }), '[fd00::5]:8081');
  assert.equal(await advertisedAdminAddress({ address: '0.0.0.0', port: 8081 }, pool('fd00::5'), { interfaces: one }), '10.4.0.9:8081', 'IPv4 only on 0.0.0.0');
  assert.equal(await advertisedAdminAddress({ address: '0.0.0.0', port: 8081 }, pool('127.0.0.1'), { interfaces: one }), '10.4.0.9:8081', 'a database proxy beside it');
  assert.equal(await advertisedAdminAddress({ address: '0.0.0.0', port: 8081 }, pool(undefined), { interfaces: one }), '10.4.0.9:8081', 'a Unix socket');
  const two = () => ({ eth0: [{ address: '10.4.0.9', internal: false }], eth1: [{ address: '192.168.1.4', internal: false }] });
  assert.equal(await advertisedAdminAddress({ address: '0.0.0.0', port: 8081 }, pool('127.0.0.1'), { interfaces: two }), null, 'two interfaces and no other sign: nothing');
  const failing = { connect: async () => { throw new Error('down'); } };
  assert.equal(await advertisedAdminAddress({ address: '0.0.0.0', port: 8081 }, failing, { interfaces: one }), '10.4.0.9:8081');
});

// ---- with a database

/** A pool on the test's database. */
function poolFor(name, max = 3) {
  const u = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
  u.pathname = `/${name}`;
  return createPool({ connectionString: u.toString(), poolMax: max }, { log: memoryLog().log });
}

/** Controls on a fresh database with the real lease; each writes its admin listener's address with it. */
async function withTwo(fn) {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {} });
    const made = [];
    const one = async (label, { env = {}, now, role } = {}) => {
      const p = poolFor(name);
      const l = poolFor(name, 1);
      const mem = memoryLog();
      let address = null;
      const leader = createLeader({ pool: p, leasePool: l, log: mem.log, holder: `test-host/${label}`, adminAddress: () => address, ...(now ? { now } : {}) });
      const control = createControl({ config: adminConfig(env, role), pool: p, log: mem.log, leader, deliverAudit: false, forward: ANY_TARGET });
      await control.listen(LOOPBACK);
      address = control.address('admin').slice('http://'.length);
      const r = { label, leader, control, mem, admin: control.address('admin'), pools: [p, l] };
      made.push(r);
      return r;
    };
    const db = poolFor(name, 2);
    try {
      await fn({ db, one });
    } finally {
      for (const r of made) {
        r.leader.close();
        await r.control.close(0);
        for (const p of r.pools) await p.end();
      }
      await db.end();
    }
  });
}

const leaderRow = async (db) => (await db.query('SELECT epoch::int AS epoch, holder, admin_address FROM leader')).rows[0];
const keyCount = async (db) => Number((await db.query('SELECT count(*) AS n FROM forward_key')).rows[0].n);

test('database: the leader writes its admin address with the lease and makes the key once; the other replica passes requests on to it', { skip: dbSkip, timeout: 30_000 }, async () => {
  await withTwo(async ({ db, one }) => {
    const a = await one('a', { role: ROLES.queue });
    const b = await one('b', { env: { RPA_QUEUE_TRUSTED_PROXIES: '127.0.0.1' }, role: ROLES.queue });
    await a.leader.tick();
    await b.leader.tick();
    assert.equal(a.leader.isLeader(), true);
    assert.deepEqual(await leaderRow(db), { epoch: 1, holder: 'test-host/a', admin_address: a.admin.slice('http://'.length) });
    // The key is made on leadership, once.
    for (let i = 0; i < 50 && (await keyCount(db)) === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(await keyCount(db), 1);
    const made = await call(b.admin, 'POST', '/v1/admin/queues', { body: { name: 'payroll', feeds: 'browser', limit: 2 }, headers: { 'X-Forwarded-For': CALLER } });
    assert.equal(made.status, 201, made.text);
    assert.equal((await db.query("SELECT count(*) AS n FROM queues WHERE name = 'payroll'")).rows[0].n, '1');
    // A cancel of a waiting item, asked of the replica that does not lead, is the leader's.
    const item = (await db.query("INSERT INTO items (queue, reference) VALUES ('payroll', 'P-1') RETURNING id")).rows[0].id;
    const cancelled = await call(b.admin, 'POST', `/v1/admin/items/${item}/cancel`);
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.deepEqual((await db.query('SELECT status, failure_kind FROM items WHERE id = $1', [item])).rows, [{ status: 'failed', failure_kind: 'cancelled' }]);
    assert.ok(a.mem.entries().some((e) => e.msg === 'queue item cancelled' && e.item === String(item)), 'the leader cancelled it');
    // A wrong key is refused by the replica that does not lead itself, and its count holds the caller's address.
    assert.equal((await call(b.admin, 'GET', '/v1/admin/tokens', { key: issueSecret('adminKey').secret, headers: { 'X-Forwarded-For': CALLER } })).status, 401);
    await b.control.audit.flushRefused();
    const refused = (await db.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'key.use' AND event->>'outcome' = 'refused'")).rows.map((r) => r.event);
    assert.deepEqual(refused.at(-1).addresses, [CALLER]);
    // The key is in no log line and no event.
    const key = (await db.query('SELECT key FROM forward_key')).rows[0].key;
    const events = JSON.stringify((await db.query('SELECT event FROM audit_outbox')).rows);
    for (const text of [a.mem.text(), b.mem.text(), events]) for (const form of [key.toString('hex'), key.toString('base64')]) assert.ok(!text.includes(form));
    // A planned stop clears the address with the holder.
    await a.leader.release();
    assert.deepEqual(await leaderRow(db), { epoch: 1, holder: null, admin_address: null });
  });
});

test('database: a stale row gives 503 not_leader; after the takeover the replica that led passes requests on to the new leader', { skip: dbSkip, timeout: 30_000 }, async () => {
  await withTwo(async ({ db, one }) => {
    const clock = { t: 1_000_000 };
    const a = await one('a', { now: () => clock.t });
    const b = await one('b');
    await a.leader.tick();
    await b.leader.tick();
    for (let i = 0; i < 50 && (await keyCount(db)) === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await call(b.admin, 'GET', '/v1/admin/client-keys')).status, 200, 'b passes on to a');
    // a stops renewing (killed): once the row is older than the fence, b answers 503 at once.
    a.leader.close();
    await db.query("UPDATE leader SET renewed_at = renewed_at - interval '8 seconds'");
    assert.deepEqual(notLeader(await call(b.admin, 'GET', '/v1/admin/client-keys')), [503, '1', 'not_leader']);
    // a's own clock passes its fence; the lease runs out on the database's clock; b takes over, and a passes on to b.
    clock.t += 7_000;
    assert.equal(a.leader.isLeader(), false);
    await db.query("UPDATE leader SET renewed_at = renewed_at - interval '1 hour'");
    await b.leader.tick();
    assert.equal(b.leader.isLeader(), true);
    assert.deepEqual(await leaderRow(db), { epoch: 2, holder: 'test-host/b', admin_address: b.admin.slice('http://'.length) });
    assert.equal((await call(a.admin, 'GET', '/v1/admin/client-keys')).status, 200);
    assert.ok(b.mem.entries().some((e) => e.msg === 'request' && e.path === '/v1/admin/client-keys' && e.status === 200), 'b answered it');
  });
});

test('database: the forward key is one row of 32 bytes, and the admin address has a bounded length', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await assert.rejects(pool.query('INSERT INTO forward_key (id, key) VALUES (true, $1)', [randomBytes(16)]), { constraint: 'forward_key_length' });
    await assert.rejects(pool.query('INSERT INTO forward_key (id, key) VALUES (false, $1)', [randomBytes(32)]), { constraint: 'forward_key_single_row' });
    await pool.query('INSERT INTO forward_key (id, key) VALUES (true, $1)', [randomBytes(32)]);
    await assert.rejects(pool.query('INSERT INTO forward_key (key) VALUES ($1)', [randomBytes(32)]), { constraint: 'forward_key_pkey' });
    await assert.rejects(pool.query("UPDATE leader SET admin_address = repeat('1', 65)"), { constraint: 'leader_admin_address_valid' });
    await pool.query("UPDATE leader SET admin_address = '10.0.0.5:8081'");
  });
});
