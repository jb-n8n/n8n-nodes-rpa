// The audit outbox (src/audit.mjs): the events RPA Control writes itself, in the transaction of the change they record,
// the two records of every data channel (bot.run), and the delivery to an HTTPS receiver (a stub with a self-signed
// certificate here): signed batches of JSON lines, retried with backoff, given up after 7 days of failure and kept, and
// no secret in any event. The settings, the signature and the pages that document them need no database; the rest needs
// Postgres: skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set, and run in CI's control-db job
// (Postgres 16 and 17, direct and through PgBouncer), where RPA_CONTROL_REQUIRE_DB=1 makes a missing database a failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { inspect } from 'node:util';
import { FakeMachine } from '../protocol/fake-machine.mjs';
import { encodeRunMetadata, secretHash } from '../protocol/messages.mjs';
import { openWebSocket, UpgradeRefusedError } from '../protocol/ws.mjs';
import {
  AUDIT_DELIVERY, AUDIT_EVENTS, AUDIT_SOURCE, auditStatus, createAudit, recordEvent, SIGNATURE_HEADER, signBody, verifySignature,
} from '../src/audit.mjs';
import { ConfigError, loadConfig, SETTINGS } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { runMigrate } from '../src/migrate.mjs';
import { createMetrics, METRIC_NAMES } from '../src/metrics.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { createLeader } from '../src/leader.mjs';
import { ROLES } from '../src/role.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';
import { testCertificate } from './tls-helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (promise, ms, what) => Promise.race([promise, sleep(ms).then(() => { throw new Error(`${what}: not within ${ms} ms`); })]);
/** Resolves once cond() holds; fails after ms, and stops checking then (a check left running keeps the file running). */
const until = async (cond, ms, what) => {
  const end = performance.now() + ms;
  while (!(await cond())) {
    if (performance.now() >= end) throw new Error(`${what}: not within ${ms} ms`);
    await sleep(10);
  }
};
const DAY = 86_400_000;
const FUTURE = '2999-01-01T00:00:00Z';

// Test material only: nothing here is a real secret.
const HMAC_KEY = `hmac-${randomBytes(24).toString('hex')}`;
const AUTHORIZATION = `Splunk ${randomUUID()}`;
const ADMIN_KEY = issueSecret('adminKey').secret;
const DB_URL = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`;
const SIEM = testCertificate('siem.example.com');

/** The settings, with secret files from a map (no file is read). */
/** Settings read for role (RPA Control unless given): the public host and the database URL file with its prefix, then env. */
function settings(env = {}, files = {}, role = ROLES.control) {
  const P = role.settingsPrefix;
  const map = {
    '/run/secrets/db-url': DB_URL,
    '/run/secrets/audit-hmac': HMAC_KEY,
    '/run/secrets/audit-auth': AUTHORIZATION,
    '/run/secrets/audit-ca': SIEM.cert,
    '/run/secrets/admin-key': ADMIN_KEY,
    ...files,
  };
  return loadConfig(
    { [`${P}PUBLIC_HOSTS`]: 'rpa.example.com', [`${P}DATABASE_URL_FILE`]: '/run/secrets/db-url', ...env },
    {
      role,
      readFile: (path) => {
        if (Object.hasOwn(map, path)) return map[path];
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    },
  );
}
const ENDPOINT = { RPA_CONTROL_AUDIT_URL: 'https://siem.example.com/collector', RPA_CONTROL_AUDIT_HMAC_KEY_FILE: '/run/secrets/audit-hmac' };

function refused(fn, re) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ConfigError, `a ConfigError, got ${err}`);
    assert.match(err.message, re);
    for (const secret of [HMAC_KEY, AUTHORIZATION, '/run/secrets', 'abc123token']) assert.ok(!err.message.includes(secret), `the message holds no ${secret}`);
    return true;
  });
}

// ---- settings

test('audit delivery is off by default: events are stored, and delivered events are kept 30 days', () => {
  const c = settings();
  assert.equal(c.audit.endpoint, undefined);
  assert.equal(c.audit.retentionDays, 30);
  assert.equal(settings({ RPA_CONTROL_AUDIT_RETENTION_DAYS: '365' }).audit.retentionDays, 365);
});

test('an audit address with its HMAC key: the host is shown, the address, key and Authorization value never are', () => {
  const c = settings({ ...ENDPOINT, RPA_CONTROL_AUDIT_AUTHORIZATION_FILE: '/run/secrets/audit-auth', RPA_CONTROL_AUDIT_CA_FILE: '/run/secrets/audit-ca' });
  const e = c.audit.endpoint;
  assert.equal(e.host, 'siem.example.com');
  assert.equal(e.url, 'https://siem.example.com/collector');
  assert.equal(e.hmacKey, HMAC_KEY);
  assert.equal(e.authorization, AUTHORIZATION);
  assert.equal(e.ca, SIEM.cert.trim());
  for (const text of [JSON.stringify(c), inspect(c, { depth: 5 }), String(e)]) {
    for (const secret of [HMAC_KEY, AUTHORIZATION, '/collector']) assert.ok(!text.includes(secret), `${secret} is not shown`);
  }
  // An address with a secret in its query or path comes from a file, and is then taken as it is.
  const fromFile = settings(
    { RPA_CONTROL_AUDIT_URL_FILE: '/run/secrets/audit-url', RPA_CONTROL_AUDIT_HMAC_KEY_FILE: '/run/secrets/audit-hmac' },
    { '/run/secrets/audit-url': 'https://collect.example.com/receiver/v1/http/abc123token?x=abc123token\n' },
  );
  assert.equal(fromFile.audit.endpoint.host, 'collect.example.com');
  assert.ok(!inspect(fromFile, { depth: 5 }).includes('abc123token'));
});

test('audit settings that are wrong, missing or misspelt are refused at start, naming the setting and never a value', () => {
  const short = { '/run/secrets/audit-hmac': 'too-short' };
  for (const [env, re, files] of [
    [{ ...ENDPOINT, RPA_CONTROL_AUDIT_URL: 'http://siem.example.com/collector' }, /RPA_CONTROL_AUDIT_URL must be an https:\/\/ address/],
    [{ ...ENDPOINT, RPA_CONTROL_AUDIT_URL: 'https://user:abc123token@siem.example.com/' }, /no user name, password/],
    [{ ...ENDPOINT, RPA_CONTROL_AUDIT_URL: 'https://siem.example.com/c?token=abc123token' }, /has a query.*RPA_CONTROL_AUDIT_URL_FILE/],
    [{ ...ENDPOINT, RPA_CONTROL_AUDIT_URL: 'siem.example.com' }, /https:\/\//],
    [{ ...ENDPOINT, RPA_CONTROL_AUDIT_URL_FILE: '/run/secrets/audit-hmac' }, /not both/],
    [{ RPA_CONTROL_AUDIT_URL: 'https://siem.example.com/' }, /RPA_CONTROL_AUDIT_HMAC_KEY_FILE is required/],
    [ENDPOINT, /at least 32 characters/, short],
    [{ RPA_CONTROL_AUDIT_HMAC_KEY_FILE: '/run/secrets/audit-hmac' }, /RPA_CONTROL_AUDIT_HMAC_KEY_FILE is set without RPA_CONTROL_AUDIT_URL/],
    [{ RPA_CONTROL_AUDIT_CA_FILE: '/run/secrets/audit-ca' }, /RPA_CONTROL_AUDIT_CA_FILE is set without RPA_CONTROL_AUDIT_URL/],
    [{ RPA_CONTROL_AUDIT_AUTHORIZATION_FILE: '/run/secrets/audit-auth' }, /RPA_CONTROL_AUDIT_AUTHORIZATION_FILE is set without/],
    [{ ...ENDPOINT, RPA_CONTROL_AUDIT_CA_FILE: '/run/secrets/audit-auth' }, /RPA_CONTROL_AUDIT_CA_FILE must hold PEM/],
    [{ ...ENDPOINT, RPA_CONTROL_AUDIT_HMAC_KEY_FILE: 'relative/path' }, /absolute path/],
    [{ RPA_CONTROL_AUDIT_HMAC_KEY: HMAC_KEY }, /RPA_CONTROL_AUDIT_HMAC_KEY is a secret in the environment/],
    [{ RPA_CONTROL_AUDIT_AUTHORIZATION: AUTHORIZATION }, /RPA_CONTROL_AUDIT_AUTHORIZATION is not a setting: this value is read from a file only/],
    [{ RPA_CONTROL_AUDIT_UR: 'https://siem.example.com/' }, /did you mean RPA_CONTROL_AUDIT_URL\?/],
    [{ RPA_CONTROL_AUDIT_RETENTION_DAY: '30' }, /did you mean RPA_CONTROL_AUDIT_RETENTION_DAYS\?/],
    [{ RPA_CONTROL_AUDIT_HMAC_KEY_FILES: '/run/secrets/audit-hmac' }, /did you mean RPA_CONTROL_AUDIT_HMAC_KEY_FILE\?/],
    [{ RPA_CONTROL_AUDIT_RETENTION_DAYS: '0' }, /1 to 3650/],
    [{ RPA_CONTROL_AUDIT_RETENTION_DAYS: '3651' }, /1 to 3650/],
  ]) {
    refused(() => settings(env, files), re);
  }
});

test('the migration step (the first thing migrate-and-serve runs) logs a refused audit setting in its own sentence, not as a failed migration', async () => {
  const mem = memoryLog();
  let exited;
  const proc = { exitCode: undefined, exit: (code) => { exited = code; } };
  // No database is reached: the settings are refused first.
  await runMigrate({
    env: { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: 'postgres://rpa_control@127.0.0.1:1/rpa_control', RPA_CONTROL_AUDIT_URL: 'https://siem.example.com/collector' },
    log: mem.log,
    proc,
  });
  await until(() => exited !== undefined, 2000, 'the exit');
  assert.equal(exited, 1);
  const [line, ...rest] = mem.entries();
  assert.deepEqual(rest, [], 'one line');
  assert.equal(line.level, 'error');
  assert.match(line.msg, /^RPA_CONTROL_AUDIT_HMAC_KEY_FILE is required with RPA_CONTROL_AUDIT_URL: every delivery is signed/);
  assert.ok(!mem.text().includes('cannot migrate'), mem.text());
});

// ---- the signature

test('X-RPA-Signature is sha256= and the HMAC-SHA256 of the body: it verifies, and a changed body or another key does not', () => {
  const body = Buffer.from('{"event":"bot.run","seq":0}\n{"event":"bot.run","seq":1}\n');
  const header = signBody(HMAC_KEY, body);
  assert.equal(header, `sha256=${createHmac('sha256', HMAC_KEY).update(body).digest('hex')}`);
  assert.equal(SIGNATURE_HEADER, 'X-RPA-Signature');
  assert.equal(verifySignature(HMAC_KEY, body, header), true);
  const changed = Buffer.from(body);
  changed[changed.length - 3] ^= 1;
  assert.equal(verifySignature(HMAC_KEY, changed, header), false, 'a changed body');
  assert.equal(verifySignature(`${HMAC_KEY}x`, body, header), false, 'another key');
  for (const bad of [undefined, '', header.slice(7), `sha1=${header.slice(7)}`, `${header}0`]) assert.equal(verifySignature(HMAC_KEY, body, bad), false, String(bad));
});

// ---- the pages

const root = new URL('../../../', import.meta.url);
/** A page of the repository; empty when it is missing (its tests then fail, the others still run). */
const read = (path) => {
  try {
    return readFileSync(new URL(path, root), 'utf8');
  } catch {
    return '';
  }
};
const page = read('docs/reference/audit-events.md');
const readme = read('images/control/README.md');
const install = read('docs/install/rpa-control.md');
const section = (text, title) => {
  const start = text.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `the page has a section ${title}`);
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start, end < 0 ? undefined : end);
};

test('the audit events page has one row for every event RPA Control writes, and none it does not', () => {
  const rows = [...section(page, 'Events').matchAll(/^\| `([a-z][a-z.-]*)` \|/gm)].map((m) => m[1]);
  assert.deepEqual([...rows].sort(), Object.keys(AUDIT_EVENTS).sort());
  assert.equal(new Set(rows).size, rows.length, 'each once');
});

test('the audit events page states the signature, the delivery numbers, and verifies with the code', () => {
  const delivery = section(page, 'Delivery');
  assert.match(delivery, /`X-RPA-Signature: sha256=/);
  assert.match(delivery, new RegExp(`${AUDIT_DELIVERY.retryDays} days`));
  assert.match(delivery, new RegExp(`${AUDIT_DELIVERY.batchEvents} events`));
  assert.match(delivery, /1 MiB/);
  assert.match(delivery, /1 s.*5 minutes/s);
  assert.match(delivery, /30 s/);
  assert.match(delivery, /`413 Payload Too Large`.*half as many events and half the bytes.*down to one event.*not grown back/s);
  assert.match(readme, /A `413` answer halves the batch \(events and bytes\).*down to one event.*kept until a restart/s);
  // The verification example on the page (this repository's own text), run against a body this module signed.
  const example = /```js\n([\s\S]*?)```/.exec(section(page, 'Checking the signature'));
  assert.ok(example, 'a JavaScript example');
  const body = Buffer.from('{"event":"key.use"}\n');
  const check = new Function('require', 'key', 'body', 'header', `${example[1]}\nreturn verify(key, body, header);`);
  const require = (m) => (m === 'node:crypto' ? nodeCrypto : assert.fail(`the example needs only node:crypto, not ${m}`));
  assert.equal(check(require, HMAC_KEY, body, signBody(HMAC_KEY, body)), true);
  assert.equal(check(require, HMAC_KEY, Buffer.from('{"event":"key.usf"}\n'), signBody(HMAC_KEY, body)), false);
});

test('the README lists every setting and every metric; the install guide links the audit events page', () => {
  for (const name of Object.keys(SETTINGS)) assert.match(readme, new RegExp(`^\\| \`${name}\` \\|`, 'm'), name);
  for (const name of METRIC_NAMES) assert.match(readme, new RegExp(`^\\| \`${name}(?:\\{[a-z,]+\\})?\` \\|`, 'm'), name);
  assert.match(install, /\(\.\.\/reference\/audit-events\.md(?:#[a-z-]+)?\)/);
  assert.match(readme, /\(\.\.\/\.\.\/docs\/reference\/audit-events\.md(?:#[a-z-]+)?\)/);
});

test('events past their days of retries are looked for once a minute however many rounds run, and in the first round of each lead', async () => {
  // A stand-in for the outbox with nothing waiting: it counts the statements that look for events to give up.
  const db = {
    checks: 0,
    async query(text) {
      if (/SET abandoned_at = now\(\)/.test(text)) db.checks++;
      return { rows: [], rowCount: 0 };
    },
  };
  const listeners = new Set();
  let leading = true;
  const leader = {
    isLeader: () => leading,
    fenced: db,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const lead = (on) => {
    leading = on;
    for (const fn of listeners) fn({ leading: on, epoch: 1, reason: on ? 'expired' : 'released' });
  };
  const clock = { now: 1_000_000 };
  const start = clock.now;
  const endpoint = { url: 'https://siem.example.com/collector', host: 'siem.example.com', hmacKey: 'k'.repeat(32) };
  const audit = createAudit({ pool: db, settings: { endpoint, retentionDays: 30 }, log: memoryLog().log, now: () => clock.now, leader, post: async () => assert.fail('nothing waits') });
  assert.equal(AUDIT_DELIVERY.abandonCheckMs, 60_000, 'once a minute');
  // A backlog drained in rounds that follow each other at once: the first round looks, the others in that minute do not.
  for (let i = 0; i < 200; i++) {
    await audit.tick();
    clock.now += 250;
  }
  clock.now = start + AUDIT_DELIVERY.abandonCheckMs - 1;
  await audit.tick();
  assert.equal(db.checks, 1, '201 rounds within a minute look once');
  clock.now = start + AUDIT_DELIVERY.abandonCheckMs;
  await audit.tick();
  assert.equal(db.checks, 2, 'a minute later it looks again');
  await audit.tick();
  assert.equal(db.checks, 2);
  // A lead that ends and begins again within the minute: the first round of the new lead looks.
  lead(false);
  await audit.tick();
  assert.equal(db.checks, 2, 'a replica that does not lead does not look');
  lead(true);
  await audit.tick();
  assert.equal(db.checks, 3, 'the first round of a new lead looks');
  await audit.tick();
  assert.equal(db.checks, 3);
  // Also when the lead changed between two rounds, with no round in between.
  lead(false);
  lead(true);
  await audit.tick();
  assert.equal(db.checks, 4);
  await audit.close();
});

// ---- with a database

/** A free port on the loopback. */
function freePort() {
  return new Promise((resolve) => {
    const probe = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** A request to the admin API with the admin key, another key, or (key: null) none. */
async function call(base, method, path, { key = ADMIN_KEY, body } = {}) {
  const headers = {};
  if (key !== null) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

/** The events in the outbox, oldest first, as stored. */
/** Moves rows' times back by whole days, as time passing would: the owner turns the guard off for one transaction. */
async function age(pool, seqs, days) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE audit_outbox DISABLE TRIGGER audit_outbox_guard_update');
    await c.query(
      `UPDATE audit_outbox SET created_at = created_at - make_interval(days => $2), delivered_at = delivered_at - make_interval(days => $2),
         abandoned_at = abandoned_at - make_interval(days => $2) WHERE seq = ANY($1::bigint[])`,
      [seqs, days],
    );
    await c.query('ALTER TABLE audit_outbox ENABLE TRIGGER audit_outbox_guard_update');
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const outbox = async (pool, where = 'TRUE') => (await pool.query(`SELECT seq, source, source_instance, source_seq, event, delivered_at, abandoned_at FROM audit_outbox WHERE ${where} ORDER BY seq`)).rows;

/**
 * A running control on a fresh, migrated database, its service listener at its own public host name (so a machine signs
 * for the audience it is configured with), and the admin key on. Delivery is driven by the test (deliverAudit off).
 */
async function withLive(fn, env = {}) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    // Found free only now, just before it is listened on: another test process could take it during the migration.
    const port = await freePort();
    const mem = memoryLog();
    const config = settings({
      RPA_CONTROL_PUBLIC_HOSTS: `127.0.0.1:${port}`,
      RPA_CONTROL_ADMIN_KEY_FILE: '/run/secrets/admin-key',
      RPA_CONTROL_ADMIN_KEY_EXPIRES: FUTURE,
      ...env,
    });
    const control = createControl({ config, pool, log: mem.log, deliverAudit: false });
    await control.listen({ service: { host: '127.0.0.1', port }, admin: LOOPBACK.admin });
    const machines = [];
    const workers = [];
    const service = control.address('service');
    const admin = control.address('admin');
    /** A machine enrolled with a new token of `pool` (approved when approval is on) and connected, its first heartbeat in. */
    const machine = async (name, poolName = 'finance') => {
      const token = (await call(admin, 'POST', '/v1/admin/tokens', { body: { pool: poolName } })).json.token;
      const m = new FakeMachine({ heartbeatMs: 1000, minHeartbeatGapMs: 100 });
      machines.push(m);
      const res = await fetch(`${service}/v1/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: m.enrollBody({ baseUrl: service, token, name }) });
      const enrolled = await res.json();
      assert.equal(res.status, 200, JSON.stringify(enrolled));
      m.machineId = enrolled.machineId;
      if (enrolled.status === 'pending') assert.equal((await call(admin, 'POST', `/v1/admin/machines/${name}/approve`)).status, 200);
      await m.connect(service);
      await until(() => control.registry.get(m.machineId)?.heartbeat, 5000, 'the first heartbeat');
      return { m, token };
    };
    /** A worker's connect: { conn, texts, closed, ready() }, or the refusal { status, error }. */
    const worker = async (clientKey, query, headers = {}) => {
      let opened;
      try {
        opened = await openWebSocket(`${service}/v1/connect?${query}`, { headers: { Authorization: `Bearer ${clientKey}`, ...headers } });
      } catch (e) {
        if (!(e instanceof UpgradeRefusedError)) throw e;
        return { status: e.status, error: JSON.parse(e.body).error };
      }
      const w = { conn: opened.conn, texts: [] };
      workers.push(w);
      w.closed = new Promise((resolve) => w.conn.on('close', resolve));
      w.conn.on('text', (t) => w.texts.push(t));
      w.conn.start();
      w.ready = async () => {
        await until(() => w.texts.length > 0 || w.conn.closed, 5000, 'ready');
        return w.texts.length > 0 ? JSON.parse(w.texts[0]) : undefined;
      };
      return w;
    };
    try {
      await fn({ pool, control, mem, service, admin, machine, worker, port });
    } finally {
      for (const w of workers) w.conn.destroy();
      for (const m of machines) m.close();
      await control.close(0);
    }
  });
}

/** A client key made through the admin API: { id, key (the bare rpa_ck_…), bound }. */
async function clientKey(admin, name = 'n8n-prod', pools = ['finance']) {
  const made = await call(admin, 'POST', '/v1/admin/client-keys', { body: { name, pools } });
  assert.equal(made.status, 201);
  return { id: made.json.id, valueId: made.json.valueId, key: made.json.clientKey.split('@')[0], bound: made.json.clientKey };
}

/** X-RPA-Run as a worker could send it: any JSON object, unchecked by this side. */
const rawRun = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

test('events are numbered per instance from 0 without a gap: a change that rolls back gives its number back', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const instance = randomUUID();
    const inTx = async (fn) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await fn(c);
        await c.query('COMMIT');
        return r;
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
    };
    await assert.rejects(inTx(async (c) => {
      await recordEvent(c, 'token.revoke', { token: { id: 'gone' } }, { instance });
      throw new Error('the change failed after its event was written');
    }), /the change failed/);
    await assert.rejects(recordEvent(pool, 'machine.online', {}, { instance }), TypeError, 'a name that is not an event of the list');
    // Writers at once, every third rolling back: the numbers that reach the outbox are 0, 1, 2, ... in insertion order.
    const results = await Promise.allSettled(Array.from({ length: 18 }, (_, i) => inTx(async (c) => {
      await c.query('SELECT pg_sleep(0.005)');
      await recordEvent(c, 'token.revoke', { token: { id: `t${i}` } }, { instance });
      if (i % 3 === 0) throw new Error('rolled back');
    })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 12);
    const rows = await outbox(pool, `source_instance = '${instance}'`);
    assert.deepEqual(rows.map((r) => Number(r.source_seq)), Array.from({ length: 12 }, (_, i) => i), 'contiguous, in the order of seq');
    for (const r of rows) {
      assert.equal(r.source, AUDIT_SOURCE);
      assert.equal(r.event.instance, instance);
      assert.equal(r.event.seq, Number(r.source_seq));
      assert.equal(r.event.source, AUDIT_SOURCE);
      assert.equal(r.event.v, 1);
      assert.match(r.event.id, /^[0-9a-f-]{36}$/);
      assert.match(r.event.time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    }
  });
});

test('a refused or failed change writes no event; each admin request with the key is one key.use', { skip: dbSkip }, async () => {
  await withLive(async ({ pool, admin, service }) => {
    await pool.query("INSERT INTO machines (name, pool, public_key, status) VALUES ('pc-01', 'finance', 'key-1', 'active')");
    const answers = [
      await call(admin, 'POST', '/v1/admin/machines/pc-01/approve'), // not pending: 409
      await call(admin, 'POST', '/v1/admin/machines/pc-99/revoke'), // no such machine: 404
      await call(admin, 'POST', `/v1/admin/tokens/${randomUUID()}/revoke`),
      await call(admin, 'POST', `/v1/admin/client-keys/${randomUUID()}/revoke`),
      await call(admin, 'POST', '/v1/admin/tokens', { body: { pool: 'finance', uses: 501 } }),
      await call(admin, 'POST', '/v1/admin/client-keys', { body: { name: 'k', pools: [] } }),
    ];
    assert.deepEqual(answers.map((a) => a.status), [409, 404, 404, 404, 400, 400]);
    const enroll = await fetch(`${service}/v1/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: new FakeMachine().enrollBody({ baseUrl: service, token: issueSecret('enrollmentToken').secret, name: 'pc-02' }),
    });
    assert.equal(enroll.status, 403);
    const events = (await outbox(pool)).map((r) => r.event);
    assert.deepEqual(events.map((e) => e.event), Array(6).fill('key.use'), 'only the uses of the admin key');
    assert.deepEqual(events.map((e) => e.outcome), Array(6).fill('ok'));
  });
});

test('every data channel yields two bot.run events whatever the worker sends, each with the authenticated client key', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withLive(async ({ pool, admin, machine, worker }) => {
    const { m } = await machine('PC-01');
    const k = await clientKey(admin);
    const runs = (channel) => outbox(pool, `event->>'event' = 'bot.run' AND event->>'channel' = '${channel}'`).then((rows) => rows.map((r) => r.event));
    const twoRecords = async (channel) => {
      await until(async () => (await runs(channel)).length === 2, 5000, `two records of ${channel}`);
      return runs(channel);
    };

    // 1. Every field declared, a policy hash; the worker ends the channel.
    const declared = { workflowId: 'Kd8fQ2xLm0aB7cZp', executionId: '4711', mode: 'run', bot: 'Invoice export', version: 3, hash: 'c'.repeat(64), keyFingerprint: 'f'.repeat(64) };
    const w1 = await worker(k.key, 'pool=finance&waitMs=5000', { 'X-RPA-Run': encodeRunMetadata(declared), 'X-RPA-Policy-Hash': 'b'.repeat(64) });
    const ready1 = await w1.ready();
    w1.conn.close(1000);
    await w1.closed;
    const [start1, end1] = await twoRecords(ready1.channel);
    assert.deepEqual([start1.phase, end1.phase], ['start', 'end']);
    for (const e of [start1, end1]) {
      assert.deepEqual(e.clientKey, { id: k.id, name: 'n8n-prod', value: k.valueId });
      assert.equal(e.actor, `client-key:${k.id}`);
      assert.deepEqual(e.machine, { id: m.machineId, name: 'PC-01', pool: 'finance' });
      assert.deepEqual(e.run, declared, 'kept as declared');
      assert.equal(e.policyHash, 'b'.repeat(64));
    }
    assert.equal(end1.endedBy, 'worker');
    assert.ok(Number.isInteger(end1.durationMs));

    // 2. Only the required fields, and fields that claim another key or source: the record names the key that
    //    authenticated; the claims are not kept. The machine is free again after its next heartbeat.
    const forged = { workflowId: 'wf2', executionId: 'ex2', mode: 'proof', hash: 'd'.repeat(64), clientKey: { id: 'forged' }, clientKeyId: 'forged', source: 'elsewhere' };
    const w2 = await worker(k.key, 'machine=pc-01&waitMs=5000', { 'X-RPA-Run': rawRun(forged) });
    const ready2 = await w2.ready();
    // 3. A bot name shaped like a key is not stored as written: no secret of that shape reaches the outbox.
    const lookalike = `rpa_ck_${randomBytes(32).toString('base64url')}`;
    // The admin revokes the key while the channel is open: the service ends it.
    assert.equal((await call(admin, 'POST', `/v1/admin/client-keys/${k.id}/revoke`)).status, 200);
    await w2.closed;
    const [start2, end2] = await twoRecords(ready2.channel);
    for (const e of [start2, end2]) {
      assert.deepEqual(e.clientKey, { id: k.id, name: 'n8n-prod', value: k.valueId });
      assert.deepEqual(e.run, { workflowId: 'wf2', executionId: 'ex2', mode: 'proof', hash: 'd'.repeat(64) });
      assert.equal(e.source, AUDIT_SOURCE);
      assert.equal(e.policyHash, undefined);
    }
    assert.equal(end2.endedBy, 'service');

    const k2 = await clientKey(admin, 'n8n-two');
    const w3 = await worker(k2.key, 'pool=finance&waitMs=5000', { 'X-RPA-Run': encodeRunMetadata({ workflowId: 'wf3', executionId: 'ex3', mode: 'try', hash: 'e'.repeat(64), bot: lookalike }) });
    const ready3 = await w3.ready();
    w3.conn.destroy(); // the worker just goes away
    const [start3, end3] = await twoRecords(ready3.channel);
    assert.deepEqual(start3.clientKey, { id: k2.id, name: 'n8n-two', value: k2.valueId });
    assert.equal(start3.run.bot, '[redacted]');
    assert.equal(end3.endedBy, 'worker');
    assert.ok(!JSON.stringify(await outbox(pool)).includes(lookalike));

    // A connect that is refused opens no channel and writes no record.
    assert.equal((await worker(k2.key, 'pool=elsewhere&waitMs=0', { 'X-RPA-Run': encodeRunMetadata({ workflowId: 'w', executionId: 'e', mode: 'run', hash: 'a'.repeat(64) }) })).status, 403);

    // A start that cannot be recorded opens no channel: the worker is closed with internal_error before `ready`.
    await pool.query('ALTER TABLE audit_sequences RENAME TO audit_sequences_away');
    const w4 = await worker(k2.key, 'pool=finance&waitMs=5000', { 'X-RPA-Run': encodeRunMetadata({ workflowId: 'wf4', executionId: 'ex4', mode: 'run', hash: 'a'.repeat(64) }) });
    const closed4 = await within(w4.closed, 8000, 'closed');
    assert.deepEqual([closed4.code, closed4.reason], [1011, 'internal_error']);
    assert.equal(w4.texts.length, 0, 'no ready');
    await pool.query('ALTER TABLE audit_sequences_away RENAME TO audit_sequences');
    // ... and the machine serves the next run.
    const w5 = await worker(k2.key, 'pool=finance&waitMs=8000', { 'X-RPA-Run': encodeRunMetadata({ workflowId: 'wf5', executionId: 'ex5', mode: 'run', hash: 'a'.repeat(64) }) });
    const ready5 = await w5.ready();
    w5.conn.close(1000);
    assert.equal((await twoRecords(ready5.channel)).length, 2);

    const all = (await outbox(pool, "event->>'event' = 'bot.run'")).map((r) => r.event);
    assert.equal(all.length, 8, 'two per channel, four channels');
    assert.equal(new Set(all.map((e) => e.channel)).size, 4);
  });
});

/** An HTTPS receiver with the test certificate: records each request; answers `status` (a number or a function). */
async function receiver() {
  const r = { requests: [], status: 503 };
  const server = createHttpsServer({ cert: SIEM.cert, key: SIEM.key }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const status = typeof r.status === 'function' ? r.status(body) : r.status;
      r.requests.push({ body, headers: req.headers, method: req.method, path: req.url, status });
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(status === 200 ? 'ok' : `refused ${HMAC_KEY.slice(0, 4)}`);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  r.url = `https://127.0.0.1:${server.address().port}/collector`;
  r.close = () => new Promise((resolve) => server.close(() => resolve()));
  /** The events of the requests that were answered 200, in the order received. */
  r.delivered = () => r.requests.filter((q) => q.status === 200).flatMap((q) => q.body.toString('utf8').trimEnd().split('\n').map((l) => JSON.parse(l)));
  return r;
}

/** The audit settings for the receiver: its address, the HMAC key, the Authorization value and its certificate as CA. */
const receiverSettings = (r, env = {}) => settings({
  RPA_CONTROL_AUDIT_URL: r.url,
  RPA_CONTROL_AUDIT_HMAC_KEY_FILE: '/run/secrets/audit-hmac',
  RPA_CONTROL_AUDIT_AUTHORIZATION_FILE: '/run/secrets/audit-auth',
  RPA_CONTROL_AUDIT_CA_FILE: '/run/secrets/audit-ca',
  ...env,
}).audit;

/** Runs rounds of delivery on the test's clock until the clock passes `endAt` or stop() holds, moving it by each wait. */
async function deliver(audit, clock, { endAt = Infinity, stop = () => false, step } = {}) {
  let rounds = 0;
  while (clock.now < endAt && !(await stop())) {
    const r = await audit.tick();
    clock.now += step ?? Math.max(r.waitMs, 1);
    if (++rounds > 5000) assert.fail('delivery did not finish');
  }
  return rounds;
}

test('the receiver down for an hour, then up: every event delivered once, signed, and in order per source instance', { skip: dbSkip, timeout: 120_000 }, async () => {
  const r = await receiver();
  try {
    await withDatabase(async (pool) => {
      await migrate(pool, { log: () => {} });
      const clock = { now: Date.now() };
      const mem = memoryLog();
      const audit = createAudit({ pool, settings: receiverSettings(r), log: mem.log, now: () => clock.now, random: () => 0.5, instance: randomUUID() });
      const [a, b] = [randomUUID(), randomUUID()];
      const write = (instance, n) => recordEvent(pool, 'machine.connect', { machine: { id: randomUUID(), name: `pc-${n}`, pool: 'finance' } }, { instance });
      for (let i = 0; i < 30; i++) await write(i % 3 === 0 ? a : b, i);
      const start = clock.now;
      await deliver(audit, clock, { endAt: start + 30 * 60_000 });
      // More events while the receiver is down (two batches' worth, so the order over batches is tested too).
      for (let i = 30; i < 250; i++) await write(i % 2 === 0 ? a : b, i);
      await deliver(audit, clock, { endAt: start + 3_600_000 });
      const failed = r.requests.length;
      assert.ok(failed >= 10 && failed <= 40, `retried with a backoff: ${failed} requests in the hour`);
      assert.ok(r.requests.every((q) => q.status === 503));
      const down = await auditStatus(pool, receiverSettings(r));
      assert.equal(down.backlog, 250);
      assert.equal(down.lastError, 'HTTP 503');
      assert.equal(down.lastDeliveredAt, null);
      // What a failed attempt leaves in the outbox is a status or a code, never the address, the answer or a key.
      const errors = (await pool.query('SELECT DISTINCT last_error FROM audit_outbox WHERE last_error IS NOT NULL')).rows.map((row) => row.last_error);
      assert.deepEqual(errors, ['HTTP 503']);
      assert.ok(!mem.text().includes(HMAC_KEY) && !mem.text().includes(AUTHORIZATION) && !mem.text().includes('/collector'));

      r.status = 200;
      await deliver(audit, clock, { stop: async () => (await auditStatus(pool, receiverSettings(r))).backlog === 0 });
      const delivered = r.delivered();
      const stored = await outbox(pool);
      assert.equal(stored.length, 250);
      assert.ok(stored.every((row) => row.delivered_at !== null && row.abandoned_at === null));
      assert.deepEqual(delivered.map((e) => e.id).sort(), stored.map((row) => row.event.id).sort(), 'every event once');
      for (const instance of [a, b]) {
        const seqs = delivered.filter((e) => e.instance === instance).map((e) => e.seq);
        assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => i), `instance ${instance}: 0, 1, 2, ... in order`);
      }
      for (const q of r.requests) {
        assert.equal(q.method, 'POST');
        assert.equal(q.path, '/collector');
        assert.equal(q.headers['content-type'], 'application/x-ndjson');
        assert.equal(q.headers.authorization, AUTHORIZATION);
        assert.equal(verifySignature(HMAC_KEY, q.body, q.headers['x-rpa-signature']), true, 'the HMAC verifies');
        const changed = Buffer.from(q.body);
        changed[10] ^= 1;
        assert.equal(verifySignature(HMAC_KEY, changed, q.headers['x-rpa-signature']), false, 'a changed body does not');
        assert.ok(q.body.length <= AUDIT_DELIVERY.batchBytes);
        assert.ok(q.body.toString('utf8').trimEnd().split('\n').length <= AUDIT_DELIVERY.batchEvents);
      }
      assert.equal(audit.counters.delivered, 250);
      assert.equal(audit.counters.failures, failed);
      const up = await auditStatus(pool, receiverSettings(r));
      assert.deepEqual([up.backlog, up.abandoned, up.lastError, up.endpoint], [0, 0, 'HTTP 503', '127.0.0.1:' + new URL(r.url).port]);
      assert.match(up.lastDeliveredAt, /^\d{4}-/);
      await audit.close();
    });
  } finally {
    await r.close();
  }
});

test('delivery that fails for 7 days gives up the events that waited all that time: abandoned, counted, never deleted', { skip: dbSkip, timeout: 120_000 }, async () => {
  const r = await receiver();
  try {
    await withDatabase(async (pool) => {
      await migrate(pool, { log: () => {} });
      const clock = { now: Date.now() };
      const mem = memoryLog();
      const audit = createAudit({ pool, settings: receiverSettings(r), log: mem.log, now: () => clock.now, random: () => 0.5, instance: randomUUID() });
      for (let i = 0; i < 5; i++) await recordEvent(pool, 'token.revoke', { token: { id: `old-${i}` } });
      // The days count from the first failed attempt. A new event is due at the database's now(), which can be ahead of
      // this process's clock by a little: wait for that attempt rather than assume the first round makes it.
      await deliver(audit, clock, { stop: () => r.requests.length > 0 });
      const start = clock.now;
      await deliver(audit, clock, { endAt: start + 3 * DAY, step: 6 * 3_600_000 });
      // An event written on day 3 of the outage waits from then on.
      await recordEvent(pool, 'token.revoke', { token: { id: 'day-3' } });
      await deliver(audit, clock, { endAt: start + 7 * DAY + 7 * 3_600_000, step: 6 * 3_600_000 });
      const rows = await outbox(pool);
      assert.equal(rows.length, 6, 'nothing deleted');
      assert.deepEqual(rows.map((row) => [row.event.token.id, row.abandoned_at !== null]), [
        ['old-0', true], ['old-1', true], ['old-2', true], ['old-3', true], ['old-4', true], ['day-3', false],
      ]);
      assert.equal(audit.counters.abandoned, 5);
      assert.match(mem.text(), /abandoned/);
      const metrics = await createMetrics({ pool, cacheMs: 0 }).render();
      assert.match(metrics, /^rpa_control_audit_outbox_abandoned 5$/m);
      assert.match(metrics, /^rpa_control_audit_outbox_pending 1$/m);
      assert.equal((await auditStatus(pool, receiverSettings(r))).abandoned, 5);
      // The database keeps them, whoever asks.
      await assert.rejects(pool.query('DELETE FROM audit_outbox WHERE abandoned_at IS NOT NULL'), (e) => e.code === '23001');
      await assert.rejects(pool.query("UPDATE audit_outbox SET event = '{}' WHERE abandoned_at IS NOT NULL"), (e) => e.code === '23001');
      await assert.rejects(pool.query('UPDATE audit_outbox SET abandoned_at = NULL WHERE abandoned_at IS NOT NULL'), (e) => e.code === '23001');
      await assert.rejects(pool.query('UPDATE audit_outbox SET delivered_at = now() WHERE abandoned_at IS NOT NULL'), (e) => e.code === '23001');
      await assert.rejects(pool.query('TRUNCATE audit_outbox'), (e) => e.code === '23001');
      await age(pool, rows.map((row) => row.seq), 400);
      await assert.rejects(pool.query('DELETE FROM audit_outbox WHERE abandoned_at IS NOT NULL'), (e) => e.code === '23001');

      // The receiver comes back: the day-3 event and new ones are delivered; the abandoned ones are not sent again.
      r.status = 200;
      await recordEvent(pool, 'token.revoke', { token: { id: 'after' } });
      await deliver(audit, clock, { stop: async () => (await auditStatus(pool, receiverSettings(r))).backlog === 0 });
      assert.deepEqual(r.delivered().map((e) => e.token.id), ['day-3', 'after']);
      await audit.close();
    });
  } finally {
    await r.close();
  }
});

test('an event whose days of retries end between two checks is given up at the next check, a minute after the last one', { skip: dbSkip, timeout: 60_000 }, async () => {
  const r = await receiver();
  try {
    await withDatabase(async (pool) => {
      await migrate(pool, { log: () => {} });
      const clock = { now: Date.now() };
      const audit = createAudit({ pool, settings: receiverSettings(r), log: memoryLog().log, now: () => clock.now, random: () => 0.5, instance: randomUUID() });
      await recordEvent(pool, 'token.revoke', { token: { id: 'late' } });
      await deliver(audit, clock, { stop: () => r.requests.length > 0 });
      const since = (await pool.query('SELECT failing_since FROM audit_outbox')).rows[0].failing_since.getTime();
      const abandoned = async () => (await pool.query('SELECT abandoned_at FROM audit_outbox')).rows[0].abandoned_at !== null;
      // A check 30 s before its days are up: too early.
      clock.now = since + AUDIT_DELIVERY.retryDays * DAY - 30_000;
      assert.equal((await audit.tick()).abandoned, 0);
      // Its days are up 10 s before the next round, which comes within the minute and does not look.
      clock.now += 40_000;
      assert.equal((await audit.tick()).abandoned, 0);
      assert.equal(await abandoned(), false, 'not looked for within the minute');
      // The next check, a minute after the last one, gives it up.
      clock.now += AUDIT_DELIVERY.abandonCheckMs - 40_000;
      assert.equal((await audit.tick()).abandoned, 1);
      assert.equal(await abandoned(), true);
      assert.equal(audit.counters.abandoned, 1);
      await audit.close();
    });
  } finally {
    await r.close();
  }
});

test('a receiver that takes at most a set size: a 413 halves the batch at once, and every event arrives once and in order', { skip: dbSkip, timeout: 120_000 }, async () => {
  const r = await receiver();
  try {
    await withDatabase(async (pool) => {
      await migrate(pool, { log: () => {} });
      const MAX = 6000;
      r.status = (body) => (body.length > MAX ? 413 : 200);
      const clock = { now: Date.now() };
      const mem = memoryLog();
      const audit = createAudit({ pool, settings: receiverSettings(r), log: mem.log, now: () => clock.now, random: () => 0.5, instance: randomUUID() });
      const [a, b] = [randomUUID(), randomUUID()];
      for (let i = 0; i < 250; i++) await recordEvent(pool, 'machine.connect', { machine: { id: randomUUID(), name: `pc-${i}`, pool: 'finance' } }, { instance: i % 3 ? a : b });
      const start = clock.now;
      await deliver(audit, clock, { stop: async () => (await auditStatus(pool, receiverSettings(r))).backlog === 0 });
      assert.ok(clock.now - start < 60_000, `no backoff for a 413 that halving answers: ${clock.now - start} ms`);
      const delivered = r.delivered();
      const stored = await outbox(pool);
      assert.deepEqual(delivered.map((e) => e.id).sort(), stored.map((row) => row.event.id).sort(), 'every event once');
      for (const instance of [a, b]) {
        const seqs = delivered.filter((e) => e.instance === instance).map((e) => e.seq);
        assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => i), `instance ${instance}: in order`);
      }
      const statuses = r.requests.map((q) => q.status);
      const refused = statuses.filter((st) => st === 413).length;
      assert.ok(refused >= 1 && refused <= 7, `halved down from ${AUDIT_DELIVERY.batchEvents} events: ${refused} refusals`);
      assert.deepEqual(statuses.slice(statuses.indexOf(200)).filter((st) => st !== 200), [], 'the smaller size is kept: no 413 after the first accepted batch');
      assert.ok(r.requests.filter((q) => q.status === 200).every((q) => q.body.length <= MAX));
      assert.ok(stored.every((row) => row.abandoned_at === null));
      assert.equal((await auditStatus(pool, receiverSettings(r))).lastError, 'HTTP 413');
      await audit.close();
    });
  } finally {
    await r.close();
  }
});

test('a single event larger than the receiver takes is retried and given up alone after 7 days; the events behind it then go on', { skip: dbSkip, timeout: 120_000 }, async () => {
  const r = await receiver();
  try {
    await withDatabase(async (pool) => {
      await migrate(pool, { log: () => {} });
      r.status = (body) => (body.length > 8000 ? 413 : 200);
      const clock = { now: Date.now() };
      const audit = createAudit({ pool, settings: receiverSettings(r), log: memoryLog().log, now: () => clock.now, random: () => 0.5, instance: randomUUID() });
      for (let i = 0; i < 5; i++) await recordEvent(pool, 'token.revoke', { token: { id: `before-${i}` } });
      await recordEvent(pool, 'client-key.create', { actor: 'admin-key', clientKey: { id: 'big', name: 'n'.repeat(20_000) } });
      for (let i = 0; i < 5; i++) await recordEvent(pool, 'token.revoke', { token: { id: `behind-${i}` } });
      const start = clock.now;
      const ids = () => r.delivered().map((e) => e.token?.id ?? e.clientKey.id);
      await deliver(audit, clock, { endAt: start + DAY, step: 3_600_000 });
      assert.deepEqual(ids(), ['before-0', 'before-1', 'before-2', 'before-3', 'before-4'], 'the ones ahead of it are delivered; the ones behind wait, in order');
      const waiting = (await pool.query('SELECT event, failing_since FROM audit_outbox WHERE delivered_at IS NULL ORDER BY seq')).rows;
      assert.deepEqual(waiting.map((row) => row.failing_since !== null), [true, false, false, false, false, false], 'only the oversized event counts its days');
      await deliver(audit, clock, { endAt: start + 7 * DAY + 7 * 3_600_000, step: 3_600_000 });
      assert.deepEqual(ids(), ['before-0', 'before-1', 'before-2', 'before-3', 'before-4', 'behind-0', 'behind-1', 'behind-2', 'behind-3', 'behind-4']);
      const rows = await outbox(pool);
      assert.deepEqual(rows.filter((row) => row.abandoned_at !== null).map((row) => row.event.clientKey.id), ['big']);
      assert.equal(audit.counters.abandoned, 1);
      assert.equal(r.requests.filter((q) => q.status === 200).at(-1).body.toString('utf8').trimEnd().split('\n').length, 5, 'the batch size is back once the oversized event is out of the way');
      await audit.close();
    });
  } finally {
    await r.close();
  }
});

test('without an audit address nothing is delivered or given up; with one, delivered events go after the retention days', { skip: dbSkip }, async () => {
  const r = await receiver();
  try {
    await withDatabase(async (pool) => {
      await migrate(pool, { log: () => {} });
      const clock = { now: Date.now() };
      const off = createAudit({ pool, settings: settings().audit, log: memoryLog().log, now: () => clock.now });
      for (let i = 0; i < 3; i++) await recordEvent(pool, 'key.use', { actor: 'admin-key', key: 'admin', action: 'tokens.list', outcome: 'ok' });
      for (let day = 0; day < 40; day++) {
        await off.tick();
        clock.now += DAY;
      }
      assert.deepEqual((await outbox(pool)).map((row) => [row.delivered_at, row.abandoned_at]), [[null, null], [null, null], [null, null]], 'kept, as they were');
      const status = await auditStatus(pool, settings().audit);
      assert.deepEqual([status.endpoint, status.backlog, status.abandoned], [null, 3, 0]);
      await off.close();

      r.status = 200;
      const on = createAudit({ pool, settings: receiverSettings(r, { RPA_CONTROL_AUDIT_RETENTION_DAYS: '10' }), log: memoryLog().log, now: () => clock.now });
      await on.tick();
      assert.equal(r.delivered().length, 3);
      await recordEvent(pool, 'key.use', { actor: 'admin-key', key: 'admin', action: 'tokens.list', outcome: 'ok' });
      await on.tick();
      assert.equal(r.delivered().length, 4);
      // The database's clock decides the age (the guard checks it too): two of the first three are 11 days old, one 9.
      const [first, second, third] = (await outbox(pool)).map((row) => row.seq);
      await age(pool, [first, second], 11);
      await age(pool, [third], 9);
      clock.now += DAY;
      await on.tick();
      const left = await outbox(pool);
      assert.deepEqual(left.map((row) => row.seq), [third, left[1].seq], 'the two delivered 11 days ago are gone; the 9-day-old and the new one are kept');
      assert.ok(left.every((row) => row.delivered_at !== null));
      await on.close();
    });
  } finally {
    await r.close();
  }
});

test('refused admin requests are counted and written as one key.use event per minute, without asking the database per request', { skip: dbSkip }, async () => {
  await withLive(async ({ pool, control, admin }) => {
    for (let i = 0; i < 25; i++) assert.equal((await call(admin, 'GET', '/v1/admin/machines', { key: i % 2 ? null : issueSecret('adminKey').secret })).status, 401);
    assert.equal((await outbox(pool)).length, 0, 'nothing written yet');
    await control.audit.flushRefused();
    const events = (await outbox(pool)).map((row) => row.event);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'key.use');
    assert.equal(events[0].outcome, 'refused');
    assert.equal(events[0].code, 'unauthorized');
    assert.equal(events[0].count, 25);
    assert.deepEqual(events[0].addresses, ['127.0.0.1']);
  });
});

test('masking: no event of any kind holds a secret, a key, a token, a password or a hash of one', { skip: dbSkip, timeout: 90_000 }, async () => {
  const r = await receiver();
  r.status = 200;
  try {
    await withLive(async ({ pool, control, admin, service, machine, worker }) => {
      const { m, token } = await machine('PC-01');
      const k = await clientKey(admin);
      const w = await worker(k.key, 'pool=finance&waitMs=5000', { 'X-RPA-Run': encodeRunMetadata({ workflowId: 'wf', executionId: '1', mode: 'run', hash: 'a'.repeat(64) }), 'X-RPA-Policy-Hash': 'b'.repeat(64) });
      await w.ready();
      w.conn.close(1000);
      await w.closed;
      // The same machine id and key from a second connection while the first answers: a cloned disk.
      const clone = new FakeMachine({ machineId: m.machineId, privateKey: m.privateKey });
      await assert.rejects(clone.connect(service));
      clone.close();
      const spare = (await call(admin, 'POST', '/v1/admin/tokens', { body: { pool: 'finance', uses: 3 } })).json;
      assert.equal((await call(admin, 'POST', `/v1/admin/tokens/${spare.id}/revoke`)).status, 200);
      // A rotation and the end of the old value: the new value is a secret like the first.
      const rotated = (await call(admin, 'POST', `/v1/admin/client-keys/${k.id}/rotate`, { body: {} })).json;
      const next = rotated.clientKey.split('@')[0];
      assert.equal((await call(admin, 'POST', `/v1/admin/client-keys/${k.id}/values/${rotated.oldValue.id}/revoke`)).status, 200);
      assert.equal((await call(admin, 'POST', `/v1/admin/client-keys/${k.id}/revoke`)).status, 200);
      assert.equal((await call(admin, 'POST', '/v1/admin/machines/PC-01/revoke')).status, 200);
      assert.equal((await call(admin, 'POST', '/v1/admin/machines/PC-01/release')).status, 200);
      assert.equal((await call(admin, 'GET', '/v1/admin/audit')).status, 200);
      assert.equal((await call(admin, 'GET', '/v1/admin/tokens', { key: issueSecret('adminKey').secret })).status, 401);
      await until(async () => (await outbox(pool, "event->>'event' = 'machine.disconnect'")).length > 0, 5000, 'the disconnect');
      await control.audit.flushRefused();
      // The work queues: a business failure, a system failure after a write (review), an admin's resolve, a peek. They are
      // RPA Queue's (RPA Control has none), on the same database: its events go to the same outbox.
      const queueSide = createControl({
        config: settings({ RPA_QUEUE_ADMIN_KEY_FILE: '/run/secrets/admin-key', RPA_QUEUE_ADMIN_KEY_EXPIRES: FUTURE }, {}, ROLES.queue),
        pool, log: memoryLog().log, deliverAudit: false,
      });
      await queueSide.listen(LOOPBACK);
      let queueKey;
      let one;
      let two;
      try {
        const queueAdmin = queueSide.address('admin');
        const queueService = queueSide.address('service');
        assert.equal((await call(queueAdmin, 'POST', '/v1/admin/queues', { body: { name: 'invoices', feeds: 'browser', limit: 4 } })).status, 201);
        // A limit on runs at once changed: queue.feeds.limit.
        assert.equal((await call(queueAdmin, 'POST', '/v1/admin/feeds', { body: { feeds: 'browser', limit: 8 } })).status, 200);
        queueKey = await call(queueAdmin, 'POST', '/v1/admin/client-keys', { body: { name: 'n8n-queues', queues: ['invoices'] } });
        assert.equal(queueKey.status, 201);
        const qk = queueKey.json.clientKey.split('@')[0];
        assert.equal((await call(queueService, 'POST', '/v1/queues/invoices/items', { key: qk, body: { items: [{ payload: {} }, { payload: {} }] } })).status, 200);
        const claim = { max: 2, waitMs: 0, lockSeconds: 60, watcher: 'w1', limit: 2 };
        [one, two] = (await call(queueService, 'POST', '/v1/queues/invoices/next', { key: qk, body: claim })).json.items;
        assert.equal((await call(queueService, 'POST', `/v1/items/${one.id}/complete`, { key: qk, body: { lockToken: one.lockToken, outcome: 'business' } })).status, 200);
        assert.equal((await call(queueService, 'POST', `/v1/items/${two.id}/complete`, { key: qk, body: { lockToken: two.lockToken, outcome: 'system', submitted: true } })).status, 200);
        assert.equal((await call(queueAdmin, 'POST', `/v1/admin/items/${two.id}/resolve`, { body: { to: 'failed' } })).status, 200);
        assert.equal((await call(queueService, 'POST', '/v1/queues/invoices/next', { key: qk, body: { ...claim, peek: true } })).status, 200);
        await until(async () => (await outbox(pool, "event->>'event' = 'queue.peek'")).length > 0, 5000, 'the peek');
      } finally {
        await queueSide.close(0);
      }
      const qk = queueKey.json.clientKey.split('@')[0];
      // A replica takes the lease (control.failover), then gives it up.
      const lead = createLeader({ pool, log: memoryLog().log });
      await lead.tick();
      assert.equal(lead.isLeader(), true);
      await lead.release();

      const events = (await outbox(pool)).map((row) => row.event);
      // The console's events need an identity provider: console-auth.test.js has their masking test.
      const kinds = Object.keys(AUDIT_EVENTS).filter((e) => !e.startsWith('console.'));
      assert.deepEqual([...new Set(events.map((e) => e.event))].sort(), kinds.sort(), 'every kind of event was written');
      const secrets = [ADMIN_KEY, token, spare.token, k.key, k.bound, next, rotated.clientKey, qk, queueKey.json.clientKey, one.lockToken, two.lockToken, HMAC_KEY, AUTHORIZATION, TEST_PASSWORD];
      for (const s of [...secrets]) secrets.push(secretHash(s));
      const check = (text, where) => {
        for (const s of secrets) assert.ok(!text.includes(s), `${where} holds no secret`);
        assert.doesNotMatch(text, /rpa_(?:et|ck|ak|cs|ch)_[A-Za-z0-9_-]{8}/, `${where}: nothing of a secret's shape`);
        assert.doesNotMatch(text, /Bearer|password|BEGIN [A-Z ]*PRIVATE KEY/i, where);
      };
      for (const e of events) check(JSON.stringify(e), e.event);
      const enrolled = events.find((e) => e.event === 'machine.enroll');
      assert.deepEqual(enrolled.token.pool, 'finance');
      assert.match(enrolled.token.id, /^[0-9a-f-]{36}$/);

      // Delivered as stored: the lines carry no secret either.
      const deliverer = createAudit({ pool, settings: receiverSettings(r), log: memoryLog().log });
      await deliverer.tick();
      assert.equal(r.delivered().length, events.length);
      for (const q of r.requests) check(q.body.toString('utf8'), 'a delivered batch');
      await deliverer.close();
    }, { RPA_CONTROL_APPROVE_NEW_MACHINES: '1' });
  } finally {
    await r.close();
  }
});

test('control audit: the admin API answers where events go (the host only), the backlog and the last error', { skip: dbSkip }, async () => {
  await withLive(async ({ admin }) => {
    const a = await call(admin, 'GET', '/v1/admin/audit');
    assert.equal(a.status, 200);
    assert.deepEqual(Object.keys(a.json).sort(), ['abandoned', 'backlog', 'endpoint', 'lastDeliveredAt', 'lastError', 'lastErrorAt', 'oldestUndeliveredAt', 'oldestUndeliveredSeconds']);
    assert.equal(a.json.endpoint, 'siem.example.com');
    assert.ok(!JSON.stringify(a.json).includes('/collector'));
    // An idle system shows no backlog: the key.use of the request itself is written, and left out of what it reports.
    assert.equal(a.json.backlog, 0, 'the request does not count its own key.use');
    assert.equal(a.json.oldestUndeliveredAt, null);
    assert.equal(a.json.lastError, null);
    // The next request sees the one before it (nothing is delivered here), and again not itself.
    const b = await call(admin, 'GET', '/v1/admin/audit');
    assert.equal(b.json.backlog, 1, 'the key.use of the request before');
    assert.match(b.json.oldestUndeliveredAt, /^\d{4}-\d\d-\d\dT/);
  }, ENDPOINT);
});
