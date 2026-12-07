// n8n's rule for which credentials a node uses agrees with what the node reads, on the RPA node and the RPA Queue
// Trigger. n8n works out the credential types a node uses with getActiveCredentialTypes (it keeps those on
// save, and its server checks them before a run and in its validation). A run reads a credential through the first
// entry of its type, which must show under the run's parameters (the Workflow constructor's getNodeParameters). The two
// agree when every field a credential entry's displayOptions name is defined more than once (description/runSteps.ts
// definedTwice). Every check runs n8n's own functions (n8n-workflow) on the node's real descriptions.
import { describe, expect, it } from 'vitest';
import {
  NodeHelpers, type INode, type INodeCredentialDescription, type INodeParameters, type INodeProperties, type INodePropertyOptions, type INodeTypeDescription,
} from 'n8n-workflow';
import { RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL } from '../nodes/Playwright/control.js';
import { NODE_VERSION } from '../nodes/Playwright/config.js';
import { QUEUE_SERVICE_OPERATIONS } from '../nodes/Playwright/description/queues.js';
import { DISPATCH, Playwright } from '../nodes/Playwright/Playwright.node.js';
import { RpaQueueTrigger } from '../nodes/RpaQueueTrigger/RpaQueueTrigger.node.js';

const node = new Playwright().description;
const trigger = new RpaQueueTrigger().description;
type Show = Record<string, unknown[]>;

const at = (d: INodeTypeDescription, parameters: INodeParameters, typeVersion: number): INode => ({
  id: 'n1', name: 'N', type: `n8n-nodes-rpa.${d.name}`, typeVersion, position: [0, 0], parameters,
});
/** The node's parameters as a run sees them: the Workflow constructor's call, which fills in the defaults of what shows. */
const runParameters = (n: INode, d: INodeTypeDescription): INodeParameters => NodeHelpers.getNodeParameters(d.properties, n.parameters, true, false, n, d) ?? {};
const shows = (entry: INodeCredentialDescription | INodeProperties, p: INodeParameters, n: INode, d: INodeTypeDescription) => NodeHelpers.displayParameter(p, entry, n, d, p);
const unique = <T>(values: T[]): T[] => [...new Map(values.map((v) => [JSON.stringify(v), v])).values()];

/** The fields the credential entries' displayOptions name. */
const named = (d: INodeTypeDescription): string[] =>
  unique((d.credentials ?? []).flatMap((c) => [...Object.keys(c.displayOptions?.show ?? {}), ...Object.keys(c.displayOptions?.hide ?? {})])).sort();
/** A field left out, and each value any of its definitions takes. */
const valuesOf = (d: INodeTypeDescription, name: string): unknown[] => [
  undefined,
  ...unique(d.properties.filter((p) => p.name === name).flatMap((p) => (p.type === 'options' ? (p.options as INodePropertyOptions[]).map((o) => o.value) : p.type === 'boolean' ? [true, false] : [p.default]))),
];
const product = (lists: unknown[][]): unknown[][] => lists.reduce<unknown[][]>((all, list) => all.flatMap((c) => list.map((v) => [...c, v])), [[]]);

/** Every stored node: each operation, with each field the credential entries name left out or set to each value. */
function stored(d: INodeTypeDescription, typeVersion: number, operations: (string | undefined)[]): INode[] {
  const keys = named(d).filter((k) => k !== 'operation');
  return operations.flatMap((operation) =>
    product(keys.map((k) => valuesOf(d, k))).map((combo) => {
      const parameters: INodeParameters = operation === undefined ? {} : { operation };
      keys.forEach((k, i) => {
        if (combo[i] !== undefined) parameters[k] = combo[i] as string | boolean;
      });
      return at(d, parameters, typeVersion);
    }),
  );
}

/**
 * The credential types the code reads for this node, as the run's parameters set it (operations/queues.ts,
 * listMachines.ts, runStepsParams.ts, runSteps.ts for Keep Queue Item Locked, the trigger).
 */
function reads(d: INodeTypeDescription, run: INodeParameters): string[] {
  if (d === trigger) return [RPA_QUEUE_CREDENTIAL];
  const operation = String(run.operation);
  if (QUEUE_SERVICE_OPERATIONS.includes(operation)) return [RPA_QUEUE_CREDENTIAL];
  if (operation === 'listMachines') return [RPA_CONTROL_CREDENTIAL];
  if (operation === 'runSteps') {
    return [...(run.desktopConnection === 'control' ? [RPA_CONTROL_CREDENTIAL] : []), ...(run.keepQueueItemLocked === true ? [RPA_QUEUE_CREDENTIAL] : [])];
  }
  return [];
}

/** What disagrees for this node: (a) to (d) of the rule, and two definitions of a named field that show together. */
function disagreements(d: INodeTypeDescription, n: INode): string[] {
  const what = `${n.typeVersion} ${JSON.stringify(n.parameters)}`;
  const run = runParameters(n, d);
  const active = NodeHelpers.getActiveCredentialTypes(n, d);
  if (!active) return [`${what}: n8n could not work out the credentials it uses`];
  const shown = (d.credentials ?? []).filter((c) => shows(c, run, n, d)).map((c) => c.name);
  const out: string[] = [];
  for (const type of shown) if (!active.has(type)) out.push(`${what}: (a) ${type} shows but n8n does not count it`);
  for (const type of active) if (!shown.includes(type)) out.push(`${what}: (b) n8n counts ${type} but no entry shows`);
  if (new Set(shown).size !== shown.length) out.push(`${what}: (c) a type shows twice: ${shown.join(', ')}`);
  for (const type of reads(d, run)) {
    const first = (d.credentials ?? []).find((c) => c.name === type);
    if (!first || !shows(first, run, n, d)) out.push(`${what}: (d) reads ${type}, whose first entry does not show`);
  }
  for (const name of named(d)) {
    if (d.properties.filter((p) => p.name === name && shows(p, run, n, d)).length > 1) out.push(`${what}: two definitions of ${name} show`);
  }
  return out;
}

const OPERATIONS = Object.keys(DISPATCH);
/** The fields described twice, each as one field again (its show and hide conditions joined): what n8n would read without the second definition. */
const TWICE = ['runsOn', 'desktopConnection', 'stepsFrom', 'shareAcrossWorkers', 'keepQueueItemLocked'];
const definitionsOf = (name: string) => node.properties.filter((p) => p.name === name);
const showOf = (p: INodeProperties) => (p.displayOptions?.show ?? {}) as Show;
const hideOf = (p: INodeProperties) => (p.displayOptions?.hide ?? {}) as Show;
/** The one field each pair stands for, as description/runSteps.ts definedTwice was given it. */
const ONE_FIELD: Record<string, Pick<INodeProperties, 'displayOptions'>> = {
  runsOn: { displayOptions: { show: { operation: ['runSteps', 'importSteps'] } } },
  desktopConnection: { displayOptions: { show: { operation: ['runSteps'] }, hide: { runsOn: ['browser'] } } },
  stepsFrom: { displayOptions: { show: { operation: ['runSteps'] } } },
  shareAcrossWorkers: { displayOptions: { show: { operation: ['runSteps', 'importSteps'] }, hide: { runsOn: ['desktop'] } } },
  keepQueueItemLocked: { displayOptions: { show: { operation: ['runSteps'] } } },
};
function asOneDefinition(d: INodeTypeDescription): INodeTypeDescription {
  const properties: INodeProperties[] = [];
  for (const p of d.properties) {
    if (!TWICE.includes(p.name)) properties.push(p);
    else if (!properties.some((q) => q.name === p.name)) properties.push({ ...p, ...ONE_FIELD[p.name] });
  }
  return { ...d, properties };
}
const ONE_DEFINITION = asOneDefinition(node);

describe("n8n's rule for which credentials a node uses agrees with what the node reads", () => {
  it('the node and the trigger have one version each', () => {
    expect(node.version).toBe(NODE_VERSION);
    expect(NODE_VERSION).toBe(2.1);
    expect(trigger.version).toBe(1.1);
  });

  it('the credential entries name these fields, and every one of them but Operation is defined more than once', () => {
    expect(named(node)).toEqual(['desktopConnection', 'keepQueueItemLocked', 'operation', 'runsOn', 'shareAcrossWorkers', 'stepsFrom']);
    expect(named(trigger)).toEqual([]);
    expect(definitionsOf('operation')).toHaveLength(1);
    expect(definitionsOf('operation')[0].displayOptions).toBeUndefined();
    for (const name of named(node).filter((k) => k !== 'operation')) expect(definitionsOf(name).length, name).toBeGreaterThan(1);
    expect(node.properties.some((p) => JSON.stringify(p.displayOptions ?? {}).includes('@version'))).toBe(false);
    expect(trigger.properties.some((p) => JSON.stringify(p.displayOptions ?? {}).includes('@version'))).toBe(false);
  });

  it('each field defined twice is one field in two halves: the second shows on some values of one field, the first everywhere else; name, type and default are the same', () => {
    const split = (name: string) => definitionsOf(name).map((p) => ({ show: showOf(p), hide: hideOf(p) }));
    expect(split('runsOn')).toEqual([{ show: { operation: ['runSteps'] }, hide: {} }, { show: { operation: ['importSteps'] }, hide: {} }]);
    expect(split('desktopConnection')).toEqual([
      { show: { operation: ['runSteps'] }, hide: { runsOn: ['browser', 'desktop'] } }, { show: { operation: ['runSteps'], runsOn: ['desktop'] }, hide: {} },
    ]);
    expect(split('stepsFrom')).toEqual([{ show: { operation: ['runSteps'] }, hide: { runsOn: ['desktop'] } }, { show: { operation: ['runSteps'], runsOn: ['desktop'] }, hide: {} }]);
    expect(split('shareAcrossWorkers')).toEqual([
      { show: { operation: ['runSteps', 'importSteps'] }, hide: { runsOn: ['desktop', 'browserAndDesktop'] } },
      { show: { operation: ['runSteps', 'importSteps'], runsOn: ['browserAndDesktop'] }, hide: {} },
    ]);
    expect(split('keepQueueItemLocked')).toEqual([{ show: { operation: ['runSteps'] }, hide: { runsOn: ['desktop'] } }, { show: { operation: ['runSteps'], runsOn: ['desktop'] }, hide: {} }]);
    for (const name of TWICE) {
      const [a, b, ...more] = definitionsOf(name);
      expect(more, name).toEqual([]);
      expect({ ...a, displayOptions: undefined }, name).toEqual({ ...b, displayOptions: undefined });
    }
  });

  it('RPA node: for every operation and every value of the fields its credential entries name, (a) every entry that shows is counted, (b) every type counted shows, (c) no type shows twice, (d) the type the node reads shows through its first entry', () => {
    const nodes = stored(node, NODE_VERSION, OPERATIONS);
    // 17 operations x Runs On (4) x Desktop Connection (3) x Steps From (3) x Share Login Breaker Across Workers (3) x
    // Keep Queue Item Locked (3).
    expect(nodes).toHaveLength(OPERATIONS.length * 4 * 3 * 3 * 3 * 3);
    expect(OPERATIONS).toHaveLength(17);
    expect(nodes.flatMap((n) => disagreements(node, n))).toEqual([]);
  });

  it('RPA node: a run sees the same parameters as with each of those fields defined once, for the same nodes', () => {
    const changed = stored(node, NODE_VERSION, OPERATIONS).filter((n) => JSON.stringify(runParameters(n, node)) !== JSON.stringify(runParameters(n, ONE_DEFINITION)));
    expect(changed.map((n) => JSON.stringify(n.parameters))).toEqual([]);
  });

  it('RPA node: RPA Control shows only on Run Steps (not with A browser or Direct) and List Machines; RPA Queue only on the work queue operations, List Review Items and Run Steps with Keep Queue Item Locked on; both only on Run Steps', () => {
    let keeps = 0;
    for (const n of stored(node, NODE_VERSION, OPERATIONS)) {
      const run = runParameters(n, node);
      const shown = (node.credentials ?? []).filter((c) => shows(c, run, n, node)).map((c) => c.name);
      const operation = String(run.operation);
      const keep = operation === 'runSteps' && run.keepQueueItemLocked === true;
      if (keep) keeps++;
      expect(shown.includes(RPA_QUEUE_CREDENTIAL), JSON.stringify(n.parameters)).toBe(QUEUE_SERVICE_OPERATIONS.includes(operation) || keep);
      if (QUEUE_SERVICE_OPERATIONS.includes(operation)) expect(shown, JSON.stringify(n.parameters)).not.toContain(RPA_CONTROL_CREDENTIAL);
      // Run Steps reads its own value: off, or not set, keeps the RPA Queue slot hidden.
      if (operation === 'runSteps' && n.parameters.keepQueueItemLocked !== true) expect(shown, JSON.stringify(n.parameters)).not.toContain(RPA_QUEUE_CREDENTIAL);
    }
    expect(keeps).toBeGreaterThan(0);
  });

  it('RPA Queue Trigger: (a) to (d) hold, and it shows and reads RPA Queue only', () => {
    const nodes = stored(trigger, 1.1, [undefined]);
    expect(nodes).toHaveLength(1);
    expect(nodes.flatMap((n) => disagreements(trigger, n))).toEqual([]);
    expect(trigger.credentials).toEqual([{ name: RPA_QUEUE_CREDENTIAL, displayName: 'RPA Queue', required: true, testedBy: 'rpaQueueTest' }]);
  });
});
