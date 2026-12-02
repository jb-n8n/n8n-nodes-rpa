// The two HTTP listeners of RPA Control and the helpers the legs share.
//
// The service listener takes machines and n8n workers; the admin listener, on another port with its own network
// rules, takes the console, the admin API and metrics. Which paths belong to which is fixed here, and a route for the
// other listener's paths cannot be registered (it throws), so an admin route can never be reached from the network
// the machines use, and the reverse. /healthz is on both.
//
// Paths are matched as written: no percent-decoding, no dot segments, no absolute-form request target. Answers are
// JSON ({ error, message }, the protocol's error shape). A `message` names only what the caller already knows: no
// path, query or header is echoed. Requests are logged by method, path (redacted), status and duration only, never
// a header or a query (see log.mjs); /healthz and /metrics are logged only when they fail.
import { createServer, STATUS_CODES } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { redact } from './log.mjs';

/** Paths of the service listener: the machine leg, the worker leg, data channels, enrollment, queues, audit intake. */
const SERVICE_PATHS = ['/v1/machine', '/v1/connect', '/v1/data/', '/v1/enroll', '/v1/queues/', '/v1/items/', '/v1/audit'];
/** Paths of the admin listener that must never be on the service listener. The console's own paths are admin too. */
const ADMIN_PATHS = ['/v1/admin', '/metrics'];
/** On both listeners. */
const SHARED_PATHS = ['/healthz'];
/** Successful answers on these paths are not logged (probes and scrapes every few seconds). */
const QUIET_PATHS = new Set(['/healthz', '/metrics']);

/** Whether path is one of the entries or below one ("/v1/admin" covers "/v1/admin/x"; "/v1/data/" covers "/v1/data/x"). */
const within = (path, entries) => entries.some((e) => path === e || path.startsWith(e.endsWith('/') ? e : `${e}/`));

/** A path a route may be registered on: "/" then segments of URL-safe characters, no empty, "." or ".." segment. */
const ROUTE_PATH = /^(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+)+\/?$|^\/$/;

export const MAX_HEADER_BYTES = 16 * 1024;
const SERVER_OPTIONS = {
  // The whole request head within 10 s, the whole request within 30 s; idle keep-alive connections close after 5 s.
  headersTimeout: 10_000,
  requestTimeout: 30_000,
  keepAliveTimeout: 5_000,
  maxHeaderSize: MAX_HEADER_BYTES,
};

const JSON_TYPE = 'application/json; charset=utf-8';
const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export const MESSAGES = Object.freeze({
  not_found: 'There is nothing at this path on this listener.',
  method_not_allowed: 'This path does not take this method.',
  internal_error: 'RPA Control could not answer this request.',
});

/** Writes a JSON answer. A HEAD request gets the headers only (Node drops the body). */
export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': JSON_TYPE, 'Content-Length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

/** An error answer in the protocol's shape: { error: code, message }. */
export function sendError(res, status, code, message = MESSAGES[code] ?? '', headers = {}) {
  sendJson(res, status, { error: code, message }, headers);
}

/**
 * Refuses a WebSocket upgrade with an HTTP answer in the protocol's error shape and closes the connection. For the
 * legs: 429 rate_limited and too_many_connections, 503 not_leader (each with Retry-After), 401, 403.
 * @param {import('node:net').Socket} socket
 */
export function refuseUpgrade(socket, status, code, message = MESSAGES[code] ?? '', headers = {}) {
  const body = JSON.stringify({ error: code, message });
  const lines = [`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}`];
  const all = { ...BASE_HEADERS, 'Content-Type': JSON_TYPE, 'Content-Length': Buffer.byteLength(body), ...headers, Connection: 'close' };
  for (const [k, v] of Object.entries(all)) lines.push(`${k}: ${v}`);
  socket.on('error', () => {});
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`, () => socket.destroy());
}

// ---- Client addresses ----

/** An address without the IPv4-mapped IPv6 form, or undefined when it is not an IP address. */
function normalizeIp(text) {
  if (typeof text !== 'string') return undefined;
  const t = text.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(t);
  if (mapped && isIP(mapped[1]) === 4) return mapped[1];
  return isIP(t) ? t.toLowerCase() : undefined;
}

/** One X-Forwarded-For hop: an address, optionally with a port ("1.2.3.4:5", "[2001:db8::1]:443"). */
function forwardedHop(text) {
  const t = text.trim();
  const v6 = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(t);
  if (v6) return isIP(v6[1]) === 6 ? normalizeIp(v6[1]) : undefined;
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(t);
  if (v4) return normalizeIp(v4[1]);
  return normalizeIp(t);
}

/** The trusted proxies of RPA_CONTROL_TRUSTED_PROXIES (addresses and CIDR ranges, as config.mjs checked them). */
export function proxyList(entries) {
  const list = new BlockList();
  for (const entry of entries) {
    const [address, bits] = entry.split('/');
    const ip = normalizeIp(address);
    const type = isIP(ip) === 6 ? 'ipv6' : 'ipv4';
    if (bits === undefined) list.addAddress(ip, type);
    else list.addSubnet(ip, Number(bits), type);
  }
  return list;
}

const trusted = (list, ip) => ip !== undefined && list.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

/**
 * The address the per-address limits count for a request. The connection's own address, unless it is a trusted
 * proxy: then X-Forwarded-For is read from the right, past every hop a trusted proxy added, and the first address no
 * trusted proxy wrote is the client's. What a client wrote into the header itself (the hops further left) is never
 * used. A hop that is not an address stops the walk at the last trusted one. 'unknown' when the socket has closed.
 */
export function clientAddress(req, proxies) {
  const peer = normalizeIp(req.socket?.remoteAddress);
  if (peer === undefined) return 'unknown';
  if (!trusted(proxies, peer)) return peer;
  const header = req.headers['x-forwarded-for'];
  if (typeof header !== 'string' || header.trim() === '') return peer;
  const hops = header.split(',');
  let last = peer;
  for (let i = hops.length - 1; i >= 0; i--) {
    const ip = forwardedHop(hops[i]);
    if (ip === undefined) return last;
    if (!trusted(proxies, ip)) return ip;
    last = ip;
  }
  return last;
}

/** The key a per-address limit counts under: an IPv4 address as it is, an IPv6 address by its /64. */
export function addressBucket(ip) {
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6) return ip;
  let text = ip.toLowerCase().replace(/%.*$/, '');
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4[1].split('.').map(Number);
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const headParts = head === '' ? [] : head.split(':');
  const tailParts = tail === undefined || tail === '' ? [] : tail.split(':');
  const parts = tail === undefined ? headParts : [...headParts, ...Array(8 - headParts.length - tailParts.length).fill('0'), ...tailParts];
  return `${parts.slice(0, 4).map((h) => parseInt(h, 16).toString(16)).join(':')}::/64`;
}

/** Whether a worker sent a policy hash (X-RPA-Policy-Hash). Only presence is checked: the hash is declared, not verified. */
export function policyHashPresent(req) {
  const h = req.headers['x-rpa-policy-hash'];
  return typeof h === 'string' && h.trim() !== '';
}

// ---- The listeners ----

/** The path of a request target, or undefined for a target that is not origin-form ("/..."). */
function targetPath(url) {
  if (typeof url !== 'string' || !url.startsWith('/')) return undefined;
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

/** The path as it may appear in a log line: redacted and cut. */
const loggedPath = (path) => redact(path === undefined ? '(not a path)' : path.length > 256 ? `${path.slice(0, 256)}...` : path);

/**
 * One listener: an http.Server with a route table that accepts only this listener's paths.
 * - route(method, path | { prefix }, handler): handler(req, res, ctx); a GET route also answers HEAD. ctx has path,
 *   query (URLSearchParams of the raw query), address (clientAddress), json(status, body, headers) and
 *   error(status, code, message?, headers).
 * - upgrade(path | { prefix }, handler): handler(req, socket, head, ctx) for a WebSocket upgrade (GET only); ctx has
 *   path, query, address. Upgrades to other paths are refused with 404.
 * Throws at registration for a path of the other listener, a malformed path or a route registered twice.
 * @param {'service' | 'admin'} kind
 * @param {{ log: ReturnType<import('./log.mjs').createLogger>, proxies: BlockList }} options
 */
export function createListener(kind, { log, proxies }) {
  if (kind !== 'service' && kind !== 'admin') throw new TypeError(`unknown listener ${kind}`);
  /** @type {Map<string, Map<string, Function>>} exact path -> method -> handler */
  const exact = new Map();
  /** @type {{prefix: string, methods: Map<string, Function>}[]} longest first */
  const prefixes = [];
  const upgradesExact = new Map();
  const upgradesPrefix = [];

  function checkPath(where) {
    const p = typeof where === 'string' ? where : where?.prefix;
    const isPrefix = typeof where !== 'string';
    if (typeof p !== 'string' || !ROUTE_PATH.test(p) || p.includes('//') || (isPrefix && !p.endsWith('/'))) {
      throw new TypeError(`${JSON.stringify(p)} is not a path a route can have (a prefix ends with "/")`);
    }
    if (kind === 'service' && within(p, ADMIN_PATHS)) throw new Error(`${p} is a path of the admin listener, not the service listener`);
    if (kind === 'admin' && within(p, SERVICE_PATHS)) throw new Error(`${p} is a path of the service listener, not the admin listener`);
    if (kind === 'service' && !within(p, SERVICE_PATHS) && !SHARED_PATHS.includes(p)) {
      throw new Error(`${p} is not a path of the service listener (${SERVICE_PATHS.join(', ')})`);
    }
    return { p, isPrefix };
  }

  function route(method, where, handler) {
    if (!/^[A-Z]+$/.test(method)) throw new TypeError(`invalid method ${method}`);
    const { p, isPrefix } = checkPath(where);
    let methods;
    if (isPrefix) {
      methods = prefixes.find((x) => x.prefix === p)?.methods;
      if (!methods) {
        methods = new Map();
        prefixes.push({ prefix: p, methods });
        prefixes.sort((a, b) => b.prefix.length - a.prefix.length);
      }
    } else {
      methods = exact.get(p) ?? new Map();
      exact.set(p, methods);
    }
    if (methods.has(method)) throw new Error(`${method} ${p} is already a route of the ${kind} listener`);
    methods.set(method, handler);
    if (method === 'GET' && !methods.has('HEAD')) methods.set('HEAD', handler);
  }

  function upgrade(where, handler) {
    const { p, isPrefix } = checkPath(where);
    if (isPrefix) {
      if (upgradesPrefix.some((x) => x.prefix === p)) throw new Error(`upgrade ${p} is already a route of the ${kind} listener`);
      upgradesPrefix.push({ prefix: p, handler });
      upgradesPrefix.sort((a, b) => b.prefix.length - a.prefix.length);
    } else {
      if (upgradesExact.has(p)) throw new Error(`upgrade ${p} is already a route of the ${kind} listener`);
      upgradesExact.set(p, handler);
    }
  }

  function context(req, path, url) {
    const q = url.indexOf('?');
    let query;
    return {
      path,
      get query() {
        query ??= new URLSearchParams(q === -1 ? '' : url.slice(q + 1));
        return query;
      },
      address: clientAddress(req, proxies),
    };
  }

  const server = createServer(SERVER_OPTIONS);
  server.maxHeadersCount = 100;

  server.on('request', (req, res) => {
    const started = process.hrtime.bigint();
    const path = targetPath(req.url);
    res.on('finish', () => {
      if (res.statusCode < 400 && QUIET_PATHS.has(path)) return;
      log.info('request', {
        listener: kind,
        method: req.method,
        path: loggedPath(path),
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
      });
    });
    const methods = path === undefined ? undefined : exact.get(path) ?? prefixes.find((x) => path.startsWith(x.prefix))?.methods;
    if (!methods) return sendError(res, 404, 'not_found');
    const handler = methods.get(req.method);
    if (!handler) return sendError(res, 405, 'method_not_allowed', undefined, { Allow: [...methods.keys()].join(', ') });
    const ctx = context(req, path, req.url);
    ctx.json = (status, body, headers) => sendJson(res, status, body, headers);
    ctx.error = (status, code, message, headers) => sendError(res, status, code, message, headers);
    const failed = (err) => {
      log.error('request failed', { listener: kind, method: req.method, path: loggedPath(path), error: err });
      if (!res.headersSent) sendError(res, 500, 'internal_error');
      else res.destroy();
    };
    try {
      const result = handler(req, res, ctx);
      if (result && typeof result.then === 'function') result.then(undefined, failed);
    } catch (err) {
      failed(err);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const path = targetPath(req.url);
    const handler = path === undefined ? undefined : upgradesExact.get(path) ?? upgradesPrefix.find((x) => path.startsWith(x.prefix))?.handler;
    if (!handler) {
      log.info('upgrade refused', { listener: kind, path: loggedPath(path), status: 404 });
      return refuseUpgrade(socket, 404, 'not_found');
    }
    if (req.method !== 'GET') {
      log.info('upgrade refused', { listener: kind, path: loggedPath(path), status: 405 });
      return refuseUpgrade(socket, 405, 'method_not_allowed', undefined, { Allow: 'GET' });
    }
    try {
      const result = handler(req, socket, head, context(req, path, req.url));
      if (result && typeof result.then === 'function') {
        result.then(undefined, (err) => {
          log.error('upgrade failed', { listener: kind, path: loggedPath(path), error: err });
          socket.destroy();
        });
      }
    } catch (err) {
      log.error('upgrade failed', { listener: kind, path: loggedPath(path), error: err });
      socket.destroy();
    }
  });

  // A request the parser refuses. Its raw bytes (err.rawPacket) can hold an Authorization header: only the code is
  // logged, and the answer is a bare status.
  server.on('clientError', (err, socket) => {
    if (err.code === 'ECONNRESET' || !socket.writable) {
      socket.destroy();
      return;
    }
    const status = err.code === 'HPE_HEADER_OVERFLOW' ? 431 : err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
    log.info('bad request', { listener: kind, status, code: typeof err.code === 'string' ? err.code : 'error' });
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
  });

  return { kind, server, route, upgrade };
}
