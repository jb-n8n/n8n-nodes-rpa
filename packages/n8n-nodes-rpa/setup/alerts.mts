// `npx n8n-nodes-rpa setup --alerts <address>`: makes sure "RPA: Operations" (templates/operations.json) is in this run's
// project with the address on its one alert node, Send alert, and publishes it. It asks nothing. On a workflow that is
// there it sets only the address, and fills an empty credential slot; everything else stays as the operator left it
// (retentionDays, poolsThatFollowDemand, a Send alert replaced by another node). The credentials it puts in place are
// ones the project already uses with the shipped workflows: the SMTP account on the mail nodes of RPA: Approve by email,
// the project's only RPA Control credential on List machines and List review items (RPA Control) (on the latter, the one
// List machines has), and the project's only RPA Queue credential on List review items, which reads RPA Queue from node
// version 2.1 on. A review node below 2.1 (List review items as 0.3.0 shipped it) reads RPA Control, as List review
// items (RPA Control) does. It makes no credential, and reads no secret. One an older version shipped is first brought up to
// this version (sync.mts), as every setup run does; one somebody changed is asked about first.
import { readFileSync } from 'node:fs';
import { QUEUE_CREDENTIAL_VERSION } from '../nodes/Playwright/config.js';
import { RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL } from '../nodes/Playwright/control.js';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { APPROVAL_NAMES } from './entry.mjs';
import { detail, say, Stop } from './io.mjs';
import { clean } from './n8n-api.mjs';
import { waitForTakeUp } from './n8n-cli.mjs';
import type { Inputs } from './options.mjs';
import { ownerProject, personalProject, projectCredentials, type Ref } from './ownership.mjs';
import { settingsWith } from './template.mjs';
import { findShipped, syncShipped } from './sync.mjs';

export const OPERATIONS_NAME = SHIPPED_WORKFLOWS.operations.name;
export const ALERT_NODE = 'Send alert';
const MACHINES_NODE = 'List machines';
const REVIEW_NODE = 'List review items';
/** The review list of the queues RPA Control made on 0.3.0: a node of version 2, which reads RPA Control. */
export const CONTROL_REVIEW_NODE = 'List review items (RPA Control)';
const SMTP = 'smtp';
const isMail = (n: any) => /\.emailSend$/.test(String(n?.type));

const TEMPLATE_URL = new URL(`../templates/${SHIPPED_WORKFLOWS.operations.file}`, import.meta.url);
const loadOperations = () => JSON.parse(readFileSync(TEMPLATE_URL, 'utf8'));

const nodeIn = (w: any, name: string) => (Array.isArray(w?.nodes) ? w.nodes.find((n: any) => n?.name === name) : undefined);
const refOf = (c: any): Ref | undefined => (c && c.id !== undefined && c.id !== null && String(c.id) !== '' ? { id: String(c.id), name: String(c.name ?? '') } : undefined);
const nameAndId = (x: { id: unknown; name?: unknown }) => `"${clean(x.name, x.id)}" (id ${clean(x.id)})`;

/** The SMTP account the project's RPA: Approve by email mails with: one the project owns, the same on all its mail nodes. */
async function approvalSmtp(c: { client: Inputs['client']; workflows: any[]; credentials: any[]; mine: (w: any) => boolean; owned: (c: any) => boolean }): Promise<Ref | undefined> {
  const found = new Map<string, Ref>();
  for (const w of c.workflows.filter((x) => c.mine(x) && APPROVAL_NAMES.test(String(x?.name ?? '')))) {
    const r = await c.client.api('GET', `/workflows/${encodeURIComponent(String(w.id))}`);
    if (r.status !== 200) continue;
    for (const n of (r.json?.nodes ?? []).filter((x: any) => isMail(x) && x?.disabled !== true)) {
      const ref = refOf(n.credentials?.[SMTP]);
      const listed = ref && c.credentials.find((x) => String(x?.id) === ref.id && x?.type === SMTP);
      if (ref && listed && c.owned(listed)) found.set(ref.id, { id: ref.id, name: String(listed.name ?? ref.name) });
    }
  }
  if (found.size > 1) detail(`         RPA: Approve by email mails with ${found.size} SMTP accounts, so none was picked for Send alert`);
  return found.size === 1 ? [...found.values()][0] : undefined;
}

/**
 * What the published workflow deletes, as the workflow that was written says it: retentionDays from Retention days and
 * the hour from Every day, each left out when it cannot be read there.
 */
export function retentionLine(nodes: any[]): string {
  const assignments = nodeIn({ nodes }, 'Retention days')?.parameters?.assignments?.assignments;
  const days = Array.isArray(assignments) ? assignments.find((a: any) => a?.name === 'retentionDays')?.value : undefined;
  const hour = nodeIn({ nodes }, 'Every day')?.parameters?.rule?.interval?.[0]?.triggerAtHour;
  const when = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? `every day at ${hour}:00` : 'every day';
  return Number.isInteger(days) && days >= 1 && days <= 3650
    ? `It also deletes run rows, and rejected or superseded step rows, older than ${days} days, ${when} (Retention days in the workflow).`
    : `It also deletes run rows, and rejected or superseded step rows, ${when}, after the number of days in the workflow (see Retention days).`;
}

/**
 * Makes or updates RPA: Operations and publishes it. Returns the exit code: 0 when it is published, 2 when it has no SMTP
 * account to send with (it is there with the address, not published). `check` checks n8n and the node first.
 */
export async function setupAlerts(inputs: Inputs, check: () => Promise<void>): Promise<number> {
  const { client, options } = inputs;
  const address = options.alerts as string;
  await check();
  const credentials = await client.listAll('/credentials');
  if (!credentials.ok) throw new Stop(`Could not list the credentials (${client.reason(credentials.response)}). Make the API key as the owner or an admin of n8n.`);
  const workflows = await client.listAll('/workflows');
  if (!workflows.ok) throw new Stop(`Could not list the workflows (${client.reason(workflows.response)}).`);
  const home = options.projectId ?? (inputs.cli ? inputs.cli.ownership.ownerProject.id : await personalProject(client, workflows.items, inputs.userId));
  // Only what this run's project owns is used: a workflow or credential of another project, or of one n8n does not
  // name, is left alone.
  const mine = (w: any) => w?.isArchived !== true && home !== undefined && ownerProject(w, 'workflow') === home;
  const owned = (c: any) => home !== undefined && ownerProject(c, 'credential') === home;

  // Brought up to this version first when an older version shipped it; then found by its stamp, else by its name.
  await syncShipped({ client, workflows: workflows.items, home }, ['operations']);
  let old: any;
  const named = (await findShipped(client, workflows.items, home, 'operations')).sort((a: any, b: any) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  for (const w of named) {
    const r = await client.api('GET', `/workflows/${encodeURIComponent(String(w.id))}`);
    if (r.status === 200 && r.json?.isArchived !== true && Array.isArray(r.json?.nodes)) {
      old = r.json;
      break;
    }
  }

  const template = loadOperations();
  const nodes: any[] = structuredClone(old ? old.nodes : template.nodes);
  const notes: string[] = [];
  let changed = !old;
  const alert = nodeIn({ nodes }, ALERT_NODE);
  let smtp: Ref | undefined;
  if (alert && isMail(alert)) {
    if (alert.parameters?.toEmail !== address) {
      alert.parameters = { ...alert.parameters, toEmail: address };
      changed = true;
    }
    const kept = refOf(alert.credentials?.[SMTP]);
    smtp = kept && credentials.items.some((c) => String(c?.id) === kept.id) ? kept : undefined;
    if (!kept) {
      smtp = await approvalSmtp({ client, workflows: workflows.items, credentials: credentials.items, mine, owned });
      if (smtp) {
        alert.credentials = { ...alert.credentials, [SMTP]: smtp };
        changed = true;
        detail(`         Send alert mails with the SMTP account ${nameAndId(smtp)}, as RPA: Approve by email does`);
      }
    }
  } else {
    notes.push(`${ALERT_NODE} is not a mail node, so the address was not set there: it sends where you set it.`);
  }

  // List machines and the review nodes below version 2.1 (List review items (RPA Control), and List review items as
  // 0.3.0 shipped it) read RPA Control with one credential: an empty slot gets the project's only one, or on a review
  // node the one List machines has. A review node of version 2.1 or later reads RPA Queue (QUEUE_CREDENTIAL_VERSION): an
  // empty slot there gets the project's only RPA Queue credential.
  const machines = nodeIn({ nodes }, MACHINES_NODE);
  const reviews = [REVIEW_NODE, CONTROL_REVIEW_NODE].map((name) => nodeIn({ nodes }, name)).filter((n) => n !== undefined);
  const readsQueue = (n: any) => Number(n.typeVersion) >= QUEUE_CREDENTIAL_VERSION;
  const queueReviews = reviews.filter(readsQueue);
  const controlReviews = reviews.filter((n) => !readsQueue(n));
  const queues = projectCredentials(credentials.items, RPA_QUEUE_CREDENTIAL, home);
  for (const reviewNode of queueReviews.filter((n) => !refOf(n.credentials?.[RPA_QUEUE_CREDENTIAL]))) {
    if (queues.length === 1) {
      reviewNode.credentials = { ...reviewNode.credentials, [RPA_QUEUE_CREDENTIAL]: { id: String(queues[0].id), name: String(queues[0].name) } };
      changed = true;
    } else {
      const name = reviewNode.name as string;
      notes.push(queues.length > 1
        ? `${name} has no RPA Queue credential, and your project has ${queues.length}, so the review checks are off: pick one on ${name} in n8n.`
        : `${name} has no RPA Queue credential, so the review checks are off: pick one on ${name} in n8n, or run setup --queue first.`);
    }
  }
  const controls = projectCredentials(credentials.items, RPA_CONTROL_CREDENTIAL, home);
  const only = controls.length === 1 ? { id: String(controls[0].id), name: String(controls[0].name) } : undefined;
  if (machines && !refOf(machines.credentials?.[RPA_CONTROL_CREDENTIAL]) && only) {
    machines.credentials = { ...machines.credentials, [RPA_CONTROL_CREDENTIAL]: only };
    changed = true;
  }
  const machinesControl = machines ? refOf(machines.credentials?.[RPA_CONTROL_CREDENTIAL]) : undefined;
  for (const review of controlReviews.filter((n) => !refOf(n.credentials?.[RPA_CONTROL_CREDENTIAL]) && (machinesControl ?? only))) {
    review.credentials = { ...review.credentials, [RPA_CONTROL_CREDENTIAL]: machinesControl ?? only };
    changed = true;
  }
  const missing = [machines, ...controlReviews].filter((n) => n && !refOf(n.credentials?.[RPA_CONTROL_CREDENTIAL]));
  if (missing.length > 0) {
    const names = missing.map((n) => n.name as string).join(' and ');
    // What is off without it: the machine checks; the review checks of RPA Control's queues (List review items (RPA
    // Control)); or all review checks (a List review items as 0.3.0 shipped it, the one review node then).
    const what = (n: any) => (n === machines ? 'machine checks' : n.name === CONTROL_REVIEW_NODE ? "review checks of RPA Control's queues" : 'review checks');
    const off = `the ${missing.map(what).join(' and the ')} are`;
    notes.push(controls.length > 1
      ? `${names} ${missing.length > 1 ? 'have' : 'has'} no RPA Control credential, and your project has ${controls.length}, so ${off} off: pick one on ${names} in n8n.`
      : `${names} ${missing.length > 1 ? 'have' : 'has'} no RPA Control credential, so ${off} off: pick one on ${names} in n8n, or run setup --control first.`);
  }

  let w: any = old;
  const settings = settingsWith(old?.settings ?? template.settings, false);
  if (old && changed) {
    const r = await client.api('PUT', `/workflows/${encodeURIComponent(String(old.id))}`, { name: old.name, nodes, connections: old.connections, settings });
    if (r.status !== 200 || !r.json?.id) throw new Stop(`Could not update the workflow ${nameAndId(old)} (${client.reason(r)}).`);
    w = r.json;
    detail(`updated  workflow ${nameAndId(old)}: the alert address`);
  } else if (!old) {
    const r = await client.api('POST', '/workflows', { name: OPERATIONS_NAME, nodes, connections: template.connections, settings, ...(options.projectId ? { projectId: options.projectId } : {}) });
    if ((r.status !== 200 && r.status !== 201) || !r.json?.id) throw new Stop(`Could not create the workflow "${OPERATIONS_NAME}" (${client.reason(r)}).`);
    w = r.json;
    detail(`created  workflow ${nameAndId({ id: w.id, name: OPERATIONS_NAME })}`);
  }
  const shown = nameAndId({ id: w.id, name: w.name ?? OPERATIONS_NAME });
  if (alert && isMail(alert) && !smtp) {
    for (const note of notes) say(`Note: ${note}`);
    throw new Stop(`${shown} has the address, but is not published: ${ALERT_NODE} has no SMTP account. Pick one on ${ALERT_NODE} in n8n and publish it, or set up RPA: Approve by email with one and run this again.`, 2);
  }
  if (changed || w.active !== true) {
    const p = await client.api('POST', `/workflows/${encodeURIComponent(String(w.id))}/activate`, typeof w.versionId === 'string' ? { versionId: w.versionId } : undefined);
    if (p.status !== 200 || p.json?.active !== true) throw new Stop(`The workflow ${shown} is in n8n but not published (${client.reason(p)}). Open it in n8n and click Publish, or run this again.`);
  } else {
    detail(`reused   workflow ${shown}: as it was, published`);
  }
  // Published through n8n's command line: the running n8n takes it up on its own cycle, waited for before the result.
  await waitForTakeUp(inputs.cli, say);
  for (const note of notes) say(`Note: ${note}`);
  say(alert && isMail(alert) ? `Alerts: ${shown} is published, and mails ${address}.` : `Alerts: ${shown} is published.`);
  say(`  ${retentionLine(nodes)}`);
  say(`  To hear about a failed run, set ${OPERATIONS_NAME} as the Error Workflow of each bot workflow (its Settings → Error Workflow).`);
  return 0;
}
