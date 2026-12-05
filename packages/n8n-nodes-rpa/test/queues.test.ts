// The work queue operations of the RPA node: Add Queue Items, Get Next Queue Item, Complete Queue Item, Extend Queue
// Item Lock and Defer Queue Item, against a stand-in RPA Control over http on 127.0.0.1. Every body the node sends is
// read back with RPA Control's own parsers (its protocol module), so a body RPA Control would refuse fails here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { DISPATCH } from '../nodes/Playwright/Playwright.node.js';
import { loadControlProtocol, RPA_CONTROL_LEADER_WAIT_MS, rpaControlConfig } from '../nodes/Playwright/control.js';
import { MAX_DEFERRALS_FIELD, PAYLOAD_HINT, QUEUE_OPERATIONS, queueProperties, SUBMITTED_DEFAULT, SUBMITTED_RULE, COMPLETE_EVERY_ITEM, type QueueOperation } from '../nodes/Playwright/description/queues.js';
import {
  executeQueueOperation, MAX_DEFERRALS_IGNORED, NO_ITEM_ID, NO_LOCK_TOKEN, OUTCOME_UNKNOWN_QUEUE_GUIDANCE, QUEUES_NEED_CONTROL_CREDENTIAL,
} from '../nodes/Playwright/operations/queues.js';
import {
  completeQueueItem, deferQueueItem, extendQueueItem, LOCK_LOST_QUEUE_GUIDANCE, lockLost, QUEUE_NODE_CODES, QUEUE_RESEND_TRIES, QueueError, watcherOf, type QueueClient,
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

const SERVER_TEXT = 'RPA Control text that the node must not show';

/** Runs a queue operation as the node would, with the RPA Control credential of `c` unless `credential` is null. */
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
    harness({ params: all, ...(c ? { credentials: { rpaControlApi: c.credential(key) } } : {}), items: over.items, continueOnFail: over.continueOnFail ?? false }),
    operation,
  );
}
const inputs = (n: number): INodeExecutionData[] => Array.from({ length: n }, (_, i) => ({ json: { row: i } }));
const ITEM = 'item_01';
const TOKEN = 'tok_item_01';
const held = { queueItemId: ITEM, lockToken: TOKEN };

describe('the queue operations are operations of the RPA node', () => {
  it('each runs through the node\'s dispatch', () => {
    expect(QUEUE_OPERATIONS).toEqual(['addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'extendQueueItem', 'deferQueueItem']);
    for (const op of QUEUE_OPERATIONS) expect(Object.keys(DISPATCH)).toContain(op);
  });

  it('the Payload says never to put a secret in it; the Result says it too', () => {
    const payload = queueProperties.find((p) => p.name === 'payload');
    expect(payload?.hint).toBe(PAYLOAD_HINT);
    expect(PAYLOAD_HINT).toMatch(/^Never put a secret \(a password, a token, a key\) in a payload/);
    expect(queueProperties.find((p) => p.name === 'result')?.description).toContain('Never put a secret in it.');
  });

  it('Complete Queue Item says every claimed item must reach it, and the rule of A Write May Have Gone Out', () => {
    const outcome = queueProperties.find((p) => p.name === 'outcome');
    expect(outcome?.description).toBe(COMPLETE_EVERY_ITEM);
    const submitted = queueProperties.find((p) => p.name === 'submitted');
    expect(submitted?.default).toBe(SUBMITTED_DEFAULT);
    expect(submitted?.description).toContain(SUBMITTED_RULE);
  });

  it('needs the RPA Control credential, before anything connects', async () => {
    await expect(run('getNextQueueItem', undefined, '', { queue: 'invoices' })).rejects.toThrow(QUEUES_NEED_CONTROL_CREDENTIAL);
  });

  it('sends the client key only to the address it is bound to: a key bound elsewhere is refused before anything connects', async () => {
    const c = await control(() => ok({ items: [] }));
    const key = newClientKey();
    const h = harness({ params: { operation: 'getNextQueueItem', queue: 'invoices' }, credentials: { rpaControlApi: { url: c.url, clientKey: `${key}@rpa.example.com` } } });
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

  it('a Defer Until in another zone is sent as RPA Control\'s time (UTC with milliseconds)', async () => {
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
  });

  it('403 forbidden names the queue, and nothing of RPA Control\'s own text', async () => {
    const c = await control(() => refusedWith(403, 'forbidden'));
    const p = run('addQueueItems', c, newClientKey(), { queue: 'payroll', payload: '{}' });
    await expect(p).rejects.toThrow(`forbidden: RPA Control at ${c.url} refused queue payroll (forbidden): the client key does not name this queue`);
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
      { id: 'a1', queue: 'invoices', reference: 'INV-a1', attempt: 1, lockToken: 'tok_a1', lockedUntil: at('2026-12-03T10:15:00Z'), lockSeconds: 900, payload: { invoice: 'INV-a1', amount: 12.5 } },
      { id: 'a2', queue: 'invoices', reference: null, attempt: 2, lockToken: 'tok_a2', lockedUntil: at('2026-12-03T10:15:00Z'), lockSeconds: 900, payload: { invoice: 'INV-a2', amount: 12.5 } },
    ]);
  });

  it('an item\'s deferrals come out after its attempt, as RPA Control sends them; an RPA Control older than the count sends none', async () => {
    const c = await control(() => ok({ items: [claimed('d1', { deferrals: 30 }), claimed('d2', { deferrals: 0 }), claimed('d3')] }));
    const [out] = await run('getNextQueueItem', c, newClientKey(), { queue: 'invoices', maxItems: 3 });
    expect(out.map((o) => o.json.deferrals)).toEqual([30, 0, undefined]);
    expect(Object.keys(out[0].json).slice(0, 5)).toEqual(['id', 'queue', 'reference', 'attempt', 'deferrals']);
    expect(out[2].json).not.toHaveProperty('deferrals');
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

  it('asks again while RPA Control\'s replicas change over (503 not_leader), then claims', async () => {
    const c = await control((_, n) => (n === 1 ? refusedWith(503, 'not_leader', 'x', { 'retry-after': '0' }) : ok({ items: [claimed('b1')] })));
    const [out] = await run('getNextQueueItem', c, newClientKey(), { queue: 'invoices' });
    expect(c.seen).toHaveLength(2);
    expect(out.map((o) => o.json.id)).toEqual(['b1']);
  });

  it('does not follow a redirect: the address it points to sees nothing', async () => {
    const other = await control(() => ok({ items: [claimed('x1')] }));
    const c = await control(() => ({ status: 302, body: '', headers: { location: `${other.url}/v1/queues/invoices/next` } }));
    await expect(run('getNextQueueItem', c, newClientKey(), { queue: 'invoices' })).rejects.toThrow(`The service at ${c.url} did not answer as RPA Control (no redirect is followed)`);
    expect(c.seen).toHaveLength(1);
    expect(other.seen).toEqual([]);
  });

  it('an answer that is not RPA Control\'s, or a refusal, never shows its text', async () => {
    const html = await control(() => ({ status: 200, body: `<html>${SERVER_TEXT}</html>` }));
    const p = run('getNextQueueItem', html, newClientKey(), { queue: 'invoices' });
    await expect(p).rejects.toThrow(`not_rpa_control: The service at ${html.url} did not answer as RPA Control`);
    await expect(p).rejects.not.toThrow(SERVER_TEXT);
    const bad = await control(() => refusedWith(400, 'invalid_message'));
    const [out] = await run('getNextQueueItem', bad, newClientKey(), { queue: 'invoices' }, { continueOnFail: true });
    expect(out[0].json.details).toMatchObject({ code: 'invalid_message', queue: 'invoices' });
    expect(JSON.stringify(out)).not.toContain(SERVER_TEXT);
  });
});

describe('Complete Queue Item', () => {
  const done = (s: { body: unknown }) => ok({ id: ITEM, status: (s.body as { outcome: string }).outcome === 'done' ? 'done' : 'failed', attempt: 1 });

  it('records Done with the item\'s lock token and its result', async () => {
    const key = newClientKey();
    const c = await control(done);
    const [out] = await run('completeQueueItem', c, key, { ...held, outcome: 'done', result: '{"paid": true}' });
    const protocol = await loadControlProtocol();
    expect([c.seen[0].path, c.seen[0].authorization]).toEqual([`/v1/items/${ITEM}/complete`, `Bearer ${key}`]);
    expect(protocol.queue.parseComplete(c.seen[0].text)).toEqual({ lockToken: TOKEN, outcome: 'done', result: { paid: true } });
    expect(out.map((o) => o.json)).toEqual([{ id: ITEM, status: 'done', attempt: 1 }]);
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

  it('cuts the error text at RPA Control\'s length and drops U+0000, never refusing it', async () => {
    const c = await control(done);
    await run('completeQueueItem', c, newClientKey(), { ...held, outcome: 'system', errorText: `a\u0000b${'x'.repeat(9000)}`, submitted: false });
    const error = (c.seen[0].body as { error: string }).error;
    expect(error).toHaveLength(8192);
    expect(error.startsWith('abx')).toBe(true);
  });

  it('passes on a status or failure kind this version does not know', async () => {
    const c = await control(() => ok({ id: ITEM, status: 'archived', failureKind: 'policy', attempt: 3 }));
    const [out] = await run('completeQueueItem', c, newClientKey(), { ...held, outcome: 'business', errorText: 'x' });
    expect(out[0].json).toEqual({ id: ITEM, status: 'archived', failureKind: 'policy', attempt: 3 });
  });

  it('lock_lost is its own error: what it means and what to do, never the service\'s text', async () => {
    const c = await control(() => refusedWith(409, 'lock_lost'));
    const p = run('completeQueueItem', c, newClientKey(), { ...held, outcome: 'done' });
    await expect(p).rejects.toThrow(`lock_lost: ${lockLost(ITEM, 'Complete Queue Item')}`);
    await expect(p).rejects.toMatchObject({ description: LOCK_LOST_QUEUE_GUIDANCE, context: { code: 'lock_lost', itemId: ITEM } });
    const [out] = await run('completeQueueItem', c, newClientKey(), { ...held, outcome: 'done' }, { continueOnFail: true });
    expect(out[0].json).toEqual({
      error: `lock_lost: ${lockLost(ITEM, 'Complete Queue Item')}`,
      message: lockLost(ITEM, 'Complete Queue Item'),
      details: { code: 'lock_lost', message: lockLost(ITEM, 'Complete Queue Item'), guidance: LOCK_LOST_QUEUE_GUIDANCE, itemId: ITEM },
    });
    expect(JSON.stringify(out)).not.toContain(SERVER_TEXT);
  });

  it('lock_lost names the operation that got it: Extend Queue Item Lock, Defer Queue Item', async () => {
    const c = await control(() => refusedWith(409, 'lock_lost'));
    await expect(run('extendQueueItem', c, newClientKey(), { ...held, lockSeconds: 600 })).rejects.toThrow(`lock_lost: ${lockLost(ITEM, 'Extend Queue Item Lock')}`);
    await expect(run('deferQueueItem', c, newClientKey(), { ...held, deferUntil: '2026-12-10T10:00:00Z' })).rejects.toThrow(`lock_lost: ${lockLost(ITEM, 'Defer Queue Item')}`);
    expect(lockLost(ITEM, 'Defer Queue Item')).toContain('its lock ran out before this Defer Queue Item reached RPA Control.');
  });

  it('refuses an item with no lock token (a test run\'s peeked item) or no id, before anything is sent', async () => {
    const c = await control(done);
    const key = newClientKey();
    for (const lockToken of ['', 'undefined', 'null']) {
      await expect(run('completeQueueItem', c, key, { queueItemId: ITEM, lockToken, outcome: 'done' })).rejects.toThrow(NO_LOCK_TOKEN);
    }
    await expect(run('completeQueueItem', c, key, { queueItemId: '', lockToken: TOKEN, outcome: 'done' })).rejects.toThrow(NO_ITEM_ID);
    await expect(run('completeQueueItem', c, key, { queueItemId: '../machines', lockToken: TOKEN, outcome: 'done' })).rejects.toThrow("Item ID must be RPA Control's id of a queue item");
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
    return { endpoint: rpaControlConfig(c.credential(key), protocol), protocol, options: { random: () => 0.5, now: () => t, sleep } };
  };
  const doneState = ok({ id: ITEM, status: 'done', attempt: 1 });
  const complete = async (c: FakeQueueControl, waits: number[]) => completeQueueItem(await client(c, newClientKey(), waits), ITEM, { lockToken: TOKEN, outcome: 'done' });

  it('a complete answered 500 internal_error twice, then 200, gives the item: sent 3 times, the backoff between', async () => {
    const waits: number[] = [];
    const c = await control((_, n) => (n <= 2 ? refusedWith(500, 'internal_error') : doneState));
    expect(await complete(c, waits)).toEqual({ id: ITEM, status: 'done', attempt: 1 });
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
    await expect(p).rejects.toThrow(`RPA Control answered lock_lost when the complete of queue item ${ITEM} was sent again`);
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
    const state = ok({ id: ITEM, status: 'in_progress', attempt: 1, lockedUntil: at('2026-12-03T10:25:00Z'), lockSeconds: 600 });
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
    const c = await control((_, n) => (n === 1 ? 'drop' : ok({ id: ITEM, status: 'done', attempt: 1 })));
    const state = await completeQueueItem(await client(c, newClientKey(), waits), ITEM, { lockToken: TOKEN, outcome: 'done' });
    expect(state).toEqual({ id: ITEM, status: 'done', attempt: 1 });
    expect(c.seen.map((s) => s.text)).toEqual([c.seen[0].text, c.seen[0].text]);
    expect(waits).toHaveLength(1);
  });

  it(`after ${QUEUE_RESEND_TRIES} tries with no answer the outcome is unknown`, async () => {
    const waits: number[] = [];
    const c = await control(() => 'drop');
    const p = completeQueueItem(await client(c, newClientKey(), waits), ITEM, { lockToken: TOKEN, outcome: 'done' });
    await expect(p).rejects.toBeInstanceOf(QueueError);
    await expect(p).rejects.toMatchObject({ code: QUEUE_NODE_CODES.outcomeUnknown, transient: false });
    await expect(p).rejects.toThrow(`RPA Control did not answer ${QUEUE_RESEND_TRIES} tries to complete queue item ${ITEM}`);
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

describe('Extend Queue Item Lock and Defer Queue Item', () => {
  it('Extend sends the lock token and the lock time, and gives the item as it is now', async () => {
    const c = await control(() => ok({ id: ITEM, status: 'in_progress', attempt: 1, lockedUntil: at('2026-12-03T10:25:00Z'), lockSeconds: 600 }));
    const [out] = await run('extendQueueItem', c, newClientKey(), { ...held, lockSeconds: 600 });
    const protocol = await loadControlProtocol();
    expect(c.seen[0].path).toBe(`/v1/items/${ITEM}/extend`);
    expect(protocol.queue.parseExtend(c.seen[0].text)).toEqual({ lockToken: TOKEN, lockSeconds: 600 });
    expect(out[0].json).toEqual({ id: ITEM, status: 'in_progress', attempt: 1, lockedUntil: at('2026-12-03T10:25:00Z'), lockSeconds: 600 });
  });

  it('Defer sends the lock token and the time in UTC, and is sent once', async () => {
    const c = await control(() => ok({ id: ITEM, status: 'deferred', attempt: 0, deferrals: 1, deferUntil: at('2026-12-10T09:00:00Z') }));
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

  it('Send to Review After (Deferrals): sent as maxDeferrals; the output says what RPA Control did, deferred or review', async () => {
    // One definition per version: before 2.1 its text names RPA Control, from 2.1 RPA Queue. Name, type, default and
    // limits are the same in both, so a stored value means the same on every version.
    const fields = queueProperties.filter((p) => p.name === 'maxDeferrals');
    expect(fields).toHaveLength(2);
    for (const field of fields) {
      expect(field).toMatchObject({ displayName: 'Send to Review After (Deferrals)', type: 'number', default: 0, typeOptions: { minValue: 0, maxValue: MAX_DEFERRALS_FIELD, numberPrecision: 0 } });
    }
    expect(fields.map((f) => f.displayOptions)).toEqual([
      { show: { operation: ['deferQueueItem'], '@version': [{ _cnd: { lt: 2.1 } }] } },
      { show: { operation: ['deferQueueItem'], '@version': [{ _cnd: { gte: 2.1 } }] } },
    ]);
    expect(fields.map((f) => f.description)).toEqual([
      'When the item was deferred this often already, RPA Control does not defer it again: it puts the item in review, where a person decides, with the reason that it was deferred too often, and gives its attempt back (nothing ran). 0: never. Needs RPA Control of this version or later.',
      'When the item was deferred this often already, RPA Queue does not defer it again: it puts the item in review, where a person decides, with the reason that it was deferred too often, and gives its attempt back (nothing ran). 0: never.',
    ]);
    const protocol = await loadControlProtocol();
    expect(MAX_DEFERRALS_FIELD).toBe(protocol.queue.limits.maxDeferrals);
    // Below the limit: deferred.
    const deferred = await control(() => ok({ id: ITEM, status: 'deferred', attempt: 0, deferrals: 4, deferUntil: at('2026-12-10T09:00:00Z') }));
    const [first] = await run('deferQueueItem', deferred, newClientKey(), { ...held, deferUntil: '2026-12-10T09:00:00Z', maxDeferrals: 30 });
    expect(protocol.queue.parseDefer(deferred.seen[0].text)).toEqual({ lockToken: TOKEN, until: '2026-12-10T09:00:00.000Z', maxDeferrals: 30 });
    expect(first[0].json).toEqual({ id: ITEM, status: 'deferred', attempt: 0, deferrals: 4, deferUntil: at('2026-12-10T09:00:00Z') });
    // At the limit: RPA Control put it in review, and the output says so; nothing fails.
    const review = await control(() => ok({ id: ITEM, status: 'review', attempt: 0, deferrals: 30 }));
    const [second] = await run('deferQueueItem', review, newClientKey(), { ...held, deferUntil: '2026-12-10T09:00:00Z', maxDeferrals: 30 });
    expect(second[0].json).toEqual({ id: ITEM, status: 'review', attempt: 0, deferrals: 30 });
    // 0 or empty: never, and no field is sent.
    for (const never of [0, '']) {
      const c = await control(() => ok({ id: ITEM, status: 'deferred', attempt: 0, deferrals: 31, deferUntil: at('2026-12-10T09:00:00Z') }));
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

  it('Send to Review After with an RPA Control older than the field: it deferred the item and ignored the field, and the node says to update RPA Control', async () => {
    // An older RPA Control ignores a field it does not know (its parser reads lockToken and until only), and its answer
    // has no deferrals: it is older than the count too.
    const old = await control(() => ok({ id: ITEM, status: 'deferred', attempt: 0, deferUntil: at('2026-12-10T09:00:00Z') }));
    await expect(run('deferQueueItem', old, newClientKey(), { ...held, deferUntil: '2026-12-10T09:00:00Z', maxDeferrals: 30 })).rejects.toThrow(MAX_DEFERRALS_IGNORED(ITEM));
    expect(old.seen).toHaveLength(1);
    expect(MAX_DEFERRALS_IGNORED(ITEM)).toBe(
      `RPA Control deferred queue item ${ITEM} but does not know Send to Review After (Deferrals): it is older than this node, so it will defer the item however often it is refused and never send it to review. Update RPA Control to the version of this node's package to use this field, or set the field to 0.`,
    );
    // Without the field, the same answer is a plain defer.
    const plain = await control(() => ok({ id: ITEM, status: 'deferred', attempt: 0, deferUntil: at('2026-12-10T09:00:00Z') }));
    const [out] = await run('deferQueueItem', plain, newClientKey(), { ...held, deferUntil: '2026-12-10T09:00:00Z' });
    expect(out[0].json).toEqual({ id: ITEM, status: 'deferred', attempt: 0, deferUntil: at('2026-12-10T09:00:00Z') });
  });
});

describe('the instance policy decides first', () => {
  it('an address services.control does not list is refused before anything connects, for every queue operation', async () => {
    const c = await control(() => ok({ items: [] }));
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, services: { control: [{ url: 'https://control.example.com' }] } }));
    const params: Record<QueueOperation, Record<string, unknown>> = {
      addQueueItems: { queue: 'invoices', payload: '{}' },
      getNextQueueItem: { queue: 'invoices' },
      completeQueueItem: { ...held, outcome: 'done' },
      extendQueueItem: { ...held, lockSeconds: 600 },
      deferQueueItem: { ...held, deferUntil: '2026-12-10T09:00:00Z' },
    };
    for (const op of QUEUE_OPERATIONS) {
      await expect(run(op, c, newClientKey(), params[op])).rejects.toThrow(`instance policy: the RPA Control credential's address ${c.url} is not one of the services.control addresses`);
      const [items] = await run(op, c, newClientKey(), params[op], { items: inputs(2), continueOnFail: true });
      expect(items.map((i) => (i.json.details as IDataObject).configError)).toEqual([true, true]);
    }
    expect(c.seen).toEqual([]);
  });
});
