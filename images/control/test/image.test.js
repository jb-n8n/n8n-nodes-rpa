// The two images built from one Dockerfile: RPA Queue (--target queue) and RPA Control (--target control, the default).
// The first group reads the Dockerfile and the lockfile as text (no docker). The second runs each built image and needs
// `docker` and RPA_QUEUE_IMAGE=<tag> or RPA_CONTROL_IMAGE=<tag>: the ci.yml job `control-image` builds both and sets
// both (without one, the tests of that image are skipped). No database is needed: the service is started without
// settings, and every run ends at once; `init` runs on named volumes of its own, removed afterwards. node:test.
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
const TIMEOUT = 60_000;

/** The two final stages, what each image is called and where it keeps its files. */
const TARGETS = [
  {
    target: 'queue', product: 'RPA Queue', prefix: 'RPA_QUEUE_', other: 'RPA_CONTROL_', home: '/opt/rpa-queue', data: '/var/lib/rpa-queue',
    host: 'rpa-queue', metrics: 'rpa_queue_', audit: 'rpa-queue', machines: false, workQueues: true, variable: 'RPA_QUEUE_IMAGE',
  },
  {
    target: 'control', product: 'RPA Control', prefix: 'RPA_CONTROL_', other: 'RPA_QUEUE_', home: '/opt/rpa-control', data: '/var/lib/rpa-control',
    host: 'rpa-control', metrics: 'rpa_control_', audit: 'rpa-control', machines: true, workQueues: false, variable: 'RPA_CONTROL_IMAGE',
  },
];

/** The text of a stage of the Dockerfile: from its FROM line to the next FROM line. */
function stage(name) {
  const lines = dockerfile.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^FROM \\S+ AS ${name}$`).test(l));
  assert.ok(start >= 0, `a stage named ${name}`);
  const next = lines.findIndex((l, i) => i > start && l.startsWith('FROM '));
  return lines.slice(start, next < 0 ? undefined : next).join('\n');
}
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

test('the Dockerfile pins its base image by digest, and every other FROM is one of its own stages; control is the last stage', () => {
  const froms = dockerfile.split('\n').filter((l) => l.startsWith('FROM '));
  assert.deepEqual(froms.map((l) => l.split(' ').at(-1)), ['build', 'runtime', 'queue', 'control'], 'a build without --target builds control');
  for (const line of froms) {
    assert.match(line, /^FROM (node:22-alpine@sha256:[0-9a-f]{64}|build|runtime) AS [a-z]+$/, line);
  }
  assert.match(stage('runtime'), /^RUN chown root:root \/tmp && chmod 1777 \/tmp$/m);
  assert.match(stage('runtime'), /^VOLUME \["\/tmp"\]$/m);
  assert.ok(dockerfile.indexOf('chmod 1777 /tmp') < dockerfile.indexOf('VOLUME ["/tmp"]'), 'build steps after a VOLUME line discard their changes to it');
  assert.doesNotMatch(dockerfile, /^(ENV|ARG) /m, 'no setting or build argument picks the role');
});

for (const t of TARGETS) {
  test(`the Dockerfile, ${t.target}: the code under ${t.home} with its role file, root-owned and read-only; a non-root user; /healthz checked`, () => {
    const text = stage(t.target);
    assert.match(text, new RegExp(`^FROM runtime AS ${t.target}$`, 'm'));
    assert.match(text, new RegExp(`^COPY --from=build /build ${escape(t.home)}$`, 'm'));
    assert.match(text, new RegExp(`^RUN printf '${t.target}\\\\n' > ${escape(t.home)}/role && chmod 0444 ${escape(t.home)}/role$`, 'm'));
    assert.match(text, /^USER node$/m);
    assert.ok(text.indexOf('/role') < text.indexOf('USER node'), 'the role file is written as root, before USER node');
    assert.match(text, new RegExp(`^HEALTHCHECK .*CMD \\["node", "${escape(t.home)}/healthcheck\\.mjs"\\]$`, 'm'));
    assert.match(text, new RegExp(`^ENTRYPOINT \\["${escape(t.home)}/entrypoint\\.sh"\\]$`, 'm'));
    assert.match(text, /^CMD \["serve"\]$/m);
    const other = TARGETS.find((o) => o !== t);
    assert.ok(!text.includes(other.home) && !text.includes(other.data), `nothing of ${other.target} in the stage`);
  });

  test(`the Dockerfile, ${t.target}: the three folders init writes under ${t.data}, owned by node: tls 0700, database and ca 0755, not volumes`, () => {
    const text = stage(t.target);
    const d = escape(t.data);
    assert.match(text, new RegExp(`^RUN mkdir -p ${d}/tls ${d}/database ${d}/ca \\\\$`, 'm'));
    assert.match(text, new RegExp(`^ {2}&& chown node:node ${d}/tls ${d}/database ${d}/ca \\\\$`, 'm'));
    assert.match(text, new RegExp(`^ {2}&& chmod 0700 ${d}/tls && chmod 0755 ${d} ${d}/database ${d}/ca$`, 'm'));
    assert.ok(text.indexOf(`${t.data}/tls`) < text.indexOf('USER node'), 'made as root, before USER node');
    assert.doesNotMatch(dockerfile, new RegExp(`^VOLUME .*${escape(t.host)}`, 'm'));
  });
}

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
  for (const line of ['test', 'protocol/fixtures', 'protocol/fake-machine.mjs', '**/node_modules', 'role']) assert.ok(ignore.includes(line), `.dockerignore: ${line}`);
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

for (const t of TARGETS) {
  const IMAGE = process.env[t.variable];
  const skip = IMAGE ? false : `${t.variable} is not set (the ci.yml job control-image sets it after building the image)`;
  const name = `${t.product} image`;

  /** `docker run --rm` with the hardening compose and Kubernetes apply, then `args`. mounts: -v values. */
  const run = (args, { env = [], mounts = [] } = {}) => {
    const flags = ['run', '--rm', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true'];
    for (const e of env) flags.push('-e', e);
    for (const m of mounts) flags.push('-v', m);
    const r = spawnSync('docker', [...flags, IMAGE, ...args], { encoding: 'utf8', timeout: TIMEOUT });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  /** A shell in the image; readOnly false leaves the root file system writable (the files' owners and modes still hold). */
  const shell = (command, { mounts = [], env = [], readOnly = true } = {}) => {
    const flags = ['run', '--rm', ...(readOnly ? ['--read-only'] : []), '--tmpfs', '/tmp', '--cap-drop', 'ALL', ...env.flatMap((e) => ['-e', e]), ...mounts.flatMap((m) => ['-v', m])];
    const r = spawnSync('docker', [...flags, '--entrypoint', 'sh', IMAGE, '-c', command], { encoding: 'utf8', timeout: TIMEOUT });
    return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
  };

  test(`${name}: runs as a non-root user`, { skip, timeout: TIMEOUT }, () => {
    const config = JSON.parse(execFileSync('docker', ['image', 'inspect', IMAGE, '--format', '{{json .Config}}'], { encoding: 'utf8' }));
    assert.equal(config.User, 'node');
    assert.deepEqual(config.Entrypoint, [`${t.home}/entrypoint.sh`]);
    const id = shell('id -u');
    assert.equal(id.status, 0, id.stderr);
    assert.notEqual(id.stdout, '0');
  });

  test(`${name}: the role file says ${t.target}, root owns it, mode 0444, and the service's user can neither change nor remove it`, { skip, timeout: TIMEOUT }, () => {
    const file = `${t.home}/role`;
    const info = shell(`stat -c "%u %g %a" ${file} ${t.home} && cat ${file}`);
    assert.equal(info.status, 0, info.stderr);
    assert.deepEqual(info.stdout.split('\n'), ['0 0 444', '0 0 755', t.target]);
    // Not even with a writable root file system.
    for (const attempt of [`printf other > ${file}`, `rm -f ${file}`, `mv ${file} /tmp/role`, `chmod 0666 ${file}`, `touch ${t.home}/probe`]) {
      assert.notEqual(shell(attempt, { readOnly: false }).status, 0, attempt);
    }
  });

  test(`${name}: the service reads its role from the file alone: product ${t.product}, settings ${t.prefix}, metrics ${t.metrics}, audit source ${t.audit}`, { skip, timeout: TIMEOUT }, () => {
    const script = [
      `const r = await import('${t.home}/src/role.mjs');`,
      `const a = await import('${t.home}/src/audit.mjs');`,
      `const m = await import('${t.home}/src/metrics.mjs');`,
      `const c = await import('${t.home}/src/certificates.mjs');`,
      'console.log(JSON.stringify({ role: r.IMAGE_ROLE.name, product: r.PRODUCT, prefix: r.setting(""), machines: r.IMAGE_ROLE.machines, workQueues: r.IMAGE_ROLE.workQueues,',
      '  audit: a.AUDIT_SOURCE, metrics: m.METRIC_NAMES, ca: c.CA_COMMON_NAME, server: c.SERVER_COMMON_NAME }));',
    ].join(' ');
    // Names that might look like a switch change nothing: no setting is read for the role.
    const other = TARGETS.find((o) => o !== t).target;
    const env = [`RPA_ROLE=${other}`, `ROLE=${other}`, `${t.prefix}ROLE=${other}`, `${t.other}ROLE=${other}`].flatMap((e) => ['-e', e]);
    const r = spawnSync('docker', ['run', '--rm', '--read-only', '--cap-drop', 'ALL', ...env, '--entrypoint', 'node', IMAGE, '--input-type=module', '-e', script], { encoding: 'utf8', timeout: TIMEOUT });
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout);
    assert.deepEqual(
      { ...got, metrics: undefined },
      { role: t.target, product: t.product, prefix: t.prefix, machines: t.machines, workQueues: t.workQueues, audit: t.audit, metrics: undefined, ca: `${t.product} CA`, server: t.product },
    );
    assert.ok(got.metrics.every((n) => n.startsWith(t.metrics)), got.metrics.join(' '));
    assert.ok(got.metrics.includes(`${t.metrics}leader`));
    // The work queues' series are RPA Queue's alone: RPA Control has none.
    assert.equal(got.metrics.includes('rpa_queue_items'), t.workQueues);
    assert.ok(!got.metrics.includes('rpa_control_queue_items'));
  });

  test(`${name}: declares a health check on /healthz`, { skip, timeout: TIMEOUT }, () => {
    const check = JSON.parse(execFileSync('docker', ['image', 'inspect', IMAGE, '--format', '{{json .Config.Healthcheck}}'], { encoding: 'utf8' }));
    assert.deepEqual(check.Test, ['CMD', 'node', `${t.home}/healthcheck.mjs`]);
    assert.ok(check.Interval > 0 && check.Timeout > 0 && check.Retries > 0);
    const health = shell(`cat ${t.home}/healthcheck.mjs`);
    assert.match(health.stdout, /\/healthz/);
    // No service has started in this container, so there is no health token file: exit 1 at once, one line on stderr
    // that names the setting, no stack trace.
    const down = shell(`node ${t.home}/healthcheck.mjs`);
    assert.equal(down.status, 1);
    assert.equal(down.stderr, `healthcheck.mjs: no health token yet (the service writes it at start): the file ${t.prefix}HEALTH_TOKEN_FILE names cannot be read (ENOENT)`);
    // A token in the role's default file, and nothing listening: exit 1, it does not hang.
    const dir = `/tmp/${t.target === 'queue' ? 'rpa-queue' : 'rpa-control'}`;
    const token = `rpa_ht_${'Mz'.repeat(21)}M`;
    const idle = shell(`mkdir -m 700 ${dir} && printf '%s\\n' ${token} > ${dir}/health-token && node ${t.home}/healthcheck.mjs`);
    assert.deepEqual([idle.status, idle.stderr], [1, '']);
  });

  test(`${name}: Node 22.20 or later with OpenSSL 3.5 or later, and the service finds the hybrid post-quantum key exchange in it`, { skip, timeout: TIMEOUT }, (tc) => {
    // 22.9 for the health check's allowPartialTrustChain; 22.20 for OpenSSL 3.5 (X25519MLKEM768 and the other hybrids).
    const version = shell('node -p "process.versions.node + \' \' + process.versions.openssl"');
    assert.equal(version.status, 0, version.stderr);
    tc.diagnostic(`node and openssl: ${version.stdout}`);
    const [node, openssl] = version.stdout.split(' ');
    const [major, minor] = node.split('.').map(Number);
    assert.ok(major > 22 || (major === 22 && minor >= 20), version.stdout);
    const [sslMajor, sslMinor] = openssl.split('.').map((n) => Number.parseInt(n, 10));
    assert.ok(sslMajor > 3 || (sslMajor === 3 && sslMinor >= 5), version.stdout);
    // The service's own check, as it runs at start (config.mjs postQuantumRuntime).
    const ready = shell(`node --input-type=module -e "const m = await import('${t.home}/src/config.mjs'); process.exit(m.postQuantumRuntime() ? 0 : 1)"`);
    assert.equal(ready.status, 0, ready.stderr);
  });

  test(`${name}: writes only /tmp: the code is root-owned, and a read-only root file system still lets it run`, { skip, timeout: TIMEOUT }, () => {
    const inTmp = shell('echo ok > /tmp/probe && cat /tmp/probe');
    assert.equal(inTmp.stdout, 'ok', inTmp.stderr);
    for (const path of [`${t.home}/src/probe`, `${t.home}/probe`, '/etc/probe', '/home/probe', '/probe']) {
      assert.notEqual(shell(`touch ${path}`).status, 0, `${path} must not be writable`);
    }
    // Without --read-only the non-root user still cannot change the code or the entrypoint (root owns them, mode 0644 or 0755).
    const owner = shell(`stat -c "%u %a" ${t.home}/src/server.mjs ${t.home}/entrypoint.sh ${t.home}/node_modules/pg/package.json`);
    assert.deepEqual(owner.stdout.split('\n').map((l) => l.split(' ')[0]), ['0', '0', '0']);
    const modes = owner.stdout.split('\n').map((l) => parseInt(l.split(' ')[1], 8) & 0o022);
    assert.deepEqual(modes, [0, 0, 0], 'no file the service runs is writable by group or others');
  });

  test(`${name}: the tests, the protocol fixtures and the reference machine are not in the image, nor the other image's folders`, { skip, timeout: TIMEOUT }, () => {
    const listing = shell(`ls -A ${t.home}`);
    assert.equal(listing.status, 0, listing.stderr);
    assert.deepEqual(listing.stdout.split('\n').sort(), ['entrypoint.sh', 'healthcheck.mjs', 'migrations', 'node_modules', 'package-lock.json', 'package.json', 'protocol', 'role', 'src']);
    assert.deepEqual(shell(`ls -A ${t.home}/protocol`).stdout.split('\n').sort(), PROTOCOL);
    assert.notEqual(shell(`test -e ${t.home}/test -o -e ${t.home}/protocol/fixtures -o -e ${t.home}/protocol/fake-machine.mjs`).status, 0);
    assert.equal(shell(`find ${t.home} -not -path "*/node_modules/*" \\( -name "*.test.js" -o -name fixtures -o -name constants.json \\)`).stdout, '');
    const other = TARGETS.find((o) => o !== t);
    assert.notEqual(shell(`test -e ${other.home} -o -e ${other.data}`).status, 0, `no ${other.home} or ${other.data}`);
  });

  test(`${name}: started without settings it stops with one log line and exit code 1, naming a missing ${t.prefix} setting and no secret`, { skip, timeout: TIMEOUT }, () => {
    for (const args of [[], ['serve'], ['migrate'], ['migrate-and-serve']]) {
      const r = run(args);
      assert.equal(r.status, 1, `${args.join(' ') || '(default)'}: ${r.stderr}`);
      const lines = r.stdout.trim().split('\n');
      assert.equal(lines.length, 1, r.stdout);
      const entry = JSON.parse(lines[0]);
      assert.equal(entry.level, 'error');
      assert.match(entry.msg + JSON.stringify(entry), new RegExp(`${t.prefix}DATABASE_URL_FILE|${t.prefix}PUBLIC_HOSTS`));
      assert.doesNotMatch(entry.msg + JSON.stringify(entry), new RegExp(t.other));
    }
  });

  test(`${name}: a setting with the other image's prefix is refused at start in one sentence that names ${t.prefix}'s`, { skip, timeout: TIMEOUT }, () => {
    const r = run([], { env: [`${t.other}PUBLIC_HOSTS=${t.host}.example.com`] });
    assert.equal(r.status, 1, r.stderr);
    const entry = JSON.parse(r.stdout.trim().split('\n')[0]);
    assert.match(entry.msg + JSON.stringify(entry), new RegExp(`${t.other}PUBLIC_HOSTS has the prefix of .*this is ${t.product}, which reads ${t.prefix} names only: set ${t.prefix}PUBLIC_HOSTS instead`));
  });

  test(`${name}: an unknown command is refused with exit code 2 and nothing starts`, { skip, timeout: TIMEOUT }, () => {
    const r = run(['bash']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /usage: entrypoint\.sh/);
  });

  test(`${name}: a secret in the environment is refused at start, and the log line does not hold its value`, { skip, timeout: TIMEOUT }, () => {
    const value = 'not-a-real-secret-0123456789';
    const r = run([], { env: [`${t.prefix}DATABASE_PASSWORD=${value}`, `${t.prefix}PUBLIC_HOSTS=${t.host}.example.com`] });
    assert.equal(r.status, 1);
    assert.match(r.stdout, new RegExp(`${t.prefix}DATABASE_PASSWORD_FILE`));
    assert.ok(!r.stdout.includes(value) && !r.stderr.includes(value));
  });

  test(`${name}: queue-key ${t.workQueues ? 'reads the ' + t.prefix + ' settings' : 'is refused before it reads a setting'}`, { skip, timeout: TIMEOUT }, () => {
    const r = run(['queue-key', 'invoices']);
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.stdout, '', 'nothing on stdout');
    if (t.workQueues) {
      assert.match(r.stderr, new RegExp(`${t.prefix}(PUBLIC_HOSTS|DATABASE_URL_FILE)`));
    } else {
      assert.equal(r.stderr.trim(), 'RPA Control connects Windows machines only, so it has no work queues: those are in RPA Queue.');
    }
  });

  test(`${name}: init writes its files under ${t.data} on empty named volumes as the non-root user, with their modes, for ${t.host}; a second run keeps them; stdout stays empty`, { skip, timeout: 3 * TIMEOUT }, () => {
    const id = randomBytes(4).toString('hex');
    const volumes = ['tls', 'database', 'ca'].map((folder) => [`${t.host}-init-test-${folder}-${id}`, `${t.data}/${folder}`]);
    const mounts = volumes.map(([volume, path]) => `${volume}:${path}`);
    try {
      const first = run(['init'], { mounts });
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout, '', 'nothing on stdout');
      for (const file of ['database/database_password', 'tls/tls_key.pem', 'tls/tls_cert.pem', 'ca/ca.pem']) {
        assert.match(first.stderr, new RegExp(`^made ${escape(t.data)}/${file}\\b`, 'm'), file);
      }
      assert.match(first.stderr, new RegExp(`^made ${escape(t.data)}/tls/tls_cert\\.pem: names ${t.host}, `, 'm'), 'the default host is the image\'s');
      assert.doesNotMatch(first.stderr, /PRIVATE KEY|BEGIN/, 'no file content on stderr');
      const names = shell(`node -e "const { X509Certificate } = require('node:crypto'); const fs = require('node:fs'); for (const f of ['tls/tls_cert.pem', 'ca/ca.pem']) console.log(new X509Certificate(fs.readFileSync('${t.data}/' + f)).subject.split('\\n').find((l) => l.startsWith('CN=')))"`, { mounts });
      assert.equal(names.status, 0, names.stderr);
      const [server, ca] = names.stdout.split('\n');
      assert.equal(server, `CN=${t.product}`);
      assert.match(ca, new RegExp(`^CN=${t.product} CA [0-9a-f]{8}$`));
      const second = run(['init'], { mounts });
      assert.equal(second.status, 0, second.stderr);
      assert.doesNotMatch(second.stderr, /^made /m, 'nothing made the second time');
      assert.equal((second.stderr.match(/^kept /gm) ?? []).length, 4, second.stderr);
      const listing = shell(`cd ${t.data} && stat -c "%U %a %n" tls tls/tls_key.pem tls/tls_cert.pem database database/database_password ca ca/ca.pem && ls -A database`, { mounts });
      assert.equal(listing.status, 0, listing.stderr);
      assert.deepEqual(listing.stdout.split('\n'), [
        'node 700 tls', 'node 400 tls/tls_key.pem', 'node 444 tls/tls_cert.pem',
        'node 755 database', 'node 444 database/database_password', 'node 755 ca', 'node 444 ca/ca.pem',
        'database_password',
      ]);
    } finally {
      spawnSync('docker', ['volume', 'rm', '-f', ...volumes.map(([volume]) => volume)], { encoding: 'utf8', timeout: TIMEOUT });
    }
  });
}
