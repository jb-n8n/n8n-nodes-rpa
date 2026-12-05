// What the setup run's phases (run-*.mts, called in turn by setup.mts run) share: how a printed line names a project,
// credential or workflow, a workflow's node, the write of a workflow, and the form's address and whether it answers.
import { clean, type Client } from './n8n-api.mjs';
import type { Inputs } from './options.mjs';
import { formPathOf, formSettings } from './template.mjs';

/** A project, credential or workflow as a printed line names it: its name (cleaned) in quotes, then its id. */
export const nameAndId = (x: any) => `"${clean(x.name, x.id)}" (id ${clean(x.id)})`;
/** A workflow's node by name (a workflow n8n gave back with its nodes). */
export const nodeOf = (workflow: Record<string, any>, name: string) => workflow.nodes.find((n: any) => n.name === name);
/** Writes a workflow back (PUT /workflows/{id}) with this name, nodes and connections, and its settings (formSettings). */
export const putWorkflow = (client: Client, w: Record<string, any>, name: unknown, nodes: unknown, connections: unknown) => client.api('PUT', `/workflows/${encodeURIComponent(String(w.id))}`, { name, nodes, connections, settings: formSettings(w.settings) });

/**
 * The address of a workflow's form node: its Form Path (rpa-import, set here) or its webhook id, which comes from n8n,
 * at the address this command reaches n8n at (formUrl), and the address to open (shownUrl): n8n's own when its
 * environment gives it here, else formUrl. Used only when it is a plain id, never printed otherwise.
 */
export function formAddress(formNode: any, inputs: Inputs) {
  const webhookId = formPathOf(formNode) || formNode?.webhookId;
  const formUrl = typeof webhookId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(webhookId) ? `${inputs.origin}/form/${webhookId}` : undefined;
  const shownUrl = formUrl && inputs.formBase ? new URL(`form/${webhookId}`, inputs.formBase).href : formUrl;
  return { formUrl, shownUrl };
}

/**
 * Asks the form's address until it answers as a published form does without a sign-in: 401 (Basic Auth), or a redirect
 * to n8n's sign-in or authorize page (n8n's sign-in). Anything else means the address is not (yet) the form's.
 */
export async function waitForForm(url: string, basic: boolean, seconds: number): Promise<{ ready: boolean; status?: string; seconds: number }> {
  const signsIn = (r: Response | undefined) => (basic ? r?.status === 401
    : r?.status === 302 && /\/(signin|[\w-]*oauth[\w-]*\/authorize)\b/.test(r.headers.get('location') ?? ''));
  const start = Date.now();
  let probe: Response | undefined;
  for (let i = 0; i < seconds * 2; i++) {
    if (i) await new Promise((resolve) => setTimeout(resolve, 500));
    probe = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    if (signsIn(probe)) return { ready: true, seconds: Math.max(1, Math.round((Date.now() - start) / 1000)) };
  }
  return { ready: false, status: probe ? `HTTP ${probe.status}` : 'no answer', seconds };
}
