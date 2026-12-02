// The wait for network quiet after a step (the import's test run, and a step with allowed requests): it waits for the
// requests the step started, but not for long-lived ones (an event stream, a long poll), and never more than 2 s. A
// signed step's allowed-request window ends on its own wait, which that cap never shortens.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
import { openSession } from '../src/browser/session.js';
import { createMasker } from '../src/secrets/mask.js';
import { QUIET_CAP_MS, watchNetwork } from '../src/steps/handlers/basic.js';
import { runSteps, type StepContext } from '../src/steps/run.js';
import type { Step } from '../src/types.js';
import { LOCAL, publicPolicy } from './helpers.js';
import { bound } from './timing.js';

let portal: Awaited<ReturnType<typeof startPortal>>;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });
const counters = async () => (await fetch(`${portal.url}/public/api/counters`)).json() as Promise<{ posts: { path: string }[] }>;

describe('network quiet after a step', () => {
  it('a long poll or an event stream that never ends holds the wait 2 s at most; a short request is waited for', async () => {
    expect(QUIET_CAP_MS).toBe(2000);
    const session = await openSession({ endpoint: LOCAL, policy: publicPolicy(portal), masker: createMasker([]) });
    try {
      await session.page.goto(`${portal.url}/public/files`);
      // Never answered: a long poll on the site's own host.
      await session.context.route('**/public/api/hang*', () => undefined);
      await session.context.route('**/public/api/slow*', async (route) => {
        await new Promise((r) => setTimeout(r, 700));
        await route.fulfill({ status: 200, body: 'ok' });
      });

      let net = watchNetwork(session.context);
      await session.page.evaluate(() => { void fetch('/public/api/hang').catch(() => undefined); });
      let t0 = Date.now();
      await net.quiet(30_000);
      // Below the 30 s it was given, even on a slow runner.
      expect(Date.now() - t0).toBeLessThan(bound(3000, 30_000));
      net.stop();

      net = watchNetwork(session.context);
      await session.page.evaluate(() => { new EventSource('/public/api/hang?stream=1'); });
      t0 = Date.now();
      await net.quiet(30_000);
      // An event stream is not waited for at all: quiet comes after the usual 500 ms.
      // Below the 2 s cap, even on a slow runner: the stream was not waited for.
      expect(Date.now() - t0).toBeLessThan(bound(1500, QUIET_CAP_MS));
      net.stop();

      net = watchNetwork(session.context);
      await session.page.evaluate(() => { void fetch('/public/api/slow').catch(() => undefined); });
      t0 = Date.now();
      await net.quiet(30_000);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(700);
      net.stop();
    } finally { await session.close(); }
  });
});

describe("a signed step's allowed-request window", () => {
  it('a follow-up post the page sends after a slow request, 3 s after the click, is still allowed: the 2 s quiet cap never shortens the window', async () => {
    const search = { method: 'POST', host: portal.host, path: '/public/api/search' };
    const policy = publicPolicy(portal, { startUrl: `${portal.url}/public/files`, allowedSubmits: [search] });
    const session = await openSession({ endpoint: LOCAL, policy, masker: createMasker([]) });
    try {
      // The click asks for a slow preparation (3 s), then posts the allowed request once it is done.
      await session.context.route('**/public/api/prepare*', async (route) => {
        await new Promise((r) => setTimeout(r, 3000));
        await route.fulfill({ status: 200, body: 'ready' });
      });
      await session.context.route('**/public/delayed-post', (route) => route.fulfill({
        status: 200, contentType: 'text/html',
        body: `<button id="go" type="button">Export</button><p id="out"></p><script>
          document.getElementById('go').addEventListener('click', async () => {
            await fetch('/public/api/prepare');
            const r = await fetch('/public/api/search', { method: 'POST', body: 'q=x' }).catch(() => null);
            document.getElementById('out').textContent = r && r.ok ? 'posted' : 'blocked';
          });</script>`,
      }));
      await session.page.goto(`${portal.url}/public/delayed-post`);
      const before = (await counters()).posts.filter((p) => p.path === search.path).length;
      const steps: Step[] = [
        { intent: 'Export', click: { css: '#go' }, allow: [{ method: 'POST', host: portal.host, path: search.path }] },
        { intent: 'Wait for the post', waitFor: { target: { text: 'posted' } } },
      ];
      const ctx: StepContext = {
        page: session.page, script: { startUrl: policy.startUrl, steps }, policy, vars: {}, masker: createMasker([]),
        defaultTimeoutMs: 6000, violations: session.violations, armAllow: (t) => session.armAllow(t),
      };
      const r = await runSteps(ctx, steps);
      if (!r.ok) throw new Error(`${r.failure.message} ${JSON.stringify(session.violations)}`);
      expect(session.violations.filter((v) => v.kind === 'write')).toEqual([]);
      expect((await counters()).posts.filter((p) => p.path === search.path).length).toBe(before + 1);
    } finally { await session.close(); }
  }, 20_000);
});
