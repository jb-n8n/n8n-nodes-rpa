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
// When RPA_CONTROL_TLS_CERT_FILE is set the service listener serves TLS and the check asks over HTTPS, with validation on
// and pinned to that file (src/tls-client.mjs, the same client as the `control` commands and the hop between replicas
// use): it is the only trust anchor (allowPartialTrustChain lets the server's own certificate be one, so no CA has to
// be in a trust store), so the connection is accepted only when the listener presents the configured certificate within
// its validity dates, and the token goes to no other server. The name is checked by Node against the first host of
// RPA_CONTROL_PUBLIC_HOSTS (sent as the server name), the name the certificate is for, not the loopback address the
// request goes to. Without a first public host, a certificate file that cannot be read, an expired certificate or one
// for another name: exit 1 (a line on stderr for the first two, which names the setting).
//
// With the one argument --admin-listener (the Helm chart's Kubernetes probes, with control.tls.postQuantum require) it
// asks the same /healthz on the admin listener instead: RPA_CONTROL_ADMIN_LISTEN ([host:]port, default 127.0.0.1:8081,
// a port alone or a wildcard host asked at 127.0.0.1). That listener serves TLS when RPA_CONTROL_TLS_CERT_FILE is set
// and its host is not loopback-only (127.0.0.0/8, ::1, localhost), always with the default TLS options, and the check
// then asks over HTTPS as above; plain HTTP otherwise. The kubelet's own HTTPS request to the service listener may
// offer no hybrid post-quantum group, which that listener then refuses. Any other argument, a second one or the same
// one twice: a line on stderr and exit 1.
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { IMAGE_ROLE, setting } from './src/role.mjs';
import { adminServesTls, firstPublicHost, pinnedTlsOptions } from './src/tls-client.mjs';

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
const m = /^(?:\[?([^\]]*?)\]?:)?(\d{1,5})$/.exec(listen);
const configured = m?.[1] || undefined;
const wildcard = !configured || configured === '0.0.0.0' || configured === '::';
const host = wildcard ? '127.0.0.1' : configured;
const options = { host, port: Number(m?.[2] ?? (admin ? 8081 : 8080)), path: '/healthz', timeout: 4000, headers: { authorization: `Bearer ${token}` } };

// The service has a certificate: the service listener serves TLS, and the admin listener unless it is loopback-only.
const CERT_SETTING = setting('TLS_CERT_FILE');
const certFile = (process.env[CERT_SETTING] ?? '').trim();
let request = httpRequest;
if (certFile !== '' && (!admin || adminServesTls(configured, true))) {
  const name = firstPublicHost(process.env[setting('PUBLIC_HOSTS')]);
  if (name === '') fail(`${setting('PUBLIC_HOSTS')} is not set: the certificate is checked against its first host`);
  let cert;
  try {
    cert = readFileSync(certFile, 'utf8');
  } catch (err) {
    fail(`the file ${CERT_SETTING} names cannot be read (${typeof err?.code === 'string' ? err.code : 'error'})`);
  }
  // The trust store of this one request: the configured certificate file alone; the name: the first public host.
  try {
    Object.assign(options, pinnedTlsOptions(cert, name));
  } catch (err) {
    fail(`the file ${CERT_SETTING} names holds no certificate this check can trust (${typeof err?.code === 'string' ? err.code : 'error'})`);
  }
  request = httpsRequest;
}
const req = request(options, (res) => {
  res.resume();
  if (res.statusCode === 401) fail(`/healthz refused the health token of the file ${TOKEN_SETTING} names: it is not the running service's`);
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy());
req.on('error', () => fail());
req.end();
