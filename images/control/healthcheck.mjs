// The image's HEALTHCHECK: GET /healthz on the service listener, exit 0 on 200 and 1 on anything else. It reads the port
// from RPA_CONTROL_SERVICE_LISTEN ([host:]port, default 8080) and asks the listener at 127.0.0.1, or at the host named.
import { request } from 'node:http';

const listen = process.env.RPA_CONTROL_SERVICE_LISTEN || '8080';
const m = /^(?:\[?([^\]]*?)\]?:)?(\d{1,5})$/.exec(listen);
const wildcard = !m?.[1] || m[1] === '0.0.0.0' || m[1] === '::';
const host = wildcard ? '127.0.0.1' : m[1];
const req = request({ host, port: Number(m?.[2] ?? 8080), path: '/healthz', timeout: 4000 }, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy());
req.on('error', () => process.exit(1));
req.end();
