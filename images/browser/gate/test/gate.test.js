// The token gate in front of the Playwright run-server. node:test, no dependencies.
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { Server as HttpsServer, request as httpsRequest } from 'node:https';
import { connect, createServer as createTcpServer, Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ALLOWED_LAUNCH_OPTIONS, createGate, DEFAULT_HEALTH_TOKEN_FILE, MAX_CONNECTIONS, MIN_TOKEN_LENGTH, MIN_UPSTREAM_PATH_SECRET, newHealthToken, parseMetricsTokens,
  REQUEST_DEADLINE_MS, TLS_HANDSHAKE_TIMEOUT_MS,
} from '../gate.mjs';
import { selfSignedCert } from '../selfsigned.mjs';

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
/** The random run-server path the compose stack generates at container start (128 bits, hex). */
const UPSTREAM_PATH = '/9f86d081884c7d659a2feaa0c55ad015';
const SECRET = UPSTREAM_PATH.slice(1);
const GATE_FILE = fileURLToPath(new URL('../gate.mjs', import.meta.url));
const HEALTHCHECK_FILE = fileURLToPath(new URL('../healthcheck.mjs', import.meta.url));
/** Test values in the forms the gate takes: the health token (rpa_ht_ and 43 base64url characters) and two metrics tokens. */
const HEALTH_TOKEN = `rpa_ht_${'test-health-token-'.padEnd(43, 'x')}`;
const METRICS_TOKEN = `rpa_mt_${'test-metrics-token-'.padEnd(43, 'x')}`;
const METRICS_TOKEN_NEXT = `rpa_mt_${'test-metrics-token-next-'.padEnd(43, 'y')}`;
const HEALTH = { Authorization: `Bearer ${HEALTH_TOKEN}` };
const METRICS = { Authorization: `Bearer ${METRICS_TOKEN}` };

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });

/** A stand-in for the run-server: answers every upgrade with 101, then echoes bytes back. */
async function fakeUpstream() {
  const seen = { connections: 0, requests: [] };
  const server = createServer((_req, res) => { res.writeHead(500); res.end(); });
  server.on('connection', () => { seen.connections += 1; });
  server.on('upgrade', (req, socket, head) => {
    seen.requests.push({ url: req.url, headers: { ...req.headers } });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    if (head.length) socket.write(head);
    socket.pipe(socket);
  });
  return { server, seen, port: await listen(server) };
}

/** An upgrade request to the gate: resolves with the status and, after a 101, the raw socket. */
function upgrade(port, headers = {}, path = '/pw?session=1') {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers } });
    req.on('upgrade', (res, socket) => resolve({ status: res.statusCode, socket }));
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode }); });
    req.on('error', reject);
    req.end();
  });
}

/** The raw bytes the gate answers to a hand-written request, until it closes the connection. */
function raw(port, text) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const s = connect({ host: '127.0.0.1', port }, () => s.write(text));
    s.on('data', (c) => chunks.push(c));
    s.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
    s.on('error', reject);
  });
}

const upstream = await fakeUpstream();
const gate = createGate({ token: TOKEN, upstreamPort: upstream.port, upstreamPath: UPSTREAM_PATH, healthToken: HEALTH_TOKEN });
const gatePort = await listen(gate);
after(async () => { await close(gate); await close(upstream.server); });
const AUTH = { Authorization: `Bearer ${TOKEN}` };
/** The headers playwright-core 1.63's chromium.connect sends (client/connect.ts, _connectOverWebSocket), plus the token. */
const ENGINE_HEADERS = { 'User-Agent': 'Playwright/1.63.0 (arm64; macOS 26.0) node/24.0', 'x-playwright-proxy': '', 'x-playwright-browser': 'chromium', ...AUTH };

test('with the right token the upgrade reaches the run-server and bytes round-trip', async () => {
  const before = upstream.seen.requests.length;
  const { status, socket } = await upgrade(gatePort, { Authorization: `Bearer ${TOKEN}` });
  assert.equal(status, 101);
  socket.write('ping');
  const [chunk] = await once(socket, 'data');
  assert.equal(chunk.toString(), 'ping');
  socket.destroy();
  const forwarded = upstream.seen.requests[before];
  assert.equal(forwarded.url, `${UPSTREAM_PATH}?session=1`, 'the client path is replaced by the secret run-server path');
  assert.equal(forwarded.headers.upgrade, 'websocket');
  assert.equal(forwarded.headers.authorization, undefined, 'the token is not passed on to the run-server');
});

test('a wrong or missing token gets 401 and the run-server never sees a connection', async () => {
  const before = upstream.seen.connections;
  assert.equal((await upgrade(gatePort, { Authorization: `Bearer ${TOKEN.slice(0, -1)}x` })).status, 401);
  assert.equal((await upgrade(gatePort, { Authorization: `Bearer ${TOKEN}${TOKEN}` })).status, 401);
  assert.equal((await upgrade(gatePort, { Authorization: TOKEN })).status, 401);
  assert.equal((await upgrade(gatePort)).status, 401);
  assert.equal(upstream.seen.connections, before);
});

test('the headers the engine sends on connect pass, and the upgrade goes to the secret path', async () => {
  const before = upstream.seen.requests.length;
  const { status, socket } = await upgrade(gatePort, ENGINE_HEADERS, '/');
  assert.equal(status, 101);
  socket.destroy();
  assert.equal(upstream.seen.requests[before].url, UPSTREAM_PATH);
  assert.equal(upstream.seen.requests[before].headers['x-playwright-browser'], 'chromium');
});

test('the Host header becomes the run-server address (its DNS-rebinding check admits only loopback names)', async () => {
  // playwright-core 1.63 bound to 127.0.0.1 answers 403 unless Host is localhost, 127.0.0.1 or [::1]; n8n sends
  // Host: browser:3000. Origin is passed on unchanged so the run-server's own Origin check still applies.
  const before = upstream.seen.requests.length;
  const { status, socket } = await upgrade(gatePort, { ...ENGINE_HEADERS, Host: 'browser:3000', Origin: 'http://evil.example' }, '/');
  assert.equal(status, 101);
  socket.destroy();
  const forwarded = upstream.seen.requests[before];
  assert.equal(forwarded.headers.host, `127.0.0.1:${upstream.port}`);
  assert.equal(forwarded.headers.origin, 'http://evil.example');
});

test('launch options on the allowlist pass, in the header or the query', async () => {
  assert.deepEqual([...ALLOWED_LAUNCH_OPTIONS].sort(), ['headless', 'slowMo', 'timeout']);
  const options = JSON.stringify({ headless: true, timeout: 30000, slowMo: 0 });
  const header = await upgrade(gatePort, { ...AUTH, 'x-playwright-launch-options': options });
  assert.equal(header.status, 101);
  header.socket.destroy();
  const query = await upgrade(gatePort, AUTH, `/?launch-options=${encodeURIComponent(options)}`);
  assert.equal(query.status, 101);
  query.socket.destroy();
});

test('executablePath, ignoreDefaultArgs, env and every other launch option get 403 and never reach the run-server', async () => {
  const before = upstream.seen.connections;
  const refused = [
    { executablePath: '/bin/sh' }, { ignoreDefaultArgs: ['--disable-extensions'] }, { ignoreAllDefaultArgs: true },
    { env: { LD_PRELOAD: '/tmp/x.so' } }, { args: ['--no-sandbox'] }, { proxy: { server: 'socks5://10.0.0.1:1080' } },
    { headless: true, executablePath: '/bin/sh' }, { headless: 'yes' }, { timeout: -1 },
  ];
  for (const o of refused) {
    const json = JSON.stringify(o);
    assert.equal((await upgrade(gatePort, { ...AUTH, 'x-playwright-launch-options': json })).status, 403, `header ${json}`);
    assert.equal((await upgrade(gatePort, AUTH, `/?launch-options=${encodeURIComponent(json)}`)).status, 403, `query ${json}`);
  }
  // Not JSON, not an object, or given twice (the run-server would read only one of them).
  for (const bad of ['{', '[]', 'null', '"x"']) {
    assert.equal((await upgrade(gatePort, { ...AUTH, 'x-playwright-launch-options': bad })).status, 403, bad);
  }
  const ok = encodeURIComponent('{"headless":true}');
  const evil = encodeURIComponent('{"executablePath":"/bin/sh"}');
  assert.equal((await upgrade(gatePort, AUTH, `/?launch-options=${ok}&launch-options=${evil}`)).status, 403);
  // An allowed query does not hide a refused header (the run-server falls back to the header when the query is empty).
  assert.equal((await upgrade(gatePort, { ...AUTH, 'x-playwright-launch-options': '{"env":{}}' }, '/?launch-options=')).status, 403);
  assert.equal(upstream.seen.connections, before);
});

test('a client may not expose its own network to the browser (x-playwright-proxy / proxy)', async () => {
  const before = upstream.seen.connections;
  assert.equal((await upgrade(gatePort, { ...AUTH, 'x-playwright-proxy': '*' })).status, 403);
  assert.equal((await upgrade(gatePort, { ...AUTH, 'x-playwright-proxy': 'localhost' })).status, 403);
  assert.equal((await upgrade(gatePort, AUTH, '/?proxy=*')).status, 403);
  assert.equal(upstream.seen.connections, before);
});

test('chromium is the only browser a client may ask for, in the x-playwright-browser header or the browser query', async () => {
  // The run-server reads the browser query when it is not empty, else the header: either one names the browser it launches.
  const refusedBefore = gate.stats().refused.forbidden;
  const before = upstream.seen.connections;
  /** The status of an upgrade; a socket that was let through is closed at once, so a failure leaves nothing open. */
  const statusOf = async (headers, path) => {
    const { status, socket } = await upgrade(gatePort, headers, path);
    socket?.destroy();
    return status;
  };
  const names = ['firefox', 'webkit', 'Chromium', 'CHROMIUM', 'android', 'electron', '_bidiChromium', 'chrome', 'msedge', 'chromium,firefox'];
  for (const name of names) {
    assert.equal(await statusOf({ ...AUTH, 'x-playwright-browser': name }), 403, `header ${JSON.stringify(name)}`);
    assert.equal(await statusOf(AUTH, `/?browser=${encodeURIComponent(name)}`), 403, `query ${JSON.stringify(name)}`);
  }
  // A query value keeps its spaces, so a padded name is another name. (A header value arrives with its surrounding
  // spaces trimmed by HTTP itself, on the gate as on the run-server, so a padded header is chromium.)
  for (const name of ['chromium ', ' chromium']) {
    assert.equal(await statusOf(AUTH, `/?browser=${encodeURIComponent(name)}`), 403, `query ${JSON.stringify(name)}`);
  }
  // A name the URL decodes to "browser" counts as the browser query, as on the run-server.
  assert.equal(await statusOf(AUTH, '/?brows%65r=firefox'), 403);
  // Given twice, even as chromium both times: the run-server would read only one of them.
  assert.equal(await statusOf(AUTH, '/?browser=chromium&browser=firefox'), 403);
  assert.equal(await statusOf(AUTH, '/?browser=firefox&browser=chromium'), 403);
  assert.equal(await statusOf(AUTH, '/?browser=chromium&browser=chromium'), 403);
  // Two headers arrive joined ("chromium, firefox"), so they never match.
  const twice = await raw(gatePort, `GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${TOKEN}\r\nx-playwright-browser: chromium\r\nx-playwright-browser: firefox\r\n\r\n`);
  assert.match(twice, /^HTTP\/1\.1 403 /);
  const same = await raw(gatePort, `GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${TOKEN}\r\nx-playwright-browser: chromium\r\nx-playwright-browser: chromium\r\n\r\n`);
  assert.match(same, /^HTTP\/1\.1 403 /);
  // A chromium query does not hide another browser in the header, nor an empty query (the run-server then reads the header).
  assert.equal(await statusOf({ ...AUTH, 'x-playwright-browser': 'firefox' }, '/?browser=chromium'), 403);
  assert.equal(await statusOf({ ...AUTH, 'x-playwright-browser': 'webkit' }, '/?browser='), 403);
  assert.equal(upstream.seen.connections, before, 'no refused upgrade reaches the run-server');
  assert.equal(gate.stats().refused.forbidden - refusedBefore, names.length * 2 + 2 + 8, 'each counts as forbidden');
});

test('chromium, by header or query, and no browser name at all still pass', async () => {
  for (const [headers, path] of [
    [{ ...AUTH, 'x-playwright-browser': 'chromium' }, '/'],
    [AUTH, '/?browser=chromium'],
    [{ ...AUTH, 'x-playwright-browser': 'chromium' }, '/?browser=chromium'],
    [{ ...AUTH, 'x-playwright-browser': 'chromium' }, '/?browser='],
    [AUTH, '/'],
  ]) {
    const before = upstream.seen.requests.length;
    const { status, socket } = await upgrade(gatePort, headers, path);
    assert.equal(status, 101, `${JSON.stringify(headers['x-playwright-browser'])} ${path}`);
    socket.destroy();
    assert.equal(upstream.seen.requests[before].url, `${UPSTREAM_PATH}${path.slice(1)}`, 'the query is passed on as written');
  }
});

test('the secret run-server path never appears in a response the gate writes', async () => {
  const replies = [
    await raw(gatePort, 'GET /json HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'),
    await raw(gatePort, 'GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'),
    await raw(gatePort, `GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${TOKEN}\r\nx-playwright-launch-options: {"env":{}}\r\n\r\n`),
  ];
  assert.match(replies[0], /^HTTP\/1\.1 404/);
  assert.match(replies[1], /^HTTP\/1\.1 401/);
  assert.match(replies[2], /^HTTP\/1\.1 403/);
  for (const r of replies) assert.doesNotMatch(r, new RegExp(SECRET));
});

test('the upstream path must be a secret of at least 32 characters, and the error never shows it', () => {
  assert.equal(MIN_UPSTREAM_PATH_SECRET, 32);
  for (const upstreamPath of [undefined, '/', '/short', 'no-leading-slash-0123456789abcdef0123', `${UPSTREAM_PATH}?x=1`, `${UPSTREAM_PATH}/../`]) {
    assert.throws(() => createGate({ token: TOKEN, upstreamPort: 1, upstreamPath }), /BROWSER_UPSTREAM_PATH must be/);
  }
  const run = spawnSync(process.execPath, [GATE_FILE], {
    env: { ...process.env, BROWSER_GATE_TOKEN: TOKEN, BROWSER_UPSTREAM_PATH: '/tooshort-secret', BROWSER_GATE_PORT: '0', BROWSER_UPSTREAM_PORT: '1' }, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /BROWSER_UPSTREAM_PATH must be/);
  assert.doesNotMatch(run.stderr, /tooshort-secret/);
});

test('the start-up log names the port but not the secret path', async (t) => {
  const child = spawn(process.execPath, [GATE_FILE], {
    env: {
      ...process.env, BROWSER_GATE_TOKEN: TOKEN, BROWSER_UPSTREAM_PATH: UPSTREAM_PATH, BROWSER_GATE_PORT: '0', BROWSER_UPSTREAM_PORT: '1', BROWSER_GATE_METRICS_PORT: '0',
      BROWSER_GATE_HEALTH_TOKEN_FILE: healthFileIn(t),
    },
  });
  let out = '';
  child.stderr.on('data', (c) => { out += c; });
  const [line] = await once(child.stdout, 'data');
  out += line;
  child.kill();
  await once(child, 'exit');
  assert.match(out, /browser-gate: listening/);
  assert.doesNotMatch(out, new RegExp(SECRET));
});

test('an upgrade to anything but websocket gets 400 and never reaches the run-server', async () => {
  const before = upstream.seen.connections;
  assert.equal((await upgrade(gatePort, { ...AUTH, Upgrade: 'h2c' })).status, 400);
  assert.equal((await upgrade(gatePort, { ...AUTH, Upgrade: 'TLS/1.0' })).status, 400);
  // The token is checked before any other answer: without it, 401 whatever the upgrade asks for.
  assert.equal((await upgrade(gatePort, { Upgrade: 'h2c' })).status, 401);
  assert.equal((await upgrade(gatePort, { Authorization: `Bearer ${'x'.repeat(64)}`, Upgrade: 'TLS/1.0' })).status, 401);
  assert.equal(upstream.seen.connections, before);
  const mixedCase = await upgrade(gatePort, { ...AUTH, Upgrade: 'WebSocket' });
  assert.equal(mixedCase.status, 101);
  mixedCase.socket.destroy();
});

test('imported ahead of another entry point (argv[1] does not exist), it neither starts nor crashes', () => {
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(GATE_FILE).href, '/nonexistent-browser-gate-entry/x.mjs'], {
    env: { ...process.env, BROWSER_GATE_TOKEN: TOKEN, BROWSER_UPSTREAM_PATH: UPSTREAM_PATH, BROWSER_GATE_PORT: '0' }, encoding: 'utf8', timeout: 10_000,
  });
  assert.doesNotMatch(run.stderr, /ENOENT|realpath|lstat/);
  assert.doesNotMatch(run.stdout, /browser-gate: listening/);
  assert.match(run.stderr, /Cannot find module|ERR_MODULE_NOT_FOUND/);
});

test('a plain HTTP request gets 404', async () => {
  const res = await new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: gatePort, path: '/json/version' }, resolve).on('error', reject).end();
  });
  res.resume();
  assert.equal(res.statusCode, 404);
});

test('a token shorter than 32 characters is refused', () => {
  assert.equal(MIN_TOKEN_LENGTH, 32);
  assert.throws(() => createGate({ token: 'short', upstreamPort: 1, upstreamPath: UPSTREAM_PATH }), /at least 32 characters/);
  const run = spawnSync(process.execPath, [GATE_FILE], {
    env: { ...process.env, BROWSER_GATE_TOKEN: 'short', BROWSER_UPSTREAM_PATH: UPSTREAM_PATH, BROWSER_GATE_PORT: '0', BROWSER_UPSTREAM_PORT: '1' }, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /BROWSER_GATE_TOKEN must be at least 32 characters/);
  assert.doesNotMatch(run.stderr, /short/);
});

// ---- Default launch options (the browser host's default of a browser with a window). ----

/**
 * A stand-in for the run-server that keeps the head of each request exactly as the gate wrote it (the request line and
 * the headers, without the blank line), answers 101 and then holds the connection.
 */
async function recordingUpstream(t) {
  const heads = [];
  const sockets = new Set();
  let connections = 0;
  const server = createTcpServer((s) => {
    connections += 1;
    sockets.add(s);
    s.on('error', () => {});
    let text = '';
    s.on('data', (chunk) => {
      if (text.includes('\r\n\r\n')) return;
      text += chunk.toString('latin1');
      const end = text.indexOf('\r\n\r\n');
      if (end < 0) return;
      heads.push(text.slice(0, end));
      s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
  });
  const port = await listen(server);
  t.after(async () => { for (const s of sockets) s.destroy(); await close(server); });
  return { port, heads, connections: () => connections };
}

/**
 * A gate on a recording upstream. send(target, headerLines) writes one authorised upgrade by hand (so header names keep
 * their spelling and may repeat) and resolves with the gate's answer up to its blank line (`text`, `status` its first
 * line) and the head the upstream received for it (undefined when nothing was forwarded).
 */
async function recordingGate(t, options = {}) {
  const up = await recordingUpstream(t);
  const g = createGate({ token: TOKEN, upstreamPort: up.port, upstreamPath: UPSTREAM_PATH, ...options });
  const sockets = new Set();
  g.on('connection', (c) => sockets.add(c));
  const port = await listen(g);
  t.after(async () => { for (const c of sockets) c.destroy(); await close(g); });
  const send = async (target, headerLines = []) => {
    const before = up.heads.length;
    const text = await new Promise((resolve, reject) => {
      let received = '';
      const lines = [`GET ${target} HTTP/1.1`, 'Host: x', 'Connection: Upgrade', 'Upgrade: websocket', `Authorization: Bearer ${TOKEN}`, ...headerLines, '', ''];
      const s = connect({ host: '127.0.0.1', port }, () => s.write(lines.join('\r\n')));
      s.on('data', (c) => {
        received += c.toString('latin1');
        if (received.includes('\r\n\r\n') && received.startsWith('HTTP/1.1 101')) { s.destroy(); resolve(received); }
      });
      s.on('close', () => resolve(received));
      s.on('error', reject);
    });
    const status = text.split('\r\n')[0];
    if (status.startsWith('HTTP/1.1 101')) await until(() => up.heads.length > before, 'the upstream to receive the request');
    return { text, status, head: up.heads[before] };
  };
  return { send, upstreamPort: up.port, connections: up.connections };
}

/** The launch-options header lines of a head, whatever their spelling. */
const launchLines = (head) => head.split('\r\n').filter((line) => /^x-playwright-launch-options:/i.test(line));
const requestLine = (head) => head.split('\r\n')[0];
const HEADED = Object.freeze({ headless: false });
const HEADED_LINE = 'x-playwright-launch-options: {"headless":false}';

test('with default launch options, a client that sends none gets them', async (t) => {
  const g = await recordingGate(t, { defaultLaunchOptions: HEADED });
  const { status, head } = await g.send('/pw?session=1', ['User-Agent: Playwright/1.63.0']);
  assert.match(status, /^HTTP\/1\.1 101/);
  assert.equal(head, [
    `GET ${UPSTREAM_PATH}?session=1 HTTP/1.1`, `Host: 127.0.0.1:${g.upstreamPort}`, 'Connection: Upgrade', 'Upgrade: websocket',
    'User-Agent: Playwright/1.63.0', HEADED_LINE,
  ].join('\r\n'));
  // An empty header or an empty query asks for no option either.
  for (const [target, lines] of [['/', ['x-playwright-launch-options: ']], ['/?launch-options=', []]]) {
    const empty = await g.send(target, lines);
    assert.match(empty.status, /^HTTP\/1\.1 101/, `${target} ${lines}`);
    assert.deepEqual(launchLines(empty.head), [HEADED_LINE], `${target} ${lines}`);
    assert.equal(requestLine(empty.head), `GET ${UPSTREAM_PATH} HTTP/1.1`);
  }
});

test("a client's own launch option wins over the default", async (t) => {
  const g = await recordingGate(t, { defaultLaunchOptions: HEADED });
  // The key order is pinned: the default's keys first, in the default's order, then the client's other keys in its order.
  const cases = [
    ['x-playwright-launch-options: {"headless":true}', '{"headless":true}'],
    ['x-playwright-launch-options: {"slowMo":50}', '{"headless":false,"slowMo":50}'],
    ['X-Playwright-Launch-Options: {"timeout":1000,"slowMo":5,"headless":true}', '{"headless":true,"timeout":1000,"slowMo":5}'],
  ];
  for (const [line, sent] of cases) {
    const { status, head } = await g.send('/pw?session=1', [line]);
    assert.match(status, /^HTTP\/1\.1 101/, line);
    assert.deepEqual(launchLines(head), [`x-playwright-launch-options: ${sent}`], line);
    assert.equal(requestLine(head), `GET ${UPSTREAM_PATH}?session=1 HTTP/1.1`, line);
  }
});

test("a client's launch-options query is replaced by the header", async (t) => {
  const g = await recordingGate(t, { defaultLaunchOptions: HEADED });
  const slowMo = encodeURIComponent('{"slowMo":50}');
  const merged = '{"headless":false,"slowMo":50}';
  const cases = [
    // [client target, client header lines, query the upstream gets, launch options the upstream gets]
    [`/pw?session=1&launch-options=${slowMo}&x=a%20b`, [], '?session=1&x=a%20b', merged],
    [`/?launch-options=${slowMo}`, [], '', merged],
    // A name written with an escape is the same parameter to the run-server.
    [`/?a=1&launch%2Doptions=${slowMo}`, [], '?a=1', merged],
    // With both, the run-server reads the query when it is not empty and ignores the header.
    [`/?launch-options=${slowMo}`, ['x-playwright-launch-options: {"headless":true}'], '', merged],
    // An empty query falls back to the header, as on the run-server.
    ['/?launch-options=&b=2', ['x-playwright-launch-options: {"headless":true}'], '?b=2', '{"headless":true}'],
  ];
  for (const [target, lines, search, sent] of cases) {
    const { status, head } = await g.send(target, lines);
    assert.match(status, /^HTTP\/1\.1 101/, target);
    assert.equal(requestLine(head), `GET ${UPSTREAM_PATH}${search} HTTP/1.1`, target);
    assert.deepEqual(launchLines(head), [`x-playwright-launch-options: ${sent}`], target);
  }
});

test('without default launch options the replayed request is unchanged', async (t) => {
  const query = encodeURIComponent('{"slowMo":5}');
  for (const options of [{}, { defaultLaunchOptions: {} }]) {
    const g = await recordingGate(t, options);
    const host = `Host: 127.0.0.1:${g.upstreamPort}`;
    const header = await g.send('/pw?session=1', ['User-Agent: Playwright/1.63.0', 'X-Playwright-Launch-Options: {"headless":true}']);
    assert.equal(header.head, [
      `GET ${UPSTREAM_PATH}?session=1 HTTP/1.1`, host, 'Connection: Upgrade', 'Upgrade: websocket', 'User-Agent: Playwright/1.63.0',
      'X-Playwright-Launch-Options: {"headless":true}',
    ].join('\r\n'), JSON.stringify(options));
    const inQuery = await g.send(`/?session=1&launch-options=${query}`);
    assert.equal(inQuery.head, [`GET ${UPSTREAM_PATH}?session=1&launch-options=${query} HTTP/1.1`, host, 'Connection: Upgrade', 'Upgrade: websocket'].join('\r\n'), JSON.stringify(options));
    const none = await g.send('/');
    assert.equal(none.head, [`GET ${UPSTREAM_PATH} HTTP/1.1`, host, 'Connection: Upgrade', 'Upgrade: websocket'].join('\r\n'), JSON.stringify(options));
  }
});

test('a default the allow rule refuses stops the gate at start', () => {
  const start = (defaultLaunchOptions) => () => createGate({ token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH, defaultLaunchOptions });
  assert.throws(start({ args: ['--no-sandbox'] }), /defaultLaunchOptions .*"args"/);
  assert.throws(start({ headless: 'no' }), /defaultLaunchOptions .*"headless"/);
  assert.throws(start({ headless: false, timeout: -1 }), /defaultLaunchOptions .*"timeout"/);
  assert.throws(start({ headless: false, executablePath: '/bin/sh' }), /defaultLaunchOptions .*"executablePath"/);
  for (const notAnObject of [['headless'], '{"headless":false}', null, true]) {
    assert.throws(start(notAnObject), /defaultLaunchOptions must be an object/, JSON.stringify(notAnObject));
  }
  assert.doesNotThrow(start({ headless: false, timeout: 0, slowMo: 10 }));
});

test('with default launch options, a request the allow rule refuses is refused', async (t) => {
  const withDefaults = await recordingGate(t, { defaultLaunchOptions: HEADED });
  const without = await recordingGate(t);
  const ok = encodeURIComponent('{"headless":true}');
  const refused = [
    ['/', ['x-playwright-launch-options: {"env":{}}']],
    ['/', ['x-playwright-launch-options: {"headless":"no"}']],
    [`/?launch-options=${encodeURIComponent('{"args":["--no-sandbox"]}')}`, []],
    // Given twice: the header under two spellings arrives joined and does not parse; the query twice is refused.
    ['/', ['x-playwright-launch-options: {"headless":true}', 'X-Playwright-Launch-Options: {"slowMo":1}']],
    [`/?launch-options=${ok}&launch-options=${ok}`, []],
    [`/?launch-options=${ok}&launch%2Doptions=${ok}`, []],
    // An empty query does not hide a refused header.
    ['/?launch-options=', ['x-playwright-launch-options: {"env":{}}']],
    ['/', ['x-playwright-proxy: *']],
  ];
  for (const [target, lines] of refused) {
    const answer = await withDefaults.send(target, lines);
    assert.match(answer.status, /^HTTP\/1\.1 403 /, `${target} ${lines}`);
    assert.equal(answer.text, (await without.send(target, lines)).text, `${target} ${lines}`);
  }
  assert.equal(withDefaults.connections(), 0, 'nothing reached the run-server');
});

// ---- The session limit, /healthz, metrics and drain (the browser service). ----

/** Polls until fn() is truthy, or fails after the deadline; with `log`, the error carries what the process printed. */
async function until(fn, what, ms = 3000, log) {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${log ? `; the gate's log so far:\n${log()}` : ''}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A plain GET; resolves with the status, headers and body. */
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject).end();
  });
}

/**
 * A port nothing listens on, for an upstream that is down. Port 1, not a port bound and released: the test files run
 * side by side, and a released port can be given to another file's listen(0) before the check connects to it.
 */
const CLOSED_PORT = 1;

/** A port to listen on next (bound, then released). */
async function freePort() {
  const s = createServer();
  const port = await listen(s);
  await close(s);
  return port;
}

/** A gate of its own on a fresh fake upstream, listening, with every onSessions call recorded; closed after the test. */
async function ownGate(t, options = {}) {
  const up = options.upstreamPort === undefined ? await fakeUpstream() : undefined;
  const g = createGate({ token: TOKEN, upstreamPort: up?.port, upstreamPath: UPSTREAM_PATH, healthToken: HEALTH_TOKEN, ...options });
  const counts = [];
  g.onSessions((n) => counts.push(n));
  // Upgraded sockets are not closed by closeAllConnections, so the test ends every connection itself.
  const sockets = new Set();
  for (const s of [g.server, g.metricsServer, up?.server]) s?.on('connection', (c) => sockets.add(c));
  const port = await listen(g.server);
  const metricsPort = g.metricsServer ? await listen(g.metricsServer) : undefined;
  t.after(async () => {
    for (const c of sockets) c.destroy();
    await close(g.server);
    if (g.metricsServer) await close(g.metricsServer);
    if (up) await close(up.server);
  });
  return { gate: g, port, metricsPort, upstream: up, counts };
}

const AUTHORISED_UPGRADE = `GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`;

/** Splits a raw HTTP response into its status line, lower-cased headers and body. */
function parseRaw(text) {
  const [head, body] = text.split('\r\n\r\n');
  const [statusLine, ...lines] = head.split('\r\n');
  const headers = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
  return { statusLine, headers, body };
}

test('the fifth session is refused busy with Retry-After', async (t) => {
  const { gate: g, port, upstream: up } = await ownGate(t, { maxSessions: 4 });
  const sockets = [];
  for (let i = 0; i < 4; i += 1) {
    const r = await upgrade(port, AUTH);
    assert.equal(r.status, 101, `session ${i + 1}`);
    sockets.push(r.socket);
  }
  t.after(() => sockets.forEach((s) => s.destroy()));
  assert.equal(g.stats().active, 4);
  assert.equal(g.stats().capacity, 4);
  const connectionsBefore = up.seen.connections;
  const reply = parseRaw(await raw(port, AUTHORISED_UPGRADE));
  assert.equal(reply.statusLine, 'HTTP/1.1 503 Service Unavailable');
  assert.equal(reply.headers['retry-after'], '2');
  assert.equal(reply.headers['x-rpa-browser'], 'busy');
  assert.equal(reply.headers.connection, 'close');
  assert.equal(Number(reply.headers['content-length']), Buffer.byteLength(reply.body));
  assert.equal((await upgrade(port, AUTH)).status, 503, 'a real HTTP client sees the 503 too');
  assert.equal(up.seen.connections, connectionsBefore, 'a refused session never reaches the run-server');
  // A wrong token still gets 401 at capacity: the engine must not wait on a token that will never work.
  assert.equal((await upgrade(port, { Authorization: `Bearer ${'x'.repeat(64)}` })).status, 401);
  const s = g.stats();
  assert.equal(s.active, 4);
  assert.equal(s.sessionsTotal, 4);
  assert.deepEqual(s.refused, { capacity: 2, draining: 0, unauthorized: 1, forbidden: 0, bad_request: 0 });
});

test('a closed session frees its slot', async (t) => {
  const { gate: g, port, counts } = await ownGate(t, { maxSessions: 2 });
  const a = await upgrade(port, AUTH);
  const b = await upgrade(port, AUTH);
  t.after(() => { a.socket.destroy(); b.socket.destroy(); });
  assert.equal((await upgrade(port, AUTH)).status, 503);
  a.socket.destroy();
  await until(() => g.stats().active === 1, 'the slot to free');
  const c = await upgrade(port, AUTH);
  assert.equal(c.status, 101);
  c.socket.destroy();
  b.socket.destroy();
  await until(() => g.stats().active === 0, 'every slot to free');
  assert.deepEqual(counts, [1, 2, 1, 2, 1, 0], 'onSessions sees every change of the active count');
  assert.equal(g.stats().sessionsTotal, 3);
});

test('a half-open close, an upstream reset or an unreachable upstream frees the slot exactly once', async (t) => {
  // The client half-closes (sends FIN, keeps reading): the slot is held until both sides have closed, then freed once.
  const half = await ownGate(t);
  const r = await upgrade(half.port, AUTH);
  assert.equal(r.status, 101);
  assert.equal(half.gate.stats().active, 1);
  r.socket.end();
  await until(() => half.gate.stats().active === 0, 'the half-closed session to free');
  await sleep(50);
  assert.deepEqual(half.counts, [1, 0]);

  // The run-server resets the connection mid-session.
  const resetting = createServer();
  resetting.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    setTimeout(() => socket.resetAndDestroy(), 20);
  });
  const resetPort = await listen(resetting);
  t.after(() => close(resetting));
  const reset = await ownGate(t, { upstreamPort: resetPort });
  const rs = await upgrade(reset.port, AUTH);
  assert.equal(rs.status, 101);
  rs.socket.on('error', () => {});
  await once(rs.socket, 'close');
  await until(() => reset.gate.stats().active === 0, 'the reset session to free');
  await sleep(50);
  assert.deepEqual(reset.counts, [1, 0]);

  // Nothing listens upstream: the client is disconnected and the slot freed once.
  const down = await ownGate(t, { upstreamPort: CLOSED_PORT });
  const closed = await raw(down.port, AUTHORISED_UPGRADE);
  assert.equal(closed, '', 'the client gets a closed connection');
  await until(() => down.gate.stats().active === 0, 'the failed session to free');
  await sleep(50);
  assert.deepEqual(down.counts, [1, 0]);
  assert.equal(down.gate.stats().sessionsTotal, 1);
});

test('drain refuses new sessions and resolves when idle', async (t) => {
  const { gate: g, port, upstream: up } = await ownGate(t);
  const open = await upgrade(port, AUTH);
  t.after(() => open.socket.destroy());
  let result;
  const drained = g.drain(10_000).then((r) => { result = r; return r; });
  assert.equal(g.stats().draining, true);
  const connectionsBefore = up.seen.connections;
  const reply = parseRaw(await raw(port, AUTHORISED_UPGRADE));
  assert.equal(reply.statusLine, 'HTTP/1.1 503 Service Unavailable');
  assert.equal(reply.headers['retry-after'], '2');
  assert.equal(reply.headers['x-rpa-browser'], 'draining');
  assert.equal(Number(reply.headers['content-length']), Buffer.byteLength(reply.body));
  assert.equal((await upgrade(port)).status, 401, 'a missing token is still 401 while draining');
  assert.equal(up.seen.connections, connectionsBefore);
  // The open session keeps working until it ends.
  open.socket.write('still here');
  const [chunk] = await once(open.socket, 'data');
  assert.equal(chunk.toString(), 'still here');
  await sleep(30);
  assert.equal(result, undefined, 'drain waits for the open session');
  open.socket.destroy();
  assert.equal(await drained, 'idle');
  assert.equal(g.stats().refused.draining, 1);
  // An idle gate drains at once.
  const idle = await ownGate(t);
  assert.equal(await idle.gate.drain(10_000), 'idle');

  await t.test("resolves 'timeout' after the drain time", async (t2) => {
    const slow = await ownGate(t2);
    const s = await upgrade(slow.port, AUTH);
    t2.after(() => s.socket.destroy());
    const started = Date.now();
    assert.equal(await slow.gate.drain(150), 'timeout');
    assert.ok(Date.now() - started >= 140);
    assert.equal(slow.gate.stats().active, 1, 'the gate itself does not cut the session; the main module exits');
  });
});

test('healthz with the health token is 200 when serving, 503 when draining or the upstream is down', async (t) => {
  const serving = await ownGate(t);
  const ok = await get(serving.port, '/healthz', HEALTH);
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'ok\n');
  // A full replica is still healthy: it is busy, not broken.
  assert.equal((await get(serving.port, '/healthz?x=1', HEALTH)).status, 200);
  assert.equal((await get(serving.port, '/healthz/', HEALTH)).status, 404, 'every other path stays 404');
  assert.equal((await get(serving.port, '/', HEALTH)).status, 404);
  const draining = serving.gate.drain(1000);
  const d = await get(serving.port, '/healthz', HEALTH);
  assert.equal(d.status, 503);
  assert.equal(d.body, 'draining\n');
  await draining;

  const down = await ownGate(t, { upstreamPort: CLOSED_PORT });
  const u = await get(down.port, '/healthz', HEALTH);
  assert.equal(u.status, 503);
  assert.equal(u.body, 'upstream down\n');
  assert.doesNotMatch(u.body + JSON.stringify(u.headers), new RegExp(SECRET));
});

test('healthz without the health token is 401 with the same answer in every state', async (t) => {
  const refusal = (r) => ({ status: r.status, body: r.body, authenticate: r.headers['www-authenticate'], type: r.headers['content-type'] });
  const expected = { status: 401, body: 'unauthorized\n', authenticate: 'Bearer', type: 'text/plain' };
  const serving = await ownGate(t);
  const down = await ownGate(t, { upstreamPort: CLOSED_PORT });
  const draining = await ownGate(t);
  draining.gate.drain(1000);
  // No header, another scheme, the session token, a metrics token, a well-formed wrong health token, the token twice.
  const wrong = [{}, { Authorization: `Basic ${HEALTH_TOKEN}` }, AUTH, METRICS, { Authorization: `Bearer ${newHealthToken()}` },
    { Authorization: `Bearer ${HEALTH_TOKEN} ${HEALTH_TOKEN}` }, { Authorization: `Bearer ${HEALTH_TOKEN}x` }];
  for (const g of [serving, down, draining]) {
    for (const headers of wrong) assert.deepEqual(refusal(await get(g.port, '/healthz', headers)), expected, JSON.stringify(headers));
    const head = await requestTo({ port: g.port, path: '/healthz', method: 'HEAD' });
    assert.equal(head.status, 401);
    assert.equal(head.body, '');
  }
  // The health token opens /healthz and nothing else: not a session, not another path.
  assert.equal((await upgrade(serving.port, HEALTH)).status, 401);
  assert.equal((await get(serving.port, '/metrics', HEALTH)).status, 404);
  assert.deepEqual(serving.gate.stats().refused, { capacity: 0, draining: 0, unauthorized: 1, forbidden: 0, bad_request: 0 });
});

test('the health token must have its form; a gate without one makes its own', () => {
  assert.match(newHealthToken(), /^rpa_ht_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(newHealthToken(), newHealthToken());
  for (const healthToken of ['', 'rpa_ht_short', `rpa_mt_${'x'.repeat(43)}`, `rpa_ht_${'x'.repeat(44)}`, `rpa_ht_${'+'.repeat(43)}`, 42, null]) {
    assert.throws(() => createGate({ token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH, healthToken }), /healthToken must be rpa_ht_/, String(healthToken));
  }
  assert.doesNotThrow(() => createGate({ token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH }));
});

test('metrics report sessions, capacity, draining and refusals, and never the token', async (t) => {
  const base = { token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH };
  assert.equal(createGate(base).metricsServer, undefined, 'no metrics server unless asked');
  assert.equal(createGate({ ...base, metricsPort: 0, metricsTokens: [METRICS_TOKEN] }).metricsServer, undefined, 'port 0 disables metrics');
  assert.equal(createGate({ ...base, metricsPort: 9464 }).metricsServer, undefined, 'no metrics server without a metrics token');
  // metricsPort and metricsTokens say a metrics server is wanted; the caller listens on it (here on a free port).
  const { gate: g, port, metricsPort } = await ownGate(t, { maxSessions: 2, metricsPort: 9464, metricsTokens: [METRICS_TOKEN] });
  assert.ok(metricsPort);
  const a = await upgrade(port, AUTH, '/some/client/path?session=very-secret-session');
  const b = await upgrade(port, { ...AUTH, 'X-Custom-Header': 'header-value-xyz' });
  t.after(() => { a.socket.destroy(); b.socket.destroy(); });
  assert.equal((await upgrade(port, AUTH)).status, 503);
  assert.equal((await upgrade(port, { Authorization: 'Bearer nope' })).status, 401);
  assert.equal((await upgrade(port, { ...AUTH, 'x-playwright-proxy': '*' })).status, 403);
  assert.equal((await upgrade(port, { ...AUTH, Upgrade: 'h2c' })).status, 400);
  const m = await get(metricsPort, '/metrics', METRICS);
  assert.equal(m.status, 200);
  assert.match(m.headers['content-type'], /^text\/plain; version=0\.0\.4/);
  const values = Object.fromEntries(m.body.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => {
    const i = l.lastIndexOf(' ');
    return [l.slice(0, i), Number(l.slice(i + 1))];
  }));
  assert.deepEqual(values, {
    rpa_browser_sessions_active: 2,
    rpa_browser_sessions_capacity: 2,
    rpa_browser_draining: 0,
    rpa_browser_sessions_total: 2,
    'rpa_browser_refused_total{reason="capacity"}': 1,
    'rpa_browser_refused_total{reason="draining"}': 0,
    'rpa_browser_refused_total{reason="unauthorized"}': 1,
    'rpa_browser_refused_total{reason="forbidden"}': 1,
    'rpa_browser_refused_total{reason="bad_request"}': 1,
  });
  for (const name of ['rpa_browser_sessions_active', 'rpa_browser_sessions_capacity', 'rpa_browser_draining']) {
    assert.match(m.body, new RegExp(`^# TYPE ${name} gauge$`, 'm'));
  }
  for (const name of ['rpa_browser_sessions_total', 'rpa_browser_refused_total']) {
    assert.match(m.body, new RegExp(`^# TYPE ${name} counter$`, 'm'));
  }
  for (const secret of [TOKEN, SECRET, METRICS_TOKEN, HEALTH_TOKEN, 'very-secret-session', '/some/client/path', 'header-value-xyz', 'X-Custom-Header', 'Bearer', 'nope']) {
    assert.ok(!m.body.toLowerCase().includes(secret.toLowerCase()), `metrics must not contain ${secret}`);
  }
  assert.equal((await get(metricsPort, '/', METRICS)).status, 404);
  assert.equal((await get(metricsPort, '/healthz', METRICS)).status, 404);
  assert.equal((await get(port, '/metrics', METRICS)).status, 404, 'metrics are not on the gate port');
  g.drain(1000);
  assert.match((await get(metricsPort, '/metrics', METRICS)).body, /^rpa_browser_draining 1$/m);
});

test('metrics need a metrics token: two for a rotation, compared by hash, and nothing else opens them', async (t) => {
  const { metricsPort } = await ownGate(t, { metricsPort: 9464, metricsTokens: [METRICS_TOKEN, METRICS_TOKEN_NEXT] });
  for (const token of [METRICS_TOKEN, METRICS_TOKEN_NEXT]) {
    const ok = await get(metricsPort, '/metrics', { Authorization: `Bearer ${token}` });
    assert.equal(ok.status, 200);
    assert.match(ok.body, /^rpa_browser_sessions_capacity 4$/m);
    assert.equal((await requestTo({ port: metricsPort, path: '/metrics', method: 'HEAD', headers: { Authorization: `Bearer ${token}` } })).status, 200);
  }
  for (const headers of [{}, AUTH, HEALTH, { Authorization: `Bearer rpa_mt_${'z'.repeat(43)}` }, { Authorization: `Bearer ${METRICS_TOKEN}x` }, { Authorization: METRICS_TOKEN }]) {
    const r = await get(metricsPort, '/metrics', headers);
    assert.deepEqual([r.status, r.body, r.headers['www-authenticate']], [401, 'unauthorized\n', 'Bearer'], JSON.stringify(headers));
    assert.doesNotMatch(r.body, /rpa_browser_/);
  }
  for (const metricsTokens of [[], ['rpa_mt_short'], [METRICS_TOKEN, METRICS_TOKEN_NEXT, METRICS_TOKEN], [HEALTH_TOKEN], METRICS_TOKEN, [`rpa_mt_${'x'.repeat(42)}`]]) {
    assert.throws(() => createGate({ token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH, metricsPort: 9464, metricsTokens }), /metricsTokens must be/, JSON.stringify(metricsTokens));
  }
});

test('a metrics token file holds one or two tokens; anything else is refused without its text', () => {
  assert.deepEqual(parseMetricsTokens(`${METRICS_TOKEN}\n`), [METRICS_TOKEN]);
  assert.deepEqual(parseMetricsTokens(`\uFEFF${METRICS_TOKEN}\r\n${METRICS_TOKEN_NEXT}\r\n`), [METRICS_TOKEN, METRICS_TOKEN_NEXT]);
  for (const text of ['', '\n', 'rpa_mt_short\n', `${METRICS_TOKEN}\n\n${METRICS_TOKEN_NEXT}\n`, `${METRICS_TOKEN}\n${METRICS_TOKEN_NEXT}\n${METRICS_TOKEN}\n`, `${METRICS_TOKEN} x\n`, HEALTH_TOKEN]) {
    assert.throws(() => parseMetricsTokens(text), (err) => /one or two lines/.test(err.message) && !/test-|rpa_mt_short/.test(err.message), JSON.stringify(text));
  }
});

test('the session limit must be 1-64', () => {
  for (const maxSessions of [0, 65, 1.5, -1, NaN, '4']) {
    assert.throws(() => createGate({ token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH, maxSessions }), /maxSessions must be a whole number from 1 to 64/);
  }
  assert.equal(createGate({ token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH, maxSessions: 64 }).stats().capacity, 64);
  assert.equal(createGate({ token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH }).stats().capacity, 4, 'the default is 4');
});

/** A health token file path of the test's own, in a folder that does not exist yet (the gate makes it). */
function healthFileIn(t) {
  return join(tempDir(t), 'health', 'health-token');
}

/**
 * Runs the gate as the main module; resolves once it listens, with its port, a log reader and the health token it wrote
 * (healthToken(), read from its file). An env value of undefined unsets it.
 */
async function spawnGate(t, env) {
  const healthFile = healthFileIn(t);
  const child = spawn(process.execPath, [GATE_FILE], {
    env: {
      ...process.env, BROWSER_GATE_TOKEN: TOKEN, BROWSER_UPSTREAM_PATH: UPSTREAM_PATH, BROWSER_GATE_PORT: '0', BROWSER_GATE_METRICS_PORT: '0',
      BROWSER_GATE_HEALTH_TOKEN_FILE: healthFile, ...env,
    },
  });
  let log = '';
  child.stdout.on('data', (c) => { log += c; });
  child.stderr.on('data', (c) => { log += c; });
  const exited = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  // "listening on :3000", or "listening on 127.0.0.1:3000" with BROWSER_GATE_HOST.
  await until(() => /listening on \S*:(\d+)/.test(log), 'the gate to listen', 10_000, () => log);
  const file = env?.BROWSER_GATE_HEALTH_TOKEN_FILE ?? healthFile;
  return { child, exited, port: Number(/listening on \S*:(\d+)/.exec(log)[1]), log: () => log, healthFile: file, healthToken: () => readFileSync(file, 'utf8').trim() };
}

/** A metrics token file of the test's own with the test's metrics token; returns its path. */
function metricsTokenFile(t, content = `${METRICS_TOKEN}\n`) {
  return fileIn(tempDir(t), 'metrics-token', content);
}

/**
 * spawnGate with a metrics port from freePort(), waiting for the metrics line. The port is released before the gate binds
 * it, so another process can take it in between; the gate then logs "cannot listen for metrics: EADDRINUSE" and exits 1
 * (BROWSER_GATE_METRICS_PORT=0 means metrics off, so the gate cannot pick the port itself). That start is repeated with a
 * new port, three times at most. `where` is the address in the line: '' (no host), '127.0.0.1' or '[::1]'. The result
 * has the metrics port as `metricsPort`. The wait is the 10 s spawnGate gives a process to start: the line is printed by
 * the same start.
 */
async function spawnGateWithMetrics(t, env, where = '') {
  const tokenFile = metricsTokenFile(t);
  for (let attempt = 1; ; attempt++) {
    const metricsPort = await freePort();
    const g = await spawnGate(t, { BROWSER_GATE_METRICS_TOKEN_FILE: tokenFile, ...env, BROWSER_GATE_METRICS_PORT: String(metricsPort) });
    const line = `browser-gate: metrics on ${where}:${metricsPort}/metrics`;
    await until(() => g.log().includes(line) || g.log().includes('cannot listen for metrics'), 'the metrics line', 10_000, g.log);
    if (g.log().includes(line)) return Object.assign(g, { metricsPort });
    if (attempt === 3) throw new Error(`the gate could not bind a metrics port in 3 tries; its log:\n${g.log()}`);
    g.child.kill('SIGKILL');
    await g.exited;
  }
}

/** For the tests that send SIGTERM to the main module: on Windows a signalled process ends at once, with no handler run. */
const NO_SIGTERM = { skip: process.platform === 'win32' ? 'Windows has no SIGTERM: the process ends without the drain' : false };

test('the main module validates the session limit, drain time and metrics port', () => {
  const cases = [
    [{ BROWSER_GATE_MAX_SESSIONS: '0' }, /BROWSER_GATE_MAX_SESSIONS must be a whole number from 1 to 64/],
    [{ BROWSER_GATE_MAX_SESSIONS: '65' }, /BROWSER_GATE_MAX_SESSIONS/],
    [{ BROWSER_GATE_MAX_SESSIONS: '4.5' }, /BROWSER_GATE_MAX_SESSIONS/],
    [{ BROWSER_GATE_MAX_SESSIONS: 'four' }, /BROWSER_GATE_MAX_SESSIONS/],
    [{ BROWSER_GATE_DRAIN_SECONDS: '0' }, /BROWSER_GATE_DRAIN_SECONDS must be a whole number of seconds from 1 to 86400/],
    [{ BROWSER_GATE_DRAIN_SECONDS: '-5' }, /BROWSER_GATE_DRAIN_SECONDS/],
    [{ BROWSER_GATE_DRAIN_SECONDS: '86401' }, /BROWSER_GATE_DRAIN_SECONDS/],
    [{ BROWSER_GATE_DRAIN_SECONDS: '10m' }, /BROWSER_GATE_DRAIN_SECONDS/],
    [{ BROWSER_GATE_METRICS_PORT: '65536' }, /BROWSER_GATE_METRICS_PORT must be a port from 1 to 65535, or 0 to turn metrics off/],
    [{ BROWSER_GATE_METRICS_PORT: 'x' }, /BROWSER_GATE_METRICS_PORT/],
  ];
  for (const [env, message] of cases) {
    const run = spawnSync(process.execPath, [GATE_FILE], {
      env: { ...process.env, BROWSER_GATE_TOKEN: TOKEN, BROWSER_UPSTREAM_PATH: UPSTREAM_PATH, BROWSER_GATE_PORT: '0', BROWSER_UPSTREAM_PORT: '1', ...env }, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(run.status, 1, JSON.stringify(env));
    assert.match(run.stderr, message, JSON.stringify(env));
    assert.doesNotMatch(run.stderr + run.stdout, new RegExp(`${TOKEN}|${SECRET}`));
  }
});

test('on SIGTERM the main module drains: healthz 503, new sessions refused, exit 0 when the last session closes', NO_SIGTERM, async (t) => {
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const g = await spawnGateWithMetrics(t, { BROWSER_UPSTREAM_PORT: String(up.port), BROWSER_GATE_MAX_SESSIONS: '3' });
  const { metricsPort } = g;
  assert.match((await get(metricsPort, '/metrics', METRICS)).body, /^rpa_browser_sessions_capacity 3$/m);
  const healthFile = g.healthFile;
  const health = { Authorization: `Bearer ${g.healthToken()}` };
  assert.equal((await get(g.port, '/healthz', health)).status, 200);
  const open = await upgrade(g.port, AUTH);
  assert.equal(open.status, 101);
  t.after(() => open.socket.destroy());
  g.child.kill('SIGTERM');
  await until(() => /draining/.test(g.log()), 'the drain log line');
  assert.match(g.log(), /SIGTERM: draining, refusing new sessions; 1 session open, waiting up to 600 s/);
  assert.equal((await get(g.port, '/healthz', health)).status, 503);
  assert.equal((await get(g.port, '/healthz')).status, 401, 'without the health token the drain does not show');
  assert.equal(parseRaw(await raw(g.port, AUTHORISED_UPGRADE)).headers['x-rpa-browser'], 'draining');
  await sleep(100);
  assert.equal(g.child.exitCode, null, 'the gate stays up while a session is open');
  open.socket.destroy();
  const [code] = await g.exited;
  assert.equal(code, 0);
  assert.equal(existsSync(healthFile), false, 'a clean stop removes the health token file');
  assert.doesNotMatch(g.log(), new RegExp(`${TOKEN}|${SECRET}|${health.Authorization.slice(7)}`));
});

test('the main module exits 0 when the drain time passes, and at once on a second SIGTERM', NO_SIGTERM, async (t) => {
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const timed = await spawnGate(t, { BROWSER_UPSTREAM_PORT: String(up.port), BROWSER_GATE_DRAIN_SECONDS: '1' });
  const s1 = await upgrade(timed.port, AUTH);
  t.after(() => s1.socket.destroy());
  const started = Date.now();
  timed.child.kill('SIGTERM');
  const [code] = await timed.exited;
  assert.equal(code, 0);
  assert.ok(Date.now() - started >= 900, `exited after ${Date.now() - started} ms`);

  const twice = await spawnGate(t, { BROWSER_UPSTREAM_PORT: String(up.port), BROWSER_GATE_DRAIN_SECONDS: '600' });
  const s2 = await upgrade(twice.port, AUTH);
  t.after(() => s2.socket.destroy());
  twice.child.kill('SIGTERM');
  await until(() => /draining/.test(twice.log()), 'the drain log line');
  const second = Date.now();
  twice.child.kill('SIGTERM');
  const [code2] = await twice.exited;
  assert.equal(code2, 0);
  assert.ok(Date.now() - second < 2000);
});

// ---- Review round 2: a run-server that never accepts, 400/403 before busy and draining, HEAD /healthz, dual-stack. ----

/** A plain request with any method, host and headers; resolves with the status, headers and body. */
function requestTo({ host = '127.0.0.1', port, path, method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    request({ host, port, path, method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject).end();
  });
}

/** TEST-NET-1 (RFC 5737): never routed, so a connect to it hangs instead of being refused. */
const BLACKHOLE = '192.0.2.1';
async function connectHangs() {
  return new Promise((resolve) => {
    const s = connect({ host: BLACKHOLE, port: 9 });
    const timer = setTimeout(() => { s.destroy(); resolve(true); }, 400);
    s.on('error', () => { clearTimeout(timer); resolve(false); });
    s.on('connect', () => { clearTimeout(timer); s.destroy(); resolve(false); });
  });
}

test('a run-server that never accepts: the client giving up or the connect timeout frees the slot', async (t) => {
  if (!(await connectHangs())) return t.skip(`a connect to ${BLACKHOLE} does not hang on this network`);
  const hung = await ownGate(t, { upstreamHost: BLACKHOLE, upstreamPort: 9, upstreamConnectTimeoutMs: 5000 });
  // The client sends FIN (half-close) while the gate is still connecting upstream.
  const s1 = connect({ host: '127.0.0.1', port: hung.port }, () => s1.write(AUTHORISED_UPGRADE));
  s1.on('error', () => {});
  await until(() => hung.gate.stats().active === 1, 'the session to start');
  const ended = Date.now();
  s1.end();
  await until(() => hung.gate.stats().active === 0, 'the half-closed session to free', 1000);
  assert.ok(Date.now() - ended < 1000);
  // The client closes the connection.
  const s2 = connect({ host: '127.0.0.1', port: hung.port }, () => s2.write(AUTHORISED_UPGRADE));
  await until(() => hung.gate.stats().active === 1, 'the second session to start');
  s2.destroy();
  await until(() => hung.gate.stats().active === 0, 'the closed session to free', 1000);
  assert.deepEqual(hung.counts, [1, 0, 1, 0]);

  // The client waits forever: the connect timeout ends the attempt and closes the client connection.
  const timed = await ownGate(t, { upstreamHost: BLACKHOLE, upstreamPort: 9, upstreamConnectTimeoutMs: 300 });
  const started = Date.now();
  const reply = await raw(timed.port, AUTHORISED_UPGRADE);
  const took = Date.now() - started;
  assert.equal(reply, '', 'the client gets a closed connection');
  assert.ok(took >= 250 && took < 3000, `closed after ${took} ms`);
  await until(() => timed.gate.stats().active === 0, 'the timed-out session to free', 1000);
  assert.deepEqual(timed.counts, [1, 0]);
});

test('401, 400 and 403 still win over busy and draining', async (t) => {
  const { gate: g, port } = await ownGate(t, { maxSessions: 1 });
  const open = await upgrade(port, AUTH);
  t.after(() => open.socket.destroy());
  for (const phase of ['busy', 'draining']) {
    if (phase === 'draining') g.drain(10_000);
    assert.equal((await upgrade(port, { Upgrade: 'h2c' })).status, 401, `${phase}: no token`);
    assert.equal((await upgrade(port, { ...AUTH, Upgrade: 'h2c' })).status, 400, `${phase}: not a WebSocket upgrade`);
    assert.equal((await upgrade(port, { ...AUTH, 'x-playwright-proxy': '*' })).status, 403, `${phase}: a refused option`);
    assert.equal((await upgrade(port, { ...AUTH, 'x-playwright-launch-options': '{"env":{}}' })).status, 403, `${phase}: a refused launch option`);
    assert.equal((await upgrade(port, AUTH)).status, 503, `${phase}: a good request gets 503`);
  }
  assert.deepEqual(g.stats().refused, { capacity: 1, draining: 1, unauthorized: 2, forbidden: 4, bad_request: 2 });
});

test('HEAD /healthz answers like GET, without a body', async (t) => {
  const serving = await ownGate(t);
  const ok = await requestTo({ port: serving.port, path: '/healthz', method: 'HEAD', headers: HEALTH });
  assert.equal(ok.status, 200);
  assert.equal(ok.body, '');
  assert.equal((await requestTo({ port: serving.port, path: '/healthz', method: 'POST', headers: HEALTH })).status, 404, 'other methods stay 404');
  serving.gate.drain(1000);
  assert.equal((await requestTo({ port: serving.port, path: '/healthz', method: 'HEAD', headers: HEALTH })).status, 503);
  const down = await ownGate(t, { upstreamPort: CLOSED_PORT });
  assert.equal((await requestTo({ port: down.port, path: '/healthz', method: 'HEAD', headers: HEALTH })).status, 503);
});

/** Whether this machine has an IPv6 loopback to test the dual-stack bind on. */
async function hasIpv6Loopback() {
  const s = createServer();
  try {
    await new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, '::1', resolve); });
    await close(s);
    return true;
  } catch {
    return false;
  }
}

test('the main module listens on IPv4 and IPv6 (dual-stack) for sessions and metrics', async (t) => {
  if (!(await hasIpv6Loopback())) return t.skip('no IPv6 loopback on this machine');
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const g = await spawnGateWithMetrics(t, { BROWSER_UPSTREAM_PORT: String(up.port) });
  const { metricsPort } = g;
  const health = { Authorization: `Bearer ${g.healthToken()}` };
  for (const host of ['127.0.0.1', '::1']) {
    assert.equal((await requestTo({ host, port: g.port, path: '/healthz', headers: health })).status, 200, `healthz on ${host}`);
    assert.equal((await requestTo({ host, port: metricsPort, path: '/metrics', headers: METRICS })).status, 200, `metrics on ${host}`);
  }
});

// ---- TLS, a token file and a bind address (the gate on a machine without a container in front of it). ----

/** A directory of the test's own for key, certificate and token files, removed after it. */
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rpa-gate-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A file in dir with this content, readable by the owner only; returns its path. */
function fileIn(dir, name, content) {
  const path = join(dir, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}

/** An upgrade request over TLS; the certificate is its own trust anchor and names no host, so the name is not checked. */
function upgradeTls(port, cert, headers = {}, path = '/pw?session=1') {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: '127.0.0.1', port, path, ca: cert, checkServerIdentity: () => undefined, agent: false,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers },
    });
    req.on('upgrade', (res, socket) => resolve({ status: res.statusCode, socket, fingerprint: socket.getPeerCertificate().fingerprint256 }));
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode }); });
    req.on('error', reject);
    req.end();
  });
}

/** What a plain-text request gets back until the connection ends. A reset counts as the end, not as a failure. */
function rawUntilClosed(port, text) {
  return new Promise((resolve) => {
    const chunks = [];
    const s = connect({ host: '127.0.0.1', port }, () => s.write(text));
    s.on('data', (c) => chunks.push(c));
    s.on('error', () => {});
    s.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
  });
}

/**
 * Runs the gate as the main module with a start-up mistake in env and waits for it to exit. An env value of undefined
 * unsets it. The health token file is in a folder of the system's temporary folder that the start never reaches.
 */
function startUp(env) {
  return spawnSync(process.execPath, [GATE_FILE], {
    env: {
      ...process.env, BROWSER_GATE_TOKEN: TOKEN, BROWSER_UPSTREAM_PATH: UPSTREAM_PATH, BROWSER_GATE_PORT: '0', BROWSER_UPSTREAM_PORT: '1', BROWSER_GATE_METRICS_PORT: '0',
      BROWSER_GATE_HEALTH_TOKEN_FILE: join(tmpdir(), `rpa-gate-test-unused-${process.pid}`, 'health-token'), ...env,
    },
    encoding: 'utf8', timeout: 10_000,
  });
}

test('with tls an authorised wss upgrade is forwarded and a plain ws upgrade to the same port gets no 101', async (t) => {
  const { key, cert, fingerprint } = selfSignedCert();
  const { gate: g, port, upstream: up } = await ownGate(t, { tls: { key, cert } });
  const { status, socket, fingerprint: served } = await upgradeTls(port, cert, AUTH);
  assert.equal(status, 101);
  assert.equal(served, fingerprint, 'the gate serves the certificate it was given');
  socket.write('ping');
  const [chunk] = await once(socket, 'data');
  assert.equal(chunk.toString(), 'ping');
  socket.destroy();
  assert.equal(up.seen.requests.length, 1);
  assert.equal(up.seen.requests[0].url, `${UPSTREAM_PATH}?session=1`);
  assert.equal(up.seen.requests[0].headers.authorization, undefined, 'the token is not passed on to the run-server');
  // The same checks apply over TLS.
  assert.equal((await upgradeTls(port, cert)).status, 401);
  assert.equal((await upgradeTls(port, cert, { ...AUTH, 'x-playwright-proxy': '*' })).status, 403);
  await until(() => g.stats().active === 0, 'the session to end');

  const plain = await rawUntilClosed(port, AUTHORISED_UPGRADE);
  assert.doesNotMatch(plain, /HTTP\/1\.1 101/);
  assert.equal(up.seen.connections, 1, 'a plain-text upgrade never reaches the run-server');
  assert.equal(g.stats().sessionsTotal, 1);
  // Half a pair, or an empty one, would make a TLS server with nothing to serve.
  for (const tls of [{ key }, { cert }, {}, 'on', { key: '', cert }, { key, cert: '' }, { key: '', cert: '' }]) {
    assert.throws(() => createGate({ token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH, tls }), /tls must be \{ key, cert \}/);
  }
});

test('small messages are sent at once: Nagle is off on the session socket (plain and TLS) and on the socket to the run-server', async (t) => {
  const { key, cert } = selfSignedCert();
  for (const tls of [undefined, { key, cert }]) {
    const { gate: g, port, upstream: up } = await ownGate(t, tls ? { tls } : {});
    const setNoDelay = mock.method(Socket.prototype, 'setNoDelay');
    t.after(() => setNoDelay.mock.restore());
    let session;
    // Runs before the gate's own handler: the calls counted are the ones the gate makes for this session.
    g.server.prependListener('upgrade', (_req, socket) => { session = socket; setNoDelay.mock.resetCalls(); });
    const { status, socket } = tls ? await upgradeTls(port, cert, AUTH) : await upgrade(port, AUTH);
    assert.equal(status, 101);
    socket.write('ping');
    await once(socket, 'data');
    const on = setNoDelay.mock.calls.filter((c) => c.arguments[0] === true).map((c) => c.this);
    assert.ok(on.includes(session), `the session socket (${tls ? 'tls' : 'plain'})`);
    assert.ok(on.some((s) => s !== session && s.remotePort === up.port), `the socket to the run-server (${tls ? 'tls' : 'plain'})`);
    socket.destroy();
    setNoDelay.mock.restore();
  }
});

test('the main module serves TLS from the key and certificate files, and says so at start', async (t) => {
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const { key, cert, fingerprint } = selfSignedCert();
  const dir = tempDir(t);
  const g = await spawnGate(t, {
    BROWSER_GATE_TLS_KEY_FILE: fileIn(dir, 'gate.key', key), BROWSER_GATE_TLS_CERT_FILE: fileIn(dir, 'gate.crt', cert),
    BROWSER_UPSTREAM_PORT: String(up.port),
  });
  assert.match(g.log(), /browser-gate: listening on :\d+ with TLS \(max sessions 4\)/);
  const { status, socket, fingerprint: served } = await upgradeTls(g.port, cert, AUTH);
  assert.equal(status, 101);
  assert.equal(served, fingerprint);
  socket.destroy();
  assert.doesNotMatch(await rawUntilClosed(g.port, AUTHORISED_UPGRADE), /HTTP\/1\.1 101/);
  assert.doesNotMatch(g.log(), /PRIVATE KEY/);
});

test("the token file's content is used and trimmed", async (t) => {
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  // Spaces, a Windows line end and the byte order mark some editors and shells put first are all trimmed.
  const tokenFile = fileIn(tempDir(t), 'token', `\uFEFF  ${TOKEN}\r\n`);
  const g = await spawnGate(t, { BROWSER_GATE_TOKEN: undefined, BROWSER_GATE_TOKEN_FILE: tokenFile, BROWSER_UPSTREAM_PORT: String(up.port) });
  const ok = await upgrade(g.port, AUTH);
  assert.equal(ok.status, 101);
  ok.socket.destroy();
  assert.equal((await upgrade(g.port, { Authorization: `Bearer ${TOKEN.slice(0, -1)}x` })).status, 401);
  assert.doesNotMatch(g.log(), new RegExp(TOKEN));
  // An empty BROWSER_GATE_TOKEN (a compose file that passes the variable through) counts as unset.
  const empty = await spawnGate(t, { BROWSER_GATE_TOKEN: '', BROWSER_GATE_TOKEN_FILE: tokenFile, BROWSER_UPSTREAM_PORT: String(up.port) });
  const again = await upgrade(empty.port, AUTH);
  assert.equal(again.status, 101);
  again.socket.destroy();
});

test('both token sources set exits 1 with a message naming both', (t) => {
  const tokenFile = fileIn(tempDir(t), 'token', `${TOKEN}\n`);
  const run = startUp({ BROWSER_GATE_TOKEN_FILE: tokenFile });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^browser-gate: set BROWSER_GATE_TOKEN or BROWSER_GATE_TOKEN_FILE, not both$/m);
  assert.doesNotMatch(run.stderr + run.stdout, new RegExp(TOKEN));
});

test('a token file that cannot be read or holds a short token exits 1 without showing its content', (t) => {
  const dir = tempDir(t);
  const missing = startUp({ BROWSER_GATE_TOKEN: undefined, BROWSER_GATE_TOKEN_FILE: join(dir, 'no-such-file') });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^browser-gate: cannot read BROWSER_GATE_TOKEN_FILE: ENOENT$/m);
  const short = startUp({ BROWSER_GATE_TOKEN: undefined, BROWSER_GATE_TOKEN_FILE: fileIn(dir, 'token', 'short-token-content\n') });
  assert.equal(short.status, 1);
  assert.match(short.stderr, /^browser-gate: BROWSER_GATE_TOKEN_FILE must hold a token of at least 32 characters$/m);
  assert.doesNotMatch(short.stderr + short.stdout, /short-token-content/);
});

test('a token file in UTF-16 or with a space inside the token exits 1 with the fix, without showing its content', (t) => {
  const dir = tempDir(t);
  const expected = /^browser-gate: BROWSER_GATE_TOKEN_FILE must hold ASCII or UTF-8 text without spaces$/m;
  // What Windows PowerShell 5.1 writes with > or Out-File: UTF-16LE with a byte order mark.
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${TOKEN}\r\n`, 'utf16le')]);
  const cases = [
    ['UTF-16LE', fileIn(dir, 'token-utf16', utf16)],
    ['a short UTF-16LE token', fileIn(dir, 'token-utf16-short', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('abc\r\n', 'utf16le')]))],
    ['an inner space', fileIn(dir, 'token-space', `${TOKEN.slice(0, 32)} ${TOKEN.slice(32)}\n`)],
    ['an inner line end', fileIn(dir, 'token-lines', `${TOKEN.slice(0, 32)}\n${TOKEN.slice(32)}\n`)],
    ['a character outside ASCII', fileIn(dir, 'token-accent', `${TOKEN}\u00e9\n`)],
  ];
  for (const [what, tokenFile] of cases) {
    const run = startUp({ BROWSER_GATE_TOKEN: undefined, BROWSER_GATE_TOKEN_FILE: tokenFile });
    assert.equal(run.status, 1, what);
    assert.match(run.stderr, expected, what);
    assert.doesNotMatch(run.stderr + run.stdout, new RegExp(`${TOKEN.slice(0, 16)}|listening`), what);
  }
});

test('only one of the two TLS files exits 1', (t) => {
  const { key, cert } = selfSignedCert();
  const dir = tempDir(t);
  const only = [{ BROWSER_GATE_TLS_KEY_FILE: fileIn(dir, 'gate.key', key) }, { BROWSER_GATE_TLS_CERT_FILE: fileIn(dir, 'gate.crt', cert) }];
  for (const env of only) {
    const run = startUp(env);
    assert.equal(run.status, 1, Object.keys(env)[0]);
    assert.match(run.stderr, /^browser-gate: set BROWSER_GATE_TLS_KEY_FILE and BROWSER_GATE_TLS_CERT_FILE together, or neither$/m);
    assert.doesNotMatch(run.stdout, /listening/);
  }
});

test('TLS files that cannot be read or do not hold a key and its certificate exit 1', (t) => {
  const { key, cert } = selfSignedCert();
  const dir = tempDir(t);
  const keyFile = fileIn(dir, 'gate.key', key);
  const certFile = fileIn(dir, 'gate.crt', cert);
  const missing = startUp({ BROWSER_GATE_TLS_KEY_FILE: keyFile, BROWSER_GATE_TLS_CERT_FILE: join(dir, 'no-such-file') });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^browser-gate: cannot read BROWSER_GATE_TLS_CERT_FILE: ENOENT$/m);
  const unusable = [
    { BROWSER_GATE_TLS_KEY_FILE: keyFile, BROWSER_GATE_TLS_CERT_FILE: fileIn(dir, 'not-a.crt', 'not a certificate\n') },
    // A certificate made for another key.
    { BROWSER_GATE_TLS_KEY_FILE: keyFile, BROWSER_GATE_TLS_CERT_FILE: fileIn(dir, 'other.crt', selfSignedCert().cert) },
    // The two files swapped.
    { BROWSER_GATE_TLS_KEY_FILE: certFile, BROWSER_GATE_TLS_CERT_FILE: keyFile },
  ];
  for (const env of unusable) {
    const run = startUp(env);
    assert.equal(run.status, 1, env.BROWSER_GATE_TLS_CERT_FILE);
    assert.match(run.stderr, /^browser-gate: BROWSER_GATE_TLS_KEY_FILE and BROWSER_GATE_TLS_CERT_FILE do not hold a usable key and its certificate \(\w+\)$/m);
    assert.doesNotMatch(run.stderr + run.stdout, /PRIVATE KEY|listening/);
  }
});

/** Whether a TCP connect to host:port succeeds within a second. */
function reachable(host, port) {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    const done = (result) => { s.destroy(); resolve(result); };
    s.setTimeout(1000, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** Every address of this machine but 127.0.0.1: the addresses of its network interfaces and, where there is one, the IPv6 loopback. */
async function otherLocalAddresses() {
  const others = Object.values(networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
  if (await hasIpv6Loopback()) others.push('::1');
  return others;
}

/** A plain GET over TLS (with the health token unless headers say otherwise); resolves with the status and body. */
function getTls(port, cert, path, host = '127.0.0.1', headers = HEALTH) {
  return new Promise((resolve, reject) => {
    httpsRequest({ host, port, path, ca: cert, checkServerIdentity: () => undefined, agent: false, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject).end();
  });
}

/** The key and certificate of a fresh self-signed pair as files, and the certificate text. */
function tlsFiles(t) {
  const { key, cert } = selfSignedCert();
  const dir = tempDir(t);
  return { cert, env: { BROWSER_GATE_TLS_KEY_FILE: fileIn(dir, 'gate.key', key), BROWSER_GATE_TLS_CERT_FILE: fileIn(dir, 'gate.crt', cert) } };
}

test('BROWSER_GATE_HOST=127.0.0.1 listens on loopback only', async (t) => {
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  // Without TLS and without BROWSER_GATE_METRICS_HOST, the metrics port follows the bind address.
  const g = await spawnGateWithMetrics(t, { BROWSER_GATE_HOST: '127.0.0.1', BROWSER_UPSTREAM_PORT: String(up.port) }, '127.0.0.1');
  const { metricsPort } = g;
  assert.match(g.log(), new RegExp(`browser-gate: listening on 127\\.0\\.0\\.1:${g.port} \\(max sessions 4\\)`));
  assert.equal((await requestTo({ port: g.port, path: '/healthz', headers: { Authorization: `Bearer ${g.healthToken()}` } })).status, 200);
  assert.equal((await requestTo({ port: metricsPort, path: '/metrics', headers: METRICS })).status, 200);
  const others = await otherLocalAddresses();
  if (others.length === 0) return t.skip('this machine has no address but 127.0.0.1');
  for (const host of others) {
    assert.equal(await reachable(host, g.port), false, `sessions on ${host}`);
    assert.equal(await reachable(host, metricsPort), false, `metrics on ${host}`);
  }
});

test('BROWSER_GATE_HOST=::1 listens on the IPv6 loopback and the start line shows [::1]:port', async (t) => {
  if (!(await hasIpv6Loopback())) return t.skip('no IPv6 loopback on this machine');
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const g = await spawnGate(t, { BROWSER_GATE_HOST: '::1', BROWSER_UPSTREAM_PORT: String(up.port) });
  assert.match(g.log(), new RegExp(`browser-gate: listening on \\[::1\\]:${g.port} \\(max sessions 4\\)`));
  assert.equal((await requestTo({ host: '::1', port: g.port, path: '/healthz', headers: { Authorization: `Bearer ${g.healthToken()}` } })).status, 200);
  assert.equal(await reachable('127.0.0.1', g.port), false, 'not on 127.0.0.1');
});

test('healthz answers over TLS', async (t) => {
  const { key, cert } = selfSignedCert();
  const serving = await ownGate(t, { tls: { key, cert } });
  const ok = await getTls(serving.port, cert, '/healthz');
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'ok\n');
  assert.equal((await getTls(serving.port, cert, '/')).status, 404);
  serving.gate.drain(1000);
  const draining = await getTls(serving.port, cert, '/healthz');
  assert.equal(draining.status, 503);
  assert.equal(draining.body, 'draining\n');
  assert.deepEqual(await getTls(serving.port, cert, '/healthz', '127.0.0.1', {}), { status: 401, body: 'unauthorized\n' });
});

// ---- With TLS the metrics port serves TLS too, with the same certificate, and listens where it listens without TLS. ----

test('with TLS and BROWSER_GATE_HOST set to another address, metrics listen there too, over TLS', async (t) => {
  const [other] = (await otherLocalAddresses()).filter((a) => a !== '::1').reverse();
  if (other === undefined) return t.skip('this machine has no IPv4 address but 127.0.0.1');
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const { env, cert } = tlsFiles(t);
  const g = await spawnGateWithMetrics(t, { ...env, BROWSER_GATE_HOST: other, BROWSER_UPSTREAM_PORT: String(up.port) }, other);
  const { metricsPort } = g;
  assert.ok(g.log().includes(`browser-gate: metrics on ${other}:${metricsPort}/metrics with TLS`), g.log());
  assert.equal((await getTls(metricsPort, cert, '/metrics', other, METRICS)).status, 200);
  assert.equal(await reachable('127.0.0.1', metricsPort), false, 'metrics on 127.0.0.1');
  // The session port is on the named address, with TLS, and not on 127.0.0.1.
  assert.equal((await getTls(g.port, cert, '/healthz', other, { Authorization: `Bearer ${g.healthToken()}` })).status, 200);
  assert.equal(await reachable('127.0.0.1', g.port), false, 'sessions on 127.0.0.1');
});

test('with TLS and no BROWSER_GATE_METRICS_HOST, metrics listen without a host like the session port, over TLS only', async (t) => {
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const { env, cert } = tlsFiles(t);
  // An empty BROWSER_GATE_METRICS_HOST counts as unset.
  const g = await spawnGateWithMetrics(t, { ...env, BROWSER_GATE_METRICS_HOST: '', BROWSER_UPSTREAM_PORT: String(up.port) });
  const { metricsPort } = g;
  assert.ok(g.log().includes(`browser-gate: metrics on :${metricsPort}/metrics with TLS`), g.log());
  const hosts = (await hasIpv6Loopback()) ? ['127.0.0.1', '::1'] : ['127.0.0.1'];
  for (const host of hosts) {
    const m = await getTls(metricsPort, cert, '/metrics', host, METRICS);
    assert.equal(m.status, 200, `metrics on ${host}`);
    assert.match(m.body, /^rpa_browser_sessions_capacity 4$/m);
    assert.deepEqual(await getTls(metricsPort, cert, '/metrics', host, {}), { status: 401, body: 'unauthorized\n' }, `no token on ${host}`);
  }
  // A plain-text request to the metrics port, even with the token, gets no metrics.
  assert.doesNotMatch(await rawUntilClosed(metricsPort, `GET /metrics HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${METRICS_TOKEN}\r\n\r\n`), /HTTP\/1\.1 200|rpa_browser_/);
  assert.doesNotMatch(g.log(), /PRIVATE KEY|test-metrics-token/);
});

test('BROWSER_GATE_METRICS_HOST names the address of the metrics port, with or without TLS', async (t) => {
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const others = await otherLocalAddresses();
  // Without TLS: metrics on 127.0.0.1 only, while sessions keep the dual-stack listen.
  const plain = await spawnGateWithMetrics(t, { BROWSER_GATE_METRICS_HOST: '127.0.0.1', BROWSER_UPSTREAM_PORT: String(up.port) }, '127.0.0.1');
  const plainPort = plain.metricsPort;
  assert.match(plain.log(), /browser-gate: listening on :\d+ \(max sessions 4\)/);
  assert.equal((await requestTo({ port: plainPort, path: '/metrics', headers: METRICS })).status, 200);
  for (const host of others) assert.equal(await reachable(host, plainPort), false, `metrics on ${host}`);
  if (others.includes('::1')) {
    assert.equal((await requestTo({ host: '::1', port: plain.port, path: '/healthz', headers: { Authorization: `Bearer ${plain.healthToken()}` } })).status, 200, 'sessions still on ::1');
  }

  // With TLS: the named address, over TLS.
  if (!others.includes('::1')) return t.skip('no IPv6 loopback on this machine for the TLS half');
  const { env, cert } = tlsFiles(t);
  const withTls = await spawnGateWithMetrics(t, { ...env, BROWSER_GATE_METRICS_HOST: '::1', BROWSER_UPSTREAM_PORT: String(up.port) }, '[::1]');
  const tlsPort = withTls.metricsPort;
  assert.equal((await getTls(tlsPort, cert, '/metrics', '::1', METRICS)).status, 200);
  assert.equal(await reachable('127.0.0.1', tlsPort), false, 'not on 127.0.0.1');
});

// ---- Limits: a connection that never finishes the handshake, and the number of connections. ----

test('with tls a connection that sends nothing is closed after the handshake timeout, and connections are capped', async (t) => {
  assert.equal(TLS_HANDSHAKE_TIMEOUT_MS, 10_000);
  assert.equal(MAX_CONNECTIONS, 256);
  const { key, cert } = selfSignedCert();
  const quick = await ownGate(t, { tls: { key, cert }, tlsHandshakeTimeoutMs: 200 });
  assert.equal(quick.gate.server.maxConnections, 256);
  const started = Date.now();
  const silent = connect({ host: '127.0.0.1', port: quick.port });
  silent.on('error', () => {});
  silent.resume();
  await once(silent, 'close');
  const took = Date.now() - started;
  assert.ok(took >= 150 && took < 3000, `closed after ${took} ms`);
  // The gate still serves after it.
  const ok = await upgradeTls(quick.port, cert, AUTH);
  assert.equal(ok.status, 101);
  ok.socket.destroy();

  // Without tls the same cap.
  const plain = await ownGate(t);
  assert.equal(plain.gate.server.maxConnections, 256);
});

// ---- The request deadline: a connection that has not been accepted as a session is closed one deadline after it was
// opened (with TLS, after its handshake). A peer can still reconnect; there is no per-address limit. ----

/** A plain connection to the gate; `closed` resolves with the milliseconds from the connect until the gate closed it. */
async function plainClient(t, port) {
  const socket = connect({ host: '127.0.0.1', port });
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  socket.resume();
  await once(socket, 'connect');
  const started = Date.now();
  const closed = once(socket, 'close').then(() => Date.now() - started);
  return { socket, closed };
}

test('without tls a connection that sends nothing, half a request, or one request and then nothing is closed within the request deadline', async (t) => {
  assert.equal(REQUEST_DEADLINE_MS, 10_000);
  const g = await ownGate(t, { tlsRequestDeadlineMs: 300 });
  const silent = await plainClient(t, g.port);
  const silentTook = await silent.closed;
  assert.ok(silentTook >= 250 && silentTook < 3000, `nothing sent: closed after ${silentTook} ms`);
  const half = await plainClient(t, g.port);
  half.socket.write(`GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${TOKEN}\r\n`);
  const halfTook = await half.closed;
  assert.ok(halfTook >= 250 && halfTook < 3000, `half a request: closed after ${halfTook} ms`);
  const idle = await plainClient(t, g.port);
  idle.socket.write(`GET /healthz HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${HEALTH_TOKEN}\r\n\r\n`);
  const idleTook = await idle.closed;
  assert.ok(idleTook < 3000, `an idle kept-alive connection: closed after ${idleTook} ms`);
  assert.equal(g.gate.stats().sessionsTotal, 0);
});

test('without tls an authorised session stays open past the request deadline', async (t) => {
  const g = await ownGate(t, { tlsRequestDeadlineMs: 300 });
  const { status, socket } = await upgrade(g.port, AUTH);
  assert.equal(status, 101);
  t.after(() => socket.destroy());
  let closed = false;
  socket.on('close', () => { closed = true; });
  // Four deadlines, with nothing sent in either direction.
  await sleep(1200);
  assert.equal(closed, false, 'the session is still open');
  assert.equal(g.gate.stats().active, 1);
});

/** A TLS connection to the gate that has finished the handshake; `closed` resolves with the milliseconds until the gate closed it. */
async function tlsClient(t, port, cert) {
  const socket = tlsConnect({ host: '127.0.0.1', port, ca: cert, checkServerIdentity: () => undefined });
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  socket.resume();
  await once(socket, 'secureConnect');
  const started = Date.now();
  const closed = once(socket, 'close').then(() => Date.now() - started);
  return { socket, closed };
}

test('a TLS connection that finishes the handshake and sends nothing is closed within the request deadline', async (t) => {
  const { key, cert } = selfSignedCert();
  const g = await ownGate(t, { tls: { key, cert }, tlsRequestDeadlineMs: 300 });
  const silent = await tlsClient(t, g.port, cert);
  const took = await silent.closed;
  assert.ok(took >= 250 && took < 3000, `closed after ${took} ms`);
  assert.equal(g.gate.stats().sessionsTotal, 0);
});

test('a TLS connection that sends half a request, or one request and then nothing, is closed within the request deadline', async (t) => {
  const { key, cert } = selfSignedCert();
  const g = await ownGate(t, { tls: { key, cert }, tlsRequestDeadlineMs: 300 });
  // The upgrade's headers, never finished.
  const half = await tlsClient(t, g.port, cert);
  half.socket.write(`GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${TOKEN}\r\n`);
  const halfTook = await half.closed;
  assert.ok(halfTook >= 250 && halfTook < 3000, `half a request: closed after ${halfTook} ms`);
  // Headers that announce a body that never comes.
  const noBody = await tlsClient(t, g.port, cert);
  noBody.socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n');
  const noBodyTook = await noBody.closed;
  assert.ok(noBodyTook < 3000, `a body that never comes: closed after ${noBodyTook} ms`);
  // A whole request, answered, and then an idle kept-alive connection.
  const idle = await tlsClient(t, g.port, cert);
  idle.socket.write('GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n');
  const idleTook = await idle.closed;
  assert.ok(idleTook < 3000, `an idle kept-alive connection: closed after ${idleTook} ms`);
  assert.equal(g.gate.stats().sessionsTotal, 0);
});

test('an authorised session stays open past the request deadline', async (t) => {
  const { key, cert } = selfSignedCert();
  const g = await ownGate(t, { tls: { key, cert }, tlsRequestDeadlineMs: 300 });
  const { status, socket } = await upgradeTls(g.port, cert, AUTH);
  assert.equal(status, 101);
  t.after(() => socket.destroy());
  let closed = false;
  socket.on('close', () => { closed = true; });
  // Four deadlines, with nothing sent in either direction.
  await sleep(1200);
  assert.equal(closed, false, 'the session is still open');
  assert.equal(g.gate.stats().active, 1);
  socket.write('still here');
  const [chunk] = await once(socket, 'data');
  assert.equal(chunk.toString(), 'still here');
});

/** Resolves with how long the gate kept its next TLS connection: the milliseconds from the end of the handshake to the close, on the gate's side. */
function nextConnectionLifetime(server) {
  return new Promise((resolve) => {
    server.once('secureConnection', (socket) => {
      const started = Date.now();
      socket.once('close', () => resolve(Date.now() - started));
    });
  });
}

/** A lifetime, or Infinity when the gate still holds the connection after ms. */
const within = (lifetime, ms) => Promise.race([lifetime, sleep(ms).then(() => Infinity)]);

test('a TLS connection that sends requests and never reads the answers is closed one deadline after its handshake', async (t) => {
  const { key, cert } = selfSignedCert();
  const g = await ownGate(t, { tls: { key, cert }, tlsRequestDeadlineMs: 300 });
  const lifetime = nextConnectionLifetime(g.gate.server);
  const socket = tlsConnect({ host: '127.0.0.1', port: g.port, ca: cert, checkServerIdentity: () => undefined });
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  await once(socket, 'secureConnect');
  // No 'data' listener and no resume(): the answers are never read. Whole requests go out, a few per turn of the event
  // loop, for as long as the gate takes them; once its answers stop leaving it stops reading, and the connection sits
  // between two requests with nothing moving. Each request is 64 bytes, so a TLS record (16384 bytes) always ends on a
  // request boundary and the gate is never left holding half a request, which Node's header timeout would end on its own.
  const one = `GET / HTTP/1.1\r\nHost: ${'x'.repeat(38)}\r\n\r\n`;
  assert.equal(one.length, 64);
  const few = one.repeat(8);
  const send = () => {
    if (socket.destroyed) return;
    if (socket.write(few)) setImmediate(send);
    else socket.once('drain', send);
  };
  send();
  // No lower bound: some Node versions end a connection that pipelines this hard on their own, sooner.
  const took = await within(lifetime, 4000);
  assert.ok(took < 2000, `the gate held the connection for ${took} ms`);
  assert.equal(g.gate.stats().sessionsTotal, 0);
});

test('a TLS connection that sends one request per deadline is closed one deadline after its handshake', async (t) => {
  const { key, cert } = selfSignedCert();
  const g = await ownGate(t, { tls: { key, cert }, tlsRequestDeadlineMs: 300 });
  const lifetime = nextConnectionLifetime(g.gate.server);
  const client = await tlsClient(t, g.port, cert);
  // A whole request, answered and read, more often than once per deadline: the connection is never idle for a deadline.
  let answers = '';
  client.socket.on('data', (c) => { answers += c; });
  const request = () => { if (!client.socket.destroyed) client.socket.write(`GET /healthz HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${HEALTH_TOKEN}\r\n\r\n`); };
  request();
  const timer = setInterval(request, 120);
  t.after(() => clearInterval(timer));
  const took = await within(lifetime, 4000);
  assert.ok(took >= 280 && took < 2000, `the gate held the connection for ${took} ms`);
  assert.match(answers, /^HTTP\/1\.1 200 OK/, 'the requests were answered until then');
});

test('an authorised session opened after a kept-alive /healthz on the same connection stays open past the request deadline', async (t) => {
  const { key, cert } = selfSignedCert();
  const g = await ownGate(t, { tls: { key, cert }, tlsRequestDeadlineMs: 500 });
  const client = await tlsClient(t, g.port, cert);
  let received = '';
  client.socket.on('data', (c) => { received += c.toString('latin1'); });
  let closed = false;
  client.socket.on('close', () => { closed = true; });
  client.socket.write(`GET /healthz HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${HEALTH_TOKEN}\r\n\r\n`);
  // The whole answer: the body and the chunk that ends it.
  await until(() => received.includes('ok\n') && received.endsWith('0\r\n\r\n'), 'the healthz answer');
  client.socket.write(AUTHORISED_UPGRADE);
  await until(() => received.includes('HTTP/1.1 101'), 'the 101');
  // Three deadlines with nothing sent in either direction.
  await sleep(1500);
  assert.equal(closed, false, 'the session is still open');
  assert.equal(g.gate.stats().active, 1);
  received = '';
  client.socket.write('still here');
  await until(() => received === 'still here', 'the echo');
});

test('the request deadline changes no HTTP timeout, with or without tls', async (t) => {
  const { key, cert } = selfSignedCert();
  const withTls = await ownGate(t, { tls: { key, cert } });
  const plain = await ownGate(t, { tlsRequestDeadlineMs: 300 });
  const stock = createServer();
  for (const name of ['headersTimeout', 'requestTimeout', 'keepAliveTimeout', 'timeout']) {
    assert.equal(withTls.gate.server[name], stock[name], `tls ${name}`);
    assert.equal(plain.gate.server[name], stock[name], `plain ${name}`);
  }
  // Without tls the deadline passed in applies too: a connection that sends nothing is closed by it.
  const idle = await plainClient(t, plain.port);
  const took = await idle.closed;
  assert.ok(took >= 250 && took < 3000, `closed after ${took} ms`);
});

// ---- Requiring the policy hash (BROWSER_GATE_REQUIRE_POLICY). ----

const POLICY_HASH = 'a'.repeat(64);

test('with requirePolicy an authorised upgrade without a policy hash gets 403 policy_invalid and never reaches the run-server', async (t) => {
  const { gate: g, port, upstream: up } = await ownGate(t, { requirePolicy: true });
  const answer = parseRaw(await raw(port, AUTHORISED_UPGRADE));
  assert.equal(answer.statusLine, 'HTTP/1.1 403 Forbidden');
  assert.equal(answer.headers['x-rpa-browser'], 'policy_invalid');
  assert.equal(answer.body, 'rpa-browser policy_invalid\n');
  for (const hash of ['', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(63)}g`]) {
    assert.equal((await upgrade(port, { ...AUTH, 'X-RPA-Policy-Hash': hash })).status, 403, JSON.stringify(hash));
  }
  // Two headers arrive joined ("h, h"): refused like any other value that is not one hash.
  const twice = await raw(port, AUTHORISED_UPGRADE.replace('\r\n\r\n', `\r\nX-RPA-Policy-Hash: ${POLICY_HASH}\r\nX-RPA-Policy-Hash: ${POLICY_HASH}\r\n\r\n`));
  assert.match(twice, /^HTTP\/1\.1 403 /);
  assert.equal(up.seen.connections, 0, 'nothing reached the run-server');
  assert.equal(g.stats().refused.forbidden, 7);
  assert.equal(g.stats().sessionsTotal, 0);
});

test('with requirePolicy an upgrade with the token and a policy hash is forwarded as today', async (t) => {
  const { port, upstream: up } = await ownGate(t, { requirePolicy: true });
  const { status, socket } = await upgrade(port, { ...ENGINE_HEADERS, 'X-RPA-Policy-Hash': POLICY_HASH }, '/');
  assert.equal(status, 101);
  socket.write('ping');
  const [chunk] = await once(socket, 'data');
  assert.equal(chunk.toString(), 'ping');
  socket.destroy();
  assert.equal(up.seen.requests[0].url, UPSTREAM_PATH);
  assert.equal(up.seen.requests[0].headers.authorization, undefined, 'the token is still not passed on');
});

test('with requirePolicy the token is checked first, and the other checks still apply', async (t) => {
  const { port, upstream: up } = await ownGate(t, { requirePolicy: true, maxSessions: 1 });
  // Without the token the caller learns nothing about the policy rule: 401 with or without a hash.
  assert.equal((await upgrade(port)).status, 401);
  assert.equal((await upgrade(port, { Authorization: 'Bearer nope', 'X-RPA-Policy-Hash': POLICY_HASH })).status, 401);
  const withHash = { ...AUTH, 'X-RPA-Policy-Hash': POLICY_HASH };
  assert.equal((await upgrade(port, { ...withHash, 'x-playwright-proxy': '*' })).status, 403);
  assert.equal((await upgrade(port, { ...withHash, Upgrade: 'h2c' })).status, 400);
  const held = await upgrade(port, withHash);
  t.after(() => held.socket.destroy());
  assert.equal(held.status, 101);
  assert.equal((await upgrade(port, withHash)).status, 503, 'the session limit still applies');
  assert.equal(up.seen.requests.length, 1);
});

test('without requirePolicy (the default) an upgrade without a policy hash is accepted as before', async (t) => {
  for (const options of [{}, { requirePolicy: false }]) {
    const { port } = await ownGate(t, options);
    const { status, socket } = await upgrade(port, AUTH);
    assert.equal(status, 101, JSON.stringify(options));
    socket.destroy();
  }
  assert.throws(() => createGate({ token: TOKEN, upstreamPort: 1, upstreamPath: UPSTREAM_PATH, requirePolicy: 'true' }), /requirePolicy must be true or false/);
});

test('BROWSER_GATE_REQUIRE_POLICY: 1 turns the rule on and says so at start, 0 or unset leaves it off, anything else exits 1', async (t) => {
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const on = await spawnGate(t, { BROWSER_UPSTREAM_PORT: String(up.port), BROWSER_GATE_REQUIRE_POLICY: '1' });
  assert.match(on.log(), /listening on .*, refusing a session without a policy hash \(X-RPA-Policy-Hash\)/);
  assert.equal((await upgrade(on.port, AUTH)).status, 403);
  const accepted = await upgrade(on.port, { ...AUTH, 'X-RPA-Policy-Hash': POLICY_HASH });
  assert.equal(accepted.status, 101);
  accepted.socket.destroy();
  for (const value of ['0', '', undefined]) {
    const off = await spawnGate(t, { BROWSER_UPSTREAM_PORT: String(up.port), BROWSER_GATE_REQUIRE_POLICY: value });
    assert.doesNotMatch(off.log(), /policy hash/, JSON.stringify(value));
    const plain = await upgrade(off.port, AUTH);
    assert.equal(plain.status, 101, JSON.stringify(value));
    plain.socket.destroy();
  }
  for (const value of ['true', 'on', 'yes', '2']) {
    const run = spawnSync(process.execPath, [GATE_FILE], {
      env: { ...process.env, BROWSER_GATE_TOKEN: TOKEN, BROWSER_UPSTREAM_PATH: UPSTREAM_PATH, BROWSER_GATE_PORT: '0', BROWSER_UPSTREAM_PORT: '1', BROWSER_GATE_REQUIRE_POLICY: value },
      encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(run.status, 1, value);
    assert.match(run.stderr, /browser-gate: BROWSER_GATE_REQUIRE_POLICY must be 1 or 0/, value);
  }
});

// ---- Every endpoint is authenticated: the health token file, the health command, the metrics token file, and the rule. ----

/** The POSIX file-mode checks: Windows has no such modes. */
const POSIX_MODES = { skip: process.platform === 'win32' ? 'Windows has no POSIX file modes' : false };

test('the main module writes a health token of its form, for this user only, and replaces one an earlier start left', async (t) => {
  const leftover = healthFileIn(t);
  mkdirSync(join(leftover, '..'), { mode: 0o700 });
  writeFileSync(leftover, `rpa_ht_${'left-by-an-earlier-start-'.padEnd(43, 'z')}\n`, { mode: 0o600 });
  const g = await spawnGate(t, { BROWSER_UPSTREAM_PORT: '1', BROWSER_GATE_HEALTH_TOKEN_FILE: leftover });
  const token = g.healthToken();
  assert.match(token, /^rpa_ht_[A-Za-z0-9_-]{43}$/);
  assert.doesNotMatch(token, /left-by/);
  assert.equal(readFileSync(leftover, 'utf8'), `${token}\n`);
  assert.doesNotMatch(g.log(), new RegExp(token));
  if (process.platform !== 'win32') {
    assert.equal(statSync(leftover).mode & 0o777, 0o600);
    assert.equal(statSync(join(leftover, '..')).mode & 0o777, 0o700);
  }
  // Answered with this token only: the one the earlier start left opens nothing.
  assert.equal((await get(g.port, '/healthz', { Authorization: `Bearer rpa_ht_${'left-by-an-earlier-start-'.padEnd(43, 'z')}` })).status, 401);
  assert.equal((await get(g.port, '/healthz', { Authorization: `Bearer ${token}` })).status, 503, 'upstream down, with the token');
});

test('a new folder for the health token is made for this user only', POSIX_MODES, async (t) => {
  const g = await spawnGate(t, { BROWSER_UPSTREAM_PORT: '1' });
  assert.equal(statSync(join(g.healthFile, '..')).mode & 0o777, 0o700);
  assert.equal(statSync(g.healthFile).mode & 0o777, 0o600);
});

test('the main module refuses a relative health token path, an open folder and a link, before it listens', POSIX_MODES, (t) => {
  const relative = startUp({ BROWSER_GATE_HEALTH_TOKEN_FILE: 'health-token' });
  assert.equal(relative.status, 1);
  assert.match(relative.stderr, /BROWSER_GATE_HEALTH_TOKEN_FILE must be an absolute path/);
  const dir = tempDir(t);
  const open = join(dir, 'open');
  mkdirSync(open, { mode: 0o700 });
  chmodSync(open, 0o755);
  const link = join(dir, 'link');
  symlinkSync(open, link);
  for (const folder of [open, link]) {
    const run = startUp({ BROWSER_GATE_HEALTH_TOKEN_FILE: join(folder, 'health-token') });
    assert.equal(run.status, 1, folder);
    assert.match(run.stderr, /BROWSER_GATE_HEALTH_TOKEN_FILE must be in a folder of this user's that only this user may use/);
    assert.doesNotMatch(run.stdout, /listening/);
    assert.equal(existsSync(join(open, 'health-token')), false);
  }
});

/** Runs the health command with env (an env value of undefined unsets it); resolves with its exit code and output. */
function healthCommand(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HEALTHCHECK_FILE], {
      env: { ...process.env, BROWSER_GATE_HOST: '127.0.0.1', BROWSER_GATE_TLS_CERT_FILE: '', ...env },
    });
    let output = '';
    child.stdout.on('data', (c) => { output += c; });
    child.stderr.on('data', (c) => { output += c; });
    child.on('close', (code) => resolve({ code, output }));
  });
}

test('the health command exits 0 on 200 and 1 on anything else, and prints nothing', async (t) => {
  const dir = tempDir(t);
  const file = fileIn(dir, 'health-token', `${HEALTH_TOKEN}\n`);
  const serving = await ownGate(t);
  const env = { BROWSER_GATE_HEALTH_TOKEN_FILE: file, BROWSER_GATE_PORT: String(serving.port) };
  assert.deepEqual(await healthCommand(env), { code: 0, output: '' }, 'serving');
  const down = await ownGate(t, { upstreamPort: CLOSED_PORT });
  assert.deepEqual(await healthCommand({ ...env, BROWSER_GATE_PORT: String(down.port) }), { code: 1, output: '' }, 'upstream down');
  const wrong = fileIn(dir, 'wrong-token', `${newHealthToken()}\n`);
  assert.deepEqual(await healthCommand({ ...env, BROWSER_GATE_HEALTH_TOKEN_FILE: wrong }), { code: 1, output: '' }, 'another health token');
  const notOne = fileIn(dir, 'not-a-token', `${TOKEN}\n`);
  assert.deepEqual(await healthCommand({ ...env, BROWSER_GATE_HEALTH_TOKEN_FILE: notOne }), { code: 1, output: '' }, 'not a health token');
  assert.deepEqual(await healthCommand({ ...env, BROWSER_GATE_HEALTH_TOKEN_FILE: join(dir, 'missing') }), { code: 1, output: '' }, 'no file yet');
  assert.deepEqual(await healthCommand({ ...env, BROWSER_GATE_PORT: String(CLOSED_PORT) }), { code: 1, output: '' }, 'no gate');
  serving.gate.drain(1000);
  assert.deepEqual(await healthCommand(env), { code: 1, output: '' }, 'draining');
});

test('the health command asks over TLS when the gate serves it, trusting the gate certificate alone', async (t) => {
  const { key, cert } = selfSignedCert();
  const dir = tempDir(t);
  const file = fileIn(dir, 'health-token', `${HEALTH_TOKEN}\n`);
  const certFile = fileIn(dir, 'cert.pem', cert);
  const g = await ownGate(t, { tls: { key, cert } });
  const env = { BROWSER_GATE_HEALTH_TOKEN_FILE: file, BROWSER_GATE_PORT: String(g.port) };
  assert.deepEqual(await healthCommand({ ...env, BROWSER_GATE_TLS_CERT_FILE: certFile }), { code: 0, output: '' });
  // Another certificate: the token is not sent to a server that does not have the key of the one in the file.
  const other = fileIn(dir, 'other.pem', selfSignedCert().cert);
  assert.deepEqual(await healthCommand({ ...env, BROWSER_GATE_TLS_CERT_FILE: other }), { code: 1, output: '' });
  assert.deepEqual(await healthCommand(env), { code: 1, output: '' }, 'plain HTTP to a TLS port');
});

test('the health command reads the default file of the image', () => {
  assert.equal(DEFAULT_HEALTH_TOKEN_FILE, '/tmp/rpa-browser/health-token');
});

test('without a metrics token file the metrics port is not opened, whatever its setting says', async (t) => {
  const metricsPort = await freePort();
  const g = await spawnGate(t, { BROWSER_UPSTREAM_PORT: '1', BROWSER_GATE_METRICS_PORT: String(metricsPort), BROWSER_GATE_METRICS_TOKEN_FILE: undefined });
  assert.match(g.log(), /BROWSER_GATE_METRICS_PORT is set but BROWSER_GATE_METRICS_TOKEN_FILE is not; metrics are off/);
  assert.doesNotMatch(g.log(), /metrics on /);
  assert.equal(await reachable('127.0.0.1', metricsPort), false);
});

test('a metrics token file that is not one or two metrics tokens stops the start without its content', (t) => {
  const dir = tempDir(t);
  for (const content of ['', 'rpa_mt_short\n', `${HEALTH_TOKEN}\n`, `${METRICS_TOKEN}\n${METRICS_TOKEN_NEXT}\n${METRICS_TOKEN}\n`]) {
    const run = startUp({ BROWSER_GATE_METRICS_PORT: '9464', BROWSER_GATE_METRICS_TOKEN_FILE: fileIn(dir, 'metrics-token', content) });
    assert.equal(run.status, 1, JSON.stringify(content));
    assert.match(run.stderr, /BROWSER_GATE_METRICS_TOKEN_FILE must hold one or two lines/);
    assert.doesNotMatch(run.stderr + run.stdout, /test-|short|rpa_ht_/);
  }
  const missing = startUp({ BROWSER_GATE_METRICS_TOKEN_FILE: join(dir, 'missing') });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot read BROWSER_GATE_METRICS_TOKEN_FILE: ENOENT/);
});

test('a metrics token file with two tokens opens metrics to either', async (t) => {
  const up = await fakeUpstream();
  t.after(() => close(up.server));
  const g = await spawnGateWithMetrics(t, {
    BROWSER_UPSTREAM_PORT: String(up.port), BROWSER_GATE_METRICS_TOKEN_FILE: metricsTokenFile(t, `${METRICS_TOKEN}\n${METRICS_TOKEN_NEXT}\n`),
  });
  for (const token of [METRICS_TOKEN, METRICS_TOKEN_NEXT]) {
    assert.equal((await get(g.metricsPort, '/metrics', { Authorization: `Bearer ${token}` })).status, 200);
  }
  assert.equal((await get(g.metricsPort, '/metrics')).status, 401);
  assert.doesNotMatch(g.log(), /test-metrics-token/);
});

/** Any request, upgrade or not; resolves with the status, body and headers, or the status 'closed' when the connection ends without an answer. */
function ask(port, { method = 'GET', path, headers = {}, upgrade: asUpgrade = false }) {
  return new Promise((resolve) => {
    const upgradeHeaders = asUpgrade ? { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' } : { Connection: 'close' };
    const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { ...upgradeHeaders, ...headers } }, (res) => {
      let body = '';
      res.setEncoding('latin1');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
      res.on('error', () => resolve({ status: 'closed', body: '', headers: {} }));
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, body: '', headers: res.headers }); });
    req.on('error', () => resolve({ status: 'closed', body: '', headers: {} }));
    req.end();
  });
}

test('the rule: on both listeners, in every state, a caller without the credential of its route gets a refusal and nothing more', async (t) => {
  const options = { maxSessions: 1, metricsPort: 9464, metricsTokens: [METRICS_TOKEN] };
  const serving = await ownGate(t, options);
  const down = await ownGate(t, { ...options, upstreamPort: CLOSED_PORT });
  const draining = await ownGate(t, options);
  draining.gate.drain(10_000);
  const full = await ownGate(t, options);
  const held = await upgrade(full.port, AUTH);
  assert.equal(held.status, 101);
  t.after(() => held.socket.destroy());
  const states = { serving, down, draining, full };

  const randomHex = (n) => randomBytes(n).toString('hex');
  // No header, other schemes, well-formed wrong credentials of every kind, and the credentials of the other routes.
  const nobody = [undefined, `Basic ${Buffer.from(`user:${TOKEN}`).toString('base64')}`, `Bearer ${newHealthToken()}`, `Bearer rpa_mt_${randomHex(32)}`,
    `Bearer ${randomHex(32)}`, `Bearer ${TOKEN.slice(0, -1)}x`, 'Bearer', 'Bearer  '];
  const sessionPort = {
    plain: [...nobody, `Bearer ${TOKEN}`, `Bearer ${METRICS_TOKEN}`],
    healthz: [...nobody, `Bearer ${TOKEN}`, `Bearer ${METRICS_TOKEN}`],
    upgrade: [...nobody, `Bearer ${HEALTH_TOKEN}`, `Bearer ${METRICS_TOKEN}`],
  };
  const metricsPort = {
    plain: [...nobody, `Bearer ${TOKEN}`, `Bearer ${HEALTH_TOKEN}`, `Bearer ${METRICS_TOKEN}`],
    metrics: [...nobody, `Bearer ${TOKEN}`, `Bearer ${HEALTH_TOKEN}`],
  };
  const methods = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'];
  const paths = ['/', '/healthz', '/healthz?probe=1', '/healthz/', '/HEALTHZ', '/metrics', '/metrics?x=1', '/json', '/json/version', UPSTREAM_PATH, '/pw?session=1'];
  const isHealthz = (path) => path.split('?')[0] === '/healthz';
  const isMetrics = (path) => path.split('?')[0] === '/metrics';

  /** Every request of the rule for one gate, with the answer reduced to what a caller sees. */
  const sweep = async (g) => {
    const seen = new Map();
    const record = async (listener, port, request) => {
      const r = await ask(port, request);
      seen.set(`${listener} ${request.upgrade ? 'UPGRADE' : request.method} ${request.path} ${request.headers.Authorization ?? '-'}`,
        `${r.status} ${JSON.stringify(r.body)} ${r.headers['www-authenticate'] ?? ''} ${r.headers['x-rpa-browser'] ?? ''} ${r.headers['retry-after'] ?? ''}`);
    };
    const withAuth = (value) => (value === undefined ? {} : { Authorization: value });
    for (const method of methods) {
      for (const path of paths) {
        const readOnly = method === 'GET' || method === 'HEAD';
        const credentials = readOnly && isHealthz(path) ? sessionPort.healthz : sessionPort.plain;
        for (const value of credentials) await record('session', g.port, { method, path, headers: withAuth(value) });
        const metricsCredentials = readOnly && isMetrics(path) ? metricsPort.metrics : metricsPort.plain;
        for (const value of metricsCredentials) await record('metrics', g.metricsPort, { method, path, headers: withAuth(value) });
      }
    }
    for (const path of paths) {
      for (const value of sessionPort.upgrade) await record('session', g.port, { path, headers: withAuth(value), upgrade: true });
      // The metrics port has no upgrades: an upgrade request there is a plain GET, so the metrics token is left out on /metrics.
      for (const value of isMetrics(path) ? metricsPort.metrics : metricsPort.plain) await record('metrics', g.metricsPort, { path, headers: withAuth(value), upgrade: true });
    }
    return seen;
  };

  const refusal = /^(400|401|403|404|405|429|closed) ("unauthorized\\n"|"not found\\n"|"") (Bearer)?  $/;
  const answers = {};
  for (const [name, g] of Object.entries(states)) answers[name] = await sweep(g);
  for (const [request, answer] of answers.serving) {
    assert.match(answer, refusal, `${request}: ${answer}`);
    for (const name of Object.keys(states)) assert.equal(answers[name].get(request), answer, `${request}: the same answer when ${name}`);
  }
  assert.ok(answers.serving.size > 1000, `${answers.serving.size} requests`);
  // None of it reached the run-server or opened a session.
  assert.equal(serving.upstream.seen.connections, 0);
  for (const g of Object.values(states)) assert.equal(g.gate.stats().active, g === full ? 1 : 0);
});

/** ask() over TLS, trusting cert alone (it names no host, so the name is not checked); adds the served certificate's fingerprint. */
function askTls(port, cert, { method = 'GET', path, headers = {}, upgrade: asUpgrade = false }) {
  return new Promise((resolve) => {
    const upgradeHeaders = asUpgrade ? { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' } : { Connection: 'close' };
    const req = httpsRequest({
      host: '127.0.0.1', port, method, path, ca: cert, checkServerIdentity: () => undefined, agent: false, headers: { ...upgradeHeaders, ...headers },
    }, (res) => {
      const fingerprint = res.socket.getPeerCertificate().fingerprint256;
      let body = '';
      res.setEncoding('latin1');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers, fingerprint }));
      res.on('error', () => resolve({ status: 'closed', body: '', headers: {} }));
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, body: '', headers: res.headers }); });
    req.on('error', () => resolve({ status: 'closed', body: '', headers: {} }));
    req.end();
  });
}

test('with tls the metrics server serves TLS with the same certificate, and without the metrics token a caller gets a refusal and nothing more', async (t) => {
  const { key, cert, fingerprint } = selfSignedCert();
  const g = await ownGate(t, { tls: { key, cert }, metricsPort: 9464, metricsTokens: [METRICS_TOKEN], tlsHandshakeTimeoutMs: 200 });
  assert.ok(g.gate.metricsServer instanceof HttpsServer, 'an https.Server');
  const ok = await askTls(g.metricsPort, cert, { path: '/metrics', headers: METRICS });
  assert.equal(ok.status, 200);
  assert.equal(ok.fingerprint, fingerprint, 'the certificate of the session port');
  assert.match(ok.body, /^rpa_browser_sessions_capacity 4$/m);

  const randomHex = (n) => randomBytes(n).toString('hex');
  const nobody = [undefined, `Basic ${Buffer.from(`user:${METRICS_TOKEN}`).toString('base64')}`, `Bearer ${newHealthToken()}`, `Bearer rpa_mt_${randomHex(32)}`,
    `Bearer ${randomHex(32)}`, `Bearer ${METRICS_TOKEN.slice(0, -1)}z`, 'Bearer', 'Bearer  ', `Bearer ${TOKEN}`, `Bearer ${HEALTH_TOKEN}`];
  const refusal = /^(400|401|403|404|405|429|closed) ("unauthorized\\n"|"not found\\n"|"") (Bearer)?$/;
  let asked = 0;
  for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
    for (const path of ['/', '/metrics', '/metrics?x=1', '/healthz', '/json']) {
      const credentials = (method === 'GET' || method === 'HEAD') && path.startsWith('/metrics') ? nobody : [...nobody, `Bearer ${METRICS_TOKEN}`];
      for (const value of credentials) {
        const r = await askTls(g.metricsPort, cert, { method, path, headers: value === undefined ? {} : { Authorization: value } });
        const seen = `${r.status} ${JSON.stringify(r.body)} ${r.headers['www-authenticate'] ?? ''}`;
        assert.match(seen, refusal, `${method} ${path} ${value ?? '-'}: ${seen}`);
        asked += 1;
      }
    }
  }
  assert.ok(asked > 300, `${asked} requests`);
  assert.equal(g.upstream.seen.connections, 0);

  // A plain-text request, even with the token, gets no metrics; a connection that never finishes the handshake is closed.
  assert.doesNotMatch(await rawUntilClosed(g.metricsPort, `GET /metrics HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${METRICS_TOKEN}\r\n\r\n`), /HTTP\/1\.1 200|rpa_browser_/);
  const started = Date.now();
  const silent = connect({ host: '127.0.0.1', port: g.metricsPort });
  silent.on('error', () => {});
  silent.resume();
  await once(silent, 'close');
  assert.ok(Date.now() - started < 3000, 'closed after the handshake timeout');
});
