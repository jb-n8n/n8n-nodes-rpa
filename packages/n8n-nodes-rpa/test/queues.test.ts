// The work queue operations of the RPA node: Add Queue Items, Get Next Queue Item, Complete Queue Item, Get Queue Item,
// Extend Queue Item Lock and Defer Queue Item, against a stand-in RPA Queue over http on 127.0.0.1. Every body the node sends is
// read back with the service's own parsers (its protocol module), so a body RPA Queue would refuse fails here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeHelpers, type IDataObject, type INodeExecutionData, type INodeParameters } from 'n8n-workflow';
import { DISPATCH, Playwright } from '../nodes/Playwright/Playwright.node.js';
import { loadControlProtocol, RPA_CONTROL_LEADER_WAIT_MS, RPA_QUEUE, rpaControlConfig } from '../nodes/Playwright/control.js';
import { optionsProperty } from '../nodes/Playwright/description/options.js';
import {
  BURSTS_BELONG_IN_A_QUEUE, COMPLETE_EVERY_ITEM, INCLUDE_PAYLOAD_DESCRIPTION, MAX_DEFERRALS_FIELD, PAYLOAD_HINT, QUEUE_OPERATIONS, queueProperties, SUBMITTED_DEFAULT, SUBMITTED_RULE,
  type QueueOperation,
} from '../nodes/Playwright/description/queues.js';
import { desktopConnectionProperties } from '../nodes/Playwright/description/runSteps.js';
import {
  executeQueueOperation, NO_ITEM_ID, NO_LOCK_TOKEN, NO_LOOKUP_ITEM_ID, NO_LOOKUP_REFERENCE, NO_QUEUE, OUTCOME_UNKNOWN_QUEUE_GUIDANCE, QUEUES_NEED_CREDENTIAL,
} from '../nodes/Playwright/operations/queues.js';
import {
  completeQueueItem, deferQueueItem, extendQueueItem, lockLost, lockLostQueueGuidance, noSuchQueueItem, QUEUE_NODE_CODES, QUEUE_RESEND_TRIES, QueueError, watcherOf, type QueueClient,
} from '../nodes/Playwright/queue-client.js';
import { harness } from './harness.js';
import { at, claimed, fakeQueueControl, newClientKey, ok, refusedWith, type FakeQueueControl, type QueueHandler } from './queue-control-fake.js';

const servers: FakeQueueControl[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
const control = async (handler: QueueHandler) => {
  const c = await fakeQueueControl(handler);
  servers.push(c);
  return c;
};

const SERVER_TEXT = 'RPA Queue text that the node must not show';
/** What a lock_lost says on these operations, and what to do. */
const LOCK_LOST_GUIDANCE = lockLostQueueGuidance(RPA_QUEUE);
const lockLostOf = (id: string, op: Parameters<typeof lockLost>[1]) => lockLost(id, op, RPA_QUEUE);

/** Runs a queue operation as the node would, with the RPA Queue credential of `c` unless `c` is undefined. */
function run(
  operation: QueueOperation,
  c: FakeQueueControl | undefined,
  key: string,
  params: Record<string, unknown> | ((i: number) => Record<string, unknown>),
  over: { items?: INodeExecutionData[]; continueOnFail?: boolean } = {},
) {
  const perItem = typeof params === 'function' ? params : undefined;
  const all = perItem ? (i: number) => ({ operation, ...perItem(i) }) : { operation, ...(params as Record<string, unknown>) };
  return executeQueueOperation(
    harness({ params: all, ...(c ? { credentials: { rpaQueueApi: c.credential(key) } } : {}), items: over.items, continueOnFail: over.continueOnFail ?? false }),
    operation,
  );
}
const inputs = (n: number): INodeExecutionData[] => Array.from({ length: n }, (_, i) => ({ json: { row: i } }));
const ITEM = 'item_01';
const TOKEN = 'tok_item_01';
const held = { queueItemId: ITEM, lockToken: TOKEN };

describe('the queue operations are operations of the RPA node', () => {
  it('each runs through the node\'s dispatch', () => {
    expect(QUEUE_OPERATIONS).toEqual(['addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'getQueueItem', 'extendQueueItem', 'deferQueueItem']);
    for (const op of QUEUE_OPERATIONS) expect(Object.keys(DISPATCH)).toContain(op);
  });

  it('Queue and Payload are one definition each, naming RPA Queue', () => {
    const queue = queueProperties.filter((p) => p.name === 'queue');
    expect(queue).toHaveLength(1);
    expect(queue[0].description).toBe("The work queue's name in RPA Queue: 1 to 63 letters, digits, dots, underscores or hyphens. The RPA Queue credential's client key must name it.");
    expect(queueProperties.filter((p) => p.name === 'payload')).toHaveLength(1);
  });

  it('the Payload says never to put a secret in it; the Result says it too', () => {
    const payload = queueProperties.find((p) => p.name === 'payload');
    expect(payload?.hint).toBe(PAYLOAD_HINT);
    expect(PAYLOAD_HINT).toMatch(/^Never put a secret \(a password, a token, a key\) in a payload: RPA Queue stores it as given/);
    expect(queueProperties.find((p) => p.name === 'result')?.description).toContain('Never put a secret in it.');
  });

  it('Complete Queue Item says every claimed item must reach it, and the rule of A Write May Have Gone Out', () => {
    const outcome = queueProperties.find((p) => p.name === 'outcome');
    expect(outcome?.description).toBe(COMPLETE_EVERY_ITEM);
    const submitted = queueProperties.find((p) => p.name === 'submitted');
    expect(submitted?.default).toBe(SUBMITTED_DEFAULT);
    expect(submitted?.description).toContain(SUBMITTED_RULE);
  });

  it('needs the RPA Queue credential, before anything connects: an RPA Control credential is not read', async () => {
    await expect(run('getNextQueueItem', undefined, '', { queue: 'invoices' })).rejects.toThrow(QUEUES_NEED_CREDENTIAL);
    expect(QUEUES_NEED_CREDENTIAL).toBe('Work queues live in RPA Queue: attach an RPA Queue credential.');
    const c = await control(() => ok({ items: [] }));
    const h = harness({ params: { operation: 'getNextQueueItem', queue: 'invoices' }, credentials: { rpaControlApi: c.credential(newClientKey()) } });
    await expect(executeQueueOperation(h, 'getNextQueueItem')).rejects.toThrow(QUEUES_NEED_CREDENTIAL);
    expect(c.seen).toEqual([]);
  });

  it('sends the client key only to the address it is bound to: a key bound elsewhere is refused before anything connects', async () => {
    const c = await control(() => ok({ items: [] }));
    const key = newClientKey();
    const h = harness({ params: { operation: 'getNextQueueItem', queue: 'invoices' }, credentials: { rpaQueueApi: { url: c.url, clientKey: `${key}@rpa.example.com` } } });
    await expect(executeQueueOperation(h, 'getNextQueueItem')).rejects.toThrow();
    expect(c.seen).toEqual([]);
  });
});

describe('Add Queue Items', () => {
  it('adds one queue item per input item in one request, and reports an item whose reference the queue holds already', async () => {
    const key = newClientKey();
    const c = await control(() => ok({ added: [{ index: 0, id: 'q_a' }, { index: 2, id: 'q_c' }], skipped: [{ index: 1, reference: 'INV-2', id: 'q_old' }] }));
    const params = (i: number) => ({ queue: 'invoices', payload: JSON.stringify({ invoice: `INV-${i + 1}` }), reference: `INV-${i + 1}`, queueOptions: i === 2 ? { priority: 7 } : {} });
    const [out] = await run('addQueueItems', c, key, params, { items: inputs(3) });
    expect(out.map((o) => o.json)).toEqual([
      { queue: 'invoices', id: 'q_a', reference: 'INV-1', added: true },
      { queue: 'invoices', id: 'q_old', reference: 'INV-2', added: false },
      { queue: 'invoices', id: 'q_c', reference: 'INV-3', added: true },
    ]);
    expect(out.map((o) => o.pairedItem)).toEqual([[{ item: 0 }], [{ item: 1 }], [{ item: 2 }]]);
    expect(c.seen).toHaveLength(1);
    const [s] = c.seen;
    expect([s.method, s.path, s.authorization]).toEqual(['POST', '/v1/queues/invoices/items', `Bearer ${key}`]);
    const protocol = await loadControlProtocol();
    expect(protocol.queue.parseAdd(s.text)).toEqual({
      items: [
        { reference: 'INV-1', payload: { invoice: 'INV-1' } },
        { reference: 'INV-2', payload: { invoice: 'INV-2' } },
        { reference: 'INV-3', payload: { invoice: 'INV-3' }, priority: 7 },
      ],
    });
  });

  it('sends 101 items as two adds, of 100 and 1, in input order', async () => {
    const key = newClientKey();
    const c = await control((s) => ok({ added: (s.body as { items: unknown[] }).items.map((_, index) => ({ index, id: `q_${s.path.length}_${index}` })), skipped: [] }));
    const [out] = await run('addQueueItems', c, key, { queue: 'invoices', payload: '{"a":1}' }, { items: inputs(101) });
    expect(c.seen.map((s) => (s.body as { items: unknown[] }).items.length)).toEqual([100, 1]);
    expect(out).toHaveLength(101);
    expect(out.every((o) => o.json.added === true && o.json.reference === null)).toBe(true);
    expect(out.map((o) => (o.pairedItem as { item: number }[])[0].item)).toEqual([...Array(101).keys()]);
  });

  it('20,000 items of two queues, one after the other: each queue gets its own items in input order, every item comes out once, paired', async () => {
    const key = newClientKey();
    const queueOf = (i: number) => (i % 2 === 0 ? 'invoices' : 'orders');
    let adds = 0;
    const c = await control((s) => {
      adds++;
      const items = (s.body as { items: { payload: { row: number } }[] }).items;
      return ok({ added: items.map((it, index) => ({ index, id: `q_${it.payload.row}` })), skipped: [] });
    });
    const [out] = await run('addQueueItems', c, key, (i) => ({ queue: queueOf(i), payload: JSON.stringify({ row: i }) }), { items: inputs(20_000) });
    // 10,000 items per queue, in adds of 100.
    expect(adds).toBe(200);
    for (const queue of ['invoices', 'orders']) {
      const sent = c.seen.filter((s) => s.path === `/v1/queues/${queue}/items`).flatMap((s) => (s.body as { items: { payload: { row: number } }[] }).items.map((it) => it.payload.row));
      expect(sent, queue).toEqual([...Array(20_000).keys()].filter((i) => queueOf(i) === queue));
    }
    expect(out).toHaveLength(20_000);
    expect(out.map((o) => o.json.id)).toEqual([...Array(20_000).keys()].map((i) => `q_${i}`));
    expect(out.map((o) => o.json.queue)).toEqual([...Array(20_000).keys()].map(queueOf));
    expect(out.map((o) => (o.pairedItem as { item: number }[])[0].item)).toEqual([...Array(20_000).keys()]);
  });

  it('a Defer Until in another zone is sent as RPA Queue\'s time (UTC with milliseconds)', async () => {
    const c = await control(() => ok({ added: [{ index: 0, id: 'q_a' }], skipped: [] }));
    await run('addQueueItems', c, newClientKey(), { queue: 'invoices', payload: '{}', queueOptions: { deferUntil: '2026-12-10T10:00:00+01:00' } });
    expect((c.seen[0].body as { items: IDataObject[] }).items[0].deferUntil).toBe('2026-12-10T09:00:00.000Z');
  });

  it('refuses a payload that is not a JSON object, or holds U+0000, before anything is sent, and never shows the payload', async () => {
    const c = await control(() => ok({ added: [], skipped: [] }));
    const key = newClientKey();
    await expect(run('addQueueItems', c, key, { queue: 'invoices', payload: '[1, 2]' })).rejects.toThrow('Payload must be a JSON object');
    await expect(run('addQueueItems', c, key, { queue: 'invoices', payload: '{"password": "s3cret-value' })).rejects.toThrow('Payload is not valid JSON');
    const nul = run('addQueueItems', c, key, { queue: 'invoices', payload: '{"password": "s3cret-value\\u0000"}' });
    await expect(nul).rejects.toThrow('Payload must be a JSON object, with no U+0000 character in it.');
    await expect(nul).rejects.not.toThrow('s3cret-value');
    expect(c.seen).toEqual([]);
  });

  it('under Continue On Fail, a bad item becomes an error item and the others are added', async () => {
    const c = await control(() => ok({ added: [{ index: 0, id: 'q_b' }], skipped: [] }));
    const params = (i: number) => ({ queue: i === 0 ? 'not a queue!' : 'invoices', payload: '{}' });
    const [out] = await run('addQueueItems', c, newClientKey(), params, { items: inputs(2), continueOnFail: true });
    expect(out[0].json).toMatchObject({ details: { configError: true } });
    expect(String(out[0].json.error)).toContain('Queue must be a queue name');
    expect(out[1].json).toEqual({ queue: 'invoices', id: 'q_b', reference: null, added: true });
    expect((c.seen[0].body as { items: unknown[] }).items).toHaveLength(1);
  });

  it('an add whose answer is lost is not sent again: its outcome is unknown, with what to do', async () => {
    const c = await control(() => 'drop');
    const [out] = await run('addQueueItems', c, newClientKey(), { queue: 'invoices', payload: '{}', reference: 'INV-1' }, { continueOnFail: true });
    expect(c.seen).toHaveLength(1);
    expect(out[0].json.details).toMatchObject({ code: QUEUE_NODE_CODES.outcomeUnknown, guidance: OUTCOME_UNKNOWN_QUEUE_GUIDANCE, queue: 'invoices' });
    expect(String(out[0].json.message)).toContain('With a Reference on each item, adding them again skips the ones that were added.');
    expect(OUTCOME_UNKNOWN_QUEUE_GUIDANCE).toContain('check the item in RPA Queue.');
  });

  it('403 forbidden names the queue, and nothing of RPA Queue\'s own text', async () => {
    const c = await control(() => refusedWith(403, 'forbidden'));
    const p = run('addQueueItems', c, newClientKey(), { queue: 'payroll', payload: '{}' });
    await expect(p).rejects.toThrow(`forbidden: RPA Queue at ${c.url} refused queue payroll (forbidden): the client key does not name this queue, or the queue does not exist. Ask an RPA Queue administrator to add the queue to the key's list of queues.`);
    await expect(p).rejects.not.toThrow(SERVER_TEXT);
    const [out] = await run('addQueueItems', c, newClientKey(), { queue: 'payroll', payload: '{}' }, { continueOnFail: true });
    expect(out[0].json.details).toMatchObject({ code: 'forbidden', queue: 'payroll' });
    expect(JSON.stringify(out)).not.toContain(SERVER_TEXT);
  });
});

describe('Get Next Queue Item', () => {
  it('claims for this node (its watcher), with no wait and the default lock of 900 s, one item out per claimed item', async () => {
    const key = newClientKey();
    const c = await control(() => ok({ items: [claimed('a1'), claimed('a2', { reference: undefined, attempt: 2 })] }));
    const [out] = await run('getNextQueueItem', c, key, { queue: 'invoices', maxItems: 2 });
    const protocol = await loadControlProtocol();
    expect(c.seen.map((s) => [s.method, s.path, s.authorization])).toEqual([['POST', '/v1/queues/invoices/next', `Bearer ${key}`]]);
    expect(protocol.queue.parseClaim(c.seen[0].text)).toEqual({ max: 2, waitMs: 0, lockSeconds: 900, watcher: 'wf-1:node-1', limit: 100 });
    expect(out.map((o) => o.json)).toEqual([
      { id: 'a1', queue: 'invoices', reference: 'INV-a1', attempt: 1, deferrals: 0, lockToken: 'tok_a1', lockedUntil: at('2026-12-03T10:15:00Z'), lockSeconds: 900, payload: { invoice: 'INV-a1', amount: 12.5 } },
      { id: 'a2', queue: 'invoices', reference: null, attempt: 2, deferrals: 0, lockToken: 'tok_a2', lockedUntil: at('2026-12-03T10:15:00Z'), lockSeconds: 900, payload: { invoice: 'INV-a2', amount: 12.5 } },
    ]);
  });

  it('an item\'s deferrals come out after its attempt, as RPA Queue sends them', async () => {
    const c = await control(() => ok({ items: [claimed('d1', { deferrals: 30 }), claimed('d2', { deferrals: 0 })] }));
    const [out] = await run('getNextQueueItem', c, newClientKey(), { queue: 'invoices', maxItems: 2 });
    expect(out.map((o) => o.json.deferrals)).toEqual([30, 0]);
    expect(Object.keys(out[0].json).slice(0, 5)).toEqual(['id', 'queue', 'reference', 'attempt', 'deferrals']);
  });

  it('an empty queue gives no item', async () => {
    const c = await control(() => ok({ items: [] }));
    expect(await run('getNextQueueItem', c, newClientKey(), { queue: 'invoices' })).toEqual([[]]);
  });

  it('the watcher is the workflow\'s id and the node\'s id, in the protocol\'s format', () => {
    expect(watcherOf('wf-1', 'node-1')).toBe('wf-1:node-1');
    expect(watcherOf('a b/c', 'né')).toBe('a_b_c:n_');
    expect(watcherOf(undefined, undefined)).toBe('unsaved:node');
    expect(watcherOf('w'.repeat(200), 'n')).toHaveLength(128);
  });

  it('asks again while RPA Queue\'s replicas change over (503 not_leader), then claims', async () => {
    const c = await control((_, n) => (n === 1 ? refusedWith(503, 'not_leader', 'x', { 'retry-after': '0' }) : ok({ items: [claimed('b1')] })));
    const [out] = await run('getNextQueueItem', c, newClientKey(), { queue: 'invoices' });
    expect(c.seen).toHaveLength(2);
    expect(out.map((o) => o.json.id)).toEqual(['b1']);
  });

  it('does not follow a redirect: the address it points to sees nothing', async () => {
    const other = await control(() => ok({ items: [claimed('x1')] }));
    const c = await control(() => ({ status: 302, body: '', headers: { location: `${other.url}/v1/queues/invoices/next` } }));
    await expect(run('getNextQueueItem', c, newClientKey(), { queue: 'invoices' })).rejects.toThrow(`The service at ${c.url} did not answer as RPA Queue (no redirect is followed): is the RPA Queue URL of the credential RPA Queue's own address?`);
    expect(c.seen).toHaveLength(1);
    expect(other.seen).toEqual([]);
  });

  it('an answer that is not RPA Queue\'s, or a refusal, never shows its text', async () => {
    const html = await control(() => ({ status: 200, body: `<html>${SERVER_TEXT}</html>` }));
    const p = run('getNextQueueItem', html, newClientKey(), { queue: 'invoices' });
    await expect(p).rejects.toThrow(`not_rpa_control: The service at ${html.url} did not answer as RPA Queue`);
    await expect(p).rejects.not.toThrow(SERVER_TEXT);
    const bad = await control(() => refusedWith(400, 'invalid_message'));
    const [out] = await run('getNextQueueItem', bad, newClientKey(), { queue: 'invoices' }, { continueOnFail: true });
    expect(out[0].json.details).toMatchObject({ code: 'invalid_message', queue: 'invoices' });
    expect(JSON.stringify(out)).not.toContain(SERVER_TEXT);
  });
});

describe('Complete Queue Item', () => {
  const done = (s: { body: unknown }) => ok({ id: ITEM, status: (s.body as { outcome: string }).outcome === 'done' ? 'done' : 'failed', final: true, attempt: 1 });

  it('records Done with the item\'s lock token and its result', async () => {
    const key = newClientKey();
    const c = await control(done);
    const [out] = await run('completeQueueItem', c, key, { ...held, outcome: 'done', result: '{"paid": true}' });
    const protocol = await loadControlProtocol();
    expect([c.seen[0].path, c.seen[0].authorization]).toEqual([`/v1/items/${ITEM}/complete`, `Bearer ${key}`]);
    expect(protocol.queue.parseComplete(c.seen[0].text)).toEqual({ lockToken: TOKEN, outcome: 'done', result: { paid: true } });
    expect(out.map((o) => o.json)).toEqual([{ id: ITEM, status: 'done', final: true, attempt: 1 }]);
  });

  it('a System Failure counts as a write that may have gone out unless it says otherwise (it fails safe)', async () => {
    const c = await control(done);
    const key = newClientKey();
    await run('completeQueueItem', c, key, { ...held, outcome: 'system', errorText: 'Run Steps failed' });
    await run('completeQueueItem', c, key, { ...held, outcome: 'system', errorText: 'Run Steps failed', submitted: false });
    await run('completeQueueItem', c, key, { ...held, outcome: 'business', errorText: 'Invoice is closed' });
    expect(c.seen.map((s) => s.body)).toEqual([
      { lockToken: TOKEN, outcome: 'system', error: 'Run Steps failed', submitted: true },
      { lockToken: TOKEN, outcome: 'system', error: 'Run Steps failed', submitted: false },
      { lockToken: TOKEN, outcome: 'business', error: 'Invoice is closed' },
    ]);
  });

  it('the default of A Write May Have Gone Out is false only for an error item that says nothing was written', () => {
    // The expression as n8n evaluates it, on the item that comes in ($json).
    const inner = /^=\{\{ (.*) \}\}$/.exec(SUBMITTED_DEFAULT)?.[1];
    expect(inner).toBeDefined();
    const evaluate = new Function('$json', `return (${inner});`) as ($json: IDataObject) => unknown;
    expect(evaluate({ error: 'x', message: 'x', details: { code: 'step_failed', submitted: false, nothingWritten: true } })).toBe(false);
    expect(evaluate({ error: 'x', message: 'x', details: { code: 'step_failed', submitted: false } })).toBe(true);
    expect(evaluate({ error: 'x', message: 'x', details: { code: 'step_failed', submitted: true } })).toBe(true);
    expect(evaluate({ error: 'x', message: 'x', details: { nothingWritten: 'true' } })).toBe(true);
    expect(evaluate({ error: 'x', message: 'x', details: null })).toBe(true);
    expect(evaluate({ id: 'a1', payload: {} })).toBe(true);
  });

  it('cuts the error text at RPA Queue\'s length and drops U+0000, never refusing it', async () => {
    const c = await control(done);
    await run('completeQueueItem', c, newClientKey(), { ...held, outcome: 'system', errorText: `a\u0000b${'x'.repeat(9000)}`, submitted: false });
    const error = (c.seen[0].body as { error: string }).error;
    expect(error).toHaveLength(8192);
    expect(error.startsWith('abx')).toBe(true);
  });

  it('passes on a status or failure kind this node does not know', async () => {
    const c = await control(() => ok({ id: ITEM, status: 'archived', final: true, failureKind: 'policy', attempt: 3 }));
    const [out] = await run('completeQueueItem', c, newClientKey(), { ...held, outcome: 'business', errorText: 'x' });
    expect(out[0].json).toEqual({ id: ITEM, status: 'archived', final: true, failureKind: 'policy', attempt: 3 });
  });

  it('lock_lost is its own error: what it means and what to do, never the service\'s text', async () => {
    const c = await control(() => refusedWith(409, 'lock_lost'));
    const p = run('completeQueueItem', c, newClientKey(), { ...held, outcome: 'done' });
    await expect(p).rejects.toThrow(`lock_lost: ${lockLostOf(ITEM, 'Complete Queue Item')}`);
    await expect(p).rejects.toMatchObject({ description: LOCK_LOST_GUIDANCE, context: { code: 'lock_lost', itemId: ITEM } });
    const [out] = await run('completeQueueItem', c, newClientKey(), { ...held, outcome: 'done' }, { continueOnFail: true });
    expect(out[0].json).toEqual({
      error: `lock_lost: ${lockLostOf(ITEM, 'Complete Queue Item')}`,
      message: lockLostOf(ITEM, 'Complete Queue Item'),
      details: { code: 'lock_lost', message: lockLostOf(ITEM, 'Complete Queue Item'), guidance: LOCK_LOST_GUIDANCE, itemId: ITEM },
    });
    expect(LOCK_LOST_GUIDANCE).toBe("Do not run this item's work again: RPA Queue may have handed it to a person (review) or to another claimer. Check it in RPA Queue. If it happens often, choose a longer Lock Time, or extend the lock while the bot runs (Extend Queue Item Lock).");
    expect(JSON.stringify(out)).not.toContain(SERVER_TEXT);
  });

  it('lock_lost names the operation that got it: Extend Queue Item Lock, Defer Queue Item', async () => {
    const c = await control(() => refusedWith(409, 'lock_lost'));
    await expect(run('extendQueueItem', c, newClientKey(), { ...held, lockSeconds: 600 })).rejects.toThrow(`lock_lost: ${lockLostOf(ITEM, 'Extend Queue Item Lock')}`);
    await expect(run('deferQueueItem', c, newClientKey(), { ...held, deferUntil: '2026-12-10T10:00:00Z' })).rejects.toThrow(`lock_lost: ${lockLostOf(ITEM, 'Defer Queue Item')}`);
    expect(lockLostOf(ITEM, 'Defer Queue Item')).toContain('its lock ran out before this Defer Queue Item reached RPA Queue.');
  });

  it('refuses an item with no lock token (a test run\'s peeked item) or no id, before anything is sent', async () => {
    const c = await control(done);
    const key = newClientKey();
    for (const lockToken of ['', 'undefined', 'null']) {
      await expect(run('completeQueueItem', c, key, { queueItemId: ITEM, lockToken, outcome: 'done' })).rejects.toThrow(NO_LOCK_TOKEN);
    }
    await expect(run('completeQueueItem', c, key, { queueItemId: '', lockToken: TOKEN, outcome: 'done' })).rejects.toThrow(NO_ITEM_ID);
    await expect(run('completeQueueItem', c, key, { queueItemId: '../machines', lockToken: TOKEN, outcome: 'done' })).rejects.toThrow("Item ID must be the id of a queue item");
    expect(c.seen).toEqual([]);
  });
});

describe('a complete or an extend whose answer is lost, or answered with a server error, is sent again', () => {
  // A clock that only the waits move: each wait is recorded and moves it on.
  const client = async (c: FakeQueueControl, key: string, waits: number[]): Promise<QueueClient> => {
    const protocol = await loadControlProtocol();
    let t = 0;
    const sleep = async (ms: number) => {
      waits.push(ms);
      t += ms;
    };
    return { endpoint: rpaControlConfig(c.credential(key), protocol, RPA_QUEUE), protocol, options: { random: () => 0.5, now: () => t, sleep } };
  };
  const doneState = ok({ id: ITEM, status: 'done', final: true, attempt: 1 });
  const complete = async (c: FakeQueueControl, waits: number[]) => completeQueueItem(await client(c, newClientKey(), waits), ITEM, { lockToken: TOKEN, outcome: 'done' });

  it('a complete answered 500 internal_error twice, then 200, gives the item: sent 3 times, the backoff between', async () => {
    const waits: number[] = [];
    const c = await control((_, n) => (n <= 2 ? refusedWith(500, 'internal_error') : doneState));
    expect(await complete(c, waits)).toEqual({ id: ITEM, status: 'done', final: true, attempt: 1 });
    expect(c.seen.map((s) => s.text)).toEqual(Array.from({ length: 3 }, () => c.seen[0].text));
    // The protocol's backoff with random 0.5: half of 1 s, then half of 2 s.
    expect(waits).toEqual([500, 1000]);
  });

  it('a proxy\'s 5xx page is sent again too; a 429 is not', async () => {
    const waits: number[] = [];
    const proxied = await control((_, n) => (n === 1 ? { status: 502, body: '<html>Bad Gateway</html>' } : doneState));
    expect(await complete(proxied, waits)).toMatchObject({ status: 'done' });
    expect(proxied.seen).toHaveLength(2);
    const limited = await control(() => refusedWith(429, 'rate_limited', 'x', { 'retry-after': '1' }));
    await expect(complete(limited, [])).rejects.toMatchObject({ code: 'rate_limited' });
    expect(limited.seen).toHaveLength(1);
  });

  it(`a server error that lasts is thrown as it is (not outcome_unknown) once the next wait would end ${RPA_CONTROL_LEADER_WAIT_MS / 1000} s after the first try`, async () => {
    const waits: number[] = [];
    const c = await control(() => refusedWith(500, 'internal_error'));
    const p = complete(c, waits);
    await expect(p).rejects.toMatchObject({ code: 'internal_error', transient: true });
    // 500 + 1,000 + 2,000 + 4,000 = 7,500 ms waited; the next, 8,000, would end at 15,500.
    expect(waits).toEqual([500, 1000, 2000, 4000]);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(RPA_CONTROL_LEADER_WAIT_MS);
    expect(c.seen).toHaveLength(5);
  });

  it('the answer\'s Retry-After is the floor of the wait', async () => {
    const waits: number[] = [];
    const c = await control((_, n) => (n === 1 ? refusedWith(500, 'internal_error', 'x', { 'retry-after': '3' }) : doneState));
    await complete(c, waits);
    // 3 s asked is more than the backoff's 500 ms: 3 s plus the jitter (random 0.5 of half of it).
    expect(waits).toEqual([3750]);
  });

  it('lock_lost on the first send stays lock_lost and is not sent again', async () => {
    const waits: number[] = [];
    const c = await control(() => refusedWith(409, 'lock_lost'));
    await expect(complete(c, waits)).rejects.toMatchObject({ code: 'lock_lost' });
    expect([c.seen.length, waits]).toEqual([1, []]);
  });

  it('a complete whose answer was lost, then lock_lost to the repeat: outcome_unknown, never lock_lost', async () => {
    const waits: number[] = [];
    const c = await control((_, n) => (n === 1 ? 'drop' : refusedWith(409, 'lock_lost')));
    const p = complete(c, waits);
    await expect(p).rejects.toMatchObject({ code: QUEUE_NODE_CODES.outcomeUnknown, transient: false });
    await expect(p).rejects.toThrow(`RPA Queue answered lock_lost when the complete of queue item ${ITEM} was sent again`);
    expect(c.seen).toHaveLength(2);
  });

  it('a complete answered 500, then lock_lost to the repeat: outcome_unknown, with what to do, through the operation too', async () => {
    const waits: number[] = [];
    const c = await control((_, n) => (n === 1 ? refusedWith(500, 'internal_error') : refusedWith(409, 'lock_lost')));
    await expect(complete(c, waits)).rejects.toMatchObject({ code: QUEUE_NODE_CODES.outcomeUnknown });
    expect(c.seen).toHaveLength(2);
    // Through the operation the wait is a real one: up to 1 s.
    const again = await control((_, n) => (n === 1 ? refusedWith(500, 'internal_error') : refusedWith(409, 'lock_lost')));
    const [out] = await run('completeQueueItem', again, newClientKey(), { ...held, outcome: 'system', errorText: 'x', submitted: false }, { continueOnFail: true });
    expect(out[0].json.details).toMatchObject({ code: QUEUE_NODE_CODES.outcomeUnknown, guidance: OUTCOME_UNKNOWN_QUEUE_GUIDANCE, itemId: ITEM });
    expect(JSON.stringify(out)).not.toContain(SERVER_TEXT);
  });

  it('an extend answered 500 is sent again; a lock_lost to its repeat stays lock_lost (the lock is gone either way)', async () => {
    const waits: number[] = [];
    const state = ok({ id: ITEM, status: 'in_progress', final: false, attempt: 1, lockedUntil: at('2026-12-03T10:25:00Z'), lockSeconds: 600 });
    const c = await control((_, n) => (n === 1 ? refusedWith(500, 'internal_error') : state));
    expect(await extendQueueItem(await client(c, newClientKey(), waits), ITEM, TOKEN, 600)).toMatchObject({ lockSeconds: 600 });
    expect([c.seen.length, waits]).toEqual([2, [500]]);
    const gone = await control((_, n) => (n === 1 ? refusedWith(500, 'internal_error') : refusedWith(409, 'lock_lost')));
    await expect(extendQueueItem(await client(gone, newClientKey(), []), ITEM, TOKEN, 600)).rejects.toMatchObject({ code: 'lock_lost' });
    expect(gone.seen).toHaveLength(2);
  });

  it('a defer answered 500 is sent once', async () => {
    const c = await control(() => refusedWith(500, 'internal_error'));
    const waits: number[] = [];
    await expect(deferQueueItem(await client(c, newClientKey(), waits), ITEM, TOKEN, '2026-12-10T09:00:00.000Z')).rejects.toMatchObject({ code: 'internal_error' });
    expect([c.seen.length, waits]).toEqual([1, []]);
  });

  it('a complete sent again after a lost answer is recorded once', async () => {
    const waits: number[] = [];
    const c = await control((_, n) => (n === 1 ? 'drop' : ok({ id: ITEM, status: 'done', final: true, attempt: 1 })));
    const state = await completeQueueItem(await client(c, newClientKey(), waits), ITEM, { lockToken: TOKEN, outcome: 'done' });
    expect(state).toEqual({ id: ITEM, status: 'done', final: true, attempt: 1 });
    expect(c.seen.map((s) => s.text)).toEqual([c.seen[0].text, c.seen[0].text]);
    expect(waits).toHaveLength(1);
  });

  it(`after ${QUEUE_RESEND_TRIES} tries with no answer the outcome is unknown`, async () => {
    const waits: number[] = [];
    const c = await control(() => 'drop');
    const p = completeQueueItem(await client(c, newClientKey(), waits), ITEM, { lockToken: TOKEN, outcome: 'done' });
    await expect(p).rejects.toBeInstanceOf(QueueError);
    await expect(p).rejects.toMatchObject({ code: QUEUE_NODE_CODES.outcomeUnknown, transient: false });
    await expect(p).rejects.toThrow(`RPA Queue did not answer ${QUEUE_RESEND_TRIES} tries to complete queue item ${ITEM}`);
    expect(c.seen).toHaveLength(QUEUE_RESEND_TRIES);
    expect(waits).toHaveLength(QUEUE_RESEND_TRIES - 1);
  });

  it('a refusal is not sent again', async () => {
    const waits: number[] = [];
    const c = await control(() => refusedWith(409, 'lock_lost'));
    await expect(extendQueueItem(await client(c, newClientKey(), waits), ITEM, TOKEN, 600)).rejects.toMatchObject({ code: 'lock_lost' });
    expect([c.seen.length, waits]).toEqual([1, []]);
  });
});

describe('an extend with a signal (Run Steps with Keep Queue Item Locked)', () => {
  /** A client with the real waits, as Run Steps has it. */
  const realClient = async (c: FakeQueueControl): Promise<QueueClient> => {
    const protocol = await loadControlProtocol();
    return { endpoint: rpaControlConfig(c.credential(newClientKey()), protocol, RPA_QUEUE), protocol };
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(done()).toBe(true);
  };

  it('ends its request at once when the signal aborts, and sends nothing again', async () => {
    const c = await control(() => 'hang');
    const stop = new AbortController();
    const p = extendQueueItem(await realClient(c), ITEM, TOKEN, 120, stop.signal);
    const settled = p.then(() => 'answered', () => 'ended');
    await until(() => c.seen.length === 1);
    const started = Date.now();
    stop.abort();
    expect(await settled).toBe('ended');
    // Long before the request's own time limit of 15 seconds.
    expect(Date.now() - started).toBeLessThan(5_000);
    await until(() => c.closedUnanswered === 1);
    expect(c.seen).toHaveLength(1);
    expect((await loadControlProtocol()).queue.parseExtend(c.seen[0].text)).toEqual({ lockToken: TOKEN, lockSeconds: 120 });
  });

  it('ends its wait before the next try at once when the signal aborts', async () => {
    const c = await control(() => refusedWith(500, 'internal_error'));
    const stop = new AbortController();
    const p = extendQueueItem(await realClient(c), ITEM, TOKEN, 120, stop.signal);
    const settled = p.then(() => 'answered', (e: unknown) => e);
    await until(() => c.seen.length === 1);
    stop.abort();
    expect(await settled).toBeInstanceOf(Error);
    await new Promise((r) => setTimeout(r, 1_200));
    expect(c.seen).toHaveLength(1);
  });

  it('a signal that never aborts changes nothing', async () => {
    const state = ok({ id: ITEM, status: 'in_progress', final: false, attempt: 1, lockedUntil: at('2026-12-03T10:02:00Z'), lockSeconds: 120 });
    const c = await control(() => state);
    expect(await extendQueueItem(await realClient(c), ITEM, TOKEN, 120, new AbortController().signal)).toMatchObject({ lockSeconds: 120 });
    expect(c.seen).toHaveLength(1);
  });
});

describe('Extend Queue Item Lock and Defer Queue Item', () => {
  it('Extend sends the lock token and the lock time, and gives the item as it is now', async () => {
    const c = await control(() => ok({ id: ITEM, status: 'in_progress', final: false, attempt: 1, lockedUntil: at('2026-12-03T10:25:00Z'), lockSeconds: 600 }));
    const [out] = await run('extendQueueItem', c, newClientKey(), { ...held, lockSeconds: 600 });
    const protocol = await loadControlProtocol();
    expect(c.seen[0].path).toBe(`/v1/items/${ITEM}/extend`);
    expect(protocol.queue.parseExtend(c.seen[0].text)).toEqual({ lockToken: TOKEN, lockSeconds: 600 });
    expect(out[0].json).toEqual({ id: ITEM, status: 'in_progress', final: false, attempt: 1, lockedUntil: at('2026-12-03T10:25:00Z'), lockSeconds: 600 });
  });

  it('Defer sends the lock token and the time in UTC, and is sent once', async () => {
    const c = await control(() => ok({ id: ITEM, status: 'deferred', final: false, attempt: 0, deferrals: 1, deferUntil: at('2026-12-10T09:00:00Z') }));
    const [out] = await run('deferQueueItem', c, newClientKey(), { ...held, deferUntil: '2026-12-10T10:00:00+01:00' });
    const protocol = await loadControlProtocol();
    expect(c.seen[0].path).toBe(`/v1/items/${ITEM}/defer`);
    expect(protocol.queue.parseDefer(c.seen[0].text)).toEqual({ lockToken: TOKEN, until: '2026-12-10T09:00:00.000Z' });
    expect(out[0].json).toMatchObject({ status: 'deferred', deferrals: 1, deferUntil: at('2026-12-10T09:00:00Z') });

    const lost = await control(() => 'drop');
    const [items] = await run('deferQueueItem', lost, newClientKey(), { ...held, deferUntil: '2026-12-10T09:00:00Z' }, { continueOnFail: true });
    expect(lost.seen).toHaveLength(1);
    expect(items[0].json.details).toMatchObject({ code: QUEUE_NODE_CODES.outcomeUnknown, itemId: ITEM });
  });

  it('Defer refuses a Defer Until that is not a date and time, before anything is sent', async () => {
    const c = await control(() => ok({}));
    await expect(run('deferQueueItem', c, newClientKey(), { ...held, deferUntil: 'next week' })).rejects.toThrow('Defer Until must be a date and time.');
    expect(c.seen).toEqual([]);
  });

  it('Send to Review After (Deferrals): sent as maxDeferrals; the output says what RPA Queue did, deferred or review', async () => {
    // One definition, its text naming RPA Queue.
    const fields = queueProperties.filter((p) => p.name === 'maxDeferrals');
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({
      displayName: 'Send to Review After (Deferrals)', type: 'number', default: 0, typeOptions: { minValue: 0, maxValue: MAX_DEFERRALS_FIELD, numberPrecision: 0 },
      displayOptions: { show: { operation: ['deferQueueItem'] } },
      description: 'When the item was deferred this often already, RPA Queue does not defer it again: it puts the item in review, where a person decides, with the reason that it was deferred too often, and gives its attempt back (nothing ran). 0: never.',
    });
    const protocol = await loadControlProtocol();
    expect(MAX_DEFERRALS_FIELD).toBe(protocol.queue.limits.maxDeferrals);
    // Below the limit: deferred.
    const deferred = await control(() => ok({ id: ITEM, status: 'deferred', final: false, attempt: 0, deferrals: 4, deferUntil: at('2026-12-10T09:00:00Z') }));
    const [first] = await run('deferQueueItem', deferred, newClientKey(), { ...held, deferUntil: '2026-12-10T09:00:00Z', maxDeferrals: 30 });
    expect(protocol.queue.parseDefer(deferred.seen[0].text)).toEqual({ lockToken: TOKEN, until: '2026-12-10T09:00:00.000Z', maxDeferrals: 30 });
    expect(first[0].json).toEqual({ id: ITEM, status: 'deferred', final: false, attempt: 0, deferrals: 4, deferUntil: at('2026-12-10T09:00:00Z') });
    // At the limit: RPA Queue put it in review, and the output says so; nothing fails.
    const review = await control(() => ok({ id: ITEM, status: 'review', final: true, attempt: 0, deferrals: 30 }));
    const [second] = await run('deferQueueItem', review, newClientKey(), { ...held, deferUntil: '2026-12-10T09:00:00Z', maxDeferrals: 30 });
    expect(second[0].json).toEqual({ id: ITEM, status: 'review', final: true, attempt: 0, deferrals: 30 });
    // 0 or empty: never, and no field is sent.
    for (const never of [0, '']) {
      const c = await control(() => ok({ id: ITEM, status: 'deferred', final: false, attempt: 0, deferrals: 31, deferUntil: at('2026-12-10T09:00:00Z') }));
      await run('deferQueueItem', c, newClientKey(), { ...held, deferUntil: '2026-12-10T09:00:00Z', maxDeferrals: never });
      expect(JSON.parse(c.seen[0].text)).not.toHaveProperty('maxDeferrals');
    }
    // Out of range: refused before anything is sent.
    for (const bad of [-1, MAX_DEFERRALS_FIELD + 1, 'many']) {
      const c = await control(() => ok({}));
      await expect(run('deferQueueItem', c, newClientKey(), { ...held, deferUntil: '2026-12-10T09:00:00Z', maxDeferrals: bad }))
        .rejects.toThrow('Send to Review After (Deferrals) must be a whole number from 0 (never) to 10,000.');
      expect(c.seen).toEqual([]);
    }
  });
});

describe('Get Queue Item', () => {
  const T = at('2026-12-03T09:30:00Z');
  /** Items as RPA Queue answers a read of one: by id (the path's last part), by reference (the query's). */
  const items = new Map<string, Record<string, unknown>>();
  const byReference = new Map<string, string>();
  const fake = { items, requests: [] as { method: string; path: string }[] };
  const reader: QueueHandler = (s) => {
    fake.requests.push({ method: s.method, path: s.path });
    const url = new URL(s.path, 'http://x');
    const payload = url.searchParams.get('payload') === 'true';
    const id = url.pathname.startsWith('/v1/items/') ? url.pathname.slice('/v1/items/'.length) : byReference.get(url.searchParams.get('reference') ?? '');
    const item = id === undefined ? undefined : items.get(id);
    if (!item) return refusedWith(404, 'not_found', 'There is no such item.');
    const { payload: body, ...rest } = item;
    return ok(payload ? { ...rest, payload: body } : rest);
  };
  const read = async (params: Parameters<typeof run>[3], over: { items?: INodeExecutionData[]; continueOnFail?: boolean } = {}) => {
    const c = await control(reader);
    return { c, out: await run('getQueueItem', c, newClientKey(), params, over) };
  };
  afterEach(() => {
    items.clear();
    byReference.clear();
    fake.requests.length = 0;
  });

  it('gets an item by id', async () => {
    fake.items.set('41', { id: '41', queue: 'web', status: 'done', final: true, attempt: 1, deferrals: 0, createdAt: T, updatedAt: T, result: { n: 1 } });
    const { out } = await read({ findBy: 'id', itemId: '41' });
    expect(out[0][0].json).toMatchObject({ id: '41', status: 'done', final: true, result: { n: 1 } });
    expect(fake.requests.at(-1)).toMatchObject({ method: 'GET', path: '/v1/items/41' });
  });

  it('gives the record as RPA Queue answered it, field for field, without the payload unless asked', async () => {
    const record = {
      id: '42', queue: 'Web', reference: 'INV-1001', status: 'review', final: true, attempt: 2, deferrals: 1, failureKind: 'system', reason: 'submitted',
      createdAt: T, updatedAt: at('2026-12-03T09:31:12Z'), result: { booked: 'B-9' }, error: 'the portal closed', payload: { order: 7 },
    };
    fake.items.set('42', record);
    const { c, out } = await read({ findBy: 'id', itemId: '42' });
    const { payload, ...rest } = record;
    expect(out[0][0].json).toEqual(rest);
    expect('payload' in out[0][0].json).toBe(false);
    expect(payload).toEqual({ order: 7 });
    expect(c.seen[0].authorization).toMatch(/^Bearer rpa_ck_/);
    expect(c.seen[0].text).toBe('');
  });

  it('encodes a reference and asks for the payload only when the option is on', async () => {
    await read({ findBy: 'reference', queue: 'Web', reference: 'a b/c?d&e=ü', queueOptions: { includePayload: true } }, { continueOnFail: true });
    expect(fake.requests.at(-1)?.path).toBe('/v1/queues/Web/items?reference=a%20b%2Fc%3Fd%26e%3D%C3%BC&payload=true');
    await read({ findBy: 'reference', queue: 'Web', reference: 'INV 1+2', queueOptions: { includePayload: false } }, { continueOnFail: true });
    expect(fake.requests.at(-1)?.path).toBe('/v1/queues/Web/items?reference=INV%201%2B2');
    await read({ findBy: 'id', itemId: '41', queueOptions: { includePayload: true } }, { continueOnFail: true });
    expect(fake.requests.at(-1)?.path).toBe('/v1/items/41?payload=true');
    // Every path the node sent is one the service's own parser reads back as what was asked.
    const protocol = await loadControlProtocol();
    const [path, query] = '/v1/queues/Web/items?reference=a%20b%2Fc%3Fd%26e%3D%C3%BC&payload=true'.split('?');
    expect(protocol.queue.parseItemRead(path, query)).toEqual({ queue: 'Web', reference: 'a b/c?d&e=ü', payload: true });
  });

  it('with Include Payload, the payload comes out as the service answered it', async () => {
    fake.items.set('43', { id: '43', queue: 'web', reference: 'INV-7', status: 'new', final: false, attempt: 0, deferrals: 0, createdAt: T, updatedAt: T, payload: { order: 7 } });
    byReference.set('INV-7', '43');
    const { out } = await read({ findBy: 'reference', queue: 'web', reference: 'INV-7', queueOptions: { includePayload: true } });
    expect(out[0][0].json).toEqual({ id: '43', queue: 'web', reference: 'INV-7', status: 'new', final: false, attempt: 0, deferrals: 0, createdAt: T, updatedAt: T, payload: { order: 7 } });
  });

  it('one output item per input item, paired', async () => {
    fake.items.set('1', { id: '1', queue: 'web', status: 'new', final: false, attempt: 0, deferrals: 0, createdAt: T, updatedAt: T });
    fake.items.set('2', { id: '2', queue: 'web', status: 'in_progress', final: false, attempt: 1, deferrals: 0, createdAt: T, updatedAt: T, lockedUntil: at('2026-12-03T09:45:00Z') });
    const { out } = await read((i: number) => ({ findBy: 'id', itemId: String(i + 1) }), { items: inputs(2) });
    expect(out[0].map((o) => [o.json.id, o.json.status, o.pairedItem])).toEqual([['1', 'new', [{ item: 0 }]], ['2', 'in_progress', [{ item: 1 }]]]);
    expect(out[0][1].json.lockedUntil).toBe(at('2026-12-03T09:45:00Z'));
  });

  it('passes on a status or failure kind this node does not know', async () => {
    fake.items.set('44', { id: '44', queue: 'web', status: 'archived', final: true, attempt: 3, deferrals: 0, failureKind: 'policy', createdAt: T, updatedAt: T });
    const { out } = await read({ findBy: 'id', itemId: '44' });
    expect(out[0][0].json).toMatchObject({ status: 'archived', final: true, failureKind: 'policy' });
  });

  it('gives an error item with code not_found for no such item', async () => {
    const { c, out } = await read({ findBy: 'id', itemId: '999' }, { continueOnFail: true });
    expect(out[0]).toHaveLength(1);
    expect(out[0][0].json).toEqual({
      error: `not_found: ${noSuchQueueItem(c.url, { id: '999' }, RPA_QUEUE)}`,
      message: noSuchQueueItem(c.url, { id: '999' }, RPA_QUEUE),
      details: { code: 'not_found', message: noSuchQueueItem(c.url, { id: '999' }, RPA_QUEUE), guidance: '', itemId: '999' },
    });
    expect(out[0][0].pairedItem).toEqual([{ item: 0 }]);
    expect(noSuchQueueItem(c.url, { id: '999' }, RPA_QUEUE)).toBe(`RPA Queue at ${c.url} has no queue item 999 in the queues the client key names (not_found).`);
    // By reference: the queue is named, the reference is not.
    const [items2] = await run('getQueueItem', c, newClientKey(), { findBy: 'reference', queue: 'web', reference: 'INV-404' }, { continueOnFail: true });
    expect(items2[0].json.details).toMatchObject({ code: 'not_found', queue: 'web' });
    expect(String(items2[0].json.message)).toBe(`RPA Queue at ${c.url} has no item with this reference in queue web (not_found).`);
    expect(JSON.stringify([out, items2])).not.toContain('There is no such item.');
    expect(JSON.stringify(items2)).not.toContain('INV-404');
    // Without Continue On Fail, the execution stops with the same message and code.
    const p = run('getQueueItem', c, newClientKey(), { findBy: 'id', itemId: '999' });
    await expect(p).rejects.toThrow(`not_found: ${noSuchQueueItem(c.url, { id: '999' }, RPA_QUEUE)}`);
    await expect(p).rejects.toMatchObject({ context: { code: 'not_found', itemId: '999' } });
  });

  it('a queue the key does not name is forbidden, as an add there', async () => {
    const c = await control(() => refusedWith(403, 'forbidden'));
    const [out] = await run('getQueueItem', c, newClientKey(), { findBy: 'reference', queue: 'payroll', reference: 'INV-1' }, { continueOnFail: true });
    expect(out[0].json.details).toMatchObject({ code: 'forbidden', queue: 'payroll' });
    expect(String(out[0].json.message)).toBe(`RPA Queue at ${c.url} refused queue payroll (forbidden): the client key does not name this queue, or the queue does not exist. Ask an RPA Queue administrator to add the queue to the key's list of queues.`);
    expect(JSON.stringify(out)).not.toContain(SERVER_TEXT);
  });

  it('asks again when a standby answers', async () => {
    const record = { id: '41', queue: 'web', status: 'done', final: true, attempt: 1, deferrals: 0, createdAt: T, updatedAt: T };
    const c = await control((_, n) => (n === 1 ? refusedWith(503, 'not_leader', 'x', { 'retry-after': '0' }) : ok(record)));
    const [out] = await run('getQueueItem', c, newClientKey(), { findBy: 'id', itemId: '41' });
    expect(c.seen.map((s) => [s.method, s.path])).toEqual([['GET', '/v1/items/41'], ['GET', '/v1/items/41']]);
    expect(out).toHaveLength(1);
    expect(out[0].json).toEqual(record);
  });

  it('refuses what RPA Queue would refuse before anything is sent: no id, no queue, no reference, a reference over 256 characters, an id that is not one', async () => {
    const c = await control(reader);
    const key = newClientKey();
    await expect(run('getQueueItem', c, key, { findBy: 'id', itemId: '' })).rejects.toThrow(NO_LOOKUP_ITEM_ID);
    await expect(run('getQueueItem', c, key, { findBy: 'id', itemId: '  ' })).rejects.toThrow(NO_LOOKUP_ITEM_ID);
    await expect(run('getQueueItem', c, key, { findBy: 'id', itemId: '../machines' })).rejects.toThrow('Item ID must be the id of a queue item');
    await expect(run('getQueueItem', c, key, { findBy: 'id', itemId: '41?payload=true' })).rejects.toThrow('Item ID must be the id of a queue item');
    await expect(run('getQueueItem', c, key, { findBy: 'reference', queue: '', reference: 'INV-1' })).rejects.toThrow(NO_QUEUE);
    await expect(run('getQueueItem', c, key, { findBy: 'reference', queue: 'not a queue!', reference: 'INV-1' })).rejects.toThrow('Queue must be a queue name');
    await expect(run('getQueueItem', c, key, { findBy: 'reference', queue: 'web', reference: '' })).rejects.toThrow(NO_LOOKUP_REFERENCE);
    await expect(run('getQueueItem', c, key, { findBy: 'reference', queue: 'web', reference: 'r'.repeat(257) })).rejects.toThrow('Reference must be 1 to 256 characters');
    await expect(run('getQueueItem', c, key, { findBy: 'reference', queue: 'web', reference: 'a\nb' })).rejects.toThrow('Reference must be 1 to 256 characters');
    await expect(run('getQueueItem', c, key, { findBy: 'reference', queue: 'web', reference: 'a\ud800b' })).rejects.toThrow('Reference must be 1 to 256 characters');
    const [errors] = await run('getQueueItem', c, key, { findBy: 'id', itemId: '' }, { continueOnFail: true });
    expect(errors[0].json).toMatchObject({ details: { configError: true } });
    expect(c.seen).toEqual([]);
    expect(NO_LOOKUP_ITEM_ID).not.toContain('RPA Queue Trigger');
    // A reference of 256 characters is sent.
    await expect(run('getQueueItem', c, key, { findBy: 'reference', queue: 'web', reference: 'r'.repeat(256) })).rejects.toThrow('not_found');
    expect(c.seen).toHaveLength(1);
  });

  it('an answer that is not an item of RPA Queue\'s is not trusted, and its text is never shown', async () => {
    const T2 = T;
    for (const body of [
      `<html>${SERVER_TEXT}</html>`,
      { id: '41', queue: 'web', status: 'done', attempt: 1, deferrals: 0, createdAt: T2, updatedAt: T2 },
      { id: '41', queue: 'web', status: 'done', final: 'true', attempt: 1, deferrals: 0, createdAt: T2, updatedAt: T2 },
      { id: '41', queue: 'web', status: 'Done!', final: true, attempt: 1, deferrals: 0, createdAt: T2, updatedAt: T2 },
      { id: '41', queue: 'web', status: 'done', final: true, attempt: -1, deferrals: 0, createdAt: T2, updatedAt: T2 },
      { id: '41', queue: 'web', status: 'done', final: true, attempt: 1, deferrals: 0, createdAt: 'yesterday', updatedAt: T2 },
      { id: '41', queue: 'web', status: 'done', final: true, attempt: 1, deferrals: 0, createdAt: T2, updatedAt: T2, error: 7 },
      { id: '7', queue: 'web', status: 'done', final: true, attempt: 1, deferrals: 0, createdAt: T2, updatedAt: T2 },
      [SERVER_TEXT],
    ]) {
      const c = await control(() => ({ status: 200, body }));
      const p = run('getQueueItem', c, newClientKey(), { findBy: 'id', itemId: '41' });
      await expect(p, JSON.stringify(body)).rejects.toThrow(`not_rpa_control: The service at ${c.url} did not answer as RPA Queue`);
      await expect(p).rejects.not.toThrow(SERVER_TEXT);
    }
    // Asked with the payload, an answer without one is not the service's either.
    const c = await control(() => ok({ id: '41', queue: 'web', status: 'done', final: true, attempt: 1, deferrals: 0, createdAt: T2, updatedAt: T2 }));
    await expect(run('getQueueItem', c, newClientKey(), { findBy: 'id', itemId: '41', queueOptions: { includePayload: true } })).rejects.toThrow('not_rpa_control');
  });

  it('the fields: Find By, an Item ID with no default, Queue and Reference by reference, and Include Payload off, which says the read is recorded', () => {
    const shown = (p: { displayOptions?: { show?: Record<string, unknown> } }) => p.displayOptions?.show?.operation as string[] | undefined;
    const findBy = queueProperties.find((p) => p.name === 'findBy');
    expect(findBy).toMatchObject({ displayName: 'Find By', type: 'options', default: 'reference', displayOptions: { show: { operation: ['getQueueItem'] } } });
    expect((findBy?.options as { value: string }[]).map((o) => o.value)).toEqual(['reference', 'id']);
    const itemId = queueProperties.filter((p) => p.name === 'itemId');
    expect(itemId).toHaveLength(1);
    expect(itemId[0]).toMatchObject({ displayName: 'Item ID', type: 'string', default: '', required: true, displayOptions: { show: { operation: ['getQueueItem'], findBy: ['id'] } } });
    expect(JSON.stringify(itemId[0])).not.toContain('RPA Queue Trigger');
    const queue = queueProperties.find((p) => p.name === 'queue');
    expect(shown(queue!)).toEqual(['addQueueItems', 'getNextQueueItem', 'getQueueItem']);
    expect(queue?.displayOptions?.hide).toEqual({ findBy: ['id'] });
    const references = queueProperties.filter((p) => p.name === 'reference');
    expect(references).toHaveLength(1);
    expect(references[0].displayOptions).toEqual({ show: { operation: ['addQueueItems', 'getQueueItem'] }, hide: { findBy: ['id'] } });
    expect(references[0].description).toContain('Get Queue Item finds the item by it.');
    const options = queueProperties.find((p) => p.name === 'queueOptions');
    expect(shown(options!)).toEqual(['addQueueItems', 'getQueueItem']);
    const entries = (options?.options ?? []) as { name: string; displayOptions?: { show?: Record<string, unknown> }; default?: unknown; description?: string; displayName?: string }[];
    expect(entries.map((o) => [o.name, o.displayOptions?.show?.['/operation']])).toEqual([['priority', ['addQueueItems']], ['deferUntil', ['addQueueItems']], ['includePayload', ['getQueueItem']]]);
    const include = entries.find((o) => o.name === 'includePayload');
    expect(include).toMatchObject({ displayName: 'Include Payload', type: 'boolean', default: false, description: INCLUDE_PAYLOAD_DESCRIPTION });
    expect(INCLUDE_PAYLOAD_DESCRIPTION).toContain("The read is recorded in RPA Queue's audit trail.");
  });

  it('as n8n reads a saved node: Queue and Reference on Add Queue Items and on Get Queue Item by reference, Item ID only by id', () => {
    const d = new Playwright().description;
    const fields = (parameters: Record<string, unknown>) => {
      const n = { id: 'n1', name: 'RPA', type: 'n8n-nodes-rpa.playwright', typeVersion: d.version as number, position: [0, 0] as [number, number], parameters: parameters as INodeParameters };
      const run = NodeHelpers.getNodeParameters(d.properties, n.parameters, true, false, n, d) ?? {};
      return ['queue', 'reference', 'findBy', 'itemId', 'queueOptions'].filter((name) => name in run);
    };
    expect(fields({ operation: 'addQueueItems' })).toEqual(['queue', 'reference', 'queueOptions']);
    expect(fields({ operation: 'getNextQueueItem' })).toEqual(['queue']);
    expect(fields({ operation: 'getQueueItem' })).toEqual(['queue', 'reference', 'findBy', 'queueOptions']);
    expect(fields({ operation: 'getQueueItem', findBy: 'reference' })).toEqual(['queue', 'reference', 'findBy', 'queueOptions']);
    expect(fields({ operation: 'getQueueItem', findBy: 'id' })).toEqual(['findBy', 'itemId', 'queueOptions']);
    expect(fields({ operation: 'completeQueueItem' })).toEqual([]);
  });

  it('the two wait settings say that bursts of work belong in a work queue, in the same words', () => {
    expect(BURSTS_BELONG_IN_A_QUEUE).toBe("Work that arrives in bursts, or more work than the bots can take at once, belongs in a work queue: a waiting run holds an n8n execution and the caller's connection.");
    const waitForSession = (optionsProperty.options as { name: string; description?: string }[]).find((o) => o.name === 'waitForSession');
    const waitForMachine = desktopConnectionProperties.find((p) => p.name === 'waitForMachine');
    expect(waitForSession?.description?.endsWith(` ${BURSTS_BELONG_IN_A_QUEUE}`)).toBe(true);
    expect(waitForMachine?.description?.endsWith(` ${BURSTS_BELONG_IN_A_QUEUE}`)).toBe(true);
  });
});

describe('the instance policy decides first', () => {
  it('an address services.queue does not list is refused before anything connects, for every queue operation', async () => {
    const c = await control(() => ok({ items: [] }));
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, services: { queue: [{ url: 'https://queue.example.com' }] } }));
    const params: Record<QueueOperation, Record<string, unknown>> = {
      addQueueItems: { queue: 'invoices', payload: '{}' },
      getNextQueueItem: { queue: 'invoices' },
      completeQueueItem: { ...held, outcome: 'done' },
      extendQueueItem: { ...held, lockSeconds: 600 },
      deferQueueItem: { ...held, deferUntil: '2026-12-10T09:00:00Z' },
      getQueueItem: { findBy: 'id', itemId: '41' },
    };
    for (const op of QUEUE_OPERATIONS) {
      await expect(run(op, c, newClientKey(), params[op])).rejects.toThrow(
        `instance policy: the RPA Queue credential's address ${c.url} is not one of the services.queue addresses this n8n instance allows. Use an RPA Queue credential for an allowed address, or ask the n8n administrator.`,
      );
      const [items] = await run(op, c, newClientKey(), params[op], { items: inputs(2), continueOnFail: true });
      expect(items.map((i) => (i.json.details as IDataObject).configError)).toEqual([true, true]);
    }
    expect(c.seen).toEqual([]);
  });
});
