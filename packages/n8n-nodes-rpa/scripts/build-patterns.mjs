// Writes each workflow pattern's JSON from its Workflow SDK code: `pnpm --filter n8n-nodes-rpa templates`.
//
// template-src/patterns/<name>/workflow.js is the pattern, as Workflow SDK code that the n8n MCP's
// create_workflow_from_code takes (setup/patterns.mts prints it for `workflow new`). Its workflow.json beside it is the
// same workflow as n8n imports it, built here with @n8n/workflow-sdk the way the MCP builds code: import lines stripped,
// parsed, node IDs made from the names, laid out. The SDK is a devDependency only: the command prints both files as
// they are, so it never runs the SDK. test/patterns.test.ts checks every workflow.json is what this script writes, and
// validates the code as the MCP does. On a clean checkout it changes nothing.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWorkflowCodeToBuilder } from '@n8n/workflow-sdk';

export const PATTERNS = join(dirname(fileURLToPath(import.meta.url)), '..', 'template-src', 'patterns');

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

/** Every pattern: its folder name, its code, the JSON in its folder now, and the JSON its code builds. */
export function readPatterns() {
  return readdirSync(PATTERNS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort().map((name) => {
    const code = readFileSync(join(PATTERNS, name, 'workflow.js'), 'utf8');
    const file = join(PATTERNS, name, 'workflow.json');
    let before = '';
    try {
      before = readFileSync(file, 'utf8');
    } catch {
      // Not written yet.
    }
    return { name, code, file, before, after: `${JSON.stringify(buildPattern(code), null, 2)}\n` };
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const { name, file, before, after } of readPatterns()) {
    if (after === before) console.log(`template-src/patterns/${name}/workflow.json: unchanged`);
    else {
      writeFileSync(file, after);
      console.log(`template-src/patterns/${name}/workflow.json: written`);
    }
  }
}
