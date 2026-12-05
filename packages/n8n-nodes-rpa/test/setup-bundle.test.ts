// The setup command as the guides run it inside n8n's container: `node <n8n's nodes folder>/node_modules/n8n-nodes-rpa/
// dist/setup.mjs`, a process n8n did not start. There only what the package ships resolves, never n8n's own modules such
// as n8n-workflow (n8n puts its node_modules on the module path of the nodes it loads, not of this process). So the
// bundle imports nothing but Node's built-ins, and the installed node's files it loads at run time (setup/control.mts
// and setup/runner.mts: the RPA Control and RPA Desktop Runner tests on n8n's command line way) load and run with
// n8n-workflow refused. Runs against dist, which the package "test" script builds first (`pnpm test:unit` leaves this
// file out); the setup-*.test.ts files run fakes of those files, so this is where a real one that needs n8n is caught.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SETUP = join(ROOT, 'dist', 'setup.mjs');
const NODE_DIR = join(ROOT, 'dist', 'nodes', 'Playwright');
const built = existsSync(SETUP) && existsSync(join(NODE_DIR, 'credential-tests.js'));
if (!built) console.warn(`setup-bundle test skipped: ${SETUP} or the compiled node is missing; run \`pnpm --filter n8n-nodes-rpa build\` (pnpm test builds first)`);

const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

/** The installed node's files the setup command loads at run time: each `load('<file>')` of setup/control.mts and setup/runner.mts. */
const loaded = () => [...new Set(['control.mts', 'runner.mts'].flatMap((f) => [...readFileSync(join(ROOT, 'setup', f), 'utf8').matchAll(/\bload\('([^']+)'\)/g)].map((m) => m[1])))].sort();

// A child process in which n8n-workflow does not resolve, as in `node dist/setup.mjs` inside n8n's container: it loads
// each file, then runs the two tests as setup runs them: RPA Control's against a stand-in on loopback that answers as
// RPA Control does (/healthz 200, /v1/connect 400 invalid_message), the runner's with a line it refuses before any
// connection. Positive control: the node itself, which needs n8n-workflow, does not load here.
const PROBE = `
import Module from 'node:module';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, files] = [process.argv[1], JSON.parse(process.argv[2])];
const refused = [];
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'n8n-workflow' || request.startsWith('n8n-workflow/')) {
    refused.push(request);
    const err = new Error("Cannot find module '" + request + "' (refused here, as outside n8n)");
    err.code = 'MODULE_NOT_FOUND';
    throw err;
  }
  return resolve.call(this, request, ...rest);
};
const load = async (file) => { const m = await import(pathToFileURL(join(dir, file)).href); return { ...(m.default && typeof m.default === 'object' ? m.default : {}), ...m }; };
const mods = {};
for (const file of files) mods[file] = await load(file);
const filesRefused = [...refused];
const key = 'rpa_ck_' + randomBytes(32).toString('base64url');
let sent = false;
const server = createServer((req, res) => {
  res.writeHead(req.url === '/healthz' ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(req.url === '/healthz' ? { status: 'ok' } : { error: 'not_found', message: 'Not found.' }));
});
server.on('upgrade', (req, socket) => {
  if (req.url?.startsWith('/v1/connect') && req.headers.authorization === 'Bearer ' + key) sent = true;
  const body = JSON.stringify({ error: 'invalid_message', message: 'The stand-in takes no worker.' });
  socket.end('HTTP/1.1 400 Bad Request\\r\\ncontent-type: application/json\\r\\ncontent-length: ' + Buffer.byteLength(body) + '\\r\\nconnection: close\\r\\n\\r\\n' + body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const at = '127.0.0.1:' + server.address().port;
const tests = mods['credential-tests.js'];
const control = await tests.rpaControlTestResult({ url: 'http://' + at, clientKey: key + '@' + at }, await mods['control.js'].loadControlProtocol());
server.close();
const runner = await tests.desktopRunnerTestResult({ connectionLine: 'not a connection line' }, await mods['engine.js'].loadEngine());
let node = 'loaded';
try { await load('Playwright.node.js'); } catch (e) { node = String(e?.message ?? e); }
console.log(JSON.stringify({ filesRefused, control: { status: control.status, message: String(control.message).split(key).join('[key]') }, sent, runner, node }));
`;

describe('the setup command outside n8n', () => {
  it.skipIf(!built)('dist/setup.mjs imports only Node built-ins: anything else would not resolve where it runs', () => {
    const text = readFileSync(SETUP, 'utf8');
    const specifiers = [
      ...[...text.matchAll(/^\s*(?:import|export)\s+(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"']+)["']/gm)].map((m) => m[1]),
      ...[...text.matchAll(/\b(?:import|require|__require)\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]),
    ];
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => !builtins.has(s))).toEqual([]);
  });

  it.skipIf(!built)("the installed node's files it loads at run time load and run with n8n-workflow refused: the RPA Control test says connected, the runner's says why", () => {
    const files = loaded();
    expect(files).toEqual(['control.js', 'credential-tests.js', 'engine.js']);
    const env = { ...process.env };
    delete env.RPA_POLICY;
    delete env.RPA_POLICY_FILE;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', PROBE, NODE_DIR, JSON.stringify(files)], { encoding: 'utf8', timeout: 60_000, env });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
    expect(out.filesRefused).toEqual([]);
    expect(out.control).toEqual({ status: 'OK', message: expect.stringMatching(/^Connected to RPA Control at http:\/\/127\.0\.0\.1:\d+: it accepted the client key\./) });
    expect(out.sent).toBe(true);
    expect(out.runner.status).toBe('Error');
    expect(out.runner.message).not.toMatch(/Cannot find module|n8n-workflow/);
    // The positive control: the node needs n8n-workflow, so the probe does refuse it.
    expect(out.node).toMatch(/Cannot find module 'n8n-workflow' \(refused here, as outside n8n\)/);
  });
});
