import {
  NodeConnectionTypes, NodeOperationError, type ICredentialsDecrypted, type ICredentialTestFunctions, type INodeCredentialTestResult, type INodeType,
  type INodeTypeDescription, type ITriggerFunctions, type ITriggerResponse,
} from 'n8n-workflow';
import { auditPolicyRefusal } from '../Playwright/audit/event.js';
import type { CredentialData } from '../Playwright/config.js';
import {
  attempt, loadControlProtocol, RPA_CONTROL, RPA_QUEUE, rpaControlConfig, type RpaControlCheckOptions, type RpaControlEndpoint, type RpaService,
} from '../Playwright/control.js';
import { rpaControlTestResult, rpaQueueTestResult } from '../Playwright/credential-tests.js';
import { COMPLETE_EVERY_ITEM, DEFAULT_LOCK_SECONDS } from '../Playwright/description/queues.js';
import { noQueue } from '../Playwright/operations/queues.js';
import { POLICY_INVALID, readInstancePolicy, type PolicyState } from '../Playwright/policy.js';
import { checkServiceAddress } from '../Playwright/policy-gate.js';
import { claimQueueItems, deferQueueItem, fieldProblem, QueueError, queueItemJson, watcherOf, type QueueClaim, type QueueClient, type QueueItem } from '../Playwright/queue-client.js';

// RPA Queue Trigger (rpaQueueTrigger): starts one execution per item of a work queue. A trigger() node with a claim loop
// over plain HTTP long polling (POST /v1/queues/<queue>/next, waiting up to 25 seconds): no WebSocket, no dependency of
// its own. n8n runs trigger() on the main process that leads (in queue mode with several mains, on the leader only; a
// new leader starts it again), and each emit is one execution with no back-pressure, so the node keeps no count of its
// own: the service hands out at most Items at Once items in progress for this workflow's trigger (its watcher: the
// workflow's id and the node's id), counted by the client key and the watcher, on any main.
//
// Version 1.1 claims from RPA Queue with the RPA Queue credential; version 1, as saved on 0.3.0, from RPA Control with
// the RPA Control credential (triggerServiceOf). The loop is the same for both.
//
// The client key goes only to the address it is bound to: every request goes through control.ts send(), as the RPA
// node's own, with no proxy and no redirect followed. The instance policy (services.queue, or services.control for
// version 1) is checked when the trigger starts, before any request, and again before every poll. Log lines hold the
// queue, the item ids, the service's code and the HTTP status: never a payload or any other text of an answer.

/** How long a claim waits for an item (the protocol's most). */
export const QUEUE_TRIGGER_WAIT_MS = 25_000;
/** A test run in the editor peeks this often until an item is there or the test stops. */
export const QUEUE_TRIGGER_PEEK_EVERY_MS = 2_000;
/** The trigger's versions: 1.1 reads the RPA Queue credential, 1 the RPA Control credential. A new node gets the last. */
export const TRIGGER_VERSIONS = [1, 1.1];
/** The first trigger version that claims from RPA Queue. */
export const TRIGGER_QUEUE_CREDENTIAL_VERSION = 1.1;
/** The service whose credential a trigger of this version reads (a node without a version is version 1). */
export const triggerServiceOf = (typeVersion: number | undefined): RpaService => ((typeVersion ?? 1) >= TRIGGER_QUEUE_CREDENTIAL_VERSION ? RPA_QUEUE : RPA_CONTROL);
/**
 * Giving back the items of a claim answered while the trigger stops: how long it may take in all. It runs beside n8n's
 * shutdown, never in its way (closeFunction does not wait for it).
 */
export const GIVE_BACK_LIMIT_MS = 5_000;
/**
 * How far ahead a given-back item may be claimed again: the protocol's shortest defer (minDeferSeconds, 30 s) plus this
 * margin, so that a clock of n8n a few seconds behind the service's still asks for a time the service takes.
 */
export const GIVE_BACK_MARGIN_SECONDS = 15;

/** What the loop may be given instead of the real clock and resolver (tests). */
export interface QueueTriggerDeps extends RpaControlCheckOptions {
  /** The instance policy as it is now (read again before every poll). */
  policy?: () => Promise<PolicyState>;
}

/** A wait that ends early when the trigger stops. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * The policy's refusal of this credential's address, as its sentence, or undefined when it allows it: services.queue for
 * an RPA Queue credential, services.control for an RPA Control credential (the endpoint says whose it is).
 */
async function policyRefusal(read: () => Promise<PolicyState>, data: CredentialData, endpoint: RpaControlEndpoint): Promise<string | undefined> {
  const state = await read();
  if (state.state === 'invalid') return `${POLICY_INVALID}: ${state.reason}`;
  try {
    checkServiceAddress(state, data, endpoint);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const wholeIn = (value: unknown, lo: number, hi: number, label: string): number => {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${label} must be a whole number from ${lo} to ${hi.toLocaleString('en-US')}.`);
  return n;
};

/**
 * Gives back items a claim handed out that reach no execution (the trigger stopped as the answer came): each is deferred
 * by the protocol's shortest time plus a margin, all at once, each one try, within GIVE_BACK_LIMIT_MS in all. A deferred
 * item keeps its attempt and counts one deferral more, and is claimed again once its time comes. One that is not given
 * back (no answer in time, a refusal) stays in progress until its lock runs out, as it did before. Never throws: the log
 * line holds the item ids and how each ended, nothing else of an item or an answer.
 */
export async function giveBackQueueItems(
  client: QueueClient, items: readonly QueueItem[], log: (message: string, meta: Record<string, unknown>) => void, now: () => number = Date.now,
): Promise<void> {
  const held = items.filter((item): item is QueueItem & { lockToken: string } => typeof item.lockToken === 'string' && item.lockToken !== '');
  if (!held.length) return;
  const until = new Date(now() + (client.protocol.queue.limits.minDeferSeconds + GIVE_BACK_MARGIN_SECONDS) * 1000).toISOString();
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), GIVE_BACK_LIMIT_MS);
  timer.unref?.();
  try {
    const settled = await Promise.allSettled(held.map((item) => deferQueueItem(client, item.id, item.lockToken, until, undefined, limit.signal)));
    const given = held.filter((_, n) => settled[n].status === 'fulfilled').map((item) => item.id);
    const kept = held.filter((_, n) => settled[n].status === 'rejected').map((item) => item.id);
    log('gave back the items of a claim answered while it stopped', { given, kept });
  } catch {
    // Promise.allSettled does not reject; nothing here may reach n8n's shutdown.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the trigger: reads and checks its parameters and the credential its version names (triggerServiceOf), checks
 * the instance policy, and starts the claim loop (production) or the peek loop (a test in the editor). A problem found
 * here refuses to start, with its sentence, before any request.
 */
export async function startQueueTrigger(ctx: ITriggerFunctions, deps: QueueTriggerDeps = {}): Promise<ITriggerResponse> {
  const node = ctx.getNode();
  const refuse = (message: string) => new NodeOperationError(node, message, { description: COMPLETE_EVERY_ITEM });
  const read = deps.policy ?? (() => readInstancePolicy());
  const service = triggerServiceOf(node.typeVersion);
  let queue: string;
  let limit: number;
  let lockSeconds: number;
  let client: QueueClient;
  let data: CredentialData;
  try {
    queue = String(ctx.getNodeParameter('queue', '')).trim();
    if (!queue) throw new Error(noQueue(service));
    limit = wholeIn(ctx.getNodeParameter('itemsAtOnce', 1), 1, 100, 'Items at Once');
    lockSeconds = wholeIn(ctx.getNodeParameter('lockSeconds', DEFAULT_LOCK_SECONDS), 30, 3600, 'Lock Time (Seconds)');
    data = await ctx.getCredentials(service.credential);
    const protocol = await loadControlProtocol();
    const endpoint = rpaControlConfig(data, protocol, service);
    if (attempt(() => protocol.queue.queuePath(queue, 'next')) === undefined) throw new Error(fieldProblem('queue', 'invalid_message'));
    client = { endpoint, protocol, options: deps };
  } catch (error) {
    throw refuse(error instanceof Error ? error.message : String(error));
  }
  // The instance policy decides before any request: a forbidden address does not start.
  const refused = await policyRefusal(read, data, client.endpoint);
  if (refused) {
    await auditPolicyRefusal(ctx, 'rpaQueueTrigger', refused);
    throw refuse(refused);
  }

  const manual = ctx.getMode() === 'manual';
  const watcher = watcherOf(ctx.getWorkflow().id, node.id);
  const claim: QueueClaim = { max: Math.min(limit, client.protocol.queue.next.maxItems), waitMs: QUEUE_TRIGGER_WAIT_MS, lockSeconds, watcher, limit };
  const stop = new AbortController();
  const { random = Math.random } = deps;
  const log = (message: string, meta: Record<string, unknown>) => ctx.logger?.warn?.(`RPA Queue Trigger: ${message}`, { queue, workflowId: ctx.getWorkflow().id, node: node.name, ...meta });

  /** Claims (or peeks) until the trigger stops, or a refusal that waiting does not fix stops it with its sentence. */
  const loop = async (): Promise<void> => {
    let attempt = 0;
    while (!stop.signal.aborted) {
      const now = await policyRefusal(read, data, client.endpoint);
      if (stop.signal.aborted) return;
      if (now) {
        log('stopped by the instance policy', { code: now.startsWith(POLICY_INVALID) ? POLICY_INVALID : 'policy_violation' });
        await auditPolicyRefusal({ getNode: () => ctx.getNode(), getMode: () => ctx.getMode(), getExecutionId: () => ctx.getExecutionId(), getWorkflow: () => ctx.getWorkflow() }, 'rpaQueueTrigger', now);
        ctx.emitError(refuse(now));
        return;
      }
      try {
        // A test run peeks: it answers at once and claims nothing.
        const items = await claimQueueItems(client, queue, manual ? { ...claim, max: 1, peek: true } : claim, stop.signal);
        if (stop.signal.aborted) {
          // Answered as the trigger stopped: these items reach no execution. They go back to the queue (best effort,
          // beside n8n's shutdown, which closeFunction never makes wait), instead of staying in progress until their lock
          // runs out and then waiting for a person. A peeked item holds no lock and needs nothing.
          if (!manual) await giveBackQueueItems(client, items, log);
          return;
        }
        attempt = 0;
        if (manual) {
          if (items.length) {
            ctx.emit([[{ json: queueItemJson(queue, items[0], true) }]]);
            return;
          }
          await pause(QUEUE_TRIGGER_PEEK_EVERY_MS, stop.signal);
          continue;
        }
        // One execution per item. The service counts what is in progress, so nothing is counted here.
        for (const item of items) ctx.emit([[{ json: queueItemJson(queue, item) }]]);
      } catch (error) {
        if (stop.signal.aborted) return;
        const e = error instanceof QueueError ? error : undefined;
        if (!e?.transient) {
          log('stopped', { code: e?.code ?? 'error', status: e?.status ?? null });
          ctx.emitError(refuse(e ? `${e.code}: ${e.message}` : error instanceof Error ? error.message : String(error)));
          return;
        }
        // 503, 429, 5xx or no answer: the protocol's growing wait, with Retry-After as its floor.
        const wait = client.protocol.reconnectDelayMs({ action: 'retry', attempt, ...(e.retryAfterSeconds !== undefined ? { retryAfterSeconds: e.retryAfterSeconds } : {}), random: random() });
        attempt++;
        ctx.logger?.debug?.(`RPA Queue Trigger: waiting ${wait} ms before the next claim`, { queue, code: e.code, status: e.status ?? null });
        await (deps.sleep ?? ((ms: number) => pause(ms, stop.signal)))(wait);
      }
    }
  };

  const closeFunction = async () => {
    // Ends the open claim and any wait at once, and returns at once. A claim whose answer was already read when this
    // came gives its items back from the loop (giveBackQueueItems), which nothing here waits for. A claim cut off before
    // its answer was read cannot: its items are unknown here, and go to review when their lock runs out.
    stop.abort();
  };
  if (manual) return { closeFunction, manualTriggerFunction: async () => void loop() };
  void loop();
  return { closeFunction };
}

export class RpaQueueTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'RPA Queue Trigger',
    name: 'rpaQueueTrigger',
    icon: { light: 'file:rpa.svg', dark: 'file:rpa.svg' },
    group: ['trigger'],
    // Version 1.1 claims from RPA Queue (TRIGGER_VERSIONS); a stored version 1 node keeps RPA Control. Literal, as the
    // credentials below: the lint rules read literals.
    version: [1, 1.1],
    subtitle: '={{ $parameter["queue"] }}',
    // One text for every version (n8n has one per node type): a new node is version 1.1, which works an RPA Queue work queue.
    description: 'Starts the workflow for each item of an RPA Queue work queue',
    eventTriggerDescription: 'Waiting for an item in the queue',
    defaults: { name: 'RPA Queue Trigger' },
    inputs: [],
    outputs: [NodeConnectionTypes.Main],
    // One slot per version, never two: version 1 (as saved on 0.3.0) RPA Control, version 1.1 RPA Queue. n8n's type for a
    // credential's '@version' takes exact versions only (no condition), so a later version is added to both lists here;
    // RPA Control is narrowed by `hide`, so a node saved without a version still shows and reads it.
    credentials: [
      { name: 'rpaControlApi', displayName: 'RPA Control', required: true, testedBy: 'rpaControlTest', displayOptions: { hide: { '@version': [1.1] } } },
      { name: 'rpaQueueApi', displayName: 'RPA Queue', required: true, testedBy: 'rpaQueueTest', displayOptions: { show: { '@version': [1.1] } } },
    ],
    properties: [
      { displayName: COMPLETE_EVERY_ITEM, name: 'completeEveryItem', type: 'notice', default: '' },
      {
        displayName: 'Queue',
        name: 'queue',
        type: 'string',
        default: '',
        required: true,
        noDataExpression: true,
        placeholder: 'invoices',
        description: "The work queue's name in RPA Control. The RPA Control credential's client key must name it.",
        builderHint: { propertyHint: COMPLETE_EVERY_ITEM },
        displayOptions: { show: { '@version': [{ _cnd: { lt: 1.1 } }] } },
      },
      {
        displayName: 'Queue',
        name: 'queue',
        type: 'string',
        default: '',
        required: true,
        noDataExpression: true,
        placeholder: 'invoices',
        description: "The work queue's name in RPA Queue. The RPA Queue credential's client key must name it.",
        builderHint: { propertyHint: COMPLETE_EVERY_ITEM },
        displayOptions: { show: { '@version': [{ _cnd: { gte: 1.1 } }] } },
      },
      {
        displayName: 'Items at Once',
        name: 'itemsAtOnce',
        type: 'number',
        default: 1,
        typeOptions: { minValue: 1, maxValue: 100, numberPrecision: 0 },
        description:
          'How many items of this queue this workflow works at the same time, 1 to 100: an item counts until Complete Queue Item records it, or its lock runs out. Often the number of machines its bot may use.',
      },
      {
        displayName: 'Lock Time (Seconds)',
        name: 'lockSeconds',
        type: 'number',
        default: DEFAULT_LOCK_SECONDS,
        typeOptions: { minValue: 30, maxValue: 3600, numberPrecision: 0 },
        hint: 'At most the lock limit of the queue is granted (3,600 seconds); lockSeconds on the item says how much',
        description:
          'How long each item stays locked for its execution: long enough for the bot to wait for a machine and run. When it runs out before the item is completed, the item goes to review. Extend Queue Item Lock gives a longer run more time.',
      },
    ],
  };

  methods = {
    credentialTest: {
      async rpaControlTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return await rpaControlTestResult(credential.data ?? {}, await loadControlProtocol());
      },
      async rpaQueueTest(this: ICredentialTestFunctions, credential: ICredentialsDecrypted): Promise<INodeCredentialTestResult> {
        return await rpaQueueTestResult(credential.data ?? {}, await loadControlProtocol());
      },
    },
  };

  async trigger(this: ITriggerFunctions): Promise<ITriggerResponse> {
    return await startQueueTrigger(this);
  }
}
