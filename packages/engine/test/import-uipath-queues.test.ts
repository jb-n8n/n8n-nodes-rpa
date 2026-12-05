// UiPath's queue activities: each one whose meaning RPA Control's work queues share becomes the RPA node's work queue
// operation (a flow node of kind queue, which the node draws), and each other one is refused by name with one sentence.
// Activity and property names as Studio saves them: Get Transaction Item is GetQueueItem, and Add Queue Item and Get
// Transaction Item name the queue QueueType.
import { describe, expect, it } from 'vitest';
import { importSource } from '../src/import/index.js';
import type { FlowNode, ImportItem, ImportOptions, ImportResult } from '../src/import/types.js';

const xaml = (body: string) => `<Activity x:Class="Main" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:sap2010="http://schemas.microsoft.com/netfx/2010/xaml/activities/presentation" xmlns:scg="clr-namespace:System.Collections.Generic;assembly=mscorlib" xmlns:ui="http://schemas.uipath.com/workflow/activities" xmlns:uix="http://schemas.uipath.com/workflow/activities/uix" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
<Sequence DisplayName="Main sequence">${body}</Sequence></Activity>`;
/** One browser click first, so the import has steps and the queue activities are the flow around them. */
const CARD = `<uix:NApplicationCard DisplayName="Use Browser Chrome: Ledger"><uix:NApplicationCard.Body><ActivityAction x:TypeArguments="x:Object"><Sequence DisplayName="Do"><uix:NClick DisplayName="Click 'Open'"><uix:NClick.Target><uix:TargetAnchorable FullSelectorArgument="&lt;webctrl tag='BUTTON' aaname='Open' /&gt;" /></uix:NClick.Target></uix:NClick></Sequence></ActivityAction></uix:NApplicationCard.Body><uix:NApplicationCard.TargetApp><uix:TargetApp BrowserType="Chrome" Url="https://ledger.example.com/" /></uix:NApplicationCard.TargetApp></uix:NApplicationCard>`;
const id = (n: string) => `sap2010:WorkflowViewState.IdRef="${n}"`;
const OPTS: ImportOptions = { name: 'queues', hasSiteLogin: false };
const run = (body: string): ImportResult => importSource('uipath', xaml(CARD + body), OPTS);
/** The flow's queue and untranslated nodes, in order. */
const queueFlow = (r: ImportResult): FlowNode[] => (r.flow?.nodes ?? []).filter((n) => n.kind === 'queue' || n.kind === 'untranslated');
/** The report items of the activities under test (their ids are one letter and a digit). */
const items = (r: ImportResult): ImportItem[] => r.report.items.filter((i) => /: [A-Z]\d$/.test(i.at));
const DUE = 'its due date was not imported: a work queue item has none, and the queue hands out the highest priority first, then the oldest';

describe('UiPath queue activities become the RPA node\'s work queue operations', () => {
  it('Add Queue Item: the queue, its reference, priority and time to defer to; the item information as the payload, never a secret-like value; the due date dropped and reported', () => {
    const r = run(`<ui:AddQueueItem DisplayName="Add Queue Item" QueueType="Invoices" Reference="INV-1" Priority="High" DeferDate="2026-12-24T09:00:00" DueDate="[Now.AddDays(2)]" ${id('A1')}>
      <ui:AddQueueItem.ItemInformation><scg:Dictionary x:TypeArguments="x:String, Argument">
        <InArgument x:TypeArguments="x:String" x:Key="Amount">120.50</InArgument>
        <InArgument x:TypeArguments="x:String" x:Key="Vendor">[row("Vendor").ToString]</InArgument>
        <InArgument x:TypeArguments="x:String" x:Key="ApiPassword">hunter2-typed</InArgument>
      </scg:Dictionary></ui:AddQueueItem.ItemInformation>
    </ui:AddQueueItem>`);
    expect(queueFlow(r)).toEqual([{
      kind: 'queue', operation: 'add', activity: 'AddQueueItem', displayName: 'Add Queue Item', queue: 'Invoices', reference: 'INV-1', priority: 100, deferUntil: '2026-12-24T09:00:00',
      payload: [{ name: 'Amount', literal: '120.50' }, { name: 'Vendor', expr: 'row("Vendor").ToString' }, { name: 'ApiPassword' }],
    }]);
    expect(JSON.stringify(r)).not.toContain('hunter2-typed');
    expect(items(r)).toEqual<ImportItem[]>([
      { at: 'Main.xaml: A1', kind: 'dropped', what: 'Add Queue Item', reason: `AddQueueItem: ${DUE}` },
      { at: 'Main.xaml: A1', kind: 'converted', what: 'Add Queue Item', reason: 'AddQueueItem: it became Add Queue Items on the work queue Invoices: a reference the queue holds already is skipped, never added twice' },
    ]);
  });

  it('Add Queue Item with expressions, and Bulk Add Queue Items: what UiPath computed goes in the node\'s note, nothing is evaluated', () => {
    const r = run([
      `<ui:AddQueueItem DisplayName="Add one" QueueType="[in_Config(&quot;Queue&quot;).ToString]" Reference="[row(&quot;No&quot;).ToString]" Priority="[prio]" DeferDate="[Now.AddHours(1)]" ${id('A2')} />`,
      `<ui:AddQueueItem DisplayName="Add normal" QueueType="Invoices" Priority="Normal" ${id('A3')} />`,
      `<ui:BulkAddQueueItems DisplayName="Bulk Add Queue Items" QueueName="Invoices" QueueItemsDataTable="[dtInvoices]" CommitType="AllOrNothing" ${id('A4')} />`,
    ].join(''));
    expect(queueFlow(r)).toEqual([
      {
        kind: 'queue', operation: 'add', activity: 'AddQueueItem', displayName: 'Add one',
        note: 'UiPath named the queue with the expression in_Config("Queue").ToString: type the queue\'s name in Queue. UiPath\'s reference was the expression row("No").ToString: map Reference to each item\'s own key. UiPath\'s priority was prio: set Options → Priority (High 100, Normal 50, Low 0). UiPath deferred the item to the expression Now.AddHours(1): set Options → Defer Until',
      },
      { kind: 'queue', operation: 'add', activity: 'AddQueueItem', displayName: 'Add normal', queue: 'Invoices', priority: 50 },
      {
        kind: 'queue', operation: 'add', activity: 'BulkAddQueueItems', displayName: 'Bulk Add Queue Items', queue: 'Invoices',
        note: 'UiPath added one item per row of dtInvoices: give this node one input item per row, and set Reference and Payload from the row. UiPath added all rows or none: the queue service adds up to 100 items per request, each request all or nothing',
      },
    ]);
    expect(items(r).map((i) => [i.kind, i.reason])).toEqual([
      ['converted', 'AddQueueItem: it became Add Queue Items on the work queue named in the node: with Reference set, an item the queue holds already is skipped, never added twice'],
      ['converted', 'AddQueueItem: it became Add Queue Items on the work queue Invoices: with Reference set, an item the queue holds already is skipped, never added twice'],
      ['converted', 'BulkAddQueueItems: it became Add Queue Items on the work queue Invoices: with Reference set, an item the queue holds already is skipped, never added twice'],
    ]);
  });

  it('Get Transaction Item (saved as GetQueueItem) claims the next item', () => {
    const r = run(`<ui:GetQueueItem DisplayName="Get Transaction Item" QueueType="Invoices" TransactionItem="[TransactionItem]" ${id('G1')} /><ui:GetTransactionItem DisplayName="Get next" QueueName="Invoices" ${id('G2')} />`);
    expect(queueFlow(r)).toEqual([
      { kind: 'queue', operation: 'getNext', activity: 'GetQueueItem', displayName: 'Get Transaction Item', queue: 'Invoices' },
      { kind: 'queue', operation: 'getNext', activity: 'GetTransactionItem', displayName: 'Get next', queue: 'Invoices' },
    ]);
    expect(items(r)[0]).toEqual({
      at: 'Main.xaml: G1', kind: 'converted', what: 'Get Transaction Item',
      reason: 'GetQueueItem: it became Get Next Queue Item on the work queue Invoices, which claims one item with its lock token; in n8n the RPA Queue Trigger usually starts one execution per item instead',
    });
  });

  it('Set Transaction Status: Successful is Done, a business exception a Business Failure, an application exception a System Failure; a status or kind it cannot read goes to review', () => {
    const set = (n: string, attrs: string) => `<ui:SetTransactionStatus DisplayName="Set ${n}" TransactionItem="[TransactionItem]" ${attrs} ${id(n)} />`;
    const r = run([
      set('S1', 'Status="Successful"'),
      set('S2', 'Status="Failed" ErrorType="Business" Reason="Amount over the limit"'),
      set('S3', 'Status="Failed" ErrorType="Application" Reason="[exception.Message]"'),
      // UiPath's kind when none is set is an application exception.
      set('S4', 'Status="Failed"'),
      set('S5', 'Status="[txStatus]" ErrorType="Business"'),
      set('S6', 'Status="Failed" ErrorType="[errorKind]" Reason="Refused"'),
    ].join(''));
    const REVIEW = ': it is a System Failure with A Write May Have Gone Out on, so the item goes to review, never runs twice. Set the outcome, or split it with an If into Done, Business Failure and System Failure';
    expect(queueFlow(r)).toEqual([
      { kind: 'queue', operation: 'complete', activity: 'SetTransactionStatus', displayName: 'Set S1', outcome: 'done' },
      { kind: 'queue', operation: 'complete', activity: 'SetTransactionStatus', displayName: 'Set S2', outcome: 'business', errorText: 'Amount over the limit' },
      { kind: 'queue', operation: 'complete', activity: 'SetTransactionStatus', displayName: 'Set S3', outcome: 'system', note: 'UiPath\'s reason was the expression exception.Message: set Error Text' },
      { kind: 'queue', operation: 'complete', activity: 'SetTransactionStatus', displayName: 'Set S4', outcome: 'system' },
      { kind: 'queue', operation: 'complete', activity: 'SetTransactionStatus', displayName: 'Set S5', outcome: 'system', submitted: true, note: `UiPath set the status with txStatus${REVIEW}` },
      { kind: 'queue', operation: 'complete', activity: 'SetTransactionStatus', displayName: 'Set S6', outcome: 'system', submitted: true, errorText: 'Refused', note: `UiPath set the kind of failure with errorKind${REVIEW}` },
    ]);
    expect(items(r).map((i) => i.reason)).toEqual([
      'SetTransactionStatus: it became Complete Queue Item as Done',
      'SetTransactionStatus: it became Complete Queue Item as a Business Failure, final',
      'SetTransactionStatus: it became Complete Queue Item as a System Failure',
      'SetTransactionStatus: it became Complete Queue Item as a System Failure',
      'SetTransactionStatus: it became Complete Queue Item as a System Failure that goes to review, because the outcome could not be read',
      'SetTransactionStatus: it became Complete Queue Item as a System Failure that goes to review, because the outcome could not be read',
    ]);
    expect(items(r).every((i) => i.kind === 'converted')).toBe(true);
  });

  it('Postpone Transaction Item defers the claimed item; its due date is dropped and reported', () => {
    const r = run(`<ui:PostponeTransactionItem DisplayName="Postpone" DeferDate="2026-12-24T09:00:00" DueDate="2026-12-31T00:00:00" TransactionItem="[TransactionItem]" ${id('P1')} /><ui:PostponeTransactionItem DisplayName="Postpone later" DeferDate="[Now.AddHours(1)]" ${id('P2')} />`);
    expect(queueFlow(r)).toEqual([
      { kind: 'queue', operation: 'defer', activity: 'PostponeTransactionItem', displayName: 'Postpone', deferUntil: '2026-12-24T09:00:00' },
      { kind: 'queue', operation: 'defer', activity: 'PostponeTransactionItem', displayName: 'Postpone later', note: 'UiPath deferred the item to the expression Now.AddHours(1): set Defer Until' },
    ]);
    const DEFER = 'PostponeTransactionItem: it became Defer Queue Item, which gives the claimed item back until Defer Until without counting the attempt: do not complete the item after it';
    expect(items(r)).toEqual<ImportItem[]>([
      { at: 'Main.xaml: P1', kind: 'dropped', what: 'Postpone', reason: `PostponeTransactionItem: ${DUE}` },
      { at: 'Main.xaml: P1', kind: 'converted', what: 'Postpone', reason: DEFER },
      { at: 'Main.xaml: P2', kind: 'converted', what: 'Postpone later', reason: DEFER },
    ]);
  });

  it('an activity without the property that decides the node, or with a value UiPath does not offer, is not imported; every other property is reported, and an unknown one beside no ErrorType sends the item to review', () => {
    const r = run([
      `<ui:AddQueueItem DisplayName="No queue" Reference="INV-9" ${id('M1')} />`,
      `<ui:GetQueueItem DisplayName="Get by reference" QueueType="Invoices" Reference="INV-1" FolderPath="Finance" TransactionItem="[tx]" ${id('M2')} />`,
      `<ui:SetTransactionStatus DisplayName="No status" TransactionItem="[tx]" ${id('M3')} />`,
      `<ui:SetTransactionStatus DisplayName="Retried" Status="Retried" ${id('M4')} />`,
      `<ui:SetTransactionStatus DisplayName="Odd kind" Status="Failed" ErrorType="Fatal" ${id('M5')} />`,
      `<ui:SetTransactionStatus DisplayName="Unknown kind" Status="Failed" FailureKind="Business" Reason="Refused" ${id('M6')} />`,
      `<ui:PostponeTransactionItem DisplayName="No time" DueDate="2026-12-31T00:00:00" ${id('M7')} />`,
      `<ui:SetTransactionStatus DisplayName="With output" Status="Failed" Output="[dict]" ${id('M8')} />`,
    ].join(''));
    const NOT = (why: string, op: string) => `${why}, so it was not imported rather than guessed: add the RPA node's ${op} by hand`;
    const notes: Record<string, [string, string]> = {
      'No queue': ['AddQueueItem', NOT('it names no queue in QueueType or QueueName, the properties this import reads for it', 'Add Queue Items')],
      'No status': ['SetTransactionStatus', NOT('it has no Status, the property this import reads for the outcome', 'Complete Queue Item')],
      Retried: ['SetTransactionStatus', NOT('its Status "Retried" is neither Successful nor Failed', 'Complete Queue Item')],
      'Odd kind': ['SetTransactionStatus', NOT('its ErrorType "Fatal" is neither Business nor Application', 'Complete Queue Item')],
      'No time': ['PostponeTransactionItem', NOT('it has no DeferDate, the property this import reads for the time to defer the item to', 'Defer Queue Item')],
    };
    const untranslated = (displayName: string): FlowNode => ({ kind: 'untranslated', activity: notes[displayName][0], displayName, note: notes[displayName][1] });
    const REVIEW = ': it is a System Failure with A Write May Have Gone Out on, so the item goes to review, never runs twice. Set the outcome, or split it with an If into Done, Business Failure and System Failure';
    expect(queueFlow(r)).toEqual([
      untranslated('No queue'),
      { kind: 'queue', operation: 'getNext', activity: 'GetQueueItem', displayName: 'Get by reference', queue: 'Invoices' },
      untranslated('No status'),
      untranslated('Retried'),
      untranslated('Odd kind'),
      { kind: 'queue', operation: 'complete', activity: 'SetTransactionStatus', displayName: 'Unknown kind', outcome: 'system', submitted: true, errorText: 'Refused', note: `UiPath set no ErrorType beside FailureKind, which this import does not know${REVIEW}` },
      untranslated('No time'),
      { kind: 'queue', operation: 'complete', activity: 'SetTransactionStatus', displayName: 'With output', outcome: 'system' },
    ]);
    const NO_SETTING = 'the RPA node has no setting for';
    const CHECK = 'so check the node does what the activity did';
    const refusedItem = (at: string, what: string): ImportItem => ({ at: `Main.xaml: ${at}`, kind: 'untranslated', what, reason: `${notes[what][0]}: ${notes[what][1]}` });
    expect(items(r)).toEqual<ImportItem[]>([
      refusedItem('M1', 'No queue'),
      { at: 'Main.xaml: M2', kind: 'dropped', what: 'Get by reference', reason: `GetQueueItem: its Reference, FolderPath were not imported: ${NO_SETTING} them, ${CHECK}` },
      { at: 'Main.xaml: M2', kind: 'converted', what: 'Get by reference', reason: 'GetQueueItem: it became Get Next Queue Item on the work queue Invoices, which claims one item with its lock token; in n8n the RPA Queue Trigger usually starts one execution per item instead' },
      refusedItem('M3', 'No status'),
      refusedItem('M4', 'Retried'),
      refusedItem('M5', 'Odd kind'),
      { at: 'Main.xaml: M6', kind: 'dropped', what: 'Unknown kind', reason: `SetTransactionStatus: its FailureKind was not imported (FailureKind: not a property this import knows): ${NO_SETTING} it, ${CHECK}` },
      { at: 'Main.xaml: M6', kind: 'converted', what: 'Unknown kind', reason: 'SetTransactionStatus: it became Complete Queue Item as a System Failure that goes to review, because the outcome could not be read' },
      refusedItem('M7', 'No time'),
      { at: 'Main.xaml: M8', kind: 'dropped', what: 'With output', reason: `SetTransactionStatus: its Output was not imported: ${NO_SETTING} it, ${CHECK}` },
      { at: 'Main.xaml: M8', kind: 'converted', what: 'With output', reason: 'SetTransactionStatus: it became Complete Queue Item as a System Failure' },
    ]);
  });

  it('Set Transaction Progress is dropped; Add Transaction Item, Get Queue Items, Delete Queue Items and Wait Queue Item are refused by name, one sentence each', () => {
    const r = run([
      `<ui:SetTransactionProgress DisplayName="Progress" Status="Step 2" TransactionItem="[TransactionItem]" ${id('T1')} />`,
      `<ui:AddTransactionItem DisplayName="Add and start" QueueType="Invoices" ${id('R1')} />`,
      `<ui:GetQueueItems DisplayName="List items" QueueType="Invoices" ${id('R2')} />`,
      `<ui:DeleteQueueItems DisplayName="Delete items" ${id('R3')} />`,
      `<ui:WaitQueueItem DisplayName="Wait for an item" QueueType="Invoices" ${id('R4')} />`,
    ].join(''));
    const refused: [string, string, string][] = [
      ['AddTransactionItem', 'Add and start', 'it adds an item and starts working it in one call, which the work queues have no call for: add the item with Add Queue Items, then claim it with the RPA Queue Trigger or Get Next Queue Item'],
      ['GetQueueItems', 'List items', 'it lists a queue\'s items for a report, which the RPA node does not do: see the items in the queue service'],
      ['DeleteQueueItems', 'Delete items', 'it deletes queue items, which only an admin of the queue service does, never a workflow'],
      ['WaitQueueItem', 'Wait for an item', 'it waits for the next item: start the workflow with the RPA Queue Trigger instead, which starts one execution per item'],
    ];
    expect(queueFlow(r)).toEqual(refused.map(([activity, displayName, note]) => ({ kind: 'untranslated', activity, displayName, note })));
    expect(items(r)).toEqual<ImportItem[]>([
      { at: 'Main.xaml: T1', kind: 'dropped', what: 'Progress', reason: 'A work queue keeps no progress text for an item: its state and attempts show in the queue service', notNeeded: true },
      ...refused.map(([activity, what, note], i): ImportItem => ({ at: `Main.xaml: R${i + 1}`, kind: 'untranslated', what, reason: `${activity}: ${note}` })),
    ]);
  });
});
