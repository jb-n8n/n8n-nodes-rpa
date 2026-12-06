// `npx n8n-nodes-rpa machines migrate` as shipped: dist/setup.mjs (built by `pnpm test`), run as a child process, so the
// protocol module is found where the bundle keeps it (dist/control), not where the node does (cli-machines.test.ts runs
// the command in process with a protocolDir of its own, which is why it could not see this). Stand-ins for n8n's API and
// for RPA Control's machine list on 127.0.0.1; a dry run only.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI, run } from './fixtures/fake-n8n-api.js';

const N8N_KEY = `n8n_api_${randomBytes(24).toString('hex')}`;
const CLIENT_KEY = `rpa_ck_${randomBytes(32).toString('base64url')}`;
const dir = mkdtempSync(join(tmpdir(), 'rpa-machines-shipped-'));
const KEY_FILE = join(dir, 'client.key');
writeFileSync(KEY_FILE, `${CLIENT_KEY}\n`, { mode: 0o600 });

const workflow = {
  id: 'wf-a', name: 'Orders', active: false, isArchived: false, shared: [{ role: 'workflow:owner', projectId: 'p1' }],
  nodes: [{ id: 'n1', name: 'Run', type: 'n8n-nodes-rpa.playwright', typeVersion: 1, position: [0, 0], parameters: { operation: 'runSteps', runsOn: 'desktop' }, credentials: { rpaDesktopRunnerApi: { id: 'c1', name: 'Runner A' } } }],
};
const machines = [{ name: 'win-01', pool: 'erp', status: 'active', online: true, busy: false, version: '0.3.0', lastSeen: '2026-12-02T09:30:00.000Z' }];

const servers: Server[] = [];
const serve = (handler: (url: string, key: string | string[] | undefined) => { status: number; body: unknown }) => new Promise<string>((resolve) => {
  const server = createServer((req, res) => {
    const a = handler(req.url ?? '', req.headers.authorization ?? req.headers['x-n8n-api-key']);
    res.writeHead(a.status, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
  });
  servers.push(server);
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
});
let n8nUrl: string;
let controlUrl: string;
beforeAll(async () => {
  n8nUrl = await serve((url) => (url.startsWith('/api/v1/credentials') ? { status: 200, body: { data: [{ id: 'k1', name: 'RPA Control', type: 'rpaControlApi', shared: [{ id: 'p1', role: 'credential:owner' }] }], nextCursor: null } } : { status: 200, body: { data: [workflow], nextCursor: null } }));
  controlUrl = await serve((url, key) => (url === '/v1/machines' && key === `Bearer ${CLIENT_KEY}` ? { status: 200, body: { machines } } : { status: 401, body: { error: 'unauthorized', message: 'The client key is not valid.' } }));
});
afterAll(async () => {
  for (const s of servers) await new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); });
  rmSync(dir, { recursive: true, force: true });
});

describe('machines migrate in the built package', () => {
  it('the bundle keeps RPA Control\'s protocol module beside it, where the command looks', () => {
    expect(existsSync(join(CLI, '..', 'control', 'messages.mjs'))).toBe(true);
  });

  it('a dry run lists the use and the machine it would get, instead of a module error', async () => {
    const r = await run(['machines', 'migrate', '--url', n8nUrl, '--control', controlUrl, '--control-key-file', KEY_FILE, '--machine', 'Runner A=win-01'], { N8N_API_KEY: N8N_KEY });
    expect(r.out).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find/);
    expect(r.out).toContain('Dry run');
    expect(r.out).toContain('"Orders" (id wf-a), node "Run": RPA Desktop Runner "Runner A" -> machine "win-01": would switch');
    expect(r.code).toBe(0);
  });
});
