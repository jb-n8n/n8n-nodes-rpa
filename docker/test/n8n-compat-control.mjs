// Runs inside the n8n container, as n8n's user, last (docker/test/n8n-compat.sh pipes it to `node -`): the documented
// `setup --control` on n8n's command line way, where the setup command tests the RPA Control credential with the
// installed node's own test (setup/control.mts loads credential-tests.js and control.js from n8n's nodes folder, outside
// n8n's process). The stack has no RPA Control (it is the `control` profile, with its own database and certificate), so a
// stand-in on this container's loopback answers as RPA Control answers that test: the worker leg
// /v1/connect 400 invalid_message to a request with a client key, and 401 unauthorized to a request without one (as /healthz
// answers a caller that has no health token). The test sends nothing without the key, and this fails when it does. The setup command must say "RPA Control is connected"
// and never "Whether RPA Control is connected is not known" (what it said when the node's test could not load here).
// The client key is made here, kept in a file only this user reads, and never printed. Exits 1 with the reason.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SETUP = '/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs';
const work = mkdtempSync(join(tmpdir(), 'n8n-compat-control-'));
const key = `rpa_ck_${randomBytes(32).toString('base64url')}`;
const keyFile = join(work, 'client.key');
writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
const hidden = (text) => text.split(key).join('[client key]');

function fail(message) {
  console.error(`FAIL: ${hidden(message)}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
}

// What the stand-in was asked: never the key itself, only whether the request carried it.
const asked = { keyless: 0, connect: 0, keySent: false };
const server = createServer((req, res) => {
  const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.headers.authorization !== `Bearer ${key}`) {
    asked.keyless++;
    res.setHeader('www-authenticate', 'Bearer');
    return json(401, { error: 'unauthorized', message: 'The credential is not valid.' });
  }
  if (req.method === 'GET' && req.url?.startsWith('/v1/connect')) {
    asked.connect++;
    if (req.headers.authorization === `Bearer ${key}`) asked.keySent = true;
    return json(400, { error: 'invalid_message', message: 'The stand-in takes no worker.' });
  }
  return json(404, { error: 'not_found', message: 'Not found.' });
});
// The test's connect request asks for a WebSocket upgrade: answered here as RPA Control refuses one, with a plain 400.
server.on('upgrade', (req, socket) => {
  if (!req.url?.startsWith('/v1/connect')) return socket.destroy();
  asked.connect++;
  if (req.headers.authorization === `Bearer ${key}`) asked.keySent = true;
  else asked.keyless++;
  const body = JSON.stringify({ error: 'invalid_message', message: 'The stand-in takes no worker.' });
  socket.end(`HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;

// Asynchronous: the stand-in answers from this process while the setup command runs.
const out = await new Promise((resolve) => {
  const child = spawn(process.execPath, [SETUP, 'setup', '--no-api-key', '--control', url, '--control-key-file', keyFile, '--control-pool', 'compat'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (c) => { text += c; });
  child.stderr.on('data', (c) => { text += c; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 300_000);
  child.on('close', (code) => { clearTimeout(timer); resolve({ code, text }); });
});
server.close();

const tail = () => hidden(out.text).trim().split('\n').slice(-40).join('\n');
if (out.code !== 0) fail(`setup --control exited ${out.code}:\n${tail()}`);
if (out.text.includes(key)) fail('setup --control printed the client key');
if (/Whether RPA Control is connected is not known/.test(out.text)) fail(`setup --control could not test RPA Control with the installed node's own test:\n${tail()}`);
const connected = out.text.split('\n').find((l) => l.startsWith('RPA Control is connected (credential '));
if (!connected) fail(`setup --control did not say that RPA Control is connected:\n${tail()}`);
if (asked.keyless || !asked.connect || !asked.keySent) fail(`the stand-in was not asked as RPA Control is (without the key ${asked.keyless}, connect ${asked.connect}, with the key ${asked.keySent})`);
rmSync(work, { recursive: true, force: true });
console.log(`RPA Control: ${hidden(connected)}`);
