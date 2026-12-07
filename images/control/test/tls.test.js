// RPA Control's own TLS (RPA_CONTROL_TLS_CERT_FILE and RPA_CONTROL_TLS_KEY_FILE): the service listener serves HTTPS
// and WSS itself; the admin listener serves HTTPS with the same certificate unless RPA_CONTROL_ADMIN_LISTEN is
// loopback-only (then it stays plain HTTP), always with the default TLS options; the image's health check and the
// `control` commands reach it over TLS, trusting the certificate file alone and checking the first public host, with
// the health token of its file (and the health check fails at once, with one line, without it). The key exchange
// (RPA_CONTROL_TLS_POST_QUANTUM): the group the listener chose is read from its
// ServerHello on the wire (tls-helpers.js serverHelloRelay), and what the client runtime reports is checked beside it.
// A stand-in pool; no database. The certificates are made with openssl (tls-helpers.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { connect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { runAdminCli } from '../src/admin-cli.mjs';
import { loadConfig } from '../src/config.mjs';
import { createControl, start } from '../src/server.mjs';
import { adminServesTls, isLoopbackHost } from '../src/tls-client.mjs';
import { startPgStub } from './pg-stub.js';
import {
  ADMIN_KEY_PATH, adminKeyEnv, fakePool, get, getHealth, healthLine, LOOPBACK, memoryLog, METRICS_LINE, METRICS_TOKEN_PATH, raw, TEST_ADMIN_KEY,
  TEST_HEALTH_TOKEN_FILE, TEST_METRICS_TOKEN, TEST_PASSWORD, testConfig, upgradeRequest, withToken,
} from './service-helpers.js';
import { issuedCertificate, serverHelloRelay, testCa, testCertificate } from './tls-helpers.js';

const SERVER = testCertificate('rpa.example.com');
/** A certificate with the DNS name only, as `entrypoint.sh init` makes them: a client at 127.0.0.1 must check the name. */
const DNS_ONLY = testCertificate('rpa.example.com', { ip: false });
const CERT_PATH = '/run/secrets/rpa-control/tls_cert.pem';
const KEY_PATH = '/run/secrets/rpa-control/tls_key.pem';
const HEALTHCHECK = fileURLToPath(new URL('../healthcheck.mjs', import.meta.url));
/**
 * Node 24.19 and later name a hybrid group in getEphemeralKeyInfo() ({ type: 'TLSGroup', name }); Node 22 returns {}
 * for one (it reports only a classical group's name).
 */
const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split('.').map(Number);
const NAMES_HYBRID_GROUP = NODE_MAJOR > 24 || (NODE_MAJOR === 24 && NODE_MINOR >= 19);
/** The TLS options of the engine's worker-leg client (packages/engine/src/desktop/control-client.ts), Node's own groups. */
const ENGINE_CLIENT = { minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'], servername: 'rpa.example.com' };

/**
 * A config with the service listener's certificate and key (read from a map, as testConfig reads the database URL; the
 * test admin key and metrics token files too, read only when extra names them).
 */
function tlsConfig(served = SERVER, extra = {}, url = `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`) {
  const files = {
    '/run/secrets/db-url': url, [CERT_PATH]: served.cert, [KEY_PATH]: served.key, [ADMIN_KEY_PATH]: `${TEST_ADMIN_KEY}\n`, [METRICS_TOKEN_PATH]: `${TEST_METRICS_TOKEN}\n`,
  };
  const env = { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url', RPA_CONTROL_TLS_CERT_FILE: CERT_PATH, RPA_CONTROL_TLS_KEY_FILE: KEY_PATH, ...extra };
  return loadConfig(env, { readFile: (path) => files[path] });
}

/** The Authorization header of /healthz with the control's health token. */
const tokenHeaders = (control) => ({ authorization: `Bearer ${control.healthToken}` });

/**
 * The health token setting of the image's health check for a control: its token written to a file of a new folder, as
 * start() writes it (createControl alone writes none).
 */
function tokenEnv(control, token = control.healthToken) {
  const file = join(mkdtempSync(join(tmpdir(), 'rpa-health-')), 'health-token');
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return { RPA_CONTROL_HEALTH_TOKEN_FILE: file };
}

async function withControl(fn, config = tlsConfig(), pool = fakePool()) {
  const memory = memoryLog();
  const control = createControl({ config, pool, log: memory.log, health: { cacheMs: 0, timeoutMs: 1000 } });
  await control.listen(LOOPBACK);
  try {
    await fn({ control, ...memory, service: control.address('service'), admin: control.address('admin') });
  } finally {
    await control.close(100);
  }
}

/**
 * GET over HTTPS trusting the test certificate; options are added to the request's (minVersion, maxVersion, ca,
 * ecdhCurve). keyInfo is what the client's getEphemeralKeyInfo() reported.
 */
function httpsGet(base, path, options = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, path, ca: SERVER.cert, agent: false, ...options }, (res) => {
      let body = '';
      const protocol = res.socket.getProtocol?.();
      const keyInfo = { ...res.socket.getEphemeralKeyInfo?.() };
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body, protocol, keyInfo }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('with a certificate and its key the service listener answers over HTTPS, TLS 1.2 or later; an admin listener on the loopback (the default) stays plain HTTP', async () => {
  await withControl(async ({ control, service, admin }) => {
    assert.match(service, /^https:\/\/127\.0\.0\.1:\d+$/);
    assert.match(admin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const headers = tokenHeaders(control);
    const ok = await httpsGet(service, '/healthz', { headers });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { status: 'ok' });
    assert.equal((await httpsGet(service, '/healthz')).status, 401, 'without the token');
    assert.equal((await httpsGet(service, '/healthz', { headers, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })).status, 200, 'TLS 1.2');
    await assert.rejects(httpsGet(service, '/healthz', { headers, minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT:@SECLEVEL=0' }), 'TLS 1.1 is refused');
    // There is no plain HTTP on the TLS port, and a client that does not trust the certificate is refused by its own check.
    await assert.rejects(get(service.replace('https:', 'http:'), '/healthz'));
    await assert.rejects(httpsGet(service, '/healthz', { headers, ca: undefined }), /self[- ]signed/);
    assert.equal((await getHealth(control, 'admin')).status, 200);
  });
});

/**
 * GETs /healthz on the service listener through a serverHelloRelay; resolves to the answer (or the error), the group
 * the listener chose, as read on the wire, and what the client reported.
 */
async function throughRelay(service, options) {
  const relay = await serverHelloRelay(Number(new URL(service).port));
  try {
    const answer = await httpsGet(`https://127.0.0.1:${relay.port}`, '/healthz', options).then((r) => r, (error) => ({ error }));
    // A client that never connected (its own options refused) leaves the relay without a connection.
    const none = new Promise((resolve) => setTimeout(resolve, 5000, 'no connection').unref());
    return { ...answer, group: await Promise.race([relay.group, none]) };
  } finally {
    await relay.close();
  }
}

test('prefer (the default): a default client, and one with the engine\'s options, negotiate X25519MLKEM768 with the listener; a client without it gets a classical group', async (t) => {
  assert.equal(tlsConfig().tls.postQuantum, 'prefer');
  await withControl(async ({ control, service }) => {
    const headers = tokenHeaders(control);
    for (const [name, options] of [['a default client', {}], ["the engine's client options", ENGINE_CLIENT]]) {
      const r = await throughRelay(service, { ...options, headers });
      assert.equal(r.status, 200, name);
      assert.equal(r.protocol, 'TLSv1.3', name);
      assert.equal(r.group, 'X25519MLKEM768', `${name}: the group the listener chose`);
      t.diagnostic(`${name}: Node.js ${process.versions.node}, OpenSSL ${process.versions.openssl}, getEphemeralKeyInfo() ${JSON.stringify(r.keyInfo)}`);
      if (NAMES_HYBRID_GROUP) assert.deepEqual([r.keyInfo.type, r.keyInfo.name], ['TLSGroup', 'X25519MLKEM768'], name);
      else assert.ok(r.keyInfo.name === undefined || r.keyInfo.name === 'X25519MLKEM768', `${name}: Node 22 names no hybrid group (or, once it does, this one)`);
    }
    const classical = await throughRelay(service, { ecdhCurve: 'X25519', headers });
    assert.equal(classical.status, 200, 'a client limited to X25519');
    assert.equal(classical.group, 'X25519');
    assert.equal(classical.keyInfo.name, 'X25519', 'every runtime names a classical group');
    const tls12 = await throughRelay(service, { maxVersion: 'TLSv1.2', headers });
    assert.equal(tls12.status, 200, 'a TLS 1.2 client');
    assert.equal(tls12.group, 'none', 'TLS 1.2 has no key_share: no hybrid group');
    assert.doesNotMatch(String(tls12.keyInfo.name), /MLKEM/);
  });
});

test('require: the listener accepts TLS 1.3 with a hybrid ML-KEM group only, and refuses a classical group and TLS 1.2 in the handshake', async () => {
  const config = tlsConfig(SERVER, { RPA_CONTROL_TLS_POST_QUANTUM: 'require' });
  assert.equal(config.tls.postQuantum, 'require');
  await withControl(async ({ control, service }) => {
    const headers = tokenHeaders(control);
    for (const [name, options, group] of [
      ['a default client', {}, 'X25519MLKEM768'],
      ["the engine's client options", ENGINE_CLIENT, 'X25519MLKEM768'],
      ['a client limited to SecP256r1MLKEM768', { ecdhCurve: 'SecP256r1MLKEM768' }, 'SecP256r1MLKEM768'],
      ['a client limited to SecP384r1MLKEM1024', { ecdhCurve: 'SecP384r1MLKEM1024' }, 'SecP384r1MLKEM1024'],
    ]) {
      const r = await throughRelay(service, { ...options, headers });
      assert.equal(r.error, undefined, `${name}: ${r.error?.code}`);
      assert.equal(r.status, 200, name);
      assert.equal(r.protocol, 'TLSv1.3', name);
      assert.equal(r.group, group, name);
    }
    for (const [name, options] of [
      ['a client limited to X25519', { ecdhCurve: 'X25519' }],
      ['a client limited to classical groups', { ecdhCurve: 'X25519:P-256:P-384' }],
      ['a TLS 1.2 client', { maxVersion: 'TLSv1.2' }],
    ]) {
      const r = await throughRelay(service, options);
      assert.ok(r.error, `${name} is refused`);
      // Refused by the listener's alert in the handshake, not by the client's own options.
      assert.match(`${r.error.code} ${r.error.message}`, /alert/i, name);
      assert.equal(r.status, undefined, `${name}: no answer`);
      assert.equal(r.group, undefined, `${name}: no ServerHello, the handshake was refused`);
    }
  }, config);
});

test('require: the image\'s health check (a Node client) passes against the listener', { timeout: 15_000 }, async () => {
  await withControl(async ({ control, service, admin }) => {
    const env = { ...tokenEnv(control), RPA_CONTROL_TLS_CERT_FILE: SERVER.certFile, RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_SERVICE_LISTEN: `127.0.0.1:${new URL(service).port}` };
    assert.equal(await healthcheck(env), 0);
    // An admin listener on the loopback: plain HTTP (the chart's form, on every address, is the test of require below).
    assert.equal(await healthcheck({ ...env, RPA_CONTROL_ADMIN_LISTEN: `127.0.0.1:${new URL(admin).port}` }, ['--admin-listener']), 0, 'the admin listener');
  }, tlsConfig(SERVER, { RPA_CONTROL_TLS_POST_QUANTUM: 'require' }));
});

test('without the TLS settings the service listener serves plain HTTP, as for a TLS proxy in front', async () => {
  await withControl(async ({ control, service }) => {
    assert.match(service, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await getHealth(control, 'service')).status, 200);
  }, testConfig());
});

test('a WebSocket upgrade over TLS reaches the machine leg, and the stop closes it with a close frame', { timeout: 10_000 }, async () => {
  const memory = memoryLog();
  const control = createControl({ config: tlsConfig(), pool: fakePool(), log: memory.log, health: { cacheMs: 0 } });
  await control.listen(LOOPBACK);
  const { port } = new URL(control.address('service'));
  const socket = connect({ host: '127.0.0.1', port: Number(port), ca: SERVER.cert, servername: 'rpa.example.com' });
  let data = Buffer.alloc(0);
  const ended = new Promise((resolve) => socket.on('close', resolve));
  socket.on('error', () => {});
  socket.on('data', (d) => (data = Buffer.concat([data, d])));
  await new Promise((resolve, reject) => {
    socket.once('secureConnect', resolve);
    socket.once('error', reject);
  });
  socket.write(upgradeRequest('/v1/machine'));
  // The 101 and the machine leg's first text frame (its challenge).
  for (let i = 0; i < 100 && !(data.includes('\r\n\r\n') && data.length > data.indexOf('\r\n\r\n') + 4); i++) await new Promise((r) => setTimeout(r, 20));
  const head = data.subarray(0, data.indexOf('\r\n\r\n')).toString('latin1');
  assert.match(head, /^HTTP\/1\.1 101 /);
  const afterHead = data.indexOf('\r\n\r\n') + 4;
  assert.equal(data[afterHead], 0x81, 'a text frame from the machine leg');
  // The stop: the leg's own close frame reaches the client through TLS before the connection ends.
  await control.close(100);
  await ended;
  const frames = data.subarray(afterHead);
  assert.ok(frames.includes(0x88), 'a close frame before the end');
});

/**
 * Runs the image's health check with `env` (and nothing else of this process's environment) and `args`; resolves to its
 * exit code, what it wrote on stdout and stderr, and how long it took.
 */
function runHealthcheck(env, args = []) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [HEALTHCHECK, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 }));
  });
}
/** The same, resolving to the exit code alone. */
const healthcheck = async (env, args = []) => (await runHealthcheck(env, args)).code;

test('the image\'s health check asks /healthz over HTTPS when the TLS settings are set, validating against the configured certificate', { timeout: 30_000 }, async () => {
  const ca = testCa('RPA test CA');
  const otherCa = testCa('Another test CA');
  const configured = issuedCertificate(ca);
  // The health token file of the control in use.
  let token;
  const env = (served) => ({ ...token, RPA_CONTROL_TLS_CERT_FILE: configured.certFile, RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_SERVICE_LISTEN: served });
  const at = (service) => `127.0.0.1:${new URL(service).port}`;
  // Served and configured are the same certificate, issued by a CA in no trust store: healthy.
  await withControl(async ({ control, service }) => {
    token = tokenEnv(control);
    assert.equal(await healthcheck(env(at(service))), 0, 'the configured certificate');
    assert.equal(await healthcheck({ ...env(at(service)), RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com:8443,other.example.com' }), 0, 'the first public host, port dropped');
    assert.equal(await healthcheck({ ...env(at(service)), RPA_CONTROL_PUBLIC_HOSTS: 'other.example.com' }), 1, 'a public host the certificate does not name');
    assert.equal(await healthcheck({ ...env(at(service)), RPA_CONTROL_TLS_CERT_FILE: `${configured.certFile}.missing` }), 1, 'a file that cannot be read');
    const { RPA_CONTROL_TLS_CERT_FILE: _file, ...plain } = env(at(service));
    assert.equal(await healthcheck(plain), 1, 'plain HTTP to a TLS listener');
  }, tlsConfig(configured));
  // The listener presents another certificate for the same name, from another CA: the token is not sent to it.
  await withControl(async ({ control, service }) => {
    token = tokenEnv(control);
    assert.equal(await healthcheck(env(at(service))), 1);
  }, tlsConfig(issuedCertificate(otherCa)));
  // The listener presents the configured certificate, but it has expired.
  const expired = issuedCertificate(ca, 'rpa.example.com', { notBefore: new Date(Date.now() - 30 * 86_400_000), notAfter: new Date(Date.now() - 86_400_000) });
  await withControl(async ({ control, service }) => {
    token = tokenEnv(control);
    assert.equal(await healthcheck({ ...env(at(service)), RPA_CONTROL_TLS_CERT_FILE: expired.certFile }), 1);
  }, tlsConfig(expired));
  // Without the TLS settings: plain HTTP, and HTTPS to a plain listener fails.
  await withControl(async ({ control, service }) => {
    token = tokenEnv(control);
    assert.equal(await healthcheck({ ...token, RPA_CONTROL_SERVICE_LISTEN: at(service) }), 0);
    assert.equal(await healthcheck(env(at(service))), 1);
  }, testConfig());
});

test('with --admin-listener the health check asks /healthz on an admin listener on the loopback over plain HTTP, and takes no other argument', { timeout: 30_000 }, async () => {
  const admin = ['--admin-listener'];
  // The TLS settings are there, as in the pod: an admin listener on the loopback does not serve TLS, nor does the check.
  let token;
  const env = (adminListen) => ({ ...token, RPA_CONTROL_TLS_CERT_FILE: SERVER.certFile, RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_ADMIN_LISTEN: adminListen });
  await withControl(async ({ control, service, admin: adminAt }) => {
    token = tokenEnv(control);
    const port = new URL(adminAt).port;
    assert.match(adminAt, /^http:\/\//, 'the admin listener on the loopback is plain HTTP');
    assert.equal(await healthcheck(env(`127.0.0.1:${port}`), admin), 0, '200 from the admin listener');
    // A port alone or a wildcard host is every address: the check then speaks TLS, which this listener does not.
    assert.equal(await healthcheck(env(port), admin), 1, 'a port alone: TLS to a plain listener');
    assert.equal(await healthcheck(env(`0.0.0.0:${port}`), admin), 1, 'a wildcard host: TLS to a plain listener');
    // Pointed at the TLS service listener as a loopback address it fails: plain HTTP to TLS.
    assert.equal(await healthcheck(env(`127.0.0.1:${new URL(service).port}`), admin), 1, 'plain HTTP to the TLS listener');
    // The argument rules: one argument, that one, once.
    assert.equal(await healthcheck(env(`127.0.0.1:${port}`), ['--admin-listeners']), 1, 'an argument it does not know');
    assert.equal(await healthcheck(env(`127.0.0.1:${port}`), [...admin, '--insecure']), 1, 'a second argument');
    assert.equal(await healthcheck(env(`127.0.0.1:${port}`), [...admin, ...admin]), 1, 'the argument twice');
  });
  // 503 while the process stops.
  await withControl(async ({ admin: adminAt, control }) => {
    token = tokenEnv(control);
    control.health.stopping();
    assert.equal(await healthcheck(env(`127.0.0.1:${new URL(adminAt).port}`), admin), 1, 'a 503 from /healthz');
  });
  // Nothing listening on the port.
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port: freePort } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  assert.equal(await healthcheck(env(`127.0.0.1:${freePort}`), admin), 1, 'no listener');
});

/** The TLS options of a client that trusts the DNS_ONLY certificate and checks its name. */
const DNS_ONLY_CLIENT = { ca: DNS_ONLY.cert, servername: 'rpa.example.com' };

/** A promise's answer, or { error } when it rejects. */
const outcome = (promise) => promise.then((r) => r, (error) => ({ error }));

test('the admin listener serves HTTPS with the certificate unless it is loopback-only: on every address, another IP address or a host name it does, on the loopback (127.0.0.0/8, ::1, localhost) it stays plain HTTP', { timeout: 30_000 }, async () => {
  for (const host of ['127.0.0.1', '127.0.0.2', '127.255.255.254', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', 'localhost', 'LocalHost']) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of [undefined, '', '0.0.0.0', '::', '10.0.0.5', '128.0.0.1', 'fd00::5', '::2', 'rpa-control', 'localhost.example.com', 'rpa.example.com']) {
    assert.equal(isLoopbackHost(host), false, String(host));
  }
  assert.equal(adminServesTls(undefined, false), false, 'without a certificate the admin listener is plain HTTP');
  assert.equal(adminServesTls(undefined, true), true);
  assert.equal(adminServesTls('127.0.0.1', true), false);
  for (const [listen, tls] of [
    ['127.0.0.1:9444', false], ['127.0.0.2:9444', false], ['[::1]:9444', false], ['localhost:9444', false],
    ['9444', true], ['0.0.0.0:9444', true], ['[::]:9444', true], ['10.0.0.5:9444', true], ['rpa-control.internal:9444', true],
  ]) {
    // Every control here listens on 127.0.0.1 (LOOPBACK): the setting decides, not the address the test reaches it at.
    await withControl(async ({ control, admin }) => {
      assert.equal(control.admin.tls, tls, listen);
      if (tls) {
        assert.match(admin, /^https:\/\/127\.0\.0\.1:\d+$/, listen);
        assert.equal((await httpsGet(admin, '/healthz', { ...DNS_ONLY_CLIENT, headers: tokenHeaders(control) })).status, 200, listen);
        assert.equal((await httpsGet(admin, '/healthz', DNS_ONLY_CLIENT)).status, 401, `${listen}: without the token`);
      } else {
        assert.match(admin, /^http:\/\/127\.0\.0\.1:\d+$/, listen);
        assert.equal((await getHealth(control, 'admin')).status, 200, listen);
      }
    }, tlsConfig(DNS_ONLY, { RPA_CONTROL_ADMIN_LISTEN: listen }));
  }
  // Without the TLS settings the admin listener on every address is plain HTTP, as the service listener is.
  await withControl(async ({ control, admin }) => {
    assert.equal(control.admin.tls, false);
    assert.match(admin, /^http:\/\//);
    assert.equal((await getHealth(control, 'admin')).status, 200);
  }, testConfig({ RPA_CONTROL_ADMIN_LISTEN: '9444' }));
});

test('a plain HTTP request to the admin listener that serves TLS gets no answer of HTTP: no status of success, no header, no data', { timeout: 30_000 }, async () => {
  await withControl(async ({ control, admin }) => {
    const plain = admin.replace('https:', 'http:');
    for (const [path, line] of [['/metrics', METRICS_LINE], ['/healthz', healthLine(control)], ['/v1/admin/machines', `Authorization: Bearer ${TEST_ADMIN_KEY}\r\n`]]) {
      const r = await raw(plain, `GET ${path} HTTP/1.1\r\nHost: rpa.example.com\r\n${line}\r\n`);
      assert.equal(r.closedBy, 'server', `${path}: the listener ends the connection`);
      assert.doesNotMatch(r.data, /HTTP\/1\.[01] [123]\d\d/, `${path}: no answer that is not a refusal`);
      for (const part of ['rpa_control_', 'Content-Type', '{', 'machines']) assert.ok(!r.data.includes(part), `${path}: no ${part}`);
    }
    await assert.rejects(get(plain, '/healthz', withToken(control.healthToken)), 'fetch over plain HTTP fails');
    // Over TLS the same listener answers.
    assert.equal((await httpsGet(admin, '/metrics', { ...DNS_ONLY_CLIENT, headers: { authorization: `Bearer ${TEST_METRICS_TOKEN}` } })).status, 200);
  }, tlsConfig(DNS_ONLY, { RPA_CONTROL_ADMIN_LISTEN: '9444', RPA_CONTROL_METRICS_TOKEN_FILE: METRICS_TOKEN_PATH, ...adminKeyEnv() }));
});

/** A stand-in pool for the admin API's machine list: no machine, an audit event written, the health check's answer. */
function adminPool() {
  const query = async (q) => {
    const text = typeof q === 'string' ? q : q.text;
    if (text.includes('INSERT INTO audit_outbox')) return { rows: [{ source_seq: '0' }] };
    if (text.includes('FROM machines')) return { rows: [] };
    return { rows: [{ ok: 1 }] };
  };
  return { query, connect: async () => ({ query, release() {} }), end: async () => {} };
}

test('the health command with --admin-listener and a control command reach an admin listener that serves TLS, trusting the certificate file alone and checking the first public host', { timeout: 30_000 }, async () => {
  const other = testCertificate('rpa.example.com', { ip: false });
  await withControl(async ({ control, admin }) => {
    const port = new URL(admin).port;
    const token = tokenEnv(control);
    const env = (adminListen, more = {}) => ({ ...token, RPA_CONTROL_TLS_CERT_FILE: DNS_ONLY.certFile, RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_ADMIN_LISTEN: adminListen, ...more });
    const probe = ['--admin-listener'];
    // The chart's form: a port alone (every address), asked at 127.0.0.1 over HTTPS with the public host as the name.
    assert.equal(await healthcheck(env(port), probe), 0, 'a port alone');
    assert.equal(await healthcheck(env(`0.0.0.0:${port}`), probe), 0, 'a wildcard host');
    assert.equal(await healthcheck(env(port, { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com:8443,other.example.com' }), probe), 0, 'the first public host, port dropped');
    assert.equal(await healthcheck(env(port, { RPA_CONTROL_PUBLIC_HOSTS: 'other.example.com' }), probe), 1, 'a public host the certificate does not name');
    assert.equal(await healthcheck(env(port, { RPA_CONTROL_TLS_CERT_FILE: other.certFile }), probe), 1, 'another certificate for the same name');
    const noHost = await runHealthcheck(env(port, { RPA_CONTROL_PUBLIC_HOSTS: '' }), probe);
    assert.deepEqual([noHost.code, noHost.stderr], [1, 'healthcheck.mjs: RPA_CONTROL_PUBLIC_HOSTS is not set: the certificate is checked against its first host\n'], 'no public host: refused before a request');
    const missing = await runHealthcheck(env(port, { RPA_CONTROL_TLS_CERT_FILE: `${DNS_ONLY.certFile}.missing` }), probe);
    assert.deepEqual([missing.code, missing.stderr], [1, 'healthcheck.mjs: the file RPA_CONTROL_TLS_CERT_FILE names cannot be read (ENOENT)\n']);
    const { RPA_CONTROL_TLS_CERT_FILE: _file, ...plain } = env(port);
    assert.equal(await healthcheck(plain, probe), 1, 'plain HTTP to the TLS listener');
    for (const r of [noHost, missing]) assert.ok(!r.stderr.includes('rpa_ht_') && !r.stderr.includes('BEGIN') && !r.stderr.includes(DNS_ONLY.dir), 'no token, certificate or path');

    // `control machines` in the container: the same address, over HTTPS, the admin key from its file.
    const files = { [CERT_PATH]: DNS_ONLY.cert, [ADMIN_KEY_PATH]: `${TEST_ADMIN_KEY}\n` };
    const cliEnv = { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_ADMIN_LISTEN: port, RPA_CONTROL_TLS_CERT_FILE: CERT_PATH, RPA_CONTROL_TLS_KEY_FILE: KEY_PATH, ...adminKeyEnv() };
    const cli = async (e, read = files) => {
      let out = '';
      let err = '';
      const code = await runAdminCli(['machines'], { env: e, readFile: (p) => read[p], out: (x) => (out += `${x}\n`), err: (x) => (err += `${x}\n`) });
      return { code, out, err };
    };
    const ok = await cli(cliEnv);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /^No machine has enrolled yet\.$/m);
    const wrongName = await cli({ ...cliEnv, RPA_CONTROL_PUBLIC_HOSTS: 'other.example.com' });
    assert.equal(wrongName.code, 2);
    assert.match(wrongName.err, /^RPA Control's admin listener does not answer at https:\/\/127\.0\.0\.1:\d+ over TLS checked against RPA_CONTROL_TLS_CERT_FILE and the first host of RPA_CONTROL_PUBLIC_HOSTS \(ERR_TLS_CERT_ALTNAME_INVALID\)\.$/m);
    const otherCert = await cli(cliEnv, { ...files, [CERT_PATH]: other.cert });
    assert.equal(otherCert.code, 2, 'another certificate for the same name: nothing is sent');
    assert.match(otherCert.err, /does not answer at https:\/\/127\.0\.0\.1:\d+ over TLS/);
    const noName = await cli({ ...cliEnv, RPA_CONTROL_PUBLIC_HOSTS: '' });
    assert.deepEqual([noName.code, noName.err], [2, 'RPA_CONTROL_PUBLIC_HOSTS is required: the admin listener serves TLS, and its certificate is checked against the first host of RPA_CONTROL_PUBLIC_HOSTS\n']);
    for (const r of [ok, wrongName, otherCert, noName]) {
      const shown = r.out + r.err;
      assert.ok(!shown.includes(TEST_ADMIN_KEY) && !shown.includes('BEGIN') && !shown.includes(CERT_PATH), 'no key, certificate or path');
    }
  }, tlsConfig(DNS_ONLY, { RPA_CONTROL_ADMIN_LISTEN: '9444', ...adminKeyEnv() }), adminPool());
});

test('require: TLS_POST_QUANTUM stays the service listener\'s; the admin listener keeps the default options (TLS 1.2, classical groups), and the health check with --admin-listener passes there', { timeout: 15_000 }, async () => {
  await withControl(async ({ control, service, admin }) => {
    assert.match(admin, /^https:/);
    const headers = tokenHeaders(control);
    for (const [name, options] of [['a default client', {}], ['a client limited to X25519', { ecdhCurve: 'X25519' }], ['a TLS 1.2 client', { maxVersion: 'TLSv1.2' }]]) {
      const r = await outcome(httpsGet(admin, '/healthz', { ...DNS_ONLY_CLIENT, ...options, headers }));
      assert.equal(r.error, undefined, `${name}: ${r.error?.code}`);
      assert.equal(r.status, 200, `the admin listener takes ${name}`);
    }
    const refused = await outcome(httpsGet(service, '/healthz', { ...DNS_ONLY_CLIENT, ecdhCurve: 'X25519', headers }));
    assert.match(`${refused.error?.code} ${refused.error?.message}`, /alert/i, 'the service listener refuses a classical group');
    // The health check with --admin-listener under require: the admin listener on every address, over HTTPS.
    const env = { ...tokenEnv(control), RPA_CONTROL_TLS_CERT_FILE: DNS_ONLY.certFile, RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_ADMIN_LISTEN: new URL(admin).port };
    assert.equal(await healthcheck(env, ['--admin-listener']), 0);
  }, tlsConfig(DNS_ONLY, { RPA_CONTROL_TLS_POST_QUANTUM: 'require', RPA_CONTROL_ADMIN_LISTEN: '9444' }));
});

test('start: the start line says whether the admin listener serves TLS', { timeout: 15_000 }, async () => {
  for (const [listen, tls] of [['9444', true], ['127.0.0.1:9444', false]]) {
    const stub = await startPgStub();
    const { log, entries } = memoryLog();
    let control;
    try {
      control = await start(tlsConfig(DNS_ONLY, { RPA_CONTROL_ADMIN_LISTEN: listen, RPA_CONTROL_HEALTH_TOKEN_FILE: TEST_HEALTH_TOKEN_FILE }, stub.url()), { log, listen: LOOPBACK });
      const started = entries().find((e) => e.msg === 'started');
      assert.equal(started.adminTls, tls, listen);
      assert.match(started.admin, tls ? /^https:\/\// : /^http:\/\//, listen);
      assert.ok(!JSON.stringify(entries()).includes('BEGIN'), 'no certificate or key in the log');
    } finally {
      await control?.close(100);
      await stub.close();
    }
  }
});

test('the health check and the TLS client it shares never turn certificate validation off', () => {
  // The option and Node's environment switch (written so that this file does not name them either).
  for (const file of [HEALTHCHECK, fileURLToPath(new URL('../src/tls-client.mjs', import.meta.url))]) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /reject_?[U]nauthorized/i, file);
  }
});

test('the health check without its token: no file yet, a file that holds no health token, or a token of another start: exit 1 at once with one line that names the setting, never the token or a stack trace', { timeout: 30_000 }, async () => {
  await withControl(async ({ control, service }) => {
    const listen = { RPA_CONTROL_SERVICE_LISTEN: `127.0.0.1:${new URL(service).port}` };
    const missing = join(mkdtempSync(join(tmpdir(), 'rpa-health-')), 'health-token');
    const notYet = await runHealthcheck({ ...listen, RPA_CONTROL_HEALTH_TOKEN_FILE: missing });
    assert.equal(notYet.code, 1);
    assert.ok(notYet.ms < 5000, `failed after ${notYet.ms} ms`);
    assert.equal(notYet.stderr, 'healthcheck.mjs: no health token yet (the service writes it at start): the file RPA_CONTROL_HEALTH_TOKEN_FILE names cannot be read (ENOENT)\n');
    assert.equal(notYet.stdout, '');
    const garbage = tokenEnv(control, 'not a token');
    const bad = await runHealthcheck({ ...listen, ...garbage });
    assert.equal(bad.code, 1);
    assert.equal(bad.stderr, 'healthcheck.mjs: the file RPA_CONTROL_HEALTH_TOKEN_FILE names does not hold a health token\n');
    const other = `rpa_ht_${'Mz'.repeat(21)}M`;
    const stale = await runHealthcheck({ ...listen, ...tokenEnv(control, other) });
    assert.equal(stale.code, 1);
    assert.equal(stale.stderr, 'healthcheck.mjs: /healthz refused the health token of the file RPA_CONTROL_HEALTH_TOKEN_FILE names: it is not the running service\'s\n');
    const good = await runHealthcheck({ ...listen, ...tokenEnv(control) });
    assert.deepEqual([good.code, good.stdout, good.stderr], [0, '', '']);
    for (const r of [notYet, bad, stale, good]) {
      assert.ok(!r.stderr.includes(control.healthToken) && !r.stderr.includes(other) && !r.stderr.includes('rpa_ht_'), 'no token');
      assert.ok(!r.stderr.includes(missing) && !/\n\s+at /.test(r.stderr), 'no path, no stack trace');
    }
  }, testConfig());
});

test('the health check reads the default file of the role when the setting is not set', () => {
  const text = readFileSync(HEALTHCHECK, 'utf8');
  assert.match(text, /setting\('HEALTH_TOKEN_FILE'\)/);
  assert.match(text, /IMAGE_ROLE\.healthTokenFile/);
});
