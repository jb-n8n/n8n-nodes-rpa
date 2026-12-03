// UiPath projects: a zipped project folder (project.json, its .xaml workflows and the Object
// Repository under .objects/) or a single .xaml. Activities are mapped by a fixed table, by local name with any namespace
// prefix ignored. Browser activities become neutral import events, grouped into sequences (one draft each); everything
// else becomes the flow around them, or a report item. Expressions are kept as text and never evaluated,
// and no typed value, SecureText or credential asset is ever imported beyond the asset's name as a slot.
import { IMPORT_EMPTY } from '../messages.js';
import { CREDENTIAL_FIELD, hidesValue } from '../secrets/credential-field.js';
import { createMasker } from '../secrets/mask.js';
import { readZipEntries, type ZipCaps } from '../steps/zip.js';
import { buildDraft, cleanLabel, clickModifiers, describeEvent, MIN_SECRET_LENGTH } from './draft.js';
import { stripSecrets, TOTP_OUTPUT_HINT } from './secrets.js';
import type { Candidate, DesktopDraft, Draft, FlowNode, ImportEvent, ImportItem, ImportOptions, ImportReport, ImportResult, QueueFlowNode, UiPathFlow } from './types.js';
import { buildDesktopDraft, DRAFT_NAMES_SIGN_IN_VALUE, signInValueCheck, type DesktopEvent, type DesktopSequence } from './desktop-draft.js';
import { readDesktopSelector, type DesktopSelectorRead } from './uipath-desktop-selector.js';
import { readSelector } from './uipath-selector.js';
import type { UiaTarget, WindowSel } from '../types.js';
import { parseXml, type XmlNode } from './xml.js';
import { browserKeyProblem } from '../steps/browser-keys.js';
import { canonicalChord } from '../steps/desktop-vocabulary.js';

/** An upload larger than this is refused before anything is read. */
export const MAX_UIPATH_BYTES = 20 * 1024 * 1024;
/** Zip caps for a project: entries, bytes per accepted entry, bytes of all accepted entries. */
export const UIPATH_ZIP_CAPS: ZipCaps = { maxEntries: 2_000, perEntry: 4 * 1024 * 1024, total: 32 * 1024 * 1024 };
/** InvokeWorkflowFile is followed this many levels deep. */
export const MAX_INVOKE_DEPTH = 10;
/** Activities walked in all, invoked workflows counted each time they are invoked: a project with more is refused. */
export const MAX_UIPATH_ACTIVITIES = 200_000;
/**
 * Work the walk may do, in element visits: each time a workflow is walked (the main one, and every invoke of another)
 * its element count plus one unit per 32 bytes of its text is charged, so invoking a large file many times is bounded.
 */
export const MAX_WALK = 2_000_000;
/** Elements parsed in the whole project (workflows and Object Repository elements together); each file is also capped at 200,000. */
export const MAX_PROJECT_ELEMENTS = 1_000_000;
const MAX_FILE_ELEMENTS = 200_000;
/** Element nesting across invoked workflows (each file is capped at 200 by the XML reader). */
const MAX_NESTING = 600;
/**
 * The report keeps at most this many items, then one summary item: a project of 190,000 untranslated activities would
 * otherwise put tens of MiB on the Data item. Errors, secrets and project-wide items (no location) are kept first.
 */
export const MAX_REPORT_ITEMS = 500;

const WHAT = 'UiPath project';
const DESKTOP_NOTE = "rebuild in SAP's web GUI";
const DESKTOP_HEADING_REASON = "the bot drives SAP GUI for Windows (or another desktop application), which the browser cannot: rebuild these in SAP's web GUI, in this order";
const DATA_NOTE = 'reading a value or rows needs an extract step with an ID Pattern and a field mapping, which this release does not infer: add an extract step';
/** The control types a desktop Extract Table Data may target: what a readTable step reads (a grid, a table, a list in details view). */
const TABLE_CONTROL_TYPES: ReadonlySet<string> = new Set(['DataGrid', 'Table', 'List']);
const TABLE_PAGES = 'it reads more than one page (a next page link or Max Pages): a readTable step reads one table and cannot page, and a partial read that looks complete would be worse than none, so it was not imported: narrow the list to one page with the app\'s own search or filter, and add a readTable step by hand';
const TABLE_NOT_ONE = 'its target is not one table, grid or list element, which is what a readTable step reads, so it was not imported: add a readTable step on the table by hand';
/** A table selector that lost a condition (`lost`, the selector reader's sentence) may find another table. */
const TABLE_NOT_EXACT = (lost: string) => `its target may not be one table: ${lost}, so it could read another table and it was not imported: add a readTable step on the table by hand`;
/**
 * The note on every readTable step a desktop Extract Table Data became, and its sentence for credential-like columns.
 * Text only: the runner leaves such cells empty whatever the note says.
 */
const TABLE_NOTE = 'it became a readTable step that reads every column and at most 5000 rows: UiPath\'s own column selection (ExtractMetadata) and row limit are not imported. The step needs the Windows package 0.3.0 or later';
const TABLE_HIDDEN_NOTE = '. Columns whose names look like credentials come back empty, and the step\'s hiddenColumns lists them';
/**
 * Column, field or header names in an ExtractMetadata text, for the credential check only (never kept, never shown).
 * Every span is bounded (a name at most 500 characters into its tag), so a hostile text cannot make the scan quadratic.
 */
const METADATA_NAME = /<(?:column|field|header)\b[^>]{0,500}?\bname\s{0,20}=\s{0,20}(['"])([^'"]{0,200})\1/gi;
/** The most of an ExtractMetadata text the credential check reads; a longer text gets the credential sentence. */
const METADATA_SCAN_CHARS = 64 * 1024;
/** Marks where one browser sequence ends and the next begins while stripSecrets runs over all of them at once. */
const BOUNDARY = 'urn:n8n-rpa:uipath-sequence-boundary';

type Json = Record<string, unknown>;
type Typed = Extract<ImportEvent, { kind: 'fill' | 'select' }>;

/** What the walk produces, in order: browser events, flow nodes, and the structure that holds more of both. */
type Item =
  | { t: 'event'; event: ImportEvent; card: string; cardId?: number; url?: string }
  /** A desktop activity (a UI Automation app, never SAP GUI): `scope` is the window scope's display name. */
  | { t: 'desktop'; event: DesktopEvent; scope: string }
  | { t: 'node'; node: FlowNode }
  | { t: 'if'; expression: string; displayName: string; then: Item[]; else: Item[] }
  | { t: 'forEach'; expression: string; displayName: string; body: Item[] };

interface Ctx {
  /** The workflow file's path in the project, for report locations. */
  file: string;
  /** Normalised paths of the workflows being walked, outermost first (cycle detection). */
  stack: string[];
  /** Display paths, matching stack. */
  chain: string[];
  /** Element nesting so far, across invoked workflows. */
  nesting: number;
  /** Inside a browser card: its id (one per card walked), display name and address, to reopen it when a sequence is split. */
  card?: { id: number; name: string; url?: string };
  /** The workflow's x:Name index, for Flowchart references. */
  names: Map<string, XmlNode>;
  /** The workflow's expressions are C# (project.json expressionLanguage, or the file's own editor attribute). */
  csharp: boolean;
  desktop: boolean;
  /** Inside an Open Application, Attach Window or Use Application scope on a UI Automation app (not SAP GUI). */
  app?: { window?: WindowSel; exe?: string; name: string };
  aws: boolean;
  excelPath?: string;
  /**
   * What this workflow file's arguments and variables start as, by lower-case name: a literal, or null when it is set
   * another way (an expression, or two different values). Read from the file's own argument defaults and variable
   * defaults, and from what the invoke passes in.
   */
  values?: Map<string, string | null>;
}

/** A target the Object Repository holds: its selector and element type. */
interface RepoTarget { selector?: string; elementType?: string }

interface Project {
  name?: string;
  /** Normalised path → { display path, text }. */
  files: Map<string, { path: string; text: string }>;
  main?: string;
  objects: Map<string, RepoTarget>;
  /** True for a single .xaml: invoked workflows are not available. */
  single: boolean;
  /** project.json says CSharp. */
  csharp: boolean;
  /** Elements the project may still parse (MAX_PROJECT_ELEMENTS). */
  budget: { left: number };
}

/** A parsed file: its root, element count, x:Name index. */
interface Parsed { root: XmlNode; elements: number; names: Map<string, XmlNode> }

/**
 * Parses within the project's element budget and counts what it parsed. `over` when the budget, not the file, was the
 * limit: the caller reports it against the project.
 */
function parseCounted(text: string, budget: { left: number }): Parsed | { error: string; over: boolean } {
  const cap = Math.min(MAX_FILE_ELEMENTS, budget.left);
  const doc = parseXml(text, { maxElements: cap });
  if ('error' in doc) return { error: doc.error, over: cap < MAX_FILE_ELEMENTS && doc.error.includes('elements') };
  let elements = 0;
  const names = new Map<string, XmlNode>();
  const stack: XmlNode[] = [doc];
  while (stack.length) {
    const el = stack.pop()!;
    elements++;
    const n = el.attrs['x:Name'];
    if (n !== undefined && !names.has(n)) names.set(n, el);
    for (const c of el.children) stack.push(c);
  }
  budget.left -= elements;
  return { root: doc, elements, names };
}
const OVER_BUDGET = (file: string) => `the project's workflows and Object Repository have more than ${MAX_PROJECT_ELEMENTS.toLocaleString('en-US')} elements in all: ${file} was not read`;

/** A value as the XAML holds it: a literal, an expression (kept as text), or nothing. */
type Val = { literal: string } | { expr: string } | undefined;

const local = (name: string): string => { const i = name.indexOf(':'); return i < 0 ? name : name.slice(i + 1); };
const isProperty = (el: XmlNode): boolean => local(el.name).includes('.');
const propertyName = (el: XmlNode): string => { const l = local(el.name); return l.slice(l.lastIndexOf('.') + 1); };
const prefixOf = (name: string): string => { const i = name.indexOf(':'); return i < 0 ? '' : name.slice(0, i); };

/** A project path, normalised: forward slashes, no `.` segments, `..` resolved, lower case (Windows paths ignore case). */
function normPath(p: string): string {
  const out: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/').toLowerCase();
}

/** A VB (`"a ""b"""`) or C# (`"a \"b\""`, `@"a ""b"""`) string literal's value; undefined when the text is anything else. */
function stringLiteral(text: string, csharp: boolean): string | undefined {
  let s = text.trim();
  let verbatim = !csharp;
  if (csharp && s.startsWith('@"')) { s = s.slice(1); verbatim = true; }
  if (s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') return undefined;
  let out = '';
  for (let i = 1; i < s.length - 1; i++) {
    const c = s[i];
    if (c === '"') {
      if (verbatim && s[i + 1] === '"' && i + 1 < s.length - 1) { out += '"'; i++; continue; }
      return undefined;
    }
    if (!verbatim && c === '\\') {
      const n = s[i + 1];
      if (i + 1 >= s.length - 1) return undefined;
      out += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n === '0' ? '\0' : n;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

/** An attribute value: `[expr]` is a VB expression (a lone string literal is its value), `{x:Null}` is nothing, `{}{…}` escapes a brace. */
function attrValue(raw: string | undefined, csharp = false): Val {
  if (raw === undefined) return undefined;
  if (raw.startsWith('{}')) return { literal: raw.slice(2) };
  if (raw.startsWith('{')) return undefined;
  if (raw.length >= 2 && raw.startsWith('[') && raw.endsWith(']')) {
    const expr = raw.slice(1, -1);
    const lit = stringLiteral(expr, csharp);
    return lit !== undefined ? { literal: lit } : { expr: expr.trim() };
  }
  return { literal: raw };
}

/** The first non-property child, skipping ActivityAction-like wrappers' properties. */
const content = (el: XmlNode): XmlNode[] => el.children.filter((c) => !isProperty(c));

/** A property's value written as an element: `<X.Text><InArgument>[expr]</InArgument></X.Text>`, CSharpValue, VisualBasicValue or Literal. */
function elementValue(prop: XmlNode, csharp: boolean): Val {
  const inner = content(prop)[0];
  if (!inner) return attrValue(prop.text.trim() || undefined, csharp);
  const name = local(inner.name);
  if (name === 'CSharpValue' || name === 'CSharpReference') {
    const text = inner.text.trim();
    const lit = stringLiteral(text, true);
    return lit !== undefined ? { literal: lit } : { expr: text };
  }
  if (name === 'VisualBasicValue' || name === 'VisualBasicReference') {
    const text = (inner.attrs.ExpressionText ?? inner.text).trim();
    const lit = stringLiteral(text, false);
    return lit !== undefined ? { literal: lit } : { expr: text };
  }
  if (name === 'Literal') return inner.attrs.Value !== undefined ? { literal: inner.attrs.Value } : undefined;
  if (content(inner).length) return elementValue(inner, csharp);
  const text = inner.text.trim();
  return text ? attrValue(text, csharp) : undefined;
}

/** An activity argument: the attribute, else the `<Activity.Name>` property element. */
function argOf(el: XmlNode, key: string, csharp = false): Val {
  if (el.attrs[key] !== undefined) return attrValue(el.attrs[key], csharp);
  const prop = el.children.find((c) => isProperty(c) && propertyName(c) === key && local(c.name).split('.').length === 2);
  return prop ? elementValue(prop, csharp) : undefined;
}
const literalOf = (el: XmlNode, key: string, csharp = false): string | undefined => { const v = argOf(el, key, csharp); return v && 'literal' in v && v.literal !== '' ? v.literal : undefined; };
const textOf = (v: Val): string => (v === undefined ? '' : 'literal' in v ? v.literal : v.expr);
/**
 * The properties an activity element sets: its attributes without a namespace prefix (view state and x: attributes have
 * one), and its own property elements (`<ui:AddQueueItem.ItemInformation>`), at most 20, each name cut to 60 characters.
 */
function propertiesOf(el: XmlNode): string[] {
  const owner = local(el.name);
  const names = Object.keys(el.attrs).filter((k) => !k.includes(':') && k !== 'xmlns');
  for (const c of el.children) {
    if (!isProperty(c)) continue;
    const parts = local(c.name).split('.');
    if (parts.length === 2 && parts[0] === owner) names.push(parts[1]);
  }
  return [...new Set(names.map((n) => n.slice(0, 60)))].slice(0, 20);
}

/** A value XAML leaves unset: empty, or {x:Null}. */
const unset = (v: string): boolean => v.trim() === '' || v.trim() === '{x:Null}';
/** Whether an element or anything under it holds a value: text, or an attribute without a namespace prefix (x:TypeArguments is one). */
function holdsValue(n: XmlNode): boolean {
  if (!unset(n.text)) return true;
  if (Object.entries(n.attrs).some(([k, v]) => !k.includes(':') && k !== 'xmlns' && !unset(v))) return true;
  return n.children.some(holdsValue);
}
const MAX_PAGES = /^\s*max\s*_?pages\s*$/i;
/**
 * Whether an Extract Table Data reads more than one page: a property named for the next page (Next button, next link,
 * its selector) that is set, or Max Pages as the extraction limit. Read over the whole activity, so a next-page target
 * in any of its property elements counts; when in doubt it pages, and the activity is not imported.
 */
function extractPages(el: XmlNode): boolean {
  const walk = (n: XmlNode): boolean => {
    for (const [k, v] of Object.entries(n.attrs)) {
      if (!k.includes(':') && /next/i.test(k) && !unset(v)) return true;
      if (MAX_PAGES.test(v)) return true;
    }
    if (MAX_PAGES.test(n.text)) return true;
    if (isProperty(n) && /next/i.test(propertyName(n)) && holdsValue(n)) return true;
    return n.children.some(walk);
  };
  return walk(el);
}
/**
 * Whether an ExtractMetadata text names a column the engine's credential rules (hidesValue) take for one. Only the
 * names are matched, and only for this answer: no name or sample value goes into the step or the note. A text longer
 * than METADATA_SCAN_CHARS is not read and the answer is yes: the sentence holds whatever the columns are, and when in
 * doubt the note says more, not less.
 */
function credentialColumns(metadata: string): boolean {
  if (metadata.length > METADATA_SCAN_CHARS) return true;
  for (const m of metadata.matchAll(METADATA_NAME)) if (hidesValue([m[2]])) return true;
  return false;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * A one-time code activity (a TOTP package's Generate TOTP, Get OTP, Generate One-Time Password), by the
 * words of its name. It is never a step: the sign-in types a fresh code from the Site Login's authenticator secret, or
 * from the One-Time Code Workflow when one is set.
 */
const TOTP_ACTIVITY = /(^|[a-z])(Totp|TOTP|Otp|OTP|OneTimePassword)([A-Z]|$)/;
/** A TOTP activity's inputs (its secret), never its output. */
const TOTP_INPUT = /secret|key|seed/i;
const VERBS = ['extract structured data', 'extract table data', 'extract data', 'type secure text', 'type into', 'select item', 'check/uncheck', 'double click', 'click', 'check', 'uncheck', 'get text', 'hover'];
const QUOTES: Record<string, string> = { "'": "'", '"': '"', '‘': '’', '“': '”' };

/** The label an intent shows for a UiPath DisplayName: the default verb and quotes removed (`Click 'Log On'` → `Log On`, classic `'BUTTON  Find'` → `Find`). */
function intentLabel(displayName: string): string {
  let s = displayName.slice(0, 400).trim();
  const lower = s.toLowerCase();
  const verb = VERBS.find((v) => lower.startsWith(v) && (s.length === v.length || s[v.length] === ' '));
  if (verb) s = s.slice(verb.length).trim();
  const close = QUOTES[s[0] ?? ''];
  if (close && s.length >= 2 && s.endsWith(close)) s = s.slice(1, -1);
  // Classic display names start with the element's tag and two spaces.
  let k = 0;
  while (k < s.length && k < 12 && ((s.charCodeAt(k) >= 65 && s.charCodeAt(k) <= 90) || (k > 0 && s.charCodeAt(k) >= 48 && s.charCodeAt(k) <= 57))) k++;
  if (k > 0 && s.startsWith('  ', k)) s = s.slice(k).trim();
  return cleanLabel(s);
}

/** The display name of an activity, cleaned; its local name when it has none. */
const displayOf = (el: XmlNode): string => cleanLabel((el.attrs.DisplayName ?? '').slice(0, 1_000)) || local(el.name);

/** Duration `hh:mm:ss(.fff)` (or `d.hh:mm:ss`) in seconds; undefined for anything else. */
function seconds(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const m = /^(?:(\d{1,4})\.)?(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?$/.exec(v.trim());
  if (!m) return undefined;
  const total = Number(m[1] ?? 0) * 86_400 + Number(m[2]) * 3_600 + Number(m[3]) * 60 + Number(m[4]) + (m[5] ? Number(`0.${m[5]}`) : 0);
  return Number.isFinite(total) ? total : undefined;
}

const isHttpUrl = (u: string): boolean => {
  if (!URL.canParse(u)) return false;
  const p = new URL(u).protocol;
  return p === 'http:' || p === 'https:';
};

class Aborted extends Error {}

/**
 * Reads a UiPath project zip or a single .xaml into browser sequences (neutral events, one draft each) and the flow
 * around them, adding what it cannot translate to `report`. Follows InvokeWorkflowFile up to MAX_INVOKE_DEPTH levels and
 * refuses cycles; every problem, a malformed workflow included, is a report item. Never throws.
 */
export function uipathImport(data: Buffer | Uint8Array | string, opts: ImportOptions, report: ImportReport): { sequences: UiPathSequence[]; flow: UiPathFlow } {
  const { sequences, flow } = walkUiPath(data, opts, report);
  return { sequences, flow };
}

/** uipathImport with the desktop sequences and the literal secrets desktop steps would have typed. Never throws. */
function walkUiPath(data: Buffer | Uint8Array | string, opts: ImportOptions, report: ImportReport): WalkResult {
  const empty = (): WalkResult => ({ sequences: [], desktop: [], typedSecrets: [], flow: { name: cleanLabel(opts.name), nodes: [] } });
  try {
    const project = loadProject(data, report);
    if (!project) return empty();
    return new Walker(project, opts, report).run();
  } catch (e) {
    if (!(e instanceof Aborted)) report.items.push({ at: '', kind: 'error', what: WHAT, reason: 'the project could not be read: nothing was imported' });
    return empty();
  }
}

/**
 * The import result for a UiPath project: one draft per browser sequence (through stripSecrets and buildDraft, named
 * `<name>-<n>`), the flow, and the report. Never throws.
 */
export function importUiPath(data: Buffer | Uint8Array | string, opts: ImportOptions, report: ImportReport): ImportResult {
  const { sequences, desktop, typedSecrets: desktopSecrets, flow, startValues, secretNames, secretDefaults } = walkUiPath(data, opts, report);
  /** Every value the import removed as a secret (typed into a password field, or a secret's default), whatever its length. */
  const removed = new Set<string>([...desktopSecrets, ...(secretDefaults ?? [])].flatMap((v) => [v, v.trim()]));
  const drafts: Draft[] = [];
  const typedSecrets: string[] = desktopSecrets.filter((v) => v.trim().length >= MIN_SECRET_LENGTH);
  const missing = new Set<number>();
  if (sequences.length) {
    // The explicit download's sequence gets the Expected File; failing that, the last with an export-like click,
    // then the last with any click. Only one draft downloads.
    const clicks = (s: { events: ImportEvent[] }) => s.events.filter((e): e is Extract<ImportEvent, { kind: 'click' }> => e.kind === 'click');
    const lastIndex = (pred: (s: { events: ImportEvent[] }) => boolean) => sequences.reduce((acc, s, i) => (pred(s) ? i : acc), -1);
    let dl = lastIndex((s) => clicks(s).some((c) => c.download));
    if (dl < 0) dl = lastIndex((s) => clicks(s).some((c) => EXPORT_NAME.test([c.label, ...c.target.map(nameOfCandidate)].join(' '))));
    if (dl < 0) dl = lastIndex((s) => clicks(s).length > 0);

    // One stripSecrets pass over every sequence, so a value typed into a credential field in one is a secret in all.
    // A boundary goto between sequences also ends any sign-in grouping, as a page change does.
    const all: ImportEvent[] = [];
    sequences.forEach((s, i) => {
      if (i > 0) all.push({ at: '', kind: 'goto', url: BOUNDARY });
      append(all, s.events);
    });
    const before = report.items.length;
    const stripped = stripSecrets(all, opts, report);
    const secretAt = new Set(report.items.slice(before).filter((i) => i.kind === 'secret').map((i) => i.at));
    for (const e of all) {
      if ((e.kind !== 'fill' && e.kind !== 'select') || !secretAt.has(e.at)) continue;
      for (const v of [e.value].flat()) {
        if (v.trim()) { removed.add(v); removed.add(v.trim()); }
        if (v.trim().length >= MIN_SECRET_LENGTH) typedSecrets.push(v);
      }
    }
    const parts: ImportEvent[][] = [[]];
    for (const e of stripped) {
      if (e.kind === 'goto' && e.url === BOUNDARY) parts.push([]);
      else parts[parts.length - 1].push(e);
    }
    // A later part of a card runs in its own browser: it gets a copy of the card's sign-in (locators only) after its
    // goto, so a split never loses the session. What the earlier part typed or opened is not replayed.
    const signInOf = new Map<number, ImportEvent>();
    parts.forEach((events, i) => {
      const card = sequences[i]?.card;
      if (card === undefined) return;
      const own = events.find((e) => e.kind === 'signIn');
      if (own) {
        if (!signInOf.has(card)) signInOf.set(card, own);
      } else if (sequences[i].continued && signInOf.has(card)) {
        const copy = structuredClone(signInOf.get(card)!);
        const where = events[0]?.kind === 'goto' ? 1 : 0;
        const at = events[0]?.at ?? copy.at;
        events.splice(where, 0, { ...copy, at });
        report.items.push({ at, kind: 'converted', what: 'Sign in', reason: 'this part runs in its own browser, so it signs in again with the first part\'s sign-in fields; fields typed and pages opened in the earlier part are not replayed: add them to this part if it needs them' });
      }
    });
    parts.forEach((events, i) => {
      const kept = events.filter((e) => {
        const reason = unresolvedReason(e);
        if (reason !== undefined) report.items.push({ at: e.at, kind: 'untranslated', what: describeEvent(e), reason });
        return reason === undefined;
      });
      const seqOpts: ImportOptions = { ...opts, download: i === dl ? opts.download : undefined, idPattern: i === 0 ? opts.idPattern : undefined, startUrl: i === 0 ? opts.startUrl : undefined };
      const number = sequences[i]?.number ?? i + 1;
      const draft = buildDraft(kept, seqOpts, report, `${opts.name}-${number}`);
      if (draft) drafts.push(draft);
      else missing.add(number);
    });
  } else if (desktop.length) {
    // Desktop drafts only: the report says so where the browser branch would say there are no browser steps.
  } else if (flow.nodes.length) {
    report.items.push({ at: '', kind: 'untranslated', what: 'Browser steps', reason: 'the project has no browser activities, so there are no steps to adopt: only the workflow around them' });
  } else if (!report.items.some((i) => i.kind === 'error')) {
    report.items.push({ at: '', kind: 'error', what: WHAT, reason: IMPORT_EMPTY });
  }

  // Defence in depth for the desktop drafts: none names a Site Login secret or a value typed into a credential field.
  const namesSignInValue = signInValueCheck(opts, typedSecrets);
  const desktopDrafts: DesktopDraft[] = [];
  for (const seq of desktop) {
    const draft = buildDesktopDraft(seq, report);
    if (draft && namesSignInValue(draft)) {
      report.steps -= draft.script.steps.length;
      report.items.push({ at: '', kind: 'error', what: seq.name, reason: DRAFT_NAMES_SIGN_IN_VALUE });
      missing.add(seq.number);
      continue;
    }
    if (draft) desktopDrafts.push(draft);
    else missing.add(seq.number);
  }

  // A sequence that built no draft is shown in the flow as untranslated, so the workflow never names a missing draft.
  const mark = (nodes: FlowNode[]): FlowNode[] => nodes.map((n) => {
    if (n.kind === 'browser' && missing.has(n.sequence)) return { kind: 'untranslated', activity: 'Browser steps', displayName: n.displayName, note: 'no step could be built from these browser activities: see the report' };
    if (n.kind === 'desktop' && missing.has(n.sequence)) return { kind: 'untranslated', activity: 'Desktop steps', displayName: n.displayName, note: 'no step could be built from these desktop activities: see the report' };
    if (n.kind === 'if') return { ...n, then: mark(n.then), else: mark(n.else) };
    if (n.kind === 'forEach') return { ...n, body: mark(n.body) };
    return n;
  });

  // Defence in depth: nothing the flow or the report carries names a Site Login secret or a value typed into a credential field.
  const sl = opts.hasSiteLogin ? opts.secrets : undefined;
  const slValues = [sl?.username, sl?.password, sl?.totpSecret].filter((s): s is string => typeof s === 'string' && s.length > 0);
  // A secret's default is masked too: it never reaches the flow or the report.
  const masker = createMasker([...slValues.filter((s) => s.length >= MIN_SECRET_LENGTH), ...typedSecrets, ...(secretDefaults ?? []).filter((v) => v.trim().length >= MIN_SECRET_LENGTH)]);
  const short = slValues.filter((s) => s.length < MIN_SECRET_LENGTH).map((s) => s.trim().toLowerCase());
  const secretMask = (t: string) => (short.includes(t.trim().toLowerCase()) ? '[secret]' : masker.mask(t));
  /** A value of the Site Login, or one the import removed as a secret (typed into a password field, a secret's default). */
  const isSecretValue = (value: string) => value.trim() !== '' && (removed.has(value) || removed.has(value.trim()) || short.includes(value.trim().toLowerCase()) || masker.containsSecret(value));
  // The project's argument and variable defaults become the desktop drafts' start values, under a recording's rules: never
  // for a secret variable, a name that reads like a secret, or a value of the Site Login or of a password field.
  // Names are compared without regard to case (UiPath's VB names do not depend on it), and secrets are those known when
  // the walk ended.
  const secretLower = new Set(secretNames ?? []);
  for (const d of desktopDrafts) {
    const start: Record<string, string> = {};
    const secret = new Set([...secretLower, ...d.secretVariables.map((v) => v.toLowerCase())]);
    for (const v of d.variables) {
      const value = startValues?.get(v);
      // A value longer than a form field would hold is no start value: the person fills it in.
      if (typeof value !== 'string' || value.length > MAX_START_VALUE || secret.has(v.toLowerCase())) continue;
      if (SECRET_LIKE_NAME.test(v)) {
        report.items.push({ at: '', kind: 'secret', what: v, reason: `${v} reads like a secret, so its value in the project is not a start value: supply it in Run steps from a secret source` });
      } else if (isSecretValue(value)) {
        report.items.push({ at: '', kind: 'secret', what: v, reason: `${v}'s value in the project is a value of the RPA Site Login or one the import removed as a secret, so it is not a start value: supply it in Run steps from a secret source` });
      } else start[v] = value;
    }
    if (Object.keys(start).length) d.startValues = start;
  }
  // A queue item's payload value, under the same rules: a value of the Site Login or one the import removed as a secret
  // is never copied, whatever its name; the name stays, for the person to map.
  const scrubPayloads = (nodes: FlowNode[]) => nodes.forEach((n) => {
    if (n.kind === 'if') { scrubPayloads(n.then); scrubPayloads(n.else); }
    if (n.kind === 'forEach') scrubPayloads(n.body);
    if (n.kind !== 'queue' || !n.payload) return;
    const left: string[] = [];
    n.payload = n.payload.map((f) => {
      if (f.literal === undefined || !isSecretValue(f.literal)) return f;
      left.push(f.name);
      report.items.push({ at: '', kind: 'secret', what: f.name, reason: `${f.name}'s value in ${n.displayName} is a value of the RPA Site Login or one the import removed as a secret, so it was not copied into the payload: a queue item is no place for a secret` });
      return { name: f.name };
    });
    if (left.length) n.note = [n.note, `The value of ${left.join(', ')} was not copied: it is a secret the project types elsewhere, and a queue item is no place for one`].filter(Boolean).join('. ');
  });
  scrubPayloads(flow.nodes);
  // A credential asset's name appears only as its slot (the credential node's `asset`), never in a name or the report.
  const assets = new Set<string>();
  const collect = (nodes: FlowNode[]) => nodes.forEach((n) => {
    if (n.kind === 'credential' && n.asset.length >= MIN_SECRET_LENGTH) assets.add(n.asset);
    if (n.kind === 'if') { collect(n.then); collect(n.else); }
    if (n.kind === 'forEach') collect(n.body);
  });
  collect(flow.nodes);
  const assetMask = (t: string) => { let out = t; for (const a of assets) out = replaceIgnoringCase(out, a, 'the credential'); return out; };
  const mask = (t: string) => assetMask(secretMask(t));
  capReport(report);
  for (const item of report.items) { item.at = mask(item.at); item.what = mask(item.what); item.reason = mask(item.reason); }
  const finalFlow = maskStrings<UiPathFlow>({ name: flow.name, nodes: mark(flow.nodes) }, mask, (key, v) => (key === 'asset' ? secretMask(v) : undefined));
  return { drafts, ...(desktopDrafts.length ? { desktopDrafts } : {}), report, ...(finalFlow.nodes.length ? { flow: finalFlow } : {}) };
}

/**
 * Cuts the report to MAX_REPORT_ITEMS items plus one summary item saying how many more there are. Errors, secrets and
 * project-wide items (no location) are kept first, then the rest in order; the kept items keep their order.
 */
function capReport(report: ImportReport): void {
  const items = report.items;
  if (items.length <= MAX_REPORT_ITEMS) return;
  const first = (i: ImportItem) => i.kind === 'error' || i.kind === 'secret' || i.at === '';
  let firstRoom = Math.min(MAX_REPORT_ITEMS, items.reduce((n, i) => n + (first(i) ? 1 : 0), 0));
  let restRoom = MAX_REPORT_ITEMS - firstRoom;
  const kept: ImportItem[] = [];
  for (const i of items) {
    if (first(i) ? firstRoom-- > 0 : restRoom-- > 0) kept.push(i);
  }
  const more = (items.length - kept.length).toLocaleString('en-US');
  kept.push({
    at: '', kind: 'untranslated', what: `…and ${more} more not translated`,
    reason: `the report lists ${MAX_REPORT_ITEMS} items (errors first): ${more} more activities were not translated, dropped or converted; see the UiPath project for them`,
  });
  report.items = kept;
}

/** Every string in a JSON value through `mask`; `byKey` may mask a property's string its own way (undefined: the default). */
function maskStrings<T>(value: T, mask: (s: string) => string, byKey?: (key: string, v: string) => string | undefined): T {
  if (typeof value === 'string') return mask(value) as T;
  if (Array.isArray(value)) return value.map((v) => maskStrings(v, mask, byKey)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === 'string' && byKey?.(k, v) !== undefined ? byKey(k, v) : maskStrings(v, mask, byKey)])) as T;
  }
  return value;
}

/** `text` with every case-insensitive occurrence of `needle` replaced. One scan. */
function replaceIgnoringCase(text: string, needle: string, by: string): string {
  const lower = text.toLowerCase();
  const n = needle.toLowerCase();
  if (lower.length !== text.length || n.length !== needle.length) return text.replaceAll(needle, by);
  let out = '';
  let from = 0;
  for (let at = lower.indexOf(n); at >= 0; at = lower.indexOf(n, from)) {
    out += text.slice(from, at) + by;
    from = at + n.length;
  }
  return out + text.slice(from);
}

const EXPORT_NAME = /export|download|csv|xlsx|spreadsheet/i;
const nameOfCandidate = (c: Candidate): string => ('role' in c ? c.name ?? '' : 'label' in c ? c.label : 'text' in c ? c.text : '');

/**
 * Marks a fill or select whose typed text is an expression the import does not map (its value is ''): the hint carries
 * the report reason through stripSecrets, which keeps hints, and the event is dropped after it. Hints never reach steps.
 */
const UNRESOLVED = '\u0000uipath-unresolved\u0000';
const unresolvedReason = (e: ImportEvent): string | undefined =>
  (e.kind === 'fill' || e.kind === 'select') && e.value === '' ? e.hints.find((h) => h.startsWith(UNRESOLVED))?.slice(UNRESOLVED.length) : undefined;
/** Appends without spreading, so a list of any length is safe. */
function append<T>(out: T[], items: readonly T[]): T[] {
  for (const it of items) out.push(it);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The project

function loadProject(data: Buffer | Uint8Array | string, report: ImportReport): Project | undefined {
  const fail = (reason: string, at = ''): undefined => { report.items.push({ at, kind: 'error', what: WHAT, reason }); return undefined; };
  if (typeof data !== 'string' && !(data instanceof Uint8Array)) return fail('the project must be a .zip of the project folder or a .xaml file');
  const size = typeof data === 'string' ? (data.length > MAX_UIPATH_BYTES ? Infinity : Buffer.byteLength(data, 'utf8')) : data.byteLength;
  if (size > MAX_UIPATH_BYTES) return fail('the file is larger than 20 MiB, so it was not read');
  const bytes = typeof data === 'string' ? undefined : Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

  if (bytes && bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) return loadZip(bytes, report, fail);
  if (bytes && bytes.length > UIPATH_ZIP_CAPS.perEntry) return fail(`the workflow is larger than ${UIPATH_ZIP_CAPS.perEntry / 1024 / 1024} MiB, so it was not read`);
  if (typeof data === 'string' && data.length > UIPATH_ZIP_CAPS.perEntry) return fail(`the workflow is larger than ${UIPATH_ZIP_CAPS.perEntry / 1024 / 1024} MiB, so it was not read`);
  const text = typeof data === 'string' ? data : new TextDecoder('utf-8').decode(bytes);
  if (!text.trim()) return fail('the file is empty: import a .zip of the project folder or a .xaml file');
  return { files: new Map([['main.xaml', { path: 'Main.xaml', text }]]), main: 'main.xaml', objects: new Map(), single: true, csharp: false, budget: { left: MAX_PROJECT_ELEMENTS } };
}

function loadZip(bytes: Buffer, report: ImportReport, fail: (reason: string, at?: string) => undefined): Project | undefined {
  const accept = (name: string): boolean => {
    if (name.startsWith('__MACOSX/') || name.endsWith('/')) return false;
    const lower = name.toLowerCase();
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    return base === 'project.json' || (lower.endsWith('.xaml') && !lower.includes('/.local/') && !lower.startsWith('.local/'))
      || (base === '.content' && (lower.startsWith('.objects/') || lower.includes('/.objects/')));
  };
  const entries = readZipEntries(bytes, accept, UIPATH_ZIP_CAPS);
  if ('error' in entries) {
    return fail(entries.error === 'too-large' ? `the project archive is too large: ${entries.detail}` : `the project archive cannot be read: ${entries.detail}`);
  }
  const names = [...entries.keys()];
  // The project folder: where the shallowest project.json is; without one, a single top folder all workflows share.
  const projectJson = names.filter((n) => n.toLowerCase().endsWith('project.json') && (n.length === 12 || n[n.length - 13] === '/')).sort((a, b) => a.split('/').length - b.split('/').length)[0];
  let root = '';
  if (projectJson) root = projectJson.slice(0, projectJson.length - 'project.json'.length);
  else {
    const tops = new Set(names.map((n) => (n.includes('/') ? n.slice(0, n.indexOf('/') + 1) : '')));
    if (tops.size === 1) root = [...tops][0];
  }
  const files = new Map<string, { path: string; text: string }>();
  const contents: { path: string; text: string }[] = [];
  const decoder = new TextDecoder('utf-8');
  for (const [name, buf] of entries) {
    if (!name.startsWith(root)) continue;
    const path = name.slice(root.length);
    const lower = path.toLowerCase();
    if (lower.endsWith('.xaml')) files.set(normPath(path), { path, text: decoder.decode(buf) });
    else if (lower.endsWith('/.content') && (lower.startsWith('.objects/'))) contents.push({ path, text: decoder.decode(buf) });
  }
  let name: string | undefined;
  let main: string | undefined;
  let csharp = false;
  if (projectJson) {
    let json: unknown;
    try { json = JSON.parse(decoder.decode(entries.get(projectJson)!).replace(/^﻿/, '')); } catch { /* reported below */ }
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const j = json as Json;
      if (typeof j.name === 'string') name = j.name;
      csharp = typeof j.expressionLanguage === 'string' && j.expressionLanguage.toLowerCase() === 'csharp';
      main = typeof j.main === 'string' && j.main ? j.main : 'Main.xaml';
    } else {
      report.items.push({ at: 'project.json', kind: 'untranslated', what: 'project.json', reason: 'project.json is not valid JSON: the import starts at Main.xaml' });
      main = 'Main.xaml';
    }
  }
  if (files.size === 0) return fail('the archive has no UiPath workflow (.xaml): zip the project folder');
  if (!main) {
    if (files.has('main.xaml')) main = 'Main.xaml';
    else if (files.size === 1) main = [...files.values()][0].path;
    else return fail('the archive has no project.json and no Main.xaml, so the import does not know where the bot starts');
  }
  if (!files.has(normPath(main))) return fail(`the main workflow ${main.slice(0, 200)} is not in the project`, 'project.json');
  const budget = { left: MAX_PROJECT_ELEMENTS };
  return { name, files, main: normPath(main), objects: indexObjects(contents, report, budget), single: false, csharp, budget };
}

/** The Object Repository: each element's `.content` by its Reference, and by its folder name (the element id). */
function indexObjects(contents: { path: string; text: string }[], report: ImportReport, budget: { left: number }): Map<string, RepoTarget> {
  const out = new Map<string, RepoTarget>();
  for (const { path, text } of contents) {
    const parsed = parseCounted(text, budget);
    if ('error' in parsed) {
      if (parsed.over) report.items.push({ at: path, kind: 'error', what: WHAT, reason: OVER_BUDGET(path) });
      else report.items.push({ at: path, kind: 'untranslated', what: 'Object Repository', reason: `an Object Repository element cannot be read (${parsed.error})` });
      continue;
    }
    const doc = parsed.root;
    let reference = doc.attrs.Reference;
    let found: RepoTarget | undefined;
    const stack: XmlNode[] = [doc];
    while (stack.length && !found) {
      const el = stack.pop()!;
      if (!reference && el.attrs.Reference) reference = el.attrs.Reference;
      const sel = el.attrs.FullSelectorArgument ?? el.attrs.Selector;
      if (sel !== undefined && !sel.startsWith('[') && !sel.startsWith('{')) found = { selector: sel, elementType: el.attrs.ElementType };
      for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]);
    }
    if (!found) continue;
    const parts = path.split('/');
    const folder = parts[parts.length - 2];
    if (reference) out.set(reference, found);
    if (folder && !out.has(`#${folder}`)) out.set(`#${folder}`, found);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The walk

const BODY_PROPS = new Set(['Body', 'ActivityBody', 'Action', 'Handler']);
const DROPPED: Record<string, string> = {
  LogMessage: 'logging is not a step: the run\'s own record and n8n\'s executions show what happened',
  WriteLine: 'logging is not a step: the run\'s own record and n8n\'s executions show what happened',
  Comment: 'a comment is not a step',
  CommentOut: 'the activities inside are commented out, so they were not imported',
  Assign: 'an assignment computes a value inside the bot: n8n expressions do that',
  MultipleAssign: 'an assignment computes a value inside the bot: n8n expressions do that',
  SetTransactionProgress: 'RPA Control keeps no progress text for a queue item: its state and attempts show in RPA Control',
};
/** DROPPED activities that are housekeeping (logging, comments): the bot does nothing on the site without them. An assignment may feed a later step, so it is not one. */
const HOUSEKEEPING = new Set(['LogMessage', 'WriteLine', 'Comment', 'CommentOut', 'SetTransactionProgress']);
/**
 * The queue activities that have no work queue operation of the same meaning, each with why and what to do instead.
 * The rest map to one (queueActivity).
 */
const QUEUE_REFUSED: Record<string, string> = {
  AddTransactionItem: 'it adds an item and starts working it in one call, which RPA Control has no call for: add the item with Add Queue Items, then claim it with the RPA Queue Trigger or Get Next Queue Item',
  GetQueueItems: 'it lists a queue\'s items for a report, which the RPA node does not do: see the items in RPA Control',
  DeleteQueueItems: 'it deletes queue items, which only an RPA Control admin does, never a workflow',
  WaitQueueItem: 'it waits for the next item: start the workflow with the RPA Queue Trigger instead, which starts one execution per item',
};
/** The queue activities that become a work queue operation, and which. Get Transaction Item is saved as GetQueueItem. */
const QUEUE_OPERATION: Record<string, QueueFlowNode['operation']> = {
  AddQueueItem: 'add', BulkAddQueueItems: 'add', GetQueueItem: 'getNext', GetTransactionItem: 'getNext', SetTransactionStatus: 'complete', PostponeTransactionItem: 'defer',
};
/**
 * The properties queueActivity reads, by activity, as they appear in exported XAML (DisplayName and TransactionItem,
 * the item a claim gives, are read on each). Any other property an activity carries is reported as not imported.
 */
const QUEUE_READS: Record<string, string[]> = {
  AddQueueItem: ['QueueType', 'QueueName', 'Reference', 'Priority', 'DeferDate', 'DueDate', 'ItemInformation'],
  BulkAddQueueItems: ['QueueType', 'QueueName', 'QueueItemsDataTable', 'CommitType'],
  GetQueueItem: ['QueueType', 'QueueName'],
  GetTransactionItem: ['QueueType', 'QueueName'],
  SetTransactionStatus: ['Status', 'ErrorType', 'Reason'],
  PostponeTransactionItem: ['DeferDate', 'DueDate'],
};
/**
 * Properties these activities are known to carry that the RPA node has no setting for and that never say the kind of
 * failure. Set Transaction Status with no ErrorType and a property outside this list and QUEUE_READS cannot be read
 * for certain: it goes to review.
 */
const QUEUE_KNOWN_UNREAD = new Set(['FolderPath', 'TimeoutMS', 'ContinueOnError', 'Reference', 'FilterStrategy', 'Result', 'Analytics', 'Output', 'Details', 'Progress']);
/** The RPA node's operation each queue activity becomes, by its name in the node. */
const QUEUE_OPERATION_LABEL: Record<QueueFlowNode['operation'], string> = { add: 'Add Queue Items', getNext: 'Get Next Queue Item', complete: 'Complete Queue Item', defer: 'Defer Queue Item' };
/** A queue item's priority: UiPath's three levels on RPA Control's 0 to 100. */
const QUEUE_PRIORITY: Record<string, number> = { high: 100, normal: 50, low: 0 };
/** The most item information names a payload takes from one activity. */
const MAX_PAYLOAD_NAMES = 50;
const TAG_OF_TYPE: Record<string, string> = { button: 'BUTTON', inputbox: 'INPUT', input: 'INPUT', text: '', dropdown: 'SELECT', combobox: 'SELECT', listbox: 'SELECT', checkbox: 'INPUT', radiobutton: 'INPUT', link: 'A', hyperlink: 'A' };
/** Properties that hold activities a block runs, for countIn. */
const NESTED_PROPS = new Set([...BODY_PROPS, 'Then', 'Else', 'Try', 'Finally', 'Catches', 'Default', 'IfExists', 'IfNotExists', 'Entry', 'Exit', 'Transitions', 'Trigger', 'To', 'StartNode', 'Next', 'True', 'False', 'InitialState', 'Condition']);
/** Elements that only hold activities: countIn counts what is inside them, not them. */
const STRUCTURE = new Set(['Sequence', 'ActivityAction', 'ActivityFunc', 'Catch', 'FlowStep', 'Transition']);
/** Browser events a condition may gate (an Enter is a sign-in's submit or no step at all). */
const GATED_EVENTS: ReadonlySet<ImportEvent['kind']> = new Set(['goto', 'click', 'hover', 'fill', 'select', 'check', 'waitFor', 'press']);
/** Send Hotkey and Keyboard Shortcuts, classic and modern: key chords. */
const HOTKEYS = new Set(['SendHotkey', 'NSendHotkey', 'KeyboardShortcuts', 'NKeyboardShortcuts']);
/** A Keyboard Shortcuts value presses at most this many chords. */
const MAX_SHORTCUT_CHORDS = 20;
/** Check App State attributes that may say it waits for something else than its element to appear (names unverified). */
const CHECK_MODES = ['Mode', 'CheckType', 'WaitFor'];
const EACH_STEP_CHECKS = 'Each step checks again just before it runs, so a step that makes the element show or go away changes which of the later steps run';
const CHECK_THE_ORDER = 'Check the order, and remove the steps the run should not do or make the choice in n8n';
const READ_RANGE = new Set(['ReadRange', 'ExcelReadRange', 'ReadRangeX']);
const WRITE_RANGE = new Set(['WriteRange', 'ExcelWriteRange', 'WriteRangeX']);
const EXCEL_SCOPE = new Set(['ExcelApplicationScope', 'ExcelProcessScopeX', 'ExcelApplicationCard']);

/** The element a block's condition looks at, as the steps' `when` can name it; `name` is what it shows as, for the report. */
type ElementCond = { surface: 'browser'; candidates: Candidate[]; name: string } | { surface: 'desktop'; target: UiaTarget; name: string };

const activities = (n: number): string => (n === 1 ? '1 activity' : `${n} activities`);
const were = (n: number): string => (n === 1 ? 'was' : 'were');

/** The element an Element Exists or Check App State display name names (`Check App State 'Popup'` → `Popup`). */
function elementLabel(displayName: string): string {
  let s = displayName.slice(0, 400).trim().replace(/^(element exists|check app state)\s*/i, '');
  const close = QUOTES[s[0] ?? ''];
  if (close && s.length >= 2 && s.endsWith(close)) s = s.slice(1, -1);
  return cleanLabel(s);
}

/** What a desktop target shows as: its last condition's name, else its automation id. */
const targetName = (t: UiaTarget): string => cleanLabel(t.path[t.path.length - 1]?.name ?? t.path[t.path.length - 1]?.automationId ?? '');

/**
 * Which steps run when, in words: `the steps from its 1 activity under Then run only when X shows, and those from its 2
 * activities under Else only when it does not`. Branches without activities are left out.
 */
function conditionText(label: string, branches: { name: string; n: number; shows: boolean }[]): string {
  const said = branches.filter((b) => b.n > 0).map((b, i) => (i === 0
    ? `the steps from its ${activities(b.n)} under ${b.name} run only when ${label} ${b.shows ? 'shows' : 'does not show'}`
    : `those from its ${activities(b.n)} under ${b.name} only when it ${b.shows ? 'does' : 'does not'}`));
  return said.length ? said.join(', and ') : 'it holds no activities';
}

/**
 * A sentence for a block whose browser activities type a password: the import makes them one sign-in step, which has no
 * condition. '' otherwise.
 */
function signsIn(items: Item[]): string {
  const typed = items.some((i) => i.t === 'event' && i.event.kind === 'fill' && (i.event.secure || CREDENTIAL_FIELD.test(i.event.hints.join(' '))));
  return typed ? '. A sign-in among them becomes the sign-in step, which runs every time: every run starts in a new browser, signed out' : '';
}

/** The UI steps walked items give, in words (no typed value), for a state's report item. */
function uiNames(items: Item[]): string[] {
  const out: string[] = [];
  for (const i of items) {
    if (i.t === 'event') out.push(describeEvent(i.event.kind === 'select' ? { ...i.event, value: '' } : i.event));
    else if (i.t === 'desktop') {
      const e = i.event;
      const name = cleanLabel(e.label) || ('target' in e && e.target ? targetName(e.target) : '') || 'the element';
      if (e.kind === 'click') out.push(`${e.double ? 'Double-click' : 'Click'} ${name}`);
      else if (e.kind === 'fill') out.push(`Type into ${name}`);
      else if (e.kind === 'select') out.push(`Choose an option in ${name}`);
      else if (e.kind === 'check') out.push(`${e.checked ? 'Check' : 'Uncheck'} ${name}`);
      else if (e.kind === 'key') out.push(`Press ${e.chord}`);
      else if (e.kind === 'read') out.push(`Read ${name}`);
      else if (e.kind === 'readTable') out.push(`Read every row of ${name}`);
    } else if (i.t === 'if') append(out, [...uiNames(i.then), ...uiNames(i.else)]);
    else if (i.t === 'forEach') append(out, uiNames(i.body));
  }
  return out;
}

/**
 * A browser sequence: its events, and the card it belongs to; `continued` when an earlier sequence used the same card.
 * `number`: its place among all sequences, browser and desktop (the draft is `<name>-<number>`).
 */
export interface UiPathSequence { name: string; number: number; events: ImportEvent[]; card?: number; continued?: boolean }
/** What the walk returns: browser sequences, desktop sequences, literal secrets typed in desktop steps (never imported), and the flow. */
export interface WalkResult {
  sequences: UiPathSequence[]; desktop: DesktopSequence[]; typedSecrets: string[]; flow: UiPathFlow;
  /** Desktop run variables and the literal value the project starts them with (null: not one literal). */
  startValues?: Map<string, string | null>;
  /** Every name found secret by the end of the walk, lower case (VB names do not depend on case). */
  secretNames?: string[];
  /** The literal defaults of those secret names, in any file: values the import treats as removed secrets. */
  secretDefaults?: string[];
}

/**
 * A run variable whose name reads like a secret never gets a start value: it stays for the person to supply, from a
 * secret source for a secret.
 */
/** The longest project value that becomes a start value. */
const MAX_START_VALUE = 1000;
export const SECRET_LIKE_NAME = /pass|pwd|secret|token|(^|_)(pin|otp|totp)/i;

/**
 * The literal values a workflow file starts its arguments and variables with, by lower-case name (null: not one literal):
 * each `x:Members` In or InOut argument's default (the root's `<prefix>:<Class>.<name>` attribute or property element),
 * unless `bound` (what an invoke passes) has the name, and each `<Variable Default="…">` that is not a SecureString.
 */
function fileValues(root: XmlNode, csharp: boolean, bound?: Map<string, string | null>): Map<string, string | null> {
  const values = new Map<string, string | null>();
  const set = (name: string, v: string | null) => {
    const key = name.toLowerCase();
    if (values.has(key) && values.get(key) !== v) values.set(key, null);
    else values.set(key, v);
  };
  const cls = (root.attrs['x:Class'] ?? '').split('.').pop() ?? '';
  const members = root.children.find((c) => c.name === 'x:Members');
  for (const prop of members?.children ?? []) {
    const name = prop.attrs.Name;
    if (prop.name !== 'x:Property' || !name || !IDENT.test(name) || !/^(In|InOut)Argument\(/.test(prop.attrs.Type ?? '')) continue;
    if (bound?.has(name.toLowerCase())) {
      set(name, bound.get(name.toLowerCase()) ?? null);
      continue;
    }
    let v: Val;
    if (cls) {
      const key = Object.keys(root.attrs).find((k) => prefixOf(k) !== '' && local(k) === `${cls}.${name}`);
      if (key !== undefined) v = attrValue(root.attrs[key], csharp);
      else {
        const el = root.children.find((c) => prefixOf(c.name) !== '' && local(c.name) === `${cls}.${name}`);
        if (el) v = elementValue(el, csharp);
      }
    }
    if (v && 'literal' in v) set(name, v.literal);
    else if (v) set(name, null);
  }
  // Variables anywhere in the file (scopes are not told apart: a name declared twice with different defaults has none).
  const stack = [...root.children];
  while (stack.length) {
    const el = stack.pop()!;
    if (local(el.name) === 'Variable' && el.attrs.Name && IDENT.test(el.attrs.Name) && !/SecureString/i.test(el.attrs['x:TypeArguments'] ?? '')) {
      const v = attrValue(el.attrs.Default, csharp);
      if (v && 'literal' in v) set(el.attrs.Name, v.literal);
      else if (v) set(el.attrs.Name, null);
    }
    append(stack, el.children);
  }
  return values;
}

class Walker {
  private visited = 0;
  private work = 0;
  private cards = 0;
  private readonly parsed = new Map<string, Parsed | null>();
  private readonly selectors = new Map<string, ReturnType<typeof readSelector>>();
  private readonly cardsWithSequence = new Set<number>();
  private readonly desktop: ImportItem[] = [];
  private readonly sequences: UiPathSequence[] = [];
  private readonly desktopSequences: DesktopSequence[] = [];
  /** Sequences numbered so far, browser and desktop together. */
  private numbered = 0;
  /** Variables (lower case) that hold a password or another secret: a credential's password output, a secure value. */
  private readonly secretVars = new Set<string>();
  /** The names the steps type secrets as (their spelling in the steps). */
  private readonly secretVarNames = new Set<string>();
  /** Literal values a desktop step would have typed into a password field: never imported, masked out of everything. */
  private readonly desktopTypedSecrets: string[] = [];
  /** Each credential lookup's report item and its outputs (lower case), reworded at the end when desktop steps type them. */
  private readonly credentialItems: { item: ImportItem; outputs: string[] }[] = [];
  /** The desktop run variables steps type or choose, and their literal start values (null: none that is one literal). */
  private readonly startValues = new Map<string, string | null>();
  /** Every literal argument or variable default seen, by lower-case name: those of secret names are secrets too. */
  private readonly seenValues: [string, string][] = [];
  private readonly xmlns: Map<string, string>[] = [];
  /** The variables TOTP activities write their code to, lower case. */
  private readonly totpOutputs = new Set<string>();
  /** Activities walked so far in each workflow file (Sequences aside), for the counts a block's report item gives. */
  private readonly walkedIn = new Map<string, number>();
  /** Each Element Exists the walk could read, by `<file>\0<its output variable, lower case>`, for an If that tests it. */
  private readonly exists = new Map<string, { cond: ElementCond; item: ImportItem; displayName: string; label: string }>();

  constructor(private readonly project: Project, private readonly opts: ImportOptions, private readonly report: ImportReport) {}

  run(): WalkResult {
    const main = this.project.files.get(this.project.main!)!;
    const parsed = this.parse(this.project.main!);
    const name = cleanLabel(this.project.name ?? '') || (parsed ? cleanLabel(parsed.root.attrs['x:Class'] ?? '') : '') || cleanLabel(this.opts.name);
    if (!parsed) return { sequences: [], desktop: [], typedSecrets: [], flow: { name, nodes: [] } };
    const ctx: Ctx = { file: main.path, stack: [this.project.main!], chain: [main.path], nesting: 0, desktop: false, aws: false, names: parsed.names, csharp: this.project.csharp };
    const items = this.workflow(this.project.main!, parsed, ctx);
    const nodes = this.finish(items);
    if (this.desktop.length) {
      this.report.items.push({ at: '', kind: 'untranslated', what: `SAP desktop activities (${this.desktop.length})`, reason: DESKTOP_HEADING_REASON });
      this.desktop.forEach((d, i) => this.report.items.push({ ...d, what: `${i + 1}. ${d.what}` }));
    }
    for (const seq of this.desktopSequences) seq.secretVariables = [...this.secretVarNames];
    // A credential whose password desktop steps type is supplied as run variables there, never by a Site Login.
    const desktopVars = new Set(this.desktopSequences.flatMap((q) => q.events.flatMap((e) => (e.kind === 'fill' || e.kind === 'select'
      ? [...(e.kind === 'fill' ? e.value : e.option).matchAll(/\{\{var\.([A-Za-z0-9_]+)\}\}/g)].map((m) => m[1].toLowerCase()) : []))));
    for (const { item, outputs } of this.credentialItems) {
      if (outputs.some((o) => desktopVars.has(o))) {
        item.reason = 'a UiPath credential is never imported: desktop steps type its user name and password from run variables (see the secret items); browser steps use an RPA Site Login on the Run steps node';
      }
    }
    // Secrets are decided here, at the end of the walk: a name may turn secret after its default was first noted.
    const secretNames = new Set([...this.secretVars, ...this.totpOutputs, ...this.secretVarNames].map((n) => n.toLowerCase()));
    const secretDefaults = this.seenValues.filter(([n]) => secretNames.has(n)).map(([, v]) => v);
    return {
      sequences: this.sequences, desktop: this.desktopSequences, typedSecrets: this.desktopTypedSecrets, flow: { name, nodes },
      startValues: this.startValues, secretNames: [...secretNames], secretDefaults,
    };
  }

  /** A workflow file, parsed once within the project's element budget; null (and an error item) when it cannot be read. */
  private parse(key: string): Parsed | null {
    if (this.parsed.has(key)) return this.parsed.get(key)!;
    const file = this.project.files.get(key)!;
    const doc = parseCounted(file.text, this.project.budget);
    let parsed: Parsed | null = null;
    if ('error' in doc) {
      const where = this.project.single ? 'the workflow' : file.path;
      const at = this.project.single ? '' : file.path;
      this.report.items.push({ at, kind: 'error', what: WHAT, reason: doc.over ? OVER_BUDGET(where) : `${where} cannot be read: ${doc.error}` });
    } else parsed = doc;
    this.parsed.set(key, parsed);
    return parsed;
  }

  /** Charges one walk of a workflow file (its elements, and its text in 32-byte units) against MAX_WALK. */
  private charge(key: string, parsed: Parsed): void {
    this.spend(parsed.elements + Math.ceil(this.project.files.get(key)!.text.length / 32));
  }

  /** Charges `units` element visits against MAX_WALK. */
  private spend(units: number): void {
    this.work += units;
    if (this.work > MAX_WALK) {
      this.add('', 'error', WHAT, `the project needs more work than an import does (over ${MAX_WALK.toLocaleString('en-US')} element visits once invoked workflows are followed), so it was not imported`);
      throw new Aborted();
    }
  }

  /** readSelector, once per selector string. */
  private selector(selector: string, tagHint?: string): ReturnType<typeof readSelector> {
    const key = `${tagHint ?? ''}\u0000${selector}`;
    let read = this.selectors.get(key);
    if (!read) {
      read = readSelector(selector, tagHint);
      this.selectors.set(key, read);
    }
    return read;
  }
  private arg(el: XmlNode, key: string, ctx: Ctx): Val { return argOf(el, key, ctx.csharp); }
  private lit(el: XmlNode, key: string, ctx: Ctx): string | undefined { return literalOf(el, key, ctx.csharp); }

  private add(at: string, kind: ImportItem['kind'], what: string, reason: string, notNeeded = false): void {
    this.report.items.push({ at, kind, what, reason, ...(notNeeded ? { notNeeded: true as const } : {}) });
  }

  private count(): void {
    if (++this.visited > MAX_UIPATH_ACTIVITIES) {
      this.add('', 'error', WHAT, `the project has more than ${MAX_UIPATH_ACTIVITIES.toLocaleString('en-US')} activities once invoked workflows are followed, so it was not imported`);
      throw new Aborted();
    }
  }

  /** The root Activity's activities (members, settings and namespaces are not activities). */
  private workflow(key: string, parsed: Parsed, ctx0: Ctx, bound?: Map<string, string | null>): Item[] {
    this.charge(key, parsed);
    const root = parsed.root;
    const editor = root.attrs['sap2010:ExpressionActivityEditor.ExpressionActivityEditor'];
    const csharp = editor === 'C#' ? true : editor === 'VB' ? false : ctx0.csharp;
    const values = fileValues(root, csharp, bound);
    for (const [n, v] of values) if (typeof v === 'string') this.seenValues.push([n, v]);
    const ctx: Ctx = { ...ctx0, names: parsed.names, csharp, values };
    const kids = content(root).filter((c) => prefixOf(c.name) !== 'x' && prefixOf(c.name) !== 'mc');
    const ns = new Map<string, string>();
    for (const [k, v] of Object.entries(root.attrs)) if (k === 'xmlns' || k.startsWith('xmlns:')) ns.set(k === 'xmlns' ? '' : k.slice(6), v);
    this.xmlns.push(ns);
    try {
      return this.list(local(root.name) === 'Activity' ? kids : [root], ctx);
    } finally {
      this.xmlns.pop();
    }
  }

  private list(els: XmlNode[], ctx: Ctx): Item[] {
    const out: Item[] = [];
    for (const el of els) append(out, this.activity(el, ctx));
    return out;
  }

  /** The activities inside a body: properties named Body/ActivityBody/… and ActivityAction wrappers, unwrapped. */
  private body(el: XmlNode, props: Set<string> = BODY_PROPS): XmlNode[] {
    const out: XmlNode[] = [];
    const unwrap = (els: XmlNode[]) => {
      for (const c of els) {
        if (local(c.name) === 'ActivityAction') unwrap(content(c));
        else out.push(c);
      }
    };
    for (const c of el.children) {
      if (isProperty(c)) { if (props.has(propertyName(c)) && local(c.name).split('.').length === 2) unwrap(content(c)); }
      else if (local(c.name) === 'ActivityAction') unwrap(content(c));
    }
    return out;
  }

  private at(el: XmlNode, ctx: Ctx): string {
    const id = el.attrs['sap2010:WorkflowViewState.IdRef'];
    return `${ctx.file}: ${id ? cleanLabel(id) : local(el.name)}`;
  }

  private untranslated(el: XmlNode, ctx: Ctx, note: string, activity = local(el.name)): Item[] {
    const displayName = displayOf(el);
    this.add(this.at(el, ctx), 'untranslated', displayName, `${activity}: ${note}`);
    return [{ t: 'node', node: { kind: 'untranslated', activity, displayName, note } }];
  }

  private desktopActivity(el: XmlNode, ctx: Ctx): Item[] {
    const displayName = displayOf(el);
    const activity = local(el.name);
    this.desktop.push({ at: this.at(el, ctx), kind: 'untranslated', what: displayName, reason: `${activity}: ${DESKTOP_NOTE}` });
    return [{ t: 'node', node: { kind: 'untranslated', activity, displayName, note: DESKTOP_NOTE } }];
  }

  /**
   * A work queue activity as the RPA node's operation of the same meaning (RPA Control's work queues): Add Queue Item
   * and Bulk Add Queue Items add, Get Transaction Item claims, Set Transaction Status completes with its outcome, Postpone
   * Transaction Item defers. Literal values only: what UiPath set with an expression goes in the node's note. Studio saves
   * the queue's name as QueueType on Add Queue Item and Get Transaction Item; QueueName is read too.
   *
   * The mapping follows the properties as exported XAML has them (QUEUE_READS) and never guesses: an activity without
   * the property that decides what the node does (the queue, the status, the time to defer to), or with a value of it
   * that is not one UiPath offers, is not imported (an untranslated node and report line); every other property it
   * carries is reported as not imported.
   */
  private queueActivity(el: XmlNode, ctx: Ctx, name: string, operation: QueueFlowNode['operation']): Item[] {
    const at = this.at(el, ctx);
    const displayName = displayOf(el);
    const notes: string[] = [];
    const said: string[] = [];
    const exprOf = (v: Val): string | undefined => (v && 'expr' in v ? v.expr.slice(0, 200) : undefined);
    /** A property that is set: absent and an empty literal are the same. */
    const given = (v: Val): v is NonNullable<Val> => v !== undefined && !('literal' in v && v.literal.trim() === '');
    const refuse = (why: string) => this.untranslated(el, ctx, `${why}, so it was not imported rather than guessed: add the RPA node's ${QUEUE_OPERATION_LABEL[operation]} by hand`);
    const shown = (v: string) => `"${v.slice(0, 60)}"`;
    const read = new Set(['DisplayName', 'TransactionItem', ...QUEUE_READS[name]]);
    const unread = propertiesOf(el).filter((p) => !read.has(p));
    const unknown = unread.filter((p) => !QUEUE_KNOWN_UNREAD.has(p));
    const queueVal = this.arg(el, 'QueueType', ctx) ?? this.arg(el, 'QueueName', ctx);
    if ((operation === 'add' || operation === 'getNext') && !given(queueVal)) return refuse('it names no queue in QueueType or QueueName, the properties this import reads for it');
    const status = this.arg(el, 'Status', ctx);
    const kind = this.arg(el, 'ErrorType', ctx);
    if (operation === 'complete') {
      if (!given(status)) return refuse('it has no Status, the property this import reads for the outcome');
      if ('literal' in status && !['successful', 'failed'].includes(status.literal.toLowerCase())) return refuse(`its Status ${shown(status.literal)} is neither Successful nor Failed`);
      if (given(kind) && 'literal' in kind && !['business', 'application'].includes(kind.literal.toLowerCase())) return refuse(`its ErrorType ${shown(kind.literal)} is neither Business nor Application`);
    }
    if (operation === 'defer' && !given(this.arg(el, 'DeferDate', ctx))) return refuse('it has no DeferDate, the property this import reads for the time to defer the item to');
    if (unread.length) {
      const one = unread.length === 1;
      this.add(at, 'dropped', displayName, `${name}: its ${unread.join(', ')} ${one ? 'was' : 'were'} not imported${unknown.length ? ` (${unknown.join(', ')}: not a property this import knows)` : ''}: the RPA node has no setting for ${one ? 'it' : 'them'}, so check the node does what the activity did`);
    }
    const queue = queueVal && 'literal' in queueVal && queueVal.literal !== '' ? queueVal.literal : undefined;
    if (exprOf(queueVal)) notes.push(`UiPath named the queue with the expression ${exprOf(queueVal)}: type the queue's name in Queue`);
    const node: QueueFlowNode = { kind: 'queue', operation, activity: name, displayName, ...(queue && operation !== 'complete' && operation !== 'defer' ? { queue } : {}) };
    const dueDate = () => {
      if (this.arg(el, 'DueDate', ctx)) this.add(at, 'dropped', displayName, `${name}: its due date was not imported: an RPA Control queue item has none, and the queue hands out the highest priority first, then the oldest`);
    };
    if (operation === 'add') {
      const reference = this.arg(el, 'Reference', ctx);
      if (reference && 'literal' in reference && reference.literal !== '') node.reference = reference.literal;
      else if (exprOf(reference)) notes.push(`UiPath's reference was the expression ${exprOf(reference)}: map Reference to each item's own key`);
      const priority = this.lit(el, 'Priority', ctx);
      if (priority !== undefined && Object.hasOwn(QUEUE_PRIORITY, priority.toLowerCase())) node.priority = QUEUE_PRIORITY[priority.toLowerCase()];
      else if (priority !== undefined || exprOf(this.arg(el, 'Priority', ctx))) notes.push(`UiPath's priority was ${priority ?? exprOf(this.arg(el, 'Priority', ctx))}: set Options → Priority (High 100, Normal 50, Low 0)`);
      const defer = this.arg(el, 'DeferDate', ctx);
      if (defer && 'literal' in defer && defer.literal !== '') node.deferUntil = defer.literal;
      else if (exprOf(defer)) notes.push(`UiPath deferred the item to the expression ${exprOf(defer)}: set Options → Defer Until`);
      dueDate();
      const payload = this.itemInformation(el, ctx);
      if (payload.length) node.payload = payload;
      if (name === 'BulkAddQueueItems') {
        const table = exprOf(this.arg(el, 'QueueItemsDataTable', ctx));
        notes.push(`UiPath added one item per row of ${table ?? 'a data table'}: give this node one input item per row, and set Reference and Payload from the row`);
        if (this.lit(el, 'CommitType', ctx)?.toLowerCase() === 'allornothing') notes.push('UiPath added all rows or none: RPA Control adds up to 100 items per request, each request all or nothing');
      }
      said.push(`it became Add Queue Items on ${queue ? `the work queue ${queue}` : 'the work queue named in the node'}: ${node.reference ? 'a reference the queue holds already is skipped, never added twice' : 'with Reference set, an item the queue holds already is skipped, never added twice'}`);
    } else if (operation === 'getNext') {
      said.push(`it became Get Next Queue Item on ${queue ? `the work queue ${queue}` : 'the work queue named in the node'}, which claims one item with its lock token; in n8n the RPA Queue Trigger usually starts one execution per item instead`);
    } else if (operation === 'complete') {
      const statusLit = status && 'literal' in status ? status.literal.toLowerCase() : undefined;
      // No ErrorType is UiPath's application exception, unless the activity carries a property this import does not
      // know, which may say the kind of failure.
      const kindLit = !given(kind) ? (unknown.length ? undefined : 'application') : 'literal' in kind ? kind.literal.toLowerCase() : undefined;
      if (statusLit === 'successful') node.outcome = 'done';
      else if (statusLit === 'failed' && kindLit === 'business') node.outcome = 'business';
      else if (statusLit === 'failed' && kindLit === 'application') node.outcome = 'system';
      else {
        // Not known when it was saved: the safe side, a system failure that goes to review, never a second run.
        node.outcome = 'system';
        node.submitted = true;
        const how = [
          exprOf(status) ? `the status with ${exprOf(status)}` : '',
          exprOf(kind) ? `the kind of failure with ${exprOf(kind)}` : '',
          !given(kind) && unknown.length ? `no ErrorType beside ${unknown.join(', ')}, which this import does not know` : '',
        ].filter(Boolean).join(' and ');
        notes.push(`UiPath set ${how}: it is a System Failure with A Write May Have Gone Out on, so the item goes to review, never runs twice. Set the outcome, or split it with an If into Done, Business Failure and System Failure`);
      }
      const reason = this.arg(el, 'Reason', ctx);
      if (node.outcome !== 'done') {
        if (reason && 'literal' in reason && reason.literal !== '') node.errorText = reason.literal;
        else if (exprOf(reason)) notes.push(`UiPath's reason was the expression ${exprOf(reason)}: set Error Text`);
      }
      said.push(`it became Complete Queue Item as ${node.outcome === 'done' ? 'Done' : node.outcome === 'business' ? 'a Business Failure, final' : node.submitted ? 'a System Failure that goes to review, because the outcome could not be read' : 'a System Failure'}`);
    } else {
      const defer = this.arg(el, 'DeferDate', ctx);
      if (defer && 'literal' in defer && defer.literal !== '') node.deferUntil = defer.literal;
      else notes.push(`UiPath deferred the item to the expression ${exprOf(defer)}: set Defer Until`);
      dueDate();
      said.push('it became Defer Queue Item, which gives the claimed item back until Defer Until without counting the attempt: do not complete the item after it');
    }
    if (notes.length) node.note = notes.join('. ');
    this.add(at, 'converted', displayName, `${name}: ${said.join('. ')}`);
    return [{ t: 'node', node }];
  }

  /** Add Queue Item's Item Information: each name, with its literal value or the expression UiPath gave it. */
  private itemInformation(el: XmlNode, ctx: Ctx): NonNullable<QueueFlowNode['payload']> {
    const prop = el.children.find((c) => isProperty(c) && propertyName(c) === 'ItemInformation' && local(c.name).split('.').length === 2);
    const out: NonNullable<QueueFlowNode['payload']> = [];
    const stack = prop ? [...prop.children] : [];
    while (stack.length && out.length < MAX_PAYLOAD_NAMES) {
      const c = stack.shift()!;
      const key = c.attrs['x:Key'];
      if (key === undefined) {
        stack.unshift(...c.children);
        continue;
      }
      const name = cleanLabel(key).slice(0, 100);
      if (!name) continue;
      const v = elementValue(c, ctx.csharp);
      // A value under a name that reads like a secret is never copied: a payload is no place for one.
      if (SECRET_LIKE_NAME.test(name)) out.push({ name });
      else out.push(v && 'literal' in v ? { name, literal: v.literal.slice(0, 1000) } : { name, ...(v ? { expr: v.expr.slice(0, 200) } : {}) });
    }
    return out;
  }

  private activity(el: XmlNode, ctx0: Ctx): Item[] {
    if (isProperty(el)) return [];
    this.count();
    const ctx = { ...ctx0, nesting: ctx0.nesting + 1 };
    if (ctx.nesting > MAX_NESTING) {
      this.add(this.at(el, ctx), 'error', WHAT, `the workflows are nested deeper than ${MAX_NESTING} elements once invoked workflows are followed: the rest of this branch was not imported`);
      return [];
    }
    const name = local(el.name);
    const displayName = displayOf(el);
    const at = this.at(el, ctx);
    if (name !== 'Sequence') this.walkedIn.set(ctx.file, (this.walkedIn.get(ctx.file) ?? 0) + 1);

    if (name in DROPPED) {
      this.add(at, 'dropped', displayName, DROPPED[name], HOUSEKEEPING.has(name));
      return [];
    }
    if (TOTP_ACTIVITY.test(name)) return this.totpActivity(el, ctx);
    if (Object.hasOwn(QUEUE_REFUSED, name)) return this.untranslated(el, ctx, QUEUE_REFUSED[name]);
    if (Object.hasOwn(QUEUE_OPERATION, name)) return this.queueActivity(el, ctx, name, QUEUE_OPERATION[name]);
    switch (name) {
      case 'Sequence':
        return this.list(content(el), ctx);
      case 'If':
        return this.ifActivity(el, ctx);
      case 'ForEach':
      case 'ForEachRow':
      case 'ParallelForEach': {
        const values = this.arg(el, name === 'ForEachRow' ? 'DataTable' : 'Values', ctx);
        const mark = this.report.items.length;
        const body = this.list(this.body(el), ctx);
        if (name === 'ParallelForEach') this.insert(mark, at, 'converted', displayName, `${name}: it became an n8n loop over ${textOf(values).slice(0, 200)}: n8n runs the items one after another, not at the same time`);
        return [{ t: 'forEach', expression: textOf(values), displayName, body }];
      }
      case 'TryCatch':
        return this.tryCatch(el, ctx);
      case 'RetryScope': {
        const mark = this.report.items.length;
        const { items, n } = this.walkCount(this.body(el), ctx);
        const check = this.countIn(this.body(el, new Set(['Condition']))).n;
        this.insert(mark, at, 'converted', displayName, `${name}: its ${activities(n)} ${were(n)} imported once, in order. The steps do not retry them: a step that fails ends the run, and n8n's Retry On Fail setting on the Run steps node runs all the steps again${check ? `. Its check that they worked (${activities(check)}) was not imported` : ''}`);
        return items;
      }
      case 'While':
      case 'DoWhile':
      case 'InterruptibleWhile':
      case 'InterruptibleDoWhile': {
        const mark = this.report.items.length;
        const { items, n } = this.walkCount([...this.body(el), ...content(el).filter((c) => local(c.name) !== 'ActivityAction')], ctx);
        this.insert(mark, at, 'untranslated', displayName, `${name}: the loop was not imported: its ${activities(n)} ${were(n)} imported to run once, in order. To repeat the steps, give the Run steps node one item per repetition: n8n runs the steps once for each item`);
        return items;
      }
      case 'Switch':
        return this.switchCases(el, ctx);
      case 'NCheckState':
        return this.checkState(el, ctx);
      case 'StateMachine':
        return this.stateMachine(el, ctx);
      case 'ElementExists': {
        const read = this.elementExists(el, ctx);
        if (read) return read;
        break;
      }
      case 'Flowchart':
        return this.flowchart(el, ctx);
      case 'InvokeWorkflowFile':
        return this.invoke(el, ctx);
      case 'GetRobotCredential':
      case 'GetCredential': {
        const asset = textOf(this.arg(el, 'AssetName', ctx));
        // Its password output is a secret wherever a desktop step types it (desktop steps type it from a run variable).
        const password = this.arg(el, 'Password', ctx);
        if (password && 'expr' in password && IDENT.test(password.expr)) this.secretVars.add(password.expr.toLowerCase());
        const outputs = ['Password', 'Username'].map((k) => this.arg(el, k, ctx)).flatMap((v) => (v && 'expr' in v && IDENT.test(v.expr) ? [v.expr.toLowerCase()] : []));
        this.add(at, 'converted', displayName, 'a UiPath credential is never imported: attach an RPA Site Login to the Run steps node instead');
        this.credentialItems.push({ item: this.report.items[this.report.items.length - 1], outputs });
        return [{ t: 'node', node: { kind: 'credential', asset: cleanLabel(asset), displayName } }];
      }
      case 'GetAsset':
        return this.untranslated(el, ctx, 'an Orchestrator asset: set its value in n8n (a variable, or a credential when it is secret)');
      case 'HttpClient': {
        const method = this.lit(el, 'Method', ctx);
        const url = this.lit(el, 'EndPoint', ctx);
        return [{ t: 'node', node: { kind: 'http', ...(method ? { method: method.toUpperCase() } : {}), ...(url ? { url } : {}), displayName } }];
      }
      case 'SendSMTPMailMessage':
      case 'SendOutlookMailMessage': {
        const to = this.lit(el, 'To', ctx);
        const subject = this.lit(el, 'Subject', ctx);
        return [{ t: 'node', node: { kind: 'email', ...(to ? { to } : {}), ...(subject ? { subject } : {}), displayName } }];
      }
      case 'Delay': {
        if ((ctx.card && !ctx.desktop) || ctx.app) {
          this.add(at, 'converted', displayName, 'a wait inside the browser is not a step: steps wait for their elements; set timeoutMs on the next step if the page is slow');
          return [];
        }
        const s = seconds(this.lit(el, 'Duration', ctx));
        return [{ t: 'node', node: { kind: 'wait', ...(s !== undefined ? { seconds: s } : {}), displayName } }];
      }
    }
    if (EXCEL_SCOPE.has(name)) {
      const path = this.lit(el, 'WorkbookPath', ctx) ?? ctx.excelPath;
      return this.list(this.body(el), { ...ctx, excelPath: path });
    }
    if (READ_RANGE.has(name) || WRITE_RANGE.has(name)) {
      const path = this.lit(el, 'WorkbookPath', ctx) ?? ctx.excelPath;
      const sheet = this.lit(el, 'SheetName', ctx);
      return [{ t: 'node', node: { kind: READ_RANGE.has(name) ? 'readSpreadsheet' : 'writeSpreadsheet', ...(path ? { path } : {}), ...(sheet ? { sheet } : {}), displayName } }];
    }
    if (this.isAwsScope(el)) return this.list(this.body(el), { ...ctx, aws: true });
    if (name === 'UploadFile') {
      if (!ctx.aws) return this.untranslated(el, ctx, 'an upload outside an Amazon Web Services scope is not one this release knows (the Amazon S3 activity names are unverified): add the upload in n8n');
      const bucket = this.lit(el, 'BucketName', ctx) ?? this.lit(el, 'Bucket', ctx);
      const key = this.lit(el, 'KeyName', ctx) ?? this.lit(el, 'Key', ctx) ?? this.lit(el, 'ObjectKey', ctx);
      return [{ t: 'node', node: { kind: 's3Upload', ...(bucket ? { bucket } : {}), ...(key ? { key } : {}), displayName } }];
    }
    if (ctx.aws) return this.untranslated(el, ctx, 'this Amazon Web Services activity is not one this release knows (the Amazon S3 activity names are unverified): add it in n8n');

    // Browser cards and desktop applications.
    if (name === 'NApplicationCard' || name === 'OpenBrowser' || name === 'AttachBrowser' || name === 'BrowserScope') return this.card(el, ctx);
    if (/^N?SAP/.test(name) || ctx.desktop) return this.desktopActivity(el, ctx);
    if (name === 'OpenApplication' || name === 'WindowScope') return this.desktopScope(el, ctx);
    if (ctx.app) return this.desktopUi(el, ctx);
    return this.browserActivity(el, ctx);
  }

  /** An AWS or Amazon scope: by its local name or its namespace (the activity names are unverified). */
  private isAwsScope(el: XmlNode): boolean {
    const name = local(el.name);
    if (!name.endsWith('Scope')) return false;
    if (/amazon|aws/i.test(name)) return true;
    const prefix = prefixOf(el.name);
    for (let i = this.xmlns.length - 1; i >= 0; i--) {
      const uri = this.xmlns[i].get(prefix);
      if (uri !== undefined) return /amazon|aws/i.test(uri);
    }
    return /amazon|aws/i.test(el.attrs[prefix ? `xmlns:${prefix}` : 'xmlns'] ?? '');
  }

  private card(el: XmlNode, ctx: Ctx): Item[] {
    const name = local(el.name);
    const displayName = displayOf(el);
    const app = el.children.find((c) => isProperty(c) && propertyName(c) === 'TargetApp');
    const appEl = app ? content(app)[0] : undefined;
    const url = this.arg(el, 'Url', ctx) ?? (appEl ? this.arg(appEl, 'Url', ctx) : undefined);
    const selector = el.attrs.Selector ?? appEl?.attrs.Selector ?? '';
    const filePath = (appEl?.attrs.FilePath ?? '').toLowerCase();
    const desktop = ctx.desktop || (url === undefined && (this.selector(selector).desktop || (filePath.endsWith('.exe') && !/chrome|msedge|firefox|iexplore/.test(filePath))));
    // A UI Automation app (not SAP GUI): its activities become desktop steps.
    if (desktop && !ctx.desktop && !this.isSap(selector, filePath)) {
      const openMode = (el.attrs.OpenMode ?? '').toLowerCase();
      return this.desktopScope(el, ctx, { selector, filePath: appEl ? this.arg(appEl, 'FilePath', ctx) : undefined, args: appEl ? this.arg(appEl, 'Arguments', ctx) : undefined, launch: openMode !== 'never' });
    }
    if (desktop) {
      const out = this.desktopActivity(el, ctx);
      append(out, this.list(this.body(el), { ...ctx, desktop: true, card: undefined }));
      return out;
    }
    const out: Item[] = [];
    const address = url && 'literal' in url ? url.literal : undefined;
    const card = { id: ++this.cards, name: displayName, ...(address && isHttpUrl(address) ? { url: address } : {}) };
    if (address !== undefined && isHttpUrl(address)) out.push({ t: 'event', event: { at: this.at(el, ctx), kind: 'goto', url: address }, card: displayName, cardId: card.id, url: address });
    else if (url !== undefined) this.add(this.at(el, ctx), 'untranslated', displayName, `${name}: the address is ${'expr' in url ? `the expression ${url.expr.slice(0, 200)}` : 'not an http(s) address'}: add a goto step with the address`);
    append(out, this.list(this.body(el), { ...ctx, card }));
    return out;
  }

  private event(event: ImportEvent, ctx: Ctx): Item {
    return { t: 'event', event, card: ctx.card?.name ?? 'Browser steps', ...(ctx.card ? { cardId: ctx.card.id } : {}), ...(ctx.card?.url ? { url: ctx.card.url } : {}) };
  }

  /** The activity's target: its selector (from the Object Repository when it is a Reference), or why there is none. */
  private target(el: XmlNode, ctx: Ctx): { candidates: Candidate[]; hints: string[]; desktop: boolean; problem?: string; issues: string[] } {
    const prop = el.children.find((c) => isProperty(c) && propertyName(c) === 'Target');
    const t = prop ? content(prop)[0] : undefined;
    const none = (problem: string) => ({ candidates: [], hints: [], desktop: false, problem, issues: [] });
    if (!t) {
      const sel = attrValue(el.attrs.Selector);
      if (sel && 'literal' in sel) return this.fromSelector(sel.literal, undefined, '');
      return none('the activity has no target the import can read');
    }
    const scope = t.attrs.ScopeSelectorArgument ?? '';
    let full = this.arg(t, 'FullSelectorArgument', ctx) ?? this.arg(t, 'Selector', ctx);
    let elementType: string | undefined = t.attrs.ElementType;
    if (full === undefined && t.attrs.Reference) {
      const ref = t.attrs.Reference;
      const found = this.project.objects.get(ref) ?? this.project.objects.get(`#${ref.slice(ref.lastIndexOf('/') + 1)}`);
      if (!found?.selector) return none(`its Object Repository element (${ref.slice(0, 120)}) is not in the project's .objects folder`);
      full = { literal: found.selector };
      elementType ??= found.elementType;
    }
    if (full === undefined) {
      const steps = (t.attrs.SearchSteps ?? '').toLowerCase();
      if (steps.includes('image') || steps.includes('cv') || t.attrs.CVScreenId || t.attrs.ImageBase64) return none('the target is found by image or computer vision, which the import cannot read');
      if (t.attrs.FuzzySelectorArgument) return none('the target has only a fuzzy selector, which the import does not read');
      return none('the target has no selector');
    }
    if ('expr' in full) return none(`the selector is the expression ${full.expr.slice(0, 200)}, which is not evaluated`);
    const tagHint = elementType ? TAG_OF_TYPE[elementType.toLowerCase()] : undefined;
    return this.fromSelector(full.literal, tagHint || undefined, scope);
  }

  private fromSelector(selector: string, tagHint: string | undefined, scope: string) {
    const read = this.selector(selector, tagHint);
    const desktop = read.desktop || (scope !== '' && this.selector(scope).desktop);
    return { candidates: read.candidates, hints: [selector, ...read.hints], desktop, issues: read.issues, ...(read.candidates.length ? {} : { problem: read.issues[0] ?? 'the selector names no web element' }) };
  }

  private browserActivity(el: XmlNode, ctx: Ctx): Item[] {
    const name = local(el.name);
    const displayName = displayOf(el);
    const at = this.at(el, ctx);
    const label = intentLabel(el.attrs.DisplayName ?? '');
    // A UI Automation app's element outside a window scope (a full <wnd> selector): a desktop step. SAP GUI stays below.
    if (this.desktopKind(el, ctx) === 'desktop') return this.desktopUi(el, ctx);

    if (name === 'NGoToUrl' || name === 'NNavigateTo' || name === 'NavigateTo') {
      const url = this.arg(el, 'Url', ctx);
      if (url && 'literal' in url && isHttpUrl(url.literal)) return [this.event({ at, kind: 'goto', url: url.literal }, ctx)];
      return this.untranslated(el, ctx, url && 'expr' in url ? `the address is the expression ${url.expr.slice(0, 200)}, which is not evaluated: add a goto step` : 'the address is not an http(s) address');
    }
    if (name === 'WaitForDownload' || name === 'NWaitForDownload') {
      const inner = this.list(this.body(el), ctx);
      const lastClick = [...inner].reverse().find((i): i is Extract<Item, { t: 'event' }> => i.t === 'event' && i.event.kind === 'click');
      if (lastClick && lastClick.event.kind === 'click') lastClick.event.download = true;
      else this.add(at, 'untranslated', displayName, `${name}: no click inside starts the download`);
      return inner;
    }
    if (name === 'NGetText' || name === 'GetText' || name === 'NExtractData' || name === 'ExtractData') return this.untranslated(el, ctx, DATA_NOTE);

    const isClick = name === 'NClick' || name === 'Click';
    const isType = name === 'NTypeInto' || name === 'TypeInto' || name === 'TypeSecureText';
    const isSelect = name === 'NSelectItem' || name === 'SelectItem';
    const isCheck = name === 'NCheck' || name === 'Check';
    const isHover = name === 'NHover' || name === 'Hover';
    if (HOTKEYS.has(name)) return this.browserKeys(el, ctx);
    if (!isClick && !isType && !isSelect && !isCheck && !isHover) {
      const inner = this.body(el).length;
      return this.untranslated(el, ctx, `this activity has no step equivalent in this release${inner ? `: the ${inner === 1 ? '1 activity' : `${inner} activities`} inside ${inner === 1 ? 'was' : 'were'} not imported` : ''}`);
    }

    const target = this.target(el, ctx);
    if (target.desktop) return this.desktopActivity(el, ctx);
    const held = isClick ? clickModifiers(this.lit(el, 'MouseButton', ctx) ?? '', (this.lit(el, 'KeyModifiers', ctx) ?? '').split(/[\s,+|]+/)) : {};
    if ('error' in held) return this.untranslated(el, ctx, held.error);
    const what = (e: ImportEvent) => describeEvent(e);
    for (const issue of target.issues) if (target.candidates.length) this.add(at, 'converted', label || displayName, issue);
    const secure = isType && (name === 'TypeSecureText' || el.attrs.SecureText !== undefined || el.children.some((c) => isProperty(c) && propertyName(c) === 'SecureText'));
    const shape = isClick ? ({ kind: 'click' } as const) : isHover ? ({ kind: 'hover' } as const) : isCheck ? ({ kind: 'check' } as const) : ({ kind: isSelect ? 'select' : 'fill' } as const);
    if (!target.candidates.length) {
      // The value is never read for the report: only the step's kind and label.
      const e = shape.kind === 'click' || shape.kind === 'hover' ? { at, kind: shape.kind, target: [], label }
        : shape.kind === 'check' ? { at, kind: 'check' as const, target: [], label, checked: true }
          : { at, kind: shape.kind, target: [], label, value: '', hints: [] };
      this.add(at, 'dropped', what(e), `${name}: ${target.problem ?? 'no usable target'}`);
      return [];
    }

    if (isClick) return [this.event({ at, kind: 'click', target: target.candidates, label, ...held }, ctx)];
    if (isHover) return [this.event({ at, kind: 'hover', target: target.candidates, label }, ctx)];
    if (isCheck) {
      const action = (this.lit(el, 'Action', ctx) ?? 'Check').toLowerCase();
      if (action === 'toggle') this.add(at, 'converted', label || displayName, 'Toggle became Check: change the step to unchecked if the box should be cleared');
      return [this.event({ at, kind: 'check', target: target.candidates, label, checked: action !== 'uncheck' }, ctx)];
    }
    const hints = [...target.hints, displayName];
    if (secure) {
      const e: Typed = { at, kind: 'fill', target: target.candidates, label, value: '', secure: true, hints };
      return [this.event(e, ctx)];
    }
    const val = this.arg(el, isSelect ? 'Item' : 'Text', ctx);
    const out: Item[] = [];
    const e: Typed = { at, kind: isSelect ? 'select' : 'fill', target: target.candidates, label, value: '', hints };
    if (val && 'literal' in val) {
      const { text, enter } = isSelect ? { text: val.literal, enter: false } : specialKeys(val.literal);
      e.value = text;
      if (text !== val.literal) this.add(at, 'converted', what(e), 'special keys typed with the text ([k(…)]) were removed from it');
      out.push(this.event(e, ctx));
      if (enter) out.push(this.event({ at, kind: 'enter', label }, ctx));
      return out;
    }
    if (val && 'expr' in val) {
      hints.push(val.expr);
      const code = IDENT.test(val.expr) && this.totpOutputs.has(val.expr.toLowerCase());
      if (code) hints.push(TOTP_OUTPUT_HINT);
      const key = IDENT.test(val.expr) ? varKey(val.expr, this.opts.vars) : undefined;
      if (key) {
        e.value = `{{var.${key}}}`;
        return [this.event(e, ctx)];
      }
      hints.push(code
        ? `${UNRESOLVED}the typed text is a one-time code from a TOTP activity (${val.expr.slice(0, 200)}): only a code typed right after the sign-in's submit becomes the sign-in's code, so add it to the signIn step by hand`
        : `${UNRESOLVED}the typed text is the expression ${val.expr.slice(0, 200)}, which is not evaluated: map it with Variables (or type the value into the step)`);
      return [this.event(e, ctx)];
    }
    hints.push(`${UNRESOLVED}the activity types no text`);
    return [this.event(e, ctx)];
  }

  /** The chords a Send Hotkey (Key, KeyModifiers) or Keyboard Shortcuts (Shortcuts) presses, canonical; or why not. */
  private chords(el: XmlNode, ctx: Ctx): { chords: string[] } | { error: string } {
    if (local(el.name).includes('KeyboardShortcuts')) {
      // Studio writes the value as a string literal (`["[d(hk)]…"]`); a bare `[d(hk)]…` reads like an expression but is the value itself.
      const raw = el.attrs.Shortcuts ?? '';
      return shortcutChords(this.lit(el, 'Shortcuts', ctx) ?? (/^\[[dku]\(/.test(raw) ? raw : ''));
    }
    const c = canonicalChord(this.lit(el, 'Key', ctx) ?? '', this.lit(el, 'KeyModifiers', ctx) ?? '');
    return 'error' in c ? c : { chords: [c.chord] };
  }

  /**
   * A Send Hotkey or Keyboard Shortcuts in a browser: a press step per chord, on the activity's target or, without a
   * selector, the element that has the focus. Enter alone stays the `enter` event (a sign-in's submit). A chord the
   * press step refuses makes the whole activity not translated, with the step's own reason.
   */
  private browserKeys(el: XmlNode, ctx: Ctx): Item[] {
    const name = local(el.name);
    const at = this.at(el, ctx);
    const read = this.chords(el, ctx);
    if ('error' in read) return this.untranslated(el, ctx, read.error);
    const problem = read.chords.map((c) => (c === 'Enter' ? null : browserKeyProblem(c))).find((p) => p !== null);
    if (problem) return this.untranslated(el, ctx, `a press step's key ${problem}`);
    let target: Candidate[] = [];
    if (hasSelector(el)) {
      const t = this.target(el, ctx);
      if (t.desktop) return this.desktopActivity(el, ctx);
      if (!t.candidates.length) {
        this.add(at, 'dropped', displayOf(el), `${name}: ${t.problem ?? 'no usable target'}`);
        return [];
      }
      for (const issue of t.issues) this.add(at, 'converted', displayOf(el), issue);
      target = t.candidates;
    }
    return read.chords.map((key) => this.event(key === 'Enter' ? { at, kind: 'enter', label: intentLabel(el.attrs.DisplayName ?? '') } : { at, kind: 'press', key, target, label: '' }, ctx));
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Desktop applications driven through UI Automation (anything but SAP GUI, which keeps the SAP report branch)

  /** readDesktopSelector, once per selector string. */
  private readonly desktopReads = new Map<string, DesktopSelectorRead>();
  private desktopRead(selector: string): DesktopSelectorRead {
    let read = this.desktopReads.get(selector);
    if (!read) {
      read = readDesktopSelector(selector);
      this.desktopReads.set(selector, read);
    }
    return read;
  }

  /** SAP GUI for Windows: by its selector (<sap>, saplogon.exe, SAP_FRONTEND_SESSION) or its executable. */
  private isSap(selector: string, filePath = ''): boolean {
    return this.desktopRead(selector).kind === 'sap' || /(^|[\\/])(saplogon|sapgui|saplgpad)\.exe$/i.test(filePath.trim());
  }

  /** The activity's selectors: its full selector, its scope selector, or why there is none it can read. */
  private desktopSelectors(el: XmlNode, ctx: Ctx): { full?: string; scope?: string; problem?: string } {
    const prop = el.children.find((c) => isProperty(c) && propertyName(c) === 'Target');
    const t = prop ? content(prop)[0] : undefined;
    if (!t) {
      const sel = attrValue(el.attrs.Selector, ctx.csharp);
      if (sel && 'literal' in sel) return { full: sel.literal };
      return sel ? { problem: `the selector is the expression ${sel.expr.slice(0, 200)}, which is not evaluated` } : {};
    }
    const scope = t.attrs.ScopeSelectorArgument;
    let full = this.arg(t, 'FullSelectorArgument', ctx) ?? this.arg(t, 'Selector', ctx);
    if (full === undefined && t.attrs.Reference) {
      const ref = t.attrs.Reference;
      const found = this.project.objects.get(ref) ?? this.project.objects.get(`#${ref.slice(ref.lastIndexOf('/') + 1)}`);
      if (!found?.selector) return { problem: `its Object Repository element (${ref.slice(0, 120)}) is not in the project's .objects folder` };
      full = { literal: found.selector };
    }
    if (full === undefined) {
      const steps = (t.attrs.SearchSteps ?? '').toLowerCase();
      if (steps.includes('image') || steps.includes('cv') || t.attrs.CVScreenId || t.attrs.ImageBase64) return { scope, problem: 'the target is found by image or computer vision, which UI Automation cannot read: rebuild this step on the app\'s elements' };
      return { scope, problem: 'the target has no selector' };
    }
    if ('expr' in full) return { scope, problem: `the selector is the expression ${full.expr.slice(0, 200)}, which is not evaluated` };
    return { full: full.literal, ...(scope !== undefined ? { scope } : {}) };
  }

  /** 'desktop' when the activity's target is a desktop selector of a UI Automation app (not SAP GUI, not a web page). */
  private desktopKind(el: XmlNode, ctx: Ctx): 'desktop' | undefined {
    const { full, scope } = this.desktopSelectors(el, ctx);
    const kinds = [full, scope].filter((s): s is string => s !== undefined).map((s) => this.desktopRead(s).kind);
    if (kinds.includes('sap') || kinds.length === 0) return undefined;
    return kinds.some((k) => k !== 'none') ? 'desktop' : undefined;
  }

  /**
   * Open Application, Attach Window or a Use Application card on a UI Automation app: a launch (unless it only attaches)
   * and a window scope, then its body as desktop activities in that window.
   */
  private desktopScope(el: XmlNode, ctx: Ctx, card?: { selector: string; filePath?: Val; args?: Val; launch: boolean }): Item[] {
    const name = local(el.name);
    const displayName = displayOf(el);
    const at = this.at(el, ctx);
    let selector = card?.selector ?? '';
    if (!card) {
      const sel = this.arg(el, 'Selector', ctx) ?? (() => {
        const prop = el.children.find((c) => isProperty(c) && propertyName(c) === 'Target');
        const t = prop ? content(prop)[0] : undefined;
        return t ? this.arg(t, 'Selector', ctx) : undefined;
      })();
      if (sel && 'literal' in sel) selector = sel.literal;
      else if (sel) this.add(at, 'converted', displayName, `${name}: the window selector is the expression ${sel.expr.slice(0, 200)}, which is not evaluated: the steps find their elements in any window of the app`);
    }
    const fileForSap = card ? card.filePath : this.arg(el, 'FileName', ctx);
    if (this.isSap(selector, fileForSap && 'literal' in fileForSap ? fileForSap.literal : '')) return this.desktopActivity(el, ctx);
    const read = this.desktopRead(selector);
    if (read.kind === 'untranslated') {
      this.add(at, 'untranslated', displayName, `${name}: ${read.reason}`);
      return [];
    }
    const window = read.kind === 'uia' || read.kind === 'window' ? read.window : undefined;
    if (read.kind === 'uia' || read.kind === 'window') for (const issue of read.issues) this.add(at, 'converted', displayName, issue);
    const fileVal = card ? card.filePath : this.arg(el, 'FileName', ctx);
    const argsVal = card ? card.args : this.arg(el, 'Arguments', ctx);
    const launch = card ? card.launch : name === 'OpenApplication';
    let exe = window?.exe;
    if (fileVal && 'literal' in fileVal) {
      const file = fileVal.literal.trim().replace(/^"|"$/g, '');
      const base = file.split(/[\\/]/).pop() ?? '';
      if (/\.exe$/i.test(base)) {
        exe = base;
        if (launch && base !== file) this.add(at, 'converted', displayName, `the app opens as ${base}: the desktop runner's policy names the path it runs (${file.slice(0, 200)})`);
      }
    } else if (fileVal && launch) {
      this.add(at, 'converted', displayName, `${name}: the app's path is the expression ${fileVal.expr.slice(0, 200)}, which is not evaluated: the steps open ${exe ?? 'the app the window selector names'}`);
    }
    const out: Item[] = [];
    const scopeName = displayName;
    if (launch && exe) {
      let args = argsVal && 'literal' in argsVal && argsVal.literal.trim() ? [argsVal.literal.trim()] : undefined;
      if (args && CREDENTIAL_FIELD.test(args[0])) {
        // A command line that passes a password is never imported.
        if (args[0].trim().length >= 4) this.desktopTypedSecrets.push(args[0]);
        this.add(at, 'secret', displayName, 'the app\'s arguments look like they carry a password or a secret, so they were not imported: pass the sign-in through steps that type run variables instead');
        args = undefined;
      } else if (args) this.add(at, 'converted', displayName, 'the app\'s arguments became one argument (app.args): check them, and list them in the runner\'s policy (allowedArgs)');
      else if (argsVal && 'expr' in argsVal) this.add(at, 'untranslated', displayName, `the app's arguments are the expression ${argsVal.expr.slice(0, 200)}, which is not evaluated: add them to app.args by hand`);
      out.push({ t: 'desktop', event: { at, kind: 'launch', exe, ...(args ? { args } : {}), ...(window ? { window } : {}), label: displayName }, scope: scopeName });
    }
    if (window) out.push({ t: 'desktop', event: { at, kind: 'scope', window, label: displayName }, scope: scopeName });
    append(out, this.list(this.body(el), { ...ctx, app: { ...(window ? { window } : {}), ...(exe ? { exe } : {}), name: scopeName }, card: undefined }));
    return out;
  }

  /** The activity's UI Automation target: its selector's path in its own window, else the scope's; or why there is none. */
  private desktopTarget(el: XmlNode, ctx: Ctx): { target?: UiaTarget; problem?: string; sap?: true; issues: string[]; hints: string[] } {
    const { full, scope, problem } = this.desktopSelectors(el, ctx);
    if (problem) return { problem, issues: [], hints: [] };
    const read: DesktopSelectorRead = full !== undefined ? this.desktopRead(full) : { kind: 'none' };
    const scopeRead: DesktopSelectorRead = scope !== undefined ? this.desktopRead(scope) : { kind: 'none' };
    if (read.kind === 'sap' || scopeRead.kind === 'sap') return { sap: true, issues: [], hints: [] };
    if (read.kind === 'untranslated') return { problem: read.reason, issues: [], hints: read.hints };
    if (scopeRead.kind === 'untranslated') return { problem: scopeRead.reason, issues: [], hints: scopeRead.hints };
    if (read.kind === 'none') return { problem: full === undefined ? 'the activity has no target the import can read' : 'the selector names no desktop element (it is not a <wnd>, <uia> or <ctrl> selector)', issues: [], hints: [] };
    if (read.kind === 'window') return { problem: 'the selector names only a window, not an element in it', issues: read.issues, hints: read.hints };
    const scopeWindow = scopeRead.kind === 'uia' || scopeRead.kind === 'window' ? scopeRead.window : undefined;
    const window = read.window ?? scopeWindow ?? ctx.app?.window;
    return { target: { ...(window ? { window: { ...window } } : {}), path: read.path }, issues: read.issues, hints: read.hints };
  }

  /** The run variable an expression names (`[in_Company]` → in_Company), or undefined when it is not a plain variable. */
  private desktopVar(expr: string): string | undefined {
    if (!IDENT.test(expr)) return undefined;
    return varKey(expr, this.opts.vars) ?? expr;
  }

  /**
   * A desktop Extract Table Data (NExtractData, classic ExtractData) on one table, grid or list as a readTable event:
   * its own target (the table) in its window, `as` from its output variable. No row limit is written (the step's
   * default, 5000) and UiPath's column selection is not imported; the note says both. Paging was refused before.
   * ExtractMetadata is read only to say in the note that credential-like columns come back empty; none of it is kept.
   */
  private desktopTable(el: XmlNode, ctx: Ctx, target: UiaTarget, issues: string[]): Item[] {
    const name = local(el.name);
    const displayName = displayOf(el);
    const at = this.at(el, ctx);
    const label = intentLabel(el.attrs.DisplayName ?? '');
    const own = target.path[target.path.length - 1];
    if (!own?.controlType || !TABLE_CONTROL_TYPES.has(own.controlType)) {
      this.add(at, 'untranslated', displayName, `${name}: ${TABLE_NOT_ONE}`);
      return [];
    }
    // The table's own conditions as UiPath wrote them, or no step: a condition left out (an idx, a wildcard, a
    // variable) may let the step read another table. What the window lost is reported as for every step.
    const lost = issues.find((i) => !i.startsWith('the window'));
    if (lost) {
      this.add(at, 'untranslated', displayName, `${name}: ${TABLE_NOT_EXACT(lost)}`);
      return [];
    }
    for (const issue of issues) this.add(at, 'converted', label || displayName, issue);
    const out = ['ExtractedData', 'DataTable'].map((k) => this.arg(el, k, ctx)).find((v) => v && 'expr' in v && IDENT.test(v.expr));
    const as = out && 'expr' in out ? out.expr : '';
    const hidden = credentialColumns(this.lit(el, 'ExtractMetadata', ctx) ?? '');
    this.add(at, 'converted', label || displayName, `${name}: ${TABLE_NOTE}${hidden ? TABLE_HIDDEN_NOTE : ''}`);
    return [{ t: 'desktop', event: { at, kind: 'readTable', target, label, as }, scope: ctx.app?.name ?? displayName }];
  }

  /**
   * One desktop activity (Click, Type Into, Type Secure Text, Select Item, Check, Send Hotkey, Get Text) as a desktop
   * event, and an Extract Table Data as a readTable event (desktopTable). Anything it cannot translate is a report item
   * and no step, so the desktop sequence around it stays whole.
   */
  private desktopUi(el: XmlNode, ctx: Ctx): Item[] {
    const name = local(el.name);
    const displayName = displayOf(el);
    const at = this.at(el, ctx);
    const label = intentLabel(el.attrs.DisplayName ?? '');
    const scope = ctx.app?.name ?? displayName;
    const item = (event: DesktopEvent): Item => ({ t: 'desktop', event, scope });
    const skip = (kind: ImportItem['kind'], reason: string, notNeeded = false): Item[] => { this.add(at, kind, displayName, `${name}: ${reason}`, notNeeded); return []; };

    if (/^(CV|N?Image|Ocr|N?FindImage|ClickImage|ClickText|ClickOCRText|HoverImage)/.test(name) || /Image$|OCR/.test(name)) {
      return skip('untranslated', 'the target is found by image, OCR or computer vision, which UI Automation cannot read: rebuild this step on the app\'s elements');
    }
    const isClick = name === 'NClick' || name === 'Click' || name === 'DoubleClick';
    const isType = name === 'NTypeInto' || name === 'TypeInto' || name === 'TypeSecureText' || name === 'SetText' || name === 'NSetText';
    const isSelect = name === 'NSelectItem' || name === 'SelectItem';
    const isCheck = name === 'NCheck' || name === 'Check';
    const isHotkey = HOTKEYS.has(name);
    const isRead = name === 'NGetText' || name === 'GetText' || name === 'GetValue' || name === 'GetFullText' || name === 'GetVisibleText';
    const isTable = name === 'NExtractData' || name === 'ExtractData';
    if (!isClick && !isType && !isSelect && !isCheck && !isHotkey && !isRead && !isTable) {
      const inner = this.body(el).length;
      return skip('untranslated', `this activity has no desktop step equivalent in this release${inner ? `: the ${inner === 1 ? '1 activity' : `${inner} activities`} inside ${inner === 1 ? 'was' : 'were'} not imported` : ''}`);
    }
    const hasTarget = el.children.some((c) => isProperty(c) && propertyName(c) === 'Target') || el.attrs.Selector !== undefined;
    const t = isHotkey && !hasTarget ? { issues: [], hints: [] as string[] } : this.desktopTarget(el, ctx);
    if ('sap' in t && t.sap) return this.desktopActivity(el, ctx);
    // A table read that cannot be one readTable step stays untranslated, whatever the reason: never a partial read.
    if (isTable && extractPages(el)) return skip('untranslated', TABLE_PAGES);
    if ('problem' in t && t.problem) return skip(isTable || /image|computer vision|Java|remote desktop|mixes/.test(t.problem) ? 'untranslated' : 'dropped', t.problem);
    const target = 'target' in t ? t.target : undefined;
    if (isTable) return target ? this.desktopTable(el, ctx, target, t.issues) : skip('untranslated', 'the activity has no target the import can read');
    for (const issue of t.issues) this.add(at, 'converted', label || displayName, issue);

    if (isHotkey) {
      const read = this.chords(el, ctx);
      if ('error' in read) return skip('untranslated', read.error);
      return read.chords.map((chord) => item({ at, kind: 'key', ...(target ? { target } : {}), label: '', chord }));
    }
    if (!target) return skip('dropped', 'the activity has no target the import can read');
    if (isClick) {
      const button = (this.lit(el, 'MouseButton', ctx) ?? '').toLowerCase();
      const modifiers = (this.lit(el, 'KeyModifiers', ctx) ?? '').toLowerCase();
      if (button && !/left/.test(button)) return skip('untranslated', `a ${button.replace(/^btn_/, '')}-button click is not a desktop step (desktop steps click with the left button): rebuild this step by hand`);
      if (modifiers && modifiers !== 'none') return skip('untranslated', `a click with ${modifiers} held down is not a desktop step: rebuild this step by hand`);
      const double = name === 'DoubleClick' || (this.lit(el, 'ClickType', ctx) ?? '').toLowerCase().includes('double');
      return [item({ at, kind: 'click', target, label, ...(double ? { double: true as const } : {}) })];
    }
    if (isCheck) {
      const action = (this.lit(el, 'Action', ctx) ?? 'Check').toLowerCase();
      if (action === 'toggle') this.add(at, 'converted', label || displayName, 'Toggle became Check: change the step to unchecked if the box should be cleared');
      return [item({ at, kind: 'check', target, label, checked: action !== 'uncheck' })];
    }
    if (isRead) {
      const out = ['Value', 'Text', 'TextString', 'Result'].map((k) => this.arg(el, k, ctx)).find((v) => v && 'expr' in v && IDENT.test(v.expr));
      const as = out && 'expr' in out ? out.expr : '';
      return [item({ at, kind: 'read', target, label, as })];
    }
    if (isSelect) {
      const v = this.arg(el, 'Item', ctx);
      if (v && 'literal' in v && v.literal !== '') return [item({ at, kind: 'select', target, label, option: v.literal })];
      const varName = v && 'expr' in v ? this.desktopVar(v.expr) : undefined;
      if (varName) {
        this.noteStart(varName, (v as { expr: string }).expr, ctx);
        this.add(at, 'converted', label || displayName, `the item is the UiPath variable ${varName}: the step chooses {{var.${varName}}}; set ${varName} in Run steps → Variables`);
        return [item({ at, kind: 'select', target, label, option: `{{var.${varName}}}` })];
      }
      return skip('untranslated', v && 'expr' in v ? `the item is the expression ${v.expr.slice(0, 200)}, which is not evaluated: choose the item in the step by hand` : 'the activity chooses no item');
    }

    // Typing. A secure value, a credential's password or a password-like field never carries a value: a run variable.
    const fieldHints = [...t.hints, displayName].join(' ');
    const passwordField = CREDENTIAL_FIELD.test(fieldHints);
    const secureProp = name === 'TypeSecureText' || el.attrs.SecureText !== undefined || el.children.some((c) => isProperty(c) && propertyName(c) === 'SecureText');
    const secret = (varName: string, source: string): Item[] => {
      this.secretVars.add(varName.toLowerCase());
      this.secretVarNames.add(varName);
      this.add(at, 'secret', label || displayName,
        `${source} is never imported: the step types the run variable {{var.${varName}}}. Supply ${varName} in Run steps → Options → Variables from a secret source (an n8n external secret, or a node that reads your vault), never as plain text in the workflow; the run masks typed values in its messages and logs, and the runner never returns a password field's value`);
      return [item({ at, kind: 'fill', target, label, value: `{{var.${varName}}}` })];
    };
    if (secureProp) {
      const v = this.arg(el, 'SecureText', ctx);
      const varName = (v && 'expr' in v ? this.desktopVar(v.expr) : undefined) ?? 'password';
      return secret(varName, v && 'expr' in v && IDENT.test(v.expr) ? `the secure text (${v.expr.slice(0, 80)})` : 'the secure text');
    }
    const val = this.arg(el, 'Text', ctx);
    if (val && 'literal' in val) {
      const { text, enter } = specialKeys(val.literal);
      if (text !== val.literal) this.add(at, 'converted', label || displayName, 'special keys typed with the text ([k(…)]) were removed from it');
      const out: Item[] = [];
      if (passwordField && text !== '') {
        if (text.trim()) this.desktopTypedSecrets.push(text);
        append(out, secret('password', 'a value typed into a password field'));
      } else if (isSaveField(target)) {
        const file = text.split(/[\\/]/).pop() ?? '';
        if (file.includes('{')) return skip('untranslated', 'the typed file name holds a template, which the import does not carry into a save path: type {{$exportDir}}\\<file> by hand and add an expectFile step');
        if (!file.trim()) return skip('untranslated', 'the typed save path names no file: type {{$exportDir}}\\<file> by hand and add an expectFile step');
        this.add(at, 'converted', label || displayName, `the save path became {{$exportDir}}\\${file}: the app saves into the run's export folder, and the file comes back to n8n`);
        out.push(item({ at, kind: 'fill', target, label, value: `{{$exportDir}}\\${file}`, exportFile: file }));
      } else {
        out.push(item({ at, kind: 'fill', target, label, value: text }));
      }
      if (enter) out.push(item({ at, kind: 'key', target, label: '', chord: 'Enter' }));
      return out;
    }
    if (val && 'expr' in val) {
      if (isSaveField(target)) {
        const file = savePathFile(val.expr, ctx.csharp);
        if (!file) return skip('untranslated', `the save path is the expression ${val.expr.slice(0, 200)}, which the import cannot split into a folder and a literal file name: type {{$exportDir}}\\<file> into the field by hand and add an expectFile step`);
        this.add(at, 'converted', label || displayName, `the save path ${val.expr.slice(0, 200)} became {{$exportDir}}\\${file}: the app saves into the run's export folder instead of the folder variable, and the file comes back to n8n`);
        return [item({ at, kind: 'fill', target, label, value: `{{$exportDir}}\\${file}`, exportFile: file })];
      }
      const varName = this.desktopVar(val.expr);
      if (varName && (this.secretVars.has(val.expr.toLowerCase()) || passwordField || PASSWORD_NAME.test(varName))) return secret(varName, `the password (${val.expr.slice(0, 80)})`);
      if (varName) {
        this.noteStart(varName, val.expr, ctx);
        this.add(at, 'converted', label || displayName, `the typed text is the UiPath variable ${varName}: the step types {{var.${varName}}}; set ${varName} in Run steps → Variables`);
        return [item({ at, kind: 'fill', target, label, value: `{{var.${varName}}}` })];
      }
      // A password field's expression may hold a literal part of the password: never echoed.
      if (passwordField) return skip('untranslated', 'the text typed into this password field is an expression, which is not evaluated and never imported: type a run variable here by hand');
      return skip('untranslated', `the typed text is the expression ${val.expr.slice(0, 200)}, which is not evaluated: map it to a variable in the step by hand`);
    }
    return skip('dropped', 'the activity types no text', true);
  }

  /**
   * A TOTP activity is no step and no flow node (it never splits the browser steps around it). The variables it
   * writes (its arguments that are a bare variable, other than its secret) mark the fills typed from them as codes.
   */
  private totpActivity(el: XmlNode, ctx: Ctx): Item[] {
    const keys = new Set([...Object.keys(el.attrs), ...el.children.filter(isProperty).map(propertyName)]);
    for (const key of keys) {
      if (key.includes(':') || key.includes('.') || TOTP_INPUT.test(key)) continue;
      const v = this.arg(el, key, ctx);
      if (v && 'expr' in v && IDENT.test(v.expr)) this.totpOutputs.add(v.expr.toLowerCase());
    }
    this.add(this.at(el, ctx), 'converted', displayOf(el), `${local(el.name)}: a one-time code is never imported: the sign-in types a fresh code from the RPA Site Login's authenticator secret (TOTP), or from the One-Time Code Workflow when one is set`);
    return [];
  }

  private invoke(el: XmlNode, ctx: Ctx): Item[] {
    const file = this.arg(el, 'WorkflowFileName', ctx);
    if (!file || 'expr' in file) return this.untranslated(el, ctx, file ? `the workflow file is the expression ${file.expr.slice(0, 200)}, which is not evaluated` : 'it names no workflow file');
    const wanted = normPath(file.literal);
    const shown = wanted ? file.literal.replace(/\\/g, '/').replace(/^(\.\/)+/, '') : file.literal;
    if (this.project.single) return this.untranslated(el, ctx, `${shown} is not in the import: import the project folder as a zip`);
    const dir = normPath(ctx.file).split('/').slice(0, -1).join('/');
    const key = this.project.files.has(wanted) ? wanted : dir && this.project.files.has(normPath(`${dir}/${file.literal}`)) ? normPath(`${dir}/${file.literal}`) : undefined;
    if (!key) return this.untranslated(el, ctx, `${shown} is not in the project archive`);
    const target = this.project.files.get(key)!;
    if (ctx.stack.includes(key)) {
      const chain = [...ctx.chain, target.path].join(' → ');
      this.add(this.at(el, ctx), 'error', WHAT, `the workflows invoke each other in a cycle (${chain}): the repeated invoke was not followed`);
      return this.untranslated(el, ctx, `the invoke would repeat a workflow already running (a cycle): ${chain}`);
    }
    if (ctx.stack.length > MAX_INVOKE_DEPTH) {
      this.add(this.at(el, ctx), 'error', WHAT, `invoked workflows are nested deeper than ${MAX_INVOKE_DEPTH} levels (${target.path}): it was not followed`);
      return this.untranslated(el, ctx, `invoked workflows are nested deeper than ${MAX_INVOKE_DEPTH} levels`);
    }
    const parsed = this.parse(key);
    if (!parsed) return this.untranslated(el, ctx, `${target.path} cannot be read: see the report`);
    return this.workflow(key, parsed, { ...ctx, file: target.path, stack: [...ctx.stack, key], chain: [...ctx.chain, target.path] }, this.bindings(el, ctx));
  }

  /**
   * What an invoke passes to the invoked workflow's In and InOut arguments, by lower-case name: a literal, the start value
   * of a variable or argument of the invoking file it names, or null (an expression, which is not evaluated).
   */
  private bindings(el: XmlNode, ctx: Ctx): Map<string, string | null> {
    const out = new Map<string, string | null>();
    const prop = el.children.find((c) => isProperty(c) && propertyName(c) === 'Arguments');
    for (const arg of prop?.children ?? []) {
      const name = arg.attrs['x:Key'];
      if (!name || !/^(In|InOut)Argument$/.test(local(arg.name))) continue;
      const v = elementValue(arg, ctx.csharp);
      out.set(name.toLowerCase(), !v ? null : 'literal' in v ? v.literal : IDENT.test(v.expr) ? ctx.values?.get(v.expr.toLowerCase()) ?? null : null);
    }
    return out;
  }

  /** Notes the start value a run variable has where a step types or chooses it (`expr`, the UiPath name it was). */
  private noteStart(varName: string, expr: string, ctx: Ctx): void {
    const v = ctx.values?.get(expr.toLowerCase());
    if (v === undefined) return;
    const had = this.startValues.get(varName);
    this.startValues.set(varName, had === undefined || had === v ? v : null);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Blocks that wrap other activities: their UI activities are imported as if the block were not there, and the block is
  // reported once, saying what that changes.

  /** The activities in `els`, walked, and how many of them are in this workflow file (Sequences aside). */
  private walkCount(els: XmlNode[], ctx: Ctx): { items: Item[]; n: number } {
    const before = this.walkedIn.get(ctx.file) ?? 0;
    const items = this.list(els, ctx);
    return { items, n: (this.walkedIn.get(ctx.file) ?? 0) - before };
  }

  /**
   * How many activities `els` hold (`n`), and how many of them do more than log or comment (`work`), without walking
   * them (for a body that is not imported). Charged against MAX_WALK.
   */
  private countIn(els: XmlNode[]): { n: number; work: number } {
    let n = 0;
    let work = 0;
    let visits = 0;
    const stack = [...els];
    while (stack.length) {
      const el = stack.pop()!;
      visits++;
      const prefix = prefixOf(el.name);
      if (prefix === 'x' || prefix === 'mc') continue;
      if (isProperty(el)) {
        if (NESTED_PROPS.has(propertyName(el)) && local(el.name).split('.').length === 2) append(stack, el.children);
        continue;
      }
      const name = local(el.name);
      if (!STRUCTURE.has(name)) {
        n++;
        if (!HOUSEKEEPING.has(name)) work++;
      }
      if (name !== 'CommentOut') append(stack, el.children);
    }
    this.spend(visits);
    return { n, work };
  }

  /** Adds a report item at `mark`, so that a block's item comes before the items of what it holds. */
  private insert(mark: number, at: string, kind: ImportItem['kind'], what: string, reason: string): ImportItem {
    const item: ImportItem = { at, kind, what, reason };
    this.report.items.splice(mark, 0, item);
    return item;
  }

  /** The element an Element Exists or a Check App State looks at, as a browser or a desktop target; or why there is none. */
  private elementCondition(el: XmlNode, ctx: Ctx): ElementCond | { problem: string } {
    const at = this.at(el, ctx);
    if (ctx.desktop) return { problem: 'the element is in SAP GUI for Windows' };
    if (ctx.app || this.desktopKind(el, ctx) === 'desktop') {
      const t = this.desktopTarget(el, ctx);
      if (t.sap) return { problem: 'the element is in SAP GUI for Windows' };
      if (!t.target) return { problem: t.problem ?? 'the activity has no target the import can read' };
      for (const issue of t.issues) this.add(at, 'converted', displayOf(el), issue);
      return { surface: 'desktop', target: t.target, name: targetName(t.target) };
    }
    const t = this.target(el, ctx);
    if (t.desktop) return { problem: 'the element is in a desktop application' };
    if (!t.candidates.length) return { problem: t.problem ?? 'the selector names no web element' };
    for (const issue of t.issues) this.add(at, 'converted', displayOf(el), issue);
    return { surface: 'browser', candidates: t.candidates, name: nameOfCandidate(t.candidates[0]) };
  }

  /**
   * The branches' items with the condition on each step, in the order given, or undefined when a branch holds anything
   * but UI activities of the condition's own kind (browser or desktop) that may carry one, or a step already has one.
   * Desktop steps can only run when an element shows: a desktop branch for "does not show" must be empty.
   */
  private gate(cond: ElementCond, branches: { items: Item[]; shows: boolean }[]): Item[] | undefined {
    const all = branches.flatMap((b) => b.items);
    if (cond.surface === 'browser') {
      if (!all.every((i) => i.t === 'event' && GATED_EVENTS.has(i.event.kind) && !('when' in i.event && i.event.when))) return undefined;
      // The candidates are shared, as one selector's are between the events that use it.
      return branches.flatMap((b) => b.items.map((i): Item => {
        const it = i as Extract<Item, { t: 'event' }>;
        return { ...it, event: { ...it.event, when: b.shows ? { visible: cond.candidates } : { hidden: cond.candidates } } as ImportEvent };
      }));
    }
    if (!all.every((i) => i.t === 'desktop' && i.event.kind !== 'launch' && i.event.kind !== 'scope' && !('when' in i.event && i.event.when))) return undefined;
    if (branches.some((b) => !b.shows && b.items.length)) return undefined;
    return all.map((i): Item => {
      const it = i as Extract<Item, { t: 'desktop' }>;
      return { ...it, event: { ...it.event, when: cond.target } as DesktopEvent };
    });
  }

  /** An If: an n8n If, or its branches' steps with conditions when it tests an Element Exists' answer. */
  private ifActivity(el: XmlNode, ctx: Ctx): Item[] {
    const displayName = displayOf(el);
    const cond = this.arg(el, 'Condition', ctx);
    const mark = this.report.items.length;
    const then = this.walkCount(this.body(el, new Set(['Then'])), ctx);
    const other = this.walkCount(this.body(el, new Set(['Else'])), ctx);
    const test = cond && 'expr' in cond ? /^(not\s+|!\s*)?\(?\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)?$/i.exec(cond.expr.trim()) : null;
    const found = test ? this.exists.get(`${ctx.file}\u0000${test[2].toLowerCase()}`) : undefined;
    if (test && found) {
      const shows = !test[1];
      const flat = this.gate(found.cond, [{ items: then.items, shows }, { items: other.items, shows: !shows }]);
      if (flat) {
        found.item.kind = 'converted';
        found.item.reason = `ElementExists: it became the condition of the steps in ${displayName}`;
        const said = conditionText(found.label, [{ name: 'Then', n: then.n, shows }, { name: 'Else', n: other.n, shows: !shows }]);
        this.insert(mark, this.at(el, ctx), 'converted', displayName, `If: it tests ${test[2]}, the answer of ${found.displayName}: ${said}. ${EACH_STEP_CHECKS}${signsIn(flat)}`);
        return flat;
      }
    }
    return [{ t: 'if', expression: textOf(cond), displayName, then: then.items, else: other.items }];
  }

  /**
   * An Element Exists whose answer goes to a plain variable, on an element the import can read: no step and no flow node
   * by itself. An If on that variable makes it its steps' condition; until one does, it is reported as not translated.
   * Undefined (the activity is handled as before) when the import cannot read it.
   */
  private elementExists(el: XmlNode, ctx: Ctx): Item[] | undefined {
    const out = this.arg(el, 'Exists', ctx);
    if (!out || !('expr' in out) || !IDENT.test(out.expr)) return undefined;
    const cond = this.elementCondition(el, ctx);
    if ('problem' in cond) return undefined;
    const displayName = displayOf(el);
    const label = elementLabel(el.attrs.DisplayName ?? '') || cond.name || 'the element';
    const item: ImportItem = {
      at: this.at(el, ctx), kind: 'untranslated', what: displayName,
      reason: `${local(el.name)}: it checks whether ${label} shows and keeps the answer in ${out.expr}, which no If here turns into a condition on its steps (an If on ${out.expr} alone, whose branches hold only UI activities, would): add the check to the steps by hand`,
    };
    this.report.items.push(item);
    this.exists.set(`${ctx.file}\u0000${out.expr.toLowerCase()}`, { cond, item, displayName, label });
    return [];
  }

  /**
   * A Check App State: "Target appears" runs only when its element shows and "Target does not appear" only when it does
   * not, as conditions on their steps. When the import cannot read the element, or the steps cannot carry the condition,
   * it is an n8n If whose condition the person fills in: never steps that run unconditionally without saying so.
   */
  private checkState(el: XmlNode, ctx: Ctx): Item[] {
    const name = local(el.name);
    const displayName = displayOf(el);
    const at = this.at(el, ctx);
    const mark = this.report.items.length;
    const cond = this.elementCondition(el, ctx);
    const yes = this.walkCount(this.body(el, new Set(['IfExists'])), ctx);
    const no = this.walkCount(this.body(el, new Set(['IfNotExists'])), ctx);
    const mode = CHECK_MODES.map((k) => el.attrs[k]).find((v) => v !== undefined && !/^(element|target)?appears?$/i.test(v.trim()));
    let why: string;
    if ('problem' in cond) why = `the import cannot read which element it checks (${cond.problem})`;
    else if (mode !== undefined) why = 'it waits for something other than its element to appear';
    else {
      const flat = this.gate(cond, [{ items: yes.items, shows: true }, { items: no.items, shows: false }]);
      if (flat) {
        const label = elementLabel(el.attrs.DisplayName ?? '') || cond.name || 'the element';
        const said = conditionText(label, [{ name: '"Target appears"', n: yes.n, shows: true }, { name: '"Target does not appear"', n: no.n, shows: false }]);
        this.insert(mark, at, 'converted', displayName, `${name}: ${said}. ${EACH_STEP_CHECKS}${signsIn(flat)}`);
        return flat;
      }
      why = cond.surface === 'desktop' && no.items.length
        ? 'desktop steps can run only when an element shows, not when it does not'
        : 'what it holds is more than UI activities in one browser or app';
    }
    this.insert(mark, at, 'converted', displayName, `${name}: ${why}, so it became an n8n If: fill in its condition in the workflow; until then the steps under "Target appears" run every time and those under "Target does not appear" never do`);
    return [{ t: 'if', expression: `${displayName}: the element shows`, displayName, then: yes.items, else: no.items }];
  }

  /** A Try Catch: its Try (and Finally) imported in order; each Catch reported as not imported, with what it holds. */
  private tryCatch(el: XmlNode, ctx: Ctx): Item[] {
    const at = this.at(el, ctx);
    const mark = this.report.items.length;
    const tried = this.walkCount(this.body(el, new Set(['Try'])), ctx);
    const out = tried.items;
    const catches = el.children.find((c) => isProperty(c) && propertyName(c) === 'Catches');
    for (const c of catches ? content(catches) : []) {
      const type = c.attrs['x:TypeArguments'] ?? 'Exception';
      const k = this.countIn([c]).n;
      this.add(at, 'untranslated', `Catch ${local(type)}`, `the catch branch${k ? ` (${activities(k)})` : ''} was not imported: give the n8n node an error output or the workflow an error workflow`);
    }
    const fin = this.walkCount(this.body(el, new Set(['Finally'])), ctx);
    append(out, fin.items);
    const finally_ = fin.n ? `, then the ${activities(fin.n)} in Finally` : '';
    this.insert(mark, at, 'converted', displayOf(el), `${local(el.name)}: its ${activities(tried.n)} in Try ${were(tried.n)} imported, in order${finally_}. When a step from Try fails, the run stops there: nothing in Catch${fin.n ? ' or Finally' : ''} runs`);
    return out;
  }

  /** A Switch: one n8n If per case, each testing the expression against the case, with Default after the last. */
  private switchCases(el: XmlNode, ctx: Ctx): Item[] {
    const displayName = displayOf(el);
    const expr = textOf(this.arg(el, 'Expression', ctx));
    const quoted = /String$/.test(el.attrs['x:TypeArguments'] ?? '');
    const mark = this.report.items.length;
    const isCase = (c: XmlNode) => !isProperty(c) && prefixOf(c.name) !== 'x' && prefixOf(c.name) !== 'mc';
    // Each case is one more If inside the last: the chain counts against the nesting limit, so the flow stays shallow.
    const inner = { ...ctx, nesting: ctx.nesting + el.children.filter(isCase).length };
    if (inner.nesting > MAX_NESTING) {
      this.add(this.at(el, ctx), 'error', WHAT, `the workflows are nested deeper than ${MAX_NESTING} elements once invoked workflows are followed and a Switch's cases are counted: the rest of this branch was not imported`);
      return [];
    }
    const cases: { key: string; items: Item[] }[] = [];
    let fallback: Item[] | undefined;
    for (const c of el.children) {
      if (isProperty(c)) {
        if (propertyName(c) === 'Default' && local(c.name).split('.').length === 2) fallback = this.list(this.body(el, new Set(['Default'])), inner);
        continue;
      }
      if (!isCase(c)) continue;
      cases.push({ key: c.attrs['x:Key'] ?? displayOf(c), items: this.list([c], inner) });
    }
    let tail: Item[] = fallback ?? [];
    for (let i = cases.length - 1; i >= 0; i--) {
      const { key, items } = cases[i];
      const value = quoted ? `"${key.replaceAll('"', '""')}"` : key;
      tail = [{ t: 'if', expression: `${expr} = ${value}`, displayName: cleanLabel(`${displayName}: ${key}`), then: items, else: tail }];
    }
    const keys = cases.map((c) => cleanLabel(c.key));
    const shownKeys = keys.length > 20 ? `${keys.slice(0, 20).join(', ')} and ${keys.length - 20} more` : keys.join(', ');
    this.insert(mark, this.at(el, ctx), 'converted', displayName, cases.length
      ? `Switch: each of its cases (${shownKeys}) became an n8n If on ${expr.slice(0, 200)}${fallback ? ', and Default comes after the last one' : ''}: fill in their conditions in the workflow; until then every run takes the first case`
      : 'Switch: it has no cases: its Default was imported, and runs every time');
    return tail;
  }

  /**
   * A Flowchart, followed from its start node, depth first: each node's activities once, a decision's True path before
   * its False path and a switch's Default before its cases. A decision or switch is reported (every run now takes all
   * of its paths); a step that leads back to one on the current path is reported as a loop.
   */
  private flowchart(el: XmlNode, ctx: Ctx): Item[] {
    // x:Name is unique in a workflow file, so the file's index (built once at parse) serves every Flowchart in it.
    const named = ctx.names;
    const deref = (node: XmlNode | undefined): XmlNode | undefined =>
      node && local(node.name) === 'Reference' && prefixOf(node.name) === 'x' ? named.get(node.text.trim()) ?? named.get(node.attrs.Name ?? '') : node;
    const prop = (node: XmlNode, p: string) => node.children.find((c) => isProperty(c) && propertyName(c) === p);
    const resolve = (holder: XmlNode | undefined): XmlNode | undefined => deref(holder ? content(holder)[0] : undefined);
    const out: Item[] = [];
    const seen = new Set<XmlNode>();
    const onPath = new Set<XmlNode>();
    const stack: { node: XmlNode; leave?: true }[] = [];
    const start = resolve(prop(el, 'StartNode'));
    if (start) stack.push({ node: start });
    while (stack.length) {
      const { node, leave } = stack.pop()!;
      if (leave) { onPath.delete(node); continue; }
      if (onPath.has(node)) {
        append(out, this.untranslated(node, ctx, 'the Flowchart loops back to an earlier step: rebuild the loop in n8n', 'Flowchart'));
        continue;
      }
      // Two paths that join: the node's activities are imported once, on the first path that reaches it.
      if (seen.has(node)) continue;
      seen.add(node);
      onPath.add(node);
      stack.push({ node, leave: true });
      const kind = local(node.name);
      let next: (XmlNode | undefined)[] = [];
      if (kind === 'FlowStep') {
        append(out, this.list(content(node), ctx));
        next = [resolve(prop(node, 'Next'))];
      } else if (kind === 'FlowDecision') {
        this.add(this.at(node, ctx), 'untranslated', displayOf(node), `${kind}: the decision was not imported: the activities on its True path, then those on its False path, were imported one after another, so every run does both. ${CHECK_THE_ORDER}`);
        next = [resolve(prop(node, 'True')), resolve(prop(node, 'False'))];
      } else if (kind === 'FlowSwitch') {
        this.add(this.at(node, ctx), 'untranslated', displayOf(node), `${kind}: the choice was not imported: the activities of each of its cases, Default first, were imported one after another, so every run does all of them. ${CHECK_THE_ORDER}`);
        next = [resolve(prop(node, 'Default')), ...content(node).map(deref)];
      } else {
        append(out, this.untranslated(node, ctx, 'a Flowchart node of this kind is not imported: rebuild it with an If', kind));
      }
      for (let i = next.length - 1; i >= 0; i--) if (next[i]) stack.push({ node: next[i]! });
    }
    return out;
  }

  /**
   * A State Machine (the standard project template is one): each state's entry, once, in the order of the states (from
   * the initial state along the transitions, depth first, then any state no transition reaches), each state its own
   * report item that names the steps it gave. Transitions, exits and triggers are not imported, and that is reported.
   */
  private stateMachine(el: XmlNode, ctx: Ctx): Item[] {
    const named = ctx.names;
    const deref = (node: XmlNode | undefined): XmlNode | undefined =>
      node && local(node.name) === 'Reference' && prefixOf(node.name) === 'x' ? named.get(node.text.trim()) : node;
    /** A state a property names: `P="{x:Reference name}"`, or an inline State or x:Reference in `<X.P>`. */
    const stateAt = (node: XmlNode, p: string): XmlNode | undefined => {
      const m = /^\{x:Reference\s+([^}\s]+)\s*\}$/.exec((node.attrs[p] ?? '').trim());
      if (m) return named.get(m[1]);
      const holder = node.children.find((c) => isProperty(c) && propertyName(c) === p);
      return deref(holder ? content(holder)[0] : undefined);
    };
    const transitions = (state: XmlNode): XmlNode[] => {
      const holder = state.children.find((c) => isProperty(c) && propertyName(c) === 'Transitions');
      return holder ? content(holder).filter((t) => local(t.name) === 'Transition') : [];
    };
    const states: XmlNode[] = [];
    const seen = new Set<XmlNode>();
    const visit = (from: XmlNode | undefined) => {
      const stack = [from];
      while (stack.length) {
        const s = stack.pop();
        if (!s || local(s.name) !== 'State' || seen.has(s)) continue;
        seen.add(s);
        states.push(s);
        const to = transitions(s).map((t) => stateAt(t, 'To'));
        for (let i = to.length - 1; i >= 0; i--) stack.push(to[i]);
      }
    };
    visit(stateAt(el, 'InitialState'));
    for (const c of content(el)) visit(deref(c));
    // A final state (End Process) comes last, whichever transition reaches it first: Studio saves the initial state's
    // failure transition, to the final state, before its success transition.
    const isFinal = (st: XmlNode) => (st.attrs.IsFinal ?? '').trim().toLowerCase() === 'true';
    states.sort((a, b) => Number(isFinal(a)) - Number(isFinal(b)));

    const total = states.length;
    const names = states.map((s) => displayOf(s));
    const order = names.length > 20 ? `${names.slice(0, 20).join(', ')} and ${names.length - 20} more` : names.join(', ');
    this.add(this.at(el, ctx), 'untranslated', displayOf(el), `${local(el.name)}: its transitions were not imported: the entry activities of its ${total === 1 ? 'one state were' : `${total} states were`} imported once each, one after another, in this order: ${order}. The steps never go back to an earlier state, as a state machine does to take the next transaction: check the order, and give the Run steps node one item per transaction in n8n`);
    const out: Item[] = [];
    states.forEach((state, i) => {
      const what = cleanLabel(`State "${displayOf(state)}"`);
      const item = this.insert(this.report.items.length, this.at(state, ctx), 'converted', what, '');
      const { items, n } = this.walkCount(this.body(state, new Set(['Entry'])), ctx);
      const ui = uiNames(items);
      const listed = ui.length > 10 ? `${ui.slice(0, 10).join(', ')} and ${ui.length - 10} more` : ui.join(', ');
      item.reason = ui.length ? `state ${i + 1} of ${total}: the steps from its entry (${activities(n)}): ${listed}` : `state ${i + 1} of ${total}: its entry (${activities(n)}) gave no UI steps`;
      append(out, items);
      // What only logs or comments is accounted for and not listed as left out, as logging is anywhere else.
      const exit = this.countIn(this.body(state, new Set(['Exit'])));
      if (exit.n && !exit.work) this.add(this.at(state, ctx), 'dropped', `${what}: Exit`, `its ${activities(exit.n)} only log or comment, which the steps do not need`, true);
      else if (exit.n) this.add(this.at(state, ctx), 'untranslated', `${what}: Exit`, `its ${activities(exit.n)} ${were(exit.n)} not imported: the steps run each state's entry only`);
      for (const t of transitions(state)) {
        const k = this.countIn(this.body(t, new Set(['Trigger', 'Action'])));
        const name = cleanLabel(`Transition "${displayOf(t)}"`);
        if (k.n && !k.work) this.add(this.at(t, ctx), 'dropped', name, `its trigger and action (${activities(k.n)}) only log or comment, which the steps do not need`, true);
        else if (k.n) this.add(this.at(t, ctx), 'untranslated', name, `its trigger and action (${activities(k.n)}) were not imported: the steps do not move between states`);
      }
    });
    return out;
  }

  /**
   * Turns walked items into flow nodes: each run of browser events is one sequence (a `browser` node), and any other
   * node ends it. A sequence that continues a card after another node opens the card's address again (its own browser).
   */
  private finish(items: Item[]): FlowNode[] {
    const nodes: FlowNode[] = [];
    let current: UiPathSequence | undefined;
    let desktop: DesktopSequence | undefined;
    for (const it of items) {
      if (it.t === 'desktop') {
        current = undefined;
        if (!desktop) {
          const number = ++this.numbered;
          desktop = { number, name: `${this.opts.name}-${number}`, displayName: it.scope, events: [], secretVariables: [] };
          this.desktopSequences.push(desktop);
          nodes.push({ kind: 'desktop', sequence: number, displayName: it.scope });
        }
        desktop.events.push(it.event);
        continue;
      }
      if (it.t === 'event') {
        desktop = undefined;
        if (!current) {
          const continued = it.cardId !== undefined && this.cardsWithSequence.has(it.cardId);
          const number = ++this.numbered;
          current = { name: `${this.opts.name}-${number}`, number, events: [], ...(it.cardId !== undefined ? { card: it.cardId, continued } : {}) };
          this.sequences.push(current);
          if (it.cardId !== undefined) this.cardsWithSequence.add(it.cardId);
          nodes.push({ kind: 'browser', sequence: number, displayName: it.card });
          if (continued && it.event.kind !== 'goto' && it.url) {
            const goto: ImportEvent = { at: it.event.at, kind: 'goto', url: it.url };
            current.events.push(goto);
            this.add(it.event.at, 'converted', describeEvent(goto), 'these browser activities continue after a step that is not in the browser: each part runs in its own browser, so this one opens the address again');
          }
        }
        current.events.push(it.event);
        continue;
      }
      current = undefined;
      desktop = undefined;
      if (it.t === 'node') nodes.push(it.node);
      else if (it.t === 'if') nodes.push({ kind: 'if', expression: it.expression, then: this.finish(it.then), else: this.finish(it.else), displayName: it.displayName });
      else nodes.push({ kind: 'forEach', expression: it.expression, body: this.finish(it.body), displayName: it.displayName });
    }
    return nodes;
  }
}

/** A variable name the import's Variables map (exactly, else ignoring case when only one matches). */
function varKey(name: string, vars: Record<string, string> | undefined): string | undefined {
  if (!vars) return undefined;
  if (Object.hasOwn(vars, name)) return name;
  const hits = Object.keys(vars).filter((k) => k.toLowerCase() === name.toLowerCase());
  return hits.length === 1 ? hits[0] : undefined;
}

/** Text without UiPath's special-key tokens (`[k(enter)]`, `[d(ctrl)]`, `[u(ctrl)]`); `enter` when it ends by pressing Enter. One scan. */
function specialKeys(text: string): { text: string; enter: boolean } {
  if (!text.includes('[k(') && !text.includes('[d(') && !text.includes('[u(')) return { text, enter: false };
  let out = '';
  let enter = false;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '[' && (text.startsWith('[k(', i) || text.startsWith('[d(', i) || text.startsWith('[u(', i))) {
      const close = text.indexOf(')]', i + 3);
      if (close > 0 && close - i < 40) {
        const key = text.slice(i + 3, close).toLowerCase();
        enter = text[i + 1] === 'k' && (key === 'enter' || key === 'return') && close + 2 === text.length;
        i = close + 2;
        continue;
      }
    }
    out += text[i];
    i++;
  }
  return { text: out, enter };
}

/** A variable whose name reads like a password. */
const PASSWORD_NAME = /pass(word|wd)?|pwd|secret|\bpin\b/i;

/**
 * A Windows Save or Export dialog's file name field: automation id 1001 (the common file dialog's edit box) or the name
 * "File name:", in a dialog window (class #32770) or a window whose title says save or export, or with no window known.
 */
function isSaveField(t: UiaTarget): boolean {
  const last = t.path[t.path.length - 1];
  const field = last.automationId === '1001' || /^file ?name:?$/i.test(last.name ?? '');
  if (!field) return false;
  const w = t.window;
  return !w || w.className === '#32770' || /save|export|speichern|enregistrer/i.test(w.title ?? w.titlePattern ?? '') || (w.title === undefined && w.titlePattern === undefined);
}

/**
 * The file name a save-path expression ends in, when the import can split it: `folder + "\\file.csv"` (or `&`),
 * `Path.Combine(folder, "file.csv")`, with any folder expression before it. undefined when the file part is not a
 * string literal or names no file.
 */
function savePathFile(expr: string, csharp: boolean): string | undefined {
  const e = expr.trim();
  let lit: string | undefined;
  const combine = /^(?:System\.IO\.)?Path\.Combine\((.+),\s*(@?"(?:[^"\\]|""|\\.)*")\s*\)$/s.exec(e);
  if (combine) lit = stringLiteral(combine[2], csharp);
  else {
    const concat = /[+&]\s*(@?"(?:[^"\\]|""|\\.)*")\s*$/s.exec(e);
    if (concat && concat.index > 0) lit = stringLiteral(concat[1], csharp);
  }
  if (lit === undefined) return undefined;
  const file = lit.split(/[\\/]/).pop() ?? '';
  return file.trim() && !file.includes('{') ? file : undefined;
}

/**
 * A Keyboard Shortcuts value (`[d(hk)][d(ctrl)][k(s)][u(ctrl)][u(hk)]`, or `[d(ctrl)]c[u(ctrl)]` with a plain character)
 * as canonical chords: `[d(x)]` holds a modifier down, `[u(x)]` lets it go, `[k(x)]` or a character presses a key with
 * the modifiers held (`hk` marks the shortcut and is ignored). A character with no modifier held types text, which is not
 * a shortcut; the text is never echoed.
 */
function shortcutChords(text: string): { chords: string[] } | { error: string } {
  const held: string[] = [];
  const chords: string[] = [];
  for (const m of text.slice(0, 1_000).matchAll(/\[([dku])\(([^()[\]]{1,20})\)\]|([^])/g)) {
    let key: string;
    if (m[3] !== undefined) {
      if (!held.length) return { error: 'it types text, which a Type Into does: only key chords become steps' };
      key = m[3];
    } else {
      const name = m[2].trim().toLowerCase();
      if (m[1] === 'd') { if (name !== 'hk' && !held.includes(name)) held.push(name); continue; }
      if (m[1] === 'u') { if (held.includes(name)) held.splice(held.indexOf(name), 1); continue; }
      key = m[2];
    }
    const c = canonicalChord(key, held.join(','));
    if ('error' in c) return c;
    chords.push(c.chord);
    if (chords.length > MAX_SHORTCUT_CHORDS) return { error: `the shortcut presses more than ${MAX_SHORTCUT_CHORDS} keys: add them as steps by hand` };
  }
  return chords.length ? { chords } : { error: 'the shortcut presses no key the import can read' };
}

/** The activity names its element by a selector or a reference (else it acts on whatever has the focus). */
function hasSelector(el: XmlNode): boolean {
  if (el.attrs.Selector !== undefined) return true;
  const prop = el.children.find((c) => isProperty(c) && propertyName(c) === 'Target');
  const t = prop ? content(prop)[0] : undefined;
  if (!t) return false;
  return ['FullSelectorArgument', 'Selector', 'Reference', 'FuzzySelectorArgument', 'SearchSteps', 'CVScreenId', 'ImageBase64'].some((k) => t.attrs[k] !== undefined && t.attrs[k] !== '{x:Null}')
    || t.children.some((c) => isProperty(c) && ['FullSelectorArgument', 'Selector'].includes(propertyName(c)));
}

/**
 * A Send Hotkey's key and modifiers (`Key="enter" KeyModifiers="Ctrl, Shift"`) as the step format's canonical chord: the
 * step format's own definition (steps/desktop-vocabulary.ts), shared with the parser.
 */
export { canonicalChord };
