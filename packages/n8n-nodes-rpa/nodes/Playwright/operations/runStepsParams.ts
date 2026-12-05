// Run Steps' parameters: the Steps document, the trust and repair settings, Options → Variables with the RPA Secret
// Variables credential merged in, and Expected File. Import Steps reads Variables and Expected File the same way.
import type { DownloadTemplate, FileCheck, OutputSpec, SecretTargets, TrustInput } from 'n8n-rpa-engine';
import { ConfigError, CREDENTIALS, secretTargetsConfig, secretVariablesConfig, signingKey, VARIABLE_NAME } from '../config.js';
import type { NodeContext } from '../context.js';
import { WAIT_FOR_MACHINE_DEFAULT_S, WAIT_FOR_MACHINE_MAX_S } from '../description/runSteps.js';
import type { Engine } from '../engine.js';
import { executionPolicy, secretCredential } from '../policy-gate.js';
import { acceptHmacUntilFor, checkSigningRequired, trustedKeysFor, type PolicyState } from '../policy.js';
import { instanceKeyPems, plainBotName, STEP_VERIFY_CREDENTIAL, stepVerifyConfig } from '../step-credentials.js';
import { FROM_APPROVED_BOT, NO_APPROVED_VERSION, readStepsFrom, STEPS_FROM, type ApprovedBot } from './approvedBot.js';
import { codeWorkflowOptions } from './codeWorkflow.js';
import {
  asBoolean, asNumber, asString, clamp, credentialId, errorMessage, field, isExpressionText, isObject, literalBoolean, literalString, rawParameter, readCommonOptions,
  rowCheckPatterns, rowChecks, runsOn, splitList, type CommonOptions,
} from './common.js';

export const EXPECTED_VERSION_WHOLE = 'Expected Version must be a whole number';
export const GOAL_NEEDS_TEXT = 'Goal is required when AI Repair is on';

export type StepsValue = { kind: 'empty' } | { kind: 'steps'; raw: unknown };

/** JSON text → value, or the parser's message (kept out of a catch block: the caller throws). */
function parseJson(text: string): { ok: true; value: unknown } | { ok: false; message: string } {
  let result: { ok: true; value: unknown } | { ok: false; message: string };
  try {
    result = { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    result = { ok: false, message: errorMessage(error) };
  }
  return result;
}

/**
 * The Steps parameter → empty (a first run) or the raw step document. Text is parsed once (a Data Table column holds
 * JSON text). Empty is exactly the engine's isEmptySteps: undefined, null, blank, [], or an object whose `steps` is [].
 * A valid document with the wrong shape is left to the engine (policy_violation).
 */
export function parseStepsParam(value: unknown): StepsValue {
  let v = value;
  if (typeof v === 'string') {
    if (v.trim() === '') return { kind: 'empty' };
    const parsed = parseJson(v);
    if (!parsed.ok) throw new ConfigError(`Steps is not valid JSON: ${parsed.message}`);
    v = parsed.value;
    if (typeof v === 'string' && v.trim() === '') return { kind: 'empty' };
  }
  if (v === undefined || v === null) return { kind: 'empty' };
  if (Array.isArray(v) && v.length === 0) return { kind: 'empty' };
  if (isObject(v) && Array.isArray(v.steps) && v.steps.length === 0) return { kind: 'empty' };
  return { kind: 'steps', raw: v };
}

export interface RunStepsParams {
  steps: StepsValue;
  startUrl: string;
  requireSignedSteps: boolean;
  signature: string;
  approvedBy: string;
  aiRepair: boolean;
  goal: string;
  /**
   * The Goal a failed repair is held by (repair-stop.ts): the Goal as typed, or, when it is an expression, the expression
   * as saved. A value built from the time or item data differs each run, and would let every run pay for the same repair.
   */
  goalKey: string;
  /** Expected File's raw collection value; turned into RepairInput.download with the engine's MIME table (expectedDownload). */
  expectedFile: unknown;
  output?: OutputSpec;
  vars: Record<string, string>;
  /** The names in `vars` that came from the RPA Secret Variables credential (withSecretVariables); [] without it. */
  secretVars: string[];
  /** The credential's May Be Typed Into (secretTargetsConfig); absent without the credential or when it is empty (no limit). */
  secretTargets?: SecretTargets;
  name: string;
  expectedVersion?: number;
  allowUnsignedWrites: boolean;
  deliverUnconfirmed: boolean;
  maxActions: number;
  maxTokens: number;
  breakerResetKey: string;
  /** Options → AI Repair Reset Key: a new value lets a repair that failed try again (repair-stop.ts). */
  repairResetKey: string;
  /** Show the Model Screenshots (desktop AI repair; literal). */
  showModelScreenshots: boolean;
  /** Options → One-Time Code Workflow: the workflow ID, '' when not set. */
  codeWorkflowId: string;
  /** Options → Code Timeout (Seconds), in ms. */
  codeTimeoutMs: number;
  common: CommonOptions;
}

/**
 * Expected Version: absent when empty; otherwise digits only after trimming (Data Table numbers may arrive as text), or
 * a configuration error. Number('0x3'), Number('1e0') and negative numbers are refused, not coerced.
 */
function expectedVersionOption(v: unknown): number | undefined {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return undefined;
  const text = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!/^\d+$/.test(text)) throw new ConfigError(EXPECTED_VERSION_WHOLE);
  return Number(text);
}

/** Options → Variables: fixedCollection { values: [{ name, value }] }. Not n8n expressions; {{var.name}} is replaced in steps. */
export function variablesOption(v: unknown): Record<string, string> {
  const vars: Record<string, string> = {};
  const entries = field(v, 'values');
  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = asString(field(entry, 'name')).trim();
    if (!name) continue;
    if (!VARIABLE_NAME.test(name)) throw new ConfigError(`Variable name "${name}" may only use letters, digits and underscores, and may not start with a digit`);
    vars[name] = asString(field(entry, 'value'));
  }
  return vars;
}

export const SECRET_VARIABLE_TWICE = (name: string) =>
  `Variable "${name}" is set both in Options → Variables and in the RPA Secret Variables credential: keep it in one of them.`;

/**
 * The run variables with the RPA Secret Variables credential's pairs merged in, as secret variables (the engine masks
 * their values from the run start, and only signed steps type them), and its May Be Typed Into as the engine's
 * secretTargets when it is filled (the engine checks it by value, so a plain variable holding the same value is checked
 * too). A name in both places is a configuration error that names the variable, never a value. Without the credential,
 * `p` as it is.
 */
export async function withSecretVariables(ctx: NodeContext, i: number, p: RunStepsParams): Promise<RunStepsParams> {
  if (credentialId(ctx, CREDENTIALS.secretVariables) === undefined) return p;
  // Through the instance policy's check: with Require Instance Policy on and no valid policy, policy_invalid, nothing used.
  const data = await secretCredential(ctx, CREDENTIALS.secretVariables, i);
  const secret = secretVariablesConfig(data);
  const secretTargets = secretTargetsConfig(data, Object.values(secret));
  for (const name of Object.keys(secret)) if (Object.hasOwn(p.vars, name)) throw new ConfigError(SECRET_VARIABLE_TWICE(name));
  return { ...p, vars: { ...p.vars, ...secret }, secretVars: Object.keys(secret), ...(secretTargets ? { secretTargets } : {}) };
}

/**
 * Under the instance policy's signing.required, refuses a run whose settings let steps nobody approved run (Require
 * Signed Steps off, or Allow Unsigned Writes on) with InstancePolicyError. Browser and desktop steps alike, before any
 * credential is read and before a browser or a machine is reached. Without the key it refuses nothing.
 */
export async function checkApprovalRequired(ctx: NodeContext, p: Pick<RunStepsParams, 'requireSignedSteps' | 'allowUnsignedWrites'>): Promise<void> {
  checkSigningRequired(await executionPolicy(ctx), p);
}

export const MISSING_VARIABLE_HINT = 'a secret goes in an RPA Secret Variables credential, any other value in Options → Variables';
/** A run that stopped on a variable nobody supplied (the engine's `missing input "<name>"`) says where its value goes. */
export const withVariableHint = (message: string): string => (/missing input "[A-Za-z0-9_]+"/.test(message) ? `${message} (${MISSING_VARIABLE_HINT})` : message);

/** The configured row checks, or undefined when none is set (only the configured checks run). */
function outputOption(opt: (name: string) => unknown): OutputSpec | undefined {
  return rowChecks(rowCheckPatterns(opt), splitList(asString(opt('requiredFields'))));
}

/**
 * Expected File (First Version) → RepairInput.download: only the fields that are set, and undefined when none is.
 * Numbers below 1 are "not set" (a fraction is floored first), like an empty text.
 */
export function expectedDownload(engine: Pick<Engine, 'MIME'>, v: unknown): DownloadTemplate | undefined {
  const file = field(v, 'file');
  const opt = (name: string): unknown => field(file, name);
  const types = opt('fileType');
  const mime = (Array.isArray(types) ? types : []).flatMap((t) => (typeof t === 'string' && t in engine.MIME ? [engine.MIME[t as keyof typeof engine.MIME] as string] : []));
  const positive = (x: unknown): number | undefined => {
    const n = typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : Number.NaN;
    return Number.isFinite(n) && Math.floor(n) >= 1 ? Math.floor(n) : undefined;
  };
  const name = asString(opt('namePattern')).trim();
  const minBytes = positive(opt('minBytes'));
  const columns = splitList(asString(opt('requiredColumns')));
  const minRows = positive(opt('minRows'));
  const check: FileCheck = {
    ...(name ? { name } : {}),
    ...(minBytes !== undefined ? { minBytes } : {}),
    ...(columns.length ? { columns } : {}),
    ...(minRows !== undefined ? { minRows } : {}),
  };
  if (!mime.length && Object.keys(check).length === 0) return undefined;
  return { ...(mime.length ? { mime } : {}), check };
}

/** Unreachable: executeRunSteps asks the Approved Steps Workflow before it reads an item. */
const BOT_NOT_FETCHED = 'Steps From is An Approved Bot, but the approved version was not fetched.';

/**
 * The steps and their approval as Steps From says: from the node's fields (This Node's Input), or, with An Approved Bot,
 * from the row the Approved Steps Workflow answered (approvedBotFor). Then the expected name is Bot Name and the expected
 * version the row's, and the caller requires signed steps and refuses unsigned writes: the row is believed only once the
 * engine's approval check passes. No row is a first run with AI Repair on, else a configuration error.
 */
function stepsAndApproval(
  fromBot: boolean, opt: (name: string) => unknown, get: (name: string, fallback: unknown) => unknown, aiRepair: boolean, bot: ApprovedBot | undefined,
): Pick<RunStepsParams, 'steps' | 'signature' | 'approvedBy' | 'name' | 'expectedVersion'> {
  if (!fromBot) {
    const expectedVersion = expectedVersionOption(opt('expectedVersion'));
    return {
      steps: parseStepsParam(get('steps', '')),
      signature: asString(get('signature', '')).trim(),
      approvedBy: asString(get('approvedBy', '')).trim(),
      name: asString(opt('name')).trim(),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    };
  }
  if (!bot) throw new ConfigError(BOT_NOT_FETCHED);
  if (bot.kind === 'refused') throw new ConfigError(bot.message);
  if (bot.kind === 'none') {
    if (!aiRepair) throw new ConfigError(NO_APPROVED_VERSION(bot.name));
    return { steps: { kind: 'empty' }, signature: '', approvedBy: '', name: bot.name };
  }
  return { steps: { kind: 'steps', raw: bot.raw }, signature: bot.signature, approvedBy: bot.approvedBy, name: bot.name, expectedVersion: bot.version };
}

/**
 * Run Steps' parameters for item `i`. `bot`: with Steps From → An Approved Bot, what the Approved Steps Workflow answered
 * (approvedBotFor, once per run of the node); then Require Signed Steps is on and Allow Unsigned Writes off whatever the
 * stored fields hold (the node hides them), and Steps, Signature, Approved By, Options → Name and Expected Version are
 * not read.
 */
export function readRunStepsParams(ctx: NodeContext, i: number, bot?: ApprovedBot): RunStepsParams {
  const get = (name: string, fallback: unknown): unknown => ctx.getNodeParameter(name, i, fallback);
  const fromBot = readStepsFrom(ctx) === FROM_APPROVED_BOT;
  // Literal-only switches first: an expression in any of them stops the item before anything else is read.
  const requireSignedSteps = fromBot ? true : literalBoolean(ctx, i, 'requireSignedSteps', 'Require Signed Steps', true);
  const allowUnsignedWrites = fromBot ? false : literalBoolean(ctx, i, 'options.allowUnsignedWrites', 'Allow Unsigned Writes', false);
  const deliverUnconfirmed = literalBoolean(ctx, i, 'options.deliverUnconfirmed', 'Deliver Unconfirmed Rows', false);
  // Literal and the same for every item: a per-item key would reset the login breaker item by item.
  const breakerResetKey = literalString(ctx, 'options.breakerResetKey', 'Login Breaker Reset Key');
  // Literal too: a per-item or per-run value would let every run try a failed repair again.
  const repairResetKey = literalString(ctx, 'options.repairResetKey', 'AI Repair Reset Key');
  // Literal: item data must not turn screenshots on where the owner turned them off. Off when the option is not saved:
  // n8n saves a collection's option only once someone adds it, and fills in no default for one that is absent, so this
  // fallback, not the description's default, decides for every node that never added it (in 0.2 it was on).
  const showModelScreenshots = literalBoolean(ctx, i, 'options.showModelScreenshots', 'Show the Model Screenshots', false);
  const common = readCommonOptions(ctx, i);
  const options = get('options', {});
  const opt = (name: string): unknown => field(options, name);
  const aiRepair = asBoolean(get('aiRepair', false), false);
  const goal = asString(get('goal', '')).trim();
  if (aiRepair && !goal) throw new ConfigError(GOAL_NEEDS_TEXT);
  const rawGoal = rawParameter(ctx, 'goal');
  const goalKey = isExpressionText(rawGoal) ? String(rawGoal).trim() : goal;
  const output = outputOption(opt);
  const { steps, signature, approvedBy, name, expectedVersion } = stepsAndApproval(fromBot, opt, get, aiRepair, bot);
  return {
    steps,
    startUrl: asString(get('startUrl', '')).trim(),
    requireSignedSteps,
    signature,
    approvedBy,
    aiRepair,
    goal,
    goalKey,
    expectedFile: get('expectedFile', {}),
    ...(output ? { output } : {}),
    vars: variablesOption(opt('variables')),
    secretVars: [],
    name,
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    allowUnsignedWrites,
    deliverUnconfirmed,
    maxActions: clamp(Math.floor(asNumber(opt('maxActions'), 40)), 1, 200),
    maxTokens: clamp(Math.floor(asNumber(opt('maxTokens'), 200_000)), 1000, 1_000_000),
    breakerResetKey,
    repairResetKey,
    showModelScreenshots,
    ...codeWorkflowOptions(ctx, opt),
    common,
  };
}

/** How desktop steps reach a Windows machine: directly (RPA Desktop Runner), or through RPA Control to a pool or a machine. */
export type DesktopConnection =
  | { kind: 'direct' }
  | { kind: 'control'; target: { pool: string } | { machine: string }; waitMs: number };

export const DESKTOP_CONNECTION_UNKNOWN = 'Desktop Connection must be Direct or Through RPA Control.';
export const CONTROL_TARGET_UNKNOWN = 'Machine or Pool must be A Pool or One Machine.';
export const CONTROL_TARGET_EMPTY = (label: string) => `${label} is empty: type the name RPA Control knows it by.`;
export const WAIT_FOR_MACHINE_INVALID = `Wait for a Free Machine must be a whole number of seconds from 0 to ${WAIT_FOR_MACHINE_MAX_S.toLocaleString('en-US')}.`;

/**
 * Desktop Connection and, Through RPA Control, Machine or Pool with its name and Wait for a Free Machine. A field that is
 * not saved has its default (Direct; A Pool; 300 s), so a node saved before these fields runs directly as it did. A
 * browser hides the fields, and n8n drops their values: then the run is direct. Everything but the wait is typed in, and
 * an expression is refused by name before anything is read or sent; the names are the same for every item.
 */
export function readDesktopConnection(ctx: NodeContext, i: number): DesktopConnection {
  if (runsOn(ctx) === 'browser') return { kind: 'direct' };
  const connection = literalString(ctx, 'desktopConnection', 'Desktop Connection') || 'direct';
  if (connection === 'direct') return { kind: 'direct' };
  if (connection !== 'control') throw new ConfigError(DESKTOP_CONNECTION_UNKNOWN);
  const kind = literalString(ctx, 'controlTarget', 'Machine or Pool') || 'pool';
  if (kind !== 'pool' && kind !== 'machine') throw new ConfigError(CONTROL_TARGET_UNKNOWN);
  const label = kind === 'pool' ? 'Pool Name' : 'Machine Name';
  const name = literalString(ctx, kind, label).trim();
  if (!name) throw new ConfigError(CONTROL_TARGET_EMPTY(label));
  const wait = ctx.getNodeParameter('waitForMachine', i, WAIT_FOR_MACHINE_DEFAULT_S);
  const seconds = typeof wait === 'number' ? wait : typeof wait === 'string' && /^\d+$/.test(wait.trim()) ? Number(wait) : Number.NaN;
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > WAIT_FOR_MACHINE_MAX_S) throw new ConfigError(WAIT_FOR_MACHINE_INVALID);
  return { kind: 'control', target: kind === 'pool' ? { pool: name } : { machine: name }, waitMs: seconds * 1000 };
}

export interface Identity { name: string | null; version: number | null; hash: string }

/** Name, version and hash of the steps as given, for error items and agent-lane Data (the engine reports them for script runs). */
export function stepsIdentity(engine: Engine, steps: StepsValue, optionName: string): Identity {
  if (steps.kind === 'empty') return { name: optionName || null, version: null, hash: '' };
  const doc = isObject(steps.raw) ? steps.raw : undefined;
  const name = typeof doc?.name === 'string' && doc.name.trim() ? doc.name : optionName || null;
  const version = typeof doc?.version === 'number' ? doc.version : null;
  let hash = '';
  try {
    hash = engine.scriptHash(steps.raw);
  } catch {
    hash = '';
  }
  return { name, version, hash };
}

/** What a run checks its approval with (approvalKeys): the parts of the engine's TrustInput that come from credentials and the policy. */
export type ApprovalKeys = Pick<TrustInput, 'key' | 'verify' | 'revokedBelow' | 'acceptHmacUntil'> & {
  /** The HMAC key came from RPA Step Signing on this Run Steps (the 0.2 layout), not from the verify credential. */
  keyFromSigning?: true;
};

/**
 * Whether this node never reads RPA Step Signing: Run Steps with Steps From → An Approved Bot, where its slot is hidden
 * (Playwright.node.ts), also when a stored node still holds one. The workflow that runs a bot holds no key that approves
 * steps. Sign Steps, Import Steps and This Node's Input are unchanged. An expression in Steps From never gets here: the
 * run refuses it first (readStepsFrom).
 */
export function signingNotRead(ctx: NodeContext): boolean {
  return rawParameter(ctx, 'operation') === 'runSteps' && rawParameter(ctx, STEPS_FROM) === FROM_APPROVED_BOT;
}

/** Run Steps with An Approved Bot, an HMAC (0.2) approval and no Legacy HMAC Key: what to do, as a configuration error. */
export const HMAC_APPROVED_BOT_NEEDS_LEGACY_KEY =
  'The approved version of this bot has an HMAC (0.2) approval. With Steps From set to An Approved Bot, Run Steps checks it only with the Legacy HMAC Key of the RPA Step Verification credential, and this node has none. Put the Signing Key of the 0.2 approvals in the Legacy HMAC Key of the RPA Step Verification credential, or approve the bot again with a key pair.';

/** The policy's trusted fingerprints (trustedKeysFor) as TrustInput takes them: a list, or 'any-candidate'. */
export function trustedSet(policy: PolicyState): string[] | 'any-candidate' {
  const trusted = trustedKeysFor(policy);
  return typeof trusted === 'string' ? 'any-candidate' : [...trusted];
}

/**
 * The keys a run of these steps checks their approval with, read from the credentials the row's signature needs and
 * no other (the `pw3.` prefix decides, as in the engine's verifyApproval):
 * - a key-pair approval (pw-steps/3): the RPA Step Verification credential's This Instance public keys, the policy's
 *   trusted fingerprints (signing.trustedKeys, else 'any-candidate'), and n8n's instance id. The RPA Step Signing
 *   credential is never read for one, even when it is attached: a run never needs the private key.
 * - an HMAC approval (pw-steps/2), and unsigned steps: the verify credential's Legacy HMAC Key when it has one; else,
 *   as in 0.2, the Signing Key of an HMAC RPA Step Signing credential on this node (one with Key Type Ed25519 holds no
 *   HMAC key and is not used); and the policy's acceptHmacUntil.
 * With the verify credential and a signed bot, its Revoked Versions floor for the bot's name (plainBotName).
 * Run Steps with Steps From → An Approved Bot never reads RPA Step Signing (signingNotRead): an HMAC approval is then
 * checked with the Legacy HMAC Key alone, and without one it is refused (HMAC_APPROVED_BOT_NEEDS_LEGACY_KEY).
 */
export async function approvalKeys(ctx: NodeContext, engine: Engine, i: number, p: RunStepsParams): Promise<ApprovalKeys> {
  return approvalKeysFor(ctx, engine, i, p.signature, p.signature.trim() !== '' && p.steps.kind === 'steps' ? p.steps.raw : undefined);
}

/**
 * approvalKeys for a signature and the steps it signs (undefined for no steps): also what Sign Steps' Check Only checks
 * a stored approval with when its node has the verify credential, so that it says what a run would.
 */
export async function approvalKeysFor(ctx: NodeContext, engine: Engine, i: number, signature: string, raw: unknown): Promise<ApprovalKeys> {
  const policy = await executionPolicy(ctx);
  const verify = raw !== undefined && credentialId(ctx, STEP_VERIFY_CREDENTIAL) !== undefined ? stepVerifyConfig(await ctx.getCredentials(STEP_VERIFY_CREDENTIAL, i), engine) : undefined;
  const nv = verify ? engine.nameAndVersion(raw) : null;
  const below = nv ? verify?.revokedBelow.get(plainBotName(nv.name, engine)) : undefined;
  const floor = below !== undefined ? { revokedBelow: below } : {};
  if (engine.isKeyPairSignature(signature)) {
    const trusted = trustedSet(policy);
    return {
      ...floor,
      ...(verify ? { verify: { keys: instanceKeyPems(verify), trusted, instance: ctx.getInstanceId() } } : {}),
    };
  }
  const until = acceptHmacUntilFor(policy);
  const keys: ApprovalKeys = { ...floor, ...(until !== undefined ? { acceptHmacUntil: until } : {}) };
  if (verify?.legacyHmacKey) return { ...keys, key: verify.legacyHmacKey };
  if (signingNotRead(ctx)) {
    // No key would check it, so the engine would refuse it too; this says what to do in this mode.
    if (raw !== undefined && signature.trim() !== '') throw new ConfigError(HMAC_APPROVED_BOT_NEEDS_LEGACY_KEY);
    return keys;
  }
  if (credentialId(ctx, CREDENTIALS.signing) === undefined) return keys;
  const data = await ctx.getCredentials(CREDENTIALS.signing, i);
  // An Ed25519 signing credential: its private key is not read here, and it holds no HMAC key.
  if (data.keyType === 'ed25519') return keys;
  return { ...keys, key: signingKey(data), keyFromSigning: true };
}

/** Said once per execution when Run Steps checks an HMAC approval with an RPA Step Signing credential attached to it. */
export const SIGNING_ON_RUN_STEPS =
  'Run Steps checked an HMAC approval (pw-steps/2) with the RPA Step Signing credential attached to it. Put that Signing Key in the Legacy HMAC Key of an RPA Step Verification credential and attach that one instead: Run Steps then holds no key that can approve steps.';

/**
 * Said once per execution when signed steps run with an RPA Step Signing credential attached to Run Steps that this run
 * did not use: a key-pair approval (the credential is never read for one), or an HMAC approval checked with the verify
 * credential's Legacy HMAC Key or met by an Ed25519 credential, which holds no HMAC key. It speaks of this run only: older
 * rows with an HMAC approval may still need the key, so it gives SIGNING_ON_RUN_STEPS's advice for them.
 */
export const SIGNING_NOT_USED =
  'This run did not use the RPA Step Signing credential attached to Run Steps: approvals are checked with RPA Step Verification. Take the credential off this node, so that the workflow that runs a bot does not hold a key that approves steps. If steps approved with an HMAC (0.2) key still run here, first put that Signing Key in the Legacy HMAC Key of an RPA Step Verification credential and attach that one.';

const hintsGiven = new WeakMap<NodeContext, Set<string>>();
/**
 * The execution hints of a run's approval, each at most once per execution: an HMAC approval (pw-steps/2) runs with
 * hmacDeprecated until acceptHmacUntil (after it the run refuses, and says so); SIGNING_ON_RUN_STEPS when its key came
 * from RPA Step Signing; and SIGNING_NOT_USED when RPA Step Signing is attached and its key was not used, whatever the
 * kind of approval. The credential is not read for it: attached is enough. Unsigned steps add none. Where the node never
 * reads RPA Step Signing (signingNotRead: its slot is hidden), neither of the two hints about it applies.
 */
export function approvalHints(ctx: NodeContext, engine: Engine, p: RunStepsParams, keys: ApprovalKeys, now: Date = new Date()): void {
  if (p.signature.trim() === '') return;
  const hmac = !engine.isKeyPairSignature(p.signature);
  const until = keys.acceptHmacUntil ?? engine.ACCEPT_HMAC_UNTIL;
  const signingHints = !signingNotRead(ctx);
  const messages = [
    ...(hmac && now.toISOString().slice(0, 10) <= until ? [engine.hmacDeprecated(until)] : []),
    ...(signingHints && keys.keyFromSigning ? [SIGNING_ON_RUN_STEPS] : []),
    ...(signingHints && !keys.keyFromSigning && credentialId(ctx, CREDENTIALS.signing) !== undefined ? [SIGNING_NOT_USED] : []),
  ];
  let given = hintsGiven.get(ctx);
  if (!given) hintsGiven.set(ctx, (given = new Set()));
  for (const message of messages) {
    if (given.has(message)) continue;
    given.add(message);
    ctx.addExecutionHints({ message, type: 'warning', location: 'outputPane' });
  }
}

/** The engine's trust settings for a run of these steps; `siteLoginId` (browser steps) binds the signature to the Site Login. */
export function trustInput(p: RunStepsParams, keys: ApprovalKeys, siteLoginId?: string): TrustInput {
  return {
    required: p.requireSignedSteps,
    signature: p.signature,
    approvedBy: p.approvedBy,
    ...(keys.key ? { key: keys.key } : {}),
    ...(keys.verify ? { verify: keys.verify } : {}),
    ...(keys.revokedBelow !== undefined ? { revokedBelow: keys.revokedBelow } : {}),
    ...(keys.acceptHmacUntil !== undefined ? { acceptHmacUntil: keys.acceptHmacUntil } : {}),
    allowUnsignedWrites: p.allowUnsignedWrites,
    expect: {
      ...(p.name ? { name: p.name } : {}),
      ...(p.expectedVersion !== undefined ? { version: p.expectedVersion } : {}),
      ...(siteLoginId ? { siteLoginId } : {}),
    },
  };
}
