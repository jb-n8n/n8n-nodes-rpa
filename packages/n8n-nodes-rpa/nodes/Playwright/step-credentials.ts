import type { StepSigningKey } from 'n8n-rpa-engine';
import { ConfigError, MIN_SIGNING_KEY_LENGTH, signingKey, type CredentialData } from './config.js';
import type { Engine } from './engine.js';

/**
 * The two credentials of pw-steps/3 approvals, read for the operations:
 * - RPA Step Signing (playwrightScriptSigningApi) signs: Key Type Ed25519 (a Key ID and a PKCS#8 private key) or
 *   HMAC (0.2) (the shared Signing Key, read by config.ts signingKey as before). Only Sign Steps holds it.
 * - RPA Step Verification (rpaStepVerifyApi) checks: Ed25519 public keys with their use, Revoked Versions, and the
 *   Legacy HMAC Key for pw-steps/2 approvals. Its public keys cannot sign: they are StepPublicKey values, and the
 *   engine's signStepStatement signs only with a StepSigningKey, which only the signing credential's Private Key gives.
 *   The Legacy HMAC Key is the exception the credential states: a key that checks an HMAC can also make one, so whoever
 *   can use a verify credential with it filled can approve pw-steps/2 steps. No operation signs with it.
 *
 * The key texts are parsed by the engine (parseStepPublicKey, parseStepPrivateKey: one accepted form each); a refusal
 * names the field and the reason and holds nothing of the text. The engine loads on first use, so the readers take it.
 */

/** The verify credential's type name, a stored identifier. */
export const STEP_VERIFY_CREDENTIAL = 'rpaStepVerifyApi';

/** The engine functions the readers use. */
export type StepKeyEngine = Pick<Engine, 'parseKeyId' | 'parseStepPrivateKey' | 'parseStepPublicKey' | 'StepKeyError' | 'MAX_CANDIDATE_KEYS'>;

const IN_SIGNING = 'in the RPA Step Signing credential';
const IN_VERIFY = 'in the RPA Step Verification credential';

/** The signing credential: a pw-steps/3 key pair, or the pw-steps/2 shared key of a credential made before key pairs. */
export type StepSigning = { keyType: 'hmac'; secretKey: string } | { keyType: 'ed25519'; kid: string; key: StepSigningKey };

/** A public key of the verify credential. `pem` is what verifySignedSteps and verifyStatement take in `keys`. */
export interface StepVerifyKey {
  kid: string;
  /** instance: verifies runs here; rebind: only the source of approved steps brought from another instance. */
  use: 'instance' | 'rebind';
  pem: string;
  /** keyFingerprintOf the key: what the instance policy lists in signing.trustedKeys. */
  fingerprint: string;
}

export interface StepVerify {
  keys: readonly StepVerifyKey[];
  /** Revoked Versions: bot name → the lowest version that may run (versions below it are revoked). */
  revokedBelow: ReadonlyMap<string, number>;
  /** The Legacy HMAC Key for pw-steps/2 approvals, '' when there is none. No operation signs with it, though it could make pw-steps/2 MACs. */
  legacyHmacKey: string;
}

/** A field that is literal only: an expression is refused, as in the node's other literal-only fields. */
function literal(value: unknown, label: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.trimStart().startsWith('=') || value.includes('{{')) throw new ConfigError(`${label} must be typed in, not set with an expression.`);
  return value;
}

/** Runs an engine parse; its StepKeyError becomes a ConfigError with the same message. */
function parsed<T>(engine: StepKeyEngine, read: () => T): T {
  let failure: unknown;
  try {
    return read();
  } catch (error) {
    failure = error;
  }
  // Out of the catch block: the node's errors are thrown where it reads its configuration.
  if (failure instanceof engine.StepKeyError) throw new ConfigError(failure.message);
  throw failure;
}

/**
 * RPA Step Signing → its key. A credential without Key Type (saved before it existed) is HMAC (0.2), read by signingKey
 * unchanged. Ed25519 needs a Key ID and a Private Key.
 */
export function stepSigningConfig(data: CredentialData, engine: StepKeyEngine): StepSigning {
  const keyType = data.keyType ?? 'hmac';
  if (keyType === 'hmac') return { keyType: 'hmac', secretKey: signingKey(data) };
  if (keyType !== 'ed25519') throw new ConfigError(`Key Type ${IN_SIGNING} must be Ed25519 or HMAC (0.2), chosen from the list, not set with an expression.`);
  const kid = parsed(engine, () => engine.parseKeyId(literal(data.keyId, `Key ID ${IN_SIGNING}`), `Key ID ${IN_SIGNING}`));
  const key = parsed(engine, () => engine.parseStepPrivateKey(data.privateKey, `Private Key ${IN_SIGNING}`));
  return { keyType: 'ed25519', kid, key };
}

const REVOKED_LINE = /^(.*\S)\s*:\s*below\s+([0-9]+)$/;

/** Revoked Versions: one `<bot name>: below <version>` per line, blank lines ignored, each bot once. */
function revokedVersions(value: unknown): Map<string, number> {
  const label = `Revoked Versions ${IN_VERIFY}`;
  const out = new Map<string, number>();
  literal(value, label)
    .split(/\r\n|\r|\n/)
    .forEach((raw, i) => {
      const line = raw.trim();
      if (!line) return;
      const m = REVOKED_LINE.exec(line);
      const below = m ? Number(m[2]) : NaN;
      if (!m || !Number.isSafeInteger(below) || below < 1) {
        throw new ConfigError(`Line ${i + 1} of ${label} must read <bot name>: below <version>, with a whole number from 1, for example orders-export: below 7.`);
      }
      const name = m[1].trim();
      if (out.has(name)) throw new ConfigError(`Line ${i + 1} of ${label} names a bot that an earlier line names: give each bot one line.`);
      out.set(name, below);
    });
  return out;
}

/**
 * RPA Step Verification → its public keys, Revoked Versions and Legacy HMAC Key. Refuses a credential that holds no key
 * at all, more keys than verification takes, a key or Key ID listed twice, and any field that is not as described.
 */
export function stepVerifyConfig(data: CredentialData, engine: StepKeyEngine): StepVerify {
  const rows = (data.keys as { values?: unknown } | undefined)?.values;
  const keys: StepVerifyKey[] = [];
  (Array.isArray(rows) ? rows : []).forEach((entry: unknown, i) => {
    const row = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    const n = i + 1;
    const keyIdText = literal(row.keyId, `Key ID ${n} ${IN_VERIFY}`);
    const publicKeyText = literal(row.publicKey, `Public Key ${n} ${IN_VERIFY}`);
    if (!keyIdText.trim() && !publicKeyText.trim()) return;
    const kid = parsed(engine, () => engine.parseKeyId(keyIdText, `Key ID ${n} ${IN_VERIFY}`));
    const key = parsed(engine, () => engine.parseStepPublicKey(publicKeyText, `Public Key ${n} ${IN_VERIFY}`));
    const use = literal(row.use, `Use of key ${n} ${IN_VERIFY}`) || 'instance';
    if (use !== 'instance' && use !== 'rebind') throw new ConfigError(`Use of key ${n} ${IN_VERIFY} must be This Instance or Re-Bind Source.`);
    const sameKey = keys.findIndex((k) => k.fingerprint === key.fingerprint);
    if (sameKey >= 0) throw new ConfigError(`Public Key ${n} ${IN_VERIFY} is the same key as public key ${sameKey + 1}: list each key once.`);
    const sameId = keys.findIndex((k) => k.kid === kid);
    if (sameId >= 0) throw new ConfigError(`Key ID ${n} ${IN_VERIFY} is the Key ID of public key ${sameId + 1} as well: give each key its own.`);
    keys.push({ kid, use, pem: key.pem, fingerprint: key.fingerprint });
  });
  if (keys.length > engine.MAX_CANDIDATE_KEYS) {
    throw new ConfigError(`The RPA Step Verification credential lists ${keys.length} public keys; Run Steps checks at most ${engine.MAX_CANDIDATE_KEYS}.`);
  }
  const legacyHmacKey = typeof data.legacySecretKey === 'string' ? data.legacySecretKey : '';
  if (legacyHmacKey && legacyHmacKey.length < MIN_SIGNING_KEY_LENGTH) {
    throw new ConfigError(`Legacy HMAC Key ${IN_VERIFY} must be at least ${MIN_SIGNING_KEY_LENGTH} characters: the Signing Key of the HMAC (0.2) RPA Step Signing credential.`);
  }
  if (keys.length === 0 && !legacyHmacKey) {
    throw new ConfigError(`The RPA Step Verification credential holds no key: add the public key of your RPA Step Signing credential under Public Keys.`);
  }
  return { keys, revokedBelow: revokedVersions(data.revokedVersions), legacyHmacKey };
}

/** The public keys that verify runs on this instance: the `keys` of verifySignedSteps and verifyStatement. */
export const instanceKeys = (v: StepVerify): string[] => v.keys.filter((k) => k.use === 'instance').map((k) => k.pem);

/** True when Revoked Versions refuses this version of this bot (version_revoked). */
export function isVersionRevoked(v: StepVerify, name: string, version: number): boolean {
  const below = v.revokedBelow.get(name);
  return below !== undefined && version < below;
}
