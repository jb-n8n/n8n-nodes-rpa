// Audit events of the RPA node: the direct route against a local HTTPS stub (the signature, retries, the cap and the
// dropped count), the instance policy's audit key, and one event per action through the node's own execute().
import { createHash, createHmac, generateKeyPairSync, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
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
  AUDIT_INSTANCE, AUDIT_SOURCE, auditEvent, auditPolicyRefusal, NODE_AUDIT_EVENTS, REQUIRED_WAIT_MS,
} from '../nodes/Playwright/audit/event.js';
import { auditTarget, CONTROL_AUDIT_PATH, DIRECT_DELIVERY, DirectRoute, signBody, type AuditTarget } from '../nodes/Playwright/audit/direct.js';
import type { NodeContext } from '../nodes/Playwright/context.js';
import { NOT_LEADER_SLOW_AFTER_MS } from '../nodes/Playwright/control.js';
import { repairedStepsJson } from '../nodes/Playwright/output.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { auditKeyOf, QUEUE_LIST_MISSING, readInstancePolicy, type PolicyState } from '../nodes/Playwright/policy.js';
import { CLI_AUDIT_EVENTS, keysCommand } from '../setup/keys.mjs';
import { privateKeyParts } from '../setup/keypair.mjs';
import { fakeEngine, scriptOk, taskFail } from './fake-engine.js';
import { APPROVER } from './fixtures.js';
import { harness, type HarnessOptions } from './harness.js';
import { quickParams } from './quick-fixtures.js';
import { STEP_PRIVATE_KEY, STEP_PUBLIC_KEY, STEP_SIGNING_DATA } from './step-keys.js';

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
  requests: { headers: IncomingHttpHeaders; body: Buffer; path?: string }[];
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
      const n = stub.requests.push({ headers: req.headers, body, path: req.url }) - 1;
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

describe('audit: through RPA Control', () => {
  const AUDIT_KEY = `rpa_ck_${randomBytes(32).toString('base64url')}`;
  const origin = (stub: Stub) => new URL(stub.url).origin;
  const control = (stub: Stub, pins: readonly string[] = []) => auditTarget(origin(stub), new URL(stub.url).host, AUDIT_KEY, { via: 'control', pins });

  it("posts to RPA Control's /v1/audit with the audit key as a bearer token, and no signature", async () => {
    const protocol = JSON.parse(readFileSync(new URL('../../../images/control/protocol/fixtures/constants.json', import.meta.url), 'utf8')) as { paths: { audit: string } };
    expect(CONTROL_AUDIT_PATH).toBe(protocol.paths.audit);
    const stub = await receiver(() => 200);
    const sender = new DirectRoute({ ca: stub.ca });
    const target = control(stub);
    expect(await Promise.all([event(1), event(2)].map((e) => sender.send(target, e)))).toEqual([true, true]);
    expect(stub.requests).toHaveLength(1);
    const [{ headers, body, path }] = stub.requests;
    expect(path).toBe('/v1/audit');
    expect(headers.authorization).toBe(`Bearer ${AUDIT_KEY}`);
    expect(headers['x-rpa-signature']).toBeUndefined();
    expect(headers['content-type']).toBe('application/x-ndjson');
    expect(lines(body).map((e) => e.executionId)).toEqual(['exec-1', 'exec-2']);
    expect(json(target) + String(target)).not.toContain(AUDIT_KEY);
    sender.close();
  });

  it(`keeps events past ${DIRECT_DELIVERY.retryMs / 1000} s while RPA Control is away or refuses more (429), and delivers them in order`, async () => {
    let answer = 503;
    const stub = await receiver(() => answer);
    let now = 1_000_000;
    const sender = new DirectRoute({ ca: stub.ca, minBackoffMs: 10, maxBackoffMs: 10, now: () => now });
    const target = control(stub);
    const first = sender.send(target, event(1));
    await vi.waitFor(() => expect(stub.requests.length).toBeGreaterThan(1), { timeout: 5_000 });
    // The clock moves on only once a request was answered 429. That ends the row of 503 answers, and the sender sends
    // one request at a time, so every 503 was handled before: none can read the later clock as ten minutes without a
    // leader and pick the 30 s wait. From here the waits are the 10 ms backoff.
    const before = stub.requests.length;
    answer = 429;
    await vi.waitFor(() => expect(stub.requests.length).toBeGreaterThan(before), { timeout: 5_000 });
    now += DIRECT_DELIVERY.retryMs * 10;
    const second = sender.send(target, event(2));
    await vi.waitFor(() => expect(stub.requests.filter((r) => lines(r.body).length === 2).length).toBeGreaterThan(0), { timeout: 5_000 });
    answer = 200;
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(lines(stub.requests[stub.requests.length - 1].body).map((e) => e.executionId)).toEqual(['exec-1', 'exec-2']);
    expect(sender.stats.dropped).toBe(0);
    sender.close();
  });

  it('a 503 (its replica that does not lead) is asked again after about 250 ms on a new connection, not after the backoff', async () => {
    const stub = await receiver((n) => (n < 3 ? 503 : 200));
    // A backoff of a minute: a 503 that went by it would not be delivered within the test.
    const sender = new DirectRoute({ ca: stub.ca, minBackoffMs: 60_000, maxBackoffMs: 60_000, random: () => 0.5 });
    const t = Date.now();
    expect(await sender.send(control(stub), event(1))).toBe(true);
    expect(Date.now() - t).toBeLessThan(5_000);
    expect(stub.requests).toHaveLength(4);
    expect(sender.stats).toMatchObject({ delivered: 1, failures: 3, dropped: 0 });
    sender.close();
  });

  it('after a minute of nothing but 503 it waits 30 s between tries; the first answer from the leader brings the quick tries back', async () => {
    let answer = 503;
    const stub = await receiver(() => answer);
    // The sender's own clock: a minute passes at once. The waits it picks are read from its timers, never waited out.
    let now = 1_000_000;
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const waits = () => timers.mock.calls.map((call) => call[1]);
    const sender = new DirectRoute({ ca: stub.ca, minBackoffMs: 60_000, maxBackoffMs: 60_000, random: () => 0.5, now: () => now });
    const target = control(stub);
    try {
      const first = sender.send(target, event(1));
      // The first minute: asked again after 250 ms plus half of its random part (random 0.5).
      await vi.waitFor(() => expect(stub.requests.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
      expect(waits()).toContain(312);
      expect(waits()).not.toContain(37_500);
      // A minute later on that clock, and still no leader: 30 s plus half of its random part.
      now += NOT_LEADER_SLOW_AFTER_MS;
      await vi.waitFor(() => expect(waits()).toContain(37_500), { timeout: 5_000 });
      // The leader answers the next try (made now instead of after the wait): delivered.
      answer = 200;
      await sender.deliverNow();
      expect(await first).toBe(true);
      // The replica that does not lead once more: asked again after 312 ms, not 30 s.
      answer = 503;
      timers.mockClear();
      const second = sender.send(target, event(2));
      await vi.waitFor(() => expect(waits()).toContain(312), { timeout: 5_000 });
      expect(waits()).not.toContain(37_500);
      answer = 200;
      expect(await second).toBe(true);
    } finally {
      timers.mockRestore();
      sender.close();
    }
  });

  it('a request RPA Control refuses as malformed or too large is split, and the one event it refuses alone is dropped and counted', async () => {
    for (const status of [400, 413]) {
      const stub = await receiver((_, body) => (lines(body).some((e) => e.executionId === 'exec-2') ? status : 200));
      const sender = new DirectRoute({ ca: stub.ca, minBackoffMs: 60_000, maxBackoffMs: 60_000 });
      const target = control(stub);
      const results = await Promise.all(Array.from({ length: 5 }, (_, n) => sender.send(target, event(n))));
      expect(results).toEqual([true, true, false, true, true]);
      const stored = stub.requests.filter((r) => !lines(r.body).some((e) => e.executionId === 'exec-2')).flatMap((r) => lines(r.body));
      expect(stored.map((e) => e.executionId)).toEqual(['exec-0', 'exec-1', 'exec-3', 'exec-4']);
      expect(stored.find((e) => e.executionId === 'exec-3')).toMatchObject({ dropped: 1 });
      // Back to full batches after the refused event.
      expect(await Promise.all([event(5), event(6)].map((e) => sender.send(target, e)))).toEqual([true, true]);
      expect(lines(stub.requests[stub.requests.length - 1].body)).toHaveLength(2);
      sender.close();
    }
  });

  it('with fingerprints from services.control, one must be in the chain RPA Control shows; otherwise nothing is sent', async () => {
    const stub = await receiver(() => 200);
    const pin = new X509Certificate(stub.ca).fingerprint256.replace(/:/g, '').toLowerCase();
    const pinned = new DirectRoute({ ca: stub.ca });
    expect(await pinned.send(control(stub, [pin]), event(1))).toBe(true);
    pinned.close();
    const wrong = new DirectRoute({ ca: stub.ca, minBackoffMs: 10, maxBackoffMs: 10 });
    const lost = wrong.send(control(stub, ['0'.repeat(64)]), event(2));
    await vi.waitFor(() => expect(wrong.stats.failures).toBeGreaterThan(1));
    expect(stub.requests).toHaveLength(1);
    wrong.close();
    expect(await lost).toBe(false);
  });

  it('a stop while a request is in flight drops its events when the request ends: no send is left waiting', async () => {
    const slow = await receiver(() => 'hang');
    // The request is held well past the stop: the stop always meets it in flight.
    const sender = new DirectRoute({ ca: slow.ca, requestTimeoutMs: 400, minBackoffMs: 10, maxBackoffMs: 10 });
    const lost = sender.send(control(slow), event(1));
    await vi.waitFor(() => expect(slow.held.length).toBeGreaterThan(0), { interval: 5 });
    sender.close();
    expect(await lost).toBe(false);
    expect(sender.stats.dropped).toBe(1);
    expect(sender.waiting).toBe(0);
    for (const res of slow.held) res.end();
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
    expect(state.state === 'valid' && state.policy.audit).toEqual({ url: 'https://siem.example.com:8443/rpa/events', host: 'siem.example.com:8443', via: 'receiver', hmacKeyFile: KEY_FILE, required: 'approvals' });
    expect(auditKeyOf(state)).toBe(KEY);
    expect(json(state)).not.toContain(KEY);
    // Without `required`, nothing is required.
    const plain = await read(withAudit({ url: 'https://siem.example.com/', hmacKeyFile: KEY_FILE }));
    expect(plain.state === 'valid' && plain.policy.audit).toEqual({ url: 'https://siem.example.com/', host: 'siem.example.com', via: 'receiver', hmacKeyFile: KEY_FILE });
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

  const CONTROL_KEY = `rpa_ck_${randomBytes(32).toString('base64url')}`;
  const CONTROL_KEY_FILE = keyFile('control-audit-key', `${CONTROL_KEY}@rpa.example.com\n`);

  it('takes an audit key instead (clientKeyFile): RPA Control\'s address alone; the key is read without its address, and shown nowhere', async () => {
    const state = await read(withAudit({ url: 'https://rpa.example.com', clientKeyFile: CONTROL_KEY_FILE, required: 'runs' }));
    expect(state.state).toBe('valid');
    expect(state.state === 'valid' && state.policy.audit).toEqual({ url: 'https://rpa.example.com/', host: 'rpa.example.com', via: 'control', clientKeyFile: CONTROL_KEY_FILE, required: 'runs' });
    expect(auditKeyOf(state)).toBe(CONTROL_KEY);
    expect(json(state)).not.toContain(CONTROL_KEY);
    // A port that is not 443 is part of the address the key belongs to.
    const ported = await read(withAudit({ url: 'https://rpa.example.com:8443', clientKeyFile: keyFile('ported', `${CONTROL_KEY}@rpa.example.com:8443`) }));
    expect(auditKeyOf(ported)).toBe(CONTROL_KEY);
  });

  it('with services.control, the audit address must be one it lists, and its fingerprints are kept for the connection', async () => {
    const pin = 'ab'.repeat(32);
    const listed = await read({ version: 1, services: { control: [{ url: 'wss://rpa.example.com', fingerprints: [pin] }] }, audit: { url: 'https://rpa.example.com', clientKeyFile: CONTROL_KEY_FILE } });
    expect(listed.state === 'valid' && listed.policy.audit?.pins).toEqual([pin]);
    const other = await read({ version: 1, services: { control: [{ url: 'https://other.example.com' }] }, audit: { url: 'https://rpa.example.com', clientKeyFile: CONTROL_KEY_FILE } });
    expect(reasonOf(other)).toContain('audit.url is not one of the services.control addresses');
    // The direct route to a receiver is not RPA Control: services.control does not apply to it.
    expect((await read({ version: 1, services: { control: [] }, audit: { url: 'https://siem.example.com/', hmacKeyFile: KEY_FILE } })).state).toBe('valid');
  });

  it('with services.queue, the audit address may be one of its addresses (RPA Queue), and only the lists that are set count', async () => {
    const pin = 'cd'.repeat(32);
    const audit = { url: 'https://rpa.example.com', clientKeyFile: CONTROL_KEY_FILE };
    // services.queue alone: the address must be one it lists; its fingerprints are kept for the connection.
    const inQueue = await read({ version: 1, services: { queue: [{ url: 'https://rpa.example.com', fingerprints: [pin] }] }, audit });
    expect(inQueue.state === 'valid' && inQueue.policy.audit?.pins).toEqual([pin]);
    expect(reasonOf(await read({ version: 1, services: { queue: [{ url: 'https://other.example.com' }] }, audit }))).toContain(
      'audit.url is not one of the services.queue addresses: with audit.clientKeyFile the events go to that RPA Queue, and services.queue lists the ones this n8n instance may reach',
    );
    // Both set: one of either list.
    const both = (control: string, queue: string) => read({ version: 1, services: { control: [{ url: control }], queue: [{ url: queue }] }, audit });
    expect((await both('https://other.example.com', 'https://rpa.example.com')).state).toBe('valid');
    expect((await both('https://rpa.example.com', 'https://other.example.com')).state).toBe('valid');
    expect(reasonOf(await both('https://other.example.com', 'https://another.example.com'))).toContain(
      'audit.url is not one of the services.control or services.queue addresses: with audit.clientKeyFile the events go to that RPA Control or RPA Queue, and those two lists name the ones this n8n instance may reach',
    );
    // services.control alone: as before services.queue existed.
    expect(reasonOf(await read({ version: 1, services: { control: [{ url: 'https://other.example.com' }] }, audit }))).toContain(
      'audit.url is not one of the services.control addresses: with audit.clientKeyFile the events go to that RPA Control, and services.control lists the ones this n8n instance may reach',
    );
    // Neither list: any address, as before.
    expect((await read({ version: 1, services: { browser: [{ url: 'wss://browser.example.com' }] }, audit })).state).toBe('valid');
  });

  it.each([
    ['both key files', { url: 'https://rpa.example.com', hmacKeyFile: KEY_FILE, clientKeyFile: '/run/secrets/audit-key' }, 'audit has both "hmacKeyFile" and "clientKeyFile"'],
    ['a path after the address', { url: 'https://rpa.example.com/v1/audit', clientKeyFile: '/run/secrets/audit-key' }, 'audit.url must be the address of RPA Control alone'],
    ['a relative key file', { url: 'https://rpa.example.com', clientKeyFile: 'audit-key' }, 'audit.clientKeyFile must be an absolute path'],
    ['a key without its address', { url: 'https://rpa.example.com', clientKeyFile: keyFile('unbound', `${'rpa_ck_' + 'Q'.repeat(43)}\n`) }, 'audit.clientKeyFile must hold the audit key with the address'],
    ['a key for another address', { url: 'https://rpa.example.com', clientKeyFile: keyFile('elsewhere', `${'rpa_ck_' + 'Q'.repeat(43)}@other.example.com\n`) }, 'audit.clientKeyFile holds a key for other.example.com:443, not for rpa.example.com:443 (audit.url)'],
    ['the admin key', { url: 'https://rpa.example.com', clientKeyFile: keyFile('admin', `${'rpa_ak_' + 'Q'.repeat(43)}@rpa.example.com\n`) }, 'audit.clientKeyFile does not hold a client key'],
    ['an HMAC key', { url: 'https://rpa.example.com', clientKeyFile: KEY_FILE }, 'audit.clientKeyFile does not hold a client key'],
    ['a missing key file', { url: 'https://rpa.example.com', clientKeyFile: join(dir, 'none') }, 'audit.clientKeyFile: there is no file at that path'],
  ])('refuses %s through RPA Control with policy_invalid, and never shows a key', async (_, audit, reason) => {
    const state = await read(withAudit(audit));
    expect(reasonOf(state)).toContain(reason);
    expect(json(state)).not.toContain('Q'.repeat(43));
  });

  it('reads the audit example of the instance policy page as valid, with its key file in place', async () => {
    const page = readFileSync(new URL('../../../docs/reference/instance-policy.md', import.meta.url), 'utf8');
    const example = /```jsonc\n([\s\S]*?)^```/m.exec(page.slice(page.indexOf('\n## Audit events\n')))?.[1];
    expect(example).toBeDefined();
    const policy = JSON.parse(example!) as { audit: { hmacKeyFile: string } };
    policy.audit.hmacKeyFile = KEY_FILE;
    expect((await read(policy)).state).toBe('valid');
    // The example through RPA Control, with an audit key for its address in place.
    const through = /```jsonc\n([\s\S]*?)^```/m.exec(page.slice(page.indexOf('**Through RPA Control.**')))?.[1];
    expect(through).toBeDefined();
    const viaControl = JSON.parse(through!) as { audit: { url: string; clientKeyFile: string } };
    viaControl.audit.clientKeyFile = keyFile('page-audit-key', `rpa_ck_${'Q'.repeat(43)}@${new URL(viaControl.audit.url).host}`);
    const state = await read(viaControl);
    expect(state.state === 'valid' && state.policy.audit?.via).toBe('control');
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

// Sign Steps: with the test key pair (step-keys.ts).
const SIGNING = { playwrightScriptSigningApi: STEP_SIGNING_DATA };
/** The private key's base64 body, which no event may hold. */
const PRIVATE_BODY = STEP_PRIVATE_KEY.replace(/-----[A-Z ]+-----|\s/g, '');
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
  ctxOf({ ...SIGN, ...params }, { items: [{ json: repairedItem() }], credentials: SIGNING, ...o });

describe('audit: Sign Steps', () => {
  it('sends nothing without audit in the instance policy, or without a policy', async () => {
    await exec(signCtx());
    vi.stubEnv('RPA_POLICY', json({ version: 1 }));
    await exec(signCtx());
    expect(route.events).toEqual([]);
  });

  it('an approval: one bot.approve with the approver, the bot, the execution, the policy hash and the key that signed it', async () => {
    const text = policyWith();
    vi.stubEnv('RPA_POLICY', text);
    const [[item]] = await exec(signCtx());
    expect(item.json.status).toBe('active');
    expect(route.events).toHaveLength(1);
    expect(route.events[0]).toMatchObject({
      v: 1, source: AUDIT_SOURCE, instance: AUDIT_INSTANCE, event: 'bot.approve', actor: `approver:${APPROVER}`, outcome: 'ok',
      workflowId: 'wf-1', executionId: 'exec-1', mode: 'webhook', node: 'RPA', policyHash: sha256(text),
      bot: { name: 'items', version: 2, hash: scriptHash(STEPS), keyFingerprint: keyFingerprintOf(STEP_PUBLIC_KEY) },
    });
  });

  it('the fingerprint is of the key pair of the RPA Step Signing credential on the node', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const signing = { keyId: 'k1', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
    const [[item]] = await exec(signCtx({}, { credentials: { playwrightScriptSigningApi: signing } }));
    expect(item.json.status).toBe('active');
    expect((route.events[0].bot as IDataObject).keyFingerprint).toBe(keyFingerprintOf(publicKey.export({ type: 'spki', format: 'pem' }) as string));
  });

  it('a rejection is bot.reject; a refusal is the decision with outcome refused, and no record', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    await exec(signCtx({ approved: false }));
    const [[refused]] = await exec(ctxOf(SIGN, { items: [{ json: { name: 'items', version: 2 } }], credentials: SIGNING }));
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

  it('through RPA Control, an approval RPA Control did not store is not stored either, and the sentence says what to check there', async () => {
    const auditKey = keyFile('sign-audit-key', `rpa_ck_${randomBytes(32).toString('base64url')}@rpa.example.com\n`);
    vi.stubEnv('RPA_POLICY', json({ version: 1, audit: { url: 'https://rpa.example.com', clientKeyFile: auditKey, required: 'approvals' } }));
    route.answer = 'refuse';
    const [[item]] = await exec(signCtx());
    expect(item.json).not.toHaveProperty('signature');
    expect(item.json.error).toBe(
      'Sign Steps refused: RPA Control at rpa.example.com did not store the audit event of this approval within 5 seconds, and the instance policy requires it (audit.required), so the approval was not stored. Check that rpa.example.com answers from this n8n process, that the key in audit.clientKeyFile is an audit key that is not revoked, and with control audit that its events are being delivered (RPA Control refuses more while too many of the key\'s events wait).',
    );
    route.answer = 'accept';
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

  it('a browser run that found no free browser session within its wait: refused with code busy, as a desktop run with no free machine', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    engineFor(() => taskFail('busy', 'No browser session of the browser service at ws://browser:3000/ was free within the wait of 300 s (no_free_session).', { cause: 'no_free_session' }));
    const [[item]] = await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(details(item)).toMatchObject({ code: 'busy', cause: 'no_free_session', nothingWritten: true, submitted: false });
    expect(names()).toEqual(['bot.run:start:ok', 'bot.run:end:refused']);
    expect(route.events[1]).toMatchObject({ code: 'busy', surface: 'browser', submitted: false });
  });

  it('a desktop run: bot.run start and end, surface desktop', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const { desktopRuns } = engineFor();
    await exec(ctxOf({ ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: RUNNER } }));
    expect(desktopRuns).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(['bot.run:start:ok', 'bot.run:end:ok']);
    expect(route.events[0]).toMatchObject({ surface: 'desktop', bot: { name: 'erp-orders', version: 1 } });
  });

  it('One Session for All Items: every item\'s start before the session, its end after, each with the same random session id and its number', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const { engine } = engineFor();
    const sessions = vi.fn(async () => [
      scriptOk({ name: 'erp-orders', version: 1 }), taskFail('drift_detected', 'Step 1 (Click): no element matched'), taskFail('not_started', 'Item 2 failed.'),
    ] as never);
    Object.assign(engine, { runDesktopSession: sessions });
    const users = ['first-user-value', 'second-user-value', 'third-user-value'];
    const params = (i: number) => ({ ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '', oneSessionForAllItems: true, options: { saveTrace: 'never', variables: { values: [{ name: 'user', value: users[i] }] } } });
    await exec(ctxOf({}, { params, items: users.map(() => ({ json: {} })), credentials: { rpaDesktopRunnerApi: RUNNER } }));
    expect(sessions).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(['bot.run:start:ok', 'bot.run:start:ok', 'bot.run:start:ok', 'bot.run:end:ok', 'bot.run:end:failed', 'bot.run:end:failed']);
    const id = (route.events[0].session as { id: string }).id;
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(route.events.map((e) => e.session)).toEqual([1, 2, 3, 1, 2, 3].map((item) => ({ id, items: 3, item })));
    expect(route.events.slice(3).map((e) => e.code)).toEqual([undefined, 'drift_detected', 'not_started']);
    for (const u of users) expect(JSON.stringify(route.events)).not.toContain(u);
  });

  it('One Session for All Items: the failed item carries its failure evidence, and the items after it (not_started) carry none', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const { engine } = engineFor();
    const sessions = vi.fn(async () => [
      scriptOk({ name: 'erp-orders', version: 1 }),
      taskFail('drift_detected', 'Step 1 (Click): no element matched', { evidence: 'picture', screenshot: Buffer.from('Planted-png-78'), controls: 'Window: "W" (w.exe)\n  [e1] Button "Planted-78"' }),
      taskFail('not_started', 'Item 2 failed.'),
    ] as never);
    Object.assign(engine, { runDesktopSession: sessions });
    const params = (i: number) => ({ ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '', oneSessionForAllItems: true, options: { saveTrace: 'never', variables: { values: [{ name: 'user', value: `user-${i}` }] } } });
    const [data] = await exec(ctxOf({}, { params, items: [0, 1, 2].map(() => ({ json: {} })), credentials: { rpaDesktopRunnerApi: RUNNER } }));
    expect((sessions.mock.calls[0] as unknown[])[0]).toMatchObject({ evidence: 'take' });
    expect(data.map((d) => Object.keys(d.binary ?? {}).sort())).toEqual([[], ['controls', 'screenshot'], []]);
    expect(details(data[2])).not.toHaveProperty('evidence');
    expect(route.events.slice(3).map((e) => e.evidence)).toEqual([undefined, 'picture', undefined]);
    expect(JSON.stringify(route.events)).not.toContain('Planted');
  });

  it('a failed desktop run with failure evidence: bot.run end says which (picture or text), never the evidence itself', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const { desktopRuns } = engineFor();
    desktopRuns.mockImplementation(async () => taskFail('drift_detected', 'Step 1 (Click): no element matched', {
      evidence: 'picture', screenshot: Buffer.from('Planted-png-77'), controls: 'Window: "W" (w.exe)\n  [e1] DataItem "Planted-row-77"',
    }) as never);
    const [[item]] = await exec(ctxOf({ ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: RUNNER } }));
    expect((desktopRuns.mock.calls[0] as unknown[])[0]).toMatchObject({ evidence: 'take' });
    expect(Object.keys(item.binary ?? {}).sort()).toEqual(['controls', 'screenshot']);
    expect(names()).toEqual(['bot.run:start:ok', 'bot.run:end:failed']);
    expect(route.events[1]).toMatchObject({ code: 'drift_detected', evidence: 'picture' });
    expect(JSON.stringify(route.events)).not.toContain('Planted');
    // Without one (the policy off, or none kept), no field.
    route.events.length = 0;
    desktopRuns.mockImplementation(async () => taskFail('drift_detected', 'Step 1 (Click): no element matched', { evidence: 'limit' }) as never);
    await exec(ctxOf({ ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: RUNNER } }));
    expect(route.events[1]).not.toHaveProperty('evidence');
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

  it('a refusal of an RPA Queue address names services.queue as its rule, also when the policy sets only services.control', async () => {
    vi.stubEnv('RPA_POLICY', policyWith(undefined, { services: { control: [{ url: 'https://control.example.com' }] } }));
    const ctx = ctxOf({});
    await auditPolicyRefusal(ctx, 'rpaQueueTrigger', `instance policy: ${QUEUE_LIST_MISSING}`);
    await auditPolicyRefusal(ctx, 'rpaQueueTrigger',
      "instance policy: the RPA Queue credential's address https://other.example.com is not one of the services.queue addresses this n8n instance allows. Use an RPA Queue credential for an allowed address, or ask the n8n administrator.");
    await auditPolicyRefusal(ctx, 'rpaQueueTrigger',
      "instance policy: the RPA Control credential's address https://other.example.com is not one of the services.control addresses this n8n instance allows. Use an RPA Control credential for an allowed address, or ask the n8n administrator.");
    expect(names()).toEqual(['policy.refuse:refused', 'policy.refuse:refused', 'policy.refuse:refused']);
    expect(route.events.map((e) => e.rule)).toEqual(['services.queue', 'services.queue', 'services.control']);
    for (const e of route.events) expect(e).toMatchObject({ code: 'policy_violation', operation: 'rpaQueueTrigger' });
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

  it('signing.required: a run with Require Signed Steps off or Allow Unsigned Writes on is policy.refuse (rule signing.required) alone, browser and desktop', async () => {
    vi.stubEnv('RPA_POLICY', policyWith(undefined, { signing: { required: true, trustedKeys: ['cd'.repeat(32)] } }));
    const { engine, desktopRuns } = engineFor();
    await exec(ctxOf(RUN_STEPS, { credentials: { playwrightBrowserApi: LISTED } }));
    await exec(ctxOf({ ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: RUNNER } }));
    await exec(ctxOf({ ...RUN_STEPS, requireSignedSteps: true, options: { saveTrace: 'never', allowUnsignedWrites: true } }, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(0);
    expect(desktopRuns).not.toHaveBeenCalled();
    expect(names()).toEqual(['policy.refuse:refused', 'policy.refuse:refused', 'policy.refuse:refused']);
    for (const e of route.events) expect(e).toMatchObject({ code: 'policy_violation', rule: 'signing.required', operation: 'runSteps' });
    // Without continue-on-fail the event is sent before the execution stops.
    route.events.length = 0;
    await failure(ctxOf(RUN_STEPS, { continueOnFail: false, credentials: { playwrightBrowserApi: LISTED } }));
    expect(names()).toEqual(['policy.refuse:refused']);
    expect(route.events[0]).toMatchObject({ rule: 'signing.required' });
    // Require Signed Steps on: the run starts and ends as before.
    route.events.length = 0;
    await exec(ctxOf({ ...RUN_STEPS, requireSignedSteps: true }, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(names()).toEqual(['bot.run:start:ok', 'bot.run:end:ok']);
  });

  it('signing.required: a desktop run goes ahead with its repair held back; a drift is policy.refuse (rule signing.required) beside its own end', async () => {
    vi.stubEnv('RPA_POLICY', policyWith(undefined, { signing: { required: true, trustedKeys: ['cd'.repeat(32)] } }));
    const { desktopRuns } = engineFor();
    const held = (input: unknown) => (input as { repair?: { held?: string } }).repair?.held;
    desktopRuns.mockImplementation((async (input: unknown) => taskFail('drift_detected', `Step 1 (Click): the control is not there (${held(input) ?? 'no reason'})`)) as never);
    const params = { ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '', requireSignedSteps: true, aiRepair: true, goal: 'Read the orders' };
    const [[item]] = await exec(ctxOf(params, { credentials: { rpaDesktopRunnerApi: RUNNER }, model: {} }));
    expect(desktopRuns).toHaveBeenCalledTimes(1);
    expect(held((desktopRuns.mock.calls as unknown[][])[0][0])).toBe(
      'AI repair did not run because signing.required is true on this n8n instance, and on a desktop a repair would act in the app with steps nobody approved: fix the steps (Import Steps, or edit them) and have them approved',
    );
    expect(item.json.details).toMatchObject({ code: 'drift_detected' });
    expect(String(item.json.message)).toContain('(AI repair did not run because signing.required is true on this n8n instance');
    expect(names()).toEqual(['bot.run:start:ok', 'policy.refuse:refused', 'bot.run:end:failed']);
    expect(route.events[1]).toMatchObject({ code: 'policy_violation', rule: 'signing.required', operation: 'runSteps', bot: { name: 'erp-orders', version: 1 } });
    // A run that does not drift: no refusal. Without the key the repair is not held.
    route.events.length = 0;
    desktopRuns.mockImplementation((async () => scriptOk({ name: 'erp-orders', version: 1 })) as never);
    await exec(ctxOf(params, { credentials: { rpaDesktopRunnerApi: RUNNER }, model: {} }));
    expect(names()).toEqual(['bot.run:start:ok', 'bot.run:end:ok']);
    vi.stubEnv('RPA_POLICY', policyWith());
    await exec(ctxOf(params, { credentials: { rpaDesktopRunnerApi: RUNNER }, model: {} }));
    expect(held((desktopRuns.mock.calls as unknown[][])[2][0])).toBeUndefined();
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
    await exec(ctxOf({ ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: RUNNER } }));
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

// Re-Sign an Approval: an approval made on another n8n instance with the same key pair (RPA: Approve by email's
// Re-sign approvals page).
describe('audit: re-signing an approval from another instance', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const PUBLIC = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const PRIVATE = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const ED = { playwrightScriptSigningApi: { keyId: 'k1', privateKey: PRIVATE } };
  const VERIFY = { keys: { values: [{ keyId: 'k1', publicKey: PUBLIC }] } };
  /** An active row approved with the key pair on the instance n8n-old: the events of making it are cleared. */
  const oldRow = async (): Promise<IDataObject> => {
    const [[item]] = await exec(signCtx({}, { credentials: ED, instanceId: 'n8n-old' }));
    route.events.length = 0;
    route.now.length = 0;
    return { id: 9, ...item.json };
  };
  const rebindCtx = (row: IDataObject, params: Record<string, unknown> = {}) =>
    ctxOf({ ...SIGN, resignHmac: true, ...params }, { items: [{ json: row }], credentials: { ...ED, rpaStepVerifyApi: VERIFY }, credentialIds: { rpaStepVerifyApi: 'verify-1' } });

  it('one bot.rebind per re-signed version: who confirmed, the source approver and instance, this instance, the hash and the key', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const row = await oldRow();
    expect(row.signature, String(row.message)).toMatch(/^pw3\./);
    const [[out]] = await exec(rebindCtx(row));
    expect(out.json.reboundFrom, String(out.json.message)).toBe('n8n-old');
    expect(names()).toEqual(['bot.rebind:ok']);
    expect(route.events[0]).toMatchObject({
      actor: `approver:${APPROVER}`, resignedBy: APPROVER, approvedBy: APPROVER, rebound: { fromInstance: 'n8n-old', toInstance: 'instance-1', keyFingerprint: keyFingerprintOf(PUBLIC) },
      bot: { name: 'items', version: 2, hash: scriptHash(STEPS), keyFingerprint: keyFingerprintOf(PUBLIC) },
    });
    // Neither signature, nor the private key.
    const all = json(route.events);
    for (const secret of [String(out.json.signature), String(row.signature), ...PRIVATE.split('\n').filter((l) => l && !l.startsWith('-----'))]) expect(all).not.toContain(secret);
  });

  it('a re-signing that is refused is bot.rebind with outcome refused, never a rejection, whatever Approved says', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const row = await oldRow();
    await exec(rebindCtx(row, { approved: false }));
    await exec(rebindCtx({ ...row, status: 'superseded' }));
    // A signature that is not a key-pair approval (a shared-key row of release 0.2): refused, never re-signed.
    const [[shared]] = await exec(rebindCtx({ ...row, signature: 'ab'.repeat(32) }));
    expect(shared.json).not.toHaveProperty('signature');
    expect(names()).toEqual(['bot.rebind:refused', 'bot.rebind:refused', 'bot.rebind:refused']);
    for (const e of route.events) expect(e).toMatchObject({ code: 'sign_refused', actor: 'workflow:wf-1', bot: { name: 'items', version: 2 } });
  });

  it('with audit.required approvals, a re-signed signature the receiver did not accept is not output, so the page stores nothing', async () => {
    vi.stubEnv('RPA_POLICY', policyWith('approvals'));
    const row = await oldRow();
    route.answer = 'refuse';
    const [[out]] = await exec(rebindCtx(row));
    expect(out.json).not.toHaveProperty('signature');
    expect(out.json).not.toHaveProperty('reboundFrom');
    expect(out.json.error).toBe(
      'Sign Steps refused: the audit receiver at siem.example.com did not accept the event of this approval within 5 seconds, and the instance policy requires it (audit.required), so the approval was not stored. Check that siem.example.com answers 2xx from this n8n process and checks X-RPA-Signature with the key in audit.hmacKeyFile.',
    );
    expect(names()).toEqual(['bot.rebind:ok', 'bot.rebind:refused']);
    expect(route.events[1]).toMatchObject({ code: 'audit_not_accepted', about: route.events[0].id });
    expect(route.now).toEqual([true, false]);
    // "runs" does not cover re-signing; "all" does, and an accepted event gives the signature.
    vi.stubEnv('RPA_POLICY', policyWith('runs'));
    expect((await exec(rebindCtx(row)))[0][0].json.reboundFrom).toBe('n8n-old');
    route.answer = 'accept';
    vi.stubEnv('RPA_POLICY', policyWith('all'));
    expect((await exec(rebindCtx(row)))[0][0].json.reboundFrom).toBe('n8n-old');
  });

  it('an approval of another trusted key pair is refused: bot.rebind with outcome refused only, nothing signed', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const b = generateKeyPairSync('ed25519');
    const PUBLIC_B = b.publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const ED_B = { playwrightScriptSigningApi: { keyId: 'k2', privateKey: b.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string } };
    const [[made]] = await exec(signCtx({}, { credentials: ED_B, instanceId: 'n8n-old' }));
    route.events.length = 0;
    route.now.length = 0;
    const both = { keys: { values: [{ keyId: 'k1', publicKey: PUBLIC }, { keyId: 'k2', publicKey: PUBLIC_B }] } };
    const [[out]] = await exec(ctxOf({ ...SIGN, resignHmac: true }, { items: [{ json: { id: 9, ...made.json } }], credentials: { ...ED, rpaStepVerifyApi: both }, credentialIds: { rpaStepVerifyApi: 'verify-1' } }));
    expect(out.json).not.toHaveProperty('signature');
    expect(String(out.json.error)).toContain(`the row's approval was made with another key pair (fingerprint ${keyFingerprintOf(PUBLIC_B).slice(0, 16)}...) than this node's RPA Step Signing`);
    expect(names()).toEqual(['bot.rebind:refused']);
  });
});

// The quick operations: every operation that drives a browser besides Run Steps, Sign Steps and Import Steps.
const QUICK: Record<string, IDataObject> = {
  screenshot: {},
  getPage: {},
  pdf: {},
  extract: { table: { locator: { findBy: 'css', css: 'table#prices' } } },
  fillForm: { formFields: { field: [{ findBy: 'label', label: 'Name', value: 'Ada' }] }, submitButton: { locator: { findBy: 'role', role: 'button', roleName: 'Send' } } },
  download: { downloadTrigger: { locator: { findBy: 'text', text: 'Download' } } },
};

describe('audit: the quick operations', () => {
  it('names every operation of the node: each one that drives a browser is here, and only those', () => {
    const ops = (node.description.properties.find((p) => p.name === 'operation')?.options ?? []).map((o) => (o as { value: string }).value);
    const others = ['runSteps', 'signSteps', 'importSteps', 'listMachines', 'addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'getQueueItem', 'extendQueueItem', 'deferQueueItem', 'listReviewItems'];
    expect(ops.filter((o) => !others.includes(o)).sort()).toEqual(Object.keys(QUICK).sort());
  });

  it('one operation.run per item when it starts: the operation, the execution, the browser service and the site', async () => {
    const text = policyWith();
    vi.stubEnv('RPA_POLICY', text);
    for (const [op, fields] of Object.entries(QUICK)) {
      await exec(ctxOf(quickParams(op, fields), { credentials: { playwrightBrowserApi: LISTED }, items: [{ json: {} }, { json: {} }] }));
    }
    expect(names()).toEqual(Object.keys(QUICK).flatMap(() => ['operation.run:ok', 'operation.run:ok']));
    expect(route.events.map((e) => e.operation)).toEqual(Object.keys(QUICK).flatMap((op) => [op, op]));
    expect(route.events[0]).toMatchObject({
      actor: 'workflow:wf-1', workflowId: 'wf-1', executionId: 'exec-1', node: 'RPA', policyHash: sha256(text), service: 'browser:3000', site: 'https://example.com',
    });
    // A local browser is no service.
    route.events.length = 0;
    await exec(ctxOf(quickParams('getPage'), { credentials: { playwrightBrowserApi: { mode: 'local', headless: true } } }));
    expect(route.events[0]).toMatchObject({ event: 'operation.run', service: 'local' });
  });

  it('an item refused before it starts sends no operation.run; nothing is sent without audit in the policy', async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const { engine } = engineFor();
    await exec(ctxOf({ ...quickParams('getPage'), url: 'ftp://example.com/pricing' }, { credentials: { playwrightBrowserApi: LISTED } }));
    await exec(ctxOf({ ...quickParams('download'), downloadTrigger: null }, { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(0);
    expect(route.events).toEqual([]);
    vi.stubEnv('RPA_POLICY', json({ version: 1 }));
    await exec(ctxOf(quickParams('getPage'), { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(1);
    expect(route.events).toEqual([]);
  });

  it('signing.required: Fill and Submit Form is policy.refuse (rule signing.required) and no operation.run; the operations that read run as before', async () => {
    vi.stubEnv('RPA_POLICY', policyWith('runs', { signing: { required: true, trustedKeys: ['cd'.repeat(32)] } }));
    const { engine } = engineFor();
    const ctx = ctxOf(quickParams('fillForm', QUICK.fillForm), { credentials: { playwrightBrowserApi: LISTED }, items: [{ json: {} }, { json: {} }] });
    const read = vi.spyOn(ctx, 'getCredentials');
    const [items] = await exec(ctx);
    expect(items.map((item) => item.json.message)).toEqual([0, 1].map(() =>
      "instance policy: signing.required is true on this n8n instance, so it runs only approved steps, and Fill and Submit Form would submit a form with steps nobody approved. Put the form's steps into Run Steps and have them approved, or have an administrator change the instance policy.",
    ));
    expect(read).not.toHaveBeenCalled();
    expect(engine.calls).toHaveLength(0);
    expect(names()).toEqual(['policy.refuse:refused', 'policy.refuse:refused']);
    for (const e of route.events) expect(e).toMatchObject({ code: 'policy_violation', rule: 'signing.required', operation: 'fillForm' });
    // Without continue-on-fail the execution stops with it, after its event.
    route.events.length = 0;
    expect((await failure(ctxOf(quickParams('fillForm', QUICK.fillForm), { continueOnFail: false, credentials: { playwrightBrowserApi: LISTED } })))?.message).toMatch(/^instance policy: signing\.required is true/);
    expect(names()).toEqual(['policy.refuse:refused']);
    // Screenshot, Get Page, PDF, Extract and Download read: they run.
    route.events.length = 0;
    for (const op of ['screenshot', 'getPage', 'pdf', 'extract', 'download']) await exec(ctxOf(quickParams(op, QUICK[op]), { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(5);
    expect(names()).toEqual(Array.from({ length: 5 }, () => 'operation.run:ok'));
  });

  it("never holds a typed value, a selector's text, the page's path or query, or the browser's token", async () => {
    vi.stubEnv('RPA_POLICY', policyWith());
    const PLANTED = { value: 'typed-Planted-4e1a', label: 'label-Planted-7b2c', button: 'button-Planted-0d9f', path: 'path-Planted-3a6e', query: 'query-Planted-8c5d', token: 'tok-Planted-1f7b' };
    await exec(ctxOf({
      ...quickParams('fillForm', {
        formFields: { field: [{ findBy: 'label', label: PLANTED.label, value: PLANTED.value }] }, submitButton: { locator: { findBy: 'text', text: PLANTED.button } },
      }),
      url: `https://example.com/${PLANTED.path}?token=${PLANTED.query}#frag`,
    }, { credentials: { playwrightBrowserApi: { ...LISTED, token: PLANTED.token } } }));
    expect(names()).toEqual(['operation.run:ok']);
    expect(route.events[0]).toMatchObject({ operation: 'fillForm', site: 'https://example.com' });
    const all = json(route.events);
    for (const planted of Object.values(PLANTED)) expect(all).not.toContain(planted);
  });

  it('with audit.required runs (or all), an operation whose start the receiver did not accept does not start', async () => {
    vi.stubEnv('RPA_POLICY', policyWith('runs'));
    route.answer = 'refuse';
    const { engine } = engineFor();
    const [[item]] = await exec(ctxOf(quickParams('fillForm', QUICK.fillForm), { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(0);
    expect(item.json.error).toBe(
      'The audit receiver at siem.example.com did not accept the event of this run within 5 seconds, and the instance policy requires it (audit.required), so the run did not start. Check that siem.example.com answers 2xx from this n8n process and checks X-RPA-Signature with the key in audit.hmacKeyFile.',
    );
    expect(names()).toEqual(['operation.run:ok', 'operation.run:refused']);
    expect(route.events[1]).toMatchObject({ operation: 'fillForm', code: 'audit_not_accepted', about: route.events[0].id });
    expect(route.now).toEqual([true, false]);
    // Without continue-on-fail the execution stops with the same sentence, and nothing ran.
    const error = await failure(ctxOf(quickParams('screenshot'), { continueOnFail: false, credentials: { playwrightBrowserApi: LISTED } }));
    expect(error?.message).toMatch(/did not accept the event of this run within 5 seconds/);
    expect(engine.calls).toHaveLength(0);
    // "approvals" does not cover them; "all" does, and an accepted start runs.
    vi.stubEnv('RPA_POLICY', policyWith('approvals'));
    await exec(ctxOf(quickParams('getPage'), { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(1);
    route.answer = 'accept';
    vi.stubEnv('RPA_POLICY', policyWith('all'));
    await exec(ctxOf(quickParams('getPage'), { credentials: { playwrightBrowserApi: LISTED } }));
    expect(engine.calls).toHaveLength(2);
  });

  it('Check Only, List Machines and List Review Items send nothing: they read', async () => {
    vi.stubEnv('RPA_POLICY', policyWith('all'));
    await exec(signCtx({ checkOnly: true }));
    await exec(ctxOf({ operation: 'listMachines' }));
    await exec(ctxOf({ operation: 'listReviewItems' }));
    expect(route.events).toEqual([]);
  });
});

// The key commands, run on an operator's shell
describe('audit: the key commands', () => {
  const pem = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }) as string;
  const [A, B, C] = [pem(), pem(), pem()];
  let n = 0;
  const policyFile = (policy: object) => keyFile(`policy-${++n}.json`, `${json(policy)}\n`);
  /** A new file name in the test folder, with nothing there yet: keys rotate writes its private key only to a new file. */
  const newFile = () => join(dir, `rotated-${++n}.pem`);
  const trustedOf = (file: string) => (JSON.parse(readFileSync(file, 'utf8')) as { signing: { trustedKeys: string[] } }).signing.trustedKeys;
  const auditOf = (more: object = {}) => ({ url: RECEIVER, hmacKeyFile: KEY_FILE, ...more });
  const keysRun = async (argv: string[], env: Record<string, string> = {}) => {
    const outcome = await keysCommand(argv, env);
    return { text: outcome.text ?? '', env: outcome.env as { ok: boolean; data?: Record<string, unknown> } };
  };

  it('keys trust, retire and revoke: one event each, after the change, with the key, the policy file and its hash before and after', async () => {
    const file = policyFile({ version: 1, signing: { trustedKeys: [keyFingerprintOf(A), keyFingerprintOf(B)] }, audit: auditOf() });
    const before = readFileSync(file, 'utf8');
    const trust = await keysRun(['trust', keyFingerprintOf(C), '--policy-file', file]);
    const after = readFileSync(file, 'utf8');
    expect(trust.env.ok).toBe(true);
    expect(route.events).toHaveLength(1);
    expect(route.events[0]).toMatchObject({
      v: 1, source: 'rpa-cli', event: 'key.trust', outcome: 'ok', actor: expect.stringMatching(/^operator:.+@.+$/), seq: 0,
      key: { fingerprint: keyFingerprintOf(C) }, policyFile: file, previousPolicyHash: sha256(before), policyHash: sha256(after), trustedKeys: 3,
    });
    expect(trust.text).toContain(`Audited: the key.trust event ${route.events[0].id as string} was accepted by siem.example.com.`);
    expect(trust.env.data?.audit).toEqual({ event: 'key.trust', sent: true, accepted: true, id: route.events[0].id, host: 'siem.example.com' });
    await keysRun(['retire', keyFingerprintOf(A), '--policy-file', file]);
    await keysRun(['revoke', keyFingerprintOf(B)], { RPA_POLICY_FILE: file });
    expect(route.events.map((e) => e.event)).toEqual(['key.trust', 'key.retire', 'key.revoke']);
    expect(route.events[2]).toMatchObject({ key: { fingerprint: keyFingerprintOf(B) }, trustedKeys: 1 });
    // Each is waited for, and tried at once.
    expect(route.now).toEqual([true, true, true]);
    // Nothing changed, nothing sent.
    await keysRun(['trust', keyFingerprintOf(C), '--policy-file', file]);
    await keysRun(['revoke', keyFingerprintOf(C), '--policy-file', file]);
    expect(route.events).toHaveLength(3);
  });

  it("keys rotate with the policy: key.rotate with the new key's id and fingerprint, never its private key", async () => {
    const file = policyFile({ version: 1, audit: auditOf() });
    const out = newFile();
    const r = await keysRun(['rotate', '--out', out, '--policy-file', file]);
    expect(r.env.ok).toBe(true);
    expect(route.events).toHaveLength(1);
    expect(route.events[0]).toMatchObject({
      source: 'rpa-cli', event: 'key.rotate', outcome: 'ok', key: { id: r.env.data?.keyId, fingerprint: r.env.data?.fingerprint }, policyFile: file, policyHash: sha256(readFileSync(file, 'utf8')),
    });
    const all = json(route.events) + r.text;
    for (const part of privateKeyParts(readFileSync(out, 'utf8'))) expect(all).not.toContain(part);
    expect(all).not.toContain(KEY);
    // RPA_POLICY_FILE as n8n has it does the same.
    await keysRun(['rotate', '--out', newFile()], { RPA_POLICY_FILE: file });
    expect(route.events.map((e) => e.event)).toEqual(['key.rotate', 'key.rotate']);
  });

  it('says plainly when a change was not audited, and makes the change all the same', async () => {
    const fps = { trustedKeys: [keyFingerprintOf(A), keyFingerprintOf(B)] };
    // keys rotate without a policy.
    const bare = await keysRun(['rotate', '--out', newFile()]);
    expect(bare.env.ok).toBe(true);
    expect(bare.text).toContain('Not audited: no instance policy was given (--policy-file, or RPA_POLICY_FILE), so no key.rotate event was sent.');
    expect(bare.env.data?.audit).toMatchObject({ event: 'key.rotate', sent: false });
    // A policy without audit.
    const plain = policyFile({ version: 1, signing: fps });
    const noAudit = await keysRun(['trust', keyFingerprintOf(C), '--policy-file', plain]);
    expect(noAudit.text).toContain('Not audited: the instance policy has no audit key, so no key.trust event was sent.');
    // A key file this shell cannot read (the policy is n8n's, the key file mounted only there).
    const elsewhere = policyFile({ version: 1, signing: fps, audit: auditOf({ hmacKeyFile: join(dir, 'not-here', 'rpa-audit-key') }) });
    const noKey = await keysRun(['trust', keyFingerprintOf(C), '--policy-file', elsewhere]);
    expect(noKey.env.ok).toBe(true);
    expect(trustedOf(elsewhere)).toContain(keyFingerprintOf(C));
    expect(noKey.text).toMatch(/Not audited: audit\.hmacKeyFile: .+, so no key\.trust event was sent\. Run this where n8n reads that key file, or record the change in the audit trail by hand\./);
    expect(route.events).toEqual([]);
    // A receiver that does not accept it.
    route.answer = 'refuse';
    const refused = await keysRun(['trust', keyFingerprintOf(C), '--policy-file', policyFile({ version: 1, signing: fps, audit: auditOf({ required: 'all' }) })]);
    expect(refused.env.ok).toBe(true);
    expect(refused.text).toContain('Not audited: the audit receiver at siem.example.com did not accept the key.trust event within 5 seconds. Record the change in the audit trail by hand.');
    expect(refused.env.data?.audit).toMatchObject({ event: 'key.trust', sent: true, accepted: false });
    expect(json(route.events) + refused.text + noKey.text).not.toContain(KEY);
  });

  it("a policy's hash in a key command's event is the hash the node gives the same file, byte for byte (CRLF line ends kept); a file with a byte order mark is refused by both", async () => {
    const nodeHash = async (file: string) => {
      const state = await readInstancePolicy({ env: { RPA_POLICY_FILE: file } });
      return state.state === 'valid' ? state.hash : state.state;
    };
    const crlf = keyFile(`policy-${++n}.json`, `${JSON.stringify({ version: 1, signing: { trustedKeys: [keyFingerprintOf(A), keyFingerprintOf(B)] }, audit: auditOf() }, null, 2).split('\n').join('\r\n')}\r\n`);
    const crlfHash = await nodeHash(crlf);
    expect(crlfHash).toBe(createHash('sha256').update(readFileSync(crlf)).digest('hex'));
    await keysRun(['rotate', '--out', newFile(), '--policy-file', crlf]);
    await keysRun(['trust', keyFingerprintOf(C), '--policy-file', crlf]);
    expect(route.events.map((e) => e.event)).toEqual(['key.rotate', 'key.trust']);
    expect(route.events[0].policyHash).toBe(crlfHash);
    expect(route.events[1].previousPolicyHash).toBe(crlfHash);
    // The file as the command wrote it: the hash after is the node's for it.
    expect(route.events[1].policyHash).toBe(await nodeHash(crlf));
    // A byte order mark: the node runs nothing on the file, and the command changes nothing and sends nothing.
    const bom = keyFile(`policy-${++n}.json`, `﻿${json({ version: 1, signing: { trustedKeys: [keyFingerprintOf(A), keyFingerprintOf(B)] }, audit: auditOf() })}\n`);
    expect(await nodeHash(bom)).toBe('invalid');
    const before = readFileSync(bom);
    expect((await keysRun(['trust', keyFingerprintOf(C), '--policy-file', bom])).env.ok).toBe(false);
    expect((await keysRun(['rotate', '--out', newFile(), '--policy-file', bom])).text).toContain('so no key.rotate event was sent.');
    expect(readFileSync(bom)).toEqual(before);
    expect(route.events).toHaveLength(2);
  });
});

describe('audit: no secret in any event', () => {
  it('holds no credential value, key, variable value or step value', async () => {
    const SECRETS = {
      password: 'pw-Planted-7f3a', username: 'user-Planted-2b9c', secretVar: 'var-Planted-5d1e', plainVar: 'plain-Planted-8a4f',
      browserToken: 'tok-Planted-3c7b', runnerToken: 'runner-Planted-9e2d0123456789', signing: PRIVATE_BODY,
    };
    vi.stubEnv('RPA_POLICY', policyWith('all'));
    const credentials = {
      playwrightBrowserApi: { ...LISTED, token: SECRETS.browserToken },
      playwrightSiteLoginApi: { loginUrl: 'https://example.com/login', username: SECRETS.username, password: SECRETS.password },
      rpaSecretVariablesApi: { variables: { values: [{ name: 'pin', value: SECRETS.secretVar }] } },
    };
    await exec(ctxOf({ ...RUN_STEPS, options: { saveTrace: 'never', variables: { values: [{ name: 'customer', value: SECRETS.plainVar }] } } }, { credentials }));
    await exec(ctxOf({ ...RUN_STEPS, runsOn: 'desktop', steps: DESKTOP, startUrl: '' }, { credentials: { rpaDesktopRunnerApi: { ...RUNNER, token: SECRETS.runnerToken } } }));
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

  it('lists every event of the key commands, once, and says what is not audited', () => {
    const page = readFileSync(new URL('../../../docs/reference/audit-events.md', import.meta.url), 'utf8');
    const start = page.indexOf('\n### Events of the key commands\n');
    expect(start).toBeGreaterThan(0);
    const section = page.slice(start);
    const table = section.slice(section.indexOf('\n| Event | When |')).split('\n\n')[0];
    const rows = [...table.matchAll(/^\| `([a-z][a-z.-]*)` \|/gm)].map((m) => m[1]);
    expect([...rows].sort()).toEqual(Object.keys(CLI_AUDIT_EVENTS).sort());
    expect(page).toContain('**What sends no event.**');
  });
});

// Keeps the type import used when the file is read alone.
export type { AuditTarget };
