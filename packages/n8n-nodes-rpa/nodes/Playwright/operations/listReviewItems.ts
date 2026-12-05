import type { INodeExecutionData } from 'n8n-workflow';
import { loadControlProtocol, listRpaControlReviewItems, RPA_CONTROL_CREDENTIAL, rpaControlConfig } from '../control.js';
import { ConfigError } from '../config.js';
import type { NodeContext } from '../context.js';
import { configErrorItem } from '../output.js';
import { configNodeError } from '../errors.js';
import { allowedControl } from '../policy-gate.js';
import { credentialId, errorMessage } from './common.js';

export const LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL = 'This operation reads RPA Control: attach an RPA Control credential.';

/**
 * List Review Items: one item per work queue item in review, where a person decides it, of the queues the RPA Control
 * credential's client key names (RPA Control scopes the list by the key; the node filters nothing and holds no admin
 * key): queue, id, reference, attempt, deferrals (null from an RPA Control older than the count), reason (submitted,
 * deferred or lock_expired), since, and total (how many are in review in
 * those queues, listed or not: the list holds the oldest, at most 100). Never a payload, a result or an error text. It
 * asks once, whatever the number of input items; none in review gives no item. The address must be one the instance
 * policy allows (services.control), as for List Machines.
 */
export async function executeListReviewItems(ctx: NodeContext): Promise<INodeExecutionData[][]> {
  try {
    if (credentialId(ctx, RPA_CONTROL_CREDENTIAL) === undefined) throw new ConfigError(LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL);
    const data = await ctx.getCredentials(RPA_CONTROL_CREDENTIAL, 0);
    const protocol = await loadControlProtocol();
    const endpoint = rpaControlConfig(data, protocol);
    await allowedControl(ctx, data, endpoint);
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
