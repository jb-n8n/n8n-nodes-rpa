// Shared by the guard tests in this folder (not a test file itself): the repository's test files, the workflows read as
// text, glob matching, and a line scanner for the skips and focus marks in test files.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const read = (path) => readFileSync(join(ROOT, path), 'utf8');

/** The repository's files: tracked, plus new files git does not ignore (so a file not yet added is seen locally). */
export function repositoryFiles() {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
  return [...new Set(out.split('\0').filter(Boolean))].filter((p) => existsSync(join(ROOT, p))).sort();
}

// What counts as a test file: named like one, or a script a workflow runs as a test.
export const TEST_FILE = [
  /\.(test|spec)\.[^/]+$/, // *.test.*, *.spec.*
  /Tests\.cs$/, // xUnit classes
  /\.(Tests|Scenario)\.csproj$/, // the desktop test projects: dotnet test <project>, dotnet <Name>.Scenario.dll
  /\.Tests\.ps1$/, // Pester
  /\.tftest\.hcl$/, // terraform test
  /\.bats$/,
  /(^|\/)tests?\/[^/]+\.sh$/, // test scripts: kind-e2e.sh, the chart's render.sh, the module's chart.sh, n8n-compat.sh
  /(^|\/)tests?\/[^/]*smoke[^/]*$/, // smoke scripts: desktop/installer/test/browser-smoke.mjs
];

// Files the patterns match that are not tests, with the reason.
export const NOT_TESTS = {
  'packages/engine/tsconfig.test.json': "the compiler settings the engine's tests are typechecked with",
  'packages/n8n-nodes-rpa/tsconfig.test.json': "the compiler settings the node's tests are typechecked with",
};

export const testFiles = () => repositoryFiles().filter((p) => TEST_FILE.some((re) => re.test(p)) && !(p in NOT_TESTS));

/** A string that matches itself in a RegExp. */
export const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

/**
 * A glob (*, **, ?, {a,b}) as a RegExp over whole repository paths. With `dot: false` a wildcard does not match a name
 * that starts with a dot, as Node's `node --test` globs do not.
 */
export function globToRegExp(glob, { dot = true } = {}) {
  const name = dot ? '[^/]' : '(?!\\.)[^/]';
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        re += `(?:${name}+/)*`;
      } else re += dot ? '.*' : `(?:${name}*(?:/${name}+)*)?`;
    } else if (c === '*') re += dot ? '[^/]*' : `(?:${name}[^/]*)?`;
    else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      re += `(?:${glob.slice(i + 1, end).split(',').map(escapeRegExp).join('|')})`;
      i = end;
    } else re += escapeRegExp(c);
  }
  return new RegExp(`^${re}$`);
}
export const matches = (glob, path, options) => globToRegExp(glob, options).test(path);

/**
 * A workflow read as text: its lines without comment lines (a command named only in a comment runs nowhere), the
 * lines outside `jobs:`, and each job's lines. Backslashes become slashes, so a Windows path reads like the others.
 */
export function workflow(file) {
  const path = `.github/workflows/${file}`;
  if (!existsSync(join(ROOT, path))) return null;
  const lines = read(path).split('\n').filter((l) => !/^\s*#/.test(l)).map((l) => l.replaceAll('\\', '/'));
  const jobs = {};
  const top = [];
  let current = null;
  let inJobs = false;
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (/^\S/.test(line)) inJobs = false;
    if (inJobs && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line)) jobs[(current = line.trim().slice(0, -1))] = [];
    else if (inJobs && current) jobs[current].push(line);
    else top.push(line);
  }
  return { file, lines, top, jobs };
}

export const workflowFiles = () => readdirSync(join(ROOT, '.github/workflows')).filter((f) => /\.ya?ml$/.test(f)).sort();

/** A job's own lines (above `steps:`) and its steps, each step's lines starting with its `- ` line. */
export function jobParts(jobLines) {
  const own = [];
  const steps = [];
  for (const line of jobLines) {
    if (/^ {6}- /.test(line)) steps.push([line]);
    else if (steps.length && (line.trim() === '' || /^ {8}/.test(line))) steps.at(-1).push(line);
    else own.push(line);
  }
  return { own, steps };
}

const unquote = (v) => v.trim().replace(/^(["'])(.*)\1$/, '$2');

/** The value of a key at `indent` spaces (a step's keys: 8, its first key after `- ` too; a job's: 4), or undefined. */
export function keyValue(lines, key, indent) {
  for (const line of lines) {
    const m = new RegExp(`^(?: {${indent}}| {${indent - 2}}- )${escapeRegExp(key)}:(.*)$`).exec(line);
    if (m) return unquote(m[1]);
  }
  return undefined;
}

/** The `env:` mapping at `indent` spaces in `lines` (a job's: 4, a step's: 8) as name -> value. */
export function envMap(lines, indent) {
  const out = new Map();
  const start = lines.findIndex((l) => new RegExp(`^ {${indent}}env:\\s*$`).test(l));
  if (start < 0) return out;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && line.search(/\S/) <= indent) break;
    const m = new RegExp(`^ {${indent + 2}}([A-Za-z_][A-Za-z0-9_]*):(.*)$`).exec(line);
    if (m) out.set(m[1], unquote(m[2]));
  }
  return out;
}

/** A step's commands: each line of its `run:` (inline, or the block below `run: |`), trimmed. */
export function runLines(step) {
  const i = step.findIndex((l) => /^(?: {8}| {6}- )run:/.test(l));
  if (i < 0) return [];
  const inline = step[i].replace(/^\s*(?:- )?run:\s*/, '');
  if (!/^[|>][-+]?\s*$/.test(inline)) return [unquote(inline)];
  const out = [];
  for (const line of step.slice(i + 1)) {
    if (line.trim() && line.search(/\S/) <= 8) break;
    out.push(line.trim());
  }
  return out.filter(Boolean);
}

/** Every `permissions` text of a block of lines, inline (`permissions: { ... }`) or as the block below it. */
export function permissionTexts(lines) {
  const out = [];
  lines.forEach((line, i) => {
    const m = /^(\s*)permissions:(.*)$/.exec(line);
    if (!m) return;
    const parts = [m[2]];
    for (const next of lines.slice(i + 1)) {
      if (next.trim() && next.search(/\S/) <= m[1].length) break;
      parts.push(next);
    }
    out.push(parts.join('\n'));
  });
  return out;
}
export const writesIssues = (text) => /\bissues\s*:\s*['"]?write\b|\bwrite-all\b/.test(text);

// ---- the line scanner for skips (test-skips.test.mjs) and focus marks (test-focus.test.mjs)

const COMMENT = /^\s*(\/\/|\/\*|\*|#|<#)/;

/** The text inside the parentheses that open at `open` (the index of a `(`), or null when they do not close on the line. */
export function inParens(line, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return line.slice(open + 1, i);
  }
  return null;
}

/** The expression that starts at `from` and ends at the first `,` or `}` outside brackets and quotes. */
function expressionAt(line, from) {
  let depth = 0;
  let quote = null;
  for (let i = from; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]'.includes(c)) depth--;
    else if (c === '}' && depth === 0) return line.slice(from, i);
    else if (c === '}') depth--;
    else if (c === ',' && depth === 0) return line.slice(from, i);
  }
  return line.slice(from);
}

/** The string literals of a line: [start, end] index pairs, quotes included (a literal open at the end runs to it). */
function literals(line) {
  const out = [];
  for (let i = 0; i < line.length; i++) {
    const q = line[i];
    if (q !== "'" && q !== '"' && q !== '`') continue;
    let j = i + 1;
    while (j < line.length && line[j] !== q) j += line[j] === '\\' ? 2 : 1;
    out.push([i, Math.min(j, line.length - 1)]);
    i = j;
  }
  return out;
}

/** The line with the inside of each string literal blanked out (same length), so text in a message matches nothing. */
export function mask(line) {
  let out = line;
  for (const [a, b] of literals(line)) out = out.slice(0, a + 1) + ' '.repeat(Math.max(0, b - a - 1)) + out.slice(b);
  return out;
}

/** A condition as the table writes it: whitespace collapsed, and messages (string literals with a space) as '…'. */
export function normalize(cond) {
  let out = '';
  let from = 0;
  for (const [a, b] of literals(cond)) {
    const text = cond.slice(a, b + 1);
    out += cond.slice(from, a) + (/\s/.test(text) ? "'…'" : text);
    from = b + 1;
  }
  return (out + cond.slice(from)).replace(/\s+/g, ' ').trim();
}

/** The condition of the first `if (...)` of a line (found in `code`, read from `src`), or null. */
function ifCondition(src, code) {
  const m = /\bif\s*\(/.exec(code);
  return m ? inParens(src, m.index + m[0].length - 1) : null;
}

// A condition that reads the environment: process.env.X, process.env['X'], or env.X after `const { env } = process`.
const READS_ENV = /\bprocess\.env\b|\benv\.[A-Za-z_]\w*|\benv\s*\[/;
const RUNNER = '(?:describe|it|test|suite|bench)';
// vitest's chainable modifiers between the runner and .only/.skip/.todo (it.concurrent.only, describe.sequential.skip).
const CHAIN = '(?:\\.(?:concurrent|sequential|shuffle|fails|each))*';

/**
 * The skips and focus marks of one test file. Comment lines are not read, nor a trailing comment, and text inside string
 * literals matches nothing (a message may say "fit (" or "skip:"). Each finding is one of:
 *   { line, kind: 'conditional', cond }   a skip that depends on a condition (test-skips.test.mjs lists each);
 *   { line, kind: 'unconditional', what } a skip, todo, only or focus mark whatever the run (test-focus.test.mjs).
 */
export function scan(path, text) {
  const found = [];
  const conditional = (line, cond) => {
    const n = normalize(cond ?? '');
    // `skip: true` or a bare message skips every run.
    if (n === 'true' || /^'[^']*'$|^"[^"]*"$/.test(n)) found.push({ line, kind: 'unconditional', what: `skip: ${n}` });
    else found.push({ line, kind: 'conditional', cond: n });
  };
  const ps1 = path.endsWith('.ps1');
  const cs = path.endsWith('.cs');
  const srcs = text.split('\n');
  // Strings blanked out, then a trailing comment cut off (a `//` or `#` that a string held is blank by now).
  const codes = srcs.map((src) => (COMMENT.test(src) ? '' : mask(src).replace(ps1 ? /(^|\s)#.*$/ : /(^|\s)\/\/.*$/, '$1')));
  /** The next line after `i` that holds code, trimmed. */
  const nextCode = (i) => codes.slice(i + 1).find((c) => c.trim())?.trim() ?? '';
  srcs.forEach((src, i) => {
    const line = i + 1;
    const code = codes[i];
    if (!code.trim()) return;
    if (ps1) {
      if (/\bSet-ItResult\s+-(Skipped|Pending|Inconclusive)\b/.test(code)) {
        const cond = ifCondition(src, code);
        if (cond === null) found.push({ line, kind: 'unconditional', what: 'Set-ItResult without an if on its line' });
        else conditional(line, cond);
      }
      for (const m of code.matchAll(/\s-Skip\b(?::\s*(\(|\$true\b|\$false\b))?/gi)) {
        if (m[1] === '(') conditional(line, inParens(src, m.index + m[0].length - 1));
        else if (m[1]?.toLowerCase() !== '$false') found.push({ line, kind: 'unconditional', what: `-Skip${m[1] ? `:${m[1]}` : ''}` });
      }
      if (/\s-Pending\b/.test(code) && !/Set-ItResult/.test(code)) found.push({ line, kind: 'unconditional', what: '-Pending' });
      return;
    }
    if (cs) {
      // xUnit's Skip = on [Fact], [Theory] or [InlineData], on the attribute's line or a later one; under an if on its
      // line (a FactAttribute that sets Skip in its constructor on some systems), that if's condition.
      const cond = ifCondition(src, code);
      if (/\bSkip\s*=(?!=)/.test(code)) {
        if (cond === null) found.push({ line, kind: 'unconditional', what: 'Skip = … (xUnit)' });
        else conditional(line, cond);
      }
      const returns = /\)\s*return\s*;/.test(code) || (/\)\s*\{?\s*$/.test(code) && /^return\s*;/.test(nextCode(i)));
      if (cond && returns && /\b(OperatingSystem|Environment|RuntimeInformation)\./.test(cond)) conditional(line, cond);
      for (const m of code.matchAll(/\b(?:Assert\.Skip(?:When|Unless)?|Skip\.(?:If|IfNot))\s*\(/g)) conditional(line, inParens(src, m.index + m[0].length - 1));
      return;
    }
    // JavaScript and TypeScript (vitest and node:test).
    for (const m of code.matchAll(/\.(skipIf|runIf)\s*\(/g)) {
      const cond = normalize(inParens(src, m.index + m[0].length - 1) ?? '');
      found.push({ line, kind: 'conditional', cond: m[1] === 'runIf' ? `runIf: ${cond}` : cond });
    }
    // node:test's options object: { skip: <condition> } or { skip } on one line, or `skip: <condition>` starting a line
    // of an object written over several lines (an import list is not one).
    if (!/^\s*(import|export)\b/.test(code)) {
      for (const m of code.matchAll(/(^\s*|[{,]\s*)skip\s*([:,}])/g)) {
        if (m[2] === ':') conditional(line, expressionAt(src, m.index + m[0].length));
        else if (m[1].trim()) conditional(line, 'skip');
      }
    }
    for (const m of code.matchAll(new RegExp(`(^|[^.\\w$])(${RUNNER})(${CHAIN})\\.(only|skip|todo)\\b`, 'g'))) found.push({ line, kind: 'unconditional', what: `${m[2]}${m[3]}.${m[4]}` });
    for (const m of code.matchAll(/(^|[^.\w$])(fdescribe|fit|xdescribe|xit|xtest)\s*\(/g)) found.push({ line, kind: 'unconditional', what: m[2] });
    for (const m of code.matchAll(/(^\s*|[{,]\s*)(only|todo)\s*:\s*([^,}]*)/g)) {
      const value = src.slice(m.index + m[0].length - m[3].length, m.index + m[0].length).trim();
      if (value !== 'false') found.push({ line, kind: 'unconditional', what: `${m[2]}: ${value}` });
    }
    // From inside a running test (node:test `t.skip()`, vitest `ctx.skip()`): a skip's condition is the if on its line;
    // a todo always counts.
    for (const m of code.matchAll(new RegExp(`(^|[^.\\w$])(?!${RUNNER}\\.)([A-Za-z_$][\\w$]*)\\.(skip|todo)\\s*\\(`, 'g'))) {
      const cond = m[3] === 'skip' ? ifCondition(src, code) : null;
      if (cond === null) found.push({ line, kind: 'unconditional', what: `${m[2]}.${m[3]}()${m[3] === 'skip' ? ' without an if on its line' : ''}` });
      else conditional(line, cond);
    }
    // An early return on the environment, with the return on the line or on the next one (one that ends in a skip is
    // counted above).
    const at = /\.(skip|todo)\s*\(/.test(code) ? null : /\bif\s*\(/.exec(code);
    const cond = at && inParens(src, at.index + at[0].length - 1);
    if (cond !== null && cond !== undefined && READS_ENV.test(mask(cond))) {
      const after = code.slice(at.index + at[0].length + cond.length + 1).trim();
      if (/^return\b/.test(after) || (/^\{?$/.test(after) && /^return\b/.test(nextCode(i)))) conditional(line, cond);
    }
  });
  return found;
}

