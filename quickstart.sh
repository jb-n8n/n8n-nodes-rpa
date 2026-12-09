#!/usr/bin/env bash
# The first run of the compose stack in this checkout, in one command: it writes .env, starts the stack, creates n8n's
# owner account and runs the setup command that makes the import form. Safe to run again: it keeps every value that is
# in .env, and an n8n that has an owner account keeps it. ./quickstart.sh --help says what it does.
# Needs Docker with Compose, and openssl. Runs with macOS's bash 3.2 and on Linux.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./quickstart.sh

Starts the compose stack of RPA for n8n in this folder, the first time and any time after:

  1. Writes BROWSER_TOKEN to .env when .env has none yet: a random value, the password n8n
     uses to reach the browser. A value that is in .env already is never changed. When it
     writes the value, it makes .env readable by you only.
  2. Runs docker compose up --build -d and waits until n8n is ready.
  3. Creates n8n's owner account when n8n has none yet, with a random password of its own.
     Its email and password go to n8n-owner-login.txt, which only you can read. When this
     run started n8n with new data and n8n has an owner account all the same, someone else
     made it in the seconds before: the script stops there, without the setup command, and
     says how to start over.
  4. Runs the setup command, which makes the import form and the sample site's sign-in.

Setting: RPA_OWNER_EMAIL, the owner account's email (default owner@example.com).
Needs Docker with Compose, and openssl.
EOF
}

case "${1:-}" in
  -h | --help) usage; exit 0 ;;
  '') ;;
  *) echo "quickstart: unknown argument: $1 (./quickstart.sh --help says what it does)" >&2; exit 2 ;;
esac
[ $# -le 1 ] || { echo "quickstart: it takes no arguments (./quickstart.sh --help says what it does)" >&2; exit 2; }

say() { printf '%s\n' "$*"; }
fail() { printf 'quickstart: %s\n' "$*" >&2; exit 1; }

# Every file this script writes is readable by you only: .env and the owner's login hold secrets.
umask 077
cd "$(dirname "$0")"
[ -f docker-compose.yml ] || fail "docker-compose.yml is not in $PWD: run quickstart.sh from a checkout of the repository."

# 1. What the host needs.
command -v docker >/dev/null 2>&1 || fail "Docker is not installed: there is no docker command."
docker compose version >/dev/null 2>&1 || fail "Docker Compose is not installed: docker compose does not run."
command -v openssl >/dev/null 2>&1 || fail "openssl is not installed: there is no openssl command."
docker info >/dev/null 2>&1 || fail "Docker does not answer: start Docker, then run ./quickstart.sh again."

# 2. .env: the browser token.
login=n8n-owner-login.txt
tmp=""
trap 'if [ -n "$tmp" ]; then rm -f "$tmp"; fi' EXIT
trap 'exit 130' INT TERM

# Is there a line NAME=<value> in .env? An empty NAME= line, as in .env.example, does not count.
has_value() { [ -f .env ] && grep -Eq "^$1=[\"']?[^\"'[:space:]]" .env; }

# The value of NAME in .env: the last NAME= line, as Compose reads it.
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }

# Adds NAME=VALUE at the end of .env (VALUE: 64 hex characters), drops an empty NAME= line if there is one, and makes
# .env readable by you only.
put() {
  case "$2" in *[!0-9a-f]*) fail "openssl rand gave no value for $1." ;; esac
  [ "${#2}" -eq 64 ] || fail "openssl rand gave no value for $1."
  if [ -f .env ] && grep -Eq "^$1=[\"']{0,2}[[:space:]]*\$" .env; then
    tmp=.env.quickstart
    grep -Ev "^$1=[\"']{0,2}[[:space:]]*\$" .env >"$tmp" || true
    mv "$tmp" .env
    tmp=""
  fi
  if [ -s .env ] && [ -n "$(tail -c 1 .env)" ]; then printf '\n' >>.env; fi
  printf '%s=%s\n' "$1" "$2" >>.env
  # A .env written by hand before, such as one with only a port in it, may be readable by others: now it holds a secret.
  chmod 600 .env
  say ".env: wrote $1, a new random value."
}

say "== .env"
if has_value BROWSER_TOKEN; then
  say ".env: BROWSER_TOKEN is set, kept as it is."
else
  # BROWSER_TOKEN: the password n8n uses to reach the browser. 32 random bytes from this openssl call, for this alone.
  put BROWSER_TOKEN "$(openssl rand -hex 32)"
fi

# 3. The stack. First, whether n8n's data is there already: Compose names n8n's volume <project>_n8n_data (the
# compose file gives it no name of its own), the project being the name docker compose config resolves
# (COMPOSE_PROJECT_NAME from the environment or .env, else the compose file's name). No volume yet: this run makes
# n8n's data, so any owner account n8n has by step 5 is one this script did not make.
project="$(docker compose config 2>/dev/null | sed -n 's/^name: *//p' | tr -d "\"'")" || project=""
case "$project" in
  '' | *[!a-z0-9_-]*) fail "docker compose config named no project for this folder: run docker compose config to see why." ;;
esac
if docker volume inspect "${project}_n8n_data" >/dev/null 2>&1; then new_data=0; else new_data=1; fi

say "== docker compose up --build -d (the first build takes a few minutes)"
docker compose up --build -d

# 4. Wait until n8n is ready, asked inside its own container: this works whatever port or address n8n is published on.
say "== Waiting until n8n is ready"
ready() {
  docker compose exec -T n8n node -e '
    fetch("http://127.0.0.1:5678/healthz/readiness", { signal: AbortSignal.timeout(5000) })
      .then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));' >/dev/null 2>&1
}
limit=300
start=$SECONDS
until ready; do
  [ $((SECONDS - start)) -lt "$limit" ] || fail "n8n was not ready after $limit s. Read why with: docker compose logs n8n"
  sleep 3
done
say "n8n is ready."

# 5. n8n's owner account. One node process inside n8n's container asks n8n whether it has an owner (its settings say
# showSetupOnFirstLoad until one exists), makes a random password, creates the owner through n8n's own first-run
# endpoint and prints the login lines alone. They go straight into a temporary file in this folder, readable by you
# only, which becomes n8n-owner-login.txt once it is complete. The password is on no command line, in no environment
# variable, in no output and in no log. Exit 3: n8n has an owner account already.
say "== n8n's owner account"
owner_email="${RPA_OWNER_EMAIL:-owner@example.com}"
tmp="$(mktemp "$login.XXXXXX")"
status=0
RPA_OWNER_EMAIL="$owner_email" docker compose exec -T -e RPA_OWNER_EMAIL n8n node --input-type=module - <<'JS' >"$tmp" || status=$?
import { randomBytes } from 'node:crypto';

const base = 'http://127.0.0.1:5678';
const email = process.env.RPA_OWNER_EMAIL;
const fail = (message) => {
  process.stderr.write(`quickstart: ${message}\n`);
  process.exit(1);
};
const call = async (path, init = {}) => {
  try {
    return await fetch(base + path, { ...init, signal: AbortSignal.timeout(30000) });
  } catch (e) {
    fail(`n8n did not answer ${path}: ${e.message}`);
  }
};

const settings = await call('/rest/settings');
if (!settings.ok) fail(`n8n's settings answered HTTP ${settings.status}`);
const users = (await settings.json())?.data?.userManagement;
if (typeof users?.showSetupOnFirstLoad !== 'boolean') fail("n8n's settings do not say whether it has an owner account");
if (!users.showSetupOnFirstLoad) process.exit(3);

// This account's own password: 48 random bytes, made here, from no other secret. n8n takes 8 to 64 characters (at
// least its passwordMinLength) with a digit and an upper-case letter: "Rpa1-" holds both, whatever the random part is.
const length = Math.min(64, Math.max(40, Number(users.passwordMinLength) || 0));
const password = `Rpa1-${randomBytes(48).toString('base64url')}`.slice(0, length);
const answer = await call('/rest/owner/setup', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'browser-id': 'quickstart' },
  body: JSON.stringify({ email, firstName: 'n8n', lastName: 'Owner', password }),
});
if (!answer.ok) {
  const text = (await answer.text()).replaceAll(password, '[password]').slice(0, 300);
  // Another run made the owner in the meantime: n8n refuses a second one.
  if (answer.status === 400 && /already set ?up/i.test(text)) process.exit(3);
  fail(`n8n did not create the owner account (HTTP ${answer.status}): ${text}`);
}
process.stdout.write(`# n8n's owner account, made by quickstart.sh. Keep this file to yourself.\nEmail:    ${email}\nPassword: ${password}\n`);
JS
case "$status" in
  0)
    grep -q '^Password: ' "$tmp" || fail "n8n made the owner account, but its login did not reach $login. Start over with docker compose down -v (it deletes the stack's data), then ./quickstart.sh."
    mv "$tmp" "$login"
    tmp=""
    say "Made n8n's owner account, $owner_email. Its email and password are in $PWD/$login."
    ;;
  3)
    rm -f "$tmp"
    tmp=""
    if [ "$new_data" = 1 ]; then
      fail "n8n has an owner account that this script did not create: this run started n8n with new data, and the account was made before the script could make it. The setup command did not run. Unless you created that account yourself just now, remove it: start over with docker compose down -v (it deletes this stack's data), then ./quickstart.sh. If you created it yourself, run ./quickstart.sh again."
    fi
    say "n8n has an owner account already: nothing changed."
    ;;
  *) fail "could not create n8n's owner account (see above). Read n8n's log with: docker compose logs n8n" ;;
esac

# 6. The setup command, as the browser bot guide runs it: the browser token goes from .env (its last BROWSER_TOKEN line,
# the one Compose reads) into the environment of this one command only.
say "== The setup command"
RPA_BROWSER_TOKEN="$(env_value BROWSER_TOKEN)" docker compose exec -e RPA_BROWSER_TOKEN n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --browser-url ws://browser:3000/ --sample-site \
  || fail "the setup command failed (see above). Run ./quickstart.sh again, or read n8n's log with: docker compose logs n8n"

# 7. Where things are. Compose reads these settings from the environment first, then from .env.
port="${RPA_N8N_PORT:-$(env_value RPA_N8N_PORT)}"
address="${RPA_N8N_PUBLIC_URL:-$(env_value RPA_N8N_PUBLIC_URL)}"
[ -n "$address" ] || address="http://localhost:${port:-5678}/"
if [ -f "$login" ]; then owner="$PWD/$login"; else owner="the owner account this n8n had already"; fi

say ""
say "The stack runs."
say "  n8n:          $address"
say "  Owner login:  $owner"
say "Next: open the import form at the Address the setup command printed above, sign in with the owner login,"
say "upload docs/samples/sandbox-line-items.steps.json, read the steps and choose Approve and sign."
