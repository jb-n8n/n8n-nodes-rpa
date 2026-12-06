// Shared by the database tests. RPA_CONTROL_TEST_DATABASE_URL names a Postgres (directly or through PgBouncer in
// transaction mode); each test works in its own schema and drops it afterwards. With RPA_CONTROL_REQUIRE_DB=1 a
// missing URL is a failure, so CI cannot pass by skipping.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { QUEUE_TARGETS } from '../protocol/limits.mjs';

const url = process.env.RPA_CONTROL_TEST_DATABASE_URL;
const required = process.env.RPA_CONTROL_REQUIRE_DB === '1';
// A connection as the runtime role (data rights only), for the test that the role cannot change the schema.
const appUrl = process.env.RPA_CONTROL_TEST_APP_DATABASE_URL;
// "1" when the URLs go through a pooler (PgBouncer in transaction mode). The pooler keeps the server connections of a
// closed client pool open by design, so waiting for the database to have no backend only costs the full timeout.
const pooled = process.env.RPA_CONTROL_TEST_POOLED === '1';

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until the server reports no backend connected to the database (pool.end() resolves before they exit). */
async function waitForNoBackends(admin, name, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [name]);
    if (r.rows[0].n === 0) return true;
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
}

/**
 * DROP DATABASE ... WITH (FORCE) refuses with 42501 ("permission denied to terminate process") for a role without
 * pg_signal_backend when the database has a backend it may not signal. An autovacuum worker is one: it has no role
 * (PGPROC.roleId is invalid), so only a superuser or a member of pg_signal_backend may terminate it. A worker that
 * picked the fresh database leaves by itself within moments, so this one error is retried for a bounded time; every
 * other error, and this one after the time is up, is thrown as it is.
 */
async function dropDatabase(admin, name, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      return;
    } catch (e) {
      if (e?.code !== '42501' || Date.now() >= deadline) throw e;
      await sleep(100);
    }
  }
}

/**
 * createOptions is appended to CREATE DATABASE (a trusted literal: for example a locale).
 * Runs fn(pool, databaseName, admin) against a freshly created database (the test URL's server and role; the role
 * needs CREATEDB) and drops it by name afterwards.
 *
 * Teardown order matters: pool.end() resolves before the server's backends have exited, and DROP DATABASE ... WITH
 * (FORCE) terminates any backend still there, which a client that is still closing reports as an 'error' event
 * (SQLSTATE 57P01). So the helper first waits until the server shows no backend for the database and only then drops,
 * keeping FORCE as the backstop for a test that leaked a connection. The pool and each of its clients carry an
 * 'error' listener from the start; while the test body runs every error counts, and during teardown only 57P01 (the
 * termination the backstop itself causes) is ignored. Any other recorded error fails the test.
 */
export async function withDatabase(fn, afterCreate, createOptions = '') {
  const admin = newPool(1);
  const name = `rpa_t_${randomBytes(6).toString('hex')}`;
  const errors = [];
  let tearingDown = false;
  const record = (e) => {
    if (tearingDown && e?.code === '57P01') return;
    errors.push(e);
  };
  let pool;
  let result;
  let failure;
  let failed = false;
  try {
    await admin.query(`CREATE DATABASE "${name}" ${createOptions}`);
    if (afterCreate) await afterCreate(admin, name);
    const u = new URL(url);
    u.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
    pool.on('error', record);
    pool.on('connect', (client) => client.on('error', record));
    result = await fn(pool, name, admin);
  } catch (e) {
    failed = true;
    failure = e;
  }
  tearingDown = true;
  try {
    if (pool) await pool.end();
    // Through a pooler the backends left are the pooler's idle server connections, not a client that is still
    // closing, so there is nothing to wait for (and no 57P01 for a client to report): FORCE ends them.
    if (!pooled) await waitForNoBackends(admin, name);
    await dropDatabase(admin, name);
    await sleep(50); // a late error from a client the backstop terminated lands while the listeners are attached
  } finally {
    await admin.end();
  }
  if (failed) throw failure;
  if (errors.length > 0) throw errors[0];
  return result;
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

/**
 * Makes work queues as RPA Queue has them: each feeds a target (migration 0018), which is made first when it is not
 * there, with `limit` runs at once (the most there is, unless given, so that the limit never holds a claim back).
 * queues: names, or [name, feeds] pairs (feeds: browser or pool:<name>; browser unless given). db: anything with
 * query(text, values): a pool, a client in a transaction, or { query: q } around a test's own function.
 */
export async function makeQueues(db, queues, { limit = QUEUE_TARGETS.maxRunsAtOnce } = {}) {
  for (const entry of queues) {
    const [name, feeds = 'browser'] = Array.isArray(entry) ? entry : [entry];
    const pool = feeds === 'browser' ? null : feeds.slice('pool:'.length);
    await db.query(
      "INSERT INTO queue_targets (name, kind, pool, run_limit, set_by) VALUES ($1, $2, $3, $4, 'test') ON CONFLICT DO NOTHING",
      [feeds, pool === null ? 'browser' : 'pool', pool, limit],
    );
    await db.query('INSERT INTO queues (name, target) VALUES ($1, $2)', [name, feeds]);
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
