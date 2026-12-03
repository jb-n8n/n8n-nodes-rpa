// The admin command line inside the RPA Control image: `entrypoint.sh control <command>`, for example
// `docker compose exec control /opt/rpa-control/entrypoint.sh control token --pool finance`. It runs next to the
// service, so it reaches the admin listener on the container's own loopback (RPA_CONTROL_ADMIN_LISTEN, default
// 127.0.0.1:8081) and reads the admin key from RPA_CONTROL_ADMIN_KEY_FILE, the service's own settings: nothing secret
// is typed, and a key or token on the command line is refused. A token or client key is printed once, on stdout.
//   token --pool <pool> [--uses <1-500>] [--hours <1-168>]
//   machines
//   approve | release | revoke <machine name>
//   key create --pools <a,b> [--queues <a,b>] [--name <name>] [--expires <RFC 3339 time>]
//   key list
//   key revoke <id>
// --json prints RPA Control's answer as it came. Exit codes: 0 done, 1 refused or unreachable, 2 usage.
import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { adminKeyText, ConfigError, loadConfig } from './config.mjs';

export const USAGE = `usage: entrypoint.sh control <command> [--json]
  token --pool <pool> [--uses <1-500>] [--hours <1-168>]   make an enrollment token (shown once)
  machines                                                 list the machines
  approve | release | revoke <machine name>                change a machine's status
  key create --pools <a,b> [--queues <a,b>] [--name <name>] [--expires <time>]
                                                           make a client key for n8n (shown once)
  key list                                                 list the client keys (id, name, scope, state; never a key)
  key revoke <id>                                          turn a client key off at once and end its connections
The admin key is read from RPA_CONTROL_ADMIN_KEY_FILE; the admin listener from RPA_CONTROL_ADMIN_LISTEN.`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_LIKE = /rpa_(?:ak|ck|et|cs|ch)_/;
const FLAGS = new Set(['--pool', '--uses', '--hours', '--pools', '--queues', '--name', '--expires']);
const TIMEOUT_MS = 30_000;

class UsageError extends Error {}

/** The admin listener's URL as seen from inside the container: a wildcard address is reached on the loopback. */
export function adminOrigin({ host, port }) {
  const h = host === undefined || host === '' || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return `http://${isIP(h) === 6 ? `[${h}]` : h}:${port}`;
}

function parse(argv) {
  if (argv.some((a) => SECRET_LIKE.test(a))) throw new UsageError('A key or token on the command line is refused: the admin key is read from RPA_CONTROL_ADMIN_KEY_FILE.');
  const words = [];
  const flags = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (FLAGS.has(a)) {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      flags[a.slice(2)] = argv[++i];
    } else if (a.startsWith('-')) throw new UsageError(`unknown option ${a.slice(0, 40)}`);
    else words.push(a);
  }
  return { words, flags, json };
}

const list = (text) => (text ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
const whole = (text, name) => {
  if (text === undefined) return undefined;
  if (!/^[0-9]{1,4}$/.test(text)) throw new UsageError(`--${name} must be a whole number`);
  return Number(text);
};

/** The request a command makes: [method, path, body]. */
function request({ words, flags }) {
  const [command, ...rest] = words;
  if (command === 'token' && rest.length === 0) {
    if (!flags.pool) throw new UsageError('token needs --pool');
    const body = { pool: flags.pool };
    const uses = whole(flags.uses, 'uses');
    const hours = whole(flags.hours, 'hours');
    if (uses !== undefined) body.uses = uses;
    if (hours !== undefined) body.hours = hours;
    return ['POST', '/v1/admin/tokens', body];
  }
  if (command === 'machines' && rest.length === 0) return ['GET', '/v1/admin/machines'];
  if (['approve', 'release', 'revoke'].includes(command) && rest.length === 1) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(rest[0])) throw new UsageError('a machine name is 1 to 64 of A-Z a-z 0-9 . _ -');
    return ['POST', `/v1/admin/machines/${rest[0]}/${command}`];
  }
  if (command === 'key' && rest.length === 1 && rest[0] === 'create') {
    const pools = list(flags.pools);
    if (pools.length === 0) throw new UsageError('key create needs --pools');
    const body = { name: flags.name ?? 'n8n', pools, queues: list(flags.queues) };
    if (flags.expires !== undefined) body.expiresAt = flags.expires;
    return ['POST', '/v1/admin/client-keys', body];
  }
  if (command === 'key' && rest.length === 1 && rest[0] === 'list') return ['GET', '/v1/admin/client-keys'];
  if (command === 'key' && rest.length === 2 && rest[0] === 'revoke') {
    if (!UUID.test(rest[1])) throw new UsageError('a client key id is a UUID, as `key list` shows it');
    return ['POST', `/v1/admin/client-keys/${rest[1].toLowerCase()}/revoke`];
  }
  throw new UsageError(USAGE);
}

/** What a successful answer prints. A token or client key appears once. */
function text(method, path, json) {
  if (path === '/v1/admin/tokens') {
    return `Enrollment token for pool ${json.pool}: ${json.uses} ${json.uses === 1 ? 'use' : 'uses'}, valid until ${json.expiresAt}. Shown this once:\n${json.token}`;
  }
  if (method === 'GET' && path === '/v1/admin/client-keys') {
    if (json.clientKeys.length === 0) return 'No client key has been made yet.';
    return json.clientKeys
      .map((k) => [k.id, k.name, `pools ${k.pools.join(',') || '-'}`, `queues ${k.queues.join(',') || '-'}`, k.revokedAt ? `revoked ${k.revokedAt}` : k.expiresAt ? `expires ${k.expiresAt}` : 'active'].join('  '))
      .join('\n');
  }
  if (path.endsWith('/revoke') && path.startsWith('/v1/admin/client-keys/')) return `Client key ${json.name} (${json.id}) is revoked since ${json.revokedAt}; its connections here were ended.`;
  if (path === '/v1/admin/client-keys') {
    return `Client key ${json.name} for pools ${json.pools.join(', ')}. Shown this once; paste it into the RPA Control credential in n8n:\n${json.clientKey}`;
  }
  if (path === '/v1/admin/machines') {
    if (json.machines.length === 0) return 'No machine has enrolled yet.';
    return json.machines
      .map((m) => [m.name, m.pool, m.status, m.online ? (m.busy ? 'online, busy' : 'online') : 'offline', m.lastSeen ?? 'never seen'].join('  '))
      .join('\n');
  }
  return `${json.name}: ${json.status}`;
}

/**
 * Runs one command. Resolves to the exit code; writes the answer to `out` and problems to `err`.
 * @param {string[]} argv the words after `control`
 * @param {{ env?: Record<string, string | undefined>, readFile?: (path: string) => string, out?: (s: string) => void,
 *   err?: (s: string) => void, fetchImpl?: typeof fetch }} [options]
 */
export async function runAdminCli(argv, { env = process.env, readFile, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`), fetchImpl = fetch } = {}) {
  let parsed;
  let req;
  try {
    parsed = parse(argv);
    req = request(parsed);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(e.message);
    return 2;
  }
  let origin;
  let key;
  try {
    const config = loadConfig(env, readFile ? { readFile } : {});
    key = adminKeyText(env, readFile ? { readFile } : {});
    if (config.adminKey === undefined || key === undefined) {
      err('The admin key is off: set RPA_CONTROL_ADMIN_KEY_FILE and RPA_CONTROL_ADMIN_KEY_EXPIRES for RPA Control.');
      return 1;
    }
    origin = adminOrigin(config.admin);
  } catch (e) {
    err(e instanceof ConfigError ? e.message : 'cannot read the settings');
    return 1;
  }
  const [method, path, body] = req;
  let res;
  let answer;
  try {
    res = await fetchImpl(`${origin}${path}`, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    answer = await res.json().catch(() => undefined);
  } catch {
    err(`RPA Control's admin listener does not answer at ${origin}.`);
    return 1;
  }
  if (!res.ok || answer === undefined) {
    err(`RPA Control refused: ${typeof answer?.error === 'string' ? answer.error : `HTTP ${res.status}`}${typeof answer?.message === 'string' ? ` (${answer.message})` : ''}`);
    return 1;
  }
  out(parsed.json ? JSON.stringify(answer) : text(method, path, answer));
  return 0;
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
