// The image's HEALTHCHECK: GET /healthz on the service listener, exit 0 on 200 and 1 on anything else. It reads the port
// from RPA_CONTROL_SERVICE_LISTEN ([host:]port, default 8080) and asks the listener at 127.0.0.1, or at the host named.
//
// When RPA_CONTROL_TLS_CERT_FILE is set the listener serves TLS and the check asks over HTTPS, with validation on and
// pinned to that file: it is the only trust anchor (allowPartialTrustChain lets the server's own certificate be one, so
// no CA has to be in a trust store), so the connection is accepted only when the listener presents the configured
// certificate within its validity dates. The name is checked by Node against the first host of
// RPA_CONTROL_PUBLIC_HOSTS (sent as the server name), the name the certificate is for, not the loopback address the
// request goes to. A certificate file that cannot be read, an expired certificate or one for another name: exit 1.
//
// With the one argument --any-certificate (the Helm chart's Kubernetes probes, with control.tls.postQuantum require) the
// check still speaks HTTPS but does not check the certificate, as the kubelet's own HTTPS probe does not: RPA Control
// reads its certificate only at start, so a renewed certificate file would fail the probes of every replica at once.
// The argument changes nothing else: the handshake uses the same groups and TLS version as without it. Any other
// argument: a line on stderr and exit 1.
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, createSecureContext } from 'node:tls';

const fail = () => process.exit(1);
const args = process.argv.slice(2);
if (args.length > 1 || args.some((a) => a !== '--any-certificate')) {
  process.stderr.write('healthcheck.mjs takes no argument but --any-certificate\n');
  fail();
}
const anyCertificate = args.length > 0;
const listen = process.env.RPA_CONTROL_SERVICE_LISTEN || '8080';
const certFile = (process.env.RPA_CONTROL_TLS_CERT_FILE ?? '').trim();
const m = /^(?:\[?([^\]]*?)\]?:)?(\d{1,5})$/.exec(listen);
const wildcard = !m?.[1] || m[1] === '0.0.0.0' || m[1] === '::';
const host = wildcard ? '127.0.0.1' : m[1];
const options = { host, port: Number(m?.[2] ?? 8080), path: '/healthz', timeout: 4000 };

let request = httpRequest;
if (certFile !== '' && anyCertificate) {
  request = httpsRequest;
  Object.assign(options, { agent: false, rejectUnauthorized: false });
} else if (certFile !== '') {
  // The trust store of this one request: the configured certificate file alone.
  let secureContext;
  try {
    secureContext = createSecureContext({ ca: readFileSync(certFile, 'utf8'), allowPartialTrustChain: true });
  } catch {
    fail();
  }
  // The first public host without its port, lowercase, as RPA Control reads it.
  const name = (process.env.RPA_CONTROL_PUBLIC_HOSTS ?? '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
  request = httpsRequest;
  Object.assign(options, { agent: false, secureContext });
  // A server name cannot be an IP address (RFC 6066): for a public host that is one, Node's same check is given it.
  if (isIP(name) === 0) options.servername = name;
  else options.checkServerIdentity = (_host, cert) => checkServerIdentity(name, cert);
}
const req = request(options, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy());
req.on('error', fail);
req.end();
