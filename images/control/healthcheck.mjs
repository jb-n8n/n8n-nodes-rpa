// The image's HEALTHCHECK: GET /healthz on the service listener with the health token, exit 0 on 200 and 1 on anything
// else. Its settings have the image's prefix (src/role.mjs: RPA_QUEUE_ or RPA_CONTROL_; written below as RPA_CONTROL_).
// It reads the port from RPA_CONTROL_SERVICE_LISTEN ([host:]port, default 8080) and asks the listener at 127.0.0.1, or
// at the host named.
//
// The health token: the service makes it at every start and writes it, before its listeners take connections, to the
// file RPA_CONTROL_HEALTH_TOKEN_FILE names (default /tmp/rpa-control/health-token, /tmp/rpa-queue/health-token in RPA
// Queue); this reads the same setting with the same default and sends the token as Authorization: Bearer. It never
// prints the token. While the file is not there (the service has not written it yet, or has stopped) or does not hold a
// health token, it writes one line on stderr that names the setting and exits 1 at once, without a request. A 401 (a
// token of another start of the service) is one line on stderr and exit 1 too.
//
// When RPA_CONTROL_TLS_CERT_FILE is set the listener serves TLS and the check asks over HTTPS, with validation on and
// pinned to that file: it is the only trust anchor (allowPartialTrustChain lets the server's own certificate be one, so
// no CA has to be in a trust store), so the connection is accepted only when the listener presents the configured
// certificate within its validity dates, and the token goes to no other server. The name is checked by Node against
// the first host of RPA_CONTROL_PUBLIC_HOSTS (sent as the server name), the name the certificate is for, not the loopback
// address the request goes to. A certificate file that cannot be read, an expired certificate or one for another name:
// exit 1.
//
// With the one argument --admin-listener (the Helm chart's Kubernetes probes, with control.tls.postQuantum require) it
// asks the same /healthz on the admin listener instead: RPA_CONTROL_ADMIN_LISTEN ([host:]port, default 127.0.0.1:8081,
// a port alone or a wildcard host asked at 127.0.0.1), plain HTTP, as that listener always is. The kubelet's own HTTPS
// request to the service listener may offer no hybrid post-quantum group, which that listener then refuses. Any other
// argument, a second one or the same one twice: a line on stderr and exit 1.
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, createSecureContext } from 'node:tls';
import { IMAGE_ROLE, setting } from './src/role.mjs';

const fail = (line) => {
  if (line !== undefined) process.stderr.write(`healthcheck.mjs: ${line}\n`);
  process.exit(1);
};
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--admin-listener')) fail('takes no argument but --admin-listener');
const admin = args.length === 1;

// The health token, before anything else: without it there is nothing to ask.
const TOKEN_SETTING = setting('HEALTH_TOKEN_FILE');
const tokenFile = (process.env[TOKEN_SETTING] ?? '').trim() || IMAGE_ROLE.healthTokenFile;
let token;
try {
  token = readFileSync(tokenFile, 'utf8').trim();
} catch (err) {
  fail(`no health token yet (the service writes it at start): the file ${TOKEN_SETTING} names cannot be read (${typeof err?.code === 'string' ? err.code : 'error'})`);
}
if (!/^rpa_ht_[A-Za-z0-9_-]{43}$/.test(token)) fail(`the file ${TOKEN_SETTING} names does not hold a health token`);

const listen = admin ? process.env[setting('ADMIN_LISTEN')] || '127.0.0.1:8081' : process.env[setting('SERVICE_LISTEN')] || '8080';
// The admin listener never serves TLS.
const certFile = admin ? '' : (process.env[setting('TLS_CERT_FILE')] ?? '').trim();
const m = /^(?:\[?([^\]]*?)\]?:)?(\d{1,5})$/.exec(listen);
const wildcard = !m?.[1] || m[1] === '0.0.0.0' || m[1] === '::';
const host = wildcard ? '127.0.0.1' : m[1];
const options = { host, port: Number(m?.[2] ?? (admin ? 8081 : 8080)), path: '/healthz', timeout: 4000, headers: { authorization: `Bearer ${token}` } };

let request = httpRequest;
if (certFile !== '') {
  // The trust store of this one request: the configured certificate file alone.
  let secureContext;
  try {
    secureContext = createSecureContext({ ca: readFileSync(certFile, 'utf8'), allowPartialTrustChain: true });
  } catch {
    fail();
  }
  // The first public host without its port, lowercase, as the service reads it.
  const name = (process.env[setting('PUBLIC_HOSTS')] ?? '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
  request = httpsRequest;
  Object.assign(options, { agent: false, secureContext });
  // A server name cannot be an IP address (RFC 6066): for a public host that is one, Node's same check is given it.
  if (isIP(name) === 0) options.servername = name;
  else options.checkServerIdentity = (_host, cert) => checkServerIdentity(name, cert);
}
const req = request(options, (res) => {
  res.resume();
  if (res.statusCode === 401) fail(`/healthz refused the health token of the file ${TOKEN_SETTING} names: it is not the running service's`);
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy());
req.on('error', () => fail());
req.end();
