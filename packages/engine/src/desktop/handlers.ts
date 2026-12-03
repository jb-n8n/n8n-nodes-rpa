// Desktop step handlers: each step becomes runner calls (resolve, then act), with this run's id. The runner enforces
// its own floor (allowed apps and windows, declared write controls, gated keys); a step declared `write: true` by its
// owner is the only one that carries the write marker.

import { emptyChoice, runBinaryTooLarge, UNSIGNED_SECRET_VARIABLE } from '../messages.js';
import { looksDestructive } from '../policy/destructive.js';
import { renderVars, SECRET_FILL_VALUE } from '../secrets/render.js';
import { secretFillValues } from '../secrets/secret-fills.js';
import { FILE_CHECK_FAILED_PREFIX, checkFile } from '../steps/file-check.js';
import { DEFAULT_TABLE_ROWS, MAX_TABLE_COLUMNS, MAX_TABLE_ROWS, MAX_TABLE_TEXT_BYTES } from '../steps/desktop-vocabulary.js';
import { MAX_TEXT_BYTES, tableHeaders, truncateUtf8 } from '../steps/handlers/capture.js';
import { binaryName, DEFAULT_MAX_BYTES, DEFAULT_MIME, sanitizeFileName, sniffMime } from '../steps/handlers/files.js';
import { registerHandlers } from '../steps/handlers/index.js';
import { assertRowTextRoom, assertRunBinaryRoom, runBinaryBytes, MAX_RUN_BINARY_BYTES } from '../steps/limits.js';
import { EXPORT_DIR_TOKEN, MAX_EXPECTED_FILE_BYTES } from '../steps/parse.js';
import { poll } from '../steps/poll.js';
import type { Handler, StepContext } from '../steps/run.js';
import type { DesktopLocator, DesktopStep, DesktopStepBase, Row, RunState } from '../types.js';
import { PolicyRefusedError, RUNNER_ERROR_CODES, type RunnerAction, type Segment } from './protocol.js';
import { gridPartOf } from './rows.js';
import { capWait, describeDesktopLocator, DesktopDriftError, runnerTarget, type DesktopSurface } from './surface.js';

type D<K extends string> = Extract<DesktopStep, Record<K, unknown>>;
const POLL_MS = 250;
/** The shortest time an action gets after its target resolved. */
const MIN_ACT_MS = 1000;

function desktopOf(ctx: StepContext): DesktopSurface {
  const s = ctx.surface;
  if (s?.kind !== 'desktop') throw new Error('a desktop step needs the desktop surface');
  return s as DesktopSurface;
}

/**
 * Wraps a handler so any error it throws is recorded against the running step (DesktopSurface.errors): runner errors
 * are recorded by the surface already, the handlers' own (a file check, a wait) here.
 */
const recorded = (h: Handler): Handler => async (ctx, step, state, timeout) => {
  try {
    return await h(ctx, step, state, timeout);
  } catch (err) {
    desktopOf(ctx).record(err);
    throw err;
  }
};

/**
 * Resolves the target (waiting up to the step timeout), then acts on it with what is left of it. Returns the
 * candidate that matched (0 = primary) and any text the action read. A declared write carries the write marker; once
 * the runner took it (or its outcome is unknown) the run says it submitted.
 */
async function actOn(
  ctx: StepContext, step: DesktopStepBase, loc: DesktopLocator | undefined, action: RunnerAction, state: RunState, timeout: number,
  extra: { value?: string; segments?: Segment[] } = {},
): Promise<{ candidate?: number; text?: string }> {
  const s = desktopOf(ctx);
  // A step AI repair added or retargeted acts on a control nobody approved yet: a click goes out in probe mode, a read in
  // repair mode, and nothing else is sent (the repair stops before such a step instead).
  const mark = s.changedSteps.get(ctx.stepIndex ?? -1);
  let mode: 'step' | 'probe' | 'repair' | undefined;
  if (mark === undefined || mark === 'checkOnly') mode = 'step';
  else if (mark === 'probe') mode = action === 'click' || action === 'doubleClick' ? 'probe' : action === 'read' ? 'repair' : undefined;
  else if (mark === 'expand' && action === 'click') { mode = 'repair'; action = 'expand'; }
  else if (mark === 'select' && action === 'click') mode = 'repair';
  else if (mark === 'escape' && action === 'key' && loc === undefined && extra.value === 'Escape') mode = 'repair';
  if (mode === undefined || (mark !== undefined && step.write === true)) throw new Error(CHANGED_STEP_NOT_RUN);
  const t0 = Date.now();
  const target = loc ? runnerTarget(loc) : undefined;
  // Waiting for the control to appear is capped while AI repair runs steps on (capWait); acting keeps the step's timeout.
  // A row target waits for its grid: only act may name the row (gridPartOf), and the row is found when it acts.
  const candidate = loc ? (await s.rpc('resolve', { target: runnerTarget(gridPartOf(loc)), timeoutMs: capWait(s, timeout) })).candidate : undefined;
  // A recorded menu or selection the repair kept replays in repair mode on an unapproved control: never on one whose
  // name or id (of the candidate that resolved) reads like it deletes, cancels, rejects or signs out. The runner checks
  // the element itself too.
  if ((mark === 'select' || mark === 'expand') && loc && candidate !== undefined) {
    const own = candidateCondition(loc, candidate);
    if (!own || looksDestructive(own.name ?? '', own.automationId ?? '')) throw new PolicyRefusedError(RUNNER_ERROR_CODES.policy_refused, `policy_refused: ${CHANGED_STEP_DESTRUCTIVE}`);
  }
  const timeoutMs = Math.max(MIN_ACT_MS, timeout - (Date.now() - t0));
  const write = step.write === true;
  try {
    const r = await s.rpc('act', { ...(target ? { target } : {}), action, ...extra, ...(write ? { write: true } : {}), mode, timeoutMs });
    if (write) state.submitted = true;
    return { ...(candidate !== undefined ? { candidate } : {}), ...(r.text !== undefined ? { text: r.text } : {}) };
  } catch (err) {
    // A refused write never happened; any other failure of a write may have happened after the runner took it.
    if (write && !(err instanceof PolicyRefusedError)) state.submitted = true;
    throw err;
  }
}

/** A kept menu or selection whose control reads destructive: never replayed before approval. */
export const CHANGED_STEP_DESTRUCTIVE = "a menu or item AI repair kept reads like it deletes, cancels, rejects or signs out, so it is not opened or selected before approval";

/** The own condition (the last of its path) of the locator's candidate `i` (0: the primary, then the fallbacks). */
function candidateCondition(loc: DesktopLocator, i: number): { name?: string; automationId?: string } | undefined {
  const t = i === 0 ? loc.uia : loc.fallbacks?.[i - 1]?.uia;
  return t?.path[t.path.length - 1];
}

/** A step AI repair changed that would type, choose, check or press a key: it never runs before approval. */
export const CHANGED_STEP_NOT_RUN = 'a step AI repair added or changed runs before approval only as the click, read, menu, selection or Escape it was';

const VAR_REF = /\{\{\s*var\.([A-Za-z0-9_]+)\s*\}\}/g;

/**
 * A text the run types into a field, rendered ({{var.x}}). The value of every variable it uses is kept for masking
 * (DesktopSurface.typed): such values come from outside the signed steps (a password, an account number) and are masked
 * out of messages, logs and read outputs. Literal text is part of the signed steps and is not. A secret variable (the
 * run's masker holds it, registerSecretVars) is typed only by signed steps and only as the whole text, exactly one
 * {{var.name}}; renderVars refuses it anywhere else.
 */
function typedText(ctx: StepContext, template: string): string {
  const name = SECRET_FILL_VALUE.exec(template)?.[1];
  const value = name !== undefined && Object.hasOwn(ctx.vars, name) ? ctx.vars[name] : undefined;
  const secret = typeof value === 'string' && secretFillValues(ctx.masker).has(value);
  if (secret && !ctx.signed) throw new Error(UNSIGNED_SECRET_VARIABLE);
  const text = secret ? value : renderVars(template, ctx.vars, ctx.masker);
  const typed = desktopOf(ctx).typed;
  for (const m of template.matchAll(VAR_REF)) {
    const v = ctx.vars[m[1]];
    if (typeof v === 'string' && v && !typed.includes(v)) typed.push(v);
  }
  return text;
}

/**
 * The fill value as segments: split at {{$exportDir}} first (as signed), then each text part rendered on its own, so
 * a variable whose value reads "{{$exportDir}}" stays literal text. The runner fills only the marker segments.
 */
export function fillSegments(ctx: StepContext, value: string): Segment[] {
  const parts = value.split(new RegExp(EXPORT_DIR_TOKEN.source));
  const out: Segment[] = [];
  parts.forEach((part, i) => {
    if (i > 0) out.push({ exportDir: true });
    const text = typedText(ctx, part);
    if (text) out.push({ text });
  });
  return out;
}

const click: Handler = async (ctx, step, state, timeout) => {
  const s = step as unknown as D<'click'>;
  return (await actOn(ctx, s, s.click, 'click', state, timeout)).candidate;
};

const doubleClick: Handler = async (ctx, step, state, timeout) => {
  const s = step as unknown as D<'doubleClick'>;
  return (await actOn(ctx, s, s.doubleClick, 'doubleClick', state, timeout)).candidate;
};

const fill: Handler = async (ctx, step, state, timeout) => {
  const s = step as unknown as D<'fill'>;
  const segments = fillSegments(ctx, s.fill.value);
  return (await actOn(ctx, s, s.fill.field, 'type', state, timeout, { segments })).candidate;
};

const select: Handler = async (ctx, step, state, timeout) => {
  const s = step as unknown as D<'select'>;
  // An option is the name of an item the app lists, not typed text: rendered, not masked.
  const value = renderVars(s.select.option, ctx.vars, ctx.masker);
  // Run variables that are empty name no item: said now, instead of after the wait for an item without a name.
  const names = [...String(s.select.option).matchAll(/\{\{\s*var\.([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]);
  if (value.trim() === '' && names.length) throw new Error(emptyChoice([...new Set(names)]));
  return (await actOn(ctx, s, s.select.field, 'select', state, timeout, { value })).candidate;
};

const check: Handler = async (ctx, step, state, timeout) => {
  const s = step as unknown as D<'check'>;
  return (await actOn(ctx, s, s.check.field, s.check.checked === false ? 'uncheck' : 'check', state, timeout)).candidate;
};

const key: Handler = async (ctx, step, state, timeout) => {
  const s = step as unknown as D<'key'>;
  return (await actOn(ctx, s, s.key.target, 'key', state, timeout, { value: s.key.key })).candidate;
};

const waitFor: Handler = async (ctx, step, _state, timeout) => {
  const w = (step as unknown as D<'waitFor'>).waitFor;
  const s = desktopOf(ctx);
  const want = (w.state ?? 'visible') === 'visible';
  const waitMs = capWait(s, timeout);
  const ok = await poll(async () => (await s.isVisible(w.target as never)) === want, waitMs, POLL_MS);
  if (!ok) throw new DesktopDriftError(`waited ${Math.round(waitMs / 100) / 10} s for ${describeDesktopLocator(w.target)} to be ${want ? 'visible' : 'hidden'}`);
};

const read: Handler = async (ctx, step, state, timeout) => {
  const s = step as unknown as D<'read'>;
  // A clipboard read has no target: the runner reads the clipboard (policy-gated) and the surface masks the value
  // everywhere but in this step's own output.
  const r = 'clipboard' in s.read
    ? { text: await desktopOf(ctx).readClipboard(), candidate: undefined }
    : await actOn(ctx, s, s.read.target, 'read', state, timeout);
  // Masked for secrets here; the desktop task masks the outputs again for the typed variable values once the run ends.
  const { text, truncated } = truncateUtf8(ctx.masker.mask(r.text ?? ''), MAX_TEXT_BYTES);
  state.outputs.push({ index: ctx.stepIndex ?? 0, verb: 'read', as: s.read.as, text, ...(truncated ? { truncated: true } : {}) });
  return r.candidate;
};

/**
 * Every row of a grid or list into the run outputs (Data `tables`) under the step's `as`: its columns, named as
 * extractTable names a table's, and each row keyed by them. The runner reads the rows by their index and scrolls a list
 * that virtualizes its rows; it sends no input, selects nothing and puts the scroll position back. It stops at the
 * table limits with a `limit:` sentence (more rows than maxRows, more than 200 columns, more than 8 MiB of cell text),
 * which fails the step: a table is returned whole or not at all. Cells and headers are masked here and again once the run
 * ends (typed variable values); the log shows only the counts.
 */
const readTable: Handler = async (ctx, step, state, timeout) => {
  const s = step as unknown as D<'readTable'>;
  const surface = desktopOf(ctx);
  // A table read sends no input, so a step AI repair kept or retargeted may read before approval, as a read may.
  const mark = surface.changedSteps.get(ctx.stepIndex ?? -1);
  if (mark !== undefined && mark !== 'checkOnly' && mark !== 'probe') throw new Error(CHANGED_STEP_NOT_RUN);
  const t0 = Date.now();
  const target = runnerTarget(s.readTable.target);
  const { candidate } = await surface.rpc('resolve', { target, timeoutMs: capWait(surface, timeout) });
  const maxRows = Math.min(s.readTable.maxRows ?? DEFAULT_TABLE_ROWS, MAX_TABLE_ROWS);
  // The runner's limit sentence (RunnerLimitError) is the step's message as it is: it keeps its `limit:`, so the run is
  // incomplete and an optional step never skips it.
  const raw = tableAnswer(await surface.readTable(target, maxRows, Math.max(MIN_ACT_MS, timeout - (Date.now() - t0))), maxRows);
  const columns = tableHeaders(raw.columns.map((c) => ctx.masker.mask(c)));
  const rows: Row[] = raw.rows.map((cells) => Object.fromEntries(columns.map((c, i) => [c, ctx.masker.mask(cells[i] ?? '')])));
  // Every table of the run together holds at most what a browser run's rows may.
  const before = state.outputs.flatMap((o) => o.table?.rows ?? []);
  assertRowTextRoom({ rows: before }, rows);
  // The runner returned these columns' password and credential-like cells empty: said beside the rows, never a value.
  const hidden = raw.hiddenColumns.length ? { hiddenColumns: raw.hiddenColumns } : {};
  state.outputs.push({ index: ctx.stepIndex ?? 0, verb: 'readTable', as: s.readTable.as, table: { columns, rows, rowCount: rows.length, ...hidden } });
  return candidate;
};

/**
 * The runner's table.read answer, checked: text headers and rows of text, within the limits the runner keeps, and the
 * columns it left cells out of (`hiddenColumns`, distinct column numbers in order; absent from a 0.2 runner: none).
 */
function tableAnswer(a: unknown, maxRows: number): { columns: string[]; rows: string[][]; hiddenColumns: number[] } {
  const r = a as { columns?: unknown; rows?: unknown; hiddenColumns?: unknown } | null;
  const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (!r || !texts(r.columns) || !Array.isArray(r.rows) || !r.rows.every(texts)) throw new Error(TABLE_ANSWER_MALFORMED);
  const width = Math.max(r.columns.length, ...r.rows.map((row) => row.length));
  if (r.rows.length > maxRows || width > MAX_TABLE_COLUMNS) throw new Error(TABLE_ANSWER_MALFORMED);
  let bytes = 0;
  for (const row of r.rows) for (const cell of row) bytes += Buffer.byteLength(cell, 'utf8');
  if (bytes > MAX_TABLE_TEXT_BYTES) throw new Error(TABLE_ANSWER_MALFORMED);
  const hidden = r.hiddenColumns ?? [];
  if (!Array.isArray(hidden) || !hidden.every((c, i) => Number.isInteger(c) && c >= 0 && c < width && (i === 0 || c > hidden[i - 1]))) {
    throw new Error(TABLE_ANSWER_MALFORMED);
  }
  // Headers for every column a row has (a grid without headers names none).
  return { columns: [...r.columns, ...Array<string>(width - r.columns.length).fill('')], rows: r.rows, hiddenColumns: hidden as number[] };
}

/** The runner answered table.read with something other than a table within the step's limits. */
export const TABLE_ANSWER_MALFORMED = 'the desktop runner answered the table read with something other than a table within its limits';

const expectFile: Handler = async (ctx, step, state, timeout) => {
  const e = (step as unknown as D<'expectFile'>).expectFile;
  const s = desktopOf(ctx);
  // Never more than the runner's ceiling (parseDesktopScript refuses a larger maxBytes too); the runner's policy
  // maxFileBytes is the effective limit and the runner caps the request at it.
  const max = Math.min(e.maxBytes ?? DEFAULT_MAX_BYTES, MAX_EXPECTED_FILE_BYTES);
  // The runner never sends more than the step or the run may still hold. It takes maxBytes of at least 1: with no room
  // left the step fails here with the run limit instead of asking for nothing.
  const room = MAX_RUN_BINARY_BYTES - runBinaryBytes(state);
  if (room < 1) throw new Error(runBinaryTooLarge(runBinaryBytes(state) + 1));
  const r = await s.rpc('file.retrieve', { pattern: e.pattern, timeoutMs: timeout, maxBytes: Math.min(max, room) });
  const data = Buffer.from(r.base64 ?? '', 'base64');
  if (data.length > max) throw new Error(`expected file exceeds ${max} bytes`);
  assertRunBinaryRoom(state, data.length);
  const fileName = sanitizeFileName(ctx.masker.mask(String(r.name ?? '')));
  const mimeType = sniffMime(data, fileName);
  const allowed = e.mime ?? DEFAULT_MIME;
  if (!allowed.includes(mimeType)) throw new Error(`expected file type ${mimeType} is not allowed`);
  const name = binaryName(state, 'download', ctx.stepIndex ?? 0);
  if (!e.check) {
    state.downloads.push({ fileName, mimeType, data, binaryName: name });
    return;
  }
  const checked = checkFile({ fileName, mimeType, data }, e.check);
  if (!checked.ok) throw new Error(`${FILE_CHECK_FAILED_PREFIX}${ctx.masker.mask(checked.reason)}`);
  const facts = { columns: checked.facts.columns && checked.facts.columns.map((c) => ctx.masker.mask(c)), rows: checked.facts.rows };
  state.downloads.push({ fileName, mimeType, data, binaryName: name, facts });
};

registerHandlers('desktop', {
  click: recorded(click), doubleClick: recorded(doubleClick), fill: recorded(fill), select: recorded(select), check: recorded(check), key: recorded(key),
  waitFor: recorded(waitFor), read: recorded(read), readTable: recorded(readTable), expectFile: recorded(expectFile),
});
