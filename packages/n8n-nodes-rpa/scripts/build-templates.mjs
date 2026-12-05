// Writes the templates' long expressions from their readable source files: `pnpm --filter n8n-nodes-rpa templates`.
//
// templates/*.json stay the files n8n loads and the source of everything else (nodes, positions, notes, stickies). Each
// expression parameter (an "=" first) over 300 characters that holds {{ … }} has a source file in template-src/<template>/. This script folds
// each source file and puts the result in place of that one JSON string in the template's text, so no other byte of
// the file changes. On a clean checkout it changes nothing. test/template-sources.test.ts checks that every source file
// folds to its parameter and that every long parameter has a source file.
//
// A source file starts with a header of // lines, two of which name the parameter (`// Node: <node name>` and
// `// Parameter: <path in the node's parameters>`, such as options.formTitle or conditions.conditions[0].leftValue),
// then one empty line. The rest, less the file's last line break, is the parameter's text. Outside {{ … }} it is the
// text as written, line breaks included: nothing is folded or dropped there.
//
// The fold rule, applied only inside {{ … }} (a block runs from {{ to the first }} after it, as in n8n):
//   1. a line whose text starts with // is a comment: it is dropped, with the line break before it;
//   2. every line break, with the spaces and tabs around it (and any empty lines), becomes one space, or nothing when
//      the line before ends in ( or [ or the line after starts with ) or ].
// So a comment sits on a line of its own, inside a block, and holds no {{ or }}.
//
// Shared pieces: template-src/snippets.js holds each piece once, as a line `const NAME =` followed by the piece on
// indented lines, the last of which ends in a `;` that is not part of the piece. A piece folds by the same rule (its
// lines are joined as inside a block, without the spaces at either end). Inside a block of a source file, or inside
// another piece, NAME as a whole word stands for the piece's folded text.
//
// A piece with parameters (`const NAME(a, b) =`) is a shape filled in at build time: inside a block of a source file,
// NAME(x, y) stands for the piece's text with each parameter (a whole word) replaced by its argument's text, so the
// template holds the shape written out, as if typed there. The arguments are split at the commas outside brackets and
// quotes (an argument holds no regular expression literal with a quote or a bracket in it), and may use NAME(…) and
// the other pieces. A parameter's name stands for the argument wherever it is a whole word in the piece: name it
// apart from the piece's other words. Each argument goes in within parentheses, and the written piece too (one
// identifier, number or string literal, or text already within one pair, goes in as it is), so each means what it
// means where it is written, whatever operator stands beside the parameter or the call; a
// parameter must therefore be a value in the piece: the build refuses one in a string, after a dot, as an object key
// or before =>, = , ++ or -- (checkShape). Such a piece is used only as NAME(…), and only in source files and in pieces
// with parameters.
//
// The step editor page: scripts/build-editor.mjs builds it from editor/, and this script writes it, as plain text, into
// the Step editor page node of RPA: Import and approve a bot (withEditorPage). test/step-editor.test.ts checks it.
//
// The package's version: written into every template (stampTemplate), from package.json, so nobody types it. Each
// template gets its stamp (nodes/Playwright/shipped-workflows.ts: { id, version } as the hidden parameter shippedWorkflow
// on every RPA node, or a sticky note named "RPA workflow" in a template without one), and a Code node's
// `const NODE_VERSION = '…';` gets the version too. Only those bytes change.
//
// What each released version shipped: setup/shipped-versions.json holds every template of each release from 0.2.0 on,
// as its git tag (v<version>) has it, by stamp id. The setup command compares a workflow in n8n with what its version
// shipped, to tell a shipped copy from one somebody changed (setup/sync.mts). This script adds a release once its tag is
// in the checkout, and never changes one it holds. A workflow that did not change since the release before (but for its
// stamp) is not written again. test/shipped-stamps.test.ts fails when a release in CHANGELOG.md below the package's
// version is missing, and, where the tags are in the checkout (as in the publish workflow), when a release differs from
// its tag.
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { Script } from 'node:vm';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEditorPage } from './build-editor.mjs';
import { compareVersions, SHIPPED_WORKFLOWS, stampOf, stampSticky, withStamp, SHIPPED_WORKFLOW_PARAMETER, SHIPPED_WORKFLOW_STICKY } from '../nodes/Playwright/shipped-workflows.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATES = join(ROOT, 'templates');
export const SOURCES = join(ROOT, 'template-src');
export const SHIPPED_VERSIONS = join(ROOT, 'setup', 'shipped-versions.json');
/** The package's version, as package.json gives it. */
export const packageVersion = () => JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
/** The length over which a parameter that holds {{ … }} has a source file. */
export const LONG = 300;

const read = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

/** Folds the inside of one {{ … }} block (see the rule above). */
function foldBlock(inner) {
  return inner
    .replace(/\n[ \t]*\/\/[^\n]*(?=\n)/g, '')
    .replace(/[ \t]*\n\s*/g, (gap, at, all) => ('(['.includes(all[at - 1]) || ')]'.includes(all[at + gap.length]) ? '' : ' '));
}

/**
 * The shared pieces of template-src/snippets.js, each folded but not yet expanded: `pieces` by name, and `shapes`
 * (the pieces with parameters) by name, each with its parameters and its text.
 */
function readSnippetFile(file) {
  const lines = read(file).split('\n');
  const pieces = new Map();
  const shapes = new Map();
  for (let i = 0; i < lines.length; i++) {
    const head = /^const ([A-Z][A-Z0-9_]*)(?:\(([a-z][A-Za-z0-9]*(?:, [a-z][A-Za-z0-9]*)*)\))? =$/.exec(lines[i]);
    if (!head) {
      if (lines[i] !== '' && !lines[i].startsWith('//')) throw new Error(`${file}:${i + 1}: expected a // comment, an empty line, "const NAME =" or "const NAME(a, b) ="`);
      continue;
    }
    const [, name, params] = head;
    const body = [];
    while (i + 1 < lines.length && /^[ \t]/.test(lines[i + 1])) body.push(lines[++i]);
    if (!body.length || !body[body.length - 1].endsWith(';')) throw new Error(`${file}: ${name} must end in ";" on its last indented line`);
    if (pieces.has(name) || shapes.has(name)) throw new Error(`${file}: ${name} is defined twice`);
    body[body.length - 1] = body[body.length - 1].slice(0, -1);
    const text = foldBlock(`\n${body.join('\n')}\n`).trim();
    if (params === undefined) pieces.set(name, text);
    else {
      const names = params.split(', ');
      for (const p of names) if (!new RegExp(`\\b${p}\\b`).test(text)) throw new Error(`${file}: ${name} does not use its parameter ${p}`);
      shapes.set(name, { params: names, text });
    }
  }
  if (shapes.size) {
    const shape = new RegExp(`\\b(?:${[...shapes.keys()].join('|')})\\b`);
    for (const [name, text] of pieces) if (shape.test(text)) throw new Error(`${file}: ${name} uses ${shape.exec(text)[0]}: only a source file or a piece with parameters may`);
  }
  return { pieces, shapes };
}

/** The shared pieces of template-src/snippets.js without parameters, by name, each folded but not yet expanded. */
export const readSnippets = (file = join(SOURCES, 'snippets.js')) => readSnippetFile(file).pieces;

/** The shared pieces of template-src/snippets.js with parameters, by name: their parameters and their folded text. */
export const readShapes = (file = join(SOURCES, 'snippets.js')) => readSnippetFile(file).shapes;

/**
 * The arguments of the call whose "(" is at `open` in `text`, each trimmed, and where the call ends (after its ")").
 * They are split at the commas outside brackets and quotes.
 */
function argumentsAt(text, open) {
  const args = [];
  let depth = 0;
  let quote = '';
  let start = open + 1;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (`'"\``.includes(c)) quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && depth > 0) depth--;
    else if (c === ')' || (c === ',' && depth === 0)) {
      args.push(text.slice(start, i).trim());
      if (c === ')') return { args, end: i + 1 };
      start = i + 1;
    } else if (')]}'.includes(c)) break;
  }
  throw new Error(`a call that does not close: ${text.slice(Math.max(0, open - 40), open + 40)}`);
}

/**
 * An argument written into a piece as it is: one identifier, one number or one string literal. Any other argument goes
 * in within parentheses, so that it keeps its meaning whatever stands around its parameter in the piece: without them
 * `a ? b : ''` put into `listLabel === '' ? x : y` would read `a ? b : ('' === '' ? x : y)`.
 */
const BARE = /^(?:[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$/;

/** Whether `text` is one parenthesized expression: its first "(" closes at its last character. */
function enclosed(text) {
  if (!text.startsWith('(')) return false;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (`'"\``.includes(c)) quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return i === text.length - 1;
  }
  return false;
}
/** Text as it goes into other text: as it is when BARE or enclosed, else within parentheses. */
const closed = (text) => (BARE.test(text) || enclosed(text) ? text : `(${text})`);

/**
 * Refuses a piece with parameters whose parameter stands where an argument within parentheses would not be an
 * expression, or would mean something else: in a string, after a dot (a property name), as an object key or
 * shorthand, before `=>`, `=`, `++` or `--`. Each parameter must be a value the piece reads.
 */
function checkShape(name, { params, text }) {
  const word = new RegExp(`\\b(?:${params.join('|')})\\b`, 'y');
  /** The parameter that starts at i, if one does. */
  const paramAt = (i) => {
    if (/[\w$]/.test(text[i - 1] ?? '')) return undefined;
    word.lastIndex = i;
    return word.test(text) ? text.slice(i, word.lastIndex) : undefined;
  };
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      else if (paramAt(i)) throw new Error(`${name}: its parameter ${paramAt(i)} is inside a string`);
      continue;
    }
    if (`'"\``.includes(c)) {
      quote = c;
      continue;
    }
    const p = paramAt(i);
    if (!p) continue;
    const after = text.slice(i + p.length).trimStart();
    // A spread (...p) takes a value; one dot reads a property.
    if (/(?<!\.\.)\.$/.test(text.slice(0, i).trimEnd())) throw new Error(`${name}: its parameter ${p} stands after a dot, as a property name`);
    const not = /^(=>|=(?!=)|\+\+|--)/.exec(after);
    if (not) throw new Error(`${name}: its parameter ${p} stands before ${not[1]}, not as a value`);
    i += p.length - 1;
  }
  // An object key or shorthand, or any other place where "(argument)" is not an expression, is no longer JavaScript.
  // Compiled only, never run.
  const written = text.replace(new RegExp(`\\b(?:${params.join('|')})\\b`, 'g'), '(rpaArgument)');
  try {
    new Script(`(${written});`);
  } catch (e) {
    throw new Error(`${name}: a parameter stands where an argument within parentheses is not a value (${e.message})`);
  }
}

/**
 * Writes out each call of a piece with parameters: NAME(x, y) becomes the piece's text with x and y in it, the piece
 * and each argument within parentheses (closed).
 */
function filler(shapes) {
  if (!shapes.size) return (text) => text;
  for (const [name, shape] of shapes) checkShape(name, shape);
  const names = [...shapes.keys()].join('|');
  const fill = (text, within = []) => {
    const calls = new RegExp(`\\b(${names})\\(`, 'g');
    let out = '';
    let at = 0;
    for (let m = calls.exec(text); m; m = calls.exec(text)) {
      const [call, name] = m;
      if (within.includes(name)) throw new Error(`${name} holds itself (${[...within, name].join(' → ')})`);
      const { params, text: shape } = shapes.get(name);
      const { args, end } = argumentsAt(text, m.index + call.length - 1);
      if (args.length !== params.length) throw new Error(`${name} takes ${params.length} arguments (${params.join(', ')}), not ${args.length}: ${text.slice(m.index, end)}`);
      const filled = args.map((a) => closed(fill(a, within)));
      const written = shape.replace(new RegExp(`\\b(?:${params.join('|')})\\b`, 'g'), (p) => filled[params.indexOf(p)]);
      // The piece within parentheses too, so that it is one value beside whatever stands around its call.
      out += text.slice(at, m.index) + closed(fill(written, [...within, name]));
      at = end;
      calls.lastIndex = end;
    }
    return out + text.slice(at);
  };
  return (text) => {
    const out = fill(text);
    const left = new RegExp(`\\b(?:${names})\\b`).exec(out);
    if (left) throw new Error(`${left[0]} has parameters: write it as ${left[0]}(…), in a source file or a piece with parameters`);
    return out;
  };
}

/** Replaces each piece's name (a whole word) with its text, the names inside a piece too. */
function expander(pieces) {
  if (!pieces.size) return (text) => text;
  const names = new RegExp(`\\b(?:${[...pieces.keys()].sort((a, b) => b.length - a.length).join('|')})\\b`, 'g');
  const expand = (text, within = []) => text.replace(names, (name) => {
    if (within.includes(name)) throw new Error(`snippet ${name} holds itself (${[...within, name].join(' → ')})`);
    return expand(pieces.get(name), [...within, name]);
  });
  return expand;
}

/**
 * Folds a source file's text (the part after its header): every {{ … }} block folded, the calls of its pieces with
 * parameters written out, and its names expanded.
 */
export function fold(text, pieces = new Map(), shapes = new Map()) {
  const expand = expander(pieces);
  const fill = filler(shapes);
  return text.replace(/\{\{([\s\S]*?)\}\}/g, (_, inner) => `{{${expand(fill(foldBlock(inner)))}}}`);
}

/** One source file: which parameter it is, and the parameter's text it folds to. */
export function readSource(file, pieces = readSnippets(), shapes = readShapes()) {
  const all = read(file);
  const end = all.indexOf('\n\n');
  const header = end < 0 ? [] : all.slice(0, end).split('\n');
  if (!header.length || !header.every((l) => l.startsWith('//'))) throw new Error(`${file}: expected a header of // lines, then one empty line`);
  const field = (name) => header.map((l) => new RegExp(`^// ${name}: (.+)$`).exec(l)?.[1]).find((v) => v !== undefined);
  const node = field('Node');
  const parameter = field('Parameter');
  if (!node || !parameter) throw new Error(`${file}: the header names no Node or no Parameter`);
  if (!all.endsWith('\n')) throw new Error(`${file}: expected a line break at the end`);
  return { file, node, parameter, text: fold(all.slice(end + 2, -1), pieces, shapes) };
}

/** Every source file, with the template it belongs to (template-src/<name>/ for templates/<name>.json). */
export function readSources() {
  const { pieces, shapes } = readSnippetFile(join(SOURCES, 'snippets.js'));
  // template-src/patterns/ is not a template's: scripts/build-patterns.mjs builds it.
  return readdirSync(SOURCES, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== 'patterns').sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((d) =>
    readdirSync(join(SOURCES, d.name)).filter((f) => f.endsWith('.js')).sort().map((f) => ({ template: `${d.name}.json`, ...readSource(join(SOURCES, d.name, f), pieces, shapes) })));
}

const pathOf = (parameter) => parameter.split(/\.|(?=\[)/).map((k) => (/^\[\d+\]$/.test(k) ? Number(k.slice(1, -1)) : k));

/** A node's parameter by its path (options.formTitle, conditions.conditions[0].leftValue). */
export function parameterAt(workflow, node, parameter) {
  const n = workflow.nodes.find((x) => x.name === node);
  if (!n) return undefined;
  return pathOf(parameter).reduce((v, k) => (v === null || typeof v !== 'object' ? undefined : v[k]), n.parameters);
}

/** Every expression parameter of a workflow over LONG characters that holds {{ … }}, by node and path. */
export function longParameters(workflow) {
  const found = [];
  const walk = (v, path, node) => {
    if (typeof v === 'string') {
      // Only an expression ("=" first): a plain text such as the step editor page is never evaluated.
      if (v.length > LONG && v.startsWith('=') && v.includes('{{')) found.push({ node, parameter: path });
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, node));
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, node);
  };
  for (const n of workflow.nodes) walk(n.parameters, '', n.name);
  return found;
}

/**
 * Where the step editor page goes (scripts/build-editor.mjs builds it): a plain text, never an expression, so n8n serves
 * the same bytes to every visit.
 */
export const EDITOR_PAGE = { template: 'import-and-approve-a-bot.json', node: 'Step editor page', parameter: 'responseBody' };
const EDITOR_TEMPLATE = join(TEMPLATES, EDITOR_PAGE.template);

/** The import template's text with the step editor page as built now in its node: only that JSON string changes. */
export async function withEditorPage(before, page) {
  const built = page ?? (await buildEditorPage());
  const old = parameterAt(JSON.parse(before), EDITOR_PAGE.node, EDITOR_PAGE.parameter);
  if (typeof old !== 'string') throw new Error(`templates/${EDITOR_PAGE.template} has no text parameter ${EDITOR_PAGE.parameter} on a node "${EDITOR_PAGE.node}"`);
  if (old === built) return { before, after: before };
  const needle = JSON.stringify(old);
  if (before.split(needle).length !== 2) throw new Error(`the step editor page's JSON string is not once in templates/${EDITOR_PAGE.template}`);
  return { before, after: before.replace(needle, () => JSON.stringify(built)) };
}

/** Each template that has source files: its text now, and its text with every folded source written in. */
export function build(sources = readSources()) {
  const seen = new Set();
  return [...new Set(sources.map((s) => s.template))].map((template) => {
    const file = join(TEMPLATES, template);
    const before = readFileSync(file, 'utf8');
    const workflow = JSON.parse(before);
    let after = before;
    for (const s of sources.filter((x) => x.template === template)) {
      const key = `${template}\u0000${s.node}\u0000${s.parameter}`;
      if (seen.has(key)) throw new Error(`${s.file}: a second source file for "${s.node}" ${s.parameter}`);
      seen.add(key);
      const old = parameterAt(workflow, s.node, s.parameter);
      if (typeof old !== 'string') throw new Error(`${s.file}: templates/${template} has no text parameter ${s.parameter} on a node "${s.node}"`);
      if (old === s.text) continue;
      const needle = JSON.stringify(old);
      const count = after.split(needle).length - 1;
      if (count !== 1) throw new Error(`${s.file}: the parameter's JSON string appears ${count} times in templates/${template}, not once`);
      after = after.replace(needle, () => JSON.stringify(s.text));
    }
    return { template, file, before, after };
  });
}

/**
 * Each value of a JSON text with where it is: { start, end } (end after its last character), and `keys` (an object's
 * values by key) or `items` (an array's). The text must be valid JSON.
 */
export function spans(text) {
  let i = 0;
  const space = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i])) i++;
  };
  const string = () => {
    const start = i++;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return JSON.parse(text.slice(start, i));
  };
  const value = () => {
    space();
    const start = i;
    if (text[i] === '{') {
      i++;
      const keys = new Map();
      space();
      if (text[i] === '}') return { start, end: ++i, keys };
      for (;;) {
        space();
        const key = string();
        space();
        i++; // :
        keys.set(key, value());
        space();
        if (text[i++] === '}') return { start, end: i, keys };
      }
    }
    if (text[i] === '[') {
      i++;
      const items = [];
      space();
      if (text[i] === ']') return { start, end: ++i, items };
      for (;;) {
        items.push(value());
        space();
        if (text[i++] === ']') return { start, end: i, items };
      }
    }
    if (text[i] === '"') {
      string();
      return { start, end: i };
    }
    while (i < text.length && !',}] \t\n\r'.includes(text[i])) i++;
    return { start, end: i };
  };
  return value();
}

/** The spaces at the start of the line `at` is on. */
const indentAt = (text, at) => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1))[0];
/** A value as JSON (two spaces a level), its lines after the first indented by `indent`. */
const jsonAt = (value, indent) => JSON.stringify(value, null, 2).split('\n').join(`\n${indent}`);

/**
 * A template's text with this stamp and version (see the top of this file): every other byte is kept. It checks that the
 * text it returns is the workflow withStamp makes, with NODE_VERSION set.
 */
export function stampTemplate(text, stamp) {
  const workflow = JSON.parse(text);
  const want = withStamp(workflow, stamp);
  const nodes = spans(text).keys.get('nodes');
  const edits = [];
  const rpa = workflow.nodes.flatMap((n, i) => (n.type === 'n8n-nodes-rpa.playwright' ? [i] : []));
  for (const i of rpa) {
    const parameters = nodes.items[i].keys.get('parameters');
    const value = want.nodes[i].parameters[SHIPPED_WORKFLOW_PARAMETER];
    const indent = `${indentAt(text, parameters.start)}  `;
    const had = parameters.keys.get(SHIPPED_WORKFLOW_PARAMETER);
    const last = [...parameters.keys.values()].at(-1);
    if (had) edits.push({ start: had.start, end: had.end, text: jsonAt(value, indent) });
    else if (last) edits.push({ start: last.end, end: last.end, text: `,\n${indent}${JSON.stringify(SHIPPED_WORKFLOW_PARAMETER)}: ${jsonAt(value, indent)}` });
    else edits.push({ start: parameters.start, end: parameters.end, text: `{\n${indent}${JSON.stringify(SHIPPED_WORKFLOW_PARAMETER)}: ${jsonAt(value, indent)}\n${indent.slice(2)}}` });
  }
  if (!rpa.length) {
    const at = workflow.nodes.findIndex((n) => n.type === 'n8n-nodes-base.stickyNote' && n.name === SHIPPED_WORKFLOW_STICKY);
    if (at >= 0) {
      const content = nodes.items[at].keys.get('parameters').keys.get('content');
      edits.push({ start: content.start, end: content.end, text: JSON.stringify(stampSticky(stamp)) });
    } else {
      const last = nodes.items.at(-1);
      const indent = indentAt(text, last.start);
      edits.push({ start: last.end, end: last.end, text: `,\n${indent}${jsonAt(want.nodes.at(-1), indent)}` });
    }
  }
  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  out = out.replace(/const NODE_VERSION = '[^'\\]*';/g, () => `const NODE_VERSION = '${stamp.version}';`);
  const check = JSON.parse(out);
  const wantText = JSON.stringify(want).replace(/const NODE_VERSION = '[^'\\]*';/g, () => `const NODE_VERSION = '${stamp.version}';`);
  if (JSON.stringify(check) !== wantText) throw new Error(`stamping a template went wrong (${stamp.id}): its JSON is not the stamped workflow`);
  return out;
}

/** Each template with its stamp: its text now, and its text stamped with this package's version. */
export function stamped(version = packageVersion()) {
  return Object.values(SHIPPED_WORKFLOWS).map(({ id, file }) => {
    const path = join(TEMPLATES, file);
    const before = readFileSync(path, 'utf8');
    return { template: file, file: path, before, after: stampTemplate(before, { id, version }) };
  });
}

/** The release versions from 0.2.0 on whose tag (v<version>, a pre-release too) this checkout has, oldest first; none outside git. */
export function taggedReleases() {
  try {
    return git('tag', '--list', 'v*').split('\n').map((t) => t.slice(1)).filter((v) => (compareVersions(v, '0.2.0') ?? -1) >= 0).sort((a, b) => compareVersions(a, b));
  } catch {
    return [];
  }
}
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });

/** The templates the tag v<version> has, by stamp id (one without a stamp, as up to 0.2.0, by its name or its name up to 0.2.0). */
export function releaseAt(version) {
  // templates/ as a path from the repository's root, as git names a tag's files.
  const folder = `${git('rev-parse', '--show-prefix').trim()}templates`;
  const byName = (name) => Object.values(SHIPPED_WORKFLOWS).find((w) => w.name === name || w.was === name)?.id;
  const release = {};
  for (const path of git('ls-tree', '--full-tree', '--name-only', `v${version}`, `${folder}/`).split('\n').filter((f) => f.endsWith('.json'))) {
    const workflow = JSON.parse(git('show', `v${version}:${path}`));
    const id = stampOf(workflow)?.id ?? byName(workflow.name);
    if (!id) throw new Error(`v${version}:${path}: not a shipped workflow this package knows (no stamp, and its name "${workflow.name}" is not in shipped-workflows.ts)`);
    release[id] = workflow;
  }
  return Object.fromEntries(Object.entries(release).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The file's text: one line per workflow, so that a new release is a few lines of the diff. */
const recordText = (file) => `{\n${Object.entries(file).map(([v, ws]) => `${JSON.stringify(v)}: {\n${Object.entries(ws).map(([id, w]) => `  ${JSON.stringify(id)}: ${JSON.stringify(w)}`).join(',\n')}\n}`).join(',\n')}\n}\n`;

/**
 * setup/shipped-versions.json with every release from 0.2.0 on whose tag this checkout has (releaseAt). A release it
 * holds already stays as it is. A workflow a release shipped as the release before it did, but for its stamp, is not
 * written again: the file names the release that holds it (releasesOf reads it back). Returns the text now and the
 * text to write. `at` reads a release's templates and `now` is the file's text (a test gives its own of both).
 */
export function shippedVersions(tags = taggedReleases(), at = releaseAt, now = readFileSync(SHIPPED_VERSIONS, 'utf8')) {
  const file = JSON.parse(now);
  for (const version of tags) {
    if (file[version]) continue;
    const before = Object.keys(file).filter((v) => compareVersions(v, version) < 0).sort((a, b) => compareVersions(a, b));
    const release = {};
    for (const [id, workflow] of Object.entries(at(version))) {
      // The latest earlier release that shipped this workflow, and the release whose line holds it.
      const last = before.filter((v) => file[v][id] !== undefined).at(-1);
      const holder = last === undefined ? undefined : typeof file[last][id] === 'string' ? file[last][id] : last;
      const same = holder !== undefined && isDeepStrictEqual(withStamp(file[holder][id], { id, version }), workflow);
      release[id] = same ? holder : workflow;
    }
    file[version] = release;
  }
  const sorted = Object.fromEntries(Object.entries(file).sort(([a], [b]) => compareVersions(a, b)));
  return { before: now, after: recordText(sorted) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const { template, file, before, after } of build()) {
    if (after === before) {
      console.log(`templates/${template}: unchanged`);
    } else {
      writeFileSync(file, after);
      console.log(`templates/${template}: written`);
    }
  }
  const page = await withEditorPage(readFileSync(EDITOR_TEMPLATE, 'utf8'));
  if (page.after === page.before) console.log(`templates/${EDITOR_PAGE.template}: step editor page unchanged`);
  else {
    writeFileSync(EDITOR_TEMPLATE, page.after);
    console.log(`templates/${EDITOR_PAGE.template}: step editor page written`);
  }
  for (const { template, file, before, after } of stamped()) {
    if (after === before) {
      console.log(`templates/${template}: stamp unchanged`);
    } else {
      writeFileSync(file, after);
      console.log(`templates/${template}: stamp written`);
    }
  }
  const versions = shippedVersions();
  if (versions.after === versions.before) console.log('setup/shipped-versions.json: unchanged');
  else {
    writeFileSync(SHIPPED_VERSIONS, versions.after);
    console.log('setup/shipped-versions.json: written');
  }
}
