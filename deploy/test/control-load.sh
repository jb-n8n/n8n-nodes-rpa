#!/usr/bin/env bash
# RPA Control under load (deploy/test/control-load.mjs measures; this starts and ends the stack). The stack is the RPA
# Control end-to-end test's (deploy/test/control-e2e.sh): docker-compose.yml, docker-compose.queue.yml and
# deploy/test/control-e2e.compose.yml, profile control, with only RPA Control as two replicas, its PostgreSQL and the
# round-robin balancer in front (no n8n, none of the three fake machines: the load script brings its own machines and
# runs). The secrets, the private CA and RPA Control's certificate are made here as that test makes them.
#
# Usage: deploy/test/control-load.sh   (needs docker with compose v2, node 22, openssl, and the engine built:
#        pnpm install && pnpm --filter n8n-rpa-engine build)
# Settings (environment): RPA_LOAD_MACHINES (N, default 1000), RPA_LOAD_RUNS (M, default 100), RPA_LOAD_STEADY_S,
# RPA_LOAD_STEPS, RPA_LOAD_STEP_MS (control-load.mjs); RPA_LOAD_PROJECT, the compose project (default
# rpa-control-load); RPA_LOAD_CONTROL_PORT, the balancer's port on 127.0.0.1 (default 41890); RPA_LOAD_OUT, where the
# table and the JSON go (default a temporary folder); RPA_LOAD_KEEP=1 leaves the stack running;
# RPA_LOAD_SERVICE_MAX_CONNECTIONS, the replicas' RPA_CONTROL_SERVICE_MAX_CONNECTIONS (unset: the product's default), which
# control-load.mjs also reads to know the machines' share; RPA_LOAD_SWEEP, RPA_LOAD_DISPATCH, RPA_LOAD_CAP_TEST
# (control-load.mjs). Secrets are files of a
# temporary folder, never printed; on GitHub Actions each is masked before it is used.
set -euo pipefail

project="${RPA_LOAD_PROJECT:-rpa-control-load}"
control_port="${RPA_LOAD_CONTROL_PORT:-41890}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
here="$root/deploy/test"
rpa_control_host="rpa-control.load.test"

case "${RPA_LOAD_SERVICE_MAX_CONNECTIONS:-8192}" in
  ''|*[!0-9]*) echo "control-load: RPA_LOAD_SERVICE_MAX_CONNECTIONS must be a whole number" >&2; exit 2 ;;
esac

for tool in docker node openssl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "control-load: $tool not found" >&2; exit 2; }
done
[ -f "$root/packages/engine/dist/desktop/control-client.js" ] || { echo "control-load: build the engine first (pnpm --filter n8n-rpa-engine build)" >&2; exit 2; }

umask 077
work="$(mktemp -d "${TMPDIR:-/tmp}/rpa-control-load.XXXXXX")"
out="${RPA_LOAD_OUT:-$work/out}"
mkdir -p "$out" "$work/ca" "$work/machine" "$work/exports" "$work/secrets"
env_file="$work/env"

compose() {
  docker compose --project-directory "$root" -p "$project" --env-file "$env_file" --profile control \
    -f "$root/docker-compose.yml" -f "$root/docker-compose.queue.yml" -f "$here/control-e2e.compose.yml" "$@"
}
mask() { if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "$1" ]; then printf '::add-mask::%s\n' "$1"; fi; }

started=0
finish() {
  local status=$?
  set +e
  if [ "$status" -ne 0 ] && [ "$started" = 1 ]; then
    for i in 1 2; do
      echo "---- control-$i: the last lines of its log" >&2
      docker logs --tail 40 "$project-control-$i" >&2 2>&1
    done
  fi
  if [ "${RPA_LOAD_KEEP:-}" != 1 ] && [ "$started" = 1 ]; then compose down -v --remove-orphans >/dev/null 2>&1; fi
  rm -f "$env_file" "$work/secrets/database_password" "$work/secrets/postgres_password" "$work/secrets/admin_key" "$work/secrets/metrics_token" "$work/secrets/tls_key.pem" "$work/ca/rpa-ca-key.pem"
  exit "$status"
}
trap finish EXIT

# The same secrets folder, CA and certificate as control-e2e.sh step 0.
encryption_key="$(openssl rand -hex 32)"
mask "$encryption_key"
admin_expires="$(node -e 'process.stdout.write(new Date(Date.now() + 3 * 3600e3).toISOString())')"
printf 'COMPOSE_PROJECT_NAME=%s\nN8N_ENCRYPTION_KEY=%s\nBROWSER_TOKEN=%s\nRPA_QUEUE_N8N_PORT=%s\nRPA_QUEUE_CONTROL_PORT=%s\nRPA_EXPORTS_DIR=%s\nRPA_CONTROL_SECRETS_DIR=%s\nRPA_CONTROL_HOST=%s\nRPA_CONTROL_ADMIN_KEY_FILE=/run/secrets/rpa-control/admin_key\nRPA_CONTROL_ADMIN_KEY_EXPIRES=%s\nRPA_CONTROL_METRICS_TOKEN_FILE=/run/secrets/rpa-control/metrics_token\nRPA_E2E_UID=%s\nRPA_E2E_GID=%s\nRPA_E2E_REPO=%s\nRPA_E2E_WORK=%s\n' \
  "$project" "$encryption_key" "$(openssl rand -hex 32)" "$((control_port + 1))" "$control_port" "$work/exports" "$work/secrets" "$rpa_control_host" \
  "$admin_expires" "$(id -u)" "$(id -g)" "$root" "$work" >"$env_file"
unset encryption_key
secrets="$work/secrets"
openssl rand -hex 32 | tr -d '\n' >"$secrets/database_password"
# The database's copy of the password (docker-compose.yml's control-db reads postgres_password).
cp "$secrets/database_password" "$secrets/postgres_password"
printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" >"$secrets/admin_key"
printf 'rpa_mt_%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" >"$secrets/metrics_token"
chmod 755 "$work" "$secrets"
chmod 644 "$secrets/database_password" "$secrets/postgres_password" "$secrets/admin_key" "$secrets/metrics_token"
mask "$(cat "$secrets/database_password")"
mask "$(cat "$secrets/admin_key")"
mask "$(head -n 1 "$secrets/metrics_token")"
ca="$work/ca"
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=RPA trial CA" -addext basicConstraints=critical,CA:TRUE -keyout "$ca/rpa-ca-key.pem" -out "$ca/rpa-ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$rpa_control_host" -keyout "$secrets/tls_key.pem" -out "$ca/rpa.csr" 2>/dev/null
printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$rpa_control_host" >"$ca/rpa.ext"
openssl x509 -req -in "$ca/rpa.csr" -CA "$ca/rpa-ca.pem" -CAkey "$ca/rpa-ca-key.pem" -CAcreateserial -days 365 -extfile "$ca/rpa.ext" -out "$secrets/tls_cert.pem" 2>/dev/null
chmod 644 "$secrets/tls_cert.pem" "$secrets/tls_key.pem"
cp "$ca/rpa-ca.pem" "$work/machine/ca.pem"
chmod 755 "$work/machine"
chmod 644 "$work/machine/ca.pem"

started=1
compose build control
compose up -d --no-build --wait --wait-timeout 300 --scale control=2 control control-lb \
  || { echo "control-load: RPA Control's two replicas, its database and the balancer did not come up healthy" >&2; exit 2; }
postgres="$(compose exec -T control-db postgres --version)"
echo "$postgres"

RPA_LOAD_POSTGRES="$postgres" RPA_LOAD_URL="https://$rpa_control_host:$control_port" RPA_LOAD_ADDRESS=127.0.0.1 RPA_LOAD_CA_FILE="$work/machine/ca.pem" \
  RPA_LOAD_PROJECT="$project" RPA_LOAD_OUT="$out" node "$here/control-load.mjs"
