// readTable in desktop step sets: every row of a grid or list (the runner's table.read, which scrolls a list that
// virtualizes its rows and keys each row on its index) into the run outputs (Data `tables`) under its name. A table is
// returned whole or the step fails: more rows than maxRows, more than 200 columns or more than 8 MiB of cell text end it
// with the runner's `limit:` sentence. Cells are masked like read values; the log has only the counts.
import { afterEach, describe, expect, it } from 'vitest';
import { checkDesktopTrust, runDesktopTask, type DesktopTaskInput, type DesktopTaskResult } from '../src/desktop/task.js';
import { describeDesktopStep, desktopSafetyFlags, desktopStepChanges, looksLikeWrite } from '../src/proposal/desktop.js';
import { signScript, verifyScript } from '../src/sign.js';
import { parseDesktopScript } from '../src/steps/parse.js';
import type { DesktopLocator } from '../src/types.js';
import { DEMO_PASSWORD, DEMO_USER, ERP_PASSWORD, ERP_POLICY, ERP_USER, erpLineItems, FakeRunner, type FakeRunnerOptions } from './fake-runner.js';
import { gridText } from './runner-text.js';

const KEY = 'desktop-signing-key-0123456789abcdef';
const WHO = 'ops@example.com';
const uia = (automationId: string, controlType = 'Edit'): DesktopLocator => ({ uia: { path: [{ controlType, automationId }] } });
const doc = (steps: unknown[]) => ({ surface: 'desktop', name: 'erp-orders', version: 1, app: { exe: 'ErpDemo.exe' }, steps });

const SIGN_IN = [
  { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
  { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
  { intent: 'Sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('txtSearch') } },
];
const SEARCH = (value: string) => [
  { intent: 'Search for the customer', fill: { field: uia('txtSearch'), value } },
  { intent: 'Run the search', click: uia('btnSearch', 'Button') },
];
const READ_ORDERS = (more: Record<string, unknown> = {}, step: Record<string, unknown> = {}) =>
  ({ intent: 'Read every order', readTable: { target: uia('gridResults', 'DataGrid'), as: 'orders', ...more }, ...step });
const ORDERS = doc([...SIGN_IN, ...SEARCH('ACME'), READ_ORDERS()]);
const VARS = { user: DEMO_USER, password: DEMO_PASSWORD };
const ORDER_COLUMNS = ['Order', 'Customer', 'Status', 'Amount'];

let runner: FakeRunner | undefined;
afterEach(async () => {
  await runner?.close();
  runner = undefined;
});

const signed = (d: unknown) => ({ required: true, signature: signScript(d, KEY, { approvedBy: WHO }).signature, approvedBy: WHO, key: KEY });
async function run(d: unknown, opts: FakeRunnerOptions = {}, more: Partial<DesktopTaskInput> = {}): Promise<DesktopTaskResult> {
  runner ??= await FakeRunner.start(opts);
  return runDesktopTask({ script: d, trust: signed(d), runner: runner.endpoint, vars: VARS, secretVars: ['password'], defaultStepTimeoutMs: 1000, ...more });
}
const failed = (r: DesktopTaskResult) => {
  if (r.ok) throw new Error('expected a failure');
  return r;
};
const succeeded = (r: DesktopTaskResult) => {
  if (!r.ok) throw new Error(`expected success, got ${r.code}: ${r.message}`);
  return r;
};
/** A list of `n` rows of three columns, as a test's table.read finds it. */
const list = (n: number, cell = (r: number, c: number) => `r${r}c${c}`) => ({
  columns: ['Name', 'City', 'Status'], rows: Array.from({ length: n }, (_, r) => [0, 1, 2].map((c) => cell(r, c))),
});

describe('readTable: the step format', () => {
  it('parses, signs and verifies; maxRows is part of what is signed', () => {
    const d = doc([...SIGN_IN, READ_ORDERS({ maxRows: 2000 })]);
    expect(parseDesktopScript(d).steps[3]).toEqual(READ_ORDERS({ maxRows: 2000 }));
    const { signature } = signScript(d, KEY, { approvedBy: WHO });
    expect(verifyScript(d, KEY, { approvedBy: WHO, signature })).toBe(true);
    expect(checkDesktopTrust(d, signed(d))).toEqual({ ok: true, signed: true });
    expect(verifyScript(doc([...SIGN_IN, READ_ORDERS({ maxRows: 10_000 })]), KEY, { approvedBy: WHO, signature })).toBe(false);
  });

  it('the reviewer sees the table read and its maximum; it is no write and raises no flag', () => {
    const parsed = parseDesktopScript(doc([...SIGN_IN, READ_ORDERS(), { intent: 'Read at most 2000 orders', readTable: { target: uia('gridResults', 'DataGrid'), as: 'some', maxRows: 2000 } }]));
    expect(describeDesktopStep(parsed.steps[3])).toBe('Read every order (read every row of "DataGrid" id "gridResults" as "orders")');
    expect(describeDesktopStep(parsed.steps[4])).toBe('Read at most 2000 orders (read every row of "DataGrid" id "gridResults" as "some"; at most 2000 rows)');
    expect(desktopStepChanges(parsed).map((c) => c.now)[3]).toBe('Read every order (read every row of "DataGrid" id "gridResults" as "orders")');
    expect(desktopSafetyFlags(parsed)).toEqual(['desktop app: "ErpDemo.exe"']);
    // Its target's name is never read as a write word: a grid named Save or Post reads rows, nothing else.
    expect(looksLikeWrite({ intent: 'Read the posted lines', readTable: { target: { uia: { path: [{ controlType: 'DataGrid', name: 'Post' }] } }, as: 'lines' } })).toBe(false);
  });
});

describe('readTable on the fake runner', () => {
  it('reads every row of the results grid into the run outputs under its name; the log has only the counts', async () => {
    const r = succeeded(await run(ORDERS));
    expect(r.outputs).toEqual([{
      index: 5, verb: 'readTable', as: 'orders',
      table: {
        columns: ORDER_COLUMNS, rowCount: 2,
        rows: [
          { Order: 'ORD-1001', Customer: 'ACME', Status: 'Open', Amount: '120.00' },
          { Order: 'ORD-1002', Customer: 'ACME', Status: 'Closed', Amount: '75.50' },
        ],
      },
    }]);
    expect(r.log[5]).toMatchObject({ status: 'ok', output: { table: { rows: 2, columns: 4 } } });
    expect(JSON.stringify(r.log)).not.toContain('ORD-1001');
    // One table.read with the run's id, the target, the default maximum and what is left of the step's timeout.
    const reads = runner!.requests.filter((q) => q.method === 'table.read');
    expect(reads).toHaveLength(1);
    expect(runner!.requests[1].method).toBe('run.begin');
    expect(reads[0].params).toMatchObject({ runId: runner!.requests[1].params.runId, target: { path: [{ controlType: 'DataGrid', automationId: 'gridResults' }] }, maxRows: 5000 });
    expect(reads[0].params.timeoutMs).toBeGreaterThan(0);
    // It sends no input: the step's only other runner call is the resolve of its target, and no act follows it.
    const methods = runner!.methods();
    const at = methods.indexOf('table.read');
    expect(methods.slice(at - 1, at + 1)).toEqual(['resolve', 'table.read']);
    expect(methods.slice(at)).not.toContain('act');
  });

  it('reads the ERP Demo\'s line items grid by its column headers, with the values its cells hold', async () => {
    const select = { intent: 'Choose the company', select: { field: uia('cmbCompany', 'ComboBox'), option: '1000' } };
    const d = doc([
      { intent: 'Type the user name', fill: { field: uia('txtUser'), value: '{{var.user}}' } },
      { intent: 'Type the password', fill: { field: uia('txtPassword'), value: '{{var.password}}' } },
      { intent: 'Sign in', click: uia('btnSignIn', 'Button'), expect: { visible: uia('cmbCompany', 'ComboBox') } },
      select, { intent: 'Search', click: uia('btnSearch', 'Button') },
      { intent: 'Read the line items', readTable: { target: uia('gridResults', 'Table'), as: 'lines', maxRows: 100 } },
    ]);
    const r = succeeded(await run(d, { app: 'erp', policy: ERP_POLICY }, { vars: { user: ERP_USER, password: ERP_PASSWORD } }));
    const items = erpLineItems('1000', '2026-01-01', '2026-12-31');
    const columns = ['Document', 'Date', 'Company', 'Vendor', 'Amount', 'Currency', 'Status'];
    expect(r.outputs[0].table).toEqual({ columns, rowCount: 12, rows: items.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]]))) });
    expect(runner!.requests.find((q) => q.method === 'table.read')?.params.maxRows).toBe(100);
  });

  it('names columns as extractTable does: an empty header is column_N, a repeat name_2, id is id_2', async () => {
    runner = await FakeRunner.start();
    runner.table = { columns: ['id', '', 'Name', 'Name'], rows: [['7', 'a', 'b', 'c'], ['8', 'd', 'e']] };
    const r = succeeded(await run(ORDERS));
    expect(r.outputs[0].table).toEqual({
      columns: ['id_2', 'column_2', 'Name', 'Name_2'], rowCount: 2,
      rows: [{ id_2: '7', column_2: 'a', Name: 'b', Name_2: 'c' }, { id_2: '8', column_2: 'd', Name: 'e', Name_2: '' }],
    });
    // A grid without headers: each column named by its place.
    runner.table = { columns: [], rows: [['x', 'y']] };
    expect(succeeded(await run(ORDERS)).outputs[0].table?.columns).toEqual(['column_1', 'column_2']);
  });

  it('at more rows than maxRows the step fails with the runner\'s limit sentence: the count the list states and the two ways out', async () => {
    runner = await FakeRunner.start();
    runner.table = list(500);
    const d = doc([...SIGN_IN, ...SEARCH('ACME'), READ_ORDERS({ maxRows: 100 })]);
    const r = failed(await run(d));
    const sentence = 'limit: the list has more than 100 rows (it says 500). Raise maxRows (up to 10000), or narrow the list with the app\'s own search or filter first';
    expect(`limit: ${gridText('TooManyRows', 100, gridText('RowsItSays', 500))}`).toBe(sentence);
    expect({ code: r.code, message: r.message }).toEqual({ code: 'incomplete', message: `Step 6 (Read every order): ${sentence}` });
    // optional never skips a limit.
    const optional = failed(await run(doc([...SIGN_IN, ...SEARCH('ACME'), READ_ORDERS({ maxRows: 100 }, { optional: true })])));
    expect(optional.message).toBe(`Step 6 (Read every order): ${sentence}`);
    // A list that states no count, at the default maximum; and at 10000 only the filter is left.
    runner.table = { ...list(5001), stated: null };
    expect(failed(await run(ORDERS)).message).toBe('Step 6 (Read every order): limit: the list has more than 5000 rows. Raise maxRows (up to 10000), or narrow the list with the app\'s own search or filter first');
    runner.table = { ...list(1), stated: 10_001 };
    expect(failed(await run(doc([...SIGN_IN, ...SEARCH('ACME'), READ_ORDERS({ maxRows: 10_000 })]))).message)
      .toBe('Step 6 (Read every order): limit: the list has more than 10000 rows (it says 10001). Narrow the list with the app\'s own search or filter first');
  });

  it('more than 200 columns or 8 MiB of cell text fail with their limit', async () => {
    runner = await FakeRunner.start();
    runner.table = { columns: Array.from({ length: 201 }, (_, i) => `c${i}`), rows: [] };
    const wide = failed(await run(ORDERS));
    expect({ code: wide.code, message: wide.message }).toEqual({ code: 'incomplete', message: 'Step 6 (Read every order): limit: the list has 201 columns, more than 200. Show fewer columns in the app first' });
    runner.table = { columns: ['Text'], rows: Array.from({ length: 33 }, () => ['a'.repeat(256 * 1024)]) };
    const big = failed(await run(ORDERS));
    expect({ code: big.code, message: big.message }).toEqual({
      code: 'incomplete', message: 'Step 6 (Read every order): limit: the list\'s cells hold more than 8 MiB of text by row 33. Narrow the list with the app\'s own search or filter first',
    });
  });

  it('an element that holds no rows, a list that does not number its rows, or one that keeps changing is drift', async () => {
    const notGrid = failed(await run(doc([...SIGN_IN, { intent: 'Read the count', readTable: { target: uia('lblCount', 'Text'), as: 'count' } }])));
    expect({ code: notGrid.code, message: notGrid.message }).toEqual({ code: 'drift_detected', message: `Step 4 (Read the count): ${gridText('NoRows')}` });
    runner!.table = { ...list(3), unnumbered: true };
    const unnumbered = failed(await run(ORDERS));
    expect(unnumbered.code).toBe('drift_detected');
    expect(unnumbered.message).toBe(`Step 6 (Read every order): ${gridText('Unnumbered')}`);
    expect(unnumbered.message).toContain('aria-rowindex');
    runner!.table = { ...list(3), changing: true };
    const changing = failed(await run(ORDERS));
    expect(changing.code).toBe('drift_detected');
    expect(changing.message).toMatch(/^Step 6 \(Read every order\): the list changed while it was read \(/);
  });

  it('masks secrets and typed variable values in cells and headers, in the outputs and everywhere else', async () => {
    runner = await FakeRunner.start();
    const CUSTOMER = 'Harbor Holdings';
    runner.table = { columns: ['Name', `Owner ${CUSTOMER}`], rows: [[CUSTOMER, DEMO_PASSWORD], ['Cedar Supply', `pw ${DEMO_PASSWORD} here`]] };
    const d = doc([...SIGN_IN, ...SEARCH('{{var.customer}}'), READ_ORDERS()]);
    const r = succeeded(await run(d, {}, { vars: { ...VARS, customer: CUSTOMER } }));
    expect(r.outputs[0].table).toEqual({
      columns: ['Name', 'Owner [secret]'], rowCount: 2,
      rows: [{ Name: '[secret]', 'Owner [secret]': '[secret]' }, { Name: 'Cedar Supply', 'Owner [secret]': 'pw [secret] here' }],
    });
    expect(JSON.stringify(r)).not.toContain(DEMO_PASSWORD);
    expect(JSON.stringify(r)).not.toContain(CUSTOMER);
  });

  it('password cells and credential-like columns come back empty, named in hiddenColumns; the masker still runs over the rest', async () => {
    runner = await FakeRunner.start();
    const CUSTOMER = 'Harbor Holdings';
    runner.table = {
      columns: ['User', 'Password', 'Note'],
      rows: [['ann', 'hunter2-ann', `for ${CUSTOMER}`], ['bob', 'hunter2-bob', 'pw-in-a-cell']],
      passwordCells: [[1, 2]],
    };
    const d = doc([...SIGN_IN, ...SEARCH('{{var.customer}}'), READ_ORDERS()]);
    const r = succeeded(await run(d, {}, { vars: { ...VARS, customer: CUSTOMER } }));
    expect(r.outputs[0].table).toEqual({
      columns: ['User', 'Password', 'Note'], rowCount: 2, hiddenColumns: [1, 2],
      rows: [{ User: 'ann', Password: '', Note: 'for [secret]' }, { User: 'bob', Password: '', Note: '' }],
    });
    expect(r.log[5]).toMatchObject({
      status: 'ok', output: { table: { rows: 2, columns: 3, hiddenColumns: [1, 2] } },
      note: 'hiddenColumns 1, 2: cells of password or credential-like fields there came back empty',
    });
    expect(JSON.stringify(r)).not.toContain('hunter2');
    expect(JSON.stringify(r)).not.toContain('pw-in-a-cell');
    // A plain grid has none, and its log no note.
    runner.table = list(2);
    const plain = succeeded(await run(ORDERS));
    expect(plain.outputs[0].table).not.toHaveProperty('hiddenColumns');
    expect(plain.log[5].note).toBeUndefined();
  });

  it('two headers masked to one name are named apart, their cells kept in place', async () => {
    runner = await FakeRunner.start();
    const CUSTOMER = 'Harbor Holdings';
    runner.table = { columns: [CUSTOMER, `${CUSTOMER}`, 'City'], rows: [['a', 'b', 'c']] };
    const d = doc([...SIGN_IN, ...SEARCH('{{var.customer}}'), READ_ORDERS()]);
    const r = succeeded(await run(d, {}, { vars: { ...VARS, customer: CUSTOMER } }));
    expect(r.outputs[0].table).toEqual({ columns: ['[secret]', '[secret]_2', 'City'], rowCount: 1, rows: [{ '[secret]': 'a', '[secret]_2': 'b', City: 'c' }] });
  });

  it('a runner that answers more rows than it was asked for, or no table, fails the step', async () => {
    runner = await FakeRunner.start();
    // The fake's table.read answers this instead of what it finds.
    const answer = (result: unknown) => {
      (runner as unknown as { tableRead: () => Promise<unknown> }).tableRead = async () => result;
    };
    answer({ columns: ['a'], rows: Array.from({ length: 6 }, () => ['x']) });
    const tooMany = failed(await run(doc([...SIGN_IN, ...SEARCH('ACME'), READ_ORDERS({ maxRows: 5 })])));
    expect(tooMany.message).toBe('Step 6 (Read every order): the desktop runner answered the table read with something other than a table within its limits');
    answer({ columns: 'a', rows: [] });
    expect(failed(await run(ORDERS)).message).toContain('something other than a table');
    // hiddenColumns names columns of the table, each once, in order.
    for (const hiddenColumns of [[3], [-1], [1, 0], [0, 0], ['0'], 'all']) {
      answer({ columns: ['a', 'b'], rows: [['', 'y']], hiddenColumns });
      expect(failed(await run(ORDERS)).message, JSON.stringify(hiddenColumns)).toContain('something other than a table');
    }
    answer({ columns: ['a', 'b'], rows: [['', 'y']], hiddenColumns: [0] });
    expect(succeeded(await run(ORDERS)).outputs[0].table?.hiddenColumns).toEqual([0]);
  });
});
