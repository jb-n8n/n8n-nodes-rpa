// Row targets (a grid row named by one column's value) and what a step set needs of its runner. A leaf module over the
// step types, so the parser's rules, the run's gate and AI repair agree on which step names a row.
import type { Masker } from '../secrets/mask.js';
import type { DesktopLocator, DesktopScript, DesktopStep, UiaRowCond } from '../types.js';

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

/**
 * A row condition as a reviewer and a message name it, from the signed steps: `row where "Invoice" is {{var.invoice}}`,
 * then `, its "Amount" cell`. A `{{var.name}}` stays the template: the value a run renders is never shown.
 */
export function describeRowCond(row: UiaRowCond): string {
  const col = (c: string | number) => (typeof c === 'number' ? `column ${c}` : JSON.stringify(c));
  return `row where ${col(row.column)} is ${JSON.stringify(row.equals)}${row.cell !== undefined ? `, its ${col(row.cell)} cell` : ''}`;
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
