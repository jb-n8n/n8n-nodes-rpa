// `npx n8n-nodes-rpa check layout [--fix]` (setup/check-layout.mts): whether this n8n is laid out so that the people
// who edit bots cannot approve them, and whether each bot can get its approved steps from RPA: Approved steps. A stand-in for n8n's public API (in memory, on 127.0.0.1) answers as n8n
// 2.45 does; each finding has its own fixture. The fix's write is compared with the workflow before it, and the workflow
// it leaves behind runs a 0.2 HMAC approval on a version 2 node through the Legacy HMAC Key alone.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkTrust, signScript, type Script, type TaskInput } from 'n8n-rpa-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVED_STEPS_WORKFLOW as NODE_APPROVED_STEPS_WORKFLOW, FROM_APPROVED_BOT as NODE_FROM_APPROVED_BOT, STEPS_FROM } from '../nodes/Playwright/operations/approvedBot.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { SHIPPED_WORKFLOWS, withStamp } from '../nodes/Playwright/shipped-workflows.js';
import { APPROVED_STEPS_WORKFLOW, calledIds, FROM_APPROVED_BOT } from '../setup/callers.mjs';
import { runCli } from '../setup/cli.mjs';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { APPROVER } from './fixtures.js';
import { harness } from './harness.js';

type Json = Record<string, any>;
const N8N_KEY = `n8n_api_${randomBytes(24).toString('hex')}`;
const RPA = 'n8n-nodes-rpa.playwright';
const SIGNING = 'playwrightScriptSigningApi';
const VERIFY = 'rpaStepVerifyApi';
const SITE = 'playwrightSiteLoginApi';
const SECRETS = 'rpaSecretVariablesApi';

const node = (name: string, type: string, parameters: Json = {}, credentials?: Json, more: Json = {}): Json => ({
  id: `id-${name}`, name, type, typeVersion: 2, position: [100, 200], parameters, ...(credentials ? { credentials } : {}), ...more,
});
const owned = (projectId: string) => [{ role: 'workflow:owner', projectId }];
const cred = (id: string, name: string, type: string, owner: string, users: string[] = []) => ({
  id, name, type, shared: [{ id: owner, name: `project ${owner}`, role: 'credential:owner' }, ...users.map((u) => ({ id: u, name: `project ${u}`, role: 'credential:user' }))],
});
const TABLE = 'n8n-nodes-base.dataTable';
/** Options → Approved Steps Workflow and an Execute Workflow node, as the setup command picks RPA: Approved steps. */
const READER_PICK = { __rl: true, mode: 'list', value: 'w-reader', cachedResultName: 'RPA: Approved steps' };
const callReader = (name: string, id = 'w-reader') => node(name, 'n8n-nodes-base.executeWorkflow', { source: 'database', workflowId: { ...READER_PICK, value: id } }, undefined, { typeVersion: 1.2 });
/** Run Steps with Steps From → An Approved Bot: it calls the workflow picked in Approved Steps Workflow itself. */
const approvedRun = (name: string, picked: unknown = READER_PICK, credentials: Json = { [VERIFY]: V1 }, more: Json = {}) =>
  node(name, RPA, { operation: 'runSteps', stepsFrom: 'approved', botName: 'invoices', approvedStepsWorkflow: picked }, credentials, more);
/** A bot of "RPA bots" whose only call of the reader is its Run steps (Steps From → An Approved Bot), as generated now. */
const approvedBot = (id: string, name: string, nodes: Json[] = [approvedRun('Run steps')], more: Json = {}): Json => ({
  id, name, shared: owned('p-bots'), active: true, isArchived: false, settings: {}, connections: {}, nodes, ...more,
});
const STEPS_ROWS = node('Rows', TABLE, { resource: 'row', operation: 'get', dataTableId: { __rl: true, mode: 'name', value: 'playwright_steps' } });
/** A copy of the reader in "RPA bots", by its name; with `stamped`, renamed but carrying the reader's stamp. */
const readerCopy = (stamped = false): Json => {
  const w = { id: 'w-copy', name: stamped ? 'Bot steps' : 'RPA: Approved steps', shared: owned('p-bots'), active: true, isArchived: false, versionId: 'c1', activeVersionId: 'c1', settings: { callerPolicy: 'workflowsFromSameOwner' }, connections: {}, nodes: [STEPS_ROWS] };
  return stamped ? withStamp(w, { id: SHIPPED_WORKFLOWS.approvedSteps.id, version: '0.3.0' }) : w;
};
/** A workflow of the owner's personal project that calls the copy, which does not let it in. */
const copyCaller = (): Json => ({ id: 'w-copy-caller', name: 'Copy reader', shared: owned('p-owner'), active: false, isArchived: false, settings: {}, connections: {}, nodes: [callReader('Read', 'w-copy')] });
const S1 = { id: 's1', name: 'RPA Step Signing' };
const V1 = { id: 'v1', name: 'RPA Step Verification' };
const SITE1 = { id: 'site1', name: 'Portal login' };

/** A layout with no finding: approvals and the key in "RPA approvals", bots and the agent entry in "RPA bots". */
function goodLayout(): { workflows: Json[]; credentials: Json[]; projects: Json[]; members: Record<string, Json[]>; users: Json[] } {
  return {
    projects: [
      { id: 'p-appr', name: 'RPA approvals', type: 'team' },
      { id: 'p-bots', name: 'RPA bots', type: 'team' },
      { id: 'p-owner', name: 'Olga Owner <owner@example.com>', type: 'personal' },
    ],
    users: [
      { id: 'u-owner', email: 'owner@example.com', role: 'global:owner' },
      { id: 'u-agent', email: 'agent@example.com', role: 'global:member' },
      { id: 'u-dev', email: 'dev@example.com', role: 'global:member' },
      { id: 'u-appr', email: 'approver@example.com', role: 'global:member' },
    ],
    members: {
      'p-appr': [{ id: 'u-appr', email: 'approver@example.com', role: 'project:admin' }],
      'p-bots': [{ id: 'u-agent', email: 'agent@example.com', role: 'project:editor' }, { id: 'u-dev', email: 'dev@example.com', role: 'project:editor' }],
      'p-owner': [{ id: 'u-owner', email: 'owner@example.com', role: 'project:personalOwner' }],
    },
    credentials: [
      cred('s1', 'RPA Step Signing', SIGNING, 'p-appr'),
      cred('v1', 'RPA Step Verification', VERIFY, 'p-bots', ['p-appr']),
      cred('site1', 'Portal login', SITE, 'p-bots', ['p-appr']),
      cred('sv1', 'Bot secrets', SECRETS, 'p-bots'),
    ],
    workflows: [
      {
        id: 'w-form', name: 'RPA: Import and approve a bot', shared: owned('p-appr'), active: true, isArchived: false, versionId: 'f1', activeVersionId: 'f1', settings: { availableInMCP: false }, connections: {},
        nodes: [
          node('Import steps', RPA, { operation: 'importSteps', options: { approvedStepsWorkflowId: READER_PICK } }, { [VERIFY]: V1 }), node('Sign steps', RPA, { operation: 'signSteps' }, { [SIGNING]: S1, [SITE]: SITE1 }),
          node('Save signed steps', TABLE, { resource: 'row', operation: 'insert', dataTableId: { __rl: true, mode: 'name', value: 'playwright_steps' } }),
        ],
      },
      {
        id: 'w-reader', name: 'RPA: Approved steps', shared: owned('p-appr'), active: true, isArchived: false, versionId: 'r1', activeVersionId: 'r1', updatedAt: '2026-11-30T10:00:00.000Z',
        settings: { executionOrder: 'v1', availableInMCP: false, callerPolicy: 'workflowsFromAList', callerIds: 'w-entry,w-bot' }, connections: {},
        nodes: [node('Rows', TABLE, { resource: 'row', operation: 'get', dataTableId: { __rl: true, mode: 'name', value: 'playwright_steps' } })],
      },
      {
        id: 'w-email', name: 'RPA: Approve by email', shared: owned('p-appr'), active: true, isArchived: false, versionId: 'e1', activeVersionId: 'e1', settings: { availableInMCP: false }, connections: {},
        nodes: [node('Sign steps', RPA, { operation: 'signSteps' }, { [SIGNING]: S1 })],
      },
      {
        id: 'w-entry', name: 'RPA: Coding agent access', shared: owned('p-bots'), active: true, isArchived: false, versionId: 'a1', activeVersionId: 'a1', settings: { availableInMCP: true }, connections: {},
        nodes: [
          node('Check the active version', RPA, { operation: 'signSteps', checkOnly: true }, { [VERIFY]: V1, [SITE]: SITE1 }), callReader('Rows of the bot'),
          node('Try steps', RPA, { operation: 'importSteps', options: { tryOnly: true } }, { [VERIFY]: V1 }),
          node('Import for approval', RPA, { operation: 'importSteps', options: { approvedStepsWorkflowId: READER_PICK } }, { [VERIFY]: V1 }),
        ],
      },
      {
        id: 'w-bot', name: 'Orders bot', shared: owned('p-bots'), active: true, isArchived: false, versionId: 'b1', activeVersionId: 'b1',
        settings: { executionOrder: 'v1', timezone: 'Europe/Berlin', availableInMCP: false },
        connections: { Every: { main: [[{ node: 'Run steps', type: 'main', index: 0 }]] } },
        nodes: [node('Every', 'n8n-nodes-base.scheduleTrigger', { rule: { interval: [{ field: 'hours' }] } }), node('Run steps', RPA, { operation: 'runSteps', steps: '={{ $json.steps }}', options: { maxSeconds: 90 } }, { [VERIFY]: V1, [SITE]: SITE1 }), callReader('Get active steps')],
      },
      { id: 'w-old', name: 'Archived bot', shared: owned('p-appr'), active: false, isArchived: true, versionId: 'o1', activeVersionId: null, settings: {}, connections: {}, nodes: [node('Run steps', RPA, { operation: 'runSteps' }, { [SIGNING]: S1 })] },
    ],
  };
}

interface Seen { method: string; path: string; query: string; body?: Json }
let server: Server;
let url: string;
let state: ReturnType<typeof goodLayout> & {
  requests: Seen[]; noProjects?: boolean; projectsForbidden?: boolean; membersForbidden?: boolean; tests: Record<string, Json>;
  publishForbidden?: boolean; tamper?: boolean; putRefused?: boolean; personalOf?: Record<string, Json>;
};

const json = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const list = (res: ServerResponse, data: unknown[]) => json(res, 200, { data, nextCursor: null });

function handle(req: IncomingMessage, res: ServerResponse, text: string) {
  const u = new URL(req.url ?? '', 'http://x');
  const body = text ? JSON.parse(text) : undefined;
  const path = u.pathname.replace(/^\/api\/v1/, '');
  state.requests.push({ method: req.method ?? '', path, query: u.search, ...(body ? { body } : {}) });
  if (req.headers['x-n8n-api-key'] !== N8N_KEY) return json(res, 401, { message: 'unauthorized' });
  if (req.method === 'GET' && path === '/workflows') return list(res, state.workflows);
  if (req.method === 'GET' && path === '/credentials') return list(res, state.credentials);
  if (req.method === 'GET' && path === '/users') return list(res, state.users);
  if (req.method === 'GET' && path === '/projects') {
    if (state.noProjects) return json(res, 403, { message: 'Your license does not allow for feat:projectRole:admin. To enable feat:projectRole:admin, please upgrade to a license that supports this feature.' });
    if (state.projectsForbidden) return json(res, 403, { message: 'Forbidden' });
    return list(res, state.projects);
  }
  const members = /^\/projects\/([^/]+)\/users$/.exec(path);
  if (members && req.method === 'GET') return state.membersForbidden ? json(res, 403, { message: 'Forbidden' }) : list(res, state.members[members[1]] ?? []);
  const test = /^\/credentials\/([^/]+)\/test$/.exec(path);
  if (test && req.method === 'POST') return json(res, 200, state.tests[test[1]] ?? { status: 'Error', message: 'no test' });
  const wf = /^\/workflows\/([^/]+)$/.exec(path);
  const w = wf && state.workflows.find((x) => x.id === wf[1]);
  if (!w) return json(res, 404, { message: 'Not Found' });
  if (req.method === 'GET') {
    // GET /workflows/{id} names the owner project with its type and creator.
    const project = state.personalOf?.[w.id] ?? { id: w.shared[0].projectId, type: state.projects.find((p) => p.id === w.shared[0].projectId)?.type ?? 'team' };
    return json(res, 200, { ...w, shared: [{ role: 'workflow:owner', projectId: project.id, project }] });
  }
  if (req.method === 'PUT') {
    if (state.putRefused) return json(res, 404, { message: 'You do not have permission to update this workflow. Ask the owner to share it with you.' });
    // As n8n 2.45: a new version, published again when the workflow is published, unless the key may not publish.
    if (!state.tamper) Object.assign(w, { name: body.name, nodes: body.nodes, connections: body.connections, settings: body.settings });
    w.versionId = `${w.versionId}+1`;
    const republish = w.activeVersionId && u.searchParams.get('publishIfActive') !== 'false';
    if (republish && state.publishForbidden) return json(res, 403, { message: 'The update was saved as a draft but not published', reason: 'insufficient_api_key_scope', versionId: w.versionId });
    if (republish) w.activeVersionId = w.versionId;
    return json(res, 200, w);
  }
  return json(res, 405, { message: 'no' });
}

const ON = (what: string) => ({ status: 'OK', message: `Valid: ${what}. Require Instance Policy: on.` });
const OFF = (what: string) => ({ status: 'OK', message: `Valid: ${what}. Require Instance Policy: off.` });

beforeEach(async () => {
  state = { ...goodLayout(), requests: [], tests: { site1: ON('1 site(s) the browser may open, 1 password page(s), 0 form(s) it may submit'), sv1: ON('1 secret variable(s): pw'), s1: { status: 'OK', message: 'Signing key accepted' }, v1: { status: 'OK', message: 'Valid. Public keys: none. Revoked versions: none. A Legacy HMAC Key is set: it can also approve steps in the 0.2 format, so empty it once no 0.2 approval remains.' } } };
  server = createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c));
    req.on('end', () => handle(req, res, text));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv('N8N_API_KEY', N8N_KEY);
  vi.stubEnv('RPA_POLICY', '{"version":1}');
  vi.stubEnv('RPA_POLICY_FILE', undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Runs the command; `answer` is what the person types at the one question (undefined: no terminal). */
async function check(args: string[] = [], answer?: string) {
  let out = '';
  let err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((err += String(chunk)), true));
  const asked: string[] = [];
  const code = await runCli(['check', 'layout', '--url', url, ...args], {
    layout: { interactive: () => answer !== undefined, ask: async (q: string) => { asked.push(q); return answer ?? ''; } },
  });
  vi.restoreAllMocks();
  return { code, out, err, all: out + err, asked };
}
const puts = () => state.requests.filter((r) => r.method === 'PUT');
const wf = (id: string) => state.workflows.find((w) => w.id === id) as Json;
const findings = async (args: string[] = []) => JSON.parse((await check([...args, '--json'])).out).data.findings as Json[];

describe('check layout: a layout with nothing to report', () => {
  it('exits 0, says so, changes nothing and reads no credential data', async () => {
    const r = await check();
    expect(r.code).toBe(0);
    expect(r.out).toContain('No findings');
    expect(state.requests.filter((q) => q.method !== 'GET' && !/\/test$/.test(q.path))).toEqual([]);
    // Only n8n's own tests of the two secret-holding credentials; never a credential's data, never another credential's test.
    expect(state.requests.filter((q) => q.method === 'POST').map((q) => q.path).sort()).toEqual(['/credentials/site1/test', '/credentials/sv1/test']);
    expect(state.requests.some((q) => /^\/credentials\/[^/]+$/.test(q.path))).toBe(false);
    expect(r.all).not.toContain(N8N_KEY);
  });
  it('--json: ok, no findings, and what it could not check apart', async () => {
    const r = await check(['--json']);
    const env = JSON.parse(r.out);
    expect(env).toMatchObject({ ok: true, command: 'check layout', data: { findings: [] } });
    // Which user the MCP connects as is never in n8n's API: said apart, with what to look at by hand.
    expect(env.data.couldNotCheck.map((c: Json) => c.what)).toEqual(["Which n8n user the coding agent's MCP connects as"]);
  });
});

describe('check layout: each finding, one sentence, exit 1', () => {
  it('a Run Steps node that still holds RPA Step Signing', async () => {
    wf('w-bot').nodes[1].credentials[SIGNING] = S1;
    const r = await check();
    expect(r.code).toBe(1);
    expect(r.all).toContain('Workflow "Orders bot", node "Run steps": Run Steps holds RPA Step Signing "RPA Step Signing", so the key that approves bots can be used by a workflow that runs them. Fix: npx n8n-nodes-rpa check layout --fix (it picks RPA Step Verification there and clears RPA Step Signing).');
    // An archived workflow is not counted.
    expect(r.all).not.toContain('Archived bot');
    expect(r.asked).toEqual([]);
    expect(puts()).toEqual([]);
  });
  it('another RPA node that holds RPA Step Signing outside the approvals side: the agent entry\'s Check Only node', async () => {
    wf('w-entry').nodes[0].credentials = { [SIGNING]: S1, [SITE]: SITE1 };
    const f = await findings();
    expect(f.map((x) => x.code)).toEqual(['signing_outside_approvals']);
    expect(f[0].sentence).toBe('Workflow "RPA: Coding agent access" in project "RPA bots", node "Check the active version": holds RPA Step Signing "RPA Step Signing" outside the approvals side, so whoever edits that workflow can use the key that approves bots. Fix: in n8n, pick RPA Step Verification on that node and clear RPA Step Signing.');
    // In the approvals project, the approval workflows hold it: nothing to report.
    wf('w-entry').shared = owned('p-appr');
    expect((await findings()).map((x) => x.code)).not.toContain('signing_outside_approvals');
  });
  it('an approval workflow and bot workflows in the same project', async () => {
    wf('w-email').shared = owned('p-bots');
    const f = await findings();
    expect(f.map((x) => x.code)).toContain('approvals_with_bots');
    expect(f.find((x) => x.code === 'approvals_with_bots')?.sentence).toBe('Project "RPA bots" holds the approval workflow "RPA: Approve by email" and the bot workflow "Orders bot", so whoever edits bots there can also change how they are approved. Fix: move the approval workflows to a project of their own in n8n (the workflow\'s menu → Move).');
  });
  it('the signing credential shared with a project of bot editors', async () => {
    state.credentials[0] = cred('s1', 'RPA Step Signing', SIGNING, 'p-appr', ['p-bots']);
    const f = await findings();
    expect(f.map((x) => x.sentence)).toContain('RPA Step Signing "RPA Step Signing" is shared with project "RPA bots", which holds the bot workflow "Orders bot", so whoever edits bots there can use the key that approves them. Fix: in n8n, stop sharing "RPA Step Signing" with "RPA bots": keep it in the approvals project only.');
  });
  it('a person in the approvals project who edits bots', async () => {
    state.members['p-bots'].push({ id: 'u-appr', email: 'approver@example.com', role: 'project:editor' });
    const f = await findings();
    expect(f.map((x) => x.sentence)).toContain('approver@example.com is in project "RPA approvals", which holds the approval workflows and the signing key, and edits in project "RPA bots", which holds bot workflows, so one person can change a bot and approve it. Fix: take approver@example.com out of one of the two projects in n8n (the project\'s Settings → Members).');
    // A viewer of the bots project edits nothing there.
    state.members['p-bots'].at(-1)!.role = 'project:viewer';
    expect((await findings()).map((x) => x.code)).not.toContain('approver_edits_bots');
  });
  it("the coding agent's access wider than a member of the bots project: its workflow in an owner's personal project", async () => {
    wf('w-entry').shared = owned('p-owner');
    state.personalOf = { 'w-entry': { id: 'p-owner', type: 'personal', creatorId: 'u-owner' } };
    const f = await findings();
    expect(f.map((x) => x.sentence)).toContain('The coding agent\'s workflow "RPA: Coding agent access" is in the personal project of owner@example.com, an n8n owner, so the agent connected as that user reaches every credential, the signing key included. Fix: move it to the bots project and connect the n8n MCP as a member of that project only.');
  });
  it("the coding agent's workflow in a project that holds the signing key", async () => {
    state.credentials[0] = cred('s1', 'RPA Step Signing', SIGNING, 'p-bots');
    const f = await findings();
    expect(f.map((x) => x.sentence)).toContain('The coding agent\'s workflow "RPA: Coding agent access" is in project "RPA bots", which also holds the signing key "RPA Step Signing", so the agent\'s n8n user reaches what approves bots. Fix: move it to a project of bots only and connect the n8n MCP as a member of that project.');
  });
  it('a secret-holding credential without Require Instance Policy while a policy is in force', async () => {
    state.tests.site1 = OFF('1 site(s) the browser may open, 1 password page(s), 0 form(s) it may submit');
    state.tests.sv1 = OFF('1 secret variable(s): pw');
    const r = await check();
    expect(r.code).toBe(1);
    expect(r.all).toContain('RPA Site Login "Portal login" has Require Instance Policy off while this n8n runs under an instance policy, so a worker started without the policy file still uses its secrets. Fix: turn on Require Instance Policy in "Portal login" in n8n.');
    expect(r.all).toContain('RPA Secret Variables "Bot secrets" has Require Instance Policy off');
    // Only the switch's word is read from n8n's answer: the counts in the test message are never printed.
    expect(r.all).not.toContain('password page');
  });
  it('without a policy where it runs: a note, not a finding, and no credential is tested', async () => {
    vi.stubEnv('RPA_POLICY', undefined);
    state.tests.site1 = OFF('x');
    const r = await check(['--json']);
    const env = JSON.parse(r.out);
    expect(r.code).toBe(0);
    expect(env.data.findings).toEqual([]);
    expect(env.data.notes.join(' ')).toContain('No instance policy where this runs (RPA_POLICY_FILE or RPA_POLICY)');
    expect(state.requests.some((q) => /\/test$/.test(q.path))).toBe(false);
  });
  it('a test that does not say the switch (an older node) is a Could not check, not a finding', async () => {
    state.tests.site1 = { status: 'OK', message: 'Valid: 1 site(s) the browser may open, 1 password page(s), 0 form(s) it may submit' };
    const r = await check(['--json']);
    const env = JSON.parse(r.out);
    expect(r.code).toBe(0);
    expect(env.data.couldNotCheck.map((c: Json) => c.what)).toContain('Whether RPA Site Login "Portal login" has Require Instance Policy on');
  });
  it('a licence without projects: one plain finding, and the findings that still make sense', async () => {
    state.noProjects = true;
    wf('w-bot').nodes[1].credentials[SIGNING] = S1;
    wf('w-email').shared = owned('p-bots');
    const r = await check(['--json']);
    const env = JSON.parse(r.out);
    expect(r.code).toBe(1);
    expect(env.data.findings.map((x: Json) => x.code)).toEqual(['no_projects', 'signing_on_run_steps']);
    expect(env.data.findings[0].sentence).toBe('This n8n has no projects, so approvals and bots cannot be separated here. Fix: an n8n licence with projects, then move the approval workflows and RPA Step Signing to a project of their own.');
  });
  it('members it may not read: Could not check, the rest is still checked', async () => {
    state.membersForbidden = true;
    wf('w-bot').nodes[1].credentials[SIGNING] = S1;
    const r = await check(['--json']);
    const env = JSON.parse(r.out);
    expect(r.code).toBe(1);
    expect(env.data.couldNotCheck.map((c: Json) => c.what)).toContain('Who is in which project');
  });
});

describe('check layout: RPA: Approved steps, who may call it, and who reads playwright_steps', () => {
  const sentences = async () => (await findings()).map((x) => x.sentence);

  it('the reader callable by any workflow', async () => {
    wf('w-reader').settings = { executionOrder: 'v1', callerPolicy: 'any' };
    expect(await sentences()).toEqual(['"RPA: Approved steps" can be called by any workflow, so every workflow of every user of this n8n can read every bot\'s steps and who approved them. Fix: in n8n, set its Settings → This workflow can be called by to the workflows in a list.']);
  });

  it('a workflow that calls the reader and is not let in: of another project, or of its own when the setting is a list', async () => {
    wf('w-reader').settings = { callerPolicy: 'workflowsFromAList', callerIds: 'w-entry' };
    expect(await sentences()).toEqual(['Workflow "Orders bot" in project "RPA bots" calls "RPA: Approved steps" of project "RPA approvals", which does not let it in (This workflow can be called by), so it cannot run. Fix: npx n8n-nodes-rpa check layout --fix (it puts "Orders bot" on the list of callers of "RPA: Approved steps").']);
    // As shipped (its own project only): the entry and the bot of "RPA bots" are shut out.
    wf('w-reader').settings = { callerPolicy: 'workflowsFromSameOwner' };
    expect((await findings()).filter((x) => x.code === 'reader_caller_not_listed').map((x) => x.workflow.id)).toEqual(['w-entry', 'w-bot']);
    // n8n lets in only the workflows on a list, those of the reader's own project too.
    wf('w-reader').settings = { callerPolicy: 'workflowsFromAList', callerIds: 'w-entry,w-bot' };
    state.workflows.push({ id: 'w-own', name: 'Approvals report', shared: owned('p-appr'), active: false, isArchived: false, settings: {}, connections: {}, nodes: [callReader('Read')] });
    expect((await findings()).map((x) => [x.code, x.workflow?.id])).toEqual([['reader_caller_not_listed', 'w-own']]);
  });

  it('a Run Steps node with Steps From → An Approved Bot calls the reader as an Execute Workflow node does: judged the same, and a bot of the shape before it still is', async () => {
    state.workflows.push(
      approvedBot('w-new-shape', 'Invoices bot'),
      approvedBot('w-by-id', 'Payments bot', [approvedRun('Run steps', { __rl: true, mode: 'id', value: 'w-reader' })]),
      // Not callers: the node off, Steps From on This Node's Input, an expression in Approved Steps Workflow, another workflow picked.
      approvedBot('w-off', 'Bot turned off', [approvedRun('Run steps', READER_PICK, { [VERIFY]: V1 }, { disabled: true })]),
      approvedBot('w-input', 'Bot from its input', [node('Run steps', RPA, { operation: 'runSteps', stepsFrom: 'input', approvedStepsWorkflow: READER_PICK }, { [VERIFY]: V1 })]),
      approvedBot('w-expr', 'Bot with an expression', [approvedRun('Run steps', { __rl: true, mode: 'id', value: "={{ 'w-reader' }}" })]),
      approvedBot('w-other', 'Bot of another reader', [approvedRun('Run steps', { __rl: true, mode: 'id', value: 'w-elsewhere' })]),
    );
    // The bot of the shape before (w-bot: Get active steps, an Execute Workflow node) and the new ones, shut out alike.
    wf('w-reader').settings = { callerPolicy: 'workflowsFromAList', callerIds: 'w-entry' };
    const f = (await findings()).filter((x) => x.code === 'reader_caller_not_listed');
    expect(f.map((x) => x.workflow.id)).toEqual(['w-bot', 'w-new-shape', 'w-by-id']);
    expect(f[1].sentence).toBe('Workflow "Invoices bot" in project "RPA bots" calls "RPA: Approved steps" of project "RPA approvals", which does not let it in (This workflow can be called by), so it cannot run. Fix: npx n8n-nodes-rpa check layout --fix (it puts "Invoices bot" on the list of callers of "RPA: Approved steps").');
    // On the list: no finding for either shape.
    wf('w-reader').settings = { callerPolicy: 'workflowsFromAList', callerIds: 'w-entry,w-bot,w-new-shape,w-by-id' };
    expect((await findings()).filter((x) => x.code === 'reader_caller_not_listed')).toEqual([]);
  });

  it('a bot whose Run steps has Steps From → An Approved Bot is still found holding RPA Step Signing, or using playwright_steps itself', async () => {
    state.workflows.push(approvedBot('w-new-shape', 'Invoices bot', [approvedRun('Run steps', READER_PICK, { [VERIFY]: V1, [SIGNING]: S1 }), STEPS_ROWS]));
    wf('w-reader').settings = { callerPolicy: 'workflowsFromAList', callerIds: 'w-entry,w-bot,w-new-shape' };
    expect((await findings()).map((x) => [x.code, x.workflow?.id])).toEqual([['signing_on_run_steps', 'w-new-shape'], ['steps_table_direct', 'w-new-shape']]);
  });

  it('a workflow outside the approvals project that uses playwright_steps itself; not the four shipped ones that are meant to', async () => {
    state.workflows.push(
      { id: 'w-own-table', name: 'Bot with its own table', shared: owned('p-bots'), active: true, isArchived: false, settings: {}, connections: {}, nodes: [node('Get active steps', TABLE, { resource: 'row', operation: 'get', dataTableId: { __rl: true, mode: 'name', value: 'playwright_steps' } })] },
      { id: 'w-ops', name: 'RPA: Operations', shared: owned('p-bots'), active: true, isArchived: false, settings: {}, connections: {}, nodes: [node('Delete old rows', TABLE, { resource: 'row', operation: 'deleteRows', dataTableId: { __rl: true, mode: 'name', value: 'playwright_steps' } })] },
    );
    expect(await sentences()).toEqual(['Workflow "Bot with its own table" in project "RPA bots" uses playwright_steps itself, so it gets that project\'s own table, which no approval writes, in place of the approved steps. Fix: in n8n, delete its Data Table node and set Steps From on its Run Steps node to An Approved Bot, with the bot\'s name in Bot Name and RPA: Approved steps in Approved Steps Workflow.']);
  });

  it('an Import Steps node of the import form or the agent entry that hands a bot over with no reader picked (Try Only hands none over)', async () => {
    delete wf('w-form').nodes[0].parameters.options.approvedStepsWorkflowId;
    delete wf('w-entry').nodes[3].parameters.options.approvedStepsWorkflowId;
    expect(await sentences()).toEqual([
      'Workflow "RPA: Import and approve a bot", node "Import steps": Import Steps names no RPA: Approved steps, so the bot it hands over has nothing to get its approved steps from. Fix: in n8n, pick RPA: Approved steps in its Options → Approved Steps Workflow.',
      'Workflow "RPA: Coding agent access", node "Import for approval": Import Steps names no RPA: Approved steps, so the bot it hands over has nothing to get its approved steps from. Fix: in n8n, pick RPA: Approved steps in its Options → Approved Steps Workflow.',
    ]);
  });

  it('a copy of the reader in the bots project, by its name or by a copied stamp: its own finding, its callers not judged, and playwright_steps used there still found', async () => {
    const own = { id: 'w-own-table', name: 'Bot with its own table', shared: owned('p-bots'), active: true, isArchived: false, settings: {}, connections: {}, nodes: [STEPS_ROWS] };
    for (const stamped of [false, true]) {
      state.workflows = [...goodLayout().workflows, readerCopy(stamped), copyCaller(), own];
      const f = await findings();
      expect(f.map((x) => [x.code, x.workflow?.id])).toEqual([['reader_copy', 'w-copy'], ['steps_table_direct', 'w-own-table']]);
      expect(f[0].sentence).toBe(`Workflow "${stamped ? 'Bot steps' : 'RPA: Approved steps'}" in project "RPA bots" is a copy of RPA: Approved steps outside the approvals side, so it answers from that project's own playwright_steps, which no approval writes, and whoever edits there can change what bots get as approved steps. Fix: in n8n, delete it or rename it, and point the workflows that call it at RPA: Approved steps of project "RPA approvals".`);
    }
    // A reader alone does not make a project the approvals side: with the copy "allowing any workflow", only the copy finding.
    state.workflows = [...goodLayout().workflows, { ...readerCopy(), settings: { callerPolicy: 'any' } }];
    expect((await findings()).map((x) => x.code)).toEqual(['reader_copy']);
  });

  it('no copy finding without projects, nor where one project holds it all', async () => {
    state.workflows.push(readerCopy());
    state.noProjects = true;
    expect((await findings()).map((x) => x.code)).not.toContain('reader_copy');
    state.noProjects = false;
    for (const w of state.workflows) w.shared = owned('p-appr');
    for (const c of state.credentials) c.shared = [{ id: 'p-appr', name: 'RPA approvals', role: 'credential:owner' }];
    expect((await findings()).map((x) => x.code)).not.toContain('reader_copy');
  });

  it("a reader whose settings do not say who may call it: Could not check (this n8n's default decides), and its callers are not judged", async () => {
    wf('w-reader').settings = { executionOrder: 'v1', availableInMCP: false };
    const r = await check(['--json']);
    const env = JSON.parse(r.out);
    expect(r.code).toBe(0);
    expect(env.data.findings).toEqual([]);
    expect(env.data.couldNotCheck).toContainEqual({ what: 'Who may call "RPA: Approved steps"', look: "it has no This workflow can be called by of its own, so this n8n's default (N8N_WORKFLOW_CALLER_POLICY_DEFAULT_OPTION) decides, which n8n's API does not show. Set it in the workflow's settings in n8n: the workflows in a list." });
    const fix = await check(['--fix'], 'CHANGE');
    expect(fix.all).toContain('Nothing to change.');
    expect(puts()).toEqual([]);
  });
});

describe('check layout --fix: the list of callers of RPA: Approved steps', () => {
  beforeEach(() => {
    // A bot handed over to "RPA bots" after setup: it calls the reader, which does not have it on its list yet.
    state.workflows.push({
      id: 'w-new', name: 'Invoices bot', shared: owned('p-bots'), active: true, isArchived: false, versionId: 'n1', activeVersionId: 'n1', updatedAt: '2026-12-01T09:30:00.000Z',
      settings: {}, connections: {}, nodes: [callReader('Get active steps'), node('Run steps', RPA, { operation: 'runSteps' }, { [VERIFY]: V1 })],
    });
    wf('w-reader').settings = { executionOrder: 'v1', availableInMCP: false, callerPolicy: 'workflowsFromAList', callerIds: 'w-entry,w-bot, w-hand-added' };
  });

  it('names each workflow it lets in, its project and when it last changed; asks once; adds it and keeps every id; nothing else changes', async () => {
    const before = structuredClone(wf('w-reader'));
    const others = structuredClone(state.workflows.filter((w) => w.id !== 'w-reader'));
    const r = await check(['--fix'], 'CHANGE');
    expect(r.asked).toEqual(['Type CHANGE to change this workflow, anything else to stop: ']);
    expect(r.all).toContain('"RPA: Approved steps" (id w-reader) of project "RPA approvals"; on its list of callers, these workflows that call it:\n    "Invoices bot" (id w-new) of project "RPA bots", last changed 2026-12-01T09:30:00.000Z');
    expect(r.all).toContain("n8n's API does not say who changed a workflow last");
    expect(puts().map((q) => `${q.path}${q.query}`)).toEqual(['/workflows/w-reader?publishIfActive=true']);
    const after = wf('w-reader');
    // Only the settings: the list as it was, with the new caller after it; never any workflow.
    expect(after.settings).toEqual({ ...before.settings, callerIds: 'w-entry,w-bot,w-hand-added,w-new' });
    expect(JSON.stringify([after.name, after.nodes, after.connections])).toBe(JSON.stringify([before.name, before.nodes, before.connections]));
    expect(JSON.stringify(state.workflows.filter((w) => w.id !== 'w-reader'))).toBe(JSON.stringify(others));
    expect(after.activeVersionId).toBe(after.versionId);
    expect(r.all).toContain('"RPA: Approved steps" (id w-reader) of project "RPA approvals": its list of callers holds "Invoices bot", published again.');
    expect(r.all).toContain('Changed 1, saved as a draft 0, refused 0, failed 0.');
    expect(r.code).toBe(0);
    // Once on the list, nothing is left to do.
    expect((await check()).code).toBe(0);
  });

  it('puts a bot whose Run steps has Steps From → An Approved Bot on the list, as it does one with an Execute Workflow node', async () => {
    state.workflows.push(approvedBot('w-approved-bot', 'Payments bot', [approvedRun('Run steps')], { versionId: 'p1', activeVersionId: 'p1', updatedAt: '2026-12-02T09:30:00.000Z' }));
    const r = await check(['--fix'], 'CHANGE');
    expect(r.all).toContain('"Invoices bot" (id w-new) of project "RPA bots", last changed 2026-12-01T09:30:00.000Z');
    expect(r.all).toContain('"Payments bot" (id w-approved-bot) of project "RPA bots", last changed 2026-12-02T09:30:00.000Z');
    expect(wf('w-reader').settings.callerIds).toBe('w-entry,w-bot,w-hand-added,w-new,w-approved-bot');
    expect(r.code).toBe(0);
    expect((await check()).code).toBe(0);
  });

  it('a reader shipped for its own project only becomes a list with every workflow that calls it, those of its own project too', async () => {
    wf('w-reader').settings = { executionOrder: 'v1', callerPolicy: 'workflowsFromSameOwner' };
    state.workflows.push({ id: 'w-own', name: 'Approvals report', shared: owned('p-appr'), active: false, isArchived: false, settings: {}, connections: {}, nodes: [callReader('Read')] });
    const r = await check(['--fix'], 'CHANGE');
    expect(r.all).toContain('This workflow can be called by becomes the workflows in a list, with every workflow that calls it');
    expect(wf('w-reader').settings).toEqual({ executionOrder: 'v1', callerPolicy: 'workflowsFromAList', callerIds: 'w-entry,w-bot,w-new,w-own' });
    // A workflow that does not call it is never added.
    expect(wf('w-reader').settings.callerIds).not.toContain('w-email');
  });

  it("never writes a copy's list of callers: only the reader of the approvals side changes", async () => {
    state.workflows.push(readerCopy(true), copyCaller());
    const r = await check(['--fix'], 'CHANGE');
    expect(puts().map((q) => q.path)).toEqual(['/workflows/w-reader']);
    expect(wf('w-copy').settings).toEqual({ callerPolicy: 'workflowsFromSameOwner' });
    expect(r.all).not.toContain('(id w-copy) of project');
    expect(r.all).not.toContain('Copy reader');
    // The copy is still a finding: --fix leaves it to a person.
    expect(r.code).toBe(1);
  });

  it('never narrows "any workflow", and never writes one changed in n8n meanwhile', async () => {
    wf('w-reader').settings = { callerPolicy: 'any' };
    const any = await check(['--fix'], 'CHANGE');
    expect(puts()).toEqual([]);
    expect(any.all).toContain('Nothing to change.');
    // Read again before the write: set to any workflow while the person read the list.
    wf('w-reader').settings = { callerPolicy: 'workflowsFromAList', callerIds: 'w-entry,w-bot' };
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const code = await runCli(['check', 'layout', '--url', url, '--fix'], {
      layout: { interactive: () => true, ask: async () => { wf('w-reader').settings = { callerPolicy: 'any' }; return 'CHANGE'; } },
    });
    vi.restoreAllMocks();
    expect(code).toBe(1);
    expect(puts()).toEqual([]);
    expect(wf('w-reader').settings).toEqual({ callerPolicy: 'any' });
  });

  it('without a terminal, or another answer: the list is shown and nothing changes', async () => {
    expect((await check(['--fix'])).code).toBe(2);
    expect((await check(['--fix'], 'yes')).code).toBe(1);
    expect(puts()).toEqual([]);
    expect(wf('w-reader').settings.callerIds).toBe('w-entry,w-bot, w-hand-added');
  });
});

describe('check layout: exit 2 when it could not look', () => {
  it('no API key, a refused key, a key that may not list projects', async () => {
    vi.stubEnv('N8N_API_KEY', '');
    expect((await check()).code).toBe(2);
    vi.stubEnv('N8N_API_KEY', 'n8n_api_wrong');
    const refused = await check();
    expect(refused.code).toBe(2);
    expect(refused.all).toContain('n8n refused the API key');
    vi.stubEnv('N8N_API_KEY', N8N_KEY);
    state.projectsForbidden = true;
    const scope = await check();
    expect(scope.code).toBe(2);
    expect(scope.all).toContain('project:list');
  });
  it('a usage error and a key on the command line', async () => {
    expect((await check(['--nope'])).code).toBe(2);
    const key = await check(['--api-key', N8N_KEY]);
    expect(key.code).toBe(2);
    expect(key.all).not.toContain(N8N_KEY);
  });
});

describe('check layout --fix: Run Steps', () => {
  beforeEach(() => {
    wf('w-bot').nodes[1].credentials = { [SITE]: SITE1, [SIGNING]: S1 };
  });

  it('lists every workflow and node, asks once, then changes exactly the two credential slots and nothing else', async () => {
    const before = structuredClone(wf('w-bot'));
    const others = structuredClone(state.workflows.filter((w) => w.id !== 'w-bot'));
    const r = await check(['--fix'], 'CHANGE');
    expect(r.asked).toHaveLength(1);
    expect(r.all).toContain('"Orders bot" (id w-bot), node "Run steps": RPA Step Signing "RPA Step Signing" -> RPA Step Verification "RPA Step Verification"');
    expect(r.all).toContain('Each published workflow gets a new version and is published again, as Publish in n8n does (its triggers are registered again; running executions are not stopped).');
    expect(r.all).toContain('n8n never gives a key back, so this cannot compare the two keys');
    expect(puts().map((q) => `${q.path}${q.query}`)).toEqual(['/workflows/w-bot?publishIfActive=true']);
    const after = wf('w-bot');
    // The workflow: name, connections, settings, active state as they were; every other node byte for byte.
    expect(JSON.stringify([after.name, after.connections, after.settings, after.active])).toBe(JSON.stringify([before.name, before.connections, before.settings, before.active]));
    expect(JSON.stringify(after.nodes[0])).toBe(JSON.stringify(before.nodes[0]));
    // The changed node: everything but its credentials as it was; of those, only RPA Step Signing out and the verify one in.
    const { credentials: was, ...wasRest } = before.nodes[1];
    const { credentials: now, ...nowRest } = after.nodes[1];
    expect(JSON.stringify(nowRest)).toBe(JSON.stringify(wasRest));
    expect(now).toEqual({ [SITE]: SITE1, [VERIFY]: V1 });
    expect(was).toEqual({ [SITE]: SITE1, [SIGNING]: S1 });
    // Published again: the new version is the live one. No other workflow was written.
    expect(after.activeVersionId).toBe(after.versionId);
    expect(JSON.stringify(state.workflows.filter((w) => w.id !== 'w-bot'))).toBe(JSON.stringify(others));
    expect(r.all).toContain('Changed 1, saved as a draft 0, refused 0, failed 0.');
    expect(r.code).toBe(0);
  });

  it('the node it leaves runs a 0.2 HMAC approval on a version 2 node with only RPA Step Verification (its Legacy HMAC Key)', async () => {
    await check(['--fix'], 'CHANGE');
    const fixed = wf('w-bot').nodes[1];
    expect(fixed.typeVersion).toBe(2);
    expect(Object.keys(fixed.credentials).sort()).toEqual([SITE, VERIFY]);
    const KEY = 'zero-two-hmac-signing-key-0123456789ab';
    const STEPS: Script = { name: 'orders', version: 3, startUrl: 'https://example.com/list', steps: [{ intent: 'Open the list', goto: 'https://example.com/list' }] };
    const signature = signScript(STEPS, KEY, { approvedBy: APPROVER, siteLoginId: SITE1.id }).signature;
    const engine = fakeEngine((input: TaskInput) => {
      const gate = checkTrust(input.script, input.trust, { policy: input.policy, firstRun: false });
      return gate.ok ? scriptOk({ name: 'orders', version: 3 }) : taskFail('script_untrusted', gate.message);
    });
    const run = (legacySecretKey: string) => harness({
      params: { operation: 'runSteps', steps: STEPS, startUrl: '', requireSignedSteps: true, signature, approvedBy: APPROVER, aiRepair: false, goal: '', options: { saveTrace: 'never' } },
      typeVersion: 2, continueOnFail: true,
      // Exactly the slots the fix left: the Site Login and RPA Step Verification, by the ids on the node; no RPA Step Signing.
      credentials: { playwrightBrowserApi: { mode: 'playwright', wsUrl: 'wss://browser.example.net/pw', token: 'tok-5d8e3a71' }, [SITE]: { loginUrl: 'https://example.com/login', username: 'u', password: 'p' }, [VERIFY]: { legacySecretKey } },
      credentialIds: { playwrightBrowserApi: 'browser-1', [SITE]: fixed.credentials[SITE].id, [VERIFY]: fixed.credentials[VERIFY].id },
    });
    const [ran] = await executeRunSteps(run(KEY), engine);
    expect(ran[0].json.error).toBeUndefined();
    expect(engine.calls[0].trust).toMatchObject({ key: KEY });
    // Another key in Legacy HMAC Key stops the bot: why the confirmation says the two keys must be the same.
    const [stopped] = await executeRunSteps(run('another-hmac-signing-key-0123456789ab'), engine);
    expect(String(stopped[0].json.error)).toMatch(/^script_untrusted/);
  });

  it('without a terminal it lists and changes nothing (exit 2); another answer changes nothing', async () => {
    const r = await check(['--fix']);
    expect(r.code).toBe(2);
    expect(r.all).toContain('needs you at a terminal');
    expect(puts()).toEqual([]);
    const no = await check(['--fix'], 'yes');
    expect(no.code).toBe(1);
    expect(puts()).toEqual([]);
    expect(no.all).toContain('Nothing was changed.');
  });

  it('refuses a workflow whose signing key its test does not name, whose verify credential has no Legacy HMAC Key, or whose project has none or two', async () => {
    state.tests.s1 = { status: 'OK', message: 'Ed25519 private key accepted. In RPA Step Verification, add Key ID k with this public key: x' };
    expect((await check(['--fix'], 'CHANGE')).all).toContain('NOT CHANGED: n8n\'s test of RPA Step Signing "RPA Step Signing" names neither an HMAC (0.2) key nor a key pair\'s fingerprint, so this cannot tell which RPA Step Verification checks its bots: pick RPA Step Verification and clear RPA Step Signing on it by hand.');
    state.tests.s1 = { status: 'OK', message: 'Signing key accepted' };
    state.tests.v1 = { status: 'OK', message: 'Valid. Public keys: none. Revoked versions: none. No Legacy HMAC Key.' };
    expect((await check(['--fix'], 'CHANGE')).all).toContain('NOT CHANGED: RPA Step Verification "RPA Step Verification" has no Legacy HMAC Key: paste the 0.2 Signing Key there first');
    state.credentials = state.credentials.filter((c) => c.id !== 'v1');
    expect((await check(['--fix'], 'CHANGE')).all).toContain('NOT CHANGED: the project "RPA bots" has no RPA Step Verification');
    state.credentials.push(cred('v1', 'RPA Step Verification', VERIFY, 'p-bots'), cred('v2', 'Second verify', VERIFY, 'p-bots'));
    expect((await check(['--fix'], 'CHANGE')).all).toContain('NOT CHANGED: the project "RPA bots" has 2 RPA Step Verification credentials');
    expect(puts()).toEqual([]);
  });

  // A key pair in RPA Step Signing (step 1 of the upgrade run before it moved nodes, or a key changed by hand): n8n's two
  // tests name the fingerprints, the signing one its own, the verify one each This Instance key's.
  const FP = 'ab'.repeat(32);
  const PAIR = { status: 'OK', message: `Ed25519 private key accepted. In RPA Step Verification, add Key ID approvals-2026-12-03 with this public key: -----BEGIN PUBLIC KEY-----MCowBQYDK2VwAyEAmadeupmadeupmadeupmadeupmadeupmadeupmadeu=-----END PUBLIC KEY----- Its fingerprint, for the instance policy: ${FP}` };
  it('a key-pair signing key: moved when RPA Step Verification holds its public key as a This Instance key, with no Legacy HMAC Key asked for', async () => {
    state.tests.s1 = PAIR;
    state.tests.v1 = { status: 'OK', message: `Valid. Public keys: approvals-2026-12-03 (this instance) ${FP}. Revoked versions: none. No Legacy HMAC Key.` };
    const r = await check(['--fix'], 'CHANGE');
    expect(r.all).toContain('"Orders bot" (id w-bot), node "Run steps": RPA Step Signing "RPA Step Signing" -> RPA Step Verification "RPA Step Verification"');
    // The two HMAC keys need not be the same here: no word about them.
    expect(r.all).not.toContain('n8n never gives a key back');
    expect(wf('w-bot').nodes[1].credentials).toEqual({ [SITE]: SITE1, [VERIFY]: V1 });
    expect(r.all).toContain('Changed 1, saved as a draft 0, refused 0, failed 0.');
    expect(r.code).toBe(0);
  });

  it('refuses a key-pair signing key whose public key RPA Step Verification does not hold as a This Instance key', async () => {
    state.tests.s1 = PAIR;
    // Held as a Re-Bind Source only, beside another This Instance key: not held for runs.
    state.tests.v1 = { status: 'OK', message: `Valid. Public keys: other (this instance) ${'cd'.repeat(32)}; approvals-2026-12-03 (re-bind source) ${FP}. Revoked versions: none. A Legacy HMAC Key is set: it can also approve steps in the 0.2 format, so empty it once no 0.2 approval remains.` };
    const r = await check(['--fix'], 'CHANGE');
    expect(r.all).toContain(`NOT CHANGED: RPA Step Signing "RPA Step Signing" is a key pair (fingerprint ${FP.slice(0, 16)}...) whose public key RPA Step Verification "RPA Step Verification" does not hold as a This Instance key: add it there (Use This Instance), then run this again, or the bots approved with it stop.`);
    expect(r.asked).toEqual([]);
    expect(puts()).toEqual([]);
  });

  it('a key that may not publish: saved as a draft, still live with the old version; exit 1', async () => {
    state.publishForbidden = true;
    const r = await check(['--fix'], 'CHANGE');
    expect(r.all).toContain('"Orders bot" (id w-bot), node "Run steps": saved as a draft, still live with the old version: publish it in n8n');
    expect(r.all).toContain('Changed 0, saved as a draft 1, refused 0, failed 0.');
    expect(r.code).toBe(1);
  });

  it('n8n refusing the write, or keeping the node as it was, is reported and nothing is counted as changed', async () => {
    state.putRefused = true;
    const refused = await check(['--fix'], 'CHANGE');
    expect(refused.all).toContain('refused by n8n (HTTP 404: You do not have permission to update this workflow. Ask the owner to share it with you.)');
    expect(refused.code).toBe(1);
    state.putRefused = false;
    state.tamper = true;
    const kept = await check(['--fix'], 'CHANGE');
    expect(kept.all).toContain('not changed: n8n kept the node as it was');
    expect(kept.all).toContain('Changed 0, saved as a draft 0, refused 0, failed 1.');
  });
});

describe('calledIds: the workflows a workflow calls, for check layout and setup --profile enterprise', () => {
  it('names Run Steps\' Steps From value and field as the node does', () => {
    expect(STEPS_FROM).toBe('stepsFrom');
    expect(FROM_APPROVED_BOT).toBe(NODE_FROM_APPROVED_BOT);
    expect(APPROVED_STEPS_WORKFLOW).toBe(NODE_APPROVED_STEPS_WORKFLOW);
  });

  it('an Execute Workflow node from the database, and a Run Steps node with Steps From → An Approved Bot, each by the id picked', () => {
    const w = (...nodes: Json[]) => ({ id: 'w', nodes });
    // The shape before Steps From: Get active steps, an Execute Workflow node.
    expect(calledIds(w(callReader('Get active steps')))).toEqual(['w-reader']);
    // Steps From → An Approved Bot: the picker as the setup command or the list writes it, or a plain id.
    expect(calledIds(w(approvedRun('Run steps')))).toEqual(['w-reader']);
    expect(calledIds(w(approvedRun('Run steps', { __rl: true, mode: 'id', value: ' w-reader ' })))).toEqual(['w-reader']);
    expect(calledIds(w(approvedRun('Run steps', 'w-reader')))).toEqual(['w-reader']);
    // Both shapes in one workflow, and two Run steps: each id once.
    expect(calledIds(w(callReader('Get pending'), approvedRun('Run steps'), approvedRun('Run steps 2', 'w-other')))).toEqual(['w-reader', 'w-other']);
    // Not a call: a node turned off, Steps From on This Node's Input (or not set), nothing picked, an expression, another
    // operation, an Execute Workflow node that runs a workflow given as a parameter.
    expect(calledIds(w(
      approvedRun('Off', READER_PICK, undefined, { disabled: true }),
      node('Input', RPA, { operation: 'runSteps', stepsFrom: 'input', approvedStepsWorkflow: READER_PICK }),
      node('Unset', RPA, { operation: 'runSteps', approvedStepsWorkflow: READER_PICK }),
      approvedRun('Empty', { __rl: true, mode: 'list', value: '', cachedResultName: 'RPA: Approved steps' }),
      approvedRun('Expression', { __rl: true, mode: 'id', value: "={{ 'w-reader' }}" }),
      approvedRun('Braces', { __rl: true, mode: 'id', value: "w-{{ 'reader' }}" }),
      node('Sign', RPA, { operation: 'signSteps', stepsFrom: 'approved', approvedStepsWorkflow: READER_PICK }),
      node('Given', 'n8n-nodes-base.executeWorkflow', { source: 'parameter', workflowId: READER_PICK }),
      { ...callReader('Off too'), disabled: true },
    ))).toEqual([]);
    expect(calledIds({})).toEqual([]);
  });
});
