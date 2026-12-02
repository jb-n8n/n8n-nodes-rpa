import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { importSource } from '../src/import/index.js';
import { reservedSpans } from '../src/steps/desktop-vocabulary.js';
import { parseScript } from '../src/steps/parse.js';
import { everyString, generatedStrings, SPACES } from './strings.js';
import { bound } from './timing.js';

/** The reserved-template pattern the step parser and the recording import matched (fine on short strings). */
const RESERVED = /\{\{[\s{]*(\$[^}]*?)\s*\}\}/g;

/** How long `run` takes, in milliseconds. */
function took(run: () => void): number {
  const t0 = performance.now();
  run();
  return performance.now() - t0;
}

function expectSameAsPattern(s: string) {
  const expected = [...s.matchAll(RESERVED)].map((m) => ({ start: m.index, end: m.index + m[0].length, expr: m[1] }));
  expect(reservedSpans(s), JSON.stringify(s)).toEqual(expected);
}

describe('reservedSpans finds the {{$name}} templates the reserved-template pattern finds', () => {
  it('gives the same places and expressions as the pattern on every string of up to 7 of { } space $ a', () => {
    const all = everyString(['{', '}', ' ', '$', 'a'], 7);
    expect(all).toHaveLength(97_656);
    for (const s of all) expectSameAsPattern(s);
  });

  it('gives the same on edge cases and on 5,000 generated strings with all 25 whitespace code points, most holding templates', () => {
    const edge = ['{{$x}}', '{{{ $x }}}', '{{a{{$x}}', '{{ {{\t$x\u00a0}}', '{{$x}y}}{{$z}}', '{{$}}', '{{${{$x}}', '{{\ufeff$exportDir\u2028}}', '$x}}', '{{x}}'];
    const generated = generatedStrings(['$x', '$exportDir', '$', 'a', 'a{{$x', '$x{'], 5000);
    const found = generated.map((s) => [...s.matchAll(RESERVED)].length);
    // What the generated strings cover, so that the comparison compares something (counted by the old pattern).
    expect(new Set(generated).size).toBeGreaterThan(4900);
    expect(found.filter((n) => n === 1).length).toBeGreaterThan(2000);
    expect(found.filter((n) => n >= 2).length).toBeGreaterThan(1600);
    expect(generated.filter((s, i) => found[i] < s.split('{{').length - 1).length).toBeGreaterThan(3500);
    expect(generated.filter((s) => /[^\S \t\n]/.test(s)).length).toBeGreaterThan(4000);
    // The generator's whitespace is every code point \s matches, and only those.
    const all = Array.from({ length: 0x10000 }, (_v, c) => String.fromCharCode(c)).filter((c) => /\s/.test(c));
    expect(SPACES).toEqual(all);
    for (const s of [...edge, ...generated]) expectSameAsPattern(s);
  });
});

describe('a long run of braces, or of spaces after {{$, is checked for reserved templates in linear time', () => {
  const START = 'https://portal.example.com/start';
  /** The parse's answer: its issues, or none. */
  const parseIssues = (doc: unknown): string => {
    try {
      parseScript(doc);
      return '';
    } catch (err) {
      return (err as Error).message;
    }
  };

  it('parses a goto of 150,000 braces at once', () => {
    const doc = { startUrl: START, steps: [{ intent: 'Open', goto: `/${'{'.repeat(150_000)}` }] };
    let issues = '';
    expect(took(() => { issues = parseIssues(doc); })).toBeLessThan(bound(250));
    expect(issues).not.toMatch(/names that start with \$ are reserved/);
  });

  it('parses a fill value of {{$ and 100,000 spaces at once', () => {
    const doc = { startUrl: START, steps: [{ intent: 'Type', fill: { field: { css: '#q' }, value: `{{$${' '.repeat(100_000)}` } }] };
    let issues = '';
    expect(took(() => { issues = parseIssues(doc); })).toBeLessThan(bound(250));
    expect(issues).not.toMatch(/names that start with \$ are reserved/);
    expect(parseIssues({ startUrl: START, steps: [{ intent: 'Type', fill: { field: { css: '#q' }, value: `{{{${' '.repeat(1000)}$env }}}` } }] }))
      .toMatch(/steps\[0\]\.fill\.value uses \{\{\$env\}\}: names that start with \$ are reserved/);
  });

  it('imports a recording whose typed value is 150,000 braces, or {{$ and 100,000 spaces, at once', () => {
    const fixture = fileURLToPath(new URL('./fixtures/import/recording-erp/erp.rpa-recording.json', import.meta.url));
    for (const value of ['{'.repeat(150_000), `{{$${' '.repeat(100_000)}`]) {
      const rec = JSON.parse(readFileSync(fixture, 'utf8')) as { events: { value?: string }[] };
      rec.events[1].value = value;
      const text = JSON.stringify(rec);
      let errors: string[] = [];
      expect(took(() => { errors = importSource('recording', text, { name: 'erp', hasSiteLogin: false }).report.items.filter((i) => i.kind === 'error').map((i) => i.reason); }))
        .toBeLessThan(bound(250));
      expect(errors.join('\n')).not.toMatch(/holds a \{\{\$\.\.\.\}\} template/);
    }
  });
});
