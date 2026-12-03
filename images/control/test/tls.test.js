// RPA Control's own TLS (RPA_CONTROL_TLS_CERT_FILE and RPA_CONTROL_TLS_KEY_FILE): the service listener serves HTTPS
// and WSS itself, the admin listener stays plain HTTP on its own port, and the image's health check works with and
// without it. A stand-in pool; no database. The certificates are made with openssl (tls-helpers.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:https';
import { connect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { createControl } from '../src/server.mjs';
import { fakePool, get, LOOPBACK, memoryLog, TEST_PASSWORD, testConfig, upgradeRequest } from './service-helpers.js';
import { testCertificate } from './tls-helpers.js';

const SERVER = testCertificate('rpa.example.com');
const CERT_PATH = '/run/secrets/rpa-control/tls_cert.pem';
const KEY_PATH = '/run/secrets/rpa-control/tls_key.pem';
const HEALTHCHECK = fileURLToPath(new URL('../healthcheck.mjs', import.meta.url));

/** A config with the service listener's certificate and key (read from a map, as testConfig reads the database URL). */
function tlsConfig() {
  const files = { '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`, [CERT_PATH]: SERVER.cert, [KEY_PATH]: SERVER.key };
  const env = { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url', RPA_CONTROL_TLS_CERT_FILE: CERT_PATH, RPA_CONTROL_TLS_KEY_FILE: KEY_PATH };
  return loadConfig(env, { readFile: (path) => files[path] });
}

async function withControl(fn, config = tlsConfig()) {
  const memory = memoryLog();
  const control = createControl({ config, pool: fakePool(), log: memory.log, health: { cacheMs: 0, timeoutMs: 1000 } });
  await control.listen(LOOPBACK);
  try {
    await fn({ control, ...memory, service: control.address('service'), admin: control.address('admin') });
  } finally {
    await control.close(100);
  }
}

/** GET over HTTPS trusting the test certificate; options are added to the request's (minVersion, maxVersion, ca). */
function httpsGet(base, path, options = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, path, ca: SERVER.cert, agent: false, ...options }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body, protocol: res.socket.getProtocol?.() }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('with a certificate and its key the service listener answers over HTTPS, TLS 1.2 or later; the admin listener stays plain HTTP', async () => {
  await withControl(async ({ service, admin }) => {
    assert.match(service, /^https:\/\/127\.0\.0\.1:\d+$/);
    assert.match(admin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const ok = await httpsGet(service, '/healthz');
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { status: 'ok' });
    assert.equal((await httpsGet(service, '/healthz', { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })).status, 200, 'TLS 1.2');
    await assert.rejects(httpsGet(service, '/healthz', { minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT:@SECLEVEL=0' }), 'TLS 1.1 is refused');
    // There is no plain HTTP on the TLS port, and a client that does not trust the certificate is refused by its own check.
    await assert.rejects(get(service.replace('https:', 'http:'), '/healthz'));
    await assert.rejects(httpsGet(service, '/healthz', { ca: undefined }), /self[- ]signed/);
    assert.equal((await get(admin, '/healthz')).status, 200);
  });
});

test('without the TLS settings the service listener serves plain HTTP, as for a TLS proxy in front', async () => {
  await withControl(async ({ service }) => {
    assert.match(service, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await get(service, '/healthz')).status, 200);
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

/** Runs the image's health check with `env` (and nothing else of this process's environment); resolves to its exit code. */
function healthcheck(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HEALTHCHECK], { env, stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });
}

test('the image\'s health check asks /healthz over HTTPS when the TLS settings are set, trusting the served certificate file only', { timeout: 20_000 }, async () => {
  const tlsEnv = { RPA_CONTROL_TLS_CERT_FILE: SERVER.certFile, RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com' };
  const other = testCertificate('rpa.example.com');
  await withControl(async ({ service }) => {
    const listen = `127.0.0.1:${new URL(service).port}`;
    assert.equal(await healthcheck({ RPA_CONTROL_SERVICE_LISTEN: listen, ...tlsEnv }), 0, 'HTTPS on loopback, the name checked against the public host');
    assert.equal(await healthcheck({ RPA_CONTROL_SERVICE_LISTEN: listen }), 1, 'plain HTTP to a TLS listener fails');
    // The certificate is checked: another certificate file, or a public host it does not name, fails the check.
    assert.equal(await healthcheck({ RPA_CONTROL_SERVICE_LISTEN: listen, ...tlsEnv, RPA_CONTROL_TLS_CERT_FILE: other.certFile }), 1, 'another certificate');
    assert.equal(await healthcheck({ RPA_CONTROL_SERVICE_LISTEN: listen, ...tlsEnv, RPA_CONTROL_PUBLIC_HOSTS: 'other.example.com:8443' }), 1, 'another name');
    assert.equal(await healthcheck({ RPA_CONTROL_SERVICE_LISTEN: listen, ...tlsEnv, RPA_CONTROL_TLS_CERT_FILE: `${SERVER.certFile}.missing` }), 1, 'no file');
  });
  await withControl(async ({ service }) => {
    const listen = `127.0.0.1:${new URL(service).port}`;
    assert.equal(await healthcheck({ RPA_CONTROL_SERVICE_LISTEN: listen }), 0, 'plain HTTP');
    assert.equal(await healthcheck({ RPA_CONTROL_SERVICE_LISTEN: listen, ...tlsEnv }), 1, 'HTTPS to a plain listener fails');
  }, testConfig());
});
