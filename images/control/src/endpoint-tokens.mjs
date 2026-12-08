// The two tokens of the endpoints every replica answers itself: /healthz (both listeners) and /metrics (the admin
// listener). Without a valid credential a caller gets a refusal and nothing else, in every state of the service.
//
// The health token: made by the process at every start (rpa_ht_ and 32 random bytes in base64url), kept in memory as
// its hash, and written to the file of the HEALTH_TOKEN_FILE setting (the role's own under /tmp by default, role.mjs),
// which the image's health command (healthcheck.mjs) reads and sends. Nobody sets or stores it, and it lives as long as
// the process: the folder is made 0700 and the file 0600 for the service's user alone, written under a temporary name
// and renamed into place (so the health command never reads half a token), and removed at a clean stop. It opens
// /healthz and nothing else, and nothing else opens /healthz.
//
// The metrics token: given by the operator in the file of the METRICS_TOKEN_FILE setting (config.mjs: one or two
// tokens, only their hashes kept). It opens /metrics and nothing else. Without the setting every call to /metrics is
// refused.
//
// Both are sent as `Authorization: Bearer <token>` and compared by their SHA-256 in constant time with every value
// that opens the endpoint. A request without one, with a wrong one or with two Authorization headers gets 401
// unauthorized with WWW-Authenticate: Bearer, in the protocol's error shape, the same answer whatever the state of the
// service (its database, its stop, its leadership). A refusal writes no audit event, and at most one log line a minute
// for each endpoint, with the number of refusals since the last one. A wrong token (not a missing one: a load balancer
// may ask without one) counts as a refused credential of the caller's address (address-limit.mjs createRefusals), so
// it counts toward the limit on the routes that look credentials up; /healthz and /metrics themselves compare in
// memory and are never held back.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { secretHash } from '../protocol/messages.mjs';
import { sendError } from './http.mjs';
import { sameHash } from './secrets.mjs';

/** The prefix of a health token. */
export const HEALTH_TOKEN_PREFIX = 'rpa_ht_';
/** A health token: the prefix and 32 random bytes in base64url (43 characters). */
export const HEALTH_TOKEN = /^rpa_ht_[A-Za-z0-9_-]{43}$/;
/** At most one log line per endpoint in this long about the calls it refused. */
export const REFUSAL_LOG_MS = 60_000;

/** A new health token. */
export const newHealthToken = () => `${HEALTH_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;

/** The refusals of the two endpoints, for a role (role.mjs): fixed texts that say nothing of the service's state. */
export function endpointMessages(role) {
  return Object.freeze({
    health: `${role.product} answers /healthz only with its health token: Authorization: Bearer rpa_ht_…, which its health command reads from the file ${role.settingsPrefix}HEALTH_TOKEN_FILE names.`,
    metrics: `${role.product} answers /metrics only with a metrics token: Authorization: Bearer rpa_mt_…, one of the tokens in ${role.settingsPrefix}METRICS_TOKEN_FILE.`,
  });
}

/** The token of the one `Authorization: Bearer <token>` header of a request, or undefined (none, two, another scheme). */
export function bearerToken(req) {
  let value;
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === 'authorization') {
      count++;
      value = req.rawHeaders[i + 1];
    }
  }
  if (count !== 1) return undefined;
  const m = /^Bearer ([^ ]+)$/.exec(value);
  return m ? m[1] : undefined;
}

/**
 * The check in front of an endpoint: gate(req, res, ctx) is true when the request carries a token whose hash is one of
 * `hashes`; otherwise it has answered 401 and is false. No hashes: every request is refused.
 * @param {{ hashes: readonly string[], log: { info: Function }, path: string, message: string, now?: () => number,
 *   refusals?: { refused: (address: string) => void } }} options
 *   path: the endpoint, for the log line; message: the refusal's text (endpointMessages); refusals: where a wrong token
 *   is counted against ctx.address (address-limit.mjs createRefusals)
 */
export function tokenGate({ hashes, log, path, message, now = Date.now, refusals }) {
  let refused = 0;
  let lastLine = -Infinity;
  return function gate(req, res, ctx) {
    const presented = bearerToken(req);
    if (presented !== undefined) {
      const hash = secretHash(presented);
      // Compared with every value, each in constant time, whichever matches.
      let ok = false;
      for (const h of hashes) ok = sameHash(hash, h) || ok;
      if (ok) return true;
    }
    refused++;
    if (presented !== undefined && ctx?.address !== undefined) refusals?.refused(ctx.address);
    const t = now();
    if (t - lastLine >= REFUSAL_LOG_MS) {
      log.info('calls refused without a valid token', { path, refused });
      lastLine = t;
      refused = 0;
    }
    sendError(res, 401, 'unauthorized', message, { 'WWW-Authenticate': 'Bearer' });
    return false;
  };
}

/** An error of the health token file, naming the setting and a code only (never the path or the token). */
const fileError = (setting, code, why) => Object.assign(new Error(`cannot write the health token file ${setting} (${code}): ${why}`), { code });

/**
 * Writes the health token to its file: the folder is made 0700 when it is not there, and must then be a folder (not a
 * link) of this process's user that no one else can enter; the file is written 0600 under a temporary name in that
 * folder and renamed into place. Throws an error that names the setting and a code.
 * @param {string} path the setting's value (config.healthTokenFile)
 * @param {string} token
 * @param {string} setting the setting's name, for errors
 */
export function writeHealthTokenFile(path, token, setting) {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw fileError(setting, typeof err?.code === 'string' ? err.code : 'error', "its folder cannot be made: it must be writable by the service's user");
  }
  const st = lstatSync(dir);
  // Owner and mode are checked where the platform has them. Windows has neither (Node reports a fixed mode there);
  // the images run on Linux, and only the Windows tests of the desktop workflow start the service on Windows.
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (!st.isDirectory() || (uid !== undefined && (st.uid !== uid || (st.mode & 0o077) !== 0))) {
    throw fileError(setting, 'EFOLDER', "its folder must be a folder of the service's user alone (mode 0700), such as the default's");
  }
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeSync(fd, `${token}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
  } catch (err) {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch {
      // not there
    }
    throw fileError(setting, typeof err?.code === 'string' ? err.code : 'error', "it must be writable by the service's user");
  }
}

/** Removes the health token file at a clean stop, when it still holds this process's token. Never throws. */
export function removeHealthTokenFile(path, token) {
  try {
    if (readFileSync(path, 'utf8').trim() === token) unlinkSync(path);
  } catch {
    // gone already, or another start's
  }
}
