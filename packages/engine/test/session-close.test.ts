import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { chromium, type BrowserServer } from 'playwright-core';
import { startPortal } from 'n8n-rpa-sandbox/testing.js';
import { BrowserUnavailableError, openSession } from '../src/browser/session.js';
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
  it('a context close that never returns: the browser is closed anyway, the part is named, and a waiting evaluate settles', async () => {
    // 1500 ms: the browser's close gets the same bound as the context's and needs more than 300 ms on a slow runner.
    const session = await openSession({ endpoint: LOCAL, policy: publicPolicy(portal), masker: createMasker([]), closeStepMs: 1500 });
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

describe('session close and the redirect guard', () => {
  let server: BrowserServer;
  beforeAll(async () => { server = await chromium.launchServer({ headless: true, host: '127.0.0.1', port: 0 }); });
  afterAll(async () => { await server.close(); });


  /**
   * How the guard's DevTools calls misbehave: `refuse` rejects a call without sending it; `hang` sends it and never
   * hands back the reply. `noPage` makes the context's first page fail to open.
   */
  type Faults = { refuse?: string[]; hang?: string[]; noPage?: boolean };
  /** Opens a Browser Server session (guard on) whose guard's CDP calls and the browser's close are logged, in order. */
  const openLogged = (log: string[], faults: Faults = {}) => openSession({
    endpoint: { mode: 'playwright', wsUrl: server.wsEndpoint() }, policy: publicPolicy(portal), masker: createMasker([]),
    closeStepMs: 2000,
    connectServer: async (url, options) => {
      const browser = await chromium.connect(url, options);
      const newSession = browser.newBrowserCDPSession.bind(browser);
      browser.newBrowserCDPSession = async () => {
        const cdp = await newSession();
        const send = cdp.send.bind(cdp);
        cdp.send = ((method: string, params?: object) => {
          log.push(method);
          if (faults.refuse?.includes(method)) return Promise.reject(new Error(`${method} refused`));
          const sent = send(method as never, params as never);
          return faults.hang?.includes(method) ? sent.then(() => new Promise(() => undefined)) : sent;
        }) as typeof cdp.send;
        return cdp;
      };
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (o) => {
        const context = await newContext(o);
        if (faults.noPage) context.newPage = async () => { throw new Error('the page could not be opened'); };
        return context;
      };
      const close = browser.close.bind(browser);
      browser.close = async (o) => { log.push('browser.close'); return close(o); };
      return browser;
    },
  });
  const loggedSession = async (log: string[], faults: Faults = {}) => {
    const session = await openLogged(log, faults);
    await session.page.goto(`${portal.url}/public/table`);
    return session;
  };
  /** Where a call stands in the log; -1 when it was not made. */
  const at = (log: string[], call: string) => log.indexOf(call);
  /** A later session on the same Browser Server loads its page: nothing the closed session left behind holds its requests. */
  const nextSessionLoads = async () => {
    const next = await loggedSession([]);
    await next.close();
  };
  const refusedClose = () => Promise.reject(new Error('the context could not be closed'));

  it('a context close that runs out of time: the context is disposed from the browser side, the guard ends before the browser part, close ends, and a later session loads its page', async () => {
    const log: string[] = [];
    const session = await loggedSession(log);
    session.context.close = () => new Promise<void>(() => undefined);
    const t0 = Date.now();
    expect(await outcome(session.close('budget'), 15_000)).toBe('resolved');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(session.closeUnfinished).toEqual(['the browser context']);
    expect(at(log, 'Target.disposeBrowserContext')).toBeGreaterThanOrEqual(0);
    expect(at(log, 'Target.disposeBrowserContext')).toBeLessThan(at(log, 'Fetch.disable'));
    expect(at(log, 'Fetch.disable')).toBeLessThan(at(log, 'browser.close'));
    await nextSessionLoads();
  }, 60_000);

  it('a context close that fails: the context is disposed from the browser side, the guard ends before the browser part, close ends, and a later session loads its page', async () => {
    const log: string[] = [];
    const session = await loggedSession(log);
    session.context.close = refusedClose;
    const t0 = Date.now();
    expect(await outcome(session.close('budget'), 15_000)).toBe('resolved');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(session.closeUnfinished).toEqual([]);
    expect(at(log, 'Target.disposeBrowserContext')).toBeGreaterThanOrEqual(0);
    expect(at(log, 'Target.disposeBrowserContext')).toBeLessThan(at(log, 'Fetch.disable'));
    expect(at(log, 'Fetch.disable')).toBeLessThan(at(log, 'browser.close'));
    await nextSessionLoads();
  }, 60_000);

  it("a context close that fails and a dispose the browser refuses: the session's pages are closed before Fetch.disable, and the browser context is named unfinished", async () => {
    const log: string[] = [];
    const session = await loggedSession(log, { refuse: ['Target.disposeBrowserContext'] });
    session.context.close = refusedClose;
    expect(await outcome(session.close('budget'), 15_000)).toBe('resolved');
    expect(session.closeUnfinished).toEqual(['the browser context']);
    expect(at(log, 'Target.closeTarget')).toBeGreaterThan(at(log, 'Target.disposeBrowserContext'));
    expect(at(log, 'Target.closeTarget')).toBeLessThan(at(log, 'Fetch.disable'));
    expect(at(log, 'Fetch.disable')).toBeLessThan(at(log, 'browser.close'));
    await nextSessionLoads();
  }, 60_000);

  it('a context close that fails and a dispose that never answers: Fetch.disable is sent before the browser part within its step, and the browser context is named unfinished', async () => {
    const log: string[] = [];
    const session = await loggedSession(log, { hang: ['Target.disposeBrowserContext'] });
    session.context.close = refusedClose;
    const t0 = Date.now();
    expect(await outcome(session.close('budget'), 15_000)).toBe('resolved');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(session.closeUnfinished).toEqual(['the browser context']);
    expect(at(log, 'Fetch.disable')).toBeGreaterThanOrEqual(0);
    expect(at(log, 'Fetch.disable')).toBeLessThan(at(log, 'browser.close'));
    await nextSessionLoads();
  }, 60_000);

  it('a guard part that runs out of time (Fetch.disable never answers): the browser part runs, close ends, and the guard is named unfinished', async () => {
    const log: string[] = [];
    const session = await loggedSession(log, { hang: ['Fetch.disable'] });
    const t0 = Date.now();
    expect(await outcome(session.close('caller'), 15_000)).toBe('resolved');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(session.closeUnfinished).toEqual(['the redirect guard']);
    expect(at(log, 'browser.close')).toBeGreaterThan(at(log, 'Fetch.disable'));
    await nextSessionLoads();
  }, 60_000);

  it('a context that closes in time: the guard turns interception off and detaches before the browser part, with no dispose, and close ends', async () => {
    const log: string[] = [];
    const session = await loggedSession(log);
    const t0 = Date.now();
    expect(await outcome(session.close('caller'), 15_000)).toBe('resolved');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(session.closeUnfinished).toEqual([]);
    expect(at(log, 'Target.disposeBrowserContext')).toBe(-1);
    expect(at(log, 'Fetch.disable')).toBeGreaterThanOrEqual(0);
    expect(at(log, 'Fetch.disable')).toBeLessThan(at(log, 'browser.close'));
    await nextSessionLoads();
  }, 60_000);

  it('a session whose first page fails to open after the guard started: the guard turns interception off before the browser is closed, and opening fails', async () => {
    const log: string[] = [];
    await expect(openLogged(log, { noPage: true })).rejects.toThrow(BrowserUnavailableError);
    expect(at(log, 'Fetch.enable')).toBeGreaterThanOrEqual(0);
    expect(at(log, 'Fetch.disable')).toBeGreaterThan(at(log, 'Fetch.enable'));
    expect(at(log, 'Fetch.disable')).toBeLessThan(at(log, 'browser.close'));
    await nextSessionLoads();
  }, 60_000);
});
