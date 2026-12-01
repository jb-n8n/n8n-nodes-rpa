import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { browserUnreachable, cdpDiscoveryRedirect, cdpOtherHost } from '../messages.js';

/** A discovery answer the engine refuses, with the message to show (session.ts turns it into BrowserUnavailableError). */
export class CdpEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CdpEndpointError';
  }
}

/** The longest discovery answer read: Chrome's /json/version is a few hundred bytes. */
const MAX_ANSWER_BYTES = 64 * 1024;
/** Names a Chrome behind a proxy reports for itself when the proxy rewrote the Host header. */
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** origin + pathname: no query string, no userinfo. */
function shown(url: string): string {
  if (!URL.canParse(url)) return 'the configured URL';
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
}

/**
 * Where the CDP connection goes, from the configured http(s):// Endpoint URL and the webSocketDebuggerUrl its discovery
 * answer reported: always the configured host and port, with the answer's path and query. Over wss:// when the Endpoint
 * URL is https:// or the answer says wss://, so a Chrome behind a TLS-terminating proxy that reports ws:// does not get
 * the token in clear text. An answer on its own loopback name (a proxy that rewrote the Host header) counts as the
 * configured host; one that names any other host is refused, with no connection to it.
 */
export function cdpSocketUrl(configured: string, reported: string): string {
  const base = new URL(configured);
  const answer = URL.canParse(reported) ? new URL(reported) : undefined;
  if (!answer || (answer.protocol !== 'ws:' && answer.protocol !== 'wss:')) throw new CdpEndpointError(browserUnreachable(shown(configured)));
  const host = answer.hostname.toLowerCase();
  if (host !== base.hostname.toLowerCase() && !LOOPBACK_NAMES.has(host)) {
    throw new CdpEndpointError(cdpOtherHost(shown(configured), host.slice(0, 100)));
  }
  const secure = base.protocol === 'https:' || answer.protocol === 'wss:';
  return `${secure ? 'wss:' : 'ws:'}//${base.host}${answer.pathname}${answer.search}`;
}

/**
 * The WebSocket address of a CDP endpoint. A ws:// or wss:// Endpoint URL is used as it is. For http(s)://, the engine
 * runs Chrome's discovery itself, in place of Playwright's: GET <path>/json/version/ with the token, redirects not
 * followed (Playwright's follows them, and sends the token again, to any host and from https to http), then
 * cdpSocketUrl. Errors carry the status as Playwright's did (" 401" reads as a refused token), or Node's own TLS error.
 */
export async function cdpEndpoint(wsUrl: string, headers: Record<string, string> | undefined, timeoutMs: number): Promise<string> {
  const u = new URL(wsUrl);
  if (u.protocol === 'ws:' || u.protocol === 'wss:') return wsUrl;
  const discovery = new URL(u.href);
  if (!discovery.pathname.endsWith('/')) discovery.pathname += '/';
  discovery.pathname += 'json/version/';
  const body = await new Promise<string>((resolve, reject) => {
    const send = discovery.protocol === 'https:' ? httpsRequest : httpRequest;
    // agent: false, so no kept-alive socket outlives the answer.
    const req = send(discovery, { method: 'GET', headers, agent: false, timeout: timeoutMs }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        reject(new CdpEndpointError(cdpDiscoveryRedirect(shown(wsUrl))));
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new Error(`Unexpected status ${status} when connecting to the discovery address`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) { req.destroy(new Error('discovery answer too large')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`discovery timed out after ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end();
  });
  let reported: unknown;
  try {
    reported = (JSON.parse(body) as { webSocketDebuggerUrl?: unknown } | null)?.webSocketDebuggerUrl;
  } catch {
    reported = undefined;
  }
  return cdpSocketUrl(wsUrl, typeof reported === 'string' ? reported : '');
}
