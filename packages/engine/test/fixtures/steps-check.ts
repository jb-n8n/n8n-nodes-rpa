// The documents `steps check` is tested on, each with the problem it must give: test/steps-check.test.ts checks them in
// the engine, and the step editor page of n8n-nodes-rpa (its test/step-editor.test.ts) must give the same answer.
import type { Problem } from '../../src/steps/check.js';

export const START = 'https://portal.example.com/start';
export const loc = { role: 'button', name: 'Go' };
export const open = { intent: 'Open the portal', goto: START };
export const browser = (...steps: unknown[]) => ({ name: 'bot', steps: [open, ...steps] });
export const uia = (name: string, controlType = 'Edit') => ({ uia: { window: { title: 'App' }, path: [{ controlType, name }] } });
export const desktop = (...steps: unknown[]) => ({ surface: 'desktop', name: 'bot', app: { exe: 'App.exe' }, steps: [{ intent: 'Wait', waitFor: { target: uia('Main', 'Window') } }, ...steps] });

export interface Fixture {
  what: string;
  doc: unknown;
  /** The problem it must give: its step (from 1, or undefined for the whole document), level and a part of its message. */
  step: number | undefined;
  level: Problem['level'];
  says: RegExp;
  /** A rule the schema cannot express (docs/reference/steps.md lists them): the schema accepts what the parser refuses. */
  gap?: true;
}

export const FIXTURES: Fixture[] = [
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
