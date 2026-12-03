// A UiPath Extract Table Data on a desktop table, grid or list becomes a readTable step at its place in the steps: its
// own target in its window, its output variable as `as`, no maxRows (the step's default). An extraction that pages, or
// whose target is missing or not one table, stays untranslated. ExtractMetadata is read only for the credential note.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { importSource } from '../src/import/index.js';
import type { ImportItem, ImportOptions, ImportResult } from '../src/import/types.js';
import { describeDesktopStep, desktopProposal } from '../src/proposal/desktop.js';
import { proposalDigest } from '../src/proposal/proposal.js';
import { parseDesktopScript } from '../src/steps/parse.js';
import type { DesktopScript, DesktopStep } from '../src/types.js';

const MAIN = readFileSync(fileURLToPath(new URL('./fixtures/import/uipath-erp-grid/Main.xaml', import.meta.url)), 'utf8');
const OPTS: ImportOptions = { name: 'vendors', hasSiteLogin: false };
const run = (xaml = MAIN): ImportResult => importSource('uipath', xaml, OPTS);
/** The fixture with one piece of it replaced, which must be there. */
const changed = (from: string, to: string): string => {
  expect(MAIN).toContain(from);
  return MAIN.replace(from, to);
};

const W = { exe: 'erpdemo.exe', title: 'ERP Demo - Vendors' };
const withFallback = (cond: Record<string, string>) => ({
  uia: { window: W, path: [cond] },
  fallbacks: [{ uia: { window: W, path: [{ controlType: cond.controlType, automationId: cond.automationId }] } }],
});
const VENDORS = withFallback({ controlType: 'List', automationId: 'lstVendors', name: 'Vendors' });
const ACCOUNTS = withFallback({ controlType: 'DataGrid', automationId: 'gridAccounts', name: 'Accounts' });

const NOTE = 'it became a readTable step that reads every column and at most 5000 rows: UiPath\'s own column selection (ExtractMetadata) and row limit are not imported. The step needs the Windows package 0.3.0 or later';
const HIDDEN = '. Columns whose names look like credentials come back empty, and the step\'s hiddenColumns lists them';
const PAGES = 'it reads more than one page (a next page link or Max Pages): a readTable step reads one table and cannot page, and a partial read that looks complete would be worse than none, so it was not imported: narrow the list to one page with the app\'s own search or filter, and add a readTable step by hand';
const NOT_ONE = 'its target is not one table, grid or list element, which is what a readTable step reads, so it was not imported: add a readTable step on the table by hand';

const script = (r: ImportResult): DesktopScript => {
  expect(r.report.items.filter((i) => i.kind === 'error')).toEqual([]);
  expect(r.desktopDrafts).toHaveLength(1);
  return r.desktopDrafts![0].script;
};
const tableSteps = (r: ImportResult): DesktopStep[] => script(r).steps.filter((s) => 'readTable' in s);
const about = (r: ImportResult, what: string): Pick<ImportItem, 'kind' | 'reason'>[] =>
  r.report.items.filter((i) => i.what === what).map(({ kind, reason }) => ({ kind, reason }));

describe('UiPath Extract Table Data on the desktop becomes a readTable step', () => {
  it('each one at its place, on its own target in its window, under its output variable, with no maxRows', () => {
    const steps = script(run()).steps;
    const intents = steps.map((s) => s.intent);
    expect(intents.slice(-4)).toEqual(['Click Search', 'Read Vendor count as out_VendorCount', 'Read every row of Vendors as dtVendors', 'Read every row of Accounts as dtVendors_2']);
    expect(steps.slice(-2)).toEqual([
      { intent: 'Read every row of Vendors as dtVendors', readTable: { target: VENDORS, as: 'dtVendors' } },
      { intent: 'Read every row of Accounts as dtVendors_2', readTable: { target: ACCOUNTS, as: 'dtVendors_2' } },
    ]);
    // No row limit is written: the step reads up to its default, 5000.
    for (const s of steps.slice(-2)) expect(Object.keys((s as Extract<DesktopStep, { readTable: unknown }>).readTable).sort()).toEqual(['as', 'target']);
  });

  it('the note on each step: every column, at most 5000 rows, no column selection, the Windows package; credential-like columns only when ExtractMetadata names one', () => {
    const r = run();
    expect(about(r, 'Vendors')).toEqual([{ kind: 'converted', reason: `ExtractData: ${NOTE}` }]);
    expect(about(r, 'Accounts')).toEqual([{ kind: 'converted', reason: `NExtractData: ${NOTE}${HIDDEN}` }]);
    expect(about(r, 'Read every row of Accounts')).toEqual([{ kind: 'converted', reason: 'the rows are returned as dtVendors_2: dtVendors is already used by an earlier read' }]);
  });

  it('nothing from ExtractMetadata goes into the steps or the report: no cell value, no sample, no column name', () => {
    const r = run();
    const seen = JSON.stringify({ drafts: r.desktopDrafts, report: r.report, flow: r.flow });
    expect(seen).not.toContain('V-PLANTED-4711');
    expect(seen).not.toMatch(/\bPIN\b/);
    expect(seen).not.toContain('City');
    expect(seen).not.toContain('extract-table');
  });

  it('an ExtractMetadata text over 64 KiB is not scanned: the import completes and the note carries the credential sentence', () => {
    // 200 KiB once decoded: "<column " 25,600 times with no ">", each of which would scan to the end without the bounds.
    // The Vendors grid's own columns name no credential: the sentence comes from the cap alone.
    const classic = /ExtractMetadata="&lt;extract-table get_columns_name='1' get_empty_columns='1'&gt;[^"]*"/;
    expect(MAIN).toMatch(classic);
    const r = run(MAIN.replace(classic, `ExtractMetadata="${'&lt;column '.repeat(25_600)}"`));
    expect(about(r, 'Vendors')).toEqual([{ kind: 'converted', reason: `ExtractData: ${NOTE}${HIDDEN}` }]);
  });

  it('a name attribute more than 500 characters into its column tag is not matched', () => {
    const r = run(changed('exact=\'1\' name=\'PIN\'', `exact='1' pad='${'x'.repeat(600)}' name='PIN'`));
    expect(about(r, 'Accounts')).toEqual([{ kind: 'converted', reason: `NExtractData: ${NOTE}` }]);
  });

  it('the steps parse, each readTable is in the digest, and the review shows it', () => {
    const s = script(run());
    expect(() => parseDesktopScript(s)).not.toThrow();
    const digest = proposalDigest(desktopProposal(s));
    const other = structuredClone(s);
    const last = other.steps[other.steps.length - 1] as Extract<DesktopStep, { readTable: unknown }>;
    last.readTable.as = 'accounts';
    expect(proposalDigest(desktopProposal(other))).not.toBe(digest);
    expect(describeDesktopStep(s.steps[s.steps.length - 2])).toContain('read every row of');
  });

  it('`as` is unique against every read and readTable name, and `table` when UiPath stores the rows in no plain variable', () => {
    const shared = run(changed('[out_VendorCount]', '[dtVendors]'));
    expect(script(shared).steps.slice(-3).map((s) => s.intent)).toEqual([
      'Read Vendor count as dtVendors', 'Read every row of Vendors as dtVendors_2', 'Read every row of Accounts as dtVendors_3',
    ]);
    const none = run(changed(' DataTable="[dtVendors]"', ''));
    expect(tableSteps(none).map((s) => s.intent)).toEqual(['Read every row of Vendors as table', 'Read every row of Accounts as dtVendors']);
    expect(about(none, 'Read every row of Vendors')).toEqual([{ kind: 'converted', reason: 'the rows are returned as table: UiPath stores them in no plain variable' }]);
  });
});

describe('an Extract Table Data that cannot be one readTable step stays untranslated, with its reason', () => {
  it('a next page link (classic NextLinkSelector) is refused; the other extraction still imports', () => {
    const r = run(changed('NextLinkSelector="{x:Null}"', 'NextLinkSelector="&lt;uia automationid=\'btnNext\' name=\'Next\' role=\'button\' /&gt;"'));
    expect(about(r, 'Extract Structured Data \'Vendors\'')).toEqual([{ kind: 'untranslated', reason: `ExtractData: ${PAGES}` }]);
    expect(tableSteps(r).map((s) => s.intent)).toEqual(['Read every row of Accounts as dtVendors']);
  });

  it('a Next button target (a property element) is refused, and so is Max Pages', () => {
    const next = run(changed('</uix:NExtractData.Target>', '</uix:NExtractData.Target><uix:NExtractData.NextLink><uix:TargetAnchorable FullSelectorArgument="&lt;uia automationid=\'btnNext\' role=\'button\' /&gt;" /></uix:NExtractData.NextLink>'));
    expect(about(next, 'Extract Table Data \'Accounts\'')).toEqual([{ kind: 'untranslated', reason: `NExtractData: ${PAGES}` }]);
    expect(tableSteps(next).map((s) => s.intent)).toEqual(['Read every row of Vendors as dtVendors']);
    const pages = run(changed('ExtractedData="[dtVendors]"', 'ExtractedData="[dtVendors]" LimitExtractionTo="MaxPages"'));
    expect(about(pages, 'Extract Table Data \'Accounts\'')).toEqual([{ kind: 'untranslated', reason: `NExtractData: ${PAGES}` }]);
  });

  it('an empty next-page property is not paging', () => {
    const r = run(changed('</uix:NExtractData.Target>', '</uix:NExtractData.Target><uix:NExtractData.NextLink><InArgument x:TypeArguments="x:String" /></uix:NExtractData.NextLink>'));
    expect(tableSteps(r)).toHaveLength(2);
  });

  it('a target that is not a table, grid or list, and no target at all, are refused', () => {
    const button = run(changed('role=\'data grid\'', 'role=\'button\''));
    expect(about(button, 'Extract Table Data \'Accounts\'')).toEqual([{ kind: 'untranslated', reason: `NExtractData: ${NOT_ONE}` }]);
    expect(tableSteps(button)).toHaveLength(1);
    const start = MAIN.indexOf('<uix:NExtractData.Target>');
    const end = MAIN.indexOf('</uix:NExtractData.Target>') + '</uix:NExtractData.Target>'.length;
    expect(start).toBeGreaterThan(0);
    const missing = run(MAIN.slice(0, start) + MAIN.slice(end));
    expect(about(missing, 'Extract Table Data \'Accounts\'')).toEqual([{ kind: 'untranslated', reason: 'NExtractData: the activity has no target the import can read' }]);
    expect(tableSteps(missing)).toHaveLength(1);
  });

  it('a table picked by position (idx) is refused: without it the step could read another table', () => {
    const r = run(changed('role=\'data grid\'', 'role=\'data grid\' idx=\'2\''));
    expect(about(r, 'Extract Table Data \'Accounts\'')).toEqual([{
      kind: 'untranslated',
      reason: 'NExtractData: its target may not be one table: the element is picked by position (idx=\'2\'), which is not imported: the step matches without it, so it could read another table and it was not imported: add a readTable step on the table by hand',
    }]);
    expect(tableSteps(r)).toHaveLength(1);
  });

  it('in a browser, Extract Table Data stays untranslated: no readTable, no extractTable', () => {
    const r = importSource('uipath', `<Activity x:Class="Main" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:sap2010="http://schemas.microsoft.com/netfx/2010/xaml/activities/presentation" xmlns:uix="http://schemas.uipath.com/workflow/activities/uix" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
<Sequence DisplayName="Main"><uix:NApplicationCard DisplayName="Use Browser Chrome: Ledger"><uix:NApplicationCard.Body><ActivityAction x:TypeArguments="x:Object"><Sequence DisplayName="Do">
<uix:NClick DisplayName="Click 'Open'"><uix:NClick.Target><uix:TargetAnchorable FullSelectorArgument="&lt;webctrl tag='BUTTON' aaname='Open' /&gt;" /></uix:NClick.Target></uix:NClick>
<uix:NExtractData DisplayName="Extract Table Data 'Invoices'" ExtractedData="[dtInvoices]"><uix:NExtractData.Target><uix:TargetAnchorable FullSelectorArgument="&lt;webctrl tag='TABLE' id='invoices' /&gt;" /></uix:NExtractData.Target></uix:NExtractData>
</Sequence></ActivityAction></uix:NApplicationCard.Body><uix:NApplicationCard.TargetApp><uix:TargetApp BrowserType="Chrome" Url="https://ledger.example.com/" /></uix:NApplicationCard.TargetApp></uix:NApplicationCard></Sequence></Activity>`, OPTS);
    expect(r.report.items.filter((i) => i.what === 'Extract Table Data \'Invoices\'').map((i) => i.kind)).toEqual(['untranslated']);
    expect(JSON.stringify(r.drafts ?? [])).not.toMatch(/readTable|extractTable/);
    expect(r.desktopDrafts ?? []).toEqual([]);
  });
});
