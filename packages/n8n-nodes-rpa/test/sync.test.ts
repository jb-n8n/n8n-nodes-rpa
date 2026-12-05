// setup/sync.mts: how the setup command tells the shipped copy of a workflow from one somebody changed, what an update
// keeps, and the updates themselves against a fake n8n (test/fixtures/fake-n8n-api.ts), with an older release given
// here. The setup command's own runs are in setup-sync.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { SHIPPED_WORKFLOW_PARAMETER, SHIPPED_WORKFLOWS, stampOf, withStamp, type ShippedWorkflow } from '../nodes/Playwright/shipped-workflows.js';
import { createClient } from '../setup/n8n-api.mjs';
import {
  differences, judge, keptNodes, loadShipped, RELEASES, syncShipped, SYNCED, UNSTAMPED, type Releases, type Workflow,
} from '../setup/sync.mjs';
import { API_KEY, HOME, n8n, type Wf } from './fixtures/fake-n8n-api.js';

const OLD = '0.1.9';
const keepOf = (key: ShippedWorkflow) => (t: Workflow, o: Workflow, notes?: string[]) => keptNodes(t, o, SHIPPED_WORKFLOWS[key].id, notes);
const byName = (w: Workflow, name: string) => w.nodes.find((n) => n.name === name)!;
const RPA = 'n8n-nodes-rpa.playwright';

/**
 * An older release of a shipped workflow, made from this version's: one node's note says something else, one node less,
 * stamped OLD. What the updates below go from.
 */
function older(key: ShippedWorkflow): Workflow {
  const t = loadShipped(key);
  const working = t.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote' && !/[Tt]rigger$/.test(n.type));
  const gone = working.at(-1)!.name;
  const nodes = t.nodes.filter((n) => n.name !== gone).map((n) => (n.name === working[0].name ? { ...n, notes: 'As it was in the older version.' } : n));
  const connections = Object.fromEntries(Object.entries(t.connections).filter(([from]) => from !== gone).map(([from, kinds]) => [from, Object.fromEntries(Object.entries(kinds as Record<string, any[]>).map(([k, outs]) => [k, outs.map((out) => out.filter((c: any) => c.node !== gone))]))]));
  return withStamp({ ...t, nodes, connections }, { id: SHIPPED_WORKFLOWS[key].id, version: OLD });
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
    expect(judge(w, id, keep, t)).toEqual({ state: 'current', version: PACKAGE_VERSION });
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

  it('an older copy as it shipped is "shipped"; changed since, "edited", against what that version shipped; a later one, "newer"', () => {
    const releases: Releases = { [OLD]: { [id]: older(key) } };
    const w = asInstalled(older(key), 'w-1');
    expect(judge(w, id, keep, t, { releases })).toEqual({ state: 'shipped', version: OLD });
    byName(w, 'Mark pending').parameters.operation = 'get';
    expect(judge(w, id, keep, t, { releases })).toEqual({ state: 'edited', version: OLD, edits: { added: [], removed: [], changed: ['Mark pending'], connections: false } });
    expect(judge(w, id, keep, t, { releases: {} }).state).toBe('unknown');
    const later = withStamp(w, { id, version: '99.0.0' });
    expect(judge(later, id, keep, t, { releases })).toEqual({ state: 'newer', version: '99.0.0' });
  });

  it('a 0.2 copy (no stamp) is compared with what 0.2.0 shipped', () => {
    const shipped = RELEASES[UNSTAMPED][id];
    const w = asInstalled(shipped, 'w-1');
    expect(stampOf(w)).toBeUndefined();
    expect(judge(w, id, keep, t)).toEqual({ state: 'shipped', version: UNSTAMPED });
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

  it('an update of RPA: Operations keeps both its settings, Retention days and Pools that follow demand; one of 0.3.0 gets the pools empty', () => {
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
    // 0.3.0 shipped no Pools that follow demand: the update adds it as this version has it, empty, and keeps the rest.
    const was = asInstalled(RELEASES['0.3.0'][SHIPPED_WORKFLOWS[ops].id], 'w-2');
    byName(was, 'Retention days').parameters.assignments.assignments[0].value = 30;
    const up = keepOf(ops)(to, was);
    expect(up.map((n) => n.name)).toEqual(to.nodes.map((n) => n.name));
    expect(value(up, 'Pools that follow demand')).toBe('');
    expect(value(up, 'Retention days')).toBe(30);
  });

  it('an update of RPA: Operations from 0.3.0: List review items reads RPA Queue now, and List review items (RPA Control) takes the RPA Control credential it held', () => {
    const ops: ShippedWorkflow = 'operations';
    const to = loadShipped(ops);
    const control = { id: 'c-control', name: 'RPA Control' };
    const was = asInstalled(RELEASES['0.3.0'][SHIPPED_WORKFLOWS[ops].id], 'w-3');
    expect(byName(was, 'List review items').typeVersion).toBe(2);
    byName(was, 'List review items').credentials = { rpaControlApi: control };
    const up = { nodes: keepOf(ops)(to, was), connections: {} };
    expect(byName(up, 'List review items').typeVersion).toBe(2.1);
    expect(byName(up, 'List review items (RPA Control)')).toMatchObject({ typeVersion: 2, credentials: { rpaControlApi: control } });
    // Only that credential, and only from a node of the same type: nothing else of List review items is carried.
    byName(was, 'List review items').credentials = { playwrightBrowserApi: { id: 'c-1', name: 'Picked' } };
    expect(byName({ nodes: keepOf(ops)(to, was), connections: {} }, 'List review items (RPA Control)').credentials).toBeUndefined();
    // A copy of this version keeps what its own List review items (RPA Control) holds, or holds nothing.
    const now = asInstalled(to, 'w-4');
    byName(now, 'List review items (RPA Control)').credentials = undefined;
    byName(now, 'List review items').credentials = { rpaControlApi: control };
    expect(byName({ nodes: keepOf(ops)(to, now), connections: {} }, 'List review items (RPA Control)').credentials).toBeUndefined();
  });

  describe('a Run steps that runs an approved bot (Steps From → An Approved Bot) in this version', () => {
    const bot: ShippedWorkflow = 'scheduledBot';
    const to = loadShipped(bot);
    const READER_PICKED = { __rl: true, mode: 'list', value: 'r-1', cachedResultName: 'RPA: Approved steps' };
    const SIGNING = { id: 'c-sign', name: 'RPA Step Signing account' };
    /** The 0.3.0 copy of the scheduled bot example: Get active steps calls RPA: Approved steps, its row mapped into Run steps. */
    const was030 = () => {
      const w = asInstalled(RELEASES['0.3.0'][SHIPPED_WORKFLOWS[bot].id], 'w-030');
      for (const name of ['Get pending', 'Get active steps']) byName(w, name).parameters.workflowId = structuredClone(READER_PICKED);
      return w;
    };
    const run = (nodes: Record<string, any>[]) => byName({ nodes, connections: {} }, 'Run steps');

    it('the shape before Steps From becomes the new one: the workflow picked on Get active steps goes into Approved Steps Workflow, the name in Settings (which this version has not) into Bot Name', () => {
      const w = was030();
      expect(byName(w, 'Run steps').parameters.signature).toMatch(/^=\{\{ \$\('Get active steps'\)/);
      byName(w, 'Settings').parameters.assignments.assignments[0].value = 'my-feed';
      const notes: string[] = [];
      const nodes = keepOf(bot)(to, w, notes);
      expect(nodes.map((n) => n.name)).toEqual(to.nodes.map((n) => n.name));
      expect(nodes.map((n) => n.name)).not.toContain('Get active steps');
      // The same picker value, id and cached name: never an expression.
      expect(run(nodes).parameters).toMatchObject({ stepsFrom: 'approved', botName: 'my-feed', approvedStepsWorkflow: READER_PICKED });
      for (const key of ['steps', 'requireSignedSteps', 'signature', 'approvedBy']) expect(run(nodes).parameters).not.toHaveProperty(key);
      expect(run(nodes).parameters.options).not.toHaveProperty('expectedVersion');
      expect(run(nodes).parameters.options).not.toHaveProperty('name');
      // The Settings node goes: Bot Name is the one place of the bot's name now. Get pending keeps the workflow picked on it.
      expect(nodes.map((n) => n.name)).not.toContain('Settings');
      expect(byName({ nodes, connections: {} }, 'Get pending').parameters.workflowId).toEqual(READER_PICKED);
      expect(notes).toEqual([]);
      // As 0.3.0 shipped it, nothing picked yet: Bot Name as its Settings had it, Approved Steps Workflow unpicked.
      const fresh = keepOf(bot)(to, asInstalled(RELEASES['0.3.0'][SHIPPED_WORKFLOWS[bot].id], 'w-new'));
      expect(run(fresh).parameters).toMatchObject({ botName: 'example-feed', approvedStepsWorkflow: run(to.nodes).parameters.approvedStepsWorkflow });
    });

    it('an expression is never carried into Approved Steps Workflow or Bot Name: they stay as shipped, and the notes say what to do', () => {
      const w = was030();
      byName(w, 'Get active steps').parameters.workflowId = { __rl: true, mode: 'id', value: "={{ $('Settings').item.json.reader }}" };
      byName(w, 'Settings').parameters.assignments.assignments[0].value = "={{ $json.site }}-feed";
      const notes: string[] = [];
      const nodes = keepOf(bot)(to, w, notes);
      expect(run(nodes).parameters.approvedStepsWorkflow).toEqual(run(to.nodes).parameters.approvedStepsWorkflow);
      expect(run(nodes).parameters.botName).toBe('example-feed');
      expect(notes).toEqual([
        'pick RPA: Approved steps in "Run steps" → Approved Steps Workflow: "Get active steps" chose its workflow with an expression, which that field does not take, so it is empty now.',
        '"Run steps" → Bot Name is "example-feed", as shipped: the bot\'s name was set with an expression, which Bot Name does not take. Type the bot\'s name there.',
      ]);
      // A whole expression in place of the picker, and an Options → Name that reads anything but a settings field, alike.
      const other = was030();
      byName(other, 'Get active steps').parameters.workflowId = '={{ $json.reader }}';
      byName(other, 'Run steps').parameters.options.name = '={{ $json.name }}';
      const said: string[] = [];
      expect(run(keepOf(bot)(to, other, said)).parameters).toMatchObject({ botName: 'example-feed', approvedStepsWorkflow: run(to.nodes).parameters.approvedStepsWorkflow });
      expect(said).toHaveLength(2);
    });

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

    it('RPA Step Signing is not carried onto that Run steps (its slot is hidden there), and the notes say so and what an HMAC (0.2) approval then needs; its other credentials are', () => {
      const w = was030();
      const browser = byName(w, 'Run steps').credentials.playwrightBrowserApi;
      byName(w, 'Run steps').credentials = { ...byName(w, 'Run steps').credentials, playwrightScriptSigningApi: SIGNING };
      const notes: string[] = [];
      const nodes = keepOf(bot)(to, w, notes);
      expect(run(nodes).credentials).toEqual({ playwrightBrowserApi: browser });
      expect(notes).toEqual(['"Run steps" no longer holds the RPA Step Signing credential "RPA Step Signing account": with Steps From on An Approved Bot, Run Steps does not read it. A bot approved with a key pair needs nothing more. A bot approved in RPA 0.2 (an HMAC approval) runs only once the Legacy HMAC Key of the RPA Step Verification credential on "Run steps" holds the Signing Key of "RPA Step Signing account", or once it is approved again with a key pair.']);
      // No key goes anywhere: no node of the update holds that credential, and none gets RPA Step Verification from sync.
      expect(JSON.stringify(nodes)).not.toContain(SIGNING.id);
      expect(nodes.filter((x) => x.credentials?.rpaStepVerifyApi)).toEqual([]);
      // The one-time sign-in code of 0.3.0 alike: its Read the code from the app said so too.
      const code: ShippedWorkflow = 'oneTimeCode';
      const was = asInstalled(RELEASES['0.3.0'][SHIPPED_WORKFLOWS[code].id], 'w-code');
      byName(was, 'Read the code from the app').credentials = { ...byName(was, 'Read the code from the app').credentials, playwrightScriptSigningApi: SIGNING };
      const codeNotes: string[] = [];
      const codeNodes = keepOf(code)(loadShipped(code), was, codeNotes);
      expect(byName({ nodes: codeNodes, connections: {} }, 'Read the code from the app').credentials ?? {}).not.toHaveProperty('playwrightScriptSigningApi');
      expect(codeNotes).toEqual(['"Read the code from the app" no longer holds the RPA Step Signing credential "RPA Step Signing account": with Steps From on An Approved Bot, Run Steps does not read it. A bot approved with a key pair needs nothing more. A bot approved in RPA 0.2 (an HMAC approval) runs only once the Legacy HMAC Key of the RPA Step Verification credential on "Read the code from the app" holds the Signing Key of "RPA Step Signing account", or once it is approved again with a key pair.']);
      // The same on a copy of the new shape that holds one.
      const now = asInstalled(to, 'w-2');
      byName(now, 'Run steps').credentials = { playwrightScriptSigningApi: SIGNING };
      const said: string[] = [];
      expect(run(keepOf(bot)(to, now, said))).not.toHaveProperty('credentials');
      expect(said).toHaveLength(1);
    });

    it('RPA: One-time sign-in code of 0.3.0: Get app steps\' workflow and the name in Settings → appSteps go to Read the code from the app', () => {
      const code: ShippedWorkflow = 'oneTimeCode';
      const w = asInstalled(RELEASES['0.3.0'][SHIPPED_WORKFLOWS[code].id], 'w-code');
      byName(w, 'Get app steps').parameters.workflowId = structuredClone(READER_PICKED);
      byName(w, 'Settings').parameters.assignments.assignments.find((a: any) => a.name === 'appSteps').value = 'my-authenticator';
      const notes: string[] = [];
      const t1 = loadShipped(code);
      const nodes = keepOf(code)(t1, w, notes);
      expect(nodes.map((n) => n.name)).toEqual(t1.nodes.map((n) => n.name));
      expect(byName({ nodes, connections: {} }, 'Read the code from the app').parameters).toMatchObject({ stepsFrom: 'approved', botName: 'my-authenticator', approvedStepsWorkflow: READER_PICKED });
      expect(notes).toEqual([]);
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
  const releases: Releases = { ...RELEASES, [OLD]: Object.fromEntries(SYNCED.map((k) => [SHIPPED_WORKFLOWS[k].id, older(k)])) };
  const clientOf = (url: string) => createClient({ base: `${url}/api/v1`, apiKey: API_KEY, redact: (x: unknown) => String(x) });
  const list = async (client: ReturnType<typeof clientOf>) => {
    const l = await client.listAll('/workflows');
    if (!l.ok) throw new Error('no list');
    return l.items;
  };

  it('each one, from an older stamp: updated to this version, credentials kept, published again when it was; a second run writes nothing', async () => {
    const installed = SYNCED.map((k, i) => asInstalled(older(k), `w-${i}`, { active: i % 2 === 0 }));
    const fake = await n8n({ workflows: installed });
    const client = clientOf(fake.url);
    const said = await syncShipped({ client, workflows: await list(client), home: HOME }, SYNCED, { releases });
    expect(said).toHaveLength(SYNCED.length);
    SYNCED.forEach((k, i) => {
      const w = fake.state.workflows.find((x) => x.id === `w-${i}`)!;
      const t = loadShipped(k);
      expect(stampOf(w), k).toEqual({ id: SHIPPED_WORKFLOWS[k].id, version: PACKAGE_VERSION });
      expect(w.nodes.map((n: any) => n.name), k).toEqual(t.nodes.map((n) => n.name));
      expect(w.connections, k).toEqual(t.connections);
      expect(w.name, k).toBe(installed[i].name);
      expect(w.settings, k).toEqual(installed[i].settings);
      for (const n of installed[i].nodes.filter((x: any) => x.credentials)) expect(byName(w, n.name)?.credentials, `${k}: ${n.name}`).toEqual(n.credentials);
      expect(w.active, k).toBe(i % 2 === 0);
      expect(said[i]).toBe(`Updated "${installed[i].name}" (id w-${i}) from version ${OLD} to ${PACKAGE_VERSION}.`);
    });
    const writes = fake.posts().length;
    expect(await syncShipped({ client, workflows: await list(client), home: HOME }, SYNCED, { releases })).toEqual([]);
    expect(fake.posts()).toHaveLength(writes);
  });

  it('one somebody changed: named, node by node, and kept (no terminal to ask at); another project\'s and an archived one are left alone', async () => {
    const mine = asInstalled(older('approveByEmail'), 'w-mine');
    byName(mine, 'Mark pending').parameters.operation = 'get';
    const theirs = asInstalled(older('approveByEmail'), 'w-theirs', { projectId: 'P-other' });
    const archived = { ...asInstalled(older('approveByEmail'), 'w-arch'), isArchived: true } as Wf;
    const fake = await n8n({ workflows: [mine, theirs, archived] });
    const client = clientOf(fake.url);
    const said = await syncShipped({ client, workflows: await list(client), home: HOME }, ['approveByEmail'], { releases });
    expect(said).toEqual([]);
    expect(fake.posts()).toEqual([]);
    const out = lines.join('');
    expect(out).toContain(`The workflow "RPA: Approve by email" (id w-mine) was changed in n8n since RPA ${OLD} shipped it:\n  Changed in n8n:        "Mark pending"\n`);
    expect(out).toContain('Not updated: without a terminal this command does not ask. To update it, run this command again at a terminal and answer y.');
    expect(out).toContain(`Kept "RPA: Approve by email" (id w-mine) as it is, at version ${OLD}.`);
    expect(out).not.toContain('w-theirs');
    expect(out).not.toContain('w-arch');
  });

  it('the scheduled bot example of the shape before Steps From: updated to the new shape, and what could not be kept is said', async () => {
    const id = SHIPPED_WORKFLOWS.scheduledBot.id;
    // 0.3.0's copy, as an older stamp: Get active steps calls RPA: Approved steps by an expression, Run steps holds RPA Step Signing.
    const before = withStamp(RELEASES['0.3.0'][id], { id, version: OLD });
    const w = asInstalled(before, 'w-feed', { active: true });
    byName(w, 'Get pending').parameters.workflowId = { __rl: true, mode: 'list', value: 'r-1', cachedResultName: 'RPA: Approved steps' };
    byName(w, 'Get active steps').parameters.workflowId = { __rl: true, mode: 'id', value: '={{ $json.reader }}' };
    byName(w, 'Run steps').credentials = { ...byName(w, 'Run steps').credentials, playwrightScriptSigningApi: { id: 'c-sign', name: 'RPA Step Signing account' } };
    const fake = await n8n({ workflows: [w] });
    const client = clientOf(fake.url);
    const said = await syncShipped({ client, workflows: await list(client), home: HOME }, ['scheduledBot'], { releases: { ...RELEASES, [OLD]: { [id]: before } } });
    expect(said).toEqual([`Updated "${w.name}" (id w-feed) from version ${OLD} to ${PACKAGE_VERSION}.`]);
    const after = fake.state.workflows.find((x) => x.id === 'w-feed')!;
    const t = loadShipped('scheduledBot');
    expect(after.nodes.map((n: any) => n.name)).toEqual(t.nodes.map((n) => n.name));
    expect(byName(after, 'Run steps').parameters).toMatchObject({ stepsFrom: 'approved', botName: 'example-feed', approvedStepsWorkflow: byName(t, 'Run steps').parameters.approvedStepsWorkflow });
    expect(byName(after, 'Run steps').credentials).not.toHaveProperty('playwrightScriptSigningApi');
    expect(byName(after, 'Get pending').parameters.workflowId).toMatchObject({ value: 'r-1' });
    expect(after.active).toBe(true);
    const out = lines.join('');
    expect(out).toContain(`Note: in "${w.name}" (id w-feed), pick RPA: Approved steps in "Run steps" → Approved Steps Workflow: "Get active steps" chose its workflow with an expression, which that field does not take, so it is empty now.\n`);
    expect(out).toContain(`Note: in "${w.name}" (id w-feed), "Run steps" no longer holds the RPA Step Signing credential "RPA Step Signing account": with Steps From on An Approved Bot, Run Steps does not read it. A bot approved with a key pair needs nothing more. A bot approved in RPA 0.2 (an HMAC approval) runs only once the Legacy HMAC Key of the RPA Step Verification credential on "Run steps" holds the Signing Key of "RPA Step Signing account", or once it is approved again with a key pair.\n`);
  });

  it('found by its stamp under another name, by its name without one; not a workflow that only shares a name or a copied node', async () => {
    const renamed = asInstalled(older('helloWorld'), 'w-renamed', { name: 'My first bot' });
    const unstamped = asInstalled(RELEASES[UNSTAMPED][SHIPPED_WORKFLOWS.oneTimeCode.id], 'w-02');
    const sameName: Wf = { id: 'w-name', name: 'RPA example: Connection check', active: false, versionId: 'v', nodes: [{ id: 'x', name: 'Mine', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [0, 0], parameters: {} }], connections: {}, settings: {} };
    const copied = asInstalled(loadShipped('approveByEmail'), 'w-copied', { name: 'My bot' });
    copied.nodes = copied.nodes.filter((n: any) => n.name === 'Sign steps');
    const fake = await n8n({ workflows: [renamed, unstamped, sameName, copied] });
    const client = clientOf(fake.url);
    const said = await syncShipped({ client, workflows: await list(client), home: HOME }, SYNCED, { releases });
    expect(said.sort()).toEqual([
      `Updated "My first bot" (id w-renamed) from version ${OLD} to ${PACKAGE_VERSION}.`,
      `Updated "${SHIPPED_WORKFLOWS.oneTimeCode.was}" (id w-02) from version ${UNSTAMPED} or earlier to ${PACKAGE_VERSION}.`,
    ].sort());
    expect(fake.state.workflows.find((w) => w.id === 'w-renamed')!.name).toBe('My first bot');
    expect(fake.state.workflows.find((w) => w.id === 'w-name')!.nodes).toEqual(sameName.nodes);
    expect(fake.state.workflows.find((w) => w.id === 'w-copied')!.nodes).toEqual(copied.nodes);
  });
});
