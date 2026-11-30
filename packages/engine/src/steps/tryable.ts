// How far a try may run browser steps: every step up to the first one it may not run. The one rule `steps check`
// (check.ts) and the engine's try mode share. A leaf module: it imports only types, so the setup command can bundle it.
import type { Step } from '../types.js';

export interface NotTried {
  /** The step, from 1 (top-level). */
  step: number;
  why: string;
}
export interface Tryable {
  /** The last step a try runs, from 1; 0 when it runs none. */
  upTo: number;
  /** Every step from the first one a try may not run on, with why. */
  notTried: NotTried[];
}

/**
 * Why a try may not run this step, or undefined when it may: a declared submit, a download through a form, a secret
 * fill (a signIn types the Site Login's values; a fill with secret: true types anything else) or a signIn that may set a
 * new password. A paginate is judged by its body.
 */
export function whyNotTried(step: Step): string | undefined {
  if ('submit' in step) return 'it submits a form (submit)';
  if ('download' in step && step.download.via !== undefined) return 'it downloads through a form (download.via)';
  if ('fill' in step && step.fill.secret === true) return 'it types a secret (fill with secret: true)';
  if ('signIn' in step && step.signIn.changePassword !== undefined) return 'it may set a new password (signIn.changePassword)';
  if ('paginate' in step) {
    for (const inner of step.paginate.each) {
      const why = whyNotTried(inner);
      if (why) return `${why}, inside paginate`;
    }
  }
  return undefined;
}

/**
 * The steps a try runs (1 to upTo) and the rest, each with why: its own reason, else that it comes after the first step
 * a try does not run. Steps that parseScript accepted.
 */
export function tryableUpTo(script: { steps: readonly Step[] }): Tryable {
  const first = script.steps.findIndex((s) => whyNotTried(s) !== undefined);
  if (first < 0) return { upTo: script.steps.length, notTried: [] };
  const notTried = script.steps.slice(first).map((s, i) => ({
    step: first + i + 1,
    why: whyNotTried(s) ?? `after step ${first + 1}, which a try does not run`,
  }));
  return { upTo: first, notTried };
}
