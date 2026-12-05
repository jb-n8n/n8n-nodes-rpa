// RPA Control's private certificate authority and its one server certificate, for `entrypoint.sh init` (init.mjs), so
// that n8n reaches RPA Control over TLS with no certificate work by a person. Hand-written DER with node:crypto, in the
// way of the browser gate's selfsigned.mjs: no dependency and no openssl binary (the image has none). P-256 keys, ECDSA
// with SHA-256 (RFC 5280, RFC 5758).
//
// The CA signs exactly one certificate and is gone: its private key exists only inside makeCertificates, is never
// exported, returned or written, and is dropped when the function returns. Nothing can sign a second certificate
// under that CA, so trusting it (ca.pem) means trusting this one server certificate and nothing else.
//
// The extensions, exactly:
//   CA      basicConstraints critical, CA true, pathLenConstraint 0; keyUsage critical, keyCertSign only;
//           subjectKeyIdentifier
//   server  basicConstraints critical, CA false; keyUsage critical, digitalSignature; extendedKeyUsage serverAuth;
//           subjectAltName with every name (dNSName); authorityKeyIdentifier (the CA's key identifier)
// Both are valid from yesterday for CERTIFICATE_YEARS (as the browser gate's certificate), with distinct random serial
// numbers. The CA's common name carries a random part, so a new CA (init --new-certificate) never has the old one's
// name; the server's common name is another name than the CA's. A key identifier is the leftmost 160 bits of the
// SHA-256 of the subjectPublicKey bits (RFC 7093, method 1).
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { PRODUCT } from './role.mjs';

const DAY_MS = 86_400_000;
/** How long the CA and the server certificate are valid, from yesterday. */
export const CERTIFICATE_YEARS = 10;
/** The CA's common name, before its random part: the product's (role.mjs), such as RPA Queue CA. */
export const CA_COMMON_NAME = `${PRODUCT} CA`;
/** The server certificate's common name, the product's (its host names are in subjectAltName). */
export const SERVER_COMMON_NAME = PRODUCT;

/** One DER element: tag, length (up to 65535 bytes), content. */
function tlv(tag, content) {
  const len = content.length;
  if (len > 0xffff) throw new RangeError('a DER element of more than 65535 bytes');
  const head = len < 0x80 ? Buffer.from([tag, len]) : len < 0x100 ? Buffer.from([tag, 0x81, len]) : Buffer.from([tag, 0x82, len >> 8, len & 0xff]);
  return Buffer.concat([head, content]);
}
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const set = (...parts) => tlv(0x31, Buffer.concat(parts));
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
/** A validity date: UTCTime (two-digit year) up to 2049, GeneralizedTime from 2050 on, as RFC 5280 requires. */
function time(d) {
  const digits = d.toISOString().slice(0, 19).replace(/[-:T]/g, '');
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(`${digits.slice(2)}Z`, 'ascii')) : tlv(0x18, Buffer.from(`${digits}Z`, 'ascii'));
}
/** A distinguished name of one common name, as UTF8String. */
const name = (cn) => seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn, 'utf8')))));
const TRUE = tlv(0x01, Buffer.from([0xff]));
/** An extension: its OID, critical only when true (DER leaves out the default FALSE), its value in an OCTET STRING. */
const extension = (id, critical, value) => seq(oid(id), ...(critical ? [TRUE] : []), tlv(0x04, value));
const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const pem = (der) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;

/** A random serial number of 16 bytes: a positive INTEGER in minimal DER (high bit clear, first byte not zero). */
function serialNumber() {
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x3f) | 0x40;
  return serial;
}

/** The start and end of the content of the DER element at `at`: { tag, start, end }. */
function element(der, at) {
  const tag = der[at];
  let len = der[at + 1];
  let start = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + der[start + i];
    start += n;
  }
  return { tag, start, end: start + len };
}

/** The key identifier of a SubjectPublicKeyInfo in DER: the leftmost 160 bits of the SHA-256 of its key's bits. */
function keyIdentifier(spki) {
  const outer = element(spki, 0);
  const algorithm = element(spki, outer.start);
  const bits = element(spki, algorithm.end);
  if (outer.tag !== 0x30 || algorithm.tag !== 0x30 || bits.tag !== 0x03) throw new Error('not a SubjectPublicKeyInfo');
  // The BIT STRING's content without its first byte (the number of unused bits).
  return createHash('sha256').update(spki.subarray(bits.start + 1, bits.end)).digest().subarray(0, 20);
}

/** A signed certificate in DER. */
function certificate({ serial, issuer, subject, notBefore, notAfter, spki, extensions, signingKey }) {
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // v3
    tlv(0x02, serial),
    ECDSA_SHA256,
    issuer,
    seq(time(notBefore), time(notAfter)),
    subject,
    spki,
    tlv(0xa3, seq(...extensions)),
  );
  // node:crypto signs with ECDSA in DER (Ecdsa-Sig-Value), the form X.509 holds in the BIT STRING.
  const signature = sign('sha256', tbs, signingKey);
  return seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
}

/** A DNS name as the certificate holds it: lowercase letters, digits, dots and hyphens (init.mjs checks the rule). */
const DNS_NAME = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

/**
 * A new CA and one server certificate it signed for `hosts`, valid from the day before `now` for CERTIFICATE_YEARS.
 * Returns { caCert, serverCert, serverKey }: the CA certificate and the server certificate in PEM, and the server's
 * private key in PEM (PKCS#8, unencrypted; a secret: write it to a file only RPA Control reads, never print it). The
 * CA's private key is not returned: once this returns, it is gone.
 * @param {{ hosts: string[], now?: number }} options hosts: DNS names, at least one; now: ms since 1970 (tests)
 */
export function makeCertificates({ hosts, now = Date.now() }) {
  if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every((h) => typeof h === 'string' && DNS_NAME.test(h))) {
    throw new TypeError('hosts must be one or more DNS names in lowercase');
  }
  const ca = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const server = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const caSpki = ca.publicKey.export({ type: 'spki', format: 'der' });
  const serverSpki = server.publicKey.export({ type: 'spki', format: 'der' });
  const caKeyId = keyIdentifier(caSpki);
  const caName = name(`${CA_COMMON_NAME} ${randomBytes(4).toString('hex')}`);
  const notBefore = new Date(now - DAY_MS);
  const notAfter = new Date(now);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + CERTIFICATE_YEARS);
  const caSerial = serialNumber();
  let serverSerial = serialNumber();
  while (serverSerial.equals(caSerial)) serverSerial = serialNumber();

  const caDer = certificate({
    serial: caSerial, issuer: caName, subject: caName, notBefore, notAfter, spki: caSpki, signingKey: ca.privateKey,
    extensions: [
      extension('2.5.29.19', true, seq(TRUE, tlv(0x02, Buffer.from([0])))), // basicConstraints: CA, pathLenConstraint 0
      extension('2.5.29.15', true, tlv(0x03, Buffer.from([0x02, 0x04]))), // keyUsage: keyCertSign (bit 5)
      extension('2.5.29.14', false, tlv(0x04, caKeyId)), // subjectKeyIdentifier
    ],
  });
  const serverDer = certificate({
    serial: serverSerial, issuer: caName, subject: name(SERVER_COMMON_NAME), notBefore, notAfter, spki: serverSpki, signingKey: ca.privateKey,
    extensions: [
      extension('2.5.29.19', true, seq()), // basicConstraints: not a CA
      extension('2.5.29.15', true, tlv(0x03, Buffer.from([0x07, 0x80]))), // keyUsage: digitalSignature (bit 0)
      extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))), // extendedKeyUsage: serverAuth
      extension('2.5.29.17', false, seq(...hosts.map((h) => tlv(0x82, Buffer.from(h, 'ascii'))))), // subjectAltName: dNSName
      extension('2.5.29.35', false, seq(tlv(0x80, caKeyId))), // authorityKeyIdentifier: keyIdentifier
    ],
  });
  return { caCert: pem(caDer), serverCert: pem(serverDer), serverKey: server.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
