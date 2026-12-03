// Audit events of the RPA node: the direct route against a local HTTPS stub (the signature, retries, the cap and the
// dropped count), the instance policy's audit key, and one event per action through the node's own execute().
import { createHash, createHmac, generateKeyPairSync, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { keyFingerprintOf, scriptHash, type Proposal, type Script, type TaskInput, type TaskResult } from 'n8n-rpa-engine';
import { selfSignedCert } from '../../engine/test/fake-runner-cert.js';
import {
  AUDIT_INSTANCE, AUDIT_SOURCE, auditEvent, NODE_AUDIT_EVENTS, REQUIRED_WAIT_MS,
} from '../nodes/Playwright/audit/event.js';
import { auditTarget, DIRECT_DELIVERY, DirectRoute, signBody, type AuditTarget } from '../nodes/Playwright/audit/direct.js';
import type { NodeContext } from '../nodes/Playwright/context.js';
import { repairedStepsJson } from '../nodes/Playwright/output.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { auditKeyOf, readInstancePolicy, type PolicyState } from '../nodes/Playwright/policy.js';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { APPROVER } from './fixtures.js';
import { harness, type HarnessOptions } from './harness.js';
import { quickParams } from './quick-fixtures.js';

/** The engine the node loads (loadEngine). */
const loaded = vi.hoisted(() => ({ engine: undefined as unknown }));
vi.mock('../nodes/Playwright/engine.js', () => ({ loadEngine: async () => loaded.engine }));

/**
 * The process's direct route, replaced for the tests that run the node: every event is kept, and `answer` says whether
 * the receiver accepts it (`hang`: no answer ever). The direct route's own tests use DirectRoute itself.
 */
const route = vi.hoisted(() => ({ events: [] as Record<string, unknown>[], now: [] as boolean[], answer: 'accept' as 'accept' | 'refuse' | 'hang' }));
vi.mock('../nodes/Playwright/audit/direct.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../nodes/Playwright/audit/direct.js')>();
  return {
    ...real,
    directRoute: () => ({
      send: (_target: unknown, event: Record<string, unknown>, opts?: { now?: boolean }) => {
        route.events.push(JSON.parse(JSON.stringify(event)) as Record<string, unknown>);
        route.now.push(opts?.now === true);
        return route.answer === 'hang' ? new Promise<boolean>(() => undefined) : Promise.resolve(route.answer === 'accept');
      },
    }),
  };
});

const json = (v: unknown) => JSON.stringify(v);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const KEY = 'audit-key-0123456789abcdef0123456789abcdef';
const dir = mkdtempSync(join(tmpdir(), 'rpa-audit-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const keyFile = (name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};
const KEY_FILE = keyFile('audit-key', `${KEY}\n`);

// ---------------------------------------------------------------------------------------------------------------------
// The direct route against a local HTTPS receiver

interface Stub {
  url: string;
  ca: string;
  requests: { headers: IncomingHttpHeaders; body: Buffer }[];
  held: ServerResponse[];
  close: () => Promise<void>;
}
type Answer = number | 'hang' | { status: number; location: string };
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => {
    s.closeAllConnections();
    s.close(resolve);
  })));
});

/** An HTTPS receiver on localhost with a fresh self-signed certificate; `answer(n)` decides the n-th request's answer. */
async function receiver(answer: (n: number, body: Buffer) => Answer): Promise<Stub> {
  const cert = selfSignedCert('localhost');
  const stub: Stub = { url: '', ca: cert.cert, requests: [], held: [], close: async () => undefined };
  const server = createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const n = stub.requests.push({ headers: req.headers, body }) - 1;
      const a = answer(n, body);
      if (a === 'hang') {
        stub.held.push(res);
        return;
      }
      if (typeof a === 'number') res.writeHead(a).end();
      else res.writeHead(a.status, { Location: a.location }).end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  stub.url = `https://localhost:${(server.address() as AddressInfo).port}/rpa/audit`;
  return stub;
}
const lines = (body: Buffer) => body.toString('utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l) as Record<string, unknown>);
const event = (n: number) => auditEvent('bot.import', { actor: 'workflow:wf-1', workflowId: 'wf-1', executionId: `exec-${n}`, outcome: 'ok', n });

/** The verification example of the events page, run as the page writes it. */
function pageVerify(): (key: string, body: Buffer, header: unknown) => boolean {
  const page = readFileSync(new URL('../../../docs/reference/audit-events.md', import.meta.url), 'utf8');
  const start = page.indexOf('\n## Checking the signature\n');
  const code = /```js\n([\s\S]*?)```/.exec(page.slice(start))?.[1];
  if (!code) throw new Error('the events page has no JavaScript example');
  const require = (m: string) => (m === 'node:crypto' ? { createHmac, timingSafeEqual } : undefined);
  const make = new Function('require', `${code}\nreturn verify;`) as (r: typeof require) => (key: string, body: Buffer, header: unknown) => boolean;
  return make(require);
}

describe('audit: the direct route', () => {
  it('delivers JSON lines signed with X-RPA-Signature, which the receiver checks as the events page shows', async () => {
    const stub = await receiver(() => 200);
    const sender = new DirectRoute({ ca: stub.ca });
    const target = auditTarget(stub.url, 'localhost', KEY);
    const sent = [event(1), event(2), event(3)];
    expect(await Promise.all(sent.map((e) => sender.send(target, e)))).toEqual([true, true, true]);
    expect(stub.requests).toHaveLength(1);
    const [{ headers, body }] = stub.requests;
    expect(headers['content-type']).toBe('application/x-ndjson');
    expect(headers['x-rpa-signature']).toBe(signBody(KEY, body));
    const verify = pageVerify();
    expect(verify(KEY, body, headers['x-rpa-signature'])).toBe(true);
    expect(verify('another-key-0123456789abcdef0123456789', body, headers['x-rpa-signature'])).toBe(false);
    expect(verify(KEY, Buffer.from(body.toString().replace('exec-1', 'exec-9')), headers['x-rpa-signature'])).toBe(false);
    const got = lines(body);
    expect(got.map((e) => e.executionId)).toEqual(['exec-1', 'exec-2', 'exec-3']);
    for (const e of got) {
      expect(e).toMatchObject({ v: 1, source: AUDIT_SOURCE, instance: AUDIT_INSTANCE, event: 'bot.import', actor: 'workflow:wf-1' });
      expect(e.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(new Date(e.time as string).toISOString()).toBe(e.time);
    }
    // One number per event of this process, without a gap.
    const seqs = got.map((e) => e.seq as number);
    expect(seqs).toEqual([seqs[0], seqs[0] + 1, seqs[0] + 2]);
    // The key is in no header and no line.
    expect(json(headers) + body.toString()).not.toContain(KEY);
    expect(json(target)).not.toContain(KEY);
    expect(String(target)).not.toContain(KEY);
    sender.close();
  });

  it('tries a failed delivery again, with the same events', async () => {
    const stub = await receiver((n) => (n < 2 ? 503 : 200));
    const sender = new DirectRoute({ ca: stub.ca, minBackoffMs: 10, maxBackoffMs: 20 });
    expect(await sender.send(auditTarget(stub.url, 'localhost', KEY), event(1))).toBe(true);
    expect(stub.requests).toHaveLength(3);
    expect(new Set(stub.requests.map((r) => r.body.toString())).size).toBe(1);
    expect(sender.stats).toMatchObject({ delivered: 1, failures: 2, dropped: 0 });
    sender.close();
  });

  it('tries an event that is waited for at once, not after the backoff an earlier failure left', async () => {
    const stub = await receiver((n) => (n === 0 ? 503 : 200));
    // A backoff far longer than the 5 s an approval or a run waits.
    const sender = new DirectRoute({ ca: stub.ca, minBackoffMs: 60_000, maxBackoffMs: 60_000 });
    const target = auditTarget(stub.url, 'localhost', KEY);
    const earlier = sender.send(target, event(1));
    await vi.waitFor(() => expect(sender.stats.failures).toBe(1));
    // The receiver answers again; a required event goes now, behind the earlier one, which goes with it.
    const started = Date.now();
    expect(await sender.send(target, event(2), { now: true })).toBe(true);
    expect(Date.now() - started).toBeLessThan(REQUIRED_WAIT_MS);
    expect(await earlier).toBe(true);
    expect(lines(stub.requests[1].body).map((e) => e.executionId)).toEqual(['exec-1', 'exec-2']);
    // With a request in flight, the attempt after it comes at once whatever it answers.
    const slow = await receiver((n) => (n === 0 ? 'hang' : 200));
    const inFlight = new DirectRoute({ ca: slow.ca, requestTimeoutMs: 300, minBackoffMs: 60_000, maxBackoffMs: 60_000 });
    const first = inFlight.send(auditTarget(slow.url, 'localhost', KEY), event(3));
    await vi.waitFor(() => expect(slow.requests).toHaveLength(1));
    expect(await inFlight.send(auditTarget(slow.url, 'localhost', KEY), event(4), { now: true })).toBe(true);
    expect(await first).toBe(true);
    for (const res of slow.held) res.end();
    sender.close();
    inFlight.close();
  });

  it(`gives an event up after ${DIRECT_DELIVERY.retryMs / 1000} s of failures, and the next delivered event says how many were dropped`, async () => {
    let up = false;
    const stub = await receiver(() => (up ? 200 : 503));
    let now = 1_000_000;
    const sender = new DirectRoute({ ca: stub.ca, minBackoffMs: 10, maxBackoffMs: 10, now: () => now });
    const target = auditTarget(stub.url, 'localhost', KEY);
    const lost = sender.send(target, event(1));
    await vi.waitFor(() => expect(stub.requests.length).toBeGreaterThan(1));
    now += DIRECT_DELIVERY.retryMs;
    expect(await lost).toBe(false);
    up = true;
    expect(await sender.send(target, event(2))).toBe(true);
    const last = lines(stub.requests[stub.requests.length - 1].body);
    expect(last).toHaveLength(1);
    expect(last[0]).toMatchObject({ executionId: 'exec-2', dropped: 1 });
    expect(sender.stats.dropped).toBe(1);
    sender.close();
  });

  it(`keeps at most ${DIRECT_DELIVERY.maxWaiting} events waiting: the oldest are dropped, and the first delivered carries the count`, async () => {
    const stub = await receiver(() => 200);
    const sender = new DirectRoute({ ca: stub.ca });
    const target = auditTarget(stub.url, 'localhost', KEY);
    const results = await Promise.all(Array.from({ length: DIRECT_DELIVERY.maxWaiting + 3 }, (_, n) => sender.send(target, event(n))));
    expect(results.slice(0, 3)).toEqual([false, false, false]);
    expect(results.slice(3).every((r) => r)).toBe(true);
    const delivered = stub.requests.flatMap((r) => lines(r.body));
    expect(delivered).toHaveLength(DIRECT_DELIVERY.maxWaiting);
    expect(delivered[0]).toMatchObject({ executionId: 'exec-3', dropped: 3 });
    expect(delivered.slice(1).some((e) => 'dropped' in e)).toBe(false);
    expect(Math.max(...stub.requests.map((r) => lines(r.body).length))).toBeLessThanOrEqual(DIRECT_DELIVERY.batchEvents);
    sender.close();
  });

  it('follows no redirect, and an answer that does not come in time is a failed attempt', async () => {
    const other = await receiver(() => 200);
    const moved = await receiver(() => ({ status: 307, location: other.url }));
    const sender = new DirectRoute({ ca: moved.ca, minBackoffMs: 10, maxBackoffMs: 10, retryMs: 300 });
    expect(await sender.send(auditTarget(moved.url, 'localhost', KEY), event(1))).toBe(false);
    expect(moved.requests.length).toBeGreaterThan(0);
    expect(other.requests).toHaveLength(0);
    sender.close();

    const slow = await receiver(() => 'hang');
    const waiting = new DirectRoute({ ca: slow.ca, requestTimeoutMs: 50, minBackoffMs: 10, maxBackoffMs: 10, retryMs: 400 });
    expect(await waiting.send(auditTarget(slow.url, 'localhost', KEY), event(2))).toBe(false);
    expect(waiting.stats.failures).toBeGreaterThan(0);
    for (const res of slow.held) res.end();
    waiting.close();
  });

  it('halves a batch the receiver refuses as too large (413), down to one event', async () => {
    const stub = await receiver((_, body) => (lines(body).length > 2 ? 413 : 200));
    const sender = new DirectRoute({ ca: stub.ca });
    const target = auditTarget(stub.url, 'localhost', KEY);
    expect(await Promise.all(Array.from({ length: 8 }, (_, n) => sender.send(target, event(n))))).toEqual(Array(8).fill(true));
    const accepted = stub.requests.filter((r) => lines(r.body).length <= 2).flatMap((r) => lines(r.body).map((e) => e.executionId));
    expect(accepted).toEqual(Array.from({ length: 8 }, (_, n) => `exec-${n}`));
    sender.close();
  });

  it('sends only over HTTPS', async () => {
    const sender = new DirectRoute({ retryMs: 100, minBackoffMs: 10, maxBackoffMs: 10 });
    expect(await sender.send(auditTarget('http://localhost:9/', 'localhost:9', KEY), event(1))).toBe(false);
    sender.close();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The instance policy's audit key

describe('audit: the instance policy', () => {
  const read = (policy: unknown) => readInstancePolicy({ env: { RPA_POLICY: typeof policy === 'string' ? policy : json(policy) } });
  const reasonOf = (s: PolicyState) => (s.state === 'invalid' ? s.reason : `not invalid: ${s.state}`);
  const withAudit = (audit: unknown) => ({ version: 1, audit });

  it('takes three keys: the address, the HMAC key file and what is required; the key is read, and shown nowhere', async () => {
    const state = await read(withAudit({ url: 'https://siem.example.com:8443/rpa/events', hmacKeyFile: KEY_FILE, required: 'approvals' }));
    expect(state.state).toBe('valid');
    expect(state.state === 'valid' && state.policy.audit).toEqual({ url: 'https://siem.example.com:8443/rpa/events', host: 'siem.example.com:8443', hmacKeyFile: KEY_FILE, required: 'approvals' });
    expect(auditKeyOf(state)).toBe(KEY);
    expect(json(state)).not.toContain(KEY);
    // Without `required`, nothing is required.
    const plain = await read(withAudit({ url: 'https://siem.example.com/', hmacKeyFile: KEY_FILE }));
    expect(plain.state === 'valid' && plain.policy.audit).toEqual({ url: 'https://siem.example.com/', host: 'siem.example.com', hmacKeyFile: KEY_FILE });
    // Without `audit`, no key.
    expect(auditKeyOf(await read({ version: 1 }))).toBeUndefined();
  });

  it.each([
    ['an http address', { url: 'http://siem.example.com/', hmacKeyFile: KEY_FILE }, 'audit.url must start with https://'],
    ['a query', { url: 'https://siem.example.com/?token=Q-SECRET-1', hmacKeyFile: KEY_FILE }, 'audit.url must not hold a query (?) or a fragment (#)'],
    ['a password', { url: 'https://u:Q-SECRET-1@siem.example.com/', hmacKeyFile: KEY_FILE }, 'audit.url must not hold a user name or password'],
    ['no address', { hmacKeyFile: KEY_FILE }, 'audit has no "url"'],
    ['no key file', { url: 'https://siem.example.com/' }, 'audit has no "hmacKeyFile"'],
    ['a relative key file', { url: 'https://siem.example.com/', hmacKeyFile: 'audit-key' }, 'audit.hmacKeyFile must be an absolute path'],
    ['an unknown required', { url: 'https://siem.example.com/', hmacKeyFile: KEY_FILE, required: 'everything' }, 'audit.required must be one of "approvals", "runs", "all"'],
    ['an unknown key', { url: 'https://siem.example.com/', hmacKeyFile: KEY_FILE, authorization: 'Q-SECRET-1' }, 'unknown key "authorization" in audit'],
    ['a missing key file', { url: 'https://siem.example.com/', hmacKeyFile: join(dir, 'none') }, 'audit.hmacKeyFile: there is no file at that path'],
    ['a short key', { url: 'https://siem.example.com/', hmacKeyFile: keyFile('short', 'Q-SECRET-1\n') }, 'audit.hmacKeyFile must hold at least 32 characters'],
    ['an empty key file', { url: 'https://siem.example.com/', hmacKeyFile: keyFile('empty', ' \n') }, 'audit.hmacKeyFile names an empty file'],
  ])('refuses %s with policy_invalid, and never shows a value', async (_, audit, reason) => {
    const state = await read(withAudit(audit));
    expect(reasonOf(state)).toContain(reason);
    expect(json(state)).not.toContain('Q-SECRET-1');
  });

  it('reads the audit example of the instance policy page as valid, with its key file in place', async () => {
    const page = readFileSync(new URL('../../../docs/reference/instance-policy.md', import.meta.url), 'utf8');
    const example = /```jsonc\n([\s\S]*?)^```/m.exec(page.slice(page.indexOf('\n## Audit events\n')))?.[1];
    expect(example).toBeDefined();
    const policy = JSON.parse(example!) as { audit: { hmacKeyFile: string } };
    policy.audit.hmacKeyFile = KEY_FILE;
    expect((await read(policy)).state).toBe('valid');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Events through the node

const node = new Playwright();
const exec = (ctx: NodeContext) => node.execute.call(ctx as unknown as IExecuteFunctions);
const failure = (ctx: NodeContext) => exec(ctx).then(() => undefined, (e: unknown) => e as Error);
const details = (item: INodeExecutionData) => item.json.details as IDataObject;
const RECEIVER = 'https://siem.example.com/rpa';
const policyWith = (required?: string, more: object = {}) => json({ version: 1, ...more, audit: { url: RECEIVER, hmacKeyFile: KEY_FILE, ...(required ? { required } : {}) } });

function engineFor(run: (input: TaskInput, call: number) => TaskResult | Promise<TaskResult> = () => scriptOk()) {
  const desktopRuns = vi.fn(async () => scriptOk({ name: 'erp-orders', version: 1 }) as never);
  const engine = Object.assign(fakeEngine(run), { tryDraft: vi.fn(), adoptDraft: vi.fn(), runDesktopTask: desktopRuns });
  loaded.engine = engine;
  return { engine, desktopRuns };
}

beforeEach(() => {
  vi.unstubAllEnvs();
  route.events.length = 0;
  route.now.length = 0;
  route.answer = 'accept';
  engineFor();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ctxOf = (params: Record<string, unknown>, o: Partial<HarnessOptions> = {}) => harness({ params, continueOnFail: true, ...o });
const names = () => route.events.map((e) => `${e.event as string}${e.phase ? `:${e.phase as string}` : ''}:${e.outcome as string}`);

// Sign Steps
const SIGNING_KEY = 'sign-steps-signing-key-0123456789abcdef';
const STEPS: Script = {
  name: 'items', version: 2, startUrl: 'https://example.com/list',
  steps: [{ intent: 'Open the list', goto: 'https://example.com/list' }, { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'SKU-\\d{4}' } }],
};
function repairedItem(): IDataObject {
  const engine = fakeEngine(() => scriptOk());
  const proposal: Proposal = {
    name: 'items', baseVersion: 1, version: 2, steps: STEPS, hash: scriptHash(STEPS), evidence: { count: 3, total: 3, diff: { missing: [], extra: [] } },
    changes: [{ was: 'Read the list (extract rows from css "main")', now: engine.describeStep(STEPS.steps[1]) }], safetyFlags: [], screenshots: {},
  };
  return repairedStepsJson(engine, proposal);
}
const SIGN = { operation: 'signSteps', approved: true, approverId: APPROVER, approverAllowlist: `${APPROVER}, lead@example.com` };
const signCtx = (params: Record<string, unknown> = {}, o: Partial<HarnessOptions> = {}) =>
  ctxOf({ ...SIGN, ...params }, { items: [{ json: repairedItem() }], credentials: { playwrightScriptSigningApi: { secretKey: SIGNING_KEY } }, ...o });

describe('audit: Sign Steps', () => {
  it('sends nothing without audit in the instance policy, or without a policy', async () => {
    await exec(signCtx());
    vi.stubEnv('RPA_POLICY', json({ version: 1 }));
    await exec(signCtx());
    expect(route.events).toEqual([]);
  });

  it('an approval: one bot.approve with the approver, the bot, the execution and the policy hash', async () => {
    const text = policyWith();
    vi.stubEnv('RPA_POLICY', text);
    const [[item]] = await exec(signCtx());
    expect(item.json.status).toBe('active');
    expect(route.events).toHaveLength(1);
    expect(route.events[0]).toMatchObject({
      v: 1, source: AUDIT_SOURCE, instance: AUDIT_INSTANCE, event: 'bot.approve', actor: `approver:${APPROVER}`, outcome: 'ok',
      workflowId: 'wf-1', executionId: 'exec-1', mode: 'webhook', node: 'RPA', policyHash: sha256(text),
      bot: { name: 'items', version: 2, hash: scriptHash(STEPS) },
    });
    expect(route.events[0].bot).not.toHaveProperty('keyFingerprint');
  });

  it('a key-pair approval names the fingerprint of the key that signed it', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const signing = { keyType: 'ed25519', keyId: 'k1', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
    const [[item]] = await exec(signCtx({}, { credentials: { playwrightScriptSigningApi: signing } }));
    expect(item.json.status).toBe('active');
    expect((route.events[0].bot as IDataObject).keyFingerprint).toBe(keyFingerprintOf(publicKey.export({ type: 'spki', format: 'pem' }) as string));
  });

  it('a rejection is bot.reject; a refusal is the decision with outcome refused, and no record', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    await exec(signCtx({ approved: false }));
    const [[refused]] = await exec(ctxOf(SIGN, { items: [{ json: { name: 'items', version: 2 } }], credentials: { playwrightScriptSigningApi: { secretKey: SIGNING_KEY } } }));
    expect(refused.json.error).toMatch(/^Sign Steps refused: /);
    expect(names()).toEqual(['bot.reject:ok', 'bot.approve:refused']);
    expect(route.events[1]).toMatchObject({ code: 'sign_refused', actor: 'workflow:wf-1', bot: { name: 'items', version: 2 } });
  });

  it('with audit.required approvals, an approval the receiver did not accept is not stored, and the sentence says what to check', async () => {
    vi.stubEnv('RPA_POLICY', policyWith('approvals'));
    route.answer = 'refuse';
    const [[item]] = await exec(signCtx());
    expect(item.json).not.toHaveProperty('signature');
    expect(item.json.error).toBe(
      'Sign Steps refused: the audit receiver at siem.example.com did not accept the event of this approval within 5 seconds, and the instance policy requires it (audit.required), so the approval was not stored. Check that siem.example.com answers 2xx from this n8n process and checks X-RPA-Signature with the key in audit.hmacKeyFile.',
    );
    // The receiver may still get the first event later: the second says it was not stored.
    expect(names()).toEqual(['bot.approve:ok', 'bot.approve:refused']);
    expect(route.events[1]).toMatchObject({ code: 'audit_not_accepted', about: route.events[0].id });
    // The waited-for event is sent to be tried at once; the follow-up only queued.
    expect(route.now).toEqual([true, false]);
    // Without continue-on-fail the execution stops with the same sentence.
    const error = await failure(signCtx({}, { continueOnFail: false }));
    expect(error?.message).toMatch(/did not accept the event of this approval within 5 seconds/);
    // Accepted: stored as always. "all" covers approvals too.
    route.answer = 'accept';
    vi.stubEnv('RPA_POLICY', policyWith('all'));
    expect((await exec(signCtx()))[0][0].json.status).toBe('active');
    // "runs" does not cover approvals.
    route.answer = 'refuse';
    vi.stubEnv('RPA_POLICY', policyWith('runs'));
    expect((await exec(signCtx()))[0][0].json.status).toBe('active');
  });

  it(`waits ${REQUIRED_WAIT_MS / 1000} s for a receiver that does not answer, then refuses`, async () => {
    vi.stubEnv('RPA_POLICY', policyWith('approvals'));
    route.answer = 'hang';
    const started = Date.now();
    const [[item]] = await exec(signCtx());
    expect(Date.now() - started).toBeGreaterThanOrEqual(REQUIRED_WAIT_MS - 50);
    expect(item.json.error).toMatch(/did not accept the event of this approval within 5 seconds/);
  }, 15_000);
});

// Run Steps
const LISTED = { mode: 'playwright', wsUrl: 'ws://browser:3000/' };
const RUN_STEPS = { operation: 'runSteps', steps: { name: 'items', version: 1, startUrl: 'https://example.com/list', steps: [{ intent: 'Open', goto: 'https://example.com/list' }] }, startUrl: 'https://example.com/list', requireSignedSteps: false, aiRepair: false, goal: '', options: { saveTrace: 'never' } };
const DESKTOP = { surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click', click: { uia: { path: [{ controlType: 'Button', automationId: 'ok' }] } } }] };
const RUNNER = { url: 'wss://runner.example.com:8765', token: 'runner-token-0123456789abcdef', fingerprint: 'ab'.repeat(32) };

describe('audit: Run Steps', () => {
  it('a browser run: bot.run start, then bot.run end with the outcome', async () => {
    const text = policyWith();
    vi.stubEnv('RPA_POLICY', text);
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    engineFor(() => taskFail('script_untrusted', 'not signed'));
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    engineFor(() => taskFail('site_down', 'down', { submitted: true }));
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(names()).toEqual(['bot.run:start:ok', 'bot.run:end:ok', 'bot.run:start:ok', 'bot.run:end:refused', 'bot.run:start:ok', 'bot.run:end:failed']);
    const hash = scriptHash(RUN_STEPS.steps);
    expect(route.events[0]).toMatchObject({ actor: 'workflow:wf-1', surface: 'browser', policyHash: sha256(text), bot: { name: 'items', version: 1, hash } });
    expect(route.events[3]).toMatchObject({ code: 'script_untrusted' });
    expect(route.events[5]).toMatchObject({ code: 'site_down', submitted: true });
  });

  it('a desktop run: bot.run start and end, surface desktop', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const { desktopRuns } = engineFor();
    await exec(ctxOf({ ...RUN_STEPS, steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: RUNNER } }));
    expect(desktopRuns).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(['bot.run:start:ok', 'bot.run:end:ok']);
    expect(route.events[0]).toMatchObject({ surface: 'desktop', bot: { name: 'erp-orders', version: 1 } });
  });

  it('an item refused before its run starts is bot.refuse; an instance policy refusal is policy.refuse alone', async () => {
    vi.stubEnv('RPA_POLICY', policyWith(undefined, { services: { browser: [{ url: 'ws://browser:3000' }] } }));
    const { engine } = engineFor();
    await exec(ctxOf(RUN_STEPS));
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: { mode: 'playwright', wsUrl: 'wss://other.example.com/' } } }));
    await exec(ctxOf(quickParams('screenshot'), { credentials: { playwrightBrowserApi: { mode: 'playwright', wsUrl: 'wss://other.example.com/' } } }));
    expect(engine.calls).toHaveLength(0);
    expect(names()).toEqual(['bot.refuse:refused', 'policy.refuse:refused', 'policy.refuse:refused']);
    expect(route.events[0]).toMatchObject({ code: 'config_error', bot: { name: 'items' } });
    expect(route.events[1]).toMatchObject({ code: 'policy_violation', rule: 'services.browser', operation: 'runSteps' });
    expect(route.events[2]).toMatchObject({ operation: 'screenshot' });
    // Without continue-on-fail the event is sent before the execution stops.
    route.events.length = 0;
    await failure(ctxOf(RUN_STEPS, { continueOnFail: false, credentials: { playwrightBrowserApi: { mode: 'playwright', wsUrl: 'wss://other.example.com/' } } }));
    expect(names()).toEqual(['policy.refuse:refused']);
  });

  it('ai "off": a first run, which is all AI, is refused as policy.refuse (rule ai); steps that run only lose their repair, and send no refusal', async () => {
    vi.stubEnv('RPA_POLICY', policyWith(undefined, { ai: 'off' }));
    const { engine } = engineFor();
    const firstRun = { ...RUN_STEPS, steps: '', aiRepair: true, goal: 'Read the items', options: { saveTrace: 'never', name: 'items' } };
    const [[item]] = await exec(ctxOf(firstRun, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(String(item.json.message)).toMatch(/^instance policy: ai is "off", so AI repair cannot make the first version of these steps/);
    expect(engine.calls).toHaveLength(0);
    expect(names()).toEqual(['policy.refuse:refused']);
    expect(route.events[0]).toMatchObject({ code: 'policy_violation', rule: 'ai', operation: 'runSteps' });
    route.events.length = 0;
    await exec(ctxOf({ ...RUN_STEPS, aiRepair: true, goal: 'Read the items' }, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(names()).toEqual(['bot.run:start:ok', 'bot.run:end:ok']);
  });

  it('with audit.required runs, a run whose start the receiver did not accept does not start', async () => {
    vi.stubEnv('RPA_POLICY', policyWith('runs'));
    route.answer = 'refuse';
    const { engine, desktopRuns } = engineFor();
    const [[item]] = await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(0);
    expect(item.json.error).toBe(
      'The audit receiver at siem.example.com did not accept the event of this run within 5 seconds, and the instance policy requires it (audit.required), so the run did not start. Check that siem.example.com answers 2xx from this n8n process and checks X-RPA-Signature with the key in audit.hmacKeyFile.',
    );
    await exec(ctxOf({ ...RUN_STEPS, steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: RUNNER } }));
    expect(desktopRuns).not.toHaveBeenCalled();
    expect(names()).toEqual(['bot.run:start:ok', 'bot.refuse:refused', 'bot.run:start:ok', 'bot.refuse:refused']);
    expect(route.events[1]).toMatchObject({ code: 'audit_not_accepted', about: route.events[0].id });
    // "approvals" does not cover runs; "all" does, and an accepted start runs.
    vi.stubEnv('RPA_POLICY', policyWith('approvals'));
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(1);
    route.answer = 'accept';
    vi.stubEnv('RPA_POLICY', policyWith('all'));
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(2);
  });
});

describe('audit: Import Steps', () => {
  it('one bot.import per input item', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const desktopDoc = json(DESKTOP);
    await exec(ctxOf({ operation: 'importSteps', source: 'steps', inputFrom: 'text', sourceText: desktopDoc, stepsName: 'erp-orders', startUrl: '', aiRepair: false, goal: '', idPattern: '', options: { saveTrace: 'never' } }, { items: [{ json: {} }, { json: {} }] }));
    expect(names()).toEqual(['bot.import:ok', 'bot.import:ok']);
    expect(route.events[0]).toMatchObject({ actor: 'workflow:wf-1', bot: { name: 'erp-orders' }, forApproval: 1 });
  });
});

describe('audit: no secret in any event', () => {
  it('holds no credential value, key, variable value or step value', async () => {
    const SECRETS = {
      password: 'pw-Planted-7f3a', username: 'user-Planted-2b9c', secretVar: 'var-Planted-5d1e', plainVar: 'plain-Planted-8a4f',
      browserToken: 'tok-Planted-3c7b', runnerToken: 'runner-Planted-9e2d0123456789', signing: SIGNING_KEY,
    };
    vi.stubEnv('RPA_POLICY', policyWith('all'));
    const credentials = {
      playwrightBrowserApi: { ...LISTED, token: SECRETS.browserToken },
      playwrightSiteLoginApi: { loginUrl: 'https://example.com/login', username: SECRETS.username, password: SECRETS.password },
      rpaSecretVariablesApi: { variables: { values: [{ name: 'pin', value: SECRETS.secretVar }] } },
    };
    await exec(ctxOf({ ...RUN_STEPS, options: { saveTrace: 'never', variables: { values: [{ name: 'customer', value: SECRETS.plainVar }] } } }, { credentials }));
    await exec(ctxOf({ ...RUN_STEPS, steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: { ...RUNNER, token: SECRETS.runnerToken } } }));
    await exec(signCtx());
    await exec(signCtx({ approved: false }));
    expect(route.events.length).toBeGreaterThanOrEqual(6);
    const all = json(route.events);
    for (const secret of [...Object.values(SECRETS), KEY]) expect(all).not.toContain(secret);
  });

  it('masks a secret the caller names, and cuts a query from any address in a field', () => {
    const e = auditEvent('bot.import', { actor: 'workflow:wf-1', bot: { name: 'orders pw-Planted-7f3a' }, note: 'see https://u:p@example.com/x?token=abc#frag' }, { secrets: ['pw-Planted-7f3a'] });
    expect(json(e)).not.toContain('pw-Planted-7f3a');
    expect(json(e)).not.toContain('token=abc');
    expect(json(e)).not.toContain('u:p@');
    expect(json(e)).toContain('https://example.com/x');
  });
});

describe('audit: the events page', () => {
  it('lists every event of the RPA node, once', () => {
    const page = readFileSync(new URL('../../../docs/reference/audit-events.md', import.meta.url), 'utf8');
    const start = page.indexOf('\n## Events of the RPA node\n');
    expect(start).toBeGreaterThan(0);
    const end = page.indexOf('\n## ', start + 1);
    const section = page.slice(start, end < 0 ? undefined : end);
    // The table of events: from its header to the first line that is not a row.
    const table = section.slice(section.indexOf('\n| Event | When |')).split('\n\n')[0];
    const rows = [...table.matchAll(/^\| `([a-z][a-z.-]*)` \|/gm)].map((m) => m[1]);
    expect([...rows].sort()).toEqual(Object.keys(NODE_AUDIT_EVENTS).sort());
    expect(new Set(rows).size).toBe(rows.length);
  });
});

// Keeps the type import used when the file is read alone.
export type { AuditTarget };
