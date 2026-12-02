import { createHash, createPrivateKey, createPublicKey, KeyObject, sign, verify } from 'node:crypto';
import { FIRST_STEP_GOTO } from './messages.js';
import { canonicalize, desktopBinding, MAC_DOMAIN, scriptHash } from './sign.js';
import { isDesktopDocument, parseDesktopScript, parseScript, ScriptShapeError } from './steps/parse.js';

/**
 * pw-steps/3: an approver's Ed25519 key signs a statement about one step document, and every run verifies it with the
 * public keys it trusts.
 *
 * Signed bytes: `pw-steps/3\n` followed by the statement as canonical JSON (sign.ts `canonicalize`: object keys sorted
 * by UTF-16 code unit, no whitespace, strings and integers as JSON.stringify writes them; for the values a statement
 * may hold this is RFC 8785 JCS). The statement also names its domain (`d`), so the bytes say what they are twice.
 * A pw-steps/2 MAC is HMAC-SHA-256 over newline-joined fields under another domain and is stored as 64 hex digits; the
 * envelope below is neither, so neither scheme verifies the other's signatures.
 *
 * Envelope (the value of the `signature` column): `pw3.<kid>.<base64url statement>.<base64url signature>`, unpadded
 * base64url in its one canonical form. The kid is a label for people and is never used to pick a key: verification
 * tries every candidate public key and reports the SHA-256 fingerprint of the one that verified. The envelope's kid
 * must equal the signed one, so the envelope has exactly one valid spelling.
 *
 * Verification accepts only statement bytes that are exactly the canonical JSON of a statement with the known fields:
 * duplicate keys, other key orders, whitespace, other number or string spellings, unknown fields and bytes that are
 * not UTF-8 all refuse.
 */
export const STATEMENT_DOMAIN = 'pw-steps/3';
export const ENVELOPE_PREFIX = 'pw3.';
/** The largest statement verified or signed, in bytes of canonical JSON. Every statement whose fields fit fits. */
export const MAX_STATEMENT_BYTES = 16_384;
/** More candidate keys than this is a configuration error, not something to try one by one. */
export const MAX_CANDIDATE_KEYS = 64;
const SIGNATURE_BYTES = 64;
const b64uLength = (bytes: number) => Math.ceil((bytes * 4) / 3);
const MAX_KID = 64;
/** The longest envelope: prefix, kid, statement and signature with their dots. Anything longer refuses before decoding. */
export const MAX_ENVELOPE_LENGTH = ENVELOPE_PREFIX.length + MAX_KID + 1 + b64uLength(MAX_STATEMENT_BYTES) + 1 + b64uLength(SIGNATURE_BYTES);

const SIGNED_PREFIX = Buffer.from(`${STATEMENT_DOMAIN}\n`, 'utf8');
const PORTABLE_DOMAIN = `${STATEMENT_DOMAIN} portable\n`;

/** What an approver signs. Times are whole seconds since 1970-01-01T00:00:00Z. */
export interface StepsStatement {
  d: typeof STATEMENT_DOMAIN;
  /** Label of the signing key, `[A-Za-z0-9_-]{1,64}`. Signed, shown, never trusted to choose a key. */
  kid: string;
  name: string;
  version: number;
  /** scriptHash of the step document. */
  hash: string;
  /** portableHash of the step document. */
  portableHash: string;
  /** start: the document's start host (or `desktop app <exe>`); siteLogin: the Site Login credential id, '' for none. */
  bind: { start: string; siteLogin: string };
  /** The approver. */
  by: string;
  at: number;
  exp: number;
  /** What the approver allowed for repairs: AI repair, and pictures sent to the model. */
  ai: { repair: boolean; pictures: boolean };
  /** The source approval of steps brought from another instance and bound here (fp: SHA-256 of the source key). */
  rebound?: { kid: string; fp: string; by: string; at: number; start: string; siteLogin: string };
  /** The version whose steps this version restores. */
  restoredFrom?: number;
  /** Re-signed from an approval of the older scheme, steps unchanged. */
  migratedFrom?: typeof MAC_DOMAIN;
}

/** What statementFor takes from the caller; the rest comes from the step document. */
export interface StatementFields {
  kid: string;
  siteLogin?: string;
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

export type StatementRefusal = 'envelope_malformed' | 'too_many_keys' | 'signature_invalid' | 'statement_invalid' | 'statement_expired' | 'steps_mismatch';
export type StatementCheck =
  | { ok: true; statement: StepsStatement; /** keyFingerprintOf the candidate key that verified. */ fingerprint: string }
  | { ok: false; reason: StatementRefusal };

// ---------------------------------------------------------------------------------------------------------------------
// Ed25519 public keys

/** The fixed 12-byte SubjectPublicKeyInfo header of an Ed25519 key (RFC 8410); the 32-byte key follows. */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SPKI_LENGTH = SPKI_PREFIX.length + 32;
const MAX_KEY_TEXT = 4096;
const PEM_PUBLIC = /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END PUBLIC KEY-----$/;

// Edwards25519 arithmetic, used only to refuse public keys that are not canonical points of large order.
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
const D = mod(-121665n * inv(121666n));
const SQRT_M1 = pow(2n, (P - 1n) / 4n);

/** RFC 8032 §5.1.3 decoding, refusing what it refuses plus a non-canonical y (y ≥ p). */
function decodePoint(raw: Buffer): [bigint, bigint] | undefined {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(raw[i]);
  const sign = y >> 255n;
  y &= (1n << 255n) - 1n;
  if (y >= P) return undefined;
  const y2 = (y * y) % P;
  const x2 = mod((y2 - 1n) * inv(mod(D * y2 + 1n)));
  let x = pow(x2, (P + 3n) / 8n);
  if (mod(x * x - x2) !== 0n) x = (x * SQRT_M1) % P;
  if (mod(x * x - x2) !== 0n) return undefined;
  if (x === 0n && sign === 1n) return undefined;
  if ((x & 1n) !== sign) x = P - x;
  return [x, y];
}

/** Twisted Edwards addition (a = -1), complete on edwards25519. */
function add([x1, y1]: [bigint, bigint], [x2, y2]: [bigint, bigint]): [bigint, bigint] {
  const t = (((((D * x1) % P) * x2) % P) * ((y1 * y2) % P)) % P;
  return [mod((x1 * y2 + y1 * x2) * inv(mod(1n + t))), mod((y1 * y2 + x1 * x2) * inv(mod(1n - t)))];
}

/** A canonical encoding of a curve point whose order is not 1, 2, 4 or 8. */
function isLargeOrderPoint(raw: Buffer): boolean {
  let pt = decodePoint(raw);
  if (!pt) return false;
  for (let i = 0; i < 3; i++) pt = add(pt, pt);
  return !(pt[0] === 0n && pt[1] === 1n);
}

function strictBase64url(s: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) return undefined;
  const bytes = Buffer.from(s, 'base64url');
  return bytes.toString('base64url') === s ? bytes : undefined;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));

function publicKeyFromSpki(der: Buffer): KeyObject {
  if (der.length !== SPKI_LENGTH || !der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) throw new Error('not an Ed25519 public key');
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

/**
 * The Ed25519 public key, or a thrown Error: private keys, other key types, encodings with anything around the key,
 * and points that are not canonical or have small order (such a key verifies forged signatures) all refuse.
 */
function publicKeyOf(input: PublicKeyInput): KeyObject {
  let key: KeyObject;
  if (input instanceof KeyObject) {
    if (input.type !== 'public') throw new Error('not a public key');
    key = input;
  } else if (typeof input === 'string') {
    const m = input.length <= MAX_KEY_TEXT ? PEM_PUBLIC.exec(input.trim()) : null;
    if (!m) throw new Error('not a PEM public key');
    const body = m[1].replace(/[\r\n]/g, '');
    const der = Buffer.from(body, 'base64');
    if (der.toString('base64') !== body) throw new Error('not a PEM public key');
    key = publicKeyFromSpki(der);
  } else if (input instanceof Uint8Array) {
    key = publicKeyFromSpki(Buffer.from(input));
  } else if (isPlainObject(input)) {
    const jwk = input as Record<string, unknown>;
    if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || 'd' in jwk || typeof jwk.x !== 'string') throw new Error('not an Ed25519 public JWK');
    const raw = strictBase64url(jwk.x);
    if (!raw || raw.length !== 32) throw new Error('not an Ed25519 public JWK');
    key = publicKeyFromSpki(Buffer.concat([SPKI_PREFIX, raw]));
  } else {
    throw new Error('not a public key');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 public key');
  const der = key.export({ format: 'der', type: 'spki' });
  if (der.length !== SPKI_LENGTH || !isLargeOrderPoint(der.subarray(SPKI_PREFIX.length))) throw new Error('not a usable Ed25519 public key');
  return key;
}

function privateKeyOf(input: PrivateKeyInput): KeyObject {
  let key: KeyObject;
  if (input instanceof KeyObject) {
    key = input;
  } else if (typeof input === 'string') {
    if (input.length > MAX_KEY_TEXT || !input.includes('-----BEGIN PRIVATE KEY-----')) throw new Error('not a PKCS#8 PEM private key');
    key = createPrivateKey({ key: input, format: 'pem' });
  } else if (input instanceof Uint8Array) {
    key = createPrivateKey({ key: Buffer.from(input), format: 'der', type: 'pkcs8' });
  } else if (isPlainObject(input) && typeof (input as Record<string, unknown>).d === 'string') {
    key = createPrivateKey({ key: input as JsonWebKey, format: 'jwk' });
  } else {
    throw new Error('not a private key');
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 private key');
  return key;
}

/**
 * SHA-256, lowercase hex, of the key's SubjectPublicKeyInfo DER (RFC 8410: 12 fixed bytes, then the 32-byte key), the
 * same for its PEM, DER, JWK and KeyObject forms. It is what `openssl pkey -pubin -in key.pem -outform DER | openssl
 * dgst -sha256` prints, and what the instance policy lists as a trusted key. Throws for anything publicKeyOf refuses.
 */
export function keyFingerprintOf(publicKey: PublicKeyInput): string {
  return createHash('sha256').update(publicKeyOf(publicKey).export({ format: 'der', type: 'spki' })).digest('hex');
}

/** RFC 8032 Ed25519 signature of `message` (64 bytes). Throws when the key is not an Ed25519 private key. */
export function ed25519Sign(privateKey: PrivateKeyInput, message: Uint8Array): Buffer {
  return sign(null, message, privateKeyOf(privateKey));
}

const L = (1n << 252n) + 27742317777372353535851937790883648493n;
/** S, the second half of a signature, below the group order (RFC 8032 §5.1.7), so a signature has one form. */
function canonicalS(signature: Uint8Array): boolean {
  let s = 0n;
  for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(signature[i]);
  return s < L;
}

function verifyWith(key: KeyObject, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return signature.length === SIGNATURE_BYTES && canonicalS(signature) && verify(null, message, key, signature);
  } catch {
    return false;
  }
}

/** True only when `signature` is a valid Ed25519 signature of `message` by this public key. Never throws. */
export function ed25519Verify(publicKey: PublicKeyInput, message: Uint8Array, signature: Uint8Array): boolean {
  let key: KeyObject;
  try {
    key = publicKeyOf(publicKey);
  } catch {
    return false;
  }
  return verifyWith(key, message, signature);
}

// ---------------------------------------------------------------------------------------------------------------------
// The statement

const KID = /^[A-Za-z0-9_-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** C0 and C1 controls, DEL, and unpaired surrogates (which UTF-8 cannot carry). */
const BAD_TEXT = /[\u0000-\u001f\u007f-\u009f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const LIMITS = { name: 1024, by: 512, start: 512, siteLogin: 256 } as const;

const text = (v: unknown, min: number, max: number) => typeof v === 'string' && v.length >= min && v.length <= max && !BAD_TEXT.test(v);
const seconds = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
function exactKeys(o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return Object.keys(o).every((k) => required.includes(k) || optional.includes(k)) && required.every((k) => Object.hasOwn(o, k));
}

/** Why `value` is not a statement this scheme signs, or undefined when it is one. */
function statementProblem(value: unknown): string | undefined {
  if (!isPlainObject(value)) return 'not an object';
  const s = value;
  if (!exactKeys(s, ['d', 'kid', 'name', 'version', 'hash', 'portableHash', 'bind', 'by', 'at', 'exp', 'ai'], ['rebound', 'restoredFrom', 'migratedFrom'])) {
    return 'unknown or missing fields';
  }
  if (s.d !== STATEMENT_DOMAIN) return 'd';
  if (typeof s.kid !== 'string' || !KID.test(s.kid)) return 'kid';
  if (!text(s.name, 1, LIMITS.name)) return 'name';
  if (!Number.isSafeInteger(s.version) || (s.version as number) < 1) return 'version';
  if (typeof s.hash !== 'string' || !HEX64.test(s.hash)) return 'hash';
  if (typeof s.portableHash !== 'string' || !HEX64.test(s.portableHash)) return 'portableHash';
  const bind = s.bind;
  if (!isPlainObject(bind) || !exactKeys(bind, ['start', 'siteLogin'])) return 'bind';
  if (!text(bind.start, 1, LIMITS.start)) return 'bind.start';
  if (!text(bind.siteLogin, 0, LIMITS.siteLogin)) return 'bind.siteLogin';
  if (!text(s.by, 1, LIMITS.by)) return 'by';
  if (!seconds(s.at)) return 'at';
  if (!seconds(s.exp) || s.exp <= s.at) return 'exp';
  const ai = s.ai;
  if (!isPlainObject(ai) || !exactKeys(ai, ['repair', 'pictures']) || typeof ai.repair !== 'boolean' || typeof ai.pictures !== 'boolean') return 'ai';
  if (Object.hasOwn(s, 'rebound')) {
    const r = s.rebound;
    if (!isPlainObject(r) || !exactKeys(r, ['kid', 'fp', 'by', 'at', 'start', 'siteLogin'])) return 'rebound';
    if (typeof r.kid !== 'string' || !KID.test(r.kid)) return 'rebound.kid';
    if (typeof r.fp !== 'string' || !HEX64.test(r.fp)) return 'rebound.fp';
    if (!text(r.by, 1, LIMITS.by)) return 'rebound.by';
    if (!seconds(r.at) || r.at > s.at) return 'rebound.at';
    if (!text(r.start, 1, LIMITS.start)) return 'rebound.start';
    if (!text(r.siteLogin, 0, LIMITS.siteLogin)) return 'rebound.siteLogin';
  }
  if (Object.hasOwn(s, 'restoredFrom') && (!Number.isSafeInteger(s.restoredFrom) || (s.restoredFrom as number) < 1 || (s.restoredFrom as number) >= (s.version as number))) {
    return 'restoredFrom';
  }
  if (Object.hasOwn(s, 'migratedFrom') && s.migratedFrom !== MAC_DOMAIN) return 'migratedFrom';
  return undefined;
}

/** The canonical bytes of a valid statement; throws for an invalid or oversized one. */
function statementBytes(statement: StepsStatement): Buffer {
  const problem = statementProblem(statement);
  if (problem) throw new Error(`invalid pw-steps/3 statement: ${problem}`);
  const bytes = Buffer.from(canonicalize(statement), 'utf8');
  if (bytes.length > MAX_STATEMENT_BYTES) throw new Error('pw-steps/3 statement is too large');
  return bytes;
}

/** The statement these bytes are the canonical form of, or undefined. */
function parseStatement(bytes: Buffer): StepsStatement | undefined {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (statementProblem(value) !== undefined) return undefined;
  return Buffer.from(canonicalize(value), 'utf8').equals(bytes) ? (value as StepsStatement) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// The step document

/** The browser document's start origin and host; none for a desktop step set. Throws when the document has no start. */
function startOf(raw: unknown): { origin?: string; host?: string; bound: string } {
  if (isDesktopDocument(raw)) return { bound: desktopBinding(parseDesktopScript(raw).app.exe) };
  let startUrl: string;
  try {
    startUrl = parseScript(raw).startUrl;
  } catch (err) {
    if (err instanceof ScriptShapeError && err.issues.includes(FIRST_STEP_GOTO)) throw new Error(FIRST_STEP_GOTO);
    throw err;
  }
  const url = new URL(startUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('the start URL is not http(s)');
  return { origin: url.origin, host: url.host, bound: url.host };
}

/**
 * The document with what belongs to the instance marked, every string tagged so that no marking can be written
 * literally: a string that is the start origin or starts with it followed by `/`, `?` or `#` becomes `o` + the rest;
 * a `host` field equal to the start host becomes `h`; every other string `s` + itself. Object keys, numbers, booleans
 * and the structure are kept.
 */
function marked(value: unknown, origin: string | undefined, host: string | undefined, key?: string): unknown {
  if (typeof value === 'string') {
    if (origin !== undefined && (value === origin || (value.startsWith(origin) && '/?#'.includes(value[origin.length])))) {
      return `o${value.slice(origin.length)}`;
    }
    if (host !== undefined && key === 'host' && value === host) return 'h';
    return `s${value}`;
  }
  if (Array.isArray(value)) return value.map((v) => marked(v, origin, host));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, marked(v, origin, host, k)]));
  }
  return value;
}

/**
 * The document's hash with what ties it to one instance taken out: the start origin (scheme, host and port), every
 * absolute URL on it, and every `host` field naming the start host (a step's allowed writes, a submit's or a
 * download's host). The same steps on a test and a production instance have the same portableHash; any other change,
 * a URL on another origin included, gives another. A URL counts only as written: `https://HOST`, an explicit default
 * port or userinfo are not the start origin, so such a document is simply not portable. A desktop step set has no
 * origin, and its portableHash covers everything. Throws for a document with no start of its own (FIRST_STEP_GOTO).
 */
export function portableHash(raw: unknown): string {
  const { origin, host } = startOf(raw);
  return createHash('sha256').update(PORTABLE_DOMAIN).update(canonicalize(marked(raw, origin, host))).digest('hex');
}

/** A step document's name, version, hash, portableHash and bound start; throws when it has none of its own. */
function documentFacts(raw: unknown): Pick<StepsStatement, 'name' | 'version' | 'hash' | 'portableHash'> & { start: string } {
  if (!isPlainObject(raw)) throw new Error('signing needs a step document');
  const { name, version } = raw;
  if (typeof name !== 'string' || name === '' || !Number.isSafeInteger(version) || (version as number) < 1) throw new Error('signing needs a name and a version');
  return { name, version: version as number, hash: scriptHash(raw), portableHash: portableHash(raw), start: startOf(raw).bound };
}

/**
 * The statement for a step document: name, version, hash, portableHash and bind.start come from the document (which
 * must parse and have a start of its own), the rest from `fields`. Throws when any value is invalid.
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
    bind: { start: doc.start, siteLogin: fields.siteLogin ?? '' },
    by: fields.by,
    at: fields.at,
    exp: fields.exp,
    ai: { repair: fields.ai?.repair, pictures: fields.ai?.pictures },
  };
  if (fields.rebound !== undefined) {
    const r = fields.rebound;
    statement.rebound = { kid: r.kid, fp: r.fp, by: r.by, at: r.at, start: r.start, siteLogin: r.siteLogin };
  }
  if (fields.restoredFrom !== undefined) statement.restoredFrom = fields.restoredFrom;
  if (fields.migratedFrom !== undefined) statement.migratedFrom = fields.migratedFrom;
  statementBytes(statement);
  return statement;
}

// ---------------------------------------------------------------------------------------------------------------------
// Sign and verify

/** The envelope `pw3.<kid>.<statement>.<signature>`. Throws for an invalid statement or a key that is not Ed25519 private. */
export function signStatement(statement: StepsStatement, privateKey: PrivateKeyInput): string {
  const bytes = statementBytes(statement);
  const signature = ed25519Sign(privateKey, Buffer.concat([SIGNED_PREFIX, bytes]));
  return `${ENVELOPE_PREFIX}${statement.kid}.${bytes.toString('base64url')}.${signature.toString('base64url')}`;
}

const refuse = (reason: StatementRefusal): StatementCheck => ({ ok: false, reason });

/**
 * Verifies an envelope against candidate public keys (those the instance trusts), in this order: the envelope's shape
 * and size; a valid signature by any candidate, whatever the kid says (signature_invalid); the statement's bytes are
 * the canonical form of a valid statement whose kid is the envelope's (statement_invalid); `now` before `exp`
 * (statement_expired). Candidates that are not usable Ed25519 public keys are skipped. It does not compare the
 * statement with a step document or with the run: verifySignedSteps does the first. Never throws.
 */
export function verifyStatement(envelope: string, publicKeys: readonly PublicKeyInput[], opts: { now?: Date } = {}): StatementCheck {
  if (typeof envelope !== 'string' || envelope.length > MAX_ENVELOPE_LENGTH || !envelope.startsWith(ENVELOPE_PREFIX)) return refuse('envelope_malformed');
  const parts = envelope.slice(ENVELOPE_PREFIX.length).split('.');
  if (parts.length !== 3) return refuse('envelope_malformed');
  const [kid, body, sig] = parts;
  if (!KID.test(kid)) return refuse('envelope_malformed');
  const bytes = strictBase64url(body);
  const signature = strictBase64url(sig);
  if (!bytes || bytes.length > MAX_STATEMENT_BYTES || !signature || signature.length !== SIGNATURE_BYTES) return refuse('envelope_malformed');
  if (!Array.isArray(publicKeys)) return refuse('signature_invalid');
  if (publicKeys.length > MAX_CANDIDATE_KEYS) return refuse('too_many_keys');

  const message = Buffer.concat([SIGNED_PREFIX, bytes]);
  let signer: KeyObject | undefined;
  for (const candidate of publicKeys) {
    let key: KeyObject;
    try {
      key = publicKeyOf(candidate);
    } catch {
      continue;
    }
    if (verifyWith(key, message, signature)) {
      signer = key;
      break;
    }
  }
  if (!signer) return refuse('signature_invalid');

  const statement = parseStatement(bytes);
  if (!statement || statement.kid !== kid) return refuse('statement_invalid');
  const now = Math.floor((opts?.now ?? new Date()).getTime() / 1000);
  if (!(now < statement.exp)) return refuse('statement_expired');
  return { ok: true, statement, fingerprint: createHash('sha256').update(signer.export({ format: 'der', type: 'spki' })).digest('hex') };
}

/**
 * verifyStatement, then the statement must describe this step document: its hash, portableHash, name, version and
 * start (steps_mismatch otherwise). What the run brings (the attached Site Login, the run's start, trusted
 * fingerprints, revoked versions) is the caller's to compare. Never throws.
 */
export function verifySignedSteps(raw: unknown, envelope: string, publicKeys: readonly PublicKeyInput[], opts: { now?: Date } = {}): StatementCheck {
  const checked = verifyStatement(envelope, publicKeys, opts);
  if (!checked.ok) return checked;
  const s = checked.statement;
  let doc: ReturnType<typeof documentFacts>;
  try {
    doc = documentFacts(raw);
  } catch {
    return refuse('steps_mismatch');
  }
  const same = doc.hash === s.hash && doc.portableHash === s.portableHash && doc.name === s.name && doc.version === s.version && doc.start === s.bind.start;
  return same ? checked : refuse('steps_mismatch');
}
