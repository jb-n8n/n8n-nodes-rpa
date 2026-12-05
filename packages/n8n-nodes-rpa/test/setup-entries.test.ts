// `npx n8n-nodes-rpa setup`, split from the former setup.test.ts: the agent entry "RPA: Coding agent access" and RPA: Approved steps.
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { updatedNodes } from '../setup/template.mjs';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { BROWSER_TOKEN, Cred, Wf, HOME, n8n, run, runAtTerminal, type Options as FakeOptions } from './fixtures/fake-n8n-api.js';
import { ENV, setup, Fake, ENTRY_NAME, READER_NAME, OLD_FORM, OLD_ENTRY, formsOf, cliForms, readerPicked, count, expectNoSecrets, template, cleanCliRoots, cliN8n, imports, expectFilesGone, plain, lines } from './setup-helpers.js';

afterEach(cleanCliRoots);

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
