// Browser steps that go to approval without a replay. An import runs a browser draft once and replays it under no-write
// rules, so steps that submit a form, download through a form, type a secret or set a new password cannot be proven
// that way. A step document with any of them is not run at all: the approver reviews it as written, as desktop step
// sets are, and Sign Steps signs it only as a first version with empty evidence.
import { draftWrites } from '../lane/draft.js';
import { hasChangePassword, hasSecretFill } from '../lane/trust.js';
import { flattenSteps, validateScript } from '../policy/validate.js';
import { SECRET_FILL_VALUE } from '../secrets/render.js';
import { scriptHash } from '../sign.js';
import { ALLOW_HOST, ALLOW_METHODS, ALLOW_PATH, parseScript } from '../steps/parse.js';
import type { FoundRequest, Script, Step } from '../types.js';
import { stepChanges, type Proposal } from './proposal.js';

/**
 * Whether the steps need approval as written: a submit, a download through a form (draftWrites, paginate bodies
 * included), a fill marked secret, or a signIn with changePassword (the trust gate's own checks). An import never runs
 * such steps.
 */
export function needsApprovalAsWritten(steps: Step[]): boolean {
  return draftWrites(steps).length > 0 || hasSecretFill(steps) || hasChangePassword(steps);
}

/** `{{var.name}}` as the parser accepts it for a secret value, written without spaces; never a value. */
const variableOf = (value: string): string => `{{var.${SECRET_FILL_VALUE.exec(value)?.[1] ?? ''}}}`;

/**
 * One flag per run variable that a secret fill types or a password change sets, which the full safety flags do not name:
 * the variable by name, never a value. No step number: the browser change list does not number its steps. The same
 * flag is listed once.
 */
export function notReplayedFlags(script: Script): string[] {
  const flags = new Set<string>();
  for (const s of flattenSteps(script.steps)) {
    if ('fill' in s && s.fill.secret === true) flags.add(`secret fill: a step types the run variable ${variableOf(s.fill.value)}`);
    if ('signIn' in s && s.signIn.changePassword) flags.add(`password change: a step sets a new password from the run variable ${variableOf(s.signIn.changePassword.value)}`);
  }
  return [...flags];
}

/**
 * The reviewable proposal of browser steps that were not run: version 1 with no base, empty evidence (as a desktop
 * proposal's), every step listed as added, and the safety flags of a first approval and notReplayedFlags. No page was
 * read, so there is no count-unverified flag. Every description and flag goes through `mask`.
 */
export function notReplayedProposal(script: Script, mask: (s: string) => string = (s) => s): Proposal {
  const steps = parseScript(script);
  const policy = { startUrl: steps.startUrl, navHosts: [], subresourceHosts: [], login: [], allowedSubmits: [] };
  const flags = [...validateScript(steps, { policy, mode: 'proposal' }).safetyFlags, ...notReplayedFlags(steps)];
  return {
    name: steps.name ?? '',
    baseVersion: null,
    version: steps.version ?? 1,
    steps: script,
    hash: scriptHash(script),
    evidence: { count: 0, total: null, diff: { missing: [], extra: [] } },
    changes: stepChanges(undefined, steps, mask),
    safetyFlags: flags.map(mask),
    screenshots: {},
  };
}

/** The most blocked requests a proposal lists (as the session records them: browser/session.ts MAX_FOUND). */
export const MAX_BLOCKED = 50;

/**
 * Whether a blocked request is one an approver may allow: a write method (ALLOW_METHODS), an exact host and path with no
 * masked part (ALLOW_HOST, ALLOW_PATH), on a top-level step of the steps that is not a sign-in or a paginate.
 */
export function allowableFound(steps: readonly Step[], f: FoundRequest): boolean {
  const step = Number.isInteger(f.step) && f.step >= 1 ? steps[f.step - 1] : undefined;
  return step !== undefined && !('signIn' in step) && !('paginate' in step)
    && ALLOW_METHODS.includes(f.method) && ALLOW_HOST.test(f.host) && ALLOW_PATH.test(f.path);
}

/**
 * The reviewable proposal of browser steps the import's test run stopped in when a write the steps send would have
 * left the page (partly replayed): as notReplayedProposal (version 1, no base, every step added, the not-replayed
 * flags), with the blocked writes and the step it stopped at as its only evidence. Steps from `stoppedAt` on were not run.
 */
export function partlyReplayedProposal(script: Script, mask: (s: string) => string, run: { found: FoundRequest[]; more?: number; stoppedAt: number }): Proposal {
  const p = notReplayedProposal(script, mask);
  return {
    ...p,
    evidence: { ...p.evidence, blocked: run.found.map((f) => ({ ...f })), ...(run.more ? { blockedMore: run.more } : {}), stoppedAt: run.stoppedAt },
  };
}

/**
 * The found writes of two runs together, each once, in step order, at most MAX_BLOCKED: `more` estimates how many
 * distinct ones were left out (the largest of either run's own total and the union's size, less those listed).
 */
export function foundTogether(
  a: readonly FoundRequest[] = [], b: readonly FoundRequest[] = [], moreA = 0, moreB = 0,
): { found: FoundRequest[]; more: number } {
  const seen = new Map<string, FoundRequest>();
  for (const f of [...a, ...b]) seen.set(`${f.step}|${f.method}|${f.host}|${f.path}`, { step: f.step, method: f.method, host: f.host, path: f.path });
  const all = [...seen.values()].sort((x, y) => x.step - y.step);
  // Both runs see mostly the same requests: the distinct total is at least each run's own total and the union's size.
  const total = Math.max(a.length + moreA, b.length + moreB, all.length);
  const found = all.slice(0, MAX_BLOCKED);
  return { found, more: Math.max(0, total - found.length) };
}
