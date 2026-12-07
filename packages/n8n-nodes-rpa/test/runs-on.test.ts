// Runs On: the node shows only the credential slots a run uses, and n8n keeps and reads exactly those.
// n8n drops a credential whose slot is hidden (n8n-workflow's getActiveCredentialTypes: the editor removes it on save,
// the run's permission check skips it) and refuses to read it (n8n-core reads a credential only when the first entry of
// its type is displayed). Every check here runs n8n's own functions on the node's real description.
import { describe, expect, it } from 'vitest';
import { RPA_CONTROL_OPERATIONS } from '../nodes/Playwright/description/index.js';
import { NodeHelpers, type ICredentialDataDecryptedObject, type IDataObject, type INode, type INodeParameters } from 'n8n-workflow';
import { CREDENTIALS, HIDDEN_BY_RUNS_ON, NODE_VERSION, type RunsOn } from '../nodes/Playwright/config.js';
import { RUNS_ON_PROPERTY } from '../nodes/Playwright/description/runSteps.js';
import { buildWorkflow, type WorkflowJson } from '../nodes/Playwright/import/workflow.js';
import { RPA_NODE_TYPE } from '../nodes/Playwright/node-type.js';
import { executeQuickOp, type QuickOp } from '../nodes/Playwright/operations/quick.js';
import { DISPATCH, Playwright } from '../nodes/Playwright/Playwright.node.js';
import { fakeEngine } from './fake-engine.js';
import { harness } from './harness.js';
import { okResult, quickParams } from './quick-fixtures.js';
import { runParameters } from './n8n-harness.js';

const playwright = new Playwright();
const d = playwright.description;
// List Machines, the work queue operations and List Review Items have no Runs On and show only their service's credential
// (asserted in list-machines.test.ts and the queue tests).
const OPERATIONS = Object.keys(DISPATCH).filter((o) => !RPA_CONTROL_OPERATIONS.includes(o));
const QUICK: QuickOp[] = ['screenshot', 'getPage', 'pdf', 'extract', 'fillForm', 'download'];
const TYPES = Object.values(CREDENTIALS);
const CHOICES: RunsOn[] = ['browserAndDesktop', 'browser', 'desktop'];

const savedNode = (parameters: INodeParameters, types: string[] = []): INode => ({
  id: 'n1', name: 'RPA', type: RPA_NODE_TYPE, typeVersion: NODE_VERSION, position: [0, 0], parameters,
  credentials: Object.fromEntries(types.map((t) => [t, { id: `id-${t}`, name: t }])),
});
/** n8n-workflow's rule: the credential types n8n keeps on this node (the others are dropped on save and skipped by the run's checks). */
const kept = (node: INode, description = d): string[] => {
  const active = NodeHelpers.getActiveCredentialTypes(node, description);
  if (!active) throw new Error('n8n could not work out the active credentials');
  return Object.keys(node.credentials ?? {}).filter((t) => active.has(t));
};
/** n8n-core's rule for getCredentials: the first entry of the type must be displayed for the run's parameters. */
const readable = (node: INode, type: string, description = d): boolean =>
  NodeHelpers.displayParameter(runParameters(node, description), description.credentials!.find((c) => c.name === type)!, node, description, runParameters(node, description));
/** The slots the editor shows, by display name. */
const slots = (parameters: INodeParameters): string[] => {
  const node = savedNode(parameters);
  const p = runParameters(node);
  return (d.credentials ?? []).filter((c) => NodeHelpers.displayParameter(p, c, node, d)).map((c) => String(c.displayName));
};

describe('Runs On: the field', () => {
  it('is a typed choice on Run Steps and Import Steps, default A browser, that only chooses the credentials asked for', () => {
    expect(RUNS_ON_PROPERTY).toEqual({
      displayName: 'Runs On', name: 'runsOn', type: 'options', noDataExpression: true, default: 'browser',
      options: [{ name: 'Browser and desktop apps', value: 'browserAndDesktop' }, { name: 'A browser', value: 'browser' }, { name: 'A Windows desktop app', value: 'desktop' }],
      description: 'This only chooses which credentials and fields the node asks for, and the steps themselves decide where they run',
      hint: 'The node shows only the credentials this choice uses. Changing it later removes a credential from a slot it hides',
      displayOptions: { show: { operation: ['runSteps', 'importSteps'] } },
    });
    // Two definitions, one for Run Steps and one for Import Steps (description/runSteps.ts definedTwice).
    expect(d.properties.filter((p) => p.name === 'runsOn')).toEqual([
      { ...RUNS_ON_PROPERTY, displayOptions: { show: { operation: ['runSteps'] } } },
      { ...RUNS_ON_PROPERTY, displayOptions: { show: { operation: ['importSteps'] } } },
    ]);
  });

  it('shows these slots for each operation and choice', () => {
    const passOn = (n: string) => `${n} (only passed on to the workflow file)`;
    // With Share Login Breaker Across Workers on, so that RPA Redis shows where Runs On lets it.
    const table = Object.fromEntries(OPERATIONS.map((operation) => [operation, Object.fromEntries(CHOICES.map((runsOn) => [runsOn, slots({ operation, runsOn, shareAcrossWorkers: true })]))]));
    expect(table.runSteps).toEqual({
      browserAndDesktop: ['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Redis', 'RPA Desktop Runner', 'RPA Secret Variables', 'RPA Step Verification'],
      browser: ['RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Redis', 'RPA Secret Variables', 'RPA Step Verification'],
      desktop: ['RPA Step Signing', 'RPA Desktop Runner', 'RPA Secret Variables', 'RPA Step Verification'],
    });
    expect(table.importSteps).toEqual({
      browserAndDesktop: ['RPA Browser', 'RPA Site Login', 'RPA Redis', passOn('RPA Step Verification'), passOn('RPA Desktop Runner'), passOn('RPA Control')],
      browser: ['RPA Browser', 'RPA Site Login', 'RPA Redis', passOn('RPA Step Verification')],
      desktop: [passOn('RPA Step Verification'), passOn('RPA Desktop Runner'), passOn('RPA Control')],
    });
    // Sign Steps and the quick operations have no Runs On: a value left on them changes nothing.
    for (const runsOn of CHOICES) expect(table.signSteps[runsOn]).toEqual(['RPA Site Login', 'RPA Step Signing', 'RPA Step Verification']);
    for (const op of QUICK) for (const runsOn of CHOICES) expect(table[op][runsOn], op).toEqual(['RPA Browser']);
    // Without Runs On: A browser, and RPA Redis hidden while the switch is off.
    for (const operation of ['runSteps', 'importSteps']) expect(slots({ operation }), operation).toEqual(table[operation].browser.filter((n) => n !== 'RPA Redis'));
  });

  it('HIDDEN_BY_RUNS_ON, which the operations read, says what the credentials\' displayOptions say', () => {
    const types = [...TYPES, 'rpaControlApi'];
    for (const operation of ['runSteps', 'importSteps']) {
      // Desktop Connection Through RPA Control shows the RPA Control slot on Run Steps (Import Steps drops the field).
      for (const connection of [{}, { desktopConnection: 'control' }]) {
        const base = { operation, shareAcrossWorkers: true, ...connection };
        const all = new Set(kept(savedNode({ ...base, runsOn: 'browserAndDesktop' }, types)));
        for (const runsOn of ['browser', 'desktop'] as const) {
          const narrow = new Set(kept(savedNode({ ...base, runsOn }, types)));
          const label = `${operation} ${JSON.stringify(connection)} ${runsOn}`;
          expect([...all].filter((t) => !narrow.has(t)), label).toEqual(HIDDEN_BY_RUNS_ON[runsOn].filter((t) => all.has(t)));
        }
      }
    }
  });
});

describe('what n8n keeps and reads', () => {
  it('Run Steps with Browser and desktop apps and the switch on keeps all six credential types, and n8n hands all six to the run', () => {
    const node = savedNode({ operation: 'runSteps', runsOn: 'browserAndDesktop', shareAcrossWorkers: true }, TYPES);
    expect(kept(node)).toEqual(TYPES);
    for (const type of TYPES) expect(readable(node, type), type).toBe(true);
  });

  it('with Runs On set by an expression (typed only, but a hand-written file may hold one), every slot shows, as with Browser and desktop apps', () => {
    for (const operation of ['runSteps', 'importSteps']) {
      for (const on of [{}, { shareAcrossWorkers: true }]) {
        const node = savedNode({ operation, runsOn: '={{ "desktop" }}', ...on }, TYPES);
        expect(kept(node), operation).toEqual(kept(savedNode({ operation, runsOn: 'browserAndDesktop', ...on }, TYPES)));
      }
    }
  });

  it('the quick operations never show the desktop runner or secret variables slots, and never read them: they read only RPA Browser', async () => {
    for (const op of QUICK) {
      for (const runsOn of [undefined, ...CHOICES]) {
        const node = savedNode({ operation: op, ...(runsOn ? { runsOn } : {}) }, TYPES);
        expect(kept(node), op).toEqual([CREDENTIALS.browser]);
        expect(TYPES.filter((t) => readable(node, t)), op).toEqual([CREDENTIALS.browser]);
      }
    }
    // Every quick operation, with all six credentials attached, reads RPA Browser and nothing else.
    const fields: Record<QuickOp, IDataObject> = {
      screenshot: {}, getPage: {}, pdf: {},
      extract: { shape: 'table', table: { locator: { findBy: 'css', css: 'table.results' } } },
      fillForm: { formFields: { field: [{ findBy: 'label', label: 'Name', value: 'Ada' }] }, submitButton: { locator: { findBy: 'css', css: 'button' } } },
      download: { downloadTrigger: { locator: { findBy: 'css', css: 'a.report' } } },
    };
    const all: Record<string, ICredentialDataDecryptedObject> = {
      [CREDENTIALS.browser]: { mode: 'local', headless: true }, [CREDENTIALS.siteLogin]: {}, [CREDENTIALS.signing]: {}, [CREDENTIALS.redis]: {},
      [CREDENTIALS.desktopRunner]: {}, [CREDENTIALS.secretVariables]: {},
    };
    for (const op of QUICK) {
      const ctx = harness({ params: quickParams(op, fields[op]), credentials: all, continueOnFail: true });
      const read: string[] = [];
      const getCredentials = ctx.getCredentials.bind(ctx);
      ctx.getCredentials = async (type, i) => {
        read.push(type);
        return await getCredentials(type, i);
      };
      await executeQuickOp(ctx, fakeEngine(() => okResult()), op);
      expect(read, op).toEqual([CREDENTIALS.browser]);
    }
  });
});

describe('Runs On: the fields', () => {
  const startUrl = d.properties.find((p) => p.name === 'startUrl' && p.displayOptions?.show?.operation?.includes('runSteps'))!;
  const shown = (parameters: INodeParameters) => NodeHelpers.displayParameter(runParameters(savedNode(parameters)), startUrl, savedNode(parameters), d);

  it('A Windows desktop app hides Start URL on Run Steps; the default and A browser show it', () => {
    expect(shown({ operation: 'runSteps' })).toBe(true);
    expect(shown({ operation: 'runSteps', runsOn: 'browserAndDesktop' })).toBe(true);
    expect(shown({ operation: 'runSteps', runsOn: 'browser' })).toBe(true);
    expect(shown({ operation: 'runSteps', runsOn: 'desktop' })).toBe(false);
    // n8n drops the hidden value: a run sees none.
    expect(runParameters(savedNode({ operation: 'runSteps', runsOn: 'desktop', startUrl: 'https://example.com/account' }))).not.toHaveProperty('startUrl');
    expect(runParameters(savedNode({ operation: 'runSteps', startUrl: 'https://example.com/account' })).startUrl).toBe('https://example.com/account');
    // Runs On only hides: a narrower choice shows no field that Browser and desktop apps does not. The fields a slot's
    // displayOptions name show on it only as one of their two definitions (description/runSteps.ts definedTwice).
    const names = (parameters: INodeParameters) => {
      const node = savedNode(parameters);
      const p = runParameters(node);
      return new Set(d.properties.filter((f) => NodeHelpers.displayParameter(p, f, node, d)).map((f) => f.name));
    };
    for (const operation of ['runSteps', 'importSteps']) {
      const all = names({ operation, runsOn: 'browserAndDesktop' });
      for (const runsOn of ['browser', 'desktop']) expect([...names({ operation, runsOn })].filter((n) => !all.has(n)), `${operation} ${runsOn}`).toEqual([]);
    }
    expect(d.properties.filter((p) => p.displayOptions?.show?.runsOn).map((p) => p.name)).toEqual(['desktopConnection', 'stepsFrom', 'keepQueueItemLocked', 'shareAcrossWorkers']);
  });

  it('a desktop run never reads Start URL, so a node that loses its value runs as it did', async () => {
    const steps = { surface: 'desktop', name: 'erp', version: 1, app: { exe: 'App.exe' }, steps: [{ intent: 'Click OK', click: { uia: { path: [{ name: 'OK' }] } } }] };
    const inputs: unknown[] = [];
    const engine = {
      ...fakeEngine(() => { throw new Error('no browser run here'); }),
      runDesktopTask: async (input: unknown) => {
        inputs.push(input);
        return { ok: false as const, code: 'drift_detected' as const, message: 'Step 1 (Click OK): no element matched', violations: [], log: [], blockedRequests: [], durationMs: 5, lane: 'script' as const };
      },
    };
    const credentials = { [CREDENTIALS.desktopRunner]: { url: 'wss://runner.example.com:8765/rpa/v1', token: 'made-up-token', fingerprint: 'AB'.repeat(32) } };
    const run = async (startUrl?: string) => {
      const params = { operation: 'runSteps', runsOn: 'desktop', steps: JSON.stringify(steps), requireSignedSteps: false, ...(startUrl !== undefined ? { startUrl } : {}) };
      const [data] = await DISPATCH.runSteps(harness({ params, credentials, continueOnFail: true }), engine as never);
      return data[0].json;
    };
    const without = await run();
    const withUrl = await run('https://example.com/account');
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toEqual(inputs[0]);
    expect(withUrl).toEqual(without);
    expect(JSON.stringify(inputs)).not.toContain('example.com/account');
  });
});

describe('the workflows the import generates', () => {
  const desktopDraft = {
    name: 'g-2', writeCandidates: [], variables: [], secretVariables: [],
    script: { surface: 'desktop' as const, name: 'g-2', version: 1, app: { exe: 'App.exe' }, steps: [{ intent: 'Click', click: { uia: { path: [{ name: 'x' }] } } }] },
  };
  const browserDraft = { name: 'g-1', script: { name: 'g-1', version: 1, startUrl: 'https://portal.example.com/', steps: [{ intent: 'Open', goto: 'https://portal.example.com/' }] } };
  const ref = (t: string) => ({ id: `id-${t}`, name: t });
  const w: WorkflowJson = buildWorkflow(
    { name: 'g', nodes: [{ kind: 'browser', sequence: 1, displayName: 'Web', draft: 'g-1' }, { kind: 'desktop', sequence: 2, displayName: 'Desk', draft: 'g-2' }] },
    [browserDraft as never],
    { name: 'g', desktopDrafts: [desktopDraft as never], credentials: { browser: ref('b'), siteLogin: ref('s'), verify: ref('k'), desktopRunner: ref('r') } },
  );
  const asNode = (name: string, add: string[] = []): INode => {
    const n = w.nodes.find((x) => x.name === name)!;
    return { ...(structuredClone(n) as unknown as INode), credentials: { ...(n.credentials as INode['credentials']), ...Object.fromEntries(add.map((t) => [t, ref(t)])) } };
  };

  it('set Runs On on each Run steps: A browser on browser steps, A Windows desktop app on desktop steps', () => {
    expect(w.nodes.find((n) => n.name === 'g-1')!.parameters).toMatchObject({ operation: 'runSteps', runsOn: 'browser' });
    expect(w.nodes.find((n) => n.name === 'g-2')!.parameters).toMatchObject({ operation: 'runSteps', runsOn: 'desktop' });
    // Steps From → An Approved Bot, as generated: no RPA Step Signing slot.
    expect(w.nodes.find((n) => n.name === 'g-2')!.parameters).toMatchObject({ stepsFrom: 'approved', botName: 'g-2' });
    expect(slots(w.nodes.find((n) => n.name === 'g-2')!.parameters as INodeParameters)).toEqual(['RPA Desktop Runner', 'RPA Secret Variables', 'RPA Step Verification']);
  });

  it('a generated desktop node keeps its three credentials, a generated browser node its four (RPA Step Verification, never RPA Step Signing) and shows four slots, and RPA Redis with the switch on', () => {
    // As generated, plus the credentials a person adds there (Secret Variables; Redis on a browser node).
    expect(w.nodes.filter((n) => n.type === RPA_NODE_TYPE).map((n) => n.typeVersion)).toEqual([NODE_VERSION, NODE_VERSION]);
    const desk = asNode('g-2', [CREDENTIALS.secretVariables]);
    expect(Object.keys(desk.credentials!).sort()).toEqual([CREDENTIALS.desktopRunner, 'rpaStepVerifyApi', CREDENTIALS.secretVariables].sort());
    expect(kept(desk).sort()).toEqual(Object.keys(desk.credentials!).sort());
    for (const t of Object.keys(desk.credentials!)) expect(readable(desk, t), t).toBe(true);
    const web = asNode('g-1', [CREDENTIALS.secretVariables]);
    expect(Object.keys(web.credentials!).sort()).toEqual([CREDENTIALS.browser, CREDENTIALS.siteLogin, 'rpaStepVerifyApi', CREDENTIALS.secretVariables].sort());
    expect(kept(web).sort()).toEqual(Object.keys(web.credentials!).sort());
    for (const t of Object.keys(web.credentials!)) expect(readable(web, t), t).toBe(true);
    expect(slots(w.nodes.find((n) => n.name === 'g-1')!.parameters as INodeParameters)).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Secret Variables', 'RPA Step Verification']);
    // A signing credential a person attaches by hand is neither kept nor read: the slot is hidden with An Approved Bot.
    const signed = asNode('g-1', [CREDENTIALS.signing]);
    expect(kept(signed)).not.toContain(CREDENTIALS.signing);
    expect(readable(signed, CREDENTIALS.signing)).toBe(false);
    // RPA Redis: kept and read only once a person turns on Share Login Breaker Across Workers.
    const off = asNode('g-1', [CREDENTIALS.redis]);
    expect(kept(off)).not.toContain(CREDENTIALS.redis);
    const on = { ...off, parameters: { ...off.parameters, shareAcrossWorkers: true } };
    expect(kept(on)).toContain(CREDENTIALS.redis);
    expect(readable(on, CREDENTIALS.redis)).toBe(true);
  });
});

describe('Steps From → An Approved Bot hides RPA Step Signing on Run Steps only', () => {
  it('whatever Runs On; This Node\'s Input, Sign Steps and Import Steps show what they did', () => {
    for (const runsOn of CHOICES) {
      const input = slots({ operation: 'runSteps', runsOn });
      expect(input, runsOn).toContain('RPA Step Signing');
      expect(slots({ operation: 'runSteps', runsOn, stepsFrom: 'input' }), runsOn).toEqual(input);
      expect(slots({ operation: 'runSteps', runsOn, stepsFrom: 'approved' }), runsOn).toEqual(input.filter((n) => n !== 'RPA Step Signing'));
    }
    // A Steps From set by an expression (typed only, but a hand-written file may hold one) hides nothing.
    expect(slots({ operation: 'runSteps', stepsFrom: '={{ "approved" }}' })).toEqual(slots({ operation: 'runSteps' }));
    // Steps From is a Run Steps field: n8n drops a value left on another operation, so it changes nothing there.
    for (const operation of ['signSteps', 'importSteps']) expect(slots({ operation, stepsFrom: 'approved' }), operation).toEqual(slots({ operation }));
  });

  it('n8n neither keeps nor hands to the run an RPA Step Signing a stored node holds there; with This Node\'s Input it keeps and reads it', () => {
    const before = savedNode({ operation: 'runSteps' }, TYPES);
    const approved = savedNode({ operation: 'runSteps', stepsFrom: 'approved', botName: 'orders' }, TYPES);
    expect(kept(approved)).toEqual(kept(before).filter((t) => t !== CREDENTIALS.signing));
    expect(readable(approved, CREDENTIALS.signing)).toBe(false);
    const input = savedNode({ operation: 'runSteps', stepsFrom: 'input' }, TYPES);
    expect(kept(input)).toEqual(kept(before));
    expect(kept(input)).toContain(CREDENTIALS.signing);
    expect(readable(input, CREDENTIALS.signing)).toBe(true);
    // Sign Steps reads it as before.
    expect(readable(savedNode({ operation: 'signSteps' }, TYPES), CREDENTIALS.signing)).toBe(true);
  });
});
