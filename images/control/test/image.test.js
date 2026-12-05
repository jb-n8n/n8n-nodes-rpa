// The RPA Control image. The first group reads the Dockerfile and the lockfile as text (no docker). The second runs the
// built image and needs `docker` and RPA_CONTROL_IMAGE=<tag>: the ci.yml job `control-image` builds it and sets both
// (without RPA_CONTROL_IMAGE those tests are skipped). No database is needed: the service is started without settings,
// and every run ends at once; `init` runs on named volumes of its own, removed afterwards. node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const dockerfile = read('../Dockerfile');
const pkg = JSON.parse(read('../package.json'));
const lock = JSON.parse(read('../package-lock.json'));

const IMAGE = process.env.RPA_CONTROL_IMAGE;
const skip = IMAGE ? false : 'RPA_CONTROL_IMAGE is not set (the ci.yml job control-image sets it after building the image)';
const TIMEOUT = 60_000;

/** `docker run --rm` with the hardening compose and Kubernetes apply, then `args`. mounts: -v values. */
function run(args, { env = [], image = IMAGE, mounts = [] } = {}) {
  const flags = ['run', '--rm', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true'];
  for (const e of env) flags.push('-e', e);
  for (const m of mounts) flags.push('-v', m);
  const r = spawnSync('docker', [...flags, image, ...args], { encoding: 'utf8', timeout: TIMEOUT });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function shell(command, { mounts = [] } = {}) {
  const r = spawnSync('docker', ['run', '--rm', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', ...mounts.flatMap((m) => ['-v', m]), '--entrypoint', 'sh', IMAGE, '-c', command], { encoding: 'utf8', timeout: TIMEOUT });
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

test('the Dockerfile pins its base image by digest, runs as a non-root user and checks /healthz', () => {
  assert.match(dockerfile, /^FROM node:22-alpine@sha256:[0-9a-f]{64}$/m);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^HEALTHCHECK .*CMD \["node", "\/opt\/rpa-control\/healthcheck\.mjs"\]$/m);
  assert.match(dockerfile, /^RUN chown root:root \/tmp && chmod 1777 \/tmp$/m);
  assert.match(dockerfile, /^VOLUME \["\/tmp"\]$/m);
  assert.ok(dockerfile.indexOf('chmod 1777 /tmp') < dockerfile.indexOf('VOLUME ["/tmp"]'), 'build steps after a VOLUME line discard their changes to it');
});

test('the Dockerfile makes the three folders init writes, owned by node: tls 0700, database and ca 0755, not volumes', () => {
  assert.match(dockerfile, /^RUN mkdir -p \/var\/lib\/rpa-control\/tls \/var\/lib\/rpa-control\/database \/var\/lib\/rpa-control\/ca \\$/m);
  assert.match(dockerfile, /^ {2}&& chown node:node \/var\/lib\/rpa-control\/tls \/var\/lib\/rpa-control\/database \/var\/lib\/rpa-control\/ca \\$/m);
  assert.match(dockerfile, /^ {2}&& chmod 0700 \/var\/lib\/rpa-control\/tls && chmod 0755 \/var\/lib\/rpa-control \/var\/lib\/rpa-control\/database \/var\/lib\/rpa-control\/ca$/m);
  assert.ok(dockerfile.indexOf('/var/lib/rpa-control/tls') < dockerfile.indexOf('USER node'), 'made as root, before USER node');
  assert.doesNotMatch(dockerfile, /^VOLUME .*rpa-control/m);
});

const PROTOCOL = ['errors.mjs', 'limits.mjs', 'messages.mjs', 'resumable.mjs', 'ws.mjs'];

test('the Dockerfile copies the service, its migrations, five protocol modules and the entrypoint, and never the tests, the fixtures or the reference machine', () => {
  assert.match(dockerfile, /^COPY --chmod=0644 src \.\/src$/m);
  assert.match(dockerfile, /^COPY --chmod=0644 migrations \.\/migrations$/m);
  assert.match(dockerfile, new RegExp(`^COPY --chmod=0644 ${PROTOCOL.map((f) => `protocol/${f}`).join(' ').replace(/\./g, '\\.')} \\.\\/protocol\\/$`, 'm'));
  assert.match(dockerfile, /^COPY --chmod=0755 entrypoint\.sh \.\/entrypoint\.sh$/m);
  assert.match(dockerfile, /^RUN find src migrations protocol -type d -exec chmod 0755 \{\} \+$/m);
  assert.doesNotMatch(dockerfile, /^(COPY|ADD) .*\b(test|fixtures|fake-machine)\b/m);
  for (const line of dockerfile.split('\n').filter((l) => /^(COPY|ADD) /.test(l))) {
    const sources = line.split(/\s+/).slice(1).filter((t) => !t.startsWith('--')).slice(0, -1);
    assert.ok(!sources.some((t) => /^\.?\/?protocol\/?$/.test(t)), `no COPY of the whole protocol folder: ${line}`);
  }
  assert.doesNotMatch(dockerfile, /^(COPY|ADD) .*\s\.\s/m, 'no COPY of the whole context');
  const ignore = read('../.dockerignore').split('\n');
  for (const line of ['test', 'protocol/fixtures', 'protocol/fake-machine.mjs', '**/node_modules']) assert.ok(ignore.includes(line), `.dockerignore: ${line}`);
});

/** Every .mjs file under a directory, as paths. */
function modules(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? modules(path) : name.endsWith('.mjs') ? [path] : [];
  });
}

test('every relative import of the service and of the protocol modules it carries lands on a file the image copies', () => {
  const carried = (path) => {
    const rel = relative(ROOT, path).split('\\').join('/');
    return rel.startsWith('src/') || rel.startsWith('migrations/') || PROTOCOL.some((f) => rel === `protocol/${f}`);
  };
  const files = [...modules(join(ROOT, 'src')), ...PROTOCOL.map((f) => join(ROOT, 'protocol', f))];
  assert.ok(files.length > PROTOCOL.length);
  const IMPORT = /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1|\bimport\s*(['"])([^'"]+)\3|\bimport\(\s*(['"])([^'"]+)\5\s*\)/g;
  for (const file of files) {
    for (const m of read(relative(dirname(fileURLToPath(import.meta.url)), file)).matchAll(IMPORT)) {
      const spec = m[2] ?? m[4] ?? m[6];
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      const where = `${relative(ROOT, file)} imports ${spec}`;
      assert.ok(existsSync(target), `${where}: no such file`);
      assert.ok(carried(target), `${where}: the Dockerfile does not copy it, so the service would stop at start in the image`);
    }
  }
});

test("package-lock.json holds the same pg as package.json (the image installs from the lockfile)", () => {
  assert.equal(lock.packages[''].dependencies.pg, pkg.dependencies.pg);
  assert.equal(lock.packages['node_modules/pg'].version, pkg.dependencies.pg);
});

test('openid-client (the console\'s sign-in) is pinned to one version, the same in package.json and package-lock.json', () => {
  assert.match(pkg.dependencies['openid-client'], /^\d+\.\d+\.\d+$/, 'an exact version, not a range');
  assert.equal(lock.packages[''].dependencies['openid-client'], pkg.dependencies['openid-client']);
  assert.equal(lock.packages['node_modules/openid-client'].version, pkg.dependencies['openid-client']);
});

test('the image runs as a non-root user', { skip, timeout: TIMEOUT }, () => {
  const config = JSON.parse(execFileSync('docker', ['image', 'inspect', IMAGE, '--format', '{{json .Config}}'], { encoding: 'utf8' }));
  assert.equal(config.User, 'node');
  const id = shell('id -u');
  assert.equal(id.status, 0, id.stderr);
  assert.notEqual(id.stdout, '0');
});

test('the image declares a health check on /healthz', { skip, timeout: TIMEOUT }, () => {
  const check = JSON.parse(execFileSync('docker', ['image', 'inspect', IMAGE, '--format', '{{json .Config.Healthcheck}}'], { encoding: 'utf8' }));
  assert.deepEqual(check.Test, ['CMD', 'node', '/opt/rpa-control/healthcheck.mjs']);
  assert.ok(check.Interval > 0 && check.Timeout > 0 && check.Retries > 0);
  const health = shell('cat /opt/rpa-control/healthcheck.mjs');
  assert.match(health.stdout, /\/healthz/);
  // Nothing listens in this container: the check fails (exit 1), it does not hang.
  const down = shell('node /opt/rpa-control/healthcheck.mjs');
  assert.equal(down.status, 1);
});

test('the image\'s Node is 22.20 or later with OpenSSL 3.5 or later, and the service finds the hybrid post-quantum key exchange in it', { skip, timeout: TIMEOUT }, (t) => {
  // 22.9 for the health check's allowPartialTrustChain; 22.20 for OpenSSL 3.5 (X25519MLKEM768 and the other hybrids).
  const version = shell('node -p "process.versions.node + \' \' + process.versions.openssl"');
  assert.equal(version.status, 0, version.stderr);
  t.diagnostic(`node and openssl: ${version.stdout}`);
  const [node, openssl] = version.stdout.split(' ');
  const [major, minor] = node.split('.').map(Number);
  assert.ok(major > 22 || (major === 22 && minor >= 20), version.stdout);
  const [sslMajor, sslMinor] = openssl.split('.').map((n) => Number.parseInt(n, 10));
  assert.ok(sslMajor > 3 || (sslMajor === 3 && sslMinor >= 5), version.stdout);
  // The service's own check, as it runs at start (config.mjs postQuantumRuntime).
  const ready = shell('node --input-type=module -e "const m = await import(\'/opt/rpa-control/src/config.mjs\'); process.exit(m.postQuantumRuntime() ? 0 : 1)"');
  assert.equal(ready.status, 0, ready.stderr);
});

test('it writes only /tmp: the code is root-owned, and a read-only root file system still lets it run', { skip, timeout: TIMEOUT }, () => {
  const inTmp = shell('echo ok > /tmp/probe && cat /tmp/probe');
  assert.equal(inTmp.stdout, 'ok', inTmp.stderr);
  for (const path of ['/opt/rpa-control/src/probe', '/opt/rpa-control/probe', '/etc/probe', '/home/probe', '/probe']) {
    assert.notEqual(shell(`touch ${path}`).status, 0, `${path} must not be writable`);
  }
  // Without --read-only the non-root user still cannot change the code or the entrypoint (root owns them, mode 0644 or 0755).
  const owner = shell('stat -c "%u %a" /opt/rpa-control/src/server.mjs /opt/rpa-control/entrypoint.sh /opt/rpa-control/node_modules/pg/package.json');
  assert.deepEqual(owner.stdout.split('\n').map((l) => l.split(' ')[0]), ['0', '0', '0']);
  const modes = owner.stdout.split('\n').map((l) => parseInt(l.split(' ')[1], 8) & 0o022);
  assert.deepEqual(modes, [0, 0, 0], 'no file the service runs is writable by group or others');
});

test('the tests, the protocol fixtures and the reference machine are not in the image', { skip, timeout: TIMEOUT }, () => {
  const listing = shell('ls -A /opt/rpa-control');
  assert.equal(listing.status, 0, listing.stderr);
  assert.deepEqual(listing.stdout.split('\n').sort(), ['entrypoint.sh', 'healthcheck.mjs', 'migrations', 'node_modules', 'package-lock.json', 'package.json', 'protocol', 'src']);
  assert.deepEqual(shell('ls -A /opt/rpa-control/protocol').stdout.split('\n').sort(), PROTOCOL);
  assert.notEqual(shell('test -e /opt/rpa-control/test -o -e /opt/rpa-control/protocol/fixtures -o -e /opt/rpa-control/protocol/fake-machine.mjs').status, 0);
  assert.equal(shell('find /opt/rpa-control -not -path "*/node_modules/*" \\( -name "*.test.js" -o -name fixtures -o -name constants.json \\)').stdout, '');
});

test('started without settings it stops with one log line and exit code 1, naming the missing setting and no secret', { skip, timeout: TIMEOUT }, () => {
  for (const args of [[], ['serve'], ['migrate'], ['migrate-and-serve']]) {
    const r = run(args);
    assert.equal(r.status, 1, `${args.join(' ') || '(default)'}: ${r.stderr}`);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 1, r.stdout);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.level, 'error');
    assert.match(entry.msg + JSON.stringify(entry), /RPA_CONTROL_DATABASE_URL_FILE|RPA_CONTROL_PUBLIC_HOSTS/);
  }
});

test('an unknown command is refused with exit code 2 and nothing starts', { skip, timeout: TIMEOUT }, () => {
  const r = run(['bash']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: entrypoint\.sh/);
});

test('a secret in the environment is refused at start, and the log line does not hold its value', { skip, timeout: TIMEOUT }, () => {
  const value = 'not-a-real-secret-0123456789';
  const r = run([], { env: [`RPA_CONTROL_DATABASE_PASSWORD=${value}`, 'RPA_CONTROL_PUBLIC_HOSTS=rpa.example.com'] });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /RPA_CONTROL_DATABASE_PASSWORD_FILE/);
  assert.ok(!r.stdout.includes(value) && !r.stderr.includes(value));
});

test('init writes its files on empty named volumes as the non-root user, with their modes; a second run keeps them; stdout stays empty', { skip, timeout: 3 * TIMEOUT }, () => {
  const id = randomBytes(4).toString('hex');
  const volumes = ['tls', 'database', 'ca'].map((folder) => [`rpa-control-init-test-${folder}-${id}`, `/var/lib/rpa-control/${folder}`]);
  const mounts = volumes.map(([name, path]) => `${name}:${path}`);
  try {
    const first = run(['init'], { mounts });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, '', 'nothing on stdout');
    for (const file of ['database/database_password', 'tls/tls_key.pem', 'tls/tls_cert.pem', 'ca/ca.pem']) {
      assert.match(first.stderr, new RegExp(`^made /var/lib/rpa-control/${file}\\b`, 'm'), file);
    }
    assert.doesNotMatch(first.stderr, /PRIVATE KEY|BEGIN/, 'no file content on stderr');
    const second = run(['init'], { mounts });
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /^made /m, 'nothing made the second time');
    assert.equal((second.stderr.match(/^kept /gm) ?? []).length, 4, second.stderr);
    const listing = shell('cd /var/lib/rpa-control && stat -c "%U %a %n" tls tls/tls_key.pem tls/tls_cert.pem database database/database_password ca ca/ca.pem && ls -A database', { mounts });
    assert.equal(listing.status, 0, listing.stderr);
    assert.deepEqual(listing.stdout.split('\n'), [
      'node 700 tls', 'node 400 tls/tls_key.pem', 'node 444 tls/tls_cert.pem',
      'node 755 database', 'node 444 database/database_password', 'node 755 ca', 'node 444 ca/ca.pem',
      'database_password',
    ]);
  } finally {
    spawnSync('docker', ['volume', 'rm', '-f', ...volumes.map(([name]) => name)], { encoding: 'utf8', timeout: TIMEOUT });
  }
});
