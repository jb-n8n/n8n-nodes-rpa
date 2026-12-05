// pw-steps/3 (sign3.ts): Ed25519 keys and signatures, with the curve checks Node does not make.
import nodeCrypto, { createHash, createPrivateKey, createPublicKey, KeyObject, sign } from 'node:crypto';
import { KeyInputError } from './sign3-errors.js';
import { SIGNATURE_BYTES, type PrivateKeyInput, type PublicKeyInput } from './sign3-format.js';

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

export function strictBase64url(s: string): Buffer | undefined {
  // The length test is also covered by the round trip below: no byte string encodes to a length of 4n + 1.
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) return undefined;
  const bytes = Buffer.from(s, 'base64url');
  return bytes.toString('base64url') === s ? bytes : undefined;
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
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
export function spkiOf(input: PublicKeyInput): Buffer {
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

export const fingerprintOfSpki = (der: Buffer) => createHash('sha256').update(der).digest('hex');

/** Validated keys by fingerprint: a KeyObject, or null for a key that is refused. Oldest out first. */
const KEY_CACHE = new Map<string, KeyObject | null>();
const KEY_CACHE_SIZE = 256;

/** The KeyObject for these SPKI bytes when they are a usable Ed25519 key, else null. Cached. */
export function usableKey(der: Buffer, fingerprint: string): KeyObject | null {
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
export function verifyWith(key: KeyObject, message: Uint8Array, signature: Uint8Array): boolean {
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
