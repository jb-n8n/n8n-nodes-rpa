import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { CODE_WORKFLOW_GUIDANCE, GUIDANCE, NO_TOTP_SECRET_GUIDANCE } from '../nodes/Playwright/errors.js';
import { NO_MODEL } from '../nodes/Playwright/operations/common.js';
import { USE_CASE_WORDS } from 'n8n-rpa-engine';
import { NodeHelpers, NodeOperationError, type IDataObject, type INodeExecutionData, type INodeProperties, type INodePropertyOptions } from 'n8n-workflow';
import * as real from 'n8n-rpa-engine';
import type { AdoptInput, AdoptResult, Draft, ImportResult, Script } from 'n8n-rpa-engine';
import { expectLinear } from '../../engine/test/timing.js';
import { zip } from '../../engine/test/zip-fixtures.js';
import { OPERATIONS } from '../nodes/Playwright/description/index.js';
import { nodeInputs, nodeOutputs } from '../nodes/Playwright/description/io.js';
import type { Engine } from '../nodes/Playwright/engine.js';
import { resetGuardsForTests } from '../nodes/Playwright/guard.js';
import { memoryGuardStore } from '../nodes/Playwright/guard-store.js';
import {
  executeImportSteps, IMPORT_NEEDS_START, MAX_IMPORT_BYTES, NOT_TRIED_CANCELLED, SOURCE_UNKNOWN, STEPS_WITHHELD, withReplayVariableHint,
} from '../nodes/Playwright/operations/importSteps.js';
import { executeSignSteps } from '../nodes/Playwright/operations/signSteps.js';
import { BY_POSITION, BY_ROW, fullSafetyFlags, reviewSteps } from '../nodes/Playwright/format.js';
import { repairedStepsJson } from '../nodes/Playwright/output.js';
import type { WorkflowJson } from '../nodes/Playwright/import/workflow.js';
import { DISPATCH, Playwright } from '../nodes/Playwright/Playwright.node.js';
import { fakeEngine } from './fake-engine.js';
import { credentialsV2, nodeContext, SITE_LOGIN_ID, signStepsParams, siteLoginData } from './feed-fixtures.js';
import { SECRETS } from './fixtures.js';
import type { Harness } from './harness.js';

/** A review entry as the page shows it: the sentence, then the author's description under the page's own label. */
const line = (r: { text: string; describedAs?: string }) => (r.describedAs === undefined ? r.text : `${r.text} (described differently as: ${r.describedAs})`);

afterEach(() => resetGuardsForTests());

// Golden strings are written out here on purpose (tests assert them verbatim, not through the constants).
const FILE_TOO_LARGE = 'The file is larger than 20 MiB, so it was not read.';
const TEXT_TOO_LARGE = 'Recording or Code is larger than 20 MiB, so it was not read.';
const NAME_REQUIRED = 'Name is required: it names the imported steps.';
const NAME_EQUALS = 'Name must not start with "=".';
const CDP_DOWNLOAD =
  'Downloads need the Browser Server or Local Browser mode: a Chrome DevTools Protocol (CDP) connection cannot read downloaded files. Pick an RPA Browser credential in Browser Server mode for this node.';

const SITE = { url: 'https://erp.example.com', host: 'erp.example.com' };
const ENGINE_FIXTURES = new URL('../../engine/test/fixtures/import/', import.meta.url);
const CHROME = readFileSync(new URL('chrome-sap-export.json', ENGINE_FIXTURES), 'utf8').split('http://localhost:8080').join(SITE.url);
const BROWSER = { mode: 'local', headless: true };
const CREDS = { playwrightBrowserApi: BROWSER, playwrightSiteLoginApi: siteLoginData(SITE) };
const VARIABLES = { values: [{ name: 'company', value: '1000' }, { name: 'from', value: '2026-09-01' }, { name: 'to', value: '2026-09-30' }] };
const EXPECTED_FILE = { file: { fileType: ['csv'], namePattern: '^LINEITEMS_1000_', requiredColumns: 'Document, Amount', minRows: 1 } };
const SEPTEMBER = 'LINEITEMS_1000_2026-09-01_2026-09-30.csv';

function params(over: Record<string, unknown> = {}, options: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operation: 'importSteps', source: 'chrome', inputFrom: 'binary', binaryPropertyName: 'data', stepsName: 'sap-export', startUrl: '', aiRepair: false, goal: '',
    idPattern: '', expectedFile: EXPECTED_FILE, options: { variables: VARIABLES, saveTrace: 'never', ...options }, ...over,
  };
}
const fileItem = (data: Buffer | string, fileName = 'recording.json', mimeType = 'application/json'): INodeExecutionData => {
  const bytes = Buffer.from(data);
  return { json: {}, binary: { data: { data: bytes.toString('base64'), mimeType, fileName, bytes: bytes.length } } };
};

// ---- the UiPath fixture project, zipped as a user would upload it ----
const UIPATH_DIR = fileURLToPath(new URL('uipath-sap-report/', ENGINE_FIXTURES));
function projectZip(): Buffer {
  const entries: { name: string; raw: Buffer; usize: number }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else {
        const data = readFileSync(path);
        entries.push({ name: `SAP Line Item Report/${relative(UIPATH_DIR, path).split('\\').join('/')}`, raw: deflateRawSync(data), usize: data.length });
      }
    }
  };
  walk(UIPATH_DIR);
  return zip(entries);
}

type ImportEngine = Engine & { readonly adoptions: AdoptInput[]; readonly imports: Parameters<Engine['importSource']>[] };

/**
 * The real engine's pure functions (importSource included), with adoptDraft scripted and runTask and openSession
 * refused: no browser opens. `importSource` may be replaced to return hand-built drafts (several UiPath sequences).
 */
function importEngine(
  adopt: (input: AdoptInput, call: number) => AdoptResult | Promise<AdoptResult>,
  importSource?: (...args: Parameters<Engine['importSource']>) => ImportResult,
): ImportEngine {
  const adoptions: AdoptInput[] = [];
  const imports: Parameters<Engine['importSource']>[] = [];
  const base = fakeEngine(() => {
    throw new Error('Import Steps never calls runTask');
  });
  return Object.assign(base, {
    adoptions,
    imports,
    importSource: (...args: Parameters<Engine['importSource']>) => {
      imports.push(args);
      return (importSource ?? real.importSource)(...args);
    },
    adoptDraft: async (input: AdoptInput) => {
      adoptions.push(input);
      return adopt(input, adoptions.length - 1);
    },
  });
}

/** What adoptDraft returns for a clean import: the draft proved as version 1 by the real proposal builder (adopt.ts, script lane). */
function proved(input: AdoptInput, over: { lane?: 'script' | 'agent'; llmCalls?: number } = {}): AdoptResult {
  const script: Script = { ...input.draft, version: 1 };
  const download = script.steps.some((s) => 'download' in s);
  const prove = {
    ok: true, rows: [], total: null, reasons: [], diff: { missing: [], extra: [] }, policyViolation: false, readPosts: [],
    ...(download ? { file: { fileName: SEPTEMBER, mimeType: 'text/csv', bytes: 2048, columns: ['Document', 'Amount'], rows: 12 } } : {}),
  };
  const masker = real.createMasker([input.secrets?.username, input.secrets?.password, input.secrets?.totpSecret]);
  const proposal = real.buildProposal({
    script, prove, masker, afterScreenshot: Buffer.from('after-png'),
    safetyFlags: real.validateScript(script, { policy: input.policy, secrets: input.secrets, mode: 'proposal' }).safetyFlags,
  });
  return { ok: true, lane: over.lane ?? 'script', proposal, digest: real.proposalDigest(proposal), llmCalls: over.llmCalls ?? 0, durationMs: 1000 };
}
const adoptFailure = (code: Extract<AdoptResult, { ok: false }>['code'], message: string, over: Partial<Extract<AdoptResult, { ok: false }>> = {}): AdoptResult => ({
  ok: false, code, message, violations: [], log: [], blockedRequests: [], durationMs: 900, lane: 'script', ...over,
});
const NOT_ADOPTABLE = real.importCannotProve('take 1 screenshot and save 1 PDF', 'a replay cannot prove a PDF or read step (step 4)');

/** The Chrome fixture's draft, renamed: hand-built UiPath drafts reuse its steps. */
function chromeDraft(name: string): Draft {
  const r = real.importSource('chrome', CHROME, {
    name, hasSiteLogin: true, secrets: SECRETS, vars: { company: '1000', from: '2026-09-01', to: '2026-09-30' },
    download: { mime: ['text/csv'], check: { name: '^LINEITEMS_1000_' } },
  });
  const draft = r.drafts[0];
  if (!draft) throw new Error('the Chrome fixture gave no draft');
  return draft;
}
/** A UiPath import of `n` browser sequences: drafts `sap-report-1` … `sap-report-n` and the flow around them. */
function uipathResult(n: number, report: Partial<ImportResult['report']> = {}): () => ImportResult {
  return () => ({
    drafts: Array.from({ length: n }, (_, k) => chromeDraft(`sap-report-${k + 1}`)),
    report: { source: 'uipath', steps: 9 * n, items: [], ...report },
    flow: { name: 'SAP Report', nodes: Array.from({ length: n }, (_, k) => ({ kind: 'browser' as const, sequence: k + 1, displayName: `Use Browser ${k + 1}` })) },
  });
}

/** A trace zip as the engine's trace scrubber reads it (the hand-built zip, with the end record's per-disk entry count set too). */
function traceZip(entries: Record<string, string>): Buffer {
  const out = zip(Object.entries(entries).map(([name, text]) => ({ name, raw: deflateRawSync(Buffer.from(text)), usize: Buffer.byteLength(text) })));
  out.writeUInt16LE(Object.keys(entries).length, out.length - 14);
  return out;
}
/** The entries of a zip the engine wrote (local headers carry the sizes): name → text. */
function unzipTexts(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at + 30 <= data.length && data.readUInt32LE(at) === 0x04034b50) {
    const method = data.readUInt16LE(at + 8);
    const size = data.readUInt32LE(at + 18);
    const nameLength = data.readUInt16LE(at + 26);
    const extra = data.readUInt16LE(at + 28);
    const name = data.subarray(at + 30, at + 30 + nameLength).toString('utf8');
    const start = at + 30 + nameLength + extra;
    const raw = data.subarray(start, start + size);
    out[name] = (method === 8 ? inflateRawSync(raw) : raw).toString('utf8');
    at = start + size;
  }
  return out;
}
const binaryText = (item: INodeExecutionData, key: string) => Buffer.from(String(item.binary?.[key]?.data), 'base64');

interface RunOptions {
  params?: Record<string, unknown>;
  rawParameters?: Record<string, unknown>;
  items?: INodeExecutionData[];
  credentials?: Record<string, IDataObject>;
  model?: unknown;
  continueOnFail?: boolean;
  binaryFileSizes?: Record<string, number>;
}
function context(o: RunOptions = {}): Harness {
  return nodeContext({
    params: o.params ?? params(), ...(o.rawParameters ? { rawParameters: o.rawParameters } : {}), items: o.items ?? [fileItem(CHROME)],
    credentials: (o.credentials ?? CREDS) as never, model: o.model, continueOnFail: o.continueOnFail ?? true, binaryFileSizes: o.binaryFileSizes,
  }) as Harness;
}
const run = (engine: Engine, o: RunOptions = {}, ctx: Harness = context(o)) => executeImportSteps(ctx, engine, { executionsMode: 'regular' });
const details = (item: INodeExecutionData) => item.json.details as IDataObject;
const drafts = (item: INodeExecutionData) => item.json.drafts as IDataObject[];

describe('Import Steps: the description', () => {
  const d = new Playwright().description;
  // Runs On and Share Login Breaker Across Workers are Run Steps' and Import Steps' alike (runs-on.test.ts).
  const own = d.properties.filter((p) => !['options', 'runsOn', 'shareAcrossWorkers'].includes(p.name) && p.displayOptions?.show?.operation?.includes('importSteps'));
  const field = (name: string): INodeProperties => {
    const p = own.find((x) => x.name === name);
    if (!p) throw new Error(`no Import Steps field "${name}"`);
    return p;
  };
  const optionsFor = (op: string) =>
    ((d.properties.find((p) => p.name === 'options')?.options ?? []) as INodeProperties[]).filter((o) => o.displayOptions?.show?.['/operation']?.includes(op));

  it('Import Steps shows its fields only for importSteps', () => {
    expect(own.map((p) => p.name)).toEqual([
      'importNotice', 'source', 'inputFrom', 'binaryPropertyName', 'sourceText', 'stepsName', 'startUrl', 'aiRepair', 'goal', 'idPattern', 'expectedFile',
    ]);
    for (const p of own) expect(p.displayOptions?.show?.operation, p.name).toEqual(['importSteps']);
    expect((field('source').options as INodePropertyOptions[]).map((o) => [o.name, o.value])).toEqual([
      ['Work It Out From the File', 'auto'], ['Chrome Recorder (JSON)', 'chrome'], ['Playwright Code (JavaScript or TypeScript)', 'playwright'], ['UiPath Project (ZIP or XAML)', 'uipath'],
      ['Step Document (JSON)', 'steps'], ['RPA Recording', 'recording'],
    ]);
    expect(field('source').default).toBe('chrome');
    // A UiPath project and an RPA recording are always a file.
    expect(field('inputFrom')).toMatchObject({ default: 'binary', displayOptions: { show: { operation: ['importSteps'] }, hide: { source: ['uipath', 'recording'] } } });
    expect((field('inputFrom').options as INodePropertyOptions[]).map((o) => [o.name, o.value])).toEqual([['Binary File', 'binary'], ['Text', 'text']]);
    expect(field('binaryPropertyName')).toMatchObject({ displayName: 'Input Binary Field', default: 'data', displayOptions: { hide: { inputFrom: ['text'] } } });
    expect(field('sourceText')).toMatchObject({
      displayName: 'Recording or Code', typeOptions: { rows: 10 }, displayOptions: { show: { operation: ['importSteps'], inputFrom: ['text'] }, hide: { source: ['uipath', 'recording'] } },
    });
    expect(field('stepsName')).toMatchObject({ displayName: 'Name', required: true, default: '' });
    expect(field('aiRepair')).toMatchObject({ displayName: 'AI Repair', type: 'boolean', default: true });
    expect(field('goal').displayOptions?.show).toEqual({ operation: ['importSteps'], aiRepair: [true] });
    expect(field('idPattern').displayName).toBe('ID Pattern (Regex)');
    const file = field('expectedFile');
    expect(file.displayName).toBe('Expected File (First Version)');
    // A step document's download steps carry their own checks; a recording's Save dialog gives its expectFile step.
    expect(file.displayOptions).toEqual({ show: { operation: ['importSteps'] }, hide: { source: ['steps', 'recording'] } });
    expect((file.options as { values: INodeProperties[] }[])[0].values.map((v) => v.displayName)).toEqual([
      'File Type', 'File Name Pattern (Regex)', 'Minimum Size (Bytes)', 'Required Columns', 'Minimum Rows',
    ]);
    expect(optionsFor('importSteps').map((o) => o.name)).toEqual([
      'timeout', 'maxSeconds', 'viewport', 'allowedHosts', 'allowPrivateNetwork', 'variables', 'codeWorkflowId', 'codeTimeout', 'approvedStepsWorkflowId', 'version', 'tryOnly', 'signInsPerHour', 'approvedBeforeHandOver', 'importFormName', 'importFormAddress', 'handOverAccounts', 'handOverPool', 'breakerResetKey', 'saveTrace', 'maxItems',
    ]);
    // Credentials: the browser, the Site Login and its Redis guard store; then the verify credential, the desktop runner and
    // RPA Control, which the import only passes on to the workflow file (it never reads them, and never passes on the signing key).
    expect((d.credentials ?? []).filter((c) => NodeHelpers.displayParameter({ operation: 'importSteps' }, c, null, d)).map((c) => c.name)).toEqual([
      'playwrightBrowserApi', 'playwrightSiteLoginApi', 'playwrightRedisApi', 'rpaStepVerifyApi', 'rpaDesktopRunnerApi', 'rpaControlApi',
    ]);
    // List Machines closes the menu (docs/reference/operations.md): Import Steps is found by its value.
    expect((OPERATIONS.options as INodePropertyOptions[]).find((o) => o.value === 'importSteps')).toEqual({
      name: 'Import Steps', value: 'importSteps', action: 'Import steps from a recording, code or a UiPath bot',
      description: 'Advanced: turn a Chrome Recorder export, Playwright code, a UiPath project, an RPA recording or a step document into steps for approval',
    });
    expect(Object.keys(DISPATCH)).toContain('importSteps');
  });

  it('one Max Seconds for every browser operation; Import Steps\' notice says that an import can take about twice it', () => {
    const maxSeconds = optionsFor('importSteps').filter((o) => o.name === 'maxSeconds');
    expect(maxSeconds).toHaveLength(1);
    expect(maxSeconds[0]).toMatchObject({ default: 180, typeOptions: { minValue: 10, maxValue: 600 } });
    for (const op of ['importSteps', 'runSteps', 'screenshot', 'download']) {
      const other = optionsFor(op).filter((o) => o.name === 'maxSeconds');
      expect(other, op).toHaveLength(1);
      expect(other[0].description, op).toBe('One deadline for the whole run, AI repair and proof included');
    }
    const notice = field('importNotice').displayName;
    for (const text of ['no form submissions or writes; Requests That Only Read still pass', 'about twice Options → Max Seconds',
      'On sites with an authenticator code, the import needs either the TOTP Secret in the Site Login or Options → One-Time Code Workflow, and Max Seconds must leave room for up to a 30 s wait.']) expect(notice, text).toContain(text);
  });

  it('Import Steps offers One-Time Code Workflow and Code Timeout', () => {
    const wf = optionsFor('importSteps').find((o) => o.name === 'codeWorkflowId');
    const timeout = optionsFor('importSteps').find((o) => o.name === 'codeTimeout');
    // The same entries as Run Steps: the same names, help, limits and rules. Run Steps' own is hidden on a desktop node;
    // Import Steps' shows whatever its Runs On.
    const but = (o: INodeProperties | undefined) => ({ ...o, displayOptions: undefined });
    expect(but(wf)).toEqual(but(optionsFor('runSteps').find((o) => o.name === 'codeWorkflowId')));
    expect(but(timeout)).toEqual(but(optionsFor('runSteps').find((o) => o.name === 'codeTimeout')));
    expect(wf).toMatchObject({ displayName: 'One-Time Code Workflow', type: 'workflowSelector', default: '' });
    for (const o of [wf, timeout]) expect(o?.displayOptions).toEqual({ show: { '/operation': ['importSteps'] } });
    expect(timeout).toMatchObject({ displayName: 'Code Timeout (Seconds)', type: 'number', default: 120, typeOptions: { minValue: 1, maxValue: 300 } });
  });

  it('has the Model input when AI Repair is on (its default) and always both outputs', () => {
    const MAIN = { type: 'main', displayName: '' };
    const MODEL = { type: 'ai_languageModel', displayName: 'Model', maxConnections: 1, required: false };
    const OUTS = [{ type: 'main', displayName: 'Data' }, { type: 'main', displayName: 'Repaired Steps' }];
    expect(nodeInputs('importSteps', true)).toEqual([MAIN, MODEL]);
    expect(nodeInputs('importSteps', undefined)).toEqual([MAIN, MODEL]);
    expect(nodeInputs('importSteps', '={{ $json.repair }}')).toEqual([MAIN, MODEL]);
    expect(nodeInputs('importSteps', false)).toEqual([MAIN]);
    for (const aiRepair of [true, false, undefined]) expect(nodeOutputs('importSteps', aiRepair)).toEqual(OUTS);
  });

  it('the description has no use-case words and names Playwright only as the code source', () => {
    const texts: string[] = [];
    const visit = (item: unknown): void => {
      if (typeof item !== 'object' || item === null) return;
      const o = item as Record<string, unknown>;
      for (const key of ['displayName', 'name', 'description', 'hint', 'placeholder', 'action']) if (typeof o[key] === 'string') texts.push(o[key] as string);
      for (const key of ['options', 'values']) if (Array.isArray(o[key])) (o[key] as unknown[]).forEach(visit);
    };
    [...own, ...optionsFor('importSteps'), (OPERATIONS.options as INodePropertyOptions[]).find((o) => o.value === 'importSteps')].forEach(visit);
    for (const t of texts) expect(t, t).not.toMatch(USE_CASE_WORDS);
    expect(texts.filter((t) => /playwright/i.test(t))).toEqual([
      'Playwright Code (JavaScript or TypeScript)',
      'Advanced: turn a Chrome Recorder export, Playwright code, a UiPath project, an RPA recording or a step document into steps for approval',
    ]);
  });
});

describe('Import Steps: execution', () => {
  it('the Chrome source from a binary emits a Repaired Steps item and a report', async () => {
    const engine = importEngine((input) => proved(input));
    const out = await run(engine);
    expect(out).toHaveLength(2);
    const [data, repaired] = out;

    // The import: the file's bytes, the Expected File through Run Steps' helper, the Site Login's secrets and the variables.
    const [source, bytes, opts] = engine.imports[0];
    expect(source).toBe('chrome');
    expect(Buffer.isBuffer(bytes) && bytes.toString('utf8')).toBe(CHROME);
    expect(opts).toEqual({
      name: 'sap-export', hasSiteLogin: true, secrets: SECRETS, vars: { company: '1000', from: '2026-09-01', to: '2026-09-30' },
      download: { mime: ['text/csv'], check: { name: '^LINEITEMS_1000_', columns: ['Document', 'Amount'], minRows: 1 } },
    });

    // The adoption: the draft with the Site Login's policy and secrets, no model (AI Repair off), no ID Pattern.
    expect(engine.adoptions).toHaveLength(1);
    const input = engine.adoptions[0];
    expect(input.draft.name).toBe('sap-export');
    expect(input.draft.steps.some((s) => 'download' in s && s.download.check?.name === '^LINEITEMS_1000_')).toBe(true);
    expect(input.policy).toMatchObject({ startUrl: `${SITE.url}/acme/login`, navHosts: [SITE.host], writeMode: 'fatal', allowPrivateNetwork: false });
    expect(input).toMatchObject({ secrets: SECRETS, vars: { company: '1000', from: '2026-09-01', to: '2026-09-30' }, budgetMs: 180_000, saveTrace: 'never', endpoint: { mode: 'local' } });
    expect(input.output).toBeUndefined();
    expect(input.repair).toBeUndefined();
    expect(input).not.toHaveProperty('trust');
    expect(JSON.stringify(input.draft)).not.toContain(SECRETS.password);

    // Repaired Steps: exactly the item Run Steps emits for the same proposal, with what the import left out, plus its steps
    // as the review page lists them (shown only) and the Site Login they were imported with (by id and name).
    expect(repaired).toHaveLength(1);
    const proposal = (await proved(input)) as Extract<AdoptResult, { ok: true }>;
    const leftOut = (data[0].json.report as { items: { kind: string; at: string; what: string; reason: string }[] }).items
      .filter((i) => i.kind === 'untranslated' || (i.kind === 'dropped' && !(i as { notNeeded?: true }).notNeeded)).map((i) => `${i.at}, ${i.what}: ${i.reason}`);
    expect(repaired[0].json).toEqual({
      ...repairedStepsJson(engine, { ...proposal.proposal, leftOut }, 'after'), reviewSteps: reviewSteps(proposal.proposal.steps.steps, { desktop: false, shownUrl: real.shownUrl }),
      siteLogin: { id: SITE_LOGIN_ID, name: 'playwrightSiteLoginApi credential' },
    });
    expect(repaired[0].json).toMatchObject({ name: 'sap-export', baseVersion: null, version: 1 });
    expect(repaired[0].binary?.after).toMatchObject({ mimeType: 'image/png', fileName: 'after-v1.png' });
    expect(repaired[0].pairedItem).toEqual([{ item: 0 }]);

    // Data: the report and the draft, adopted.
    expect(data).toHaveLength(1);
    expect(data[0].json.error).toBeUndefined();
    expect(data[0].json.report).toMatchObject({ source: 'chrome', steps: 9 });
    expect((data[0].json.report as { items: { kind: string }[] }).items.some((i) => i.kind === 'secret')).toBe(true);
    expect(drafts(data[0])).toEqual([{ name: 'sap-export', steps: JSON.parse(JSON.stringify(input.draft)), adopted: true }]);
    // Every import with steps comes with the workflow around them: here one browser pair, by the draft's name.
    expect(data[0].json.workflowName).toBe('sap-export (imported from a Chrome recording)');
    expect(Object.keys(data[0].binary ?? {})).toEqual(['workflow']);
    expect(data[0].binary?.workflow).toMatchObject({ mimeType: 'application/json', fileName: 'sap-export.workflow.json' });
    expect(data[0].pairedItem).toEqual([{ item: 0 }]);
  });

  it('reads the recording from Text, and a binary from a property other than data', async () => {
    const fromText = importEngine((input) => proved(input));
    const [, repaired] = await run(fromText, { params: params({ inputFrom: 'text', sourceText: CHROME }), items: [{ json: {} }] });
    expect(repaired).toHaveLength(1);
    expect(fromText.imports[0][1]).toBe(CHROME);

    const fromField = importEngine((input) => proved(input));
    const item = fileItem(CHROME);
    const [, other] = await run(fromField, { params: params({ binaryPropertyName: 'recording' }), items: [{ json: {}, binary: { recording: item.binary!.data } }] });
    expect(other).toHaveLength(1);

    const missing = importEngine((input) => proved(input));
    const [data] = await run(missing, { params: params({ binaryPropertyName: 'recording' }) });
    expect(String(data[0].json.error)).toContain("binary file 'recording'");
    expect(details(data[0])).toMatchObject({ configError: true });
    expect(missing.imports).toHaveLength(0);
  });

  it('a UiPath project emits one Repaired Steps item per sequence and the workflow binary', async () => {
    let inFlight = 0;
    let most = 0;
    const engine = importEngine(async (input) => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return proved(input);
    }, uipathResult(2));
    const [data, repaired] = await run(engine, { params: params({ source: 'uipath', stepsName: 'sap-report' }), items: [fileItem('PK', 'bot.zip', 'application/zip')] });
    expect(most).toBe(1); // one adoption at a time
    expect(engine.adoptions.map((a) => a.draft.name)).toEqual(['sap-report-1', 'sap-report-2']);
    expect(repaired.map((r) => r.json.name)).toEqual(['sap-report-1', 'sap-report-2']);
    expect(drafts(data[0]).map((x) => [x.name, x.adopted])).toEqual([['sap-report-1', true], ['sap-report-2', true]]);
    expect(data[0].json.workflowName).toBe('sap-report (imported from UiPath)');
    const file = data[0].binary?.workflow;
    expect(file).toMatchObject({ mimeType: 'application/json', fileName: 'sap-report.workflow.json' });
    const workflow = JSON.parse(Buffer.from(String(file?.data), 'base64').toString('utf8')) as { name: string; nodes: { name: string }[] };
    expect(workflow.name).toBe('sap-report (imported from UiPath)');
    expect(workflow.nodes.map((n) => n.name)).toContain('sap-report-2');
  });

  it('the UiPath fixture project, uploaded as a zip, adopts its browser sequence and returns the workflow', async () => {
    const engine = importEngine((input) => proved(input));
    const [data, repaired] = await run(engine, { params: params({ source: 'uipath', stepsName: 'sap-report' }), items: [fileItem(projectZip(), 'SAP.zip', 'application/zip')] });
    expect(engine.imports[0][0]).toBe('uipath');
    expect(repaired.map((r) => r.json.name)).toEqual(['sap-report-1']);
    expect((data[0].json.report as { source: string }).source).toBe('uipath');
    expect(data[0].binary?.workflow).toMatchObject({ mimeType: 'application/json', fileName: 'sap-report.workflow.json' });
  });

  it('the generated workflow\'s Run steps has Allow Private Network on exactly when the import had it on; an expression there is refused', async () => {
    const runNode = async (options: Record<string, unknown>) => {
      const engine = importEngine((input) => proved(input));
      const [data] = await run(engine, { params: params({}, options) });
      expect(data[0].json.error).toBeUndefined();
      const wf = JSON.parse(binaryText(data[0], 'workflow').toString('utf8')) as { nodes: { type: string; parameters: { operation?: string; options?: IDataObject }; notes?: string }[] };
      const runs = wf.nodes.filter((n) => n.parameters.operation === 'runSteps');
      expect(runs).toHaveLength(1);
      return runs[0];
    };
    const on = await runNode({ allowPrivateNetwork: true });
    expect(on.parameters.options?.allowPrivateNetwork).toBe(true);
    expect(on.notes).toContain('Options → Allow Private Network is on because the import had it on');
    for (const options of [{ allowPrivateNetwork: false }, {}]) {
      const off = await runNode(options);
      expect(off.parameters.options, JSON.stringify(options)).not.toHaveProperty('allowPrivateNetwork');
      expect(off.notes).toContain('For a site on your own network, turn on Options → Allow Private Network here.');
    }
    // Import Steps reads it as a literal, as Run Steps does: an expression stops the item before anything is imported.
    const engine = importEngine((input) => proved(input));
    const p = params({}, { allowPrivateNetwork: '={{ true }}' });
    const [refused] = await run(engine, { params: { ...p, options: { ...(p.options as IDataObject), allowPrivateNetwork: true } }, rawParameters: p });
    expect(String(refused[0].json.error)).toContain('Allow Private Network');
    expect(engine.imports).toHaveLength(0);
  });

  describe('a very large UiPath project gives bounded outputs', () => {
    const NS = 'xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:ui="http://schemas.uipath.com/workflow/activities" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"';
    const xaml = (cls: string, body: string) => `<Activity x:Class="${cls}" ${NS}><Sequence DisplayName="${cls}">${body}</Sequence></Activity>`;
    const entry = (name: string, text: string) => {
      const data = Buffer.from(text, 'utf8');
      return { name, raw: deflateRawSync(data), usize: data.length };
    };
    const MIB = 1024 * 1024;
    /** The node's import of one file, as an n8n execution runs it: what the time checks measure. */
    const importOnce = (file: Buffer, fileName: string) =>
      run(importEngine((input) => proved(input)), { params: params({ source: 'uipath', stepsName: 'big-bot' }), items: [fileItem(file, fileName, 'application/zip')] });
    async function importBig(file: Buffer, fileName: string) {
      const [data, repaired] = await importOnce(file, fileName);
      const json = JSON.stringify(data[0].json);
      const workflow = binaryText(data[0], 'workflow');
      return { data, repaired, jsonBytes: Buffer.byteLength(json, 'utf8'), workflowBytes: workflow.length, workflow: JSON.parse(workflow.toString('utf8')) as { nodes: { name: string; parameters: { content?: string } }[] } };
    }

    /** 8 workflows of `per` untranslated activities each, invoked from Main.xaml. */
    const project = (per: number) => {
      const files = Array.from({ length: 8 }, (_, w) =>
        entry(`P${w}.xaml`, xaml(`P${w}`, Array.from({ length: per }, (_, i) => `<ui:MysteryActivity DisplayName="Mystery ${w}-${i}" />`).join(''))));
      const main = entry('Main.xaml', xaml('Main', Array.from({ length: 8 }, (_, w) => `<ui:InvokeWorkflowFile DisplayName="Invoke P${w}" WorkflowFileName="P${w}.xaml" />`).join('')));
      return zip([main, ...files]);
    };

    /** CPU ms of the node's import at the full sizes below: about 900 (8 x 24,000) and 200 (20,000 Ifs) today. */
    const IMPORT_CPU_MS = { project: 9000, ifs: 2000 };

    it('8 workflows of 24,000 untranslated activities: a Data item and a workflow file each under 1 MiB, a clear report, in time linear in the size', async () => {
      const PER = 24_000;
      const { data, repaired, jsonBytes, workflowBytes, workflow } = await importBig(project(PER), 'big.zip');
      expect(data[0].json.error).toBeUndefined();
      expect(repaired).toEqual([]);
      const items = (data[0].json.report as { items: { at: string; kind: string; what: string; reason: string }[] }).items;
      expect(items).toHaveLength(501);
      expect(items).toContainEqual(expect.objectContaining({ at: '', what: 'Browser steps' }));
      const shown = items.filter((i) => i.what.startsWith('Mystery ')).length;
      expect(items.at(-1)).toMatchObject({ kind: 'untranslated', what: `…and ${(8 * PER - shown).toLocaleString('en-US')} more not translated` });
      expect(jsonBytes).toBeLessThan(MIB);
      expect(workflowBytes).toBeLessThan(MIB);
      expect(workflow.nodes.length).toBeLessThanOrEqual(510);
      const more = workflow.nodes.find((n) => / more activities$/.test(n.name));
      expect(more?.parameters.content).toContain('more activities: see the report.');
      const g = await expectLinear(project, (file) => importOnce(file, 'big.zip'), PER, IMPORT_CPU_MS.project);
      process.stdout.write(`[bounded outputs] 8x24k: Data item ${jsonBytes} B, workflow file ${workflowBytes} B, ${Math.round(g.largeMs)} ms of CPU (8x1.5k: ${Math.round(g.smallMs)} ms)\n`);
    });

    it('one XAML with 20,000 Ifs stays bounded', async () => {
      const ifs = (n: number) => Buffer.from(xaml('Main', Array.from({ length: n }, (_, i) => `<If Condition="[n &gt; ${i}]" DisplayName="If ${i}"><If.Then><ui:MysteryActivity DisplayName="Inside ${i}" /></If.Then></If>`).join('')));
      const { data, jsonBytes, workflowBytes, workflow } = await importBig(ifs(20_000), 'Main.xaml');
      expect(data[0].json.error).toBeUndefined();
      expect((data[0].json.report as { items: unknown[] }).items).toHaveLength(501);
      expect(jsonBytes).toBeLessThan(MIB);
      expect(workflowBytes).toBeLessThan(MIB);
      expect(workflow.nodes.length).toBeLessThanOrEqual(510);
      expect(workflow.nodes.some((n) => / more activities$/.test(n.name))).toBe(true);
      const g = await expectLinear(ifs, (file) => importOnce(file, 'Main.xaml'), 20_000, IMPORT_CPU_MS.ifs);
      process.stdout.write(`[bounded outputs] 20k Ifs: Data item ${jsonBytes} B, workflow file ${workflowBytes} B, ${Math.round(g.largeMs)} ms of CPU (1.25k: ${Math.round(g.smallMs)} ms)\n`);
    });
  });

  it('clamps Max Seconds to 600 for an import, as Run Steps does', async () => {
    const engine = importEngine((input) => proved(input));
    await run(engine, { params: params({}, { maxSeconds: 999 }) });
    expect(engine.adoptions[0]).toMatchObject({ budgetMs: 600_000 });
  });
  it('a non-adoptable draft goes to Data with adopted false and no Repaired Steps', async () => {
    const engine = importEngine(() => adoptFailure('policy_violation', NOT_ADOPTABLE, { adoptable: false, configError: true }));
    const [data, repaired] = await run(engine, { continueOnFail: false });
    expect(repaired).toEqual([]);
    expect(data).toHaveLength(1);
    expect(data[0].json.error).toBeUndefined();
    expect(drafts(data[0])).toEqual([{ name: 'sap-export', steps: expect.any(Object), adopted: false, code: 'policy_violation', reason: NOT_ADOPTABLE }]);
    expect(data[0].json.report).toMatchObject({ source: 'chrome' });
  });

  it('a draft that fails adoption is an error item with the report; without continue-on-fail it throws', async () => {
    const drift = () => adoptFailure('drift_detected', 'No element found for Visible Text "Line Item Report"', { transcript: [], agentLog: [] });
    const engine = importEngine(drift);
    const [data, repaired] = await run(engine);
    expect(repaired).toEqual([]);
    expect(data[0].json.error).toBe('drift_detected: No element found for Visible Text "Line Item Report"');
    // The guidance and who acts on it (the agent entry's answer): the error catalogue's.
    expect(details(data[0])).toMatchObject({ code: 'drift_detected', configError: false, name: 'sap-export', guidance: GUIDANCE.drift_detected, decidedBy: 'agent' });
    expect(details(data[0]).report).toMatchObject({ source: 'chrome' });
    expect((details(data[0]).drafts as IDataObject[])[0]).toMatchObject({ name: 'sap-export', adopted: false, code: 'drift_detected' });
    await expect(run(importEngine(drift), { continueOnFail: false })).rejects.toThrow(NodeOperationError);
    await expect(run(importEngine(drift), { continueOnFail: false })).rejects.toThrow('drift_detected: No element found');
  });

  it('nothing imported is an error item carrying the report', async () => {
    const engine = importEngine((input) => proved(input));
    const [data] = await run(engine, { items: [fileItem('{ not json')] });
    expect(String(data[0].json.error)).toMatch(/^Nothing was imported: /);
    expect(details(data[0]).report).toMatchObject({ source: 'chrome' });
    expect(engine.adoptions).toHaveLength(0);
  });

  it('an imported item signs with Sign Steps, and a tampered one is refused', async () => {
    const engine = importEngine((input) => proved(input));
    const [, repaired] = await run(engine);
    const sign = async (json: IDataObject) => {
      const p = signStepsParams();
      const [out] = await executeSignSteps(nodeContext({ params: p, rawParameters: p, items: [{ json }], credentials: credentialsV2(SITE), continueOnFail: true }), engine);
      return out[0].json;
    };
    // Unchanged, exactly as it left Import Steps: digest, change list, evidence and file evidence all pass.
    const record = await sign(repaired[0].json);
    expect(record).toMatchObject({ name: 'sap-export', version: 1, status: 'active', approvedBy: 'approver@example.com' });
    expect(String(record.signature)).toMatch(/^pw3\.approvals-test\./);
    expect(JSON.parse(String(record.steps))).toEqual(repaired[0].json.steps);

    // A step changed after review, with the hash recomputed: the digest no longer matches.
    const steps = structuredClone(repaired[0].json.steps) as unknown as Script;
    const at = steps.steps.findIndex((s) => 'click' in s);
    steps.steps[at] = { ...steps.steps[at], intent: 'Click Delete all' } as Script['steps'][number];
    const tampered = await sign({ ...repaired[0].json, steps: steps as unknown as IDataObject, hash: real.scriptHash(steps) });
    expect(String(tampered.error)).toMatch(/^Sign Steps refused: /);
    expect(String(tampered.error)).toContain('the repaired steps changed after they were reviewed');
    expect(tampered).not.toHaveProperty('signature');

    // The steps shown for approval (reviewSteps, shown only, outside the digest) must be those the steps give.
    const REFUSED = 'Sign Steps refused: the steps shown for approval are not the steps to sign: import the steps again';
    const shown = repaired[0].json.reviewSteps as { text: string; marks: string[] }[];
    const forged = await sign({ ...repaired[0].json, reviewSteps: shown.map((r) => (r.text.startsWith('Type into') ? { ...r, text: 'Type into From: "2026-01-01"' } : r)) as unknown as IDataObject[] });
    expect(forged.error).toBe(REFUSED);
    expect(forged).not.toHaveProperty('signature');
    expect((await sign({ ...repaired[0].json, reviewSteps: shown.slice(0, -1) as unknown as IDataObject[] })).error).toBe(REFUSED);
    expect((await sign({ ...repaired[0].json, reviewSteps: 'Click Save' })).error).toBe(REFUSED);
    const { reviewSteps: _r, ...older } = repaired[0].json;
    expect(await sign(older)).toMatchObject({ status: 'active' });
  });

  it('files over 20 MiB are a configuration error', async () => {
    expect(MAX_IMPORT_BYTES).toBe(20 * 1024 * 1024);
    const big = MAX_IMPORT_BYTES + 1;
    // The size n8n recorded: refused before the file is read.
    const engine = importEngine((input) => proved(input));
    const sized = context({ items: [{ json: {}, binary: { data: { data: '', mimeType: 'application/zip', fileName: 'bot.zip', bytes: big } } }] });
    const [bySize] = await run(engine, {}, sized);
    expect(bySize[0].json.error).toBe(FILE_TOO_LARGE);
    expect(details(bySize[0])).toMatchObject({ configError: true });
    expect(sized.binaryReads).toBe(0);
    // A file in the binary data store: its stored size, also before reading.
    const stored = context({ items: [{ json: {}, binary: { data: { data: 'filesystem-v2', mimeType: 'application/zip', id: 'filesystem-v2:abc' } } }], binaryFileSizes: { 'filesystem-v2:abc': big } });
    const [byMetadata] = await run(engine, {}, stored);
    expect(byMetadata[0].json.error).toBe(FILE_TOO_LARGE);
    expect(stored.binaryReads).toBe(0);
    // A size that understates the file: checked again after reading.
    const understated = context({ items: [{ json: {}, binary: { data: { data: Buffer.alloc(big).toString('base64'), mimeType: 'application/zip', bytes: 10 } } }] });
    const [byLength] = await run(engine, {}, understated);
    expect(byLength[0].json.error).toBe(FILE_TOO_LARGE);
    // Text.
    const [text] = await run(engine, { params: params({ inputFrom: 'text', sourceText: 'x'.repeat(big) }) });
    expect(text[0].json.error).toBe(TEXT_TOO_LARGE);
    expect(engine.imports).toHaveLength(0);
    // Exactly 20 MiB is read and handed to the importer (which applies its own, smaller limits).
    const edge = context({ items: [{ json: {}, binary: { data: { data: Buffer.alloc(MAX_IMPORT_BYTES).toString('base64'), mimeType: 'application/json', bytes: MAX_IMPORT_BYTES } } }] });
    await run(engine, {}, edge);
    expect(engine.imports).toHaveLength(1);
  });

  it('Name is required and must not start with "="; it is checked before the import', async () => {
    const engine = importEngine((input) => proved(input));
    const [empty] = await run(engine, { params: params({ stepsName: '  ' }) });
    expect(empty[0].json.error).toBe(NAME_REQUIRED);
    const [expression] = await run(engine, { params: params({ stepsName: '=sap' }) });
    expect(expression[0].json.error).toBe(NAME_EQUALS);
    expect(engine.imports).toHaveLength(0);
  });

  it('an Expected File on a CDP browser is refused before the import; a draft that downloads is not adopted there', async () => {
    const cdp = { playwrightBrowserApi: { mode: 'cdp', wsUrl: 'ws://chrome.internal:9222/' }, playwrightSiteLoginApi: siteLoginData(SITE) };
    const engine = importEngine((input) => proved(input));
    const [refused] = await run(engine, { credentials: cdp });
    expect(refused[0].json.error).toBe(CDP_DOWNLOAD);
    expect(details(refused[0])).toMatchObject({ configError: true });
    expect(engine.imports).toHaveLength(0);
    // Without Expected File the draft may still download (an explicit download in the source): it is not adopted on CDP.
    const explicit = importEngine((input) => proved(input), uipathResult(1));
    const [data] = await run(explicit, { credentials: cdp, params: params({ source: 'uipath', stepsName: 'sap-report', expectedFile: {} }) });
    expect(explicit.adoptions).toHaveLength(0);
    expect(details(data[0]).drafts).toEqual([expect.objectContaining({ name: 'sap-report-1', adopted: false, reason: CDP_DOWNLOAD })]);
  });

  it('a rejected login trips the Site Login breaker: later drafts are not tried (locked_out)', async () => {
    const engine = importEngine(() => adoptFailure('login_failed', 'The site rejected the username or password.', { credentialsSubmitted: true }), uipathResult(2));
    const [data] = await run(engine, { params: params({ source: 'uipath', stepsName: 'sap-report' }) });
    expect(engine.adoptions).toHaveLength(1);
    expect((details(data[0]).drafts as IDataObject[]).map((x) => x.code)).toEqual(['login_failed', 'locked_out']);
    expect(String(data[0].json.error)).toMatch(/^None of the 2 imported step lists could be replayed\. sap-report-1: login_failed: /);
    // The same execution's next import with that Site Login is locked out too, before any import.
    const next = importEngine((input) => proved(input));
    const [locked] = await run(next);
    expect(next.adoptions).toHaveLength(0);
    expect((details(locked[0]).drafts as IDataObject[])[0]).toMatchObject({ code: 'locked_out' });
  });

  it('refuses a Source it does not know, before reading the file', async () => {
    const engine = importEngine((input) => proved(input));
    const [data] = await run(engine, { params: params({ source: 'cobol' }) });
    expect(data[0].json.error).toBe(SOURCE_UNKNOWN);
    expect(engine.imports).toHaveLength(0);
  });

  it('a draft that opens no page, with no Start URL and no Site Login, is not replayed', async () => {
    const { startUrl: _start, ...noStart } = chromeDraft('sap-export').script;
    const engine = importEngine((input) => proved(input), () => ({ drafts: [{ name: 'sap-export', script: noStart as Script }], report: { source: 'chrome', steps: 9, items: [] } }));
    const [data] = await run(engine, { credentials: { playwrightBrowserApi: BROWSER } });
    expect(engine.adoptions).toHaveLength(0);
    expect(details(data[0]).drafts).toEqual([expect.objectContaining({ adopted: false, code: 'policy_violation', reason: IMPORT_NEEDS_START })]);
  });

  it('a cancelled execution tries no draft, and the error says where the reasons are', async () => {
    const engine = importEngine((input) => proved(input), uipathResult(2));
    const ctx = nodeContext({ params: params({ source: 'uipath', stepsName: 'sap-report' }), items: [fileItem(CHROME)], credentials: CREDS as never, signal: AbortSignal.abort() }) as Harness;
    const error = await run(engine, {}, ctx).then(() => undefined, (e: unknown) => e);
    expect(engine.adoptions).toHaveLength(0);
    expect(error).toBeInstanceOf(NodeOperationError);
    expect((error as NodeOperationError).message).toBe(`None of the 2 imported step lists could be replayed. sap-report-1: ${NOT_TRIED_CANCELLED}`);
    expect((error as NodeOperationError).description).toBe('No step list was replayed. The reasons are in details.drafts.');
  });

  it('the next adoption gets the time of the last sign-in code the one before it typed, and none when it typed none; it is in no output', async () => {
    const typedAt = Date.now() - 5000;
    const engine = importEngine((input, call) => (call === 0 ? { ...proved(input), codeTypedAt: typedAt } : proved(input)), uipathResult(3));
    const [data, repaired] = await run(engine, { params: params({ source: 'uipath', stepsName: 'sap-report' }) });
    expect(engine.adoptions).toHaveLength(3);
    expect(engine.adoptions[0]).not.toHaveProperty('freshTotpAfter');
    expect(engine.adoptions[1].freshTotpAfter).toBe(typedAt);
    // The second adoption typed no code: the third still waits after the first one's.
    expect(engine.adoptions[2].freshTotpAfter).toBe(typedAt);
    expect(repaired).toHaveLength(3);
    expect(JSON.stringify([data, repaired])).not.toContain('codeTypedAt');
    const quiet = importEngine((input) => proved(input), uipathResult(2));
    await run(quiet, { params: params({ source: 'uipath', stepsName: 'sap-report' }) });
    expect(quiet.adoptions.map((a) => a.freshTotpAfter)).toEqual([undefined, undefined]);
  });

  it('a replay that throws is reported for its draft, and the next draft is still tried', async () => {
    const engine = importEngine((input, call) => {
      if (call === 0) throw new Error('the browser went away');
      return proved(input);
    }, uipathResult(2));
    const [data, repaired] = await run(engine, { params: params({ source: 'uipath', stepsName: 'sap-report' }) });
    expect(engine.adoptions).toHaveLength(2);
    expect(repaired).toHaveLength(1);
    expect(drafts(data[0])[0]).toMatchObject({ adopted: false, code: 'incomplete', reason: 'the replay stopped unexpectedly: the browser went away' });
    // The replay that threw may have typed a sign-in code: the next one counts it as typed when it threw.
    expect(engine.adoptions[1].freshTotpAfter).toBeGreaterThan(0);
  });

  it('replays at most 10 drafts per import; the rest are reported, not tried', async () => {
    const engine = importEngine((input) => proved(input), uipathResult(12));
    const [data, repaired] = await run(engine, { params: params({ source: 'uipath', stepsName: 'sap-report' }) });
    expect(engine.adoptions).toHaveLength(10);
    expect(repaired).toHaveLength(10);
    const rest = drafts(data[0]).slice(10);
    expect(rest.map((x) => x.name)).toEqual(['sap-report-11', 'sap-report-12']);
    for (const x of rest) expect(x).toMatchObject({ adopted: false, reason: 'not tried: an import replays at most 10 step lists' });
  });

  it('AI Repair with a model heals a drift; one repair per execution, so a later draft gets none', async () => {
    const model = { bindTools: () => ({ invoke: async () => ({ content: 'done', tool_calls: [] }) }) };
    const engine = importEngine((input, call) => proved(input, call === 0 ? { lane: 'agent', llmCalls: 3 } : {}), uipathResult(2));
    const [, repaired] = await run(engine, { params: params({ source: 'uipath', stepsName: 'sap-report', aiRepair: true, goal: '' }), model });
    expect(repaired).toHaveLength(2);
    const [first, second] = engine.adoptions;
    expect(first.repair).toMatchObject({ goal: 'Do what the imported steps do, on the page as it is now.', name: 'sap-report-1', deliverUnconfirmed: false, alreadyRan: false });
    expect(second.repair).toMatchObject({ name: 'sap-report-2', alreadyRan: true });
    // The draft the model repaired: a description on a step it wrote is labelled as the AI's; a replay alone labels none.
    const shown = (k: number) => (repaired[k].json.reviewSteps as IDataObject[]).filter((r) => r.describedAs !== undefined);
    expect(shown(0).length).toBeGreaterThan(0);
    expect(shown(0).every((r) => r.byAi === true)).toBe(true);
    expect(shown(1).some((r) => r.byAi !== undefined)).toBe(false);
    // A Goal you type is used as is.
    const typed = importEngine((input) => proved(input));
    await run(typed, { params: params({ aiRepair: true, goal: 'Download the September line items' }), model });
    expect(typed.adoptions[0].repair?.goal).toBe('Download the September line items');
    expect(typed.adoptions[0].output).toBeUndefined();
  });

  it('AI Repair on without a model adopts without repair, and a drift says to connect one', async () => {
    const engine = importEngine(() => adoptFailure('drift_detected', 'No element found for Visible Text "Line Item Report"'));
    const [data] = await run(engine, { params: params({ aiRepair: true }) });
    expect(engine.adoptions[0].repair).toBeUndefined();
    expect(data[0].json.error).toBe(`drift_detected: No element found for Visible Text "Line Item Report" (${NO_MODEL})`);
  });

  it('a replay that stops on a run variable nobody gave says that the replay takes it from Import Steps\' Options → Variables', async () => {
    const engine = importEngine(() => adoptFailure('incomplete', 'Type into To: missing input "to"'));
    const [data] = await run(engine, { params: params({}) });
    expect(data[0].json.error).toBe('incomplete: Type into To: missing input "to" (the replay takes run variables from Options → Variables of Import Steps: give it a value there)');
    expect(withReplayVariableHint('No element found')).toBe('No element found');
  });

  describe('the sign-in code', () => {
    const CODE = '482913';
    const NO_SEED = { ...CREDS, playwrightSiteLoginApi: { ...siteLoginData(SITE), totpSecret: '' } };
    const signInOf = (script: Script) => script.steps.find((s): s is Extract<Script['steps'][number], { signIn: unknown }> => 'signIn' in s);

    it('an expression as the One-Time Code Workflow is refused, as in Run Steps, before anything is imported', async () => {
      const engine = importEngine(async (input) => proved(input));
      const ctx = nodeContext({
        params: params({}, { codeWorkflowId: { __rl: true, mode: 'id', value: '={{ $json.wf }}' } }), items: [fileItem(CHROME)], credentials: NO_SEED as never, continueOnFail: true,
      }) as Harness;
      const [data] = await run(engine, {}, ctx);
      expect(data[0].json.error).toBe('One-Time Code Workflow must be set directly, not with an expression.');
      expect(engine.imports).toHaveLength(0);
    });
    it('an import whose sign-in asks for a code runs with the code from the workflow and imports totp.source "workflow"', async () => {
      const subs: unknown[] = [];
      const codes: string[] = [];
      const engine = importEngine(async (input) => {
        codes.push(await input.codeProvider!({ requestedAt: '2026-11-10T10:00:00.000Z' }));
        return proved(input);
      });
      const ctx = nodeContext({
        params: params({}, { codeWorkflowId: ' wf-code-1 ', codeTimeout: 45 }), items: [fileItem(CHROME)], credentials: NO_SEED as never, continueOnFail: true,
        executeWorkflow: async (info, items) => {
          subs.push({ info, items });
          return { executionId: 'sub-1', data: [[{ json: { code: CODE } }]] };
        },
      }) as Harness;
      const [data, repaired] = await run(engine, {}, ctx);
      expect(data[0].json.error).toBeUndefined();
      expect(engine.imports[0][2]).toMatchObject({ codeFromWorkflow: true });
      // The import's run asked the workflow through the provider, with Code Timeout in ms.
      expect(engine.adoptions[0].codeTimeoutMs).toBe(45_000);
      expect(codes).toEqual([CODE]);
      expect(subs).toEqual([{ info: { id: 'wf-code-1' }, items: [{ json: { requestedAt: '2026-11-10T10:00:00.000Z', account: SECRETS.username } }] }]);
      // The imported sign-in, as adopted and as it goes to approval, takes its code from the workflow.
      expect(signInOf(engine.adoptions[0].draft)?.signIn.totp).toMatchObject({ source: 'workflow' });
      expect(signInOf(repaired[0].json.steps as unknown as Script)?.signIn.totp).toMatchObject({ source: 'workflow' });

      // Without the option: no provider, and the sign-in keeps the TOTP Secret (no source).
      const plain = importEngine((input) => proved(input));
      await run(plain);
      expect(plain.imports[0][2]).not.toHaveProperty('codeFromWorkflow');
      expect(plain.adoptions[0]).not.toHaveProperty('codeProvider');
      expect(plain.adoptions[0]).not.toHaveProperty('codeTimeoutMs');
      expect(signInOf(plain.adoptions[0].draft)?.signIn.totp).toBeDefined();
      expect(signInOf(plain.adoptions[0].draft)?.signIn.totp).not.toHaveProperty('source');
    });

    it('without a workflow and without a seed the import says which is missing', async () => {
      const message = 'Sign in: detected:mfa_totp: the site asked for a one-time code and the Site Login has no TOTP Secret';
      const engine = importEngine(() => adoptFailure('auth_blocked', message));
      const error = await run(engine, { credentials: NO_SEED as never, continueOnFail: false }).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(NodeOperationError);
      // The engine's detected: mark is for the node, not for the reader: the message is shown without it.
      expect((error as NodeOperationError).message).toBe('auth_blocked: Sign in: the site asked for a one-time code and the Site Login has no TOTP Secret');
      expect((error as NodeOperationError).description).toBe(
        `auth_blocked: ${NO_TOTP_SECRET_GUIDANCE}`,
      );
      expect(engine.adoptions[0]).not.toHaveProperty('codeProvider');
    });

    it('a code workflow that is not published ends the import with the code-workflow guidance', async () => {
      const engine = importEngine(async (input) => {
        // As the engine's sign-in reports a provider that failed (auth.ts codeFromWorkflow).
        let why = '';
        await input.codeProvider!({ requestedAt: '2026-11-10T10:00:00.000Z' }).catch((e: unknown) => { why = (e as Error).message; });
        return adoptFailure('auth_blocked', `Sign in with an authentication code: detected:mfa_code: ${real.codeWorkflowFailed(why)}`);
      });
      const ctx = nodeContext({
        params: params({}, { codeWorkflowId: 'wf-code-1' }), items: [fileItem(CHROME)], credentials: NO_SEED as never, continueOnFail: false,
        executeWorkflow: async () => { throw new Error('Workflow is not active and cannot be executed.'); },
      }) as Harness;
      const error = await run(engine, {}, ctx).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(NodeOperationError);
      expect((error as NodeOperationError).message).toBe(
        'auth_blocked: Sign in with an authentication code: the one-time code workflow failed: it is not published: open the workflow set in Options → One-Time Code Workflow and click Publish (Workflow is not active and cannot be executed.)',
      );
      expect((error as NodeOperationError).description).toBe(
        `auth_blocked: ${CODE_WORKFLOW_GUIDANCE}`,
      );
    });

    it('the code workflow gets the Site Login\'s user name as account, and nothing secret', async () => {
      const sent: unknown[] = [];
      const engine = importEngine(async (input) => {
        await input.codeProvider!({ requestedAt: '2026-11-10T10:00:00.000Z' });
        return adoptFailure('auth_blocked', 'Sign in with an authentication code: detected:mfa_code: stop here');
      });
      const ctx = nodeContext({
        params: params({}, { codeWorkflowId: 'wf-code-1' }), items: [fileItem(CHROME)], credentials: CREDS as never, continueOnFail: true,
        executeWorkflow: async (_info, items) => { sent.push(items); return { executionId: 'sub-1', data: [[{ json: { code: CODE } }]] }; },
      }) as Harness;
      await run(engine, {}, ctx);
      expect(sent).toEqual([[{ json: { requestedAt: '2026-11-10T10:00:00.000Z', account: SECRETS.username } }]]);
      for (const secret of [SECRETS.password, SECRETS.totpSecret]) expect(JSON.stringify(sent)).not.toContain(secret);
    });

    it('after a step list fails on the code, the item\'s other step lists are not tried: one sign-in in all', async () => {
      const failure = 'Sign in with an authentication code: detected:mfa_code: the site rejected the one-time code from the workflow twice';
      const engine = importEngine(() => adoptFailure('auth_blocked', failure), uipathResult(3));
      const ctx = nodeContext({
        params: params({ source: 'uipath', stepsName: 'sap-report' }, { codeWorkflowId: 'wf-code-1', codeTimeout: 45 }), items: [fileItem(projectZip(), 'p.zip', 'application/zip')],
        credentials: NO_SEED as never, continueOnFail: true, executeWorkflow: async () => ({ executionId: 'sub-1', data: [[{ json: { code: CODE } }]] }),
      }) as Harness;
      const [data] = await run(engine, {}, ctx);
      expect(engine.adoptions).toHaveLength(1);
      const listed = details(data[0]).drafts as IDataObject[];
      expect(listed.map((d) => [d.name, d.adopted, d.code ?? null])).toEqual([['sap-report-1', false, 'auth_blocked'], ['sap-report-2', false, null], ['sap-report-3', false, null]]);
      const shown = 'Sign in with an authentication code: the site rejected the one-time code from the workflow twice';
      expect(listed[0].reason).toBe(shown);
      for (const d of listed.slice(1)) expect(d.reason).toBe(`not tried: sap-report-1 failed on its one-time code (${shown})`);
      // The generated workflow's Run steps take their code from the same workflow.
      const workflow = JSON.parse(binaryText(data[0], 'workflow').toString('utf8')) as WorkflowJson;
      const runs = workflow.nodes.filter((n) => (n.parameters as { operation?: string }).operation === 'runSteps');
      expect(runs).toHaveLength(3);
      for (const n of runs) expect((n.parameters as { options: IDataObject }).options).toMatchObject({ codeWorkflowId: { __rl: true, mode: 'id', value: 'wf-code-1' }, codeTimeout: 45 });
    });
  });

  it('ID Pattern goes to the import and the adoption as the row check', async () => {
    const engine = importEngine((input) => proved(input));
    await run(engine, { params: params({ idPattern: '19\\d{8}', expectedFile: {} }) });
    expect(engine.imports[0][2]).toMatchObject({ idPattern: '19\\d{8}' });
    expect(engine.imports[0][2]).not.toHaveProperty('download');
    expect(engine.adoptions[0].output).toEqual({ idPattern: '19\\d{8}' });
    const [bad] = await run(engine, { params: params({ idPattern: '(' }) });
    expect(String(bad[0].json.error)).toMatch(/^ID Pattern is not a valid regular expression/);
  });

  it('without a Site Login the policy comes from Start URL, or from the first page the steps open', async () => {
    const browserOnly = { playwrightBrowserApi: BROWSER };
    const fromDraft = importEngine((input) => proved(input));
    await run(fromDraft, { credentials: browserOnly });
    expect(fromDraft.imports[0][2]).toMatchObject({ hasSiteLogin: false });
    expect(fromDraft.imports[0][2]).not.toHaveProperty('secrets');
    expect(fromDraft.adoptions[0].policy).toMatchObject({ startUrl: `${SITE.url}/acme/login`, navHosts: [SITE.host], login: [], allowedSubmits: [] });
    expect(fromDraft.adoptions[0]).not.toHaveProperty('secrets');

    // Its Repaired Steps item names no Site Login: Sign Steps signs it only where it has none either.
    const [, repaired] = await run(importEngine((input) => proved(input)), { credentials: browserOnly });
    expect(repaired).toHaveLength(1);
    expect(repaired[0].json).not.toHaveProperty('siteLogin');

    const typed = importEngine((input) => proved(input));
    await run(typed, { credentials: browserOnly, params: params({ startUrl: 'https://other.example.com/start' }) });
    expect(typed.imports[0][2]).toMatchObject({ startUrl: 'https://other.example.com/start' });
    expect(typed.adoptions[0].policy).toMatchObject({ startUrl: 'https://other.example.com/start', navHosts: ['other.example.com'] });
  });

  it('in a workflow the MCP can run (the agent entry\'s approve), Allow Private Network admits a private address only on a site the person named', async () => {
    const browserOnly = { playwrightBrowserApi: BROWSER };
    const mcp = { workflowSettings: { availableInMCP: true } };
    const policyOf = async (o: RunOptions & { workflowSettings?: { availableInMCP?: boolean } }) => {
      const engine = importEngine((input) => proved(input));
      await run(engine, {}, nodeContext({
        params: o.params ?? params(), items: [fileItem(CHROME)], credentials: (o.credentials ?? CREDS) as never, continueOnFail: true,
        ...(o.workflowSettings ? { workflowSettings: o.workflowSettings } : {}),
      }) as Harness);
      expect(engine.adoptions).toHaveLength(1);
      return engine.adoptions[0].policy;
    };
    // No Site Login, a start site only from the request (Start URL) or from the steps: no private address.
    expect(await policyOf({ ...mcp, credentials: browserOnly, params: params({ startUrl: `${SITE.url}/x` }, { allowPrivateNetwork: true }) }))
      .toMatchObject({ allowPrivateNetwork: true, navHosts: [SITE.host], privateHosts: [] });
    expect(await policyOf({ ...mcp, credentials: browserOnly, params: params({}, { allowPrivateNetwork: true }) }))
      .toMatchObject({ allowPrivateNetwork: true, navHosts: [SITE.host], privateHosts: [] });
    // The same site in Also Allow These Sites, as typed on the node.
    expect(await policyOf({ ...mcp, credentials: browserOnly, params: params({ startUrl: `${SITE.url}/x` }, { allowPrivateNetwork: true, allowedHosts: SITE.host }) }))
      .toMatchObject({ allowPrivateNetwork: true, privateHosts: [SITE.host] });
    // With a Site Login, its sites.
    expect(await policyOf({ ...mcp, params: params({}, { allowPrivateNetwork: true }) }))
      .toMatchObject({ allowPrivateNetwork: true, navHosts: [SITE.host], privateHosts: [SITE.host] });
    // An n8n that cannot say whether the MCP sees the workflow (no getWorkflowSettings): as if it did.
    {
      const engine = importEngine((input) => proved(input));
      const ctx = nodeContext({ params: params({ startUrl: `${SITE.url}/x` }, { allowPrivateNetwork: true }), items: [fileItem(CHROME)], credentials: browserOnly as never, continueOnFail: true });
      delete (ctx as { getWorkflowSettings?: unknown }).getWorkflowSettings;
      await run(engine, {}, ctx as Harness);
      expect(engine.adoptions[0].policy).toMatchObject({ allowPrivateNetwork: true, privateHosts: [] });
    }
    // A workflow the MCP cannot see (the import form): the file a person uploads decides, as before.
    for (const settings of [undefined, { availableInMCP: false }]) {
      expect(await policyOf({ credentials: browserOnly, params: params({}, { allowPrivateNetwork: true }), ...(settings ? { workflowSettings: settings } : {}) }))
        .not.toHaveProperty('privateHosts');
    }
  });

  it('no Site Login secret, transcript or page snapshot reaches any output item', async () => {
    const leakyReport = { items: [{ at: 'step 1', kind: 'untranslated' as const, what: 'Field', reason: `typed ${SECRETS.password} here` }] };
    const engine = importEngine((input, call) => {
      if (call === 0) return proved(input);
      if (call === 1) return adoptFailure('policy_violation', NOT_ADOPTABLE, { adoptable: false, configError: true });
      return adoptFailure('drift_detected', 'No element found for Role and Name button "Run"', {
        lane: 'agent', llmCalls: 2,
        transcript: [{ role: 'user', content: `page snapshot: textbox "Password" value ${SECRETS.password}` }] as never,
        agentLog: [{ tool: 'fill', ok: true, url: `${SITE.url}/acme/login`, note: SECRETS.username }],
        screenshot: Buffer.from(`png ${SECRETS.username}`), trace: Buffer.from(`trace ${SECRETS.totpSecret}`),
      });
    }, uipathResult(3, leakyReport));
    const ctx = context({ params: params({ source: 'uipath', stepsName: 'sap-report', options: { variables: VARIABLES, saveTrace: 'always' } }) });
    const out = await run(engine, {}, ctx);
    const items = out.flat();
    expect(items.length).toBeGreaterThan(1);
    const binaries = items.flatMap((i) => Object.values(i.binary ?? {}).map((b) => Buffer.from(b.data, 'base64').toString('latin1')));
    const text = [JSON.stringify(items.map((i) => i.json)), ...binaries].join('\n');
    for (const secret of [SECRETS.username, SECRETS.password, SECRETS.totpSecret]) expect(text).not.toContain(secret);
    for (const word of ['transcript', 'agentLog', 'page snapshot']) expect(text).not.toContain(word);
    expect(JSON.stringify(out[0][0].json.report)).toContain('[secret]');
    // The planted screenshot names the username and the planted trace is not a zip: neither is attached.
    expect(Object.keys(out[0][0].binary ?? {})).toEqual(['workflow']);
    expect(drafts(out[0][0])[2]).not.toHaveProperty('traceRef');
  });

  it('a guard store that cannot be opened for a later draft fails only that draft: the earlier proposal is still emitted', async () => {
    let opened = 0;
    const deps = {
      executionsMode: 'regular',
      redis: async () => {
        if (++opened === 2) throw new Error('connect ECONNREFUSED 10.0.0.5:6379');
        return memoryGuardStore();
      },
    };
    const engine = importEngine((input) => proved(input), uipathResult(3));
    const ctx = context({
      params: params({ source: 'uipath', stepsName: 'sap-report', shareAcrossWorkers: true }),
      credentials: { ...CREDS, playwrightRedisApi: { host: 'redis', port: 6379, database: 1 } },
    });
    const [data, repaired] = await executeImportSteps(ctx, engine, deps);
    expect(opened).toBe(3);
    expect(engine.adoptions.map((a) => a.draft.name)).toEqual(['sap-report-1', 'sap-report-3']);
    expect(repaired.map((r) => r.json.name)).toEqual(['sap-report-1', 'sap-report-3']);
    expect(data[0].json.error).toBeUndefined();
    const second = drafts(data[0])[1];
    expect(second).toMatchObject({ name: 'sap-report-2', adopted: false, code: 'incomplete' });
    expect(String(second.reason)).toContain('ECONNREFUSED');
  });

  it('Debug Trace: a failed draft carries its trace, scrubbed again, and its screenshot, unless Debug Trace is Never', async () => {
    const trace = traceZip({ 'trace.trace': `{"type":"before","title":"click Line Item Report","note":"typed ${SECRETS.password}"}\n` });
    const png = Buffer.from('\x89PNG failure');
    const drift = () => adoptFailure('drift_detected', 'No element found for Visible Text "Line Item Report"', { screenshot: png, trace });
    // One draft, every draft failed: the error item has `screenshot` and `trace`, as a Run Steps failure item does.
    const [failed] = await run(importEngine(drift), { params: params({}, { variables: VARIABLES, saveTrace: 'onFailure' }) });
    expect(failed[0].json.error).toMatch(/^drift_detected: /);
    // The workflow file was built from what could be read, as for a UiPath project: the error item keeps it.
    expect(Object.keys(failed[0].binary ?? {}).sort()).toEqual(['screenshot', 'trace', 'workflow']);
    expect(failed[0].binary?.trace).toMatchObject({ mimeType: 'application/zip', fileName: 'sap-export-trace.zip' });
    expect(failed[0].binary?.screenshot).toMatchObject({ mimeType: 'image/png', fileName: 'sap-export-failure.png' });
    expect(binaryText(failed[0], 'screenshot')).toEqual(png);
    const entries = unzipTexts(binaryText(failed[0], 'trace'));
    expect(entries['trace.trace']).toContain('click Line Item Report');
    expect(entries['trace.trace']).not.toContain(SECRETS.password);
    expect(details(failed[0])).toMatchObject({ traceRef: 'trace' });
    expect((details(failed[0]).drafts as IDataObject[])[0]).toMatchObject({ traceRef: 'trace' });

    // Debug Trace Never: no page capture leaves the node (the workflow file does).
    const [never] = await run(importEngine(drift), { params: params({}, { variables: VARIABLES, saveTrace: 'never' }) });
    expect(Object.keys(never[0].binary ?? {})).toEqual(['workflow']);
    expect(details(never[0])).toMatchObject({ traceRef: null });
    expect((details(never[0]).drafts as IDataObject[])[0]).not.toHaveProperty('traceRef');

    // Several drafts, some adopted: each failed draft's trace is `trace-<n>` (n its index in drafts) on the Data item.
    const mixed = importEngine((input, call) => (call === 1 ? drift() : proved(input)), uipathResult(3));
    const [data, repaired] = await run(mixed, { params: params({ source: 'uipath', stepsName: 'sap-report', options: { variables: VARIABLES, saveTrace: 'onFailure' } }) });
    expect(repaired).toHaveLength(2);
    expect(data[0].json.error).toBeUndefined();
    expect(Object.keys(data[0].binary ?? {}).sort()).toEqual(['trace-1', 'workflow']);
    expect(data[0].binary?.['trace-1']).toMatchObject({ mimeType: 'application/zip', fileName: 'sap-report-2-trace.zip' });
    expect(unzipTexts(binaryText(data[0], 'trace-1'))['trace.trace']).not.toContain(SECRETS.password);
    expect(drafts(data[0]).map((x) => x.traceRef ?? null)).toEqual([null, 'trace-1', null]);

    // Several drafts, all failed: the first failure's are `screenshot` and `trace`, the others' `trace-<n>`.
    const allFailed = importEngine(drift, uipathResult(2));
    const [error] = await run(allFailed, { params: params({ source: 'uipath', stepsName: 'sap-report', options: { variables: VARIABLES, saveTrace: 'onFailure' } }) });
    expect(String(error[0].json.error)).toMatch(/^None of the 2 imported step lists could be replayed\./);
    expect(Object.keys(error[0].binary ?? {}).sort()).toEqual(['screenshot', 'trace', 'trace-1', 'workflow']);
    expect((details(error[0]).drafts as IDataObject[]).map((x) => x.traceRef)).toEqual(['trace', 'trace-1']);
  });

  it('a binary in the data store is checked against the larger of its recorded size and the store size', async () => {
    const big = MAX_IMPORT_BYTES + 1;
    const engine = importEngine((input) => proved(input));
    // `bytes` understates the file; the store knows better: refused before the file is read.
    const lying = context({
      items: [{ json: {}, binary: { data: { data: 'filesystem-v2', mimeType: 'application/zip', id: 'filesystem-v2:lies', bytes: 10 } } }],
      binaryFileSizes: { 'filesystem-v2:lies': big },
    });
    const [refused] = await run(engine, {}, lying);
    expect(refused[0].json.error).toBe(FILE_TOO_LARGE);
    expect(lying.binaryReads).toBe(0);
    // And the other way round: a recorded size over the limit is refused even when the store reports less.
    const understatedStore = context({
      items: [{ json: {}, binary: { data: { data: 'filesystem-v2', mimeType: 'application/zip', id: 'filesystem-v2:small', bytes: big } } }],
      binaryFileSizes: { 'filesystem-v2:small': 10 },
    });
    const [also] = await run(engine, {}, understatedStore);
    expect(also[0].json.error).toBe(FILE_TOO_LARGE);
    expect(understatedStore.binaryReads).toBe(0);
    expect(engine.imports).toHaveLength(0);
  });

  it('draft steps that contain a Site Login secret are withheld from Data', async () => {
    const leaky = (): ImportResult => {
      const draft = chromeDraft('sap-export');
      const script = structuredClone(draft.script);
      script.steps.push({ intent: 'Type the note', fill: { field: { label: 'Note' }, value: `ref ${SECRETS.password}` } } as Script['steps'][number]);
      return { drafts: [{ ...draft, script }], report: { source: 'chrome', steps: 10, items: [] } };
    };
    const engine = importEngine(() => adoptFailure('policy_violation', NOT_ADOPTABLE, { adoptable: false, configError: true }), leaky);
    const [data] = await run(engine);
    const entry = drafts(data[0])[0];
    expect(entry).toMatchObject({ name: 'sap-export', steps: null, adopted: false, code: 'policy_violation' });
    expect(entry.reason).toBe(`${NOT_ADOPTABLE} ${STEPS_WITHHELD}`);
    expect(STEPS_WITHHELD).toBe('The steps are not shown: they contain a value of the RPA Site Login.');
    expect(JSON.stringify(data[0].json)).not.toContain(SECRETS.password);
    // A clean draft keeps its steps.
    const clean = importEngine(() => adoptFailure('policy_violation', NOT_ADOPTABLE, { adoptable: false, configError: true }));
    const [ok] = await run(clean);
    expect(drafts(ok[0])[0].steps).toEqual(expect.objectContaining({ name: 'sap-export' }));
  });

  it('a Site Login secret shorter than 4 characters is matched only whole: in the report and in the withheld-steps check', async () => {
    const SHORT = 'ab';
    const step = (value: string) => ({ intent: 'Type the note', fill: { field: { label: 'Note' }, value } }) as Script['steps'][number];
    const withStep = (name: string, value: string): Draft => {
      const draft = chromeDraft(name);
      return { ...draft, script: { ...draft.script, steps: [...draft.script.steps, step(value)] } };
    };
    const result = (): ImportResult => ({
      drafts: [withStep('sap-report-1', 'Lab table'), withStep('sap-report-2', ' AB ')],
      report: { source: 'uipath', steps: 20, items: [
        { at: 'Main.xaml: Type', kind: 'secret', what: 'ab', reason: 'the value typed into Table about tabs was removed' },
      ] },
      flow: { name: 'SAP Report', nodes: [{ kind: 'browser', sequence: 1, displayName: 'Use Browser 1' }, { kind: 'browser', sequence: 2, displayName: 'Use Browser 2' }] },
    });
    const engine = importEngine(() => adoptFailure('policy_violation', NOT_ADOPTABLE, { adoptable: false, configError: true }), result);
    const credentials = { ...CREDS, playwrightSiteLoginApi: siteLoginData(SITE, SHORT) };
    const [data] = await run(engine, { params: params({ source: 'uipath', stepsName: 'sap-report' }), credentials });
    expect(data[0].json.error).toBeUndefined();
    // Text that merely contains the letters is left alone; the whole value is masked.
    expect((data[0].json.report as ImportResult['report']).items).toEqual([
      { at: 'Main.xaml: Type', kind: 'secret', what: '[secret]', reason: 'the value typed into Table about tabs was removed' },
    ]);
    const [lab, exact] = drafts(data[0]);
    expect(lab).toMatchObject({ name: 'sap-report-1', reason: NOT_ADOPTABLE });
    expect(JSON.stringify(lab.steps)).toContain('Lab table');
    expect(exact).toMatchObject({ name: 'sap-report-2', steps: null, reason: `${NOT_ADOPTABLE} ${STEPS_WITHHELD}` });
    // A secret of 4 or more characters is still found inside text.
    const long = importEngine(() => adoptFailure('policy_violation', NOT_ADOPTABLE, { adoptable: false, configError: true }), () => ({
      drafts: [withStep('sap-report-1', `ref ${SECRETS.password} ok`)], report: { source: 'uipath', steps: 10, items: [] },
    }));
    const [withLong] = await run(long, { params: params({ source: 'uipath', stepsName: 'sap-report' }) });
    expect(drafts(withLong[0])[0]).toMatchObject({ steps: null });
  });

  it('a UiPath import with no step list but a workflow keeps the workflow file on the error item', async () => {
    const engine = importEngine((input) => proved(input), () => ({
      drafts: [],
      report: { source: 'uipath', steps: 0, items: [{ at: 'Workflows/Upload.xaml', kind: 'error', what: 'UiPath project', reason: 'Workflows/Upload.xaml cannot be read: unclosed tag' }] },
      flow: { name: 'SAP Report', nodes: [{ kind: 'wait', seconds: 3, displayName: 'Pause' }] },
    }));
    const [data, repaired] = await run(engine, { params: params({ source: 'uipath', stepsName: 'sap-report' }), items: [fileItem('PK', 'bot.zip', 'application/zip')] });
    expect(repaired).toEqual([]);
    expect(data[0].json.error).toBe('Nothing was imported: Workflows/Upload.xaml cannot be read: unclosed tag');
    expect(details(data[0])).toMatchObject({ configError: true, workflowName: 'sap-report (imported from UiPath)', report: { source: 'uipath' } });
    expect(Object.keys(data[0].binary ?? {})).toEqual(['workflow']);
    expect(data[0].binary?.workflow).toMatchObject({ mimeType: 'application/json', fileName: 'sap-report.workflow.json' });
    const workflow = JSON.parse(binaryText(data[0], 'workflow').toString('utf8')) as { nodes: { name: string }[] };
    expect(workflow.nodes.map((n) => n.name)).toContain('Pause');
    expect(engine.adoptions).toHaveLength(0);
  });

  it('Sign Steps refuses the Data item and the all-failed error item', async () => {
    const sign = async (json: IDataObject) => {
      const p = signStepsParams();
      const [out] = await executeSignSteps(nodeContext({ params: p, rawParameters: p, items: [{ json }], credentials: credentialsV2(SITE), continueOnFail: true }), engine);
      return out[0].json;
    };
    const engine = importEngine((input) => proved(input));
    const [data] = await run(engine);
    expect(data[0].json.error).toBeUndefined();
    const fromData = await sign(data[0].json);
    expect(String(fromData.error)).toMatch(/^Sign Steps refused: /);
    expect(fromData).not.toHaveProperty('signature');

    const failing = importEngine(() => adoptFailure('drift_detected', 'No element found for Visible Text "Line Item Report"'));
    const [error] = await run(failing);
    expect(String(error[0].json.error)).toMatch(/^drift_detected: /);
    const fromError = await sign(error[0].json);
    expect(String(fromError.error)).toMatch(/^Sign Steps refused: /);
    expect(fromError).not.toHaveProperty('signature');
  });

  it('several input items are imported one after another; Max Items applies', async () => {
    const engine = importEngine((input) => proved(input));
    const [data, repaired] = await run(engine, { items: [fileItem(CHROME), fileItem(CHROME)] });
    expect(data.map((d) => d.pairedItem)).toEqual([[{ item: 0 }], [{ item: 1 }]]);
    expect(repaired.map((r) => r.pairedItem)).toEqual([[{ item: 0 }], [{ item: 1 }]]);
    const [refused] = await run(engine, { items: [fileItem(CHROME), fileItem(CHROME)], params: params({}, { maxItems: 1 }) });
    expect(String(refused[0].json.error)).toContain('more than Options → Max Items (1)');
  });
});

describe('Import Steps: a step document', () => {
  /** Import Steps on a step document pasted as text. */
  const docParams = (doc: unknown, over: Record<string, unknown> = {}, options: Record<string, unknown> = {}) =>
    params({ source: 'steps', inputFrom: 'text', sourceText: JSON.stringify(doc), expectedFile: {}, ...over }, options);
  const textItem = [{ json: {} }];
  /**
   * Sign Steps on one item. The signed statement carries the signing time in seconds: two signings compared for the
   * same signature pass one fixed `at`, so they cannot fall on either side of a second.
   */
  const sign = async (engine: Engine, json: IDataObject, writeSteps?: string, at?: Date) => {
    const p = { ...signStepsParams(), ...(writeSteps !== undefined ? { writeSteps } : {}) };
    const ctx = nodeContext({ params: p, rawParameters: p, items: [{ json }], credentials: credentialsV2(SITE), continueOnFail: true });
    const [out] = await (at ? executeSignSteps(ctx, engine, () => at) : executeSignSteps(ctx, engine));
    return out[0].json;
  };
  const uia = (automationId: string, controlType = 'Edit') => ({ uia: { path: [{ controlType, automationId }] } });

  it("the approval item's safety flags are computed from the steps, as for any import", async () => {
    // The Chrome import's item, and the same steps written down as a step document, with a signature beside them.
    const chrome = importEngine((input) => proved(input));
    const [, fromChrome] = await run(chrome);
    const doc = { ...(fromChrome[0].json.steps as IDataObject), signature: 'a'.repeat(64), approvedBy: 'someone@example.com' };
    const engine = importEngine((input) => proved(input));
    const [data, repaired] = await run(engine, { params: docParams(doc), items: textItem });

    expect(engine.imports[0][0]).toBe('steps');
    expect(engine.adoptions).toHaveLength(1);
    expect(engine.adoptions[0].draft).toEqual(chrome.adoptions[0].draft);
    // The same draft makes the same Repaired steps item: the safety flags come from the steps, never from the document.
    // Only the Chrome import left steps out (the recording's waits and scrolls), so only its item lists them.
    expect(repaired).toHaveLength(1);
    const { leftOut: _l, leftOutList: _s, digest: _d, ...chromeRest } = fromChrome[0].json;
    const { digest, ...docRest } = repaired[0].json;
    expect(docRest).toEqual(chromeRest);
    expect(repaired[0].json).not.toHaveProperty('leftOut');
    expect(digest).toBe(real.proposalDigest(docRest as unknown as real.Proposal));
    const flags = repaired[0].json.safetyFlags as string[];
    expect(flags).toEqual(fullSafetyFlags(engine, real.parseScript(repaired[0].json.steps), { unverifiedCount: false, fieldsDropped: false }));
    expect(flags).toContain('download step');
    expect(flags.some((f) => f.includes(SITE.host))).toBe(true);
    expect(data[0].json.report).toMatchObject({ source: 'steps', steps: 9 });
    expect((data[0].json.report as { items: IDataObject[] }).items).toContainEqual(expect.objectContaining({ kind: 'converted', what: 'Signature' }));
    expect(drafts(data[0])).toEqual([expect.objectContaining({ name: 'sap-export', adopted: true })]);

    // Approved, it signs as any imported item does: the earlier signature played no part.
    const record = await sign(engine, repaired[0].json);
    expect(record).toMatchObject({ name: 'sap-export', version: 1, status: 'active', approvedBy: 'approver@example.com' });
    expect(record.signature).not.toBe(doc.signature);
  });

  it('a desktop step set comes out for approval marked not replayed with its candidate writes', async () => {
    const doc = {
      surface: 'desktop', name: 'erp-orders', app: { exe: 'ErpDemo.exe' },
      steps: [
        { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
        { intent: 'Type the order', fill: { field: uia('txtOrder'), value: '{{var.order}}' } },
        { intent: 'Run the batch', click: uia('btnRun', 'Button'), write: true },
        { intent: 'Click Save', click: uia('btnSave', 'Button') },
      ],
    };
    // No RPA Browser credential: desktop steps never run in a browser, and nothing is replayed.
    const engine = importEngine(() => { throw new Error('a desktop step set is never adopted in a browser'); });
    const [data, repaired] = await run(engine, { params: docParams(doc, { stepsName: 'orders' }), items: textItem, credentials: {} });
    expect(data[0].json.error).toBeUndefined();
    expect(engine.adoptions).toHaveLength(0);
    expect(drafts(data[0])).toEqual([expect.objectContaining({
      name: 'orders', surface: 'desktop', adopted: false, forApproval: true, writeCandidates: [3, 4], variables: ['user', 'order'], secretVariables: [],
      reason: 'Desktop steps are not replayed at import: they go to approval as imported. Review every step, and mark each step that saves, posts or submits as a write when you approve.',
    })]);
    const items = (data[0].json.report as { items: IDataObject[] }).items;
    expect(items.filter((i) => i.kind === 'candidateWrite').map((i) => i.what)).toEqual(['Step 3: Run the batch', 'Step 4: Click Save']);

    expect(repaired).toHaveLength(1);
    const item = repaired[0].json;
    expect(item).toMatchObject({ name: 'orders', baseVersion: null, version: 1, attachmentNames: '' });
    expect(item.evidenceLine).toBe('Not replayed: desktop steps from a step document are reviewed as written (there is no desktop proof yet). Check every step, and mark each step that saves, posts or submits as a write.');
    // The safety line is recomputed from the steps, as Sign Steps does: it names the steps that read like a write. Step 3,
    // which the document marked a write, is a candidate on Data and in the report.
    expect(String(item.safetyLine)).toContain('candidate write: step 4 (Click Save) may save, post or submit');
    expect(String(item.safetyLine)).not.toContain('step 3');
    expect((item.steps as { steps: object[] }).steps.some((s) => Object.hasOwn(s, 'write'))).toBe(false);
    // The review page's boxes hold the document's own write marks too (the stored row's, when a bot is signed again after
    // a new key), marked as such: the page lists them unticked, so the approver ticks them again (security.md).
    expect(item.writeCandidates).toEqual([{ step: 3, intent: 'Run the batch', marked: true }, { step: 4, intent: 'Click Save' }]);

    // The approver declares the writes; Sign Steps signs the item with the evidence line it carries.
    const record = await sign(engine, item, '3');
    expect(record).toMatchObject({ name: 'orders', version: 1, status: 'active', writeSteps: [{ step: 3, intent: 'Run the batch' }] });
    // The UiPath wording is not accepted for something else: a line that is neither is refused.
    expect(String((await sign(engine, { ...item, evidenceLine: 'Not replayed.' })).error)).toContain('changed after it was reviewed');
  });

  it('a desktop step set that types a variable into a password field: shown as a secret, the key in it unticked, no plain variable; what is signed is unchanged', async () => {
    const password = { uia: { path: [{ controlType: 'Edit', name: 'Password' }] } };
    const doc = {
      surface: 'desktop', app: { exe: 'ErpDemo.exe' },
      steps: [
        { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.username}}' } },
        { intent: 'Type the password', fill: { field: password, value: '{{var.password}}' } },
        { intent: 'Press Enter in Password', key: { key: 'Enter', target: password } },
        { intent: 'Click Save', click: uia('btnSave', 'Button') },
      ],
    };
    const engine = importEngine(() => { throw new Error('a desktop step set is never adopted in a browser'); });
    const [data, repaired] = await run(engine, { params: docParams(doc, { stepsName: 'erp' }), items: textItem, credentials: {} });
    expect(data[0].json.error).toBeUndefined();
    expect(drafts(data[0])).toEqual([expect.objectContaining({ variables: ['username', 'password'], secretVariables: ['password'], writeCandidates: [3, 4], mayBeTypedInto: 'ErpDemo.exe' })]);
    const item = repaired[0].json;
    // The review page: the password is a secret variable, and the key pressed in its field signs in (asked unticked).
    expect((item.reviewSteps as IDataObject[])[1]).toEqual({ text: 'Type into Password', marks: ['secret variable password'] });
    expect(item.writeCandidates).toEqual([{ step: 3, intent: 'Press Enter in Password', signsIn: true }, { step: 4, intent: 'Click Save' }]);
    // The generated workflow: no plain variable for it; the note names RPA Secret Variables.
    const wf = JSON.parse(binaryText(data[0], 'workflow').toString('utf8')) as WorkflowJson;
    const runNode = wf.nodes.find((n) => n.parameters.operation === 'runSteps')!;
    expect((runNode.parameters.options as { variables: unknown }).variables).toEqual({ values: [{ name: 'username', value: '' }] });
    expect(runNode.notes).toContain('password: put it in an RPA Secret Variables credential');

    // What is signed does not change: the steps, hash and digest are those of the document's own proposal, the same as
    // with no secret variable, and Sign Steps signs the item with and without the shown-only fields alike.
    const proposal = real.desktopProposal(real.parseDesktopScript({ ...doc, name: 'erp', version: 1 }));
    expect(item.steps).toEqual(proposal.steps);
    expect(item.hash).toBe(proposal.hash);
    expect(item.digest).toBe(real.proposalDigest(proposal));
    const { secretVariables: _s, reviewSteps: _r, writeCandidates: _w, ...bare } = item;
    const at = new Date();
    const [withShown, without] = [await sign(engine, item, '4', at), await sign(engine, bare, '4', at)];
    expect(withShown).toMatchObject({ status: 'active', writeSteps: [{ step: 4, intent: 'Click Save' }] });
    for (const key of ['steps', 'hash', 'signature', 'writeSteps']) expect(withShown[key], key).toEqual(without[key]);
  });

  it('a desktop step that finds its control by its row or its place says so on the review page; Sign Steps checks the mark, and an item made before it existed still signs', async () => {
    const doc = {
      surface: 'desktop', app: { exe: 'ErpDemo.exe' },
      steps: [
        { intent: 'Click Vendor Row 1', click: { uia: { path: [{ controlType: 'DataItem', name: 'Vendor Row 1' }] } } },
        { intent: 'Click the second tab', click: { uia: { path: [{ controlType: 'Tab', automationId: 'tabs' }, { controlType: 'TabItem', index: 1 }] } } },
        // Found by what the row holds, or by an id: not by position, as the recorder judges it.
        { intent: 'Click Acme Paper Co', click: { uia: { path: [{ controlType: 'DataItem', name: 'Acme Paper Co' }] } } },
        { intent: 'Click Row 1', click: { uia: { path: [{ controlType: 'Button', automationId: 'btnRow1', name: 'Row 1' }] } } },
        { intent: 'Type the amount', fill: { field: { uia: { path: [{ controlType: 'Edit', name: 'Amount Row 2' }] } }, value: '12' } },
        { intent: 'Click Post', click: uia('btnPost', 'Button') },
      ],
    };
    const engine = importEngine(() => { throw new Error('a desktop step set is never adopted in a browser'); });
    const [data, repaired] = await run(engine, { params: docParams(doc, { stepsName: 'erp' }), items: textItem, credentials: {} });
    expect(data[0].json.error).toBeUndefined();
    const item = repaired[0].json;
    const shown = item.reviewSteps as { text: string; marks: string[] }[];
    expect(shown.map((r) => [r.text, r.marks])).toEqual([
      ['Click Vendor Row 1', [BY_ROW]],
      ['Click a control without a name', [BY_POSITION]],
      ['Click Acme Paper Co', []],
      ['Click Row 1', []],
      ['Type "12" into Amount Row 2', [BY_ROW]],
      ['Click btnPost', []],
    ]);
    // Signed with the marks, and without them (an item made before they existed); a mark put on another step, or the
    // other mark, is refused. What is signed is the same either way.
    const withMarks = await sign(engine, item, '6');
    expect(withMarks).toMatchObject({ status: 'active' });
    const older = shown.map((r) => ({ ...r, marks: r.marks.filter((m) => m !== BY_ROW && m !== BY_POSITION) }));
    const before = await sign(engine, { ...item, reviewSteps: older as unknown as IDataObject[] }, '6');
    expect(before).toMatchObject({ status: 'active' });
    for (const key of ['steps', 'hash', 'writeSteps']) expect(before[key], key).toEqual(withMarks[key]);
    const NOT_THE_STEPS = 'Sign Steps refused: the steps shown for approval are not the steps to sign: import the steps again';
    expect((await sign(engine, { ...item, reviewSteps: shown.map((r, i) => (i === 2 ? { ...r, marks: [BY_ROW] } : r)) as unknown as IDataObject[] }, '6')).error).toBe(NOT_THE_STEPS);
    expect((await sign(engine, { ...item, reviewSteps: shown.map((r, i) => (i === 0 ? { ...r, marks: [BY_POSITION] } : r)) as unknown as IDataObject[] }, '6')).error).toBe(NOT_THE_STEPS);
  });

  it('a row target on the review page names the grid, the column, the value or variable and the cell; Sign Steps builds the same list', async () => {
    const GRID = { controlType: 'DataGrid', automationId: 'gridResults' };
    const row = (column: string, equals: string, cell?: string) => ({ uia: { path: [GRID, { row: { column, equals, ...(cell ? { cell } : {}) } }] } });
    const doc = {
      surface: 'desktop', app: { exe: 'ErpDemo.exe' },
      steps: [
        { intent: 'Open the document', doubleClick: row('Document', '{{var.document}}') },
        { intent: 'Pick the first document', click: row('Document', '1000-0007') },
        { intent: 'Type the note', fill: { field: row('Document', '{{var.document}}', 'Note'), value: 'Checked' } },
        { intent: 'Tick it', check: { field: row('Document', '{{var.document}}', 'Done'), checked: true } },
        { intent: 'Read its status', read: { target: row('Document', '{{var.document}}', 'Status'), as: 'status' } },
        { intent: 'Click Post', click: uia('btnPost', 'Button') },
      ],
    };
    const engine = importEngine(() => { throw new Error('a desktop step set is never adopted in a browser'); });
    const [data, repaired] = await run(engine, { params: docParams(doc, { stepsName: 'erp' }), items: textItem, credentials: {} });
    expect(data[0].json.error).toBeUndefined();
    const item = repaired[0].json;
    const shown = item.reviewSteps as { text: string; marks: string[] }[];
    const where = 'the row of "gridResults" where "Document" is';
    expect(shown.map((r) => [r.text, r.marks])).toEqual([
      [`Double-click ${where} the variable document`, ['variable document']],
      [`Click ${where} "1000-0007"`, []],
      [`Type "Checked" into the "Note" cell of ${where} the variable document`, ['variable document']],
      [`Check the "Done" cell of ${where} the variable document`, ['variable document']],
      [`Read the "Status" cell of ${where} the variable document`, ['variable document', 'gives its text to n8n as status']],
      ['Click btnPost', []],
    ]);
    expect(JSON.stringify(shown)).not.toContain('without a name');
    // Sign Steps builds the list again from the steps and finds the same sentences.
    expect(await sign(engine, item, '6')).toMatchObject({ status: 'active' });
  });

  it("a document without a start address takes the Site Login's when Start URL is empty, as Run Steps does", async () => {
    const engine = importEngine((input) => proved(input));
    const doc = { steps: [
      { intent: 'Sign in', signIn: { username: { label: 'Partner user ID' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } } },
      { intent: 'Open the report', goto: '/acme/reports' },
      { intent: 'Export', download: { trigger: { role: 'button', name: 'Export' }, check: { name: '^LINEITEMS_' } } },
    ] };
    const [data, repaired] = await run(engine, { params: docParams(doc), items: textItem });
    expect(data[0].json.error, JSON.stringify(data[0].json).slice(0, 800)).toBeUndefined();
    expect(engine.adoptions).toHaveLength(1);
    expect(engine.adoptions[0].draft.startUrl).toBe(`${SITE.url}/acme/login`);
    expect(drafts(data[0])).toEqual([expect.objectContaining({ name: 'sap-export', adopted: true })]);
    expect(repaired).toHaveLength(1);
  });

  it('an Expected File this source does not use neither refuses a CDP browser nor counts as a step not translated', async () => {
    const cdp = { playwrightBrowserApi: { mode: 'cdp', wsUrl: 'ws://chrome.internal:9222/' }, playwrightSiteLoginApi: siteLoginData(SITE) };
    const engine = importEngine((input) => proved(input));
    const doc = { startUrl: `${SITE.url}/acme/login`, steps: [{ intent: 'Open the report', goto: '/acme/reports' }, { intent: 'Read the items', extract: { scope: { css: 'main' }, idPattern: 'SKU-\\d{4}' } }] };
    const [data] = await run(engine, { params: docParams(doc, { expectedFile: EXPECTED_FILE, idPattern: 'SKU-\\d{4}' }), items: textItem, credentials: cdp });
    expect(data[0].json.error, JSON.stringify(data[0].json).slice(0, 800)).toBeUndefined();
    expect(engine.adoptions).toHaveLength(1);
    const items = (data[0].json.report as { items: IDataObject[] }).items;
    expect(items).toContainEqual({ at: '', kind: 'converted', what: 'Expected File', reason: 'the download steps of a step document carry their own checks: Expected File is not used' });
    expect(items.filter((i) => i.kind === 'untranslated')).toEqual([]);
  });

  it("a step document's own ID Pattern is the row check when Import Steps has none, and the workflow file's Run steps carries it typed", async () => {
    const extract = (idPattern?: string) => ({ intent: 'Read the items', extract: { scope: { css: 'main' }, ...(idPattern ? { idPattern } : { item: { css: 'li' } }) } });
    const doc = (steps: IDataObject[]) => ({ startUrl: `${SITE.url}/acme/login`, steps: [{ intent: 'Open the report', goto: '/acme/reports' }, ...steps] });
    const runOptions = (item: INodeExecutionData) => (JSON.parse(binaryText(item, 'workflow').toString('utf8')) as WorkflowJson).nodes
      .filter((n) => (n.parameters as { operation?: string }).operation === 'runSteps').map((n) => (n.parameters as { options: IDataObject }).options);
    const cases: [IDataObject[], string, string | undefined, string | undefined][] = [
      [[extract('SKU-\\d{4}')], '', 'SKU-\\d{4}', 'SKU-\\d{4}'],
      [[extract('SKU-\\d{4}'), { intent: 'Read the grid', extractTable: { table: { css: 'table' }, idPattern: 'ORD-\\d+' } }], '', '(?:SKU-\\d{4})|(?:ORD-\\d+)', '(?:SKU-\\d{4})|(?:ORD-\\d+)'],
      // Import Steps' own wins.
      [[extract('SKU-\\d{4}')], 'SKU-\\d+', 'SKU-\\d+', 'SKU-\\d+'],
      // A step that reads rows without one: nothing is made up (the engine refuses it).
      [[extract('SKU-\\d{4}'), extract()], '', undefined, undefined],
      // A pattern n8n would read as an expression is never written into the file.
      [[extract('={{ 1 }}')], '', '={{ 1 }}', undefined],
    ];
    for (const [steps, typed, checked, inFile] of cases) {
      const engine = importEngine((input) => proved(input));
      const [data] = await run(engine, { params: docParams(doc(steps), { idPattern: typed, expectedFile: {} }), items: textItem });
      expect(engine.adoptions[0].output, JSON.stringify(steps)).toEqual(checked ? { idPattern: checked } : undefined);
      expect(runOptions(data[0])[0].idPattern, JSON.stringify(steps)).toBe(inFile);
    }
  });

  it('a browser step document still needs the RPA Browser credential', async () => {
    const engine = importEngine((input) => proved(input));
    const doc = { startUrl: `${SITE.url}/acme/login`, steps: [{ intent: 'Open the report', goto: '/acme/reports' }] };
    const [data] = await run(engine, { params: docParams(doc), items: textItem, credentials: { playwrightSiteLoginApi: siteLoginData(SITE) } });
    expect(data[0].json.error).toBe('This operation runs in a browser: attach an RPA Browser credential.');
    expect(details(data[0]).report).toMatchObject({ source: 'steps', steps: 1 });
    expect(engine.adoptions).toHaveLength(0);
  });

  it('a document that does not parse is refused with the parser\'s message and nothing runs', async () => {
    const engine = importEngine((input) => proved(input));
    const doc = { startUrl: `${SITE.url}/acme/login`, steps: [{ intent: 'Open the report', goto: '/acme/reports', colour: 'red' }] };
    const [data, repaired] = await run(engine, { params: docParams(doc), items: textItem });
    expect(data[0].json.error).toBe('Nothing was imported: the step document is not valid steps: steps[0] has unknown key "colour"');
    expect(details(data[0])).toMatchObject({ configError: true, report: { source: 'steps', steps: 0 } });
    expect(repaired).toEqual([]);
    expect(engine.adoptions).toHaveLength(0);
  });

  describe('steps the import cannot run go to approval marked not replayed', () => {
    // Golden strings are written out here on purpose.
    const NOT_REPLAYED = 'Not replayed: these browser steps were never run by the import, because they submit a form, download through a form, type a secret or change a password. Check every step, each form\'s target and each download before you approve.';
    const FOR_APPROVAL = 'These browser steps are not replayed at import, because they submit a form, download through a form, type a secret or change a password: they go to approval as written. Review every step, each form\'s target and each download, and supply the variables in Run steps.';
    const EXPORT_PW = 'Zip-9f3k-2xq';
    const NEW_PW = 'Next-pw-7731';
    const START = `${SITE.url}/acme/login`;
    const SIGN_IN = { intent: 'Sign in', signIn: { username: { label: 'Partner user ID' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } } };
    const OPEN = { intent: 'Open the report', goto: '/acme/reports' };
    const SUBMIT = { intent: 'Send the export', submit: { path: '/acme/reports/export', button: { role: 'button', name: 'Export CSV' } } };
    const DOCS = {
      'a download with via': { startUrl: START, steps: [SIGN_IN, OPEN, { intent: 'Export', download: { trigger: { role: 'button', name: 'Export CSV' }, via: { path: '/acme/reports/export' }, mime: ['text/csv'] } }] },
      'a secret fill': { startUrl: START, steps: [SIGN_IN, OPEN, { intent: 'Type the export password', fill: { field: { label: 'Export password' }, value: '{{var.exportPassword}}', secret: true } }] },
      'a signIn with changePassword': { startUrl: START, steps: [{ ...SIGN_IN, signIn: { ...SIGN_IN.signIn, changePassword: {
        detect: { role: 'heading', name: 'Change your password' }, new: [{ label: 'New password', exact: true }], submit: { role: 'button', name: 'Change password' }, value: '{{var.newPassword}}',
      } } }, OPEN] },
    };
    const variables = { values: [...VARIABLES.values, { name: 'exportPassword', value: EXPORT_PW }, { name: 'newPassword', value: NEW_PW }] };
    /** An engine whose adoption and browser sessions are counted, so a test can show that nothing ran. */
    const watched = () => {
      const engine = importEngine(() => { throw new Error('steps that go to approval as written are never adopted'); });
      const sessions: unknown[] = [];
      return Object.assign(engine, { sessions, openSession: async (...args: unknown[]) => { sessions.push(args); throw new Error('no browser may open'); } });
    };
    const notReplayed = async (doc: object, credentials: Record<string, IDataObject> = CREDS) => {
      const engine = watched();
      const [data, repaired] = await run(engine, { params: docParams(doc, {}, { variables }), items: textItem, credentials });
      return { engine, data, repaired };
    };

    it('a step document with a submit goes to approval not replayed, and no browser is opened', async () => {
      const { engine, data, repaired } = await notReplayed({ startUrl: START, steps: [SIGN_IN, OPEN, SUBMIT] });
      expect(data[0].json.error, JSON.stringify(data[0].json).slice(0, 800)).toBeUndefined();
      expect(engine.adoptions).toHaveLength(0);
      expect(engine.sessions).toHaveLength(0);
      expect(drafts(data[0])).toEqual([{ name: 'sap-export', steps: expect.objectContaining({ steps: [SIGN_IN, OPEN, SUBMIT] }), adopted: false, forApproval: true, reason: FOR_APPROVAL }]);
      expect(repaired).toHaveLength(1);
      const item = repaired[0];
      expect(item.binary).toBeUndefined();
      expect(item.json).toMatchObject({
        name: 'sap-export', baseVersion: null, version: 1, evidence: { count: 0, total: null, diff: { missing: [], extra: [] } }, evidenceLine: NOT_REPLAYED, attachmentNames: '',
        siteLogin: { id: SITE_LOGIN_ID, name: 'playwrightSiteLoginApi credential' },
      });
      expect((item.json.changes as IDataObject[]).map((c) => c.was)).toEqual([null, null, null]);
      // Approved, Sign Steps signs it.
      const record = await sign(engine, item.json);
      expect(record, JSON.stringify(record).slice(0, 800)).toMatchObject({ name: 'sap-export', version: 1, status: 'active' });
      // Nothing is run, so no RPA Browser credential is needed.
      const without = await notReplayed({ startUrl: START, steps: [SIGN_IN, OPEN, SUBMIT] }, { playwrightSiteLoginApi: siteLoginData(SITE) });
      expect(without.data[0].json.error).toBeUndefined();
      expect(without.repaired).toHaveLength(1);
    });

    it('a step list that types a secret says which variables and where: the last page copies them into RPA Secret Variables', async () => {
      // Names and the start site's host only: never a value.
      const host = new URL(START).host;
      for (const [doc, secret] of [[DOCS['a secret fill'], ['exportPassword']], [DOCS['a signIn with changePassword'], ['newPassword']]] as const) {
        const { data } = await notReplayed(doc);
        expect(drafts(data[0])).toEqual([expect.objectContaining({ forApproval: true, secretVariables: secret, mayBeTypedInto: host })]);
        expect(JSON.stringify(data[0].json)).not.toContain(EXPORT_PW);
        expect(JSON.stringify(data[0].json)).not.toContain(NEW_PW);
      }
      // Options → Hand Over a Place for Accounts (a Site Login's own form): the new password is each account's own, named
      // apart (accountVariables), and the workflow file reads it from the item, with Get accounts before the RPA node.
      const engine = watched();
      const [many] = await run(engine, { params: docParams(DOCS['a signIn with changePassword'], {}, { variables, handOverAccounts: true }), items: textItem, credentials: CREDS });
      expect(drafts(many[0])).toEqual([expect.objectContaining({ secretVariables: ['newPassword'], accountVariables: ['newPassword'] })]);
      const file = JSON.parse(Buffer.from(String(many[0].binary?.workflow.data), 'base64').toString('utf8')) as { nodes: { name: string; disabled?: boolean }[] };
      expect(file.nodes.find((n) => n.name === 'Get accounts')).toMatchObject({ disabled: true });
      expect(drafts((await notReplayed(DOCS['a signIn with changePassword'])).data[0])[0]).not.toHaveProperty('accountVariables');
      // No secret: neither field.
      const { data } = await notReplayed(DOCS['a download with via']);
      expect(drafts(data[0])[0]).not.toHaveProperty('secretVariables');
      expect(drafts(data[0])[0]).not.toHaveProperty('mayBeTypedInto');
    });

    it('the review page words each step from the step, the description beside it; what is signed is unchanged', async () => {
      // Descriptions that say something else than their steps do.
      const doc = { startUrl: START, steps: [
        SIGN_IN,
        { intent: 'Open the help page', goto: '/acme/reports?session=abc' },
        { intent: 'Read the total', fill: { field: { label: 'Amount' }, value: '9999' } },
        { intent: 'Click Cancel', click: { role: 'button', name: 'Pay now' } },
        { ...SUBMIT, intent: 'Close the dialog' },
      ] };
      const { engine, repaired } = await notReplayed(doc);
      const item = repaired[0].json;
      expect((item.reviewSteps as unknown as { text: string; describedAs?: string }[]).map(line)).toEqual([
        'Sign in',
        'Open /acme/reports (described differently as: Open the help page)',
        'Type into Amount: "9999" (described differently as: Read the total)',
        'Click Pay now (described differently as: Click Cancel)',
        'Click Export CSV to submit a form to POST the start site at /acme/reports/export (described differently as: Close the dialog)',
      ]);
      // What is signed does not change: the steps with their intents and the hash are those of the document's own
      // proposal, the digest covers the item without the shown-only list, and Sign Steps signs it with and without alike.
      const script = real.parseScript({ ...doc, name: 'sap-export', version: 1 });
      const proposal = real.notReplayedProposal(script);
      expect(item.steps).toEqual(proposal.steps);
      expect((item.steps as { steps: { intent: string }[] }).steps.map((s) => s.intent)).toEqual(doc.steps.map((s) => s.intent));
      expect(item.hash).toBe(proposal.hash);
      const { reviewSteps: _r, ...bare } = item;
      expect(item.digest).toBe(real.proposalDigest({ ...(bare as unknown as real.Proposal) }));
      const at = new Date();
      const [withShown, without] = [await sign(engine, item, undefined, at), await sign(engine, bare, undefined, at)];
      expect(withShown).toMatchObject({ status: 'active' });
      for (const key of ['steps', 'hash', 'signature']) expect(withShown[key], key).toEqual(without[key]);
    });

    it('a paginate\'s inner lines are checked by Sign Steps too: honest, the item signs; one inner line forged, it is refused', async () => {
      const doc = { startUrl: START, steps: [SIGN_IN, OPEN,
        { intent: 'Go through the pages', paginate: { next: { role: 'button', name: 'Next' }, until: 'absent', max: 3, each: [{ intent: 'Open the row', click: { text: 'Row' } }] } },
        SUBMIT] };
      const { engine, repaired } = await notReplayed(doc);
      const item = repaired[0].json;
      const shown = item.reviewSteps as { text: string; marks: string[]; each?: { text: string; marks: string[] }[] }[];
      // A click may open: the description is shown quietly, as the author's words.
      expect(shown[2].each).toEqual([{ text: 'Click Row', describedAs: 'Open the row', quiet: true, marks: [] }]);
      expect(await sign(engine, item)).toMatchObject({ status: 'active' });
      const forged = shown.map((r, i) => (i === 2 ? { ...r, each: [{ text: 'Open the row', marks: [] }] } : r));
      const out = await sign(engine, { ...item, reviewSteps: forged as unknown as IDataObject[] });
      expect(out.error).toBe('Sign Steps refused: the steps shown for approval are not the steps to sign: import the steps again');
      expect(out).not.toHaveProperty('signature');
      // An inner list dropped is refused as well.
      expect((await sign(engine, { ...item, reviewSteps: shown.map(({ each: _e, ...r }) => r) as unknown as IDataObject[] })).error).toMatch(/not the steps to sign/);
    });

    it('a browser step whose selector picks by place (an nth child, a first row, an XPath index) says so; a named control does not; Sign Steps checks it', async () => {
      const doc = { startUrl: START, steps: [SIGN_IN, OPEN,
        { intent: 'Click the first row', click: { css: 'table.results tbody tr:nth-child(1) a' } },
        { intent: 'Click the last row', click: { css: 'tr:last-child td' } },
        { intent: 'Type the amount', fill: { field: { css: 'input.amount', within: { css: 'tbody > tr:nth-of-type(2)' } }, value: '5' } },
        { intent: 'Click Edit', click: { css: 'xpath=//table//tr[3]//button' } },
        // Picked by what it is: not marked.
        { intent: 'Click Approve', click: { role: 'button', name: 'Approve' } },
        { intent: 'Click the row', click: { css: 'tr[data-id="42"] a' } },
        // A read takes columns by place by nature: not marked.
        { intent: 'Read the rows', extract: { scope: { css: 'table' }, item: { css: 'tbody tr' }, fields: { code: { locator: { css: 'td:nth-child(1)' } } } } },
        SUBMIT] };
      const { engine, repaired } = await notReplayed(doc);
      const item = repaired[0].json;
      const shown = item.reviewSteps as { text: string; marks: string[] }[];
      expect(shown.slice(2, 9).map((r) => r.marks)).toEqual([[BY_POSITION], [BY_POSITION], [BY_POSITION], [BY_POSITION], [], [], []]);
      expect(await sign(engine, item)).toMatchObject({ status: 'active' });
      const older = shown.map((r) => ({ ...r, marks: r.marks.filter((m) => m !== BY_POSITION) }));
      expect(await sign(engine, { ...item, reviewSteps: older as unknown as IDataObject[] })).toMatchObject({ status: 'active' });
      expect((await sign(engine, { ...item, reviewSteps: shown.map((r, i) => (i === 6 ? { ...r, marks: [BY_POSITION] } : r)) as unknown as IDataObject[] })).error).toMatch(/not the steps to sign/);
    });

    it('the description is its own field: a marker phrase, brackets or angle brackets in a name, a value or a description stay where they are; Sign Steps refuses a forged, removed or older entry', async () => {
      const MARK = ' (described differently as: ';
      const doc = { startUrl: START, steps: [
        SIGN_IN,
        // A description that holds the marker and brackets.
        { intent: `Open the list${MARK}Click Pay now) <b>`, fill: { field: { label: 'Amount' }, value: '1' } },
        // A control name and a typed value that hold it.
        { intent: 'Click it', click: { role: 'button', name: `Save${MARK}Delete all) <i>` } },
        { intent: 'Type it', fill: { field: { label: 'Note' }, value: `x${MARK}y) <b>z</b>` } },
        SUBMIT,
      ] };
      const { engine, repaired } = await notReplayed(doc);
      const item = repaired[0].json;
      const shown = item.reviewSteps as { text: string; describedAs?: string; quiet?: true; marks: string[] }[];
      expect(shown.slice(1, 4)).toEqual([
        { text: 'Type into Amount: "1"', describedAs: `Open the list${MARK}Click Pay now) <b>`, marks: [] },
        // A name with a bracket is quoted (shownName), so it reads as one name; the description stays apart.
        { text: `Click "Save${MARK}Delete all) <i>"`, describedAs: 'Click it', quiet: true, marks: [] },
        { text: `Type into Note: "x${MARK}y) <b>z</b>"`, describedAs: 'Type it', quiet: true, marks: [] },
      ]);
      expect(await sign(engine, item)).toMatchObject({ status: 'active' });
      const refused = async (reviewSteps: object[]) => (await sign(engine, { ...item, reviewSteps: reviewSteps as unknown as IDataObject[] })).error;
      const NOT_THE_STEPS = 'Sign Steps refused: the steps shown for approval are not the steps to sign: import the steps again';
      // A forged description, a description removed, one added where the steps have none.
      expect(await refused(shown.map((r, i) => (i === 1 ? { ...r, describedAs: 'Type the amount' } : r)))).toBe(NOT_THE_STEPS);
      expect(await refused(shown.map((r, i) => (i === 1 ? { text: r.text, marks: r.marks } : r)))).toBe(NOT_THE_STEPS);
      expect(await refused(shown.map((r, i) => (i === 0 ? { ...r, describedAs: 'Sign in as the admin' } : r)))).toBe(NOT_THE_STEPS);
      // The warning ("Open the list" on a step that types) made quiet is refused; a quiet one shown as a warning, as an
      // item made before the mark shows it, says more and is signed.
      expect(await refused(shown.map((r, i) => (i === 1 ? { ...r, quiet: true } : r)))).toBe(NOT_THE_STEPS);
      expect(await refused(shown.map((r, i) => (i === 2 ? { ...r, quiet: 'yes' } : r)))).toBe(NOT_THE_STEPS);
      expect((await sign(engine, { ...item, reviewSteps: shown.map(({ quiet: _q, ...r }) => r) as unknown as IDataObject[] })).status).toBe('active');
      // An item made before the description had its own field carries it inside the sentence: refused, never signed.
      const older = shown.map(({ describedAs, ...r }) => (describedAs === undefined ? r : { ...r, text: `${r.text} (described as: ${describedAs})` }));
      expect(await refused(older)).toBe(NOT_THE_STEPS);
    });

    it.each(Object.entries(DOCS))('the same for %s', async (_kind, doc) => {
      const { engine, data, repaired } = await notReplayed(doc);
      expect(data[0].json.error, JSON.stringify(data[0].json).slice(0, 800)).toBeUndefined();
      expect(engine.adoptions).toHaveLength(0);
      expect(engine.sessions).toHaveLength(0);
      expect(drafts(data[0])).toEqual([expect.objectContaining({ adopted: false, forApproval: true, reason: FOR_APPROVAL })]);
      expect(repaired).toHaveLength(1);
      expect(repaired[0].json.evidenceLine).toBe(NOT_REPLAYED);
      // The import no longer says to sign them with Sign Steps: Sign Steps takes this item.
      expect(JSON.stringify(data)).not.toContain('script_untrusted');
      expect((await sign(engine, repaired[0].json)).status).toBe('active');
      expect(JSON.stringify([data, repaired])).not.toContain(EXPORT_PW);
      expect(JSON.stringify([data, repaired])).not.toContain(NEW_PW);
    });

    it("its safety flags name the form's method, host and path, and the secret fill's variable name, never a value", async () => {
      const fill = DOCS['a secret fill'].steps[2];
      const { data, repaired } = await notReplayed({ startUrl: START, steps: [SIGN_IN, OPEN, fill, SUBMIT] });
      const item = repaired[0].json;
      expect(item.safetyFlags).toEqual([
        `form submission: POST ${SITE.host}/acme/reports/export`, `host: ${SITE.host}`, 'secret fill: a step types the run variable {{var.exportPassword}}',
      ]);
      expect(item.safetyLine).toBe((item.safetyFlags as string[]).join('; '));
      expect(repaired[0].json.digest).toBe(real.proposalDigest({ ...(item as unknown as real.Proposal) }));
      expect(JSON.stringify([data, repaired])).not.toContain(EXPORT_PW);
      const password = DOCS['a signIn with changePassword'];
      const changed = await notReplayed(password);
      expect(changed.repaired[0].json.safetyFlags).toContain('password change: a step sets a new password from the run variable {{var.newPassword}}');
      expect(JSON.stringify(changed.repaired)).not.toContain(NEW_PW);
    });

    it('a document Sign Steps would refuse (a submit to a host that is not allowed) is refused at import with that reason', async () => {
      const elsewhere = { ...SUBMIT, submit: { ...SUBMIT.submit, host: 'forms.other.net', path: '/send' } };
      const doc = { startUrl: START, steps: [SIGN_IN, OPEN, elsewhere] };
      const { engine, data, repaired } = await notReplayed(doc);
      expect(repaired).toEqual([]);
      expect(engine.sessions).toHaveLength(0);
      const reason = 'step "Send the export": POST forms.other.net/send is not an allowed submission';
      expect(data[0].json.error).toBe(`policy_violation: ${reason}`);
      expect(details(data[0]).drafts).toEqual([expect.objectContaining({ adopted: false, code: 'policy_violation', reason })]);
      // Nothing ran, and the guidance says so.
      const thrown = await run(watched(), { params: docParams(doc, {}, { variables }), items: textItem, continueOnFail: false }).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(NodeOperationError);
      expect((thrown as NodeOperationError).description).toBe(
        'policy_violation: The steps were checked against the rules that Sign Steps and Run Steps apply, and were not run: the message says which rule they break. Correct the step document, or the Site Login\'s settings, and import it again.',
      );
      // Sign Steps, given the same steps for approval, refuses them with the same reason.
      const script = real.parseScript({ ...doc, name: 'sap-export', version: 1 });
      const item = repairedStepsJson(engine, real.notReplayedProposal(script), '', { notReplayed: true });
      expect(String((await sign(engine, item)).error)).toContain(reason);
    });
  });
});

describe('Import Steps: what an import left out', () => {
  // The Chrome fixture's report has one step not translated and five drops that change nothing the bot does (a viewport
  // change, a scroll, focus clicks, XPath and pierce selectors): only the step that matters is left out.
  const LEFT_OUT = [
    'step 11, Wait for a JavaScript condition: steps do not run page JavaScript: add a waitFor on what the page shows when it is ready',
  ];
  const sign = async (engine: Engine, json: IDataObject, writeSteps?: string) => {
    const p = { ...signStepsParams(), ...(writeSteps !== undefined ? { writeSteps } : {}) };
    const [out] = await executeSignSteps(nodeContext({ params: p, rawParameters: p, items: [{ json }], credentials: credentialsV2(SITE), continueOnFail: true }), engine);
    return out[0].json;
  };

  it('an import with an untranslated step puts it into leftOut, bound by the digest, and the item signs', async () => {
    const engine = importEngine((input) => proved(input));
    const [data, repaired] = await run(engine);
    const item = repaired[0].json;
    expect(item.leftOut).toEqual(LEFT_OUT);
    expect(item.leftOutList).toBe(LEFT_OUT.join('\n'));
    // Never a note of another kind (a typed value removed as a secret, a converted step).
    const report = (data[0].json.report as { items: IDataObject[] }).items;
    expect(report.some((i) => i.kind === 'secret')).toBe(true);
    expect(JSON.stringify(item.leftOut)).not.toContain('sign-in value');
    const { leftOut: _l, leftOutList: _s, ...rest } = item;
    expect(item.digest).toBe(real.proposalDigest({ ...(rest as unknown as real.Proposal), leftOut: LEFT_OUT }));
    expect((await sign(engine, item)).status).toBe('active');
    expect(String((await sign(engine, rest)).error)).toContain('the repaired steps changed after they were reviewed');
  });

  it('a drop marked notNeeded stays in the report and is not left out; a drop for want of a selector is', async () => {
    const result = () => ({
      drafts: [chromeDraft('sap-export')], report: { source: 'chrome' as const, steps: 9, items: [
        { at: 'step 1', kind: 'dropped' as const, what: 'Viewport changes (1)', reason: "the node's Viewport option sets the window size", notNeeded: true as const },
        { at: 'step 3', kind: 'dropped' as const, what: 'Clicks into a field before typing (2)', reason: 'typing into a field focuses it, so the click before it is not needed', notNeeded: true as const },
        { at: 'step 4', kind: 'dropped' as const, what: 'Click Status', reason: 'no selector the import can use' },
      ] },
    });
    const [data, repaired] = await run(importEngine((input) => proved(input), result));
    const report = (data[0].json.report as { items: IDataObject[] }).items;
    expect(report.filter((i) => i.notNeeded === true).map((i) => i.what)).toEqual(['Viewport changes (1)', 'Clicks into a field before typing (2)']);
    expect(repaired[0].json.leftOut).toEqual(['step 4, Click Status: no selector the import can use']);
  });

  it('no typed value appears in leftOut', async () => {
    // A report line that quotes a Site Login value (as a source might) is masked as the report is.
    const withValue = () => {
      const r = chromeDraft('sap-export');
      return {
        drafts: [r], report: { source: 'chrome' as const, steps: 9, items: [
          { at: 'step 7', kind: 'untranslated' as const, what: `Type "${SECRETS.password}" into Notes`, reason: `the value ${SECRETS.username} is not imported` },
        ] },
      };
    };
    const engine = importEngine((input) => proved(input), withValue);
    const [data, repaired] = await run(engine);
    const text = JSON.stringify([data, repaired]);
    for (const secret of [SECRETS.username, SECRETS.password, SECRETS.totpSecret]) expect(text).not.toContain(secret);
    expect(repaired[0].json.leftOut).toEqual(['step 7, Type "[secret]" into Notes: the value [secret] is not imported']);
    // The real import of the fixture types three sign-in values; none is in leftOut.
    const [, fromFixture] = await run(importEngine((input) => proved(input)));
    for (const secret of [SECRETS.username, SECRETS.password, SECRETS.totpSecret]) expect(JSON.stringify(fromFixture[0].json.leftOut)).not.toContain(secret);
  });

  it('a desktop item and a not-replayed item carry the left-out lines too; with none, no field', async () => {
    const uia = (automationId: string, controlType = 'Edit') => ({ uia: { path: [{ controlType, automationId }] } });
    const desktopScript = real.parseDesktopScript({
      surface: 'desktop', name: 'orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps: [{ intent: 'Click Save', click: uia('btnSave', 'Button') }],
    });
    const line = { at: 'Main.xaml', kind: 'untranslated' as const, what: 'Take a screenshot', reason: 'image activities are not imported' };
    const engine = importEngine(() => { throw new Error('never adopted'); }, () => ({
      drafts: [], desktopDrafts: [{ name: 'orders', script: desktopScript, writeCandidates: [1], variables: [], secretVariables: [] }],
      report: { source: 'uipath', steps: 1, items: [line] },
    }));
    const [, repaired] = await run(engine, { params: params({ source: 'uipath', stepsName: 'orders', expectedFile: {} }), credentials: {} });
    expect(repaired[0].json.leftOut).toEqual(['Main.xaml, Take a screenshot: image activities are not imported']);
    expect((await sign(engine, repaired[0].json, '1')).status).toBe('active');
    const { leftOut: _l, leftOutList: _s, ...removed } = repaired[0].json;
    expect(String((await sign(engine, removed, '1')).error)).toContain('the repaired steps changed after they were reviewed');

    // A step document that writes: nothing was left out, so no field.
    const doc = { startUrl: `${SITE.url}/acme/login`, steps: [{ intent: 'Send the export', submit: { path: '/acme/reports/export', button: { role: 'button', name: 'Export CSV' } } }] };
    const [, notReplayed] = await run(importEngine(() => { throw new Error('never adopted'); }), {
      params: params({ source: 'steps', inputFrom: 'text', sourceText: JSON.stringify(doc), expectedFile: {} }), items: [{ json: {} }],
    });
    expect(notReplayed).toHaveLength(1);
    expect(notReplayed[0].json).not.toHaveProperty('leftOut');
    expect(notReplayed[0].json).not.toHaveProperty('leftOutList');
  });
});

describe('Import Steps: steps the test run stopped in at a request they send (partly replayed)', () => {
  it('goes to approval with the requests found, as a list for approval, not as passed', async () => {
    const engine = importEngine((input) => {
      const script: Script = { ...input.draft, version: 1 };
      const proposal = real.partlyReplayedProposal(script, (s) => s, { found: [{ step: 2, method: 'POST', host: 'erp.example.com', path: '/export' }], stoppedAt: 2 });
      return { ok: true, lane: 'script', proposal, digest: real.proposalDigest(proposal), llmCalls: 0, durationMs: 1000 };
    });
    const [data, repaired] = await run(engine);
    expect(drafts(data[0])[0]).toMatchObject({
      adopted: false, forApproval: true,
      reason: "The import's test run stopped at step 2, at a request these steps send that an import never sends: they go to approval partly replayed. Tick the requests they need on the review page, and check every step from step 2 on.",
    });
    expect(repaired).toHaveLength(1);
    expect(repaired[0].json).toMatchObject({
      evidence: { stoppedAt: 2, blocked: [{ step: 2, method: 'POST', host: 'erp.example.com', path: '/export' }] },
      requestsFound: [{ step: 2, label: 'Step 2 sends POST erp.example.com/export' }],
    });
    expect(String(repaired[0].json.evidenceLine)).toMatch(/^Partly replayed: step 1 ran in the import's test run, which stopped at step 2\./);
  });
});
