// `npx n8n-nodes-rpa setup`: --browser-url, --control, --queue and --replace-signing-key.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { checkTrust, signScript, type Script, type TaskInput } from 'n8n-rpa-engine';
import { SIGNATURE_WITHOUT_KEY } from '../../engine/src/messages.js';
import { selfSignedCert } from '../../engine/test/fake-runner-cert.js';
import { executeRunSteps } from '../nodes/Playwright/operations/runSteps.js';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { APPROVER } from './fixtures.js';
import { harness } from './harness.js';
import { QUEUE_EXAMPLE, readOptions, USAGE, WITH_QUEUE_ONLY } from '../setup/options.mjs';
import { QUEUE_NO_PROJECT } from '../setup/queue.mjs';
import { fakeQueueControl } from './queue-control-fake.js';
import { BROWSER_TOKEN, BROWSER_CONNECTED, BROWSER_REFUSED, CONTROL_CONNECTED, CONTROL_REFUSED, QUEUE_CONNECTED, QUEUE_REFUSED, Cred, Wf, HOME, n8n, run, runAtTerminal, type Options as FakeOptions } from './fixtures/fake-n8n-api.js';
import { ENV, setup, Fake, formsOf, credsOf, cliCreds, credOf, keyParts, publicOf, keyIdOf, KEY_ID_TODAY, count, expectNoSecrets, cliRoots, cleanCliRoots, cliN8n, imports, expectFilesGone, plain, lines } from './setup-helpers.js';

afterEach(cleanCliRoots);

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

describe('--queue: the RPA Queue credential from RPA_QUEUE_KEY or a key file, stored with its address, tested as the node tests it', () => {
  // The client key is made at test time; it reaches the command only through its environment or a file only this user can read.
  const keyFile = (text: string, mode = 0o600) => {
    const dir = mkdtempSync(join(tmpdir(), 'rpa-queue-key-'));
    cliRoots.push(dir);
    const file = join(dir, 'client.key');
    writeFileSync(file, text, { mode });
    chmodSync(file, mode);
    return file;
  };
  const newKey = (prefix = 'rpa_ck_') => `${prefix}${randomBytes(32).toString('base64url')}`;
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const QUEUE_URL = 'https://queue.example.com';
  /** --queue alone: nothing of the form's options beside it, so the run does only the RPA Queue credential. */
  const queueOnly = (url: string, ...more: string[]) => ['setup', '--verbose', '--url', url, '--queue', QUEUE_URL, ...more];
  const queueOf = (fake: Fake) => fake.state.credentials.filter((c) => c.type === 'rpaQueueApi');
  const withKey = (key: string) => ({ ...ENV, RPA_QUEUE_KEY: key });
  const posts = (fake: Fake, path: string) => fake.state.requests.filter((q) => q.method === 'POST' && q.path === path);

  it('the option parser: --queue alone, with only the options that keep it alone, does only the credential; any other option runs the whole setup', () => {
    const only = (...args: string[]) => (readOptions(['setup', ...args]) as { queueOnly: boolean }).queueOnly;
    expect(only('--queue', QUEUE_URL)).toBe(true);
    expect(only('--queue', QUEUE_URL, '--queue-key-file', 'k', '--queue-ca-file', 'ca.pem', '--url', 'https://n8n.example.com', '--project-id', 'P-team', '--reuse-project-credentials', '--verbose', '--no-api-key')).toBe(true);
    expect(only('--queue', QUEUE_URL, '--control', 'https://rpa.example.com', '--control-key-file', 'k')).toBe(false);
    expect(only('--queue', QUEUE_URL, '--approver', 'ops@example.com')).toBe(false);
    expect(only('--queue', QUEUE_URL, '--browser-url', 'ws://browser:3000/')).toBe(false);
    expect(only('--control', 'https://rpa.example.com', '--control-key-file', 'k')).toBe(false);
    expect(only()).toBe(false);
    expect(WITH_QUEUE_ONLY).toEqual(['queue', 'queue-key-file', 'queue-ca-file', 'url', 'api-key', 'no-api-key', 'allow-http', 'project-id', 'reuse-project-credentials', 'verbose']);
  });

  it('--queue alone: makes the credential from RPA_QUEUE_KEY with the key stored for the address, n8n tests it, nothing else is made; a second run keeps it', async () => {
    const fake = await n8n();
    // A first run makes the form, so that n8n's API tells which project is the API key owner's.
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const workflows = JSON.stringify(fake.state.workflows);
    const before = credsOf(fake).length;
    const seen = fake.state.requests.length;
    const key = newKey();
    const { cert } = selfSignedCert('queue.example.com');
    const ca = keyFile(cert);
    const r = await run(queueOnly(fake.url, '--queue-ca-file', ca), withKey(key));
    expect(r.code, r.out).toBe(0);
    const [queue] = queueOf(fake);
    expect(queue).toMatchObject({ name: 'RPA Queue', projectId: HOME, data: { url: QUEUE_URL, clientKey: `${key}@queue.example.com:443`, ca: cert.trim() } });
    // Only that credential: no form, no key pair, no workflow, no RPA Control.
    expect(credsOf(fake)).toHaveLength(before + 1);
    expect(JSON.stringify(fake.state.workflows)).toBe(workflows);
    expect(fake.state.requests.slice(seen).filter((q) => q.method !== 'GET' && q.path.startsWith('/api/v1/workflows'))).toEqual([]);
    expect(fake.state.credentials.filter((c) => c.type === 'rpaControlApi')).toEqual([]);
    expect(posts(fake, `/api/v1/credentials/${queue.id}/test`)).toHaveLength(1);
    expect(r.out).toContain(`testing  credential "RPA Queue" (id ${queue.id}): n8n connects to RPA Queue`);
    expect(lines(r.stdout)).toContain('Made "RPA Queue".');
    expect(r.stdout).toContain(`RPA Queue is connected (credential "RPA Queue" (id ${queue.id})). The test said: ${QUEUE_CONNECTED}\n`);
    expect(lines(r.stdout)).toContain(`Next: pick "RPA Queue" (id ${queue.id}) on the RPA Queue Trigger and the work queue nodes of your new workflows. Workflows saved on 0.3.0 keep RPA Control on theirs.`);
    expect(r.out).not.toContain('The import form is ready');
    expectNoSecrets(r.out, [key, `${key}@queue.example.com:443`]);

    // Again, with the key in a file: kept as it is, said, and tested again.
    const again = await run(queueOnly(fake.url, '--queue-key-file', keyFile(`${newKey()}\n`)), ENV);
    expect(again.code, again.out).toBe(0);
    expect(queueOf(fake)).toEqual([queue]);
    expect(again.stdout).toContain(`Your project has the RPA Queue credential "RPA Queue" (id ${queue.id}): it was kept as it is, so https://queue.example.com:443 and the key in --queue-key-file were not used. To use them, change its RPA Queue URL and Client Key in n8n.`);
    expect(again.out).not.toContain('Made "RPA Queue".');
    expectNoSecrets(again.out, [key]);
  });

  it("--queue at an address that answers as RPA Control: stops before anything is sent to n8n, in the words of the credential's test, and sends the client key nowhere", async () => {
    const answers = [
      { status: 401, body: { error: 'unauthorized', message: 'The client key is not valid.' } },
      { status: 503, body: { error: 'not_leader', message: 'This replica of RPA Control does not lead.' }, headers: { 'Retry-After': '1' } },
    ];
    for (const answer of answers) {
      const fake = await n8n();
      const control = await fakeQueueControl((q) => (q.path === '/v1/machines' ? answer : undefined));
      try {
        const key = newKey();
        const r = await run(['setup', '--verbose', '--url', fake.url, '--queue', control.url], withKey(key));
        expect(r.code, r.out).toBe(2);
        expect(r.out).toContain(`The service at ${control.url} is RPA Control, not RPA Queue: give RPA Queue's address with a client key made in RPA Queue, or keep the RPA Control credential on workflows saved on 0.3.0. Nothing was sent to n8n.`);
        expect(fake.state.requests).toEqual([]);
        expect(control.seen.map((q) => [q.method, q.path, q.authorization])).toEqual([['GET', '/v1/machines', undefined]]);
        expectNoSecrets(r.out, [key]);
      } finally {
        await control.close();
      }
    }
  });

  it("--queue at an address that answers the machine list as RPA Queue does (404 not_found): the credential is made as before", async () => {
    const fake = await n8n();
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const queueService = await fakeQueueControl(() => undefined);
    try {
      const key = newKey();
      const r = await run(['setup', '--verbose', '--url', fake.url, '--queue', queueService.url], withKey(key));
      expect(r.code, r.out).toBe(0);
      expect(queueOf(fake)).toEqual([expect.objectContaining({ data: { url: queueService.url, clientKey: `${key}@127.0.0.1:${queueService.port}` } })]);
      expect(queueService.seen.map((q) => [q.method, q.path, q.authorization])).toEqual([['GET', '/v1/machines', undefined]]);
      expectNoSecrets(r.out, [key]);
    } finally {
      await queueService.close();
    }
  });

  it('--queue alone: a key RPA Queue refuses is said with its reason, and the run ends with 0', async () => {
    const fake = await n8n({ queueTest: 'error' });
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const key = newKey();
    const r = await run(queueOnly(fake.url), withKey(key));
    expect(r.code, r.out).toBe(0);
    const [queue] = queueOf(fake);
    expect(r.stdout).toContain(`RPA Queue is not connected yet (credential "RPA Queue" (id ${queue.id})).\n  Reason:     ${QUEUE_REFUSED}\n  What to do: correct the address or the client key, delete that credential in n8n, and run this again; or change the credential in n8n.\n`);
    expectNoSecrets(r.out, [key]);
  });

  it('--queue alone, when n8n does not tell which project is yours: stops before anything is made, and says how to go on', async () => {
    const fake = await n8n();
    const key = newKey();
    const r = await run(queueOnly(fake.url), withKey(key));
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain(QUEUE_NO_PROJECT);
    expect(fake.state.credentials).toEqual([]);
    expect(fake.state.requests.filter((q) => q.method !== 'GET')).toEqual([]);
    expectNoSecrets(r.out, [key]);
  });

  it('--queue alone in a project with several RPA Queue credentials: none is picked by guess, nothing is made', async () => {
    const A: Cred = { id: 'c-q1', name: 'RPA Queue', type: 'rpaQueueApi', data: { url: QUEUE_URL, clientKey: 'a' }, projectId: HOME };
    const B: Cred = { ...A, id: 'c-q2', name: 'RPA Queue (finance)' };
    const fake = await n8n({ credentials: [A, B] });
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const r = await run(queueOnly(fake.url), withKey(newKey()));
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('Your project has several RPA Queue credentials, "RPA Queue" (id c-q1), "RPA Queue (finance)" (id c-q2), and this command does not pick one by guess.');
    expect(queueOf(fake).map((c) => c.id)).toEqual(['c-q1', 'c-q2']);
  });

  it('an n8n that echoes the credential it was sent shows neither the key from RPA_QUEUE_KEY nor the value stored with its address', async () => {
    const fake = await n8n({ echo: 'rpaQueueApi' });
    expect((await run(plain(fake.url), ENV)).code).toBe(0);
    const key = newKey();
    const r = await run(queueOnly(fake.url), withKey(key));
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain('invalid clientKey: ');
    expectNoSecrets(r.out, [key, `${key}@queue.example.com:443`, key.slice(0, 24)]);
  });

  it('refuses before anything is sent: the key in both places or in neither, a queue flag alone, the key in a flag, what the node would refuse; never shows the key', async () => {
    const fake = await n8n();
    const key = newKey();
    const queueKeyInFlag = /An RPA Queue secret was given in a flag, where it stays in your shell history and the process list: make a new client key in RPA Queue, revoke this one, and give the new one in RPA_QUEUE_KEY or in a file for --queue-key-file\. Nothing was sent to n8n\./;
    const cases: [string, string[], Record<string, string>, RegExp, string[]][] = [
      ['both', queueOnly(fake.url, '--queue-key-file', keyFile(key)), withKey(key), /^Give the RPA Queue client key once: in RPA_QUEUE_KEY or in --queue-key-file, not both\.$/m, [key]],
      ['neither', queueOnly(fake.url), ENV, /^--queue needs the client key RPA Queue made for this n8n: put it in RPA_QUEUE_KEY, or in a file for --queue-key-file\.$/m, []],
      ['an empty RPA_QUEUE_KEY', queueOnly(fake.url), withKey(''), /^--queue needs the client key RPA Queue made for this n8n/m, []],
      ['key file alone', ['setup', '--verbose', '--url', fake.url, '--queue-key-file', keyFile(key)], ENV, /--queue-key-file applies only with --queue, RPA Queue's address\./, [key]],
      ['CA file alone', ['setup', '--verbose', '--url', fake.url, '--queue-ca-file', keyFile('x')], ENV, /--queue-ca-file applies only with --queue, RPA Queue's address\./, []],
      ['key as the key file', queueOnly(fake.url, '--queue-key-file', key), ENV, queueKeyInFlag, [key]],
      ['key after =', ['setup', '--url', fake.url, '--queue', QUEUE_URL, `--queue-key-file=${key}`], ENV, queueKeyInFlag, [key]],
      ['key in the address', ['setup', '--url', fake.url, '--queue', `${QUEUE_URL}/?key=${key}`], withKey(newKey()), queueKeyInFlag, [key]],
      ['key as the CA file', queueOnly(fake.url, '--queue-ca-file', key), withKey(newKey()), queueKeyInFlag, [key]],
      ['key as the address of the only flag', ['setup', '--url', fake.url, '--queue', key], ENV, queueKeyInFlag, [key]],
      ['no such file', queueOnly(fake.url, '--queue-key-file', '/nonexistent/rpa-secret-path/client.key'), ENV, /--queue-key-file: the file could not be read \(ENOENT\)\. Nothing was sent to n8n\./, ['rpa-secret-path']],
      ['a key for another address', queueOnly(fake.url), withKey(`${key}@other.example.com`), /This client key belongs to other\.example\.com:443, not to queue\.example\.com:443 \(the RPA Queue URL\)/, [key]],
      ['http to another host', ['setup', '--url', fake.url, '--queue', 'http://queue.example.com'], withKey(key), /The RPA Queue URL in the RPA Queue credential is refused/, [key]],
      ['an admin key', queueOnly(fake.url), withKey(newKey('rpa_ak_')), /admin key, which never goes into n8n/, []],
    ];
    for (const [name, args, env, message, secrets] of cases) {
      const r = await run(args, env);
      expect(r.code, `${name}: ${r.out}`).toBe(2);
      expect(r.out, name).toMatch(message);
      expectNoSecrets(r.out, secrets);
    }
    // With --control beside it, a key in an RPA Control flag is RPA Control's to revoke; in an RPA Queue flag, RPA Queue's.
    const both = await run(['setup', '--url', fake.url, '--control', 'https://rpa.example.com', '--control-key-file', key, '--queue', QUEUE_URL], withKey(newKey()));
    expect(both.out).toMatch(/An RPA Control secret was given in a flag/);
    const queueSide = await run(['setup', '--url', fake.url, '--control', 'https://rpa.example.com', '--control-key-file', keyFile(newKey()), '--queue-key-file', key, '--queue', QUEUE_URL], ENV);
    expect(queueSide.out).toMatch(queueKeyInFlag);
    expectNoSecrets(both.out + queueSide.out, [key]);
    expect(fake.state.requests).toEqual([]);
  });

  it('--queue with --control and the form\'s options: the whole setup runs and makes both credentials, each tested, with the form', async () => {
    const fake = await n8n();
    const queueKey = newKey();
    const controlKey = newKey();
    const r = await run(setup(fake.url, '--control', 'https://rpa.example.com', '--control-key-file', keyFile(controlKey), '--queue', QUEUE_URL), withKey(queueKey));
    expect(r.code, r.out).toBe(0);
    const [queue] = queueOf(fake);
    const [control] = fake.state.credentials.filter((c) => c.type === 'rpaControlApi');
    expect(queue).toMatchObject({ name: 'RPA Queue', projectId: HOME, data: { url: QUEUE_URL, clientKey: `${queueKey}@queue.example.com:443` } });
    expect(control).toMatchObject({ name: 'RPA Control', projectId: HOME, data: { url: 'https://rpa.example.com', clientKey: `${controlKey}@rpa.example.com:443` } });
    expect(formsOf(fake)).toHaveLength(1);
    for (const c of [queue, control]) expect(posts(fake, `/api/v1/credentials/${c.id}/test`), c.name).toHaveLength(1);
    expect(r.stdout).toContain(`RPA Control is connected (credential "RPA Control" (id ${control.id})). The test said: ${CONTROL_CONNECTED}\n`);
    expect(r.stdout).toContain(`RPA Queue is connected (credential "RPA Queue" (id ${queue.id})). The test said: ${QUEUE_CONNECTED}\n`);
    // The form passes RPA Control on, never RPA Queue: the queue nodes are not on it.
    for (const n of formsOf(fake)[0].nodes) expect(n.credentials ?? {}, n.name).not.toHaveProperty('rpaQueueApi');
    expectNoSecrets(r.out, [queueKey, controlKey]);

    // --queue beside the form's options alone (no --control): the whole setup runs, and keeps the queue's credential.
    const again = await run(setup(fake.url, '--queue', QUEUE_URL), withKey(newKey()));
    expect(again.code, again.out).toBe(0);
    expect(queueOf(fake)).toEqual([queue]);
    expect(again.stdout).toContain(`Your project has the RPA Queue credential "RPA Queue" (id ${queue.id}): it was kept as it is`);
  });

  it("through n8n's command line: --queue alone makes the credential, tested here with the installed node's own test; RPA_QUEUE_KEY never reaches n8n's command line", async () => {
    const f = await cliN8n();
    const key = newKey();
    const { cert } = selfSignedCert('queue.example.com');
    const ca = keyFile(cert);
    const args = ['setup', '--verbose', '--url', f.url, '--queue', QUEUE_URL, '--queue-ca-file', ca];
    const r = await run(args, { ...f.env, RPA_QUEUE_KEY: key });
    expect(r.code, r.out).toBe(0);
    const queue = cliCreds(f).find((c) => c.type === 'rpaQueueApi')!;
    expect(queue).toMatchObject({ name: 'RPA Queue', projectId: 'P-owner' });
    expect(queue.data).toEqual({ url: QUEUE_URL, clientKey: `${key}@queue.example.com:443`, ca: cert.trim() });
    expect(cliCreds(f).map((c) => c.type)).toEqual(['rpaQueueApi']);
    expect(f.state().workflows).toEqual([]);
    expect(r.out).toContain(`testing  credential "RPA Queue" (id ${queue.id}): this computer connects to RPA Queue with the RPA node's own test`);
    expect(r.stdout).toContain(`RPA Queue is connected (credential "RPA Queue" (id ${queue.id})). The test said: ${QUEUE_CONNECTED}\n`);
    expect(f.queues()).toEqual([{ url: QUEUE_URL, clientKey: sha(`${key}@queue.example.com:443`), ca: sha(cert.trim()) }]);
    expect(f.controls()).toEqual([]);
    for (const c of f.state().calls) expect(c.secretsInEnv).toEqual([]);
    // Kept on a second run, and not tested: n8n's command line cannot read it back.
    const again = await run(args, { ...f.env, RPA_QUEUE_KEY: newKey() });
    expect(again.code, again.out).toBe(0);
    expect(again.stdout).toContain('Whether RPA Queue is connected is not known: the credential "RPA Queue" (id ');
    expect(f.queues()).toHaveLength(1);
    for (const c of f.state().calls) expect(c.secretsInEnv).toEqual([]);
    expectFilesGone(f);
    expectNoSecrets(r.out + again.out, [key]);
  });

  it('the help: --queue next to --control, RPA_QUEUE_KEY with the secrets, and the compose-stack example in the form of the README\'s RPA_BROWSER_TOKEN line', () => {
    expect(USAGE).toContain(`    ${QUEUE_EXAMPLE}\n`);
    expect(USAGE).toContain('  RPA_QUEUE_KEY          the client key RPA Queue made for this n8n, with --queue (or --queue-key-file, not both).');
    expect(USAGE).toContain('  --control <url>        RPA Control, the control service that connects the Windows machines:');
    expect(USAGE).not.toMatch(/RPA Control, the control service that holds the work queues/);
    expect(USAGE.indexOf('  --queue <url>')).toBeGreaterThan(USAGE.indexOf('  --control-pool'));
    // The key queue-key prints goes straight into this command's environment: never a file, never a flag.
    const made = /^RPA_QUEUE_KEY="\$\(docker compose exec -T rpa-queue \/opt\/rpa-queue\/entrypoint\.sh queue-key invoices --feeds browser --limit 4\)" /;
    expect(QUEUE_EXAMPLE).toMatch(made);
    const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
    const browserLine = /^RPA_BROWSER_TOKEN="\$\(sed -n 's\/\^BROWSER_TOKEN=\/\/p' \.env\)" (docker compose exec -e RPA_BROWSER_TOKEN n8n .+)$/m.exec(readme);
    expect(browserLine).not.toBeNull();
    const theirs = browserLine![1].split(' ');
    const ours = QUEUE_EXAMPLE.replace(made, '').split(' ');
    // Word by word, the same command up to its flags: the same container, node and path to setup.mjs.
    expect(ours.slice(0, 9)).toEqual(theirs.slice(0, 9).map((w) => (w === 'RPA_BROWSER_TOKEN' ? 'RPA_QUEUE_KEY' : w)));
    expect(ours.slice(9)).toEqual(['--queue', 'https://rpa-queue', '--queue-ca-file', '/run/rpa-queue/ca.pem']);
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
    expect(signing).toMatchObject({ id: 'c7', name: 'RPA Step Signing', data: { keyType: 'ed25519', keyId: keyIdOf(signing.data.privateKey) } });
    expect(verify.data).toEqual({ keys: { values: [{ keyId: keyIdOf(signing.data.privateKey), publicKey: publicOf(signing.data.privateKey), use: 'instance' }] }, legacySecretKey: KEY02 });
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
    // That key pair was never stored: its Key ID is the printed one, of today's form.
    const neverStored = KEY_ID_TODAY.exec(r.out)?.[0];
    expect(neverStored).toBeDefined();
    expect(r.out).toContain(`${v} keeps only its Legacy HMAC Key: the public key of the key pair this run made (Key ID ${neverStored}) was taken out again, as that key pair was never written.`);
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
    expect(signing.data).toMatchObject({ keyType: 'ed25519', keyId: keyIdOf(signing.data.privateKey) });
    expect(writeAt(fake, 'PATCH', '/api/v1/credentials/c7')).toBeGreaterThan(writeAt(fake, 'PUT', '/api/v1/workflows/w-team'));
    expect(again.out).toContain(`  Public key: add it to "RPA Step Verification" (id ${verify.id}) → Public Keys in n8n (Key ID ${keyIdOf(signing.data.privateKey)}, Use This Instance)`);
    expect(verify.data).toEqual({ legacySecretKey: KEY02 });
    expect(Object.keys(wfOf(fake, 'w-team').nodes[1].credentials).sort()).toEqual(['playwrightSiteLoginApi', 'rpaStepVerifyApi']);
    // Added as the line says (no Key ID taken already), the Verification is valid and the 0.2 approval still runs.
    verify.data.keys = { values: [{ keyId: keyIdOf(signing.data.privateKey), publicKey: publicOf(signing.data.privateKey), use: 'instance' }] };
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
