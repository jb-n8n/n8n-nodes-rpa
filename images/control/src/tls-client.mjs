// When the admin listener serves TLS, and the TLS client of the processes in the container: the image's health command
// (healthcheck.mjs, for both listeners), the `control` commands (admin-cli.mjs) and the hop from a replica that does not
// lead to the one that leads (admin-forward.mjs). One helper for the three, so that they decide and check alike.
//
// When: the admin listener serves TLS when the service has a certificate (TLS_CERT_FILE and TLS_KEY_FILE; the service
// refuses one without the other, so a client takes TLS_CERT_FILE as the sign) and its admin host is not loopback-only.
// Loopback-only is 127.0.0.0/8, ::1 (in any spelling, and the IPv4-mapped form of 127.0.0.0/8) and the name localhost.
// No host (every address), an unspecified address and any other name are not. No setting turns this on or off.
//
// How a client checks: the certificate file is the only trust anchor of the connection (allowPartialTrustChain lets the
// server's own certificate be one, so no CA has to be in a trust store), and the name is checked against the first host
// of PUBLIC_HOSTS, the name the certificate is for, not the address the client connects to (the certificates RPA makes
// name DNS names only, never an IP address). The name goes as the server name; an IP address cannot be one (RFC 6066),
// so for a public host that is an IP address Node's same check is given that address instead. Without a first public
// host a client refuses before it connects (the service itself does not start without one). Every request has its own
// connection (no agent), and no client here follows a redirect. Nothing here logs or returns a certificate or a key.
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, createSecureContext } from 'node:tls';
import { ipv6Groups, normalizeIp } from './address.mjs';

/** Whether a listener host is on the loopback only: 127.0.0.0/8, ::1 or localhost. undefined (every address): false. */
export function isLoopbackHost(host) {
  if (typeof host !== 'string' || host === '') return false;
  const text = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (text.toLowerCase() === 'localhost') return true;
  const ip = normalizeIp(text);
  if (ip === undefined) return false;
  if (isIP(ip) === 4) return ip.startsWith('127.');
  const groups = ipv6Groups(ip);
  return groups !== undefined && groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
}

/** Whether the admin listener serves TLS: the service has a certificate and the admin host is not loopback-only. */
export const adminServesTls = (adminHost, hasCertificate) => hasCertificate === true && !isLoopbackHost(adminHost);

/** The name a client checks the certificate against: the first host of PUBLIC_HOSTS, lowercase, without its port; '' for none. */
export const firstPublicHost = (text) => String(text ?? '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');

/** An error of this helper, with a code: no certificate text, path or name in its message. */
export class TlsClientError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/**
 * The options of a node:https request that trusts the PEM text `cert` alone and checks the name `name` (see the
 * header). Throws TlsClientError: 'no_name' without a name, 'bad_certificate' (with the OpenSSL code after a colon when
 * there is one) when the text cannot be a trust anchor.
 * @returns {{ agent: false, secureContext: import('node:tls').SecureContext, servername?: string, checkServerIdentity?: Function }}
 */
export function pinnedTlsOptions(cert, name) {
  if (typeof name !== 'string' || name === '') throw new TlsClientError('no_name');
  let secureContext;
  try {
    secureContext = createSecureContext({ ca: cert, allowPartialTrustChain: true });
  } catch (err) {
    throw new TlsClientError(typeof err?.code === 'string' ? `bad_certificate:${err.code}` : 'bad_certificate');
  }
  const options = { agent: false, secureContext };
  if (isIP(name) === 0) options.servername = name;
  else options.checkServerIdentity = (_host, peer) => checkServerIdentity(name, peer);
  return options;
}

/** The largest answer pinnedFetch reads; past it the request fails. */
export const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * A fetch of the shape the `control` commands use (url, { method, headers, body, signal }) to Response, over node:https
 * with `tlsOptions` (pinnedTlsOptions): only https:// URLs, a connection of its own, no redirect followed (a 3xx is the
 * answer), at most MAX_ANSWER_BYTES. A failure rejects with Node's error, whose code says what failed.
 */
export function pinnedFetch(tlsOptions) {
  return (url, { method = 'GET', headers = {}, body, signal } = {}) =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      if (u.protocol !== 'https:') {
        reject(new TlsClientError('not_https'));
        return;
      }
      const sent = body === undefined ? headers : { ...headers, 'Content-Length': String(Buffer.byteLength(body)) };
      const host = u.hostname.startsWith('[') ? u.hostname.slice(1, -1) : u.hostname;
      const req = httpsRequest({ ...tlsOptions, agent: false, host, port: Number(u.port || 443), path: `${u.pathname}${u.search}`, method, headers: sent, signal }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_ANSWER_BYTES) {
            req.destroy(new TlsClientError('too_large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            const answer = new Headers();
            for (let i = 0; i < res.rawHeaders.length; i += 2) answer.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
            resolve(new Response(NULL_BODY.has(res.statusCode) ? null : Buffer.concat(chunks), { status: res.statusCode, headers: answer }));
          } catch (err) {
            reject(err);
          }
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
}
