// Row targets in desktop step sets: a target that names a grid's row by one column's value (`{ row: { column, equals,
// cell? } }` after the grid's conditions), for click, doubleClick, fill, check and a read of one cell. The runner reads
// the grid whole (GridReader, the readTable rules) and acts on the one row whose cell holds the value exactly: no row
// fails not_found, several fail incomplete with their count, a column a table read hides is refused. The value comes
// from the bot's input: no message and no log holds it, a message names the condition as the signed steps hold it.
import { afterEach, describe, expect, it } from 'vitest';
import { RowHiddenRefusedError, RowNotFoundError, RowsNotUniqueError, runnerError, RUNNER_ROW } from '../src/desktop/protocol.js';
import { compileFix, PatchError, ROW_TARGET_NOT_REPAIRED, unrepairable } from '../src/desktop/repair/patch.js';
import { needsRunner03, rowTargetWords } from '../src/desktop/rows.js';
import { checkDesktopTrust, runDesktopTask, type DesktopTaskInput, type DesktopTaskResult } from '../src/desktop/task.js';
import { describeDesktopStep, desktopStepChanges } from '../src/proposal/desktop.js';
import { createMasker } from '../src/secrets/mask.js';
import { signScript, verifyScript } from '../src/sign.js';
import { parseDesktopScript, ScriptShapeError } from '../src/steps/parse.js';
import { renderLocators } from '../src/steps/render-locators.js';
import type { DesktopLocator, DesktopScript, DesktopStep, UiaCond } from '../src/types.js';
import { DEMO_PASSWORD, DEMO_USER, FakeRunner, type FakeRunnerOptions } from './fake-runner.js';
import { gridText } from './runner-text.js';

const KEY = 'desktop-signing-key-0123456789abcdef';
const WHO = 'ops@example.com';
const uia = (automationId: string, controlType = 'Edit'): DesktopLocator => ({ uia: { path: [{ controlType, automationId }] } });
const doc = (steps: unknown[]) => ({ surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps });
const GRID = { controlType: 'DataGrid', automationId: 'gridResults' };
/** The results grid's row whose `column` holds `equals` (and its `cell`), then the conditions after it. */
const row = (column: string | number, equals: string, cell?: string | number, ...after: UiaCond[]): DesktopLocator =>
  ({ uia: { path: [GRID, { row: { column, equals, ...(cell !== undefined ? { cell } : {}) } }, ...after] } });

const SIGN_IN = [
  { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
  { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
  { intent: 'Sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('txtSearch') } },
];
// Every order: ORD-1001 ACME Open 120.00, ORD-1002 ACME Closed 75.50, ORD-1003 Globex Open 300.00.
const SEARCH = [
  { intent: 'Search every order', fill: { field: uia('txtSearch'), value: 'e' } },
  { intent: 'Run the search', click: uia('btnSearch', 'Button') },
];
const OPEN = (more: Record<string, unknown> = {}) => ({ intent: 'Open the order', doubleClick: row('Order', '{{var.order}}'), ...more });
const AMOUNT = { intent: 'Read its amount', read: { target: row('Order', '{{var.order}}', 'Amount'), as: 'amount' } };
const VARS = { user: DEMO_USER, password: DEMO_PASSWORD, order: 'ORD-1003' };

let runner: FakeRunner | undefined;
/**
 * The runner takes a row condition in act alone (Params.ReqTarget): every request that carried a row target, the waits
 * before an act and the failure evidence after it included, was an act.
 */
const expectRowsInActOnly = (r: FakeRunner) => expect([...new Set(r.rowTargetMethods)]).toEqual(r.rowTargetMethods.length ? ['act'] : []);
afterEach(async () => {
  if (runner) expectRowsInActOnly(runner);
  await runner?.close();
  runner = undefined;
});

const signed = (d: unknown) => ({ required: true, signature: signScript(d, KEY, { approvedBy: WHO }).signature, approvedBy: WHO, key: KEY });
async function run(d: unknown, vars: Record<string, string> = VARS, opts: FakeRunnerOptions = {}, more: Partial<DesktopTaskInput> = {}): Promise<DesktopTaskResult> {
  runner ??= await FakeRunner.start(opts);
  return runDesktopTask({ script: d, trust: signed(d), runner: runner.endpoint, vars, secretVars: ['password'], defaultStepTimeoutMs: 1000, ...more });
}
const failed = (r: DesktopTaskResult) => {
  if (r.ok) throw new Error('expected a failure');
  return r;
};
const succeeded = (r: DesktopTaskResult) => {
  if (!r.ok) throw new Error(`expected success, got ${r.code}: ${r.message}`);
  return r;
};
const issues = (d: unknown): string[] => {
  try {
    parseDesktopScript(d);
    return [];
  } catch (err) {
    if (err instanceof ScriptShapeError) return err.issues;
    throw err;
  }
};

describe('row targets: the step format', () => {
  it('parse on click, doubleClick, fill, check and a read of one cell, and the signature covers the condition', () => {
    const steps = [
      { intent: 'Select the order', click: row('Order', '{{var.order}}') },
      OPEN(),
      { intent: 'Type the quantity', fill: { field: row(0, 'ORD-1001', 'Amount'), value: '3' } },
      { intent: 'Tick the order', check: { field: row('Order', 'ORD-1001', 3, { controlType: 'CheckBox' }) } },
      AMOUNT,
    ];
    const d = doc([...SIGN_IN, ...steps]);
    expect(parseDesktopScript(d).steps.slice(3)).toEqual(steps);
    const { signature } = signScript(d, KEY, { approvedBy: WHO });
    expect(checkDesktopTrust(d, signed(d))).toEqual({ ok: true, signed: true });
    // The column, the value's template and the cell are each signed.
    for (const changed of [row('Customer', '{{var.order}}'), row('Order', '{{var.other}}'), row('Order', 'ORD-1003'), row('Order', '{{var.order}}', 'Status')]) {
      expect(verifyScript(doc([...SIGN_IN, { ...steps[0], click: changed }, ...steps.slice(1)]), KEY, { approvedBy: WHO, signature })).toBe(false);
    }
  });

  it('the reviewer sees the condition as signed, the variable and not a value', () => {
    expect(describeDesktopStep(parseDesktopScript(doc([OPEN()])).steps[0])).toBe('Open the order (double-click "DataGrid" id "gridResults" > row where "Order" is "{{var.order}}")');
    expect(describeDesktopStep(parseDesktopScript(doc([AMOUNT])).steps[0]))
      .toBe('Read its amount (read "DataGrid" id "gridResults" > row where "Order" is "{{var.order}}", its "Amount" cell as "amount")');
    expect(describeDesktopStep(parseDesktopScript(doc([{ intent: 'Pick', click: row(2, 'Open') }])).steps[0])).toBe('Pick (click "DataGrid" id "gridResults" > row where column 2 is "Open")');
    // The approval email's change list (desktopStepChanges): a literal in a credential-like column is never shown.
    const changes = desktopStepChanges(parseDesktopScript(doc([{ intent: 'Pick', click: row('Status', 'Open', 'Amount') }, { intent: 'By PIN', click: row('PIN', '4821') }])));
    expect(changes.map((c) => c.now)).toEqual([
      'Pick (click "DataGrid" id "gridResults" > row where "Status" is "Open", its "Amount" cell)',
      'By PIN (click "DataGrid" id "gridResults" > row where "PIN" is a secret value)',
    ]);
  });

  it('the sentence a person approves names the grid, the column, the value or variable and the cell (rowTargetWords)', () => {
    expect(rowTargetWords(row('Document', '{{var.document}}'))).toBe('the row of "gridResults" where "Document" is the variable document');
    expect(rowTargetWords(row('Document', '1000-0007', 'Status'))).toBe('the "Status" cell of the row of "gridResults" where "Document" is "1000-0007"');
    expect(rowTargetWords(row(0, 'INV-{{var.n}}', 3))).toBe('the column 3 cell of the row of "gridResults" where column 0 is a value made with the variable n');
    expect(rowTargetWords(row('Order', '{{var.order}}', undefined, { controlType: 'CheckBox', automationId: 'chkDone' }))).toBe('"chkDone" in the row of "gridResults" where "Order" is the variable order');
    // A secret variable's value and a credential-like column's are "a secret value".
    expect(rowTargetWords(row('Customer', '{{var.pin}}'), ['pin'])).toBe('the row of "gridResults" where "Customer" is a secret value');
    expect(rowTargetWords(row('PIN', '4821'))).toBe('the row of "gridResults" where "PIN" is a secret value');
    expect(rowTargetWords(uia('txtUser'))).toBeUndefined();
  });

  it('is refused with a sentence, never ignored, in fallbacks, when, expect, waitFor, select, key and readTable', () => {
    const only = 'a row condition is only allowed in the target of click, doubleClick, fill, check and read';
    const r = row('Order', 'ORD-1001');
    expect(issues(doc([{ intent: 'x', click: uia('btnSearch', 'Button'), when: { visible: r } }]))).toEqual([`steps[0].when.visible.uia.path[1].row: ${only}, not in when`]);
    expect(issues(doc([{ intent: 'x', click: uia('btnSearch', 'Button'), expect: { visible: r } }]))).toEqual([`steps[0].expect.visible.uia.path[1].row: ${only}, not in expect`]);
    expect(issues(doc([{ intent: 'x', waitFor: { target: r } }]))).toEqual([`steps[0].waitFor.target.uia.path[1].row: ${only}, not in waitFor`]);
    expect(issues(doc([{ intent: 'x', select: { field: r, option: 'A' } }]))).toEqual([`steps[0].select.field.uia.path[1].row: ${only}, not in select`]);
    expect(issues(doc([{ intent: 'x', key: { key: 'Enter', target: r } }]))).toEqual([`steps[0].key.target.uia.path[1].row: ${only}, not in key`]);
    expect(issues(doc([{ intent: 'x', readTable: { target: r, as: 'rows' } }]))).toEqual([`steps[0].readTable.target.uia.path[1].row: ${only}, not in readTable`]);
    expect(issues(doc([{ intent: 'x', click: { ...uia('btnSearch', 'Button'), fallbacks: [r] } }]))).toEqual([`steps[0].click.fallbacks[0].uia.path[1].row: ${only}, not in a fallback`]);
    expect(issues(doc([{ intent: 'x', click: { ...r, fallbacks: [uia('gridResults', 'DataGrid')] } }]))).toEqual(['steps[0].click.fallbacks: a target with a row condition has no fallbacks']);
  });

  it('is refused where its shape is wrong: first, twice, mixed, an empty or unknown part, a read of the row itself', () => {
    const one = (locator: unknown) => issues(doc([{ intent: 'x', click: locator }]));
    expect(one({ uia: { path: [{ row: { column: 'Order', equals: 'A' } }] } })).toEqual(['steps[0].click.uia.path[0].row must follow the condition that finds the grid']);
    expect(one({ uia: { path: [GRID, { row: { column: 'Order', equals: 'A' } }, { row: { column: 'Status', equals: 'Open' } }] } })).toEqual(['steps[0].click.uia.path has more than one row condition']);
    expect(one({ uia: { path: [GRID, { controlType: 'DataItem', row: { column: 'Order', equals: 'A' } }] } })).toEqual(['steps[0].click.uia.path[1] holds row alone: a row condition takes no controlType']);
    expect(one(row('Order', ''))).toEqual(['steps[0].click.uia.path[1].row.equals must be a non-empty single-line string of at most 500 characters']);
    expect(one({ uia: { path: [GRID, { row: { column: 'Order', contains: 'A' } }] } })).toEqual(expect.arrayContaining(['steps[0].click.uia.path[1].row has unknown key "contains"']));
    expect(one(row(200, 'A'))).toEqual(['steps[0].click.uia.path[1].row.column must be a header text or a column index between 0 and 199']);
    expect(one(row('{{var.column}}', 'A'))[0]).toMatch(/^steps\[0\]\.click\.uia\.path\[1\]\.row\.column: \{\{var\.\*\}\} is never rendered here/);
    expect(one(row('Order', 'A', '{{var.cell}}'))[0]).toMatch(/^steps\[0\]\.click\.uia\.path\[1\]\.row\.cell: \{\{var\.\*\}\} is never rendered here/);
    const read = (target: DesktopLocator) => issues(doc([{ intent: 'x', read: { target, as: 'v' } }]));
    expect(read(row('Order', 'A'))).toEqual(['steps[0].read.target.uia.path[1].row: a read of a row reads one of its cells: give cell, and no condition after the row']);
    expect(read(row('Order', 'A', 'Amount', { controlType: 'Text' }))).toEqual(['steps[0].read.target.uia.path[1].row: a read of a row reads one of its cells: give cell, and no condition after the row']);
    // A run variable never steers a write: a declared write step's row condition holds no {{var.name}}.
    expect(issues(doc([{ ...OPEN(), write: true }]))[0]).toMatch(/steps\[0\]\.doubleClick\.uia\.path\[1\]\.row\.equals/);
    expect(issues(doc([{ intent: 'Post the order', click: row('Order', 'ORD-1001'), write: true }]))).toEqual([]);
  });

  it('renders the value from the run variables, refuses a secret, and never renders the column or the cell', () => {
    const masker = createMasker(['hunter2-secret']);
    const step = parseDesktopScript(doc([AMOUNT])).steps[0] as DesktopStep;
    const live = renderLocators(step, { order: 'ORD-1003' }, masker) as typeof AMOUNT;
    expect(live.read.target.uia.path[1]).toEqual({ row: { column: 'Order', equals: 'ORD-1003', cell: 'Amount' } });
    expect((step as typeof AMOUNT).read.target.uia.path[1]).toEqual({ row: { column: 'Order', equals: '{{var.order}}', cell: 'Amount' } });
    expect(() => renderLocators(step, { order: 'x hunter2-secret' }, masker)).toThrow('an input value contains a credential secret');
  });

  it('a step set with a row target, or a readTable step, needs a 0.3 runner', () => {
    const plain = parseDesktopScript(doc([...SIGN_IN, ...SEARCH])) as DesktopScript;
    expect(needsRunner03(plain)).toBeUndefined();
    expect(needsRunner03(parseDesktopScript(doc([...SIGN_IN, OPEN()])))).toBe("a row target (a grid row named by a column's value)");
    expect(needsRunner03(parseDesktopScript(doc([{ intent: 'Read', readTable: { target: uia('gridResults', 'DataGrid'), as: 'rows' } }, OPEN()])))).toBe('a readTable step');
  });

  it('AI repair never repairs a row step', () => {
    const d = parseDesktopScript(doc([...SIGN_IN, ...SEARCH, OPEN()]));
    expect(unrepairable(d.steps[5]!, () => false)).toBe(ROW_TARGET_NOT_REPAIRED);
    expect(unrepairable(d.steps[4]!, () => false)).toBeUndefined();
    expect(() => compileFix(d, { failedIndex: 5, part: 'target', loc: uia('gridResults', 'DataGrid'), recorded: [] }, (s) => s)).toThrow(PatchError);
    expect(() => compileFix(d, { failedIndex: 5, part: 'target', loc: uia('gridResults', 'DataGrid'), recorded: [] }, (s) => s)).toThrow(ROW_TARGET_NOT_REPAIRED);
  });

  it("reads the runner's row answers: no row, several rows, a hidden column; the rest as before", () => {
    const none = runnerError(RUNNER_ROW, `row: ${gridText('NoRow', '"Order"')}`);
    expect(none).toBeInstanceOf(RowNotFoundError);
    expect(none.message).toBe('no row of the list holds the value given in column "Order"');
    const several = runnerError(RUNNER_ROW, `row: ${gridText('SeveralRows', 2, '"Customer"')}`);
    expect(several).toBeInstanceOf(RowsNotUniqueError);
    expect(several.message).toMatch(/^2 rows of the list hold the value given in column "Customer"; a row target acts on one row\./);
    expect(runnerError(-32003, `policy_refused: ${gridText('HiddenColumn', '"PIN"')}`)).toBeInstanceOf(RowHiddenRefusedError);
    expect(runnerError(-32003, 'policy_refused: reading a password or credential field is not allowed')).not.toBeInstanceOf(RowHiddenRefusedError);
  });
});

describe('row targets on the fake runner', () => {
  it('acts on the one row whose cell holds the value and reads one of its cells; nothing holds the value but the read', async () => {
    const r = succeeded(await run(doc([...SIGN_IN, ...SEARCH, OPEN(), AMOUNT])));
    expect(r.outputs).toEqual([{ index: 6, verb: 'read', as: 'amount', text: '300.00' }]);
    const acts = runner!.requests.filter((q) => q.method === 'act').slice(-2);
    expect(acts.map((q) => q.params.action)).toEqual(['doubleClick', 'read']);
    expect(acts[0]!.params.target).toEqual({ path: [GRID, { row: { column: 'Order', equals: 'ORD-1003' } }] });
    expect(runner!.rowFinds).toEqual([{ rows: 3 }, { rows: 3 }]);
    expect(JSON.stringify(r.log)).not.toContain('ORD-1003');
    // The wait before each act looked for the grid alone: the row is named in act only.
    const resolves = runner!.requests.filter((q) => q.method === 'resolve').slice(-2);
    expect(resolves.map((q) => q.params.target)).toEqual([{ path: [GRID] }, { path: [GRID] }]);
    expect(runner!.rowTargetMethods).toEqual(['act', 'act']);
  });

  it('no row fails not_found, naming the column and the condition as signed, never the value', async () => {
    const r = failed(await run(doc([...SIGN_IN, ...SEARCH, OPEN()]), { ...VARS, order: 'ORD-9999' }));
    expect(r.code).toBe('not_found');
    expect(r.message).toBe(`Step 6 (Open the order): ${gridText('NoRow', '"Order"')} (row where "Order" is "{{var.order}}")`);
    expect(JSON.stringify(r)).not.toContain('ORD-9999');
    // The failure evidence after it (windows, view) sends no row target, and no request but the act holds the value.
    expect(runner!.rowTargetMethods).toEqual(['act']);
    expect(runner!.requests.filter((q) => q.method !== 'act' && JSON.stringify(q.params).includes('ORD-9999'))).toEqual([]);
  });

  it('several rows fail incomplete with their count, never acting on the first', async () => {
    const d = doc([...SIGN_IN, ...SEARCH, { intent: 'Open the customer', click: row('Customer', '{{var.customer}}') }]);
    const r = failed(await run(d, { ...VARS, customer: 'ACME' }));
    expect(r.code).toBe('incomplete');
    expect(r.message).toBe(`Step 6 (Open the customer): ${gridText('SeveralRows', 2, '"Customer"')} (row where "Customer" is "{{var.customer}}")`);
    expect(runner!.rowFinds).toEqual([]);
  });

  it('optional skips a step whose row is not there, never one whose value names several rows', async () => {
    const skipped = succeeded(await run(doc([...SIGN_IN, ...SEARCH, OPEN({ optional: true })]), { ...VARS, order: 'ORD-9999' }));
    expect(skipped.log[5]).toMatchObject({ status: 'skipped' });
    expectRowsInActOnly(runner!);
    await runner!.close();
    runner = undefined;
    const several = failed(await run(doc([...SIGN_IN, ...SEARCH, { intent: 'Open', click: row('Status', 'Open'), optional: true }])));
    expect(several.code).toBe('incomplete');
  });

  it('a column a table read hides is refused, matched or not, and optional does not skip it; nor is a hidden cell read', async () => {
    runner = await FakeRunner.start();
    runner.table = { columns: ['Order', 'PIN', 'Status', 'Amount'], rows: [] };
    for (const equals of ['ACME', 'nobody']) {
      const r = failed(await run(doc([...SIGN_IN, ...SEARCH, { intent: 'Find by PIN', click: row('PIN', equals), optional: true }])));
      expect(r.code).toBe('policy_violation');
      // The value of a credential-like column is never shown, a literal one neither.
      expect(r.message).toBe(`Step 6 (Find by PIN): ${gridText('HiddenColumn', '"PIN"')} (row where "PIN" is a secret value)`);
      expect(r.message).not.toContain(equals);
    }
    const cell = failed(await run(doc([...SIGN_IN, ...SEARCH, { intent: 'Read the PIN', read: { target: row('Order', 'ORD-1001', 'PIN'), as: 'pin' } }])));
    expect(cell.code).toBe('policy_violation');
    expect(cell.message).toBe('Step 6 (Read the PIN): reading a password or credential field is not allowed');
  });
});
