// The AI repair's generalisation of the run's values: only a whole word in the value's own case is this run's, a flag
// (an optional group's true/false) names nothing, and a value the approved steps' own strings name stays.
import { describe, expect, it } from 'vitest';
import { generalLocator, generalPath, generaliseSteps, runValuesOf } from '../src/compile/run-values.js';
import type { Locator, Script, Step } from '../src/types.js';

const loc = (g: ReturnType<typeof generalLocator>) => {
  if (!('locator' in g)) throw new Error(`refused: ${g.named}`);
  return g.locator;
};

describe('a variable value matches whole words only, in its own case', () => {
  const rv = runValuesOf({ vars: { currency: 'EUR', account: 'Northfield Trading' }, urls: [] });

  it('"EUR" in "Europe" stays "Europe"', () => {
    expect(loc(generalLocator({ role: 'link', name: 'Europe' }, rv))).toEqual({ role: 'link', name: 'Europe' });
    expect(loc(generalLocator({ text: 'Prices in euro' }, rv))).toEqual({ text: 'Prices in euro' });
    expect(loc(generalLocator({ label: 'Europe region' }, rv))).toEqual({ label: 'Europe region' });
  });

  it('a real per-login value is still generalised', () => {
    expect(loc(generalLocator({ role: 'link', name: 'Login as Northfield Trading' }, rv))).toEqual({ role: 'link', name: 'Login as {{var.account}}' });
    expect(loc(generalLocator({ role: 'option', name: 'EUR (€)' }, rv))).toEqual({ role: 'option', name: '{{var.currency}} (€)' });
    // In a label (not rendered from a variable) the value drops the candidate.
    expect(generalLocator({ label: 'Account Northfield Trading' }, rv)).toEqual({ named: 'Northfield Trading' });
  });

  it("a step's intent keeps other words that contain the value", () => {
    const steps: Step[] = [{ intent: 'Open Europe for EUR', click: { role: 'link', name: 'Europe' } }];
    expect(generaliseSteps(steps, 0, [], rv)).toEqual([]);
    expect(steps[0]).toEqual({ intent: 'Open Europe for {{var.currency}}', click: { role: 'link', name: 'Europe' } });
  });

  it('an address segment that only contains the value inside a word is generic', () => {
    expect(generalPath('/europe/stock', rv)).toBe('/europe/stock');
    expect(generalPath('/prices/eur/stock', rv)).toBe('/stock');
  });
});

describe('flags and optional groups are not values of the login', () => {
  it('"true" inside a CSS locator stays', () => {
    const rv = runValuesOf({ vars: { includeArchive: 'true', other: 'false' }, urls: [] });
    expect(rv.values).toEqual([]);
    const css: Locator = { css: '[role="tab"][aria-selected="true"]' };
    expect(loc(generalLocator(css, rv))).toEqual(css);
  });

  it("a variable driving an approved step's optional group is skipped, whatever its value", () => {
    const approved = { version: 1, steps: [{ intent: 'Tick archive', runIf: 'archive', click: { css: '#archive' } }] } as unknown as Script;
    const rv = runValuesOf({ vars: { archive: 'yes', account: 'Northfield Trading' }, urls: [], approved });
    expect(rv.values.map((v) => v.varName)).toEqual(['account']);
  });
});

describe("the approved steps' own strings exempt a value, not the document's text", () => {
  it('a value an approved step names stays; a key or literal of the document does not exempt one', () => {
    const approved = { version: 1, steps: [
      { intent: 'Open the stock', click: { role: 'link', name: 'Stock' }, optional: true },
    ] } as unknown as Script;
    const rv = runValuesOf({ vars: { page: 'Stock', mode: 'optional', account: 'Northfield Trading' }, urls: [], approved });
    // "Stock" is in an approved name: approved by a person. "optional" is only a key of the document: still a value.
    expect(rv.values.map((v) => v.value).sort()).toEqual(['Northfield Trading', 'optional']);
  });
});

describe('a value in capitals', () => {
  it('drops the candidate (a styled heading names this login) but is never templated', () => {
    const rv = runValuesOf({ vars: { account: 'Northfield Trading', currency: 'EUR' }, urls: [] });
    expect(loc(generalLocator({ role: 'link', name: 'Login as Northfield Trading', fallbacks: [{ text: 'LOGIN AS NORTHFIELD TRADING' }, { text: 'EUROPE' }] }, rv)))
      .toEqual({ role: 'link', name: 'Login as {{var.account}}', fallbacks: [{ text: 'EUROPE' }] });
  });
});
