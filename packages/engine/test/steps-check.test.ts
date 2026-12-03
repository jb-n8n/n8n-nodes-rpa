// `steps check` in the engine: checkDocument reads a step document as the import reads it and returns every problem
// with its step and level, how far a try may run it (tryableUpTo), and the step schema agrees with the parsers on the
// samples and on the broken fixtures below.
import { readdirSync, readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { REPAIR_OFF_DOWNLOADS, REPAIR_OFF_DOWNLOADS_FIX } from '../src/messages.js';
import { checkDocument, type Problem } from '../src/steps/check.js';
import { isDesktopDocument, parseDesktopScript, parseScript } from '../src/steps/parse.js';
import { tryableUpTo } from '../src/steps/tryable.js';
import type { Step } from '../src/types.js';

const ROOT = new URL('../../../', import.meta.url);
const schema = JSON.parse(readFileSync(new URL('packages/engine/schema/steps.schema.json', ROOT), 'utf8')) as Record<string, unknown>;
const ajv = new Ajv({ allErrors: true });
const validate = ajv.compile(schema);

const SAMPLES = readdirSync(new URL('docs/samples/', ROOT)).filter((f) => f.endsWith('.steps.json'))
  .map((f) => ({ at: `docs/samples/${f}`, doc: JSON.parse(readFileSync(new URL(`docs/samples/${f}`, ROOT), 'utf8')) as unknown }));

const START = 'https://portal.example.com/start';
const loc = { role: 'button', name: 'Go' };
const open = { intent: 'Open the portal', goto: START };
const browser = (...steps: unknown[]) => ({ name: 'bot', steps: [open, ...steps] });
const uia = (name: string, controlType = 'Edit') => ({ uia: { window: { title: 'App' }, path: [{ controlType, name }] } });
const desktop = (...steps: unknown[]) => ({ surface: 'desktop', name: 'bot', app: { exe: 'App.exe' }, steps: [{ intent: 'Wait', waitFor: { target: uia('Main', 'Window') } }, ...steps] });

interface Fixture {
  what: string;
  doc: unknown;
  /** The problem it must give: its step (from 1, or undefined for the whole document), level and a part of its message. */
  step: number | undefined;
  level: Problem['level'];
  says: RegExp;
  /** A rule the schema cannot express (docs/reference/steps.md lists them): the schema accepts what the parser refuses. */
  gap?: true;
}

const FIXTURES: Fixture[] = [
  { what: 'an unknown verb', doc: browser({ intent: 'Tap it', tap: loc }), step: 2, level: 'error', says: /exactly one action/ },
  { what: 'a missing locator', doc: browser({ intent: 'Type the name', fill: { value: 'Ada' } }), step: 2, level: 'error', says: /fill\.field must be a locator/ },
  { what: 'a secret fill without secret: true', doc: browser({ intent: 'Type the PIN', fill: { field: { label: 'Password' }, value: '{{var.pin}}' } }), step: 2, level: 'error', says: /password field.*secret: true/ },
  { what: 'a secret fill nested in paginate without secret: true', doc: browser({ intent: 'Pages', paginate: { next: { text: 'Next' }, until: 'absent', max: 2, each: [{ intent: 'PIN', fill: { field: { css: 'input#user_pass' }, value: '{{var.pin}}' } }] } }), step: 2, level: 'error', says: /password field/ },
  { what: 'a desktop fill of a password field not {{var.x}}', doc: desktop({ intent: 'Type the password', fill: { field: uia('Password'), value: 'hunter22' } }), step: 2, level: 'error', says: /exactly one \{\{var\.name\}\}/ },
  { what: 'a bad when', doc: browser({ intent: 'Close', click: loc, when: { visible: loc, hidden: loc } }), step: 2, level: 'error', says: /when must have exactly one of/ },
  { what: 'runIf', doc: browser({ intent: 'Maybe', click: loc, runIf: 'extra' }), step: 2, level: 'warning', says: /^runIf is chosen on the review page; the import removes it$/ },
  { what: 'allow', doc: browser({ intent: 'Save', click: loc, allow: [{ method: 'POST', host: 'portal.example.com', path: '/save' }] }), step: 2, level: 'warning', says: /^allow is chosen on the review page; the import removes it$/ },
  { what: 'a when on a variable on a write', doc: browser({ intent: 'Send', submit: { button: loc, path: '/send' }, when: { var: 'mode', equals: 'x' } }), step: 2, level: 'error', says: /may not use a variable on a step that signs in or writes/ },
  { what: 'a variable in a write locator', doc: browser({ intent: 'Export', download: { trigger: { role: 'button', name: '{{var.which}}' } } }), step: 2, level: 'error', says: /\{\{var\.\*\}\} is not allowed in a locator/ },
  { what: 'no start page', doc: { steps: [{ intent: 'Click', click: loc }] }, step: undefined, level: 'error', says: /first step must be goto/, gap: true },
  { what: 'a browser verb in a desktop step set', doc: desktop({ intent: 'Open', goto: START }), step: 2, level: 'error', says: /goto/ },
  { what: 'signIn inside paginate', doc: browser({ intent: 'Pages', paginate: { next: { text: 'Next' }, until: 'absent', max: 2, each: [{ intent: 'In', signIn: { username: loc, password: loc, submit: loc } }] } }), step: 2, level: 'error', says: /signIn is not allowed inside paginate/ },
  { what: 'a regex that does not compile', doc: browser({ intent: 'Rows', extractTable: { table: { role: 'table' }, idPattern: '(' } }), step: 2, level: 'error', says: /not a valid regex/, gap: true },
  { what: 'an empty name', doc: { ...browser({ intent: 'Click', click: loc }), name: '' }, step: undefined, level: 'warning', says: /^the import replaces the name/ },
  { what: 'a version of 0', doc: { ...desktop(), version: 0 }, step: undefined, level: 'warning', says: /^the import replaces the version/ },
  { what: 'write on a desktop step', doc: desktop({ intent: 'Save', click: uia('Save', 'Button'), write: true }), step: 2, level: 'warning', says: /^write is chosen on the review page; the import removes it$/ },
  { what: 'two downloads', doc: browser({ intent: 'A', download: { trigger: loc } }, { intent: 'B', download: { trigger: loc } }), step: undefined, level: 'warning', says: /^AI repair does not run on these steps/ },
  { what: 'a row condition first in its path', doc: desktop({ intent: 'Pick', click: { uia: { path: [{ row: { column: 'Id', equals: '7' } }, { controlType: 'Text' }] } } }), step: 2, level: 'error', says: /must follow the condition that finds the grid/, gap: true },
  { what: 'a read of a row without a cell', doc: desktop({ intent: 'Read', read: { target: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Id', equals: '7' } }] } }, as: 'v' } }), step: 2, level: 'error', says: /a read of a row reads one of its cells/, gap: true },
  { what: 'a read of a row with a condition after it', doc: desktop({ intent: 'Read', read: { target: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Id', equals: '7', cell: 'Name' } }, { controlType: 'Text' }] } }, as: 'v' } }), step: 2, level: 'error', says: /a read of a row reads one of its cells/, gap: true },
  { what: 'two row conditions in one path', doc: desktop({ intent: 'Pick', click: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Id', equals: '7' } }, { row: { column: 'Name', equals: 'x' } }] } } }), step: 2, level: 'error', says: /has more than one row condition/, gap: true },
  { what: 'a signature', doc: { ...browser({ intent: 'Click', click: loc }), signature: 'abc', approvedBy: 'a@example.com' }, step: undefined, level: 'warning', says: /signature.*Sign Steps signs/ },
];

describe('checkDocument', () => {
  it('every sample in docs/samples has no problems, with its surface and number of steps (desktop ones parse as desktop steps)', () => {
    expect(SAMPLES.length).toBeGreaterThanOrEqual(4);
    // The desktop samples go through parseDesktopScript inside checkDocument: the authenticator app one among them.
    expect(SAMPLES.filter((s) => isDesktopDocument(s.doc)).map((s) => s.at)).toContain('docs/samples/authenticator-code.steps.json');
    for (const { at, doc } of SAMPLES) {
      const r = checkDocument(doc);
      expect(r.problems, at).toEqual([]);
      expect(r.steps, at).toBe((doc as { steps: unknown[] }).steps.length);
      expect(r.surface, at).toBe(isDesktopDocument(doc) ? 'desktop' : 'browser');
    }
  });

  it.each(FIXTURES.map((f) => [f.what, f] as const))('%s: the right step and level', (_what, f) => {
    const { problems } = checkDocument(f.doc);
    const hit = problems.find((p) => f.says.test(p.message));
    expect(hit, JSON.stringify(problems)).toBeDefined();
    expect(hit!.step).toBe(f.step);
    expect(hit!.level).toBe(f.level);
    // A warning alone never makes the document fail; an error fixture has nothing but errors of its own kind or more.
    if (f.level === 'warning') expect(problems.filter((p) => p.level === 'error')).toEqual([]);
  });

  it('names the field inside the step, and offers a fix for what the agent fixes', () => {
    const nested = checkDocument(FIXTURES.find((f) => f.what === 'signIn inside paginate')!.doc).problems;
    expect(nested).toContainEqual(expect.objectContaining({ step: 2, field: 'paginate.each[0].signIn' }));
    const inPaginate = checkDocument(FIXTURES.find((f) => f.what === 'a secret fill nested in paginate without secret: true')!.doc).problems;
    expect(inPaginate).toEqual([expect.objectContaining({ step: 2, field: 'paginate.each[0].fill.secret' })]);
    const desktopFill = checkDocument(FIXTURES.find((f) => f.what === 'a desktop fill of a password field not {{var.x}}')!.doc).problems;
    expect(desktopFill).toEqual([expect.objectContaining({ step: 2, field: 'fill.value' })]);
    const named = checkDocument({ ...browser({ intent: 'Click', click: loc }), name: 7, version: 'two' }).problems;
    expect(named.map((p) => [p.field, p.level])).toEqual([['name', 'warning'], ['version', 'warning']]);
    // A desktop write is parsed as written first: one where none may be is still an error.
    const badWrite = checkDocument(desktop({ intent: 'Read', read: { clipboard: true, as: 'code' }, write: true })).problems;
    expect(badWrite.map((p) => p.level).sort()).toEqual(['error', 'warning']);
    const secret = checkDocument(FIXTURES.find((f) => f.what === 'a secret fill without secret: true')!.doc).problems;
    expect(secret).toEqual([expect.objectContaining({ step: 2, field: 'fill.secret', level: 'error', fix: expect.stringMatching(/"secret": true/) })]);
    const start = checkDocument(FIXTURES.find((f) => f.what === 'no start page')!.doc).problems;
    expect(start[0].fix).toMatch(/startUrl/);
  });

  it('steps AI repair cannot repair: a warning with its fix; one download, rows and desktop steps have none', () => {
    const dl = (name: string) => ({ intent: `Download ${name}`, download: { trigger: { role: 'link', name }, check: { name } } });
    const warned = checkDocument(browser(dl('a'), dl('b'))).problems;
    expect(warned).toEqual([{ field: 'steps', message: REPAIR_OFF_DOWNLOADS, fix: REPAIR_OFF_DOWNLOADS_FIX, level: 'warning' }]);
    const extract = { intent: 'Rows', extract: { scope: { css: 'main' }, idPattern: 'N-\\d+' } };
    expect(checkDocument(browser(dl('a'), extract)).problems.map((p) => p.message)).toEqual([REPAIR_OFF_DOWNLOADS]);
    const inPages = browser({ intent: 'Pages', paginate: { next: { text: 'Next' }, until: 'absent', max: 2, each: [dl('a')] } });
    expect(checkDocument(inPages).problems.map((p) => p.message)).toEqual([REPAIR_OFF_DOWNLOADS]);
    expect(checkDocument(browser(dl('a'))).problems).toEqual([]);
    expect(checkDocument(browser(extract)).problems).toEqual([]);
    // A warning never stops the try: every step is still tried.
    expect(checkDocument(browser(dl('a'), dl('b'))).tryable.upTo).toBe(3);
  });

  it('the start page may come from the caller (the Site Login\'s, as on import)', () => {
    const doc = { steps: [{ intent: 'Click', click: loc }] };
    expect(checkDocument(doc, { startUrl: START }).problems).toEqual([]);
  });

  it('reads anything without throwing: not an object, a string, an empty list', () => {
    for (const doc of [null, 'steps', 42, [], {}, { steps: 'x' }, { surface: 'desktop' }]) {
      const r = checkDocument(doc);
      expect(r.problems.some((p) => p.level === 'error'), JSON.stringify(doc)).toBe(true);
      expect(r.tryable).toEqual({ upTo: 0, notTried: [] });
    }
  });

  it('a credential field may be typed from one variable, or marked as holding no secret', () => {
    expect(checkDocument(desktop({ intent: 'Type the password', fill: { field: uia('Password'), value: '{{var.pw}}' } })).problems).toEqual([]);
    expect(checkDocument(browser({ intent: 'Type the PIN', fill: { field: { label: 'Password' }, value: '{{var.pin}}', secret: true } })).problems).toEqual([]);
    // "secret": false says a field that looks like one holds no secret (a password hint).
    expect(checkDocument(browser({ intent: 'Type the hint', fill: { field: { label: 'Password hint' }, value: 'blue', secret: false } })).problems).toEqual([]);
  });
});

describe('the step schema agrees with the parsers', () => {
  const parses = (doc: unknown) => {
    try {
      if (isDesktopDocument(doc)) parseDesktopScript(doc);
      else parseScript(doc);
      return true;
    } catch {
      return false;
    }
  };

  it('every sample validates, desktop ones too; on the samples and on every broken fixture the schema agrees with the parser, except the rules the schema cannot express', () => {
    for (const { at, doc } of SAMPLES) expect(validate(doc), `${at}: ${ajv.errorsText(validate.errors)}`).toBe(true);
    for (const { what, doc, gap } of [...SAMPLES.map((s) => ({ what: s.at, doc: s.doc, gap: undefined })), ...FIXTURES]) {
      const parsed = parses(doc);
      if (gap) expect([parsed, validate(doc)], what).toEqual([false, true]);
      else expect(validate(doc), `${what}: parser ${parsed}, schema ${ajv.errorsText(validate.errors)}`).toBe(parsed);
    }
  });

  it('desktop documents the parser refuses, the schema refuses too', () => {
    const invalid: [string, unknown][] = [
      ['no app', { surface: 'desktop', steps: [{ intent: 'x', click: uia('A') }] }],
      ['a template in app.exe', { ...desktop(), app: { exe: '{{var.exe}}' } }],
      ['a startUrl', { ...desktop(), startUrl: START }],
      ['interrupts', { ...desktop(), interrupts: [{}] }],
      ['a browser locator', desktop({ intent: 'x', click: { role: 'button' } })],
      ['a window without a key', desktop({ intent: 'x', click: { uia: { window: {}, path: [{ name: 'A' }] } } })],
      ['a condition with only an index', desktop({ intent: 'x', click: { uia: { path: [{ index: 1 }] } } })],
      ['a variable in a controlType', desktop({ intent: 'x', click: { uia: { path: [{ controlType: '{{var.t}}' }] } } })],
      ['a two-line name', desktop({ intent: 'x', click: { uia: { path: [{ name: 'a\nb' }] } } })],
      ['write on a read', desktop({ intent: 'x', read: { clipboard: true, as: 'code' }, write: true })],
      ['a read with clipboard and a target', desktop({ intent: 'x', read: { clipboard: true, target: uia('A'), as: 'code' } })],
      ['a read without a name', desktop({ intent: 'x', read: { clipboard: true } })],
      ['a key that is not canonical', desktop({ intent: 'x', key: { key: 'ctrl+s' } })],
      ['a when on a variable', desktop({ intent: 'x', click: uia('A'), when: { var: 'v', equals: 'x' } })],
      ['an expect on a url', desktop({ intent: 'x', click: uia('A'), expect: { url: '/x' } })],
      ['timeoutMs above 120000', desktop({ intent: 'x', click: uia('A'), timeoutMs: 120_001 })],
      ['nested fallbacks', desktop({ intent: 'x', click: { ...uia('A'), fallbacks: [{ ...uia('B'), fallbacks: [] }] } })],
      ['an expectFile maxBytes over the runner ceiling', desktop({ intent: 'x', expectFile: { pattern: 'a', maxBytes: 36 * 1024 * 1024 + 1 } })],
      ['a select without an option', desktop({ intent: 'x', select: { field: uia('A') } })],
      ['a readTable without a name', desktop({ intent: 'x', readTable: { target: uia('Grid', 'DataGrid') } })],
      ['a readTable without a target', desktop({ intent: 'x', readTable: { as: 'rows' } })],
      ['a readTable of the clipboard', desktop({ intent: 'x', readTable: { clipboard: true, as: 'rows' } })],
      ['a readTable maxRows of 0', desktop({ intent: 'x', readTable: { target: uia('Grid', 'DataGrid'), as: 'rows', maxRows: 0 } })],
      ['a readTable maxRows over 10000', desktop({ intent: 'x', readTable: { target: uia('Grid', 'DataGrid'), as: 'rows', maxRows: 10_001 } })],
      ['a readTable maxRows that is not whole', desktop({ intent: 'x', readTable: { target: uia('Grid', 'DataGrid'), as: 'rows', maxRows: 2.5 } })],
      ['a readTable with a column choice', desktop({ intent: 'x', readTable: { target: uia('Grid', 'DataGrid'), as: 'rows', columns: ['Name'] } })],
      ['write on a readTable', desktop({ intent: 'x', readTable: { target: uia('Grid', 'DataGrid'), as: 'rows' }, write: true })],
      ['a row condition in waitFor', desktop({ intent: 'x', waitFor: { target: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Id', equals: '7' } }] } } } })],
      ['a row condition in a fallback', desktop({ intent: 'x', click: { ...uia('A'), fallbacks: [{ uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Id', equals: '7' } }] } }] } })],
      ['a row target with fallbacks', desktop({ intent: 'x', click: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Id', equals: '7' } }] }, fallbacks: [uia('B')] } })],
      ['a row condition with another key', desktop({ intent: 'x', click: { uia: { path: [{ controlType: 'DataGrid' }, { name: 'Row', row: { column: 'Id', equals: '7' } }] } } })],
      ['a row condition with an empty value', desktop({ intent: 'x', click: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Id', equals: '' } }] } } })],
      ['a row condition with a variable in its column', desktop({ intent: 'x', click: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: '{{var.c}}', equals: '7' } }] } } })],
      ['a row condition with column 200', desktop({ intent: 'x', click: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 200, equals: '7' } }] } } })],
      ['a row condition that contains', desktop({ intent: 'x', click: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Id', contains: '7' } }] } } })],
      ['a row condition in select', desktop({ intent: 'x', select: { field: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Id', equals: '7' } }] } }, option: 'A' } })],
    ];
    for (const [what, doc] of invalid) {
      expect(parses(doc), `parser refuses ${what}`).toBe(false);
      expect(validate(doc), `schema refuses ${what}`).toBe(false);
    }
    const valid = desktop(
      { intent: 'a', click: { uia: { window: { exe: 'App.exe', titlePattern: '^App' }, path: [{ controlType: 'Button', name: 'Copy', index: 0 }] }, fallbacks: [uia('B')] }, write: true, timeoutMs: 100, optional: false, checkpoint: true },
      { intent: 'b', doubleClick: { uia: { path: [{ name: 'Row {{var.x}}' }] } }, when: { visible: uia('Row') }, expect: { visible: uia('Done') } },
      { intent: 'c', fill: { field: uia('Path'), value: '{{$exportDir}}\\out.csv' }, write: false },
      { intent: 'd', select: { field: uia('Kind', 'ComboBox'), option: 'All' } },
      { intent: 'e', check: { field: uia('Agree', 'CheckBox'), checked: true } },
      { intent: 'f', waitFor: { target: uia('Done'), state: 'hidden' } },
      { intent: 'g', read: { target: uia('Total'), as: 'total' }, write: false },
      { intent: 'h', key: { key: 'Ctrl+Shift+S', target: uia('Grid') } },
      { intent: 'i', expectFile: { pattern: '\\.csv$', mime: ['text/csv'], maxBytes: 1000, check: { minRows: 1 } } },
      { intent: 'j', readTable: { target: uia('Grid', 'DataGrid'), as: 'rows' }, write: false },
      { intent: 'k', readTable: { target: { ...uia('List', 'List'), fallbacks: [uia('Table', 'Table')] }, as: 'vendors', maxRows: 10_000 }, timeoutMs: 120_000 },
      { intent: 'l', doubleClick: { uia: { window: { title: 'App' }, path: [{ controlType: 'DataGrid', automationId: 'grid' }, { row: { column: 'Invoice', equals: '{{var.invoice}}' } }] } } },
      { intent: 'm', read: { target: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 0, equals: 'INV-1', cell: 'Amount' } }] } }, as: 'amount' } },
      { intent: 'n', check: { field: { uia: { path: [{ controlType: 'DataGrid' }, { row: { column: 'Invoice', equals: 'INV-1', cell: 3 } }, { controlType: 'CheckBox' }] } } }, write: true },
    );
    expect(parses(valid)).toBe(true);
    expect(validate(valid), ajv.errorsText(validate.errors)).toBe(true);
  });

  it('the desktop step sets in docs/reference/steps.md parse as desktop steps, check clean and validate, the row target example among them', () => {
    const page = readFileSync(new URL('docs/reference/steps.md', ROOT), 'utf8');
    const docs = [...page.matchAll(/```jsonc?\n([\s\S]*?)```/g)].map((m) => m[1]).filter((b) => b.includes('"surface": "desktop"')).map((b) => JSON.parse(b) as unknown);
    expect(docs.some((d) => JSON.stringify(d).includes('"row":'))).toBe(true);
    for (const d of docs) {
      expect(parses(d)).toBe(true);
      expect(checkDocument(d).problems.filter((p) => p.level === 'error')).toEqual([]);
      expect(validate(d), ajv.errorsText(validate.errors)).toBe(true);
    }
  });
});

describe('tryableUpTo: how far a try runs the steps', () => {
  const steps = (...more: unknown[]) => [open, ...more] as Step[];
  const click = { intent: 'Click', click: loc };

  it('runs every step when none sends, types a secret or sets a password', () => {
    expect(tryableUpTo({ steps: steps(click, { intent: 'In', signIn: { username: loc, password: loc, submit: loc } }, { intent: 'Export', download: { trigger: loc } }) })).toEqual({ upTo: 4, notTried: [] });
  });

  it.each([
    ['a declared submit', { intent: 'Send', submit: { button: loc, path: '/send' } }, /submits a form/],
    ['a download through a form', { intent: 'Export', download: { trigger: loc, via: { path: '/export' } } }, /downloads through a form/],
    ['a secret fill', { intent: 'PIN', fill: { field: { label: 'PIN' }, value: '{{var.pin}}', secret: true } }, /types a secret/],
    ['changePassword', { intent: 'In', signIn: { username: loc, password: loc, submit: loc, changePassword: { detect: loc, new: [loc], submit: loc, value: '{{var.pw}}' } } }, /new password/],
    ['a paginate whose body submits', { intent: 'Pages', paginate: { next: loc, until: 'absent', max: 2, each: [{ intent: 'Send', submit: { button: loc, path: '/s' } }] } }, /submits a form.*inside paginate/],
  ])('stops at %s, and names why; the rest are not tried either', (_what, stop, why) => {
    const r = tryableUpTo({ steps: steps(click, stop, click, stop) });
    expect(r.upTo).toBe(2);
    expect(r.notTried.map((n) => n.step)).toEqual([3, 4, 5]);
    expect(r.notTried[0].why).toMatch(why);
    expect(r.notTried[1].why).toBe('after step 3, which a try does not run');
    expect(r.notTried[2].why).toMatch(why);
  });

  it('checkDocument gives the same for a browser document; nothing of a desktop step set is tried', () => {
    const doc = browser(click, { intent: 'Send', submit: { button: loc, path: '/send' } });
    expect(checkDocument(doc).tryable).toEqual(tryableUpTo(parseScript(doc)));
    expect(checkDocument(doc).tryable.upTo).toBe(2);
    const desk = SAMPLES.find((s) => isDesktopDocument(s.doc))!;
    const { tryable } = checkDocument(desk.doc);
    expect(tryable.upTo).toBe(0);
    expect(tryable.notTried).toHaveLength((desk.doc as { steps: unknown[] }).steps.length);
    expect(tryable.notTried[0].why).toMatch(/desktop/);
  });
});
