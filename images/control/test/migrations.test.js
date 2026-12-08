import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { foldName, sameName, foldSql } from '../src/names.mjs';
import { migrate, migrationsDir, MigrationError, loadMigrations } from '../src/db.mjs';
import { dbSkip, dbMissing, appMissing, withSchema, withDatabase, inSchema, makeQueues, newPool, schemaName } from './helpers.js';

test('the database tests have a database when one is required', () => {
  assert.equal(dbMissing, false, 'RPA_CONTROL_REQUIRE_DB=1 but RPA_CONTROL_TEST_DATABASE_URL is not set');
  assert.equal(appMissing, false, 'RPA_CONTROL_REQUIRE_DB=1 but RPA_CONTROL_TEST_APP_DATABASE_URL is not set');
});

async function tempDir(files) {
  const dir = await mkdtemp(join(tmpdir(), 'rpa-control-migrations-'));
  for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql);
  return dir;
}

async function tables(pool, schema) {
  const r = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`,
    [schema],
  );
  return r.rows.map((row) => row.table_name);
}

test('the shipped migrations are numbered without a gap and carry a checksum', async () => {
  const list = await loadMigrations(migrationsDir);
  assert.ok(list.length >= 2);
  list.forEach((m, i) => {
    assert.equal(m.version, i + 1);
    assert.match(m.checksum, /^[0-9a-f]{64}$/);
  });
  assert.equal(list[0].name, '0001_init.sql');
  assert.equal(list[1].name, '0002_queues.sql');
});

test('loading refuses a gap, a repeated number and a misnamed .sql file without a database', async () => {
  await assert.rejects(loadMigrations(await tempDir({ '0001_a.sql': 'SELECT 1', '0003_c.sql': 'SELECT 1' })), {
    code: 'gap',
  });
  await assert.rejects(loadMigrations(await tempDir({ '0002_a.sql': 'SELECT 1' })), { code: 'gap' });
  await assert.rejects(loadMigrations(await tempDir({ '0001_a.sql': 'SELECT 1', '0001_b.sql': 'SELECT 1' })), {
    code: 'gap',
  });
  await assert.rejects(loadMigrations(await tempDir({ '0001_a.sql': 'SELECT 1', 'add-things.sql': 'SELECT 1' })), {
    code: 'name',
  });
  await assert.rejects(loadMigrations(await tempDir({})), { code: 'gap' });
  // Other files in the folder are not migrations.
  const ok = await loadMigrations(await tempDir({ '0001_a.sql': 'SELECT 1', 'README.md': 'x' }));
  assert.equal(ok.length, 1);
});

test('line endings do not change a checksum, other edits do', async () => {
  const a = await loadMigrations(await tempDir({ '0001_a.sql': 'SELECT 1;\nSELECT 2;\n' }));
  const b = await loadMigrations(await tempDir({ '0001_a.sql': 'SELECT 1;\r\nSELECT 2;\r\n' }));
  const c = await loadMigrations(await tempDir({ '0001_a.sql': 'SELECT 1;\nSELECT 3;\n' }));
  assert.equal(a[0].checksum, b[0].checksum);
  assert.notEqual(a[0].checksum, c[0].checksum);
});

test('empty database to latest, recorded with checksums', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const files = await loadMigrations(migrationsDir);
    const r = await migrate(pool, { schema });
    assert.deepEqual(
      r.applied.map((m) => m.version),
      files.map((m) => m.version),
    );
    assert.equal(r.current, files.length);
    const names = await tables(pool, schema);
    for (const t of [
      'audit_outbox', 'channels', 'client_keys', 'items', 'leader', 'machines', 'queues', 'schema_migrations', 'sessions',
      'settings', 'tokens',
    ]) {
      assert.ok(names.includes(t), `table ${t} exists`);
    }
    const rows = await inSchema(pool, schema, (c) =>
      c.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version'),
    );
    assert.deepEqual(
      rows.rows.map((x) => [x.version, x.name, x.checksum]),
      files.map((m) => [m.version, m.name, m.checksum]),
    );
    const leader = await inSchema(pool, schema, (c) => c.query('SELECT epoch, holder FROM leader'));
    assert.deepEqual(leader.rows, [{ epoch: '0', holder: null }]);
  });
});

test('a restart is a no-op', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    const before = await inSchema(pool, schema, (c) => c.query('SELECT version, applied_at FROM schema_migrations ORDER BY 1'));
    const again = await migrate(pool, { schema });
    assert.deepEqual(again.applied, []);
    const after = await inSchema(pool, schema, (c) => c.query('SELECT version, applied_at FROM schema_migrations ORDER BY 1'));
    assert.deepEqual(after.rows, before.rows);
  });
});

test('an edited migration refuses to start and changes nothing', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const dir = await tempDir({
      '0001_a.sql': 'CREATE TABLE a (id int)',
      '0002_b.sql': 'CREATE TABLE b (id int)',
    });
    await migrate(pool, { schema, dir: await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)' }) });
    await writeFile(join(dir, '0001_a.sql'), 'CREATE TABLE a (id int, extra text)');
    await assert.rejects(migrate(pool, { schema, dir }), (e) => e instanceof MigrationError && e.code === 'checksum');
    const names = await tables(pool, schema);
    assert.ok(!names.includes('b'), 'no migration is applied after a refusal');
  });
});

test('a renamed migration refuses', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const two = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)', '0002_b.sql': 'CREATE TABLE b (id int)' });
    await migrate(pool, { schema, dir: two });
    const renamed = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)', '0002_other.sql': 'CREATE TABLE b (id int)' });
    await assert.rejects(migrate(pool, { schema, dir: renamed }), { code: 'checksum' });
  });
});

test('a database ahead of the files is refused by default, with advice', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)', '0002_b.sql': 'CREATE TABLE b (id int)' }) });
    const behind = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)' });
    await assert.rejects(migrate(pool, { schema, dir: behind }), (e) => {
      assert.ok(e instanceof MigrationError);
      assert.equal(e.code, 'ahead');
      assert.match(e.message, /Start the newer build/);
      assert.match(e.message, /newer-schema switch/);
      return true;
    });
  });
});

test('allowAhead accepts it: one warning naming the versions, nothing applied', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)', '0002_b.sql': 'CREATE TABLE b (id int)', '0003_c.sql': 'CREATE TABLE c (id int)' }) });
    const behind = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)' });
    const logs = [];
    const r = await migrate(pool, { schema, dir: behind, allowAhead: true, log: (m) => logs.push(m) });
    assert.deepEqual(r.applied, []);
    assert.deepEqual(r.ahead, [2, 3]);
    assert.equal(r.current, 3);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /2, 3/);
    const versions = await inSchema(pool, schema, (c) => c.query('SELECT version FROM schema_migrations ORDER BY 1'));
    assert.deepEqual(versions.rows.map((x) => x.version), [1, 2, 3]);
    // An edited file in the shared prefix is still refused, and so is a gap.
    const edited = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int, x int)' });
    await assert.rejects(migrate(pool, { schema, dir: edited, allowAhead: true, log: () => {} }), { code: 'checksum' });
    await inSchema(pool, schema, (c) => c.query('DELETE FROM schema_migrations WHERE version = 2'));
    await assert.rejects(migrate(pool, { schema, dir: behind, allowAhead: true, log: () => {} }), { code: 'gap' });
  });
});

test('a gap on disk refuses before anything is applied', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const dir = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)', '0003_c.sql': 'CREATE TABLE c (id int)' });
    await assert.rejects(migrate(pool, { schema, dir }), { code: 'gap' });
    assert.ok(!(await tables(pool, schema)).includes('a'));
  });
});

test('a gap in the recorded versions refuses', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const dir = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)', '0002_b.sql': 'CREATE TABLE b (id int)' });
    await migrate(pool, { schema, dir });
    await inSchema(pool, schema, (c) => c.query('DELETE FROM schema_migrations WHERE version = 1'));
    await assert.rejects(migrate(pool, { schema, dir }), { code: 'gap' });
  });
});

test('a failing migration rolls back as one unit and later runs can retry it', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const dir = await tempDir({
      '0001_a.sql': 'CREATE TABLE a (id int)',
      '0002_b.sql': 'CREATE TABLE b (id int); INSERT INTO a VALUES (1/0)',
    });
    await assert.rejects(migrate(pool, { schema, dir }), /division by zero/);
    const names = await tables(pool, schema);
    assert.ok(names.includes('a'), 'the earlier migration stays applied');
    assert.ok(!names.includes('b'), 'the failed one left nothing behind');
    await writeFile(join(dir, '0002_b.sql'), 'CREATE TABLE b (id int)');
    const r = await migrate(pool, { schema, dir });
    assert.deepEqual(r.applied.map((m) => m.version), [2]);
  });
});

test('two processes starting at once apply each migration exactly once', { skip: dbSkip }, async () => {
  const schema = schemaName();
  // The second migration sleeps while holding its transaction, so the two runners overlap for certain, and it is
  // not idempotent (no IF NOT EXISTS) and counts its own applications: a double apply fails or shows as two rows.
  const dir = await tempDir({
    '0001_a.sql': 'CREATE TABLE applied (n text); CREATE TABLE a (id int)',
    '0002_b.sql': "INSERT INTO applied VALUES ('0002'); SELECT pg_sleep(1.5); CREATE TABLE b (id int)",
    '0003_c.sql': "INSERT INTO applied VALUES ('0003'); CREATE TABLE c (id int)",
  });
  const pools = [newPool(2), newPool(2), newPool(2)];
  try {
    const results = await Promise.all(pools.map((p) => migrate(p, { schema, dir })));
    const total = results.flatMap((r) => r.applied.map((m) => m.version)).sort();
    assert.deepEqual(total, [1, 2, 3], 'each migration was applied by exactly one runner');
    assert.ok(results.some((r) => r.applied.length > 0));
    const rows = await inSchema(pools[0], schema, (c) => c.query('SELECT n FROM applied ORDER BY n'));
    assert.deepEqual(rows.rows.map((x) => x.n), ['0002', '0003']);
    const rec = await inSchema(pools[0], schema, (c) => c.query('SELECT count(*)::int AS n FROM schema_migrations'));
    assert.equal(rec.rows[0].n, 3);
  } finally {
    await pools[0].query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await Promise.all(pools.map((p) => p.end()));
  }
});

// Session state breaks behind a transaction-mode pooler: SET x = y, SET x TO y (not SET LOCAL), advisory locks,
// LISTEN. Dollar-quoted function bodies are skipped: statements inside them run in the caller's transaction. The SET of
// an UPDATE (UPDATE t [AS x] SET col = ...) writes rows, not session state, so it is not counted.
const SESSION_SET = /(?<!\bUPDATE\s+(?:ONLY\s+)?[\w."]+(?:\s+(?:AS\s+)?\w+)?\s+)\bSET\s+(?!LOCAL\b)(SESSION\s+)?\w+(\s*=|\s+TO\b)/i;
const TX_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION|END|ABORT|SAVEPOINT|RELEASE)\b/im;

function topLevelSql(sql) {
  return sql
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, '$$$$')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--.*$/gm, '');
}

function sessionStateProblem(sql) {
  const code = topLevelSql(sql);
  if (/advisory/i.test(code)) return 'advisory lock';
  if (/\b(LISTEN|NOTIFY|UNLISTEN)\b/i.test(code)) return 'LISTEN or NOTIFY';
  if (SESSION_SET.test(code)) return 'session SET';
  if (/\bset_config\s*\([^)]*,\s*(false)\s*\)/i.test(code)) return 'session set_config';
  if (TX_CONTROL.test(code)) return 'transaction control';
  return null;
}

test('the runner uses no session state: no advisory locks, no LISTEN, no session SET', async () => {
  const src = await readFile(new URL('../src/db.mjs', import.meta.url), 'utf8');
  // Strings inside the JavaScript hold SQL: look at the template and string literals as well as the code.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /advisory/i);
  assert.doesNotMatch(code, /\bLISTEN\b|\bNOTIFY\b/i);
  assert.doesNotMatch(code, SESSION_SET);
});

test('the shipped migrations contain no session state and no transaction control at top level', async () => {
  for (const f of await readdir(migrationsDir)) {
    const sql = await readFile(join(migrationsDir, f), 'utf8');
    assert.equal(sessionStateProblem(sql), null, f);
  }
});

test('the migration check catches what it is meant to catch (positive controls)', () => {
  for (const [sql, what] of [
    ['SET search_path = x;', 'session SET'],
    ['SET search_path TO x;', 'session SET'],
    ['SET SESSION statement_timeout = 0;', 'session SET'],
    ['SELECT pg_advisory_lock(1);', 'advisory lock'],
    ['LISTEN x;', 'LISTEN or NOTIFY'],
    ['SELECT set_config(\'a.b\', \'c\', false);', 'session set_config'],
    ['BEGIN;', 'transaction control'],
    ['CREATE TABLE a (id int);\nCOMMIT;', 'transaction control'],
    ['ROLLBACK;', 'transaction control'],
    ['UPDATE t SET a = b;\nSET search_path = x;', 'session SET'],
  ]) {
    assert.equal(sessionStateProblem(sql), what, sql);
  }
  // Allowed: SET LOCAL, ON DELETE SET NULL, the SET of an UPDATE, and BEGIN/SET inside a dollar-quoted function body.
  assert.equal(sessionStateProblem('SET LOCAL search_path TO x;'), null);
  assert.equal(sessionStateProblem('UPDATE client_keys SET value_created_at = created_at;'), null);
  assert.equal(sessionStateProblem('UPDATE ONLY "public".t AS x SET a = b;'), null);
  assert.equal(sessionStateProblem('CREATE TABLE a (b int REFERENCES c ON DELETE SET NULL);'), null);
  assert.equal(
    sessionStateProblem('CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$\nBEGIN\n  SET x = 1;\n  RETURN 1;\nEND\n$$;'),
    null,
  );
});

test('the checksum is the SHA-256 of the file with LF line endings', async () => {
  const [first] = await loadMigrations(migrationsDir);
  const text = (await readFile(join(migrationsDir, first.name), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(first.checksum, createHash('sha256').update(text).digest('hex'));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A second connection holds a lock the migration needs (ACCESS EXCLUSIVE for ALTER TABLE conflicts with any lock).
async function holdLock(pool, schema, table) {
  const c = await pool.connect();
  await c.query('BEGIN');
  await c.query(`SET LOCAL search_path TO "${schema}"`);
  await c.query(`LOCK TABLE ${table} IN ACCESS SHARE MODE`);
  return {
    async release() {
      await c.query('ROLLBACK');
      c.release();
    },
  };
}

test('a migration that cannot get a lock rolls back, retries, and succeeds after the lock is released', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const one = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)' });
    await migrate(pool, { schema, dir: one });
    const dir = await tempDir({
      '0001_a.sql': 'CREATE TABLE a (id int)',
      '0002_b.sql': 'CREATE TABLE b (id int); ALTER TABLE a ADD COLUMN x int',
    });
    const held = await holdLock(pool, schema, 'a');
    const t0 = Date.now();
    const run = migrate(pool, { schema, dir, migrationLockTimeoutMs: 150, retryPauseMs: 100 });
    await sleep(700); // several attempts have failed by now
    await held.release();
    const r = await run;
    assert.deepEqual(r.applied.map((m) => m.version), [2]);
    assert.ok(Date.now() - t0 >= 600, 'it waited for the lock instead of failing at once');
    const cols = await inSchema(pool, schema, (c) => c.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'a'"));
    assert.deepEqual(cols.rows.map((x) => x.column_name).sort(), ['id', 'x']);
  });
});

test('a lock held past every attempt fails with a message that names the migration, and changes nothing', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)' }) });
    const dir = await tempDir({
      '0001_a.sql': 'CREATE TABLE a (id int)',
      '0002_b.sql': 'CREATE TABLE b (id int); ALTER TABLE a ADD COLUMN x int',
    });
    const held = await holdLock(pool, schema, 'a');
    try {
      await assert.rejects(
        migrate(pool, { schema, dir, migrationLockTimeoutMs: 100, retryPauseMs: 20, attempts: 3 }),
        (e) => e instanceof MigrationError && e.code === 'lock' && /0002_b\.sql/.test(e.message) && /3 attempts/.test(e.message),
      );
    } finally {
      await held.release();
    }
    assert.ok(!(await tables(pool, schema)).includes('b'));
    // Released: the next start applies it.
    assert.deepEqual((await migrate(pool, { schema, dir })).applied.map((m) => m.version), [2]);
  });
});

test('a connection killed while the runner holds it does not crash the process', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const dir = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)', '0002_b.sql': 'CREATE TABLE b (id int)' });
    const admin = newPool(1);
    const unhandled = [];
    const lateErrors = [];
    const seen = new WeakSet();
    const onUncaught = (e) => unhandled.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      // The wrapper kills the runner's backend between two of its queries, so the server closes an idle client.
      const wrapped = {
        async connect() {
          const c = await pool.connect();
          // Kept for good (once per client: the pool reuses clients): a late error from the killed connection must
          // land here, not in the next test.
          if (!seen.has(c)) {
            seen.add(c);
            c.on('error', (e) => lateErrors.push(e));
          }
          const query = c.query.bind(c);
          c.query = async (...args) => {
            const result = await query(...args);
            if (typeof args[0] === 'string' && args[0].startsWith('SELECT id FROM schema_migrations_lock')) {
              // The real backend pid (c.processID is the pooler's when going through one).
              const pid = (await query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
              await admin.query('SELECT pg_terminate_backend($1)', [pid]);
              await sleep(300);
            }
            return result;
          };
          return c;
        },
      };
      await assert.rejects(migrate(wrapped, { schema, dir }));
      await sleep(500);
      assert.deepEqual(unhandled, [], 'no unhandled error event');
      // What a killed backend looks like to the client: the server's own message, then the client's "terminated".
      // Through PgBouncer the same kill reads as 08P01 "server conn crashed?".
      const isTermination = (e) => e.code === '57P01' || (e.code === '08P01' && /server conn crashed/.test(e.message)) || /Connection terminated unexpectedly/.test(e.message);
      assert.ok(lateErrors.every(isTermination), `the only late errors are the termination itself: ${lateErrors.map((e) => `${e.code} ${e.message}`).join('; ')}`);
      // The pool recovers and a normal run applies everything.
      const r = await migrate(pool, { schema, dir });
      assert.deepEqual(r.applied.map((m) => m.version), [1, 2]);
    } finally {
      process.off('uncaughtException', onUncaught);
      await admin.end();
    }
  });
});

test('migrations run at READ COMMITTED even when the database default is stricter', { skip: dbSkip }, async () => {
  await withDatabase(
    async (pool) => {
      const dir = await tempDir({ '0001_a.sql': "CREATE TABLE iso AS SELECT current_setting('transaction_isolation') AS level" });
      await migrate(pool, { dir });
      const r = await pool.query('SELECT level FROM iso');
      assert.equal(r.rows[0].level, 'read committed');
      const d = await pool.query("SELECT current_setting('default_transaction_isolation') AS level");
      assert.equal(d.rows[0].level, 'serializable', 'the database default really was stricter');
    },
    (admin, name) => admin.query(`ALTER DATABASE "${name}" SET default_transaction_isolation = 'serializable'`),
  );
});

test('the default path works: no schema option, a fresh database', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    const files = await loadMigrations(migrationsDir);
    const r = await migrate(pool);
    assert.equal(r.current, files.length);
    const t = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1");
    assert.ok(t.rows.map((x) => x.table_name).includes('items'));
    assert.deepEqual((await migrate(pool)).applied, []);
  });
});

// ---- 0003: names are unique without regard to ASCII case (A to Z only) ------------------------------------------

const ALPHABET_UP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** A folder with the shipped migrations up to and including `last`: what a previous release carried. */
async function releaseUpTo(last) {
  const files = {};
  for (const m of await loadMigrations(migrationsDir)) {
    if (m.version <= last) files[m.name] = await readFile(join(migrationsDir, m.name), 'utf8');
  }
  return tempDir(files);
}

/** The versions of this build's migrations after `last` (up to `upTo`): what a database of that release gets applied. */
async function versionsAfter(last, upTo = Infinity) {
  return (await loadMigrations(migrationsDir)).map((m) => m.version).filter((v) => v > last && v <= upTo);
}

/**
 * The last migration with which a work queue may feed nothing: 0018 makes queues.target required. The tests of earlier
 * migrations whose data holds a queue made before 0017 (which feeds nothing) migrate up to this one.
 */
const QUEUES_MAY_FEED_NOTHING = 17;
/** A queue as this build makes one, for the tests on the latest schema: it feeds the browser service (0017, 0018). */
const QUEUE_INSERT = "INSERT INTO queues (name, target) VALUES ($1, 'browser')";
/** The target the queues of QUEUE_INSERT feed. */
const BROWSER_TARGET = "INSERT INTO queue_targets (name, kind, run_limit, set_by) VALUES ('browser', 'browser', 1, 'test')";

test('the case rule is the third migration and spells out the same expression the helper builds', async () => {
  const list = await loadMigrations(migrationsDir);
  assert.equal(list[2].name, '0003_names_ascii_case.sql');
  const fragment = foldSql('name');
  assert.equal(fragment, `translate(name, '${ALPHABET_UP}', '${ALPHABET_UP.toLowerCase()}')`);
  // Both unique indexes use exactly the helper's text, and the migration does not use lower().
  for (const [table, name] of [['machines', 'machines_name_ascii_ci_key'], ['queues', 'queues_name_ascii_ci_key']]) {
    assert.ok(list[2].sql.includes(`CREATE UNIQUE INDEX ${name} ON ${table} ((${fragment}));`), `${table} index`);
  }
  assert.doesNotMatch(topLevelSql(list[2].sql).replace(/'[^']*'/g, ''), /\blower\s*\(/i);
});

test('foldName folds A to Z and nothing else', () => {
  assert.equal(foldName('Finance-01 ZZ'), 'finance-01 zz');
  for (const s of ['É', 'é', 'İ', 'ı', 'K', 'ß', 'Σ', 'ǅ', 'ＡＢＣ', '٣']) assert.equal(foldName(s), s, s);
  assert.equal(sameName('Bot', 'bOT'), true);
  assert.equal(sameName('Éa', 'éA'), false);
  assert.equal(sameName('k', 'K'), false);
  assert.throws(() => foldSql('name; DROP TABLE x'), TypeError);
});

test('foldName and sameName accept only well-formed strings', () => {
  for (const bad of [null, undefined, ['Finance'], {}, 42, true, Symbol('x'), '\uD800x', 'x\uDC00']) {
    assert.throws(() => foldName(bad), TypeError, String(typeof bad));
  }
  assert.throws(() => sameName(['Finance'], 'finance'), TypeError);
  assert.throws(() => sameName(null, 'NULL'), TypeError);
  assert.throws(() => sameName('\uD800x', '\uDBFFx'), TypeError);
  assert.equal(foldName(''), '');
  assert.equal(foldName('😀A'), '😀a');
});

const OLD_RELEASE_STATEMENTS = [
  // What the previous release's code does with these tables (it has no knowledge of the case rule).
  ["INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'finance', 'k', 'active') ON CONFLICT (name) DO NOTHING RETURNING id"],
  ["INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'finance', 'k', 'active') ON CONFLICT ON CONSTRAINT machines_name_unique DO NOTHING RETURNING id"],
  ["INSERT INTO queues (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING name"],
];

test('names differing only in ASCII case are refused for machines and queues; names read back as first written', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    // Each machine has a key of its own (one key belongs to one live name, 0009).
    const M = "INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'p', 'k-' || $1, 'active')";
    await q(M, ['Finance-Bot']);
    for (const dup of ['finance-bot', 'FINANCE-BOT', 'fINANCE-bOT', 'Finance-Bot']) {
      await assert.rejects(q(M, [dup]), (e) => e.code === '23505', `machine ${dup}`);
    }
    // The case rule itself, not only the exact UNIQUE: the index is named in the refusal.
    await assert.rejects(q(M, ['finance-bot']), (e) => e.constraint === 'machines_name_ascii_ci_key');
    await q(BROWSER_TARGET);
    await q(QUEUE_INSERT, ['Invoices']);
    for (const dup of ['invoices', 'INVOICES', 'iNvOiCeS']) {
      await assert.rejects(q(QUEUE_INSERT, [dup]), (e) => e.code === '23505', `queue ${dup}`);
    }
    await assert.rejects(q(QUEUE_INSERT, ['invoices']), (e) => e.constraint === 'queues_name_ascii_ci_key');
    // ON CONFLICT (name) arbitrates on the exact name only: a case variant is refused by the case index, not skipped.
    await q(QUEUE_INSERT, ['Orders']);
    await assert.rejects(q(`${QUEUE_INSERT} ON CONFLICT (name) DO NOTHING`, ['orders']), (e) => e.code === '23505' && e.constraint === 'queues_name_ascii_ci_key');
    await assert.rejects(q("INSERT INTO machines (name, pool, public_key, status) VALUES ('finance-bot', 'p', 'k', 'active') ON CONFLICT ON CONSTRAINT machines_name_unique DO NOTHING"), (e) => e.code === '23505' && e.constraint === 'machines_name_ascii_ci_key');
    // Renaming a machine onto another's name in a different case is refused too; a case-only change of its own is not.
    await q(M, ['Other-Bot']);
    await assert.rejects(q("UPDATE machines SET name = 'FINANCE-BOT' WHERE name = 'Other-Bot'"), (e) => e.code === '23505');
    await q("UPDATE machines SET name = 'OTHER-BOT' WHERE name = 'Other-Bot'");
    // First written is what comes back, and a lookup by any case finds it through the index expression.
    assert.deepEqual((await q("SELECT name FROM machines ORDER BY name")).rows.map((r) => r.name), ['Finance-Bot', 'OTHER-BOT']);
    assert.deepEqual((await q('SELECT name FROM queues ORDER BY name')).rows, [{ name: 'Invoices' }, { name: 'Orders' }]);
    const found = await q(`SELECT name FROM machines WHERE ${foldSql('name')} = $1`, [foldName('fInAnCe-BoT')]);
    assert.deepEqual(found.rows, [{ name: 'Finance-Bot' }]);
  });
});

test('only A to Z fold: other letters differing in case stay distinct whatever the collation', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    // lower() would merge several of these pairs under a UTF-8 locale (and 'I' with a dotless i under a Turkish one).
    const pairs = [['É', 'é'], ['Σ', 'σ'], ['Ä', 'ä'], ['ı', 'I'], ['\u212A', 'k'], ['ǅ', 'ǆ'], ['Straße', 'STRASSE']];
    await q(BROWSER_TARGET);
    for (const [a, b] of pairs) {
      await q(QUEUE_INSERT, [`q-${a}`]);
      await q(QUEUE_INSERT, [`q-${b}`]);
      await q("INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'p', 'k-' || $1, 'active')", [`m-${a}`]);
      await q("INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'p', 'k-' || $1, 'active')", [`m-${b}`]);
    }
    // ... while the ASCII letters around them still fold: 'q-É' clashes with 'Q-É', not with 'q-é'.
    await assert.rejects(q(QUEUE_INSERT, ['Q-É']), (e) => e.code === '23505');
    await assert.rejects(q("INSERT INTO machines (name, pool, public_key, status) VALUES ('M-é', 'p', 'k', 'active')"), (e) => e.code === '23505');
    // The database's function and the JavaScript one agree on every one of these.
    const samples = ['Finance-01', 'ÉÀÜ', 'İI', 'K', 'ß', 'áB', 'ＡＢＣ', 'Zz-Aa-0'];
    for (const s of samples) {
      const r = await q(`SELECT ${foldSql('v')} AS f FROM (SELECT $1::text AS v) t`, [s]);
      assert.equal(r.rows[0].f, foldName(s), s);
    }
  });
});

test('the unique indexes serve a lookup written with the helper', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    await inSchema(pool, schema, async (c) => {
      await c.query('SET LOCAL enable_seqscan = off');
      for (const [table, index] of [['machines', 'machines_name_ascii_ci_key'], ['queues', 'queues_name_ascii_ci_key']]) {
        const plan = (await c.query(`EXPLAIN SELECT 1 FROM ${table} WHERE ${foldSql('name')} = 'x'`)).rows.map((r) => r['QUERY PLAN']).join('\n');
        assert.match(plan, new RegExp(`Index (Only )?Scan using ${index}`), plan);
      }
    });
  });
});

test('statements and data of the previous release work on the migrated schema', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const previous = await releaseUpTo(2);
    await migrate(pool, { schema, dir: previous });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    // What the previous release wrote: names in mixed case, items pointing at a queue.
    await q("INSERT INTO machines (name, pool, public_key, status) VALUES ('Alpha-Bot', 'Finance', 'k-alpha', 'active')");
    await q("INSERT INTO queues (name) VALUES ('Invoices')");
    await q("INSERT INTO items (queue, reference) VALUES ('Invoices', 'r1')");

    // The previous release's writes are committed before the migration starts: what it wrote must read back as written.
    // What a still-running writer experiences during the migration is the two tests after this one.
    const old = await pool.connect();
    try {
      await old.query('BEGIN');
      await old.query(`SET LOCAL search_path TO "${schema}"`);
      await old.query("UPDATE machines SET last_seen = now() WHERE name = 'Alpha-Bot'");
      await old.query('COMMIT');

      // Up to the last migration with which its queue, which feeds nothing, is still a queue (QUEUES_MAY_FEED_NOTHING).
      const r = await migrate(pool, { schema, dir: await releaseUpTo(QUEUES_MAY_FEED_NOTHING) });
      assert.deepEqual(r.applied.map((m) => m.version), await versionsAfter(2, QUEUES_MAY_FEED_NOTHING));

      // Data survived as written, and the old statements run unchanged on the new schema.
      assert.deepEqual((await q('SELECT name, pool FROM machines')).rows, [{ name: 'Alpha-Bot', pool: 'Finance' }]);
      assert.deepEqual((await q('SELECT name FROM queues')).rows, [{ name: 'Invoices' }]);
      await old.query('BEGIN');
      await old.query(`SET LOCAL search_path TO "${schema}"`);
      const [byColumn, byConstraint, queueInsert] = OLD_RELEASE_STATEMENTS.map(([s]) => s);
      assert.equal((await old.query(byColumn, ['Beta-Bot'])).rowCount, 1);
      assert.equal((await old.query(byColumn, ['Beta-Bot'])).rowCount, 0, 'ON CONFLICT (name) arbitrates on the exact name');
      assert.equal((await old.query(byConstraint, ['Beta-Bot'])).rowCount, 0, 'the constraint machines_name_unique exists');
      assert.equal((await old.query(queueInsert, ['Orders'])).rowCount, 1);
      assert.equal((await old.query(queueInsert, ['Orders'])).rowCount, 0);
      await old.query("INSERT INTO items (queue, reference) VALUES ('Orders', 'r2')");
      await old.query("UPDATE machines SET status = 'revoked' WHERE name = 'Beta-Bot'");
      await old.query('COMMIT');
    } finally {
      old.release();
    }
    // Nothing the new rule adds took the old constraints away.
    const names = (await q("SELECT conname FROM pg_constraint WHERE conrelid IN ('machines'::regclass, 'queues'::regclass) ORDER BY 1")).rows.map((x) => x.conname);
    assert.ok(names.includes('machines_name_unique') && names.includes('queues_pkey') && names.includes('machines_name_valid'));
    // The previous release started against the migrated database is refused as ahead, unless the operator allows it,
    // and then it applies nothing.
    await assert.rejects(migrate(pool, { schema, dir: previous }), { code: 'ahead' });
    const quiet = await migrate(pool, { schema, dir: previous, allowAhead: true, log: () => {} });
    assert.deepEqual([quiet.applied, quiet.ahead], [[], await versionsAfter(2, QUEUES_MAY_FEED_NOTHING)]);
  });
});

test('a database that already holds names differing only in case stops the migration, names them, and changes nothing', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const previous = await releaseUpTo(2);
    await migrate(pool, { schema, dir: previous });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    const M = "INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'p', 'k-' || $1, 'active')";
    for (const n of ['Alpha', 'alpha', 'Beta', 'Gamma-É', 'Gamma-é']) await q(M, [n]); // only Alpha/alpha clash
    for (const n of ['Invoices', 'INVOICES', 'Refunds']) await q('INSERT INTO queues (name) VALUES ($1)', [n]);
    await q("INSERT INTO items (queue, reference) VALUES ('INVOICES', 'r1')");

    await assert.rejects(migrate(pool, { schema }), (e) => {
      assert.ok(e instanceof MigrationError);
      assert.equal(e.code, 'name_clash');
      assert.match(e.message, /machine names that differ only in ASCII case: 'Alpha' and 'alpha'\./);
      assert.doesNotMatch(e.message, /Beta|Gamma/);
      return true;
    });
    // The queue check is reached once the machines are fixed, and names its own pair.
    await q("DELETE FROM machines WHERE name = 'alpha'");
    await assert.rejects(migrate(pool, { schema }), (e) => {
      assert.match(e.message, /queue names that differ only in ASCII case: 'INVOICES' and 'Invoices'\./);
      assert.doesNotMatch(e.message, /Refunds/);
      return true;
    });
    // Refused as one unit: nothing recorded, no index, every row as it was.
    assert.deepEqual((await q('SELECT version FROM schema_migrations ORDER BY 1')).rows.map((x) => x.version), [1, 2]);
    assert.equal((await q("SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE '%ascii_ci_key'")).rows[0].n, 0);
    assert.deepEqual((await q('SELECT name FROM machines ORDER BY name')).rows.map((x) => x.name), ['Alpha', 'Beta', 'Gamma-É', 'Gamma-é']);
    assert.deepEqual((await q('SELECT name FROM queues ORDER BY name')).rows.map((x) => x.name), ['INVOICES', 'Invoices', 'Refunds']);
    // The operator resolves it (move the items, delete the empty queue) and the next start succeeds.
    await q("UPDATE items SET queue = 'Invoices'");
    await q("DELETE FROM queues WHERE name = 'INVOICES'");
    const fixed = await migrate(pool, { schema, dir: await releaseUpTo(QUEUES_MAY_FEED_NOTHING) });
    assert.deepEqual(fixed.applied.map((m) => m.version), await versionsAfter(2, QUEUES_MAY_FEED_NOTHING));
    await assert.rejects(q('INSERT INTO queues (name) VALUES ($1)', ['invoices']), { code: '23505' });
  });
});

// ---- 0009: one public key belongs to one pending or active machine name --------------------------------------------

test('a database where one key is held by two live names stops the migration, names them, and changes or deletes nothing', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await releaseUpTo(8) });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    const seed = [
      ['pc-a', 'K1', 'active'], ['pc-b', 'K1', 'pending'], ['pc-c', 'K1', 'revoked'], // pc-a and pc-b clash
      ['pc-d', 'K2', 'active'], ['pc-e', 'K2', 'released'], // a released row holds nothing
      ['pc-f', 'K3', 'active'], ['PC-G', 'K3', 'active'], ['pc-h', 'K3', 'active'], // three
      ['pc-i', 'K4', 'active'],
    ];
    for (const [name, key, status] of seed) await q("INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'p', $2, $3)", [name, key, status]);
    const rows = async () => (await q('SELECT name, public_key, status FROM machines ORDER BY name COLLATE "C"')).rows.map((r) => [r.name, r.public_key, r.status]);
    const before = await rows();

    await assert.rejects(migrate(pool, { schema }), (e) => {
      assert.ok(e instanceof MigrationError);
      assert.equal(e.code, 'key_clash');
      assert.equal(e.message, "machine names that hold the same public key: 'PC-G' and 'pc-f' (+1 more); 'pc-a' and 'pc-b'. Revoke or release all but one name of each group, then start again.");
      return true;
    });
    // Refused as one unit: nothing recorded, no index, every row as it was.
    assert.deepEqual((await q('SELECT version FROM schema_migrations ORDER BY 1')).rows.map((x) => x.version), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal((await q("SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'machines_public_key_live_key'")).rows[0].n, 0);
    assert.deepEqual(await rows(), before);
    // The operator releases one name and revokes two (with the previous release); the next start migrates.
    await q("UPDATE machines SET status = 'released' WHERE name = 'pc-b'");
    await q("UPDATE machines SET status = 'revoked' WHERE name IN ('PC-G', 'pc-h')");
    assert.deepEqual((await migrate(pool, { schema })).applied.map((m) => m.version), await versionsAfter(8));
    await assert.rejects(q("INSERT INTO machines (name, pool, public_key, status) VALUES ('pc-x', 'p', 'K2', 'pending')"), (e) => e.code === '23505' && e.constraint === 'machines_public_key_live_key');
    await q("INSERT INTO machines (name, pool, public_key, status) VALUES ('pc-y', 'p', 'K2', 'revoked')");
  });
});

// How the clash message reads. Names are chosen by whoever enrolls a machine, so it must stay short, on one line,
// and free of control characters.
async function clashMessage(seed) {
  let message;
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await releaseUpTo(2) });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    await seed(q);
    await assert.rejects(migrate(pool, { schema }), (e) => {
      assert.ok(e instanceof MigrationError);
      assert.equal(e.code, 'name_clash');
      message = e.message;
      return true;
    });
    assert.equal((await q('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n, 2);
  });
  return message;
}
const addMachine = (q, name) => q("INSERT INTO machines (name, pool, public_key, status) VALUES ($1, 'p', 'k', 'active')", [name]);

test('the clash message shows control characters as ? and keeps to one line', { skip: dbSkip }, async () => {
  const message = await clashMessage(async (q) => {
    for (const n of ['x\n\u001b[31mX', 'X\n\u001b[31mX', 'p\u2028\u0085q', 'P\u2028\u0085q']) await addMachine(q, n);
  });
  assert.equal(
    message,
    "machine names that differ only in ASCII case: 'P??q' and 'p??q'; 'X??[31mX' and 'x??[31mX'. Rename or delete one of each pair, then start again.",
  );
  assert.doesNotMatch(message, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
});

test('the clash message shows two names of a group and counts the others', { skip: dbSkip }, async () => {
  const message = await clashMessage(async (q) => {
    for (const n of ['abC', 'Abc', 'aBc']) await addMachine(q, n);
  });
  assert.equal(message, "machine names that differ only in ASCII case: 'Abc' and 'aBc' (+1 more). Rename or delete one of each pair, then start again.");
});

test('the clash message names the first 20 groups in order and counts the rest', { skip: dbSkip }, async () => {
  const message = await clashMessage(async (q) => {
    for (let i = 20; i >= 0; i--) {
      const n = String(i).padStart(2, '0');
      await q('INSERT INTO queues (name) VALUES ($1), ($2)', [`c${n}`, `C${n}`]);
    }
  });
  assert.match(message, /^queue names that differ only in ASCII case: 'C00' and 'c00'; 'C01' and 'c01'; /);
  assert.match(message, /'C19' and 'c19'; and 1 more groups\. Move the items/);
  assert.doesNotMatch(message, /C20|c20/);
  assert.equal((message.match(/ and '/g) ?? []).length, 20);
});

// A running previous release holds ordinary write locks; the migration needs a SHARE lock on two tables.
test('a migration behind an open writer waits at most the lock timeout times the attempts, then changes nothing', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await releaseUpTo(2) });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    await addMachine(q, 'Alpha');
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query(`SET LOCAL search_path TO "${schema}"`);
      await writer.query('UPDATE machines SET last_seen = now()');
      const t0 = Date.now();
      await assert.rejects(
        migrate(pool, { schema, migrationLockTimeoutMs: 200, attempts: 2, retryPauseMs: 10 }),
        (e) => e instanceof MigrationError && e.code === 'lock' && /0003_names_ascii_case\.sql/.test(e.message),
      );
      assert.ok(Date.now() - t0 >= 350, 'it waited for the writer on both attempts');
      assert.deepEqual((await q('SELECT version FROM schema_migrations ORDER BY 1')).rows.map((x) => x.version), [1, 2]);
      assert.equal((await q("SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE '%ascii_ci_key'")).rows[0].n, 0);
      await writer.query('COMMIT');
    } finally {
      writer.release();
    }
    assert.deepEqual((await migrate(pool, { schema })).applied.map((m) => m.version), await versionsAfter(2));
  });
});

test('while the migration holds its lock, item inserts and claims go through and machine writes wait', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    await addMachine(q, 'Alpha');
    await q(BROWSER_TARGET);
    await q(QUEUE_INSERT, ['Invoices']);
    await q("INSERT INTO items (queue, reference) VALUES ('Invoices', 'r0')");
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SET LOCAL search_path TO "${schema}"`);
      await holder.query('LOCK TABLE machines, queues IN SHARE MODE');
      await q("INSERT INTO items (queue, reference) VALUES ('Invoices', 'r1')");
      const claimed = await q("SELECT id FROM items WHERE queue = 'Invoices' AND status = 'new' ORDER BY priority DESC, id LIMIT 1 FOR UPDATE SKIP LOCKED");
      assert.equal(claimed.rowCount, 1);
      await assert.rejects(
        inSchema(pool, schema, async (c) => {
          await c.query("SET LOCAL lock_timeout = '200ms'");
          await c.query('UPDATE machines SET last_seen = now()');
        }),
        { code: '55P03' },
      );
      await holder.query('COMMIT');
    } finally {
      holder.release();
    }
    await q('UPDATE machines SET last_seen = now()');
  });
});

// lower() follows the database's collation; the rule must not. A database whose ICU locale is Turkish lowers 'I' to a
// dotless 'ı'.
test('the case rule is the same in a database with a Turkish ICU locale', { skip: dbSkip }, async (t) => {
  const probe = newPool(1);
  let supported;
  try {
    const r = await probe.query("SELECT current_setting('server_version_num')::int AS v, (SELECT count(*)::int FROM pg_collation WHERE collprovider = 'i') AS icu");
    supported = r.rows[0].v >= 150000 && r.rows[0].icu > 0;
  } finally {
    await probe.end();
  }
  if (!supported) return t.skip('this server has no ICU locale provider (PostgreSQL 15 or later with ICU)');
  await withDatabase(
    async (pool) => {
      const lowered = (await pool.query("SELECT lower('I') AS l")).rows[0].l;
      if (lowered !== 'ı') return t.skip(`this server did not apply the Turkish locale (lower('I') is '${lowered}')`);
      await migrate(pool);
      await pool.query(BROWSER_TARGET);
      await pool.query(QUEUE_INSERT, ['I']);
      await assert.rejects(pool.query(QUEUE_INSERT, ['i']), { code: '23505' });
      await pool.query(QUEUE_INSERT, ['ı']); // the dotless i is another letter
      await pool.query(QUEUE_INSERT, ['İ']); // and so is the dotted capital
      assert.deepEqual((await pool.query('SELECT name FROM queues ORDER BY name COLLATE "C"')).rows.map((r) => r.name), ['I', 'İ', 'ı']);
    },
    undefined,
    "TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'tr-TR' LOCALE 'C' ENCODING 'UTF8'",
  );
});

// ---- 0014: how often a work queue item was deferred, and review after too many deferrals --------------------------

test('0014: every item of the previous release counts 0 deferrals and keeps its outcome; its insert and its defer still run and leave the count; none goes below 0; the outcome deferred is taken', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await releaseUpTo(13) });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    await q("INSERT INTO queues (name) VALUES ('invoices')");
    await q("INSERT INTO items (queue, reference) VALUES ('invoices', 'r-new')");
    await q("INSERT INTO items (queue, reference, status, defer_until) VALUES ('invoices', 'r-deferred', 'deferred', now() + interval '1 hour')");
    await q("INSERT INTO items (queue, reference, status, attempts, outcome, failure_kind) VALUES ('invoices', 'r-review', 'review', 1, 'system', 'system')");
    await q(`INSERT INTO items (queue, reference, status, attempts, lock_token, locked_until, claimed_by, watcher)
             VALUES ('invoices', 'r-held', 'in_progress', 1, gen_random_uuid(), now() + interval '10 minutes', gen_random_uuid(), 'w1')`);

    // Its queue feeds nothing (made before 0017): up to QUEUES_MAY_FEED_NOTHING.
    const r = await migrate(pool, { schema, dir: await releaseUpTo(QUEUES_MAY_FEED_NOTHING) });
    assert.deepEqual(r.applied.map((m) => m.version), await versionsAfter(13, QUEUES_MAY_FEED_NOTHING));
    const counts = async () => (await q('SELECT reference, deferrals FROM items ORDER BY id')).rows.map((x) => [x.reference, x.deferrals]);
    assert.deepEqual(await counts(), [['r-new', 0], ['r-deferred', 0], ['r-review', 0], ['r-held', 0]]);

    // The previous release's statements name no deferrals: its insert and its defer run as they did, and leave the count.
    await q("INSERT INTO items (queue, reference, payload, priority, status, defer_until) VALUES ('invoices', 'r-old', '{}'::jsonb, 0, 'new', NULL)");
    await q(`UPDATE items SET status = 'deferred', defer_until = now() + interval '1 minute', attempts = attempts - 1, locked_until = NULL, outcome = NULL,
             updated_at = now() WHERE reference = 'r-held'`);
    assert.deepEqual(await counts(), [['r-new', 0], ['r-deferred', 0], ['r-review', 0], ['r-held', 0], ['r-old', 0]]);
    const column = (await q("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'items' AND column_name = 'deferrals'")).rows;
    assert.deepEqual(column, [{ data_type: 'integer', is_nullable: 'NO', column_default: '0' }]);
    await assert.rejects(q("UPDATE items SET deferrals = -1 WHERE reference = 'r-new'"), (e) => e.code === '23514' && e.constraint === 'items_deferrals_nonnegative');
    await assert.rejects(q("UPDATE items SET deferrals = NULL WHERE reference = 'r-new'"), { code: '23502' });
    // The outcomes: the previous release's are kept, deferred (a defer past its maxDeferrals) is taken, any other refused.
    assert.deepEqual((await q("SELECT outcome FROM items WHERE reference = 'r-review'")).rows, [{ outcome: 'system' }]);
    await q("UPDATE items SET outcome = 'deferred', failure_kind = NULL WHERE reference = 'r-review'");
    await assert.rejects(q("UPDATE items SET outcome = 'other' WHERE reference = 'r-review'"), (e) => e.code === '23514' && e.constraint === 'items_outcome_valid');
  });
});

// ---- 0015: read-only keys, whose pools are kept apart from the pools a key reaches ---------------------------------

test('0015: every client key of the previous release keeps its pools, queues and kind and reads no pool apart; its statements still run; a read-only key is alone and kept', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await releaseUpTo(14) });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    await q("INSERT INTO client_keys (hash, name, pools, queues, created_by) VALUES ($1, 'n8n', '{finance}', '{invoices}', 'admin')", ['a'.repeat(64)]);
    await q("INSERT INTO client_keys (hash, name, audit, created_by) VALUES ($1, 'siem', true, 'admin')", ['b'.repeat(64)]);

    const r = await migrate(pool, { schema });
    assert.deepEqual(r.applied.map((m) => m.version), await versionsAfter(14));
    const keys = async () => (await q('SELECT name, pools, queues, audit, read_pools FROM client_keys ORDER BY name')).rows;
    assert.deepEqual(await keys(), [
      { name: 'n8n', pools: ['finance'], queues: ['invoices'], audit: false, read_pools: [] },
      { name: 'siem', pools: [], queues: [], audit: true, read_pools: [] },
    ]);
    const column = (await q("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'client_keys' AND column_name = 'read_pools'")).rows;
    assert.deepEqual(column, [{ data_type: 'ARRAY', is_nullable: 'NO', column_default: "'{}'::text[]" }]);

    // The previous release's statements name no read_pools: its insert, its rotation and its revoke run as they did.
    await q('INSERT INTO client_keys (hash, name, pools, queues, audit, expires_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)', ['c'.repeat(64), 'old', ['hr'], [], false, null, 'admin']);
    await q("UPDATE client_keys SET next_value_id = gen_random_uuid(), next_hash = $1, next_created_at = now(), next_expires_at = NULL WHERE name = 'n8n' AND next_hash IS NULL AND revoked_at IS NULL", ['d'.repeat(64)]);
    await q("UPDATE client_keys SET revoked_at = now() WHERE name = 'old'");
    assert.deepEqual((await q("SELECT read_pools FROM client_keys WHERE name = 'old'")).rows, [{ read_pools: [] }]);

    // A read-only key: its pools apart, and no pool to reach, no queue, no audit; what it reads never changes, and no
    // other key becomes one.
    await q("INSERT INTO client_keys (hash, name, read_pools, created_by) VALUES ($1, 'scaler', '{finance}', 'admin')", ['e'.repeat(64)]);
    await assert.rejects(q("UPDATE client_keys SET read_pools = '{hr}' WHERE name = 'scaler'"), (e) => e.code === '23001' && /cannot be changed/.test(e.message));
    await assert.rejects(q("UPDATE client_keys SET read_pools = '{}' WHERE name = 'scaler'"), { code: '23001' });
    await assert.rejects(q("UPDATE client_keys SET read_pools = '{finance}' WHERE name = 'n8n'"), { code: '23001' });
    await assert.rejects(q("UPDATE client_keys SET queues = '{invoices}' WHERE name = 'scaler'"), (e) => e.code === '23514' && e.constraint === 'client_keys_read_only_alone');
    await assert.rejects(q("INSERT INTO client_keys (hash, name, audit, read_pools, created_by) VALUES ($1, 'both', true, '{finance}', 'admin')", ['f'.repeat(64)]), (e) => e.code === '23514' && e.constraint === 'client_keys_read_only_alone');
    // Its revoke runs as for any key.
    await q("UPDATE client_keys SET revoked_at = now() WHERE name = 'scaler'");
  });
});

// ---- 0018: every work queue feeds a target ---------------------------------------------------------------------

test('0018: a queue must feed a target; queues that all feed one are kept; a queue that feeds nothing stops the migration as one unit', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await releaseUpTo(17) });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    await makeQueues({ query: q }, ['invoices', ['orders', 'pool:finance']]);
    await q("INSERT INTO queues (name) VALUES ('nothing')");
    await assert.rejects(migrate(pool, { schema }), (e) => e.code === '23502' && e.column === 'target');
    assert.deepEqual((await q('SELECT version FROM schema_migrations ORDER BY 1')).rows.map((x) => x.version), await versionsAfter(0, 17), 'nothing recorded');
    await q("DELETE FROM queues WHERE name = 'nothing'");
    assert.deepEqual((await migrate(pool, { schema })).applied.map((m) => m.version), await versionsAfter(17));
    assert.deepEqual((await q('SELECT name, target FROM queues ORDER BY name')).rows, [{ name: 'invoices', target: 'browser' }, { name: 'orders', target: 'pool:finance' }]);
    const column = (await q("SELECT is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'queues' AND column_name = 'target'")).rows;
    assert.deepEqual(column, [{ is_nullable: 'NO' }]);
    await assert.rejects(q("INSERT INTO queues (name) VALUES ('x')"), (e) => e.code === '23502' && e.column === 'target');
    await assert.rejects(q("UPDATE queues SET target = NULL WHERE name = 'invoices'"), { code: '23502' });
  });
});

// ---- 0019: a work queue item cancelled while it waited, and the index of the items that can be handed out ----------

test('0019: the items of the previous release are kept; a failed item may now be cancelled, and no other new kind is taken; items_ready_idx holds the new items by ready_at', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await releaseUpTo(18) });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    await makeQueues({ query: q }, ['invoices']);
    await q(`INSERT INTO items (queue, reference, status, failure_kind, defer_until) VALUES ('invoices', 'r-new', 'new', NULL, NULL),
             ('invoices', 'r-deferred', 'deferred', NULL, now() + interval '1 hour'), ('invoices', 'r-business', 'failed', 'business', NULL),
             ('invoices', 'r-review', 'review', 'system', NULL)`);
    // The previous release takes no cancelled.
    await assert.rejects(q("UPDATE items SET status = 'failed', failure_kind = 'cancelled' WHERE reference = 'r-new'"), (e) => e.code === '23514' && e.constraint === 'items_failure_kind_valid');

    const r = await migrate(pool, { schema });
    assert.deepEqual(r.applied.map((m) => m.version), await versionsAfter(18));
    const rows = async () => (await q('SELECT reference, status, failure_kind FROM items ORDER BY id')).rows.map((x) => [x.reference, x.status, x.failure_kind]);
    assert.deepEqual(await rows(), [['r-new', 'new', null], ['r-deferred', 'deferred', null], ['r-business', 'failed', 'business'], ['r-review', 'review', 'system']]);
    // A cancel as RPA Queue writes it, of a new item and of a deferred one.
    await q("UPDATE items SET status = 'failed', failure_kind = 'cancelled', defer_until = NULL, updated_at = now() WHERE reference IN ('r-new', 'r-deferred')");
    assert.deepEqual(await rows(), [['r-new', 'failed', 'cancelled'], ['r-deferred', 'failed', 'cancelled'], ['r-business', 'failed', 'business'], ['r-review', 'review', 'system']]);
    await assert.rejects(q("UPDATE items SET failure_kind = 'other' WHERE reference = 'r-business'"), (e) => e.code === '23514' && e.constraint === 'items_failure_kind_valid');
    // A failure kind on an item that waits is still refused.
    await assert.rejects(q("INSERT INTO items (queue, status, failure_kind) VALUES ('invoices', 'new', 'cancelled')"), (e) => e.code === '23514' && e.constraint === 'items_failure_kind_status');
    const index = (await q("SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'items_ready_idx'")).rows;
    assert.equal(index.length, 1);
    assert.match(index[0].indexdef, /ON \S*items USING btree \(queue, ready_at\) WHERE \(status = 'new'::text\)$/);
  });
});

// ---- 0020: what the audit outbox's guard covers, on the function itself ---------------------------------------------

test('0020: the guard of the audit outbox says what it refuses and what it does not check, and changes no rule', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema, dir: await releaseUpTo(19) });
    const q = (sql, params) => inSchema(pool, schema, (c) => c.query(sql, params));
    const body = async () => (await q("SELECT prosrc FROM pg_proc WHERE oid = 'audit_outbox_guard'::regproc")).rows[0].prosrc;
    const before = await body();
    const r = await migrate(pool, { schema });
    assert.deepEqual(r.applied.map((m) => m.version), await versionsAfter(19));
    assert.equal(await body(), before, 'the same rules');
    const comment = (await q("SELECT obj_description('audit_outbox_guard'::regproc, 'pg_proc') AS c")).rows[0].c;
    for (const s of ['Refuses, for a role that cannot alter its triggers', 'TRUNCATE', 'It does not check that an event marked delivered reached the receiver', 'a gap in seq', "the table's owner or a superuser"]) {
      assert.ok(comment.includes(s), s);
    }
  });
});
