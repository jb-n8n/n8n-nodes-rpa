// The repository's quickstart.sh against a fake docker on PATH (openssl is the real one): whether it runs the setup
// command depends on whether this run made n8n's data. It asks Compose for the project's name and Docker for that
// project's n8n_data volume before docker compose up. With a new volume, an owner account it did not make stops the
// script before the setup command; with a volume from before, an owner account is kept as it always was. The stack
// itself, end to end, is docker/test/quickstart-e2e.sh (n8n-compat.yml, job quickstart).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../../quickstart.sh', import.meta.url));

// One line per call in calls.log: the arguments, separated by \x1f. FAKE_VOLUME names the one volume that exists
// (none when empty); FAKE_OWNER is what n8n's owner step finds: made (it makes the owner) or exists (exit 3).
const FAKE_DOCKER = `#!/usr/bin/env bash
printf 'docker' >>"$FAKE_LOG"; printf '\\x1f%s' "$@" >>"$FAKE_LOG"; printf '\\n' >>"$FAKE_LOG"
all="$*"
case "$all" in
  "compose version" | "info" | "compose up --build -d") exit 0 ;;
  "compose config")
    if [ -n "\${FAKE_NO_NAME:-}" ]; then printf 'services:\\n  n8n:\\n    image: n8n\\n'; exit 0; fi
    printf 'name: %s\\nservices:\\n  n8n:\\n    image: n8n\\nvolumes:\\n  n8n_data:\\n    name: %s_n8n_data\\n' "\${COMPOSE_PROJECT_NAME:-n8n-rpa}" "\${COMPOSE_PROJECT_NAME:-n8n-rpa}" ;;
  "volume inspect "*) if [ -n "\${FAKE_VOLUME:-}" ] && [ "$3" = "$FAKE_VOLUME" ]; then echo '[{}]'; exit 0; fi; echo "Error: no such volume: $3" >&2; exit 1 ;;
  "compose exec -T n8n node -e "*) exit 0 ;;
  "compose exec -T -e RPA_OWNER_EMAIL n8n node --input-type=module -")
    cat >/dev/null
    case "\${FAKE_OWNER:-made}" in
      made) printf '# made by the fake\\nEmail:    %s\\nPassword: Rpa1-fake-password\\n' "$RPA_OWNER_EMAIL" ;;
      *) exit 3 ;;
    esac ;;
  "compose exec -e RPA_BROWSER_TOKEN n8n node "*) echo "setup ran" ;;
  *) echo "fake docker: unexpected $all" >&2; exit 1 ;;
esac
`;

/** quickstart.sh in a folder of its own, with a compose file there and the fake docker first on PATH. */
function run(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rpa-quickstart-'));
  try {
    const bin = join(dir, 'bin');
    const work = join(dir, 'checkout');
    mkdirSync(bin);
    mkdirSync(work);
    writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
    chmodSync(join(bin, 'docker'), 0o755);
    copyFileSync(SCRIPT, join(work, 'quickstart.sh'));
    writeFileSync(join(work, 'docker-compose.yml'), 'name: n8n-rpa\n');
    const log = join(dir, 'calls.log');
    writeFileSync(log, '');
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COMPOSE_|RPA_|DOCKER_)/.test(k)));
    const r = spawnSync('bash', [join(work, 'quickstart.sh')], {
      cwd: work, encoding: 'utf8', input: '', timeout: 30_000,
      env: { ...base, PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, ...env },
    });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\x1f').slice(1).join(' '));
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls, login: existsSync(join(work, 'n8n-owner-login.txt')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const at = (calls, prefix) => calls.findIndex((c) => c.startsWith(prefix));
const ranSetup = (r) => r.calls.some((c) => c.startsWith('compose exec -e RPA_BROWSER_TOKEN n8n node '));
const NOT_OURS = 'quickstart: n8n has an owner account that this script did not create';

test('with new n8n data, an owner account the script did not make stops it before the setup command', () => {
  const r = run({ FAKE_VOLUME: '', FAKE_OWNER: 'exists' });
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(NOT_OURS), r.stderr);
  assert.ok(r.stderr.includes('start over with docker compose down -v (it deletes this stack\'s data), then ./quickstart.sh'), r.stderr);
  assert.ok(!r.stdout.includes('nothing changed'), r.stdout);
  assert.equal(ranSetup(r), false, r.calls.join('\n'));
  assert.equal(r.login, false);
  // It asked about the project's n8n_data volume before docker compose up made it.
  assert.ok(at(r.calls, 'volume inspect n8n-rpa_n8n_data') >= 0, r.calls.join('\n'));
  assert.ok(at(r.calls, 'volume inspect n8n-rpa_n8n_data') < at(r.calls, 'compose up --build -d'), r.calls.join('\n'));
});

test('with n8n data from before, an owner account is kept and the setup command runs, as before', () => {
  const r = run({ FAKE_VOLUME: 'n8n-rpa_n8n_data', FAKE_OWNER: 'exists' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("n8n has an owner account already: nothing changed.\n"), r.stdout);
  assert.equal(ranSetup(r), true);
  assert.equal(r.login, false);
});

test('with new n8n data, the owner account the script makes is written to the login file and the setup command runs', () => {
  const r = run({ FAKE_VOLUME: '', FAKE_OWNER: 'made' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("Made n8n's owner account, owner@example.com."), r.stdout);
  assert.equal(r.login, true);
  assert.equal(ranSetup(r), true);
});

test('the volume it asks about is the one of the project Compose names (COMPOSE_PROJECT_NAME)', () => {
  const kept = run({ COMPOSE_PROJECT_NAME: 'my-rpa', FAKE_VOLUME: 'my-rpa_n8n_data', FAKE_OWNER: 'exists' });
  assert.equal(kept.status, 0, kept.stderr);
  assert.ok(kept.calls.includes('volume inspect my-rpa_n8n_data'), kept.calls.join('\n'));
  // Another project's volume does not count as this stack's data.
  const other = run({ COMPOSE_PROJECT_NAME: 'my-rpa', FAKE_VOLUME: 'n8n-rpa_n8n_data', FAKE_OWNER: 'exists' });
  assert.equal(other.status, 1, other.stderr);
  assert.ok(other.stderr.includes(NOT_OURS), other.stderr);
});

test('when Compose names no project, it stops before docker compose up', () => {
  const r = run({ FAKE_NO_NAME: '1' });
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes('docker compose config named no project for this folder'), r.stderr);
  assert.equal(at(r.calls, 'compose up'), -1, r.calls.join('\n'));
});
