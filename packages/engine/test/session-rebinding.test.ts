import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { chromium, type BrowserServer } from 'playwright-core';
import { isPrivateAddress } from '../src/browser/address.js';
import { openSession } from '../src/browser/session.js';
import { createMasker } from '../src/secrets/mask.js';
import type { PortalPolicy } from '../src/types.js';

/**
 * DNS rebinding in Browser Server mode, where the browser looks names up itself and the engine cannot pin them
 * (docs/reference/security.md, "Names a remote browser looks up"). n8n's lookup of rebind.test answers a public address;
 * the browser's answers [::1]. The listed page is served from 127.0.0.1, which Chromium is told to treat as a public
 * address and the engine's isPrivate seam treats as public, so [::1] is the only private address in play.
 *
 * What holds: Chromium's Local Network Access checks refuse a public page's sub-resource and frame requests to a private
 * address before the request is sent. What does not: a main-frame navigation reaches the private address, and the run
 * ends when the response shows it. These tests pin both, so a Playwright upgrade that changes either is seen.
 */
const masker = createMasker([]);
let page: Server;
let target: Server;
let server: BrowserServer;
let pagePort = 0;
let targetPort = 0;
const hits: string[] = [];

beforeAll(async () => {
  page = createServer((_q, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><body>listed page</body></html>'); });
  await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
  pagePort = (page.address() as { port: number }).port;
  target = createServer((q, res) => {
    hits.push(`${q.method} ${q.url}`);
    res.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' });
    res.end('<p>metadata</p>');
  });
  await new Promise<void>((r) => target.listen(0, '::1', r));
  targetPort = (target.address() as { port: number }).port;
  server = await chromium.launchServer({
    headless: true,
    args: [`--host-resolver-rules=MAP rebind.test [::1]`, `--ip-address-space-overrides=127.0.0.1:${pagePort}=public`],
  });
});
afterAll(async () => {
  await server.close();
  for (const s of [page, target]) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
});

function policy(): PortalPolicy {
  const rebind = `rebind.test:${targetPort}`;
  return {
    startUrl: `http://127.0.0.1:${pagePort}/`,
    navHosts: [`127.0.0.1:${pagePort}`, rebind], subresourceHosts: [rebind], frameHosts: [rebind], login: [], allowedSubmits: [],
  };
}

async function session() {
  return openSession({
    endpoint: { mode: 'playwright', wsUrl: server.wsEndpoint() }, policy: policy(), masker,
    // n8n's view: rebind.test is public, and so is the listed page's 127.0.0.1.
    resolveHost: async (name) => (name === 'rebind.test' ? ['93.184.215.14'] : []),
    isPrivate: (ip) => ip !== '127.0.0.1' && isPrivateAddress(ip),
  });
}

describe('DNS rebinding with a remote browser', () => {
  it('a sub-resource or frame request from a public page to the rebound name is refused by the browser before it is sent', async () => {
    hits.length = 0;
    const s = await session();
    try {
      await s.page.goto(`http://127.0.0.1:${pagePort}/`);
      const url = `http://rebind.test:${targetPort}`;
      const fetched = await s.page.evaluate(async (u) => fetch(`${u}/fetch`).then(async (r) => r.text(), (e: Error) => `refused: ${e.message}`), url);
      expect(fetched).toMatch(/^refused/);
      const img = await s.page.evaluate(async (u) => new Promise<string>((done) => {
        const i = new Image(); i.onload = () => done('loaded'); i.onerror = () => done('refused'); i.src = `${u}/img`;
      }), url);
      expect(img).toBe('refused');
      await s.page.evaluate((u) => { const f = document.createElement('iframe'); f.src = `${u}/frame`; document.body.append(f); }, url);
      await s.page.waitForTimeout(500);
      expect(hits).toEqual([]);
      expect(s.closed).toBe(false);
    } finally { await s.close(); }
  });

  it('a main-frame navigation to the rebound name reaches it, and the run ends on the address the browser reports', async () => {
    hits.length = 0;
    const s = await session();
    try {
      await s.page.goto(`http://127.0.0.1:${pagePort}/`);
      await s.page.evaluate((u) => { location.href = u; }, `http://rebind.test:${targetPort}/nav`).catch(() => undefined);
      await expect.poll(() => s.closed).toBe(true);
      expect(hits).toEqual(['GET /nav']);
      expect(s.closeReason).toBe('violation');
      expect(s.violations).toContainEqual(expect.objectContaining({ kind: 'private', host: `rebind.test:${targetPort}`, fatal: true }));
    } finally { await s.close(); }
  });
});
