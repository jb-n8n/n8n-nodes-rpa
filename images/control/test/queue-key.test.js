// `entrypoint.sh queue-key` (src/queue-key.mjs): work queues and a client key for them alone, made beside RPA Queue
// without the admin key. Without a database: its usage, a refused setting, and RPA Control's refusal before anything is
// read. With a database (skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set; CI's control-db jobs
// set it), run as the RPA Queue container runs it, with the service's RPA_QUEUE_ settings and its own connections: the
// key works on the queue routes (add, claim) of RPA Queue and of RPA Control, and is refused on another queue; it
// reaches no pool and none of the machine routes; a new queue feeds what --feeds names, made with --limit the first
// time; queues that exist are kept and reused; wrong input (a new queue without --feeds, a --feeds that differs from
// what a queue feeds, a missing or different --limit) is refused before anything is written; the audit event and its actor; nothing but the key on stdout, and the key nowhere else; a schema
// that is not this build's; two commands at once. node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeRunMetadata, parseQueueClaimAnswer, secretHash } from '../protocol/messages.mjs';
import { MAX_KEY_SCOPE } from '../src/client-keys.mjs';
import { loadConfig } from '../src/config.mjs';
import { QUEUES_MOVED, ROLES } from '../src/role.mjs';
import { migrate } from '../src/db.mjs';
import { DEFAULT_KEY_NAME, QUEUE_KEY_ACTOR, QUEUE_KEY_TEXTS, QUEUE_KEY_USAGE, runQueueKey } from '../src/queue-key.mjs';
import { TARGET_TEXTS } from '../src/targets.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, raw, TEST_PASSWORD, upgradeRequest } from './service-helpers.js';

const DB_FILE = '/run/secrets/db-url';
const RUN = encodeRunMetadata({ workflowId: 'wf1', executionId: 'ex1', mode: 'run', hash: 'a'.repeat(64) });
const KEY_SHAPE = /^(rpa_ck_[A-Za-z0-9_-]+)@rpa-queue$/;
const root = new URL('../../../', import.meta.url);
const page = (path) => readFileSync(new URL(path, root), 'utf8');

/** The URL of the test database `name`: the test server's URL with that database. */
function databaseUrl(name) {
  const u = new URL(process.env.RPA_CONTROL_TEST_DATABASE_URL);
  u.pathname = `/${name}`;
  return u.toString();
}

/**
 * Runs the command as the container of role runs it (RPA Queue unless given): the service's settings (PUBLIC_HOSTS
 * rpa-queue, the database URL file) with the role's prefix, then env. Returns the exit code, the lines on stdout and on
 * stderr, and how often a file was read.
 */
async function queueKey(args, { url, env = {}, role = ROLES.queue } = {}) {
  const P = role.settingsPrefix;
  const out = [];
  const err = [];
  let reads = 0;
  const code = await runQueueKey(args, {
    env: { [`${P}PUBLIC_HOSTS`]: 'rpa-queue', [`${P}DATABASE_URL_FILE`]: DB_FILE, ...env },
    readFile: (path) => {
      reads++;
      if (path !== DB_FILE || url === undefined) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      return url;
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    role,
  });
  return { code, out, err, stderr: err.join('\n'), reads };
}

/** The key alone from stdout (the part before the @), after checking stdout is that one line. */
function keyOf(r) {
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.length, 1, 'one line on stdout');
  const m = KEY_SHAPE.exec(r.out[0]);
  assert.ok(m, `stdout is the bound key alone: ${r.out[0].replace(/rpa_ck_[A-Za-z0-9_-]+/, 'rpa_ck_…')}`);
  assert.ok(!r.stderr.includes(m[1]), 'the key is not on stderr');
  return m[1];
}

/** The service's settings for createControl, read for role (the database URL is not used: the test pool is). */
function serviceConfig(role) {
  const P = role.settingsPrefix;
  return loadConfig(
    { [`${P}PUBLIC_HOSTS`]: 'rpa-queue', [`${P}DATABASE_URL_FILE`]: DB_FILE },
    { readFile: () => `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`, role },
  );
}

/** A service of role (RPA Queue unless given) on the test pool. */
async function withService(pool, role, fn) {
  const mem = memoryLog();
  const control = createControl({ config: serviceConfig(role ?? ROLES.queue), pool, log: mem.log, deliverAudit: false });
  await control.listen(LOOPBACK);
  try {
    await fn(control.address('service'));
  } finally {
    await control.close(0);
  }
}

async function call(base, method, path, { auth, body } = {}) {
  const headers = {};
  if (auth !== undefined) headers.Authorization = `Bearer ${auth}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

const add = (service, key, queue) => call(service, 'POST', `/v1/queues/${queue}/items`, { auth: key, body: { items: [{ payload: { n: 1 } }] } });
const claim = (service, key, queue) => call(service, 'POST', `/v1/queues/${queue}/next`, { auth: key, body: { max: 5, waitMs: 0, lockSeconds: 60, watcher: 'w1', limit: 5 } });
const count = async (pool, table) => (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
const events = async (pool) => (await pool.query('SELECT event FROM audit_outbox ORDER BY seq')).rows.map((r) => r.event);

// ---- Without a database

test('usage: no queue, an unknown option, a missing value, two queue lists, a bad --expires: exit 1, the usage on stderr, nothing on stdout', async () => {
  const cases = [
    [[], 'queue-key needs the queues the key reaches, comma-separated'],
    [[','], 'queue-key needs the queues the key reaches, comma-separated'],
    [['invoices', '--pools', 'finance'], '"--pools" is not an option of queue-key'],
    [['invoices', '--read-only'], '"--read-only" is not an option of queue-key'],
    [['invoices', '--audit'], '"--audit" is not an option of queue-key'],
    [['invoices', '--name'], '--name needs a value'],
    [['invoices', 'orders'], 'give the queues once, comma-separated: queue-key invoices,orders'],
    [['invoices', '--expires', 'tomorrow'], '--expires needs an RFC 3339 time (2027-06-30T00:00:00Z) or a date (2027-06-30)'],
    [['invoices', '--expires', '2027-02-31'], '--expires needs an RFC 3339 time (2027-06-30T00:00:00Z) or a date (2027-06-30)'],
    [['invoices', '--feeds'], '--feeds needs a value'],
    [['invoices', '--feeds', 'windows'], '--feeds is browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control)'],
    [['invoices', '--feeds', 'pool:'], '--feeds is browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control)'],
    [['invoices', '--feeds', 'browser', '--limit', '0'], '--limit must be a whole number from 1 to 10000: the most runs at once'],
    [['invoices', '--feeds', 'browser', '--limit', 'four'], '--limit must be a whole number from 1 to 10000: the most runs at once'],
    [['invoices', '--limit', '4'], '--limit goes with --feeds: it is the most runs at once of what the queues feed'],
  ];
  for (const [args, message] of cases) {
    const r = await queueKey(args);
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stderr}`);
    assert.deepEqual(r.err, [message, QUEUE_KEY_USAGE], args.join(' '));
    assert.deepEqual(r.out, []);
  }
});

test('a setting that is missing or wrong is refused in the service\'s own sentence: exit 2, nothing on stdout', async () => {
  const noHosts = await queueKey(['invoices'], { url: 'postgres://u:p@127.0.0.1:1/db', env: { RPA_QUEUE_PUBLIC_HOSTS: '' } });
  assert.equal(noHosts.code, 2);
  assert.match(noHosts.stderr, /^RPA_QUEUE_PUBLIC_HOSTS is required/);
  assert.deepEqual(noHosts.out, []);
  const noFile = await queueKey(['invoices']);
  assert.equal(noFile.code, 2);
  assert.equal(noFile.stderr, 'cannot read RPA_QUEUE_DATABASE_URL_FILE (ENOENT)');
  assert.deepEqual(noFile.out, []);
  // RPA Control's settings handed to RPA Queue: refused, naming the one to set.
  const other = await queueKey(['invoices'], { url: 'postgres://u:p@127.0.0.1:1/db', env: { RPA_CONTROL_PUBLIC_HOSTS: 'rpa-control' } });
  assert.equal(other.code, 2);
  assert.equal(other.stderr, "RPA_CONTROL_PUBLIC_HOSTS has the prefix of RPA Control's settings, and this is RPA Queue, which reads RPA_QUEUE_ names only: set RPA_QUEUE_PUBLIC_HOSTS instead");
  assert.deepEqual(other.out, []);
});

test('RPA Control refuses queue-key at once in one sentence, exit 2, before it reads a setting or a file or looks at its arguments', async () => {
  for (const args of [['invoices'], [], ['invoices', '--bogus']]) {
    const r = await queueKey(args, { url: 'postgres://u:p@127.0.0.1:1/db', role: ROLES.control });
    assert.equal(r.code, 2, args.join(' '));
    assert.deepEqual(r.err, [QUEUES_MOVED], args.join(' '));
    assert.deepEqual(r.out, []);
    assert.equal(r.reads, 0, 'no file read: no database URL, so no connection and no transaction');
  }
  assert.equal(QUEUES_MOVED, 'Work queues live in RPA Queue now: RPA Control makes no new queue and no client key that reaches one, and serves the queues made before for this release only.');
});

test('the docs name the actor and say who can run queue-key and what it cannot make', () => {
  const auditPage = page('docs/reference/audit-events.md');
  assert.match(auditPage, new RegExp(`^\\| \`actor\` \\| Who did it: .*\`${QUEUE_KEY_ACTOR}\``, 'm'), 'the actor list');
  assert.match(auditPage, /^\| `client-key\.create` \|.*`queue-key`.*`queuesMade`/m, 'the event row');
  const readme = page('images/control/README.md');
  assert.match(readme, /^### First-run files: `init`$/m);
  assert.match(readme, /^### A key for work queues without the admin key: `queue-key`$/m);
  assert.match(readme, /whoever may run commands in the container/);
  assert.match(page('docs/reference/security.md'), /entrypoint\.sh queue-key`\). That is not a new right/);
});

// ---- With a database

test('queue-key makes the queue and a key for it alone: stdout is the key, it adds and claims there, is refused on another queue, reaches no pool and no machine route', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role: ROLES.queue });
    await pool.query("INSERT INTO queues (name) VALUES ('orders')");
    await pool.query("INSERT INTO machines (name, pool, public_key, status) VALUES ('PC-01', 'finance', 'key-of-pc-01', 'active')");
    const r = await queueKey(['invoices', '--feeds', 'browser', '--limit', '3'], { url: databaseUrl(name) });
    const key = keyOf(r);
    assert.deepEqual(r.err.slice(0, 2), ['browser takes 3 runs at once: named here for the first time', 'made work queue invoices, which feeds browser']);
    assert.match(r.err[2], new RegExp(`^Client key ${DEFAULT_KEY_NAME} \\([0-9a-f-]{36}\\) reaches the work queues invoices and nothing else, with no expiry\\. It is on stdout, shown this once: paste it into the RPA Queue credential in n8n\\.$`));
    assert.equal(r.err.length, 3);
    assert.deepEqual((await pool.query('SELECT name, kind, pool, run_limit, set_by FROM queue_targets')).rows, [{ name: 'browser', kind: 'browser', pool: null, run_limit: 3, set_by: QUEUE_KEY_ACTOR }]);
    assert.deepEqual((await pool.query("SELECT target FROM queues WHERE name = 'invoices'")).rows, [{ target: 'browser' }]);

    const { rows } = await pool.query('SELECT name, pools, queues, audit, read_pools, created_by, expires_at, hash FROM client_keys');
    assert.equal(rows.length, 1);
    assert.deepEqual(
      { ...rows[0], hash: undefined },
      { name: 'n8n', pools: [], queues: ['invoices'], audit: false, read_pools: [], created_by: QUEUE_KEY_ACTOR, expires_at: null, hash: undefined },
    );
    assert.equal(rows[0].hash, secretHash(key), 'only the hash is stored');
    assert.deepEqual((await pool.query('SELECT name FROM queues ORDER BY name')).rows.map((q) => q.name), ['invoices', 'orders']);

    // Two audit events, in this order of their numbers: the first limit of browser (to, no from), then client-key.create
    // with the actor of its own, the last statement; never the key or its hash.
    const written = await events(pool);
    assert.equal(written.length, 2);
    const [limit, event] = written;
    assert.deepEqual([limit.event, limit.actor, limit.feeds, limit.to, 'from' in limit], ['queue.feeds.limit', QUEUE_KEY_ACTOR, 'browser', 3, false]);
    assert.ok(limit.seq < event.seq, 'the key\'s event last');
    assert.equal(event.event, 'client-key.create');
    assert.equal(event.actor, QUEUE_KEY_ACTOR);
    assert.deepEqual(event.queuesMade, ['invoices']);
    assert.deepEqual({ name: event.clientKey.name, pools: event.clientKey.pools, queues: event.clientKey.queues }, { name: 'n8n', pools: [], queues: ['invoices'] });
    assert.equal(event.user, undefined);
    assert.equal(event.via, undefined);
    const text = JSON.stringify(event);
    assert.ok(!text.includes(key) && !text.includes(secretHash(key)), 'no key and no hash in the event');

    // RPA Control serves the queues made before, and has the machine routes: the key reaches none of them.
    await withService(pool, ROLES.control, async (service) => {
      assert.equal((await add(service, key, 'invoices')).status, 200, 'add');
      const claimed = await claim(service, key, 'invoices');
      assert.equal(claimed.status, 200, claimed.text);
      assert.equal(parseQueueClaimAnswer(claimed.text).items.length, 1, 'claim');
      for (const queue of ['orders', 'nowhere']) {
        const refused = await add(service, key, queue);
        assert.deepEqual([refused.status, refused.json.error], [403, 'forbidden'], queue);
        assert.equal((await claim(service, key, queue)).status, 403, queue);
      }
      // No pool: the machine list and the capacity show nothing, and a connect to the pool is refused.
      const machines = await call(service, 'GET', '/v1/machines', { auth: key });
      assert.deepEqual([machines.status, machines.json.machines], [200, []]);
      const pools = await call(service, 'GET', '/v1/pools', { auth: key });
      assert.deepEqual([pools.status, pools.json.pools], [200, []]);
      for (const query of ['pool=finance', 'machine=PC-01']) {
        const connect = await raw(service, upgradeRequest(`/v1/connect?${query}`, `Authorization: Bearer ${key}\r\nX-RPA-Run: ${RUN}\r\n`));
        assert.match(connect.data, /^HTTP\/1\.1 403 /, query);
      }
    });
  });
});

test('RPA Queue: the key queue-key made works on its queue routes, and there is no machine route', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role: ROLES.queue });
    const r = await queueKey(['invoices,orders', '--name', 'billing', '--feeds', 'pool:finance', '--limit', '2'], { url: databaseUrl(name) });
    const key = keyOf(r);
    assert.deepEqual(r.err.slice(0, 3), ['pool:finance takes 2 runs at once: named here for the first time', 'made work queue invoices, which feeds pool:finance', 'made work queue orders, which feeds pool:finance']);
    const { rows } = await pool.query('SELECT name, pools, queues, read_pools, created_by FROM client_keys');
    assert.deepEqual(rows, [{ name: 'billing', pools: [], queues: ['invoices', 'orders'], read_pools: [], created_by: QUEUE_KEY_ACTOR }]);
    await withService(pool, ROLES.queue, async (service) => {
      for (const queue of ['invoices', 'orders']) {
        assert.equal((await add(service, key, queue)).status, 200, queue);
        assert.equal(parseQueueClaimAnswer((await claim(service, key, queue)).text).items.length, 1, queue);
      }
      assert.equal((await call(service, 'GET', '/v1/machines', { auth: key })).status, 404, 'no machine side');
    });
  });
});

test('queues that exist are kept and reused, without regard to ASCII case, and need no --feeds; --expires and --name', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role: ROLES.queue });
    await pool.query("INSERT INTO queue_targets (name, kind, run_limit, set_by) VALUES ('browser', 'browser', 5, 'admin-key')");
    await pool.query("INSERT INTO queues (name, target) VALUES ('Invoices', 'browser')");
    const url = databaseUrl(name);
    // What it feeds has its limit already: no --limit needed, and none named here for the first time.
    const first = await queueKey(['invoices, orders', '--name', 'billing', '--expires', '2999-01-01', '--feeds', 'browser'], { url });
    const key = keyOf(first);
    assert.deepEqual(first.err.slice(0, 2), ['made work queue orders, which feeds browser', 'kept work queue Invoices: it existed']);
    assert.match(first.err[2], /^Client key billing \([0-9a-f-]{36}\) reaches the work queues invoices, orders and nothing else, until 2999-01-01T00:00:00\.000Z\. /);
    assert.deepEqual((await pool.query('SELECT name, target FROM queues ORDER BY name')).rows.map((q) => [q.name, q.target]), [['Invoices', 'browser'], ['orders', 'browser']], 'no second invoices');
    assert.equal((await pool.query("SELECT run_limit FROM queue_targets WHERE name = 'browser'")).rows[0].run_limit, 5, 'the limit set is kept');
    const second = await queueKey(['orders'], { url });
    keyOf(second);
    assert.deepEqual(second.err.slice(0, 1), ['kept work queue orders: it existed']);
    assert.equal(await count(pool, 'queues'), 2);
    const keys = (await pool.query('SELECT name, queues, expires_at FROM client_keys ORDER BY created_at, name')).rows;
    assert.deepEqual(keys.map((k) => [k.name, k.queues, k.expires_at?.toISOString() ?? null]), [['billing', ['invoices', 'orders'], '2999-01-01T00:00:00.000Z'], ['n8n', ['orders'], null]]);
    assert.deepEqual((await events(pool)).map((e) => [e.event, e.actor, e.queuesMade]), [['client-key.create', QUEUE_KEY_ACTOR, ['orders']], ['client-key.create', QUEUE_KEY_ACTOR, []]]);
    await withService(pool, undefined, async (service) => {
      assert.equal((await add(service, key, 'INVOICES')).status, 200, 'the kept queue, by any case');
    });
  });
});

test('a wrong name, too many names, a duplicate, an expiry in the past: exit 1 in the admin API\'s own sentence, nothing written', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role: ROLES.queue });
    const url = databaseUrl(name);
    const many = Array.from({ length: MAX_KEY_SCOPE + 1 }, (_, i) => `q${i}`).join(',');
    const listRule = `queues must be a list of at most ${MAX_KEY_SCOPE} names (1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit).`;
    const cases = [
      [['bad name!'], listRule],
      [['invoices,-x'], listRule],
      [[many], listRule],
      [['invoices,INVOICES'], 'queues names one name twice.'],
      [['invoices', '--name', 'bad name'], 'name must be 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.'],
      [['invoices', '--expires', '2020-01-01'], 'expiresAt must be a time in the future, such as 2027-01-31T00:00:00.000Z.'],
      // What only the database shows: a new queue without --feeds, a new thing fed without --limit.
      [['invoices'], QUEUE_KEY_TEXTS.feedsNeeded('invoices')],
      [['invoices', '--feeds', 'pool:hr'], TARGET_TEXTS.limitNeeded('pool:hr', '--limit <n>')],
    ];
    for (const [args, message] of cases) {
      const r = await queueKey(args, { url });
      assert.equal(r.code, 1, `${args.join(' ')}: ${r.stderr}`);
      assert.deepEqual(r.err, [`${message} Nothing was made.`], args.join(' '));
      assert.deepEqual(r.out, []);
    }
    assert.equal(QUEUE_KEY_TEXTS.feedsNeeded('invoices'), 'invoices does not exist yet, so queue-key needs --feeds browser or --feeds pool:<name>: what the queue feeds, the browser service or a Windows pool.');
    assert.equal(TARGET_TEXTS.limitNeeded('pool:hr', '--limit <n>'), 'Nothing feeds pool:hr yet, so --limit <n> must come with it: the most runs at once, a whole number from 1 to 10000.');
    assert.deepEqual([await count(pool, 'queues'), await count(pool, 'queue_targets'), await count(pool, 'client_keys'), await count(pool, 'audit_outbox')], [0, 0, 0, 0], 'nothing written');

    // A queue feeds what it was made with: another --feeds is refused, as is another --limit for what it feeds.
    await pool.query("INSERT INTO queue_targets (name, kind, run_limit, set_by) VALUES ('browser', 'browser', 4, 'admin-key')");
    await pool.query("INSERT INTO queues (name, target) VALUES ('invoices', 'browser'), ('legacy', NULL)");
    for (const [args, message] of [
      [['invoices', '--feeds', 'pool:hr', '--limit', '2'], QUEUE_KEY_TEXTS.feedsDiffer('invoices', 'browser', 'pool:hr')],
      [['legacy', '--feeds', 'browser'], QUEUE_KEY_TEXTS.feedsDiffer('legacy', null, 'browser')],
      [['invoices,orders', '--feeds', 'browser', '--limit', '9'], TARGET_TEXTS.limitDiffers('browser', 4)],
    ]) {
      const r = await queueKey(args, { url });
      assert.equal(r.code, 1, `${args.join(' ')}: ${r.stderr}`);
      assert.deepEqual(r.err, [`${message} Nothing was made.`], args.join(' '));
    }
    assert.equal(QUEUE_KEY_TEXTS.feedsDiffer('invoices', 'browser', 'pool:hr'), 'invoices feeds browser, not pool:hr: what a queue feeds does not change.');
    assert.equal(QUEUE_KEY_TEXTS.feedsDiffer('legacy', null, 'browser'), 'legacy feeds nothing, not browser: what a queue feeds does not change.');
    assert.deepEqual([await count(pool, 'queues'), await count(pool, 'queue_targets'), await count(pool, 'client_keys'), await count(pool, 'audit_outbox')], [2, 1, 0, 0], 'nothing more written');
    // A queue made before, which feeds nothing, is kept without --feeds.
    keyOf(await queueKey(['legacy'], { url }));
  });
});

test('a database whose schema is not this build\'s is refused in one sentence, and nothing is made', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool, name) => {
    const r = await queueKey(['invoices'], { url: databaseUrl(name) });
    assert.equal(r.code, 2, r.stderr);
    assert.deepEqual(r.out, []);
    assert.equal(r.err.length, 1, r.stderr);
    assert.match(r.err[0], /^the database schema is behind this build \(0 of \d+ migrations applied\): .* Nothing was made\.$/);
    assert.equal((await pool.query("SELECT to_regclass('queues') AS t")).rows[0].t, null, 'not migrated by it');
  });
});

test('a database of RPA Control is refused in one sentence naming both services, and nothing is made', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role: ROLES.control });
    const r = await queueKey(['invoices'], { url: databaseUrl(name) });
    assert.equal(r.code, 2, r.stderr);
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.err, ['the database belongs to RPA Control, and this is RPA Queue: RPA Queue and RPA Control each need a database of their own. Nothing was made.']);
    assert.deepEqual((await pool.query('SELECT name FROM queues')).rows, [], 'no queue');
    assert.deepEqual((await pool.query('SELECT name FROM client_keys')).rows, [], 'no key');
  });
});

test('two commands at once for the same new queue: one queue, two keys that both reach it, one event says it made it; opposite orders do not deadlock', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool, name) => {
    await migrate(pool, { log: () => {}, role: ROLES.queue });
    const url = databaseUrl(name);
    const feeds = ['--feeds', 'browser', '--limit', '2'];
    const [a, b] = await Promise.all([queueKey(['shared', ...feeds], { url }), queueKey(['shared', ...feeds], { url })]);
    const keys = [keyOf(a), keyOf(b)];
    assert.equal(await count(pool, 'queues'), 1);
    assert.equal(await count(pool, 'queue_targets'), 1, 'one thing fed, made by one of them');
    assert.equal([...a.err, ...b.err].filter((l) => l === 'browser takes 2 runs at once: named here for the first time').length, 1);
    assert.equal(await count(pool, 'client_keys'), 2);
    const made = (await events(pool)).filter((e) => e.event === 'client-key.create').map((e) => e.queuesMade);
    assert.deepEqual(made.flat(), ['shared'], 'exactly one of them made it');
    assert.equal(made.length, 2, 'one event each');
    assert.deepEqual((await events(pool)).filter((e) => e.event === 'queue.feeds.limit').map((e) => [e.feeds, e.to]), [['browser', 2]], 'one first limit: the other found it made');
    assert.deepEqual([...a.err, ...b.err].filter((l) => /^(made|kept) work queue/.test(l)).sort(), ['kept work queue shared: it existed', 'made work queue shared, which feeds browser']);

    const [c, d] = await Promise.all([queueKey(['left,right', ...feeds], { url }), queueKey(['right,left', ...feeds], { url })]);
    keyOf(c);
    keyOf(d);
    assert.equal(await count(pool, 'queues'), 3);
    assert.equal(await count(pool, 'client_keys'), 4);
    await withService(pool, undefined, async (service) => {
      for (const key of keys) assert.equal((await add(service, key, 'shared')).status, 200);
    });
  });
});
