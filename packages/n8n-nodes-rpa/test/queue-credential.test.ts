// The RPA Queue credential on the node's version 2.1 and the trigger's version 1.1, and the workflows saved before them.
// A workflow file as version 0.3.0 saved it (fixtures/workflow-0.3.0-queues.json: node version 2, trigger version 1,
// every queue operation holding RPA Control) loads, validates and reads RPA Control on every queue operation with the
// same parameters as before. Every check runs n8n's own functions (n8n-workflow) on the node's real descriptions.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeHelpers, Workflow, type INode, type INodeParameters, type INodeTypeDescription, type INodeTypes } from 'n8n-workflow';
import { RPA_CONTROL, RPA_CONTROL_CREDENTIAL, RPA_QUEUE, RPA_QUEUE_CREDENTIAL } from '../nodes/Playwright/control.js';
import { NODE_VERSIONS, QUEUE_CREDENTIAL_VERSION } from '../nodes/Playwright/config.js';
import { QUEUE_OPERATIONS, QUEUE_SERVICE_OPERATIONS, type QueueOperation } from '../nodes/Playwright/description/queues.js';
import { executeListReviewItems, listReviewNeedsCredential, LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL } from '../nodes/Playwright/operations/listReviewItems.js';
import { executeQueueOperation, queueServiceOf, queuesNeedCredential, QUEUES_NEED_CONTROL_CREDENTIAL } from '../nodes/Playwright/operations/queues.js';
import { queueAddressNotListed } from '../nodes/Playwright/policy.js';
import { DISPATCH, Playwright } from '../nodes/Playwright/Playwright.node.js';
import { RpaQueueTrigger, TRIGGER_QUEUE_CREDENTIAL_VERSION, TRIGGER_VERSIONS, triggerServiceOf } from '../nodes/RpaQueueTrigger/RpaQueueTrigger.node.js';
import { harness } from './harness.js';
import { claimed, fakeQueueControl, newClientKey, ok, type FakeQueueControl, type QueueHandler } from './queue-control-fake.js';

const node = new Playwright().description;
const trigger = new RpaQueueTrigger().description;
const saved = JSON.parse(readFileSync(new URL('fixtures/workflow-0.3.0-queues.json', import.meta.url), 'utf8')) as { nodes: INode[] };
const isTrigger = (type: string) => type.endsWith('.rpaQueueTrigger');
const descriptionOf = (type: string): INodeTypeDescription => (isTrigger(type) ? trigger : node);
/** n8n's node types for the saved workflow: the trigger's description for the trigger, the node's for every other node. */
const nodeTypes = {
  getByName: (type: string) => ({ description: descriptionOf(type) }),
  getByNameAndVersion: (type: string) => ({ description: descriptionOf(type) }),
  getKnownTypes: () => ({}),
} as unknown as INodeTypes;
/** The saved workflow as n8n loads it: the Workflow constructor fills the defaults of what is shown and drops the rest. */
const load = () => new Workflow({ nodes: structuredClone(saved.nodes), connections: {}, nodeTypes, active: false });
const RPA_NODES = saved.nodes.filter((n) => !isTrigger(n.type));
const QUEUE_NODES = RPA_NODES.filter((n) => QUEUE_SERVICE_OPERATIONS.includes(String(n.parameters.operation)));

const stored = (parameters: INodeParameters, typeVersion: number, credentials: string[] = []): INode => ({
  id: 'n1', name: 'RPA', type: 'n8n-nodes-rpa.playwright', typeVersion, position: [0, 0], parameters,
  credentials: Object.fromEntries(credentials.map((t) => [t, { id: `id-${t}`, name: t }])),
});
/** The node's parameters as a run sees them. */
const runParameters = (n: INode, description = descriptionOf(n.type)): INodeParameters =>
  new Workflow({ nodes: [structuredClone(n)], connections: {}, nodeTypes, active: false }).getNode(n.name)!.parameters;
/** The credential slots the editor shows, by display name. */
const slots = (n: INode, description = descriptionOf(n.type)): string[] => {
  const p = runParameters(n, description);
  return (description.credentials ?? []).filter((c) => NodeHelpers.displayParameter(p, c, n, description)).map((c) => String(c.displayName));
};
/** Whether n8n hands the run this credential: n8n-core reads it through the first entry of its type, which must show. */
const readable = (n: INode, type: string, description = descriptionOf(n.type)): boolean => {
  const entry = (description.credentials ?? []).find((c) => c.name === type);
  if (!entry) return false;
  const p = runParameters(n, description);
  return NodeHelpers.displayParameter(p, entry, n, description, p);
};
/** The credential types n8n keeps on the node when it is saved (getActiveCredentialTypes). */
const kept = (n: INode, description = descriptionOf(n.type)): string[] => {
  const active = NodeHelpers.getActiveCredentialTypes(n, description);
  if (!active) throw new Error('n8n could not work out the active credentials');
  return Object.keys(n.credentials ?? {}).filter((t) => active.has(t));
};
/** The fields the editor shows, by name (hidden fields left out). */
const fields = (n: INode, description = descriptionOf(n.type)): string[] => {
  const p = runParameters(n, description);
  return description.properties.filter((f) => f.type !== 'hidden' && NodeHelpers.displayParameter(p, f, n, description, p)).map((f) => f.name);
};
const declared = (description: INodeTypeDescription) => new Set(description.properties.map((p) => p.name));
/** Every operation of the node. */
const OPERATIONS = Object.keys(DISPATCH);

describe('a workflow saved on 0.3.0 (node version 2, trigger version 1) loads and runs as before', () => {
  it('the file is what 0.3.0 saved: node version 2 and trigger version 1, every queue operation and List Review Items holding RPA Control', () => {
    expect(saved.nodes.filter((n) => isTrigger(n.type)).map((n) => n.typeVersion)).toEqual([1]);
    expect(new Set(RPA_NODES.map((n) => n.typeVersion))).toEqual(new Set([2]));
    expect(QUEUE_NODES.map((n) => n.parameters.operation).sort()).toEqual(['addQueueItems', 'completeQueueItem', 'completeQueueItem', 'completeQueueItem', 'deferQueueItem', 'extendQueueItem', 'getNextQueueItem', 'listReviewItems']);
    for (const n of saved.nodes) expect(Object.keys(n.credentials ?? {}), n.name).toContain(RPA_CONTROL_CREDENTIAL);
    for (const n of saved.nodes) expect(Object.keys(n.credentials ?? {}), n.name).not.toContain(RPA_QUEUE_CREDENTIAL);
  });

  it('loads in n8n, and the queue operations and the trigger have no parameter issue', () => {
    const wf = load();
    expect(Object.keys(wf.nodes)).toEqual(saved.nodes.map((n) => n.name));
    for (const n of [...saved.nodes.filter((x) => isTrigger(x.type)), ...QUEUE_NODES]) {
      const loaded = wf.getNode(n.name)!;
      const d = descriptionOf(n.type);
      expect(NodeHelpers.getNodeParametersIssues(d.properties, loaded, d), n.name).toBeNull();
    }
  });

  it('every node reads RPA Control, shows only its RPA Control slot for it, and keeps every credential it holds when saved again', () => {
    for (const n of saved.nodes) {
      expect(readable(n, RPA_CONTROL_CREDENTIAL), n.name).toBe(true);
      expect(readable(n, RPA_QUEUE_CREDENTIAL), n.name).toBe(false);
      const shown = slots(n);
      expect(shown.filter((s) => s === 'RPA Control'), n.name).toEqual(['RPA Control']);
      expect(shown, n.name).not.toContain('RPA Queue');
      expect(kept(n), n.name).toEqual(Object.keys(n.credentials ?? {}));
    }
    for (const n of QUEUE_NODES) expect(slots(n), n.name).toEqual(['RPA Control']);
    expect(slots(saved.nodes.find((n) => isTrigger(n.type))!)).toEqual(['RPA Control']);
  });

  it('on every queue operation and the trigger, a run sees byte for byte the parameters the file holds, and saving it again writes nothing new', () => {
    const wf = load();
    for (const n of [...saved.nodes.filter((x) => isTrigger(x.type)), ...QUEUE_NODES]) {
      const d = descriptionOf(n.type);
      const names = declared(d);
      const run = wf.getNode(n.name)!.parameters;
      const own = Object.keys(n.parameters).filter((k) => names.has(k));
      expect(JSON.stringify(Object.fromEntries(own.map((k) => [k, run[k]]))), n.name).toBe(JSON.stringify(Object.fromEntries(own.map((k) => [k, n.parameters[k]]))));
      // Nothing of version 2.1 reaches a version 2 node: not the field that hides its RPA Control slot.
      expect(run, n.name).not.toHaveProperty('queueCredential');
      // What the editor would save again: what the file holds, every value unchanged (and an empty collection, such as
      // Options, which n8n writes as {} once the node is opened).
      const again = NodeHelpers.getNodeParameters(d.properties, run, false, false, wf.getNode(n.name)!, d) ?? {};
      for (const [k, v] of Object.entries(again)) expect(v, `${n.name} ${k}`).toEqual(n.parameters[k] ?? {});
    }
  });

  it('every queue operation of version 2 and List Review Items run against RPA Control with the RPA Control credential', async () => {
    const key = newClientKey();
    const c = await service((s) =>
      s.path === '/v1/review' ? ok({ items: [], total: 0 }) : s.path === '/v1/queues/invoices/next' ? ok({ items: [claimed('a1')] }) : undefined,
    );
    const getNext = RPA_NODES.find((n) => n.parameters.operation === 'getNextQueueItem')!;
    const [out] = await executeQueueOperation(harness({ params: getNext.parameters, typeVersion: 2, credentials: { rpaControlApi: c.credential(key) } }), 'getNextQueueItem');
    expect(out.map((i) => i.json.id)).toEqual(['a1']);
    expect(await executeListReviewItems(harness({ params: { operation: 'listReviewItems' }, typeVersion: 2, credentials: { rpaControlApi: c.credential(key) } }))).toEqual([[]]);
    expect(c.seen.map((s) => [s.method, s.path, s.authorization])).toEqual([['POST', '/v1/queues/invoices/next', `Bearer ${key}`], ['GET', '/v1/review', `Bearer ${key}`]]);
    // An RPA Queue credential does not stand in for RPA Control on version 2.
    await expect(executeQueueOperation(harness({ params: getNext.parameters, typeVersion: 2, credentials: { rpaQueueApi: c.credential(key) } }), 'getNextQueueItem')).rejects.toThrow(QUEUES_NEED_CONTROL_CREDENTIAL);
    await expect(executeListReviewItems(harness({ params: { operation: 'listReviewItems' }, typeVersion: 2, credentials: { rpaQueueApi: c.credential(key) } }))).rejects.toThrow(LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL);
  });
});

const servers: FakeQueueControl[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
const service = async (handler: QueueHandler) => {
  const c = await fakeQueueControl(handler);
  servers.push(c);
  return c;
};

describe('version 2.1 of the node: the work queue operations and List Review Items take RPA Queue', () => {
  it('a new node gets version 2.1, and the queue operations read RPA Queue from it on', () => {
    expect(node.version).toEqual(NODE_VERSIONS);
    expect(NODE_VERSIONS).toEqual([1, 2, 2.1]);
    expect(QUEUE_CREDENTIAL_VERSION).toBe(2.1);
    expect([1, 2, 2.1].map((v) => queueServiceOf(v).credential)).toEqual([RPA_CONTROL_CREDENTIAL, RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL]);
    expect(queueServiceOf(undefined)).toBe(RPA_CONTROL);
    expect(queueServiceOf(2.1)).toBe(RPA_QUEUE);
  });

  it('the RPA Queue slot is the only one of the queue operations and List Review Items, and n8n reads and keeps RPA Queue there', () => {
    for (const operation of QUEUE_SERVICE_OPERATIONS) {
      const n = stored({ operation }, 2.1, [RPA_QUEUE_CREDENTIAL, RPA_CONTROL_CREDENTIAL]);
      expect(slots(n), operation).toEqual(['RPA Queue']);
      expect(readable(n, RPA_QUEUE_CREDENTIAL), operation).toBe(true);
      expect(readable(n, RPA_CONTROL_CREDENTIAL), operation).toBe(false);
      // An RPA Control credential left on the node is dropped when it is saved; RPA Queue stays.
      expect(kept(n), operation).toEqual([RPA_QUEUE_CREDENTIAL]);
    }
  });

  it('Run Steps through RPA Control, List Machines and Import Steps keep RPA Control: every other operation shows on 2.1 the slots it shows on 2', () => {
    const others = OPERATIONS.filter((o) => !QUEUE_SERVICE_OPERATIONS.includes(o));
    expect(others).toEqual(expect.arrayContaining(['runSteps', 'listMachines', 'importSteps']));
    const variants: INodeParameters[] = [{}, { runsOn: 'desktop' }, { runsOn: 'desktop', desktopConnection: 'control' }, { runsOn: 'browserAndDesktop', desktopConnection: 'control' }, { runsOn: 'browser' }];
    for (const operation of others) {
      for (const v of variants) {
        const p = { operation, ...v };
        expect(slots(stored(p, 2.1)), JSON.stringify(p)).toEqual(slots(stored(p, 2)));
        expect(slots(stored(p, 2.1)), JSON.stringify(p)).not.toContain('RPA Queue');
      }
    }
    const control = stored({ operation: 'runSteps', runsOn: 'desktop', desktopConnection: 'control' }, 2.1, [RPA_CONTROL_CREDENTIAL]);
    expect(slots(control)).toContain('RPA Control');
    expect(readable(control, RPA_CONTROL_CREDENTIAL)).toBe(true);
    expect(kept(control)).toEqual([RPA_CONTROL_CREDENTIAL]);
    const machines = stored({ operation: 'listMachines' }, 2.1, [RPA_CONTROL_CREDENTIAL]);
    expect(slots(machines)).toEqual(['RPA Control']);
    expect(readable(machines, RPA_CONTROL_CREDENTIAL)).toBe(true);
    expect(slots(stored({ operation: 'importSteps', runsOn: 'desktop' }, 2.1))).toContain('RPA Control (only passed on to the workflow file)');
  });

  it('one slot per node: no version and no operation shows RPA Control and RPA Queue together', () => {
    for (const typeVersion of NODE_VERSIONS) {
      for (const operation of OPERATIONS) {
        for (const runsOn of [undefined, 'desktop', 'browserAndDesktop']) {
          const shown = slots(stored({ operation, ...(runsOn ? { runsOn, desktopConnection: 'control' } : {}) }, typeVersion));
          expect(shown.includes('RPA Control') && shown.includes('RPA Queue'), `${typeVersion} ${operation} ${runsOn}`).toBe(false);
          expect(shown.includes('RPA Queue'), `${typeVersion} ${operation}`).toBe(typeVersion >= QUEUE_CREDENTIAL_VERSION && QUEUE_SERVICE_OPERATIONS.includes(operation));
        }
      }
    }
  });

  it('the hidden field that hides the RPA Control slot holds rpaQueueApi exactly where the code reads RPA Queue, and is never saved', () => {
    for (const typeVersion of NODE_VERSIONS) {
      for (const operation of OPERATIONS) {
        const n = stored({ operation }, typeVersion);
        const reads = QUEUE_SERVICE_OPERATIONS.includes(operation) ? queueServiceOf(typeVersion).credential : undefined;
        expect(runParameters(n).queueCredential, `${typeVersion} ${operation}`).toBe(reads === RPA_QUEUE_CREDENTIAL ? RPA_QUEUE_CREDENTIAL : undefined);
        const again = NodeHelpers.getNodeParameters(node.properties, runParameters(n), false, false, n, node) ?? {};
        expect(again, `${typeVersion} ${operation}`).not.toHaveProperty('queueCredential');
      }
    }
  });

  it('the queue operations show the same fields on 2.1 as on 2, with texts that name RPA Queue', () => {
    for (const operation of QUEUE_SERVICE_OPERATIONS) expect(fields(stored({ operation }, 2.1)), operation).toEqual(fields(stored({ operation }, 2)));
    const queueField = (v: number) => node.properties.find((p) => p.name === 'queue' && NodeHelpers.displayParameter({ operation: 'getNextQueueItem' }, p, stored({}, v), node));
    expect(queueField(2)?.description).toContain('RPA Control');
    expect(queueField(2.1)?.description).toBe("The work queue's name in RPA Queue: 1 to 63 letters, digits, dots, underscores or hyphens. The RPA Queue credential's client key must name it.");
  });

  it('runs every queue operation and List Review Items against RPA Queue with the RPA Queue credential', async () => {
    const key = newClientKey();
    const c = await service((s) => (s.path === '/v1/review' ? ok({ items: [], total: 0 }) : s.path === '/v1/queues/invoices/next' ? ok({ items: [claimed('q1')] }) : undefined));
    const [out] = await executeQueueOperation(harness({ params: { operation: 'getNextQueueItem', queue: 'invoices' }, typeVersion: 2.1, credentials: { rpaQueueApi: c.credential(key) } }), 'getNextQueueItem');
    expect(out.map((i) => [i.json.id, i.json.lockToken])).toEqual([['q1', 'tok_q1']]);
    expect(await executeListReviewItems(harness({ params: { operation: 'listReviewItems' }, typeVersion: 2.1, credentials: { rpaQueueApi: c.credential(key) } }))).toEqual([[]]);
    expect(c.seen.map((s) => [s.method, s.path, s.authorization, s.host])).toEqual([
      ['POST', '/v1/queues/invoices/next', `Bearer ${key}`, `127.0.0.1:${c.port}`], ['GET', '/v1/review', `Bearer ${key}`, `127.0.0.1:${c.port}`],
    ]);
  });

  it('with only an RPA Control credential, version 2.1 asks for RPA Queue before anything connects', async () => {
    const c = await service(() => ok({ items: [] }));
    const control = { rpaControlApi: c.credential(newClientKey()) };
    expect(queuesNeedCredential(RPA_QUEUE)).toBe('Work queues live in RPA Queue: attach an RPA Queue credential.');
    expect(listReviewNeedsCredential(RPA_QUEUE)).toBe('This operation reads RPA Queue: attach an RPA Queue credential.');
    const params: Record<QueueOperation, Record<string, unknown>> = {
      addQueueItems: { queue: 'invoices', payload: '{}' },
      getNextQueueItem: { queue: 'invoices' },
      completeQueueItem: { queueItemId: 'i1', lockToken: 't1', outcome: 'done' },
      extendQueueItem: { queueItemId: 'i1', lockToken: 't1', lockSeconds: 600 },
      deferQueueItem: { queueItemId: 'i1', lockToken: 't1', deferUntil: '2026-12-10T09:00:00Z' },
    };
    for (const op of QUEUE_OPERATIONS) {
      await expect(executeQueueOperation(harness({ params: { operation: op, ...params[op] }, typeVersion: 2.1, credentials: control }), op), op).rejects.toThrow(queuesNeedCredential(RPA_QUEUE));
    }
    await expect(executeListReviewItems(harness({ params: { operation: 'listReviewItems' }, typeVersion: 2.1, credentials: control }))).rejects.toThrow(listReviewNeedsCredential(RPA_QUEUE));
    expect(c.seen).toEqual([]);
  });
});

describe('version 1.1 of the trigger takes RPA Queue; version 1 keeps RPA Control', () => {
  const at = (typeVersion: number, credentials: string[] = []): INode => ({
    id: 't1', name: 'RPA Queue Trigger', type: 'n8n-nodes-rpa.rpaQueueTrigger', typeVersion, position: [0, 0], parameters: { queue: 'invoices' },
    credentials: Object.fromEntries(credentials.map((t) => [t, { id: `id-${t}`, name: t }])),
  });
  it('a new trigger gets version 1.1, and each version shows one slot, which n8n reads and keeps', () => {
    expect(trigger.version).toEqual(TRIGGER_VERSIONS);
    expect(TRIGGER_VERSIONS).toEqual([1, 1.1]);
    expect(TRIGGER_QUEUE_CREDENTIAL_VERSION).toBe(1.1);
    expect([triggerServiceOf(undefined), triggerServiceOf(1), triggerServiceOf(1.1)]).toEqual([RPA_CONTROL, RPA_CONTROL, RPA_QUEUE]);
    const both = [RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL];
    expect([slots(at(1)), readable(at(1), RPA_CONTROL_CREDENTIAL), readable(at(1), RPA_QUEUE_CREDENTIAL), kept(at(1, both))]).toEqual([['RPA Control'], true, false, [RPA_CONTROL_CREDENTIAL]]);
    expect([slots(at(1.1)), readable(at(1.1), RPA_CONTROL_CREDENTIAL), readable(at(1.1), RPA_QUEUE_CREDENTIAL), kept(at(1.1, both))]).toEqual([['RPA Queue'], false, true, [RPA_QUEUE_CREDENTIAL]]);
    expect(fields(at(1.1))).toEqual(fields(at(1)));
  });
});

describe('the instance policy for an RPA Queue credential (node version 2.1)', () => {
  const policy = (services: Record<string, { url: string }[]>) => vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, services }));
  const runAt = (c: FakeQueueControl, typeVersion = 2.1) =>
    executeQueueOperation(harness({ params: { operation: 'getNextQueueItem', queue: 'invoices' }, typeVersion, credentials: { [typeVersion >= 2.1 ? RPA_QUEUE_CREDENTIAL : RPA_CONTROL_CREDENTIAL]: c.credential(newClientKey()) } }), 'getNextQueueItem');
  const listAt = (c: FakeQueueControl) => executeListReviewItems(harness({ params: { operation: 'listReviewItems' }, typeVersion: 2.1, credentials: { rpaQueueApi: c.credential(newClientKey()) } }));
  const answers = (s: { path: string }) => (s.path === '/v1/review' ? ok({ items: [], total: 0 }) : ok({ items: [] }));

  it('services.queue set: the address must be one of them', async () => {
    const c = await service(answers);
    policy({ queue: [{ url: c.url }], control: [{ url: 'https://control.example.com' }] });
    await expect(runAt(c)).resolves.toEqual([[]]);
    await expect(listAt(c)).resolves.toEqual([[]]);
    policy({ queue: [{ url: 'https://queue.example.com' }] });
    const refusal = `instance policy: the RPA Queue credential's address ${c.url} is not one of the services.queue addresses this n8n instance allows. Use an RPA Queue credential for an allowed address, or ask the n8n administrator.`;
    await expect(runAt(c)).rejects.toThrow(refusal);
    await expect(listAt(c)).rejects.toThrow(refusal);
    expect(c.seen.map((s) => s.path)).toEqual(['/v1/queues/invoices/next', '/v1/review']);
  });

  it('services.queue not set and services.control set: the address must be one of services.control, and the refusal says services.queue is where it goes', async () => {
    const c = await service(answers);
    policy({ control: [{ url: c.url }] });
    await expect(runAt(c)).resolves.toEqual([[]]);
    policy({ control: [{ url: 'https://control.example.com' }] });
    const refusal = `instance policy: the RPA Queue credential's address ${c.url} is not one this n8n instance allows: with services.control set, an RPA Queue address must be listed in services.queue of the instance policy.`;
    expect(`instance policy: ${queueAddressNotListed(c.url)}`).toBe(refusal);
    await expect(runAt(c)).rejects.toThrow(refusal);
    await expect(listAt(c)).rejects.toThrow(refusal);
    expect(c.seen).toHaveLength(1);
  });

  it('neither set: any address, as before', async () => {
    const c = await service(answers);
    policy({ browser: [{ url: 'https://browser.example.com' }] });
    await expect(runAt(c)).resolves.toEqual([[]]);
    vi.unstubAllEnvs();
    await expect(runAt(c)).resolves.toEqual([[]]);
    expect(c.seen).toHaveLength(2);
  });

  it('nothing changes for the RPA Control credential: services.queue does not decide it, services.control does', async () => {
    const c = await service(answers);
    policy({ queue: [{ url: 'https://queue.example.com' }] });
    await expect(runAt(c, 2)).resolves.toEqual([[]]);
    policy({ queue: [{ url: c.url }], control: [{ url: 'https://control.example.com' }] });
    await expect(runAt(c, 2)).rejects.toThrow(`instance policy: the RPA Control credential's address ${c.url} is not one of the services.control addresses this n8n instance allows.`);
    expect(c.seen).toHaveLength(1);
  });
});
