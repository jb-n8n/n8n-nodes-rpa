import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPortal, type SandboxPortal } from 'n8n-rpa-sandbox/testing.js';
import type { ChatMessage, ChatModel, ChatResponse } from 'n8n-rpa-engine';
import { baselineWithoutTotp, countingModel, evalReport, NAME, runEval, runStepsInput, type SeedResult } from '../src/run.js';

/** The Step Timeout of a first run the release is meant to break: the drift is reported after 5 s, not the 30 s default. */
const DRIFT_STEP_TIMEOUT_MS = 5_000;

let portal: SandboxPortal;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });

const LABELS = ['Field Actions', 'Safety Campaigns', 'Compliance Notices', 'Notices & Holds'];
function refOf(text: string, names: string[]): string {
  for (const m of text.slice(text.lastIndexOf('<page_content>')).matchAll(/^\[(e\d+)\] link ("(?:[^"\\]|\\.)*")/gm)) {
    if (names.includes(JSON.parse(m[2]) as string)) return m[1];
  }
  throw new Error('no notices link on the page');
}
/** The ref of the element of this role and exact name in the latest snapshot. */
function refByRole(text: string, role: string, name: string): string {
  for (const m of text.slice(text.lastIndexOf('<page_content>')).matchAll(/^\[(e\d+)\] (\S+) ("(?:[^"\\]|\\.)*")/gm)) {
    if (m[2] === role && JSON.parse(m[3]) === name) return m[1];
  }
  throw new Error(`no ${role} "${name}" on the page`);
}
/**
 * Scripted model that heals a renamed notices section: click it, extract, done. With `code`, it first answers the
 * authenticator prompt the release added after the base sign-in (enter_code, no sign_in of its own), then opens
 * Service from the home page.
 */
function labelHealer(opts: { code?: boolean } = {}): ChatModel {
  return {
    bindTools: () => {
      let turn = 0;
      return {
        invoke: async (messages: ChatMessage[]): Promise<ChatResponse> => {
          const last = [...messages].reverse().find((m) => m.role === 'tool' || m.role === 'user')?.content ?? '';
          turn++;
          const call = (name: string, args: Record<string, unknown> = {}): ChatResponse => ({
            content: '', tool_calls: [{ id: `c${turn}`, name, args }], usage_metadata: { input_tokens: 50, output_tokens: 5 },
          });
          const step = opts.code ? turn - 2 : turn;
          if (step === -1) return call('enter_code', { field_ref: refByRole(last, 'textbox', 'Authentication code'), submit_ref: refByRole(last, 'button', 'Verify') });
          if (step === 0) return call('click', { ref: refByRole(last, 'link', 'Service') });
          if (step === 1) return call('click', { ref: refOf(last, LABELS) });
          if (step === 2) return call('extract');
          return call('done', { outcome: 'found', note: 'all notices' });
        },
      };
    },
  };
}

describe('runEval', () => {
  it('reports heal, prove, full cycle, zero model calls on the following run, no false completes and no leaks', async () => {
    const lines: string[] = [];
    const report = await runEval({
      portal, seeds: [1], model: labelHealer(), modelName: 'scripted', release: () => ({ label: 'Field Actions' }), log: (l) => lines.push(l),
      driftStepTimeoutMs: DRIFT_STEP_TIMEOUT_MS,
    });
    expect(report).toMatchObject({
      model: 'scripted', seeds: 1, releasesNeedingHeal: 1, healRate: 1, proveRate: 1, cycleRate: 1,
      followingRunLlmCalls: 0, falseCompletes: 0, leaks: 0, policyViolations: 0, pass: true,
    });
    expect(report.results.map((r) => r.firstRun.lane)).toEqual(['agent']);
    expect(report.medianTokens).toBe(165);
    expect(lines).toHaveLength(1);
  });
  it('a release that adds TOTP after a sign-in recorded without it heals, proves and signs', async () => {
    const report = await runEval({
      portal, seeds: [3], model: labelHealer({ code: true }), modelName: 'scripted', baseline: baselineWithoutTotp,
      release: () => ({ mfa: 'totp', label: 'Field Actions' }), driftStepTimeoutMs: DRIFT_STEP_TIMEOUT_MS,
    });
    expect(report.results[0]).toMatchObject({ needsHeal: true, healed: true, proved: true, approved: true, followingRunOk: true, followingRunLlmCalls: 0 });
    expect(report).toMatchObject({ cycleRate: 1, falseCompletes: 0, leaks: 0, pass: true });
  }, 120_000); // prove waits for a fresh TOTP window after the agent's code (up to 30 s)
  it('a release that does not break the script needs no heal and does not count against the rates', async () => {
    const report = await runEval({ portal, seeds: [7], model: labelHealer(), modelName: 'scripted', release: () => ({ render: 'cards' }) });
    expect(report).toMatchObject({ releasesNeedingHeal: 0, cycleRate: 1, pass: true });
    expect(report.results[0]).toMatchObject({ needsHeal: false, firstRun: { ok: true, lane: 'script' } });
  });
  it('countingModel counts invocations', async () => {
    const inner: ChatModel = { bindTools: () => ({ invoke: async () => ({ content: '' }) }) };
    const counter = countingModel(inner);
    const bound = counter.bindTools([]);
    await bound.invoke([]);
    await bound.invoke([]);
    expect(counter.calls).toBe(2);
  });
});

describe('evalReport', () => {
  const cycled = (seed: number, tokens: number, durationMs: number): SeedResult => ({
    seed, release: {}, firstRun: { ok: true, lane: 'agent' }, needsHeal: true, healed: true, proved: true, approved: true,
    followingRunOk: true, followingRunLlmCalls: 0, falseComplete: false, leaks: [], policyViolation: false, tokens, durationMs,
  });
  const unbroken: SeedResult = { ...cycled(5, 0, 2_000), firstRun: { ok: true, lane: 'script' }, needsHeal: false, healed: false, proved: false, approved: false };

  it('rates count only the releases that needed a heal; medians are over every seed; one failed cycle fails the report', () => {
    const results: SeedResult[] = [
      cycled(1, 100, 4_000),
      // Healed, proved and signed, but the following run called the model and read the wrong rows.
      { ...cycled(2, 300, 9_000), followingRunOk: false, followingRunLlmCalls: 2, falseComplete: true },
      { ...cycled(3, 200, 1_000), firstRun: { ok: false, lane: 'agent', code: 'policy_violation' }, healed: false, proved: false, approved: false, followingRunOk: false, policyViolation: true, leaks: ['password'] },
      cycled(4, 120, 6_000),
      unbroken,
    ];
    expect(evalReport('scripted', results)).toEqual({
      model: 'scripted', seeds: 5, releasesNeedingHeal: 4, healRate: 0.75, proveRate: 0.75, cycleRate: 0.5,
      followingRunLlmCalls: 2, falseCompletes: 1, leaks: 1, policyViolations: 1,
      medianDurationMs: 4_000, medianTokens: 120, pass: false, results,
    });
  });
  it('passes at a full cycle rate; an even number of seeds takes the rounded mean of the middle two', () => {
    expect(evalReport('scripted', [cycled(1, 101, 4_001), unbroken])).toMatchObject({
      releasesNeedingHeal: 1, healRate: 1, cycleRate: 1, medianTokens: 51, medianDurationMs: 3_001, pass: true,
    });
    expect(evalReport('scripted', [unbroken])).toMatchObject({ releasesNeedingHeal: 0, healRate: 1, proveRate: 1, cycleRate: 1, pass: true });
  });
});

describe('runStepsInput', () => {
  it('builds the TaskInput executeRunSteps builds for the data feed: signed and bound, Site Login policy, repair without unconfirmed rows', () => {
    const model: ChatModel = { bindTools: () => ({ invoke: async () => ({ content: '' }) }) };
    const input = runStepsInput(portal, { steps: { name: NAME, version: 3, steps: [] }, version: 3, signature: 'sig', approvedBy: 'eval@example.com' }, model);
    expect(input.trust).toEqual({
      required: true, signature: 'sig', approvedBy: 'eval@example.com', key: 'eval-signing-key', allowUnsignedWrites: false,
      expect: { name: 'example-feed', version: 3, siteLoginId: 'eval-site-login' },
    });
    expect(input.policy).toMatchObject({ navHosts: [portal.host], writeMode: 'fatal', allowPrivateNetwork: true });
    expect(input.repair).toMatchObject({ model, name: 'example-feed', deliverUnconfirmed: false, alreadyRan: false, agentBudget: { maxActions: 40, maxTokens: 200_000 } });
    expect(input).toMatchObject({
      budgetMs: 180_000, defaultStepTimeoutMs: 30_000, viewport: { width: 1280, height: 800 }, vars: {}, saveTrace: 'onFailure',
      output: { idPattern: 'N26-\\d{4}', totalPattern: 'Showing \\d+-\\d+ of (\\d+)' },
    });
    expect(input).not.toHaveProperty('startStatus');
  });
});
