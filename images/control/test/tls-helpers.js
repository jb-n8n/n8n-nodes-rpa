// Certificates for the tests of RPA Control's own TLS (RPA_CONTROL_TLS_CERT_FILE and RPA_CONTROL_TLS_KEY_FILE): a
// self-signed P-256 certificate for a host name and 127.0.0.1, made with the openssl command line, and certificates
// issued by a test CA with chosen dates, built with node:crypto; each written into a new temporary folder. Test
// material only: nothing here is a real secret.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A new key and its self-signed certificate naming `host` (DNS) and 127.0.0.1 (IP), valid for two days.
 * @returns {{ dir: string, certFile: string, keyFile: string, cert: string, key: string }}
 */
export function testCertificate(host = 'rpa.example.com') {
  const dir = mkdtempSync(join(tmpdir(), 'rpa-control-tls-'));
  const certFile = join(dir, 'tls_cert.pem');
  const keyFile = join(dir, 'tls_key.pem');
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-sha256', '-days', '2',
      '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host},IP:127.0.0.1`, '-keyout', keyFile, '-out', certFile],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  return { dir, certFile, keyFile, cert: readFileSync(certFile, 'utf8'), key: readFileSync(keyFile, 'utf8') };
}

// ---- Certificates with chosen dates, issued by a CA of their own: built in DER with node:crypto (openssl cannot
// back-date one). P-256 keys, ECDSA with SHA-256. ----

/** One DER element: tag, length (up to 65535 bytes), content. */
function tlv(tag, content) {
  const len = content.length;
  const head = len < 0x80 ? Buffer.from([tag, len]) : len < 0x100 ? Buffer.from([tag, 0x81, len]) : Buffer.from([tag, 0x82, len >> 8, len & 0xff]);
  return Buffer.concat([head, content]);
}
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
function oid(dotted) {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const bytes = [40 * a + b];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}
const utcTime = (d) => tlv(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`, 'ascii'));
const dn = (cn) => seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn, 'utf8')))));
const extension = (id, critical, value) => seq(oid(id), ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), tlv(0x04, value));
const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const pem = (der) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;

function certificate({ subject, issuer, publicKey, signingKey, notBefore, notAfter, extensions }) {
  const serial = randomBytes(8);
  serial[0] = (serial[0] & 0x3f) | 0x40;
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    ECDSA_SHA256,
    dn(issuer),
    seq(utcTime(notBefore), utcTime(notAfter)),
    dn(subject),
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(...extensions)),
  );
  const signature = sign('sha256', tbs, signingKey);
  return pem(seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature]))));
}

const DAY_MS = 86_400_000;

/** A new CA: its certificate (valid from yesterday for a year) and its private key object. */
export function testCa(name = 'RPA test CA') {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const now = Date.now();
  const cert = certificate({
    subject: name, issuer: name, publicKey, signingKey: privateKey,
    notBefore: new Date(now - DAY_MS), notAfter: new Date(now + 365 * DAY_MS),
    extensions: [extension('2.5.29.19', true, seq(Buffer.from([0x01, 0x01, 0xff]))), extension('2.5.29.15', true, Buffer.from([0x03, 0x02, 0x01, 0x06]))],
  });
  return { name, cert, privateKey };
}

/**
 * A server certificate for `host` (DNS) and 127.0.0.1 issued by `ca`, valid from `notBefore` to `notAfter` (default:
 * yesterday to in a year), written with its key into a new temporary folder like testCertificate's.
 */
export function issuedCertificate(ca, host = 'rpa.example.com', { notBefore = new Date(Date.now() - DAY_MS), notAfter = new Date(Date.now() + 365 * DAY_MS) } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const names = Buffer.concat([tlv(0x82, Buffer.from(host, 'ascii')), tlv(0x87, Buffer.from([127, 0, 0, 1]))]);
  const cert = certificate({
    subject: host, issuer: ca.name, publicKey, signingKey: ca.privateKey, notBefore, notAfter,
    extensions: [extension('2.5.29.19', true, seq()), extension('2.5.29.17', false, seq(names))],
  });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const dir = mkdtempSync(join(tmpdir(), 'rpa-control-tls-'));
  const certFile = join(dir, 'tls_cert.pem');
  const keyFile = join(dir, 'tls_key.pem');
  writeFileSync(certFile, cert);
  writeFileSync(keyFile, key, { mode: 0o600 });
  return { dir, certFile, keyFile, cert, key };
}
