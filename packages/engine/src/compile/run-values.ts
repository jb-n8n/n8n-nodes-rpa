// Steps an AI wrote must work for every run of the steps, not only the one that wrote them. A bot that runs once per login
// shares its steps between logins: the run that repairs them sees its own login's values (the account in the address,
// a variable's value in a link name, a one-time file address), and a step that names one of them works for that login
// only. Compile generalises what it can (a variable's value in a control name becomes {{var.<name>}}, an address keeps
// only its generic part) and drops or refuses the rest.
import { looksGenerated } from '../agent/stable-ids.js';
import { candidatesOf } from '../steps/locator.js';
import type { Interrupt, Locator, Step } from '../types.js';

/** What belongs to the run that wrote the steps. */
export interface RunValues {
  /** Values of this run's variables and its Site Login username: a control or address that names one is this login's. */
  values: { value: string; varName?: string }[];
  /** Address segments with an identifier in them (an account code, a record id, a one-time token) the run visited. */
  ids: string[];
  /**
   * The approved steps' own strings (names, texts, selectors, addresses; never keys), joined and in lower case: an
   * identifier they already name was approved by a person and stays.
   */
  approved: string;
}

const MIN_VALUE = 3;
const MIN_ID = 4;
const VAR_NAME = /^[A-Za-z0-9_]+$/;
const LOCATOR_KINDS = ['role', 'label', 'text', 'testId', 'css'] as const;

/** A version marker (`v2`, `v1.0`) is part of an address, not an identifier. */
const isVersion = (seg: string) => /^v\d+(\.\d+)*$/i.test(seg);
const decode = (seg: string) => { try { return decodeURIComponent(seg); } catch { return seg; } };

/** True when a path segment holds an identifier: a digit (not a version marker) or a generated-looking token. */
export function isIdSegment(seg: string): boolean {
  const s = decode(seg);
  return s !== '' && ((/\d/.test(s) && !isVersion(s)) || looksGenerated(s));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pathOf = (url: string) => { try { return new URL(url).pathname; } catch { return url.split(/[?#]/)[0] ?? ''; } };

/** A letter, digit or underscore: a value matches only where none of these touches it (a whole word). */
const WORD = '[\\p{L}\\p{N}_]';
const wordRe = (value: string, flags = '') => new RegExp(`(?<!${WORD})${escapeRe(value)}(?!${WORD})`, `u${flags}`);
/** Whether the text names the value as a whole word, in the value's own case ("EUR" is not in "Europe" nor "eur"). */
const namesWord = (text: string, value: string) => wordRe(value).test(text);
/** As namesWord, or in capitals (a heading or button styled in capitals): such a candidate is dropped, never templated. */
const namesWordOrCaps = (text: string, value: string) => namesWord(text, value) || (value !== value.toUpperCase() && namesWord(text, value.toUpperCase()));
/** A flag's value: it names nothing of the login, and "true" is in many selectors ([aria-selected="true"]). */
const isFlag = (v: string) => /^(true|false)$/i.test(v);

/** The names of the optional groups (runIf) a step document's steps use: their variables are flags, not values. */
function groupsOf(doc: unknown): Set<string> {
  const steps = (doc as { steps?: unknown } | undefined)?.steps;
  return new Set(Array.isArray(steps) ? steps.flatMap((s) => typeof s?.runIf === 'string' ? [s.runIf as string] : []) : []);
}

export function runValuesOf(input: {
  vars?: Record<string, string>; username?: string; urls: string[]; approved?: unknown; groups?: Iterable<string>;
}): RunValues {
  // The approved steps' strings, not the document as JSON text: a key ("optional", "checked") or a literal (true) of
  // the document approves no value.
  const doc = input.approved as { steps?: unknown; interrupts?: unknown } | undefined;
  const approvedStrings = doc === undefined ? [] : leaves([doc.steps, doc.interrupts]);
  const approved = approvedStrings.join('\n').toLowerCase();
  const groups = new Set([...groupsOf(input.approved), ...(input.groups ?? [])]);
  const values: RunValues['values'] = [];
  const add = (value: string | undefined, varName?: string) => {
    const v = value?.trim();
    if (!v || v.length < MIN_VALUE || isFlag(v) || values.some((x) => x.value === v)) return;
    if (approvedStrings.some((a) => namesWord(a, v))) return;
    values.push({ value: v, ...(varName && VAR_NAME.test(varName) ? { varName } : {}) });
  };
  for (const [name, value] of Object.entries(input.vars ?? {})) if (!groups.has(name)) add(value, name);
  add(input.username);
  // Longer values first: "Northfield Trading North" is templated before "Northfield Trading".
  values.sort((a, b) => b.value.length - a.value.length);
  const ids = new Set<string>();
  for (const url of input.urls) {
    for (const seg of pathOf(url).split('/')) {
      const s = decode(seg);
      if (s.length >= MIN_ID && isIdSegment(s) && !approved.includes(s.toLowerCase())) ids.add(s);
    }
  }
  return { values, ids: [...ids], approved };
}

/** Whether a segment names something of this run: an identifier, or a value of the run's variables or login. */
function runSegment(seg: string, rv: RunValues): boolean {
  const s = decode(seg);
  if (isIdSegment(seg) && !rv.approved.includes(s.toLowerCase())) return true;
  // A segment that is the value (any case: addresses are often lower case), or names it as a whole word in its case.
  return rv.values.some((v) => s.toLowerCase() === v.value.toLowerCase() || namesWord(s, v.value));
}

/**
 * The part of a path every run can expect (a page address is checked with "contains"): the segments after the last one
 * that names this run (`/account/NF-4101/export` gives `/export`), else the segments before it with their trailing slash
 * (`/orders/NF-4101` gives `/orders/`). Undefined when no segment is generic.
 */
export function generalPath(path: string, rv: RunValues): string | undefined {
  const segs = path.split('/').slice(1);
  const last = segs.findLastIndex((s) => runSegment(s, rv));
  if (last < 0) return path;
  const after = segs.slice(last + 1).filter(Boolean);
  if (after.length) return `/${segs.slice(last + 1).join('/')}`;
  const first = segs.findIndex((s) => runSegment(s, rv));
  const before = segs.slice(0, first);
  return before.length && before.every(Boolean) ? `/${before.join('/')}/` : undefined;
}

/** The first value of this run a string names, or undefined. Addresses in it are read segment by segment. */
function namesRun(text: string, rv: RunValues): string | undefined {
  const value = rv.values.find((v) => namesWordOrCaps(text, v.value));
  if (value) return value.value;
  const t = text.toLowerCase();
  const id = rv.ids.find((x) => t.includes(x.toLowerCase()));
  if (id) return id;
  // An address inside a CSS selector (a[href="/files/<token>.csv"]): its own identifiers, visited or not (a download).
  for (const m of text.matchAll(/href[\^$*~|]?=\s*["']?([^"'\]\s]+)/g)) {
    const seg = pathOf(m[1]).split('/').find((s) => isIdSegment(s) && !rv.approved.includes(decode(s).toLowerCase()));
    if (seg) return decode(seg);
  }
  return undefined;
}

/** Every string in a value (a locator's names, texts, selectors and its landmark's), never its keys. */
function leaves(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(leaves);
  if (typeof v === 'object' && v !== null) return Object.values(v).flatMap(leaves);
  return [];
}

/** Text with every variable's value in it, as a whole word in its own case, as {{var.<name>}}. */
function withVars(text: string, rv: RunValues): string {
  let s = text;
  for (const { value, varName } of rv.values) if (varName) s = s.replace(wordRe(value, 'g'), `{{var.${varName}}}`);
  return s;
}

/** A locator candidate with every variable's value in a rendered field (a role's name, a text) as {{var.<name>}}. */
function templated(c: Locator, rv: RunValues): Locator {
  const out = { ...c } as Record<string, unknown>;
  for (const key of ['name', 'text'] as const) {
    const v = out[key];
    if (typeof v !== 'string' || (key === 'name' && !('role' in c))) continue;
    out[key] = withVars(v, rv);
  }
  if (c.within) out.within = templated(c.within, rv);
  return out as unknown as Locator;
}

const isLocator = (v: unknown): v is Locator =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && LOCATOR_KINDS.some((k) => typeof (v as Record<string, unknown>)[k] === 'string');

/**
 * The locator without the candidates that name this run: a variable's value in a role's name or a text becomes its
 * template, anything else of the run (in a label, an id, a test id, a link address, a landmark) drops the candidate. The
 * first one left is the primary. Undefined, with what was named, when none is left.
 */
export function generalLocator(loc: Locator, rv: RunValues): { locator: Locator } | { named: string } {
  const kept: Locator[] = [];
  let named = '';
  for (const c of candidatesOf(loc)) {
    const t = templated(c, rv);
    const hit = leaves(t).map((x) => namesRun(x, rv)).find((x) => x !== undefined);
    if (hit === undefined) kept.push(t);
    else named ||= hit;
  }
  if (!kept.length) return { named };
  const [primary, ...rest] = kept;
  return { locator: rest.length ? ({ ...primary, fallbacks: rest.slice(0, 4) } as Locator) : primary };
}

/**
 * Generalises every locator in the steps from `from` on (nested paginate steps included) and in the given interrupts.
 * Returns the problems: each step whose control is named only by values of this run.
 */
export function generaliseSteps(steps: Step[], from: number, interrupts: Interrupt[], rv: RunValues): string[] {
  const problems: string[] = [];
  const walk = (obj: Record<string, unknown>, intent: string) => {
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'fallbacks') continue;
      // The step's name says what it does for every login: "Open Login as {{var.account}}".
      if (k === 'intent' && typeof v === 'string') obj[k] = withVars(v, rv);
      if (isLocator(v)) {
        const g = generalLocator(v, rv);
        if ('locator' in g) obj[k] = g.locator;
        else problems.push(`step "${intent}" finds its control only by "${g.named}", which belongs to the login or the visit that wrote it, so the steps would work for that run only`);
      } else if (Array.isArray(v)) {
        for (const x of v) if (typeof x === 'object' && x !== null) walk(x as Record<string, unknown>, typeof (x as { intent?: unknown }).intent === 'string' ? (x as { intent: string }).intent : intent);
      } else if (typeof v === 'object' && v !== null) walk(v as Record<string, unknown>, intent);
    }
  };
  for (let i = from; i < steps.length; i++) walk(steps[i] as unknown as Record<string, unknown>, steps[i].intent);
  for (const it of interrupts) walk(it as unknown as Record<string, unknown>, 'Close a pop-up');
  return problems;
}
