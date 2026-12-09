// `npx n8n-nodes-rpa setup --profile enterprise` (dist/setup.mjs) against a fake n8n public API: with n8n's projects, the
// two projects and what goes where, the instance policy written to a new RPA_POLICY_FILE and never over one, and the
// steps "Left for you"; without them, one line and the rest in the run's project; and the flags it is refused with.
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keyFingerprintOf } from '../../engine/src/sign3.js';
import { API_KEY, BROWSER_TOKEN, HOME, n8n, run } from './fixtures/fake-n8n-api.js';

const ENV = { N8N_API_KEY: API_KEY, RPA_BROWSER_TOKEN: BROWSER_TOKEN };
const profile = (url: string, ...more: string[]) => ['setup', '--url', url, '--approver', 'ops@example.com', '--profile', 'enterprise', '--browser-url', 'ws://browser:3000/', '--sample-site', ...more];
const ENTRY_NAME = 'RPA: Coding agent access';
const FORM_NAME = 'RPA: Import and approve a bot';
type Fake = Awaited<ReturnType<typeof n8n>>;
const projectNamed = (fake: Fake, name: string) => Object.values(fake.state.projects).find((p) => p.name === name)!;
const credOf = (fake: Fake, type: string) => fake.state.credentials.find((c) => c.type === type)!;
const READER_NAME = 'RPA: Approved steps';
const workflowNamed = (fake: Fake, name: string) => fake.state.workflows.find((w) => w.name === name)!;
const nodeOf = (w: { nodes: any[] }, name: string) => w.nodes.find((n) => n.name === name);
/** The fingerprint of the key pair this run made, from its public key in RPA Step Verification. */
const madeFingerprint = (fake: Fake) => keyFingerprintOf(credOf(fake, 'rpaStepVerifyApi').data.keys.values[0].publicKey);
/** The numbered steps of "Left for you", in order. */
function leftForYou(out: string): string[] {
  const lines = out.split('\n');
  const at = lines.indexOf('Left for you:');
  expect(at, out).toBeGreaterThanOrEqual(0);
  const steps = lines.slice(at + 1).filter((l) => /^ {2}\d+\. /.test(l));
  expect(steps.map((l) => Number(/^ {2}(\d+)\./.exec(l)![1]))).toEqual(steps.map((_, i) => i + 1));
  expect(lines.filter((l) => l.trim()).at(-1)).toBe('npx n8n-nodes-rpa check layout shows what is still open.');
  return steps;
}
const tmp = () => mkdtempSync(join(tmpdir(), 'rpa-profile-'));

describe('setup --profile enterprise', () => {
  it('with projects: "RPA approvals" holds the form and the signing key, "RPA bots" the rest, made once; the policy file written; seven steps left', async () => {
    const fake = await n8n({ projects: 'licensed' });
    const policyFile = join(tmp(), 'policy.json');
    const r = await run(profile(fake.url), { ...ENV, RPA_POLICY_FILE: policyFile });
    expect(r.code, r.out).toBe(0);
    const approvals = projectNamed(fake, 'RPA approvals');
    const bots = projectNamed(fake, 'RPA bots');
    expect([approvals.type, bots.type]).toEqual(['team', 'team']);
    const where = Object.fromEntries(fake.state.credentials.map((c) => [c.type, c.projectId]));
    expect(where).toEqual({
      playwrightScriptSigningApi: approvals.id,
      rpaStepVerifyApi: bots.id,
      playwrightBrowserApi: bots.id,
      playwrightSiteLoginApi: bots.id,
      httpHeaderAuth: bots.id,
    });
    // One of each: no second credential that holds a secret.
    expect(fake.state.credentials).toHaveLength(5);
    expect(credOf(fake, 'playwrightSiteLoginApi').data.requireInstancePolicy).toBe(true);
    const wfWhere = Object.fromEntries(fake.state.workflows.map((w) => [w.name, w.projectId]));
    expect(wfWhere).toEqual({ [FORM_NAME]: approvals.id, [ENTRY_NAME]: bots.id, [READER_NAME]: approvals.id });
    // RPA: Approved steps, beside the form and the signing key: callable by the workflows in a list, which holds exactly
    // the shipped caller this run put in "RPA bots", the agent entry. Never any workflow.
    const reader = workflowNamed(fake, READER_NAME);
    const entry = workflowNamed(fake, ENTRY_NAME);
    expect(reader.settings).toEqual({ executionOrder: 'v1', saveDataSuccessExecution: 'none', availableInMCP: false, callerPolicy: 'workflowsFromAList', callerIds: entry.id });
    expect(reader.active).toBe(true);
    const picked = { __rl: true, mode: 'list', value: reader.id, cachedResultName: READER_NAME };
    expect(nodeOf(workflowNamed(fake, FORM_NAME), 'Import steps').parameters.options.approvedStepsWorkflowId).toEqual(picked);
    expect(nodeOf(entry, 'Import for approval').parameters.options.approvedStepsWorkflowId).toEqual(picked);
    for (const read of ['Rows of the bot', 'Approved rows', 'Every row']) expect(nodeOf(entry, read).parameters.workflowId, read).toEqual(picked);

    // The policy: this run's key, approvals required, the browser's address (scheme, host and port), no direct desktop runs.
    const policy = JSON.parse(readFileSync(policyFile, 'utf8'));
    expect(policy).toEqual({
      version: 1,
      signing: { trustedKeys: [madeFingerprint(fake)], required: true },
      services: { browser: [{ url: 'ws://browser:3000' }] },
      desktop: { direct: false },
    });
    expect(r.out).toContain(`Wrote the instance policy to ${policyFile}: signing, services, desktop.`);

    const steps = leftForYou(r.out);
    expect(steps).toHaveLength(7);
    expect(steps[0]).toMatch(/^ {2}1\. Invite the coding agent's n8n user as a Member .* "RPA bots" as Editor/);
    const verify = credOf(fake, 'rpaStepVerifyApi');
    const browser = credOf(fake, 'playwrightBrowserApi');
    const site = credOf(fake, 'playwrightSiteLoginApi');
    expect(steps[1]).toBe(`  2. Share "${verify.name}" (id ${verify.id}), "${browser.name}" (id ${browser.id}), "${site.name}" (id ${site.id}) with the project "RPA approvals" (each credential's Sharing tab in n8n): the import form uses them, and they stay in "RPA bots", where the bots run.`);
    expect(steps[2]).toContain(`"${ENTRY_NAME}"`);
    // Each project's run log is its own table: RPA: Operations in each, the bots' one their Error Workflow.
    // The bots' one is made by a first --alerts that stops (no mail account yet) and published by a second one.
    expect(steps[3]).toBe(`  4. Set up RPA: Operations in each project, with the address its alerts go to. For "RPA bots" (the bots' run log, their failures and the machines): run npx n8n-nodes-rpa setup --alerts <address> --project-id ${bots.id}, which makes it there and stops with exit 2, as no mail account is picked on its Send alert yet; pick an SMTP account there in n8n, then run the same command again to publish it, and set it as the Error Workflow of each bot there. For "RPA approvals" (old step rows and the approved versions): the same command with --project-id ${approvals.id}, once RPA: Approve by email there has its mail account. Each run of setup --profile enterprise keeps both up to date.`);
    expect(steps[4]).toBe(`  5. The instance policy is in ${policyFile}. Make that file mounted read-only, so that n8n's user cannot change it, and set RPA_POLICY_FILE=${policyFile} on every n8n process that runs workflows (the main instance, every worker and webhook processor). Run Steps then runs only approved steps, and AI repair of desktop bots does not start (signing.required).`);
    expect(steps[5]).toContain('BROWSER_GATE_REQUIRE_POLICY=1');
    expect(steps[6]).toContain('RPA_CONTROL_APPROVE_NEW_MACHINES=1');
    expect(r.out).not.toContain(BROWSER_TOKEN);
    expect(r.out).not.toContain(API_KEY);

    expect(r.out).toContain('This run uses an n8n API key: --profile enterprise needs it.');

    // Again, as in any shared project with --reuse-project-credentials (without it, a run that is not at a terminal makes
    // its own set): both projects reused by name, nothing new, the policy file left as it is.
    const before = readFileSync(policyFile, 'utf8');
    // A bot a person let in by hand stays on the list: a run adds what is missing and takes nothing off.
    reader.settings = { ...(reader.settings as object), callerIds: `w-by-hand,${entry.id}` };
    const again = await run(profile(fake.url, '--reuse-project-credentials'), { ...ENV, RPA_POLICY_FILE: policyFile });
    expect(again.code, again.out).toBe(0);
    expect(fake.state.requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/projects')).toHaveLength(2);
    expect(fake.state.credentials, again.out).toHaveLength(5);
    expect(fake.state.workflows).toHaveLength(3);
    expect(workflowNamed(fake, READER_NAME).settings).toMatchObject({ callerPolicy: 'workflowsFromAList', callerIds: `w-by-hand,${entry.id}` });
    expect(fake.state.requests.filter((q) => q.method === 'PUT' && q.path === `/api/v1/workflows/${reader.id}`).length, 'the list is written once, on the first run').toBe(1);
    expect(readFileSync(policyFile, 'utf8')).toBe(before);
    expect(again.out).toContain(`${policyFile} holds an instance policy already, which this run did not replace.`);
  });

  describe('the agent entry in "RPA bots" never holds RPA Step Signing', () => {
    const SIGNING = 'playwrightScriptSigningApi';
    const VERIFY = 'rpaStepVerifyApi';
    /** Every credential of that type on a node of a workflow in "RPA bots". */
    const inBots = (fake: Fake, type: string) => {
      const bots = projectNamed(fake, 'RPA bots').id;
      return fake.state.workflows.filter((w) => w.projectId === bots).flatMap((w) => w.nodes.filter((n: any) => n.credentials?.[type]).map((n: any) => `${w.name}: ${n.name}`));
    };
    /** RPA Step Verification gone from n8n, and from every node that had it. */
    const noVerify = (fake: Fake) => {
      fake.state.credentials = fake.state.credentials.filter((c) => c.type !== VERIFY);
      for (const w of fake.state.workflows) for (const n of w.nodes) if (n.credentials?.[VERIFY]) delete n.credentials[VERIFY];
    };
    const pickStep = (entry: { name: string; id: string }) => `Pick an RPA Step Verification on "Check the active version", "Try steps" and "Import for approval" of "${entry.name}" (id ${entry.id}) in n8n, then publish it: the agent entry holds no key that can approve, and checks approved steps with that credential.`;

    it('no RPA Step Verification at hand (the key pair was not made in this run): Check Only gets no key, and a step says to pick one', async () => {
      const fake = await n8n({ projects: 'licensed' });
      expect((await run(profile(fake.url), ENV)).code).toBe(0);
      // The verify credential gone, and the entry made again: the signing key is there, so none is made beside it.
      noVerify(fake);
      fake.state.workflows = fake.state.workflows.filter((w) => w.name !== ENTRY_NAME);
      const again = await run(profile(fake.url, '--reuse-project-credentials'), ENV);
      expect(again.code, again.out).toBe(0);
      expect(inBots(fake, SIGNING)).toEqual([]);
      expect(nodeOf(workflowNamed(fake, ENTRY_NAME), 'Check the active version').credentials?.[SIGNING]).toBeUndefined();
      expect(leftForYou(again.out).join('\n')).toContain(pickStep(workflowNamed(fake, ENTRY_NAME)));
    });

    it('several RPA Step Verification credentials and no terminal: none picked, and no signing key in its place', async () => {
      const fake = await n8n({ projects: 'licensed' });
      expect((await run(profile(fake.url), ENV)).code).toBe(0);
      const verify = credOf(fake, VERIFY);
      fake.state.credentials.push({ ...structuredClone(verify), id: `${verify.id}-2`, name: 'RPA Step Verification (2)' });
      fake.state.workflows = fake.state.workflows.filter((w) => w.name !== ENTRY_NAME);
      const again = await run(profile(fake.url, '--reuse-project-credentials'), ENV);
      expect(again.code, again.out).toBe(0);
      expect(inBots(fake, SIGNING)).toEqual([]);
      expect(inBots(fake, VERIFY)).toEqual([]);
      expect(leftForYou(again.out).join('\n')).toContain(pickStep(workflowNamed(fake, ENTRY_NAME)));
    });

    it('an entry that held the signing key on Check Only: rebuilt without it, and the run says so', async () => {
      const fake = await n8n({ projects: 'licensed' });
      expect((await run(profile(fake.url), ENV)).code).toBe(0);
      const signing = credOf(fake, SIGNING);
      const entry = workflowNamed(fake, ENTRY_NAME);
      const check = nodeOf(entry, 'Check the active version');
      noVerify(fake);
      check.credentials = { [SIGNING]: { id: signing.id, name: signing.name } };
      const again = await run(profile(fake.url, '--reuse-project-credentials'), ENV);
      expect(again.code, again.out).toBe(0);
      expect(inBots(fake, SIGNING)).toEqual([]);
      expect(again.out).toContain(`Took RPA Step Signing "${signing.name}" (id ${signing.id}) off "Check the active version" of the agent entry "${entry.name}" (id ${entry.id}): a workflow in "RPA bots" holds no key that can approve.`);
      expect(leftForYou(again.out).join('\n')).toContain(pickStep(entry));
    });
  });

  it('RPA: Approved steps set to any workflow in n8n: left as it is and said, never narrowed or written', async () => {
    const fake = await n8n({ projects: 'licensed' });
    expect((await run(profile(fake.url), ENV)).code).toBe(0);
    const reader = workflowNamed(fake, READER_NAME);
    reader.settings = { executionOrder: 'v1', callerPolicy: 'any' };
    const puts = () => fake.state.requests.filter((q) => q.method === 'PUT' && q.path === `/api/v1/workflows/${reader.id}`).length;
    const before = puts();
    const again = await run(profile(fake.url, '--reuse-project-credentials'), ENV);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain(`"${READER_NAME}" (id ${reader.id}) can be called by any workflow, as set in n8n: left as it is. npx n8n-nodes-rpa check layout reports it`);
    expect(puts()).toBe(before);
    expect(workflowNamed(fake, READER_NAME).settings).toEqual({ executionOrder: 'v1', callerPolicy: 'any' });
  });

  it('a reader in "RPA approvals" for its own project, with a caller there: the list holds that caller and the entry, so no running workflow is shut out', async () => {
    const fake = await n8n({ projects: 'licensed' });
    expect((await run(profile(fake.url), ENV)).code).toBe(0);
    const approvals = projectNamed(fake, 'RPA approvals');
    const reader = workflowNamed(fake, READER_NAME);
    const entry = workflowNamed(fake, ENTRY_NAME);
    // As a reader shipped for its own project is, with a workflow of that project that calls it and a workflow elsewhere
    // that only names it in an expression (it is not a caller n8n checks, so it is not added).
    reader.settings = { executionOrder: 'v1', availableInMCP: false, callerPolicy: 'workflowsFromSameOwner' };
    const call = (workflowId: unknown) => ({ id: 'x', name: 'Read', type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, position: [0, 0], parameters: { source: 'database', workflowId } });
    fake.state.workflows.push(
      { id: 'w-report', name: 'Approvals report', active: true, versionId: 'r1', nodes: [call({ __rl: true, mode: 'id', value: reader.id })], connections: {}, settings: {}, projectId: approvals.id },
      { id: 'w-other', name: 'Other', active: false, versionId: 'o1', nodes: [call(`={{ '${reader.id}' }}`)], connections: {}, settings: {}, projectId: approvals.id },
    );
    const again = await run(profile(fake.url, '--reuse-project-credentials'), ENV);
    expect(again.code, again.out).toBe(0);
    expect(workflowNamed(fake, READER_NAME).settings).toEqual({ executionOrder: 'v1', availableInMCP: false, callerPolicy: 'workflowsFromAList', callerIds: `${entry.id},w-report` });
  });

  it('a reader whose settings do not say who may call it: left as it is and said', async () => {
    const fake = await n8n({ projects: 'licensed' });
    expect((await run(profile(fake.url), ENV)).code).toBe(0);
    const reader = workflowNamed(fake, READER_NAME);
    reader.settings = { executionOrder: 'v1' };
    const again = await run(profile(fake.url, '--reuse-project-credentials'), ENV);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain(`"${READER_NAME}" (id ${reader.id}) does not say who may call it, so this n8n's default decides: left as it is.`);
    expect(workflowNamed(fake, READER_NAME).settings).toEqual({ executionOrder: 'v1' });
  });

  it('a policy file there already is never replaced: only this run\'s key is added when it lists trusted keys', async () => {
    const fake = await n8n({ projects: 'licensed' });
    const policyFile = join(tmp(), 'policy.json');
    const OLD = 'a'.repeat(64);
    writeFileSync(policyFile, `${JSON.stringify({ version: 1, signing: { trustedKeys: [OLD] } })}\n`);
    const r = await run(profile(fake.url), { ...ENV, RPA_POLICY_FILE: policyFile });
    expect(r.code, r.out).toBe(0);
    const policy = JSON.parse(readFileSync(policyFile, 'utf8'));
    const fp = madeFingerprint(fake);
    // Only the key is added: approvals are never switched on in someone's own policy, the step says so and how.
    expect(policy).toEqual({ version: 1, signing: { trustedKeys: [OLD, fp] } });
    const step = leftForYou(r.out)[4];
    expect(step).toContain(`keys trust: added the key ${fp} to signing.trustedKeys in ${policyFile}`);
    expect(step).toContain('It does not require approvals, so a bot editor can still turn Require Signed Steps off: add "required": true to its "signing" object. Run Steps then runs only approved steps, and AI repair of desktop bots does not start (signing.required).');
    expect(step).toContain(`${policyFile} holds an instance policy already, which this run did not replace. It lists 1 trusted key (signing.trustedKeys). keys trust: added`);
    // A policy that requires them already and lists a key: nothing to say about approvals, this run's key added.
    const other = await n8n({ projects: 'licensed' });
    const strict = join(tmp(), 'policy.json');
    writeFileSync(strict, `${JSON.stringify({ version: 1, signing: { required: true, trustedKeys: [OLD] } })}\n`);
    const again = await run(profile(other.url), { ...ENV, RPA_POLICY_FILE: strict });
    expect(again.code, again.out).toBe(0);
    expect(again.out).not.toContain('It does not require approvals');
    expect(JSON.parse(readFileSync(strict, 'utf8'))).toEqual({ version: 1, signing: { required: true, trustedKeys: [OLD, madeFingerprint(other)] } });
    // A policy that lists no trusted keys and does not require approvals: said, and no key is added to it (a first key
    // would leave out every key it trusts now).
    const third = await n8n({ projects: 'licensed' });
    const open = join(tmp(), 'policy.json');
    writeFileSync(open, `${JSON.stringify({ version: 1 })}\n`);
    const opened = await run(profile(third.url), { ...ENV, RPA_POLICY_FILE: open });
    expect(opened.code, opened.out).toBe(0);
    expect(JSON.parse(readFileSync(open, 'utf8'))).toEqual({ version: 1 });
    const openStep = leftForYou(opened.out).find((l) => l.includes(open))!;
    expect(openStep).toContain(`It lists no trusted keys (signing.trustedKeys), so every This Instance key of RPA Step Verification approves steps: to name the keys that do, npx n8n-nodes-rpa keys trust ${madeFingerprint(third)} --policy-file ${open}.`);
    expect(openStep).toContain('add "required": true to its "signing" object, once it lists a trusted key.');
  });

  it('a policy file there that requires approvals and lists no trusted key: said first, and this run\'s key added to it, which makes it valid', async () => {
    const fake = await n8n({ projects: 'licensed' });
    const policyFile = join(tmp(), 'policy.json');
    writeFileSync(policyFile, `${JSON.stringify({ version: 1, signing: { required: true } })}\n`);
    const r = await run(profile(fake.url), { ...ENV, RPA_POLICY_FILE: policyFile });
    expect(r.code, r.out).toBe(0);
    const fp = madeFingerprint(fake);
    expect(JSON.parse(readFileSync(policyFile, 'utf8'))).toEqual({ version: 1, signing: { required: true, trustedKeys: [fp] } });
    const step = leftForYou(r.out).find((l) => l.includes(policyFile))!;
    expect(step.replace(/^ {2}\d+\. /, '').startsWith(`${policyFile} requires approvals`)).toBe(true);
    expect(step).toContain(`${policyFile} requires approvals (signing.required) and lists no trusted key (signing.trustedKeys), so it is not valid and no RPA node runs under it until it lists the key that approves steps: npx n8n-nodes-rpa keys trust ${fp} --policy-file ${policyFile}. This run did not replace it. keys trust: added the key ${fp} to signing.trustedKeys in ${policyFile} (1 trusted keys now).`);
  });

  describe('a signing key this run reused: the policy lists its fingerprint, or none is written', () => {
    const SIGNING = 'playwrightScriptSigningApi';
    const VERIFY = 'rpaStepVerifyApi';
    const policyStep = (out: string) => leftForYou(out).find((l) => /instance policy/.test(l))!;

    it('reused with its RPA Step Verification: the fingerprint is read from n8n\'s tests of the two, and the policy written with it', async () => {
      const fake = await n8n({ projects: 'licensed' });
      expect((await run(profile(fake.url), ENV)).code).toBe(0);
      const fp = madeFingerprint(fake);
      const policyFile = join(tmp(), 'policy.json');
      const again = await run(profile(fake.url, '--reuse-project-credentials'), { ...ENV, RPA_POLICY_FILE: policyFile });
      expect(again.code, again.out).toBe(0);
      // No key pair made this time: the one in "RPA approvals" is the key, and its fingerprint is in the policy.
      expect(fake.state.credentials.filter((c) => c.type === SIGNING)).toHaveLength(1);
      expect(JSON.parse(readFileSync(policyFile, 'utf8'))).toEqual({
        version: 1, signing: { trustedKeys: [fp], required: true }, services: { browser: [{ url: 'ws://browser:3000' }] }, desktop: { direct: false },
      });
      for (const type of [SIGNING, VERIFY]) {
        const id = credOf(fake, type).id;
        expect(fake.state.requests.some((q) => q.method === 'POST' && q.path === `/api/v1/credentials/${id}/test`), type).toBe(true);
      }
    });

    it('no fingerprint to be had: no policy written or printed, and the step says what to do', async () => {
      const fake = await n8n({ projects: 'licensed' });
      expect((await run(profile(fake.url), ENV)).code).toBe(0);
      const signing = credOf(fake, SIGNING);
      const verify = credOf(fake, VERIFY);
      const how = `In n8n, open RPA Step Signing "${signing.name}" (id ${signing.id}) and press Test: it names the key's fingerprint. Then run this again, or put that fingerprint in signing.trustedKeys of the instance policy with "required": true (npx n8n-nodes-rpa keys trust <fingerprint> --policy-file <the policy file> adds it to a policy file), and set RPA_POLICY_FILE to its path on every n8n process that runs workflows (the main instance, every worker and webhook processor).`;
      // RPA Step Verification holds another key, not the signing key's.
      const signed = madeFingerprint(fake);
      const otherPem = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }) as string;
      verify.data.keys.values[0].publicKey = otherPem;
      const policyFile = join(tmp(), 'policy.json');
      const mismatch = await run(profile(fake.url, '--reuse-project-credentials'), { ...ENV, RPA_POLICY_FILE: policyFile });
      expect(mismatch.code, mismatch.out).toBe(0);
      expect(() => readFileSync(policyFile)).toThrow();
      expect(mismatch.out).not.toContain('"required":true');
      expect(policyStep(mismatch.out)).toBe(`  ${leftForYou(mismatch.out).indexOf(policyStep(mismatch.out)) + 1}. No instance policy was written or printed: it would require approvals, which needs the key that makes them in signing.trustedKeys, and this run could not tell that key (RPA Step Signing "${signing.name}" is a key pair (fingerprint ${signed}) whose public key RPA Step Verification "${verify.name}" does not hold as a This Instance key). ${how}`);
      // No RPA Step Verification at all.
      fake.state.credentials = fake.state.credentials.filter((c) => c.type !== VERIFY);
      for (const w of fake.state.workflows) for (const n of w.nodes) if (n.credentials?.[VERIFY]) delete n.credentials[VERIFY];
      const none = await run(profile(fake.url, '--reuse-project-credentials'), ENV);
      expect(none.code, none.out).toBe(0);
      expect(none.out).not.toContain('"required":true');
      expect(policyStep(none.out)).toContain(`this run could not tell that key (this run has no RPA Step Verification to read it from: none in the project, or several and none picked). ${how}`);
      // A policy file there that requires approvals and lists no key: that comes first, with the command, and stays as it is.
      const strict = join(tmp(), 'policy.json');
      writeFileSync(strict, `${JSON.stringify({ version: 1, signing: { required: true } })}\n`);
      const third = await run(profile(fake.url, '--reuse-project-credentials'), { ...ENV, RPA_POLICY_FILE: strict });
      expect(third.code, third.out).toBe(0);
      expect(policyStep(third.out)).toMatch(/^ {2}\d+\. \S+ requires approvals \(signing\.required\) and lists no trusted key \(signing\.trustedKeys\), so it is not valid and no RPA node runs under it until it lists the key that approves steps: npx n8n-nodes-rpa keys trust <fingerprint> --policy-file \S+\. This run did not replace it\. No instance policy was written or printed: /);
      expect(JSON.parse(readFileSync(strict, 'utf8'))).toEqual({ version: 1, signing: { required: true } });
    });
  });

  it('without projects: says so in one line, does the rest in the run\'s project, prints the policy, three steps left', async () => {
    const fake = await n8n({ projects: 'unlicensed' });
    const r = await run(profile(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('This n8n has no projects, so approvals and bots cannot be separated here: the profile sets up the rest in your project, as setup does without it.');
    expect(fake.state.requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/projects')).toHaveLength(0);
    expect(new Set(fake.state.credentials.map((c) => c.projectId))).toEqual(new Set([HOME]));
    expect(new Set(fake.state.workflows.map((w) => w.projectId))).toEqual(new Set([HOME]));
    // Everything in one project: RPA: Approved steps stays callable by the workflows of its own project, as shipped.
    expect(workflowNamed(fake, READER_NAME).settings).toMatchObject({ callerPolicy: 'workflowsFromSameOwner' });
    expect(credOf(fake, 'playwrightSiteLoginApi').data.requireInstancePolicy).toBe(true);
    const steps = leftForYou(r.out);
    expect(steps).toHaveLength(3);
    expect(steps[0]).toMatch(/^ {2}1\. Put this instance policy in a file mounted read-only, .*: \{"version":1,"signing":\{"trustedKeys":\["[0-9a-f]{64}"\],"required":true\},"services":\{"browser":\[\{"url":"ws:\/\/browser:3000"\}\]\},"desktop":\{"direct":false\}\}\. Run Steps then runs only approved steps, and AI repair of desktop bots does not start \(signing\.required\)\.$/);
  });

  describe('a project of that name there already: its members are read first', () => {
    const OWNER = { id: 'u-owner', email: 'owner@example.com', firstName: 'O', lastName: 'Wner', role: 'project:admin' };
    const XAVIER = { id: 'u-x', email: 'xavier@example.com', firstName: 'Xavier', lastName: 'Ray', role: 'project:editor' };
    const DEV = { id: 'u-dev', email: 'dev@example.com', firstName: 'Dev', lastName: 'Eloper', role: 'project:editor' };
    const APPROVALS = { id: 'P-appr', name: 'RPA approvals' };
    const BOTS = { id: 'P-bots', name: 'RPA bots' };
    const writes = (fake: Fake) => fake.state.requests.filter((q) => q.method !== 'GET' && !/\/test$/.test(q.path));

    it('only the API key\'s owner in both: reused as they are, nothing to look at', async () => {
      const fake = await n8n({ projects: 'licensed', teamProjects: [APPROVALS, BOTS], members: { 'P-appr': [OWNER], 'P-bots': [OWNER] } });
      const r = await run(profile(fake.url), ENV);
      expect(r.code, r.out).toBe(0);
      expect(fake.state.requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/projects')).toHaveLength(0);
      expect(credOf(fake, 'playwrightScriptSigningApi').projectId).toBe('P-appr');
      expect(credOf(fake, 'rpaStepVerifyApi').projectId).toBe('P-bots');
      expect(r.out).not.toContain('Could not check');
    });

    it('"RPA approvals" with someone else in it: stops before anything is written, names the members and the two ways on', async () => {
      const fake = await n8n({ projects: 'licensed', teamProjects: [APPROVALS], members: { 'P-appr': [OWNER, XAVIER] } });
      const r = await run(profile(fake.url), ENV);
      expect(r.code, r.out).toBe(2);
      expect(writes(fake)).toEqual([]);
      expect(r.out).toContain('The project "RPA approvals" (id P-appr) is there already, with members besides you: Xavier Ray (project:editor).');
      expect(r.out).toContain('Nothing was changed.');
      expect(r.out).toContain('take those people out of "RPA approvals"');
      expect(r.out).toContain('rename that project in n8n');
      // Their name and role, nothing else.
      expect(r.out).not.toContain('xavier@example.com');
      expect(r.out).not.toContain('u-x');
    });

    it('"RPA bots" with members: goes on, and lists them to look at', async () => {
      const fake = await n8n({ projects: 'licensed', teamProjects: [BOTS], members: { 'P-bots': [OWNER, DEV] } });
      const r = await run(profile(fake.url), ENV);
      expect(r.code, r.out).toBe(0);
      expect(credOf(fake, 'rpaStepVerifyApi').projectId).toBe('P-bots');
      const lines = r.out.split('\n');
      const at = lines.indexOf('Could not check:');
      expect(at, r.out).toBeGreaterThan(lines.indexOf('Left for you:'));
      expect(lines[at + 1]).toBe('  - The project "RPA bots" (id P-bots) was there already, with these members: Dev Eloper (project:editor). Each can edit and run the bots there: make sure none of them is in "RPA approvals" (the project\'s Settings → Members).');
      expect(r.out).not.toContain('dev@example.com');
    });

    it('n8n will not list the members: "RPA approvals" is never reused by name; "RPA bots" is, to look at by hand', async () => {
      const taken = await n8n({ projects: 'licensed', teamProjects: [APPROVALS, BOTS], members: 'forbidden' });
      const r = await run(profile(taken.url), ENV);
      expect(r.code, r.out).toBe(2);
      expect(writes(taken)).toEqual([]);
      expect(r.out).toContain('The name "RPA approvals" is taken by a project that is there already (id P-appr), and n8n would not list its members (HTTP 403: Forbidden; the API key needs the scope user:list)');
      expect(r.out).toContain('Nothing was changed.');

      const botsOnly = await n8n({ projects: 'licensed', teamProjects: [BOTS], members: 'forbidden' });
      const b = await run(profile(botsOnly.url), ENV);
      expect(b.code, b.out).toBe(0);
      expect(credOf(botsOnly, 'rpaStepVerifyApi').projectId).toBe('P-bots');
      expect(b.out).toContain('  - n8n would not list the members of "RPA bots" (id P-bots) (HTTP 403: Forbidden; the API key needs the scope user:list): look at them in n8n (the project\'s Settings → Members), and make sure none of them is in "RPA approvals".');
    });
  });

  it('an API key without the projects scopes: stops before anything is made, with what n8n said', async () => {
    const fake = await n8n();
    const r = await run(profile(fake.url), ENV);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain("Could not list n8n's projects");
    expect(r.out).toContain('project:list and project:create');
    expect(fake.state.credentials).toHaveLength(0);
    expect(fake.state.workflows).toHaveLength(0);
  });

  it.each([
    [['--profile', 'team'], /--profile/],
    [['--profile', 'enterprise', '--project-id', 'P-team'], /--project-id/],
    [['--profile', 'enterprise', '--no-api-key'], /--no-api-key/],
  ])('refused: %j', async (args, why) => {
    const fake = await n8n({ projects: 'licensed' });
    const r = await run(['setup', '--url', fake.url, ...args], ENV);
    expect(r.code, r.out).toBe(2);
    expect(r.out).toMatch(why);
    expect(fake.state.requests.filter((q) => q.method !== 'GET')).toHaveLength(0);
  });
});
