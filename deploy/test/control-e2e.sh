#!/usr/bin/env bash
# End to end on Linux: a desktop run started from the RPA node in n8n goes through RPA Control to a machine and comes
# back. The queue-mode compose stack (docker-compose.yml, docker-compose.queue.yml, profile desktop) with
# deploy/test/control-e2e.compose.yml on top: n8n's main process and two workers with the RPA node, RPA Control and its
# database, and three fake Windows machines (deploy/test/fake-machine.mjs). RPA Control serves TLS itself, set up as
# .env.example says: RPA_CONTROL_HOST, and tls_cert.pem and tls_key.pem next to database_password in the secrets folder,
# from a private CA made here with .env.example's commands. Its one address, https://RPA_CONTROL_HOST:<port>, is what the
# machines dial, what RPA_CONTROL_PUBLIC_HOSTS holds and what n8n's credential names.
#
#   1. The stack is up; n8n reaches RPA Control at its one address, trusting the test CA.
#   2. The admin API makes an enrollment token for the pool and a client key scoped to it, bound to its address.
#   3. Three fake machines enroll with the token and connect: the admin API lists three online.
#   4. n8n gets an RPA Control credential and workflows (Run Steps, desktop steps, Through RPA Control), made with
#      n8n's own command line; one run on the pool goes through a worker and RPA Control to a machine and comes back
#      naming it.
#   5. Ten runs on the pool at once all finish, none busy; a machine killed is skipped by the runs after it; a run
#      waiting for a machine that is revoked during the wait fails with machine_revoked.
#
# Usage: deploy/test/control-e2e.sh   (needs docker with compose v2, node 22, curl and openssl)
# Settings (environment): RPA_E2E_PROJECT, the compose project name (default rpa-control-e2e); RPA_E2E_N8N_PORT and
# RPA_E2E_CONTROL_PORT, the ports published on 127.0.0.1 (default 41778, 41790); RPA_E2E_KEEP=1 leaves the stack
# running. Secrets (the encryption key, the database password, the admin key, the token, the client key, the owner's
# password) are made here, kept in files of a temporary folder and never printed; on GitHub Actions each is masked
# before it is used. On a failure the last lines of each container's log are printed (never an environment).
set -euo pipefail

project="${RPA_E2E_PROJECT:-rpa-control-e2e}"
n8n_port="${RPA_E2E_N8N_PORT:-41778}"
control_port="${RPA_E2E_CONTROL_PORT:-41790}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
here="$root/deploy/test"
base="http://127.0.0.1:$n8n_port"
# RPA Control's one address, for n8n's workers and the machines: RPA_CONTROL_HOST and the queue stack's port.
rpa_control_host="rpa-control.e2e.test"
control_host="$rpa_control_host:$control_port"
control_url="https://$control_host"
pool="e2e"
machines="e2e-machine-1 e2e-machine-2 e2e-machine-3"

for tool in docker node curl openssl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "control-e2e: $tool not found" >&2; exit 2; }
done

umask 077
work="$(mktemp -d "${TMPDIR:-/tmp}/rpa-control-e2e.XXXXXX")"
out="$work/out"
mkdir -p "$out" "$work/ca" "$work/machine" "$work/exports" "$work/secrets"
env_file="$work/env"
jar="$work/cookies"

compose() {
  docker compose --project-directory "$root" -p "$project" --env-file "$env_file" --profile desktop \
    -f "$root/docker-compose.yml" -f "$root/docker-compose.queue.yml" -f "$here/control-e2e.compose.yml" "$@"
}
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
# Masks a secret in the GitHub Actions log before anything uses it (the command line is not shown in the log).
mask() { if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "$1" ]; then printf '::add-mask::%s\n' "$1"; fi; }
# One field of a JSON answer in a file, as text ('' when it has none).
field() { node -e 'const j = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const v = j[process.argv[2]]; process.stdout.write(v === undefined || v === null ? "" : String(v))' "$1" "$2"; }
# RPA Control's admin command line, inside the control container, as an operator runs it; --json prints the answer.
admin() { compose exec -T control /opt/rpa-control/entrypoint.sh control "$@" --json; }
# Workers waiting for a machine (deploy/test/control-e2e-waiting.mjs, inside the control container).
waiting() { compose exec -T control node --input-type=module - <"$here/control-e2e-waiting.mjs"; }

pids=()
started=0
finish() {
  local status=$?
  set +e
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null; done
  if [ "$status" -ne 0 ] && [ "$started" = 1 ]; then
    echo "---- the containers" >&2
    compose ps -a >&2
    for service in $(compose config --services 2>/dev/null); do
      if [ -n "$(compose ps -a -q "$service" 2>/dev/null)" ]; then
        echo "---- $service: the last lines of its log" >&2
        compose logs --no-color --tail 60 "$service" >&2
      fi
    done
  fi
  if [ "${RPA_E2E_KEEP:-}" != 1 ] && [ "$started" = 1 ]; then compose down -v --remove-orphans >/dev/null 2>&1; fi
  rm -f "$env_file" "$jar" "$work/secrets/database_password" "$work/secrets/admin_key" "$work/machine/enroll_token" \
    "$work/secrets/tls_key.pem" "$work/ca/rpa-ca-key.pem" "$out/token.json" "$out/client-key.json"
  exit "$status"
}
trap finish EXIT
trap 'echo "control-e2e: failed at line $LINENO: $BASH_COMMAND" >&2' ERR

step "0. secrets, the test CA and RPA Control's certificate"
encryption_key="$(openssl rand -hex 32)"
mask "$encryption_key"
admin_expires="$(node -e 'process.stdout.write(new Date(Date.now() + 2 * 3600e3).toISOString())')"
printf 'COMPOSE_PROJECT_NAME=%s\nN8N_ENCRYPTION_KEY=%s\nBROWSER_TOKEN=%s\nRPA_QUEUE_N8N_PORT=%s\nRPA_QUEUE_CONTROL_PORT=%s\nRPA_EXPORTS_DIR=%s\nRPA_CONTROL_SECRETS_DIR=%s\nRPA_CONTROL_HOST=%s\nRPA_CONTROL_ADMIN_KEY_FILE=/run/secrets/rpa-control/admin_key\nRPA_CONTROL_ADMIN_KEY_EXPIRES=%s\nRPA_E2E_UID=%s\nRPA_E2E_GID=%s\nRPA_E2E_REPO=%s\nRPA_E2E_WORK=%s\n' \
  "$project" "$encryption_key" "$(openssl rand -hex 32)" "$n8n_port" "$control_port" "$work/exports" "$work/secrets" "$rpa_control_host" \
  "$admin_expires" "$(id -u)" "$(id -g)" "$root" "$work" >"$env_file"
unset encryption_key
# RPA Control's secrets folder, with .env.example's commands: read by the database's user and by RPA Control's (two users).
secrets="$work/secrets"
openssl rand -hex 32 | tr -d '\n' >"$secrets/database_password"
printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" >"$secrets/admin_key"
chmod 755 "$work" "$secrets"
chmod 644 "$secrets/database_password" "$secrets/admin_key"
mask "$(cat "$secrets/database_password")"
mask "$(cat "$secrets/admin_key")"
# The workers (uid 1000 in the n8n image) write the exports folder.
chmod 777 "$work/exports"
# A private CA and RPA Control's certificate for RPA_CONTROL_HOST, with .env.example's trial commands, for this run only.
# The CA's certificate is the one the machines and n8n's credential trust.
ca="$work/ca"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 -days 825 -subj "/CN=RPA trial CA" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -keyout "$ca/rpa-ca-key.pem" -out "$ca/rpa-ca.pem" 2>/dev/null
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 -subj "/CN=$rpa_control_host" -keyout "$secrets/tls_key.pem" -out "$ca/rpa.csr" 2>/dev/null
printf 'subjectAltName=DNS:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' "$rpa_control_host" >"$ca/rpa.ext"
openssl x509 -req -sha256 -days 397 -in "$ca/rpa.csr" -CA "$ca/rpa-ca.pem" -CAkey "$ca/rpa-ca-key.pem" -CAcreateserial -extfile "$ca/rpa.ext" -out "$secrets/tls_cert.pem" 2>/dev/null
chmod 644 "$secrets/tls_cert.pem" "$secrets/tls_key.pem"
cp "$ca/rpa-ca.pem" "$work/machine/ca.pem"
chmod 755 "$work/machine"
chmod 644 "$work/machine/ca.pem"
echo "made the secrets folder, a private CA and RPA Control's certificate for $rpa_control_host"

step "1. the queue-mode stack with the desktop profile"
started=1
compose build n8n control
compose up -d --no-build --wait --wait-timeout 420 n8n n8n-worker-1 n8n-worker-2 control \
  || fail "the stack did not come up healthy (n8n, its two workers, RPA Control, its database)"
for _ in $(seq 1 60); do
  curl -fsS "$base/healthz/readiness" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "$base/healthz/readiness" >/dev/null || fail "n8n did not get ready on $base"
# From n8n's container, at the address its credential names, trusting only the test CA (the name is checked).
RPA_E2E_CA="$(cat "$work/machine/ca.pem")" compose exec -T -e RPA_E2E_CA n8n node -e '
  require("node:https").get(process.argv[1] + "/healthz", { ca: process.env.RPA_E2E_CA }, (r) => {
    console.log(`n8n reaches RPA Control at ${process.argv[1]} over TLS ${r.socket.getProtocol()}: GET /healthz ${r.statusCode}`);
    process.exit(r.statusCode === 200 ? 0 : 1);
  }).on("error", (e) => { console.error(`n8n does not reach RPA Control at ${process.argv[1]}: ${e.code ?? e.message}`); process.exit(1); });
' "$control_url" || fail "n8n does not reach RPA Control at $control_url with the test CA"

step "2. the admin API: an enrollment token for pool $pool and a client key scoped to it"
admin token --pool "$pool" --uses 3 --hours 1 >"$out/token.json" || fail "the admin API made no enrollment token"
token="$(field "$out/token.json" token)"
mask "$token"
[ -n "$token" ] || fail "the admin API's answer has no token"
printf '%s' "$token" >"$work/machine/enroll_token"
unset token
admin key create --pools "$pool" --name n8n-e2e >"$out/client-key.json" || fail "the admin API made no client key"
client_key="$(field "$out/client-key.json" clientKey)"
mask "$client_key"
mask "${client_key%%@*}"
case "$client_key" in
  rpa_ck_*@"$control_host") echo "an enrollment token for pool $pool (3 uses), and a client key for pool $pool bound to $control_host" ;;
  *) fail "the admin API's client key is not bound to $control_host (rpa_ck_…@$control_host)" ;;
esac

step "3. three fake machines enroll and connect"
compose up -d --no-build --no-deps machine-1 machine-2 machine-3
online=0
for _ in $(seq 1 45); do
  admin machines >"$out/machines.json" || fail "the admin API lists no machines"
  online="$(node -e '
    const { machines } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(machines.filter((m) => m.online && m.status === "active" && m.pool === process.argv[2]).length));
  ' "$out/machines.json" "$pool")"
  [ "$online" = 3 ] && break
  sleep 2
done
node -e '
  for (const m of JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).machines) {
    console.log(`  ${m.name}: pool ${m.pool}, ${m.status}, ${m.online ? "online" : "offline"}${m.busy ? ", busy" : ""}`);
  }
' "$out/machines.json"
[ "$online" = 3 ] || fail "the admin API lists $online of 3 machines online in pool $pool after 90 s"

step "4. n8n: the RPA Control credential, the workflows, and one run through RPA Control"
# n8n's owner, through its own sign-up (as docker/test/n8n-compat.sh): the imports below go to the owner's project.
password="E2e-$(openssl rand -hex 12)-A1"
mask "$password"
body="$(EMAIL=owner@example.com PASSWORD="$password" node -e 'process.stdout.write(JSON.stringify({ email: process.env.EMAIL, firstName: "RPA", lastName: "Test", password: process.env.PASSWORD }))')"
curl -fsS -o /dev/null -c "$jar" -H 'content-type: application/json' -H 'browser-id: control-e2e' --data-binary @- "$base/rest/owner/setup" <<<"$body" \
  || fail "n8n's owner sign-up failed"
unset password body
RPA_E2E_CLIENT_KEY="$client_key" RPA_E2E_CA="$(cat "$work/machine/ca.pem")" RPA_E2E_CONTROL_URL="$control_url" \
  compose exec -T -e RPA_E2E_CLIENT_KEY -e RPA_E2E_CA -e RPA_E2E_CONTROL_URL n8n node --input-type=module - "$pool" e2e-machine-3 \
  <"$here/control-e2e-n8n.mjs" || fail "n8n did not take the credential and the workflows"
unset client_key
# The main process registers the published workflows' webhooks when it starts.
compose restart n8n
for _ in $(seq 1 60); do
  curl -fsS "$base/healthz/readiness" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "$base/healthz/readiness" >/dev/null || fail "n8n did not get ready again on $base"

# POST /webhook/<path> into <file>, its status into <file>.status. A 404 (the webhook is not registered yet) started
# nothing, so it is tried again for a minute; anything else is the run's answer.
run() {
  local path="$1" file="$2" code deadline=$((SECONDS + 60))
  while :; do
    code="$(curl -sS -o "$file" -w '%{http_code}' --max-time 400 -X POST -H 'content-type: application/json' --data '{}' "$base/webhook/$path" 2>/dev/null)" || code="${code:-000}"
    if [ "$code" != 404 ] || [ "$SECONDS" -ge "$deadline" ]; then break; fi
    sleep 2
  done
  printf '%s\n' "$code" >"$file.status"
}
any_machine='e2e-machine-[123]'
run rpa-e2e-pool "$out/one.json"
node "$here/control-e2e-check.mjs" ran "$any_machine" "$out/one.json"
echo "MVP: a desktop run from the RPA node went through RPA Control to a machine and came back"

step "5a. ten runs on the pool at once: all finish, none busy"
for i in $(seq 1 10); do
  run rpa-e2e-pool "$out/ten-$i.json" &
  pids+=("$!")
done
for pid in "${pids[@]}"; do wait "$pid"; done
pids=()
ten=()
for i in $(seq 1 10); do ten+=("$out/ten-$i.json"); done
node "$here/control-e2e-check.mjs" ran "$any_machine" "${ten[@]}"

step "5b. a machine killed is skipped"
compose kill machine-2
for i in $(seq 1 4); do
  run rpa-e2e-pool "$out/after-kill-$i.json" &
  pids+=("$!")
done
for pid in "${pids[@]}"; do wait "$pid"; done
pids=()
node "$here/control-e2e-check.mjs" ran 'e2e-machine-[13]' "$out"/after-kill-*.json

step "5c. a machine revoked while a run waits for it: machine_revoked"
run rpa-e2e-slow "$out/slow.json" &
pids+=("$!")
busy=false
for _ in $(seq 1 30); do
  admin machines >"$out/machines.json"
  busy="$(node -e 'process.stdout.write(String(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).machines.some((m) => m.name === "e2e-machine-3" && m.busy)))' "$out/machines.json")"
  [ "$busy" = true ] && break
  sleep 1
done
[ "$busy" = true ] || fail "e2e-machine-3 did not get busy with the slow run within 30 s"
run rpa-e2e-machine "$out/revoked.json" &
pids+=("$!")
waiting=0
for _ in $(seq 1 30); do
  waiting="$(waiting)"
  [ "$waiting" -ge 1 ] && break
  sleep 1
done
[ "$waiting" -ge 1 ] || fail "no run waited for e2e-machine-3 within 30 s"
admin revoke e2e-machine-3 >/dev/null || fail "the admin API did not revoke e2e-machine-3"
echo "revoked e2e-machine-3 while a run waited for it"
for pid in "${pids[@]}"; do wait "$pid"; done
pids=()
node "$here/control-e2e-check.mjs" refused machine_revoked "$out/revoked.json"

step "passed"
