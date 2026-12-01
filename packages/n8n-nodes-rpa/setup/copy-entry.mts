// `npx n8n-nodes-rpa workflow copy-entry <file | -> --name <name> --site-login-id <id> --site-login-name <name>`: the
// agent entry (RPA: 7 Agent entry, as the n8n MCP's get_workflow_details returned it) turned into Workflow SDK code for
// a copy on another RPA Site Login, for create_workflow_from_code. Offline: the file is only read.
//
// The copy differs from the entry only in its name, the address of Agent request (a new random path and webhook id) and
// the Site Login, bound by id, on Try steps, Import for approval and Check the active version. Every other node,
// parameter, setting and credential is the entry's. n8n's own json-to-code (@n8n/workflow-sdk 0.38.1) left out the
// branch on Import for approval's Repaired Steps output, and validate_workflow did not notice; this code declares every
// node, adds each one, and connects every output by number (`.connect(from, output, to, input)`), so no branch depends on
// how a chain is read. It refuses an entry whose Sign Steps node signs: a copy signs nothing (Check Only on).
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import { printable, usageError, type Outcome } from './envelope.mjs';
import { WORKFLOW_COPY_ENTRY_USAGE } from './options.mjs';

const COMMAND = 'workflow copy-entry';
/** An entry's JSON is a few hundred kilobytes at most. */
const MAX_BYTES = 4 * 1024 * 1024;
const RPA_NODE = 'n8n-nodes-rpa.playwright';
/** The entry's nodes the copy changes: by name, as the template names them (setup/entry.mts ENTRY_NODE). */
const TRIGGER = 'Agent request';
const SITE_NODES = ['Try steps', 'Import for approval', 'Check the active version'] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
interface WorkflowNode extends Obj { name: string; type: string; typeVersion: number; parameters?: Obj; credentials?: Record<string, unknown> }
interface Workflow { name?: unknown; nodes: WorkflowNode[]; connections: Obj; settings?: unknown }

const failed = (code: string, message: string, fix: string, decidedBy: 'agent' | 'person' = 'agent'): Outcome => ({ env: { ok: false, command: COMMAND, error: { code, message, fix, decidedBy } } });
const NOT_THE_ENTRY = (why: string) => failed(
  'NOT_THE_ENTRY',
  `This is not RPA: 7 Agent entry as get_workflow_details returns it: ${why}.`,
  'Read the entry with get_workflow_details({ workflowId: "<the entry\'s id>" }), save its whole answer to a file, and give that file.',
);

/** The workflow in what the file holds: the MCP tool's whole answer (structuredContent or its text), { workflow }, or the workflow. */
function workflowOf(input: unknown, unwrapped = false): Workflow | Outcome {
  if (!unwrapped && isObj(input) && (isObj(input.structuredContent) || Array.isArray(input.content))) {
    if (isObj(input.structuredContent)) return workflowOf(input.structuredContent, true);
    const text = (input.content as unknown[]).map((c) => (isObj(c) && c.type === 'text' && typeof c.text === 'string' ? c.text : undefined)).find((t) => t !== undefined);
    try {
      return text === undefined ? NOT_THE_ENTRY('it holds no workflow') : workflowOf(JSON.parse(text), true);
    } catch {
      return NOT_THE_ENTRY('its text is not JSON');
    }
  }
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

/** The copy as workflow JSON: the entry with its new name, address and Site Login. */
function copyOf(w: Workflow, name: string, siteLogin: { id: string; name: string }): Workflow {
  const nodes = structuredClone(w.nodes).map((x) => {
    const { id: _id, ...node } = x;
    if (node.name === TRIGGER) {
      node.parameters = { ...node.parameters, path: randomUUID() };
      node.webhookId = randomUUID();
    }
    if ((SITE_NODES as readonly string[]).includes(node.name)) node.credentials = { ...node.credentials, [CREDENTIALS.siteLogin]: { ...siteLogin } };
    return node as WorkflowNode;
  });
  const settings = isObj(w.settings) ? w.settings : { executionOrder: 'v1' };
  return { name, nodes, connections: w.connections, settings: { ...settings, availableInMCP: true } };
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

function readInput(path: string): string | Outcome {
  try {
    if (path === '-') return readFileSync(0, 'utf8');
    const stat = statSync(path);
    if (!stat.isFile()) return failed('NOT_READ', 'The file could not be read: it is missing, or it is a folder.', 'Give the file you saved get_workflow_details\' answer in.');
    if (stat.size > MAX_BYTES) return failed('FILE_TOO_LARGE', 'The file is too large for an entry (over 4 MB).', 'Give the file you saved get_workflow_details\' answer in.');
    return readFileSync(path, 'utf8');
  } catch {
    return failed('NOT_READ', 'The file could not be read: it is missing, or this user may not read it.', 'Give the file you saved get_workflow_details\' answer in.');
  }
}

/** A workflow or credential name as n8n takes it: 1 to 128 characters, no control character. */
const goodName = (s: string | undefined): s is string => s !== undefined && s.trim() !== '' && s.length <= 128 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s);
/** An n8n id: letters, digits, _ and -. */
const goodId = (s: string | undefined): s is string => s !== undefined && /^[A-Za-z0-9_-]{1,64}$/.test(s);

/** `workflow copy-entry` with its arguments (after `workflow copy-entry`). */
export function workflowCopyEntry(argv: string[]): Outcome {
  let values: { name?: string; 'site-login-id'?: string; 'site-login-name'?: string; out?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        json: { type: 'boolean' }, name: { type: 'string' }, 'site-login-id': { type: 'string' }, 'site-login-name': { type: 'string' }, out: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch {
    return usageError(COMMAND, 'Unknown option, or an option without its value.', WORKFLOW_COPY_ENTRY_USAGE);
  }
  if (values.help) return { env: { ok: true, command: COMMAND, data: { usage: WORKFLOW_COPY_ENTRY_USAGE } }, text: WORKFLOW_COPY_ENTRY_USAGE };
  if (positionals.length !== 1) return usageError(COMMAND, 'Give one file, the entry as get_workflow_details returned it, or - for standard input.', WORKFLOW_COPY_ENTRY_USAGE);
  const name = values.name;
  if (!goodName(name)) return usageError(COMMAND, 'Give --name, the copy\'s name, such as "RPA: 7 Agent entry (<site>)": 1 to 128 characters, no control character.', WORKFLOW_COPY_ENTRY_USAGE);
  const id = values['site-login-id'];
  const siteName = values['site-login-name'];
  if (!goodId(id) || !goodName(siteName)) {
    return usageError(COMMAND, 'Give --site-login-id and --site-login-name: the id and the name of the other site\'s RPA Site Login, as list_credentials gives them.', WORKFLOW_COPY_ENTRY_USAGE);
  }

  const text = readInput(positionals[0]);
  if (typeof text !== 'string') return text;
  let input: unknown;
  try {
    input = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return failed('NOT_JSON', 'The input is not valid JSON.', 'Give get_workflow_details\' answer as it returned it.');
  }
  const entry = workflowOf(input);
  if ('env' in entry) return entry;
  const refused = notAnEntry(entry);
  if (refused) return refused;
  const copy = copyOf(entry, name, { id, name: siteName });
  const code = sdkCode(copy);
  const nodeNames = copy.nodes.map((x) => x.name);
  const base = {
    name, siteLogin: { id, name: siteName }, nodes: nodeNames.length, nodeNames,
    changed: [`the name`, `the path and webhook id of ${TRIGGER}`, `the RPA Site Login on ${SITE_NODES.join(', ')}`],
    next: [
      `Pass the code to create_workflow_from_code with the name ${JSON.stringify(name)}, in the project of the entry.`,
      `Read the copy back with get_workflow_details: it must have ${nodeNames.length} nodes, named as nodeNames. If one is missing, archive the copy and tell the person.`,
      'Then validate_workflow, and publish_workflow when the person agrees. Call the copy as the entry, with its own id.',
    ],
  };
  if (values.out !== undefined) {
    const out = values.out;
    if (!out.trim()) return usageError(COMMAND, '--out needs a file name.', WORKFLOW_COPY_ENTRY_USAGE);
    if (existsSync(out)) return failed('FILE_EXISTS', 'The --out file is there already: workflow copy-entry never writes over a file.', 'Give the name of a new file, or remove that one first.');
    try {
      writeFileSync(out, code, { flag: 'wx' });
    } catch {
      return failed('FILE_NOT_WRITTEN', 'The --out file could not be written: its folder is missing, or this user may not write there.', 'Give a file in a folder this user may write to.');
    }
    return { env: { ok: true, command: COMMAND, data: { ...base, written: true } }, text: `Wrote the Workflow SDK code of the copy, ${nodeNames.length} nodes. ${base.next.join(' ')}` };
  }
  return { env: { ok: true, command: COMMAND, data: { ...base, code } }, text: code.replace(/\n$/, '') };
}
