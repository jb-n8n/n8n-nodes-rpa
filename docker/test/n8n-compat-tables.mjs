// Runs inside the n8n container, as n8n's user (docker/test/n8n-compat.sh pipes it to `node -` after the setup command
// and the retention proof), with MEMBER_ID: the id of a member n8n-compat.sh invited (a pending member has a personal
// project of their own, like every n8n user), and PHASE: "before" or "after" `npx n8n-nodes-rpa check layout --fix`,
// which n8n-compat.sh runs between the two (the phases share a state file in this user's home: names, ids and webhook
// paths only). Proves on this real n8n the two-project layout: approvals in the owner's personal project, where the setup
// command put RPA: Approved steps, the import form and their credentials; a bot in the member's personal project, which
// reads the approvals through RPA: Approved steps and runs them once check layout --fix put it on the list of callers.
// Before:
//   1. Approvals side (the owner's): the import form's own Create steps table, Import steps and Save signed steps, with
//      Import steps' credentials and Options → Approved Steps Workflow as the setup command set them, and its Sign steps
//      with the form's RPA Step Signing, approve a step document for the sample site's public table, so the owner's
//      playwright_steps gets an active signed row. Its Import steps also writes the workflow that runs the bot.
//   2. Bots side (the member's): copies of the form's RPA Browser and RPA Step Verification, made for the member's project
//      (RPA Step Verification holds public keys only), and that workflow, as Import steps wrote it, with a webhook beside
//      its manual trigger and the copies picked; an ask workflow that calls RPA: Approved steps; two that use the member's
//      own playwright_steps. And on the owner's side, an ask workflow of the reader's own project.
//   3. The member's own read of playwright_steps by name finds none of the owner's rows. RPA: Approved steps as shipped
//      (callable by the workflows of its own project only) refuses the bot: its Run steps (Steps From: An Approved Bot)
//      stops with a failed run in the member's run log and runs nothing; the owner's ask workflow gets the row.
// After (the list of callers is check layout --fix's, never this script's):
//   4. RPA: Approved steps may be called by the workflows in a list, which holds the workflows that call it (the member's
//      bot and ask workflow, and those of its own project) and none that does not. It answers the member with the owner's
//      row, and the bot's Run steps runs that version against the sample site: the member's run log has the row. The
//      owner's ask workflow, on the list, still gets it.
//   5. A row the member writes into the member's own playwright_steps (active, a higher version, other steps, no valid
//      signature) is not what the bot runs: the next run is the owner's version again.
// The running n8n runs every workflow here: n8n's `execute` command does not load the Data Table module. Each workflow
// is imported and published with n8n's command line, and started through its webhook (the running n8n picks a publish up
// by itself within seconds: until then the webhook answers 404). Exits 1 with the reason on the first thing that fails.
// Prints names, ids, versions and counts only: the credential copies are written to a file in a folder only this user
// reads, removed at the end, and never printed.
// RPA_TEMPLATES may name the templates folder (default: the installed package's); N8N_PORT is n8n's port (default 5678).
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const TEMPLATES = process.env.RPA_TEMPLATES || '/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/templates';
const BASE = `http://127.0.0.1:${process.env.N8N_PORT || '5678'}`;
const member = process.env.MEMBER_ID;
const PHASE = process.env.PHASE;
const STATE = join(homedir(), 'n8n-compat-tables-state.json');
const work = mkdtempSync(join(tmpdir(), 'n8n-compat-tables-'));
const STEPS = 'playwright_steps';
const RUNS = 'playwright_runs';
// A name of this run's own: the tables may hold rows already (the retention proof's, or an earlier run's).
const BOT = PHASE === 'after' ? JSON.parse(readFileSync(STATE, 'utf8')).BOT : `compat-two-projects-${randomBytes(3).toString('hex')}`;
const FORM = 'RPA: Import and approve a bot';
const READER = 'RPA: Approved steps';
const RPA_NODE = 'n8n-nodes-rpa.playwright';
const BROWSER = 'playwrightBrowserApi';
const VERIFY = 'rpaStepVerifyApi';
const SIGNING = 'playwrightScriptSigningApi';
// A step document that reads the sample site's public table: no sign-in, so no Site Login is bound to its signature.
const DOCUMENT = {
  name: BOT,
  startUrl: 'http://sandbox:8080/public/table',
  steps: [{ intent: 'Read the results table', extractTable: { table: { role: 'table' }, idPattern: 'SKU-\\d{4}' } }],
};

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
if (!member || !/^[\w-]+$/.test(member)) fail('MEMBER_ID is not set: the id of the invited member');
if (PHASE !== 'before' && PHASE !== 'after') fail('PHASE is not "before" or "after"');

/** One n8n command (a whole n8n beside the running one: its task broker on another port than the running n8n's). */
function n8n(args) {
  const env = { ...process.env, N8N_RUNNERS_BROKER_PORT: '5681' };
  try {
    return execFileSync('n8n', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    fail(`n8n ${args[0]} failed (exit ${e.status}):\n--- stderr ---\n${String(e.stderr || '').slice(-4000)}\n--- stdout ---\n${String(e.stdout || '').slice(-4000)}`);
  }
}
const newId = () => randomBytes(12).toString('base64url').replace(/[-_]/g, 'x').slice(0, 16);
const hex = () => randomBytes(8).toString('hex');
/** Every workflow in n8n, as n8n's command line exports them. */
function workflows() {
  const file = join(work, `workflows-${hex()}.json`);
  n8n(['export:workflow', '--all', `--output=${file}`]);
  return JSON.parse(readFileSync(file, 'utf8'));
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
const webhook = (name, path) => ({
  parameters: { httpMethod: 'POST', path, responseMode: 'lastNode', responseData: 'allEntries', options: {} },
  id: randomUUID(), name, type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], webhookId: randomUUID(),
});
const chain = (names) => Object.fromEntries(names.slice(0, -1).map((name, i) => [name, { main: [[{ node: names[i + 1], type: 'main', index: 0 }]] }]));
const dataTable = (name, parameters, more = {}) => ({ parameters, id: randomUUID(), name, type: 'n8n-nodes-base.dataTable', typeVersion: 1.1, position: [0, 0], ...more });
const code = (name, jsCode, more = {}) => ({ parameters: { jsCode }, id: randomUUID(), name, type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 0], ...more });
const table = (value) => ({ __rl: true, mode: 'name', value });
const byName = (name, tableName) => dataTable(name, {
  resource: 'row', operation: 'get', dataTableId: table(tableName), matchType: 'allConditions',
  filters: { conditions: [{ keyName: 'name', condition: 'eq', keyValue: BOT }] }, returnAll: true,
}, { alwaysOutputData: true, executeOnce: true });
const reader = (name, readerId) => ({
  parameters: {
    source: 'database', workflowId: { __rl: true, mode: 'id', value: readerId },
    workflowInputs: {
      mappingMode: 'defineBelow', value: { name: BOT, want: 'active' }, matchingColumns: [],
      schema: ['name', 'want'].map((id) => ({ id, displayName: id, required: false, defaultMatch: false, display: true, canBeUsedToMatch: true, type: 'string', removed: false })),
      attemptToConvertTypes: false, convertFieldsToString: true,
    },
    mode: 'once', options: { waitForSubWorkflow: true },
  },
  id: randomUUID(), name, type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, position: [0, 0], alwaysOutputData: true, executeOnce: true,
});

/** Imports the workflow (into the member's personal project with `userId`) and publishes it. Returns its id. */
function importAndPublish(workflow, userId) {
  const file = join(work, `${workflow.id}.json`);
  writeFileSync(file, JSON.stringify({ active: false, ...workflow }));
  n8n(['import:workflow', `--input=${file}`, ...(userId ? [`--userId=${userId}`] : [])]);
  n8n(['publish:workflow', `--id=${workflow.id}`]);
  return workflow.id;
}
/** Starts a published workflow through its webhook `path`: n8n's answer (200 when every node ran, else an error). */
async function call(path, label) {
  const until = Date.now() + 120_000;
  for (;;) {
    let res;
    let text;
    try {
      res = await fetch(`${BASE}/webhook/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      text = await res.text();
    } catch (e) {
      // A connection n8n closed before it answered (as it may while it takes up a publish): asked again, until the deadline.
      if (Date.now() < until) { await sleep(2000); continue; }
      fail(`"${label}" did not answer at its webhook: ${e.cause?.message ?? e.message}`);
    }
    if (res.status === 404 && Date.now() < until) { await sleep(2000); continue; }
    if (res.status === 404) fail(`"${label}" never answered at its webhook`);
    let items;
    try { items = JSON.parse(text); } catch { items = undefined; }
    return { status: res.status, text, items: Array.isArray(items) ? items : items === undefined ? [] : [items] };
  }
}
async function ok(path, label) {
  const r = await call(path, label);
  if (r.status !== 200) fail(`"${label}" answered ${r.status}: ${r.text.slice(0, 1500)}`);
  return r.items;
}

const lookOf = (path, name) => async () => (await ok(path, name))[0];

/** Phase "before": steps 1 to 3. */
async function before() {
  const all = workflows();
  const form = only(all, FORM);
  const shippedReader = only(all, READER);
  const ownerProject = (w) => w.shared?.find((s) => s.role === 'workflow:owner')?.projectId;
  if (ownerProject(form) && ownerProject(shippedReader) && ownerProject(form) !== ownerProject(shippedReader)) fail(`"${READER}" is not in the project of "${FORM}"`);
  if (shippedReader.settings?.callerPolicy !== 'workflowsFromSameOwner') fail(`"${READER}" may be called by ${shippedReader.settings?.callerPolicy}, not the workflows of its own project`);
  const formImport = nodeOf(form, 'Import steps');
  const picked = formImport.parameters?.options?.approvedStepsWorkflowId;
  if (picked?.value !== shippedReader.id) fail(`the form's Import steps names ${JSON.stringify(picked)} as its Approved Steps Workflow, not "${READER}" (id ${shippedReader.id})`);
  console.log(`tables: the setup command made "${READER}" (id ${shippedReader.id}), callable by the workflows of its own project, and picked it on the form's Import steps`);

  // 1. The approval, on the owner's side.
  const keep = (creds, types) => Object.fromEntries(Object.entries(creds ?? {}).filter(([type]) => types.includes(type)));
  const importCreds = keep(formImport.credentials, [BROWSER, VERIFY]);
  if (!importCreds[BROWSER] || !importCreds[VERIFY]) fail(`the form's Import steps has no RPA Browser or no RPA Step Verification (${Object.keys(formImport.credentials ?? {}).join(', ')})`);
  const signCreds = keep(nodeOf(form, 'Sign steps').credentials, [SIGNING]);
  if (!signCreds[SIGNING]) fail("the form's Sign steps has no RPA Step Signing");
  const approvePath = `rpa-compat-approve-${hex()}`;
  const importSteps = at({
    ...formImport,
    parameters: {
      operation: 'importSteps', source: 'steps', inputFrom: 'text', sourceText: JSON.stringify(DOCUMENT), runsOn: 'browser', stepsName: BOT, aiRepair: false,
      options: { allowPrivateNetwork: true, approvedStepsWorkflowId: picked },
    },
    credentials: importCreds,
  }, 440, 0);
  const signSteps = at({
    ...nodeOf(form, 'Sign steps'),
    parameters: { operation: 'signSteps', approved: true, approverFrom: 'approvedBy', approverId: '', approverAllowlist: 'approver@example.com', checkOnly: false },
    credentials: signCreds,
  }, 660, 100);
  const approval = {
    id: newId(), name: 'Compat: approve on the owner side', settings: { executionOrder: 'v1', availableInMCP: false },
    nodes: [
      { ...webhook('Start', approvePath), position: [0, 0] },
      at(nodeOf(form, 'Create steps table'), 220, 0),
      importSteps,
      { ...dataTable('Workflow file', {}), type: 'n8n-nodes-base.extractFromFile', typeVersion: 1, parameters: { operation: 'fromJson', binaryPropertyName: 'workflow', options: {} }, position: [660, -100] },
      signSteps,
      at(nodeOf(form, 'Save signed steps'), 880, 100),
      code('Answer', "const row = $('Save signed steps').first().json;\nreturn [{ json: { row: { name: row.name, version: row.version, status: row.status, signed: typeof row.signature === 'string' && row.signature.length > 20, approvedBy: row.approvedBy }, workflow: $('Workflow file').first().json.data } }];", { position: [1100, 100], executeOnce: true }),
    ],
    connections: {
      ...chain(['Start', 'Create steps table', 'Import steps']),
      'Import steps': { main: [[{ node: 'Workflow file', type: 'main', index: 0 }], [{ node: 'Sign steps', type: 'main', index: 0 }], []] },
      ...chain(['Sign steps', 'Save signed steps', 'Answer']),
    },
  };
  importAndPublish(approval);
  const answered = await ok(approvePath, approval.name);
  const approved = answered.find((item) => item?.row !== undefined);
  const row = approved?.row;
  if (row?.name !== BOT || Number(row.version) !== 1 || row.status !== 'active' || row.signed !== true) fail(`the approval on the owner's side answered ${JSON.stringify(answered).slice(0, 2000)}, not an active signed version 1 of ${BOT}`);
  const generated = approved.workflow;
  const get = generated?.nodes?.find((n) => n.type === RPA_NODE && n.parameters?.operation === 'runSteps');
  if (!get || get.parameters?.stepsFrom !== 'approved' || get.parameters?.botName !== BOT || get.parameters?.approvedStepsWorkflow?.value !== shippedReader.id) fail(`the workflow Import steps wrote does not run ${BOT} from "${READER}" (id ${shippedReader.id}) on Run steps: ${JSON.stringify(get?.parameters ?? null).slice(0, 1000)}`);
  if (generated.nodes.some((n) => n.type === 'n8n-nodes-base.dataTable' && JSON.stringify(n.parameters).includes(STEPS))) fail(`the workflow Import steps wrote uses ${STEPS} itself`);
  console.log(`tables: the owner's side approved ${BOT} version 1 (signed, by ${row.approvedBy}) into its ${STEPS}; Import steps wrote "${generated.name}", whose "${get.name}" calls "${READER}"`);

  // 2. The bots side: the member's copies of the two credentials, and the bot as Import steps wrote it.
  const credsFile = join(work, 'credentials.json');
  n8n(['export:credentials', '--all', '--decrypted', `--output=${credsFile}`]);
  const owned = JSON.parse(readFileSync(credsFile, 'utf8'));
  rmSync(credsFile, { force: true });
  const copies = {};
  for (const type of [BROWSER, VERIFY]) {
    const original = owned.find((c) => c.id === importCreds[type].id);
    if (!original) fail(`n8n's command line does not export the credential ${importCreds[type].id} (${type})`);
    copies[type] = { id: newId(), name: `${original.name} (bots side)`, type, data: original.data };
  }
  const copiesFile = join(work, 'copies.json');
  writeFileSync(copiesFile, JSON.stringify(Object.values(copies)), { mode: 0o600 });
  n8n(['import:credentials', `--input=${copiesFile}`, `--userId=${member}`]);
  rmSync(copiesFile, { force: true });
  const refs = Object.fromEntries(Object.entries(copies).map(([type, c]) => [type, { id: c.id, name: c.name }]));

  const botPath = `rpa-compat-bot-${hex()}`;
  const manual = generated.nodes.find((n) => n.type === 'n8n-nodes-base.manualTrigger');
  if (!manual) fail(`"${generated.name}" has no manual trigger`);
  const bot = structuredClone(generated);
  bot.id = newId();
  bot.name = `${generated.name} (bots side)`;
  // Its schedule goes, and a webhook starts it where Run the bot does; its RPA nodes get the member's copies.
  const schedules = bot.nodes.filter((n) => n.type === 'n8n-nodes-base.scheduleTrigger').map((n) => n.name);
  bot.nodes = bot.nodes.filter((n) => !schedules.includes(n.name));
  for (const name of schedules) delete bot.connections[name];
  bot.nodes.push({ ...webhook('Called by the check', botPath), position: [manual.position[0], manual.position[1] - 200] });
  bot.connections['Called by the check'] = structuredClone(bot.connections[manual.name]);
  for (const n of bot.nodes.filter((x) => x.type === RPA_NODE)) {
    // What its Set once note leaves to fill: these steps sign in nowhere, so the run starts at the Start URL in place of
    // an RPA Site Login (the same address as the steps' own, so the signed steps are unchanged).
    if (n.parameters?.operation === 'runSteps' && !n.parameters.startUrl) n.parameters.startUrl = DOCUMENT.startUrl;
    n.credentials = Object.fromEntries(Object.entries(n.credentials ?? {}).map(([type, ref]) => [type, refs[type] ?? ref]));
    const others = Object.keys(n.credentials).filter((type) => !refs[type]);
    if (others.length) fail(`"${n.name}" of the bot uses credentials the bots side has no copy of: ${others.join(', ')}`);
  }
  bot.settings = { ...(bot.settings ?? {}), executionOrder: 'v1' };
  importAndPublish(bot, member);

  // The member's own look: playwright_steps and playwright_runs of the member's project, by the bot's name.
  const lookPath = `rpa-compat-look-${hex()}`;
  const ownSteps = `rpa-compat-own-${hex()}`;
  const askPath = `rpa-compat-ask-${hex()}`;
  const createSteps = () => at(nodeOf(form, 'Create steps table'), 0, 0);
  const createRuns = () => at(nodeOf(form, 'Create run log table'), 0, 0);
  const look = {
    id: newId(), name: 'Compat: the bots side looks at its own tables', settings: { executionOrder: 'v1' },
    nodes: [webhook('Start', lookPath), createSteps(), createRuns(), byName('Steps here', STEPS), byName('Runs here', RUNS),
      code('Answer', "const rows = (n) => $(n).all().map((i) => i.json).filter((j) => j.name !== undefined);\nreturn [{ json: { steps: rows('Steps here').map((r) => ({ version: r.version, status: r.status })), runs: rows('Runs here').map((r) => ({ version: r.version, code: r.code ?? '', lane: r.lane ?? '', rowCount: r.rowCount ?? null })) } }];", { executeOnce: true })],
    connections: chain(['Start', 'Create steps table', 'Create run log table', 'Steps here', 'Runs here', 'Answer']),
  };
  const write = {
    id: newId(), name: 'Compat: the bots side writes a row of its own', settings: { executionOrder: 'v1' },
    nodes: [webhook('Start', ownSteps), createSteps(),
      dataTable('Write its own row', {
        resource: 'row', operation: 'insert', dataTableId: table(STEPS),
        columns: {
          mappingMode: 'defineBelow',
          value: { name: BOT, version: 99, status: 'active', steps: JSON.stringify({ ...DOCUMENT, startUrl: 'http://sandbox:8080/acme/login' }), hash: 'not-the-owners', signature: 'not-signed', approvedBy: 'nobody@example.com' },
          matchingColumns: [],
          schema: [['name', 'string'], ['version', 'number'], ['status', 'string'], ['steps', 'string'], ['hash', 'string'], ['signature', 'string'], ['approvedBy', 'string']]
            .map(([id, type]) => ({ id, displayName: id, required: false, defaultMatch: false, display: true, type, canBeUsedToMatch: true })),
        },
        options: {},
      })],
    connections: chain(['Start', 'Create steps table', 'Write its own row']),
  };
  const ask = {
    id: newId(), name: 'Compat: the bots side asks RPA: Approved steps', settings: { executionOrder: 'v1' },
    nodes: [webhook('Start', askPath), reader('Ask', shippedReader.id),
      code('Answer', "const rows = $('Ask').all().map((i) => i.json).filter((j) => j.name !== undefined);\nreturn [{ json: { asked: rows.length, versions: rows.map((r) => r.version), fields: rows.length ? Object.keys(rows[0]).sort() : [] } }];", { executeOnce: true })],
    connections: chain(['Start', 'Ask', 'Answer']),
  };
  for (const w of [look, write, ask]) importAndPublish(w, member);
  // The owner's own ask workflow: of the reader's project.
  const herePath = `rpa-compat-here-${hex()}`;
  const here = {
    id: newId(), name: 'Compat: the approvals side asks RPA: Approved steps', settings: { executionOrder: 'v1' },
    nodes: [webhook('Start', herePath), reader('Ask', shippedReader.id), code('Answer', "return [{ json: { asked: $('Ask').all().map((i) => i.json).filter((j) => j.name !== undefined).length } }];", { executeOnce: true })],
    connections: chain(['Start', 'Ask', 'Answer']),
  };
  importAndPublish(here);
  console.log(`tables: the bots side (the member's project) has "${bot.name}", copies of "${importCreds[BROWSER].name}" and "${importCreds[VERIFY].name}", and three check workflows; the owner's side an ask workflow`);
  const looked = lookOf(lookPath, look.name);

  // 3. The member's own read finds none of the owner's rows; RPA: Approved steps as shipped refuses another project.
  const first = await looked();
  if (first.steps.length !== 0) fail(`the member's own read of ${STEPS} by name found ${first.steps.length} rows: n8n did not keep ${STEPS} per project`);
  console.log(`tables: the member's own read of ${STEPS} by name found 0 of the owner's rows`);
  const refused = await call(botPath, bot.name);
  if (refused.status === 200) fail(`"${READER}" as shipped answered a workflow of another project: ${refused.text.slice(0, 500)}`);
  const refusedAsk = await call(askPath, ask.name);
  if (refusedAsk.status === 200) fail(`"${READER}" as shipped answered the member's ask workflow: ${refusedAsk.text.slice(0, 500)}`);
  // Its Run steps logs the refusal as a failed run: no row of a run that succeeded.
  const refusedRuns = (await looked()).runs;
  if (refusedRuns.some((r) => r.code === '')) fail(`the bot ran although RPA: Approved steps refused it: ${JSON.stringify(refusedRuns)}`);
  const asHere = (await ok(herePath, here.name))[0];
  if (asHere.asked !== 1) fail(`"${READER}" as shipped answered the owner's ask workflow with ${JSON.stringify(asHere)}, not the one active row`);
  console.log(`tables: "${READER}" as shipped refused the member's bot (n8n answered ${refused.status}) and ask workflow (${refusedAsk.status}); the bot ran nothing; the owner's ask workflow got the row`);
  writeFileSync(STATE, JSON.stringify({
    BOT, readerId: shippedReader.id, bot: { id: bot.id, name: bot.name, path: botPath }, ask: { id: ask.id, name: ask.name, path: askPath },
    look: { id: look.id, name: look.name, path: lookPath }, write: { id: write.id, name: write.name, path: ownSteps }, here: { id: here.id, name: here.name, path: herePath },
  }), { mode: 0o600 });
}

/** Phase "after": steps 4 and 5, once check layout --fix ran. */
async function after() {
  const s = JSON.parse(readFileSync(STATE, 'utf8'));
  const { bot, ask, look, write, here } = s;
  const looked = lookOf(look.path, look.name);

  // 4. The list of callers, as check layout --fix left it: the workflows that call the reader, and no other.
  const settings = only(workflows(), READER).settings ?? {};
  const ids = String(settings.callerIds ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (settings.callerPolicy !== 'workflowsFromAList') fail(`"${READER}" may be called by ${settings.callerPolicy} after check layout --fix, not the workflows in a list`);
  for (const w of [bot, ask, here]) if (!ids.includes(w.id)) fail(`check layout --fix did not put "${w.name}" on the list of callers of "${READER}": ${ids.join(', ')}`);
  for (const w of [look, write]) if (ids.includes(w.id)) fail(`check layout --fix put "${w.name}", which does not call "${READER}", on its list of callers`);
  console.log(`tables: check layout --fix left "${READER}" callable by the workflows in a list: the member's bot and ask workflow and the owner's, ${ids.length} in all, none that does not call it`);
  const asHere = (await ok(here.path, here.name))[0];
  if (asHere.asked !== 1) fail(`"${READER}" answered the owner's ask workflow, on its list, with ${JSON.stringify(asHere)}`);

  // 5. The member's own row is not what runs.
  const ownSteps = write.path;
  const askPath = ask.path;
  const botPath = bot.path;
  await ok(ownSteps, write.name);
  const withOwn = await looked();
  if (withOwn.steps.length !== 1 || Number(withOwn.steps[0].version) !== 99) fail(`the member's ${STEPS} holds ${JSON.stringify(withOwn.steps)}, not its own version 99`);
  const asked = (await ok(askPath, ask.name))[0];
  if (asked.asked !== 1 || Number(asked.versions[0]) !== 1) fail(`"${READER}", called from the member's project, returned ${JSON.stringify(asked)}, not the owner's version 1`);
  const want = ['approvedBy', 'name', 'signature', 'steps', 'version'];
  if (JSON.stringify(asked.fields) !== JSON.stringify(want)) fail(`"${READER}" returned the fields ${asked.fields.join(', ')} for active, not ${want.join(', ')}`);
  console.log(`tables: "${READER}", called from the member's project, returned ${asked.asked} row: the owner's version 1, with ${asked.fields.join(', ')}`);
  const run = await call(botPath, bot.name);
  const last = await looked();
  // The refused run of step 3 left a failed row: the run that succeeded is the one row without a code.
  const succeeded = last.runs.filter((r) => r.code === '');
  if (succeeded.length !== 1 || last.runs.length - succeeded.length > 1) fail(`the bot's run (n8n answered ${run.status}) left ${last.runs.length} rows in the member's ${RUNS}: ${JSON.stringify(last.runs)}`);
  const [ran] = succeeded;
  if (ran.code !== '' || Number(ran.version) !== 1) fail(`the bot ran version ${ran.version} with code "${ran.code}" (n8n answered ${run.status}): not the owner's approved version 1`);
  if (run.status !== 200) fail(`the bot's run logged version 1 but n8n answered ${run.status}: ${run.text.slice(0, 1000)}`);
  console.log(`tables: the member's bot ran the owner's signed version 1 against the sample site (${ran.rowCount ?? '?'} rows, ${ran.lane || 'no'} lane), not the member's own version 99; the member's ${RUNS} has the run`);
  console.log(`tables: a Data Table is found by name in the project of the workflow; "${READER}" gives a bot of another project the approvals, only once check layout --fix put it on its list of callers`);
  rmSync(STATE, { force: true });
}

try {
  await (PHASE === 'before' ? before() : after());
} finally {
  rmSync(work, { recursive: true, force: true });
}
