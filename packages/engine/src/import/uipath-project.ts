// Loads a UiPath project for the importer: a zipped project folder or a single .xaml, with the zip caps, the element
// budget and the Object Repository index. Split out of uipath.ts; the limits here are security-relevant.
import type { ImportReport } from './types.js';
import { readZipEntries, type ZipCaps } from '../steps/zip.js';
import { parseXml, type XmlNode } from './xml.js';

/** An upload larger than this is refused before anything is read. */
export const MAX_UIPATH_BYTES = 20 * 1024 * 1024;
/** Zip caps for a project: entries, bytes per accepted entry, bytes of all accepted entries. */
export const UIPATH_ZIP_CAPS: ZipCaps = { maxEntries: 2_000, perEntry: 4 * 1024 * 1024, total: 32 * 1024 * 1024 };

/** Elements parsed in the whole project (workflows and Object Repository elements together); each file is also capped at 200,000. */
export const MAX_PROJECT_ELEMENTS = 1_000_000;
const MAX_FILE_ELEMENTS = 200_000;

export const WHAT = 'UiPath project';

type Json = Record<string, unknown>;

/** A target the Object Repository holds: its selector and element type. */
interface RepoTarget { selector?: string; elementType?: string }

export interface Project {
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
export interface Parsed { root: XmlNode; elements: number; names: Map<string, XmlNode> }

/**
 * Parses within the project's element budget and counts what it parsed. `over` when the budget, not the file, was the
 * limit: the caller reports it against the project.
 */
export function parseCounted(text: string, budget: { left: number }): Parsed | { error: string; over: boolean } {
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
export const OVER_BUDGET = (file: string) => `the project's workflows and Object Repository have more than ${MAX_PROJECT_ELEMENTS.toLocaleString('en-US')} elements in all: ${file} was not read`;

/** A project path, normalised: forward slashes, no `.` segments, `..` resolved, lower case (Windows paths ignore case). */
export function normPath(p: string): string {
  const out: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/').toLowerCase();
}

// ---------------------------------------------------------------------------------------------------------------------
// The project

export function loadProject(data: Buffer | Uint8Array | string, report: ImportReport): Project | undefined {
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
