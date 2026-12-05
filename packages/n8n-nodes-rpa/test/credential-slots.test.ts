// n8n's rule for which credentials a node uses agrees with what the node reads, on every version of the RPA node and the
// RPA Queue Trigger. n8n works out the credential types a node uses with getActiveCredentialTypes (it keeps those on
// save, and its server checks them before a run and in its validation). A run reads a credential through the first
// entry of its type, which must show under the run's parameters (the Workflow constructor's getNodeParameters). The two
// agree when every field a credential entry's displayOptions name is defined more than once (description/runSteps.ts
// definedTwice). Every check runs n8n's own functions (n8n-workflow) on the node's real descriptions.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  NodeHelpers, type INode, type INodeCredentialDescription, type INodeParameters, type INodeProperties, type INodePropertyOptions, type INodeTypeDescription,
} from 'n8n-workflow';
import { RPA_CONTROL_CREDENTIAL } from '../nodes/Playwright/control.js';
import { NODE_VERSIONS } from '../nodes/Playwright/config.js';
import { QUEUE_SERVICE_OPERATIONS } from '../nodes/Playwright/description/queues.js';
import { queueServiceOf } from '../nodes/Playwright/operations/queues.js';
import { DISPATCH, Playwright } from '../nodes/Playwright/Playwright.node.js';
import { RpaQueueTrigger, TRIGGER_VERSIONS, triggerServiceOf } from '../nodes/RpaQueueTrigger/RpaQueueTrigger.node.js';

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

/** The fields the credential entries' displayOptions name (not @version, which is the node's version). */
const named = (d: INodeTypeDescription): string[] =>
  unique((d.credentials ?? []).flatMap((c) => [...Object.keys(c.displayOptions?.show ?? {}), ...Object.keys(c.displayOptions?.hide ?? {})])).filter((k) => k !== '@version').sort();
/** A field left out, and each value any of its definitions takes. */
const valuesOf = (d: INodeTypeDescription, name: string): unknown[] => [
  undefined,
  ...unique(d.properties.filter((p) => p.name === name).flatMap((p) => (p.type === 'options' ? (p.options as INodePropertyOptions[]).map((o) => o.value) : p.type === 'boolean' ? [true, false] : [p.default]))),
];
const product = (lists: unknown[][]): unknown[][] => lists.reduce<unknown[][]>((all, list) => all.flatMap((c) => list.map((v) => [...c, v])), [[]]);

/** Every stored node of this version: each operation, with each field the credential entries name left out or set to each value. */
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

/** The credential type the code reads for this node, as the run's parameters set it (operations/queues.ts, listMachines.ts, runStepsParams.ts, the trigger). */
function reads(d: INodeTypeDescription, n: INode, run: INodeParameters): string[] {
  if (d === trigger) return [triggerServiceOf(n.typeVersion).credential];
  const operation = String(run.operation);
  if (QUEUE_SERVICE_OPERATIONS.includes(operation)) return [queueServiceOf(n.typeVersion).credential];
  if (operation === 'listMachines') return [RPA_CONTROL_CREDENTIAL];
  if (operation === 'runSteps' && run.desktopConnection === 'control') return [RPA_CONTROL_CREDENTIAL];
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
  for (const type of reads(d, n, run)) {
    const first = (d.credentials ?? []).find((c) => c.name === type);
    if (!first || !shows(first, run, n, d)) out.push(`${what}: (d) reads ${type}, whose first entry does not show`);
  }
  for (const name of named(d)) {
    if (d.properties.filter((p) => p.name === name && shows(p, run, n, d)).length > 1) out.push(`${what}: two definitions of ${name} show`);
  }
  return out;
}

const OPERATIONS = Object.keys(DISPATCH);
/** Fields described twice in this round, each as one field again (its show conditions joined): the description as it was. */
const TWICE = ['desktopConnection', 'stepsFrom', 'queueCredential'];
const definitionsOf = (name: string) => node.properties.filter((p) => p.name === name);
const showOf = (p: INodeProperties) => (p.displayOptions?.show ?? {}) as Show;
function asOneDefinition(d: INodeTypeDescription): INodeTypeDescription {
  const properties: INodeProperties[] = [];
  for (const p of d.properties) {
    if (!TWICE.includes(p.name)) properties.push(p);
    else if (!properties.some((q) => q.name === p.name)) {
      const defs = d.properties.filter((q) => q.name === p.name);
      const keys = unique(defs.flatMap((q) => Object.keys(showOf(q))));
      const show = Object.fromEntries(keys.map((k) => [k, unique(defs.flatMap((q) => showOf(q)[k] ?? []))]));
      properties.push({ ...p, displayOptions: { ...p.displayOptions, show: show as never } });
    }
  }
  return { ...d, properties };
}
const ONE_DEFINITION = asOneDefinition(node);

describe("n8n's rule for which credentials a node uses agrees with what the node reads", () => {
  it('the credential entries name these fields, and every one of them but Operation is defined more than once', () => {
    expect(named(node)).toEqual(['desktopConnection', 'operation', 'queueCredential', 'runsOn', 'shareAcrossWorkers', 'stepsFrom']);
    expect(named(trigger)).toEqual([]);
    expect(definitionsOf('operation')).toHaveLength(1);
    expect(definitionsOf('operation')[0].displayOptions).toBeUndefined();
    for (const name of named(node).filter((k) => k !== 'operation')) expect(definitionsOf(name).length, name).toBeGreaterThan(1);
  });

  it('each field defined twice in this round is one field in two halves: the definitions differ in one show condition only, and keep name, type and default', () => {
    for (const name of TWICE) {
      const [a, b, ...more] = definitionsOf(name);
      expect(more, name).toEqual([]);
      const keys = unique([...Object.keys(showOf(a)), ...Object.keys(showOf(b))]);
      const differ = keys.filter((k) => JSON.stringify(showOf(a)[k]) !== JSON.stringify(showOf(b)[k]));
      expect(differ, name).toHaveLength(1);
      const rest = (p: INodeProperties) => ({ ...p, displayOptions: { ...p.displayOptions, show: Object.fromEntries(Object.entries(showOf(p)).filter(([k]) => k !== differ[0])) } });
      expect(rest(a), name).toEqual(rest(b));
    }
    // Desktop Connection and Steps From: before version 2 and from it on; Queue Credential: the work queue operations and List Review Items.
    expect(definitionsOf('desktopConnection').map((p) => showOf(p)['@version'])).toEqual([[{ _cnd: { lt: 2 } }], [{ _cnd: { gte: 2 } }]]);
    expect(definitionsOf('stepsFrom').map((p) => showOf(p)['@version'])).toEqual([[{ _cnd: { lt: 2 } }], [{ _cnd: { gte: 2 } }]]);
    expect(definitionsOf('queueCredential').map((p) => showOf(p).operation)).toEqual([['addQueueItems', 'getNextQueueItem', 'completeQueueItem', 'extendQueueItem', 'deferQueueItem'], ['listReviewItems']]);
  });

  it('a field described per version for its texts (Queue, Payload, Send to Review After) is named by no displayOptions, so it decides nothing else', () => {
    const keysOf = (props: INodeProperties[]): string[] =>
      props.flatMap((p) => [
        ...Object.keys(p.displayOptions?.show ?? {}), ...Object.keys(p.displayOptions?.hide ?? {}),
        ...((p.options ?? []) as object[]).flatMap((o) => ('values' in o ? keysOf((o as { values: INodeProperties[] }).values) : 'type' in o ? keysOf([o as INodeProperties]) : [])),
      ]).map((k) => k.replace(/^\//, ''));
    const everyKey = new Set([...keysOf(node.properties), ...keysOf(trigger.properties), ...named(node), ...named(trigger)]);
    for (const name of ['queue', 'payload', 'maxDeferrals']) {
      expect(definitionsOf(name), name).toHaveLength(2);
      expect(everyKey.has(name), name).toBe(false);
    }
    expect(trigger.properties.filter((p) => p.name === 'queue')).toHaveLength(2);
  });

  for (const typeVersion of NODE_VERSIONS) {
    it(`RPA node version ${typeVersion}: for every operation and every value of the fields its credential entries name, (a) every entry that shows is counted, (b) every type counted shows, (c) no type shows twice, (d) the type the node reads shows through its first entry`, () => {
      const nodes = stored(node, typeVersion, OPERATIONS);
      // 16 operations x Runs On (4) x Desktop Connection (3) x Steps From (3) x Share Login Breaker Across Workers (3) x Queue Credential (2).
      expect(nodes).toHaveLength(OPERATIONS.length * 4 * 3 * 3 * 3 * 2);
      expect(OPERATIONS).toHaveLength(16);
      expect(nodes.flatMap((n) => disagreements(node, n))).toEqual([]);
    });

    it(`RPA node version ${typeVersion}: a run sees the same parameters as with each of those fields defined once, for the same nodes`, () => {
      const changed = stored(node, typeVersion, OPERATIONS).filter((n) => JSON.stringify(runParameters(n, node)) !== JSON.stringify(runParameters(n, ONE_DEFINITION)));
      expect(changed.map((n) => JSON.stringify(n.parameters))).toEqual([]);
    });
  }

  it('RPA Queue Trigger, every version: (a) to (d) hold', () => {
    const nodes = TRIGGER_VERSIONS.flatMap((v) => stored(trigger, v, [undefined]));
    expect(nodes).toHaveLength(TRIGGER_VERSIONS.length);
    expect(nodes.flatMap((n) => disagreements(trigger, n))).toEqual([]);
  });

  it('the workflow saved on 0.3.0: (a) to (d) hold on every node, and a run sees byte for byte the parameters it saw with those fields defined once', () => {
    const saved = JSON.parse(readFileSync(new URL('fixtures/workflow-0.3.0-queues.json', import.meta.url), 'utf8')) as { nodes: INode[] };
    for (const n of saved.nodes) {
      const d = n.type.endsWith('.rpaQueueTrigger') ? trigger : node;
      expect(disagreements(d, n), n.name).toEqual([]);
      if (d === node) expect(JSON.stringify(runParameters(n, node)), n.name).toBe(JSON.stringify(runParameters(n, ONE_DEFINITION)));
    }
    // Among them List Machines, Run Steps through RPA Control and every queue operation, all on version 2: n8n counts RPA Control on each.
    for (const n of saved.nodes.filter((x) => x.type.endsWith('.playwright'))) {
      expect(NodeHelpers.getActiveCredentialTypes(n, node)?.has(RPA_CONTROL_CREDENTIAL), n.name).toBe(true);
    }
  });
});
