// The admin console's sign-in (OpenID Connect, code flow with PKCE), sessions, roles and CSRF protection, against a
// small OpenID Connect provider of the tests' own (oidc-issuer.js, HTTPS with a CA of its own). The protocol checks and
// the refusals need no database; the tests that make sessions need Postgres and are skipped, with a message, when
// RPA_CONTROL_TEST_DATABASE_URL is not set (CI's control-db job sets it, and RPA_CONTROL_REQUIRE_DB=1 makes a missing
// database a failure there). console-keycloak.test.js runs the sign-in against a real Keycloak.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { secretHash } from '../protocol/messages.mjs';
import { ConfigError, loadConfig } from '../src/config.mjs';
import { createAudit } from '../src/audit.mjs';
import { migrate } from '../src/db.mjs';
import { createLeader, NotLeaderError } from '../src/leader.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { createControl } from '../src/server.mjs';
import { consoleRoutes, CONSOLE_HEADERS, escapeHtml, html, htmlText, SIGN_IN_FAILURE_LIMIT, SIGN_IN_FAILURE_WINDOW_MS, SIGN_IN_PATHS, SIGN_IN_START_LIMIT } from '../src/console/console.mjs';
import { STYLESHEET } from '../src/console/html.mjs';
import { csrfAllowed, csrfToken } from '../src/console/csrf.mjs';
import { DISCOVERY_RETRY_MS, localReturnPath, newSignIn, parseSignIn, roleOf, signInSecrets, SIGN_IN_COOKIE } from '../src/console/oidc.mjs';
import { CONSOLE_RIGHTS, hasRole, IDLE_MS, ABSOLUTE_MS, SESSION_COOKIE } from '../src/console/session.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { fakePool, get, LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';
import { startIssuer } from './oidc-issuer.js';

const DB_URL = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`;
const CONSOLE_URL = 'https://rpa-admin.example.com';
const SECRET_PATH = '/run/secrets/oidc-client-secret';
const CA_PATH = '/run/secrets/oidc-ca.pem';

const issuer = await startIssuer();
after(() => issuer.close());

/** The settings that turn the console on, for this test's provider. */
const consoleEnv = (extra = {}) => ({
  RPA_CONTROL_OIDC_ISSUER: issuer.issuer,
  RPA_CONTROL_OIDC_CLIENT_ID: issuer.clientId,
  RPA_CONTROL_OIDC_CLIENT_SECRET_FILE: SECRET_PATH,
  RPA_CONTROL_CONSOLE_URL: CONSOLE_URL,
  RPA_CONTROL_OIDC_CA_FILE: CA_PATH,
  ...extra,
});

function config(env = consoleEnv(), files = {}) {
  const all = { '/run/secrets/db-url': DB_URL, [SECRET_PATH]: issuer.clientSecret, [CA_PATH]: issuer.ca, ...files };
  return loadConfig(
    { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url', ...env },
    { readFile: (path) => (Object.hasOwn(all, path) ? all[path] : assert.fail(`no file ${path}`)) },
  );
}

/** The Set-Cookie headers of an answer, by name: { value, attributes (lowercase names), raw }. */
function setCookies(res) {
  const out = {};
  for (const raw of res.headers.getSetCookie()) {
    const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
    const at = pair.indexOf('=');
    const attributes = {};
    for (const a of attrs) {
      const [k, ...v] = a.split('=');
      attributes[k.toLowerCase()] = v.join('=');
    }
    out[pair.slice(0, at)] = { value: pair.slice(at + 1), attributes, raw };
  }
  return out;
}

/** The console on an admin listener of its own, with an extra page that needs the operator role (POST /console/test). */
async function withConsole(fn, { pool = fakePool(), cfg = config(), audit: given, now, proxies = [] } = {}) {
  const mem = memoryLog();
  const listener = createListener('admin', { log: mem.log, proxies: proxyList(proxies) });
  const audit = given ?? createAudit({ pool, settings: cfg.audit, log: mem.log });
  const ui = consoleRoutes(listener, { pool, config: cfg, log: mem.log, audit, ...(now ? { now } : {}) });
  let changed = 0;
  ui.route('POST', '/console/test', { role: 'operator' }, (req, res, ctx) => {
    changed++;
    return ctx.redirect('/console');
  });
  await new Promise((resolve) => listener.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${listener.server.address().port}`;
  try {
    await fn({ base, mem, ui, audit, changed: () => changed });
  } finally {
    await ui.close();
    await audit.close();
    await listener.drain(0);
    await listener.closeRemaining(0);
  }
}

/** A sign-in through the console at `start`, completed at `finish` (another instance, when given): its answers. */
async function signIn(start, { finish = start, user, returnPath = '/console', session } = {}) {
  if (user) issuer.user = user;
  const login = await get(start, `/console/login?return=${encodeURIComponent(returnPath)}`);
  assert.equal(login.status, 303, login.body);
  const pending = setCookies(login)[SIGN_IN_COOKIE];
  assert.ok(pending, 'the sign-in cookie is set');
  const back = new URL(issuer.authorize(login.headers.get('location')));
  assert.equal(back.origin, CONSOLE_URL, 'the provider sends the browser to the configured console address');
  const cookie = [`${SIGN_IN_COOKIE}=${pending.value}`, ...(session ? [`${SESSION_COOKIE}=${session}`] : [])].join('; ');
  const callback = await get(finish, `${back.pathname}${back.search}`, { headers: { cookie } });
  return { login, pending, callback, session: setCookies(callback)[SESSION_COOKIE]?.value, code: back.searchParams.get('code') };
}

const withSession = (session, init = {}) => ({ ...init, headers: { cookie: `${SESSION_COOKIE}=${session}`, ...(init.headers ?? {}) } });
const form = (fields) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
const post = (base, path, session, fields, headers = {}) => get(base, path, withSession(session, { ...form(fields), headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } }));

function assertConsoleHeaders(res, where) {
  for (const [name, value] of Object.entries(CONSOLE_HEADERS)) assert.equal(res.headers.get(name), value, `${where}: ${name}`);
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:|\*/, 'no inline script, no remote source');
  assert.match(csp, /(?:^|; )style-src 'sha256-[A-Za-z0-9+/]{43}='(?:;|$)/, 'the one inlined stylesheet, by its hash');
}

const until = async (check, ms, what) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`${what} did not happen within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const events = async (pool, kind) => (await pool.query("SELECT event FROM audit_outbox WHERE event->>'event' = $1 ORDER BY seq", [kind])).rows.map((r) => r.event);

// ---- Settings

test('four settings turn the console on; the roles claim, the role map and a CA file have defaults', () => {
  const c = config({
    RPA_CONTROL_OIDC_ISSUER: issuer.issuer,
    RPA_CONTROL_OIDC_CLIENT_ID: issuer.clientId,
    RPA_CONTROL_OIDC_CLIENT_SECRET_FILE: SECRET_PATH,
    RPA_CONTROL_CONSOLE_URL: `${CONSOLE_URL}/`,
  });
  assert.equal(c.console.issuer, issuer.issuer);
  assert.equal(c.console.url, CONSOLE_URL);
  assert.equal(c.console.redirectUri, `${CONSOLE_URL}/console/callback`);
  assert.equal(c.console.rolesClaim, 'roles');
  assert.equal(c.console.roleMap, null);
  assert.equal(c.console.ca, undefined);
  assert.equal(config({}).console, undefined, 'no issuer: the console is off');
});

test('the console settings are refused when one is missing, wrong, or set without the issuer; no message holds a value', () => {
  const refused = (env, pattern, files = {}) => {
    let err;
    try {
      config(env, files);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof ConfigError, `refused: ${JSON.stringify(env)}`);
    assert.match(err.message, pattern);
    assert.ok(!err.message.includes(issuer.clientSecret));
    return err;
  };
  for (const name of ['RPA_CONTROL_OIDC_CLIENT_ID', 'RPA_CONTROL_OIDC_CLIENT_SECRET_FILE', 'RPA_CONTROL_CONSOLE_URL']) {
    refused(consoleEnv({ [name]: '' }), new RegExp(`${name} is required with RPA_CONTROL_OIDC_ISSUER`));
  }
  for (const name of ['RPA_CONTROL_OIDC_CLIENT_ID', 'RPA_CONTROL_OIDC_ROLES_CLAIM', 'RPA_CONTROL_OIDC_ROLE_MAP', 'RPA_CONTROL_CONSOLE_URL']) {
    refused({ [name]: 'x' }, new RegExp(`${name} is set without RPA_CONTROL_OIDC_ISSUER`));
  }
  refused(consoleEnv({ RPA_CONTROL_OIDC_ISSUER: 'http://idp.example.com/realm' }), /RPA_CONTROL_OIDC_ISSUER must be an https:\/\/ address/);
  refused(consoleEnv({ RPA_CONTROL_CONSOLE_URL: 'http://rpa-admin.example.com' }), /RPA_CONTROL_CONSOLE_URL must be an https:\/\//);
  refused(consoleEnv({ RPA_CONTROL_CONSOLE_URL: `${CONSOLE_URL}/admin` }), /no path/);
  refused(consoleEnv({ RPA_CONTROL_OIDC_ROLE_MAP: 'owner=x' }), /role=value pairs/);
  refused(consoleEnv({ RPA_CONTROL_OIDC_CA_FILE: '/run/secrets/not-pem' }), /RPA_CONTROL_OIDC_CA_FILE must hold PEM/, { '/run/secrets/not-pem': 'not a certificate' });
  // The client secret itself in the environment is refused before anything else.
  refused(consoleEnv({ RPA_CONTROL_OIDC_CLIENT_SECRET: issuer.clientSecret }), /RPA_CONTROL_OIDC_CLIENT_SECRET is a secret in the environment/);
});

test('the client secret is never shown: not by JSON, util.inspect or String()', () => {
  const c = config(consoleEnv({ RPA_CONTROL_OIDC_ROLE_MAP: 'admin=g-1,viewer=g-2,viewer=g-3' }));
  assert.equal(c.console.clientSecret, issuer.clientSecret);
  assert.deepEqual(c.console.roleMap, { 'g-1': ['admin'], 'g-2': ['viewer'], 'g-3': ['viewer'] });
  for (const text of [JSON.stringify(c), inspect(c, { depth: 5 }), String(c.console), inspect(c.console, { showHidden: false })]) {
    assert.ok(!text.includes(issuer.clientSecret), text);
  }
});

// ---- Where the console is, and is not

test('without single sign-on there is no console: every /console path answers 404 on the admin listener', async () => {
  const control = createControl({ config: config({}), pool: fakePool(), log: memoryLog().log });
  await control.listen(LOOPBACK);
  try {
    for (const path of ['/console', '/console/login', '/console/callback?code=x&state=y', '/console/console.css', '/console/anything']) {
      assert.equal((await get(control.address('admin'), path)).status, 404, path);
    }
    assert.equal((await get(control.address('admin'), '/console/logout', { method: 'POST' })).status, 404);
  } finally {
    await control.close(0);
  }
});

test('the console is absent on the service listener, and no console route can be put there', async () => {
  const control = createControl({ config: config(), pool: fakePool(), log: memoryLog().log });
  await control.listen(LOOPBACK);
  try {
    assert.equal((await get(control.address('admin'), '/console')).status, 303, 'on the admin listener: sign in first');
    for (const path of ['/console', '/console/login', '/console/callback?code=x&state=y', '/console/signed-out', '/console/anything']) {
      const r = await get(control.address('service'), path);
      assert.equal(r.status, 404, path);
      assert.equal(r.headers.get('set-cookie'), null);
    }
  } finally {
    await control.close(0);
  }
  const service = createListener('service', { log: memoryLog().log, proxies: proxyList([]) });
  assert.throws(() => service.route('GET', '/console', () => {}), /admin listener/);
  assert.throws(() => service.route('GET', { prefix: '/console/' }, () => {}), /admin listener/);
});

// ---- Two replicas: only the leader serves the console

/** A replica's leadership as a test sets it (leader.mjs's shape); its writes go to pool unchecked. */
const standInLeader = (pool, state) => ({ isLeader: () => state.leading, fenced: pool, subscribe: () => () => {}, start: async () => {}, release: async () => {}, close: () => {} });
/** The leader's checked writes after another replica took over: every write is refused with not_leader. */
const fencedOut = () => ({
  query: async () => {
    throw new NotLeaderError();
  },
  connect: async () => ({
    query: async (text) => {
      if (/^\s*(BEGIN|START)/i.test(text)) throw new NotLeaderError();
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  }),
});
const assertNotLeader = (r, where) => {
  assert.equal(r.status, 503, where);
  assert.equal(r.headers.get('retry-after'), '1', where);
  assert.equal(JSON.parse(r.body).error, 'not_leader', where);
  assert.equal(r.headers.get('cache-control'), 'no-store', where);
  assert.equal(r.headers.get('set-cookie'), null, `${where}: no cookie`);
};
const aSession = `rpa_cs_${'A'.repeat(43)}`;

test('a replica that does not lead (and no leader to pass requests on to) answers a sign-in route or a request with a session cookie 503 not_leader, and the rest as the leader would without a session', async () => {
  const state = { leading: false };
  const pool = fakePool();
  const control = createControl({ config: config(), pool, log: memoryLog().log, leader: standInLeader(pool, state) });
  await control.listen(LOOPBACK);
  try {
    const admin = control.address('admin');
    for (const path of ['/console', '/console/login', '/console/callback?code=x&state=y', '/console/signed-out', '/console/anything']) {
      assertNotLeader(await get(admin, path, withSession(aSession)), path);
    }
    assertNotLeader(await post(admin, '/console/logout', aSession, { csrf: csrfToken(aSession) }), 'POST /console/logout');
    // The sign-in routes need no session: they are passed on (here: no leader).
    for (const path of SIGN_IN_PATHS) assertNotLeader(await get(admin, path), `${path} without a session`);
    // Without a session cookie of the console's form, the replica answers itself, as the leader would.
    for (const [path, init] of [['/console', {}], ['/console/anything', {}], ['/console/machines', withSession('not-a-session')]]) {
      const r = await get(admin, path, init);
      assert.equal(r.status, 303, path);
      assert.equal(r.headers.get('location'), `/console/login?return=${encodeURIComponent(path)}`, path);
      assertConsoleHeaders(r, `${path} on the standby`);
    }
    const out = await get(admin, '/console/logout', form({ csrf: 'x' }));
    assert.equal(out.status, 401, 'a POST without a session');
    assertConsoleHeaders(out, 'the 401 page on the standby');
    state.leading = true;
    assert.equal((await get(admin, '/console')).status, 303, 'the leader serves (no session: sign in)');
  } finally {
    await control.close(0);
  }
});

test('a session write refused because the replica stopped leading meanwhile answers 503 not_leader, not 500', async () => {
  await withConsole(async ({ base, mem }) => {
    // The session check (a write: it touches last_seen) on a page, and on sign-out.
    assertNotLeader(await get(base, '/console', withSession(aSession)), 'a page');
    assertNotLeader(await post(base, '/console/logout', aSession, { csrf: csrfToken(aSession) }), 'sign-out');
    // A sign-in whose session cannot be written: no session cookie.
    const r = await signIn(base, { user: { sub: 'user-1', name: 'Ada', roles: ['admin'] } });
    assertNotLeader(r.callback, 'the callback');
    assert.doesNotMatch(mem.text(), /request failed/, 'not logged as a failure');
  }, { pool: fencedOut() });
});

// ---- Starting a sign-in

test('sign-in starts with the code flow and PKCE (S256), a state and a nonce, and a __Host- cookie that is HttpOnly, Secure and SameSite=Lax', async () => {
  await withConsole(async ({ base }) => {
    const login = await get(base, '/console/login?return=%2Fconsole%2Fmachines');
    assert.equal(login.status, 303);
    assertConsoleHeaders(login, 'the sign-in redirect');
    const to = new URL(login.headers.get('location'));
    assert.equal(`${to.origin}${to.pathname}`, `${issuer.issuer}/authorize`);
    const q = to.searchParams;
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('client_id'), issuer.clientId);
    assert.equal(q.get('redirect_uri'), `${CONSOLE_URL}/console/callback`);
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.match(q.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.ok(q.get('scope').split(' ').includes('openid'));
    assert.match(q.get('state'), /^[A-Za-z0-9_-]{43}$/);
    assert.match(q.get('nonce'), /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!to.search.includes(issuer.clientSecret), 'the secret never goes to the browser');
    const c = setCookies(login)[SIGN_IN_COOKIE];
    assert.deepEqual(Object.keys(c.attributes).sort(), ['httponly', 'max-age', 'path', 'samesite', 'secure']);
    assert.equal(c.attributes.path, '/');
    assert.equal(c.attributes.samesite, 'Lax');
    assert.equal(c.attributes['max-age'], '600');
    assert.equal(parseSignIn(c.value).returnPath, '/console/machines');
    // The state, nonce and verifier come from the cookie; a second sign-in has others.
    const again = await get(base, '/console/login');
    assert.notEqual(new URL(again.headers.get('location')).searchParams.get('state'), q.get('state'));
    assert.equal(signInSecrets(c.value).state, q.get('state'));
  });
});

test('the return address after sign-in is a console path only: no other host, scheme, or way out', () => {
  for (const ok of ['/console', '/console/', '/console/machines', '/console/items?status=review&q=INV-1']) assert.equal(localReturnPath(ok), ok);
  for (const bad of [
    'https://evil.example.com/console', '//evil.example.com/console', '/\\evil.example.com', '/console/../v1/admin/tokens', '/console/./x',
    '/v1/admin/tokens', '/metrics', 'javascript:alert(1)', '/console\r\nSet-Cookie: x=1', '/console/%2e%2e/x?', '/console@evil.example.com', '', undefined, '/console#x',
  ]) {
    assert.equal(localReturnPath(bad), '/console', String(bad));
  }
});

test('a provider that cannot be reached: sign-in is not available (502), and nothing is called but the discovery address', async () => {
  const cfg = config(consoleEnv({ RPA_CONTROL_OIDC_ISSUER: 'https://127.0.0.1:1/realm' }));
  await withConsole(async ({ base, mem }) => {
    const r = await get(base, '/console/login');
    assert.equal(r.status, 502);
    assertConsoleHeaders(r, 'the 502 page');
    assert.match(mem.text(), /"reason":"idp_unreachable"/);
  }, { cfg });
});

test('a discovery document whose endpoints are not HTTPS, or whose issuer is another, is refused', async () => {
  issuer.metadata = { token_endpoint: `http://127.0.0.1:1/token` };
  try {
    await withConsole(async ({ base }) => assert.equal((await get(base, '/console/login')).status, 502));
  } finally {
    issuer.metadata = {};
  }
  issuer.metadata = { issuer: 'https://someone-else.example.com/realm' };
  try {
    await withConsole(async ({ base }) => assert.equal((await get(base, '/console/login')).status, 502));
  } finally {
    issuer.metadata = {};
  }
});

// ---- The callback: what is refused without a database

test('a callback without the sign-in cookie, with another browser\'s, with a wrong state or too late is refused, and makes no session', async () => {
  await withConsole(async ({ base, mem }) => {
    const login = await get(base, '/console/login');
    const back = new URL(issuer.authorize(login.headers.get('location')));
    const path = `${back.pathname}${back.search}`;
    const other = newSignIn('/console');
    const late = newSignIn('/console', Date.now() - 11 * 60 * 1000);
    const cases = [
      [undefined, 'no_sign_in'],
      [other, 'state_mismatch'],
      [late, 'expired'],
      ['not-a-sign-in', 'no_sign_in'],
    ];
    for (const [cookie, reason] of cases) {
      const r = await get(base, path, cookie === undefined ? {} : { headers: { cookie: `${SIGN_IN_COOKIE}=${cookie}` } });
      assert.equal(r.status, 400, reason);
      assertConsoleHeaders(r, reason);
      assert.equal(setCookies(r)[SESSION_COOKIE], undefined, `${reason}: no session`);
      assert.equal(setCookies(r)[SIGN_IN_COOKIE]?.attributes['max-age'], '0', `${reason}: the sign-in cookie is removed`);
      assert.ok(mem.text().includes(`"reason":"${reason}"`), reason);
    }
    // A HEAD of the callback completes nothing.
    assert.equal((await get(base, path, { method: 'HEAD', headers: { cookie: `${SIGN_IN_COOKIE}=${setCookies(login)[SIGN_IN_COOKIE].value}` } })).status, 405);
  });
});

test('the ID token is checked: issuer, audience, signature, expiry, nonce and an unsigned token are each refused', async () => {
  const spoiled = [
    [{ iss: 'https://someone-else.example.com/realm' }, 'issuer'],
    [{ aud: 'another-client' }, 'audience'],
    [{ foreignKey: true }, 'signature'],
    [{ exp: Math.floor(Date.now() / 1000) - 3600 }, 'expiry'],
    [{ nonce: 'a-nonce-of-another-sign-in' }, 'nonce'],
    [{ alg: 'none' }, 'unsigned'],
  ];
  await withConsole(async ({ base, mem }) => {
    for (const [tamper, what] of spoiled) {
      issuer.user = { sub: 'user-1', name: 'Ada', roles: ['admin'] };
      const login = await get(base, '/console/login');
      issuer.tamper = tamper;
      const back = new URL(issuer.authorize(login.headers.get('location')));
      const r = await get(base, `${back.pathname}${back.search}`, { headers: { cookie: `${SIGN_IN_COOKIE}=${setCookies(login)[SIGN_IN_COOKIE].value}` } });
      assert.equal(r.status, 400, what);
      assert.equal(setCookies(r)[SESSION_COOKIE], undefined, `${what}: no session`);
    }
    assert.equal((mem.text().match(/"reason":"token_invalid"/g) ?? []).length, spoiled.length);
  });
});

test('a code is redeemed with the PKCE verifier of the browser that started the sign-in: a code moved to another sign-in is refused', async () => {
  await withConsole(async ({ base }) => {
    const victim = await get(base, '/console/login');
    const attacker = await get(base, '/console/login');
    // The code of the victim's sign-in, with the state of the attacker's (whose cookie the attacker has).
    const code = new URL(issuer.authorize(victim.headers.get('location'))).searchParams.get('code');
    const state = new URL(attacker.headers.get('location')).searchParams.get('state');
    const r = await get(base, `/console/callback?code=${code}&state=${state}`, { headers: { cookie: `${SIGN_IN_COOKIE}=${setCookies(attacker)[SIGN_IN_COOKIE].value}` } });
    assert.equal(r.status, 400);
    assert.equal(setCookies(r)[SESSION_COOKIE], undefined);
  });
});

test('the provider refusing the sign-in (error=access_denied) is a refused sign-in, with the error code only', async () => {
  await withConsole(async ({ base, mem }) => {
    const login = await get(base, '/console/login');
    issuer.error = 'access_denied';
    const back = new URL(issuer.authorize(login.headers.get('location')));
    const r = await get(base, `${back.pathname}${back.search}&error_description=%3Cscript%3E`, { headers: { cookie: `${SIGN_IN_COOKIE}=${setCookies(login)[SIGN_IN_COOKIE].value}` } });
    assert.equal(r.status, 400);
    assert.match(mem.text(), /"reason":"idp_error","error":"access_denied"/);
    assert.ok(!r.body.includes('<script>'));
  });
});

test('refused callbacks without a verified user are counted, not written one by one, and an address past the limit gets 429 before the provider is called', async () => {
  const emitted = [];
  const audit = { emit: async (event, fields) => emitted.push({ event, ...fields }), close: async () => {} };
  await withConsole(async ({ base, ui }) => {
    issuer.user = { sub: 'user-1', name: 'Ada', roles: ['admin'] };
    const tokenCalls = () => issuer.calls.filter((c) => c === 'POST /realm/token').length;
    const before = tokenCalls();
    /** A fresh sign-in cookie and its state, as anyone gets them from /console/login. */
    const started = async () => {
      const login = await get(base, '/console/login');
      return { cookie: `${SIGN_IN_COOKIE}=${setCookies(login)[SIGN_IN_COOKIE].value}`, state: new URL(login.headers.get('location')).searchParams.get('state') };
    };
    for (let i = 0; i < SIGN_IN_FAILURE_LIMIT; i++) {
      const { cookie, state } = await started();
      const query = i % 2 === 0 ? `error=access_denied&state=${state}` : `code=junk-${i}&state=${state}`;
      assert.equal((await get(base, `/console/callback?${query}`, { headers: { cookie } })).status, 400, `attempt ${i + 1}`);
    }
    assert.equal(tokenCalls() - before, SIGN_IN_FAILURE_LIMIT / 2, 'the junk codes went to the token endpoint');
    // Past the limit: 429, with the console's headers, and the provider is not called, not even for a real sign-in.
    const { cookie, state } = await started();
    const over = await get(base, `/console/callback?code=junk&state=${state}`, { headers: { cookie } });
    assert.equal(over.status, 429);
    assertConsoleHeaders(over, 'the 429 page');
    assert.ok(Number(over.headers.get('retry-after')) >= 1 && Number(over.headers.get('retry-after')) <= SIGN_IN_FAILURE_WINDOW_MS / 1000);
    const real = await signIn(base);
    assert.equal(real.callback.status, 429, 'a real sign-in from the address waits too');
    assert.equal(tokenCalls() - before, SIGN_IN_FAILURE_LIMIT / 2, 'no token request past the limit');
    assert.equal(emitted.length, 0, 'nothing written per request');
    await ui.close();
    const byReason = Object.fromEntries(emitted.map((e) => [e.reason, e]));
    assert.deepEqual(Object.keys(byReason).sort(), ['idp_error', 'rate_limited', 'token_invalid']);
    assert.equal(byReason.idp_error.count, SIGN_IN_FAILURE_LIMIT / 2);
    assert.deepEqual(byReason.idp_error.errors, ['access_denied']);
    assert.equal(byReason.token_invalid.count, SIGN_IN_FAILURE_LIMIT / 2);
    assert.equal(byReason.rate_limited.count, 2);
    assert.ok(emitted.every((e) => e.event === 'console.sign-in-refused' && e.actor === 'unknown' && e.user === undefined));
    assert.deepEqual(byReason.token_invalid.addresses, ['127.0.0.1']);
  }, { audit });
});

test('the start of a sign-in is limited per address: past SIGN_IN_START_LIMIT starts in a minute the next is 429 before the provider is asked; another address, as a trusted proxy reports it, is not affected', async () => {
  const emitted = [];
  const audit = { emit: async (event, fields) => emitted.push({ event, ...fields }), close: async () => {} };
  await withConsole(async ({ base, ui }) => {
    const from = (address) => ({ headers: { 'x-forwarded-for': address } });
    assert.equal(SIGN_IN_START_LIMIT, 30);
    for (let i = 0; i < SIGN_IN_START_LIMIT; i++) assert.equal((await get(base, '/console/login', from('203.0.113.7'))).status, 303, `start ${i + 1}`);
    const calls = issuer.calls.length;
    const over = await get(base, '/console/login', from('203.0.113.7'));
    assert.equal(over.status, 429);
    assertConsoleHeaders(over, 'the 429 page');
    const retry = Number(over.headers.get('retry-after'));
    assert.ok(retry >= 1 && retry <= SIGN_IN_FAILURE_WINDOW_MS / 1000, `Retry-After ${retry}`);
    assert.equal(over.headers.get('location'), null, 'not sent to the provider');
    assert.equal(setCookies(over)[SIGN_IN_COOKIE]?.value ?? '', '', 'no sign-in cookie');
    assert.equal(issuer.calls.length, calls, 'nothing asked of the provider');
    // A client that writes another address in front of the proxy's is still counted as the proxy reports it.
    assert.equal((await get(base, '/console/login', from('192.0.2.1, 203.0.113.7'))).status, 429);
    assert.equal((await get(base, '/console/login', from('203.0.113.8'))).status, 303, 'another address');
    await ui.close();
    assert.ok(emitted.some((e) => e.event === 'console.sign-in-refused' && e.reason === 'rate_limited' && e.count === 2), 'the 429s are counted');
  }, { audit, proxies: ['127.0.0.1'] });
});

// ---- Roles

test('roles come from the configured claim, the highest counts; a role map reads groups; nothing else gives a role', () => {
  const s = { rolesClaim: 'roles', roleMap: null };
  assert.equal(roleOf({ roles: ['viewer', 'admin'] }, s).role, 'admin');
  assert.equal(roleOf({ roles: 'operator' }, s).role, 'operator');
  assert.equal(roleOf({ roles: ['Admin', 'root', 7] }, s).role, undefined);
  assert.equal(roleOf({ groups: ['admin'] }, s).role, undefined, 'another claim gives nothing');
  const g = { rolesClaim: 'groups', roleMap: { 'a1b2': ['admin'], 'c3d4': ['viewer'] } };
  assert.equal(roleOf({ groups: ['c3d4', 'zzz'] }, g).role, 'viewer');
  assert.equal(roleOf({ groups: ['admin'] }, g).role, undefined, 'with a map, only mapped values count');
  assert.deepEqual(roleOf({ _claim_names: { groups: 'src1' }, _claim_sources: { src1: {} } }, g), { role: undefined, overage: true });
  assert.ok(hasRole('admin', 'operator') && hasRole('operator', 'operator') && !hasRole('viewer', 'operator') && !hasRole('nobody', 'viewer'));
  assert.equal(CONSOLE_RIGHTS.view, 'viewer');
  assert.ok(Object.entries(CONSOLE_RIGHTS).every(([action, role]) => action === 'view' || role !== 'viewer'), 'a viewer can change nothing');
});

test('a user whose claim gives no role gets a plain "no access" page and no session (needs no database)', async () => {
  await withConsole(async ({ base, mem }) => {
    const r = await signIn(base, { user: { sub: 'user-9', name: 'Nora <b>No-role</b>', roles: ['guest'] } });
    assert.equal(r.callback.status, 403);
    assert.match(r.callback.body, /no access to RPA Control/);
    assert.ok(r.callback.body.includes('Nora &lt;b&gt;No-role&lt;/b&gt;'), 'the name is escaped');
    assert.equal(r.session, undefined);
    assert.match(mem.text(), /"reason":"no_role"/);
    const overage = await signIn(base, { user: { sub: 'user-8', name: 'Gus', _claim_names: { roles: 'src1' }, _claim_sources: { src1: { endpoint: 'https://graph.example.com' } } } });
    assert.equal(overage.callback.status, 403);
    assert.match(overage.callback.body, /reference instead of your groups/);
  });
});

// ---- Requests without a session

test('without a session a page sends the browser to sign in (and back), and a POST is refused with 401', async () => {
  await withConsole(async ({ base, changed }) => {
    const r = await get(base, '/console');
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), '/console/login?return=%2Fconsole');
    assertConsoleHeaders(r, 'the redirect to sign in');
    const p = await get(base, '/console/test', form({ csrf: 'x' }));
    assert.equal(p.status, 401);
    assertConsoleHeaders(p, 'the 401 page');
    assert.equal(changed(), 0);
    // A path the console does not have is answered as any page without a session: no 404 that tells it apart.
    for (const path of ['/console/nothing-here', '/console/console.css', '/console/machines/x/y']) {
      const r = await get(base, path);
      assert.equal(r.status, 303, path);
      assert.equal(r.headers.get('location'), `/console/login?return=${encodeURIComponent(path)}`, path);
      assertConsoleHeaders(r, path);
    }
  });
});

test('the stylesheet is inside each page, and the Content-Security-Policy allows exactly it by its SHA-256', async () => {
  await withConsole(async ({ base }) => {
    // A page every caller gets without a database: the callback's refusal of a sign-in that was never started.
    const page = await get(base, '/console/callback');
    assert.equal(page.status, 400);
    assertConsoleHeaders(page, 'a page');
    assert.doesNotMatch(page.body, /<link\b/i, 'no stylesheet link');
    const styles = [...page.body.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
    assert.deepEqual(styles, [STYLESHEET], 'one style element, the stylesheet as it is');
    const hash = createHash('sha256').update(styles[0], 'utf8').digest('base64');
    assert.match(page.headers.get('content-security-policy'), new RegExp(`(?:^|; )style-src 'sha256-${hash.replace(/[+/]/g, '\\$&')}'(?:;|$)`));
    assert.doesNotMatch(page.body, /\sstyle=/i, 'no style attribute, which the policy would refuse');
  });
});

test('a failed discovery is tried again only after DISCOVERY_RETRY_MS: sign-ins meanwhile get the same 502 without a call to the provider', async () => {
  let t = 1_000_000;
  const discoveries = () => issuer.calls.filter((c) => c === 'GET /realm/.well-known/openid-configuration').length;
  issuer.metadata = { issuer: 'https://someone-else.example.com/realm' };
  try {
    await withConsole(async ({ base }) => {
      const before = discoveries();
      assert.equal((await get(base, '/console/login')).status, 502);
      assert.equal(discoveries() - before, 1);
      issuer.metadata = {};
      t += DISCOVERY_RETRY_MS - 1;
      assert.equal((await get(base, '/console/login')).status, 502, 'within the interval');
      assert.equal(discoveries() - before, 1, 'no second discovery within the interval');
      t += 1;
      assert.equal((await get(base, '/console/login')).status, 303, 'tried again after the interval');
      assert.equal(discoveries() - before, 2);
    }, { now: () => t });
  } finally {
    issuer.metadata = {};
  }
});

test('escaping: every value written into a page is escaped', () => {
  assert.equal(escapeHtml(`<a href="x" onclick='y'>&</a>`), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  const page = html`<p title="${'"><script>'}">${'<img src=x onerror=1>'}${html`<b>${'&'}</b>`}</p>`;
  assert.equal(htmlText(page), '<p title="&quot;&gt;&lt;script&gt;">&lt;img src=x onerror=1&gt;<b>&amp;</b></p>');
});

test('the request origin check: the console\'s own origin or none passes; Origin: null is refused, and the pages send Referrer-Policy: same-origin so a browser never needs it', () => {
  const secret = 'rpa_cs_' + 'a'.repeat(43);
  const csrf = csrfToken(secret);
  const request = (headers) => ({ headers, rawHeaders: Object.entries(headers).flat() });
  const allowed = (headers) => csrfAllowed(request(headers), new URLSearchParams({ csrf }), secret, CONSOLE_URL);
  assert.equal(allowed({ origin: CONSOLE_URL, 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(allowed({}), true, 'a client that sends neither header (not a browser) is judged by the token');
  // null is what a sandboxed frame, a data: or file: page, or a redirect from another origin sends: it does not say
  // the request came from the console, so it is refused even with the right token and Sec-Fetch-Site: same-origin.
  assert.equal(allowed({ origin: 'null', 'sec-fetch-site': 'same-origin' }), false, 'Origin: null');
  assert.equal(allowed({ origin: 'null' }), false, 'Origin: null without Sec-Fetch-Site');
  // A browser sends null with a form when the page's Referrer-Policy is no-referrer; the console's pages say same-origin.
  assert.equal(CONSOLE_HEADERS['Referrer-Policy'], 'same-origin');
});

// ---- With a database: sessions

/** The console wired into a whole control on a migrated database: fn({ base, pool, control, mem }). */
async function withDatabaseConsole(fn, { instances = 1 } = {}) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const mems = [];
    const controls = [];
    try {
      for (let i = 0; i < instances; i++) {
        const mem = memoryLog();
        const control = createControl({ config: config(), pool, log: mem.log, deliverAudit: false });
        await control.listen(LOOPBACK);
        mems.push(mem);
        controls.push(control);
      }
      await fn({ pool, controls, bases: controls.map((c) => c.address('admin')), base: controls[0].address('admin'), mem: mems[0], mems });
    } finally {
      for (const c of controls) await c.close(0);
    }
  });
}

test('sign-in: a session row that holds only the hash, the session cookie (__Host-, HttpOnly, Secure, SameSite=Lax, Path=/), the page with name and role', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabaseConsole(async ({ base, pool }) => {
    const r = await signIn(base, { user: { sub: 'user-1', name: 'Ada <i>Admin</i>', roles: ['admin'] }, returnPath: '/console?from=x' });
    assert.equal(r.callback.status, 303, r.callback.body);
    assert.equal(r.callback.headers.get('location'), '/console?from=x');
    assertConsoleHeaders(r.callback, 'the callback');
    const c = setCookies(r.callback)[SESSION_COOKIE];
    assert.match(c.value, /^rpa_cs_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(Object.keys(c.attributes).sort(), ['httponly', 'max-age', 'path', 'samesite', 'secure']);
    assert.equal(c.attributes.path, '/');
    assert.equal(c.attributes.samesite, 'Lax');
    assert.equal(Number(c.attributes['max-age']), ABSOLUTE_MS / 1000);
    assert.equal(setCookies(r.callback)[SIGN_IN_COOKIE].attributes['max-age'], '0', 'the sign-in cookie is removed');
    const rows = (await pool.query('SELECT id_hash, subject, claims, expires_at - created_at AS lifetime FROM sessions')).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id_hash, secretHash(c.value));
    assert.equal(rows[0].subject, 'user-1');
    assert.equal(rows[0].claims.role, 'admin');
    assert.ok(!JSON.stringify(rows).includes(c.value), 'the database never holds the session value');
    const page = await get(base, '/console', withSession(c.value));
    assert.equal(page.status, 200);
    assertConsoleHeaders(page, 'the console page');
    assert.match(page.headers.get('content-type'), /^text\/html; charset=utf-8$/);
    assert.ok(page.body.includes('Ada &lt;i&gt;Admin&lt;/i&gt;'), 'the name, escaped');
    assert.match(page.body, /<dd>admin<\/dd>/);
    assert.ok(page.body.includes(`name="csrf" value="${csrfToken(c.value)}"`), 'the sign-out form carries the CSRF token');
    assert.doesNotMatch(page.body, /<script/i);
    const signIns = await until(async () => (await events(pool, 'console.sign-in')).length === 1 && events(pool, 'console.sign-in'), 5000, 'the sign-in event');
    assert.equal(signIns[0].actor, 'user:user-1');
    assert.deepEqual(signIns[0].user, { subject: 'user-1', name: 'Ada <i>Admin</i>', role: 'admin' });
    // Only the discovery address, the token endpoint and the key set were called.
    assert.deepEqual([...new Set(issuer.calls)].sort(), ['GET /realm/.well-known/openid-configuration', 'GET /realm/jwks', 'POST /realm/token'].sort());
  });
});

test('a sign-in that completes does not count toward the limit on starts; starts that end in no sign-in do', { skip: dbSkip, timeout: 120_000 }, async () => {
  await withDatabaseConsole(async ({ base, pool }) => {
    const user = { sub: 'user-1', name: 'Ada', roles: ['viewer'] };
    for (let i = 0; i < SIGN_IN_START_LIMIT + 5; i++) {
      const r = await signIn(base, { user });
      assert.equal(r.callback.status, 303, `sign-in ${i + 1}: ${r.callback.body}`);
      assert.ok(r.session, `sign-in ${i + 1} made a session`);
    }
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, SIGN_IN_START_LIMIT + 5);
    // The same address, starts left unfinished: the limit counts them alone.
    for (let i = 0; i < SIGN_IN_START_LIMIT; i++) assert.equal((await get(base, '/console/login')).status, 303, `start ${i + 1}`);
    const over = await get(base, '/console/login');
    assert.equal(over.status, 429);
    assert.match(over.body, /Too many sign-ins were started from your address\. Wait a minute/);
    assert.ok(Number(over.headers.get('retry-after')) >= 1);
  });
});

test('a new session id at every sign-in: the session the browser held before is deleted, so a planted value is worth nothing', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabaseConsole(async ({ base, pool }) => {
    const first = await signIn(base, { user: { sub: 'user-1', name: 'Ada', roles: ['admin'] } });
    const second = await signIn(base, { user: { sub: 'user-2', name: 'Bob', roles: ['viewer'] }, session: first.session });
    assert.notEqual(second.session, first.session);
    assert.equal((await get(base, '/console', withSession(first.session))).status, 303, 'the old session is gone');
    assert.equal((await get(base, '/console', withSession(second.session))).status, 200);
    assert.deepEqual((await pool.query('SELECT subject FROM sessions')).rows.map((r) => r.subject), ['user-2']);
  });
});

test('a viewer cannot post: refused with 403 and an audit event; an operator can', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await withConsole(async ({ base, changed }) => {
      const viewer = await signIn(base, { user: { sub: 'v-1', name: 'Vera', roles: ['viewer'] } });
      const r = await post(base, '/console/test', viewer.session, { csrf: csrfToken(viewer.session) });
      assert.equal(r.status, 403);
      assertConsoleHeaders(r, 'the 403 page');
      assert.equal(changed(), 0);
      const refusals = await until(async () => (await events(pool, 'console.refused')).length === 1 && events(pool, 'console.refused'), 5000, 'the refusal event');
      assert.equal(refusals[0].reason, 'role');
      assert.equal(refusals[0].need, 'operator');
      assert.equal(refusals[0].user.role, 'viewer');
      assert.equal(refusals[0].path, '/console/test');
      const operator = await signIn(base, { user: { sub: 'o-1', name: 'Otto', roles: ['operator'] } });
      assert.equal((await post(base, '/console/test', operator.session, { csrf: csrfToken(operator.session) })).status, 303);
      assert.equal(changed(), 1);
    }, { pool });
  });
});

test('no CSRF token, a wrong one, another session\'s, or a request from another site is refused, and changes nothing', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await withConsole(async ({ base, changed }) => {
      const admin = await signIn(base, { user: { sub: 'a-1', name: 'Ada', roles: ['admin'] } });
      const other = await signIn(base, { user: { sub: 'a-2', name: 'Al', roles: ['admin'] } });
      const token = csrfToken(admin.session);
      for (const [fields, headers, what] of [
        [{}, {}, 'no token'],
        [{ csrf: 'x'.repeat(43) }, {}, 'a wrong token'],
        [{ csrf: csrfToken(other.session) }, {}, "another session's token"],
        [{ csrf: token, ...{} }, { origin: 'https://evil.example.com' }, 'another origin'],
        [{ csrf: token }, { origin: 'null', 'sec-fetch-site': 'same-origin' }, 'an opaque origin (null)'],
        [{ csrf: token }, { 'sec-fetch-site': 'cross-site' }, 'a cross-site request'],
        [{ csrf: token }, { 'sec-fetch-site': 'same-site' }, 'a request from a sibling site'],
      ]) {
        const r = await post(base, '/console/test', admin.session, fields, headers);
        assert.equal(r.status, 403, what);
      }
      // Two tokens in one form are refused too.
      const twice = await get(base, '/console/test', withSession(admin.session, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${token}&csrf=${token}` }));
      assert.equal(twice.status, 403);
      assert.equal(changed(), 0);
      const refusals = await until(async () => (await events(pool, 'console.refused')).length >= 8 && events(pool, 'console.refused'), 5000, 'the refusal events');
      assert.ok(refusals.every((e) => e.reason === 'csrf'));
      // With the token, from the console's own origin, as the form, or as the header: allowed.
      assert.equal((await post(base, '/console/test', admin.session, { csrf: token }, { origin: CONSOLE_URL, 'sec-fetch-site': 'same-origin' })).status, 303);
      assert.equal((await get(base, '/console/test', withSession(admin.session, { method: 'POST', headers: { 'x-csrf-token': token } }))).status, 303);
      assert.equal(changed(), 2);
    }, { pool });
  });
});

test('an expired session is redirected to sign in: idle too long, or past its absolute limit; its row is deleted', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabaseConsole(async ({ base, pool }) => {
    const idle = await signIn(base, { user: { sub: 'u-1', name: 'Ida', roles: ['viewer'] } });
    assert.equal((await get(base, '/console', withSession(idle.session))).status, 200);
    await pool.query("UPDATE sessions SET last_seen = now() - make_interval(secs => $2) - interval '1 second' WHERE id_hash = $1", [secretHash(idle.session), IDLE_MS / 1000]);
    const r = await get(base, '/console?x=1', withSession(idle.session));
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), '/console/login?return=%2Fconsole%3Fx%3D1');
    assert.equal(setCookies(r)[SESSION_COOKIE].attributes['max-age'], '0', 'the cookie is removed');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions WHERE id_hash = $1', [secretHash(idle.session)])).rows[0].n, 0);

    const old = await signIn(base, { user: { sub: 'u-2', name: 'Olga', roles: ['viewer'] } });
    await pool.query("UPDATE sessions SET created_at = now() - make_interval(secs => $2) - interval '1 minute', expires_at = now() - interval '1 second' WHERE id_hash = $1", [secretHash(old.session), ABSOLUTE_MS / 1000]);
    assert.equal((await get(base, '/console', withSession(old.session))).status, 303);
    // A POST with an ended session is refused (401), not carried out.
    assert.equal((await post(base, '/console/logout', old.session, { csrf: csrfToken(old.session) })).status, 401);
  });
});

test('sign-out deletes the session row and the cookie, needs the CSRF token, and is an audit event', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabaseConsole(async ({ base, pool }) => {
    const s = await signIn(base, { user: { sub: 'u-1', name: 'Ada', roles: ['viewer'] } });
    assert.equal((await post(base, '/console/logout', s.session, {})).status, 403, 'no token: not signed out');
    const r = await post(base, '/console/logout', s.session, { csrf: csrfToken(s.session) });
    // The answer is the signed-out page itself: no route shows it to a caller without a session.
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('location'), null);
    assert.match(r.body, /You are signed out of the RPA Control console/);
    assertConsoleHeaders(r, 'the signed-out page');
    assert.equal(setCookies(r)[SESSION_COOKIE].attributes['max-age'], '0');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 0);
    assert.equal((await get(base, '/console', withSession(s.session))).status, 303, 'the old value no longer works');
    const out = await get(base, '/console/signed-out');
    assert.equal(out.status, 303, 'the old address of the signed-out page is any console page: sign in first');
    assert.match(out.headers.get('location'), /^\/console\/login\?return=/);
    const signOuts = await until(async () => (await events(pool, 'console.sign-out')).length === 1 && events(pool, 'console.sign-out'), 5000, 'the sign-out event');
    assert.equal(signOuts[0].actor, 'user:u-1');
  });
});

test('two instances on one database: a sign-in begun on one completes on the other, and the session works on both', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabaseConsole(async ({ bases, pool }) => {
    const [a, b] = bases;
    const r = await signIn(a, { finish: b, user: { sub: 'u-1', name: 'Ada', roles: ['operator'] } });
    assert.equal(r.callback.status, 303, r.callback.body);
    assert.ok(r.session);
    assert.equal((await get(a, '/console', withSession(r.session))).status, 200);
    assert.equal((await get(b, '/console', withSession(r.session))).status, 200);
    // Signed out on one: gone on both.
    assert.equal((await post(a, '/console/logout', r.session, { csrf: csrfToken(r.session) })).status, 200);
    assert.equal((await get(b, '/console', withSession(r.session))).status, 303);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 0);
  }, { instances: 2 });
});

test('a takeover: the old leader\'s session write is refused (503), and a sign-in begun there completes on the new leader, where the sessions work', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const a = createLeader({ pool, log: memoryLog().log, holder: 'test-host/a' });
    const b = createLeader({ pool, log: memoryLog().log, holder: 'test-host/b' });
    const mems = [memoryLog(), memoryLog()];
    const controls = [
      createControl({ config: config(), pool, log: mems[0].log, deliverAudit: false, leader: a }),
      createControl({ config: config(), pool, log: mems[1].log, deliverAudit: false, leader: b }),
    ];
    try {
      for (const c of controls) await c.listen(LOOPBACK);
      const [onA, onB] = controls.map((c) => c.address('admin'));
      await a.tick();
      await b.tick();
      assert.ok(a.isLeader() && !b.isLeader());
      const first = await signIn(onA, { user: { sub: 'u-1', name: 'Ada', roles: ['admin'] } });
      assert.equal(first.callback.status, 303, first.callback.body);
      assert.equal((await get(onA, '/console', withSession(first.session))).status, 200);
      assertNotLeader(await get(onB, '/console', withSession(first.session)), 'the replica that does not lead');
      // A sign-in begun on a; then b takes over (the lease ran out on the database's clock).
      const login = await get(onA, '/console/login');
      await pool.query("UPDATE leader SET renewed_at = renewed_at - interval '1 hour'");
      await b.tick();
      assert.ok(b.isLeader());
      assert.ok(a.isLeader(), "a's own clock has not passed the fence: it still thinks it leads");
      assertNotLeader(await get(onA, '/console', withSession(first.session)), 'the old leader, whose write is refused');
      assert.equal(a.isLeader(), false, 'the refusal tells a it lost the lease');
      assert.doesNotMatch(mems[0].text(), /request failed/);
      // The browser comes back to the console's address, now served by b: the sign-in completes there.
      const back = new URL(issuer.authorize(login.headers.get('location')));
      const cookie = `${SIGN_IN_COOKIE}=${setCookies(login)[SIGN_IN_COOKIE].value}`;
      const done = await get(onB, `${back.pathname}${back.search}`, { headers: { cookie } });
      assert.equal(done.status, 303, done.body);
      const second = setCookies(done)[SESSION_COOKIE].value;
      assert.equal((await get(onB, '/console', withSession(second))).status, 200);
      assert.equal((await get(onB, '/console', withSession(first.session))).status, 200, 'the session made on a works on b');
      assertNotLeader(await get(onA, '/console', withSession(second)), 'a no longer serves');
    } finally {
      for (const c of controls) await c.close(0);
      a.close();
      b.close();
    }
  });
});

test('a refused sign-in is an audit event with its reason; ones that never reached the provider are counted per reason', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabaseConsole(async ({ base, pool, controls }) => {
    const r = await signIn(base, { user: { sub: 'u-9', name: 'Nora', roles: [] } });
    assert.equal(r.callback.status, 403);
    for (let i = 0; i < 3; i++) assert.equal((await get(base, '/console/callback?code=x&state=y')).status, 400);
    await controls[0].close(0);
    const refused = await until(async () => (await events(pool, 'console.sign-in-refused')).length === 2 && events(pool, 'console.sign-in-refused'), 5000, 'the refusals');
    const noRole = refused.find((e) => e.reason === 'no_role');
    assert.equal(noRole.actor, 'user:u-9');
    assert.deepEqual(noRole.user, { subject: 'u-9', name: 'Nora' });
    const counted = refused.find((e) => e.reason === 'no_sign_in');
    assert.equal(counted.count, 3);
    assert.deepEqual(counted.addresses, ['127.0.0.1']);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 0);
  });
});

test('masking: no log line, page, audit event or database row holds the client secret, a code, a token, the verifier or a cookie value', { skip: dbSkip, timeout: 60_000 }, async () => {
  await withDatabaseConsole(async ({ base, pool, mem, controls }) => {
    const s = await signIn(base, { user: { sub: 'u-1', name: 'Ada', roles: ['admin'] } });
    const page = await get(base, '/console', withSession(s.session));
    await post(base, '/console/logout', s.session, {});
    await post(base, '/console/logout', s.session, { csrf: csrfToken(s.session) });
    const n = await signIn(base, { user: { sub: 'u-2', name: 'Nora', roles: [] } });
    await get(base, `/console/callback?code=${n.code}&state=x`);
    await controls[0].close(0);
    const outbox = (await pool.query('SELECT event FROM audit_outbox')).rows.map((r) => JSON.stringify(r.event)).join('\n');
    const rows = JSON.stringify((await pool.query('SELECT * FROM sessions')).rows);
    const secrets = [issuer.clientSecret, s.session, s.pending.value, n.pending.value, s.code, n.code, ...issuer.issued].filter(Boolean);
    for (const [where, text] of [['the log', mem.text()], ['the audit outbox', outbox], ['the sessions table', rows], ['the page', page.body], ['the callback answer', s.callback.body + n.callback.body]]) {
      for (const secret of secrets) assert.ok(!text.includes(secret), `${where} holds no secret`);
    }
    assert.ok(outbox.includes('console.sign-in') && outbox.includes('console.sign-out') && outbox.includes('console.refused') && outbox.includes('console.sign-in-refused'));
  });
});
