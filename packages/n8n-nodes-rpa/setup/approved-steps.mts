// RPA: Approved steps (templates/approved-steps.json): the one way the shipped workflows read approved steps. The
// setup command makes it in its project on the first run, brings it up to this version's template on every run and
// publishes it, on both ways in (n8n's public API and its command line, which share the client). Its id goes where a
// workflow calls it, as RPA: Approve by email's goes on the agent entry's Send for approval (approvedStepsValue): on the
// import form's Import steps (Options → Approved Steps Workflow, which the workflow it hands over calls) and on the
// agent entry's three reads. What a person set on it is kept: who may call it (This workflow can be called by, and the
// list of workflows), as docs/reference/security.md says to narrow it.
import { readFileSync } from 'node:fs';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import type { Client } from './n8n-api.mjs';
import { clean } from './n8n-api.mjs';
import { detail, Stop } from './io.mjs';
import { ownerProject, type Ref } from './ownership.mjs';
import { settingsWith } from './template.mjs';

export const APPROVED_STEPS_NAME = SHIPPED_WORKFLOWS.approvedSteps.name;
const TEMPLATE_URL = new URL(`../templates/${SHIPPED_WORKFLOWS.approvedSteps.file}`, import.meta.url);
export function loadApprovedStepsTemplate() {
  return JSON.parse(readFileSync(TEMPLATE_URL, 'utf8'));
}

/** The workflow picker's value for it, as the agent entry's Send for approval names RPA: Approve by email. */
export const approvedStepsValue = (ref: Ref) => ({ __rl: true, mode: 'list', value: ref.id, cachedResultName: ref.name });

/** The settings a person may set on it that a run keeps: who may call it. */
const CALLER_SETTINGS = ['callerPolicy', 'callerIds'] as const;
/** Its settings as this command writes them: the template's (not in the MCP), with who may call it as the person set it. */
export function approvedStepsSettings(old: unknown): Record<string, unknown> {
  const template = loadApprovedStepsTemplate();
  const was = old && typeof old === 'object' && !Array.isArray(old) ? (old as Record<string, unknown>) : {};
  const kept = Object.fromEntries(CALLER_SETTINGS.filter((k) => was[k] !== undefined).map((k) => [k, structuredClone(was[k])]));
  return settingsWith({ ...template.settings, ...kept }, false);
}

/** JSON with every object's keys in one order: n8n stores a node's keys in another order than the template. */
function canonical(value: unknown): string {
  const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sorted(value));
}
/** Whether a workflow is this version's template, published, with these settings (its nodes' ids and positions aside). */
function holdsTemplate(w: any, settings: unknown): boolean {
  const template = loadApprovedStepsTemplate();
  const strip = (list: any[]) => (Array.isArray(list) ? list : []).map(({ id: _id, position: _p, ...rest }) => rest);
  return w?.active === true && canonical(strip(w.nodes)) === canonical(strip(template.nodes))
    && canonical(w.connections) === canonical(template.connections) && canonical(w.settings) === canonical(settings);
}

/**
 * Makes RPA: Approved steps in the project `home`, or brings this project's own up to this version's template, and
 * publishes it. Of several of that name, the newest; one of another project is never used. Returns it, or throws Stop.
 */
export async function setupApprovedSteps(c: { client: Client; workflows: any[]; home: string | undefined; projectId: string | undefined }): Promise<{ ref: Ref; made: boolean; changed: boolean }> {
  const { client, home } = c;
  const mine = (w: any) => w?.isArchived !== true && w?.name === APPROVED_STEPS_NAME && (!home || ownerProject(w, 'workflow') === home);
  let old: any;
  for (const w of c.workflows.filter(mine).sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))) {
    const r = await client.api('GET', `/workflows/${encodeURIComponent(String(w.id))}`);
    if (r.status === 200 && r.json?.isArchived !== true && Array.isArray(r.json?.nodes)) {
      old = r.json;
      break;
    }
  }
  const template = loadApprovedStepsTemplate();
  const settings = approvedStepsSettings(old?.settings);
  if (old && holdsTemplate(old, settings)) {
    detail(`reused   workflow "${clean(old.name, old.id)}" (id ${clean(old.id)}): RPA: Approved steps, as this version's template has it`);
    return { ref: { id: String(old.id), name: String(old.name) }, made: false, changed: false };
  }
  let w: any;
  if (old) {
    const r = await client.api('PUT', `/workflows/${encodeURIComponent(String(old.id))}`, { name: old.name, nodes: template.nodes, connections: template.connections, settings });
    if (r.status !== 200 || !r.json?.id) throw new Stop(`Could not update the workflow "${clean(old.name, old.id)}" (id ${clean(old.id)}) (${client.reason(r)}).`);
    w = r.json;
    detail(`updated  workflow "${clean(old.name, old.id)}" (id ${clean(old.id)}): RPA: Approved steps, with this version's template`);
  } else {
    const r = await client.api('POST', '/workflows', { name: APPROVED_STEPS_NAME, nodes: template.nodes, connections: template.connections, settings, ...(c.projectId ? { projectId: c.projectId } : {}) });
    if ((r.status !== 200 && r.status !== 201) || !r.json?.id) throw new Stop(`Could not create the workflow "${APPROVED_STEPS_NAME}" (${client.reason(r)}).`);
    w = r.json;
    detail(`created  workflow "${APPROVED_STEPS_NAME}" (id ${clean(w.id)}): RPA: Approved steps, the one way the bots read approved steps`);
  }
  const p = await client.api('POST', `/workflows/${encodeURIComponent(String(w.id))}/activate`, typeof w.versionId === 'string' ? { versionId: w.versionId } : undefined);
  if (p.status !== 200 || p.json?.active !== true) throw new Stop(`The workflow "${clean(w.name, w.id)}" (id ${clean(w.id)}) is in n8n but not published (${client.reason(p)}). Open it in n8n and click Publish, or run this again.`);
  return { ref: { id: String(w.id), name: String(w.name ?? APPROVED_STEPS_NAME) }, made: !old, changed: !!old };
}

/** The id Import steps' Options → Approved Steps Workflow picks, or undefined. */
export function approvedStepsOn(workflow: any, node: string): string | undefined {
  const n = Array.isArray(workflow?.nodes) ? workflow.nodes.find((x: any) => x?.name === node) : undefined;
  const raw = n?.parameters?.options?.approvedStepsWorkflowId;
  const id = typeof raw === 'string' ? raw : raw?.__rl === true ? raw.value : undefined;
  return typeof id === 'string' && id.trim() ? id.trim() : undefined;
}
