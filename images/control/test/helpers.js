// Shared by the database tests. RPA_CONTROL_TEST_DATABASE_URL names a Postgres (directly or through PgBouncer in
// transaction mode); each test works in its own schema and drops it afterwards. With RPA_CONTROL_REQUIRE_DB=1 a
// missing URL is a failure, so CI cannot pass by skipping.
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const url = process.env.RPA_CONTROL_TEST_DATABASE_URL;
const required = process.env.RPA_CONTROL_REQUIRE_DB === '1';
// A connection as the runtime role (data rights only), for the test that the role cannot change the schema.
const appUrl = process.env.RPA_CONTROL_TEST_APP_DATABASE_URL;

export const dbSkip = url
  ? false
  : required
    ? false
    : 'no database: set RPA_CONTROL_TEST_DATABASE_URL (a Postgres 13 or later) to run the database tests';

/** True when the run must have a database but none is configured: the one test that reports it fails. */
export const dbMissing = required && !url;

export const appSkip = appUrl
  ? dbSkip
  : required
    ? false
    : 'no runtime role: set RPA_CONTROL_TEST_APP_DATABASE_URL (see README, "Running the database tests")';
export const appMissing = required && !appUrl;

export function newPool(max = 4) {
  return new pg.Pool({ connectionString: url, max });
}

export function newAppPool(max = 2) {
  return new pg.Pool({ connectionString: appUrl, max });
}

/**
 * Runs fn(pool, databaseName, admin) against a freshly created database (the test URL's server and role; the role
 * needs CREATEDB) and drops it by name afterwards.
 */
export async function withDatabase(fn, afterCreate) {
  const admin = newPool(1);
  const name = `rpa_t_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE "${name}"`);
  let pool;
  try {
    if (afterCreate) await afterCreate(admin, name);
    const u = new URL(url);
    u.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
    return await fn(pool, name, admin);
  } finally {
    if (pool) await pool.end();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }
}

export function schemaName() {
  return `t_${randomBytes(6).toString('hex')}`;
}

/** Runs fn(pool, schema) against a fresh schema and drops it afterwards. */
export async function withSchema(fn) {
  const pool = newPool();
  const schema = schemaName();
  try {
    return await fn(pool, schema);
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  }
}

/** Runs sql in a transaction with the schema's search_path (pooler-safe: SET LOCAL). */
export async function inSchema(pool, schema, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL search_path TO "${schema}"`);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
