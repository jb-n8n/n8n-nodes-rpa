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
/** The shared blocks a pattern marks, in its order. */
const blocksOf = (code: string): string[] => [...code.matchAll(/^\/\/ \[shared: ([^\]\n]+)\]$/gm)].map((m) => m[1]);
/** The blocks of a bot on a schedule: every block but the queue's. */
const SCHEDULE_BLOCKS = ['triggers', 'run log table', 'approved steps', 'run log'];
/** The blocks of a queue worker: the approved steps, the claimed item, what becomes of it and who is told. */
const QUEUE_WORKER_BLOCKS = ['approved steps', 'queue item', 'queue outcomes', 'tell the requester'];
/** The patterns that are not bots on a schedule, and the blocks each holds. */
const USES: Record<string, string[]> = {
  'queue-add-items': ['triggers'],
  'queue-submit-and-status': [],
  'queue-work-items': QUEUE_WORKER_BLOCKS,
  'queue-work-items-browser': QUEUE_WORKER_BLOCKS,
};

/** The three expressions a shared block defines, as its code makes them (expr() adds the =). */
const definedBy = (block: string): string[] =>
  new Function('expr', `${block}\nreturn [LOG_RUN_ROW, LOG_FAILED_ROW, STOP_MESSAGE];`)((s: string) => `=${s}`) as string[];

describe('the patterns\' shared blocks', () => {
  it('are the triggers, the run log\'s table, the approved steps, the run log (with the run log\'s expressions of import/workflow.ts), the queue item, the queue outcomes and the telling of the requester', () => {
    expect([...blocks.keys()]).toEqual([...SCHEDULE_BLOCKS, 'queue item', 'queue outcomes', 'tell the requester']);
    expect(RUN_LOG_EXPRESSIONS).toEqual(Object.keys(EXPRESSIONS));
    const runLog = blocks.get('run log')!;
    for (const [name, value] of Object.entries(EXPRESSIONS)) expect(runLog).toContain(`const ${name} = expr(\`${value.slice(1)}\`);`);
    expect([...blocks.values()].join('\n')).not.toMatch(/\$\{(?:LOG_RUN_ROW|LOG_FAILED_ROW|STOP_MESSAGE)\}/);
  });

  it.each(patterns.map((p) => [p.name, p.code] as const))('%s holds the shared blocks it uses as shared.js has them', (name, code) => {
    expect(withShared(code, blocks), `template-src/patterns/${name}/workflow.js differs from shared.js: ${FIX}`).toBe(code);
    // A bot on a schedule holds every block but the queue's; the queue patterns only those they use: the triggers to add
    // work on a schedule, none to take a request on a webhook, and for the two that work the queue (desktop and browser),
    // the approved steps, the claimed item, what becomes of it and who is told, the same in both (RPA Queue keeps each
    // item's outcome, so they keep no run log).
    expect(blocksOf(code), name).toEqual(USES[name] ?? SCHEDULE_BLOCKS);
    for (const block of blocksOf(code)) expect(code).toContain(blocks.get(block)!);
  });

  it('the queue workers share everything but Run steps and their Fill in: one number, MAX_DEFERRALS, 30 as it comes', () => {
    const outcomes = blocks.get('queue outcomes')!;
    expect(outcomes.match(/^const MAX_DEFERRALS = (\d+);$/m)?.[1]).toBe('30');
    // The Defer node's Send to Review After, its note and the sticky read the constant; none writes the number itself.
    expect(outcomes).toContain('      maxDeferrals: MAX_DEFERRALS,\n');
    expect(outcomes).toContain('After ${MAX_DEFERRALS} deferrals (Send to Review After), RPA Queue puts it in review instead');
    expect(outcomes).toContain('After ${MAX_DEFERRALS} deferrals (**Send to Review After** on **Defer a minute or two**)');
    const [desktop, browser] = ['queue-work-items', 'queue-work-items-browser'].map((n) => patterns.find((p) => p.name === n)!.code);
    const own = (code: string) => code.replace(/^\/\/ \[shared: ([^\]\n]+)\][\s\S]*?^\/\/ \[end shared: \1\]$/gm, '');
    // Each defines only the bot's name, Run steps, its Fill in sticky and the workflow outside the shared blocks: no
    // Extend lock, as Run steps keeps the item locked itself (Keep Queue Item Locked), with the trigger's item and the
    // RPA Queue credential.
    for (const code of [desktop, browser]) {
      expect([...own(code).matchAll(/^const (\w+) =/gm)].map((m) => m[1])).toEqual(['BOT', 'runSteps', 'fillIn']);
      expect(code).not.toContain('extendQueueItem');
      expect(own(code)).toContain('      keepQueueItemLocked: true,\n      queueItemId: ITEM_ID,\n      lockToken: LOCK_TOKEN,\n');
      expect(own(code)).toContain("      rpaQueueApi: newCredential('RPA Queue'),\n");
    }
    // The error wiring still ends in Complete system failure: Run steps' error output, past Refused for lack of capacity?.
    expect(desktop).toContain('  .add(runSteps.output(1).to(refusedForCapacity))\n');
    expect(desktop).toContain('  .add(refusedForCapacity.output(1).to(completeSystemFailure.to(isThisTheEnd)))\n');
    // The connections are the same.
    const wiring = (code: string) => code.slice(code.indexOf('  .add(fillIn)'));
    expect(wiring(browser)).toBe(wiring(desktop));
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
