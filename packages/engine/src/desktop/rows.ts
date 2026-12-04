// Row targets (a grid row named by one column's value) and what a step set needs of its runner. A leaf module over the
// step types, so the parser's rules, the run's gate and AI repair agree on which step names a row.
import { hidesValue } from '../secrets/credential-field.js';
import type { Masker } from '../secrets/mask.js';
import type { DesktopLocator, DesktopScript, DesktopStep, UiaCond, UiaRowCond } from '../types.js';

/** The locator a step acts on (its verb's own), or undefined: waitFor, expectFile, a clipboard read, a key without a target. */
export function actLocator(step: DesktopStep): DesktopLocator | undefined {
  if ('click' in step) return step.click;
  if ('doubleClick' in step) return step.doubleClick;
  if ('fill' in step) return step.fill.field;
  if ('select' in step) return step.select.field;
  if ('check' in step) return step.check.field;
  if ('waitFor' in step) return step.waitFor.target;
  if ('read' in step) return 'target' in step.read ? step.read.target : undefined;
  if ('readTable' in step) return step.readTable.target;
  if ('key' in step) return step.key.target;
  return undefined;
}

/**
 * The row condition of a step's own target, or undefined. The parser allows one only on click, doubleClick, fill,
 * check and read, in the primary target (no fallbacks then).
 */
export function rowCondOf(step: DesktopStep): UiaRowCond | undefined {
  return actLocator(step)?.uia.path.find((c) => c.row !== undefined)?.row;
}

/**
 * The locator to wait for, or to look up, outside act: a row target's grid (the conditions before the row condition,
 * the same window), any other locator as it is. The runner takes a row condition in act alone and refuses it in
 * resolve, isVisible and table.read, so a row step waits for its grid and only its act names the row.
 */
export function gridPartOf(loc: DesktopLocator): DesktopLocator {
  const at = loc.uia.path.findIndex((c) => c.row !== undefined);
  return at < 0 ? loc : { uia: { ...(loc.uia.window ? { window: loc.uia.window } : {}), path: loc.uia.path.slice(0, at) } };
}

/**
 * Each thing a step may use that a 0.2 runner does not do, by the words a refusal names it with. A 0.2 runner answers
 * table.read "method not found" only when the step runs, and ignores a condition key it does not know: so a step set
 * that uses one is refused before run.begin, never at its step. The next such feature adds a line.
 */
const NEEDS_0_3: ((step: DesktopStep) => string | undefined)[] = [
  (s) => ('readTable' in s ? 'a readTable step' : undefined),
  (s) => (rowCondOf(s) ? 'a row target (a grid row named by a column\'s value)' : undefined),
];

/** What, in this step set, needs a 0.3 runner (the first such step's kind, in step order), or undefined. */
export function needsRunner03(script: DesktopScript): string | undefined {
  for (const step of script.steps) {
    for (const need of NEEDS_0_3) {
      const kind = need(step);
      if (kind) return kind;
    }
  }
  return undefined;
}

/** A row condition's column or cell as words: its header text quoted, or `column 2` for an index (from 0). */
const columnWords = (c: string | number): string => (typeof c === 'number' ? `column ${c}` : JSON.stringify(c));

/**
 * Whether a row condition's value must not be shown: its column's header reads like a password or credential field (the
 * snapshot's rule, hidesValue), as a table read leaves such a column's cells out.
 */
const hiddenColumn = (row: UiaRowCond): boolean => typeof row.column === 'string' && hidesValue([row.column]);

/** The words for a value nobody may read: a secret variable's, or one in a credential-like column. */
export const SECRET_ROW_VALUE = 'a secret value';

/**
 * A row condition as a reviewer and a message name it, from the signed steps: `row where "Invoice" is "{{var.invoice}}"`,
 * then `, its "Amount" cell`. A `{{var.name}}` stays the template: the value a run renders is never shown. A value in a
 * credential-like column (a column headed PIN, Password, Token…) is "a secret value".
 */
export function describeRowCond(row: UiaRowCond): string {
  const value = hiddenColumn(row) ? SECRET_ROW_VALUE : JSON.stringify(row.equals);
  return `row where ${columnWords(row.column)} is ${value}${row.cell !== undefined ? `, its ${columnWords(row.cell)} cell` : ''}`;
}

const VAR = /\{\{\s*var\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const ONE_VAR = /^\{\{\s*var\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/;
/** A name or a literal in a sentence: JSON-quoted on one line, at most 80 characters with an ellipsis. */
function shown(v: string): string {
  const chars = Array.from(v);
  return JSON.stringify(chars.slice(0, 80).join('')).replace(/[\u2028\u2029]/g, ' ') + (chars.length > 80 ? '…' : '');
}

/** The value a row condition compares, as a person reads it: a literal quoted, `the variable x`, or "a secret value". */
function rowValueWords(row: UiaRowCond, secretVariables: readonly string[]): string {
  if (hiddenColumn(row)) return SECRET_ROW_VALUE;
  const vars = [...new Set([...row.equals.matchAll(VAR)].map((m) => m[1]!))];
  if (vars.some((v) => secretVariables.includes(v))) return SECRET_ROW_VALUE;
  const one = ONE_VAR.exec(row.equals);
  if (one) return `the variable ${one[1]}`;
  if (vars.length) return `a value made with the variable${vars.length > 1 ? 's' : ''} ${vars.join(', ')}`;
  return shown(row.equals);
}

/** A condition's own name as a person reads it: its name, else its automation id, quoted; undefined when it has neither. */
const condName = (c: UiaCond | undefined): string | undefined => (c?.name ?? c?.automationId) !== undefined ? shown((c!.name ?? c!.automationId)!) : undefined;

/**
 * A row target as the sentence a person approves names it, from the step itself: the grid (its name or id), the row's
 * condition (the column and the value: a literal, `the variable x`, or "a secret value" for a secret variable's or a
 * credential-like column's), and the cell or the control in the row the step acts on:
 * `the "Status" cell of the row of "gridResults" where "Document" is the variable document`. Undefined for a locator
 * without a row condition. `secretVariables`: the variables whose values are secret.
 */
export function rowTargetWords(loc: DesktopLocator, secretVariables: readonly string[] = []): string | undefined {
  const path = loc.uia.path;
  const at = path.findIndex((c) => c.row !== undefined);
  if (at < 0) return undefined;
  const row = path[at]!.row!;
  const grid = condName(path[at - 1]);
  let words = `the row${grid ? ` of ${grid}` : ''} where ${columnWords(row.column)} is ${rowValueWords(row, secretVariables)}`;
  if (row.cell !== undefined) words = `the ${columnWords(row.cell)} cell of ${words}`;
  const after = path.slice(at + 1);
  if (after.length) words = `${condName(after[after.length - 1]) ?? 'a control'} in ${words}`;
  return words;
}

/**
 * A row error's message (the runner's errors that carry `rowCondition`: no row, several rows, a refused hidden column)
 * with the step's row condition named from the signed step, masked like every text the run returns. Any other message
 * as it is.
 */
export function withRowCondition(message: string, err: unknown, step: DesktopStep, masker: Masker): string {
  const row = (err as { rowCondition?: unknown } | null)?.rowCondition === true ? rowCondOf(step) : undefined;
  return row ? `${message} (${masker.mask(describeRowCond(row))})`.slice(0, 500) : message;
}
