import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { migrate, migrationsDir, MigrationError, loadMigrations } from '../src/db.mjs';
import { dbSkip, dbMissing, withSchema, inSchema, newPool, schemaName } from './helpers.js';

test('the database tests have a database when one is required', () => {
  assert.equal(dbMissing, false, 'RPA_CONTROL_REQUIRE_DB=1 but RPA_CONTROL_TEST_DATABASE_URL is not set');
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

test('a renamed migration, one missing from disk, and a database ahead of the files all refuse', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    const two = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)', '0002_b.sql': 'CREATE TABLE b (id int)' });
    await migrate(pool, { schema, dir: two });
    const renamed = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)', '0002_other.sql': 'CREATE TABLE b (id int)' });
    await assert.rejects(migrate(pool, { schema, dir: renamed }), { code: 'checksum' });
    const behind = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int)' });
    await assert.rejects(migrate(pool, { schema, dir: behind }), { code: 'ahead' });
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

test('the runner uses no session state: no advisory locks, no LISTEN, no session SET', async () => {
  const src = await readFile(new URL('../src/db.mjs', import.meta.url), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /advisory/i);
  assert.doesNotMatch(code, /\bLISTEN\b|\bNOTIFY\b/i);
  assert.doesNotMatch(code, /\bSET\s+(?!LOCAL\b)(SESSION\s+)?[a-z_]+\s*(=|TO)\b/i);
  for (const f of await readdir(migrationsDir)) {
    const sql = await readFile(join(migrationsDir, f), 'utf8');
    assert.doesNotMatch(sql.replace(/^--.*$/gm, ''), /advisory|\bLISTEN\b|^\s*SET\s+(?!LOCAL)/im, f);
  }
});

test('the checksum is the SHA-256 of the file with LF line endings', async () => {
  const [first] = await loadMigrations(migrationsDir);
  const text = (await readFile(join(migrationsDir, first.name), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(first.checksum, createHash('sha256').update(text).digest('hex'));
});
