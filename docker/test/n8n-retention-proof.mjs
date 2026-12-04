// Runs inside the n8n container, as n8n's user (docker/test/n8n-compat.sh pipes it to `node -` after the shipped
// workflows ran). Proves on this real n8n what the daily retention pass of RPA: Operations (templates/operations.json)
// deletes:
//   1. two Data Tables, empty, then seeded with rows made now: three run rows, and four step rows of one bot (rejected
//      version 1, superseded version 2, active version 3, pending version 4);
//   2. the retention branch exactly as shipped (retentionDays 90), started by a webhook in place of its schedule: it
//      deletes nothing, and Retention done counts 0 and 0 (a cutoff in the past removes no new row);
//   3. the same branch with only Cutoff's output moved one day into the future: every run row, the rejected and the
//      superseded step row go; the active and the pending row stay; Retention done's counts are the rows that went (one
//      item per deleted row), and the tables read afterwards hold exactly the rows kept.
// The running n8n runs every workflow here, not `n8n execute`: n8n's command line does not load the Data Table module.
// Each proof workflow is imported and published with n8n's command line, and started through its webhook on this
// container's n8n (the running n8n picks a publish up by itself within seconds: until then the webhook answers 404).
// Exits 1 with the reason on the first thing that fails. Prints names, versions, ids and counts only.
// RPA_TEMPLATES may name the templates folder (default: the installed package's); N8N_PORT is n8n's port (default 5678).
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const TEMPLATES = process.env.RPA_TEMPLATES || '/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/templates';
const BASE = `http://127.0.0.1:${process.env.N8N_PORT || '5678'}`;
const RETENTION = ['Every day', 'Retention days', 'Cutoff', 'Create steps table for retention', 'Create run log table', 'Delete old runs', 'All step rows', 'Step rows to delete', 'Delete step rows', 'Retention done'];
const work = mkdtempSync(join(tmpdir(), 'n8n-retention-'));

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
/** One n8n command (a whole n8n beside the running one: its task broker on another port than the running n8n's). */
function n8n(args) {
  const env = { ...process.env, N8N_RUNNERS_BROKER_PORT: '5682' };
  try {
    return execFileSync('n8n', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    fail(`n8n ${args[0]} failed (exit ${e.status}):\n--- stderr ---\n${String(e.stderr || '').slice(-4000)}\n--- stdout ---\n${String(e.stdout || '').slice(-4000)}`);
  }
}
const newId = () => randomBytes(12).toString('base64url').replace(/[-_]/g, 'x').slice(0, 16);
const hex = () => randomBytes(8).toString('hex');

const operations = JSON.parse(readFileSync(join(TEMPLATES, 'operations.json'), 'utf8'));
const node = (name) => {
  const n = operations.nodes.find((x) => x.name === name);
  if (!n) fail(`operations.json has no node "${name}"`);
  return structuredClone(n);
};
/** A webhook that starts the workflow and answers with the JSON of every item of the workflow's last node. */
const webhook = (name, path) => ({
  parameters: { httpMethod: 'POST', path, responseMode: 'lastNode', responseData: 'allEntries', options: {} },
  id: hex(), name, type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], webhookId: randomUUID(),
});
const chain = (names) => Object.fromEntries(names.slice(0, -1).map((name, i) => [name, { main: [[{ node: names[i + 1], type: 'main', index: 0 }]] }]));
const dataTable = (name, parameters, more = {}) => ({ parameters, id: hex(), name, type: 'n8n-nodes-base.dataTable', typeVersion: 1.1, position: [0, 0], ...more });
const code = (name, jsCode, more = {}) => ({ parameters: { jsCode }, id: hex(), name, type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 0], ...more });
const table = (value) => ({ __rl: true, mode: 'name', value });
const insert = (name, tableName, columns) => dataTable(name, {
  resource: 'row', operation: 'insert', dataTableId: table(tableName),
  columns: {
    mappingMode: 'defineBelow', value: Object.fromEntries(columns.map(([c]) => [c, `={{ $json.${c} }}`])), matchingColumns: [],
    schema: columns.map(([id, type]) => ({ id, displayName: id, required: false, defaultMatch: false, display: true, type, canBeUsedToMatch: true })),
  },
  options: {},
});
const makeTables = () => [{ ...node('Create steps table for retention'), name: 'Create steps table' }, node('Create run log table')];

/**
 * Imports the workflow as a new one (its first node a webhook) and publishes it; a function that runs it once through
 * its webhook and gives the JSON of every item of its last node. Any node that fails makes n8n answer 500: the proof fails.
 */
function published(name, nodes, connections = chain(nodes.map((n) => n.name))) {
  const workflow = { id: newId(), name, nodes, connections, settings: { executionOrder: 'v1' }, active: false };
  const file = join(work, `${workflow.id}.json`);
  writeFileSync(file, JSON.stringify(workflow));
  n8n(['import:workflow', `--input=${file}`]);
  n8n(['publish:workflow', `--id=${workflow.id}`]);
  return async () => {
    const until = Date.now() + 120_000;
    for (;;) {
      const res = await fetch(`${BASE}/webhook/${nodes[0].parameters.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const text = await res.text();
      if (res.status === 404 && Date.now() < until) { await sleep(2000); continue; }
      if (res.status !== 200) fail(`"${name}" (id ${workflow.id}) answered ${res.status}: ${text.slice(0, 1000)}`);
      const items = JSON.parse(text);
      return Array.isArray(items) ? items : [items];
    }
  };
}
const start = () => webhook('Start', `rpa-retention-proof-${hex()}`);

/** Reads both tables: the rows of each, by id. */
const read = published('RPA retention proof: read', [start(), ...makeTables(),
  dataTable('Read steps', { resource: 'row', operation: 'get', dataTableId: table('playwright_steps'), returnAll: true }, { alwaysOutputData: true, executeOnce: true }),
  dataTable('Read runs', { resource: 'row', operation: 'get', dataTableId: table('playwright_runs'), returnAll: true }, { alwaysOutputData: true, executeOnce: true }),
  code('Rows', "const rows = (name) => $(name).all().map((i) => i.json).filter((j) => j.id !== undefined).sort((a, b) => a.id - b.id);\nreturn [{ json: { steps: rows('Read steps'), runs: rows('Read runs') } }];", { executeOnce: true }),
]);
const readTables = async () => (await read())[0];

const seed = published('RPA retention proof: seed', [start(), ...makeTables(),
  code('Step rows', "return [['rejected', 1], ['superseded', 2], ['active', 3], ['pending', 4]].map(([status, version]) => ({ json: { name: 'retention-proof', version, status } }));", { executeOnce: true }),
  insert('Insert steps', 'playwright_steps', [['name', 'string'], ['version', 'number'], ['status', 'string']]),
  code('Run rows', "return [1, 2, 3].map((n) => ({ json: { name: 'retention-proof', version: 3, code: n === 3 ? 'site_down' : '' } }));", { executeOnce: true }),
  insert('Insert runs', 'playwright_runs', [['name', 'string'], ['version', 'number'], ['code', 'string']]),
]);

/** The retention branch of operations.json as shipped, a webhook in place of Every day; `cutoffCode` replaces Cutoff's code. */
function retention(label, cutoffCode) {
  const nodes = RETENTION.map((name) => (name === 'Every day' ? webhook(name, `rpa-retention-proof-${hex()}`) : node(name)));
  if (cutoffCode) nodes.find((n) => n.name === 'Cutoff').parameters.jsCode = cutoffCode;
  const connections = Object.fromEntries(RETENTION.slice(0, -1).map((name) => [name, operations.connections[name]]));
  const run = published(`RPA retention proof: ${label}`, nodes, connections);
  return async () => {
    const items = await run();
    if (items.length !== 1) fail(`Retention done gave ${items.length} items: ${JSON.stringify(items).slice(0, 1000)}`);
    return items[0];
  };
}
const shippedPass = retention('as shipped');
const aheadPass = retention('cutoff ahead', 'return [{ json: { retentionDays: 90, cutoff: new Date(Date.now() + 86400000).toISOString() } }];');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const summary = (rows) => rows.map((r) => `${r.id}:${r.name ?? ''}${r.version !== undefined && r.version !== null ? ` v${r.version}` : ''}${r.status ? ` ${r.status}` : ''}`).join(', ') || 'none';

try {
  // 1. Empty tables, then the seed.
  const empty = await readTables();
  if (empty.steps.length || empty.runs.length) fail(`the proof needs empty tables; found steps ${summary(empty.steps)} and runs ${summary(empty.runs)}`);
  await seed();
  const seeded = await readTables();
  const byStatus = (s) => seeded.steps.find((r) => r.status === s);
  if (seeded.steps.length !== 4 || seeded.runs.length !== 3 || !['rejected', 'superseded', 'active', 'pending'].every(byStatus)) {
    fail(`the seed did not make 4 step rows and 3 run rows: steps ${summary(seeded.steps)}, runs ${summary(seeded.runs)}`);
  }
  if (!seeded.steps.every((r) => r.createdAt && r.updatedAt)) fail('a step row as n8n reads it has no createdAt or updatedAt');
  console.log(`seeded: steps ${summary(seeded.steps)}; ${seeded.runs.length} run rows`);

  // 2. As shipped: a cutoff 90 days back deletes no row made now.
  const shipped = await shippedPass();
  if (shipped.retentionDays !== 90 || shipped.runRowsDeleted !== 0 || shipped.stepRowsDeleted !== 0) fail(`the pass as shipped reported ${JSON.stringify(shipped)}`);
  const after90 = await readTables();
  if (!same(after90.steps.map((r) => r.id), seeded.steps.map((r) => r.id)) || !same(after90.runs.map((r) => r.id), seeded.runs.map((r) => r.id))) {
    fail(`the pass as shipped deleted rows: steps ${summary(after90.steps)}, runs ${summary(after90.runs)}`);
  }
  console.log('retention as shipped (90 days): deleted nothing, counted 0 and 0');

  // 3. Only the cutoff moved one day ahead: the rule, on real rows.
  const ahead = await aheadPass();
  const after = await readTables();
  const kept = [byStatus('active').id, byStatus('pending').id];
  if (!same(after.steps.map((r) => r.id), kept)) fail(`with the cutoff ahead the step rows left are ${summary(after.steps)}, not the active and the pending one`);
  if (after.runs.length !== 0) fail(`with the cutoff ahead run rows are left: ${summary(after.runs)}`);
  if (ahead.runRowsDeleted !== seeded.runs.length - after.runs.length || ahead.stepRowsDeleted !== seeded.steps.length - after.steps.length) {
    fail(`Retention done counted ${ahead.runRowsDeleted} run and ${ahead.stepRowsDeleted} step rows; ${seeded.runs.length - after.runs.length} and ${seeded.steps.length - after.steps.length} went`);
  }
  console.log(`retention with the cutoff ahead: deleted ${ahead.runRowsDeleted} run rows and ${ahead.stepRowsDeleted} step rows (rejected, superseded); kept ${summary(after.steps)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
