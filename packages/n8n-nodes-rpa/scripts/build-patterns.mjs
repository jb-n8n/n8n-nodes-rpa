// Writes each workflow pattern's JSON from its Workflow SDK code: `pnpm --filter n8n-nodes-rpa templates`.
//
// template-src/patterns/<name>/workflow.js is the pattern, as Workflow SDK code that the n8n MCP's
// create_workflow_from_code takes (setup/patterns.mts prints it for `workflow new`). Its workflow.json beside it is the
// same workflow as n8n imports it, built here with @n8n/workflow-sdk the way the MCP builds code: import lines stripped,
// parsed, node IDs made from the names, laid out. The SDK is a devDependency only: the command prints both files as
// they are, so it never runs the SDK. test/patterns.test.ts checks every workflow.json is what this script writes, and
// validates the code as the MCP does. On a clean checkout it changes nothing.
//
// The blocks every pattern shares are written once, in template-src/patterns/shared.js, and copied into each pattern
// before its JSON is built: from a `// [shared: <block>]` line to its `// [end shared: <block>]` line, the pattern
// holds the block of shared.js. The run log's expressions in them are nodes/Playwright/import/workflow.ts's own
// (RUN_LOG_EXPRESSIONS), which this script reads from its TypeScript as Node strips the types (Node 22.18 or later).
// test/patterns-shared.test.ts checks every pattern holds the blocks as this script writes them.
//
// Each pattern's JSON carries its stamp (nodes/Playwright/shipped-workflows.ts): { id: pattern-<folder>, version: the
// package's version } on its RPA nodes, written here. Its code does not: a bot made from it is the person's, not a
// shipped workflow.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseWorkflowCodeToBuilder } from '@n8n/workflow-sdk';
import { patternId, withStamp } from '../nodes/Playwright/shipped-workflows.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PATTERNS = join(ROOT, 'template-src', 'patterns');
export const SHARED = join(PATTERNS, 'shared.js');
/** The run log's expressions of nodes/Playwright/import/workflow.ts that shared.js writes as ${NAME}. */
export const RUN_LOG_EXPRESSIONS = ['LOG_RUN_ROW', 'LOG_FAILED_ROW', 'STOP_MESSAGE'];

/** Each `// [shared: <block>]` … `// [end shared: <block>]` of a file's text: its name, and where it starts and ends. */
function blocksIn(text, file) {
  const found = [];
  let open;
  for (const m of text.matchAll(/^\/\/ \[(end )?shared: ([^\]\n]+)\]$/gm)) {
    const [line, end, name] = m;
    if (!end) {
      if (open) throw new Error(`${file}: [shared: ${name}] starts inside [shared: ${open.name}]`);
      open = { name, start: m.index };
    } else {
      if (open?.name !== name) throw new Error(`${file}: [end shared: ${name}] ends no [shared: ${name}]`);
      if (found.some((b) => b.name === name)) throw new Error(`${file}: [shared: ${name}] is there twice`);
      found.push({ name, start: open.start, end: m.index + line.length });
      open = undefined;
    }
  }
  if (open) throw new Error(`${file}: [shared: ${open.name}] has no [end shared: ${open.name}]`);
  return found;
}

/** A string as the text of a JavaScript template literal: \\, ` and ${ escaped. */
const inTemplateLiteral = (s) => s.replace(/\\|`|\$\{/g, (c) => `\\${c}`);

/**
 * The blocks of shared.js by name, markers included, each ${NAME} of RUN_LOG_EXPRESSIONS replaced by that expression
 * (`expressions`, as import/workflow.ts exports them) without its leading =.
 */
export function readShared(expressions, text = readFileSync(SHARED, 'utf8')) {
  let filled = text;
  for (const name of RUN_LOG_EXPRESSIONS) {
    const value = expressions[name];
    if (typeof value !== 'string' || !value.startsWith('={{')) throw new Error(`${name} is not an expression: ${String(value).slice(0, 40)}`);
    if (!filled.includes(`\${${name}}`)) throw new Error(`template-src/patterns/shared.js uses no \${${name}}`);
    filled = filled.replaceAll(`\${${name}}`, () => inTemplateLiteral(value.slice(1)));
  }
  return new Map(blocksIn(filled, 'template-src/patterns/shared.js').map((b) => [b.name, filled.slice(b.start, b.end)]));
}

/** A pattern's code with each of its shared blocks as `blocks` has it. */
export function withShared(code, blocks, file = 'a pattern') {
  let out = code;
  for (const b of blocksIn(code, file).reverse()) {
    const block = blocks.get(b.name);
    if (block === undefined) throw new Error(`${file}: shared.js has no block [shared: ${b.name}]`);
    out = out.slice(0, b.start) + block + out.slice(b.end);
  }
  return out;
}

/**
 * The run log's expressions of nodes/Playwright/import/workflow.ts (RUN_LOG_EXPRESSIONS), read from its TypeScript:
 * its imports name the .js files tsc writes, each read from the .ts file beside it.
 */
async function runLogExpressions() {
  const { registerHooks } = await import('node:module');
  registerHooks({
    resolve(specifier, context, next) {
      const ts = /^\.\.?\/.*\.js$/.test(specifier) && context.parentURL?.endsWith('.ts') ? new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL) : undefined;
      const resolved = ts && existsSync(ts) ? next(ts.href, context) : next(specifier, context);
      return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
    },
  });
  const workflow = await import(pathToFileURL(join(ROOT, 'nodes', 'Playwright', 'import', 'workflow.ts')).href);
  return Object.fromEntries(RUN_LOG_EXPRESSIONS.map((name) => [name, workflow[name]]));
}

/** The import lines removed, as the MCP does (n8n's stripImportStatements): the SDK's functions are globals there. */
export const stripImports = (code) => code.replace(/^\s*import\s+(?:[\s\S]*?from\s+)?['"][^'"]+['"];?\s*$/gm, '').trim();

/** The SDK's builder for a pattern's code, with node IDs made from the workflow's id and each node's name. */
export function builderOf(code) {
  const builder = parseWorkflowCodeToBuilder(stripImports(code));
  builder.regenerateNodeIds();
  return builder;
}

/** A pattern's workflow as n8n imports it: laid out, without the pattern's own workflow id (n8n gives one). */
export function buildPattern(code) {
  const { id: _id, ...json } = builderOf(code).toJSON({ tidyUp: true });
  return json;
}

/** The package's version, as package.json gives it. */
const packageVersion = () => JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

/** A pattern's JSON: its workflow (buildPattern) with its stamp. */
export const patternJson = (name, code, version = packageVersion()) => withStamp(buildPattern(code), { id: patternId(name), version });

/** The patterns' folder names. */
export const patternNames = () => readdirSync(PATTERNS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();

/** Every pattern: its folder name, its code, the JSON in its folder now, and the JSON its code builds. */
export function readPatterns() {
  return patternNames().map((name) => {
    const code = readFileSync(join(PATTERNS, name, 'workflow.js'), 'utf8');
    const file = join(PATTERNS, name, 'workflow.json');
    let before = '';
    try {
      before = readFileSync(file, 'utf8');
    } catch {
      // Not written yet.
    }
    return { name, code, file, before, after: `${JSON.stringify(patternJson(name, code), null, 2)}\n` };
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const blocks = readShared(await runLogExpressions());
  for (const name of patternNames()) {
    const file = join(PATTERNS, name, 'workflow.js');
    const code = readFileSync(file, 'utf8');
    const shared = withShared(code, blocks, `template-src/patterns/${name}/workflow.js`);
    if (shared !== code) {
      writeFileSync(file, shared);
      console.log(`template-src/patterns/${name}/workflow.js: shared blocks written`);
    }
  }
  for (const { name, file, before, after } of readPatterns()) {
    if (after === before) console.log(`template-src/patterns/${name}/workflow.json: unchanged`);
    else {
      writeFileSync(file, after);
      console.log(`template-src/patterns/${name}/workflow.json: written`);
    }
  }
}
