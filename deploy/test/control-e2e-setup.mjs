// Runs inside the n8n main container of the RPA Control end-to-end test (deploy/test/control-e2e.sh pipes it to
// `node -`), as n8n's user: the setup command's --control as docs/install/rpa-control.md runs it, on n8n's command line
// way, against this test's real RPA Control. The setup command tests the credential it makes with the installed node's
// own test, which it loads from n8n's nodes folder outside n8n's process: it must say "RPA Control is connected", never
// "Whether RPA Control is connected is not known" (what it said when that test could not load there).
//
//   node --input-type=module - <pool>    with RPA_E2E_CONTROL_URL, RPA_E2E_CLIENT_KEY and RPA_E2E_CA set
//
// The client key and the CA reach the setup command only as files of mode 0600 in a folder of mode 0700, removed right
// after. Prints the setup command's connected line with the client key masked; never the key.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SETUP = '/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs';
const [pool] = process.argv.slice(2);
const { RPA_E2E_CONTROL_URL: url = '', RPA_E2E_CLIENT_KEY: clientKey = '', RPA_E2E_CA: ca = '' } = process.env;
const bareKey = clientKey.split('@')[0];
const masked = (text) => [clientKey, bareKey].filter((s) => s.length >= 8).reduce((t, s) => t.split(s).join('[client key]'), String(text));
const work = mkdtempSync(join(tmpdir(), 'control-e2e-setup-'));
const fail = (message) => {
  console.error(`control-e2e-setup: ${masked(message)}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
};
if (!pool || !url || !clientKey || !ca) fail('give the pool, and set RPA_E2E_CONTROL_URL, RPA_E2E_CLIENT_KEY and RPA_E2E_CA');
const keyFile = join(work, 'client.key');
const caFile = join(work, 'ca.pem');
writeFileSync(keyFile, `${clientKey}\n`, { mode: 0o600 });
writeFileSync(caFile, ca, { mode: 0o600 });

const env = { ...process.env };
for (const name of ['RPA_E2E_CONTROL_URL', 'RPA_E2E_CLIENT_KEY', 'RPA_E2E_CA']) delete env[name];
const out = await new Promise((resolve) => {
  const child = spawn(process.execPath, [SETUP, 'setup', '--no-api-key', '--control', url, '--control-key-file', keyFile, '--control-ca-file', caFile, '--control-pool', pool], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let text = '';
  child.stdout.on('data', (c) => { text += c; });
  child.stderr.on('data', (c) => { text += c; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 300_000);
  child.on('close', (code) => { clearTimeout(timer); resolve({ code, text }); });
});
rmSync(work, { recursive: true, force: true });

const tail = () => masked(out.text).trim().split('\n').slice(-40).join('\n');
if (out.code !== 0) fail(`setup --control exited ${out.code}:\n${tail()}`);
if (bareKey.length >= 8 && out.text.includes(bareKey)) fail('setup --control printed the client key');
if (/Whether RPA Control is connected is not known/.test(out.text)) fail(`setup --control could not test RPA Control with the installed node's own test:\n${tail()}`);
const connected = out.text.split('\n').find((l) => l.startsWith('RPA Control is connected (credential '));
if (!connected) fail(`setup --control did not say that RPA Control is connected:\n${tail()}`);
const handed = out.text.split('\n').find((l) => l.startsWith('The workflow the form gives you runs desktop bots Through RPA Control'));
if (!handed?.includes(`on a free machine of the pool "${pool}"`)) fail(`setup --control did not hand RPA Control over with the pool ${pool}:\n${tail()}`);
console.log(masked(connected));
console.log(handed);
