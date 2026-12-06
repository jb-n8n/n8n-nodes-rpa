#!/usr/bin/env bash
# The browser service under load (images/browser/test/load/browser-load.mjs measures; this builds the image, makes the
# token and finds the address the browser reaches the test's page on). The measurement starts its replicas itself, one
# at a time, with `docker run`, and removes them at the end.
#
# Usage: images/browser/test/load/browser-load.sh   (needs docker, node 22, openssl, and `pnpm install` for the engine's
# playwright-core; nothing else)
# Settings (environment): RPA_BLOAD_OUT, where the table and the JSON go (default a temporary folder); RPA_BLOAD_IMAGE,
# a prebuilt rpa-browser image to measure instead of building images/browser; RPA_BLOAD_STEP_S and RPA_BLOAD_PORT (see
# browser-load.mjs). The gate's token and the metrics token are files of a temporary folder, never printed; on GitHub
# Actions they are masked before they are used.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
here="$root/images/browser/test/load"

for tool in docker node openssl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "browser-load: $tool not found" >&2; exit 2; }
done

umask 077
work="$(mktemp -d "${TMPDIR:-/tmp}/rpa-browser-load.XXXXXX")"
out="${RPA_BLOAD_OUT:-$work/out}"
mkdir -p "$out"
label="rpa-browser-load=$(basename "$work")"
image="${RPA_BLOAD_IMAGE:-}"
built=0
mask() { if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "$1" ]; then printf '::add-mask::%s\n' "$1"; fi; }

finish() {
  local status=$?
  set +e
  # The measurement removes its replicas; this removes any it left behind (a crash, an interrupt).
  local left
  left="$(docker ps -aq --filter "label=$label")"
  if [ -n "$left" ]; then
    # shellcheck disable=SC2086
    docker rm -f -v $left >/dev/null 2>&1
  fi
  if [ "$built" = 1 ]; then docker rmi -f "$image" >/dev/null 2>&1; fi
  rm -f "$work/token" "$work/browser.env" "$work/metrics/metrics-token"
  exit "$status"
}
trap finish EXIT

token="$(openssl rand -hex 32)"
mask "$token"
printf '%s' "$token" >"$work/token"
printf 'BROWSER_GATE_TOKEN=%s\n' "$token" >"$work/browser.env"
unset token
# The metrics token: rpa_mt_ and 43 base64url characters. The replicas read it as pwuser through a bind mount, so the
# file is readable by all, in a folder of this run's that only this user may enter.
metrics_token="rpa_mt_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
mask "$metrics_token"
mkdir -p "$work/metrics"
printf '%s\n' "$metrics_token" >"$work/metrics/metrics-token"
chmod 0644 "$work/metrics/metrics-token"
unset metrics_token

if [ -z "$image" ]; then
  image="rpa-browser:load-$(basename "$work" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')"
  built=1
  docker build -t "$image" "$root/images/browser"
fi

# The browser in the container reaches the test's page on the host through the default bridge's gateway; the page
# server listens on that address only.
gateway="$(docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' 2>/dev/null || true)"
if [ -z "$gateway" ]; then gateway="$(ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n 1)"; fi
[[ "$gateway" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "browser-load: cannot find the address of Docker's default bridge" >&2; exit 2; }

RPA_BLOAD_IMAGE="$image" RPA_BLOAD_ENV_FILE="$work/browser.env" RPA_BLOAD_TOKEN_FILE="$work/token" RPA_BLOAD_PAGE_HOST="$gateway" \
  RPA_BLOAD_METRICS_TOKEN_FILE="$work/metrics/metrics-token" \
  RPA_BLOAD_LABEL="$label" RPA_BLOAD_OUT="$out" node "$here/browser-load.mjs"
