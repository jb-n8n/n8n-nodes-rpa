// The template "RPA: Import and approve a bot" (the import form): its nodes with this run's settings and credentials,
// the form's address and name, and how a workflow in n8n differs from this version's template. No request is made here.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { clean } from './n8n-api.mjs';
import { Stop } from './io.mjs';
import { BROWSER, CONTROL, type Options, RUNNER, SIGNING, VERIFY, WORKFLOW_NAME } from './options.mjs';
import { ownerProject, type Ref } from './ownership.mjs';
import { TEMPLATE_010 } from './template-010.mjs';

/** A workflow name as an exact pattern, with the date --new-workflow may add. */
const DATED = String.raw`(?: \(\d{4}-\d{2}-\d{2}(?: \d{2}-\d{2})?\))?$`;
const exactly = (name: string) => name.replace(/[\\^$.*+?()[\]{}|/-]/g, (c) => `\\${c}`);
/** Any of these names as an exact pattern, each with the date --new-workflow may add. */
export const namesFor = (...bases: string[]) => new RegExp(`^(?:${bases.map(exactly).join('|')})${DATED}`);

/** The form's name up to 0.2.0: still found, and given WORKFLOW_NAME when this command writes the form (renamedForm). */
export const OLD_WORKFLOW_NAME = SHIPPED_WORKFLOWS.importForm.was;
// The template's name, or the dated name --new-workflow gives; or the same with the name up to 0.2.0.
export const WORKFLOW_NAMES = namesFor(WORKFLOW_NAME, OLD_WORKFLOW_NAME);
/** n8n's longest workflow name. */
const MAX_NAME = 128;
/**
 * The name a form of the name up to 0.2.0 gets (that name, a Site Login's or a dated one, with the new name in front),
 * or undefined: for a form of another name, and for one whose new name n8n would refuse as too long (it keeps its
 * name).
 */
export function renamedForm(name: string): string | undefined {
  if (name !== OLD_WORKFLOW_NAME && !name.startsWith(`${OLD_WORKFLOW_NAME} (`)) return undefined;
  const renamed = `${WORKFLOW_NAME}${name.slice(OLD_WORKFLOW_NAME.length)}`;
  return renamed.length <= MAX_NAME ? renamed : undefined;
}
/** Whether a workflow's name starts with the form's name, or the form's name up to 0.2.0. */
export const startsAsForm = (name: string) => name.startsWith(WORKFLOW_NAME) || name.startsWith(OLD_WORKFLOW_NAME);

const TEMPLATE_URL = new URL('../templates/import-and-approve-a-bot.json', import.meta.url);

// The template's nodes that take what this command makes.
export const NODE = { form: 'Import a bot', importSteps: 'Import steps', signSteps: 'Sign steps' };
/**
 * The node that serves the step editor page, at its Path. The template ships it with neither a path nor a webhook id, so
 * that n8n's editor gives each copy imported in it an address of its own (n8n 2.45 keeps a Webhook node's path on import,
 * so two copies of one path would not both publish). This command gives each copy it makes a new one (editorAddress).
 */
export const EDITOR_NODE = 'Step editor';
/**
 * The Step editor node `n` with an address: the one `old` (that node in the workflow in n8n) has, its webhook id when
 * it has no path (where n8n serves it then), else a new one, as its webhook id and its path.
 */
export function editorAddress(n: Record<string, any>, old?: Record<string, any>): void {
  if (n.name !== EDITOR_NODE || !/\.webhook$/.test(String(n.type))) return;
  const had = old && old.type === n.type ? String(old.parameters?.path ?? '').trim() || String(old.webhookId ?? '') : '';
  const path = had || randomUUID();
  if (!n.webhookId) n.webhookId = old?.webhookId || path;
  n.parameters = { ...n.parameters, path };
}
/** The node that mails the approvers for every signed version: off in the template, until a person picks a mail account. */
const NOTIFY = 'Notify approvers';

/** A workflow's own settings (n8n's default order when it has none), with Available in MCP as this command sets it. */
export const settingsWith = (settings: unknown, availableInMCP: boolean): Record<string, unknown> => ({
  ...(settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : { executionOrder: 'v1' }), availableInMCP,
});
/**
 * The settings this command writes on a form: availableInMCP false. An agent connected through n8n's MCP then does not
 * see the form that signs, so it cannot change it or run it with a pinned review page. Set on every write, on both ways
 * in (n8n's public API, where n8n may otherwise expose new workflows to the MCP, and its command line).
 */
export const formSettings = (settings: unknown): Record<string, unknown> => settingsWith(settings, false);

export function loadTemplate() {
  const t = JSON.parse(readFileSync(TEMPLATE_URL, 'utf8'));
  for (const name of Object.values(NODE)) {
    if (!t.nodes.some((n: { name: string }) => n.name === name)) throw new Stop(`The template ${WORKFLOW_NAME} has no node "${name}": this package is broken, reinstall it.`);
  }
  return t;
}

/**
 * The form's readable address, /form/rpa-import, typed on the Windows machine by hand. n8n 2.45's Form Trigger (2.2 and
 * later) takes it as Options → Form Path; without one the address is the node's webhook id. The form's sign-in (n8n's
 * or Basic Auth) is what protects it, not its address, and the pages after it keep their own signed addresses.
 */
export const FORM_PATH = 'rpa-import';
/** The Form Path a workflow's form trigger answers at (Options → Form Path, or the older Form Path field), or ''. */
export const formPathOf = (node: any): string => String(node?.parameters?.options?.path || node?.parameters?.path || '').trim().replace(/^\/+|\/+$/g, '');
/**
 * Why /form/rpa-import cannot be this form's, or undefined when no form n8n lists uses it: a workflow (published or not,
 * as publishing it would take the address) with a form trigger at that path. One whose nodes n8n does not list counts as
 * using it, since this run cannot tell.
 */
export function formPathTaken(workflows: any[], path: string): string | undefined {
  for (const w of workflows) {
    // An archived workflow cannot be published until someone restores it: n8n does not count it, nor does this.
    if (w?.isArchived === true) continue;
    if (!Array.isArray(w?.nodes)) return `n8n does not list the nodes of the workflow "${clean(w?.name, w?.id)}" (id ${clean(w?.id)})`;
    if (w.nodes.some((n: any) => /\.formTrigger$/.test(String(n?.type)) && formPathOf(n).toLowerCase() === path)) {
      return `the workflow "${clean(w.name, w.id)}" (id ${clean(w.id)}) has a form at /form/${path}`;
    }
  }
  return undefined;
}

/**
 * A Site Login's own form (--new-workflow --site-login): the workflow "RPA: Import and approve a bot (<Site Login>)",
 * its form titled for that Site Login, at /form/rpa-import-<slug>. n8n's workflow names are at most 128 characters: the
 * Site Login's name is cut so that the dated name still fits.
 */
const siteNamed = (base: string, siteLogin: string, cut: number) => `${base} (${siteLogin.length > cut ? `${siteLogin.slice(0, cut - 1)}…` : siteLogin})`;
export const siteFormName = (siteLogin: string) => siteNamed(WORKFLOW_NAME, siteLogin, 70);
/**
 * A Site Login's own form by its name, or by the name it had up to 0.2.0, with the Site Login's name cut at 80 as it
 * was then (renamedForm keeps that cut).
 */
export const siteFormNames = (siteLogin: string) => namesFor(siteFormName(siteLogin), siteNamed(WORKFLOW_NAME, siteLogin, 80), siteNamed(OLD_WORKFLOW_NAME, siteLogin, 80));
export const siteFormTitle = (siteLogin: string) => `Import a bot for ${siteLogin}`;
/** The Site Login's name as the last part of an address: lowercase letters and digits joined by "-", at most 40; '' when none. */
export function siteSlug(siteLogin: string): string {
  const words = siteLogin.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.join('-').slice(0, 40).replace(/-+$/, '');
}

/** The form trigger's Authentication for each --form-login. */
export const FORM_AUTH = { n8n: 'n8nUserAuth', basic: 'basicAuth' } as const;
/** How a workflow's form signs people in: its trigger's Authentication (a form saved without one has none). */
export const formAuthentication = (workflow: any): unknown => workflow?.nodes?.find((n: any) => n?.name === NODE.form)?.parameters?.authentication;

/**
 * The template's nodes, with the approver on the allowlist and an address for each form page; no credentials. With
 * --form-login basic the form asks for Basic Auth (Sign steps then takes Approved By: its Approver follows the form).
 * With --allow-private-network, Import steps has Options → Allow Private Network on. With formPath, the form answers at
 * /form/<formPath> instead of its webhook id. With formTitle (a Site Login's own form), the form shows that title.
 */
export function templateNodes(approver: string, formLogin: Options['formLogin'], allowPrivateNetwork: boolean, formPath?: string, formTitle?: string): Record<string, any>[] {
  return loadTemplate().nodes.map((node: Record<string, any>) => {
    const n: Record<string, any> = { ...node, parameters: { ...node.parameters } };
    delete n.credentials;
    // --allow-private-network: a typed true (Import Steps refuses an expression there).
    if (n.name === NODE.importSteps && allowPrivateNetwork) n.parameters.options = { ...n.parameters.options, allowPrivateNetwork: true };
    // The form's address is its webhook id: n8n's editor gives one on import, the API does not.
    if (/\.(formTrigger|form)$/.test(n.type) && !n.webhookId) n.webhookId = randomUUID();
    editorAddress(n);
    if (n.name === NODE.signSteps) n.parameters.approverAllowlist = approver;
    if (n.name === NODE.form && formLogin === 'basic') {
      delete n.parameters.requireExecuteAccess;
      n.parameters.authentication = FORM_AUTH.basic;
    }
    if (n.name === NODE.form && formPath) n.parameters.options = { ...n.parameters.options, path: formPath };
    if (n.name === NODE.form && formTitle) n.parameters.formTitle = formTitle;
    return n;
  });
}

/**
 * The nodes with this run's credentials set on the nodes that use them. RPA Step Signing goes on Sign steps only, with
 * RPA Step Verification beside it (Check Only checks a stored approval with it, as a run does). Import steps gets the
 * verify credential and the desktop runner in its two "only passed on to the workflow file" slots: it never reads them,
 * it copies their id and name into the workflow file the form hands over, so that file needs nothing picked and its Run
 * steps holds no key that can approve. The Site Login (--site-login) goes on Import steps and Sign steps, which both use it.
 * RPA Control (--control) goes in Import steps' "only passed on" slot too, with its pool (--control-pool) in Options →
 * Pool Name for the Workflow File: the workflow file's desktop Run steps then go Through RPA Control to that pool.
 */
export function wire(nodes: Record<string, any>[], refs: { form?: Ref; signing: Ref; verify?: Ref; browser?: Ref; runner?: Ref; siteLogin?: Ref; control?: Ref }, controlPool?: string) {
  const site = refs.siteLogin ? { [CREDENTIALS.siteLogin]: refs.siteLogin } : {};
  const verify = refs.verify ? { [VERIFY.type]: refs.verify } : {};
  return nodes.map((node) => {
    const n = { ...node };
    if (n.name === NODE.form && refs.form) n.credentials = { httpBasicAuth: refs.form };
    if (n.name === NODE.signSteps) n.credentials = { [SIGNING.type]: refs.signing, ...site, ...verify };
    if (n.name === NODE.importSteps) {
      n.credentials = {
        ...(refs.browser ? { [BROWSER.type]: refs.browser } : {}), ...site, ...verify, ...(refs.runner ? { [RUNNER.type]: refs.runner } : {}),
        ...(refs.control ? { [CONTROL.type]: refs.control } : {}),
      };
      if (refs.control && controlPool) n.parameters = { ...n.parameters, options: { ...n.parameters?.options, [HAND_OVER_POOL]: controlPool } };
    }
    return n;
  });
}

/** Import steps' Options → Pool Name for the Workflow File: the pool the workflow file's desktop Run steps go to. */
export const HAND_OVER_POOL = 'handOverPool';
/** The pool Import steps hands over, or undefined. */
export function handOverPoolOn(workflow: any): string | undefined {
  const raw = nodeOfTemplate(workflow, NODE.importSteps)?.parameters?.options?.[HAND_OVER_POOL];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** Import steps' Options → One-Time Code Workflow as the picker saves a workflow chosen from its list. */
export const codeWorkflowValue = (ref: Ref) => ({ __rl: true, mode: 'list', value: ref.id, cachedResultName: ref.name });
/** The id of the workflow picked in Import steps' Options → One-Time Code Workflow, or undefined. */
export function codeWorkflowOn(workflow: any): string | undefined {
  const raw = nodeOfTemplate(workflow, NODE.importSteps)?.parameters?.options?.codeWorkflowId;
  const id = typeof raw === 'string' ? raw : raw?.__rl === true ? raw.value : undefined;
  return typeof id === 'string' && id.trim() ? id.trim() : undefined;
}
const nodeOfTemplate = (workflow: any, name: string) => (Array.isArray(workflow?.nodes) ? workflow.nodes.find((n: any) => n?.name === name) : undefined);

/**
 * --code-workflow: the one workflow of the project (`home`; any visible one when n8n does not say the project) with
 * exactly this name, not archived, that starts with an Execute Workflow Trigger. Stops, before anything is made, when
 * there is none, several, or it is not a code workflow. `published` says whether it is published.
 */
export function codeWorkflowRef(workflows: any[], name: string, home: string | undefined): { ref: Ref; published: boolean } {
  const named = workflows.filter((w) => w?.isArchived !== true && w?.name === name);
  const ours = home ? named.filter((w) => ownerProject(w, 'workflow') === home) : named;
  if (!ours.length) {
    throw new Stop(`--code-workflow: your project has no workflow named "${clean(name)}"${named.length ? ' (another project has one, which is not used)' : ''}. Import packages/n8n-nodes-rpa/templates/one-time-sign-in-code.json, set it up as its notes say, publish it, and give its name. Nothing was changed.`, 2);
  }
  if (ours.length > 1) throw new Stop(`--code-workflow: your project has ${ours.length} workflows named "${clean(name)}". Rename all but one. Nothing was changed.`, 2);
  const w = ours[0];
  if (Array.isArray(w.nodes) && !w.nodes.some((n: any) => n?.type === 'n8n-nodes-base.executeWorkflowTrigger')) {
    throw new Stop(`--code-workflow: "${clean(name)}" has no Execute Workflow Trigger, so the RPA node cannot run it for a code. Give the name of your One-Time Code Workflow (imported from RPA: One-time sign-in code). Nothing was changed.`, 2);
  }
  return { ref: { id: String(w.id), name: String(w.name) }, published: w.active === true };
}

/** The first way a workflow's nodes differ from the template's by name and type, in words that repeat no value; undefined when none. */
export function structuralDifference(workflow: any): string | undefined {
  const want = new Map<string, string>(loadTemplate().nodes.map((n: any) => [n.name, n.type]));
  const have = new Map<string, string>((Array.isArray(workflow?.nodes) ? workflow.nodes : []).map((n: any) => [String(n?.name), String(n?.type)]));
  for (const [name, type] of want) {
    if (!have.has(name)) return `it has no node "${name}"`;
    if (have.get(name) !== type) return `its node "${name}" is not a ${type} node`;
  }
  for (const name of have.keys()) if (!want.has(name)) return `it has a node "${clean(name)}" that the template does not have`;
  return undefined;
}

/** Why a workflow cannot be relied on: a credential on a node that is not of that node's credential type in this run's project. */
export function credentialProblem(workflow: any, credentials: any[], home: string, also?: string): string | undefined {
  // `also`: a second project whose credentials the form may hold (setup --profile enterprise: "RPA bots").
  for (const n of Array.isArray(workflow?.nodes) ? workflow.nodes : []) {
    for (const [type, ref] of Object.entries((n?.credentials ?? {}) as Record<string, any>)) {
      const c = credentials.find((x) => x?.id !== undefined && String(x.id) === String(ref?.id));
      if (!c) return `a credential on "${clean(n.name)}" is not one this run can see`;
      if (c.type !== type) return `a credential on "${clean(n.name)}" (id ${clean(c.id)}) is not of the type ${clean(type)}`;
      const owner = ownerProject(c, 'credential');
      if (owner !== home && (also === undefined || owner !== also)) return `a credential on "${clean(n.name)}" (id ${clean(c.id)}) belongs to another project or user`;
    }
  }
  return undefined;
}

/** The template's nodes every form this command makes has, by name and type: a workflow without them is not one it made. */
const OWN_NODES: [string, RegExp][] = [[NODE.form, /\.formTrigger$/], [NODE.importSteps, /^n8n-nodes-rpa\.playwright$/], [NODE.signSteps, /^n8n-nodes-rpa\.playwright$/]];
export const isOwnForm = (w: any) => Array.isArray(w?.nodes) && OWN_NODES.every(([name, type]) => w.nodes.some((n: any) => n?.name === name && type.test(String(n?.type))));

/**
 * Whether a value the template sets is what the workflow holds: every key the template gives has the same value, lists
 * have the same length. A key the workflow does not have counts as held: n8n's editor leaves out a parameter that has its
 * default value when it saves a workflow.
 */
function holds(have: unknown, want: unknown): boolean {
  if (have === undefined) return true;
  if (Array.isArray(want)) return Array.isArray(have) && have.length === want.length && want.every((w, i) => holds(have[i], w));
  if (want && typeof want === 'object') {
    return !!have && typeof have === 'object' && !Array.isArray(have) && Object.entries(want).every(([k, v]) => holds((have as Record<string, unknown>)[k], v));
  }
  return have === want;
}

/** A workflow's connections as a set of "from|output|index|to|input|index" lines, so that their order does not count. */
function edges(connections: any): Set<string> {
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

/** How a form this command made differs from this version's template, by node name. `older`: at an older node version. */
export interface Changes { added: string[]; removed: string[]; changed: string[]; older: string[]; connections: boolean }

/**
 * The workflow's nodes as this version's template has them, keeping what the person set: the Approver Allowlist, the
 * form's sign-in (Authentication, Require Execute Permission), its address (Form Path, and every form node's webhook id,
 * its address without one) and title, every credential picked on a node, Allow Private Network, the One-Time Code
 * Workflow and its timeout and the Pool Name for the Workflow File on Import steps, the values of the template's Settings node and the workflow picked on
 * Approve steps (both set for approval by email), whether Approve steps is on (with a workflow picked), and whether
 * Notify approvers is on, with its sender. The step editor's address (editorAddress) is kept too, or made.
 */
export function updatedNodes(workflow: any, template: { nodes: Record<string, any>[] } = loadTemplate()): Record<string, any>[] {
  const old = new Map<string, any>((workflow.nodes as any[]).map((n) => [String(n?.name), n]));
  return template.nodes.map((node: Record<string, any>) => {
    const n: Record<string, any> = structuredClone(node);
    delete n.credentials;
    const o = old.get(n.name);
    if (o?.webhookId) n.webhookId = o.webhookId;
    if (/\.(formTrigger|form)$/.test(n.type) && !n.webhookId) n.webhookId = randomUUID();
    editorAddress(n, o);
    if (!o) return n;
    if (o.credentials && o.type === n.type) n.credentials = structuredClone(o.credentials);
    const op = o.parameters ?? {};
    const p = n.parameters;
    if (n.name === NODE.signSteps && op.approverAllowlist !== undefined) p.approverAllowlist = op.approverAllowlist;
    if (n.name === NODE.form) {
      for (const key of ['authentication', 'requireExecuteAccess', 'formTitle']) {
        if (op[key] === undefined) delete p[key];
        else p[key] = op[key];
      }
      p.options = { ...p.options };
      if (op.options?.path === undefined) delete p.options.path;
      else p.options.path = op.options.path;
    }
    if (n.name === NODE.importSteps && op.options?.allowPrivateNetwork !== undefined) p.options = { ...p.options, allowPrivateNetwork: op.options.allowPrivateNetwork };
    // The One-Time Code Workflow picked on Import steps, its timeout, and the Approved Steps Workflow stay as they were.
    if (n.name === NODE.importSteps) {
      for (const key of ['codeWorkflowId', 'codeTimeout', 'approvedStepsWorkflowId', HAND_OVER_POOL]) if (op.options?.[key] !== undefined) p.options = { ...p.options, [key]: structuredClone(op.options[key]) };
    }
    // An RPA Redis picked on Import steps stays in use: from node version 2 its slot shows only with this switch on.
    if (n.name === NODE.importSteps && n.typeVersion >= 2 && n.credentials?.playwrightRedisApi && (o.typeVersion < 2 || op.shareAcrossWorkers === true)) p.shareAcrossWorkers = true;
    if (n.name === 'Settings' && Array.isArray(op.assignments?.assignments) && Array.isArray(p.assignments?.assignments)) {
      for (const a of p.assignments.assignments) {
        const was = op.assignments.assignments.find((x: any) => x?.name === a.name && x?.type === a.type);
        if (was) a.value = was.value;
      }
    }
    if (n.name === 'Approve steps' && op.workflowId?.value) p.workflowId = op.workflowId;
    // Approval by email, once the person turned Approve steps on with a workflow picked, stays on: the template has it
    // off, and n8n publishes a workflow only when an Execute Workflow node that is on names its workflow.
    if (n.name === 'Approve steps' && o.disabled !== true && op.workflowId?.value) delete n.disabled;
    // The mail to the approvers for every signed version: on once the person picked a mail account and turned it on.
    if (n.name === NOTIFY) {
      if (o.disabled === true) n.disabled = true;
      else delete n.disabled;
      if (op.fromEmail !== undefined) p.fromEmail = op.fromEmail;
    }
    return n;
  });
}

/**
 * How a workflow differs from this version's template (or another, such as 0.1.0's) with what the person set kept;
 * undefined when it holds the template.
 */
export function templateChanges(workflow: any, template: { nodes: Record<string, any>[]; connections: unknown } = loadTemplate()): Changes | undefined {
  const want = updatedNodes(workflow, template);
  const have = new Map<string, any>((Array.isArray(workflow?.nodes) ? workflow.nodes : []).map((n: any) => [String(n?.name), n]));
  const wantNames = new Set(want.map((n) => n.name));
  const added = want.filter((n) => !have.has(n.name)).map((n) => n.name);
  const removed = [...have.keys()].filter((name) => !wantNames.has(name));
  // A node of the template's type at an older version is said on a line of its own; any other version difference is a setting.
  const older = want.filter((n) => {
    const h = have.get(n.name);
    return h && h.type === n.type && typeof h.typeVersion === 'number' && h.typeVersion < n.typeVersion;
  }).map((n) => n.name);
  const changed = want.filter((n) => {
    const h = have.get(n.name);
    return h && (h.type !== n.type || (h.typeVersion !== n.typeVersion && !older.includes(n.name)) || !holds(h.parameters ?? {}, n.parameters ?? {}));
  }).map((n) => n.name);
  const a = edges(workflow?.connections);
  const b = edges(template.connections);
  const connections = a.size !== b.size || [...a].some((e) => !b.has(e));
  return added.length || removed.length || changed.length || older.length || connections ? { added, removed, changed, older, connections } : undefined;
}

/**
 * A form RPA 0.1.0 made from its template "RPA: Import and approve a bot": its form trigger "Import a bot", "Import
 * steps" (an RPA node at version 1, which 0.1.0 had) and "Approve steps" (a sub-workflow call), and no "Sign steps"
 * (0.1.0 signed in the approval-by-email workflow). A form this command made always has "Sign steps" (isOwnForm), so
 * the two never overlap.
 */
const NODES_010: [string, RegExp][] = [[NODE.form, /\.formTrigger$/], [NODE.importSteps, /^n8n-nodes-rpa\.playwright$/], ['Approve steps', /\.executeWorkflow$/]];
export const isForm010 = (w: any) => Array.isArray(w?.nodes)
  && !w.nodes.some((n: any) => n?.name === NODE.signSteps)
  && NODES_010.every(([name, type]) => w.nodes.some((n: any) => n?.name === name && type.test(String(n?.type))))
  && w.nodes.find((n: any) => n?.name === NODE.importSteps)?.typeVersion === 1;

/**
 * What a person changed in a form 0.1.0 made, as 0.1.0's own template tells it (setup/template-010.mts, from the v0.1.0
 * tag): every node other than a sticky note is compared by name, type, version and parameters, and every link between
 * them, against what 0.1.0 shipped. So what 0.1.0 made is never taken for a person's change, and every other
 * difference is one: nothing is guessed. Not compared: what an update keeps (updatedNodes: the sign-in, address and
 * title, the credentials, Allow Private Network, the workflow on Approve steps), sticky notes (text only), and the chat
 * model on Import steps' model input, which 0.1.0's guide had people choose and which an update removes. In the
 * returned Changes, `added` are nodes 0.1.0 had that are gone, `removed` nodes added by hand.
 */
export function handChanges010(workflow: any): Changes | undefined {
  const main = (w: { nodes: any[]; connections: any }) => {
    const models = new Set(Object.entries(w.connections ?? {}).filter(([, kinds]) => {
      const k = Object.keys((kinds ?? {}) as object);
      return k.length > 0 && k.every((x) => x === 'ai_languageModel');
    }).map(([from]) => from));
    const connections = Object.fromEntries(Object.entries(w.connections ?? {}).filter(([from]) => !models.has(from)));
    return { nodes: w.nodes.filter((n: any) => !/\.stickyNote$/.test(String(n?.type)) && !models.has(String(n?.name))), connections };
  };
  return templateChanges(main(workflow), main(TEMPLATE_010));
}

/**
 * A form 0.1.0 made, brought up to date (updatedNodes): its new Sign steps signs with this run's key, for the Site
 * Login picked on Import steps (0.1.0's guide had people pick the same one on Sign steps in the approval-by-email
 * workflow, which bots were signed with), with the approver on its Approver Allowlist; Import steps passes the verify
 * credential on to the workflow file, never the key. With toN8nSignIn its form moves from Basic Auth to n8n's sign-in,
 * as the run sets up.
 */
export function wire010(nodes: Record<string, any>[], signing: Ref, verify: Ref | undefined, approver: string, toN8nSignIn: boolean, login?: Ref): Record<string, any>[] {
  const site = nodes.find((n) => n.name === NODE.importSteps)?.credentials?.[CREDENTIALS.siteLogin];
  const form = loadTemplate().nodes.find((n: any) => n.name === NODE.form);
  return nodes.map((node) => {
    // n8n's sign-in, as the template has it, when this run sets that up: its Basic Auth login comes off the node.
    if (node.name === NODE.form && toN8nSignIn) {
      const { httpBasicAuth: _login, ...credentials } = node.credentials ?? {};
      const out: Record<string, any> = { ...node, parameters: { ...node.parameters, authentication: form.parameters.authentication, requireExecuteAccess: form.parameters.requireExecuteAccess } };
      if (Object.keys(credentials).length) out.credentials = credentials;
      else delete out.credentials;
      return out;
    }
    // Basic Auth kept: its login stays; one without a login gets this run's.
    if (node.name === NODE.form && login && !node.credentials?.httpBasicAuth) return { ...node, credentials: { ...node.credentials, httpBasicAuth: login } };
    if (node.name === NODE.signSteps) {
      return {
        ...node, parameters: { ...node.parameters, approverAllowlist: approver },
        credentials: { [SIGNING.type]: signing, ...(site ? { [CREDENTIALS.siteLogin]: site } : {}), ...(verify ? { [VERIFY.type]: verify } : {}) },
      };
    }
    if (node.name === NODE.importSteps) {
      const { [SIGNING.type]: _signing, ...kept } = node.credentials ?? {};
      return { ...node, credentials: { ...kept, ...(verify ? { [VERIFY.type]: verify } : {}) } };
    }
    return node;
  });
}
