import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPortal, SANDBOX } from 'n8n-rpa-sandbox/testing.js';
import { adoptDraft } from '../src/import/adopt.js';
import { runTask } from '../src/lane/task.js';
import { TOTP_CODE_REFUSED } from '../src/messages.js';
import { proveScript, type ProveInput } from '../src/prove/prove.js';
import { createMasker } from '../src/secrets/mask.js';
import { baselineScript, LOCAL, policyFor, SECRETS } from './helpers.js';

// Every proof's input is recorded and the proof runs as usual: what adoption hands it is the reason it would wait.
const { proofs } = vi.hoisted(() => ({ proofs: [] as ProveInput[] }));
vi.mock('../src/prove/prove.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/prove/prove.js')>();
  return { ...mod, proveScript: async (input: ProveInput) => { proofs.push(input); return mod.proveScript(input); } };
});

let portal: Awaited<ReturnType<typeof startPortal>>;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });
beforeEach(() => { portal.reset(); proofs.length = 0; });

const WINDOW_MS = 30_000;
const stepOf = (ms: number) => Math.floor(ms / WINDOW_MS);
const msLeft = () => WINDOW_MS - (Date.now() % WINDOW_MS);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * What a proof needs of its window to reach the code field: on CI a whole adoption without a code (a run and a proof,
 * each opening a browser and signing in) took 8.5 s, so one proof's sign-in takes well under half that. 12 s is about
 * three times as much.
 */
const SIGN_IN_MS = 12_000;
/** The time steps of the codes the sandbox accepted for summit-ops, in order. */
const accepted = (): number[] => (portal.state().acceptedCodeSteps as Record<string, number[]>)[SANDBOX.username] ?? [];
const output = { idPattern: 'N26-\\d{4}' };
const masker = createMasker([SECRETS.username, SECRETS.password, SECRETS.totpSecret]);

describe('a proof never types the sign-in code a run just used', () => {
  it('a proof right after a run that typed a code signs in with the next window\'s code; without the wait the site refuses the reused code', async () => {
    const policy = policyFor(portal);
    const prove = (over: Partial<ProveInput>) => proveScript({
      script: baselineScript(portal.url), policy, secrets: SECRETS, output, endpoint: LOCAL, masker, defaultStepTimeoutMs: 3000,
      budgetMs: 60_000, agentRows: [], ...over,
    });
    // One case: both proofs must start in the window of the run's code with SIGN_IN_MS of it left, so that a proof with no
    // wait types that window's code. When a slow runner leaves less, the case starts again in the next window (at most twice).
    for (let attempt = 1; ; attempt++) {
      const retry = attempt < 3;
      portal.reset();
      portal.setState({ mfa: 'totp', refuseReusedCode: true });
      if (Date.now() % WINDOW_MS > 3000) await pause(msLeft() + 200);
      const run = await runTask({
        script: baselineScript(portal.url), trust: { required: false, allowUnsignedWrites: true }, policy, secrets: SECRETS, endpoint: LOCAL, output,
        defaultStepTimeoutMs: 3000,
      });
      if (!run.ok || run.lane !== 'script') throw new Error(JSON.stringify(run).slice(0, 1500));
      const typedAt = run.codeTypedAt;
      if (typeof typedAt !== 'number') throw new Error(`the run does not report the code it typed: ${String(typedAt)}`);
      const step = stepOf(typedAt);
      expect(accepted()).toEqual([step]);
      if (retry && (stepOf(Date.now()) !== step || msLeft() < SIGN_IN_MS)) continue;
      expect([stepOf(Date.now()), msLeft() >= SIGN_IN_MS]).toEqual([step, true]);

      // The test leaves out the run's code time: the proof types the code of the run's window again, and the site refuses it.
      const reused = await prove({});
      // The window ran out before the proof reached its code field (the site took the next window's code): start again.
      if (retry && accepted().length > 1) continue;
      expect(reused.ok).toBe(false);
      expect(reused.failureCode).toBe('auth_blocked');
      expect(reused.reasons.join('\n')).toContain(TOTP_CODE_REFUSED);
      expect(accepted()).toEqual([step]);
      expect(portal.state().reusedCodeRefusals).toBe(1);

      // Still the run's window with SIGN_IN_MS left: a proof that did not wait would type this window's code again.
      if (retry && (stepOf(Date.now()) !== step || msLeft() < SIGN_IN_MS)) continue;
      expect([stepOf(Date.now()), msLeft() >= SIGN_IN_MS]).toEqual([step, true]);
      const fresh = await prove({ freshTotpAfter: typedAt });
      if (!fresh.ok) throw new Error(fresh.reasons.join('; '));
      expect(fresh.rows.length).toBeGreaterThan(0);
      // The rule itself: the proof's code is the next window's.
      expect(accepted()).toEqual([step, step + 1]);
      expect(fresh.codeTypedAt).toBe((step + 1) * WINDOW_MS);
      expect(portal.state().reusedCodeRefusals).toBe(1);
      return;
    }
  }, 240_000);

  it('a cancel during the wait for a fresh code window ends the proof at once, before its browser opens', async () => {
    // Far enough from the end of a window that the wait outlasts the cancel below by seconds.
    if (msLeft() < 5000) await pause(msLeft() + 200);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    const r = await proveScript({
      script: baselineScript(portal.url), policy: policyFor(portal), secrets: SECRETS, output, endpoint: LOCAL, masker, budgetMs: 60_000,
      agentRows: [], freshTotpAfter: Date.now(), signal: ac.signal,
    });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r).toMatchObject({ ok: false, reasons: ['prove cancelled'], codeTypedAt: null });
    expect(portal.state().logins).toBe(0);
  });

  it('adoption on a site that asks for no code proves without waiting for a fresh code window', async () => {
    // The Site Login has a TOTP Secret and the sign-in a code step, but the site does not ask for a code (MFA none).
    const policy = policyFor(portal);
    const r = await adoptDraft({
      draft: { ...baselineScript(portal.url), name: 'imported-notices' }, policy, secrets: SECRETS, endpoint: LOCAL, output, vars: {},
      defaultStepTimeoutMs: 3000,
    });
    if (!r.ok) throw new Error(JSON.stringify(r).slice(0, 1500));
    expect(r.lane).toBe('script');
    expect(proofs).toHaveLength(1);
    expect(proofs[0].freshTotpAfter).toBeUndefined();
    // Nothing for the next adoption on the Site Login to wait for either.
    expect(r).not.toHaveProperty('codeTypedAt');
    expect(accepted()).toEqual([]);
  }, 120_000);
});
