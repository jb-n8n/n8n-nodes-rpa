import type { IDataObject } from 'n8n-workflow';
import type { DesktopProposal, IntentChange, Proposal, Script, Step } from 'n8n-rpa-engine';
import { readPostLabelLocal, type SiteLogin } from '../config.js';
import type { Engine } from '../engine.js';
import {
  changeList, DESKTOP_EVIDENCE_LINES, desktopRepairProof, evidenceLine, evidenceLineBefore030, fullSafetyFlags, hasDownloadStep, importAddedSteps, isDesktopProposal, isFileDocument, leftOutList,
  modelSteps, NOT_REPLAYED_EVIDENCE_LINE, POSITION_MARKS, reviewChanges, reviewSteps, safetyLine, type ReviewStep,
} from '../format.js';
import { errorMessage, isObject } from './common.js';

export const SHOWN_TEXT_CHANGED = 'the evidence, change list or safety line changed after it was reviewed';
export const SAFETY_FLAGS_INCOMPLETE = 'the safety flags do not list every host, form submission, download and pop-up handler the steps have';
export const LEFT_OUT_MALFORMED = 'the left-out steps are not a list of text';
export const REVIEW_STEPS_CHANGED = 'the steps shown for approval are not the steps to sign: import the steps again';

/** A Repaired steps item as read from the input (no field trusted yet; the digest check covers them). */
export interface ParsedProposal {
  name: string | null;
  baseVersion: number | null;
  version: number | null;
  steps: unknown;
  hash: string;
  digest: string;
  evidence: Proposal['evidence'];
  changes: IntentChange[];
  safetyFlags: string[];
  shownText: { evidenceLine?: unknown; changeList?: unknown; safetyLine?: unknown };
  /** The steps an import left out (absent on items that have none, and on every item made before the field existed). */
  leftOut: unknown;
  /** The shown text of `leftOut` (format.ts leftOutList). */
  leftOutList: unknown;
}

export const wholeNumber = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : Number.NaN;
  return Number.isInteger(n) ? n : null;
};

/** JSON text → value once; anything else (or text that is not JSON) is returned as is for the engine to refuse. */
export function parseOnce(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v) as unknown;
  } catch {
    parsed = v;
  }
  return parsed;
}

/** The incoming item's JSON → the fields the digest covers, plus the three lines the reviewer read. */
export function parseRepairedSteps(json: IDataObject): ParsedProposal {
  return {
    name: typeof json.name === 'string' && json.name.trim() ? json.name : null,
    baseVersion: json.baseVersion === null || json.baseVersion === undefined ? null : wholeNumber(json.baseVersion),
    version: wholeNumber(json.version),
    steps: parseOnce(json.steps),
    hash: typeof json.hash === 'string' ? json.hash : '',
    digest: typeof json.digest === 'string' && json.digest.trim() ? json.digest : '',
    // Passed through as given: a changed or malformed value fails the digest check in engine.signSteps.
    evidence: (isObject(json.evidence) ? json.evidence : { count: 0, total: null, diff: { missing: [], extra: [] } }) as unknown as Proposal['evidence'],
    changes: (Array.isArray(json.changes) ? json.changes : []) as unknown as IntentChange[],
    safetyFlags: Array.isArray(json.safetyFlags) ? json.safetyFlags.map(String) : [],
    shownText: { evidenceLine: json.evidenceLine, changeList: json.changeList, safetyLine: json.safetyLine },
    leftOut: json.leftOut,
    leftOutList: json.leftOutList,
  };
}

/**
 * Why the item's left-out steps cannot be signed, or undefined. When the item has `leftOut` (a non-empty list of text;
 * the digest covers it), the shown `leftOutList` must be its formatting; without it, there must be no shown list. So a
 * list removed or edited after the email was made is refused, as long as the digest was not recomputed.
 */
export function leftOutProblem(p: ParsedProposal): string | undefined {
  if (p.leftOut === undefined) return p.leftOutList === undefined || p.leftOutList === '' ? undefined : SHOWN_TEXT_CHANGED;
  if (!Array.isArray(p.leftOut) || p.leftOut.length === 0 || !p.leftOut.every((l) => typeof l === 'string')) return LEFT_OUT_MALFORMED;
  return p.leftOutList === leftOutList({ leftOut: p.leftOut as string[] }) ? undefined : SHOWN_TEXT_CHANGED;
}

/** True when a line the item carries differs from the recomputed one. A body too malformed to format is left to the digest check. */
export function shownTextChanged(engine: Engine, p: Proposal | DesktopProposal, shown: ParsedProposal['shownText']): boolean {
  /** The plain-English lines a reviewer reads, recomputed from the fields the digest covers. */
  type Any = Proposal | DesktopProposal;
  const formats: Record<keyof ParsedProposal['shownText'], (p: Any) => string> = { evidenceLine: (q) => evidenceLine(q, engine), changeList, safetyLine };
  for (const [name, format] of Object.entries(formats) as [keyof typeof formats, (p: Any) => string][]) {
    const value = shown[name];
    if (value === undefined) continue;
    // A desktop item's evidence line names where its steps came from, which the evidence does not record: any of them passes.
    // An AI repair's line is rebuilt from its proof instead, so an import's line never stands for a repair.
    if (name === 'evidenceLine' && isDesktopProposal(p) && desktopRepairProof(p) === undefined && typeof value === 'string' && DESKTOP_EVIDENCE_LINES.includes(value)) continue;
    // Browser steps that were not replayed: signOne checks the conditions under which this line may stand.
    if (name === 'evidenceLine' && !isDesktopProposal(p) && value === NOT_REPLAYED_EVIDENCE_LINE) continue;
    let expected: string | undefined;
    try {
      expected = format(p);
    } catch {
      expected = undefined;
    }
    // An item made before 0.3.0 wrote "1 rows": the same line otherwise.
    if (expected !== undefined && value !== expected && !(name === 'evidenceLine' && value === evidenceLineBefore030(expected))) return true;
  }
  return false;
}

/** A variable's start value, which the import knows and the item does not record: shown only, never compared. */
const STARTS_AS = /^(variable [A-Za-z_][A-Za-z0-9_]*), starts as [\s\S]*$/;

/** True when an entry of the item's `reviewSteps` says what the rebuilt entry says (see reviewStepsProblem). */
function sameReviewStep(shown: unknown, built: ReviewStep): boolean {
  if (!isObject(shown) || shown.text !== built.text || !Array.isArray(shown.marks)) return false;
  // The author's description beside the sentence: there exactly when the rebuilt step has one, and the same text. An
  // item made before the description had its own field carries it inside `text`, which then differs: it is refused,
  // so nothing is signed that a person saw worded another way.
  if (shown.describedAs !== built.describedAs) return false;
  // Shown quietly only when the rebuilt step is quiet too. An item made before the mark existed has none: its page and
  // emails showed every description as a warning, which says more, never less, than the rebuilt one.
  if (shown.quiet !== undefined && !(shown.quiet === true && built.quiet === true)) return false;
  // Labelled as the AI's only on a step the change list names as added or changed (modelSteps): Sign Steps does not know
  // whether a model wrote the steps, so an item without the label (an import, or one made before it existed) signs too.
  if (shown.byAi !== undefined && !(shown.byAi === true && built.byAi === true)) return false;
  const marks = shown.marks.map((m) => (typeof m === 'string' ? m.replace(STARTS_AS, '$1') : m));
  // The position mark (a step that finds its control by its row or place) is the last mark. An item made before it
  // existed shows none: it signs as before, as an item without reviewSteps does. A mark that is shown must be the one
  // the step gets.
  const same = (want: readonly string[]) => marks.length === want.length && marks.every((m, i) => m === want[i]);
  if (!same(built.marks) && !same(built.marks.filter((m) => !POSITION_MARKS.includes(m)))) return false;
  // Only a step the import may add (a wait for a window, a returned file) may be shown as added.
  if (shown.added !== undefined && !(shown.added === true && built.added === true)) return false;
  if (shown.each === undefined && built.each === undefined) return true;
  return Array.isArray(shown.each) && built.each !== undefined && shown.each.length === built.each.length && shown.each.every((e, i) => sameReviewStep(e, built.each![i]));
}

/**
 * Why the steps the review page and the approval email showed (`reviewSteps`, shown only and outside the digest) cannot
 * stand for the steps to sign, or undefined. Each sentence is rebuilt from the item's own steps with the function the
 * import used, entry by entry (a paginate's inner lines too), with the marks: the variables (secret ones as the item's
 * `secretVariables` name them on desktop steps, from the step on browser steps), a returned file, a read's output, a
 * sign-in, and "added" only on a step the import may add. A start value is not recorded on the item and is not compared.
 * A label that says the AI wrote a description is allowed only on a step the change list names (modelSteps). An item
 * without `reviewSteps` (one made before Run Steps added them) is signed as before.
 */
export function reviewStepsProblem(engine: Engine, p: ParsedProposal, json: IDataObject): string | undefined {
  const shown = json.reviewSteps;
  if (shown === undefined) return undefined;
  const steps = isObject(p.steps) ? p.steps.steps : undefined;
  if (!Array.isArray(shown) || !Array.isArray(steps)) return REVIEW_STEPS_CHANGED;
  let built: ReviewStep[];
  try {
    const secretVariables = Array.isArray(json.secretVariables) ? json.secretVariables.filter((v): v is string => typeof v === 'string') : [];
    built = engine.isDesktopDocument(p.steps)
      ? reviewSteps(steps, { desktop: true, secretVariables, added: importAddedSteps(steps as never), rowWords: engine.rowTargetWords })
      : reviewSteps(steps, {
        desktop: false, shownUrl: engine.shownUrl, startUrl: isObject(p.steps) && typeof p.steps.startUrl === 'string' ? p.steps.startUrl : undefined,
        byAi: modelSteps(engine, steps, p.changes.map((c) => ({ was: typeof c.was === 'string' ? c.was : null, now: typeof c.now === 'string' ? c.now : null }))),
      });
  } catch {
    return REVIEW_STEPS_CHANGED;
  }
  return shown.length === built.length && shown.every((e, i) => sameReviewStep(e, built[i])) ? undefined : REVIEW_STEPS_CHANGED;
}

/**
 * Why the change list the approval emails showed (`reviewChanges`, shown only and outside the digest) cannot stand for
 * the item's change list, or undefined: it is built again from the item's steps and change list (format.ts
 * reviewChanges) and must be the same. An item without it is signed as before.
 */
export function reviewChangesProblem(engine: Engine, p: ParsedProposal, json: IDataObject): string | undefined {
  if (json.reviewChanges === undefined) return undefined;
  const doc = isObject(p.steps) ? p.steps : undefined;
  if (!doc || !Array.isArray(doc.steps) || engine.isDesktopDocument(doc)) return REVIEW_STEPS_CHANGED;
  let built: string;
  try {
    const changes = p.changes.map((c) => ({ was: typeof c.was === 'string' ? c.was : null, now: typeof c.now === 'string' ? c.now : null }));
    built = engine.canonicalize(reviewChanges(engine, doc.steps, changes, { shownUrl: engine.shownUrl, startUrl: typeof doc.startUrl === 'string' ? doc.startUrl : undefined }));
    return engine.canonicalize(json.reviewChanges) === built ? undefined : REVIEW_STEPS_CHANGED;
  } catch {
    return REVIEW_STEPS_CHANGED;
  }
}

/**
 * The digest is an unkeyed hash over fields the item carries, so a crafted item can carry a matching digest and
 * flags that hide a host. The flags are therefore recomputed from the steps, as Run Steps computes them
 * (fullSafetyFlags): the count-unverified flag from the evidence, extract-fields-dropped (which needs the base steps)
 * from the item. The item's flags must be the same set, and its safety line the formatting of the recomputed list.
 * Returns the refusal reason, or undefined.
 */
export function safetyFlagsProblem(engine: Engine, script: Script, p: ParsedProposal, notReplayed: boolean): string | undefined {
  let expected: string[];
  try {
    expected = fullSafetyFlags(engine, script, notReplayed
      ? { unverifiedCount: false, fieldsDropped: false, notReplayed: true }
      // The page states no total: the count is unverified, unless the evidence is a proven file (checked by
      // fileEvidenceProblem before this) or files that pass the engine's rule, which allows no extract step.
      : { unverifiedCount: p.evidence.total === null && !p.evidence.file && !(filesEvidenceGiven(p) && filesEvidenceProblemOf(engine, p) === undefined && !engine.flattenSteps(script.steps).some((s) => 'extract' in s || 'extractTable' in s)),
        fieldsDropped: p.safetyFlags.includes(engine.EXTRACT_FIELDS_DROPPED) });
  } catch (error) {
    return errorMessage(error);
  }
  const given = new Set(p.safetyFlags);
  if (given.size !== p.safetyFlags.length || given.size !== expected.length || expected.some((f) => !given.has(f))) return SAFETY_FLAGS_INCOMPLETE;
  if (p.shownText.safetyLine !== safetyLine({ safetyFlags: expected } as Proposal)) return SHOWN_TEXT_CHANGED;
  return undefined;
}

/**
 * True when the evidence's read-only requests are not all among the Site Login's own (none without a Site Login). Absent is fine.
 * A label the engine masked (a Site Login secret inside a listed path shows as `[secret]`) never equals the credential's
 * entry, so it is refused with READ_POSTS_NOT_LISTED: fails closed, on purpose.
 */
export function readPostsProblem(listed: unknown, siteLogin: SiteLogin | undefined): boolean {
  if (listed === undefined) return false;
  if (!Array.isArray(listed) || !listed.every((e) => typeof e === 'string')) return true;
  const allowed = new Set((siteLogin?.policy.readPosts ?? []).map(readPostLabelLocal));
  return listed.some((e: string) => !allowed.has(e));
}

const MAX_EVIDENCE_TEXT = 200;
/** Control (Cc) and format (Cf, bidi overrides such as U+202E included) characters, and the line and paragraph separators. */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const plainText = (v: unknown): boolean => typeof v === 'string' && v.length <= MAX_EVIDENCE_TEXT && !UNSHOWABLE.test(v);
const wholeOrNull = (v: unknown, orNull: boolean): boolean => (orNull && v === null) || (typeof v === 'number' && Number.isInteger(v) && v >= 0);
const strings = (v: unknown): boolean => Array.isArray(v) && v.every((e) => typeof e === 'string');

/**
 * True when the evidence is not shaped as the engine writes it: `count` a whole number from 0, `total` one or null, and
 * `diff` two lists of text. The evidence line prints them, so a text total could add a line to the approval text.
 */
export function malformedEvidence(e: unknown): boolean {
  if (!isObject(e)) return true;
  return !(wholeOrNull(e.count, false) && wholeOrNull(e.total, true) && isObject(e.diff) && strings(e.diff.missing) && strings(e.diff.extra));
}

/** Not-replayed evidence is exactly empty: no rows, no total, no file, no read-only requests, an empty diff. */
export function notReplayedEvidenceProblem(e: Proposal['evidence']): boolean {
  return e.count !== 0 || e.total !== null || e.file !== undefined || e.files !== undefined || e.screenshots !== undefined || e.readPosts !== undefined
    || e.blocked !== undefined || e.blockedMore !== undefined || e.stoppedAt !== undefined || e.diff.missing.length !== 0 || e.diff.extra.length !== 0;
}

/** A blocked request as the import writes it: a step of the steps (from 1), a method, a host and a path, all plain text. */
export function malformedBlocked(blocked: unknown, steps: number, more?: unknown): boolean {
  if (blocked === undefined) return more !== undefined;
  // "and N more" only past a full list of 50.
  if (more !== undefined && !(typeof more === 'number' && Number.isInteger(more) && more >= 1 && Array.isArray(blocked) && blocked.length === 50)) return true;
  if (!Array.isArray(blocked) || blocked.length === 0 || blocked.length > 50) return true;
  return blocked.some((f) => !isObject(f) || Object.keys(f).some((k) => !['step', 'method', 'host', 'path'].includes(k))
    || !(typeof f.step === 'number' && Number.isInteger(f.step) && f.step >= 1 && f.step <= steps)
    || !(typeof f.method === 'string' && /^[A-Z]{1,16}$/.test(f.method)) || !plainText(f.host) || !plainText(f.path));
}

/**
 * Partly replayed evidence (the import's test run stopped after it blocked a write): a first version, nothing proven (no
 * rows, total, file, read-only requests or diff), the step it stopped at among the steps, and a blocked request at or
 * before it. True when it is not shaped so.
 */
export function partlyEvidenceProblem(engine: Pick<Engine, 'allowableFound'>, p: ParsedProposal, steps: number): boolean {
  const e = p.evidence;
  if (p.baseVersion !== null) return true;
  if (e.count !== 0 || e.total !== null || e.file !== undefined || e.files !== undefined || e.screenshots !== undefined || e.readPosts !== undefined) return true;
  if (e.diff.missing.length !== 0 || e.diff.extra.length !== 0) return true;
  const at = e.stoppedAt;
  if (!(typeof at === 'number' && Number.isInteger(at) && at >= 1 && at <= steps)) return true;
  if (!Array.isArray(e.blocked) || malformedBlocked(e.blocked, steps)) return true;
  // The stop must be a request the approver may allow, at the step the run stopped at: never a GET, a masked address,
  // a sign-in's or a paginate's post (engine allowableFound, the rule the import applies).
  const list = (p.steps as Script).steps;
  return !e.blocked.some((f) => f.step === at && engine.allowableFound(list, f));
}

/** Whether a download check can tell the right file from the wrong one: it sets `name` or `columns` (the engine's rule). */
const namesFile = (check: unknown): boolean => isObject(check) && (check.name !== undefined || check.columns !== undefined);

/** A MIME type as the engine's sniffMime writes it: type/subtype of lowercase letters, digits, dot, plus and hyphen. */
const MIME_SHAPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;

/** True when the evidence's file is not shaped as the engine writes it (strings without control characters, whole counts). */
function malformedFile(f: unknown): boolean {
  if (!isObject(f)) return true;
  return !(
    plainText(f.fileName) && plainText(f.mimeType) && MIME_SHAPE.test(f.mimeType as string) && wholeOrNull(f.bytes, false) && wholeOrNull(f.rows, true)
    && (f.columns === null || strings(f.columns))
  );
}

/**
 * True when file evidence and the steps do not go together: file evidence needs a well-formed file, a file document
 * (isFileDocument) and a download check that sets `name` or `columns`, as repair requires; without it, the steps must
 * have no download step. null counts as absent. Steps that are not a document are left to the later checks.
 */
export function fileEvidenceProblem(engine: Engine, p: ParsedProposal): boolean {
  const steps = isObject(p.steps) ? p.steps.steps : Array.isArray(p.steps) ? p.steps : undefined;
  if (!Array.isArray(steps)) return false;
  const file = isObject(p.evidence) ? p.evidence.file : undefined;
  // Several files or a screenshot: exactly the engine's own rule for what the import's proof may show (one function).
  if (filesEvidenceGiven(p)) return (file !== undefined && file !== null) || filesEvidenceProblemOf(engine, p) !== undefined;
  try {
    if (file === undefined || file === null) return hasDownloadStep(steps as Step[]);
    // The file's name as a download gets it (sanitizeFileName gives it back unchanged): no "; " can cut the line short.
    if (malformedFile(file) || engine.sanitizeFileName(String((file as { fileName?: unknown }).fileName)) !== (file as { fileName?: unknown }).fileName) return true;
    if (!isFileDocument(steps as Step[])) return true;
    const download = (steps as Step[]).find((s): s is Extract<Step, { download: unknown }> => 'download' in s);
    return !namesFile(download?.download.check);
  } catch {
    return false;
  }
}

/** Whether the item carries evidence of several files or a screenshot (either list, whatever its shape). */
const filesEvidenceGiven = (p: ParsedProposal): boolean => isObject(p.evidence) && (p.evidence.files !== undefined || p.evidence.screenshots !== undefined);
/** The engine's filesEvidenceProblem for the item's steps and lists: a reason, or undefined when they go together. */
function filesEvidenceProblemOf(engine: Engine, p: ParsedProposal): string | undefined {
  const e = p.evidence as unknown as { files?: unknown; screenshots?: unknown };
  try {
    return engine.filesEvidenceProblem(p.steps, e.files, e.screenshots);
  } catch {
    return 'the evidence could not be checked';
  }
}

/** `leftOut` for the proposal the digest is checked over: only when the item has it (leftOutProblem checked its shape). */
export const leftOutOf = (p: ParsedProposal): { leftOut?: string[] } => (p.leftOut === undefined ? {} : { leftOut: p.leftOut as string[] });

/** True when the item's change list is exactly `expected`: the same entries, in order. Entries are untrusted. */
export function changesExactly(changes: readonly unknown[], expected: IntentChange[]): boolean {
  return changes.length === expected.length && changes.every((c, i) => {
    const e = c as { was?: unknown; now?: unknown } | null;
    return e !== null && typeof e === 'object' && e.was === expected[i].was && e.now === expected[i].now;
  });
}

/** True when `hash` is the hash of `steps`. Steps the engine cannot hash (missing, undefined inside) never match. */
export function hashMatches(engine: Engine, steps: unknown, hash: string): boolean {
  let matches: boolean;
  try {
    matches = hash !== '' && steps !== undefined && engine.scriptHash(steps) === hash;
  } catch {
    matches = false;
  }
  return matches;
}
