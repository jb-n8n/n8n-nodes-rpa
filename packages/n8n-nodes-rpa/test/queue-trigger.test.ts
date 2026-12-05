// RPA Queue Trigger (rpaQueueTrigger): one execution per item of an RPA Control work queue, by long polling a stand-in
// RPA Control over http on 127.0.0.1. The trigger gets a fake of n8n's trigger functions and the test's own clock, so
// no test waits for a backoff.
import { afterEach, describe, expect, it } from 'vitest';
import type { ICredentialDataDecryptedObject, IDataObject, INode, INodeExecutionData, ITriggerFunctions, ITriggerResponse, WorkflowExecuteMode } from 'n8n-workflow';
import { loadControlProtocol } from '../nodes/Playwright/control.js';
import { COMPLETE_EVERY_ITEM, DEFAULT_LOCK_SECONDS } from '../nodes/Playwright/description/queues.js';
import { POLICY_INVALID, readInstancePolicy, type PolicyState } from '../nodes/Playwright/policy.js';
import { RpaQueueTrigger, startQueueTrigger, QUEUE_TRIGGER_WAIT_MS, type QueueTriggerDeps } from '../nodes/RpaQueueTrigger/RpaQueueTrigger.node.js';
import { claimed, fakeQueueControl, newClientKey, ok, peeked, refusedWith, type FakeQueueControl, type QueueHandler } from './queue-control-fake.js';

const SERVER_TEXT = 'RPA Control text that the node must not show';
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
 * rpaControlApi, the credential of version 1, the default `typeVersion`).
 */
function fakeTrigger(o: { params?: Record<string, unknown>; credential?: ICredentialDataDecryptedObject; mode?: WorkflowExecuteMode; typeVersion?: number; credentialType?: string } = {}): Fake {
  const emitted: IDataObject[] = [];
  const errors: Error[] = [];
  const logs: Fake['logs'] = [];
  const node: INode = { id: 'trig-1', name: 'RPA Queue Trigger', type: 'n8n-nodes-rpa.rpaQueueTrigger', typeVersion: o.typeVersion ?? 1, position: [0, 0], parameters: {} };
  const params: Record<string, unknown> = { queue: 'invoices', ...o.params };
  const log = (level: string) => (message: string, meta?: unknown) => void logs.push({ level, message, meta });
  const attached = o.credentialType ?? 'rpaControlApi';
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

const start = async (f: Fake, deps: QueueTriggerDeps = clock().deps) => {
  const r = await startQueueTrigger(f.ctx, deps);
  started.push(r);
  return r;
};

const policyOf = (policy: unknown) => () => readInstancePolicy({ env: { RPA_POLICY: typeof policy === 'string' ? policy : JSON.stringify(policy) } });
const ELSEWHERE = { version: 1, services: { control: [{ url: 'https://control.example.com' }] } };

describe('RPA Queue Trigger: the node', () => {
  it('is a trigger with the RPA Control credential on version 1 and the RPA Queue credential on version 1.1, and says every item must reach Complete Queue Item', () => {
    const d = new RpaQueueTrigger().description;
    expect([d.name, d.displayName, d.group, d.version, d.inputs]).toEqual(['rpaQueueTrigger', 'RPA Queue Trigger', ['trigger'], [1, 1.1], []]);
    expect(d.description).toBe('Starts the workflow for each item of an RPA Queue work queue');
    expect(d.credentials).toEqual([
      { name: 'rpaControlApi', displayName: 'RPA Control', required: true, testedBy: 'rpaControlTest', displayOptions: { hide: { '@version': [1.1] } } },
      { name: 'rpaQueueApi', displayName: 'RPA Queue', required: true, testedBy: 'rpaQueueTest', displayOptions: { show: { '@version': [1.1] } } },
    ]);
    expect(d.properties[0]).toMatchObject({ type: 'notice', displayName: COMPLETE_EVERY_ITEM });
    // Queue twice: as version 1 shows it (RPA Control), and as version 1.1 shows it (RPA Queue).
    expect(d.properties.map((p) => [p.name, p.default])).toEqual([['completeEveryItem', ''], ['queue', ''], ['queue', ''], ['itemsAtOnce', 1], ['lockSeconds', DEFAULT_LOCK_SECONDS]]);
    expect(d.properties.filter((p) => p.name === 'queue').map((p) => p.description)).toEqual([
      "The work queue's name in RPA Control. The RPA Control credential's client key must name it.",
      "The work queue's name in RPA Queue. The RPA Queue credential's client key must name it.",
    ]);
    expect(DEFAULT_LOCK_SECONDS).toBe(900);
    expect(new RpaQueueTrigger().methods.credentialTest.rpaControlTest).toBeTypeOf('function');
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
      // At most 50 items per claim; RPA Control counts the 80 in progress for this watcher.
      expect(protocol.queue.parseClaim(s.text)).toEqual({ max: 50, waitMs: QUEUE_TRIGGER_WAIT_MS, lockSeconds: 900, watcher: 'wf-9:trig-1', limit: 80 });
    }
    expect(f.errors).toEqual([]);
    expect(JSON.stringify(f.logs)).not.toContain(PAYLOAD_SECRET);
  });

  it('waits at least Retry-After when RPA Control\'s replicas change over (503 not_leader), then claims again', async () => {
    const c = await control((_, n) => (n === 1 ? refusedWith(503, 'not_leader', SERVER_TEXT, { 'retry-after': '7' }) : n === 2 ? ok({ items: [claimed('b1')] }) : 'hang'));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    const time = clock();
    await start(f, time.deps);
    await expect.poll(() => f.emitted.length).toBe(1);
    expect(time.waits).toHaveLength(1);
    expect(time.waits[0]).toBeGreaterThanOrEqual(7000);
    expect(f.errors).toEqual([]);
    expect(JSON.stringify(f.logs)).not.toContain(SERVER_TEXT);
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
  ])('%i %s stops the trigger with its sentence (emitError), and polls no more', async (status, code, sentence) => {
    const c = await control((_, n) => (n === 1 ? ok({ items: [claimed('d1', { payload: { secret: PAYLOAD_SECRET } })] }) : refusedWith(status, code)));
    const key = newClientKey();
    const f = fakeTrigger({ credential: c.credential(key) });
    await start(f);
    await expect.poll(() => f.errors.length).toBe(1);
    expect(f.errors[0].message).toContain(`${code}: `);
    expect(f.errors[0].message).toContain(sentence);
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

  it('sends the key only to its bound address: a redirect is not followed, and stops the trigger', async () => {
    const other = await control(() => ok({ items: [claimed('x1')] }));
    const c = await control(() => ({ status: 307, body: '', headers: { location: `${other.url}/v1/queues/invoices/next` } }));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    await start(f);
    await expect.poll(() => f.errors.length).toBe(1);
    expect(f.errors[0].message).toContain(`not_rpa_control: The service at ${c.url} did not answer as RPA Control (no redirect is followed)`);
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
    expect(f.emitted[0]).toEqual({ id: 'p1', queue: 'invoices', reference: 'INV-p1', attempt: 1, peeked: true, payload: { invoice: 'INV-p1' } });
    const protocol = await loadControlProtocol();
    expect(protocol.queue.parseClaim(c.seen[0].text)).toEqual({ max: 1, waitMs: QUEUE_TRIGGER_WAIT_MS, lockSeconds: 900, watcher: 'wf-9:trig-1', limit: 5, peek: true });
    expect(c.seen).toHaveLength(1);
  });
});

describe('RPA Queue Trigger: refusing to start', () => {
  it('an address the instance policy does not allow: its sentence, before any request', async () => {
    const c = await control(() => ok({ items: [] }));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    await expect(start(f, { ...clock().deps, policy: policyOf(ELSEWHERE) })).rejects.toThrow(
      `instance policy: the RPA Control credential's address ${c.url} is not one of the services.control addresses this n8n instance allows.`,
    );
    await expect(start(f, { ...clock().deps, policy: policyOf('{') })).rejects.toThrow(`${POLICY_INVALID}: `);
    expect(c.seen).toEqual([]);
  });

  it('a policy that changes while the trigger runs stops it before its next poll', async () => {
    const c = await control(() => ok({ items: [] }));
    const f = fakeTrigger({ credential: c.credential(newClientKey()) });
    let reads = 0;
    const allowed = policyOf({ version: 1, services: { control: [{ url: c.url }] } });
    const policy = async (): Promise<PolicyState> => (++reads <= 2 ? allowed() : policyOf(ELSEWHERE)());
    await start(f, { ...clock().deps, policy });
    await expect.poll(() => f.errors.length).toBe(1);
    expect(f.errors[0].message).toContain('instance policy: ');
    expect(c.seen).toHaveLength(1);
  });

  it('no credential, a credential the node refuses, or a bad parameter: its sentence, before any request', async () => {
    const c = await control(() => ok({ items: [] }));
    await expect(start(fakeTrigger())).rejects.toThrow('does not have any credentials of type "rpaControlApi"');
    await expect(start(fakeTrigger({ credential: { url: c.url, clientKey: `rpa_ak_${'A'.repeat(43)}@127.0.0.1:${c.port}` } }))).rejects.toThrow(/admin key, which never goes into n8n/);
    await expect(start(fakeTrigger({ credential: { url: c.url, clientKey: `${newClientKey()}@rpa.example.com` } }))).rejects.toThrow();
    const ok1 = c.credential(newClientKey());
    await expect(start(fakeTrigger({ credential: ok1, params: { queue: '' } }))).rejects.toThrow('Queue is empty');
    await expect(start(fakeTrigger({ credential: ok1, params: { queue: 'not a queue!' } }))).rejects.toThrow('Queue must be a queue name');
    await expect(start(fakeTrigger({ credential: ok1, params: { itemsAtOnce: 0 } }))).rejects.toThrow('Items at Once must be a whole number from 1 to 100.');
    await expect(start(fakeTrigger({ credential: ok1, params: { lockSeconds: 10 } }))).rejects.toThrow('Lock Time (Seconds) must be a whole number from 30 to 3,600.');
    expect(c.seen).toEqual([]);
  });
});

describe('RPA Queue Trigger 1.1: the RPA Queue credential', () => {
  const queueTrigger = (credential?: ICredentialDataDecryptedObject, o: { params?: Record<string, unknown> } = {}) =>
    fakeTrigger({ typeVersion: 1.1, credentialType: 'rpaQueueApi', ...(credential ? { credential } : {}), ...o });

  it('claims from RPA Queue with the RPA Queue credential, as version 1 claims from RPA Control', async () => {
    const key = newClientKey();
    const c = await control((_, n) => (n === 1 ? ok({ items: [claimed('q1')] }) : 'hang'));
    const f = queueTrigger(c.credential(key));
    await start(f);
    await expect.poll(() => f.emitted.length).toBe(1);
    expect(f.emitted.map((j) => [j.id, j.queue, j.lockToken])).toEqual([['q1', 'invoices', 'tok_q1']]);
    expect([c.seen[0].method, c.seen[0].path, c.seen[0].authorization, c.seen[0].host]).toEqual(['POST', '/v1/queues/invoices/next', `Bearer ${key}`, `127.0.0.1:${c.port}`]);
    expect(f.errors).toEqual([]);
  });

  it('reads only the RPA Queue credential, and names RPA Queue in its sentences', async () => {
    const c = await control(() => ok({ items: [] }));
    // An RPA Control credential on a version 1.1 trigger is not read.
    await expect(start(fakeTrigger({ typeVersion: 1.1, credential: c.credential(newClientKey()) }))).rejects.toThrow('does not have any credentials of type "rpaQueueApi"');
    await expect(start(queueTrigger(c.credential(newClientKey()), { params: { queue: '' } }))).rejects.toThrow('Queue is empty: give the name of the work queue in RPA Queue.');
    await expect(start(queueTrigger({ url: c.url, clientKey: `rpa_ak_${'A'.repeat(43)}@127.0.0.1:${c.port}` }))).rejects.toThrow(
      "The Client Key in the RPA Queue credential is RPA Queue's admin key, which never goes into n8n: make a client key for this n8n in RPA Queue, and paste that.",
    );
    expect(c.seen).toEqual([]);
  });

  it('a redirect is not followed, and the sentence names RPA Queue', async () => {
    const other = await control(() => ok({ items: [claimed('x1')] }));
    const c = await control(() => ({ status: 307, body: '', headers: { location: `${other.url}/v1/queues/invoices/next` } }));
    const f = queueTrigger(c.credential(newClientKey()));
    await start(f);
    await expect.poll(() => f.errors.length).toBe(1);
    expect(f.errors[0].message).toContain(`not_rpa_control: The service at ${c.url} did not answer as RPA Queue`);
    expect(other.seen).toEqual([]);
  });
});

describe('RPA Queue Trigger 1.1: the instance policy, when it starts and before every poll', () => {
  const queueTrigger = (credential: ICredentialDataDecryptedObject) => fakeTrigger({ typeVersion: 1.1, credentialType: 'rpaQueueApi', credential });
  const listedIn = (services: Record<string, { url: string }[]>) => policyOf({ version: 1, services });
  const notInQueue = (url: string) =>
    `instance policy: the RPA Queue credential's address ${url} is not one of the services.queue addresses this n8n instance allows. Use an RPA Queue credential for an allowed address, or ask the n8n administrator.`;
  const notInControl = (url: string) =>
    `instance policy: the RPA Queue credential's address ${url} is not one this n8n instance allows: with services.control set, an RPA Queue address must be listed in services.queue of the instance policy.`;

  it('services.queue set: it starts only for an address it lists', async () => {
    const c = await control(() => 'hang');
    await expect(start(queueTrigger(c.credential(newClientKey())), { ...clock().deps, policy: listedIn({ queue: [{ url: 'https://queue.example.com' }], control: [{ url: c.url }] }) })).rejects.toThrow(notInQueue(c.url));
    expect(c.seen).toEqual([]);
    await start(queueTrigger(c.credential(newClientKey())), { ...clock().deps, policy: listedIn({ queue: [{ url: c.url }], control: [{ url: 'https://control.example.com' }] }) });
    await expect.poll(() => c.seen.length).toBe(1);
  });

  it('services.queue not set and services.control set: it starts only for an address services.control lists, and the refusal names services.queue', async () => {
    const c = await control(() => 'hang');
    await expect(start(queueTrigger(c.credential(newClientKey())), { ...clock().deps, policy: listedIn({ control: [{ url: 'https://control.example.com' }] }) })).rejects.toThrow(notInControl(c.url));
    expect(c.seen).toEqual([]);
    await start(queueTrigger(c.credential(newClientKey())), { ...clock().deps, policy: listedIn({ control: [{ url: c.url }] }) });
    await expect.poll(() => c.seen.length).toBe(1);
  });

  it('neither set: any address', async () => {
    const c = await control(() => 'hang');
    await start(queueTrigger(c.credential(newClientKey())), { ...clock().deps, policy: listedIn({ browser: [{ url: 'https://browser.example.com' }] }) });
    await expect.poll(() => c.seen.length).toBe(1);
  });

  it.each<[string, (url: string) => Record<string, { url: string }[]>, (url: string) => Record<string, { url: string }[]>, (url: string) => string]>([
    ['services.queue', (url) => ({ queue: [{ url }] }), () => ({ queue: [{ url: 'https://queue.example.com' }] }), notInQueue],
    ['services.control', (url) => ({ control: [{ url }] }), () => ({ control: [{ url: 'https://control.example.com' }] }), notInControl],
    ['nothing, then services.control', () => ({}), () => ({ control: [{ url: 'https://control.example.com' }] }), notInControl],
  ])('a policy that stops allowing the address (%s) stops the trigger before its next poll, with its sentence', async (_, before, after, sentence) => {
    const c = await control(() => ok({ items: [] }));
    const f = queueTrigger(c.credential(newClientKey()));
    let reads = 0;
    const policy = async (): Promise<PolicyState> => (++reads <= 2 ? listedIn(before(c.url))() : listedIn(after(c.url))());
    await start(f, { ...clock().deps, policy });
    await expect.poll(() => f.errors.length).toBe(1);
    expect(f.errors[0].message).toContain(sentence(c.url));
    expect(c.seen).toHaveLength(1);
  });

  it('version 1 with its RPA Control credential: services.queue decides nothing, services.control decides', async () => {
    const c = await control(() => 'hang');
    await start(fakeTrigger({ credential: c.credential(newClientKey()) }), { ...clock().deps, policy: listedIn({ queue: [{ url: 'https://queue.example.com' }] }) });
    await expect.poll(() => c.seen.length).toBe(1);
    await expect(start(fakeTrigger({ credential: c.credential(newClientKey()) }), { ...clock().deps, policy: listedIn({ queue: [{ url: c.url }], control: [{ url: 'https://control.example.com' }] }) })).rejects.toThrow(
      `instance policy: the RPA Control credential's address ${c.url} is not one of the services.control addresses this n8n instance allows.`,
    );
  });
});
