// pw-steps/3 (sign3.ts): the errors for a statement that cannot be signed and a key that is not accepted.
import { NAME_LIMIT, NO_CONTROLS, START_LIMIT } from './document-limits.js';
import { MAX_APPROVAL_DAYS, MAX_KID, MAX_STATEMENT_BYTES } from './sign3-format.js';

// ---------------------------------------------------------------------------------------------------------------------
// Errors a person can act on

export type StatementErrorCode =
  | 'document' | 'statement' | 'size' | 'kid' | 'name' | 'version' | 'hash' | 'portableHash' | 'bind.start' | 'bind.siteLogin'
  | 'bind.instance' | 'by' | 'at' | 'exp' | 'ai' | 'rebound' | 'rebound.kid' | 'rebound.fp' | 'rebound.by' | 'rebound.at'
  | 'rebound.start' | 'rebound.siteLogin' | 'rebound.instance' | 'restoredFrom' | 'migratedFrom';

export const STATEMENT_SENTENCES: Record<StatementErrorCode, string> = {
  document: 'Only a step document with a name, a version and a start of its own can be signed.',
  statement: 'The statement has fields that pw-steps/3 does not sign, or lacks one it must have.',
  size: `The statement is larger than ${MAX_STATEMENT_BYTES.toLocaleString('en-US')} bytes and cannot be signed.`,
  kid: `The key id must be 1 to ${MAX_KID} letters, digits, "-" or "_" to be signed.`,
  name: NAME_LIMIT,
  version: "The bot's version must be a whole number from 1 to 9,007,199,254,740,991 to be signed.",
  hash: 'The steps hash must be 64 lowercase hexadecimal digits to be signed.',
  portableHash: 'The portable steps hash must be 64 lowercase hexadecimal digits to be signed.',
  'bind.start': START_LIMIT,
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
