// Runs inside the n8n container, as n8n's user, after the setup command (docker/test/n8n-compat.sh pipes it to `node -`).
// With n8n's own command line only (no API key): imports every workflow the package ships that n8n does not have by
// name yet (setup made the others), with the RPA Browser credential set on the Hello world example's RPA nodes, then
// runs the example and checks what its two RPA nodes return: a PNG of a public page, and the rows of the sample site's
// table. Exits 1 with the reason on the first thing that fails. Templates are found by content and by the file name's
// end (*hello-world.json), not by their full file names, which may change.
// Prints names, ids and counts only: never a credential's data (export:credentials without --decrypted gives none anyway).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PACKAGE = '/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa';
const RPA_NODE = 'n8n-nodes-rpa.playwright';
const HELLO_WORLD = /(^|-)hello-world\.json$/;
const work = mkdtempSync(join(tmpdir(), 'n8n-compat-'));

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

/**
 * One n8n command; its output, or the command's own error output on failure. Each command is a whole n8n beside the
 * running one: its task broker takes another port than the running n8n's (5679).
 */
function n8n(args) {
  const env = { ...process.env, N8N_RUNNERS_BROKER_PORT: '5681' };
  try {
    return execFileSync('n8n', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    fail(`n8n ${args[0]} failed (exit ${e.status}):\n--- stderr ---\n${String(e.stderr || '').slice(-4000)}\n--- stdout ---\n${String(e.stdout || '').slice(-4000)}`);
  }
}

/** The JSON a command wrote to a file (export:*), read back. */
function exported(command) {
  const file = join(work, `${command.replace(':', '-')}.json`);
  n8n([command, '--all', `--output=${file}`]);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** n8n workflow ids are 16 letters and digits. */
/**
 * The first JSON object in what an n8n command printed. n8n may log lines before the object and after it (its task
 * runner says when it has registered, at whatever moment that is), so the object ends where its braces close.
 */
function firstJsonObject(text) {
  const start = text.indexOf('{');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i >= 0 && i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  return JSON.parse(text.slice(Math.max(start, 0)));
}

const newId = () => randomBytes(12).toString('base64url').replace(/[-_]/g, 'x').slice(0, 16);

try {
  const browser = exported('export:credentials').filter((c) => c.type === 'playwrightBrowserApi');
  if (browser.length !== 1) fail(`expected one RPA Browser credential after setup, found ${browser.length}`);
  const credential = { id: browser[0].id, name: browser[0].name };

  // The workflows the setup command made are in n8n already: imported again they would be second copies.
  const made = new Set(exported('export:workflow').map((w) => w.name));
  const shipped = readdirSync(join(PACKAGE, 'templates')).filter((f) => f.endsWith('.json')).sort()
    .map((file) => ({ file, workflow: JSON.parse(readFileSync(join(PACKAGE, 'templates', file), 'utf8')) }));
  const toImport = shipped.filter(({ workflow }) => !made.has(workflow.name));
  if (!toImport.some(({ file }) => HELLO_WORLD.test(file))) fail(`the package ships no Hello world example (${shipped.map((s) => s.file).join(', ')})`);
  if (shipped.length - toImport.length < 2) fail(`setup made ${shipped.length - toImport.length} of the shipped workflows, not the import form and the agent entry`);
  let helloId;
  for (const { file, workflow } of toImport) {
    workflow.id = newId();
    if (HELLO_WORLD.test(file)) {
      helloId = workflow.id;
      for (const node of workflow.nodes) if (node.type === RPA_NODE) node.credentials = { playwrightBrowserApi: credential };
    }
    const input = join(work, file);
    writeFileSync(input, JSON.stringify(workflow));
    n8n(['import:workflow', `--input=${input}`]);
  }

  // Every shipped workflow is in n8n now, once.
  const names = exported('export:workflow').map((w) => w.name);
  const wrong = shipped.map(({ workflow }) => workflow.name).filter((n) => names.filter((m) => m === n).length !== 1);
  if (wrong.length) fail(`not in n8n exactly once after the import: ${wrong.join(', ')}`);
  console.log(`imported: ${shipped.length} shipped workflows are in n8n (${toImport.length} imported here, ${shipped.length - toImport.length} made by setup)`);

  // Hello world, as n8n runs it. --rawOutput prints the run's data as JSON, among anything n8n logs.
  const out = n8n(['execute', `--id=${helloId}`, '--rawOutput']);
  const run = firstJsonObject(out);
  const runData = run?.data?.resultData?.runData ?? run?.resultData?.runData;
  const error = run?.data?.resultData?.error ?? run?.resultData?.error;
  if (error) fail(`Hello world failed: ${error.message}${error.description ? ` (${error.description})` : ''}`);
  if (!runData) fail(`Hello world returned no run data: ${out.slice(0, 2000)}`);
  const items = (name) => {
    const task = runData[name]?.[0];
    if (!task) fail(`Hello world did not run "${name}"`);
    if (task.error) fail(`"${name}" failed: ${task.error.message}`);
    return task.data?.main?.[0] ?? [];
  };
  const shot = items('Screenshot example.com');
  const binary = Object.values(shot[0]?.binary ?? {})[0];
  if (!binary || !/^image\/png/.test(binary.mimeType ?? '')) fail(`"Screenshot example.com" returned no PNG: ${JSON.stringify(shot[0]?.json ?? {}).slice(0, 500)}`);
  const table = items('Extract the sandbox table');
  const rows = table.length === 1 && Array.isArray(table[0].json?.rows) ? table[0].json.rows.length : table.length;
  if (!rows) fail(`"Extract the sandbox table" returned no rows: ${JSON.stringify(table[0]?.json ?? {}).slice(0, 500)}`);
  console.log(`Hello world: a ${binary.mimeType} of example.com and ${rows} row(s) of the sample site's table`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
