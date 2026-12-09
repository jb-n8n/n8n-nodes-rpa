// Shared helpers, fixtures and the fake n8n command line of the setup tests (test/setup-*.test.ts).
import { createHash, createPublicKey } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { open, TEMPLATE, API_KEY, RUNNER_TOKEN, LINE, BROWSER_TOKEN, CONTROL_CONNECTED, QUEUE_CONNECTED, RUNNER_CONNECTED, RUNNER_UNREACHABLE, Cred, HOME, fakeN8n, n8n, run, type Options as FakeOptions } from './fixtures/fake-n8n-api.js';

export const ENV = { N8N_API_KEY: API_KEY };
export const setup = (url: string, ...more: string[]) => ['setup', '--verbose', '--url', url, '--approver', 'ops@example.com', ...more];
/** The same with the form's Basic Auth login (--form-login basic): today's way, for approvers without an n8n account. */
export const basicSetup = (url: string, ...more: string[]) => setup(url, '--form-login', 'basic', ...more);
export type Fake = Awaited<ReturnType<typeof fakeN8n>>;
/**
 * The workflows and credentials of the fake n8n, the agent entry "RPA: Coding agent access" and its header credential
 * aside, and RPA: Approved steps: every run makes or keeps them beside the form (their own tests are in "the agent
 * entry" and "RPA: Approved steps").
 */
export const ENTRY_NAME = 'RPA: Coding agent access';
export const READER_NAME = SHIPPED_WORKFLOWS.approvedSteps.name;
export const besideForm = (w: { name?: string }) => w.name !== ENTRY_NAME && w.name !== READER_NAME;
export const formsOf = (fake: { state: Pick<Fake['state'], 'workflows'> }) => fake.state.workflows.filter(besideForm);
export const credsOf = (fake: { state: Pick<Fake['state'], 'credentials'> }) => fake.state.credentials.filter((c) => c.type !== 'httpHeaderAuth');
/** The same through n8n's command line (cliN8n's state). */
export const cliForms = (f: { state: () => { workflows: any[] } }) => f.state().workflows.filter(besideForm);
/** RPA: Approved steps of the fake n8n as Import steps picks it (Options → Approved Steps Workflow). */
export const readerPicked = (fake: { state: Pick<Fake['state'], 'workflows'> }) => {
  const r = fake.state.workflows.find((w) => w.name === READER_NAME)!;
  return { __rl: true, mode: 'list', value: r.id, cachedResultName: READER_NAME };
};
/** The first workflow a run made with a POST, but RPA: Approved steps (its own tests are in "RPA: Approved steps"). */
export const firstPost = (fake: Fake) => fake.state.requests.find((r) => r.method === 'POST' && r.path === '/api/v1/workflows' && JSON.parse(r.body).name !== READER_NAME)!;
export const cliCreds = (f: { state: () => { credentials: any[] } }) => f.state().credentials.filter((c) => c.type !== 'httpHeaderAuth');
export const credOf = (fake: Fake, type: string) => credsOf(fake).find((c) => c.type === type)!;
/** The private key (PKCS#8 PEM) of the key pair in RPA Step Signing. */
export const signingKeyOf = (fake: Fake) => credOf(fake, 'playwrightScriptSigningApi').data.privateKey as string;
/** Every form of a private key PEM that output must never show: the whole text and each line of its body. */
export const keyParts = (pem: string) => [pem.trim(), ...pem.split('\n').filter((l) => l && !l.startsWith('-----'))];
/** The public key (SPKI PEM) of a private key, and its fingerprint as signing.trustedKeys lists it. */
export const publicOf = (pem: string) => createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString();
export const fingerprintOf = (pem: string) => createHash('sha256').update(createPublicKey(pem).export({ type: 'spki', format: 'der' })).digest('hex');
/** The Key ID a key pair made today by a run gets, from the private key stored: the date and the first 6 hex characters of the fingerprint. */
export const keyIdOf = (privateKey: string) => `approvals-${new Date().toISOString().slice(0, 10)}-${fingerprintOf(privateKey).slice(0, 6)}`;
/** The UTC date when this file loaded, and the day after: a run that crosses midnight UTC makes its key on either. */
const LOADED_UTC = new Date();
const DAY_AFTER_UTC = new Date(LOADED_UTC.getTime() + 24 * 60 * 60 * 1000);
/** The form of a Key ID made today (the UTC date at load, or the day after), for output of a key pair that was never stored. */
export const KEY_ID_TODAY = new RegExp(`approvals-(?:${LOADED_UTC.toISOString().slice(0, 10)}|${DAY_AFTER_UTC.toISOString().slice(0, 10)})-[0-9a-f]{6}`);
/** RPA Step Signing and RPA Step Verification as a first run makes them: a key pair, and its public key. */
export function expectKeyPair(fake: Fake) {
  const signing = credOf(fake, 'playwrightScriptSigningApi');
  expect(Object.keys(signing.data).sort()).toEqual(['keyId', 'privateKey']);
  expect(signing.data).toMatchObject({ keyId: keyIdOf(signing.data.privateKey) });
  expect(signing.data.privateKey).toMatch(/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----\n$/);
  const verify = credOf(fake, 'rpaStepVerifyApi');
  expect(verify.data).toEqual({ keys: { values: [{ keyId: keyIdOf(signing.data.privateKey), publicKey: publicOf(signing.data.privateKey), use: 'instance' }] } });
  return { signing, verify };
}
export const count = (text: string, part: string) => text.split(part).length - 1;
/** No secret, in any form the redactor knows, in the output. */
export function expectNoSecrets(out: string, extra: string[] = []) {
  for (const s of [API_KEY, LINE, RUNNER_TOKEN, BROWSER_TOKEN, ...extra]) {
    expect(out).not.toContain(s);
    expect(out).not.toContain(encodeURIComponent(s));
  }
}

export const DESKTOP_HAND: Cred = { id: 'c-hand', name: 'RPA Desktop Runner account', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
export const REPLACE_QUESTION = /Replace the Connection Line of "RPA Desktop Runner account" with the line for rpa\.example\.com:8765\? \(y\/N\)/;
export const lineIn = (fake: Fake, id: string) => credsOf(fake).find((c) => c.id === id)!.data.connectionLine;
export const trials = (fake: Fake) => credsOf(fake).filter((c) => c.name === 'RPA Desktop Runner (testing a new line)');

export const template = () => JSON.parse(readFileSync(TEMPLATE, 'utf8'));

// ---- The way through n8n's own command line (no API key): a fake n8n command, a made-up /proc and a fake running n8n.

export const FAKE_CLI = fileURLToPath(new URL('./fixtures/fake-n8n-cli.mjs', import.meta.url));
export const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const CLI_PROJECTS = {
  'P-owner': { id: 'P-owner', name: 'Own Er <owner@example.com>', type: 'personal', creatorId: 'u-owner' },
  'P-other': { id: 'P-other', name: 'Oth Er <other@example.com>', type: 'personal', creatorId: 'u-other' },
  'P-team': { id: 'P-team', name: 'Ops', type: 'team', creatorId: 'u-other' },
};
export interface CliState { credentials: (Cred & { updatedAt?: string; sharedWith?: string[] })[]; workflows: any[]; calls: { command: string; args: string[]; secretsInEnv: string[] }[]; inputs: { path: string; fileMode: string; dirMode: string }[]; fail?: string }
export const cliRoots: string[] = [];
export function cleanCliRoots() {
  for (const r of cliRoots) rmSync(r, { recursive: true, force: true });
  cliRoots.length = 0;
}

/**
 * n8n with its command line on PATH: a running n8n (/healthz, its forms, from the same state), seen in a made-up /proc as
 * one process "n8n" of this user, with HOME and its database file open, unless the options say otherwise. The run gets a
 * made-up clock (N8N_RPA_SETUP_TEST_CLOCK): it never sleeps for real, each call of the fake command line moves the clock
 * on by a second, and clock().slept lists what the run waited, in ms.
 */
export async function cliN8n(o: {
  credentials?: (Cred & { sharedWith?: string[] })[]; workflows?: any[]; environ?: Record<string, string>; uid?: number; dbOpen?: boolean; noPackage?: boolean; noRunnerTest?: boolean; fail?: string; processes?: number;
  /** n8n's container: tini with its entrypoint as process 1, as in this repository's image. */
  container?: boolean;
  /** How many /healthz requests get no answer (the connection is dropped), as while n8n starts. */
  healthzLost?: number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'r16-cli-'));
  cliRoots.push(root);
  const home = join(root, 'home');
  const pkgDir = join(home, '.n8n', 'nodes', 'node_modules', 'n8n-nodes-rpa');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(home, '.n8n', 'database.sqlite'), '');
  if (!o.noPackage) writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'n8n-nodes-rpa', version: PACKAGE.version, n8n: PACKAGE.n8n }));
  // The installed node's own runner test (credential-tests.js and engine.js, CommonJS as the node ships): a fake probe that
  // fails for a host named in FAKE_RUNNER_FAIL, and writes each machine it was asked about (its host only) to probes.log.
  if (!o.noPackage && !o.noRunnerTest) {
    const dist = join(pkgDir, 'dist', 'nodes', 'Playwright');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'credential-tests.js'), [
      "'use strict';",
      "const { appendFileSync } = require('node:fs');",
      'exports.desktopRunnerTestResult = async (data, engine) => {',
      "  if (!engine || engine.probeRunner !== 'fake') throw new Error('no engine');",
      "  const host = new URL(String(data.connectionLine).replace(/^rpa-runner:/, 'https:')).host;",
      `  appendFileSync(${JSON.stringify(join(root, 'probes.log'))}, host + '\\n');`,
      "  const fail = process.env.FAKE_RUNNER_FAIL;",
      `  if (fail && host.includes(fail)) return { status: 'Error', message: ${JSON.stringify(RUNNER_UNREACHABLE)}.replace('win-1.example.internal:8765', host) };`,
      `  return { status: 'OK', message: ${JSON.stringify(RUNNER_CONNECTED)} };`,
      '};',
      // RPA Control: a fake test that writes what it was asked about to controls.log (the address, and SHA-256 of the
      // Client Key and of the CA Certificate, never their values), and passes.
      'exports.rpaControlTestResult = async (data, protocol) => {',
      "  if (!protocol || protocol.fake !== true) throw new Error('no protocol module');",
      "  const sha = (v) => (typeof v === 'string' ? require('node:crypto').createHash('sha256').update(v).digest('hex') : null);",
      `  appendFileSync(${JSON.stringify(join(root, 'controls.log'))}, JSON.stringify({ url: data.url, clientKey: sha(data.clientKey), ca: sha(data.ca) }) + '\\n');`,
      `  return { status: 'OK', message: ${JSON.stringify(CONTROL_CONNECTED)} };`,
      '};',
      // RPA Queue: the same, to queues.log.
      'exports.rpaQueueTestResult = async (data, protocol) => {',
      "  if (!protocol || protocol.fake !== true) throw new Error('no protocol module');",
      "  const sha = (v) => (typeof v === 'string' ? require('node:crypto').createHash('sha256').update(v).digest('hex') : null);",
      `  appendFileSync(${JSON.stringify(join(root, 'queues.log'))}, JSON.stringify({ url: data.url, clientKey: sha(data.clientKey), ca: sha(data.ca) }) + '\\n');`,
      `  return { status: 'OK', message: ${JSON.stringify(QUEUE_CONNECTED)} };`,
      '};',
    ].join('\n'));
    writeFileSync(join(dist, 'engine.js'), "'use strict';\nexports.loadEngine = async () => ({ probeRunner: 'fake' });\n");
    writeFileSync(join(dist, 'control.js'), "'use strict';\nexports.loadControlProtocol = async () => ({ fake: true });\n");
  }
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'n8n'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" "$@"\n`);
  chmodSync(join(bin, 'n8n'), 0o755);
  const stateFile = join(root, 'state.json');
  writeFileSync(stateFile, JSON.stringify({
    projects: CLI_PROJECTS, ownerProject: 'P-owner', fail: o.fail, calls: [], inputs: [],
    users: [{ id: 'u-owner', email: 'owner@example.com', roleSlug: 'global:owner' }, { id: 'u-other', email: 'other@example.com', roleSlug: 'global:member' }],
    relations: [{ userId: 'u-owner', projectId: 'P-owner', role: 'project:personalOwner' }, { userId: 'u-other', projectId: 'P-other', role: 'project:personalOwner' }],
    credentials: (o.credentials ?? []).map((c) => ({ projectId: 'P-owner', ...c })), workflows: (o.workflows ?? []).map((w) => ({ projectId: 'P-owner', ...w })),
  }));
  const proc = join(root, 'proc');
  // There even with no process in it: this command can see the processes, and there are none of n8n.
  mkdirSync(proc, { recursive: true });
  for (let i = 0; i < (o.processes ?? 1); i++) {
    const pdir = join(proc, String(4242 + i));
    mkdirSync(join(pdir, 'fd'), { recursive: true });
    writeFileSync(join(pdir, 'cmdline'), 'n8n\0\0\0\0');
    const uid = o.uid ?? process.getuid!();
    writeFileSync(join(pdir, 'status'), `Name:\tnode\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    writeFileSync(join(pdir, 'environ'), `${Object.entries({ HOME: home, PATH: '/usr/bin', ...o.environ }).map(([k, v]) => `${k}=${v}`).join('\0')}\0`);
    symlinkSync(home, join(pdir, 'cwd'));
    if (o.dbOpen !== false) symlinkSync(join(home, '.n8n', 'database.sqlite'), join(pdir, 'fd', '21'));
  }
  // Another process: a task runner, never taken for n8n. n8n starts it, so there is none before n8n runs.
  if ((o.processes ?? 1) > 0) {
    mkdirSync(join(proc, '19'), { recursive: true });
    writeFileSync(join(proc, '19', 'cmdline'), 'n8n task-runner\0');
  }
  if (o.container) {
    mkdirSync(join(proc, '1'), { recursive: true });
    writeFileSync(join(proc, '1', 'cmdline'), 'tini\0--\0/n8n-rpa-entrypoint.sh\0');
  }
  let healthzLost = o.healthzLost ?? 0;
  const state = (): CliState => JSON.parse(readFileSync(stateFile, 'utf8'));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    if (url.pathname === '/healthz' && healthzLost > 0) {
      healthzLost--;
      return req.socket.destroy();
    }
    if (url.pathname === '/healthz') return res.writeHead(200).end('{"status":"ok"}');
    const form = /^\/form\/(.+)$/.exec(url.pathname);
    const trigger = form && state().workflows.filter((w) => w.activeVersionId).flatMap((w) => w.nodes).find((x: any) => /\.formTrigger$/.test(x.type) && (x.parameters?.options?.path || x.webhookId) === form[1]);
    if (!trigger) return res.writeHead(404).end('{}');
    if (trigger.parameters?.authentication === 'basicAuth') return res.writeHead(401).end('{}');
    return res.writeHead(302, { location: 'http://127.0.0.1/signin?redirect=x' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  open.push({ close: () => new Promise<void>((resolve) => server.close(() => resolve())) });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const clockFile = join(root, 'clock.json');
  const env = { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, FAKE_N8N_STATE: stateFile, N8N_RPA_SETUP_TEST_PROC: proc, N8N_RPA_SETUP_TEST_CLOCK: clockFile };
  /** The made-up clock: its time, and each wait of the runs so far, in ms. */
  const clock = (): { now: number; slept: number[] } => (existsSync(clockFile) ? JSON.parse(readFileSync(clockFile, 'utf8')) : { now: 0, slept: [] });
  /** The machines the installed node's runner test was asked about, by host. */
  const probes = () => (existsSync(join(root, 'probes.log')) ? readFileSync(join(root, 'probes.log'), 'utf8').split('\n').filter(Boolean) : []);
  /** What the installed node's RPA Control test was asked about: the address, and SHA-256 of the Client Key and the CA Certificate. */
  const controls = (): { url: string; clientKey: string | null; ca: string | null }[] =>
    (existsSync(join(root, 'controls.log')) ? readFileSync(join(root, 'controls.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  /** What the installed node's RPA Queue test was asked about, as controls() says it for RPA Control. */
  const queues = (): { url: string; clientKey: string | null; ca: string | null }[] =>
    (existsSync(join(root, 'queues.log')) ? readFileSync(join(root, 'queues.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { url, home, env, state, stateFile, probes, controls, queues, clock };
}
export type CliFake = Awaited<ReturnType<typeof cliN8n>>;
export const imports = (f: CliFake) => f.state().calls.filter((c) => c.command.startsWith('import:') || c.command.startsWith('publish:'));
/** What a run through n8n's command line says before it waits for the running n8n to take up its publishes. */
export const WAIT_LINE = 'Waiting 30 s: the running n8n takes up what its command line published on its own cycle (up to about 20 s).';
/** The calls of n8n's command line since the last publish: each moved the made-up clock on by a second. */
export const callsSinceLastPublish = (f: CliFake) => {
  const calls = f.state().calls.map((c) => c.command);
  return calls.length - 1 - calls.lastIndexOf('publish:workflow');
};
/** Every file n8n's command line imported from: 0600, in a directory of 0700, and gone afterwards. */
export function expectFilesGone(f: CliFake) {
  for (const i of f.state().inputs) {
    expect(i.fileMode).toBe('600');
    expect(i.dirMode).toBe('700');
    expect(existsSync(dirname(i.path)), i.path).toBe(false);
  }
}

// ---- Onboarding pass 1 (o1-review entries 1, 2, 4, 11 and the empty runner slot): what a new user sees by default.

/** The command as a person types it: no --verbose. */
export const plain = (url: string, ...more: string[]) => ['setup', '--url', url, '--approver', 'ops@example.com', ...more];
/** The lines a person reads: stdout without its blank lines. */
export const lines = (stdout: string) => stdout.split('\n').filter((l) => l.trim());


