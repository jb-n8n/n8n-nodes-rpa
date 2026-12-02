// The blocks every workflow pattern shares (template-src/patterns/shared.js): each pattern holds them as
// scripts/build-patterns.mjs writes them, with the run log's expressions of nodes/Playwright/import/workflow.ts, so a
// change to either reaches every pattern only through the build, never by hand.
import { describe, expect, it } from 'vitest';
import { LOG_FAILED_ROW, LOG_RUN_ROW, STOP_MESSAGE } from '../nodes/Playwright/import/workflow.js';
import { readPatterns, readShared, RUN_LOG_EXPRESSIONS, withShared } from '../scripts/build-patterns.mjs';

const FIX = 'edit template-src/patterns/shared.js (the run log\'s expressions: nodes/Playwright/import/workflow.ts), never a pattern, then run `pnpm --filter n8n-nodes-rpa templates`';
const EXPRESSIONS = { LOG_RUN_ROW, LOG_FAILED_ROW, STOP_MESSAGE };
const blocks = readShared(EXPRESSIONS);
const patterns = readPatterns();

/** The three expressions a shared block defines, as its code makes them (expr() adds the =). */
const definedBy = (block: string): string[] =>
  new Function('expr', `${block}\nreturn [LOG_RUN_ROW, LOG_FAILED_ROW, STOP_MESSAGE];`)((s: string) => `=${s}`) as string[];

describe('the patterns\' shared blocks', () => {
  it('are the triggers and tables, and the run log, with the run log\'s expressions of import/workflow.ts', () => {
    expect([...blocks.keys()]).toEqual(['triggers, tables and active steps', 'run log']);
    expect(RUN_LOG_EXPRESSIONS).toEqual(Object.keys(EXPRESSIONS));
    const runLog = blocks.get('run log')!;
    for (const [name, value] of Object.entries(EXPRESSIONS)) expect(runLog).toContain(`const ${name} = expr(\`${value.slice(1)}\`);`);
    expect([...blocks.values()].join('\n')).not.toMatch(/\$\{(?:LOG_RUN_ROW|LOG_FAILED_ROW|STOP_MESSAGE)\}/);
  });

  it.each(patterns.map((p) => [p.name, p.code] as const))('%s holds every shared block as shared.js has it', (name, code) => {
    expect(withShared(code, blocks), `template-src/patterns/${name}/workflow.js differs from shared.js: ${FIX}`).toBe(code);
    for (const block of blocks.values()) expect(code).toContain(block);
  });

  it('a block a pattern changed by hand is written over; an unknown or unclosed block is an error', () => {
    const { code } = patterns[0];
    const drifted = code.replace('m.length > 1000', 'm.length > 999').replace("triggerAtHour: 6 }", 'triggerAtHour: 7 }');
    expect(drifted).not.toBe(code);
    expect(withShared(drifted, blocks)).toBe(code);
    expect(() => withShared('// [shared: other]\n// [end shared: other]\n', blocks)).toThrow(/no block \[shared: other\]/);
    expect(() => withShared('// [shared: run log]\n', blocks)).toThrow(/has no \[end shared: run log\]/);
    expect(() => readShared({ ...EXPRESSIONS, STOP_MESSAGE: 'text' })).toThrow(/STOP_MESSAGE is not an expression/);
  });

  it('writes an expression into its template literal as it is: backslashes, backticks and ${ kept', () => {
    const odd = { LOG_RUN_ROW: '={{ `a` + "\\n" }}', LOG_FAILED_ROW: '={{ ${x} }}', STOP_MESSAGE: '={{ \'\\\\\' }}' };
    const text = '// [shared: t]\nconst LOG_RUN_ROW = expr(`${LOG_RUN_ROW}`);\nconst LOG_FAILED_ROW = expr(`${LOG_FAILED_ROW}`);\nconst STOP_MESSAGE = expr(`${STOP_MESSAGE}`);\n// [end shared: t]\n';
    expect(definedBy(readShared(odd, text).get('t')!)).toEqual(Object.values(odd));
    expect(definedBy(readShared(EXPRESSIONS, text).get('t')!)).toEqual(Object.values(EXPRESSIONS));
  });
});
