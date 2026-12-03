// The image's HEALTHCHECK: GET /healthz on the service listener, exit 0 on 200 and 1 on anything else. It reads the port
// from RPA_CONTROL_SERVICE_LISTEN ([host:]port, default 8080) and asks the listener at 127.0.0.1, or at the host named.
// When RPA_CONTROL_TLS_CERT_FILE is set the listener serves TLS, and the check asks over HTTPS without checking the
// certificate: it talks to this process on its own address, and the certificate names the public host, not that one.
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const listen = process.env.RPA_CONTROL_SERVICE_LISTEN || '8080';
const tls = (process.env.RPA_CONTROL_TLS_CERT_FILE ?? '').trim() !== '';
const m = /^(?:\[?([^\]]*?)\]?:)?(\d{1,5})$/.exec(listen);
const wildcard = !m?.[1] || m[1] === '0.0.0.0' || m[1] === '::';
const host = wildcard ? '127.0.0.1' : m[1];
const options = { host, port: Number(m?.[2] ?? 8080), path: '/healthz', timeout: 4000 };
const request = tls ? httpsRequest : httpRequest;
const req = request(tls ? { ...options, rejectUnauthorized: false, agent: false } : options, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy());
req.on('error', () => process.exit(1));
req.end();
