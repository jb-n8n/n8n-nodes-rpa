import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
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
const windowOf = (ms: number) => Math.floor(ms / WINDOW_MS);
/** Waits, when more than 8 s of the current 30-second code window have passed, for the start of the next one. */
async function earlyInWindow(): Promise<void> {
  const into = Date.now() % WINDOW_MS;
  if (into > 8000) await new Promise((resolve) => setTimeout(resolve, WINDOW_MS - into + 300));
}
const output = { idPattern: 'N26-\\d{4}' };
const masker = createMasker([SECRETS.username, SECRETS.password, SECRETS.totpSecret]);

describe('a proof never types the sign-in code a run just used', () => {
  it('a proof right after a run that typed a code signs in with the next code; without the wait the site refuses the reused code', async () => {
    portal.setState({ mfa: 'totp', refuseReusedCode: true });
    const policy = policyFor(portal);
    await earlyInWindow();
    const run = await runTask({
      script: baselineScript(portal.url), trust: { required: false, allowUnsignedWrites: true }, policy, secrets: SECRETS, endpoint: LOCAL, output, defaultStepTimeoutMs: 3000,
    });
    if (!run.ok || run.lane !== 'script') throw new Error(JSON.stringify(run).slice(0, 1500));
    const typedAt = run.codeTypedAt;
    if (typeof typedAt !== 'number') throw new Error(`the run does not report the code it typed: ${String(typedAt)}`);
    expect(portal.state()).toMatchObject({ totpAccepts: 1, reusedCodeRefusals: 0 });
    const prove = (over: Partial<ProveInput>) => proveScript({
      script: baselineScript(portal.url), policy, secrets: SECRETS, output, endpoint: LOCAL, masker, defaultStepTimeoutMs: 3000,
      budgetMs: 60_000, agentRows: [], ...over,
    });

    // The test leaves out the run's code time: the proof types the code of the run's window again, and the site refuses it.
    const reused = await prove({});
    expect(reused.ok).toBe(false);
    expect(reused.failureCode).toBe('auth_blocked');
    expect(reused.reasons.join('\n')).toContain(TOTP_CODE_REFUSED);
    expect(portal.state()).toMatchObject({ totpAccepts: 1, reusedCodeRefusals: 1 });

    // Still the run's window, so only the wait keeps the next proof from typing the same code.
    expect(windowOf(Date.now())).toBe(windowOf(typedAt));
    const fresh = await prove({ freshTotpAfter: typedAt });
    if (!fresh.ok) throw new Error(fresh.reasons.join('; '));
    expect(fresh.rows.length).toBeGreaterThan(0);
    expect(portal.state()).toMatchObject({ totpAccepts: 2, reusedCodeRefusals: 1 });
  }, 120_000);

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
    expect(portal.state().totpAccepts).toBe(0);
  }, 120_000);
});
