// Migration runner for RPA Control's Postgres schema.
//
// Migrations are numbered SQL files (0001_name.sql, 0002_name.sql, ...) in ../migrations. Each runs in its own
// transaction and is recorded in schema_migrations with the SHA-256 of its text. The runner refuses to start when
// the numbers have a gap, when an applied file was edited or renamed, or when the database is ahead of the files.
//
// It works through a connection pooler in transaction mode: it keeps no session state (only SET LOCAL inside a
// transaction), takes no advisory lock and uses no LISTEN. Two processes starting at once are serialised by a row
// lock on the single row of schema_migrations_lock, taken inside each migration's transaction: the second waits
// for the first to commit, then sees the migration as applied and moves on.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));

const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
// Another process creating the same objects at the same moment: unique_violation on the catalog, duplicate
// table, duplicate schema, duplicate object.
const RACE_CODES = new Set(['23505', '42P07', '42P06', '42710']);

export class MigrationError extends Error {
  /** @param {'gap'|'name'|'checksum'|'ahead'} code */
  constructor(code, message) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
  }
}

function checksumOf(text) {
  // Line endings are normalised so a checkout with CRLF does not look like an edit.
  return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

/** Reads and checks the migration files: [{version, name, sql, checksum}] in order, numbered 1..n without a gap. */
export async function loadMigrations(dir = migrationsDir) {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
  const list = [];
  for (const name of names) {
    const m = FILE.exec(name);
    if (!m) throw new MigrationError('name', `migration file "${name}" must be named NNNN_lowercase_words.sql`);
    const sql = await readFile(`${dir.replace(/\/?$/, '/')}${name}`, 'utf8');
    list.push({ version: Number(m[1]), name, sql, checksum: checksumOf(sql) });
  }
  list.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new MigrationError('gap', `migration numbers must run 1, 2, 3, ... without a gap or repeat; found ${m.name} where ${String(i + 1).padStart(4, '0')} was expected`);
    }
  });
  if (list.length === 0) throw new MigrationError('gap', `no migration files in ${dir}`);
  return list;
}

async function inTransaction(pool, schema, fn) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    if (schema) await client.query(`SET LOCAL search_path TO "${schema}"`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true; // drop the connection rather than return it to the pool in an unknown state
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

async function bootstrap(pool, schema) {
  for (let attempt = 1; ; attempt++) {
    try {
      if (schema) {
        await inTransaction(pool, undefined, (c) => c.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`));
      }
      await inTransaction(pool, schema, async (c) => {
        await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
          version     integer PRIMARY KEY,
          name        text NOT NULL,
          checksum    text NOT NULL,
          applied_at  timestamptz NOT NULL DEFAULT now(),
          CONSTRAINT schema_migrations_checksum_sha256 CHECK (checksum ~ '^[0-9a-f]{64}$')
        )`);
        await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations_lock (
          id boolean PRIMARY KEY DEFAULT true,
          CONSTRAINT schema_migrations_lock_single_row CHECK (id)
        )`);
        await c.query('INSERT INTO schema_migrations_lock (id) VALUES (true) ON CONFLICT DO NOTHING');
      });
      return;
    } catch (err) {
      // Two processes creating the bookkeeping tables at once: the loser retries and finds them there.
      if (!RACE_CODES.has(err.code) || attempt >= 5) throw err;
      await new Promise((r) => setTimeout(r, 25 * attempt));
    }
  }
}

function check(files, rows) {
  rows.forEach((r, i) => {
    if (r.version !== i + 1) {
      throw new MigrationError('gap', `the database records migration ${r.version} where ${i + 1} was expected: a migration is missing from schema_migrations`);
    }
  });
  if (rows.length > files.length) {
    throw new MigrationError('ahead', `the database has ${rows.length} migrations applied but this build has ${files.length}: it was migrated by a newer version`);
  }
  rows.forEach((r, i) => {
    const f = files[i];
    if (r.name !== f.name || r.checksum !== f.checksum) {
      throw new MigrationError('checksum', `migration ${f.name} differs from what was applied (${r.name}): applied migrations must never be edited or renamed; add a new numbered file instead`);
    }
  });
}

/**
 * Applies pending migrations, one transaction each.
 * @param {{connect(): Promise<any>}} pool a pg Pool (or anything with connect())
 * @param {{dir?: string, schema?: string, lockTimeoutMs?: number}} [options] schema: keep everything in this schema
 *   (for tests and shared databases); it is created when missing and selected with SET LOCAL in each transaction.
 * @returns {Promise<{applied: {version: number, name: string}[], current: number}>}
 */
export async function migrate(pool, options = {}) {
  const { dir = migrationsDir, schema, lockTimeoutMs = 120_000 } = options;
  if (schema !== undefined && !IDENT.test(schema)) throw new TypeError(`invalid schema name "${schema}"`);
  const files = await loadMigrations(dir);
  await bootstrap(pool, schema);
  const applied = [];
  for (;;) {
    const step = await inTransaction(pool, schema, async (c) => {
      await c.query(`SET LOCAL lock_timeout = ${Math.trunc(lockTimeoutMs)}`);
      await c.query('SELECT id FROM schema_migrations_lock WHERE id FOR UPDATE');
      const { rows } = await c.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
      check(files, rows);
      const next = files[rows.length];
      if (!next) return { done: true, current: rows.length };
      await c.query(next.sql);
      await c.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [next.version, next.name, next.checksum]);
      return { done: false, migration: { version: next.version, name: next.name } };
    });
    if (step.done) return { applied, current: step.current };
    applied.push(step.migration);
  }
}
