// `npx n8n-nodes-rpa setup`: the import form this command made, found and brought
// up to date, its empty slots and the form's hiding from the n8n MCP.
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { updatedNodes } from '../setup/template.mjs';
import { open, TEMPLATE, LINE, BROWSER_TOKEN, Cred, HOME, n8n, run, runAtTerminal, type Options as FakeOptions } from './fixtures/fake-n8n-api.js';
import { ENV, setup, basicSetup, besideForm, formsOf, credsOf, cliForms, readerPicked, firstPost, credOf, expectNoSecrets, template, cleanCliRoots, cliN8n, WAIT_LINE, plain, lines } from './setup-helpers.js';

afterEach(cleanCliRoots);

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
    for (const name of ['Import steps', 'Sign steps']) expect(n(name).typeVersion, name).toBe(2.1);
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

  it('a Basic Auth login a person picked on the form is kept: the closing lines name it, and --new-form-password does not change it', async () => {
    const fake = await n8n();
    expect((await run(basicSetup(fake.url), ENV)).code).toBe(0);
    const LOGIN: Cred = { id: 'c-login', name: 'Import form login', type: 'httpBasicAuth', data: { user: 'importer', password: 'made-up-form-pw' }, projectId: HOME };
    fake.state.credentials = fake.state.credentials.filter((c) => c.name !== 'RPA import form').concat(LOGIN);
    formsOf(fake)[0].nodes.find((n) => n.name === 'Import a bot').credentials = { httpBasicAuth: { id: LOGIN.id, name: LOGIN.name } };
    const again = await run(basicSetup(fake.url), ENV);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toMatch(/reused +workflow "RPA: Import and approve a bot" \(id .*\): it matches the template/);
    expect(again.out).toContain('reused   credential "Import form login" (id c-login): its password was made earlier and stays as it is');
    expect(again.out).toContain('  Sign-in:    Basic Auth, with the user name and password in "Import form login" (id c-login), as before. n8n does not show the password again.');
    const password = await run(basicSetup(fake.url, '--new-form-password'), ENV);
    expect(password.code).toBe(2);
    expect(password.out).toContain('--new-form-password sets a new password only on the form login this command made, "RPA import form". The form uses "Import form login" (id c-login): change its password in n8n. Nothing was changed.');
    expect(credsOf(fake).find((c) => c.id === 'c-login')!.data).toEqual(LOGIN.data);
    expectNoSecrets(again.out + password.out, ['made-up-form-pw']);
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
