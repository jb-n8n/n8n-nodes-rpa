// Runs inside the n8n main container of the pool half of the scaling load test, as n8n's user, after the setup command
// made the RPA Control credential (on the pool), the import form and the RPA Queue credential
// (docker/test/load/scaling-load-pool.sh pipes it to `node -`, with the queue's name in SCALE_QUEUE, the pool's in
// SCALE_POOL and the owner's API key in N8N_API_KEY). As scaling-load-setup.mjs does for the browser:
//   1. approves a desktop bot of about 10 seconds, the way that file approves the browser bot: the import form's own
//      Create steps table, Import steps (a desktop step document goes to approval as written), Sign steps and Save
//      signed steps, in a workflow started by a webhook. Its ten steps each read one text; the test's simulated machines
//      (scaling-load-pool.mjs) take a second for each and answer with the machine's name;
//   2. makes the three workflows the measurement starts, from the pattern queue-work-items as `workflow new --format
//      json` builds it, filled in as its Fill in note says (the pool, RPA Control, RPA: Approved steps):
//      - "direct": a webhook (answered at once) and the pattern's Run steps, with Wait for a Free Machine 60 seconds;
//      - "add": a webhook (answered at once) and Add Queue Items, one item per call, on the RPA Queue credential;
//      - "work": the pattern itself, with the pattern's own Wait for a Free Machine (30 seconds);
//   3. publishes them, and prints one line `SCALING-LOAD-STATE <json>`: ids, webhook paths, the bot and the waits.
// Exits 1 with the reason on the first thing that fails. Prints names, ids and counts only, never a credential.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const CLI = '/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs';
const BASE = 'http://127.0.0.1:5678';
const RPA_NODE = 'n8n-nodes-rpa.playwright';
const TRIGGER = 'n8n-nodes-rpa.rpaQueueTrigger';
const FORM = 'RPA: Import and approve a bot';
const READER = 'RPA: Approved steps';
const QUEUE = process.env.SCALE_QUEUE ?? '';
const POOL = process.env.SCALE_POOL ?? '';
const API_KEY = process.env.N8N_API_KEY ?? '';
const DIRECT_WAIT_S = 60;
const STEPS = 10;
const BOT = `scaling-pool-${randomBytes(3).toString('hex')}`;
const two = (i) => String(i).padStart(2, '0');
// Ten reads of one text: the simulated machine takes a second for each target whose automationId starts with long-.
const DOCUMENT = {
  surface: 'desktop', name: BOT, version: 1, app: { exe: 'Notepad.exe' },
  steps: Array.from({ length: STEPS }, (_, i) => ({
    intent: `Read the name of the machine, step ${i + 1}`,
    read: { target: { uia: { path: [{ controlType: 'Text', automationId: `long-${two(i + 1)}` }] } }, as: i + 1 === STEPS ? 'machine' : `s${two(i + 1)}` },
  })),
};
const work = mkdtempSync(join(tmpdir(), 'scaling-load-pool-'));

function fail(message) {
  console.error(`FAIL: ${message}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
}
const NAME = /^[A-Za-z0-9._-]{1,63}$/;
if (!NAME.test(QUEUE)) fail(`SCALE_QUEUE is not a queue name: ${JSON.stringify(QUEUE)}`);
if (!NAME.test(POOL)) fail(`SCALE_POOL is not a pool name: ${JSON.stringify(POOL)}`);
if (!API_KEY) fail('N8N_API_KEY is not set: the owner\'s API key');

/** One n8n command, beside the running n8n (its task broker on another port, as n8n-compat-run.mjs runs it). */
function n8n(args) {
  const env = { ...process.env, N8N_RUNNERS_BROKER_PORT: '5681' };
  delete env.N8N_API_KEY;
  try {
    return execFileSync('n8n', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    fail(`n8n ${args[0]} failed (exit ${e.status}):\n--- stderr ---\n${String(e.stderr || '').slice(-4000)}\n--- stdout ---\n${String(e.stdout || '').slice(-4000)}`);
  }
}
const hex = () => randomBytes(8).toString('hex');
function exported(command) {
  const file = join(work, `${command.replace(':', '-')}-${hex()}.json`);
  n8n([command, '--all', `--output=${file}`]);
  const list = JSON.parse(readFileSync(file, 'utf8'));
  rmSync(file, { force: true });
  return list;
}
const only = (list, name) => {
  const found = list.filter((w) => w.name === name && w.isArchived !== true);
  if (found.length !== 1) fail(`n8n has ${found.length} workflows named "${name}", not one`);
  return found[0];
};
const nodeOf = (w, name) => {
  const n = w.nodes.find((x) => x.name === name);
  if (!n) fail(`"${w.name}" has no node "${name}"`);
  return structuredClone(n);
};
const at = (n, x, y) => ({ ...n, id: randomUUID(), position: [x, y] });
const webhook = (name, path, responseMode) => ({
  parameters: { httpMethod: 'POST', path, responseMode, ...(responseMode === 'lastNode' ? { responseData: 'allEntries' } : {}), options: {} },
  id: randomUUID(), name, type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], webhookId: randomUUID(),
});
const chain = (names) => Object.fromEntries(names.slice(0, -1).map((name, i) => [name, { main: [[{ node: names[i + 1], type: 'main', index: 0 }]] }]));
const code = (name, jsCode, more = {}) => ({ parameters: { jsCode }, id: randomUUID(), name, type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 0], ...more });
const keep = (creds, types) => Object.fromEntries(Object.entries(creds ?? {}).filter(([type]) => types.includes(type)));

/** Makes the workflow and publishes it through n8n's public API (in queue mode the main process takes the publish up). */
async function createAndPublish(workflow) {
  const api = async (method, path, body) => {
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method, headers: { 'X-N8N-API-KEY': API_KEY, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) fail(`n8n's API answered ${res.status} to ${method} ${path.replace(/\/[^/]+\/activate$/, '/<id>/activate')} for "${workflow.name}": ${text.slice(0, 1000)}`);
    return text ? JSON.parse(text) : {};
  };
  const made = await api('POST', '/workflows', { name: workflow.name, nodes: workflow.nodes, connections: workflow.connections, settings: { executionOrder: 'v1' } });
  if (typeof made.id !== 'string') fail(`n8n's API made no workflow "${workflow.name}"`);
  await api('POST', `/workflows/${encodeURIComponent(made.id)}/activate`, typeof made.versionId === 'string' ? { versionId: made.versionId } : undefined);
  return made.id;
}
/** What each node of the workflow's last executions did (n8n's public API): items per output and errors. */
async function diagnose(workflowId) {
  try {
    const res = await fetch(`${BASE}/api/v1/executions?workflowId=${encodeURIComponent(workflowId)}&includeData=true&limit=3`, { headers: { 'X-N8N-API-KEY': API_KEY } });
    const body = await res.json();
    for (const e of body.data ?? []) {
      console.error(`execution ${e.id}: ${e.status}`);
      const rd = e.data?.resultData;
      if (rd?.error) console.error(`  error: ${rd.error.message ?? ''} ${rd.error.description ?? ''}`.slice(0, 1500));
      for (const [name, runs] of Object.entries(rd?.runData ?? {})) {
        const r = runs?.[0] ?? {};
        const outs = (r.data?.main ?? []).map((o) => (o ?? []).length).join('/');
        console.error(`  ${name}: ${r.executionStatus ?? ''}, items ${outs || 'none'}${r.error ? `, error: ${r.error.message ?? ''} ${r.error.description ?? ''}` : ''}`.slice(0, 1500));
        if (name === 'Import steps' || name === 'Sign steps') for (const [i, o] of (r.data?.main ?? []).entries()) console.error(`    output ${i}: ${JSON.stringify((o ?? [])[0]?.json ?? null).slice(0, 1500)}`);
      }
    }
  } catch (e) {
    console.error(`could not read the executions: ${e.message}`);
  }
}
/** Calls a published workflow's webhook and waits for its answer (n8n picks a publish up within seconds: 404 until then). */
async function call(path, label) {
  const until = Date.now() + 120_000;
  for (;;) {
    let res;
    let text;
    try {
      res = await fetch(`${BASE}/webhook/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      text = await res.text();
    } catch (e) {
      if (Date.now() < until) { await sleep(2000); continue; }
      fail(`"${label}" did not answer at its webhook: ${e.cause?.message ?? e.message}`);
    }
    if (res.status === 404 && Date.now() < until) { await sleep(2000); continue; }
    if (res.status !== 200) fail(`"${label}" answered ${res.status}: ${text.slice(0, 1500)}`);
    let items;
    try { items = JSON.parse(text); } catch { items = undefined; }
    return Array.isArray(items) ? items : items === undefined ? [] : [items];
  }
}

try {
  const all = exported('export:workflow');
  const form = only(all, FORM);
  const reader = only(all, READER);
  const formImport = nodeOf(form, 'Import steps');
  const picked = formImport.parameters?.options?.approvedStepsWorkflowId;
  if (picked?.value !== reader.id) fail(`the form's Import steps names ${JSON.stringify(picked)} as its Approved Steps Workflow, not "${READER}" (id ${reader.id})`);
  const credentials = exported('export:credentials');
  const one = (type, made) => {
    const found = credentials.filter((c) => c.type === type);
    if (found.length !== 1) fail(`expected one ${type} credential after ${made}, found ${found.length}`);
    return { id: found[0].id, name: found[0].name };
  };
  const queueCredential = one('rpaQueueApi', 'setup --queue');
  const controlCredential = one('rpaControlApi', 'setup --control');
  const verify = formImport.credentials?.rpaStepVerifyApi;
  if (!verify?.id) fail('the form\'s Import steps has no RPA Step Verification credential');

  // 1. The approval, as scaling-load-setup.mjs makes it, with the desktop step document: it goes to approval as written.
  const approvePath = `rpa-scale-pool-approve-${hex()}`;
  const approval = {
    name: 'Scaling load (pool): approve the bot',
    nodes: [
      { ...webhook('Start', approvePath, 'lastNode'), position: [0, 0] },
      at(nodeOf(form, 'Create steps table'), 220, 0),
      at({
        ...formImport,
        credentials: keep(formImport.credentials, ['rpaStepVerifyApi']),
        parameters: {
          operation: 'importSteps', source: 'steps', inputFrom: 'text', sourceText: JSON.stringify(DOCUMENT), runsOn: 'desktop', stepsName: BOT, aiRepair: false,
          options: { approvedStepsWorkflowId: picked },
        },
      }, 440, 0),
      at({
        ...nodeOf(form, 'Sign steps'),
        credentials: keep(nodeOf(form, 'Sign steps').credentials, ['playwrightScriptSigningApi']),
        parameters: { operation: 'signSteps', approved: true, approverFrom: 'approvedBy', approverId: '', approverAllowlist: 'approver@example.com', checkOnly: false },
      }, 660, 100),
      at(nodeOf(form, 'Save signed steps'), 880, 100),
      code('Answer', "const row = $('Save signed steps').first().json;\nreturn [{ json: { row: { name: row.name, version: row.version, status: row.status, signed: typeof row.signature === 'string' && row.signature.length > 20 } } }];", { position: [1100, 100], executeOnce: true }),
    ],
    connections: {
      ...chain(['Start', 'Create steps table', 'Import steps']),
      'Import steps': { main: [[], [{ node: 'Sign steps', type: 'main', index: 0 }], []] },
      ...chain(['Sign steps', 'Save signed steps', 'Answer']),
    },
  };
  const approvalId = await createAndPublish(approval);
  const answered = await call(approvePath, approval.name);
  const approved = answered.find((item) => item?.row !== undefined);
  if (approved?.row?.name !== BOT || approved.row.status !== 'active' || approved.row.signed !== true) {
    await diagnose(approvalId);
    fail(`the approval answered ${JSON.stringify(answered).slice(0, 2000)}, not an active signed row of ${BOT}`);
  }
  console.log(`scaling: approved ${BOT} version ${approved.row.version} (signed): ${STEPS} desktop steps of about a second each`);

  // 2. The pattern, as `workflow new` builds it, filled in as its Fill in note says.
  const printed = execFileSync('node', [CLI, 'workflow', 'new', '--pattern', 'queue-work-items', '--bot', BOT, '--format', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const pattern = JSON.parse(printed.slice(printed.indexOf('{'), printed.lastIndexOf('}') + 1));
  const workflowOf = pattern.nodes ? pattern : pattern.data?.workflow;
  if (!Array.isArray(workflowOf?.nodes)) fail(`workflow new printed no workflow: ${printed.slice(0, 500)}`);
  const approvedStepsWorkflow = { __rl: true, mode: 'list', value: reader.id, cachedResultName: READER };
  const runCredentials = { rpaControlApi: controlCredential, rpaStepVerifyApi: { id: verify.id, name: verify.name } };
  const queueOps = new Set(['extendQueueItem', 'completeQueueItem', 'deferQueueItem']);
  let triggers = 0;
  let runNode;
  for (const n of workflowOf.nodes) {
    if (n.type === TRIGGER) {
      triggers += 1;
      n.parameters = { ...n.parameters, queue: QUEUE };
      n.credentials = { rpaQueueApi: queueCredential };
    } else if (n.type === RPA_NODE && queueOps.has(n.parameters?.operation)) {
      n.credentials = { rpaQueueApi: queueCredential };
    } else if (n.type === RPA_NODE && n.parameters?.operation === 'runSteps') {
      if (runNode) fail('queue-work-items has two Run steps');
      runNode = n;
      n.parameters = { ...n.parameters, pool: POOL, approvedStepsWorkflow };
      // Keep Queue Item Locked is on in the pattern: Run steps reads the RPA Queue credential too.
      n.credentials = { ...runCredentials, rpaQueueApi: queueCredential };
    }
  }
  if (triggers !== 1 || !runNode) fail(`queue-work-items has ${triggers} RPA Queue Triggers and ${runNode ? 1 : 0} Run steps, not one of each`);
  const p = runNode.parameters;
  if (p.runsOn !== 'desktop' || p.desktopConnection !== 'control' || p.controlTarget !== 'pool' || p.stepsFrom !== 'approved' || p.botName !== BOT || !Number.isInteger(p.waitForMachine)) {
    fail(`the pattern's Run steps is not a desktop run through RPA Control on a pool from an approved bot: ${JSON.stringify(p).slice(0, 800)}`);
  }
  const workflowWork = { ...workflowOf, name: 'Scaling load (pool): work the queue' };

  // 2a. Direct: a webhook answered at once, then the pattern's Run steps with the short wait the test gives it. It holds
  // no queue item, so Keep Queue Item Locked is off there and it reads no RPA Queue credential.
  const directPath = `rpa-scale-pool-direct-${hex()}`;
  const directParameters = { ...structuredClone(p), waitForMachine: DIRECT_WAIT_S, keepQueueItemLocked: false };
  delete directParameters.queueItemId;
  delete directParameters.lockToken;
  const direct = {
    name: 'Scaling load (pool): the bot, started directly',
    nodes: [webhook('Burst', directPath, 'onReceived'), { ...structuredClone(runNode), id: randomUUID(), name: 'Run steps', position: [240, 0], parameters: directParameters, credentials: runCredentials }],
    connections: chain(['Burst', 'Run steps']),
  };
  // 2b. Through RPA Queue: a webhook answered at once, then one item per call.
  const addPath = `rpa-scale-pool-add-${hex()}`;
  const add = {
    name: 'Scaling load (pool): add a queue item',
    nodes: [
      webhook('Burst', addPath, 'onReceived'),
      {
        id: randomUUID(), name: 'Add the item', type: RPA_NODE, typeVersion: 2.1, position: [240, 0],
        parameters: { operation: 'addQueueItems', queue: QUEUE, reference: '={{ $json.body.ref }}', payload: '={{ $json.body }}' },
        credentials: { rpaQueueApi: queueCredential },
      },
    ],
    connections: chain(['Burst', 'Add the item']),
  };

  for (const w of [direct, add, workflowWork]) w.id = await createAndPublish(w);
  console.log(`scaling: published "${direct.name}", "${add.name}" and "${workflowWork.name}" (queue ${QUEUE}, pool ${POOL}); Wait for a Free Machine ${DIRECT_WAIT_S} s started directly, ${p.waitForMachine} s in the pattern`);
  console.log(`SCALING-LOAD-STATE ${JSON.stringify({
    bot: BOT, steps: STEPS, directWaitS: DIRECT_WAIT_S, workWaitS: p.waitForMachine, reader: reader.id,
    direct: { id: direct.id, path: directPath }, add: { id: add.id, path: addPath }, work: { id: workflowWork.id },
  })}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
