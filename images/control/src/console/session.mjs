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
import { randomBytes } from 'node:crypto';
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
 * What each role may do in the console, by action. A viewer sees every page and changes nothing. An operator runs the
 * fleet day to day: approves a machine that enrolled with a token an admin made, and releases a machine's name so it can
 * enroll again (only with such a token). An admin also does what grants or takes away
 * access for good: makes and ends enrollment tokens and client keys (each a secret that lets something in), revokes a
 * machine (its key is never accepted again), makes queues, resolves a queue item in review (whether a write that may
 * have gone out runs again), and ends a person's console sessions. A page that changes
 * something checks its action here (route(..., { role: CONSOLE_RIGHTS[action] })).
 */
export const CONSOLE_RIGHTS = Object.freeze({
  view: 'viewer',
  // Resolving an item in review decides whether a write that may have gone out runs again: an admin's call.
  'items.resolve': 'admin',
  'machines.approve': 'operator',
  'machines.release': 'operator',
  'machines.revoke': 'admin',
  'tokens.create': 'admin',
  'tokens.revoke': 'admin',
  'client-keys.create': 'admin',
  'client-keys.revoke': 'admin',
  'client-keys.rotate': 'admin',
  'client-keys.revoke-value': 'admin',
  'queues.create': 'admin',
  // The most runs at once of what work queues feed: how hard RPA drives the browser service or a pool.
  'feeds.set': 'admin',
  'sessions.end': 'admin',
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

// ---- Forms sent once
//
// A page whose form makes a secret (an enrollment token, a client key) carries a form id: 16 random bytes in base64url,
// new each time the page is shown. The POST spends it in the same transaction that makes the secret, by adding it to
// the session row's claims.forms (the last FORMS_KEPT ids). A form sent again (a reload of the answer, the back button,
// a double click) finds its id spent: nothing is made, and the secret made the first time is not shown again (it was
// never stored). The ids are no secret and nothing else is kept.

/** Form ids a session keeps as spent. */
export const FORMS_KEPT = 32;
const FORM_ID = /^[A-Za-z0-9_-]{22}$/;

/** A new form id for a page that makes a secret. */
export function newFormId() {
  return randomBytes(16).toString('base64url');
}

/**
 * Spends a form id for the session, inside the caller's transaction. Resolves to undefined when it was fresh, else to
 * 'form_used' (spent before, or malformed, or the session is gone): the caller then makes nothing.
 * @param {{ query: Function }} client
 */
export async function spendFormId(client, secret, formId) {
  if (typeof formId !== 'string' || !FORM_ID.test(formId) || !isSecret('sessionCookie', secret)) return 'form_used';
  const { rowCount } = await client.query(
    `UPDATE sessions
        SET claims = jsonb_set(claims, '{forms}', to_jsonb((ARRAY[$2::text] || ARRAY(SELECT jsonb_array_elements_text(COALESCE(claims->'forms', '[]'::jsonb))))[1:$3::int]))
      WHERE id_hash = $1 AND NOT (COALESCE(claims->'forms', '[]'::jsonb) ? $2)`,
    [secretHash(secret), formId, FORMS_KEPT],
  );
  return rowCount === 1 ? undefined : 'form_used';
}

// ---- Who is signed in

/** A session that has not ended, as SQL on the sessions table. */
const LIVE_SQL = 'expires_at > now() AND last_seen > now() - make_interval(secs => $1)';

/**
 * One page of the sessions that have not ended, the most recently used first, and how many match: { total, sessions }
 * with { subject, name, role, since, lastUsed, current } (current: the session of `secret`). prefix: names that start
 * with it, without regard to case; role: one of the roles.
 */
export async function pageSessions(db, { prefix = '', role, limit, offset, secret }) {
  const values = [IDLE_MS / 1000];
  const where = [LIVE_SQL];
  if (prefix !== '') {
    values.push(`${prefix.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`lower(COALESCE(claims->>'name', subject)) LIKE $${values.length} ESCAPE '\\'`);
  }
  if (role !== undefined) {
    values.push(role);
    where.push(`claims->>'role' = $${values.length}`);
  }
  const filter = `WHERE ${where.join(' AND ')}`;
  const count = await db.query(`SELECT count(*)::int AS n FROM sessions ${filter}`, values);
  const { rows } = await db.query(
    `SELECT id_hash, subject, claims->>'name' AS name, claims->>'role' AS role, created_at, last_seen FROM sessions ${filter}
      ORDER BY last_seen DESC, id_hash LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, limit, offset],
  );
  const mine = isSecret('sessionCookie', secret) ? secretHash(secret) : undefined;
  return {
    total: count.rows[0].n,
    sessions: rows.map((r) => ({
      subject: r.subject, name: r.name ?? r.subject, role: r.role, since: r.created_at.toISOString(), lastUsed: r.last_seen?.toISOString() ?? null, current: r.id_hash === mine,
    })),
  };
}

/** The sessions of one person (by the identity provider's subject) that have not ended: { count, name }. */
export async function userSessions(db, subject) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n, max(claims->>'name') AS name FROM sessions WHERE subject = $2 AND ${LIVE_SQL}`,
    [IDLE_MS / 1000, subject],
  );
  return { count: rows[0].n, name: rows[0].name ?? subject };
}

/** Ends every session of one person, inside the caller's transaction: their next request is signed out. Resolves to how many. */
export async function endUserSessions(client, subject) {
  const { rowCount } = await client.query('DELETE FROM sessions WHERE subject = $1', [subject]);
  return rowCount;
}

/** Deletes a session (sign-out), inside the caller's transaction. Resolves to whether there was one. */
export async function deleteSession(client, secret) {
  if (!isSecret('sessionCookie', secret)) return false;
  const { rowCount } = await client.query('DELETE FROM sessions WHERE id_hash = $1', [secretHash(secret)]);
  return rowCount > 0;
}
