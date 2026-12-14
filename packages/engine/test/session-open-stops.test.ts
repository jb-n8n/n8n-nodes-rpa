import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type BrowserServer } from 'playwright-core';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
import { BrowserUnavailableError, openSession, type ConnectServer } from '../src/browser/session.js';
import { createMasker } from '../src/secrets/mask.js';
import { publicPolicy } from './helpers.js';

let portal: Awaited<ReturnType<typeof startPortal>>;
let server: BrowserServer;
beforeAll(async () => {
  portal = await startPortal();
  server = await chromium.launchServer({ headless: true, host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await server.close();
  await portal.close();
});

/** How a promise ends within `ms`: 'resolved', its error message, or 'pending'. */
const outcome = (p: Promise<unknown>, ms: number) => Promise.race([
  p.then(() => 'resolved', (e: unknown) => `rejected: ${(e as Error).message}`),
  new Promise((resolve) => { setTimeout(() => resolve('pending'), ms); }),
]);

/**
 * Connects to the Browser Server and logs the browser's close. `stall`: the browser's newContext never returns, as from
 * a browser that stopped answering without closing the connection.
 */
const connecting = (log: string[], stall: boolean): ConnectServer => async (url, options) => {
  const browser = await chromium.connect(url, options);
  if (stall) browser.newContext = () => new Promise<never>(() => undefined);
  const close = browser.close.bind(browser);
  browser.close = async (o) => { log.push('browser.close'); return close(o); };
  return browser;
};

const open = (log: string[], stall: boolean, more: { signal?: AbortSignal; deadlineMs?: number }) => openSession({
  endpoint: { mode: 'playwright', wsUrl: server.wsEndpoint() }, policy: publicPolicy(portal), masker: createMasker([]),
  closeStepMs: 2000, connectServer: connecting(log, stall), ...more,
});

describe('opening a session stops when the run does', () => {
  it('a setup that never finishes: cancelling the run ends the open at once and closes the browser', async () => {
    const log: string[] = [];
    const ac = new AbortController();
    const opening = open(log, true, { signal: ac.signal });
    opening.catch(() => undefined);
    expect(await outcome(opening, 500)).toBe('pending');
    const t0 = Date.now();
    ac.abort();
    const err = await opening.then(() => undefined, (e: unknown) => e);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(err).toBeInstanceOf(BrowserUnavailableError);
    expect((err as Error).message).toBe('could not start the browser session: the run was cancelled');
    expect(log).toEqual(['browser.close']);
  });

  it('a setup that never finishes: the run deadline ends the open and says how long it allowed', async () => {
    const log: string[] = [];
    const t0 = Date.now();
    const err = await open(log, true, { deadlineMs: Date.now() + 1000 }).then(() => undefined, (e: unknown) => e);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(err).toBeInstanceOf(BrowserUnavailableError);
    expect((err as Error).message).toBe('could not start the browser session: it took longer than 1 s');
    expect(log).toEqual(['browser.close']);
  });

  it('a run cancelled while the browser was being reached gets no session: the browser is closed as soon as it answers', async () => {
    const log: string[] = [];
    const ac = new AbortController();
    ac.abort();
    const err = await open(log, false, { signal: ac.signal }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserUnavailableError);
    expect((err as Error).message).toBe('could not start the browser session: the run was cancelled');
    expect(log).toEqual(['browser.close']);
  });
});
