#!/usr/bin/env bash
# The work queues under load and under failure (images/control/test/load/queue-load.mjs measures; this starts and ends
# the stack). The stack is the RPA Control load test's (deploy/test/control-load.sh): docker-compose.yml,
# docker-compose.queue.yml and deploy/test/control-e2e.compose.yml, profile control, with only its `control` service, its
# database and the round-robin balancer in front, plus queue-load.compose.yml here, which makes that service the RPA
# Queue image (the Dockerfile's target queue, RPA_QUEUE_* settings) and the database PostgreSQL 17. It starts one
# replica; the failover phase adds the second. The secrets, the private CA and the service's certificate are made here
# as that test makes them (the compose stack's RPA_CONTROL_* variables of the env file only fill in the file).
#
# Usage: images/control/test/load/queue-load.sh   (needs docker with compose v2, node 22 and openssl; no npm package)
# Settings (environment): the sizes and phases of queue-load.mjs (RPA_QLOAD_*); RPA_QLOAD_PROJECT, the compose project
# (default rpa-queue-load); RPA_QLOAD_CONTROL_PORT, the balancer's port on 127.0.0.1 (default 41990); RPA_QLOAD_OUT,
# where the table and the JSON go (default a temporary folder); RPA_QLOAD_KEEP=1 leaves the stack running. Secrets are
# files of a temporary folder, never printed; on GitHub Actions each is masked before it is used.
set -euo pipefail

project="${RPA_QLOAD_PROJECT:-rpa-queue-load}"
control_port="${RPA_QLOAD_CONTROL_PORT:-41990}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
here="$root/images/control/test/load"
e2e="$root/deploy/test"
rpa_control_host="rpa-control.load.test"

for tool in docker node openssl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "queue-load: $tool not found" >&2; exit 2; }
done

umask 077
work="$(mktemp -d "${TMPDIR:-/tmp}/rpa-queue-load.XXXXXX")"
out="${RPA_QLOAD_OUT:-$work/out}"
mkdir -p "$out" "$work/ca" "$work/machine" "$work/exports" "$work/secrets"
env_file="$work/env"

# The compose command, as a script the measurement runs too (to add the second replica): paths only, no secret.
compose_script="$work/compose.sh"
printf '#!/usr/bin/env bash\nexec docker compose --project-directory %q -p %q --env-file %q --profile control -f %q -f %q -f %q -f %q "$@"\n' \
  "$root" "$project" "$env_file" "$root/docker-compose.yml" "$root/docker-compose.queue.yml" "$e2e/control-e2e.compose.yml" "$here/queue-load.compose.yml" >"$compose_script"
chmod 700 "$compose_script"
compose() { "$compose_script" "$@"; }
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
    echo "---- control-db: the last lines of its log" >&2
    docker logs --tail 40 "$project-control-db-1" >&2 2>&1
  fi
  if [ "${RPA_QLOAD_KEEP:-}" != 1 ] && [ "$started" = 1 ]; then compose down -v --remove-orphans >/dev/null 2>&1; fi
  rm -f "$env_file" "$work/secrets/database_password" "$work/secrets/postgres_password" "$work/secrets/admin_key" "$work/secrets/metrics_token" "$work/secrets/tls_key.pem" "$work/ca/rpa-ca-key.pem"
  exit "$status"
}
trap finish EXIT

# The same secrets folder, CA and certificate as deploy/test/control-load.sh.
encryption_key="$(openssl rand -hex 32)"
mask "$encryption_key"
admin_expires="$(node -e 'process.stdout.write(new Date(Date.now() + 3 * 3600e3).toISOString())')"
printf 'COMPOSE_PROJECT_NAME=%s\nN8N_ENCRYPTION_KEY=%s\nBROWSER_TOKEN=%s\nRPA_QUEUE_N8N_PORT=%s\nRPA_QUEUE_CONTROL_PORT=%s\nRPA_EXPORTS_DIR=%s\nRPA_CONTROL_SECRETS_DIR=%s\nRPA_CONTROL_HOST=%s\nRPA_CONTROL_ADMIN_KEY_FILE=/run/secrets/rpa-control/admin_key\nRPA_CONTROL_ADMIN_KEY_EXPIRES=%s\nRPA_E2E_UID=%s\nRPA_E2E_GID=%s\nRPA_E2E_REPO=%s\nRPA_E2E_WORK=%s\n' \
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
compose up -d --no-build --wait --wait-timeout 300 --scale control=1 control control-lb \
  || { echo "queue-load: RPA Queue, its database and the balancer did not come up healthy" >&2; exit 2; }
postgres="$(compose exec -T control-db postgres --version)"
echo "$postgres"

RPA_QLOAD_POSTGRES="$postgres" RPA_QLOAD_URL="https://$rpa_control_host:$control_port" RPA_QLOAD_ADDRESS=127.0.0.1 RPA_QLOAD_CA_FILE="$work/machine/ca.pem" \
  RPA_QLOAD_PROJECT="$project" RPA_QLOAD_COMPOSE="$compose_script" RPA_QLOAD_OUT="$out" node "$here/queue-load.mjs"
