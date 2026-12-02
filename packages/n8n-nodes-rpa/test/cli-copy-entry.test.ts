// `npx n8n-nodes-rpa workflow copy-entry` (setup/copy-entry.mts): the agent entry as get_workflow_details returned it,
// turned offline into Workflow SDK code for a copy on another Site Login, which the agent creates with
// create_workflow_from_code. n8n's own json-to-code (@n8n/workflow-sdk 0.38.1) leaves out the branch on Import for
// approval's Repaired Steps output (4 nodes of 33 in one real workflow), and validate_workflow still says valid; this code
// declares every node and connects each output by number, so nothing hangs on a branch. Read back here with the same
// SDK's parser that create_workflow_from_code uses.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWorkflowCode, parseWorkflowCodeToBuilder } from '@n8n/workflow-sdk';
import { NodeHelpers, type INode } from 'n8n-workflow';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import { RPA_NODE_TYPE } from '../nodes/Playwright/node-type.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';
import { EXIT, runCli } from '../setup/cli.mjs';
import { ENTRY_NODE, entryNodes, loadEntryTemplate } from '../setup/entry.mjs';
import { CLI } from './fixtures/fake-n8n-api.js';
import { evaluate } from './template-harness.js';

const TEMPLATE = loadEntryTemplate() as { name: string; nodes: Node[]; connections: Connections; settings: Record<string, unknown> };
type Node = { name: string; type: string; typeVersion: number; parameters: Record<string, any>; credentials?: Record<string, { id: string; name: string }>; webhookId?: string; [k: string]: unknown };
type Connections = Record<string, Record<string, ({ node: string; type: string; index: number }[] | null)[]>>;

const SITE = { id: 'Site1aaaaaaaaaaa', name: 'Riverside portal' };
const OTHER = { id: 'Site2bbbbbbbbbbb', name: 'Lakeside (code by email)' };
/** The entry as the setup command makes it, as get_workflow_details returns it. */
function entry(): { id: string; name: string; nodes: Node[]; connections: Connections; settings: Record<string, unknown>; active: boolean } {
  const nodes = entryNodes(undefined, {
    header: { id: 'Hdr0000000000000', name: 'RPA agent entry header' }, signing: { id: 'Sig0000000000000', name: 'RPA Step Signing' },
    browser: { id: 'Brw0000000000000', name: 'RPA Browser' }, siteLogin: SITE, approval: { id: 'Apr0000000000000', name: 'RPA: Approve by email' },
    facts: { emailApproval: true, approver: 'ops-lead@example.com', notifyApprovers: false, approvalSiteLoginId: SITE.id, approvalSiteLogin: SITE.name },
  }) as Node[];
  return { id: 'Ent0000000000000', name: TEMPLATE.name, nodes, connections: TEMPLATE.connections, settings: { executionOrder: 'v1', availableInMCP: true }, active: true };
}

const dir = mkdtempSync(join(tmpdir(), 'rpa-copy-entry-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (content: unknown) => {
  const path = join(dir, `entry-${n++}.json`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};

let out = '';
let err = '';
beforeEach(() => {
  out = '';
  err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((err += String(chunk)), true));
});
afterEach(() => vi.restoreAllMocks());

const NAME = 'RPA: Coding agent access (Lakeside)';
const ARGS = ['--name', NAME, '--site-login-id', OTHER.id, '--site-login-name', OTHER.name];
async function copied(input: unknown, args = ARGS) {
  const code = await runCli(['workflow', 'copy-entry', file(input), ...args, '--json']);
  return { code, env: JSON.parse(out) };
}

/** Connections without empty trailing outputs, keys sorted: what n8n runs. */
function normal(c: Connections): string {
  const sorted = Object.keys(c).sort().map((from) => {
    const main = [...(c[from].main ?? [])].map((targets) => targets ?? []);
    while (main.length && main[main.length - 1].length === 0) main.pop();
    return [from, main];
  });
  return JSON.stringify(sorted);
}
/**
 * The slots n8n's create_workflow_from_code fills (n8n 2.45, mcp/tools/workflow-builder/credentials-auto-assign.ts): on
 * each node that is not disabled, every credential slot its description shows for its parameters (with defaults) and
 * that has no id gets the project's first credential of that type. Here for the RPA nodes, with their real description.
 */
const RPA = new Playwright().description;
function n8nWouldFill(nodes: Node[]): string[] {
  return nodes.filter((x) => x.type === RPA_NODE_TYPE && x.disabled !== true).flatMap((x) => {
    const node = { id: 'x', position: [0, 0], ...x } as unknown as INode;
    const p = NodeHelpers.getNodeParameters(RPA.properties, node.parameters, true, false, node, RPA) ?? node.parameters;
    return (RPA.credentials ?? []).filter((c) => NodeHelpers.displayParameter(p, c, node, RPA) && !x.credentials?.[c.name]?.id).map((c) => `${x.name}: ${c.name}`);
  });
}
const sortedKeys = (v: unknown): unknown => (Array.isArray(v) ? v.map(sortedKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortedKeys((v as Record<string, unknown>)[k])])) : v);

describe('npx n8n-nodes-rpa workflow copy-entry', () => {
  it('the copy has every node and connection of the shipped RPA: Coding agent access, Import for approval\'s Repaired Steps branch included', async () => {
    const source = entry();
    const r = await copied({ workflow: source });
    expect(r.code, out + err).toBe(EXIT.ok);
    expect(r.env).toMatchObject({ ok: true, command: 'workflow copy-entry', data: { name: NAME, siteLogin: OTHER } });
    const copy = parseWorkflowCode(r.env.data.code) as unknown as { name: string; nodes: Node[]; connections: Connections; settings: Record<string, unknown> };
    expect(copy.nodes.map((x) => x.name).sort()).toEqual(TEMPLATE.nodes.map((x) => x.name).sort());
    expect(r.env.data.nodes).toBe(TEMPLATE.nodes.length);
    expect(r.env.data.nodeNames).toEqual(TEMPLATE.nodes.map((x) => x.name));
    expect(normal(copy.connections)).toBe(normal(TEMPLATE.connections));
    for (const branch of ['Partly replayed?', 'Needs the form', 'Signs for this Site Login?', 'Other Site Login', 'Send for approval', 'Approval sent']) expect(copy.nodes.some((x) => x.name === branch), branch).toBe(true);
    expect(copy.connections['Import for approval'].main[1]?.[0]?.node).toBe('Partly replayed?');
    expect(copy.name).toBe(NAME);
    expect(copy.settings).toMatchObject({ availableInMCP: true, executionOrder: 'v1' });
    // The SDK's own checks find no error in it.
    const checked = parseWorkflowCodeToBuilder(r.env.data.code).validate();
    expect(checked.errors, JSON.stringify(checked.errors)).toEqual([]);
  });

  it('changes only the name, the trigger\'s path and webhook id, the Site Login on the three nodes and in Set by setup, and fills the signing slots the entry left empty', async () => {
    const source = entry();
    const r = await copied({ workflow: source });
    const copy = parseWorkflowCode(r.env.data.code) as unknown as { nodes: Node[] };
    const siteNodes: string[] = [ENTRY_NODE.tryNode, ENTRY_NODE.importNode, ENTRY_NODE.check];
    for (const was of source.nodes) {
      const now = copy.nodes.find((x) => x.name === was.name) as Node;
      expect(now.type, was.name).toBe(was.type);
      expect(now.typeVersion, was.name).toBe(was.typeVersion);
      for (const key of ['notes', 'onError', 'executeOnce', 'alwaysOutputData', 'disabled', 'position'] as const) expect(now[key], `${was.name} ${key}`).toEqual(was[key]);
      if (was.name === ENTRY_NODE.trigger) {
        const { path, ...rest } = was.parameters;
        const { path: newPath, ...newRest } = now.parameters;
        expect(sortedKeys(newRest)).toEqual(sortedKeys(rest));
        expect(newPath).toMatch(/^[0-9a-f-]{36}$/);
        expect(newPath).not.toBe(path);
        expect(now.webhookId).toMatch(/^[0-9a-f-]{36}$/);
        expect(now.webhookId).not.toBe(was.webhookId);
      } else if (was.name === ENTRY_NODE.facts) {
        // The Site Login the copy imports with, so approve answers needsForm before Import for approval signs in.
        const own = { importSiteLoginId: OTHER.id, importSiteLogin: OTHER.name } as Record<string, string>;
        const want = structuredClone(was.parameters);
        for (const a of want.assignments.assignments) if (a.name in own) a.value = own[a.name];
        expect(sortedKeys(now.parameters)).toEqual(sortedKeys(want));
      } else {
        expect(sortedKeys(now.parameters), was.name).toEqual(sortedKeys(was.parameters));
      }
      const passedOn = was.name === ENTRY_NODE.tryNode || was.name === ENTRY_NODE.importNode ? { [CREDENTIALS.signing]: { id: 'Sig0000000000000', name: 'RPA Step Signing' } } : {};
      const wantCredentials = siteNodes.includes(was.name) ? { ...was.credentials, ...passedOn, [CREDENTIALS.siteLogin]: OTHER } : was.credentials;
      expect(sortedKeys(now.credentials), was.name).toEqual(sortedKeys(wantCredentials));
    }
    // Check Only stays on: the copy signs nothing.
    expect(copy.nodes.find((x) => x.name === ENTRY_NODE.check)?.parameters.checkOnly).toBe(true);
  });

  it('approve on the copy answers needsForm: it keeps the Site Login RPA: Approve by email signs for, and imports with the other one', async () => {
    const r = await copied({ workflow: entry() });
    const copy = parseWorkflowCode(r.env.data.code) as unknown as { nodes: Node[]; connections: Connections };
    const node = (name: string) => copy.nodes.find((x) => x.name === name) as Node;
    // Set by setup is the entry's: approval by email on, signing for the first site's Site Login; and it names the
    // copy's own Site Login.
    const facts = Object.fromEntries((node(ENTRY_NODE.facts).parameters.assignments.assignments as { name: string; value: unknown }[]).map((a) => [a.name, a.value]));
    expect(facts).toMatchObject({ emailApproval: true, approvalSiteLoginId: SITE.id, approvalSiteLogin: SITE.name, importSiteLoginId: OTHER.id, importSiteLogin: OTHER.name });
    // So the answer comes before Import for approval: Send? → Same Site Login as approval? → Other Site Login.
    const request = { action: 'approve', name: 'portal-b', document: { name: 'portal-b', steps: [] }, startUrl: '' };
    const ran: Record<string, Record<string, unknown>[]> = { Request: [request], 'Rows of the bot': [], [ENTRY_NODE.facts]: [facts] };
    const $ = (name: string) => ({ first: () => ({ json: ran[name]?.[0] ?? {} }), all: () => (ran[name] ?? []).map((json) => ({ json })), params: node(name).parameters });
    const $now = { toMillis: () => Date.parse('2026-12-01T12:00:00.000Z') };
    const approval = evaluate(String(node('Approval facts').parameters.jsonOutput), { $json: {}, $, $now }) as Record<string, unknown>;
    expect(approval).toMatchObject({ reason: '', version: 1, siteLogin: OTHER });
    expect(copy.connections['Send?'].main[0]?.[0]?.node).toBe('Same Site Login as approval?');
    const before = String(node('Same Site Login as approval?').parameters.conditions.conditions[0].leftValue);
    expect(evaluate(before, { $json: approval, $ })).toBe(false);
    expect(copy.connections['Same Site Login as approval?'].main[1]?.[0]?.node).toBe('Other Site Login');
    expect(copy.connections['Same Site Login as approval?'].main[0]?.[0]?.node).toBe(ENTRY_NODE.importNode);
    // After the import, the backstop for a copy whose Set by setup names no Site Login (or a stale one).
    // Import Steps names its own Site Login on each Repaired Steps item (importSteps.ts): the copy's is the other site's.
    expect(node(ENTRY_NODE.importNode).credentials?.[CREDENTIALS.siteLogin]).toEqual(OTHER);
    const item = { name: 'portal-b', version: 1, siteLogin: OTHER };
    const same = String(node('Signs for this Site Login?').parameters.conditions.conditions[0].leftValue);
    const scope = { $json: item, $: (name: string) => ({ first: () => ({ json: name === ENTRY_NODE.facts ? facts : {} }) }) };
    expect(evaluate(same, scope)).toBe(false);
    expect(copy.connections['Signs for this Site Login?'].main[1]?.[0]?.node).toBe('Other Site Login');
    // The entry's own steps still go to RPA: Approve by email.
    expect(evaluate(same, { ...scope, $json: { ...item, siteLogin: SITE } })).toBe(true);
    const entryFacts = Object.fromEntries((entry().nodes.find((x) => x.name === ENTRY_NODE.facts)!.parameters.assignments.assignments as { name: string; value: unknown }[]).map((a) => [a.name, a.value]));
    expect(entryFacts).toMatchObject({ importSiteLoginId: SITE.id, importSiteLogin: SITE.name });
    expect(evaluate(before, { $json: { ...approval, siteLogin: SITE }, $: (name: string) => ({ first: () => ({ json: name === ENTRY_NODE.facts ? entryFacts : {} }) }) })).toBe(true);
  });

  it('an entry made before Set by setup named its Site Login gets the copy\'s added there, as the template has it', async () => {
    const source = entry();
    const setBy = source.nodes.find((x) => x.name === ENTRY_NODE.facts)!;
    setBy.parameters.assignments.assignments = setBy.parameters.assignments.assignments.filter((a: { name: string }) => !a.name.startsWith('import'));
    const r = await copied({ workflow: source });
    expect(r.code, out + err).toBe(EXIT.ok);
    const copy = parseWorkflowCode(r.env.data.code) as unknown as { nodes: Node[] };
    const assigned = copy.nodes.find((x) => x.name === ENTRY_NODE.facts)!.parameters.assignments.assignments as { id: string; name: string; value: unknown; type: string }[];
    const template = TEMPLATE.nodes.find((x) => x.name === ENTRY_NODE.facts)!.parameters.assignments.assignments as { id: string; name: string }[];
    expect(assigned.filter((a) => a.name.startsWith('import'))).toEqual([
      { ...template.find((a) => a.name === 'importSiteLoginId'), value: OTHER.id },
      { ...template.find((a) => a.name === 'importSiteLogin'), value: OTHER.name },
    ]);
    expect(r.env.data.changed.join(' ')).toMatch(/Set by setup/);
  });

  it('binds every credential slot n8n shows on its RPA nodes, so create_workflow_from_code fills none; data.credentials says each node\'s', async () => {
    const source = entry();
    // The entry as setup makes it leaves Try steps' and Import for approval's RPA Step Signing empty: n8n 2.45 filled them.
    expect(n8nWouldFill(source.nodes).sort()).toEqual(['Import for approval: playwrightScriptSigningApi', 'Try steps: playwrightScriptSigningApi']);
    const r = await copied({ workflow: source });
    expect(r.code, out + err).toBe(EXIT.ok);
    const copy = parseWorkflowCode(r.env.data.code) as unknown as { nodes: Node[] };
    expect(n8nWouldFill(copy.nodes)).toEqual([]);
    // The signing key the entry checks with (Check the active version), only passed on to the workflow file an import makes.
    const signing = { id: 'Sig0000000000000', name: 'RPA Step Signing' };
    for (const name of [ENTRY_NODE.tryNode, ENTRY_NODE.importNode]) {
      expect(copy.nodes.find((x) => x.name === name)?.credentials?.[CREDENTIALS.signing], name).toEqual(signing);
    }
    expect(r.env.data.filled).toEqual([
      { node: ENTRY_NODE.tryNode, credentialType: CREDENTIALS.signing, credential: signing },
      { node: ENTRY_NODE.importNode, credentialType: CREDENTIALS.signing, credential: signing },
    ]);
    expect(r.env.data.open).toEqual([]);
    // What the read-back compares: each node's credentials by type, id and name, exactly as the code binds them.
    const bound = Object.fromEntries(copy.nodes.filter((x) => x.credentials && Object.keys(x.credentials).length).map((x) => [x.name, x.credentials]));
    expect(sortedKeys(r.env.data.credentials)).toEqual(sortedKeys(bound));
    expect(Object.keys(r.env.data.credentials).sort()).toEqual(['Agent request', ENTRY_NODE.check, ENTRY_NODE.importNode, ENTRY_NODE.tryNode].sort());
    expect(r.env.data.changed.join(' ')).toContain('RPA Step Signing');
  });

  it('a slot the entry binds nowhere is named in data.open: n8n would fill it with the project\'s first credential of that type', async () => {
    const source = entry();
    for (const x of source.nodes) if (x.credentials) delete x.credentials[CREDENTIALS.browser];
    const r = await copied({ workflow: source });
    expect(r.code, out + err).toBe(EXIT.ok);
    expect(r.env.data.open).toEqual([
      { node: ENTRY_NODE.tryNode, credentialType: CREDENTIALS.browser },
      { node: ENTRY_NODE.importNode, credentialType: CREDENTIALS.browser },
    ]);
    expect(n8nWouldFill((parseWorkflowCode(r.env.data.code) as unknown as { nodes: Node[] }).nodes).sort())
      .toEqual(['Import for approval: playwrightBrowserApi', 'Try steps: playwrightBrowserApi']);
    expect(r.env.data.next.join(' ')).toMatch(/RPA Browser on Try steps and Import for approval/);
  });

  it('reads the MCP tool\'s whole answer (structuredContent or its text), { workflow }, or the workflow itself', async () => {
    const source = entry();
    for (const input of [source, { workflow: source }, { structuredContent: { workflow: source } }, { content: [{ type: 'text', text: JSON.stringify({ workflow: source }) }] }]) {
      out = '';
      const r = await copied(input);
      expect(r.code, out + err).toBe(EXIT.ok);
      expect((parseWorkflowCode(r.env.data.code) as unknown as { nodes: Node[] }).nodes).toHaveLength(TEMPLATE.nodes.length);
    }
  });

  it('standard input (-) has the file\'s limit: 4 MB is read, a byte more is refused and not read on', async () => {
    const LIMIT = 4 * 1024 * 1024;
    const text = JSON.stringify({ workflow: entry() });
    const padded = (bytes: number) => text + ' '.repeat(bytes - Buffer.byteLength(text));
    const piped = (input: string) => {
      const r = spawnSync(process.execPath, [CLI, 'workflow', 'copy-entry', '-', ...ARGS, '--json'], { input, env: { PATH: process.env.PATH }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return { code: r.status, env: JSON.parse(r.stdout) };
    };
    const atLimit = piped(padded(LIMIT));
    expect(atLimit.code, JSON.stringify(atLimit.env).slice(0, 500)).toBe(EXIT.ok);
    expect(atLimit.env).toMatchObject({ ok: true, data: { name: NAME } });
    const over = piped(padded(LIMIT + 1));
    expect(over.code).toBe(EXIT.problems);
    expect(over.env.error).toMatchObject({ code: 'FILE_TOO_LARGE' });
    // The same answers as a file of that size.
    expect((await copied(padded(LIMIT))).env.ok).toBe(true);
    out = '';
    expect((await copied(padded(LIMIT + 1))).env.error).toEqual(over.env.error);
  });

  it('without --json prints the code; --out writes it to a new file, never over one', async () => {
    const input = file({ workflow: entry() });
    expect(await runCli(['workflow', 'copy-entry', input, ...ARGS])).toBe(EXIT.ok);
    expect(out).toMatch(/^const /);
    expect(out).toContain('.connect(import_for_approval, 1, partly_replayed, 0)');
    const target = join(dir, 'copy.sdk.js');
    out = '';
    expect(await runCli(['workflow', 'copy-entry', input, ...ARGS, '--out', target, '--json'])).toBe(EXIT.ok);
    expect(JSON.parse(out).data).toMatchObject({ written: true, nodes: TEMPLATE.nodes.length });
    expect(parseWorkflowCode(readFileSync(target, 'utf8')).nodes).toHaveLength(TEMPLATE.nodes.length);
    out = '';
    expect(await runCli(['workflow', 'copy-entry', input, ...ARGS, '--out', target, '--json'])).toBe(EXIT.problems);
    expect(JSON.parse(out).error.code).toBe('FILE_EXISTS');
  });

  it('refuses what is not the entry, and an entry with a Sign Steps node that signs (the person\'s)', async () => {
    const notEntry = { workflow: { name: 'Orders', nodes: [{ name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, parameters: {} }], connections: {} } };
    let r = await copied(notEntry);
    expect(r.code).toBe(EXIT.problems);
    expect(r.env.error).toMatchObject({ code: 'NOT_THE_ENTRY', decidedBy: 'agent' });
    out = '';
    const signing = entry();
    const check = signing.nodes.find((x) => x.name === ENTRY_NODE.check) as Node;
    check.parameters = { ...check.parameters, checkOnly: false };
    r = await copied({ workflow: signing });
    expect(r.code).toBe(EXIT.problems);
    expect(r.env.error).toMatchObject({ code: 'SIGNS', decidedBy: 'person' });
    expect(r.env.data).toBeUndefined();
    out = '';
    r = await copied('not json');
    expect(r.env.error.code).toBe('NOT_JSON');
  });

  it('usage: --name, --site-login-id and --site-login-name are needed and checked; nothing typed is echoed', async () => {
    const input = file({ workflow: entry() });
    for (const args of [
      ['--site-login-id', OTHER.id, '--site-login-name', OTHER.name],
      ['--name', NAME, '--site-login-name', OTHER.name],
      ['--name', NAME, '--site-login-id', OTHER.id],
      ['--name', NAME, '--site-login-id', 'sk typed secret 0123', '--site-login-name', OTHER.name],
      ['--name', 'a\u0007b', '--site-login-id', OTHER.id, '--site-login-name', OTHER.name],
      ['--name', NAME, '--site-login-id', OTHER.id, '--site-login-name', OTHER.name, '--token', 'sk-typed-secret-0123'],
    ]) {
      out = '';
      expect(await runCli(['workflow', 'copy-entry', input, ...args, '--json']), args.join(' ')).toBe(EXIT.usage);
      expect(JSON.parse(out).error.code).toBe('USAGE');
      expect(out).not.toContain('sk typed secret');
      expect(out).not.toContain('sk-typed-secret');
    }
  });
});
