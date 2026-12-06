// RPA Queue Trigger: the items of a claim answered in the instant the trigger stops reach no execution,
// so the trigger gives them back (Defer Queue Item with the protocol's shortest time and a margin), best effort, within
// a short limit, beside n8n's shutdown and never in its way. The claim is the real one, against a stand-in service on
// 127.0.0.1 (a stand-in RPA Queue); the test only closes the trigger between the answer and the trigger's next step.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ICredentialDataDecryptedObject, IDataObject, INode, INodeExecutionData, ITriggerFunctions, ITriggerResponse, WorkflowExecuteMode } from 'n8n-workflow';
import { loadControlProtocol, RPA_QUEUE, rpaControlConfig } from '../nodes/Playwright/control.js';
import { GIVE_BACK_LIMIT_MS, GIVE_BACK_MARGIN_SECONDS, giveBackQueueItems, startQueueTrigger } from '../nodes/RpaQueueTrigger/RpaQueueTrigger.node.js';
import { claimed, fakeQueueControl, newClientKey, ok, peeked, refusedWith, type FakeQueueControl, type QueueHandler, type QueueSeen } from './queue-control-fake.js';

/** What runs once a claim's answer is read, before the trigger sees it: the test closes the trigger there. */
const hooks = vi.hoisted(() => ({ afterClaim: undefined as undefined | (() => void) }));
vi.mock('../nodes/Playwright/queue-client.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../nodes/Playwright/queue-client.js')>();
  return {
    ...real,
    claimQueueItems: async (...args: Parameters<typeof real.claimQueueItems>) => {
      const items = await real.claimQueueItems(...args);
      const hook = hooks.afterClaim;
      hooks.afterClaim = undefined;
      hook?.();
      return items;
    },
  };
});

const PAYLOAD_SECRET = 'payload-value-that-no-log-holds';
const servers: FakeQueueControl[] = [];
const started: ITriggerResponse[] = [];
afterEach(async () => {
  hooks.afterClaim = undefined;
  await Promise.all(started.splice(0).map((r) => r.closeFunction?.()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
const service = async (handler: QueueHandler) => {
  const c = await fakeQueueControl(handler);
  servers.push(c);
  return c;
};

interface Fake { ctx: ITriggerFunctions; emitted: IDataObject[]; errors: Error[]; logs: { level: string; message: string; meta?: unknown }[] }
/** n8n's trigger functions, as far as the trigger uses them, with `credential` attached as the RPA Queue credential. */
function fakeTrigger(credential: ICredentialDataDecryptedObject, mode: WorkflowExecuteMode = 'trigger'): Fake {
  const emitted: IDataObject[] = [];
  const errors: Error[] = [];
  const logs: Fake['logs'] = [];
  const node: INode = { id: 'trig-1', name: 'RPA Queue Trigger', type: 'n8n-nodes-rpa.rpaQueueTrigger', typeVersion: 1.1, position: [0, 0], parameters: {} };
  const type = 'rpaQueueApi';
  const log = (level: string) => (message: string, meta?: unknown) => void logs.push({ level, message, meta });
  const ctx = {
    getNode: () => node,
    getNodeParameter: (name: string, fallback?: unknown) => ({ queue: 'invoices' } as Record<string, unknown>)[name] ?? fallback,
    getCredentials: async (asked: string) => {
      if (asked !== type) throw new Error(`Node "RPA Queue Trigger" does not have any credentials of type "${asked}" set`);
      return credential;
    },
    getMode: () => mode,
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
const deps = { sleep: async () => undefined, random: () => 0.5, policy: async () => ({ state: 'unset' as const }) };
/** Starts the trigger, and closes it once the first claim's answer is read; resolves with how long closeFunction took. */
async function startAndCloseAfterClaim(f: Fake): Promise<{ r: ITriggerResponse; closed: Promise<number> }> {
  let close!: (ms: number) => void;
  const closed = new Promise<number>((resolve) => (close = resolve));
  let r: ITriggerResponse | undefined;
  hooks.afterClaim = () => {
    const t = Date.now();
    void r!.closeFunction!().then(() => close(Date.now() - t));
  };
  r = await startQueueTrigger(f.ctx, deps);
  started.push(r);
  return { r, closed };
}
const deferAnswer = (s: QueueSeen) => {
  const id = /^\/v1\/items\/([^/]+)\/defer$/.exec(s.path)?.[1];
  return id ? ok({ id, status: 'deferred', final: false, attempt: 1, deferrals: 1, deferUntil: (s.body as { until: string }).until }) : undefined;
};
const giveBackLine = (f: Fake) => f.logs.find((l) => l.message === 'RPA Queue Trigger: gave back the items of a claim answered while it stopped');

describe('RPA Queue Trigger: the items of a claim answered as it stops go back to the queue', () => {
  it('defers each claimed item by the shortest time and a margin, starts no execution, and logs the item ids only', async () => {
    const protocol = await loadControlProtocol();
    const c = await service((s, n) => (n === 1 ? ok({ items: [claimed('g1', { payload: { secret: PAYLOAD_SECRET } }), claimed('g2')] }) : deferAnswer(s)));
    const f = fakeTrigger(c.credential(newClientKey()));
    const before = Date.now();
    const { closed } = await startAndCloseAfterClaim(f);
    expect(await closed).toBeLessThan(500);
    await expect.poll(() => giveBackLine(f)).toBeDefined();
    const after = Date.now();
    expect(f.emitted).toEqual([]);
    expect(f.errors).toEqual([]);
    const defers = c.seen.slice(1).sort((a, b) => a.path.localeCompare(b.path));
    expect(c.seen[0].path).toBe('/v1/queues/invoices/next');
    expect(defers.map((s) => [s.method, s.path])).toEqual([['POST', '/v1/items/g1/defer'], ['POST', '/v1/items/g2/defer']]);
    const ahead = (protocol.queue.limits.minDeferSeconds + GIVE_BACK_MARGIN_SECONDS) * 1000;
    expect(GIVE_BACK_MARGIN_SECONDS).toBe(15);
    for (const [s, id] of defers.map((d, i) => [d, ['g1', 'g2'][i]] as const)) {
      // A plain defer: the lock token of the claim, a time the service takes, and no maxDeferrals (the item never goes to review for it).
      const body = protocol.queue.parseDefer(s.text) as { lockToken: string; until: string };
      expect(Object.keys(body).sort()).toEqual(['lockToken', 'until']);
      expect(body.lockToken).toBe(`tok_${id}`);
      const until = Date.parse(body.until);
      expect(until).toBeGreaterThanOrEqual(before + ahead);
      expect(until).toBeLessThanOrEqual(after + ahead);
    }
    expect(giveBackLine(f)).toEqual({
      level: 'warn', message: 'RPA Queue Trigger: gave back the items of a claim answered while it stopped',
      meta: { queue: 'invoices', workflowId: 'wf-9', node: 'RPA Queue Trigger', given: ['g1', 'g2'], kept: [] },
    });
    const logged = JSON.stringify(f.logs);
    for (const word of [PAYLOAD_SECRET, 'tok_g1', 'tok_g2', 'INV-g1']) expect(logged).not.toContain(word);
  });

  it('a refused or unanswered give-back keeps the item (it stays in progress until its lock runs out), within the limit, and the close never waits for it', async () => {
    const c = await service((s, n) => (n === 1 ? ok({ items: [claimed('k1'), claimed('k2')] }) : s.path === '/v1/items/k1/defer' ? refusedWith(409, 'lock_lost') : 'hang'));
    const f = fakeTrigger(c.credential(newClientKey()));
    const { closed } = await startAndCloseAfterClaim(f);
    expect(await closed).toBeLessThan(500);
    const t = Date.now();
    await expect.poll(() => giveBackLine(f), { timeout: GIVE_BACK_LIMIT_MS + 5000 }).toBeDefined();
    expect(Date.now() - t).toBeLessThan(GIVE_BACK_LIMIT_MS + 3000);
    expect(GIVE_BACK_LIMIT_MS).toBe(5000);
    expect(giveBackLine(f)?.meta).toEqual({ queue: 'invoices', workflowId: 'wf-9', node: 'RPA Queue Trigger', given: [], kept: ['k1', 'k2'] });
    await expect.poll(() => c.closedUnanswered).toBe(1);
    // One try each: nothing is sent again.
    expect(c.seen.map((s) => s.path).sort()).toEqual(['/v1/items/k1/defer', '/v1/items/k2/defer', '/v1/queues/invoices/next']);
    expect(f.emitted).toEqual([]);
    expect(f.errors).toEqual([]);
  }, 20_000);
});

describe('giving back', () => {
  it('a test run in the editor peeks: a peeked item holds no lock, so nothing is given back', async () => {
    const c = await service((_, n) => (n === 1 ? ok({ items: [peeked('p1')] }) : undefined));
    const f = fakeTrigger(c.credential(newClientKey()), 'manual');
    let r: ITriggerResponse | undefined;
    hooks.afterClaim = () => void r!.closeFunction!();
    r = await startQueueTrigger(f.ctx, deps);
    started.push(r);
    await r.manualTriggerFunction!();
    await expect.poll(() => c.seen.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(c.seen).toHaveLength(1);
    expect(giveBackLine(f)).toBeUndefined();
  });

  it('asks for the service\'s shortest defer plus the margin, from the clock it is given; an item without a lock token is skipped', async () => {
    const protocol = await loadControlProtocol();
    const c = await service(deferAnswer);
    const client = { endpoint: rpaControlConfig(c.credential(newClientKey()), protocol, RPA_QUEUE), protocol };
    const lines: unknown[] = [];
    const now = () => Date.parse('2026-12-05T10:00:00Z');
    await giveBackQueueItems(client, [{ ...claimed('u1'), payload: {} }, { ...peeked('u2'), payload: {} }] as never, (message, meta) => void lines.push({ message, meta }), now);
    expect(c.seen.map((s) => s.path)).toEqual(['/v1/items/u1/defer']);
    expect(protocol.queue.parseDefer(c.seen[0].text)).toEqual({ lockToken: 'tok_u1', until: new Date(now() + (protocol.queue.limits.minDeferSeconds + 15) * 1000).toISOString() });
    expect(lines).toEqual([{ message: 'gave back the items of a claim answered while it stopped', meta: { given: ['u1'], kept: [] } }]);
    // Nothing held: no request, no log line.
    await giveBackQueueItems(client, [{ ...peeked('u3'), payload: {} }] as never, (message, meta) => void lines.push({ message, meta }), now);
    expect(c.seen).toHaveLength(1);
    expect(lines).toHaveLength(1);
  });

  it('a give-back answered by the replica that does not lead (503 not_leader) is asked again within a second, and the item goes back', async () => {
    const protocol = await loadControlProtocol();
    let refused = 0;
    const c = await service((s) => (s.path === '/v1/items/n1/defer' && ++refused <= 2 ? refusedWith(503, 'not_leader', 'x', { 'retry-after': '1' }) : deferAnswer(s)));
    const client = { endpoint: rpaControlConfig(c.credential(newClientKey()), protocol, RPA_QUEUE), protocol };
    const lines: unknown[] = [];
    const t = Date.now();
    await giveBackQueueItems(client, [{ ...claimed('n1'), payload: {} }] as never, (message, meta) => void lines.push({ message, meta }));
    // Two quick tries of 250 to 375 ms each, not the Retry-After of 1 s.
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(c.seen.map((s) => s.path)).toEqual(['/v1/items/n1/defer', '/v1/items/n1/defer', '/v1/items/n1/defer']);
    expect(lines).toEqual([{ message: 'gave back the items of a claim answered while it stopped', meta: { given: ['n1'], kept: [] } }]);
  });
});
