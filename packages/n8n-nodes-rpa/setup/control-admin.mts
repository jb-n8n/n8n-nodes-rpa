// `npx n8n-nodes-rpa control …`: an admin's commands, through the admin API (the admin listener) of either service, as
// the same `control` command inside its container has them. RPA Control: enrollment tokens, the machines (list, approve,
// release, revoke), the pools (what each has now), client keys for n8n (create, list, rotate, revoke). RPA Queue, which
// holds the work queues: work queues (queue create, naming what the queue feeds and, for the first queue that feeds a
// thing, its limit on runs at once), what the queues feed with those limits (feeds list, feeds set) and client keys for
// them. Either: items in review (item resolve) and the state of the audit outbox (audit). Each service refuses what is
// the other's, in its own sentence, which is printed. A person runs them.
//
// The admin key comes from a file (--admin-key-file) or standard input (--admin-key-stdin), never from the command line:
// any argument that looks like one of RPA Control's secrets (rpa_ak_, rpa_ck_, rpa_et_, rpa_cs_, rpa_ch_) is refused
// before anything is read or sent, and the refusal never repeats it. The key goes to https, or to http on this computer
// only, with no redirect followed. While the admin key is changed its file holds two keys, one per line: the first is
// sent, and the second only when the first is refused as unauthorized. A token or client key RPA Control makes is
// printed once. A client key is printed in the form RPA Control hands it out, bound to its address
// (rpa_ck_…@host[:port]), which is the form the RPA Control credential takes: a bare key from the service is not printed.
//
// Over https the system's trusted CAs check the admin listener's certificate, and its name is the host of --admin-url.
// --ca-file names a PEM file trusted for this call instead of them (a CA, or the certificate the listener serves), and
// --tls-name the name the certificate must carry: through a port forward the URL is https://127.0.0.1:<port>, and the
// certificate names the service's public host. Both are for https only. A TLS failure is answered with its error code,
// never with the certificate.
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, createSecureContext, type SecureContext } from 'node:tls';
import { failure, readArgs, readStdinText, readTextFile, usageAnswer } from './command.mjs';
import { printable, usageError, type Outcome } from './envelope.mjs';
import { CONTROL_USAGE } from './options.mjs';

const COMMAND = 'control';
const DEFAULT_ADMIN_URL = 'http://127.0.0.1:8081';
const SECRET_ON_ARGV = /rpa_(?:ak|ck|et|cs|ch|mt|ht)_/;
const ADMIN_KEY = /^rpa_ak_[A-Za-z0-9_-]{43}$/;
const BOUND_CLIENT_KEY = /^rpa_ck_[A-Za-z0-9_-]{43}@[a-z0-9.-]+(?::[0-9]{1,5})?$/;
const KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** RPA Control's name rule (the protocol's name format, `formats.name` in its constants.json): machines, pools, queues, keys. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const NAME_RULE = '1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit';
/** A work queue item's id (the protocol's `formats.queueItemId`). */
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** What `item resolve --to` takes: what an admin may make of an item in review. */
const RESOLVE_TO = ['new', 'done', 'failed'];
/**
 * What a work queue feeds, in RPA Queue's words (images/control/src/targets.mjs FEEDS_FORMS; this package cannot import
 * it, and a test pins the two): the browser service, or one Windows pool by its name.
 */
const FEEDS_FORMS = 'browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control)';
/** The most runs at once a thing fed takes (images/control/protocol/limits.mjs QUEUE_TARGETS.maxRunsAtOnce). */
const MAX_RUNS_AT_ONCE = 10_000;
/**
 * The sentences of queue create and feeds set about what a queue feeds and its limit, and what feeds list and feeds set
 * print, as the image's own command line says them (admin-cli.mjs: feedsOf, limitOf, feedsText, text).
 */
export const FEEDS_TEXTS = Object.freeze({
  feedsMissing: `queue create needs --feeds: ${FEEDS_FORMS}`,
  feedsInvalid: `what a queue feeds is ${FEEDS_FORMS}`,
  setFeedsMissing: `feeds set needs what the queues feed: ${FEEDS_FORMS}`,
  setLimitMissing: 'feeds set needs --limit <n>: the most runs at once.',
  commands: 'The feeds commands are: control feeds list, control feeds set <browser|pool:name> --limit <n>.',
  limit: `--limit must be a whole number from 1 to ${MAX_RUNS_AT_ONCE}: the most runs at once.`,
  /** RPA Queue's limit_needed, said with this command's flag (targets.mjs TARGET_TEXTS.limitNeeded). */
  limitNeeded: (feeds: string) => `Nothing feeds ${feeds} yet, so --limit <n> must come with it: the most runs at once, a whole number from 1 to ${MAX_RUNS_AT_ONCE}.`,
  noFeeds: 'No queue feeds anything yet: npx n8n-nodes-rpa control queue create <name> --feeds browser|pool:<name> --limit <n> makes the first.',
  unchanged: (feeds: string, limit: number) => `${feeds} takes ${limit} runs at once already: nothing changed.`,
  changed: (feeds: string, limit: number, from: number) => `${feeds} takes ${limit} runs at once now (it was ${from}).`,
  lower: 'The runs in progress go on: claims hand out nothing more until fewer are in progress.',
});
/** A --feeds value: browser, or pool: and a pool name. */
const isFeeds = (text: string): boolean => text === 'browser' || (text.startsWith('pool:') && NAME.test(text.slice('pool:'.length)));
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const TIMEOUT_MS = 30_000;
const MAX_KEY_FILE_BYTES = 8192;
const MAX_CA_FILE_BYTES = 256 * 1024;
/** The largest answer read from the admin API; past it the request fails. */
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
/** A --tls-name: a DNS name (a wildcard is not a name a server has), or an IP address (checked apart, see tlsSend). */
const TLS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const FLAGS = {
  'admin-url': { type: 'string' },
  'admin-key-file': { type: 'string' },
  'admin-key-stdin': { type: 'boolean' },
  'ca-file': { type: 'string' },
  'tls-name': { type: 'string' },
  pool: { type: 'string' },
  uses: { type: 'string' },
  hours: { type: 'string' },
  name: { type: 'string' },
  pools: { type: 'string' },
  queues: { type: 'string' },
  audit: { type: 'boolean' },
  'read-only': { type: 'boolean' },
  expires: { type: 'string' },
  value: { type: 'string' },
  to: { type: 'string' },
  feeds: { type: 'string' },
  limit: { type: 'string' },
} as const;

type Json = Record<string, any>;

/** One request to the admin API, the answer's status and text; it rejects when there is none. */
type Send = (url: URL, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{ status: number; text: string }>;
/** The admin listener: its origin (for the messages) and how a request reaches it. */
interface Admin { origin: string; send: Send }

/** The default: the runtime's fetch, which trusts the system's CAs and checks the URL's host; no redirect followed. */
const fetchSend: Send = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: 'manual' });
  return { status: res.status, text: await res.text() };
};

/**
 * A request over node:https that trusts `secureContext` (the --ca-file, or the system's CAs without one) and checks the
 * certificate against `name`. A name goes as the server name; an IP address cannot be one (RFC 6066), so for one Node's
 * same check is given that address instead. Each request has its own connection, and no redirect is followed (a 3xx is
 * the answer).
 */
function tlsSend(secureContext: SecureContext | undefined, name: string): Send {
  const nameCheck = isIP(name) === 0 ? { servername: name } : { checkServerIdentity: (_host: string, peer: any) => checkServerIdentity(name, peer) };
  return (url, { method, headers, body, signal }) =>
    new Promise((resolve, reject) => {
      const sent = body === undefined ? headers : { ...headers, 'Content-Length': String(Buffer.byteLength(body)) };
      const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
      const req = httpsRequest({ agent: false, ...(secureContext ? { secureContext } : {}), ...nameCheck, host, port: Number(url.port || 443), path: `${url.pathname}${url.search}`, method, headers: sent, signal }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_ANSWER_BYTES) req.destroy(Object.assign(new Error('answer too large'), { code: 'ANSWER_TOO_LARGE' }));
          else chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
}

const failed = (command: string, code: string, message: string, fix: string): Outcome => failure(command, code, message, fix, 'person');

// The last lines of `control token list` and `control machines`, in the words of the image's command line
// (images/control/src/admin-cli.mjs tokenListText and approvalText), so the two commands print the same.

/** The last line of the token list: how many ended tokens it leaves out. */
function endedNotShownText(n: number): string {
  return n === 1
    ? '1 older token is not shown: it has ended (used up, ended or expired), so it cannot enroll a machine.'
    : `${n} older tokens are not shown: all have ended (used up, ended or expired), so none can enroll a machine.`;
}

/** The last line of the machine list: whether a newly enrolled machine waits for approval, as RPA Control has the switch. */
function approvalText(on: unknown): string {
  if (on === true) return 'New machines wait as pending until an admin approves them (RPA_CONTROL_APPROVE_NEW_MACHINES is 1).';
  if (on === false) return 'New machines are active at once, with no approval (RPA_CONTROL_APPROVE_NEW_MACHINES is 0 or not set).';
  return 'Whether new machines wait for approval is not known: this RPA Control does not say.';
}

/** A whole number from min to max, from a flag's text, or undefined. */
function whole(text: string, min: number, max: number): number | undefined {
  if (!/^[0-9]{1,6}$/.test(text)) return undefined;
  const n = Number(text);
  return n >= min && n <= max ? n : undefined;
}

/** A comma-separated list of names, or undefined when one is not a name. */
function nameList(text: string | undefined): string[] | undefined {
  if (text === undefined || text.trim() === '') return [];
  const list = text.split(',').map((s) => s.trim());
  return list.every((n) => NAME.test(n)) ? list : undefined;
}

/** --expires as RPA Control's time format (UTC with milliseconds): an RFC 3339 time, or a date (its midnight UTC). */
function expiry(text: string): string | undefined {
  const t = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text) ? `${text}T00:00:00Z` : text;
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/i.test(t)) return undefined;
  const at = new Date(t);
  if (Number.isNaN(at.getTime())) return undefined;
  // A date that rolls over (31 February) is not one.
  const [y, m, d] = t.slice(0, 10).split('-').map(Number);
  if (new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10) !== t.slice(0, 10)) return undefined;
  return at.toISOString();
}

/** The admin listener's origin, or undefined unless it is https, or http to this computer, without user or password. */
function adminOrigin(text: string): string | undefined {
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return undefined;
  }
  if (u.username || u.password) return undefined;
  if (u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname))) return u.origin;
  return undefined;
}

/**
 * The admin key from its file or standard input: one, or two on two lines while the key is changed (the order kept), or
 * the command's answer when there is none usable.
 */
async function adminKey(command: string, values: { 'admin-key-file'?: string; 'admin-key-stdin'?: boolean }): Promise<string[] | Outcome> {
  const file = values['admin-key-file'];
  const stdin = values['admin-key-stdin'] === true;
  if ((file === undefined) === !stdin) return usageError(command, 'Give the admin key with --admin-key-file <file> or --admin-key-stdin (one of the two).', CONTROL_USAGE);
  const fix = 'Give the file that holds RPA Control\'s admin key (rpa_ak_…), the one RPA_CONTROL_ADMIN_KEY_FILE names.';
  const notRead = failed(command, 'ADMIN_KEY_NOT_READ', 'The admin key could not be read.', fix);
  const text = stdin
    ? await readStdinText(MAX_KEY_FILE_BYTES, { tooLarge: notRead, unreadable: notRead })
    : readTextFile(file as string, MAX_KEY_FILE_BYTES, { notFile: notRead, tooLarge: notRead, unreadable: notRead });
  if (typeof text !== 'string') return text;
  const keys = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  if (keys.length < 1 || keys.length > 2 || !keys.every((k) => ADMIN_KEY.test(k))) {
    return failed(command, 'ADMIN_KEY_INVALID', 'That is not an admin key: one starts with rpa_ak_ and has 50 characters (while the key is changed, a file may hold two, one per line).', fix);
  }
  return keys;
}

/**
 * One request to the admin API: its status and JSON body (undefined when the body is not JSON), or why there is none.
 * With two admin keys the second is sent only when the first is refused as unauthorized (a refusal changes nothing).
 */
async function call(admin: Admin, keys: string[], method: string, path: string, body?: Json): Promise<{ status: number; json: any } | { unreachable: string }> {
  let answer: { status: number; json: any } | { unreachable: string } = { unreachable: 'no connection' };
  for (const key of keys) {
    try {
      const res = await admin.send(new URL(path, admin.origin), {
        method,
        headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = res.text;
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      answer = { status: res.status, json };
    } catch (err) {
      if ((err as Error)?.name === 'TimeoutError') return { unreachable: 'no answer in time' };
      // The error code alone (a TLS failure names what failed, such as ERR_TLS_CERT_ALTNAME_INVALID): never its message.
      const code = (err as NodeJS.ErrnoException)?.code ?? ((err as Error)?.cause as NodeJS.ErrnoException | undefined)?.code;
      return { unreachable: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? `no connection, ${code}` : 'no connection' };
    }
    if (answer.status !== 401) break;
  }
  return answer;
}

/** The command's answer to a request that did not succeed. A message of RPA Control is shown only as fixed, printable text. */
function refused(command: string, origin: string, r: { status: number; json: any } | { unreachable: string }): Outcome {
  if ('unreachable' in r) {
    const fix = origin.startsWith('https:')
      ? 'Check --admin-url: the admin listener (RPA_CONTROL_ADMIN_LISTEN), reachable from this computer. Over https, check --ca-file (the CA or the certificate the listener serves) and --tls-name (the name in its certificate, by default the host of --admin-url).'
      : 'Check --admin-url: the admin listener (RPA_CONTROL_ADMIN_LISTEN), reachable from this computer.';
    return failed(command, 'UNREACHABLE', `Could not reach RPA Control's admin API at ${origin} (${r.unreachable}).`, fix);
  }
  const code = typeof r.json?.error === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(r.json.error) ? r.json.error : undefined;
  if (!code) {
    return failed(command, 'NOT_RPA_CONTROL', `The service at ${origin} did not answer as RPA Control's admin API (HTTP ${r.status}).`, 'Check --admin-url: the admin listener of RPA Control, not a proxy that redirects.');
  }
  const said = typeof r.json?.message === 'string' ? ` ${printable(r.json.message).slice(0, 400)}` : '';
  const fix = code === 'unauthorized'
    ? 'Check the admin key: RPA Control must be configured with it (RPA_CONTROL_ADMIN_KEY_FILE), and it expires (RPA_CONTROL_ADMIN_KEY_EXPIRES).'
    : 'Correct the request as the message says.';
  return failed(command, code.toUpperCase(), `RPA Control refused (${code}).${said}`, fix);
}

/**
 * The answer to a queue create, feeds list or feeds set that did not succeed. The service's own sentence is the
 * message: RPA Queue's refusals of what the queue feeds and its limit (limit_differs, not_found). limit_needed (queue
 * create only) is said with this command's flag. Anything else (RPA Control's queues_off among them) is answered as
 * every other command's refusal.
 */
function feedsRefused(command: string, origin: string, r: { status: number; json: any } | { unreachable: string }, feeds?: string): Outcome {
  const code = 'unreachable' in r ? undefined : r.json?.error;
  const said = 'unreachable' in r || typeof r.json?.message !== 'string' ? undefined : printable(r.json.message).slice(0, 400);
  if (code === 'limit_needed' && feeds !== undefined) return failed(command, 'LIMIT_NEEDED', FEEDS_TEXTS.limitNeeded(printable(feeds)), 'Add --limit <n>: the most runs at once of what the queue feeds.');
  if (code === 'limit_differs' && said !== undefined) {
    return failed(command, 'LIMIT_DIFFERS', said, 'Leave --limit out to keep the limit that is set; npx n8n-nodes-rpa control feeds set, or the console, changes it.');
  }
  if (code === 'not_found' && said !== undefined) {
    return failed(command, 'NOT_FOUND', said, 'npx n8n-nodes-rpa control feeds list shows what the queues feed; a thing gets its limit when the first queue that feeds it is made.');
  }
  return refused(command, origin, r);
}

/** What `control` does once its input is checked. */
async function perform(command: string, admin: Admin, keys: string[], sub: string, args: string[], values: Record<string, any>): Promise<Outcome> {
  if (sub === 'token' && args[0] === 'list') {
    if (args.length !== 1) return usageError(command, 'The token commands are: control token --pool <p>, control token list, control token revoke <id>.', CONTROL_USAGE);
    const r = await call(admin, keys, 'GET', '/v1/admin/tokens');
    if ('unreachable' in r || r.status !== 200 || !Array.isArray(r.json?.tokens)) return refused(command, admin.origin, r);
    // Only the fields shown here: whatever else an answer holds is neither printed nor passed on.
    const tokens = (r.json.tokens as Json[]).map((t) => ({ id: t.id, pool: t.pool, usesLeft: t.usesLeft, createdAt: t.createdAt, expiresAt: t.expiresAt, ended: t.ended }));
    const rows = tokens.map((t) => [t.id, t.pool, `${t.usesLeft} ${t.usesLeft === 1 ? 'use' : 'uses'} left`, `expires ${t.expiresAt}`, t.ended === true ? 'ended' : 'active'].map((v) => printable(String(v))));
    const widths = [0, 1, 2, 3].map((i) => Math.max(...rows.map((row) => row[i].length), 0));
    // The ended tokens RPA Control leaves out of the list (it lists all that can still be used, then the newest ended).
    const endedNotShown = Number.isSafeInteger(r.json.endedNotShown) && r.json.endedNotShown > 0 ? (r.json.endedNotShown as number) : 0;
    const lines = rows.map((row) => row.map((v, i) => (i < 4 ? v.padEnd(widths[i]) : v)).join('  '));
    if (endedNotShown > 0) lines.push(endedNotShownText(endedNotShown));
    const text = lines.length === 0 ? 'No enrollment token has been made yet.' : lines.join('\n');
    return { env: { ok: true, command, data: { tokens, endedNotShown } }, text };
  }

  if (sub === 'token' && args[0] === 'revoke') {
    const id = args[1];
    if (args.length !== 2 || !KEY_ID.test(id)) return usageError(command, 'Give the id of one enrollment token, as control token list shows it: npx n8n-nodes-rpa control token revoke <id>.', CONTROL_USAGE);
    const r = await call(admin, keys, 'POST', `/v1/admin/tokens/${id.toLowerCase()}/revoke`);
    if ('unreachable' in r || r.status !== 200 || r.json?.ended !== true) return refused(command, admin.origin, r);
    return {
      env: { ok: true, command, data: { id: r.json.id, pool: r.json.pool, ended: true } },
      text: `Enrollment token ${printable(String(r.json.id))} for pool ${printable(String(r.json.pool))} is ended: no machine can enroll with it.`,
    };
  }

  if (sub === 'token') {
    if (!values.pool || !NAME.test(values.pool)) return usageError(command, `--pool needs a pool name: ${NAME_RULE}.`, CONTROL_USAGE);
    const body: Json = { pool: values.pool };
    if (values.uses !== undefined) {
      body.uses = whole(values.uses, 1, 500);
      if (body.uses === undefined) return usageError(command, '--uses needs a whole number from 1 to 500.', CONTROL_USAGE);
    }
    if (values.hours !== undefined) {
      body.hours = whole(values.hours, 1, 168);
      if (body.hours === undefined) return usageError(command, '--hours needs a whole number from 1 to 168.', CONTROL_USAGE);
    }
    const r = await call(admin, keys, 'POST', '/v1/admin/tokens', body);
    if ('unreachable' in r || r.status !== 201 || typeof r.json?.token !== 'string' || !/^rpa_et_[A-Za-z0-9_-]{43}$/.test(r.json.token)) return refused(command, admin.origin, r);
    const t = r.json;
    const uses = Number(t.uses);
    const text = [
      `Enrollment token for pool ${printable(String(t.pool))}: ${uses} ${uses === 1 ? 'use' : 'uses'}, valid until ${printable(String(t.expiresAt))}.`,
      'It is shown this once (RPA Control keeps only its hash). Give it to the machine that enrolls, in a file or on its standard input:',
      '',
      t.token,
    ].join('\n');
    return { env: { ok: true, command, data: { id: t.id, pool: t.pool, uses: t.uses, expiresAt: t.expiresAt, token: t.token } }, text };
  }

  if (sub === 'machines') {
    const r = await call(admin, keys, 'GET', '/v1/admin/machines');
    if ('unreachable' in r || r.status !== 200 || !Array.isArray(r.json?.machines)) return refused(command, admin.origin, r);
    const machines: Json[] = r.json.machines;
    const rows = machines.map((m) => [m.name, m.pool, m.status, m.online === true ? (m.busy === true ? 'online, busy' : 'online') : 'offline', m.lastSeen ?? 'never seen'].map((v) => printable(String(v))));
    const widths = [0, 1, 2, 3].map((i) => Math.max(...rows.map((row) => row[i].length), 0));
    const list = rows.length === 0 ? 'No machine has enrolled yet.' : rows.map((row) => row.map((v, i) => (i < 4 ? v.padEnd(widths[i]) : v)).join('  ')).join('\n');
    // null: an RPA Control that does not say whether new machines wait for approval.
    const approveNewMachines = typeof r.json.approveNewMachines === 'boolean' ? (r.json.approveNewMachines as boolean) : null;
    return { env: { ok: true, command, data: { machines, approveNewMachines } }, text: `${list}\n${approvalText(approveNewMachines)}` };
  }

  if (sub === 'pools') {
    if (args.length !== 0) return usageError(command, 'control pools takes no argument.', CONTROL_USAGE);
    const r = await call(admin, keys, 'GET', '/v1/admin/pools');
    if ('unreachable' in r || r.status !== 200 || !Array.isArray(r.json?.pools)) return refused(command, admin.origin, r);
    const count = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0);
    // Only the fields shown here: whatever else an answer holds is neither printed nor passed on.
    const pools = (r.json.pools as Json[]).map((p) => ({
      pool: String(p.pool), active: count(p.active), online: count(p.online), free: count(p.free), runsWaiting: count(p.runsWaiting),
      runsWaitingForMachine: count(p.runsWaitingForMachine), longestWaitMs: p.longestWaitMs === null || p.longestWaitMs === undefined ? null : count(p.longestWaitMs),
    }));
    // The image's command line prints the same columns (images/control/src/admin-cli.mjs poolsText).
    const rows = [['POOL', 'ACTIVE', 'ONLINE', 'FREE', 'WAITING', 'LONGEST WAIT'], ...pools.map((p) => [
      printable(p.pool), String(p.active), String(p.online), String(p.free),
      p.runsWaitingForMachine > 0 ? `${p.runsWaiting} (${p.runsWaitingForMachine} for one machine)` : String(p.runsWaiting),
      p.longestWaitMs === null ? 'none' : `${Math.floor(p.longestWaitMs / 1000)} s`,
    ])];
    const widths = [0, 1, 2, 3, 4].map((i) => Math.max(...rows.map((row) => row[i].length)));
    const text = pools.length === 0
      ? 'No pool yet: a pool exists once a machine has enrolled in it.'
      : rows.map((row) => row.map((v, i) => (i < 5 ? v.padEnd(widths[i]) : v)).join('  ')).join('\n');
    return { env: { ok: true, command, data: { pools } }, text };
  }

  if (sub === 'audit') {
    if (args.length !== 0) return usageError(command, 'control audit takes no argument.', CONTROL_USAGE);
    const r = await call(admin, keys, 'GET', '/v1/admin/audit');
    if ('unreachable' in r || r.status !== 200 || typeof r.json?.backlog !== 'number') return refused(command, admin.origin, r);
    const a = r.json;
    const text = (v: unknown) => printable(String(v));
    const count = (n: number) => `${n} ${n === 1 ? 'event' : 'events'}`;
    // Only the fields shown here: whatever else an answer holds is neither printed nor passed on.
    const data = {
      endpoint: a.endpoint ?? null, backlog: a.backlog, oldestUndeliveredAt: a.oldestUndeliveredAt ?? null, oldestUndeliveredSeconds: a.oldestUndeliveredSeconds ?? null,
      abandoned: a.abandoned, lastDeliveredAt: a.lastDeliveredAt ?? null, lastError: a.lastError ?? null, lastErrorAt: a.lastErrorAt ?? null,
    };
    const lines = [
      data.endpoint ? `Audit events are delivered to ${text(data.endpoint)}.` : 'No audit address is set (RPA_CONTROL_AUDIT_URL): events are kept in the outbox and not delivered.',
      data.backlog === 0 ? 'Backlog: none.' : `Backlog: ${count(data.backlog)} not yet delivered, the oldest from ${text(data.oldestUndeliveredAt)} (${text(data.oldestUndeliveredSeconds)} s ago).`,
      `Abandoned: ${count(Number(data.abandoned))} (not delivered within 7 days of failed delivery; kept in the outbox).`,
      `Last delivery: ${data.lastDeliveredAt ? text(data.lastDeliveredAt) : 'none yet'}.`,
      `Last delivery error: ${data.lastError ? `${text(data.lastError)} at ${text(data.lastErrorAt)}` : 'none'}.`,
    ];
    return { env: { ok: true, command, data }, text: lines.join('\n') };
  }

  if (sub === 'approve' || sub === 'release' || sub === 'revoke') {
    const name = args[0];
    if (args.length !== 1 || !NAME.test(name)) return usageError(command, `Give one machine name (${NAME_RULE}): npx n8n-nodes-rpa control ${sub} <name>.`, CONTROL_USAGE);
    const r = await call(admin, keys, 'POST', `/v1/admin/machines/${name}/${sub}`);
    if ('unreachable' in r || r.status !== 200 || typeof r.json?.status !== 'string') return refused(command, admin.origin, r);
    const after = sub === 'approve' ? '' : sub === 'revoke'
      ? ' Its connection was dropped, and RPA Control refuses it and its key from now on. To take it out of service on the machine itself, uninstall the RPA Supervisor there.'
      : ' Its connection was dropped; the machine must enroll again, with a token of the same pool.';
    return { env: { ok: true, command, data: r.json }, text: `Machine ${printable(String(r.json.name))} is ${printable(r.json.status)}.${after}` };
  }

  if (sub === 'key') {
    if (args[0] === 'list' && args.length === 1) {
      const r = await call(admin, keys, 'GET', '/v1/admin/client-keys');
      if ('unreachable' in r || r.status !== 200 || !Array.isArray(r.json?.clientKeys)) return refused(command, admin.origin, r);
      // Only the fields shown here: whatever else an answer holds is neither printed nor passed on.
      const valueOf = (v: Json) => ({ id: v.id, createdAt: v.createdAt, expiresAt: v.expiresAt ?? null, expired: v.expired === true, connections: Number(v.connections ?? 0) });
      const clientKeys = (r.json.clientKeys as Json[]).map((k) => ({
        id: k.id, name: k.name, pools: k.pools, queues: k.queues, ...(k.audit === true ? { audit: true } : {}), ...(k.readOnly === true ? { readOnly: true } : {}),
        createdAt: k.createdAt, expiresAt: k.expiresAt, revokedAt: k.revokedAt,
        ...(Array.isArray(k.values) ? { values: (k.values as Json[]).map(valueOf) } : {}),
      }));
      const rows = clientKeys.map((k) => [
        k.id, k.name, k.audit ? 'audit events only' : `pools ${(k.pools ?? []).join(',') || '-'}`, k.audit ? '' : k.readOnly ? 'read-only' : `queues ${(k.queues ?? []).join(',') || '-'}`,
        k.revokedAt ? `revoked ${k.revokedAt}` : k.values?.length && k.values.every((v) => v.expired) ? `expired ${k.expiresAt}` : k.expiresAt ? `expires ${k.expiresAt}` : 'active',
      ].map((v) => printable(String(v))));
      const widths = [0, 1, 2, 3].map((i) => Math.max(...rows.map((row) => row[i].length), 0));
      // A key with two values (a rotation under way): the old and the new value, each with its open connections.
      const valueLine = (v: ReturnType<typeof valueOf>, which: string) => {
        const state = v.expired ? `expired ${v.expiresAt}` : v.expiresAt ? `expires ${v.expiresAt}` : 'no expiry';
        return printable(`  ${which} value ${v.id}  made ${v.createdAt}  ${state}  ${v.connections} open ${v.connections === 1 ? 'connection' : 'connections'}`);
      };
      const lines = rows.map((row, n) => {
        const k = clientKeys[n];
        const line = row.map((v, i) => (i < 4 ? v.padEnd(widths[i]) : v)).join('  ');
        return k.values?.length === 2 && !k.revokedAt ? [line, valueLine(k.values[0], 'old'), valueLine(k.values[1], 'new')].join('\n') : line;
      });
      const text = rows.length === 0 ? 'No client key has been made yet.' : lines.join('\n');
      return { env: { ok: true, command, data: { clientKeys } }, text };
    }
    if (args[0] === 'rotate') {
      const id = args[1];
      if (args.length !== 2 || !KEY_ID.test(id)) return usageError(command, 'Give the id of one client key, as control key list shows it: npx n8n-nodes-rpa control key rotate <id>.', CONTROL_USAGE);
      const body: Json = {};
      if (values.expires !== undefined) {
        body.expiresAt = expiry(values.expires);
        if (!body.expiresAt) return usageError(command, '--expires needs an RFC 3339 time (2027-06-30T00:00:00Z) or a date (2027-06-30).', CONTROL_USAGE);
      }
      const r = await call(admin, keys, 'POST', `/v1/admin/client-keys/${id.toLowerCase()}/rotate`, body);
      if ('unreachable' in r || r.status !== 201) return refused(command, admin.origin, r);
      const clientKey = r.json?.clientKey;
      if (typeof clientKey !== 'string' || !BOUND_CLIENT_KEY.test(clientKey) || typeof r.json?.oldValue?.id !== 'string' || typeof r.json?.value?.id !== 'string') {
        return failed(command, 'KEY_NOT_BOUND', 'RPA Control did not hand out the new value with its address (rpa_ck_…@host), so it is not shown: the RPA Control credential takes only that form.', 'Upgrade RPA Control to the version of this command; then end the value made now (control key list shows it) and rotate again.');
      }
      const k = r.json;
      const value = { id: String(k.value.id), expiresAt: k.value.expiresAt ?? null };
      const oldValue = { id: String(k.oldValue.id) };
      const text = [
        `New value of client key "${printable(String(k.name))}" (${printable(String(k.id))}), ${value.expiresAt ? `valid until ${printable(String(value.expiresAt))}` : 'with no expiry'}.`,
        'It is shown this once (RPA Control keeps only its hash). Paste it as the Client Key of the RPA Control credential in n8n:',
        '',
        clientKey,
        '',
        'Both values work until you end the old one. Once n8n uses the new value (control key list shows 0 open connections for the old one), end the old one:',
        `  npx n8n-nodes-rpa control key revoke ${printable(String(k.id))} --value ${printable(oldValue.id)}`,
      ].join('\n');
      return { env: { ok: true, command, data: { id: k.id, name: k.name, value, oldValue, clientKey } }, text };
    }
    if (args[0] === 'revoke' && values.value !== undefined) {
      const id = args[1];
      const valueId = String(values.value);
      if (args.length !== 2 || !KEY_ID.test(id) || !KEY_ID.test(valueId)) {
        return usageError(command, 'Give the id of the client key and of one of its values, as control key rotate and control key list show them: npx n8n-nodes-rpa control key revoke <id> --value <value id>.', CONTROL_USAGE);
      }
      const r = await call(admin, keys, 'POST', `/v1/admin/client-keys/${id.toLowerCase()}/values/${valueId.toLowerCase()}/revoke`);
      if ('unreachable' in r || r.status !== 200 || typeof r.json?.value?.revokedAt !== 'string') return refused(command, admin.origin, r);
      const k = r.json;
      return {
        env: { ok: true, command, data: { id: k.id, name: k.name, value: { id: k.value.id, revokedAt: k.value.revokedAt } } },
        text: `Value ${printable(String(k.value.id))} of client key ${printable(String(k.name))} (${printable(String(k.id))}) is revoked since ${printable(k.value.revokedAt)}. Workers that use it are refused from now on and the connections it opened were ended; the key works with its other value.`,
      };
    }
    if (args[0] === 'revoke') {
      const id = args[1];
      if (args.length !== 2 || !KEY_ID.test(id)) return usageError(command, 'Give the id of one client key, as control key list shows it: npx n8n-nodes-rpa control key revoke <id>.', CONTROL_USAGE);
      const r = await call(admin, keys, 'POST', `/v1/admin/client-keys/${id.toLowerCase()}/revoke`);
      if ('unreachable' in r || r.status !== 200 || typeof r.json?.revokedAt !== 'string') return refused(command, admin.origin, r);
      const k = r.json;
      return {
        env: { ok: true, command, data: { id: k.id, name: k.name, revokedAt: k.revokedAt } },
        text: `Client key ${printable(String(k.name))} (${printable(String(k.id))}) is revoked since ${printable(k.revokedAt)}. Workers that use it are refused from now on, and its connections on the replica that answered were ended.`,
      };
    }
    if (args[0] !== 'create' || args.length !== 1) return usageError(command, 'The key commands are: control key create [--pools <p,…>] [--queues <q,…>] (or --audit, or --read-only --pools <p,…>), control key list, control key rotate <id>, control key revoke <id> [--value <value id>].', CONTROL_USAGE);
    const pools = nameList(values.pools);
    const queues = nameList(values.queues);
    const audit = values.audit === true;
    const readOnly = values['read-only'] === true;
    if (!pools || !queues) return usageError(command, `--pools and --queues take names separated by commas, each ${NAME_RULE}.`, CONTROL_USAGE);
    if (audit && readOnly) return usageError(command, 'control key create takes --audit or --read-only, not both: a key is an audit key or a read-only key.', CONTROL_USAGE);
    if (audit && pools.length + queues.length > 0) return usageError(command, 'control key create --audit takes no --pools or --queues: an audit key only posts audit events.', CONTROL_USAGE);
    if (readOnly && (pools.length === 0 || queues.length > 0)) return usageError(command, 'control key create --read-only needs --pools and takes no --queues: a read-only key reads the machines and capacity of pools only.', CONTROL_USAGE);
    if (!audit && pools.length + queues.length === 0) return usageError(command, 'Give --pools, --queues or both: a client key reaches at least one pool or queue (or --audit for an audit key).', CONTROL_USAGE);
    const name = values.name ?? (audit ? 'n8n-audit' : readOnly ? 'read-only' : 'n8n');
    if (!NAME.test(name)) return usageError(command, `--name needs ${NAME_RULE}.`, CONTROL_USAGE);
    const body: Json = { name, pools, queues, ...(audit ? { audit: true } : {}), ...(readOnly ? { readOnly: true } : {}) };
    if (values.expires !== undefined) {
      body.expiresAt = expiry(values.expires);
      if (!body.expiresAt) return usageError(command, '--expires needs an RFC 3339 time (2027-06-30T00:00:00Z) or a date (2027-06-30).', CONTROL_USAGE);
    }
    const r = await call(admin, keys, 'POST', '/v1/admin/client-keys', body);
    if ('unreachable' in r || r.status !== 201) return refused(command, admin.origin, r);
    const clientKey = r.json?.clientKey;
    if (typeof clientKey !== 'string' || !BOUND_CLIENT_KEY.test(clientKey)) {
      return failed(command, 'KEY_NOT_BOUND', 'RPA Control did not hand out the client key with its address (rpa_ck_…@host), so it is not shown: the RPA Control credential takes only that form.', 'Upgrade RPA Control to the version of this command, then make the key again (the one made now is unused: an admin can revoke it).');
    }
    const k = r.json;
    if (audit) {
      const text = [
        `Audit key "${printable(String(k.name))}"${k.expiresAt ? `, valid until ${printable(String(k.expiresAt))}` : ''}: it posts the RPA node's audit events to RPA Control and nothing else.`,
        "It is shown this once (RPA Control keeps only its hash). Save it, as it is, in the file the instance policy's audit.clientKeyFile names, readable by n8n only:",
        '',
        clientKey,
      ].join('\n');
      return { env: { ok: true, command, data: { id: k.id, name: k.name, pools: [], queues: [], audit: true, expiresAt: k.expiresAt, clientKey } }, text };
    }
    if (readOnly) {
      // A replica of an older version leads (an upgrade under way): it made a key for the pools, not a read-only one.
      if (k.readOnly !== true) {
        return failed(command, 'KEY_NOT_READ_ONLY', 'RPA Control made a client key that is not read-only, so it is not shown: the replica that leads runs an older version.', 'Revoke the key it made (control key list shows it), and make the read-only key again once every replica of RPA Control runs this version.');
      }
      const text = [
        `Read-only key "${printable(String(k.name))}" for pools ${pools.join(', ')}${k.expiresAt ? `, valid until ${printable(String(k.expiresAt))}` : ''}: it reads the machines and capacity of those pools (GET /v1/machines, GET /v1/pools) and nothing else.`,
        'It is shown this once (RPA Control keeps only its hash). Give it to the tool that reads them: the tool sends the part before the @ as a bearer token to the address after it.',
        '',
        clientKey,
      ].join('\n');
      return { env: { ok: true, command, data: { id: k.id, name: k.name, pools: k.pools, queues: [], readOnly: true, expiresAt: k.expiresAt, clientKey } }, text };
    }
    // A key with queues and no pools comes from RPA Queue: RPA Control makes no key for queues (queues_off).
    const where = pools.length === 0
      ? 'It is shown this once (RPA Queue keeps only its hash). Paste it as the Client Key of the RPA Queue credential in n8n, or save it as the file --queue-key-file names for npx n8n-nodes-rpa setup --queue:'
      : 'It is shown this once (RPA Control keeps only its hash). Paste it as the Client Key of the RPA Control credential in n8n, or save it as the key file of npx n8n-nodes-rpa setup --control:';
    const text = [
      `Client key "${printable(String(k.name))}" for pools ${pools.join(', ') || 'none'} and queues ${queues.join(', ') || 'none'}${k.expiresAt ? `, valid until ${printable(String(k.expiresAt))}` : ''}.`,
      where,
      '',
      clientKey,
    ].join('\n');
    return { env: { ok: true, command, data: { id: k.id, name: k.name, pools: k.pools, queues: k.queues, expiresAt: k.expiresAt, clientKey } }, text };
  }

  if (sub === 'queue') {
    const name = args[1];
    if (args[0] !== 'create' || args.length !== 2 || !NAME.test(name)) {
      return usageError(command, `Give the name of one work queue (${NAME_RULE}): npx n8n-nodes-rpa control queue create <name> --feeds browser|pool:<name> [--limit <n>].`, CONTROL_USAGE);
    }
    const feeds: string | undefined = values.feeds;
    if (feeds === undefined) return usageError(command, `${FEEDS_TEXTS.feedsMissing}.`, CONTROL_USAGE);
    if (!isFeeds(feeds)) return usageError(command, `${FEEDS_TEXTS.feedsInvalid}.`, CONTROL_USAGE);
    const body: Json = { name, feeds };
    if (values.limit !== undefined) {
      body.limit = whole(values.limit, 1, MAX_RUNS_AT_ONCE);
      if (body.limit === undefined) return usageError(command, FEEDS_TEXTS.limit, CONTROL_USAGE);
    }
    const r = await call(admin, keys, 'POST', '/v1/admin/queues', body);
    if ('unreachable' in r || r.status !== 201 || typeof r.json?.name !== 'string') return feedsRefused(command, admin.origin, r, feeds);
    const made = printable(String(r.json.name));
    const fed = typeof r.json.feeds === 'string' && Number.isSafeInteger(r.json.limit)
      ? `; it feeds ${printable(r.json.feeds)}, which takes ${r.json.limit} runs at once`
      : '';
    return {
      env: { ok: true, command, data: { name: r.json.name, createdAt: r.json.createdAt ?? null, feeds: r.json.feeds ?? null, limit: r.json.limit ?? null } },
      text: `Work queue ${made} is made${fed}. A client key reaches it once it names it: npx n8n-nodes-rpa control key create --queues ${made}.`,
    };
  }

  if (sub === 'feeds' && args[0] === 'list' && args.length === 1) {
    const r = await call(admin, keys, 'GET', '/v1/admin/feeds');
    if ('unreachable' in r || r.status !== 200 || !Array.isArray(r.json?.feeds)) return feedsRefused(command, admin.origin, r);
    const count = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0);
    const countOrNull = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null);
    // Only the fields shown here: whatever else an answer holds (who set a limit, and when) is neither printed nor passed on.
    // mayRunNow: how many runs the thing fed may have now. machinesOnline: for a Windows pool whose machines RPA Queue
    // follows. stateText: RPA Queue's sentence for a pool it does not follow or cannot follow at the moment. An RPA Queue
    // that reports none of them: null, a dash in the table, and no sentence.
    const feeds = (r.json.feeds as Json[]).map((f) => ({
      feeds: String(f.feeds), limit: count(f.limit), inProgress: count(f.inProgress), ready: count(f.ready),
      queues: Array.isArray(f.queues) ? (f.queues as unknown[]).map(String) : [],
      mayRunNow: countOrNull(f.mayRunNow), machinesOnline: countOrNull(f.machinesOnline),
      ...(typeof f.stateText === 'string' ? { stateText: printable(f.stateText).slice(0, 400) } : {}),
    }));
    const dash = (v: number | null) => (v === null ? '-' : String(v));
    // The image's command line prints the same columns and the same state lines (images/control/src/admin-cli.mjs feedsText).
    const rows = [['FEEDS', 'RUNS AT ONCE', 'IN PROGRESS', 'READY', 'QUEUES', 'MAY RUN NOW', 'MACHINES ONLINE'], ...feeds.map((f) => [
      printable(f.feeds), String(f.limit), String(f.inProgress), String(f.ready), printable(f.queues.join(',')) || '-', dash(f.mayRunNow), dash(f.machinesOnline),
    ])];
    const last = rows[0].length - 1;
    const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
    const table = rows.map((row) => row.map((v, i) => (i < last ? v.padEnd(widths[i]) : v)).join('  '));
    const states = feeds.flatMap((f) => (f.stateText === undefined ? [] : [`${printable(f.feeds)}: ${f.stateText}`]));
    const text = feeds.length === 0 ? FEEDS_TEXTS.noFeeds : [...table, ...(states.length > 0 ? ['', ...states] : [])].join('\n');
    return { env: { ok: true, command, data: { feeds } }, text };
  }

  if (sub === 'feeds' && args[0] === 'set') {
    if (args.length === 1) return usageError(command, `${FEEDS_TEXTS.setFeedsMissing}.`, CONTROL_USAGE);
    const feeds = args[1];
    if (args.length !== 2) return usageError(command, FEEDS_TEXTS.commands, CONTROL_USAGE);
    if (!isFeeds(feeds)) return usageError(command, `${FEEDS_TEXTS.feedsInvalid}.`, CONTROL_USAGE);
    if (values.limit === undefined) return usageError(command, FEEDS_TEXTS.setLimitMissing, CONTROL_USAGE);
    const limit = whole(values.limit, 1, MAX_RUNS_AT_ONCE);
    if (limit === undefined) return usageError(command, FEEDS_TEXTS.limit, CONTROL_USAGE);
    const r = await call(admin, keys, 'POST', '/v1/admin/feeds', { feeds, limit });
    const s = 'unreachable' in r || r.status !== 200 ? undefined : r.json;
    if (typeof s?.feeds !== 'string' || !Number.isSafeInteger(s.limit) || !Number.isSafeInteger(s.from) || typeof s.changed !== 'boolean') {
      return feedsRefused(command, admin.origin, r);
    }
    const set = { feeds: s.feeds as string, limit: s.limit as number, from: s.from as number, changed: s.changed as boolean };
    const name = printable(set.feeds);
    // A lower limit stops no run: the image's command line says so (admin-cli.mjs text).
    const text = !set.changed
      ? FEEDS_TEXTS.unchanged(name, set.limit)
      : `${FEEDS_TEXTS.changed(name, set.limit, set.from)}${set.limit < set.from ? ` ${FEEDS_TEXTS.lower}` : ''}`;
    return { env: { ok: true, command, data: set }, text };
  }

  if (sub === 'feeds') return usageError(command, FEEDS_TEXTS.commands, CONTROL_USAGE);

  if (sub === 'item') {
    const id = args[1];
    if (args[0] !== 'resolve' || args.length !== 2 || !ITEM_ID.test(id)) {
      return usageError(command, 'Give the id of one item in review, as the review mail and List Review Items show it: npx n8n-nodes-rpa control item resolve <id> --to new|done|failed.', CONTROL_USAGE);
    }
    const to = values.to;
    if (!RESOLVE_TO.includes(to)) return usageError(command, '--to needs new, done or failed: new runs the item again (a write that went out may be made twice), done and failed end it.', CONTROL_USAGE);
    const r = await call(admin, keys, 'POST', `/v1/admin/items/${id}/resolve`, { to });
    if ('unreachable' in r || r.status !== 200 || typeof r.json?.status !== 'string') return refused(command, admin.origin, r);
    // Only the fields shown here: whatever else an answer holds (its error text) is neither printed nor passed on.
    const item = { id: r.json.id, ...(typeof r.json.reference === 'string' ? { reference: r.json.reference } : {}), queue: r.json.queue, status: r.json.status, attempts: r.json.attempts };
    const what = item.status === 'new' ? 'it is claimed again, as its next attempt' : `it is ${printable(item.status)} and is not run again`;
    return {
      env: { ok: true, command, data: item },
      text: `Item ${printable(String(item.id))}${item.reference !== undefined ? ` (reference ${printable(item.reference)})` : ''} of queue ${printable(String(item.queue))} is decided: ${what}.`,
    };
  }

  return usageError(command, 'Unknown control command: token, token list, token revoke, machines, pools, approve, release, revoke, key create, key list, key rotate, key revoke, queue create, feeds list, feeds set, item resolve or audit.', CONTROL_USAGE);
}

/** `control` with its arguments (after `control`). */
export async function controlCommand(argv: string[]): Promise<Outcome> {
  // Before anything is parsed: a secret typed on the command line is refused, and never repeated.
  if (argv.some((a) => SECRET_ON_ARGV.test(a))) {
    return usageError(COMMAND, 'A key or token on the command line is refused: it stays in the shell history and the process list. Give the admin key with --admin-key-file or --admin-key-stdin.', CONTROL_USAGE);
  }
  const read = readArgs(COMMAND, argv, CONTROL_USAGE, FLAGS);
  if ('env' in read) return read;
  const { values, positionals } = read;
  const [sub, ...args] = positionals;
  const command = sub === 'key' || sub === 'queue' || sub === 'feeds' || sub === 'item' || (sub === 'token' && (args[0] === 'list' || args[0] === 'revoke')) ? `${COMMAND} ${sub} ${args[0] ?? ''}`.trim() : sub ? `${COMMAND} ${sub}` : COMMAND;
  // `help` alone asks for the usage as well, as it does in the image's own command line.
  if (values.help || (sub === 'help' && args.length === 0)) return usageAnswer(COMMAND, CONTROL_USAGE);
  if (!sub) return usageError(COMMAND, 'Say which control command: token, token list, token revoke, machines, pools, approve, release, revoke, key create, key list, key rotate, key revoke, queue create, feeds list, feeds set, item resolve or audit.', CONTROL_USAGE);
  const origin = adminOrigin(values['admin-url'] ?? DEFAULT_ADMIN_URL);
  if (!origin) return usageError(command, '--admin-url must be https://…, or http:// to this computer (localhost, 127.0.0.1), without a user name or password: the admin key is sent to it.', CONTROL_USAGE);
  const send = adminSend(command, origin, values);
  if (typeof send !== 'function') return send;
  const keys = await adminKey(command, values);
  if (!Array.isArray(keys)) return keys;
  return perform(command, { origin, send }, keys, sub, args, values);
}

/** How a request reaches the admin listener: the runtime's fetch, or over https with --ca-file and --tls-name. */
function adminSend(command: string, origin: string, values: { 'ca-file'?: string; 'tls-name'?: string }): Send | Outcome {
  const caFile = values['ca-file'];
  const tlsName = values['tls-name'];
  if (caFile === undefined && tlsName === undefined) return fetchSend;
  if (!origin.startsWith('https:')) return usageError(command, '--ca-file and --tls-name are for an https:// --admin-url: the admin listener serves TLS.', CONTROL_USAGE);
  const name = (tlsName ?? new URL(origin).hostname).replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (isIP(name) === 0 && !TLS_NAME.test(name)) return usageError(command, '--tls-name needs the host name the certificate names (such as rpa.example.com), or an IP address.', CONTROL_USAGE);
  if (caFile === undefined) return tlsSend(undefined, name);
  const fix = 'Give a PEM file with the CA or the certificate the admin listener serves (for RPA Control, the file RPA_CONTROL_TLS_CERT_FILE names, or its CA). It holds no private key.';
  const notRead = failed(command, 'CA_FILE_NOT_READ', 'The --ca-file could not be read.', fix);
  const text = readTextFile(caFile, MAX_CA_FILE_BYTES, { notFile: notRead, tooLarge: notRead, unreadable: notRead });
  if (typeof text !== 'string') return text;
  // A private key in the file is refused, and never repeated: the file is for what the client trusts.
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) return failed(command, 'CA_FILE_INVALID', 'The --ca-file holds a private key: it must hold certificates only.', fix);
  if (!text.includes('-----BEGIN CERTIFICATE-----')) return failed(command, 'CA_FILE_INVALID', 'The --ca-file holds no PEM certificate.', fix);
  try {
    // allowPartialTrustChain: the listener's own certificate may be the one trusted, with no CA above it.
    return tlsSend(createSecureContext({ ca: text, allowPartialTrustChain: true }), name);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return failed(command, 'CA_FILE_INVALID', `The --ca-file holds no certificate that can be trusted${typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? ` (${code})` : ''}.`, fix);
  }
}
