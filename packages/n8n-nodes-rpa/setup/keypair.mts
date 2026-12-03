// An Ed25519 key pair for approvals, as RPA Step Signing (the private key, PKCS#8 PEM) and RPA Step Verification (the
// public key, SPKI PEM) hold it, with its key id and fingerprint (SHA-256 of the public key, as signing.trustedKeys
// lists it). The engine's own source is imported, as check.mts does, so the bundled command needs no folder of its own.
import { generateKeyPairSync } from 'node:crypto';
import { keyFingerprintOf } from '../../engine/src/sign3.js';

export interface KeyPair {
  keyId: string;
  /** PKCS#8 PEM. Goes into RPA Step Signing, or into a file of its own: never into output. */
  privateKey: string;
  /** SPKI PEM. */
  publicKey: string;
  /** Lowercase hex SHA-256 of the public key (DER). */
  fingerprint: string;
}

/** The key id a key pair made on `at` gets: `approvals-YYYY-MM-DD`. */
export const keyIdFor = (at: Date) => `approvals-${at.toISOString().slice(0, 10)}`;

export function newKeyPair(keyId: string): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { keyId, privateKey, publicKey, fingerprint: keyFingerprintOf(publicKey) };
}

/** The parts of a private key PEM that output must never show: the whole text, its base64 body and each body line. */
export function privateKeyParts(pem: string): string[] {
  const lines = pem.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('-----'));
  return [pem, pem.trim(), lines.join(''), ...lines];
}

/** RPA Step Signing's data for a key pair. */
export const signingData = (k: KeyPair) => ({ keyType: 'ed25519', keyId: k.keyId, privateKey: k.privateKey });
/** RPA Step Verification's data with this one public key, for this instance. */
export const verifyData = (k: KeyPair) => ({ keys: { values: [{ keyId: k.keyId, publicKey: k.publicKey, use: 'instance' }] } });
