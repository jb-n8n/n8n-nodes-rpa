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
 * The client key a worker presented (the bare rpa_ck_… of `Authorization: Bearer`), looked up by its hash: its id,
 * name and scopes (`pools` and `queues`, the names as stored; compare them without ASCII case, names.mjs), or
 * undefined when it is malformed, unknown, revoked or expired. A malformed key is refused without a query.
 * @param {{ query: Function }} db the pool (or a client in a transaction)
 * @param {unknown} presentedKey
 * @returns {Promise<{ id: string, name: string, pools: string[], queues: string[] } | undefined>}
 */
export async function lookupClientKey(db, presentedKey) {
  if (!isSecret('clientKey', presentedKey)) return undefined;
  const hash = secretHash(presentedKey);
  const { rows } = await db.query(
    'SELECT id, hash, name, pools, queues FROM client_keys WHERE hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())',
    [hash],
  );
  const row = rows[0];
  if (row === undefined || !sameHash(row.hash, hash)) return undefined;
  return { id: row.id, name: row.name, pools: [...row.pools], queues: [...row.queues] };
}
