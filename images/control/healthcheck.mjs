// The image's HEALTHCHECK: GET /healthz on the service listener, exit 0 on 200 and 1 on anything else. It reads the port
// from RPA_CONTROL_SERVICE_LISTEN ([host:]port, default 8080) and asks the listener at 127.0.0.1, or at the host named.
// When RPA_CONTROL_TLS_CERT_FILE is set the listener serves TLS, and the check asks over HTTPS. It needs no CA in any
// trust store: it trusts the certificate file RPA Control serves (its own certificate is a trust anchor) and checks
// the name against the first of RPA_CONTROL_PUBLIC_HOSTS, the host the certificate is for, not the loopback address.
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { checkServerIdentity } from 'node:tls';

const fail = () => process.exit(1);
const listen = process.env.RPA_CONTROL_SERVICE_LISTEN || '8080';
const certFile = (process.env.RPA_CONTROL_TLS_CERT_FILE ?? '').trim();
const m = /^(?:\[?([^\]]*?)\]?:)?(\d{1,5})$/.exec(listen);
const wildcard = !m?.[1] || m[1] === '0.0.0.0' || m[1] === '::';
const host = wildcard ? '127.0.0.1' : m[1];
const options = { host, port: Number(m?.[2] ?? 8080), path: '/healthz', timeout: 4000 };

let request = httpRequest;
if (certFile !== '') {
  // The public host name without its port, as RPA Control reads it (lowercase, comma-separated).
  const name = (process.env.RPA_CONTROL_PUBLIC_HOSTS ?? '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
  let ca;
  try {
    ca = readFileSync(certFile, 'utf8');
  } catch {
    fail();
  }
  request = httpsRequest;
  Object.assign(options, {
    agent: false,
    ca,
    allowPartialTrustChain: true,
    ...(/^[0-9.]+$/.test(name) ? {} : { servername: name }),
    checkServerIdentity: (_host, cert) => checkServerIdentity(name, cert),
  });
}
const req = request(options, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy());
req.on('error', fail);
req.end();
