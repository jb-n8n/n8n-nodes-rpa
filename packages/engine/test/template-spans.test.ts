import { describe, expect, it } from 'vitest';
import { TOTP_SECRET_NOT_BASE32 } from '../src/messages.js';
import { resolveGoto, validateScript } from '../src/policy/validate.js';
import { createMasker } from '../src/secrets/mask.js';
import { renderVars } from '../src/secrets/render.js';
import { replaceTemplates, templateSpans } from '../src/secrets/template-spans.js';
import { totp, totpSecretProblem } from '../src/secrets/totp.js';
import type { Script, Step } from '../src/types.js';
import { baselineScript, policyFor, SECRETS } from './helpers.js';
import { bound } from './timing.js';

/** The template pattern the renderer and the policy check match, as a regular expression (fine on short strings). */
const TEMPLATE = /\{\{\s*([^}]*?)\s*\}\}/g;

/** A small deterministic generator, so the comparison below sees the same strings on every run. */
function strings(count: number, maxLength: number): string[] {
  const alphabet = ['{', '}', '{{', '}}', ' ', '\t', '\n', ' ', '$', 'v', 'var.x', 'secret.p'];
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed;
  };
  return Array.from({ length: count }, () => Array.from({ length: next() % (maxLength + 1) }, () => alphabet[next() % alphabet.length]).join(''));
}

/** How long `run` takes, in milliseconds. */
function took(run: () => void): number {
  const t0 = performance.now();
  run();
  return performance.now() - t0;
}

describe('templateSpans finds the {{...}} templates the template pattern finds', () => {
  it('gives the same places and trimmed expressions as the pattern, on edge cases and on generated strings', () => {
    const edge = ['{{}}', '{{}}}', '{{{x}}', '{{a}b}}', '{{ var.x }}{{secret.y}}', '{{ var.x\t}}', 'a{{b', 'a}}b', '{{ {{ x }}', '{{x}}}}{{y}}'];
    for (const s of [...edge, ...strings(5000, 14)]) {
      const expected = [...s.matchAll(TEMPLATE)].map((m) => ({ start: m.index, end: m.index + m[0].length, expr: m[1] }));
      expect(templateSpans(s), JSON.stringify(s)).toEqual(expected);
      expect(replaceTemplates(s, (e) => `<${e}>`), JSON.stringify(s)).toBe(s.replace(TEMPLATE, (_m, e: string) => `<${e}>`));
    }
  });
});

describe('a long run of spaces, braces or padding is checked in linear time', () => {
  const masker = createMasker(['hunter2-secret']);

  it('renders a value with an unclosed {{ and thousands of spaces at once', () => {
    const value = `{{${' '.repeat(3000)}`;
    let out = '';
    expect(took(() => { out = renderVars(value, {}, masker); })).toBeLessThan(bound(250));
    expect(out).toBe(value);
  });

  it('checks a fill value with an unclosed {{ and thousands of spaces for secret templates at once', () => {
    const fill: Step = { intent: 'Search', fill: { field: { css: '#q' }, value: `{{${' '.repeat(3000)}` } };
    const script: Script = { ...baselineScript('http://127.0.0.1:9999'), steps: [...baselineScript('http://127.0.0.1:9999').steps, fill] };
    const ctx = { policy: policyFor({ url: 'http://127.0.0.1:9999', host: '127.0.0.1:9999' }), secrets: SECRETS, mode: 'load' as const };
    let violations: string[] = [];
    expect(took(() => { violations = validateScript(script, ctx).violations; })).toBeLessThan(bound(250));
    expect(violations.some((v) => /secret template/.test(v))).toBe(false);
  });

  it('resolves a goto made of tens of thousands of braces at once', () => {
    const goto = `/${'{{'.repeat(30_000)}`;
    expect(took(() => resolveGoto(goto, 'http://127.0.0.1:9999/'))).toBeLessThan(bound(250));
    expect(resolveGoto('/{{var.x}}', 'http://127.0.0.1:9999/')).toBeNull();
    expect(resolveGoto('/r?q={{var.x}}', 'http://127.0.0.1:9999/')?.href).toBe('http://127.0.0.1:9999/r?q=x');
  });

  it('refuses a TOTP Secret of a hundred thousand "=" and a letter at once, and still reads padded keys', () => {
    let problem: string | undefined;
    expect(took(() => { problem = totpSecretProblem(`${'='.repeat(100_000)}A`); })).toBeLessThan(bound(250));
    expect(problem).toBe(TOTP_SECRET_NOT_BASE32);
    expect(took(() => expect(() => totp(`${'='.repeat(100_000)}A`)).toThrow())).toBeLessThan(bound(250));
    expect(totpSecretProblem('GEZDGNBVGY3TQOJQGEZDGNBVGY======')).toBeUndefined();
    expect(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY======', 59_000)).toBe(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY', 59_000));
  });
});
