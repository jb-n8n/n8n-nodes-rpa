// Runs inside the n8n container, as n8n's user (docker/test/n8n-compat.sh pipes it to `node -`), with MEMBER_ID: the
// id of a member the script invited (a pending member has a personal project of their own, like every n8n user).
// It imports and publishes three tiny workflows with n8n's own command line, to check how n8n finds a Data Table by
// name; n8n-compat.sh then restarts n8n, so that it registers their webhooks, and calls them:
//   1. "Approvals side: write" (the owner's personal project; GET /webhook/compat-tables-write) makes playwright_steps
//      there and writes one row;
//   2. "Bots side: read and ask" (the member's personal project; GET /webhook/compat-tables-bots) makes playwright_steps
//      where it is, when missing, reads the row by name, then calls
//   3. "Approvals side: read" (the owner's project; This workflow can be called by: only the bots side's workflow), which
//      reads the row by name and returns it. The bots side answers how many rows each read found: { here, asked }.
// n8n's `execute` command cannot run them: it starts n8n without the Data Table module. Prints names only.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const member = process.env.MEMBER_ID;
const work = mkdtempSync(join(tmpdir(), 'n8n-compat-tables-'));
const TABLE = 'playwright_steps';
const BOT = 'compat-tables-bot';

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
if (!member || !/^[\w-]+$/.test(member)) fail('MEMBER_ID is not set: the id of the invited member');

function n8n(args) {
  const env = { ...process.env, N8N_RUNNERS_BROKER_PORT: '5681' };
  try {
    return execFileSync('n8n', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    fail(`n8n ${args[0]} failed (exit ${e.status}): ${String(e.stderr || '').slice(-2000)}`);
  }
}
const newId = () => randomBytes(12).toString('base64url').replace(/[-_]/g, 'x').slice(0, 16);
let at = 0;
const node = (name, type, typeVersion, parameters, extra = {}) => ({ id: randomUUID(), name, type, typeVersion, position: [++at * 220, 0], parameters, ...extra });
const chain = (...names) => Object.fromEntries(names.slice(0, -1).map((n, i) => [n, { main: [[{ node: names[i + 1], type: 'main', index: 0 }]] }]));
const webhook = (path) => node('Called by the check', 'n8n-nodes-base.webhook', 2, { httpMethod: 'GET', path, responseMode: 'lastNode', options: {} }, { webhookId: randomUUID() });
const byName = { __rl: true, mode: 'name', value: TABLE };
const makeTable = (name) => node(name, 'n8n-nodes-base.dataTable', 1.1, {
  resource: 'table', operation: 'create', tableName: TABLE,
  columns: { column: [{ name: 'name', type: 'string' }, { name: 'version', type: 'number' }] }, options: { createIfNotExists: true },
});
const readRow = (name) => node(name, 'n8n-nodes-base.dataTable', 1.1, {
  resource: 'row', operation: 'get', dataTableId: byName, matchType: 'allConditions',
  filters: { conditions: [{ keyName: 'name', condition: 'eq', keyValue: BOT }] }, returnAll: false, limit: 1,
}, { alwaysOutputData: true, executeOnce: true });
const count = (name) => `$('${name}').all().filter((i) => i.json.name === '${BOT}').length`;

const ids = { write: newId(), read: newId(), bots: newId() };
const workflows = [
  {
    id: ids.write, name: 'Approvals side: write', settings: { executionOrder: 'v1' },
    nodes: [
      webhook('compat-tables-write'),
      makeTable('Make the table'),
      node('Write the row', 'n8n-nodes-base.dataTable', 1.1, {
        resource: 'row', operation: 'insert', dataTableId: byName,
        columns: {
          mappingMode: 'defineBelow', value: { name: BOT, version: 1 }, matchingColumns: [],
          schema: [
            { id: 'name', displayName: 'name', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true },
            { id: 'version', displayName: 'version', required: false, defaultMatch: false, display: true, type: 'number', canBeUsedToMatch: true },
          ],
        },
        options: {},
      }),
    ],
    connections: chain('Called by the check', 'Make the table', 'Write the row'),
  },
  {
    id: ids.read, name: 'Approvals side: read',
    settings: { executionOrder: 'v1', callerPolicy: 'workflowsFromAList', callerIds: ids.bots },
    nodes: [node('Called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' }), readRow('Read the row')],
    connections: chain('Called', 'Read the row'),
  },
  {
    id: ids.bots, name: 'Bots side: read and ask', settings: { executionOrder: 'v1' },
    nodes: [
      webhook('compat-tables-bots'),
      makeTable('Make the table where it is'),
      readRow('Read the row here'),
      node('Ask the approvals side', 'n8n-nodes-base.executeWorkflow', 1.2, {
        source: 'database', workflowId: { __rl: true, mode: 'id', value: ids.read }, mode: 'once', options: { waitForSubWorkflow: true },
      }),
      node('Answer', 'n8n-nodes-base.set', 3.4, {
        mode: 'raw', jsonOutput: `={{ { here: ${count('Read the row here')}, asked: ${count('Ask the approvals side')} } }}`, options: {},
      }, { executeOnce: true }),
    ],
    connections: chain('Called by the check', 'Make the table where it is', 'Read the row here', 'Ask the approvals side', 'Answer'),
  },
];

try {
  for (const [i, workflow] of workflows.entries()) {
    const input = join(work, `${i}.json`);
    writeFileSync(input, JSON.stringify(workflow));
    // The bots side is the member's; the approvals side is the owner's (import's default).
    n8n(['import:workflow', `--input=${input}`, ...(workflow.id === ids.bots ? [`--userId=${member}`] : [])]);
    n8n(['publish:workflow', `--id=${workflow.id}`]);
  }
  const exportFile = join(work, 'workflows.json');
  n8n(['export:workflow', '--all', `--output=${exportFile}`]);
  const there = JSON.parse(readFileSync(exportFile, 'utf8')).filter((w) => Object.values(ids).includes(w.id));
  if (there.length !== 3) fail(`${there.length} of the three workflows are in n8n after the import`);
  console.log('tables: imported and published "Approvals side: write" and "Approvals side: read" (the owner\'s) and "Bots side: read and ask" (the member\'s)');
} finally {
  rmSync(work, { recursive: true, force: true });
}
