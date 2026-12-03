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
import { ANY, callerIdsOf, callersOf, hasPolicy, idsToAdd, withCallers } from './callers.mjs';
import { detail, Stop } from './io.mjs';
import { record, type Ref } from './ownership.mjs';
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

/**
 * `setup --profile enterprise`: puts the workflows this run installed in "RPA bots" that call the reader (`callers`) on its
 * list of callers, so that they may call it from there. Its setting becomes "workflows in a list"; every id a person put
 * on the list stays, nothing is taken off, and every workflow of `workflows` that calls it and was let in before goes on
 * the list too (callers.mts idsToAdd, the rule check layout --fix follows). One that allows any workflow, as a person
 * chose, or that does not say who may call it (this n8n's default decides), is left as it is and said. Read just before
 * the write and read back after it. Returns what to say; throws Stop when n8n refused.
 */
export async function letCallersIn(client: Client, reader: Ref, callers: Ref[], workflows: any[]): Promise<string | undefined> {
  const at = `/workflows/${encodeURIComponent(reader.id)}`;
  const what = `"${clean(reader.name, reader.id)}" (id ${clean(reader.id)})`;
  const r = await client.api('GET', at);
  if (r.status !== 200 || !Array.isArray(r.json?.nodes)) throw new Stop(`Could not read the workflow ${what} (${client.reason(r)}), to let the workflows of "RPA bots" call it.`);
  const w = r.json;
  const named = callers.map((c) => `"${clean(c.name, c.id)}" (id ${clean(c.id)})`).join(', ');
  if (w.settings?.callerPolicy === ANY) {
    return `${what} can be called by any workflow, as set in n8n: left as it is. npx n8n-nodes-rpa check layout reports it; with workflows in a list, ${named} must be on it.`;
  }
  if (!hasPolicy(w.settings)) {
    return `${what} does not say who may call it, so this n8n's default decides: left as it is. Set its Settings → This workflow can be called by to the workflows in a list, with ${named}.`;
  }
  const add = idsToAdd(w.settings, callersOf({ ...w, id: reader.id }, workflows), callers.map((c) => c.id));
  const settings = withCallers(w.settings, add);
  if (!settings) {
    detail(`kept     workflow ${what}: ${named} on its list of callers already`);
    return undefined;
  }
  const put = await client.api('PUT', at, { name: w.name, nodes: w.nodes, connections: w.connections, settings });
  if (put.status !== 200 || !put.json?.id) throw new Stop(`Could not let ${named} call ${what} (${client.reason(put)}): it stays as it was. Add them in its Settings → This workflow can be called by, in n8n.`);
  if (w.active === true) {
    const p = await client.api('POST', `${at}/activate`, typeof put.json.versionId === 'string' ? { versionId: put.json.versionId } : undefined);
    if (p.status !== 200 || p.json?.active !== true) throw new Stop(`The workflow ${what} has ${named} on its list of callers, but is not published again (${client.reason(p)}). Open it in n8n and click Publish.`);
  }
  const back = await client.api('GET', at);
  const kept = back.status === 200 && add.every((id) => callerIdsOf(back.json?.settings).includes(id));
  if (!kept) throw new Stop(`n8n did not keep ${named} on the list of callers of ${what}. Add them in its Settings → This workflow can be called by, in n8n.`);
  const others = add.length - callers.filter((c) => add.includes(c.id)).length;
  record.changed.push(`${what} (may be called by ${named})`);
  detail(`updated  workflow ${what}: may be called by workflows in a list, with ${named}${others ? ` and the ${others} that called it already` : ''}`);
  return undefined;
}

/** The id Import steps' Options → Approved Steps Workflow picks, or undefined. */
export function approvedStepsOn(workflow: any, node: string): string | undefined {
  const n = Array.isArray(workflow?.nodes) ? workflow.nodes.find((x: any) => x?.name === node) : undefined;
  const raw = n?.parameters?.options?.approvedStepsWorkflowId;
  const id = typeof raw === 'string' ? raw : raw?.__rl === true ? raw.value : undefined;
  return typeof id === 'string' && id.trim() ? id.trim() : undefined;
}
