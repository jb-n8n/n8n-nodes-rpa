// Run Steps → Steps From → An Approved Bot: the node asks the Approved Steps Workflow (RPA: Approved steps) for the
// bot's newest approved version itself, once per run of the node, and readRunStepsParams hands what it answered to the
// same approval check as steps mapped in from the node's input. The node never reads the steps table: the approvals
// live in their own project, and that workflow's caller policy decides who may read them.
import { ConfigError } from '../config.js';
import type { NodeContext } from '../context.js';
import { literalWorkflowId } from './codeWorkflow.js';
import { errorMessage, isExpressionText, isObject, literalString, rawParameter, safeParam } from './common.js';

/** Steps From: the parameter, and the value that makes the node fetch the bot itself. */
export const STEPS_FROM = 'stepsFrom';
export const FROM_APPROVED_BOT = 'approved';
/** Bot Name and Approved Steps Workflow: the two fields An Approved Bot shows. */
export const BOT_NAME = 'botName';
export const APPROVED_STEPS_WORKFLOW = 'approvedStepsWorkflow';
/** How long the node waits for the Approved Steps Workflow's answer. */
export const APPROVED_STEPS_TIMEOUT_MS = 60_000;

export const STEPS_FROM_UNKNOWN = "Steps From must be This Node's Input or An Approved Bot.";
export const BOT_NAME_EMPTY = 'Bot Name is empty: type the name the bot was approved under.';
export const APPROVED_STEPS_WORKFLOW_EMPTY = 'Approved Steps Workflow is empty: pick the workflow RPA: Approved steps.';
export const NO_APPROVED_VERSION = (name: string): string =>
  `No version of the bot "${name}" is approved yet: approve one with the import form, or check Bot Name.`;
export const APPROVED_STEPS_NOT_RUN = (why: string): string => `The Approved Steps Workflow could not be run: ${why}.`;
export const APPROVED_STEPS_UNFIT = (what: string): string =>
  `The Approved Steps Workflow did not answer with an approved version of this bot: ${what}. Check that Approved Steps Workflow is RPA: Approved steps.`;

/** Why the call failed, in the node's own words: the called workflow's error text is never repeated. */
const NOT_PUBLISHED = 'it is not published: open it and click Publish';
const NOT_ALLOWED = "its setting This workflow can be called by does not let this workflow call it: add this workflow's ID to its list";
const NOT_FOUND = 'it was not found: pick it again';
const TIMED_OUT = `it did not answer within ${APPROVED_STEPS_TIMEOUT_MS / 1000} seconds`;
const FAILED = 'it stopped with an error: open its executions to see why';

/**
 * What the Approved Steps Workflow answered for the bot. `row`: its newest approved version, as text that nothing
 * believes before the approval check passes (the steps parsed, not checked). `none`: no approved version yet.
 * `refused`: the node could not ask, or the answer does not fit; `message` names what is wrong, never the answer's content.
 */
export type ApprovedBot =
  | { kind: 'row'; name: string; raw: unknown; signature: string; approvedBy: string; version: number }
  | { kind: 'none'; name: string }
  | { kind: 'refused'; name: string; message: string };

/** Steps From as saved: typed, never an expression. A node saved before the field takes its steps from its input. */
export function readStepsFrom(ctx: NodeContext): 'input' | 'approved' {
  const from = literalString(ctx, STEPS_FROM, 'Steps From') || 'input';
  if (from !== 'input' && from !== FROM_APPROVED_BOT) throw new ConfigError(STEPS_FROM_UNKNOWN);
  return from;
}

/**
 * The bot's name for an item refused before its steps were read (the error item, the run log): Bot Name in An Approved
 * Bot mode, else Options → Name. Never throws.
 */
export function nameBeforeSteps(ctx: NodeContext, i: number): string | null {
  if (rawParameter(ctx, STEPS_FROM) !== FROM_APPROVED_BOT) return safeParam(ctx, i, 'options.name');
  const raw = rawParameter(ctx, BOT_NAME);
  return typeof raw === 'string' && raw.trim() !== '' && !isExpressionText(raw) ? raw.trim() : null;
}

/** JSON text → value, or undefined when it does not parse (the parser's message would quote the text). */
function parseOrUndefined(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    value = undefined;
  }
  return value;
}

/** A step document with steps in it: as Run Steps' Steps reads one, and not what it reads as empty (a first run). */
function stepDocument(text: string): unknown {
  const v = parseOrUndefined(text);
  if (Array.isArray(v)) return v.length > 0 ? v : undefined;
  if (!isObject(v)) return undefined;
  return Array.isArray(v.steps) && v.steps.length === 0 ? undefined : v;
}

/** The answer's one item → the bot's row, or what does not fit. Nothing of the item's content reaches a message. */
function rowOf(name: string, json: Record<string, unknown>): ApprovedBot {
  const unfit = (what: string): ApprovedBot => ({ kind: 'refused', name, message: APPROVED_STEPS_UNFIT(what) });
  const text = (key: string): string | undefined => (typeof json[key] === 'string' && (json[key] as string).trim() !== '' ? (json[key] as string) : undefined);
  const rowName = text('name');
  if (rowName === undefined) return unfit('its answer has no name field of text');
  if (rowName !== name) return unfit('its answer is for another bot');
  for (const key of ['steps', 'signature', 'approvedBy']) if (text(key) === undefined) return unfit(`its answer has no ${key} field of text`);
  const v = json.version;
  const digits = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!/^\d+$/.test(digits)) return unfit('its answer has no version field of a whole number');
  const raw = stepDocument(text('steps')!);
  if (raw === undefined) return unfit('its steps field is not a step document with steps');
  return { kind: 'row', name, raw, signature: text('signature')!.trim(), approvedBy: text('approvedBy')!.trim(), version: Number(digits) };
}

/** The node's own sentence for a call that failed, chosen by n8n's words; those words are not repeated. */
function whyNotRun(error: unknown): string {
  const first = errorMessage(error).split('\n')[0];
  if (/workflow is not active|not published/i.test(first)) return NOT_PUBLISHED;
  if (/may not be called|cannot be called/i.test(first)) return NOT_ALLOWED;
  if (/does not exist|not found/i.test(first)) return NOT_FOUND;
  if (/timed out|timeout/i.test(first)) return TIMED_OUT;
  return FAILED;
}

/**
 * Steps From → An Approved Bot: Bot Name and Approved Steps Workflow (both typed: item data never chooses the bot or the
 * workflow), then one call of that workflow with { name, want: 'active' }, through n8n's executeWorkflow, as an Execute
 * Workflow node calls it: n8n applies the called workflow's caller policy (This workflow can be called by) and runs only a
 * published one. undefined when Steps From is This Node's Input, or when Steps From cannot be read (readRunStepsParams
 * refuses each item then). Never throws.
 */
export async function approvedBotFor(ctx: NodeContext, timeoutMs = APPROVED_STEPS_TIMEOUT_MS): Promise<ApprovedBot | undefined> {
  try {
    if (readStepsFrom(ctx) !== FROM_APPROVED_BOT) return undefined;
  } catch {
    return undefined;
  }
  let name = '';
  let workflowId: string;
  try {
    name = literalString(ctx, BOT_NAME, 'Bot Name').trim();
    if (!name) throw new ConfigError(BOT_NAME_EMPTY);
    workflowId = literalWorkflowId(ctx, APPROVED_STEPS_WORKFLOW, 'Approved Steps Workflow');
    if (!workflowId) throw new ConfigError(APPROVED_STEPS_WORKFLOW_EMPTY);
  } catch (error) {
    return { kind: 'refused', name, message: errorMessage(error) };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ late: true }>((resolve) => {
    timer = setTimeout(() => resolve({ late: true }), timeoutMs);
  });
  let answer: { ok: Awaited<ReturnType<NodeContext['executeWorkflow']>> } | { failed: unknown } | { late: true };
  try {
    answer = await Promise.race([
      ctx.executeWorkflow({ id: workflowId }, [{ json: { name, want: 'active' } }]).then((ok) => ({ ok }), (failed: unknown) => ({ failed })),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
  if ('late' in answer) return { kind: 'refused', name, message: APPROVED_STEPS_NOT_RUN(TIMED_OUT) };
  if ('failed' in answer) return { kind: 'refused', name, message: APPROVED_STEPS_NOT_RUN(whyNotRun(answer.failed)) };
  const items = (answer.ok?.data?.[0] ?? []).filter((item) => item !== null && item !== undefined);
  // No approved version: no item, or the one empty item n8n gives when the workflow's last node has nothing to split out.
  if (items.length === 0 || (items.length === 1 && isObject(items[0].json) && Object.keys(items[0].json).length === 0)) return { kind: 'none', name };
  if (items.length > 1) return { kind: 'refused', name, message: APPROVED_STEPS_UNFIT(`it returned ${items.length} items, and returns one at most`) };
  return isObject(items[0].json) ? rowOf(name, items[0].json) : { kind: 'refused', name, message: APPROVED_STEPS_UNFIT('its answer has no name field of text') };
}
