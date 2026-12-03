// Certificates for the tests of RPA Control's own TLS (RPA_CONTROL_TLS_CERT_FILE and RPA_CONTROL_TLS_KEY_FILE): a
// self-signed P-256 certificate for a host name and 127.0.0.1, made with the openssl command line into a new temporary
// folder. Test material only: nothing here is a real secret.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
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
