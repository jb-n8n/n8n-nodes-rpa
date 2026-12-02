// RPA Control's settings: RPA_CONTROL_* environment variables, read once at start.
//
// Secrets come only from files (a *_FILE setting holds the path; a Kubernetes or Docker secret mounts the file). A
// secret in the environment is refused, so it cannot leak through a process listing, a crash dump of the
// environment, `docker inspect` or a support bundle: any RPA_CONTROL_ name that ends like a secret (_KEY, _TOKEN,
// _PASSWORD, _SECRET) without _FILE, a database URL that holds a password, and PGPASSWORD (the database driver would
// read it on its own). Error messages name the setting and, for a file, the error code: never its path or content.
//
// An RPA_CONTROL_ name this version does not know is a warning, not a refusal, so the previous release still starts
// with the next release's settings during a rollback. Kubernetes injects RPA_CONTROL_SERVICE_HOST and the like for a
// Service named rpa-control; those are ignored, and no setting here has a name of that form.
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { inspect } from 'node:util';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
    this.code = 'config';
  }
}

/** Every setting this version reads, with what it means. Defaults are in loadConfig. */
export const SETTINGS = Object.freeze({
  RPA_CONTROL_PUBLIC_HOSTS:
    'required: the host names machines dial, comma-separated, lowercase, with :port only when it is not 443 (the audience their signed texts must name)',
  RPA_CONTROL_DATABASE_URL_FILE: 'a file holding the postgres:// URL of the runtime role (password included); or RPA_CONTROL_DATABASE_URL',
  RPA_CONTROL_DATABASE_URL: 'the postgres:// URL without a password; the password comes from RPA_CONTROL_DATABASE_PASSWORD_FILE',
  RPA_CONTROL_DATABASE_PASSWORD_FILE: "a file holding the database password, for a URL that has none",
  RPA_CONTROL_DATABASE_POOL_MAX: 'database connections at most (1 to 100, default 10)',
  RPA_CONTROL_ALLOW_NEWER_SCHEMA: '1 to start on a database migrated by the next release (a rollback by one release); default 0',
  RPA_CONTROL_SERVICE_LISTEN: '[host:]port of the service listener (machines and workers); default 8080 on every address',
  RPA_CONTROL_ADMIN_LISTEN: '[host:]port of the admin listener (console, admin API, metrics); default 8081 on every address',
  RPA_CONTROL_TRUSTED_PROXIES:
    'addresses or CIDR ranges of the proxies whose X-Forwarded-For the per-address limits believe; default none (the connection address counts)',
  RPA_CONTROL_REQUIRE_POLICY: '1 to refuse a worker that sends no policy hash (X-RPA-Policy-Hash); default 0',
});

/**
 * The environment variables Kubernetes injects for a Service in the namespace ({NAME}_SERVICE_HOST, {NAME}_SERVICE_PORT,
 * {NAME}_SERVICE_PORT_{PORT NAME}, {NAME}_PORT, {NAME}_PORT_{N}_{PROTO} and its _PROTO, _PORT, _ADDR).
 */
export const KUBERNETES_SERVICE_LINK =
  /^RPA_CONTROL_(?:[A-Z0-9_]+_)?(?:SERVICE_HOST|SERVICE_PORT(?:_[A-Z0-9_]+)?|PORT(?:_\d+_(?:TCP|UDP|SCTP)(?:_(?:PROTO|PORT|ADDR))?)?)$/;

/** A name that holds a secret by its look: these must come from a file. */
const SECRET_NAME = /_(?:KEY|TOKEN|PASSWORD|PASSWD|SECRET|CREDENTIALS?)$/;

const MAX_PUBLIC_HOSTS = 32;
const DEFAULT_SERVICE_PORT = 8080;
const DEFAULT_ADMIN_PORT = 8081;
/** A secret file is a few hundred bytes; anything far larger is the wrong file. */
const MAX_SECRET_FILE_BYTES = 8192;

const value = (env, name) => {
  const v = env[name];
  return typeof v === 'string' ? v.trim() : '';
};

/** One public host name as the audience line writes it, or undefined when it is not one. */
function publicHost(raw) {
  const text = raw.toLowerCase();
  if (text.length < 1 || text.length > 253 || !/^[a-z0-9.:-]+$/.test(text)) return undefined;
  const m = /^([^:]+)(?::([1-9][0-9]{0,4}))?$/.exec(text);
  if (!m) return undefined;
  const [, host, port] = m;
  if (port !== undefined && (Number(port) > 65_535 || Number(port) === 443)) return undefined;
  // Labels of letters, digits and inner hyphens, 1 to 63 each, joined by single dots (an IPv4 address is one too).
  const labels = host.split('.');
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return undefined;
  return text;
}

function publicHosts(env) {
  const raw = value(env, 'RPA_CONTROL_PUBLIC_HOSTS');
  const entries = raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (entries.length === 0) {
    throw new ConfigError(
      'RPA_CONTROL_PUBLIC_HOSTS is required: the host names machines dial (for example rpa.example.com), comma-separated. Signed texts from machines name one of them and are checked against this list, never against the request',
    );
  }
  const hosts = [];
  for (const entry of entries) {
    const host = publicHost(entry);
    if (host === undefined) {
      throw new ConfigError(
        'RPA_CONTROL_PUBLIC_HOSTS must list host names of letters, digits, dots and hyphens (1 to 253 characters), each with :port only when the port is not 443, and no scheme or path',
      );
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (hosts.length > MAX_PUBLIC_HOSTS) throw new ConfigError(`RPA_CONTROL_PUBLIC_HOSTS lists more than ${MAX_PUBLIC_HOSTS} host names`);
  return hosts;
}

/** The content of the file a *_FILE setting names, trimmed. Errors name the setting and the code only. */
function secretFile(env, name, readFile) {
  const path = value(env, name);
  if (!isAbsolute(path)) throw new ConfigError(`${name} must be an absolute path to a file`);
  let text;
  try {
    text = readFile(path);
  } catch (err) {
    throw new ConfigError(`cannot read ${name} (${typeof err?.code === 'string' ? err.code : 'error'})`);
  }
  if (typeof text !== 'string') text = String(text);
  if (text.length > MAX_SECRET_FILE_BYTES) throw new ConfigError(`${name} is larger than ${MAX_SECRET_FILE_BYTES} bytes: is it the right file?`);
  text = text.trim();
  if (text === '') throw new ConfigError(`${name} is empty`);
  // A file saved as UTF-16 (Windows PowerShell 5.1's > and Out-File) holds NUL bytes; a control character is a mistake.
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new ConfigError(`${name} must hold one line of UTF-8 text`);
  return text;
}

/** A postgres:// or postgresql:// URL, or undefined. The URL text is never put into an error. */
function postgresUrl(text) {
  let u;
  try {
    u = new URL(text);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return undefined;
  if (u.hostname === '') return undefined;
  return u;
}

/** Whether a URL carries a password, in its user part or as a query parameter (which the driver also reads). */
const urlHasPassword = (u) => u.password !== '' || [...u.searchParams.keys()].some((k) => k.toLowerCase() === 'password');

function database(env, readFile) {
  const fromFile = value(env, 'RPA_CONTROL_DATABASE_URL_FILE') !== '';
  const inline = value(env, 'RPA_CONTROL_DATABASE_URL') !== '';
  const passwordFile = value(env, 'RPA_CONTROL_DATABASE_PASSWORD_FILE') !== '';
  if (fromFile && inline) throw new ConfigError('set RPA_CONTROL_DATABASE_URL_FILE or RPA_CONTROL_DATABASE_URL, not both');
  if (!fromFile && !inline) {
    throw new ConfigError(
      'RPA_CONTROL_DATABASE_URL_FILE is required (a file holding the postgres:// URL of the runtime role), or RPA_CONTROL_DATABASE_URL without a password and RPA_CONTROL_DATABASE_PASSWORD_FILE',
    );
  }
  let url;
  let text;
  if (fromFile) {
    text = secretFile(env, 'RPA_CONTROL_DATABASE_URL_FILE', readFile);
    url = postgresUrl(text);
    if (!url) throw new ConfigError('RPA_CONTROL_DATABASE_URL_FILE must hold a postgres:// or postgresql:// URL with a host');
    if (passwordFile && urlHasPassword(url)) {
      throw new ConfigError('RPA_CONTROL_DATABASE_URL_FILE already holds a password: drop RPA_CONTROL_DATABASE_PASSWORD_FILE or the password in the URL, so there are not two passwords');
    }
  } else {
    text = value(env, 'RPA_CONTROL_DATABASE_URL');
    url = postgresUrl(text);
    if (!url) throw new ConfigError('RPA_CONTROL_DATABASE_URL must be a postgres:// or postgresql:// URL with a host');
    if (urlHasPassword(url)) {
      throw new ConfigError(
        'RPA_CONTROL_DATABASE_URL holds a password, and secrets are read from files only: put the whole URL in a file and set RPA_CONTROL_DATABASE_URL_FILE, or keep the URL without its password and set RPA_CONTROL_DATABASE_PASSWORD_FILE',
      );
    }
  }
  if (passwordFile) {
    if (url.username === '') throw new ConfigError('RPA_CONTROL_DATABASE_PASSWORD_FILE needs a user name in the database URL');
    url.password = encodeURIComponent(secretFile(env, 'RPA_CONTROL_DATABASE_PASSWORD_FILE', readFile));
  }
  // Keep the operator's text when nothing was added, so a URL that WHATWG would re-encode is passed on as written.
  const connectionString = passwordFile ? url.toString() : text;
  const settings = {
    poolMax: wholeNumber(env, 'RPA_CONTROL_DATABASE_POOL_MAX', 10, 1, 100),
    allowNewerSchema: flag(env, 'RPA_CONTROL_ALLOW_NEWER_SCHEMA'),
  };
  // The connection string holds the password: not enumerable (JSON.stringify skips it), and hidden from
  // util.inspect and String(), so a config that ends up in a log shows no secret.
  Object.defineProperty(settings, 'connectionString', { value: connectionString, enumerable: false });
  Object.defineProperty(settings, inspect.custom, { value: () => `{ poolMax: ${settings.poolMax}, allowNewerSchema: ${settings.allowNewerSchema}, connectionString: [hidden] }` });
  Object.defineProperty(settings, 'toString', { value: () => '[database settings]' });
  return Object.freeze(settings);
}

function wholeNumber(env, name, fallback, min, max) {
  const raw = value(env, name);
  if (raw === '') return fallback;
  const n = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= min && n <= max)) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

function flag(env, name) {
  const raw = value(env, name);
  if (raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw new ConfigError(`${name} must be 1 or 0`);
}

/** [host:]port, with an IPv6 host in brackets. */
function listen(env, name, fallbackPort) {
  const raw = value(env, name);
  if (raw === '') return { host: undefined, port: fallbackPort };
  const rule = `${name} must be [host:]port: a port from 1 to 65535, optionally after an IP address or host name and a colon (an IPv6 address in brackets)`;
  const m = /^(?:(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):)?([1-9][0-9]{0,4})$/.exec(raw);
  if (!m || Number(m[2]) > 65_535) throw new ConfigError(rule);
  let host = m[1];
  if (host !== undefined && host.startsWith('[')) {
    host = host.slice(1, -1);
    if (isIP(host) !== 6) throw new ConfigError(rule);
  }
  return { host, port: Number(m[2]) };
}

function trustedProxies(env) {
  const raw = value(env, 'RPA_CONTROL_TRUSTED_PROXIES');
  const entries = raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
  const rule =
    'RPA_CONTROL_TRUSTED_PROXIES must list IP addresses or CIDR ranges (10.0.0.0/8, fd00::/8), comma-separated; a range that covers every address is refused, because then any client could choose the address it is counted under';
  for (const entry of entries) {
    const [address, bits, extra] = entry.split('/');
    const family = isIP(address);
    if (family === 0 || extra !== undefined) throw new ConfigError(rule);
    if (bits !== undefined) {
      const max = family === 4 ? 32 : 128;
      if (!/^\d{1,3}$/.test(bits) || Number(bits) > max || Number(bits) === 0) throw new ConfigError(rule);
    }
  }
  return entries;
}

/**
 * Reads the settings. Throws ConfigError (a message for the operator, never a secret, a value or a file path) when one
 * is missing or wrong. Returns a frozen object; `warnings` lists names this version ignores, for the start log.
 * @param {Record<string, string | undefined>} [env]
 * @param {{ readFile?: (path: string) => string }} [io] for tests
 */
export function loadConfig(env = process.env, { readFile = (path) => readFileSync(path, { encoding: 'utf8' }) } = {}) {
  // Secrets in the environment first, before anything else is read, so a refused secret is the first message.
  if ((env.PGPASSWORD ?? '') !== '') {
    throw new ConfigError('PGPASSWORD is set, and secrets are read from files only: unset it and use RPA_CONTROL_DATABASE_URL_FILE or RPA_CONTROL_DATABASE_PASSWORD_FILE');
  }
  const warnings = [];
  for (const name of Object.keys(env).sort()) {
    if (!name.startsWith('RPA_CONTROL_') || KUBERNETES_SERVICE_LINK.test(name)) continue;
    if (SECRET_NAME.test(name) && (env[name] ?? '') !== '') {
      throw new ConfigError(`${name} is a secret in the environment, and secrets are read from files only: put the value in a file and set ${name}_FILE to its path`);
    }
    if (!Object.hasOwn(SETTINGS, name)) warnings.push(`${name} is not a setting of this version and is ignored`);
  }
  const service = listen(env, 'RPA_CONTROL_SERVICE_LISTEN', DEFAULT_SERVICE_PORT);
  const admin = listen(env, 'RPA_CONTROL_ADMIN_LISTEN', DEFAULT_ADMIN_PORT);
  if (service.port === admin.port) {
    throw new ConfigError('RPA_CONTROL_ADMIN_LISTEN must use another port than RPA_CONTROL_SERVICE_LISTEN: the admin listener is a separate port with its own network rules');
  }
  return Object.freeze({
    publicHosts: Object.freeze(publicHosts(env)),
    database: database(env, readFile),
    service: Object.freeze(service),
    admin: Object.freeze(admin),
    trustedProxies: Object.freeze(trustedProxies(env)),
    requirePolicy: flag(env, 'RPA_CONTROL_REQUIRE_POLICY'),
    warnings: Object.freeze(warnings),
  });
}
