// The two HTTP listeners of RPA Control and the helpers the legs share.
//
// The service listener takes machines and n8n workers; the admin listener, on another port with its own network
// rules, takes the console, the admin API and metrics. The service listener serves HTTPS and WSS itself when it is given
// a certificate and key (RPA_CONTROL_TLS_CERT_FILE and RPA_CONTROL_TLS_KEY_FILE: TLS 1.2 or later, Node's default
// cipher suites and key exchange groups, the TLS handshake within the request head's time limit; with
// RPA_CONTROL_TLS_POST_QUANTUM=require TLS 1.3 with a hybrid ML-KEM group only, config.mjs serviceTlsOptions), and plain
// HTTP otherwise, for a TLS proxy in front. The admin listener serves HTTPS with the same certificate and key when it is
// not loopback-only (server.mjs decides it, tls-client.mjs adminServesTls), always with the default options (TLS 1.2 or
// later, Node's groups, whatever TLS_POST_QUANTUM says, so that a scraper, an ingress controller and the health command
// connect in every mode), and plain HTTP otherwise. Which paths belong to which is fixed here, and a route for the
// other listener's paths cannot be registered (it throws), so an admin route can never be reached from the network the
// machines use, and the reverse. /healthz is on both. A replica that does not lead (leader.mjs) answers /healthz
// and /metrics, and every other route and upgrade with 503 not_leader and Retry-After: 1; on the admin listener it
// passes every other request on to the leader instead (admin-forward.mjs), and answers 503 not_leader only when it
// cannot.
//
// Paths are matched as written: no percent-decoding, no dot segments, no absolute-form request target. Answers are
// JSON ({ error, message }, the protocol's error shape). A `message` names only what the caller already knows: no
// path, query or header is echoed. A refusal before the body is read (404, 405, 413, 431) closes the connection, so a
// declared body is never read. Requests are logged by method, path (redacted), status and duration only, never a
// header or a query (see log.mjs); /healthz and /metrics are logged only when they fail, and their 401 for a missing or
// wrong token not here but by their check, at most once a minute (endpoint-tokens.mjs). Every answer carries
// Cache-Control: no-store, so no cache in between serves it to another client: the answer helpers (sendJson, sendError,
// refuseUpgrade) set it after the caller's headers, and a handler that writes its own head starts with it set.
//
// Limits (DEFAULT_LIMITS): the request head within 10 s, the whole request within 30 s, an idle keep-alive connection
// closed after 5 s, all checked every second; a head of at most 16 KiB and 100 header fields (more: 431, closed). The
// service listener holds at most a configured number of connections (RPA_CONTROL_SERVICE_MAX_CONNECTIONS); past it
// a new connection is closed at once. Within that number (connectionShares): machine control connections hold at most
// three quarters (the machine leg refuses the next), so that runs, claims and short requests always have room; and the
// last connections (64, or an eighth of the number when that is less) are kept for short requests such as /healthz,
// an add or a complete: while the listener's other connections fill all but those, a new upgrade of any kind is
// refused here with 429 too_many_connections and Retry-After, and a work queue claim that would wait is answered 429
// (queues.mjs). The count is the server's own (getConnections, the number maxConnections is checked against), so with
// TLS a connection counts from its first byte, its handshake included. Per-address limits are the legs' own, and
// address-limit.mjs's on refused credentials: a handler whose credential lookup was refused for its address (an error
// with code address_limited) is answered 429 rate_limited with Retry-After here. An upgraded connection has TCP
// keep-alive on (UPGRADED_KEEPALIVE_MS).
//
// The admin listener also runs the requests a replica that does not lead passed on (admin-forward.mjs) over in-memory
// connections (acceptInner). Those never go through a TLS handshake: with TLS they are handed to a plain HTTP server
// object that never listens and has the same handlers, routes and limits as the listener.
//
// The stop has two parts, so that the legs can close their upgraded sockets in between (server.mjs): drain(graceMs)
// takes no new connections and lets requests in progress finish, then closes the HTTP connections left; after the legs'
// closers, closeRemaining(waitMs) waits for the connections still open and destroys what is left.
import { createServer, STATUS_CODES, validateHeaderName, validateHeaderValue } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { ipv6Groups, normalizeIp } from './address.mjs';
import { serviceTlsOptions } from './config.mjs';
import { redact } from './log.mjs';
import { IMAGE_ROLE } from './role.mjs';

/**
 * Paths of the service listener: the machine leg, the worker leg, data channels, enrollment, queues, audit intake, the
 * machine list, the review list, the pools' capacity.
 */
const SERVICE_PATHS = ['/v1/machine', '/v1/connect', '/v1/data/', '/v1/enroll', '/v1/queues/', '/v1/items/', '/v1/audit', '/v1/machines', '/v1/review', '/v1/pools'];
/** Paths of the admin listener that must never be on the service listener: the admin API, metrics and the console. */
const ADMIN_PATHS = ['/v1/admin', '/metrics', '/console'];
/** On both listeners. */
const SHARED_PATHS = ['/healthz'];
/**
 * Successful answers on these paths are not logged (probes and scrapes every few seconds), nor their 401, which their
 * token's check logs at most once a minute (endpoint-tokens.mjs).
 */
const QUIET_PATHS = new Set(['/healthz', '/metrics']);
/** Answered by every replica; every other route and upgrade only by the replica that leads (leader.mjs). */
const ANY_REPLICA_PATHS = new Set(['/healthz', '/metrics']);
/** What a replica that does not lead answers: the protocol's not_leader, and when to try again. */
const NOT_LEADER_HEADERS = Object.freeze({ 'Retry-After': '1' });
/** When to try again after an upgrade refused because the listener keeps its last connections for short requests. */
const NO_ROOM_HEADERS = Object.freeze({ 'Retry-After': '1' });

/**
 * How the service listener's maxConnections are shared. machines: the machine control connections the machine leg
 * holds at most (three quarters, rounded down); reserve: the last connections, kept for short requests (64, or an
 * eighth rounded down when that is less). 6,144 and 64 for 8,192; 48 and 8 for 64, the smallest setting.
 */
export function connectionShares(maxConnections) {
  return Object.freeze({ machines: Math.floor((maxConnections * 3) / 4), reserve: Math.min(64, Math.floor(maxConnections / 8)) });
}

/** Whether path is one of the entries or below one ("/v1/admin" covers "/v1/admin/x"; "/v1/data/" covers "/v1/data/x"). */
const within = (path, entries) => entries.some((e) => path === e || path.startsWith(e.endsWith('/') ? e : `${e}/`));

/** A path a route may be registered on: "/" then segments of URL-safe characters, no empty, "." or ".." segment. */
const ROUTE_PATH = /^(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+)+\/?$|^\/$/;

/** The listeners' request limits. Tests pass shorter ones. */
export const DEFAULT_LIMITS = Object.freeze({
  headersTimeout: 10_000,
  requestTimeout: 30_000,
  keepAliveTimeout: 5_000,
  /** How often Node checks the two timeouts above; its own default of 30 s would let them run 30 s late. */
  connectionsCheckingInterval: 1_000,
  maxHeaderSize: 16 * 1024,
  maxHeaders: 100,
});
/**
 * TCP keep-alive on every upgraded connection (machine legs, worker legs, data channels), after this long idle. A peer
 * whose host vanished without closing (a crash, a lost network) is then noticed by the operating system's probes and
 * its connection closes, which ends what it held: a waiting place, or a data channel and the machine it reserved. A
 * joined data channel carries no pings of RPA Control, so this is what bounds it. A choice of RPA Control, not a value
 * of the protocol.
 */
export const UPGRADED_KEEPALIVE_MS = 15_000;
/** Statuses answered before the request body is read: the connection is closed instead of reading the body. */
const CLOSING_STATUSES = new Set([404, 405, 413, 431]);

const JSON_TYPE = 'application/json; charset=utf-8';
const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
/** Headers the answer helpers set themselves: a caller's header of the same name (in any case) is dropped. */
const FIXED_HEADERS = new Set(['cache-control', 'x-content-type-options', 'content-type', 'content-length', 'connection']);
/** A caller's headers without those the helpers set, so that no caller can make an answer cacheable. */
const callerHeaders = (headers) => Object.fromEntries(Object.entries(headers).filter(([name]) => !FIXED_HEADERS.has(name.toLowerCase())));

/** The listener's own messages for a role (role.mjs): those that name the service name the role's. */
export function httpMessages(role) {
  return Object.freeze({
    not_found: 'There is nothing at this path on this listener.',
    method_not_allowed: 'This path does not take this method.',
    too_large: 'The request head has too many fields.',
    internal_error: `${role.product} could not answer this request.`,
    not_leader: `This replica of ${role.product} does not lead: another replica leads, or this one cannot reach its database (its log says which); try again.`,
    too_many_connections: `${role.product} keeps its last connections (${role.settingsPrefix}SERVICE_MAX_CONNECTIONS) for short requests, and the others are in use; try again.`,
    address_limited: 'Too many requests from this address were refused for a credential that is not valid; try again later.',
  });
}
/** The image's (a listener uses those of the role it is created with). */
export const MESSAGES = httpMessages(IMAGE_ROLE);

/**
 * Writes a JSON answer. A HEAD request gets the headers only (Node drops the body). headers adds to the answer's own
 * (Retry-After, Allow); Cache-Control, Content-Type, Content-Length, Connection and X-Content-Type-Options are the
 * helper's and cannot be replaced.
 */
export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  const closing = CLOSING_STATUSES.has(status) ? { Connection: 'close' } : {};
  res.writeHead(status, { ...callerHeaders(headers), ...BASE_HEADERS, 'Content-Type': JSON_TYPE, 'Content-Length': Buffer.byteLength(text), ...closing });
  res.end(text);
}

/** An error answer in the protocol's shape: { error: code, message }. */
export function sendError(res, status, code, message = MESSAGES[code] ?? '', headers = {}) {
  sendJson(res, status, { error: code, message }, headers);
}

/**
 * Refuses a WebSocket upgrade with an HTTP answer in the protocol's error shape and closes the connection. For the
 * legs: 429 rate_limited and too_many_connections, 503 not_leader (each with Retry-After), 401, 403. headers as for
 * sendJson: the helper's own cannot be replaced.
 * @param {import('node:net').Socket} socket
 */
export function refuseUpgrade(socket, status, code, message = MESSAGES[code] ?? '', headers = {}) {
  if (!Number.isInteger(status) || status < 400 || status > 599) throw new TypeError('refuseUpgrade takes a 4xx or 5xx status');
  const body = JSON.stringify({ error: code, message });
  const lines = [`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}`];
  const all = { ...callerHeaders(headers), ...BASE_HEADERS, 'Content-Type': JSON_TYPE, 'Content-Length': Buffer.byteLength(body), Connection: 'close' };
  for (const [k, v] of Object.entries(all)) {
    // Throws on a name or value with CR, LF, NUL or another character a header cannot hold: no answer splitting.
    validateHeaderName(k);
    validateHeaderValue(k, String(v));
    lines.push(`${k}: ${v}`);
  }
  socket.on('error', () => {});
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`, () => socket.destroy());
}

// ---- Client addresses ----

/** One X-Forwarded-For hop: an address, optionally with a port ("1.2.3.4:5", "[2001:db8::1]:443"). */
function forwardedHop(text) {
  const t = text.trim();
  const v6 = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(t);
  if (v6) return isIP(v6[1]) === 6 ? normalizeIp(v6[1]) : undefined;
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(t);
  if (v4) return normalizeIp(v4[1]);
  return normalizeIp(t);
}

/** The trusted proxies of the TRUSTED_PROXIES setting (addresses and CIDR ranges, as config.mjs checked them). */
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

/**
 * The key a per-address limit counts under: an IPv4 address as it is (an IPv4-mapped IPv6 address in any spelling as
 * its IPv4 address), an IPv6 address by its /64.
 */
export function addressBucket(address) {
  const ip = normalizeIp(address) ?? address;
  if (isIP(ip) === 4) return ip;
  const groups = ipv6Groups(ip);
  if (groups === undefined) return ip;
  return `${groups.slice(0, 4).map((h) => h.toString(16)).join(':')}::/64`;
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
 * connections() resolves to the connections open on the listener (the server's own count; /metrics shows it). With
 * maxConnections: `shares` (connectionShares) and `crowded()`, which resolves to whether the listener's
 * connections besides the caller's own fill all but the reserve; an upgrade is then refused 429 too_many_connections
 * with Retry-After before its handler runs. Without maxConnections, `shares` is undefined and crowded() resolves false.
 * While `leading()` is false, every route and upgrade but /healthz and /metrics is answered 503 not_leader with
 * Retry-After: 1 before its handler runs (after 404, 405 and 431, which do not depend on the replica); a handler whose
 * write is refused because the replica stopped leading meanwhile (an error with code not_leader) gets the same answer.
 * @param {'service' | 'admin'} kind
 * @param {{ log: ReturnType<import('./log.mjs').createLogger>, proxies: BlockList, limits?: Partial<typeof DEFAULT_LIMITS>,
 *   maxConnections?: number, tls?: { cert: string, key: string, postQuantum?: 'prefer' | 'require' }, leading?: () => boolean,
 *   forwarding?: ReturnType<typeof import('./admin-forward.mjs').createAdminForwarding>, role?: typeof IMAGE_ROLE }} options
 *   role: the service's (config.role), whose name the listener's messages give (the image's unless given); maxConnections:
 *   none when absent; tls: the certificate chain and key (config.tls), HTTPS and WSS instead of plain HTTP (the
 *   service listener with the options of its TLS_POST_QUANTUM mode, the admin listener with the default ones); leading: whether this replica leads (leader.mjs isLeader; default: always); forwarding: the admin
 *   listener's, which then passes requests on to the leader instead of answering 503 not_leader
 */
export function createListener(kind, { log, proxies, limits: limitOptions = {}, maxConnections, tls, leading = () => true, forwarding, role = IMAGE_ROLE }) {
  const limits = { ...DEFAULT_LIMITS, ...limitOptions };
  const texts = httpMessages(role);
  if (kind !== 'service' && kind !== 'admin') throw new TypeError(`unknown listener ${kind}`);
  if (forwarding !== undefined && kind !== 'admin') throw new TypeError('only the admin listener passes requests on to the leader');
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

  const httpOptions = {
    headersTimeout: limits.headersTimeout,
    requestTimeout: limits.requestTimeout,
    keepAliveTimeout: limits.keepAliveTimeout,
    connectionsCheckingInterval: limits.connectionsCheckingInterval,
    maxHeaderSize: limits.maxHeaderSize,
  };
  // A TLS handshake that has not finished within the request head's limit is dropped (Node's own default is 120 s).
  // TLS_POST_QUANTUM is the service listener's alone: the admin listener always has the default options.
  const server = tls
    ? createHttpsServer({ ...httpOptions, cert: tls.cert, key: tls.key, ...serviceTlsOptions(kind === 'service' ? tls.postQuantum : undefined), handshakeTimeout: limits.headersTimeout })
    : createServer(httpOptions);
  // The admin listener's in-memory connections (acceptInner): with TLS a plain HTTP server that never listens, with the
  // same handlers below; without TLS the listener's own server, which takes them as it takes any connection.
  const inner = kind !== 'admin' ? undefined : tls ? createServer(httpOptions) : server;
  const servers = inner === undefined || inner === server ? [server] : [server, inner];
  // Node's own header count limit drops or refuses extra fields depending on the version; with it off, every field is
  // kept (the head is still at most maxHeaderSize) and the count is checked below the same way on every version.
  for (const s of servers) s.maxHeadersCount = 0;
  if (maxConnections !== undefined) server.maxConnections = maxConnections;
  const shares = maxConnections === undefined ? undefined : connectionShares(maxConnections);
  const tooManyHeaders = (req) => req.rawHeaders.length > 2 * limits.maxHeaders;

  /**
   * The connections open on this listener: the server's own count (the one maxConnections is checked against: every
   * accepted TCP connection, a TLS one from before its handshake), read without a lookup of any kind; getConnections
   * answers on the next tick. undefined when it cannot be read.
   * @returns {Promise<number | undefined>}
   */
  function connections() {
    return new Promise((resolve) => {
      server.getConnections((err, count) => resolve(!err && Number.isInteger(count) && count >= 0 ? count : undefined));
    });
  }

  /**
   * Whether the connections other than the caller's own are at or above maxConnections - reserve (connections()). A
   * count that cannot be read is taken as crowded.
   * @returns {Promise<boolean>}
   */
  async function crowded() {
    if (shares === undefined) return false;
    const count = await connections();
    return count === undefined || count > maxConnections - shares.reserve;
  }

  // Every connection, and those still speaking HTTP (an upgraded socket leaves that set: it is its leg's). With TLS these
  // are the TLS sockets once their handshake is done, the sockets the requests and upgrades come on; a connection still
  // in its handshake is in neither set and is dropped by the handshake's own time limit.
  const sockets = new Set();
  const httpSockets = new Set();
  let draining = false;
  let socketClosed;
  const tracked = (socket) => {
    sockets.add(socket);
    httpSockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
      httpSockets.delete(socket);
      socketClosed?.();
    });
  };
  server.on(tls ? 'secureConnection' : 'connection', tracked);
  if (inner !== undefined && inner !== server) inner.on('connection', tracked);

  const onRequest = (req, res) => {
    const started = process.hrtime.bigint();
    const path = targetPath(req.url);
    res.setHeader('Cache-Control', 'no-store');
    res.on('finish', () => {
      // During the stop a keep-alive connection is closed once its answer is out.
      if (draining) setImmediate(() => server.closeIdleConnections());
      if ((res.statusCode < 400 || res.statusCode === 401) && QUIET_PATHS.has(path)) return;
      log.info('request', {
        listener: kind,
        method: req.method,
        path: loggedPath(path),
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
      });
    });
    if (tooManyHeaders(req)) return sendError(res, 431, 'too_large');
    const methods = path === undefined ? undefined : exact.get(path) ?? prefixes.find((x) => path.startsWith(x.prefix))?.methods;
    if (!methods) return sendError(res, 404, 'not_found');
    const handler = methods.get(req.method);
    if (!handler) return sendError(res, 405, 'method_not_allowed', undefined, { Allow: [...methods.keys()].join(', ') });
    const notLeader = () => {
      // The body is not read: the connection is closed after the answer.
      res.shouldKeepAlive = false;
      sendError(res, 503, 'not_leader', texts.not_leader, NOT_LEADER_HEADERS);
    };
    const ctx = context(req, path, req.url);
    ctx.json = (status, body, headers) => sendJson(res, status, body, headers);
    ctx.error = (status, code, message, headers) => sendError(res, status, code, message ?? texts[code] ?? '', headers);
    const failed = (err) => {
      if (err?.code === 'not_leader' && !res.headersSent) return notLeader();
      // A credential lookup refused because the address is over its limit (address-limit.mjs AddressLimited).
      if (err?.code === 'address_limited' && !res.headersSent) {
        return sendError(res, 429, 'rate_limited', texts.address_limited, { 'Retry-After': String(err.retryAfter ?? 1) });
      }
      log.error('request failed', { listener: kind, method: req.method, path: loggedPath(path), error: err });
      if (!res.headersSent) sendError(res, 500, 'internal_error', texts.internal_error);
      else res.destroy();
      return undefined;
    };
    const run = () => {
      try {
        const result = handler(req, res, ctx);
        if (result && typeof result.then === 'function') result.then(undefined, failed);
      } catch (err) {
        failed(err);
      }
    };
    if (ANY_REPLICA_PATHS.has(path)) return run();
    // The admin listener passes requests on to the leader (admin-forward.mjs); the service listener does not.
    if (forwarding?.applies(req, leading())) return forwarding.handle(req, res, ctx, { leading, run, notLeader }).then(undefined, failed);
    if (!leading()) return notLeader();
    return run();
  };

  const onUpgrade = (req, socket, head) => {
    httpSockets.delete(socket);
    socket.on('error', () => {});
    socket.setKeepAlive(true, UPGRADED_KEEPALIVE_MS);
    const path = targetPath(req.url);
    if (tooManyHeaders(req)) {
      log.info('upgrade refused', { listener: kind, path: loggedPath(path), status: 431 });
      return refuseUpgrade(socket, 431, 'too_large');
    }
    const handler = path === undefined ? undefined : upgradesExact.get(path) ?? upgradesPrefix.find((x) => path.startsWith(x.prefix))?.handler;
    if (!handler) {
      log.info('upgrade refused', { listener: kind, path: loggedPath(path), status: 404 });
      return refuseUpgrade(socket, 404, 'not_found');
    }
    if (req.method !== 'GET') {
      log.info('upgrade refused', { listener: kind, path: loggedPath(path), status: 405 });
      return refuseUpgrade(socket, 405, 'method_not_allowed', undefined, { Allow: 'GET' });
    }
    if (!leading()) {
      log.info('upgrade refused', { listener: kind, path: loggedPath(path), status: 503, error: 'not_leader' });
      return refuseUpgrade(socket, 503, 'not_leader', texts.not_leader, NOT_LEADER_HEADERS);
    }
    const accept = () => {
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
    };
    if (shares === undefined) return accept();
    // An upgraded connection stays open: none takes the last connections, which are kept for short requests.
    return crowded().then((full) => {
      if (!full) return accept();
      log.info('upgrade refused', { listener: kind, path: loggedPath(path), status: 429, error: 'too_many_connections' });
      return refuseUpgrade(socket, 429, 'too_many_connections', texts.too_many_connections, NO_ROOM_HEADERS);
    });
  };

  // A request the parser refuses. Its raw bytes (err.rawPacket) can hold an Authorization header: only the code is
  // logged, and the answer is a bare status.
  const onClientError = (err, socket) => {
    if (err.code === 'ECONNRESET' || !socket.writable) {
      socket.destroy();
      return;
    }
    const status = err.code === 'HPE_HEADER_OVERFLOW' ? 431 : err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
    log.info('bad request', { listener: kind, status, code: typeof err.code === 'string' ? err.code : 'error' });
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
  };

  for (const s of servers) {
    s.on('request', onRequest);
    s.on('upgrade', onUpgrade);
    s.on('clientError', onClientError);
  }

  /**
   * Runs an in-memory connection (admin-forward.mjs: a request passed on by a replica that does not lead) on this
   * listener's handlers, never through a TLS handshake. The admin listener's only.
   * @param {import('node:stream').Duplex} socket
   */
  function acceptInner(socket) {
    if (inner === undefined) throw new TypeError('only the admin listener runs requests passed on to the leader');
    inner.emit('connection', socket);
  }

  /** Resolves once `set` is empty (checked on every closed socket) or after ms, whichever is first. */
  function emptied(set, ms) {
    if (set.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        socketClosed = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      socketClosed = () => set.size === 0 && done();
    });
  }

  /**
   * The stop, first part: takes no new connections, closes idle keep-alive connections at once and the others once
   * their answer is out, waits up to graceMs for them, then closes every HTTP connection left. Upgraded sockets are not
   * touched.
   */
  async function drain(graceMs) {
    draining = true;
    if (server.listening) server.close();
    for (const s of servers) s.closeIdleConnections();
    await emptied(httpSockets, graceMs);
    for (const s of servers) s.closeAllConnections();
    for (const s of httpSockets) s.destroy();
  }

  /** The stop, last part: waits up to waitMs for the connections still open, then destroys what is left. */
  async function closeRemaining(waitMs) {
    await emptied(sockets, waitMs);
    for (const s of sockets) s.destroy();
  }

  /**
   * Every route and upgrade registered on this listener: { method, path } or { method, prefix }, with upgrade: true for
   * an upgrade (GET). For the test that every one of them refuses a caller without a credential.
   */
  function routes() {
    const out = [];
    for (const [path, methods] of exact) for (const method of methods.keys()) out.push({ method, path });
    for (const { prefix, methods } of prefixes) for (const method of methods.keys()) out.push({ method, prefix });
    for (const path of upgradesExact.keys()) out.push({ method: 'GET', path, upgrade: true });
    for (const { prefix } of upgradesPrefix) out.push({ method: 'GET', prefix, upgrade: true });
    return out;
  }

  return { kind, server, route, upgrade, limits, drain, closeRemaining, shares, crowded, connections, routes, acceptInner, tls: tls !== undefined };
}
