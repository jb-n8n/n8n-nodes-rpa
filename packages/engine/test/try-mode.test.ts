// The agent entry's try (import/try.ts) against the sandbox portal: the steps up to the first one a try may not run,
// once, with every write blocked, AI repair off, Allow Private Network as the person set it (a private address only for
// the hosts the person named), and what comes back masked.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
import type { ChatModel } from '../src/agent/model.js';
import { tryDraft, type TryInput, type TryOutcome, type TryResult } from '../src/import/try.js';
import { tryableUpTo } from '../src/steps/tryable.js';
import type { Script, Step } from '../src/types.js';
import { erpScript, LOCAL, policyFor, publicPolicy, SAP_VARS, sapPolicy, SECRETS, SIGN_IN_STEPS } from './helpers.js';

// TaskInput has no address seam (by design): the module's classifier is replaced. 127.0.0.1 is public here unless a
// test says loopback is private, as it is on a real n8n.
const loopback = vi.hoisted(() => ({ private: false }));
vi.mock('../src/browser/address.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/browser/address.js')>();
  return { ...mod, isPrivateAddress: (ip: string) => (loopback.private || !ip.startsWith('127.')) && mod.isPrivateAddress(ip) };
});

let portal: Awaited<ReturnType<typeof startPortal>>;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });
beforeEach(() => { portal.reset(); loopback.private = false; });

const tryIt = (draft: Script, over: Partial<TryInput> = {}): Promise<TryOutcome> => tryDraft({
  draft, policy: policyFor(portal), secrets: SECRETS, endpoint: LOCAL, defaultStepTimeoutMs: 3000, siteLogin: true, ...over,
});
const result = (o: TryOutcome): TryResult => {
  if (!o.ok) throw new Error(o.message);
  return o.result;
};
/** No Site Login secret anywhere in the result, in any case. */
const noSecrets = (r: unknown, more: string[] = []) => {
  const text = JSON.stringify(r).toLowerCase();
  for (const s of [SECRETS.username, SECRETS.password, SECRETS.totpSecret as string, ...more]) expect(text).not.toContain(s.toLowerCase());
};

/** Sign in, open Reports, set the date, then a declared submit and a step after it. */
function withSubmit(): Script {
  return {
    name: 'report-export',
    startUrl: `${portal.url}/acme/login`,
    steps: [
      ...SIGN_IN_STEPS,
      { intent: 'Open Reports', click: { role: 'link', name: 'Reports', exact: true, within: { role: 'navigation' } } },
      { intent: 'Set the start date', fill: { field: { label: 'From' }, value: '2026-01-01' } },
      { intent: 'Export the report', submit: { button: { role: 'button', name: 'Export CSV' }, path: '/acme/reports/export' } },
      { intent: 'Read the confirmation', waitFor: { target: { text: 'Exported' } } },
    ],
  };
}

describe('try mode', () => {
  it('runs up to a later submit once, lists it and the rest as not tried, and sends nothing', async () => {
    const doc = withSubmit();
    const r = result(await tryIt(doc));
    // The one rule steps check uses (R-b): tryableUpTo decides how far it runs.
    expect({ upTo: r.upTo, notTried: r.notTried }).toEqual(tryableUpTo(doc));
    expect(r).toMatchObject({ upTo: 5, total: 7, ran: 5 });
    expect(r.notTried).toEqual([
      { step: 6, why: 'it submits a form (submit)' },
      { step: 7, why: 'after step 6, which a try does not run' },
    ]);
    expect(r.trace.map((t) => [t.step, t.status])).toEqual([[1, 'ok'], [2, 'skipped'], [3, 'ok'], [4, 'ok'], [5, 'ok']]);
    expect(r.stopped).toBeUndefined();
    expect(r.mismatch).toBeUndefined();
    expect(r.files).toEqual([]);
    // One run: one sign-in, no replay in a fresh browser, and the export never posted.
    expect(portal.state().logins).toBe(1);
    expect(portal.state().exportPosts ?? 0).toBe(0);
    // The declared submit is not on this Site Login's Forms It May Submit list here: the try says so, as data.
    const strict = result(await tryIt(doc, { policy: { ...policyFor(portal), allowedSubmits: [] } }));
    // Only the document declares it (the try never ran that step): labelled declared, to check before adding it.
    expect(strict.siteLoginNeeds).toEqual({
      forms: [`POST ${portal.host}/acme/reports/export`], labels: { [`POST ${portal.host}/acme/reports/export`]: 'declared' },
    });
    noSecrets(r);
  });

  it('a document whose first step a try may not run opens no browser', async () => {
    const doc: Script = { startUrl: `${portal.url}/acme/login`, steps: [{ intent: 'Type the export password', fill: { field: { label: 'Password' }, value: '{{var.exportPassword}}', secret: true } }] };
    const r = result(await tryIt(doc, { endpoint: { mode: 'playwright', wsUrl: 'ws://127.0.0.1:9/' } }));
    expect(r).toMatchObject({ ran: 0, upTo: 0, total: 1, trace: [], notTried: [{ step: 1, why: 'it types a secret (fill with secret: true)' }] });
    expect(portal.state().logins).toBe(0);
  });

  // A try admits a private address only for a host the person named (policy.privateHosts): the Site Login's sites, or
  // the node's Also Allow These Sites. Never for a start host that came only from the agent's request or the document.
  const notNamed = (host: string) => `Blocked: ${host} resolves to a private network address, and this run opens one only on a site named on the node: add ${host} to Options → Also Allow These Sites.`;
  const publicDoc = (): Script => ({ startUrl: `${portal.url}/public/table`, steps: [{ intent: 'Wait for the table', waitFor: { target: { css: 'table' } } }] });

  it('Allow Private Network on, no Site Login: a private start host the person did not name is refused, and says where to name it', async () => {
    loopback.private = true;
    const onlyInRequest = publicPolicy(portal, { allowPrivateNetwork: true });
    for (const policy of [onlyInRequest, { ...onlyInRequest, privateHosts: [] }]) {
      const r = result(await tryIt(publicDoc(), { policy, siteLogin: false, secrets: undefined }));
      expect(r.stopped).toEqual({ code: 'policy_violation', message: notNamed(portal.host) });
      expect(r.ran).toBe(0);
    }
  });

  it('Allow Private Network on, no Site Login: the same host named in Also Allow These Sites is reached', async () => {
    loopback.private = true;
    const policy = publicPolicy(portal, { allowPrivateNetwork: true, privateHosts: [portal.host] });
    const r = result(await tryIt(publicDoc(), { policy, siteLogin: false, secrets: undefined }));
    expect(r.stopped).toBeUndefined();
    expect(r.trace).toEqual([expect.objectContaining({ step: 1, status: 'ok' })]);
  });

  it('Allow Private Network on, with a Site Login: a private host on its list is reached', async () => {
    loopback.private = true;
    const r = result(await tryIt(withSubmit(), { policy: { ...policyFor(portal), allowPrivateNetwork: true, privateHosts: [portal.host] } }));
    expect(r.stopped).toBeUndefined();
    expect(r).toMatchObject({ upTo: 5, ran: 5 });
    expect(portal.state().logins).toBe(1);
  });

  it('Allow Private Network on: a redirect to a private host nobody named is refused', async () => {
    loopback.private = true;
    const other = `localhost:${portal.port}`;
    const doc: Script = {
      startUrl: `${portal.url}/public/table`,
      steps: [{ intent: 'Open the redirect', goto: `${portal.url}/public/redirect?to=${encodeURIComponent(`http://${other}/public/table`)}` }],
    };
    const r = result(await tryIt(doc, { policy: publicPolicy(portal, { allowPrivateNetwork: true, privateHosts: [portal.host] }), secrets: undefined }));
    expect(r.stopped?.code).toBe('policy_violation');
    expect(r.stopped?.message).toContain(other);
    expect(r.trace).toEqual([expect.objectContaining({ step: 1, status: 'failed' })]);
  });

  it('Allow Private Network off: a private host is refused, even one the person named', async () => {
    loopback.private = true;
    const r = result(await tryIt(withSubmit(), { policy: { ...policyFor(portal), allowPrivateNetwork: false, privateHosts: [portal.host] } }));
    expect(r.stopped?.message).toMatch(/private/i);
    expect(r.ran).toBe(0);
    expect(portal.state().logins).toBe(0);
  });

  it('Debug Trace as the person set it: a trace beside the result, never inside it, and none with never', async () => {
    const doc = withSubmit();
    const always = await tryIt(doc, { saveTrace: 'always' });
    if (!always.ok) throw new Error(always.message);
    expect(always.traceFile?.length).toBeGreaterThan(1000);
    expect(Object.keys(always).sort()).toEqual(['ok', 'result', 'signInTried', 'traceFile']);
    portal.reset();
    const never = await tryIt(doc, { saveTrace: 'never' });
    expect(never.ok && never.traceFile).toBeUndefined();
    portal.reset();
    // On failure (the default): none on a try that passed, one on a try that stopped.
    const passed = await tryIt(doc);
    expect(passed.ok && passed.traceFile).toBeUndefined();
    portal.reset();
    const stopped = await tryIt({ ...doc, steps: [...SIGN_IN_STEPS, { intent: 'Open the inbox', click: { role: 'link', name: 'Inbox of messages' } }] });
    if (!stopped.ok) throw new Error(stopped.message);
    expect(stopped.result.stopped?.code).toBe('drift_detected');
    expect(stopped.traceFile?.length).toBeGreaterThan(1000);
  });

  it("a try's trace holds no downloaded file and no write's response, though Debug Trace is Always", async () => {
    const doc = erpScript(portal.url);
    const o = await tryIt(doc, { policy: sapPolicy(portal), vars: SAP_VARS, saveTrace: 'always' });
    if (!o.ok) throw new Error(o.message);
    expect(o.result.files).toHaveLength(1);
    const files = unzipSync(new Uint8Array(o.traceFile as Buffer));
    const text = Object.values(files).map((b) => strFromU8(b)).join('\n');
    let downloads = 0;
    for (const line of text.split('\n').filter((l) => l.includes('"resource-snapshot"'))) {
      const { request, response } = JSON.parse(line).snapshot;
      const disposition = (response?.headers ?? []).find((h: { name: string }) => h.name.toLowerCase() === 'content-disposition')?.value ?? '';
      const write = !['GET', 'HEAD', 'OPTIONS'].includes(String(request.method).toUpperCase());
      if (/attachment/i.test(disposition)) downloads++;
      if (/attachment/i.test(disposition) || write) {
        expect(response?.content?._sha1, request.url).toBeUndefined();
        expect(response?.content?.text, request.url).toBeUndefined();
      }
    }
    // The download's request is in the trace, by its address and headers: only its body is not.
    expect(downloads).toBeGreaterThan(0);
  });

  it("a try's trace holds no file a download link saved, sent as plain text or JSON, with or without a download step", async () => {
    // Links with the download attribute, answered without Content-Disposition as text/plain and application/json: the
    // browser saves them, so the try keeps their requests and drops their bodies.
    const doc: Script = {
      startUrl: `${portal.url}/public/notes`,
      steps: [
        { intent: 'Save the notes', download: { trigger: { css: '#notes' } } },
        { intent: 'Save the totals', click: { css: '#totals' } },
        { intent: 'Wait for the list', waitFor: { target: { css: 'ul' } } },
      ],
    };
    const o = await tryIt(doc, { policy: publicPolicy(portal, { startUrl: `${portal.url}/public/notes` }), secrets: undefined, siteLogin: false, saveTrace: 'always' });
    if (!o.ok) throw new Error(o.message);
    expect(o.result.stopped).toBeUndefined();
    expect(o.result.files).toEqual([{ name: 'notes.txt', size: expect.any(Number) }]);
    const text = Object.values(unzipSync(new Uint8Array(o.traceFile as Buffer))).map((b) => strFromU8(b)).join('\n');
    expect(text).toContain('/public/notes/notes.txt');
    expect(text).toContain('/public/notes/totals.json');
    expect(text).not.toContain('notes-body-quartz');
    expect(text).not.toContain('notes-body-garnet');
    // The page itself keeps its body.
    expect(text).toContain('<h1>Notes</h1>');
  });

  it('AI repair is off even when the caller passes a model: a mismatch comes back as data', async () => {
    let called = 0;
    const model: ChatModel = { bindTools: () => ({ invoke: async () => { called++; throw new Error('the model must not be called'); } }) };
    const doc: Script = {
      startUrl: `${portal.url}/acme/login`,
      steps: [...SIGN_IN_STEPS, { intent: 'Open the inbox', click: { role: 'link', name: 'Inbox of messages' } }],
    };
    const input = { ...({ repair: { model, goal: 'Open the inbox' } } as object) } as Partial<TryInput>;
    const r = result(await tryIt(doc, input));
    expect(called).toBe(0);
    expect(r.stopped?.code).toBe('drift_detected');
    expect(r.mismatch?.step).toBe(4);
    expect(r.mismatch?.candidates.length).toBeGreaterThan(0);
    expect(r.mismatch?.candidates.every((c) => ['link', 'button'].includes(c.role) && c.name !== '' && c.label === undefined)).toBe(true);
    expect(r.trace.at(-1)).toMatchObject({ step: 4, status: 'failed' });
    expect(r.trace.at(-1)?.note).toMatch(/^drift_detected: /);
  });

  it('a mismatch on a page with a password and a code gives roles, names and labels, never a typed value or a secret', async () => {
    const typed = '424242';
    const passwordOnly = SIGN_IN_STEPS[0] as Extract<Step, { signIn: unknown }>;
    const { totp: _totp, ...withoutCode } = passwordOnly.signIn;
    const doc: Script = {
      startUrl: `${portal.url}/acme/login`,
      steps: [
        { intent: 'Sign in', signIn: withoutCode },
        { intent: 'Type the code', fill: { field: { label: 'Authentication code' }, value: typed } },
        { intent: 'Confirm the code', click: { role: 'button', name: 'Confirm' } },
        { intent: 'Type the backup code', fill: { field: { label: 'Backup code' }, value: typed } },
      ],
    };
    // The sign-in asks for an authenticator code: the run stops on the code page, which has a code field and Verify.
    portal.setState({ mfa: 'totp' });
    const r = result(await tryIt(doc));
    expect(r.mismatch).toEqual({ step: 3, candidates: [{ role: 'button', name: 'Verify' }] });
    noSecrets(r, [typed]);
    // A field's mismatch: its candidates are the page's fields, each with its label.
    const field = result(await tryIt({ ...doc, steps: [doc.steps[0], doc.steps[3]] }));
    expect(field.mismatch).toEqual({ step: 2, candidates: [{ role: 'textbox', name: 'Authentication code', label: 'Authentication code' }] });
    noSecrets(field, [typed]);
  });

  it('the Site Login changes it needs: a page where the password is typed and a site it may open', async () => {
    const policy = { ...policyFor(portal), login: [{ host: portal.host, path: '/acme/mfa' }] };
    const r = result(await tryIt({ startUrl: `${portal.url}/acme/login`, steps: SIGN_IN_STEPS }, { policy }));
    expect(r.siteLoginNeeds?.pages).toEqual([`${portal.host}/acme/login`]);
    expect(r.siteLoginNeeds?.labels).toEqual({ [`${portal.host}/acme/login`]: 'seen' });
    expect(portal.state().logins).toBe(0);
    const other = `localhost:${portal.port}`;
    const offList = result(await tryIt({
      startUrl: `${portal.url}/acme/login`,
      steps: [{ intent: 'Open the other site', goto: `http://${other}/public/table` }],
    }));
    expect(offList.siteLoginNeeds?.sites).toEqual([other]);
    // The policy refused the goto before any browser: only the document names that site.
    expect(offList.siteLoginNeeds?.labels).toEqual({ [other]: 'declared' });
    expect(offList).toMatchObject({ ran: 0, stopped: { code: 'policy_violation' } });
  });

  it('says whether it reached the sign-in: typed into it (passed or rejected), or stopped before anything was typed', async () => {
    const signIn = { startUrl: `${portal.url}/acme/login`, steps: SIGN_IN_STEPS };
    const refused = await tryIt(signIn, { policy: { ...policyFor(portal), login: [{ host: portal.host, path: '/acme/mfa' }] } });
    expect(refused).toMatchObject({ ok: true, signInTried: false, result: { ran: 1, stopped: { code: 'policy_violation' } } });
    expect(portal.state().logins).toBe(0);
    const passed = await tryIt(signIn);
    expect(passed).toMatchObject({ ok: true, signInTried: true });
    expect(passed.ok && passed.result.stopped).toBeUndefined();
    const rejected = await tryIt(signIn, { secrets: { ...SECRETS, password: 'not-the-password' } });
    expect(rejected).toMatchObject({ ok: true, signInTried: true, result: { stopped: { code: 'login_failed' } } });
    const noSignIn: Script = { startUrl: `${portal.url}/public/table`, steps: [{ intent: 'Open the table', goto: `${portal.url}/public/table` }] };
    expect(await tryIt(noSignIn, { policy: publicPolicy(portal), secrets: undefined })).toMatchObject({ ok: true, signInTried: false });
    // Refused before any browser: nothing reached.
    const offList = await tryIt({ startUrl: `${portal.url}/acme/login`, steps: [{ intent: 'Open', goto: 'https://elsewhere.example/' }] });
    expect(offList).toMatchObject({ ok: true, signInTried: false, result: { ran: 0 } });
  });

  it('a passing try still lists a write a click sent and the run blocked, and the Site Login change it needs', async () => {
    const doc: Script = {
      startUrl: `${portal.url}/public/search`,
      steps: [{ intent: 'Open the search', goto: `${portal.url}/public/search` }, { intent: 'Search', click: { css: '#go' } }],
    };
    const r = result(await tryIt(doc, { policy: publicPolicy(portal, { startUrl: `${portal.url}/public/search` }), secrets: undefined }));
    expect(r.stopped).toBeUndefined();
    expect(r.foundRequests).toEqual([{ step: 2, method: 'POST', host: portal.host, path: '/public/api/search' }]);
    expect(r.siteLoginNeeds?.forms).toEqual([`POST ${portal.host}/public/api/search`]);
    // The click sent it in the run: seen, not only declared.
    expect(r.siteLoginNeeds?.labels).toEqual({ [`POST ${portal.host}/public/api/search`]: 'seen' });
  });

  it('a checked download runs and is listed by name and size, without its bytes', async () => {
    const doc = erpScript(portal.url);
    const r = result(await tryIt(doc, { policy: sapPolicy(portal), vars: SAP_VARS }));
    expect(r.stopped).toBeUndefined();
    expect(r.upTo).toBe(doc.steps.length);
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toEqual({ name: expect.stringMatching(/^LINEITEMS_1000_.*\.csv$/), size: expect.any(Number) });
    expect(r.files[0].size).toBeGreaterThan(0);
    expect(Object.keys(r.files[0]).sort()).toEqual(['name', 'size']);
  });

  it('a try that stops early lists the steps it did not reach in notTried, with why, before those after upTo', async () => {
    const doc = withSubmit();
    // Step 4 (Open Reports) finds no such link: steps 5 to 7 are not reached.
    (doc.steps[3] as { click: { name: string } }).click.name = 'Reports archive';
    const r = result(await tryIt(doc));
    expect(r.stopped?.code).toBe('drift_detected');
    expect(r).toMatchObject({ upTo: 5, total: 7, ran: 4 });
    expect(r.notTried).toEqual([
      { step: 5, why: 'not reached: the try stopped at step 4' },
      { step: 6, why: 'it submits a form (submit)' },
      { step: 7, why: 'after step 6, which a try does not run' },
    ]);
    // Stopped before its first step (the policy refused it, no browser): every step up to upTo is not reached.
    const refused = result(await tryIt({ startUrl: `${portal.url}/acme/login`, steps: [{ intent: 'Open', goto: 'https://elsewhere.example/' }, { intent: 'Wait', waitFor: { target: { text: 'x' } } }] }, { endpoint: { mode: 'playwright', wsUrl: 'ws://127.0.0.1:9/' } }));
    expect(refused.notTried).toEqual([
      { step: 1, why: 'not reached: the try stopped before its first step' },
      { step: 2, why: 'not reached: the try stopped before its first step' },
    ]);
  });

  it('a document that does not parse is refused; one the policy refuses opens no browser and says what the Site Login needs', async () => {
    const bad = await tryIt({ steps: [{ intent: 'Nothing' }] } as unknown as Script);
    expect(bad.ok).toBe(false);
    const r = result(await tryIt({ startUrl: `${portal.url}/acme/login`, steps: [{ intent: 'Open', goto: 'https://elsewhere.example/' }] }, { endpoint: { mode: 'playwright', wsUrl: 'ws://127.0.0.1:9/' } }));
    expect(r).toMatchObject({ ran: 0, stopped: { code: 'policy_violation' }, siteLoginNeeds: { sites: ['elsewhere.example'] } });
  });
});
