// The wait for network quiet after a step (the import's test run, and a step with allowed requests): it waits for the
// requests the step started, but not for long-lived ones (an event stream, a long poll), and never more than 2 s.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
import { openSession } from '../src/browser/session.js';
import { createMasker } from '../src/secrets/mask.js';
import { QUIET_CAP_MS, watchNetwork } from '../src/steps/handlers/basic.js';
import { LOCAL, publicPolicy } from './helpers.js';

let portal: Awaited<ReturnType<typeof startPortal>>;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });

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
      expect(Date.now() - t0).toBeLessThan(3000);
      net.stop();

      net = watchNetwork(session.context);
      await session.page.evaluate(() => { new EventSource('/public/api/hang?stream=1'); });
      t0 = Date.now();
      await net.quiet(30_000);
      // An event stream is not waited for at all: quiet comes after the usual 500 ms.
      expect(Date.now() - t0).toBeLessThan(1500);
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
