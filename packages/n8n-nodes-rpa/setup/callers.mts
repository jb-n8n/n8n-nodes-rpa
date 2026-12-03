// Who calls RPA: Approved steps, and who may: its settings' "This workflow can be called by" (callerPolicy) and, for
// "workflows in a list", the ids in that list (callerIds, comma-separated, as n8n's editor writes it). As n8n 2.45 checks
// a call (its SubworkflowPolicyChecker): "any workflow" lets every workflow in; "workflows in the same project" (also
// when the setting is not there: n8n's default) the workflows of its own project; "workflows in a list" only the
// workflows on the list, those of its own project too. Shared by `setup --profile enterprise`, which puts the callers
// it installs in another project on the list, and `check layout`, which finds callers that may not call it and, with
// --fix, puts them on the list. Nothing here ever chooses "any workflow" or takes an id off the list.
import { SHIPPED_WORKFLOWS, stampOf } from '../nodes/Playwright/shipped-workflows.js';

export const LIST = 'workflowsFromAList';
export const ANY = 'any';
const EXECUTE_WORKFLOW = 'n8n-nodes-base.executeWorkflow';

type Json = Record<string, any>;

/** Whether a workflow is RPA: Approved steps: by its stamp, else (a copy without one) by its name. */
export const isReader = (w: Json): boolean => {
  const stamp = stampOf(w ?? {});
  return stamp ? stamp.id === SHIPPED_WORKFLOWS.approvedSteps.id : w?.name === SHIPPED_WORKFLOWS.approvedSteps.name;
};

/** The ids on its list of callers: only when the setting is "workflows in a list". */
export function callerIdsOf(settings: unknown): string[] {
  const s = (settings && typeof settings === 'object' ? settings : {}) as Json;
  if (s.callerPolicy !== LIST || typeof s.callerIds !== 'string') return [];
  return [...new Set(s.callerIds.split(',').map((x: string) => x.trim()).filter(Boolean))];
}

/** Whether the workflow `id` (of the same project or not) may call a workflow with these settings. */
export function mayCall(settings: unknown, id: string, sameProject: boolean): boolean {
  const policy = (settings as Json)?.callerPolicy ?? 'workflowsFromSameOwner';
  if (policy === ANY) return true;
  if (policy === LIST) return callerIdsOf(settings).includes(id);
  return policy === 'workflowsFromSameOwner' && sameProject;
}

/**
 * The settings with `add` on the list of callers: "workflows in a list", every id it had kept, the new ones after them.
 * Undefined when they allow any workflow (a person chose that: it is not narrowed here) or nothing is missing.
 */
export function withCallers(settings: unknown, add: string[]): Record<string, unknown> | undefined {
  const s = (settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {}) as Json;
  if (s.callerPolicy === ANY) return undefined;
  const had = callerIdsOf(s);
  const ids = [...had, ...add.filter((id) => !had.includes(id))];
  if (s.callerPolicy === LIST && ids.length === had.length) return undefined;
  return { ...s, callerPolicy: LIST, callerIds: ids.join(',') };
}

/** The workflow ids an Execute Workflow node of `w` (turned on, from n8n's database, picked not by an expression) calls. */
export function calledIds(w: Json): string[] {
  const nodes: Json[] = Array.isArray(w?.nodes) ? w.nodes : [];
  const ids = nodes.filter((n) => n?.type === EXECUTE_WORKFLOW && n.disabled !== true && (n.parameters?.source ?? 'database') === 'database').map((n) => {
    const v = n.parameters?.workflowId;
    const id = typeof v === 'string' ? v : v?.__rl === true || typeof v?.value === 'string' ? v.value : undefined;
    return typeof id === 'string' && id.trim() && !id.startsWith('=') ? id.trim() : undefined;
  });
  return [...new Set(ids.filter((x): x is string => x !== undefined))];
}
