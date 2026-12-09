// Bearer-token gate in front of a Playwright run-server. No dependencies.
// The run-server listens on 127.0.0.1 inside its container, on a random path generated at container start; only
// this gate is reachable on the compose network. A WebSocket upgrade is forwarded byte for byte, to that path, only
// when it carries "Authorization: Bearer <token>", asks for no launch option outside a short allowlist, asks for no
// browser but Chromium and does not ask the browser to use the client's network. Everything else is refused. The path
// is never logged or echoed.
// A gate created with default launch options (the browser host's { headless: false }; the gate's own main block sets
// none) replays the client's launch options over those defaults, in one header it writes itself.
//
// Every answer needs a credential, and each credential opens one thing: the token opens sessions, the health token
// opens GET /healthz, the metrics token opens GET /metrics. Without the right one a caller gets a refusal (401, or 404
// for a path the gate does not serve) that says nothing of the gate's state.
//
// As a scalable browser service, each replica takes at most maxSessions sessions at a time and answers the rest
// 503 + "X-RPA-Browser: busy" (the engine waits and retries); GET /healthz reports whether this replica should get new
// sessions; Prometheus metrics (session counts and refusals only, never a header, path or token) are on their own port;
// on SIGTERM the gate drains: it refuses new sessions (503 "draining", /healthz 503) and exits once the open ones end
// or the drain time passes. On Amazon ECS it can also keep its task protected from scale-in while sessions are open and
// print CloudWatch EMF metrics (ecs.mjs; both off by default).
//
// Health: at start the main block makes a random health token (rpa_ht_ and 32 random bytes in base64url) and writes it
// to BROWSER_GATE_HEALTH_TOKEN_FILE (default /tmp/rpa-browser/health-token: /tmp is writable wherever the image runs),
// in a folder for this user only (0700), as a file for this user only (0600), under a temporary name first, then
// renamed. The file is removed at a clean stop. Nobody sets or stores this token; healthcheck.mjs, the image's health
// command, reads the file and sends it. GET and HEAD /healthz without it get 401 in every state.
//
// Metrics: off unless BROWSER_GATE_METRICS_TOKEN_FILE names a file of one or two lines (two for a rotation without a
// gap), each rpa_mt_ and at least 43 base64url characters. Only their SHA-256 hashes are kept. Without it the metrics
// port is not opened, whatever BROWSER_GATE_METRICS_PORT says. With it GET and HEAD /metrics need one of the tokens.
//
// Where no container network or load balancer stands in front of it, the gate can serve TLS itself from a key and a
// certificate file, read its token from a file instead of the environment, and listen on one address only
// (BROWSER_GATE_TLS_KEY_FILE and BROWSER_GATE_TLS_CERT_FILE, BROWSER_GATE_TOKEN_FILE, BROWSER_GATE_HOST; all unset by
// default). With TLS on, the metrics port serves TLS too, with the same key and certificate. It listens on the address
// BROWSER_GATE_HOST names, with or without TLS, unless BROWSER_GATE_METRICS_HOST names another.
//
// With BROWSER_GATE_REQUIRE_POLICY=1 the gate also refuses (403) an authorised upgrade that carries no policy hash
// (X-RPA-Policy-Hash, 64 lowercase hex digits): the RPA node sends the SHA-256 of the instance policy it runs under, so
// an n8n process started without a policy reaches no browser. The hash is declared by the caller, not verified, and is
// not a secret: it does not authenticate anybody (the token and TLS do). The gate logs neither the hash nor the token.
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect } from 'node:net';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVICE_NAME_RULE, protectionMinutes, startEmf, taskProtection, validAgentUri, validServiceName } from './ecs.mjs';

export const MIN_TOKEN_LENGTH = 32;
/** Characters of the random run-server path after the leading "/" (32 hex characters = 128 bits). */
export const MIN_UPSTREAM_PATH_SECRET = 32;
/**
 * The only launch options a client may send (x-playwright-launch-options header or launch-options query), with the
 * value type each must have. executablePath, args, ignoreDefaultArgs, env, proxy and the rest are refused: the
 * run-server drops some of them on its own, but the gate does not rely on that.
 */
const LAUNCH_OPTION_CHECKS = {
  headless: (v) => typeof v === 'boolean',
  timeout: (v) => Number.isFinite(v) && v >= 0,
  slowMo: (v) => Number.isFinite(v) && v >= 0,
};
export const ALLOWED_LAUNCH_OPTIONS = Object.freeze(Object.keys(LAUNCH_OPTION_CHECKS));
/** Whether one [name, value] of a launch-options object passes the allowlist. */
const allowedOption = ([k, v]) => Object.hasOwn(LAUNCH_OPTION_CHECKS, k) && LAUNCH_OPTION_CHECKS[k](v);

const UPSTREAM_PATH = new RegExp(`^/[A-Za-z0-9_-]{${MIN_UPSTREAM_PATH_SECRET},}$`);
const UPSTREAM_PATH_RULE = `BROWSER_UPSTREAM_PATH must be "/" followed by at least ${MIN_UPSTREAM_PATH_SECRET} letters, digits, "-" or "_"`;

/** The credential of an "Authorization: Bearer <credential>" header, or undefined. */
function bearerOf(header) {
  if (typeof header !== 'string') return undefined;
  return /^Bearer (\S+)$/.exec(header.trim())?.[1];
}

/** Timing-safe check of an Authorization header against the token (length checked first, as timingSafeEqual needs). */
function authorized(header, token) {
  const credential = bearerOf(header);
  if (credential === undefined) return false;
  const given = Buffer.from(credential, 'utf8');
  const expected = Buffer.from(token, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The health token's form: rpa_ht_ and 32 random bytes in base64url (43 characters). */
const HEALTH_TOKEN = /^rpa_ht_[A-Za-z0-9_-]{43}$/;
/** A metrics token's form: rpa_mt_ and at least 43 base64url characters. */
const METRICS_TOKEN = /^rpa_mt_[A-Za-z0-9_-]{43,}$/;
/** Where the main block writes the health token unless BROWSER_GATE_HEALTH_TOKEN_FILE names another file. */
export const DEFAULT_HEALTH_TOKEN_FILE = '/tmp/rpa-browser/health-token';
export const METRICS_TOKEN_RULE = 'must hold one or two lines, each rpa_mt_ followed by at least 43 base64url characters';

/** A new health token: rpa_ht_ and 32 random bytes in base64url. */
export function newHealthToken() {
  return `rpa_ht_${randomBytes(32).toString('base64url')}`;
}

/** The tokens of a metrics token file's text: one or two lines, each a metrics token. Throws METRICS_TOKEN_RULE, never the text. */
export function parseMetricsTokens(text) {
  const lines = String(text).replace(/^﻿/, '').trim().split(/\r?\n/).map((line) => line.trim());
  if (lines.length > 2 || !lines.every((line) => METRICS_TOKEN.test(line))) throw new Error(`the metrics token file ${METRICS_TOKEN_RULE}`);
  return lines;
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest();

/** 401 to a plain request without the credential of its route: the same short text in every state of the gate. */
function unauthorizedAnswer(res) {
  res.writeHead(401, { 'content-type': 'text/plain', 'cache-control': 'no-store', 'www-authenticate': 'Bearer' });
  res.end('unauthorized\n');
}

/** A launch-options value is acceptable when absent or empty, or a JSON object whose keys and values pass the allowlist. */
function launchOptionsAllowed(value) {
  if (value === undefined || value === '') return true;
  if (typeof value !== 'string') return false;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return Object.entries(parsed).every(allowedOption);
}

/**
 * createGate's defaultLaunchOptions, checked: undefined when absent or empty (the gate then replays every request as it
 * always has), otherwise a frozen copy. Throws, naming the option, on anything the allowlist refuses.
 */
function launchDefaults(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`defaultLaunchOptions must be an object of launch options (${ALLOWED_LAUNCH_OPTIONS.join(', ')})`);
  }
  const entries = Object.entries(value);
  for (const entry of entries) {
    if (!allowedOption(entry)) {
      throw new Error(`defaultLaunchOptions has ${JSON.stringify(entry[0])}, which the gate does not allow: only headless (true or false), timeout and slowMo (numbers from 0)`);
    }
  }
  return entries.length === 0 ? undefined : Object.freeze(Object.fromEntries(entries));
}

/**
 * For a gate with default launch options, and an upgrade that passed requestAllowed: the query to replay and the one
 * x-playwright-launch-options value to send instead of the client's.
 * - The client's options are what playwright-core 1.63.0's run-server would read: the launch-options query when it is
 *   not empty, otherwise the x-playwright-launch-options header (remote/playwrightServer.ts, onConnection:
 *   `JSON.parse(launchOptionsParam || launchOptionsHeaderValue)`), so with both the query wins and the header is ignored.
 * - The defaults go under them: a key the client sent wins. Key order: the defaults' keys in their order, then the
 *   client's other keys in its order.
 * - The value is JSON.stringify of allow-listed keys and checked values only (booleans and finite numbers), never the
 *   client's text, so it holds no CR or LF.
 * - The query keeps every parameter but launch-options, as written; a parameter counts as launch-options when its name
 *   decodes to it (launch%2Doptions too), as on the run-server.
 */
function launchReplay(req, url, defaults) {
  const text = url.searchParams.get('launch-options') || req.headers['x-playwright-launch-options'] || '';
  const client = text === '' ? {} : JSON.parse(text);
  const merged = new Map(Object.entries(defaults));
  for (const entry of Object.entries(client)) if (allowedOption(entry)) merged.set(...entry);
  const kept = url.search.slice(1).split('&').filter((part) => !new URLSearchParams(part).has('launch-options')).join('&');
  return { search: kept === '' ? '' : `?${kept}`, launchOptions: JSON.stringify(Object.fromEntries(merged)) };
}

/**
 * The one browser the image installs, and the only name a client may ask for. playwright-core 1.63.0's run-server takes
 * the browser from the browser query when it is not empty, otherwise from the x-playwright-browser header
 * (remote/playwrightServer.ts, onConnection), and chromium.connect sends that header as "chromium".
 */
const BROWSER_NAME = 'chromium';
/** A browser name is acceptable when absent or empty (it then names none), or exactly chromium, in lower case. */
const browserAllowed = (value) => value === undefined || value === '' || value === BROWSER_NAME;

/** Whether an authorised upgrade asks only for what the gate allows. Duplicate headers arrive joined, so they fail to parse. */
function requestAllowed(req, url) {
  const queryOptions = url.searchParams.getAll('launch-options');
  if (queryOptions.length > 1 || !queryOptions.every(launchOptionsAllowed)) return false;
  if (!launchOptionsAllowed(req.headers['x-playwright-launch-options'])) return false;
  // The browser: chromium or none, in the query (once) and in the header, so neither one can name another.
  const queryBrowsers = url.searchParams.getAll('browser');
  if (queryBrowsers.length > 1 || !queryBrowsers.every(browserAllowed)) return false;
  if (!browserAllowed(req.headers['x-playwright-browser'])) return false;
  // exposeNetwork: a non-empty value makes the browser reach the network through the client (here: n8n's loopback).
  const proxyHeader = req.headers['x-playwright-proxy'];
  if (proxyHeader !== undefined && proxyHeader !== '') return false;
  if (url.searchParams.getAll('proxy').some((p) => p !== '')) return false;
  return true;
}

/** A policy hash as the RPA node sends it: the SHA-256 of the instance policy, 64 lowercase hex digits. */
const POLICY_HASH = /^[0-9a-f]{64}$/;
/** Whether an upgrade carries one policy hash. Two headers arrive joined ("h, h"), so they do not match. */
const policyHashPresent = (req) => typeof req.headers['x-rpa-policy-hash'] === 'string' && POLICY_HASH.test(req.headers['x-rpa-policy-hash']);

const refuse = (socket, status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());

/**
 * 503 to an upgrade this replica cannot take now: `busy` (every session is in use) or `draining` (shutting down). The
 * engine retries on exactly this status and X-RPA-Browser value; the body repeats the state for clients whose connect
 * error shows the response body but not its headers.
 */
function unavailable(socket, state) {
  const body = `rpa-browser ${state}\n`;
  socket.end(
    `HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nX-RPA-Browser: ${state}\r\nContent-Type: text/plain\r\n` +
      `Connection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    () => socket.destroy(),
  );
}

/**
 * 403 to an authorised upgrade without a policy hash while requirePolicy is on. The body names the reason, so the RPA
 * node tells it from a refused token (playwright-core puts the status line and the body in its connect error).
 */
function policyRequired(socket) {
  const body = 'rpa-browser policy_invalid\n';
  socket.end(
    `HTTP/1.1 403 Forbidden\r\nX-RPA-Browser: policy_invalid\r\nContent-Type: text/plain\r\nConnection: close\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    () => socket.destroy(),
  );
}

export const MAX_SESSIONS_LIMIT = 64;
const MAX_SESSIONS_RULE = `must be a whole number from 1 to ${MAX_SESSIONS_LIMIT}`;
const validSessions = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_SESSIONS_LIMIT;
const REFUSAL_REASONS = Object.freeze(['capacity', 'draining', 'unauthorized', 'forbidden', 'bad_request']);
/** How long /healthz waits for a TCP connect to the run-server. */
const HEALTH_CONNECT_MS = 1000;
/** How long a session's connect to the run-server may take before the attempt (and the client connection) is dropped. */
export const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
/** TCP keepalive on session sockets, so a peer that vanished without a FIN (a dead NAT entry, a lost host) is noticed. */
const KEEPALIVE_MS = 30_000;
/**
 * With TLS. How long a connection may take to finish the TLS handshake before it is closed (Node's default is 120 s).
 */
export const TLS_HANDSHAKE_TIMEOUT_MS = 10_000;
/**
 * How many connections the session port holds at once, sessions included; further ones are dropped. With the request
 * deadline it limits what clients that have not authenticated can hold open. Both apply with and without TLS: a gate
 * behind a container network or a load balancer is still reached by everything on that network.
 */
export const MAX_CONNECTIONS = 256;
/**
 * A connection that the gate has not accepted as a session this long after it opened (after its TLS handshake, with
 * TLS) is closed, whatever it has sent or been answered: nothing, half a request, /healthz requests, refused upgrades.
 * The clock is not restarted by a request. Once an upgrade is accepted the connection is a session and has no such
 * limit, however long it lasts. A load balancer's TCP check or a probe opens a connection and closes it at once.
 * What this does not do: a peer can connect again at once, and the gate has no limit per address and no rate limit.
 */
export const REQUEST_DEADLINE_MS = 10_000;
const sessionsOpen = (n) => `${n} ${n === 1 ? 'session' : 'sessions'} open`;

/** The Prometheus text exposition (format 0.0.4) of the gate's counts. Only numbers and fixed names: nothing a client sent. */
function metricsText(s) {
  const lines = [
    '# HELP rpa_browser_sessions_active Browser sessions open on this replica.',
    '# TYPE rpa_browser_sessions_active gauge',
    `rpa_browser_sessions_active ${s.active}`,
    '# HELP rpa_browser_sessions_capacity Browser sessions this replica takes at most.',
    '# TYPE rpa_browser_sessions_capacity gauge',
    `rpa_browser_sessions_capacity ${s.capacity}`,
    '# HELP rpa_browser_draining 1 while this replica is shutting down and refuses new sessions.',
    '# TYPE rpa_browser_draining gauge',
    `rpa_browser_draining ${s.draining ? 1 : 0}`,
    '# HELP rpa_browser_sessions_total Browser sessions accepted since start.',
    '# TYPE rpa_browser_sessions_total counter',
    `rpa_browser_sessions_total ${s.sessionsTotal}`,
    '# HELP rpa_browser_refused_total Upgrades refused since start, by reason.',
    '# TYPE rpa_browser_refused_total counter',
    ...REFUSAL_REASONS.map((r) => `rpa_browser_refused_total{reason="${r}"} ${s.refused[r]}`),
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * The gate. Returns its http.Server (listen on it as before) with these added:
 * - server: the same server, so `const { server, metricsServer, stats, drain } = createGate(...)` reads naturally;
 * - metricsServer: a server for GET /metrics when metricsTokens is given and metricsPort is set and not 0 (the caller
 *   listens on it): an https.Server with tls, an http.Server without; undefined otherwise;
 * - stats(): { active, capacity, draining, sessionsTotal, refused: { capacity, draining, unauthorized, forbidden, bad_request } };
 * - drain(timeoutMs): refuse new sessions and fail /healthz from now on; resolves 'idle' when no session is open, or
 *   'timeout' when timeoutMs passes first (the open sessions are left alone; the caller exits);
 * - onSessions(cb): cb(active) on every change of the open-session count.
 * healthToken (rpa_ht_ and 43 base64url characters; default a new random one that nothing outside this process knows,
 * as on the browser host, where nothing asks /healthz): GET and HEAD /healthz need "Authorization: Bearer <healthToken>"
 * and answer the same status (HEAD without a body); without it 401 `unauthorized`, whatever the state.
 * metricsTokens (optional, one or two metrics tokens, rpa_mt_ and at least 43 base64url characters): only their SHA-256
 * hashes are kept, and GET and HEAD /metrics need one of them; without them there is no metrics server.
 * Every connection that the gate has not accepted as a session is closed REQUEST_DEADLINE_MS after it opened (open
 * sessions are left alone), and the session port holds at most MAX_CONNECTIONS connections, with or without TLS.
 * With tls ({ key, cert }, both PEM) the session server is an https.Server: clients connect with wss, and a plain-text
 * request to its port gets no HTTP answer. It closes a connection that has not finished the TLS handshake after
 * TLS_HANDSHAKE_TIMEOUT_MS, and the request deadline counts from the end of the handshake. The metrics server serves
 * TLS with the same key and certificate and the same handshake timeout. upstreamConnectTimeoutMs, tlsHandshakeTimeoutMs and tlsRequestDeadlineMs (the request deadline, with or without TLS) are for tests.
 * requirePolicy (default false): refuse an authorised upgrade that carries no policy hash (X-RPA-Policy-Hash) with 403
 * and the body `rpa-browser policy_invalid`, counted as forbidden. Checked after the token and the request checks, so a
 * caller without the token learns nothing about it. Off, the header is not looked at.
 * defaultLaunchOptions (optional; the browser host sets it, the gate's own main block does not) is an object of launch
 * options on the allowlist, such as { headless: false }; anything else throws here. When it has a key, every accepted
 * session is replayed with exactly one x-playwright-launch-options header: the client's launch options (query or
 * header, as the run-server reads them) over these defaults, and the launch-options query parameter removed (see
 * launchReplay). Absent or {}, requests are replayed as they came.
 */
export function createGate({
  token, upstreamHost = '127.0.0.1', upstreamPort, upstreamPath, maxSessions = 4, metricsPort, metricsTokens,
  healthToken = newHealthToken(), upstreamConnectTimeoutMs = UPSTREAM_CONNECT_TIMEOUT_MS, tls,
  tlsHandshakeTimeoutMs = TLS_HANDSHAKE_TIMEOUT_MS, tlsRequestDeadlineMs = REQUEST_DEADLINE_MS, defaultLaunchOptions,
  requirePolicy = false,
}) {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`BROWSER_GATE_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`);
  }
  if (typeof upstreamPath !== 'string' || !UPSTREAM_PATH.test(upstreamPath)) throw new Error(UPSTREAM_PATH_RULE);
  if (!validSessions(maxSessions)) throw new Error(`maxSessions ${MAX_SESSIONS_RULE}`);
  const pemText = (v) => typeof v === 'string' && v !== '';
  if (tls !== undefined && (!pemText(tls?.key) || !pemText(tls?.cert))) {
    throw new Error('tls must be { key, cert }, both PEM text');
  }
  const defaults = launchDefaults(defaultLaunchOptions);
  if (typeof requirePolicy !== 'boolean') throw new Error('requirePolicy must be true or false');
  if (typeof healthToken !== 'string' || !HEALTH_TOKEN.test(healthToken)) throw new Error('healthToken must be rpa_ht_ followed by 43 base64url characters');
  const tokensGiven = metricsTokens !== undefined && metricsTokens !== null;
  if (tokensGiven && (!Array.isArray(metricsTokens) || metricsTokens.length < 1 || metricsTokens.length > 2
    || !metricsTokens.every((t) => typeof t === 'string' && METRICS_TOKEN.test(t)))) {
    throw new Error('metricsTokens must be one or two metrics tokens, each rpa_mt_ followed by at least 43 base64url characters');
  }
  const metricsHashes = tokensGiven ? metricsTokens.map(sha256) : [];
  /** Whether an Authorization header carries one of the metrics tokens: its hash against every kept hash, in constant time. */
  const metricsAuthorized = (header) => {
    const credential = bearerOf(header);
    if (credential === undefined) return false;
    const given = sha256(credential);
    let match = false;
    for (const hash of metricsHashes) match = timingSafeEqual(given, hash) || match;
    return match;
  };

  let active = 0;
  let sessionsTotal = 0;
  let draining = false;
  let drained;
  let onIdle;
  const refused = Object.fromEntries(REFUSAL_REASONS.map((r) => [r, 0]));
  const listeners = [];
  const stats = () => ({ active, capacity: maxSessions, draining, sessionsTotal, refused: { ...refused } });
  const changed = () => {
    for (const cb of listeners) {
      try {
        cb(active);
      } catch {
        // A listener's failure never breaks the gate.
      }
    }
  };

  /** Whether the run-server accepts a TCP connection within HEALTH_CONNECT_MS. */
  const upstreamUp = () => new Promise((resolve) => {
    const probe = connect({ host: upstreamHost, port: upstreamPort });
    const done = (up) => { probe.destroy(); resolve(up); };
    probe.setTimeout(HEALTH_CONNECT_MS, () => done(false));
    probe.once('connect', () => done(true));
    probe.once('error', () => done(false));
  });

  const onRequest = (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      // The health token first: without it the answer is the same in every state.
      if (!authorized(req.headers.authorization, healthToken)) return unauthorizedAnswer(res);
      const answer = (status, text) => {
        res.writeHead(status, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
        res.end(`${text}\n`);
      };
      if (draining) return answer(503, 'draining');
      upstreamUp().then((up) => (draining ? answer(503, 'draining') : up ? answer(200, 'ok') : answer(503, 'upstream down')));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found\n');
  };
  const server = tls
    ? createTlsServer({ key: tls.key, cert: tls.cert, handshakeTimeout: tlsHandshakeTimeoutMs }, onRequest)
    : createServer(onRequest);
  // Each connection has one timer from the moment it opened (with TLS, from the end of its handshake), kept here until
  // the gate accepts an upgrade on it (below) or it closes. It does not depend on the HTTP state: Node's own header,
  // request and keep-alive timeouts stay at their defaults and do not cover a connection that sends whole requests and
  // never reads the answers, or one that sends a request now and then. The socket the upgrade handler gets is the one
  // timed here: the TLS socket with TLS, the TCP socket without.
  const requestDeadlines = new WeakMap();
  const startDeadline = (socket) => {
    const timer = setTimeout(() => socket.destroy(), tlsRequestDeadlineMs);
    timer.unref();
    requestDeadlines.set(socket, timer);
    socket.once('close', () => clearTimeout(timer));
  };
  server.maxConnections = MAX_CONNECTIONS;
  server.on(tls ? 'secureConnection' : 'connection', startDeadline);
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const refuseFor = (reason, status) => { refused[reason] += 1; refuse(socket, status); };
    // The token before any other answer: a caller without it learns nothing else about the gate.
    if (!authorized(req.headers.authorization, token)) return refuseFor('unauthorized', '401 Unauthorized');
    // Only WebSocket upgrades exist on the run-server; h2c, TLS and other upgrades never reach it.
    const upgradeTo = typeof req.headers.upgrade === 'string' ? req.headers.upgrade.trim().toLowerCase() : '';
    if (upgradeTo !== 'websocket') return refuseFor('bad_request', '400 Bad Request');
    const url = URL.canParse(req.url, 'http://gate') ? new URL(req.url, 'http://gate') : undefined;
    if (!url || !requestAllowed(req, url)) return refuseFor('forbidden', '403 Forbidden');
    if (requirePolicy && !policyHashPresent(req)) { refused.forbidden += 1; return policyRequired(socket); }
    // After the token and request checks, so a wrong token or option is still 401/403 (the engine retries only on 503).
    if (draining) { refused.draining += 1; return unavailable(socket, 'draining'); }
    if (active >= maxSessions) { refused.capacity += 1; return unavailable(socket, 'busy'); }
    const replay = defaults ? launchReplay(req, url, defaults) : undefined;

    // Accepted: from here the connection is a session, so the request deadline no longer applies.
    clearTimeout(requestDeadlines.get(socket));
    // The session holds its slot until both the client socket and the upstream socket have closed, and frees it once.
    active += 1;
    sessionsTotal += 1;
    changed();
    let clientClosed = false;
    let upstreamClosed = false;
    let released = false;
    const release = () => {
      if (released || !clientClosed || !upstreamClosed) return;
      released = true;
      active -= 1;
      changed();
      if (active === 0 && onIdle) onIdle();
    };

    socket.setKeepAlive(true, KEEPALIVE_MS);
    // The run's messages are small: each one goes out at once, on the client's socket (plain and TLS) and on the run-server's.
    socket.setNoDelay(true);
    const upstream = connect({ host: upstreamHost, port: upstreamPort }, () => {
      upstream.setTimeout(0);
      upstream.setKeepAlive(true, KEEPALIVE_MS);
      upstream.setNoDelay(true);
      // Replay the request to the secret path (the client's own path is dropped, its query kept), with the headers
      // minus the token, then the bytes already read, then pipe both ways. Host becomes the run-server's own address:
      // bound to loopback, it refuses (403) any Host but localhost, 127.0.0.1 or [::1] (DNS-rebinding protection),
      // and n8n sends Host: browser:3000. Origin is passed on, so the run-server's Origin check still applies.
      // With default launch options, the client's launch options go in one header of the gate's own (launchReplay).
      const lines = [`${req.method} ${upstreamPath}${replay ? replay.search : url.search} HTTP/${req.httpVersion}`, `Host: ${upstreamHost}:${upstreamPort}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i].toLowerCase();
        if (name === 'authorization' || name === 'host') continue;
        if (replay && name === 'x-playwright-launch-options') continue;
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      if (replay) lines.push(`x-playwright-launch-options: ${replay.launchOptions}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    // A run-server that never accepts (overloaded, or a SYN lost) must not hold the slot: give the connect a deadline, and
    // drop the attempt when the client half-closes before it completes (after it, the pipe passes the FIN on).
    upstream.setTimeout(upstreamConnectTimeoutMs, () => upstream.destroy());
    socket.once('end', () => { if (upstream.connecting) socket.destroy(); });
    upstream.on('error', () => socket.destroy());
    upstream.on('close', () => { upstreamClosed = true; socket.destroy(); release(); });
    socket.on('close', () => { clientClosed = true; upstream.destroy(); release(); });
    // The client may already be gone (its close event has fired before this handler ran).
    if (socket.destroyed) { clientClosed = true; upstream.destroy(); }
  });

  let metricsServer;
  if (metricsHashes.length > 0 && metricsPort !== undefined && metricsPort !== null && metricsPort !== 0) {
    const onMetrics = (req, res) => {
      if ((req.url ?? '').split('?')[0] === '/metrics' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (!metricsAuthorized(req.headers.authorization)) return unauthorizedAnswer(res);
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
        res.end(metricsText(stats()));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found\n');
    };
    // With TLS the metrics token, like the session token, never crosses a network in clear.
    metricsServer = tls
      ? createTlsServer({ key: tls.key, cert: tls.cert, handshakeTimeout: tlsHandshakeTimeoutMs }, onMetrics)
      : createServer(onMetrics);
  }

  const drain = (timeoutMs) => {
    if (drained) return drained;
    draining = true;
    drained = new Promise((resolve) => {
      if (active === 0) return resolve('idle');
      const timer = setTimeout(() => { onIdle = undefined; resolve('timeout'); }, timeoutMs);
      onIdle = () => { clearTimeout(timer); onIdle = undefined; resolve('idle'); };
    });
    return drained;
  };
  const onSessions = (cb) => {
    listeners.push(cb);
    return () => {
      const i = listeners.indexOf(cb);
      if (i >= 0) listeners.splice(i, 1);
    };
  };

  return Object.assign(server, { server, metricsServer, stats, drain, onSessions });
}

/** Removes a file if it is there; a failure is not reported (this only cleans up). */
function removeQuietly(path) {
  try {
    rmSync(path, { force: true });
  } catch {
    // Nothing more can be done about it here.
  }
}

/**
 * Writes the health token for the health command: the folder is created for this user only (0700) when it is missing
 * and must be a folder of this user's that nobody else may use (not a link); the file is written for this user only
 * (0600) under a temporary name and renamed over any file an earlier start left. Exits 1 with the setting's name and
 * an error code, never the token, when it cannot.
 */
function writeHealthToken(file, healthToken) {
  const folder = dirname(file);
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const found = lstatSync(folder);
    const ownOnly = process.platform === 'win32' || ((found.mode & 0o077) === 0 && found.uid === process.getuid());
    if (!found.isDirectory() || !ownOnly) {
      console.error("browser-gate: BROWSER_GATE_HEALTH_TOKEN_FILE must be in a folder of this user's that only this user may use (mode 700), not a link");
      process.exit(1);
    }
    writeFileSync(temporary, `${healthToken}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } catch (err) {
    removeQuietly(temporary);
    console.error(`browser-gate: cannot write BROWSER_GATE_HEALTH_TOKEN_FILE: ${err.code ?? 'error'}`);
    process.exit(1);
  }
}

// The loader resolves symlinks in the entry path; argv[1] keeps them, so compare real paths. A path that cannot be
// resolved (for example when this file is loaded with --import ahead of another entry point) is not this file.
function isMainModule() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}
const isMain = isMainModule();
if (isMain) {
  /** The content of the file an env value names; exits 1 with the error code (never the path or the content) when it cannot be read. */
  const fileEnv = (name) => {
    try {
      return readFileSync(process.env[name], 'utf8');
    } catch (err) {
      console.error(`browser-gate: cannot read ${name}: ${err.code ?? 'error'}`);
      process.exit(1);
    }
  };
  // The token comes from the environment or from a file, never both: two sources that disagree would be a silent mistake.
  // An empty value counts as unset.
  const tokenFromFile = (process.env.BROWSER_GATE_TOKEN_FILE ?? '') !== '';
  if (tokenFromFile && (process.env.BROWSER_GATE_TOKEN ?? '') !== '') {
    console.error('browser-gate: set BROWSER_GATE_TOKEN or BROWSER_GATE_TOKEN_FILE, not both');
    process.exit(1);
  }
  const token = tokenFromFile ? fileEnv('BROWSER_GATE_TOKEN_FILE').trim() : process.env.BROWSER_GATE_TOKEN ?? '';
  // A file saved as UTF-16 (what Windows PowerShell 5.1 writes with > or Out-File) or with a space inside the token
  // would start a gate that answers every client 401: a Bearer token has no spaces, and the bytes would not match.
  if (tokenFromFile && !/^[\x21-\x7e]*$/.test(token)) {
    console.error('browser-gate: BROWSER_GATE_TOKEN_FILE must hold ASCII or UTF-8 text without spaces');
    process.exit(1);
  }
  if (token.length < MIN_TOKEN_LENGTH) {
    console.error(tokenFromFile
      ? `browser-gate: BROWSER_GATE_TOKEN_FILE must hold a token of at least ${MIN_TOKEN_LENGTH} characters`
      : `browser-gate: BROWSER_GATE_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters (generate one with: openssl rand -hex 32)`);
    process.exit(1);
  }
  // TLS needs both files. They are checked here, so a wrong file stops the gate at start with its own message.
  const tlsFiles = ['BROWSER_GATE_TLS_KEY_FILE', 'BROWSER_GATE_TLS_CERT_FILE'].filter((name) => (process.env[name] ?? '') !== '');
  if (tlsFiles.length === 1) {
    console.error('browser-gate: set BROWSER_GATE_TLS_KEY_FILE and BROWSER_GATE_TLS_CERT_FILE together, or neither');
    process.exit(1);
  }
  const tls = tlsFiles.length === 2 ? { key: fileEnv('BROWSER_GATE_TLS_KEY_FILE'), cert: fileEnv('BROWSER_GATE_TLS_CERT_FILE') } : undefined;
  if (tls) {
    try {
      createSecureContext(tls);
    } catch (err) {
      console.error(`browser-gate: BROWSER_GATE_TLS_KEY_FILE and BROWSER_GATE_TLS_CERT_FILE do not hold a usable key and its certificate (${err.code ?? 'error'})`);
      process.exit(1);
    }
  }
  const upstreamPath = process.env.BROWSER_UPSTREAM_PATH ?? '';
  if (!UPSTREAM_PATH.test(upstreamPath)) {
    console.error(`browser-gate: ${UPSTREAM_PATH_RULE}`);
    process.exit(1);
  }
  /** A whole-number env value within [min, max], or the default when unset or empty; exits 1 with the rule otherwise. */
  const intEnv = (name, fallback, min, max, rule) => {
    const raw = (process.env[name] ?? '').trim();
    if (raw === '') return fallback;
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (Number.isInteger(n) && n >= min && n <= max) return n;
    console.error(`browser-gate: ${name} ${rule}`);
    process.exit(1);
  };
  const maxSessions = intEnv('BROWSER_GATE_MAX_SESSIONS', 4, 1, MAX_SESSIONS_LIMIT, MAX_SESSIONS_RULE);
  const drainSeconds = intEnv('BROWSER_GATE_DRAIN_SECONDS', 600, 1, 86_400, 'must be a whole number of seconds from 1 to 86400');
  const metricsPort = intEnv('BROWSER_GATE_METRICS_PORT', 9464, 0, 65_535, 'must be a port from 1 to 65535, or 0 to turn metrics off');
  // Metrics only with a metrics token file: without one the metrics port is not opened, whatever its setting says.
  let metricsTokens;
  if ((process.env.BROWSER_GATE_METRICS_TOKEN_FILE ?? '') !== '') {
    try {
      metricsTokens = parseMetricsTokens(fileEnv('BROWSER_GATE_METRICS_TOKEN_FILE'));
    } catch {
      console.error(`browser-gate: BROWSER_GATE_METRICS_TOKEN_FILE ${METRICS_TOKEN_RULE}`);
      process.exit(1);
    }
  } else if ((process.env.BROWSER_GATE_METRICS_PORT ?? '').trim() !== '' && metricsPort !== 0) {
    console.log('browser-gate: BROWSER_GATE_METRICS_PORT is set but BROWSER_GATE_METRICS_TOKEN_FILE is not; metrics are off');
  }
  const healthFile = (process.env.BROWSER_GATE_HEALTH_TOKEN_FILE ?? '').trim() || DEFAULT_HEALTH_TOKEN_FILE;
  if (!isAbsolute(healthFile)) {
    console.error('browser-gate: BROWSER_GATE_HEALTH_TOKEN_FILE must be an absolute path');
    process.exit(1);
  }
  /** An on/off env value: unset, empty or "off" is off, "on" is on; anything else exits 1. */
  const flagEnv = (name) => {
    const raw = (process.env[name] ?? '').trim();
    if (raw === '' || raw === 'off') return false;
    if (raw === 'on') return true;
    console.error(`browser-gate: ${name} must be on or off`);
    process.exit(1);
  };
  const ecsProtection = flagEnv('BROWSER_GATE_ECS_PROTECTION');
  const emf = flagEnv('BROWSER_GATE_EMF');
  // As RPA Control's RPA_CONTROL_REQUIRE_POLICY: unset, empty or 0 is off, 1 is on; anything else exits 1, so a typo
  // never starts a gate that is more open than meant.
  const requirePolicyRaw = (process.env.BROWSER_GATE_REQUIRE_POLICY ?? '').trim();
  if (!['', '0', '1'].includes(requirePolicyRaw)) {
    console.error('browser-gate: BROWSER_GATE_REQUIRE_POLICY must be 1 or 0');
    process.exit(1);
  }
  const requirePolicy = requirePolicyRaw === '1';
  // The service name is the operator's own setting, so a missing or bad one stops the gate at start, like the others.
  const serviceName = process.env.BROWSER_GATE_SERVICE_NAME ?? '';
  if (emf && !validServiceName(serviceName)) {
    console.error(`browser-gate: BROWSER_GATE_EMF=on needs BROWSER_GATE_SERVICE_NAME; ${SERVICE_NAME_RULE}`);
    process.exit(1);
  }
  const port = Number(process.env.BROWSER_GATE_PORT ?? '3000');
  const upstreamPort = Number(process.env.BROWSER_UPSTREAM_PORT ?? '3001');
  // The health token lives as long as this process: written for the health command before the gate listens, removed
  // on every exit that runs code (a clean stop, a second signal, a failed listen).
  const healthToken = newHealthToken();
  writeHealthToken(healthFile, healthToken);
  process.on('exit', () => removeQuietly(healthFile));
  const gate = createGate({ token, upstreamPort, upstreamPath, maxSessions, metricsPort, metricsTokens, healthToken, tls, requirePolicy });
  const listenFailed = (what) => (err) => {
    console.error(`browser-gate: cannot listen for ${what}: ${err.code ?? err.message}`);
    process.exit(1);
  };
  gate.server.on('error', listenFailed('sessions'));
  // No host: Node listens on :: dual-stack (IPv4 and IPv6), or on 0.0.0.0 where IPv6 is off. BROWSER_GATE_HOST names the
  // one address the session port listens on instead.
  const host = (process.env.BROWSER_GATE_HOST ?? '').trim();
  // The metrics port serves TLS when the session port does. BROWSER_GATE_METRICS_HOST names its address; unset, it
  // follows BROWSER_GATE_HOST, and with that unset too it listens without a host, with or without TLS.
  const metricsHost = (process.env.BROWSER_GATE_METRICS_HOST ?? '').trim() || host;
  const listen = (server, onPort, onHost, listening) => (onHost === '' ? server.listen(onPort, listening) : server.listen(onPort, onHost, listening));
  /** Where a server listens, for the log: ":3000", "127.0.0.1:3000" or "[::1]:3000". */
  const at = (server, onHost) => `${onHost.includes(':') ? `[${onHost}]` : onHost}:${server.address().port}`;
  listen(gate.server, port, host, () => {
    console.log(`browser-gate: listening on ${at(gate.server, host)}${tls ? ' with TLS' : ''} (max sessions ${maxSessions}), forwarding authorised upgrades to the run-server on 127.0.0.1:${upstreamPort}${requirePolicy ? ', refusing a session without a policy hash (X-RPA-Policy-Hash)' : ''}`);
  });
  if (gate.metricsServer) {
    gate.metricsServer.on('error', listenFailed('metrics'));
    listen(gate.metricsServer, metricsPort, metricsHost, () => {
      console.log(`browser-gate: metrics on ${at(gate.metricsServer, metricsHost)}/metrics${tls ? ' with TLS' : ''}`);
    });
  }
  // ECS_AGENT_URI is set by the ECS agent itself, so without it the gate is not on ECS: say so once and carry on.
  let protection;
  if (ecsProtection) {
    if (!validAgentUri(process.env.ECS_AGENT_URI ?? '')) {
      console.log('browser-gate: BROWSER_GATE_ECS_PROTECTION=on but ECS_AGENT_URI is not set or not an http URL; ECS task protection is off');
    } else {
      protection = taskProtection({ agentUri: process.env.ECS_AGENT_URI, drainSeconds });
      // update() never rejects; the catch is a safety net so a future change cannot crash the gate with an unhandled rejection.
      gate.onSessions((active) => { protection.update(active).catch(() => {}); });
      console.log(`browser-gate: ECS task protection on while sessions are open (${protectionMinutes(drainSeconds)} min, renewed while they stay open)`);
    }
  }
  if (emf) {
    startEmf({ serviceName, stats: gate.stats });
    console.log(`browser-gate: CloudWatch EMF metrics on stdout every 60 s (namespace RPA/Browser, ServiceName ${serviceName})`);
  }
  /** On exit: a last "off" to the ECS agent when no session is open, waited for 2.5 s at most. */
  const finishProtection = () => {
    if (!protection) return Promise.resolve();
    return new Promise((resolve) => {
      setTimeout(resolve, 2500).unref();
      protection.stop().then(resolve, resolve);
    });
  };
  // The supervisor (entrypoint.sh) sends TERM here first and stops the run-server only after this process exits.
  let stopping = false;
  const stop = (signal) => {
    if (stopping) {
      console.log(`browser-gate: ${signal} again, exiting now with ${sessionsOpen(gate.stats().active)}`);
      process.exit(0);
    }
    stopping = true;
    console.log(`browser-gate: ${signal}: draining, refusing new sessions; ${sessionsOpen(gate.stats().active)}, waiting up to ${drainSeconds} s`);
    gate.drain(drainSeconds * 1000).then(async (result) => {
      if (result === 'idle') console.log('browser-gate: drained, no sessions open; exiting');
      else console.log(`browser-gate: drain time passed with ${sessionsOpen(gate.stats().active)}; exiting`);
      await finishProtection();
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
