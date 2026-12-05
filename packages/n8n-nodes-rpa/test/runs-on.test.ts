// Runs On: the node shows only the credential slots a run uses, and never loses a credential a saved node holds.
// n8n drops a credential whose slot is hidden (n8n-workflow's getActiveCredentialTypes: the editor removes it on save,
// the run's permission check skips it) and refuses to read it (n8n-core reads a credential only when the first entry of
// its type is displayed). Every check here runs n8n's own functions on the node's real description.
import { describe, expect, it } from 'vitest';
import { RPA_CONTROL_OPERATIONS } from '../nodes/Playwright/description/index.js';
import {
  NodeHelpers, type ICredentialDataDecryptedObject, type IDataObject, type INode, type INodeCredentialDescription, type INodeParameters, type INodeTypeDescription,
} from 'n8n-workflow';
import { CREDENTIALS, HIDDEN_BY_RUNS_ON, type RunsOn } from '../nodes/Playwright/config.js';
import { RUNS_ON_PROPERTY, RUNS_ON_PROPERTY_V2 } from '../nodes/Playwright/description/runSteps.js';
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
// List Machines and the work queue operations are newer than Runs On: no node saved before it can hold that operation, and it shows only the RPA Control
// credential (asserted in list-machines.test.ts).
const OPERATIONS = Object.keys(DISPATCH).filter((o) => !RPA_CONTROL_OPERATIONS.includes(o));
const QUICK: QuickOp[] = ['screenshot', 'getPage', 'pdf', 'extract', 'fillForm', 'download'];
const TYPES = Object.values(CREDENTIALS);
const CHOICES: RunsOn[] = ['browserAndDesktop', 'browser', 'desktop'];

/** The credentials as they were before Runs On (feat/simplify 306f9ee), written out: what a saved node was made with. */
const BEFORE_CREDENTIALS: INodeCredentialDescription[] = [
  { name: 'playwrightBrowserApi', displayOptions: { hide: { operation: ['signSteps'] } } },
  { name: 'playwrightSiteLoginApi', displayOptions: { show: { operation: ['runSteps', 'signSteps', 'importSteps'] } } },
  { name: 'playwrightScriptSigningApi', displayOptions: { show: { operation: ['runSteps', 'signSteps'] } } },
  { name: 'playwrightRedisApi', displayOptions: { show: { operation: ['runSteps', 'importSteps'] } } },
  { name: 'rpaDesktopRunnerApi', displayOptions: { show: { operation: ['runSteps'] } } },
  { name: 'rpaSecretVariablesApi', displayOptions: { show: { operation: ['runSteps'] } } },
  { name: 'playwrightScriptSigningApi', displayOptions: { show: { operation: ['importSteps'] } } },
  { name: 'rpaDesktopRunnerApi', displayOptions: { show: { operation: ['importSteps'] } } },
];
const BEFORE: INodeTypeDescription = { ...d, credentials: BEFORE_CREDENTIALS, properties: d.properties.filter((p) => p.name !== 'runsOn') };

const savedNode = (parameters: INodeParameters, types: string[] = [], typeVersion = 1): INode => ({
  id: 'n1', name: 'RPA', type: RPA_NODE_TYPE, typeVersion, position: [0, 0], parameters,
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
const slots = (parameters: INodeParameters, typeVersion = 1): string[] => {
  const node = savedNode(parameters, [], typeVersion);
  const p = runParameters(node);
  return (d.credentials ?? []).filter((c) => NodeHelpers.displayParameter(p, c, node, d)).map((c) => String(c.displayName));
};
/** Every mix of the six credential types. */
const mixes = (types: string[]): string[][] => types.reduce<string[][]>((all, t) => [...all, ...all.map((m) => [...m, t])], [[]]);

describe('Runs On: the field', () => {
  it('is a typed choice on Run Steps and Import Steps, default Browser and desktop apps, that only chooses the credentials asked for', () => {
    expect(d.properties.find((p) => p.name === 'runsOn')).toBe(RUNS_ON_PROPERTY);
    expect(RUNS_ON_PROPERTY).toEqual({
      displayName: 'Runs On', name: 'runsOn', type: 'options', noDataExpression: true, default: 'browserAndDesktop',
      options: [{ name: 'Browser and desktop apps', value: 'browserAndDesktop' }, { name: 'A browser', value: 'browser' }, { name: 'A Windows desktop app', value: 'desktop' }],
      description: 'This only chooses which credentials and fields the node asks for, and the steps themselves decide where they run',
      hint: 'Choosing A browser or A Windows desktop app removes a credential whose slot it hides',
      displayOptions: { show: { operation: ['runSteps', 'importSteps'], '@version': [1] } },
    });
    // A new (version 2) node: the hint reads well before anything is chosen (W6-12); version 1 keeps its own.
    expect(RUNS_ON_PROPERTY_V2.hint).toBe('The node shows only the credentials this choice uses. Changing it later removes a credential from a slot it hides');
    expect(RUNS_ON_PROPERTY_V2).toMatchObject({ name: 'runsOn', default: 'browser' });
  });

  it('shows these slots for each operation and choice', () => {
    const passOn = (n: string) => `${n} (only passed on to the workflow file)`;
    const table = Object.fromEntries(OPERATIONS.map((operation) => [operation, Object.fromEntries(CHOICES.map((runsOn) => [runsOn, slots({ operation, runsOn })]))]));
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
  });

  it('HIDDEN_BY_RUNS_ON, which the operations read, says what the credentials\' displayOptions say', () => {
    for (const operation of ['runSteps', 'importSteps']) {
      for (const runsOn of ['browser', 'desktop'] as const) {
        const all = new Set(kept(savedNode({ operation }, TYPES)));
        const narrow = new Set(kept(savedNode({ operation, runsOn }, TYPES)));
        expect([...all].filter((t) => !narrow.has(t)), `${operation} ${runsOn}`).toEqual(HIDDEN_BY_RUNS_ON[runsOn].filter((t) => all.has(t)));
      }
    }
  });
});

describe('a node saved before Runs On loses nothing', () => {
  it('for every operation and every mix of credentials it could hold, n8n keeps and reads exactly what it did before', () => {
    let cases = 0;
    for (const operation of OPERATIONS) {
      for (const mix of mixes(TYPES)) {
        const node = savedNode({ operation }, mix);
        // Kept: the same credentials as under the old description, so every one it could hold before it still holds.
        // Except RPA Step Signing on Import Steps, dropped on purpose: Import Steps passes on RPA Step Verification instead,
        // so that a workflow that runs bots never holds the key that approves them.
        const dropped = (t: string) => operation === 'importSteps' && t === CREDENTIALS.signing;
        expect(kept(node), `${operation} ${mix.join(',')}`).toEqual(kept(node, BEFORE).filter((t) => !dropped(t)));
        cases++;
      }
      // Read at run time: the same answer for every type as before.
      for (const type of TYPES) expect(readable(savedNode({ operation }, TYPES), type), `${operation} reads ${type}`).toBe(readable(savedNode({ operation }, TYPES), type, BEFORE));
    }
    expect(cases).toBe(OPERATIONS.length * 64);
    // On Run Steps, a node saved before keeps all six, and n8n hands all six to the run.
    expect(kept(savedNode({ operation: 'runSteps' }, TYPES))).toEqual(TYPES);
    for (const type of TYPES) expect(readable(savedNode({ operation: 'runSteps' }, TYPES), type), type).toBe(true);
  });

  it('with Runs On set by an expression (typed only, but a hand-written file may hold one), every slot shows', () => {
    for (const operation of ['runSteps', 'importSteps']) {
      const node = savedNode({ operation, runsOn: '={{ "desktop" }}' }, TYPES);
      expect(kept(node), operation).toEqual(kept(savedNode({ operation }, TYPES)));
    }
  });

  it('the quick operations never show the desktop runner or secret variables slots, and never read them: they read only RPA Browser', async () => {
    for (const op of QUICK) {
      for (const runsOn of [undefined, ...CHOICES]) {
        const node = savedNode({ operation: op, ...(runsOn ? { runsOn } : {}) }, TYPES);
        expect(kept(node, BEFORE), op).toEqual([CREDENTIALS.browser]);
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

  it('A Windows desktop app hides Start URL on Run Steps; the default and A browser show it, as before', () => {
    expect(shown({ operation: 'runSteps' })).toBe(true);
    expect(shown({ operation: 'runSteps', runsOn: 'browserAndDesktop' })).toBe(true);
    expect(shown({ operation: 'runSteps', runsOn: 'browser' })).toBe(true);
    expect(shown({ operation: 'runSteps', runsOn: 'desktop' })).toBe(false);
    // n8n drops the hidden value: a run sees none.
    expect(runParameters(savedNode({ operation: 'runSteps', runsOn: 'desktop', startUrl: 'https://example.com/account' }))).not.toHaveProperty('startUrl');
    expect(runParameters(savedNode({ operation: 'runSteps', startUrl: 'https://example.com/account' })).startUrl).toBe('https://example.com/account');
    // Runs On only hides: no field of the node is shown by it.
    for (const p of d.properties) expect(Object.keys(p.displayOptions?.show ?? {}), p.name).not.toContain('runsOn');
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
    expect(w.nodes.filter((n) => n.type === RPA_NODE_TYPE).map((n) => n.typeVersion)).toEqual([2, 2]);
    const desk = asNode('g-2', [CREDENTIALS.secretVariables]);
    expect(Object.keys(desk.credentials!).sort()).toEqual([CREDENTIALS.desktopRunner, 'rpaStepVerifyApi', CREDENTIALS.secretVariables].sort());
    expect(kept(desk).sort()).toEqual(Object.keys(desk.credentials!).sort());
    for (const t of Object.keys(desk.credentials!)) expect(readable(desk, t), t).toBe(true);
    const web = asNode('g-1', [CREDENTIALS.secretVariables]);
    expect(Object.keys(web.credentials!).sort()).toEqual([CREDENTIALS.browser, CREDENTIALS.siteLogin, 'rpaStepVerifyApi', CREDENTIALS.secretVariables].sort());
    expect(kept(web).sort()).toEqual(Object.keys(web.credentials!).sort());
    for (const t of Object.keys(web.credentials!)) expect(readable(web, t), t).toBe(true);
    expect(slots(w.nodes.find((n) => n.name === 'g-1')!.parameters as INodeParameters, 2)).toEqual(['RPA Browser', 'RPA Site Login', 'RPA Secret Variables', 'RPA Step Verification']);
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
  it('in version 1 and version 2, whatever Runs On; This Node\'s Input, Sign Steps and Import Steps show what they did', () => {
    for (const v of [1, 2]) {
      for (const runsOn of CHOICES) {
        const input = slots({ operation: 'runSteps', runsOn }, v);
        expect(input, `version ${v} ${runsOn}`).toContain('RPA Step Signing');
        expect(slots({ operation: 'runSteps', runsOn, stepsFrom: 'input' }, v), `version ${v} ${runsOn}`).toEqual(input);
        expect(slots({ operation: 'runSteps', runsOn, stepsFrom: 'approved' }, v), `version ${v} ${runsOn}`).toEqual(input.filter((n) => n !== 'RPA Step Signing'));
      }
      // A Steps From set by an expression (typed only, but a hand-written file may hold one) hides nothing.
      expect(slots({ operation: 'runSteps', stepsFrom: '={{ "approved" }}' }, v)).toEqual(slots({ operation: 'runSteps' }, v));
      // Steps From is a Run Steps field: n8n drops a value left on another operation, so it changes nothing there.
      for (const operation of ['signSteps', 'importSteps']) expect(slots({ operation, stepsFrom: 'approved' }, v), `version ${v} ${operation}`).toEqual(slots({ operation }, v));
    }
  });

  it('n8n neither keeps nor hands to the run an RPA Step Signing a stored node holds there; with This Node\'s Input it keeps and reads it', () => {
    for (const v of [1, 2]) {
      const before = savedNode({ operation: 'runSteps' }, TYPES, v);
      const approved = savedNode({ operation: 'runSteps', stepsFrom: 'approved', botName: 'orders' }, TYPES, v);
      expect(kept(approved), `version ${v}`).toEqual(kept(before).filter((t) => t !== CREDENTIALS.signing));
      expect(readable(approved, CREDENTIALS.signing), `version ${v}`).toBe(false);
      const input = savedNode({ operation: 'runSteps', stepsFrom: 'input' }, TYPES, v);
      expect(kept(input), `version ${v}`).toEqual(kept(before));
      expect(kept(input), `version ${v}`).toContain(CREDENTIALS.signing);
      expect(readable(input, CREDENTIALS.signing), `version ${v}`).toBe(true);
      // Sign Steps reads it as before.
      expect(readable(savedNode({ operation: 'signSteps' }, TYPES, v), CREDENTIALS.signing), `version ${v}`).toBe(true);
    }
  });
});
