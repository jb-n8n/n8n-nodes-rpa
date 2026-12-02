import { afterEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { CdpEndpointError, cdpSocketUrl } from '../src/browser/cdp-endpoint.js';
import { BrowserUnavailableError, openSession } from '../src/browser/session.js';
import { browserUnreachable, cdpDiscoveryRedirect, cdpOtherHost } from '../src/messages.js';
import { createMasker } from '../src/secrets/mask.js';
import { policyFor } from './helpers.js';

const TOKEN = 'cdp-token-0123456789abcdef0123456789';
const masker = createMasker([TOKEN]);
const policy = policyFor({ url: 'http://127.0.0.1:9', host: '127.0.0.1:9' });

describe('cdpSocketUrl: where the CDP connection goes after discovery', () => {
  it('always the configured host and port, over wss:// when the Endpoint URL is https://', () => {
    const https = 'https://cdp.example.com/';
    // A Chrome behind a TLS-terminating proxy reports ws:// on the name it was asked for, or on its own loopback address.
    expect(cdpSocketUrl(https, 'ws://cdp.example.com/devtools/browser/abc')).toBe('wss://cdp.example.com/devtools/browser/abc');
    expect(cdpSocketUrl(https, 'ws://localhost:9222/devtools/browser/abc')).toBe('wss://cdp.example.com/devtools/browser/abc');
    expect(cdpSocketUrl(https, 'ws://127.0.0.1:9222/devtools/browser/abc')).toBe('wss://cdp.example.com/devtools/browser/abc');
    expect(cdpSocketUrl(https, 'ws://[::1]:9222/devtools/browser/abc')).toBe('wss://cdp.example.com/devtools/browser/abc');
    // The answer's path and query are kept; its port is not.
    expect(cdpSocketUrl(https, 'wss://CDP.example.com:9443/devtools/browser/abc?session=1')).toBe('wss://cdp.example.com/devtools/browser/abc?session=1');
    expect(cdpSocketUrl('https://cdp.example.com:8443/chrome/', 'ws://cdp.example.com/chrome/devtools/browser/abc'))
      .toBe('wss://cdp.example.com:8443/chrome/devtools/browser/abc');
    // Plain http:// (localhost, or a private host opted in) stays plain unless the answer says wss://.
    expect(cdpSocketUrl('http://127.0.0.1:9222', 'ws://127.0.0.1:9222/devtools/browser/abc')).toBe('ws://127.0.0.1:9222/devtools/browser/abc');
    expect(cdpSocketUrl('http://browser:9222/', 'wss://browser:9222/devtools/browser/abc')).toBe('wss://browser:9222/devtools/browser/abc');
  });
  it('an answer that names another host is refused, never followed', () => {
    for (const reported of ['ws://evil.example/devtools/browser/abc', 'wss://cdp.example.com.evil.example/devtools/browser/abc', 'wss://10.0.0.5:9222/devtools/browser/abc']) {
      expect(() => cdpSocketUrl('https://cdp.example.com/', reported), reported).toThrow(CdpEndpointError);
    }
    expect(() => cdpSocketUrl('https://cdp.example.com/', 'wss://evil.example/x')).toThrow(cdpOtherHost('https://cdp.example.com/', 'evil.example'));
  });
  it('an answer that is not a ws:// or wss:// address is refused', () => {
    for (const reported of ['http://cdp.example.com/devtools/browser/abc', 'not a url', '', 'file:///etc/passwd']) {
      expect(() => cdpSocketUrl('https://cdp.example.com/', reported), reported).toThrow(CdpEndpointError);
    }
  });
});

describe('CDP discovery over the network', () => {
  type Seen = { requests: string[]; upgrades: { url: string; auth: string }[] };
  const servers: Server[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
  });
  /** A server that records what reaches it; `answer` handles plain requests. Upgrades are recorded and refused. */
  async function server(answer: (q: IncomingMessage, res: import('node:http').ServerResponse) => void): Promise<{ port: number; seen: Seen }> {
    const seen: Seen = { requests: [], upgrades: [] };
    const srv = createHttpServer((q, res) => { seen.requests.push(`${q.method} ${q.url} ${q.headers.authorization ?? ''}`); answer(q, res); });
    srv.on('upgrade', (q: IncomingMessage, socket: Duplex) => {
      seen.upgrades.push({ url: q.url ?? '', auth: q.headers.authorization ?? '' });
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    servers.push(srv);
    return { port: (srv.address() as { port: number }).port, seen };
  }

  it('the token goes only to the configured port, whatever port the answer names', async () => {
    const other = await server((_q, res) => { res.writeHead(404); res.end(); });
    const configured = await server((q, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Chrome/153', webSocketDebuggerUrl: `ws://127.0.0.1:${other.port}/devtools/browser/abc` }));
    });
    const wsUrl = `http://127.0.0.1:${configured.port}`;
    const err = await openSession({ endpoint: { mode: 'cdp', wsUrl, token: TOKEN }, policy, masker }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(BrowserUnavailableError);
    expect((err as Error).message).toBe(browserUnreachable(`${wsUrl}/`));
    expect(configured.seen.requests).toEqual([`GET /json/version/ Bearer ${TOKEN}`]);
    expect(configured.seen.upgrades).toEqual([{ url: '/devtools/browser/abc', auth: `Bearer ${TOKEN}` }]);
    expect(other.seen).toEqual({ requests: [], upgrades: [] });
  });

  it('a redirect from the discovery address is not followed', async () => {
    const other = await server((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    const configured = await server((_q, res) => { res.writeHead(302, { location: `http://127.0.0.1:${other.port}/json/version/` }); res.end(); });
    const wsUrl = `http://127.0.0.1:${configured.port}/`;
    const err = await openSession({ endpoint: { mode: 'cdp', wsUrl, token: TOKEN }, policy, masker }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(BrowserUnavailableError);
    expect((err as Error).message).toBe(cdpDiscoveryRedirect(wsUrl));
    expect(other.seen).toEqual({ requests: [], upgrades: [] });
    expect(configured.seen.upgrades).toEqual([]);
  });

  it('an answer naming another host fails before any connection to it, and says what to do', async () => {
    const configured = await server((_q, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'wss://browser-17.vendor.example/devtools/browser/abc' }));
    });
    const wsUrl = `http://127.0.0.1:${configured.port}/`;
    const err = await openSession({ endpoint: { mode: 'cdp', wsUrl, token: TOKEN }, policy, masker }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(BrowserUnavailableError);
    expect((err as Error).message).toBe(cdpOtherHost(wsUrl, 'browser-17.vendor.example'));
    expect(configured.seen.upgrades).toEqual([]);
  });

  it('a 401 from the discovery address reads as a refused token', async () => {
    const configured = await server((_q, res) => { res.writeHead(401); res.end('no'); });
    const wsUrl = `http://127.0.0.1:${configured.port}/`;
    const err = await openSession({ endpoint: { mode: 'cdp', wsUrl, token: TOKEN }, policy, masker }).catch((e: Error) => e);
    expect((err as Error).message).toBe(`The browser server at ${wsUrl} refused the token. Check the Token in the RPA Browser credential.`);
  });
});
