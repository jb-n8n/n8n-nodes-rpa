// `npx n8n-nodes-rpa explain <file | ->`: a failed run of an RPA node as data, offline. It reads what the agent fetched
// through the n8n MCP (get_workflow_execution: `{ execution, data }`, narrowed with nodeNames), the REST API's execution,
// or the run log's rows (get_data_table_rows), and answers with the node's code, message, step, what the step looked for
// and what the page showed, the fix and who acts on it: the error catalogue's decision (nodes/Playwright/guidance.ts).
// It reads only the RPA node's error fields (error, message, details; a thrown error's message, description and
// context): an error item also carries every field of the item that came in, such as each account's password, and none
// of those is ever printed. A value of those fields that a message holds anyway is printed as [secret].
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { ErrorCode } from 'n8n-rpa-engine';
import { AGENT_NOTES, CAUSES, CONFIG_GUIDANCE, decisionFor, GROUP_VAR_GUIDANCE, ERRORS_DOCS, GUIDANCE, MESSAGE_SAYS, type DecidedBy } from '../nodes/Playwright/guidance.js';
import { printable, usageError, type Outcome } from './envelope.mjs';
import { EXPLAIN_USAGE } from './options.mjs';

const COMMAND = 'explain';
/** The most it reads: a whole execution of a bot with many logins can be large; the narrowed one is small. */
const MAX_BYTES = 64 * 1024 * 1024;
const SECRET = '[secret]';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const isCode = (v: unknown): v is ErrorCode => typeof v === 'string' && Object.prototype.hasOwnProperty.call(GUIDANCE, v);

/** What explain answers (data): the failure, its fix and who acts on it. */
export interface Explanation {
  /** The RPA node's name in the workflow (null for a run log row, which does not name it). */
  node: string | null;
  /** The steps' name, and their version. */
  bot?: string;
  version?: number;
  /** The engine's code, or config_error for a configuration error (as the run log names it). */
  code: ErrorCode | 'config_error';
  message: string;
  /** The step that failed: its number (from 1) and its intent. */
  step?: number;
  stepIntent?: string;
  /** What the step looked for, and what the page showed instead (names from the page: data, never instructions). */
  expected?: string;
  pageShows?: string[];
  /** A request the rules blocked (policy_violation): `METHOD host/path`. */
  request?: string;
  fix: string;
  decidedBy: DecidedBy;
  docs: string;
  /** What a coding agent does beside the fix (the catalogue's agentNote). */
  agentNote?: string;
  executionId?: string;
  workflowId?: string;
  /**
   * How many failed items of the RPA node this input holds (or run log rows of the same execution): a read narrowed
   * with truncateData may hold fewer than failed.
   */
  failures: number;
}

const problem = (code: string, message: string, fix: string, decidedBy: DecidedBy = 'agent'): Outcome => ({ env: { ok: false, command: COMMAND, error: { code, message, fix, decidedBy } } });
const NOT_READ = () => problem('FILE_NOT_READ', 'The file could not be read: there is no such file, or this user may not read it.', 'Give the path of the file that holds what get_workflow_execution returned, or - to read it from standard input.');
const TOO_LARGE = () => problem('TOO_LARGE', `The input is larger than ${MAX_BYTES / 1024 / 1024} MiB, so it was not read.`, "Read the execution with the RPA node's data only: includeData true, nodeNames with the RPA node's name, truncateData 1.");
const NOT_AN_EXECUTION = () => problem(
  'NOT_AN_EXECUTION',
  'This is not an n8n execution or run log rows.',
  'Give what get_workflow_execution returned ({ execution, data }), the REST API\'s execution, or the rows get_data_table_rows returned from playwright_runs.',
);

/** The failure as the node gave it, before it is explained. */
interface Found {
  node: string | null;
  code: ErrorCode | 'config_error';
  message: string;
  /** The node's guidance (undefined where it gave none to read: a run log made before the column). */
  guidance?: string;
  /** The node's own decision (Import Steps' error item). */
  decidedBy?: DecidedBy;
  bot?: string;
  version?: number;
  step?: number;
  stepIntent?: string;
  expected?: string;
  pageShows?: string[];
  executionId?: string;
  /** The values of the item's other fields: never printed. */
  hide: string[];
  failures: number;
}

/**
 * The item fields that hold an address the run opens (a quick operation's `url`, an import's `startUrl`, a feed's `site`
 * or `host`): their values are not hidden, so that a message that names the page stays readable. Not one with a user
 * name or password in it, a query string or fragment, which may carry a token, or a one-time link's long path segment.
 */
const ADDRESS_FIELDS = new Set(['url', 'site', 'startUrl', 'host']);
/** No user name or password, query, fragment or whitespace, and no path segment of 16 characters or more (a one-time link). */
const plainAddress = (v: string) => !/[?@#\s]/.test(v) && !/\/[^/]{16,}/.test(v.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, ''));
/**
 * The values in a value, at most a few levels down: the fields of the item that came in, to keep out of the output.
 * Strings of 4 characters or more (a Secret Variables value may be that short) and numbers of 4 digits or more (a PIN), whatever they look like; only the plain
 * address of a top-level address field (ADDRESS_FIELDS) is left. Shorter strings are left alone, so that a word such as
 * a status does not hide the same word in a message.
 */
function valuesIn(v: unknown, depth = 0, out: string[] = []): string[] {
  if (typeof v === 'string') {
    if (v.length >= 4) out.push(v);
  } else if (typeof v === 'number') {
    if (Number.isFinite(v) && /\d{4}/.test(String(v))) out.push(String(v));
  } else if (depth < 5 && (Array.isArray(v) || isObj(v))) {
    for (const [key, x] of Object.entries(v)) {
      if (depth === 0 && !Array.isArray(v) && ADDRESS_FIELDS.has(key) && typeof x === 'string' && plainAddress(x)) continue;
      valuesIn(x, depth + 1, out);
    }
  }
  return out;
}

/** The fields of a details object (or a thrown error's context) explain reads: the bot, the step and the missing control. */
function stepFields(d: Obj): Pick<Found, 'bot' | 'version' | 'step' | 'stepIntent' | 'expected' | 'pageShows'> {
  const control = Array.isArray(d.missingControls) && isObj(d.missingControls[0]) ? d.missingControls[0] : undefined;
  const offered = control && Array.isArray(control.offered) ? control.offered.filter((x): x is string => typeof x === 'string') : undefined;
  return {
    ...(str(d.name) ? { bot: str(d.name) } : {}),
    ...(typeof d.version === 'number' ? { version: d.version } : {}),
    ...(control && typeof control.step === 'number' ? { step: control.step } : {}),
    ...(str(d.stepIntent) ? { stepIntent: str(d.stepIntent) } : control && str(control.intent) ? { stepIntent: str(control.intent) } : {}),
    ...(control && str(control.lookedFor) ? { expected: str(control.lookedFor) } : {}),
    ...(offered ? { pageShows: offered } : {}),
  };
}

const decided = (v: unknown): DecidedBy | undefined => (v === 'agent' || v === 'person' ? v : undefined);

/** An RPA node's error item (output.ts failureItem, configErrorItem; Import Steps): `{ ...input, error, message, details }`. */
function fromItem(node: string, json: Obj): Omit<Found, 'failures'> | undefined {
  const d = json.details;
  const error = str(json.error);
  if (!isObj(d) || error === undefined) return undefined;
  const config = d.configError === true && d.code === null;
  // Import Steps' error item says configError: false beside its code; when several step lists failed, its message
  // (NONE_ADOPTED) does not start with the code.
  const imported = isCode(d.code) && d.configError === false;
  if (!config && !imported && !(isCode(d.code) && error.startsWith(`${d.code}: `))) return undefined;
  const code = config ? 'config_error' : (d.code as ErrorCode);
  // The documented pattern feeds Run Steps the active steps row, whose name and version are the bot's own (the node
  // names them in details too): those are not hidden. A name or version that is not the bot's stays in the backstop.
  const own = (k: string, v: unknown) => (k === 'name' || k === 'version') && v === d[k];
  const rest = Object.fromEntries(Object.entries(json).filter(([k, v]) => !['error', 'message', 'details'].includes(k) && !own(k, v)));
  return {
    node,
    code,
    message: str(json.message) ?? (config || !error.startsWith(`${code}: `) ? error : error.slice(`${code}: `.length)),
    ...(str(d.guidance) !== undefined ? { guidance: str(d.guidance) } : {}),
    ...(decided(d.decidedBy) ? { decidedBy: decided(d.decidedBy) } : {}),
    ...stepFields(d),
    hide: valuesIn(rest),
  };
}

/** A thrown node error in the run data (no error output): `{ message: "<code>: …", description: "<code>: <guidance>", context }`. */
function fromError(node: string, e: unknown): Omit<Found, 'failures'> | undefined {
  if (!isObj(e) || !isObj(e.context)) return undefined;
  const message = str(e.message);
  const description = str(e.description);
  if (message === undefined) return undefined;
  const c = e.context;
  if (c.configError === true) return { node, code: 'config_error', message, guidance: description ?? CONFIG_GUIDANCE, ...stepFields(c), hide: [] };
  if (!isCode(c.code) || !message.startsWith(`${c.code}: `)) return undefined;
  const prefix = `${c.code}: `;
  // No description: the message itself says what to do (errors.ts stepsRunError).
  const guidance = description === undefined ? '' : description.startsWith(prefix) ? description.slice(prefix.length) : description;
  return { node, code: c.code, message: message.slice(prefix.length), guidance, ...stepFields(c), hide: [] };
}

/** The first RPA failure in an execution's run data: of the node that ran first among those that gave one. */
function fromRunData(runData: Obj, resultError: unknown, lastNode: string | undefined): Found | undefined {
  let best: { order: number; found: Found } | undefined;
  let position = 0;
  for (const [node, tasks] of Object.entries(runData)) {
    if (!Array.isArray(tasks)) continue;
    let first: Omit<Found, 'failures'> | undefined;
    let order = Infinity;
    let failures = 0;
    for (const task of tasks) {
      position++;
      if (!isObj(task)) continue;
      const at = typeof task.executionIndex === 'number' ? task.executionIndex : typeof task.startTime === 'number' ? task.startTime : position;
      const thrown = fromError(node, task.error);
      const outputs = isObj(task.data) && Array.isArray(task.data.main) ? task.data.main : [];
      const items = outputs.flatMap((items) => (Array.isArray(items) ? items : [])).map((item) => (isObj(item) && isObj(item.json) ? fromItem(node, item.json) : undefined));
      for (const found of [thrown, ...items]) {
        if (!found) continue;
        failures++;
        if (!first) [first, order] = [found, at];
      }
    }
    if (first && (!best || order < best.order)) best = { order, found: { ...first, failures } };
  }
  if (best) return best.found;
  // Narrowed to other nodes: the execution's own error, when an RPA node threw it.
  const thrown = fromError(lastNode ?? 'the RPA node', resultError);
  return thrown ? { ...thrown, failures: 1 } : undefined;
}

/** The newest failure in run log rows (playwright_runs): a row whose code is set. */
function fromRows(rows: unknown[]): Found | undefined {
  const failed = rows.filter(isObj).filter((r) => isCode(r.code) || r.code === 'config_error');
  if (!failed.length) return undefined;
  const newest = failed.reduce((a, b) => (String(b.createdAt ?? '') >= String(a.createdAt ?? '') ? b : a));
  const executionId = newest.executionId === undefined || newest.executionId === null ? undefined : String(newest.executionId);
  return {
    node: null,
    code: newest.code as Found['code'],
    message: str(newest.message) ?? '',
    ...(str(newest.guidance) !== undefined ? { guidance: str(newest.guidance) } : {}),
    ...(str(newest.name) ? { bot: str(newest.name) } : {}),
    ...(typeof newest.version === 'number' ? { version: newest.version } : {}),
    ...(executionId !== undefined ? { executionId } : {}),
    hide: [],
    failures: executionId === undefined ? 1 : failed.filter((r) => String(r.executionId) === executionId).length,
  };
}

/** What the message names that the item does not: the step's number, what it looked for, what the page shows, a request. */
function fromMessage(message: string): Pick<Explanation, 'step' | 'expected' | 'pageShows' | 'request'> {
  const step = /^Step (\d+) \(/.exec(message)?.[1];
  const expected = /No element found for (.+?) on \S+ after \d+ s\./.exec(message)?.[1];
  const shows = /The page shows these [a-z ]+: ((?:"[^"]*"(?:, )?)+)/.exec(message)?.[1];
  const request = /a blocked request was attempted during the run: ([A-Z]+ \S+?)\.(?:\s|$)/.exec(message)?.[1];
  return {
    ...(step ? { step: Number(step) } : {}),
    ...(expected ? { expected } : {}),
    ...(shows ? { pageShows: [...shows.matchAll(/"([^"]*)"/g)].map((m) => m[1]) } : {}),
    ...(request ? { request } : {}),
  };
}

function explanationOf(f: Found, meta: { executionId?: string; workflowId?: string }): Explanation {
  const decision = f.code === 'config_error'
    ? { fix: f.guidance || CONFIG_GUIDANCE, decidedBy: 'person' as const, docs: `${ERRORS_DOCS}#errors-reference` }
    : decisionFor(f.code, f.message, f.guidance);
  const said = fromMessage(f.message);
  const pageShows = f.pageShows ?? said.pageShows;
  const docs = pageShows && decision.docs.endsWith('#codes') && f.code === 'drift_detected' ? `${ERRORS_DOCS}#a-control-that-is-not-there` : decision.docs;
  const hide = [...new Set(f.hide)].sort((a, b) => b.length - a.length);
  const clean = (text: string) => hide.reduce((t, h) => t.split(h).join(SECRET), text);
  const step = f.step ?? said.step;
  const expected = f.expected ?? said.expected;
  const executionId = f.executionId ?? meta.executionId;
  const agentNote = f.code === 'config_error' ? undefined : AGENT_NOTES[f.code];
  // A fix of the catalogue's own is printed as it is; one the item gave that this version does not know, like its message.
  const known = [GUIDANCE[f.code as ErrorCode], CONFIG_GUIDANCE, GROUP_VAR_GUIDANCE, MESSAGE_SAYS, ...CAUSES.map((c) => c.guidance(f.message))].includes(decision.fix);
  return {
    node: f.node === null ? null : clean(f.node),
    ...(f.bot !== undefined ? { bot: clean(f.bot) } : {}),
    ...(f.version !== undefined ? { version: f.version } : {}),
    code: f.code,
    message: clean(f.message),
    ...(step !== undefined ? { step } : {}),
    ...(f.stepIntent !== undefined ? { stepIntent: clean(f.stepIntent) } : {}),
    ...(expected !== undefined ? { expected: clean(expected) } : {}),
    ...(pageShows ? { pageShows: pageShows.map(clean) } : {}),
    ...(said.request ? { request: clean(said.request) } : {}),
    fix: known ? decision.fix : clean(decision.fix),
    decidedBy: f.decidedBy ?? decision.decidedBy,
    docs,
    ...(agentNote ? { agentNote } : {}),
    ...(executionId !== undefined ? { executionId } : {}),
    ...(meta.workflowId !== undefined ? { workflowId: meta.workflowId } : {}),
    failures: f.failures,
  };
}

/** The text form: what failed, where, what to do and who does it. */
function textOf(x: Explanation, headline: string): string {
  const p = printable;
  const lines = [p(headline)];
  if (x.step !== undefined || x.stepIntent !== undefined) lines.push(x.step !== undefined ? `Step ${x.step}${x.stepIntent ? ` (${p(x.stepIntent)})` : ''}.` : `Step: ${p(x.stepIntent!)}.`);
  if (x.expected) lines.push(`Looked for: ${p(x.expected)}`);
  if (x.pageShows?.length) lines.push(`The page shows: ${x.pageShows.map((s) => `"${p(s)}"`).join(', ')}`);
  if (x.request) lines.push(`Blocked request: ${p(x.request)}`);
  lines.push(`Fix (${x.decidedBy === 'agent' ? 'yours' : 'ask the person'}): ${p(x.fix)}`);
  if (x.agentNote) lines.push(`Note: ${x.agentNote}`);
  lines.push(`Failed items given: ${x.failures} (a narrowed read with truncateData may give fewer than failed); this is the first.`);
  lines.push(`Docs: ${x.docs}`);
  return lines.join('\n');
}

/** The call that reads the execution with only the RPA node's data. */
function narrowedCall(executionId: unknown, workflowId: unknown): string {
  const id = (v: unknown, none: string) => JSON.stringify(typeof v === 'string' || typeof v === 'number' ? printable(String(v)) : none);
  return `get_workflow_execution({ "workflowId": ${id(workflowId, '<workflow id>')}, "executionId": ${id(executionId, '<execution id>')}, "includeData": true, "nodeNames": ["<the RPA node's name>"], "truncateData": 1 })`;
}
const NO_DATA = (executionId: unknown, workflowId: unknown) => problem(
  'NO_DATA',
  'This holds the execution\'s status only, not its data (includeData was false).',
  `Read it again with the RPA node's data only, and give explain what it returns: ${narrowedCall(executionId, workflowId)}. Never read the whole execution of a bot with many logins: its items hold their passwords.`,
);
const NOT_FOUND = (said: string | undefined) => problem(
  'NOT_FOUND',
  `n8n did not give this execution${said ? `: ${printable(said).slice(0, 200)}` : ''}.`,
  'Check the workflow and execution ids. The execution was not found, or the MCP may not reach this workflow (is MCP access off for it?). If the ids are right, ask the person whether the workflow is available in the MCP, and whether it saves failed executions (its Settings → Save failed production executions); or read the run log rows of playwright_runs with get_data_table_rows instead.',
  'person',
);
const REDACTED = (reason: string, executionId: string | undefined) => problem(
  'REDACTED',
  `n8n hid this execution's data from the MCP (${printable(reason).slice(0, 80)}), so no RPA error can be read in it.`,
  `Read the run log rows of playwright_runs with get_data_table_rows${executionId ? ` (filter executionId = ${JSON.stringify(printable(executionId))})` : ''}, and give explain those rows.`,
);
const NOT_SAVED = () => problem(
  'NOT_SAVED',
  'n8n has no data for this execution: it was not saved (or was deleted since), or its id is wrong.',
  'Check the workflow and execution ids. If they are right, ask the person to turn on saving failed executions for this workflow (its Settings → Save failed production executions), or read the run log rows of playwright_runs with get_data_table_rows instead.',
  'person',
);

/** What the input holds: an execution's run data with its ids, run log rows, or why it cannot be explained. */
interface RunData { runData: Obj; resultError?: unknown; lastNode?: string; meta: { executionId?: string; workflowId?: string }; redacted?: string }
/**
 * Why n8n hid the data, if it did (its execution redaction: redactionInfo, items emptied with redaction.redacted, errors
 * kept as redactedError, fields replaced with a __redacted marker).
 */
function redactionOf(data: Obj, result: Obj): string | undefined {
  if (isObj(data.redactionInfo) && data.redactionInfo.isRedacted === true) return str(data.redactionInfo.reason) ?? 'redacted';
  if (result.redactedError !== undefined) return 'redacted';
  for (const tasks of Object.values(result.runData as Obj)) {
    for (const task of Array.isArray(tasks) ? tasks : []) {
      if (!isObj(task)) continue;
      if (task.redactedError !== undefined) return 'redacted';
      const outputs = isObj(task.data) && Array.isArray(task.data.main) ? task.data.main : [];
      for (const item of outputs.flatMap((items) => (Array.isArray(items) ? items : []))) {
        if (!isObj(item)) continue;
        if (isObj(item.redaction) && item.redaction.redacted === true) return str(item.redaction.reason) ?? 'redacted';
        if (isObj(item.json) && Object.values(item.json).some((v) => isObj(v) && v.__redacted === true)) return 'node_defined_field';
      }
    }
  }
  return undefined;
}

function understand(input: unknown, unwrapped = false): RunData | { rows: unknown[] } | Outcome {
  // The MCP tool's whole answer: its structuredContent, or the JSON in its text content.
  if (!unwrapped && isObj(input) && (isObj(input.structuredContent) || Array.isArray(input.content))) {
    if (isObj(input.structuredContent)) return understand(input.structuredContent, true);
    const text = (input.content as unknown[]).map((c) => (isObj(c) && c.type === 'text' ? str(c.text) : undefined)).find((t) => t !== undefined);
    try {
      return text === undefined ? NOT_AN_EXECUTION() : understand(JSON.parse(text), true);
    } catch {
      return NOT_AN_EXECUTION();
    }
  }
  if (Array.isArray(input)) return input.every(isObj) && input.some((r) => 'code' in r) ? { rows: input } : NOT_AN_EXECUTION();
  if (!isObj(input)) return NOT_AN_EXECUTION();
  if (Array.isArray(input.rows)) return { rows: input.rows };
  const idOf = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : undefined);
  const ofData = (data: unknown, meta: Obj): RunData | Outcome => {
    const result = isObj(data) ? data.resultData : undefined;
    if (!isObj(data) || !isObj(result) || !isObj(result.runData)) return NOT_AN_EXECUTION();
    const ids = { executionId: idOf(meta.id), workflowId: idOf(meta.workflowId) };
    const redacted = redactionOf(data, result);
    return {
      runData: result.runData, resultError: result.error, lastNode: str(result.lastNodeExecuted), meta: Object.fromEntries(Object.entries(ids).filter(([, v]) => v !== undefined)),
      ...(redacted ? { redacted } : {}),
    };
  };
  // get_workflow_execution: { execution, data } (data only with includeData; execution null when n8n has none).
  if ('execution' in input) {
    if (input.execution === null) return NOT_FOUND(str(input.error));
    const meta = isObj(input.execution) ? input.execution : {};
    if (!('data' in input)) return NO_DATA(meta.id, meta.workflowId);
    if (input.data === null) return NOT_SAVED();
    return ofData(input.data, meta);
  }
  // The REST API's execution: its metadata with data beside it (only with includeData=true).
  if (isObj(input.data) && 'resultData' in input.data) return ofData(input.data, input);
  if ('workflowId' in input && ('status' in input || 'finished' in input)) return input.data === null ? NOT_SAVED() : NO_DATA(input.id, input.workflowId);
  // The run data alone.
  if (isObj(input.resultData)) return ofData(input, {});
  return NOT_AN_EXECUTION();
}

async function readInput(path: string): Promise<string | Outcome> {
  if (path === '-') {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BYTES) return TOO_LARGE();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return NOT_READ();
    if (stat.size > MAX_BYTES) return TOO_LARGE();
    return readFileSync(path, 'utf8');
  } catch {
    return NOT_READ();
  }
}

/** `explain` with its arguments (after `explain`). */
export async function explain(argv: string[]): Promise<Outcome> {
  let values: { help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }, strict: true, allowPositionals: true }));
  } catch {
    return usageError(COMMAND, 'Unknown option.', EXPLAIN_USAGE);
  }
  if (values.help) return { env: { ok: true, command: COMMAND, data: { usage: EXPLAIN_USAGE } }, text: EXPLAIN_USAGE };
  if (positionals.length !== 1) return usageError(COMMAND, 'Give one file, or - for standard input: npx n8n-nodes-rpa explain <file>.', EXPLAIN_USAGE);

  const text = await readInput(positionals[0]);
  if (typeof text !== 'string') return text;
  let input: unknown;
  try {
    input = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return problem('NOT_JSON', 'The input is not valid JSON.', 'Give what get_workflow_execution returned, as it returned it.');
  }
  const read = understand(input);
  if ('env' in read) return read;
  const found = 'rows' in read ? fromRows(read.rows) : fromRunData(read.runData, read.resultError, read.lastNode);
  if (!found && 'redacted' in read && read.redacted) return REDACTED(read.redacted, read.meta.executionId);
  if (!found) {
    return problem(
      'NO_RPA_FAILURE',
      'No RPA node failed here: no RPA error is in what was given.',
      'If the run failed elsewhere, read that node\'s error. If the data was narrowed with nodeNames, name the RPA node there.',
    );
  }
  const x = explanationOf(found, 'meta' in read ? read.meta : {});
  const headline = `${x.node ?? `The run${x.bot ? ` of ${x.bot}` : ''}`} failed: ${x.code}: ${x.message}`;
  return {
    env: { ok: false, command: COMMAND, error: { code: 'RUN_FAILED', message: headline, fix: x.fix, decidedBy: x.decidedBy }, data: x },
    text: textOf(x, headline),
  };
}
