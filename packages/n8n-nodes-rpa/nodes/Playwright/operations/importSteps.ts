import { NodeConnectionTypes, NodeOperationError, type IBinaryKeyData, type IDataObject, type INodeExecutionData, type IPairedItemData } from 'n8n-workflow';
import type {
  AdoptInput, AdoptResult, BrowserEndpoint, DesktopDraft, Draft, ErrorCode, FlowNode, ImportOptions, ImportReport, ImportSource, Masker, OutputSpec, PortalPolicy, Proposal,
  TryOutcome, UiPathFlow,
} from 'n8n-rpa-engine';
import { ConfigError, CREDENTIALS, namedHosts, policyFor, siteLoginConfig, type SiteLogin } from '../config.js';
import { RPA_CONTROL_CREDENTIAL } from '../control.js';
import type { NodeContext } from '../context.js';
import { emitAudit, isPolicyRefusal, workflowActor } from '../audit/event.js';
import type { Engine } from '../engine.js';
import { CHECKED_NOT_RUN, configNodeError, decisionFor, errorJson, failedOnCode, guidanceFor, shownMessage } from '../errors.js';
import { PACKAGE_VERSION } from '../guidance.js';
import { breakerFor, noteRepairRan, repairAlreadyRan, runGuarded, siteLoginGuard, type GuardedResult } from '../execute.js';
import {
  DESKTOP_DOCUMENT_EVIDENCE_LINE, DESKTOP_EVIDENCE_LINE, DESKTOP_RECORDING_EVIDENCE_LINE, importAddedSteps, reviewSteps, reviewWrites,
} from '../format.js';
import { isQueueMode, openGuardStore, queueNeedsRedis, redisAttached, type GuardStoreDeps } from '../guard-store.js';
import { nonSecretStart, passwordChangeVariables, POOL_NAME, secretTypedInto, stepVariables, workflowFile, type CredentialRef, type PassedOn } from '../import/workflow.js';
import { lazyChatModel } from '../model.js';
import { aiPolicyFor } from '../policy.js';
import { executionPolicy } from '../policy-gate.js';
import { configErrorItem, desktopRepairedStepsJson, plain, repairedStepsItem, repairedStepsJson, slug } from '../output.js';
import { STEP_VERIFY_CREDENTIAL } from '../step-credentials.js';
import { approvedStepsWorkflowOption, codeSettingsFor, codeWorkflowOptions } from './codeWorkflow.js';
import {
  asBoolean, asString, BROWSER_CREDENTIAL_NEEDED, browserEndpoint, checkMaxItems, credentialId, errorMessage, field, hasDownloadStep, hiddenByRunsOn, isObject, literalBoolean, literalRaw,
  literalString, NO_MODEL, readCommonOptions, refuseCdpDownload, regexOption, safeParam, SITE_LOGIN_NO_ID, siteLoginData, slotNote, type CommonOptions,
} from './common.js';
import { DEFAULT_SIGN_INS_PER_HOUR, SIGN_IN_BUDGET_FIX, withSignIns, type BudgetRefusal } from '../sign-in-budget.js';
import { expectedDownload, variablesOption } from './runStepsParams.js';
import { signingPolicy } from './signSteps.js';

/** The largest file or text Import Steps reads. The importers apply their own, smaller limits. */
export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
/** The most drafts one input item adopts, one after another: each can take about twice Max Seconds. */
export const MAX_ADOPTIONS = 10;
/**
 * How long one wait for a fresh authenticator code window may take (engine adopt.ts, freshTotpAfter). An adoption may
 * wait twice: before its run (after the previous adoption's code) and before its proof (after its run's code).
 */
const TOTP_WAIT_MS = 30_000;
/**
 * Site Login secrets shorter than this are not searched for inside text, only matched whole (the engine's importers'
 * MIN_SECRET_LENGTH and validateScript's MIN_SECRET_LEN_FOR_LITERAL_CHECK): a two-letter password would otherwise mask
 * every occurrence of those letters in the report and withhold every draft's steps.
 */
const MIN_SECRET_LENGTH = 4;

export const FILE_TOO_LARGE = 'The file is larger than 20 MiB, so it was not read.';
export const TEXT_TOO_LARGE = 'Recording or Code is larger than 20 MiB, so it was not read.';
export const NAME_REQUIRED = 'Name is required: it names the imported steps.';
export const NAME_EQUALS = 'Name must not start with "=".';
export const VERSION_INVALID = 'Options → Version must be a whole number of 1 or more.';
export const HAND_OVER_POOL_INVALID = 'Options → Pool Name for the Workflow File must be a pool\'s name as RPA Control names it: 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.';
export const SOURCE_UNKNOWN =
  'Source must be Work It Out From the File, Chrome Recorder (JSON), Playwright Code (JavaScript or TypeScript), UiPath Project (ZIP or XAML), Step Document (JSON) or RPA Recording';
/** Source → Work It Out From the File, for a file whose name and content say nothing Import Steps knows. */
export const SOURCE_NOT_DETECTED =
  'Import Steps could not tell what the file holds: give it the name its tool saves (.rpa-recording.json, .zip, .xaml, .js or .ts), or choose its Source.';
export const IMPORT_NEEDS_START = 'Import Steps needs a Start URL or a Site Login: the imported steps do not open a page first.';
/** The repair goal when Goal is empty: the agent sees the imported steps as its base. */
export const DEFAULT_GOAL = 'Do what the imported steps do, on the page as it is now.';
export const NOT_TRIED_LIMIT = `not tried: an import replays at most ${MAX_ADOPTIONS} step lists`;
export const NOT_TRIED_CANCELLED = 'not tried: the execution was cancelled';
/** A step list after one that failed on its one-time code: another sign-in would ask for (or type) another code. */
/**
 * A replay that stopped on a run variable nobody supplied (the engine's `missing input "<name>"`, a step document's
 * `{{var.name}}`) says where the replay takes its value: Import Steps' own Options → Variables.
 */
export const REPLAY_VARIABLE_HINT = "the replay takes run variables from Options → Variables of Import Steps: give it a value there";
export const withReplayVariableHint = (message: string): string => (/missing input "[A-Za-z0-9_]+"/.test(message) ? `${message} (${REPLAY_VARIABLE_HINT})` : message);
export const NOT_TRIED_CODE = (name: string, reason: string) => `not tried: ${name} failed on its one-time code (${reason})`;
export const NOTHING_IMPORTED = (reason: string) => `Nothing was imported: ${reason}`;
export const NONE_ADOPTED = (n: number, first: string) => `None of the ${n} imported step lists could be replayed. ${first}`;
/** Why a draft's steps are null on Data: they carry a Site Login value (defence in depth behind the importer's own stripping). */
export const STEPS_WITHHELD = 'The steps are not shown: they contain a value of the RPA Site Login.';
/** A desktop draft on Data: it goes to approval as imported, without a replay. */
export const DESKTOP_FOR_APPROVAL =
  'Desktop steps are not replayed at import: they go to approval as imported. Review every step, and mark each step that saves, posts or submits as a write when you approve.';
/** A browser step document on Data that goes to approval without a run or a replay (it writes or types a secret). */
export const WRITES_FOR_APPROVAL =
  "These browser steps are not replayed at import, because they submit a form, download through a form, type a secret or change a password: they go to approval as written. Review every step, each form's target and each download, and supply the variables in Run steps.";
/** A step list the test run stopped in at a request it sends (partly replayed): it goes to approval, where the request may be allowed. */
export const PARTLY_FOR_APPROVAL = (step: number) =>
  `The import's test run stopped at step ${step}, at a request these steps send that an import never sends: they go to approval partly replayed. Tick the requests they need on the review page, and check every step from step ${step} on.`;
/** The guidance for a step document that goes to approval as written and fails the check Sign Steps will make (guidance.ts). */
export { CHECKED_NOT_RUN };
/** A UiPath project with browser sequences, imported without an RPA Browser credential (its desktop sequences need none). */
export const IMPORT_BROWSER_NEEDED = 'The project has browser steps: attach an RPA Browser credential to replay them.';

const SOURCES: readonly string[] = ['auto', 'chrome', 'playwright', 'uipath', 'steps', 'recording'];
/** Sources that may hold only desktop steps: the RPA Browser credential is needed only for browser steps, known after the import. */
const MAY_BE_DESKTOP: readonly string[] = ['uipath', 'steps', 'recording'];
/** Sources that are always a file (Input From is hidden for them). */
const FILE_ONLY: readonly string[] = ['uipath', 'recording'];
/** Sources whose import does not use Expected File (it is hidden for them): their download steps come from the source. */
const NO_EXPECTED_FILE: readonly string[] = ['steps', 'recording'];

interface ImportParams {
  /** 'auto' (Work It Out From the File) until the file is read; then the source it holds. */
  source: ImportSource | 'auto';
  inputFrom: 'binary' | 'text';
  binaryPropertyName: string;
  name: string;
  startUrl: string;
  aiRepair: boolean;
  goal: string;
  idPattern?: string;
  expectedFile: unknown;
  vars: Record<string, string>;
  breakerResetKey: string;
  /** Options → One-Time Code Workflow: the workflow ID, '' when not set. */
  codeWorkflowId: string;
  /** Options → Code Timeout (Seconds), in ms. */
  codeTimeoutMs: number;
  /** Options → Approved Steps Workflow: the workflow ID the written workflow calls for its approved steps, '' when not set. */
  approvedStepsWorkflowId: string;
  /** Options → Version: the version every draft gets (1 by default). */
  version: number;
  /** Options → Approved Before Hand-Over: this workflow approves the steps before it hands the workflow file over. */
  approvedBeforeHandOver: boolean;
  /** Options → Import Form Name and Import Form Address: the form the workflow file's notes name. */
  importForm: { name: string; address: string };
  /** Options → Hand Over a Place for Accounts: the workflow file reads the accounts in a Get accounts node. */
  accounts: boolean;
  /** Options → Pool Name for the Workflow File: the pool its desktop Run steps go to Through RPA Control, '' when not set. */
  controlPool: string;
  /** Options → Try Only: the agent entry's try (tryItem). */
  tryOnly: boolean;
  /** Options → Sign-Ins Per Hour: with a Site Login, the most sign-ins of one account an hour; 0 for no limit. */
  signInsPerHour: number;
  /**
   * The workflow has Available in MCP on (the agent entry and its copies): an agent may have sent the start URL and the
   * steps, so a private address is admitted only on a site the person named (namedHosts), as in a try.
   */
  namedPrivateOnly: boolean;
  common: CommonOptions;
}

export const SIGN_INS_PER_HOUR_INVALID = 'Options → Sign-Ins Per Hour must be a whole number of 0 or more.';

/** Options → Sign-Ins Per Hour, a literal: when it is not added, DEFAULT_SIGN_INS_PER_HOUR with Try Only, otherwise no limit. */
function signInsPerHourOf(ctx: NodeContext, tryOnly: boolean): number {
  const raw = literalRaw(ctx, 'options.signInsPerHour', 'Sign-Ins Per Hour');
  if (raw === undefined || raw === null || raw === '') return tryOnly ? DEFAULT_SIGN_INS_PER_HOUR : 0;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new ConfigError(SIGN_INS_PER_HOUR_INVALID);
  return n;
}

/** The parameters of one item. Name is checked first: buildWorkflow refuses an empty one or one starting with "=". */
function readImportParams(ctx: NodeContext, i: number): ImportParams {
  const get = (name: string, fallback: unknown): unknown => ctx.getNodeParameter(name, i, fallback);
  // Literal and the same for every item, as in Run Steps.
  const breakerResetKey = literalString(ctx, 'options.breakerResetKey', 'Login Breaker Reset Key');
  const tryOnly = literalBoolean(ctx, i, 'options.tryOnly', 'Try Only', false);
  const signInsPerHour = signInsPerHourOf(ctx, tryOnly);
  const common = readCommonOptions(ctx, i);
  const name = asString(get('stepsName', '')).trim();
  if (!name) throw new ConfigError(NAME_REQUIRED);
  if (name.startsWith('=')) throw new ConfigError(NAME_EQUALS);
  const source = asString(get('source', 'chrome'));
  if (!SOURCES.includes(source)) throw new ConfigError(SOURCE_UNKNOWN);
  const idPattern = asString(get('idPattern', '')).trim();
  const version = Number(ctx.getNodeParameter('options.version', i, 1));
  if (!Number.isSafeInteger(version) || version < 1) throw new ConfigError(VERSION_INVALID);
  // Typed in, as Pool Name on Run Steps is: an expression is refused by name before anything is read.
  const controlPool = literalString(ctx, 'options.handOverPool', 'Pool Name for the Workflow File').trim();
  if (controlPool && !POOL_NAME.test(controlPool)) throw new ConfigError(HAND_OVER_POOL_INVALID);
  return {
    source: source as ImportSource | 'auto',
    // A UiPath project and an RPA recording are always a file (Input From is hidden for them).
    inputFrom: !FILE_ONLY.includes(source) && asString(get('inputFrom', 'binary')) === 'text' ? 'text' : 'binary',
    binaryPropertyName: asString(get('binaryPropertyName', 'data')).trim() || 'data',
    name,
    startUrl: asString(get('startUrl', '')).trim(),
    aiRepair: asBoolean(get('aiRepair', true), true),
    goal: asString(get('goal', '')).trim(),
    ...(idPattern ? { idPattern: regexOption(idPattern, 'ID Pattern') } : {}),
    expectedFile: get('expectedFile', {}),
    vars: variablesOption(ctx.getNodeParameter('options.variables', i, {})),
    breakerResetKey,
    version,
    approvedBeforeHandOver: asBoolean(ctx.getNodeParameter('options.approvedBeforeHandOver', i, false), false),
    importForm: { name: asString(ctx.getNodeParameter('options.importFormName', i, '')).trim(), address: asString(ctx.getNodeParameter('options.importFormAddress', i, '')).trim() },
    accounts: asBoolean(ctx.getNodeParameter('options.handOverAccounts', i, false), false),
    controlPool,
    tryOnly,
    signInsPerHour,
    // Fails closed: an n8n that cannot say whether the MCP sees the workflow is treated as one where it does.
    namedPrivateOnly: typeof ctx.getWorkflowSettings !== 'function' || ctx.getWorkflowSettings().availableInMCP === true,
    ...codeWorkflowOptions(ctx, (option) => field(ctx.getNodeParameter('options', i, {}), option)),
    approvedStepsWorkflowId: approvedStepsWorkflowOption(ctx),
    common,
  };
}

/** Bytes a base64 text decodes to, without decoding it. */
const base64Bytes = (data: string): number => Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);

/**
 * The recording, code or project: Recording or Code as text, or the input binary as bytes. A binary's size is checked
 * before it is read whenever n8n knows it (for a stored binary the larger of the recorded byte count and the binary data
 * store's metadata; otherwise the recorded count, else the length of inline base64), and the bytes are checked again
 * after reading.
 */
async function readSource(ctx: NodeContext, i: number, p: ImportParams): Promise<Buffer | string> {
  if (p.inputFrom === 'text') {
    const text = asString(ctx.getNodeParameter('sourceText', i, ''));
    if (text.length > MAX_IMPORT_BYTES || Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) throw new ConfigError(TEXT_TOO_LARGE);
    return text;
  }
  const binary = ctx.helpers.assertBinaryData(i, p.binaryPropertyName);
  const recorded = typeof binary.bytes === 'number' ? binary.bytes : undefined;
  // A stored binary: the larger of the recorded size and the store's, so a `bytes` an upstream node set too low is not trusted.
  const size = binary.id ? Math.max(recorded ?? 0, (await ctx.helpers.getBinaryMetadata(binary.id)).fileSize)
    : recorded ?? base64Bytes(binary.data);
  if (size > MAX_IMPORT_BYTES) throw new ConfigError(FILE_TOO_LARGE);
  const data = await ctx.helpers.getBinaryDataBuffer(i, p.binaryPropertyName);
  if (data.length > MAX_IMPORT_BYTES) throw new ConfigError(FILE_TOO_LARGE);
  return data;
}

/**
 * The code of a draft that was not replayed because its account used its Options → Sign-Ins Per Hour: not an engine code
 * (no login failed, no breaker is open), so the agent entry answers SIGN_IN_BUDGET, never LOCKED_OUT.
 */
export const SIGN_IN_BUDGET_CODE = 'sign_in_budget';
type DraftCode = ErrorCode | typeof SIGN_IN_BUDGET_CODE;

/** What became of one draft. `code` is the engine's error code when the engine refused or failed it. */
type DraftOutcome =
  | { draft: Draft; kind: 'adopted'; proposal: Proposal; /** The chat model repaired the draft (the agent lane). */ byModel: boolean }
  | { draft: Draft; kind: 'forApproval'; review: IDataObject }
  | { draft: Draft; kind: 'notAdoptable'; code?: ErrorCode; reason: string }
  | { draft: Draft; kind: 'failed'; code?: DraftCode; reason: string; captures?: Captures; guidance?: string };

/** A failed draft's failure screenshot and trace (Debug Trace not Never); the node scrubs the trace again before it is attached. */
interface Captures { screenshot?: Buffer; trace?: Buffer }

type ItemOutcome =
  | { kind: 'ok'; data: INodeExecutionData; repaired: INodeExecutionData[] }
  | { kind: 'error'; item: INodeExecutionData; error: NodeOperationError };


/** Every string in a JSON value through the masker (the report and the reasons: defence in depth behind the engine's own masking). */
function maskDeep<T>(value: T, mask: (s: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return mask(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(plain(value)) as T;
}

/**
 * One line per step whose absence changes what the bot does: every `untranslated` item, and every `dropped` one the
 * import did not mark `notNeeded` (a viewport change, a wait the steps do by themselves, a focus click, logging). As the
 * report words it: where, what, and why. Notes of other kinds (converted steps, values removed as secrets) are not
 * included; the report itself keeps every item.
 */
function leftOutOf(report: ImportReport): string[] {
  return report.items
    .filter((i) => i.kind === 'untranslated' || (i.kind === 'dropped' && i.notNeeded !== true))
    .map((i) => `${[i.at, i.what].filter((s) => s !== '').join(', ')}: ${i.reason}`);
}

/** Test seam for the guard store: the Redis factory and how the n8n execution mode is read (as Run Steps). */
export type ImportStepsDeps = GuardStoreDeps;

async function importItem(ctx: NodeContext, engine: Engine, i: number, deps: ImportStepsDeps): Promise<ItemOutcome> {
  const node = ctx.getNode();
  const paired: IPairedItemData[] = [{ item: i }];
  const configError = (message: string, name: string | null, extra: IDataObject = {}): ItemOutcome => {
    const item = configErrorItem(message, name, paired);
    Object.assign(item.json.details as IDataObject, extra);
    return { kind: 'error', item, error: configNodeError(node, message, i) };
  };

  const siteLoginId = credentialId(ctx, CREDENTIALS.siteLogin);
  let p: ImportParams;
  // A UiPath project or a step document may hold only desktop steps: then no browser runs and no RPA Browser credential
  // is needed.
  let endpoint: BrowserEndpoint | undefined;
  let siteLogin: SiteLogin | undefined = undefined;
  let fixedPolicy: PortalPolicy | undefined = undefined;
  let data: Buffer | string;
  let source: ImportSource;
  try {
    // An empty id would key every id-less Site Login's breaker together ("site-login:").
    if (siteLoginId === '') throw new ConfigError(SITE_LOGIN_NO_ID);
    p = readImportParams(ctx, i);
    // The agent entry's try: its own path, whose every answer is a Data item.
    if (p.tryOnly) return await tryItem(ctx, engine, i, deps, p, siteLoginId);
    data = await readSource(ctx, i, p);
    // Work It Out From the File: the file's name, else what it holds, decides the source before anything else is read.
    if (p.source === 'auto') {
      const fileName = p.inputFrom === 'binary' ? ctx.helpers.assertBinaryData(i, p.binaryPropertyName).fileName : undefined;
      const detected = engine.detectImportSource(fileName, data);
      if (!detected) throw new ConfigError(SOURCE_NOT_DETECTED);
      source = detected;
    } else source = p.source;
    if (!MAY_BE_DESKTOP.includes(source) || credentialId(ctx, CREDENTIALS.browser) !== undefined) {
      endpoint = await browserEndpoint(ctx, i);
      // A CDP connection cannot read downloaded files: refused before anything is read. A step document's downloads carry
      // their own checks and a recording runs no browser: Expected File is not used, so neither refuses one.
      refuseCdpDownload(engine, endpoint, !NO_EXPECTED_FILE.includes(source) && expectedDownload(engine, p.expectedFile) !== undefined);
    }
    if (siteLoginId !== undefined) siteLogin = siteLoginConfig(await siteLoginData(ctx, i));
    if (siteLogin && !redisAttached(node) && isQueueMode(deps)) throw new ConfigError(queueNeedsRedis(node));
    // With a Site Login or a Start URL the policy is known now; otherwise each draft's first page decides it.
    if (siteLogin || p.startUrl) fixedPolicy = policyOf(p, siteLogin, p.startUrl);
  } catch (error) {
    return configError(errorMessage(error), safeParam(ctx, i, 'stepsName'));
  }

  const download = expectedDownload(engine, p.expectedFile);
  const secrets = siteLogin?.secrets;
  // As a run's masker (the engine's laneMasker): the username is masked as a whole word in its own case, so a site name
  // that starts with it stays readable.
  const masker = engine.createMasker([secrets?.password, secrets?.totpSecret], { username: secrets?.username });
  // The report, the reasons and the withheld-steps check follow the importers' rule: secrets of MIN_SECRET_LENGTH or
  // more are found anywhere, shorter ones only as a whole string (trimmed, any case). The masker above scrubs failure
  // traces.
  const slValues = [secrets?.username, secrets?.password, secrets?.totpSecret].filter((s): s is string => typeof s === 'string' && s.length > 0);
  const textMasker = engine.createMasker(slValues.filter((s) => s.length >= MIN_SECRET_LENGTH));
  const short = slValues.filter((s) => s.length < MIN_SECRET_LENGTH).map((s) => s.trim().toLowerCase());
  const isShort = (s: string) => short.length > 0 && short.includes(s.trim().toLowerCase());
  const mask = (s: string) => (isShort(s) ? '[secret]' : textMasker.mask(s));
  const containsSecret = (v: unknown): boolean => {
    if (typeof v === 'string') return isShort(v) || textMasker.containsSecret(v);
    if (Array.isArray(v)) return v.some(containsSecret);
    if (v && typeof v === 'object') return Object.values(v).some(containsSecret);
    return false;
  };
  // A step document without a start address starts where Run Steps would start it: Start URL, else the Site Login's.
  const startUrl = p.startUrl || (source === 'steps' ? siteLogin?.policy.startUrl ?? '' : '');
  const opts: ImportOptions = {
    name: p.name,
    ...(startUrl ? { startUrl } : {}),
    ...(Object.keys(p.vars).length ? { vars: p.vars } : {}),
    ...(download ? { download } : {}),
    ...(p.idPattern ? { idPattern: p.idPattern } : {}),
    ...(secrets ? { secrets } : {}),
    hasSiteLogin: siteLogin !== undefined,
    // With a One-Time Code Workflow, a recorded code becomes a sign-in that takes its code from that workflow.
    ...(p.codeWorkflowId ? { codeFromWorkflow: true } : {}),
    ...(p.version !== 1 ? { version: p.version } : {}),
  };
  const imported = engine.importSource(source, data, opts);
  const report = maskDeep<ImportReport>(imported.report, mask);
  const desktopDrafts = imported.desktopDrafts ?? [];
  // What the import left out, as its (masked) report words it. The report does not say which step list a line belongs
  // to, so every item of this import carries all of them.
  const leftOut = leftOutOf(report);
  const withLeftOut = <P extends object>(proposal: P): P => (leftOut.length ? { ...proposal, leftOut: [...leftOut] } : proposal);

  // The ID Pattern each step list is checked with: Import Steps' own, else the one its steps state (the idPattern of
  // their extract and extractTable steps), so a step document that reads rows needs nothing more. The workflow file's
  // Run steps carry the same one, typed.
  const idPatterns = new Map<string, string>();
  try {
    for (const d of imported.drafts) {
      const pattern = p.idPattern ?? engine.statedIdPattern(d.script);
      if (pattern) idPatterns.set(d.name, regexOption(pattern, 'ID Pattern'));
    }
  } catch (error) {
    return configError(mask(errorMessage(error)), p.name, { report });
  }

  // Every import with steps comes with the workflow around them, for Import from file, whatever happens to its drafts: a
  // UiPath project's or a recording's flow, otherwise one pair per step list. It carries the run options the import used.
  let workflow: { binary: IBinaryKeyData; name: string } | undefined;
  const flow = imported.flow ?? pairsFlow(p.name, imported.drafts, desktopDrafts);
  if (flow) {
    try {
      const file = workflowFile(flow, imported.drafts, {
        name: p.name, desktopDrafts, source, credentials: passedOn(node, (type) => hiddenByRunsOn(ctx, type)), approvedBeforeHandOver: p.approvedBeforeHandOver, importForm: p.importForm, accounts: p.accounts, controlPool: p.controlPool,
        ...(p.codeWorkflowId ? { codeWorkflow: { id: p.codeWorkflowId, timeoutSeconds: p.codeTimeoutMs / 1000 } } : {}),
        ...(p.approvedStepsWorkflowId ? { approvedStepsWorkflow: p.approvedStepsWorkflowId } : {}),
        run: { maxSeconds: p.common.maxSeconds, allowedHosts: p.common.allowedHosts, allowPrivateNetwork: p.common.allowPrivateNetwork, idPatterns },
      });
      workflow = { binary: { workflow: await ctx.helpers.prepareBinaryData(file.data, file.fileName, file.mimeType) }, name: file.name };
    } catch (error) {
      return configError(mask(errorMessage(error)), p.name, { report });
    }
  }
  const firstError = report.items.find((item) => item.kind === 'error');
  if (imported.drafts.length === 0 && desktopDrafts.length === 0 && firstError) {
    // The workflow file was built from what could be read: the error item keeps it, so the rest of the bot is not lost.
    const failed = configError(NOTHING_IMPORTED(firstError.reason), p.name, { report, ...(workflow ? { workflowName: workflow.name } : {}) });
    if (workflow && failed.kind === 'error') failed.item.binary = { ...workflow.binary };
    return failed;
  }

  // A browser step document that writes or types a secret is never run: it goes to approval as written.
  const asWritten = source === 'steps' ? imported.drafts.filter((d) => engine.needsApprovalAsWritten(d.script.steps)) : [];
  const toAdopt = imported.drafts.filter((d) => !asWritten.includes(d));
  if (toAdopt.length > 0 && !endpoint) {
    const failed = configError(`${source === 'uipath' ? IMPORT_BROWSER_NEEDED : BROWSER_CREDENTIAL_NEEDED}${slotNote(ctx, CREDENTIALS.browser)}`, p.name, { report, ...(workflow ? { workflowName: workflow.name } : {}) });
    if (workflow && failed.kind === 'error') failed.item.binary = { ...workflow.binary };
    return failed;
  }
  const outcomes: DraftOutcome[] = [
    ...asWritten.map((draft) => forApproval(engine, draft, siteLogin, containsSecret, mask, leftOut)),
    ...(endpoint && toAdopt.length ? await adoptAll(ctx, engine, i, deps, { p, endpoint, siteLogin, siteLoginId, fixedPolicy, drafts: toAdopt, idPatterns, masker, textMasker }) : []),
  ];
  const failed = outcomes.filter((o): o is Extract<DraftOutcome, { kind: 'failed' }> => o.kind === 'failed');
  // Desktop drafts are never replayed: each one that carries no Site Login value goes to approval as imported.
  const desktopOut = desktopDrafts.map((d) => {
    const withheld = containsSecret(d.script);
    // Never a start value for a secret, under any casing.
    const startValues = nonSecretStart(d.startValues, d.secretVariables);
    const hasStart = Object.keys(startValues).length > 0;
    let review: IDataObject | undefined;
    let problem: string | undefined;
    if (!withheld) {
      try {
        const line = source === 'steps' ? DESKTOP_DOCUMENT_EVIDENCE_LINE : source === 'recording' ? DESKTOP_RECORDING_EVIDENCE_LINE : DESKTOP_EVIDENCE_LINE;
        review = {
          ...desktopRepairedStepsJson(engine, withLeftOut(engine.desktopProposal(d.script)), line, d.secretVariables),
          // Shown on the review page only; neither the digest nor the signature covers them.
          reviewSteps: reviewSteps(d.script.steps, {
            desktop: true, secretVariables: d.secretVariables, rowWords: engine.rowTargetWords, ...(hasStart ? { startValues } : {}),
            ...(source === 'recording' ? { added: importAddedSteps(d.script.steps) } : {}),
          }) as unknown as IDataObject[],
          writeCandidates: desktopWriteCandidates(engine, d),
        };
      } catch (error) {
        problem = mask(errorMessage(error));
      }
    }
    const entry: IDataObject = {
      name: d.name,
      surface: 'desktop',
      steps: withheld ? null : (plain(d.script) as unknown as IDataObject),
      adopted: false,
      forApproval: review !== undefined,
      writeCandidates: [...d.writeCandidates],
      variables: [...d.variables],
      secretVariables: [...d.secretVariables],
      // Where they are typed (the app's file name), for the last page's copy block: never a value.
      ...(d.secretVariables.length ? { mayBeTypedInto: secretTypedInto(d.script, true) } : {}),
      // A recording's start values (never a secret's), for the review page and the generated workflow.
      ...(hasStart ? { startValues } : {}),
      reason: withheld ? STEPS_WITHHELD : problem ?? DESKTOP_FOR_APPROVAL,
    };
    return { entry, review };
  });
  const waiting = desktopOut.filter((o) => o.review !== undefined).length + outcomes.filter((o) => o.kind === 'forApproval').length;
  // Every draft failed (a draft that cannot be adopted is a result, not a failure): the error output, with the report.
  const allFailed = outcomes.length > 0 && failed.length === outcomes.length && waiting === 0;
  // Failure captures (Debug Trace not Never): on the error item the first failure's are `screenshot` and `trace`, as on a
  // Run Steps failure item; every other failed draft's trace is `trace-<n>`, n its index in `drafts`.
  const captures: IBinaryKeyData = {};
  const traceRefs = new Map<number, string>();
  for (const [k, o] of outcomes.entries()) {
    if (o.kind !== 'failed' || !o.captures) continue;
    const first = allFailed && o === failed[0];
    const label = slug(o.draft.name);
    const traceKey = first ? 'trace' : `trace-${k}`;
    try {
      if (o.captures.trace) {
        captures[traceKey] = await ctx.helpers.prepareBinaryData(o.captures.trace, `${label}-trace.zip`, 'application/zip');
        traceRefs.set(k, traceKey);
      }
      if (first && o.captures.screenshot) captures.screenshot = await ctx.helpers.prepareBinaryData(o.captures.screenshot, `${label}-failure.png`, 'image/png');
    } catch {
      // A capture that cannot be stored is left out; the item still says what happened.
    }
  }
  const entries: IDataObject[] = outcomes.map((o, k) => {
    const withheld = containsSecret(o.draft.script);
    const stoppedAt = o.kind === 'adopted' ? o.proposal.evidence.stoppedAt : undefined;
    const reason = o.kind === 'forApproval' ? WRITES_FOR_APPROVAL : stoppedAt !== undefined ? PARTLY_FOR_APPROVAL(stoppedAt)
      : o.kind !== 'adopted' ? withReplayVariableHint(shownMessage(mask(o.reason))) : undefined;
    const why = withheld ? (reason ? `${reason} ${STEPS_WITHHELD}` : STEPS_WITHHELD) : reason;
    // The variables a secret fill or a password change types, and the start site's host, for the last page's copy block.
    const secret = stepVariables(o.draft.script).secret;
    // A many-accounts bot: a password change's new password is each account's own, read from its item, not a secret to copy.
    const perAccount = p.accounts ? passwordChangeVariables(o.draft.script) : [];
    return {
      name: o.draft.name,
      steps: withheld ? null : (plain(o.draft.script) as unknown as IDataObject),
      adopted: o.kind === 'adopted' && stoppedAt === undefined,
      ...(o.kind === 'forApproval' || stoppedAt !== undefined ? { forApproval: true } : {}),
      ...((o.kind === 'notAdoptable' || o.kind === 'failed') && o.code ? { code: o.code } : {}),
      ...(why !== undefined ? { reason: why } : {}),
      ...(traceRefs.has(k) ? { traceRef: traceRefs.get(k) } : {}),
      ...(secret.length ? { secretVariables: secret, mayBeTypedInto: secretTypedInto(o.draft.script, false) } : {}),
      ...(perAccount.length ? { accountVariables: perAccount } : {}),
    };
  });
  entries.push(...desktopOut.map((o) => o.entry));
  const fields: IDataObject = { report: report as unknown as IDataObject, drafts: entries, ...(workflow ? { workflowName: workflow.name } : {}) };
  const binary: IBinaryKeyData = { ...(workflow?.binary ?? {}), ...captures };
  const binaryField = Object.keys(binary).length ? { binary } : {};

  if (allFailed) {
    const first = failed[0];
    const what = `${first.code ? `${first.code}: ` : ''}${withReplayVariableHint(shownMessage(mask(first.reason)))}`;
    const message = outcomes.length === 1 ? what : NONE_ADOPTED(outcomes.length, `${first.draft.name}: ${what}`);
    // No description when the message itself says what to do (guidanceFor gives '').
    const code = first.code === SIGN_IN_BUDGET_CODE ? undefined : first.code;
    const guidance = code ? first.guidance ?? guidanceFor(code, first.reason) : first.code ? first.guidance ?? SIGN_IN_BUDGET_FIX : '';
    // Who acts on it (the agent entry answers with it): the cause the guidance was chosen for, as explain decides; the
    // person for a spent budget (they wait, or raise the setting).
    const decided = code ? { guidance, decidedBy: decisionFor(code, first.reason, guidance).decidedBy } : first.code ? { guidance, decidedBy: 'person' } : {};
    const description = first.code ? (guidance ? `${first.code}: ${guidance}` : undefined) : 'No step list was replayed. The reasons are in details.drafts.';
    const error = new NodeOperationError(node, message, { itemIndex: i, ...(description ? { description } : {}) });
    error.message = message;
    Object.assign(error.context, { code: first.code ?? null, name: p.name });
    const item: INodeExecutionData = {
      json: errorJson(message, message, { code: first.code ?? null, configError: false, name: p.name, traceRef: captures.trace ? 'trace' : null, ...decided, ...fields }),
      pairedItem: paired,
      ...binaryField,
    };
    return { kind: 'error', item, error };
  }

  // The Site Login browser steps were imported with, by id and name: Sign Steps refuses to sign them for another one (a
  // bot run with this one would fail script_untrusted), and the agent entry does not send them to an approval that would.
  // Outside the digest: it says where the steps belong, it is not part of what is signed.
  const siteLoginName = ctx.getNode().credentials?.[CREDENTIALS.siteLogin]?.name;
  const importedWith: IDataObject = siteLoginId ? { siteLogin: { id: siteLoginId, name: typeof siteLoginName === 'string' ? siteLoginName : '' } } : {};
  const repaired: INodeExecutionData[] = [];
  for (const o of outcomes) {
    if (o.kind === 'adopted') {
      const item = await repairedStepsItem(ctx, engine, withLeftOut(o.proposal), { byModel: o.byModel });
      repaired.push({ ...item, json: { ...item.json, ...importedWith }, pairedItem: paired });
    }
    if (o.kind === 'forApproval') repaired.push({ json: { ...o.review, ...importedWith }, pairedItem: paired });
  }
  for (const o of desktopOut) if (o.review) repaired.push({ json: o.review, pairedItem: paired });
  return { kind: 'ok', data: { json: fields, pairedItem: paired, ...binaryField }, repaired };
}

/** Why a try did not run, as the agent entry passes it on: a code, the message, the fix, and who acts on it. */
export interface TryRefusal { code: string; message: string; fix: string; decidedBy: 'agent' | 'person' }

export const TRY_ONLY_BROWSER_STEPS = 'Try Only takes one browser step document (Source: Step Document): desktop steps and other sources are not tried.';
const FIX = {
  document: 'Correct the step document (npx n8n-nodes-rpa steps check <file> says what is wrong), then try again.',
  browser: 'Ask the person to connect a browser: npx n8n-nodes-rpa setup --browser-url <ws-url> makes the RPA Browser credential, or they pick one on this node.',
  setting: "Ask the person to correct this node's settings or credentials, as the message says.",
  lockedOut: "Ask the person: a sign-in of this account failed earlier. They check the Site Login's username, password and TOTP Secret (or unlock the account), then change Options → Login Breaker Reset Key on this node.",
  busy: 'Another run of this account is in progress: try again in a few minutes.',
} as const;

/**
 * What this node has for a try, by name only (never a credential's data): its RPA Browser, its RPA Site Login, and
 * whether a One-Time Code Workflow is picked, and this package's version. The agent entry's doctor reads it.
 */
function trySetup(ctx: NodeContext, p: ImportParams): IDataObject {
  const nameOf = (type: string): string | null => {
    if (credentialId(ctx, type) === undefined) return null;
    const name = ctx.getNode().credentials?.[type]?.name;
    return typeof name === 'string' ? name : '';
  };
  return { browser: nameOf(CREDENTIALS.browser), siteLogin: nameOf(CREDENTIALS.siteLogin), codeWorkflow: p.codeWorkflowId !== '', version: PACKAGE_VERSION };
}

/**
 * Options → Try Only (the agent entry's try): one browser step document, tried by engine.tryDraft behind the Site
 * Login's breaker and run lock, with Options → Sign-Ins Per Hour taken under the lock when the tried steps sign in.
 * AI Repair is off whatever the node says; Options → Allow Private Network is as the person set it, for the sites the person
 * named only (namedHosts); Options → Debug Trace as the person set it (the trace as binary `trace`). Nothing goes to Repaired Steps. Every answer is
 * one Data item: `setup` (trySetup), and `try` (the engine's result) or `refused` (TryRefusal). With no step document
 * (empty Recording or Code) nothing runs and the item has `setup` only.
 */
async function tryItem(ctx: NodeContext, engine: Engine, i: number, deps: ImportStepsDeps, p: ImportParams, siteLoginId: string | undefined): Promise<ItemOutcome> {
  const paired: IPairedItemData[] = [{ item: i }];
  const setup = trySetup(ctx, p);
  const answer = (more: IDataObject, binary?: IBinaryKeyData): ItemOutcome => ({ kind: 'ok', data: { json: { setup, ...more }, pairedItem: paired, ...(binary ? { binary } : {}) }, repaired: [] });
  const refused = (code: string, message: string, fix: string, decidedBy: TryRefusal['decidedBy']) => answer({ refused: { code, message, fix, decidedBy } });
  if (p.inputFrom === 'text' && asString(ctx.getNodeParameter('sourceText', i, '')).trim() === '') return answer({});
  if (p.source !== 'steps' && p.source !== 'auto') return refused('DOCUMENT', TRY_ONLY_BROWSER_STEPS, FIX.document, 'agent');
  let data: Buffer | string;
  let endpoint: BrowserEndpoint;
  let siteLogin: SiteLogin | undefined;
  try {
    data = await readSource(ctx, i, p);
  } catch (error) {
    return refused('DOCUMENT', errorMessage(error), FIX.document, 'agent');
  }
  try {
    if (credentialId(ctx, CREDENTIALS.browser) === undefined) return refused('BROWSER_MISSING', `${BROWSER_CREDENTIAL_NEEDED}${slotNote(ctx, CREDENTIALS.browser)}`, FIX.browser, 'person');
    endpoint = await browserEndpoint(ctx, i);
    if (siteLoginId !== undefined) siteLogin = siteLoginConfig(await siteLoginData(ctx, i));
    if (siteLogin && !redisAttached(ctx.getNode()) && isQueueMode(deps)) throw new ConfigError(queueNeedsRedis(ctx.getNode()));
  } catch (error) {
    return refused('SETTING', errorMessage(error), FIX.setting, 'person');
  }
  const secrets = siteLogin?.secrets;
  // As importItem's and a run's masker: the username as a whole word in its own case.
  const masker = engine.createMasker([secrets?.password, secrets?.totpSecret], { username: secrets?.username });
  const mask = (text: string) => masker.mask(text);
  const imported = engine.importSource('steps', data, {
    name: p.name, ...(p.startUrl || siteLogin ? { startUrl: p.startUrl || siteLogin?.policy.startUrl } : {}), ...(Object.keys(p.vars).length ? { vars: p.vars } : {}),
    ...(secrets ? { secrets } : {}), hasSiteLogin: siteLogin !== undefined,
  });
  const firstError = imported.report.items.find((item) => item.kind === 'error');
  if (firstError || imported.drafts.length !== 1 || (imported.desktopDrafts ?? []).length > 0) {
    return refused('DOCUMENT', firstError ? mask(NOTHING_IMPORTED(firstError.reason)) : TRY_ONLY_BROWSER_STEPS, FIX.document, 'agent');
  }
  const draft = imported.drafts[0];
  if (endpoint.mode === 'cdp' && hasDownloadStep(draft.script)) return refused('SETTING', engine.DOWNLOAD_NEEDS_BROWSER_SERVER, FIX.setting, 'person');
  let policy: PortalPolicy;
  try {
    const start = p.startUrl || draft.script.startUrl || '';
    if (!siteLogin && !start) throw new ConfigError(IMPORT_NEEDS_START);
    // Options → Allow Private Network as the person set it, a private address only for a site the person named (the Site
    // Login's, or Also Allow These Sites): never for a start URL's host alone, which the agent's request or the document gives.
    policy = {
      ...policyFor({ siteLogin, url: start || undefined, allowedHosts: p.common.allowedHosts, allowPrivateNetwork: p.common.allowPrivateNetwork, operation: 'runSteps' }),
      privateHosts: namedHosts(siteLogin, p.common.allowedHosts),
    };
  } catch (error) {
    return refused('DOCUMENT', mask(errorMessage(error)), FIX.document, 'agent');
  }
  const idPattern = p.idPattern ?? engine.statedIdPattern(draft.script);
  const budgetMs = p.common.maxSeconds * 1000;
  // The tried steps sign in when one of them (up to the first one a try may not run) is a signIn: one sign-in.
  const { upTo } = engine.tryableUpTo(draft.script);
  const signsIn = siteLogin !== undefined && draft.script.steps.slice(0, upTo).some((step) => 'signIn' in step);
  const signal = ctx.getExecutionCancelSignal();
  const run = () => engine.tryDraft({
    draft: draft.script, policy, siteLogin: siteLogin !== undefined, ...(siteLogin?.defaultLoginPage ? { defaultLoginPage: true } : {}), ...(secrets ? { secrets } : {}), ...codeSettingsFor(ctx, p, secrets?.username || undefined),
    endpoint, ...(idPattern ? { output: { idPattern: regexOption(idPattern, 'ID Pattern') } } : {}), vars: p.vars, budgetMs, defaultStepTimeoutMs: p.common.timeoutMs,
    viewport: p.common.viewport, saveTrace: p.common.saveTrace, ...(signal ? { signal } : {}),
  });
  type Ran = TryOutcome | BudgetRefusal;
  let ran: GuardedResult<Ran>;
  try {
    if (siteLogin && siteLoginId) {
      // The engine's wait for a free browser session (SESSION_WAIT_MS: Import Steps sets none) comes before the budget.
      const guard = siteLoginGuard(siteLogin, siteLoginId, p.breakerResetKey, engine.SESSION_WAIT_MS + budgetMs + TOTP_WAIT_MS)(await openGuardStore(ctx, i, deps));
      ran = await runGuarded<Ran>(ctx, {
        guard,
        // Given back when the try did not reach the sign-in (nothing typed): no step ran, or a step before it or the
        // Site Login's own policy stopped it (an unlisted sign-in page). Taken first, under the run lock, either way.
        call: () => withSignIns(guard, signsIn ? 1 : 0, p.signInsPerHour, run, (r) => !r.ok || r.result.ran === 0 || !r.signInTried),
        // Only a try that typed the Site Login's credentials opens the breaker: a login page's words ("too many failed
        // attempts") on a try that stopped before the sign-in say nothing about this account's login.
        loginFailure: (r) => {
          const stopped = 'ok' in r && r.ok && r.signInTried ? r.result.stopped : undefined;
          const b = stopped ? breakerFor(stopped.code as ErrorCode, stopped.message) : undefined;
          return b && stopped ? { code: b, message: stopped.message } : undefined;
        },
        typedLogin: (r) => 'ok' in r && r.ok && r.signInTried,
      });
    } else {
      ran = { kind: 'ran', result: await run(), tripped: false };
    }
  } catch (error) {
    return refused('SETTING', mask(errorMessage(error)), FIX.setting, 'person');
  }
  if (ran.kind === 'blocked') return ran.code === 'busy' ? refused('BUSY', ran.message, FIX.busy, 'agent') : refused('LOCKED_OUT', ran.message, FIX.lockedOut, 'person');
  const r = ran.result;
  if ('budget' in r) return refused('SIGN_IN_BUDGET', r.budget, r.fix, 'person');
  if (!r.ok) return refused('DOCUMENT', mask(r.message), FIX.document, 'agent');
  // Options → Debug Trace: the engine's trace as binary `trace`. tryDraft scrubbed it with the run's masker and policy
  // as a try's (no download body, no write's response body), and gives none it could not scrub: it is not scrubbed again.
  const traced = p.common.saveTrace !== 'never' ? r.traceFile : undefined;
  const binary = traced ? { trace: await ctx.helpers.prepareBinaryData(traced, `${slug(draft.name)}-try-trace.zip`, 'application/zip') } : undefined;
  return answer({ name: draft.name, try: maskDeep(r.result as unknown as IDataObject, mask), ...(binary ? { traceRef: 'trace' } : {}) }, binary);
}

/**
 * A desktop draft's write candidates on the review page: the rule's, and the steps the source marked as writes (a stored
 * row's, when a bot is signed again). A mark the rule does not make is `marked`, and the review page lists it unticked.
 */
function desktopWriteCandidates(engine: Engine, d: DesktopDraft): IDataObject[] {
  const ruled = engine.desktopWriteCandidates(d.script);
  return reviewWrites(d.script.steps, d.writeCandidates, d.secretVariables).map((c) => (ruled.includes(c.step) ? c : { ...c, marked: true })) as unknown as IDataObject[];
}

/**
 * A browser draft that goes to approval as written, without a run or a replay: nothing is run, not even its read-only
 * steps. It is checked as Sign Steps will check it, against the same policy (signingPolicy, validateScript in load mode),
 * so a document Sign Steps would refuse is refused here, with that reason. Steps that carry a Site Login value are
 * withheld and not offered for approval, as a desktop draft's are.
 */
function forApproval(
  engine: Engine, draft: Draft, siteLogin: SiteLogin | undefined, containsSecret: (v: unknown) => boolean, mask: (s: string) => string, leftOut: string[],
): DraftOutcome {
  // The Data entry says why (STEPS_WITHHELD); there is no other reason.
  if (containsSecret(draft.script)) return { draft, kind: 'notAdoptable', reason: '' };
  const policy = signingPolicy(engine, draft.script, siteLogin);
  if (!policy.ok) return { draft, kind: 'failed', code: 'policy_violation', reason: policy.reason, guidance: CHECKED_NOT_RUN };
  const checked = engine.validateScript(draft.script, { policy: policy.policy, ...(siteLogin ? { secrets: siteLogin.secrets } : {}), mode: 'load' });
  if (!checked.ok) return { draft, kind: 'failed', code: 'policy_violation', reason: checked.violations.join('; '), guidance: CHECKED_NOT_RUN };
  try {
    const proposal = engine.notReplayedProposal(draft.script, mask);
    return { draft, kind: 'forApproval', review: repairedStepsJson(engine, leftOut.length ? { ...proposal, leftOut } : proposal, '', { notReplayed: true }) };
  } catch (error) {
    return { draft, kind: 'failed', code: 'policy_violation', reason: errorMessage(error), guidance: CHECKED_NOT_RUN };
  }
}

/**
 * A failure's screenshot and trace as the node attaches them. The engine already scrubbed the trace with this masker and
 * policy and masked the credential fields in the screenshot. The node scrubs the trace a second time (a trace that is
 * not a readable zip is left out). The screenshot relies on the engine's masks: its PNG bytes are compressed, so a text
 * search cannot find a value drawn in the image. The search below (secrets of MIN_SECRET_LENGTH or more, so a short one
 * does not match random bytes) only drops bytes that carry a value as plain text, never a real PNG: a harmless last
 * check, not a scrub.
 */
function checkedCaptures(engine: Engine, r: { screenshot?: Buffer; trace?: Buffer }, o: { masker: Masker; textMasker: Masker; policy: PortalPolicy }): Captures | undefined {
  let trace: Buffer | undefined;
  if (r.trace) {
    try {
      trace = engine.scrubTrace(r.trace, { masker: o.masker, policy: o.policy });
    } catch {
      trace = undefined;
    }
  }
  const screenshot = r.screenshot && !o.textMasker.containsSecret(r.screenshot.toString('latin1')) ? r.screenshot : undefined;
  return trace || screenshot ? { ...(trace ? { trace } : {}), ...(screenshot ? { screenshot } : {}) } : undefined;
}

/**
 * The RPA credentials on this node, by id and name only, for the workflow file: the RPA Browser and RPA Site Login the
 * import used, and the RPA Step Verification, RPA Desktop Runner and RPA Control slots it never reads (no getCredentials:
 * the import reaches no Windows machine and no RPA Control with them). A credential's values never leave n8n's store
 * here. A slot Runs On hides passes nothing on.
 */
function passedOn(node: { credentials?: Record<string, { id: string | null; name: string }> }, hidden: (type: string) => boolean): PassedOn {
  const ref = (type: string): CredentialRef | undefined => {
    const c = hidden(type) ? undefined : node.credentials?.[type];
    return c && typeof c.id === 'string' && c.id !== '' && typeof c.name === 'string' ? { id: c.id, name: c.name } : undefined;
  };
  const out: PassedOn = {};
  const pairs = [
    ['browser', CREDENTIALS.browser], ['siteLogin', CREDENTIALS.siteLogin], ['verify', STEP_VERIFY_CREDENTIAL], ['desktopRunner', CREDENTIALS.desktopRunner], ['control', RPA_CONTROL_CREDENTIAL],
  ] as const;
  for (const [slot, type] of pairs) {
    const r = ref(type);
    if (r) out[slot] = r;
  }
  return out;
}

/** The flow of a source without one (a Chrome recording, Playwright code, a step document): one pair per step list, by its name. */
function pairsFlow(name: string, drafts: Draft[], desktopDrafts: DesktopDraft[]): UiPathFlow | undefined {
  const nodes: FlowNode[] = [
    ...drafts.map((d, k): FlowNode => ({ kind: 'browser', sequence: k + 1, displayName: d.name, draft: d.name })),
    ...desktopDrafts.map((d, k): FlowNode => ({ kind: 'desktop', sequence: drafts.length + k + 1, displayName: d.name, draft: d.name })),
  ];
  return nodes.length ? { name, nodes } : undefined;
}

/**
 * The policy for a run: the Site Login's (Start URL may move the start page within it), or Start URL's site plus Also
 * Allow These Sites. In a workflow the MCP can run, a private address only on the hosts the person named (namedHosts):
 * never on a start site that came only from the agent's request or the steps.
 */
function policyOf(p: ImportParams, siteLogin: SiteLogin | undefined, url: string): PortalPolicy {
  const policy = policyFor({ siteLogin, url: url || undefined, allowedHosts: p.common.allowedHosts, allowPrivateNetwork: p.common.allowPrivateNetwork, operation: 'runSteps' });
  return p.namedPrivateOnly ? { ...policy, privateHosts: namedHosts(siteLogin, p.common.allowedHosts) } : policy;
}

/**
 * Adopts the drafts one after another (at most MAX_ADOPTIONS), each behind the Site Login's login breaker and run lock.
 * Repair follows Run Steps' rule: one per execution, used up by model effort. Never throws for a draft: a problem with
 * one draft is its outcome, a guard store (Redis) that cannot be opened for it included, so the drafts adopted before it
 * still come out.
 */
async function adoptAll(
  ctx: NodeContext, engine: Engine, i: number, deps: ImportStepsDeps,
  c: {
    p: ImportParams; endpoint: BrowserEndpoint; siteLogin?: SiteLogin; siteLoginId?: string; fixedPolicy?: PortalPolicy; drafts: Draft[];
    /** Each draft's ID Pattern, by its name: Import Steps' own, else the one its steps state. */
    idPatterns: ReadonlyMap<string, string>; masker: Masker; textMasker: Masker;
  },
): Promise<DraftOutcome[]> {
  const { p, endpoint, siteLogin, siteLoginId } = c;
  const node = ctx.getNode();
  const modelConnected = ctx.getParentNodes(node.name, { connectionType: NodeConnectionTypes.AiLanguageModel, depth: 1 }).some((n) => !n.disabled);
  // The instance policy's ai: the engine runs a draft without AI repair when it says "off" (effectiveAi).
  const aiPolicy = aiPolicyFor(await executionPolicy(ctx));
  const budgetMs = p.common.maxSeconds * 1000;
  // An adoption waits for a free browser session (SESSION_WAIT_MS, before the run's budget), runs the draft and then
  // proves it with its own budget (its wait inside it), and may wait for a fresh TOTP window before each: the lock
  // lasts that long.
  const guardFor = siteLogin && siteLoginId ? siteLoginGuard(siteLogin, siteLoginId, p.breakerResetKey, engine.SESSION_WAIT_MS + 2 * budgetMs + 2 * TOTP_WAIT_MS) : undefined;
  const signal = ctx.getExecutionCancelSignal();
  const outcomes: DraftOutcome[] = [];
  /** Set once a step list failed on its one-time code: the item's later step lists sign in no more. */
  let codeFailed: string | undefined;
  /**
   * When an adoption of this item last typed (or may have typed) a sign-in code: the next adoption's run waits for the
   * window after it, so two adoptions in a row never type the same code. Never in an output.
   */
  let lastCodeAt: number | undefined;
  for (const [k, draft] of c.drafts.entries()) {
    if (k >= MAX_ADOPTIONS) {
      outcomes.push({ draft, kind: 'failed', reason: NOT_TRIED_LIMIT });
      continue;
    }
    if (codeFailed !== undefined) {
      outcomes.push({ draft, kind: 'failed', reason: codeFailed });
      continue;
    }
    if (signal?.aborted) {
      outcomes.push({ draft, kind: 'failed', reason: NOT_TRIED_CANCELLED });
      continue;
    }
    if (endpoint.mode === 'cdp' && hasDownloadStep(draft.script)) {
      outcomes.push({ draft, kind: 'failed', reason: engine.DOWNLOAD_NEEDS_BROWSER_SERVER });
      continue;
    }
    let policy: PortalPolicy;
    try {
      const start = draft.script.startUrl;
      if (!c.fixedPolicy && !start) throw new ConfigError(IMPORT_NEEDS_START);
      policy = c.fixedPolicy ?? policyOf(p, undefined, start ?? '');
    } catch (error) {
      outcomes.push({ draft, kind: 'failed', code: 'policy_violation', reason: errorMessage(error) });
      continue;
    }
    const idPattern = c.idPatterns.get(draft.name);
    const output: OutputSpec | undefined = idPattern ? { idPattern } : undefined;
    const repair: AdoptInput['repair'] = p.aiRepair && modelConnected
      ? {
          model: lazyChatModel(() => ctx.getInputConnectionData(NodeConnectionTypes.AiLanguageModel, i)),
          goal: p.goal || DEFAULT_GOAL,
          name: draft.name,
          agentBudget: { maxActions: 40, maxTokens: 200_000 },
          deliverUnconfirmed: false,
          alreadyRan: repairAlreadyRan(ctx),
          ...(aiPolicy ? { aiPolicy } : {}),
        }
      : undefined;
    const input: AdoptInput = {
      draft: draft.script,
      policy,
      ...(siteLogin ? { secrets: siteLogin.secrets } : {}),
      // The run and its replay ask the One-Time Code Workflow, as Run Steps does, with the Site Login's user name as account;
      // the engine masks each code it gets.
      ...codeSettingsFor(ctx, p, siteLogin?.secrets.username || undefined),
      endpoint,
      ...(output ? { output } : {}),
      vars: p.vars,
      budgetMs,
      defaultStepTimeoutMs: p.common.timeoutMs,
      viewport: p.common.viewport,
      saveTrace: p.common.saveTrace,
      ...(signal ? { signal } : {}),
      ...(repair ? { repair } : {}),
      ...(lastCodeAt !== undefined ? { freshTotpAfter: lastCodeAt } : {}),
    };
    let ran: GuardedResult<AdoptResult | BudgetRefusal>;
    // Options → Sign-Ins Per Hour: an adoption that signs in does so twice (its run and its replay in a fresh browser).
    const signIns = siteLogin && siteLoginId && draft.script.steps.some((step) => 'signIn' in step) ? 2 : 0;
    try {
      // One store per adoption: runGuarded closes it. Queue mode without Redis was refused before the import.
      const guard = guardFor ? guardFor(await openGuardStore(ctx, i, deps)) : undefined;
      ran = await runGuarded<AdoptResult | BudgetRefusal>(ctx, {
        ...(guard ? { guard } : {}),
        // As in a try, and given back when the import refused the steps before any browser.
        call: () => (guard ? withSignIns(guard, signIns, p.signInsPerHour, () => engine.adoptDraft(input), (r) => !r.ok && r.configError === true) : engine.adoptDraft(input)),
        loginFailure: (r) => { if ('budget' in r || r.ok || !typedLogin(engine, r, signIns > 0)) return undefined; const b = breakerFor(r.code, r.message); return b ? { code: b, message: r.message } : undefined; },
        typedLogin: (r) => !('budget' in r) && (r.ok ? signIns > 0 || r.lane === 'agent' : typedLogin(engine, r, signIns > 0)),
      });
    } catch (error) {
      // It may have stopped after a code was typed: the next adoption counts one as typed now.
      lastCodeAt = Date.now();
      outcomes.push({ draft, kind: 'failed', code: 'incomplete', reason: `the replay stopped unexpectedly: ${errorMessage(error)}` });
      continue;
    }
    if (ran.kind === 'blocked') {
      outcomes.push({ draft, kind: 'failed', code: ran.code, reason: ran.message });
      continue;
    }
    if ('budget' in ran.result) {
      outcomes.push({ draft, kind: 'failed', code: SIGN_IN_BUDGET_CODE, reason: ran.result.budget, guidance: ran.result.fix });
      continue;
    }
    const r = ran.result;
    if (r.codeTypedAt !== undefined) lastCodeAt = Math.max(lastCodeAt ?? r.codeTypedAt, r.codeTypedAt);
    if (repair && r.lane === 'agent' && ((r.llmCalls ?? 0) > 0 || r.ok)) noteRepairRan(ctx);
    if (r.ok) {
      outcomes.push({ draft, kind: 'adopted', proposal: r.proposal, byModel: r.lane === 'agent' });
    } else if (r.adoptable === false) {
      outcomes.push({ draft, kind: 'notAdoptable', code: r.code, reason: r.message });
    } else {
      // The code and the message, and with Debug Trace the failure screenshot and trace: the transcript and action log
      // (page snapshots quoted for the model) never reach an output.
      const hint = r.code === 'drift_detected' && p.aiRepair && !modelConnected ? ` (${NO_MODEL})` : '';
      const captures = p.common.saveTrace === 'never' ? undefined : checkedCaptures(engine, r, { masker: c.masker, textMasker: c.textMasker, policy });
      outcomes.push({ draft, kind: 'failed', code: r.code, reason: `${r.message}${hint}`, ...(captures ? { captures } : {}) });
      if (failedOnCode(r.code, r.message)) codeFailed = NOT_TRIED_CODE(draft.name, r.message);
    }
  }
  return outcomes;
}

/**
 * Whether a failed adoption typed the Site Login's credentials, so that its login failure may open the breaker: the
 * draft run says so itself (credentialsSubmitted); the agent lane names a login failure only after its own sign-in; a
 * proof runs after a draft run that passed, so it signed in when the draft has a sign-in (`signsIn`). A login page's
 * words on a run that stopped before the sign-in never do.
 */
function typedLogin(engine: Engine, r: Extract<AdoptResult, { ok: false }>, signsIn: boolean): boolean {
  if (r.credentialsSubmitted === true || r.lane === 'agent') return true;
  return signsIn && r.credentialsSubmitted === undefined && r.message.startsWith(engine.IMPORT_PROOF_FAILED);
}

/**
 * Import Steps: per input item, the recording, code, project or step document → engine.importSource → each draft
 * adopted (engine.adoptDraft) → [Data, Repaired Steps]. Repaired Steps holds one item per adopted draft, built exactly
 * as Run Steps builds it, so Sign Steps accepts it unchanged. Data holds `{ report, drafts, workflowName? }` and the
 * workflow file as binary `workflow`. A configuration error, nothing imported, or every draft failed is an
 * error item in Data (n8n's error output), as in Run Steps.
 */
/**
 * The audit event of one import (bot.import): its name, how many step lists came out and how many went to approval, and
 * its outcome. An item the instance policy refused is policy.refuse instead (auditPolicyRefusals). Never a step, a
 * report line or a value of the source.
 */
async function auditImport(ctx: NodeContext, i: number, outcome: ItemOutcome): Promise<void> {
  const name = safeParam(ctx, i, 'stepsName');
  const actor = workflowActor(ctx);
  if (outcome.kind === 'error') {
    if (isPolicyRefusal(outcome.item.json.message)) return;
    const d = (outcome.item.json.details ?? {}) as IDataObject;
    const code = typeof d.code === 'string' && d.code ? d.code : d.configError === true ? 'config_error' : null;
    await emitAudit(ctx, 'bot.import', { actor, outcome: d.configError === true ? 'refused' : 'failed', ...(code ? { code } : {}), bot: { name } });
    return;
  }
  const json = outcome.data.json;
  if (isObject(json.refused) || isObject(json.try)) {
    // Try Only: one try of a step document, which ran in a browser unless it was refused.
    const refused = isObject(json.refused) ? json.refused : undefined;
    await emitAudit(ctx, 'bot.import', { actor, tryOnly: true, outcome: refused ? 'refused' : 'ok', ...(refused && typeof refused.code === 'string' ? { code: refused.code } : {}), bot: { name } });
    return;
  }
  const drafts = Array.isArray(json.drafts) ? json.drafts.length : 0;
  await emitAudit(ctx, 'bot.import', { actor, outcome: 'ok', bot: { name }, drafts, forApproval: outcome.repaired.length });
}

export async function executeImportSteps(ctx: NodeContext, engine: Engine, deps: ImportStepsDeps = {}): Promise<INodeExecutionData[][]> {
  const items = ctx.getInputData();
  const refused = checkMaxItems(ctx, items);
  if (refused) return [refused, []];
  const data: INodeExecutionData[] = [];
  const repaired: INodeExecutionData[] = [];
  for (let i = 0; i < items.length; i++) {
    let outcome: ItemOutcome;
    try {
      outcome = await importItem(ctx, engine, i, deps);
    } catch (error) {
      // Anything unexpected (an n8n helper that throws, the guard store) is a configuration error item, never a throw
      // under continue-on-fail, where n8n would copy the input items to Data as if they had succeeded.
      const message = errorMessage(error);
      const thrown = error instanceof NodeOperationError ? error : configNodeError(ctx.getNode(), message, i);
      outcome = { kind: 'error', item: configErrorItem(message, safeParam(ctx, i, 'stepsName'), [{ item: i }]), error: thrown };
    }
    // Before the item's output exists and before an error stops the execution.
    await auditImport(ctx, i, outcome);
    if (outcome.kind === 'error') {
      if (!ctx.continueOnFail()) throw outcome.error;
      data.push(outcome.item);
      continue;
    }
    data.push(outcome.data);
    repaired.push(...outcome.repaired);
  }
  return [data, repaired];
}
