// RPA Queue Trigger (rpaQueueTrigger): one execution per item of an RPA Queue work queue, by long polling a stand-in
// RPA Queue over http on 127.0.0.1. The trigger gets a fake of n8n's trigger functions and the test's own clock, so
// no test waits for a backoff.
import { afterEach, describe, expect, it } from 'vitest';
import type { ICredentialDataDecryptedObject, IDataObject, INode, INodeExecutionData, ITriggerFunctions, ITriggerResponse, WorkflowExecuteMode } from 'n8n-workflow';
import { loadControlProtocol, NOT_LEADER_SLOW_AFTER_MS, notLeaderDelayMs } from '../nodes/Playwright/control.js';
import { COMPLETE_EVERY_ITEM, DEFAULT_LOCK_SECONDS } from '../nodes/Playwright/description/queues.js';
import { POLICY_INVALID, readInstancePolicy, type PolicyState } from '../nodes/Playwright/policy.js';
import { RpaQueueTrigger, startQueueTrigger, QUEUE_TRIGGER_WAIT_MS, type QueueTriggerDeps } from '../nodes/RpaQueueTrigger/RpaQueueTrigger.node.js';
import { claimed, fakeQueueControl, newClientKey, ok, peeked, refusedWith, type FakeQueueControl, type QueueHandler, type QueueReply } from './queue-control-fake.js';

const SERVER_TEXT = 'RPA Queue text that the node must not show';
const PAYLOAD_SECRET = 'payload-value-that-no-log-holds';

const servers: FakeQueueControl[] = [];
const started: ITriggerResponse[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((r) => r.closeFunction?.()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
const control = async (handler: QueueHandler) => {
  const c = await fakeQueueControl(handler);
  servers.push(c);
  return c;
};

interface Fake {
  ctx: ITriggerFunctions;
  emitted: IDataObject[];
  errors: Error[];
  logs: { level: string; message: string; meta?: unknown }[];
}

/**
 * n8n's trigger functions, as far as the trigger uses them. `credential` is attached as `credentialType` (default
 * rpaQueueApi, the RPA Queue credential).
 */
function fakeTrigger(o: { params?: Record<string, unknown>; credential?: ICredentialDataDecryptedObject; mode?: WorkflowExecuteMode; credentialType?: string } = {}): Fake {
  const emitted: IDataObject[] = [];
  const errors: Error[] = [];
  const logs: Fake['logs'] = [];
  const node: INode = { id: 'trig-1', name: 'RPA Queue Trigger', type: 'n8n-nodes-rpa.rpaQueueTrigger', typeVersion: 1.1, position: [0, 0], parameters: {} };
  const params: Record<string, unknown> = { queue: 'invoices', ...o.params };
  const log = (level: string) => (message: string, meta?: unknown) => void logs.push({ level, message, meta });
  const attached = o.credentialType ?? 'rpaQueueApi';
  const ctx = {
    getNode: () => node,
    getNodeParameter: (name: string, fallback?: unknown) => params[name] ?? fallback,
    getCredentials: async (type: string) => {
      if (type !== attached || !o.credential) throw new Error(`Node "RPA Queue Trigger" does not have any credentials of type "${type}" set`);
      return o.credential;
    },
    getMode: () => o.mode ?? 'trigger',
    getWorkflow: () => ({ id: 'wf-9' }),
    getExecutionId: () => undefined,
    emit: (data: INodeExecutionData[][]) => {
      for (const item of data[0]) emitted.push(item.json);
    },
    emitError: (error: Error) => void errors.push(error),
    logger: { warn: log('warn'), debug: log('debug'), info: log('info'), error: log('error') },
  };
  return { ctx: ctx as unknown as ITriggerFunctions, emitted, errors, logs };
}

/** The test's clock: a backoff is recorded, not waited. */
const clock = () => {
  const waits: number[] = [];
  return { waits, deps: { sleep: async (ms: number) => void waits.push(ms), random: () => 0.5 } satisfies QueueTriggerDeps };
};

/** The test's clock that moves by each wait it records: a minute without a leader passes at once. */
const movingClock = () => {
  let t = 0;
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    t += ms;
  };
  return { waits, now: () => t, deps: { sleep, now: () => t, random: () => 0.5 } satisfies QueueTriggerDeps };
};

const start = async (f: Fake, deps: QueueTriggerDeps = clock().deps) => {
  const r = await startQueueTrigger(f.ctx, deps);
  started.push(r);
  return r;
};

const policyOf = (policy: unknown) => () => readInstancePolicy({ env: { RPA_POLICY: typeof policy === 'string' ? policy : JSON.stringify(policy) } });
const ELSEWHERE = { version: 1, services: { queue: [{ url: 'https://queue.example.com' }] } };
const notInQueue = (url: string) =>
  `instance policy: the RPA Queue credential's address ${url} is not one of the services.queue addresses this n8n instance allows. Use an RPA Queue credential for an allowed address, or ask the n8n administrator.`;

describe('RPA Queue Trigger: the node', () => {
  it('is a trigger with the RPA Queue credential only, and says every item must reach Complete Queue Item', () => {
    const d = new RpaQueueTrigger().description;
    expect([d.name, d.displayName, d.group, d.version, d.inputs]).toEqual(['rpaQueueTrigger', 'RPA Queue Trigger', ['trigger'], 1.1, []]);
    expect(d.description).toBe('Starts the workflow for each item of an RPA Queue work queue');
    expect(d.credentials).toEqual([{ name: 'rpaQueueApi', displayName: 'RPA Queue', required: true, testedBy: 'rpaQueueTest' }]);
    expect(d.properties[0]).toMatchObject({ type: 'notice', displayName: COMPLETE_EVERY_ITEM });
    // Queue once, naming RPA Queue.
    expect(d.properties.map((p) => [p.name, p.default])).toEqual([['completeEveryItem', ''], ['queue', ''], ['itemsAtOnce', 1], ['lockSeconds', DEFAULT_LOCK_SECONDS]]);
    const queue = d.properties.find((p) => p.name === 'queue');
    expect(queue?.description).toBe("The work queue's name in RPA Queue. The RPA Queue credential's client key must name it.");
    expect(queue?.displayOptions).toBeUndefined();
    expect(DEFAULT_LOCK_SECONDS).toBe(900);
    expect(Object.keys(new RpaQueueTrigger().methods.credentialTest)).toEqual(['rpaQueueTest']);
    expect(new RpaQueueTrigger().methods.credentialTest.rpaQueueTest).toBeTypeOf('function');
  });
});

describe('RPA Queue Trigger: claiming', () => {
  it('starts one execution per item, and every claim names its watcher, its lock and how many items it may hold at once', async () => {
    const key = newClientKey();
    const c = await control((_, n) => (n === 1 ? ok({ items: [claimed('a1'), claimed('a2')] }) : n === 2 ? ok({ items: [claimed('a3', { payload: { secret: PAYLOAD_SECRET } })] }) : 'hang'));
    const f = fakeTrigger({ credential: c.credential(key), params: { itemsAtOnce: 80 } });
    const r = await start(f);
    expect(r.manualTriggerFunction).toBeUndefined();
    await expect.poll(() => f.emitted.length).toBe(3);
    expect(f.emitted.map((j) => [j.id, j.queue, j.lockToken])).toEqual([['a1', 'invoices', 'tok_a1'], ['a2', 'invoices', 'tok_a2'], ['a3', 'invoices', 'tok_a3']]);
    await expect.poll(() => c.seen.length).toBe(3);
    const protocol = await loadControlProtocol();
    for (const s of c.seen) {
      expect([s.method, s.path, s.authorization, s.host]).toEqual(['POST', '/v1/queues/invoices/next', `Bearer ${key}`, `127.0.0.1:${c.port}`]);
      // At most 50 items per claim; RPA Queue counts the 80 in progress for this watcher.
      expect(protocol.queue.parseClaim(s.text)).toEqual({ max: 50, waitMs: QUEUE_TRIGGER_WAIT_MS, lockSeconds: 900, watcher: 'wf-9:trig-1', limit: 80 });
    }
    expect(f.errors).toEqual([]);
    expect(JSON.stringify(f.logs)).not.toContain(PAYLOAD_SECRET);
  });

  it('asks again after a few milliseconds when a claim reaches the replica that does not lead (503 not_leader), without waiting for its Retry-After, then claims', async () => {
    const c = await control((_, n) => (n === 1 ? refusedWith(503, 'not_leader', SERVER_TEXT, { 'retry-after': '7' }) : n === 2 ? ok({ items: [claimed('b1')] }) : 'hang'));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    const time = clock();
    await start(f, time.deps);
    await expect.poll(() => f.emitted.length).toBe(1);
    // 0 to 20 ms for each of the first three tries: 10 ms at random 0.5.
    expect(time.waits).toEqual([10]);
    expect(f.errors).toEqual([]);
    expect(JSON.stringify(f.logs)).not.toContain(SERVER_TEXT);
  });

  it('a row of not_leader: twelve quick tries (three at once, nine after 250 ms), then the leader backoff with Retry-After as its floor', async () => {
    const notLeader = refusedWith(503, 'not_leader', SERVER_TEXT, { 'retry-after': '7' });
    const c = await control((_, n) => (n <= 14 ? notLeader : n === 15 ? ok({ items: [claimed('b2')] }) : 'hang'));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    const time = clock();
    await start(f, time.deps);
    await expect.poll(() => f.emitted.length).toBe(1);
    expect(time.waits).toEqual([10, 10, 10, 312, 312, 312, 312, 312, 312, 312, 312, 312, 7000, 7000]);
    expect(f.errors).toEqual([]);
  });

  // A minute without a leader: 12 quick tries (three of 10 ms, nine of 312 ms), the leader backoff's steps, then its 2.5 s
  // (random 0.5) until the try at 61,588 ms, the first a minute or more after the row began.
  const FIRST_MINUTE = [10, 10, 10, ...Array<number>(9).fill(312), 250, 500, 1000, 2000, ...Array<number>(22).fill(2500)];

  it('waits 30 s between tries once a minute has passed without a leader; the first minute as before', async () => {
    const time = movingClock();
    const asked: number[] = [];
    const c = await control(() => {
      asked.push(time.now());
      return time.now() <= 180_000 ? refusedWith(503, 'not_leader', SERVER_TEXT) : 'hang';
    });
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    await start(f, time.deps);
    await expect.poll(() => time.now() > 180_000, { timeout: 10_000 }).toBe(true);
    // 30 s plus half of its random part (random 0.5), from then on.
    expect(time.waits).toEqual([...FIRST_MINUTE, 37_500, 37_500, 37_500, 37_500]);
    expect(asked.filter((t) => t >= 60_000 && t < 180_000).length).toBeLessThanOrEqual(5);
    expect(f.errors).toEqual([]);
  });

  it.each<[string, QueueReply, number[], number]>([
    ['an answer from the leader', ok({ items: [claimed('e1')] }), [37_500, 10], 2],
    ['another error', refusedWith(500, 'internal_error'), [37_500, 500, 10], 1],
  ])('after %s the quick tries come back', async (_, reply, tail, items) => {
    const time = movingClock();
    const notLeader = refusedWith(503, 'not_leader', SERVER_TEXT);
    let after = 0;
    // not_leader for over a minute, then `reply`, then a standby once more, then the leader.
    const c = await control(() => {
      if (time.now() < 70_000) return notLeader;
      after += 1;
      return after === 1 ? reply : after === 2 ? notLeader : after === 3 ? ok({ items: [claimed('e2')] }) : 'hang';
    });
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    await start(f, time.deps);
    await expect.poll(() => f.emitted.length, { timeout: 10_000 }).toBe(items);
    expect(time.waits.slice(0, FIRST_MINUTE.length)).toEqual(FIRST_MINUTE);
    expect(time.waits.slice(FIRST_MINUTE.length)).toEqual(tail);
    expect(f.errors).toEqual([]);
  });

  it("after a minute without a leader: the longer of 30 s and the answer's Retry-After (at most the protocol's), plus up to half of it", async () => {
    const p = await loadControlProtocol();
    expect(NOT_LEADER_SLOW_AFTER_MS).toBe(60_000);
    expect(notLeaderDelayMs(p, 0, { random: 0.5, leaderlessMs: 59_999 })).toBe(10);
    expect(notLeaderDelayMs(p, 3, { random: 0.5, leaderlessMs: 59_999 })).toBe(312);
    expect(notLeaderDelayMs(p, 0, { random: 0.5, leaderlessMs: 60_000 })).toBe(37_500);
    expect(notLeaderDelayMs(p, 40, { random: 0, leaderlessMs: 60_000, retryAfterSeconds: 7 })).toBe(30_000);
    expect(notLeaderDelayMs(p, 40, { random: 0, leaderlessMs: 60_000, retryAfterSeconds: 45 })).toBe(45_000);
    expect(notLeaderDelayMs(p, 40, { random: 0.5, leaderlessMs: 60_000, retryAfterSeconds: 45 })).toBe(56_250);
    // A Retry-After above the protocol's most (an hour) is read as an hour.
    expect(notLeaderDelayMs(p, 40, { random: 0, leaderlessMs: 60_000, retryAfterSeconds: p.retryAfterSeconds(['7200']) ?? 0 })).toBe(3_600_000);
    // Without leaderlessMs (an operation's own wait of 15 s), as before: the leader backoff, Retry-After its floor.
    expect(notLeaderDelayMs(p, 12, { random: 0.5, retryAfterSeconds: 7 })).toBe(7000);
  });

  it('not_leader does not count in the growing wait of other failures, which still grows; another answer ends a row of not_leader', async () => {
    const notLeader = refusedWith(503, 'not_leader', SERVER_TEXT, { 'retry-after': '1' });
    const answers: QueueReply[] = [refusedWith(500, 'internal_error'), notLeader, notLeader, refusedWith(500, 'internal_error'), notLeader, ok({ items: [claimed('b3')] })];
    const c = await control((_, n) => answers[n - 1] ?? 'hang');
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    const time = clock();
    await start(f, time.deps);
    await expect.poll(() => f.emitted.length).toBe(1);
    // random 0.5: the backoff's attempt 0 is 500 ms and its attempt 1 is 1000 ms (two not_leader between did not make it
    // attempt 3, 4000 ms); each not_leader is a quick try, the one after the second 500 the first of a new row.
    expect(time.waits).toEqual([500, 10, 10, 1000, 10]);
    expect(f.errors).toEqual([]);
  });

  it('a stop during a wait for the leader sends no further claim and reports nothing (the real clock)', async () => {
    // Retry-After: 60. Twelve quick tries (about 3 s), then a wait of a minute that the stop ends.
    const c = await control(() => refusedWith(503, 'not_leader', SERVER_TEXT, { 'retry-after': '60' }));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    const r = await start(f, { random: () => 0.5 });
    await expect.poll(() => c.seen.length, { timeout: 15_000 }).toBe(13);
    const stopped = Date.now();
    await r.closeFunction?.();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(c.seen).toHaveLength(13);
    expect(Date.now() - stopped).toBeLessThan(5_000);
    expect(f.errors).toEqual([]);
  });

  it('a lost answer or a 5xx is waited out too, with a growing wait', async () => {
    const c = await control((_, n) => (n === 1 ? 'drop' : n === 2 ? refusedWith(500, 'internal_error') : n === 3 ? ok({ items: [claimed('c1')] }) : 'hang'));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    const time = clock();
    await start(f, time.deps);
    await expect.poll(() => f.emitted.length).toBe(1);
    expect(time.waits).toHaveLength(2);
    expect(f.errors).toEqual([]);
  });

  it('closing the trigger ends the open claim at once', async () => {
    const c = await control(() => 'hang');
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    const r = await start(f);
    await expect.poll(() => c.seen.length).toBe(1);
    await r.closeFunction?.();
    await expect.poll(() => c.closedUnanswered).toBe(1);
    expect(c.seen).toHaveLength(1);
    expect(f.errors).toEqual([]);
  });

  it.each<[number, string, string]>([
    [401, 'unauthorized', 'refused the client key'],
    [403, 'forbidden', 'refused queue invoices (forbidden)'],
    [400, 'invalid_message', 'did not take the request (invalid_message)'],
  ])('%i %s stops the trigger with its sentence, naming RPA Queue (emitError), and polls no more', async (status, code, sentence) => {
    const c = await control((_, n) => (n === 1 ? ok({ items: [claimed('d1', { payload: { secret: PAYLOAD_SECRET } })] }) : refusedWith(status, code)));
    const key = newClientKey();
    const f = fakeTrigger({ credential: c.credential(key) });
    await start(f);
    await expect.poll(() => f.errors.length).toBe(1);
    expect(f.errors[0].message).toContain(`${code}: `);
    expect(f.errors[0].message).toContain(`RPA Queue at ${c.url} ${sentence}`);
    expect(c.seen).toHaveLength(2);
    // The log line holds the queue, the code and the status: never a payload, the service's text or the key.
    expect(f.logs.filter((l) => l.level === 'warn')).toEqual([
      { level: 'warn', message: 'RPA Queue Trigger: stopped', meta: { queue: 'invoices', workflowId: 'wf-9', node: 'RPA Queue Trigger', code, status } },
    ]);
    const all = JSON.stringify([f.logs, f.errors.map((e) => e.message)]);
    expect(all).not.toContain(PAYLOAD_SECRET);
    expect(all).not.toContain(SERVER_TEXT);
    expect(all).not.toContain(key);
  });

  it('sends the key only to its bound address: a redirect is not followed, and stops the trigger with a sentence naming RPA Queue', async () => {
    const other = await control(() => ok({ items: [claimed('x1')] }));
    const c = await control(() => ({ status: 307, body: '', headers: { location: `${other.url}/v1/queues/invoices/next` } }));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    await start(f);
    await expect.poll(() => f.errors.length).toBe(1);
    expect(f.errors[0].message).toContain(`not_rpa_control: The service at ${c.url} did not answer as RPA Queue (no redirect is followed): is the RPA Queue URL of the credential RPA Queue's own address?`);
    expect(other.seen).toEqual([]);
    expect(f.emitted).toEqual([]);
  });
});

describe('RPA Queue Trigger: a test run in the editor', () => {
  it('peeks: it shows the next item, claims nothing, and starts only when the test does', async () => {
    const c = await control((_, n) => (n === 1 ? ok({ items: [peeked('p1')] }) : 'hang'));
    const f = fakeTrigger({ credential: c.credential(newClientKey()), mode: 'manual', params: { itemsAtOnce: 5 } });
    const r = await start(f);
    expect(r.manualTriggerFunction).toBeTypeOf('function');
    expect(c.seen).toEqual([]);
    await r.manualTriggerFunction?.();
    await expect.poll(() => f.emitted.length).toBe(1);
    expect(f.emitted[0]).toEqual({ id: 'p1', queue: 'invoices', reference: 'INV-p1', attempt: 1, deferrals: 0, peeked: true, payload: { invoice: 'INV-p1' } });
    const protocol = await loadControlProtocol();
    expect(protocol.queue.parseClaim(c.seen[0].text)).toEqual({ max: 1, waitMs: QUEUE_TRIGGER_WAIT_MS, lockSeconds: 900, watcher: 'wf-9:trig-1', limit: 5, peek: true });
    expect(c.seen).toHaveLength(1);
  });
});

describe('RPA Queue Trigger: refusing to start', () => {
  it('an address the instance policy does not allow: its sentence, before any request', async () => {
    const c = await control(() => ok({ items: [] }));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    await expect(start(f, { ...clock().deps, policy: policyOf(ELSEWHERE) })).rejects.toThrow(notInQueue(c.url));
    await expect(start(f, { ...clock().deps, policy: policyOf('{') })).rejects.toThrow(`${POLICY_INVALID}: `);
    expect(c.seen).toEqual([]);
  });

  it('a policy that changes while the trigger runs stops it before its next poll', async () => {
    const c = await control(() => ok({ items: [] }));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    let reads = 0;
    const allowed = policyOf({ version: 1, services: { queue: [{ url: c.url }] } });
    const policy = async (): Promise<PolicyState> => (++reads <= 2 ? allowed() : policyOf(ELSEWHERE)());
    await start(f, { ...clock().deps, policy });
    await expect.poll(() => f.errors.length).toBe(1);
    expect(f.errors[0].message).toContain(notInQueue(c.url));
    expect(c.seen).toHaveLength(1);
  });

  it('no credential, a credential the node refuses, or a bad parameter: its sentence, before any request', async () => {
    const c = await control(() => ok({ items: [] }));
    await expect(start(fakeTrigger())).rejects.toThrow('does not have any credentials of type "rpaQueueApi"');
    await expect(start(fakeTrigger({ credential: { url: c.url, clientKey: `rpa_ak_${'A'.repeat(43)}@127.0.0.1:${c.port}` } }))).rejects.toThrow(
      "The Client Key in the RPA Queue credential is RPA Queue's admin key, which never goes into n8n: make a client key for this n8n in RPA Queue, and paste that.",
    );
    await expect(start(fakeTrigger({ credential: { url: c.url, clientKey: `${newClientKey()}@rpa.example.com` } }))).rejects.toThrow();
    const ok1 = c.credential(newClientKey());
    await expect(start(fakeTrigger({ credential: ok1, params: { queue: '' } }))).rejects.toThrow('Queue is empty: give the name of the work queue in RPA Queue.');
    await expect(start(fakeTrigger({ credential: ok1, params: { queue: 'not a queue!' } }))).rejects.toThrow('Queue must be a queue name');
    await expect(start(fakeTrigger({ credential: ok1, params: { itemsAtOnce: 0 } }))).rejects.toThrow('Items at Once must be a whole number from 1 to 100.');
    await expect(start(fakeTrigger({ credential: ok1, params: { lockSeconds: 10 } }))).rejects.toThrow('Lock Time (Seconds) must be a whole number from 30 to 3,600.');
    expect(c.seen).toEqual([]);
  });
});

describe('RPA Queue Trigger: the RPA Queue credential only', () => {
  it('an RPA Control credential is not read: its sentence, before any request', async () => {
    const c = await control(() => ok({ items: [] }));
    await expect(start(fakeTrigger({ credentialType: 'rpaControlApi', credential: c.credential(newClientKey()) }))).rejects.toThrow('does not have any credentials of type "rpaQueueApi"');
    expect(c.seen).toEqual([]);
  });
});

describe('RPA Queue Trigger: the instance policy, when it starts and before every poll', () => {
  const listedIn = (services: Record<string, { url: string }[]>) => policyOf({ version: 1, services });

  it('services.queue set: it starts only for an address it lists, whatever services.control lists', async () => {
    const c = await control(() => 'hang');
    await expect(start(fakeTrigger({ credential: c.credential(newClientKey()) }), { ...clock().deps, policy: listedIn({ queue: [{ url: 'https://queue.example.com' }], control: [{ url: c.url }] }) })).rejects.toThrow(notInQueue(c.url));
    expect(c.seen).toEqual([]);
    await start(fakeTrigger({ credential: c.credential(newClientKey()) }), { ...clock().deps, policy: listedIn({ queue: [{ url: c.url }], control: [{ url: 'https://control.example.com' }] }) });
    await expect.poll(() => c.seen.length).toBe(1);
  });

  it('services.control set and services.queue absent: it does not start, even for an address services.control lists', async () => {
    const c = await control(() => 'hang');
    const refusal = "instance policy: the instance policy sets services.control but no services.queue, so it allows no RPA Queue address: add services.queue with RPA Queue's address to the instance policy, or ask the n8n administrator.";
    for (const services of [{ control: [{ url: c.url }] }, { control: [] }]) {
      await expect(start(fakeTrigger({ credential: c.credential(newClientKey()) }), { ...clock().deps, policy: listedIn(services) })).rejects.toThrow(refusal);
    }
    expect(c.seen).toEqual([]);
  });

  it('neither services.queue nor services.control set: any address', async () => {
    const c = await control(() => 'hang');
    await start(fakeTrigger({ credential: c.credential(newClientKey()) }), { ...clock().deps, policy: listedIn({ browser: [{ url: 'https://browser.example.com' }] }) });
    await expect.poll(() => c.seen.length).toBe(1);
  });

  it.each<[string, (url: string) => Record<string, { url: string }[]>]>([
    ['services.queue', (url) => ({ queue: [{ url }] })],
    ['nothing', () => ({})],
  ])('a policy that stops allowing the address (%s, then services.queue elsewhere) stops the trigger before its next poll, with its sentence', async (_, before) => {
    const c = await control(() => ok({ items: [] }));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    let reads = 0;
    const policy = async (): Promise<PolicyState> => (++reads <= 2 ? listedIn(before(c.url))() : listedIn({ queue: [{ url: 'https://queue.example.com' }] })());
    await start(f, { ...clock().deps, policy });
    await expect.poll(() => f.errors.length).toBe(1);
    expect(f.errors[0].message).toContain(notInQueue(c.url));
    expect(c.seen).toHaveLength(1);
  });
});
