#!/usr/bin/env bash
# The pool half of the scaling load test: n8n in queue mode with a pool of 2 Windows machines that stays at 2, under a
# burst of desktop work, started directly and through RPA Queue (docker/test/load/scaling-load-pool.mjs measures, and
# runs the 2 machines; this starts and ends the stack and sets it up). The browser half is scaling-load.sh.
# The stack is the queue-mode stack as a person runs it, with the control profile: docker-compose.yml and
# docker-compose.queue.yml (n8n's main process, two workers, Redis, PostgreSQL, RPA Control and its database, RPA Queue,
# the browser service and the sample site, which this half leaves idle), plus scaling-load.compose.yml (n8n's queue
# metrics, workers of 5 executions at once, a worker the scaler can add). For its last scenario the measurement adds
# docker-compose.pool-follow.yml, so that RPA Queue follows the pool's machines. Set up as the install pages say:
#   - RPA Control (docs/install/rpa-control.md): its secrets folder with the database password, the admin key, and a
#     certificate for RPA_CONTROL_HOST from a private CA made here with the trial commands of step 2; a client key for
#     the pool, which goes straight into a file in n8n's container, for the setup command (step 7);
#   - n8n: the owner, an API key of the owner's, and the setup command the API key way (as scaling-load.sh), with the
#     browser, the sample site and RPA Control on the pool;
#   - RPA Queue (docs/install/rpa-queue.md, section 2): a queue that feeds pool:<pool> with the limit 2, and its
#     credential; for following the pool (section 8): a read-only key of RPA Control for the pool in
#     rpa-queue-secrets/control_key, the CA's certificate in rpa-queue-secrets/control_ca.pem, and RPA_QUEUE_CONTROL_URL
#     and RPA_QUEUE_CONTROL_CA_FILE in the env file (read only once the measurement names the pool-follow file);
#   - RPA Queue's metrics token in rpa-queue-secrets/metrics_token, for the measurement's reads of its /metrics;
#   - an enrollment token for the pool, with 2 uses, in a file for the measurement's 2 machines;
#   - scaling-load-pool-setup.mjs inside n8n's container: the approved desktop bot and the three workflows.
#
# Usage: docker/test/load/scaling-load-pool.sh   (needs docker with compose v2, node 22, curl and openssl; sudo when the
# runner's user id is not 1000, for the files in rpa-queue-secrets: RPA Queue reads them as user 1000)
# Settings (environment): SCALE_OUT, where the table and the JSON go (default a temporary folder); SCALE_PROJECT, the
# compose project (default rpa-scaling-load-pool); SCALE_KEEP=1 leaves the stack running; the sizes of
# scaling-load-pool.mjs (SCALE_JOBS, SCALE_SCENARIOS). Secrets (the browser token, the encryption key, RPA Control's
# database password, admin key and TLS key, the owner's password, n8n's API key, the client keys, the read-only key, the
# enrollment token) are made here, kept in files of a temporary folder or in variables, masked on GitHub Actions, and
# never printed.
set -euo pipefail

project="${SCALE_PROJECT:-rpa-scaling-load-pool}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
here="$root/docker/test/load"
port=35678 # docker-compose.queue.yml's n8n port (RPA_QUEUE_N8N_PORT's default)
control_port=38090 # docker-compose.queue.yml's RPA Control port (RPA_QUEUE_CONTROL_PORT's default)
control_host=rpa-control.scaling.test
control_url="https://$control_host:$control_port"
pool=scaling
queue_name=scaling-pool-burst

for tool in docker node curl openssl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "scaling-load-pool: $tool not found" >&2; exit 2; }
done

umask 077
work="$(mktemp -d "${TMPDIR:-/tmp}/rpa-scaling-load-pool.XXXXXX")"
out="${SCALE_OUT:-$work/out}"
mkdir -p "$out" "$work/exports" "$work/secrets" "$work/ca" "$work/machine"
env_file="$work/env"
jar="$work/cookies"
secrets="$work/secrets"
follow_key_file="$root/rpa-queue-secrets/control_key"
follow_ca_file="$root/rpa-queue-secrets/control_ca.pem"
made_follow=0
metrics_token_file="$root/rpa-queue-secrets/metrics_token"
made_metrics_token=0
mask() { if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "$1" ]; then printf '::add-mask::%s\n' "$1"; fi; }
compose() {
  docker compose --project-directory "$root" -f "$root/docker-compose.yml" -f "$root/docker-compose.queue.yml" \
    -f "$here/scaling-load.compose.yml" --env-file "$env_file" -p "$project" --profile control "$@"
}
# One field of a JSON answer on stdin, as text ('' when it has none).
field() { node -e 'let s = ""; process.stdin.on("data", (c) => { s += c; }).on("end", () => { const v = JSON.parse(s)[process.argv[1]]; process.stdout.write(v === undefined || v === null ? "" : String(v)); });' "$1"; }
# RPA Control's admin command line, in its container, as docs/install/rpa-control.md gives it; --json prints the answer.
admin() { compose exec -T control /opt/rpa-control/entrypoint.sh control "$@" --json; }

finish() {
  local status=$?
  set +e
  if [ "$status" -ne 0 ] && [ -s "$env_file" ]; then
    echo "--- the stack's services ---" >&2
    compose ps -a --format '{{.Service}} {{.State}} {{.Status}}' >&2
    for svc in n8n n8n-worker-1 rpa-queue control; do
      echo "--- $svc (last 40 lines) ---" >&2
      compose logs --no-color --tail 40 "$svc" >&2
    done
  fi
  if [ "${SCALE_KEEP:-}" != 1 ] && [ -s "$env_file" ]; then
    compose -f "$root/docker-compose.pool-follow.yml" --profile scaler down -v --remove-orphans >/dev/null 2>&1
  fi
  if [ "$made_follow" = 1 ]; then
    for f in "$follow_key_file" "$follow_ca_file"; do rm -f "$f" 2>/dev/null || sudo -n rm -f "$f"; done
  fi
  if [ "$made_metrics_token" = 1 ]; then rm -f "$metrics_token_file" 2>/dev/null || sudo -n rm -f "$metrics_token_file"; fi
  rm -f "$env_file" "$jar" "$work/state.json" "$work/api-key" "$work/machine/enroll_token" "$work/metrics/metrics-token" \
    "$secrets/database_password" "$secrets/postgres_password" "$secrets/admin_key" "$secrets/tls_key.pem" "$work/ca/rpa-ca-key.pem"
  exit "$status"
}
trap finish EXIT
trap 'echo "scaling-load-pool: failed at line $LINENO: $BASH_COMMAND" >&2' ERR

for f in "$follow_key_file" "$follow_ca_file" "$metrics_token_file"; do
  [ ! -e "$f" ] || { echo "scaling-load-pool: $f exists already; the test makes its own and removes it" >&2; exit 2; }
done

echo "== scaling (pool): secrets, the test CA and RPA Control's certificate"
browser_token="$(openssl rand -hex 32)"
encryption_key="$(openssl rand -hex 32)"
mask "$browser_token"
mask "$encryption_key"
printf 'BROWSER_TOKEN=%s\nN8N_ENCRYPTION_KEY=%s\nRPA_EXPORTS_DIR=%s\nSCALE_ROOT=%s\nRPA_CONTROL_HOST=%s\nRPA_CONTROL_SECRETS_DIR=%s\nRPA_CONTROL_ADMIN_KEY_FILE=/run/secrets/rpa-control/admin_key\nRPA_CONTROL_ADMIN_KEY_EXPIRES=%s\nRPA_QUEUE_CONTROL_URL=%s\nRPA_QUEUE_CONTROL_CA_FILE=/run/secrets/rpa-queue/control_ca.pem\n' \
  "$browser_token" "$encryption_key" "$work/exports" "$root" "$control_host" "$secrets" \
  "$(date -u -d '+3 hours' +%Y-%m-%dT%H:%M:%SZ)" "$control_url" >"$env_file"
unset encryption_key
# scaling-load.compose.yml mounts the gate's metrics token: this half leaves the browser idle, but the gate still starts.
metrics_token="rpa_mt_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
mask "$metrics_token"
mkdir -p "$work/metrics"
printf '%s\n' "$metrics_token" >"$work/metrics/metrics-token"
chmod 0644 "$work/metrics/metrics-token"
unset metrics_token
printf 'SCALE_GATE_METRICS_TOKEN_FILE=%s\n' "$work/metrics/metrics-token" >>"$env_file"
# RPA Control's secrets folder, with the files of docs/install/rpa-control.md steps 2 and 4, made for this run only and
# readable by both containers' users (RPA Control's and its database's).
openssl rand -hex 32 | tr -d '\n' >"$secrets/database_password"
# The database's copy of the password (docker-compose.yml's control-db reads postgres_password).
cp "$secrets/database_password" "$secrets/postgres_password"
printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" >"$secrets/admin_key"
mask "$(cat "$secrets/database_password")"
mask "$(cat "$secrets/admin_key")"
ca="$work/ca"
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=RPA trial CA" -addext basicConstraints=critical,CA:TRUE -keyout "$ca/rpa-ca-key.pem" -out "$ca/rpa-ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$control_host" -keyout "$secrets/tls_key.pem" -out "$ca/rpa.csr" 2>/dev/null
printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$control_host" >"$ca/rpa.ext"
openssl x509 -req -in "$ca/rpa.csr" -CA "$ca/rpa-ca.pem" -CAkey "$ca/rpa-ca-key.pem" -CAcreateserial -days 365 -extfile "$ca/rpa.ext" -out "$secrets/tls_cert.pem" 2>/dev/null
rm -f "$ca/rpa-ca-key.pem"
chmod 755 "$work" "$secrets"
chmod 644 "$secrets/database_password" "$secrets/postgres_password" "$secrets/admin_key" "$secrets/tls_cert.pem" "$secrets/tls_key.pem"
# RPA Queue's metrics token (scaling-load.compose.yml names it), readable by RPA Queue's user (1000) only: the
# measurement reads RPA Queue's /metrics with it.
made_metrics_token=1
metrics_token="rpa_mt_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
mask "$metrics_token"
printf '%s\n' "$metrics_token" >"$metrics_token_file"
unset metrics_token
chmod 600 "$metrics_token_file"
if [ "$(id -u)" != 1000 ]; then sudo -n chown 1000 "$metrics_token_file"; fi

echo "== scaling (pool): build"
docker build -q -f "$root/docker/n8n.Dockerfile" -t n8n-rpa/n8n:queue "$root" >/dev/null
compose build -q browser sandbox rpa-queue control
compose up -d --no-build --quiet-pull

base="http://127.0.0.1:$port"
for _ in $(seq 1 90); do
  curl -fsS "$base/healthz/readiness" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "$base/healthz/readiness" >/dev/null || { echo "n8n did not get ready on $base" >&2; exit 1; }
healthy() {
  local id
  id="$(compose ps -q "$1")"
  for _ in $(seq 1 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" = healthy ] && return 0
    sleep 2
  done
  echo "FAIL: $1 is not healthy after 120 s" >&2
  return 1
}
healthy control
healthy rpa-queue
n8n_version="$(compose exec -T n8n n8n --version | tail -n 1 | tr -d '\r')"
echo "scaling: n8n $n8n_version in queue mode, $(compose ps --format '{{.Service}}' | grep -c '^n8n-worker') workers; RPA Control at $control_url"

echo "== scaling (pool): n8n's owner, RPA Control's client key, the setup command, the queue and its credential"
password="Ci-$(openssl rand -hex 12)-A1"
mask "$password"
body="$(EMAIL=owner@example.com PASSWORD="$password" node -e 'process.stdout.write(JSON.stringify({ email: process.env.EMAIL, firstName: "CI", lastName: "Owner", password: process.env.PASSWORD }))')"
curl -fsS -o /dev/null -c "$jar" -H 'content-type: application/json' -H 'browser-id: scaling-load' --data-binary @- "$base/rest/owner/setup" <<<"$body"
unset password body
# An API key of the owner's, with every scope n8n gives the owner, as scaling-load.sh makes it.
scopes="$(curl -fsS -b "$jar" -H 'browser-id: scaling-load' "$base/rest/api-keys/scopes")"
SCOPES="$scopes" node -e 'const s = JSON.parse(process.env.SCOPES); process.stdout.write(JSON.stringify({ label: "scaling-load", expiresAt: null, scopes: s.data ?? s }))' \
  | curl -fsS -b "$jar" -H 'content-type: application/json' -H 'browser-id: scaling-load' --data-binary @- "$base/rest/api-keys" \
  | node -e 'let s = ""; process.stdin.on("data", (c) => { s += c; }).on("end", () => {
      const k = JSON.parse(s).data?.rawApiKey;
      if (typeof k !== "string" || !k) { console.error("n8n made no API key"); process.exit(1); }
      process.stdout.write(k);
    });' >"$work/api-key"
rm -f "$jar"
unset scopes
mask "$(cat "$work/api-key")"
api() { N8N_API_KEY="$(cat "$work/api-key")" compose exec -T -e N8N_API_KEY "$@"; }
cli=/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs
# RPA Control's client key for the pool (docs/install/rpa-control.md step 7): straight into a file in n8n's container,
# readable by n8n's user only, with the CA's certificate beside it; removed after the setup command.
client_key="$(admin key create --pools "$pool" --name scaling-load | field clientKey)"
mask "$client_key"
mask "${client_key%%@*}"
[[ "$client_key" == rpa_ck_*@"$control_host:$control_port" ]] || { echo "FAIL: RPA Control made no client key bound to $control_host:$control_port" >&2; exit 1; }
printf '%s\n' "$client_key" | compose exec -T n8n sh -c 'umask 077 && cat > /tmp/rpa-control.key'
unset client_key
compose exec -T n8n sh -c 'cat > /tmp/rpa-ca.pem' <"$ca/rpa-ca.pem"
setup_out="$(RPA_BROWSER_TOKEN="$browser_token" api -e RPA_BROWSER_TOKEN n8n node "$cli" setup --api-key --url http://127.0.0.1:5678 --browser-url ws://browser:3000/ --sample-site \
  --control "$control_url" --control-key-file /tmp/rpa-control.key --control-ca-file /tmp/rpa-ca.pem --control-pool "$pool" 2>&1)" \
  || { compose exec -T n8n rm -f /tmp/rpa-control.key; echo "FAIL: the setup command failed:" >&2; tail -n 30 <<<"$setup_out" >&2; exit 1; }
compose exec -T n8n rm -f /tmp/rpa-control.key
unset browser_token
grep -m 1 'RPA Control is connected (credential ' <<<"$setup_out" || { echo "FAIL: the setup command did not say that RPA Control is connected:" >&2; tail -n 30 <<<"$setup_out" >&2; exit 1; }
unset setup_out

queue_key="$(compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key "$queue_name" --feeds "pool:$pool" --limit 2)"
mask "$queue_key"
[[ "$queue_key" =~ ^rpa_ck_[A-Za-z0-9_-]+@rpa-queue$ ]] || { echo "FAIL: queue-key printed no client key bound to rpa-queue" >&2; exit 1; }
queue_out="$(RPA_QUEUE_KEY="$queue_key" api -e RPA_QUEUE_KEY n8n node "$cli" setup --api-key --url http://127.0.0.1:5678 --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem 2>&1)" \
  || { echo "FAIL: setup --queue did not make the RPA Queue credential:" >&2; tail -n 20 <<<"${queue_out//"${queue_key%@*}"/[client key]}" >&2; exit 1; }
unset queue_key
connected="$(grep -m 1 '^RPA Queue is connected (credential ' <<<"$queue_out" || true)"
[ -n "$connected" ] || { echo "FAIL: setup --queue did not say that RPA Queue is connected" >&2; exit 1; }
echo "scaling: $connected"
unset queue_out connected

echo "== scaling (pool): the read-only key for following the pool, and the enrollment token"
# docs/install/rpa-queue.md section 8, steps 1 and 3: the key straight into a file only its owner reads, then given to
# RPA Queue's user (1000); the CA's certificate, never its key.
made_follow=1
(umask 077 && admin key create --read-only --pools "$pool" --name scaling-load-follow | field clientKey >"$follow_key_file")
mask "$(cat "$follow_key_file")"
grep -q "^rpa_ck_.*@$control_host:$control_port\$" "$follow_key_file" || { echo "FAIL: RPA Control made no read-only key bound to $control_host:$control_port" >&2; exit 1; }
cp "$ca/rpa-ca.pem" "$follow_ca_file"
chmod 644 "$follow_ca_file"
if [ "$(id -u)" != 1000 ]; then sudo -n chown 1000 "$follow_key_file"; fi
token="$(admin token --pool "$pool" --uses 2 --hours 1 | field token)"
mask "$token"
[[ "$token" == rpa_et_* ]] || { echo "FAIL: RPA Control made no enrollment token" >&2; exit 1; }
printf '%s' "$token" >"$work/machine/enroll_token"
unset token

echo "== scaling (pool): the approved bot and the workflows"
setup_log="$(SCALE_QUEUE="$queue_name" SCALE_POOL="$pool" api -e SCALE_QUEUE -e SCALE_POOL n8n node --input-type=module - <"$here/scaling-load-pool-setup.mjs")" \
  || { printf '%s\n' "$setup_log" >&2; exit 1; }
grep -v '^SCALING-LOAD-STATE ' <<<"$setup_log" || true
grep -m 1 '^SCALING-LOAD-STATE ' <<<"$setup_log" | sed 's/^SCALING-LOAD-STATE //' >"$work/state.json"
[ -s "$work/state.json" ] || { echo "FAIL: scaling-load-pool-setup.mjs printed no state" >&2; exit 1; }

echo "== scaling (pool): the scenarios"
SCALE_STATE="$work/state.json" SCALE_OUT="$out" SCALE_ROOT="$root" SCALE_PROJECT="$project" SCALE_ENV_FILE="$env_file" \
  SCALE_COMPOSE_FILE="$here/scaling-load.compose.yml" SCALE_N8N_PORT="$port" SCALE_QUEUE="$queue_name" SCALE_POOL="$pool" \
  SCALE_N8N_VERSION="$n8n_version" SCALE_CONTROL_URL="$control_url" SCALE_CA_FILE="$ca/rpa-ca.pem" \
  SCALE_TOKEN_FILE="$work/machine/enroll_token" node "$here/scaling-load-pool.mjs"
