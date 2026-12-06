// setup/sync.mts: how the setup command tells a workflow of this version from one of another version, what counts as a
// change somebody made, what an update keeps, and the sync against a fake n8n (test/fixtures/fake-n8n-api.ts), with an
// older version made here. The setup command's own runs are in setup-sync.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { SHIPPED_WORKFLOW_PARAMETER, SHIPPED_WORKFLOWS, stampOf, withStamp, type ShippedWorkflow } from '../nodes/Playwright/shipped-workflows.js';
import { createClient } from '../setup/n8n-api.mjs';
import {
  differences, judge, keptNodes, loadShipped, syncShipped, SYNCED, type Workflow,
} from '../setup/sync.mjs';
import { API_KEY, HOME, n8n, type Wf } from './fixtures/fake-n8n-api.js';

const OLD = '0.1.9';
const keepOf = (key: ShippedWorkflow) => (t: Workflow, o: Workflow, notes?: string[]) => keptNodes(t, o, SHIPPED_WORKFLOWS[key].id, notes);
const byName = (w: Workflow, name: string) => w.nodes.find((n) => n.name === name)!;
const RPA = 'n8n-nodes-rpa.playwright';

/**
 * An older version of a shipped workflow, made from this version's: one node's note says something else, one node less,
 * stamped OLD.
 */
function older(key: ShippedWorkflow): Workflow {
  const t = loadShipped(key);
  const working = t.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote' && !/[Tt]rigger$/.test(n.type));
  const gone = working.at(-1)!.name;
  const nodes = t.nodes.filter((n) => n.name !== gone).map((n) => (n.name === working[0].name ? { ...n, notes: 'As it was in the older version.' } : n));
  const connections = Object.fromEntries(Object.entries(t.connections).filter(([from]) => from !== gone).map(([from, kinds]) => [from, Object.fromEntries(Object.entries(kinds as Record<string, any[]>).map(([k, outs]) => [k, outs.map((out) => out.filter((c: any) => c.node !== gone))]))]));
  return withStamp({ ...t, nodes, connections }, { id: SHIPPED_WORKFLOWS[key].id, version: OLD });
}

/** The workflow without its stamp: the stamp parameter off every RPA node. */
function unstamped<W extends Workflow>(w: W): W {
  return { ...w, nodes: w.nodes.map((n) => {
    if (n.type !== RPA) return n;
    const { [SHIPPED_WORKFLOW_PARAMETER]: _stamp, ...parameters } = n.parameters;
    return { ...n, parameters };
  }) };
}

/** A shipped workflow as n8n holds it once a person set it up: n8n's ids, moved, credentials picked on every node that takes some. */
function asInstalled(w: Workflow, id: string, over: Partial<Wf> = {}): Wf {
  const nodes = structuredClone(w.nodes).map((n: any, i: number) => ({
    ...n, id: `n8n-${i}`, position: [n.position[0] + 40, n.position[1] + 20],
    ...(n.type === RPA || /emailSend$/.test(n.type) ? { credentials: { [n.type === RPA ? 'playwrightBrowserApi' : 'smtp']: { id: `c-${i}`, name: `Picked ${i}` } } } : {}),
    ...(/formTrigger$|webhook$/.test(n.type) ? { webhookId: `hook-${i}` } : {}),
  }));
  return { id, name: String(w.name), active: false, versionId: 'v-0', nodes, connections: structuredClone(w.connections), settings: { executionOrder: 'v1', timezone: 'Europe/Berlin' }, ...over };
}

describe('what counts as a change somebody made, and what an update keeps', () => {
  const key: ShippedWorkflow = 'approveByEmail';
  const { id } = SHIPPED_WORKFLOWS[key];
  const t = loadShipped(key);
  const keep = keepOf(key);

  it('what n8n changes and what a person sets is not a change: ids, positions, credentials, webhook ids, Set once values', () => {
    const w = asInstalled(t, 'w-1', { active: true });
    byName(w, 'Settings').parameters.assignments.assignments.find((a: any) => a.name === 'approver').value = 'boss@example.com';
    byName(w, 'Sign steps').parameters.approverAllowlist = 'boss@example.com';
    byName(w, 'Email signed steps').parameters.fromEmail = 'rpa@example.com';
    // Sticky notes are layout but for their text.
    const sticky = w.nodes.find((n) => n.type === 'n8n-nodes-base.stickyNote')!;
    Object.assign(sticky.parameters, { width: 999, height: 999, color: 3 });
    expect(differences(w, { nodes: keep(t, w), connections: t.connections })).toBeUndefined();
    expect(judge(w, keep, t)).toEqual({ state: 'current', version: PACKAGE_VERSION });
  });

  it("what n8n's editor does when it saves is not a change: a parameter left out at its default, an = taken off, a filter's defaults filled in", () => {
    const w = asInstalled(t, 'w-1');
    const rpa = w.nodes.find((n) => n.type === RPA)!;
    const dropped = Object.keys(rpa.parameters).find((k) => k !== 'operation' && k !== SHIPPED_WORKFLOW_PARAMETER)!;
    delete rpa.parameters[dropped];
    const ifNode = w.nodes.find((n) => /\.if$/.test(n.type) && n.parameters.conditions)!;
    delete ifNode.parameters.conditions.combinator;
    ifNode.parameters.conditions = { ...ifNode.parameters.conditions, combinator: 'and', options: { ...ifNode.parameters.conditions.options, caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 } };
    expect(differences(w, { nodes: keep(t, w), connections: t.connections })).toBeUndefined();
    const plain = { nodes: [{ name: 'A', type: 'x', typeVersion: 1, parameters: { mode: '=raw' } }], connections: {} };
    expect(differences({ ...plain, nodes: [{ ...plain.nodes[0], parameters: { mode: 'raw' } }] }, plain)).toBeUndefined();
    expect(differences({ ...plain, nodes: [{ ...plain.nodes[0], parameters: { mode: 'raw', extra: {} } }] }, plain)).toBeUndefined();
  });

  it('a change somebody made is named by node: added, removed, changed (a value, a new option, a node setting), and the links', () => {
    const w = asInstalled(t, 'w-1');
    w.nodes.push({ id: 'mine', name: 'My own node', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [0, 0], parameters: {} });
    w.nodes = w.nodes.filter((n) => n.name !== 'Email refusal');
    byName(w, 'Sign steps').parameters.options = { ...byName(w, 'Sign steps').parameters.options, signInsPerHour: 50 };
    byName(w, 'Mark pending').parameters.operation = 'get';
    byName(w, 'Version taken?').executeOnce = false;
    const d = differences(w, { nodes: keep(t, w), connections: t.connections })!;
    expect(d.added).toEqual(['My own node']);
    expect(d.removed).toEqual(['Email refusal']);
    expect(d.changed.sort()).toEqual(['Mark pending', 'Sign steps', 'Version taken?']);
    expect(d.connections).toBe(false);
    (w.connections as Record<string, unknown>)['My own node'] = { main: [[{ node: 'Sign steps', type: 'main', index: 0 }]] };
    expect(differences(w, { nodes: keep(t, w), connections: t.connections })!.connections).toBe(true);
    // A turned-off security setting is a change, not a default left out.
    const off = asInstalled(t, 'w-2');
    byName(off, 'Sign steps').parameters.requireSignedSteps = false;
    expect(differences(off, { nodes: keep(t, off), connections: t.connections })?.changed).toEqual(['Sign steps']);
  });

  it('one of an earlier version, or without a stamp, is "other", with how it differs from this version\'s template; a later one, "newer"', () => {
    const w = asInstalled(withStamp(t, { id, version: OLD }), 'w-1');
    expect(judge(w, keep, t)).toEqual({ state: 'other', version: OLD });
    byName(w, 'Mark pending').parameters.operation = 'get';
    expect(judge(w, keep, t)).toEqual({ state: 'other', version: OLD, edits: { added: [], removed: [], changed: ['Mark pending'], connections: false } });
    const none = asInstalled(unstamped(t), 'w-2');
    expect(stampOf(none)).toBeUndefined();
    expect(judge(none, keep, t)).toEqual({ state: 'other' });
    const later = withStamp(w, { id, version: '99.0.0' });
    expect(judge(later, keep, t)).toEqual({ state: 'newer', version: '99.0.0' });
  });

  it('an update keeps what a person set, node by node, and takes the rest from this version', () => {
    const w = asInstalled(older(key), 'w-1');
    byName(w, 'Settings').parameters.assignments.assignments.find((a: any) => a.name === 'approver').value = 'boss@example.com';
    const nodes = keep(t, w);
    expect(nodes.map((n) => n.name)).toEqual(t.nodes.map((n) => n.name));
    for (const n of nodes.filter((x) => x.type === RPA)) expect(n.parameters[SHIPPED_WORKFLOW_PARAMETER]).toEqual({ id, version: PACKAGE_VERSION });
    expect(byName({ nodes, connections: {} }, 'Settings').parameters.assignments.assignments.find((a: any) => a.name === 'approver').value).toBe('boss@example.com');
    const was = byName(w, 'Sign steps');
    expect(byName({ nodes, connections: {} }, 'Sign steps')).toMatchObject({ id: was.id, credentials: was.credentials });
  });

  it('an update of RPA: Operations keeps both its settings, Retention days and Pools that follow demand', () => {
    const ops: ShippedWorkflow = 'operations';
    const to = loadShipped(ops);
    const value = (nodes: Record<string, any>[], name: string) => byName({ nodes, connections: {} }, name).parameters.assignments.assignments[0].value;
    const w = asInstalled(older(ops), 'w-1');
    byName(w, 'Retention days').parameters.assignments.assignments[0].value = 30;
    byName(w, 'Pools that follow demand').parameters.assignments.assignments[0].value = 'night, weekend';
    const nodes = keepOf(ops)(to, w);
    expect(value(nodes, 'Retention days')).toBe(30);
    expect(value(nodes, 'Pools that follow demand')).toBe('night, weekend');
    // What a person sets there is no change somebody made.
    expect(differences(w, { nodes: keepOf(ops)(older(ops), w), connections: older(ops).connections })).toBeUndefined();
  });

  describe('a Run steps that runs an approved bot (Steps From → An Approved Bot) in this version', () => {
    const bot: ShippedWorkflow = 'scheduledBot';
    const to = loadShipped(bot);
    const run = (nodes: Record<string, any>[]) => byName({ nodes, connections: {} }, 'Run steps');

    it('a copy of the new shape keeps Approved Steps Workflow and Bot Name as set, which is no change; an expression there is not kept', () => {
      const w = asInstalled(to, 'w-1');
      Object.assign(byName(w, 'Run steps').parameters, { botName: 'my-feed', approvedStepsWorkflow: { __rl: true, mode: 'id', value: 'r-2' } });
      const notes: string[] = [];
      const nodes = keepOf(bot)(to, w, notes);
      expect(run(nodes).parameters).toMatchObject({ botName: 'my-feed', approvedStepsWorkflow: { __rl: true, mode: 'id', value: 'r-2' } });
      expect(differences(w, { nodes, connections: to.connections })).toBeUndefined();
      expect(notes).toEqual([]);
      byName(w, 'Run steps').parameters.approvedStepsWorkflow = { __rl: true, mode: 'id', value: '={{ $json.reader }}' };
      const after = keepOf(bot)(to, w, notes);
      expect(run(after).parameters.approvedStepsWorkflow).toEqual(run(to.nodes).parameters.approvedStepsWorkflow);
      expect(notes).toEqual(['pick RPA: Approved steps in "Run steps" → Approved Steps Workflow: it held an expression, which that field does not take, so it is empty now.']);
    });
  });

  it('an update keeps the Approved Steps Workflow picked on an Import Steps node, and is no change for it', () => {
    const entry: ShippedWorkflow = 'codingAgentAccess';
    const te = loadShipped(entry);
    const w = asInstalled(te, 'w-1');
    const picked = { __rl: true, mode: 'list', value: 'r-1', cachedResultName: 'RPA: Approved steps' };
    const node = byName(w, 'Import for approval');
    node.parameters.options = { ...node.parameters.options, approvedStepsWorkflowId: picked };
    const nodes = keepOf(entry)(te, w);
    expect(byName({ nodes, connections: {} }, 'Import for approval').parameters.options.approvedStepsWorkflowId).toEqual(picked);
    expect(differences(w, { nodes, connections: te.connections })).toBeUndefined();
  });
});

describe('syncShipped against n8n: every shipped workflow the setup command syncs', () => {
  const lines: string[] = [];
  beforeEach(() => {
    lines.length = 0;
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
      lines.push(String(chunk));
      return true;
    });
  });
  afterEach(() => vi.restoreAllMocks());
  const clientOf = (url: string) => createClient({ base: `${url}/api/v1`, apiKey: API_KEY, redact: (x: unknown) => String(x) });
  const list = async (client: ReturnType<typeof clientOf>) => {
    const l = await client.listAll('/workflows');
    if (!l.ok) throw new Error('no list');
    return l.items;
  };

  it('each one of this version, as a person set it up or changed it: left alone, nothing asked or written', async () => {
    const installed = SYNCED.map((k, i) => asInstalled(loadShipped(k), `w-${i}`, { active: i % 2 === 0 }));
    installed[0].nodes.find((n: any) => n.type !== 'n8n-nodes-base.stickyNote')!.notes = 'Changed by a person.';
    const fake = await n8n({ workflows: installed });
    const client = clientOf(fake.url);
    expect(await syncShipped({ client, workflows: await list(client), home: HOME }, SYNCED)).toEqual([]);
    expect(fake.posts()).toEqual([]);
    expect(lines.join('')).toBe('');
  });

  it('each one of an earlier version: named and kept, with no terminal to ask at; another project\'s and an archived one are left alone', async () => {
    const installed = SYNCED.map((k, i) => asInstalled(older(k), `w-${i}`));
    const theirs = asInstalled(older('approveByEmail'), 'w-theirs', { projectId: 'P-other' });
    const archived = { ...asInstalled(older('approveByEmail'), 'w-arch'), isArchived: true } as Wf;
    const fake = await n8n({ workflows: [...installed, theirs, archived] });
    const client = clientOf(fake.url);
    expect(await syncShipped({ client, workflows: await list(client), home: HOME }, SYNCED)).toEqual([]);
    expect(fake.posts()).toEqual([]);
    const out = lines.join('');
    SYNCED.forEach((k, i) => {
      expect(out, k).toContain(`The workflow "${installed[i].name}" (id w-${i}) is of RPA ${OLD}, not of this version (${PACKAGE_VERSION}), so this command cannot tell what was changed in it in n8n.\nIt differs from this version's:\n`);
      expect(out, k).toContain(`Kept "${installed[i].name}" (id w-${i}) as it is.`);
    });
    expect(out).toContain('Not updated: without a terminal this command does not ask. To update it, run this command again at a terminal and answer y.');
    expect(out).not.toContain('w-theirs');
    expect(out).not.toContain('w-arch');
  });

  it('what differs is named node by node, against this version\'s template', async () => {
    const id = SHIPPED_WORKFLOWS.approveByEmail.id;
    const mine = asInstalled(withStamp(loadShipped('approveByEmail'), { id, version: OLD }), 'w-mine');
    byName(mine, 'Mark pending').parameters.operation = 'get';
    const fake = await n8n({ workflows: [mine] });
    const client = clientOf(fake.url);
    expect(await syncShipped({ client, workflows: await list(client), home: HOME }, ['approveByEmail'])).toEqual([]);
    expect(fake.posts()).toEqual([]);
    expect(lines.join('')).toContain(`It differs from this version's:\n  Changed in n8n:        "Mark pending"\nAn update gives it version ${PACKAGE_VERSION}'s nodes and connections`);
  });

  it('found by its stamp under another name, by its name without one; not a workflow that only shares a name or a copied node', async () => {
    const renamed = asInstalled(older('helloWorld'), 'w-renamed', { name: 'My first bot' });
    const none = asInstalled(unstamped(loadShipped('oneTimeCode')), 'w-none');
    expect(stampOf(none)).toBeUndefined();
    const sameName: Wf = { id: 'w-name', name: 'RPA example: Connection check', active: false, versionId: 'v', nodes: [{ id: 'x', name: 'Mine', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [0, 0], parameters: {} }], connections: {}, settings: {} };
    const copied = asInstalled(loadShipped('approveByEmail'), 'w-copied', { name: 'My bot' });
    copied.nodes = copied.nodes.filter((n: any) => n.name === 'Sign steps');
    const fake = await n8n({ workflows: [renamed, none, sameName, copied] });
    const client = clientOf(fake.url);
    expect(await syncShipped({ client, workflows: await list(client), home: HOME }, SYNCED)).toEqual([]);
    expect(fake.posts()).toEqual([]);
    const out = lines.join('');
    expect(out).toContain(`Kept "My first bot" (id w-renamed) as it is.`);
    expect(out).toContain(`The workflow "${SHIPPED_WORKFLOWS.oneTimeCode.name}" (id w-none) is without an RPA stamp, not of this version (${PACKAGE_VERSION}), so this command cannot tell what was changed in it in n8n.\nAn update gives it`);
    expect(out).toContain(`Kept "${SHIPPED_WORKFLOWS.oneTimeCode.name}" (id w-none) as it is.`);
    expect(out).not.toContain('w-name');
    expect(out).not.toContain('w-copied');
  });
});
