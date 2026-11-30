// `steps check`: a step document read as the import reads it (Import steps, step document source), every problem with
// its step and level, and how far a try runs it. Offline and without a browser: it imports no Playwright, so the setup
// command bundles it (packages/n8n-nodes-rpa/setup/check.mts).
import { FIRST_STEP_GOTO } from '../messages.js';
import { CREDENTIAL_FIELD } from '../secrets/credential-field.js';
import { SECRET_FILL_VALUE } from '../secrets/render.js';
import { STEP_VERBS } from '../types.js';
import { isDesktopDocument, parseDesktopScript, parseScript, ScriptShapeError } from './parse.js';
import { tryableUpTo, type Tryable } from './tryable.js';

export interface Problem {
  /** The top-level step, from 1; none for the document as a whole. */
  step?: number;
  /** Where in the step, such as `fill.field` or `paginate.each[0].signIn`. */
  field?: string;
  message: string;
  fix?: string;
  /** An error stops the import; a warning is something the import changes. */
  level: 'error' | 'warning';
}

export interface DocumentCheck {
  problems: Problem[];
  /** The number of top-level steps. */
  steps: number;
  surface: 'browser' | 'desktop';
  tryable: Tryable;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What the import removes and decides again on the review page (steps-document.ts CHOICES_REMOVED). */
const CHOSEN_ON_REVIEW = ['runIf', 'allow'] as const;
const CHOSEN = (key: string) => `${key} is chosen on the review page; the import removes it`;
const SIGNATURE_DROPPED = 'the import drops the signature and approvedBy: Sign Steps signs the steps when a person approves them';

/** A parser issue's step and field: `steps[2].fill.field must ...` is step 3, field `fill.field`. */
const AT = /\bsteps\[(\d+)\]((?:\.[A-Za-z0-9_$]+|\[\d+\])*)/;
/** Fixes for the parser's issues an agent meets most; the issue itself says what is wrong. */
const FIXES: [RegExp, string][] = [
  [/must have exactly one action/, `Give the step one action: ${STEP_VERBS.join(', ')}.`],
  [/has unknown key/, 'Remove the key, or correct its name (dist/schema/steps.schema.json lists every key).'],
  [new RegExp(FIRST_STEP_GOTO.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'Add "startUrl": "https://…" to the document, or begin with a goto to an absolute address, or give --start-url.'],
  [/\{\{var\.\*\}\} is not allowed in a locator/, 'Use a fixed locator on a step that writes or signs in.'],
  [/must be a locator object/, 'Give a locator, such as { "role": "button", "name": "Save" } or { "label": "Name" }.'],
];

function problemOf(issue: string): Problem {
  const m = AT.exec(issue);
  const fix = FIXES.find(([re]) => re.test(issue))?.[1];
  return {
    ...(m ? { step: Number(m[1]) + 1 } : {}),
    ...(m && m[2] ? { field: m[2].replace(/^\./, '') } : {}),
    message: issue,
    ...(fix ? { fix } : {}),
    level: 'error',
  };
}

const issuesOf = (err: unknown): string[] => (err instanceof ScriptShapeError ? err.issues : [err instanceof Error ? err.message : String(err)]);

/** The texts of a browser locator and its fallbacks that say what field it is (not its role). */
function browserFieldTexts(loc: unknown): string[] {
  if (!isObj(loc)) return [];
  const own = ['label', 'name', 'text', 'testId', 'css'].map((k) => loc[k]).filter((t): t is string => typeof t === 'string');
  return [...own, ...(Array.isArray(loc.fallbacks) ? loc.fallbacks.flatMap(browserFieldTexts) : [])];
}

/**
 * Browser fills into what looks like a password field (its texts, as the importers judge a field) that do not say
 * whether they type a secret (paginate bodies included). `"secret": false` says the field holds none.
 */
function browserSecretFills(steps: unknown[], problems: Problem[], where = (i: number) => ({ step: i + 1, at: '' })) {
  steps.forEach((s, i) => {
    if (!isObj(s)) return;
    const { step, at } = where(i);
    const fill = s.fill;
    if (isObj(fill) && fill.secret === undefined && browserFieldTexts(fill.field).some((t) => CREDENTIAL_FIELD.test(t))) {
      problems.push({
        step,
        field: `${at}fill`,
        message: 'this fill types into what looks like a password field, without secret: true',
        fix: 'Add "secret": true and give the value as one {{var.name}}, the variable an RPA Secret Variables credential holds. If the field holds no secret, add "secret": false.',
        level: 'error',
      });
    }
    if (isObj(s.paginate) && Array.isArray(s.paginate.each)) browserSecretFills(s.paginate.each, problems, (j) => ({ step, at: `${at}paginate.each[${j}].` }));
  });
}

/**
 * Desktop fills into a credential field (its own name or automationId, as the import judges it) whose value is not
 * exactly one {{var.name}}: the secret would be written into the steps.
 */
function desktopSecretFills(steps: unknown[], problems: Problem[]) {
  steps.forEach((s, i) => {
    const fill = isObj(s) && isObj(s.fill) ? s.fill : undefined;
    const path = fill && isObj(fill.field) && isObj(fill.field.uia) && Array.isArray(fill.field.uia.path) ? fill.field.uia.path : undefined;
    const own: unknown = path?.at(-1);
    if (!fill || !isObj(own) || ![own.name, own.automationId].some((t) => typeof t === 'string' && CREDENTIAL_FIELD.test(t))) return;
    if (typeof fill.value === 'string' && SECRET_FILL_VALUE.test(fill.value)) return;
    problems.push({
      step: i + 1,
      field: 'fill.value',
      message: 'this fill types into a password field: its value must be exactly one {{var.name}}',
      fix: 'Give the value as one {{var.name}}, the variable an RPA Secret Variables credential holds; never the secret itself.',
      level: 'error',
    });
  });
}

/**
 * Checks a step document as the import reads it: the signature is dropped and `runIf` and `allow` are removed (each a
 * warning), then the step parser and the rules the run applies to password fields. `opts.startUrl` is the start page the
 * import is given (a document without a startUrl must begin with an absolute goto otherwise). Never throws.
 */
export function checkDocument(doc: unknown, opts: { startUrl?: string } = {}): DocumentCheck {
  const surface = isDesktopDocument(doc) ? 'desktop' : 'browser';
  const raw: unknown = Array.isArray(doc) ? { steps: doc } : doc;
  const rawSteps: unknown[] = isObj(raw) && Array.isArray(raw.steps) ? raw.steps : [];
  const problems: Problem[] = [];

  let read: unknown = raw;
  if (isObj(raw)) {
    const { signature: _signature, approvedBy: _approvedBy, ...rest } = raw;
    if (Object.hasOwn(raw, 'signature') || Object.hasOwn(raw, 'approvedBy')) problems.push({ message: SIGNATURE_DROPPED, level: 'warning' });
    read = rest;
    if (surface === 'browser' && Array.isArray(rest.steps)) {
      read = {
        ...rest,
        steps: rest.steps.map((s, i) => {
          if (!isObj(s)) return s;
          const kept = { ...s };
          for (const key of CHOSEN_ON_REVIEW) {
            if (!Object.hasOwn(s, key)) continue;
            problems.push({ step: i + 1, field: key, message: CHOSEN(key), fix: `Leave ${key} out: the approver chooses it on the review page.`, level: 'warning' });
            delete kept[key];
          }
          return kept;
        }),
      };
    }
  }

  let tryable: Tryable = { upTo: 0, notTried: [] };
  try {
    if (surface === 'desktop') {
      const script = parseDesktopScript(read);
      // A desktop step set goes to approval as written: an import never runs it.
      tryable = { upTo: 0, notTried: script.steps.map((_, i) => ({ step: i + 1, why: 'desktop steps are not tried: a desktop step set goes to approval as written' })) };
    } else {
      tryable = tryableUpTo(parseScript(read, opts.startUrl ? { defaultStartUrl: opts.startUrl } : {}));
    }
  } catch (err) {
    problems.push(...issuesOf(err).map(problemOf));
  }
  if (surface === 'desktop') desktopSecretFills(rawSteps, problems);
  else browserSecretFills(rawSteps, problems);
  if (problems.some((p) => p.level === 'error')) tryable = { upTo: 0, notTried: [] };

  // The document's own problems first, then by step; the order found within a step.
  const ordered = problems.map((p, i) => ({ p, i })).sort((a, b) => (a.p.step ?? 0) - (b.p.step ?? 0) || a.i - b.i).map(({ p }) => p);
  return { problems: ordered, steps: rawSteps.length, surface, tryable };
}
