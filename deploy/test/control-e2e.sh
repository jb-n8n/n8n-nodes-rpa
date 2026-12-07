#!/usr/bin/env bash
# End to end on Linux: a desktop run started from the RPA node in n8n goes through RPA Control to a machine and comes
# back, and keeps going when the RPA Control replica that relays it is lost. The queue-mode compose stack
# (docker-compose.yml, docker-compose.queue.yml, profile control) with deploy/test/control-e2e.compose.yml on top: n8n's
# main process and two workers with the RPA node, RPA Control as two replicas (one leads, by the lease in their shared
# database) behind a TCP load balancer (deploy/test/control-e2e-haproxy.cfg), its database, and three fake Windows
# machines (deploy/test/fake-machine.mjs) that speak the resumable data channel. RPA Control serves TLS itself, set up
# as .env.example says: RPA_CONTROL_HOST, and tls_cert.pem and tls_key.pem next to database_password in the secrets
# folder, from a private CA made here with the trial commands of docs/install/rpa-control.md (step 2). Its one address,
# https://RPA_CONTROL_HOST:<port>, the balancer's, is what the machines dial, what RPA_CONTROL_PUBLIC_HOSTS holds and
# what n8n's credential names.
#
#   1. The stack is up; n8n reaches RPA Control at its one address, trusting the test CA.
#   2. The admin API makes an enrollment token for the pool and a client key scoped to it, bound to its address.
#   3. Three fake machines enroll with the token and connect: the admin API lists three online. e2e-machine-1 enrolls
#      ten times first, by the protocol's rule alone: ten of ten through the balancer, some sent again after 503 not_leader.
#   4. n8n gets an RPA Control credential and workflows (Run Steps, desktop steps, Through RPA Control), made with
#      n8n's own command line; one run on the pool goes through a worker and RPA Control to a machine and comes back
#      naming it.
#   5. Ten runs on the pool at once all finish, none busy; a machine killed is skipped by the runs after it; a run
#      waiting for a machine that is revoked during the wait fails with machine_revoked.
#   6. A long run (LONG_STEPS steps of about a second on e2e-machine-1) survives, each time: (a) `docker kill` of the
#      replica that leads; (b) `docker network disconnect` of the leader from the database, where the old leader must
#      stop leading before the other starts; (c) a rolling update of both replicas, the leader first each time: it is
#      stopped, the other leads, and it is started again before the next is stopped. Each
#      run finishes with its normal result, every step ran exactly once on the machine, and the machine's and the
#      worker's connections are back within 30 s (deploy/test/control-e2e-failover.mjs measures and checks).
#
# Usage: deploy/test/control-e2e.sh   (needs docker with compose v2, node 22, curl, openssl, and sudo without a password
# to give the secret files to the containers' users)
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
# The machine the long runs of step 6 go to (the one steps 5b and 5c leave online), and their number of steps.
long_machine="e2e-machine-1"
long_steps=60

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
  docker compose --project-directory "$root" -p "$project" --env-file "$env_file" --profile control \
    -f "$root/docker-compose.yml" -f "$root/docker-compose.queue.yml" -f "$here/control-e2e.compose.yml" "$@"
}
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
# Masks a secret in the GitHub Actions log before anything uses it (the command line is not shown in the log).
mask() { if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "$1" ]; then printf '::add-mask::%s\n' "$1"; fi; }
# One field of a JSON answer in a file, as text ('' when it has none).
field() { node -e 'const j = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const v = j[process.argv[2]]; process.stdout.write(v === undefined || v === null ? "" : String(v))' "$1" "$2"; }
# One number from /metrics of replica <index> (deploy/test/control-e2e-waiting.mjs, inside that control container).
metric() { compose exec -T --index "$1" control node --input-type=module - "$2" <"$here/control-e2e-waiting.mjs"; }
# The replica that leads (1 or 2), by rpa_control_leader on each; waits up to 30 s for one. Both at once fails the test.
leader() {
  local i n found deadline=$((SECONDS + 30))
  while :; do
    found=""
    for i in 1 2; do
      n="$(metric "$i" rpa_control_leader 2>/dev/null)" || n=0
      if [ "$n" = 1 ]; then found="$found$i"; fi
    done
    case "$found" in
      1 | 2) printf '%s' "$found"; return 0 ;;
      12) fail "both replicas of RPA Control say they lead" ;;
    esac
    [ "$SECONDS" -lt "$deadline" ] || fail "no replica of RPA Control leads after 30 s"
    sleep 1
  done
}
# RPA Control's admin command line, inside the control container that leads, as an operator runs it; --json prints the
# answer. (The admin listener stays on each container's loopback here, so a replica that does not lead cannot pass the
# request on to the leader.)
admin() {
  local lead
  lead="$(leader)"
  compose exec -T --index "$lead" control /opt/rpa-control/entrypoint.sh control "$@" --json
}
# Workers waiting for a machine: the leader's count.
waiting() {
  local lead
  lead="$(leader)"
  metric "$lead" rpa_control_runs_waiting
}
# The container of replica <index>.
replica() { printf '%s-control-%s' "$project" "$1"; }
# Milliseconds since the epoch, on the clock the containers share.
now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }
# Waits until replica <index> is healthy again (its image's health command, which sends the health token), for up to 90 s.
wait_healthy() {
  local status
  for _ in $(seq 1 90); do
    status="$(docker inspect -f '{{.State.Health.Status}}' "$(replica "$1")" 2>/dev/null)" || status=""
    [ "$status" = healthy ] && return 0
    sleep 1
  done
  fail "replica $1 of RPA Control is not healthy again after 90 s (last: ${status:-no answer})"
}
# The long-run machine's log (each line with the time Docker received it: the host's clock), and each replica's, into
# files for control-e2e-failover.mjs.
save_logs() {
  compose logs --no-color --no-log-prefix --timestamps machine-1 >"$out/machine-1.log" 2>/dev/null
  docker logs "$(replica 1)" >"$out/control-1.log" 2>&1
  docker logs "$(replica 2)" >"$out/control-2.log" 2>&1
}
# How many times the long-run machine's runner has run step long-<n> so far.
step_count() { compose logs --no-color --no-log-prefix machine-1 2>/dev/null | grep -c " step long-$(printf '%02d' "$1") run " || true; }
# The number of the last long-* step the long-run machine's runner has run.
last_step() { compose logs --no-color --no-log-prefix machine-1 2>/dev/null | grep -o " step long-[0-9]* run " | tail -n 1 | tr -dc '0-9' | sed 's/^0//'; }
# Waits until the long-run machine's runner has run step long-<n> of the run just started (once more than <before>).
wait_step() {
  for _ in $(seq 1 180); do
    [ "$(step_count "$1")" -gt "$2" ] && return 0
    sleep 0.5
  done
  fail "the long run did not reach step $1 on $long_machine within 90 s"
}
# Waits up to 60 s for the machine's leg and the run's data channel to be back after <t0>, then checks that each came
# back within 30 s of it (control-e2e-failover.mjs back; exit 3 there means not yet).
connections_back() {
  local status
  for _ in $(seq 1 120); do
    save_logs
    status=0
    node "$here/control-e2e-failover.mjs" back "$1" "$out/machine-1.log" || status=$?
    [ "$status" = 3 ] || return "$status"
    sleep 0.5
  done
  fail "60 s after $2, the machine's leg or the run's data channel was still not back (or the run had ended before it)"
}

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
  rm -f "$env_file" "$jar" "$work/secrets/database_password" "$work/secrets/postgres_password" "$work/secrets/admin_key" "$work/secrets/metrics_token" "$work/machine/enroll_token" \
    "$work/secrets/tls_key.pem" "$work/ca/rpa-ca-key.pem" "$out/token.json" "$out/client-key.json"
  exit "$status"
}
trap finish EXIT
trap 'echo "control-e2e: failed at line $LINENO: $BASH_COMMAND" >&2' ERR

step "0. secrets, the test CA and RPA Control's certificate"
encryption_key="$(openssl rand -hex 32)"
mask "$encryption_key"
admin_expires="$(node -e 'process.stdout.write(new Date(Date.now() + 2 * 3600e3).toISOString())')"
printf 'COMPOSE_PROJECT_NAME=%s\nN8N_ENCRYPTION_KEY=%s\nBROWSER_TOKEN=%s\nRPA_QUEUE_N8N_PORT=%s\nRPA_QUEUE_CONTROL_PORT=%s\nRPA_EXPORTS_DIR=%s\nRPA_CONTROL_SECRETS_DIR=%s\nRPA_CONTROL_HOST=%s\nRPA_CONTROL_ADMIN_KEY_FILE=/run/secrets/rpa-control/admin_key\nRPA_CONTROL_ADMIN_KEY_EXPIRES=%s\nRPA_CONTROL_METRICS_TOKEN_FILE=/run/secrets/rpa-control/metrics_token\nRPA_E2E_UID=%s\nRPA_E2E_GID=%s\nRPA_E2E_REPO=%s\nRPA_E2E_WORK=%s\n' \
  "$project" "$encryption_key" "$(openssl rand -hex 32)" "$n8n_port" "$control_port" "$work/exports" "$work/secrets" "$rpa_control_host" \
  "$admin_expires" "$(id -u)" "$(id -g)" "$root" "$work" >"$env_file"
unset encryption_key
# RPA Control's secrets folder, as docs/install/rpa-control.md (step 2) makes it: each secret file mode 600 and owned by
# the user of the one container that reads it, postgres_password by the database's (70), the rest by RPA Control's (1000).
secrets="$work/secrets"
openssl rand -hex 32 | tr -d '\n' >"$secrets/database_password"
cp "$secrets/database_password" "$secrets/postgres_password"
printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" >"$secrets/admin_key"
# The token /metrics asks for (control-e2e-waiting.mjs reads it inside the container), made for this run only.
printf 'rpa_mt_%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" >"$secrets/metrics_token"
chmod 755 "$work" "$secrets"
chmod 600 "$secrets/database_password" "$secrets/postgres_password" "$secrets/admin_key" "$secrets/metrics_token"
mask "$(cat "$secrets/database_password")"
mask "$(cat "$secrets/admin_key")"
mask "$(head -n 1 "$secrets/metrics_token")"
# The workers (uid 1000 in the n8n image) write the exports folder.
chmod 777 "$work/exports"
# A private CA and RPA Control's certificate for RPA_CONTROL_HOST, with the trial commands of docs/install/rpa-control.md
# (step 2), for this run only.
# The CA's certificate is the one the machines and n8n's credential trust.
ca="$work/ca"
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=RPA trial CA" -addext basicConstraints=critical,CA:TRUE -keyout "$ca/rpa-ca-key.pem" -out "$ca/rpa-ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$rpa_control_host" -keyout "$secrets/tls_key.pem" -out "$ca/rpa.csr" 2>/dev/null
printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$rpa_control_host" >"$ca/rpa.ext"
openssl x509 -req -in "$ca/rpa.csr" -CA "$ca/rpa-ca.pem" -CAkey "$ca/rpa-ca-key.pem" -CAcreateserial -days 365 -extfile "$ca/rpa.ext" -out "$secrets/tls_cert.pem" 2>/dev/null
chmod 644 "$secrets/tls_cert.pem"
chmod 600 "$secrets/tls_key.pem"
# The owners last: once given away, the files are no longer readable here. sudo -n: the runner's sudo needs no password.
sudo -n chown 70 "$secrets/postgres_password"
if [ "$(id -u)" != 1000 ]; then
  sudo -n chown 1000 "$secrets/database_password" "$secrets/admin_key" "$secrets/metrics_token" "$secrets/tls_key.pem"
fi
cp "$ca/rpa-ca.pem" "$work/machine/ca.pem"
chmod 755 "$work/machine"
chmod 644 "$work/machine/ca.pem"
echo "made the secrets folder, a private CA and RPA Control's certificate for $rpa_control_host"

step "1. the queue-mode stack with the control profile, RPA Control as two replicas behind a load balancer"
started=1
compose build n8n control
compose up -d --no-build --wait --wait-timeout 420 --scale control=2 n8n n8n-worker-1 n8n-worker-2 control control-lb \
  || fail "the stack did not come up healthy (n8n, its two workers, RPA Control's two replicas, its database, the balancer)"
for _ in $(seq 1 60); do
  curl -fsS "$base/healthz/readiness" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "$base/healthz/readiness" >/dev/null || fail "n8n did not get ready on $base"
# From n8n's container, at the address its credential names, trusting only the test CA (the name is checked). The
# balancer takes a replica in after two health checks a second apart, so this is tried for up to 30 s. /healthz answers
# a request without the health token with 401 and WWW-Authenticate: Bearer, the same in every state: that refusal says
# RPA Control answers through this route, and nothing more. Any other answer fails, a 200 above all.
reach() {
  RPA_E2E_CA="$(cat "$work/machine/ca.pem")" compose exec -T -e RPA_E2E_CA n8n node -e '
    require("node:https").get(process.argv[1] + "/healthz", { ca: process.env.RPA_E2E_CA }, (r) => {
      r.resume();
      console.log(`n8n reaches RPA Control at ${process.argv[1]} over TLS ${r.socket.getProtocol()}: GET /healthz without a credential ${r.statusCode}`);
      process.exit(r.statusCode === 401 && /^Bearer\b/.test(r.headers["www-authenticate"] ?? "") ? 0 : 1);
    }).on("error", (e) => { console.error(`n8n does not reach RPA Control at ${process.argv[1]} yet: ${e.code ?? e.message}`); process.exit(1); });
  ' "$control_url"
}
reached=0
for _ in $(seq 1 30); do
  if reach; then reached=1; break; fi
  sleep 1
done
[ "$reached" = 1 ] || fail "n8n does not reach RPA Control at $control_url with the test CA"
lead="$(leader)"
echo "replica $lead of RPA Control leads"

step "2. the admin API: an enrollment token for pool $pool and a client key scoped to it"
admin token --pool "$pool" --uses 12 --hours 1 >"$out/token.json" || fail "the admin API made no enrollment token"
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
  rpa_ck_*@"$control_host") echo "an enrollment token for pool $pool (12 uses: machine-1 enrolls ten times), and a client key for pool $pool bound to $control_host" ;;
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
# machine-1 enrolled ten times through the balancer before it connected, each a new connection that the balancer sends
# to either replica: only the protocol's rule (503 not_leader, sent again) brought each to the leader.
enrolled="$(compose logs --no-color --no-log-prefix machine-1 2>/dev/null | grep -o 'enrollments: [0-9]* of [0-9]* succeeded, [0-9]* answer(s) 503 not_leader sent again' | tail -n 1)"
echo "$long_machine: ${enrolled:-no enrollment count}"
case "$enrolled" in
  "enrollments: 10 of 10 succeeded, 0 answer"*) fail "no enrollment of the ten reached the replica that does not lead: the rule was not exercised" ;;
  "enrollments: 10 of 10 succeeded, "*) ;;
  *) fail "$long_machine did not report ten of ten enrollments through the balancer" ;;
esac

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
  "$long_machine" "$long_steps" <"$here/control-e2e-n8n.mjs" || fail "n8n did not take the credential and the workflows"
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

# Starts a long run on $long_machine in the background (its answer into <file>), and waits until the machine's runner
# has run step <n> of it.
start_long() {
  local before
  before="$(step_count "$2")"
  run rpa-e2e-long "$1" &
  pids+=("$!")
  wait_step "$2" "$before"
}
# Waits for the long run, then checks it: its normal result, and every step of every long run so far exactly once on
# the machine (<runs> long runs in all).
finish_long() {
  for pid in "${pids[@]}"; do wait "$pid"; done
  pids=()
  node "$here/control-e2e-check.mjs" long "$long_machine" "$long_steps" "$1"
  save_logs
  node "$here/control-e2e-failover.mjs" steps "$long_steps" "$2" "$out/machine-1.log"
}

step "6a. the leader killed mid-run: the run finishes, every step once, connections back within 30 s"
lead="$(leader)"
other=$((3 - lead))
start_long "$out/long-kill.json" 8
t0="$(now_ms)"
docker kill "$(replica "$lead")" >/dev/null
echo "killed replica $lead, the leader, at step 8 of $long_steps"
connections_back "$t0" "the kill"
finish_long "$out/long-kill.json" 1
node "$here/control-e2e-failover.mjs" handover "$t0" "$out/control-$lead.log" "$out/control-$other.log" killed
docker start "$(replica "$lead")" >/dev/null
wait_healthy "$lead"
echo "replica $lead is back, and does not lead: replica $(leader) does"

step "6b. the leader cut off from its database mid-run: it stops leading before the other starts; the run finishes"
lead="$(leader)"
other=$((3 - lead))
start_long "$out/long-partition.json" 8
t0="$(now_ms)"
docker network disconnect "${project}_control-db" "$(replica "$lead")"
echo "cut replica $lead, the leader, off from the database at step 8 of $long_steps"
connections_back "$t0" "the cut"
finish_long "$out/long-partition.json" 2
node "$here/control-e2e-failover.mjs" handover "$t0" "$out/control-$lead.log" "$out/control-$other.log" fenced
docker network connect "${project}_control-db" "$(replica "$lead")"
wait_healthy "$lead"
echo "replica $lead has its database again, and does not lead: replica $(leader) does"

step "6c. a rolling update of both replicas mid-run, the leader first each time: no run lost, every step once"
# As an orchestrator updates: the replica that leads is stopped (it releases the lease), the other leads, then the
# stopped one is started again and is healthy before the next is stopped.
first="$(leader)"
second=$((3 - first))
start_long "$out/long-rolling.json" 4
t1="$(now_ms)"
docker stop -t 30 "$(replica "$first")" >/dev/null
echo "stopped replica $first (it led) at step 4 of $long_steps"
[ "$(leader)" = "$second" ] || fail "replica $second does not lead after replica $first stopped"
docker start "$(replica "$first")" >/dev/null
wait_healthy "$first"
echo "started replica $first again; it is healthy"
connections_back "$t1" "the first stop"
node "$here/control-e2e-failover.mjs" handover "$t1" "$out/control-$first.log" "$out/control-$second.log" released
[ "$(leader)" != "$first" ] || fail "replica $first leads again after its own stop: the lease was not handed over"
t2="$(now_ms)"
docker stop -t 30 "$(replica "$second")" >/dev/null
echo "stopped replica $second (it led since the first stop) at step $(last_step) of $long_steps"
[ "$(leader)" = "$first" ] || fail "replica $first does not lead after replica $second stopped"
docker start "$(replica "$second")" >/dev/null
wait_healthy "$second"
echo "started replica $second again; it is healthy"
connections_back "$t2" "the second stop"
node "$here/control-e2e-failover.mjs" handover "$t2" "$out/control-$second.log" "$out/control-$first.log" released
finish_long "$out/long-rolling.json" 3

step "passed"
