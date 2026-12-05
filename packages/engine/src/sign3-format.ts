// pw-steps/3 (sign3.ts, which describes the scheme): its domain, envelope prefix, limits and the statement's types.
import type { KeyObject } from 'node:crypto';
import type { MAC_DOMAIN } from './sign.js';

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
export const SIGNATURE_BYTES = 64;
const b64uLength = (bytes: number) => Math.ceil((bytes * 4) / 3);
/** The longest envelope: prefix, kid, statement and signature with their dots. Anything longer refuses before decoding. */
export const MAX_ENVELOPE_LENGTH = ENVELOPE_PREFIX.length + MAX_KID + 1 + b64uLength(MAX_STATEMENT_BYTES) + 1 + b64uLength(SIGNATURE_BYTES);

export const SIGNED_PREFIX = Buffer.from(`${STATEMENT_DOMAIN}\n`, 'utf8');
export const PORTABLE_DOMAIN = `${STATEMENT_DOMAIN} portable\n`;
export const KID = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_KID}}$`);
export const HEX64 = /^[0-9a-f]{64}$/;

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
