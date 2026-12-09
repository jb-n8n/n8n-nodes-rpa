// The hand-written step-document JSON Schema mirrors parseScript. Every document the project ships or builds
// validates, and invalid documents parseScript rejects fail the schema too. The rules the schema cannot express are
// pinned at the end, so a change to either side shows up here.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { importSource } from '../src/import/index.js';
import type { ImportOptions, ImportSource } from '../src/import/types.js';
import { isDesktopDocument, parseScript } from '../src/steps/parse.js';
import { MAX_STEP_TIMEOUT_MS, STEP_VERBS } from '../src/types.js';
import { baselineScript, erpScript, ERP_CHECK, fioriScript, reportScript, SAP_VARS, SECRETS, SIGN_IN_STEPS, webguiScript } from './helpers.js';

const ROOT = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');
const SCHEMA_ID = 'steps.schema.json';
const schema = JSON.parse(read('packages/engine/schema/steps.schema.json')) as Record<string, unknown>;
const ajv = new Ajv({ allErrors: true });
ajv.addSchema(schema, SCHEMA_ID);
const validateDocument = ajv.getSchema(SCHEMA_ID)!;
const validateStep = ajv.getSchema(`${SCHEMA_ID}#/definitions/step`)!;

const errorsOf = (v: typeof validateDocument) => ajv.errorsText(v.errors);
const parses = (doc: unknown) => {
  try {
    parseScript(doc);
    return true;
  } catch {
    return false;
  }
};

/** Fenced ```json blocks of a Markdown file: whole step documents, or single steps (an object with an intent). */
function jsonBlocks(path: string): unknown[] {
  return [...read(path).matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]) as unknown);
}
const isStep = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v) && 'intent' in v;

/** Literal step documents in the templates (an RPA node's Steps that is not an expression). */
function templateDocuments(): { at: string; doc: unknown }[] {
  const dir = new URL('packages/n8n-nodes-rpa/templates/', ROOT);
  const out: { at: string; doc: unknown }[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const t = JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as { nodes: { name: string; type: string; parameters: Record<string, unknown> }[] };
    for (const n of t.nodes) {
      const steps = n.parameters.steps;
      if (!n.type.endsWith('.playwright') || steps === undefined || steps === '') continue;
      if (typeof steps === 'string' && steps.startsWith('=')) continue; // mapped from a Data Table row at run time
      out.push({ at: `${file} ${n.name}`, doc: typeof steps === 'string' ? JSON.parse(steps) : steps });
    }
  }
  return out;
}

/** The sample step documents the guides tell a person to upload as they are (docs/samples), browser and desktop. */
function allSampleDocuments(): { at: string; doc: unknown }[] {
  const dir = new URL('docs/samples/', ROOT);
  return readdirSync(dir).filter((f) => f.endsWith('.steps.json')).map((f) => ({ at: `docs/samples/${f}`, doc: JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as unknown }));
}
/** The browser samples, checked here with parseScript; steps-check.test.ts checks every sample, desktop ones too, against the schema. */
const sampleDocuments = () => allSampleDocuments().filter((d) => !isDesktopDocument(d.doc));

/** The UiPath fixture project, zipped as Studio exports it. */
function uipathZip(): Buffer {
  const dir = fileURLToPath(new URL('./fixtures/import/uipath-sap-report/', import.meta.url));
  const entries: Record<string, Uint8Array> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) walk(path);
      else entries[`SAP Line Item Report/${relative(dir, path).split('\\').join('/')}`] = strToU8(readFileSync(path, 'utf8'));
    }
  };
  walk(dir);
  return Buffer.from(zipSync(entries));
}

/** Every draft the import fixtures give, with and without a Site Login, with and without an Expected File. */
function fixtureDrafts(): { at: string; doc: unknown }[] {
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/import/${name}`, import.meta.url));
  const sources: [ImportSource, Buffer][] = [
    ['chrome', fixture('chrome-sap-export.json')],
    ['playwright', fixture('playwright-sap-export.ts.txt')],
    ['uipath', uipathZip()],
  ];
  const variants: [string, ImportOptions][] = [
    ['site login + expected file', { name: 'sap-export', hasSiteLogin: true, secrets: SECRETS, vars: SAP_VARS, download: { mime: ['text/csv'], check: ERP_CHECK } }],
    ['site login', { name: 'sap-export', hasSiteLogin: true, secrets: SECRETS }],
    ['no site login', { name: 'sap-export', hasSiteLogin: false }],
  ];
  const out: { at: string; doc: unknown }[] = [];
  for (const [source, data] of sources) for (const [label, opts] of variants) {
    for (const d of importSource(source, data, opts).drafts) out.push({ at: `${source} (${label}) ${d.name}`, doc: d.script });
  }
  return out;
}

const URL_BASE = 'http://localhost:8080';
const loc = { css: '#x' };
/** Locators with a run variable where the run renders it (a role's name, a visible text). */
const V_ROLE = { role: 'button', name: '{{var.who}}' };
const V_TEXT = { text: 'Row {{var.who}}' };
/** One document with every verb and every optional field parseScript knows, so the schema is checked for breadth. */
const EVERY_FIELD = {
  name: 'every-field',
  version: 3,
  startUrl: `${URL_BASE}/start`,
  interrupts: [{ target: { css: '#cookie', within: { role: 'dialog' } }, click: { role: 'button', name: 'OK', exact: true } }],
  steps: [
    { intent: 'Open', goto: `${URL_BASE}/start`, waitUntil: 'networkidle', timeoutMs: 100, checkpoint: false, optional: false },
    { intent: 'Sign in', signIn: { username: { label: 'User' }, next: { role: 'button', name: 'Next' }, password: { label: 'Password' }, submit: { role: 'button', name: 'Go' }, totp: { field: { label: 'Code' }, submit: { text: 'Verify' } },
      changePassword: { detect: { role: 'heading', name: 'Change your password' }, current: { label: 'Current password' }, new: [{ label: 'New password' }, { label: 'Confirm' }], submit: { role: 'button', name: 'Change' }, value: '{{ var.newPassword }}' } } },
    { intent: 'Click', click: { role: 'link', name: '', exact: false, frame: 'iframe#a', within: { testId: 'nav', within: { css: 'body' } }, fallbacks: [{ css: '#a' }, { text: 'A', exact: true }, { label: 'L' }, { testId: 't' }, { role: 'tab', within: { css: 'nav' } }] }, when: { visible: { css: '#c', fallbacks: [{ css: '#d' }] } }, expect: { url: '/next', heading: 'Next', visible: { text: 'Done' } } },
    { intent: 'Fill', fill: { field: { label: 'Name' }, value: '' } },
    { intent: 'Select', select: { field: { label: 'Kind' }, value: '{{var.kind}}' } },
    { intent: 'Select many', select: { field: { label: 'Kinds' }, value: ['a', '{{var.kind}}'] } },
    { intent: 'Open one by variable', click: { role: 'link', name: '{{var.item}}' } },
    { intent: 'Open one by its text', click: { text: '{{var.item}} details', within: { role: 'region', name: '{{ var.region }}' }, fallbacks: [{ role: 'link', name: '{{var.item}}' }, { text: '{{var.item}}' }] }, when: { visible: V_TEXT }, expect: { visible: V_ROLE } },
    { intent: 'Download by variable path', download: { trigger: { text: 'Export' }, via: { path: '/export/{{var.id}}' } } },
    { intent: 'Close the banner while it shows', click: { css: '#banner-close' }, when: { hidden: { text: 'Loading {{var.item}}' } } },
    { intent: 'Pick the full report', click: { text: 'Full' }, when: { var: 'mode', equals: 'full' } },
    { intent: 'Pick the short report', click: { text: 'Short' }, when: { var: '_mode2', notEquals: '' } },
    { intent: 'Read more pages when asked', when: { var: 'mode', equals: 'all' }, paginate: { next: { text: 'Next' }, until: 'absent', max: 2, each: [{ intent: 'Open', click: loc }] } },
    { intent: 'Export each page while more show', when: { visible: { text: 'More' } }, paginate: { next: { text: 'Next' }, until: 'absent', max: 2, each: [{ intent: 'Export', download: { trigger: loc } }] } },
    { intent: 'Check', check: { field: { label: 'Agree' }, checked: false } },
    { intent: 'Check default', check: { field: { label: 'Agree' } } },
    { intent: 'Click all', clickAll: { target: loc, max: 100 } },
    { intent: 'Wait', waitFor: { target: loc, state: 'attached', hasText: 'ok', minCount: 10000 } },
    { intent: 'Wait for a response', waitFor: { response: { urlContains: '/api' } } },
    {
      intent: 'Pages',
      paginate: {
        next: { text: 'Next' }, until: 'disabled', max: 1, nextWaitMs: 0,
        each: [
          { intent: 'Rows', extract: { scope: { css: 'main' }, item: { css: 'li' }, textMode: 'text', fields: { a: { locator: { css: 'a' }, attribute: 'href' }, b: { pattern: 'B-\\d+' }, c: { locator: { css: 'c' } } } } },
          { intent: 'Inner click', click: loc },
        ],
      },
    },
    { intent: 'Extract by id', extract: { scope: { css: 'main' }, idPattern: 'N-\\d+' } },
    { intent: 'Submit', submit: { button: loc, path: '/save', host: 'localhost:8080', method: 'post' } },
    { intent: 'Download', download: { trigger: loc, via: { path: '/export', host: 'localhost', method: 'GET' }, maxBytes: 209715200, mime: ['text/csv'], check: { name: '^a', minBytes: 1, columns: ['A'], minRows: 0 } } },
    { intent: 'Popup', popup: { trigger: loc } },
    { intent: 'Detect', detect: { name: 'after', checks: { ok: loc, failed: { text: 'Error' } }, require: 'ok' } },
    { intent: 'Shot', screenshot: { capture: 'element', element: loc } },
    { intent: 'Full shot', screenshot: { capture: 'full' } },
    { intent: 'PDF', pdf: { paper: 'Letter', background: true } },
    { intent: 'PDF default', pdf: {} },
    { intent: 'Read', read: { what: 'url' } },
    { intent: 'Table', extractTable: { table: loc, idPattern: 'T\\d' } },
    { intent: 'Table without id', extractTable: { table: loc } },
    { intent: 'Search', press: { key: 'Enter', target: { label: 'Search', fallbacks: [{ text: '{{var.field}}' }] } } },
    { intent: 'Next field', press: { key: 'Ctrl+Alt+Shift+F12' } },
    { intent: 'Select all', press: { key: 'Ctrl+A' }, when: { var: 'mode', equals: 'all' } },
    { intent: 'Open the menu', hover: { role: 'button', name: '{{var.menu}}', within: { css: 'nav' } } },
    { intent: 'Pick another', click: { text: 'Beta' }, modifiers: ['Ctrl', 'Shift', 'Alt'] },
  ],
};

describe('the step-document JSON Schema', () => {
  it('is draft-07 (what ajv supports by default) and compiles in the default strict mode of ajv', () => {
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(validateDocument).toBeTypeOf('function');
    expect(validateStep).toBeTypeOf('function');
  });

  it('names every step verb', () => {
    const verbs = ((schema.definitions as Record<string, { oneOf: { $ref: string }[] }>).step.oneOf).map((r) => r.$ref.replace('#/definitions/verb-', ''));
    expect(verbs).toEqual([...STEP_VERBS]);
  });

  it("the schema's step timeoutMs maximum is MAX_STEP_TIMEOUT_MS", () => {
    const step = (schema.definitions as Record<string, { properties: Record<string, { maximum?: number }> }>).step;
    expect(step.properties.timeoutMs.maximum).toBe(MAX_STEP_TIMEOUT_MS);
  });

  it('every template, steps reference example and import fixture draft validates against the step schema', () => {
    const helpers = [baselineScript(URL_BASE), reportScript(URL_BASE), webguiScript(URL_BASE), fioriScript(URL_BASE), erpScript(URL_BASE), { startUrl: URL_BASE, steps: SIGN_IN_STEPS }];
    const docs: { at: string; doc: unknown }[] = [
      ...templateDocuments(),
      ...['README.md', 'docs/reference/steps.md', 'docs/guides/move-a-bot.md'].flatMap((page) => jsonBlocks(page).map((doc, i) => ({ at: `${page} block ${i}`, doc }))),
      ...jsonBlocks('docs/onboarding/sap-lookalike.md').map((doc, i) => ({ at: `sap-lookalike block ${i}`, doc })),
      ...sampleDocuments(),
      ...fixtureDrafts(),
      ...helpers.map((doc, i) => ({ at: `test helper ${i}`, doc })),
      { at: 'every field', doc: EVERY_FIELD },
    ];
    // Templates map their steps from the playwright_steps Data Table, so none carries a literal document today.
    expect(templateDocuments()).toEqual([]);
    expect(sampleDocuments().map((d) => d.at)).toContain('docs/samples/sandbox-line-items.steps.json');
    expect(jsonBlocks('docs/reference/steps.md').length).toBeGreaterThanOrEqual(5);
    // chrome and playwright: one draft each per variant; uipath: one per browser sequence per variant.
    expect(fixtureDrafts().length).toBeGreaterThanOrEqual(6);
    for (const { at, doc } of docs) {
      if (isStep(doc)) {
        expect(validateStep(doc), `${at}: ${errorsOf(validateStep)}`).toBe(true);
        expect(parses({ startUrl: URL_BASE, steps: [doc] }), at).toBe(true);
      } else {
        expect(validateDocument(doc), `${at}: ${errorsOf(validateDocument)}`).toBe(true);
        expect(parses(doc), at).toBe(true);
      }
    }
  });

  it('the schema rejects what parseScript rejects for a sample of invalid documents', () => {
    const doc = (...steps: unknown[]) => ({ startUrl: URL_BASE, steps });
    const step = (extra: Record<string, unknown>) => ({ intent: 'x', ...extra });
    const invalid: [string, unknown][] = [
      ['not an object', 'steps'],
      ['an unknown top-level key', { ...doc(step({ click: loc })), $schema: './steps.schema.json' }],
      ['empty steps', doc()],
      ['more than 200 steps', doc(...Array.from({ length: 201 }, () => step({ click: loc })))],
      ['a startUrl that is not http(s)', { startUrl: 'ftp://example.com/', steps: [step({ click: loc })] }],
      ['a version of 0', { ...doc(step({ click: loc })), version: 0 }],
      // The name as signing takes it (document-limits.ts): 1 to 1,024 characters with no control characters.
      ['a name over 1,024 characters', { ...doc(step({ click: loc })), name: 'n'.repeat(1025) }],
      ['a name with a tab', { ...doc(step({ click: loc })), name: 'orders\texport' }],
      ['a name with a line break', { ...doc(step({ click: loc })), name: 'orders\nexport' }],
      ['a name with a C1 control', { ...doc(step({ click: loc })), name: 'orders\u0085export' }],
      ['a name with DEL', { ...doc(step({ click: loc })), name: 'orders\u007f' }],
      ['two verbs in one step', doc(step({ click: loc, popup: { trigger: loc } }))],
      ['no verb', doc(step({}))],
      ['no intent', doc({ click: loc })],
      ['an intent over 200 characters', doc({ intent: 'x'.repeat(201), click: loc })],
      ['waitUntil on a click', doc(step({ click: loc, waitUntil: 'load' }))],
      ['a bad waitUntil', doc(step({ goto: `${URL_BASE}/a`, waitUntil: 'idle' }))],
      ['timeoutMs below 100', doc(step({ click: loc, timeoutMs: 50 }))],
      ['timeoutMs above 300000', doc(step({ click: loc, timeoutMs: 300_001 }))],
      ['a locator with two kinds', doc(step({ click: { role: 'button', css: '#b' } }))],
      ['a locator with no kind', doc(step({ click: { name: 'Go' } }))],
      ['an empty locator value', doc(step({ click: { text: '' } }))],
      ['an unknown locator key', doc(step({ click: { css: '#a', nth: 1 } }))],
      ['nested fallbacks', doc(step({ click: { css: '#a', fallbacks: [{ css: '#b', fallbacks: [{ css: '#c' }] }] } }))],
      ['fallbacks inside within', doc(step({ click: { css: '#a', within: { css: '#w', fallbacks: [{ css: '#v' }] } } }))],
      ['six fallbacks', doc(step({ click: { css: '#a', fallbacks: Array.from({ length: 6 }, (_, i) => ({ css: `#f${i}` })) } }))],
      ['fallbacks on an interrupt', { ...doc(step({ click: loc })), interrupts: [{ target: { css: '#a', fallbacks: [{ css: '#b' }] }, click: loc }] }],
      ['signIn inside paginate', doc(step({ paginate: { next: loc, until: 'absent', max: 2, each: [step({ signIn: { username: loc, password: loc, submit: loc } })] } }))],
      ['nested paginate', doc(step({ paginate: { next: loc, until: 'absent', max: 2, each: [step({ paginate: { next: loc, until: 'absent', max: 2, each: [step({ click: loc })] } })] } }))],
      ['a signIn locator in a frame', doc(step({ signIn: { username: { label: 'U', frame: 'iframe' }, password: loc, submit: loc } }))],
      ['a signIn next in a frame', doc(step({ signIn: { username: loc, next: { text: 'Next', frame: 'iframe' }, password: loc, submit: loc } }))],
      ['a signIn next that is not a locator', doc(step({ signIn: { username: loc, next: 'Next', password: loc, submit: loc } }))],
      ['a signIn without submit', doc(step({ signIn: { username: loc, password: loc } }))],
      ['a fill without a value', doc(step({ fill: { field: loc } }))],
      ['clickAll max 101', doc(step({ clickAll: { target: loc, max: 101 } }))],
      ['a waitFor with neither target nor response', doc(step({ waitFor: { state: 'visible' } }))],
      ['an extract without idPattern or item', doc(step({ extract: { scope: loc } }))],
      ['a field with both locator and pattern', doc(step({ extract: { scope: loc, idPattern: 'a', fields: { f: { locator: loc, pattern: 'p' } } } }))],
      ['a field attribute without a locator', doc(step({ extract: { scope: loc, idPattern: 'a', fields: { f: { pattern: 'p', attribute: 'href' } } } }))],
      ['a submit path without a leading slash', doc(step({ submit: { button: loc, path: 'save' } }))],
      ['a submit method outside the list', doc(step({ submit: { button: loc, path: '/save', method: 'HEAD' } }))],
      ['a download check with minRows -1', doc(step({ download: { trigger: loc, check: { minRows: -1 } } }))],
      ['a download with 51 required columns', doc(step({ download: { trigger: loc, check: { columns: Array.from({ length: 51 }, (_, i) => `c${i}`) } } }))],
      ['an empty mime list', doc(step({ download: { trigger: loc, mime: [] } }))],
      ['a detect with no checks', doc(step({ detect: { name: 'd', checks: {} } }))],
      ['an element screenshot without its element', doc(step({ screenshot: { capture: 'element' } }))],
      ['an element on a full screenshot', doc(step({ screenshot: { capture: 'full', element: loc } }))],
      ['a pdf on A3', doc(step({ pdf: { paper: 'A3' } }))],
      ['a read of cookies', doc(step({ read: { what: 'cookies' } }))],
      ['optional as a string', doc(step({ click: loc, optional: 'yes' }))],
      ['a when without visible', doc(step({ click: loc, when: {} }))],
      ['a when with two forms', doc(step({ click: loc, when: { visible: loc, hidden: loc } }))],
      ['a when with a locator and a variable', doc(step({ click: loc, when: { visible: loc, var: 'm', equals: 'x' } }))],
      ['a when with an unknown key', doc(step({ click: loc, when: { hidden: loc, script: 'x' } }))],
      ['a when with equals beside a locator', doc(step({ click: loc, when: { hidden: loc, equals: 'x' } }))],
      ['a when variable without equals or notEquals', doc(step({ click: loc, when: { var: 'm' } }))],
      ['a when variable with both equals and notEquals', doc(step({ click: loc, when: { var: 'm', equals: 'a', notEquals: 'b' } }))],
      ['a when variable name that starts with a digit', doc(step({ click: loc, when: { var: '1m', equals: 'x' } }))],
      ['a when variable name written as a template', doc(step({ click: loc, when: { var: '{{var.m}}', equals: 'x' } }))],
      ['a when value that holds {{', doc(step({ click: loc, when: { var: 'm', equals: '{{var.other}}' } }))],
      ['a when notEquals that is not a string', doc(step({ click: loc, when: { var: 'm', notEquals: 1 } }))],
      ['an unknown expect key', doc(step({ click: loc, expect: { title: 'T' } }))],
      ['a press of a letter', doc(step({ press: { key: 'a' } }))],
      ['a press of a paste', doc(step({ press: { key: 'Ctrl+V' } }))],
      ['a press of a Windows-key chord', doc(step({ press: { key: 'Win+R' } }))],
      ['a press of an empty key', doc(step({ press: { key: '' } }))],
      ['a press of a variable key', doc(step({ press: { key: '{{var.key}}' } }))],
      ['a press with modifiers out of order', doc(step({ press: { key: 'Shift+Ctrl+Tab' } }))],
      ['a press without a key', doc(step({ press: { target: loc } }))],
      ['a press with an unknown key', doc(step({ press: { key: 'Tab', text: 'x' } }))],
      ['a hover that is not a locator', doc(step({ hover: 'Reports' }))],
      ['empty modifiers', doc(step({ click: loc, modifiers: [] }))],
      ['repeated modifiers', doc(step({ click: loc, modifiers: ['Ctrl', 'Ctrl'] }))],
      ['an unknown modifier', doc(step({ click: loc, modifiers: ['Meta'] }))],
      ['modifiers on a hover', doc(step({ hover: loc, modifiers: ['Ctrl'] }))],
      ['modifiers on a press', doc(step({ press: { key: 'Enter' }, modifiers: ['Ctrl'] }))],
      ['a secret fill with text around the template', doc(step({ fill: { field: loc, value: 'x{{var.p}}', secret: true } }))],
      ['a secret fill with a literal', doc(step({ fill: { field: loc, value: 'literal', secret: true } }))],
      ['a secret that is not a boolean', doc(step({ fill: { field: loc, value: '{{var.p}}', secret: 'yes' } }))],
      ['secret on select', doc(step({ select: { field: loc, value: '{{var.p}}', secret: true } }))],
      // A run variable never steers a write: no {{var.*}} in any locator of signIn, submit or download (when and expect too).
      ...[
        ['username', { username: V_ROLE, password: loc, submit: loc }],
        ['next', { username: loc, next: V_TEXT, password: loc, submit: loc }],
        ['password', { username: loc, password: { label: 'P', fallbacks: [V_TEXT] }, submit: loc }],
        ['submit', { username: loc, password: loc, submit: { css: '#go', within: V_ROLE } }],
        ['totp.field', { username: loc, password: loc, submit: loc, totp: { field: V_TEXT, submit: loc } }],
        ['totp.submit', { username: loc, password: loc, submit: loc, totp: { field: loc, submit: V_ROLE } }],
        ['totp.via', { username: loc, password: loc, submit: loc, totp: { field: loc, submit: loc, via: [loc, V_ROLE] } }],
        ['totp.check', { username: loc, password: loc, submit: loc, totp: { field: loc, submit: loc, check: [V_TEXT] } }],
      ].map(([k, signIn]) => [`a {{var.*}} in signIn.${k as string}`, doc(step({ signIn }))] as [string, unknown]),
      ...((cp) => [
        ['a changePassword without a value', { detect: loc, current: loc, new: [loc], submit: loc }],
        ['a changePassword with a literal value', { ...cp, value: 'Literal-Pass-2026' }],
        ['a changePassword with two variables', { ...cp, value: '{{var.a}}{{var.b}}' }],
        ['a changePassword with three new fields', { ...cp, new: [loc, loc, loc] }],
        ['a changePassword with no new field', { ...cp, new: [] }],
        ['a changePassword with an unknown key', { ...cp, confirm: loc }],
        ['a changePassword locator in a frame', { ...cp, current: { label: 'Current', frame: 'iframe' } }],
        ['a {{var.*}} in changePassword.detect', { ...cp, detect: V_TEXT }],
        ['a {{var.*}} in changePassword.new', { ...cp, new: [loc, V_ROLE] }],
        ['a {{var.*}} in changePassword.submit', { ...cp, submit: { css: '#go', within: V_ROLE } }],
      ].map(([what, changePassword]) => [what, doc(step({ signIn: { username: loc, password: loc, submit: loc, changePassword } }))] as [string, unknown]))(
        { detect: loc, current: loc, new: [loc], submit: loc, value: '{{var.pw}}' }),
      ['a changePassword without new', doc(step({ signIn: { username: loc, password: loc, submit: loc, changePassword: { detect: loc, submit: loc, value: '{{var.pw}}' } } }))],
      ['a changePassword outside signIn', doc(step({ click: loc, changePassword: { detect: loc, current: loc, new: [loc], submit: loc, value: '{{var.pw}}' } }))],
      ['a changePassword inside totp', doc(step({ signIn: { username: loc, password: loc, submit: loc, totp: { field: loc, submit: loc, changePassword: { detect: loc, current: loc, new: [loc], submit: loc, value: '{{var.pw}}' } } } }))],
      ['a {{var.*}} in a submit button', doc(step({ submit: { button: V_ROLE, path: '/save' } }))],
      ['a {{var.*}} in a submit path', doc(step({ submit: { button: loc, path: '/save/{{var.id}}' } }))],
      ['a {{var.*}} in a download trigger', doc(step({ download: { trigger: V_TEXT } }))],
      ['a {{var.*}} in a download file check', doc(step({ download: { trigger: loc, check: { name: '^{{var.month}}' } } }))],
      ['a {{var.*}} in when.visible of a download', doc(step({ download: { trigger: loc }, when: { visible: V_TEXT } }))],
      ['a {{var.*}} in when.hidden of a submit', doc(step({ submit: { button: loc, path: '/save' }, when: { hidden: V_ROLE } }))],
      ['a variable condition on a signIn', doc(step({ signIn: { username: loc, password: loc, submit: loc }, when: { var: 'm', equals: 'x' } }))],
      ['a variable condition on a submit', doc(step({ submit: { button: loc, path: '/save' }, when: { var: 'm', notEquals: 'x' } }))],
      ['a variable condition on a paginate that holds a submit', doc(step({ when: { var: 'm', equals: 'x' }, paginate: { next: loc, until: 'absent', max: 1, each: [step({ click: loc }), step({ submit: { button: loc, path: '/save' } })] } }))],
      ['a variable condition on a paginate that holds a download', doc(step({ when: { var: 'm', notEquals: 'x' }, paginate: { next: loc, until: 'absent', max: 1, each: [step({ download: { trigger: loc } })] } }))],
      ['a variable condition on a download inside paginate', doc(step({ paginate: { next: loc, until: 'absent', max: 2, each: [step({ download: { trigger: loc }, when: { var: 'm', equals: 'x' } })] } }))],
      ['a {{var.*}} in expect.visible of a submit', doc(step({ submit: { button: loc, path: '/save' }, expect: { visible: { css: '#ok', fallbacks: [V_ROLE] } } }))],
      ['a {{var.*}} in a download inside paginate', doc(step({ paginate: { next: loc, until: 'absent', max: 2, each: [step({ download: { trigger: V_ROLE } })] } }))],
      // A {{var.*}} where the run never renders it: anything but a role locator's name and a text locator's text.
      ['a {{var.*}} in a label locator', doc(step({ click: { label: '{{var.x}}' } }))],
      ['a {{var.*}} in a testId locator', doc(step({ click: { testId: 'row-{{var.x}}' } }))],
      ['a {{var.*}} in a css locator', doc(step({ click: { css: '#{{ var.x }}' } }))],
      ['a {{var.*}} in a frame', doc(step({ click: { css: '#a', frame: 'iframe[name="{{var.x}}"]' } }))],
      ['a {{var.*}} in a role', doc(step({ click: { role: '{{var.x}}' } }))],
      ['a {{var.*}} in the name of a label locator', doc(step({ click: { label: 'Q', name: '{{var.x}}' } }))],
      ['a {{var.*}} in a within label', doc(step({ click: { css: '#a', within: { label: '{{var.x}}' } } }))],
      ['a {{var.*}} in a fallback css', doc(step({ click: { css: '#a', fallbacks: [{ css: '#{{var.x}}' }] } }))],
      ['a {{var.*}} in an interrupt text', { ...doc(step({ click: loc })), interrupts: [{ target: V_TEXT, click: loc }] }],
      ['a {{var.*}} in an interrupt role name', { ...doc(step({ click: loc })), interrupts: [{ target: loc, click: V_ROLE }] }],
    ];
    expect(invalid.length).toBeGreaterThanOrEqual(10);
    for (const [what, d] of invalid) {
      expect(parses(d), `parseScript accepts ${what}`).toBe(false);
      expect(validateDocument(d), `the schema accepts ${what}`).toBe(false);
    }
  });

  it('schema and parseScript agree on a {{var.*}} in a paginate\'s own locators: refused over a write, accepted over a read-only body', () => {
    const own: [string, Record<string, unknown>][] = [
      ['when.visible text', { when: { visible: V_TEXT } }],
      ['when.visible role', { when: { visible: V_ROLE } }],
      ['when.visible within', { when: { visible: { css: '#t', within: V_ROLE } } }],
      ['when.visible fallbacks', { when: { visible: { css: '#t', fallbacks: [V_TEXT] } } }],
      ['expect.visible', { expect: { visible: V_ROLE } }],
      ['next', { next: V_ROLE }],
      ['next within', { next: { text: 'Next', within: V_TEXT } }],
      ['next fallbacks', { next: { text: 'Next', fallbacks: [V_ROLE] } }],
    ];
    const bodies: [string, unknown, boolean][] = [
      ['submit', { intent: 's', submit: { button: loc, path: '/save' } }, false],
      ['download', { intent: 'd', download: { trigger: loc } }, false],
      ['a read-only body', { intent: 'c', click: V_ROLE }, true],
    ];
    for (const [where, { next, ...rest }] of own) for (const [body, each, ok] of bodies) {
      const d = { startUrl: URL_BASE, steps: [{ intent: 'p', ...rest, paginate: { next: next ?? loc, until: 'absent', max: 2, each: [{ intent: 'r', click: loc }, each] } }] };
      expect(parses(d), `parseScript, ${where} over ${body}`).toBe(ok);
      expect(validateDocument(d), `the schema, ${where} over ${body}: ${errorsOf(validateDocument)}`).toBe(ok);
    }
  });

  it('schema and parseScript agree on a step with an allowed request: no {{var.*}} in its locators, when or expect', () => {
    const allow = [{ method: 'POST', host: 'portal.example.com', path: '/export' }];
    const cases: [string, Record<string, unknown>][] = [
      ['the click locator', { click: V_ROLE }],
      ['a within', { click: { css: '#a', within: V_TEXT } }],
      ['a fallback', { click: { css: '#a', fallbacks: [V_ROLE] } }],
      ['when.visible', { click: loc, when: { visible: V_ROLE } }],
      ['when.hidden', { click: loc, when: { hidden: V_TEXT } }],
      ['a variable condition', { click: loc, when: { var: 'mode', equals: 'full' } }],
      ['expect.visible', { click: loc, expect: { visible: { css: '#ok', fallbacks: [V_TEXT] } } }],
      ['a fill field', { fill: { field: { css: '#q', fallbacks: [V_TEXT] }, value: 'x' } }],
    ];
    for (const [where, rest] of cases) {
      const d = (over: Record<string, unknown>) => ({ startUrl: URL_BASE, steps: [{ intent: 'x', ...rest, ...over }] });
      expect(parses(d({ allow })), `parseScript, ${where} with allow`).toBe(false);
      expect(validateDocument(d({ allow })), `the schema, ${where} with allow`).toBe(false);
      expect(parses(d({})), `parseScript, ${where} without allow`).toBe(true);
      expect(validateDocument(d({})), `the schema, ${where} without allow: ${errorsOf(validateDocument)}`).toBe(true);
    }
    // Fixed locators, a variable in a fill value and in an expected url stay accepted with allow.
    for (const step of [
      { intent: 'x', click: loc, when: { visible: loc }, expect: { visible: loc, url: '/orders/{{var.id}}' }, allow },
      { intent: 'x', fill: { field: loc, value: '{{var.q}}' }, allow },
    ]) {
      const d = { startUrl: URL_BASE, steps: [step] };
      expect(parses(d), JSON.stringify(step)).toBe(true);
      expect(validateDocument(d), `${JSON.stringify(step)}: ${errorsOf(validateDocument)}`).toBe(true);
    }
  });

  it('the schema accepts a changePassword without current, as parseScript does', () => {
    const d = { startUrl: URL_BASE, steps: [{ intent: 'x', signIn: { username: loc, password: loc, submit: loc, changePassword: { detect: loc, new: [loc, loc], submit: loc, value: '{{var.pw}}' } } }] };
    expect(parses(d)).toBe(true);
    expect(validateDocument(d), errorsOf(validateDocument)).toBe(true);
  });
  it('the schema accepts a secret fill with one var template, spaces included, and secret: false with any value', () => {
    const doc = (value: string, secret: boolean) => ({ startUrl: URL_BASE, steps: [{ intent: 'x', fill: { field: loc, value, secret } }] });
    for (const d of [doc('{{var.pw}}', true), doc('{{ var.pw }}', true), doc('literal', false)]) {
      expect(parses(d)).toBe(true);
      expect(validateDocument(d), errorsOf(validateDocument)).toBe(true);
    }
  });

  it('the rules the schema cannot express are the known gaps (docs/reference/steps.md lists them)', () => {
    const doc = (...steps: unknown[]) => ({ startUrl: URL_BASE, steps });
    const gaps: [string, unknown][] = [
      // 1. regular expressions are only checked to be non-empty strings
      ['an idPattern that is not a valid regex', doc({ intent: 'x', extractTable: { table: loc, idPattern: '(' } })],
      // 2. detect.require must name one of the checks
      ['a detect require naming no check', doc({ intent: 'x', detect: { name: 'd', checks: { ok: loc }, require: 'missing' } })],
      // 3. without a startUrl the first step must be an absolute goto, unless the node's Start URL supplies one
      ['no startUrl and no first goto', { steps: [{ intent: 'x', click: loc }] }],
      // 4. the schema checks the scheme of startUrl, not that the URL parses (and refuses `http:host`, see below)
      ['a startUrl that does not parse', { startUrl: 'http://exa mple.com', steps: [{ intent: 'x', click: loc }] }],
      // 5. lengths: parseScript counts UTF-16 code units, JSON Schema counts characters
      ['an intent of 101 emoji (202 code units)', doc({ intent: '😀'.repeat(101), click: loc })],
      // 6. names that start with $ are reserved in templates ({{$exportDir}} belongs to desktop step sets)
      ['a {{$...}} template', doc({ intent: 'x', fill: { field: loc, value: '{{$now}}' } })],
      // 7. a when variable condition may not test a variable that a secret fill types (a rule across steps)
      ['a condition on a secret fill variable', doc({ intent: 'x', fill: { field: loc, value: '{{var.pw}}', secret: true } }, { intent: 'y', click: loc, when: { var: 'pw', equals: 'x' } })],
      // 8. optional groups across steps: one contiguous run per name, and no check before a later write
      ['an optional group split by another step', doc({ intent: 'x', click: loc, runIf: 'g' }, { intent: 'y', click: loc }, { intent: 'z', click: loc, runIf: 'g' })],
      ['a group that holds a check before a write', doc({ intent: 'x', waitFor: { target: loc }, runIf: 'g' }, { intent: 'y', click: loc, allow: [{ method: 'POST', host: 'example.com', path: '/x' }] })],
      ['a condition on the new-password variable', doc({ intent: 'x', signIn: { username: loc, password: loc, submit: loc, changePassword: { detect: loc, current: loc, new: [loc], submit: loc, value: '{{var.pw}}' } } }, { intent: 'y', click: loc, when: { var: 'pw', equals: 'x' } })],
      // 9. objects and lists nest at most 64 levels deep (here a chain of within: the document is level 1)
      ['a locator 65 levels deep', doc({ intent: 'x', click: Array.from({ length: 61 }).reduce<Record<string, unknown>>((inner) => ({ css: 'a', within: inner }), { css: 'a' }) })],
      // 4 and 5 again: the start host's 512 characters are counted on the host as a URL parser reads it, and a lone
      // UTF-16 surrogate in a name is not a character JSON Schema can see
      ['a start host over 512 characters', { startUrl: `https://${'a'.repeat(509)}.com/`, steps: [{ intent: 'x', click: loc }] }],
      ['a name with a lone surrogate', { ...doc({ intent: 'x', click: loc }), name: 'orders\ud800' }],
    ];
    for (const [what, d] of gaps) {
      expect(parses(d), `parseScript accepts ${what}`).toBe(false);
      expect(validateDocument(d), `the schema now rejects ${what}: move it to the invalid sample`).toBe(true);
    }
    // 4, the other way round: the schema is stricter. WHATWG URL parsing reads `http:host` as http://host/, which
    // parseScript accepts; the schema's pattern wants the two slashes (docs/reference/steps.md says so).
    for (const startUrl of ['http:erp.example.com/start', 'HTTPS:erp.example.com']) {
      const d = { startUrl, steps: [{ intent: 'x', click: loc }] };
      expect(parses(d), `parseScript refuses ${startUrl}`).toBe(true);
      expect(validateDocument(d), `the schema now accepts ${startUrl}: drop the "stricter" sentence from docs/reference/steps.md`).toBe(false);
    }
  });
});
