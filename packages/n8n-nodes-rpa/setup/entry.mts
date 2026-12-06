// The agent entry, "RPA: Coding agent access" (templates/coding-agent-access.json): the one RPA workflow a coding agent
// sees through the n8n MCP. The setup command makes it on its first run and brings it up to this version's template on
// every run, on both ways in (n8n's public API and its command line, which share the client), with Available in MCP on.
// What it writes on the entry: the header its trigger's own address asks for (a credential with a random value, made
// once, never printed and kept nowhere else), the credentials the import form uses (the browser, the Site Login, RPA
// Step Verification on Try steps, Import for approval and Check Only; the signing key on Check Only only while the project
// has no RPA Step Verification, the 0.2 layout, and never in a project of bots), the form's One-Time Code Workflow, RPA: Approve by email on Send for approval when it
// finds the one that fits (pickApproval), what it found about approval by email in Set by setup, and there the Site
// Login Import for approval imports with (approve compares the two before it imports). What a person set on the entry
// is kept: its credentials, the trigger's address, and every setting on Try steps and Import for approval but the
// template's wiring (ENTRY_WIRING); each kept option looser than the template's is named (keptLooser). With
// --allow-private-network, Allow Private Network is turned on on both.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CREDENTIALS, SHARE_ACROSS_WORKERS } from '../nodes/Playwright/config.js';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import type { Client } from './n8n-api.mjs';
import { clean } from './n8n-api.mjs';
import { detail, redactor, say, Stop } from './io.mjs';
import { BROWSER, SIGNING, VERIFY } from './options.mjs';
import { ownerProject, type Ref } from './ownership.mjs';
import { approvedStepsValue } from './approved-steps.mjs';
import { codeWorkflowOn, codeWorkflowValue, NODE, settingsWith } from './template.mjs';
import { differenceLines, judge, keptNodes, nameAndId, type Verdict, versionOf, type Workflow } from './sync.mjs';
import { stampOf } from '../nodes/Playwright/shipped-workflows.js';

export const ENTRY_NAME = SHIPPED_WORKFLOWS.codingAgentAccess.name;
/** The entry's name up to 0.2.0: still found, and given ENTRY_NAME when this command writes the entry. */
export const OLD_ENTRY_NAME = SHIPPED_WORKFLOWS.codingAgentAccess.was;
const isEntryName = (name: unknown) => name === ENTRY_NAME || name === OLD_ENTRY_NAME;
/** The credential of the trigger's header: n8n's Header Auth, named for what it is. Its value is never printed. */
export const ENTRY_HEADER = { name: 'RPA agent entry header', type: 'httpHeaderAuth' };
export const ENTRY_NODE = {
  trigger: 'Agent request', tryNode: 'Try steps', importNode: 'Import for approval', check: 'Check the active version', send: 'Send for approval', facts: 'Set by setup',
} as const;
/** The entry's reads of approved steps: each calls RPA: Approved steps, whose id the setup command sets there. */
export const ENTRY_READS = ['Rows of the bot', 'Approved rows', 'Every row'] as const;
/** The approval workflow's names: the template's, or a copy with more in brackets; or the same with the name up to 0.2.0. */
const exactly = (name: string) => name.replace(/[\\^$.*+?()[\]{}|/-]/g, (c) => `\\${c}`);
export const APPROVAL_NAMES = new RegExp(`^(?:${[SHIPPED_WORKFLOWS.approveByEmail.name, SHIPPED_WORKFLOWS.approveByEmail.was].map(exactly).join('|')})(?: \\(.*\\))?$`);
/** The approver the approval-by-email workflow ships with: not an approver. */
const EXAMPLE_APPROVER = 'approver@example.com';

const TEMPLATE_URL = new URL('../templates/coding-agent-access.json', import.meta.url);
export function loadEntryTemplate() {
  return JSON.parse(readFileSync(TEMPLATE_URL, 'utf8'));
}

/** The settings this command writes on the entry: availableInMCP true, the one RPA workflow the MCP sees. */
export const entrySettings = (settings: unknown): Record<string, unknown> => settingsWith(settings, true);

/**
 * What the template wires on Try steps and Import for approval: put back on every run. Every other parameter and option
 * there is the person's: kept as they set it, and filled from the template only when they have none.
 */
export const ENTRY_WIRING = {
  parameters: ['operation', 'source', 'inputFrom', 'runsOn', 'sourceText', 'stepsName', 'startUrl', 'options', SHARE_ACROSS_WORKERS],
  options: ['tryOnly', 'version'],
} as const;
const wired = (list: readonly string[], key: string) => list.includes(key);

const nodeIn = (w: any, name: string) => (Array.isArray(w?.nodes) ? w.nodes.find((n: any) => n?.name === name) : undefined);
const refOf = (c: any): Ref | undefined => (c && c.id !== undefined && c.id !== null && String(c.id) !== '' ? { id: String(c.id), name: String(c.name ?? '') } : undefined);
/** A workflow this command made as the entry: its name and its trigger. */
const isEntry = (w: any) => isEntryName(w?.name) && /\.webhook$/.test(String(nodeIn(w, ENTRY_NODE.trigger)?.type));
/** The entry under another name: its stamp and its trigger. */
const isRenamedEntry = (w: any) => !isEntryName(w?.name) && stampOf(w)?.id === SHIPPED_WORKFLOWS.codingAgentAccess.id && /\.webhook$/.test(String(nodeIn(w, ENTRY_NODE.trigger)?.type));

/**
 * The entry's nodes as `template` has them, with what a person or this command set kept from `old`: what keptNodes keeps
 * (credentials, Set by setup, the workflow on Send for approval and whether it is on), the trigger's address, and every
 * parameter and option on Try steps and Import for approval but the template's wiring (ENTRY_WIRING). What else differs
 * from this version's template was changed in n8n, or is of another version (sync.mts judge).
 */
export function entryKept(template: Workflow, old: Workflow): Record<string, any>[] {
  return keptNodes(template, old, SHIPPED_WORKFLOWS.codingAgentAccess.id).map((n) => {
    const o = nodeIn(old, n.name);
    if (!o || o.type !== n.type) return n;
    if (n.name === ENTRY_NODE.trigger && o.parameters?.path !== undefined) n.parameters.path = o.parameters.path;
    if (n.name === ENTRY_NODE.tryNode || n.name === ENTRY_NODE.importNode) {
      const op = o.parameters && typeof o.parameters === 'object' ? o.parameters : {};
      for (const [key, value] of Object.entries(op)) if (!wired(ENTRY_WIRING.parameters, key)) n.parameters[key] = structuredClone(value);
      const options = { ...n.parameters.options };
      for (const [key, value] of Object.entries(op.options && typeof op.options === 'object' ? op.options : {})) if (!wired(ENTRY_WIRING.options, key)) options[key] = structuredClone(value);
      n.parameters.options = options;
    }
    return n;
  });
}

/**
 * What the run says before it brings an entry that differs from this version's template up to date: what differs, and
 * that this command puts its template back on every run (it owns the entry, whose wiring keeps a coding agent's writes
 * blocked). Empty for an entry that holds this version's template.
 */
export function entryEditedLines(old: Workflow, verdict: Verdict): string[] {
  if (verdict.state === 'newer' || !verdict.edits) return [];
  return [
    verdict.state === 'current'
      ? `The agent entry ${nameAndId(old)} was changed in n8n since RPA ${verdict.version} made it:`
      : `The agent entry ${nameAndId(old)} is ${versionOf(verdict)}, and differs from this version's template:`,
    ...differenceLines(verdict.edits),
    "This run puts this version's nodes and wiring back, as it does on every run: the setup command keeps the agent entry as its template has it, with what you set on Try steps and Import for approval, its credentials and its address. Make your own changes in a copy (npx n8n-nodes-rpa workflow copy-entry).",
  ];
}

/**
 * What the setup command found about approval by email, as Set by setup holds it: with the Site Login the
 * approval-by-email workflow's Sign steps signs for, by id and name (empty for none), so approve sends it only steps
 * imported with that one.
 */
export interface EntryFacts { emailApproval: boolean; approver: string; notifyApprovers: boolean; approvalSiteLoginId: string; approvalSiteLogin: string }

/** The approval workflow setupEntry picked (pickApproval), with its facts: none without one. */
export function approvalFacts(form: any, approval: any): { ref?: Ref; facts: EntryFacts } {
  const notify = nodeIn(form, 'Notify approvers');
  const notifyApprovers = !!notify && notify.disabled !== true && !!notify.credentials && Object.keys(notify.credentials).length > 0;
  if (!approval) return { facts: { emailApproval: false, approver: '', notifyApprovers, approvalSiteLoginId: '', approvalSiteLogin: '' } };
  const settings = nodeIn(approval, 'Settings')?.parameters?.assignments?.assignments;
  const raw = Array.isArray(settings) ? settings.find((a: any) => a?.name === 'approver')?.value : undefined;
  const approver = typeof raw === 'string' && raw.trim() !== '' && !raw.startsWith('=') && raw.trim() !== EXAMPLE_APPROVER ? raw.trim() : '';
  const mails = (Array.isArray(approval.nodes) ? approval.nodes : []).filter((n: any) => /\.emailSend$/.test(String(n?.type)) && n?.disabled !== true);
  const mailReady = mails.length > 0 && mails.every((n: any) => n.credentials && Object.keys(n.credentials).length > 0);
  const signsFor = refOf(nodeIn(approval, NODE.signSteps)?.credentials?.[CREDENTIALS.siteLogin]);
  return {
    ref: { id: String(approval.id), name: String(approval.name) },
    facts: {
      emailApproval: approval.active === true && mailReady && approver !== '', approver, notifyApprovers,
      approvalSiteLoginId: signsFor?.id ?? '', approvalSiteLogin: signsFor?.name ?? '',
    },
  };
}

/**
 * The entry's nodes: this version's template with the credentials and settings `w` gives, keeping what `old` (the entry
 * as it is) has a person may set: credentials on its nodes, every parameter and option on Try steps and Import for
 * approval that is not the template's wiring (ENTRY_WIRING), the trigger's address and webhook id. The One-Time Code
 * Workflow is the entry's own, else the form's; `allowPrivateNetwork` (--allow-private-network) turns that option on. The Site Login is the one --site-login named (`siteLogin`), else the entry's own,
 * else the form's (`formSiteLogin`); the browser the entry's own, else this run's, else the form's. Set by setup gets
 * `facts` and the Site Login Import for approval gets (importSiteLoginId and importSiteLogin, empty for none).
 */
export function entryNodes(old: any | undefined, w: {
  header: Ref;
  /** The signing key for Check Only when there is no verify credential: the 0.2 layout of one project only, never in a project of bots. */
  signing?: Ref;
  browser?: Ref; siteLogin?: Ref; formSiteLogin?: Ref; codeWorkflow?: unknown; approval?: Ref; facts: EntryFacts; allowPrivateNetwork?: boolean;
  /** RPA: Approved steps, which the entry's reads (ENTRY_READS) call: this run's. */
  approvedSteps?: Ref;
  /** The RPA Step Verification the entry checks approvals with and passes on: this run's, else the entry's own. */
  verify?: Ref;
  /** The RPA Redis the form shares its login breaker through (queue mode): carried with Share Login Breaker Across Workers on. */
  redis?: Ref;
  /** --code-workflow: the One-Time Code Workflow it names, set on Try steps and Import for approval in place of any other. */
  namedCodeWorkflow?: Ref;
}): Record<string, any>[] {
  const template = loadEntryTemplate();
  /** The Site Login a node of `template` gets: --site-login's, else the entry's own on that node, else the form's. */
  const siteOf = (n: Record<string, any>) => {
    const o = nodeIn(old, n.name);
    return w.siteLogin ?? (o?.type === n.type ? refOf(o?.credentials?.[CREDENTIALS.siteLogin]) : undefined) ?? w.formSiteLogin;
  };
  // Named in Set by setup: approve compares it with approvalSiteLoginId before Import for approval signs in.
  const imports = entrySiteLogin(old, w.siteLogin, w.formSiteLogin);
  const own: Record<string, string> = { importSiteLoginId: imports?.id ?? '', importSiteLogin: imports?.name ?? '' };
  return template.nodes.map((node: Record<string, any>) => {
    const n: Record<string, any> = structuredClone(node);
    const o = nodeIn(old, n.name);
    const kept = (type: string) => (o?.type === n.type ? refOf(o?.credentials?.[type]) : undefined);
    if (n.name === ENTRY_NODE.trigger) {
      n.webhookId = typeof o?.webhookId === 'string' && o.webhookId ? o.webhookId : randomUUID();
      // Its own address: one nobody guesses, kept once made (a copy of the entry needs another).
      n.parameters.path = typeof o?.parameters?.path === 'string' && o.parameters.path ? o.parameters.path : randomUUID();
      n.credentials = { [ENTRY_HEADER.type]: w.header };
    }
    // RPA Step Verification: this run's, else the one the entry has on the node.
    const verify = w.verify ?? kept(VERIFY.type);
    if (n.name === ENTRY_NODE.tryNode || n.name === ENTRY_NODE.importNode) {
      const browser = kept(BROWSER.type) ?? w.browser;
      const site = siteOf(n);
      // The RPA Redis: the form's, else the entry's own when it shares the breaker across workers.
      const keptRedis = o?.parameters?.[SHARE_ACROSS_WORKERS] === true ? kept(CREDENTIALS.redis) : undefined;
      const redis = w.redis ?? keptRedis;
      const creds = {
        ...(browser ? { [BROWSER.type]: browser } : {}), ...(site ? { [CREDENTIALS.siteLogin]: site } : {}), ...(redis ? { [CREDENTIALS.redis]: redis } : {}),
        ...(verify ? { [VERIFY.type]: verify } : {}),
      };
      if (Object.keys(creds).length) n.credentials = creds;
      if (redis) n.parameters[SHARE_ACROSS_WORKERS] = true;
      // The person's parameters and options win over the template's; the template fills only what they do not have.
      const same = o?.type === n.type;
      const op = same && o.parameters && typeof o.parameters === 'object' ? o.parameters : {};
      for (const [key, value] of Object.entries(op)) if (!wired(ENTRY_WIRING.parameters, key)) n.parameters[key] = structuredClone(value);
      const options = { ...n.parameters.options };
      const oldOptions = op.options && typeof op.options === 'object' ? op.options : {};
      for (const [key, value] of Object.entries(oldOptions)) if (!wired(ENTRY_WIRING.options, key)) options[key] = structuredClone(value);
      if (oldOptions.codeWorkflowId === undefined && w.codeWorkflow !== undefined && w.codeWorkflow !== '') options.codeWorkflowId = structuredClone(w.codeWorkflow);
      // Named by --code-workflow: set, or in place of another one (picked by id as the same workflow, it is kept).
      if (w.namedCodeWorkflow && codeWorkflowOn({ nodes: [{ name: NODE.importSteps, parameters: { options } }] }) !== w.namedCodeWorkflow.id) {
        options.codeWorkflowId = codeWorkflowValue(w.namedCodeWorkflow);
      }
      if (w.allowPrivateNetwork) options.allowPrivateNetwork = true;
      // The workflow Import for approval writes calls RPA: Approved steps: this run's, where none is picked (a person's
      // pick is kept, as on the form). Try steps writes no bot.
      if (n.name === ENTRY_NODE.importNode && w.approvedSteps && (options.approvedStepsWorkflowId === undefined || options.approvedStepsWorkflowId === '')) {
        options.approvedStepsWorkflowId = approvedStepsValue(w.approvedSteps);
      }
      n.parameters.options = options;
    }
    if (n.name === ENTRY_NODE.check) {
      const site = siteOf(n);
      // The entry tries steps, so it holds no key that can approve: Check Only checks with the verify credential. Only a
      // project without one keeps the 0.2 layout, the signing key (the closing lines say to make one); in a project of
      // bots (--profile enterprise) no signing key is given, and Check Only waits for a person to pick the verify one.
      n.credentials = { ...(verify ? { [VERIFY.type]: verify } : w.signing ? { [SIGNING.type]: w.signing } : {}), ...(site ? { [CREDENTIALS.siteLogin]: site } : {}) };
    }
    if (n.name === ENTRY_NODE.send && w.approval) {
      n.parameters.workflowId = { __rl: true, mode: 'list', value: w.approval.id, cachedResultName: w.approval.name };
      delete n.disabled;
    }
    if (w.approvedSteps && (ENTRY_READS as readonly string[]).includes(n.name)) n.parameters.workflowId = approvedStepsValue(w.approvedSteps);
    if (n.name === ENTRY_NODE.facts) {
      for (const a of n.parameters.assignments.assignments) {
        if (a.name in w.facts) a.value = w.facts[a.name as keyof EntryFacts];
        if (a.name in own) a.value = own[a.name];
      }
    }
    return n;
  });
}

/** JSON with every object's keys in one order: n8n's API stores a node's keys in another order than the template. */
function canonical(value: unknown): string {
  const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sorted(value));
}

/** Whether the entry holds these nodes, connections and settings already (nothing to write), whatever their keys' order. */
export function entryHolds(old: any, nodes: unknown, connections: unknown, settings: unknown): boolean {
  const strip = (list: any[]) => list.map(({ id: _id, position: _p, ...rest }) => rest);
  return old?.active === true && canonical(strip(old.nodes ?? [])) === canonical(strip(nodes as any[]))
    && canonical(old.connections) === canonical(connections) && canonical(old.settings) === canonical(settings);
}

/**
 * What a run changed on the entry `old` to make it `nodes`, in words a person reads: approval by email and its
 * approver, where approve sends, the Site Login RPA: Approve by email signs for, and what Try steps tries with (Site
 * Login, browser, One-Time Code Workflow, RPA Redis, Allow Private Network). Anything else is "brought up to this
 * version".
 */
export function entryChanges(old: any, nodes: any[]): string[] {
  const now = { nodes };
  const facts = (w: any): Record<string, unknown> => {
    const list = nodeIn(w, ENTRY_NODE.facts)?.parameters?.assignments?.assignments;
    return Object.fromEntries((Array.isArray(list) ? list : []).map((a: any) => [a?.name, a?.value]));
  };
  const [was, is] = [facts(old), facts(now)];
  const out: string[] = [];
  if ((was.emailApproval === true) !== (is.emailApproval === true)) out.push(`approval by email ${is.emailApproval === true ? 'on' : 'off'}`);
  if (typeof is.approver === 'string' && is.approver !== '' && was.approver !== is.approver) out.push(`approver ${clean(is.approver)}`);
  const send = (w: any) => {
    const n = nodeIn(w, ENTRY_NODE.send);
    return n && n.disabled !== true && n.parameters?.workflowId?.value ? { id: String(n.parameters.workflowId.value), name: String(n.parameters.workflowId.cachedResultName ?? '') } : undefined;
  };
  const [sentTo, sendsTo] = [send(old), send(now)];
  if (sentTo?.id !== sendsTo?.id) out.push(sendsTo ? `approve sends to "${clean(sendsTo.name, sendsTo.id)}"` : 'approve sends nothing by email');
  if (String(was.approvalSiteLoginId ?? '') !== String(is.approvalSiteLoginId ?? '')) {
    out.push(is.approvalSiteLoginId ? `RPA: Approve by email signs for "${clean(is.approvalSiteLogin, String(is.approvalSiteLoginId))}"` : 'RPA: Approve by email signs for no Site Login');
  }
  const [tried, tries] = [nodeIn(old, ENTRY_NODE.tryNode), nodeIn(now, ENTRY_NODE.tryNode)];
  for (const [type, label] of [[CREDENTIALS.siteLogin, 'the Site Login'], [BROWSER.type, 'the RPA Browser'], [CREDENTIALS.redis, 'the RPA Redis']] as const) {
    const [a, b] = [refOf(tried?.credentials?.[type]), refOf(tries?.credentials?.[type])];
    if (a?.id !== b?.id) out.push(b ? `${label} "${clean(b.name, b.id)}"` : `no longer ${label} "${clean(a?.name, a?.id)}"`);
  }
  const code = (n: any) => {
    const raw = n?.parameters?.options?.codeWorkflowId;
    return raw?.__rl === true ? { id: String(raw.value ?? ''), name: String(raw.cachedResultName ?? raw.value ?? '') } : typeof raw === 'string' ? { id: raw, name: raw } : undefined;
  };
  const [codeWas, codeIs] = [code(tried), code(tries)];
  if ((codeWas?.id ?? '') !== (codeIs?.id ?? '')) out.push(codeIs?.id ? `the One-Time Code Workflow "${clean(codeIs.name, codeIs.id)}"` : 'no One-Time Code Workflow');
  if (tried?.parameters?.options?.allowPrivateNetwork !== true && tries?.parameters?.options?.allowPrivateNetwork === true) out.push('Allow Private Network on');
  return out.length ? out : ['brought up to this version'];
}

/**
 * The options a person set on Try steps and Import for approval that the rebuilt entry keeps (entryNodes) and that are
 * looser than the template's security defaults, one line each: Sign-Ins Per Hour 0 (no limit) or higher than the
 * template's, Debug Trace other than Never, Allow Private Network on (unless this run's --allow-private-network turned it
 * on), AI Repair on Try steps, and sites in Also Allow These Sites. Each line names the nodes that carry it.
 */
export function keptLooser(nodes: any[], o: { allowPrivateNetwork?: boolean } = {}): string[] {
  const template = loadEntryTemplate();
  const TRACE: Record<string, string> = { never: 'Never', onFailure: 'On Failure', always: 'Always' };
  const found = new Map<string, string[]>();
  const note = (line: string, node: string) => found.set(line, [...(found.get(line) ?? []), node]);
  for (const name of [ENTRY_NODE.tryNode, ENTRY_NODE.importNode]) {
    const n = nodeIn({ nodes }, name);
    const t = nodeIn(template, name);
    if (!n || !t) continue;
    const opts = n.parameters?.options ?? {};
    const def = t.parameters?.options ?? {};
    const limit = Number(opts.signInsPerHour);
    const defLimit = Number(def.signInsPerHour);
    if (opts.signInsPerHour !== undefined && Number.isFinite(limit) && Number.isFinite(defLimit) && (limit === 0 || limit > defLimit)) {
      note(`Sign-Ins Per Hour ${limit}${limit === 0 ? ', no limit' : ''} (the template has ${defLimit})`, name);
    }
    const trace = opts.saveTrace ?? 'onFailure';
    if (trace !== (def.saveTrace ?? 'onFailure')) note(`Debug Trace ${TRACE[String(trace)] ?? clean(String(trace))} (the template has ${TRACE[String(def.saveTrace)] ?? 'On Failure'})`, name);
    if (opts.allowPrivateNetwork === true && def.allowPrivateNetwork !== true && !o.allowPrivateNetwork) note('Allow Private Network on (the template has it off)', name);
    if (name === ENTRY_NODE.tryNode && n.parameters?.aiRepair === true && t.parameters?.aiRepair !== true) note('AI Repair on (the template has it off)', name);
    const hosts = typeof opts.allowedHosts === 'string' ? opts.allowedHosts.split(',').map((h: string) => h.trim()).filter(Boolean) : [];
    if (hosts.length && !def.allowedHosts) note(`Also Allow These Sites ${hosts.map((h: string) => clean(h)).join(', ')} (the template has none)`, name);
  }
  return [...found].map(([line, on]) => `  Kept on the agent entry (${on.join(', ')}), as set there: ${line}.`);
}

/** The Site Login the entry's Import for approval gets (entryNodes): --site-login's, else the entry's own there, else the form's. */
function entrySiteLogin(old: any, site: Ref | undefined, formSite: Ref | undefined): Ref | undefined {
  const o = nodeIn(old, ENTRY_NODE.importNode);
  const own = o?.type === nodeIn(loadEntryTemplate(), ENTRY_NODE.importNode)?.type ? refOf(o?.credentials?.[CREDENTIALS.siteLogin]) : undefined;
  return site ?? own ?? formSite;
}

/**
 * The approval workflow for the entry's Send for approval, the first of: the one the form's Approve steps picks; the
 * one Send for approval names already (the person's choice); of the project's workflows named as RPA: Approve by email
 * (or its 0.2.0 name), the one whose Sign steps signs for `site` (the Site Login Import for approval imports with, none
 * for none); the project's only one. Each must be in n8n and not archived. When several fit and none is picked, `tie`
 * names them and approval stays off.
 */
async function pickApproval(c: { client: Client; form: any; workflows: any[] }, old: any, mine: (w: any) => boolean, site: Ref | undefined): Promise<{ approval?: any; tie?: Ref[] }> {
  const live = async (id: unknown) => {
    if (typeof id !== 'string' || id === '') return undefined;
    const r = await c.client.api('GET', `/workflows/${encodeURIComponent(id)}`);
    return r.status === 200 && r.json?.isArchived !== true && Array.isArray(r.json?.nodes) ? r.json : undefined;
  };
  for (const id of [nodeIn(c.form, 'Approve steps')?.parameters?.workflowId?.value, nodeIn(old, ENTRY_NODE.send)?.parameters?.workflowId?.value]) {
    const w = await live(id);
    if (w) return { approval: w };
  }
  const fits: any[] = [];
  for (const w of c.workflows.filter((x) => mine(x) && APPROVAL_NAMES.test(String(x?.name ?? '')))) {
    const full = await live(String(w.id));
    if (full) fits.push(full);
  }
  if (fits.length <= 1) return { approval: fits[0] };
  const signsFor = (w: any) => refOf(nodeIn(w, NODE.signSteps)?.credentials?.[CREDENTIALS.siteLogin])?.id ?? '';
  const forSite = fits.filter((w) => signsFor(w) === (site?.id ?? ''));
  if (forSite.length === 1) return { approval: forSite[0] };
  return { tie: (forSite.length ? forSite : fits).map((w) => ({ id: String(w.id), name: String(w.name) })) };
}

/** What a run says when several approval workflows fit the entry and it picked none: which, and that the person picks. */
export function approvalTie(tie: Ref[]): string {
  const names = tie.map((w) => `"${clean(w.name, w.id)}" (id ${clean(w.id)})`);
  const list = `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `  Approval by email: ${tie.length} workflows fit the agent entry, ${list}, so this run picked none. Pick one in the agent entry's "Send for approval" in n8n, then run this again.`;
}

/**
 * Makes or updates the entry in the project `home` and publishes it. `form` is the import form this run ended with (its
 * Site Login, browser, One-Time Code Workflow, Approve steps and Notify approvers say what the entry gets), `site` the
 * Site Login --site-login named. Returns the entry, or throws Stop: the caller says so and the form stays set up.
 * Without `signing` (the entry in a project of bots), no node gets the signing key and one the entry held is taken off.
 */
export async function setupEntry(c: {
  client: Client; credentials: any[]; workflows: any[]; home: string | undefined; projectId: string | undefined;
  /** The signing key Check Only falls back on without a verify credential: only in the one-project (0.2) layout. */
  signing?: Ref; verify?: Ref; browser?: Ref; site?: Ref; form: Record<string, any>;
  /** --allow-private-network (or --sample-site): Allow Private Network on, on Try steps and Import for approval. */
  allowPrivateNetwork?: boolean;
  /** --code-workflow: the One-Time Code Workflow it names, on Try steps and Import for approval in place of any other. */
  codeWorkflow?: Ref;
  /** RPA: Approved steps, as setupApprovedSteps made or found it: the entry's reads call it. */
  approvedSteps?: Ref;
}): Promise<{
  id: string; name: string; made: boolean; changed: boolean; changes: string[];
  /** keptLooser: what a person set there that is looser than the template. */ kept: string[];
  /** approvalTie: several approval workflows fit and this run picked none; the person picks one. */ note?: string;
  /** The name up to 0.2.0 this run renamed the entry from. */ renamedFrom?: string;
  /** Without `signing`: the signing key the entry held on Check Only, taken off by this run. */ tookSigning?: Ref;
  /** Without `signing`: Check Only has no RPA Step Verification, so a person picks one. */ needsVerify?: boolean;
}> {
  const { client, home } = c;
  const mine = (w: any) => w?.isArchived !== true && (!home || ownerProject(w, 'workflow') === home);
  const newest = (a: any, b: any) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));
  const listed = c.workflows.filter((w) => mine(w) && isEntryName(w?.name)).sort(newest);
  let old: any;
  for (const w of listed) {
    const r = await client.api('GET', `/workflows/${encodeURIComponent(String(w.id))}`);
    if (r.status === 200 && isEntry(r.json) && r.json.isArchived !== true) {
      old = r.json;
      break;
    }
  }
  // None of its names: the entry renamed in n8n, by its stamp (a copy for another Site Login has one too, so only when
  // the project has exactly one).
  if (!old) {
    const stamped = c.workflows.filter((w) => mine(w) && isRenamedEntry(w));
    if (stamped.length === 1) {
      const r = await client.api('GET', `/workflows/${encodeURIComponent(String(stamped[0].id))}`);
      if (r.status === 200 && isRenamedEntry(r.json) && r.json.isArchived !== true) old = r.json;
    }
  }
  const template = loadEntryTemplate();
  const verdict = old ? judge(old, entryKept, template) : undefined;
  // Made by a later version than this command's: left as it is.
  if (old && verdict?.state === 'newer') {
    return {
      id: String(old.id), name: String(old.name), made: false, changed: false, changes: [], kept: [],
      note: `  The agent entry ${nameAndId(old)} is of RPA ${verdict.version}, later than this command's: it was not changed.`,
    };
  }
  const edited = old && verdict ? entryEditedLines(old, verdict) : [];
  // The header: the one on the entry's trigger when this project owns it, else a new one with a random value.
  const onTrigger = refOf(nodeIn(old, ENTRY_NODE.trigger)?.credentials?.[ENTRY_HEADER.type]);
  const ours = onTrigger && c.credentials.find((x) => String(x?.id) === onTrigger.id && x?.type === ENTRY_HEADER.type && (!home || ownerProject(x, 'credential') === home));
  let header: Ref;
  if (ours) {
    header = { id: String(ours.id), name: String(ours.name) };
  } else {
    const value = `Bearer ${randomBytes(32).toString('base64url')}`;
    redactor.add(value);
    const r = await client.api('POST', '/credentials', { name: ENTRY_HEADER.name, type: ENTRY_HEADER.type, data: { name: 'Authorization', value }, ...(c.projectId ? { projectId: c.projectId } : {}) });
    if ((r.status !== 200 && r.status !== 201) || !r.json?.id) throw new Stop(`Could not create the credential "${ENTRY_HEADER.name}" (${client.reason(r)}).`);
    header = { id: String(r.json.id), name: ENTRY_HEADER.name };
    detail(`created  credential "${ENTRY_HEADER.name}" (id ${clean(header.id)}): the header the agent entry's own address asks for, a random value nobody keeps`);
  }
  const formImport = nodeIn(c.form, NODE.importSteps);
  const formSiteLogin = refOf(formImport?.credentials?.[CREDENTIALS.siteLogin]);
  const { approval, tie } = await pickApproval(c, old, mine, entrySiteLogin(old, c.site, formSiteLogin));
  const { ref: approvalRef, facts } = approvalFacts(c.form, approval);
  const formRedis = refOf(formImport?.credentials?.[CREDENTIALS.redis]);
  // As the setup command keeps it on the form (template.mts updatedNodes): with the switch on, or on a version 1 node.
  const formSharesRedis = formImport?.parameters?.[SHARE_ACROSS_WORKERS] === true || formImport?.typeVersion < 2;
  const nodes = entryNodes(old, {
    header, ...(c.signing ? { signing: c.signing } : {}), ...(c.verify ? { verify: c.verify } : {}), browser: c.browser ?? refOf(formImport?.credentials?.[BROWSER.type]),
    ...(c.site ? { siteLogin: c.site } : {}), formSiteLogin,
    codeWorkflow: formImport?.parameters?.options?.codeWorkflowId, ...(approvalRef ? { approval: approvalRef } : {}), facts,
    ...(c.allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
    ...(formRedis && formSharesRedis ? { redis: formRedis } : {}),
    ...(c.codeWorkflow ? { namedCodeWorkflow: c.codeWorkflow } : {}),
    ...(c.approvedSteps ? { approvedSteps: c.approvedSteps } : {}),
  });
  const settings = entrySettings(old?.settings ?? template.settings);
  // In a project of bots: the signing key an entry held on Check Only goes, and without a verify credential a person
  // picks one (Check Only has no key until then).
  const checkNow = nodes.find((n) => n.name === ENTRY_NODE.check);
  const heldSigning = c.signing ? undefined : refOf(nodeIn(old, ENTRY_NODE.check)?.credentials?.[SIGNING.type]);
  const lacks = { ...(heldSigning ? { tookSigning: heldSigning } : {}), ...(!c.signing && !checkNow?.credentials?.[VERIFY.type] ? { needsVerify: true } : {}) };
  // Only an entry that was there has options a person set.
  const kept = old ? keptLooser(nodes, { allowPrivateNetwork: c.allowPrivateNetwork }) : [];
  const note = tie ? approvalTie(tie) : undefined;
  // An entry of its name up to 0.2.0 gets this version's name in the same write that brings it up to date, or in a
  // write of its own; never when the project has another workflow of that name.
  const renamedFrom = old && old.name === OLD_ENTRY_NAME && !c.workflows.some((x) => mine(x) && x?.name === ENTRY_NAME) ? String(old.name) : undefined;
  const holds = !!old && entryHolds(old, nodes, template.connections, settings);
  if (old && holds && !renamedFrom) {
    detail(`reused   workflow "${clean(old.name, old.id)}" (id ${clean(old.id)}): the agent entry, as this version's template has it`);
    return { id: String(old.id), name: String(old.name), made: false, changed: false, changes: [], kept, ...(note ? { note } : {}), ...lacks };
  }
  for (const line of edited) say(line);
  let w: any;
  if (old) {
    const name = renamedFrom ? ENTRY_NAME : old.name;
    const r = await client.api('PUT', `/workflows/${encodeURIComponent(String(old.id))}`, { name, nodes, connections: template.connections, settings });
    if (r.status !== 200 || !r.json?.id) throw new Stop(`Could not update the workflow "${clean(old.name, old.id)}" (id ${clean(old.id)}) (${client.reason(r)}).`);
    w = r.json;
    detail(`updated  workflow "${clean(name, old.id)}" (id ${clean(old.id)}): the agent entry, ${holds ? 'renamed' : "with this version's template"}`);
  } else {
    const r = await client.api('POST', '/workflows', { name: ENTRY_NAME, nodes, connections: template.connections, settings, ...(c.projectId ? { projectId: c.projectId } : {}) });
    if ((r.status !== 200 && r.status !== 201) || !r.json?.id) throw new Stop(`Could not create the workflow "${ENTRY_NAME}" (${client.reason(r)}).`);
    w = r.json;
    detail(`created  workflow "${ENTRY_NAME}" (id ${clean(w.id)}): the agent entry`);
  }
  const p = await client.api('POST', `/workflows/${encodeURIComponent(String(w.id))}/activate`, typeof w.versionId === 'string' ? { versionId: w.versionId } : undefined);
  if (p.status !== 200 || p.json?.active !== true) throw new Stop(`The workflow "${clean(w.name, w.id)}" (id ${clean(w.id)}) is in n8n but not published (${client.reason(p)}). Open it in n8n and click Publish, or run this again.`);
  if (!approvalRef && !tie) detail(`         without approval by email: this project has no RPA: Approve by email the form picks or one of that name, so approve answers needsForm`);
  return {
    id: String(w.id), name: String(w.name ?? ENTRY_NAME), made: !old, changed: !!old && !holds, changes: old && !holds ? entryChanges(old, nodes) : [], kept,
    ...(renamedFrom ? { renamedFrom } : {}), ...(note ? { note } : {}), ...lacks,
  };
}

/** The closing line about the entry: its id, for the person to give the agent. */
export const entryLine = (e: { id: string; name?: string }) => `  Agent entry: "${clean(e.name ?? ENTRY_NAME, e.id)}" (id ${clean(e.id)}), for a coding agent through the n8n MCP (the only RPA workflow it sees).`;
/** When the entry could not be set up: the form is set up all the same. */
export const entryFailed = (why: string) => `Note: the agent entry "${ENTRY_NAME}" was not set up (${why}). The import form is ready; run this again to make the entry.`;
