// The rpa-browser image's files and the compose service that runs it, read as text (no docker needed). node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');
const compose = read('docker-compose.yml');
const service = /^  browser:\n(?:(?: {4}.*)?\n)+/m.exec(compose)?.[0] ?? '';
const entrypoint = read('images/browser/entrypoint.sh');
const dockerfile = read('images/browser/Dockerfile');

test('the supervisor puts the gate in front of a loopback-only run-server on a random path kept out of the logs', () => {
  assert.match(entrypoint, /^#!\/bin\/sh\n/);
  // A random 128-bit run-server path per container start, handed to the gate only.
  assert.match(entrypoint, /^P="\$\(od -An -tx1 -N16 \/dev\/urandom \| tr -d ' \\n'\)"$/m);
  // The run-server (and every browser it launches) starts without the gate token in its environment.
  assert.match(entrypoint, /^env -u BROWSER_GATE_TOKEN \/opt\/rpa-browser\/server\/node_modules\/\.bin\/playwright run-server --port "\$\{BROWSER_UPSTREAM_PORT:-3001\}" --host 127\.0\.0\.1 --path "\/\$P" >\/dev\/null 2>&1 &$/m);
  assert.match(entrypoint, /^BROWSER_UPSTREAM_PATH="\/\$P" node \/opt\/rpa-browser\/gate\/gate\.mjs &$/m);
  assert.doesNotMatch(entrypoint, /export (P|BROWSER_UPSTREAM_PATH)\b/);
  assert.doesNotMatch(entrypoint, /run-server[^\n]*--unsafe/);
  // dash has no `wait -n`. On TERM/INT only the gate is signalled first; either process dying ends the container with 1.
  assert.doesNotMatch(entrypoint, /^\s*wait -n/m);
  assert.match(entrypoint, /^trap 'SIGNALS=\$\(\(SIGNALS \+ 1\)\)' TERM INT$/m);
  // The gate drains first (further signals are passed on to it); only then is the run-server stopped, with TERM repeated
  // (its own handler can swallow one while a browser is closing) and KILL after 10 s.
  const stopping = entrypoint.slice(entrypoint.indexOf('if [ "$SIGNALS" -gt 0 ]; then'));
  assert.match(stopping, /^if \[ "\$SIGNALS" -gt 0 \]; then\n\s+kill -TERM "\$GATE" 2>\/dev\/null\n\s+SENT=1\n[\s\S]*?while kill -0 "\$GATE" 2>\/dev\/null; do\n[\s\S]*?kill -TERM "\$GATE"[\s\S]*?done\n[\s\S]*?while kill -0 "\$RS" 2>\/dev\/null; do\n[\s\S]*?kill -KILL "\$RS"[\s\S]*?kill -TERM "\$RS"[\s\S]*?done\n\s+exit 0\n/);
  assert.ok(stopping.indexOf('kill -TERM "$GATE"') < stopping.indexOf('"$RS"'), 'the gate is signalled before the run-server');
  assert.match(entrypoint, /^exit 1$/m);
});

test('the image pins tini and copies the gate, its ECS helper, the run-server manifest and the supervisor', () => {
  assert.match(dockerfile, /apt-get install -y --no-install-recommends tini=0\.19\.0-1\b/);
  assert.match(dockerfile, /^COPY --chmod=0644 gate\/gate\.mjs \/opt\/rpa-browser\/gate\/gate\.mjs$/m);
  // gate.mjs imports ./ecs.mjs, so the image needs it next to the gate.
  assert.match(dockerfile, /^COPY --chmod=0644 gate\/ecs\.mjs \/opt\/rpa-browser\/gate\/ecs\.mjs$/m);
  assert.match(dockerfile, /^COPY --chmod=0644 server\/package\.json server\/package-lock\.json \.\/$/m);
  assert.match(dockerfile, /^COPY --chmod=0755 entrypoint\.sh \/opt\/rpa-browser\/entrypoint\.sh$/m);
});

test('the image declares /tmp a volume, root-owned 1777, so a read-only root still has a writable /tmp', () => {
  // Fargate copies the image's VOLUME path, with its owner and mode, into the empty bind mount mounted there. Without
  // the VOLUME that bind mount is root 0755 and pwuser can't write it. The container test mounts a docker volume at
  // /tmp itself, which docker fills from the image with or without the VOLUME line, so only this test sees the line go.
  assert.match(dockerfile, /^RUN chown root:root \/tmp && chmod 1777 \/tmp$/m);
  assert.match(dockerfile, /^VOLUME \["\/tmp"\]$/m);
  assert.ok(dockerfile.indexOf('chmod 1777 /tmp') < dockerfile.indexOf('VOLUME ["/tmp"]'), 'build steps after a VOLUME line discard their changes to it');
});

test('the compose stack builds the image, runs it hardened and publishes no browser port', () => {
  const dev = read('docker-compose.dev.yml');
  const env = read('.env.example');
  // The browser service is `browser` (n8n's default endpoint is ws://browser:3000/).
  assert.match(service, /^ {4}build:\n {6}context: images\/browser\n {4}image: \$\{COMPOSE_PROJECT_NAME:-n8n-rpa\}\/rpa-browser:local$/m);
  // tini is the image's PID 1, the supervisor is the image's entrypoint and the gate is baked in.
  assert.doesNotMatch(service, /^\s+init:/m);
  assert.doesNotMatch(service, /^\s+(command|entrypoint|volumes):/m);
  assert.match(service, /^ {4}restart: unless-stopped\n {4}user: pwuser$/m);
  for (const line of ['security_opt: [no-new-privileges:true]', 'cap_drop: [ALL]', 'mem_limit: 4g', 'pids_limit: 1024']) {
    assert.match(service, new RegExp(`^ {4}${line.replace(/[[\]]/g, '\\$&')}$`, 'm'), line);
  }
  assert.doesNotMatch(service, /cap_add|privileged/);
  assert.match(service, /BROWSER_GATE_TOKEN: \$\{BROWSER_TOKEN:\?set BROWSER_TOKEN in \.env\}/);
  assert.match(service, /BROWSER_GATE_PORT: "3000"/);
  assert.match(service, /BROWSER_UPSTREAM_PORT: "3001"/);
  assert.match(compose, /"127\.0\.0\.1:\$\{RPA_SANDBOX_PORT:-8080\}:8080"/);
  assert.doesNotMatch(compose, /network_mode/);
  assert.doesNotMatch(compose, /3000:3000/);
  assert.match(dev, /"127\.0\.0\.1:\$\{RPA_BROWSER_PORT:-3000\}:3000"/);
  assert.match(env, /^# openssl rand -hex 32$/m);
  assert.match(env, /^BROWSER_TOKEN=$/m);
});

test('compose, the chart and the ECS module give the browser 1 GiB of memory per session at the gate\'s default', () => {
  // Past its memory limit the container is stopped, and every session in it ends at once: one rule everywhere.
  const sessions = Number(/intEnv\('BROWSER_GATE_MAX_SESSIONS', (\d+),/.exec(read('images/browser/gate/gate.mjs'))?.[1]);
  assert.equal(sessions, 4);
  assert.equal(Number(/^ {4}mem_limit: (\d+)g$/m.exec(service)?.[1]), sessions, 'docker-compose.yml');
  // The service keeps the gate's default count (its comment names the variable; no environment entry sets it).
  assert.doesNotMatch(service, /^\s+BROWSER_GATE_MAX_SESSIONS:/m);
  const values = read('deploy/helm/rpa-browser/values.yaml');
  assert.equal(Number(/^sessionsPerReplica: (\d+)$/m.exec(values)?.[1]), sessions, 'chart sessions');
  assert.match(values, new RegExp(`^resources:\\n(?: {2,}.*\\n)*? {2}limits:\\n {4}memory: ${sessions}Gi$`, 'm'), 'chart memory limit');
  const ecs = read('deploy/terraform/modules/aws-ecs-browser/variables.tf');
  const ecsDefault = (name) => Number(new RegExp(`^variable "${name}" \\{[^}]*?\\n {2}default {5}= (\\d+)$`, 'm').exec(ecs)?.[1]);
  assert.equal(ecsDefault('sessions_per_task'), sessions, 'ECS sessions');
  assert.equal(ecsDefault('memory'), sessions * 1024, 'ECS memory');
  // The operator page quotes the service and says the rule.
  const operator = read('docs/reference/operator.md');
  assert.match(operator, new RegExp(`^ {4}mem_limit: ${sessions}g$`, 'm'));
  assert.doesNotMatch(operator, /mem_limit: 2g/);
  assert.match(operator.replace(/\s+/g, ' '), /Give the browser 1 GiB of memory per session/);
});

test('the image installs the run-server at build time from an integrity-checked lockfile, never at start', () => {
  assert.doesNotMatch(service, /^\s+[^#\s][^\n]*\bnpx\b/m);
  assert.doesNotMatch(entrypoint, /^[^#\n]*\bnpx\b/m);
  // The image, the lockfile and the engine's playwright-core move together (docs/reference/operator.md: Version matching).
  const engine = JSON.parse(read('packages/engine/package.json')).dependencies['playwright-core'];
  assert.match(dockerfile, new RegExp(`^FROM mcr\\.microsoft\\.com/playwright:v${engine.replace(/\./g, '\\.')}@sha256:[0-9a-f]{64}$`, 'm'));
  assert.match(dockerfile, /npm ci --omit=dev --ignore-scripts/);
  const lock = JSON.parse(read('images/browser/server/package-lock.json'));
  for (const name of ['playwright', 'playwright-core']) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.equal(entry?.version, engine, name);
    assert.match(entry?.integrity ?? '', /^sha512-/, name);
  }
});
