import type { INodeExecutionData } from 'n8n-workflow';
import { loadControlProtocol, listRpaControlMachines, RPA_CONTROL_CREDENTIAL, rpaControlConfig } from '../control.js';
import { ConfigError } from '../config.js';
import type { NodeContext } from '../context.js';
import { configErrorItem } from '../output.js';
import { configNodeError } from '../errors.js';
import { allowedControl } from '../policy-gate.js';
import { credentialId, errorMessage } from './common.js';

export const LIST_MACHINES_NEEDS_CONTROL_CREDENTIAL = 'This operation reads RPA Control: attach an RPA Control credential.';

/**
 * List Machines: one item per machine of the pools the RPA Control credential's client key may use (RPA Control scopes
 * the list by the key; the node filters nothing and holds no admin key): name, pool, status (pending, active, revoked),
 * online, busy (a run is in progress), version, lastSeen and policyHash (null where the machine sent none). It asks once,
 * whatever the number of input items. A key with no machine gives no item. The address must be one the instance policy
 * allows (services.control), as for a run through RPA Control.
 */
export async function executeListMachines(ctx: NodeContext): Promise<INodeExecutionData[][]> {
  try {
    if (credentialId(ctx, RPA_CONTROL_CREDENTIAL) === undefined) throw new ConfigError(LIST_MACHINES_NEEDS_CONTROL_CREDENTIAL);
    const data = await ctx.getCredentials(RPA_CONTROL_CREDENTIAL, 0);
    const protocol = await loadControlProtocol();
    const endpoint = rpaControlConfig(data, protocol);
    await allowedControl(ctx, data, endpoint);
    const listed = await listRpaControlMachines(endpoint, protocol);
    if (!listed.ok) throw new ConfigError(listed.message);
    const paired = ctx.getInputData().map((_, item) => ({ item }));
    return [listed.machines.map((m) => ({ json: { ...m }, pairedItem: paired.length ? paired : [{ item: 0 }] }))];
  } catch (error) {
    const message = errorMessage(error);
    const thrown = configNodeError(ctx.getNode(), message, 0);
    if (!ctx.continueOnFail()) throw thrown;
    return [[{ ...configErrorItem(message, null, [{ item: 0 }]) }]];
  }
}
