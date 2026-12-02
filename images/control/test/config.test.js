// Settings: RPA_CONTROL_* from the environment, secrets only from files. No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { loadConfig, ConfigError, SETTINGS, KUBERNETES_SERVICE_LINK } from '../src/config.mjs';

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
  assert.deepEqual(c.service, { host: undefined, port: 8080 });
  assert.deepEqual(c.admin, { host: undefined, port: 8081 });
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
  for (const bad of [
    'rpa.example.com:443',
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
    `${'a'.repeat(250)}.com`,
  ]) {
    refused(() => load({ ...base, RPA_CONTROL_PUBLIC_HOSTS: bad }), /RPA_CONTROL_PUBLIC_HOSTS/);
  }
});

test('an inline secret is refused: the database URL with a password in it', () => {
  refused(() => load({ RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: URL_WITH_PASSWORD }), /RPA_CONTROL_DATABASE_URL holds a password.*RPA_CONTROL_DATABASE_URL_FILE|RPA_CONTROL_DATABASE_PASSWORD_FILE/);
  refused(
    () => load({ RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com', RPA_CONTROL_DATABASE_URL: `${URL_NO_PASSWORD}?sslmode=require&password=${PASSWORD}` }),
    /RPA_CONTROL_DATABASE_URL holds a password/,
  );
});

test('an inline secret is refused: any RPA_CONTROL_ setting named like a secret, known or not', () => {
  for (const name of ['RPA_CONTROL_ADMIN_KEY', 'RPA_CONTROL_DATABASE_PASSWORD', 'RPA_CONTROL_SIEM_TOKEN', 'RPA_CONTROL_SIGNING_SECRET', 'RPA_CONTROL_OWNER_PASSWORD']) {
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
  const pg = load(base, { '/run/secrets/db-url': URL_WITH_PASSWORD.replace('postgres:', 'postgresql:') });
  assert.match(pg.database.connectionString, /^postgresql:/);
});

test('a secret file that cannot be read names the setting and the error code, never the path', () => {
  refused(() => load(base, {}), /cannot read RPA_CONTROL_DATABASE_URL_FILE \(ENOENT\)/);
  refused(() => load({ ...base, RPA_CONTROL_DATABASE_URL_FILE: 'relative/path' }), /RPA_CONTROL_DATABASE_URL_FILE must be an absolute path/);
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
  assert.deepEqual(c.service, { host: '0.0.0.0', port: 9443 });
  assert.deepEqual(c.admin, { host: '127.0.0.1', port: 9444 });
  const v6 = load({ ...base, RPA_CONTROL_ADMIN_LISTEN: '[::1]:9000' });
  assert.deepEqual(v6.admin, { host: '::1', port: 9000 });
  const portOnly = load({ ...base, RPA_CONTROL_SERVICE_LISTEN: '9001' });
  assert.deepEqual(portOnly.service, { host: undefined, port: 9001 });
  refused(() => load({ ...base, RPA_CONTROL_SERVICE_LISTEN: '9000', RPA_CONTROL_ADMIN_LISTEN: '127.0.0.1:9000' }), /RPA_CONTROL_ADMIN_LISTEN must use another port than RPA_CONTROL_SERVICE_LISTEN/);
  refused(() => load({ ...base, RPA_CONTROL_ADMIN_LISTEN: '8080' }), /another port/);
  for (const bad of ['0', '65536', 'x', 'host:', ':80', '::1:80', 'a b:80']) {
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
  for (const bad of ['0', '101', '2.5', '-1', 'ten']) {
    refused(() => load({ ...base, RPA_CONTROL_DATABASE_POOL_MAX: bad }), /RPA_CONTROL_DATABASE_POOL_MAX must be/);
  }
});

test('trusted proxies: addresses and CIDR ranges, IPv4 and IPv6; empty means the connection address counts', () => {
  const c = load({ ...base, RPA_CONTROL_TRUSTED_PROXIES: '10.0.0.0/8, 192.168.1.10 ,fd00::/8,::1' });
  assert.deepEqual(c.trustedProxies, ['10.0.0.0/8', '192.168.1.10', 'fd00::/8', '::1']);
  for (const bad of ['10.0.0.0/33', 'fd00::/129', 'example.com', '10.0.0.256', '10.0.0.0/', '*', '0.0.0.0/0', '::/0']) {
    refused(() => load({ ...base, RPA_CONTROL_TRUSTED_PROXIES: bad }), /RPA_CONTROL_TRUSTED_PROXIES/);
  }
});

test('an RPA_CONTROL_ name this version does not know is a warning that names it, never its value', () => {
  const c = load({ ...base, RPA_CONTROL_REQUIRE_POLICIES: `1${PASSWORD}` });
  assert.equal(c.warnings.length, 1);
  assert.match(c.warnings[0], /RPA_CONTROL_REQUIRE_POLICIES is not a setting of this version and is ignored/);
  assert.ok(!c.warnings[0].includes(PASSWORD));
  assert.equal(c.requirePolicy, false);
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
  assert.deepEqual(c.service, { host: undefined, port: 8080 }, 'not taken for a setting');
});

test('no setting of ours can be mistaken for a Kubernetes service link', () => {
  for (const name of Object.keys(SETTINGS)) {
    assert.ok(name.startsWith('RPA_CONTROL_'), name);
    assert.ok(!KUBERNETES_SERVICE_LINK.test(name), `${name} looks like a service link`);
  }
});
