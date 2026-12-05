// List Review Items: the operation reads RPA Control's review list (GET /v1/review) with the client key of the RPA
// Control credential and outputs one item per work queue item in review; the service decides which queues a key sees.
// A stand-in RPA Control over http on 127.0.0.1 that answers by the key it is given.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeHelpers, type ICredentialDataDecryptedObject } from 'n8n-workflow';
import { Playwright, DISPATCH } from '../nodes/Playwright/Playwright.node.js';
import { OPERATION_OPTIONS, RPA_CONTROL_OPERATIONS } from '../nodes/Playwright/description/index.js';
import { CONTROL_REVIEW_FIELDS, loadControlProtocol } from '../nodes/Playwright/control.js';
import { executeListReviewItems, LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL } from '../nodes/Playwright/operations/listReviewItems.js';
import { harness } from './harness.js';

const newKey = () => `rpa_ck_${randomBytes(32).toString('base64url')}`;

interface Item { queue: string; id: string; reference?: string; attempt: number; deferrals?: number; reason: string; since: string }
const item = (id: string, over: Partial<Item> = {}): Item => ({ queue: 'invoices', id, reference: `INV-${id}`, attempt: 2, reason: 'lock_expired', since: '2026-12-03T09:30:00.000Z', ...over });

interface Seen { method: string; path: string; authorization?: string }
type Reply = { status: number; body: unknown; headers?: Record<string, string> };

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await stop?.();
  stop = undefined;
});

/** RPA Control's review list: a key sees the items in review of its queues (`keys`), any other key is refused. */
async function fakeControl(keys: Record<string, { items: unknown[]; total: number }>, override?: (n: number) => Reply | undefined) {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push({ method: req.method ?? '', path: req.url ?? '', authorization: req.headers.authorization });
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));
    const forced = override?.(seen.length);
    if (forced) return send(forced.status, forced.body, forced.headers);
    if (req.url !== '/v1/review') return send(404, { error: 'not_found', message: 'There is nothing at this path on this listener.' });
    const key = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const list = keys[key];
    if (!list) return send(401, { error: 'unauthorized', message: 'The client key is not valid.' }, { 'www-authenticate': 'Bearer' });
    return send(200, list);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  stop = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return { seen, url: `http://127.0.0.1:${port}`, credential: (key: string) => ({ url: `http://127.0.0.1:${port}`, clientKey: `${key}@127.0.0.1:${port}` }) };
}

const run = (credential: ICredentialDataDecryptedObject | undefined, over: { continueOnFail?: boolean; items?: number } = {}) =>
  executeListReviewItems(harness({
    params: { operation: 'listReviewItems' }, ...(credential ? { credentials: { rpaControlApi: credential } } : {}), continueOnFail: over.continueOnFail ?? false,
    ...(over.items ? { items: Array.from({ length: over.items }, () => ({ json: {} })) } : {}),
  }));

describe('List Review Items', () => {
  it('is an operation of the node, after the work queue operations, that talks only to RPA Control and has no field of its own', () => {
    const values = OPERATION_OPTIONS.map((o) => o.value);
    expect(values.slice(-2)).toEqual(['deferQueueItem', 'listReviewItems']);
    expect(OPERATION_OPTIONS.find((o) => o.value === 'listReviewItems')).toEqual({
      name: 'List Review Items',
      value: 'listReviewItems',
      action: 'List the work queue items waiting for a person',
      description: "List the items in review of the work queues the RPA Control credential's client key names, where a person decides each: their queue, id, reference, attempt and why",
    });
    expect(RPA_CONTROL_OPERATIONS).toContain('listReviewItems');
    expect(Object.keys(DISPATCH)).toContain('listReviewItems');
    const d = new Playwright().description;
    // The only credential it shows, and no parameter but the operation (and the hidden ones every operation keeps).
    const shown = (d.credentials ?? []).filter((c) => NodeHelpers.displayParameter({ operation: 'listReviewItems' }, c, null, d)).map((c) => c.name);
    expect(shown).toEqual(['rpaControlApi']);
    const fields = d.properties.filter((p) => p.type !== 'hidden' && p.type !== 'notice' && NodeHelpers.displayParameter({ operation: 'listReviewItems', '@version': 2 }, p, null, d)).map((p) => p.name);
    expect(fields).toEqual(['operation']);
  });

  it('outputs one item per item in review: queue, id, reference (null when none), attempt, deferrals (null when RPA Control does not send it), reason, since and total', async () => {
    const key = newKey();
    const control = await fakeControl({
      [key]: {
        items: [
          item('42', { deferrals: 0 }), item('43', { reference: undefined, reason: 'submitted', attempt: 1, queue: 'orders', deferrals: 2 }),
          item('44', { reason: 'deferred', attempt: 0, deferrals: 30 }), item('45'), item('46', { deferrals: -1 }),
        ],
        total: 7,
      },
    });
    const [data] = await run(control.credential(key));
    expect(data.map((i) => i.json)).toEqual([
      { queue: 'invoices', id: '42', reference: 'INV-42', attempt: 2, deferrals: 0, reason: 'lock_expired', since: '2026-12-03T09:30:00.000Z', total: 7 },
      { queue: 'orders', id: '43', reference: null, attempt: 1, deferrals: 2, reason: 'submitted', since: '2026-12-03T09:30:00.000Z', total: 7 },
      { queue: 'invoices', id: '44', reference: 'INV-44', attempt: 0, deferrals: 30, reason: 'deferred', since: '2026-12-03T09:30:00.000Z', total: 7 },
      // An RPA Control older than the count, and a count that is not one: null.
      { queue: 'invoices', id: '45', reference: 'INV-45', attempt: 2, deferrals: null, reason: 'lock_expired', since: '2026-12-03T09:30:00.000Z', total: 7 },
      { queue: 'invoices', id: '46', reference: 'INV-46', attempt: 2, deferrals: null, reason: 'lock_expired', since: '2026-12-03T09:30:00.000Z', total: 7 },
    ]);
    expect(Object.keys(data[0].json)).toEqual([...CONTROL_REVIEW_FIELDS]);
    expect(data.every((i) => i.pairedItem !== undefined)).toBe(true);
  });

  it('asks RPA Control once, however many items come in, with the client key and nothing else: a plain GET of the review list', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: { items: [item('42')], total: 1 } });
    const [data] = await run(control.credential(key), { items: 3 });
    expect(data).toHaveLength(1);
    expect(control.seen).toEqual([{ method: 'GET', path: '/v1/review', authorization: `Bearer ${key}` }]);
  });

  it('keeps only its fields: a payload, a result, an error text or a lock token in an answer never reaches the output', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: { items: [{ ...item('42'), payload: { password: 'Planted-1a2b' }, result: 'Planted-3c4d', error: 'Planted-5e6f', lockToken: 'Planted-7a8b' }], total: 1 } });
    const [data] = await run(control.credential(key));
    expect(JSON.stringify(data)).not.toContain('Planted');
  });

  it('none in review gives no item', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: { items: [], total: 0 } });
    expect(await run(control.credential(key))).toEqual([[]]);
  });

  it('an answer that is not the review list (no total, more than 100 items, a field missing) is not RPA Control\'s', async () => {
    const key = newKey();
    const max = (await loadControlProtocol()).queue.limits.maxReviewItems;
    expect(max).toBe(100);
    for (const body of [
      { items: [item('42')] },
      { items: [item('42')], total: 0 },
      { items: Array.from({ length: max + 1 }, (_, i) => item(String(i + 1))), total: max + 1 },
      { items: [{ ...item('42'), attempt: '2' }], total: 1 },
      { items: [{ queue: 'invoices', id: '42' }], total: 1 },
    ]) {
      const control = await fakeControl({}, () => ({ status: 200, body }));
      await expect(run(control.credential(key)), JSON.stringify(body).slice(0, 60)).rejects.toThrow(`The service at ${control.url} did not answer as RPA Control`);
      await stop?.();
      stop = undefined;
    }
  });

  it('a refused key, an audit key and an RPA Control without the review list each say so, and never the key', async () => {
    const key = newKey();
    const refused = await fakeControl({});
    await expect(run(refused.credential(key))).rejects.toThrow(`RPA Control at ${refused.url} refused the client key (unauthorized).`);
    const [items] = await run(refused.credential(key), { continueOnFail: true });
    expect(items[0].json).toMatchObject({ details: { configError: true } });
    expect(JSON.stringify(items)).not.toContain(key);
    await stop?.();
    const audit = await fakeControl({}, () => ({ status: 403, body: { error: 'forbidden', message: 'This client key is an audit key: it only posts audit events.' } }));
    await expect(run(audit.credential(key))).rejects.toThrow(`RPA Control at ${audit.url} refused the client key for the review list (forbidden): it is an audit key, which only posts audit events, or a read-only key, which only reads pools. Use a client key that names the queues.`);
    await stop?.();
    const old = await fakeControl({ [key]: { items: [], total: 0 } }, () => ({ status: 404, body: { error: 'not_found', message: 'There is nothing at this path on this listener.' } }));
    await expect(run(old.credential(key))).rejects.toThrow(`RPA Control at ${old.url} has no review list (not_found): it is older than this node.`);
  });

  it('needs the RPA Control credential, in the words of List Machines', async () => {
    await expect(run(undefined)).rejects.toThrow(LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL);
    expect(LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL).toBe('This operation reads RPA Control: attach an RPA Control credential.');
  });

  it('retries a replica that does not lead (503 not_leader) and then lists', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: { items: [item('42')], total: 1 } }, (n) => (n === 1 ? { status: 503, body: { error: 'not_leader', message: 'x' }, headers: { 'retry-after': '0' } } : undefined));
    const [data] = await run(control.credential(key));
    expect(data.map((i) => i.json.id)).toEqual(['42']);
  });

  it('the instance policy decides first: an address services.control does not list is refused before anything connects', async () => {
    const key = newKey();
    const control = await fakeControl({ [key]: { items: [item('42')], total: 1 } });
    vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, services: { control: [{ url: 'https://control.example.com' }] } }));
    await expect(run(control.credential(key))).rejects.toThrow();
    expect(control.seen).toEqual([]);
  });

  it('the docs: the operations page names its fields as the code does, and the errors page its own messages', () => {
    const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
    const operations = read('docs/reference/operations.md');
    expect(operations).toContain('| **List Review Items** | List the work queue items waiting for a person | RPA Control |');
    const at = operations.indexOf('\n### List Review Items\n');
    expect(at).toBeGreaterThan(operations.indexOf('\n### Defer Queue Item\n'));
    const section = operations.slice(at, operations.indexOf('\n## ', at + 1));
    const fields = [...section.matchAll(/^\| `([A-Za-z]+)` \|/gm)].map((m) => m[1]);
    expect(fields).toEqual([...CONTROL_REVIEW_FIELDS]);
    expect(section).toContain('control item resolve <id> --to new|done|failed');
    const errors = read('docs/reference/errors.md');
    for (const text of ['has no review list (not_found)', 'refused the client key for the review list (forbidden)']) expect(errors, text).toContain(text);
  });
});
