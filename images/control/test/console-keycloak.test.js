// The console's sign-in against a real identity provider: Keycloak, which CI's control-db job starts over HTTPS (a
// certificate for localhost made in the job; its file is RPA_CONTROL_TEST_KEYCLOAK_CA_FILE). The test makes its own
// realm through Keycloak's admin API: a confidential client with a random secret and the redirect URI of the console,
// its client roles admin, operator and viewer put into the ID token's `roles` claim (as the setup guide tells an
// operator to), and three users with random passwords: an admin, a viewer and one without a role. Each signs in
// through Keycloak's own login form. Needs a database as well (the session rows). Skipped, with a message, without
// RPA_CONTROL_TEST_KEYCLOAK_URL; the admin password of that Keycloak is a CI-only value of the job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { loadConfig } from '../src/config.mjs';
import { migrate } from '../src/db.mjs';
import { createControl } from '../src/server.mjs';
import { csrfToken } from '../src/console/csrf.mjs';
import { SIGN_IN_COOKIE } from '../src/console/oidc.mjs';
import { SESSION_COOKIE } from '../src/console/session.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { get, LOOPBACK, memoryLog, TEST_PASSWORD } from './service-helpers.js';

const KEYCLOAK = process.env.RPA_CONTROL_TEST_KEYCLOAK_URL;
const keycloakSkip = !KEYCLOAK ? 'no Keycloak: set RPA_CONTROL_TEST_KEYCLOAK_URL (CI control-db starts one) to run the sign-in against a real identity provider' : dbSkip;
const CONSOLE_URL = 'https://rpa-admin.example.com';
const CLIENT_ID = 'rpa-console';

/** One HTTPS request to Keycloak with its CA: { status, headers, body, cookies (name=value of each Set-Cookie) }. */
function keycloak(method, url, { body, headers = {}, cookies = [] } = {}) {
  const ca = readFileSync(process.env.RPA_CONTROL_TEST_KEYCLOAK_CA_FILE, 'utf8');
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(body);
    const req = request(url, {
      method,
      ca,
      headers: { ...headers, ...(cookies.length ? { cookie: cookies.join('; ') } : {}), ...(data ? { 'content-length': data.length } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        cookies: (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]),
      }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function adminApi(token, method, path, body) {
  const r = await keycloak(method, `${KEYCLOAK}/admin/realms${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });
  assert.ok(r.status >= 200 && r.status < 300, `${method} ${path}: ${r.status} ${r.body.slice(0, 300)}`);
  return r.body ? JSON.parse(r.body) : undefined;
}

/** A realm of this run's own: the console's client with a random secret, its roles, and users. */
async function makeRealm() {
  const login = await keycloak('POST', `${KEYCLOAK}/realms/master/protocol/openid-connect/token`, {
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: process.env.RPA_CONTROL_TEST_KEYCLOAK_ADMIN_PASSWORD ?? '' }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(login.status, 200, 'the Keycloak admin signs in');
  const token = JSON.parse(login.body).access_token;
  const realm = `rpa-${randomBytes(4).toString('hex')}`;
  const secret = randomBytes(24).toString('base64url');
  await adminApi(token, 'POST', '', { realm, enabled: true });
  await adminApi(token, 'POST', `/${realm}/clients`, {
    clientId: CLIENT_ID,
    protocol: 'openid-connect',
    publicClient: false,
    secret,
    redirectUris: [`${CONSOLE_URL}/console/callback`],
    standardFlowEnabled: true,
    directAccessGrantsEnabled: false,
    attributes: { 'pkce.code.challenge.method': 'S256' },
    protocolMappers: [{
      name: 'console roles',
      protocol: 'openid-connect',
      protocolMapper: 'oidc-usermodel-client-role-mapper',
      config: {
        'claim.name': 'roles', multivalued: 'true', 'jsonType.label': 'String', 'id.token.claim': 'true', 'access.token.claim': 'true',
        'userinfo.token.claim': 'true', 'usermodel.clientRoleMapping.clientId': CLIENT_ID,
      },
    }],
  });
  const [client] = await adminApi(token, 'GET', `/${realm}/clients?clientId=${CLIENT_ID}`);
  for (const role of ['admin', 'operator', 'viewer']) await adminApi(token, 'POST', `/${realm}/clients/${client.id}/roles`, { name: role });
  const users = {};
  for (const [username, role] of [['ada', 'admin'], ['vera', 'viewer'], ['nora', undefined]]) {
    const password = randomBytes(18).toString('base64url');
    await adminApi(token, 'POST', `/${realm}/users`, {
      username, email: `${username}@example.com`, firstName: username, lastName: 'Test', enabled: true, emailVerified: true, requiredActions: [],
      credentials: [{ type: 'password', value: password, temporary: false }],
    });
    const [user] = await adminApi(token, 'GET', `/${realm}/users?username=${username}&exact=true`);
    if (role) {
      const rep = await adminApi(token, 'GET', `/${realm}/clients/${client.id}/roles/${role}`);
      await adminApi(token, 'POST', `/${realm}/users/${user.id}/role-mappings/clients/${client.id}`, [rep]);
    }
    users[username] = password;
  }
  return { issuer: `${KEYCLOAK}/realms/${realm}`, secret, users };
}

const unescape = (s) => s.replaceAll('&amp;', '&').replaceAll('&#x3D;', '=').replaceAll('&#61;', '=');

/** A sign-in through the console and Keycloak's login form: the callback's answer. */
async function signIn(base, username, password) {
  const start = await get(base, '/console/login');
  assert.equal(start.status, 303);
  const pending = start.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${SIGN_IN_COOKIE}=`));
  const form = await keycloak('GET', start.headers.get('location'));
  assert.equal(form.status, 200, 'the login form');
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(form.body) ?? /action="([^"]+login-actions\/authenticate[^"]*)"/.exec(form.body);
  assert.ok(action, 'the login form has an action');
  const done = await keycloak('POST', unescape(action[1]), {
    body: new URLSearchParams({ username, password, credentialId: '' }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    cookies: form.cookies,
  });
  assert.equal(done.status, 302, `Keycloak signs ${username} in: ${done.body.slice(0, 200)}`);
  const back = new URL(done.headers.location);
  assert.equal(back.origin, CONSOLE_URL);
  return get(base, `${back.pathname}${back.search}`, { headers: { cookie: pending } });
}

test('sign-in against Keycloak: an admin and a viewer get their role, a user without one gets no access', { skip: keycloakSkip, timeout: 120_000 }, async () => {
  const realm = await makeRealm();
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const files = {
      '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`,
      '/run/secrets/oidc-secret': realm.secret,
      '/run/secrets/oidc-ca.pem': readFileSync(process.env.RPA_CONTROL_TEST_KEYCLOAK_CA_FILE, 'utf8'),
    };
    const config = loadConfig({
      RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com',
      RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url',
      RPA_CONTROL_OIDC_ISSUER: realm.issuer,
      RPA_CONTROL_OIDC_CLIENT_ID: CLIENT_ID,
      RPA_CONTROL_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc-secret',
      RPA_CONTROL_CONSOLE_URL: CONSOLE_URL,
      RPA_CONTROL_OIDC_CA_FILE: '/run/secrets/oidc-ca.pem',
    }, { readFile: (path) => files[path] });
    const mem = memoryLog();
    const control = createControl({ config, pool, log: mem.log, deliverAudit: false });
    await control.listen(LOOPBACK);
    try {
      const base = control.address('admin');
      const sessionOf = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);

      const ada = await signIn(base, 'ada', realm.users.ada);
      assert.equal(ada.status, 303, ada.body);
      const adaSession = sessionOf(ada);
      const page = await get(base, '/console', { headers: { cookie: `${SESSION_COOKIE}=${adaSession}` } });
      assert.equal(page.status, 200);
      assert.match(page.body, /<dd>admin<\/dd>/);

      const vera = await signIn(base, 'vera', realm.users.vera);
      assert.equal(vera.status, 303, vera.body);
      const veraPage = await get(base, '/console', { headers: { cookie: `${SESSION_COOKIE}=${sessionOf(vera)}` } });
      assert.match(veraPage.body, /<dd>viewer<\/dd>/);

      const nora = await signIn(base, 'nora', realm.users.nora);
      assert.equal(nora.status, 403);
      assert.match(nora.body, /no access to RPA Control/);
      assert.equal(sessionOf(nora), undefined);

      const out = await get(base, '/console/logout', {
        method: 'POST', headers: { cookie: `${SESSION_COOKIE}=${adaSession}`, 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${csrfToken(adaSession)}`,
      });
      assert.equal(out.status, 200, 'the signed-out page');
      assert.match(out.body, /You are signed out of the RPA Control console/);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 1, "only the viewer's session is left");
      assert.ok(!mem.text().includes(realm.secret), 'the client secret is in no log line');
    } finally {
      await control.close(0);
    }
  });
});
