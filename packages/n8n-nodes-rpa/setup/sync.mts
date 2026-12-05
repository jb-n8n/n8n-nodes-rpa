// Brings the workflows the package ships up to date after an upgrade. Each shipped workflow carries a stamp ({ id,
// version }, nodes/Playwright/shipped-workflows.ts). A workflow in n8n is found by its stamp, else by its name (a 0.2
// workflow has no stamp), and only in this run's project. It is then compared with what its version shipped
// (setup/shipped-versions.json, built from each release's tag; this version's own templates for this version):
// - the shipped copy of an older version (with what a person is meant to set in it) is updated, without a question;
// - one somebody changed is never overwritten without a question: the run names what differs, node by node, and asks
//   at a terminal. Without a terminal it asks nothing and keeps it, as the setup command does with every question.
//
// What a person is meant to set is not a change, and an update keeps it (keptNodes): the credentials on each node, a
// node's webhook id (its address), the values of the workflow's settings nodes, what its notes ask for. What
// n8n itself changes is not a change either (differences): node ids and positions, a parameter n8n's editor leaves out
// when it holds its default, and the defaults n8n's editor fills into a filter. Name, settings, tags and the published
// state are never compared, and an update keeps them.
import { readFileSync } from 'node:fs';
import { RPA_CONTROL_CREDENTIAL } from '../nodes/Playwright/control.js';
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { compareVersions, releasesOf, SHIPPED_WORKFLOW_PARAMETER, SHIPPED_WORKFLOWS, stampOf, type ShippedWorkflow } from '../nodes/Playwright/shipped-workflows.js';
import { ask, detail, interactive, say } from './io.mjs';
import { clean, type Client } from './n8n-api.mjs';
import { ownerProject, record } from './ownership.mjs';
import releasesText from './shipped-versions.json?raw';

/** A workflow as n8n gives it, or as a template has it. */
export interface Workflow { id?: string; name?: string; active?: boolean; versionId?: string; nodes: Record<string, any>[]; connections: any; settings?: any; isArchived?: boolean }
/** What each release shipped, from 0.2.0 on, by version and stamp id. */
export type Releases = Record<string, Record<string, Workflow>>;
export const RELEASES: Releases = releasesOf(JSON.parse(releasesText));
export { compareVersions };
/** The release a workflow without a stamp is compared with: 0.2.0, the last one that shipped none. */
export const UNSTAMPED = '0.2.0';

const RPA = 'n8n-nodes-rpa.playwright';
const STICKY = 'n8n-nodes-base.stickyNote';
const TEMPLATES = new URL('../templates/', import.meta.url);
/** This version's template of a shipped workflow. */
export const loadShipped = (key: ShippedWorkflow): Workflow => JSON.parse(readFileSync(new URL(SHIPPED_WORKFLOWS[key].file, TEMPLATES), 'utf8'));

/** A workflow's connections as a set of "from, kind, output, to, kind, input" lines, so that their order does not count. */
export function edges(connections: any): Set<string> {
  const out = new Set<string>();
  for (const [from, kinds] of Object.entries(connections ?? {})) {
    for (const [kind, outputs] of Object.entries((kinds ?? {}) as Record<string, any>)) {
      (Array.isArray(outputs) ? outputs : []).forEach((targets: any, index: number) => {
        for (const t of Array.isArray(targets) ? targets : []) out.add(JSON.stringify([from, kind, index, t?.node, t?.type, t?.index ?? 0]));
      });
    }
  }
  return out;
}

/** The defaults n8n's editor fills into a filter's options when it opens a workflow (FilterConditions, getNodeParameters). */
const FILTER_DEFAULTS: Record<string, (v: unknown) => boolean> = {
  caseSensitive: (v) => v === true, leftValue: (v) => v === '', typeValidation: (v) => v === 'strict', version: (v) => typeof v === 'number',
};

/**
 * Whether a parameter in n8n (`have`) holds what was shipped (`want`). Not a change: a key n8n's editor left out (it
 * saves no parameter at its default, and none it does not show), an empty collection, an "=" n8n's editor took off a
 * value without {{ }}, and the defaults it fills into a filter (`filter`: an object with conditions).
 */
function holds(have: unknown, want: unknown, filterOptions = false): boolean {
  if (Array.isArray(want)) return Array.isArray(have) && have.length === want.length && want.every((w, i) => holds(have[i], w));
  if (want !== null && typeof want === 'object') {
    if (have === null || typeof have !== 'object' || Array.isArray(have)) return false;
    const h = have as Record<string, unknown>;
    const w = want as Record<string, unknown>;
    const filter = Array.isArray(w.conditions);
    for (const k of new Set([...Object.keys(h), ...Object.keys(w)])) {
      if (k === SHIPPED_WORKFLOW_PARAMETER || h[k] === undefined) continue;
      if (w[k] === undefined) {
        const v = h[k];
        const empty = v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0;
        const filled = (filter && k === 'combinator' && v === 'and') || (filter && k === 'options' && holds(v, {}, true)) || (filterOptions && FILTER_DEFAULTS[k]?.(v));
        if (empty || filled) continue;
        return false;
      }
      if (!holds(h[k], w[k], filter && k === 'options')) return false;
    }
    return true;
  }
  if (typeof have === 'string' && typeof want === 'string' && have !== want) {
    const [long, short] = have.length > want.length ? [have, want] : [want, have];
    return long === `=${short}` && !short.includes('{{');
  }
  return have === want;
}

/** A node's own settings (n8n's Settings tab), as n8n saves them: off, empty and the default left out. */
const nodeSettings = (n: Record<string, any>) => [
  n.disabled === true, n.notes ?? '', n.notesInFlow === true, n.executeOnce === true, n.alwaysOutputData === true, n.retryOnFail === true,
  n.retryOnFail === true ? n.maxTries ?? null : null, n.retryOnFail === true ? n.waitBetweenTries ?? null : null, n.onError ?? (n.continueOnFail === true ? 'continueRegularOutput' : 'stopWorkflow'),
];

/** Whether a node in n8n is the node that was shipped. A sticky note is compared by its text only: its size and colour are layout. */
function sameNode(have: Record<string, any>, want: Record<string, any>): boolean {
  if (have.type !== want.type) return false;
  if (want.type === STICKY) return String(have.parameters?.content ?? '') === String(want.parameters?.content ?? '');
  return have.typeVersion === want.typeVersion && JSON.stringify(nodeSettings(have)) === JSON.stringify(nodeSettings(want)) && holds(have.parameters ?? {}, want.parameters ?? {});
}

/** How a workflow in n8n differs from what was shipped, by node name: added and removed in n8n, changed there, and its links. */
export interface Differences { added: string[]; removed: string[]; changed: string[]; connections: boolean }

/** How `have` differs from `want` (what was shipped, with what a person sets kept from `have`); undefined when it does not. */
export function differences(have: Pick<Workflow, 'nodes' | 'connections'>, want: Pick<Workflow, 'nodes' | 'connections'>): Differences | undefined {
  const named = (w: Pick<Workflow, 'nodes'>) => new Map<string, Record<string, any>>((Array.isArray(w.nodes) ? w.nodes : []).map((n) => [String(n?.name), n]));
  const [h, w] = [named(have), named(want)];
  const added = [...h.keys()].filter((name) => !w.has(name));
  const removed = [...w.keys()].filter((name) => !h.has(name));
  const changed = [...w.keys()].filter((name) => h.has(name) && !sameNode(h.get(name)!, w.get(name)!));
  const [a, b] = [edges(have.connections), edges(want.connections)];
  const connections = a.size !== b.size || [...a].some((e) => !b.has(e));
  return added.length || removed.length || changed.length || connections ? { added, removed, changed, connections } : undefined;
}

/**
 * The nodes whose values (a Set node's fields) are the person's to set, by stamp id: the workflow's Set once note says
 * so, or in RPA: Operations its Change if you need note.
 */
const SETTINGS_NODES: Record<string, string[]> = {
  'import-and-approve-a-bot': ['Settings'], 'approve-by-email': ['Settings'], 'one-time-sign-in-code': ['Settings'],
  'example-connection-check': ['Site to check'], operations: ['Retention days', 'Pools that follow demand'], 'coding-agent-access': ['Set by setup'],
};
/**
 * Settings nodes an earlier version of a workflow had and this one has not, by stamp id: Bot Name still takes the bot's
 * name from them (nameBefore). The scheduled bot example held it in Settings → name before Run Steps → Bot Name.
 */
const SETTINGS_NODES_BEFORE: Record<string, string[]> = { 'example-scheduled-bot': ['Settings'] };
/**
 * A node a later version added that takes one credential from an earlier version's node of another name, by stamp id:
 * its name, then that node's name and the credential type. RPA: Operations' List review items reads RPA Queue from node
 * version 2.1 on; List review items (RPA Control) takes the RPA Control credential that List review items held, so the
 * items in review of the queues RPA Control made on 0.3.0 are still mailed after the update.
 */
const CREDENTIAL_FROM: Record<string, Record<string, { node: string; type: string }>> = {
  operations: { 'List review items (RPA Control)': { node: 'List review items', type: RPA_CONTROL_CREDENTIAL } },
};
/**
 * On an RPA node, what a person sets: who approves, the switch for queue mode, and the options for their own network,
 * one-time codes, the approved steps and the pool the handed-over workflow goes to Through RPA Control.
 */
const RPA_KEPT = ['approverAllowlist', 'shareAcrossWorkers'];
const RPA_KEPT_OPTIONS = ['allowPrivateNetwork', 'codeWorkflowId', 'codeTimeout', 'approvedStepsWorkflowId', 'handOverPool'];

/** Run Steps' Steps From → An Approved Bot (nodes/Playwright/operations/approvedBot.ts): the node gets the bot itself. */
const FROM_APPROVED_BOT = 'approved';
/** The credential type of RPA Step Signing, whose slot Run Steps hides with An Approved Bot (and never reads there). */
const STEP_SIGNING = 'playwrightScriptSigningApi';
/** Text n8n reads as an expression (operations/common.ts isExpressionText): Bot Name and Approved Steps Workflow refuse one. */
const isExpression = (v: unknown): boolean => typeof v === 'string' && (v.startsWith('=') || v.includes('{{'));
/** A node's name as a sentence of sync names it. */
const nodeName = (n: Record<string, any>) => `"${clean(n.name)}"`;

/**
 * A workflow picked as a value, to put in Approved Steps Workflow: a picker (from the list or by ID) with its ID and, if
 * present, its cached name, or an ID. `expression` when the value was set by an expression; undefined when nothing is
 * picked or the value is not one of these.
 */
function pickedWorkflow(v: unknown): Record<string, unknown> | string | 'expression' | undefined {
  if (isExpression(v)) return 'expression';
  if (typeof v === 'string') return v.trim() ? v : undefined;
  if (v === null || typeof v !== 'object' || (v as Record<string, unknown>).__rl !== true) return undefined;
  const { mode, value, cachedResultName } = v as Record<string, unknown>;
  if (isExpression(value)) return 'expression';
  if (typeof value !== 'string' || !value.trim() || (mode !== 'list' && mode !== 'id')) return undefined;
  return { __rl: true, mode, value, ...(typeof cachedResultName === 'string' ? { cachedResultName } : {}) };
}

/**
 * The bot's name as the node before Steps From named it, in Options → Name: as typed, or the value of the settings
 * node field it read (`={{ $('Settings').item.json.name }}`), in a settings node of this version or an earlier one
 * (SETTINGS_NODES_BEFORE). `expression` when that is set by an expression, or read some other way; undefined when
 * nothing is set.
 */
function nameBefore(raw: unknown, olds: Map<string, Record<string, any>>, settings: string[]): string | 'expression' | undefined {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return undefined;
  if (typeof raw !== 'string') return 'expression';
  if (!isExpression(raw)) return raw.trim();
  const read = /^=\{\{\s*\$\('([^'\\]+)'\)\.(?:item|first\(\))\.json\.([A-Za-z_$][\w$]*)\s*\}\}$/.exec(raw);
  const node = read && settings.includes(read[1]) ? olds.get(read[1]) : undefined;
  const field = node?.parameters?.assignments?.assignments?.find?.((a: any) => a?.name === read![2]);
  if (!field || typeof field.value !== 'string' || isExpression(field.value)) return 'expression';
  return field.value.trim() || undefined;
}

/**
 * On a Run Steps node the template ships with Steps From → An Approved Bot (`n`, a copy of the template's), what a
 * person set on the old node `o` of that name, or on the shape before Steps From (an Execute Workflow node that got the
 * active row from RPA: Approved steps, its row mapped into Steps, Signature, Approved By and Options → Name and
 * Expected Version):
 * - Approved Steps Workflow: as picked on `o` when it runs an approved bot already, else the workflow picked on that
 *   Execute Workflow node (its want is active, and the template has no node of its name); never an expression;
 * - Bot Name: as typed on `o`, else the name Options → Name gave (nameBefore); never an expression;
 * - RPA Step Signing: not carried, the slot is hidden there and never read. No key is copied anywhere: `notes` says
 *   what a bot approved with an HMAC (0.2) key then needs (the Legacy HMAC Key of RPA Step Verification, or a new
 *   approval with a key pair), and that one approved with a key pair needs nothing.
 * What cannot be carried stays as the template has it, and `notes` says so, for the run's output.
 */
function keepApprovedBot(n: Record<string, any>, o: Record<string, any>, olds: Map<string, Record<string, any>>, settings: string[], templateNames: Set<string>, notes: string[]): void {
  const p = n.parameters;
  const op: Record<string, any> = o.parameters ?? {};
  const already = op.stepsFrom === FROM_APPROVED_BOT;
  const getter = already ? undefined : [...olds.values()].find((x) => /\.executeWorkflow$/.test(String(x?.type)) && !templateNames.has(String(x?.name)) && x?.parameters?.workflowInputs?.value?.want === 'active');
  const picked = pickedWorkflow(already ? op.approvedStepsWorkflow : getter?.parameters?.workflowId);
  if (picked === 'expression') {
    notes.push(already
      ? `pick RPA: Approved steps in ${nodeName(n)} → Approved Steps Workflow: it held an expression, which that field does not take, so it is empty now.`
      : `pick RPA: Approved steps in ${nodeName(n)} → Approved Steps Workflow: ${nodeName(getter!)} chose its workflow with an expression, which that field does not take, so it is empty now.`);
  } else if (picked !== undefined) p.approvedStepsWorkflow = picked;
  const name = already ? (isExpression(op.botName) ? 'expression' : typeof op.botName === 'string' && op.botName.trim() ? op.botName.trim() : undefined) : nameBefore(op.options?.name, olds, settings);
  if (name === 'expression') {
    notes.push(`${nodeName(n)} → Bot Name is "${clean(p.botName)}", as shipped: the bot's name was set with an expression, which Bot Name does not take. Type the bot's name there.`);
  } else if (name !== undefined) p.botName = name;
  const signing = n.credentials?.[STEP_SIGNING];
  if (signing !== undefined) {
    delete n.credentials[STEP_SIGNING];
    if (!Object.keys(n.credentials).length) delete n.credentials;
    const held = clean(signing?.name ?? signing?.id);
    notes.push(`${nodeName(n)} no longer holds the RPA Step Signing credential "${held}": with Steps From on An Approved Bot, Run Steps does not read it. A bot approved with a key pair needs nothing more. A bot approved in RPA 0.2 (an HMAC approval) runs only once the Legacy HMAC Key of the RPA Step Verification credential on ${nodeName(n)} holds the Signing Key of "${held}", or once it is approved again with a key pair.`);
  }
}

/**
 * The nodes of `template` (a shipped version of the workflow with stamp id `id`) with what a person sets kept from `old`
 * (the workflow in n8n), node by node, for a node of the same name and type:
 * - its credentials, its webhook id (a form's or webhook's address) and n8n's id for it; a node `old` does not have yet
 *   takes the one credential CREDENTIAL_FROM names from the node it names;
 * - the values of the workflow's settings node (SETTINGS_NODES), field by field;
 * - on an RPA node, the Approver Allowlist, Share Login Breaker Across Workers, and Options → Allow Private Network,
 *   One-Time Code Workflow and its timeout, Approved Steps Workflow, and Pool Name for the Workflow File;
 * - on a Run Steps node the template ships with Steps From → An Approved Bot, its Approved Steps Workflow and Bot Name,
 *   from the shape before Steps From too, and no RPA Step Signing (keepApprovedBot);
 * - on a mail node, From Email, and To Email where the template has no expression there;
 * - on an Execute Workflow node, the workflow picked; on a schedule, when it runs;
 * - for a node the template ships turned off, whether it is on.
 * `notes` gets a sentence for each value a person set that could not be kept (keepApprovedBot).
 */
export function keptNodes(template: Pick<Workflow, 'nodes'>, old: Pick<Workflow, 'nodes'>, id: string, notes: string[] = []): Record<string, any>[] {
  const olds = new Map<string, Record<string, any>>((Array.isArray(old.nodes) ? old.nodes : []).map((n) => [String(n?.name), n]));
  const settings = SETTINGS_NODES[id] ?? [];
  const settingsBefore = [...settings, ...(SETTINGS_NODES_BEFORE[id] ?? [])];
  const templateNames = new Set(template.nodes.map((n) => String(n?.name)));
  return template.nodes.map((node) => {
    const n: Record<string, any> = structuredClone(node);
    delete n.credentials;
    const o = olds.get(n.name);
    if (!o) {
      const from = CREDENTIAL_FROM[id]?.[n.name];
      const was = from ? olds.get(from.node) : undefined;
      const ref = from && was && was.type === n.type ? was.credentials?.[from.type] : undefined;
      if (from && ref) n.credentials = { [from.type]: structuredClone(ref) };
      return n;
    }
    if (o.type !== n.type) return n;
    if (o.id !== undefined) n.id = o.id;
    if (o.webhookId) n.webhookId = o.webhookId;
    if (o.credentials && typeof o.credentials === 'object' && Object.keys(o.credentials).length) n.credentials = structuredClone(o.credentials);
    const p: Record<string, any> = (n.parameters ??= {});
    const op: Record<string, any> = o.parameters ?? {};
    if (settings.includes(n.name) && Array.isArray(p.assignments?.assignments) && Array.isArray(op.assignments?.assignments)) {
      for (const a of p.assignments.assignments) {
        const was = op.assignments.assignments.find((x: any) => x?.name === a.name && x?.type === a.type);
        if (was && was.value !== undefined) a.value = structuredClone(was.value);
      }
    }
    if (n.type === RPA) {
      for (const key of RPA_KEPT) if (op[key] !== undefined) p[key] = structuredClone(op[key]);
      for (const key of RPA_KEPT_OPTIONS) if (op.options?.[key] !== undefined) p.options = { ...p.options, [key]: structuredClone(op.options[key]) };
      if (p.operation === 'runSteps' && p.stepsFrom === FROM_APPROVED_BOT) keepApprovedBot(n, o, olds, settingsBefore, templateNames, notes);
    }
    if (/\.emailSend$/.test(n.type)) {
      if (op.fromEmail !== undefined) p.fromEmail = op.fromEmail;
      if (op.toEmail !== undefined && !String(p.toEmail ?? '').startsWith('=')) p.toEmail = op.toEmail;
    }
    if (/\.executeWorkflow$/.test(n.type) && op.workflowId !== undefined) p.workflowId = structuredClone(op.workflowId);
    if (/\.scheduleTrigger$/.test(n.type) && op.rule !== undefined) p.rule = structuredClone(op.rule);
    if (n.disabled === true && o.disabled !== true) delete n.disabled;
    return n;
  });
}

/** How a workflow keeps what a person set when it becomes `template`: keptNodes, or the form's and the entry's own. */
export type Keep = (template: Workflow, old: Workflow) => Record<string, any>[];

/**
 * Where a workflow in n8n stands against this version:
 * - current: stamped with this version (`edits`: how it differs from this version's template, if it does);
 * - newer: stamped with a later version than this package's, left alone;
 * - shipped: an older version's copy, unchanged: updated without a question;
 * - edited: an older version's copy somebody changed (`edits`, against what that version shipped);
 * - unknown: an older version this package has no record of (`edits`, against this version's template).
 * A workflow without a stamp is one of 0.2.0 or earlier, compared with what 0.2.0 shipped.
 */
export type Verdict =
  | { state: 'current'; version: string; edits?: Differences }
  | { state: 'newer'; version: string; edits?: undefined }
  | { state: 'shipped'; version: string }
  | { state: 'edited' | 'unknown'; version: string; edits: Differences };

export function judge(workflow: Workflow, id: string, keep: Keep, template: Workflow, o: { version?: string; releases?: Releases } = {}): Verdict {
  const current = o.version ?? PACKAGE_VERSION;
  const releases = o.releases ?? RELEASES;
  const stamp = stampOf(workflow);
  const against = (base: Workflow) => differences(workflow, { nodes: keep(base, workflow), connections: base.connections });
  const nothing: Differences = { added: [], removed: [], changed: [], connections: false };
  if (stamp) {
    const order = compareVersions(stamp.version, current);
    if (order === 0) {
      const edits = against(template);
      return { state: 'current', version: stamp.version, ...(edits ? { edits } : {}) };
    }
    if (order !== undefined && order > 0) return { state: 'newer', version: stamp.version };
  }
  const version = stamp?.version ?? UNSTAMPED;
  const base = releases[version]?.[id];
  if (!base) return { state: 'unknown', version, edits: against(template) ?? nothing };
  const edits = against(base);
  return edits ? { state: 'edited', version, edits } : { state: 'shipped', version };
}

/** Names for one printed line: cleaned, at most eight, then how many more. */
const someNames = (names: string[]) => `${names.slice(0, 8).map((n) => `"${clean(n)}"`).join(', ')}${names.length > 8 ? ` and ${names.length - 8} more` : ''}`;
/** A workflow as a printed line names it. */
export const nameAndId = (w: { id?: unknown; name?: unknown }) => `"${clean(w.name, w.id)}" (id ${clean(w.id)})`;
/** The version a verdict names, for a reader. */
const versionOf = (v: Verdict) => (v.version === UNSTAMPED && v.state !== 'current' ? `${UNSTAMPED} or earlier` : v.version);

/** The lines that say how a workflow differs: a few names per line, never its JSON. */
export function differenceLines(d: Differences): string[] {
  return [
    d.added.length ? `  Added in n8n:          ${someNames(d.added)}` : '',
    d.removed.length ? `  Removed in n8n:        ${someNames(d.removed)}` : '',
    d.changed.length ? `  Changed in n8n:        ${someNames(d.changed)}` : '',
    d.connections ? '  Connected differently: the links between its nodes' : '',
  ].filter(Boolean);
}

/**
 * Says how a workflow somebody changed differs, and asks whether to update it to this version. Default no; without a
 * terminal it asks nothing. `keeps` says what an update keeps.
 */
export async function askToUpdate(workflow: Workflow, verdict: Extract<Verdict, { state: 'edited' | 'unknown' }>, keeps: string): Promise<boolean> {
  say(verdict.state === 'edited'
    ? `The workflow ${nameAndId(workflow)} was changed in n8n since RPA ${versionOf(verdict)} shipped it:`
    : `The workflow ${nameAndId(workflow)} is of RPA ${versionOf(verdict)}, and this command has no record of what that version shipped. It differs from this version's (${PACKAGE_VERSION}):`);
  for (const line of differenceLines(verdict.edits)) say(line);
  say(`An update gives it version ${PACKAGE_VERSION}'s nodes and connections, and keeps ${keeps}. What was changed in n8n is lost.`);
  if (!interactive()) {
    say(`Not updated: without a terminal this command does not ask. To update it, run this command again at a terminal and answer y.`);
    return false;
  }
  return /^y(es)?$/i.test(await ask(`Update ${nameAndId(workflow)} to version ${PACKAGE_VERSION}? (y/N) `));
}

/** What an update of a workflow keeps (keptNodes), in words. */
export const KEPT = "its name, id and settings, the credentials on its nodes, and what its notes have you set (the values of its settings nodes, approvers, mail addresses, the workflow picked on an Execute Workflow node or in Approved Steps Workflow, the bot's name in Bot Name, the schedule, a node you turned on)";

/** A name as an exact pattern, with anything in brackets after it (a copy's or a dated name). */
const exactly = (name: string) => name.replace(/[\\^$.*+?()[\]{}|/-]/g, (c) => `\\${c}`);
const namesOf = (key: ShippedWorkflow) => {
  const w = SHIPPED_WORKFLOWS[key];
  return new RegExp(`^(?:${[w.name, ...(w.was ? [w.was] : [])].map(exactly).join('|')})(?: \\(.*\\))?$`);
};

/**
 * Whether a workflow has most of the nodes the shipped one had at its version (or has now): so that a node copied from
 * a shipped workflow into another, or another workflow of the same name, is not taken for it.
 */
function looksShipped(workflow: Workflow, id: string, template: Workflow, releases: Releases = RELEASES): boolean {
  const stamp = stampOf(workflow);
  const base = releases[stamp?.version ?? UNSTAMPED]?.[id] ?? template;
  const names = new Set((Array.isArray(workflow.nodes) ? workflow.nodes : []).map((n) => String(n?.name)));
  const shipped = base.nodes.filter((n) => n.type !== STICKY).map((n) => String(n.name));
  return shipped.length > 0 && shipped.filter((n) => names.has(n)).length * 2 >= shipped.length;
}

/**
 * The project's workflows that are this shipped workflow, as n8n lists them: by its stamp first, then (without a stamp)
 * by its name or its name up to 0.2.0, with anything in brackets after it. Not archived, owned by `home`, and holding most
 * of the shipped workflow's nodes. A listed workflow without its nodes is read first.
 */
export async function findShipped(client: Client, workflows: any[], home: string | undefined, key: ShippedWorkflow, template = loadShipped(key), releases: Releases = RELEASES): Promise<Workflow[]> {
  if (home === undefined) return [];
  const { id } = SHIPPED_WORKFLOWS[key];
  const names = namesOf(key);
  const found: Workflow[] = [];
  for (const listed of workflows.filter((w) => w?.isArchived !== true && ownerProject(w, 'workflow') === home)) {
    let w = listed;
    if (!Array.isArray(w.nodes)) {
      const r = await client.api('GET', `/workflows/${encodeURIComponent(String(w.id))}`);
      if (r.status !== 200 || !Array.isArray(r.json?.nodes)) continue;
      w = { ...r.json, shared: listed.shared };
    }
    const stamp = stampOf(w);
    const ours = stamp ? stamp.id === id : names.test(String(w.name ?? ''));
    if (ours && looksShipped(w, id, template, releases)) found.push(w);
  }
  return found;
}

/**
 * Updates one shipped workflow in n8n to this version's template, keeping what a person set (keep): its nodes and
 * connections, its name and settings as they are. One that was published is published again. Returns what to say, and
 * whether it is published as it was; throws the reason as an Error.
 */
async function update(client: Client, w: Workflow, template: Workflow, keep: Keep, from: string): Promise<{ line: string; published: boolean }> {
  const nodes = keep(template, w);
  const r = await client.api('PUT', `/workflows/${encodeURIComponent(String(w.id))}`, { name: w.name, nodes, connections: template.connections, settings: w.settings ?? template.settings });
  if (r.status !== 200 || !r.json?.id) throw new Error(`could not update ${nameAndId(w)} (${client.reason(r)})`);
  if (w.active === true) {
    const versionId = r.json.versionId;
    const p = await client.api('POST', `/workflows/${encodeURIComponent(String(w.id))}/activate`, typeof versionId === 'string' ? { versionId } : undefined);
    if (p.status !== 200 || p.json?.active !== true) {
      return { line: `Updated ${nameAndId(w)} from version ${from} to ${PACKAGE_VERSION}, but it is not published (${client.reason(p)}): open it in n8n and publish it.`, published: false };
    }
  }
  return { line: `Updated ${nameAndId(w)} from version ${from} to ${PACKAGE_VERSION}.`, published: true };
}

/**
 * Brings these shipped workflows (`keys`) of the project `home` up to date, as the top of this file says. It makes none:
 * a workflow that is not in n8n stays so. A problem with one is said and the run goes on. Each update goes into the
 * run's record (the closing line names it) and is said with --verbose, or at once when it could not be published again.
 * Returns the lines that say what was updated.
 */
export async function syncShipped(c: { client: Client; workflows: any[]; home: string | undefined }, keys: ShippedWorkflow[], o: { version?: string; releases?: Releases } = {}): Promise<string[]> {
  const out: string[] = [];
  for (const key of keys) {
    const template = loadShipped(key);
    const { id } = SHIPPED_WORKFLOWS[key];
    for (const w of await findShipped(c.client, c.workflows, c.home, key, template, o.releases)) {
      const keep: Keep = (t, old) => keptNodes(t, old, id);
      const verdict = judge(w, id, keep, template, o);
      if (verdict.state === 'current') continue;
      if (verdict.state === 'newer') {
        detail(`left alone workflow ${nameAndId(w)}: it is of RPA ${verdict.version}, later than this command's ${PACKAGE_VERSION}`);
        continue;
      }
      if (verdict.state !== 'shipped' && !(await askToUpdate(w, verdict, KEPT))) {
        say(`Kept ${nameAndId(w)} as it is, at version ${versionOf(verdict)}.`);
        continue;
      }
      try {
        const { line, published } = await update(c.client, w, template, keep, versionOf(verdict));
        out.push(line);
        if (published) detail(line);
        else say(line);
        record.changed.push(`${nameAndId(w)} (brought up to version ${PACKAGE_VERSION})`);
        // What a person set that the update could not keep: said at once, with what to do.
        const notes: string[] = [];
        keptNodes(template, w, id, notes);
        for (const n of notes) say(`Note: in ${nameAndId(w)}, ${n}`);
      } catch (err) {
        say(`Note: ${(err as Error).message}. It stays as it is.`);
      }
    }
  }
  return out;
}

/** Every shipped workflow but the import form and the agent entry, which the setup command brings up to date itself. */
export const SYNCED: ShippedWorkflow[] = (Object.keys(SHIPPED_WORKFLOWS) as ShippedWorkflow[]).filter((k) => k !== 'importForm' && k !== 'codingAgentAccess');
