// The RPA Control image. The first group reads the Dockerfile and the lockfile as text (no docker). The second runs the
// built image and needs `docker` and RPA_CONTROL_IMAGE=<tag>: the ci.yml job `control-image` builds it and sets both
// (without RPA_CONTROL_IMAGE those tests are skipped). No database is needed: the service is started without settings,
// and every run ends at once. node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const dockerfile = read('../Dockerfile');
const pkg = JSON.parse(read('../package.json'));
const lock = JSON.parse(read('../package-lock.json'));

const IMAGE = process.env.RPA_CONTROL_IMAGE;
const skip = IMAGE ? false : 'RPA_CONTROL_IMAGE is not set (the ci.yml job control-image sets it after building the image)';
const TIMEOUT = 60_000;

/** `docker run --rm` with the hardening compose and Kubernetes apply, then `args`. */
function run(args, { env = [], image = IMAGE } = {}) {
  const flags = ['run', '--rm', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true'];
  for (const e of env) flags.push('-e', e);
  const r = spawnSync('docker', [...flags, image, ...args], { encoding: 'utf8', timeout: TIMEOUT });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function shell(command) {
  const r = spawnSync('docker', ['run', '--rm', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--entrypoint', 'sh', IMAGE, '-c', command], { encoding: 'utf8', timeout: TIMEOUT });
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

test('the Dockerfile copies the service, its migrations and the entrypoint, and never the tests or the protocol fixtures', () => {
  assert.match(dockerfile, /^COPY --chmod=0644 src \.\/src$/m);
  assert.match(dockerfile, /^COPY --chmod=0644 migrations \.\/migrations$/m);
  assert.match(dockerfile, /^COPY --chmod=0755 entrypoint\.sh \.\/entrypoint\.sh$/m);
  assert.doesNotMatch(dockerfile, /^(COPY|ADD) .*\b(test|protocol)\b/m);
  assert.doesNotMatch(dockerfile, /^(COPY|ADD) .*\s\.\s/m, 'no COPY of the whole context');
  const ignore = read('../.dockerignore');
  for (const line of ['test', 'protocol', '**/node_modules']) assert.ok(ignore.split('\n').includes(line), `.dockerignore: ${line}`);
});

test("package-lock.json holds the same pg as package.json (the image installs from the lockfile)", () => {
  assert.equal(lock.packages[''].dependencies.pg, pkg.dependencies.pg);
  assert.equal(lock.packages['node_modules/pg'].version, pkg.dependencies.pg);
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

test('it writes only /tmp: the code is root-owned, and a read-only root file system still lets it run', { skip, timeout: TIMEOUT }, () => {
  const inTmp = shell('echo ok > /tmp/probe && cat /tmp/probe');
  assert.equal(inTmp.stdout, 'ok', inTmp.stderr);
  for (const path of ['/opt/rpa-control/src/probe', '/opt/rpa-control/probe', '/etc/probe', '/home/probe', '/probe']) {
    assert.notEqual(shell(`touch ${path}`).status, 0, `${path} must not be writable`);
  }
  // Without --read-only the non-root user still cannot change the code or the entrypoint (root owns them, mode 0644 or 0755).
  const owner = shell('stat -c "%u %a" /opt/rpa-control/src/server.mjs /opt/rpa-control/entrypoint.sh /opt/rpa-control/node_modules/pg/package.json');
  assert.deepEqual(owner.stdout.split('\n').map((l) => l.split(' ')[0]), ['0', '0', '0']);
  const modes = owner.stdout.split('\n').map((l) => Number(l.split(' ')[1]) & 0o022);
  assert.deepEqual(modes, [0, 0, 0], 'no file the service runs is writable by group or others');
});

test('the tests and the protocol fixtures are not in the image', { skip, timeout: TIMEOUT }, () => {
  const listing = shell('ls -A /opt/rpa-control');
  assert.equal(listing.status, 0, listing.stderr);
  assert.deepEqual(listing.stdout.split('\n').sort(), ['entrypoint.sh', 'healthcheck.mjs', 'migrations', 'node_modules', 'package-lock.json', 'package.json', 'src']);
  assert.notEqual(shell('test -e /opt/rpa-control/test -o -e /opt/rpa-control/protocol').status, 0);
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
