import { describe, expect, it } from 'vitest';
import { TOTP_SECRET_NOT_BASE32, TOTP_SECRET_TOO_SHORT } from '../src/messages.js';
import { resolveGoto, validateScript } from '../src/policy/validate.js';
import { createMasker } from '../src/secrets/mask.js';
import { renderVars } from '../src/secrets/render.js';
import { replaceTemplates, templateSpans } from '../src/secrets/template-spans.js';
import { totp, totpSecretProblem } from '../src/secrets/totp.js';
import type { Script, Step } from '../src/types.js';
import { baselineScript, policyFor, SECRETS } from './helpers.js';
import { everyString, generatedStrings, SPACES } from './strings.js';
import { bound } from './timing.js';

/** The template pattern the renderer and the policy check matched, as a regular expression (fine on short strings). */
const TEMPLATE = /\{\{\s*([^}]*?)\s*\}\}/g;
/** The pattern resolveGoto tested and replaced templates with. */
const GOTO_TEMPLATE = /\{\{[^}]*\}\}/;
const GOTO_TEMPLATES = /\{\{[^}]*\}\}/g;

/** How long `run` takes, in milliseconds. */
function took(run: () => void): number {
  const t0 = performance.now();
  run();
  return performance.now() - t0;
}

/** Throws unless the scanner finds in `s` exactly what each of the patterns finds. */
function expectSameAsPatterns(s: string) {
  const at = JSON.stringify(s);
  const expected = [...s.matchAll(TEMPLATE)].map((m) => ({ start: m.index, end: m.index + m[0].length, expr: m[1] }));
  expect(templateSpans(s), at).toEqual(expected);
  expect(replaceTemplates(s, (e) => `<${e}>`), at).toBe(s.replace(TEMPLATE, (_m, e: string) => `<${e}>`));
  expect(templateSpans(s).length > 0, at).toBe(GOTO_TEMPLATE.test(s));
  expect(replaceTemplates(s, () => 'x'), at).toBe(s.replace(GOTO_TEMPLATES, 'x'));
}

describe('templateSpans finds the {{...}} templates the template patterns find', () => {
  it('gives the same places, trimmed expressions and replacements as the patterns on every string of up to 8 of { } space a', () => {
    const all = everyString(['{', '}', ' ', 'a'], 8);
    expect(all).toHaveLength(87_381);
    for (const s of all) expectSameAsPatterns(s);
  });

  it('gives the same on edge cases and on 5,000 generated strings with all 25 whitespace code points, most holding templates', () => {
    const edge = ['{{}}', '{{}}}', '{{{x}}', '{{a}b}}', '{{a}{{b}}', '{{ var.x }}{{secret.y}}', '{{\u00a0var.x\t}}', '{{\ufeffvar.x\u2028}}', 'a{{b', 'a}}b', '{{ {{ x }}', '{{x}}}}{{y}}'];
    const generated = generatedStrings(['var.x', 'secret.p', '', 'a', 'a{{b', 'v{'], 5000);
    const found = generated.map((s) => [...s.matchAll(TEMPLATE)].length);
    // What the generated strings cover, so that the comparison compares something (counted by the old pattern).
    expect(new Set(generated).size).toBeGreaterThan(4900);
    expect(found.filter((n) => n === 1).length).toBeGreaterThan(1800);
    expect(found.filter((n) => n >= 2).length).toBeGreaterThan(2000);
    expect(generated.filter((s, i) => found[i] < s.split('{{').length - 1).length).toBeGreaterThan(3000);
    expect(generated.filter((s) => /[^\S \t\n]/.test(s)).length).toBeGreaterThan(4000);
    // The generator's whitespace is every code point \s matches, and only those.
    const all = Array.from({ length: 0x10000 }, (_v, c) => String.fromCharCode(c)).filter((c) => /\s/.test(c));
    expect(SPACES).toEqual(all);
    for (const s of [...edge, ...generated]) expectSameAsPatterns(s);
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

  it('resolves a goto of 120,000 braces at once', () => {
    const goto = `/${'{{'.repeat(60_000)}`;
    expect(took(() => resolveGoto(goto, 'http://127.0.0.1:9999/'))).toBeLessThan(bound(250));
    expect(resolveGoto('/{{var.x}}', 'http://127.0.0.1:9999/')).toBeNull();
    expect(resolveGoto('/r?q={{var.x}}', 'http://127.0.0.1:9999/')?.href).toBe('http://127.0.0.1:9999/r?q=x');
  });

  it('refuses a TOTP Secret of 200,000 "=" and a letter at once', () => {
    const secret = `${'='.repeat(200_000)}A`;
    let problem: string | undefined;
    expect(took(() => { problem = totpSecretProblem(secret); })).toBeLessThan(bound(250));
    expect(problem).toBe(TOTP_SECRET_NOT_BASE32);
    expect(took(() => expect(() => totp(secret)).toThrow())).toBeLessThan(bound(250));
  });
});

describe('a TOTP Secret loses only the "=" padding at its very end', () => {
  it('checks the key without its trailing padding, after taking out whitespace', () => {
    expect(totpSecretProblem('')).toBe(TOTP_SECRET_TOO_SHORT);
    expect(totpSecretProblem('=')).toBe(TOTP_SECRET_TOO_SHORT);
    expect(totpSecretProblem('A=')).toBe(TOTP_SECRET_NOT_BASE32);
    expect(totpSecretProblem('A=B')).toBe(TOTP_SECRET_NOT_BASE32);
    expect(totpSecretProblem('ABC= ')).toBe(TOTP_SECRET_NOT_BASE32);
    expect(totpSecretProblem('GEZDGNBVGY3TQOJQGEZDGNBVGY======')).toBeUndefined();
  });

  it('makes codes from the key without its trailing padding, taken off before whitespace', () => {
    const at = 59_000;
    expect(totp('=', at)).toBe(totp('', at));
    expect(totp('A=', at)).toBe(totp('A', at));
    expect(() => totp('A=B', at)).toThrow('invalid base32 character in TOTP secret');
    // The padding comes off before the whitespace, so "=" before a trailing space is not padding here.
    expect(() => totp('ABC= ', at)).toThrow('invalid base32 character in TOTP secret');
    expect(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY======', at)).toBe(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY', at));
  });
});
