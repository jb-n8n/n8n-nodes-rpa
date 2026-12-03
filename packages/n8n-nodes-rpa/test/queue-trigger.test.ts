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

/** n8n's trigger functions, as far as the trigger uses them. */
function fakeTrigger(o: { params?: Record<string, unknown>; credential?: ICredentialDataDecryptedObject; mode?: WorkflowExecuteMode } = {}): Fake {
  const emitted: IDataObject[] = [];
  const errors: Error[] = [];
  const logs: Fake['logs'] = [];
  const node: INode = { id: 'trig-1', name: 'RPA Queue Trigger', type: 'n8n-nodes-rpa.rpaQueueTrigger', typeVersion: 1, position: [0, 0], parameters: {} };
  const params: Record<string, unknown> = { queue: 'invoices', ...o.params };
  const log = (level: string) => (message: string, meta?: unknown) => void logs.push({ level, message, meta });
  const ctx = {
    getNode: () => node,
    getNodeParameter: (name: string, fallback?: unknown) => params[name] ?? fallback,
    getCredentials: async (type: string) => {
      if (type !== 'rpaControlApi' || !o.credential) throw new Error('Node "RPA Queue Trigger" does not have any credentials of type "rpaControlApi" set');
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
  it('is a trigger with the RPA Control credential, and says every item must reach Complete Queue Item', () => {
    const d = new RpaQueueTrigger().description;
    expect([d.name, d.displayName, d.group, d.version, d.inputs]).toEqual(['rpaQueueTrigger', 'RPA Queue Trigger', ['trigger'], 1, []]);
    expect(d.credentials).toEqual([{ name: 'rpaControlApi', displayName: 'RPA Control', required: true, testedBy: 'rpaControlTest' }]);
    expect(d.properties[0]).toMatchObject({ type: 'notice', displayName: COMPLETE_EVERY_ITEM });
    expect(d.properties.map((p) => [p.name, p.default])).toEqual([['completeEveryItem', ''], ['queue', ''], ['itemsAtOnce', 1], ['lockSeconds', DEFAULT_LOCK_SECONDS]]);
    expect(DEFAULT_LOCK_SECONDS).toBe(900);
    expect(new RpaQueueTrigger().methods.credentialTest.rpaControlTest).toBeTypeOf('function');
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
