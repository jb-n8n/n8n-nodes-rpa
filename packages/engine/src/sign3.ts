import type { KeyObject } from 'node:crypto';
import { FIRST_STEP_GOTO } from './messages.js';
import { TEXT_LIMITS as LIMITS } from './document-limits.js';
import { documentStart, nameAndVersion, scriptHash } from './sign.js';
import { STATEMENT_SENTENCES, StatementError } from './sign3-errors.js';
import {
  CLOCK_SKEW_SECONDS, ENVELOPE_PREFIX, HEX64, KID, MAX_CANDIDATE_KEYS, MAX_ENVELOPE_LENGTH, MAX_STATEMENT_BYTES, MAX_TRUSTED_KEYS, SIGNATURE_BYTES,
  SIGNED_PREFIX, STATEMENT_DOMAIN, type PrivateKeyInput, type PublicKeyInput, type StatementCheck, type StatementFields, type StatementRefusal,
  type StepsStatement, type VerifyOptions, type VerifyStepsOptions,
} from './sign3-format.js';
import { ed25519Sign, fingerprintOfSpki, spkiOf, strictBase64url, usableKey, verifyWith } from './sign3-keys.js';
import { portableHashWith, startOf } from './sign3-portable-hash.js';
import { parseStatement, statementBytes, text } from './sign3-statement.js';

/**
 * pw-steps/3: an approver's Ed25519 key signs a statement about one step document, and every run verifies it with the
 * public keys the instance trusts.
 *
 * Signed bytes: `pw-steps/3\n` followed by the statement as canonical JSON (sign.ts `canonicalize`: object keys sorted
 * by UTF-16 code unit, no whitespace, strings and integers as JSON.stringify writes them; for the values a statement
 * may hold this is RFC 8785 JCS). The statement also names its domain (`d`), so the bytes say what they are twice.
 * A pw-steps/2 MAC is HMAC-SHA-256 over newline-joined fields under another domain and is stored as 64 hex digits; the
 * envelope below is neither, so neither scheme verifies the other's signatures.
 *
 * Envelope (the value of the `signature` column): `pw3.<kid>.<base64url statement>.<base64url signature>`, unpadded
 * base64url in its one canonical form. The kid is a label for people and is never used to pick a key: verification
 * tries the candidate public keys whose fingerprints are trusted and reports the fingerprint of the one that verified.
 * The envelope's kid must equal the signed one, so the envelope has exactly one valid spelling.
 *
 * Verification accepts only statement bytes that are exactly the canonical JSON of a statement with the known fields:
 * duplicate keys, other key orders, whitespace, other number or string spellings, unknown fields and bytes that are
 * not UTF-8 all refuse.
 */

// The scheme's parts, each in its own file: its constants and types (sign3-format.ts), its errors (sign3-errors.ts),
// Ed25519 keys (sign3-keys.ts), the statement (sign3-statement.ts) and portableHash (sign3-portable-hash.ts). This module
// is the public API: it re-exports what they offer callers and holds statementFor, signing and verification.
export {
  CLOCK_SKEW_SECONDS, ENVELOPE_PREFIX, MAX_APPROVAL_DAYS, MAX_CANDIDATE_KEYS, MAX_ENVELOPE_LENGTH, MAX_KID, MAX_SECONDS, MAX_STATEMENT_BYTES,
  MAX_TRUSTED_KEYS, STATEMENT_DOMAIN, type PrivateKeyInput, type PublicKeyInput, type StatementCheck, type StatementFields, type StatementRefusal,
  type StepsStatement, type TrustedKeys, type VerifyOptions, type VerifyStepsOptions,
} from './sign3-format.js';
export { KeyInputError, StatementError, type KeyInputErrorCode, type StatementErrorCode } from './sign3-errors.js';
export { curveValidationCount, ed25519Sign, ed25519Verify, keyFingerprintOf } from './sign3-keys.js';
export { hostView, portableForm, portableHash, readsAsHost, withoutIgnoredCodePoints } from './sign3-portable-hash.js';

// ---------------------------------------------------------------------------------------------------------------------
// The statement for a step document

/** A step document's name, version, hash, portableHash and bound start, parsing it once. Throws StatementError. */
function documentFacts(raw: unknown): Pick<StepsStatement, 'name' | 'version' | 'hash' | 'portableHash'> & { start: string } {
  const nv = nameAndVersion(raw);
  if (!nv) throw new StatementError('document');
  // Before the parse, which refuses such a name with the same sentence: the error keeps naming the field.
  if (!text(nv.name, 1, LIMITS.name)) throw new StatementError('name');
  let start: ReturnType<typeof documentStart>;
  try {
    start = startOf(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new StatementError('document', message === FIRST_STEP_GOTO ? FIRST_STEP_GOTO : `${STATEMENT_SENTENCES.document} ${message}`);
  }
  return { name: nv.name, version: nv.version, hash: scriptHash(raw), portableHash: portableHashWith(raw, start), start: start.bound };
}

/**
 * The statement for a step document: name, version, hash, portableHash and bind.start come from the document (which
 * must parse and have a start of its own), the rest from `fields`. Throws StatementError, whose code names the field
 * and whose message states its limit.
 */
export function statementFor(raw: unknown, fields: StatementFields): StepsStatement {
  const doc = documentFacts(raw);
  const statement: StepsStatement = {
    d: STATEMENT_DOMAIN,
    kid: fields.kid,
    name: doc.name,
    version: doc.version,
    hash: doc.hash,
    portableHash: doc.portableHash,
    bind: { start: doc.start, siteLogin: fields.siteLogin ?? '', instance: fields.instance },
    by: fields.by,
    at: fields.at,
    exp: fields.exp,
    ai: { repair: fields.ai?.repair, pictures: fields.ai?.pictures },
  };
  if (fields.rebound !== undefined) {
    const r = fields.rebound;
    statement.rebound = { kid: r.kid, fp: r.fp, by: r.by, at: r.at, start: r.start, siteLogin: r.siteLogin, instance: r.instance };
  }
  if (fields.restoredFrom !== undefined) statement.restoredFrom = fields.restoredFrom;
  if (fields.migratedFrom !== undefined) statement.migratedFrom = fields.migratedFrom;
  statementBytes(statement);
  return statement;
}

// ---------------------------------------------------------------------------------------------------------------------
// Sign and verify

/** The envelope `pw3.<kid>.<statement>.<signature>`. Throws StatementError, or KeyInputError for the key. */
export function signStatement(statement: StepsStatement, privateKey: PrivateKeyInput): string {
  const bytes = statementBytes(statement);
  const signature = ed25519Sign(privateKey, Buffer.concat([SIGNED_PREFIX, bytes]));
  return `${ENVELOPE_PREFIX}${statement.kid}.${bytes.toString('base64url')}.${signature.toString('base64url')}`;
}

type ReadOptions = { keys: unknown[]; trusted: ReadonlySet<string> | 'any-candidate'; now: number };

/** The options, each read once; a refusal for anything that cannot be read or is not the declared type. */
function readOptions(opts: unknown): ReadOptions | 'invalid_argument' | 'too_many_keys' {
  try {
    if (typeof opts !== 'object' || opts === null) return 'invalid_argument';
    const { keys, trusted, now } = opts as Record<string, unknown>;
    let nowSeconds: number;
    if (now === undefined) nowSeconds = Math.floor(Date.now() / 1000);
    else if (now instanceof Date) {
      const ms = now.getTime();
      if (!Number.isFinite(ms)) return 'invalid_argument';
      nowSeconds = Math.floor(ms / 1000);
    } else return 'invalid_argument';
    if (!Array.isArray(keys)) return 'invalid_argument';
    const count = keys.length;
    if (!Number.isSafeInteger(count)) return 'invalid_argument';
    if (count > MAX_CANDIDATE_KEYS) return 'too_many_keys';
    // A counted copy into a fresh array: slice would use the array's species constructor, which a caller can set.
    const list: unknown[] = [];
    for (let i = 0; i < count; i++) list.push(keys[i]);
    let trustedSet: ReadonlySet<string> | 'any-candidate';
    if (trusted === 'any-candidate') {
      trustedSet = 'any-candidate';
    } else {
      if (typeof trusted !== 'object' || trusted === null || typeof (trusted as Iterable<unknown>)[Symbol.iterator] !== 'function') return 'invalid_argument';
      const set = new Set<string>();
      let read = 0;
      for (const fp of trusted as Iterable<unknown>) {
        if (++read > MAX_TRUSTED_KEYS || typeof fp !== 'string' || !HEX64.test(fp)) return 'invalid_argument';
        set.add(fp);
      }
      trustedSet = set;
    }
    return { keys: list, trusted: trustedSet, now: nowSeconds };
  } catch {
    return 'invalid_argument';
  }
}

const refuse = (reason: StatementRefusal, unusableKeys = 0): StatementCheck => ({ ok: false, reason, unusableKeys });

function verifyRead(envelope: unknown, o: ReadOptions): StatementCheck {
  // Candidates: fingerprint first, from bytes alone; the curve check (cached) only for trusted ones here.
  let unusable = 0;
  const trusted: Array<{ key: KeyObject; fingerprint: string }> = [];
  const untrusted: Array<{ der: Buffer; fingerprint: string }> = [];
  for (const candidate of o.keys) {
    let der: Buffer;
    try {
      der = spkiOf(candidate as PublicKeyInput);
    } catch {
      unusable++;
      continue;
    }
    const fingerprint = fingerprintOfSpki(der);
    if (o.trusted === 'any-candidate' || o.trusted.has(fingerprint)) {
      const key = usableKey(der, fingerprint);
      if (key) trusted.push({ key, fingerprint });
      else unusable++;
    } else {
      untrusted.push({ der, fingerprint });
    }
  }

  if (typeof envelope !== 'string' || envelope.length > MAX_ENVELOPE_LENGTH || !envelope.startsWith(ENVELOPE_PREFIX)) return refuse('envelope_malformed', unusable);
  const parts = envelope.slice(ENVELOPE_PREFIX.length).split('.');
  if (parts.length !== 3) return refuse('envelope_malformed', unusable);
  const [kid, body, sig] = parts;
  if (!KID.test(kid)) return refuse('envelope_malformed', unusable);
  const bytes = strictBase64url(body);
  const signature = strictBase64url(sig);
  if (!bytes || bytes.length > MAX_STATEMENT_BYTES || !signature || signature.length !== SIGNATURE_BYTES) return refuse('envelope_malformed', unusable);

  const message = Buffer.concat([SIGNED_PREFIX, bytes]);
  const signer = trusted.find((c) => verifyWith(c.key, message, signature));
  if (!signer) {
    // Only to say why: an untrusted key is never accepted.
    let byUntrusted = false;
    for (const c of untrusted) {
      const key = usableKey(c.der, c.fingerprint);
      if (!key) unusable++;
      else if (!byUntrusted && verifyWith(key, message, signature)) byUntrusted = true;
    }
    return refuse(byUntrusted ? 'key_untrusted' : 'signature_invalid', unusable);
  }

  const statement = parseStatement(bytes);
  if (!statement || statement.kid !== kid) return refuse('statement_invalid', unusable);
  if (statement.at > o.now + CLOCK_SKEW_SECONDS) return refuse('statement_not_yet_valid', unusable);
  if (!(o.now < statement.exp)) return refuse('statement_expired', unusable);
  return { ok: true, statement, fingerprint: signer.fingerprint, unusableKeys: unusable };
}

/**
 * Verifies an envelope, in this order: the options (invalid_argument, too_many_keys); the envelope's shape and size
 * (envelope_malformed); a valid signature by a candidate whose fingerprint is trusted, whatever the kid says
 * (signature_invalid, or key_untrusted when only an untrusted candidate verified it); the statement's bytes are the
 * canonical form of a valid statement whose kid is the envelope's (statement_invalid); `at` not after now plus
 * CLOCK_SKEW_SECONDS (statement_not_yet_valid); now before `exp` (statement_expired). The candidates are what the
 * caller found (a verify credential, which a workflow editor may choose); `trusted` is what decides. It does not
 * compare the statement with a step document or a run: verifySignedSteps does. Never throws.
 */
export function verifyStatement(envelope: string, opts: VerifyOptions): StatementCheck {
  const o = readOptions(opts);
  return typeof o === 'string' ? refuse(o) : verifyRead(envelope, o);
}

/**
 * verifyStatement, then the statement must describe this step document (its hash, portableHash, name, version and
 * start: steps_mismatch) and the run (the attached Site Login and the instance: bind_mismatch). What the caller still
 * checks: revoked versions. Never throws.
 */
export function verifySignedSteps(raw: unknown, envelope: string, opts: VerifyStepsOptions): StatementCheck {
  const o = readOptions(opts);
  if (typeof o === 'string') return refuse(o);
  let siteLogin: unknown;
  let instance: unknown;
  try {
    ({ siteLogin, instance } = opts);
  } catch {
    return refuse('invalid_argument');
  }
  if (typeof siteLogin !== 'string' || typeof instance !== 'string') return refuse('invalid_argument');
  const checked = verifyRead(envelope, o);
  if (!checked.ok) return checked;
  const s = checked.statement;
  let doc: ReturnType<typeof documentFacts>;
  try {
    doc = documentFacts(raw);
  } catch {
    return refuse('steps_mismatch', checked.unusableKeys);
  }
  const sameSteps = doc.hash === s.hash && doc.portableHash === s.portableHash && doc.name === s.name && doc.version === s.version && doc.start === s.bind.start;
  if (!sameSteps) return refuse('steps_mismatch', checked.unusableKeys);
  if (s.bind.siteLogin !== siteLogin || s.bind.instance !== instance) return refuse('bind_mismatch', checked.unusableKeys);
  return checked;
}
