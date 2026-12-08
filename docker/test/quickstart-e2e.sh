#!/usr/bin/env bash
# quickstart.sh end to end, run as a person runs it in a fresh checkout (.github/workflows/n8n-compat.yml, job
# quickstart). It checks that
#   1. ./quickstart.sh exits 0;
#   2. .env, which the check first writes at mode 644 with one setting of its own (as a person who sets a port first
#      does), is mode 600, still holds that setting, and holds BROWSER_TOKEN and N8N_ENCRYPTION_KEY once each, each 64
#      hex characters, and the two differ;
#   3. n8n-owner-login.txt is mode 600, and its password follows n8n's rules and is neither value of .env;
#   4. signing in to n8n with its email and password works (POST /rest/login, through the port the stack publishes),
#      as the owner;
#   5. the import form's address, which the setup command printed, answers;
#   6. neither .env value nor the password is in the script's output or in any log of the stack;
#   7. a second ./quickstart.sh exits 0, says that n8n has an owner account already, and leaves .env and the login file
#      byte for byte as they were, with no secret in its output or in the logs.
# At the end it tears the stack down with its volumes, and removes .env and the login file.
# It uses the stack's own project name and ports, so it refuses to start where .env, the login file or that stack is
# there already. It prints no secret: on GitHub Actions each one is masked before anything is printed, and every output
# it shows has them replaced by [hidden].
# Usage: docker/test/quickstart-e2e.sh   (from anywhere in the checkout). Needs docker with compose, openssl, node and
# curl; quickstart.sh itself needs only docker with compose and openssl.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
project="${COMPOSE_PROJECT_NAME:-n8n-rpa}"
login=n8n-owner-login.txt
token=""
key=""
password=""
started=0

fail() { echo "FAIL: $*" >&2; exit 1; }

if [ -e .env ] || [ -e "$login" ]; then
  echo "quickstart-e2e: run it in a fresh checkout: .env or $login is there already." >&2
  exit 2
fi
if [ -n "$(docker ps -a -q --filter "label=com.docker.compose.project=$project")" ] \
  || [ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$project")" ]; then
  echo "quickstart-e2e: the compose project $project has containers or volumes already: this check would delete them." >&2
  exit 2
fi

work="$(mktemp -d)"

# Text from standard input, with every secret this check knows replaced by [hidden].
hide() {
  local text s
  text="$(cat)"
  for s in "$token" "$key" "$password"; do
    if [ -n "$s" ]; then text="${text//"$s"/[hidden]}"; fi
  done
  printf '%s\n' "$text"
}

# Each secret, masked on GitHub Actions before anything prints it.
read_secrets() {
  token="$(sed -n 's/^BROWSER_TOKEN=//p' .env 2>/dev/null | tail -n 1 || true)"
  key="$(sed -n 's/^N8N_ENCRYPTION_KEY=//p' .env 2>/dev/null | tail -n 1 || true)"
  password="$(sed -n 's/^Password: //p' "$login" 2>/dev/null || true)"
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    for s in "$token" "$key" "$password"; do
      if [ -n "$s" ]; then printf '::add-mask::%s\n' "$s"; fi
    done
  fi
}

finish() {
  status=$?
  if [ "$started" = 1 ]; then
    if [ "$status" -ne 0 ]; then
      echo "--- n8n's log (last 80 lines, secrets hidden) ---" >&2
      docker compose logs --no-color --tail 80 n8n 2>&1 | hide >&2 || true
    fi
    # The values only fill in the compose file's required settings when .env is missing: down reads none of them.
    if [ -f .env ]; then
      docker compose down -v --remove-orphans >/dev/null 2>&1 || true
    else
      BROWSER_TOKEN=unused N8N_ENCRYPTION_KEY=unused docker compose down -v --remove-orphans >/dev/null 2>&1 || true
    fi
    rm -f .env "$login"
  fi
  rm -f "$work/first.log" "$work/second.log" "$work/stack.log"
  rmdir "$work" 2>/dev/null || true
  exit "$status"
}
trap finish EXIT
trap 'echo "quickstart-e2e: failed at line $LINENO: $BASH_COMMAND" >&2' ERR

mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

# Neither .env value nor the password is in the file $1 (a log), whose name for the message is $2.
no_secret_in() {
  local s name
  for name in BROWSER_TOKEN N8N_ENCRYPTION_KEY password; do
    case "$name" in
      BROWSER_TOKEN) s="$token" ;;
      N8N_ENCRYPTION_KEY) s="$key" ;;
      password) s="$password" ;;
    esac
    if grep -qF -- "$s" "$1"; then fail "$2 holds the $name"; fi
  done
}

echo "== quickstart.sh, first run, over a .env of mode 644 that holds one setting"
started=1
seed='RPA_EXPORTS_DIR=./exports'
printf '%s\n' "$seed" >.env
chmod 644 .env
status=0
./quickstart.sh </dev/null >"$work/first.log" 2>&1 || status=$?
read_secrets
echo "--- its output (last 40 lines, secrets hidden) ---"
tail -n 40 "$work/first.log" | hide
[ "$status" -eq 0 ] || fail "quickstart.sh exited $status"

echo "== .env"
[ "$(mode .env)" = 600 ] || fail ".env is mode $(mode .env), not 600"
grep -qx -- "$seed" .env || fail ".env no longer holds the setting it had before: $seed"
for name in BROWSER_TOKEN N8N_ENCRYPTION_KEY; do
  [ "$(grep -c "^$name=" .env)" -eq 1 ] || fail ".env does not hold exactly one $name line"
done
[[ "$token" =~ ^[0-9a-f]{64}$ ]] || fail "BROWSER_TOKEN is not 64 hex characters"
[[ "$key" =~ ^[0-9a-f]{64}$ ]] || fail "N8N_ENCRYPTION_KEY is not 64 hex characters"
[ "$token" != "$key" ] || fail "BROWSER_TOKEN and N8N_ENCRYPTION_KEY are the same value"
echo "BROWSER_TOKEN and N8N_ENCRYPTION_KEY: 64 hex characters each, two different values, added to the setting .env had, in a file now of mode 600"

echo "== $login"
[ "$(mode "$login")" = 600 ] || fail "$login is mode $(mode "$login"), not 600"
email="$(sed -n 's/^Email: *//p' "$login")"
[ "$email" = owner@example.com ] || fail "$login names the email '$email', not owner@example.com"
[ -n "$password" ] || fail "$login holds no password"
[ "${#password}" -ge 8 ] && [ "${#password}" -le 64 ] || fail "the password is ${#password} characters, not 8 to 64"
[[ "$password" =~ [0-9] ]] && [[ "$password" =~ [A-Z] ]] || fail "the password has no digit or no upper-case letter"
[ "$password" != "$token" ] && [ "$password" != "$key" ] || fail "the password is a value of .env"
case "$token$key" in *"$password"*) fail "the password is part of a value of .env" ;; esac
grep -q "^Made n8n's owner account, owner@example.com. Its email and password are in $root/$login.\$" "$work/first.log" \
  || fail "quickstart.sh did not say where the owner's login is"
echo "$login: mode 600, $email, a password of ${#password} characters that is neither value of .env"

echo "== Sign in to n8n with the login file"
# The file goes to node on standard input: the password is on no command line and in no environment variable.
# shellcheck disable=SC2016 # JavaScript, not shell: its template literals are not shell expansions
node -e '
  let s = "";
  process.stdin.on("data", (c) => { s += c; }).on("end", async () => {
    const field = (name) => (new RegExp(`^${name}: *(.+)$`, "m").exec(s) || [])[1];
    const res = await fetch(`${process.argv[1]}rest/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "browser-id": "quickstart-e2e" },
      body: JSON.stringify({ emailOrLdapLoginId: field("Email"), password: field("Password") }),
    });
    let body = {};
    try { body = JSON.parse(await res.text()); } catch {}
    if (!res.ok) { console.error(`FAIL: signing in answered HTTP ${res.status}: ${String(body.message ?? "").slice(0, 200)}`); process.exit(1); }
    const user = body.data ?? {};
    if (user.email !== field("Email")) { console.error("FAIL: signing in gave another user"); process.exit(1); }
    if (user.role !== "global:owner") { console.error(`FAIL: the user is ${user.role}, not the owner`); process.exit(1); }
    console.log(`signed in to n8n as ${user.email}, ${user.role}`);
  });
' "http://127.0.0.1:5678/" <"$login"

echo "== The import form"
form="$(grep -E '^  Address: +http' "$work/first.log" | tail -n 1 | awk '{ print $2 }' | tr -d '\r')"
[ -n "$form" ] || fail "the setup command printed no Address line"
code=000
for _ in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$form" || true)"
  [ "$code" = 000 ] || [ "$code" = 404 ] || break
  sleep 2
done
[ "$code" != 000 ] && [ "$code" != 404 ] && [ "$code" -lt 500 ] || fail "the import form $form answered $code"
echo "the import form $form answers $code"

echo "== No secret in the output or the logs"
no_secret_in "$work/first.log" "the output of quickstart.sh"
docker compose logs --no-color >"$work/stack.log" 2>&1 || true
no_secret_in "$work/stack.log" "a log of the stack"
echo "neither .env value nor the password is in the output of quickstart.sh or in any log of the stack"

echo "== quickstart.sh, second run"
env_sum="$(sha256sum .env | cut -d ' ' -f 1)"
login_sum="$(sha256sum "$login" | cut -d ' ' -f 1)"
status=0
./quickstart.sh </dev/null >"$work/second.log" 2>&1 || status=$?
echo "--- its output (last 40 lines, secrets hidden) ---"
tail -n 40 "$work/second.log" | hide
[ "$status" -eq 0 ] || fail "the second quickstart.sh exited $status"
grep -qx "n8n has an owner account already: nothing changed." "$work/second.log" || fail "the second run did not say that n8n has an owner account"
grep -qx ".env: BROWSER_TOKEN is set, kept as it is." "$work/second.log" || fail "the second run did not keep BROWSER_TOKEN"
grep -qx ".env: N8N_ENCRYPTION_KEY is set, kept as it is." "$work/second.log" || fail "the second run did not keep N8N_ENCRYPTION_KEY"
[ "$(sha256sum .env | cut -d ' ' -f 1)" = "$env_sum" ] || fail "the second run changed .env"
[ "$(sha256sum "$login" | cut -d ' ' -f 1)" = "$login_sum" ] || fail "the second run changed $login"
no_secret_in "$work/second.log" "the output of the second quickstart.sh"
docker compose logs --no-color >"$work/stack.log" 2>&1 || true
no_secret_in "$work/stack.log" "a log of the stack after the second run"
echo "the second run kept .env and $login byte for byte, said that the owner account exists, and printed no secret"

echo "== quickstart.sh: passed"
