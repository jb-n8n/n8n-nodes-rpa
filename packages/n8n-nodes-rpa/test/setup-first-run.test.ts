// `npx n8n-nodes-rpa setup` (dist/setup.mjs, built by `pnpm test`) against a fake n8n public API: a first run, a second
// run, a missing node, a wrong key, an http address that is not this machine, a Connection Line that does not parse, and
// that no secret reaches the output on any path, also when n8n echoes a request.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runnerNoTcpAnswer } from '../../engine/src/messages.js';
import { open, TEMPLATE, PLAIN_KEY, API_KEY, EXPIRING_KEY, FINGERPRINT, LINE, NEW_TOKEN, NEW_LINE, BROWSER_TOKEN, RUNNER_CONNECTED, RUNNER_UNREACHABLE, Cred, Wf, HOME, n8n, run, runAtTerminal, type Options as FakeOptions } from './fixtures/fake-n8n-api.js';
import { ENV, setup, basicSetup, Fake, ENTRY_NAME, formsOf, credsOf, readerPicked, firstPost, credOf, signingKeyOf, keyParts, publicOf, fingerprintOf, keyIdOf, expectKeyPair, count, expectNoSecrets, template, imports, plain, lines } from './setup-helpers.js';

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
    expect(stdout).toContain(`  Signing key: a key pair made by this run, Key ID ${keyIdOf(signing.data.privateKey)}, fingerprint ${fingerprintOf(signing.data.privateKey)}. Its private key is in "RPA Step Signing" (id ${signing.id}), on "Sign steps" only; n8n never shows it. Its public key is in "RPA Step Verification" (id ${verify.id}), which the workflows the form hands over check approvals with (Run steps never holds RPA Step Signing). If your instance policy lists trusted keys (signing.trustedKeys), add this one: npx n8n-nodes-rpa keys trust ${fingerprintOf(signing.data.privateKey)} --policy-file <the policy file>\n`);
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
    expect(stdout).toContain(`  Signing key: a key pair made by this run, Key ID ${keyIdOf(signing.data.privateKey)}, fingerprint ${fingerprintOf(signing.data.privateKey)}.`);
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
      expect(r.stdout).toContain('  Signing key: in "RPA Step Signing" (id c7), made earlier and kept in n8n, which does not show it again. A new key stops every bot signed with this one until it is approved again, unless RPA Step Verification still holds this one: a key pair\'s public key, or an HMAC (0.2) key as its Legacy HMAC Key. To rotate a key pair, use npx n8n-nodes-rpa keys rotate. --replace-signing-key is only for an HMAC (0.2) key or a lost one.');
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
    // True for both kinds of key, and for a key pair it points to the keys commands instead.
    expect(piped.out).toContain("unless RPA Step Verification still holds the old key: a key pair's public key, or an HMAC (0.2) key as its Legacy HMAC Key. This option is for an HMAC (0.2) key or a lost one:");
    expect(piped.out).toMatch(/To rotate a key pair you still have, use npx n8n-nodes-rpa keys rotate instead: \S*security\.md#rotate-the-signing-key/);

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
    expect(credOf(fake, 'playwrightScriptSigningApi').data).toMatchObject({ keyType: 'ed25519', keyId: keyIdOf(signingKeyOf(fake)) });
    expect(replaced).not.toBe(key);
    expect(patches()).toBe(1);
    for (const part of [...keyParts(key), ...keyParts(replaced)]) expect(yes.out).not.toContain(part);
    expectNoSecrets(yes.out);
    // RPA Step Verification is never changed (its old keys keep the old approvals running): the run says to add the new
    // public key there, and prints it.
    expect(credOf(fake, 'rpaStepVerifyApi').data).toEqual(verifyBefore);
    expect(yes.out).toContain(`  Public key: add it to "RPA Step Verification" (id ${credOf(fake, 'rpaStepVerifyApi').id}) → Public Keys in n8n (Key ID ${keyIdOf(replaced)}, Use This Instance)`);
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
