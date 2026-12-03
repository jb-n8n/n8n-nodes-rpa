// RPA: Approved steps (templates/approved-steps.json): the one way the shipped workflows read approved steps. The
// setup command makes it in its project on the first run and publishes it, on both ways in (n8n's public API and its
// command line, which share the client); later runs bring it up to date with the other shipped workflows
// (setup/sync.mts), which keeps its settings, so who may call it stays as a person set it. Its id goes where a workflow
// calls it, as RPA: Approve by email's goes on the agent entry's Send for approval (approvedStepsValue): on the import
// form's Import steps and the agent entry's Import for approval (Options → Approved Steps Workflow, which the workflow
// they hand over calls) and on the agent entry's three reads.
import { readFileSync } from 'node:fs';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import type { Client } from './n8n-api.mjs';
import { clean } from './n8n-api.mjs';
import { detail, Stop } from './io.mjs';
import type { Ref } from './ownership.mjs';
import { findShipped } from './sync.mjs';
import { settingsWith } from './template.mjs';

export const APPROVED_STEPS_NAME = SHIPPED_WORKFLOWS.approvedSteps.name;
const TEMPLATE_URL = new URL(`../templates/${SHIPPED_WORKFLOWS.approvedSteps.file}`, import.meta.url);
export function loadApprovedStepsTemplate() {
  return JSON.parse(readFileSync(TEMPLATE_URL, 'utf8'));
}

/** The workflow picker's value for it, as the agent entry's Send for approval names RPA: Approve by email. */
export const approvedStepsValue = (ref: Ref) => ({ __rl: true, mode: 'list', value: ref.id, cachedResultName: ref.name });

/** Its settings as this command makes it: the template's (only its own project may call it; not in the MCP). */
export function approvedStepsSettings(): Record<string, unknown> {
  return settingsWith(loadApprovedStepsTemplate().settings, false);
}

/**
 * RPA: Approved steps of the project `home`: made there from this version's template when it has none, and published.
 * One it has is used as it is: the shipped workflows' sync (setup/sync.mts), which runs first, brought it up to date or
 * said why not, and kept its settings (who may call it). Found by its stamp, else by its name; of several, the newest.
 * One of another project is never used. Returns it, or throws Stop.
 */
export async function setupApprovedSteps(c: { client: Client; workflows: any[]; home: string | undefined; projectId: string | undefined }): Promise<{ ref: Ref; made: boolean }> {
  const { client, home } = c;
  const byName = (w: any) => w?.isArchived !== true && w?.name === APPROVED_STEPS_NAME;
  const found: any[] = home !== undefined ? await findShipped(client, c.workflows, home, 'approvedSteps') : c.workflows.filter(byName);
  const old = [...found].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0];
  let w: any;
  if (old) {
    w = old;
    if (old.active === true) {
      detail(`reused   workflow "${clean(old.name, old.id)}" (id ${clean(old.id)}): RPA: Approved steps`);
      return { ref: { id: String(old.id), name: String(old.name) }, made: false };
    }
    detail(`reused   workflow "${clean(old.name, old.id)}" (id ${clean(old.id)}): RPA: Approved steps, not published: publishing it`);
  } else {
    const template = loadApprovedStepsTemplate();
    const r = await client.api('POST', '/workflows', { name: APPROVED_STEPS_NAME, nodes: template.nodes, connections: template.connections, settings: approvedStepsSettings(), ...(c.projectId ? { projectId: c.projectId } : {}) });
    if ((r.status !== 200 && r.status !== 201) || !r.json?.id) throw new Stop(`Could not create the workflow "${APPROVED_STEPS_NAME}" (${client.reason(r)}).`);
    w = r.json;
    detail(`created  workflow "${APPROVED_STEPS_NAME}" (id ${clean(w.id)}): RPA: Approved steps, the one way the bots read approved steps`);
  }
  const p = await client.api('POST', `/workflows/${encodeURIComponent(String(w.id))}/activate`, typeof w.versionId === 'string' ? { versionId: w.versionId } : undefined);
  if (p.status !== 200 || p.json?.active !== true) throw new Stop(`The workflow "${clean(w.name, w.id)}" (id ${clean(w.id)}) is in n8n but not published (${client.reason(p)}). Open it in n8n and click Publish, or run this again.`);
  return { ref: { id: String(w.id), name: String(w.name ?? APPROVED_STEPS_NAME) }, made: !old };
}

/** The id Import steps' Options → Approved Steps Workflow picks, or undefined. */
export function approvedStepsOn(workflow: any, node: string): string | undefined {
  const n = Array.isArray(workflow?.nodes) ? workflow.nodes.find((x: any) => x?.name === node) : undefined;
  const raw = n?.parameters?.options?.approvedStepsWorkflowId;
  const id = typeof raw === 'string' ? raw : raw?.__rl === true ? raw.value : undefined;
  return typeof id === 'string' && id.trim() ? id.trim() : undefined;
}
