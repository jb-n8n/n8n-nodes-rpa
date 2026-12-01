// Writes the templates' long expressions from their readable source files: `pnpm --filter n8n-nodes-rpa templates`.
//
// templates/*.json stay the files n8n loads and the source of everything else (nodes, positions, notes, stickies). Each
// parameter over 300 characters that holds {{ … }} has a source file in template-src/<template>/. This script folds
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
// apart from the piece's other words. Such a piece is used only as NAME(…), and only in source files and in pieces
// with parameters.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATES = join(ROOT, 'templates');
export const SOURCES = join(ROOT, 'template-src');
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

/** Writes out each call of a piece with parameters: NAME(x, y) becomes the piece's text with x and y in it. */
function filler(shapes) {
  if (!shapes.size) return (text) => text;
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
      const filled = args.map((a) => fill(a, within));
      const written = shape.replace(new RegExp(`\\b(?:${params.join('|')})\\b`, 'g'), (p) => filled[params.indexOf(p)]);
      out += text.slice(at, m.index) + fill(written, [...within, name]);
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

/** Every parameter of a workflow over LONG characters that holds {{ … }}, by node and path. */
export function longParameters(workflow) {
  const found = [];
  const walk = (v, path, node) => {
    if (typeof v === 'string') {
      if (v.length > LONG && v.includes('{{')) found.push({ node, parameter: path });
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, node));
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, node);
  };
  for (const n of workflow.nodes) walk(n.parameters, '', n.name);
  return found;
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

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const { template, file, before, after } of build()) {
    if (after === before) {
      console.log(`templates/${template}: unchanged`);
    } else {
      writeFileSync(file, after);
      console.log(`templates/${template}: written`);
    }
  }
}
