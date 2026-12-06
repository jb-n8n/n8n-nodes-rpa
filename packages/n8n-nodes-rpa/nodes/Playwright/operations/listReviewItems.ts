import type { INodeExecutionData } from 'n8n-workflow';
import { listRpaControlReviewItems, RPA_QUEUE } from '../control.js';
import { ConfigError } from '../config.js';
import type { NodeContext } from '../context.js';
import { configErrorItem } from '../output.js';
import { configNodeError } from '../errors.js';
import { credentialId, errorMessage } from './common.js';
import { queueClient } from './queues.js';

export const LIST_REVIEW_NEEDS_CREDENTIAL = 'This operation reads RPA Queue: attach an RPA Queue credential.';

/**
 * List Review Items: one item per work queue item in review, where a person decides it, of the queues the credential's
 * client key names (the service scopes the list by the key; the node filters nothing and holds no admin key): queue,
 * id, reference, attempt, deferrals, reason (submitted, deferred or lock_expired), since, and total (how many are in
 * review in those queues, listed or not: the list holds the oldest, at most 100). Never a payload, a result or an error
 * text. It asks once, whatever the number of input items; none in review gives no item. The credential is RPA Queue's, as
 * the work queue operations read it, and its address must be one the instance policy allows (services.queue).
 */
export async function executeListReviewItems(ctx: NodeContext): Promise<INodeExecutionData[][]> {
  try {
    if (credentialId(ctx, RPA_QUEUE.credential) === undefined) throw new ConfigError(LIST_REVIEW_NEEDS_CREDENTIAL);
    const { endpoint, protocol } = await queueClient(ctx);
    const listed = await listRpaControlReviewItems(endpoint, protocol);
    if (!listed.ok) throw new ConfigError(listed.message);
    const paired = ctx.getInputData().map((_, item) => ({ item }));
    return [listed.items.map((r) => ({ json: { ...r }, pairedItem: paired.length ? paired : [{ item: 0 }] }))];
  } catch (error) {
    const message = errorMessage(error);
    const thrown = configNodeError(ctx.getNode(), message, 0);
    if (!ctx.continueOnFail()) throw thrown;
    return [[{ ...configErrorItem(message, null, [{ item: 0 }]) }]];
  }
}
