import {
  approvalRefused, nameMismatch, NOT_KEY_PAIR_APPROVAL, PW3_WITHOUT_VERIFY, startSiteMismatch, TRUST_KEY_NOT_ACCEPTED, UNSIGNED_CHANGE_PASSWORD,
  UNSIGNED_REQUIRED, UNSIGNED_SECRET_FILL, UNSIGNED_WRITES, versionMismatch, versionRevoked,
} from '../messages.js';
import { flattenSteps } from '../policy/validate.js';
import { startHostOf } from '../sign.js';
import type { AiChoice } from '../ai-setting.js';
import { ENVELOPE_PREFIX, verifySignedSteps, verifyStatement, type StatementCheck, type StepsStatement } from '../sign3.js';
import { parseScript } from '../steps/parse.js';
import { hostOf } from '../steps/urls.js';
import type { PortalPolicy, Script, Step } from '../types.js';

/**
 * Everything the run knows about who approved the steps. JSON-serialisable. Only a signature that starts with `pw3.`,
 * a key-pair approval (pw-steps/3), can pass: it is checked with `verify`. Any other present signature is refused.
 */
export interface TrustInput {
  /** Require Signed Steps. */
  required: boolean;
  signature?: string;
  approvedBy?: string;
  /**
   * The public keys (PEM) of the verify credential's This Instance keys; the fingerprints the instance
   * policy trusts (signing.trustedKeys), or 'any-candidate' when it lists none; and this n8n instance's id.
   */
  verify?: { keys: string[]; trusted: string[] | 'any-candidate'; instance: string };
  /** Revoked Versions for this bot: a signed version below it refuses (version_revoked), whatever its approval. */
  revokedBelow?: number;
  /** Options → Allow Unsigned Writes. */
  allowUnsignedWrites?: boolean;
  /** Values the signed steps must match: Options → Name, Expected Version, and the attached Site Login credential id. */
  expect?: { name?: string; version?: number; siteLoginId?: string };
}

/** A refusal; `configError` when the trust input itself is not one this version accepts (trustInputRefusal). */
export type TrustResult = { ok: true; signed: boolean } | { ok: false; code: 'script_untrusted'; message: string; configError?: true };

/**
 * A trust input this version does not take, whatever the steps: one that carries a `key` (the shared key of 0.2), which
 * only a caller outside TypeScript can still pass. Refused as a configuration error before anything runs; the value is
 * never read into the message. Undefined for every other input.
 */
export function trustInputRefusal(trust: TrustInput): TrustResult | undefined {
  return typeof trust === 'object' && trust !== null && Object.hasOwn(trust, 'key')
    ? { ok: false, code: 'script_untrusted', message: TRUST_KEY_NOT_ACCEPTED, configError: true }
    : undefined;
}

/** Whether a signature is a key-pair approval (pw-steps/3). Every other present signature is refused (NOT_KEY_PAIR_APPROVAL). */
export const isKeyPairSignature = (signature: unknown): boolean => typeof signature === 'string' && signature.startsWith(ENVELOPE_PREFIX);

/** A version below the bot's Revoked Versions floor, or undefined. */
function revoked(name: string, version: number, trust: TrustInput): TrustResult | undefined {
  const below = trust.revokedBelow;
  return typeof below === 'number' && version < below ? refuse(versionRevoked(name, version, below)) : undefined;
}

/**
 * The check of a present signature, the one code path of the browser lane (checkTrust) and the desktop task
 * (checkDesktopTrust). It fails closed:
 * - a signature that does not start with `pw3.` is not a key-pair approval: NOT_KEY_PAIR_APPROVAL, whatever else the
 *   input holds. No key, setting or date makes one run.
 * - a key-pair approval (pw-steps/3): without `verify`, PW3_WITHOUT_VERIFY; then verifySignedSteps with the verify
 *   credential's keys, the trusted fingerprints, the attached Site Login (expect.siteLoginId, '' for none) and the
 *   instance, at `now`. Its refusals (key_untrusted, bind_mismatch, statement_expired, statement_not_yet_valid,
 *   steps_mismatch, ...) name their code. A signed version below revokedBelow refuses with version_revoked.
 * What the run still checks (Expected Name and Version, the start site) is the caller's.
 */
export function verifyApproval(raw: unknown, trust: TrustInput, now: Date = new Date()): TrustResult {
  if (!isKeyPairSignature(trust.signature)) return refuse(NOT_KEY_PAIR_APPROVAL);
  const checked = keyPairCheck(raw, trust, now);
  if (!checked) return refuse(PW3_WITHOUT_VERIFY);
  if (!checked.ok) return refuse(approvalRefused(checked.reason));
  return revoked(checked.statement.name, checked.statement.version, trust) ?? { ok: true, signed: true };
}

/** The check of a key-pair approval with the verify credential's keys, or undefined without them. */
function keyPairCheck(raw: unknown, trust: TrustInput, now: Date): StatementCheck | undefined {
  const v = trust.verify;
  if (!v) return undefined;
  return verifySignedSteps(raw, trust.signature as string, { keys: v.keys, trusted: v.trusted, siteLogin: trust.expect?.siteLoginId ?? '', instance: v.instance, now });
}

/**
 * A key-pair approval made on another n8n instance (after a restore to a new database, or steps brought over from an
 * n8n with the same key pair), that would run here but for its binding: verifySignedSteps with the same keys, trusted
 * set and Site Login refuses it with bind_mismatch only, its instance is not this one, and its version is not below
 * Revoked Versions. Returns its statement and the fingerprint of the key that verified it, what re-signing it here
 * carries over (rebound). Undefined for every other row: one that runs here as it is, one for another Site Login of
 * this instance, a signature that is not a key-pair approval, or one that does not verify (an untrusted key, changed
 * steps, expired).
 */
export function approvalFromElsewhere(raw: unknown, trust: TrustInput, now: Date = new Date()): { statement: StepsStatement; fingerprint: string } | undefined {
  const v = trust.verify;
  if (!v || !isKeyPairSignature(trust.signature)) return undefined;
  const signature = trust.signature as string;
  const checked = keyPairCheck(raw, trust, now);
  if (!checked || checked.ok || checked.reason !== 'bind_mismatch') return undefined;
  const read = verifyStatement(signature, { keys: v.keys, trusted: v.trusted, now });
  if (!read.ok || read.statement.bind.instance === v.instance) return undefined;
  if (revoked(read.statement.name, read.statement.version, trust)) return undefined;
  return { statement: read.statement, fingerprint: read.fingerprint };
}

/**
 * The approver's AI choices for a run of these steps (effectiveAi's `approval`): a key-pair approval's signed `ai`,
 * checked exactly as the trust gate checks it. A signature that is not a key-pair approval, or one that does not verify,
 * allows nothing (the gate refuses the run anyway). No signature: undefined, no limit.
 */
export function approvalAi(raw: unknown, trust: TrustInput, now: Date = new Date()): AiChoice | undefined {
  if (!hasSignature(trust)) return undefined;
  if (!isKeyPairSignature(trust.signature)) return { repair: false, pictures: false };
  const checked = keyPairCheck(raw, trust, now);
  return checked?.ok ? { repair: checked.statement.ai.repair, pictures: checked.statement.ai.pictures } : { repair: false, pictures: false };
}

/** Empty steps: undefined, null, a blank string, [] or an object whose `steps` is []. Nothing else (`{}` is not empty). */
export function isEmptySteps(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw === 'string') return raw.trim() === '';
  if (Array.isArray(raw)) return raw.length === 0;
  if (typeof raw === 'object') {
    const steps = (raw as { steps?: unknown }).steps;
    return Array.isArray(steps) && steps.length === 0;
  }
  return false;
}

/** A signature is present when it is a string that is not blank. 'null' and 'undefined' are present (and never valid). */
export function hasSignature(t: TrustInput): boolean {
  return typeof t.signature === 'string' && t.signature.trim() !== '';
}

/**
 * Intents of the steps unsigned steps may not contain unless Allow Unsigned Writes is on, inside paginate too: signIn,
 * submit, download with `via`, and a step with `allow`.
 */
export function unsignedWrites(steps: Step[]): string[] {
  return flattenSteps(steps)
    .filter((s) => 'signIn' in s || 'submit' in s || ('download' in s && s.download.via !== undefined) || (s.allow?.length ?? 0) > 0)
    .map((s) => s.intent);
}

/** Whether any step, paginate bodies included, is a fill with `secret: true`. */
export function hasSecretFill(steps: Step[]): boolean {
  return flattenSteps(steps).some((s) => 'fill' in s && s.fill.secret === true);
}

/** Whether a signIn sets a new password (signIn.changePassword): like a secret fill, only signed steps may. */
export function hasChangePassword(steps: Step[]): boolean {
  return flattenSteps(steps).some((s) => 'signIn' in s && s.signIn.changePassword !== undefined);
}

const refuse = (message: string): TrustResult => ({ ok: false, code: 'script_untrusted', message });
function tryParse(raw: unknown, defaultStartUrl: string): Script | undefined {
  try {
    // Same default start as the lane, so a document the lane runs is always the document the gate checked.
    return parseScript(raw, { defaultStartUrl });
  } catch {
    return undefined;
  }
}

/**
 * The trust gate. It runs before the browser opens, in this order: a trust input with a `key` (trustInputRefusal); first-run exemption; a present signature is
 * always verified (verifyApproval: only a key-pair approval, with the verify credential's keys, can pass); absent and
 * required → UNSIGNED_REQUIRED; a fill with secret in unsigned steps → UNSIGNED_SECRET_FILL; a signIn
 * with changePassword in unsigned steps → UNSIGNED_CHANGE_PASSWORD (whatever Allow Unsigned Writes says); unsigned
 * writes without Allow Unsigned Writes → UNSIGNED_WRITES; signed steps must then match Expected Name, Expected Version
 * and the run's start site. A document that does not parse passes the gate when nothing else refuses it, and the shape
 * check reports it as policy_violation. `now` is the time approvals are checked at (now when absent).
 */
export function checkTrust(raw: unknown, trust: TrustInput, ctx: { policy: PortalPolicy; firstRun: boolean; now?: Date }): TrustResult {
  // Before the first-run exemption: a trust input with a shared key is a configuration error on every run.
  const notTaken = trustInputRefusal(trust);
  if (notTaken) return notTaken;
  // Nothing from the input runs on a first run, and its only output is a Repaired steps item that still needs Sign Steps.
  if (ctx.firstRun) return { ok: true, signed: false };
  const script = tryParse(raw, ctx.policy.startUrl);
  if (hasSignature(trust)) {
    const approved = verifyApproval(raw, trust, ctx.now);
    if (!approved.ok) return approved;
    if (!script) return { ok: true, signed: true };
    return boundValues(raw, script, trust, ctx.policy);
  }
  if (trust.required) return refuse(UNSIGNED_REQUIRED);
  if (!script) return { ok: true, signed: false };
  // Stricter than the unsigned-writes switch: a secret fill is never run from unsigned steps.
  if (hasSecretFill(script.steps)) return refuse(UNSIGNED_SECRET_FILL);
  // The same for a new password typed by a signIn, whatever Allow Unsigned Writes says: an unsigned signIn may run with
  // that switch on, but whoever supplies unsigned steps must not choose the site's next password.
  if (hasChangePassword(script.steps)) return refuse(UNSIGNED_CHANGE_PASSWORD);
  if (!trust.allowUnsignedWrites && unsignedWrites(script.steps).length > 0) return refuse(UNSIGNED_WRITES);
  return { ok: true, signed: false };
}

function boundValues(raw: unknown, script: Script, trust: TrustInput, policy: PortalPolicy): TrustResult {
  const want = trust.expect ?? {};
  // Trimmed the same way runTask trims Options → Name: spaces around Expected Name never refuse, blank means unset.
  const wantName = typeof want.name === 'string' ? want.name.trim() : '';
  if (wantName && script.name !== wantName) return refuse(nameMismatch(script.name ?? '', wantName));
  const rawVersion: unknown = want.version;
  const versionSet = !(rawVersion === undefined || rawVersion === null || (typeof rawVersion === 'string' && rawVersion.trim() === ''));
  if (versionSet) {
    const wantVersion = Number(rawVersion);
    if (!Number.isInteger(wantVersion) || script.version !== wantVersion) return refuse(versionMismatch(script.version ?? 0, rawVersion as number));
  }
  const signedHost = startHostOf(raw);
  const runHost = hostOf(policy.startUrl);
  if (signedHost !== runHost) return refuse(startSiteMismatch(signedHost, runHost));
  return { ok: true, signed: true };
}
