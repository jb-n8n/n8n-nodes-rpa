import { Expression, ExpressionError, NodeHelpers, Workflow, createRunExecutionData, type ICredentialDataDecryptedObject, type INodeExecutionData } from 'n8n-workflow';
import { PlaywrightSiteLoginApi } from '../credentials/PlaywrightSiteLoginApi.credentials.js';

// A port of how n8n 2.45.7 hands a node its credential (n8n/dist/credentials-helper.js, applyDefaultsAndOverwrites) and
// of its `$secrets` (n8n-core: get-secrets-proxy.js and ExternalSecretsProxy), over this repository's n8n-workflow, so
// that the expressions are evaluated by n8n's own engines with a real `$json`. n8n itself is not a dependency. The dev
// n8n-workflow is 2.44.2, one minor version behind the supported floor (2.45): the expression engines are the same code.

export type Store = Record<string, Record<string, unknown>>;
export const ENGINES = ['legacy', 'vm', 'quickjs'] as const;
export type EngineName = (typeof ENGINES)[number];

/** Selects n8n's expression engine for the calls that follow (the engines are process-wide). */
export async function useEngine(engine: EngineName): Promise<void> {
  const init = (Expression as unknown as { initExpressionEngine(o: object): Promise<void> }).initExpressionEngine;
  await init.call(Expression, { engine, bridgeTimeout: 5000, bridgeMemoryLimit: 128, poolSize: 1, maxCodeCacheSize: 100 });
}

/**
 * n8n-core's `$secrets`: an unknown store, a store the credential's project may not use (`accessible`), or an unknown
 * secret is an ExpressionError("Could not load secrets") with n8n's two descriptions; never undefined. A store that is
 * undefined stands for a manager that is not set up (no licence): every store is then unknown.
 */
export function secretsProxy(store: Store | undefined, accessible?: string[]): unknown {
  const fail = (description: string) => new ExpressionError('Could not load secrets', { description });
  return new Proxy({}, {
    get(_target, provider) {
      if (typeof provider !== 'string') return {};
      if ((accessible && !accessible.includes(provider)) || !store || !(provider in store)) {
        throw fail('The credential in use pulls secrets from an external store that is not reachable');
      }
      const secrets = store[provider];
      return new Proxy({}, {
        get(_inner, name) {
          if (typeof name !== 'string') return undefined;
          if (!(name in secrets)) throw fail('The credential in use tries to use secret from an external store that could not be found');
          return secrets[name];
        },
        set: () => false,
      });
    },
    set: () => false,
  });
}

const properties = new PlaywrightSiteLoginApi().properties;
const node = { id: 'n1', name: 'RPA', type: 'n8n-nodes-rpa.playwright', typeVersion: 1, position: [0, 0], parameters: {} } as never;
const nodeTypes = { getByName: () => ({ description: { properties: [] } }), getByNameAndVersion: () => ({ description: { properties: [] } }), getKnownTypes: () => ({}) } as never;
const withDefaults = (stored: ICredentialDataDecryptedObject): ICredentialDataDecryptedObject =>
  (NodeHelpers.getNodeParameters(properties, stored as never, true, false, null, null) ?? {}) as ICredentialDataDecryptedObject;

/**
 * What ctx.getCredentials gives a node reading the credential for `items[itemIndex]` (NodeExecutionContext._getCredentials
 * with expressionResolveValues): the real `$json` and `$secrets`. A failure gets " [Error resolving credentials]" appended
 * to its message, as n8n does.
 */
export async function resolveForNode(
  stored: ICredentialDataDecryptedObject, store: Store | undefined, items: INodeExecutionData[] = [{ json: {} }], itemIndex = 0, accessible?: string[],
): Promise<ICredentialDataDecryptedObject> {
  const workflow = new Workflow({ nodes: [node], connections: {}, active: false, nodeTypes });
  const expression = workflow.expression as unknown as { acquireIsolate?: () => Promise<void>; releaseIsolate?: () => Promise<void> };
  await expression.acquireIsolate?.();
  try {
    return workflow.expression.getParameterValue(
      withDefaults(stored) as never, createRunExecutionData(), 0, itemIndex, 'RPA', items, 'trigger', { $secrets: secretsProxy(store, accessible) } as never,
      { node, data: { main: [items] }, source: null } as never,
    ) as ICredentialDataDecryptedObject;
  } catch (error) {
    if (error instanceof Error) error.message += ' [Error resolving credentials]';
    throw error;
  } finally {
    await expression.releaseIsolate?.();
  }
}

/**
 * What the credential's Test connection receives (CredentialsTester.prepareCredentialsForTest: no item, mode internal, and
 * no restriction of the project's stores): one pass, then field by field, rethrowing the first error as it was, without the
 * suffix above.
 */
export async function resolveForTest(stored: ICredentialDataDecryptedObject, store: Store | undefined): Promise<ICredentialDataDecryptedObject> {
  const workflow = new Workflow({ nodes: [node], connections: {}, active: false, nodeTypes });
  const expression = workflow.expression as unknown as { acquireIsolate?: () => Promise<void>; releaseIsolate?: () => Promise<void> };
  const keys = { $secrets: secretsProxy(store) } as never;
  const data = withDefaults(stored);
  await expression.acquireIsolate?.();
  try {
    try {
      return workflow.expression.getComplexParameterValue(node, data as never, 'internal', keys, undefined, undefined, {}) as ICredentialDataDecryptedObject;
    } catch (original) {
      const resolved: ICredentialDataDecryptedObject = {};
      for (const [name, value] of Object.entries(data)) {
        try {
          const one = workflow.expression.getComplexParameterValue(node, { [name]: value } as never, 'internal', keys, undefined, undefined, {}) as ICredentialDataDecryptedObject;
          if (Object.prototype.hasOwnProperty.call(one, name)) resolved[name] = one[name];
        } catch {
          throw original;
        }
      }
      return resolved;
    }
  } finally {
    await expression.releaseIsolate?.();
  }
}
