import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { chromium, type BrowserServer } from 'playwright-core';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
import { CLOSE_STEP_MS, openSession } from '../src/browser/session.js';
import { createMasker } from '../src/secrets/mask.js';
import { evaluateWhileOpen } from '../src/steps/page-evaluate.js';
import { PAGE_CLOSED } from '../src/messages.js';
import { LOCAL, publicPolicy } from './helpers.js';

let portal: Awaited<ReturnType<typeof startPortal>>;
beforeAll(async () => { portal = await startPortal(); });
afterAll(async () => { await portal.close(); });

/** How a promise ends within `ms`: its value, its error message, or 'pending'. */
const outcome = (p: Promise<unknown>, ms: number) => Promise.race([
  p.then(() => 'resolved', (e: unknown) => `rejected: ${(e as Error).message}`),
  new Promise((resolve) => { setTimeout(() => resolve('pending'), ms); }),
]);

describe('session close always ends', () => {
  it('gives each part its limit: 5 s', () => {
    expect(CLOSE_STEP_MS).toBe(5000);
  });

  it('a context close that never returns: the browser is closed anyway, the part is named, and a waiting evaluate settles', async () => {
    const session = await openSession({ endpoint: LOCAL, policy: publicPolicy(portal), masker: createMasker([]), closeStepMs: 300 });
    await session.page.goto(`${portal.url}/public/table`);
    session.context.close = () => new Promise<void>(() => undefined);
    const waiting = evaluateWhileOpen(session.page, (p) => p.evaluate(() => new Promise<never>(() => undefined)));
    waiting.catch(() => undefined);
    const t0 = Date.now();
    expect(await outcome(session.close('budget'), 5000)).toBe('resolved');
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(session.closeUnfinished).toEqual(['the browser context']);
    expect(await outcome(waiting, 1000)).toBe(`rejected: ${PAGE_CLOSED}`);
  });

  it('a remote browser whose connection goes silent without closing: close ends and the step waiting on the page settles', async () => {
    const server: BrowserServer = await chromium.launchServer({ headless: true, host: '127.0.0.1', port: 0 });
    // A relay that stops forwarding in both directions without closing either side: a dead network path.
    let silent = false;
    const sockets: Socket[] = [];
    const target = new URL(server.wsEndpoint());
    const relay: Server = createServer((c) => {
      const u = connect(Number(target.port), target.hostname);
      sockets.push(c, u);
      c.on('data', (d) => { if (!silent) u.write(d); });
      u.on('data', (d) => { if (!silent) c.write(d); });
      c.on('error', () => undefined);
      u.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => { relay.listen(0, '127.0.0.1', resolve); });
    try {
      const port = (relay.address() as { port: number }).port;
      const wsUrl = server.wsEndpoint().replace(`:${target.port}`, `:${port}`);
      const session = await openSession({ endpoint: { mode: 'playwright', wsUrl }, policy: publicPolicy(portal), masker: createMasker([]), closeStepMs: 500 });
      await session.page.goto(`${portal.url}/public/table`);
      const waiting = evaluateWhileOpen(session.page, (p) => p.evaluate(() => new Promise<never>(() => undefined)));
      waiting.catch(() => undefined);
      silent = true;
      const t0 = Date.now();
      expect(await outcome(session.close('budget'), 10_000)).toBe('resolved');
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(session.closeUnfinished).toContain('the browser context');
      expect(await outcome(waiting, 2000)).toBe(`rejected: ${PAGE_CLOSED}`);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => { relay.close(() => resolve()); });
      await server.close();
    }
  }, 30_000);
});
