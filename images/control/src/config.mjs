// RPA Control's settings: RPA_CONTROL_* environment variables, read once at start.
//
// Secrets come only from files (a *_FILE setting holds the path; a Kubernetes or Docker secret mounts the file). A
// secret in the environment is refused, so it cannot leak through a process listing, a crash dump of the
// environment, `docker inspect` or a support bundle: any RPA_CONTROL_ name that ends like a secret (_KEY, _TOKEN,
// _PASSWORD, _SECRET) without _FILE, a database URL that holds a password, and PGPASSWORD (the database driver would
// read it on its own). Error messages name the setting and, for a file, the error code: never its path or content.
//
// A secret file must be a regular file of at most 8 KiB: it is checked with fstat after a non-blocking open, so a FIFO,
// a device or a directory is refused at once instead of hanging the start or filling memory. The service listener's
// certificate and key (RPA_CONTROL_TLS_CERT_FILE, RPA_CONTROL_TLS_KEY_FILE) are PEM files read the same way; the key is a
// secret like the others (8 KiB at most, never shown), the certificate chain may be up to 64 KiB.
// RPA_CONTROL_TLS_POST_QUANTUM=require holds that listener to TLS 1.3 with a hybrid ML-KEM key exchange; a runtime that
// cannot do it is refused at start, and with the default (prefer) it is reported at start instead.
//
// An RPA_CONTROL_ name this version does not know is refused when it is close to a known one (the same after removing
// underscores, case and a plural ending, or at most two edits away), naming both: a misspelt switch must not quietly
// mean "off". Any other unknown name is reported (logged at error level by the service) and the start goes on, so the
// previous release still starts with the next release's settings during a rollback. A new setting must therefore not
// be named within two edits of an existing one. Kubernetes injects RPA_CONTROL_SERVICE_HOST and the like for a Service
// named rpa-control; those are ignored, and no setting here has a name of that form.
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { createSecureContext } from 'node:tls';
import { inspect } from 'node:util';
import { parseSecret, secretHash } from '../protocol/messages.mjs';
import { ipv6Groups, isIpv4Mapped } from './address.mjs';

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
  RPA_CONTROL_DATABASE_POOL_MAX: 'database connections of the work pool at most (1 to 100, default 10); a replica opens two more, for its lease and for /healthz',
  RPA_CONTROL_ALLOW_NEWER_SCHEMA: '1 to start on a database migrated by the next release (a rollback by one release); default 0',
  RPA_CONTROL_SERVICE_LISTEN: '[host:]port of the service listener (machines and workers); default 8080 on every address',
  RPA_CONTROL_SERVICE_MAX_CONNECTIONS:
    'connections the service listener holds at most, 64 to 65536 (default 8192); machines hold at most three quarters of them, and the last 64 (an eighth when that is less) are kept for short requests such as /healthz',
  RPA_CONTROL_ADMIN_LISTEN: '[host:]port of the admin listener (console, admin API, metrics); default 127.0.0.1:8081',
  RPA_CONTROL_TLS_CERT_FILE:
    "a file holding the service listener's certificate chain in PEM, the server's own certificate first; with RPA_CONTROL_TLS_KEY_FILE the service listener serves HTTPS and WSS itself (TLS 1.2 or later)",
  RPA_CONTROL_TLS_KEY_FILE:
    "a file holding that certificate's private key in PEM, unencrypted; set both or neither (without them the service listener serves plain HTTP, for a TLS proxy in front)",
  RPA_CONTROL_TLS_POST_QUANTUM:
    "prefer (the default) or require. prefer: Node's own key exchange groups, the hybrid post-quantum X25519MLKEM768 first when the client has it. require: the service listener accepts only TLS 1.3 with a hybrid ML-KEM key exchange (X25519MLKEM768, SecP256r1MLKEM768 or SecP384r1MLKEM1024) and refuses every other client; needs RPA_CONTROL_TLS_CERT_FILE and RPA_CONTROL_TLS_KEY_FILE",
  RPA_CONTROL_TRUSTED_PROXIES:
    'addresses or CIDR ranges of the proxies whose X-Forwarded-For the per-address limits believe (IPv4 /8 or narrower, IPv6 /16 or narrower); default none (the connection address counts)',
  RPA_CONTROL_REQUIRE_POLICY: '1 to refuse a worker that sends no policy hash (X-RPA-Policy-Hash); default 0',
  RPA_CONTROL_APPROVE_NEW_MACHINES: '1 to make each newly enrolled machine (and each move to a new key) wait for an admin to approve it; default 0',
  RPA_CONTROL_MACHINES:
    'on (the default) or off. off: the machine side does not run (no enrollment, no machine or worker connection, no data channel, no machine list or pool capacity, no enrollment tokens, machines or pools on the admin API and the console); the work queues, the review list and the audit intake run as with on',
  RPA_CONTROL_ADMIN_KEY_FILE:
    'a file holding the break-glass admin key (rpa_ak_...) for the admin API, or two keys on two lines while the key is changed; without it the admin key is off',
  RPA_CONTROL_ADMIN_KEY_EXPIRES: 'when the admin key stops working, an RFC 3339 time such as 2027-01-31T00:00:00Z; required with RPA_CONTROL_ADMIN_KEY_FILE',
  RPA_CONTROL_AUDIT_URL:
    'the https:// address audit events are delivered to (JSON lines, signed with X-RPA-Signature); without it events are stored and not delivered',
  RPA_CONTROL_AUDIT_URL_FILE: 'a file holding that address, for one with a secret in its path or query; or RPA_CONTROL_AUDIT_URL',
  RPA_CONTROL_AUDIT_HMAC_KEY_FILE: 'a file holding the key of the X-RPA-Signature HMAC, at least 32 characters; required with an audit address',
  RPA_CONTROL_AUDIT_AUTHORIZATION_FILE: 'a file holding an Authorization header value sent with every delivery (such as Splunk <token>); optional',
  RPA_CONTROL_AUDIT_CA_FILE: "a file holding PEM CA certificates the audit address's certificate may also chain to, besides the public ones",
  RPA_CONTROL_AUDIT_RETENTION_DAYS: 'days a delivered audit event stays in the outbox before it is deleted, 1 to 3650 (default 30)',
  RPA_CONTROL_OIDC_ISSUER:
    "the identity provider's issuer, an https:// address written as its discovery document gives it (Entra ID: https://login.microsoftonline.com/<tenant id>/v2.0); with the client id, the client secret file and the console address it turns the admin console on; without it the console is off",
  RPA_CONTROL_OIDC_CLIENT_ID: "the console's client (application) id at the identity provider; required with RPA_CONTROL_OIDC_ISSUER",
  RPA_CONTROL_OIDC_CLIENT_SECRET_FILE: "a file holding that client's secret; required with RPA_CONTROL_OIDC_ISSUER",
  RPA_CONTROL_CONSOLE_URL:
    'the address admins open the console at, https://host[:port] without a path (your TLS proxy in front of the admin listener); its /console/callback is the redirect URI to register; required with RPA_CONTROL_OIDC_ISSUER',
  RPA_CONTROL_OIDC_ROLES_CLAIM: "the ID token claim that holds the user's roles (default roles: app roles in Entra ID; groups for a groups claim)",
  RPA_CONTROL_OIDC_ROLE_MAP:
    'which claim values give which role, as role=value pairs, comma-separated, such as admin=<group id>,viewer=<group id> (a role may be named more than once); default: the values admin, operator and viewer themselves',
  RPA_CONTROL_OIDC_CA_FILE: "a file holding PEM CA certificates the identity provider's certificate may also chain to, besides the public ones",
});

/** The settings of audit delivery that only mean something with an audit address. */
const AUDIT_DEPENDENT = ['RPA_CONTROL_AUDIT_HMAC_KEY_FILE', 'RPA_CONTROL_AUDIT_AUTHORIZATION_FILE', 'RPA_CONTROL_AUDIT_CA_FILE'];
/** The shortest HMAC key accepted for audit delivery, in characters. */
export const MIN_AUDIT_HMAC_KEY_CHARS = 32;
/** Days a delivered audit event stays in the outbox, unless set. */
export const DEFAULT_AUDIT_RETENTION_DAYS = 30;

/**
 * The environment variables Kubernetes injects for a Service in the namespace ({NAME}_SERVICE_HOST, {NAME}_SERVICE_PORT,
 * {NAME}_SERVICE_PORT_{PORT NAME}, {NAME}_PORT, {NAME}_PORT_{N}_{PROTO} and its _PROTO, _PORT, _ADDR).
 */
export const KUBERNETES_SERVICE_LINK =
  /^RPA_CONTROL_(?:[A-Z0-9_]+_)?(?:SERVICE_HOST|SERVICE_PORT(?:_[A-Z0-9_]+)?|PORT(?:_\d+_(?:TCP|UDP|SCTP)(?:_(?:PROTO|PORT|ADDR))?)?)$/;

/** A name that holds a secret by its look: these must come from a file. */
const SECRET_NAME = /_(?:KEY|TOKEN|PASSWORD|PASSWD|SECRET|CREDENTIALS?)$/;

export const MAX_PUBLIC_HOSTS = 32;
const DEFAULT_SERVICE_PORT = 8080;
const DEFAULT_ADMIN_HOST = '127.0.0.1';
const DEFAULT_ADMIN_PORT = 8081;
/** A secret file is a few hundred bytes; anything far larger is the wrong file. */
export const MAX_SECRET_FILE_BYTES = 8192;
/** A certificate chain is a few KiB; a long chain of RSA certificates can pass 8 KiB. */
export const MAX_CERTIFICATE_FILE_BYTES = 65_536;
/** The oldest TLS version the service listener accepts. */
export const TLS_MIN_VERSION = 'TLSv1.2';
/**
 * The hybrid ML-KEM key exchange groups of TLS 1.3 (each an ML-KEM key exchange combined with a classical one), most
 * preferred first: with RPA_CONTROL_TLS_POST_QUANTUM=require they are the only groups the service listener accepts.
 */
export const POST_QUANTUM_GROUPS = Object.freeze(['X25519MLKEM768', 'SecP256r1MLKEM768', 'SecP384r1MLKEM1024']);
/** The runtimes whose OpenSSL (3.5) has those groups, as the messages name them. */
export const POST_QUANTUM_NODE = 'Node.js 22.20 or later (24.5 or later on Node.js 24)';
/** The widest trusted-proxy ranges accepted: wider ones would let most of the internet choose its own address. */
const MIN_IPV4_PREFIX = 8;
const MIN_IPV6_PREFIX = 16;

const value = (env, name) => {
  const v = env[name];
  return typeof v === 'string' ? v.trim() : '';
};

/** One public host name as the audience line writes it, or undefined when it is not one. init.mjs holds --host to it. */
export function publicHost(raw) {
  const text = raw.toLowerCase();
  if (text.length < 1 || text.length > 253 || !/^[a-z0-9.:-]+$/.test(text)) return undefined;
  const m = /^([^:]+)(?::([1-9][0-9]{0,4}))?$/.exec(text);
  if (!m) return undefined;
  const [, host, port] = m;
  if (port !== undefined && Number(port) > 65_535) return undefined;
  // Labels of letters, digits and inner hyphens, 1 to 63 each, joined by single dots (an IPv4 address is one too).
  const labels = host.split('.');
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return undefined;
  // 443 is what a host name without a port stands for: kept as the bare name, the form the audience line writes.
  return port === '443' ? host : text;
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
        'RPA_CONTROL_PUBLIC_HOSTS must list host names of letters, digits, dots and hyphens (1 to 253 characters), each with an optional :port (443 when none is given), and no scheme or path',
      );
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (hosts.length > MAX_PUBLIC_HOSTS) throw new ConfigError(`RPA_CONTROL_PUBLIC_HOSTS lists more than ${MAX_PUBLIC_HOSTS} host names`);
  return hosts;
}

/** An error with a code, for the secret file reader. */
const fileError = (code) => Object.assign(new Error(code), { code });

/**
 * Reads a secret file: opened without blocking (a FIFO with no writer does not hang), refused unless fstat says it is
 * a regular file of at most maxBytes (MAX_SECRET_FILE_BYTES unless given), then read up to one byte past the limit (a file that grew is
 * refused too). Throws an error whose code is ENOTREG or EFBIG for those two, or the system's code.
 */
export function readSecretFile(path, maxBytes = MAX_SECRET_FILE_BYTES) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw fileError('ENOTREG');
    if (st.size > maxBytes) throw fileError('EFBIG');
    const buf = Buffer.alloc(maxBytes + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > maxBytes) throw fileError('EFBIG');
    }
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** The text of the file a *_FILE setting names, trimmed and not empty. Errors name the setting and the code only. */
function settingFile(env, name, readFile, maxBytes = MAX_SECRET_FILE_BYTES) {
  const path = value(env, name);
  if (!isAbsolute(path)) throw new ConfigError(`${name} must be an absolute path to a file`);
  let text;
  try {
    text = readFile(path, maxBytes);
  } catch (err) {
    if (err?.code === 'ENOTREG') throw new ConfigError(`${name} must name a regular file (not a directory, a pipe or a device)`);
    if (err?.code === 'EFBIG') throw new ConfigError(`${name} is larger than ${maxBytes} bytes: is it the right file?`);
    throw new ConfigError(`cannot read ${name} (${typeof err?.code === 'string' ? err.code : 'error'})`);
  }
  if (typeof text !== 'string') text = String(text);
  if (text.length > maxBytes) throw new ConfigError(`${name} is larger than ${maxBytes} bytes: is it the right file?`);
  text = text.trim();
  if (text === '') throw new ConfigError(`${name} is empty`);
  return text;
}

/** The content of a secret file: one line of text. */
function secretFile(env, name, readFile) {
  const text = settingFile(env, name, readFile);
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
  // The driver also reads host and port from the query. A port that is not one makes it fail without an answer.
  const ports = u.searchParams.getAll('port');
  if (ports.some((p) => !/^[1-9][0-9]{0,4}$/.test(p) || Number(p) > 65_535)) return undefined;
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
    if (!url) throw new ConfigError('RPA_CONTROL_DATABASE_URL_FILE must hold a postgres:// or postgresql:// URL with a host (and a port from 1 to 65535)');
    if (passwordFile && urlHasPassword(url)) {
      throw new ConfigError('RPA_CONTROL_DATABASE_URL_FILE already holds a password: drop RPA_CONTROL_DATABASE_PASSWORD_FILE or the password in the URL, so there are not two passwords');
    }
  } else {
    text = value(env, 'RPA_CONTROL_DATABASE_URL');
    url = postgresUrl(text);
    if (!url) throw new ConfigError('RPA_CONTROL_DATABASE_URL must be a postgres:// or postgresql:// URL with a host (and a port from 1 to 65535)');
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
function listen(env, name, fallbackHost, fallbackPort) {
  const raw = value(env, name);
  if (raw === '') return { host: fallbackHost, port: fallbackPort };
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
    `RPA_CONTROL_TRUSTED_PROXIES must list IP addresses or CIDR ranges (10.0.0.0/8, fd00::/16), comma-separated: an IPv4 range of /${MIN_IPV4_PREFIX} or narrower, an IPv6 range of /${MIN_IPV6_PREFIX} or narrower, no IPv4-mapped IPv6 form (::ffff:...; write the IPv4 address) and no IPv6 range that holds the IPv4-mapped addresses. Wider ranges would let any client choose the address it is counted under`;
  for (const entry of entries) {
    const [address, bits, extra] = entry.split('/');
    const family = isIP(address);
    if (family === 0 || extra !== undefined) throw new ConfigError(rule);
    const max = family === 4 ? 32 : 128;
    if (bits !== undefined && (!/^\d{1,3}$/.test(bits) || Number(bits) > max)) throw new ConfigError(rule);
    const prefix = bits === undefined ? max : Number(bits);
    if (family === 4 && prefix < MIN_IPV4_PREFIX) throw new ConfigError(rule);
    if (family === 6) {
      if (prefix < MIN_IPV6_PREFIX || isIpv4Mapped(address)) throw new ConfigError(rule);
      // A range that holds ::ffff:0:0/96 would match every IPv4 client (the address list matches IPv4 against it).
      const g = ipv6Groups(address);
      const mappedPrefix = [0, 0, 0, 0, 0, 0xffff];
      let covers = prefix <= 96;
      for (let bit = 0; covers && bit < prefix; bit++) {
        const group = Math.floor(bit / 16);
        const mask = 0x8000 >> (bit % 16);
        if ((g[group] & mask) !== ((mappedPrefix[group] ?? 0) & mask)) covers = false;
      }
      if (covers) throw new ConfigError(rule);
    }
  }
  return entries;
}

/** An RFC 3339 time with a time zone (Z or an offset), seconds and fractions optional. */
const RFC3339 = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.[0-9]{1,9})?)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/i;

/** The time an RFC 3339 text names, or undefined unless it is one and a real one (no 31 February, no hour 24). */
function rfc3339(text) {
  const m = RFC3339.exec(text);
  if (!m) return undefined;
  const [y, mo, d, h, mi, s = '0'] = m.slice(1, 7).map(Number);
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return undefined;
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** The admin keys a file may hold at once: the one in use and, while it is changed, the next one. */
export const MAX_ADMIN_KEYS = 2;

/**
 * The admin keys of RPA_CONTROL_ADMIN_KEY_FILE: one per line, one or two (blank lines and spaces at either end of a
 * line are ignored). Two let the key be changed with two replicas, one restart after the other, without a moment where
 * one replica refuses what the other accepts: add the new key as a second line and restart each replica, then remove
 * the old line and restart each again. Errors never hold a value or a path.
 */
function adminKeyLines(env, readFile) {
  const name = 'RPA_CONTROL_ADMIN_KEY_FILE';
  const lines = settingFile(env, name, readFile).split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  const rule = `${name} must hold an admin key (rpa_ak_ and 32 random bytes in base64url, 43 characters), or two of them on two lines while the key is changed`;
  if (lines.length > MAX_ADMIN_KEYS) throw new ConfigError(rule);
  for (const line of lines) {
    // A file saved as UTF-16 (Windows PowerShell 5.1's > and Out-File) holds NUL bytes; a control character is a mistake.
    if (/[\u0000-\u001f\u007f]/.test(line)) throw new ConfigError(`${name} must hold UTF-8 text, one admin key per line`);
    try {
      parseSecret('adminKey', line);
    } catch {
      throw new ConfigError(rule);
    }
  }
  return lines;
}

/**
 * The admin keys themselves, read from RPA_CONTROL_ADMIN_KEY_FILE by the same rules as the service (for the admin
 * command line inside the image, which sends one to the admin listener): one or two, in the file's order. Undefined
 * when the file is not set.
 */
export function adminKeyTexts(env = process.env, { readFile = readSecretFile } = {}) {
  if (value(env, 'RPA_CONTROL_ADMIN_KEY_FILE') === '') return undefined;
  return adminKeyLines(env, readFile);
}

/**
 * The break-glass admin key: off (undefined) unless RPA_CONTROL_ADMIN_KEY_FILE is set, and then only with
 * RPA_CONTROL_ADMIN_KEY_EXPIRES, which holds for every key of the file. Only the keys' hashes are kept, as a property
 * JSON, logs and util.inspect do not show.
 */
function adminKey(env, readFile) {
  const fileSet = value(env, 'RPA_CONTROL_ADMIN_KEY_FILE') !== '';
  const expires = value(env, 'RPA_CONTROL_ADMIN_KEY_EXPIRES');
  if (!fileSet) {
    if (expires !== '') throw new ConfigError('RPA_CONTROL_ADMIN_KEY_EXPIRES is set without RPA_CONTROL_ADMIN_KEY_FILE: set both, or neither (the admin key is then off)');
    return undefined;
  }
  if (expires === '') {
    throw new ConfigError('RPA_CONTROL_ADMIN_KEY_EXPIRES is required with RPA_CONTROL_ADMIN_KEY_FILE: the break-glass admin key always has an expiry (an RFC 3339 time such as 2027-01-31T00:00:00Z)');
  }
  const at = rfc3339(expires);
  if (at === undefined) {
    throw new ConfigError('RPA_CONTROL_ADMIN_KEY_EXPIRES must be an RFC 3339 time with a time zone, such as 2027-01-31T00:00:00Z');
  }
  const keys = adminKeyLines(env, readFile);
  const settings = { expiresAt: at.toISOString(), keys: keys.length };
  Object.defineProperty(settings, 'hashes', { value: Object.freeze(keys.map((k) => secretHash(k))), enumerable: false });
  Object.defineProperty(settings, inspect.custom, { value: () => `{ expiresAt: ${settings.expiresAt}, keys: ${settings.keys}, hashes: [hidden] }` });
  return Object.freeze(settings);
}

/**
 * Audit delivery: where events go, the HMAC key that signs each batch, an optional Authorization value and CA
 * certificates. `endpoint` is undefined without RPA_CONTROL_AUDIT_URL (or _FILE): events are then stored and not
 * delivered. The address (which may hold a secret when it comes from a file), the key and the Authorization value are
 * properties JSON, logs and util.inspect do not show; `host` is the address's host, safe to show. No message holds a
 * value or a path.
 */
function audit(env, readFile) {
  const retentionDays = wholeNumber(env, 'RPA_CONTROL_AUDIT_RETENTION_DAYS', DEFAULT_AUDIT_RETENTION_DAYS, 1, 3650);
  const inline = value(env, 'RPA_CONTROL_AUDIT_URL');
  const fromFile = value(env, 'RPA_CONTROL_AUDIT_URL_FILE') !== '';
  if (inline !== '' && fromFile) throw new ConfigError('set RPA_CONTROL_AUDIT_URL or RPA_CONTROL_AUDIT_URL_FILE, not both');
  if (inline === '' && !fromFile) {
    const stray = AUDIT_DEPENDENT.find((name) => value(env, name) !== '');
    if (stray !== undefined) throw new ConfigError(`${stray} is set without RPA_CONTROL_AUDIT_URL: set the audit address too, or neither (events are then stored and not delivered)`);
    return Object.freeze({ endpoint: undefined, retentionDays });
  }
  const name = fromFile ? 'RPA_CONTROL_AUDIT_URL_FILE' : 'RPA_CONTROL_AUDIT_URL';
  const text = fromFile ? secretFile(env, name, readFile) : inline;
  let u;
  try {
    u = new URL(text);
  } catch {
    u = undefined;
  }
  if (!u || u.protocol !== 'https:' || u.hostname === '' || u.username !== '' || u.password !== '' || u.hash !== '') {
    throw new ConfigError(`${name} must be an https:// address with a host, and no user name, password or #fragment (audit events are delivered over HTTPS only)`);
  }
  if (!fromFile && u.search !== '') {
    throw new ConfigError('RPA_CONTROL_AUDIT_URL has a query, which may hold a secret, and secrets are read from files only: put the address in a file and set RPA_CONTROL_AUDIT_URL_FILE');
  }
  if (value(env, 'RPA_CONTROL_AUDIT_HMAC_KEY_FILE') === '') {
    throw new ConfigError(`RPA_CONTROL_AUDIT_HMAC_KEY_FILE is required with ${name}: every delivery is signed (X-RPA-Signature), so the receiver can check it came from RPA Control`);
  }
  const hmacKey = secretFile(env, 'RPA_CONTROL_AUDIT_HMAC_KEY_FILE', readFile);
  if (hmacKey.length < MIN_AUDIT_HMAC_KEY_CHARS) {
    throw new ConfigError(`RPA_CONTROL_AUDIT_HMAC_KEY_FILE must hold at least ${MIN_AUDIT_HMAC_KEY_CHARS} characters, such as the output of openssl rand -hex 32`);
  }
  let authorization;
  if (value(env, 'RPA_CONTROL_AUDIT_AUTHORIZATION_FILE') !== '') {
    authorization = secretFile(env, 'RPA_CONTROL_AUDIT_AUTHORIZATION_FILE', readFile);
    if (!/^[\x20-\x7e]+$/.test(authorization)) throw new ConfigError('RPA_CONTROL_AUDIT_AUTHORIZATION_FILE must hold one line of printable ASCII: the value of an Authorization header');
  }
  let ca;
  if (value(env, 'RPA_CONTROL_AUDIT_CA_FILE') !== '') {
    ca = pemFile(env, 'RPA_CONTROL_AUDIT_CA_FILE', readFile, MAX_CERTIFICATE_FILE_BYTES);
    try {
      new X509Certificate(ca); // eslint-disable-line no-new
    } catch (err) {
      throw new ConfigError(`RPA_CONTROL_AUDIT_CA_FILE must hold PEM CA certificates (${errorCode(err)})`);
    }
  }
  const endpoint = { host: u.host, fromFile };
  if (ca !== undefined) endpoint.ca = ca;
  Object.defineProperty(endpoint, 'url', { value: u.href, enumerable: false });
  Object.defineProperty(endpoint, 'hmacKey', { value: hmacKey, enumerable: false });
  if (authorization !== undefined) Object.defineProperty(endpoint, 'authorization', { value: authorization, enumerable: false });
  Object.defineProperty(endpoint, inspect.custom, {
    value: () => `{ host: ${u.host}, url: [hidden], hmacKey: [hidden]${authorization === undefined ? '' : ', authorization: [hidden]'}${ca === undefined ? '' : ', ca: [PEM]'} }`,
  });
  Object.defineProperty(endpoint, 'toString', { value: () => '[audit endpoint]' });
  return Object.freeze({ endpoint: Object.freeze(endpoint), retentionDays });
}

const TLS_CERT = 'RPA_CONTROL_TLS_CERT_FILE';
const TLS_KEY = 'RPA_CONTROL_TLS_KEY_FILE';
const TLS_POST_QUANTUM = 'RPA_CONTROL_TLS_POST_QUANTUM';
const errorCode = (err) => (typeof err?.code === 'string' ? err.code : 'error');

/**
 * The service listener's TLS options for a RPA_CONTROL_TLS_POST_QUANTUM mode. prefer (and undefined) sets no group:
 * Node's own list, which with OpenSSL 3.5 puts X25519MLKEM768 first and falls back to classical groups for a client
 * without it. require: TLS 1.3 only (hybrid groups do not exist in TLS 1.2) and the hybrid groups only.
 */
export function serviceTlsOptions(postQuantum) {
  return postQuantum === 'require' ? { minVersion: 'TLSv1.3', ecdhCurve: POST_QUANTUM_GROUPS.join(':') } : { minVersion: TLS_MIN_VERSION };
}

/**
 * Whether this runtime has the hybrid ML-KEM key exchange: its OpenSSL is 3.5 or later and makes a TLS context with
 * POST_QUANTUM_GROUPS (an OpenSSL that does not know one of them refuses the list). Without it, no TLS connection RPA
 * Control makes or takes is post-quantum.
 */
export function postQuantumRuntime(openssl = process.versions.openssl) {
  const [major, minor] = String(openssl ?? '').split('.').map((n) => Number.parseInt(n, 10));
  if (!(major > 3 || (major === 3 && minor >= 5))) return false;
  try {
    createSecureContext(serviceTlsOptions('require'));
    return true;
  } catch {
    return false;
  }
}

/** This runtime as the messages name it: the Node.js and OpenSSL versions. */
const runtimeName = () => `Node.js ${process.versions.node} with OpenSSL ${process.versions.openssl}`;

/** RPA_CONTROL_TLS_POST_QUANTUM: prefer (also when unset) or require. */
function postQuantumMode(env) {
  const raw = value(env, TLS_POST_QUANTUM);
  if (raw === '' || raw === 'prefer') return 'prefer';
  if (raw === 'require') return 'require';
  throw new ConfigError(`${TLS_POST_QUANTUM} must be prefer or require`);
}

/** RPA_CONTROL_MACHINES: on (also when unset) or off. */
function machinesMode(env) {
  const raw = value(env, 'RPA_CONTROL_MACHINES');
  if (raw === '' || raw === 'on') return 'on';
  if (raw === 'off') return 'off';
  throw new ConfigError('RPA_CONTROL_MACHINES must be on or off');
}

/** A PEM file's text: no NUL or other control character than line ends and tabs, and a -----BEGIN line. */
function pemFile(env, name, readFile, maxBytes) {
  const text = settingFile(env, name, readFile, maxBytes);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) || !text.includes('-----BEGIN ')) {
    throw new ConfigError(`${name} must hold PEM text (lines from -----BEGIN to -----END), saved as UTF-8 or ASCII`);
  }
  return text;
}

/**
 * The service listener's own TLS: undefined unless RPA_CONTROL_TLS_CERT_FILE and RPA_CONTROL_TLS_KEY_FILE are both set
 * (the listener then serves plain HTTP, for a TLS proxy in front). Refused: one without the other, a file that cannot
 * be read or holds no PEM certificate or key, an encrypted key, a key that is not the first certificate's. A public host
 * name the certificate does not name is pushed onto `warnings`. The key is kept as a property JSON, logs, String() and
 * util.inspect do not show; no message holds a path or any part of a file. `postQuantum` is the listener's
 * RPA_CONTROL_TLS_POST_QUANTUM mode: require is refused without the two files (TLS then ends at the proxy in front, whose
 * own settings decide the key exchange) and on a runtime without the hybrid groups (`postQuantumReady` false).
 */
function tls(env, readFile, hosts, warnings, { postQuantum, postQuantumReady }) {
  const certSet = value(env, TLS_CERT) !== '';
  const keySet = value(env, TLS_KEY) !== '';
  if (!certSet && !keySet) {
    if (postQuantum === 'require') {
      throw new ConfigError(
        `${TLS_POST_QUANTUM}=require needs ${TLS_CERT} and ${TLS_KEY}: without them the service listener serves plain HTTP, and the key exchange is decided by the TLS proxy in front`,
      );
    }
    return undefined;
  }
  if (certSet !== keySet) {
    const [missing, given] = certSet ? [TLS_KEY, TLS_CERT] : [TLS_CERT, TLS_KEY];
    throw new ConfigError(
      `${missing} is required with ${given}: set both for the service listener to serve HTTPS itself, or neither for plain HTTP behind a TLS proxy`,
    );
  }
  const cert = pemFile(env, TLS_CERT, readFile, MAX_CERTIFICATE_FILE_BYTES);
  const key = pemFile(env, TLS_KEY, readFile, MAX_SECRET_FILE_BYTES);
  let leaf;
  try {
    leaf = new X509Certificate(cert);
  } catch (err) {
    throw new ConfigError(`${TLS_CERT} must hold a PEM certificate chain, the server's own certificate first (${errorCode(err)})`);
  }
  // PKCS#8 (BEGIN ENCRYPTED PRIVATE KEY) or the older OpenSSL form (Proc-Type: 4,ENCRYPTED): the error codes differ by
  // OpenSSL version, the PEM text does not.
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----|^Proc-Type: *4, *ENCRYPTED/m.test(key)) {
    throw new ConfigError(`${TLS_KEY} holds an encrypted key: RPA Control reads the key unencrypted, so protect the file instead`);
  }
  let privateKey;
  try {
    privateKey = createPrivateKey(key);
  } catch (err) {
    throw new ConfigError(`${TLS_KEY} must hold a PEM private key (${errorCode(err)})`);
  }
  let fits = false;
  try {
    fits = leaf.checkPrivateKey(privateKey);
  } catch {
    fits = false;
  }
  if (!fits) {
    throw new ConfigError(
      `${TLS_KEY} does not fit the certificate in ${TLS_CERT}: the key must be the private key of the first certificate in that file (the server's own, before its issuers)`,
    );
  }
  if (postQuantum === 'require' && !postQuantumReady) {
    throw new ConfigError(
      `${TLS_POST_QUANTUM}=require needs ${POST_QUANTUM_NODE}, whose OpenSSL 3.5 has the hybrid ML-KEM key exchange, and this is ${runtimeName()}`,
    );
  }
  try {
    createSecureContext({ cert, key, ...serviceTlsOptions(postQuantum) });
  } catch (err) {
    throw new ConfigError(`${TLS_CERT} and ${TLS_KEY} cannot be used for TLS (${errorCode(err)})`);
  }
  for (const entry of hosts) {
    const host = entry.replace(/:[0-9]+$/, '');
    const named = isIP(host) === 0 ? leaf.checkHost(host) !== undefined : leaf.checkIP(host) !== undefined;
    if (!named) {
      warnings.push(`the certificate in ${TLS_CERT} does not name ${host}, a host of RPA_CONTROL_PUBLIC_HOSTS: machines and n8n that dial it refuse the connection`);
    }
  }
  const settings = { cert, postQuantum };
  Object.defineProperty(settings, 'key', { value: key, enumerable: false });
  Object.defineProperty(settings, inspect.custom, { value: () => `{ cert: [PEM certificate chain], key: [hidden], postQuantum: ${postQuantum} }` });
  Object.defineProperty(settings, 'toString', { value: () => '[TLS settings]' });
  return Object.freeze(settings);
}

/** The roles the console knows, lowest first. */
export const CONSOLE_ROLES = Object.freeze(['viewer', 'operator', 'admin']);
const CONSOLE_REQUIRED = ['RPA_CONTROL_OIDC_ISSUER', 'RPA_CONTROL_OIDC_CLIENT_ID', 'RPA_CONTROL_OIDC_CLIENT_SECRET_FILE', 'RPA_CONTROL_CONSOLE_URL'];
const CONSOLE_OPTIONAL = ['RPA_CONTROL_OIDC_ROLES_CLAIM', 'RPA_CONTROL_OIDC_ROLE_MAP', 'RPA_CONTROL_OIDC_CA_FILE'];

/** An https:// URL with a host and no user name, password or #fragment, or undefined. */
function httpsUrl(text) {
  let u;
  try {
    u = new URL(text);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || u.hostname === '' || u.username !== '' || u.password !== '' || u.hash !== '') return undefined;
  return u;
}

/**
 * The admin console's single sign-on: undefined (the console is off) unless RPA_CONTROL_OIDC_ISSUER is set, and then
 * with the client id, the client secret's file and the console's address. The roles claim, the role map and a CA file
 * have defaults. The client secret is a property JSON, logs, String() and util.inspect do not show; no message holds a
 * value or a path.
 */
function consoleSettings(env, readFile) {
  const set = (name) => value(env, name) !== '';
  if (!set('RPA_CONTROL_OIDC_ISSUER')) {
    const stray = [...CONSOLE_REQUIRED, ...CONSOLE_OPTIONAL].find(set);
    if (stray !== undefined) {
      throw new ConfigError(`${stray} is set without RPA_CONTROL_OIDC_ISSUER: set the identity provider's issuer too (the console is off without it), or leave the console's settings out`);
    }
    return undefined;
  }
  const missing = CONSOLE_REQUIRED.find((name) => !set(name));
  if (missing !== undefined) {
    throw new ConfigError(`${missing} is required with RPA_CONTROL_OIDC_ISSUER: the console needs ${CONSOLE_REQUIRED.join(', ')}`);
  }
  const issuer = httpsUrl(value(env, 'RPA_CONTROL_OIDC_ISSUER'));
  if (!issuer || issuer.search !== '') {
    throw new ConfigError('RPA_CONTROL_OIDC_ISSUER must be an https:// address with a host and no user name, password, query or #fragment, written as the identity provider\'s discovery document gives its "issuer"');
  }
  const clientId = value(env, 'RPA_CONTROL_OIDC_CLIENT_ID');
  if (!/^[\x21-\x7e]{1,256}$/.test(clientId)) throw new ConfigError('RPA_CONTROL_OIDC_CLIENT_ID must be 1 to 256 printable ASCII characters without spaces');
  const clientSecret = secretFile(env, 'RPA_CONTROL_OIDC_CLIENT_SECRET_FILE', readFile);
  if (!/^[\x20-\x7e]{1,1024}$/.test(clientSecret)) throw new ConfigError('RPA_CONTROL_OIDC_CLIENT_SECRET_FILE must hold one line of printable ASCII: the client secret');
  const url = httpsUrl(value(env, 'RPA_CONTROL_CONSOLE_URL'));
  if (!url || (url.pathname !== '/' && url.pathname !== '') || url.search !== '') {
    throw new ConfigError('RPA_CONTROL_CONSOLE_URL must be an https:// address with a host and an optional port, and no path, query, #fragment, user name or password (for example https://rpa-admin.example.com)');
  }
  const rolesClaim = value(env, 'RPA_CONTROL_OIDC_ROLES_CLAIM') || 'roles';
  if (!/^[A-Za-z0-9_.:/-]{1,128}$/.test(rolesClaim)) throw new ConfigError('RPA_CONTROL_OIDC_ROLES_CLAIM must be the name of a claim: 1 to 128 of A-Z a-z 0-9 _ . : / -');
  let roleMap = null;
  if (set('RPA_CONTROL_OIDC_ROLE_MAP')) {
    const rule = `RPA_CONTROL_OIDC_ROLE_MAP must be role=value pairs, comma-separated, where role is one of ${CONSOLE_ROLES.join(', ')} and value is the claim's value (1 to 256 characters, no comma), such as admin=rpa-admins,viewer=rpa-viewers`;
    roleMap = {};
    for (const pair of value(env, 'RPA_CONTROL_OIDC_ROLE_MAP').split(',')) {
      const at = pair.indexOf('=');
      const role = pair.slice(0, at).trim();
      const claimValue = pair.slice(at + 1).trim();
      if (at < 0 || !CONSOLE_ROLES.includes(role) || claimValue.length < 1 || claimValue.length > 256 || /[\u0000-\u001f\u007f]/.test(claimValue)) {
        throw new ConfigError(rule);
      }
      roleMap[claimValue] = [...(roleMap[claimValue] ?? []), role];
    }
    roleMap = Object.freeze(roleMap);
  }
  let ca;
  if (set('RPA_CONTROL_OIDC_CA_FILE')) {
    ca = pemFile(env, 'RPA_CONTROL_OIDC_CA_FILE', readFile, MAX_CERTIFICATE_FILE_BYTES);
    try {
      new X509Certificate(ca); // eslint-disable-line no-new
    } catch (err) {
      throw new ConfigError(`RPA_CONTROL_OIDC_CA_FILE must hold PEM CA certificates (${errorCode(err)})`);
    }
  }
  const settings = {
    issuer: issuer.href,
    clientId,
    url: url.origin,
    redirectUri: `${url.origin}/console/callback`,
    rolesClaim,
    roleMap,
  };
  if (ca !== undefined) settings.ca = ca;
  Object.defineProperty(settings, 'clientSecret', { value: clientSecret, enumerable: false });
  Object.defineProperty(settings, inspect.custom, {
    value: () => `{ issuer: ${settings.issuer}, clientId: ${clientId}, url: ${settings.url}, rolesClaim: ${rolesClaim}, clientSecret: [hidden]${ca === undefined ? '' : ', ca: [PEM]'} }`,
  });
  Object.defineProperty(settings, 'toString', { value: () => '[console settings]' });
  return Object.freeze(settings);
}

/** A name for comparison: upper case, no underscores, each word without a plural ending. */
const normalName = (name) =>
  name
    .toUpperCase()
    .split('_')
    .map((w) => (w.endsWith('IES') ? `${w.slice(0, -3)}Y` : w.length > 3 && w.endsWith('S') && !w.endsWith('SS') ? w.slice(0, -1) : w))
    .join('');

/** Levenshtein distance, stopping early above `limit`. */
function distance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > limit) return limit + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** The known setting an unknown name is a likely misspelling of, or undefined. */
export function closeSetting(name) {
  const n = normalName(name);
  return Object.keys(SETTINGS).find((known) => {
    const k = normalName(known);
    return n === k || distance(n, k, 2) <= 2;
  });
}

/**
 * What the admin command line uses of the settings, and nothing else: the admin listener and the admin key, read by the
 * same rules as the service. The command line runs beside the service (docker compose exec, kubectl exec) with the
 * container's environment but not through a start script that fills in other settings (the Compose stack's names the
 * audit key's file), so it does not check or read a setting it does not use; the service checks every one at start.
 */
export function loadAdminCliConfig(env = process.env, { readFile = readSecretFile } = {}) {
  return Object.freeze({
    admin: Object.freeze(listen(env, 'RPA_CONTROL_ADMIN_LISTEN', DEFAULT_ADMIN_HOST, DEFAULT_ADMIN_PORT)),
    adminKey: adminKey(env, readFile),
  });
}

/**
 * Reads the settings. Throws ConfigError (a message for the operator, never a secret, a value or a file path) when one
 * is missing or wrong. Returns a frozen object; `warnings` lists the RPA_CONTROL_ names this version ignores and the
 * public host names the TLS certificate does not name, and a runtime without the hybrid post-quantum key exchange, for
 * the service to log at error level. `tls` is the service listener's certificate, key and RPA_CONTROL_TLS_POST_QUANTUM
 * mode, or undefined for plain HTTP. `machines` is RPA_CONTROL_MACHINES, 'on' or 'off' (server.mjs: what off leaves out).
 * @param {Record<string, string | undefined>} [env]
 * @param {{ readFile?: (path: string) => string, postQuantumReady?: () => boolean }} [io] for tests
 */
export function loadConfig(env = process.env, { readFile = readSecretFile, postQuantumReady = postQuantumRuntime } = {}) {
  // Secrets in the environment first, before anything else is read, so a refused secret is the first message.
  if ((env.PGPASSWORD ?? '') !== '') {
    throw new ConfigError('PGPASSWORD is set, and secrets are read from files only: unset it and use RPA_CONTROL_DATABASE_URL_FILE or RPA_CONTROL_DATABASE_PASSWORD_FILE');
  }
  const warnings = [];
  for (const name of Object.keys(env).sort()) {
    const upper = name.toUpperCase();
    if (!upper.startsWith('RPA_CONTROL_') || KUBERNETES_SERVICE_LINK.test(name)) continue;
    if (SECRET_NAME.test(upper) && (env[name] ?? '') !== '') {
      throw new ConfigError(`${name} is a secret in the environment, and secrets are read from files only: put the value in a file and set ${name}_FILE to its path`);
    }
    if (Object.hasOwn(SETTINGS, name)) continue;
    if (Object.hasOwn(SETTINGS, `${name}_FILE`) && (env[name] ?? '') !== '') {
      throw new ConfigError(`${name} is not a setting: this value is read from a file only. Put it in a file and set ${name}_FILE to its path`);
    }
    const close = closeSetting(name);
    if (close !== undefined) {
      throw new ConfigError(`${name} is not a setting; did you mean ${close}? A misspelt setting is refused so that it cannot quietly leave its default in place`);
    }
    warnings.push(`${name} is not a setting of this version and is ignored`);
  }
  const service = listen(env, 'RPA_CONTROL_SERVICE_LISTEN', undefined, DEFAULT_SERVICE_PORT);
  const admin = listen(env, 'RPA_CONTROL_ADMIN_LISTEN', DEFAULT_ADMIN_HOST, DEFAULT_ADMIN_PORT);
  if (service.port === admin.port) {
    throw new ConfigError('RPA_CONTROL_ADMIN_LISTEN must use another port than RPA_CONTROL_SERVICE_LISTEN: the admin listener is a separate port with its own network rules');
  }
  const hosts = publicHosts(env);
  const postQuantum = postQuantumMode(env);
  const ready = postQuantumReady();
  // prefer starts on any runtime, but then nothing is post-quantum: the listener, the database, audit delivery and the
  // identity provider all use this runtime's OpenSSL.
  if (postQuantum === 'prefer' && !ready) {
    warnings.push(
      `this runtime (${runtimeName()}) has no hybrid ML-KEM key exchange, so no TLS connection of RPA Control is post-quantum: run it on ${POST_QUANTUM_NODE}, as the RPA Control image does`,
    );
  }
  return Object.freeze({
    publicHosts: Object.freeze(hosts),
    database: database(env, readFile),
    service: Object.freeze({ ...service, maxConnections: wholeNumber(env, 'RPA_CONTROL_SERVICE_MAX_CONNECTIONS', 8192, 64, 65_536) }),
    admin: Object.freeze(admin),
    trustedProxies: Object.freeze(trustedProxies(env)),
    requirePolicy: flag(env, 'RPA_CONTROL_REQUIRE_POLICY'),
    approveNewMachines: flag(env, 'RPA_CONTROL_APPROVE_NEW_MACHINES'),
    machines: machinesMode(env),
    adminKey: adminKey(env, readFile),
    audit: audit(env, readFile),
    tls: tls(env, readFile, hosts, warnings, { postQuantum, postQuantumReady: ready }),
    console: consoleSettings(env, readFile),
    warnings: Object.freeze(warnings),
  });
}
