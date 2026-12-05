// `entrypoint.sh init [--new-certificate] [--host <name>]...`: the first-run files of a single-host service (RPA Queue
// or RPA Control), made by a one-shot container (a compose init service) before the service and its database start. It
// talks to no database and no network and reads no setting. The layout is fixed by the image's role (role.mjs: the
// root is /var/lib/rpa-queue or /var/lib/rpa-control, written below as <root>), in three folders so that each
// container mounts only what it needs (the Dockerfile makes them, owned by the image's user `node`, so that an empty
// named volume mounted on one is writable by this non-root process):
//   <root>/tls/       tls_cert.pem (the server certificate, then the CA certificate; 0444) and tls_key.pem (0400), for
//                     the TLS_CERT_FILE and TLS_KEY_FILE settings. Read by the service only (the folder is 0700).
//   <root>/database/  database_password (32 random bytes in hex, one line; 0444 in a folder 0755, so that the
//                     PostgreSQL container's own user reads it too), for the DATABASE_PASSWORD_FILE setting and the
//                     database's POSTGRES_PASSWORD_FILE. The folder holds nothing else.
//   <root>/ca/        ca.pem (0444), the CA certificate: public, for the credential in n8n.
// The certificates are certificates.mjs's: a private CA whose key is never written anywhere, and one server
// certificate for the --host names (default the role's host name, rpa-queue or rpa-control), each a DNS name by the
// rule of the PUBLIC_HOSTS setting (config.mjs publicHost), without a port, and no IP address.
//
// It never replaces a file on its own: the database was set up with that password, and n8n trusts that CA. A second
// run with everything in place changes nothing (it copies ca.pem again from tls_cert.pem when only that one is
// missing). A half-made set (a key without its certificate, a certificate that does not fit its key, a file it cannot
// read, a ca.pem that did not issue the certificate, a certificate that does not name every --host) is refused in one
// sentence that names the file and what to do, before anything is written. --new-certificate makes a new CA and
// certificate in place of the old ones, and neither reads nor writes the password. A certificate that ends within RENEW_DAYS, or has ended,
// is reported with the command that makes a new one, and init still succeeds.
//
// Each file is written whole: a new temporary file in the same folder, created with its final mode (the umask can only
// narrow it, and fchmod sets it exactly before the first byte), then renamed into place. Output: one line per file on
// stderr, never a secret or a file's content; nothing on stdout. Exit codes: 0 done, 1 usage, 2 refused.
import { X509Certificate, createPrivateKey, randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fsyncSync, openSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeCertificates } from './certificates.mjs';
import { MAX_CERTIFICATE_FILE_BYTES, MAX_PUBLIC_HOSTS, MAX_SECRET_FILE_BYTES, publicHost, readSecretFile } from './config.mjs';
import { IMAGE_ROLE, PRODUCT } from './role.mjs';

/** Where the three folders are: the role's (role.mjs). Fixed: no setting moves them. */
export const INIT_ROOT = IMAGE_ROLE.dataRoot;
export const INIT_USAGE = 'usage: entrypoint.sh init [--new-certificate] [--host <name>]...';
/** The name the certificate holds when no --host is given: the service's name on the compose network (the role's). */
export const DEFAULT_HOST = IMAGE_ROLE.defaultHost;
/** A certificate that ends within this many days is reported. */
export const RENEW_DAYS = 30;
/** The files' modes. */
export const INIT_MODES = Object.freeze({ cert: 0o444, key: 0o400, password: 0o444, ca: 0o444 });

const DAY_MS = 86_400_000;
const EXIT = Object.freeze({ ok: 0, usage: 1, refused: 2 });
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/** The four files under a root (INIT_ROOT; tests pass a folder of their own). */
export function initFiles(root = INIT_ROOT) {
  return Object.freeze({
    cert: join(root, 'tls', 'tls_cert.pem'),
    key: join(root, 'tls', 'tls_key.pem'),
    password: join(root, 'database', 'database_password'),
    ca: join(root, 'ca', 'ca.pem'),
  });
}

class UsageError extends Error {}
/** A refusal: its message is the one sentence init prints. */
class Refused extends Error {}

const codeOf = (err) => (typeof err?.code === 'string' ? err.code : 'error');

function parse(argv, role) {
  let renew = false;
  const hosts = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--new-certificate') renew = true;
    else if (a === '--host') {
      if (i + 1 >= argv.length) throw new UsageError('--host needs a name');
      const raw = argv[++i];
      const host = raw.includes(':') ? undefined : publicHost(raw);
      if (host === undefined || isIP(host) !== 0) {
        throw new UsageError(
          `--host takes a DNS name of letters, digits, dots and hyphens (labels of 1 to 63 characters, 253 in all) with no port, scheme or path, and no IP address: ${JSON.stringify(raw.slice(0, 80))} is not one`,
        );
      }
      if (!hosts.includes(host)) hosts.push(host);
    } else throw new UsageError(`${JSON.stringify(a.slice(0, 40))} is not an argument of init`);
  }
  if (hosts.length > MAX_PUBLIC_HOSTS) throw new UsageError(`init takes at most ${MAX_PUBLIC_HOSTS} --host names`);
  return { renew, given: hosts.length > 0, hosts: hosts.length > 0 ? hosts : [role.defaultHost] };
}

/** Whether something is at path (statSync follows a link). */
function exists(path) {
  try {
    statSync(path);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw new Refused(`${path} cannot be checked (${codeOf(err)}): give ${PRODUCT}'s user (node) the folder ${dirname(path)}`);
  }
}

/** A file's text, read by the rules the service reads it by (a regular file, at most maxBytes); else a refusal. */
function read(path, maxBytes, fix) {
  try {
    return readSecretFile(path, maxBytes);
  } catch (err) {
    throw new Refused(`${path} cannot be read (${codeOf(err)}): ${fix}`);
  }
}

/** Every certificate of a PEM text, in its order; [] when there is none or one of them is not a certificate. */
function certificatesIn(text) {
  try {
    return [...text.matchAll(PEM_CERTIFICATE)].map((m) => new X509Certificate(m[0]));
  } catch {
    return [];
  }
}

/** Whether `ca` issued `cert`: names, key identifiers and key usage (checkIssued) and the signature (verify). */
function issuedBy(cert, ca) {
  try {
    return cert.checkIssued(ca) && cert.verify(ca.publicKey);
  } catch {
    return false;
  }
}

const day = (date) => date.toISOString().slice(0, 10);

/** What init does with the database password: keep it, or make it. Refuses a file that is not one line of text. */
function planPassword(f) {
  if (!exists(f.password)) return 'make';
  const keepIt = `the database was set up with the password in it, so make it a file ${PRODUCT}'s user (node) can read rather than replace it`;
  const text = read(f.password, MAX_SECRET_FILE_BYTES, keepIt).trim();
  if (text === '' || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new Refused(`${f.password} is not one line of text: put back the password the database was set up with (for a new database that holds nothing yet, remove the file and run init again)`);
  }
  return 'keep';
}

/**
 * What init does with the certificate set: make it (nothing there), replace it (--new-certificate), or keep it, with
 * ca.pem copied from tls_cert.pem when only that one is missing. Refuses a half-made set.
 */
function planCertificates(f, { renew, given, hosts }) {
  if (renew) return { action: 'replace' };
  const again = `entrypoint.sh init --new-certificate${given ? hosts.map((h) => ` --host ${h}`).join('') : ''}`;
  const remake = `make a new certificate with ${again}, then give n8n the new ${f.ca}`;
  const has = { cert: exists(f.cert), key: exists(f.key), ca: exists(f.ca) };
  if (!has.cert && !has.key) {
    if (has.ca) throw new Refused(`${f.ca} is there but ${f.cert} and ${f.key} are not: ${remake}`);
    return { action: 'make' };
  }
  if (!has.cert) throw new Refused(`${f.key} is there but ${f.cert} is not: ${remake}`);
  if (!has.key) throw new Refused(`${f.cert} is there but ${f.key} is not: ${remake}`);
  const unreadable = `make it a file ${PRODUCT}'s user (node) can read, or ${remake}`;
  const chain = certificatesIn(read(f.cert, MAX_CERTIFICATE_FILE_BYTES, unreadable));
  const keyText = read(f.key, MAX_SECRET_FILE_BYTES, unreadable);
  if (chain.length === 0) throw new Refused(`${f.cert} holds no PEM certificate: ${remake}`);
  let key;
  try {
    key = createPrivateKey(keyText);
  } catch {
    throw new Refused(`${f.key} holds no unencrypted PEM private key: ${remake}`);
  }
  const [leaf, issuer] = chain;
  let fits = false;
  try {
    fits = leaf.checkPrivateKey(key);
  } catch {
    fits = false;
  }
  if (!fits) throw new Refused(`${f.key} is not the private key of the certificate in ${f.cert}: ${remake}`);
  const unnamed = hosts.filter((h) => leaf.checkHost(h) === undefined);
  if (unnamed.length > 0) throw new Refused(`${f.cert} does not name ${unnamed.join(', ')}: ${remake}`);
  if (has.ca) {
    const copyAgain = `remove it and run init again to copy it from ${f.cert}`;
    const [ca] = certificatesIn(read(f.ca, MAX_CERTIFICATE_FILE_BYTES, copyAgain));
    if (ca === undefined) throw new Refused(`${f.ca} holds no PEM certificate: ${copyAgain}`);
    if (!issuedBy(leaf, ca)) throw new Refused(`${f.ca} did not issue the certificate in ${f.cert}, so n8n would refuse ${PRODUCT}: ${copyAgain}`);
    return { action: 'keep', leaf, ca, copyCa: false, again };
  }
  if (issuer === undefined || !issuedBy(leaf, issuer)) {
    throw new Refused(`${f.ca} is missing, and ${f.cert} holds no CA certificate after the server certificate to copy it from: ${remake}`);
  }
  return { action: 'keep', leaf, ca: issuer, copyCa: true, again };
}

/** Folds a written folder's new entry to disk; best effort (some file systems refuse fsync on a folder). */
function syncFolder(dir) {
  let fd;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Best effort: the file itself was synced before the rename.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Writes a file whole with its final mode from the first byte: a new temporary file in its folder, then a rename. */
function writeWhole(path, text, mode) {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    // O_EXCL: a new file, never one that was there or a link planted under the name. Created with the final mode,
    // which the umask can only narrow; fchmod then sets exactly that mode before the first byte is written.
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode);
    fchmodSync(fd, mode);
    const bytes = Buffer.from(text, 'utf8');
    for (let n = 0; n < bytes.length;) n += writeSync(fd, bytes, n, bytes.length - n);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already failing: the error below is the one to report.
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // There was no temporary file, or it is gone.
    }
    throw new Refused(`cannot write ${path} (${codeOf(err)}): mount a volume at ${dirname(path)} that ${PRODUCT}'s user (node) can write`);
  }
  syncFolder(dirname(path));
}

/** The line about a certificate that ends within RENEW_DAYS or has ended, or undefined. */
function endingLine(f, leaf, ca, again, now) {
  const ends = Math.min(leaf.validToDate.getTime(), ca.validToDate.getTime());
  const left = ends - now;
  if (left > RENEW_DAYS * DAY_MS) return undefined;
  const todo = `make a new one with ${again}, then give n8n the new ${f.ca} and start ${PRODUCT} again`;
  if (left <= 0) return `The certificate in ${f.cert} ended on ${day(new Date(ends))}: ${todo}.`;
  const days = Math.ceil(left / DAY_MS);
  return `The certificate in ${f.cert} ends on ${day(new Date(ends))}, in ${days} ${days === 1 ? 'day' : 'days'}: ${todo}.`;
}

/**
 * Runs init. Returns the exit code: 0 done, 1 usage, 2 refused.
 * @param {string[]} argv the words after `init`
 * @param {{ root?: string, err?: (line: string) => void, now?: number, role?: typeof IMAGE_ROLE }} [options] root:
 *   INIT_ROOT, the role's (tests pass a folder of their own); err: where the lines go (stderr); now: ms since 1970
 *   (tests); role: the image's (tests): its default host name, its product name in the lines and the certificates
 */
export function runInit(argv, { root, err = (line) => process.stderr.write(`${line}\n`), now = Date.now(), role = IMAGE_ROLE } = {}) {
  root ??= role.dataRoot;
  let options;
  try {
    options = parse(argv, role);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(e.message);
    err(INIT_USAGE);
    return EXIT.usage;
  }
  const f = initFiles(root);
  try {
    // Every check first: a refusal writes nothing. --new-certificate does not look at the password at all.
    const password = options.renew ? 'leave' : planPassword(f);
    const certificates = planCertificates(f, options);

    if (password === 'make') {
      writeWhole(f.password, `${randomBytes(32).toString('hex')}\n`, INIT_MODES.password);
      err(`made ${f.password}`);
    } else if (password === 'keep') err(`kept ${f.password}`);

    if (certificates.action === 'keep') {
      const { leaf, ca, copyCa, again } = certificates;
      err(`kept ${f.key}`);
      err(`kept ${f.cert}: names ${options.hosts.join(', ')}, valid until ${day(leaf.validToDate)}`);
      if (copyCa) {
        writeWhole(f.ca, ca.toString(), INIT_MODES.ca);
        err(`made ${f.ca}: copied from the CA certificate in ${f.cert}`);
      } else err(`kept ${f.ca}`);
      const ending = endingLine(f, leaf, ca, again, now);
      if (ending) err(ending);
      return EXIT.ok;
    }

    const existed = { key: exists(f.key), cert: exists(f.cert), ca: exists(f.ca) };
    const verb = (which) => (existed[which] ? 'replaced' : 'made');
    const made = makeCertificates({ hosts: options.hosts, now });
    const validUntil = day(new X509Certificate(made.serverCert).validToDate);
    // The key first and ca.pem last: a write that fails part way leaves a set that the next run refuses by name.
    writeWhole(f.key, made.serverKey, INIT_MODES.key);
    err(`${verb('key')} ${f.key}`);
    writeWhole(f.cert, made.serverCert + made.caCert, INIT_MODES.cert);
    err(`${verb('cert')} ${f.cert}: names ${options.hosts.join(', ')}, valid until ${validUntil}, then the CA certificate that issued it`);
    writeWhole(f.ca, made.caCert, INIT_MODES.ca);
    err(`${verb('ca')} ${f.ca}: the CA certificate for the CA Certificate field of the ${PRODUCT} credential in n8n`);
    if (certificates.action === 'replace') {
      err(`The ${PRODUCT} credential in n8n needs the new CA certificate: put the content of ${f.ca} in its CA Certificate field. ${PRODUCT} uses the new certificate once it starts again.`);
    }
    return EXIT.ok;
  } catch (e) {
    if (e instanceof Refused) {
      err(e.message);
      return EXIT.refused;
    }
    err(`init could not finish (${codeOf(e)})`);
    return EXIT.refused;
  }
}

function isMainModule() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) process.exitCode = runInit(process.argv.slice(2));
