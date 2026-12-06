#!/usr/bin/env bash
# n8n in queue mode with a browser service of a fixed size, under a burst of work, started directly and through RPA
# Queue (docker/test/load/scaling-load.mjs measures; this starts and ends the stack and sets it up).
# The stack is the queue-mode stack as a person runs it: docker-compose.yml and docker-compose.queue.yml (n8n's main
# process, two workers, Redis, PostgreSQL, the browser service, RPA Queue, the sample site), plus scaling-load.compose.yml
# here (n8n's queue metrics, workers of 5 executions at once, a worker the scaler can add, the browser at 4 sessions).
# n8n is the image docker/n8n.Dockerfile builds on its pinned n8n, with the package packed from this checkout. Then, as
# docker/test/n8n-compat.sh does it: n8n's owner account and an API key of the owner's, the setup command the API key way
# (the browser credential and the sample site's workflows), a queue that feeds the browser with the limit 4 and the RPA Queue credential
# (docs/install/rpa-queue.md, section 2), and scaling-load-setup.mjs inside n8n's container (the approved bot and the
# three workflows the measurement starts). RPA Queue's admin key is turned on as section 7 of that page says, so that
# the measurement can raise the limit with `control feeds set` for its last scenario.
#
# Usage: docker/test/load/scaling-load.sh   (needs docker with compose v2, node 22, curl and openssl; sudo when the
# runner's user id is not 1000, for the admin key and metrics token files: RPA Queue reads them as user 1000)
# Settings (environment): SCALE_OUT, where the table and the JSON go (default a temporary folder); SCALE_PROJECT, the
# compose project (default rpa-scaling-load); SCALE_KEEP=1 leaves the stack running; the sizes of scaling-load.mjs
# (SCALE_JOBS, SCALE_SCENARIOS). Secrets (the browser token, the encryption key, the owner's password, n8n's API key,
# the client key, the admin key, RPA Queue's metrics token) are made here, kept in files of a temporary folder or in variables, masked on GitHub Actions, and
# never printed.
set -euo pipefail

project="${SCALE_PROJECT:-rpa-scaling-load}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
here="$root/docker/test/load"
port=35678 # docker-compose.queue.yml's n8n port (RPA_QUEUE_N8N_PORT's default)
queue_name=scaling-burst

for tool in docker node curl openssl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "scaling-load: $tool not found" >&2; exit 2; }
done

umask 077
work="$(mktemp -d "${TMPDIR:-/tmp}/rpa-scaling-load.XXXXXX")"
out="${SCALE_OUT:-$work/out}"
mkdir -p "$out" "$work/exports"
env_file="$work/env"
jar="$work/cookies"
admin_key_file="$root/rpa-queue-secrets/admin_key"
made_admin_key=0
metrics_token_file="$root/rpa-queue-secrets/metrics_token"
made_metrics_token=0
mask() { if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "$1" ]; then printf '::add-mask::%s\n' "$1"; fi; }
compose() {
  docker compose --project-directory "$root" -f "$root/docker-compose.yml" -f "$root/docker-compose.queue.yml" \
    -f "$here/scaling-load.compose.yml" --env-file "$env_file" -p "$project" "$@"
}

finish() {
  local status=$?
  set +e
  if [ "$status" -ne 0 ] && [ -s "$env_file" ]; then
    echo "--- the stack's services ---" >&2
    compose ps -a --format '{{.Service}} {{.State}} {{.Status}}' >&2
    for svc in n8n n8n-worker-1 rpa-queue browser; do
      echo "--- $svc (last 40 lines) ---" >&2
      compose logs --no-color --tail 40 "$svc" >&2
    done
  fi
  if [ "${SCALE_KEEP:-}" != 1 ] && [ -s "$env_file" ]; then compose --profile scaler down -v --remove-orphans >/dev/null 2>&1; fi
  if [ "$made_admin_key" = 1 ]; then rm -f "$admin_key_file" 2>/dev/null || sudo -n rm -f "$admin_key_file"; fi
  if [ "$made_metrics_token" = 1 ]; then rm -f "$metrics_token_file" 2>/dev/null || sudo -n rm -f "$metrics_token_file"; fi
  rm -f "$env_file" "$jar" "$work/state.json" "$work/api-key" "$work/metrics/metrics-token"
  exit "$status"
}
trap finish EXIT
trap 'echo "scaling-load: failed at line $LINENO: $BASH_COMMAND" >&2' ERR

# RPA Queue's admin key, as docs/install/rpa-queue.md section 7 makes it: a file in rpa-queue-secrets, readable by its
# owner only, owned by RPA Queue's user (1000).
[ ! -e "$admin_key_file" ] || { echo "scaling-load: $admin_key_file exists already; the test makes its own and removes it" >&2; exit 2; }
admin_key="rpa_ak_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
mask "$admin_key"
printf '%s' "$admin_key" >"$admin_key_file"
unset admin_key
made_admin_key=1
chmod 600 "$admin_key_file"
if [ "$(id -u)" != 1000 ]; then sudo -n chown 1000 "$admin_key_file"; fi
# RPA Queue's metrics token, the same way (scaling-load.compose.yml names it): the measurement reads /metrics with it.
[ ! -e "$metrics_token_file" ] || { echo "scaling-load: $metrics_token_file exists already; the test makes its own and removes it" >&2; exit 2; }
metrics_token="rpa_mt_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
mask "$metrics_token"
printf '%s\n' "$metrics_token" >"$metrics_token_file"
unset metrics_token
made_metrics_token=1
chmod 600 "$metrics_token_file"
if [ "$(id -u)" != 1000 ]; then sudo -n chown 1000 "$metrics_token_file"; fi

browser_token="$(openssl rand -hex 32)"
encryption_key="$(openssl rand -hex 32)"
mask "$browser_token"
mask "$encryption_key"
printf 'BROWSER_TOKEN=%s\nN8N_ENCRYPTION_KEY=%s\nRPA_EXPORTS_DIR=%s\nSCALE_ROOT=%s\nRPA_QUEUE_ADMIN_KEY_FILE=%s\nRPA_QUEUE_ADMIN_KEY_EXPIRES=%s\n' \
  "$browser_token" "$encryption_key" "$work/exports" "$root" /run/secrets/rpa-queue/admin_key \
  "$(date -u -d '+3 hours' +%Y-%m-%dT%H:%M:%SZ)" >"$env_file"
unset encryption_key
# The gate's metrics token: rpa_mt_ and 43 base64url characters. The browser reads it as pwuser through a bind mount, so
# the file is readable by all, in a folder of this run's that only this user may enter.
metrics_token="rpa_mt_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
mask "$metrics_token"
mkdir -p "$work/metrics"
printf '%s\n' "$metrics_token" >"$work/metrics/metrics-token"
chmod 0644 "$work/metrics/metrics-token"
unset metrics_token
printf 'SCALE_GATE_METRICS_TOKEN_FILE=%s\n' "$work/metrics/metrics-token" >>"$env_file"

echo "== scaling: build"
# The images the queue-mode file names: n8n once (the main process and every worker run it), then the others.
docker build -q -f "$root/docker/n8n.Dockerfile" -t n8n-rpa/n8n:queue "$root" >/dev/null
compose build -q browser sandbox rpa-queue
compose up -d --no-build --quiet-pull

base="http://127.0.0.1:$port"
for _ in $(seq 1 90); do
  curl -fsS "$base/healthz/readiness" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "$base/healthz/readiness" >/dev/null || { echo "n8n did not get ready on $base" >&2; exit 1; }
n8n_version="$(compose exec -T n8n n8n --version | tail -n 1 | tr -d '\r')"
echo "scaling: n8n $n8n_version in queue mode, $(compose ps --format '{{.Service}}' | grep -c '^n8n-worker') workers"

echo "== scaling: n8n's owner, the setup command, the queue and its credential"
password="Ci-$(openssl rand -hex 12)-A1"
mask "$password"
body="$(EMAIL=owner@example.com PASSWORD="$password" node -e 'process.stdout.write(JSON.stringify({ email: process.env.EMAIL, firstName: "CI", lastName: "Owner", password: process.env.PASSWORD }))')"
curl -fsS -o /dev/null -c "$jar" -H 'content-type: application/json' -H 'browser-id: scaling-load' --data-binary @- "$base/rest/owner/setup" <<<"$body"
unset password body
# n8n runs in queue mode, so the setup command takes the API key way (its way through n8n's command line is not built
# for queue mode): an API key of the owner's, with every scope n8n gives the owner, made through n8n's own page for it
# as docker/test/n8n-compat.sh makes it. In a file only this user reads and in the environment of the commands that use
# it; never printed.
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
RPA_BROWSER_TOKEN="$browser_token" api -e RPA_BROWSER_TOKEN n8n node "$cli" setup --api-key --url http://127.0.0.1:5678 --browser-url ws://browser:3000/ --sample-site
unset browser_token

queue_id="$(compose ps -q rpa-queue)"
for _ in $(seq 1 60); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$queue_id" 2>/dev/null)" = healthy ] && break
  sleep 2
done
queue_key="$(compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key "$queue_name" --feeds browser --limit 4)"
mask "$queue_key"
[[ "$queue_key" =~ ^rpa_ck_[A-Za-z0-9_-]+@rpa-queue$ ]] || { echo "FAIL: queue-key printed no client key bound to rpa-queue" >&2; exit 1; }
queue_out="$(RPA_QUEUE_KEY="$queue_key" api -e RPA_QUEUE_KEY n8n node "$cli" setup --api-key --url http://127.0.0.1:5678 --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem 2>&1)" \
  || { echo "FAIL: setup --queue did not make the RPA Queue credential:" >&2; tail -n 20 <<<"${queue_out//"${queue_key%@*}"/[client key]}" >&2; exit 1; }
unset queue_key
connected="$(grep -m 1 '^RPA Queue is connected (credential ' <<<"$queue_out" || true)"
[ -n "$connected" ] || { echo "FAIL: setup --queue did not say that RPA Queue is connected" >&2; exit 1; }
echo "scaling: $connected"
unset queue_out connected

echo "== scaling: the approved bot and the workflows"
setup_log="$(SCALE_QUEUE="$queue_name" api -e SCALE_QUEUE n8n node --input-type=module - <"$here/scaling-load-setup.mjs")" \
  || { printf '%s\n' "$setup_log" >&2; exit 1; }
grep -v '^SCALING-LOAD-STATE ' <<<"$setup_log" || true
grep -m 1 '^SCALING-LOAD-STATE ' <<<"$setup_log" | sed 's/^SCALING-LOAD-STATE //' >"$work/state.json"
[ -s "$work/state.json" ] || { echo "FAIL: scaling-load-setup.mjs printed no state" >&2; exit 1; }

echo "== scaling: the scenarios"
SCALE_STATE="$work/state.json" SCALE_OUT="$out" SCALE_ROOT="$root" SCALE_PROJECT="$project" SCALE_ENV_FILE="$env_file" \
  SCALE_GATE_METRICS_TOKEN_FILE="$work/metrics/metrics-token" \
  SCALE_COMPOSE_FILE="$here/scaling-load.compose.yml" SCALE_N8N_PORT="$port" SCALE_QUEUE="$queue_name" SCALE_N8N_VERSION="$n8n_version" \
  node "$here/scaling-load.mjs"
