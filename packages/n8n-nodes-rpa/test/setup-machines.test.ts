// `npx n8n-nodes-rpa setup`: the RPA Desktop Runner's Connection Line and Windows machines,
// the way through n8n's own command line, the RPA Step Signing and RPA Browser found by type, the shorter output and --sample-site.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { open, LINE, NEW_TOKEN, NEW_LINE, BROWSER_TOKEN, RUNNER_CONNECTED, RUNNER_UNREACHABLE, Cred, Wf, HOME, n8n, run, runAtTerminal } from './fixtures/fake-n8n-api.js';
import { ENV, setup, Fake, besideForm, formsOf, credsOf, cliForms, cliCreds, signingKeyOf, keyParts, publicOf, fingerprintOf, keyIdOf, count, expectNoSecrets, DESKTOP_HAND, REPLACE_QUESTION, lineIn, trials, template, cliRoots, cleanCliRoots, cliN8n, CliFake, imports, WAIT_LINE, callsSinceLastPublish, expectFilesGone, plain, lines } from './setup-helpers.js';

afterEach(cleanCliRoots);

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
    expect(signing.data).toMatchObject({ keyType: 'ed25519', keyId: keyIdOf(signing.data.privateKey) });
    const verify = s.credentials.find((c) => c.type === 'rpaStepVerifyApi')!;
    expect(verify.data).toEqual({ keys: { values: [{ keyId: keyIdOf(signing.data.privateKey), publicKey: publicOf(signing.data.privateKey), use: 'instance' }] } });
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
    expect(r.stdout).toContain(`  Signing key: a key pair made by this run, Key ID ${keyIdOf(signing.data.privateKey)}, fingerprint ${fingerprintOf(signing.data.privateKey)}.`);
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
    expect(key).toMatchObject({ id: 'c-010', name: 'RPA Step Signing account', data: { keyType: 'ed25519', keyId: keyIdOf(key.data.privateKey) } });
    expect(key.data).not.toHaveProperty('secretKey');
    expect(verify.data).toEqual({ keys: { values: [{ keyId: keyIdOf(key.data.privateKey), publicKey: publicOf(key.data.privateKey), use: 'instance' }] } });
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
