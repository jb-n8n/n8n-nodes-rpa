// The allow window of a step (its signed `allow` entries) is armed only when the step really runs: never while it is
// skipped by its optional group or an unmet condition (security review, NC2).
import { describe, expect, it } from 'vitest';
import { createMasker } from '../src/secrets/mask.js';
import { runSteps, type StepContext } from '../src/steps/run.js';
import type { Script, Step } from '../src/types.js';

describe('the allow window of a skipped step', () => {
  it('a step skipped by its group or by an unmet variable condition never arms its window', async () => {
    const armed: unknown[] = [];
    const allow = [{ method: 'POST', host: 'portal.example.com', path: '/export' }];
    const steps: Step[] = [
      { intent: 'Export when the group runs', runIf: 'g', allow, click: { role: 'button', name: 'Export' } },
      { intent: 'Export when asked', when: { var: 'h', equals: 'yes' }, allow, click: { role: 'button', name: 'Export' } },
    ];
    const script: Script = { startUrl: 'https://portal.example.com/', steps };
    const ctx = {
      page: { context: () => ({ on() {}, off() {} }) }, script,
      policy: { startUrl: script.startUrl, navHosts: ['portal.example.com'], subresourceHosts: [], login: [], allowedSubmits: [] },
      vars: { g: 'false', h: 'no' }, masker: createMasker([]), defaultTimeoutMs: 1000, violations: [],
      armAllow: (t: unknown) => { armed.push(t); return null; },
    } as unknown as StepContext;
    const r = await runSteps(ctx, steps);
    expect(r.ok).toBe(true);
    expect(r.state.log.map((e) => e.status)).toEqual(['skipped', 'skipped']);
    expect(armed).toEqual([]);
  });
});
