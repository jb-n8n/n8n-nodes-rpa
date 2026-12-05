import { NodeOperationError, type IDataObject, type INodeExecutionData } from 'n8n-workflow';
import type { BrowserEndpoint } from 'n8n-rpa-engine';
import { browserConfig, CREDENTIALS, type CredentialData } from './config.js';
import { controlAddress, RPA_QUEUE, serviceOf, type RpaControlEndpoint } from './control.js';
import type { NodeContext } from './context.js';
import { nodeOutputs } from './description/io.js';
import { errorJson } from './errors.js';
import {
  checkBrowserEndpoint, checkControlAddress, checkDirectRunner, checkQueueAddress, POLICY_INVALID, PolicyInvalidError, readInstancePolicy, REQUIRE_POLICY_FIELD, requirePolicy, withPolicyHash,
  type PolicyState,
} from './policy.js';

export { REQUIRE_POLICY_FIELD };

/**
 * The instance policy (policy.ts) in a node run: read once per node execution, before its first item, and the same for
 * every item and every check of that run.
 */
const isObject = (v: unknown): v is IDataObject => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A raw (unresolved) top-level parameter, as operations/common.ts rawParameter reads it (not imported: common.ts imports this file). */
const rawParameter = (ctx: NodeContext, name: string): unknown => ctx.getNode().parameters[name];

const READS = new WeakMap<object, Promise<PolicyState>>();

/** The policy of this node execution, read on first use. */
export function executionPolicy(ctx: object): Promise<PolicyState> {
  let read = READS.get(ctx);
  if (!read) {
    read = readInstancePolicy();
    READS.set(ctx, read);
  }
  return read;
}

/** What to do about policy_invalid: the error's description in n8n and `details.guidance` on its item. */
export const POLICY_INVALID_GUIDANCE =
  "The n8n instance's RPA policy file is set but cannot be used, so no RPA operation runs. The message says what is wrong; the administrator of the n8n instance fixes the file (docs/reference/instance-policy.md).";

/**
 * Runs an operation under the instance policy. A policy that is set but not valid stops the node before any item: the
 * execution fails with `policy_invalid: …`, or under continue-on-fail every input item gets a policy_invalid error item.
 * With a valid policy, Run Steps' Data items carry `policyHash`, and every error item carries `details.policyHash`.
 */
export async function underInstancePolicy(ctx: NodeContext, run: () => Promise<INodeExecutionData[][]>): Promise<INodeExecutionData[][]> {
  const policy = await executionPolicy(ctx);
  if (policy.state === 'invalid') return policyInvalidOutput(ctx, policy);
  const out = await run();
  if (policy.state === 'valid') stampPolicyHash(out, policy.hash, rawParameter(ctx, 'operation') === 'runSteps');
  return out;
}

function policyInvalidOutput(ctx: NodeContext, policy: Extract<PolicyState, { state: 'invalid' }>): INodeExecutionData[][] {
  const message = `${POLICY_INVALID}: ${policy.reason}`;
  if (!ctx.continueOnFail()) {
    const error = new NodeOperationError(ctx.getNode(), message, { description: POLICY_INVALID_GUIDANCE });
    error.message = message;
    Object.assign(error.context, { code: POLICY_INVALID });
    throw error;
  }
  const details: IDataObject = {
    code: POLICY_INVALID, name: null, version: null, hash: '', lane: null, log: [], submitted: false, guidance: POLICY_INVALID_GUIDANCE,
    ...(policy.hash ? { policyHash: policy.hash } : {}),
  };
  const items = ctx.getInputData().map((_, item) => ({ json: errorJson(message, policy.reason, { ...details }), pairedItem: [{ item }] }));
  const outputs = nodeOutputs(rawParameter(ctx, 'operation'), rawParameter(ctx, 'aiRepair')).length;
  return [items, ...Array.from({ length: outputs - 1 }, () => [])];
}

/** An error item as errorJson makes it: `error` beside nothing but `message` and `details`. */
const isErrorItem = (json: IDataObject): boolean =>
  typeof json.error === 'string' && isObject(json.details) && Object.keys(json).every((k) => k === 'error' || k === 'message' || k === 'details');

/**
 * Error items get `details.policyHash` (n8n routes an error item only while it has nothing but error, message and
 * details). Run Steps' Data items get `policyHash`; other success items are left as they are, since they are rows,
 * pages or Data Table records a workflow passes on.
 */
function stampPolicyHash(out: INodeExecutionData[][], hash: string, runSteps: boolean): void {
  out.forEach((items, output) => {
    for (const item of items) {
      if (isErrorItem(item.json)) (item.json.details as IDataObject).policyHash = hash;
      else if (runSteps && output === 0) item.json.policyHash = hash;
    }
  });
}

/**
 * The RPA Browser credential's endpoint, after the policy's services.browser allowed it (InstancePolicyError when not,
 * before anything connects), with the policy hash of a valid policy (`policyHash`): the engine sends it to a Browser
 * Server as X-RPA-Policy-Hash, so a browser service that requires a policy (BROWSER_GATE_REQUIRE_POLICY) takes the
 * session. An endpoint the credential cannot describe throws its own ConfigError.
 */
export async function allowedBrowser(ctx: object, data: CredentialData): Promise<BrowserEndpoint> {
  const policy = await executionPolicy(ctx);
  const endpoint = browserConfig(data);
  checkBrowserEndpoint(policy, endpoint);
  return withPolicyHash(endpoint, policy);
}

/** The credentials that hold secrets, each with the name a refusal gives it. Both carry Require Instance Policy. */
export const SECRET_CREDENTIALS = { [CREDENTIALS.siteLogin]: 'RPA Site Login', [CREDENTIALS.secretVariables]: 'RPA Secret Variables' } as const;
export type SecretCredential = keyof typeof SECRET_CREDENTIALS;

/**
 * The only way the node reads a credential that holds secrets (RPA Site Login, RPA Secret Variables): every operation,
 * mode and lane goes through here (a test scans the node's code for any other getCredentials of these two types).
 *
 * An invalid policy refuses before n8n is asked for the credential. Otherwise n8n hands over the credential as a whole
 * (it decrypts no single field), and the switch is the only field read here: with Require Instance Policy on and no
 * valid policy, PolicyInvalidError (policy_invalid) is thrown and the data is dropped, before any value of it is used.
 * The switch counts as off only when it is false or absent (n8n fills in its default, false, for a credential saved
 * before it existed); anything else counts as on.
 */
export async function secretCredential(ctx: Pick<NodeContext, 'getCredentials'>, type: SecretCredential, i: number): Promise<CredentialData> {
  const policy = await executionPolicy(ctx);
  if (policy.state === 'invalid') throw new PolicyInvalidError(policy.reason);
  const data = await ctx.getCredentials(type, i);
  const on = data[REQUIRE_POLICY_FIELD];
  if (on !== false && on !== undefined) requirePolicy(policy, `The ${SECRET_CREDENTIALS[type]} credential has Require Instance Policy on, so it`);
  return data;
}

/** Refuses a direct desktop runner when the policy turns them off (desktop.direct: false), before its credential is read. */
export async function allowedDirectRunner(ctx: object): Promise<void> {
  checkDirectRunner(await executionPolicy(ctx));
}

/**
 * Refuses an address the policy does not list (InstancePolicyError), before anything connects: services.control for an
 * RPA Control credential, services.queue for an RPA Queue credential (the endpoint says whose it is: serviceOf).
 */
export async function allowedControl(ctx: object, data: CredentialData, endpoint: RpaControlEndpoint): Promise<void> {
  checkServiceAddress(await executionPolicy(ctx), data, endpoint);
}

/** The policy's check of the endpoint's service: checkQueueAddress for RPA Queue, checkControlAddress for RPA Control. */
export function checkServiceAddress(policy: PolicyState, data: CredentialData, endpoint: RpaControlEndpoint): void {
  const check = serviceOf(endpoint) === RPA_QUEUE ? checkQueueAddress : checkControlAddress;
  check(policy, controlAddress(data, endpoint));
}
