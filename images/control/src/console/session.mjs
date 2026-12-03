// Console sessions: rows of the `sessions` table, and the cookie that names one.
//
// A session is made only by a completed sign-in (oidc.mjs) and only for a user with a role. Its secret is rpa_cs_ and
// 32 random bytes in base64url; the browser holds it in the cookie __Host-rpa_console (HttpOnly, Secure,
// SameSite=Lax, Path=/, no Domain: the __Host- prefix makes the browser keep it to this one host), and the database
// holds only its SHA-256 (sessions.id_hash, whose CHECK refuses anything else). Every sign-in makes a new secret, and
// a session the browser still presented is deleted then, so a value planted before the sign-in is worth nothing after
// it. A session ends after IDLE_MS without a request, or ABSOLUTE_MS after the sign-in, whichever comes first
// (constants, not settings); both are measured by the database's clock, so two replicas agree. Sign-out deletes the
// row. Nothing of a session is kept in the process's memory: any replica serves any session.
//
// The role is read from the identity provider's claim at sign-in and kept for the session: a role taken away at the
// identity provider holds until the session ends (at most ABSOLUTE_MS, or IDLE_MS idle).
import { secretHash } from '../../protocol/messages.mjs';
import { CONSOLE_ROLES } from '../config.mjs';
import { issueSecret, isSecret } from '../secrets.mjs';

/** A session ends after this long without a request. */
export const IDLE_MS = 30 * 60 * 1000;
/** A session ends this long after its sign-in, however busy. */
export const ABSOLUTE_MS = 8 * 60 * 60 * 1000;
/** The session cookie. */
export const SESSION_COOKIE = '__Host-rpa_console';

/**
 * What each role may do in the console, by action. A viewer sees every page and changes nothing; an operator also
 * works the queues' items; an admin also changes machines, enrollment tokens, client keys and queues. A page that
 * changes something checks its action here (hasRole(session.role, CONSOLE_RIGHTS[action])).
 */
export const CONSOLE_RIGHTS = Object.freeze({
  view: 'viewer',
  'items.retry': 'operator',
  'items.resolve': 'operator',
  'items.delete': 'operator',
  'machines.approve': 'admin',
  'machines.release': 'admin',
  'machines.revoke': 'admin',
  'tokens.create': 'admin',
  'tokens.revoke': 'admin',
  'client-keys.create': 'admin',
  'client-keys.revoke': 'admin',
  'client-keys.rotate': 'admin',
  'client-keys.revoke-value': 'admin',
  'queues.create': 'admin',
});

/** Whether `role` is `needed` or above it (viewer < operator < admin). */
export function hasRole(role, needed) {
  const have = CONSOLE_ROLES.indexOf(role);
  const need = CONSOLE_ROLES.indexOf(needed);
  return have >= 0 && need >= 0 && have >= need;
}

/** A Set-Cookie value for a __Host- cookie: Secure, HttpOnly, SameSite=Lax, Path=/, no Domain. maxAgeSeconds 0 removes it. */
export function hostCookie(name, value, maxAgeSeconds) {
  if (!name.startsWith('__Host-') || !/^[A-Za-z0-9._~-]*$/.test(value)) throw new TypeError('a cookie the console sets');
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; Secure; HttpOnly; SameSite=Lax`;
}

/**
 * The value of one cookie of a request, or undefined when it is absent or sent more than once (a second cookie of
 * the same name is a cookie planted from elsewhere; neither is believed).
 */
export function cookieValue(req, name) {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return undefined;
  const found = [];
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() === name) found.push(part.slice(at + 1).trim());
  }
  return found.length === 1 ? found[0] : undefined;
}

/**
 * Makes a session for a signed-in user, inside the caller's transaction: deletes the session the browser presented
 * (if any) and the sessions that ended, inserts the new row. Returns the new secret, for the cookie only.
 * @param {{ query: Function }} client a client inside a transaction
 * @param {{ subject: string, role: string, name: string, issuer: string }} user
 * @param {string | undefined} previous the session cookie the browser presented, if any
 */
export async function createSession(client, user, previous) {
  if (previous !== undefined && isSecret('sessionCookie', previous)) {
    await client.query('DELETE FROM sessions WHERE id_hash = $1', [secretHash(previous)]);
  }
  await client.query('DELETE FROM sessions WHERE expires_at <= now() OR last_seen <= now() - make_interval(secs => $1)', [IDLE_MS / 1000]);
  const { secret, hash } = issueSecret('sessionCookie');
  await client.query(
    `INSERT INTO sessions (id_hash, subject, claims, expires_at, last_seen)
     VALUES ($1, $2, $3::jsonb, now() + make_interval(secs => $4), now())`,
    [hash, user.subject, JSON.stringify({ role: user.role, name: user.name, issuer: user.issuer }), ABSOLUTE_MS / 1000],
  );
  return secret;
}

/**
 * The session a cookie names, if it has not ended; the request counts as activity (last_seen moves on), in the same
 * statement. Undefined for a malformed value (no query), an unknown one, or a session that ended (its row is then
 * deleted). Never throws for a bad value.
 * @param {{ query: Function }} db
 * @param {string | undefined} secret the cookie's value
 * @returns {Promise<{ subject: string, role: string, name: string, secret: string, ended?: undefined } | { ended: true } | undefined>}
 */
export async function loadSession(db, secret) {
  if (secret === undefined || !isSecret('sessionCookie', secret)) return undefined;
  const hash = secretHash(secret);
  const { rows } = await db.query(
    `UPDATE sessions SET last_seen = now()
      WHERE id_hash = $1 AND expires_at > now() AND last_seen > now() - make_interval(secs => $2)
      RETURNING subject, claims`,
    [hash, IDLE_MS / 1000],
  );
  const row = rows[0];
  if (row === undefined) {
    const gone = await db.query('DELETE FROM sessions WHERE id_hash = $1', [hash]);
    return gone.rowCount > 0 ? { ended: true } : undefined;
  }
  const role = CONSOLE_ROLES.includes(row.claims?.role) ? row.claims.role : undefined;
  if (role === undefined) return undefined;
  return { subject: row.subject, role, name: typeof row.claims.name === 'string' ? row.claims.name : row.subject, secret };
}

/** Deletes a session (sign-out), inside the caller's transaction. Resolves to whether there was one. */
export async function deleteSession(client, secret) {
  if (!isSecret('sessionCookie', secret)) return false;
  const { rowCount } = await client.query('DELETE FROM sessions WHERE id_hash = $1', [secretHash(secret)]);
  return rowCount > 0;
}
