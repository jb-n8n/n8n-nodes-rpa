import type { StepSigningKey } from 'n8n-rpa-engine';
import { ConfigError, type CredentialData } from './config.js';
import type { Engine } from './engine.js';

/**
 * The two credentials of pw-steps/3 approvals, read for the operations:
 * - RPA Step Signing (playwrightScriptSigningApi) signs: an Ed25519 key pair, a Key ID and a PKCS#8 private key. Only
 *   Sign Steps holds it.
 * - RPA Step Verification (rpaStepVerifyApi) checks: Ed25519 public keys with their use, and Revoked Versions. Its
 *   public keys cannot sign: they are StepPublicKey values, and the engine's signStepStatement signs only with a
 *   StepSigningKey, which only the signing credential's Private Key gives.
 *
 * The key texts are parsed by the engine (parseStepPublicKey, parseStepPrivateKey: one accepted form each); a refusal
 * names the field and the reason and holds nothing of the text. The engine loads on first use, so the readers take it.
 */

/** The verify credential's type name, a stored identifier. */
export const STEP_VERIFY_CREDENTIAL = 'rpaStepVerifyApi';

/** The engine functions the readers use. */
export type StepKeyEngine = Pick<Engine, 'parseKeyId' | 'parseStepPrivateKey' | 'parseStepPublicKey' | 'StepKeyError' | 'MAX_CANDIDATE_KEYS' | 'IGNORED_CODE_POINT_RANGES'>;

const IN_SIGNING = 'in the RPA Step Signing credential';
const IN_VERIFY = 'in the RPA Step Verification credential';

/** The signing credential: a pw-steps/3 key pair. */
export interface StepSigning { kid: string; key: StepSigningKey }

/**
 * A signing credential saved with the shared key of release 0.2 (Key Type HMAC): it never signs. Its stored key is not
 * read, and is not in the message.
 */
export const SIGNING_SHARED_KEY =
  'The RPA Step Signing credential holds a shared signing key (HMAC, from release 0.2), which no longer signs approvals. Make a key pair with the setup command (npx n8n-nodes-rpa setup --replace-signing-key) and use that credential.';

/** A public key of the verify credential. `pem` is what verifySignedSteps and verifyStatement take in `keys`. */
export interface StepVerifyKey {
  kid: string;
  pem: string;
  /** keyFingerprintOf the key: what the instance policy lists in signing.trustedKeys. */
  fingerprint: string;
}

/**
 * The verify credential. Its keys of Use This Instance verify runs here. A key row saved with any other Use (a value no
 * release offers) is not trusted for anything: it is listed apart, never read as a key of this instance.
 */
export interface StepVerify {
  instanceKeys: readonly StepVerifyKey[];
  /** The key rows whose Use is not This Instance: shown by the credential's test, never used to verify. */
  ignoredKeys: readonly StepVerifyKey[];
  /** Revoked Versions: a bot name's plainBotName → the lowest version that may run (versions below it are revoked). */
  revokedBelow: ReadonlyMap<string, number>;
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
 * RPA Step Signing → its key pair: a Key ID and a Private Key. A credential saved with the shared key of release 0.2
 * is refused (SIGNING_SHARED_KEY): its stored Key Type is anything but Ed25519 (0.3 stored "hmac", or nothing, which
 * was that field's default), or it holds a Signing Key and no Private Key. Releases from 0.4 store no Key Type.
 */
export function stepSigningConfig(data: CredentialData, engine: StepKeyEngine): StepSigning {
  const keyType = data.keyType;
  if ((keyType !== undefined && keyType !== 'ed25519') || (keyType === undefined && filled(data.secretKey) && !filled(data.privateKey))) {
    throw new ConfigError(SIGNING_SHARED_KEY);
  }
  const kid = parsed(engine, () => engine.parseKeyId(literal(data.keyId, `Key ID ${IN_SIGNING}`), `Key ID ${IN_SIGNING}`));
  const key = parsed(engine, () => engine.parseStepPrivateKey(data.privateKey, `Private Key ${IN_SIGNING}`));
  return { kid, key };
}

const REVOKED_LINE = /^(.*?)[ \t]*:[ \t]*below[ \t]+([0-9]+)$/;
/** A bot name as Revoked Versions takes it: characters other than white space and controls, with single spaces (U+0020) between them only. */
const LISTED_NAME = /^[^\s\p{Cc}]+(?: [^\s\p{Cc}]+)*$/u;

const invisibleSets = new WeakMap<StepKeyEngine['IGNORED_CODE_POINT_RANGES'], RegExp>();
/**
 * The invisible characters of names: the engine's fixed table of ignored code points (default-ignorable, and what UTS 46
 * maps to nothing), each spelled out, so every Node version strips the same ones whatever its own Unicode data.
 */
function invisibleIn(engine: StepKeyEngine): RegExp {
  const ranges = engine.IGNORED_CODE_POINT_RANGES;
  let set = invisibleSets.get(ranges);
  if (!set) {
    const hex = (c: number) => `\\u{${c.toString(16)}}`;
    set = new RegExp(`[${ranges.map(([a, b]) => (a === b ? hex(a) : `${hex(a)}-${hex(b)}`)).join('')}]`, 'gu');
    invisibleSets.set(ranges, set);
  }
  return set;
}

/**
 * The plain form of a bot name, in which Revoked Versions compares names: NFC, invisible characters (invisibleIn: zero
 * width, bidi marks, fillers) removed, leading and trailing white space removed, every inner run of white space as one
 * space. A bot whose name differs from a listed one only by such characters is revoked by it. Letter case is kept: names
 * are compared with their case everywhere.
 */
export const plainBotName = (name: string, engine: StepKeyEngine): string =>
  name.normalize('NFC').replace(invisibleIn(engine), '').trim().replace(/\s+/g, ' ');

/** Revoked Versions: one `<bot name>: below <version>` per line, blank lines ignored, each bot once; keyed by plainBotName. */
function revokedVersions(value: unknown, engine: StepKeyEngine): Map<string, number> {
  const label = `Revoked Versions ${IN_VERIFY}`;
  const out = new Map<string, number>();
  literal(value, label)
    .split(/\r\n|\r|\n/)
    .forEach((raw, i) => {
      // Only spaces and tabs around the line are dropped: any other white space or invisible character stays in the name.
      const line = raw.replace(/^[ \t]+|[ \t]+$/g, '');
      if (!line) return;
      const m = REVOKED_LINE.exec(line);
      const below = m ? Number(m[2]) : NaN;
      if (!m || !m[1] || !Number.isSafeInteger(below) || below < 1) {
        throw new ConfigError(`Line ${i + 1} of ${label} must read <bot name>: below <version>, with a whole number from 1, for example orders-export: below 7.`);
      }
      if (!LISTED_NAME.test(m[1]) || m[1].replace(invisibleIn(engine), '') !== m[1]) {
        throw new ConfigError(
          `Line ${i + 1} of ${label} has a bot name with an invisible character, or with white space other than one space between words: type the name with visible characters and single spaces.`,
        );
      }
      const name = plainBotName(m[1], engine);
      if (out.has(name)) throw new ConfigError(`Line ${i + 1} of ${label} names a bot that an earlier line names: give each bot one line.`);
      out.set(name, below);
    });
  return out;
}

/** A Key ID or Public Key cell that holds something: a string that is not blank, or any other value (refused later). */
const filled = (v: unknown) => v !== undefined && v !== null && (typeof v !== 'string' || v.trim() !== '');

/**
 * RPA Step Verification → its This Instance keys (a row without a Use is one), the rows of any other Use apart (never
 * trusted), and Revoked Versions. Refuses a credential that holds no key of this instance, more key rows than
 * verification takes (counted before any key is read), a key or Key ID listed twice, and any field that is not as
 * described. A Legacy HMAC Key that a 0.3 credential may still hold is never read.
 */
export function stepVerifyConfig(data: CredentialData, engine: StepKeyEngine): StepVerify {
  const raw = (data.keys as { values?: unknown } | undefined)?.values;
  const rows = (Array.isArray(raw) ? raw : []).map((entry: unknown) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}));
  const count = rows.filter((row) => filled(row.keyId) || filled(row.publicKey)).length;
  if (count > engine.MAX_CANDIDATE_KEYS) {
    throw new ConfigError(`The RPA Step Verification credential lists ${count} public keys; Run Steps checks at most ${engine.MAX_CANDIDATE_KEYS}.`);
  }
  const instanceKeys: StepVerifyKey[] = [];
  const ignoredKeys: StepVerifyKey[] = [];
  const seen: { n: number; kid: string; fingerprint: string }[] = [];
  rows.forEach((row, i) => {
    const n = i + 1;
    const keyIdText = literal(row.keyId, `Key ID ${n} ${IN_VERIFY}`);
    const publicKeyText = literal(row.publicKey, `Public Key ${n} ${IN_VERIFY}`);
    if (!keyIdText.trim() && !publicKeyText.trim()) return;
    const kid = parsed(engine, () => engine.parseKeyId(keyIdText, `Key ID ${n} ${IN_VERIFY}`));
    const key = parsed(engine, () => engine.parseStepPublicKey(publicKeyText, `Public Key ${n} ${IN_VERIFY}`));
    const use = literal(row.use, `Use of key ${n} ${IN_VERIFY}`) || 'instance';
    const sameKey = seen.find((k) => k.fingerprint === key.fingerprint);
    if (sameKey) throw new ConfigError(`Public Key ${n} ${IN_VERIFY} is the same key as public key ${sameKey.n}: list each key once.`);
    const sameId = seen.find((k) => k.kid === kid);
    if (sameId) throw new ConfigError(`Key ID ${n} ${IN_VERIFY} is the Key ID of public key ${sameId.n} as well: give each key its own.`);
    seen.push({ n, kid, fingerprint: key.fingerprint });
    // Any Use but This Instance (such as one a development build offered) trusts the key for nothing.
    (use === 'instance' ? instanceKeys : ignoredKeys).push({ kid, pem: key.pem, fingerprint: key.fingerprint });
  });
  if (instanceKeys.length === 0) {
    throw new ConfigError(`The RPA Step Verification credential holds no key: add the public key of your RPA Step Signing credential under Public Keys.`);
  }
  return { instanceKeys, ignoredKeys, revokedBelow: revokedVersions(data.revokedVersions, engine) };
}

/** The public keys that verify runs on this instance, as verifySignedSteps and verifyStatement take them in `keys`. */
export const instanceKeyPems = (v: StepVerify): string[] => v.instanceKeys.map((k) => k.pem);

/** True when Revoked Versions refuses this version of this bot (version_revoked); names compare in plainBotName form. */
export function isVersionRevoked(v: StepVerify, name: string, version: number, engine: StepKeyEngine): boolean {
  const below = v.revokedBelow.get(plainBotName(name, engine));
  return below !== undefined && version < below;
}

/** A name for a message: printable ASCII as it is, every other character as \u{hex}, so look-alike letters show. */
export const shownName = (name: string): string =>
  [...name].map((c) => (/^[\x20-\x7e]$/.test(c) ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`)).join('');
