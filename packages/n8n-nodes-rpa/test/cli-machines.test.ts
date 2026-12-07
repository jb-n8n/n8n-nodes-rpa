// `npx n8n-nodes-rpa machines migrate [--apply]` (setup/machines.mts): every Run Steps node that uses the direct RPA
// Desktop Runner credential, switched to Desktop Connection: Through RPA Control with the machine's name, through n8n's
// public API. Stand-ins for n8n's API (in memory) and for RPA Control's machine list, both on 127.0.0.1.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXIT, runCli } from '../setup/cli.mjs';

type Json = Record<string, any>;
const N8N_KEY = `n8n_api_${randomBytes(24).toString('hex')}`;
const CLIENT_KEY = `rpa_ck_${randomBytes(32).toString('base64url')}`;
const PROTOCOL_DIR = pathToFileURL(join(__dirname, '..', '..', '..', 'images', 'control', 'protocol') + '/').href;

const dir = mkdtempSync(join(tmpdir(), 'rpa-machines-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const KEY_FILE = join(dir, 'client.key');
writeFileSync(KEY_FILE, `${CLIENT_KEY}\n`, { mode: 0o600 });

const node = (name: string, type: string, parameters: Json = {}, credentials?: Json, more: Json = {}): Json => ({
  id: `id-${name}`, name, type, typeVersion: 1, position: [0, 0], parameters, ...(credentials ? { credentials } : {}), ...more,
});
const RUNNER_A = { id: 'c1', name: 'Runner A' };
const RUNNER_B = { id: 'c2', name: 'Runner B' };
const RUNNER_C = { id: 'c3', name: 'Runner C' };
const RPA = 'n8n-nodes-rpa.playwright';
const CONTROL_CRED = { id: 'k1', name: 'RPA Control' };
const INVOICES_CRED = { id: 'k3', name: 'RPA Control (invoices)' };

const workflows = (): Json[] => [
  {
    id: 'wf-a', shared: [{ role: 'workflow:owner', projectId: 'p1' }], name: 'Orders', active: true, isArchived: false, versionId: 'v1', settings: { executionOrder: 'v1', availableInMCP: true, timezone: 'Europe/Berlin' },
    connections: { Start: { main: [[{ node: 'Run on one', type: 'main', index: 0 }]] } },
    nodes: [
      node('Start', 'n8n-nodes-base.manualTrigger'),
      node('Run on one', RPA, { operation: 'runSteps', runsOn: 'desktop', steps: '{}', options: { maxSeconds: 90 }, waitForMachine: 120 }, { rpaDesktopRunnerApi: RUNNER_A, playwrightScriptSigningApi: { id: 's1', name: 'RPA Step Signing' } }),
      node('Run on two', RPA, { operation: 'runSteps', runsOn: 'browserAndDesktop', desktopConnection: 'direct' }, { rpaDesktopRunnerApi: RUNNER_B }, { disabled: true }),
      node('Already through control', RPA, { operation: 'runSteps', desktopConnection: 'control', controlTarget: 'pool', pool: 'erp' }, { rpaControlApi: CONTROL_CRED }),
      node('Passes the runner on', RPA, { operation: 'importSteps' }, { rpaDesktopRunnerApi: RUNNER_A }),
      node('Browser only', RPA, { operation: 'runSteps', runsOn: 'browser' }, { rpaDesktopRunnerApi: RUNNER_A }),
      // No Runs On: its default, A browser, as the node reads it.
      node('Browser by default', RPA, { operation: 'runSteps' }, { rpaDesktopRunnerApi: RUNNER_A }),
      node('Shot', RPA, { operation: 'screenshot', url: 'https://example.com' }),
    ],
  },
  {
    id: 'wf-b', shared: [{ role: 'workflow:owner', projectId: 'p2' }], name: 'Invoices', active: false, isArchived: false, versionId: 'v7', settings: { executionOrder: 'v1' }, connections: {},
    nodes: [node('Run', RPA, { operation: 'runSteps', runsOn: 'desktop' }, { rpaDesktopRunnerApi: RUNNER_C })],
  },
  { id: 'wf-old', name: 'Archived', active: false, isArchived: true, versionId: 'v0', settings: {}, connections: {}, nodes: [node('Run', RPA, { operation: 'runSteps', runsOn: 'desktop' }, { rpaDesktopRunnerApi: RUNNER_A })] },
  { id: 'wf-plain', name: 'Plain', active: true, isArchived: false, versionId: 'v3', settings: {}, connections: {}, nodes: [node('Set', 'n8n-nodes-base.set', { a: 1 })] },
];

interface Seen { method: string; path: string; body?: Json }
let n8n: Server;
let state: { workflows: Json[]; credentials: Json[]; requests: Seen[]; activateFails?: boolean; onFresh?: (w: Json) => Json; onPut?: () => void; origins: Record<string, string> };
let n8nUrl: string;

const machine = (name: string, pool: string, status = 'active', over: Json = {}) => ({ name, pool, status, online: true, busy: false, version: '0.3.0', lastSeen: '2026-12-02T09:30:00.000Z', ...over });
let machinesList: Json[];
let control: Server;
let controlUrl: string;
let controlSeen: { path: string; authorization?: string }[];

const serve = (handler: (req: IncomingMessage, res: ServerResponse, text: string) => void) => new Promise<{ server: Server; url: string }>((resolve) => {
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c));
    req.on('end', () => handler(req, res, text));
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
});
const json = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

beforeEach(async () => {
  state = { workflows: structuredClone(workflows()), credentials: [
      { id: 'k1', name: 'RPA Control', type: 'rpaControlApi', shared: [{ id: 'p1', role: 'credential:owner' }] },
      { id: 'k3', name: 'RPA Control (invoices)', type: 'rpaControlApi', shared: [{ id: 'p2', role: 'credential:owner' }] },
      { id: 'c1', name: 'Runner A', type: 'rpaDesktopRunnerApi', shared: [{ id: 'p1', role: 'credential:owner' }] },
    ], origins: {}, requests: [] };
  machinesList = [machine('win-01', 'erp'), machine('win-02', 'erp'), machine('win-rev', 'erp', 'revoked', { online: false }), machine('win-new', 'erp', 'pending', { online: false })];
  controlSeen = [];
  const c = await serve((req, res) => {
    controlSeen.push({ path: req.url ?? '', authorization: req.headers.authorization });
    if (req.url === '/v1/machines' && req.headers.authorization === `Bearer ${CLIENT_KEY}`) return json(res, 200, { machines: machinesList });
    return json(res, 401, { error: 'unauthorized', message: 'The client key is not valid.' });
  });
  control = c.server;
  controlUrl = c.url;
  const n = await serve((req, res, text) => {
    const url = new URL(req.url ?? '', 'http://x');
    const body = text ? JSON.parse(text) : undefined;
    state.requests.push({ method: req.method ?? '', path: url.pathname, ...(body ? { body } : {}) });
    if (req.headers['x-n8n-api-key'] !== N8N_KEY) return json(res, 401, { message: 'unauthorized' });
    const m = /^\/api\/v1\/workflows\/([^/]+)(\/activate)?$/.exec(url.pathname);
    if (url.pathname === '/api/v1/workflows' && req.method === 'GET') return json(res, 200, { data: state.workflows, nextCursor: null });
    const test = /^\/api\/v1\/credentials\/([^/]+)\/test$/.exec(url.pathname);
    if (test && req.method === 'POST') return json(res, 200, { status: 'OK', message: `Connected to RPA Control at ${state.origins[test[1]] ?? controlUrl}: it accepted the client key.` });
    if (url.pathname === '/api/v1/credentials' && req.method === 'GET') return json(res, 200, { data: state.credentials, nextCursor: null });
    const w = m && state.workflows.find((x) => x.id === m[1]);
    if (!w) return json(res, 404, { message: 'not found' });
    if (m[2] && req.method === 'POST') {
      if (state.activateFails) return json(res, 400, { message: 'could not publish' });
      w.active = true;
      return json(res, 200, { ...w });
    }
    if (req.method === 'GET') return json(res, 200, state.onFresh ? state.onFresh(w) : w);
    if (req.method === 'PUT') {
      state.onPut?.();
      Object.assign(w, { name: body.name, nodes: body.nodes, connections: body.connections, settings: body.settings, versionId: `${w.versionId}+1` });
      return json(res, 200, w);
    }
    return json(res, 405, { message: 'no' });
  });
  n8n = n.server;
  n8nUrl = n.url;
  vi.stubEnv('N8N_API_KEY', N8N_KEY);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const s of [n8n, control]) await new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); });
});

async function machines(...args: string[]) {
  let out = '';
  let err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((err += String(chunk)), true));
  const code = await runCli(['machines', 'migrate', '--url', n8nUrl, '--control', controlUrl, '--control-key-file', KEY_FILE, ...args], { protocolDir: PROTOCOL_DIR });
  vi.restoreAllMocks();
  // `all`: the report of a run that exits non-zero goes to stderr, as the command prints it.
  return { code, out, err, all: out + err };
}
/** Every call that is not a read, n8n's test of a credential included. */
const writes = () => state.requests.filter((r) => r.method !== 'GET');
const changes = () => writes().filter((r) => !/\/test$/.test(r.path));
const MAP_ALL = ['--machine', 'Runner A=win-01', '--machine', 'Runner B=WIN-02', '--machine', 'Runner C=win-99'];

describe('machines migrate: a dry run lists', () => {
  it('lists each use of the direct runner with the machine it would get, writes nothing, and reports a name that is not enrolled', async () => {
    const r = await machines(...MAP_ALL);
    expect(r.code).toBe(EXIT.ok);
    expect(writes()).toEqual([]);
    expect(r.out).toContain('Dry run');
    // Only Run Steps nodes that use the runner directly: the through-RPA-Control node, the import that passes it on, the
    // browser-only nodes (Runs On set to A browser, or not set), the screenshot and the archived workflow are not uses.
    expect(r.out).toContain('"Orders" (id wf-a), node "Run on one": RPA Desktop Runner "Runner A" -> machine "win-01": would switch');
    expect(r.out).toContain('"Orders" (id wf-a), node "Run on two": RPA Desktop Runner "Runner B" -> machine "win-02": would switch');
    expect(r.out).toContain('"Invoices" (id wf-b), node "Run": RPA Desktop Runner "Runner C" -> machine "win-99": NOT ENROLLED');
    expect(r.out).not.toMatch(/Already through control|Passes the runner on|Browser only|Browser by default|Shot|Archived|Plain/);
    expect(r.out).toContain('2 would switch, 1 not');
    expect(r.out).toContain('--apply');
  });

  it('a name not enrolled is reported and never guessed: no near match, no prefix, no other pool\'s machine', async () => {
    const r = await machines('--machine', 'Runner A=win-0', '--machine', 'Runner B=win', '--machine', 'Runner C=win-1');
    expect(r.out.match(/NOT ENROLLED/g)).toHaveLength(3);
    expect(r.out).not.toMatch(/-> machine "[^"]*": would switch/);
    const json = await machines('--machine', 'Runner A=win-0', '--json');
    expect(JSON.parse(json.out).data.uses.find((u: Json) => u.node === 'Run on one')).toMatchObject({ machine: 'win-0', result: 'not_enrolled' });
  });

  it('a use with no machine named says so, and how to name one', async () => {
    const r = await machines();
    expect(r.out).toContain('node "Run on one": RPA Desktop Runner "Runner A": no machine named');
    expect(r.out).toContain('--machine "Runner A=<machine name>"');
    expect(writes()).toEqual([]);
  });

  it('a revoked or released machine is not a target; a pending one is, with a note', async () => {
    const r = await machines('--machine', 'Runner A=win-new', '--machine', 'Runner B=win-02', '--machine', 'Runner C=win-rev');
    expect(r.out).toContain('machine "win-rev": REVOKED');
    expect(r.out).toContain('machine "win-new": would switch (pending: approve it in RPA Control before the workflow runs)');
  });

  it('asks RPA Control with the client key only, and prints no key', async () => {
    const r = await machines(...MAP_ALL, '--json');
    expect(controlSeen).toEqual([{ path: '/v1/machines', authorization: `Bearer ${CLIENT_KEY}` }]);
    expect(r.out + r.err).not.toContain(CLIENT_KEY);
    expect(r.out + r.err).not.toContain(N8N_KEY);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, command: 'machines migrate', data: { applied: false, summary: { uses: 3, wouldSwitch: 2, notEnrolled: 1 } } });
  });
});

describe('machines migrate --apply', () => {
  it('rewrites only the matching nodes: Desktop Connection, Machine or Pool, the machine, the credential; nothing else changes', async () => {
    const before = structuredClone(state.workflows);
    const r = await machines('--apply', ...MAP_ALL);
    // Runner C names a machine that is not enrolled: what could be switched was, and the exit code says one was not.
    expect(r.code).toBe(EXIT.problems);
    expect(r.all).toContain('Switched to RPA Control.');
    const puts = state.requests.filter((q) => q.method === 'PUT');
    expect(puts.map((q) => q.path)).toEqual(['/api/v1/workflows/wf-a']);
    const a = state.workflows[0];
    const was = before[0];
    // The workflow: name, connections and settings as they were (availableInMCP and the rest included).
    expect([a.name, a.connections, a.settings]).toEqual([was.name, was.connections, was.settings]);
    expect(a.nodes.map((n: Json) => n.name)).toEqual(was.nodes.map((n: Json) => n.name));
    const changed = (name: string) => a.nodes.find((n: Json) => n.name === name);
    expect(changed('Run on one')).toEqual({
      ...was.nodes[1],
      parameters: { ...was.nodes[1].parameters, desktopConnection: 'control', controlTarget: 'machine', machine: 'win-01' },
      credentials: { playwrightScriptSigningApi: { id: 's1', name: 'RPA Step Signing' }, rpaControlApi: CONTROL_CRED },
    });
    // Its own wait and options stay.
    expect(changed('Run on one').parameters).toMatchObject({ waitForMachine: 120, options: { maxSeconds: 90 } });
    expect(changed('Run on two')).toEqual({
      ...was.nodes[2], parameters: { operation: 'runSteps', runsOn: 'browserAndDesktop', desktopConnection: 'control', controlTarget: 'machine', machine: 'win-02' }, credentials: { rpaControlApi: CONTROL_CRED },
    });
    for (const untouched of ['Start', 'Already through control', 'Passes the runner on', 'Browser only', 'Browser by default', 'Shot']) {
      expect(changed(untouched), untouched).toEqual(was.nodes.find((n: Json) => n.name === untouched));
    }
    // The other workflows are not written at all; the unenrolled use is reported, not switched.
    expect(state.workflows.slice(1)).toEqual(before.slice(1));
    expect(r.all).toContain('"Orders" (id wf-a), node "Run on one": RPA Desktop Runner "Runner A" -> machine "win-01": switched');
    expect(r.all).toContain('NOT ENROLLED');
    expect(r.all).toContain('2 switched, 1 not');
  });

  it('a published workflow is published again with its new version; one that was not published stays so', async () => {
    await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner B=win-02', '--machine', 'Runner C=win-01');
    const calls = changes().map((q) => `${q.method} ${q.path}`);
    expect(calls).toEqual(['PUT /api/v1/workflows/wf-a', 'POST /api/v1/workflows/wf-a/activate', 'PUT /api/v1/workflows/wf-b']);
    expect(changes()[1].body).toEqual({ versionId: 'v1+1' });
  });

  it('says when a workflow was saved but could not be published again', async () => {
    state.activateFails = true;
    const r = await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner B=win-02');
    expect(r.all).toContain('saved, but not published again (HTTP 400: could not publish)');
    expect(r.all).toContain('Open it in n8n and publish it');
  });

  it('run again, it finds nothing more to switch for the nodes it switched, does not say it switched, and exits non-zero for the use left', async () => {
    await machines('--apply', ...MAP_ALL);
    state.requests = [];
    const r = await machines('--apply', ...MAP_ALL);
    expect(writes()).toEqual([]);
    expect(r.all).not.toContain('node "Run on one"');
    expect(r.all).toContain('NOT ENROLLED');
    expect(r.all).not.toContain('Switched to RPA Control.');
    expect(r.all).toContain('Nothing was switched.');
    expect(r.code).toBe(EXIT.problems);
    const json = await machines('--apply', ...MAP_ALL, '--json');
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, command: 'machines migrate', error: { code: 'NOT_SWITCHED' }, data: { applied: true, summary: { switched: 0, notEnrolled: 1 } } });
  });

  it('run again with nothing left to switch: exit 0, and no claim that anything was switched', async () => {
    const some = ['--machine', 'Runner A=win-01', '--machine', 'Runner B=win-02', '--machine', 'Runner C=win-01'];
    const first = await machines('--apply', ...some);
    expect(first.code).toBe(EXIT.ok);
    expect(first.all).toContain('Switched to RPA Control.');
    state.requests = [];
    const again = await machines('--apply', ...some);
    expect(again.code).toBe(EXIT.ok);
    expect(writes()).toEqual([]);
    expect(again.all).not.toContain('Switched to RPA Control.');
    expect(again.all).toContain('No Run Steps node uses the RPA Desktop Runner credential directly.');
  });

  it('a use with no machine named, or a credential problem, is a non-zero exit with --apply, and a dry run stays 0', async () => {
    expect((await machines('--apply', '--machine', 'Runner A=win-01')).code).toBe(EXIT.problems);
    expect((await machines('--machine', 'Runner A=win-01')).code).toBe(EXIT.ok);
  });

  it('a node that changed between the list and the write holds the whole workflow back, and says so', async () => {
    // n8n's fresh read of the workflow already has the first node moved off the runner.
    state.onFresh = (w) => ({ ...w, nodes: w.nodes.map((n: Json) => (n.name === 'Run on one' ? { ...n, parameters: { ...n.parameters, desktopConnection: 'control' }, credentials: { rpaControlApi: CONTROL_CRED } } : n)) });
    const r = await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner B=win-02');
    expect(changes()).toEqual([]);
    expect(r.all).toContain('node "Run on one": RPA Desktop Runner "Runner A" -> machine "win-01": changed in n8n since it was listed, left alone');
    expect(r.all).toContain('node "Run on two": RPA Desktop Runner "Runner B" -> machine "win-02": left alone: a node of this workflow changed');
    expect(r.code).toBe(EXIT.problems);
  });

  it('a workflow is switched whole or not at all: one node that cannot be switched holds the others back, with the reason', async () => {
    const r = await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner B=win-99', '--machine', 'Runner C=win-01');
    // wf-a: its second node names an unknown machine, so its first stays on the runner. wf-b is whole and switches.
    expect(changes().filter((q) => q.method === 'PUT').map((q) => q.path)).toEqual(['/api/v1/workflows/wf-b']);
    expect(state.workflows[0].nodes[1].credentials.rpaDesktopRunnerApi).toEqual(RUNNER_A);
    expect(r.all).toContain('node "Run on one": RPA Desktop Runner "Runner A" -> machine "win-01": left alone: node "Run on two" of the same workflow cannot be switched');
    expect(r.all).toContain('node "Run on two": RPA Desktop Runner "Runner B" -> machine "win-99": NOT ENROLLED');
    const unnamed = await machines('--apply', '--machine', 'Runner A=win-01');
    expect(unnamed.all).toContain('left alone: node "Run on two" of the same workflow cannot be switched');
  });

  it('a workflow moved to another project between the listing and the write is held, and the others still switch', async () => {
    state.onFresh = (w) => (w.id === 'wf-a' ? { ...w, shared: [{ role: 'workflow:owner', projectId: 'p9' }] } : w);
    const r = await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner B=win-02', '--machine', 'Runner C=win-01');
    expect(changes().filter((q) => q.method === 'PUT').map((q) => q.path)).toEqual(['/api/v1/workflows/wf-b']);
    expect(r.all).toContain('moved to another project while this ran');
    expect(state.workflows[0].nodes[1].credentials.rpaDesktopRunnerApi).toEqual(RUNNER_A);
    state.requests = [];
    state.onFresh = (w) => (w.id === 'wf-a' ? { ...w, shared: [] } : w);
    await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner B=win-02');
    expect(changes().filter((q) => q.method === 'PUT')).toEqual([]);
  });

  it('a credential unshared from the project after it was chosen is not used: nothing is written for that workflow, the others still switch', async () => {
    let lists = 0;
    // n8n's second listing of credentials (just before the write of the first workflow) no longer has k1 in project p1.
    const original = n8n.listeners('request')[0] as (req: IncomingMessage, res: ServerResponse) => void;
    n8n.removeAllListeners('request');
    n8n.on('request', (req: IncomingMessage, res: ServerResponse) => {
      if (/^\/api\/v1\/credentials\?/.test(req.url ?? '') && ++lists >= 2) {
        return json(res, 200, { data: state.credentials.map((c) => (c.id === 'k1' ? { ...c, shared: [] } : c)), nextCursor: null });
      }
      return original(req, res);
    });
    const r = await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner B=win-02', '--machine', 'Runner C=win-01');
    expect(changes().filter((q) => q.method === 'PUT').map((q) => q.path)).toEqual(['/api/v1/workflows/wf-b']);
    expect(r.all).toContain('no longer owned by or shared with the workflow');
  });

  it('a dry run makes no call that writes: not a save, not a publish, not even a test of a credential', async () => {
    await machines(...MAP_ALL);
    await machines(...MAP_ALL, '--json');
    expect(writes()).toEqual([]);
  });

  it('uses only a credential of the workflow\'s own project; with none, the workflow is reported and nothing is shared or written', async () => {
    // Invoices (project p2) has no RPA Control credential of its own: Orders\' k1 belongs to p1 and is never put there.
    state.credentials = state.credentials.filter((c) => c.id !== 'k3');
    const r = await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner B=win-02', '--machine', 'Runner C=win-01');
    expect(changes().filter((q) => q.method === 'PUT').map((q) => q.path)).toEqual(['/api/v1/workflows/wf-a']);
    expect(state.workflows[1].nodes[0].credentials).toEqual({ rpaDesktopRunnerApi: RUNNER_C });
    expect(r.all).toContain('"Invoices" (id wf-b), node "Run": RPA Desktop Runner "Runner C" -> machine "win-01": NOT SWITCHED: the workflow\'s project has no RPA Control credential');
    expect(state.requests.some((q) => q.path.includes('/share') || q.path.includes('/transfer'))).toBe(false);
    // One shared into the project counts; the other project\'s still does not.
    state.credentials.find((c) => c.id === 'k1')!.shared.push({ id: 'p2', role: 'credential:user' });
    state.requests = [];
    await machines('--apply', '--machine', 'Runner C=win-01');
    expect(state.workflows[1].nodes[0].credentials.rpaControlApi).toEqual(CONTROL_CRED);
  });

  it('several credentials in the project need --control-credential; it picks one of the project\'s, never another project\'s', async () => {
    state.credentials.push({ id: 'k2', name: 'RPA Control (hr)', type: 'rpaControlApi', shared: [{ id: 'p1', role: 'credential:owner' }] });
    const several = await machines('--apply', ...MAP_ALL);
    expect(several.all).toContain('the workflow\'s project has several RPA Control credentials ("RPA Control", "RPA Control (hr)"): name one with --control-credential');
    expect(changes().filter((q) => q.method === 'PUT')).toEqual([]);
    const picked = await machines('--apply', ...MAP_ALL, '--control-credential', 'RPA Control (hr)');
    expect(picked.code).toBe(EXIT.problems); // Invoices (p2) has no credential of that name
    expect(state.workflows[0].nodes[1].credentials.rpaControlApi).toEqual({ id: 'k2', name: 'RPA Control (hr)' });
    // Invoices (p2) has no credential of that name: it is not given Orders\' one.
    expect(state.workflows[1].nodes[0].credentials).toEqual({ rpaDesktopRunnerApi: RUNNER_C });
  });

  it('a credential that reaches another RPA Control than --control is not used: the names were checked elsewhere', async () => {
    state.origins.k1 = 'http://127.0.0.1:9';
    const r = await machines('--apply', ...MAP_ALL);
    expect(changes().filter((q) => q.method === 'PUT')).toEqual([]);
    expect(r.all).toContain(`does not reach the RPA Control at ${controlUrl}`);
    expect(r.all).toContain('NOT SWITCHED');
    expect(state.workflows[0].nodes[1].credentials.rpaDesktopRunnerApi).toEqual(RUNNER_A);
  });

  it('n8n not able to test the credential means its address is not confirmed, and nothing is switched', async () => {
    const original = n8n.listeners('request')[0] as (req: IncomingMessage, res: ServerResponse) => void;
    n8n.removeAllListeners('request');
    n8n.on('request', (req: IncomingMessage, res: ServerResponse) => (/\/test$/.test(req.url ?? '') ? json(res, 403, { message: 'forbidden' }) : original(req, res)));
    const r = await machines('--apply', ...MAP_ALL);
    expect(changes().filter((q) => q.method === 'PUT')).toEqual([]);
    expect(r.all).toContain('its RPA Control address cannot be confirmed');
  });
});

describe('machines migrate: input and refusals', () => {
  it('refuses a key or token on the command line, and repeats nothing', async () => {
    const r = await machines('--machine', `Runner A=${CLIENT_KEY}`);
    expect(r.code).toBe(EXIT.usage);
    expect((r.out + r.err)).not.toContain(CLIENT_KEY);
    // A metrics token or a health token is refused by its prefix as well.
    for (const prefix of ['rpa_mt_', 'rpa_ht_']) {
      const token = `${prefix}${randomBytes(32).toString('base64url')}`;
      const t = await machines('--machine', `Runner A=${token}`);
      expect(t.code, prefix).toBe(EXIT.usage);
      expect(t.out + t.err).toContain('on the command line is refused');
      expect(t.out + t.err).not.toContain(token);
    }
    expect(state.requests).toEqual([]);
  });

  it('needs the n8n API key in N8N_API_KEY, and RPA Control and its key file', async () => {
    vi.stubEnv('N8N_API_KEY', '');
    const noKey = await machines(...MAP_ALL);
    expect(noKey.code).toBe(EXIT.problems);
    expect(noKey.err).toContain('N8N_API_KEY');
    vi.stubEnv('N8N_API_KEY', N8N_KEY);
    let out = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((c) => ((out += String(c)), true));
    expect(await runCli(['machines', 'migrate', '--url', n8nUrl], { protocolDir: PROTOCOL_DIR })).toBe(EXIT.usage);
    expect(out).toContain('--control');
  });

  it('a refused client key is the node\'s own message, and n8n is not asked', async () => {
    controlSeen = [];
    await new Promise<void>((resolve) => { control.close(() => resolve()); control.closeAllConnections(); });
    const c = await serve((req, res) => json(res, 401, { error: 'unauthorized', message: 'x' }));
    controlUrl = c.url;
    control = c.server;
    const r = await machines(...MAP_ALL);
    expect(r.code).toBe(EXIT.problems);
    expect(r.err).toContain('refused the client key (unauthorized)');
    expect(state.requests).toEqual([]);
  });

  it('n8n refusing the API key is named; a machine named twice differently is a usage error; the other commands are untouched', async () => {
    vi.stubEnv('N8N_API_KEY', 'wrong');
    expect((await machines(...MAP_ALL)).err).toContain('refused the API key');
    vi.stubEnv('N8N_API_KEY', N8N_KEY);
    expect((await machines('--machine', 'Runner A=win-01', '--machine', 'Runner A=win-02')).code).toBe(EXIT.usage);
    expect((await machines('--machine', 'no equals sign')).code).toBe(EXIT.usage);
    expect((await machines('--machine', 'Runner A=not a name!')).code).toBe(EXIT.usage);
  });

  it('http:// to another machine would send the API key unencrypted: refused', async () => {
    let err = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((c) => ((err += String(c)), true));
    const code = await runCli(['machines', 'migrate', '--url', 'http://n8n.example.com', '--control', controlUrl, '--control-key-file', KEY_FILE], { protocolDir: PROTOCOL_DIR });
    expect(code).not.toBe(EXIT.ok);
    expect(err).toContain('unencrypted');
  });
});
