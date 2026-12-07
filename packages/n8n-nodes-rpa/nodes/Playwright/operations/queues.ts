import { NodeOperationError, type IDataObject, type INodeExecutionData } from 'n8n-workflow';
import { ConfigError } from '../config.js';
import type { NodeContext } from '../context.js';
import { attempt, loadControlProtocol, RPA_QUEUE, rpaControlConfig } from '../control.js';
import { DEFAULT_LOCK_SECONDS, type QueueOperation } from '../description/queues.js';
import { configNodeError, errorJson } from '../errors.js';
import { configErrorItem } from '../output.js';
import { allowedControl } from '../policy-gate.js';
import {
  addQueueItems, checkQueueAddItem, claimQueueItems, completeQueueItem, deferQueueItem, extendQueueItem, getQueueItem, lockLostQueueGuidance, QUEUE_NODE_CODES,
  QueueError, queueItemJson, watcherOf, type QueueAddItem, type QueueClient, type QueueComplete, type QueueItemLookup,
} from '../queue-client.js';
import { asBoolean, asNumber, asString, credentialId, errorMessage, isObject } from './common.js';

// The work queue operations of the RPA node (Add Queue Items, Get Next Queue Item, Complete Queue Item, Get Queue Item,
// Extend Queue Item Lock, Defer Queue Item): RPA Queue's work queue API with the RPA Queue credential, after the instance
// policy allowed its address (services.queue). Nothing of a payload, a result or an error text is logged; a failure
// names the queue, the item's id and the service's code.

export const QUEUES_NEED_CREDENTIAL = 'Work queues live in RPA Queue: attach an RPA Queue credential.';
/** Complete, Extend or Defer of an item without a lock token: a test run's item, or a field mapped from the wrong place. */
export const NO_LOCK_TOKEN =
  "This item has no lock token, so it cannot be completed, extended or deferred: a test run of the RPA Queue Trigger only shows the next item and claims nothing. Publish the workflow to claim items, or map Lock Token from the item's lockToken.";
export const NO_ITEM_ID = "Item ID is empty: map it from the claimed item's id (the RPA Queue Trigger's or Get Next Queue Item's).";
export const NO_QUEUE = 'Queue is empty: give the name of the work queue in RPA Queue.';
/** Get Queue Item by id with no id: it usually follows Add Queue Items or a webhook, so nothing is mapped by default. */
export const NO_LOOKUP_ITEM_ID = "Item ID is empty: map the id RPA Queue gave the item, such as Add Queue Items' id.";
/** Get Queue Item by reference with no reference. */
export const NO_LOOKUP_REFERENCE = 'Reference is empty: give the reference the item was added with.';
/** What to do when the outcome of a request is not known. */
export const OUTCOME_UNKNOWN_QUEUE_GUIDANCE =
  "Do not run this item's work again from this execution: check the item in RPA Queue. An item whose outcome was not recorded goes to review when its lock runs out, and a person decides it.";

const guidanceOf = (code: string): string =>
  code === 'lock_lost' ? lockLostQueueGuidance(RPA_QUEUE) : code === QUEUE_NODE_CODES.outcomeUnknown ? OUTCOME_UNKNOWN_QUEUE_GUIDANCE : '';

/**
 * The RPA Queue credential as a queue client, after the instance policy allowed its address (before anything connects).
 * The same for every operation of the work queues and for List Review Items. No other credential is ever read here.
 */
export async function queueClient(ctx: NodeContext): Promise<QueueClient> {
  if (credentialId(ctx, RPA_QUEUE.credential) === undefined) throw new ConfigError(QUEUES_NEED_CREDENTIAL);
  const data = await ctx.getCredentials(RPA_QUEUE.credential, 0);
  const protocol = await loadControlProtocol();
  const endpoint = rpaControlConfig(data, protocol, RPA_QUEUE);
  await allowedControl(ctx, data, endpoint);
  return { endpoint, protocol };
}

/** What an item that failed gives: the error that stops the execution, and the error item Continue On Fail outputs. */
function failureOf(ctx: NodeContext, error: unknown, i: number, about: { queue?: string; itemId?: string }): { error: NodeOperationError; item: INodeExecutionData } {
  if (error instanceof QueueError) {
    const message = error.message;
    const guidance = guidanceOf(error.code);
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

/**
 * Item ID and Lock Token of a claimed item, or a ConfigError that says what is missing. Also read by Run Steps with Keep
 * Queue Item Locked on (operations/runSteps.ts).
 */
export function heldItem(ctx: NodeContext, i: number): { id: string; lockToken: string } {
  const id = text(ctx, 'queueItemId', i);
  if (!id) throw new ConfigError(NO_ITEM_ID);
  const lockToken = text(ctx, 'lockToken', i);
  if (!lockToken || lockToken === 'null' || lockToken === 'undefined') throw new ConfigError(NO_LOCK_TOKEN);
  return { id, lockToken };
}

/**
 * Add Queue Items: one queue item per input item, sent in adds of up to 100 items (and 16 MiB) per queue, each one
 * transaction in the service. An item whose reference the queue holds already comes out with `added: false` and the id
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
      if (!queue) throw new ConfigError(NO_QUEUE);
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
  if (!queue) throw new ConfigError(NO_QUEUE);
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

/**
 * Get Queue Item: one item as RPA Queue has it now, by its id or by its reference in a queue, out as RPA Queue answered
 * it (paired with its input item). Its payload only with Include Payload. What RPA Queue would refuse is refused here,
 * before anything is sent. No field of the answer is logged.
 */
async function getItem(ctx: NodeContext, c: QueueClient, i: number, about: { queue?: string; itemId?: string }): Promise<INodeExecutionData[]> {
  const findBy = text(ctx, 'findBy', i) || 'reference';
  let by: QueueItemLookup;
  if (findBy === 'reference') {
    const queue = text(ctx, 'queue', i);
    about.queue = queue;
    if (!queue) throw new ConfigError(NO_QUEUE);
    const reference = text(ctx, 'reference', i);
    if (!reference) throw new ConfigError(NO_LOOKUP_REFERENCE);
    by = { queue, reference };
  } else if (findBy === 'id') {
    const id = text(ctx, 'itemId', i);
    if (!id) throw new ConfigError(NO_LOOKUP_ITEM_ID);
    about.itemId = id;
    by = { id };
  } else {
    throw new ConfigError('Find By must be Item ID or Reference.');
  }
  const options = ctx.getNodeParameter('queueOptions', i, {}) as IDataObject;
  const record = await getQueueItem(c, by, { payload: asBoolean(options.includePayload, false) });
  return [{ json: { ...record } as IDataObject, pairedItem: [{ item: i }] }];
}

/** One input item of Get Next, Complete, Get, Extend or Defer. */
async function oneItem(ctx: NodeContext, c: QueueClient, operation: QueueOperation, i: number, about: { queue?: string; itemId?: string }): Promise<INodeExecutionData[]> {
  if (operation === 'getNextQueueItem') return await getNext(ctx, c, i);
  if (operation === 'getQueueItem') return await getItem(ctx, c, i, about);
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
  return { ...(await deferQueueItem(c, id, lockToken, until, limit > 0 ? limit : undefined)) };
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
