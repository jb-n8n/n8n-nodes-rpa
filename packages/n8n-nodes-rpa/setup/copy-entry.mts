// `npx n8n-nodes-rpa workflow copy-entry <file | -> --name <name> --site-login-id <id> --site-login-name <name>`: the
// agent entry (RPA: Coding agent access, as the n8n MCP's get_workflow_details returned it) turned into Workflow SDK
// code for a copy on another RPA Site Login, for create_workflow_from_code. Offline: the file is only read.
//
// The copy differs from the entry only in its name, the address of Agent request (a new random path and webhook id) and
// the Site Login, bound by id, on Try steps, Import for approval and Check the active version, and named in Set by
// setup (importSiteLoginId and importSiteLogin, added as the template has them when the entry predates them), so the
// copy's approve answers needsForm before Import for approval signs in when RPA: Approve by email signs for another
// one. Every other node, parameter, setting and credential is the entry's, and every credential slot n8n shows on an
// RPA node is bound by id: create_workflow_from_code fills an empty one with the project's first credential of its type
// (n8n 2.45 gave Try steps and Import for approval the project's first RPA Step Signing of 0.2), so the copy fills it with the
// entry's own credential of that type and names any it cannot (`open`). n8n's own json-to-code (@n8n/workflow-sdk
// 0.38.1) left out the branch on Import for approval's Repaired Steps output, and validate_workflow did not notice;
// this code declares every node, adds each one, and connects every output by number (`.connect(from, output, to,
// input)`), so no branch depends on how a chain is read. It refuses an entry whose Sign Steps node signs: a copy signs
// nothing (Check Only on).
import { randomUUID } from 'node:crypto';
import { CREDENTIALS, HIDDEN_BY_RUNS_ON, RUNS_ON_OPERATIONS, runsOnDefault, SHARE_ACROSS_WORKERS } from '../nodes/Playwright/config.js';
import { STEP_VERIFY_CREDENTIAL } from '../nodes/Playwright/step-credentials.js';
import { ENTRY_NODE, loadEntryTemplate } from './entry.mjs';
import { failure, isObj, parseJson, readArgs, readStdinText, readTextFile, toolAnswer, usageAnswer, writeNewFile, type Obj } from './command.mjs';
import { printable, usageError, type Outcome } from './envelope.mjs';
import { WORKFLOW_COPY_ENTRY_USAGE } from './options.mjs';

const COMMAND = 'workflow copy-entry';
/** An entry's JSON is a few hundred kilobytes at most. */
const MAX_BYTES = 4 * 1024 * 1024;
const RPA_NODE = 'n8n-nodes-rpa.playwright';
/** The entry's nodes the copy changes: by name, as the template names them. */
const TRIGGER = ENTRY_NODE.trigger;
const SITE_NODES = [ENTRY_NODE.tryNode, ENTRY_NODE.importNode, ENTRY_NODE.check] as const;

interface WorkflowNode extends Obj { name: string; type: string; typeVersion: number; parameters?: Obj; credentials?: Record<string, unknown> }
interface Workflow { name?: unknown; nodes: WorkflowNode[]; connections: Obj; settings?: unknown }

const failed = (code: string, message: string, fix: string, decidedBy?: 'agent' | 'person'): Outcome => failure(COMMAND, code, message, fix, decidedBy);
const NOT_THE_ENTRY = (why: string) => failed(
  'NOT_THE_ENTRY',
  `This is not RPA: Coding agent access as get_workflow_details returns it: ${why}.`,
  'Read the entry with get_workflow_details({ workflowId: "<the entry\'s id>" }), save its whole answer to a file, and give that file.',
);

/** The workflow in what the file holds: the MCP tool's whole answer (structuredContent or its text), { workflow }, or the workflow. */
function workflowOf(answer: unknown): Workflow | Outcome {
  const unwrapped = toolAnswer(answer);
  if ('problem' in unwrapped) return NOT_THE_ENTRY(unwrapped.problem === 'noText' ? 'it holds no workflow' : 'its text is not JSON');
  const input = unwrapped.value;
  const w = isObj(input) && isObj(input.workflow) ? input.workflow : input;
  if (!isObj(w) || !Array.isArray(w.nodes) || !isObj(w.connections)) return NOT_THE_ENTRY('it has no nodes and connections');
  const nodes = w.nodes.filter(isObj);
  if (nodes.length !== w.nodes.length || !nodes.every((x) => typeof x.name === 'string' && typeof x.type === 'string' && typeof x.typeVersion === 'number')) {
    return NOT_THE_ENTRY('a node has no name, type or version');
  }
  return { name: w.name, nodes: nodes as WorkflowNode[], connections: w.connections, settings: w.settings };
}

/** Why `w` is not an entry this command copies, or undefined. */
function notAnEntry(w: Workflow): Outcome | undefined {
  const byName = (name: string) => w.nodes.find((x) => x.name === name);
  if (!/\.webhook$/.test(byName(TRIGGER)?.type ?? '')) return NOT_THE_ENTRY(`it has no webhook node named "${TRIGGER}"`);
  for (const name of SITE_NODES) if (byName(name)?.type !== RPA_NODE) return NOT_THE_ENTRY(`it has no RPA node named "${name}"`);
  const signs = w.nodes.filter((x) => x.type === RPA_NODE && x.parameters?.operation === 'signSteps' && x.parameters?.checkOnly !== true);
  if (signs.length) {
    return failed(
      'SIGNS',
      `Its Sign Steps node "${printable(signs[0].name).slice(0, 80)}" signs (Check Only is off): the entry and its copies sign nothing.`,
      'Ask the person: the entry\'s Check the active version keeps Check Only on. They run npx n8n-nodes-rpa setup again to bring the entry back to its template; then read it again.',
      'person',
    );
  }
  for (const [from, byType] of Object.entries(w.connections)) {
    if (!isObj(byType) || Object.keys(byType).some((type) => type !== 'main')) return NOT_THE_ENTRY(`"${printable(from).slice(0, 80)}" has a connection that is not main`);
  }
  return undefined;
}

type Ref = { id: string; name: string };
/** A credential slot of a node, by the node's name and the credential's type. */
interface Slot { node: string; credentialType: string }
const LABEL: Record<string, string> = {
  [CREDENTIALS.browser]: 'RPA Browser', [CREDENTIALS.siteLogin]: 'RPA Site Login', [CREDENTIALS.signing]: 'RPA Step Signing', [STEP_VERIFY_CREDENTIAL]: 'RPA Step Verification', [CREDENTIALS.redis]: 'RPA Redis',
  [CREDENTIALS.desktopRunner]: 'RPA Desktop Runner', [CREDENTIALS.secretVariables]: 'RPA Secret Variables',
};
const refOf = (c: unknown): Ref | undefined => (isObj(c) && typeof c.name === 'string' && (typeof c.id === 'string' || typeof c.id === 'number') && String(c.id) !== '' ? { id: String(c.id), name: c.name } : undefined);

/**
 * The credential slots n8n shows on an RPA node (Playwright.node.ts `credentials`, by their displayOptions, with the
 * parameters' defaults): the ones create_workflow_from_code fills when they hold no id. test/cli-copy-entry.test.ts checks
 * them against the node's own description, as n8n reads it.
 */
function shownSlots(x: WorkflowNode): string[] {
  const p = x.parameters ?? {};
  const op = typeof p.operation === 'string' ? p.operation : '';
  const { browser, siteLogin, signing, redis, desktopRunner, secretVariables } = CREDENTIALS;
  const verify = STEP_VERIFY_CREDENTIAL;
  const slots = op === 'signSteps' ? [siteLogin, signing, verify]
    : op === 'importSteps' ? [browser, siteLogin, redis, verify, desktopRunner]
      : op === 'runSteps' ? [browser, siteLogin, signing, redis, desktopRunner, secretVariables, verify] : [browser];
  if (!RUNS_ON_OPERATIONS.includes(op)) return slots;
  const runsOn = typeof p.runsOn === 'string' ? p.runsOn : runsOnDefault(x.typeVersion);
  const hidden: string[] = runsOn === 'browser' || runsOn === 'desktop' ? [...HIDDEN_BY_RUNS_ON[runsOn]] : [];
  // Version 2 shows RPA Redis only with Share Login Breaker Across Workers on (its default is off).
  if (x.typeVersion >= 2 && p[SHARE_ACROSS_WORKERS] !== true) hidden.push(redis);
  return slots.filter((t) => !hidden.includes(t));
}

/** The Site Login a workflow imports with, as Set by setup names it: each name's assignment, from the template. */
const IMPORT_FACTS = ['importSiteLoginId', 'importSiteLogin'] as const;

/**
 * Set by setup's parameters naming `siteLogin` as the one the copy imports with: the entry's assignments of it set, or
 * the template's added (an entry the setup command made before Set by setup named it). Unchanged when they are not a
 * list of assignments.
 */
function factsNaming(parameters: Obj | undefined, siteLogin: Ref): Obj | undefined {
  const list = isObj(parameters) && isObj(parameters.assignments) ? parameters.assignments.assignments : undefined;
  if (!Array.isArray(list)) return parameters;
  const value = { importSiteLoginId: siteLogin.id, importSiteLogin: siteLogin.name };
  const template = (loadEntryTemplate().nodes as WorkflowNode[]).find((x) => x.name === ENTRY_NODE.facts)?.parameters?.assignments;
  const shipped = isObj(template) && Array.isArray(template.assignments) ? template.assignments.filter(isObj) : [];
  const assignments = list.map((a) => (isObj(a) && (IMPORT_FACTS as readonly unknown[]).includes(a.name) ? { ...a, value: value[a.name as keyof typeof value] } : a));
  for (const name of IMPORT_FACTS) {
    if (assignments.some((a) => isObj(a) && a.name === name)) continue;
    const t = shipped.find((a) => a.name === name);
    if (t) assignments.push({ ...t, value: value[name] });
  }
  return { ...parameters, assignments: { ...(parameters!.assignments as Obj), assignments } };
}

/**
 * The copy as workflow JSON: the entry with its new name, address and Site Login, and every slot n8n shows on an RPA node
 * bound: an empty one takes the entry's own credential of its type (Check the active version's first, so the signing key
 * is the one the entry checks with; the Site Login is the copy's). `filled` names the slots it bound so, `open` the ones
 * the entry has no credential of that type for.
 */
function copyOf(w: Workflow, name: string, siteLogin: Ref): { copy: Workflow; filled: (Slot & { credential: Ref })[]; open: Slot[] } {
  const nodes = structuredClone(w.nodes).map((x) => {
    const { id: _id, ...node } = x;
    if (node.name === TRIGGER) {
      node.parameters = { ...node.parameters, path: randomUUID() };
      node.webhookId = randomUUID();
    }
    if ((SITE_NODES as readonly string[]).includes(node.name)) node.credentials = { ...node.credentials, [CREDENTIALS.siteLogin]: { ...siteLogin } };
    if (node.name === ENTRY_NODE.facts) node.parameters = factsNaming(node.parameters, siteLogin);
    return node as WorkflowNode;
  });
  const own = new Map<string, Ref>([[CREDENTIALS.siteLogin, siteLogin]]);
  const check = nodes.filter((x) => x.name === ENTRY_NODE.check);
  for (const x of [...check, ...nodes]) {
    for (const [type, c] of Object.entries(x.credentials ?? {})) {
      const ref = refOf(c);
      if (ref && !own.has(type)) own.set(type, ref);
    }
  }
  const filled: (Slot & { credential: Ref })[] = [];
  const open: Slot[] = [];
  for (const x of nodes) {
    if (x.type !== RPA_NODE || x.disabled === true) continue;
    for (const type of shownSlots(x)) {
      if (refOf(x.credentials?.[type])) continue;
      const ref = own.get(type);
      if (!ref) {
        open.push({ node: x.name, credentialType: type });
        continue;
      }
      x.credentials = { ...x.credentials, [type]: { ...ref } };
      filled.push({ node: x.name, credentialType: type, credential: { ...ref } });
    }
  }
  const settings = isObj(w.settings) ? w.settings : { executionOrder: 'v1' };
  return { copy: { name, nodes, connections: w.connections, settings: { ...settings, availableInMCP: true } }, filled, open };
}

/** "the RPA Step Signing on Try steps and Import for approval", one phrase per credential type, with what it was set to. */
function slotsSaid(slots: (Slot & { credential?: Ref })[]): string[] {
  const byType = new Map<string, { on: string[]; credential?: Ref }>();
  for (const s of slots) byType.set(s.credentialType, { on: [...(byType.get(s.credentialType)?.on ?? []), s.node], credential: s.credential });
  const and = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
  return [...byType].map(([type, { on, credential }]) => `the ${LABEL[type] ?? type} on ${and(on)}${credential ? `, empty on the entry: the entry's own "${printable(credential.name).slice(0, 80)}" (id ${credential.id})` : ''}`);
}

const RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while',
  'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private', 'protected', 'public', 'await', 'async', 'arguments', 'eval', 'undefined',
  'workflow', 'node', 'trigger', 'sticky', 'placeholder', 'newCredential', 'ifElse', 'switchCase', 'merge', 'splitInBatches', 'nextBatch', 'expr', 'nodeJson', 'wf',
]);
/** One variable name per node: its name in lower case with _ between words, unique, never a keyword or an SDK function. */
function variables(nodes: WorkflowNode[]): Map<string, string> {
  const used = new Set<string>();
  const names = new Map<string, string>();
  for (const x of nodes) {
    let base = x.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!base || /^\d/.test(base) || RESERVED.has(base)) base = `node_${base}`.replace(/_+$/, '');
    let v = base;
    for (let k = 2; used.has(v); k++) v = `${base}_${k}`;
    used.add(v);
    names.set(x.name, v);
  }
  return names;
}

/**
 * Workflow SDK code for `w`: every value as JSON text (double-quoted strings, which the SDK's parser reads as they are),
 * each credential as newCredential(name, id), each sticky note with sticky(), the webhook with trigger(), then the
 * workflow with every node added and every connection made by output and input number.
 */
export function sdkCode(w: Workflow): string {
  const v = variables(w.nodes);
  const j = (x: unknown) => JSON.stringify(x);
  const lines: string[] = [];
  for (const x of w.nodes) {
    const { type, typeVersion, credentials, parameters, ...rest } = x;
    if (type === 'n8n-nodes-base.stickyNote') {
      const { content, ...look } = parameters ?? {};
      lines.push(`const ${v.get(x.name)} = sticky(${j(String(content ?? ''))}, [], ${j({ ...look, ...rest })});`);
      continue;
    }
    const creds = Object.entries(credentials ?? {}).flatMap(([key, c]) => {
      if (!isObj(c) || typeof c.name !== 'string') return [];
      const id = c.id === undefined || c.id === null || c.id === '' ? '' : `, ${j(String(c.id))}`;
      return [`${j(key)}: newCredential(${j(c.name)}${id})`];
    });
    const config = j({ ...rest, parameters: parameters ?? {} }).slice(1, -1);
    const builder = /trigger/i.test(type) || /\.webhook$/.test(type) ? 'trigger' : 'node';
    lines.push(`const ${v.get(x.name)} = ${builder}({ "type": ${j(type)}, "version": ${j(typeVersion)}, "config": { ${config}${creds.length ? `, "credentials": { ${creds.join(', ')} }` : ''} } });`);
  }
  const chain = [`export default workflow("", ${j(w.name)}, ${j(w.settings)})`, ...w.nodes.map((x) => `  .add(${v.get(x.name)})`)];
  for (const [from, byType] of Object.entries(w.connections)) {
    const outputs = isObj(byType) && Array.isArray(byType.main) ? byType.main : [];
    outputs.forEach((targets, output) => {
      for (const t of Array.isArray(targets) ? targets : []) {
        if (!isObj(t) || !v.has(from) || typeof t.node !== 'string' || !v.has(t.node)) continue;
        chain.push(`  .connect(${v.get(from)}, ${output}, ${v.get(t.node)}, ${typeof t.index === 'number' ? t.index : 0})`);
      }
    });
  }
  return `${lines.join('\n')}\n\n${chain.join('\n')};\n`;
}

/** The entry's text from the file, or from standard input for `-`: either way at most MAX_BYTES. */
async function readInput(path: string): Promise<string | Outcome> {
  const fix = 'Give the file you saved get_workflow_details\' answer in.';
  const unreadable = failed('FILE_NOT_READ', 'The file could not be read: it is missing, or this user may not read it.', fix);
  const tooLarge = failed('FILE_TOO_LARGE', 'The file is too large for an entry (over 4 MB).', fix);
  if (path === '-') return readStdinText(MAX_BYTES, { tooLarge, unreadable });
  return readTextFile(path, MAX_BYTES, {
    notFile: failed('FILE_NOT_READ', 'The file could not be read: it is missing, or it is a folder.', fix),
    tooLarge,
    unreadable,
  });
}

/** A workflow or credential name as n8n takes it: 1 to 128 characters, no control character. */
const goodName = (s: string | undefined): s is string => s !== undefined && s.trim() !== '' && s.length <= 128 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s);
/** An n8n id: letters, digits, _ and -. */
const goodId = (s: string | undefined): s is string => s !== undefined && /^[A-Za-z0-9_-]{1,64}$/.test(s);

/** `workflow copy-entry` with its arguments (after `workflow copy-entry`). */
export async function workflowCopyEntry(argv: string[]): Promise<Outcome> {
  const args = readArgs(COMMAND, argv, WORKFLOW_COPY_ENTRY_USAGE, {
    name: { type: 'string' }, 'site-login-id': { type: 'string' }, 'site-login-name': { type: 'string' }, out: { type: 'string' },
  });
  if ('env' in args) return args;
  const { values, positionals } = args;
  if (values.help) return usageAnswer(COMMAND, WORKFLOW_COPY_ENTRY_USAGE);
  if (positionals.length !== 1) return usageError(COMMAND, 'Give one file, the entry as get_workflow_details returned it, or - for standard input.', WORKFLOW_COPY_ENTRY_USAGE);
  const name = values.name;
  if (!goodName(name)) return usageError(COMMAND, 'Give --name, the copy\'s name, such as "RPA: Coding agent access (<site>)": 1 to 128 characters, no control character.', WORKFLOW_COPY_ENTRY_USAGE);
  const id = values['site-login-id'];
  const siteName = values['site-login-name'];
  if (!goodId(id) || !goodName(siteName)) {
    return usageError(COMMAND, 'Give --site-login-id and --site-login-name: the id and the name of the other site\'s RPA Site Login, as list_credentials gives them.', WORKFLOW_COPY_ENTRY_USAGE);
  }

  const text = await readInput(positionals[0]);
  if (typeof text !== 'string') return text;
  const json = parseJson(text);
  if (!json) return failed('NOT_JSON', 'The input is not valid JSON.', 'Give get_workflow_details\' answer as it returned it.');
  const entry = workflowOf(json.value);
  if ('env' in entry) return entry;
  const refused = notAnEntry(entry);
  if (refused) return refused;
  const { copy, filled, open } = copyOf(entry, name, { id, name: siteName });
  const code = sdkCode(copy);
  const nodeNames = copy.nodes.map((x) => x.name);
  // Each node's credentials as the code binds them: what the copy read back must hold, no more and no fewer.
  const credentials = Object.fromEntries(copy.nodes.flatMap((x) => {
    const refs = Object.entries(x.credentials ?? {}).flatMap(([type, c]) => (isObj(c) && typeof c.name === 'string' ? [[type, { id: String(c.id ?? ''), name: c.name }]] : []));
    return refs.length ? [[x.name, Object.fromEntries(refs)]] : [];
  }));
  const base = {
    name, siteLogin: { id, name: siteName }, nodes: nodeNames.length, nodeNames, credentials, filled, open,
    changed: [
      `the name`, `the path and webhook id of ${TRIGGER}`, `the RPA Site Login on ${SITE_NODES.join(', ')}`,
      `the RPA Site Login ${ENTRY_NODE.facts} names as the one the copy imports with`,
      ...slotsSaid(filled),
    ],
    next: [
      `Pass the code to create_workflow_from_code with the name ${JSON.stringify(name)}, in the project of the entry.`,
      `Read the copy back with get_workflow_details: it must have ${nodeNames.length} nodes, named as nodeNames, and each node exactly the credentials in credentials (type and id), no other.`
      + `${open.length ? ` But n8n fills ${slotsSaid(open).join(', and ')} with the project's first credential of that type, as the entry has none: tell the person which one it took.` : ''}`
      + ' If a node or a credential is missing or differs, or n8n added one, archive the copy and tell the person.',
      'Then validate_workflow, and publish_workflow when the person agrees. Call the copy as the entry, with its own id.',
    ],
  };
  if (values.out !== undefined) {
    const notWritten = writeNewFile(COMMAND, WORKFLOW_COPY_ENTRY_USAGE, values.out, code);
    if (notWritten) return notWritten;
    return { env: { ok: true, command: COMMAND, data: { ...base, written: true } }, text: `Wrote the Workflow SDK code of the copy, ${nodeNames.length} nodes. ${base.next.join(' ')}` };
  }
  return { env: { ok: true, command: COMMAND, data: { ...base, code } }, text: code.replace(/\n$/, '') };
}
