import { NodeConnectionTypes, NodeOperationError, type IDataObject, type INodeExecutionData, type IPairedItemData } from 'n8n-workflow';
import type { BrowserEndpoint, ErrorCode, PortalPolicy, TaskInput, TaskResult } from 'n8n-rpa-engine';
import { ConfigError, CREDENTIALS, policyFor, siteLoginConfig, UrlPolicyError, type SiteLogin } from '../config.js';
import type { NodeContext } from '../context.js';
import { nodeOutputs } from '../description/io.js';
import { RunTrail, verifiedKeyFingerprint } from '../audit/event.js';
import type { Engine } from '../engine.js';
import { RPA_QUEUE } from '../control.js';
import { configNodeError, errorJson, markNothingWritten, stepsRunError, type FailureDetails } from '../errors.js';
import { noteRepairRan, repairAlreadyRan, runOne, siteLoginGuard, type GuardSpec, type RunOneResult } from '../execute.js';
import { openGuardStore, type GuardStore, type GuardStoreDeps } from '../guard-store.js';
import { heldRepair, noteRepairFailed, REPAIR_NOT_AGAIN, repairFailed, repairHeld, repairStopKey, repairUnchecked } from '../repair-stop.js';
import { lazyChatModel } from '../model.js';
import { checkExtend, type QueueClient } from '../queue-client.js';
import { LEASE_SECONDS, startQueueLease } from '../queue-lease.js';
import { aiPolicyFor } from '../policy.js';
import { executionPolicy } from '../policy-gate.js';
import { configErrorItem, dataItem, failureItem, OUTPUT_NOT_BUILT, repairedStepsItem } from '../output.js';
import { approvedBotFor, FROM_APPROVED_BOT, nameBeforeSteps, STEPS_FROM, type ApprovedBot } from './approvedBot.js';
import { codeSettingsFor } from './codeWorkflow.js';
import {
  browserEndpoint, checkMaxItems, credentialId, errorMessage, hasDownloadStep, literalBoolean, NO_MODEL, rawParameter, readSessionWaitMs, refuseCdpDownload, SITE_LOGIN_NO_ID,
  siteLoginData,
} from './common.js';
import { heldItem, queueClient } from './queues.js';
import { BROWSER_STEPS_NEED_BROWSER_CREDENTIAL, runDesktopSession, runDesktopStepsItem } from './runDesktopSteps.js';
import { KEEP_QUEUE_ITEM_LOCKED, ONE_SESSION } from '../description/runSteps.js';
import {
  approvalHints, approvalKeys, checkApprovalRequired, expectedDownload, readRunStepsParams, stepsIdentity, trustInput, withSecretVariables, withVariableHint, type ApprovalKeys, type RunStepsParams,
} from './runStepsParams.js';

export const STEPS_EMPTY_NEEDS_REPAIR = 'Steps is empty. Add steps, or turn on AI Repair to build them from the Goal.';

/** Decided once per execution from the raw parameters, so an expression-valued AI Repair keeps the Repaired Steps output. */
function aiRepairOutputs(ctx: NodeContext): boolean {
  return nodeOutputs(rawParameter(ctx, 'operation'), rawParameter(ctx, 'aiRepair')).length === 2;
}

export type ItemOutcome =
  | { kind: 'ok'; data?: INodeExecutionData; repaired?: INodeExecutionData }
  | { kind: 'error'; item: INodeExecutionData; error: NodeOperationError };

/** Test seam for the guard store: the Redis factory and how the n8n execution mode is read. */
export type RunStepsDeps = GuardStoreDeps;

/**
 * The bot's name for an item refused before its steps were read: the steps' own name, else Options → Name. With Steps
 * From → An Approved Bot, Bot Name (the approved steps carry that name, or they do not run).
 */
function stepsNameOf(ctx: NodeContext, i: number): string | null {
  if (rawParameter(ctx, STEPS_FROM) === FROM_APPROVED_BOT) return nameBeforeSteps(ctx, i);
  try {
    const raw = ctx.getNodeParameter('steps', i, null);
    const doc = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
    const name = doc !== null && typeof doc === 'object' ? (doc as { name?: unknown }).name : undefined;
    if (typeof name === 'string' && name.trim()) return name;
  } catch {
    // Steps that do not parse: Options → Name.
  }
  return nameBeforeSteps(ctx, i);
}

/** The key-pair fingerprint a run's start event names: of the key whose approval verifies, when one does. */
export function fingerprintOf(engine: Engine, raw: unknown, trust: TaskInput['trust']): { keyFingerprint?: string } {
  const fp = verifiedKeyFingerprint(engine, raw, trust);
  return fp ? { keyFingerprint: fp } : {};
}

export const KEEP_LOCKED_ONE_SESSION =
  'Keep Queue Item Locked does not work with One Session for All Items: each item needs its own lock while it runs. Turn one of them off.';
export const KEEP_LOCKED_NEEDS_QUEUE_CREDENTIAL =
  'Keep Queue Item Locked needs an RPA Queue credential: attach the one the RPA Queue Trigger uses, or turn Keep Queue Item Locked off.';
export const lockLostRunMessage = (id: string): string =>
  `RPA Queue no longer holds queue item ${id} for this workflow (lock_lost), so Run Steps stopped its run: its lock ran out or a person decided it. A write may have gone out before the run stopped. Do not run its work again from this execution: check the item in RPA Queue, where a person decides an item in review.`;
export const LOCK_LOST_RUN_GUIDANCE =
  "Do not run this item's work again: RPA Queue may have handed it to a person (review) or to another claimer. Check it in RPA Queue. If it happens often, keep RPA Queue reachable from the n8n workers: Run Steps renews the lock every 40 seconds, and the lock runs out 2 minutes after the last renewal it got.";

/**
 * The error item of a run whose queue item RPA Queue no longer holds (lock_lost), whatever the run itself returned. It
 * never says nothing was written: a write may have left before the run stopped, so a Complete Queue Item that follows
 * must not give the item back for another attempt.
 */
function lockLostOutcome(ctx: NodeContext, i: number, itemId: string, name: string | null): ItemOutcome {
  const message = lockLostRunMessage(itemId);
  const full = `lock_lost: ${message}`;
  const error = new NodeOperationError(ctx.getNode(), full, { itemIndex: i, description: LOCK_LOST_RUN_GUIDANCE });
  error.message = full;
  Object.assign(error.context, { code: 'lock_lost', itemId, name });
  const details: IDataObject = { code: 'lock_lost', message, guidance: LOCK_LOST_RUN_GUIDANCE, name, itemId };
  return { kind: 'error', item: { json: errorJson(full, message, details), pairedItem: [{ item: i }] }, error };
}

/**
 * One Run Steps item. With `queue` (Keep Queue Item Locked on), the item's work queue item stays locked while it waits
 * and runs (queue-lease.ts): a renewal answered lock_lost cancels the run, and the item then comes out lock_lost,
 * whatever the run returned, a run cancelled while it waited for a browser session or a machine included.
 */
async function runStepsItem(
  ctx: NodeContext, engine: Engine, i: number, deps: RunStepsDeps, trail?: RunTrail, approved?: ApprovedBot, queue?: QueueClient,
): Promise<ItemOutcome> {
  const cancel = ctx.getExecutionCancelSignal();
  if (!queue) return await runStepsOnItem(ctx, engine, i, deps, cancel, trail, approved);
  let held: { id: string; lockToken: string };
  try {
    held = heldItem(ctx, i);
    checkExtend(queue, held.id, held.lockToken, LEASE_SECONDS);
  } catch (error) {
    const message = errorMessage(error);
    const item = configErrorItem(message, nameBeforeSteps(ctx, i), [{ item: i }]);
    const thrown = configNodeError(ctx.getNode(), message, i);
    markNothingWritten(item, thrown);
    return { kind: 'error', item, error: thrown };
  }
  // The lock is renewed at once, before any wait for a browser session or a machine, then every 40 seconds.
  const lease = startQueueLease(queue, held.id, held.lockToken, cancel);
  const signal = cancel ? AbortSignal.any([cancel, lease.signal]) : lease.signal;
  let outcome: ItemOutcome | undefined;
  let thrown: unknown;
  try {
    outcome = await runStepsOnItem(ctx, engine, i, deps, signal, trail, approved);
  } catch (error) {
    thrown = error;
  }
  // One last renewal, so the nodes after Run Steps have the lock's time to reach Complete Queue Item.
  await lease.end();
  if (lease.lost) return lockLostOutcome(ctx, i, held.id, stepsNameOf(ctx, i));
  if (outcome === undefined) throw thrown instanceof Error ? thrown : new Error(errorMessage(thrown));
  return outcome;
}

async function runStepsOnItem(
  ctx: NodeContext, engine: Engine, i: number, deps: RunStepsDeps, signal: AbortSignal | undefined, trail?: RunTrail, approved?: ApprovedBot,
): Promise<ItemOutcome> {
  const node = ctx.getNode();
  const paired: IPairedItemData[] = [{ item: i }];
  /**
   * A configuration error item. `wrote`: 'no' (the default) when nothing was written, which every refusal before the run
   * can say, and the engine's refusals that say no write left (`nothingWritten`); 'yes' when the engine refused after a
   * write had already left the browser (`submitted`); 'unknown' when the node cannot know (the run threw).
   */
  const configError = (message: string, name: string | null, wrote: 'no' | 'yes' | 'unknown' = 'no'): ItemOutcome => {
    const item = configErrorItem(message, name, paired);
    const error = configNodeError(node, message, i);
    if (wrote === 'yes') {
      (item.json.details as IDataObject).submitted = true;
      Object.assign(error.context, { submitted: true });
    }
    if (wrote === 'no') markNothingWritten(item, error);
    return { kind: 'error', item, error };
  };

  const siteLoginId = credentialId(ctx, CREDENTIALS.siteLogin);
  let p: RunStepsParams;
  let endpoint: BrowserEndpoint;
  let siteLogin: SiteLogin | undefined = undefined;
  let keys: ApprovalKeys;
  try {
    // An empty id would key every id-less Site Login together ("site-login:") and bind signatures to nothing.
    if (siteLoginId === '') throw new ConfigError(SITE_LOGIN_NO_ID);
    p = readRunStepsParams(ctx, i, approved);
    // The instance policy's signing.required first: before a secret credential is read, a browser or a machine reached.
    await checkApprovalRequired(ctx, p);
    p = await withSecretVariables(ctx, i, p);
  } catch (error) {
    return configError(errorMessage(error), nameBeforeSteps(ctx, i));
  }
  // Routed by the steps' own (signed) surface: desktop steps run on the desktop runner, never in a browser.
  if (p.steps.kind === 'steps' && engine.isDesktopDocument(p.steps.raw)) return await runDesktopStepsItem(ctx, engine, i, p, deps, trail, signal);
  try {
    endpoint = { ...(await browserEndpoint(ctx, i, BROWSER_STEPS_NEED_BROWSER_CREDENTIAL)), sessionWaitMs: readSessionWaitMs(ctx, i) };
    // A CDP connection cannot read downloaded files: stored steps with a download, or a first run asked for an Expected File.
    refuseCdpDownload(engine, endpoint, (p.steps.kind === 'steps' && hasDownloadStep(p.steps.raw)) || (p.steps.kind === 'empty' && p.aiRepair && expectedDownload(engine, p.expectedFile) !== undefined));
    if (siteLoginId !== undefined) siteLogin = siteLoginConfig(await siteLoginData(ctx, i));
    keys = await approvalKeys(ctx, engine, i, p);
  } catch (error) {
    return configError(errorMessage(error), nameBeforeSteps(ctx, i));
  }

  const id = stepsIdentity(engine, p.steps, p.name);
  /**
   * The user name the Site Login signs in with, on the Data item and the error item's details, so that a run of one of
   * many accounts says which account it was. Never the password, a one-time code or the TOTP Secret.
   */
  const account = siteLogin?.secrets.username || undefined;
  /**
   * A failure item. `ran` is what the engine run did (lane, write, a new password): if attaching the screenshot or trace
   * fails, the item is rebuilt without them and still says what the run did, so `submitted` stays true after a write and
   * `passwordChanged` after a password change.
   */
  const failure = async (
    f: Extract<TaskResult, { ok: false }> | { code: ErrorCode; message: string; passwordChanged?: true }, ran?: { lane: string; submitted?: boolean; passwordChanged?: true },
  ): Promise<ItemOutcome> => {
    let item: INodeExecutionData;
    try {
      item = await failureItem(ctx, f, id, paired);
    } catch {
      item = await failureItem(ctx, { code: f.code, message: f.message, ...(f.passwordChanged ? { passwordChanged: true as const } : {}) }, id, paired);
      ran = ran ?? ('ok' in f ? { lane: f.lane, submitted: f.submitted, passwordChanged: f.passwordChanged } : undefined);
    }
    if (ran) {
      Object.assign(item.json.details as IDataObject, { lane: ran.lane, submitted: ran.submitted === true }, ran.passwordChanged ? { passwordChanged: true } : {});
    }
    if (account) (item.json.details as IDataObject).account = account;
    // What the engine said it wrote, or nothing for a refusal before the run (a blocked sign-in, a start page refused).
    const wrote = ran ? ran.submitted === true : 'ok' in f ? f.submitted === true : false;
    if (!wrote) (item.json.details as IDataObject).nothingWritten = true;
    return { kind: 'error', item, error: stepsRunError(node, item.json.details as FailureDetails, i) };
  };

  const budgetMs = p.common.maxSeconds * 1000;
  // The wait for a free browser session comes before the budget (the engine starts Max Seconds once it has a session):
  // the Site Login's lock is held through both.
  const heldMs = budgetMs + (endpoint.sessionWaitMs ?? 0);
  let policy: PortalPolicy;
  let guardFor: ((store: GuardStore) => GuardSpec) | undefined;
  try {
    policy = policyFor({
      siteLogin, url: p.startUrl || undefined, allowedHosts: p.common.allowedHosts, allowPrivateNetwork: p.common.allowPrivateNetwork, operation: 'runSteps',
    });
    guardFor = siteLogin && siteLoginId ? siteLoginGuard(siteLogin, siteLoginId, p.breakerResetKey, heldMs) : undefined;
  } catch (error) {
    if (error instanceof UrlPolicyError) return failure({ code: 'policy_violation', message: error.message });
    return configError(errorMessage(error), id.name);
  }

  const modelConnected = ctx.getParentNodes(node.name, { connectionType: NodeConnectionTypes.AiLanguageModel, depth: 1 }).some((n) => !n.disabled);
  const aiPolicy = aiPolicyFor(await executionPolicy(ctx));
  if (p.steps.kind === 'empty' && !p.aiRepair) return configError(STEPS_EMPTY_NEEDS_REPAIR, id.name);
  // A first run is all AI repair: with AI off by the instance policy it cannot run, whatever the node says.
  if (p.steps.kind === 'empty' && !engine.effectiveAi({ node: { repair: true, pictures: false }, policy: aiPolicy }).repair) return configError(engine.AI_OFF_FIRST_RUN, id.name);
  if (p.steps.kind === 'empty' && !modelConnected) return configError(NO_MODEL, id.name);

  approvalHints(ctx, p);
  const trust = trustInput(p, keys, siteLoginId);
  // Whether AI repair may run at all (the strictest of the node, the approval and the instance policy): when it may not,
  // its preconditions do not apply, and the engine runs the steps without it and says why on a drift.
  const ai = engine.effectiveAi({ node: { repair: p.aiRepair, pictures: false }, approval: p.steps.kind === 'steps' ? engine.approvalAi(p.steps.raw, trust) : undefined, policy: aiPolicy });
  const download = p.aiRepair ? expectedDownload(engine, p.expectedFile) : undefined;
  const repair: TaskInput['repair'] = p.aiRepair && modelConnected
    ? {
        model: lazyChatModel(() => ctx.getInputConnectionData(NodeConnectionTypes.AiLanguageModel, i)),
        goal: p.goal,
        ...(p.name ? { name: p.name } : {}),
        agentBudget: { maxActions: p.maxActions, maxTokens: p.maxTokens },
        deliverUnconfirmed: p.deliverUnconfirmed,
        alreadyRan: repairAlreadyRan(ctx),
        ...(download ? { download } : {}),
        ...(aiPolicy ? { aiPolicy } : {}),
      }
    : undefined;
  // Repair preconditions are configuration errors before the breaker, the lock and the browser.
  if (repair && ai.repair) {
    const refused = engine.repairPrecondition(p.steps.kind === 'steps' ? p.steps.raw : null, p.output, { name: p.name, ...(download ? { download } : {}) });
    if (refused !== undefined) return configError(refused, id.name);
  }
  // A repair that failed for these steps and Goal is not tried again until a person acts (repair-stop.ts).
  const stopKey = repair ? repairStopKey(ctx.getWorkflow?.().id ?? '', id, p.goalKey) : undefined;
  let held: string | undefined;
  if (repair && stopKey && !repair.alreadyRan) {
    const found = await heldRepair(ctx, i, deps, stopKey, p.repairResetKey);
    if (found) held = 'unreadable' in found ? repairUnchecked(found.unreadable) : repairHeld(id.version, p.steps.kind === 'empty');
  }
  const runRepair: TaskInput['repair'] = repair && held ? { ...repair, held } : repair;
  const input = (): TaskInput => ({
    script: p.steps.kind === 'steps' ? p.steps.raw : null,
    trust,
    policy,
    ...(siteLogin ? { secrets: siteLogin.secrets } : {}),
    ...codeSettingsFor(ctx, p, account),
    endpoint,
    ...(p.output ? { output: p.output } : {}),
    vars: p.vars,
    ...(p.secretVars.length ? { secretVars: p.secretVars } : {}),
    ...(p.secretTargets ? { secretTargets: p.secretTargets } : {}),
    budgetMs,
    defaultStepTimeoutMs: p.common.timeoutMs,
    viewport: p.common.viewport,
    saveTrace: p.common.saveTrace,
    ...(signal ? { signal } : {}),
    ...(runRepair ? { repair: runRepair } : {}),
  });

  // The audit event of the start, after every check of the item and before the engine: under audit.required runs, a
  // start the receiver did not accept is a refusal and nothing runs.
  if (trail) {
    const secrets = [siteLogin?.secrets.password, siteLogin?.secrets.totpSecret, ...p.secretVars.map((n) => p.vars[n])];
    const bot = { ...id, ...(p.steps.kind === 'steps' ? fingerprintOf(engine, p.steps.raw, trust) : {}) };
    const refused = await trail.start({ bot, surface: 'browser', secrets });
    if (refused) return configError(refused, id.name);
  }

  let ran: RunOneResult;
  try {
    // One store per item: runOne closes it. Opened last, after every other configuration check, so none leaks a connection.
    const guard = guardFor ? guardFor(await openGuardStore(ctx, i, deps)) : undefined;
    ran = await runOne(ctx, engine, { itemIndex: i, ...(guard ? { guard } : {}), input });
  } catch (error) {
    // The run threw: whether a write left before is not known, so the item does not say nothing was written.
    return configError(errorMessage(error), id.name, 'unknown');
  }
  if (ran.kind === 'blocked') return failure({ code: ran.code, message: ran.message, ...(ran.passwordChanged ? { passwordChanged: true as const } : {}) });
  const r = ran.result;
  // The repair is used up only by model effort: a model call, or repaired steps. Refusals before any model call
  // (field extraction, no browser, start page down, cancelled early, configuration errors) leave it for a later item.
  if (repair && r.lane === 'agent' && ((r.llmCalls ?? 0) > 0 || (r.ok && r.proposal !== undefined))) noteRepairRan(ctx);
  const failedRepair = !!repair && !!stopKey && !held && repairFailed(r, signal?.aborted === true);
  if (failedRepair && stopKey && r.lane === 'agent') {
    await noteRepairFailed(ctx, i, deps, stopKey, {
      at: new Date().toISOString(), resetKey: p.repairResetKey.trim(), version: id.version, code: r.ok ? 'unconfirmed' : r.code, llmCalls: r.llmCalls ?? 0, tokens: r.tokens ?? 0,
    });
  }
  if (!r.ok) {
    if (r.configError) return configError(r.message, id.name, r.submitted === true ? 'yes' : 'no');
    const hint = r.code === 'drift_detected' && p.aiRepair && !modelConnected ? ` (${NO_MODEL})` : '';
    const message = `${withVariableHint(r.message)}${hint}`;
    return failure({ ...r, message: failedRepair ? `${message}${/[.!?]$/.test(message) ? '' : '.'} ${REPAIR_NOT_AGAIN}` : message });
  }
  try {
    const repaired = r.lane === 'agent' && r.proposal ? { ...(await repairedStepsItem(ctx, engine, r.proposal, { byModel: true })), pairedItem: paired } : undefined;
    // A first run's only output is the Repaired steps item: nothing reads the site's data until
    // version 1 is approved, so the agent's rows never reach Data.
    if (p.steps.kind === 'empty') return { kind: 'ok', ...(repaired ? { repaired } : {}) };
    const data: INodeExecutionData = { ...(await dataItem(ctx, r, { name: id.name, version: id.version, hash: id.hash || null })), pairedItem: paired };
    if (account) data.json.account = account;
    return { kind: 'ok', data, ...(repaired ? { repaired } : {}) };
  } catch (error) {
    // The run finished but its output could not be built (for example the binary store failed). Report a runtime
    // failure that keeps what the run did: `submitted` must stay true after a write, so nobody re-runs it blindly, and
    // `passwordChanged` after a new password, so the workflow still stores it.
    return failure(
      { code: 'incomplete', message: OUTPUT_NOT_BUILT(errorMessage(error)) },
      { lane: r.lane, submitted: r.submitted, ...(r.passwordChanged ? { passwordChanged: true as const } : {}) },
    );
  }
}

/**
 * A configuration refusal of the whole execution before anything runs: thrown, or under Continue On Fail one error item
 * per input item. Nothing was written.
 */
function refuseEveryItem(ctx: NodeContext, count: number, message: string): INodeExecutionData[] {
  const refusal = (i: number) => {
    const item = configErrorItem(message, null, [{ item: i }]);
    const error = configNodeError(ctx.getNode(), message, i);
    markNothingWritten(item, error);
    return { item, error };
  };
  if (!ctx.continueOnFail()) throw refusal(0).error;
  return Array.from({ length: count }, (_, i) => refusal(i).item);
}

/**
 * Run Steps: one run per input item, in order. Returns [Data] or [Data, Repaired Steps]. Error items
 * (`{ error, message, details }`) go into Data; n8n moves them to the error output. Under continue-on-fail nothing is
 * thrown per item: n8n would copy the input items to output 0.
 */
export async function executeRunSteps(ctx: NodeContext, engine: Engine, deps: RunStepsDeps = {}): Promise<INodeExecutionData[][]> {
  const items = ctx.getInputData();
  const withRepaired = aiRepairOutputs(ctx);
  const shape = (data: INodeExecutionData[], repaired: INodeExecutionData[]) => (withRepaired ? [data, repaired] : [data]);
  const refused = checkMaxItems(ctx, items);
  if (refused) return shape(refused, []);
  // One Session for All Items (any saved value but off; an expression is refused inside): one desktop session for every item.
  const oneSession = rawParameter(ctx, ONE_SESSION);
  const sessionForAll = oneSession !== undefined && oneSession !== false;
  // Keep Queue Item Locked: checked before anything runs, and the RPA Queue credential read only when it is on.
  let queue: QueueClient | undefined;
  try {
    if (literalBoolean(ctx, 0, KEEP_QUEUE_ITEM_LOCKED, 'Keep Queue Item Locked', false)) {
      if (sessionForAll) throw new ConfigError(KEEP_LOCKED_ONE_SESSION);
      if (credentialId(ctx, RPA_QUEUE.credential) === undefined) throw new ConfigError(KEEP_LOCKED_NEEDS_QUEUE_CREDENTIAL);
      queue = await queueClient(ctx);
    }
  } catch (error) {
    return shape(refuseEveryItem(ctx, items.length, errorMessage(error)), []);
  }
  // Steps From → An Approved Bot: one call of the Approved Steps Workflow for every item (undefined: the node's input).
  const approved = await approvedBotFor(ctx);
  if (sessionForAll) return shape(await executeOneSession(ctx, engine, items.length, approved), []);
  const data: INodeExecutionData[] = [];
  const repaired: INodeExecutionData[] = [];
  for (let i = 0; i < items.length; i++) {
    let outcome: ItemOutcome;
    // The item's audit events (audit/event.ts): its start inside, its end or refusal here, whatever the outcome.
    const trail = new RunTrail(ctx);
    try {
      outcome = await runStepsItem(ctx, engine, i, deps, trail, approved, queue);
    } catch (error) {
      // runStepsItem turns every expected problem into an outcome. Anything else (an output builder or n8n helper that
      // throws) becomes a configuration error item, as in executeQuickOp: never a throw under continue-on-fail, where n8n
      // would copy the input items to Data as if they had succeeded.
      const message = errorMessage(error);
      const thrown = error instanceof NodeOperationError ? error : configNodeError(ctx.getNode(), message, i);
      outcome = { kind: 'error', item: configErrorItem(message, nameBeforeSteps(ctx, i), [{ item: i }]), error: thrown };
    }
    // Before the item's output exists and before an error stops the execution: Continue On Fail changes nothing here.
    await trail.end(outcome.kind === 'error' ? { ok: false, item: outcome.item } : { ok: true, ...(outcome.data ? { data: outcome.data } : {}) }, stepsNameOf(ctx, i));
    if (outcome.kind === 'error') {
      if (!ctx.continueOnFail()) throw outcome.error;
      data.push(outcome.item);
      continue;
    }
    if (outcome.data) data.push(outcome.data);
    if (outcome.repaired && withRepaired) repaired.push(outcome.repaired);
  }
  return shape(data, repaired);
}

/**
 * Run Steps with One Session for All Items (runDesktopSession): every item's audit end first, since every start went
 * out before the session connected; then the items in order, as executeRunSteps outputs them. Without Continue On Fail
 * the first failed item's error stops the execution, as it does for items run one by one.
 */
async function executeOneSession(ctx: NodeContext, engine: Engine, count: number, approved?: ApprovedBot): Promise<INodeExecutionData[]> {
  const ran = await runDesktopSession(ctx, engine, count, approved);
  for (const [i, { outcome, trail }] of ran.entries()) {
    await trail.end(outcome.kind === 'error' ? { ok: false, item: outcome.item } : { ok: true, ...(outcome.data ? { data: outcome.data } : {}) }, stepsNameOf(ctx, i));
  }
  const data: INodeExecutionData[] = [];
  for (const { outcome } of ran) {
    if (outcome.kind === 'error') {
      if (!ctx.continueOnFail()) throw outcome.error;
      data.push(outcome.item);
    } else if (outcome.data) {
      data.push(outcome.data);
    }
  }
  return data;
}
