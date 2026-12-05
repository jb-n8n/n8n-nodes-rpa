// `entrypoint.sh queue-key <queue>[,<queue>...] [--name <name>] [--expires <RFC 3339 time>]`: a client key for work
// queues, made inside the RPA Queue container without the admin key, for example by an install step:
// `/opt/rpa-queue/entrypoint.sh queue-key invoices`. In one transaction it makes each queue named that does not exist
// yet, makes one client key that reaches exactly those queues and nothing else, and writes its audit event
// (client-key.create, actor container-command, with queuesMade: the queues it made). It prints the key, and only the
// key, on stdout, once, bound to the first of RPA_QUEUE_PUBLIC_HOSTS (rpa_ck_...@host, as `control key create` prints
// it). Every other word goes to stderr. Exit codes: 0 done, 1 usage (a wrong argument), 2 refused (a setting, the
// schema, the database, or the role).
//
// RPA Control makes no new queue and no key for queues (role.mjs newQueues): there it refuses at once with QUEUES_MOVED
// and exit 2, before it reads a setting or opens a connection.
//
// What it may make: queues and a key for queues only. Never a pool, a read-only key, an audit key, an enrollment token,
// a machine, an item or a revocation: those stay with the admin key and the console. It checks the key and its queues
// with the admin API's own function (client-keys.mjs createClientKey: the name rule, MAX_KEY_SCOPE, duplicates, the
// expiry) before anything is written.
//
// Why it may exist: whoever can run a command in this container can already read the database password file and write
// any row. It grants nothing they do not have, and it leaves an audit event where a hand-written row leaves none. It
// reads the service's own settings as migrate.mjs does (loadConfig), refuses a schema that is not this build's as the
// service does (verifySchema), opens its own short-lived connections and exits. It opens no listener and adds no way
// to authenticate to one.
//
// Why rows written from this connection, beside the service, are sound with one replica and with two:
// - The leader's checked writes (leader.mjs `fenced`) keep a replica that lost the lease from committing after a
//   takeover, so that no two replicas act at once on what they hold in memory: machine and worker connections, data
//   channel records, the sweeper's and audit delivery's marks. A queue row and a client key row are not such state.
//   The service keeps no copy of either: every request looks its key up (secrets.mjs lookupClientKey, called by each
//   route) and its queue up (queues.mjs queueOf) in the database, so a row committed here counts from the next request,
//   on whichever replica leads. The admin API's own queue create is a plain INSERT (admin.mjs).
// - recordEvent (audit.mjs) needs no single writer: an event's number counts per process instance (a random UUID per
//   start), under the row lock of that instance's audit_sequences row; there is no hash chain; delivery takes each
//   source's events by the outbox's identity column. Every replica and every restart already writes as an instance of
//   its own; this process is one more, numbered from 0.
// - The queues are inserted one by one in a fixed order (by name without ASCII case) with ON CONFLICT DO NOTHING, which
//   covers the unique index on that name: two commands at once for the same new queue make one row and both keys
//   reach it, and two commands never wait for each other in a circle.
// - The transaction does not lock the leader row, so it can hold back no takeover.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expiry } from './admin-cli.mjs';
import { boundClientKey, ClientKeyRequestError, createClientKey } from './client-keys.mjs';
import { ConfigError, loadConfig } from './config.mjs';
import { MigrationError, verifySchema } from './db.mjs';
import { createLogger } from './log.mjs';
import { foldName, foldSql } from './names.mjs';
import { IMAGE_ROLE, QUEUES_MOVED } from './role.mjs';
import { createPool } from './server.mjs';

/** The actor of the audit event and the created_by of the key: a command run inside the service's container. */
export const QUEUE_KEY_ACTOR = 'container-command';
export const QUEUE_KEY_USAGE = 'usage: entrypoint.sh queue-key <queue>[,<queue>...] [--name <name>] [--expires <RFC 3339 time>]';
/** The key's name when --name is not given, as `control key create` names a key. */
export const DEFAULT_KEY_NAME = 'n8n';

const EXIT = Object.freeze({ ok: 0, usage: 1, refused: 2 });

class UsageError extends Error {}

const codeOf = (err) => (typeof err?.code === 'string' ? err.code : 'error');

function parse(argv) {
  let queues;
  let name = DEFAULT_KEY_NAME;
  let expires;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name' || a === '--expires') {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      if (a === '--name') name = argv[++i];
      else expires = argv[++i];
    } else if (a.startsWith('-')) throw new UsageError(`${JSON.stringify(a.slice(0, 40))} is not an option of queue-key`);
    else if (queues !== undefined) throw new UsageError('give the queues once, comma-separated: queue-key invoices,orders');
    else queues = a.split(',').map((s) => s.trim()).filter((s) => s !== '');
  }
  if (queues === undefined || queues.length === 0) throw new UsageError('queue-key needs the queues the key reaches, comma-separated');
  let expiresAt;
  if (expires !== undefined) {
    expiresAt = expiry(expires);
    if (!expiresAt) throw new UsageError('--expires needs an RFC 3339 time (2027-06-30T00:00:00Z) or a date (2027-06-30)');
  }
  return { queues, name, expiresAt };
}

/**
 * Inside the key's transaction, before the key: each queue that does not exist yet is made (pushed onto `made`), each
 * that exists is kept (its name as stored pushed onto `kept`). In a fixed order, so two commands never wait in a circle.
 */
async function makeQueues(client, names, made, kept) {
  const order = [...names].sort((a, b) => (foldName(a) < foldName(b) ? -1 : foldName(a) > foldName(b) ? 1 : 0));
  for (const name of order) {
    const inserted = await client.query('INSERT INTO queues (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING name', [name]);
    if (inserted.rows.length === 1) {
      made.push(inserted.rows[0].name);
      continue;
    }
    // Another transaction made it first (and committed: ON CONFLICT waited for it), or it was there.
    const found = await client.query(`SELECT name FROM queues WHERE ${foldSql('name')} = $1`, [foldName(name)]);
    if (found.rows.length !== 1) throw Object.assign(new Error('a queue that was there is gone'), { code: 'queue_gone' });
    kept.push(found.rows[0].name);
  }
}

/**
 * Runs the command. Resolves to the exit code: 0 done, 1 usage, 2 refused.
 * @param {string[]} argv the words after `queue-key`
 * @param {{ env?: Record<string, string | undefined>, readFile?: (path: string, maxBytes?: number) => string,
 *   out?: (line: string) => void, err?: (line: string) => void, now?: () => number, role?: typeof IMAGE_ROLE }} [options]
 *   out: the key alone (stdout); err: every other line (stderr); env and readFile: the settings and their files
 *   (tests); role: the image's own unless given (tests)
 */
export async function runQueueKey(argv, { env = process.env, readFile, out = (line) => process.stdout.write(`${line}\n`), err = (line) => process.stderr.write(`${line}\n`), now = Date.now, role = IMAGE_ROLE } = {}) {
  // RPA Control: refused before anything else, so nothing is read and no transaction is opened.
  if (!role.newQueues) {
    err(QUEUES_MOVED);
    return EXIT.refused;
  }
  let request;
  try {
    request = parse(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(e.message);
    err(QUEUE_KEY_USAGE);
    return EXIT.usage;
  }
  let config;
  try {
    config = loadConfig(env, { ...(readFile ? { readFile } : {}), role });
  } catch (e) {
    err(e instanceof ConfigError ? e.message : `cannot read the settings of ${role.product}`);
    return EXIT.refused;
  }
  // The pool's own errors (a connection the server ended) go to stderr by code and message, never to stdout.
  const pool = createPool(config.database, { log: createLogger({ write: err }) });
  try {
    try {
      await verifySchema(pool, { allowAhead: config.database.allowNewerSchema, log: err, role: config.role });
    } catch (e) {
      if (!(e instanceof MigrationError)) throw e;
      err(`${e.message}. Nothing was made.`);
      return EXIT.refused;
    }
    const queuesMade = [];
    const kept = [];
    const key = await createClientKey(pool, {
      name: request.name,
      queues: request.queues,
      expiresAt: request.expiresAt,
      now: now(),
      machines: role.machines,
      newQueues: role.newQueues,
      // queuesMade is filled by the guard, which runs first inside the transaction; the event, its last statement,
      // is written after it with these fields.
      by: { fields: { actor: QUEUE_KEY_ACTOR, queuesMade }, createdBy: QUEUE_KEY_ACTOR },
      guard: async (client) => {
        await makeQueues(client, request.queues, queuesMade, kept);
        return undefined;
      },
    });
    for (const name of queuesMade) err(`made work queue ${name}`);
    for (const name of kept) err(`kept work queue ${name}: it existed`);
    err(
      `Client key ${key.name} (${key.id}) reaches the work queues ${key.queues.join(', ')} and nothing else, ${key.expiresAt ? `until ${key.expiresAt}` : 'with no expiry'}. It is on stdout, shown this once: paste it into the ${role.product} credential in n8n.`,
    );
    out(boundClientKey(key.secret, config.publicHosts[0]));
    return EXIT.ok;
  } catch (e) {
    if (e instanceof ClientKeyRequestError) {
      err(`${e.message} Nothing was made.`);
      return EXIT.usage;
    }
    err(`could not make the key: ${role.product}'s database refused or did not answer (${codeOf(e)}). No key was shown.`);
    return EXIT.refused;
  } finally {
    await pool.end();
  }
}

function isMainModule() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runQueueKey(process.argv.slice(2));
  // Exits once stdout has taken the key (a pipe can be asynchronous): an open database socket cannot hold the process.
  process.exitCode = code;
  process.stdout.write('', () => process.exit(code));
}
