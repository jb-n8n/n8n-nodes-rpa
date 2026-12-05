import { randomUUID } from 'node:crypto';
import { NodeConnectionTypes, type IDataObject, type INodeExecutionData, type IPairedItemData } from 'n8n-workflow';
import type { ControlEndpoint, DesktopRepairInput, DesktopTaskResult, RepairStopReason, RunnerEndpoint } from 'n8n-rpa-engine';
import { ConfigError, CREDENTIALS, desktopRunnerConfig } from '../config.js';
import { ONE_SESSION } from '../description/runSteps.js';
import type { NodeContext } from '../context.js';
import { loadControlProtocol, RPA_CONTROL_CREDENTIAL, rpaControlConfig } from '../control.js';
import { auditRepairHeldByPolicy, RunTrail, verifiedKeyFingerprint } from '../audit/event.js';
import type { Engine } from '../engine.js';
import { configNodeError, markNothingWritten, stepsRunError, type FailureDetails } from '../errors.js';
import { evidenceInput, noteEvidence } from '../evidence.js';
import { noteRepairRan, repairAlreadyRan } from '../execute.js';
import type { GuardStoreDeps } from '../guard-store.js';
import { lazyChatModel } from '../model.js';
import { configErrorItem, dataItem, desktopRepairedStepsJson, failureItem, OUTPUT_NOT_BUILT } from '../output.js';
import { heldRepair, noteRepairFailed, REPAIR_NOT_AGAIN, repairHeld, repairStopKey, repairUnchecked } from '../repair-stop.js';
import { allowedControl, allowedDirectRunner, executionPolicy } from '../policy-gate.js';
import { aiPolicyFor, policyHashOf, SIGNING_REQUIRED_DESKTOP_REPAIR, signingRequiredFor } from '../policy.js';
import { nameBeforeSteps, type ApprovedBot } from './approvedBot.js';
import { credentialId, errorMessage, literalBoolean, NO_MODEL, slotNote } from './common.js';
import type { ItemOutcome } from './runSteps.js';
import {
  approvalHints, approvalKeys, checkApprovalRequired, readDesktopConnection, readRunStepsParams, stepsIdentity, trustInput, withSecretVariables, withVariableHint, type ApprovalKeys,
  type DesktopConnection, type Identity, type RunStepsParams,
} from './runStepsParams.js';

export const DESKTOP_STEPS_NEED_RUNNER_CREDENTIAL =
  'These are desktop steps (surface "desktop"): they run on a desktop runner. Attach an RPA Desktop Runner credential.';
export const DESKTOP_STEPS_NEED_CONTROL_CREDENTIAL =
  'These are desktop steps (surface "desktop") and Desktop Connection is Through RPA Control: attach an RPA Control credential.';

/**
 * What the engine needs to reach a machine through RPA Control: the RPA Control credential as rpaControlConfig checks it
 * (the client key goes only to the address it belongs to, and the engine gets the bare key), the pool or machine and the
 * wait, what the run declares about itself (the workflow and the execution), and the hash of the instance policy it
 * runs under (X-RPA-Policy-Hash) when one is set. The instance policy must allow the credential's address
 * (services.control) before anything connects. The run metadata's keyFingerprint stays out: it names the public key
 * that signed the steps, and the steps a run verifies are signed with a shared key (pw-steps/2), which has none.
 */
async function controlInput(ctx: NodeContext, i: number, connection: Extract<DesktopConnection, { kind: 'control' }>): Promise<ControlEndpoint> {
  const data = await ctx.getCredentials(RPA_CONTROL_CREDENTIAL, i);
  const endpoint = rpaControlConfig(data, await loadControlProtocol());
  await allowedControl(ctx, data, endpoint);
  const policyHash = policyHashOf(await executionPolicy(ctx));
  return {
    url: endpoint.origin, clientKey: endpoint.clientKey, ...(endpoint.ca ? { ca: endpoint.ca } : {}), ...connection.target, waitMs: connection.waitMs,
    ...(policyHash !== undefined ? { policyHash } : {}),
    run: { workflowId: ctx.getWorkflow?.().id ?? '', executionId: ctx.getExecutionId() },
  };
}

/** The run reported that no write step ran, and its outcome is known (the connection did not end during the run). */
const noWrite = (r: DesktopTaskResult): boolean => r.submitted !== true && r.outcomeUnknown !== true;

/**
 * Through RPA Control: the machine and channel of the run, RPA Control's error code, and whether the outcome is unknown.
 * No free machine within the wait also gives `cause: 'no_free_machine'`, the field a browser run refused for want of a
 * session fills with no_free_session (controlError stays: existing workflows read it).
 */
function controlFacts(r: DesktopTaskResult): IDataObject {
  return {
    ...(r.machine !== undefined ? { machine: r.machine } : {}),
    ...(r.channel !== undefined ? { channel: r.channel } : {}),
    ...(r.controlError !== undefined ? { controlError: r.controlError } : {}),
    ...(r.controlError === 'no_free_machine' ? { cause: 'no_free_machine' } : {}),
    ...(r.outcomeUnknown ? { outcomeUnknown: true } : {}),
  };
}
export const BROWSER_STEPS_NEED_BROWSER_CREDENTIAL = 'These are browser steps: they run in a browser. Attach an RPA Browser credential.';
export const DESKTOP_NO_SITE_LOGIN = 'Desktop steps do not use an RPA Site Login yet: remove it from this node.';
/** Deliver Unconfirmed Rows hands over a browser repair's rows without proof: desktop steps read no rows. */
export const DESKTOP_NO_UNCONFIRMED = 'Deliver Unconfirmed Rows applies to browser steps only: turn it off for desktop steps.';
/**
 * What a desktop repair used, on its Repaired Steps item: the Data item's names (llmCalls, llmTokens) and the sentence a
 * failed repair ends with (costLine). Shown only: neither the digest nor the signature covers them, and Sign Steps reads
 * neither, so an item with other numbers signs the same steps the same way.
 */
export function repairCost(engine: Engine, llmCalls: number, tokens: number, pictures?: { count: number; tokens: number }): IDataObject {
  return { llmCalls, llmTokens: tokens, costLine: engine.costSentence(llmCalls, tokens, pictures) };
}

/**
 * Why a desktop repair stopped before the end of the steps, on its Repaired Steps item: a closed `stopReason` (for a
 * workflow to branch on; the repair's own stop, else the proof's), the `stoppedAtStep` of that stop and one plain
 * sentence `stopLine` that says what to change. Shown only,
 * like the cost: neither the digest nor the signature covers them, and Sign Steps reads none of them. Nothing when the
 * repair did not stop.
 */
export function repairStopFields(r: { stopReason: RepairStopReason | null; stoppedAtStep: number | null; stopLine: string }): IDataObject {
  return r.stopReason === null ? {} : { stopReason: r.stopReason, stoppedAtStep: r.stoppedAtStep, stopLine: r.stopLine };
}

export const DESKTOP_NO_ROW_CHECKS = 'Row checks (ID Pattern, Stated Total Pattern, Required Fields, Text That Means No Results) do not apply to desktop steps: clear them.';

/** The connection a desktop run takes: the RPA Desktop Runner credential, or RPA Control. */
type DesktopWay = { runner: RunnerEndpoint } | { control: ControlEndpoint };

/**
 * The checks of a desktop run before anything connects, for item `i`, and what it connects with: the instance policy's
 * signing.required, the credential its Desktop Connection needs, no Site Login, no row checks, the policy's allowed
 * services, and the keys its approval is checked with. Throws the configuration error.
 */
async function prepareDesktopRun(ctx: NodeContext, engine: Engine, i: number, p: RunStepsParams): Promise<{ way: DesktopWay; connection: DesktopConnection; keys: ApprovalKeys }> {
  // Run Steps checked it already; checked here too, so no other way to this function skips it.
  await checkApprovalRequired(ctx, p);
  const connection = readDesktopConnection(ctx, i);
  if (connection.kind === 'direct' && credentialId(ctx, CREDENTIALS.desktopRunner) === undefined) {
    throw new ConfigError(`${DESKTOP_STEPS_NEED_RUNNER_CREDENTIAL}${slotNote(ctx, CREDENTIALS.desktopRunner)}`);
  }
  if (connection.kind === 'control' && credentialId(ctx, RPA_CONTROL_CREDENTIAL) === undefined) throw new ConfigError(DESKTOP_STEPS_NEED_CONTROL_CREDENTIAL);
  if (credentialId(ctx, CREDENTIALS.siteLogin) !== undefined) throw new ConfigError(DESKTOP_NO_SITE_LOGIN);
  if (p.aiRepair && p.deliverUnconfirmed) throw new ConfigError(DESKTOP_NO_UNCONFIRMED);
  // Desktop steps read no rows, so a configured row check would silently never run.
  if (p.output) throw new ConfigError(DESKTOP_NO_ROW_CHECKS);
  let way: DesktopWay;
  if (connection.kind === 'direct') {
    await allowedDirectRunner(ctx);
    way = { runner: desktopRunnerConfig(await ctx.getCredentials(CREDENTIALS.desktopRunner, i)) };
  } else {
    way = { control: await controlInput(ctx, i, connection) };
  }
  return { way, connection, keys: await approvalKeys(ctx, engine, i, p) };
}

/**
 * One Run Steps item whose steps are desktop steps (`surface: "desktop"`): the engine's desktop lane on the RPA Desktop
 * Runner, with the same trust settings as a browser run and the same Data and error items. No Site Login and no login
 * breaker: the runner's own run lock is what keeps two runs apart. AI Repair works as for browser steps: with a chat
 * model connected and a Goal, a run that drifted on signed steps is repaired once per execution, proven in a fresh start
 * of the app, and the repaired version comes out on Repaired Steps (never run until it is approved and signed); a repair
 * that failed is not tried again until a new version, a new Goal or a new AI Repair Reset Key (repair-stop.ts).
 */
export async function runDesktopStepsItem(ctx: NodeContext, engine: Engine, i: number, p: RunStepsParams, deps: GuardStoreDeps = {}, trail?: RunTrail): Promise<ItemOutcome> {
  const node = ctx.getNode();
  const paired: IPairedItemData[] = [{ item: i }];
  const raw = p.steps.kind === 'steps' ? p.steps.raw : undefined;
  const id = stepsIdentity(engine, p.steps, p.name);
  /**
   * A configuration error; `facts`: through RPA Control, its refusal's code (and the machine), on the item and the error.
   * `wrote`: 'no' (the default) for a refusal before the run; the engine's refusal says it by its own result (noWrite);
   * 'unknown' when the node cannot know (the run threw), which counts as a write that may have gone out.
   */
  const configError = (message: string, facts: IDataObject = {}, wrote: 'no' | 'unknown' = 'no'): ItemOutcome => {
    const item = configErrorItem(message, id.name, paired);
    Object.assign(item.json.details as IDataObject, facts);
    const error = configNodeError(node, message, i);
    Object.assign(error.context, facts);
    if (wrote === 'no') markNothingWritten(item, error);
    return { kind: 'error', item, error };
  };

  let way: DesktopWay;
  let connection: DesktopConnection;
  let keys: ApprovalKeys;
  try {
    ({ way, connection, keys } = await prepareDesktopRun(ctx, engine, i, p));
  } catch (error) {
    return configError(errorMessage(error));
  }
  // Through RPA Control the wait for a machine comes on top of Max Seconds, so the steps still get their time after it
  // (the engine keeps a run within its own limit of 10 minutes in all).
  const budgetMs = p.common.maxSeconds * 1000 + (connection.kind === 'control' ? connection.waitMs : 0);

  const modelConnected = ctx.getParentNodes(node.name, { connectionType: NodeConnectionTypes.AiLanguageModel, depth: 1 }).some((n) => !n.disabled);
  const policyState = await executionPolicy(ctx);
  const aiPolicy = aiPolicyFor(policyState);
  const repair: DesktopRepairInput | undefined = p.aiRepair && modelConnected
    ? {
        model: lazyChatModel(() => ctx.getInputConnectionData(NodeConnectionTypes.AiLanguageModel, i)),
        goal: p.goal,
        agentBudget: { maxActions: p.maxActions, maxTokens: p.maxTokens },
        alreadyRan: repairAlreadyRan(ctx),
        // The node's choice of the runner's masked, labelled screenshots (Show the Model Screenshots); the engine sends
        // them only when the approval and the instance policy allow them too. No film folder: that is for engine scripts only.
        pictures: p.showModelScreenshots,
        ...(aiPolicy ? { aiPolicy } : {}),
      }
    : undefined;
  // Under signing.required a model never acts in a desktop app: the run goes on, and a drift says why no repair started.
  const heldByPolicy = repair && signingRequiredFor(policyState) ? SIGNING_REQUIRED_DESKTOP_REPAIR : undefined;
  // A repair that failed for these steps and Goal is not tried again until a person acts (repair-stop.ts).
  const stopKey = repair && !heldByPolicy ? repairStopKey(ctx.getWorkflow?.().id ?? '', id, p.goalKey) : undefined;
  let held: string | undefined = heldByPolicy;
  if (repair && stopKey && !repair.alreadyRan) {
    const found = await heldRepair(ctx, i, deps, stopKey, p.repairResetKey);
    if (found) held = 'unreadable' in found ? repairUnchecked(found.unreadable) : repairHeld(id.version, false);
  }

  approvalHints(ctx, engine, p, keys);
  const trust = trustInput(p, keys);
  // The audit event of the start (Run Steps sends the end): under audit.required runs, not accepted means not run.
  if (trail) {
    const fp = raw === undefined ? undefined : verifiedKeyFingerprint(engine, raw, trust);
    const secrets = [keys.key, ...p.secretVars.map((n) => p.vars[n])];
    const refused = await trail.start({ bot: { ...id, ...(fp ? { keyFingerprint: fp } : {}) }, surface: 'desktop', secrets });
    if (refused) return configError(refused);
  }
  const signal = ctx.getExecutionCancelSignal();
  let r: DesktopTaskResult;
  try {
    r = await engine.runDesktopTask({
      script: raw, trust, ...way, vars: p.vars, ...(p.secretVars.length ? { secretVars: p.secretVars } : {}), ...(p.secretTargets ? { secretTargets: p.secretTargets } : {}),
      budgetMs, defaultStepTimeoutMs: p.common.timeoutMs, ...(signal ? { signal } : {}),
      ...(repair ? { repair: held ? { ...repair, held } : repair } : {}),
      ...evidenceInput(ctx, policyState),
    });
  } catch (error) {
    return configError(errorMessage(error), {}, 'unknown');
  }
  // The repair the policy held back: one policy.refuse, and the item keeps the run's own failure.
  if (heldByPolicy && !r.ok && r.message.includes(heldByPolicy)) await auditRepairHeldByPolicy(ctx, { name: id.name, version: id.version });
  const agent = r.lane === 'agent';
  const llmCalls = agent && 'llmCalls' in r ? r.llmCalls ?? 0 : 0;
  // The repair is used up only by model effort: a model call, or repaired steps.
  if (repair && agent && (llmCalls > 0 || (r.ok && 'proposal' in r))) noteRepairRan(ctx);
  // A repair that called the model and proposed nothing is remembered, as for browser steps (repairFailed).
  const failedRepair = !!repair && !!stopKey && !held && agent && llmCalls > 0 && !r.ok && !r.configError && signal?.aborted !== true;
  if (failedRepair && stopKey && !r.ok) {
    await noteRepairFailed(ctx, i, deps, stopKey, {
      at: new Date().toISOString(), resetKey: p.repairResetKey.trim(), version: id.version, code: r.code, llmCalls, tokens: r.tokens ?? 0,
    });
  }
  if (!r.ok) {
    if (r.configError) return configError(r.message, controlFacts(r), noWrite(r) ? 'no' : 'unknown');
    const hint = r.code === 'drift_detected' && p.aiRepair && !modelConnected ? ` (${NO_MODEL})` : '';
    const said = `${withVariableHint(r.message)}${hint}`;
    const message = failedRepair ? `${said}${/[.!?]$/.test(said) ? '' : '.'} ${REPAIR_NOT_AGAIN}` : said;
    noteEvidence(ctx, r);
    const item = await failureItem(ctx, { ...r, message }, id, paired);
    Object.assign(item.json.details as IDataObject, controlFacts(r), noWrite(r) ? { nothingWritten: true } : {});
    return { kind: 'error', item, error: stepsRunError(node, item.json.details as FailureDetails, i) };
  }
  if (r.lane === 'agent') {
    // Repaired: the new version goes to Repaired Steps for approval. The run's data comes out on Data only when the proof
    // ran every step (no write, nothing held); otherwise the bot's work waits for the approved version. What the repair
    // used is on the item either way (shown only: outside the digest, and Sign Steps never reads it).
    try {
      const repaired: INodeExecutionData = {
        json: { ...desktopRepairedStepsJson(engine, r.proposal, undefined, p.secretVars), ...repairCost(engine, r.llmCalls, r.tokens, r.pictures), ...repairStopFields(r) }, pairedItem: paired,
      };
      if (!r.completed) return { kind: 'ok', repaired };
      const files = r.files;
      const data: INodeExecutionData = {
        ...(await dataItem(ctx, {
          ok: true, lane: 'script', name: r.name, version: r.version, hash: r.hash, rows: [], files, outputs: r.outputs, log: r.log, violations: [], blockedRequests: [],
          page: { url: '', title: '', status: null }, verified: false, confirmed: false, writes: [], submitted: false, durationMs: r.durationMs,
        }, id)),
        pairedItem: paired,
      };
      Object.assign(data.json, { lane: 'agent', llmCalls: r.llmCalls, llmTokens: r.tokens }, controlFacts(r));
      return { kind: 'ok', data, repaired };
    } catch (error) {
      const item = await failureItem(ctx, { code: 'incomplete', message: OUTPUT_NOT_BUILT(errorMessage(error)) }, id, paired);
      Object.assign(item.json.details as IDataObject, { lane: r.lane, submitted: false });
      return { kind: 'error', item, error: stepsRunError(node, item.json.details as FailureDetails, i) };
    }
  }
  try {
    const data: INodeExecutionData = { ...(await dataItem(ctx, r, id)), pairedItem: paired };
    Object.assign(data.json, controlFacts(r));
    return { kind: 'ok', data };
  } catch (error) {
    const message = OUTPUT_NOT_BUILT(errorMessage(error));
    const item = await failureItem(ctx, { code: 'incomplete', message }, id, paired);
    Object.assign(item.json.details as IDataObject, { lane: r.lane, submitted: r.submitted }, noWrite(r) ? { nothingWritten: true } : {});
    return { kind: 'error', item, error: stepsRunError(node, item.json.details as FailureDetails, i) };
  }
}

export const ONE_SESSION_DESKTOP_ONLY = 'One Session for All Items applies to desktop steps only: turn it off for browser steps.';
export const ONE_SESSION_NO_AI_REPAIR =
  'AI Repair does not work with One Session for All Items: a repair starts the app afresh in a run of its own. Turn one of them off.';
export const ONE_SESSION_NOT_STARTED = (item: number): string => `One Session for All Items did not start: item ${item} was refused, so no item ran.`;
export const ONE_SESSION_ITEMS_DIFFER = (item: number, what: string): string =>
  `One Session for All Items runs the same steps on one machine for every item, but item ${item} has other ${what} than item 1. Only Options → Variables may differ between items: make the rest the same, or turn One Session for All Items off.`;

/** One item of a session: what became of it, and its audit trail (its start already sent when the session ran). */
export interface SessionItem { outcome: ItemOutcome; trail: RunTrail }

/** An item of a session, checked and ready: its parameters, its steps, and where and how they would run. */
interface ReadyItem { p: RunStepsParams; raw: unknown; id: Identity; way: DesktopWay; connection: DesktopConnection; keys: ApprovalKeys }

/**
 * What picks where and what a session's item runs, by the words its refusal uses: everything but Options → Variables.
 * Compared in memory only; no value reaches a message. The app and its launch arguments are part of the steps (their
 * hash); Runs On and the One Session switch are typed in, the same for every item.
 */
function sessionKey(engine: Engine, r: ReadyItem): [string, string][] {
  return [
    ['steps', engine.scriptHash(r.raw)],
    ['approval settings (Require Signed Steps, Signature, Approved By, Options → Name, Expected Version, Allow Unsigned Writes)', JSON.stringify(trustInput(r.p, r.keys))],
    ['Desktop Connection, Machine or Pool, or Wait for a Free Machine', JSON.stringify(r.connection)],
    ['RPA Desktop Runner or RPA Control credential', JSON.stringify(r.way)],
    ['Max Seconds or Step Timeout', JSON.stringify([r.p.common.maxSeconds, r.p.common.timeoutMs])],
    ['secret variables', JSON.stringify([r.p.secretVars, r.p.secretVars.map((n) => r.p.vars[n]), r.p.secretTargets ?? null])],
  ];
}

/**
 * A configuration error item of a session's item; `facts`: through RPA Control, its refusal's code and the machine.
 * `wrote` as for an item run by itself: 'no' (the default) for a refusal before the session; the engine's refusal says
 * it by its own result (noWrite); 'unknown' when the node cannot know (the session threw).
 */
function sessionConfigError(ctx: NodeContext, i: number, message: string, name: string | null, facts: IDataObject = {}, wrote: 'no' | 'unknown' = 'no'): ItemOutcome {
  const item = configErrorItem(message, name, [{ item: i }]);
  Object.assign(item.json.details as IDataObject, facts);
  const error = configNodeError(ctx.getNode(), message, i);
  Object.assign(error.context, facts);
  if (wrote === 'no') markNothingWritten(item, error);
  return { kind: 'error', item, error };
}

/** The Data or error item of a session's item from its engine result, as runDesktopStepsItem builds them for a script run. */
async function sessionOutcome(ctx: NodeContext, i: number, id: Identity, r: DesktopTaskResult): Promise<ItemOutcome> {
  const node = ctx.getNode();
  const paired: IPairedItemData[] = [{ item: i }];
  // As for an item run by itself (noWrite): nothing written when the item's own run reported no write and its outcome is
  // known. Always so for an item the session did not reach (`not_started`): none of its steps was sent.
  const failed = async (f: Parameters<typeof failureItem>[1], ran?: IDataObject): Promise<ItemOutcome> => {
    const item = await failureItem(ctx, f, id, paired);
    Object.assign(item.json.details as IDataObject, ran ?? {}, controlFacts(r), noWrite(r) ? { nothingWritten: true } : {});
    return { kind: 'error', item, error: stepsRunError(node, item.json.details as FailureDetails, i) };
  };
  if (!r.ok) {
    if (r.configError) return sessionConfigError(ctx, i, r.message, id.name, controlFacts(r), noWrite(r) ? 'no' : 'unknown');
    // Counted towards the node run's share of failure evidence, as for an item run by itself.
    noteEvidence(ctx, r);
    return failed({ ...r, message: withVariableHint(r.message) });
  }
  // A session runs without AI repair (runDesktopSession refuses it): only a script run comes back.
  if (r.lane === 'agent') return sessionConfigError(ctx, i, ONE_SESSION_NO_AI_REPAIR, id.name, {}, noWrite(r) ? 'no' : 'unknown');
  try {
    const data: INodeExecutionData = { ...(await dataItem(ctx, r, id)), pairedItem: paired };
    Object.assign(data.json, controlFacts(r));
    return { kind: 'ok', data };
  } catch (error) {
    return failed({ code: 'incomplete', message: OUTPUT_NOT_BUILT(errorMessage(error)) }, { lane: r.lane, submitted: r.submitted });
  }
}

/**
 * Run Steps with One Session for All Items: every input item in one desktop session (the engine's runDesktopSession),
 * one sign-in and one start of the app, the same approved steps once per item with that item's Variables, and one
 * result per item. Before anything connects, every item is checked as runDesktopStepsItem checks one, and everything
 * but Options → Variables must be the same for every item: the steps and their approval, the connection and its
 * machine or pool, the credential, the limits and the secret variables. An item's data never steers the session to
 * another machine or another app. Any refusal refuses the whole session, naming the item. AI Repair and steps that
 * return a file are refused. Each item gets its audit start before the session connects (an item whose start is not
 * accepted under audit.required is left out) with `session`: a random id, the number of items and the item's number.
 * The caller sends each item's end. Never throws. `approved`: with Steps From → An Approved Bot, the one answer of the
 * Approved Steps Workflow every item reads its steps from (readRunStepsParams).
 */
export async function runDesktopSession(ctx: NodeContext, engine: Engine, count: number, approved?: ApprovedBot): Promise<SessionItem[]> {
  const trails = Array.from({ length: count }, () => new RunTrail(ctx));
  const ready: ReadyItem[] = [];
  const nameOf = (i: number): string | null => ready[i]?.id.name ?? nameBeforeSteps(ctx, i);
  const refuseAll = (at: number, message: string): SessionItem[] =>
    trails.map((trail, i) => ({ trail, outcome: sessionConfigError(ctx, i, i === at ? message : ONE_SESSION_NOT_STARTED(at + 1), nameOf(i)) }));
  try {
    literalBoolean(ctx, 0, ONE_SESSION, 'One Session for All Items', false);
  } catch (error) {
    return refuseAll(0, errorMessage(error));
  }
  for (let i = 0; i < count; i++) {
    try {
      let p = readRunStepsParams(ctx, i, approved);
      // The instance policy's signing.required first: before a secret credential is read or a machine reached.
      await checkApprovalRequired(ctx, p);
      p = await withSecretVariables(ctx, i, p);
      if (p.steps.kind !== 'steps' || !engine.isDesktopDocument(p.steps.raw)) throw new ConfigError(ONE_SESSION_DESKTOP_ONLY);
      if (p.aiRepair) throw new ConfigError(ONE_SESSION_NO_AI_REPAIR);
      const files = engine.oneSessionRefusal(p.steps.raw);
      if (files) throw new ConfigError(files);
      const { way, connection, keys } = await prepareDesktopRun(ctx, engine, i, p);
      ready.push({ p, raw: p.steps.raw, id: stepsIdentity(engine, p.steps, p.name), way, connection, keys });
    } catch (error) {
      return refuseAll(i, errorMessage(error));
    }
    if (i === 0) continue;
    const first = sessionKey(engine, ready[0]);
    const differs = sessionKey(engine, ready[i]).find(([, value], k) => value !== first[k][1]);
    if (differs) return refuseAll(i, ONE_SESSION_ITEMS_DIFFER(i + 1, differs[0]));
  }

  const first = ready[0];
  const trust = trustInput(first.p, first.keys);
  approvalHints(ctx, engine, first.p, first.keys);
  const fp = verifiedKeyFingerprint(engine, first.raw, trust);
  // Random, never from item data: it only ties the items' events together.
  const id = randomUUID();
  const outcomes: (ItemOutcome | undefined)[] = Array.from({ length: count }, () => undefined);
  const run: number[] = [];
  for (let i = 0; i < count; i++) {
    const r = ready[i];
    const secrets = [r.keys.key, ...r.p.secretVars.map((n) => r.p.vars[n])];
    const refused = await trails[i].start({ bot: { ...r.id, ...(fp ? { keyFingerprint: fp } : {}) }, surface: 'desktop', secrets, session: { id, items: count, item: i + 1 } });
    if (refused) outcomes[i] = sessionConfigError(ctx, i, refused, r.id.name);
    else run.push(i);
  }
  if (run.length > 0) {
    // Through RPA Control the wait for a machine comes on top of Max Seconds, as for one item; the engine keeps the
    // whole session within its own limit of 10 minutes.
    const budgetMs = first.p.common.maxSeconds * 1000 + (first.connection.kind === 'control' ? first.connection.waitMs : 0);
    const signal = ctx.getExecutionCancelSignal();
    let results: DesktopTaskResult[] | undefined;
    try {
      results = await engine.runDesktopSession({
        script: first.raw, trust, ...first.way, items: run.map((i) => ready[i].p.vars),
        ...(first.p.secretVars.length ? { secretVars: first.p.secretVars } : {}), ...(first.p.secretTargets ? { secretTargets: first.p.secretTargets } : {}),
        budgetMs, defaultStepTimeoutMs: first.p.common.timeoutMs, ...(signal ? { signal } : {}),
        ...evidenceInput(ctx, await executionPolicy(ctx)),
      });
    } catch (error) {
      // The node cannot know what ran: as for an item run by itself whose run threw, never "nothing written".
      for (const i of run) outcomes[i] = sessionConfigError(ctx, i, errorMessage(error), ready[i].id.name, {}, 'unknown');
    }
    for (const [k, i] of run.entries()) {
      if (!results) break;
      const r = results[k];
      outcomes[i] = r ? await sessionOutcome(ctx, i, ready[i].id, r) : sessionConfigError(ctx, i, 'One Session for All Items gave no result for this item.', ready[i].id.name, {}, 'unknown');
    }
  }
  return trails.map((trail, i) => ({ trail, outcome: outcomes[i]! }));
}
