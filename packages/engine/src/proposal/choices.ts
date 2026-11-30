// What the approver chooses on the review page besides the decision, for browser steps: optional groups (`runIf`) and
// the requests each step may send (`allow`). Sign Steps reads them from its Optional Groups and Allowed Requests (the
// approval form's answers) and adds them to the reviewed steps before signing. An import never carries them.
import { ALLOW_HOST, ALLOW_METHODS, ALLOW_PATH } from '../steps/parse.js';
import type { AllowedRequest, Script } from '../types.js';

/** One optional group: steps `from` to `to` (from 1) run only when the run variable `name` is true. */
export interface GroupChoice { name: string; from: number; to: number }
/** One allowed request: the top-level step (from 1) that may send it. */
export interface AllowChoice extends AllowedRequest { step: number }

export const GROUPS_INVALID =
  'Optional Groups must list one group per line, as first-last variable (for example 9-14 exportSales), or be empty';
export const ALLOWED_INVALID =
  'Allowed Requests must list one request per line, as step METHOD host/path (for example 7 POST portal.example.com/export), or be empty';
export const CHOICES_NOT_STEPS = 'the steps are not a step document, so no optional group or allowed request can be added to them';
export const CHOICES_PRESET =
  'the reviewed steps already carry an optional group (runIf) or an allowed request (allow): those are chosen on the review page, and an import removes them';

const GROUP_LINE = /^(?:steps?\s+)?(\d{1,3})(?:\s*(?:-|–|to)\s*(\d{1,3}))?\s*:?\s+([A-Za-z_][A-Za-z0-9_]*)$/i;
const ALLOW_LINE = /^(?:step\s+)?(\d{1,3})\s*(?::|\s+sends)?\s+([A-Za-z]+)\s+([^\s/]+)(\/\S*)$/i;

/** Optional Groups as typed: `9-14 exportSales`, one per line (or separated by `;` or `,`). Empty is none. */
export function parseOptionalGroups(text: string): GroupChoice[] | { error: string } {
  const out: GroupChoice[] = [];
  for (const line of text.split(/[\n;,]+/).map((l) => l.trim()).filter((l) => l !== '')) {
    const m = GROUP_LINE.exec(line);
    if (!m) return { error: GROUPS_INVALID };
    const from = Number(m[1]);
    out.push({ name: m[3], from, to: m[2] === undefined ? from : Number(m[2]) });
  }
  return out;
}

/** Allowed Requests as typed or ticked: `7 POST host/path` or `Step 7 sends POST host/path`, one per line. Empty is none. */
export function parseAllowedRequests(text: string): AllowChoice[] | { error: string } {
  const out: AllowChoice[] = [];
  for (const line of text.split(/\n+/).map((l) => l.trim()).filter((l) => l !== '')) {
    const m = ALLOW_LINE.exec(line);
    const method = m?.[2].toUpperCase() ?? '';
    if (!m || !ALLOW_METHODS.includes(method) || !ALLOW_HOST.test(m[3]) || !ALLOW_PATH.test(m[4])) return { error: ALLOWED_INVALID };
    const step = Number(m[1]);
    if (!out.some((a) => a.step === step && a.method === method && a.host === m[3] && a.path === m[4])) out.push({ step, method, host: m[3], path: m[4] });
  }
  return out;
}

/** Whether a raw step document's top-level steps carry `runIf` or `allow`. Never throws. */
export function hasChoices(raw: unknown): boolean {
  const steps = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? (raw as { steps?: unknown }).steps : undefined;
  return Array.isArray(steps) && steps.some((s) => !!s && typeof s === 'object' && (Object.hasOwn(s, 'runIf') || Object.hasOwn(s, 'allow')));
}

/**
 * The step document with the approver's choices added (a copy; the input is not changed): `runIf` on each step of each
 * group, `allow` on each step that may send a request. Refuses a step number outside the steps, a group whose first
 * step comes after its last, groups that overlap and a variable that names two groups. parseScript then checks the rest
 * (a sign-in in a group, a check that guards a later write, an allow on a sign-in, a paginate or more than 5 requests).
 */
export function applyChoices(doc: Script, groups: readonly GroupChoice[], allow: readonly AllowChoice[]): { ok: true; doc: Script } | { ok: false; reasons: string[] } {
  // The item's steps are untrusted: anything but a document with a list of step objects is refused, never a TypeError.
  if (doc === null || typeof doc !== 'object' || !Array.isArray((doc as { steps?: unknown }).steps)
    || !(doc as { steps: unknown[] }).steps.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x))) {
    return { ok: false, reasons: [CHOICES_NOT_STEPS] };
  }
  const out = structuredClone(doc);
  const n = out.steps.length;
  const reasons: string[] = [];
  const outside = (k: number) => !Number.isInteger(k) || k < 1 || k > n;
  const taken = new Map<number, string>();
  const names = new Set<string>();
  for (const g of groups) {
    if (outside(g.from) || outside(g.to)) { reasons.push(`the optional group ${g.name} names a step the steps do not have (they have ${n})`); continue; }
    if (g.from > g.to) { reasons.push(`the optional group ${g.name} starts after it ends (${g.from}-${g.to})`); continue; }
    if (names.has(g.name)) { reasons.push(`${g.name} names more than one optional group: put its steps in one group`); continue; }
    names.add(g.name);
    for (let k = g.from; k <= g.to; k++) {
      if (taken.has(k)) { reasons.push(`step ${k} is in two optional groups (${taken.get(k)} and ${g.name})`); break; }
      taken.set(k, g.name);
      out.steps[k - 1].runIf = g.name;
    }
  }
  for (const a of allow) {
    if (outside(a.step)) { reasons.push(`the allowed request ${a.method} ${a.host}${a.path} names step ${a.step}, which the steps do not have (they have ${n})`); continue; }
    const step = out.steps[a.step - 1];
    step.allow = [...(step.allow ?? []), { method: a.method, host: a.host, path: a.path }];
  }
  return reasons.length ? { ok: false, reasons } : { ok: true, doc: out };
}
