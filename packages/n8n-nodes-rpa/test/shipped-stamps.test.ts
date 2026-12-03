// The stamp every shipped workflow carries (nodes/Playwright/shipped-workflows.ts): which shipped workflow it is and the
// package version it shipped with, written by the build (scripts/build-templates.mjs, scripts/build-patterns.mjs), never
// typed. The hidden parameter that holds it on an RPA node: never shown, kept when n8n's editor saves a workflow, and
// nothing a saved 0.2 node does changes. And setup/shipped-versions.json: what each release shipped, which the setup
// command compares a workflow with (setup/sync.mts).
import { readFileSync } from 'node:fs';
import { NodeHelpers, type INode, type INodeParameters } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { SHIPPED_WORKFLOW_PROPERTY } from '../nodes/Playwright/description/index.js';
import {
  patternId, SHIPPED_WORKFLOW_PARAMETER, SHIPPED_WORKFLOW_STICKY, SHIPPED_WORKFLOWS, stampOf, stampSticky, withStamp,
} from '../nodes/Playwright/shipped-workflows.js';
import { patternNames, readPatterns } from '../scripts/build-patterns.mjs';
import { packageVersion, shippedVersions, spans, stamped, stampTemplate } from '../scripts/build-templates.mjs';
import { runParameters } from './n8n-harness.js';

const RPA = 'n8n-nodes-rpa.playwright';
const FIX = 'run `pnpm --filter n8n-nodes-rpa templates`';
const template = (file: string) => JSON.parse(readFileSync(new URL(`../templates/${file}`, import.meta.url), 'utf8'));
const description = new Playwright().description;

describe('every shipped workflow carries its stamp: its id and this package version', () => {
  it('the version is package.json\'s, which guidance.ts names too', () => {
    expect(packageVersion()).toBe(PACKAGE_VERSION);
  });

  it.each(Object.values(SHIPPED_WORKFLOWS).map((w) => [w.file, w.id]))('%s: on every RPA node, written by the build', (file, id) => {
    const t = template(file);
    const rpa = t.nodes.filter((n: any) => n.type === RPA);
    expect(rpa.length, 'a template without an RPA node carries it in a sticky note').toBeGreaterThan(0);
    for (const n of rpa) expect(n.parameters[SHIPPED_WORKFLOW_PARAMETER], n.name).toEqual({ id, version: PACKAGE_VERSION });
    expect(stampOf(t)).toEqual({ id, version: PACKAGE_VERSION });
  });

  it('the build has written every template as it is (stamps and NODE_VERSION)', () => {
    for (const s of stamped()) expect(s.after, `templates/${s.template} is stale: ${FIX}`).toBe(s.before);
  });

  it("a Code node's NODE_VERSION is this package's version, written by the build", () => {
    const found = Object.values(SHIPPED_WORKFLOWS).flatMap((w) => [...JSON.stringify(template(w.file)).matchAll(/const NODE_VERSION = '([^']*)';/g)].map((m) => m[1]));
    expect(found.length).toBeGreaterThan(0);
    for (const v of found) expect(v).toBe(PACKAGE_VERSION);
  });

  it('every pattern carries its own id and this version, in its JSON only', () => {
    for (const p of readPatterns()) {
      const json = JSON.parse(p.after);
      expect(stampOf(json), p.name).toEqual({ id: patternId(p.name), version: PACKAGE_VERSION });
      expect(p.code).not.toContain(SHIPPED_WORKFLOW_PARAMETER);
    }
  });

  it('the ids are unique, stable, and none is a name', () => {
    const ids = [...Object.values(SHIPPED_WORKFLOWS).map((w) => w.id), ...patternNames().map(patternId)];
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]+$/);
    // Stored in every workflow the package ever shipped: changing one would make that workflow another one.
    expect(Object.fromEntries(Object.entries(SHIPPED_WORKFLOWS).map(([k, w]) => [k, w.id]))).toEqual({
      importForm: 'import-and-approve-a-bot', approveByEmail: 'approve-by-email', codingAgentAccess: 'coding-agent-access', oneTimeCode: 'one-time-sign-in-code',
      scheduledBot: 'example-scheduled-bot', connectionCheck: 'example-connection-check', helloWorld: 'example-hello-world', operations: 'operations',
    });
  });
});

describe('how the build writes a stamp (stampTemplate): only those bytes change', () => {
  const stamp = { id: 'x-1', version: '9.8.7' };
  it('adds it last on an RPA node, also one with no parameters, and replaces one there in its place', () => {
    const text = '{\n  "name": "W",\n  "nodes": [\n    {\n      "parameters": {},\n      "name": "A",\n      "type": "n8n-nodes-rpa.playwright",\n      "position": [0, 0]\n    },\n    {\n      "parameters": {\n        "operation": "screenshot",\n        "url": "https://example.com"\n      },\n      "name": "B",\n      "type": "n8n-nodes-rpa.playwright",\n      "position": [200, 0]\n    }\n  ],\n  "connections": {}\n}';
    const once = stampTemplate(text, stamp);
    expect(once).toContain('      "parameters": {\n        "shippedWorkflow": {\n          "id": "x-1",\n          "version": "9.8.7"\n        }\n      },');
    expect(once).toContain('        "url": "https://example.com",\n        "shippedWorkflow": {\n          "id": "x-1",\n          "version": "9.8.7"\n        }\n      },');
    expect(once).toContain('"position": [0, 0]');
    expect(JSON.parse(once)).toEqual(withStamp(JSON.parse(text), stamp));
    const again = stampTemplate(once, { ...stamp, version: '9.8.8' });
    expect(again).toBe(once.replaceAll('9.8.7', '9.8.8'));
    expect(stampTemplate(once, stamp)).toBe(once);
  });

  it('a workflow without an RPA node gets a sticky note named RPA workflow, read back as its stamp', () => {
    const text = '{\n  "name": "W",\n  "nodes": [\n    {\n      "parameters": {},\n      "name": "Start",\n      "type": "n8n-nodes-base.manualTrigger",\n      "position": [100, 50]\n    }\n  ],\n  "connections": {}\n}';
    const once = stampTemplate(text, stamp);
    const w = JSON.parse(once);
    expect(w.nodes.map((n: any) => n.name)).toEqual(['Start', SHIPPED_WORKFLOW_STICKY]);
    expect(w.nodes[1].parameters.content).toBe(stampSticky(stamp));
    expect(stampOf(w)).toEqual(stamp);
    expect(stampOf(JSON.parse(stampTemplate(once, { ...stamp, version: '10.0.0' })))).toEqual({ ...stamp, version: '10.0.0' });
    expect(once.startsWith(text.slice(0, text.lastIndexOf('}\n  ],')))).toBe(true);
  });

  it('a stamp counts only when every RPA node carries the same one: a node copied into another workflow does not make it a shipped one', () => {
    const w = withStamp({ nodes: [{ name: 'A', type: RPA, parameters: {} }, { name: 'B', type: RPA, parameters: {} }] }, stamp);
    expect(stampOf(w)).toEqual(stamp);
    w.nodes[1] = { ...w.nodes[1], parameters: {} };
    expect(stampOf(w)).toBeUndefined();
    expect(stampOf({ nodes: [] })).toBeUndefined();
  });

  it('spans finds each value where it is', () => {
    const text = '{ "a": [1, {"b": "x\\"y"}], "c": {} }';
    const s = spans(text);
    expect(text.slice(s.keys!.get('a')!.start, s.keys!.get('a')!.end)).toBe('[1, {"b": "x\\"y"}]');
    expect(text.slice(s.keys!.get('a')!.items![1].keys!.get('b')!.start, s.keys!.get('a')!.items![1].keys!.get('b')!.end)).toBe('"x\\"y"');
    expect(text.slice(s.keys!.get('c')!.start, s.keys!.get('c')!.end)).toBe('{}');
  });
});

describe('the hidden parameter that holds the stamp on an RPA node', () => {
  const stamp = { id: 'approve-by-email', version: '0.3.0' };
  const node = (parameters: INodeParameters, typeVersion = 2): INode => ({ id: 'n1', name: 'Sign steps', type: RPA, typeVersion, position: [0, 0], parameters });

  it('is declared, hidden, shown for every operation and version, and empty by default', () => {
    const p = description.properties.find((x) => x.name === SHIPPED_WORKFLOW_PARAMETER);
    expect(p).toBe(SHIPPED_WORKFLOW_PROPERTY);
    expect(p).toEqual({ displayName: 'Shipped Workflow', name: SHIPPED_WORKFLOW_PARAMETER, type: 'hidden', default: {} });
    expect(p).not.toHaveProperty('displayOptions');
  });

  it("survives n8n's editor: opened (getNodeParameters with defaults) and saved (without), for both node versions", () => {
    for (const typeVersion of [1, 2]) {
      const saved = { operation: 'signSteps', approverAllowlist: 'a@example.com', [SHIPPED_WORKFLOW_PARAMETER]: stamp };
      const n = node(saved, typeVersion);
      // useWorkflowNormalization resolveNodeParameters, then serializeNode (n8n 2.45.3 and 2.49.9 alike).
      const opened = NodeHelpers.getNodeParameters(description.properties, n.parameters, true, false, n, description)!;
      const again = NodeHelpers.getNodeParameters(description.properties, opened, false, false, n, description)!;
      expect(again[SHIPPED_WORKFLOW_PARAMETER], `version ${typeVersion}`).toEqual(stamp);
      expect(again.approverAllowlist).toBe('a@example.com');
      // An undeclared parameter would be gone: what n8n does with a name the node does not declare.
      const unknown = NodeHelpers.getNodeParameters(description.properties, { ...saved, notDeclared: stamp }, false, false, n, description)!;
      expect(unknown).not.toHaveProperty('notDeclared');
    }
  });

  it('a saved 0.2 node, without it, saves and runs as before: n8n adds only the empty default, and leaves it out when it saves', () => {
    for (const typeVersion of [1, 2]) {
      const saved: INodeParameters = { operation: 'runSteps', steps: '={{ $json.steps }}', signature: '={{ $json.signature }}' };
      const n = node(saved, typeVersion);
      const run = runParameters(n);
      expect(run[SHIPPED_WORKFLOW_PARAMETER]).toEqual({});
      const { [SHIPPED_WORKFLOW_PARAMETER]: _stamp, ...rest } = run;
      const without = { ...description, properties: description.properties.filter((p) => p.name !== SHIPPED_WORKFLOW_PARAMETER) };
      expect(rest).toEqual(runParameters(n, without));
      const opened = NodeHelpers.getNodeParameters(description.properties, saved, true, false, n, description)!;
      expect(NodeHelpers.getNodeParameters(description.properties, opened, false, false, n, description)).not.toHaveProperty(SHIPPED_WORKFLOW_PARAMETER);
    }
  });

  it('the node never reads it', () => {
    const sources = ['operations/runSteps.ts', 'operations/signSteps.ts', 'operations/importSteps.ts', 'operations/quick.ts', 'operations/listMachines.ts', 'execute.ts', 'Playwright.node.ts'];
    for (const f of sources) expect(readFileSync(new URL(`../nodes/Playwright/${f}`, import.meta.url), 'utf8'), f).not.toContain(SHIPPED_WORKFLOW_PARAMETER);
  });
});

describe('setup/shipped-versions.json: what each release shipped', () => {
  const releases = JSON.parse(readFileSync(new URL('../setup/shipped-versions.json', import.meta.url), 'utf8')) as Record<string, Record<string, any>>;
  const changelog = readFileSync(new URL('../../../CHANGELOG.md', import.meta.url), 'utf8');
  const released = [...changelog.matchAll(/^## (\d+\.\d+\.\d+) \(\d{4}-\d{2}-\d{2}\)$/gm)].map((m) => m[1]);
  const order = (v: string) => v.split('.').map(Number).reduce((a, n) => a * 1000 + n, 0);

  it('holds 0.2.0 (workflows without a stamp are compared with it) and every release since, up to this package\'s version', () => {
    expect(Object.keys(releases)).toContain('0.2.0');
    for (const v of released.filter((x) => order(x) >= order('0.2.0') && order(x) < order(PACKAGE_VERSION))) expect(Object.keys(releases), `${v}: ${FIX} in a checkout with the tag v${v}`).toContain(v);
  });

  it("0.2.0's workflows are every shipped workflow 0.2.0 had, by id, as its tag has them", () => {
    expect(Object.keys(releases['0.2.0']).sort()).toEqual(Object.values(SHIPPED_WORKFLOWS).filter((w) => w.was !== null).map((w) => w.id).sort());
    for (const [id, w] of Object.entries(releases['0.2.0'])) {
      const shipped = Object.values(SHIPPED_WORKFLOWS).find((x) => x.id === id)!;
      expect(w.name, id).toBe(shipped.was);
      expect(stampOf(w), id).toBeUndefined();
      expect(Array.isArray(w.nodes) && w.nodes.length > 0, id).toBe(true);
    }
  });

  it('the build leaves every release it holds as it is', () => {
    const { before, after } = shippedVersions();
    for (const [v, workflows] of Object.entries(JSON.parse(before))) expect(JSON.parse(after)[v], v).toEqual(workflows);
  });
});
