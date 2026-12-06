// Settings: RPA_CONTROL_* from the environment, secrets only from files. No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createHash, createPrivateKey } from 'node:crypto';
import { loadConfig, ConfigError, SETTINGS, KUBERNETES_SERVICE_LINK, closeSetting, kubernetesServiceLink, settingsOf, POST_QUANTUM_GROUPS, postQuantumRuntime, serviceTlsOptions } from '../src/config.mjs';
import { newSecret } from '../protocol/messages.mjs';
import { IMAGE_ROLE, ROLES } from '../src/role.mjs';
import { testCertificate } from './tls-helpers.js';

// A made-up password that must never appear in an error, a warning or a printed config.
const PASSWORD = 'wrong-pass-123';
const URL_WITH_PASSWORD = `postgres://rpa_control_app:${PASSWORD}@db.internal:5432/rpa_control`;
const URL_NO_PASSWORD = 'postgres://rpa_control_app@db.internal:5432/rpa_control';

/** A file reader over a fixed map, so the tests write no file. Throws ENOENT for anything else. */
function files(map) {
  return (path) => {
    if (Object.hasOwn(map, path)) return map[path];
    const err = new Error(`ENOENT: no such file or directory, open '${path}'`);
    err.code = 'ENOENT';
    throw err;
  };
}

const base = {
  RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com',
  RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url',
};
const baseFiles = { '/run/secrets/db-url': `${URL_WITH_PASSWORD}\n` };

const load = (env, map = baseFiles) => loadConfig(env, { readFile: files(map) });

/** Asserts that fn throws a ConfigError whose message matches re and holds neither the password nor a file path. */
function refused(fn, re) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ConfigError, `a ConfigError, got ${err}`);
    assert.match(err.message, re);
    assert.ok(!err.message.includes(PASSWORD), 'the message never holds the secret');
    assert.ok(!err.message.includes('/run/secrets'), 'the message never holds a file path');
    return true;
  });
}

test('the minimum: public host names and a database URL from a file; defaults for the rest', () => {
  const c = load(base);
  assert.deepEqual(c.publicHosts, ['rpa.example.com']);
  assert.equal(c.database.connectionString, URL_WITH_PASSWORD, 'read from the file, trailing newline dropped');
  assert.equal(c.database.poolMax, 10);
  assert.equal(c.database.allowNewerSchema, false);
  assert.deepEqual(c.service, { host: undefined, port: 8080, maxConnections: 8192 });
  assert.deepEqual(c.admin, { host: '127.0.0.1', port: 8081 }, 'the admin listener is on loopback unless set otherwise');
  assert.deepEqual(c.trustedProxies, []);
  assert.equal(c.requirePolicy, false);
  assert.deepEqual(c.warnings, []);
  assert.ok(Object.isFrozen(c));
});

test('no public host names: refuses to start', () => {
  refused(() => load({ RPA_CONTROL_DATABASE_URL_FILE: base.RPA_CONTROL_DATABASE_URL_FILE }), /RPA_CONTROL_PUBLIC_HOSTS is required/);
  refused(() => load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: '  ' }), /RPA_CONTROL_PUBLIC_HOSTS is required/);
  refused(() => load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: ' , ,' }), /RPA_CONTROL_PUBLIC_HOSTS is required/);
});

test('public host names: lowercase, :port only when not 443, as the audience line writes them', () => {
  const c = load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: 'RPA.Example.com, rpa-2.example.com:8443 ,rpa.example.com,10.0.0.5' });
  assert.deepEqual(c.publicHosts, ['rpa.example.com', 'rpa-2.example.com:8443', '10.0.0.5'], 'lowercased, trimmed, duplicates dropped');
  // :443 is the port a host name without one stands for: kept as the bare name (the Compose profile writes host:port).
  assert.deepEqual(load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com:443,RPA.example.com' }).publicHosts, ['rpa.example.com']);
  for (const bad of [
    'https://rpa.example.com',
    'rpa.example.com/',
    'rpa example.com',
    'rpa.example.com:0',
    'rpa.example.com:65536',
    'rpa.example.com:08443',
    'rpa.example.com:',
    ':8443',
    '.rpa.example.com',
    'rpa..example.com',
    'rpa.example.com.',
    '-rpa.example.com',
    '[::1]',
    'répa.example.com',
    `${'a'.repeat(64)}.example.com`,
  ]) {
    refused(() => load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: bad }), /RPA_CONTROL_PUBLIC_HOSTS must list/);
  }
  // 253 characters in labels of 63 pass; 254 are refused by the length rule, not by a label.
  const label = 'a'.repeat(63);
  const at253 = `${label}.${label}.${label}.${'b'.repeat(61)}`;
  assert.equal(at253.length, 253);
  assert.deepEqual(load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: at253 }).publicHosts, [at253]);
  refused(() => load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: `${at253}b` }), /RPA_CONTROL_PUBLIC_HOSTS must list/);
});

test('public host names: at most 32', () => {
  const hosts = (n) => Array.from({ length: n }, (_, i) => `rpa-${i}.example.com`).join(',');
  assert.equal(load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: hosts(32) }).publicHosts.length, 32);
  refused(() => load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: hosts(33) }), /RPA_CONTROL_PUBLIC_HOSTS lists more than 32/);
});

test('an inline secret is refused: the database URL with a password in it', () => {
  refused(() => load({ RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: URL_WITH_PASSWORD }), /RPA_CONTROL_DATABASE_URL holds a password.*RPA_CONTROL_DATABASE_URL_FILE|RPA_CONTROL_DATABASE_PASSWORD_FILE/);
  refused(
    () => load({ RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: `${URL_NO_PASSWORD}?sslmode=require&password=${PASSWORD}` }),
    /RPA_CONTROL_DATABASE_URL holds a password/,
  );
});

test('an inline secret is refused: any RPA_CONTROL_ setting named like a secret, known or not', () => {
  for (const name of [
    'RPA_CONTROL_ADMIN_KEY',
    'RPA_CONTROL_DATABASE_PASSWORD',
    'RPA_CONTROL_SIEM_TOKEN',
    'RPA_CONTROL_SIGNING_SECRET',
    'RPA_CONTROL_OWNER_PASSWORD',
    'RPA_CONTROL_DB_PASSWD',
    'RPA_CONTROL_SIEM_CREDENTIAL',
    'RPA_CONTROL_SIEM_CREDENTIALS',
    'rpa_control_admin_key',
  ]) {
    refused(() => load({ ...base, [name]: PASSWORD }), new RegExp(`${name} is a secret.*${name}_FILE`));
  }
});

test('an inline secret is refused: PGPASSWORD, which the database driver would read on its own', () => {
  refused(() => load({ ...base, PGPASSWORD: PASSWORD }), /PGPASSWORD/);
});

test('the database URL without a password, and the password from its own file', () => {
  const c = load(
    { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: URL_NO_PASSWORD, RPA_CONTROL_DATABASE_PASSWORD_FILE: '/run/secrets/db-pw' },
    { '/run/secrets/db-pw': `p@ss:w/rd%${PASSWORD}\r\n` },
  );
  const u = new URL(c.database.connectionString);
  assert.equal(decodeURIComponent(u.password), `p@ss:w/rd%${PASSWORD}`, 'the password goes into the URL, encoded');
  assert.equal(u.username, 'rpa_control_app');
  assert.equal(u.host, 'db.internal:5432');
  // A URL with no password and no password file is allowed (a lab with trust, or a client certificate).
  const open = load({ RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: URL_NO_PASSWORD });
  assert.equal(open.database.connectionString, URL_NO_PASSWORD);
});

test('the database settings: exactly one source, one password, a postgres URL', () => {
  refused(() => load({ RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com' }), /RPA_CONTROL_DATABASE_URL_FILE.*required/);
  refused(() => load({ ...base, RPA_CONTROL_DATABASE_URL: URL_NO_PASSWORD }), /not both/);
  refused(() => load({ ...base, RPA_CONTROL_DATABASE_PASSWORD_FILE: '/run/secrets/db-pw' }, { ...baseFiles, '/run/secrets/db-pw': 'x' }), /two passwords|already holds a password/);
  refused(() => load(base, { '/run/secrets/db-url': `mysql://u:${PASSWORD}@h/d` }), /RPA_CONTROL_DATABASE_URL_FILE must hold a postgres:\/\//);
  refused(() => load(base, { '/run/secrets/db-url': `not a url ${PASSWORD}` }), /RPA_CONTROL_DATABASE_URL_FILE must hold a postgres:\/\//);
  refused(() => load(base, { '/run/secrets/db-url': '\n' }), /RPA_CONTROL_DATABASE_URL_FILE is empty/);
  refused(() => load({ RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: 'http://db/x' }), /RPA_CONTROL_DATABASE_URL must be a postgres:\/\//);
  // A port in the query that is not one would make the driver fail without an answer.
  for (const port of ['abc', '99999', '0', '']) {
    refused(() => load(base, { '/run/secrets/db-url': `${URL_WITH_PASSWORD}?port=${port}` }), /RPA_CONTROL_DATABASE_URL_FILE must hold a postgres:\/\/.*port from 1 to 65535/);
  }
  assert.ok(load(base, { '/run/secrets/db-url': `${URL_WITH_PASSWORD}?port=6432` }));
  const pg = load(base, { '/run/secrets/db-url': URL_WITH_PASSWORD.replace('postgres:', 'postgresql:') });
  assert.match(pg.database.connectionString, /^postgresql:/);
});

test('a secret file that cannot be read names the setting and the error code, never the path', () => {
  refused(() => load(base, {}), /cannot read RPA_CONTROL_DATABASE_URL_FILE \(ENOENT\)/);
  refused(() => load({ ...base, RPA_CONTROL_DATABASE_URL_FILE: 'relative/path' }), /RPA_CONTROL_DATABASE_URL_FILE must be an absolute path/);
});

test('a secret file holds one line of text: a control character or NUL (a UTF-16 file) is refused', () => {
  refused(() => load(base, { '/run/secrets/db-url': `${URL_WITH_PASSWORD}\nsecond line` }), /RPA_CONTROL_DATABASE_URL_FILE must hold one line of UTF-8 text/);
  refused(() => load(base, { '/run/secrets/db-url': Buffer.from(URL_WITH_PASSWORD, 'utf16le').toString('latin1') }), /must hold one line of UTF-8 text/);
  refused(() => load(base, { '/run/secrets/db-url': `${URL_WITH_PASSWORD}\u0007` }), /must hold one line of UTF-8 text/);
});

/** A new folder with real files, for the tests of the file checks (the other tests read no file). */
const tempDir = () => mkdtempSync(join(tmpdir(), 'rpa-control-config-'));

test('a secret file is read from disk only when it is a regular file of at most 8 KiB', () => {
  const dir = tempDir();
  const ok = join(dir, 'db-url');
  writeFileSync(ok, `${URL_WITH_PASSWORD}\n`);
  assert.equal(loadConfig({ ...base, RPA_CONTROL_DATABASE_URL_FILE: ok }).database.connectionString, URL_WITH_PASSWORD);
  const at = join(dir, 'at-limit');
  writeFileSync(at, URL_WITH_PASSWORD.padEnd(8192 - 1, ' ') + '\n');
  assert.equal(loadConfig({ ...base, RPA_CONTROL_DATABASE_URL_FILE: at }).database.connectionString, URL_WITH_PASSWORD, '8192 bytes pass');
  const big = join(dir, 'big');
  writeFileSync(big, 'x'.repeat(8193));
  refused(() => loadConfig({ ...base, RPA_CONTROL_DATABASE_URL_FILE: big }), /RPA_CONTROL_DATABASE_URL_FILE is larger than 8192 bytes/);
  const folder = join(dir, 'folder');
  mkdirSync(folder);
  refused(() => loadConfig({ ...base, RPA_CONTROL_DATABASE_URL_FILE: folder }), /RPA_CONTROL_DATABASE_URL_FILE must name a regular file/);
  if (process.platform !== 'win32') {
    refused(() => loadConfig({ ...base, RPA_CONTROL_DATABASE_URL_FILE: '/dev/zero' }), /RPA_CONTROL_DATABASE_URL_FILE must name a regular file/);
  }
});

// Named pipes are made with mkfifo, which Windows has not; the CI jobs that run these tests are on Linux.
test('a secret file that is a FIFO is refused at once instead of hanging the start', { skip: process.platform === 'win32' && 'no mkfifo on Windows', timeout: 5000 }, () => {
  const fifo = join(tempDir(), 'fifo');
  execFileSync('mkfifo', [fifo]);
  refused(() => loadConfig({ ...base, RPA_CONTROL_DATABASE_URL_FILE: fifo }), /RPA_CONTROL_DATABASE_URL_FILE must name a regular file/);
});

test('the connection string is not shown when the config is printed, logged or serialised', () => {
  const c = load(base);
  for (const text of [JSON.stringify(c), inspect(c, { depth: 10, showHidden: false }), String(c.database), `${JSON.stringify(c.database)}`]) {
    assert.ok(!text.includes(PASSWORD), `no password in ${text}`);
  }
  assert.ok(!inspect(c.database).includes('db.internal'), 'nor the host it names');
});

test('listeners: [host:]port each, on different ports', () => {
  const c = load({ ...base, RPA_CONTROL_SERVICE_LISTEN: '0.0.0.0:9443', RPA_CONTROL_ADMIN_LISTEN: '127.0.0.1:9444' });
  assert.deepEqual(c.service, { host: '0.0.0.0', port: 9443, maxConnections: 8192 });
  assert.deepEqual(c.admin, { host: '127.0.0.1', port: 9444 });
  assert.deepEqual(load({ ...base, RPA_CONTROL_ADMIN_LISTEN: '0.0.0.0:8081' }).admin, { host: '0.0.0.0', port: 8081 }, 'every address only when set');
  const v6 = load({ ...base, RPA_CONTROL_ADMIN_LISTEN: '[::1]:9000' });
  assert.deepEqual(v6.admin, { host: '::1', port: 9000 });
  const portOnly = load({ ...base, RPA_CONTROL_SERVICE_LISTEN: '9001' });
  assert.deepEqual(portOnly.service, { host: undefined, port: 9001, maxConnections: 8192 });
  assert.deepEqual(load({ ...base, RPA_CONTROL_ADMIN_LISTEN: '9002' }).admin, { host: undefined, port: 9002 }, 'a port alone means every address');
  refused(() => load({ ...base, RPA_CONTROL_SERVICE_LISTEN: '9000', RPA_CONTROL_ADMIN_LISTEN: '127.0.0.1:9000' }), /RPA_CONTROL_ADMIN_LISTEN must use another port than RPA_CONTROL_SERVICE_LISTEN/);
  refused(() => load({ ...base, RPA_CONTROL_ADMIN_LISTEN: '8080' }), /another port/);
  for (const bad of ['0', '65536', 'x', 'host:', ':80', '::1:80', 'a b:80', '[abc]:80']) {
    refused(() => load({ ...base, RPA_CONTROL_SERVICE_LISTEN: bad }), /RPA_CONTROL_SERVICE_LISTEN must be/);
  }
});

test('switches take 1 or 0 (unset is 0); anything else is refused', () => {
  const on = load({ ...base, RPA_CONTROL_REQUIRE_POLICY: '1', RPA_CONTROL_ALLOW_NEWER_SCHEMA: '1' });
  assert.equal(on.requirePolicy, true);
  assert.equal(on.database.allowNewerSchema, true);
  const off = load({ ...base, RPA_CONTROL_REQUIRE_POLICY: '0', RPA_CONTROL_ALLOW_NEWER_SCHEMA: '' });
  assert.equal(off.requirePolicy, false);
  assert.equal(off.database.allowNewerSchema, false);
  for (const bad of ['true', 'yes', 'on', '2', 'TRUE']) {
    refused(() => load({ ...base, RPA_CONTROL_REQUIRE_POLICY: bad }), /RPA_CONTROL_REQUIRE_POLICY must be 1 or 0/);
  }
});

test('the database pool size: a whole number from 1 to 100', () => {
  assert.equal(load({ ...base, RPA_CONTROL_DATABASE_POOL_MAX: '25' }).database.poolMax, 25);
  assert.equal(load({ ...base, RPA_CONTROL_DATABASE_POOL_MAX: '1' }).database.poolMax, 1);
  assert.equal(load({ ...base, RPA_CONTROL_DATABASE_POOL_MAX: '100' }).database.poolMax, 100);
  for (const bad of ['0', '101', '2.5', '-1', 'ten']) {
    refused(() => load({ ...base, RPA_CONTROL_DATABASE_POOL_MAX: bad }), /RPA_CONTROL_DATABASE_POOL_MAX must be/);
  }
});

test('the service connection cap: a whole number from 64 to 65536', () => {
  assert.equal(load({ ...base, RPA_CONTROL_SERVICE_MAX_CONNECTIONS: '64' }).service.maxConnections, 64);
  assert.equal(load({ ...base, RPA_CONTROL_SERVICE_MAX_CONNECTIONS: '65536' }).service.maxConnections, 65_536);
  for (const bad of ['63', '65537', '0', 'many']) {
    refused(() => load({ ...base, RPA_CONTROL_SERVICE_MAX_CONNECTIONS: bad }), /RPA_CONTROL_SERVICE_MAX_CONNECTIONS must be a whole number from 64 to 65536/);
  }
});

test('trusted proxies: addresses and CIDR ranges, IPv4 /8 or narrower and IPv6 /16 or narrower; empty means the connection address counts', () => {
  // ::/96 (IPv4-compatible, not IPv4-mapped) does not hold the mapped addresses, so it matches no IPv4 client.
  const c = load({ ...base, RPA_CONTROL_TRUSTED_PROXIES: '10.0.0.0/8, 192.168.1.10 ,fd00::/16,::1,2001:db8::/32,64:ff9b::/96,::/96' });
  assert.deepEqual(c.trustedProxies, ['10.0.0.0/8', '192.168.1.10', 'fd00::/16', '::1', '2001:db8::/32', '64:ff9b::/96', '::/96']);
  for (const bad of ['10.0.0.0/33', 'fd00::/129', 'example.com', '10.0.0.256', '10.0.0.0/', '*', '0.0.0.0/0', '::/0']) {
    refused(() => load({ ...base, RPA_CONTROL_TRUSTED_PROXIES: bad }), /RPA_CONTROL_TRUSTED_PROXIES must list/);
  }
});

test('trusted proxies: a range wide enough to let any client choose its address is refused', () => {
  for (const bad of [
    '0.0.0.0/1,128.0.0.0/1', // two halves of the IPv4 space
    '10.0.0.0/7',
    '::/1',
    'fd00::/15',
    '::/16', // holds ::ffff:0:0/96, which matches every IPv4 client
    '::ffff:0:0/96',
    '::ffff:10.0.0.0/104', // an IPv4-mapped range
    '::ffff:10.1.2.3', // an IPv4-mapped address: write 10.1.2.3
    '0:0:0:0:0:ffff:a01:203',
  ]) {
    refused(() => load({ ...base, RPA_CONTROL_TRUSTED_PROXIES: bad }), /RPA_CONTROL_TRUSTED_PROXIES must list/);
  }
});

test('an RPA_CONTROL_ name close to a known one is refused, naming both, never its value', () => {
  for (const [name, known] of [
    ['RPA_CONTROL_REQUIRE_POLICIES', 'RPA_CONTROL_REQUIRE_POLICY'],
    ['RPA_CONTROL_ADMIN_LISTN', 'RPA_CONTROL_ADMIN_LISTEN'],
    ['RPA_CONTROL_REQUIREPOLICY', 'RPA_CONTROL_REQUIRE_POLICY'],
    ['rpa_control_require_policy', 'RPA_CONTROL_REQUIRE_POLICY'],
    ['RPA_CONTROL_TRUSTED_PROXY', 'RPA_CONTROL_TRUSTED_PROXIES'],
    ['RPA_CONTROL_PUBLIC_HOST', 'RPA_CONTROL_PUBLIC_HOSTS'],
    ['RPA_CONTROL_ALLOW_NEWER_SCHEMAS', 'RPA_CONTROL_ALLOW_NEWER_SCHEMA'],
    ['RPA_CONTROL_TLS_POSTQUANTUM', 'RPA_CONTROL_TLS_POST_QUANTUM'],
    ['RPA_CONTROL_TLS_POST_QUANTAM', 'RPA_CONTROL_TLS_POST_QUANTUM'],
  ]) {
    refused(() => load({ ...base, [name]: `1${PASSWORD}` }), new RegExp(`^${name} is not a setting; did you mean ${known}\\?`));
  }
});

test('an RPA_CONTROL_ name far from every known one is reported, never its value, and the start goes on', () => {
  const c = load({ ...base, RPA_CONTROL_QUEUE_SWEEP_SECONDS: `1${PASSWORD}` });
  assert.deepEqual(c.warnings, ['RPA_CONTROL_QUEUE_SWEEP_SECONDS is not a setting of this version and is ignored']);
});

test('no two known settings are close to each other, so a misspelling points at one', () => {
  for (const name of Object.keys(SETTINGS)) {
    const others = Object.keys(SETTINGS).filter((n) => n !== name);
    assert.equal(others.find((o) => closeSetting(o) === name && o !== name), undefined, name);
  }
});

test('Kubernetes service links (a Service named rpa-control) are neither warned about nor refused', () => {
  const c = load({
    ...base,
    RPA_CONTROL_SERVICE_HOST: '10.96.0.10',
    RPA_CONTROL_SERVICE_PORT: '443',
    RPA_CONTROL_SERVICE_PORT_HTTPS: '443',
    RPA_CONTROL_PORT: 'tcp://10.96.0.10:443',
    RPA_CONTROL_PORT_443_TCP: 'tcp://10.96.0.10:443',
    RPA_CONTROL_PORT_443_TCP_PROTO: 'tcp',
    RPA_CONTROL_PORT_443_TCP_PORT: '443',
    RPA_CONTROL_PORT_443_TCP_ADDR: '10.96.0.10',
    RPA_CONTROL_ADMIN_SERVICE_HOST: '10.96.0.11',
    RPA_CONTROL_ADMIN_PORT: 'tcp://10.96.0.11:8081',
  });
  assert.deepEqual(c.warnings, []);
  assert.deepEqual(c.service, { host: undefined, port: 8080, maxConnections: 8192 }, 'not taken for a setting');
});

// ---- The role: RPA Queue reads RPA_QUEUE_ names only, RPA Control RPA_CONTROL_ names only ----

const queueBase = { RPA_QUEUE_PUBLIC_HOSTS: 'rpa-queue.example.com', RPA_QUEUE_DATABASE_URL_FILE: '/run/secrets/db-url' };
const loadQueue = (env, map = baseFiles) => loadConfig(env, { readFile: files(map), role: ROLES.queue });

test('a checkout without a role file is RPA Control; the config says which role it was read for', () => {
  assert.equal(IMAGE_ROLE, ROLES.control, 'the tests run from a checkout, which has no role file');
  assert.equal(load(base).role, ROLES.control);
  assert.equal(loadQueue(queueBase).role, ROLES.queue);
});

test('RPA Queue reads its RPA_QUEUE_ settings, with the defaults of RPA Control', () => {
  const c = loadQueue({ ...queueBase, RPA_QUEUE_SERVICE_LISTEN: '9443', RPA_QUEUE_ADMIN_LISTEN: '0.0.0.0:9444', RPA_QUEUE_DATABASE_POOL_MAX: '20' });
  assert.deepEqual(c.publicHosts, ['rpa-queue.example.com']);
  assert.equal(c.database.connectionString, URL_WITH_PASSWORD);
  assert.equal(c.database.poolMax, 20);
  assert.deepEqual(c.service, { host: undefined, port: 9443, maxConnections: 8192 });
  assert.deepEqual(c.admin, { host: '0.0.0.0', port: 9444 });
  assert.deepEqual(c.warnings, []);
  assert.equal('requirePolicy' in c, false, 'RPA Queue has no machine side, so none of its settings');
  assert.equal('approveNewMachines' in c, false);
  assert.ok(Object.isFrozen(c));
});

test('RPA Queue without RPA_QUEUE_PUBLIC_HOSTS refuses to start, naming it and what the first host is for', () => {
  refused(() => loadQueue({ RPA_QUEUE_DATABASE_URL_FILE: '/run/secrets/db-url' }), /^RPA_QUEUE_PUBLIC_HOSTS is required: the host names n8n dials .*A client key is bound to the first/);
});

test('RPA Queue refuses every RPA_CONTROL_ name in one sentence that names the setting to use, never its value', () => {
  for (const [name, instead] of [
    ['RPA_CONTROL_PUBLIC_HOSTS', 'RPA_QUEUE_PUBLIC_HOSTS'],
    ['RPA_CONTROL_DATABASE_URL_FILE', 'RPA_QUEUE_DATABASE_URL_FILE'],
    ['RPA_CONTROL_ADMIN_KEY_FILE', 'RPA_QUEUE_ADMIN_KEY_FILE'],
    ['RPA_CONTROL_AUDIT_HMAC_KEY', 'RPA_QUEUE_AUDIT_HMAC_KEY_FILE'],
    ['rpa_control_service_listen', 'RPA_QUEUE_SERVICE_LISTEN'],
  ]) {
    refused(
      () => loadQueue({ ...queueBase, [name]: `1${PASSWORD}` }),
      new RegExp(`^${name} has the prefix of RPA Control's settings, and this is RPA Queue, which reads RPA_QUEUE_ names only: set ${instead} instead$`),
    );
  }
  // Set even when empty: a name of the other service is a sign the wrong settings were handed to this one.
  refused(() => loadQueue({ ...queueBase, RPA_CONTROL_ADMIN_LISTEN: '' }), /^RPA_CONTROL_ADMIN_LISTEN has the prefix of RPA Control's settings/);
});

test('RPA Queue does not know the settings of the machine side: RPA_CONTROL_ names are refused, RPA_QUEUE_ names ignored', () => {
  for (const suffix of ['REQUIRE_POLICY', 'APPROVE_NEW_MACHINES', 'MACHINES']) {
    refused(
      () => loadQueue({ ...queueBase, [`RPA_CONTROL_${suffix}`]: '1' }),
      new RegExp(`^RPA_CONTROL_${suffix} has the prefix of RPA Control's settings, and this is RPA Queue, which reads RPA_QUEUE_ names only: RPA Queue has no such setting, so remove it$`),
    );
  }
  assert.deepEqual(loadQueue({ ...queueBase, RPA_QUEUE_REQUIRE_POLICY: '1', RPA_QUEUE_APPROVE_NEW_MACHINES: '1' }).warnings, [
    'RPA_QUEUE_APPROVE_NEW_MACHINES is not a setting of this version and is ignored',
    'RPA_QUEUE_REQUIRE_POLICY is not a setting of this version and is ignored',
  ]);
  assert.equal(Object.keys(settingsOf(ROLES.queue)).some((n) => /MACHINES|POLICY/.test(n)), false);
});

test('RPA Control refuses every RPA_QUEUE_ name the same way', () => {
  refused(
    () => load({ ...base, RPA_QUEUE_PUBLIC_HOSTS: 'rpa-queue.example.com' }),
    /^RPA_QUEUE_PUBLIC_HOSTS has the prefix of RPA Queue's settings, and this is RPA Control, which reads RPA_CONTROL_ names only: set RPA_CONTROL_PUBLIC_HOSTS instead$/,
  );
});

test('RPA Control refuses to start with RPA_CONTROL_MACHINES set, whatever its value, so it never runs its machine side when someone asked for it off', () => {
  assert.equal(Object.hasOwn(SETTINGS, 'RPA_CONTROL_MACHINES'), false);
  const sentence = /^RPA_CONTROL_MACHINES is not a setting of this version: RPA Control always runs its machine side, and work queues without machines are the RPA Queue image, so remove the setting or run RPA Queue instead$/;
  for (const value of ['off', 'on', '0', '1', '']) refused(() => load({ ...base, RPA_CONTROL_MACHINES: value }), sentence);
  refused(() => load({ ...base, rpa_control_machines: 'off' }), sentence); // nor in another case
});

test('RPA Queue: a misspelt RPA_QUEUE_ name is refused naming the setting, a far one is reported and the start goes on', () => {
  refused(() => loadQueue({ ...queueBase, RPA_QUEUE_ADMIN_LISTN: '8081' }), /^RPA_QUEUE_ADMIN_LISTN is not a setting; did you mean RPA_QUEUE_ADMIN_LISTEN\?/);
  assert.deepEqual(loadQueue({ ...queueBase, RPA_QUEUE_SWEEP_SECONDS: '5' }).warnings, ['RPA_QUEUE_SWEEP_SECONDS is not a setting of this version and is ignored']);
});

test('Kubernetes service links of either name (Services rpa-queue and rpa-control) are neither refused nor warned about', () => {
  const links = (P) => ({
    [`${P}SERVICE_HOST`]: '10.96.0.10',
    [`${P}SERVICE_PORT`]: '443',
    [`${P}PORT`]: 'tcp://10.96.0.10:443',
    [`${P}PORT_443_TCP_ADDR`]: '10.96.0.10',
    [`${P}ADMIN_SERVICE_HOST`]: '10.96.0.11',
  });
  assert.deepEqual(loadQueue({ ...queueBase, ...links('RPA_QUEUE_'), ...links('RPA_CONTROL_') }).warnings, []);
  assert.deepEqual(load({ ...base, ...links('RPA_QUEUE_'), ...links('RPA_CONTROL_') }).warnings, []);
});

test('no setting of RPA Queue can be mistaken for a Kubernetes service link, and no two are close', () => {
  const settings = settingsOf(ROLES.queue);
  for (const name of Object.keys(settings)) {
    assert.ok(name.startsWith('RPA_QUEUE_'), name);
    assert.ok(!kubernetesServiceLink('RPA_QUEUE_').test(name), `${name} looks like a service link`);
    const others = Object.keys(settings).filter((n) => n !== name);
    assert.equal(others.find((o) => closeSetting(o, settings) === name), undefined, name);
  }
  assert.deepEqual(
    Object.keys(settings).map((n) => n.slice('RPA_QUEUE_'.length)),
    [
      ...Object.keys(SETTINGS).map((n) => n.slice('RPA_CONTROL_'.length)).filter((n) => n !== 'REQUIRE_POLICY' && n !== 'APPROVE_NEW_MACHINES'),
      'CONTROL_URL', 'CONTROL_KEY_FILE', 'CONTROL_CA_FILE',
    ],
    'the same settings as RPA Control, but those of the machine side, and its own three for following the pools\' machines',
  );
});

// ---- RPA Queue follows the machines of the pools its queues feed: RPA_QUEUE_CONTROL_URL, _KEY_FILE, _CA_FILE ----

const CONTROL_KEY = newSecret('clientKey');
const CONTROL_CA = testCertificate('rpa-control.example.com').cert;
const followEnv = { ...queueBase, RPA_QUEUE_CONTROL_URL: 'https://rpa-control.example.com', RPA_QUEUE_CONTROL_KEY_FILE: '/run/secrets/control-key' };
const followFiles = (key = `${CONTROL_KEY}@rpa-control.example.com`, more = {}) => ({ ...baseFiles, '/run/secrets/control-key': `${key}\n`, ...more });

/** As refused, and the message holds no part of the key either. */
function refusedFollow(fn, re) {
  refused(fn, re);
  assert.throws(fn, (err) => !err.message.includes(CONTROL_KEY) && !err.message.includes(CONTROL_KEY.slice('rpa_ck_'.length)));
}

test('RPA Queue without RPA_QUEUE_CONTROL_URL follows no pool: a pool has its limit alone', () => {
  assert.equal(loadQueue(queueBase).poolRead, undefined);
  assert.equal('poolRead' in load(base), false, 'RPA Control has no such settings');
});

test('RPA_QUEUE_CONTROL_URL with the read-only key from a file, and a private CA: the key is never shown', () => {
  const c = loadQueue({ ...followEnv, RPA_QUEUE_CONTROL_CA_FILE: '/run/secrets/control-ca.pem' }, followFiles(undefined, { '/run/secrets/control-ca.pem': CONTROL_CA }));
  assert.equal(c.poolRead.url, 'https://rpa-control.example.com');
  assert.equal(c.poolRead.host, 'rpa-control.example.com');
  assert.equal(c.poolRead.key, CONTROL_KEY, 'the key alone, without its address');
  assert.equal(c.poolRead.ca, CONTROL_CA.trim());
  assert.ok(Object.isFrozen(c.poolRead));
  assert.deepEqual(c.warnings, []);
  for (const shown of [JSON.stringify(c), inspect(c, { depth: 5 }), String(c.poolRead), inspect(c.poolRead)]) {
    assert.ok(!shown.includes(CONTROL_KEY.slice('rpa_ck_'.length)), shown);
  }
  // Without a CA: the public CAs. The port 443 is the same as none, on either side.
  const plain = loadQueue({ ...followEnv, RPA_QUEUE_CONTROL_URL: 'https://RPA-Control.example.com:443/' }, followFiles(`${CONTROL_KEY}@rpa-control.example.com:443`));
  assert.equal(plain.poolRead.url, 'https://rpa-control.example.com');
  assert.equal(plain.poolRead.ca, undefined);
  const port = loadQueue({ ...followEnv, RPA_QUEUE_CONTROL_URL: 'https://10.0.0.5:8443' }, followFiles(`${CONTROL_KEY}@10.0.0.5:8443`));
  assert.equal(port.poolRead.url, 'https://10.0.0.5:8443');
});

test('RPA_QUEUE_CONTROL_URL and its key: what is refused, in one sentence that names the setting and never the key', () => {
  refusedFollow(() => loadQueue({ ...queueBase, RPA_QUEUE_CONTROL_KEY_FILE: '/run/secrets/control-key' }, followFiles()), /^RPA_QUEUE_CONTROL_KEY_FILE is set without RPA_QUEUE_CONTROL_URL/);
  refusedFollow(() => loadQueue({ ...queueBase, RPA_QUEUE_CONTROL_CA_FILE: '/run/secrets/control-ca.pem' }, followFiles()), /^RPA_QUEUE_CONTROL_CA_FILE is set without RPA_QUEUE_CONTROL_URL/);
  refusedFollow(() => loadQueue({ ...queueBase, RPA_QUEUE_CONTROL_URL: 'https://rpa-control.example.com' }), /^RPA_QUEUE_CONTROL_KEY_FILE is required with RPA_QUEUE_CONTROL_URL/);
  for (const url of ['http://rpa-control.example.com', 'https://rpa-control.example.com/v1', 'https://rpa-control.example.com?x=1', 'https://user@rpa-control.example.com',
    'https://rpa-control.example.com#x', 'https://[fd00::1]', 'rpa-control.example.com', 'https://rpa control.example.com', 'https://0x7f000001']) {
    refusedFollow(() => loadQueue({ ...followEnv, RPA_QUEUE_CONTROL_URL: url }, followFiles()), /^RPA_QUEUE_CONTROL_URL must be RPA Control's address, https:\/\/host\[:port\]/);
  }
  for (const key of ['not-a-key@rpa-control.example.com', `${CONTROL_KEY.slice(0, -1)}@rpa-control.example.com`, newSecret('adminKey')]) {
    refusedFollow(() => loadQueue(followEnv, followFiles(key)), /^RPA_QUEUE_CONTROL_KEY_FILE must hold a client key of RPA Control/);
  }
  refusedFollow(() => loadQueue(followEnv, followFiles(CONTROL_KEY)), /^RPA_QUEUE_CONTROL_KEY_FILE must hold the key with RPA Control's address after its @/);
  refusedFollow(() => loadQueue(followEnv, followFiles(`${CONTROL_KEY}@rpa control`)), /^RPA_QUEUE_CONTROL_KEY_FILE: the address after the @ is not a host name/);
  for (const bound of ['rpa-queue.example.com', 'rpa-control.example.com:8443', 'rpa-control.example.org']) {
    refusedFollow(() => loadQueue(followEnv, followFiles(`${CONTROL_KEY}@${bound}`)), /^RPA_QUEUE_CONTROL_KEY_FILE holds a key for another address than RPA_QUEUE_CONTROL_URL: the key goes only to the RPA Control it was made for$/);
  }
  refusedFollow(() => loadQueue(followEnv, followFiles(`${CONTROL_KEY}@rpa-control.example.com\nsecond line`)), /^RPA_QUEUE_CONTROL_KEY_FILE must hold one line of UTF-8 text$/);
  refusedFollow(() => loadQueue(followEnv, baseFiles), /^cannot read RPA_QUEUE_CONTROL_KEY_FILE \(ENOENT\)$/);
  refusedFollow(
    () => loadQueue({ ...followEnv, RPA_QUEUE_CONTROL_CA_FILE: '/run/secrets/control-ca.pem' }, followFiles(undefined, { '/run/secrets/control-ca.pem': 'not a certificate' })),
    /^RPA_QUEUE_CONTROL_CA_FILE must hold PEM text/,
  );
  refusedFollow(
    () => loadQueue({ ...followEnv, RPA_QUEUE_CONTROL_CA_FILE: '/run/secrets/control-ca.pem' }, followFiles(undefined, { '/run/secrets/control-ca.pem': '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n' })),
    /^RPA_QUEUE_CONTROL_CA_FILE must hold a PEM CA certificate/,
  );
  // The key in the environment is a secret there, refused before anything else is read.
  refusedFollow(() => loadQueue({ ...followEnv, RPA_QUEUE_CONTROL_KEY: CONTROL_KEY }, followFiles()), /^RPA_QUEUE_CONTROL_KEY is a secret in the environment, and secrets are read from files only: put the value in a file and set RPA_QUEUE_CONTROL_KEY_FILE to its path$/);
  // A misspelt name is refused naming the setting.
  refusedFollow(() => loadQueue({ ...followEnv, RPA_QUEUE_CONTROL_URLS: 'https://rpa-control.example.com' }, followFiles()), /^RPA_QUEUE_CONTROL_URLS is not a setting; did you mean RPA_QUEUE_CONTROL_URL\?/);
});

test('RPA Control refuses the three settings of RPA Queue, as every RPA_QUEUE_ name', () => {
  for (const name of ['RPA_QUEUE_CONTROL_URL', 'RPA_QUEUE_CONTROL_KEY_FILE', 'RPA_QUEUE_CONTROL_CA_FILE']) {
    refused(
      () => load({ ...base, [name]: '/run/x' }),
      new RegExp(`^${name} has the prefix of RPA Queue's settings, and this is RPA Control, which reads RPA_CONTROL_ names only: RPA Control has no such setting, so remove it$`),
    );
  }
  assert.equal(Object.keys(SETTINGS).some((n) => n.startsWith('RPA_CONTROL_CONTROL_')), false);
});

test('the README lists RPA Queue\'s own settings, each in a row of its table', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const name of ['RPA_QUEUE_CONTROL_URL', 'RPA_QUEUE_CONTROL_KEY_FILE', 'RPA_QUEUE_CONTROL_CA_FILE']) {
    assert.ok(Object.hasOwn(settingsOf(ROLES.queue), name), name);
    assert.match(readme, new RegExp(`^\\| \`${name}\` \\|`, 'm'), name);
  }
});

test('no setting of ours can be mistaken for a Kubernetes service link', () => {
  for (const name of Object.keys(SETTINGS)) {
    assert.ok(name.startsWith('RPA_CONTROL_'), name);
    assert.ok(!KUBERNETES_SERVICE_LINK.test(name), `${name} looks like a service link`);
  }
});

// ---- The service listener's own TLS: RPA_CONTROL_TLS_CERT_FILE and RPA_CONTROL_TLS_KEY_FILE ----

const SERVER = testCertificate('rpa.example.com');
const STRANGER = testCertificate('rpa.example.com');
const CERT_PATH = '/run/secrets/rpa-control/tls_cert.pem';
const KEY_PATH = '/run/secrets/rpa-control/tls_key.pem';
const tlsEnv = { ...base, RPA_CONTROL_TLS_CERT_FILE: CERT_PATH, RPA_CONTROL_TLS_KEY_FILE: KEY_PATH };
const tlsFiles = (cert = SERVER.cert, key = SERVER.key) => ({ ...baseFiles, [CERT_PATH]: cert, [KEY_PATH]: key });
/** A line of the private key's base64, which no message, log line or printed config may hold; and one of the certificate's. */
const KEY_LINE = SERVER.key.split('\n')[1];
const CERT_LINE = SERVER.cert.split('\n')[1];

/** As refused, and the message holds no part of the key or the certificate either. */
function refusedTls(fn, re) {
  refused(fn, re);
  assert.throws(fn, (err) => !err.message.includes(KEY_LINE) && !err.message.includes(CERT_LINE));
}

test('TLS: without the two settings the service listener serves plain HTTP (for a TLS proxy in front)', () => {
  assert.equal(load(base).tls, undefined);
});

test('TLS: the certificate chain and its key come from files; the key is not shown when the config is printed or serialised', () => {
  const c = load(tlsEnv, tlsFiles());
  assert.equal(c.tls.cert, SERVER.cert.trim());
  assert.equal(c.tls.key, SERVER.key.trim());
  assert.ok(Object.isFrozen(c.tls));
  assert.deepEqual(c.warnings, []);
  for (const text of [JSON.stringify(c), inspect(c, { depth: 10 }), String(c.tls), JSON.stringify(c.tls)]) {
    assert.ok(!text.includes(KEY_LINE), `no key in ${text.slice(0, 80)}`);
  }
  // A chain: the server's certificate first, then the issuers'.
  const chain = `${SERVER.cert}${STRANGER.cert}`;
  assert.equal(load(tlsEnv, tlsFiles(chain)).tls.cert, chain.trim());
});

test('TLS: the certificate and the key are set together or not at all', () => {
  const { RPA_CONTROL_TLS_KEY_FILE: _key, ...certOnly } = tlsEnv;
  const { RPA_CONTROL_TLS_CERT_FILE: _cert, ...keyOnly } = tlsEnv;
  refusedTls(() => load(certOnly, tlsFiles()), /^RPA_CONTROL_TLS_KEY_FILE is required with RPA_CONTROL_TLS_CERT_FILE: set both .*, or neither/);
  refusedTls(() => load(keyOnly, tlsFiles()), /^RPA_CONTROL_TLS_CERT_FILE is required with RPA_CONTROL_TLS_KEY_FILE: set both .*, or neither/);
  // The key is a secret: inline it is refused like any other.
  refused(() => load({ ...base, RPA_CONTROL_TLS_KEY: SERVER.key }), /RPA_CONTROL_TLS_KEY is a secret.*RPA_CONTROL_TLS_KEY_FILE/);
});

test('TLS: a file that cannot be read, is empty or holds no PEM text names its setting, never its path or content', () => {
  refusedTls(() => load(tlsEnv, baseFiles), /^cannot read RPA_CONTROL_TLS_CERT_FILE \(ENOENT\)/);
  refusedTls(() => load(tlsEnv, { ...baseFiles, [CERT_PATH]: SERVER.cert }), /^cannot read RPA_CONTROL_TLS_KEY_FILE \(ENOENT\)/);
  refusedTls(() => load({ ...tlsEnv, RPA_CONTROL_TLS_KEY_FILE: 'tls_key.pem' }, tlsFiles()), /^RPA_CONTROL_TLS_KEY_FILE must be an absolute path/);
  refusedTls(() => load(tlsEnv, tlsFiles('\n')), /^RPA_CONTROL_TLS_CERT_FILE is empty/);
  refusedTls(() => load(tlsEnv, tlsFiles(SERVER.cert, 'not a key')), /^RPA_CONTROL_TLS_KEY_FILE must hold PEM text/);
  refusedTls(() => load(tlsEnv, tlsFiles(SERVER.cert, Buffer.from(SERVER.key, 'utf16le').toString('latin1'))), /^RPA_CONTROL_TLS_KEY_FILE must hold PEM text/);
  // Swapped files: each is PEM, of the wrong kind.
  refusedTls(() => load(tlsEnv, tlsFiles(SERVER.key, SERVER.cert)), /^RPA_CONTROL_TLS_CERT_FILE must hold a PEM certificate/);
  refusedTls(() => load(tlsEnv, tlsFiles(SERVER.cert, SERVER.cert)), /^RPA_CONTROL_TLS_KEY_FILE must hold a PEM private key/);
  // A chain may be larger than a secret file, up to 64 KiB; the key is held to the secret files' 8 KiB.
  refusedTls(() => load(tlsEnv, tlsFiles(SERVER.cert.repeat(200))), /^RPA_CONTROL_TLS_CERT_FILE is larger than 65536 bytes/);
  refusedTls(() => load(tlsEnv, tlsFiles(SERVER.cert, SERVER.key.repeat(40))), /^RPA_CONTROL_TLS_KEY_FILE is larger than 8192 bytes/);
});

test('TLS: from disk, a certificate chain over 8 KiB is read, and the key file is held to the secret files\' rules', () => {
  const dir = tempDir();
  const dbUrl = join(dir, 'db-url');
  writeFileSync(dbUrl, URL_WITH_PASSWORD);
  const chain = join(dir, 'chain.pem');
  writeFileSync(chain, SERVER.cert + STRANGER.cert.repeat(20));
  assert.ok(SERVER.cert.length + 20 * STRANGER.cert.length > 8192);
  const onDisk = { ...base, RPA_CONTROL_DATABASE_URL_FILE: dbUrl, RPA_CONTROL_TLS_CERT_FILE: chain, RPA_CONTROL_TLS_KEY_FILE: SERVER.keyFile };
  assert.equal(loadConfig(onDisk).tls.key, SERVER.key.trim());
  refused(() => loadConfig({ ...onDisk, RPA_CONTROL_TLS_KEY_FILE: dir }), /RPA_CONTROL_TLS_KEY_FILE must name a regular file/);
  if (process.platform !== 'win32') {
    refused(() => loadConfig({ ...onDisk, RPA_CONTROL_TLS_CERT_FILE: '/dev/zero' }), /RPA_CONTROL_TLS_CERT_FILE must name a regular file/);
  }
});

test('TLS: a key that does not fit the certificate, or that is encrypted, stops the start with one clear line', () => {
  refusedTls(() => load(tlsEnv, tlsFiles(SERVER.cert, STRANGER.key)), /^RPA_CONTROL_TLS_KEY_FILE does not fit the certificate in RPA_CONTROL_TLS_CERT_FILE/);
  // The chain in the wrong order: the first certificate is not the server's own.
  refusedTls(() => load(tlsEnv, tlsFiles(`${STRANGER.cert}${SERVER.cert}`)), /^RPA_CONTROL_TLS_KEY_FILE does not fit the certificate in RPA_CONTROL_TLS_CERT_FILE/);
  const encrypted = createPrivateKey(SERVER.key).export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: PASSWORD });
  refusedTls(() => load(tlsEnv, tlsFiles(SERVER.cert, encrypted)), /^RPA_CONTROL_TLS_KEY_FILE holds an encrypted key/);
});

test('TLS: a certificate that does not name a public host name is reported at start, and the start goes on', () => {
  const c = load({ ...tlsEnv, RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com,other.example.com:8443' }, tlsFiles());
  assert.deepEqual(c.warnings, [
    'the certificate in RPA_CONTROL_TLS_CERT_FILE does not name other.example.com, a host of RPA_CONTROL_PUBLIC_HOSTS: machines and n8n that dial it refuse the connection',
  ]);
});

// ---- The service listener's key exchange: RPA_CONTROL_TLS_POST_QUANTUM ----

/** load with a stand-in for the runtime's hybrid ML-KEM support. */
const loadOn = (ready, env, map) => loadConfig(env, { readFile: files(map), postQuantumReady: () => ready });

test('post-quantum: prefer is the default and sets no group; require holds the listener to TLS 1.3 and the hybrid ML-KEM groups', () => {
  assert.equal(load(tlsEnv, tlsFiles()).tls.postQuantum, 'prefer');
  assert.equal(load({ ...tlsEnv, RPA_CONTROL_TLS_POST_QUANTUM: 'prefer' }, tlsFiles()).tls.postQuantum, 'prefer');
  const required = load({ ...tlsEnv, RPA_CONTROL_TLS_POST_QUANTUM: 'require' }, tlsFiles());
  assert.equal(required.tls.postQuantum, 'require');
  assert.deepEqual(required.warnings, []);
  assert.ok(!inspect(required).includes(KEY_LINE));
  assert.deepEqual(POST_QUANTUM_GROUPS, ['X25519MLKEM768', 'SecP256r1MLKEM768', 'SecP384r1MLKEM1024']);
  assert.deepEqual(serviceTlsOptions('prefer'), { minVersion: 'TLSv1.2' }, "prefer: Node's own groups");
  assert.deepEqual(serviceTlsOptions(undefined), { minVersion: 'TLSv1.2' });
  assert.deepEqual(serviceTlsOptions('require'), { minVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768:SecP256r1MLKEM768:SecP384r1MLKEM1024' });
});

test('post-quantum: a value other than prefer or require is refused, naming the setting', () => {
  for (const bad of ['Require', 'REQUIRE', 'on', '1', 'yes', 'required', 'prefer,require']) {
    refused(() => load({ ...tlsEnv, RPA_CONTROL_TLS_POST_QUANTUM: bad }, tlsFiles()), /^RPA_CONTROL_TLS_POST_QUANTUM must be prefer or require$/);
  }
});

test('post-quantum: require without the service listener\'s own TLS is refused (the proxy in front decides the key exchange)', () => {
  refused(() => load({ ...base, RPA_CONTROL_TLS_POST_QUANTUM: 'require' }), /^RPA_CONTROL_TLS_POST_QUANTUM=require needs RPA_CONTROL_TLS_CERT_FILE and RPA_CONTROL_TLS_KEY_FILE: /);
  assert.equal(load({ ...base, RPA_CONTROL_TLS_POST_QUANTUM: 'prefer' }).tls, undefined);
});

test('post-quantum: a runtime without the hybrid groups stops require at start, naming the setting and the Node version needed; prefer starts and says nothing is post-quantum', () => {
  refusedTls(
    () => loadOn(false, { ...tlsEnv, RPA_CONTROL_TLS_POST_QUANTUM: 'require' }, tlsFiles()),
    /^RPA_CONTROL_TLS_POST_QUANTUM=require needs Node\.js 22\.20 or later \(24\.5 or later on Node\.js 24\), whose OpenSSL 3\.5 has the hybrid ML-KEM key exchange, and this is Node\.js \S+ with OpenSSL \S+$/,
  );
  const warning = /^this runtime \(Node\.js \S+ with OpenSSL \S+\) has no hybrid ML-KEM key exchange, so no TLS connection of RPA Control is post-quantum: run it on Node\.js 22\.20 or later/;
  for (const [env, map] of [[tlsEnv, tlsFiles()], [base, baseFiles]]) {
    const c = loadOn(false, env, map);
    assert.equal(c.warnings.length, 1);
    assert.match(c.warnings[0], warning);
  }
  assert.deepEqual(loadOn(true, tlsEnv, tlsFiles()).warnings, []);
  assert.deepEqual(loadOn(true, { ...tlsEnv, RPA_CONTROL_TLS_POST_QUANTUM: 'require' }, tlsFiles()).warnings, []);
});

test('post-quantum: the runtime check needs OpenSSL 3.5 or later, and this runtime (CI: Node 22 and 24) has it', (t) => {
  for (const old of ['3.0.15+quic', '3.4.1', '1.1.1w', '', null]) assert.equal(postQuantumRuntime(old), false, String(old));
  t.diagnostic(`Node.js ${process.versions.node}, OpenSSL ${process.versions.openssl}`);
  assert.equal(postQuantumRuntime(), true);
});

// ---- The tokens of /healthz and /metrics

test('the health token file: the role\'s own under /tmp unless set; set, an absolute path to a file', () => {
  assert.equal(load(base).healthTokenFile, '/tmp/rpa-control/health-token');
  assert.equal(loadQueue(queueBase).healthTokenFile, '/tmp/rpa-queue/health-token');
  assert.equal(ROLES.control.healthTokenFile, '/tmp/rpa-control/health-token');
  assert.equal(ROLES.queue.healthTokenFile, '/tmp/rpa-queue/health-token');
  assert.equal(load({ ...base, RPA_CONTROL_HEALTH_TOKEN_FILE: '/run/rpa/health-token' }).healthTokenFile, '/run/rpa/health-token');
  assert.equal(loadQueue({ ...queueBase, RPA_QUEUE_HEALTH_TOKEN_FILE: '/run/rpa/health-token' }).healthTokenFile, '/run/rpa/health-token');
  for (const bad of ['health-token', './health-token', '/tmp/rpa-control/', '/tmp/a\nb']) {
    assert.throws(() => load({ ...base, RPA_CONTROL_HEALTH_TOKEN_FILE: bad }), (err) => err instanceof ConfigError && err.message === 'RPA_CONTROL_HEALTH_TOKEN_FILE must be an absolute path to a file', JSON.stringify(bad));
  }
});

const METRICS_A = `rpa_mt_${'A'.repeat(43)}`;
const METRICS_B = `rpa_mt_${'b-_9'.repeat(16)}`;
const metricsEnv = { ...base, RPA_CONTROL_METRICS_TOKEN_FILE: '/run/secrets/metrics-token' };
const loadMetrics = (text) => load(metricsEnv, { ...baseFiles, '/run/secrets/metrics-token': text });

test('the metrics token: unset is no token (every /metrics call refused); one or two tokens of rpa_mt_ and 43 or more base64url characters; only their hashes are kept', () => {
  assert.equal(load(base).metricsToken, undefined);
  const one = loadMetrics(`${METRICS_A}\n`).metricsToken;
  assert.equal(one.tokens, 1);
  assert.deepEqual([...one.hashes], [secretHashOf(METRICS_A)]);
  const two = loadMetrics(`${METRICS_A}\r\n\n  ${METRICS_B}  \n`).metricsToken;
  assert.equal(two.tokens, 2);
  assert.deepEqual([...two.hashes], [secretHashOf(METRICS_A), secretHashOf(METRICS_B)]);
  // RPA Queue reads its own setting.
  assert.equal(loadConfig({ ...queueBase, RPA_QUEUE_METRICS_TOKEN_FILE: '/m' }, { readFile: files({ ...baseFiles, '/m': METRICS_A }), role: ROLES.queue }).metricsToken.tokens, 1);
  // Never shown: not by JSON, util.inspect or String().
  const c = loadMetrics(METRICS_A);
  for (const shown of [JSON.stringify(c), inspect(c, { depth: 10, showHidden: false }), String(c.metricsToken), inspect(c.metricsToken)]) {
    assert.ok(!shown.includes(METRICS_A) && !shown.includes(secretHashOf(METRICS_A)), shown);
  }
  assert.equal(inspect(c.metricsToken), '{ tokens: 1, hashes: [hidden] }');
  assert.ok(Object.isFrozen(c.metricsToken) && Object.isFrozen(c.metricsToken.hashes));
});

test('the metrics token file: what is refused, in one sentence that names the setting, never a token or the path', () => {
  const rule = /^RPA_CONTROL_METRICS_TOKEN_FILE must hold a metrics token \(rpa_mt_ and at least 43 base64url characters\), or two of them on two lines while the token is changed$/;
  for (const text of [
    `rpa_mt_${'A'.repeat(42)}`, `rpa_ak_${'A'.repeat(43)}`, `rpa_mt_${'A'.repeat(42)}=`, `rpa_mt_${'A'.repeat(42)}+`, `Bearer ${METRICS_A}`, `${METRICS_A} ${METRICS_B}`,
    `${METRICS_A}\n${METRICS_B}\n${METRICS_A}`,
  ]) {
    assert.throws(() => loadMetrics(text), (err) => err instanceof ConfigError && rule.test(err.message) && !err.message.includes(text.slice(7, 20)), JSON.stringify(text));
  }
  refused(() => loadMetrics(`${METRICS_A}\u0000`), /^RPA_CONTROL_METRICS_TOKEN_FILE must hold UTF-8 text, one metrics token per line$/);
  refused(() => loadMetrics('\n  \n'), /RPA_CONTROL_METRICS_TOKEN_FILE/);
  refused(() => load(metricsEnv), /RPA_CONTROL_METRICS_TOKEN_FILE/);
});

/** The SHA-256 of a token in hex, as config.mjs keeps it. */
function secretHashOf(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
