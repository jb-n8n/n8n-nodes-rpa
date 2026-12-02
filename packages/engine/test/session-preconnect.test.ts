import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { chromium, type BrowserServer } from 'playwright-core';
import { openSession } from '../src/browser/session.js';
import { createMasker } from '../src/secrets/mask.js';
import type { BrowserEndpoint, PortalPolicy } from '../src/types.js';
import { LOCAL } from './helpers.js';

/**
 * Connection hints open no socket the route checks never see: <link rel=preconnect>, <link rel=dns-prefetch> and a
 * `Link: rel=preconnect` header pointing at an address the policy does not list. Chromium makes no preconnect for the
 * contexts the engine opens (browser.newContext), in Local Browser and Browser Server modes alike. security.md says the
 * checks cover every HTTP request; this pins that no connection is made outside them.
 */
const masker = createMasker([]);
let web: Server;
let sink: NetServer;
let server: BrowserServer;
let webPort = 0;
let sinkPort = 0;
let connections = 0;

beforeAll(async () => {
  sink = createNetServer((socket) => { connections++; socket.on('error', () => undefined); socket.destroy(); });
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', r));
  sinkPort = (sink.address() as { port: number }).port;
  const hint = `http://127.0.0.1:${sinkPort}`;
  web = createServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/html', link: `<${hint}/>; rel=preconnect` });
    res.end(`<html><head><link rel="preconnect" href="${hint}"><link rel="preconnect" href="${hint}" crossorigin><link rel="dns-prefetch" href="${hint}"></head><body>page</body></html>`);
  });
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
  webPort = (web.address() as { port: number }).port;
  server = await chromium.launchServer({ headless: true });
});
afterAll(async () => {
  await server.close();
  web.closeAllConnections();
  await new Promise((r) => web.close(r));
  await new Promise((r) => sink.close(r));
});

const policy = (): PortalPolicy => ({
  startUrl: `http://127.0.0.1:${webPort}/`, navHosts: [`127.0.0.1:${webPort}`], subresourceHosts: [], login: [], allowedSubmits: [], allowPrivateNetwork: true,
});

describe('connection hints', () => {
  for (const [mode, endpoint] of [['Local Browser', () => LOCAL], ['Browser Server', () => ({ mode: 'playwright', wsUrl: server.wsEndpoint() })]] as const) {
    it(`${mode}: preconnect and dns-prefetch hints to an unlisted address open no connection`, async () => {
      connections = 0;
      const s = await openSession({ endpoint: (endpoint as () => BrowserEndpoint)(), policy: policy(), masker });
      try {
        await s.page.goto(`http://127.0.0.1:${webPort}/`);
        await s.page.waitForTimeout(1000);
        expect(connections).toBe(0);
      } finally { await s.close(); }
    });
  }
});
