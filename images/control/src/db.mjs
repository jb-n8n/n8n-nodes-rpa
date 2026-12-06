// Migration runner for RPA Control's Postgres schema.
//
// Migrations are numbered SQL files (0001_name.sql, 0002_name.sql, ...) in ../migrations. Each runs in its own
// transaction and is recorded in schema_migrations with the SHA-256 of its text. The runner refuses to start when
// the numbers have a gap, when an applied file was edited or renamed, or when the database is AHEAD of the files (more
// versions applied than this build has). Ahead is refused unless the caller passes allowAhead: an older build running
// on a schema it does not know is a risk an operator chooses (a rollback by one release), not a default. With
// allowAhead, and every file's version applied with a matching checksum, it warns once, applies nothing and returns
// the extra versions as `ahead`. This module reads no environment variable; the service maps its switch to allowAhead.
//
// It works through a connection pooler in transaction mode: it keeps no session state (only SET LOCAL inside a
// transaction), takes no advisory lock and uses no LISTEN. Two processes starting at once are serialised by a row
// lock on the single row of schema_migrations_lock, taken inside each migration's transaction: the second waits
// for the first to commit, then sees the migration as applied and moves on.
//
// A database belongs to one service, RPA Queue or RPA Control (role.mjs): the row service.owner of settings names it.
// The runner writes it once, under its lock: with the role of the image that migrates an empty database first, in the
// transaction of 0001. 0016_service_owner.sql keeps the row from being changed or deleted. migrate and verifySchema
// refuse a database of the other service (MigrationError `owner`) before they do anything else, and a database of an
// earlier release, which has migrations applied and no owner row (MigrationError `earlier`): this release does not
// upgrade one.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { IMAGE_ROLE, ROLES } from './role.mjs';

export const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));

const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
// Another process creating the same objects at the same moment: unique_violation on the catalog, duplicate
// table, duplicate schema, duplicate object.
const RACE_CODES = new Set(['23505', '42P07', '42P06', '42710']);

// Raised by 0003_names_ascii_case.sql when two machine or queue names differ only in ASCII case.
const NAME_CLASH_SQLSTATE = 'RPA01';
// Raised by 0009_machine_key_one_name.sql when one public key is held by two or more pending or active machines.
const KEY_CLASH_SQLSTATE = 'RPA02';

export class MigrationError extends Error {
  /** @param {'gap'|'name'|'checksum'|'ahead'|'behind'|'lock'|'name_clash'|'key_clash'|'owner'|'earlier'} code */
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

/**
 * Runs fn in a transaction at READ COMMITTED (a database default of REPEATABLE READ or SERIALIZABLE would break the
 * lock-then-reread step). The client gets an 'error' listener while checked out: a server that kills an idle
 * transaction or fails over raises 'error' on the client, which would otherwise crash the process.
 */
async function inTransaction(pool, schema, fn) {
  const client = await pool.connect();
  let broken = false;
  const onError = () => {
    broken = true;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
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
    client.removeListener('error', onError);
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
      await sleep(25 * attempt);
    }
  }
}

/** Checks the recorded migrations against the files. Returns the versions the database has beyond the files. */
function check(files, rows, allowAhead) {
  rows.forEach((r, i) => {
    if (r.version !== i + 1) {
      throw new MigrationError('gap', `the database records migration ${r.version} where ${i + 1} was expected: a migration is missing from schema_migrations`);
    }
  });
  rows.slice(0, files.length).forEach((r, i) => {
    const f = files[i];
    if (r.name !== f.name || r.checksum !== f.checksum) {
      throw new MigrationError('checksum', `migration ${f.name} differs from what was applied (${r.name}): applied migrations must never be edited or renamed; add a new numbered file instead`);
    }
  });
  const ahead = rows.slice(files.length).map((r) => r.version);
  if (ahead.length > 0 && !allowAhead) {
    throw new MigrationError('ahead', `the database has migrations ${ahead.join(', ')} applied that this build does not have: it was migrated by a newer version. Start the newer build; to run this older build on the newer schema (a rollback by one release), start it with the newer-schema switch on and turn it off again after you roll forward`);
  }
  return ahead;
}

// The bookkeeping tables are written by the owner role alone: every other role (including PUBLIC) loses write rights
// on them, whatever default privileges granted. Runs under the runner's lock row, so two runners do not race on it.
const READ_ONLY_BOOKKEEPING = `DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT DISTINCT c.relname, a.grantee
      FROM pg_class c, LATERAL aclexplode(c.relacl) a
     WHERE c.oid IN (to_regclass('schema_migrations'), to_regclass('schema_migrations_lock'))
       AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
       AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON %I FROM %s', r.relname,
      CASE WHEN r.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(r.grantee)) END);
  END LOOP;
END
$$`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The key of the settings row that names the service a database belongs to. */
export const OWNER_KEY = 'service.owner';

/** The refusal of a database that belongs to another service (owner: the name the row holds). */
export function ownerMessage(owner, role) {
  const theirs = Object.hasOwn(ROLES, owner) ? ROLES[owner].product : 'another service';
  return `the database belongs to ${theirs}, and this is ${role.product}: ${ROLES.queue.product} and ${ROLES.control.product} each need a database of their own`;
}

/** The refusal of a database of an earlier release (migrations applied, no owner row). */
export function earlierMessage(role) {
  return `the database is from an earlier release that this one does not upgrade: start ${role.product} on an empty database`;
}

/**
 * The service the database belongs to, read in the caller's transaction: the name its owner row holds, or undefined
 * while there is no settings table (an empty database, or migrations of a test that has none). A database with
 * migrations applied, a settings table and no owner row is of an earlier release, whose runner wrote none: refused
 * (MigrationError `earlier`), by either role.
 */
async function ownerOf(c, applied, role) {
  if ((await c.query("SELECT to_regclass('settings') AS t")).rows[0].t === null) return undefined;
  const { rows } = await c.query("SELECT value #>> '{}' AS owner FROM settings WHERE key = $1", [OWNER_KEY]);
  if (rows.length > 0) return rows[0].owner;
  if (applied > 0) throw new MigrationError('earlier', earlierMessage(role));
  return undefined;
}

function refuseOther(owner, role) {
  if (owner !== undefined && owner !== role.name) throw new MigrationError('owner', ownerMessage(owner, role));
}

/** Writes the owner row, with the role that migrates, when the settings table is there (after 0001 on an empty database). */
async function recordOwner(c, role) {
  if ((await c.query("SELECT to_regclass('settings') AS t")).rows[0].t === null) return;
  await c.query("INSERT INTO settings (key, value, updated_by) VALUES ($1, to_jsonb($2::text), 'migration') ON CONFLICT (key) DO NOTHING", [
    OWNER_KEY,
    role.name,
  ]);
}

/**
 * Applies pending migrations, one transaction each.
 * @param {{connect(): Promise<any>}} pool a pg Pool (or anything with connect())
 * @param {{dir?: string, schema?: string, lockTimeoutMs?: number, migrationLockTimeoutMs?: number,
 *   attempts?: number, retryPauseMs?: number, allowAhead?: boolean, log?: (message: string) => void,
 *   role?: typeof ROLES.queue}} [options]
 *   allowAhead: accept a database that is ahead of the files (see the top of this file); default false.
 *   role: the service that migrates (the image's own unless given): the owner of an empty database, refused on a
 *   database of the other service.
 *   schema: keep everything in this schema (for tests and shared databases); it is created when missing and
 *   selected with SET LOCAL in each transaction.
 *   lockTimeoutMs: how long to wait for the runner's own lock row (another runner finishing its migration).
 *   migrationLockTimeoutMs: lock_timeout inside a migration once the runner's lock is held. A migration that waits
 *   long for an ACCESS EXCLUSIVE lock queues every other query on that table behind it, so it gives up fast and
 *   retries the whole migration (attempts times, with a growing pause of retryPauseMs).
 * @returns {Promise<{applied: {version: number, name: string}[], current: number, ahead: number[]}>}
 */
export async function migrate(pool, options = {}) {
  const {
    dir = migrationsDir,
    schema,
    lockTimeoutMs = 120_000,
    migrationLockTimeoutMs = 5000,
    attempts = 5,
    retryPauseMs = 200,
    allowAhead = false,
    log = (m) => console.warn(m),
    role = IMAGE_ROLE,
  } = options;
  if (schema !== undefined && !IDENT.test(schema)) throw new TypeError(`invalid schema name "${schema}"`);
  const files = await loadMigrations(dir);
  await bootstrap(pool, schema);
  const applied = [];
  for (;;) {
    let step;
    for (let attempt = 1; ; attempt++) {
      let holdingLock = false;
      let name = '(none yet)';
      try {
        step = await inTransaction(pool, schema, async (c) => {
          await c.query(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);
          await c.query('SELECT id FROM schema_migrations_lock WHERE id FOR UPDATE');
          holdingLock = true;
          const { rows } = await c.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
          const owner = await ownerOf(c, rows.length, role);
          refuseOther(owner, role);
          await c.query(READ_ONLY_BOOKKEEPING);
          await c.query(`SET LOCAL lock_timeout = '${Math.trunc(migrationLockTimeoutMs)}ms'`);
          await c.query('SET LOCAL statement_timeout = 0');
          await c.query('SET LOCAL idle_in_transaction_session_timeout = 0');
          const ahead = check(files, rows, allowAhead);
          const next = files[rows.length];
          if (!next) return { done: true, current: rows.length, ahead };
          name = next.name;
          await c.query(next.sql);
          // The first migration of an empty database makes the settings table: the owner row is written in its
          // transaction. Applied migrations without a settings table (a test's own files) record no owner.
          if (rows.length === 0) await recordOwner(c, role);
          await c.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [next.version, next.name, next.checksum]);
          return { done: false, migration: { version: next.version, name: next.name } };
        });
        break;
      } catch (err) {
        // A migration that found data it cannot accept raises its own SQLSTATE (class RP); the caller gets the message.
        if (err.code === NAME_CLASH_SQLSTATE) throw new MigrationError('name_clash', err.message);
        if (err.code === KEY_CLASH_SQLSTATE) throw new MigrationError('key_clash', err.message);
        // Lock not available or a deadlock inside the migration itself: roll back (done) and try the whole
        // migration again. Waiting for the runner's own lock row is not retried here.
        if (!holdingLock || (err.code !== '55P03' && err.code !== '40P01')) throw err;
        if (attempt >= attempts) {
          throw new MigrationError('lock', `migration ${name} could not get the locks it needs after ${attempts} attempts (${err.code}): another transaction holds a conflicting lock; nothing was changed, try again when it is idle`);
        }
        await sleep(retryPauseMs * attempt);
      }
    }
    if (step.done) {
      if (step.ahead.length > 0) {
        log(`the database has migrations ${step.ahead.join(', ')} applied that this build does not have: it was migrated by a newer version; continuing because the newer-schema switch is on`);
      }
      return { applied, current: step.current, ahead: step.ahead };
    }
    applied.push(step.migration);
  }
}

/**
 * Read-only check that the schema matches the files, for the service to run at start as the runtime role (which
 * cannot run migrate: it has no write right on the runner's lock table). One read of schema_migrations at READ
 * COMMITTED: no lock, no write, no DDL, so it works through a pooler and creates nothing. Compared with the files by
 * the same rules as migrate. Returns { current, ahead } when the database matches the files (or is ahead and
 * allowAhead is set); throws MigrationError `behind` when it has fewer versions than the files or no
 * schema_migrations table, and `ahead`, `gap`, `name` or `checksum` as migrate does; `owner`, before any of those, when
 * the database belongs to the other service, and `earlier` when it is of an earlier release.
 * @param {{connect(): Promise<any>}} pool
 * @param {{dir?: string, schema?: string, allowAhead?: boolean, log?: (message: string) => void,
 *   role?: typeof ROLES.queue}} [options]
 * @returns {Promise<{current: number, ahead: number[]}>}
 */
export async function verifySchema(pool, options = {}) {
  const { dir = migrationsDir, schema, allowAhead = false, log = (m) => console.warn(m), role = IMAGE_ROLE } = options;
  if (schema !== undefined && !IDENT.test(schema)) throw new TypeError(`invalid schema name "${schema}"`);
  const files = await loadMigrations(dir);
  const read = await inTransaction(pool, schema, async (c) => {
    const t = await c.query("SELECT to_regclass('schema_migrations') AS t");
    if (t.rows[0].t === null) return null;
    const { rows } = await c.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
    return { rows, owner: await ownerOf(c, rows.length, role) };
  });
  const behind = (have) =>
    new MigrationError('behind', `the database schema is behind this build (${have} of ${files.length} migrations applied): run the migration step with the owner role's connection string, once per release, before starting the service`);
  if (read === null) throw behind(0);
  refuseOther(read.owner, role);
  const { rows } = read;
  const ahead = check(files, rows, allowAhead);
  if (rows.length < files.length) throw behind(rows.length);
  if (ahead.length > 0) {
    log(`the database has migrations ${ahead.join(', ')} applied that this build does not have: it was migrated by a newer version; continuing because the newer-schema switch is on`);
  }
  return { current: rows.length, ahead };
}
