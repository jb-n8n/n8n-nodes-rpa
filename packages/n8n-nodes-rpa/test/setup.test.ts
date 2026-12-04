// `npx n8n-nodes-rpa setup` (dist/setup.mjs, built by `pnpm test`) against a fake n8n public API: a first run, a second
// run, a missing node, a wrong key, an http address that is not this machine, a Connection Line that does not parse, and
// that no secret reaches the output on any path, also when n8n echoes a request.
import { createHash, createPublicKey, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { checkTrust, signScript, type Script, type TaskInput } from 'n8n-rpa-engine';
import { runnerNoTcpAnswer, SIGNATURE_WITHOUT_KEY } from '../../engine/src/messages.js';
import { selfSignedCert } from '../../engine/test/fake-runner-cert.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { APPROVER } from './fixtures.js';
import { harness } from './harness.js';
import { TEMPLATE_010 } from '../setup/template-010.mjs';
import { updatedNodes } from '../setup/template.mjs';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { open, TEMPLATE, PLAIN_KEY, API_KEY, EXPIRING_KEY, FINGERPRINT, RUNNER_TOKEN, LINE, NEW_TOKEN, NEW_LINE, BROWSER_TOKEN, BROWSER_CONNECTED, BROWSER_REFUSED, CONTROL_CONNECTED, CONTROL_REFUSED, RUNNER_CONNECTED, RUNNER_UNREACHABLE, Cred, Wf, HOME, fakeN8n, n8n, run, runAtTerminal, type Options as FakeOptions } from './fixtures/fake-n8n-api.js';

const ENV = { N8N_API_KEY: API_KEY };
const setup = (url: string, ...more: string[]) => ['setup', '--verbose', '--url', url, '--approver', 'ops@example.com', ...more];
/** The same with the form's Basic Auth login (--form-login basic): today's way, for approvers without an n8n account. */
const basicSetup = (url: string, ...more: string[]) => setup(url, '--form-login', 'basic', ...more);
type Fake = Awaited<ReturnType<typeof fakeN8n>>;
/**
 * The workflows and credentials of the fake n8n, the agent entry "RPA: Coding agent access" and its header credential
 * aside, and RPA: Approved steps: every run makes or keeps them beside the form (their own tests are in "the agent
 * entry" and "RPA: Approved steps").
 */
const ENTRY_NAME = 'RPA: Coding agent access';
const READER_NAME = SHIPPED_WORKFLOWS.approvedSteps.name;
/** The names of the form and the entry up to 0.2.0. */
const OLD_FORM = SHIPPED_WORKFLOWS.importForm.was;
const OLD_ENTRY = SHIPPED_WORKFLOWS.codingAgentAccess.was;
const besideForm = (w: { name?: string }) => w.name !== ENTRY_NAME && w.name !== READER_NAME;
const formsOf = (fake: { state: Pick<Fake['state'], 'workflows'> }) => fake.state.workflows.filter(besideForm);
const credsOf = (fake: { state: Pick<Fake['state'], 'credentials'> }) => fake.state.credentials.filter((c) => c.type !== 'httpHeaderAuth');
/** The same through n8n's command line (cliN8n's state). */
const cliForms = (f: { state: () => { workflows: any[] } }) => f.state().workflows.filter(besideForm);
/** RPA: Approved steps of the fake n8n as Import steps picks it (Options → Approved Steps Workflow). */
const readerPicked = (fake: { state: Pick<Fake['state'], 'workflows'> }) => {
  const r = fake.state.workflows.find((w) => w.name === READER_NAME)!;
  return { __rl: true, mode: 'list', value: r.id, cachedResultName: READER_NAME };
};
/** The first workflow a run made with a POST, but RPA: Approved steps (its own tests are in "RPA: Approved steps"). */
const firstPost = (fake: Fake) => fake.state.requests.find((r) => r.method === 'POST' && r.path === '/api/v1/workflows' && JSON.parse(r.body).name !== READER_NAME)!;
const cliCreds = (f: { state: () => { credentials: any[] } }) => f.state().credentials.filter((c) => c.type !== 'httpHeaderAuth');
const credOf = (fake: Fake, type: string) => credsOf(fake).find((c) => c.type === type)!;
/** The private key (PKCS#8 PEM) of the key pair in RPA Step Signing. */
const signingKeyOf = (fake: Fake) => credOf(fake, 'playwrightScriptSigningApi').data.privateKey as string;
/** Every form of a private key PEM that output must never show: the whole text and each line of its body. */
const keyParts = (pem: string) => [pem.trim(), ...pem.split('\n').filter((l) => l && !l.startsWith('-----'))];
/** The public key (SPKI PEM) of a private key, and its fingerprint as signing.trustedKeys lists it. */
const publicOf = (pem: string) => createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString();
const fingerprintOf = (pem: string) => createHash('sha256').update(createPublicKey(pem).export({ type: 'spki', format: 'der' })).digest('hex');
/** What a key pair made on a run of today is named. */
const KEY_ID = `approvals-${new Date().toISOString().slice(0, 10)}`;
/** RPA Step Signing and RPA Step Verification as a first run makes them: a key pair, and its public key. */
function expectKeyPair(fake: Fake) {
  const signing = credOf(fake, 'playwrightScriptSigningApi');
  expect(Object.keys(signing.data).sort()).toEqual(['keyId', 'keyType', 'privateKey']);
  expect(signing.data).toMatchObject({ keyType: 'ed25519', keyId: KEY_ID });
  expect(signing.data.privateKey).toMatch(/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----\n$/);
  const verify = credOf(fake, 'rpaStepVerifyApi');
  expect(verify.data).toEqual({ keys: { values: [{ keyId: KEY_ID, publicKey: publicOf(signing.data.privateKey), use: 'instance' }] } });
  return { signing, verify };
}
const count = (text: string, part: string) => text.split(part).length - 1;
/** No secret, in any form the redactor knows, in the output. */
function expectNoSecrets(out: string, extra: string[] = []) {
  for (const s of [API_KEY, LINE, RUNNER_TOKEN, BROWSER_TOKEN, ...extra]) {
    expect(out).not.toContain(s);
    expect(out).not.toContain(encodeURIComponent(s));
  }
}

describe('npx n8n-nodes-rpa setup', () => {
  it("first run: the form opens with n8n's sign-in: no form login is made; the signing key and the workflow, published", async () => {
    const fake = await n8n();
    const { code, out, stdout } = await run(setup(fake.url), ENV);
    expect(code, out).toBe(0);
    expect(credsOf(fake).map((c) => [c.name, c.type])).toEqual([['RPA Step Signing', 'playwrightScriptSigningApi'], ['RPA Step Verification', 'rpaStepVerifyApi']]);
    const { signing, verify } = expectKeyPair(fake);
    const [wf] = formsOf(fake);
    expect(wf.active).toBe(true);
    const node = (name: string) => wf.nodes.find((n) => n.name === name);
    // The template's form as it ships: n8n's sign-in, for people who may run the workflow; no credential.
    expect(node('Import a bot')).toMatchObject({ typeVersion: 2.6, parameters: { authentication: 'n8nUserAuth', requireExecuteAccess: true } });
    expect(node('Import a bot')).not.toHaveProperty('credentials');
    // The private key on Sign steps only; Import steps passes the public keys on, so no workflow that runs a bot holds a key that approves.
    expect(node('Sign steps').credentials).toEqual({ playwrightScriptSigningApi: { id: signing.id, name: 'RPA Step Signing' }, rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' } });
    expect(node('Import steps').credentials).toEqual({ rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' } });
    expect(stdout).toContain(`  Signing key: a key pair made by this run, Key ID ${KEY_ID}, fingerprint ${fingerprintOf(signing.data.privateKey)}. Its private key is in "RPA Step Signing" (id ${signing.id}), on "Sign steps" only; n8n never shows it. Its public key is in "RPA Step Verification" (id ${verify.id}), which the workflows the form hands over check approvals with (Run steps never holds RPA Step Signing). If your instance policy lists trusted keys (signing.trustedKeys), add this one: npx n8n-nodes-rpa keys trust ${fingerprintOf(signing.data.privateKey)} --policy-file <the policy file>\n`);
    expect(stdout).not.toContain('BEGIN PUBLIC KEY');
    expect(node('Sign steps').parameters).toMatchObject({ approverAllowlist: 'ops@example.com', approvalFormPage: 'Review and approve' });
    expect(String(node('Sign steps').parameters.approverFrom)).toContain("'basicAuth' ? 'approvedBy' : 'formSignIn'");
    // A readable address (Options → Form Path), typed by hand on the Windows machine; the webhook id stays.
    expect(node('Import a bot').parameters.options).toEqual({ path: 'rpa-import' });
    expect(node('Import a bot').webhookId).toMatch(/^[0-9a-f-]{36}$/);
    expect(stdout).toContain(`  Address:    ${fake.url}/form/rpa-import\n`);
    expect(stdout).toContain('  Sign-in:    your n8n login. The first time, n8n asks whether the form may use it: choose Allow access.');
    expect(stdout).not.toMatch(/User name:|Password:/);
    expect(stdout).toMatch(/Next: open the address below.*Upload a bot file .*Then review the steps and approve them\.\n  Address: +/);
    expect(stdout).toContain('Only the n8n users on "Sign steps" → Approver Allowlist may approve: add others there in n8n.');
    // n8n's own labels: Settings → n8n API → Create API key, and Revoke on the key's ⋯ menu.
    expect(stdout).not.toMatch(/Create an API key|Delete it/);
    // The form answered as a sign-in form (a redirect to n8n's authorize page): no note.
    expect(out).not.toMatch(/Note:|WARNING/);
    // The last line: what the API key can do, and what to do with it.
    expect(stdout.trimEnd().split('\n').at(-1)).toBe(`  Address:    ${fake.url}/form/rpa-import`);
    expect(stdout).toContain('The API key you gave can do everything its owner can in n8n, within its scopes, and it never expires. Revoke it when the setup is done: in n8n, Settings → n8n API, the key\'s ⋯ menu → Revoke. Make the next one with an expiry.');
    expectNoSecrets(out, keyParts(signing.data.privateKey));
  });

  it("the approver: the API key owner's address when n8n tells it, else --approver or the question; a key with an expiry says when", async () => {
    const fake = await n8n();
    const own = await run(['setup', '--verbose', '--url', fake.url], { N8N_API_KEY: EXPIRING_KEY });
    expect(own.code, own.out).toBe(0);
    expect(own.stdout).toContain("approver owner@example.com: the API key's owner (another with --approver)");
    expect(formsOf(fake)[0].nodes.find((n) => n.name === 'Sign steps').parameters.approverAllowlist).toBe('owner@example.com');
    expect(own.stdout).toContain('The API key you gave can do everything its owner can in n8n, within its scopes, until 2026-12-01 00:00 UTC. Revoke it when the setup is done: in n8n, Settings → n8n API, the key\'s ⋯ menu → Revoke.');
    // A key whose owner n8n does not tell (no user id in it, or no right to read users): asked, or --approver.
    for (const [fakeOptions, key] of [[{}, PLAIN_KEY], [{ users: false }, API_KEY]] as const) {
      const other = await n8n(fakeOptions);
      const r = await run(['setup', '--verbose', '--url', other.url], { N8N_API_KEY: key });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(/Give your email address with --approver/);
      expect(other.posts()).toEqual([]);
    }
    const plain = await n8n();
    const p = await run(setup(plain.url), { N8N_API_KEY: PLAIN_KEY });
    expect(p.code, p.out).toBe(0);
    expect(p.stdout).toContain('The API key you gave can do everything its owner can in n8n, within its scopes. Revoke it when the setup is done: in n8n, Settings → n8n API, the key\'s ⋯ menu → Revoke. Make the next one with an expiry.');
    expectNoSecrets(own.out + p.out, [EXPIRING_KEY]);
  });

  it('--form-login: only n8n or basic; --new-form-password only with basic; nothing sent', async () => {
    const fake = await n8n();
    for (const [args, message] of [
      [['--form-login', 'none'], /--form-login must be n8n .* or basic/],
      [['--new-form-password'], /--new-form-password applies only with --form-login basic: with n8n's sign-in the form has no password\./],
      [['--form-login', 'n8n', '--new-form-password'], /--new-form-password applies only with --form-login basic/],
    ] as const) {
      const r = await run(setup(fake.url, ...args), ENV);
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(message);
    }
    expect(fake.state.requests).toEqual([]);
  });

  it("a workflow whose form signs in another way is not used: a fresh one is made, and the old one named", async () => {
    const fake = await n8n();
    expect((await run(basicSetup(fake.url), ENV)).code).toBe(0);
    const [old] = formsOf(fake);
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.stdout).toContain(`not used workflow "RPA: Import and approve a bot" (id ${old.id}): its form uses Basic Auth, and this run sets up n8n's sign-in. This run makes a fresh one: unpublish the old one in n8n when you no longer use it.`);
    expect(formsOf(fake)).toHaveLength(2);
    const fresh = formsOf(fake)[1];
    expect(fresh.name).toMatch(/^RPA: Import and approve a bot \(\d{4}-\d{2}-\d{2}\)$/);
    expect(fresh.nodes.find((n) => n.name === 'Import a bot')).not.toHaveProperty('credentials');
    expect(old.nodes.find((n) => n.name === 'Import a bot').credentials.httpBasicAuth.id, 'the old one is left as it is').toBe(credOf(fake, 'httpBasicAuth').id);
    // And back: --form-login basic does not take the n8n sign-in one.
    const back = await run(basicSetup(fake.url), ENV);
    expect(back.code, back.out).toBe(0);
    expect(back.stdout).toMatch(/reused +workflow "RPA: Import and approve a bot" \(id /);
  });

  it('first run with --form-login basic: creates the form login, the signing key and the workflow with both set, publishes it, prints the password once', async () => {
    const fake = await n8n();
    const { code, out, stdout } = await run(basicSetup(fake.url), ENV);
    expect(code, out).toBe(0);

    const [form] = credsOf(fake);
    expect(credsOf(fake).map((c) => [c.name, c.type])).toEqual([['RPA import form', 'httpBasicAuth'], ['RPA Step Signing', 'playwrightScriptSigningApi'], ['RPA Step Verification', 'rpaStepVerifyApi']]);
    expect(form.data.user).toBe('rpa');
    expect(form.data.password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const { signing, verify } = expectKeyPair(fake);

    const [wf] = formsOf(fake);
    expect(wf.name).toBe('RPA: Import and approve a bot');
    expect(wf.active).toBe(true);
    expect(Object.keys(JSON.parse(firstPost(fake).body)).sort())
      .toEqual(['connections', 'name', 'nodes', 'settings']);
    const node = (name: string) => wf.nodes.find((n) => n.name === name);
    expect(node('Import a bot').credentials).toEqual({ httpBasicAuth: { id: form.id, name: 'RPA import form' } });
    // Basic Auth on the form, so Sign steps takes Approved By (the allowlist's one address), as before.
    expect(node('Import a bot').parameters.authentication).toBe('basicAuth');
    expect(node('Import a bot').parameters).not.toHaveProperty('requireExecuteAccess');
    expect(node('Sign steps').credentials).toEqual({ playwrightScriptSigningApi: { id: signing.id, name: 'RPA Step Signing' }, rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' } });
    expect(node('Sign steps').parameters.approverAllowlist).toBe('ops@example.com');
    // Import steps carries RPA Step Verification only to pass it on to the workflow file the form hands over (it never
    // reads it); never the signing key.
    expect(node('Import steps').credentials).toEqual({ rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' } });
    for (const n of wf.nodes.filter((x) => /\.(formTrigger|form)$/.test(x.type))) expect(n.webhookId, n.name).toMatch(/^[0-9a-f-]{36}$/);

    expect(stdout).toContain(`${fake.url}/form/rpa-import`);
    expect(stdout).toMatch(/User name: +rpa/);
    expect(count(out, form.data.password)).toBe(1);
    expect(stdout).toMatch(new RegExp(`Password: +${form.data.password} +\\(shown once: keep it in your password manager\\)`));
    for (const part of keyParts(signing.data.privateKey)) expect(out).not.toContain(part);
    expect(stdout).toContain(`  Signing key: a key pair made by this run, Key ID ${KEY_ID}, fingerprint ${fingerprintOf(signing.data.privateKey)}.`);
    expect(stdout).toMatch(/Next: open the address below \(with the host and port you open n8n with, if they differ\) and sign in with the user name and password above\. Upload a bot file/);
    for (const name of ['RPA import form', 'RPA Step Signing', 'RPA Step Verification', 'RPA: Import and approve a bot']) expect(stdout).toMatch(new RegExp(`created .*${name}`));
    expect(out).not.toMatch(/Note:|WARNING/);
    expectNoSecrets(out);
  });

  it('second run with --form-login basic: creates nothing, says what it reused, cannot show the old password and offers --new-form-password', async () => {
    const fake = await n8n();
    expect((await run(basicSetup(fake.url), ENV)).code).toBe(0);
    const before = fake.posts().length;
    const [form, signing] = credsOf(fake);
    const oldPassword = form.data.password as string;
    const verifyData = structuredClone(credOf(fake, 'rpaStepVerifyApi').data);

    const again = await run(['setup', '--verbose', '--url', fake.url, '--form-login', 'basic'], ENV); // no --approver: the workflow exists
    expect(again.code, again.out).toBe(0);
    expect(fake.posts().length, 'nothing created or changed').toBe(before);
    expect(credsOf(fake)).toHaveLength(3);
    expect(formsOf(fake)).toHaveLength(1);
    for (const name of ['RPA import form', 'RPA Step Signing', 'RPA Step Verification', 'RPA: Import and approve a bot']) expect(again.stdout).toMatch(new RegExp(`reused .*${name}`));
    expect(credOf(fake, 'rpaStepVerifyApi').data, 'its public keys stay').toEqual(verifyData);
    expect(again.stdout).toContain('/form/');
    expect(again.stdout).toMatch(/made earlier.*--new-form-password/);
    expectNoSecrets(again.out, [form.data.password, ...keyParts(signing.data.privateKey)]);

    const fresh = await run(['setup', '--verbose', '--url', fake.url, '--form-login', 'basic', '--new-form-password'], ENV);
    expect(fresh.code, fresh.out).toBe(0);
    const patched = credsOf(fake)[0].data;
    expect(patched.user).toBe('rpa');
    expect(patched.password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(patched.password).not.toBe(oldPassword);
    expect(count(fresh.out, patched.password)).toBe(1);
    expect(signingKeyOf(fake), 'the signing key stays').toBe(signing.data.privateKey);
    expect(formsOf(fake)).toHaveLength(1);
  });

  it('--show-signing-key prints the public key of the key pair the run makes; no private key is ever printed', async () => {
    const fake = await n8n();
    const first = await run(setup(fake.url, '--show-signing-key'), ENV);
    expect(first.code, first.out).toBe(0);
    const key = signingKeyOf(fake);
    const pub = publicOf(key).trim().split('\n');
    expect(first.stdout).toContain(pub.map((l) => `    ${l}`).join('\n'));
    for (const part of keyParts(key)) expect(first.out).not.toContain(part);
  });

  it('never rewrites an existing signing key on its own: not with --show-signing-key, not without the import workflow', async () => {
    const KEY = 'k'.repeat(40);
    const fake = await n8n({ credentials: [{ id: 'c7', name: 'RPA Step Signing', type: 'playwrightScriptSigningApi', data: { secretKey: KEY } }] });
    for (const extra of [[], ['--show-signing-key']]) {
      const r = await run(setup(fake.url, ...extra), ENV);
      expect(r.code, r.out).toBe(0);
      expect(credsOf(fake).find((c) => c.id === 'c7')!.data.secretKey).toBe(KEY);
      expect(fake.state.requests.some((q) => q.method === 'PATCH')).toBe(false);
      expect(r.stdout).toMatch(/reused .*RPA Step Signing.*its key stays as it is/);
      // Bots may be approved with it by now: no advice to replace it, only what a new key does.
      expect(r.stdout).toContain('  Signing key: in "RPA Step Signing" (id c7), made earlier and kept in n8n, which does not show it again. A new key (--replace-signing-key) stops every bot signed with this one, unless RPA Step Verification still checks it, until it is approved again.');
      expect(r.stdout).not.toMatch(/To keep a copy|before you approve a bot/);
      // No public key to give: no RPA Step Verification is made, and the run says how to make one.
      expect(credsOf(fake).some((c) => c.type === 'rpaStepVerifyApi')).toBe(false);
      expect(r.stdout).toContain('  No RPA Step Verification: this run makes one only beside a key pair it makes, as n8n never gives a key back.');
    }
    expect(formsOf(fake)).toHaveLength(1);
    // Import steps passes nothing on that can approve.
    expect(formsOf(fake)[0].nodes.find((n) => n.name === 'Import steps').credentials ?? {}).not.toHaveProperty('playwrightScriptSigningApi');
  });

  it('--replace-signing-key: refused without a terminal, stops without the typed word, replaces and shows the key once with it', async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const key = signingKeyOf(fake);
    const patches = () => fake.state.requests.filter((r) => r.method === 'PATCH').length;

    const piped = await run(['setup', '--verbose', '--url', fake.url, '--replace-signing-key'], ENV);
    expect(piped.code).toBe(2);
    expect(piped.out).toMatch(/needs you at a terminal.*script_untrusted.*security\.md#if-the-signing-key-is-lost-or-changed.*Run it by hand/s);

    const no = await runAtTerminal(['setup', '--verbose', '--url', fake.url, '--replace-signing-key'], ENV, [[/Type REPLACE/, 'yes']]);
    expect(no.code, no.out).toBe(1);
    expect(no.out).toMatch(/script_untrusted/);
    expect(no.out).toMatch(/Nothing was changed/);
    expect(patches()).toBe(0);
    expect(signingKeyOf(fake)).toBe(key);

    const verifyBefore = structuredClone(credOf(fake, 'rpaStepVerifyApi').data);
    const yes = await runAtTerminal(['setup', '--verbose', '--url', fake.url, '--replace-signing-key'], ENV, [[/Type REPLACE/, 'REPLACE']]);
    expect(yes.code, yes.out).toBe(0);
    const replaced = signingKeyOf(fake);
    expect(credOf(fake, 'playwrightScriptSigningApi').data).toMatchObject({ keyType: 'ed25519', keyId: KEY_ID });
    expect(replaced).not.toBe(key);
    expect(patches()).toBe(1);
    for (const part of [...keyParts(key), ...keyParts(replaced)]) expect(yes.out).not.toContain(part);
    expectNoSecrets(yes.out);
    // RPA Step Verification is never changed (its old keys keep the old approvals running): the run says to add the new
    // public key there, and prints it.
    expect(credOf(fake, 'rpaStepVerifyApi').data).toEqual(verifyBefore);
    expect(yes.out).toContain(`  Public key: add it to "RPA Step Verification" (id ${credOf(fake, 'rpaStepVerifyApi').id}) → Public Keys in n8n (Key ID ${KEY_ID}, Use This Instance)`);
    expect(yes.out).toContain(publicOf(replaced).trim().split('\n').map((l) => `    ${l}`).join('\n'));

    const both = await runAtTerminal(['setup', '--verbose', '--url', fake.url, '--replace-signing-key', '--show-signing-key'], ENV, [[/Type REPLACE/, 'REPLACE']]);
    expect(both.code, both.out).toBe(0);
    const third = signingKeyOf(fake);
    expect(third).not.toBe(replaced);
    for (const part of [...keyParts(replaced), ...keyParts(third)]) expect(both.out).not.toContain(part);
    expect(count(both.out, publicOf(third).trim().split('\n')[1])).toBe(1);
    // A run that does not make a key shows no key, with or without --show-signing-key.
    for (const extra of [[], ['--show-signing-key']]) {
      const plain = await run(['setup', '--verbose', '--url', fake.url, ...extra], ENV);
      expect(plain.code, plain.out).toBe(0);
      expect(plain.out).not.toMatch(/BEGIN (PUBLIC|PRIVATE) KEY/);
    }
  });

  it('a missing node: says how to install it and stops before creating anything', async () => {
    const fake = await n8n({ knowsNode: false });
    const { code, out } = await run(setup(fake.url), ENV);
    expect(code).toBe(1);
    expect(out).toMatch(/RPA node is not installed.*n8n-nodes-rpa.*operator\.md#install-the-node.*restart n8n/);
    expect(fake.posts()).toEqual([]);
    expectNoSecrets(out);
  });

  it('a wrong key: says n8n refused it and where to make one, sends nothing else', async () => {
    const fake = await n8n();
    const { code, out } = await run(setup(fake.url), { N8N_API_KEY: 'wrong-key-0123456789-0123456789' });
    expect(code).toBe(1);
    expect(out).toMatch(/refused the API key.*Make an API key in n8n: Settings → n8n API → Create API key \(as the owner or an admin\), with Scopes All and the shortest expiry, and revoke it when the setup is done\./);
    expect(fake.state.requests).toHaveLength(1);
    expect(out).not.toContain('wrong-key-0123456789-0123456789');
  });

  it('no key, no terminal: says where to make one; a secret as a flag is refused without echoing it', async () => {
    const fake = await n8n();
    const none = await run(setup(fake.url));
    expect(none.code).toBe(2);
    expect(none.out).toMatch(/N8N_API_KEY.*Settings → n8n API/);
    const flag = await run([...setup(fake.url), '--api-key', API_KEY], ENV);
    expect(flag.code).toBe(2);
    expect(flag.out).toMatch(/--api-key takes no value: the key goes in N8N_API_KEY or the prompt, never in flags/);
    expectNoSecrets(flag.out);
    expect(fake.state.requests).toEqual([]);
  });

  it('an option it cannot use: one line that says what is wrong, then where help is, never the whole help or a value', async () => {
    const fake = await n8n();
    const cases: [string[], string][] = [
      [['--api-key=abc-not-a-key-0123456789'], '--api-key takes no value.'],
      [['--url'], '--url needs a value.'],
      [['--nope'], 'Unknown option --nope.'],
    ];
    for (const [args, what] of cases) {
      const r = await run(['setup', ...args], ENV);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.out.trim()).toBe(`${what} Secrets go in the environment or the prompts, never in flags. Add --help to see every option.`);
      expect(r.out).not.toContain('Usage:');
      expect(r.out).not.toContain('abc-not-a-key');
    }
    const word = await run(['setup', 'again'], ENV);
    expect(word.code).toBe(2);
    expect(word.out.trim()).toBe('Unknown command. Add --help to see every option.');
    expect(fake.state.requests).toEqual([]);
  });

  it('an http address that is not this machine: refused unless --allow-http, before anything is sent', async () => {
    const remote = await run(setup('http://n8n.example.invalid:5678'), ENV);
    expect(remote.code).toBe(2);
    expect(remote.out).toMatch(/http:\/\/ to another machine: the API key would cross the network unencrypted.*--allow-http/);
    expectNoSecrets(remote.out);
    // With --allow-http it goes on (and fails to reach this name, which never resolves), with a warning.
    const allowed = await run(setup('http://n8n.example.invalid:5678', '--allow-http'), ENV);
    expect(allowed.code).toBe(1);
    expect(allowed.out).toMatch(/WARNING: --allow-http/);
    expect(allowed.out).toMatch(/n8n does not answer at http:\/\/n8n\.example\.invalid:5678/);
    expectNoSecrets(allowed.out);
    const fake = await n8n();
    for (const url of [fake.url, fake.url.replace('127.0.0.1', 'localhost')]) {
      const local = await run(['setup', '--verbose', '--url', url, '--approver', 'ops@example.com'], ENV);
      expect(local.code, local.out).toBe(0);
      expect(local.out).not.toMatch(/unencrypted/);
    }
  });

  it('a Connection Line that does not parse: the node\'s own message, nothing sent, the line never printed', async () => {
    const fake = await n8n();
    const cases: [string, RegExp][] = [
      [LINE.replace(FINGERPRINT, 'zz'), /fingerprint .*not 64 hex digits/],
      [LINE.replace('rpa-runner://', 'rpa-browser://').replace('/rpa/v1#', '/#'), /browser's line/],
      ['token=abc', /must be the whole line that starts with rpa-runner:\/\//],
    ];
    for (const [line, message] of cases) {
      const { code, out } = await run(setup(fake.url), { ...ENV, RPA_CONNECTION_LINE: line });
      expect(code, out).toBe(2);
      expect(out).toMatch(message);
      expect(out).toMatch(/Nothing was sent to n8n/);
      expect(out).not.toContain(line);
      expectNoSecrets(out);
    }
    expect(fake.state.requests).toEqual([]);
  });

  it("the form's address: n8n's own from its environment where the command runs with n8n, else as reached, with one line more", async () => {
    const formOf = (fake: Fake) => formsOf(fake).at(-1)!.nodes.find((n) => n.name === 'Import a bot').parameters.options.path as string;
    const probes = (fake: Fake) => fake.state.requests.filter((r) => r.path.startsWith('/form/')).length;
    // Inside n8n's container: WEBHOOK_URL is n8n's address for its forms. The form is still checked where n8n was reached.
    const inside = await n8n();
    const r = await run(setup(inside.url), { ...ENV, WEBHOOK_URL: 'https://n8n.example.com/', N8N_EDITOR_BASE_URL: 'https://editor.example.com/' });
    expect(r.code, r.out).toBe(0);
    expect(r.stdout).toContain(`  Address:    https://n8n.example.com/form/${formOf(inside)}\n`);
    expect(r.stdout).not.toContain(`${inside.url}/form/`);
    expect(r.stdout).not.toContain('with the host and port you open n8n with');
    expect(probes(inside)).toBeGreaterThan(0);
    // Two addresses, each said once with what it is for: the one the command talks to, and the one to open.
    expect(r.stdout.split('\n')[0]).toBe('This run uses an n8n API key: N8N_API_KEY is set.');
    expect(r.stdout.split('\n')[1]).toBe(`Setting up n8n for RPA. This command talks to n8n at ${inside.url}; in your browser, n8n is at https://n8n.example.com/.`);
    expect(r.stdout.split(inside.url)).toHaveLength(2);
    // The same address twice is one address.
    const same = await n8n();
    const s = await run(setup(same.url), { ...ENV, WEBHOOK_URL: `${same.url}/` });
    expect(s.stdout.split('\n')[1]).toBe(`Setting up ${same.url} for RPA`);
    // N8N_WEBHOOK_URL (the compose stack's, n8n 2.45's name) first, then WEBHOOK_URL (its older name), then N8N_EDITOR_BASE_URL.
    for (const [env, want] of [
      [{ N8N_WEBHOOK_URL: 'https://hooks.example.com/', WEBHOOK_URL: 'https://old.example.com/', N8N_EDITOR_BASE_URL: 'https://editor.example.com/' }, 'https://hooks.example.com/'],
      [{ N8N_WEBHOOK_URL: 'not an address', WEBHOOK_URL: 'https://old.example.com/' }, 'https://old.example.com/'],
      [{ N8N_WEBHOOK_URL: 'https://hooks.example.com', N8N_EDITOR_BASE_URL: 'https://editor.example.com/' }, 'https://hooks.example.com/'],
    ] as [Record<string, string>, string][]) {
      const order = await n8n();
      const o = await run(setup(order.url), { ...ENV, ...env });
      expect(o.code, o.out).toBe(0);
      expect(o.stdout).toContain(`  Address:    ${want}form/${formOf(order)}\n`);
    }
    // N8N_EDITOR_BASE_URL when neither is set; an n8n under a path keeps it.
    const editor = await n8n();
    const e = await run(setup(editor.url), { ...ENV, N8N_EDITOR_BASE_URL: 'https://example.com/n8n' });
    expect(e.stdout).toContain(`  Address:    https://example.com/n8n/form/${formOf(editor)}\n`);
    // Nothing usable from the environment: the address as reached, and one line to say what to change.
    for (const env of [{}, { WEBHOOK_URL: 'https://user:made-up@n8n.example.com/' }, { N8N_WEBHOOK_URL: 'https://user:made-up@n8n.example.com/' }, { WEBHOOK_URL: 'ftp://n8n.example.com/' }, { N8N_WEBHOOK_URL: 'not an address' }] as Record<string, string>[]) {
      const fake = await n8n();
      const o = await run(setup(fake.url), { ...ENV, ...env });
      expect(o.code, o.out).toBe(0);
      expect(o.stdout).toContain('Next: open the address below (with the host and port you open n8n with, if they differ).');
      expect(o.stdout.trimEnd().split('\n').at(-1)).toBe(`  Address:    ${fake.url}/form/${formOf(fake)}`);
      expect(o.stdout).not.toContain('n8n.example.com');
    }
  });

  it('the readable address /form/rpa-import only when no other form uses it; otherwise the address with an id, and why', async () => {
    const pathOf = (w: Wf) => w.nodes.find((n) => n.name === 'Import a bot').parameters.options?.path;
    const idOf = (w: Wf) => w.nodes.find((n) => n.name === 'Import a bot').webhookId as string;
    const other: Wf = {
      id: 'w-other', name: 'Contact form', active: false, versionId: 'v0', connections: {}, settings: {},
      nodes: [{ name: 'Form', type: 'n8n-nodes-base.formTrigger', typeVersion: 2.6, webhookId: 'aaaa', parameters: { options: { path: 'RPA-Import' } } }],
    };
    // A form of another workflow at that path, published or not (publishing it would take the address).
    const taken = await n8n({ workflows: [other] });
    const t = await run(setup(taken.url), ENV);
    expect(t.code, t.out).toBe(0);
    const made = formsOf(taken).find((w) => w.name === 'RPA: Import and approve a bot')!;
    expect(pathOf(made)).toBeUndefined();
    expect(t.stdout).toContain('The form keeps an address with an id, not /form/rpa-import: the workflow "Contact form" (id w-other) has a form at /form/rpa-import.\n');
    expect(t.stdout).toContain(`  Address:    ${taken.url}/form/${idOf(made)}\n`);
    // A run that makes a second form (--new-workflow) leaves the first one its address.
    const twice = await n8n();
    expect((await run(setup(twice.url), ENV)).code).toBe(0);
    formsOf(twice)[0].nodes.find((n) => n.name === 'Sign steps').type = 'n8n-nodes-base.noOp';
    const second = await run(setup(twice.url, '--new-workflow'), ENV);
    expect(second.code, second.out).toBe(0);
    expect(formsOf(twice).map(pathOf)).toEqual(['rpa-import', undefined]);
    expect(second.stdout).toContain(`  Address:    ${twice.url}/form/${idOf(formsOf(twice)[1])}\n`);
    // Held by a workflow this API key cannot see: n8n refuses to publish; the form keeps its id, is published, and says why.
    const hidden = await n8n({ hiddenForms: [{ ...other, id: 'w-hidden', active: true, nodes: [{ ...other.nodes[0], parameters: { options: { path: 'rpa-import' } } }] }] });
    const h = await run(setup(hidden.url), ENV);
    expect(h.code, h.out).toBe(0);
    const [w] = formsOf(hidden);
    expect(w.active).toBe(true);
    expect(pathOf(w)).toBeUndefined();
    expect(h.stdout).toContain('The form keeps an address with an id, not /form/rpa-import: n8n says that address is taken (HTTP 409: There is a conflict with one of the webhooks.).\n');
    expect(h.stdout).toContain(`  Address:    ${hidden.url}/form/${idOf(w)}\n`);
    // One refusal, one more try.
    expect(hidden.state.requests.filter((r) => r.path === `/api/v1/workflows/${w.id}/activate`)).toHaveLength(2);
  });

  it('a Connection Line that parses: the RPA Desktop Runner credential holds it, and the output never shows it', async () => {
    const fake = await n8n();
    const { code, out } = await run(setup(fake.url), { ...ENV, RPA_CONNECTION_LINE: LINE });
    expect(code, out).toBe(0);
    const runner = credsOf(fake).find((c) => c.type === 'rpaDesktopRunnerApi');
    expect(runner).toMatchObject({ name: 'RPA Desktop Runner', data: { connectionLine: LINE } });
    expect(out).toMatch(/created .*RPA Desktop Runner/);
    // Import steps passes the runner and RPA Step Verification on to the workflow file, by id and name: nothing to pick there.
    const verify = credOf(fake, 'rpaStepVerifyApi');
    expect(formsOf(fake)[0].nodes.find((n) => n.name === 'Import steps').credentials).toEqual({
      rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' }, rpaDesktopRunnerApi: { id: runner!.id, name: 'RPA Desktop Runner' },
    });
    // n8n tests it with the node's own test, once, after the form is published; the line shows the node's message.
    expect(fake.state.requests.filter((r) => r.path === `/api/v1/credentials/${runner!.id}/test`).map((r) => r.method)).toEqual(['POST']);
    expect(out).toContain(`tested   credential "RPA Desktop Runner" (id ${runner!.id}): ${RUNNER_CONNECTED}`);
    expect(out.indexOf('published workflow')).toBeLessThan(out.indexOf('testing  credential'));
    expect(out).toContain(`The workflow the form gives you already uses the RPA Desktop Runner "RPA Desktop Runner" (id ${runner!.id}).`);
    expectNoSecrets(out);
    // Again without a terminal: never a guess between another machine and a new line for it; nothing changes.
    const again = await run(['setup', '--verbose', '--url', fake.url], { ...ENV, RPA_CONNECTION_LINE: LINE });
    expect(again.code).toBe(0);
    expect(again.out).toContain('The line for win-1.example.internal:8765 was not used: your project has the RPA Desktop Runner "RPA Desktop Runner"');
    expect(credsOf(fake).filter((c) => c.type === 'rpaDesktopRunnerApi')).toHaveLength(1);
  });

  describe('a Connection Line for an RPA Desktop Runner the project has: asked before it is replaced', () => {
    const HAND: Cred = { id: 'c-hand', name: 'RPA Desktop Runner account', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
    const MADE: Cred = { id: 'c-made', name: 'RPA Desktop Runner', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
    const ELSEWHERE: Cred = { id: 'c-else', name: 'RPA Desktop Runner account', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE }, projectId: 'P-other' };
    const QUESTION = /Replace the Connection Line of "RPA Desktop Runner account" with the line for rpa\.example\.com:8765\? \(y\/N\)/;
    const lineOf = (fake: Fake, id: string) => credsOf(fake).find((c) => c.id === id)!.data.connectionLine;
    const tests = (fake: Fake, id: string) => fake.state.requests.filter((r) => r.path === `/api/v1/credentials/${id}/test`).length;

    it('--desktop-runner and a line, at a terminal: yes replaces the line, names only its address and port, and n8n tests it', async () => {
      const fake = await n8n({ credentials: [HAND, ELSEWHERE] });
      const r = await runAtTerminal(setup(fake.url, '--desktop-runner', 'RPA Desktop Runner account'), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, 'y']]);
      expect(r.code, r.out).toBe(0);
      expect(lineOf(fake, 'c-hand')).toBe(NEW_LINE);
      expect(lineOf(fake, 'c-else'), 'another project\'s is never touched').toBe(LINE);
      expect(credsOf(fake).filter((c) => c.type === 'rpaDesktopRunnerApi')).toHaveLength(2);
      expect(r.out).toContain('Replaced the Connection Line of credential "RPA Desktop Runner account" (id c-hand): it now names rpa.example.com:8765');
      expect(r.out).toContain(`tested   credential "RPA Desktop Runner account" (id c-hand): ${RUNNER_CONNECTED}`);
      expect(r.out.indexOf('Replaced the Connection Line')).toBeLessThan(r.out.indexOf('testing  credential'));
      expect(tests(fake, 'c-hand')).toBe(1);
      expect(formsOf(fake)[0].nodes.find((n) => n.name === 'Import steps').credentials.rpaDesktopRunnerApi).toEqual({ id: 'c-hand', name: 'RPA Desktop Runner account' });
      expect(fake.state.requests.filter((x) => x.path.startsWith('/api/v1/credentials/c-else'))).toEqual([]);
      expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN, 'CD'.repeat(32)]);
    });

    it('at a terminal, no (or just Enter) keeps the old line, and n8n still tests the credential', async () => {
      for (const answer of ['n', '']) {
        const fake = await n8n({ credentials: [HAND] });
        const r = await runAtTerminal(setup(fake.url, '--desktop-runner', 'RPA Desktop Runner account'), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, answer]]);
        expect(r.code, r.out).toBe(0);
        expect(lineOf(fake, 'c-hand')).toBe(LINE);
        expect(fake.state.requests.filter((x) => x.method === 'PATCH')).toEqual([]);
        expect(r.out).toContain('The Connection Line of credential "RPA Desktop Runner account" (id c-hand) stays as it is.');
        expect(tests(fake, 'c-hand')).toBe(1);
        expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN]);
      }
    });

    it('without a terminal it keeps the old line and says how to replace it', async () => {
      const fake = await n8n({ credentials: [HAND] });
      const r = await run(setup(fake.url, '--desktop-runner', 'RPA Desktop Runner account'), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE });
      expect(r.code, r.out).toBe(0);
      expect(lineOf(fake, 'c-hand')).toBe(LINE);
      expect(fake.state.requests.filter((x) => x.method === 'PATCH')).toEqual([]);
      expect(r.out).not.toMatch(/Replace the Connection Line/);
      expect(r.out).toContain('reused   credential "RPA Desktop Runner account" (id c-hand)');
      expect(r.out).toContain("The Connection Line of credential \"RPA Desktop Runner account\" (id c-hand) stays as it is: this run replaces one only when you say so at a terminal. To use the line for rpa.example.com:8765, run this again in a terminal, or paste the line into the credential's Connection Line in n8n.");
      expect(tests(fake, 'c-hand')).toBe(1);
      expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN]);
    });

    it('without --desktop-runner, for the "RPA Desktop Runner" an earlier line made: another machine or a new line for it; s is the new line', async () => {
      const fake = await n8n({ credentials: [MADE] });
      const r = await runAtTerminal(setup(fake.url), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE }, [[/Is the line for rpa\.example\.com:8765 another Windows machine \(a\), or a new line for "RPA Desktop Runner" \(s\)\?/, 's']]);
      expect(r.code, r.out).toBe(0);
      expect(lineOf(fake, 'c-made')).toBe(NEW_LINE);
      expect(credsOf(fake).filter((c) => c.type === 'rpaDesktopRunnerApi')).toHaveLength(1);
      expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN]);
    });

    it('--desktop-runner naming one only another project has stops before anything is made, and a line does not change that', async () => {
      const fake = await n8n({ credentials: [ELSEWHERE] });
      const r = await run(setup(fake.url, '--desktop-runner', 'RPA Desktop Runner account'), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE });
      expect(r.code).toBe(2);
      expect(r.out).toContain('No RPA Desktop Runner named "RPA Desktop Runner account" in your project.');
      expect(lineOf(fake, 'c-else')).toBe(LINE);
      expect(fake.state.requests.filter((x) => x.method === 'PATCH')).toEqual([]);
      expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN]);
    });
  });

  describe('no Connection Line: the RPA Desktop Runner the project has', () => {
    const HAND: Cred = { id: 'c-hand', name: 'RPA Desktop Runner account', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
    const SECOND: Cred = { id: 'c-second', name: 'Night shift', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
    const ELSEWHERE: Cred = { id: 'c-else', name: 'RPA Desktop Runner', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE }, projectId: 'P-other' };
    const NAMED = ['--desktop-runner', 'RPA Desktop Runner account'];
    const onImport = (fake: Fake) => formsOf(fake).find((w) => w.projectId === HOME)!.nodes.find((n) => n.name === 'Import steps').credentials;
    /** Only listed: never read one by one, never changed. */
    const neverRead = (fake: Fake) => {
      expect(fake.state.requests.filter((r) => /^\/api\/v1\/credentials\/c-/.test(r.path) && !r.path.endsWith('/test'))).toEqual([]);
    };

    it('exactly one, whatever its name: picked on Import steps by id and name, said; tested only when named', async () => {
      // Another user's runner is not this project's: it does not count, and it is never picked.
      const fake = await n8n({ credentials: [HAND, ELSEWHERE] });
      const { code, out, stdout } = await run(setup(fake.url), ENV);
      expect(code, out).toBe(0);
      expect(onImport(fake).rpaDesktopRunnerApi).toEqual({ id: 'c-hand', name: 'RPA Desktop Runner account' });
      expect(out).toContain('picked   credential "RPA Desktop Runner account" (id c-hand): the only RPA Desktop Runner in your project. Not tested: this run tests a Windows machine only when you give its Connection Line or name it with --desktop-runner');
      expect(out).toContain('The workflow the form gives you already uses the RPA Desktop Runner "RPA Desktop Runner account" (id c-hand).');
      // No line and no --desktop-runner: no test, and the closing lines say nothing about a Windows machine.
      expect(fake.state.requests.some((r) => r.path.endsWith('/test'))).toBe(false);
      expect(out).not.toMatch(/Windows machine is|not connected/);
      expect(stdout.trimEnd().split('\n').at(-1)).toMatch(/^  Address: /);
      // Named: tested, and the last line says that it is connected.
      const named = await run(setup(fake.url, '--desktop-runner', 'RPA Desktop Runner account'), ENV);
      expect(named.out).toContain(`tested   credential "RPA Desktop Runner account" (id c-hand): ${RUNNER_CONNECTED}`);
      expect(named.stdout).toContain(`The Windows machine is connected. The test said: ${RUNNER_CONNECTED}.`);
      // W6-2: the form hands over another runner than the one tested: both are named, and the closing line names the
      // one tested, not the one the workflow uses.
      const hand = credsOf(fake).find((c) => c.id === 'c-hand')!;
      fake.state.credentials.push({ ...hand, id: 'c-night', name: 'Night shift' });
      const other = await run(setup(fake.url, '--desktop-runner', 'Night shift'), ENV);
      expect(other.code, other.out).toBe(0);
      expect(onImport(fake).rpaDesktopRunnerApi).toEqual({ id: 'c-hand', name: 'RPA Desktop Runner account' });
      expect(other.out).toContain('The workflow the form gives you uses the RPA Desktop Runner "RPA Desktop Runner account" (id c-hand), not "Night shift" (id c-night), which this run tested: to hand that one over, pick it on "Import steps" in n8n.');
      expect(other.out).not.toContain('already uses');
      expect(other.stdout).toContain(`The Windows machine of "Night shift" (id c-night) is connected. The test said: ${RUNNER_CONNECTED}.`);
      expect(out).not.toContain('c-else');
      expect(credsOf(fake).filter((c) => c.type === 'rpaDesktopRunnerApi')).toHaveLength(3);
      neverRead(fake);
      expectNoSecrets(out);
    });

    it('none: nothing picked, no test, and it says how to give the line', async () => {
      const fake = await n8n({ credentials: [ELSEWHERE] });
      const { code, out } = await run(setup(fake.url), ENV);
      expect(code, out).toBe(0);
      expect(onImport(fake).rpaDesktopRunnerApi).toBeUndefined();
      expect(fake.state.requests.some((r) => r.path.endsWith('/test'))).toBe(false);
      expect(out).toContain("No Windows machine is connected. To connect one, run this again with --windows.");
      // A browser user is not told: a browser bot's workflow has no runner slot.
      const browser = await n8n();
      const b = await run(setup(browser.url, '--browser-url', 'ws://browser:3000/'), { ...ENV, RPA_BROWSER_TOKEN: BROWSER_TOKEN });
      expect(b.code, b.out).toBe(0);
      expect(b.out).not.toMatch(/RPA Desktop Runner/);
    });

    it('several: none without --desktop-runner, each listed; the one it names with it; a name it does not have stops before anything is made', async () => {
      const fake = await n8n({ credentials: [HAND, SECOND] });
      const none = await run(setup(fake.url), ENV);
      expect(none.code, none.out).toBe(0);
      expect(onImport(fake).rpaDesktopRunnerApi).toBeUndefined();
      expect(none.out).toContain('not picked: your project has 2 RPA Desktop Runners, "Night shift" (id c-second), "RPA Desktop Runner account" (id c-hand), and this run picks one only by --desktop-runner <name>. Pick one on "Import steps" in n8n, so the workflow the form hands over uses it.');
      expect(none.out).toContain('Your project has 2 RPA Desktop Runners, so none is set on "Import steps": run this again with --desktop-runner "<its name>" to set one.');
      expect(fake.state.requests.some((r) => r.path.endsWith('/test'))).toBe(false);

      const named = await n8n({ credentials: [HAND, SECOND] });
      const r = await run(setup(named.url, '--desktop-runner', 'Night shift'), ENV);
      expect(r.code, r.out).toBe(0);
      expect(onImport(named).rpaDesktopRunnerApi).toEqual({ id: 'c-second', name: 'Night shift' });
      expect(r.out).toContain('picked   credential "Night shift" (id c-second): the RPA Desktop Runner --desktop-runner names');
      expect(r.out).toContain(`tested   credential "Night shift" (id c-second): ${RUNNER_CONNECTED}`);
      neverRead(named);

      const wrong = await n8n({ credentials: [HAND, SECOND, ELSEWHERE] });
      const w = await run(setup(wrong.url, '--desktop-runner', 'RPA Desktop Runner'), ENV);
      expect(w.code).toBe(2);
      expect(w.out).toContain('No RPA Desktop Runner named "RPA Desktop Runner" in your project. Your project\'s RPA Desktop Runners: "Night shift" (id c-second), "RPA Desktop Runner account" (id c-hand).');
      // The workflow made to learn the project is removed again; no credential is made.
      expect(formsOf(wrong)).toEqual([]);
      expect(credsOf(wrong).map((c) => c.id)).toEqual(['c-hand', 'c-second', 'c-else']);
    });

    it('--desktop-runner: a name that is not one is refused before anything is sent', async () => {
      const fake = await n8n({ credentials: [HAND] });
      for (const name of ['', 'RPA Step Signing', 'two\nlines']) expect((await run(setup(fake.url, '--desktop-runner', name), ENV)).code, name).toBe(2);
      expect(fake.state.requests).toEqual([]);
      // At a terminal it does not ask for a line: the flag picks one.
      const t = await runAtTerminal(setup(fake.url, '--desktop-runner', 'RPA Desktop Runner account'), ENV, []);
      expect(t.code, t.out).toBe(0);
      expect(t.out).not.toMatch(/Connect a Windows machine now/);
      expect((await run(['setup', '--help'])).out).toContain('--desktop-runner <name>');
    });

    it('the test: a failed one is said with the node\'s message, without the token, and the run still ends well; a key that may not test says how', async () => {
      const failing = await n8n({ credentials: [HAND], test: 'error' });
      const f = await run(setup(failing.url, ...NAMED), ENV);
      expect(f.code, f.out).toBe(0);
      expect(f.out).toContain(`tested   credential "RPA Desktop Runner account" (id c-hand), and it failed: ${RUNNER_UNREACHABLE}`);
      // The closing lines do not read as if all went well: the form is ready, the machine is not connected, why, and
      // what to do (the message's own instruction), after the API key's line.
      expect(f.stdout).toContain(`${[
        'The Windows machine is not connected yet.',
        '  Reason:     Could not connect to the desktop runner at wss://win-1.example.internal:8765/rpa/v1 (no answer within 60 s).',
        '  What to do: Is it running, and is the port open?',
        '              Then run this command again, with the new line if you printed one.',
      ].join('\n')}\n`);
      // Before what to do next and the address, which stay last.
      expect(f.stdout.indexOf('not connected yet')).toBeLessThan(f.stdout.indexOf('Next:'));
      expectNoSecrets(f.out);
      // The node's longest message ends in the command to run on the Windows machine: it is printed whole, and its
      // instruction is what to do at the end.
      const long = runnerNoTcpAnswer('wss://10.0.0.5:8765/rpa/v1', 10, '10.0.0.5');
      expect(long.length).toBeGreaterThan(300);
      const l = await run(setup((await n8n({ credentials: [HAND], test: 'error', testMessage: long })).url, ...NAMED), ENV);
      expect(l.code, l.out).toBe(0);
      expect(l.out).toContain(`and it failed: ${long}`);
      expect(l.stdout).toContain('\n  Reason:     Could not connect to the desktop runner at wss://10.0.0.5:8765/rpa/v1 (no answer within 10 s).\n');
      expect(l.stdout).toContain(`\n  What to do: ${long.slice(long.indexOf('Check, in this order'))}\n`);
      // A message with no instruction: what to do is to correct the line.
      const odd = await run(setup((await n8n({ credentials: [HAND], test: 'error', testMessage: 'The desktop runner at wss://x.example.com:8765/rpa/v1 presented another certificate. Nothing was sent.' })).url, ...NAMED), ENV);
      expect(odd.stdout).toContain('\n  Reason:     The desktop runner at wss://x.example.com:8765/rpa/v1 presented another certificate.\n  What to do: Correct the Connection Line of "RPA Desktop Runner account".\n');
      const forbidden = await n8n({ credentials: [HAND], test: 'forbidden' });
      const r = await run(setup(forbidden.url, ...NAMED), ENV);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain('not tested credential "RPA Desktop Runner account" (id c-hand) (HTTP 403: Forbidden). To test it, open it in n8n, which tests it as it opens. For this command to test it, the API key needs the scope credential:read.');
      expect(r.stdout).toContain(`${[
        'Whether the Windows machine is connected is not known: it was not tested.',
        '  Reason:     HTTP 403: Forbidden. For this command to test it, the API key needs the scope credential:read.',
        '  What to do: open the credential "RPA Desktop Runner account" in n8n, which tests it as it opens.',
      ].join('\n')}\n`);
      expect(onImport(forbidden).rpaDesktopRunnerApi).toEqual({ id: 'c-hand', name: 'RPA Desktop Runner account' });
      // W6-2, not tested: the form hands over another runner; the line says this run picked (not tested) the named one,
      // and the closing lines name it.
      forbidden.state.credentials.push({ ...forbidden.state.credentials.find((c) => c.id === 'c-hand')!, id: 'c-night', name: 'Night shift' });
      const other = await run(setup(forbidden.url, '--desktop-runner', 'Night shift'), ENV);
      expect(other.code, other.out).toBe(0);
      expect(other.out).toContain('The workflow the form gives you uses the RPA Desktop Runner "RPA Desktop Runner account" (id c-hand), not "Night shift" (id c-night), which this run picked: to hand that one over, pick it on "Import steps" in n8n.');
      expect(other.stdout).toContain('Whether the Windows machine of "Night shift" (id c-night) is connected is not known: it was not tested.');
    });

    it('no answer, at a terminal: it offers once to paste a corrected line, replaces it, says only its address and port, and n8n tests it again', async () => {
      const ASK = /Corrected Connection Line for "RPA Desktop Runner account" \(not shown\), or Enter to finish: /;
      const lineOf = (fake: Fake) => credsOf(fake).find((c) => c.id === 'c-hand')!.data.connectionLine;
      const tests = (fake: Fake) => fake.state.requests.filter((r) => r.path === '/api/v1/credentials/c-hand/test').length;
      const fake = await n8n({ credentials: [HAND], test: 'error', testOkWhen: 'rpa.example.com' });
      const r = await runAtTerminal(setup(fake.url, ...NAMED), ENV, [[ASK, NEW_LINE]]);
      expect(r.code, r.out).toBe(0);
      expect(lineOf(fake)).toBe(NEW_LINE);
      expect(r.out).toContain('The Windows machine is not connected: Could not connect to the desktop runner at wss://win-1.example.internal:8765/rpa/v1 (no answer within 60 s).\nIf the line is wrong, print it again on the Windows machine (with -Address when n8n reaches it by another name) and paste it now.');
      expect(r.out).toContain('Replaced the Connection Line of credential "RPA Desktop Runner account" (id c-hand): it now names rpa.example.com:8765');
      expect(tests(fake)).toBe(2);
      expect(r.out).toContain(`The Windows machine is connected. The test said: ${RUNNER_CONNECTED}.`);
      expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN, 'CD'.repeat(32)]);

      // Enter: nothing changes, and the closing lines are today's.
      const enter = await n8n({ credentials: [HAND], test: 'error' });
      const e = await runAtTerminal(setup(enter.url, ...NAMED), ENV, [[ASK, '']]);
      expect(e.code, e.out).toBe(0);
      expect(lineOf(enter)).toBe(LINE);
      expect(enter.state.requests.filter((q) => q.method === 'PATCH')).toEqual([]);
      expect(tests(enter)).toBe(1);
      expect(e.out).toContain('The Windows machine is not connected yet.');
      // A line that does not parse: the node's message, nothing changed, nothing more asked.
      const bad = await n8n({ credentials: [HAND], test: 'error' });
      const b = await runAtTerminal(setup(bad.url, ...NAMED), ENV, [[ASK, 'rpa-runner://half-a-line']]);
      expect(b.code, b.out).toBe(0);
      expect(lineOf(bad)).toBe(LINE);
      expect(b.out).toMatch(/ {9}not used: .* The Connection Line of credential "RPA Desktop Runner account" \(id c-hand\) stays as it is\./);
      expect(b.out).not.toContain('half-a-line');
      expect(tests(bad)).toBe(1);
      // Still no answer after the new line: asked once only, and the closing lines say so.
      const still = await n8n({ credentials: [HAND], test: 'error' });
      const st = await runAtTerminal(setup(still.url, ...NAMED), ENV, [[ASK, NEW_LINE]]);
      expect(st.code, st.out).toBe(0);
      expect(tests(still)).toBe(2);
      expect(st.out.match(/Corrected Connection Line/g)).toHaveLength(1);
      expect(st.out).toContain('The Windows machine is not connected yet.');
      expectNoSecrets(e.out + b.out + st.out, [NEW_LINE, NEW_TOKEN]);
    });

    it('any failed test at a terminal offers the corrected line, a refused token too; without a terminal it does not ask', async () => {
      const other = await n8n({ credentials: [HAND], test: 'error', testMessage: 'The desktop runner at wss://x.example.com:8765/rpa/v1 refused the token. Check the Token in the RPA Desktop Runner credential.' });
      const o = await runAtTerminal(setup(other.url, ...NAMED), ENV, [[/Corrected Connection Line/, '']]);
      expect(o.code, o.out).toBe(0);
      expect(o.out).toContain('The Windows machine is not connected: The desktop runner at wss://x.example.com:8765/rpa/v1 refused the token.');
      const plain = await n8n({ credentials: [HAND], test: 'error' });
      const p = await run(setup(plain.url, ...NAMED), ENV);
      expect(p.code, p.out).toBe(0);
      expect(p.out).not.toContain('Corrected Connection Line');
      expect(plain.state.requests.filter((q) => q.method === 'PATCH')).toEqual([]);
    });


    it('in a shared project: picked only with the set, after the question or --reuse-project-credentials', async () => {
      const TEAM_RUNNER: Cred = { ...HAND, id: 'c-team-runner', projectId: 'P-team' };
      const OTHER_WORK: Wf = { id: 'w-team-other', name: 'Team work', active: false, versionId: 'v', nodes: [], connections: {}, settings: {}, projectId: 'P-team' };
      const teamImport = (fake: Fake) => formsOf(fake).find((w) => w.projectId === 'P-team' && w.id !== 'w-team-other')!.nodes.find((n) => n.name === 'Import steps').credentials;
      const no = await n8n({ credentials: [TEAM_RUNNER], workflows: [OTHER_WORK] });
      const n = await run(setup(no.url, '--project-id', 'P-team'), ENV);
      expect(n.code, n.out).toBe(0);
      expect(n.out).toMatch(/Found in the shared project "Ops" \(id P-team\):\n {2}credential "RPA Desktop Runner account" \(id c-team-runner\)\n/);
      expect(n.out).toContain('not used credential "RPA Desktop Runner account": this run does not use what it found in the shared project');
      expect(teamImport(no).rpaDesktopRunnerApi).toBeUndefined();
      const yes = await n8n({ credentials: [TEAM_RUNNER], workflows: [OTHER_WORK] });
      const y = await run(setup(yes.url, '--project-id', 'P-team', '--reuse-project-credentials'), ENV);
      expect(y.code, y.out).toBe(0);
      expect(teamImport(yes).rpaDesktopRunnerApi).toEqual({ id: 'c-team-runner', name: 'RPA Desktop Runner account' });
    });
  });

  it('--browser-url: the RPA Browser credential with the token from RPA_BROWSER_TOKEN, set on Import steps', async () => {
    const fake = await n8n();
    const { code, out } = await run(setup(fake.url, '--browser-url', 'ws://browser:3000/'), { ...ENV, RPA_BROWSER_TOKEN: BROWSER_TOKEN });
    expect(code, out).toBe(0);
    const browser = credsOf(fake).find((c) => c.type === 'playwrightBrowserApi')!;
    expect(browser).toMatchObject({ name: 'RPA Browser', data: { mode: 'playwright', wsUrl: 'ws://browser:3000/', token: BROWSER_TOKEN, privateNetwork: true } });
    const verify = credOf(fake, 'rpaStepVerifyApi');
    expect(formsOf(fake)[0].nodes.find((n) => n.name === 'Import steps').credentials).toEqual({
      playwrightBrowserApi: { id: browser.id, name: 'RPA Browser' }, rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' },
    });
    expectNoSecrets(out);
    // Again without the token: the project's RPA Browser is used as it is, and the run says so and how to change it.
    const before = JSON.stringify(credsOf(fake));
    const noToken = await run(setup(fake.url, '--browser-url', 'ws://other-browser:3000/'), ENV);
    expect(noToken.code, noToken.out).toBe(0);
    expect(noToken.stdout).toContain(`--browser-url was given without RPA_BROWSER_TOKEN: your project's RPA Browser "RPA Browser" (id ${browser.id}) is used as it is. To point it at ws://other-browser:3000/, change its Endpoint URL and Token in n8n, or set RPA_BROWSER_TOKEN and run this again.`);
    expect(JSON.stringify(credsOf(fake))).toBe(before);
    expect(formsOf(fake)[0].nodes.find((n: any) => n.name === 'Import steps').credentials.playwrightBrowserApi).toEqual({ id: browser.id, name: 'RPA Browser' });
    // A project with no RPA Browser: says exactly what is missing, before anything is made.
    const fresh = await n8n();
    const none = await run(setup(fresh.url, '--browser-url', 'ws://browser:3000/'), ENV);
    expect(none.code, none.out).toBe(2);
    expect(none.out).toContain('--browser-url needs the browser service token in RPA_BROWSER_TOKEN (read -rs RPA_BROWSER_TOKEN && export RPA_BROWSER_TOKEN): your project has no RPA Browser credential to use instead, and this run makes one only with the token. Nothing was changed.');
    expect(credsOf(fresh)).toEqual([]);
    expect(formsOf(fresh).filter((w) => w.active)).toEqual([]);
  });

  describe('--site-login and --allow-private-network', () => {
    const SITE_PASSWORD = 'site-password-0123456789-abcdefghij';
    const site = (id: string, name: string, projectId = HOME): Cred => ({
      id, name, type: 'playwrightSiteLoginApi', projectId, data: { loginUrl: 'http://sandbox:8080/acme/login', username: 'summit-ops', password: SITE_PASSWORD, totpSecret: 'JBSWY3DPEHPK3PXP' },
    });
    const MINE = site('c-site', 'RPA Site Login account');
    // A workflow of another name in the owner's project tells this run its project before anything is made.
    const OWN_WORK: Wf = { id: 'w-own', name: 'Own work', active: false, versionId: 'v', nodes: [], connections: {}, settings: {} };
    const siteArgs = ['--site-login', 'RPA Site Login account', '--allow-private-network'];
    const node = (wf: Wf, name: string) => wf.nodes.find((n) => n.name === name);
    /** Every request this run sent and every line it printed: the Site Login's values are in none of them. */
    const expectSiteUntouched = (fake: Fake, out: string) => {
      for (const v of [SITE_PASSWORD, 'summit-ops', 'JBSWY3DPEHPK3PXP']) expect(out).not.toContain(v);
      expect(fake.state.requests.filter((r) => r.path.includes('c-site'))).toEqual([]);
      for (const r of fake.state.requests) expect(r.body).not.toContain(SITE_PASSWORD);
      expect(credsOf(fake).find((c) => c.id === 'c-site')).toEqual({ ...MINE });
    };

    it('picks the existing Site Login by name on Import steps and Sign steps, and turns Allow Private Network on, typed', async () => {
      const other = site('c-other', 'RPA Site Login account', 'P-other');
      const fake = await n8n({ credentials: [MINE, other] });
      const { code, out, stdout } = await run(setup(fake.url, '--browser-url', 'ws://browser:3000/', ...siteArgs), { ...ENV, RPA_BROWSER_TOKEN: BROWSER_TOKEN });
      expect(code, out).toBe(0);
      const wf = formsOf(fake).find((w) => w.name === 'RPA: Import and approve a bot')!;
      const ref = { id: 'c-site', name: 'RPA Site Login account' };
      expect(node(wf, 'Import steps').credentials.playwrightSiteLoginApi).toEqual(ref);
      expect(node(wf, 'Sign steps').credentials.playwrightSiteLoginApi).toEqual(ref);
      // Typed in beside the template's own Version option, which it keeps.
      const templateOptions = JSON.parse(readFileSync(TEMPLATE, 'utf8')).nodes.find((n: { name: string }) => n.name === 'Import steps').parameters.options;
      expect(templateOptions).toHaveProperty('version');
      expect(node(wf, 'Import steps').parameters.options).toEqual({ ...templateOptions, allowPrivateNetwork: true, approvedStepsWorkflowId: readerPicked(fake) });
      // Never one of another user or project, never made.
      expect(stdout).toContain('left alone credential "RPA Site Login account" (playwrightSiteLoginApi, id c-other): it belongs to another project or user, so it is not used');
      expect(credsOf(fake).filter((c) => c.type === 'playwrightSiteLoginApi')).toHaveLength(2);
      expect(stdout).toContain('with the Site Login "RPA Site Login account" (id c-site) on "Import steps" and "Sign steps"');
      expect(stdout).toContain('  Private network: on. Imports may open sites on this computer or your own network, and the workflow the form hands over has it on too.');
      expectSiteUntouched(fake, out);
      expectNoSecrets(out);

      // Without the flags nothing of this is set.
      const plain = await n8n({ credentials: [MINE] });
      const p = await run(setup(plain.url), ENV);
      expect(p.code, p.out).toBe(0);
      const pwf = formsOf(plain)[0];
      expect(node(pwf, 'Import steps').credentials).not.toHaveProperty('playwrightSiteLoginApi');
      expect(node(pwf, 'Sign steps').credentials).not.toHaveProperty('playwrightSiteLoginApi');
      expect(node(pwf, 'Import steps').parameters.options).not.toHaveProperty('allowPrivateNetwork');
      expect(p.stdout).not.toContain('Private network');
    });

    it('Private network: on is said whenever the form has it on, also on a run without the flag', async () => {
      const fake = await n8n();
      const first = await run(setup(fake.url, '--allow-private-network'), ENV);
      expect(first.code, first.out).toBe(0);
      const line = '  Private network: on. Imports may open sites on this computer or your own network, and the workflow the form hands over has it on too.';
      expect(first.stdout).toContain(line);
      const plain = await run(setup(fake.url), ENV);
      expect(plain.code, plain.out).toBe(0);
      expect(node(formsOf(fake)[0], 'Import steps').parameters.options.allowPrivateNetwork).toBe(true);
      expect(plain.stdout).toContain(line);
    });

    it('a name that matches none, or more than one, in the project stops before anything is changed, listing what it found', async () => {
      const none = await n8n({ credentials: [site('c-a', 'Acme portal'), site('c-x', 'RPA Site Login account', 'P-other')], workflows: [OWN_WORK] });
      const r = await run(setup(none.url, ...siteArgs), ENV);
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain('No RPA Site Login named "RPA Site Login account" in your project. Your project\'s RPA Site Logins: "Acme portal" (id c-a). Create it in n8n (+ → New credential → RPA Site Login), or give its name as n8n shows it. Nothing was changed.');
      expect(r.out).toContain('left alone credential "RPA Site Login account" (playwrightSiteLoginApi, id c-x): it belongs to another project or user');
      expect(none.posts()).toEqual([]);
      const empty = await n8n({ workflows: [OWN_WORK] });
      expect((await run(setup(empty.url, ...siteArgs), ENV)).out).toContain('Your project has no RPA Site Login.');
      expect(empty.posts()).toEqual([]);
      // Learned from the workflow it makes: that one is removed again.
      const late = await n8n();
      expect((await run(setup(late.url, ...siteArgs), ENV)).code).toBe(2);
      expect(formsOf(late)).toEqual([]);
      expect(credsOf(late)).toEqual([]);

      const two = await n8n({ credentials: [MINE, site('c-site2', 'RPA Site Login account')], workflows: [OWN_WORK] });
      const t = await run(setup(two.url, ...siteArgs), ENV);
      expect(t.code, t.out).toBe(1);
      expect(t.out).toContain('Your project has 2 credentials named "RPA Site Login account" (ids c-site, c-site2), and this command cannot tell which one is meant.');
      expect(two.posts()).toEqual([]);
      expectSiteUntouched(two, r.out + t.out);
      // Not a name, or the name of a credential this command makes.
      for (const bad of [' ', 'RPA Step Signing', 'a\u001b[2Jb', 'x'.repeat(129)]) {
        const b = await run(setup(empty.url, '--site-login', bad), ENV);
        expect(b.code, bad).toBe(2);
        expect(b.out).toMatch(/--site-login/);
      }
    });

    it('in a shared project the one question covers it: without a terminal or the flag it is not set', async () => {
      const TEAM_SITE = site('c-tsite', 'RPA Site Login account', 'P-team');
      const TEAM_WORK: Wf = { id: 'w-team-other', name: 'Team work', active: false, versionId: 'v', nodes: [], connections: {}, settings: {}, projectId: 'P-team' };
      const no = await n8n({ credentials: [TEAM_SITE], workflows: [TEAM_WORK] });
      const r = await run(setup(no.url, '--project-id', 'P-team', ...siteArgs), ENV);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/Found in the shared project "Ops" \(id P-team\):\n {2}credential "RPA Site Login account" \(id c-tsite\)\n/);
      expect(r.out).toContain('not used credential "RPA Site Login account": this run does not use what it found in the shared project, so no Site Login is set. Pick one on "Import steps" and "Sign steps" in n8n.');
      const made = formsOf(no).find((w) => w.name === 'RPA: Import and approve a bot')!;
      expect(node(made, 'Import steps').credentials).not.toHaveProperty('playwrightSiteLoginApi');
      const yes = await n8n({ credentials: [TEAM_SITE], workflows: [TEAM_WORK] });
      const y = await run(setup(yes.url, '--project-id', 'P-team', '--reuse-project-credentials', ...siteArgs), ENV);
      expect(y.code, y.out).toBe(0);
      const wf = formsOf(yes).find((w) => w.name === 'RPA: Import and approve a bot')!;
      expect(node(wf, 'Sign steps').credentials.playwrightSiteLoginApi).toEqual({ id: 'c-tsite', name: 'RPA Site Login account' });
    });

    it('a workflow that is there already gets them where its slots are empty, says so, and a run again has nothing to say', async () => {
      const fake = await n8n({ credentials: [MINE] });
      expect((await run(setup(fake.url), ENV)).code).toBe(0);
      const r = await run(setup(fake.url, ...siteArgs), ENV);
      expect(r.code, r.out).toBe(0);
      expect(r.stdout).toMatch(/reused +workflow "RPA: Import and approve a bot"/);
      const wf = formsOf(fake)[0];
      expect(r.stdout).toContain(`Set on the form "RPA: Import and approve a bot" (id ${wf.id}), where it was empty: "RPA Site Login account" (id c-site) on "Import steps" and "Sign steps", and Options → Allow Private Network on "Import steps".`);
      expect(r.stdout).not.toContain('without what you asked for');
      expect(r.stdout).toContain('Private network: on.');
      for (const n of ['Import steps', 'Sign steps']) expect(node(wf, n).credentials.playwrightSiteLoginApi).toEqual({ id: 'c-site', name: 'RPA Site Login account' });
      expect(node(wf, 'Import steps').parameters.options.allowPrivateNetwork).toBe(true);
      // Once set, a run with the same flags has nothing to say about them and changes nothing.
      const before = JSON.stringify(formsOf(fake));
      const again = await run(setup(fake.url, ...siteArgs), ENV);
      expect(again.code, again.out).toBe(0);
      expect(again.stdout).not.toMatch(/without what you asked for|where it was empty/);
      expect(again.stdout).toContain('Private network: on.');
      expect(JSON.stringify(formsOf(fake))).toBe(before);
      expectSiteUntouched(fake, r.out + again.out);
    });
    describe('--code-workflow: the One-Time Code Workflow on Import steps, picked by name as a literal', () => {
      const CODE_WF: Wf = {
        id: 'w-code', name: 'RPA: One-time sign-in code', active: true, versionId: 'v', connections: {}, settings: {},
        nodes: [{ id: 'n-1', name: 'Code requested', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, position: [0, 0], parameters: {} }],
      };
      const codeArgs = ['--code-workflow', 'RPA: One-time sign-in code'];
      const picked = { __rl: true, mode: 'list', value: 'w-code', cachedResultName: 'RPA: One-time sign-in code' };

      it('a new form: Import steps gets it beside the template\'s own options, and the closing says so', async () => {
        const fake = await n8n({ workflows: [CODE_WF] });
        const r = await run(setup(fake.url, ...codeArgs), ENV);
        expect(r.code, r.out).toBe(0);
        const wf = formsOf(fake).find((w) => w.name === 'RPA: Import and approve a bot')!;
        const templateOptions = JSON.parse(readFileSync(TEMPLATE, 'utf8')).nodes.find((n: { name: string }) => n.name === 'Import steps').parameters.options;
        expect(node(wf, 'Import steps').parameters.options).toEqual({ ...templateOptions, codeWorkflowId: picked, approvedStepsWorkflowId: readerPicked(fake) });
        expect(r.stdout).toContain('  One-time codes: from the workflow "RPA: One-time sign-in code" (id w-code), for imports and in the workflow the form hands over.');
        expect(r.stdout).not.toContain('is not published');
        // The code workflow itself is only read.
        expect(fake.state.requests.filter((q) => q.method !== 'GET' && q.path.includes('w-code'))).toEqual([]);
        // Without the flag nothing of this is set or said.
        const plain = await n8n({ workflows: [CODE_WF] });
        const p = await run(setup(plain.url), ENV);
        expect(node(formsOf(plain).find((w) => w.name === 'RPA: Import and approve a bot')!, 'Import steps').parameters.options).not.toHaveProperty('codeWorkflowId');
        expect(p.stdout).not.toContain('One-time codes');
      });

      it('one that is not published is still picked, with a note to publish it', async () => {
        const fake = await n8n({ workflows: [{ ...CODE_WF, active: false }] });
        const r = await run(setup(fake.url, ...codeArgs), ENV);
        expect(r.code, r.out).toBe(0);
        expect(r.out).toContain('Note: the One-Time Code Workflow "RPA: One-time sign-in code" (id w-code) is not published: publish it in n8n, or a sign-in that asks for a code stops.');
        expect(node(formsOf(fake).find((w) => w.name === 'RPA: Import and approve a bot')!, 'Import steps').parameters.options.codeWorkflowId).toEqual(picked);
      });

      it('none of that name in the project, two, another project\'s, or one without an Execute Workflow Trigger: stops before anything is made', async () => {
        const cases: [Wf[], string][] = [
          [[OWN_WORK], 'your project has no workflow named "RPA: One-time sign-in code". Import packages/n8n-nodes-rpa/templates/one-time-sign-in-code.json, set it up as its notes say, publish it, and give its name. Nothing was changed.'],
          [[OWN_WORK, { ...CODE_WF, projectId: 'P-other' }], 'your project has no workflow named "RPA: One-time sign-in code" (another project has one, which is not used).'],
          [[CODE_WF, { ...CODE_WF, id: 'w-code-2' }], 'your project has 2 workflows named "RPA: One-time sign-in code". Rename all but one. Nothing was changed.'],
          [[{ ...CODE_WF, nodes: [{ id: 'n-1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} }] }], '"RPA: One-time sign-in code" has no Execute Workflow Trigger, so the RPA node cannot run it for a code.'],
        ];
        for (const [workflows, said] of cases) {
          const fake = await n8n({ workflows });
          const r = await run(setup(fake.url, ...codeArgs), ENV);
          expect(r.code, r.out).toBe(2);
          expect(r.out).toContain(`--code-workflow: ${said}`);
          expect(fake.posts()).toEqual([]);
        }
        // The project not known yet (no workflow in the owner's own project tells it): one in another person's project,
        // or one n8n does not say the owner of, is never picked, and nothing is made.
        for (const [opts, why] of [
          [{ workflows: [{ ...CODE_WF, projectId: 'P-other' }] }, 'another person\'s project'],
          [{ workflows: [{ ...CODE_WF, projectId: 'P-team' }] }, 'a team project'],
          [{ workflows: [CODE_WF], ownership: false }, 'n8n does not say the owner'],
        ] as const) {
          const fake = await n8n(opts as any);
          const r = await run(setup(fake.url, ...codeArgs), ENV);
          expect(r.code, `${why}: ${r.out}`).toBe(2);
          expect(r.out, why).toContain('--code-workflow: n8n does not say that "RPA: One-time sign-in code" (id w-code) is in your own project, so it is not used.');
          expect(fake.posts(), why).toEqual([]);
          expect(formsOf(fake).map((w) => w.id), why).toEqual(['w-code']);
        }
        // In the owner's own project, found with no other workflow there: picked.
        const alone = await n8n({ workflows: [CODE_WF] });
        const a = await run(setup(alone.url, ...codeArgs), ENV);
        expect(a.code, a.out).toBe(0);
        expect(node(formsOf(alone).find((w) => w.name === 'RPA: Import and approve a bot')!, 'Import steps').parameters.options.codeWorkflowId).toEqual(picked);
        // An archived one is not counted.
        const archived = await n8n({ workflows: [OWN_WORK, { ...CODE_WF, isArchived: true } as Wf] });
        expect((await run(setup(archived.url, ...codeArgs), ENV)).code).toBe(2);
        // Not a name, or an expression.
        for (const bad of [' ', '={{ $json.workflow }}', '{{ x }}', 'x'.repeat(129)]) {
          const b = await run(setup(archived.url, '--code-workflow', bad), ENV);
          expect(b.code, bad).toBe(2);
          expect(b.out).toContain('--code-workflow must be the name of a workflow as n8n shows it, such as "RPA: One-time sign-in code".');
        }
      });

      it('a form that is there already gets it on Import steps, and the entry on Try steps and Import for approval: filled or replaced, said, nothing else changed', async () => {
        const fake = await n8n({ workflows: [CODE_WF] });
        expect((await run(setup(fake.url), ENV)).code).toBe(0);
        const formNow = () => formsOf(fake).find((w) => w.name === 'RPA: Import and approve a bot')!;
        const entryNow = () => fake.state.workflows.find((w) => w.name === ENTRY_NAME)!;
        const wf = formNow();
        const before = structuredClone(wf);
        const entryBefore = structuredClone(entryNow());
        const r = await run(setup(fake.url, ...codeArgs), ENV);
        expect(r.code, r.out).toBe(0);
        expect(r.stdout).not.toContain('without what you asked for');
        expect(lines(r.stdout)).toContain(`Set on the form "RPA: Import and approve a bot" (id ${wf.id}), where it was empty: "RPA: One-time sign-in code" (id w-code) in Options → One-Time Code Workflow on "Import steps".`);
        expect(r.stdout).toContain('Changed the form "RPA: Import and approve a bot" (set where it was empty); the agent entry "RPA: Coding agent access" (the One-Time Code Workflow "RPA: One-time sign-in code").');
        expect(r.stdout).toContain('  One-time codes: from the workflow "RPA: One-time sign-in code" (id w-code), for imports and in the workflow the form hands over.');
        // Only that option changed, on the form and on the entry; the form is published again.
        const after = formNow();
        expect(node(after, 'Import steps').parameters.options).toEqual({ ...node(before, 'Import steps').parameters.options, codeWorkflowId: picked });
        const strip = (w: Wf, names: string[]) => JSON.stringify(w.nodes.map((n) => (names.includes(n.name) ? { ...n, parameters: { ...n.parameters, options: { ...n.parameters.options, codeWorkflowId: undefined } } } : n)));
        expect(strip(after, ['Import steps'])).toBe(strip(before, ['Import steps']));
        expect(fake.state.requests.filter((q) => q.method === 'POST' && q.path === `/api/v1/workflows/${wf.id}/activate`).length).toBeGreaterThan(1);
        for (const name of ['Try steps', 'Import for approval']) expect(node(entryNow(), name).parameters.options.codeWorkflowId, name).toEqual(picked);
        expect(strip(entryNow(), ['Try steps', 'Import for approval'])).toBe(strip(entryBefore, ['Try steps', 'Import for approval']));
        // Run again: it holds it already, nothing is written or said.
        const writes = fake.posts().length;
        const again = await run(setup(fake.url, ...codeArgs), ENV);
        expect(again.code, again.out).toBe(0);
        expect(fake.posts().length).toBe(writes);
        expect(again.stdout).not.toMatch(/without what you asked for|where it was empty|One-Time Code Workflow on/);
        expect(lines(again.stdout)).toContain('Nothing new was made: your project has the form and its credentials.');
      });

      it('another code workflow picked on the form or the entry is replaced by the one the flag names, and said; one picked by id is kept', async () => {
        const OTHER_CODE: Wf = { ...CODE_WF, id: 'w-old', name: 'Old codes' };
        const fake = await n8n({ workflows: [CODE_WF, OTHER_CODE] });
        expect((await run(setup(fake.url, '--code-workflow', 'Old codes'), ENV)).code).toBe(0);
        const wf = formsOf(fake).find((w) => w.name === 'RPA: Import and approve a bot')!;
        const entry = fake.state.workflows.find((w) => w.name === ENTRY_NAME)!;
        expect(node(entry, 'Try steps').parameters.options.codeWorkflowId).toMatchObject({ value: 'w-old' });
        const r = await run(setup(fake.url, ...codeArgs), ENV);
        expect(r.code, r.out).toBe(0);
        expect(lines(r.stdout)).toContain(`Replaced on the form "RPA: Import and approve a bot" (id ${wf.id}): Options → One-Time Code Workflow on "Import steps" is now "RPA: One-time sign-in code" (id w-code), instead of the workflow with id w-old.`);
        expect(r.stdout).toContain('Changed the form "RPA: Import and approve a bot" (its One-Time Code Workflow); the agent entry "RPA: Coding agent access" (the One-Time Code Workflow "RPA: One-time sign-in code").');
        expect(node(formsOf(fake).find((w) => w.id === wf.id)!, 'Import steps').parameters.options.codeWorkflowId).toEqual(picked);
        const after = fake.state.workflows.find((w) => w.name === ENTRY_NAME)!;
        for (const name of ['Try steps', 'Import for approval']) expect(node(after, name).parameters.options.codeWorkflowId, name).toEqual(picked);
        // Picked by hand by id: the same workflow, kept as it is.
        const form = formsOf(fake).find((w) => w.id === wf.id)!;
        node(form, 'Import steps').parameters.options = { ...node(form, 'Import steps').parameters.options, codeWorkflowId: { __rl: true, mode: 'id', value: 'w-code' } };
        const again = await run(setup(fake.url, ...codeArgs), ENV);
        expect(again.stdout).not.toMatch(/without what you asked for|Replaced on the form/);
        expect(node(formsOf(fake).find((w) => w.id === wf.id)!, 'Import steps').parameters.options.codeWorkflowId).toEqual({ __rl: true, mode: 'id', value: 'w-code' });
        expect(again.stdout).toContain('  One-time codes: from the workflow "RPA: One-time sign-in code" (id w-code)');
      });
    });

    describe('--new-workflow --site-login: a form of that Site Login\'s own, beside the first one', () => {
      const ACME = site('c-acme', 'Ünïted Acme Portal');
      const acmeArgs = ['--new-workflow', '--site-login', 'Ünïted Acme Portal'];
      const SITE_FORM = 'RPA: Import and approve a bot (Ünïted Acme Portal)';
      const formOf = (wf: Wf) => node(wf, 'Import a bot');

      it('its own name, title and /form/rpa-import-<slug>; the same signing key; the first form is not touched', async () => {
        const fake = await n8n({ credentials: [MINE, ACME] });
        const first = await run(setup(fake.url, '--site-login', 'RPA Site Login account'), ENV);
        expect(first.code, first.out).toBe(0);
        const [main] = formsOf(fake);
        const before = JSON.stringify(main);
        const signing = credOf(fake, 'playwrightScriptSigningApi');
        const key = signingKeyOf(fake);
        const requestsBefore = fake.state.requests.length;

        const r = await run(setup(fake.url, ...acmeArgs), ENV);
        expect(r.code, r.out).toBe(0);
        expect(formsOf(fake)).toHaveLength(2);
        const second = formsOf(fake)[1];
        expect(second).toMatchObject({ name: SITE_FORM, active: true });
        expect(formOf(second).parameters.formTitle).toBe('Import a bot for Ünïted Acme Portal');
        expect(formOf(second).parameters.options.path).toBe('rpa-import-united-acme-portal');
        const acme = { id: 'c-acme', name: 'Ünïted Acme Portal' };
        expect(node(second, 'Import steps').credentials.playwrightSiteLoginApi).toEqual(acme);
        expect(node(second, 'Sign steps').credentials.playwrightSiteLoginApi).toEqual(acme);
        // One signing credential, unchanged, on both forms: never a new key.
        expect(credsOf(fake).filter((c) => c.type === 'playwrightScriptSigningApi')).toHaveLength(1);
        expect(signingKeyOf(fake)).toBe(key);
        for (const wf of [main, second]) expect(node(wf, 'Sign steps').credentials.playwrightScriptSigningApi).toEqual({ id: signing.id, name: 'RPA Step Signing' });
        expect(r.stdout).toMatch(/reused +credential "RPA Step Signing" \(id c\d+\): its key stays as it is/);
        // The first form: not read for a change, not written, not published again.
        expect(JSON.stringify(main)).toBe(before);
        const after = fake.state.requests.slice(requestsBefore);
        expect(after.filter((q) => q.method !== 'GET' && q.path.includes(main.id))).toEqual([]);
        expect(after.filter((q) => q.method === 'PATCH')).toEqual([]);
        expect(formOf(main).parameters.options.path).toBe('rpa-import');
        expect(formOf(main).parameters.formTitle).toBe('Import a bot');
        expect(r.stdout).toContain(`created  workflow "${SITE_FORM}" (id ${second.id}), approver ops@example.com`);
        expect(r.stdout).toContain(`  Address:    ${fake.url}/form/rpa-import-united-acme-portal\n`);
        expect(r.stdout).toContain('  Site Login: "Ünïted Acme Portal". Use this form for the bots that sign in with it. Your other import form is not changed.');
        expectSiteUntouched(fake, r.out);
        expectNoSecrets(r.out);

        // Again: that form is reused as it is, nothing new.
        const again = await run(setup(fake.url, ...acmeArgs), ENV);
        expect(again.code, again.out).toBe(0);
        expect(formsOf(fake)).toHaveLength(2);
        expect(again.stdout).toMatch(/reused +workflow "RPA: Import and approve a bot \(Ünïted Acme Portal\)"/);
        // The first form's run reuses the first form, not the Site Login's.
        const main2 = await run(setup(fake.url, '--site-login', 'RPA Site Login account'), ENV);
        expect(main2.stdout).toMatch(/reused +workflow "RPA: Import and approve a bot" \(id /);
        expect(formsOf(fake)).toHaveLength(2);
      });

      it('a first run with both flags makes the key once, which the main form then reuses; a taken address keeps the id', async () => {
        const fake = await n8n({ credentials: [MINE, ACME] });
        expect((await run(setup(fake.url, ...acmeArgs), ENV)).code).toBe(0);
        expect((await run(setup(fake.url), ENV)).code).toBe(0);
        expect(credsOf(fake).filter((c) => c.type === 'playwrightScriptSigningApi')).toHaveLength(1);
        expect(formsOf(fake).map((w) => [w.name, formOf(w).parameters.options.path])).toEqual([[SITE_FORM, 'rpa-import-united-acme-portal'], ['RPA: Import and approve a bot', 'rpa-import']]);
        // Another Site Login whose name gives the same address: the address with an id, and why.
        const twin = await n8n({ credentials: [MINE, ACME, site('c-twin', 'united acme portal')] });
        expect((await run(setup(twin.url, ...acmeArgs), ENV)).code).toBe(0);
        const t = await run(setup(twin.url, '--new-workflow', '--site-login', 'united acme portal'), ENV);
        expect(t.code, t.out).toBe(0);
        expect(formOf(formsOf(twin)[1]).parameters.options.path).toBeUndefined();
        expect(t.stdout).toContain(`The form keeps an address with an id, not /form/rpa-import-united-acme-portal: the workflow "${SITE_FORM}" (id ${formsOf(twin)[0].id}) has a form at /form/rpa-import-united-acme-portal.`);
        // A name without a letter or a digit: the address with an id.
        const odd = await n8n({ credentials: [site('c-odd', '★ ★')] });
        const o = await run(setup(odd.url, '--new-workflow', '--site-login', '★ ★'), ENV);
        expect(o.code, o.out).toBe(0);
        expect(formOf(formsOf(odd)[0]).parameters.options.path).toBeUndefined();
        expect(o.stdout).toContain("The form keeps an address with an id: the Site Login's name has no letters or digits for an address.");
      });

      it('in a shared project whose set it may not use, it stops: no second key, no form without its Site Login', async () => {
        const TEAM_KEY: Cred = { id: 'c-tkey', name: 'RPA Step Signing', type: 'playwrightScriptSigningApi', data: { secretKey: 'made-up-team-key-0123456789abcdef' }, projectId: 'P-team' };
        const TEAM_WORK: Wf = { id: 'w-team-other', name: 'Team work', active: false, versionId: 'v', nodes: [], connections: {}, settings: {}, projectId: 'P-team' };
        const fake = await n8n({ credentials: [TEAM_KEY, site('c-tsite', 'Ünïted Acme Portal', 'P-team')], workflows: [TEAM_WORK] });
        const r = await run(setup(fake.url, '--project-id', 'P-team', ...acmeArgs), ENV);
        expect(r.code, r.out).toBe(1);
        expect(r.out).toContain('A form for a Site Login signs with the RPA Step Signing key your other forms use, and this run does not use that credential (id c-tkey).');
        expect(credsOf(fake).map((c) => c.id)).toEqual(['c-tkey', 'c-tsite']);
        expect(formsOf(fake).map((w) => w.id)).toEqual(['w-team-other']);
        const yes = await run(setup(fake.url, '--project-id', 'P-team', '--reuse-project-credentials', ...acmeArgs), ENV);
        expect(yes.code, yes.out).toBe(0);
        expect(node(formsOf(fake)[1], 'Sign steps').credentials.playwrightScriptSigningApi).toEqual({ id: 'c-tkey', name: 'RPA Step Signing' });
        expect(credsOf(fake).filter((c) => c.type === 'playwrightScriptSigningApi')).toHaveLength(1);
      });
    });
  });

  it('redacts every secret when n8n echoes a request: a credential body, a workflow on a failed publish', async () => {
    const echo = await n8n({ echo: 'credentials' });
    const failed = await run(basicSetup(echo.url), { ...ENV, RPA_CONNECTION_LINE: LINE });
    expect(failed.code).toBe(1);
    expect(failed.out).toMatch(/Could not create the credential "RPA import form" \(HTTP 400: request\.body\.data is not valid: .*\*\*\*/);
    const sent = echo.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/credentials').map((r) => JSON.parse(r.body).data.password as string);
    expect(sent).toHaveLength(1);
    expectNoSecrets(failed.out, sent);
    expect(formsOf(echo), 'the workflow it started without credentials is removed again').toEqual([]);
    // n8n's sign-in: the signing key is the first credential sent, and it is redacted the same way.
    const echoKey = await n8n({ echo: 'credentials' });
    const keyFailed = await run(setup(echoKey.url), ENV);
    expect(keyFailed.code).toBe(1);
    expect(keyFailed.out).toMatch(/Could not create the credential "RPA Step Signing" \(HTTP 400: request\.body\.data is not valid: /);
    const sentKeys = echoKey.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/credentials').map((r) => JSON.parse(r.body).data.privateKey as string);
    expect(sentKeys).toHaveLength(1);
    expectNoSecrets(keyFailed.out, keyParts(sentKeys[0]));

    const unpublished = await n8n({ echo: 'activate' });
    const notPublished = await run(setup(unpublished.url), ENV);
    expect(notPublished.code, 'exit 0 only when the form is published').toBe(1);
    expect(notPublished.out).toMatch(/not published/);
    const secrets = credsOf(unpublished).flatMap((c) => (c.data.password ? [c.data.password as string] : c.data.privateKey ? keyParts(c.data.privateKey as string) : []));
    expectNoSecrets(notPublished.out, secrets);
  });

  it('stops before creating anything: no approver without a terminal, a bad approver, a same-name credential of another type', async () => {
    const fake = await n8n({ users: false });
    const noApprover = await run(['setup', '--verbose', '--url', fake.url], ENV);
    expect(noApprover.code).toBe(2);
    expect(noApprover.out).toMatch(/--approver/);
    const bad = await run(['setup', '--verbose', '--url', fake.url, '--approver', '{{ $json.email }}'], ENV);
    expect(bad.code).toBe(2);
    expect(bad.out).toMatch(/one email address/);
    expect(fake.posts()).toEqual([]);

    const taken = await n8n({ credentials: [{ id: 'c9', name: 'RPA Step Signing', type: 'httpHeaderAuth', data: {} }] });
    const conflict = await run(setup(taken.url), ENV);
    expect(conflict.code).toBe(1);
    expect(conflict.out).toMatch(/"RPA Step Signing" \(id c9\) has the type httpHeaderAuth.*Rename it/);
    expect(formsOf(taken)).toEqual([]);
  });

  describe('ownership: only what this run\'s project owns is reused', () => {
    const SIGNING_ELSEWHERE: Cred = { id: 'c-planted', name: 'RPA Step Signing', type: 'playwrightScriptSigningApi', data: { secretKey: 'k'.repeat(64) }, projectId: 'P-other' };
    const FORM_ELSEWHERE: Cred = { id: 'c-form-other', name: 'RPA import form', type: 'httpBasicAuth', data: { user: 'rpa', password: 'p'.repeat(32) }, projectId: 'P-other' };
    const template = () => JSON.parse(readFileSync(TEMPLATE, 'utf8')) as { nodes: any[]; connections: unknown };
    const planted = (projectId: string, change?: (nodes: any[]) => void): Wf => {
      const t = template();
      change?.(t.nodes);
      return { id: `w-${projectId}`, name: 'RPA: Import and approve a bot', active: false, versionId: 'v-0', nodes: t.nodes, connections: t.connections, settings: { executionOrder: 'v1' }, projectId };
    };

    it('a same-name signing credential and form login in another project are left alone: its own are made, and the ids named', async () => {
      const fake = await n8n({ credentials: [SIGNING_ELSEWHERE, FORM_ELSEWHERE] });
      const { code } = await run(basicSetup(fake.url, '--new-form-password', '--replace-signing-key'), ENV);
      // --replace-signing-key asks for the typed word whenever a key of that name exists: no terminal here, so it stops.
      expect(code).toBe(2);
      expect(fake.posts()).toEqual([]);
      const ok = await run(basicSetup(fake.url, '--new-form-password'), ENV);
      expect(ok.code, ok.out).toBe(0);
      expect(credsOf(fake).find((c) => c.id === 'c-planted')!.data.secretKey, 'never changed').toBe('k'.repeat(64));
      expect(credsOf(fake).find((c) => c.id === 'c-form-other')!.data.password, 'never changed').toBe('p'.repeat(32));
      expect(fake.state.requests.some((r) => r.method === 'PATCH')).toBe(false);
      const mine = credsOf(fake).filter((c) => c.projectId === HOME);
      expect(mine.map((c) => c.name).sort()).toEqual(['RPA Step Signing', 'RPA Step Verification', 'RPA import form']);
      const [wf] = formsOf(fake);
      expect(wf.nodes.find((x) => x.name === 'Sign steps').credentials.playwrightScriptSigningApi.id).not.toBe('c-planted');
      expect(ok.stdout).toMatch(/left alone credential "RPA Step Signing" \(playwrightScriptSigningApi, id c-planted\): it belongs to another project or user/);
      expect(ok.stdout).toMatch(/more than one credential named "RPA Step Signing": this run's is id c\d+\. Do not pick ids c-planted/);
      expect(ok.stdout).not.toContain('k'.repeat(64));
    });

    it('a same-name workflow in another project is left alone and never published: its own is made under a dated name', async () => {
      const fake = await n8n({ workflows: [planted('P-other')] });
      const { code, out } = await run(setup(fake.url), ENV);
      expect(code, out).toBe(0);
      const theirs = formsOf(fake).find((w) => w.id === 'w-P-other')!;
      expect(theirs.active).toBe(false);
      expect(fake.state.requests.some((r) => r.path.startsWith('/api/v1/workflows/w-P-other') && r.method !== 'GET')).toBe(false);
      const mine = formsOf(fake).find((w) => w.projectId === HOME)!;
      expect(mine.name).toMatch(/^RPA: Import and approve a bot \(\d{4}-\d{2}-\d{2}\)$/);
      expect(mine.active).toBe(true);
      expect(out).toMatch(/left alone workflow "RPA: Import and approve a bot" \(id w-P-other\): it belongs to another project or user/);
      // The second run finds its own (dated) workflow and creates nothing.
      const before = fake.posts().length;
      const again = await run(['setup', '--verbose', '--url', fake.url], ENV);
      expect(again.code, again.out).toBe(0);
      expect(fake.posts().length).toBe(before);
      expect(again.out).toMatch(/reused +workflow "RPA: Import and approve a bot \(\d{4}-\d{2}-\d{2}\)"/);
    });

    it('a workflow in its own project that differs from the template is not published; --new-workflow makes a fresh one', async () => {
      const fake = await n8n({ workflows: [planted(HOME, (nodes) => { nodes.find((x) => x.name === 'Sign steps').type = 'n8n-nodes-base.noOp'; })] });
      const first = await run(setup(fake.url), ENV);
      expect(first.code, first.out).toBe(1);
      expect(first.out).toMatch(/"RPA: Import and approve a bot" \(id w-P-owner\) in your project differs from the template: its node "Sign steps" is not a n8n-nodes-rpa\.playwright node\. It is not published, and this run changed nothing\. To keep its address, undo that change in n8n, or delete that workflow, and run this again\. --new-workflow makes another form at a new address\./);
      expect(first.out).not.toMatch(/The import form is ready|\/form\//);
      expect(fake.posts()).toEqual([]);

      const fresh = await run(setup(fake.url, '--new-workflow'), ENV);
      expect(fresh.code, fresh.out).toBe(0);
      expect(formsOf(fake).find((w) => w.id === 'w-P-owner')!.active).toBe(false);
      expect(formsOf(fake).find((w) => w.id !== 'w-P-owner')!.name).toMatch(/\(\d{4}-\d{2}-\d{2}\)$/);

      // A node with a credential of another project also differs.
      const other = await n8n({ credentials: [SIGNING_ELSEWHERE], workflows: [planted(HOME, (nodes) => { nodes.find((x) => x.name === 'Sign steps').credentials = { playwrightScriptSigningApi: { id: 'c-planted', name: 'RPA Step Signing' } }; })] });
      const r = await run(setup(other.url), ENV);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/a credential on "Sign steps" \(id c-planted\) belongs to another project or user/);
      expect(formsOf(other)[0].active).toBe(false);
    });

    it('--project-id: works in that project, and leaves the same names in the personal project alone', async () => {
      const fake = await n8n({ credentials: [{ ...SIGNING_ELSEWHERE, id: 'c-personal', projectId: HOME }] });
      const { code, out } = await run(setup(fake.url, '--project-id', 'P-team'), ENV);
      expect(code, out).toBe(0);
      for (const r of fake.state.requests.filter((x) => x.method === 'POST' && /\/(credentials|workflows)$/.test(x.path))) expect(JSON.parse(r.body).projectId).toBe('P-team');
      expect(formsOf(fake)[0].projectId).toBe('P-team');
      expect(out).toMatch(/left alone credential "RPA Step Signing" \(playwrightScriptSigningApi, id c-personal\)/);
      const again = await run(['setup', '--verbose', '--url', fake.url, '--project-id', 'P-team', '--reuse-project-credentials'], ENV);
      expect(again.code, again.out).toBe(0);
      expect(again.out).not.toMatch(/^created/m);
      expect((await run(setup(fake.url, '--project-id', 'bad id!'), ENV)).code).toBe(2);
    });

    describe('a shared project: what is found there is used only when the person says so', () => {
      const TEAM_KEY: Cred = { id: 'c-team', name: 'RPA Step Signing', type: 'playwrightScriptSigningApi', data: { secretKey: 't'.repeat(64) }, projectId: 'P-team' };
      // A workflow of another name tells the fake's project type (team), as n8n tells it on GET /workflows/{id}.
      const OTHER_WORK: Wf = { id: 'w-team-other', name: 'Team work', active: false, versionId: 'v', nodes: [], connections: {}, settings: {}, projectId: 'P-team' };
      const signingOf = (fake: { state: { workflows: Wf[] } }) => formsOf(fake).find((w) => WF.test(w.name))!.nodes.find((x) => x.name === 'Sign steps').credentials.playwrightScriptSigningApi.id;
      const WF = /^RPA: Import and approve a bot/;

      it('no terminal and no flag: not reused, a new one is made, both ids named, and the shared project is said', async () => {
        const fake = await n8n({ credentials: [TEAM_KEY], workflows: [OTHER_WORK] });
        const { code, out } = await run(setup(fake.url, '--project-id', 'P-team'), ENV);
        expect(code, out).toBe(0);
        expect(out).toMatch(/The project "Ops" \(id P-team\) is shared: everyone in it who may run its workflows can open the form, and use the signing key this command sets up there\. A personal project keeps them to one person\./);
        // With --form-login basic, the form's login is shared there too.
        const basic = await n8n({ credentials: [TEAM_KEY], workflows: [OTHER_WORK] });
        const b = await run(basicSetup(basic.url, '--project-id', 'P-team'), ENV);
        expect(b.code, b.out).toBe(0);
        expect(b.out).toMatch(/The project "Ops" \(id P-team\) is shared: everyone in it can use the form's login and the signing key this command sets up there\. A personal project keeps them to one person\./);
        const made = credsOf(fake).find((c) => c.name === 'RPA Step Signing' && c.id !== 'c-team')!;
        expect(made.projectId).toBe('P-team');
        expect(signingOf(fake)).toBe(made.id);
        expect(out).toMatch(/Found in the shared project "Ops" \(id P-team\):\n {2}credential "RPA Step Signing" \(id c-team\)\n/);
        expect(out).toMatch(/Not used: without a terminal they are used only with --reuse-project-credentials\./);
        expect(out).toMatch(/left alone in the shared project: credential id c-team\. This run makes its own set\./);
        expect(credsOf(fake).find((c) => c.id === 'c-team')!.data.secretKey).toBe('t'.repeat(64));
      });

      it('--reuse-project-credentials: reused', async () => {
        const fake = await n8n({ credentials: [TEAM_KEY], workflows: [OTHER_WORK] });
        const { code, out } = await run(setup(fake.url, '--project-id', 'P-team', '--reuse-project-credentials'), ENV);
        expect(code, out).toBe(0);
        expect(signingOf(fake)).toBe('c-team');
        expect(out).toMatch(/reused +credential "RPA Step Signing" \(id c-team\)/);
      });

      it('"y" typed at a terminal: reused; anything else: not', async () => {
        const yes = await n8n({ credentials: [TEAM_KEY], workflows: [OTHER_WORK] });
        const r = await runAtTerminal(setup(yes.url, '--project-id', 'P-team'), ENV,
          [[/Use these\? Anyone in that project could have made them\. \[y\/N\] /, 'y']]);
        expect(r.code, r.out).toBe(0);
        expect(signingOf(yes)).toBe('c-team');
        const no = await n8n({ credentials: [TEAM_KEY], workflows: [OTHER_WORK] });
        const n = await runAtTerminal(setup(no.url, '--project-id', 'P-team'), ENV, [[/Use these\?/, '']]);
        expect(n.code, n.out).toBe(0);
        expect(signingOf(no)).not.toBe('c-team');
      });

      it('the personal project: reused without a question', async () => {
        const fake = await n8n({ credentials: [{ ...TEAM_KEY, id: 'c-mine', projectId: HOME }], workflows: [{ ...OTHER_WORK, id: 'w-mine', projectId: HOME }] });
        const r = await runAtTerminal(setup(fake.url), ENV, []);
        expect(r.code, r.out).toBe(0);
        expect(signingOf(fake)).toBe('c-mine');
        expect(r.out).not.toMatch(/shared|Use these\?/);
      });

      it('one answer for the set: "no" leaves the credential and the workflow alone, and makes a fresh set wired together', async () => {
        const t = JSON.parse(readFileSync(TEMPLATE, 'utf8'));
        const FORM_TEAM: Cred = { id: 'c-tform', name: 'RPA import form', type: 'httpBasicAuth', data: { user: 'rpa', password: 'q'.repeat(32) }, projectId: 'P-team' };
        const nodes = t.nodes.map((x: any) => ({ ...x, ...(x.name === 'Sign steps' ? { credentials: { playwrightScriptSigningApi: { id: 'c-team', name: 'RPA Step Signing' } } } : {}),
          ...(x.name === 'Import a bot' ? { parameters: { ...x.parameters, authentication: 'basicAuth' }, credentials: { httpBasicAuth: { id: 'c-tform', name: 'RPA import form' } }, webhookId: 'team-form' } : {}) }));
        const teamWf: Wf = { id: 'w-team', name: 'RPA: Import and approve a bot', active: true, versionId: 'v', nodes, connections: t.connections, settings: {}, projectId: 'P-team' };
        const fake = await n8n({ credentials: [TEAM_KEY, FORM_TEAM], workflows: [teamWf] });
        const r = await runAtTerminal(basicSetup(fake.url, '--project-id', 'P-team', '--show-signing-key'), ENV, [[/Use these\?/, 'n']]);
        expect(r.code, r.out).toBe(0);
        expect(r.out).toMatch(/credential "RPA import form" \(id c-tform\)\n {2}credential "RPA Step Signing" \(id c-team\)\n {2}workflow "RPA: Import and approve a bot" \(id w-team\)\n/);
        expect(r.out.match(/Use these\?/g)).toHaveLength(1);
        expect(r.out).toMatch(/left alone in the shared project: credential id c-tform, credential id c-team, workflow id w-team\./);
        const mine = formsOf(fake).find((w) => w.id !== 'w-team')!;
        const key = credsOf(fake).find((c) => c.name === 'RPA Step Signing' && c.id !== 'c-team')!;
        expect(mine.nodes.find((x) => x.name === 'Sign steps').credentials.playwrightScriptSigningApi.id).toBe(key.id);
        expect(mine.nodes.find((x) => x.name === 'Import a bot').credentials.httpBasicAuth.id).not.toBe('c-tform');
        expect(r.out).not.toContain('team-form');
        for (const part of keyParts(key.data.privateKey)) expect(r.out).not.toContain(part);
        expect(r.out).toContain(publicOf(key.data.privateKey).trim().split('\n')[1]);
      });

      it('"yes" to the set, but the workflow points at another signing credential: the workflow is not used, a fresh one is', async () => {
        const t = JSON.parse(readFileSync(TEMPLATE, 'utf8'));
        const OTHER_KEY: Cred = { id: 'c-team2', name: 'Some other key', type: 'playwrightScriptSigningApi', data: { secretKey: 'u'.repeat(64) }, projectId: 'P-team' };
        const nodes = t.nodes.map((x: any) => (x.name === 'Sign steps' ? { ...x, credentials: { playwrightScriptSigningApi: { id: 'c-team2', name: 'Some other key' } } } : x));
        const teamWf: Wf = { id: 'w-team', name: 'RPA: Import and approve a bot', active: false, versionId: 'v', nodes, connections: t.connections, settings: {}, projectId: 'P-team' };
        const fake = await n8n({ credentials: [TEAM_KEY, OTHER_KEY], workflows: [teamWf] });
        // Two keys in the project: never a guess. Without a terminal it stops and names --signing-key.
        const guess = await run(setup(fake.url, '--project-id', 'P-team', '--reuse-project-credentials'), ENV);
        expect(guess.code, guess.out).toBe(2);
        expect(guess.out).toContain('Your project has several RPA Step Signing credentials, "RPA Step Signing" (id c-team), "Some other key" (id c-team2), and this command does not pick one by guess: bots signed with one key do not run with another. Name the one your bots were approved with: --signing-key "<its name>". Nothing was changed.');
        expect(fake.posts()).toEqual([]);
        const { code, out } = await run(setup(fake.url, '--project-id', 'P-team', '--reuse-project-credentials', '--show-signing-key', '--signing-key', 'RPA Step Signing'), ENV);
        expect(code, out).toBe(0);
        expect(out).toMatch(/not used workflow "RPA: Import and approve a bot" \(id w-team\): its node "(Import a bot|Sign steps)" does not use the (httpBasicAuth|playwrightScriptSigningApi) credential this run uses\. This run makes a fresh one\./);
        expect(formsOf(fake).find((w) => w.id === 'w-team')!.active).toBe(false);
        expect(signingOf({ state: { workflows: formsOf(fake).filter((w) => w.id !== 'w-team') } })).toBe('c-team');
        // The key was not made by this run: it is never shown.
        expect(out).not.toContain('t'.repeat(64));
        expect(out).not.toContain('u'.repeat(64));
      });

      it('the same in the personal project: a workflow that points at another signing credential than the one picked is not relied on', async () => {
        const t = JSON.parse(readFileSync(TEMPLATE, 'utf8'));
        const OTHER_KEY: Cred = { id: 'c-other-key', name: 'Some other key', type: 'playwrightScriptSigningApi', data: { secretKey: 'u'.repeat(64) }, projectId: HOME };
        const KEY_010: Cred = { id: 'c-010', name: 'RPA Step Signing account', type: 'playwrightScriptSigningApi', data: { secretKey: 'v'.repeat(64) }, projectId: HOME };
        const nodes = t.nodes.map((x: any) => (x.name === 'Sign steps' ? { ...x, credentials: { playwrightScriptSigningApi: { id: 'c-other-key', name: 'Some other key' } } } : x));
        const wf: Wf = { id: 'w-mine', name: 'RPA: Import and approve a bot', active: false, versionId: 'v', nodes, connections: t.connections, settings: {}, projectId: HOME };
        const fake = await n8n({ credentials: [OTHER_KEY, KEY_010], workflows: [wf] });
        const { code, out } = await run(setup(fake.url, '--show-signing-key', '--signing-key', 'RPA Step Signing account'), ENV);
        expect(code, out).toBe(0);
        expect(out).toMatch(/reused +credential "RPA Step Signing account" \(id c-010\): its key stays as it is/);
        expect(out).toMatch(/not used workflow .*\(id w-mine\): its node "(Import a bot|Sign steps)" does not use/);
        expect(credsOf(fake).map((c) => c.id), 'no key made').toEqual(['c-other-key', 'c-010']);
        expect(signingOf({ state: { workflows: formsOf(fake).filter((w) => w.id !== 'w-mine') } })).toBe('c-010');
        expect(out).not.toContain('u'.repeat(64));
        expect(out).not.toContain('v'.repeat(64));
        expect(formsOf(fake).find((w) => w.id === 'w-mine')!.active).toBe(false);
      });

      it('a project name with a newline, an escape sequence and a fake prompt cannot change what the question looks like', async () => {
        const fake = await n8n({ credentials: [TEAM_KEY], workflows: [OTHER_WORK], teamName: 'Ops\n\u001b[2KUse these? Anyone in that project could have made them. [y/N] \u2028y\r' });
        const r = await runAtTerminal(setup(fake.url, '--project-id', 'P-team'), ENV, [[/\n(\u001b\[[0-9;]*[A-Za-z])*Use these\? Anyone in that project could have made them\. \[y\/N\] /, 'n']]);
        expect(r.code, r.out).toBe(0);
        // readline adds its own cursor codes and a carriage return around the answer: the lines that show the name have none.
        const lines = r.out.split('\n');
        for (const l of lines.filter((x) => x.includes('Ops'))) expect(l).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
        const found = lines.filter((l) => l.startsWith('Found in the shared project'));
        expect(found).toEqual(['Found in the shared project "Ops[2KUse these? Anyone in that project could have made them. [y/N] y" (id P-team):']);
        expect(lines.filter((l) => /^(\u001b\[[0-9;]*[A-Za-z])*Use these\?/.test(l))).toHaveLength(1);
        expect(signingOf(fake), 'the answer "n" counted, not the name').not.toBe('c-team');
      });

      it('a project whose type n8n does not tell (no workflow of it to read) is treated as shared', async () => {
        const fake = await n8n({ credentials: [TEAM_KEY] });
        const { code, out } = await run(setup(fake.url, '--project-id', 'P-team'), ENV);
        expect(code, out).toBe(0);
        expect(out).toMatch(/The project id P-team is shared/);
        expect(signingOf(fake)).not.toBe('c-team');
      });
    });

    it('when n8n does not say who owns what, nothing of the same name is reused: fresh credentials are made', async () => {
      const fake = await n8n({ ownership: false, credentials: [{ ...SIGNING_ELSEWHERE, projectId: HOME }] });
      const { code, out } = await run(setup(fake.url, '--show-signing-key'), ENV);
      expect(code, out).toBe(0);
      expect(out).toMatch(/does not say which project owns the new workflow, so no credential of the same name is reused/);
      expect(out).toMatch(/left alone credential "RPA Step Signing" \(playwrightScriptSigningApi, id c-planted\): this run could not tell which project is yours/);
      const signing = credsOf(fake).filter((c) => c.name === 'RPA Step Signing');
      expect(signing).toHaveLength(2);
      const made = signing.find((c) => c.id !== 'c-planted')!;
      expect(formsOf(fake)[0].nodes.find((x) => x.name === 'Sign steps').credentials.playwrightScriptSigningApi.id).toBe(made.id);
      for (const part of keyParts(made.data.privateKey)) expect(out).not.toContain(part);
      expect(out).toContain(publicOf(made.data.privateKey).trim().split('\n')[1]);
      expect(out).not.toContain('k'.repeat(64));
    });

    it('a key that does not say whose it is: its own earlier workflow is not taken on trust, the credentials of its project are', async () => {
      const fake = await n8n();
      expect((await run(setup(fake.url), ENV)).code).toBe(0);
      const creds = credsOf(fake).map((c) => c.id);
      const r = await run(setup(fake.url), { N8N_API_KEY: PLAIN_KEY });
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/left alone workflow "RPA: Import and approve a bot" \(id w\d+\): the API key does not say whose it is/);
      // The new workflow tells the project, so the credentials made there before are reused, and nothing else.
      expect(credsOf(fake).map((c) => c.id)).toEqual(creds);
      expect(formsOf(fake)).toHaveLength(2);
    });
  });

  it('prints its usage, and names the command', async () => {
    const help = await run(['setup', '--help']);
    expect(help.code).toBe(0);
    for (const flag of ['--api-key', '--no-api-key', '--url', '--approver', '--form-login', '--allow-http', '--show-signing-key', '--replace-signing-key', '--new-form-password', '--browser-url', '--site-login', '--allow-private-network', '--code-workflow', 'N8N_API_KEY', 'RPA_CONNECTION_LINE']) expect(help.out).toContain(flag);
    // The API key: all scopes and the shortest expiry by default, revoked after; the stricter scope list on one line.
    expect(help.out).toContain('with Scopes All and the shortest expiry, and revoke it when the setup is done.');
    expect(help.out).toContain('The stricter way, Scopes Custom with only: workflow:create, workflow:read, workflow:update, workflow:delete, workflow:list, workflow:activate, credential:create, credential:read, credential:update, credential:delete, credential:list, user:read, dataTable:list, dataTableRow:read\n');
    // No command at all is a usage error of the command line (cli.test.ts): exit 1, with the list of commands.
    expect((await run([])).code).toBe(1);
  });
});

const DESKTOP_HAND: Cred = { id: 'c-hand', name: 'RPA Desktop Runner account', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
const REPLACE_QUESTION = /Replace the Connection Line of "RPA Desktop Runner account" with the line for rpa\.example\.com:8765\? \(y\/N\)/;
const lineIn = (fake: Fake, id: string) => credsOf(fake).find((c) => c.id === id)!.data.connectionLine;
const trials = (fake: Fake) => credsOf(fake).filter((c) => c.name === 'RPA Desktop Runner (testing a new line)');

describe('a new Connection Line is tested before it replaces one that works', () => {
  const NAMED = ['--desktop-runner', 'RPA Desktop Runner account'];
  const ENV_NEW = { ...ENV, RPA_CONNECTION_LINE: NEW_LINE };

  it('the new line passes n8n\'s test in a credential of its own: then it replaces the old one, and that credential is gone', async () => {
    const fake = await n8n({ credentials: [DESKTOP_HAND] });
    const r = await runAtTerminal(setup(fake.url, ...NAMED), ENV_NEW, [[REPLACE_QUESTION, 'y']]);
    expect(r.code, r.out).toBe(0);
    expect(lineIn(fake, 'c-hand')).toBe(NEW_LINE);
    expect(trials(fake)).toEqual([]);
    // The trial credential was made, tested and deleted before the real one was changed.
    const order = fake.state.requests.filter((q) => q.method !== 'GET').map((q) => `${q.method} ${q.path.replace(/c\d+/, 'TRIAL')}`);
    const at = (x: string) => order.indexOf(x);
    expect(at('POST /api/v1/credentials/TRIAL/test')).toBeLessThan(at('DELETE /api/v1/credentials/TRIAL'));
    expect(at('DELETE /api/v1/credentials/TRIAL')).toBeLessThan(at('PATCH /api/v1/credentials/c-hand'));
    expect(r.out).toContain("Replaced the Connection Line of credential \"RPA Desktop Runner account\" (id c-hand): it now names rpa.example.com:8765, after the new line passed the test.");
    expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN, 'CD'.repeat(32)]);
  });

  it('the new line fails its test: the credential is unchanged, nothing temporary is left, and it says why and what to do', async () => {
    // The old line (win-1) answers; the new one (rpa.example.com) does not.
    const fake = await n8n({ credentials: [DESKTOP_HAND], test: 'error', testOkWhen: 'win-1' });
    const r = await runAtTerminal(setup(fake.url, ...NAMED), ENV_NEW, [[REPLACE_QUESTION, 'y']]);
    expect(r.code, r.out).toBe(0);
    expect(lineIn(fake, 'c-hand')).toBe(LINE);
    expect(fake.state.requests.filter((q) => q.method === 'PATCH')).toEqual([]);
    expect(trials(fake)).toEqual([]);
    expect(r.out).toContain(`tested   the new line for rpa.example.com:8765, and it failed: ${RUNNER_UNREACHABLE}`);
    expect(r.out).toContain("Not replaced: the line for rpa.example.com:8765 did not pass the test: ");
    expect(r.out).toContain('The Connection Line of credential "RPA Desktop Runner account" (id c-hand) stays as it is. Check the new line (print it again on the Windows machine, with -Address when n8n reaches it by another name), then run this again.');
    // The credential that works is still tested, and connected.
    expect(r.out).toContain(`The Windows machine is connected. The test said: ${RUNNER_CONNECTED}.`);
    expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN]);
  });

  it('no test possible (a key without credential:read): asked again, said that the old line will be gone; no keeps it, yes replaces it', async () => {
    const UNTESTED = /Replace the line of "RPA Desktop Runner account" untested\? The old line will be gone\. \(y\/N\)/;
    for (const [answer, want] of [['n', LINE], ['y', NEW_LINE]] as const) {
      const fake = await n8n({ credentials: [DESKTOP_HAND], test: 'forbidden' });
      const r = await runAtTerminal(setup(fake.url, ...NAMED), ENV_NEW, [[REPLACE_QUESTION, 'y'], [UNTESTED, answer]]);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain('The new line could not be tested first (HTTP 403: Forbidden');
      expect(lineIn(fake, 'c-hand')).toBe(want);
      expect(trials(fake)).toEqual([]);
      expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN]);
    }
  });

  it('a key that may not delete: the test credential keeps no line, and the run says to delete it', async () => {
    const fake = await n8n({ credentials: [DESKTOP_HAND], deleteCredentials: false });
    const r = await runAtTerminal(setup(fake.url, ...NAMED), ENV_NEW, [[REPLACE_QUESTION, 'y']]);
    expect(r.code, r.out).toBe(0);
    const [left] = trials(fake);
    expect(left.data.connectionLine).not.toContain(NEW_TOKEN);
    expect(left.data.connectionLine).toMatch(/^rpa-runner:\/\/removed\.invalid:1\//);
    expect(r.out).toMatch(/The credential "RPA Desktop Runner \(testing a new line\)" \(id c\d+\) that tested the new line is still in n8n, without the line: delete it there/);
    expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN]);
  });
});

const template = () => JSON.parse(readFileSync(TEMPLATE, 'utf8'));

describe('a form this command made, brought up to date', () => {
  /** A form the first run made, then changed: a sticky note added by hand, and the form's text as an older version had it. */
  async function madeThenChanged(extra: string[] = []) {
    const fake = await n8n();
    expect((await run(setup(fake.url, ...extra), ENV)).code).toBe(0);
    const [wf] = formsOf(fake);
    wf.nodes.push({ id: 'note-1', name: 'Sticky Note', type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [0, 0], parameters: { content: 'Approvers: ask Sam.' } });
    wf.nodes.find((n) => n.name === 'Import a bot').parameters.formDescription = 'An older text.';
    wf.nodes = wf.nodes.filter((n) => n.name !== 'Choice fits the box?');
    const sign = wf.nodes.find((n) => n.name === 'Sign steps');
    sign.parameters.approverAllowlist = 'ops@example.com, second@example.com';
    return { fake, wf };
  }

  it('without a terminal: says what differs, changes nothing, says the form is live at its address, exit 0', async () => {
    const { fake, wf } = await madeThenChanged();
    const before = JSON.stringify(wf);
    const writes = fake.posts().length;
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(fake.posts().length).toBe(writes);
    expect(JSON.stringify(formsOf(fake)[0])).toBe(before);
    expect(r.out).toContain(`The form "RPA: Import and approve a bot" (id ${wf.id}) was made by this command, and differs from this version's template:`);
    expect(r.out).toContain('  Added in the template:     "Choice fits the box?"');
    expect(r.out).toContain('  Not in the template:       "Sticky Note"');
    expect(r.out).toMatch(/ {2}Set differently: +.*"Import a bot"/);
    expect(r.out).toContain('  Lost with it: the node "Sticky Note", which the template does not have.');
    expect(r.out).toContain('Not updated: without a terminal this command does not ask. To update it, run this command again at a terminal and answer y.');
    expect(r.out).toContain(`  It is published, and answers at ${fake.url}/form/rpa-import.`);
    // No line says the form is not ready.
    expect(r.out).not.toMatch(/not ready|not published/);
  });

  it('n at a terminal: the same; y: its nodes and connections are the template\'s, what the person set is kept, published again', async () => {
    const { fake, wf } = await madeThenChanged(['--allow-private-network']);
    // Picked by hand in n8n: the One-Time Code Workflow and its timeout stay through the update.
    const imp = wf.nodes.find((n) => n.name === 'Import steps');
    imp.parameters.options = { ...imp.parameters.options, codeWorkflowId: { __rl: true, mode: 'list', value: 'w-code', cachedResultName: 'Codes' }, codeTimeout: 45 };
    const QUESTION = /Update this form to this version\? \(y\/N\) /;
    const no = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, 'n']]);
    expect(no.code, no.out).toBe(0);
    expect(formsOf(fake)[0].nodes.some((n) => n.name === 'Sticky Note')).toBe(true);
    const webhooks = Object.fromEntries(wf.nodes.filter((n) => n.webhookId).map((n) => [n.name, n.webhookId]));
    const signing = wf.nodes.find((n) => n.name === 'Sign steps').credentials;
    const yes = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    const [after] = formsOf(fake);
    expect(formsOf(fake)).toHaveLength(1);
    expect(after.id).toBe(wf.id);
    expect(after.name).toBe('RPA: Import and approve a bot');
    expect(after.nodes.map((n) => n.name).sort()).toEqual(template().nodes.map((n: any) => n.name).sort());
    expect(after.connections).toEqual(template().connections);
    const n = (name: string) => after.nodes.find((x) => x.name === name);
    expect(n('Sign steps').parameters.approverAllowlist).toBe('ops@example.com, second@example.com');
    expect(n('Sign steps').credentials).toEqual(signing);
    // Import steps passes RPA Step Verification on, never the signing key.
    expect(n('Import steps').credentials).toEqual({ rpaStepVerifyApi: signing.rpaStepVerifyApi });
    expect(n('Import steps').parameters.options.allowPrivateNetwork).toBe(true);
    expect(n('Import steps').parameters.options).toMatchObject({ codeWorkflowId: { __rl: true, mode: 'list', value: 'w-code', cachedResultName: 'Codes' }, codeTimeout: 45 });
    expect(n('Import a bot').parameters.options.path).toBe('rpa-import');
    expect(n('Import a bot').parameters.formDescription).toBe(template().nodes.find((x: any) => x.name === 'Import a bot').parameters.formDescription);
    for (const [name, id] of Object.entries(webhooks)) expect(n(name).webhookId, name).toBe(id);
    expect(after.active).toBe(true);
    expect(yes.out).toContain(`updated  workflow "RPA: Import and approve a bot" (id ${wf.id}): its nodes and connections are this version's template, with what you set kept`);
    const activations = fake.state.requests.filter((q) => q.path === `/api/v1/workflows/${wf.id}/activate`);
    expect(JSON.parse(activations.at(-1)!.body).versionId).toBe(after.versionId);
    expect(yes.out).toContain('The import form is ready.');
    // Run again: it matches now, nothing asked.
    const again = await run(setup(fake.url), ENV);
    expect(again.out).toMatch(/reused +workflow "RPA: Import and approve a bot" \(id .*\): it matches the template/);
  });

  it('a form made with RPA node version 1: the version is its own line; y gives version 2 nodes with every credential, and RPA Redis stays in use', async () => {
    const REDIS: Cred = { id: 'c-redis', name: 'RPA Redis account', type: 'playwrightRedisApi', data: { host: 'redis.internal' } };
    const fake = await n8n({ credentials: [REDIS] });
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const [wf] = formsOf(fake);
    // As an earlier version made it: its RPA nodes at version 1, Import steps without Runs On, RPA Redis picked by hand.
    for (const node of wf.nodes.filter((x) => x.type === 'n8n-nodes-rpa.playwright')) node.typeVersion = 1;
    const imp = wf.nodes.find((x) => x.name === 'Import steps');
    delete imp.parameters.runsOn;
    imp.credentials = { ...imp.credentials, playwrightRedisApi: { id: REDIS.id, name: REDIS.name } };
    const credentials = structuredClone(imp.credentials);
    const QUESTION = /Update this form to this version\? \(y\/N\) /;
    const no = await run(setup(fake.url), ENV);
    expect(no.code, no.out).toBe(0);
    expect(no.out).toContain('  At an older node version:  "Import steps", "Sign steps"');
    expect(no.out).not.toContain('Set differently');
    const yes = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    const [after] = formsOf(fake);
    const n = (name: string) => after.nodes.find((x) => x.name === name);
    for (const name of ['Import steps', 'Sign steps']) expect(n(name).typeVersion, name).toBe(2);
    expect(n('Import steps').credentials).toEqual(credentials);
    expect(n('Import steps').parameters).toMatchObject({ runsOn: 'browserAndDesktop', shareAcrossWorkers: true });
    const again = await run(setup(fake.url), ENV);
    expect(again.out).toMatch(/reused +workflow "RPA: Import and approve a bot" \(id .*\): it matches the template/);
  });

  it('a form whose own nodes are gone is not one this command made: it stops, says that form is still published, and how to keep its address', async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    formsOf(fake)[0].nodes.find((n) => n.name === 'Sign steps').type = 'n8n-nodes-base.noOp';
    const r = await run(setup(fake.url), ENV);
    expect(r.code).toBe(1);
    expect(r.out).toContain('This run changed nothing: that form is still published at its address. To keep its address, undo that change in n8n, or delete that workflow, and run this again.');
    expect(r.out).not.toMatch(/not ready/);
  });
});

describe("a Site Login's own form is found by the Site Login's id", () => {
  it('after the Site Login is renamed, the guide\'s command for the new name reuses its form, by name and address', async () => {
    const SITE: Cred = { id: 'c-acme', name: 'Sample accounts', type: 'playwrightSiteLoginApi', data: { username: 'u', password: 'p-made-up' } };
    const fake = await n8n({ credentials: [SITE] });
    const first = await run(setup(fake.url, '--new-workflow', '--site-login', 'Sample accounts'), ENV);
    expect(first.code, first.out).toBe(0);
    credsOf(fake).find((c) => c.id === 'c-acme')!.name = 'Partner accounts';
    const r = await run(setup(fake.url, '--new-workflow', '--site-login', 'Partner accounts'), ENV);
    expect(r.code, r.out).toBe(0);
    expect(formsOf(fake)).toHaveLength(1);
    expect(r.out).toMatch(/reused +workflow "RPA: Import and approve a bot \(Sample accounts\)"/);
    expect(r.out).toContain(`  Address:    ${fake.url}/form/rpa-import-sample-accounts`);
  });

  it('at a terminal, it does not ask about a Windows machine, nor does the first form', async () => {
    const SITE: Cred = { id: 'c-acme', name: 'Sample accounts', type: 'playwrightSiteLoginApi', data: { username: 'u', password: 'p-made-up' } };
    const fake = await n8n({ credentials: [SITE] });
    const t = await runAtTerminal(setup(fake.url, '--new-workflow', '--site-login', 'Sample accounts'), ENV, []);
    expect(t.code, t.out).toBe(0);
    expect(t.out).not.toMatch(/Windows machine now|Paste the Connection Line|Windows machine: not asked/);
    const first = await runAtTerminal(setup(fake.url), ENV, []);
    expect(first.code, first.out).toBe(0);
    expect(first.out).not.toMatch(/Windows machine now|Paste the Connection Line/);
  });

});

// ---- The way through n8n's own command line (no API key): a fake n8n command, a made-up /proc and a fake running n8n.

const FAKE_CLI = fileURLToPath(new URL('./fixtures/fake-n8n-cli.mjs', import.meta.url));
const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const CLI_PROJECTS = {
  'P-owner': { id: 'P-owner', name: 'Own Er <owner@example.com>', type: 'personal', creatorId: 'u-owner' },
  'P-other': { id: 'P-other', name: 'Oth Er <other@example.com>', type: 'personal', creatorId: 'u-other' },
  'P-team': { id: 'P-team', name: 'Ops', type: 'team', creatorId: 'u-other' },
};
interface CliState { credentials: (Cred & { updatedAt?: string; sharedWith?: string[] })[]; workflows: any[]; calls: { command: string; args: string[]; secretsInEnv: string[] }[]; inputs: { path: string; fileMode: string; dirMode: string }[]; fail?: string }
let cliRoots: string[] = [];
afterEach(() => {
  for (const r of cliRoots) rmSync(r, { recursive: true, force: true });
  cliRoots = [];
});

/**
 * n8n with its command line on PATH: a running n8n (/healthz, its forms, from the same state), seen in a made-up /proc as
 * one process "n8n" of this user, with HOME and its database file open, unless the options say otherwise. The run gets a
 * made-up clock (N8N_RPA_SETUP_TEST_CLOCK): it never sleeps for real, each call of the fake command line moves the clock
 * on by a second, and clock().slept lists what the run waited, in ms.
 */
async function cliN8n(o: {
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
  return { url, home, env, state, stateFile, probes, controls, clock };
}
type CliFake = Awaited<ReturnType<typeof cliN8n>>;
const imports = (f: CliFake) => f.state().calls.filter((c) => c.command.startsWith('import:') || c.command.startsWith('publish:'));
/** What a run through n8n's command line says before it waits for the running n8n to take up its publishes. */
const WAIT_LINE = 'Waiting 30 s: the running n8n takes up what its command line published on its own cycle (up to about 20 s).';
/** The calls of n8n's command line since the last publish: each moved the made-up clock on by a second. */
const callsSinceLastPublish = (f: CliFake) => {
  const calls = f.state().calls.map((c) => c.command);
  return calls.length - 1 - calls.lastIndexOf('publish:workflow');
};
/** Every file n8n's command line imported from: 0600, in a directory of 0700, and gone afterwards. */
function expectFilesGone(f: CliFake) {
  for (const i of f.state().inputs) {
    expect(i.fileMode).toBe('600');
    expect(i.dirMode).toBe('700');
    expect(existsSync(dirname(i.path)), i.path).toBe(false);
  }
}

describe("setup through n8n's own command line, with no API key", () => {
  const SITE: Cred = { id: 'c-site', name: 'RPA Site Login account', type: 'playwrightSiteLoginApi', data: { username: 'summit-ops', password: 'made-up-site-pw' } };
  const guide = (f: CliFake, ...more: string[]) => ['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com', ...more];

  it('first run: says which way and why; imports the signing key and the browser, picks the Site Login, imports and publishes the form, which answers', async () => {
    const f = await cliN8n({ credentials: [SITE] });
    const r = await run(guide(f, '--browser-url', 'ws://browser:3000/', '--site-login', 'RPA Site Login account', '--allow-private-network'), { ...f.env, RPA_BROWSER_TOKEN: BROWSER_TOKEN });
    expect(r.code, r.out).toBe(0);
    const lines = r.stdout.split('\n');
    expect(lines[0]).toBe("Setting up n8n for RPA through n8n's own command line: no API key is needed.");
    expect(lines[1]).toBe(`  Why this way: no API key was given, the command n8n is here, and it works on the database of the n8n that runs here (${join(f.home, '.n8n', 'database.sqlite')}).`);
    const s = f.state();
    const signing = s.credentials.find((c) => c.type === 'playwrightScriptSigningApi')!;
    const browser = s.credentials.find((c) => c.type === 'playwrightBrowserApi')!;
    expect(signing.data).toMatchObject({ keyType: 'ed25519', keyId: KEY_ID });
    const verify = s.credentials.find((c) => c.type === 'rpaStepVerifyApi')!;
    expect(verify.data).toEqual({ keys: { values: [{ keyId: KEY_ID, publicKey: publicOf(signing.data.privateKey), use: 'instance' }] } });
    expect(browser.data).toEqual({ mode: 'playwright', wsUrl: 'ws://browser:3000/', token: BROWSER_TOKEN, privateNetwork: true });
    expect(s.credentials.find((c) => c.id === 'c-site')!.data, 'never read or changed').toEqual(SITE.data);
    const [wf] = s.workflows.filter(besideForm);
    expect(wf.activeVersionId).toBe(wf.versionId);
    const node = (name: string) => wf.nodes.find((n: any) => n.name === name);
    expect(node('Sign steps').credentials).toEqual({
      playwrightScriptSigningApi: { id: signing.id, name: 'RPA Step Signing' }, playwrightSiteLoginApi: { id: 'c-site', name: 'RPA Site Login account' }, rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' },
    });
    expect(node('Import steps').credentials).not.toHaveProperty('playwrightScriptSigningApi');
    expect(node('Import steps').parameters.options.allowPrivateNetwork).toBe(true);
    expect(r.out).toContain('answered the form, after');
    expect(r.stdout).toContain('The import form is ready.\n');
    expect(r.stdout.trimEnd().split('\n').at(-1)).toBe(`  Address:    ${f.url}/form/rpa-import`);
    expect(r.out).not.toMatch(/API key you gave|Revoke/);
    // The same signing key line as the API key way.
    expect(r.stdout).toContain(`  Signing key: a key pair made by this run, Key ID ${KEY_ID}, fingerprint ${fingerprintOf(signing.data.privateKey)}.`);
    // Secrets: in no argument, not in the children's environment, files 0600 in 0700 and removed.
    for (const c of s.calls) {
      expect(c.secretsInEnv, c.command).toEqual([]);
      for (const a of c.args) for (const secret of [BROWSER_TOKEN, ...keyParts(signing.data.privateKey)]) expect(a).not.toContain(secret);
    }
    expect(s.inputs.length).toBeGreaterThanOrEqual(3);
    expectFilesGone(f);
    expectNoSecrets(r.out, [signing.data.secretKey, 'made-up-site-pw']);
  });

  it('a run that publishes waits once, until 30 s after its last publish, before its closing lines; a run that publishes nothing does not wait', async () => {
    const f = await cliN8n({ credentials: [SITE] });
    const first = await run(guide(f), f.env);
    expect(first.code, first.out).toBe(0);
    // Counted from the last publish: each call of n8n's command line since then took a second of the 30.
    const since = callsSinceLastPublish(f);
    expect(since).toBeGreaterThan(0);
    expect(since).toBeLessThan(30);
    expect(f.clock().slept).toEqual([30_000 - since * 1000]);
    expect(count(first.stdout, WAIT_LINE)).toBe(1);
    const shown = lines(first.stdout);
    const at = shown.indexOf(WAIT_LINE);
    expect(shown.slice(at, at + 3)).toEqual([WAIT_LINE, expect.stringMatching(/^Made /), 'The import form is ready.']);
    // A form changed on a second run: published again, and waited for again. Its changes are live when it says ready.
    const changed = await run(guide(f, '--site-login', 'RPA Site Login account'), f.env);
    expect(changed.code, changed.out).toBe(0);
    expect(changed.stdout).toContain('where it was empty');
    const sinceChanged = callsSinceLastPublish(f);
    expect(sinceChanged).toBeGreaterThan(0);
    expect(f.clock().slept).toEqual([30_000 - since * 1000, 30_000 - sinceChanged * 1000]);
    const shownChanged = lines(changed.stdout);
    const atChanged = shownChanged.indexOf(WAIT_LINE);
    expect(shownChanged.slice(atChanged, atChanged + 3)).toEqual([WAIT_LINE, expect.stringMatching(/^Changed the form /), 'The import form is ready.']);
    expect(changed.stdout).not.toContain('so wait that long before you use it');
    // Nothing to change: nothing published, so no wait and no line.
    const before = imports(f).length;
    const same = await run(guide(f, '--site-login', 'RPA Site Login account'), f.env);
    expect(same.code, same.out).toBe(0);
    expect(imports(f).length, 'nothing imported, nothing published').toBe(before);
    expect(same.stdout).not.toContain(WAIT_LINE);
    expect(f.clock().slept).toHaveLength(2);
    expect(same.stdout).toContain('The import form is ready.\n');
    // 30 s gone by since the last publish (here each call of n8n's command line takes 35 s): no wait and no line.
    const slow = await cliN8n();
    const late = await run(guide(slow), { ...slow.env, FAKE_N8N_CALL_MS: '35000' });
    expect(late.code, late.out).toBe(0);
    expect(callsSinceLastPublish(slow)).toBeGreaterThan(0);
    expect(late.stdout).not.toContain(WAIT_LINE);
    expect(late.stdout).toContain('The import form is ready.\n');
    expect(slow.clock().slept).toEqual([]);
  });

  it('a run that stops with an error does not wait, also after a publish', async () => {
    // The second publish fails: RPA: Approved steps is published, the form is not, and the run stops.
    const f = await cliN8n({ fail: 'publish:workflow#2' });
    const r = await run(guide(f), f.env);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('is in n8n but not published');
    expect(f.state().workflows.filter((w) => w.activeVersionId), 'one workflow published before the stop').toHaveLength(1);
    expect(r.out).not.toContain(WAIT_LINE);
    expect(f.clock().slept).toEqual([]);
  });

  it('the API key way never waits: n8n serves what its public API publishes at once', async () => {
    const fake = await n8n();
    const dir = mkdtempSync(join(tmpdir(), 'r16-clock-'));
    cliRoots.push(dir);
    const clockFile = join(dir, 'clock.json');
    const r = await run(setup(fake.url), { ...ENV, N8N_RPA_SETUP_TEST_CLOCK: clockFile });
    expect(r.code, r.out).toBe(0);
    expect(formsOf(fake)[0].active).toBe(true);
    expect(r.out).not.toContain(WAIT_LINE);
    expect(r.stdout).toContain('The import form is ready.\n');
    expect(existsSync(clockFile), 'nothing waited on the clock').toBe(false);
  });

  it("again: nothing imported or replaced, no question: its project is n8n's owner's, named by n8n's own tables", async () => {
    const f = await cliN8n({ credentials: [SITE] });
    const first = await run(guide(f, '--site-login', 'RPA Site Login account'), f.env);
    expect(first.code, first.out).toBe(0);
    expect(first.stdout.split('\n')[2]).toBe('  Your project: n8n\'s owner\'s personal project "Own Er <owner@example.com>" (id P-owner), where n8n\'s command line puts what it imports.');
    const key = cliCreds(f).find((c) => c.type === 'playwrightScriptSigningApi')!;
    const before = imports(f).length;
    const again = await run(['setup', '--verbose', '--url', f.url, '--site-login', 'RPA Site Login account'], f.env);
    expect(again.code, again.out).toBe(0);
    expect(imports(f).length, 'nothing imported, nothing published').toBe(before);
    const after = cliCreds(f).find((c) => c.id === key.id)!;
    expect(after.data.secretKey).toBe(key.data.secretKey);
    expect(after.updatedAt).toBe(key.updatedAt);
    expect(again.out).toMatch(/reused +credential "RPA Step Signing" .*its key stays as it is/);
    expect(again.out).toMatch(/reused +workflow "RPA: Import and approve a bot"/);
    expect(again.stdout).toContain('The import form is ready.');
    // The approver of a first run without --approver: n8n's owner, from its user table.
    const fresh = await cliN8n();
    const own = await run(['setup', '--verbose', '--url', fresh.url], fresh.env);
    expect(own.out).toContain("approver owner@example.com: n8n's owner (another with --approver)");
    expectFilesGone(f);
  });

  it('ownership from n8n\'s tables: a credential only shared into the owner\'s project, and a form another user owns, are never taken; --reuse-project-credentials does not widen that', async () => {
    // Another user's "RPA Step Signing", shared into the owner's project; another user's form of the template's name.
    const THEIRS: Cred & { sharedWith: string[] } = { id: 'c-theirs', name: 'RPA Step Signing', type: 'playwrightScriptSigningApi', data: { secretKey: 'made-up-key-of-another-user-0123456789' }, projectId: 'P-other', sharedWith: ['P-owner'] };
    const tpl = template();
    const FORM = { id: 'w-theirs', name: 'RPA: Import and approve a bot', nodes: tpl.nodes, connections: tpl.connections, settings: {}, versionId: 'v0', activeVersionId: null, projectId: 'P-other' };
    for (const extra of [[], ['--reuse-project-credentials']]) {
      const f = await cliN8n({ credentials: [THEIRS], workflows: [FORM] });
      const r = await run(guide(f, ...extra), f.env);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain('left alone credential "RPA Step Signing" (playwrightScriptSigningApi, id c-theirs): it belongs to another project or user, so it is not used');
      expect(r.out).toContain('left alone workflow "RPA: Import and approve a bot" (id w-theirs): it belongs to another project or user, so it is not used');
      const s = f.state();
      const mine = s.credentials.find((c) => c.type === 'playwrightScriptSigningApi' && c.id !== 'c-theirs')!;
      expect(mine.projectId).toBe('P-owner');
      const made = s.workflows.filter(besideForm).find((w) => w.id !== 'w-theirs');
      expect(made.projectId).toBe('P-owner');
      expect(made.nodes.find((n: any) => n.name === 'Sign steps').credentials.playwrightScriptSigningApi.id).toBe(mine.id);
      expect(s.credentials.find((c) => c.id === 'c-theirs')!.data.secretKey).toBe(THEIRS.data.secretKey);
      expect(s.workflows.find((w) => w.id === 'w-theirs').activeVersionId).toBeNull();
      expect(r.out).not.toMatch(/Is that your|Use these\?/);
    }
  });

  it("--project-id names another project: what it holds goes through the shared project's question, as on the API key way", async () => {
    const OTHERS: Cred = { id: 'c-o', name: 'RPA Step Signing', type: 'playwrightScriptSigningApi', data: { secretKey: 'made-up-other-key-0123456789abcdef' }, projectId: 'P-other' };
    const f = await cliN8n({ credentials: [OTHERS] });
    const no = await run(guide(f, '--project-id', 'P-other'), f.env);
    expect(no.code, no.out).toBe(0);
    expect(no.out).toContain('  Your project: "Oth Er <other@example.com>" (id P-other), as --project-id says.');
    expect(no.out).toMatch(/The project "Oth Er <other@example\.com>" \(id P-other\) is shared/);
    expect(no.out).toContain('Not used: without a terminal they are used only with --reuse-project-credentials.');
    const g = await cliN8n({ credentials: [OTHERS] });
    const yes = await run(guide(g, '--project-id', 'P-other', '--reuse-project-credentials'), g.env);
    expect(yes.code, yes.out).toBe(0);
    expect(yes.out).toMatch(/reused +credential "RPA Step Signing" \(id c-o\)/);
    const bad = await run(guide(g, '--project-id', 'P-nope'), g.env);
    expect(bad.code).toBe(2);
    expect(bad.out).toContain('--project-id: n8n has no project with the id P-nope.');
  });

  it('never the wrong database: another HOME, another user, the file not open, several n8n: refused before any call; --no-api-key stops, else the API key way', async () => {
    const cases: [NonNullable<Parameters<typeof cliN8n>[0]>, Record<string, string>, RegExp][] = [
      [{}, { HOME: '/tmp/another-home' }, /the running n8n and n8n's command line here would differ in HOME/],
      [{ uid: 4321 }, {}, /n8n runs here as another user \(user id 4321\) than this command/],
      [{ dbOpen: false }, {}, /the running n8n does not have .*database\.sqlite open, so n8n's command line here would use another database/],
      [{ processes: 2 }, {}, /2 n8n processes run here/],
      [{ environ: { DB_SQLITE_DATABASE: 'other.sqlite' } }, {}, /would differ in DB_SQLITE_DATABASE/],
      [{ environ: { EXECUTIONS_MODE: 'queue' } }, { EXECUTIONS_MODE: 'queue' }, /n8n runs in queue mode, and the way through n8n's command line is not built for queue mode/],
    ];
    for (const [options, env, why] of cases) {
      const f = await cliN8n(options);
      const e = { ...f.env, ...env };
      const strict = await run(['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com', '--no-api-key'], e);
      expect(strict.code, strict.out).toBe(2);
      expect(strict.out).toMatch(why);
      expect(strict.out).toContain("--no-api-key: n8n's command line cannot be used here");
      expect(strict.out).toContain("Run this as n8n's user where n8n runs, with n8n's settings");
      const fallback = await run(['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com'], e);
      expect(fallback.code).toBe(2);
      expect(fallback.out.split('\n')[0]).toMatch(/^This run uses an n8n API key, because .*Where n8n runs, as n8n's user, it needs none\.$/);
      expect(fallback.out).toMatch(/No API key: set N8N_API_KEY/);
      expect(f.state().calls, 'n8n\'s command line never ran').toEqual([]);
    }
  });

  it('n8n still starting in its container (no n8n yet, or its database not open yet): waits up to 60 s, then says so and sends nobody to make an API key', async () => {
    const STARTING = 'n8n is still starting here: this command waits up to 60 s for it.';
    const STILL = 'n8n is still starting here, 60 s after this command began. Run this command again once n8n has started. Nothing was changed.';
    for (const options of [{ processes: 0, container: true }, { dbOpen: false, container: true }]) {
      for (const extra of [[], ['--no-api-key']]) {
        const f = await cliN8n(options);
        const r = await run(['setup', '--url', f.url, '--approver', 'ops@example.com', ...extra], f.env);
        expect(r.code, r.out).toBe(2);
        expect(r.out.split('\n')[0], JSON.stringify(options)).toBe(STARTING);
        expect(r.out).toContain(STILL);
        expect(r.out).toMatch(/What this command saw last: (no running n8n is visible here|the running n8n does not have .+ open, so n8n's command line here would use another database)\./);
        expect(r.out).not.toMatch(/API key|N8N_API_KEY|Settings → n8n API/);
        // Every 2 s on the run's clock, 60 s in all; n8n's command line never ran.
        expect(f.clock().slept.every((ms) => ms === 2000)).toBe(true);
        expect(f.clock().slept.reduce((a, b) => a + b, 0)).toBe(60_000);
        expect(f.state().calls).toEqual([]);
      }
    }
    // Outside n8n's container nothing is taken for a start: no n8n is the API key way at once, as before.
    const away = await cliN8n({ processes: 0 });
    const r = await run(['setup', '--url', away.url, '--approver', 'ops@example.com'], away.env);
    expect(r.code).toBe(2);
    expect(r.out.split('\n')[0]).toBe("This run uses an n8n API key, because no running n8n is visible here. Where n8n runs, as n8n's user, it needs none.");
    expect(r.out).not.toContain(STARTING);
    expect(away.clock().slept).toEqual([]);
    // In the container with an n8n of another kind running (a worker): not a start either.
    const worker = await cliN8n({ processes: 0, container: true });
    const pdir = join(worker.env.N8N_RPA_SETUP_TEST_PROC, '77');
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, 'cmdline'), 'n8n worker\0');
    const w = await run(['setup', '--url', worker.url, '--approver', 'ops@example.com'], worker.env);
    expect(w.out).not.toContain(STARTING);
    expect(w.out.split('\n')[0]).toMatch(/^This run uses an n8n API key, because no running n8n is visible here\./);
  });

  it('n8n running but not answering yet at its address: waits for it, says so once, then goes on', async () => {
    const f = await cliN8n({ healthzLost: 3 });
    const r = await run(['setup', '--url', f.url, '--approver', 'ops@example.com'], f.env);
    expect(r.code, r.out).toBe(0);
    expect(count(r.stdout, 'n8n is still starting here: this command waits up to 60 s for it.')).toBe(1);
    expect(f.clock().slept.slice(0, 3)).toEqual([2000, 2000, 2000]);
    expect(r.stdout).toContain('The import form is ready.\n');
  });

  it('--api-key takes the API key way where the command line could be used; no n8n command: the API key way, and why', async () => {
    const f = await cliN8n();
    const forced = await run(['setup', '--verbose', '--url', f.url, '--api-key'], f.env);
    expect(forced.out.split('\n')[0]).toBe('This run uses an n8n API key: --api-key was given.');
    expect(f.state().calls).toEqual([]);
    const none = await run(['setup', '--verbose', '--url', f.url, '--no-api-key'], { ...f.env, PATH: dirname(process.execPath) });
    expect(none.code).toBe(2);
    expect(none.out).toContain("--no-api-key: n8n's command line cannot be used here: the command n8n is not here.");
    const both = await run(['setup', '--verbose', '--api-key', '--no-api-key'], f.env);
    expect(both.out).toContain('Give --api-key or --no-api-key, not both.');
  });

  it('the RPA node not installed in n8n\'s folder: stops before any import', async () => {
    const f = await cliN8n({ noPackage: true });
    const r = await run(guide(f), f.env);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/The RPA node is not installed in n8n's folder/);
    expect(imports(f)).toEqual([]);
  });

  it('an import that fails: the file is removed all the same, the reason is said, and nothing is published', async () => {
    const f = await cliN8n({ fail: 'import:credentials' });
    const r = await run(guide(f), f.env);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Could not create the credential "RPA Step Signing" \(n8n's command line did not import the credential "RPA Step Signing" \(.*made-up failure\)\)/);
    expect(f.state().calls.some((c) => c.command === 'publish:workflow')).toBe(false);
    expect(cliForms(f)).toEqual([]);
    expectFilesGone(f);
  });

  it("a Windows machine: tested here with the installed node's own test; a new line for one there is tested here before it replaces the old one", async () => {
    const f = await cliN8n();
    const r = await run(guide(f), { ...f.env, RPA_CONNECTION_LINE: LINE });
    expect(r.code, r.out).toBe(0);
    const runner = cliCreds(f).find((c) => c.type === 'rpaDesktopRunnerApi')!;
    expect(runner.data.connectionLine).toBe(LINE);
    expect(r.out).toContain(`testing  credential "RPA Desktop Runner" (id ${runner.id}): this computer connects to the Windows machine with the RPA node's own test (up to a minute)`);
    expect(r.out).toContain(`The Windows machine is connected. The test said: ${RUNNER_CONNECTED}.`);
    for (const c of f.state().calls) expect(c.secretsInEnv).toEqual([]);
    const QUESTION = /Is the line for rpa\.example\.com:8765 another Windows machine \(a\), or a new line for "RPA Desktop Runner" \(s\)\? Enter changes nothing: /;
    const no = await runAtTerminal(guide(f), { ...f.env, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, '']]);
    expect(no.code, no.out).toBe(0);
    expect(cliCreds(f).find((c) => c.id === runner.id)!.data.connectionLine).toBe(LINE);
    const yes = await runAtTerminal(guide(f), { ...f.env, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, 's']]);
    expect(yes.code, yes.out).toBe(0);
    expect(cliCreds(f).find((c) => c.id === runner.id)!.data.connectionLine).toBe(NEW_LINE);
    expect(f.probes()).toEqual(['win-1.example.internal:8765', 'rpa.example.com:8765', 'rpa.example.com:8765']);
    expectFilesGone(f);
    expectNoSecrets(r.out + no.out + yes.out, [NEW_LINE, NEW_TOKEN]);
  });

  it('through the command line: a form it made that differs is updated in place, by its id, and published again', async () => {
    const f = await cliN8n();
    expect((await run(guide(f), f.env)).code).toBe(0);
    const s = f.state();
    const [wf] = s.workflows.filter(besideForm);
    wf.nodes.push({ id: 'n1', name: 'Sticky Note', type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [0, 0], parameters: { content: 'x' } });
    writeFileSync(f.stateFile, JSON.stringify(s));
    const QUESTION = /Update this form to this version\? \(y\/N\) /;
    const no = await runAtTerminal(guide(f), f.env, [[QUESTION, 'n']]);
    expect(no.code, no.out).toBe(0);
    expect(no.out).toContain('It is published, and answers at');
    expect(cliForms(f)[0].nodes.some((n: any) => n.name === 'Sticky Note')).toBe(true);
    const yes = await runAtTerminal(guide(f), f.env, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    const [after] = cliForms(f);
    expect(after.id).toBe(wf.id);
    expect(after.nodes.some((n: any) => n.name === 'Sticky Note')).toBe(false);
    expect(after.activeVersionId).toBe(after.versionId);
    expect(yes.out).toContain(`${WAIT_LINE}\n`);
    expect(yes.out).toContain('The import form is ready.\n');
    expect(cliForms(f)).toHaveLength(1);
  });
});

describe('the RPA Step Signing and the RPA Browser are found by their type, whatever their name', () => {
  // As 0.1.0's guides had people make them: n8n names a credential made by hand "<type> account".
  const KEY_010: Cred = { id: 'c-010', name: 'RPA Step Signing account', type: 'playwrightScriptSigningApi', data: { secretKey: 'a1'.repeat(32) } };
  const KEY_2: Cred = { id: 'c-two', name: 'Second key', type: 'playwrightScriptSigningApi', data: { secretKey: 'b2'.repeat(32) } };
  const BROWSER_010: Cred = { id: 'c-b010', name: 'RPA Browser account', type: 'playwrightBrowserApi', data: { mode: 'playwright', wsUrl: 'ws://browser:3000/', token: BROWSER_TOKEN } };
  const BROWSER_2: Cred = { id: 'c-b2', name: 'Lab browser', type: 'playwrightBrowserApi', data: { mode: 'playwright', wsUrl: 'ws://lab:3000/', token: BROWSER_TOKEN } };
  const signOn = (wf: Wf) => wf.nodes.find((n) => n.name === 'Sign steps').credentials.playwrightScriptSigningApi;
  const browserOn = (wf: Wf) => wf.nodes.find((n) => n.name === 'Import steps').credentials?.playwrightBrowserApi;
  const QUESTION = /Which one should this run use\? Type its number \(1 to 2\), or press Enter to stop: /;
  const withBrowser = (url: string, ...more: string[]) => setup(url, '--browser-url', 'ws://browser:3000/', ...more);
  const BROWSER_ENV = { ...ENV, RPA_BROWSER_TOKEN: BROWSER_TOKEN };

  it("a key named as 0.1.0 named it is reused, and so is the RPA Browser: nothing new is made, and the closing lines name the key", async () => {
    const fake = await n8n({ credentials: [KEY_010, BROWSER_010] });
    const r = await run(withBrowser(fake.url), BROWSER_ENV);
    expect(r.code, r.out).toBe(0);
    expect(credsOf(fake).map((c) => c.id), 'no credential made').toEqual(['c-010', 'c-b010']);
    expect(r.stdout).toContain('reused   credential "RPA Step Signing account" (id c-010): its key stays as it is');
    expect(r.stdout).toContain('reused   credential "RPA Browser account" (id c-b010): its address and token change only when you say so at a terminal');
    const [wf] = formsOf(fake);
    expect(signOn(wf)).toEqual({ id: 'c-010', name: 'RPA Step Signing account' });
    // Import steps passes on no signing key; the project has no RPA Step Verification to pass on, and the run says so.
    expect(r.stdout).toContain('  No RPA Step Verification: this run makes one only beside a key pair it makes');
    expect(wf.nodes.find((n) => n.name === 'Import steps').credentials).toEqual({
      playwrightBrowserApi: { id: 'c-b010', name: 'RPA Browser account' },
    });
    expect(r.stdout).toContain('  Signing key: in "RPA Step Signing account" (id c-010), made earlier and kept in n8n, which does not show it again.');
    expect(fake.state.requests.some((q) => q.method === 'PATCH')).toBe(false);
    expectNoSecrets(r.out, [KEY_010.data.secretKey]);
  });

  it('none in the project: one is made, as before', async () => {
    const fake = await n8n({ credentials: [{ ...KEY_010, projectId: 'P-other' }] });
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    const made = credsOf(fake).find((c) => c.id !== 'c-010')!;
    expect(made).toMatchObject({ name: 'RPA Step Signing', projectId: HOME });
    expect(signOn(formsOf(fake)[0]).id).toBe(made.id);
  });

  it('one only shared into the project is never used, whatever its name: it is said, and the project gets its own', async () => {
    const fake = await n8n({ credentials: [{ ...KEY_010, projectId: 'P-other', sharedWith: [HOME] }] });
    const r = await run(setup(fake.url, '--reuse-project-credentials'), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.stdout).toContain('left alone credential "RPA Step Signing account" (playwrightScriptSigningApi, id c-010): it belongs to another project or user, so it is not used');
    expect(signOn(formsOf(fake)[0]).id).not.toBe('c-010');
    expect(credsOf(fake).find((c) => c.id === 'c-010')!.data.secretKey).toBe(KEY_010.data.secretKey);
  });

  it('two keys: never a guess. Without a terminal it stops and names --signing-key; at a terminal it asks; --signing-key picks by name', async () => {
    const fake = await n8n({ credentials: [KEY_010, KEY_2] });
    const piped = await run(setup(fake.url), ENV);
    expect(piped.code, piped.out).toBe(2);
    expect(piped.out).toContain('Your project has several RPA Step Signing credentials, "RPA Step Signing account" (id c-010), "Second key" (id c-two), and this command does not pick one by guess: bots signed with one key do not run with another. Name the one your bots were approved with: --signing-key "<its name>". Nothing was changed.');
    // No workflow told the project, so the run learned it from a workflow it made first: removed again.
    const nothingLeft = () => {
      expect(formsOf(fake)).toEqual([]);
      expect(credsOf(fake).map((c) => c.id)).toEqual(['c-010', 'c-two']);
    };
    nothingLeft();
    // Enter, or an answer that is not one of the numbers: it stops, and nothing is made.
    for (const answer of ['', '3', 'yes']) {
      const stop = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, answer]]);
      expect(stop.code, stop.out).toBe(1);
      expect(stop.out).toContain('Nothing was changed.');
    }
    nothingLeft();
    const asked = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, '2']]);
    expect(asked.code, asked.out).toBe(0);
    expect(asked.out).toContain('Your project has 2 RPA Step Signing credentials:\n  1. "RPA Step Signing account" (id c-010)\n  2. "Second key" (id c-two)\nBots signed with one key do not run with another: pick the one your bots were approved with.');
    expect(signOn(formsOf(fake)[0]).id).toBe('c-two');
    const other = await n8n({ credentials: [KEY_010, KEY_2] });
    const named = await run(setup(other.url, '--signing-key', 'RPA Step Signing account'), ENV);
    expect(named.code, named.out).toBe(0);
    expect(signOn(formsOf(other)[0])).toEqual({ id: 'c-010', name: 'RPA Step Signing account' });
    expect(credsOf(other)).toHaveLength(2);
    // A name the project has no key of: it stops, listing the project's keys. A name this command gives to another credential is refused.
    const wrong = await run(setup(other.url, '--signing-key', 'RPA Step Signing (old)'), ENV);
    expect(wrong.code).toBe(2);
    expect(wrong.out).toContain('No RPA Step Signing credential named "RPA Step Signing (old)" in your project. Your project\'s: "RPA Step Signing account" (id c-010), "Second key" (id c-two). Give its name as n8n shows it. Nothing was changed.');
    const own = await run(setup(other.url, '--signing-key', 'RPA Browser'), ENV);
    expect(own.code).toBe(2);
    expect(own.out).toContain('--signing-key must be the name of an RPA Step Signing credential as n8n shows it');
    expectNoSecrets(piped.out + asked.out + named.out, [KEY_010.data.secretKey, KEY_2.data.secretKey]);
  });

  it('--replace-signing-key replaces the key it found, whatever its name, only after REPLACE: the credential keeps its id and name', async () => {
    const fake = await n8n({ credentials: [KEY_010] });
    const no = await run(setup(fake.url, '--replace-signing-key'), ENV);
    expect(no.code).toBe(2);
    expect(no.out).toContain('--replace-signing-key needs you at a terminal, to type REPLACE.');
    // Enter at the question for the 0.2 key: none goes into the new RPA Step Verification.
    const yes = await runAtTerminal(setup(fake.url, '--replace-signing-key'), ENV, [[/Type REPLACE/, 'REPLACE'], [/The 0\.2 signing key, for the Legacy HMAC Key/, '']]);
    expect(yes.code, yes.out).toBe(0);
    // The key pair replaces the HMAC key in place; its public key goes into a new RPA Step Verification.
    expect(credsOf(fake).map((c) => c.type)).toEqual(['playwrightScriptSigningApi', 'rpaStepVerifyApi']);
    const [key, verify] = credsOf(fake);
    expect(key).toMatchObject({ id: 'c-010', name: 'RPA Step Signing account', data: { keyType: 'ed25519', keyId: KEY_ID } });
    expect(key.data).not.toHaveProperty('secretKey');
    expect(verify.data).toEqual({ keys: { values: [{ keyId: KEY_ID, publicKey: publicOf(key.data.privateKey), use: 'instance' }] } });
    expect(JSON.parse(fake.state.requests.find((q) => q.method === 'PATCH')!.body).name).toBe('RPA Step Signing account');
    for (const part of keyParts(key.data.privateKey)) expect(yes.out).not.toContain(part);
    expect(yes.out).not.toContain(KEY_010.data.secretKey);
  });

  it('two RPA Browsers: asked at a terminal; without one, --browser-url stops, else none is picked unless the form found uses one', async () => {
    const fake = await n8n({ credentials: [KEY_010, BROWSER_010, BROWSER_2] });
    const stop = await run(withBrowser(fake.url), BROWSER_ENV);
    expect(stop.code, stop.out).toBe(2);
    expect(stop.out).toContain('Your project has several RPA Browser credentials, "Lab browser" (id c-b2), "RPA Browser account" (id c-b010), and this command does not pick one by guess. Run this at a terminal to pick one, or delete the ones you do not use in n8n. Nothing was changed.');
    expect(formsOf(fake)).toEqual([]);
    expect(credsOf(fake)).toHaveLength(3);
    const none = await run(setup(fake.url), ENV);
    expect(none.code, none.out).toBe(0);
    expect(none.stdout).toContain('not picked: your project has several RPA Browser credentials, "Lab browser" (id c-b2), "RPA Browser account" (id c-b010), and without a terminal this run picks none. Pick one on "Import steps" in n8n.');
    expect(browserOn(formsOf(fake)[0])).toBeUndefined();
    const asked = await n8n({ credentials: [KEY_010, BROWSER_010, BROWSER_2] });
    // Sorted by name: "Lab browser" is 1 on both ways in.
    // Then the picked one's address and token: Enter keeps them.
    const t = await runAtTerminal(withBrowser(asked.url), BROWSER_ENV, [[QUESTION, '1'], [/Replace its address and token with ws:\/\/browser:3000\/ .*\(y\/N\) /, '']]);
    expect(t.code, t.out).toBe(0);
    expect(browserOn(formsOf(asked)[0])).toEqual({ id: 'c-b2', name: 'Lab browser' });
    // Run again without a terminal: the form uses "Lab browser", which this run keeps; nothing asked, nothing made.
    const again = await run(withBrowser(asked.url), BROWSER_ENV);
    expect(again.code, again.out).toBe(0);
    expect(again.stdout).toMatch(/reused +workflow "RPA: Import and approve a bot"/);
    expect(credsOf(asked)).toHaveLength(3);
  });

  it("through n8n's command line: the same keys found by type; two stop without a terminal; --signing-key picks", async () => {
    const f = await cliN8n({ credentials: [KEY_010, BROWSER_010] });
    const r = await run(['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com', '--browser-url', 'ws://browser:3000/'], { ...f.env, RPA_BROWSER_TOKEN: BROWSER_TOKEN });
    expect(r.code, r.out).toBe(0);
    expect(cliCreds(f).map((c) => c.id), 'nothing imported').toEqual(['c-010', 'c-b010']);
    expect(r.stdout).toContain('reused   credential "RPA Step Signing account" (id c-010): its key stays as it is');
    expect(r.stdout).toContain('reused   credential "RPA Browser account" (id c-b010)');
    const [wf] = cliForms(f);
    expect(signOn(wf)).toEqual({ id: 'c-010', name: 'RPA Step Signing account' });
    expect(r.stdout).toContain('  Signing key: in "RPA Step Signing account" (id c-010), made earlier');
    const g = await cliN8n({ credentials: [KEY_010, KEY_2] });
    const stop = await run(['setup', '--verbose', '--url', g.url, '--approver', 'ops@example.com'], g.env);
    expect(stop.code, stop.out).toBe(2);
    expect(stop.out).toContain('--signing-key "<its name>". Nothing was changed.');
    expect(imports(g)).toEqual([]);
    const picked = await run(['setup', '--verbose', '--url', g.url, '--approver', 'ops@example.com', '--signing-key', 'Second key'], g.env);
    expect(picked.code, picked.out).toBe(0);
    expect(signOn(cliForms(g)[0]).id).toBe('c-two');
    // Shared into the owner's project by another user, named as 0.1.0 named it: left alone, the project gets its own.
    const h = await cliN8n({ credentials: [{ ...KEY_010, projectId: 'P-other', sharedWith: ['P-owner'] }] });
    const shared = await run(['setup', '--verbose', '--url', h.url, '--approver', 'ops@example.com'], h.env);
    expect(shared.code, shared.out).toBe(0);
    expect(shared.out).toContain('left alone credential "RPA Step Signing account" (playwrightScriptSigningApi, id c-010): it belongs to another project or user, so it is not used');
    expect(signOn(cliForms(h)[0]).id).not.toBe('c-010');
    expectFilesGone(f);
  });
});

describe('a form RPA 0.1.0 made is brought up to date, never blamed on the person', () => {
  /** 0.1.0's template as the v0.1.0 tag has it, with what its "Set once" note had people pick. */
  const SHIPPED_010 = JSON.parse(readFileSync(new URL('./fixtures/template-0.1.0-5-import-a-bot.json', import.meta.url), 'utf8'));
  const KEY_010: Cred = { id: 'c-010', name: 'RPA Step Signing account', type: 'playwrightScriptSigningApi', data: { secretKey: 'c3'.repeat(32) } };
  const BROWSER_010: Cred = { id: 'c-b010', name: 'RPA Browser account', type: 'playwrightBrowserApi', data: { mode: 'playwright', wsUrl: 'ws://browser:3000/', token: BROWSER_TOKEN } };
  const SITE_010: Cred = { id: 'c-s010', name: 'RPA Site Login account', type: 'playwrightSiteLoginApi', data: { username: 'u', password: 'made-up-site-pw' } };
  const LOGIN_010: Cred = { id: 'c-l010', name: 'Import form login', type: 'httpBasicAuth', data: { user: 'importer', password: 'made-up-form-pw' } };
  const MODEL: Cred = { id: 'c-model', name: 'Anthropic account', type: 'anthropicApi', data: { apiKey: 'made-up-model-key' } };
  const CREDS = [KEY_010, BROWSER_010, SITE_010, LOGIN_010, MODEL];
  const ref = (c: Cred) => ({ id: c.id, name: c.name });
  const QUESTION = /Update this form to this version\? \(y\/N\) /;
  function form010(change?: (nodes: any[], wf: any) => void): Wf {
    const t = structuredClone(SHIPPED_010);
    const nodes = t.nodes.map((n: any) => {
      if (/\.(formTrigger|form)$/.test(n.type)) n.webhookId = `0a1b2c3d-0000-4000-8000-${String(n.id).slice(-12)}`;
      if (n.name === 'Import a bot') n.credentials = { httpBasicAuth: ref(LOGIN_010) };
      if (n.name === 'Import steps') {
        n.credentials = { playwrightBrowserApi: ref(BROWSER_010), playwrightSiteLoginApi: ref(SITE_010) };
        n.parameters.options = { allowPrivateNetwork: true };
      }
      if (n.name === 'Chat model') {
        n.credentials = { anthropicApi: ref(MODEL) };
        n.disabled = true;
      }
      if (n.name === 'Approve steps') n.parameters.workflowId = { __rl: true, mode: 'list', value: 'w-t3-010', cachedResultName: SHIPPED_WORKFLOWS.approveByEmail.was };
      return n;
    });
    // Named as 0.1.0 named it: the update gives it this version's name.
    const wf: Wf = { id: 'w-010', name: OLD_FORM, active: true, versionId: 'v-010', nodes, connections: t.connections, settings: { executionOrder: 'v1' } };
    change?.(wf.nodes, wf);
    return wf;
  }
  const n = (wf: { nodes: any[] }, name: string) => wf.nodes.find((x) => x.name === name);

  it('setup/template-010.mts holds 0.1.0\'s template: every node but the sticky notes, and the connections (and the v0.1.0 tag, where the repository has it)', () => {
    const shipped = { nodes: SHIPPED_010.nodes.filter((x: any) => !/stickyNote$/.test(x.type)).map(({ name, type, typeVersion, parameters }: any) => ({ name, type, typeVersion, parameters })), connections: SHIPPED_010.connections };
    expect(TEMPLATE_010).toEqual(shipped);
    let tagged: string | undefined;
    try {
      tagged = execFileSync('git', ['show', 'v0.1.0:packages/n8n-nodes-rpa/templates/5-import-a-bot.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      tagged = undefined; // a checkout without the tag (a shallow clone)
    }
    if (tagged !== undefined) expect(JSON.parse(tagged)).toEqual(SHIPPED_010);
  });

  it('without a terminal: says it was made by RPA 0.1.0, that nothing was changed by hand, never "undo that change"; nothing written', async () => {
    const fake = await n8n({ credentials: CREDS, workflows: [form010()] });
    const before = JSON.stringify(formsOf(fake));
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`The form "${OLD_FORM}" (id w-010) was made by RPA 0.1.0, from its template "${OLD_FORM}", and differs from this version's template:`);
    expect(r.out).toContain('  Changed by hand since:     nothing. It is the form 0.1.0 made, with what you set in it.');
    expect(r.out).toContain('  At an older node version:  "Import a bot", "Import steps"');
    expect(r.out).toContain('  Lost with it: the node "Chat model", which the template does not have.');
    expect(r.out).toContain('imports are then approved and signed on this form, with your project\'s RPA Step Signing key, "RPA Step Signing account" (id c-010). It keeps');
    expect(r.out).toContain('Not updated: without a terminal this command does not ask. To update it, run this command again at a terminal and answer y.');
    expect(r.out).not.toMatch(/undo that change|differs from the template:/);
    expect(JSON.stringify(formsOf(fake))).toBe(before);
    expect(fake.posts()).toEqual([]);
    expect(credsOf(fake)).toHaveLength(CREDS.length);
  });

  it('y at a terminal, with --form-login basic: updated in place with its Basic Auth login, address and credentials; Sign steps signs with the 0.1.0 key for its Site Login; nothing new made', async () => {
    const fake = await n8n({ credentials: CREDS, workflows: [form010()] });
    // Then the 0.1.0 RPA Browser's address and token are kept: Enter.
    const yes = await runAtTerminal(basicSetup(fake.url, '--browser-url', 'ws://browser:3000/', '--allow-private-network'), { ...ENV, RPA_BROWSER_TOKEN: BROWSER_TOKEN }, [[QUESTION, 'y'], [/Replace its address and token with ws:\/\/browser:3000\/ .*\(y\/N\) /, '']]);
    expect(yes.out).toContain('  It keeps its sign-in, Basic Auth, with its login.');
    expect(yes.code, yes.out).toBe(0);
    expect(credsOf(fake).map((c) => c.id), 'no credential made: no second key, no second browser, no form login').toEqual(CREDS.map((c) => c.id));
    expect(formsOf(fake)).toHaveLength(1);
    const [after] = formsOf(fake);
    expect(after).toMatchObject({ id: 'w-010', name: 'RPA: Import and approve a bot', active: true });
    expect(after.nodes.map((x) => x.name).sort()).toEqual(template().nodes.map((x: any) => x.name).sort());
    expect(after.connections).toEqual(template().connections);
    // Its sign-in and login, its address (the webhook id, no Form Path) and title, as 0.1.0 set them.
    expect(n(after, 'Import a bot')).toMatchObject({ webhookId: n(form010(), 'Import a bot').webhookId, credentials: { httpBasicAuth: ref(LOGIN_010) }, parameters: { authentication: 'basicAuth', formTitle: 'Import a bot' } });
    expect(n(after, 'Import a bot').parameters.options?.path).toBeUndefined();
    expect(n(after, 'Import steps').typeVersion).toBe(2);
    // Import steps passes on no signing key (it never did read it): only RPA Step Verification, which this project does not have.
    expect(n(after, 'Import steps').credentials).toEqual({ playwrightBrowserApi: ref(BROWSER_010), playwrightSiteLoginApi: ref(SITE_010) });
    expect(n(after, 'Import steps').parameters.options.allowPrivateNetwork).toBe(true);
    expect(n(after, 'Sign steps').credentials).toEqual({ playwrightScriptSigningApi: ref(KEY_010), playwrightSiteLoginApi: ref(SITE_010) });
    expect(n(after, 'Sign steps').parameters.approverAllowlist).toBe('ops@example.com');
    expect(n(after, 'Approve steps').parameters.workflowId.value).toBe('w-t3-010');
    expect(yes.out).toContain(`updated  workflow "${OLD_FORM}" (id w-010): its nodes and connections are this version's template, with what you set kept`);
    // Its name up to 0.2.0 becomes this version's in the same write, said in one line, and the question said so.
    expect(yes.out).toContain('the workflow picked on Approve steps and whether that node is on, and the workflow\'s id (its name becomes "RPA: Import and approve a bot").');
    expect(count(yes.out, `Renamed the form "${OLD_FORM}" (id w-010) to "RPA: Import and approve a bot", its name from this version on.`)).toBe(1);
    expect(yes.out).toContain('         its new node "Sign steps" signs with "RPA Step Signing account" (id c-010), for the Site Login "RPA Site Login account" (id c-s010); approver ops@example.com. Imports are approved on this form now (Settings → approval).');
    expect(yes.out).toContain('reused   credential "RPA Step Signing account" (id c-010): its key stays as it is');
    expect(yes.out).toContain(`  Address:    ${fake.url}/form/${n(after, 'Import a bot').webhookId}`);
    expect(yes.out).toContain('reused   credential "Import form login" (id c-l010): its password was made earlier and stays as it is');
    expect(yes.out).toContain('  Sign-in:    Basic Auth, with the user name and password in "Import form login" (id c-l010), as before. n8n does not show the password again.');
    expect(yes.out).toContain('Next: open the address below (with the host and port you open n8n with, if they differ) and sign in with the user name and password of that credential.');
    expect(yes.out).toContain('  Signing key: in "RPA Step Signing account" (id c-010), made earlier');
    expect(yes.out).toContain('The import form is ready.');
    expectNoSecrets(yes.out, [KEY_010.data.secretKey, 'made-up-form-pw', 'made-up-site-pw', 'made-up-model-key']);
    // Run again: it matches now, nothing asked or made. A new password is not set on a login this command did not make.
    const again = await run(basicSetup(fake.url), ENV);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toMatch(/reused +workflow "RPA: Import and approve a bot" \(id w-010\): it matches the template/);
    expect(credsOf(fake)).toHaveLength(CREDS.length);
    const password = await run(basicSetup(fake.url, '--new-form-password'), ENV);
    expect(password.code).toBe(2);
    expect(password.out).toContain('--new-form-password sets a new password only on the form login this command made, "RPA import form". The form uses "Import form login" (id c-l010): change its password in n8n. Nothing was changed.');
    expect(credsOf(fake).find((c) => c.id === 'c-l010')!.data).toEqual(LOGIN_010.data);
  });

  it("y at a terminal, the guide's command (n8n's sign-in): the question says its sign-in becomes n8n's, and the form then opens with n8n's sign-in", async () => {
    const fake = await n8n({ credentials: CREDS, workflows: [form010()] });
    const yes = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    expect(yes.out).toContain("  Its sign-in becomes n8n's sign-in, as this run sets up: people open the form with their n8n login, and its Basic Auth login is no longer used. To keep Basic Auth, answer n and run this again with --form-login basic.");
    const [after] = formsOf(fake);
    expect(after.id).toBe('w-010');
    expect(n(after, 'Import a bot').parameters).toMatchObject({ authentication: 'n8nUserAuth', requireExecuteAccess: true });
    expect(n(after, 'Import a bot')).not.toHaveProperty('credentials');
    expect(n(after, 'Import a bot').webhookId).toBe(n(form010(), 'Import a bot').webhookId);
    expect(n(after, 'Sign steps').credentials).toEqual({ playwrightScriptSigningApi: ref(KEY_010), playwrightSiteLoginApi: ref(SITE_010) });
    expect(credsOf(fake).map((c) => c.id)).toEqual(CREDS.map((c) => c.id));
    expect(credsOf(fake).find((c) => c.id === 'c-l010')!.data, 'the old login is left as it is').toEqual(LOGIN_010.data);
    expect(yes.out).toContain('  Sign-in:    your n8n login.');
    expect(yes.out).toContain('The import form is ready.');
    const again = await run(setup(fake.url), ENV);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toMatch(/reused +workflow "RPA: Import and approve a bot" \(id w-010\): it matches the template/);
    expect(formsOf(fake)).toHaveLength(1);
  });

  it('what a person changed in it is said as their change, by 0.1.0\'s own template, and lost only after y', async () => {
    const changed = form010((nodes, wf) => {
      n(wf, 'Import a bot').parameters.formDescription = 'Upload the bot for the finance team.';
      nodes.push({ id: 'x1', name: 'Tell the team', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [0, 0], parameters: {} });
      wf.nodes = nodes.filter((x: any) => x.name !== 'Imported');
      delete wf.connections['Workflow file?'];
      wf.connections['Workflow file?'] = { main: [[{ node: 'Imported, with the workflow file', type: 'main', index: 0 }], []] };
    });
    const fake = await n8n({ credentials: CREDS, workflows: [changed] });
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`was made by RPA 0.1.0, from its template "${OLD_FORM}"`);
    expect(r.out).toContain('  Changed by hand since 0.1.0 made it:\n    Added by hand:           "Tell the team"\n    Removed by hand:         "Imported"\n    Set by hand:             "Import a bot"\n    Connected by hand:       the links between its nodes');
    expect(r.out).toContain('What was changed by hand is lost.');
    expect(r.out).not.toMatch(/undo that change|Changed by hand since: +nothing/);
    // The model is 0.1.0's guide's choice, not a change: another provider on the model input counts as nothing.
    const model = form010((nodes, wf) => {
      wf.nodes = nodes.filter((x: any) => x.name !== 'Chat model').concat({ id: 'm1', name: 'OpenAI Chat Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', typeVersion: 1.2, position: [0, 0], parameters: { model: 'gpt-x' } });
      delete wf.connections['Chat model'];
      wf.connections['OpenAI Chat Model'] = { ai_languageModel: [[{ node: 'Import steps', type: 'ai_languageModel', index: 0 }]] };
    });
    const other = await n8n({ credentials: CREDS, workflows: [model] });
    const m = await run(setup(other.url), ENV);
    expect(m.code, m.out).toBe(0);
    expect(m.out).toContain('  Changed by hand since:     nothing.');
  });

  it('one it cannot update (a credential of another project on it) stops without blaming a change; one whose sign-in was turned off is left alone, and a fresh one made', async () => {
    const elsewhere = { ...LOGIN_010, id: 'c-l-other', projectId: 'P-other' };
    const fake = await n8n({ credentials: [...CREDS, elsewhere], workflows: [form010((nodes) => { n({ nodes }, 'Import a bot').credentials = { httpBasicAuth: ref(elsewhere) }; })] });
    const r = await run(setup(fake.url), ENV);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`The workflow "${OLD_FORM}" (id w-010) in your project was made by RPA 0.1.0, and this run cannot update it: a credential on "Import a bot" (id c-l-other) belongs to another project or user. This run changed nothing: that form is still published at its address. To keep its address, pick credentials of your project on it in n8n, or delete that workflow, and run this again.`);
    expect(r.out).not.toContain('undo that change');
    const open010 = await n8n({ credentials: CREDS, workflows: [form010((nodes) => { delete n({ nodes }, 'Import a bot').parameters.authentication; })] });
    const o = await run(setup(open010.url), ENV);
    expect(o.code, o.out).toBe(0);
    expect(o.out).toContain(`not used workflow "${OLD_FORM}" (id w-010): its form uses no sign-in, and this run sets up n8n's sign-in. This run makes a fresh one: unpublish the old one in n8n when you no longer use it.`);
    expect(formsOf(open010)).toHaveLength(2);
    expect(n(formsOf(open010)[1], 'Sign steps').credentials.playwrightScriptSigningApi).toEqual(ref(KEY_010));
  });

  it('an archived form is not counted: n8n lists it, and a fresh form takes the template\'s name and /form/rpa-import', async () => {
    const archived = form010((nodes, wf) => {
      wf.isArchived = true;
      wf.active = false;
      n({ nodes }, 'Import a bot').parameters.options = { path: 'rpa-import' };
    });
    const fake = await n8n({ credentials: CREDS, workflows: [archived] });
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/0\.1\.0|differs|left alone workflow/);
    const fresh = formsOf(fake).find((w) => w.id !== 'w-010')!;
    expect(fresh.name).toBe('RPA: Import and approve a bot');
    expect(r.stdout).toContain(`  Address:    ${fake.url}/form/rpa-import\n`);
    expect(formsOf(fake).find((w) => w.id === 'w-010')).toEqual({ ...archived, projectId: HOME });
  });

  it("through n8n's command line: the same offer, the update in place by its id, and an archived one not counted", async () => {
    const f = await cliN8n({ credentials: CREDS, workflows: [{ ...form010(), activeVersionId: 'v-010' }] });
    const guide = (x: CliFake) => ['setup', '--verbose', '--url', x.url, '--approver', 'ops@example.com'];
    const no = await run(guide(f), f.env);
    expect(no.code, no.out).toBe(0);
    expect(no.out).toContain('was made by RPA 0.1.0');
    expect(imports(f)).toEqual([]);
    const yes = await runAtTerminal(guide(f), f.env, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    const [after] = cliForms(f);
    expect(after.id).toBe('w-010');
    expect(after.activeVersionId).toBe(after.versionId);
    expect(n(after, 'Sign steps').credentials).toEqual({ playwrightScriptSigningApi: ref(KEY_010), playwrightSiteLoginApi: ref(SITE_010) });
    expect(cliCreds(f).map((c) => c.id)).toEqual(CREDS.map((c) => c.id));
    expectFilesGone(f);
    const g = await cliN8n({ credentials: CREDS, workflows: [{ ...form010(), isArchived: true }] });
    const fresh = await run(guide(g), g.env);
    expect(fresh.code, fresh.out).toBe(0);
    expect(fresh.out).not.toContain('0.1.0');
    expect(cliForms(g).find((w) => w.id !== 'w-010').name).toBe('RPA: Import and approve a bot');
  });
});

// ---- Onboarding pass 1 (o1-review entries 1, 2, 4, 11 and the empty runner slot): what a new user sees by default.

/** The command as a person types it: no --verbose. */
const plain = (url: string, ...more: string[]) => ['setup', '--url', url, '--approver', 'ops@example.com', ...more];
/** The lines a person reads: stdout without its blank lines. */
const lines = (stdout: string) => stdout.split('\n').filter((l) => l.trim());

describe('the setup command says less, with the address last', () => {
  it('a first run, API key way: the way, what it made, the form, and the address last; every progress line only with --verbose', async () => {
    const fake = await n8n();
    const r = await run(plain(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    const shown = lines(r.stdout);
    expect(shown[0]).toBe('This run uses an n8n API key: N8N_API_KEY is set.');
    expect(shown).toContain('Made "RPA Step Signing", "RPA Step Verification" and the form "RPA: Import and approve a bot".');
    expect(shown.at(-1)).toBe(`  Address:    ${fake.url}/form/rpa-import`);
    expect(shown.at(-2)).toMatch(/^Next: open the address below \(with the host and port you open n8n with, if they differ\)\. Upload a bot file/);
    expect(shown.length, r.stdout).toBeLessThanOrEqual(11);
    // The order a person acts in: sign-in, who approves, the key, the API key to revoke, what to do, the address.
    const at = (part: string) => r.stdout.indexOf(part);
    expect(at('Sign-in:')).toBeLessThan(at('Approvers:  ops@example.com.'));
    expect(at('Approvers:')).toBeLessThan(at('Signing key:'));
    expect(at('Signing key:')).toBeLessThan(at('The API key you gave'));
    expect(at('The API key you gave')).toBeLessThan(at('Next:'));
    for (const progress of [/^created /m, /^reused /m, /^published /m, /^approver /m, /^Setting up http/m]) expect(r.stdout).not.toMatch(progress);
    // No Windows question, and one line on how to connect a machine (not a browser setup).
    expect(r.out).toContain('No Windows machine is connected. To connect one, run this again with --windows.');
    // Again: nothing new, said in one line.
    const again = await run(plain(fake.url), ENV);
    expect(lines(again.stdout)).toContain('Nothing new was made: your project has the form and its credentials.');
    expect(lines(again.stdout).at(-1)).toBe(`  Address:    ${fake.url}/form/rpa-import`);
    // Who approves, as the kept form's Sign steps lists them; no line at all when it lists nobody.
    expect(lines(again.stdout)).toContain('  Approvers:  ops@example.com. Only the n8n users on "Sign steps" → Approver Allowlist may approve: add others there in n8n.');
    formsOf(fake)[0].nodes.find((n) => n.name === 'Sign steps').parameters.approverAllowlist = '';
    const nobody = await run(plain(fake.url), ENV);
    expect(nobody.code, nobody.out).toBe(0);
    expect(nobody.stdout).not.toContain('Approvers:');
    expect(lines(nobody.stdout).at(-1)).toBe(`  Address:    ${fake.url}/form/rpa-import`);
    // --verbose: every line, as before.
    const v = await run(plain(fake.url, '--verbose'), ENV);
    expect(v.stdout).toMatch(/reused +credential "RPA Step Signing"/);
    expect(v.stdout).toMatch(/reused +workflow "RPA: Import and approve a bot"/);
    expectNoSecrets(r.out + again.out + v.out, [signingKeyOf(fake)]);
  });

  it('a stop prints what led to it first, as --verbose would have', async () => {
    const f = await cliN8n();
    const r = await run(['setup', '--url', f.url, '--approver', 'ops@example.com', '--site-login', 'No such login'], f.env);
    expect(r.code).toBe(2);
    expect(r.out.indexOf('  Why this way:')).toBeGreaterThan(-1);
    expect(r.out.indexOf('  Your project:')).toBeLessThan(r.out.indexOf('No RPA Site Login named "No such login"'));
  });

  it('asks about a Windows machine only with --windows: never on a browser setup, a bare run, or a Site Login\'s own form', async () => {
    const SITE: Cred = { id: 'c-acme', name: 'Sample accounts', type: 'playwrightSiteLoginApi', data: { username: 'u', password: 'p-made-up' } };
    const fake = await n8n({ credentials: [SITE] });
    for (const args of [plain(fake.url), plain(fake.url, '--browser-url', 'ws://browser:3000/'), plain(fake.url, '--new-workflow', '--site-login', 'Sample accounts')]) {
      const t = await runAtTerminal(args, { ...ENV, RPA_BROWSER_TOKEN: BROWSER_TOKEN }, []);
      expect(t.code, t.out).toBe(0);
      expect(t.out).not.toMatch(/Windows machine now|Paste the Connection Line/);
    }
    const b = await runAtTerminal(plain(fake.url, '--browser-url', 'ws://browser:3000/'), { ...ENV, RPA_BROWSER_TOKEN: BROWSER_TOKEN }, []);
    expect(b.out).not.toMatch(/Windows|RPA Desktop Runner/);
    // --windows: the line is asked for, hidden, and the machine tested.
    const w = await n8n();
    const t = await runAtTerminal(plain(w.url, '--windows'), ENV, [[/Paste the Connection Line, which starts with rpa-runner:\/\/ \(not shown\), or press Enter to skip: /, LINE]]);
    expect(t.code, t.out).toBe(0);
    expect(t.out).toContain('The installer offers the Connection Line at its end.');
    const runner = credsOf(w).find((c) => c.type === 'rpaDesktopRunnerApi')!;
    expect(runner.data.connectionLine).toBe(LINE);
    expect(t.out).toContain(`The Windows machine is connected. The test said: ${RUNNER_CONNECTED}.`);
    expect(lines(t.out).at(-1)).toBe(`  Address:    ${w.url}/form/rpa-import`);
    expectNoSecrets(t.out);
  });
});

describe('--sample-site: the sample site\'s Site Login', () => {
  it('holds the sandbox\'s sample values, as the browser guide lists them', async () => {
    const { SAMPLE_SITE } = await import('../setup/options.mjs');
    const { SANDBOX } = await import('n8n-rpa-sandbox/testing.js');
    expect(SAMPLE_SITE.data).toMatchObject({ username: SANDBOX.username, password: SANDBOX.password, totpSecret: SANDBOX.totpSecret });
    const read = SANDBOX.erp.readPosts('sandbox:8080')[0];
    expect(SAMPLE_SITE.data.readPosts).toBe(`POST ${read.host}${read.path}`);
    const guide = readFileSync(new URL('../../../docs/guides/browser-bot.md', import.meta.url), 'utf8');
    expect(guide).toContain(`Login Page URL \`${SAMPLE_SITE.data.loginUrl}\``);
    for (const page of SAMPLE_SITE.data.login.split('\n')) expect(guide).toContain(`\`${page}\``);
  });

  it("the guide's command, no API key: makes the Site Login once, picks it on both nodes, private network on, eleven lines, no Windows", async () => {
    const f = await cliN8n();
    const args = ['setup', '--url', f.url, '--browser-url', 'ws://browser:3000/', '--sample-site'];
    const r = await runAtTerminal(args, { ...f.env, RPA_BROWSER_TOKEN: BROWSER_TOKEN }, []);
    expect(r.code, r.out).toBe(0);
    const s = f.state();
    const site = s.credentials.filter((c) => c.type === 'playwrightSiteLoginApi');
    expect(site).toHaveLength(1);
    expect(site[0]).toMatchObject({ name: 'RPA Site Login (sample site)', projectId: 'P-owner', data: { loginUrl: 'http://sandbox:8080/acme/login', username: 'summit-ops', login: 'sandbox:8080/acme/login\nsandbox:8080/acme/mfa', approversMayAllowRequests: true } });
    const [wf] = s.workflows.filter(besideForm);
    const node = (name: string) => wf.nodes.find((n: any) => n.name === name);
    for (const name of ['Import steps', 'Sign steps']) expect(node(name).credentials.playwrightSiteLoginApi).toEqual({ id: site[0].id, name: 'RPA Site Login (sample site)' });
    expect(node('Import steps').parameters.options.allowPrivateNetwork).toBe(true);
    const shown = lines(r.out);
    expect(shown[0]).toBe("Setting up n8n for RPA through n8n's own command line: no API key is needed.");
    expect(shown[1]).toBe(WAIT_LINE);
    expect(shown[2]).toBe('Made "RPA Step Signing", "RPA Step Verification", "RPA Browser", "RPA Site Login (sample site)" and the form "RPA: Import and approve a bot".');
    expect(shown).toContain('  Private network: on. Imports may open sites on this computer or your own network, and the workflow the form hands over has it on too.');
    expect(shown.at(-1)).toBe(`  Address:    ${f.url}/form/rpa-import`);
    expect(shown.length, r.out).toBeLessThanOrEqual(11);
    expect(r.out).not.toMatch(/Windows|Desktop Runner/);
    // Never printed, also as sample data.
    expectNoSecrets(r.out, ['demo-password', 'JBSWY3DPEHPK3PXP']);
    // Again: the one it made is reused as it is, never a second.
    const again = await run(args, { ...f.env, RPA_BROWSER_TOKEN: BROWSER_TOKEN });
    expect(again.code, again.out).toBe(0);
    expect(cliCreds(f).filter((c) => c.type === 'playwrightSiteLoginApi')).toHaveLength(1);
    expect(lines(again.stdout)).toContain('Nothing new was made: your project has the form and its credentials.');
  });

  it('with --site-login it is refused; a same-name Site Login of another project is left alone; the API key way makes it too', async () => {
    const fake = await n8n();
    const both = await run(plain(fake.url, '--sample-site', '--site-login', 'x'), ENV);
    expect(both.code).toBe(2);
    expect(both.out).toContain('Give --sample-site or --site-login, not both');
    expect(fake.state.requests).toEqual([]);
    const OTHERS: Cred = { id: 'c-o', name: 'RPA Site Login (sample site)', type: 'playwrightSiteLoginApi', data: { username: 'someone', password: 'their-password' }, projectId: 'P-other' };
    const api = await n8n({ credentials: [OTHERS] });
    const r = await run(plain(api.url, '--sample-site'), ENV);
    expect(r.code, r.out).toBe(0);
    const mine = credsOf(api).find((c) => c.type === 'playwrightSiteLoginApi' && c.id !== 'c-o')!;
    expect(mine.data.username).toBe('summit-ops');
    expect(credsOf(api).find((c) => c.id === 'c-o')!.data.username).toBe('someone');
    expect(r.out).toContain('n8n now has more than one credential named "RPA Site Login (sample site)"');
    expect(formsOf(api)[0].nodes.find((n) => n.name === 'Sign steps').credentials.playwrightSiteLoginApi.id).toBe(mine.id);
  });
});

describe("the setup command tests the Windows machine itself on n8n's command line way", () => {
  const ASK_AGAIN = /Corrected Connection Line for "RPA Desktop Runner" \(not shown\), or Enter to finish: /;
  it("a new line is tested with the installed node's own test, here: connected, or caught with its reason", async () => {
    const f = await cliN8n();
    const ok = await run(['setup', '--url', f.url, '--approver', 'ops@example.com'], { ...f.env, RPA_CONNECTION_LINE: LINE });
    expect(ok.code, ok.out).toBe(0);
    expect(f.probes()).toEqual(['win-1.example.internal:8765']);
    expect(ok.stdout).toContain(`The Windows machine is connected. The test said: ${RUNNER_CONNECTED}.`);
    expect(lines(ok.stdout).at(-1)).toBe(`  Address:    ${f.url}/form/rpa-import`);
    expectNoSecrets(ok.out);

    // A wrong line, at a terminal: the reason in the terminal, then once a corrected line, tested again.
    const g = await cliN8n();
    const bad = await runAtTerminal(['setup', '--url', g.url, '--approver', 'ops@example.com'], { ...g.env, RPA_CONNECTION_LINE: LINE, FAKE_RUNNER_FAIL: 'win-1' }, [[ASK_AGAIN, NEW_LINE]]);
    expect(bad.code, bad.out).toBe(0);
    expect(bad.out).toContain('The Windows machine is not connected: Could not connect to the desktop runner at wss://win-1.example.internal:8765/rpa/v1 (no answer within 60 s).');
    expect(g.probes()).toEqual(['win-1.example.internal:8765', 'rpa.example.com:8765']);
    expect(cliCreds(g).find((c) => c.type === 'rpaDesktopRunnerApi')!.data.connectionLine).toBe(NEW_LINE);
    expect(bad.out).toContain(`The Windows machine is connected. The test said: ${RUNNER_CONNECTED}.`);
    expectNoSecrets(bad.out, [NEW_LINE, NEW_TOKEN]);

    // Without a terminal: the reason and what to do, in the closing lines.
    const h = await cliN8n();
    const off = await run(['setup', '--url', h.url, '--approver', 'ops@example.com'], { ...h.env, RPA_CONNECTION_LINE: LINE, FAKE_RUNNER_FAIL: 'win-1' });
    expect(off.code, off.out).toBe(0);
    expect(off.stdout).toContain('The Windows machine is not connected yet.\n  Reason:     Could not connect to the desktop runner at wss://win-1.example.internal:8765/rpa/v1 (no answer within 60 s).\n  What to do: Is it running, and is the port open?\n');
  });

  it('a new line for a credential there is tested here first, and replaces the old line only when it passes; an installed node without the test says why', async () => {
    const HAND: Cred = { id: 'c-hand', name: 'RPA Desktop Runner account', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
    const QUESTION = /Replace the Connection Line of "RPA Desktop Runner account" with the line for rpa\.example\.com:8765\? \(y\/N\) /;
    const args = (f: CliFake) => ['setup', '--url', f.url, '--approver', 'ops@example.com', '--desktop-runner', 'RPA Desktop Runner account'];
    const f = await cliN8n({ credentials: [HAND] });
    const yes = await runAtTerminal(args(f), { ...f.env, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    expect(cliCreds(f).find((c) => c.id === 'c-hand')!.data.connectionLine).toBe(NEW_LINE);
    expect(yes.out).toContain('Replaced the Connection Line of credential "RPA Desktop Runner account" (id c-hand): it now names rpa.example.com:8765, after the new line passed the test.');
    expect(f.probes()).toEqual(['rpa.example.com:8765', 'rpa.example.com:8765']);
    expect(cliCreds(f).filter((c) => c.type === 'rpaDesktopRunnerApi'), 'no credential to test in').toHaveLength(1);
    const g = await cliN8n({ credentials: [HAND] });
    const no = await runAtTerminal(args(g), { ...g.env, RPA_CONNECTION_LINE: NEW_LINE, FAKE_RUNNER_FAIL: 'rpa.example' }, [[QUESTION, 'y']]);
    expect(no.code, no.out).toBe(0);
    expect(cliCreds(g).find((c) => c.id === 'c-hand')!.data.connectionLine).toBe(LINE);
    expect(no.out).toContain('Not replaced: the line for rpa.example.com:8765 did not pass the test: Could not connect');
    // The credential kept its old line, which this run never reads back: not tested, and said why.
    expect(no.out).toContain("Whether the Windows machine is connected is not known: it was not tested.\n  Reason:     this run was not given its Connection Line, and n8n's command line cannot test a credential.");
    const old = await cliN8n({ noRunnerTest: true });
    const o = await run(['setup', '--url', old.url, '--approver', 'ops@example.com'], { ...old.env, RPA_CONNECTION_LINE: LINE });
    expect(o.code, o.out).toBe(0);
    expect(o.stdout).toMatch(/Reason: +the RPA node's own test could not run here \(/);
    expectNoSecrets(yes.out + no.out + o.out, [NEW_LINE, NEW_TOKEN]);
  });
});

describe('a second Windows machine', () => {
  const MADE: Cred = { id: 'c-made', name: 'RPA Desktop Runner', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
  const NIGHT: Cred = { id: 'c-night', name: 'Night shift', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
  const QUESTION = /Is the line for rpa\.example\.com:8765 another Windows machine \(a\), or a new line for "RPA Desktop Runner" \(s\)\? Enter changes nothing: /;
  const lineOf = (fake: Fake, id: string) => credsOf(fake).find((c) => c.id === id)!.data.connectionLine;
  const runnersOf = (fake: Fake) => credsOf(fake).filter((c) => c.type === 'rpaDesktopRunnerApi');

  it('a: a credential of its own, named for the machine and tested; the first one and the form are untouched', async () => {
    const fake = await n8n({ credentials: [MADE] });
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const onImport = () => formsOf(fake)[0].nodes.find((n) => n.name === 'Import steps').credentials.rpaDesktopRunnerApi;
    expect(onImport()).toEqual({ id: 'c-made', name: 'RPA Desktop Runner' });
    const r = await runAtTerminal(plain(fake.url, '--windows'), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, 'a']]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('Your project has the RPA Desktop Runner "RPA Desktop Runner" (id c-made).');
    const second = runnersOf(fake).find((c) => c.id !== 'c-made')!;
    expect(second).toMatchObject({ name: 'RPA Desktop Runner (rpa.example.com)', data: { connectionLine: NEW_LINE } });
    expect(lineOf(fake, 'c-made')).toBe(LINE);
    expect(onImport()).toEqual({ id: 'c-made', name: 'RPA Desktop Runner' });
    expect(fake.state.requests.filter((q) => q.path === `/api/v1/credentials/${second.id}/test`)).toHaveLength(1);
    expect(r.out).toContain(`"RPA Desktop Runner (rpa.example.com)" (id ${second.id}) is the new Windows machine's: pick it on the RPA node of each bot that runs there. The bots of your other machine stay on it.`);
    expect(r.out).not.toContain('to hand that one over');
    expect(lines(r.out).at(-1)).toBe(`  Address:    ${fake.url}/form/rpa-import`);
    // Its line again: the credential named for that machine, so the replace question, not the a/s one.
    const again = await runAtTerminal(plain(fake.url), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE }, [[/Replace the Connection Line of "RPA Desktop Runner \(rpa\.example\.com\)" with the line for rpa\.example\.com:8765\? \(y\/N\) /, '']]);
    expect(again.code, again.out).toBe(0);
    expect(again.out).not.toMatch(/another Windows machine/);
    expect(runnersOf(fake)).toHaveLength(2);
    expectNoSecrets(r.out + again.out, [NEW_LINE, NEW_TOKEN]);
  });

  it('s: a new line for that machine, tested before it replaces the old one; Enter or no terminal: nothing changes', async () => {
    const fake = await n8n({ credentials: [MADE] });
    const s = await runAtTerminal(plain(fake.url), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, 's']]);
    expect(s.code, s.out).toBe(0);
    expect(lineOf(fake, 'c-made')).toBe(NEW_LINE);
    expect(s.out).not.toMatch(/Replace the Connection Line of/);
    expect(runnersOf(fake), 'the test credential is gone').toHaveLength(1);
    for (const answer of ['', 'x']) {
      const other = await n8n({ credentials: [MADE] });
      const e = await runAtTerminal(plain(other.url), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, answer]]);
      expect(e.code, e.out).toBe(0);
      expect(e.out).toContain('The line was not used: nothing was changed.');
      expect(lineOf(other, 'c-made')).toBe(LINE);
      expect(runnersOf(other)).toHaveLength(1);
    }
    const off = await n8n({ credentials: [MADE, NIGHT] });
    const o = await run(plain(off.url), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE });
    expect(o.code, o.out).toBe(0);
    expect(o.out).toContain('The line for rpa.example.com:8765 was not used: your project has the RPA Desktop Runners "Night shift" (id c-night), "RPA Desktop Runner" (id c-made), and without a terminal this run does not ask whether the line is another Windows machine or a new line for one of them. Run this again at a terminal.');
    expect(off.state.requests.filter((q) => q.method === 'PATCH' || (q.method === 'POST' && q.path === '/api/v1/credentials' && /rpaDesktopRunnerApi/.test(q.body)))).toEqual([]);
    expectNoSecrets(s.out + o.out, [NEW_LINE, NEW_TOKEN]);
  });

  it('a second Windows machine: the default answer keeps the first machine\'s line', async () => {
    // A working runner credential (n8n's test passes), and the --windows run a person makes for a second machine.
    const PASTE = /Paste the Connection Line, which starts with rpa-runner:\/\/ \(not shown\), or press Enter to skip: /;
    for (const answer of ['', 'n', 'N', 'no', 'y', 'yes']) {
      const fake = await n8n({ credentials: [MADE] });
      expect((await run(plain(fake.url), ENV)).code).toBe(0);
      const before = JSON.stringify(credsOf(fake));
      const wf = JSON.stringify(formsOf(fake).map((w) => w.nodes));
      const r = await runAtTerminal(plain(fake.url, '--windows'), ENV, [[PASTE, NEW_LINE], [QUESTION, answer]]);
      expect(r.code, r.out).toBe(0);
      expect(JSON.stringify(credsOf(fake)), `answer "${answer}"`).toBe(before);
      expect(JSON.stringify(formsOf(fake).map((w) => w.nodes))).toBe(wf);
      expect(fake.state.requests.filter((q) => q.method === 'PATCH' || q.method === 'DELETE')).toEqual([]);
      // The first run's RPA Step Signing and RPA Step Verification; nothing more.
      expect(fake.state.requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/credentials' && !/httpHeaderAuth/.test(q.body))).toHaveLength(2);
      expect(r.out).toContain('The line was not used: nothing was changed.');
      expectNoSecrets(r.out, [NEW_LINE, NEW_TOKEN]);
    }
    // Only the explicit answer for a new machine makes a credential, and it holds only the new line.
    const fake = await n8n({ credentials: [MADE] });
    const a = await runAtTerminal(plain(fake.url, '--windows'), ENV, [[PASTE, NEW_LINE], [QUESTION, 'a']]);
    expect(a.code, a.out).toBe(0);
    expect(lineOf(fake, 'c-made')).toBe(LINE);
    expect(runnersOf(fake).map((c) => [c.name, c.data.connectionLine])).toEqual([['RPA Desktop Runner', LINE], ['RPA Desktop Runner (rpa.example.com)', NEW_LINE]]);
  });

  it('two machines behind one address differ by port: each its own credential name', async () => {
    const { machineName } = await import('../setup/runner.mjs');
    expect(machineName(NEW_LINE)).toBe('RPA Desktop Runner (rpa.example.com)');
    expect(machineName(NEW_LINE.replace(':8765/', ':8766/'))).toBe('RPA Desktop Runner (rpa.example.com:8766)');
  });

  it('several: numbered by name, then id; its number is a new line for that one', async () => {
    const fake = await n8n({ credentials: [MADE, NIGHT] });
    const r = await runAtTerminal(plain(fake.url), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE }, [[/another Windows machine \(a\), or a new line for one of these \(its number\)\? Enter changes nothing: /, '1']]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('  1. "Night shift" (id c-night)\n  2. "RPA Desktop Runner" (id c-made)\n');
    expect(lineOf(fake, 'c-night')).toBe(NEW_LINE);
    expect(lineOf(fake, 'c-made')).toBe(LINE);
  });

  it("through n8n's command line: a, tested here; s, tested here before it replaces", async () => {
    const f = await cliN8n({ credentials: [MADE] });
    const a = await runAtTerminal(['setup', '--url', f.url, '--approver', 'ops@example.com'], { ...f.env, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, 'a']]);
    expect(a.code, a.out).toBe(0);
    expect(cliCreds(f).find((c) => c.name === 'RPA Desktop Runner (rpa.example.com)')!.data.connectionLine).toBe(NEW_LINE);
    expect(cliCreds(f).find((c) => c.id === 'c-made')!.data.connectionLine).toBe(LINE);
    expect(a.out).toContain(`The Windows machine is connected. The test said: ${RUNNER_CONNECTED}.`);
    const g = await cliN8n({ credentials: [MADE] });
    const s = await runAtTerminal(['setup', '--url', g.url, '--approver', 'ops@example.com'], { ...g.env, RPA_CONNECTION_LINE: NEW_LINE }, [[QUESTION, 's']]);
    expect(s.code, s.out).toBe(0);
    expect(cliCreds(g).find((c) => c.id === 'c-made')!.data.connectionLine).toBe(NEW_LINE);
    expect(g.probes()[0]).toBe('rpa.example.com:8765');
    expectNoSecrets(a.out + s.out, [NEW_LINE, NEW_TOKEN]);
  });
});

describe('an existing form: an empty RPA Desktop Runner slot on Import steps is filled, a set one never replaced', () => {
  const HAND: Cred = { id: 'c-hand', name: 'RPA Desktop Runner account', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
  it('the API key way: filled with the project\'s only runner, and published again', async () => {
    const fake = await n8n();
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const [wf] = formsOf(fake);
    const version = wf.versionId;
    fake.state.credentials.push({ ...HAND, projectId: HOME });
    const r = await run(plain(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(formsOf(fake)).toHaveLength(1);
    const after = formsOf(fake)[0];
    expect(after.id).toBe(wf.id);
    expect(after.nodes.find((n) => n.name === 'Import steps').credentials.rpaDesktopRunnerApi).toEqual({ id: 'c-hand', name: 'RPA Desktop Runner account' });
    expect(after.versionId).not.toBe(version);
    expect(after.active).toBe(true);
    expect(fake.state.requests.some((q) => q.method === 'POST' && q.path === `/api/v1/workflows/${wf.id}/activate`)).toBe(true);
    expect(lines(r.stdout)).toContain(`Changed the form "RPA: Import and approve a bot" (it now hands over "RPA Desktop Runner account").`);
    expect(r.out).not.toContain('pick it on');
    // A set one is never replaced: another project runner later changes nothing.
    credsOf(fake).find((c) => c.id === 'c-hand')!.name = 'Renamed';
    fake.state.credentials.push({ ...HAND, id: 'c-two', name: 'Two', projectId: HOME });
    const before = fake.posts().length;
    const again = await run(plain(fake.url), ENV);
    expect(again.code, again.out).toBe(0);
    expect(fake.posts().length).toBe(before);
    expect(formsOf(fake)[0].nodes.find((n) => n.name === 'Import steps').credentials.rpaDesktopRunnerApi.id).toBe('c-hand');
  });

  it("through n8n's command line: filled, imported over its id, and published again", async () => {
    const f = await cliN8n();
    expect((await run(['setup', '--url', f.url, '--approver', 'ops@example.com'], f.env)).code).toBe(0);
    const s = f.state();
    s.credentials.push({ ...HAND, projectId: 'P-owner' });
    writeFileSync(f.stateFile, JSON.stringify(s));
    const r = await run(['setup', '--url', f.url], f.env);
    expect(r.code, r.out).toBe(0);
    const [wf] = cliForms(f);
    expect(cliForms(f)).toHaveLength(1);
    expect(wf.nodes.find((n: any) => n.name === 'Import steps').credentials.rpaDesktopRunnerApi).toEqual({ id: 'c-hand', name: 'RPA Desktop Runner account' });
    expect(wf.activeVersionId).toBe(wf.versionId);
    // It waits for the running n8n to take up the publish, then says what changed and that the form is ready.
    const shown = lines(r.stdout);
    const at = shown.indexOf(WAIT_LINE);
    expect(shown.slice(at, at + 3)).toEqual([WAIT_LINE, 'Changed the form "RPA: Import and approve a bot" (it now hands over "RPA Desktop Runner account").', 'The import form is ready.']);
    expect(f.clock().slept).toHaveLength(2);
  });
});

describe('a numbered list picks the same credential on both ways in (sorted by name, then id)', () => {
  const KEYS: Cred[] = [
    { id: 'c-k2', name: 'Second key', type: 'playwrightScriptSigningApi', data: { secretKey: 'b2'.repeat(32) } },
    { id: 'c-k1', name: 'RPA Step Signing account', type: 'playwrightScriptSigningApi', data: { secretKey: 'a1'.repeat(32) } },
  ];
  // The same name twice: the id decides.
  const TWINS: Cred[] = [
    { id: 'c-tb', name: 'Key', type: 'playwrightScriptSigningApi', data: { secretKey: 'c3'.repeat(32) } },
    { id: 'c-ta', name: 'Key', type: 'playwrightScriptSigningApi', data: { secretKey: 'd4'.repeat(32) } },
  ];
  const ASK = /Which one should this run use\? Type its number \(1 to 2\), or press Enter to stop: /;
  const signOnApi = (fake: Fake) => formsOf(fake)[0].nodes.find((n) => n.name === 'Sign steps').credentials.playwrightScriptSigningApi.id;
  const signOnCli = (f: CliFake) => cliForms(f)[0].nodes.find((n: any) => n.name === 'Sign steps').credentials.playwrightScriptSigningApi.id;

  it('signing keys: n8n lists them in one order to the API key way and another to the command line; "1" is the same key', async () => {
    for (const [set, first, second] of [[KEYS, 'c-k1', 'c-k2'], [TWINS, 'c-ta', 'c-tb']] as const) {
      for (const [answer, want] of [['1', first], ['2', second]] as const) {
        const api = await n8n({ credentials: [...set] });
        const a = await runAtTerminal(plain(api.url), ENV, [[ASK, answer]]);
        expect(a.code, a.out).toBe(0);
        const cli = await cliN8n({ credentials: [...set].reverse() });
        const c = await runAtTerminal(['setup', '--url', cli.url, '--approver', 'ops@example.com'], cli.env, [[ASK, answer]]);
        expect(c.code, c.out).toBe(0);
        expect(signOnApi(api), `API key way, answer ${answer}`).toBe(want);
        expect(signOnCli(cli), `command line, answer ${answer}`).toBe(want);
        // Each line keeps its name and id, in the same order on both ways.
        const listOf = (out: string) => out.split('\n').filter((l) => /^ {2}\d\. "/.test(l));
        expect(listOf(a.out)).toEqual(listOf(c.out));
        expect(listOf(a.out)[0]).toContain(`(id ${first})`);
      }
    }
  });

  it('runners: the second-machine question numbers them the same on both ways; "1" is the same credential', async () => {
    const MADE: Cred = { id: 'c-made', name: 'RPA Desktop Runner', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
    const NIGHT: Cred = { id: 'c-night', name: 'Night shift', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
    const Q = /another Windows machine \(a\), or a new line for one of these \(its number\)\? Enter changes nothing: /;
    const api = await n8n({ credentials: [MADE, NIGHT] });
    const a = await runAtTerminal(plain(api.url), { ...ENV, RPA_CONNECTION_LINE: NEW_LINE }, [[Q, '1']]);
    expect(a.code, a.out).toBe(0);
    const cli = await cliN8n({ credentials: [NIGHT, MADE] });
    const c = await runAtTerminal(['setup', '--url', cli.url, '--approver', 'ops@example.com'], { ...cli.env, RPA_CONNECTION_LINE: NEW_LINE }, [[Q, '1']]);
    expect(c.code, c.out).toBe(0);
    expect(credsOf(api).find((x) => x.id === 'c-night')!.data.connectionLine).toBe(NEW_LINE);
    expect(cliCreds(cli).find((x) => x.id === 'c-night')!.data.connectionLine).toBe(NEW_LINE);
    expect(credsOf(api).find((x) => x.id === 'c-made')!.data.connectionLine).toBe(LINE);
    expect(cliCreds(cli).find((x) => x.id === 'c-made')!.data.connectionLine).toBe(LINE);
    expectNoSecrets(a.out + c.out, [NEW_LINE, NEW_TOKEN]);
  });

  it('several runners and no --desktop-runner: the empty slot stays empty, and one closing sentence names the flag; nothing is asked', async () => {
    const HAND: Cred = { id: 'c-hand', name: 'RPA Desktop Runner account', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
    const SECOND: Cred = { id: 'c-second', name: 'Night shift', type: 'rpaDesktopRunnerApi', data: { connectionLine: LINE } };
    const fake = await n8n();
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    fake.state.credentials.push({ ...HAND, projectId: HOME }, { ...SECOND, projectId: HOME });
    const before = fake.posts().length;
    const r = await runAtTerminal(plain(fake.url), ENV, []);
    expect(r.code, r.out).toBe(0);
    expect(fake.posts().length, 'nothing written').toBe(before);
    expect(formsOf(fake)[0].nodes.find((n) => n.name === 'Import steps').credentials.rpaDesktopRunnerApi).toBeUndefined();
    expect(lines(r.out)).toContain('Your project has 2 RPA Desktop Runners, so none is set on "Import steps": run this again with --desktop-runner "<its name>" to set one.');
    expect(r.out).not.toMatch(/\? .*: $|Which one|another Windows machine/m);
    expect(lines(r.out).at(-1)).toBe(`  Address:    ${fake.url}/form/rpa-import`);
  });
});

describe('the import form is hidden from the n8n MCP, and its mail to the approvers survives an update', () => {
  const HIDDEN = { executionOrder: 'v1', availableInMCP: false };
  const QUESTION = /Update this form to this version\? \(y\/N\) /;
  /** A form the first run made, then shown to the MCP by hand, its mail to the approvers turned on, and one node removed so it differs. */
  const shownAndChanged = (wf: any) => {
    wf.settings = { executionOrder: 'v1', availableInMCP: true, timezone: 'Europe/Berlin' };
    const notify = wf.nodes.find((n: any) => n.name === 'Notify approvers');
    delete notify.disabled;
    notify.parameters.fromEmail = 'rpa@example.com';
    notify.credentials = { smtp: { id: 'c-smtp', name: 'Mail' } };
    // Approval by email set up by hand: Approve steps turned on, with RPA: Approve by email picked.
    const approve = wf.nodes.find((n: any) => n.name === 'Approve steps');
    delete approve.disabled;
    approve.parameters.workflowId = { __rl: true, mode: 'list', value: 'w-3', cachedResultName: 'RPA: Approve by email' };
    wf.nodes = wf.nodes.filter((n: any) => n.name !== 'Choice fits the box?');
  };
  const expectUpdated = (after: any) => {
    expect(after.settings).toEqual({ ...HIDDEN, timezone: 'Europe/Berlin' });
    const notify = after.nodes.find((n: any) => n.name === 'Notify approvers');
    expect(notify.disabled ?? false).toBe(false);
    expect(notify.parameters.fromEmail).toBe('rpa@example.com');
    expect(notify.credentials).toEqual({ smtp: { id: 'c-smtp', name: 'Mail' } });
    expect(notify.parameters.toEmail).toBe(template().nodes.find((n: any) => n.name === 'Notify approvers').parameters.toEmail);
    // The person's choice of approval by email stays: an update does not turn Approve steps off again.
    const approve = after.nodes.find((n: any) => n.name === 'Approve steps');
    expect(approve.disabled ?? false).toBe(false);
    expect(approve.parameters.workflowId.value).toBe('w-3');
  };

  it('the API key way: made with availableInMCP false, its mail to the approvers off; an update writes false again and keeps the mail as set', async () => {
    const fake = await n8n({ credentials: [{ id: 'c-smtp', name: 'Mail', type: 'smtp', data: {} }] });
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const post = firstPost(fake);
    expect(JSON.parse(post.body).settings).toEqual(HIDDEN);
    const [wf] = formsOf(fake);
    expect(wf.settings).toEqual(HIDDEN);
    expect(wf.nodes.find((n) => n.name === 'Notify approvers')).toMatchObject({ disabled: true });
    expect(wf.nodes.find((n) => n.name === 'Notify approvers')).not.toHaveProperty('credentials');
    shownAndChanged(wf);
    const yes = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    expectUpdated(formsOf(fake)[0]);
  });

  it("n8n's command line way: the same, on the import and on the update in place", async () => {
    const f = await cliN8n({ credentials: [{ id: 'c-smtp', name: 'Mail', type: 'smtp', data: {} }] });
    const guide = ['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com'];
    expect((await run(guide, f.env)).code).toBe(0);
    const s = f.state();
    const [form] = s.workflows.filter(besideForm);
    expect(form.settings).toEqual(HIDDEN);
    shownAndChanged(form);
    writeFileSync(f.stateFile, JSON.stringify(s));
    const yes = await runAtTerminal(guide, f.env, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    expectUpdated(cliForms(f)[0]);
  });

  it('Approve steps stays as the person set it: on with a workflow picked stays on; off, or on with no workflow, is off after an update', () => {
    const approveAfter = (disabled: boolean | undefined, value: string) => {
      const wf = structuredClone(template());
      const approve = wf.nodes.find((x: any) => x.name === 'Approve steps');
      if (disabled === undefined) delete approve.disabled;
      else approve.disabled = disabled;
      approve.parameters.workflowId = { ...approve.parameters.workflowId, value };
      return updatedNodes(wf).find((x: any) => x.name === 'Approve steps');
    };
    expect(approveAfter(undefined, 'w-3')?.disabled ?? false).toBe(false);
    expect(approveAfter(true, 'w-3')).toMatchObject({ disabled: true });
    expect(approveAfter(undefined, '')).toMatchObject({ disabled: true });
  });

  it('a form it reuses as it is, which the MCP may see: left as it is, and the run says what to turn off', async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const [wf] = formsOf(fake);
    const writes = fake.posts().length;
    expect((await run(setup(fake.url), ENV)).out).not.toContain('Available in MCP');
    wf.settings = { executionOrder: 'v1' };
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(fake.posts().length).toBe(writes);
    expect(r.stdout).toContain(`The n8n MCP may see the form ${'"RPA: Import and approve a bot"'} (id ${wf.id}): in n8n, open its Settings and turn off Available in MCP, so that an agent connected through the MCP cannot change or run it.`);
  });
});

describe('the agent entry, "RPA: Coding agent access": made and brought up to date on both ways in', () => {
  const entryOf = (workflows: any[]) => workflows.find((w) => w.name === ENTRY_NAME);
  const nodeIn = (w: any, name: string) => w.nodes.find((n: any) => n.name === name);
  const headerOf = (credentials: any[]) => credentials.filter((c) => c.type === 'httpHeaderAuth');
  const BROWSER_ENV = { ...ENV, RPA_BROWSER_TOKEN: BROWSER_TOKEN };
  const SITE: Cred = { id: 'c-site', name: 'Orders', type: 'playwrightSiteLoginApi', data: { password: 'p'.repeat(12) } };
  /** RPA: Approve by email as a person set it up: its approver, a mail account on each email node, published. */
  const approvalWorkflow = (over: Partial<Wf> = {}): Wf => {
    const t3 = JSON.parse(readFileSync(new URL('../templates/approve-by-email.json', import.meta.url), 'utf8'));
    const nodes = t3.nodes.map((n: any) => (/\.emailSend$/.test(n.type) ? { ...n, credentials: { smtp: { id: 'c-smtp', name: 'Mail' } } } : n));
    const settings = nodes.find((n: any) => n.name === 'Settings');
    settings.parameters.assignments.assignments.find((a: any) => a.name === 'approver').value = 'boss@example.com';
    return { id: 'w-3', name: 'RPA: Approve by email', active: true, versionId: 'v-3', nodes, connections: t3.connections, settings: t3.settings, ...over };
  };

  it('the API key way: made with Available in MCP on, published, its trigger behind a header with a random value nobody is shown', async () => {
    const fake = await n8n();
    const r = await run(setup(fake.url, '--browser-url', 'ws://browser:3000/'), BROWSER_ENV);
    expect(r.code, r.out).toBe(0);
    const entry = entryOf(fake.state.workflows);
    expect(entry).toMatchObject({ active: true, settings: { executionOrder: 'v1', availableInMCP: true } });
    const [header] = headerOf(fake.state.credentials);
    expect(header).toMatchObject({ name: 'RPA agent entry header', type: 'httpHeaderAuth', data: { name: 'Authorization' } });
    expect(header.data.value).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
    expect(r.out).not.toContain(header.data.value.slice(7));
    const trigger = nodeIn(entry, 'Agent request');
    expect(trigger.parameters).toMatchObject({ authentication: 'headerAuth', httpMethod: 'POST' });
    expect(trigger.credentials).toEqual({ httpHeaderAuth: { id: header.id, name: 'RPA agent entry header' } });
    // An address nobody guesses, as its webhook id.
    expect(trigger.parameters.path).toMatch(/^[0-9a-f-]{36}$/);
    expect(trigger.webhookId).toMatch(/^[0-9a-f-]{36}$/);
    // The form's credentials: the browser and RPA Step Verification on both import nodes, RPA Step Verification on Check
    // Only. The entry tries steps, so it holds no key that can approve.
    const verify = fake.state.credentials.find((c) => c.type === 'rpaStepVerifyApi')!;
    const browser = fake.state.credentials.find((c) => c.type === 'playwrightBrowserApi')!;
    for (const name of ['Try steps', 'Import for approval']) {
      expect(nodeIn(entry, name).credentials).toEqual({ playwrightBrowserApi: { id: browser.id, name: browser.name }, rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' } });
    }
    expect(nodeIn(entry, 'Check the active version').credentials).toEqual({ rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' } });
    expect(JSON.stringify(entry.nodes)).not.toContain('playwrightScriptSigningApi');
    expect(nodeIn(entry, 'Check the active version').parameters.checkOnly).toBe(true);
    // No RPA: Approve by email in the project: Send for approval stays off, approve answers needsForm.
    expect(nodeIn(entry, 'Send for approval').disabled).toBe(true);
    expect(nodeIn(entry, 'Set by setup').parameters.assignments.assignments.map((a: any) => [a.name, a.value])).toEqual([
      ['emailApproval', false], ['approver', ''], ['notifyApprovers', false], ['approvalSiteLoginId', ''], ['approvalSiteLogin', ''],
      ['importSiteLoginId', ''], ['importSiteLogin', ''],
    ]);
    expect(r.stdout).toContain(`  Agent entry: "RPA: Coding agent access" (id ${entry.id}), for a coding agent through the n8n MCP (the only RPA workflow it sees).\n`);
    // The form is still the last line, and every other RPA workflow stays hidden from the MCP.
    expect(r.stdout.trimEnd().split('\n').at(-1)).toBe(`  Address:    ${fake.url}/form/rpa-import`);
    expect(formsOf(fake).every((w) => (w.settings as any).availableInMCP === false)).toBe(true);
    // A second fake n8n gets another value.
    const other = await n8n();
    expect((await run(setup(other.url), ENV)).code).toBe(0);
    expect(headerOf(other.state.credentials)[0].data.value).not.toBe(header.data.value);
  });

  it('a second run changes nothing; an entry that differs is brought up to date in place, keeping what a person set on it', async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const entry = entryOf(fake.state.workflows);
    const writes = fake.posts().length;
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    expect(fake.posts().length, 'nothing written').toBe(writes);
    // A person picked a Site Login and raised the budget; a node was removed.
    nodeIn(entry, 'Try steps').credentials = { playwrightSiteLoginApi: { id: 'c-hand', name: 'By hand' } };
    nodeIn(entry, 'Try steps').parameters.options.signInsPerHour = 20;
    entry.nodes = entry.nodes.filter((n: any) => n.name !== 'Unknown action');
    const path = nodeIn(entry, 'Agent request').parameters.path;
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    const after = entryOf(fake.state.workflows);
    expect(after.id).toBe(entry.id);
    expect(fake.state.workflows.filter((w) => w.name === ENTRY_NAME)).toHaveLength(1);
    expect(nodeIn(after, 'Unknown action')).toBeDefined();
    // The Site Login picked by hand stays; RPA Step Verification is this run's.
    const verify = fake.state.credentials.find((c) => c.type === 'rpaStepVerifyApi')!;
    expect(nodeIn(after, 'Try steps').credentials).toEqual({ playwrightSiteLoginApi: { id: 'c-hand', name: 'By hand' }, rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' } });
    expect(nodeIn(after, 'Try steps').parameters.options.signInsPerHour).toBe(20);
    expect(nodeIn(after, 'Agent request').parameters.path).toBe(path);
    expect(headerOf(fake.state.credentials)).toHaveLength(1);
    expect(after.active).toBe(true);
    expect(r.stdout).toMatch(/updated +workflow "RPA: Coding agent access"/);
  });

  it("an entry brought up to date keeps every setting a person set on Try steps and Import for approval; only the template's wiring is refreshed", async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const entry = entryOf(fake.state.workflows);
    const personal = {
      allowPrivateNetwork: true, saveTrace: 'onFailure', maxSeconds: 300, timeout: 60, viewport: { size: { width: 1600, height: 900 } },
      allowedHosts: 'intranet.example', breakerResetKey: 'k1', signInsPerHour: 3,
    };
    for (const name of ['Try steps', 'Import for approval']) {
      const node = nodeIn(entry, name);
      node.parameters.aiRepair = true;
      node.parameters.idPattern = 'ORD-\\d+';
      node.parameters.options = { ...node.parameters.options, ...personal };
      // The template's wiring, changed by hand: put back.
      node.parameters.sourceText = 'changed';
      node.parameters.operation = 'runSteps';
    }
    nodeIn(entry, 'Try steps').parameters.options.tryOnly = false;
    nodeIn(entry, 'Import for approval').parameters.options.version = 7;
    // An option the template brings that the person never had is filled in.
    delete nodeIn(entry, 'Try steps').parameters.options.signInsPerHour;
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    const after = entryOf(fake.state.workflows);
    const template = JSON.parse(readFileSync(new URL('../templates/coding-agent-access.json', import.meta.url), 'utf8'));
    for (const name of ['Try steps', 'Import for approval']) {
      const node = nodeIn(after, name);
      const t = template.nodes.find((n: any) => n.name === name);
      expect(node.parameters, name).toMatchObject({ aiRepair: true, idPattern: 'ORD-\\d+', sourceText: t.parameters.sourceText, operation: 'importSteps' });
      const { signInsPerHour: _s, ...rest } = personal;
      expect(node.parameters.options, name).toMatchObject(rest);
    }
    expect(nodeIn(after, 'Try steps').parameters.options).toMatchObject({ tryOnly: true, signInsPerHour: 10 });
    expect(nodeIn(after, 'Import for approval').parameters.options).toMatchObject({ version: nodeIn({ nodes: template.nodes }, 'Import for approval').parameters.options.version, signInsPerHour: 3 });
  });

  it('--allow-private-network turns Allow Private Network on on the entry\'s Try steps and Import for approval, made or kept', async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url, '--allow-private-network'), ENV)).code).toBe(0);
    for (const name of ['Try steps', 'Import for approval']) expect(nodeIn(entryOf(fake.state.workflows), name).parameters.options.allowPrivateNetwork, name).toBe(true);
    // Without the flag, an entry made with it on keeps it; a new one is made with it off.
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    expect(nodeIn(entryOf(fake.state.workflows), 'Try steps').parameters.options.allowPrivateNetwork).toBe(true);
    const plain = await n8n();
    expect((await run(setup(plain.url), ENV)).code).toBe(0);
    expect(nodeIn(entryOf(plain.state.workflows), 'Try steps').parameters.options).not.toHaveProperty('allowPrivateNetwork');
    // An entry that had it off gets it on with the flag.
    expect((await run(setup(plain.url, '--allow-private-network'), ENV)).code).toBe(0);
    for (const name of ['Try steps', 'Import for approval']) expect(nodeIn(entryOf(plain.state.workflows), name).parameters.options.allowPrivateNetwork, name).toBe(true);
  });

  it("rebuilding the entry keeps the person's options, and names each one that is looser than the template's, one line each", async () => {
    const fake = await n8n();
    const first = await run(setup(fake.url), ENV);
    expect(first.code, first.out).toBe(0);
    expect(first.stdout).not.toContain('Kept on the agent entry');
    const entry = entryOf(fake.state.workflows);
    const tryNode = nodeIn(entry, 'Try steps');
    const importNode = nodeIn(entry, 'Import for approval');
    tryNode.parameters.aiRepair = true;
    Object.assign(tryNode.parameters.options, { signInsPerHour: 0, saveTrace: 'always', allowPrivateNetwork: true, allowedHosts: 'cdn.example.com' });
    Object.assign(importNode.parameters.options, { signInsPerHour: 0, saveTrace: 'onFailure' });
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    const kept = lines(r.stdout).filter((l) => l.includes('Kept on the agent entry'));
    expect(kept).toEqual([
      '  Kept on the agent entry (Try steps, Import for approval), as set there: Sign-Ins Per Hour 0, no limit (the template has 10).',
      '  Kept on the agent entry (Try steps), as set there: Debug Trace Always (the template has Never).',
      '  Kept on the agent entry (Try steps), as set there: Allow Private Network on (the template has it off).',
      '  Kept on the agent entry (Try steps), as set there: AI Repair on (the template has it off).',
      '  Kept on the agent entry (Try steps), as set there: Also Allow These Sites cdn.example.com (the template has none).',
      '  Kept on the agent entry (Import for approval), as set there: Debug Trace On Failure (the template has Never).',
    ]);
    // Kept as they were.
    const now = entryOf(fake.state.workflows);
    expect(nodeIn(now, 'Try steps').parameters.options).toMatchObject({ signInsPerHour: 0, saveTrace: 'always', allowPrivateNetwork: true, allowedHosts: 'cdn.example.com' });
    expect(nodeIn(now, 'Try steps').parameters.aiRepair).toBe(true);
    // A higher limit is looser too; a lower one is not named.
    nodeIn(now, 'Try steps').parameters.options.signInsPerHour = 50;
    nodeIn(now, 'Import for approval').parameters.options.signInsPerHour = 3;
    const again = await run(setup(fake.url), ENV);
    expect(lines(again.stdout).filter((l) => l.includes('Sign-Ins Per Hour'))).toEqual(['  Kept on the agent entry (Try steps), as set there: Sign-Ins Per Hour 50 (the template has 10).']);
  });

  it('approval by email: RPA: Approve by email of the project on Send for approval, and what doctor reads in Set by setup', async () => {
    const fake = await n8n({ workflows: [approvalWorkflow()] });
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    const entry = entryOf(fake.state.workflows);
    expect(nodeIn(entry, 'Send for approval').disabled).toBeUndefined();
    expect(nodeIn(entry, 'Send for approval').parameters.workflowId).toEqual({ __rl: true, mode: 'list', value: 'w-3', cachedResultName: 'RPA: Approve by email' });
    expect(nodeIn(entry, 'Set by setup').parameters.assignments.assignments.map((a: any) => [a.name, a.value])).toEqual([
      ['emailApproval', true], ['approver', 'boss@example.com'], ['notifyApprovers', false], ['approvalSiteLoginId', ''], ['approvalSiteLogin', ''],
      ['importSiteLoginId', ''], ['importSiteLogin', ''],
    ]);
    // The Site Login its Sign steps signs for, by id and name: approve sends only steps imported with that one.
    const signsFor = approvalWorkflow();
    signsFor.nodes.find((n: any) => n.name === 'Sign steps').credentials = { playwrightSiteLoginApi: { id: 'c-site', name: 'Orders' } };
    const withSite = await n8n({ workflows: [signsFor] });
    expect((await run(setup(withSite.url), ENV)).code).toBe(0);
    expect(nodeIn(entryOf(withSite.state.workflows), 'Set by setup').parameters.assignments.assignments.slice(3, 5).map((a: any) => [a.name, a.value]))
      .toEqual([['approvalSiteLoginId', 'c-site'], ['approvalSiteLogin', 'Orders']]);
    // Unpublished, or with an email node without a mail account: not set up.
    for (const w of [approvalWorkflow({ active: false }), { ...approvalWorkflow(), nodes: approvalWorkflow().nodes.map((n: any) => (n.name === 'Ask for approval' ? { ...n, credentials: undefined } : n)) }]) {
      const other = await n8n({ workflows: [w] });
      expect((await run(setup(other.url), ENV)).code).toBe(0);
      expect(nodeIn(entryOf(other.state.workflows), 'Set by setup').parameters.assignments.assignments[0].value).toBe(false);
    }
  });

  describe('two approval workflows, one per site: which one the entry sends to', () => {
    /** An approval workflow whose Sign steps signs for `site` (none when undefined). */
    const approvalFor = (id: string, name: string, site?: { id: string; name: string }): Wf => {
      const w = approvalWorkflow({ id, name, versionId: `v-${id}`, projectId: HOME });
      if (site) w.nodes.find((n: any) => n.name === 'Sign steps').credentials = { playwrightSiteLoginApi: site };
      return w;
    };
    const SITE_B = { id: 'c-b', name: 'Site B' };
    const sendsTo = (w: any) => nodeIn(w, 'Send for approval');
    const facts = (w: any) => Object.fromEntries(nodeIn(w, 'Set by setup').parameters.assignments.assignments.map((a: any) => [a.name, a.value]));
    const TURNED_OFF = /approval by email off|signs for no Site Login|approve sends nothing/;

    it('a second one made for another site: the rerun keeps the entry\'s approval and turns nothing off', async () => {
      const fake = await n8n({ workflows: [approvalWorkflow()] });
      expect((await run(setup(fake.url), ENV)).code).toBe(0);
      expect(sendsTo(entryOf(fake.state.workflows)).parameters.workflowId.value).toBe('w-3');
      fake.state.workflows.push(approvalFor('w-3b', 'RPA: Approve by email (Site B)', SITE_B));
      const writes = fake.posts().length;
      const r = await run(setup(fake.url), ENV);
      expect(r.code, r.out).toBe(0);
      expect(r.out).not.toMatch(TURNED_OFF);
      expect(fake.posts().length, 'the entry is as it was').toBe(writes);
      const entry = entryOf(fake.state.workflows);
      expect(sendsTo(entry).disabled).toBeUndefined();
      expect(sendsTo(entry).parameters.workflowId).toEqual({ __rl: true, mode: 'list', value: 'w-3', cachedResultName: 'RPA: Approve by email' });
      expect(facts(entry)).toMatchObject({ emailApproval: true, approver: 'boss@example.com', approvalSiteLoginId: '' });
      // The person picks the other one in Send for approval: the next run keeps their choice.
      sendsTo(entry).parameters.workflowId = { __rl: true, mode: 'list', value: 'w-3b', cachedResultName: 'RPA: Approve by email (Site B)' };
      const again = await run(setup(fake.url), ENV);
      expect(again.code, again.out).toBe(0);
      const after = entryOf(fake.state.workflows);
      expect(sendsTo(after).parameters.workflowId.value).toBe('w-3b');
      expect(facts(after)).toMatchObject({ emailApproval: true, approvalSiteLoginId: 'c-b', approvalSiteLogin: 'Site B' });
      expect(again.out).not.toMatch(/approval by email off/);
      // One that is archived since is not kept: the one left fits.
      (fake.state.workflows.find((w) => w.id === 'w-3b') as any).isArchived = true;
      const archived = await run(setup(fake.url), ENV);
      expect(archived.code, archived.out).toBe(0);
      expect(sendsTo(entryOf(fake.state.workflows)).parameters.workflowId.value).toBe('w-3');
    });

    it("none picked yet: the one whose Sign steps signs for the entry's own Site Login", async () => {
      const workflows = () => [approvalFor('w-3', 'RPA: Approve by email'), approvalFor('w-3b', 'RPA: Approve by email (Site B)', SITE_B)];
      const withB = await n8n({ credentials: [{ ...SITE_B, type: 'playwrightSiteLoginApi', data: { password: 'p'.repeat(12) } }], workflows: workflows() });
      const r = await run(setup(withB.url, '--site-login', 'Site B'), ENV);
      expect(r.code, r.out).toBe(0);
      const entry = entryOf(withB.state.workflows);
      expect(sendsTo(entry).parameters.workflowId.value).toBe('w-3b');
      expect(facts(entry)).toMatchObject({ emailApproval: true, approvalSiteLoginId: 'c-b', importSiteLoginId: 'c-b' });
      // An entry with no Site Login: the one that signs for none.
      const plain = await n8n({ workflows: workflows() });
      expect((await run(setup(plain.url), ENV)).code).toBe(0);
      expect(sendsTo(entryOf(plain.state.workflows)).parameters.workflowId.value).toBe('w-3');
    });

    it('several still fit: approval stays as it was, and the run names them and says to pick one in Send for approval', async () => {
      const fake = await n8n({ workflows: [approvalFor('w-3', 'RPA: Approve by email'), approvalFor('w-3b', 'RPA: Approve by email (Site B)')] });
      const r = await run(setup(fake.url), ENV);
      expect(r.code, r.out).toBe(0);
      const entry = entryOf(fake.state.workflows);
      expect(sendsTo(entry).disabled).toBe(true);
      expect(sendsTo(entry).parameters.workflowId.value).toBe('');
      expect(facts(entry)).toMatchObject({ emailApproval: false, approvalSiteLoginId: '' });
      expect(lines(r.stdout)).toContain('  Approval by email: 2 workflows fit the agent entry, "RPA: Approve by email" (id w-3) and "RPA: Approve by email (Site B)" (id w-3b), so this run picked none. Pick one in the agent entry\'s "Send for approval" in n8n, then run this again.');
      expect(r.out).not.toMatch(/this project has no RPA: Approve by email/);
      // A rerun: nothing changed, nothing turned off, and the same words.
      const writes = fake.posts().length;
      const again = await run(setup(fake.url), ENV);
      expect(again.code, again.out).toBe(0);
      expect(fake.posts().length).toBe(writes);
      expect(again.out).not.toMatch(TURNED_OFF);
      expect(again.stdout).toContain('2 workflows fit the agent entry');
      // The person picks one: the next run turns approval by email on with it.
      sendsTo(entry).parameters.workflowId = { __rl: true, mode: 'list', value: 'w-3b', cachedResultName: 'RPA: Approve by email (Site B)' };
      const picked = await run(setup(fake.url), ENV);
      expect(picked.code, picked.out).toBe(0);
      const after = entryOf(fake.state.workflows);
      expect(sendsTo(after).disabled).toBeUndefined();
      expect(sendsTo(after).parameters.workflowId.value).toBe('w-3b');
      expect(facts(after).emailApproval).toBe(true);
      expect(picked.stdout).not.toContain('workflows fit the agent entry');
    });
  });

  it('the closing line names what a run changed on the entry, and "Nothing new was made" only when nothing was', async () => {
    const fake = await n8n({ credentials: [SITE] });
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    // The person set approval by email up: the next run rewires the entry, and says so (the rehearsal said "Nothing new").
    fake.state.workflows.push({ projectId: HOME, ...approvalWorkflow() });
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.stdout).not.toContain('Nothing new was made');
    expect(lines(r.stdout)).toContain('Changed the agent entry "RPA: Coding agent access" (approval by email on, approver boss@example.com, approve sends to "RPA: Approve by email").');
    // --site-login: the form's change and the entry's, both.
    const site = await run(setup(fake.url, '--site-login', 'Orders'), ENV);
    expect(site.code, site.out).toBe(0);
    expect(lines(site.stdout)).toContain('Changed the form "RPA: Import and approve a bot" (set where it was empty); the agent entry "RPA: Coding agent access" (the Site Login "Orders").');
    // Nothing to change: said so.
    const again = await run(setup(fake.url), ENV);
    expect(lines(again.stdout)).toContain('Nothing new was made: your project has the form and its credentials.');
    // Only the entry was missing: it is named as made.
    fake.state.workflows = fake.state.workflows.filter((w) => w.name !== ENTRY_NAME);
    const remade = await run(setup(fake.url), ENV);
    expect(lines(remade.stdout)).toContain('Made the agent entry "RPA: Coding agent access".');
  });

  it('--site-login: the entry tries, imports and checks with that Site Login, and Set by setup names the one it imports with', async () => {
    const fake = await n8n({ credentials: [SITE] });
    const r = await run(setup(fake.url, '--site-login', 'Orders'), ENV);
    expect(r.code, r.out).toBe(0);
    const entry = entryOf(fake.state.workflows);
    for (const name of ['Try steps', 'Import for approval', 'Check the active version']) {
      expect(nodeIn(entry, name).credentials.playwrightSiteLoginApi, name).toEqual({ id: 'c-site', name: 'Orders' });
    }
    // approve compares it with the one RPA: Approve by email signs for before Import for approval signs in.
    const named = (w: any) => nodeIn(w, 'Set by setup').parameters.assignments.assignments.filter((a: any) => a.name.startsWith('import')).map((a: any) => [a.name, a.value]);
    expect(named(entry)).toEqual([['importSiteLoginId', 'c-site'], ['importSiteLogin', 'Orders']]);
    // One a person set on Import for approval by hand is kept, and named.
    nodeIn(entry, 'Import for approval').credentials.playwrightSiteLoginApi = { id: 'c-hand', name: 'By hand' };
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    expect(named(entryOf(fake.state.workflows))).toEqual([['importSiteLoginId', 'c-hand'], ['importSiteLogin', 'By hand']]);
  });

  it("n8n's command line way: the same entry, imported with Available in MCP on and published", async () => {
    const f = await cliN8n();
    const r = await run(['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com'], f.env);
    expect(r.code, r.out).toBe(0);
    const s = f.state();
    const entry = entryOf(s.workflows);
    expect(entry.settings).toEqual({ executionOrder: 'v1', availableInMCP: true });
    expect(entry.activeVersionId).toBe(entry.versionId);
    const [header] = s.credentials.filter((c: any) => c.type === 'httpHeaderAuth');
    expect(nodeIn(entry, 'Agent request').credentials).toEqual({ httpHeaderAuth: { id: header.id, name: 'RPA agent entry header' } });
    expect(r.out).toContain(`Agent entry: "RPA: Coding agent access" (id ${entry.id})`);
    expectNoSecrets(r.out);
  });

  it('queue mode: the RPA Redis the form shares its breaker through goes on Try steps and Import for approval, switch on', async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const form = formsOf(fake)[0];
    const imp = nodeIn(form, 'Import steps');
    fake.state.credentials.push({ id: 'c-redis', name: 'Queue Redis', type: 'playwrightRedisApi', data: { host: 'redis' }, projectId: HOME });
    imp.credentials = { ...imp.credentials, playwrightRedisApi: { id: 'c-redis', name: 'Queue Redis' } };
    imp.parameters.shareAcrossWorkers = true;
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    const entry = entryOf(fake.state.workflows);
    for (const name of ['Try steps', 'Import for approval']) {
      expect(nodeIn(entry, name).credentials.playwrightRedisApi, name).toEqual({ id: 'c-redis', name: 'Queue Redis' });
      expect(nodeIn(entry, name).parameters.shareAcrossWorkers, name).toBe(true);
    }
    // A form without the switch on keeps no Redis on the entry either.
    const plainFake = await n8n();
    expect((await run(setup(plainFake.url), ENV)).code).toBe(0);
    expect(nodeIn(entryOf(plainFake.state.workflows), 'Try steps').parameters).not.toHaveProperty('shareAcrossWorkers');
  });

  it("a Site Login's own form (--new-workflow --site-login) leaves the entry alone", async () => {
    const fake = await n8n({ credentials: [SITE] });
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const before = JSON.stringify(entryOf(fake.state.workflows));
    const r = await run(setup(fake.url, '--new-workflow', '--site-login', 'Orders'), ENV);
    expect(r.code, r.out).toBe(0);
    expect(JSON.stringify(entryOf(fake.state.workflows))).toBe(before);
    expect(r.stdout).not.toContain('Agent entry:');
  });

  describe('named as up to 0.2.0: found, renamed in place, never made twice', () => {
    const NEW_FORM = 'RPA: Import and approve a bot';
    const byId = (fake: Fake, id: string) => fake.state.workflows.find((w) => w.id === id)!;
    const puts = (fake: Fake, id: string) => fake.posts().filter((r) => r.method === 'PUT' && r.path === `/api/v1/workflows/${id}`).length;
    /** A fake n8n set up by this version, then its form and entry given the names 0.2.0 gave them. */
    async function oldNamed() {
      const fake = await n8n();
      expect((await run(setup(fake.url), ENV)).code).toBe(0);
      const form = formsOf(fake)[0];
      const entry = entryOf(fake.state.workflows);
      form.name = OLD_FORM;
      entry.name = OLD_ENTRY;
      return { fake, form, entry, count: fake.state.workflows.length };
    }

    it('the form and the entry as they are: one write each gives them the new name, said in one line each; the next run writes nothing', async () => {
      const { fake, form, entry, count: workflows } = await oldNamed();
      const [formPuts, entryPuts] = [puts(fake, form.id), puts(fake, entry.id)];
      const r = await run(setup(fake.url), ENV);
      expect(r.code, r.out).toBe(0);
      expect(fake.state.workflows, 'no second form or entry').toHaveLength(workflows);
      expect(byId(fake, form.id)).toMatchObject({ name: NEW_FORM, active: true });
      expect(byId(fake, entry.id)).toMatchObject({ name: ENTRY_NAME, active: true });
      expect(puts(fake, form.id) - formPuts).toBe(1);
      expect(puts(fake, entry.id) - entryPuts).toBe(1);
      expect(count(r.stdout, `Renamed the form "${OLD_FORM}" (id ${form.id}) to "${NEW_FORM}", its name from this version on.`)).toBe(1);
      expect(count(r.stdout, `Renamed the agent entry "${OLD_ENTRY}" (id ${entry.id}) to "${ENTRY_NAME}", its name from this version on.`)).toBe(1);
      expect(r.stdout).toContain(`  Agent entry: "${ENTRY_NAME}" (id ${entry.id})`);
      // The rest as it was: the same nodes, the address and the entry's header.
      expect(nodeIn(byId(fake, form.id), 'Import a bot').parameters.options.path).toBe('rpa-import');
      expect(fake.state.credentials.filter((c) => c.type === 'httpHeaderAuth')).toHaveLength(1);
      const writes = fake.posts().length;
      const again = await run(setup(fake.url), ENV);
      expect(again.code, again.out).toBe(0);
      expect(fake.posts().length, 'nothing written').toBe(writes);
      expect(again.out).not.toContain('Renamed');
    });

    it('a form that differs, updated at a terminal: renamed in the same write; an entry that differs: renamed as it is brought up to date', async () => {
      const { fake, form, entry, count: workflows } = await oldNamed();
      form.nodes = form.nodes.filter((x: any) => x.name !== 'Notify approvers');
      entry.nodes = entry.nodes.filter((x: any) => x.name !== 'Unknown action');
      const [formPuts, entryPuts] = [puts(fake, form.id), puts(fake, entry.id)];
      const r = await runAtTerminal(setup(fake.url), ENV, [[/Update this form to this version\? \(y\/N\) /, 'y']]);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain(`and the workflow's id (its name becomes "${NEW_FORM}").`);
      expect(fake.state.workflows).toHaveLength(workflows);
      expect(byId(fake, form.id).name).toBe(NEW_FORM);
      expect(nodeIn(byId(fake, form.id), 'Notify approvers')).toBeDefined();
      expect(puts(fake, form.id) - formPuts, 'the update and the name in one write').toBe(1);
      expect(byId(fake, entry.id).name).toBe(ENTRY_NAME);
      expect(nodeIn(byId(fake, entry.id), 'Unknown action')).toBeDefined();
      expect(puts(fake, entry.id) - entryPuts).toBe(1);
      expect(count(r.out, 'Renamed the form')).toBe(1);
      expect(count(r.out, 'Renamed the agent entry')).toBe(1);
    });

    it('answered n at a terminal: the form keeps its name and nothing is written', async () => {
      const { fake, form } = await oldNamed();
      form.nodes = form.nodes.filter((x: any) => x.name !== 'Notify approvers');
      const writes = fake.posts().length;
      const r = await runAtTerminal(setup(fake.url), ENV, [[/Update this form to this version\? \(y\/N\) /, 'n']]);
      expect(r.code, r.out).toBe(0);
      expect(fake.posts().length).toBe(writes);
      expect(byId(fake, form.id).name).toBe(OLD_FORM);
    });

    it('a dated form and a Site Login\'s own form of the old name keep their date or Site Login', async () => {
      const fake = await n8n({ credentials: [SITE] });
      expect((await run(setup(fake.url), ENV)).code).toBe(0);
      expect((await run(setup(fake.url, '--new-workflow', '--site-login', 'Orders'), ENV)).code).toBe(0);
      const site = formsOf(fake).find((w) => w.name === `${NEW_FORM} (Orders)`)!;
      const main = formsOf(fake).find((w) => w.name === NEW_FORM)!;
      site.name = `${OLD_FORM} (Orders)`;
      main.name = `${OLD_FORM} (2026-01-02)`;
      const count = fake.state.workflows.length;
      const r = await run(setup(fake.url, '--new-workflow', '--site-login', 'Orders'), ENV);
      expect(r.code, r.out).toBe(0);
      expect(byId(fake, site.id).name).toBe(`${NEW_FORM} (Orders)`);
      const m = await run(setup(fake.url), ENV);
      expect(m.code, m.out).toBe(0);
      expect(byId(fake, main.id).name).toBe(`${NEW_FORM} (2026-01-02)`);
      expect(fake.state.workflows).toHaveLength(count);
    });

    it('not renamed when the project has a workflow of the new name already: n8n would show two', async () => {
      const { fake, form, entry } = await oldNamed();
      fake.state.workflows.push({ id: 'w-other', name: ENTRY_NAME, active: false, versionId: 'v', nodes: [], connections: {}, settings: {}, projectId: HOME });
      const r = await run(setup(fake.url), ENV);
      expect(r.code, r.out).toBe(0);
      expect(byId(fake, entry.id).name).toBe(OLD_ENTRY);
      expect(byId(fake, 'w-other').nodes).toEqual([]);
      expect(r.out).not.toContain('Renamed the agent entry');
      expect(byId(fake, form.id).name).toBe(NEW_FORM);
    });

    it("through n8n's command line: renamed in place by their ids, and published again", async () => {
      const f = await cliN8n();
      const guide = ['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com'];
      expect((await run(guide, f.env)).code).toBe(0);
      const s = f.state();
      for (const w of s.workflows) w.name = w.name === ENTRY_NAME ? OLD_ENTRY : w.name === NEW_FORM ? OLD_FORM : w.name;
      writeFileSync(f.stateFile, JSON.stringify(s));
      const r = await run(guide, f.env);
      expect(r.code, r.out).toBe(0);
      const after = f.state().workflows;
      expect(after.map((w) => [w.id, w.name])).toEqual(s.workflows.map((w) => [w.id, w.name === OLD_ENTRY ? ENTRY_NAME : w.name === OLD_FORM ? NEW_FORM : w.name]));
      for (const w of after) expect(w.activeVersionId, w.name).toBe(w.versionId);
      expect(r.out).toContain(`Renamed the form "${OLD_FORM}"`);
      expect(r.out).toContain(`Renamed the agent entry "${OLD_ENTRY}"`);
      expectFilesGone(f);
    });

    it('approval by email: RPA: Approve by email under its name up to 0.2.0 is found and picked as before', async () => {
      const fake = await n8n({ workflows: [approvalWorkflow({ name: SHIPPED_WORKFLOWS.approveByEmail.was })] });
      const r = await run(setup(fake.url), ENV);
      expect(r.code, r.out).toBe(0);
      const send = nodeIn(entryOf(fake.state.workflows), 'Send for approval');
      expect(send.disabled).toBeUndefined();
      expect(send.parameters.workflowId).toEqual({ __rl: true, mode: 'list', value: 'w-3', cachedResultName: SHIPPED_WORKFLOWS.approveByEmail.was });
      // It is never renamed: a person imported it, and may rename it.
      expect(fake.state.workflows.find((w) => w.id === 'w-3')!.name).toBe(SHIPPED_WORKFLOWS.approveByEmail.was);
    });
  });
});

describe('RPA: Approved steps: made, published and picked where it is called, on both ways in', () => {
  const READER_TEMPLATE = () => JSON.parse(readFileSync(new URL('../templates/approved-steps.json', import.meta.url), 'utf8'));
  const readerOf = (workflows: any[]) => workflows.find((w) => w.name === READER_NAME);
  const nodeIn = (w: any, name: string) => w.nodes.find((n: any) => n.name === name);
  const formOf = (fake: Fake) => formsOf(fake).find((w) => w.name === 'RPA: Import and approve a bot')!;
  const ENTRY_READS = ['Rows of the bot', 'Approved rows', 'Every row'];

  it('the API key way: made from its template in the project, only its own project may call it, published; the form and the entry call it by its id; three workflows in all', async () => {
    const fake = await n8n();
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    // What the person sees after setup: the reader, the form and the agent entry (before 0.3, the form and the entry).
    expect(fake.state.workflows.map((w) => w.name).sort()).toEqual([READER_NAME, ENTRY_NAME, 'RPA: Import and approve a bot'].sort());
    const reader = readerOf(fake.state.workflows);
    const t = READER_TEMPLATE();
    expect(reader).toMatchObject({ active: true, projectId: HOME, connections: t.connections });
    expect(reader.nodes).toEqual(t.nodes);
    // Least privilege: the workflows of its own project only, and never in the MCP.
    expect(reader.settings).toEqual({ executionOrder: 'v1', saveDataSuccessExecution: 'none', availableInMCP: false, callerPolicy: 'workflowsFromSameOwner' });
    expect(nodeIn(formOf(fake), 'Import steps').parameters.options.approvedStepsWorkflowId).toEqual(readerPicked(fake));
    for (const name of ENTRY_READS) expect(nodeIn(fake.state.workflows.find((w) => w.name === ENTRY_NAME), name).parameters.workflowId, name).toEqual(readerPicked(fake));
    // Every Import Steps node that writes a bot (not Try Only) holds the reader: no bot is handed over with its call unpicked.
    const writers = fake.state.workflows.flatMap((w) => w.nodes.filter((n: any) => n.type === 'n8n-nodes-rpa.playwright' && n.parameters?.operation === 'importSteps' && n.parameters?.options?.tryOnly !== true).map((n: any) => [w.name, n]));
    expect(writers.map(([w, n]) => `${w}: ${n.name}`).sort()).toEqual([`${ENTRY_NAME}: Import for approval`, 'RPA: Import and approve a bot: Import steps']);
    for (const [w, n] of writers) expect(n.parameters.options.approvedStepsWorkflowId, `${w}: ${n.name}`).toEqual(readerPicked(fake));
    expect(r.out).toContain(`created  workflow "${READER_NAME}" (id ${reader.id})`);
    // A second run writes nothing.
    const writes = fake.posts().length;
    const again = await run(setup(fake.url), ENV);
    expect(again.code, again.out).toBe(0);
    expect(fake.posts().length, 'nothing written').toBe(writes);
    expect(again.out).toContain(`reused   workflow "${READER_NAME}" (id ${reader.id})`);
  });

  it('one it has is used as it is, never written over: changed in n8n and unpublished, it is only published again; who may call it stays', async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const reader = readerOf(fake.state.workflows);
    reader.nodes = reader.nodes.filter((n: any) => n.name !== 'Rows');
    reader.settings = { ...(reader.settings as object), callerPolicy: 'workflowsFromAList', callerIds: 'w-bot-1, w-bot-2' };
    reader.active = false;
    const nodes = structuredClone(reader.nodes);
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    const after = readerOf(fake.state.workflows);
    expect(after.id).toBe(reader.id);
    expect(fake.state.workflows.filter((w) => w.name === READER_NAME)).toHaveLength(1);
    // Bringing it up to date is the shipped workflows' sync (setup/sync.mts: sync.test.ts), which asks first for one changed.
    expect(after.nodes).toEqual(nodes);
    expect(fake.state.requests.some((q) => q.method === 'PUT' && q.path === `/api/v1/workflows/${reader.id}`)).toBe(false);
    expect(after.settings).toEqual({ executionOrder: 'v1', saveDataSuccessExecution: 'none', availableInMCP: false, callerPolicy: 'workflowsFromAList', callerIds: 'w-bot-1, w-bot-2' });
    expect(after.active).toBe(true);
    expect(r.out).toContain(`reused   workflow "${READER_NAME}" (id ${reader.id}): RPA: Approved steps, not published: publishing it`);
    expect(nodeIn(formOf(fake), 'Import steps').parameters.options.approvedStepsWorkflowId.value).toBe(reader.id);
  });

  it('one of another project is never used: this project gets its own', async () => {
    const t = READER_TEMPLATE();
    const fake = await n8n({ workflows: [{ id: 'w-theirs', name: READER_NAME, active: true, versionId: 'v-t', nodes: t.nodes, connections: t.connections, settings: t.settings, projectId: 'P-team' }] });
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const mine = fake.state.workflows.filter((w) => w.name === READER_NAME && w.projectId === HOME);
    expect(mine).toHaveLength(1);
    expect(nodeIn(formOf(fake), 'Import steps').parameters.options.approvedStepsWorkflowId.value).toBe(mine[0].id);
    expect(fake.state.requests.some((q) => q.method !== 'GET' && q.path.includes('w-theirs'))).toBe(false);
  });

  it('a run again fills it on an installed form where it is empty or names a workflow that is gone, and says so; one picked by hand stays, and is said', async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const form = formOf(fake);
    // A form installed before this version: no Approved Steps Workflow.
    delete nodeIn(form, 'Import steps').parameters.options.approvedStepsWorkflowId;
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(nodeIn(formOf(fake), 'Import steps').parameters.options.approvedStepsWorkflowId).toEqual(readerPicked(fake));
    const reader = readerOf(fake.state.workflows);
    expect(r.stdout).toContain(`"${READER_NAME}" (id ${reader.id}) in Options → Approved Steps Workflow on "Import steps"`);
    expect(formOf(fake).active).toBe(true);
    // Gone: n8n no longer has it.
    nodeIn(formOf(fake), 'Import steps').parameters.options.approvedStepsWorkflowId = { __rl: true, mode: 'id', value: 'w-gone' };
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    expect(nodeIn(formOf(fake), 'Import steps').parameters.options.approvedStepsWorkflowId).toEqual(readerPicked(fake));
    // Picked by hand: a copy of it in this project, kept.
    const t = READER_TEMPLATE();
    fake.state.workflows.push({ id: 'w-copy', name: `${READER_NAME} (copy)`, active: true, versionId: 'v-c', nodes: t.nodes, connections: t.connections, settings: t.settings, projectId: HOME });
    nodeIn(formOf(fake), 'Import steps').parameters.options.approvedStepsWorkflowId = { __rl: true, mode: 'id', value: 'w-copy' };
    const kept = await run(setup(fake.url), ENV);
    expect(kept.code, kept.out).toBe(0);
    expect(nodeIn(formOf(fake), 'Import steps').parameters.options.approvedStepsWorkflowId.value).toBe('w-copy');
    expect(kept.stdout).toContain('Its Options → Approved Steps Workflow on "Import steps" names the workflow with id w-copy, and was left as it is');
  });

  it("the agent entry's Import for approval: filled where it is empty, a pick of the person's kept through the entry's update", async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const entry = fake.state.workflows.find((w) => w.name === ENTRY_NAME)!;
    const options = () => nodeIn(fake.state.workflows.find((w) => w.name === ENTRY_NAME), 'Import for approval').parameters.options;
    // An entry of an earlier version: none picked, and a node that differs, so the run brings it up to date.
    delete nodeIn(entry, 'Import for approval').parameters.options.approvedStepsWorkflowId;
    entry.nodes = entry.nodes.filter((n: any) => n.name !== 'Unknown action');
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    expect(options().approvedStepsWorkflowId).toEqual(readerPicked(fake));
    const mine = { __rl: true, mode: 'id', value: 'w-mine' };
    const now = fake.state.workflows.find((w) => w.name === ENTRY_NAME)!;
    nodeIn(now, 'Import for approval').parameters.options.approvedStepsWorkflowId = mine;
    now.nodes = now.nodes.filter((n: any) => n.name !== 'Unknown action');
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    expect(nodeIn(fake.state.workflows.find((w) => w.name === ENTRY_NAME), 'Unknown action')).toBeDefined();
    expect(options().approvedStepsWorkflowId).toEqual(mine);
  });

  it("an update of the form to this version keeps the Approved Steps Workflow it had", () => {
    const wf = structuredClone(template());
    const imp = wf.nodes.find((x: any) => x.name === 'Import steps');
    imp.parameters.options = { ...imp.parameters.options, approvedStepsWorkflowId: { __rl: true, mode: 'id', value: 'w-r' } };
    expect(updatedNodes(wf).find((x: any) => x.name === 'Import steps')!.parameters.options.approvedStepsWorkflowId).toEqual({ __rl: true, mode: 'id', value: 'w-r' });
  });

  it("n8n's command line way: the same, made and published once, picked on the form and the entry", async () => {
    const f = await cliN8n();
    const guide = ['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com'];
    const r = await run(guide, f.env);
    expect(r.code, r.out).toBe(0);
    const s = f.state();
    const reader = readerOf(s.workflows);
    expect(reader.activeVersionId).toBe(reader.versionId);
    expect(reader.settings).toMatchObject({ availableInMCP: false, callerPolicy: 'workflowsFromSameOwner' });
    const picked = { __rl: true, mode: 'list', value: reader.id, cachedResultName: READER_NAME };
    expect(nodeIn(cliForms(f)[0], 'Import steps').parameters.options.approvedStepsWorkflowId).toEqual(picked);
    for (const name of ENTRY_READS) expect(nodeIn(s.workflows.find((w) => w.name === ENTRY_NAME), name).parameters.workflowId, name).toEqual(picked);
    expect(nodeIn(s.workflows.find((w) => w.name === ENTRY_NAME), 'Import for approval').parameters.options.approvedStepsWorkflowId).toEqual(picked);
    const again = await run(guide, f.env);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain(`reused   workflow "${READER_NAME}" (id ${reader.id})`);
    expect(f.state().workflows.filter((w) => w.name === READER_NAME)).toHaveLength(1);
  });
});

describe('--browser-url on a project that has an RPA Browser: said, and only its address and token replaced, when asked and tested', () => {
  const NEW_BROWSER_TOKEN = 'new-browser-token-0123456789-abcdefghijklmnop';
  // The person's own settings beside the address and token: none of them is ever taken away.
  const OLD = { mode: 'playwright', wsUrl: 'ws://browser:3000/', token: BROWSER_TOKEN, fingerprint: 'ab'.repeat(32), privateNetwork: true, slowMo: 250 };
  const HAND: Cred = { id: 'c-hb', name: 'RPA Browser account', type: 'playwrightBrowserApi', projectId: HOME, data: OLD };
  const NEW_URL = 'wss://browser.example:3000/';
  const NEW_ENV = { ...ENV, RPA_BROWSER_TOKEN: NEW_BROWSER_TOKEN };
  const QUESTION = /Replace its address and token with wss:\/\/browser\.example:3000\/ and the token in RPA_BROWSER_TOKEN\? \(y\/N\) /;
  const ONLY = 'Only its Endpoint URL and Token would change: its Mode, Connection Line, Certificate Fingerprint, Private Network Endpoint and its other settings stay as they are. In Local Browser mode, or with a Connection Line filled in, it does not use the Endpoint URL and Token: change it in n8n instead.';
  const KEPT = 'The RPA Browser "RPA Browser account" (id c-hb) was kept as it is: its address and token were not changed.';
  const browsers = (fake: Fake) => credsOf(fake).filter((c) => c.type === 'playwrightBrowserApi');
  /** The requests that changed the person's RPA Browser: only its address and token, merged into what it has. */
  const patches = (fake: Fake) => fake.state.requests.filter((q) => q.method === 'PATCH' && q.path === '/api/v1/credentials/c-hb').map((q) => JSON.parse(q.body));

  it('without a terminal: kept as it is, and the normal output says so and how to change it', async () => {
    const fake = await n8n({ credentials: [HAND] });
    const r = await run(plain(fake.url, '--browser-url', NEW_URL), NEW_ENV);
    expect(r.code, r.out).toBe(0);
    expect(browsers(fake)).toEqual([HAND]);
    expect(lines(r.stdout)).toContain(`${KEPT} To use ${NEW_URL} and the token in RPA_BROWSER_TOKEN, run this again at a terminal and answer y, or change them in that credential in n8n.`);
    expect(fake.state.requests.some((q) => q.path.endsWith('/test'))).toBe(false);
    expectNoSecrets(r.out, [NEW_BROWSER_TOKEN]);
  });

  it('at a terminal, y: tested first in a credential of their own that is removed, then only the address and token are replaced; every other setting stays', async () => {
    const fake = await n8n({ credentials: [HAND] });
    const r = await runAtTerminal(plain(fake.url, '--browser-url', NEW_URL), NEW_ENV, [[QUESTION, 'y']]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('Your project has the RPA Browser "RPA Browser account" (id c-hb).');
    expect(r.out).toContain(ONLY);
    expect(browsers(fake)).toHaveLength(1);
    expect(browsers(fake)[0].data).toEqual({ ...OLD, wsUrl: NEW_URL, token: NEW_BROWSER_TOKEN });
    expect(patches(fake)).toEqual([{ name: 'RPA Browser account', type: 'playwrightBrowserApi', data: { wsUrl: NEW_URL, token: NEW_BROWSER_TOKEN }, isPartialData: true }]);
    const trial = fake.state.requests.find((q) => q.method === 'POST' && q.path === '/api/v1/credentials' && JSON.parse(q.body).name === 'RPA Browser (testing a new address)');
    expect(trial).toBeDefined();
    expect(fake.state.requests.some((q) => q.method === 'DELETE' && q.path.startsWith('/api/v1/credentials/'))).toBe(true);
    expect(r.out).toContain(`Replaced the address and token of the RPA Browser "RPA Browser account" (id c-hb): it now points at ${NEW_URL}, after they passed the test (${BROWSER_CONNECTED}). Its other settings stayed as they were.`);
    expect(r.out).toContain('Changed the address and token of "RPA Browser account".');
    expectNoSecrets(r.out, [NEW_BROWSER_TOKEN]);
  });

  it('a credential in another mode keeps its mode: the question says it does not use the address and token there, and y changes only those two', async () => {
    const LOCAL: Cred = { ...HAND, data: { mode: 'local', headless: false, slowMo: 500 } };
    const fake = await n8n({ credentials: [LOCAL] });
    const r = await runAtTerminal(plain(fake.url, '--browser-url', NEW_URL), NEW_ENV, [[QUESTION, 'y']]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(ONLY);
    expect(browsers(fake)[0].data).toEqual({ mode: 'local', headless: false, slowMo: 500, wsUrl: NEW_URL, token: NEW_BROWSER_TOKEN });
    expect(patches(fake).map((p) => Object.keys(p.data).sort())).toEqual([['token', 'wsUrl']]);
  });

  it('a failed test keeps the old ones; Enter keeps them; no question without --browser-url', async () => {
    const fake = await n8n({ credentials: [HAND], browserTest: 'error' });
    const failed = await runAtTerminal(plain(fake.url, '--browser-url', NEW_URL), NEW_ENV, [[QUESTION, 'y']]);
    expect(failed.code, failed.out).toBe(0);
    expect(browsers(fake)).toEqual([HAND]);
    expect(failed.out).toContain(`Not replaced: the new address and token did not pass the test: ${BROWSER_REFUSED}`);
    expect(failed.out).toContain(KEPT);
    const enter = await runAtTerminal(plain(fake.url, '--browser-url', NEW_URL), NEW_ENV, [[QUESTION, '']]);
    expect(enter.code, enter.out).toBe(0);
    expect(browsers(fake)).toEqual([HAND]);
    expect(enter.out).toContain(KEPT);
    const none = await runAtTerminal(plain(fake.url), ENV, []);
    expect(none.code, none.out).toBe(0);
    expect(none.out).not.toMatch(/Replace its address and token|was kept as it is/);
    expect(patches(fake)).toEqual([]);
    expectNoSecrets(failed.out + enter.out, [NEW_BROWSER_TOKEN]);
  });

  it('where n8n cannot test them, it asks again, default no: Enter keeps the old ones, y replaces only the address and token untested; the test credential is removed', async () => {
    const fake = await n8n({ credentials: [HAND], test: 'forbidden' });
    const AGAIN = /Replace them untested\? The old address and token will be gone\. \(y\/N\) /;
    const kept = await runAtTerminal(plain(fake.url, '--browser-url', NEW_URL), NEW_ENV, [[QUESTION, 'y'], [AGAIN, '']]);
    expect(kept.code, kept.out).toBe(0);
    expect(kept.out).toContain('The new address and token could not be tested first (');
    expect(kept.out).toContain('the scope credential:read');
    expect(browsers(fake)).toEqual([HAND]);
    expect(kept.out).toContain(KEPT);
    const replaced = await runAtTerminal(plain(fake.url, '--browser-url', NEW_URL), NEW_ENV, [[QUESTION, 'y'], [AGAIN, 'y']]);
    expect(replaced.code, replaced.out).toBe(0);
    expect(browsers(fake)).toHaveLength(1);
    expect(browsers(fake)[0].data).toEqual({ ...OLD, wsUrl: NEW_URL, token: NEW_BROWSER_TOKEN });
    expect(replaced.out).toContain(`Replaced the address and token of the RPA Browser "RPA Browser account" (id c-hb): it now points at ${NEW_URL}, untested. Its other settings stayed as they were.`);
    expect(credsOf(fake).some((c) => c.name === 'RPA Browser (testing a new address)')).toBe(false);
    expectNoSecrets(kept.out + replaced.out, [NEW_BROWSER_TOKEN]);
  });

  it("through n8n's command line, which can only replace all of a credential's settings: kept, nothing asked, and said how to change it", async () => {
    const f = await cliN8n({ credentials: [HAND] });
    const args = ['setup', '--url', f.url, '--approver', 'ops@example.com', '--browser-url', NEW_URL];
    const r = await runAtTerminal(args, { ...f.env, RPA_BROWSER_TOKEN: NEW_BROWSER_TOKEN }, []);
    expect(r.code, r.out).toBe(0);
    expect(cliCreds(f).find((c) => c.id === 'c-hb')!.data).toEqual(OLD);
    expect(r.out).not.toMatch(/Replace its address and token/);
    expect(r.out).toContain(`${KEPT} n8n's command line can only replace all of a credential's settings at once, which would take the others away: change its Endpoint URL and Token in that credential in n8n, or run this with --api-key at a terminal.`);
    expectNoSecrets(r.out, [NEW_BROWSER_TOKEN]);
  });
});

describe('an existing form: empty Browser and Site Login slots, and Allow Private Network, are filled; a set one is never replaced', () => {
  const BROWSER_ENV = { ...ENV, RPA_BROWSER_TOKEN: BROWSER_TOKEN };
  const node = (wf: { nodes: any[] }, name: string) => wf.nodes.find((n) => n.name === name);
  const templateOptions = () => JSON.parse(readFileSync(TEMPLATE, 'utf8')).nodes.find((n: { name: string }) => n.name === 'Import steps').parameters.options;

  it("the browser guide's command after a Windows setup: the form gets the browser, the sample Site Login and Allow Private Network, says so, and is published again", async () => {
    const fake = await n8n();
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const [wf] = formsOf(fake);
    const r = await run(plain(fake.url, '--browser-url', 'ws://browser:3000/', '--sample-site'), BROWSER_ENV);
    expect(r.code, r.out).toBe(0);
    expect(formsOf(fake)).toHaveLength(1);
    const after = formsOf(fake)[0];
    expect(after.id).toBe(wf.id);
    const browser = credOf(fake, 'playwrightBrowserApi');
    const site = credOf(fake, 'playwrightSiteLoginApi');
    expect(node(after, 'Import steps').credentials).toMatchObject({ playwrightBrowserApi: { id: browser.id, name: 'RPA Browser' }, playwrightSiteLoginApi: { id: site.id, name: 'RPA Site Login (sample site)' } });
    expect(node(after, 'Sign steps').credentials.playwrightSiteLoginApi).toEqual({ id: site.id, name: 'RPA Site Login (sample site)' });
    expect(node(after, 'Import steps').parameters.options).toEqual({ ...templateOptions(), allowPrivateNetwork: true, approvedStepsWorkflowId: readerPicked(fake) });
    expect(after.active).toBe(true);
    expect(fake.state.requests.filter((q) => q.method === 'POST' && q.path === `/api/v1/workflows/${wf.id}/activate`).length).toBeGreaterThan(1);
    expect(lines(r.stdout)).toContain(`Set on the form "RPA: Import and approve a bot" (id ${wf.id}), where it was empty: "RPA Browser" (id ${browser.id}) on "Import steps", "RPA Site Login (sample site)" (id ${site.id}) on "Import steps" and "Sign steps", and Options → Allow Private Network on "Import steps".`);
    expect(r.stdout).toContain('Changed the form "RPA: Import and approve a bot" (set where it was empty); the agent entry "RPA: Coding agent access" (the Site Login "RPA Site Login (sample site)", the RPA Browser "RPA Browser", Allow Private Network on).');
    expect(r.stdout).toContain('  Private network: on.');
    expect(r.out).not.toMatch(/without what you asked for|Its credentials were left as they are/);
  });

  it('a slot the person set is never replaced: another Site Login on Import steps, Allow Private Network turned off; what is left to do is said', async () => {
    const site = (id: string, name: string): Cred => ({ id, name, type: 'playwrightSiteLoginApi', projectId: HOME, data: { username: 'u', password: 'made-up-site-pw' } });
    const fake = await n8n({ credentials: [site('c-site', 'RPA Site Login account'), site('c-mine', 'Picked by hand')] });
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const [wf] = formsOf(fake);
    node(wf, 'Import steps').credentials.playwrightSiteLoginApi = { id: 'c-mine', name: 'Picked by hand' };
    node(wf, 'Import steps').parameters.options = { ...node(wf, 'Import steps').parameters.options, allowPrivateNetwork: false };
    const before = JSON.stringify(formsOf(fake));
    const r = await run(plain(fake.url, '--site-login', 'RPA Site Login account', '--allow-private-network'), ENV);
    expect(r.code, r.out).toBe(0);
    expect(JSON.stringify(formsOf(fake))).toBe(before);
    expect(r.stdout).toContain('The form was left as it is, without what you asked for: in n8n, pick "RPA Site Login account" (id c-site) on "Import steps" and "Sign steps", and turn on Options → Allow Private Network on "Import steps", then publish it again.');
    expect(r.stdout).not.toContain('where it was empty');
  });

  it('an RPA Browser made after the form (the Windows browser): a run again puts it on Import steps', async () => {
    const fake = await n8n();
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    fake.state.credentials.push({ id: 'c-win', name: 'RPA Browser account', type: 'playwrightBrowserApi', projectId: HOME, data: { mode: 'playwright', wsUrl: 'wss://win-1:3000/', token: BROWSER_TOKEN } });
    const r = await run(plain(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    const [wf] = formsOf(fake);
    expect(node(wf, 'Import steps').credentials.playwrightBrowserApi).toEqual({ id: 'c-win', name: 'RPA Browser account' });
    expect(lines(r.stdout)).toContain(`Set on the form "RPA: Import and approve a bot" (id ${wf.id}), where it was empty: "RPA Browser account" (id c-win) on "Import steps".`);
  });

  it("through n8n's command line: filled the same way", async () => {
    const f = await cliN8n();
    expect((await run(['setup', '--url', f.url, '--approver', 'ops@example.com'], f.env)).code).toBe(0);
    const r = await run(['setup', '--url', f.url, '--browser-url', 'ws://browser:3000/', '--sample-site'], { ...f.env, RPA_BROWSER_TOKEN: BROWSER_TOKEN });
    expect(r.code, r.out).toBe(0);
    const s = f.state();
    const [wf] = s.workflows.filter((w: any) => w.name === 'RPA: Import and approve a bot');
    const site = s.credentials.find((c: any) => c.type === 'playwrightSiteLoginApi')!;
    const browser = s.credentials.find((c: any) => c.type === 'playwrightBrowserApi')!;
    expect(node(wf, 'Import steps').credentials).toMatchObject({ playwrightBrowserApi: { id: browser.id }, playwrightSiteLoginApi: { id: site.id } });
    expect(node(wf, 'Sign steps').credentials.playwrightSiteLoginApi.id).toBe(site.id);
    expect(node(wf, 'Import steps').parameters.options.allowPrivateNetwork).toBe(true);
    expect(wf.activeVersionId).toBe(wf.versionId);
    expect(r.stdout).toContain('where it was empty');
  });
});

describe('--control: the RPA Control credential from a key file, stored with its address, tested as the node tests it', () => {
  // The client key is made at test time and written to a file only this user can read (unless a test says otherwise); never committed.
  const keyFile = (text: string, mode = 0o600) => {
    const dir = mkdtempSync(join(tmpdir(), 'rpa-control-key-'));
    cliRoots.push(dir);
    const file = join(dir, 'client.key');
    writeFileSync(file, text, { mode });
    chmodSync(file, mode);
    return file;
  };
  const newKey = (prefix = 'rpa_ck_') => `${prefix}${randomBytes(32).toString('base64url')}`;
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  /** Text padded with spaces to exactly `size` bytes. */
  const padTo = (text: string, size: number) => text + ' '.repeat(size - Buffer.byteLength(text));
  const withControl = (url: string, file: string, ...more: string[]) => setup(url, '--control', 'https://rpa.example.com', '--control-key-file', file, ...more);
  const controlOf = (fake: Fake) => fake.state.credentials.filter((c) => c.type === 'rpaControlApi');
  const ADVICE = '--control-key-file: other users of this computer may read the file (mode 644): make it readable by you alone (chmod 600).';

  it('makes the credential with the key stored for the --control address, n8n tests it, and the closing lines say so; a second run keeps it', async () => {
    const fake = await n8n();
    const key = newKey();
    const { cert } = selfSignedCert('rpa.example.com');
    const caDir = mkdtempSync(join(tmpdir(), 'rpa-control-ca-'));
    cliRoots.push(caDir);
    writeFileSync(join(caDir, 'ca.pem'), cert);
    const r = await run(withControl(fake.url, keyFile(`${key}\n`), '--control-ca-file', join(caDir, 'ca.pem')), ENV);
    expect(r.code, r.out).toBe(0);
    const [control] = controlOf(fake);
    expect(control).toMatchObject({ name: 'RPA Control', projectId: HOME, data: { url: 'https://rpa.example.com', clientKey: `${key}@rpa.example.com:443`, ca: cert.trim() } });
    expect(fake.state.requests.filter((q) => q.path === `/api/v1/credentials/${control.id}/test`)).toHaveLength(1);
    expect(r.out).toContain(`testing  credential "RPA Control" (id ${control.id}): n8n connects to RPA Control`);
    expect(r.stdout).toContain(`RPA Control is connected (credential "RPA Control" (id ${control.id})). The test said: ${CONTROL_CONNECTED}\n`);
    // The machines connect to RPA Control: no line about connecting one directly.
    expect(r.stdout).not.toContain('run this again with --windows');
    expect(r.out).not.toContain('other users of this computer may read the file');
    expectNoSecrets(r.out, [key]);

    // A key file others may read: one line of advice, and the run goes on.
    const again = await run(withControl(fake.url, keyFile(newKey(), 0o644)), ENV);
    expect(again.code, again.out).toBe(0);
    expect(again.out.split(ADVICE)).toHaveLength(2);
    expect(controlOf(fake)).toEqual([control]);
    expect(again.stdout).toContain(`Your project has the RPA Control credential "RPA Control" (id ${control.id}): it was kept as it is, so https://rpa.example.com:443 and the key in --control-key-file were not used. To use them, change its RPA Control URL and Client Key in n8n.`);
    expectNoSecrets(again.out, [key]);
  });

  it('a key RPA Control refuses: the reason in the closing lines, and the run ends with 0', async () => {
    const fake = await n8n({ controlTest: 'error' });
    const key = newKey();
    const r = await run(withControl(fake.url, keyFile(key)), ENV);
    expect(r.code, r.out).toBe(0);
    const [control] = controlOf(fake);
    expect(r.stdout).toContain(`RPA Control is not connected yet (credential "RPA Control" (id ${control.id})).\n  Reason:     ${CONTROL_REFUSED}\n`);
    expectNoSecrets(r.out, [key]);
  });

  it('an n8n that echoes the credential it was sent shows neither the key nor the value stored with its address', async () => {
    const fake = await n8n({ echo: 'rpaControlApi' });
    const key = newKey();
    const r = await run(withControl(fake.url, keyFile(key)), ENV);
    expect(r.code, r.out).not.toBe(0);
    // The echo reached the output, within the part the command shows: only the redactor keeps the key out of it.
    expect(r.out).toContain('invalid clientKey: ');
    expectNoSecrets(r.out, [key, `${key}@rpa.example.com:443`, key.slice(0, 24)]);
  });

  it('refuses before anything is sent: a missing flag, a key on the command line (also in a repeated flag), a file it cannot read, over 64 KiB or not a regular file, what the node would refuse; never shows the key or the path', async () => {
    const fake = await n8n();
    const key = newKey();
    const fifoDir = mkdtempSync(join(tmpdir(), 'rpa-control-fifo-'));
    cliRoots.push(fifoDir);
    // A named pipe nobody writes to: opened without blocking, so it is refused at once instead of waited on.
    execFileSync('mkfifo', [join(fifoDir, 'client.key')]);
    const keyInFlag = /An RPA Control secret was given in a flag, where it stays in your shell history and the process list: make a new client key in RPA Control, revoke this one/;
    const notRegular = /--control-key-file: not a regular file \(a pipe, a device or a folder\): give the file itself\. Nothing was sent to n8n\./;
    const cases: [string, string[], RegExp, string[]][] = [
      ['no key file', setup(fake.url, '--control', 'https://rpa.example.com'), /--control needs --control-key-file: the file that holds the client key RPA Control made for this n8n\./, []],
      ['key file alone', setup(fake.url, '--control-key-file', keyFile(key)), /--control-key-file applies only with --control, RPA Control's address\./, []],
      ['CA file alone', setup(fake.url, '--control-ca-file', keyFile('x')), /--control-ca-file applies only with --control, RPA Control's address\./, []],
      ['pool alone', setup(fake.url, '--control-pool', 'erp'), /--control-pool applies only with --control, RPA Control's address\./, []],
      ['a pool RPA Control would not take', withControl(fake.url, keyFile(key), '--control-pool', 'erp pool'), /--control-pool must be a pool's name as RPA Control names it, such as erp: 1 to 63 of A-Z a-z 0-9 \. _ -, starting with a letter or digit\./, [key]],
      ['a pool as an expression', withControl(fake.url, keyFile(key), '--control-pool', '={{ 1 }}'), /--control-pool must be a pool's name as RPA Control names it/, [key]],
      ['key as the key file', setup(fake.url, '--control', 'https://rpa.example.com', '--control-key-file', key), keyInFlag, [key]],
      ['key in the address', setup(fake.url, '--control', `https://rpa.example.com/?key=${key}`, '--control-key-file', keyFile(key)), keyInFlag, [key]],
      ['key in a repeated flag', setup(fake.url, '--control', key, '--control', 'https://rpa.example.com', '--control-key-file', keyFile(key)), keyInFlag, [key]],
      ['key as the CA file', withControl(fake.url, keyFile(key), '--control-ca-file', key), keyInFlag, [key]],
      ['no such file', withControl(fake.url, '/nonexistent/rpa-secret-path/client.key'), /--control-key-file: the file could not be read \(ENOENT\)\. Nothing was sent to n8n\./, ['rpa-secret-path']],
      ['65,537 bytes', withControl(fake.url, keyFile(padTo(`${key}\n`, 65_537))), /--control-key-file: give a file of at most 64 KiB\. Nothing was sent to n8n\./, [key]],
      // 65,536 bytes are read: the refusal is the node's, for the address the key is stored with.
      ['65,536 bytes, another address', withControl(fake.url, keyFile(padTo(`${key}@other.example.com\n`, 65_536))), /This client key belongs to other\.example\.com:443, not to rpa\.example\.com:443 \(the RPA Control URL\)/, [key]],
      ['a folder', withControl(fake.url, tmpdir()), notRegular, []],
      ['a named pipe', withControl(fake.url, join(fifoDir, 'client.key')), notRegular, []],
      ['http to another host', setup(fake.url, '--control', 'http://rpa.example.com', '--control-key-file', keyFile(key)), /The RPA Control URL in the RPA Control credential is refused: give RPA Control's host name with https:\/\/ or wss:\/\//, [key]],
      ['an admin key', withControl(fake.url, keyFile(newKey('rpa_ak_'))), /is RPA Control's admin key, which never goes into n8n/, []],
      ['two keys', withControl(fake.url, keyFile(`${key} ${key}`)), /is not a client key: one starts with rpa_ck_ and has 50 characters, not counting the @ and the address after it\./, [key]],
      ['a CA file with a private key', withControl(fake.url, keyFile(key), '--control-ca-file', keyFile(selfSignedCert('x').key)), /The CA Certificate in the RPA Control credential holds a private key/, [key]],
    ];
    for (const [name, args, message, secrets] of cases) {
      const r = await run(args, ENV);
      expect(r.code, `${name}: ${r.out}`).toBe(2);
      expect(r.out, name).toMatch(message);
      expectNoSecrets(r.out, secrets);
    }
    expect(fake.state.requests).toEqual([]);
  });

  it("hands RPA Control on: a new form's Import steps gets this project's RPA Control (never another project's) in the slot it only passes on, and --control-pool in Options → Pool Name for the Workflow File; the closing lines say what the handed-over workflow does", async () => {
    const ELSEWHERE: Cred = { id: 'c-else', name: 'RPA Control', type: 'rpaControlApi', data: { url: 'https://rpa.example.com', clientKey: 'another-project' }, projectId: 'P-other' };
    const fake = await n8n({ credentials: [ELSEWHERE] });
    const key = newKey();
    const r = await run(withControl(fake.url, keyFile(key), '--control-pool', 'erp'), ENV);
    expect(r.code, r.out).toBe(0);
    const mine = controlOf(fake).find((c) => c.projectId === HOME)!;
    expect(mine.id).not.toBe('c-else');
    const [wf] = formsOf(fake);
    const imp = wf.nodes.find((n: any) => n.name === 'Import steps');
    expect(imp.credentials.rpaControlApi).toEqual({ id: mine.id, name: 'RPA Control' });
    expect(imp.parameters.options.handOverPool).toBe('erp');
    // Only Import steps holds it, and only to pass it on.
    for (const n of wf.nodes.filter((x: any) => x.name !== 'Import steps')) expect(n.credentials ?? {}, n.name).not.toHaveProperty('rpaControlApi');
    expect(fake.state.requests.filter((x) => x.path.startsWith('/api/v1/credentials/c-else'))).toEqual([]);
    expect(r.stdout).toContain(`The workflow the form gives you runs desktop bots Through RPA Control with "RPA Control" (id ${mine.id}), on a free machine of the pool "erp".\n`);
    expect(r.out).not.toContain('No Windows machine is connected');
    expectNoSecrets(r.out, [key]);
  });

  it('an existing form: RPA Control and its pool are set where empty and never replaced; without a pool the closing lines say Pool Name is left to fill in, and give the flag', async () => {
    const fake = await n8n();
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const [wf] = formsOf(fake);
    const imp = () => formsOf(fake)[0].nodes.find((n: any) => n.name === 'Import steps');
    const r = await run(withControl(fake.url, keyFile(newKey())), ENV);
    expect(r.code, r.out).toBe(0);
    const [control] = controlOf(fake);
    expect(imp().credentials.rpaControlApi).toEqual({ id: control.id, name: 'RPA Control' });
    expect(imp().parameters.options).not.toHaveProperty('handOverPool');
    expect(lines(r.stdout)).toContain(`Set on the form "RPA: Import and approve a bot" (id ${wf.id}), where it was empty: "RPA Control" (id ${control.id}) on "Import steps".`);
    const noPool = `The workflow the form gives you runs desktop bots Through RPA Control with "RPA Control" (id ${control.id}), with Pool Name left to fill in: the form has no pool. To set it, type it in Options → Pool Name for the Workflow File on "Import steps" in n8n, or run this again with --control-pool "<the pool your client key was made for>" beside --control and --control-key-file.\n`;
    expect(r.stdout).toContain(noPool);
    // Run again without --control (for the form's address): the same line, and never the direct connection's.
    const bare = await run(plain(fake.url), ENV);
    expect(bare.code, bare.out).toBe(0);
    expect(bare.stdout).toContain(noPool);
    expect(bare.out).not.toContain('No Windows machine is connected');

    const pooled = await run(withControl(fake.url, keyFile(newKey()), '--control-pool', 'erp'), ENV);
    expect(pooled.code, pooled.out).toBe(0);
    expect(imp().credentials.rpaControlApi).toEqual({ id: control.id, name: 'RPA Control' });
    expect(imp().parameters.options.handOverPool).toBe('erp');
    expect(lines(pooled.stdout)).toContain(`Set on the form "RPA: Import and approve a bot" (id ${wf.id}), where it was empty: the pool "erp" in Options → Pool Name for the Workflow File on "Import steps".`);
    const onPool = `The workflow the form gives you runs desktop bots Through RPA Control with "RPA Control" (id ${control.id}), on a free machine of the pool "erp".\n`;
    expect(pooled.stdout).toContain(onPool);
    const bareAgain = await run(plain(fake.url), ENV);
    expect(bareAgain.stdout).toContain(onPool);
    expect(bareAgain.out).not.toContain('No Windows machine is connected');

    // Set now: another pool is said, never written over it.
    const before = JSON.stringify(formsOf(fake));
    const other = await run(withControl(fake.url, keyFile(newKey()), '--control-pool', 'finance'), ENV);
    expect(other.code, other.out).toBe(0);
    expect(JSON.stringify(formsOf(fake))).toBe(before);
    expect(other.stdout).toContain('The form was left as it is, without what you asked for: in n8n, type "finance" in Options → Pool Name for the Workflow File on "Import steps" (it says "erp"), then publish it again.');
    expect(other.stdout).not.toContain('where it was empty');
  });

  it('a project with RPA Control and no RPA Desktop Runner, set up without --control: the closing lines say the form does not pass it on and how to, never "No Windows machine is connected"; another project\'s RPA Control does not count', async () => {
    const MINE: Cred = { id: 'c-ctl', name: 'RPA Control', type: 'rpaControlApi', data: { url: 'https://rpa.example.com', clientKey: 'mine' }, projectId: HOME };
    const SECOND: Cred = { ...MINE, id: 'c-ctl-2', name: 'RPA Control (finance)' };
    const ELSEWHERE: Cred = { ...MINE, id: 'c-else', projectId: 'P-other' };
    const one = await n8n({ credentials: [MINE, ELSEWHERE] });
    const r = await run(plain(one.url), ENV);
    expect(r.code, r.out).toBe(0);
    // Nothing is put on the form without --control: only said.
    expect(formsOf(one)[0].nodes.find((n: any) => n.name === 'Import steps').credentials ?? {}).not.toHaveProperty('rpaControlApi');
    expect(lines(r.stdout)).toContain('Your project has the RPA Control credential "RPA Control" (id c-ctl), but the form does not pass it on, so the desktop bots of the workflow it gives you have no machine to run on. To pass it on, pick it on "Import steps" in n8n as RPA Control (only passed on to the workflow file) and type its pool in Options → Pool Name for the Workflow File, or run this again with --control, --control-key-file and --control-pool "<the pool your client key was made for>".');
    expect(r.out).not.toContain('No Windows machine is connected');
    expect(r.out).not.toContain('c-else');
    // Only listed (ids and names): no credential is read one by one.
    expect(one.state.requests.filter((x) => /^\/api\/v1\/credentials\/c-/.test(x.path))).toEqual([]);

    const several = await n8n({ credentials: [MINE, SECOND] });
    const s = await run(plain(several.url), ENV);
    expect(s.code, s.out).toBe(0);
    expect(lines(s.stdout)).toContain('Your project has 2 RPA Control credentials, "RPA Control" (id c-ctl) and "RPA Control (finance)" (id c-ctl-2), and the form passes none on, so the desktop bots of the workflow it gives you have no machine to run on. To pass one on, pick it on "Import steps" in n8n as RPA Control (only passed on to the workflow file) and type its pool in Options → Pool Name for the Workflow File.');
    expect(s.out).not.toContain('No Windows machine is connected');

    // Another project's RPA Control alone: this project has neither, so the direct connection's line, as before.
    const other = await n8n({ credentials: [ELSEWHERE] });
    const o = await run(plain(other.url), ENV);
    expect(o.code, o.out).toBe(0);
    expect(o.out).toContain('No Windows machine is connected. To connect one, run this again with --windows.');
    expect(o.out).not.toContain('c-else');
    expect(o.out).not.toContain('RPA Control credential');
  });

  it("through n8n's command line: made with a key file that already holds its address, then tested here with the installed node's own test; one it keeps is not tested", async () => {
    const f = await cliN8n();
    const key = newKey();
    const { cert } = selfSignedCert('rpa.example.com');
    const ca = keyFile(cert);
    const args = ['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com', '--control', 'https://rpa.example.com', '--control-key-file', keyFile(`${key}@RPA.example.com\n`), '--control-ca-file', ca];
    const r = await run(args, f.env);
    expect(r.code, r.out).toBe(0);
    const control = cliCreds(f).find((c) => c.type === 'rpaControlApi')!;
    expect(control.data).toEqual({ url: 'https://rpa.example.com', clientKey: `${key}@RPA.example.com`, ca: cert.trim() });
    expect(r.out).toContain(`testing  credential "RPA Control" (id ${control.id}): this computer connects to RPA Control with the RPA node's own test`);
    expect(r.stdout).toContain(`RPA Control is connected (credential "RPA Control" (id ${control.id})). The test said: ${CONTROL_CONNECTED}\n`);
    // The installed test got the address, the stored key and the CA (compared by SHA-256: the fake never writes a value).
    expect(f.controls()).toEqual([{ url: 'https://rpa.example.com', clientKey: sha(`${key}@RPA.example.com`), ca: sha(cert.trim()) }]);
    for (const c of f.state().calls) expect(c.secretsInEnv).toEqual([]);
    const again = await run(args, f.env);
    expect(again.code, again.out).toBe(0);
    expect(again.stdout).toContain("Whether RPA Control is connected is not known: the credential \"RPA Control\" (id ");
    expect(again.stdout).toContain("  Reason:     this run kept the credential your project has, and n8n's command line cannot test a credential.");
    expect(f.controls()).toHaveLength(1);
    expectFilesGone(f);
    expectNoSecrets(r.out + again.out, [key]);
  });
});

// The documented upgrade from 0.2 to key-pair approvals on a 0.2 layout: an HMAC RPA Step Signing that a bot's Run
// Steps node holds, and a pw-steps/2 approval in playwright_steps. Step 1 is setup --replace-signing-key, step 2 the 0.2
// key pasted by hand as the Legacy HMAC Key, step 3 check layout --fix.
describe('--replace-signing-key on a 0.2 layout: the upgrade to key-pair approvals', () => {
  // As 0.2's setup made it: 32 random bytes, hex.
  const KEY02 = 'e7'.repeat(32);
  const WRONG = 'f0'.repeat(32);
  const HMAC_KEY: Cred = { id: 'c7', name: 'RPA Step Signing', type: 'playwrightScriptSigningApi', data: { secretKey: KEY02 } };
  const SITE1: Cred = { id: 'site1', name: 'Portal login', type: 'playwrightSiteLoginApi', data: { username: 'u', password: 'made-up-site-pw' } };
  const STEPS: Script = { name: 'orders', version: 3, startUrl: 'https://example.com/list', steps: [{ intent: 'Open the list', goto: 'https://example.com/list' }] };
  const SIGNED = signScript(STEPS, KEY02, { approvedBy: APPROVER, siteLoginId: 'site1' });
  const row = (id: number, steps: Script, signature: string) => ({ id, name: steps.name, version: steps.version, steps: JSON.stringify(steps), signature, approvedBy: APPROVER, status: 'active' });
  // Two pages (the fake lists two a page): a key-pair row and a row another HMAC key signed first (neither KEY02 nor
  // WRONG), the 0.2 approval last.
  const OTHER: Script = { ...STEPS, name: 'invoices' };
  const ROWS = [row(1, OTHER, 'pw3.made-up-key-pair-approval'), row(2, OTHER, signScript(OTHER, 'd5'.repeat(32), { approvedBy: APPROVER }).signature), row(3, STEPS, SIGNED.signature)];
  const RUN_STEPS = 'n8n-nodes-rpa.playwright';
  const bot = (id: string, name: string, projectId = HOME): Wf => ({
    id, name, projectId, active: true, versionId: `${id}-1`, activeVersionId: `${id}-1`, settings: { executionOrder: 'v1' },
    connections: { Every: { main: [[{ node: 'Run steps', type: 'main', index: 0 }]] } },
    nodes: [
      { id: 'n1', name: 'Every', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [0, 0], parameters: { rule: { interval: [{ field: 'hours' }] } } },
      { id: 'n2', name: 'Run steps', type: RUN_STEPS, typeVersion: 2, position: [200, 0], parameters: { operation: 'runSteps', steps: '={{ $json.steps }}' }, credentials: { playwrightScriptSigningApi: { id: 'c7', name: 'RPA Step Signing' }, playwrightSiteLoginApi: { id: 'site1', name: 'Portal login' } } },
    ],
  });
  const layout02 = (o: { tables?: boolean; workflows?: Wf[]; credentials?: Cred[]; echo?: 'credentials'; onRequest?: FakeOptions['onRequest'] } = {}) => n8n({
    credentials: o.credentials ?? [structuredClone(HMAC_KEY), SITE1], workflows: o.workflows ?? [bot('w-bot', 'Orders bot')], projects: 'unlicensed', ...(o.echo ? { echo: o.echo } : {}),
    ...(o.onRequest ? { onRequest: o.onRequest } : {}),
    ...(o.tables === false ? {} : { dataTables: [{ id: 't1', name: 'playwright_steps', projectId: HOME, rows: ROWS }] }),
  });
  const REPLACE: [RegExp, string] = [/Type REPLACE/, 'REPLACE'];
  const KEY_QUESTION = /The 0\.2 signing key, for the Legacy HMAC Key \(not shown; Enter: go on without it\): /;
  const AGAIN = /Again, the 0\.2 signing key \(not shown; Enter: go on without it\): /;
  const replace = (fake: Fake, answers: [RegExp, string][]) => runAtTerminal(setup(fake.url, '--replace-signing-key'), ENV, [REPLACE, ...answers]);
  const wfOf = (fake: Fake, id: string) => fake.state.workflows.find((w) => w.id === id)!;
  /** The bot's 0.2 approval run by Run Steps (version 2 node) with the credentials its node holds now, through the trust gate. */
  async function runRow(fake: Fake): Promise<string | undefined> {
    const node = wfOf(fake, 'w-bot').nodes[1];
    const engine = fakeEngine((input: TaskInput) => {
      const gate = checkTrust(input.script, input.trust, { policy: input.policy, firstRun: false });
      return gate.ok ? scriptOk({ name: 'orders', version: 3 }) : taskFail('script_untrusted', gate.message);
    });
    const data = (type: string) => fake.state.credentials.find((c) => c.id === node.credentials[type].id)!.data;
    const h = harness({
      params: { operation: 'runSteps', steps: STEPS, startUrl: '', requireSignedSteps: true, signature: SIGNED.signature, approvedBy: APPROVER, aiRepair: false, goal: '', options: { saveTrace: 'never' } },
      typeVersion: 2, continueOnFail: true,
      credentials: {
        playwrightBrowserApi: { mode: 'playwright', wsUrl: 'wss://browser.example.net/pw', token: 'tok-5d8e3a71' },
        playwrightSiteLoginApi: { loginUrl: 'https://example.com/login', username: 'u', password: 'p' },
        ...Object.fromEntries(Object.keys(node.credentials).filter((t) => t !== 'playwrightSiteLoginApi').map((t) => [t, data(t)])),
      },
      credentialIds: { playwrightBrowserApi: 'browser-1', ...Object.fromEntries(Object.entries(node.credentials).map(([t, c]: [string, any]) => [t, c.id])) },
    });
    const [ran] = await executeRunSteps(h, engine);
    return ran[0].json.error as string | undefined;
  }
  /** Step 3: what check layout finds on Run Steps nodes (its --json answer through this package's own bin). */
  async function step3(fake: Fake) {
    const r = await run(['check', 'layout', '--url', fake.url, '--json'], ENV);
    return (JSON.parse(r.stdout).data.findings as { code: string }[]).filter((f) => f.code === 'signing_on_run_steps');
  }
  /** The index of the first write that matches, in the order n8n got them. */
  const writeAt = (fake: Fake, method: string, path: string, type?: string) => fake.state.requests.filter((q) => q.method !== 'GET')
    .findIndex((q) => q.method === method && q.path === path && (type === undefined || JSON.parse(q.body).type === type));

  it('the full sequence with the 0.2 key pasted at step 1: Verification made, then the node moved, then the key pair written; the 0.2 approval runs on', async () => {
    const fake = await layout02();
    const r = await replace(fake, [[KEY_QUESTION, KEY02]]);
    expect(r.code, r.out).toBe(0);
    // Before REPLACE: what is lost, in one sentence, that the key is asked for next, and the node it moves.
    const before = r.out.slice(0, r.out.indexOf('Type REPLACE'));
    expect(before).toContain('This overwrites the 0.2 (HMAC) signing key in "RPA Step Signing" (id c7): nothing can show it again afterwards, and without it every bot approved in 0.2 must be approved again, as an HMAC approval cannot be re-signed.\n');
    expect(before).toContain('After REPLACE, paste that key when asked (it is not shown): it becomes the Legacy HMAC Key of the RPA Step Verification this run makes, so those bots go on running. Enter goes on without it.\n');
    expect(before).toContain('these Run Steps nodes get RPA Step Verification in place of RPA Step Signing, so that no workflow that runs bots holds the new private key (each workflow is read again first; a published one is published again):\n  "Orders bot" (id w-bot), node "Run steps"\n');
    // The key checks the stored 0.2 approval (on the second page).
    expect(r.out).toContain('This key checks the stored 0.2 approval of "orders" version 3: it becomes the Legacy HMAC Key.');
    const signing = credOf(fake, 'playwrightScriptSigningApi');
    const verify = credOf(fake, 'rpaStepVerifyApi');
    expect(signing).toMatchObject({ id: 'c7', name: 'RPA Step Signing', data: { keyType: 'ed25519', keyId: KEY_ID } });
    expect(verify.data).toEqual({ keys: { values: [{ keyId: KEY_ID, publicKey: publicOf(signing.data.privateKey), use: 'instance' }] }, legacySecretKey: KEY02 });
    expect(r.out).toContain(`moved    "Orders bot" (id w-bot), node "Run steps": RPA Step Verification "RPA Step Verification" (id ${verify.id}) in place of RPA Step Signing: changed, and published again.`);
    // The order of the writes: the Verification, then the bot, then the key.
    const made = writeAt(fake, 'POST', '/api/v1/credentials', 'rpaStepVerifyApi');
    const moved = writeAt(fake, 'PUT', '/api/v1/workflows/w-bot');
    const replaced = writeAt(fake, 'PATCH', '/api/v1/credentials/c7');
    expect(made).toBeGreaterThanOrEqual(0);
    expect(moved).toBeGreaterThan(made);
    expect(replaced).toBeGreaterThan(moved);
    // The node holds RPA Step Verification and its Site Login only, published; no Run Steps node holds the private key.
    const w = wfOf(fake, 'w-bot');
    expect(w.nodes[1].credentials).toEqual({ playwrightSiteLoginApi: { id: 'site1', name: 'Portal login' }, rpaStepVerifyApi: { id: verify.id, name: 'RPA Step Verification' } });
    expect(w.activeVersionId).toBe(w.versionId);
    expect(await runRow(fake)).toBeUndefined();
    // Step 2 is not needed; step 3 finds nothing left on Run Steps nodes.
    expect(await step3(fake)).toEqual([]);
    expectNoSecrets(r.out, [KEY02, ...keyParts(signing.data.privateKey)]);
  });

  it('the same sequence without the 0.2 key: the node is moved and the approval refused with the existing message, until the key is pasted by hand (step 2)', async () => {
    const fake = await layout02();
    const r = await replace(fake, [[KEY_QUESTION, '']]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('Without the 0.2 signing key, the bots approved in 0.2 stop until each is approved again, or until you paste the right key as the Legacy HMAC Key of RPA Step Verification in n8n.');
    const verify = credOf(fake, 'rpaStepVerifyApi');
    expect(verify.data).not.toHaveProperty('legacySecretKey');
    expect(Object.keys(wfOf(fake, 'w-bot').nodes[1].credentials).sort()).toEqual(['playwrightSiteLoginApi', 'rpaStepVerifyApi']);
    expect(writeAt(fake, 'PATCH', '/api/v1/credentials/c7')).toBeGreaterThan(writeAt(fake, 'PUT', '/api/v1/workflows/w-bot'));
    expect(await runRow(fake)).toBe(`script_untrusted: ${SIGNATURE_WITHOUT_KEY}`);
    // Step 2: the 0.2 key pasted by hand as the Legacy HMAC Key; step 3 has nothing left to move.
    verify.data.legacySecretKey = KEY02;
    expect(await runRow(fake)).toBeUndefined();
    expect(await step3(fake)).toEqual([]);
  });

  it('a key that checks no stored 0.2 approval is asked for once more; twice, it is not used; no approval to read: not checked, said so', async () => {
    const fake = await layout02();
    const once = await replace(fake, [[KEY_QUESTION, WRONG], [AGAIN, KEY02]]);
    expect(once.code, once.out).toBe(0);
    expect(once.out).toContain('This key does not check any stored 0.2 approval.\n');
    expect(credOf(fake, 'rpaStepVerifyApi').data.legacySecretKey).toBe(KEY02);
    expectNoSecrets(once.out, [KEY02, WRONG]);

    const twice = await layout02();
    const no = await replace(twice, [[KEY_QUESTION, WRONG], [AGAIN, WRONG]]);
    expect(no.code, no.out).toBe(0);
    expect(no.out).toContain('This key does not check any stored 0.2 approval either, so it is not used: the bots approved in 0.2 stop until each is approved again');
    expect(credOf(twice, 'rpaStepVerifyApi').data).not.toHaveProperty('legacySecretKey');
    expectNoSecrets(no.out, [WRONG]);

    const unread = await layout02({ tables: false });
    const used = await replace(unread, [[KEY_QUESTION, KEY02]]);
    expect(used.code, used.out).toBe(0);
    expect(used.out).toMatch(/No stored 0\.2 approval could be read to check this key against \(n8n would not list its Data Tables \(.*; the API key needs the scopes dataTable:list and dataTableRow:read\)\), so it was not checked: it becomes the Legacy HMAC Key as you pasted it\./);
    expect(credOf(unread, 'rpaStepVerifyApi').data.legacySecretKey).toBe(KEY02);
    expectNoSecrets(used.out, [KEY02]);
  });

  /** The writes to RPA Step Signing itself: none until the key pair is written. */
  const signingWrites = (fake: Fake) => fake.state.requests.filter((q) => q.method === 'PATCH' && q.path === '/api/v1/credentials/c7');
  const NOT_REPLACED = 'The key in "RPA Step Signing" (id c7) was NOT replaced: it is still the old one, and no workflow that runs bots holds a new private key.';

  it('a node it cannot move: the key is NOT replaced, the run stops naming it; the moved node keeps working; the second run, once it is fixed, completes', async () => {
    // A second bot in the team project "Ops", which has no RPA Step Verification (the key is shared into it).
    const fake = await layout02({ credentials: [{ ...structuredClone(HMAC_KEY), sharedWith: ['P-team'] }, SITE1], workflows: [bot('w-bot', 'Orders bot'), bot('w-team', 'Team bot', 'P-team')] });
    const r = await replace(fake, [[KEY_QUESTION, KEY02]]);
    expect(r.code, r.out).toBe(1);
    const verify = credOf(fake, 'rpaStepVerifyApi');
    const v = `RPA Step Verification "RPA Step Verification" (id ${verify.id})`;
    expect(r.out).toContain('moved    "Orders bot" (id w-bot), node "Run steps"');
    expect(r.out).toContain('NOT MOVED "Team bot" (id w-team), node "Run steps": the project "Ops" has no RPA Step Verification: make one there');
    expect(r.out).toContain(NOT_REPLACED);
    expect(r.out).toContain('These Run Steps nodes still hold it: "Team bot" (id w-team), node "Run steps" (the project "Ops" has no RPA Step Verification: make one there (with the 0.2 Signing Key as its Legacy HMAC Key) or share one with it, then run this again).');
    expect(r.out).toContain(`Already changed by this run: ${v} made; "Orders bot" (id w-bot), node "Run steps" moved to ${v}.`);
    expect(r.out).toContain(`The nodes moved to ${v} keep working: it holds the 0.2 key as its Legacy HMAC Key.`);
    expect(r.out).toContain(`${v} keeps only its Legacy HMAC Key: the public key of the key pair this run made (Key ID ${KEY_ID}) was taken out again, as that key pair was never written.`);
    expect(r.out).toContain(`Fix that node (each reason says how), then run the same command again. That run finds ${v} and does not change it; it prints the public key of the key pair it makes, to add there (Use This Instance).`);
    expect(r.out).not.toMatch(/now holds the new private key|Left for step 3/);
    // RPA Step Signing never written: the 0.2 key is its data; the moved node holds the Verification, the other one the key.
    expect(signingWrites(fake)).toEqual([]);
    expect(credOf(fake, 'playwrightScriptSigningApi').data).toEqual({ secretKey: KEY02 });
    expect(Object.keys(wfOf(fake, 'w-bot').nodes[1].credentials).sort()).toEqual(['playwrightSiteLoginApi', 'rpaStepVerifyApi']);
    expect(wfOf(fake, 'w-team').nodes[1].credentials).toHaveProperty('playwrightScriptSigningApi');
    // The Verification keeps the 0.2 key only: no public key of a key pair nobody holds. The moved bot runs on.
    expect(verify.data).toEqual({ legacySecretKey: KEY02 });
    expect(await runRow(fake)).toBeUndefined();
    expectNoSecrets(r.out, [KEY02]);

    // The cause fixed (the Verification shared with "Ops"), the same command again: no question for the 0.2 key (the
    // Verification is there), the team bot moved, then the key pair written, and the new public key to add.
    verify.sharedWith = ['P-team'];
    const again = await replace(fake, []);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain(`${v} is there already, and this run does not change it: paste that key there as its Legacy HMAC Key, if it is not there yet`);
    expect(again.out).not.toMatch(KEY_QUESTION);
    expect(again.out).toContain('moved    "Team bot" (id w-team), node "Run steps"');
    const signing = credOf(fake, 'playwrightScriptSigningApi');
    expect(signing.data).toMatchObject({ keyType: 'ed25519', keyId: KEY_ID });
    expect(writeAt(fake, 'PATCH', '/api/v1/credentials/c7')).toBeGreaterThan(writeAt(fake, 'PUT', '/api/v1/workflows/w-team'));
    expect(again.out).toContain(`  Public key: add it to "RPA Step Verification" (id ${verify.id}) → Public Keys in n8n (Key ID ${KEY_ID}, Use This Instance)`);
    expect(verify.data).toEqual({ legacySecretKey: KEY02 });
    expect(Object.keys(wfOf(fake, 'w-team').nodes[1].credentials).sort()).toEqual(['playwrightSiteLoginApi', 'rpaStepVerifyApi']);
    // Added as the line says (no Key ID taken already), the Verification is valid and the 0.2 approval still runs.
    verify.data.keys = { values: [{ keyId: KEY_ID, publicKey: publicOf(signing.data.privateKey), use: 'instance' }] };
    expect(await runRow(fake)).toBeUndefined();
    expect(await step3(fake)).toEqual([]);
    expectNoSecrets(again.out, [KEY02, ...keyParts(signing.data.privateKey)]);
  });

  it('a Run Steps node that holds the key appears between the plan and the write: the key is NOT replaced, the run stops naming it', async () => {
    let added = false;
    const fake = await layout02({
      // Someone adds a bot with the key while the run makes RPA Step Verification.
      onRequest: (q, state) => {
        if (!added && q.method === 'POST' && q.path === '/api/v1/credentials' && JSON.parse(q.body).type === 'rpaStepVerifyApi') {
          added = true;
          state.workflows.push(bot('w-late', 'Late bot'));
        }
      },
    });
    const r = await replace(fake, [[KEY_QUESTION, KEY02]]);
    expect(r.code, r.out).toBe(1);
    expect(added).toBe(true);
    expect(r.out).toContain(NOT_REPLACED);
    expect(r.out).toContain('These Run Steps nodes still hold it: "Late bot" (id w-late), node "Run steps" (it did not hold the key when this run listed the nodes to move: added or changed since).');
    expect(signingWrites(fake)).toEqual([]);
    expect(credOf(fake, 'playwrightScriptSigningApi').data).toEqual({ secretKey: KEY02 });
    expect(Object.keys(wfOf(fake, 'w-bot').nodes[1].credentials).sort()).toEqual(['playwrightSiteLoginApi', 'rpaStepVerifyApi']);
    expect(credOf(fake, 'rpaStepVerifyApi').data).toEqual({ legacySecretKey: KEY02 });
    expectNoSecrets(r.out, [KEY02]);
  });

  it('a Verification that cannot be made: nothing moved, the key kept', async () => {
    // n8n refuses the new RPA Step Verification (and echoes the request, the pasted key with it): nothing moved, key kept.
    const refused = await layout02({ echo: 'credentials' });
    const stop = await replace(refused, [[KEY_QUESTION, KEY02]]);
    expect(stop.code, stop.out).toBe(1);
    expect(stop.out).toContain('Could not create the credential "RPA Step Verification"');
    expect(refused.state.requests.filter((q) => q.method === 'PUT' || q.method === 'PATCH')).toEqual([]);
    expect(credOf(refused, 'playwrightScriptSigningApi').data).toEqual({ secretKey: KEY02 });
    expect(wfOf(refused, 'w-bot').nodes[1].credentials).toHaveProperty('playwrightScriptSigningApi');
    expectNoSecrets(stop.out, [KEY02]);
  });

  it("through n8n's command line, with a Run Steps node that holds the key: lists it and stops before anything changes, with --api-key", async () => {
    const f = await cliN8n({ credentials: [HMAC_KEY, SITE1], workflows: [bot('w-bot', 'Orders bot')] });
    const r = await runAtTerminal(['setup', '--verbose', '--url', f.url, '--approver', 'ops@example.com', '--replace-signing-key'], f.env, []);
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('These Run Steps nodes hold "RPA Step Signing" (id c7), the key this would replace: "Orders bot" (id w-bot), node "Run steps". Through n8n\'s command line this run cannot change a workflow it did not make, so they would hold the new private key. Run this with an API key (--api-key): it moves them to RPA Step Verification before the new key is written. Nothing was changed.');
    expect(r.out).not.toContain('Type REPLACE');
    expect(imports(f)).toEqual([]);
    expect(f.state().credentials.find((c) => c.id === 'c7')!.data).toEqual({ secretKey: KEY02 });
    expectNoSecrets(r.out, [KEY02]);
  });
});
