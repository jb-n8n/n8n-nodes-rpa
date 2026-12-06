// The rpa-browser image's health command: GET /healthz on the gate's session port with the health token, exit 0 on 200
// and 1 on anything else. It prints nothing, and nothing of the token. The image's HEALTHCHECK, the Helm chart's
// readiness probe and the ECS task's container health check run it inside the container, with the container's settings:
// - BROWSER_GATE_HEALTH_TOKEN_FILE (default /tmp/rpa-browser/health-token): the file the gate writes its health token to
//   at start. Not there yet (the gate is still starting) or not a health token: exit 1 at once.
// - BROWSER_GATE_PORT (default 3000) and BROWSER_GATE_HOST: the gate is asked at 127.0.0.1, or at the one address
//   BROWSER_GATE_HOST names when that is not a wildcard.
// - BROWSER_GATE_TLS_CERT_FILE: when set, the gate serves TLS and the check asks over HTTPS, trusting that certificate
//   file alone (the name is not checked: the certificate is the pin), so the token goes to no other server.
// The whole check ends within 4 s: the gate itself waits at most 1 s for the run-server.
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createSecureContext } from 'node:tls';
import { DEFAULT_HEALTH_TOKEN_FILE } from './gate.mjs';

const LIMIT_MS = 4000;
const fail = () => process.exit(1);
setTimeout(fail, LIMIT_MS).unref();

let token = '';
try {
  token = readFileSync((process.env.BROWSER_GATE_HEALTH_TOKEN_FILE ?? '').trim() || DEFAULT_HEALTH_TOKEN_FILE, 'utf8').trim();
} catch {
  fail();
}
if (!/^rpa_ht_[A-Za-z0-9_-]{43}$/.test(token)) fail();

const bound = (process.env.BROWSER_GATE_HOST ?? '').trim();
const host = bound === '' || bound === '0.0.0.0' || bound === '::' ? '127.0.0.1' : bound;
const port = Number((process.env.BROWSER_GATE_PORT ?? '').trim() || '3000');
const options = { host, port, path: '/healthz', agent: false, timeout: LIMIT_MS, headers: { authorization: `Bearer ${token}` } };
token = '';

let request = httpRequest;
const certFile = (process.env.BROWSER_GATE_TLS_CERT_FILE ?? '').trim();
if (certFile !== '') {
  try {
    // The trust store of this one request: the gate's certificate file alone.
    options.secureContext = createSecureContext({ ca: readFileSync(certFile, 'utf8'), allowPartialTrustChain: true });
  } catch {
    fail();
  }
  options.checkServerIdentity = () => undefined;
  request = httpsRequest;
}
const req = request(options, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy());
req.on('error', fail);
req.end();
