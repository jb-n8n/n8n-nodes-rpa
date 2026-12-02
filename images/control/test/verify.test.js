// verifySchema: the service's read-only start check. Run as the runtime role when RPA_CONTROL_TEST_APP_DATABASE_URL
// is set (it cannot run migrate), otherwise as the test role.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, verifySchema, migrationsDir, loadMigrations, MigrationError } from '../src/db.mjs';
import { dbSkip, withSchema, inSchema, newAppPool, schemaName, newPool } from './helpers.js';

async function tempDir(files) {
  const dir = await mkdtemp(join(tmpdir(), 'rpa-control-verify-'));
  for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql);
  return dir;
}

const A = 'CREATE TABLE a (id int)';
const B = 'CREATE TABLE b (id int)';

// Everything the schema holds, to compare before and after: objects in the schema, rows of the bookkeeping table.
async function snapshot(pool, schema) {
  const objects = await pool.query(
    `SELECT n.nspname || '.' || c.relname || ':' || c.relkind::text AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 ORDER BY 1`,
    [schema],
  );
  const schemas = await pool.query('SELECT nspname FROM pg_namespace WHERE nspname = $1', [schema]);
  const rows = await pool.query(`SELECT to_regclass('"${schema}".schema_migrations') AS t`).then(async (r) =>
    r.rows[0].t === null ? null : (await pool.query(`SELECT version, name, checksum, applied_at FROM "${schema}".schema_migrations ORDER BY 1`)).rows,
  );
  return JSON.stringify({ objects: objects.rows, schemas: schemas.rows, rows });
}

async function withVerifier(fn) {
  const owner = newPool();
  const app = process.env.RPA_CONTROL_TEST_APP_DATABASE_URL ? newAppPool() : newPool();
  const schema = schemaName();
  try {
    await fn({ owner, verifier: app, schema });
  } finally {
    try {
      await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await Promise.all([owner.end(), app.end()]);
    }
  }
}

test('verifySchema: a database that matches the files is ok, and nothing changes', { skip: dbSkip }, async () => {
  await withVerifier(async ({ owner, verifier, schema }) => {
    await migrate(owner, { schema });
    const before = await snapshot(owner, schema);
    const r = await verifySchema(verifier, { schema });
    assert.deepEqual(r, { current: (await loadMigrations(migrationsDir)).length, ahead: [] });
    assert.equal(await snapshot(owner, schema), before, 'no row, no object, no change');
    assert.deepEqual(await verifySchema(verifier, { schema }), r, 'and again');
  });
});

test('verifySchema: behind by one file refuses with code behind and the way out', { skip: dbSkip }, async () => {
  await withVerifier(async ({ owner, verifier, schema }) => {
    await migrate(owner, { schema, dir: await tempDir({ '0001_a.sql': A }) });
    const before = await snapshot(owner, schema);
    const dir = await tempDir({ '0001_a.sql': A, '0002_b.sql': B });
    await assert.rejects(verifySchema(verifier, { schema, dir }), (e) => {
      assert.ok(e instanceof MigrationError);
      assert.equal(e.code, 'behind');
      assert.match(e.message, /owner role's connection string/);
      return true;
    });
    assert.equal(await snapshot(owner, schema), before);
    // allowAhead does not excuse being behind.
    await assert.rejects(verifySchema(verifier, { schema, dir, allowAhead: true }), { code: 'behind' });
  });
});

test('verifySchema: an empty database (no schema_migrations) is behind, and nothing is created', { skip: dbSkip }, async () => {
  await withVerifier(async ({ owner, verifier, schema }) => {
    await assert.rejects(verifySchema(verifier, { schema }), { code: 'behind' });
    assert.equal(JSON.parse(await snapshot(owner, schema)).schemas.length, 0, 'the schema was not created');
    // Also with the schema present but empty.
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO PUBLIC`);
    const before = await snapshot(owner, schema);
    await assert.rejects(verifySchema(verifier, { schema }), { code: 'behind' });
    assert.equal(await snapshot(owner, schema), before);
  });
});

test('verifySchema: ahead is refused, accepted with allowAhead, and an edited file is refused', { skip: dbSkip }, async () => {
  await withVerifier(async ({ owner, verifier, schema }) => {
    await migrate(owner, { schema, dir: await tempDir({ '0001_a.sql': A, '0002_b.sql': B }) });
    const before = await snapshot(owner, schema);
    const older = await tempDir({ '0001_a.sql': A });
    await assert.rejects(verifySchema(verifier, { schema, dir: older }), { code: 'ahead' });
    const logs = [];
    assert.deepEqual(await verifySchema(verifier, { schema, dir: older, allowAhead: true, log: (m) => logs.push(m) }), { current: 2, ahead: [2] });
    assert.equal(logs.length, 1);
    const edited = await tempDir({ '0001_a.sql': 'CREATE TABLE a (id int, x int)' });
    await assert.rejects(verifySchema(verifier, { schema, dir: edited, allowAhead: true }), { code: 'checksum' });
    const editedFull = await tempDir({ '0001_a.sql': A, '0002_b.sql': 'CREATE TABLE b (id bigint)' });
    await assert.rejects(verifySchema(verifier, { schema, dir: editedFull }), { code: 'checksum' });
    assert.equal(await snapshot(owner, schema), before);
  });
});

test('verifySchema: a gap in the recorded versions, and a gap in the files, are refused', { skip: dbSkip }, async () => {
  await withVerifier(async ({ owner, verifier, schema }) => {
    await migrate(owner, { schema, dir: await tempDir({ '0001_a.sql': A, '0002_b.sql': B }) });
    await inSchema(owner, schema, (c) => c.query('DELETE FROM schema_migrations WHERE version = 1'));
    await assert.rejects(verifySchema(verifier, { schema, dir: await tempDir({ '0001_a.sql': A, '0002_b.sql': B }) }), { code: 'gap' });
    await assert.rejects(verifySchema(verifier, { schema, dir: await tempDir({ '0001_a.sql': A, '0003_c.sql': B }) }), { code: 'gap' });
  });
});

test('verifySchema takes no lock and writes nothing: it runs while the runner holds its lock row', { skip: dbSkip }, async () => {
  await withSchema(async (pool, schema) => {
    await migrate(pool, { schema });
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SET LOCAL search_path TO "${schema}"`);
      await holder.query('SELECT id FROM schema_migrations_lock WHERE id FOR UPDATE');
      const r = await Promise.race([
        verifySchema(pool, { schema }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('verifySchema waited for the lock')), 3000)),
      ]);
      assert.equal(r.current, (await loadMigrations(migrationsDir)).length);
      await holder.query('ROLLBACK');
    } finally {
      holder.release();
    }
  });
});

