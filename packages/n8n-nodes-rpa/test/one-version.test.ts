// The RPA node and the RPA Queue Trigger have one version each, and one set of fields and credential slots. Runs On
// starts at A browser, RPA Redis shows only with Share Login Breaker Across Workers on, Signature and Approved By are on
// the node's Settings tab, and the work queue operations, List Review Items and the trigger read the RPA Queue
// credential and no other. Every check runs n8n's own functions (n8n-workflow) on the node's real descriptions.
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeHelpers, type IDataObject, type INode, type INodeParameters, type INodeTypeDescription } from 'n8n-workflow';
import { CREDENTIALS, NODE_VERSION, RUNS_ON_DEFAULT, SHARE_ACROSS_WORKERS } from '../nodes/Playwright/config.js';
import { RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL } from '../nodes/Playwright/control.js';
import { QUEUE_OPERATIONS, QUEUE_SERVICE_OPERATIONS, type QueueOperation } from '../nodes/Playwright/description/queues.js';
import { SHARE_ACROSS_WORKERS_PROPERTY } from '../nodes/Playwright/description/runSteps.js';
import { QUEUE_NEEDS_REDIS, redisAttached } from '../nodes/Playwright/guard-store.js';
import { RPA_NODE_TYPE } from '../nodes/Playwright/node-type.js';
import { runsOn, slotNote } from '../nodes/Playwright/operations/common.js';
import { STEP_VERIFY_CREDENTIAL } from '../nodes/Playwright/step-credentials.js';
import { executeImportSteps } from '../nodes/Playwright/operations/importSteps.js';
import { executeListReviewItems, LIST_REVIEW_NEEDS_CREDENTIAL } from '../nodes/Playwright/operations/listReviewItems.js';
import { executeQueueOperation, QUEUES_NEED_CREDENTIAL } from '../nodes/Playwright/operations/queues.js';
import { DISPATCH, Playwright } from '../nodes/Playwright/Playwright.node.js';
import { RpaQueueTrigger } from '../nodes/RpaQueueTrigger/RpaQueueTrigger.node.js';
import { fakeEngine } from './fake-engine.js';
import { nodeContext, siteLoginData } from './feed-fixtures.js';
import { harness } from './harness.js';
import { runParameters } from './n8n-harness.js';
import { claimed, fakeQueueControl, newClientKey, ok, type FakeQueueControl, type QueueHandler } from './queue-control-fake.js';

const d = new Playwright().description;
const trigger = new RpaQueueTrigger().description;
const OPERATIONS = Object.keys(DISPATCH);
const TYPES = Object.values(CREDENTIALS);
const passOn = (n: string) => `${n} (only passed on to the workflow file)`;

const stored = (parameters: INodeParameters, credentials: string[] = []): INode => ({
  id: 'n1', name: 'RPA', type: RPA_NODE_TYPE, typeVersion: NODE_VERSION, position: [0, 0], parameters,
  credentials: Object.fromEntries(credentials.map((t) => [t, { id: `id-${t}`, name: t }])),
});
/** The credential types n8n keeps on the node when it is saved (getActiveCredentialTypes). */
const kept = (node: INode, description: INodeTypeDescription = d): string[] => {
  const active = NodeHelpers.getActiveCredentialTypes(node, description);
  if (!active) throw new Error('n8n could not work out the active credentials');
  return Object.keys(node.credentials ?? {}).filter((t) => active.has(t));
};
/** Whether n8n hands the run this credential (n8n-core reads it through the first entry of its type, which must show). */
const readable = (node: INode, type: string, description: INodeTypeDescription = d): boolean => {
  const entry = (description.credentials ?? []).find((c) => c.name === type);
  if (!entry) return false;
  const p = runParameters(node, description);
  return NodeHelpers.displayParameter(p, entry, node, description, p);
};
/** The credential slots the editor shows, by display name. */
const slotsOf = (node: INode, description: INodeTypeDescription = d): string[] => {
  const p = runParameters(node, description);
  return (description.credentials ?? []).filter((c) => NodeHelpers.displayParameter(p, c, node, description)).map((c) => String(c.displayName));
};
const slots = (parameters: INodeParameters) => slotsOf(stored(parameters));
/** The fields the editor shows, on the Parameters tab and on the Settings tab (isNodeSetting), by name. */
const fields = (parameters: INodeParameters) => {
  const node = stored(parameters);
  const p = runParameters(node);
  const shown = d.properties.filter((f) => f.type !== 'hidden' && NodeHelpers.displayParameter(p, f, node, d, p));
  return { params: shown.filter((f) => !f.isNodeSetting).map((f) => f.name), settings: shown.filter((f) => f.isNodeSetting).map((f) => f.name) };
};

describe('one version', () => {
  it('the node is version 2.1 and the trigger 1.1, each a single number, and no field or slot depends on a version', () => {
    expect(d.version).toBe(2.1);
    expect(NODE_VERSION).toBe(2.1);
    expect(trigger.version).toBe(1.1);
    expect(d.defaultVersion).toBeUndefined();
    for (const description of [d, trigger]) {
      expect(JSON.stringify([description.credentials, description.properties]), description.name).not.toContain('@version');
    }
  });
});

describe('the credential slots a person sees', () => {
  it('Run Steps shows five slots, A Windows desktop app four (RPA Control instead of RPA Desktop Runner Through RPA Control); RPA Redis only with the switch on', () => {
    const run = (p: INodeParameters = {}) => slots({ operation: 'runSteps', ...p });
    expect(run()).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(run({ runsOn: 'browser' })).toEqual(run());
    expect(run({ runsOn: 'desktop' })).toEqual(['RPA Step Signing', 'RPA Desktop Runner', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(run({ runsOn: 'desktop', desktopConnection: 'control' })).toEqual(['RPA Step Signing', 'RPA Control', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(run({ runsOn: 'browserAndDesktop' })).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Desktop Runner', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(run({ runsOn: 'browserAndDesktop', desktopConnection: 'control' })).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Control', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(run({ [SHARE_ACROSS_WORKERS]: true })).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Redis', 'RPA Secret Variables', 'RPA Step Verification']);
    expect(run({ runsOn: 'browserAndDesktop', [SHARE_ACROSS_WORKERS]: true })).toContain('RPA Redis');
    // A Windows desktop app hides the switch, and RPA Redis with it.
    expect(run({ runsOn: 'desktop', [SHARE_ACROSS_WORKERS]: true })).toEqual(run({ runsOn: 'desktop' }));
    // With An Approved Bot the RPA Step Signing slot goes: the workflow that runs a bot holds no key that approves steps.
    expect(run({ stepsFrom: 'approved' })).not.toContain('RPA Step Signing');
    expect(run({ runsOn: 'desktop', stepsFrom: 'approved' })).not.toContain('RPA Step Signing');
  });

  it('Import Steps the same, with its slots only passed on', () => {
    const imp = (p: INodeParameters = {}) => slots({ operation: 'importSteps', ...p });
    expect(imp()).toEqual(['RPA Browser', 'RPA Site Login', passOn('RPA Step Verification')]);
    expect(imp({ runsOn: 'browserAndDesktop' })).toEqual(['RPA Browser', 'RPA Site Login', passOn('RPA Step Verification'), passOn('RPA Desktop Runner'), passOn('RPA Control')]);
    expect(imp({ runsOn: 'desktop' })).toEqual([passOn('RPA Step Verification'), passOn('RPA Desktop Runner'), passOn('RPA Control')]);
    expect(imp({ runsOn: 'browserAndDesktop', [SHARE_ACROSS_WORKERS]: true })).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Redis', passOn('RPA Step Verification'), passOn('RPA Desktop Runner'), passOn('RPA Control')]);
  });

  it('the work queue operations and List Review Items show the RPA Queue slot alone, and n8n reads and keeps RPA Queue there and drops RPA Control', () => {
    for (const operation of QUEUE_SERVICE_OPERATIONS) {
      const n = stored({ operation }, [RPA_QUEUE_CREDENTIAL, RPA_CONTROL_CREDENTIAL]);
      expect(slotsOf(n), operation).toEqual(['RPA Queue']);
      expect(readable(n, RPA_QUEUE_CREDENTIAL), operation).toBe(true);
      expect(readable(n, RPA_CONTROL_CREDENTIAL), operation).toBe(false);
      expect(kept(n), operation).toEqual([RPA_QUEUE_CREDENTIAL]);
    }
  });

  it('Run Steps Through RPA Control and List Machines read RPA Control, Import Steps passes it on; only Run Steps with Keep Queue Item Locked shows RPA Control and RPA Queue together', () => {
    const control = stored({ operation: 'runSteps', runsOn: 'desktop', desktopConnection: 'control' }, [RPA_CONTROL_CREDENTIAL]);
    expect(readable(control, RPA_CONTROL_CREDENTIAL)).toBe(true);
    expect(kept(control)).toEqual([RPA_CONTROL_CREDENTIAL]);
    const machines = stored({ operation: 'listMachines' }, [RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL]);
    expect(slotsOf(machines)).toEqual(['RPA Control']);
    expect(readable(machines, RPA_CONTROL_CREDENTIAL)).toBe(true);
    expect(kept(machines)).toEqual([RPA_CONTROL_CREDENTIAL]);
    for (const operation of OPERATIONS) {
      for (const p of [{}, { runsOn: 'desktop', desktopConnection: 'control' }, { runsOn: 'browserAndDesktop', desktopConnection: 'control' }]) {
        const shown = slots({ operation, ...p });
        expect(shown.includes('RPA Control') && shown.includes('RPA Queue'), `${operation} ${JSON.stringify(p)}`).toBe(false);
        expect(shown.includes('RPA Queue'), operation).toBe(QUEUE_SERVICE_OPERATIONS.includes(operation));
      }
    }
    // Keep Queue Item Locked on: Run Steps reads RPA Queue for the item's lock, beside RPA Control for the machines, and
    // n8n keeps both. Off, n8n drops the RPA Queue credential left on it.
    const keep = stored({ operation: 'runSteps', runsOn: 'desktop', desktopConnection: 'control', keepQueueItemLocked: true }, [RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL]);
    expect(slotsOf(keep)).toEqual(expect.arrayContaining(['RPA Control', 'RPA Queue']));
    expect(readable(keep, RPA_QUEUE_CREDENTIAL)).toBe(true);
    expect(readable(keep, RPA_CONTROL_CREDENTIAL)).toBe(true);
    expect(kept(keep).sort()).toEqual([RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL].sort());
    const browserKeep = stored({ operation: 'runSteps', keepQueueItemLocked: true }, [RPA_QUEUE_CREDENTIAL]);
    expect(slotsOf(browserKeep)).toContain('RPA Queue');
    expect(readable(browserKeep, RPA_QUEUE_CREDENTIAL)).toBe(true);
    expect(kept(browserKeep)).toEqual([RPA_QUEUE_CREDENTIAL]);
    const off = stored({ operation: 'runSteps', runsOn: 'desktop', desktopConnection: 'control', keepQueueItemLocked: false }, [RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL]);
    expect(slotsOf(off)).not.toContain('RPA Queue');
    expect(readable(off, RPA_QUEUE_CREDENTIAL)).toBe(false);
    expect(kept(off)).toEqual([RPA_CONTROL_CREDENTIAL]);
  });

  it('the trigger shows one slot, RPA Queue, which n8n reads and keeps; an RPA Control credential left on it is dropped', () => {
    const at: INode = {
      id: 't1', name: 'RPA Queue Trigger', type: 'n8n-nodes-rpa.rpaQueueTrigger', typeVersion: 1.1, position: [0, 0], parameters: { queue: 'invoices' },
      credentials: { [RPA_CONTROL_CREDENTIAL]: { id: 'c', name: 'c' }, [RPA_QUEUE_CREDENTIAL]: { id: 'q', name: 'q' } },
    };
    expect(slotsOf(at, trigger)).toEqual(['RPA Queue']);
    expect(readable(at, RPA_QUEUE_CREDENTIAL, trigger)).toBe(true);
    expect(readable(at, RPA_CONTROL_CREDENTIAL, trigger)).toBe(false);
    expect(kept(at, trigger)).toEqual([RPA_QUEUE_CREDENTIAL]);
  });
});

describe('the fields a person sees', () => {
  it('Signature and Approved By are on the Settings tab, with the same names; Steps stays; the switch is on the Parameters tab', () => {
    const run = fields({ operation: 'runSteps' });
    expect(run.settings).toEqual(['signature', 'approvedBy']);
    expect(run.params).toEqual(expect.arrayContaining(['runsOn', 'steps', 'requireSignedSteps', SHARE_ACROSS_WORKERS]));
    expect(run.params).not.toContain('signature');
    expect(fields({ operation: 'runSteps', runsOn: 'desktop' }).params).not.toContain(SHARE_ACROSS_WORKERS);
    expect(fields({ operation: 'runSteps', stepsFrom: 'approved' }).settings).toEqual([]);
    // The run reads them where they are kept: the node's parameters.
    const node = stored({ operation: 'runSteps', signature: '={{ $json.signature }}', approvedBy: '={{ $json.approvedBy }}' });
    expect(runParameters(node)).toMatchObject({ signature: '={{ $json.signature }}', approvedBy: '={{ $json.approvedBy }}', runsOn: 'browser', [SHARE_ACROSS_WORKERS]: false });
  });

  it('each field shows once: no operation and no Runs On shows two definitions of one name', () => {
    for (const operation of OPERATIONS) {
      for (const on of [undefined, 'browserAndDesktop', 'browser', 'desktop']) {
        const p: INodeParameters = { operation, ...(on ? { runsOn: on } : {}) };
        const shown = [...fields(p).params, ...fields(p).settings];
        expect(shown.length, JSON.stringify(p)).toBe(new Set(shown).size);
      }
    }
  });

  it('the work queue fields name RPA Queue', () => {
    const queue = d.properties.filter((p) => p.name === 'queue');
    expect(queue.map((p) => p.description)).toEqual(["The work queue's name in RPA Queue: 1 to 63 letters, digits, dots, underscores or hyphens. The RPA Queue credential's client key must name it."]);
    for (const name of ['payload', 'maxDeferrals']) {
      const defs = d.properties.filter((p) => p.name === name);
      expect(defs, name).toHaveLength(1);
      expect(JSON.stringify(defs), name).not.toContain('RPA Control');
    }
    expect(d.properties.find((p) => p.name === 'maxDeferrals')?.description).not.toContain('this version or later');
    expect(trigger.properties.filter((p) => p.name === 'queue').map((p) => p.description)).toEqual(["The work queue's name in RPA Queue. The RPA Queue credential's client key must name it."]);
  });

  it('the switch is a typed choice, off, named for what RPA Redis is for', () => {
    expect(SHARE_ACROSS_WORKERS_PROPERTY).toMatchObject({
      displayName: 'Share Login Breaker Across Workers (RPA Redis)', name: 'shareAcrossWorkers', type: 'boolean', default: false, noDataExpression: true,
    });
    expect(SHARE_ACROSS_WORKERS_PROPERTY.description).toMatch(/^Whether the login breaker, the run lock and the record of a failed AI repair are kept in Redis/);
    expect(SHARE_ACROSS_WORKERS_PROPERTY.description).toContain('queue mode');
    expect(String(SHARE_ACROSS_WORKERS_PROPERTY.description)).not.toMatch(/secure|safe|guarantee|[<>]/i);
    expect(QUEUE_NEEDS_REDIS).toContain('Turn on Share Login Breaker Across Workers (RPA Redis)');
    expect(QUEUE_NEEDS_REDIS).not.toMatch(/[<>]/);
  });
});

describe('what a run reads', () => {
  it('with the switch off, RPA Redis is neither kept nor read nor used; on, it is all three; A Windows desktop app hides it', () => {
    for (const operation of ['runSteps', 'importSteps']) {
      const off = stored({ operation }, TYPES);
      expect(kept(off)).not.toContain(CREDENTIALS.redis);
      expect(readable(off, CREDENTIALS.redis)).toBe(false);
      expect(redisAttached({ ...off, parameters: runParameters(off) })).toBe(false);
      const on = stored({ operation, [SHARE_ACROSS_WORKERS]: true }, TYPES);
      expect(kept(on)).toContain(CREDENTIALS.redis);
      expect(readable(on, CREDENTIALS.redis)).toBe(true);
      expect(redisAttached({ ...on, parameters: runParameters(on) })).toBe(true);
      const desk = stored({ operation, runsOn: 'desktop', [SHARE_ACROSS_WORKERS]: true }, TYPES);
      expect(redisAttached({ ...desk, parameters: runParameters(desk) })).toBe(false);
    }
  });

  it('Import Steps in queue mode asks for the switch and RPA Redis, and with both goes past the check', async () => {
    const site = { url: 'https://portal.example.com', host: 'portal.example.com' };
    const doc = { name: 'q', version: 1, startUrl: `${site.url}/acme/login`, steps: [{ intent: 'Open', goto: `${site.url}/acme/login` }] };
    const params = (over: IDataObject = {}) => ({
      operation: 'importSteps', source: 'steps', inputFrom: 'text', sourceText: JSON.stringify(doc), stepsName: 'q', aiRepair: false, options: { saveTrace: 'never' }, ...over,
    });
    const credentials = { playwrightBrowserApi: { mode: 'local', headless: true }, playwrightSiteLoginApi: siteLoginData(site), playwrightRedisApi: { host: 'redis.internal' } };
    const engine = { ...fakeEngine(() => { throw new Error('no run here'); }), adoptDraft: async () => { throw new Error('stop after the check'); } };
    const run = async (over: IDataObject = {}, attach: Record<string, unknown> = credentials) => {
      const ctx = nodeContext({ params: params(over), credentials: attach as typeof credentials, continueOnFail: true });
      const out = await executeImportSteps(ctx, engine as never, { executionsMode: 'queue', redis: async () => { throw new Error('stop after the check'); } });
      return JSON.stringify(out);
    };
    const { playwrightRedisApi: _redis, ...noRedis } = credentials;
    expect(await run()).toContain(JSON.stringify(QUEUE_NEEDS_REDIS).slice(1, -1));
    expect(await run({ [SHARE_ACROSS_WORKERS]: true }, noRedis)).toContain(JSON.stringify(QUEUE_NEEDS_REDIS).slice(1, -1));
    expect(await run({ [SHARE_ACROSS_WORKERS]: true })).not.toContain('n8n runs in queue mode');
  });

  it('a node without Runs On is A browser, as n8n shows it', () => {
    const ctx = (params: IDataObject) => harness({ params });
    expect(RUNS_ON_DEFAULT).toBe('browser');
    expect(runsOn(ctx({ operation: 'runSteps' }))).toBe('browser');
    expect(runsOn(ctx({ operation: 'importSteps', runsOn: 'browserAndDesktop' }))).toBe('browserAndDesktop');
    expect(runsOn(ctx({ operation: 'runSteps', runsOn: '={{ "desktop" }}' }))).toBe('browserAndDesktop');
    expect(runsOn(ctx({ operation: 'signSteps' }))).toBe('browserAndDesktop');
    expect(slotNote(ctx({ operation: 'runSteps' }), CREDENTIALS.desktopRunner)).toBe(' Its slot shows when Runs On is A Windows desktop app or Browser and desktop apps.');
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

describe('the work queue operations and List Review Items send the RPA Queue client key to RPA Queue only', () => {
  it('run against RPA Queue with the RPA Queue credential, to the address it is stored with', async () => {
    const key = newClientKey();
    const c = await service((s) => (s.path === '/v1/review' ? ok({ items: [], total: 0 }) : s.path === '/v1/queues/invoices/next' ? ok({ items: [claimed('q1')] }) : undefined));
    const [out] = await executeQueueOperation(harness({ params: { operation: 'getNextQueueItem', queue: 'invoices' }, credentials: { rpaQueueApi: c.credential(key) } }), 'getNextQueueItem');
    expect(out.map((i) => [i.json.id, i.json.lockToken])).toEqual([['q1', 'tok_q1']]);
    expect(await executeListReviewItems(harness({ params: { operation: 'listReviewItems' }, credentials: { rpaQueueApi: c.credential(key) } }))).toEqual([[]]);
    expect(c.seen.map((s) => [s.method, s.path, s.authorization, s.host])).toEqual([
      ['POST', '/v1/queues/invoices/next', `Bearer ${key}`, `127.0.0.1:${c.port}`], ['GET', '/v1/review', `Bearer ${key}`, `127.0.0.1:${c.port}`],
    ]);
  });

  it('with only an RPA Control credential, each asks for RPA Queue before anything connects: the RPA Control key is never sent', async () => {
    const c = await service(() => ok({ items: [] }));
    const control = { rpaControlApi: c.credential(newClientKey()) };
    expect(QUEUES_NEED_CREDENTIAL).toBe('Work queues live in RPA Queue: attach an RPA Queue credential.');
    expect(LIST_REVIEW_NEEDS_CREDENTIAL).toBe('This operation reads RPA Queue: attach an RPA Queue credential.');
    const params: Record<QueueOperation, Record<string, unknown>> = {
      addQueueItems: { queue: 'invoices', payload: '{}' },
      getNextQueueItem: { queue: 'invoices' },
      completeQueueItem: { queueItemId: 'i1', lockToken: 't1', outcome: 'done' },
      extendQueueItem: { queueItemId: 'i1', lockToken: 't1', lockSeconds: 600 },
      deferQueueItem: { queueItemId: 'i1', lockToken: 't1', deferUntil: '2026-12-10T09:00:00Z' },
      getQueueItem: { findBy: 'id', itemId: 'i1' },
    };
    for (const op of QUEUE_OPERATIONS) {
      await expect(executeQueueOperation(harness({ params: { operation: op, ...params[op] }, credentials: control }), op), op).rejects.toThrow(QUEUES_NEED_CREDENTIAL);
    }
    await expect(executeListReviewItems(harness({ params: { operation: 'listReviewItems' }, credentials: control }))).rejects.toThrow(LIST_REVIEW_NEEDS_CREDENTIAL);
    expect(c.seen).toEqual([]);
  });
});

describe("the templates' RPA nodes are of the one version, and n8n keeps every credential they carry", () => {
  const TEMPLATES = new URL('../templates/', import.meta.url);
  const rpaNodes = readdirSync(TEMPLATES).filter((f) => f.endsWith('.json')).flatMap((file) => {
    const w = JSON.parse(readFileSync(new URL(file, TEMPLATES), 'utf8')) as { nodes: INode[] };
    return w.nodes.filter((n) => n.type === RPA_NODE_TYPE).map((n) => ({ file, node: n }));
  });

  it('every RPA node of every template is version 2.1; Import steps keeps Browser and desktop apps, typed', () => {
    expect(rpaNodes.length).toBe(16);
    for (const { file, node } of rpaNodes) expect(node.typeVersion, `${file} ${node.name}`).toBe(NODE_VERSION);
    const imp = rpaNodes.find(({ file, node }) => file === 'import-and-approve-a-bot.json' && node.parameters.operation === 'importSteps')!.node;
    expect(imp.parameters.runsOn).toBe('browserAndDesktop');
  });

  it('on each one, given every credential type, n8n keeps exactly the types whose slots it shows', () => {
    const every = [...TYPES, STEP_VERIFY_CREDENTIAL, RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL];
    for (const { file, node } of rpaNodes) {
      const all = { ...node, credentials: Object.fromEntries(every.map((t) => [t, { id: t, name: t }])) };
      const p = runParameters(all);
      const shownTypes = new Set((d.credentials ?? []).filter((c) => NodeHelpers.displayParameter(p, c, all, d)).map((c) => c.name));
      expect(new Set(kept(all)), `${file} ${node.name}`).toEqual(shownTypes);
    }
  });
});

describe('the instance policy for an RPA Queue credential', () => {
  const policy = (services: Record<string, { url: string }[]>) => vi.stubEnv('RPA_POLICY', JSON.stringify({ version: 1, services }));
  const runAt = (c: FakeQueueControl) =>
    executeQueueOperation(harness({ params: { operation: 'getNextQueueItem', queue: 'invoices' }, credentials: { [RPA_QUEUE_CREDENTIAL]: c.credential(newClientKey()) } }), 'getNextQueueItem');
  const listAt = (c: FakeQueueControl) => executeListReviewItems(harness({ params: { operation: 'listReviewItems' }, credentials: { rpaQueueApi: c.credential(newClientKey()) } }));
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

  it('services.control set and services.queue absent: every RPA Queue credential is refused, one at an address services.control lists too, before anything connects', async () => {
    const c = await service(answers);
    const refusal = "instance policy: the instance policy sets services.control but no services.queue, so it allows no RPA Queue address: add services.queue with RPA Queue's address to the instance policy, or ask the n8n administrator.";
    for (const control of [[{ url: c.url }], [{ url: 'https://control.example.com' }], []]) {
      policy({ control });
      await expect(runAt(c)).rejects.toThrow(refusal);
      await expect(listAt(c)).rejects.toThrow(refusal);
    }
    expect(c.seen).toEqual([]);
  });

  it('neither set: any address', async () => {
    const c = await service(answers);
    policy({ browser: [{ url: 'https://browser.example.com' }] });
    await expect(runAt(c)).resolves.toEqual([[]]);
    vi.unstubAllEnvs();
    await expect(runAt(c)).resolves.toEqual([[]]);
    expect(c.seen).toHaveLength(2);
  });
});
