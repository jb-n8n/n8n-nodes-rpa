// RPA: Operations (templates/operations.json): a daily retention pass over the Data Tables, a check every 5 minutes of
// List Machines and of the approved versions that mails what began and what ended, and an Error Trigger for failed runs,
// all through one alert node. Its Code nodes are run here as n8n runs them (Run Once for All Items), on List Machines
// items in the shape the node gives them, with the workflow's static data kept from one run to the next. Then the
// setup command's --alerts, against a fake n8n.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GUIDANCE, PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { NODE_VERSION } from '../nodes/Playwright/config.js';
import { CONTROL_REVIEW_FIELDS, RPA_QUEUE } from '../nodes/Playwright/control.js';
import { LIST_MACHINES_NEEDS_CONTROL_CREDENTIAL } from '../nodes/Playwright/operations/listMachines.js';
import { LIST_REVIEW_NEEDS_CREDENTIAL } from '../nodes/Playwright/operations/listReviewItems.js';
/** What the review node of RPA Control's queues said without its credential (the node goes in the next change). */
const LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL = 'This operation reads RPA Control: attach an RPA Control credential.';
import { RUN_TABLE, STEPS_TABLE } from '../nodes/Playwright/rows.js';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { API_KEY, n8n, run, type Cred, type Wf } from './fixtures/fake-n8n-api.js';
import { byName, expectChecklist, load, sticky, table, targets, type Template } from './template-harness.js';

const t: Template = load('operations.json');
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const daysAgo = (days: number) => ago(days * 24 * 60);

// eslint-disable-next-line @typescript-eslint/no-empty-function
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<{ json: Record<string, unknown> }[]>;
type Json = Record<string, unknown>;
/**
 * Runs a Code node's JavaScript as n8n's Code node does (Run Once for All Items): `input` are the items it gets, `ran` the
 * output of each node before it ($('<node>')), `staticData` the workflow's static data ($getWorkflowStaticData('global')):
 * pass the same object to two runs for one workflow.
 */
async function runCode(name: string, input: Json[], ran: Record<string, Json[]> = {}, staticData: Json = {}) {
  const code = String(byName(t, name).parameters.jsCode);
  const $ = (node: string) => {
    const items = ran[node];
    if (!items) throw new Error(`the code reads ${node}, which did not run`);
    return { all: () => items.map((json) => ({ json })), first: () => ({ json: items[0] }) };
  };
  const $getWorkflowStaticData = (type: string) => {
    if (type !== 'global') throw new Error(`static data ${type}`);
    return staticData;
  };
  const out = await new AsyncFunction('$input', '$', '$getWorkflowStaticData', code)(
    { all: () => input.map((json) => ({ json })), first: () => ({ json: input[0] }) }, $, $getWorkflowStaticData,
  );
  return out.map((i) => i.json);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('operations.json: one workflow, three parts, one alert node', () => {
  it('is RPA: Operations, a shipped workflow', () => {
    expect(t.name).toBe('RPA: Operations');
    expect(SHIPPED_WORKFLOWS.operations).toEqual({ id: 'operations', name: 'RPA: Operations', was: null, file: 'operations.json' });
  });

  it('runs every day, every 5 minutes, and when a workflow that has it as its Error Workflow fails', () => {
    expect(byName(t, 'Every day')).toMatchObject({ type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: [{ field: 'days', triggerAtHour: 3 }] } } });
    expect(byName(t, 'Every 5 minutes')).toMatchObject({ type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 5 }] } } });
    expect(byName(t, 'When a bot workflow fails').type).toBe('n8n-nodes-base.errorTrigger');
    const chain = (from: string): string[] => {
      const next = targets(t, from)[0] ?? [];
      return next.length === 1 ? [from, ...chain(next[0])] : [from];
    };
    expect(chain('Every day')).toEqual([
      'Every day', 'Retention days', 'Cutoff', 'Create steps table for retention', 'Create run log table', 'Delete old runs', 'All step rows', 'Step rows to delete', 'Delete step rows', 'Retention done',
    ]);
    expect(chain('Every 5 minutes')).toEqual([
      'Every 5 minutes', 'Pools that follow demand', 'Create steps table', 'List machines', 'List review items', 'List review items (RPA Control)', 'Approved versions', 'What changed', 'Send alert',
    ]);
    expect(chain('When a bot workflow fails')).toEqual(['When a bot workflow fails', 'Failed run', 'Send alert']);
  });

  it('has one alert node, a mail, whose address the setup command sets; its subject and text come from the item', () => {
    const alerts = t.nodes.filter((n) => /emailSend|slack|microsoftTeams|pagerDuty|httpRequest|telegram/i.test(n.type));
    expect(alerts.map((n) => n.name)).toEqual(['Send alert']);
    expect(byName(t, 'Send alert')).toMatchObject({
      type: 'n8n-nodes-base.emailSend', typeVersion: 2.1,
      parameters: { operation: 'send', toEmail: '', subject: '={{ $json.subject }}', emailFormat: 'text', text: '={{ $json.text }}' },
    });
  });

  it('needs no credential beyond the shipped workflows\' own: a mail account on Send alert, RPA Queue on List review items, RPA Control on List machines and List review items (RPA Control)', () => {
    expect(byName(t, 'List machines')).toMatchObject({ type: 'n8n-nodes-rpa.playwright', typeVersion: 2, parameters: { operation: 'listMachines' }, onError: 'continueRegularOutput', alwaysOutputData: true });
    // List review items reads RPA Queue (node version 2.1); List review items (RPA Control), at version 2, the queues RPA
    // Control made on 0.3.0. Each goes on with an error item when its credential is missing, so nothing runs red.
    expect(NODE_VERSION).toBe(2.1);
    expect(byName(t, 'List review items')).toMatchObject({ type: 'n8n-nodes-rpa.playwright', typeVersion: NODE_VERSION, parameters: { operation: 'listReviewItems' }, onError: 'continueRegularOutput', alwaysOutputData: true });
    expect(byName(t, 'List review items (RPA Control)')).toMatchObject({ type: 'n8n-nodes-rpa.playwright', typeVersion: 2, parameters: { operation: 'listReviewItems' }, onError: 'continueRegularOutput', alwaysOutputData: true });
    // It asks once, whatever List machines gave: Approved versions after it still reads the table once.
    expect(byName(t, 'Approved versions')).toMatchObject({ executeOnce: true, alwaysOutputData: true });
    const types = new Set(t.nodes.map((n) => n.type));
    expect([...types].sort()).toEqual([
      'n8n-nodes-base.code', 'n8n-nodes-base.dataTable', 'n8n-nodes-base.emailSend', 'n8n-nodes-base.errorTrigger', 'n8n-nodes-base.scheduleTrigger', 'n8n-nodes-base.set',
      'n8n-nodes-base.stickyNote', 'n8n-nodes-rpa.playwright',
    ]);
    // The Data Tables it reads and deletes from: the two the shipped workflows write.
    const tables = new Set(t.nodes.filter((n) => n.type === 'n8n-nodes-base.dataTable' && n.parameters.resource === 'row').map((n) => table(n).dataTableId.value));
    expect([...tables].sort()).toEqual([RUN_TABLE, STEPS_TABLE]);
  });

  it('saves no successful execution (a check every 5 minutes would fill the database with the steps table), and is not for the MCP', () => {
    expect(t.settings).toMatchObject({ executionOrder: 'v1', saveDataSuccessExecution: 'none', availableInMCP: false });
  });

  it('says on a sticky how to set it up, and that an operator may replace Send alert', () => {
    const set = sticky(t, 'Set once');
    expectChecklist(set.content);
    expect(set.content).toContain('npx n8n-nodes-rpa setup --alerts <address>');
    expect(set.content).toContain('Error Workflow');
    expect(set.content).toMatch(/replace \*\*Send alert\*\* with a Slack, Microsoft Teams, PagerDuty or HTTP Request node/);
    expect(sticky(t, 'Change if you need').content).toContain('`retentionDays` in **Retention days**');
    expect(sticky(t, 'Change if you need').content).toContain('`poolsThatFollowDemand` in **Pools that follow demand**: the pools whose machines are powered off on purpose');
    expect(sticky(t, 'About this workflow').content).toContain('A machine of a pool in **Pools that follow demand** is not mailed when it goes offline or comes back.');
  });
});

describe('the retention pass', () => {
  const retention = (byName(t, 'Retention days').parameters.assignments as { assignments: { name: string; value: unknown; type: string }[] }).assignments;

  it('keeps 90 days by default, one value at the top of the workflow', () => {
    expect(retention).toEqual([expect.objectContaining({ name: 'retentionDays', value: 90, type: 'number' })]);
  });

  it('Cutoff: retentionDays before now; anything but a whole number of days from 1 to 3650 stops the pass before any delete', async () => {
    expect(await runCode('Cutoff', [{ retentionDays: 90 }])).toEqual([{ retentionDays: 90, cutoff: daysAgo(90) }]);
    expect(await runCode('Cutoff', [{ retentionDays: 1 }])).toEqual([{ retentionDays: 1, cutoff: daysAgo(1) }]);
    for (const bad of [0, -5, 1.5, 3651, '90', '', null, undefined, Number.NaN]) {
      await expect(runCode('Cutoff', [{ retentionDays: bad }]), String(bad)).rejects.toThrow('retentionDays in Retention days must be a whole number of days from 1 to 3650. Nothing was deleted.');
    }
  });

  it('Delete old runs: every playwright_runs row made before the cutoff, once', () => {
    const del = byName(t, 'Delete old runs');
    expect(del).toMatchObject({ executeOnce: true, alwaysOutputData: true });
    expect(table(del)).toMatchObject({
      resource: 'row', operation: 'deleteRows', dataTableId: { value: RUN_TABLE }, matchType: 'allConditions',
      filters: { conditions: [{ keyName: 'createdAt', condition: 'lt', keyValue: "={{ $('Cutoff').first().json.cutoff }}" }] },
    });
    expect(del.parameters.options).toEqual({});
  });

  const cutoff = { retentionDays: 90, cutoff: daysAgo(90) };
  const row = (id: number, name: string, version: number, status: string, changedDaysAgo: number) => ({
    id, name, version, status, steps: '{"steps":[]}', signature: 's', createdAt: daysAgo(changedDaysAgo + 1), updatedAt: daysAgo(changedDaysAgo),
  });
  const toDelete = async (rows: Json[]) => (await runCode('Step rows to delete', rows, { Cutoff: [cutoff] })).map((j) => j.id);

  it('Step rows to delete: old rejected rows, and old superseded rows below the highest approved version of their name', async () => {
    expect(await toDelete([
      row(1, 'orders', 1, 'superseded', 400), row(2, 'orders', 2, 'superseded', 200), row(3, 'orders', 3, 'active', 300),
      row(4, 'orders', 4, 'rejected', 120), row(5, 'orders', 5, 'rejected', 10), row(6, 'orders', 6, 'superseded', 30),
    ])).toEqual([1, 2, 4]);
  });

  it('keeps every active row, however old, and every pending, failed or expired row', async () => {
    expect(await toDelete([
      row(1, 'orders', 1, 'active', 900), row(2, 'orders', 2, 'active', 800), row(3, 'orders', 3, 'pending', 500), row(4, 'orders', 4, 'failed', 500), row(5, 'orders', 5, 'expired', 500),
    ])).toEqual([0]);
  });

  it('keeps the highest approved version of a name, also when it is superseded (rolled back, or retired with no active row)', async () => {
    // Rolled back: version 3 active, version 5 superseded. 5 stays, so the way forward stays; 4 goes.
    expect(await toDelete([row(1, 'orders', 3, 'active', 400), row(2, 'orders', 4, 'superseded', 400), row(3, 'orders', 5, 'superseded', 400)])).toEqual([2]);
    // Retired: no active row at all.
    expect(await toDelete([row(1, 'old-bot', 1, 'superseded', 400), row(2, 'old-bot', 2, 'superseded', 400)])).toEqual([1]);
    // Two rows of the highest version (two approvals saved at one moment): both stay.
    expect(await toDelete([row(1, 'orders', 2, 'active', 400), row(2, 'orders', 2, 'superseded', 400)])).toEqual([0]);
  });

  it('keeps a row whose time or version it cannot read, and gives id 0 (no row has it) when nothing goes, so the pass still ends', async () => {
    expect(await toDelete([{ ...row(1, 'orders', 1, 'rejected', 400), updatedAt: 'soon', createdAt: undefined }, { ...row(2, 'orders', Number.NaN, 'superseded', 400) }, row(3, 'orders', 3, 'active', 1)])).toEqual([0]);
    // The empty item a read with no row gives.
    expect(await toDelete([{}])).toEqual([0]);
  });

  it('Delete step rows: each row by its id, and never an active one, whatever the id', () => {
    expect(table(byName(t, 'Delete step rows'))).toMatchObject({
      resource: 'row', operation: 'deleteRows', dataTableId: { value: STEPS_TABLE }, matchType: 'allConditions',
      filters: { conditions: [{ keyName: 'id', condition: 'eq', keyValue: '={{ $json.id }}' }, { keyName: 'status', condition: 'neq', keyValue: 'active' }] },
    });
    expect(byName(t, 'All step rows')).toMatchObject({ executeOnce: true, alwaysOutputData: true, parameters: { operation: 'get', returnAll: true } });
  });

  it('Retention done: counts the rows each delete removed, and keeps the last 30 passes in the static data', async () => {
    const staticData: Json = { retention: Array.from({ length: 30 }, (_, i) => ({ at: `pass ${i}` })) };
    const out = await runCode('Retention done', [{ id: 7 }, { id: 9 }], {
      Cutoff: [cutoff], 'Delete old runs': [{ id: 11, name: 'orders' }, { id: 12, name: 'orders' }, { id: 13, name: 'orders' }], 'Delete step rows': [{ id: 7 }, { id: 9 }, {}],
    }, staticData);
    const done = { at: new Date(NOW).toISOString(), retentionDays: 90, cutoff: daysAgo(90), runRowsDeleted: 3, stepRowsDeleted: 2 };
    expect(out).toEqual([done]);
    expect(staticData.retention).toHaveLength(30);
    expect((staticData.retention as Json[]).at(-1)).toEqual(done);
    expect((staticData.retention as Json[])[0]).toEqual({ at: 'pass 1' });
    // Nothing deleted: the empty items a delete with nothing to delete gives.
    expect(await runCode('Retention done', [{}], { Cutoff: [cutoff], 'Delete old runs': [{}], 'Delete step rows': [{}] }, {})).toEqual([{ ...done, runRowsDeleted: 0, stepRowsDeleted: 0 }]);
  });
});

/** A List Machines item, as the node gives it (CONTROL_MACHINE_FIELDS). */
const machine = (name: string, over: Json = {}): Json => ({
  name, pool: 'finance', status: 'active', online: true, busy: false, version: PACKAGE_VERSION, lastSeen: ago(0), policyHash: 'a'.repeat(64), ...over,
});
/** The error item List Machines gives with Continue (regular output). */
const listFailed = (message: string): Json => ({ error: message, message, details: { configError: true, code: null } });

describe('the check every 5 minutes: each state mailed once when it begins and once when it ends', () => {
  let staticData: Json;
  beforeEach(() => {
    staticData = {};
  });
  /** The item Pools that follow demand gives: as shipped, no pool. */
  const NO_POOLS: Json = { poolsThatFollowDemand: '' };
  /** `review`: what List review items (RPA Queue) gives; `controlReview`: what List review items (RPA Control) gives. */
  const check = (machines: Json[], approved: Json[] = [{}], review: Json[] = [], demand: Json = NO_POOLS, controlReview: Json[] = []) => runCode('What changed', approved, {
    'Pools that follow demand': [demand], 'List machines': machines.length ? machines : [{}], 'List review items': review.length ? review : [{}],
    'List review items (RPA Control)': controlReview.length ? controlReview : [{}],
  }, staticData);
  const one = async (machines: Json[], approved?: Json[], review?: Json[], demand?: Json, controlReview?: Json[]) => {
    const out = await check(machines, approved, review, demand, controlReview);
    expect(out.length).toBeLessThanOrEqual(1);
    return out[0] as { subject: string; text: string; began: number; ended: number; open: number } | undefined;
  };

  it("NODE_VERSION in the code is this package's version", () => {
    expect(String(byName(t, 'What changed').parameters.jsCode)).toContain(`const NODE_VERSION = '${PACKAGE_VERSION}';`);
  });

  it('sends nothing while all is well, and nothing for a machine list that is empty', async () => {
    expect(await one([machine('win-01'), machine('win-02')])).toBeUndefined();
    expect(await one([])).toBeUndefined();
    expect(staticData.open).toEqual({});
  });

  it('offline for over 5 minutes: begins, is not sent again, ends when the machine is back', async () => {
    expect(await one([machine('win-01', { online: false, lastSeen: ago(3) })])).toBeUndefined();
    const began = await one([machine('win-01', { online: false, lastSeen: ago(6) })]);
    expect(began).toMatchObject({ subject: 'RPA Operations: 1 began, 0 ended', began: 1, ended: 0, open: 1 });
    expect(began?.text).toBe(`Began (1):\n- Machine win-01 (pool finance) is offline, last seen ${ago(6)}.\n\nOpen now: 1.`);
    expect(await one([machine('win-01', { online: false, lastSeen: ago(11) })])).toBeUndefined();
    const ended = await one([machine('win-01')]);
    expect(ended?.subject).toBe('RPA Operations: 0 began, 1 ended');
    expect(ended?.text).toBe(`Ended (1):\n- Machine win-01 (pool finance) is offline, last seen ${ago(6)}.\n\nOpen now: 0.`);
    expect(await one([machine('win-01')])).toBeUndefined();
    // Never seen at all.
    expect((await one([machine('win-02', { online: false, lastSeen: null })]))?.text).toContain('Machine win-02 (pool finance) is offline, last seen never.');
  });

  it('Pools that follow demand: one text field, empty by default, set before the check and read by What changed by its name', () => {
    const n = byName(t, 'Pools that follow demand');
    expect(n).toMatchObject({ type: 'n8n-nodes-base.set', typeVersion: 3.4, parameters: { options: {} } });
    expect((n.parameters.assignments as { assignments: unknown[] }).assignments).toEqual([expect.objectContaining({ name: 'poolsThatFollowDemand', value: '', type: 'string' })]);
    expect(String(byName(t, 'What changed').parameters.jsCode)).toContain("$('Pools that follow demand').first()?.json?.poolsThatFollowDemand");
  });

  describe('a pool whose machines are powered off on purpose (Pools that follow demand)', () => {
    const away = { online: false, lastSeen: ago(60) };
    const offlineLine = (name: string) => `- Machine ${name} (pool finance) is offline, last seen ${ago(60)}.`;

    it('its machine offline for an hour is not mailed, nor when it comes back; a machine of another pool still is', async () => {
      const demand = { poolsThatFollowDemand: 'night' };
      const out = await one([machine('win-01', { pool: 'night', ...away }), machine('win-02', away)], undefined, undefined, demand);
      expect(out?.text).toBe(`Began (1):\n${offlineLine('win-02')}\n\nOpen now: 1.`);
      expect(await one([machine('win-01', { pool: 'night' }), machine('win-02', away)], undefined, undefined, demand)).toBeUndefined();
      expect(Object.keys(staticData.open as Json)).toEqual(['offline:win-02']);
    });

    it('names compare as RPA Control compares them: without ASCII case, spaces around each name and empty entries left out', async () => {
      const machines = [machine('win-01', { pool: 'Night-Shift', ...away }), machine('win-02', { pool: 'weekend.pool', ...away }), machine('win-03', away)];
      expect(await one(machines, undefined, undefined, { poolsThatFollowDemand: ' night-shift , ,WEEKEND.POOL,, FINANCE ' })).toBeUndefined();
      expect(staticData.open).toEqual({});
      // A name is a whole entry: part of a name, or a name with a space inside, is another pool.
      expect((await one(machines, undefined, undefined, { poolsThatFollowDemand: 'night, weekend pool, fin' }))?.began).toBe(3);
    });

    it('every other check still holds for its machines: an older version, an enrollment waiting, different runner policies', async () => {
      const out = await one([
        machine('win-01', { ...away, version: '0.1.9' }), machine('win-02', { policyHash: 'b'.repeat(64) }), machine('win-03'),
        machine('win-09', { status: 'pending', online: false, lastSeen: null, version: null, policyHash: null }),
      ], undefined, undefined, { poolsThatFollowDemand: 'finance' });
      expect(out?.text).toBe([
        'Began (3):', `- Machine win-01 (pool finance) runs version 0.1.9, older than this package's ${PACKAGE_VERSION}.`,
        '- Machine win-09 (pool finance) waits for its enrollment to be approved in RPA Control.',
        '- Pool finance: its machines hold 2 different runner policies. Not the one most of them hold: win-02.', '', 'Open now: 3.',
      ].join('\n'));
    });

    it('an offline state open when its pool is listed closes without a mail, its other states stay; off the list, it is a state again', async () => {
      const off = machine('win-01', { ...away, version: '0.1.9' });
      expect((await one([off]))?.began).toBe(2);
      expect(await one([off], undefined, undefined, { poolsThatFollowDemand: 'finance' })).toBeUndefined();
      expect(Object.keys(staticData.open as Json)).toEqual(['version:win-01']);
      expect((await one([off]))?.text).toBe(`Began (1):\n${offlineLine('win-01')}\n\nOpen now: 2.`);
      // Listed again while it is back online: closed without a mail too.
      expect(await one([machine('win-01', { version: '0.1.9' })], undefined, undefined, { poolsThatFollowDemand: 'finance' })).toBeUndefined();
      expect(Object.keys(staticData.open as Json)).toEqual(['version:win-01']);
    });

    it('an empty, missing or non-text value changes nothing: the offline machine is mailed', async () => {
      for (const demand of [NO_POOLS, { poolsThatFollowDemand: ' , ' }, {}, { poolsThatFollowDemand: null }, { poolsThatFollowDemand: ['finance'] }, { poolsThatFollowDemand: 7 }]) {
        staticData.open = {};
        expect((await one([machine('win-01', away)], undefined, undefined, demand))?.text, JSON.stringify(demand)).toBe(`Began (1):\n${offlineLine('win-01')}\n\nOpen now: 1.`);
      }
    });
  });

  it('an older version: below this package\'s, a pre-release before its release; ends when it is updated', async () => {
    const older = await one([machine('win-01', { version: '0.1.9' }), machine('win-02', { version: `${PACKAGE_VERSION}-beta.1` }), machine('win-03', { version: '9.0.0' }), machine('win-04', { version: 'dev' }), machine('win-05', { version: null })]);
    expect(older?.text).toBe([
      'Began (2):', `- Machine win-01 (pool finance) runs version 0.1.9, older than this package's ${PACKAGE_VERSION}.`,
      `- Machine win-02 (pool finance) runs version ${PACKAGE_VERSION}-beta.1, older than this package's ${PACKAGE_VERSION}.`, '', 'Open now: 2.',
    ].join('\n'));
    expect(await one([machine('win-01', { version: '0.1.10' }), machine('win-02', { version: `${PACKAGE_VERSION}-beta.2` })])).toBeUndefined();
    expect((await one([machine('win-01'), machine('win-02', { version: `${PACKAGE_VERSION}-beta.2` })]))?.subject).toBe('RPA Operations: 0 began, 1 ended');
  });

  it('an enrollment waiting for approval: begins while pending, ends when approved', async () => {
    expect((await one([machine('win-09', { status: 'pending', online: false, lastSeen: null, version: null, policyHash: null })]))?.text)
      .toBe('Began (1):\n- Machine win-09 (pool finance) waits for its enrollment to be approved in RPA Control.\n\nOpen now: 1.');
    expect(await one([machine('win-09', { status: 'pending', online: false, lastSeen: null, version: null, policyHash: null })])).toBeUndefined();
    expect((await one([machine('win-09')]))?.text).toContain('Ended (1):\n- Machine win-09 (pool finance) waits for its enrollment to be approved in RPA Control.');
    // A revoked machine is not watched.
    expect(await one([machine('win-09'), machine('win-10', { status: 'revoked', online: false, lastSeen: null })])).toBeUndefined();
  });

  it('policy hash drift: a pool whose machines hold different runner policies names the ones that differ, never a hash', async () => {
    const odd = 'b'.repeat(64);
    const drift = await one([machine('win-01'), machine('win-02'), machine('win-03', { policyHash: odd }), machine('win-04', { pool: 'hr', policyHash: odd }), machine('win-05', { policyHash: null })]);
    expect(drift?.text).toBe('Began (1):\n- Pool finance: its machines hold 2 different runner policies. Not the one most of them hold: win-03.\n\nOpen now: 1.');
    expect(drift?.text).not.toContain(odd);
    expect(drift?.text).not.toContain('a'.repeat(64));
    expect(await one([machine('win-01'), machine('win-02', { policyHash: odd }), machine('win-03', { policyHash: odd })])).toBeUndefined();
    expect((await one([machine('win-01', { policyHash: odd }), machine('win-02', { policyHash: odd }), machine('win-03', { policyHash: odd })]))?.subject).toBe('RPA Operations: 0 began, 1 ended');
  });

  const steps = (id: number, name: string, version: number, status: string) => ({ id, name, version, status, steps: '{"steps":[{"fill":"typed-Planted-4c2d"}]}', signature: 'sig-Planted-7e1a' });

  it('the rollback check: a bot whose active version is below its highest approved version, and back', async () => {
    // As an approval leaves it: the newest active, the older superseded.
    expect(await one([machine('win-01')], [steps(1, 'orders', 4, 'superseded'), steps(2, 'orders', 5, 'active')])).toBeUndefined();
    // Someone set version 3 active and version 5 superseded in playwright_steps.
    const rolled = [steps(1, 'orders', 3, 'active'), steps(2, 'orders', 4, 'superseded'), steps(3, 'orders', 5, 'superseded'), steps(4, 'invoices', 2, 'active')];
    const began = await one([machine('win-01')], rolled);
    expect(began?.text).toBe('Began (1):\n- Bot orders runs version 3, below its highest approved version 5.\n\nOpen now: 1.');
    expect(began?.text).not.toMatch(/Planted/);
    expect(await one([machine('win-01')], rolled)).toBeUndefined();
    expect((await one([machine('win-01')], [steps(1, 'orders', 3, 'superseded'), steps(3, 'orders', 5, 'active')]))?.subject).toBe('RPA Operations: 0 began, 1 ended');
    // A bot with no active row (retired) and one with an active row only are not rollbacks; nor are rows the read did not give.
    expect(await one([machine('win-01')], [steps(1, 'old-bot', 2, 'superseded'), steps(2, 'new-bot', 1, 'active'), {}])).toBeUndefined();
  });

  it('RPA Control not read: one state of its own, never the error text; the machine states stay as they were until it is read again', async () => {
    await one([machine('win-01', { online: false, lastSeen: ago(30) })]);
    const secretish = 'RPA Control at https://rpa.example.com refused rpa_ck_Planted-2f9e';
    const down = await one([listFailed(secretish)]);
    expect(down?.text).toBe('Began (1):\n- List machines could not read RPA Control, so the machine checks were skipped. Run RPA: Operations by hand in n8n to see why.\n\nOpen now: 2.');
    expect(down?.text).not.toContain('Planted');
    expect(await one([listFailed(secretish)])).toBeUndefined();
    const back = await one([machine('win-01')]);
    expect(back).toMatchObject({ began: 0, ended: 2, open: 0 });
  });

  it('no RPA Control credential on List machines: the machine checks are off, without an alert, and their states close without a mail', async () => {
    await one([machine('win-01', { online: false, lastSeen: ago(30) })]);
    expect(await one([listFailed(LIST_MACHINES_NEEDS_CONTROL_CREDENTIAL)])).toBeUndefined();
    expect(staticData.open).toEqual({});
    // The rollback check still runs.
    expect((await one([listFailed(LIST_MACHINES_NEEDS_CONTROL_CREDENTIAL)], [steps(1, 'orders', 1, 'active'), steps(2, 'orders', 2, 'superseded')]))?.began).toBe(1);
  });

  it('one mail for what began and ended together; names without control characters, at most 80 characters; at most 50 lines a section', async () => {
    await one([machine('win-01', { version: '0.0.1' })]);
    const both = await one([machine('win-01'), machine('win\u0007-\n02', { pool: 'p'.repeat(100), status: 'pending' })]);
    expect(both?.text).toBe([
      'Began (1):', `- Machine win - 02 (pool ${'p'.repeat(79)}…) waits for its enrollment to be approved in RPA Control.`, '',
      'Ended (1):', "- Machine win-01 (pool finance) runs version 0.0.1, older than this package's " + `${PACKAGE_VERSION}.`, '', 'Open now: 1.',
    ].join('\n'));
    staticData.open = {};
    const many = await one(Array.from({ length: 60 }, (_, i) => machine(`m-${i}`, { status: 'pending' })));
    expect(many?.text).toMatch(/^Began \(60\):\n/);
    expect(many?.text.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(51);
    expect(many?.text).toContain('- and 10 more');
  });

  /** A List Review Items item, as the node gives it (CONTROL_REVIEW_FIELDS). */
  const inReview = (id: string, over: Json = {}): Json => ({ queue: 'invoices', id, reference: `INV-${id}`, attempt: 2, deferrals: 0, reason: 'lock_expired', since: ago(1), total: 1, ...over });
  const decide = (id: string) => `Decide it on the console's Queues page, or with: control item resolve ${id} --to new|done|failed`;

  it('an item in review: mailed once when it goes to review, with its queue, id, reference, attempt, why and how to decide it; closed without a mail', async () => {
    expect(Object.keys(inReview('1'))).toEqual([...CONTROL_REVIEW_FIELDS]);
    const began = await one([machine('win-01')], undefined, [inReview('42', { payload: { note: 'Planted-5d1c' }, error: undefined })]);
    expect(began).toMatchObject({ subject: 'RPA Operations: 1 began, 0 ended', began: 1, ended: 0, open: 1 });
    expect(began?.text).toBe(`Began (1):\n- Item 42 (reference INV-42) of queue invoices in RPA Queue went to review on attempt 2: its lock ran out before its bot reported a result. ${decide('42')}\n\nOpen now: 1.`);
    expect(began?.text).not.toContain('Planted');
    expect(await one([machine('win-01')], undefined, [inReview('42')])).toBeUndefined();
    // Its claimer reports a system failure after a write later: the reason changes, and it is not mailed again.
    expect(await one([machine('win-01')], undefined, [inReview('42', { reason: 'submitted' })])).toBeUndefined();
    // A person decided it: it leaves the list, and nothing is mailed.
    expect(await one([machine('win-01')])).toBeUndefined();
    expect(staticData.open).toEqual({});
  });

  it('a system failure after a write says that "new" may make the write twice; an item with no reference names none', async () => {
    const out = await one([machine('win-01')], undefined, [inReview('7', { reason: 'submitted', reference: null, attempt: 1 })]);
    expect(out?.text).toBe(`Began (1):\n- Item 7 of queue invoices in RPA Queue went to review on attempt 1: its bot reported a system failure after a write may have gone out, so "new" may make that write twice. ${decide('7')}\n\nOpen now: 1.`);
  });

  it('an item deferred too often says nothing ran and there is nothing to check first; a reason the text does not know is named as it is', async () => {
    const out = await one([machine('win-01')], undefined, [inReview('9', { reason: 'deferred', attempt: 0, deferrals: 30 })]);
    expect(out?.text).toBe(`Began (1):\n- Item 9 (reference INV-9) of queue invoices in RPA Queue went to review: its workflow deferred it 30 times because no machine or browser session was free, and then gave up: nothing ran on its last try, so there is nothing to check before "new" runs it again. ${decide('9')}\n\nOpen now: 1.`);
    staticData.open = {};
    const once = await one([machine('win-01')], undefined, [inReview('10', { reason: 'deferred', attempt: 0, deferrals: 1 })]);
    expect(once?.text).toContain('its workflow deferred it 1 time because');
    staticData.open = {};
    const unknown = await one([machine('win-01')], undefined, [inReview('11', { reason: 'paused' })]);
    expect(unknown?.text).toContain('went to review on attempt 2: RPA Queue gave the reason paused.');
    expect(unknown?.text).not.toContain('lock ran out');
  });

  it('a backlog: 250 items to review at once is one mail of 50 lines that says how many wait; the rest are mailed as those are decided, and the state holds the listed 100 only', async () => {
    const page = (from: number, total: number) => Array.from({ length: 100 }, (_, i) => inReview(String(from + i), { total }));
    const burst = await one([machine('win-01')], undefined, page(1, 250));
    expect(burst).toMatchObject({ subject: 'RPA Operations: 100 began, 0 ended', began: 100, open: 100 });
    expect(burst?.text.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(51);
    expect(burst?.text).toContain('- and 50 more');
    expect(burst?.text).toContain('In review now in RPA Queue: 250 items. List review items reads the oldest 100: the others are mailed as those are decided.');
    expect(Object.values(staticData.open as Json).every((v) => v === 'review')).toBe(true);
    // The same 100 next time: nothing.
    expect(await one([machine('win-01')], undefined, page(1, 250))).toBeUndefined();
    // The oldest 100 were decided: the next 100 are mailed, and the decided ones close without a mail, so the state holds
    // 100 marks, not 200.
    const next = await one([machine('win-01')], undefined, page(101, 150));
    expect(next).toMatchObject({ subject: 'RPA Operations: 100 began, 0 ended', began: 100, ended: 0, open: 100 });
    expect(next?.text).toContain('- Item 101 (reference INV-101)');
    expect(next?.text).toContain('In review now in RPA Queue: 150 items.');
    expect(Object.keys(staticData.open as Json).sort()).toEqual(page(101, 150).map((i) => `queue-review:${String(i.id)}`).sort());
    // Every one decided: all close, without a mail.
    expect(await one([machine('win-01')])).toBeUndefined();
    expect(staticData.open).toEqual({});
  });

  it('the review list not read: one state of its own, never the error text; the items stay open until it is read again', async () => {
    await one([machine('win-01')], undefined, [inReview('42')]);
    const secretish = 'RPA Queue at https://queue.example.com refused rpa_ck_Planted-6a0b';
    const down = await one([machine('win-01')], undefined, [listFailed(secretish)]);
    expect(down?.text).toBe('Began (1):\n- List review items could not read RPA Queue, so its review checks were skipped. Run RPA: Operations by hand in n8n to see why.\n\nOpen now: 2.');
    expect(down?.text).not.toContain('Planted');
    expect(await one([machine('win-01')], undefined, [listFailed(secretish)])).toBeUndefined();
    // Read again and decided meanwhile: the read state ends with a mail, the item closes without one.
    expect(await one([machine('win-01')])).toMatchObject({ began: 0, ended: 1, open: 0 });
  });

  it('no RPA Queue credential on List review items: its review checks are off, without an alert; the machine checks go on', async () => {
    const noQueue = LIST_REVIEW_NEEDS_CREDENTIAL;
    expect(noQueue).toBe('This operation reads RPA Queue: attach an RPA Queue credential.');
    await one([machine('win-01')], undefined, [inReview('42')]);
    expect(await one([machine('win-01')], undefined, [listFailed(noQueue)])).toBeUndefined();
    expect(staticData.open).toEqual({});
    expect((await one([machine('win-01', { status: 'pending' })], undefined, [listFailed(noQueue)]))?.began).toBe(1);
  });

  describe('List review items (RPA Control): the queues RPA Control made on 0.3.0', () => {
    const control = (id: string, over: Json = {}) => inReview(id, { queue: 'payroll', reference: `PAY-${id}`, ...over });

    it('its items are mailed as RPA Queue\'s are, naming RPA Control; the same id in both services is two items', async () => {
      const both = await one([machine('win-01')], undefined, [inReview('42')], undefined, [control('42')]);
      expect(both?.text).toBe([
        'Began (2):',
        `- Item 42 (reference INV-42) of queue invoices in RPA Queue went to review on attempt 2: its lock ran out before its bot reported a result. ${decide('42')}`,
        `- Item 42 (reference PAY-42) of queue payroll in RPA Control went to review on attempt 2: its lock ran out before its bot reported a result. ${decide('42')}`,
        '', 'Open now: 2.',
      ].join('\n'));
      expect(Object.keys(staticData.open as Json).sort()).toEqual(['queue-review:42', 'review:42']);
      // RPA Control's decided: it closes without a mail, RPA Queue's stays open.
      expect(await one([machine('win-01')], undefined, [inReview('42')])).toBeUndefined();
      expect(Object.keys(staticData.open as Json)).toEqual(['queue-review:42']);
    });

    it('an item in review that a 0.3.0 copy of this workflow mailed (its state review:<id>) is not mailed again', async () => {
      staticData.open = { 'review:7': 'review' };
      expect(await one([machine('win-01')], undefined, [], undefined, [control('7')])).toBeUndefined();
      expect(staticData.open).toEqual({ 'review:7': 'review' });
    });

    it('without an RPA Control credential it is off, without an alert, and its items close without a mail; RPA Queue\'s go on', async () => {
      await one([machine('win-01')], undefined, [inReview('1')], undefined, [control('2')]);
      expect(await one([machine('win-01')], undefined, [inReview('1')], undefined, [listFailed(LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL)])).toBeUndefined();
      expect(Object.keys(staticData.open as Json)).toEqual(['queue-review:1']);
      // As a new install has it: no RPA Control credential at all, and an item in review in RPA Queue.
      staticData.open = {};
      const fresh = await one([listFailed(LIST_MACHINES_NEEDS_CONTROL_CREDENTIAL)], undefined, [inReview('5')], undefined, [listFailed(LIST_REVIEW_NEEDS_CONTROL_CREDENTIAL)]);
      expect(fresh).toMatchObject({ began: 1, ended: 0, open: 1 });
    });

    it('not read: one state of its own, never the error text; its items stay open, and RPA Queue\'s are read as before', async () => {
      await one([machine('win-01')], undefined, [], undefined, [control('3')]);
      const secretish = 'RPA Control at https://rpa.example.com refused rpa_ck_Planted-3c4d';
      const down = await one([machine('win-01')], undefined, [inReview('8')], undefined, [listFailed(secretish)]);
      expect(down?.text).toContain('- List review items (RPA Control) could not read RPA Control, so its review checks were skipped. Run RPA: Operations by hand in n8n to see why.');
      expect(down?.text).toContain('- Item 8 (reference INV-8) of queue invoices in RPA Queue went to review');
      expect(down?.text).not.toContain('Planted');
      expect(Object.keys(staticData.open as Json).sort()).toEqual(['queue-review:8', 'review', 'review:3']);
    });

    it('a backlog in RPA Control says how many wait there, by its own node', async () => {
      const page = Array.from({ length: 100 }, (_, i) => control(String(i + 1), { total: 120 }));
      const out = await one([machine('win-01')], undefined, [], undefined, page);
      expect(out?.text).toContain('In review now in RPA Control: 120 items. List review items (RPA Control) reads the oldest 100: the others are mailed as those are decided.');
      expect(out?.text).not.toContain('In review now in RPA Queue');
    });
  });

  it('a machine named like an object key is a machine like any other', async () => {
    expect((await one([machine('__proto__', { status: 'pending' }), machine('constructor', { status: 'pending' })]))?.began).toBe(2);
    expect((await one([]))?.ended).toBe(2);
  });
});

describe('a failed run', () => {
  const CODES = [...Object.keys(GUIDANCE), 'policy_invalid'].sort();
  const failure = (over: Json = {}, error: Json = { message: 'script_untrusted: the steps do not match their signature (typed-Planted-9b3e)', context: { code: 'script_untrusted' } }) => ({
    execution: { id: '231', url: 'https://n8n.example.com/workflow/w-7/executions/231', retryOf: null, error, lastNodeExecuted: 'Run steps', mode: 'trigger' },
    workflow: { id: 'w-7', name: 'Orders feed' }, ...over,
  });

  it('knows every code of the RPA node, and only those', () => {
    const code = String(byName(t, 'Failed run').parameters.jsCode);
    const listed = [...(/const CODES = \[([^\]]+)\]/.exec(code)?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(listed).toEqual(CODES);
  });

  it('mails the workflow, the execution, the node it stopped at and the code, never the message', async () => {
    const out = await runCode('Failed run', [failure()], {}, {});
    expect(out).toEqual([{
      subject: 'RPA run failed: Orders feed (script_untrusted)',
      text: 'Workflow: Orders feed (id w-7)\nExecution: 231, https://n8n.example.com/workflow/w-7/executions/231\nStopped at: Run steps\nError code: script_untrusted',
    }]);
    // The code from the message's start when n8n gives no context; none for another node's error, and the message never.
    const lead = await runCode('Failed run', [failure({}, { message: 'site_down: the site answered 503' })], {}, {});
    expect(lead[0].subject).toBe('RPA run failed: Orders feed (site_down)');
    // The workflows the import form and the patterns hand over end at their own Stop and Error node, whose message
    // starts "The run failed: <code> on <name>": the code is read from there, and nothing else of the message.
    const stopped = await runCode('Failed run', [failure({ execution: { id: '232', error: { message: 'The run failed: drift_detected on erp-line-items. Planted-7c1d was not found. What to do: check the app.' }, lastNodeExecuted: 'Stop and Error', mode: 'trigger' } })], {}, {});
    expect(stopped).toEqual([{
      subject: 'RPA run failed: Orders feed (drift_detected)',
      text: 'Workflow: Orders feed (id w-7)\nExecution: 232\nStopped at: Stop and Error\nError code: drift_detected',
    }]);
    const stoppedOther = await runCode('Failed run', [failure({}, { message: 'The run failed: config_error on the steps. Steps is empty.' })], {}, {});
    expect(stoppedOther[0].subject).toBe('RPA run failed: Orders feed');
    const other = await runCode('Failed run', [failure({}, { message: 'secret_value: Planted-1a2b went wrong' })], {}, {});
    expect(other[0]).toEqual({
      subject: 'RPA run failed: Orders feed',
      text: 'Workflow: Orders feed (id w-7)\nExecution: 231, https://n8n.example.com/workflow/w-7/executions/231\nStopped at: Run steps\nError code: none from the RPA node: open the execution for the message',
    });
    // A trigger that failed: no execution.
    const trigger = await runCode('Failed run', [{ trigger: { error: { message: 'busy: x' } }, workflow: { id: 'w-8', name: 'Hourly' } }], {}, {});
    expect(trigger[0].text).toBe('Workflow: Hourly (id w-8)\nExecution: none, its trigger failed\nError code: busy');
  });

  it("RPA: Operations' own failed pass or check (n8n runs a workflow with an Error Trigger as its own error workflow): its name, the node, no code, no message", async () => {
    // As n8n 2.45 and 2.49 hand it over (execute-error-workflow.ts): a failed scheduled run of this workflow, here the
    // retention pass stopped by Cutoff.
    const own = {
      execution: {
        id: '88', url: 'https://n8n.example.com/workflow/w-ops/executions/88', retryOf: undefined, lastNodeExecuted: 'Cutoff', mode: 'trigger',
        error: { message: 'retentionDays in Retention days must be a whole number of days from 1 to 3650. Nothing was deleted.', name: 'Error', node: { name: 'Cutoff' } },
      },
      workflow: { id: 'w-ops', name: 'RPA: Operations' },
    };
    expect(await runCode('Failed run', [own], {}, {})).toEqual([{
      subject: 'RPA run failed: RPA: Operations',
      text: 'Workflow: RPA: Operations (id w-ops)\nExecution: 88, https://n8n.example.com/workflow/w-ops/executions/88\nStopped at: Cutoff\nError code: none from the RPA node: open the execution for the message',
    }]);
  });

  it('a desktop run that stopped the workflow kept no failure evidence: the mail says so and how to keep it, from the fixed value only', async () => {
    const NOT_KEPT = 'Failure evidence: none kept, because the RPA node stopped the workflow. With its On Error set to "Continue (using error output)", a failed desktop run keeps a masked picture of the app and its control list on the failed item.';
    const error = { message: 'drift_detected: Step 3 (Click Help): no element matched (typed-Planted-9b3e)', context: { code: 'drift_detected', evidence: 'not_kept' } };
    const out = await runCode('Failed run', [failure({}, error)], {}, {});
    expect(out[0].text).toBe(`Workflow: Orders feed (id w-7)\nExecution: 231, https://n8n.example.com/workflow/w-7/executions/231\nStopped at: Run steps\nError code: drift_detected\n${NOT_KEPT}`);
    expect(out[0].text).not.toContain('Planted');
    // Any other value, or an error that is not the RPA node's, adds nothing and quotes nothing.
    for (const context of [{ code: 'drift_detected', evidence: 'Planted-77' }, { code: 'drift_detected', evidence: 'picture' }, { evidence: 'not_kept' }]) {
      const other = await runCode('Failed run', [failure({}, { message: 'other: x', context })], {}, {});
      expect(other[0].text).not.toContain('Failure evidence');
      expect(other[0].text).not.toContain('Planted');
    }
  });

  it('at most one mail an hour per workflow; the next one counts the failures not mailed', async () => {
    const staticData: Json = {};
    expect(await runCode('Failed run', [failure()], {}, staticData)).toHaveLength(1);
    vi.setSystemTime(NOW + 10 * 60_000);
    expect(await runCode('Failed run', [failure()], {}, staticData)).toEqual([]);
    expect(await runCode('Failed run', [failure()], {}, staticData)).toEqual([]);
    // Another workflow is mailed at once.
    expect(await runCode('Failed run', [failure({ workflow: { id: 'w-9', name: 'Invoices' } })], {}, staticData)).toHaveLength(1);
    vi.setSystemTime(NOW + 61 * 60_000);
    const next = await runCode('Failed run', [failure()], {}, staticData);
    expect(next[0].text).toContain('\nAlso failed since the last mail, not mailed: 2 times.');
  });
});

describe('the example workflow has no made-up alert address', () => {
  it('Alert on failure has no address until one is set', () => {
    const text = readFileSync(new URL('../templates/example-scheduled-bot.json', import.meta.url), 'utf8');
    expect(text).not.toContain('ops@example.com');
    expect(byName(load('example-scheduled-bot.json'), 'Alert on failure').parameters.toEmail).toBe('');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// npx n8n-nodes-rpa setup --alerts <address>

const SMTP: Cred = { id: 'c-smtp', name: 'SMTP account', type: 'smtp', data: {} };
const CONTROL_CRED: Cred = { id: 'c-control', name: 'RPA Control', type: 'rpaControlApi', data: {} };
const QUEUE_CRED: Cred = { id: 'c-queue', name: 'RPA Queue', type: 'rpaQueueApi', data: {} };
/** RPA: Approve by email as a project has it set up: its mails sent with the SMTP account. */
const approval = (over: Partial<Wf> = {}): Wf => {
  const shipped = load('approve-by-email.json');
  return {
    id: 'w-approve', name: 'RPA: Approve by email', active: true, versionId: 'v-a', connections: shipped.connections, settings: shipped.settings,
    nodes: shipped.nodes.map((n) => (/emailSend$/.test(n.type) ? { ...n, credentials: { smtp: { id: SMTP.id, name: SMTP.name } } } : n)), ...over,
  };
};
const alerts = (url: string, ...more: string[]) => run(['setup', '--url', url, ...more], { N8N_API_KEY: API_KEY });
const operationsOf = (fake: Awaited<ReturnType<typeof n8n>>) => fake.state.workflows.filter((w) => w.name === 'RPA: Operations');
const nodeOf = (w: Wf, name: string) => w.nodes.find((n: { name: string }) => n.name === name);

describe('npx n8n-nodes-rpa setup --alerts <address>', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('makes RPA: Operations with the address, the SMTP account of RPA: Approve by email and the project\'s RPA Queue and RPA Control, and publishes it', async () => {
    const fake = await n8n({ credentials: [SMTP, CONTROL_CRED, QUEUE_CRED], workflows: [approval()] });
    const r = await alerts(fake.url, '--alerts', 'ops-team@example.com');
    expect(r.code, r.out).toBe(0);
    const [w] = operationsOf(fake);
    expect(w.active).toBe(true);
    expect(nodeOf(w, 'Send alert')).toMatchObject({ parameters: { toEmail: 'ops-team@example.com' }, credentials: { smtp: { id: 'c-smtp', name: 'SMTP account' } } });
    expect(nodeOf(w, 'List machines').credentials).toEqual({ rpaControlApi: { id: 'c-control', name: 'RPA Control' } });
    expect(nodeOf(w, 'List review items').credentials).toEqual({ rpaQueueApi: { id: 'c-queue', name: 'RPA Queue' } });
    expect(nodeOf(w, 'List review items (RPA Control)').credentials).toEqual({ rpaControlApi: { id: 'c-control', name: 'RPA Control' } });
    expect(r.stdout).not.toContain('checks are off');
    // The rest is the template's.
    expect(w.nodes.map((n: { name: string }) => n.name)).toEqual(t.nodes.map((n) => n.name));
    expect(w.settings).toMatchObject({ saveDataSuccessExecution: 'none', availableInMCP: false });
    expect(r.stdout).toContain(`Alerts: "RPA: Operations" (id ${w.id}) is published, and mails ops-team@example.com.\n`
      + '  It also deletes run rows, and rejected or superseded step rows, older than 90 days, every day at 3:00 (Retention days in the workflow).\n');
    expect(r.stdout).toContain('Error Workflow');
    // Nothing else was made or changed: no credential, no other workflow.
    expect(fake.state.credentials.map((c) => c.id)).toEqual(['c-smtp', 'c-control', 'c-queue']);
    expect(fake.posts().map((p) => `${p.method} ${p.path}`)).toEqual(['POST /api/v1/workflows', `POST /api/v1/workflows/${w.id}/activate`]);
  });

  it('run again: sets the new address only, keeps what the operator changed, and publishes it again; the same address changes nothing', async () => {
    const fake = await n8n({ credentials: [SMTP, CONTROL_CRED], workflows: [approval()] });
    expect((await alerts(fake.url, '--alerts', 'ops-team@example.com')).code).toBe(0);
    const [w] = operationsOf(fake);
    (nodeOf(w, 'Retention days').parameters.assignments.assignments[0] as { value: number }).value = 30;
    (nodeOf(w, 'Pools that follow demand').parameters.assignments.assignments[0] as { value: string }).value = 'night, weekend';
    const r = await alerts(fake.url, '--alerts', 'night-shift@example.com');
    expect(r.code, r.out).toBe(0);
    expect(operationsOf(fake)).toHaveLength(1);
    expect(nodeOf(w, 'Send alert').parameters.toEmail).toBe('night-shift@example.com');
    expect(nodeOf(w, 'Retention days').parameters.assignments.assignments[0].value).toBe(30);
    expect(nodeOf(w, 'Pools that follow demand').parameters.assignments.assignments[0].value).toBe('night, weekend');
    // What it deletes, as the workflow it published says: the operator's 30 days.
    expect(r.stdout).toContain('  It also deletes run rows, and rejected or superseded step rows, older than 30 days, every day at 3:00 (Retention days in the workflow).');
    expect(fake.posts().slice(-2).map((p) => `${p.method} ${p.path}`)).toEqual([`PUT /api/v1/workflows/${w.id}`, `POST /api/v1/workflows/${w.id}/activate`]);
    const before = fake.posts().length;
    const same = await alerts(fake.url, '--alerts', 'night-shift@example.com');
    expect(same.code, same.out).toBe(0);
    expect(fake.posts()).toHaveLength(before);
  });

  it('without an SMTP account: the workflow is there with the address, not published, and the command says what to pick (exit 2)', async () => {
    const fake = await n8n({ credentials: [CONTROL_CRED], workflows: [] });
    const r = await alerts(fake.url, '--alerts', 'ops-team@example.com');
    expect(r.code, r.out).toBe(2);
    const [w] = operationsOf(fake);
    expect(w.active).toBe(false);
    expect(nodeOf(w, 'Send alert').parameters.toEmail).toBe('ops-team@example.com');
    expect(r.out).toContain(`"RPA: Operations" (id ${w.id}) has the address, but is not published: Send alert has no SMTP account. Pick one on Send alert in n8n and publish it, or set up RPA: Approve by email with one and run this again.`);
  });

  it('without an RPA Control credential: published, and the machine checks and the review checks of RPA Control\'s queues are said to be off', async () => {
    const fake = await n8n({ credentials: [SMTP, QUEUE_CRED], workflows: [approval()] });
    const r = await alerts(fake.url, '--alerts', 'ops-team@example.com');
    expect(r.code, r.out).toBe(0);
    expect(nodeOf(operationsOf(fake)[0], 'List machines').credentials).toBeUndefined();
    expect(nodeOf(operationsOf(fake)[0], 'List review items (RPA Control)').credentials).toBeUndefined();
    expect(nodeOf(operationsOf(fake)[0], 'List review items').credentials).toEqual({ rpaQueueApi: { id: 'c-queue', name: 'RPA Queue' } });
    expect(r.stdout).toContain('List machines and List review items (RPA Control) have no RPA Control credential, so the machine checks and the review checks of RPA Control\'s queues are off: pick one on List machines and List review items (RPA Control) in n8n, or run setup --control first.');
  });

  it('a List review items of version 2, as 0.3.0 shipped it and kept so: it still reads RPA Control, with the credential of List machines', async () => {
    const fake = await n8n({ credentials: [SMTP, CONTROL_CRED], workflows: [approval()] });
    expect((await alerts(fake.url, '--alerts', 'ops-team@example.com')).code).toBe(0);
    const [w] = operationsOf(fake);
    w.nodes = w.nodes.filter((n: { name: string }) => n.name !== 'List review items (RPA Control)');
    Object.assign(nodeOf(w, 'List review items'), { typeVersion: 2, credentials: undefined });
    const r = await alerts(fake.url, '--alerts', 'ops-team@example.com');
    expect(r.code, r.out).toBe(0);
    expect(nodeOf(w, 'List review items').credentials).toEqual({ rpaControlApi: { id: 'c-control', name: 'RPA Control' } });
    expect(r.stdout).not.toContain('no RPA Queue credential');
  });

  it('List review items, of node version 2.1, reads RPA Queue: an empty slot gets the project\'s only RPA Queue credential, else the review checks are said to be off', async () => {
    const fake = await n8n({ credentials: [SMTP, CONTROL_CRED], workflows: [approval()] });
    // No RPA Queue credential: its slot stays empty, and RPA Control does not count for it.
    const off = await alerts(fake.url, '--alerts', 'ops-team@example.com');
    expect(off.code, off.out).toBe(0);
    const review = () => nodeOf(operationsOf(fake)[0], 'List review items');
    expect(review().typeVersion).toBe(2.1);
    expect(review().credentials).toBeUndefined();
    expect(off.stdout).toContain('List review items has no RPA Queue credential, so the review checks are off: pick one on List review items in n8n, or run setup --queue first.');
    expect(off.stdout).not.toContain('no RPA Control credential');
    expect(nodeOf(operationsOf(fake)[0], 'List machines').credentials).toEqual({ rpaControlApi: { id: 'c-control', name: 'RPA Control' } });
    expect(nodeOf(operationsOf(fake)[0], 'List review items (RPA Control)').credentials).toEqual({ rpaControlApi: { id: 'c-control', name: 'RPA Control' } });
    // With one RPA Queue credential in the project, the slot gets it.
    fake.state.credentials.push({ ...QUEUE_CRED, projectId: 'P-owner' });
    const r = await alerts(fake.url, '--alerts', 'ops-team@example.com');
    expect(r.code, r.out).toBe(0);
    expect(review().credentials).toEqual({ rpaQueueApi: { id: 'c-queue', name: 'RPA Queue' } });
    expect(r.stdout).not.toContain('review checks are off');
  });

  it('a Send alert an operator replaced with another node is left as it is: the workflow is published, and the address not set', async () => {
    const fake = await n8n({ credentials: [SMTP, CONTROL_CRED], workflows: [approval()] });
    expect((await alerts(fake.url, '--alerts', 'ops-team@example.com')).code).toBe(0);
    const [w] = operationsOf(fake);
    Object.assign(nodeOf(w, 'Send alert'), { type: 'n8n-nodes-base.slack', parameters: { text: '={{ $json.text }}' } });
    w.active = false;
    const r = await alerts(fake.url, '--alerts', 'night-shift@example.com');
    expect(r.code, r.out).toBe(0);
    expect(nodeOf(w, 'Send alert')).toMatchObject({ type: 'n8n-nodes-base.slack', parameters: { text: '={{ $json.text }}' } });
    expect(w.active).toBe(true);
    expect(r.stdout).toContain('Send alert is not a mail node, so the address was not set there: it sends where you set it.');
  });

  it('takes one email address, and runs alone', async () => {
    const fake = await n8n({ credentials: [SMTP], workflows: [approval()] });
    for (const bad of ['not-an-address', 'a@example.com,b@example.com', '']) {
      const r = await alerts(fake.url, '--alerts', bad);
      expect(r.code, bad).toBe(2);
      expect(r.out).toContain('--alerts must be one email address, such as ops@example.com: the alerts of RPA: Operations go there.');
    }
    const mixed = await alerts(fake.url, '--alerts', 'ops-team@example.com', '--approver', 'me@example.com');
    expect(mixed.code).toBe(2);
    expect(mixed.out).toContain('--alerts runs alone: give it with --url, --api-key, --no-api-key, --allow-http, --project-id and --verbose only.');
    expect(fake.posts()).toEqual([]);
  });
});
