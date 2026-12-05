import { NodeOperationError, type IDataObject, type INodeExecutionData } from 'n8n-workflow';
import { ConfigError, QUEUE_CREDENTIAL_VERSION } from '../config.js';
import type { NodeContext } from '../context.js';
import { attempt, loadControlProtocol, RPA_CONTROL, RPA_QUEUE, rpaControlConfig, serviceOf, type RpaService } from '../control.js';
import { DEFAULT_LOCK_SECONDS, type QueueOperation } from '../description/queues.js';
import { configNodeError, errorJson } from '../errors.js';
import { configErrorItem } from '../output.js';
import { allowedControl } from '../policy-gate.js';
import {
  addQueueItems, checkQueueAddItem, claimQueueItems, completeQueueItem, deferQueueItem, extendQueueItem, lockLostQueueGuidance, QUEUE_NODE_CODES,
  QueueError, queueItemJson, watcherOf, type QueueAddItem, type QueueClient, type QueueComplete,
} from '../queue-client.js';
import { asBoolean, asNumber, asString, credentialId, errorMessage, isObject } from './common.js';

// The work queue operations of the RPA node (Add Queue Items, Get Next Queue Item, Complete Queue Item, Extend Queue
// Item Lock, Defer Queue Item): the work queue API of the service the node's version names (queueServiceOf): RPA Queue
// with the RPA Queue credential from version 2.1 on, RPA Control with the RPA Control credential before, after the
// instance policy allowed its address (services.queue, services.control). One code path for both: the same client, and
// only the texts name the service. Nothing of a payload, a result or an error text is logged; a failure names the
// queue, the item's id and the service's code.

/** The service whose credential the work queue operations and List Review Items of an RPA node of this version read. */
export const queueServiceOf = (typeVersion: number | undefined): RpaService => ((typeVersion ?? 1) >= QUEUE_CREDENTIAL_VERSION ? RPA_QUEUE : RPA_CONTROL);

export const queuesNeedCredential = (s: RpaService) => `Work queues live in ${s.name}: attach an ${s.name} credential.`;
export const QUEUES_NEED_CONTROL_CREDENTIAL = queuesNeedCredential(RPA_CONTROL);
/** Complete, Extend or Defer of an item without a lock token: a test run's item, or a field mapped from the wrong place. */
export const NO_LOCK_TOKEN =
  "This item has no lock token, so it cannot be completed, extended or deferred: a test run of the RPA Queue Trigger only shows the next item and claims nothing. Publish the workflow to claim items, or map Lock Token from the item's lockToken.";
export const NO_ITEM_ID = "Item ID is empty: map it from the claimed item's id (the RPA Queue Trigger's or Get Next Queue Item's).";
export const noQueue = (s: RpaService) => `Queue is empty: give the name of the work queue in ${s.name}.`;
export const NO_QUEUE = noQueue(RPA_CONTROL);
/**
 * A Defer with Send to Review After answered by an RPA Control older than the field: it ignores a field it does not
 * know, so it deferred the item and will defer it however often. Such an RPA Control is also older than the deferral
 * count, which its answer lacks: that is how the node knows.
 */
export const MAX_DEFERRALS_IGNORED = (id: string, s: RpaService = RPA_CONTROL) =>
  `${s.name} deferred queue item ${id} but does not know Send to Review After (Deferrals): it is older than this node, so it will defer the item however often it is refused and never send it to review. Update ${s.name} to the version of this node's package to use this field, or set the field to 0.`;
/** What to do when the outcome of a request is not known. */
export const outcomeUnknownQueueGuidance = (s: RpaService) =>
  `Do not run this item's work again from this execution: check the item in ${s.name}. An item whose outcome was not recorded goes to review when its lock runs out, and a person decides it.`;
export const OUTCOME_UNKNOWN_QUEUE_GUIDANCE = outcomeUnknownQueueGuidance(RPA_CONTROL);

const guidanceOf = (code: string, s: RpaService): string =>
  code === 'lock_lost' ? lockLostQueueGuidance(s) : code === QUEUE_NODE_CODES.outcomeUnknown ? outcomeUnknownQueueGuidance(s) : '';

/**
 * The credential the node's version names (queueServiceOf) as a queue client, after the instance policy allowed its
 * address (before anything connects). The same for every operation of the work queues and for List Review Items.
 */
export async function queueClient(ctx: NodeContext): Promise<QueueClient> {
  const service = queueServiceOf(ctx.getNode().typeVersion);
  if (credentialId(ctx, service.credential) === undefined) throw new ConfigError(queuesNeedCredential(service));
  const data = await ctx.getCredentials(service.credential, 0);
  const protocol = await loadControlProtocol();
  const endpoint = rpaControlConfig(data, protocol, service);
  await allowedControl(ctx, data, endpoint);
  return { endpoint, protocol };
}

/** What an item that failed gives: the error that stops the execution, and the error item Continue On Fail outputs. */
function failureOf(ctx: NodeContext, error: unknown, i: number, about: { queue?: string; itemId?: string }): { error: NodeOperationError; item: INodeExecutionData } {
  if (error instanceof QueueError) {
    const message = error.message;
    const guidance = guidanceOf(error.code, queueServiceOf(ctx.getNode().typeVersion));
    const full = `${error.code}: ${message}`;
    const thrown = new NodeOperationError(ctx.getNode(), full, { itemIndex: i, ...(guidance ? { description: guidance } : {}) });
    thrown.message = full;
    Object.assign(thrown.context, { code: error.code, ...about });
    const details: IDataObject = { code: error.code, message, guidance, ...(about.queue ? { queue: about.queue } : {}), ...(about.itemId ? { itemId: about.itemId } : {}) };
    return { error: thrown, item: { json: errorJson(full, message, details), pairedItem: [{ item: i }] } };
  }
  const message = errorMessage(error);
  return { error: configNodeError(ctx.getNode(), message, i), item: configErrorItem(message, null, [{ item: i }]) };
}

/** A JSON parameter as an object: a json field gives its text, an expression may give the object itself. */
function jsonObjectParam(value: unknown, label: string): Record<string, unknown> {
  let v = value;
  if (typeof v === 'string') {
    const text = v.trim() === '' ? '{}' : v;
    const read = attempt(() => ({ value: JSON.parse(text) as unknown }));
    if (read === undefined) throw new ConfigError(`${label} is not valid JSON: write a JSON object, such as { "invoice": "INV-1" }.`);
    v = read.value;
  }
  if (!isObject(v)) throw new ConfigError(`${label} must be a JSON object, such as { "invoice": "INV-1" }.`);
  return v;
}

/** A date and time parameter as RPA Control's time (RFC 3339 in UTC with milliseconds). */
function rpaTime(value: unknown, label: string): string {
  const d = value instanceof Date ? value : new Date(asString(value).trim());
  if (asString(value).trim() === '' || Number.isNaN(d.getTime())) throw new ConfigError(`${label} must be a date and time.`);
  return d.toISOString();
}

const text = (ctx: NodeContext, name: string, i: number): string => asString(ctx.getNodeParameter(name, i, '')).trim();
const wholeNumber = (ctx: NodeContext, name: string, i: number, fallback: number): number => Math.trunc(asNumber(ctx.getNodeParameter(name, i, fallback), fallback));

/** Item ID and Lock Token of a claimed item, or a ConfigError that says what is missing. */
function heldItem(ctx: NodeContext, i: number): { id: string; lockToken: string } {
  const id = text(ctx, 'queueItemId', i);
  if (!id) throw new ConfigError(NO_ITEM_ID);
  const lockToken = text(ctx, 'lockToken', i);
  if (!lockToken || lockToken === 'null' || lockToken === 'undefined') throw new ConfigError(NO_LOCK_TOKEN);
  return { id, lockToken };
}

/**
 * Add Queue Items: one queue item per input item, sent in adds of up to 100 items (and 16 MiB) per queue, each one
 * transaction in RPA Control. An item whose reference the queue holds already comes out with `added: false` and the id
 * of the item that holds it: reported, not an error. A refused add fails each of its items.
 */
async function addItems(ctx: NodeContext, c: QueueClient): Promise<INodeExecutionData[]> {
  const inputs = ctx.getInputData();
  const out: (INodeExecutionData | undefined)[] = new Array(inputs.length);
  const byQueue = new Map<string, { i: number; item: QueueAddItem }[]>();
  const fail = (error: unknown, i: number, queue?: string) => {
    const f = failureOf(ctx, error, i, queue ? { queue } : {});
    if (!ctx.continueOnFail()) throw f.error;
    out[i] = f.item;
  };
  for (let i = 0; i < inputs.length; i++) {
    let queue: string | undefined;
    try {
      queue = text(ctx, 'queue', i);
      if (!queue) throw new ConfigError(noQueue(serviceOf(c.endpoint)));
      const reference = text(ctx, 'reference', i);
      const options = ctx.getNodeParameter('queueOptions', i, {}) as IDataObject;
      const item: QueueAddItem = {
        ...(reference ? { reference } : {}),
        payload: jsonObjectParam(ctx.getNodeParameter('payload', i, '{}'), 'Payload'),
        ...(options.priority !== undefined && options.priority !== '' ? { priority: Math.trunc(asNumber(options.priority, Number.NaN)) } : {}),
        ...(options.deferUntil !== undefined && options.deferUntil !== '' ? { deferUntil: rpaTime(options.deferUntil, 'Defer Until') } : {}),
      };
      checkQueueAddItem(c, queue, item);
      // Pushed into the queue's own list: linear in the input, however many items share one queue.
      const entries = byQueue.get(queue);
      if (entries) entries.push({ i, item });
      else byQueue.set(queue, [{ i, item }]);
    } catch (error) {
      fail(error, i, queue);
    }
  }
  const { maxAddItems, maxAddBytes } = c.protocol.queue.limits;
  for (const [queue, entries] of byQueue) {
    // Adds of at most maxAddItems items and maxAddBytes of JSON, in input order.
    const batches: { i: number; item: QueueAddItem }[][] = [];
    let size = 0;
    for (const e of entries) {
      const bytes = Buffer.byteLength(JSON.stringify(e.item), 'utf8') + 1;
      const last = batches[batches.length - 1];
      if (!last || last.length >= maxAddItems || size + bytes > maxAddBytes - 64) {
        batches.push([e]);
        size = bytes;
      } else {
        last.push(e);
        size += bytes;
      }
    }
    for (const batch of batches) {
      try {
        const answer = await addQueueItems(c, queue, batch.map((b) => b.item));
        for (const a of answer.added) {
          const b = batch[a.index];
          if (b) out[b.i] = { json: { queue, id: a.id, reference: b.item.reference ?? null, added: true }, pairedItem: [{ item: b.i }] };
        }
        for (const s of answer.skipped) {
          const b = batch[s.index];
          if (b) out[b.i] = { json: { queue, id: s.id, reference: s.reference, added: false }, pairedItem: [{ item: b.i }] };
        }
      } catch (error) {
        for (const b of batch) fail(error, b.i, queue);
      }
    }
  }
  return out.filter((x): x is INodeExecutionData => x !== undefined);
}

/** Get Next Queue Item: claims up to Max Items for this node (its watcher), each one item out; an empty queue gives none. */
async function getNext(ctx: NodeContext, c: QueueClient, i: number): Promise<INodeExecutionData[]> {
  const queue = text(ctx, 'queue', i);
  if (!queue) throw new ConfigError(noQueue(serviceOf(c.endpoint)));
  const claim = {
    max: wholeNumber(ctx, 'maxItems', i, 1),
    waitMs: 0,
    lockSeconds: wholeNumber(ctx, 'lockSeconds', i, DEFAULT_LOCK_SECONDS),
    watcher: watcherOf(ctx.getWorkflow?.().id, ctx.getNode().id),
    // The most the protocol allows: this operation's own items in progress, counted by RPA Control.
    limit: c.protocol.queue.next.maxLimit,
  };
  const items = await claimQueueItems(c, queue, claim);
  return items.map((item) => ({ json: queueItemJson(queue, item), pairedItem: [{ item: i }] }));
}

/** Complete Queue Item: done, a business failure, or a system failure that a write may have gone out before. */
async function complete(ctx: NodeContext, c: QueueClient, i: number, id: string, lockToken: string): Promise<IDataObject> {
  const outcome = text(ctx, 'outcome', i) as QueueComplete['outcome'];
  if (!['done', 'business', 'system'].includes(outcome)) throw new ConfigError('Outcome must be Done, Business Failure or System Failure.');
  const result = jsonObjectParam(ctx.getNodeParameter('result', i, '{}'), 'Result');
  const body: QueueComplete = { lockToken, outcome, ...(Object.keys(result).length ? { result } : {}) };
  if (outcome !== 'done') {
    // No U+0000 (RPA Control stores none), and at most its length: the text is cut, never refused.
    const error = asString(ctx.getNodeParameter('errorText', i, '')).replace(/\u0000/g, '').slice(0, c.protocol.queue.limits.maxErrorChars);
    if (error) body.error = error;
  }
  // Fails safe: unless it is false, a system failure goes to review.
  if (outcome === 'system') body.submitted = asBoolean(ctx.getNodeParameter('submitted', i, true), true);
  return { ...(await completeQueueItem(c, id, body)) };
}

/** One input item of Get Next, Complete, Extend or Defer. */
async function oneItem(ctx: NodeContext, c: QueueClient, operation: QueueOperation, i: number, about: { itemId?: string }): Promise<INodeExecutionData[]> {
  if (operation === 'getNextQueueItem') return await getNext(ctx, c, i);
  const { id, lockToken } = heldItem(ctx, i);
  about.itemId = id;
  let state: IDataObject;
  if (operation === 'completeQueueItem') state = await complete(ctx, c, i, id, lockToken);
  else if (operation === 'extendQueueItem') state = { ...(await extendQueueItem(c, id, lockToken, wholeNumber(ctx, 'lockSeconds', i, DEFAULT_LOCK_SECONDS))) };
  else state = await defer(ctx, c, i, id, lockToken);
  return [{ json: state, pairedItem: [{ item: i }] }];
}

/**
 * Defer Queue Item: the item back until Defer Until, or, with Send to Review After (Deferrals) above 0, in review once it
 * was deferred that often (the output's status says which: deferred or review).
 */
async function defer(ctx: NodeContext, c: QueueClient, i: number, id: string, lockToken: string): Promise<IDataObject> {
  const until = rpaTime(ctx.getNodeParameter('deferUntil', i, ''), 'Defer Until');
  const raw = ctx.getNodeParameter('maxDeferrals', i, 0);
  const limit = raw === '' || raw === null || raw === undefined ? 0 : Math.trunc(asNumber(raw, Number.NaN));
  const { maxDeferrals: most } = c.protocol.queue.limits;
  if (!Number.isInteger(limit) || limit < 0 || limit > most) {
    throw new ConfigError(`Send to Review After (Deferrals) must be a whole number from 0 (never) to ${most.toLocaleString('en-US')}.`);
  }
  const state = await deferQueueItem(c, id, lockToken, until, limit > 0 ? limit : undefined);
  if (limit > 0 && state.deferrals === undefined) throw new ConfigError(MAX_DEFERRALS_IGNORED(id, serviceOf(c.endpoint)));
  return { ...state };
}

/**
 * Runs a work queue operation over the input items. A missing credential, a refused credential or an address the
 * instance policy does not allow fails every item before anything connects.
 */
export async function executeQueueOperation(ctx: NodeContext, operation: QueueOperation): Promise<INodeExecutionData[][]> {
  const inputs = ctx.getInputData();
  let c: QueueClient;
  try {
    c = await queueClient(ctx);
  } catch (error) {
    const message = errorMessage(error);
    if (!ctx.continueOnFail()) throw configNodeError(ctx.getNode(), message, 0);
    return [inputs.map((_, i) => configErrorItem(message, null, [{ item: i }]))];
  }
  if (operation === 'addQueueItems') return [await addItems(ctx, c)];
  const out: INodeExecutionData[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const about: { queue?: string; itemId?: string } = {};
    try {
      if (operation === 'getNextQueueItem') about.queue = text(ctx, 'queue', i);
      out.push(...(await oneItem(ctx, c, operation, i, about)));
    } catch (error) {
      const f = failureOf(ctx, error, i, about);
      if (!ctx.continueOnFail()) throw f.error;
      out.push(f.item);
    }
  }
  return [out];
}
