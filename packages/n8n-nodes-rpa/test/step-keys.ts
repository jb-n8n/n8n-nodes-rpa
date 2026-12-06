import { generateKeyPairSync } from 'node:crypto';
import { parseStepPrivateKey, signApproval, verifySignedSteps, type KeyPairSigner } from 'n8n-rpa-engine';

/**
 * The test key pair of the node tests, made at run time with its PEM text: no file holds a key block (the secret scan
 * reads every literal). Approvals are key-pair approvals (pw-steps/3) only.
 */
const PAIR = generateKeyPairSync('ed25519');
export const STEP_KEY_ID = 'approvals-test';
export const STEP_PRIVATE_KEY = PAIR.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
export const STEP_PUBLIC_KEY = PAIR.publicKey.export({ format: 'pem', type: 'spki' }) as string;
/** The instance harness.ts gives (getInstanceId) when a test sets none. */
export const STEP_INSTANCE = 'instance-1';

/** The data of an RPA Step Signing credential that holds the test key pair. */
export const STEP_SIGNING_DATA = { keyId: STEP_KEY_ID, privateKey: STEP_PRIVATE_KEY };
/** The data of an RPA Step Verification credential that holds the test public key for this instance. */
export const STEP_VERIFY_DATA = { keys: { values: [{ keyId: STEP_KEY_ID, publicKey: STEP_PUBLIC_KEY, use: 'instance' }] } };

/** The test key pair as Sign Steps signs with it: for `instance`, 30 days, AI repair allowed and pictures not. */
export function stepSigner(instance = STEP_INSTANCE, ai = { repair: true, pictures: false }): KeyPairSigner {
  return { kid: STEP_KEY_ID, key: parseStepPrivateKey(STEP_PRIVATE_KEY, 'Private Key'), instance, days: 30, ai };
}

/**
 * The signature column of a key-pair approval of `doc` with the test key pair: by `approvedBy`, for the Site Login
 * `siteLoginId` (none), on `instance` (STEP_INSTANCE), approved at `at` (now).
 */
export function stepSignature(doc: unknown, opts: { approvedBy: string; siteLoginId?: string; instance?: string; at?: Date }): string {
  const { approvedBy, siteLoginId, instance, at = new Date() } = opts;
  return signApproval(doc, stepSigner(instance), { approvedBy, at, ...(siteLoginId ? { siteLoginId } : {}) }).signature;
}

/**
 * Whether `signature` is a test-key approval of exactly `doc` by `approvedBy`, for the Site Login `siteLoginId` (none)
 * on `instance` (STEP_INSTANCE), valid at `now` (now).
 */
export function verifiesWithStepKey(
  doc: unknown, signature: string, opts: { approvedBy: string; siteLoginId?: string; instance?: string; now?: Date },
): boolean {
  const checked = verifySignedSteps(doc, signature, {
    keys: [STEP_PUBLIC_KEY], trusted: 'any-candidate', instance: opts.instance ?? STEP_INSTANCE, siteLogin: opts.siteLoginId ?? '', now: opts.now ?? new Date(),
  });
  return checked.ok && checked.statement.by === opts.approvedBy;
}
