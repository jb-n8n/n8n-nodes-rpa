import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { migrate, migrationsDir, MigrationError, loadMigrations } from '../src/db.mjs';
import { dbSkip, dbMissing, appMissing, withSchema, withDatabase, inSchema, newPool, schemaName } from './helpers.js';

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
      'audit_outbox', 'client_keys', 'items', 'leader', 'machines', 'queues', 'schema_migrations', 'sessions',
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
// LISTEN. Dollar-quoted function bodies are skipped: statements inside them run in the caller's transaction.
const SESSION_SET = /\bSET\s+(?!LOCAL\b)(SESSION\s+)?\w+(\s*=|\s+TO\b)/i;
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
  ]) {
    assert.equal(sessionStateProblem(sql), what, sql);
  }
  // Allowed: SET LOCAL, ON DELETE SET NULL, and BEGIN/SET inside a dollar-quoted function body.
  assert.equal(sessionStateProblem('SET LOCAL search_path TO x;'), null);
  assert.equal(sessionStateProblem('CREATE TABLE a (b int REFERENCES c ON DELETE SET NULL);'), null);
  assert.equal(
    sessionStateProblem('CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$\nBEGIN\n  SET x = 1;\n  RETURN 1;\nEND\n$$;'),
    null,
  );
});

test('the runner refuses a session SET in a temporary migration', async () => {
  // The same check the shipped-migrations test uses, applied to a temp file: it would be caught.
  const dir = await tempDir({ '0001_bad.sql': 'SET search_path = x;' });
  const [m] = await loadMigrations(dir);
  assert.equal(sessionStateProblem(m.sql), 'session SET');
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
