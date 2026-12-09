// `entrypoint.sh queue-key <queue>[,<queue>...] [--feeds browser|pool:<name> [--limit <n>]] [--name <name>]
// [--expires <RFC 3339 time>]`: a client key for work queues, made inside the RPA Queue container without the admin key,
// for example by an install step: `/opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit 4`. In one
// transaction it makes each queue named that does not exist yet, feeding what --feeds names (targets.mjs: a queue in RPA
// Queue names what it feeds when it is made; --limit, the runs at once, comes with it the first time that is named),
// makes one client key that reaches exactly those queues and nothing else, and writes its audit events (queue.create
// for each queue it made, then client-key.create, actor container-command, with queuesMade: the queues it made). It prints the key, and only the
// key, on stdout, once, bound to the first of RPA_QUEUE_PUBLIC_HOSTS (rpa_ck_...@host, as `control key create` prints
// it). Every other word goes to stderr. Exit codes: 0 done, 1 usage (a wrong argument; a queue to make without --feeds,
// a --feeds that differs from what a queue feeds, a new --feeds without --limit, or a --limit that differs from the one
// set), 2 refused (a setting, the schema, the database, or the role). A queue that exists needs no --feeds. It never
// changes a limit that is set: that is `control feeds set`, with its audit event.
//
// RPA Control has no work queues (role.mjs workQueues): there it refuses at once with NO_QUEUES and exit 2, before it
// reads a setting or opens a connection.
//
// What it may make: queues, what they feed when nothing fed it yet (with its limit), and a key for queues only. Never a
// pool, a read-only key, an audit key, an enrollment token, a machine, an item or a revocation: those stay with the admin
// key and the console. It checks the key and its queues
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
// - What it writes to the audit outbox: queue.feeds.limit when it named a thing fed for the first time (its first
//   limit, actor container-command), queue.create for each queue it made, then client-key.create, the last statement,
//   in that order of their numbers.
// - The queues are inserted one by one in a fixed order (by name without ASCII case) with ON CONFLICT DO NOTHING, which
//   covers the unique index on that name: two commands at once for the same new queue make one row and both keys
//   reach it, and two commands never wait for each other in a circle. What they feed is made first, the same way
//   (targets.mjs ensureTarget), as the admin API makes it. A new queue frees no place of a running claim, so no claim
//   waits for a wake from here.
// - The transaction does not lock the leader row, so it can hold back no takeover.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expiry } from './admin-cli.mjs';
import { boundClientKey, ClientKeyRequestError, createClientKey } from './client-keys.mjs';
import { ConfigError, loadConfig } from './config.mjs';
import { MigrationError, verifySchema } from './db.mjs';
import { QUEUE_TARGETS } from '../protocol/limits.mjs';
import { createLogger } from './log.mjs';
import { foldName, foldSql } from './names.mjs';
import { IMAGE_ROLE, NO_QUEUES } from './role.mjs';
import { createPool } from './server.mjs';
import { ensureTarget, FEEDS_FORMS, FeedsRefusal, parseFeeds, parseLimit, recordFirstLimit, recordQueueMade } from './targets.mjs';

/** The actor of the audit event and the created_by of the key: a command run inside the service's container. */
export const QUEUE_KEY_ACTOR = 'container-command';
export const QUEUE_KEY_USAGE = 'usage: entrypoint.sh queue-key <queue>[,<queue>...] [--feeds browser|pool:<name> [--limit <n>]] [--name <name>] [--expires <RFC 3339 time>]';
/** How queue-key names the limit in a refusal. */
const LIMIT_FLAG = '--limit <n>';
/** The refusals queue-key says itself, after the database was read (exit 1, nothing made). */
export const QUEUE_KEY_TEXTS = Object.freeze({
  feedsNeeded: (queue) => `${queue} does not exist yet, so queue-key needs --feeds browser or --feeds pool:<name>: what the queue feeds, the browser service or a Windows pool.`,
  feedsDiffer: (queue, feeds, asked) => `${queue} feeds ${feeds}, not ${asked}: what a queue feeds does not change.`,
});
/** The key's name when --name is not given, as `control key create` names a key. */
export const DEFAULT_KEY_NAME = 'n8n';

const EXIT = Object.freeze({ ok: 0, usage: 1, refused: 2 });

class UsageError extends Error {}

const codeOf = (err) => (typeof err?.code === 'string' ? err.code : 'error');

function parse(argv) {
  let queues;
  let name = DEFAULT_KEY_NAME;
  let expires;
  let feedsText;
  let limitText;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name' || a === '--expires' || a === '--feeds' || a === '--limit') {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      if (a === '--name') name = argv[++i];
      else if (a === '--expires') expires = argv[++i];
      else if (a === '--feeds') feedsText = argv[++i];
      else limitText = argv[++i];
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
  const feeds = feedsText === undefined ? undefined : parseFeeds(feedsText);
  if (feedsText !== undefined && feeds === undefined) throw new UsageError(`--feeds is ${FEEDS_FORMS}`);
  const limit = limitText === undefined ? undefined : parseLimit(limitText);
  if (limitText !== undefined && limit === undefined) throw new UsageError(`--limit must be a whole number from 1 to ${QUEUE_TARGETS.maxRunsAtOnce}: the most runs at once`);
  if (limit !== undefined && feeds === undefined) throw new UsageError('--limit goes with --feeds: it is the most runs at once of what the queues feed');
  return { queues, name, expiresAt, feeds, limit };
}

/** A refusal of the request that only the database shows (exit 1): its sentence. Nothing is made. */
class QueueKeyRefusal extends Error {}

/**
 * Inside the key's transaction, before the key: each queue that does not exist yet is made (pushed onto `made`),
 * feeding what feeds names, which is made first with its limit when nothing feeds it yet (`feedsMade` gets its name
 * and limit); each that exists is kept (its name as stored pushed onto `kept`), and must feed what feeds names, when
 * given. In a fixed order, so two commands never wait in a circle. Throws QueueKeyRefusal, or FeedsRefusal from
 * targets.mjs.
 */
async function makeQueues(client, { queues: names, feeds, limit }, { made, kept, feedsMade }) {
  const order = [...names].sort((a, b) => (foldName(a) < foldName(b) ? -1 : foldName(a) > foldName(b) ? 1 : 0));
  const existing = new Map();
  for (const name of order) {
    const found = await client.query(`SELECT name, target FROM queues WHERE ${foldSql('name')} = $1`, [foldName(name)]);
    if (found.rows.length === 1) existing.set(name, found.rows[0]);
    else if (feeds === undefined) throw new QueueKeyRefusal(QUEUE_KEY_TEXTS.feedsNeeded(name));
  }
  let target;
  if (feeds !== undefined) {
    for (const row of existing.values()) {
      if (row.target == null || foldName(row.target) !== foldName(feeds.name)) throw new QueueKeyRefusal(QUEUE_KEY_TEXTS.feedsDiffer(row.name, row.target, feeds.name));
    }
    const ensured = await ensureTarget(client, feeds, limit, { createdBy: QUEUE_KEY_ACTOR }, LIMIT_FLAG);
    target = ensured.target;
    if (ensured.made) feedsMade.push({ feeds: target.name, limit: target.run_limit });
  }
  for (const name of order) {
    if (existing.has(name)) {
      kept.push(existing.get(name).name);
      continue;
    }
    const inserted = await client.query('INSERT INTO queues (name, target) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING name', [name, target.name]);
    if (inserted.rows.length === 1) {
      made.push(inserted.rows[0].name);
      continue;
    }
    // Another transaction made it first (and committed: ON CONFLICT waited for it): kept, when it feeds the same.
    const found = await client.query(`SELECT name, target FROM queues WHERE ${foldSql('name')} = $1`, [foldName(name)]);
    if (found.rows.length !== 1) throw Object.assign(new Error('a queue that was there is gone'), { code: 'queue_gone' });
    if (found.rows[0].target !== target.name) throw new QueueKeyRefusal(QUEUE_KEY_TEXTS.feedsDiffer(found.rows[0].name, found.rows[0].target, feeds.name));
    kept.push(found.rows[0].name);
  }
  // The events, after every change of the guard: the first limit's, then one queue.create for each queue made here. What
  // follows in the transaction is the key's row (a new row with a random hash, which waits for no other writer) and its
  // client-key.create event, the last statement. The events get consecutive numbers in the outbox, in this order.
  const by = { fields: { actor: QUEUE_KEY_ACTOR } };
  if (feedsMade.length > 0) await recordFirstLimit(client, target, by);
  for (const queue of made) await recordQueueMade(client, queue, target.name, by);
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
  if (!role.workQueues) {
    err(NO_QUEUES);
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
    const feedsMade = [];
    const key = await createClientKey(pool, {
      name: request.name,
      queues: request.queues,
      expiresAt: request.expiresAt,
      now: now(),
      machines: role.machines,
      workQueues: role.workQueues,
      // queuesMade is filled by the guard, which runs first inside the transaction; the event, its last statement,
      // is written after it with these fields.
      by: { fields: { actor: QUEUE_KEY_ACTOR, queuesMade }, createdBy: QUEUE_KEY_ACTOR },
      guard: async (client) => {
        await makeQueues(client, request, { made: queuesMade, kept, feedsMade });
        return undefined;
      },
    });
    for (const f of feedsMade) err(`${f.feeds} takes ${f.limit} runs at once: named here for the first time`);
    for (const name of queuesMade) err(`made work queue ${name}, which feeds ${request.feeds.name}`);
    for (const name of kept) err(`kept work queue ${name}: it existed`);
    err(
      `Client key ${key.name} (${key.id}) reaches the work queues ${key.queues.join(', ')} and nothing else, ${key.expiresAt ? `until ${key.expiresAt}` : 'with no expiry'}. It is on stdout, shown this once: paste it into the ${role.product} credential in n8n.`,
    );
    out(boundClientKey(key.secret, config.publicHosts[0]));
    return EXIT.ok;
  } catch (e) {
    if (e instanceof ClientKeyRequestError || e instanceof QueueKeyRefusal || e instanceof FeedsRefusal) {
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
