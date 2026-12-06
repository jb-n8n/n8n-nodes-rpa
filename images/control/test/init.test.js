// `entrypoint.sh init` (src/init.mjs) and its certificates (src/certificates.mjs), with no database and no container:
// the certificates read by Node's own X.509 parser and used by its TLS stack (a server with the files init wrote, a
// client that trusts only ca.pem; the server key refused as a CA), and init in a folder of its own: the files and
// their modes, a second run, each refusal, --new-certificate, a certificate near its end, and RPA Control started with
// the files as they are. Nothing secret reaches stdout or stderr. The image test runs init in the image on named
// volumes (image.test.js). node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect, createServer as createTlsServer } from 'node:tls';
import { CERTIFICATE_YEARS, makeCertificates, SERVER_COMMON_NAME } from '../src/certificates.mjs';
import { loadConfig } from '../src/config.mjs';
import { DEFAULT_HOST, INIT_MODES, INIT_ROOT, INIT_USAGE, initFiles, RENEW_DAYS, runInit } from '../src/init.mjs';
import { ROLES } from '../src/role.mjs';
import { createControl } from '../src/server.mjs';
import { fakePool, LOOPBACK, memoryLog } from './service-helpers.js';
import { issuedCertificate } from './tls-helpers.js';

const DAY_MS = 86_400_000;
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** A new root with the three empty folders, as the image's named volumes start. */
function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), 'rpa-control-init-'));
  for (const folder of ['tls', 'database', 'ca']) mkdirSync(join(root, folder));
  return root;
}

/**
 * Runs init in `root` and returns its exit code, its stderr lines and whatever reached stdout (runInit is synchronous,
 * so nothing else writes to stdout meanwhile).
 */
function init(root, args = [], { now, role } = {}) {
  const lines = [];
  const written = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  let code;
  try {
    code = runInit(args, { root, err: (line) => lines.push(line), ...(now === undefined ? {} : { now }), ...(role === undefined ? {} : { role }) });
  } finally {
    process.stdout.write = write;
  }
  return { code, lines, stderr: lines.join('\n'), stdout: written.join('') };
}

/** Every entry of the three folders: name, mode and content ('folder' for a folder). */
function snapshot(root) {
  const out = {};
  for (const folder of ['tls', 'database', 'ca']) {
    for (const name of readdirSync(join(root, folder)).sort()) {
      const path = join(root, folder, name);
      const st = statSync(path);
      out[`${folder}/${name}`] = { mode: st.mode & 0o777, ino: st.ino, content: st.isDirectory() ? 'folder' : readFileSync(path, 'utf8') };
    }
  }
  return out;
}

const certificatesOf = (text) => [...text.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)].map((m) => new X509Certificate(m[0]));
const modeOf = (path) => statSync(path).mode & 0o777;

/** A TLS server with these options on 127.0.0.1 for fn(port); every connection is closed with it. */
async function withTlsServer(options, fn) {
  const sockets = new Set();
  // A client that refuses the certificate breaks the connection after the handshake: the server ignores that.
  const server = createTlsServer(options, (socket) => {
    socket.on('error', () => {});
    socket.end();
  });
  server.on('connection', (socket) => {
    socket.on('error', () => {});
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await fn(server.address().port);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

/** A TLS handshake with Node's checks on: { authorized } once it is through, { authorized: false, code } when refused. */
function handshake(port, options) {
  return new Promise((resolve) => {
    const socket = tlsConnect({ host: '127.0.0.1', port, ...options });
    socket.once('secureConnect', () => {
      resolve({ authorized: socket.authorized });
      socket.destroy();
    });
    socket.on('error', (err) => resolve({ authorized: false, code: err.code }));
  });
}

// ---- The certificates

test('makeCertificates: Node reads a CA and the one server certificate it issued, for every name and no other', () => {
  const hosts = ['rpa-control', 'rpa.example.com'];
  const before = Date.now();
  const made = makeCertificates({ hosts });
  assert.deepEqual(Object.keys(made).sort(), ['caCert', 'serverCert', 'serverKey'], 'the CA key is not returned');
  const ca = new X509Certificate(made.caCert);
  const leaf = new X509Certificate(made.serverCert);
  assert.equal(ca.ca, true, 'basicConstraints: the CA is one');
  assert.equal(leaf.ca, false, 'basicConstraints: the server certificate is not');
  assert.equal(ca.checkIssued(ca), true, 'the CA is self-signed');
  assert.equal(ca.verify(ca.publicKey), true);
  assert.equal(leaf.checkIssued(ca), true, 'the CA issued the server certificate (names, key identifiers, keyCertSign)');
  assert.equal(leaf.verify(ca.publicKey), true, 'and signed it');
  assert.equal(ca.checkIssued(leaf), false);
  for (const host of hosts) assert.equal(leaf.checkHost(host), host, host);
  for (const other of ['other.example.com', 'rpa-control.example.com', 'example.com', 'control']) assert.equal(leaf.checkHost(other), undefined, other);
  assert.equal(ca.checkHost('rpa-control'), undefined, 'the CA names no host');
  assert.equal(leaf.subjectAltName, 'DNS:rpa-control, DNS:rpa.example.com');
  assert.deepEqual(leaf.keyUsage, ['1.3.6.1.5.5.7.3.1'], 'extendedKeyUsage: serverAuth only');
  assert.equal(leaf.issuer, ca.subject);
  assert.match(ca.subject, /^CN=RPA Control CA [0-9a-f]{8}$/);
  assert.equal(leaf.subject, `CN=${SERVER_COMMON_NAME}`, 'a common name that is not the CA\'s');
  assert.notEqual(leaf.serialNumber, ca.serialNumber, 'distinct serial numbers');
  const key = createPrivateKey(made.serverKey);
  assert.equal(key.asymmetricKeyType, 'ec');
  assert.equal(key.asymmetricKeyDetails.namedCurve, 'prime256v1', 'P-256');
  assert.equal(ca.publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.equal(leaf.checkPrivateKey(key), true);
  assert.equal(ca.checkPrivateKey(key), false, 'the server key is not the CA key');
  for (const c of [ca, leaf]) {
    const from = c.validFromDate.getTime();
    assert.ok(from <= before - DAY_MS + 2_000 && from >= before - DAY_MS - 2_000, `valid from yesterday: ${c.validFrom}`);
    assert.equal(c.validToDate.getUTCFullYear(), new Date(before).getUTCFullYear() + CERTIFICATE_YEARS, `valid for ${CERTIFICATE_YEARS} years: ${c.validTo}`);
  }
  // Another call: another CA, which did not issue the first server certificate.
  const again = makeCertificates({ hosts });
  const ca2 = new X509Certificate(again.caCert);
  assert.notEqual(ca2.subject, ca.subject);
  assert.notEqual(ca2.serialNumber, ca.serialNumber);
  assert.equal(leaf.verify(ca2.publicKey), false);
  assert.throws(() => makeCertificates({ hosts: [] }), TypeError);
  assert.throws(() => makeCertificates({ hosts: ['Not A Name'] }), TypeError);
});

test('TLS: a server with the files init wrote answers a client that trusts only ca.pem with the right server name; another name, no CA or another CA is refused', async () => {
  const root = freshRoot();
  assert.equal(init(root, ['--host', 'rpa-control', '--host', 'rpa.example.com']).code, 0);
  const f = initFiles(root);
  const ca = readFileSync(f.ca);
  await withTlsServer({ cert: readFileSync(f.cert), key: readFileSync(f.key) }, async (port) => {
    for (const servername of ['rpa-control', 'rpa.example.com']) {
      assert.deepEqual(await handshake(port, { ca, servername }), { authorized: true }, servername);
    }
    assert.deepEqual(await handshake(port, { ca, servername: 'other.example.com' }), { authorized: false, code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    const noCa = await handshake(port, { servername: 'rpa-control' });
    assert.equal(noCa.authorized, false, 'without ca.pem the chain is not trusted');
    assert.equal(typeof noCa.code, 'string');
    const otherCa = await handshake(port, { ca: makeCertificates({ hosts: ['rpa-control'] }).caCert, servername: 'rpa-control' });
    assert.equal(otherCa.authorized, false, 'a CA of another init is not this one');
  });
});

test('TLS: the server key cannot act as a CA: a certificate it signed for another name is refused by a client that trusts ca.pem', async () => {
  const root = freshRoot();
  assert.equal(init(root).code, 0);
  const f = initFiles(root);
  const [leaf] = certificatesOf(readFileSync(f.cert, 'utf8'));
  const forged = issuedCertificate({ name: SERVER_COMMON_NAME, privateKey: createPrivateKey(readFileSync(f.key, 'utf8')) }, 'other.example.com');
  const forgedCert = new X509Certificate(forged.cert);
  assert.equal(forgedCert.verify(leaf.publicKey), true, 'the forged certificate is signed by the server key');
  assert.equal(forgedCert.issuer, leaf.subject, 'and names the server certificate as its issuer');
  assert.equal(forgedCert.checkIssued(leaf), false, 'which may not issue one (CA false, no keyCertSign)');
  // The server sends the forged certificate, the server certificate and the CA: the whole chain up to ca.pem.
  await withTlsServer({ cert: forged.cert + readFileSync(f.cert, 'utf8'), key: forged.key }, async (port) => {
    const r = await handshake(port, { ca: readFileSync(f.ca), servername: 'other.example.com' });
    assert.equal(r.authorized, false);
    assert.equal(typeof r.code, 'string');
  });
});

// ---- init

test('init makes the password, the key, the certificate and ca.pem, each with its mode, whatever the umask; one line each on stderr, nothing on stdout, no secret', () => {
  const root = freshRoot();
  const f = initFiles(root);
  const umask = process.umask(0o077);
  let r;
  try {
    r = init(root);
  } finally {
    process.umask(umask);
  }
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.lines.length, 4, r.stderr);
  assert.equal(r.lines[0], `made ${f.password}`);
  assert.equal(r.lines[1], `made ${f.key}`);
  assert.match(r.lines[2], new RegExp(`^made ${f.cert.replace(/[.\\]/g, '\\$&')}: names rpa-control, valid until \\d{4}-\\d{2}-\\d{2}, then the CA certificate that issued it$`));
  assert.equal(r.lines[3], `made ${f.ca}: the CA certificate for the CA Certificate field of the RPA Control credential in n8n`);
  assert.deepEqual([modeOf(f.cert), modeOf(f.key), modeOf(f.password), modeOf(f.ca)], [INIT_MODES.cert, INIT_MODES.key, INIT_MODES.password, INIT_MODES.ca]);
  assert.deepEqual([INIT_MODES.cert, INIT_MODES.key, INIT_MODES.password, INIT_MODES.ca], [0o444, 0o400, 0o444, 0o444]);
  // No temporary file is left, and the database folder holds the password alone.
  assert.deepEqual(readdirSync(join(root, 'tls')).sort(), ['tls_cert.pem', 'tls_key.pem']);
  assert.deepEqual(readdirSync(join(root, 'database')), ['database_password']);
  assert.deepEqual(readdirSync(join(root, 'ca')), ['ca.pem']);
  const password = readFileSync(f.password, 'utf8');
  assert.match(password, /^[0-9a-f]{64}\n$/, '32 random bytes in hex, one line');
  const chain = certificatesOf(readFileSync(f.cert, 'utf8'));
  assert.equal(chain.length, 2, 'the server certificate, then the CA certificate');
  assert.equal(chain[0].checkHost(DEFAULT_HOST), DEFAULT_HOST);
  assert.equal(chain[1].fingerprint256, new X509Certificate(readFileSync(f.ca)).fingerprint256, 'ca.pem is the second certificate');
  assert.equal(chain[0].checkPrivateKey(createPrivateKey(readFileSync(f.key, 'utf8'))), true);
  const key = readFileSync(f.key, 'utf8');
  assert.ok(!r.stderr.includes(password.trim()), 'the password is not on stderr');
  assert.doesNotMatch(r.stderr, /PRIVATE KEY|-----BEGIN/, 'no file content on stderr');
  assert.ok(!key.split('\n').slice(1, -2).some((line) => r.stderr.includes(line)), 'no line of the key on stderr');
  assert.equal(INIT_ROOT, '/var/lib/rpa-control');
});

test('in RPA Queue init names rpa-queue unless told otherwise, and its folders are under /var/lib/rpa-queue', () => {
  assert.equal(DEFAULT_HOST, 'rpa-control', 'a checkout is RPA Control');
  assert.deepEqual([ROLES.queue.defaultHost, ROLES.queue.dataRoot], ['rpa-queue', '/var/lib/rpa-queue']);
  const root = freshRoot();
  const r = init(root, [], { role: ROLES.queue });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '');
  const f = initFiles(root);
  assert.match(r.stderr, new RegExp(`^made ${f.cert.replace(/[.\\]/g, '\\$&')}: names rpa-queue, valid until `, 'm'));
  const [leaf] = certificatesOf(readFileSync(f.cert, 'utf8'));
  assert.equal(leaf.subjectAltName, 'DNS:rpa-queue');
  assert.equal(leaf.checkHost('rpa-control'), undefined, 'not the name of RPA Control');
  const named = freshRoot();
  assert.equal(init(named, ['--host', 'rpa-queue.example.com'], { role: ROLES.queue }).code, 0);
  assert.equal(certificatesOf(readFileSync(initFiles(named).cert, 'utf8'))[0].subjectAltName, 'DNS:rpa-queue.example.com');
});

test('a second run changes nothing; with only ca.pem missing it copies ca.pem again from tls_cert.pem', () => {
  const root = freshRoot();
  const f = initFiles(root);
  assert.equal(init(root).code, 0);
  const before = snapshot(root);
  const again = init(root);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout, '');
  assert.equal(again.lines[0], `kept ${f.password}`);
  assert.equal(again.lines[1], `kept ${f.key}`);
  assert.match(again.lines[2], /^kept .*tls_cert\.pem: names rpa-control, valid until \d{4}-\d{2}-\d{2}$/);
  assert.equal(again.lines[3], `kept ${f.ca}`);
  assert.equal(again.lines.length, 4);
  assert.deepEqual(snapshot(root), before, 'the same files, not written again (same inodes)');

  unlinkSync(f.ca);
  const copied = init(root);
  assert.equal(copied.code, 0, copied.stderr);
  assert.equal(copied.lines[3], `made ${f.ca}: copied from the CA certificate in ${f.cert}`);
  const after = snapshot(root);
  assert.equal(after['ca/ca.pem'].mode, 0o444);
  assert.equal(new X509Certificate(after['ca/ca.pem'].content).fingerprint256, new X509Certificate(before['ca/ca.pem'].content).fingerprint256);
  for (const name of ['tls/tls_cert.pem', 'tls/tls_key.pem', 'database/database_password']) assert.deepEqual(after[name], before[name], name);
});

/** Runs init expecting a refusal: exit 2, the one sentence, and not a byte changed. */
function refused(root, args, sentence) {
  const before = snapshot(root);
  const r = init(root, args);
  assert.equal(r.code, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.lines, [sentence]);
  assert.deepEqual(snapshot(root), before, 'nothing written');
}

test('a half-made set is refused in one sentence that names the file and what to do, and nothing is written', () => {
  const remake = (f, hosts = '') => `make a new certificate with entrypoint.sh init --new-certificate${hosts}, then give n8n the new ${f.ca}`;
  const other = freshRoot();
  assert.equal(init(other).code, 0);
  const o = initFiles(other);

  // A key without its certificate, and a certificate without its key.
  let root = freshRoot();
  let f = initFiles(root);
  assert.equal(init(root).code, 0);
  unlinkSync(f.cert);
  refused(root, [], `${f.key} is there but ${f.cert} is not: ${remake(f)}`);
  root = freshRoot();
  f = initFiles(root);
  assert.equal(init(root).code, 0);
  unlinkSync(f.key);
  refused(root, [], `${f.cert} is there but ${f.key} is not: ${remake(f)}`);

  // A key that is not the certificate's.
  root = freshRoot();
  f = initFiles(root);
  assert.equal(init(root).code, 0);
  unlinkSync(f.key);
  writeFileSync(f.key, readFileSync(o.key), { mode: 0o400 });
  refused(root, [], `${f.key} is not the private key of the certificate in ${f.cert}: ${remake(f)}`);

  // A file it cannot read (a folder in its place), the key and the password.
  unlinkSync(f.key);
  mkdirSync(f.key);
  refused(root, [], `${f.key} cannot be read (ENOTREG): make it a file RPA Control's user (node) can read, or ${remake(f)}`);
  root = freshRoot();
  f = initFiles(root);
  mkdirSync(f.password);
  refused(root, [], `${f.password} cannot be read (ENOTREG): the database was set up with the password in it, so make it a file RPA Control's user (node) can read rather than replace it`);

  // A password file that is not one line of text.
  root = freshRoot();
  f = initFiles(root);
  writeFileSync(f.password, '', { mode: 0o444 });
  refused(root, [], `${f.password} is not one line of text: put back the password the database was set up with (for a new database that holds nothing yet, remove the file and run init again)`);

  // A certificate that does not name every --host asked for.
  root = freshRoot();
  f = initFiles(root);
  assert.equal(init(root).code, 0);
  refused(root, ['--host', 'rpa.example.com'], `${f.cert} does not name rpa.example.com: ${remake(f, ' --host rpa.example.com')}`);
  refused(root, ['--host', 'rpa-control', '--host', 'rpa.example.com'], `${f.cert} does not name rpa.example.com: ${remake(f, ' --host rpa-control --host rpa.example.com')}`);

  // ca.pem of another CA, and ca.pem that is not a certificate.
  unlinkSync(f.ca);
  writeFileSync(f.ca, readFileSync(o.ca), { mode: 0o444 });
  refused(root, [], `${f.ca} did not issue the certificate in ${f.cert}, so n8n would refuse RPA Control: remove it and run init again to copy it from ${f.cert}`);
  unlinkSync(f.ca);
  writeFileSync(f.ca, 'not a certificate\n', { mode: 0o444 });
  refused(root, [], `${f.ca} holds no PEM certificate: remove it and run init again to copy it from ${f.cert}`);

  // A certificate file with no certificate; one with the server certificate alone and no ca.pem to keep.
  root = freshRoot();
  f = initFiles(root);
  assert.equal(init(root).code, 0);
  const [leafPem] = readFileSync(f.cert, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----\n/g);
  unlinkSync(f.cert);
  writeFileSync(f.cert, 'not a certificate\n', { mode: 0o444 });
  refused(root, [], `${f.cert} holds no PEM certificate: ${remake(f)}`);
  unlinkSync(f.cert);
  writeFileSync(f.cert, leafPem, { mode: 0o444 });
  unlinkSync(f.ca);
  refused(root, [], `${f.ca} is missing, and ${f.cert} holds no CA certificate after the server certificate to copy it from: ${remake(f)}`);

  // ca.pem with neither the certificate nor the key: refused, and the password is not made either.
  root = freshRoot();
  f = initFiles(root);
  writeFileSync(f.ca, readFileSync(o.ca), { mode: 0o444 });
  refused(root, [], `${f.ca} is there but ${f.cert} and ${f.key} are not: ${remake(f)}`);
  assert.deepEqual(readdirSync(join(root, 'database')), []);
});

test('usage: a wrong --host (an IP address, a port, a scheme, not a DNS name), a missing value, an unknown argument, too many names: exit 1 and nothing written', () => {
  const cases = [
    [['--host'], '--host needs a name'],
    [['--force'], '"--force" is not an argument of init'],
    [['rpa-control'], '"rpa-control" is not an argument of init'],
    [Array.from({ length: 33 }, (_, i) => ['--host', `h${i}.example.com`]).flat(), 'init takes at most 32 --host names'],
  ];
  for (const host of ['10.0.0.1', '::1', 'rpa.example.com:8443', 'rpa.example.com:443', 'https://rpa.example.com', 'rpa_control', 'rpa..example.com', '-rpa.example.com', '']) {
    cases.push([['--host', host], `--host takes a DNS name of letters, digits, dots and hyphens (labels of 1 to 63 characters, 253 in all) with no port, scheme or path, and no IP address: ${JSON.stringify(host)} is not one`]);
  }
  for (const [args, message] of cases) {
    const root = freshRoot();
    const r = init(root, args);
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stderr}`);
    assert.deepEqual(r.lines, [message, INIT_USAGE], args.join(' '));
    assert.deepEqual(snapshot(root), {}, 'nothing written');
  }
  // A name in capitals is the same name in lowercase, as RPA_CONTROL_PUBLIC_HOSTS takes it; a repeat counts once.
  const root = freshRoot();
  const r = init(root, ['--host', 'RPA.Example.COM', '--host', 'rpa.example.com']);
  assert.equal(r.code, 0, r.stderr);
  const [leaf] = certificatesOf(readFileSync(initFiles(root).cert, 'utf8'));
  assert.equal(leaf.subjectAltName, 'DNS:rpa.example.com');
});

test('--new-certificate makes a new CA and certificate in place of the old ones, says n8n needs the new ca.pem, and never touches the password', () => {
  const root = freshRoot();
  const f = initFiles(root);
  assert.equal(init(root).code, 0);
  const before = snapshot(root);
  const oldCa = new X509Certificate(before['ca/ca.pem'].content);
  const r = init(root, ['--new-certificate', '--host', 'rpa.example.com']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.lines.slice(0, 1), [`replaced ${f.key}`]);
  assert.match(r.lines[1], /^replaced .*tls_cert\.pem: names rpa\.example\.com, valid until \d{4}-\d{2}-\d{2}, then the CA certificate that issued it$/);
  assert.equal(r.lines[2], `replaced ${f.ca}: the CA certificate for the CA Certificate field of the RPA Control credential in n8n`);
  assert.equal(r.lines[3], `The RPA Control credential in n8n needs the new CA certificate: put the content of ${f.ca} in its CA Certificate field. RPA Control uses the new certificate once it starts again.`);
  assert.equal(r.lines.length, 4, 'no line about the password');
  const after = snapshot(root);
  assert.deepEqual(after['database/database_password'], before['database/database_password'], 'the password: the same file, untouched');
  const ca = new X509Certificate(after['ca/ca.pem'].content);
  const [leaf, issuer] = certificatesOf(after['tls/tls_cert.pem'].content);
  assert.notEqual(ca.fingerprint256, oldCa.fingerprint256, 'a new CA');
  assert.equal(issuer.fingerprint256, ca.fingerprint256);
  assert.equal(leaf.checkIssued(ca) && leaf.verify(ca.publicKey), true);
  assert.equal(leaf.verify(oldCa.publicKey), false, 'the old CA did not issue it');
  assert.equal(leaf.checkHost('rpa.example.com'), 'rpa.example.com');
  assert.equal(leaf.checkHost('rpa-control'), undefined, 'only the names asked for');
  assert.deepEqual([after['tls/tls_cert.pem'].mode, after['tls/tls_key.pem'].mode, after['ca/ca.pem'].mode], [0o444, 0o400, 0o444]);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), 'no temporary file left');
  assert.doesNotMatch(r.stderr, /PRIVATE KEY|-----BEGIN/);
  // The next init with the same names keeps the new set.
  const kept = init(root, ['--host', 'rpa.example.com']);
  assert.equal(kept.code, 0, kept.stderr);
  assert.equal(kept.lines.filter((l) => l.startsWith('kept ')).length, 4);

  // It also mends a half-made set, and with no password file it does not make one.
  const broken = freshRoot();
  const b = initFiles(broken);
  assert.equal(init(broken).code, 0);
  unlinkSync(b.cert);
  unlinkSync(b.password);
  const mended = init(broken, ['--new-certificate']);
  assert.equal(mended.code, 0, mended.stderr);
  assert.deepEqual(mended.lines.slice(0, 1), [`replaced ${b.key}`]);
  assert.match(mended.lines[1], /^made .*tls_cert\.pem: names rpa-control,/);
  assert.deepEqual(readdirSync(join(broken, 'database')), [], 'no password made');
  assert.equal(init(broken).code, 0, 'a plain init then makes the password and keeps the certificate');
});

test(`a certificate that ends within ${RENEW_DAYS} days, or has ended, is reported on stderr with the command that makes a new one; init still exits 0`, () => {
  /** A time `years` years before now, plus `days` days: a certificate made then ends `days` days from now. */
  const ago = (days) => {
    const d = new Date();
    d.setUTCFullYear(d.getUTCFullYear() - CERTIFICATE_YEARS);
    return d.getTime() + days * DAY_MS;
  };
  const root = freshRoot();
  const f = initFiles(root);
  const first = init(root, [], { now: ago(10) });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.lines.length, 4, 'nothing to report when it was made');
  const soon = init(root);
  assert.equal(soon.code, 0, soon.stderr);
  assert.equal(soon.lines.length, 5, soon.stderr);
  const ends = new RegExp(`^The certificate in ${f.cert.replace(/[.\\]/g, '\\$&')} ends on \\d{4}-\\d{2}-\\d{2}, in (9|10|11) days: make a new one with entrypoint\\.sh init --new-certificate, then give n8n the new ${f.ca.replace(/[.\\]/g, '\\$&')} and start RPA Control again\\.$`);
  assert.match(soon.lines[4], ends);

  const old = freshRoot();
  const o = initFiles(old);
  assert.equal(init(old, ['--host', 'rpa.example.com'], { now: ago(-2) }).code, 0);
  const ended = init(old, ['--host', 'rpa.example.com']);
  assert.equal(ended.code, 0, ended.stderr);
  assert.match(ended.lines[4], new RegExp(`^The certificate in ${o.cert.replace(/[.\\]/g, '\\$&')} ended on \\d{4}-\\d{2}-\\d{2}: make a new one with entrypoint\\.sh init --new-certificate --host rpa\\.example\\.com, then give n8n`));

  // A certificate with years left is not reported.
  const fresh = freshRoot();
  assert.equal(init(fresh).code, 0);
  assert.equal(init(fresh).lines.length, 4);
});

test('RPA Control starts with the files as init made them: the settings take them, and /healthz over HTTPS answers a client that trusts only ca.pem', async () => {
  const root = freshRoot();
  const f = initFiles(root);
  assert.equal(init(root).code, 0);
  const config = loadConfig(
    {
      RPA_CONTROL_PUBLIC_HOSTS: 'rpa-control',
      RPA_CONTROL_DATABASE_URL: 'postgres://rpa_control@control-db:5432/rpa_control',
      RPA_CONTROL_DATABASE_PASSWORD_FILE: f.password,
      RPA_CONTROL_TLS_CERT_FILE: f.cert,
      RPA_CONTROL_TLS_KEY_FILE: f.key,
    },
    { postQuantumReady: () => true },
  );
  assert.deepEqual(config.warnings, [], 'no warning: the certificate names the public host');
  assert.ok(config.tls, 'the service listener serves TLS itself');
  assert.equal(decodeURIComponent(new URL(config.database.connectionString).password), readFileSync(f.password, 'utf8').trim());
  const memory = memoryLog();
  const control = createControl({ config, pool: fakePool(), log: memory.log, health: { cacheMs: 0, timeoutMs: 1000 } });
  await control.listen(LOOPBACK);
  try {
    const { port } = new URL(control.address('service'));
    const status = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/healthz', headers: { authorization: `Bearer ${control.healthToken}` }, ca: readFileSync(f.ca), servername: 'rpa-control', agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 200);
  } finally {
    await control.close(100);
  }
});

test('the entrypoint runs init and queue-key, and init reads no setting', () => {
  const entrypoint = read('../entrypoint.sh');
  assert.match(entrypoint, /^ {2}init\)\n(?: {4}#.*\n)* {4}shift\n {4}exec node --disable-sigusr1 "\$APP\/src\/init\.mjs" "\$@"$/m);
  assert.match(entrypoint, /^ {2}queue-key\)\n(?: {4}#.*\n)* {4}shift\n {4}exec node --disable-sigusr1 "\$APP\/src\/queue-key\.mjs" "\$@"$/m);
  assert.match(entrypoint, /usage: entrypoint\.sh \[serve\|migrate\|migrate-and-serve\|control <command>\|init \[--new-certificate\] \[--host <name>\]\.\.\.\|queue-key <queue>/);
  const source = read('../src/init.mjs');
  assert.doesNotMatch(source, /process\.env|loadConfig/, 'init reads no RPA_CONTROL_* setting');
});
