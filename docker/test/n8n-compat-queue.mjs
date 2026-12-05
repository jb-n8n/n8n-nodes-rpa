// Runs inside the n8n container, as n8n's user, after `setup --queue` made the RPA Queue credential
// (docker/test/n8n-compat.sh pipes it to `node -`, with the queue's name in COMPAT_QUEUE). With n8n's own command line
// only: two workflows with the installed node, as a person builds them, on the stack's real RPA Queue at
// https://rpa-queue. The first adds one item to the queue (Add Queue Items); the second claims it (Get Next Queue Item)
// and completes it as done (Complete Queue Item), mapping the claimed item's id and lock token. Both read the RPA Queue
// credential setup made, on version 2.1 of the node, the first that reads it. Exits 1 with the reason on the first thing
// that fails. Prints the queue, ids and statuses only: never the credential, the key or a lock token.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const RPA_NODE = 'n8n-nodes-rpa.playwright';
const QUEUE = process.env.COMPAT_QUEUE ?? '';
const work = mkdtempSync(join(tmpdir(), 'n8n-compat-queue-'));

function fail(message) {
  console.error(`FAIL: ${message}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
}

if (!/^[A-Za-z0-9._-]{1,63}$/.test(QUEUE)) fail(`COMPAT_QUEUE is not a queue name: ${JSON.stringify(QUEUE)}`);

/** One n8n command, beside the running n8n (its task broker on another port, as n8n-compat-run.mjs runs it). */
function n8n(args) {
  const env = { ...process.env, N8N_RUNNERS_BROKER_PORT: '5681' };
  try {
    return execFileSync('n8n', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    fail(`n8n ${args[0]} failed (exit ${e.status}):\n--- stderr ---\n${String(e.stderr || '').slice(-4000)}\n--- stdout ---\n${String(e.stdout || '').slice(-4000)}`);
  }
}

/** n8n workflow ids are 16 letters and digits. */
const newId = () => randomBytes(12).toString('base64url').replace(/[-_]/g, 'x').slice(0, 16);

/** A workflow of a manual trigger and RPA nodes in a row, each [name, parameters], on the RPA Queue credential. */
function workflow(name, steps, credential) {
  const trigger = { id: randomUUID(), name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} };
  const nodes = [trigger, ...steps.map(([stepName, parameters], i) => ({
    id: randomUUID(), name: stepName, type: RPA_NODE, typeVersion: 2.1, position: [240 * (i + 1), 0], parameters,
    credentials: { rpaQueueApi: credential },
  }))];
  const connections = {};
  for (let i = 0; i + 1 < nodes.length; i++) connections[nodes[i].name] = { main: [[{ node: nodes[i + 1].name, type: 'main', index: 0 }]] };
  return { id: newId(), name, nodes, connections, settings: { executionOrder: 'v1' }, pinData: {}, active: false };
}

/** Runs a workflow as n8n runs it, and returns the items each named node put out (its first output). */
function run(w, names) {
  const out = n8n(['execute', `--id=${w.id}`, '--rawOutput']);
  const result = JSON.parse(out.slice(out.indexOf('{')));
  const runData = result?.data?.resultData?.runData ?? result?.resultData?.runData;
  const error = result?.data?.resultData?.error ?? result?.resultData?.error;
  if (error) fail(`"${w.name}" failed: ${error.message}${error.description ? ` (${error.description})` : ''}`);
  if (!runData) fail(`"${w.name}" returned no run data: ${out.slice(0, 2000)}`);
  return Object.fromEntries(names.map((name) => {
    const task = runData[name]?.[0];
    if (!task) fail(`"${w.name}" did not run "${name}"`);
    if (task.error) fail(`"${name}" failed: ${task.error.message}${task.error.description ? ` (${task.error.description})` : ''}`);
    return [name, (task.data?.main?.[0] ?? []).map((item) => item.json ?? {})];
  }));
}

try {
  const file = join(work, 'credentials.json');
  n8n(['export:credentials', '--all', `--output=${file}`]);
  const queueCredentials = JSON.parse(readFileSync(file, 'utf8')).filter((c) => c.type === 'rpaQueueApi');
  if (queueCredentials.length !== 1) fail(`expected one RPA Queue credential after setup --queue, found ${queueCredentials.length}`);
  const credential = { id: queueCredentials[0].id, name: queueCredentials[0].name };

  const reference = `compat-${randomBytes(6).toString('hex')}`;
  const add = workflow('n8n-compat: add a queue item', [
    ['Add the item', { operation: 'addQueueItems', queue: QUEUE, payload: JSON.stringify({ invoice: reference }), reference }],
  ], credential);
  const take = workflow('n8n-compat: claim and complete the item', [
    ['Claim the item', { operation: 'getNextQueueItem', queue: QUEUE, maxItems: 1, lockSeconds: 60 }],
    ['Complete the item', { operation: 'completeQueueItem', queueItemId: '={{ $json.id }}', lockToken: '={{ $json.lockToken }}', outcome: 'done', result: '{"ok":true}' }],
  ], credential);
  const input = join(work, 'workflows.json');
  writeFileSync(input, JSON.stringify([add, take]));
  n8n(['import:workflow', `--input=${input}`]);

  const added = run(add, ['Add the item'])['Add the item'];
  if (added.length !== 1 || added[0].added !== true || typeof added[0].id !== 'string') fail(`"Add the item" did not add one item: ${JSON.stringify(added).slice(0, 500)}`);
  const id = added[0].id;

  const done = run(take, ['Claim the item', 'Complete the item']);
  const claimed = done['Claim the item'];
  if (claimed.length !== 1 || claimed[0].id !== id || claimed[0].reference !== reference || typeof claimed[0].lockToken !== 'string') {
    fail(`"Claim the item" did not claim the item the first workflow added (${id}): ${JSON.stringify(claimed.map((c) => ({ id: c.id, reference: c.reference }))).slice(0, 500)}`);
  }
  const completed = done['Complete the item'];
  if (completed.length !== 1 || completed[0].id !== id || completed[0].status !== 'done') {
    fail(`"Complete the item" did not complete item ${id} as done: ${JSON.stringify(completed.map((c) => ({ id: c.id, status: c.status }))).slice(0, 500)}`);
  }
  console.log(`RPA Queue: one workflow added item ${id} to ${QUEUE}, and a second claimed it and completed it (status ${completed[0].status})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
