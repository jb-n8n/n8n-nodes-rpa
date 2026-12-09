// The secrets RPA Control issues: enrollment tokens (rpa_et_), client keys (rpa_ck_), the admin key (rpa_ak_). Each is
// 32 random bytes in base64url behind its type prefix, made and checked by the protocol module (newSecret,
// parseSecret). The database holds only the SHA-256 of the whole string as 64 lowercase hex (secretHash), and a
// secret is shown once, when it is made. A secret of one type is never looked up as another: a value that is not a
// well-formed secret of the expected type is refused before any query. Hashes are compared in constant time.
import { timingSafeEqual } from 'node:crypto';
import { newSecret, parseSecret, secretHash } from '../protocol/messages.mjs';

/** A new secret of a kind (a key of CONTROL_SECRET_PREFIXES) and the hash that is stored for it. */
export function issueSecret(kind) {
  const secret = newSecret(kind);
  return { secret, hash: secretHash(secret) };
}

/** Whether text is a well-formed secret of the kind. Never throws, and never says why. */
export function isSecret(kind, text) {
  try {
    parseSecret(kind, text);
    return true;
  } catch {
    return false;
  }
}

/** Whether two SHA-256 hashes in hex are the same, compared in constant time. */
export function sameHash(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * The client key a worker presented (the bare rpa_ck_… of `Authorization: Bearer`), looked up by its hash among both
 * values a key may have (client-keys.mjs): the key's id, name and scopes (`pools` and `queues`, the names as stored;
 * compare them without ASCII case, names.mjs; `audit`: an audit key, which reaches no pool or queue and only posts audit
 * events; `readOnly`: a read-only key, which reaches no pool or queue either, and `readPools`, the pools whose
 * machines and capacity it reads), and which value it was (`valueId`, and its `expiresAt` as an RFC 3339
 * time or null), or undefined when it is malformed, unknown, revoked, or a value past its expiry (one answer for all).
 * A malformed key is refused without a query.
 *
 * A read-only key's pools are not in `pools` (migration 0015 keeps them in read_pools): every route that reads `pools`
 * finds nothing it reaches, also a route added later that does not check `readOnly`. Only the routes that read
 * (machines-route.mjs, readScope) take `readPools`.
 * @param {{ query: Function }} db the pool (or a client in a transaction)
 * @param {unknown} presentedKey
 * @returns {Promise<{ id: string, name: string, pools: string[], queues: string[], audit: boolean, readOnly: boolean, readPools?: string[],
 *   valueId: string, expiresAt: string | null } | undefined>} readPools: only for a read-only key
 */
export async function lookupClientKey(db, presentedKey) {
  if (!isSecret('clientKey', presentedKey)) return undefined;
  const hash = secretHash(presentedKey);
  const { rows } = await db.query(
    `SELECT id, name, pools, queues, audit, read_pools, hash, value_id, expires_at, next_hash, next_value_id, next_expires_at FROM client_keys
      WHERE revoked_at IS NULL
        AND ((hash = $1 AND (expires_at IS NULL OR expires_at > now()))
          OR (next_hash = $1 AND (next_expires_at IS NULL OR next_expires_at > now())))`,
    [hash],
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  const readPools = row.read_pools ?? [];
  const readOnly = readPools.length > 0;
  const key = {
    id: row.id, name: row.name, pools: [...row.pools], queues: [...row.queues], audit: row.audit === true, readOnly, ...(readOnly ? { readPools: [...readPools] } : {}),
  };
  const at = (d) => (d === null ? null : d.toISOString());
  if (sameHash(row.hash, hash)) return { ...key, valueId: row.value_id, expiresAt: at(row.expires_at) };
  if (sameHash(row.next_hash, hash)) return { ...key, valueId: row.next_value_id, expiresAt: at(row.next_expires_at) };
  return undefined;
}

/**
 * Whether the client key $1 still holds with its value $2 (lookupClientKey's id and valueId): not revoked, and that value
 * one of the key's, not past its expiry. FOR KEY SHARE: a revoke or a value's revoke (client-keys.mjs, FOR UPDATE on the
 * same row) waits for the transaction that read it, and a transaction that reads it after the revoke committed finds no
 * row. The queue routes (queues.mjs) and the audit intake (audit-intake.mjs) run it first in each of their writes.
 */
export const KEY_HOLDS_SQL = `SELECT 1 AS holds FROM client_keys
  WHERE id = $1::uuid AND revoked_at IS NULL
    AND ((value_id = $2::uuid AND (expires_at IS NULL OR expires_at > now()))
      OR (next_value_id = $2::uuid AND (next_expires_at IS NULL OR next_expires_at > now())))
  FOR KEY SHARE`;
