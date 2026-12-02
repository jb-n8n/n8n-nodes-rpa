// The allow window of a step (its signed `allow` entries) is armed only when the step really runs: never while it is
// skipped by its optional group or an unmet condition (security review, NC2).
import { describe, expect, it } from 'vitest';
import { createMasker } from '../src/secrets/mask.js';
import { runSteps, type StepContext } from '../src/steps/run.js';
import { allowHint } from '../src/lane/script-lane.js';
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

describe('the hint after a blocked write in a signed run', () => {
  const policy = { startUrl: 'https://portal.example.com/', navHosts: ['portal.example.com'], subresourceHosts: ['files.example.net'], login: [], allowedSubmits: [] };
  const write = (url: string, method = 'POST') => ({ kind: 'write' as const, url, method, fatal: true });
  it('names the line to allow only for a site the run may open; for another site it points at Requests That Only Read', () => {
    expect(allowHint(write('https://portal.example.com/export.asp'), 9, policy)).toBe(
      '. To allow it, sign these steps again on the import form and add "10 POST portal.example.com/export.asp" under Other requests to allow',
    );
    expect(allowHint(write('https://files.example.net/upload'), 9, policy)).toBe(
      ". files.example.net is not a site the run may open, so a step cannot be allowed to send it. If it only reads, list \"POST files.example.net/upload\" under Requests That Only Read on the RPA Site Login",
    );
    expect(allowHint(write('https://files.example.net/upload', 'PUT'), 9, policy)).toBe('');
  });
});
