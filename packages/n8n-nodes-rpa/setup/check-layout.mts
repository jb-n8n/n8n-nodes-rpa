// `npx n8n-nodes-rpa check layout [--fix]`: whether this n8n is laid out so that the people who edit bots cannot approve
// them, and whether every bot can get its approved steps. It reads n8n's public API with the API key it is given
// (N8N_API_KEY) and changes nothing, except with --fix, and then only two credential slots on Run Steps nodes and the
// list of callers of RPA: Approved steps.
//
// What it reads: the workflows (their nodes, owner project and settings), the credentials (type, name, and the projects
// each is owned by or shared with: never their data), the projects and their members, the users' global roles, and, for
// RPA Site Login and RPA Secret Variables only, n8n's own test of each (POST /credentials/{id}/test runs the node's
// offline check inside n8n and answers one sentence; its last words say whether Require Instance Policy is on). Nothing
// else of a test's answer is printed. Under an instance policy that requires approvals and lists no trusted key (which
// is not valid), it is a finding, and the test of each RPA Step Signing gives the fingerprint its fix names. A finding is what it read; what n8n's API does not show (which user the n8n MCP
// connects as, members it may not list, a test that does not say) is printed apart under "Could not check", with what to
// look at by hand, and does not change the exit code.
//
// Which workflow is what: an approval workflow has an RPA node that signs (Sign Steps without Check Only); a bot
// workflow has a Run Steps node and signs nothing; the coding agent's workflows are those with Available in MCP on that
// hold an RPA node. RPA: Approved steps is found by its stamp, else its name. Archived workflows are not counted. The
// approvals side is the projects that hold an approval workflow or own RPA Step Signing; RPA: Approved steps in another
// project is a copy, a finding of its own, and its callers are not judged. Any RPA node that holds RPA Step Signing in a
// workflow outside the approvals side (Run Steps, or another such as the agent entry's Check Only) is a finding too. One whose settings do not say who may call it
// (this n8n's default decides, which the API does not show) goes under "Could not check", and its callers are not judged.
//
// --fix, the callers: each workflow that calls RPA: Approved steps of the approvals side (an Execute Workflow node that
// picks it, or a Run Steps node with Steps From → An Approved Bot that picks it in Approved Steps Workflow: callers.mts
// calledIds) and is not let in goes on its list of callers; its setting becomes "workflows in a list", every id on the list
// stays, and every workflow that calls it and was let in before goes on it too (setup/callers.mts idsToAdd, the rule
// setup --profile enterprise follows). It never chooses "any workflow", never takes a caller off, never adds a workflow
// that does not call it, and never writes a copy's list. The reader is read again just before its write and read back after.
//
// --fix, Run Steps: every Run Steps node that holds RPA Step Signing gets the RPA Step Verification of its workflow's
// project (owned by or shared with it; exactly one, else the workflow is refused) in place of RPA Step Signing. Before it
// asks, n8n's tests of the two credentials must agree: the signing credential's test names its key pair's fingerprint,
// and the verify credential lists that fingerprint as a This Instance key, both read from the two tests' sentences, never
// from the credentials' data; the approvals made with it then go on running.
// A workflow is changed whole or not at all, read again just before its write and once after: the write is counted only when n8n kept both
// slots as written (with sharing licensed, n8n reverts a node whose credential the API key's user may not use). n8n 2.45
// makes a new version of every changed workflow and publishes a published one again (publishIfActive); a key that may not
// publish leaves the change as a draft and the old version live, which is said per workflow.
import { createInterface } from 'node:readline/promises';
import { AI_POLICY_VALUES } from '../../engine/src/ai-setting.js';
import { KeyInputError, keyFingerprintOf, MAX_APPROVAL_DAYS, MAX_TRUSTED_KEYS } from '../../engine/src/sign3.js';
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import { MAX_POLICY_BYTES, parseInstancePolicy, POLICY_ENV, POLICY_FILE_ENV, REQUIRED_WITHOUT_TRUSTED_KEYS, type PolicyEngine } from '../nodes/Playwright/policy.js';
import { STEPS_TABLE } from '../nodes/Playwright/rows.js';
import { SHIPPED_WORKFLOWS, stampOf, type ShippedWorkflow } from '../nodes/Playwright/shipped-workflows.js';
import { STEP_VERIFY_CREDENTIAL } from '../nodes/Playwright/step-credentials.js';
import { ANY, calledIds, callerIdsOf, callersOf, hasPolicy, idsToAdd, isReader, LIST, mayCall, withCallers } from './callers.mjs';
import { readArgs, readTextFile, usageAnswer } from './command.mjs';
import { usageError, type Outcome } from './envelope.mjs';
import { redactor } from './io.mjs';
import { clean, createClient, parseN8nUrl, type ApiResponse, type Client } from './n8n-api.mjs';
import { CHECK_LAYOUT_USAGE } from './options.mjs';
import { ownerProject } from './ownership.mjs';

const COMMAND = 'check layout';
const DEFAULT_URL = 'http://localhost:5678';
const RPA_NODE = 'n8n-nodes-rpa.playwright';
const SIGNING = CREDENTIALS.signing;
const VERIFY = STEP_VERIFY_CREDENTIAL;
/** The two credential types that hold secrets and carry Require Instance Policy, with the names a finding gives them. */
const SECRET_TYPES: Record<string, string> = { [CREDENTIALS.siteLogin]: 'RPA Site Login', [CREDENTIALS.secretVariables]: 'RPA Secret Variables' };
const SECRET_ON_ARGV = /n8n_api_|rpa_(?:ak|ck|et|cs|ch|mt|ht)_|^eyJ[A-Za-z0-9_-]{10,}\./;
const ENGINE: PolicyEngine = { keyFingerprintOf, KeyInputError, MAX_TRUSTED_KEYS, MAX_APPROVAL_DAYS, AI_POLICY_VALUES };
/** The word the person types to let --fix write. */
const CONFIRM_WORD = 'CHANGE';
const FIX_FLAG = '--fix';
const WHO_CHANGED = "n8n's API does not say who changed a workflow last: before you type CHANGE, look at each workflow above in n8n (its history) and make sure it is a bot that may read approved steps.";
const PUBLISHED_AGAIN = 'Each published workflow gets a new version and is published again, as Publish in n8n does (its triggers are registered again; running executions are not stopped).';

const FLAGS = { url: { type: 'string' }, fix: { type: 'boolean' } } as const;

type Json = Record<string, any>;
interface Ref { id: string; name: string }
export interface Finding {
  code: 'signing_on_run_steps' | 'signing_outside_approvals' | 'approvals_with_bots' | 'signing_with_bots' | 'approver_edits_bots' | 'agent_wider' | 'secret_without_policy' | 'no_projects'
    | 'reader_any' | 'reader_copy' | 'reader_caller_not_listed' | 'steps_table_direct' | 'import_without_reader' | 'required_without_trusted_keys';
  sentence: string;
  workflow?: Ref;
  node?: string;
  credential?: Ref;
  project?: Ref;
  user?: string;
}
interface CouldNotCheck { what: string; look: string }

/** What a test gives in place of the terminal and the environment. */
export interface LayoutDeps {
  env?: Readonly<Record<string, string | undefined>>;
  interactive?: () => boolean;
  ask?: (question: string) => Promise<string>;
}

/** The answer when the command could not look: exit 2, nothing found or changed. */
const couldNotLook = (code: string, message: string, fix: string): Outcome => ({ env: { ok: false, command: COMMAND, error: { code, message, fix, decidedBy: 'person' } }, exit: 2 });

const q = (name: unknown, fallback?: unknown) => `"${clean(name, fallback)}"`;
const refOf = (x: Json): Ref => ({ id: String(x?.id ?? ''), name: String(x?.name ?? x?.id ?? '') });
const isRpa = (n: Json) => n?.type === RPA_NODE;
export const isRunSteps = (n: Json) => isRpa(n) && n.parameters?.operation === 'runSteps';
/** A Sign Steps node that signs: Check Only is on only when it is exactly true (an expression may turn it off). */
const signs = (n: Json) => isRpa(n) && n.parameters?.operation === 'signSteps' && n.parameters?.checkOnly !== true;
export const nodesOf = (w: Json): Json[] => (Array.isArray(w?.nodes) ? w.nodes : []);
const isApproval = (w: Json) => nodesOf(w).some(signs);
const isBot = (w: Json) => !isApproval(w) && nodesOf(w).some(isRunSteps);
const isAgent = (w: Json) => w?.settings?.availableInMCP === true && nodesOf(w).some(isRpa);
export const credIdOf = (n: Json, type: string): string | undefined => {
  const id = n?.credentials?.[type]?.id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
};
/** The projects a credential is owned by or shared with (n8n's list item: shared[] = { id, name, role }). */
const projectsOfCredential = (c: Json): { id: string; name?: string; owner: boolean }[] =>
  (Array.isArray(c?.shared) ? c.shared : []).filter((s: Json) => typeof s?.id === 'string').map((s: Json) => ({ id: s.id, name: typeof s.name === 'string' ? s.name : undefined, owner: s.role === 'credential:owner' }));
/** A node that names playwright_steps as a value: a Data Table node that makes, reads, writes or lists it. */
const onTheTable = (n: Json): boolean => {
  const names = (v: unknown): boolean => v === STEPS_TABLE || (Array.isArray(v) ? v.some(names) : typeof v === 'object' && v !== null && Object.values(v).some(names));
  return n?.type !== 'n8n-nodes-base.stickyNote' && names(n?.parameters);
};
/** The shipped workflows that use playwright_steps themselves: the two approval workflows, the reader and RPA: Operations. */
const MAY_USE_THE_TABLE: ShippedWorkflow[] = ['importForm', 'approveByEmail', 'approvedSteps', 'operations'];
/** The shipped workflows whose Import Steps hands a bot over: the import form and the agent entry. */
const WRITE_BOTS: ShippedWorkflow[] = ['importForm', 'codingAgentAccess'];
/** Whether a workflow is one of these shipped workflows: by its stamp, else by its name, as the setup command finds them. */
const shippedAs = (w: Json, keys: ShippedWorkflow[]): boolean => {
  const stamp = stampOf(w ?? {});
  if (stamp) return keys.some((k) => SHIPPED_WORKFLOWS[k].id === stamp.id);
  const name = String(w?.name ?? '');
  return keys.some((k) => name === SHIPPED_WORKFLOWS[k].name || name.startsWith(`${SHIPPED_WORKFLOWS[k].name} (`));
};
/** Whether Import Steps' Options → Approved Steps Workflow picks a workflow. */
const readerPicked = (n: Json): boolean => {
  const raw = n?.parameters?.options?.approvedStepsWorkflowId;
  const id = typeof raw === 'string' ? raw : raw?.value;
  return typeof id === 'string' && id.trim() !== '';
};
/** "a", "a and b", "a and 2 more". */
const andMore = (names: string[]) => (names.length <= 1 ? names.join('') : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]} and ${names.length - 1} more`);

/** The instance policy where this runs, read as the node reads it (RPA_POLICY_FILE or RPA_POLICY): in force, not set, or not valid. */
async function policyHere(env: Readonly<Record<string, string | undefined>>): Promise<{ state: 'valid' } | { state: 'unset' } | { state: 'invalid'; why: string; file?: string }> {
  const file = env[POLICY_FILE_ENV];
  const inline = env[POLICY_ENV];
  if (file === undefined && inline === undefined) return { state: 'unset' };
  if (file !== undefined && inline !== undefined) return { state: 'invalid', why: `both ${POLICY_FILE_ENV} and ${POLICY_ENV} are set` };
  let text: string;
  if (file !== undefined) {
    // readTextFile answers with an Outcome when it did not read the file; only whether it read it matters here.
    const unreadable: Outcome = { env: { ok: false, command: COMMAND, error: { code: 'POLICY_UNREADABLE', message: '', fix: '', decidedBy: 'person' } } };
    const read = readTextFile(file, MAX_POLICY_BYTES, { notFile: unreadable, tooLarge: unreadable, unreadable });
    if (typeof read !== 'string') return { state: 'invalid', why: `${POLICY_FILE_ENV} names a file this user cannot read` };
    text = read;
  } else text = inline ?? '';
  const parsed = await parseInstancePolicy(Buffer.from(text, 'utf8'), ENGINE);
  return parsed.ok ? { state: 'valid' } : { state: 'invalid', why: parsed.problem, ...(file !== undefined ? { file } : {}) };
}

/**
 * The finding of a policy that requires approvals and lists no trusted key: with the fingerprint of each RPA Step
 * Signing key pair n8n's test names, so the fix is one command.
 */
async function requiredWithoutKeys(client: Client, signingKeys: Json[], file: string | undefined): Promise<Finding> {
  const pairs: string[] = [];
  for (const c of signingKeys) {
    const t = await testCredential(client, String(c.id));
    const fingerprint = t.ok ? signingFingerprint(t.message) : undefined;
    if (fingerprint) pairs.push(`${fingerprint} for RPA Step Signing ${q(c.name, c.id)}`);
  }
  const where = file !== undefined ? `--policy-file ${clean(file)}` : `(or add it to signing.trustedKeys in ${POLICY_ENV})`;
  const which = pairs.length === 1 ? pairs[0].replace(/^[0-9a-f]{64} for /, 'the key pair of ')
    : pairs.length ? `one of ${pairs.join(', ')}`
      : "the key that approves steps (n8n's test of its RPA Step Signing names it)";
  const fp = pairs.length === 1 ? pairs[0].slice(0, 64) : '<fingerprint>';
  return {
    code: 'required_without_trusted_keys',
    sentence: `The instance policy where this runs requires approvals (signing.required) and lists no trusted key (signing.trustedKeys), so it is not valid and no RPA node runs under it. Fix: npx n8n-nodes-rpa keys trust ${fp} ${where}, with the fingerprint of ${which}.`,
  };
}

/** The question of --fix-run-steps, on the terminal: asked on stderr, so that --json keeps stdout to its one object. */
async function askOnTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** `check layout` with its arguments (after `check layout`). */
export async function checkLayout(argv: string[], deps: LayoutDeps = {}): Promise<Outcome> {
  const env = deps.env ?? process.env;
  if (argv.some((a) => SECRET_ON_ARGV.test(a))) {
    return { ...usageError(COMMAND, 'A key or token on the command line is refused: it stays in the shell history and the process list. The n8n API key goes in N8N_API_KEY.', CHECK_LAYOUT_USAGE), exit: 2 };
  }
  const read = readArgs(COMMAND, argv, CHECK_LAYOUT_USAGE, FLAGS);
  if ('env' in read) return { ...read, exit: 2 };
  const { values, positionals } = read;
  if (values.help) return usageAnswer(COMMAND, CHECK_LAYOUT_USAGE);
  if (positionals.length) return { ...usageError(COMMAND, 'check layout takes no other words: give its flags only.', CHECK_LAYOUT_USAGE), exit: 2 };
  const fix = values.fix === true;

  const n8n = parseN8nUrl(values.url ?? DEFAULT_URL, '--url');
  if (n8n.problem !== undefined) return { ...usageError(COMMAND, n8n.problem, CHECK_LAYOUT_USAGE), exit: 2 };
  if (n8n.plaintext) return couldNotLook('PLAINTEXT_N8N', `${clean(values.url)} is http:// to another machine: the API key would cross the network unencrypted.`, "Use n8n's https:// address, or run this where n8n runs.");
  const apiKey = (env.N8N_API_KEY ?? '').trim();
  if (!apiKey) return couldNotLook('NO_API_KEY', 'No n8n API key: set N8N_API_KEY.', 'Make an API key in n8n (Settings, n8n API) as the owner or an admin, then: read -rs N8N_API_KEY && export N8N_API_KEY. Revoke it when this is done.');
  redactor.add(apiKey);
  const client = createClient({ base: n8n.base, apiKey, redact: redactor.redact });

  let first: ApiResponse;
  try {
    first = await client.api('GET', '/workflows?limit=1');
  } catch (err) {
    return couldNotLook('N8N_UNREACHABLE', `n8n does not answer at ${n8n.origin} (${clean((err as Error).message.replace(/^.* failed: /, ''))}).`, 'Check that n8n runs and the address is right (--url).');
  }
  if (first.status === 401 || first.status === 403) return couldNotLook('N8N_REFUSED', `n8n refused the API key (${client.reason(first)}).`, 'Make a new API key as the owner or an admin of n8n (Settings, n8n API).');
  if (first.status !== 200) return couldNotLook('N8N_ANSWER', `n8n answered ${client.reason(first)} at ${n8n.origin}.`, 'Check the address (--url), and that the public API is on.');
  const workflowList = await client.listAll('/workflows');
  if (!workflowList.ok) return couldNotLook('WORKFLOWS_NOT_LISTED', `n8n would not list its workflows (${client.reason(workflowList.response)}).`, 'Make the API key as the owner or an admin of n8n, with the scopes workflow:list and workflow:read.');
  const credentialList = await client.listAll('/credentials');
  if (!credentialList.ok) return couldNotLook('CREDENTIALS_NOT_LISTED', `n8n would not list its credentials (${client.reason(credentialList.response)}).`, 'Make the API key as the owner or an admin of n8n, with the scope credential:list.');
  const projectList = await client.listAll('/projects');
  const noProjects = !projectList.ok && projectList.response.status === 403 && /licen[cs]e/i.test(client.reason(projectList.response));
  if (!projectList.ok && !noProjects) return couldNotLook('PROJECTS_NOT_LISTED', `n8n would not list its projects (${client.reason(projectList.response)}).`, 'Make the API key as the owner or an admin of n8n, with the scope project:list.');

  const workflows = workflowList.items.filter((w) => w?.isArchived !== true);
  const credentials = credentialList.items;
  const projects = new Map<string, Json>(projectList.ok ? projectList.items.map((p) => [String(p.id), p]) : []);
  // A project's name: from n8n's list of projects, else as a credential's sharing names it, else its id.
  const sharedNames = new Map<string, string>();
  for (const c of credentials) for (const p of projectsOfCredential(c)) if (p.name) sharedNames.set(p.id, p.name);
  const projectName = (id: string) => String(projects.get(id)?.name ?? sharedNames.get(id) ?? id);
  const projectRef = (id: string): Ref => ({ id, name: projectName(id) });

  const findings: Finding[] = [];
  const couldNot: CouldNotCheck[] = [];
  const notes: string[] = [];
  if (noProjects) {
    findings.push({ code: 'no_projects', sentence: 'This n8n has no projects, so approvals and bots cannot be separated here. Fix: an n8n licence with projects, then move the approval workflows and RPA Step Signing to a project of their own.' });
  }

  // 1. Run Steps nodes that hold RPA Step Signing.
  const targets: { workflow: Json; node: Json; signing: Ref }[] = [];
  for (const w of workflows) {
    for (const n of nodesOf(w)) {
      if (!isRunSteps(n) || credIdOf(n, SIGNING) === undefined) continue;
      const signing = refOf(n.credentials[SIGNING]);
      targets.push({ workflow: w, node: n, signing });
      findings.push({
        code: 'signing_on_run_steps', workflow: refOf(w), node: String(n.name), credential: signing,
        sentence: `Workflow ${q(w.name, w.id)}, node ${q(n.name)}: Run Steps holds RPA Step Signing ${q(signing.name, signing.id)}, so the key that approves bots can be used by a workflow that runs them. Fix: npx n8n-nodes-rpa check layout ${FIX_FLAG} (it picks RPA Step Verification there and clears RPA Step Signing).`,
      });
    }
  }

  // The approvals side: the projects that hold an approval workflow or own RPA Step Signing. A reader alone does not make
  // a project one: RPA: Approved steps answers from its own project's playwright_steps, which only the approvals write.
  const approvalsSide = new Set<string>([
    ...workflows.filter(isApproval).map((w) => ownerProject(w, 'workflow')).filter((p): p is string => p !== undefined),
    ...credentials.filter((c) => c?.type === SIGNING).flatMap((c) => projectsOfCredential(c).filter((p) => p.owner).map((p) => p.id)),
  ]);
  // RPA: Approved steps (by its stamp, else by its name) in a project of another side is a copy: it reads a table no
  // approval writes. Only where projects separate the sides and the approvals side is known (not on one project).
  const copyOf = (w: Json): boolean => {
    const p = ownerProject(w, 'workflow');
    return !noProjects && approvalsSide.size > 0 && p !== undefined && !approvalsSide.has(p);
  };
  // Any other RPA node (the agent entry's Check Only among them) that holds RPA Step Signing in a workflow outside the
  // approvals side: whoever edits that workflow can use the key. Run Steps has its own finding above, with its fix.
  for (const w of workflows) {
    const p = ownerProject(w, 'workflow');
    if (noProjects || approvalsSide.size === 0 || p === undefined || approvalsSide.has(p)) continue;
    for (const n of nodesOf(w)) {
      if (!isRpa(n) || isRunSteps(n) || credIdOf(n, SIGNING) === undefined) continue;
      const signing = refOf(n.credentials[SIGNING]);
      findings.push({
        code: 'signing_outside_approvals', workflow: refOf(w), node: String(n.name), credential: signing, project: projectRef(p),
        sentence: `Workflow ${q(w.name, w.id)} in project ${q(projectName(p))}, node ${q(n.name)}: holds RPA Step Signing ${q(signing.name, signing.id)} outside the approvals side, so whoever edits that workflow can use the key that approves bots. Fix: in n8n, pick RPA Step Verification on that node and clear RPA Step Signing.`,
      });
    }
  }
  const realReaders = workflows.filter((w) => isReader(w) && !copyOf(w));
  const readers = new Map<string, Json>(realReaders.map((w) => [String(w.id), w]));
  const sideNames = andMore([...approvalsSide].map((p) => q(projectName(p))));
  for (const r of workflows.filter((w) => isReader(w) && copyOf(w))) {
    const p = ownerProject(r, 'workflow')!;
    findings.push({
      code: 'reader_copy', workflow: refOf(r), project: projectRef(p),
      sentence: `Workflow ${q(r.name, r.id)} in project ${q(projectName(p))} is a copy of RPA: Approved steps outside the approvals side, so it answers from that project's own ${STEPS_TABLE}, which no approval writes, and whoever edits there can change what bots get as approved steps. Fix: in n8n, delete it or rename it, and point the workflows that call it at RPA: Approved steps of project ${sideNames}.`,
    });
  }
  // RPA: Approved steps: who may call it, and who calls it.
  for (const r of readers.values()) {
    if (r.settings?.callerPolicy === ANY) {
      findings.push({
        code: 'reader_any', workflow: refOf(r), ...(ownerProject(r, 'workflow') ? { project: projectRef(ownerProject(r, 'workflow')!) } : {}),
        sentence: `${q(r.name, r.id)} can be called by any workflow, so every workflow of every user of this n8n can read every bot's steps and who approved them. Fix: in n8n, set its Settings → This workflow can be called by to the workflows in a list.`,
      });
    } else if (!hasPolicy(r.settings)) {
      couldNot.push({ what: `Who may call ${q(r.name, r.id)}`, look: "it has no This workflow can be called by of its own, so this n8n's default (N8N_WORKFLOW_CALLER_POLICY_DEFAULT_OPTION) decides, which n8n's API does not show. Set it in the workflow's settings in n8n: the workflows in a list." });
    }
  }
  // The workflows each reader shuts out (only where its settings say who may call it).
  const shutOut = new Map<string, Json[]>();
  for (const w of workflows) {
    const from = ownerProject(w, 'workflow');
    for (const id of calledIds(w)) {
      const r = readers.get(id);
      if (!r || String(r.id) === String(w.id)) continue;
      const at = ownerProject(r, 'workflow');
      if (!from || !at || mayCall(r.settings, String(w.id), from === at) !== false) continue;
      shutOut.set(id, [...(shutOut.get(id) ?? []), w]);
      findings.push({
        code: 'reader_caller_not_listed', workflow: refOf(w), project: projectRef(from),
        sentence: `Workflow ${q(w.name, w.id)} in project ${q(projectName(from))} calls ${q(r.name, r.id)} of project ${q(projectName(at))}, which does not let it in (This workflow can be called by), so it cannot run. Fix: npx n8n-nodes-rpa check layout ${FIX_FLAG} (it puts ${q(w.name, w.id)} on the list of callers of ${q(r.name, r.id)}).`,
      });
    }
  }
  // playwright_steps used directly outside the approvals: by a workflow of a project that holds no approval workflow and
  // owns no RPA Step Signing, other than the four shipped workflows that are meant to (a reader there is a copy, above).
  for (const w of workflows) {
    const p = ownerProject(w, 'workflow');
    if (!p || approvalsSide.has(p) || shippedAs(w, MAY_USE_THE_TABLE) || !nodesOf(w).some(onTheTable)) continue;
    findings.push({
      code: 'steps_table_direct', workflow: refOf(w), project: projectRef(p),
      sentence: `Workflow ${q(w.name, w.id)} in project ${q(projectName(p))} uses ${STEPS_TABLE} itself, so it gets that project's own table, which no approval writes, in place of the approved steps. Fix: in n8n, delete its Data Table node and set Steps From on its Run Steps node to An Approved Bot, with the bot's name in Bot Name and RPA: Approved steps in Approved Steps Workflow.`,
    });
  }
  // A shipped Import Steps node that hands a bot over without the reader picked: that bot cannot get its approved steps.
  for (const w of workflows.filter((x) => shippedAs(x, WRITE_BOTS))) {
    for (const n of nodesOf(w).filter((x) => isRpa(x) && x.parameters?.operation === 'importSteps' && x.parameters?.options?.tryOnly !== true && !readerPicked(x))) {
      findings.push({
        code: 'import_without_reader', workflow: refOf(w), node: String(n.name),
        sentence: `Workflow ${q(w.name, w.id)}, node ${q(n.name)}: Import Steps names no RPA: Approved steps, so the bot it hands over has nothing to get its approved steps from. Fix: in n8n, pick RPA: Approved steps in its Options → Approved Steps Workflow.`,
      });
    }
  }

  // What each project holds: approval workflows, bot workflows, the agent's workflows, signing keys.
  const holds = new Map<string, { approvals: Json[]; bots: Json[]; agents: Json[]; keys: Json[] }>();
  const at = (id: string) => {
    if (!holds.has(id)) holds.set(id, { approvals: [], bots: [], agents: [], keys: [] });
    return holds.get(id)!;
  };
  for (const w of workflows) {
    const p = ownerProject(w, 'workflow');
    if (!p) continue;
    if (isApproval(w)) at(p).approvals.push(w);
    if (isBot(w)) at(p).bots.push(w);
    if (isAgent(w)) at(p).agents.push(w);
  }
  const signingKeys = credentials.filter((c) => c?.type === SIGNING);
  for (const c of signingKeys) for (const p of projectsOfCredential(c)) at(p.id).keys.push(c);

  // 2. An approval workflow and bot workflows in one project (only where projects separate them).
  if (!noProjects) {
    for (const [id, h] of holds) {
      if (!h.approvals.length || !h.bots.length) continue;
      const approvals = andMore(h.approvals.map((w) => q(w.name, w.id)));
      const bots = andMore(h.bots.map((w) => q(w.name, w.id)));
      findings.push({
        code: 'approvals_with_bots', project: projectRef(id),
        sentence: `Project ${q(projectName(id))} holds the approval workflow ${approvals} and the bot workflow ${bots}, so whoever edits bots there can also change how they are approved. Fix: move the approval workflows to a project of their own in n8n (the workflow's menu → Move).`,
      });
    }
  }

  // 3. RPA Step Signing in, or shared with, a project that holds bots.
  for (const c of signingKeys) {
    for (const p of projectsOfCredential(c)) {
      const bots = holds.get(p.id)?.bots ?? [];
      if (!bots.length) continue;
      const key = q(c.name, c.id);
      const fixIt = p.owner ? `in n8n, move ${key} to a project of approvals only.` : `in n8n, stop sharing ${key} with ${q(projectName(p.id))}: keep it in the approvals project only.`;
      findings.push({
        code: 'signing_with_bots', credential: refOf(c), project: projectRef(p.id),
        sentence: `RPA Step Signing ${key} is ${p.owner ? 'in' : 'shared with'} project ${q(projectName(p.id))}, which holds the bot workflow ${andMore(bots.map((w) => q(w.name, w.id)))}, so whoever edits bots there can use the key that approves them. Fix: ${fixIt}`,
      });
    }
  }

  // The people: their global roles, and who is in which project with which role.
  const users = await client.listAll('/users', { includeRole: 'true' });
  const roleOf = new Map<string, string>(users.ok ? users.items.map((u) => [String(u.id), String(u.role ?? '')]) : []);
  const emailOf = new Map<string, string>(users.ok ? users.items.map((u) => [String(u.id), String(u.email ?? u.id)]) : []);
  if (!users.ok) couldNot.push({ what: "The n8n users' roles", look: `n8n would not list its users (${client.reason(users.response)}; the API key needs the scope user:list). Look in n8n, Settings → Users, for who is an owner or an admin.` });

  // 4. A person in a project of approvals (or of the signing key) who edits in a project of bots.
  if (!noProjects) {
    const members = new Map<string, Json[]>();
    let membersRead = true;
    for (const id of projects.keys()) {
      const h = holds.get(id);
      if (!h) continue;
      const r = await client.listAll(`/projects/${encodeURIComponent(id)}/users`);
      if (!r.ok) {
        membersRead = false;
        couldNot.push({ what: 'Who is in which project', look: `n8n would not list the members of project ${q(projectName(id))} (${client.reason(r.response)}; the API key needs the scope user:list). Look in n8n at each project's members: nobody in the approvals project should edit in a project of bots.` });
        break;
      }
      members.set(id, r.items);
    }
    if (membersRead) {
      const approvalsSide = [...holds].filter(([, h]) => h.approvals.length || h.keys.length).map(([id]) => id);
      const botsSide = [...holds].filter(([, h]) => h.bots.length).map(([id]) => id);
      const said = new Set<string>();
      for (const a of approvalsSide) {
        for (const person of members.get(a) ?? []) {
          for (const b of botsSide) {
            if (a === b) continue;
            const edits = (members.get(b) ?? []).find((m) => String(m.id) === String(person.id) && /^project:(admin|editor|personalOwner)$/.test(String(m.role)));
            if (!edits || said.has(`${person.id}/${a}/${b}`)) continue;
            said.add(`${person.id}/${a}/${b}`);
            const h = holds.get(a)!;
            const what = h.approvals.length && h.keys.length ? 'the approval workflows and the signing key' : h.approvals.length ? 'the approval workflows' : 'the signing key';
            const who = clean(person.email ?? emailOf.get(String(person.id)) ?? person.id);
            findings.push({
              code: 'approver_edits_bots', user: who, project: projectRef(b),
              sentence: `${who} is in project ${q(projectName(a))}, which holds ${what}, and edits in project ${q(projectName(b))}, which holds bot workflows, so one person can change a bot and approve it. Fix: take ${who} out of one of the two projects in n8n (the project's Settings → Members).`,
            });
          }
        }
      }
    }
  }

  // 5. The coding agent's workflows: where they are says how far the user the MCP connects as reaches.
  const agents = workflows.filter(isAgent);
  for (const w of agents) {
    const p = ownerProject(w, 'workflow');
    if (!p) continue;
    const listed = projects.get(p);
    if (!listed || listed.type === 'personal') {
      const r = await client.api('GET', `/workflows/${encodeURIComponent(String(w.id))}`);
      const owner = r.status === 200 && Array.isArray(r.json?.shared) ? r.json.shared.find((s: Json) => s?.role === 'workflow:owner')?.project : undefined;
      const sharedElsewhere = Array.isArray(r.json?.shared) && r.json.shared.some((s: Json) => s?.role !== 'workflow:owner');
      if (owner?.type === 'personal' && !sharedElsewhere && typeof owner.creatorId === 'string') {
        const role = roleOf.get(owner.creatorId);
        if (role === 'global:owner' || role === 'global:admin') {
          const who = clean(emailOf.get(owner.creatorId) ?? owner.creatorId);
          findings.push({
            code: 'agent_wider', workflow: refOf(w), user: who,
            sentence: `The coding agent's workflow ${q(w.name, w.id)} is in the personal project of ${who}, an n8n ${role === 'global:owner' ? 'owner' : 'admin'}, so the agent connected as that user reaches every credential, the signing key included. Fix: move it to the bots project and connect the n8n MCP as a member of that project only.`,
          });
        }
      }
      continue;
    }
    const h = holds.get(p);
    const approval = h?.approvals[0];
    const key = h?.keys[0];
    if (approval || key) {
      findings.push({
        code: 'agent_wider', workflow: refOf(w), project: projectRef(p),
        sentence: `The coding agent's workflow ${q(w.name, w.id)} is in project ${q(projectName(p))}, which also holds ${approval ? `the approval workflow ${q(approval.name, approval.id)}` : `the signing key ${q(key?.name, key?.id)}`}, so the agent's n8n user reaches what approves bots. Fix: move it to a project of bots only and connect the n8n MCP as a member of that project.`,
      });
    }
  }
  if (agents.length) {
    couldNot.push({ what: "Which n8n user the coding agent's MCP connects as", look: "n8n's API does not say. Look by hand: the n8n MCP should be connected with a user who is a member of the bots project only, never the owner or an admin." });
  }

  // 6. Secret-holding credentials without Require Instance Policy, while a policy is in force here.
  const policy = await policyHere(env);
  if (policy.state === 'unset') {
    notes.push(`No instance policy where this runs (${POLICY_FILE_ENV} or ${POLICY_ENV}): Require Instance Policy on RPA Site Login and RPA Secret Variables is checked only under a policy. Run this where n8n runs, with its environment, to check it.`);
  } else if (policy.state === 'invalid') {
    if (policy.why === REQUIRED_WITHOUT_TRUSTED_KEYS) findings.push(await requiredWithoutKeys(client, signingKeys, policy.file));
    notes.push(`The instance policy where this runs is not valid (${clean(policy.why)}), so Require Instance Policy was not checked. Correct the policy, then run this again.`);
  } else {
    for (const c of credentials.filter((x) => SECRET_TYPES[x?.type] !== undefined)) {
      const what = `${SECRET_TYPES[c.type]} ${q(c.name, c.id)}`;
      let r: ApiResponse | undefined;
      try {
        r = await client.api('POST', `/credentials/${encodeURIComponent(String(c.id))}/test`, undefined, { timeoutMs: 30_000 });
      } catch {
        r = undefined;
      }
      const said = typeof r?.json?.message === 'string' ? r.json.message : '';
      const word = r?.status === 200 && r.json?.status === 'OK' ? /Require Instance Policy: (on|off)\.\s*$/.exec(said)?.[1] : undefined;
      if (word === 'off') {
        findings.push({
          code: 'secret_without_policy', credential: refOf(c),
          sentence: `${what} has Require Instance Policy off while this n8n runs under an instance policy, so a worker started without the policy file still uses its secrets. Fix: turn on Require Instance Policy in ${q(c.name, c.id)} in n8n.`,
        });
      } else if (word !== 'on') {
        const why = !r ? 'n8n did not answer its test' : r.status !== 200 ? `n8n's test of it answered ${client.reason(r)}; the API key needs the scope credential:read` : "n8n's test of it does not say (the RPA node in n8n may be older than this command, or the credential is not valid)";
        couldNot.push({ what: `Whether ${what} has Require Instance Policy on`, look: `${why}. Look in n8n: open the credential and turn on Require Instance Policy.` });
      }
    }
  }

  const report = { n8n: n8n.origin, findings, couldNotCheck: couldNot, notes };
  const lines = (): string[] => [
    findings.length ? `${findings.length} ${findings.length === 1 ? 'finding' : 'findings'} at ${n8n.origin}:` : `No findings at ${n8n.origin}.`,
    ...findings.map((f, i) => `${i + 1}. ${f.sentence}`),
    ...(couldNot.length ? ['Could not check:', ...couldNot.map((c) => `- ${c.what}: ${c.look}`)] : []),
    ...notes.map((n) => `Note: ${n}`),
  ];

  if (!fix) {
    const text = lines().join('\n');
    if (!findings.length) return { env: { ok: true, command: COMMAND, data: report }, text };
    return {
      env: { ok: false, command: COMMAND, error: { code: 'FINDINGS', message: `${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}: the layout lets people who edit bots reach what approves them.`, fix: 'Read each finding (data.findings): each says the one thing to do.', decidedBy: 'person' }, data: report },
      text, exit: 1,
    };
  }
  // The callers to put on each reader's list, by the rule setup --profile enterprise follows (callers.mts idsToAdd): those
  // it shuts out and, when its setting becomes "workflows in a list", every one that calls it now and was let in before.
  // Only RPA: Approved steps of the approvals side: a copy's list is never written.
  const byId = new Map<string, Json>(workflows.map((w) => [String(w.id), w]));
  const lists: ReaderChange[] = [...shutOut.entries()].map(([id, out]) => {
    const reader = readers.get(id)!;
    const add = idsToAdd(reader.settings, callersOf(reader, workflows), out.map((w) => String(w.id))).map((x) => byId.get(x)!).filter(Boolean);
    return { reader, add, policy: String(reader.settings?.callerPolicy), becomesList: reader.settings?.callerPolicy !== LIST, result: 'ready' as Result };
  });
  return fixLayout(client, { targets, lists, credentials, projectName, findings, report, lines, deps });
}

type Result = 'ready' | 'refused_before' | 'changed' | 'draft' | 'refused' | 'failed';
interface Change { workflow: Json; nodes: { node: Json; signing: Ref }[]; verify?: Ref; project?: string; result: Result; note?: string }
/** Run Steps nodes of one workflow that hold RPA Step Signing, and the RPA Step Verification to put in its place. */
export interface RunStepsMove { workflow: Json; nodes: { node: Json; signing: Ref }[]; verify: Ref; project: string }

/** The fingerprint an RPA Step Signing key pair's own test names ("Its fingerprint, for the instance policy: …"). */
export const signingFingerprint = (message: string) => /Its fingerprint, for the instance policy: ([0-9a-f]{64})\s*$/.exec(message)?.[1];
/** The fingerprints of the This Instance keys an RPA Step Verification's own test lists ("<key id> (this instance) <fingerprint>"). */
export const thisInstanceFingerprints = (message: string) => [...message.matchAll(/ \(this instance\) ([0-9a-f]{64})/g)].map((m) => m[1]);

/** n8n's own test of a credential: whether it passed and its one sentence, or why n8n gave no answer. Never its data. */
export async function testCredential(client: Client, id: string): Promise<{ ok: boolean; message: string; why?: string }> {
  try {
    const r = await client.api('POST', `/credentials/${encodeURIComponent(id)}/test`, undefined, { timeoutMs: 30_000 });
    return r.status === 200 ? { ok: r.json?.status === 'OK', message: typeof r.json?.message === 'string' ? r.json.message : '' } : { ok: false, message: '', why: client.reason(r) };
  } catch (err) {
    return { ok: false, message: '', why: clean((err as Error).message) };
  }
}

/**
 * The fingerprint of the key that approves steps, by n8n's tests of RPA Step Signing and RPA Step Verification as
 * check layout --fix reads them: the signing key pair's fingerprint, which the verify credential must hold as a This
 * Instance key. Else why not.
 */
export async function approvingFingerprint(client: Client, signing: Ref, verify: Ref): Promise<{ fingerprint: string } | { why: string }> {
  const v = await testCredential(client, verify.id);
  if (v.why) return { why: `n8n could not test RPA Step Verification ${q(verify.name, verify.id)} (${v.why}; the API key needs the scope credential:read)` };
  const held = v.ok ? thisInstanceFingerprints(v.message) : [];
  if (!held.length) return { why: `n8n's test of RPA Step Verification ${q(verify.name, verify.id)} names no This Instance key` };
  const s = await testCredential(client, signing.id);
  if (s.why) return { why: `n8n could not test RPA Step Signing ${q(signing.name, signing.id)} (${s.why}; the API key needs the scope credential:read)` };
  // The signing credential's own key, never a key RPA Step Verification alone holds: that one may be in a project of bots.
  const pair = s.ok ? signingFingerprint(s.message) : undefined;
  if (!pair) return { why: `n8n's test of RPA Step Signing ${q(signing.name, signing.id)} names no key pair's fingerprint` };
  return held.includes(pair) ? { fingerprint: pair }
    : { why: `RPA Step Signing ${q(signing.name, signing.id)} is a key pair (fingerprint ${pair}) whose public key RPA Step Verification ${q(verify.name, verify.id)} does not hold as a This Instance key` };
}

/**
 * The RPA Step Verification the Run Steps nodes of a workflow take in place of RPA Step Signing: the one a node holds
 * already, else the only one the workflow's project owns or has shared in; never a guess. Without one, why not.
 * check layout --fix and setup --replace-signing-key pick it the same way.
 */
export function verifyFor(workflow: Json, nodes: Json[], credentials: Json[], projectName: (id: string) => string): { verify: Ref; project: string } | { note: string } {
  const project = ownerProject(workflow, 'workflow');
  if (!project) return { note: "n8n does not say which project owns the workflow, so its RPA Step Verification cannot be picked" };
  const held = new Set(nodes.map((n) => credIdOf(n, VERIFY)).filter((x): x is string => x !== undefined));
  const inProject = credentials.filter((x) => x?.type === VERIFY && projectsOfCredential(x).some((p) => p.id === project));
  if (held.size > 1) return { note: 'its Run Steps nodes hold different RPA Step Verification credentials: pick one on each by hand' };
  if (held.size === 1) {
    const verify = inProject.find((x) => String(x.id) === [...held][0]);
    return verify ? { verify: refOf(verify), project } : { note: `the RPA Step Verification on it is not one the project ${q(projectName(project))} owns or has shared in` };
  }
  if (inProject.length !== 1) {
    return {
      note: inProject.length === 0
        ? `the project ${q(projectName(project))} has no RPA Step Verification: make one there (with the public key of your RPA Step Signing) or share one with it, then run this again`
        : `the project ${q(projectName(project))} has ${inProject.length} RPA Step Verification credentials (${inProject.map((x) => q(x.name, x.id)).join(', ')}): pick one on each Run Steps node by hand, as this never guesses`,
    };
  }
  return { verify: refOf(inProject[0]), project };
}

/**
 * On the Run Steps nodes of one workflow, RPA Step Verification in place of RPA Step Signing, and nothing else: the
 * workflow is read again right before it is written (unchanged project, every node still holding the same RPA Step
 * Signing), written as a new version (published again when it is published), and read back. What became of it, as a
 * line, the result and n8n's reason.
 */
export async function moveToVerify(client: Client, ch: RunStepsMove): Promise<{ result: Result; line: string; note?: string }> {
  const id = String(ch.workflow.id);
  let fresh: ApiResponse;
  try {
    fresh = await client.api('GET', `/workflows/${encodeURIComponent(id)}`);
  } catch (err) {
    return { result: 'failed', line: `FAILED (${clean((err as Error).message)}): it is as it was.`, note: clean((err as Error).message) };
  }
  if (fresh.status !== 200 || !Array.isArray(fresh.json?.nodes)) {
    return { result: fresh.status === 403 || fresh.status === 404 ? 'refused' : 'failed', line: `refused by n8n (${client.reason(fresh)}): nothing changed.`, note: client.reason(fresh) };
  }
  const w = fresh.json as Json;
  // Read again just now: the same project, and every node still holding the same RPA Step Signing.
  const nowIn = ownerProject({ shared: (w.shared ?? []).map((s: Json) => ({ ...s, projectId: s.projectId ?? s.project?.id })) }, 'workflow');
  const moved = nowIn !== ch.project || ch.nodes.some(({ node, signing }) => {
    const now = nodesOf(w).find((n) => n.name === node.name);
    return !now || !isRunSteps(now) || credIdOf(now, SIGNING) !== signing.id || (credIdOf(now, VERIFY) !== undefined && credIdOf(now, VERIFY) !== ch.verify.id);
  });
  if (moved) return { result: 'failed', line: 'not changed: it changed in n8n since it was read. Run this again.', note: 'changed in n8n meanwhile' };
  const names = new Set(ch.nodes.map((x) => String(x.node.name)));
  // Exactly two slots: RPA Step Signing out, RPA Step Verification in; every other key of every node as it was.
  const nodes = w.nodes.map((n: Json) => {
    if (!names.has(String(n.name))) return n;
    const { [SIGNING]: _signing, ...kept } = n.credentials ?? {};
    return { ...n, credentials: { ...kept, [VERIFY]: { id: ch.verify.id, name: ch.verify.name } } };
  });
  let put: ApiResponse | undefined;
  let putError: string | undefined;
  try {
    put = await client.api('PUT', `/workflows/${encodeURIComponent(id)}?publishIfActive=true`, { name: w.name, nodes, connections: w.connections, settings: w.settings ?? {} });
  } catch (err) {
    putError = clean((err as Error).message);
  }
  // Read back whatever n8n answered: a refused publish keeps the change as a draft, a tampered node keeps its old slots.
  let back: ApiResponse | undefined;
  try {
    back = await client.api('GET', `/workflows/${encodeURIComponent(id)}`);
  } catch {
    back = undefined;
  }
  const written = back?.status === 200 && Array.isArray(back.json?.nodes) && ch.nodes.every(({ node }) => {
    const now = back!.json.nodes.find((n: Json) => n.name === node.name);
    return now && credIdOf(now, SIGNING) === undefined && credIdOf(now, VERIFY) === ch.verify.id;
  });
  const said = put ? client.reason(put) : putError ?? 'no answer';
  if (!written) {
    if (put && put.status === 200) return { result: 'failed', line: 'not changed: n8n kept the node as it was (the API key\'s user may not use one of the two credentials).', note: 'n8n kept the node as it was' };
    if (put && (put.status === 403 || put.status === 404)) return { result: 'refused', line: `refused by n8n (${said}): nothing changed.`, note: said };
    return { result: 'failed', line: `FAILED (${said}): nothing changed.`, note: said };
  }
  const wasLive = w.active === true || (typeof w.activeVersionId === 'string' && w.activeVersionId !== '');
  const live = !wasLive || (typeof back!.json.activeVersionId === 'string' && back!.json.activeVersionId === back!.json.versionId);
  if (!live) return { result: 'draft', line: `saved as a draft, still live with the old version: publish it in n8n (n8n said: ${said}).`, note: said };
  return { result: 'changed', line: wasLive ? 'changed, and published again.' : 'changed.' };
}
/** Workflows that call `reader` to put on its list of callers. */
interface ReaderChange { reader: Json; add: Json[]; policy: string; becomesList: boolean; result: Result; note?: string }

/** --fix: the list of every change, the one question, the writes, each read back. */
async function fixLayout(client: Client, c: {
  targets: { workflow: Json; node: Json; signing: Ref }[]; lists: ReaderChange[]; credentials: Json[]; projectName: (id: string) => string; findings: Finding[];
  report: Json; lines: () => string[]; deps: LayoutDeps;
}): Promise<Outcome> {
  const { targets, lists, credentials, projectName } = c;
  // One change per workflow, all its nodes or none.
  const byWorkflow = new Map<string, Change>();
  for (const t of targets) {
    const id = String(t.workflow.id);
    if (!byWorkflow.has(id)) byWorkflow.set(id, { workflow: t.workflow, nodes: [], result: 'ready' });
    byWorkflow.get(id)!.nodes.push({ node: t.node, signing: t.signing });
  }
  const changes = [...byWorkflow.values()];

  // n8n's own tests, each credential once: never its data, only the one sentence n8n answers.
  const tested = new Map<string, { ok: boolean; message: string; why?: string }>();
  const test = async (id: string) => {
    if (tested.has(id)) return tested.get(id)!;
    const answer = await testCredential(client, id);
    tested.set(id, answer);
    return answer;
  };
  const refuse = (ch: Change, note: string) => Object.assign(ch, { result: 'refused_before' as Result, note });

  for (const ch of changes) {
    // The verify credential: one a node holds already, else the only one the workflow's project owns or has shared in.
    const chosen = verifyFor(ch.workflow, ch.nodes.map((x) => x.node), credentials, projectName);
    if ('note' in chosen) {
      refuse(ch, chosen.note);
      continue;
    }
    ch.project = chosen.project;
    ch.verify = chosen.verify;
    // What each RPA Step Signing holds, by n8n's test of it: a key pair named by its fingerprint.
    let refused: string | undefined;
    const pairs: { s: Ref; fingerprint: string }[] = [];
    for (const s of new Map(ch.nodes.map((x) => [x.signing.id, x.signing])).values()) {
      const t = await test(s.id);
      const fingerprint = t.ok ? signingFingerprint(t.message) : undefined;
      if (t.why) refused ??= `n8n could not test RPA Step Signing ${q(s.name, s.id)} (${t.why}; the API key needs the scope credential:read)`;
      else if (fingerprint) pairs.push({ s, fingerprint });
      else refused ??= `n8n's test of RPA Step Signing ${q(s.name, s.id)} names no key pair's fingerprint, so this cannot tell which RPA Step Verification checks its bots: pick RPA Step Verification and clear RPA Step Signing on it by hand`;
    }
    const v = await test(ch.verify.id);
    if (!refused && v.why) refused = `n8n could not test RPA Step Verification ${q(ch.verify.name, ch.verify.id)} (${v.why}; the API key needs the scope credential:read)`;
    // Taking the private key off a node that runs bots loses nothing, as long as the verify credential holds its public
    // key as a This Instance key, so the approvals made with it go on running.
    const trusted = v.ok ? thisInstanceFingerprints(v.message) : [];
    for (const { s, fingerprint } of pairs) {
      if (!refused && !trusted.includes(fingerprint)) refused = `RPA Step Signing ${q(s.name, s.id)} is a key pair (fingerprint ${fingerprint.slice(0, 16)}...) whose public key RPA Step Verification ${q(ch.verify.name, ch.verify.id)} does not hold as a This Instance key: add it there (Use This Instance), then run this again, or the bots approved with it stop`;
    }
    if (refused) refuse(ch, refused);
  }

  const where = (ch: Change, n: Json) => `${q(ch.workflow.name, ch.workflow.id)} (id ${clean(ch.workflow.id)}), node ${q(n.name)}`;
  const listLines = changes.flatMap((ch) => ch.nodes.map(({ node, signing }) => (ch.result === 'ready'
    ? `  ${where(ch, node)}: RPA Step Signing ${q(signing.name, signing.id)} -> RPA Step Verification ${q(ch.verify!.name, ch.verify!.id)}${ch.workflow.active === true ? ' (published: a new version, published again)' : ''}`
    : `  ${where(ch, node)}: NOT CHANGED: ${ch.note}.`)));
  const ready = changes.filter((ch) => ch.result === 'ready');
  // Who would read approved steps: each workflow by name, id, project and when it last changed.
  const projectOf = (w: Json) => { const p = ownerProject(w, 'workflow'); return p ? q(projectName(p)) : 'a project n8n does not name'; };
  const callerLine = (w: Json) => `    ${q(w.name, w.id)} (id ${clean(w.id)}) of project ${projectOf(w)}${typeof w.updatedAt === 'string' ? `, last changed ${clean(w.updatedAt)}` : ''}`;
  const readerName = (l: ReaderChange) => `${q(l.reader.name, l.reader.id)} (id ${clean(l.reader.id)}) of project ${projectOf(l.reader)}`;
  const listsLines = lists.flatMap((l) => [
    `  ${readerName(l)}${l.becomesList ? ': This workflow can be called by becomes the workflows in a list, with every workflow that calls it' : ''}; on its list of callers, these workflows that call it:`,
    ...l.add.map(callerLine),
  ]);
  const head = [
    ...c.lines(),
    '',
    `${FIX_FLAG}: on these Run Steps nodes RPA Step Verification takes the place of RPA Step Signing; nothing else in their workflows changes:`,
    ...(listLines.length ? listLines : ['  (none)']),
    `${FIX_FLAG}: these workflows may then read approved steps (who approved them, and how each bot works); nobody is taken off a list, and nothing else changes:`,
    ...(listsLines.length ? [...listsLines, `  ${WHO_CHANGED}`] : ['  (none)']),
  ];
  const all = () => [...changes, ...lists];
  const summary = () => {
    const count = (r: Result) => all().filter((ch) => ch.result === r).length;
    return { changed: count('changed'), draft: count('draft'), refused: count('refused') + count('refused_before'), failed: count('failed') };
  };
  const finish = (text: string[], asked: boolean): Outcome => {
    const s = summary();
    const left = c.findings.filter((f) => f.code !== 'signing_on_run_steps' && f.code !== 'reader_caller_not_listed').length
      + changes.filter((ch) => ch.result !== 'changed').reduce((n, ch) => n + ch.nodes.length, 0) + lists.filter((l) => l.result !== 'changed').length;
    const outcome = (r: Result) => (r === 'refused_before' ? 'refused' : r);
    const data = {
      ...c.report,
      fix: {
        asked, ...s,
        workflows: changes.map((ch) => ({ workflow: refOf(ch.workflow), nodes: ch.nodes.map((x) => String(x.node.name)), ...(ch.verify ? { verify: ch.verify } : {}), result: outcome(ch.result), ...(ch.note ? { note: ch.note } : {}) })),
        callers: lists.map((l) => ({ workflow: refOf(l.reader), add: l.add.map(refOf), result: outcome(l.result), ...(l.note ? { note: l.note } : {}) })),
      },
    };
    const all = [...text, ...(asked ? [`Changed ${s.changed}, saved as a draft ${s.draft}, refused ${s.refused}, failed ${s.failed}.`] : [])].join('\n');
    if (left === 0) return { env: { ok: true, command: COMMAND, data }, text: all };
    return { env: { ok: false, command: COMMAND, error: { code: 'FINDINGS', message: `${left} ${left === 1 ? 'finding is' : 'findings are'} left.`, fix: 'Read each line (data.findings and data.fix.workflows): each says the one thing to do.', decidedBy: 'person' }, data }, text: all, exit: 1 };
  };

  const writes = ready.length + lists.length;
  if (!writes) return finish([...head, 'Nothing to change.'], false);
  const interactive = c.deps.interactive ?? (() => process.stdin.isTTY === true && process.stderr.isTTY === true);
  if (!interactive()) {
    const text = [...head, `${FIX_FLAG} needs you at a terminal, to type ${CONFIRM_WORD}: run it by hand. Nothing was changed.`].join('\n');
    return { env: { ok: false, command: COMMAND, error: { code: 'NO_TERMINAL', message: `${FIX_FLAG} needs you at a terminal, to type ${CONFIRM_WORD}. Nothing was changed.`, fix: 'Run it by hand, at a terminal.', decidedBy: 'person' }, data: c.report }, text, exit: 2 };
  }
  const ask = c.deps.ask ?? askOnTerminal;
  // The list and what the change means, before the one question (on stderr: --json keeps stdout to its one object).
  process.stderr.write(`${redactor.redact([...head, PUBLISHED_AGAIN].join('\n'))}\n`);
  const answer = await ask(`Type ${CONFIRM_WORD} to change ${writes === 1 ? 'this workflow' : `these ${writes} workflows`}, anything else to stop: `);
  if (answer !== CONFIRM_WORD) {
    for (const ch of [...ready, ...lists]) Object.assign(ch, { result: 'refused_before', note: 'not changed: you did not type CHANGE' });
    return finish(['Nothing was changed.'], false);
  }

  const results: string[] = [];
  for (const ch of ready) {
    // Read again right before the write, written, read back (moveToVerify).
    const done = await moveToVerify(client, { workflow: ch.workflow, nodes: ch.nodes, verify: ch.verify!, project: ch.project! });
    Object.assign(ch, { result: done.result, ...(done.note ? { note: done.note } : {}) });
    for (const { node } of ch.nodes) results.push(`  ${where(ch, node)}: ${done.line}`);
  }

  // The lists of callers: only the reader's settings change; read again just before, read back after.
  for (const l of lists) {
    const id = String(l.reader.id);
    const ids = l.add.map((w) => String(w.id));
    const say = (result: Result, line: string, note?: string) => {
      Object.assign(l, { result, ...(note ? { note } : {}) });
      results.push(`  ${readerName(l)}: ${line}`);
    };
    let fresh: ApiResponse | undefined;
    try {
      fresh = await client.api('GET', `/workflows/${encodeURIComponent(id)}`);
    } catch {
      fresh = undefined;
    }
    if (fresh?.status !== 200 || !Array.isArray(fresh.json?.nodes)) {
      const why = fresh ? client.reason(fresh) : 'no answer';
      say(fresh?.status === 403 || fresh?.status === 404 ? 'refused' : 'failed', `refused by n8n (${why}): nothing changed.`, why);
      continue;
    }
    const w = fresh.json as Json;
    const was = callerIdsOf(w.settings);
    // Read again just now: one whose setting a person changed meanwhile (to any workflow, to none, or another) is left as it is.
    if (String(w.settings?.callerPolicy) !== l.policy) {
      say('failed', 'not changed: its This workflow can be called by changed in n8n since it was read. Run this again.', 'changed in n8n meanwhile');
      continue;
    }
    const settings = withCallers(w.settings, ids);
    let put: ApiResponse | undefined;
    let putError: string | undefined;
    if (settings) {
      try {
        put = await client.api('PUT', `/workflows/${encodeURIComponent(id)}?publishIfActive=true`, { name: w.name, nodes: w.nodes, connections: w.connections, settings });
      } catch (err) {
        putError = clean((err as Error).message);
      }
    }
    let back: ApiResponse | undefined;
    try {
      back = await client.api('GET', `/workflows/${encodeURIComponent(id)}`);
    } catch {
      back = undefined;
    }
    const now = back?.status === 200 ? callerIdsOf(back.json?.settings) : [];
    const written = back?.status === 200 && back.json?.settings?.callerPolicy === LIST && [...was, ...ids].every((x) => now.includes(x));
    const said = put ? client.reason(put) : putError ?? 'no answer';
    if (!written) {
      if (put && (put.status === 403 || put.status === 404)) say('refused', `refused by n8n (${said}): nothing changed.`, said);
      else say('failed', `FAILED (${said}): n8n did not keep the list as written.`, said);
      continue;
    }
    const wasLive = w.active === true || (typeof w.activeVersionId === 'string' && w.activeVersionId !== '');
    const live = !settings || !wasLive || (typeof back!.json.activeVersionId === 'string' && back!.json.activeVersionId === back!.json.versionId);
    if (!live) say('draft', `saved as a draft, still live with the old version: publish it in n8n (n8n said: ${said}).`, said);
    else say('changed', `its list of callers holds ${l.add.map((x) => q(x.name, x.id)).join(', ')}${settings && wasLive ? ', published again' : ''}.`);
  }
  // The list was printed before the question: the answer says what became of each.
  return finish(['Done:', ...results], true);
}
