import nodeCrypto, { createHash, createPrivateKey, createPublicKey, KeyObject, sign } from 'node:crypto';
import { FIRST_STEP_GOTO } from './messages.js';
import { canonicalize, documentStart, MAC_DOMAIN, nameAndVersion, scriptHash } from './sign.js';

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
export const STATEMENT_DOMAIN = 'pw-steps/3';
export const ENVELOPE_PREFIX = 'pw3.';
/**
 * The largest statement verified or signed, in bytes of canonical JSON. Every statement whose fields are valid fits:
 * the worst case (every text field at its limit in 3-byte UTF-8 characters, every optional field present, every
 * number at its largest) is 12,214 bytes (test/sign3.test.ts builds it).
 */
export const MAX_STATEMENT_BYTES = 16_384;
/** More candidate keys than this is a configuration error, not something to try one by one. */
export const MAX_CANDIDATE_KEYS = 64;
/** More trusted fingerprints than this is a configuration error. */
export const MAX_TRUSTED_KEYS = 1024;
/** The longest kid. */
export const MAX_KID = 64;
/** The latest time a statement may carry, in seconds: 2286-11-20. A time in milliseconds (about 1.7e12) is refused. */
export const MAX_SECONDS = 9_999_999_999;
/** The longest an approval may last, from `at` to `exp`. */
export const MAX_APPROVAL_DAYS = 3660;
/** How far in the future `at` may be when a run verifies it, for clocks that differ. */
export const CLOCK_SKEW_SECONDS = 300;
const SIGNATURE_BYTES = 64;
const b64uLength = (bytes: number) => Math.ceil((bytes * 4) / 3);
/** The longest envelope: prefix, kid, statement and signature with their dots. Anything longer refuses before decoding. */
export const MAX_ENVELOPE_LENGTH = ENVELOPE_PREFIX.length + MAX_KID + 1 + b64uLength(MAX_STATEMENT_BYTES) + 1 + b64uLength(SIGNATURE_BYTES);

const SIGNED_PREFIX = Buffer.from(`${STATEMENT_DOMAIN}\n`, 'utf8');
const PORTABLE_DOMAIN = `${STATEMENT_DOMAIN} portable\n`;
const KID = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_KID}}$`);
const HEX64 = /^[0-9a-f]{64}$/;

/** What an approver signs. Times are whole seconds since 1970-01-01T00:00:00Z. */
export interface StepsStatement {
  d: typeof STATEMENT_DOMAIN;
  /** Label of the signing key. Signed, shown, never trusted to choose a key. */
  kid: string;
  name: string;
  version: number;
  /** scriptHash of the step document. */
  hash: string;
  /** portableHash of the step document. */
  portableHash: string;
  /**
   * start: the document's start host (or `desktop app <exe>`); siteLogin: the Site Login credential id, '' for none;
   * instance: the id of the instance the approval is for, '' for not bound to one.
   */
  bind: { start: string; siteLogin: string; instance: string };
  /** The approver. */
  by: string;
  at: number;
  exp: number;
  /** What the approver allowed for repairs: AI repair, and pictures sent to the model. */
  ai: { repair: boolean; pictures: boolean };
  /** The source approval of steps brought from another instance and bound here (fp: keyFingerprintOf the source key). */
  rebound?: { kid: string; fp: string; by: string; at: number; start: string; siteLogin: string; instance: string };
  /** The version whose steps this version restores. */
  restoredFrom?: number;
  /** Re-signed from an approval of the older scheme, steps unchanged. */
  migratedFrom?: typeof MAC_DOMAIN;
}

/** What statementFor takes from the caller; the rest comes from the step document. */
export interface StatementFields {
  kid: string;
  siteLogin?: string;
  /** The id of the instance the approval is for (n8n's instance id), '' for not bound to one. */
  instance: string;
  by: string;
  at: number;
  exp: number;
  ai: { repair: boolean; pictures: boolean };
  rebound?: StepsStatement['rebound'];
  restoredFrom?: number;
  migratedFrom?: typeof MAC_DOMAIN;
}

/** A public key: a KeyObject, an SPKI PEM (`BEGIN PUBLIC KEY`), SPKI DER bytes, or a JWK (`kty: OKP, crv: Ed25519, x`). */
export type PublicKeyInput = KeyObject | string | Uint8Array | JsonWebKey;
/** A private key: a KeyObject, a PKCS#8 PEM (`BEGIN PRIVATE KEY`), PKCS#8 DER bytes, or a JWK with `d`. */
export type PrivateKeyInput = KeyObject | string | Uint8Array | JsonWebKey;

/**
 * Which keys a verification may accept: SHA-256 fingerprints (keyFingerprintOf, 64 lowercase hex), or
 * `'any-candidate'` on an instance without a policy, where every candidate the caller passes is accepted.
 */
export type TrustedKeys = Iterable<string> | 'any-candidate';
export interface VerifyOptions {
  /** Candidate public keys, for example those of the verify credential. At most MAX_CANDIDATE_KEYS. */
  keys: readonly PublicKeyInput[];
  trusted: TrustedKeys;
  /** The time to verify at; now when absent. */
  now?: Date;
}
export interface VerifyStepsOptions extends VerifyOptions {
  /** The Site Login credential id the run has attached, '' for none. */
  siteLogin: string;
  /** The id of the instance the run is on, '' when it has none. */
  instance: string;
}

/**
 * Why a verification refused:
 * - invalid_argument: the options are not what the signature says (a `now` that is not a valid Date, a key list or
 *   trusted set that cannot be read, a malformed fingerprint, a siteLogin or instance that is not a string);
 * - too_many_keys: more than MAX_CANDIDATE_KEYS candidates;
 * - envelope_malformed: not a pw3 envelope in its one canonical form, or too large;
 * - signature_invalid: no candidate verified the signature;
 * - key_untrusted: only a candidate whose fingerprint is not trusted verified it;
 * - statement_invalid: the signed bytes are not the canonical form of a valid statement, or name another kid;
 * - statement_not_yet_valid: `at` is more than CLOCK_SKEW_SECONDS after now;
 * - statement_expired: now is at or after `exp`;
 * - steps_mismatch: the statement does not describe this step document (verifySignedSteps);
 * - bind_mismatch: the run's Site Login or instance is not the bound one (verifySignedSteps).
 */
export type StatementRefusal =
  | 'invalid_argument' | 'too_many_keys' | 'envelope_malformed' | 'signature_invalid' | 'key_untrusted' | 'statement_invalid'
  | 'statement_not_yet_valid' | 'statement_expired' | 'steps_mismatch' | 'bind_mismatch';
/**
 * unusableKeys: candidates that are not usable Ed25519 public keys (not in an accepted form, or not a valid point of
 * large order), for telling an operator that a configured key is broken. Untrusted candidates are checked only when
 * no trusted one verified.
 */
export type StatementCheck =
  | { ok: true; statement: StepsStatement; /** keyFingerprintOf the candidate key that verified. */ fingerprint: string; unusableKeys: number }
  | { ok: false; reason: StatementRefusal; unusableKeys: number };

// ---------------------------------------------------------------------------------------------------------------------
// Errors a person can act on

export type StatementErrorCode =
  | 'document' | 'statement' | 'size' | 'kid' | 'name' | 'version' | 'hash' | 'portableHash' | 'bind.start' | 'bind.siteLogin'
  | 'bind.instance' | 'by' | 'at' | 'exp' | 'ai' | 'rebound' | 'rebound.kid' | 'rebound.fp' | 'rebound.by' | 'rebound.at'
  | 'rebound.start' | 'rebound.siteLogin' | 'rebound.instance' | 'restoredFrom' | 'migratedFrom';

const NO_CONTROLS = 'with no control characters';
const STATEMENT_SENTENCES: Record<StatementErrorCode, string> = {
  document: 'Only a step document with a name, a version and a start of its own can be signed.',
  statement: 'The statement has fields that pw-steps/3 does not sign, or lacks one it must have.',
  size: `The statement is larger than ${MAX_STATEMENT_BYTES.toLocaleString('en-US')} bytes and cannot be signed.`,
  kid: `The key id must be 1 to ${MAX_KID} letters, digits, "-" or "_" to be signed.`,
  name: `The bot's name must be 1 to 1,024 characters ${NO_CONTROLS} to be signed.`,
  version: "The bot's version must be a whole number from 1 to 9,007,199,254,740,991 to be signed.",
  hash: 'The steps hash must be 64 lowercase hexadecimal digits to be signed.',
  portableHash: 'The portable steps hash must be 64 lowercase hexadecimal digits to be signed.',
  'bind.start': `The start (the start URL's host, or "desktop app" and the app) must be 1 to 512 characters ${NO_CONTROLS} to be signed.`,
  'bind.siteLogin': `The Site Login credential id must be at most 256 characters ${NO_CONTROLS} to be signed.`,
  'bind.instance': `The instance id must be at most 128 characters ${NO_CONTROLS} to be signed.`,
  by: `The approver must be 1 to 512 characters ${NO_CONTROLS} to be signed.`,
  at: 'The approval time must be whole seconds since 1970, at most 9,999,999,999, to be signed (a time in milliseconds is too large).',
  exp: `The expiry must be whole seconds after the approval time and at most ${MAX_APPROVAL_DAYS.toLocaleString('en-US')} days after it to be signed.`,
  ai: 'The AI choices (repair, pictures) must each be true or false to be signed.',
  rebound: 'The source approval of moved steps must have exactly a key id, key fingerprint, approver, time, start, Site Login and instance to be signed.',
  'rebound.kid': `The source approval's key id must be 1 to ${MAX_KID} letters, digits, "-" or "_" to be signed.`,
  'rebound.fp': "The source approval's key fingerprint must be 64 lowercase hexadecimal digits to be signed.",
  'rebound.by': `The source approval's approver must be 1 to 512 characters ${NO_CONTROLS} to be signed.`,
  'rebound.at': "The source approval's time must be whole seconds since 1970, no later than this approval's, to be signed.",
  'rebound.start': `The source approval's start must be 1 to 512 characters ${NO_CONTROLS} to be signed.`,
  'rebound.siteLogin': `The source approval's Site Login credential id must be at most 256 characters ${NO_CONTROLS} to be signed.`,
  'rebound.instance': `The source approval's instance id must be at most 128 characters ${NO_CONTROLS} to be signed.`,
  restoredFrom: 'The restored version must be a whole number from 1 to one below this version to be signed.',
  migratedFrom: 'A migrated approval can only come from pw-steps/2.',
};

/** A statement that cannot be signed; `code` names the field, the message states its limit. */
export class StatementError extends Error {
  readonly code: StatementErrorCode;
  constructor(code: StatementErrorCode, message: string = STATEMENT_SENTENCES[code]) {
    super(message);
    this.name = 'StatementError';
    this.code = code;
  }
}

export type KeyInputErrorCode = 'public_key_invalid' | 'public_key_unusable' | 'private_key_invalid';
const KEY_SENTENCES: Record<KeyInputErrorCode, string> = {
  public_key_invalid: 'This is not an Ed25519 public key: give one PEM block (BEGIN PUBLIC KEY), its DER bytes, or a JWK with kty OKP, crv Ed25519 and x.',
  public_key_unusable: 'This Ed25519 public key cannot be used: it is not a valid curve point of large order, so it could verify forged signatures.',
  private_key_invalid: 'This is not an Ed25519 private key: give one PKCS#8 PEM block (BEGIN PRIVATE KEY), its DER bytes, or a JWK with d.',
};

/** A key that is not accepted. The message is fixed: nothing from the crypto library reaches the caller. */
export class KeyInputError extends Error {
  readonly code: KeyInputErrorCode;
  constructor(code: KeyInputErrorCode) {
    super(KEY_SENTENCES[code]);
    this.name = 'KeyInputError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Ed25519 public keys
//
// Node (OpenSSL) imports any 32 bytes as an Ed25519 public key, including encodings that are not canonical and points
// of small order (orders 1, 2, 4 and 8). A small-order key verifies forged signatures: with A of small order, [k]A
// takes at most 8 values whatever the message, so one (R, S) verifies a large share of all messages. The arithmetic
// below refuses such keys before they are used. It runs once per key (the result is cached by fingerprint).

/** The fixed 12-byte SubjectPublicKeyInfo header of an Ed25519 key (RFC 8410 §4); the 32-byte key follows. */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SPKI_LENGTH = SPKI_PREFIX.length + 32;
const MAX_KEY_TEXT = 4096;

/** RFC 8032 §5.1: p = 2^255 - 19. */
const P = 2n ** 255n - 19n;
const mod = (a: bigint) => {
  const r = a % P;
  return r >= 0n ? r : r + P;
};
function pow(base: bigint, exp: bigint): bigint {
  let r = 1n;
  let b = mod(base);
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
  }
  return r;
}
const inv = (a: bigint) => pow(a, P - 2n);
/** RFC 8032 §5.1: d = -121665/121666 mod p. */
const D = mod(-121665n * inv(121666n));
/** RFC 8032 §5.1.3 step 3: sqrt(-1) = 2^((p-1)/4) mod p. */
const SQRT_M1 = pow(2n, (P - 1n) / 4n);
/** RFC 8032 §5.1: the order L of the base point. */
const L = (1n << 252n) + 27742317777372353535851937790883648493n;

let curveValidations = 0;
/** How many keys have gone through the curve arithmetic (tests use it to check the cache). */
export const curveValidationCount = (): number => curveValidations;

/** RFC 8032 §5.1.3 point decoding, refusing what it refuses: y ≥ p, no square root, x = 0 with the sign bit set. */
function decodePoint(raw: Buffer): [bigint, bigint] | undefined {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(raw[i]);
  const sign = y >> 255n;
  y &= (1n << 255n) - 1n;
  if (y >= P) return undefined; // step 1
  const y2 = (y * y) % P;
  const x2 = mod((y2 - 1n) * inv(mod(D * y2 + 1n))); // step 2: x^2 = (y^2 - 1) / (d y^2 + 1)
  let x = pow(x2, (P + 3n) / 8n);
  if (mod(x * x - x2) !== 0n) x = (x * SQRT_M1) % P; // step 3
  if (mod(x * x - x2) !== 0n) return undefined;
  // Step 4. Also covered by isLargeOrderPoint: the only points with x = 0 (y = 1 and y = -1) have small order.
  if (x === 0n && sign === 1n) return undefined;
  if ((x & 1n) !== sign) x = P - x;
  return [x, y];
}

/** RFC 8032 §5.1.4 point addition (a = -1), in affine coordinates; complete on edwards25519. */
function add([x1, y1]: [bigint, bigint], [x2, y2]: [bigint, bigint]): [bigint, bigint] {
  const t = (((((D * x1) % P) * x2) % P) * ((y1 * y2) % P)) % P;
  return [mod((x1 * y2 + y1 * x2) * inv(mod(1n + t))), mod((y1 * y2 + x1 * x2) * inv(mod(1n - t)))];
}

/** A canonical encoding of a curve point of large order: the cofactor is 8, so a small-order point P has [8]P = 0. */
function isLargeOrderPoint(raw: Buffer): boolean {
  curveValidations++;
  let pt = decodePoint(raw);
  if (!pt) return false;
  for (let i = 0; i < 3; i++) pt = add(pt, pt);
  return !(pt[0] === 0n && pt[1] === 1n);
}

/**
 * The y-coordinates of the eight small-order points, as encoded (sign bit clear), including the non-canonical y = p and
 * y = p + 1. The same list libsodium refuses (ge25519_has_small_order). Used for the signature's R, which changes with
 * every signature and is checked by bytes, without curve arithmetic.
 */
const SMALL_ORDER_Y = [
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
].map((hex) => Buffer.from(hex, 'hex'));

/** R, the first half of a signature: a canonical y (y < p) that is not a small-order point. */
function acceptableR(signature: Uint8Array): boolean {
  const r = Buffer.from(signature.subarray(0, 32));
  r[31] &= 0x7f;
  // y ≥ p exactly when the bytes are ed..ff, then 30 × ff, then 7f (little-endian).
  if (r[31] === 0x7f && r[0] >= 0xed && r.subarray(1, 31).every((b) => b === 0xff)) return false;
  return !SMALL_ORDER_Y.some((y) => y.equals(r));
}

/** S, the second half of a signature, below the group order (RFC 8032 §5.1.7), so a signature has one form. */
function canonicalS(signature: Uint8Array): boolean {
  let s = 0n;
  for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(signature[i]);
  return s < L;
}

function strictBase64url(s: string): Buffer | undefined {
  // The length test is also covered by the round trip below: no byte string encodes to a length of 4n + 1.
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) return undefined;
  const bytes = Buffer.from(s, 'base64url');
  return bytes.toString('base64url') === s ? bytes : undefined;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));

/**
 * The DER bytes of exactly one PEM block with this label, as a credential field may hold it: on one line or several,
 * with LF, CRLF or CR line ends or literal `\n` sequences, spaces anywhere in the body; nothing else around it, and the
 * base64 in its canonical form.
 */
function pemBody(text: string, label: 'PUBLIC KEY' | 'PRIVATE KEY'): Buffer | undefined {
  if (text.length > MAX_KEY_TEXT) return undefined;
  const normalized = text.replace(/\\r\\n|\\n|\\r/g, '\n').trim();
  const m = new RegExp(`^-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]*)-----END ${label}-----$`).exec(normalized);
  if (!m) return undefined;
  const body = m[1].replace(/\s+/g, '');
  if (body === '') return undefined;
  const der = Buffer.from(body, 'base64');
  return der.toString('base64') === body ? der : undefined;
}

/** The 44-byte SPKI DER of a public key in any accepted form, without curve arithmetic. Throws public_key_invalid. */
function spkiOf(input: PublicKeyInput): Buffer {
  let der: Buffer | undefined;
  try {
    if (input instanceof KeyObject) {
      if (input.type === 'public' && input.asymmetricKeyType === 'ed25519') der = input.export({ format: 'der', type: 'spki' });
    } else if (typeof input === 'string') {
      der = pemBody(input, 'PUBLIC KEY');
    } else if (input instanceof Uint8Array) {
      der = Buffer.from(input);
    } else if (isPlainObject(input)) {
      const jwk = input as Record<string, unknown>;
      const raw = typeof jwk.x === 'string' ? strictBase64url(jwk.x) : undefined;
      if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && !('d' in jwk) && raw?.length === 32) der = Buffer.concat([SPKI_PREFIX, raw]);
    }
  } catch {
    der = undefined;
  }
  // The prefix test is also covered by usableKey: createPublicKey and the ed25519 type check refuse any other 44 bytes.
  if (!der || der.length !== SPKI_LENGTH || !der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) throw new KeyInputError('public_key_invalid');
  return der;
}

const fingerprintOfSpki = (der: Buffer) => createHash('sha256').update(der).digest('hex');

/** Validated keys by fingerprint: a KeyObject, or null for a key that is refused. Oldest out first. */
const KEY_CACHE = new Map<string, KeyObject | null>();
const KEY_CACHE_SIZE = 256;

/** The KeyObject for these SPKI bytes when they are a usable Ed25519 key, else null. Cached. */
function usableKey(der: Buffer, fingerprint: string): KeyObject | null {
  const cached = KEY_CACHE.get(fingerprint);
  if (cached !== undefined) return cached;
  let key: KeyObject | null = null;
  if (isLargeOrderPoint(der.subarray(SPKI_PREFIX.length))) {
    try {
      key = createPublicKey({ key: der, format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== 'ed25519') key = null;
    } catch {
      key = null;
    }
  }
  if (KEY_CACHE.size >= KEY_CACHE_SIZE) KEY_CACHE.delete(KEY_CACHE.keys().next().value as string);
  KEY_CACHE.set(fingerprint, key);
  return key;
}

/** The usable public key and its fingerprint. Throws KeyInputError. */
function publicKeyOf(input: PublicKeyInput): { key: KeyObject; fingerprint: string } {
  const der = spkiOf(input);
  const fingerprint = fingerprintOfSpki(der);
  const key = usableKey(der, fingerprint);
  if (!key) throw new KeyInputError('public_key_unusable');
  return { key, fingerprint };
}

function privateKeyOf(input: PrivateKeyInput): KeyObject {
  let key: KeyObject | undefined;
  try {
    if (input instanceof KeyObject) {
      key = input;
    } else if (typeof input === 'string') {
      const der = pemBody(input, 'PRIVATE KEY');
      if (der) key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    } else if (input instanceof Uint8Array) {
      key = createPrivateKey({ key: Buffer.from(input), format: 'der', type: 'pkcs8' });
    } else if (isPlainObject(input) && typeof (input as Record<string, unknown>).d === 'string') {
      key = createPrivateKey({ key: input as JsonWebKey, format: 'jwk' });
    }
  } catch {
    key = undefined;
  }
  if (!key || key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new KeyInputError('private_key_invalid');
  return key;
}

/**
 * SHA-256, lowercase hex, of the key's SubjectPublicKeyInfo DER (RFC 8410: 12 fixed bytes, then the 32-byte key), the
 * same for its PEM, DER, JWK and KeyObject forms. It is what `openssl pkey -pubin -in key.pem -outform DER | openssl
 * dgst -sha256` prints, and what the instance policy lists as a trusted key. Throws KeyInputError for a key that is
 * not an Ed25519 public key in an accepted form (public_key_invalid) or not a usable point (public_key_unusable).
 */
export function keyFingerprintOf(publicKey: PublicKeyInput): string {
  return publicKeyOf(publicKey).fingerprint;
}

/** RFC 8032 Ed25519 signature of `message` (64 bytes). Throws KeyInputError when the key is not an Ed25519 private key. */
export function ed25519Sign(privateKey: PrivateKeyInput, message: Uint8Array): Buffer {
  return sign(null, message, privateKeyOf(privateKey));
}

/** RFC 8032 verification plus: 64 bytes, S < L, R canonical and not of small order. */
function verifyWith(key: KeyObject, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return signature.length === SIGNATURE_BYTES && canonicalS(signature) && acceptableR(signature) && nodeCrypto.verify(null, message, key, signature);
  } catch {
    return false;
  }
}

/** True only when `signature` is a valid Ed25519 signature of `message` by this public key. Never throws. */
export function ed25519Verify(publicKey: PublicKeyInput, message: Uint8Array, signature: Uint8Array): boolean {
  let key: KeyObject;
  try {
    key = publicKeyOf(publicKey).key;
  } catch {
    return false;
  }
  return verifyWith(key, message, signature);
}

// ---------------------------------------------------------------------------------------------------------------------
// The statement

/** C0 and C1 controls, DEL, and unpaired surrogates (which UTF-8 cannot carry). */
const BAD_TEXT = /[\u0000-\u001f\u007f-\u009f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const LIMITS = { name: 1024, by: 512, start: 512, siteLogin: 256, instance: 128 } as const;
const MAX_APPROVAL_SECONDS = MAX_APPROVAL_DAYS * 86_400;

const text = (v: unknown, min: number, max: number) => typeof v === 'string' && v.length >= min && v.length <= max && !BAD_TEXT.test(v);
const seconds = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_SECONDS;
function exactKeys(o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return Object.keys(o).every((k) => required.includes(k) || optional.includes(k)) && required.every((k) => Object.hasOwn(o, k));
}

/** The first field of `value` that is not what this scheme signs, or undefined when it is a statement. */
function statementProblem(value: unknown): StatementErrorCode | undefined {
  if (!isPlainObject(value)) return 'statement';
  const s = value;
  if (!exactKeys(s, ['d', 'kid', 'name', 'version', 'hash', 'portableHash', 'bind', 'by', 'at', 'exp', 'ai'], ['rebound', 'restoredFrom', 'migratedFrom'])) {
    return 'statement';
  }
  if (s.d !== STATEMENT_DOMAIN) return 'statement';
  if (typeof s.kid !== 'string' || !KID.test(s.kid)) return 'kid';
  if (!text(s.name, 1, LIMITS.name)) return 'name';
  if (!Number.isSafeInteger(s.version) || (s.version as number) < 1) return 'version';
  if (typeof s.hash !== 'string' || !HEX64.test(s.hash)) return 'hash';
  if (typeof s.portableHash !== 'string' || !HEX64.test(s.portableHash)) return 'portableHash';
  const bind = s.bind;
  if (!isPlainObject(bind) || !exactKeys(bind, ['start', 'siteLogin', 'instance'])) return 'statement';
  if (!text(bind.start, 1, LIMITS.start)) return 'bind.start';
  if (!text(bind.siteLogin, 0, LIMITS.siteLogin)) return 'bind.siteLogin';
  if (!text(bind.instance, 0, LIMITS.instance)) return 'bind.instance';
  if (!text(s.by, 1, LIMITS.by)) return 'by';
  if (!seconds(s.at)) return 'at';
  if (!seconds(s.exp) || s.exp <= s.at || s.exp - s.at > MAX_APPROVAL_SECONDS) return 'exp';
  const ai = s.ai;
  if (!isPlainObject(ai) || !exactKeys(ai, ['repair', 'pictures']) || typeof ai.repair !== 'boolean' || typeof ai.pictures !== 'boolean') return 'ai';
  if (Object.hasOwn(s, 'rebound')) {
    const r = s.rebound;
    if (!isPlainObject(r) || !exactKeys(r, ['kid', 'fp', 'by', 'at', 'start', 'siteLogin', 'instance'])) return 'rebound';
    if (typeof r.kid !== 'string' || !KID.test(r.kid)) return 'rebound.kid';
    if (typeof r.fp !== 'string' || !HEX64.test(r.fp)) return 'rebound.fp';
    if (!text(r.by, 1, LIMITS.by)) return 'rebound.by';
    if (!seconds(r.at) || r.at > s.at) return 'rebound.at';
    if (!text(r.start, 1, LIMITS.start)) return 'rebound.start';
    if (!text(r.siteLogin, 0, LIMITS.siteLogin)) return 'rebound.siteLogin';
    if (!text(r.instance, 0, LIMITS.instance)) return 'rebound.instance';
  }
  if (Object.hasOwn(s, 'restoredFrom') && (!Number.isSafeInteger(s.restoredFrom) || (s.restoredFrom as number) < 1 || (s.restoredFrom as number) >= (s.version as number))) {
    return 'restoredFrom';
  }
  if (Object.hasOwn(s, 'migratedFrom') && s.migratedFrom !== MAC_DOMAIN) return 'migratedFrom';
  return undefined;
}

/** The canonical bytes of a valid statement; throws StatementError for an invalid or oversized one. */
function statementBytes(statement: StepsStatement): Buffer {
  const problem = statementProblem(statement);
  if (problem) throw new StatementError(problem);
  const bytes = Buffer.from(canonicalize(statement), 'utf8');
  // Also covered by the field limits in statementProblem: the largest valid statement is 12,214 bytes.
  if (bytes.length > MAX_STATEMENT_BYTES) throw new StatementError('size');
  return bytes;
}

/** The statement these bytes are the canonical form of, or undefined. */
function parseStatement(bytes: Buffer): StepsStatement | undefined {
  let value: unknown;
  try {
    // fatal and ignoreBOM are also covered by the byte comparison below: a replaced or dropped byte re-encodes differently.
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (statementProblem(value) !== undefined) return undefined;
  return Buffer.from(canonicalize(value), 'utf8').equals(bytes) ? (value as StepsStatement) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// portableHash

/**
 * Characters after which the start origin cannot go on as a longer host or a port: the WHATWG URL forbidden host code
 * points and the other C0 controls, except `:` and `@` (which continue it into a port or make it userinfo) and tab, LF
 * and CR (which the URL parser removes). `%` is not one either: the parser decodes `%2e` in a host.
 */
const ORIGIN_ENDS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f /?#\\<>[\]^|]/;
/** Characters a host name may hold, before and after it, when looking for the start host in text (lowercase). */
const HOST_BEFORE = /[a-z0-9._-]/;
const HOST_AFTER = /[a-z0-9_-]/;
/** A scheme, `://`, then up to white space or a quote: what new URL may read as an address with a host. */
const URL_LIKE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`]*/g;
/** What the URL parser may read as a numeric host: up to four dotted decimal, octal or hex parts, or a bracketed IPv6. */
const NUMERIC_HOST = /\[[0-9A-Fa-f:.]+\]|(?:0[xX][0-9A-Fa-f]*|\d+)(?:\.(?:0[xX][0-9A-Fa-f]*|\d+)){0,3}/g;

/** `s` split at each occurrence of `origin` that is followed by the end of `s` or by ORIGIN_ENDS. */
function originSegments(s: string, origin: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let from = 0;
  for (let i = s.indexOf(origin, from); i !== -1; i = s.indexOf(origin, from)) {
    const next = s[i + origin.length];
    if (next === undefined || ORIGIN_ENDS.test(next)) {
      segments.push(s.slice(start, i));
      start = from = i + origin.length;
    } else {
      from = i + 1;
    }
  }
  segments.push(s.slice(start));
  return segments;
}

/**
 * The tagged form of a JSON value, every value tagged by its kind so that no text can imitate a marking:
 * a string is `["s", seg0, …, segN]`, the text between the N occurrences of the start origin (originSegments; one
 * segment when there is no origin); a `host` field equal to the start host is `["h"]`; a number `["n", v]`, a boolean
 * `["b", v]`, null `["z"]`, an array `["a", item…]` (an undefined item as null), an object `["o", [key, value]…]` with
 * keys sorted and undefined values left out (as scriptHash does). The value is recovered from its form by joining each
 * string's segments with the origin, so two values with one form are one value: the form is injective for a given
 * origin and host. Every text that stays literal (segments and keys) is pushed to `literals`.
 */
export function portableForm(value: unknown, origin?: string, host?: string, literals: string[] = [], key?: string): unknown {
  if (typeof value === 'string') {
    if (host !== undefined && key === 'host' && value === host) return ['h'];
    const segments = origin === undefined ? [value] : originSegments(value, origin);
    literals.push(...segments);
    return ['s', ...segments];
  }
  if (typeof value === 'number') return ['n', value];
  if (typeof value === 'boolean') return ['b', value];
  if (value === null) return ['z'];
  if (Array.isArray(value)) return ['a', ...value.map((v) => portableForm(v === undefined ? null : v, origin, host, literals))];
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => (value as Record<string, unknown>)[k] !== undefined).sort();
    literals.push(...keys);
    return ['o', ...keys.map((k) => [k, portableForm((value as Record<string, unknown>)[k], origin, host, literals, k)])];
  }
  throw new Error('portableForm: not a JSON value');
}

/**
 * Whether `text` names `hostname` (lowercase) as a host: case-insensitive, ignoring backslashes (a pattern's
 * `erp\.example\.com`), not inside a longer host name.
 */
function mentionsHost(text: string, hostname: string): boolean {
  const t = text.toLowerCase().replaceAll('\\', '');
  for (let i = t.indexOf(hostname); i !== -1; i = t.indexOf(hostname, i + 1)) {
    const before = t[i - 1];
    const after = t[i + hostname.length];
    if ((before === undefined || !HOST_BEFORE.test(before)) && (after === undefined || !HOST_AFTER.test(after))) return true;
  }
  return false;
}

/** Percent-decoded: each run of `%XX` as UTF-8, else each ASCII `%XX` alone; a malformed sequence stays as written. */
function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9A-Fa-f])/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
}

/**
 * The text as the URL parser reads a host in it: tab, CR and LF removed, percent-decoded, NFKC (full-width letters),
 * the ideographic full stops U+3002, U+FF0E and U+FF61 as `.`, ASCII lowercase.
 */
function hostView(text: string): string {
  return percentDecoded(text.replace(/[\t\n\r]/g, ''))
    .normalize('NFKC')
    .replace(/[\u3002\uff0e\uff61]/g, '.')
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * Whether a literal (text left after the start origin is marked) still refers to the start host, in any spelling the
 * URL parser reads as that host: written out, in its normalised view (hostView), as the host of a URL-like substring
 * that new URL parses, or, for an IP start, as a numeric host (`0x0a.0.0.5`, `167772165`, `10.5`, `[::1]`). A doubt
 * resolves to "refers", which only makes the document bound.
 */
function refersToHost(text: string, hostname: string): boolean {
  const flat = text.replace(/[\t\n\r]/g, '');
  const view = hostView(text);
  if (mentionsHost(text, hostname) || mentionsHost(view, hostname)) return true;
  const parsesTo = (candidate: string) => {
    try {
      return new URL(candidate).hostname === hostname;
    } catch {
      return false;
    }
  };
  for (const t of [flat, view]) {
    for (const m of t.matchAll(URL_LIKE)) if (parsesTo(m[0])) return true;
  }
  if (hostname.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    for (const t of [flat, view]) {
      for (const m of t.matchAll(NUMERIC_HOST)) if (parsesTo(`http://${m[0]}/`)) return true;
    }
  }
  return false;
}

const portableDigest = (form: unknown) => createHash('sha256').update(PORTABLE_DOMAIN).update(canonicalize(form)).digest('hex');

function portableHashWith(raw: unknown, start: { url?: URL }): string {
  if (!start.url) return portableDigest(['d', portableForm(raw)]);
  const { origin, protocol, host, hostname } = start.url;
  if (protocol !== 'http:' && protocol !== 'https:') throw new Error('the start URL is not http(s)');
  const literals: string[] = [];
  const form = portableForm(raw, origin, host, literals);
  if (literals.some((t) => refersToHost(t, hostname))) return portableDigest(['u', origin, portableForm(raw)]);
  return portableDigest(['p', protocol, form]);
}

/**
 * The document's hash without what ties it to one instance's address, so that the same steps on a test and a
 * production instance have the same portableHash and any other change gives another. SHA-256, lowercase hex, of
 * `pw-steps/3 portable\n` + canonical JSON of:
 * - a browser document: `["p", scheme, portableForm(document, start origin, start host)]`: every occurrence of the
 *   start origin (scheme, host and port, as the URL standard writes it) that ends where a host or port must end is
 *   taken out, and so is every `host` field naming the start host (a step's allowed writes, a submit's or a
 *   download's host). The scheme stays in: steps approved on https do not match the same steps on http.
 * - a browser document that still refers to the start host anywhere after that, in any spelling the URL parser reads
 *   as that host (refersToHost: `//host/…`, `HTTPS://HOST/…`, `user@host`, `host:443`, `ho%73t`, a tab inside it,
 *   full-width letters or stops, a numeric form of an IP host, the host in a sentence or an escaped pattern):
 *   `["u", start origin, portableForm(document)]`, bound to its origin, so it never matches a document on another
 *   instance. Such a document is not portable; every doubt resolves to bound.
 * - a desktop step set: `["d", portableForm(document)]`, everything kept.
 * Moving a document by replacing its start origin keeps its portableHash. Throws for a document with no start of its
 * own (FIRST_STEP_GOTO) or that does not parse.
 *
 * The format is final once released: a stored approval carries this value, so any change to what is hashed (the
 * marking, the tags, the bound rule, the domain) makes every stored approval that relies on it stop matching. The
 * golden vectors in test/sign3.test.ts pin it.
 */
export function portableHash(raw: unknown): string {
  return portableHashWith(raw, documentStart(raw));
}

/** A step document's name, version, hash, portableHash and bound start, parsing it once. Throws StatementError. */
function documentFacts(raw: unknown): Pick<StepsStatement, 'name' | 'version' | 'hash' | 'portableHash'> & { start: string } {
  const nv = nameAndVersion(raw);
  if (!nv) throw new StatementError('document');
  let start: ReturnType<typeof documentStart>;
  try {
    start = documentStart(raw);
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
