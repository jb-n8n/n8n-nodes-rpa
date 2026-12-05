import type { INodeExecutionData } from 'n8n-workflow';
import { listRpaControlReviewItems, RPA_CONTROL, type RpaService } from '../control.js';
import { ConfigError } from '../config.js';
import type { NodeContext } from '../context.js';
import { configErrorItem } from '../output.js';
import { configNodeError } from '../errors.js';
import { credentialId, errorMessage } from './common.js';
import { queueClient, queueServiceOf } from './queues.js';

export const listReviewNeedsCredential = (s: RpaService) => `This operation reads ${s.name}: attach an ${s.name} credential.`;
export const LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL = listReviewNeedsCredential(RPA_CONTROL);

/**
 * List Review Items: one item per work queue item in review, where a person decides it, of the queues the credential's
 * client key names (the service scopes the list by the key; the node filters nothing and holds no admin key): queue,
 * id, reference, attempt, deferrals (null from an RPA Control older than the count), reason (submitted, deferred or
 * lock_expired), since, and total (how many are in review in those queues, listed or not: the list holds the oldest, at
 * most 100). Never a payload, a result or an error text. It asks once, whatever the number of input items; none in
 * review gives no item. The credential is the one the work queue operations of the node's version read (RPA Queue from
 * version 2.1 on, RPA Control before: queueServiceOf), and its address must be one the instance policy allows
 * (services.queue, services.control).
 */
export async function executeListReviewItems(ctx: NodeContext): Promise<INodeExecutionData[][]> {
  try {
    const service = queueServiceOf(ctx.getNode().typeVersion);
    if (credentialId(ctx, service.credential) === undefined) throw new ConfigError(listReviewNeedsCredential(service));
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
