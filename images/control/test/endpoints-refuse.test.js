// The rule of this image: without a valid credential a caller gets a refusal and nothing else. This walks every route
// and upgrade both listeners have registered (http.mjs routes()), in both roles (RPA Control, RPA Queue), on a replica
// that leads and on one that does not, with the console on and off, and calls each one (every method it takes, HEAD
// for a GET) without a credential and with well-formed wrong ones: an admin key, a client key, a health token, a
// metrics token (none of them the configured one) and a console session cookie of the right form that names no
// session. Every answer must be a refusal:
// - 400 (cannot be parsed), 401, 403, 404, 405, 413 or 429, a JSON body holding only error and message, or one of
//   the console's plain pages;
// - 503 not_leader;
// - the console's redirect to its sign-in (303 to /console/login).
// The exceptions are named here and nowhere else: the console's two sign-in routes (SIGN_IN_PATHS), the start of a
// sign-in and its callback, which are the sign-in itself and are not called, and the machine leg (/v1/machine), which carries its credential inside the
// connection: it answers 101 and then sends one challenge (a nonce of that connection), nothing else, until the
// machine proves its key. A new route that answers without a credential fails this test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTROL_PATHS } from '../protocol/limits.mjs';
import { loadConfig } from '../src/config.mjs';
import { SIGN_IN_PATHS } from '../src/console/console.mjs';
import { ROLES } from '../src/role.mjs';
import { createControl } from '../src/server.mjs';
import { ADMIN_KEY_PATH, LOOPBACK, memoryLog, METRICS_TOKEN_PATH, raw, TEST_ADMIN_KEY, TEST_METRICS_TOKEN, TEST_PASSWORD, upgradeRequest } from './service-helpers.js';

/** A stand-in database that holds nothing: every query finds no row and changes none. */
function emptyDatabase() {
  const query = async () => ({ rows: [], rowCount: 0 });
  return { query, connect: async () => ({ query, release: () => {} }), end: async () => {} };
}

/** A replica that does not lead, and sees no leader to pass admin requests on to. */
const standby = (pool) => ({ isLeader: () => false, fenced: pool, subscribe: () => () => {}, start: async () => {}, release: async () => {}, close: () => {} });

/** The settings of a role, with an admin key and a metrics token configured, and the console on or off. */
function settings(role, consoleOn) {
  const P = role.settingsPrefix;
  const files = {
    '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`,
    [ADMIN_KEY_PATH]: `${TEST_ADMIN_KEY}\n`,
    [METRICS_TOKEN_PATH]: `${TEST_METRICS_TOKEN}\n`,
    '/run/secrets/oidc-client-secret': 'a-client-secret-for-tests-only',
  };
  return loadConfig(
    {
      [`${P}PUBLIC_HOSTS`]: 'rpa.example.com',
      [`${P}DATABASE_URL_FILE`]: '/run/secrets/db-url',
      [`${P}ADMIN_KEY_FILE`]: ADMIN_KEY_PATH,
      [`${P}ADMIN_KEY_EXPIRES`]: '2999-01-01T00:00:00Z',
      [`${P}METRICS_TOKEN_FILE`]: METRICS_TOKEN_PATH,
      ...(consoleOn
        ? {
          [`${P}OIDC_ISSUER`]: 'https://idp.example.com/realm',
          [`${P}OIDC_CLIENT_ID`]: 'rpa-console',
          [`${P}OIDC_CLIENT_SECRET_FILE`]: '/run/secrets/oidc-client-secret',
          [`${P}CONSOLE_URL`]: 'https://rpa-admin.example.com',
        }
        : {}),
    },
    { readFile: (path) => files[path], role },
  );
}

/** 43 base64url characters that are no one's secret. */
const FILL = 'Wr0ngWr0ngWr0ngWr0ngWr0ngWr0ngWr0ngWr0ngWr0';
/** No credential, then well-formed wrong ones: name and the header lines they add. */
const CREDENTIALS = [
  ['no credential', {}],
  ['a wrong admin key', { authorization: `Bearer rpa_ak_${FILL}` }],
  ['a wrong client key', { authorization: `Bearer rpa_ck_${FILL}@rpa.example.com` }],
  ['a wrong health token', { authorization: `Bearer rpa_ht_${FILL}` }],
  ['a wrong metrics token', { authorization: `Bearer rpa_mt_${FILL}` }],
  ['a session cookie of no session', { cookie: `__Host-rpa_console=rpa_cs_${FILL}` }],
];

const REFUSED = new Set([400, 401, 403, 404, 405, 413, 429]);

/** Why an HTTP answer is not a refusal, or undefined when it is one. */
function notARefusal(r) {
  const type = r.headers.get('content-type') ?? '';
  const cookie = r.headers.get('set-cookie');
  if (cookie !== null && !/^__Host-rpa_console=;/.test(cookie)) return `it sets a cookie: ${cookie.split('=')[0]}`;
  if (r.status === 303) {
    const to = r.headers.get('location') ?? '';
    return to === '/console/login' || to.startsWith('/console/login?') ? undefined : `a redirect to ${to}`;
  }
  if (!REFUSED.has(r.status) && r.status !== 503) return `status ${r.status}`;
  if (type.startsWith('application/json')) {
    if (r.body === '') return undefined; // HEAD
    const body = JSON.parse(r.body);
    const keys = Object.keys(body);
    if (typeof body.error !== 'string' || keys.some((k) => k !== 'error' && k !== 'message')) return `a body with ${keys.join(', ')}`;
    if (r.status === 503 && body.error !== 'not_leader') return `503 ${body.error}`;
    return undefined;
  }
  if (type.startsWith('text/html')) return r.status === 503 ? '503 page' : undefined;
  if (r.body === '' && r.status !== 503) return undefined;
  return `${r.status} with ${type || 'no content type'}`;
}

/** Calls an HTTP route with one credential. */
async function call(base, method, path, headers) {
  const hasBody = !['GET', 'HEAD'].includes(method);
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: 'manual',
    headers: { ...headers, ...(hasBody ? { 'content-type': 'application/json' } : {}) },
    body: hasBody ? '{}' : undefined,
  });
  return { status: res.status, headers: res.headers, body: await res.text() };
}

/** The status of a raw answer and the bytes after its head. */
function rawAnswer(data) {
  const end = data.indexOf('\r\n\r\n');
  const head = end < 0 ? data : data.slice(0, end);
  return { status: Number(/^HTTP\/1\.1 (\d{3}) /.exec(head)?.[1]), head, rest: end < 0 ? '' : data.slice(end + 4) };
}

/** The text frames a server sent (unmasked, as a server sends them), from latin1 bytes. */
function textFrames(bytes) {
  const buf = Buffer.from(bytes, 'latin1');
  const out = [];
  let i = 0;
  while (i + 2 <= buf.length) {
    const op = buf[i] & 0x0f;
    let len = buf[i + 1] & 0x7f;
    let at = i + 2;
    if (len === 126) {
      len = buf.readUInt16BE(at);
      at += 2;
    } else if (len === 127) {
      len = Number(buf.readBigUInt64BE(at));
      at += 8;
    }
    if (at + len > buf.length) break;
    out.push({ op, text: buf.subarray(at, at + len).toString('utf8') });
    i = at + len;
  }
  return out;
}

/** Why an upgrade's answer is not a refusal (or the machine leg's challenge), or undefined. */
function upgradeNotARefusal(path, data) {
  const { status, head, rest } = rawAnswer(data);
  if (status === 101) {
    if (path !== CONTROL_PATHS.machine) return '101 on a path that is not the machine leg';
    const frames = textFrames(rest);
    if (frames.length !== 1 || frames[0].op !== 1) return `the machine leg sent ${frames.length} frames`;
    const m = JSON.parse(frames[0].text);
    const keys = Object.keys(m).sort().join(',');
    return m.type === 'challenge' && keys === 'nonce,protocol,type' ? undefined : `the machine leg sent ${keys}`;
  }
  if (!REFUSED.has(status) && status !== 503) return `status ${status}`;
  if (status === 503 && !rest.includes('"error":"not_leader"')) return '503 that is not not_leader';
  if (/\r\nSet-Cookie:/i.test(head)) return 'it sets a cookie';
  return undefined;
}

for (const role of [ROLES.control, ROLES.queue]) {
  for (const consoleOn of [false, true]) {
    for (const leading of [true, false]) {
      const name = `${role.product}, ${leading ? 'the replica that leads' : 'a replica that does not lead'}, console ${consoleOn ? 'on' : 'off'}`;
      test(`${name}: every route and upgrade of both listeners refuses a caller without a valid credential`, { timeout: 120_000 }, async () => {
        const pool = emptyDatabase();
        const control = createControl({
          config: settings(role, consoleOn), pool, log: memoryLog().log, deliverAudit: false, ...(leading ? {} : { leader: standby(pool) }),
        });
        await control.listen(LOOPBACK);
        const failures = [];
        const skipped = new Set();
        let called = 0;
        try {
          for (const [which, listener] of [['service', control.service], ['admin', control.admin]]) {
            const base = control.address(which);
            const listed = listener.routes();
            assert.ok(listed.some((r) => r.path === '/healthz'), `${which}: the routes are listed`);
            for (const r of listed) {
              const path = r.path ?? `${r.prefix}x`;
              if (r.path !== undefined && SIGN_IN_PATHS.includes(r.path)) {
                skipped.add(r.path);
                continue;
              }
              for (const [credential, headers] of CREDENTIALS) {
                const where = `${which} ${r.method} ${path}${r.upgrade ? ' (upgrade)' : ''}, ${credential}`;
                called++;
                if (r.upgrade) {
                  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
                  const got = await raw(base, upgradeRequest(path, extra), { waitMs: 1000 });
                  const why = upgradeNotARefusal(path, got.data);
                  if (why) failures.push(`${where}: ${why}`);
                } else {
                  const why = notARefusal(await call(base, r.method, path, headers));
                  if (why) failures.push(`${where}: ${why}`);
                }
              }
            }
          }
        } finally {
          await control.close(0);
        }
        assert.deepEqual(failures, [], 'answers that are not refusals');
        assert.ok(called > 50, `${called} calls`);
        // The exceptions are the console's two sign-in routes, by name, and only while the console is on.
        assert.deepEqual([...skipped].sort(), consoleOn ? [...SIGN_IN_PATHS].sort() : []);
      });
    }
  }
}

test('the exceptions of the rule are the console\'s two sign-in routes, by name: the start of a sign-in and its callback', () => {
  assert.deepEqual([...SIGN_IN_PATHS], ['/console/login', '/console/callback']);
});
