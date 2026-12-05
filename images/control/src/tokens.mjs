// Enrollment tokens: an admin makes one for a pool (`n8n-nodes-rpa control token --pool finance --uses 50`), a machine
// spends one use of it in POST /v1/enroll. A token is a secret (rpa_et_, secrets.mjs), shown once and stored as its
// hash, with its pool, the uses left (1 to 500, default 1) and an expiry (1 to 168 hours, default 24; hours, not days,
// because a day is not always 24 hours). The limits are the protocol's (enrollmentTokenMaxUses, enrollmentTokenMaxHours).
import { CONTROL_LIMITS } from '../protocol/limits.mjs';
import { matchesFormat, secretHash } from '../protocol/messages.mjs';
import { issueSecret, isSecret, sameHash } from './secrets.mjs';

export const TOKEN_DEFAULTS = Object.freeze({ uses: 1, hours: 24 });

/** A token request that is not valid: `field` names the first wrong field (pool, uses or hours). */
export class TokenRequestError extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'TokenRequestError';
    this.code = 'invalid_message';
    this.field = field;
  }
}

const whole = (v, min, max) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/**
 * A token request checked, with the defaults filled in: { pool, uses, hours }. Throws TokenRequestError for a pool that
 * is not a name, uses outside 1 to enrollmentTokenMaxUses, or hours outside 1 to enrollmentTokenMaxHours.
 */
export function tokenRequest({ pool, uses = TOKEN_DEFAULTS.uses, hours = TOKEN_DEFAULTS.hours } = {}) {
  if (!matchesFormat('name', pool)) throw new TokenRequestError('pool', 'pool must be a pool name: 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.');
  const maxUses = CONTROL_LIMITS.enrollmentTokenMaxUses;
  if (!whole(uses, 1, maxUses)) throw new TokenRequestError('uses', `uses must be a whole number from 1 to ${maxUses}.`);
  const maxHours = CONTROL_LIMITS.enrollmentTokenMaxHours;
  if (!whole(hours, 1, maxHours)) throw new TokenRequestError('hours', `hours must be a whole number from 1 to ${maxHours}.`);
  return { pool, uses, hours };
}

/**
 * Makes a token. Returns its id, pool, uses and expiry, and the token itself as a property that JSON and logs do not
 * show (not enumerable): the caller shows it once.
 * @param {{ query: Function }} db
 * @param {{ pool: string, uses?: number, hours?: number, createdBy: string }} request
 */
export async function createToken(db, { createdBy, ...request }) {
  const { pool, uses, hours } = tokenRequest(request);
  const { secret, hash } = issueSecret('enrollmentToken');
  const { rows } = await db.query(
    'INSERT INTO tokens (hash, pool, uses_left, expires_at, created_by) VALUES ($1, $2, $3, now() + make_interval(hours => $4::int), $5) RETURNING id, pool, uses_left, expires_at',
    [hash, pool, uses, hours, createdBy],
  );
  const row = rows[0];
  const made = { id: row.id, pool: row.pool, uses: row.uses_left, expiresAt: row.expires_at.toISOString() };
  return Object.defineProperty(made, 'token', { value: secret, enumerable: false });
}

/** The list shows this many tokens, or every token that can still be used when there are more of those. */
export const TOKEN_LIST_LIMIT = 200;

/** SQL that is true for a token that has ended: no use left (used up or ended by an admin), or expired. */
export const TOKEN_ENDED_SQL = '(uses_left = 0 OR expires_at <= now())';

/**
 * The enrollment tokens without their hashes: every token that can still be used, newest first, then the newest ended
 * ones, up to TOKEN_LIST_LIMIT in all. A token that can be used is never left out, so it can always be found and
 * ended. `ended`: no use is left (used up or ended by an admin) or the token has expired. `endedNotShown`: how many
 * tokens the list leaves out, all of them ended (and older than the ended ones it shows). One statement, so the
 * count and the rows agree.
 * @returns {Promise<{ tokens: object[], endedNotShown: number }>}
 */
export async function listTokens(db) {
  const { rows } = await db.query(
    `SELECT id, pool, uses_left, created_at, expires_at, created_by, ended, (count(*) OVER ())::int AS total
       FROM (SELECT id, pool, uses_left, created_at, expires_at, created_by, ${TOKEN_ENDED_SQL} AS ended FROM tokens) t
      ORDER BY ended, created_at DESC, id
      LIMIT GREATEST($1::int, (SELECT count(*) FROM tokens WHERE NOT ${TOKEN_ENDED_SQL}))`,
    [TOKEN_LIST_LIMIT],
  );
  return {
    tokens: rows.map((r) => ({ id: r.id, pool: r.pool, usesLeft: r.uses_left, createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(), ended: r.ended, createdBy: r.created_by })),
    endedNotShown: rows.length === 0 ? 0 : rows[0].total - rows.length,
  };
}

/**
 * Ends a token at once (no use left), inside the caller's transaction. Resolves to undefined for an unknown id, else to
 * { id, pool, changed }: changed is false when no use was left already (used up or ended before), so a repeat changes
 * nothing.
 * @param {{ query: Function }} client a client inside BEGIN
 */
export async function endToken(client, id) {
  const found = await client.query('SELECT id, pool, uses_left FROM tokens WHERE id = $1 FOR UPDATE', [id]);
  const row = found.rows[0];
  if (row === undefined) return undefined;
  if (row.uses_left === 0) return { id: row.id, pool: row.pool, changed: false };
  await client.query('UPDATE tokens SET uses_left = 0 WHERE id = $1', [row.id]);
  return { id: row.id, pool: row.pool, changed: true };
}

/**
 * Spends one use of a token, inside the caller's transaction: one statement checks the hash, the expiry and that a use
 * is left, and takes the use, so two enrollments racing for the last use cannot both have it (the second waits for the
 * first's row lock and then finds no use left). Returns the token's id and pool, or undefined when it is malformed,
 * unknown, expired or used up (one answer for all four). The use is given back when the transaction rolls back.
 * @param {{ query: Function }} client a client inside BEGIN
 */
export async function spendTokenUse(client, token) {
  if (!isSecret('enrollmentToken', token)) return undefined;
  const hash = secretHash(token);
  const { rows } = await client.query(
    'UPDATE tokens SET uses_left = uses_left - 1 WHERE hash = $1 AND expires_at > now() AND uses_left > 0 RETURNING id, hash, pool',
    [hash],
  );
  const row = rows[0];
  if (row === undefined || !sameHash(row.hash, hash)) return undefined;
  return { id: row.id, pool: row.pool, hash };
}
