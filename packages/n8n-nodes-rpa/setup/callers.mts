// Who calls RPA: Approved steps, and who may: its settings' "This workflow can be called by" (callerPolicy) and, for
// "workflows in a list", the ids in that list (callerIds, comma-separated, as n8n's editor writes it). As n8n 2.45 checks
// a call (its SubworkflowPolicyChecker): "any workflow" lets every workflow in; "workflows in the same project" the
// workflows of its own project; "workflows in a list" only the workflows on the list, those of its own project too.
// Without a setting, the instance's default (N8N_WORKFLOW_CALLER_POLICY_DEFAULT_OPTION) decides, which n8n's API does not
// show: then nothing here judges or writes. Shared by `setup --profile enterprise`, which puts the callers
// it installs in another project on the list, and `check layout`, which finds callers that may not call it and, with
// --fix, puts them on the list. A caller is a workflow with an Execute Workflow node that picks it, or with a Run Steps
// node that picks it in Approved Steps Workflow (Steps From → An Approved Bot): calledIds. Nothing here ever chooses
// "any workflow" or takes an id off the list.
import { RPA_NODE_TYPE } from '../nodes/Playwright/node-type.js';
import { SHIPPED_WORKFLOWS, stampOf } from '../nodes/Playwright/shipped-workflows.js';
import { ownerProject } from './ownership.mjs';

export const LIST = 'workflowsFromAList';
export const ANY = 'any';
const EXECUTE_WORKFLOW = 'n8n-nodes-base.executeWorkflow';
/**
 * Run Steps' Steps From value that makes the node call its Approved Steps Workflow, and that field's name, as
 * operations/approvedBot.ts names them (FROM_APPROVED_BOT, APPROVED_STEPS_WORKFLOW): written here so that the setup
 * command does not load the node's operations. test/cli-check-layout.test.ts pins them to the node's.
 */
export const FROM_APPROVED_BOT = 'approved';
export const APPROVED_STEPS_WORKFLOW = 'approvedStepsWorkflow';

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

/** Whether the settings name who may call the workflow: without, this n8n's default decides, which its API does not show. */
export const hasPolicy = (settings: unknown): boolean => typeof (settings as Json)?.callerPolicy === 'string' && (settings as Json).callerPolicy !== '';

/**
 * Whether the workflow `id` (of the same project or not) may call a workflow with these settings; undefined when the
 * settings do not say (n8n's default, N8N_WORKFLOW_CALLER_POLICY_DEFAULT_OPTION, decides).
 */
export function mayCall(settings: unknown, id: string, sameProject: boolean): boolean | undefined {
  if (!hasPolicy(settings)) return undefined;
  const policy = (settings as Json).callerPolicy;
  if (policy === ANY) return true;
  if (policy === LIST) return callerIdsOf(settings).includes(id);
  return policy === 'workflowsFromSameOwner' && sameProject;
}

/** A workflow that calls the reader: its id, and whether it is of the reader's own project. */
export interface Caller { id: string; sameProject: boolean }

/**
 * The one rule for putting callers on the list (setup --profile enterprise and check layout --fix): the workflows in
 * `letIn`, and, when the setting becomes "workflows in a list", every workflow in `callers` (those that call the reader
 * now) that it let in before, so that none of them is shut out. That grants nothing new. Returns the ids to add (none on
 * the list already), in that order; none when the settings allow any workflow or do not say who may call.
 */
export function idsToAdd(settings: unknown, callers: Caller[], letIn: string[]): string[] {
  if (!hasPolicy(settings) || (settings as Json).callerPolicy === ANY) return [];
  const had = callerIdsOf(settings);
  const kept = (settings as Json).callerPolicy === LIST ? [] : callers.filter((c) => mayCall(settings, c.id, c.sameProject) === true).map((c) => c.id);
  return [...new Set([...letIn, ...kept])].filter((id) => !had.includes(id));
}

/**
 * The settings with `add` on the list of callers: "workflows in a list", every id it had kept, the new ones after them.
 * Undefined when they allow any workflow (a person chose that: it is not narrowed here), do not say who may call, or
 * nothing is missing.
 */
export function withCallers(settings: unknown, add: string[]): Record<string, unknown> | undefined {
  const s = (settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {}) as Json;
  if (!hasPolicy(s) || s.callerPolicy === ANY) return undefined;
  const had = callerIdsOf(s);
  const ids = [...had, ...add.filter((id) => !had.includes(id))];
  if (s.callerPolicy === LIST && ids.length === had.length) return undefined;
  return { ...s, callerPolicy: LIST, callerIds: ids.join(',') };
}

/** The workflows of `workflows` (not archived) that call `reader`, each with whether it is of the reader's project. */
export function callersOf(reader: Json, workflows: Json[]): Caller[] {
  const at = ownerProject(reader, 'workflow');
  return workflows.filter((w) => w?.isArchived !== true && String(w.id) !== String(reader.id) && calledIds(w).includes(String(reader.id)))
    .map((w) => ({ id: String(w.id), sameProject: at !== undefined && ownerProject(w, 'workflow') === at }));
}

/** The workflow id a workflow picker holds (a plain id, or the picker's { __rl, value }), not an expression; else undefined. */
function pickedId(v: any): string | undefined {
  const id = typeof v === 'string' ? v : v?.__rl === true || typeof v?.value === 'string' ? v.value : undefined;
  return typeof id === 'string' && id.trim() && !id.startsWith('=') ? id.trim() : undefined;
}

/**
 * The workflow ids the nodes of `w` (turned on) call: an Execute Workflow node's workflow from n8n's database, and the
 * Approved Steps Workflow of a Run Steps node with Steps From → An Approved Bot, which the node calls itself as an
 * Execute Workflow node does (operations/approvedBot.ts; it takes that field and Steps From only as literals). Never a
 * workflow picked by an expression.
 */
export function calledIds(w: Json): string[] {
  const nodes: Json[] = Array.isArray(w?.nodes) ? w.nodes : [];
  const ids = nodes.filter((n) => n && n.disabled !== true).map((n) => {
    if (n.type === EXECUTE_WORKFLOW) return (n.parameters?.source ?? 'database') === 'database' ? pickedId(n.parameters?.workflowId) : undefined;
    if (n.type !== RPA_NODE_TYPE || n.parameters?.operation !== 'runSteps' || n.parameters?.stepsFrom !== FROM_APPROVED_BOT) return undefined;
    const id = pickedId(n.parameters?.[APPROVED_STEPS_WORKFLOW]);
    return id !== undefined && !id.includes('{{') ? id : undefined;
  });
  return [...new Set(ids.filter((x): x is string => x !== undefined))];
}
