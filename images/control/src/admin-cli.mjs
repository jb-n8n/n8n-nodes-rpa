// The admin command line inside the RPA Queue and RPA Control images: `entrypoint.sh control <command>`, for example
// `docker compose exec control /opt/rpa-control/entrypoint.sh control token --pool finance`. It runs next to the
// service, so it reaches the admin listener on the container's own loopback (the ADMIN_LISTEN setting, default
// 127.0.0.1:8081) and reads the admin key from ADMIN_KEY_FILE, the service's own settings (role.mjs: their prefix): nothing secret
// is typed, and a key or token on the command line is refused. A token or client key is printed once, on stdout. While
// the admin key is changed the file holds two keys: the command sends the first, and the second when the first is
// refused as unauthorized (the replica that leads may not have been restarted with the new file yet). When the admin
// listener serves TLS (the TLS_CERT_FILE setting is set and ADMIN_LISTEN is not loopback-only, as in the Helm chart's
// pods) the command asks over HTTPS at the same address, trusting that certificate file alone and checking the first
// host of PUBLIC_HOSTS (tls-client.mjs); without a first public host it refuses before it sends anything.
//   token --pool <pool> [--uses <1-500>] [--hours <1-168>]
//   token list | token revoke <id>
//   machines
//   pools
//   approve | release | revoke <machine name>
//   key create [--pools <a,b>] [--queues <a,b>] [--name <name>] [--expires <RFC 3339 time>] (at least one of the two)
//   key create --audit [--name <name>] [--expires <RFC 3339 time>]
//   key create --read-only --pools <a,b> [--name <name>] [--expires <RFC 3339 time>]
//   key list
//   key rotate <id> [--expires <RFC 3339 time>]
//   key revoke <id> [--value <value id>]
//   queue create <name> --feeds browser|pool:<name> [--limit <n>]
//   feeds list | feeds set <browser|pool:name> --limit <n>
//   items <queue> [--status <status>] [--after <id>]
//   item resolve <id> --to new|done|failed
//   item cancel <id>
//   audit
// RPA Queue refuses token, machines, pools, approve, release, revoke, key create --pools and key create --read-only;
// RPA Control refuses queue create, feeds, items, item resolve, item cancel and key create --queues. The command prints
// the service's one sentence (exit 2).
// --json prints the service's answer as it came. `help`, --help or -h prints the usage on stdout. Exit codes (as npx
// n8n-nodes-rpa control): 0 done (and the usage asked for), 1 usage (a command that is not one, or none), 2 refused or
// unreachable.
import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { QUEUE_ITEM_STATUSES } from '../protocol/limits.mjs';
import { matchesFormat } from '../protocol/messages.mjs';
import { adminKeyTexts, ConfigError, loadAdminCliConfig } from './config.mjs';
import { PRODUCT, ROLES, setting } from './role.mjs';
import { FEEDS_FORMS, parseFeeds, parseLimit, TARGET_TEXTS } from './targets.mjs';
import { pinnedFetch, pinnedTlsOptions } from './tls-client.mjs';

export const USAGE = `usage: entrypoint.sh control <command> [--json]
  token --pool <pool> [--uses <1-500>] [--hours <1-168>]   make an enrollment token (shown once)
  token list | token revoke <id>                           list the tokens (never a token): all that can still be
                                                           used, then the newest ended ones; end one at once
  machines                                                 list the machines, and whether new ones wait for approval
  pools                                                    each pool: active machines, online and free now, runs
                                                           waiting for one of its machines, and the longest wait
  approve | release | revoke <machine name>                change a machine's status
  key create [--pools <a,b>] [--queues <a,b>] [--name <name>] [--expires <time>]   (at least one of the two)
                                                           make a client key for n8n (shown once)
  key create --audit [--name <name>] [--expires <time>]    make an audit key: it only posts the RPA node's audit
                                                           events (audit.clientKeyFile), and reaches no pool or queue
  key create --read-only --pools <a,b> [--name <name>] [--expires <time>]
                                                           make a read-only key: it only reads the machines and the
                                                           capacity of those pools (GET /v1/machines, GET /v1/pools)
  key list                                                 list the client keys (id, name, scope, state; never a key)
  key rotate <id> [--expires <time>]                       make a second value of a client key (shown once); both
                                                           work until you revoke the old one. The new value ends
                                                           when the key does, unless --expires is given
  key revoke <id> [--value <value id>]                     turn a client key off at once and end its connections; with
                                                           --value, end only that value (as key rotate and key list show it)
  queue create <name> --feeds browser|pool:<name> [--limit <n>]
                                                           make a work queue that feeds the browser service or one
                                                           Windows pool (a client key reaches it once it names it);
                                                           the first queue that feeds a thing gives its --limit
  feeds list | feeds set <browser|pool:name> --limit <n>   what the queues feed: the most runs at once, in progress and
                                                           ready, what may run now and a followed pool's machines
                                                           online; change the most runs at once (a lower limit stops
                                                           no run: claims wait until fewer are in progress)
  items <queue> [--status <status>] [--after <id>]         a queue's items of one status (new unless --status says),
                                                           100 at a time by id: id, status, attempt, time since it
                                                           last changed, reference, and why it is in review or how
                                                           it failed
  item resolve <id> --to new|done|failed                   decide an item in review: new runs it again (a write that
                                                           went out may be made twice), done or failed ends it
  item cancel <id>                                         end an item that waits (new or deferred): it fails as
                                                           cancelled and is never handed out; an item a bot holds
                                                           cannot be cancelled
  audit                                                    the audit outbox: where events go, the backlog, the last error
A machine, pool, queue or key name is 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.
The admin key is read from ${setting('ADMIN_KEY_FILE')}; the admin listener from ${setting('ADMIN_LISTEN')}.
${ROLES.queue.product} refuses token, machines, pools, approve, release, revoke and keys for pools; ${ROLES.control.product} refuses
queue create, feeds, items, item resolve, item cancel and keys for queues.
help, --help or -h prints this.`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_LIKE = /rpa_(?:ak|ck|et|cs|ch|mt|ht)_/;
const FLAGS = new Set(['--pool', '--uses', '--hours', '--pools', '--queues', '--name', '--expires', '--value', '--to', '--feeds', '--limit', '--status', '--after']);
const EXIT = Object.freeze({ ok: 0, usage: 1, refused: 2 });
const TIMEOUT_MS = 30_000;

class UsageError extends Error {}

/**
 * The admin listener's URL as seen from inside the container: a wildcard address is reached on the loopback; https://
 * when it serves TLS.
 */
export function adminOrigin({ host, port }, { tls = false } = {}) {
  const h = host === undefined || host === '' || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return `${tls ? 'https' : 'http'}://${isIP(h) === 6 ? `[${h}]` : h}:${port}`;
}

function parse(argv) {
  if (argv.some((a) => SECRET_LIKE.test(a))) throw new UsageError(`A key or token on the command line is refused: the admin key is read from ${setting('ADMIN_KEY_FILE')}.`);
  const words = [];
  const flags = {};
  let json = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') help = true;
    else if (a === '--audit') flags.audit = true;
    else if (a === '--read-only') flags.readOnly = true;
    else if (FLAGS.has(a)) {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      flags[a.slice(2)] = argv[++i];
    } else if (a.startsWith('-')) throw new UsageError(`unknown option ${a.slice(0, 40)}`);
    else words.push(a);
  }
  // `help` alone asks for the usage as well.
  if (words.length === 1 && words[0] === 'help') help = true;
  return { words, flags, json, help };
}

/** The service's name rule (the protocol's name format), said the way the service says it. */
const NAME_RULE = '1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit';
const named = (value, what) => {
  if (!matchesFormat('name', value)) throw new UsageError(`${what} is ${NAME_RULE}`);
  return value;
};
const list = (text, what) => (text ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '').map((n) => named(n, what));
const whole = (text, name) => {
  if (text === undefined) return undefined;
  if (!/^[0-9]{1,4}$/.test(text)) throw new UsageError(`--${name} must be a whole number`);
  return Number(text);
};

/** --expires as the service's time format (UTC with milliseconds): an RFC 3339 time, or a date (its midnight UTC). */
export function expiry(text) {
  const t = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text) ? `${text}T00:00:00Z` : text;
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/i.test(t)) return undefined;
  const at = new Date(t);
  if (Number.isNaN(at.getTime())) return undefined;
  // A date that rolls over (31 February) is not one.
  const [y, m, d] = t.slice(0, 10).split('-').map(Number);
  if (new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10) !== t.slice(0, 10)) return undefined;
  return at.toISOString();
}

/** The request a command makes: [method, path, body, { quiet5xx }] (quiet5xx: a 5xx is said by its status alone). */
function request({ words, flags }) {
  const [command, ...rest] = words;
  if (command === 'token' && rest.length === 1 && rest[0] === 'list') return ['GET', '/v1/admin/tokens'];
  if (command === 'token' && rest.length === 2 && rest[0] === 'revoke') {
    if (!UUID.test(rest[1])) throw new UsageError('a token id is a UUID, as `token list` shows it');
    return ['POST', `/v1/admin/tokens/${rest[1].toLowerCase()}/revoke`];
  }
  if (command === 'token' && rest.length === 0) {
    if (!flags.pool) throw new UsageError('token needs --pool');
    const body = { pool: named(flags.pool, 'a pool name') };
    const uses = whole(flags.uses, 'uses');
    const hours = whole(flags.hours, 'hours');
    if (uses !== undefined) body.uses = uses;
    if (hours !== undefined) body.hours = hours;
    return ['POST', '/v1/admin/tokens', body];
  }
  if (command === 'machines' && rest.length === 0) return ['GET', '/v1/admin/machines'];
  if (command === 'pools' && rest.length === 0) return ['GET', '/v1/admin/pools'];
  if (command === 'audit' && rest.length === 0) return ['GET', '/v1/admin/audit'];
  if (['approve', 'release', 'revoke'].includes(command) && rest.length === 1) {
    named(rest[0], 'a machine name');
    return ['POST', `/v1/admin/machines/${rest[0]}/${command}`];
  }
  if (command === 'key' && rest.length === 1 && rest[0] === 'create') {
    const pools = list(flags.pools, 'a pool name');
    const queues = list(flags.queues, 'a queue name');
    if (flags.audit && flags.readOnly) throw new UsageError('key create takes --audit or --read-only, not both: a key is an audit key or a read-only key');
    if (flags.audit && pools.length + queues.length > 0) throw new UsageError('key create --audit takes no --pools or --queues: an audit key only posts audit events');
    if (flags.readOnly && (pools.length === 0 || queues.length > 0)) throw new UsageError('key create --read-only needs --pools and takes no --queues: a read-only key reads the machines and capacity of pools only');
    if (!flags.audit && pools.length + queues.length === 0) throw new UsageError('key create needs --pools, --queues or both: a client key reaches at least one pool or queue (or --audit for an audit key)');
    const name = flags.name ?? (flags.audit ? 'n8n-audit' : flags.readOnly ? 'read-only' : 'n8n');
    const body = { name: named(name, 'a key name'), pools, queues, ...(flags.audit ? { audit: true } : {}), ...(flags.readOnly ? { readOnly: true } : {}) };
    if (flags.expires !== undefined) {
      body.expiresAt = expiry(flags.expires);
      if (!body.expiresAt) throw new UsageError('--expires needs an RFC 3339 time (2027-06-30T00:00:00Z) or a date (2027-06-30)');
    }
    return ['POST', '/v1/admin/client-keys', body];
  }
  if (command === 'key' && rest.length === 1 && rest[0] === 'list') return ['GET', '/v1/admin/client-keys'];
  if (command === 'key' && rest.length === 2 && rest[0] === 'rotate') {
    if (!UUID.test(rest[1])) throw new UsageError('a client key id is a UUID, as `key list` shows it');
    const body = {};
    if (flags.expires !== undefined) {
      body.expiresAt = expiry(flags.expires);
      if (!body.expiresAt) throw new UsageError('--expires needs an RFC 3339 time (2027-06-30T00:00:00Z) or a date (2027-06-30)');
    }
    return ['POST', `/v1/admin/client-keys/${rest[1].toLowerCase()}/rotate`, body];
  }
  if (command === 'key' && rest.length === 2 && rest[0] === 'revoke') {
    if (!UUID.test(rest[1])) throw new UsageError('a client key id is a UUID, as `key list` shows it');
    if (flags.value === undefined) return ['POST', `/v1/admin/client-keys/${rest[1].toLowerCase()}/revoke`];
    if (!UUID.test(flags.value)) throw new UsageError('--value needs the id of a value, a UUID, as `key rotate` and `key list` show it');
    return ['POST', `/v1/admin/client-keys/${rest[1].toLowerCase()}/values/${flags.value.toLowerCase()}/revoke`];
  }
  if (command === 'queue' && rest.length === 2 && rest[0] === 'create') {
    const body = { name: named(rest[1], 'a queue name'), feeds: feedsOf(flags.feeds, 'queue create needs --feeds') };
    const limit = limitOf(flags.limit);
    if (limit !== undefined) body.limit = limit;
    return ['POST', '/v1/admin/queues', body];
  }
  if (command === 'feeds' && rest.length === 1 && rest[0] === 'list') return ['GET', '/v1/admin/feeds'];
  if (command === 'feeds' && rest.length === 2 && rest[0] === 'set') {
    const feeds = feedsOf(rest[1], 'feeds set needs what the queues feed');
    if (flags.limit === undefined) throw new UsageError('feeds set needs --limit <n>: the most runs at once');
    return ['POST', '/v1/admin/feeds', { feeds, limit: limitOf(flags.limit) }];
  }
  if (command === 'items' && rest.length === 1) {
    const queue = named(rest[0], 'a queue name');
    const status = flags.status ?? 'new';
    if (!ITEM_STATUSES.includes(status)) throw new UsageError(`--status is one of ${ITEM_STATUSES.join(', ')}`);
    if (flags.after !== undefined && !ITEM_ID.test(flags.after)) throw new UsageError('--after needs an item id, as the last line of the list names it');
    return ['GET', `/v1/admin/queues/${queue}/items?status=${status}${flags.after !== undefined ? `&after=${flags.after}` : ''}`, undefined, { quiet5xx: true }];
  }
  if (command === 'item' && rest.length === 2 && rest[0] === 'cancel') {
    if (!matchesFormat('queueItemId', rest[1])) throw new UsageError('an item id is 1 to 64 of A-Z a-z 0-9 _ -, as control items shows it');
    return ['POST', `/v1/admin/items/${rest[1]}/cancel`, undefined, { quiet5xx: true }];
  }
  if (command === 'item' && rest.length === 2 && rest[0] === 'resolve') {
    if (!matchesFormat('queueItemId', rest[1])) throw new UsageError('an item id is 1 to 64 of A-Z a-z 0-9 _ -, as the review mail and List Review Items show it');
    if (!RESOLVE_TO.includes(flags.to)) throw new UsageError('item resolve needs --to new, done or failed: new runs the item again, done and failed end it');
    return ['POST', `/v1/admin/items/${rest[1]}/resolve`, { to: flags.to }];
  }
  throw new UsageError(USAGE);
}

/** What a command answered not_leader prints: one sentence for each cause, a takeover, the database, the leader out of reach. */
export const NOT_LEADER_TEXT = `No replica of ${PRODUCT} leads just now (during a takeover, or while ${PRODUCT} cannot reach its database), or this one cannot reach the one that leads: try again shortly, and if it stays, the log of ${PRODUCT} says which (the replica that leads has the line "leading", and the command works there).`;

/** What `key create --read-only` prints when the answer is not a read-only key: the key is not shown. */
export const READ_ONLY_REFUSED_TEXT = `${PRODUCT} made a client key that is not read-only, so it is not shown: the replica that leads runs an older version. Revoke the key it made (control key list shows it), and make the read-only key again once every replica runs this version.`;

/** --feeds (or the word after feeds set): browser or pool:<name>, said back as given. */
function feedsOf(text, missing) {
  if (text === undefined) throw new UsageError(`${missing}: ${FEEDS_FORMS}`);
  if (parseFeeds(text) === undefined) throw new UsageError(`what a queue feeds is ${FEEDS_FORMS}`);
  return text;
}

/** --limit: the most runs at once, 1 to the service's maximum, or undefined when not given. */
function limitOf(text) {
  if (text === undefined) return undefined;
  const limit = parseLimit(text);
  if (limit === undefined) throw new UsageError(`--${TARGET_TEXTS.limit}`);
  return limit;
}

/**
 * What feeds list prints: one row for each thing the queues feed, with what may run now and, for a Windows pool whose
 * machines are followed, its machines online ('-' otherwise); then one line for each pool that cannot be followed or is
 * not followed, with its state in words.
 */
export function feedsText({ feeds }) {
  if (feeds.length === 0) return 'No queue feeds anything yet: queue create <name> --feeds browser|pool:<name> --limit <n> makes the first.';
  const table = [['FEEDS', 'RUNS AT ONCE', 'IN PROGRESS', 'READY', 'QUEUES', 'MAY RUN NOW', 'MACHINES ONLINE'],
    ...feeds.map((f) => [f.feeds, f.limit, f.inProgress, f.ready, f.queues.join(',') || '-', f.mayRunNow ?? '-', f.machinesOnline ?? '-'])]
    .map((row) => row.join('  '));
  const states = feeds.filter((f) => typeof f.stateText === 'string').map((f) => `${f.feeds}: ${f.stateText}`);
  return [...table, ...(states.length > 0 ? ['', ...states] : [])].join('\n');
}

/** The refusals of queue create and feeds set that the service says in one sentence: printed as they are. */
const FEEDS_REFUSALS = new Set(['limit_differs', 'not_found']);

/** What `item resolve --to` takes: what an admin may make of an item in review. */
const RESOLVE_TO = ['new', 'done', 'failed'];

/** What `items --status` takes: the statuses of an item, as the admin API's list takes them. */
const ITEM_STATUSES = QUEUE_ITEM_STATUSES;
/** What `items --after` takes: an item id as the list names it (digits, no leading zero). */
const ITEM_ID = /^[1-9][0-9]{0,18}$/;

/** A time span as a person reads it at a terminal: 45s, 12m, 3h, 2d (whole units, rounded down; 0s at least). */
export function shortAge(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

/** A text from the service as one terminal line: control characters as spaces, so a reference cannot move the cursor. */
const oneLine = (text) => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');

/**
 * What `items` prints: a header and one line per item (id, status, attempt, the time since it last changed, reference,
 * and the review reason or failure kind; '-' for none), never a payload, a result or an error text; then, when there
 * are more, a line with the command for the next page. One plain line when there is none.
 */
export function itemsText({ queue, status, items, next }, { after, now = Date.now() } = {}) {
  if (items.length === 0) return `Queue ${queue} has no ${status} item${after ? ` after ${after}` : ''}.`;
  const rows = items.map((i) => [
    i.id, i.status, i.attempts, shortAge(now - Date.parse(i.updatedAt)), i.reference === undefined ? '-' : oneLine(i.reference), i.reason ?? i.failureKind ?? '-',
  ]);
  const lines = [['ID', 'STATUS', 'ATTEMPT', 'SINCE', 'REFERENCE', 'REASON'], ...rows].map((row) => row.join('  '));
  if (next !== undefined) lines.push(`More items follow: control items ${queue} --status ${status} --after ${next}`);
  return lines.join('\n');
}

/** A value of a client key as `key list` shows it (a key with two values): which, its id, its times, its connections. */
function valueLine(v, which) {
  const state = v.expired ? `expired ${v.expiresAt}` : v.expiresAt ? `expires ${v.expiresAt}` : 'no expiry';
  const n = Number(v.connections ?? 0);
  return `  ${which} value ${v.id}  made ${v.createdAt}  ${state}  ${n} open ${n === 1 ? 'connection' : 'connections'}`;
}

/** What `audit` prints: where events go (the host), the backlog and its oldest event, the abandoned ones, the last delivery and error. */
export function auditText(a) {
  const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  return [
    a.endpoint ? `Audit events are delivered to ${a.endpoint}.` : `No audit address is set (${setting('AUDIT_URL')}): events are kept in the outbox and not delivered.`,
    a.backlog === 0
      ? 'Backlog: none.'
      : `Backlog: ${n(a.backlog, 'event', 'events')} not yet delivered, the oldest from ${a.oldestUndeliveredAt} (${a.oldestUndeliveredSeconds} s ago).`,
    `Abandoned: ${n(a.abandoned, 'event', 'events')} (not delivered within 7 days of failed delivery; kept in the outbox).`,
    `Last delivery: ${a.lastDeliveredAt ?? 'none yet'}.`,
    `Last delivery error: ${a.lastError ? `${a.lastError} at ${a.lastErrorAt}` : 'none'}.`,
  ].join('\n');
}

/** A client key's state, as `key list` shows it: revoked, expired (every value past its expiry), expires or active. */
function keyStateText(k) {
  if (k.revokedAt) return `revoked ${k.revokedAt}`;
  if (Array.isArray(k.values) && k.values.length > 0 && k.values.every((v) => v.expired === true)) return `expired ${k.expiresAt}`;
  return k.expiresAt ? `expires ${k.expiresAt}` : 'active';
}

/** What a client key reaches, as `key list` names it: its pools, its queues, or both. */
export function keyScope(k) {
  const parts = [];
  if (k.pools.length > 0) parts.push(`pools ${k.pools.join(', ')}`);
  if (k.queues.length > 0) parts.push(`queues ${k.queues.join(', ')}`);
  return parts.join(' and ');
}

/** The tokens, one line each, and a last line for the ended ones the list leaves out. */
export function tokenListText({ tokens, endedNotShown = 0 }) {
  if (tokens.length === 0 && endedNotShown === 0) return 'No enrollment token has been made yet.';
  const lines = tokens.map((t) => [t.id, t.pool, `${t.usesLeft} ${t.usesLeft === 1 ? 'use' : 'uses'} left`, `expires ${t.expiresAt}`, t.ended ? 'ended' : 'active'].join('  '));
  if (endedNotShown > 0) {
    lines.push(endedNotShown === 1
      ? '1 older token is not shown: it has ended (used up, ended or expired), so it cannot enroll a machine.'
      : `${endedNotShown} older tokens are not shown: all have ended (used up, ended or expired), so none can enroll a machine.`);
  }
  return lines.join('\n');
}

/** The last line of `machines`: whether a newly enrolled machine waits for approval, as RPA Control has the switch. */
export function approvalText(on) {
  if (on === true) return `New machines wait as pending until an admin approves them (${setting('APPROVE_NEW_MACHINES')} is 1).`;
  if (on === false) return `New machines are active at once, with no approval (${setting('APPROVE_NEW_MACHINES')} is 0 or not set).`;
  return `Whether new machines wait for approval is not known: this ${PRODUCT} does not say.`;
}

/**
 * What `pools` prints: a header line and one line per pool (runs waiting with how many are for one machine, the longest
 * wait in seconds), or one sentence when there is none.
 */
export function poolsText({ pools }) {
  if (pools.length === 0) return 'No pool yet: a pool exists once a machine has enrolled in it.';
  return [['POOL', 'ACTIVE', 'ONLINE', 'FREE', 'WAITING', 'LONGEST WAIT'], ...pools.map((p) => [
    p.pool, p.active, p.online, p.free,
    p.runsWaitingForMachine > 0 ? `${p.runsWaiting} (${p.runsWaitingForMachine} for one machine)` : p.runsWaiting,
    p.longestWaitMs === null ? 'none' : `${Math.floor(p.longestWaitMs / 1000)} s`,
  ])].map((row) => row.join('  ')).join('\n');
}

/** What a successful answer prints. A token or client key appears once. */
function text(method, path, json) {
  if (path === '/v1/admin/audit') return auditText(json);
  if (method === 'GET' && path === '/v1/admin/tokens') return tokenListText(json);
  if (path.endsWith('/revoke') && path.startsWith('/v1/admin/tokens/')) return `Enrollment token ${json.id} for pool ${json.pool} is ended: no machine can enroll with it.`;
  if (path === '/v1/admin/tokens') {
    return `Enrollment token for pool ${json.pool}: ${json.uses} ${json.uses === 1 ? 'use' : 'uses'}, valid until ${json.expiresAt}. Shown this once:\n${json.token}`;
  }
  if (method === 'GET' && path === '/v1/admin/client-keys') {
    if (json.clientKeys.length === 0) return 'No client key has been made yet.';
    return json.clientKeys
      .map((k) => {
        const scope = k.audit ? ['audit events only'] : k.readOnly ? [`pools ${k.pools.join(',') || '-'}`, 'read-only'] : [`pools ${k.pools.join(',') || '-'}`, `queues ${k.queues.join(',') || '-'}`];
        const line = [k.id, k.name, ...scope, keyStateText(k)].join('  ');
        const values = Array.isArray(k.values) && k.values.length === 2 && !k.revokedAt ? [valueLine(k.values[0], 'old'), valueLine(k.values[1], 'new')] : [];
        return [line, ...values].join('\n');
      })
      .join('\n');
  }
  if (path.endsWith('/rotate')) {
    return [
      `New value of client key ${json.name} (${json.id}), ${json.value.expiresAt ? `valid until ${json.value.expiresAt}` : 'with no expiry'}. Shown this once; paste it into the ${PRODUCT} credential in n8n:`,
      json.clientKey,
      `Both values work until you end the old one. Once n8n uses the new value (control key list shows 0 open connections for the old one), end the old one:`,
      `  control key revoke ${json.id} --value ${json.oldValue.id}`,
    ].join('\n');
  }
  if (path.includes('/values/')) {
    return `Value ${json.value.id} of client key ${json.name} (${json.id}) is revoked since ${json.value.revokedAt}; the connections it opened were ended. The key works with its other value.`;
  }
  if (path.endsWith('/revoke') && path.startsWith('/v1/admin/client-keys/')) return `Client key ${json.name} (${json.id}) is revoked since ${json.revokedAt}; its connections here were ended.`;
  if (path === '/v1/admin/client-keys' && json.audit) {
    return `Audit key ${json.name}: it posts the RPA node's audit events and nothing else. Shown this once; put it in the file the instance policy's audit.clientKeyFile names:\n${json.clientKey}`;
  }
  if (path === '/v1/admin/client-keys' && json.readOnly) {
    return `Read-only key ${json.name} for ${keyScope(json)}: it reads their machines and capacity (GET /v1/machines, GET /v1/pools) and nothing else. Shown this once; give it to the tool that reads them, which sends the part before the @ as a bearer token to the address after it:\n${json.clientKey}`;
  }
  if (path === '/v1/admin/client-keys') {
    return `Client key ${json.name} for ${keyScope(json)}. Shown this once; paste it into the ${PRODUCT} credential in n8n:\n${json.clientKey}`;
  }
  if (method === 'POST' && path === '/v1/admin/queues') {
    return `Work queue ${json.name} is made; it feeds ${json.feeds}, which takes ${json.limit} runs at once. A client key reaches it once it names it: control key create --queues ${json.name}`;
  }
  if (method === 'GET' && path === '/v1/admin/feeds') return feedsText(json);
  if (method === 'POST' && path === '/v1/admin/feeds') {
    if (!json.changed) return `${json.feeds} takes ${json.limit} runs at once already: nothing changed.`;
    const lower = json.limit < json.from ? ' The runs in progress go on: claims hand out nothing more until fewer are in progress.' : '';
    return `${json.feeds} takes ${json.limit} runs at once now (it was ${json.from}).${lower}`;
  }
  if (method === 'GET' && path.startsWith('/v1/admin/queues/')) return itemsText(json, { after: new URLSearchParams(path.split('?')[1]).get('after') ?? undefined });
  if (path.startsWith('/v1/admin/items/') && path.endsWith('/cancel')) {
    return `Item ${json.id}${json.reference !== undefined ? ` (reference ${oneLine(json.reference)})` : ''} of queue ${json.queue} is cancelled: it is failed (cancelled) and is never handed out.`;
  }
  if (path.startsWith('/v1/admin/items/') && path.endsWith('/resolve')) {
    const what = json.status === 'new' ? 'it is claimed again, as its next attempt' : `it is ${json.status} and is not run again`;
    return `Item ${json.id}${json.reference !== undefined ? ` (reference ${json.reference})` : ''} of queue ${json.queue} is decided: ${what}.`;
  }
  if (path === '/v1/admin/pools') return poolsText(json);
  if (path === '/v1/admin/machines') {
    const list = json.machines.length === 0
      ? 'No machine has enrolled yet.'
      : [['NAME', 'POOL', 'STATUS', 'CONNECTION', 'LAST SEEN'], ...json.machines
        .map((m) => [m.name, m.pool, m.status, m.online ? (m.busy ? 'online, busy' : 'online') : 'offline', m.lastSeen ?? 'never seen'])]
        .map((row) => row.join('  '))
        .join('\n');
    return `${list}\n${approvalText(json.approveNewMachines)}`;
  }
  return `${json.name}: ${json.status}`;
}

/**
 * Runs one command. Resolves to the exit code; writes the answer to `out` and problems to `err`.
 * @param {string[]} argv the words after `control`
 * @param {{ env?: Record<string, string | undefined>, readFile?: (path: string) => string, out?: (s: string) => void,
 *   err?: (s: string) => void, fetchImpl?: typeof fetch }} [options]
 */
export async function runAdminCli(argv, { env = process.env, readFile, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`), fetchImpl } = {}) {
  let parsed;
  let req;
  try {
    parsed = parse(argv);
    if (parsed.help) {
      out(USAGE);
      return EXIT.ok;
    }
    req = request(parsed);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(e.message);
    return EXIT.usage;
  }
  let origin;
  let keys;
  let send = fetchImpl ?? fetch;
  let tls = false;
  try {
    const config = loadAdminCliConfig(env, readFile ? { readFile } : {});
    keys = adminKeyTexts(env, readFile ? { readFile } : {});
    if (config.adminKey === undefined || keys === undefined) {
      err(`The admin key is off: set ${setting('ADMIN_KEY_FILE')} and ${setting('ADMIN_KEY_EXPIRES')} for ${PRODUCT}.`);
      return EXIT.refused;
    }
    // The expiry this process was started with, said before anything is sent (the service answers 401 for every reason).
    if (Date.now() >= Date.parse(config.adminKey.expiresAt)) {
      err(`the admin key expired on ${config.adminKey.expiresAt}: set ${setting('ADMIN_KEY_EXPIRES')} to a future time and start ${PRODUCT} again with the new value`);
      return EXIT.refused;
    }
    tls = config.tls !== undefined;
    origin = adminOrigin(config.admin, { tls });
    if (tls) {
      try {
        // The stand-in fetch of the tests, when given, takes the request as it is.
        send = fetchImpl ?? pinnedFetch(pinnedTlsOptions(config.tls.cert, config.tls.name));
      } catch (e) {
        err(`${setting('TLS_CERT_FILE')} holds no certificate the command can trust (${typeof e?.code === 'string' ? e.code : 'error'})`);
        return EXIT.refused;
      }
    }
  } catch (e) {
    err(e instanceof ConfigError ? e.message : 'cannot read the settings');
    return EXIT.refused;
  }
  const [method, path, body, { quiet5xx } = {}] = req;
  let res;
  let answer;
  try {
    // The keys of the file in its order; the next one only when the one before was refused as unauthorized (a refused
    // request changes nothing, so trying again cannot do anything twice).
    for (const key of keys) {
      res = await send(`${origin}${path}`, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      answer = await res.json().catch(() => undefined);
      if (res.status !== 401) break;
    }
  } catch (e) {
    // Over TLS the error's code says what failed (a certificate that is not the one of TLS_CERT_FILE, or not for the
    // first public host); never the certificate itself.
    const code = typeof e?.code === 'string' ? e.code : undefined;
    err(tls
      ? `${PRODUCT}'s admin listener does not answer at ${origin} over TLS checked against ${setting('TLS_CERT_FILE')} and the first host of ${setting('PUBLIC_HOSTS')}${code ? ` (${code})` : ''}.`
      : `${PRODUCT}'s admin listener does not answer at ${origin}.`);
    return EXIT.refused;
  }
  // With two replicas a command works in either: the replica that does not lead passes it on to the one that leads.
  // not_leader comes back only when it cannot: no replica leads (a takeover, or the service cannot reach its
  // database, with one replica or two), or the leader's admin listener cannot be reached from here (it listens on its
  // loopback only).
  if (res.status === 503 && answer?.error === 'not_leader') {
    err(NOT_LEADER_TEXT);
    return EXIT.refused;
  }
  // A refusal of the role (RPA Queue: no machine side; RPA Control: no work queues): the service's one sentence says so.
  if (res.status === 409 && (answer?.error === 'machines_off' || answer?.error === 'queues_off') && typeof answer.message === 'string') {
    err(answer.message);
    return EXIT.refused;
  }
  // queue create without --limit for a thing nothing feeds yet: said with the flag this command takes.
  if (res.status === 400 && answer?.error === 'limit_needed' && typeof body?.feeds === 'string') {
    err(TARGET_TEXTS.limitNeeded(body.feeds, '--limit <n>'));
    return EXIT.refused;
  }
  if (FEEDS_REFUSALS.has(answer?.error) && (path === '/v1/admin/queues' || path === '/v1/admin/feeds') && typeof answer.message === 'string') {
    err(answer.message);
    return EXIT.refused;
  }
  // items and item cancel say nothing from a 5xx body: only its status.
  const said = res.status >= 500 && quiet5xx === true ? undefined : answer;
  if (!res.ok || answer === undefined) {
    err(`${PRODUCT} refused: ${typeof said?.error === 'string' ? said.error : `HTTP ${res.status}`}${typeof said?.message === 'string' ? ` (${said.message})` : ''}`);
    return EXIT.refused;
  }
  // A replica of an older version leads (an upgrade under way): it made a key for the pools, not a read-only one.
  if (body?.readOnly === true && answer.readOnly !== true) {
    err(READ_ONLY_REFUSED_TEXT);
    return EXIT.refused;
  }
  out(parsed.json ? JSON.stringify(answer) : text(method, path, answer));
  return EXIT.ok;
}

function isMainModule() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) process.exitCode = await runAdminCli(process.argv.slice(2));
