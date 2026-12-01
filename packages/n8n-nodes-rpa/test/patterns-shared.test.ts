// The blocks every workflow pattern shares (template-src/patterns/shared.js): each pattern holds them as
// scripts/build-patterns.mjs writes them, so a change reaches every pattern only through the build, never by hand.
import { describe, expect, it } from 'vitest';
import { readPatterns, readShared, withShared } from '../scripts/build-patterns.mjs';

const FIX = 'edit template-src/patterns/shared.js, never a pattern, then run `pnpm --filter n8n-nodes-rpa templates`';
const blocks = readShared();
const patterns = readPatterns();

describe('the patterns\' shared blocks', () => {
  it('are the triggers and tables, and the run log', () => {
    expect([...blocks.keys()]).toEqual(['triggers, tables and active steps', 'run log']);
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
  });
});
