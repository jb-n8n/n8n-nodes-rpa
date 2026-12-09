// POST /v1/audit: the RPA node's audit events, posted with an audit key, stored in the audit outbox once each, and
// delivered with RPA Control's own events. Audit keys: made by the admin API and both command lines, refused
// everywhere but here, and a key for pools or queues refused here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer as createNetServer } from 'node:net';
import { AUDIT_LIMITS, CONTROL_PATHS } from '../protocol/limits.mjs';
import { newSecret } from '../protocol/messages.mjs';
import { openWebSocket, UpgradeRefusedError } from '../protocol/ws.mjs';
import { AUDIT_DELIVERY, createAudit, recordEvent } from '../src/audit.mjs';
import { AUDIT_INTAKE, INTAKE_SOURCE, auditIntakeRoute, intakeSource, parseAuditBody, storeAuditEvents } from '../src/audit-intake.mjs';
import { createClientKey, ClientKeyRequestError, revokeClientKey, revokeClientKeyValue, rotateClientKey } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { machinesRoute } from '../src/machines-route.mjs';
import { issueSecret, lookupClientKey } from '../src/secrets.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';

const KEY = { id: randomUUID(), name: 'n8n-audit', audit: true, pools: [], queues: [] };
const INSTANCE = randomUUID();
/** One event as the RPA node makes it. */
const nodeEvent = (seq, extra = {}) => ({
  workflowId: 'wf1', executionId: '7', mode: 'trigger', node: 'RPA', policyHash: null, actor: 'workflow:wf1', phase: 'start', outcome: 'ok',
  v: 1, id: randomUUID(), time: new Date().toISOString(), source: 'rpa-node', instance: INSTANCE, seq, event: 'bot.run', ...extra,
});
const lines = (...events) => Buffer.from(events.map((e) => `${typeof e === 'string' ? e : JSON.stringify(e)}\n`).join(''), 'utf8');

/** What parseAuditBody refuses a body with: [status, code, message]. */
function refusal(bytes) {
  try {
    parseAuditBody(bytes, KEY);
  } catch (err) {
    return [err.status, err.code, err.message];
  }
  return undefined;
}

// ---- the body

test('the protocol names the path and the limits', () => {
  assert.equal(CONTROL_PATHS.audit, '/v1/audit');
  assert.deepEqual(AUDIT_LIMITS, { maxEventBytes: 65_536, maxEvents: 100, maxBodyBytes: 1_048_576 });
});

test('a body of JSON lines is read in its order; the source is rpa-node and the key that posted is added, whatever the event says', () => {
  const events = parseAuditBody(lines(nodeEvent(0), nodeEvent(1, { source: 'rpa-control', clientKey: { id: 'forged', name: 'other' } })), KEY);
  assert.deepEqual(events.map((e) => [e.instance, e.seq]), [[INSTANCE, 0], [INSTANCE, 1]]);
  for (const e of events) {
    assert.equal(e.event.source, 'rpa-node');
    assert.deepEqual(e.event.clientKey, { id: KEY.id, name: KEY.name });
    assert.equal(e.event.workflowId, 'wf1');
  }
});

test('a secret of RPA Control in any text of an event is masked before it is stored', () => {
  const secret = newSecret('clientKey');
  const [e] = parseAuditBody(lines(nodeEvent(0, { bot: { name: `bot ${secret}` }, [secret]: 1, note: `Authorization: Bearer ${secret}` })), KEY);
  assert.doesNotMatch(JSON.stringify(e.event), /rpa_ck_/);
});

test('a body that is not events is 400 invalid_message, naming the line; too many or too large is 413 too_large', () => {
  const noFeed = Buffer.from(JSON.stringify(nodeEvent(0)), 'utf8');
  assert.deepEqual(refusal(noFeed)?.slice(0, 2), [400, 'invalid_message']);
  assert.deepEqual(refusal(Buffer.alloc(0))?.slice(0, 2), [400, 'invalid_message']);
  assert.deepEqual(refusal(Buffer.from([0xff, 0x0a]))?.slice(0, 2), [400, 'invalid_message']);
  assert.deepEqual(refusal(lines(nodeEvent(0), '{not json'))?.slice(0, 3), [400, 'invalid_message', 'Line 2 is not JSON.']);
  assert.deepEqual(refusal(lines(nodeEvent(0), ''))?.slice(0, 2), [400, 'invalid_message']);
  assert.deepEqual(refusal(lines('[1]'))?.slice(0, 2), [400, 'invalid_message']);
  for (const [name, value] of [
    ['v', 2], ['v', '1'], ['id', 'not-a-uuid'], ['time', '2026-02-31T00:00:00.000Z'], ['instance', 'X'], ['seq', -1], ['seq', 1.5],
    ['seq', 2 ** 53], ['event', 'Bot.Run'], ['event', 'run'], ['event', 'a'.repeat(40) + '.run'],
  ]) {
    const [status, code, message] = refusal(lines(nodeEvent(0, { [name]: value }))) ?? [];
    assert.equal(status, 400, `${name} ${value}`);
    assert.equal(code, 'invalid_message');
    assert.equal(message, `Line 1: ${name} is missing or not valid.`);
  }
  const missing = nodeEvent(0);
  delete missing.instance;
  assert.equal(refusal(lines(missing))?.[2], 'Line 1: instance is missing or not valid.');
  // A text the database cannot store (NUL, a lone surrogate), or nesting deeper than the protocol's limit.
  assert.deepEqual(refusal(lines(nodeEvent(0, { note: 'a\u0000b' })))?.slice(0, 2), [400, 'invalid_message']);
  assert.deepEqual(refusal(lines(`${JSON.stringify(nodeEvent(0)).slice(0, -1)},"note":"\\ud800"}`))?.slice(0, 2), [400, 'invalid_message']);
  let deep = {};
  for (let i = 0; i < 40; i++) deep = { deep };
  assert.deepEqual(refusal(lines(nodeEvent(0, { deep })))?.slice(0, 2), [400, 'invalid_message']);

  const many = Array.from({ length: AUDIT_LIMITS.maxEvents + 1 }, (_, i) => nodeEvent(i));
  assert.deepEqual(refusal(lines(...many))?.slice(0, 2), [413, 'too_large']);
  assert.equal(refusal(lines(...many.slice(1))), undefined);
  const big = nodeEvent(0, { note: 'x'.repeat(AUDIT_LIMITS.maxEventBytes) });
  assert.deepEqual(refusal(lines(nodeEvent(1), big))?.slice(0, 3), [413, 'too_large', `Line 2: an event is at most ${AUDIT_LIMITS.maxEventBytes} bytes.`]);
});

// ---- the route, without a database

async function withRoute(fn, { keys = {}, writes } = {}) {
  const mem = memoryLog();
  const service = createListener('service', { log: mem.log, proxies: proxyList([]) });
  service.route('POST', CONTROL_PATHS.audit, auditIntakeRoute({ writes, lookupClientKey: async (key) => keys[key], log: mem.log }));
  service.route('GET', CONTROL_PATHS.machines, machinesRoute({ registry: { list: async () => [] }, lookupClientKey: async (key) => keys[key], log: mem.log }));
  await new Promise((resolve) => service.server.listen({ host: '127.0.0.1', port: 0 }, resolve));
  const base = `http://127.0.0.1:${service.server.address().port}`;
  try {
    await fn({ base, mem });
  } finally {
    await new Promise((resolve) => {
      service.server.close(resolve);
      service.server.closeAllConnections?.();
    });
  }
}
async function post(base, key, body, type = 'application/x-ndjson') {
  const headers = { 'Content-Type': type };
  if (key !== undefined) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${base}${CONTROL_PATHS.audit}`, { method: 'POST', headers, body });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

test('only an audit key posts: none, an unknown one or the admin key is 401; a key for pools or queues 403; an audit key is 403 on the machine list', async () => {
  const audit = newSecret('clientKey');
  const pools = newSecret('clientKey');
  const queues = newSecret('clientKey');
  const keys = {
    [audit]: KEY,
    [pools]: { id: randomUUID(), name: 'n8n', audit: false, pools: ['finance'], queues: [] },
    [queues]: { id: randomUUID(), name: 'n8n-q', audit: false, pools: [], queues: ['invoices'] },
  };
  const writes = { connect: () => assert.fail('nothing is written for a refused key') };
  await withRoute(async ({ base }) => {
    for (const key of [undefined, 'nope', newSecret('adminKey'), newSecret('clientKey')]) {
      const r = await post(base, key, lines(nodeEvent(0)));
      assert.equal(r.status, 401);
      assert.equal(r.json.error, 'unauthorized');
    }
    for (const key of [pools, queues]) {
      const r = await post(base, key, lines(nodeEvent(0)));
      assert.equal(r.status, 403);
      assert.equal(r.json.error, 'forbidden');
      assert.match(r.json.message, /control key create --audit/);
    }
    const listed = await fetch(`${base}${CONTROL_PATHS.machines}`, { headers: { Authorization: `Bearer ${audit}` } });
    assert.equal(listed.status, 403);
    assert.equal((await listed.json()).error, 'forbidden');
    // Another content type, or a body over the limit, is refused before anything is written.
    assert.equal((await post(base, audit, lines(nodeEvent(0)), 'application/json')).status, 400);
    const over = await post(base, audit, Buffer.alloc(AUDIT_LIMITS.maxBodyBytes + 1, 0x20));
    assert.equal(over.status, 413);
    assert.equal(over.json.error, 'too_large');
  }, { keys, writes });
});

// ---- with a database

function freePort() {
  return new Promise((resolve) => {
    const probe = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const ADMIN_KEY = issueSecret('adminKey').secret;
async function call(base, method, path, body) {
  const headers = { Authorization: `Bearer ${ADMIN_KEY}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

/** A control on a fresh, migrated database with the admin key on. */
async function withLive(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    // Found free only now, just before it is listened on: another test process could take it during the migration.
    const port = await freePort();
    const mem = memoryLog();
    const files = { '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`, '/run/secrets/admin-key': ADMIN_KEY };
    const config = loadConfig(
      {
        RPA_CONTROL_PUBLIC_HOSTS: `127.0.0.1:${port}`, RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url',
        RPA_CONTROL_ADMIN_KEY_FILE: '/run/secrets/admin-key', RPA_CONTROL_ADMIN_KEY_EXPIRES: '2999-01-01T00:00:00Z',
      },
      { readFile: (path) => files[path] },
    );
    const control = createControl({ config, pool, log: mem.log, deliverAudit: false });
    await control.listen({ service: { host: '127.0.0.1', port }, admin: LOOPBACK.admin });
    try {
      await fn({ pool, control, mem, service: control.address('service'), admin: control.address('admin') });
    } finally {
      await control.close(0);
    }
  });
}

const stored = async (pool, keyId) => (await pool.query('SELECT source, source_instance, source_seq, event FROM audit_outbox WHERE source = $1 ORDER BY seq', [intakeSource(keyId)])).rows;

test('client keys: an audit key reaches no pool or queue, and never changes kind', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const made = await createClientKey(pool, { name: 'n8n-audit', audit: true, actor: 'test' });
    assert.equal(made.audit, true);
    assert.deepEqual([made.pools, made.queues], [[], []]);
    const found = await lookupClientKey(pool, made.secret);
    assert.equal(found.audit, true);
    assert.equal((await lookupClientKey(pool, (await createClientKey(pool, { name: 'n8n', pools: ['finance'], actor: 'test' })).secret)).audit, false);
    for (const request of [{ audit: true, pools: ['finance'] }, { audit: true, queues: ['q'] }, { audit: 'yes' }, {}]) {
      await assert.rejects(createClientKey(pool, { name: 'k', actor: 'test', ...request }), (err) => err instanceof ClientKeyRequestError && err.code === 'invalid_message');
    }
    // The database holds the same rules, whatever the code does.
    await assert.rejects(pool.query("UPDATE client_keys SET pools = '{finance}' WHERE id = $1", [made.id]), { code: '23514' });
    await assert.rejects(pool.query('UPDATE client_keys SET audit = false WHERE id = $1', [made.id]), { code: '23001' });
    const event = (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = 'client-key.create' AND event->'clientKey'->>'id' = $1", [made.id])).rows[0].event;
    assert.equal(event.clientKey.audit, true);
  });
});

test('an audit key through the admin API: posted events are stored once each, in order, under the key; a repeat stores nothing', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withLive(async ({ pool, service, admin }) => {
    const made = await call(admin, 'POST', '/v1/admin/client-keys', { name: 'n8n-audit', audit: true });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal(made.json.audit, true);
    assert.deepEqual([made.json.pools, made.json.queues], [[], []]);
    const key = made.json.clientKey.split('@')[0];
    const pools = await call(admin, 'POST', '/v1/admin/client-keys', { name: 'n8n', pools: ['finance'] });
    assert.equal(pools.json.audit, false);

    const batch = [nodeEvent(0), nodeEvent(1), nodeEvent(1), nodeEvent(2)];
    const first = await post(service, key, lines(...batch));
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual(first.json, { stored: 3, repeated: 1 });
    // The same batch again (an answer that was lost): nothing is stored twice.
    assert.deepEqual((await post(service, key, lines(...batch))).json, { stored: 0, repeated: 4 });
    const rows = await stored(pool, made.json.id);
    assert.deepEqual(rows.map((r) => [r.source_instance, Number(r.source_seq)]), [[INSTANCE, 0], [INSTANCE, 1], [INSTANCE, 2]]);
    assert.deepEqual(rows.map((r) => r.event.id), [batch[0].id, batch[1].id, batch[3].id]);
    for (const r of rows) {
      assert.equal(r.event.source, 'rpa-node');
      assert.deepEqual(r.event.clientKey, { id: made.json.id, name: 'n8n-audit' });
    }
    // A key for pools is refused, and its events are not stored.
    const refused = await post(service, pools.json.clientKey.split('@')[0], lines(nodeEvent(3)));
    assert.equal(refused.status, 403);
    assert.equal((await stored(pool, pools.json.id)).length, 0);
    // Another audit key with the same instance and numbers stores its own: one key cannot take another's numbers.
    const other = await call(admin, 'POST', '/v1/admin/client-keys', { name: 'n8n-audit-2', audit: true });
    assert.deepEqual((await post(service, other.json.clientKey.split('@')[0], lines(...batch))).json, { stored: 3, repeated: 1 });
  });
});

test('an audit key is refused on the worker leg', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withLive(async ({ service, admin }) => {
    const made = await call(admin, 'POST', '/v1/admin/client-keys', { name: 'n8n-audit', audit: true });
    const key = made.json.clientKey.split('@')[0];
    await assert.rejects(openWebSocket(`${service}/v1/connect?pool=finance&waitMs=0`, { headers: { Authorization: `Bearer ${key}` } }), (err) => {
      assert.ok(err instanceof UpgradeRefusedError);
      assert.equal(err.status, 403);
      assert.equal(JSON.parse(err.body).error, 'forbidden');
      return true;
    });
  });
});

test('an event the outbox cannot keep as stored is 413, and nothing of its request is stored', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withLive(async ({ pool, service, admin }) => {
    const made = await call(admin, 'POST', '/v1/admin/client-keys', { name: 'n8n-audit', audit: true });
    const key = made.json.clientKey.split('@')[0];
    // Under the limit as sent; over it as stored (the database writes JSON with a space after each comma and colon).
    const list = Array.from({ length: 30_000 }, (_, i) => i % 10);
    const event = nodeEvent(1, { list });
    assert.ok(Buffer.byteLength(JSON.stringify(event)) <= AUDIT_LIMITS.maxEventBytes);
    const r = await post(service, key, lines(nodeEvent(0), event));
    assert.equal(r.status, 413);
    assert.equal(r.json.error, 'too_large');
    assert.equal((await stored(pool, made.json.id)).length, 0);
  });
});

test(`while ${AUDIT_INTAKE.maxUndeliveredPerKey.toLocaleString('en-US')} events of a key wait for delivery, a post that adds more is 429 with Retry-After; others' keys are not held back`, { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const one = await createClientKey(pool, { name: 'a', audit: true, actor: 'test' });
    const two = await createClientKey(pool, { name: 'b', audit: true, actor: 'test' });
    const keys = { [one.secret]: await lookupClientKey(pool, one.secret), [two.secret]: await lookupClientKey(pool, two.secret) };
    const mem = memoryLog();
    const service = createListener('service', { log: mem.log, proxies: proxyList([]) });
    service.route('POST', CONTROL_PATHS.audit, auditIntakeRoute({ writes: pool, lookupClientKey: async (k) => keys[k], log: mem.log, maxUndelivered: 3 }));
    await new Promise((resolve) => service.server.listen({ host: '127.0.0.1', port: 0 }, resolve));
    const base = `http://127.0.0.1:${service.server.address().port}`;
    try {
      assert.deepEqual((await post(base, one.secret, lines(nodeEvent(0), nodeEvent(1)))).json, { stored: 2, repeated: 0 });
      const busy = await post(base, one.secret, lines(nodeEvent(2), nodeEvent(3)));
      assert.equal(busy.status, 429);
      assert.equal(busy.json.error, 'rate_limited');
      assert.equal(busy.headers.get('retry-after'), String(AUDIT_INTAKE.retryAfterSeconds));
      assert.equal((await stored(pool, one.id)).length, 2);
      assert.deepEqual((await post(base, one.secret, lines(nodeEvent(2)))).json, { stored: 1, repeated: 0 });
      assert.equal((await post(base, one.secret, lines(nodeEvent(3)))).status, 429);
      assert.deepEqual((await post(base, two.secret, lines(nodeEvent(0), nodeEvent(1), nodeEvent(2)))).json, { stored: 3, repeated: 0 });
      // Delivered events do not count: the key posts again.
      await pool.query('UPDATE audit_outbox SET delivered_at = now() WHERE source = $1', [intakeSource(one.id)]);
      assert.deepEqual((await post(base, one.secret, lines(nodeEvent(3), nodeEvent(4)))).json, { stored: 2, repeated: 0 });
      assert.ok(mem.lines.some((l) => /too many events waiting/.test(l)), 'the refusal is logged');
    } finally {
      await new Promise((resolve) => {
        service.server.close(resolve);
        service.server.closeAllConnections?.();
      });
    }
  });
});

/**
 * The intake on `pool`, whose key lookup runs `between[key]()` after the lookup found the key and before the events are
 * stored (as a revoke that commits while the request is read): fn(base).
 */
async function withIntakeOn(pool, between, fn) {
  const mem = memoryLog();
  const service = createListener('service', { log: mem.log, proxies: proxyList([]) });
  const lookup = async (k) => {
    const key = await lookupClientKey(pool, k);
    await between[k]?.();
    return key;
  };
  service.route('POST', CONTROL_PATHS.audit, auditIntakeRoute({ writes: pool, lookupClientKey: lookup, log: mem.log }));
  await new Promise((resolve) => service.server.listen({ host: '127.0.0.1', port: 0 }, resolve));
  try {
    await fn(`http://127.0.0.1:${service.server.address().port}`);
  } finally {
    await new Promise((resolve) => {
      service.server.close(resolve);
      service.server.closeAllConnections?.();
    });
  }
}

test('an audit key revoked after it was looked up and before its events are stored: 401 unauthorized, and no outbox row; an unrevoked key stores as before', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const kept = await createClientKey(pool, { name: 'kept', audit: true, actor: 'test' });
    const gone = await createClientKey(pool, { name: 'gone', audit: true, actor: 'test' });
    const between = {};
    await withIntakeOn(pool, between, async (base) => {
      assert.deepEqual((await post(base, gone.secret, lines(nodeEvent(0)))).json, { stored: 1, repeated: 0 });
      between[gone.secret] = () => revokeClientKey(pool, gone.id, { actor: 'test' });
      const r = await post(base, gone.secret, lines(nodeEvent(1), nodeEvent(2)));
      assert.equal(r.status, 401);
      assert.equal(r.json.error, 'unauthorized');
      assert.equal(r.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual((await stored(pool, gone.id)).map((row) => Number(row.source_seq)), [0]);
      // Another key is not touched by it.
      assert.deepEqual((await post(base, kept.secret, lines(nodeEvent(0), nodeEvent(1)))).json, { stored: 2, repeated: 0 });
      assert.equal((await stored(pool, kept.id)).length, 2);
    });
  });
});

test('one value of an audit key revoked after it was looked up: its post is 401 and stores nothing, the key\'s other value still stores', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const made = await createClientKey(pool, { name: 'rotating', audit: true, actor: 'test' });
    const rotated = await rotateClientKey(pool, made.id, { actor: 'test' });
    const between = { [made.secret]: () => revokeClientKeyValue(pool, made.id, made.values[0].id, { actor: 'test' }) };
    await withIntakeOn(pool, between, async (base) => {
      const r = await post(base, made.secret, lines(nodeEvent(0)));
      assert.equal(r.status, 401);
      assert.equal(r.json.error, 'unauthorized');
      assert.equal((await stored(pool, made.id)).length, 0);
      assert.deepEqual((await post(base, rotated.secret, lines(nodeEvent(0), nodeEvent(1)))).json, { stored: 2, repeated: 0 });
      assert.equal((await stored(pool, made.id)).length, 2);
    });
  });
});

test('posted events are delivered with the events of RPA Control, signed, in the order they were stored', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const made = await createClientKey(pool, { name: 'n8n-audit', audit: true, actor: 'test' });
    const key = await lookupClientKey(pool, made.secret);
    assert.deepEqual(await storeAuditEvents(pool, key, parseAuditBody(lines(nodeEvent(0), nodeEvent(1)), key)), { stored: 2, repeated: 0 });
    const sent = [];
    const audit = createAudit({
      pool, log: memoryLog().log,
      settings: { endpoint: { url: 'https://siem.example.com/c', host: 'siem.example.com', hmacKey: 'k'.repeat(32) }, retentionDays: 30 },
      post: async (endpoint, body) => {
        sent.push(body.toString('utf8'));
      },
    });
    const r = await audit.tick();
    assert.ok(r.delivered >= 3, `delivered ${r.delivered}`);
    const events = sent.join('').trim().split('\n').map((l) => JSON.parse(l));
    const node = events.filter((e) => e.source === 'rpa-node');
    assert.deepEqual(node.map((e) => e.seq), [0, 1]);
    assert.ok(node.every((e) => e.clientKey.id === made.id && e.instance === INSTANCE));
    assert.ok(events.some((e) => e.source === 'rpa-control' && e.event === 'client-key.create'));
  });
});

// ---- delivery lanes: one sender's refused event holds only that sender's events

const DAY = 86_400_000;

/** A database with two audit keys and a delivery whose receiver `answer(lines)` decides: undefined accepts. */
async function withLanes(fn) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const one = await lookupClientKey(pool, (await createClientKey(pool, { name: 'one', audit: true, actor: 'test' })).secret);
    const two = await lookupClientKey(pool, (await createClientKey(pool, { name: 'two', audit: true, actor: 'test' })).secret);
    // The delivery's clock starts a minute after the database's: an event is stored due at the database's now(), so a
    // clock behind it would find nothing due.
    const { rows: [{ start }] } = await pool.query("SELECT now() + interval '1 minute' AS start");
    const state = { now: new Date(start).getTime(), answer: () => undefined, posts: [], delivered: [] };
    const audit = createAudit({
      pool, log: memoryLog().log, now: () => state.now, random: () => 0,
      settings: { endpoint: { url: 'https://siem.example.com/c', host: 'siem.example.com', hmacKey: 'k'.repeat(32) }, retentionDays: 30 },
      post: async (endpoint, body) => {
        const events = body.toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
        state.posts.push(events);
        const refusal = state.answer(events);
        if (refusal !== undefined) throw refusal;
        state.delivered.push(...events);
      },
    });
    const store = (key, ...events) => storeAuditEvents(pool, key, parseAuditBody(lines(...events), key));
    const own = (n) => recordEvent(pool, 'token.create', { actor: 'test', token: { id: randomUUID(), pool: `p${n}` } });
    /** Rounds until one delivers nothing more and fails nothing (at most 20). */
    const settle = async () => {
      for (let i = 0; i < 20; i++) {
        const r = await audit.tick();
        if (r.delivered === 0 && r.failed === 0) return;
      }
    };
    const abandoned = async () => (await pool.query('SELECT source, source_seq FROM audit_outbox WHERE abandoned_at IS NOT NULL ORDER BY seq')).rows.map((r) => [r.source, Number(r.source_seq)]);
    await fn({ pool, one, two, state, audit, store, own, settle, abandoned });
  });
}
// The lane of a delivered event: an audit key's id for a node event, else its source. RPA Control's own events about a
// key (client-key.create, written when withLanes makes the keys) carry clientKey.id too, so the source decides.
const laneOf = (e) => (e.source === INTAKE_SOURCE ? e.clientKey.id : e.source);
const seqsOf = (events, key) => events.filter((e) => laneOf(e) === key.id).map((e) => e.seq);
/** Every request held the events of one lane only. */
const oneLaneEach = (posts) => assert.ok(posts.every((p) => new Set(p.map(laneOf)).size === 1), 'a request holds one lane');

test('a node event the receiver refuses (400) holds only the events of its own key: RPA Control\'s own and another key\'s are delivered in the same round', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withLanes(async ({ one, two, state, audit, store, own, settle, abandoned }) => {
    state.answer = (events) => (events.some((e) => e.note === 'bad') ? { status: 400 } : undefined);
    await store(one, nodeEvent(0, { note: 'bad' }), nodeEvent(1));
    await own(1);
    await store(two, nodeEvent(0), nodeEvent(1));
    const first = await audit.tick();
    assert.equal(first.failed, 2);
    assert.ok(state.delivered.some((e) => e.source === 'rpa-control' && e.token?.pool === 'p1'), 'RPA Control\'s own event');
    assert.deepEqual(seqsOf(state.delivered, two), [0, 1]);
    assert.deepEqual(seqsOf(state.delivered, one), []);
    // RPA Control's lane goes first in every round.
    assert.equal(state.posts[0][0].source, 'rpa-control');
    // Later events: RPA Control's go out; the refused key's wait behind its refused event, in their order.
    await own(2);
    await store(one, nodeEvent(2));
    state.now += AUDIT_DELIVERY.maxBackoffMs;
    await settle();
    assert.ok(state.delivered.some((e) => e.token?.pool === 'p2'));
    assert.deepEqual(seqsOf(state.delivered, one), []);
    assert.ok(state.posts.filter((p) => laneOf(p[0]) === one.id).every((p) => p[0].seq === 0), 'the key\'s batch starts at its oldest event');
    // After the days of retries only that key's waiting events are abandoned.
    state.now += AUDIT_DELIVERY.retryDays * DAY + 1000;
    await audit.tick();
    assert.deepEqual(await abandoned(), [[intakeSource(one.id), 0], [intakeSource(one.id), 1], [intakeSource(one.id), 2]]);
    oneLaneEach(state.posts);
  });
});

test('a node event refused alone with 413 holds only its own key, and is given up alone after the days of retries', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withLanes(async ({ one, two, state, audit, store, own, settle, abandoned }) => {
    state.answer = (events) => (events.some((e) => e.note === 'big') ? { status: 413 } : undefined);
    await store(one, nodeEvent(0, { note: 'big' }), nodeEvent(1));
    await own(1);
    await store(two, nodeEvent(0));
    await settle();
    assert.ok(state.delivered.some((e) => e.token?.pool === 'p1'));
    assert.deepEqual(seqsOf(state.delivered, two), [0]);
    assert.deepEqual(seqsOf(state.delivered, one), [], 'the event behind it waits: order within a source is kept');
    state.now += AUDIT_DELIVERY.retryDays * DAY + 1000;
    await audit.tick();
    assert.deepEqual(await abandoned(), [[intakeSource(one.id), 0]]);
    await settle();
    assert.deepEqual(seqsOf(state.delivered, one), [1]);
    oneLaneEach(state.posts);
  });
});

test('an outage: one failed request per round, every lane backs off in its turn, nothing is given up early, and order is kept', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withLanes(async ({ one, two, state, audit, store, own, settle, abandoned }) => {
    state.answer = () => Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    await own(1);
    await store(one, nodeEvent(0), nodeEvent(1));
    await store(two, nodeEvent(0));
    const lane = (p) => laneOf(p[0]);
    for (let round = 0; round < 120 && new Set(state.posts.map(lane)).size < 3; round++) {
      const before = state.posts.length;
      await audit.tick();
      assert.ok(state.posts.length - before <= 1, 'at most one request a round');
      state.now += AUDIT_DELIVERY.minBackoffMs;
    }
    const tried = new Set(state.posts.map(lane));
    assert.deepEqual([...tried].sort(), [one.id, two.id, 'rpa-control'].sort(), 'every lane tried in its turn');
    state.now += (AUDIT_DELIVERY.retryDays - 1) * DAY;
    await audit.tick();
    assert.deepEqual(await abandoned(), []);
    state.answer = () => undefined;
    state.now += AUDIT_DELIVERY.maxBackoffMs;
    await settle();
    assert.deepEqual(seqsOf(state.delivered, one), [0, 1]);
    assert.deepEqual(seqsOf(state.delivered, two), [0]);
    assert.ok(state.delivered.some((e) => e.token?.pool === 'p1'));
    oneLaneEach(state.posts);
  });
});

test('the running delivery sends RPA Control\'s new event within seconds while a key\'s refused event waits out its longest backoff', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withLanes(async ({ pool, one, state, audit, store, own, settle }) => {
    /** Resolves once check() holds, looking every 50 ms; fails after ms. */
    const until = async (check, ms, what) => {
      const end = Date.now() + ms;
      while (!check()) {
        if (Date.now() > end) assert.fail(what);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    await settle();
    state.answer = (events) => (events.some((e) => e.note === 'big') ? { status: 413 } : undefined);
    await store(one, nodeEvent(0, { note: 'big' }));
    // As after many refusals: the next one is followed by the longest backoff.
    await pool.query('UPDATE audit_outbox SET attempts = 20 WHERE source = $1', [intakeSource(one.id)]);
    audit.start();
    try {
      await until(() => state.posts.some((p) => p[0].note === 'big'), 10_000, 'the key\'s event was not tried');
      await own(9);
      await until(() => state.delivered.some((e) => e.token?.pool === 'p9'), 5 * AUDIT_DELIVERY.pollMs, 'RPA Control\'s own event waited for another lane\'s backoff');
      const { rows: [row] } = await pool.query('SELECT next_attempt_at, delivered_at FROM audit_outbox WHERE source = $1', [intakeSource(one.id)]);
      assert.equal(row.delivered_at, null);
      assert.ok(new Date(row.next_attempt_at).getTime() - state.now >= AUDIT_DELIVERY.maxBackoffMs / 2, 'the key\'s event is still waiting out its backoff');
    } finally {
      await audit.close();
    }
  });
});
