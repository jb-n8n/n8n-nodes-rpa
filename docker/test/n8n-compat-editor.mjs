// Runs inside the n8n container, as n8n's user, last (docker/test/n8n-compat.sh pipes it to `node -`): the step editor of
// RPA: Import and approve a bot on two copies of the form. The setup command made the first, with an editor address of
// its own (setup/template.mts editorAddress). The second is a copy of it as setup makes another form: new form ids, no
// Form Path, and a new random editor address; imported and published with n8n's command line (the running n8n picks a
// publish up by itself within seconds: until then its addresses answer 404). Then both copies are published, and each
// copy's editor address answers 200 with the page the package ships, as n8n serves a webhook's answer: its own
// Content-Security-Policy with a sandbox that allows scripts and never allow-same-origin (the page refuses to open steps
// without that sandbox), and the headers the template sets. Exits 1 with the reason on the first thing that fails.
// N8N_PORT is n8n's port (default 5678). Prints names, ids and addresses' status only.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PACKAGE = '/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa';
const BASE = `http://127.0.0.1:${process.env.N8N_PORT || '5678'}`;
const EDITOR = 'Step editor';
const PAGE = 'Step editor page';
const FORM = 'Import a bot';
const work = mkdtempSync(join(tmpdir(), 'n8n-compat-editor-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

/** One n8n command (a whole n8n beside the running one: its task broker on another port). */
function n8n(args) {
  const env = { ...process.env, N8N_RUNNERS_BROKER_PORT: '5681' };
  try {
    return execFileSync('n8n', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    fail(`n8n ${args[0]} failed (exit ${e.status}):\n--- stderr ---\n${String(e.stderr || '').slice(-4000)}\n--- stdout ---\n${String(e.stdout || '').slice(-4000)}`);
  }
}
const workflows = () => {
  const file = join(work, 'workflows.json');
  n8n(['export:workflow', '--all', `--output=${file}`]);
  return JSON.parse(readFileSync(file, 'utf8'));
};
const newId = () => randomBytes(12).toString('base64url').replace(/[-_]/g, 'x').slice(0, 16);
const nodeOf = (w, name) => (w.nodes ?? []).find((n) => n.name === name);
const isPublished = (w) => w.activeVersionId != null || w.active === true;
const pathOf = (w) => String(nodeOf(w, EDITOR)?.parameters?.path ?? '');

/** GET an address until it stops answering 404 (two minutes at most); n8n's sign-in pages are not followed. */
async function get(address) {
  const until = Date.now() + 120_000;
  for (;;) {
    const res = await fetch(`${BASE}${address}`, { redirect: 'manual' });
    const text = await res.text();
    if (res.status === 404 && Date.now() < until) {
      await sleep(2000);
      continue;
    }
    return { status: res.status, headers: res.headers, text };
  }
}

try {
  const template = readdirSync(join(PACKAGE, 'templates')).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(PACKAGE, 'templates', f), 'utf8'))).find((w) => nodeOf(w, PAGE));
  if (!template) fail(`no shipped template has a "${PAGE}" node`);
  const page = String(nodeOf(template, PAGE).parameters.responseBody ?? '');
  if (!page.startsWith('<!doctype html>')) fail(`"${PAGE}" holds no page`);

  const forms = workflows().filter((w) => nodeOf(w, EDITOR) && nodeOf(w, PAGE));
  if (forms.length !== 1) fail(`expected the one import form setup made, found ${forms.length}`);
  const [first] = forms;
  if (!isPublished(first)) fail(`"${first.name}" (id ${first.id}) is not published`);
  if (!/^[0-9a-f-]{36}$/.test(pathOf(first))) fail(`setup gave "${first.name}" no editor address of its own (path "${pathOf(first)}")`);

  // The second copy, as setup makes another form: new ids for the form pages, the form at its id, a new editor address.
  const path = randomUUID();
  const second = {
    id: newId(), name: `${first.name} (second copy)`, connections: first.connections, settings: first.settings, active: false,
    nodes: structuredClone(first.nodes).map((n) => {
      if (/\.(formTrigger|form)$/.test(n.type)) n.webhookId = randomUUID();
      if (n.name === FORM && n.parameters?.options) delete n.parameters.options.path;
      if (n.name === EDITOR) {
        n.webhookId = path;
        n.parameters = { ...n.parameters, path };
      }
      return n;
    }),
  };
  const file = join(work, 'second.json');
  writeFileSync(file, JSON.stringify(second));
  n8n(['import:workflow', `--input=${file}`]);
  n8n(['publish:workflow', `--id=${second.id}`]);

  const copies = workflows().filter((w) => w.id === first.id || w.id === second.id);
  if (copies.length !== 2 || !copies.every(isPublished)) fail(`not both copies are published: ${copies.map((w) => `${w.name} ${isPublished(w)}`).join(', ')}`);
  for (const w of copies) {
    // The form: anything but 404 (n8n's sign-in may answer first) shows n8n registered it.
    const formNode = nodeOf(w, FORM);
    const formAddress = `/form/${formNode.parameters?.options?.path || formNode.webhookId}`;
    const form = await get(formAddress);
    if (form.status === 404 || form.status >= 500) fail(`"${w.name}": its form ${formAddress} answered ${form.status}`);
    const at = `/webhook/${pathOf(w)}`;
    const r = await get(at);
    if (r.status !== 200) fail(`"${w.name}": its step editor ${at} answered ${r.status}: ${r.text.slice(0, 500)}`);
    if (r.text !== page) fail(`"${w.name}": its step editor answered ${r.text.length} characters that are not the shipped page (${page.length})`);
    const csp = String(r.headers.get('content-security-policy') ?? '');
    const sandbox = csp.split(';').map((d) => d.trim().split(/\s+/)).find((d) => d[0] === 'sandbox');
    if (!sandbox || !sandbox.includes('allow-scripts') || sandbox.includes('allow-same-origin')) fail(`"${w.name}": its step editor came without n8n's sandbox (scripts on, no allow-same-origin): Content-Security-Policy "${csp}"`);
    const want = { 'content-type': /^text\/html; charset=utf-8$/i, 'x-content-type-options': /^nosniff$/, 'referrer-policy': /^no-referrer$/, 'cache-control': /^no-store$/, 'x-frame-options': /^DENY$/ };
    for (const [name, re] of Object.entries(want)) if (!re.test(String(r.headers.get(name) ?? ''))) fail(`"${w.name}": its step editor answered ${name} "${r.headers.get(name)}"`);
    console.log(`step editor: "${w.name}" (id ${w.id}) is published, its form ${formAddress} answers ${form.status}, its editor answers 200 with the shipped page (${page.length} characters) in n8n's sandbox`);
  }
  if (pathOf(copies[0]) === pathOf(copies[1])) fail('the two copies share an editor address');
} finally {
  rmSync(work, { recursive: true, force: true });
}
