import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import { KeyInputError, keyFingerprintOf, MAX_KID, signStatement, type StepsStatement } from './sign3.js';

/**
 * The keys of pw-steps/3 as people paste them into a credential or a file, read strictly: one accepted text form per
 * kind, everything else refused with a sentence that names the field and the reason.
 *
 * - A public key: one PEM block `BEGIN PUBLIC KEY` holding the 44-byte SubjectPublicKeyInfo DER of an Ed25519 key
 *   (RFC 8410 §4: the 12 bytes 302a300506032b6570032100, then the 32-byte key), a valid curve point of large order.
 * - A private key: one PEM block `BEGIN PRIVATE KEY` holding the 48-byte PKCS#8 DER of an Ed25519 key (RFC 8410 §7:
 *   the 16 bytes 302e020100300506032b657004220420, then the 32-byte seed), as `openssl genpkey -algorithm ed25519`
 *   writes it. The longer PKCS#8 form that also carries the public key is refused.
 * - A key's identifier: its fingerprint, keyFingerprintOf (SHA-256 of the SubjectPublicKeyInfo DER, 64 lowercase hex
 *   digits). The instance policy lists trusted keys by it.
 * - A key id (kid): a label signed into the statement, 1 to MAX_KID letters, digits, "-" or "_". Never used to pick a key.
 *
 * A PEM block may stand on one line or several (LF, CRLF, CR, or the two characters `\n` of a JSON paste), with spaces
 * in its body, because a one-line credential field drops the line ends; nothing else may stand around it, and its
 * base64 must be in its canonical form. Every key these functions accept, sign3 accepts in the same form.
 *
 * No message holds any part of the text it read: a key pasted into the wrong field may be a private key. A message
 * names only the field (the caller's label) and the reason.
 */

/** The longest key text read; one Ed25519 key in PEM is about 120 characters. */
export const MAX_KEY_TEXT = 4096;

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SPKI_LENGTH = SPKI_PREFIX.length + 32;
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const PKCS8_LENGTH = PKCS8_PREFIX.length + 32;
const KID = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_KID}}$`);
const FINGERPRINT = /^[0-9a-f]{64}$/;

export type StepKeyErrorCode =
  | 'empty' | 'too_long' | 'not_pem' | 'several_blocks' | 'private_in_public' | 'public_in_private' | 'encrypted' | 'other_format'
  | 'wrong_length' | 'wrong_algorithm' | 'unusable' | 'kid' | 'fingerprint';

/** What a block with another label is, for the message; a label not listed here is not named. */
const OTHER_FORMATS: Record<string, string> = {
  CERTIFICATE: 'a certificate',
  'CERTIFICATE REQUEST': 'a certificate request',
  'RSA PRIVATE KEY': 'an RSA private key',
  'RSA PUBLIC KEY': 'an RSA public key',
  'EC PRIVATE KEY': 'an EC private key',
  'DSA PRIVATE KEY': 'a DSA private key',
  'OPENSSH PRIVATE KEY': 'an OpenSSH private key',
  'ENCRYPTED PRIVATE KEY': 'an encrypted private key',
};

type Kind = 'public' | 'private';
const LABEL: Record<Kind, string> = { public: 'PUBLIC KEY', private: 'PRIVATE KEY' };
const NAME: Record<Kind, string> = { public: 'an Ed25519 public key', private: 'an Ed25519 private key' };
const WHOLE: Record<Kind, string> = {
  public: 'the whole key from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----',
  private: 'the whole key from -----BEGIN PRIVATE KEY----- to -----END PRIVATE KEY-----',
};

function sentence(code: StepKeyErrorCode, field: string, kind: Kind, other?: string): string {
  switch (code) {
    case 'empty':
      return `${field} is empty: paste ${WHOLE[kind]}.`;
    case 'too_long':
      return `${field} is longer than ${MAX_KEY_TEXT.toLocaleString('en-US')} characters, far more than one Ed25519 key: paste ${WHOLE[kind]}, and nothing else.`;
    case 'not_pem':
      return `${field} is not one PEM block: paste ${WHOLE[kind]}, and nothing else.`;
    case 'several_blocks':
      return `${field} holds more than one PEM block: paste one key only.`;
    case 'private_in_public':
      return `${field} holds a private key. Paste the public key here (BEGIN PUBLIC KEY), and remove the private key from this field: it is not masked here, and only the signing side may hold it.`;
    case 'public_in_private':
      return `${field} holds a public key. Paste the private key here (BEGIN PRIVATE KEY); its public key goes where steps are checked.`;
    case 'encrypted':
      return `${field} is an encrypted private key: paste it without a passphrase (BEGIN PRIVATE KEY). The credential is stored encrypted.`;
    case 'other_format':
      return `${field} is ${other ?? 'not a key in the accepted form'}, not ${NAME[kind]}: paste ${WHOLE[kind]}.`;
    case 'wrong_length':
      return `${field} does not have the length of ${NAME[kind]} (${kind === 'public' ? SPKI_LENGTH : PKCS8_LENGTH} bytes): it is a key of another type, such as RSA or EC, or the paste is cut short or has text added.`;
    case 'wrong_algorithm':
      return `${field} is not ${NAME[kind]}: it has the length of one but names another algorithm, such as X25519.`;
    case 'unusable':
      return `${field} cannot be used: it is not a valid Ed25519 curve point of large order, so it could verify forged signatures.`;
    case 'kid':
      return `${field} must be 1 to ${MAX_KID} letters, digits, "-" or "_".`;
    case 'fingerprint':
      return `${field} must be a key fingerprint: 64 lowercase hexadecimal digits, the SHA-256 of the public key.`;
  }
}

/** A key text, key id or fingerprint that is refused. The message names the field and the reason, never the text. */
export class StepKeyError extends Error {
  readonly code: StepKeyErrorCode;
  readonly field: string;
  constructor(code: StepKeyErrorCode, field: string, message: string) {
    super(message);
    this.name = 'StepKeyError';
    this.code = code;
    this.field = field;
  }
}

const refuse = (code: StepKeyErrorCode, field: string, kind: Kind, other?: string) => new StepKeyError(code, field, sentence(code, field, kind, other));

/** The DER bytes of the one PEM block with this kind's label, or a StepKeyError that says what the text is instead. */
function pemDer(text: unknown, field: string, kind: Kind): Buffer {
  if (typeof text !== 'string' || text.trim() === '') throw refuse('empty', field, kind);
  if (text.length > MAX_KEY_TEXT) throw refuse('too_long', field, kind);
  const normalized = text.replace(/\\r\\n|\\n|\\r/g, '\n').trim();
  if (/^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-\S+|sk-ssh-ed25519@openssh\.com) /.test(normalized)) throw refuse('other_format', field, kind, 'an OpenSSH public key');
  const labels = [...normalized.matchAll(/-----BEGIN ([A-Z0-9 ]{1,64})-----/g)].map((m) => m[1]);
  if (labels.length === 0) throw refuse('not_pem', field, kind);
  if (labels.length > 1) throw refuse('several_blocks', field, kind);
  const [label] = labels;
  if (label !== LABEL[kind]) {
    if (kind === 'public' && label.endsWith('PRIVATE KEY')) throw refuse('private_in_public', field, kind);
    if (kind === 'private' && label.endsWith('PUBLIC KEY')) throw refuse('public_in_private', field, kind);
    if (label === 'ENCRYPTED PRIVATE KEY') throw refuse('encrypted', field, kind);
    throw refuse('other_format', field, kind, OTHER_FORMATS[label]);
  }
  const m = new RegExp(`^-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]*)-----END ${label}-----$`).exec(normalized);
  const body = m ? m[1].replace(/\s+/g, '') : '';
  const der = Buffer.from(body, 'base64');
  if (body === '' || der.toString('base64') !== body) throw refuse('not_pem', field, kind);
  return der;
}

const pemOf = (der: Buffer, label: string) => `-----BEGIN ${label}-----\n${der.toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n-----END ${label}-----\n`;

/** A public key read by parseStepPublicKey: its canonical PEM and its fingerprint. Holds nothing secret. */
export interface StepPublicKey {
  /** The key as one canonical SPKI PEM block (64-character lines, LF), what verifySignedSteps takes as a key. */
  readonly pem: string;
  /** keyFingerprintOf the key: what the instance policy lists in signing.trustedKeys. */
  readonly fingerprint: string;
}

/**
 * An Ed25519 public key from its text: one `BEGIN PUBLIC KEY` PEM block of 44 bytes of SPKI DER, a usable curve point.
 * `field` names where the text came from, for the message (for example "Public Key 2 in the RPA Step Verification
 * credential"). Throws StepKeyError.
 */
export function parseStepPublicKey(text: unknown, field: string): StepPublicKey {
  const der = pemDer(text, field, 'public');
  if (der.length !== SPKI_LENGTH) throw refuse('wrong_length', field, 'public');
  if (!der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) throw refuse('wrong_algorithm', field, 'public');
  const pem = pemOf(der, 'PUBLIC KEY');
  let fingerprint: string;
  try {
    fingerprint = keyFingerprintOf(pem);
  } catch (error) {
    // public_key_unusable: a small-order or non-canonical point. sign3 reads the same bytes, so nothing else is expected.
    throw refuse(error instanceof KeyInputError && error.code === 'public_key_unusable' ? 'unusable' : 'not_pem', field, 'public');
  }
  return Object.freeze({ pem, fingerprint });
}

/** The private half of each StepSigningKey: outside the object, so no property, JSON or inspection of it shows the key. */
const PRIVATE_KEYS = new WeakMap<StepSigningKey, KeyObject>();
let mint: (privateKey: KeyObject, publicKey: StepPublicKey) => StepSigningKey;

/**
 * A private key read by parseStepPrivateKey, the only thing signStepStatement signs with. It shows its public key and
 * fingerprint and nothing of the private key: it is not a property, and JSON, String and inspection show the public
 * side only. A StepPublicKey, or any object made otherwise, cannot sign.
 */
export class StepSigningKey {
  /** The matching public key as one canonical SPKI PEM block: what the verify side lists. */
  readonly publicKeyPem: string;
  /** keyFingerprintOf the matching public key. */
  readonly fingerprint: string;

  static {
    mint = (privateKey, publicKey) => {
      const key = new StepSigningKey(publicKey);
      PRIVATE_KEYS.set(key, privateKey);
      return key;
    };
  }

  private constructor(publicKey: StepPublicKey) {
    this.publicKeyPem = publicKey.pem;
    this.fingerprint = publicKey.fingerprint;
    Object.freeze(this);
  }

  toJSON(): { publicKeyPem: string; fingerprint: string } {
    return { publicKeyPem: this.publicKeyPem, fingerprint: this.fingerprint };
  }

  toString(): string {
    return `Ed25519 signing key ${this.fingerprint}`;
  }

  [inspect.custom](): string {
    return `StepSigningKey { fingerprint: '${this.fingerprint}' }`;
  }
}

/**
 * An Ed25519 private key from its text: one `BEGIN PRIVATE KEY` PEM block of 48 bytes of PKCS#8 DER. `field` names where
 * the text came from, for the message (for example "Private Key in the RPA Step Signing credential"). Throws
 * StepKeyError; nothing from the crypto library reaches the caller.
 */
export function parseStepPrivateKey(text: unknown, field: string): StepSigningKey {
  const der = pemDer(text, field, 'private');
  if (der.length !== PKCS8_LENGTH) throw refuse('wrong_length', field, 'private');
  if (!der.subarray(0, PKCS8_PREFIX.length).equals(PKCS8_PREFIX)) throw refuse('wrong_algorithm', field, 'private');
  let privateKey: KeyObject;
  let spki: Buffer;
  try {
    privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  } catch {
    throw refuse('wrong_algorithm', field, 'private');
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') throw refuse('wrong_algorithm', field, 'private');
  const pem = pemOf(spki, 'PUBLIC KEY');
  return mint(privateKey, { pem, fingerprint: keyFingerprintOf(pem) });
}

/**
 * The pw3 envelope of a statement, signed with a key parseStepPrivateKey read. Anything else (a StepPublicKey, a copy of
 * a StepSigningKey, a key text) is refused with a TypeError: only the signing side can sign. Throws StatementError for a
 * statement that cannot be signed.
 */
export function signStepStatement(statement: StepsStatement, key: StepSigningKey): string {
  const privateKey = typeof key === 'object' && key !== null ? PRIVATE_KEYS.get(key) : undefined;
  if (!privateKey) throw new TypeError('Only a private key read from the signing credential can sign steps.');
  return signStatement(statement, privateKey);
}

/** A key id from its text: 1 to MAX_KID letters, digits, "-" or "_", exactly as typed. Throws StepKeyError. */
export function parseKeyId(text: unknown, field: string): string {
  if (typeof text !== 'string' || !KID.test(text)) throw refuse('kid', field, 'public');
  return text;
}

/**
 * A key's identifier from its text: 64 lowercase hexadecimal digits, as keyFingerprintOf writes it and as the RPA Step
 * Verification credential's test shows it. No other spelling (upper case, colons, a prefix) is accepted, so a listed
 * fingerprint compares by plain string equality. Throws StepKeyError.
 */
export function parseKeyFingerprint(text: unknown, field: string): string {
  if (typeof text !== 'string' || !FINGERPRINT.test(text)) throw refuse('fingerprint', field, 'public');
  return text;
}
