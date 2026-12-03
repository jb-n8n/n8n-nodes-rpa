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

const workflows = (): Json[] => [
  {
    id: 'wf-a', name: 'Orders', active: true, isArchived: false, versionId: 'v1', settings: { executionOrder: 'v1', availableInMCP: true, timezone: 'Europe/Berlin' },
    connections: { Start: { main: [[{ node: 'Run on one', type: 'main', index: 0 }]] } },
    nodes: [
      node('Start', 'n8n-nodes-base.manualTrigger'),
      node('Run on one', RPA, { operation: 'runSteps', steps: '{}', options: { maxSeconds: 90 }, waitForMachine: 120 }, { rpaDesktopRunnerApi: RUNNER_A, playwrightScriptSigningApi: { id: 's1', name: 'RPA Step Signing' } }),
      node('Run on two', RPA, { operation: 'runSteps', desktopConnection: 'direct' }, { rpaDesktopRunnerApi: RUNNER_B }, { disabled: true }),
      node('Already through control', RPA, { operation: 'runSteps', desktopConnection: 'control', controlTarget: 'pool', pool: 'erp' }, { rpaControlApi: CONTROL_CRED }),
      node('Passes the runner on', RPA, { operation: 'importSteps' }, { rpaDesktopRunnerApi: RUNNER_A }),
      node('Browser only', RPA, { operation: 'runSteps', runsOn: 'browser' }, { rpaDesktopRunnerApi: RUNNER_A }),
      node('Shot', RPA, { operation: 'screenshot', url: 'https://example.com' }),
    ],
  },
  {
    id: 'wf-b', name: 'Invoices', active: false, isArchived: false, versionId: 'v7', settings: { executionOrder: 'v1' }, connections: {},
    nodes: [node('Run', RPA, { operation: 'runSteps' }, { rpaDesktopRunnerApi: RUNNER_C })],
  },
  { id: 'wf-old', name: 'Archived', active: false, isArchived: true, versionId: 'v0', settings: {}, connections: {}, nodes: [node('Run', RPA, { operation: 'runSteps' }, { rpaDesktopRunnerApi: RUNNER_A })] },
  { id: 'wf-plain', name: 'Plain', active: true, isArchived: false, versionId: 'v3', settings: {}, connections: {}, nodes: [node('Set', 'n8n-nodes-base.set', { a: 1 })] },
];

interface Seen { method: string; path: string; body?: Json }
let n8n: Server;
let state: { workflows: Json[]; credentials: Json[]; requests: Seen[]; activateFails?: boolean; onFresh?: (w: Json) => Json };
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
  state = { workflows: structuredClone(workflows()), credentials: [{ id: 'k1', name: 'RPA Control', type: 'rpaControlApi' }, { id: 'c1', name: 'Runner A', type: 'rpaDesktopRunnerApi' }], requests: [] };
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
  return { code, out, err };
}
const writes = () => state.requests.filter((r) => r.method !== 'GET' || /\/activate$/.test(r.path));
const MAP_ALL = ['--machine', 'Runner A=win-01', '--machine', 'Runner B=WIN-02', '--machine', 'Runner C=win-99'];

describe('machines migrate: a dry run lists', () => {
  it('lists each use of the direct runner with the machine it would get, writes nothing, and reports a name that is not enrolled', async () => {
    const r = await machines(...MAP_ALL);
    expect(r.code).toBe(EXIT.ok);
    expect(writes()).toEqual([]);
    expect(r.out).toContain('Dry run');
    // Only Run Steps nodes that use the runner directly: the through-RPA-Control node, the import that passes it on, the
    // browser-only node, the screenshot and the archived workflow are not uses.
    expect(r.out).toContain('"Orders" (id wf-a), node "Run on one": RPA Desktop Runner "Runner A" -> machine "win-01": would switch');
    expect(r.out).toContain('"Orders" (id wf-a), node "Run on two": RPA Desktop Runner "Runner B" -> machine "win-02": would switch');
    expect(r.out).toContain('"Invoices" (id wf-b), node "Run": RPA Desktop Runner "Runner C" -> machine "win-99": NOT ENROLLED');
    expect(r.out).not.toMatch(/Already through control|Passes the runner on|Browser only|Shot|Archived|Plain/);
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
    const r = await machines('--machine', 'Runner A=win-rev', '--machine', 'Runner B=win-new');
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
    expect(r.code).toBe(EXIT.ok);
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
      ...was.nodes[2], parameters: { operation: 'runSteps', desktopConnection: 'control', controlTarget: 'machine', machine: 'win-02' }, credentials: { rpaControlApi: CONTROL_CRED },
    });
    for (const untouched of ['Start', 'Already through control', 'Passes the runner on', 'Browser only', 'Shot']) {
      expect(changed(untouched), untouched).toEqual(was.nodes.find((n: Json) => n.name === untouched));
    }
    // The other workflows are not written at all; the unenrolled use is reported, not switched.
    expect(state.workflows.slice(1)).toEqual(before.slice(1));
    expect(r.out).toContain('"Orders" (id wf-a), node "Run on one": RPA Desktop Runner "Runner A" -> machine "win-01": switched');
    expect(r.out).toContain('NOT ENROLLED');
    expect(r.out).toContain('2 switched, 1 not');
  });

  it('a published workflow is published again with its new version; one that was not published stays so', async () => {
    await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner C=win-01');
    const calls = writes().map((q) => `${q.method} ${q.path}`);
    expect(calls).toEqual(['PUT /api/v1/workflows/wf-a', 'POST /api/v1/workflows/wf-a/activate', 'PUT /api/v1/workflows/wf-b']);
    expect(writes()[1].body).toEqual({ versionId: 'v1+1' });
  });

  it('says when a workflow was saved but could not be published again', async () => {
    state.activateFails = true;
    const r = await machines('--apply', '--machine', 'Runner A=win-01');
    expect(r.out).toContain('saved, but not published again (HTTP 400: could not publish)');
    expect(r.out).toContain('Open it in n8n and publish it');
  });

  it('run again, it finds nothing more to switch for the nodes it switched', async () => {
    await machines('--apply', ...MAP_ALL);
    state.requests = [];
    const r = await machines('--apply', ...MAP_ALL);
    expect(writes()).toEqual([]);
    expect(r.out).not.toContain('node "Run on one"');
    expect(r.out).toContain('NOT ENROLLED');
  });

  it('a node that changed between the list and the write is left alone and said so', async () => {
    // n8n's fresh read of the workflow already has the first node moved off the runner.
    state.onFresh = (w) => ({ ...w, nodes: w.nodes.map((n: Json) => (n.name === 'Run on one' ? { ...n, parameters: { ...n.parameters, desktopConnection: 'control' }, credentials: { rpaControlApi: CONTROL_CRED } } : n)) });
    const r = await machines('--apply', '--machine', 'Runner A=win-01', '--machine', 'Runner B=win-02');
    const put = state.requests.find((q) => q.method === 'PUT');
    expect(put?.body?.nodes.find((n: Json) => n.name === 'Run on one')).toMatchObject({ parameters: { desktopConnection: 'control' }, credentials: { rpaControlApi: CONTROL_CRED } });
    expect(put?.body?.nodes.find((n: Json) => n.name === 'Run on two').parameters.machine).toBe('win-02');
    expect(r.out).toContain('node "Run on one": RPA Desktop Runner "Runner A" -> machine "win-01": changed in n8n since it was listed, left alone');
    expect(r.code).toBe(EXIT.ok);
  });

  it('needs one RPA Control credential in n8n: none, or several without --control-credential, is a problem and nothing is written', async () => {
    state.credentials = state.credentials.filter((c) => c.type !== 'rpaControlApi');
    const none = await machines('--apply', ...MAP_ALL, '--json');
    expect(JSON.parse(none.err + none.out)).toMatchObject({ ok: false, error: { code: 'NO_CONTROL_CREDENTIAL' } });
    state.credentials.push({ id: 'k1', name: 'RPA Control', type: 'rpaControlApi' }, { id: 'k2', name: 'RPA Control (hr)', type: 'rpaControlApi' });
    const several = await machines('--apply', ...MAP_ALL, '--json');
    expect(JSON.parse(several.err + several.out)).toMatchObject({ ok: false, error: { code: 'SEVERAL_CONTROL_CREDENTIALS' } });
    const picked = await machines('--apply', ...MAP_ALL, '--control-credential', 'RPA Control (hr)');
    expect(picked.code).toBe(EXIT.ok);
    expect(state.workflows[0].nodes[1].credentials.rpaControlApi).toEqual({ id: 'k2', name: 'RPA Control (hr)' });
    expect(writes().filter((q) => q.method === 'PUT')).toHaveLength(1);
  });
});

describe('machines migrate: input and refusals', () => {
  it('refuses a key or token on the command line, and repeats nothing', async () => {
    const r = await machines('--machine', `Runner A=${CLIENT_KEY}`);
    expect(r.code).toBe(EXIT.usage);
    expect((r.out + r.err)).not.toContain(CLIENT_KEY);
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
