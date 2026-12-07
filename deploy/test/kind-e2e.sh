#!/usr/bin/env bash
# End-to-end check of the rpa-browser chart on a throwaway kind cluster: the session limit and the drain on pod deletion,
# then the chart's control: section (RPA Control) added to the same release, with audit delivery, then its queue:
# section (RPA Queue) beside RPA Control, each on a database of its own, behind the NetworkPolicies.
#
#   deploy/test/kind-e2e.sh            (from anywhere; needs docker, kind, kubectl, helm, node, openssl and bash 5,
#                                       plus `pnpm install` for the engine's playwright-core)
#
# 1. Creates a kind cluster with a unique name and its own kubeconfig in a temporary directory: your kube contexts and
#    other docker containers are never touched. Everything it creates is removed on exit, pass or fail.
# 2. Builds images/browser under a unique tag (or uses RPA_BROWSER_IMAGE, a local image, and leaves it in place) and
#    loads it into the cluster.
# 3. Creates the token Secret from a random value, never printed; deploy/scripts/rpa-secrets.sh makes the metrics token
#    Secret (rpa-browser-metrics, a Secret of its own) as an install does and keeps the token Secret; a self-signed
#    certificate for the Service's name and 127.0.0.1 becomes the Secret rpa-browser-tls.
# 4. helm install of deploy/helm/rpa-browser: autoscaling none, 1 replica, 1 session per replica, a 60 s drain, TLS on
#    the gate (tls.existingSecret), no NetworkPolicy (kind's default CNI does not enforce one).
# 5. Port-forwards the Service's 3000 and the pod's 9464; a playwright-core client, trusting the certificate alone
#    (NODE_EXTRA_CA_CERTS), opens and holds a session over wss://. Asserts /metrics, read over HTTPS with the metrics
#    token, shows 1 active session (and refuses a read without it) and a second connect gets 503 busy.
# 6. pod deletion waits for the session: kubectl delete pod --wait=false; 10 s later the pod is still Terminating, the
#    gate refuses new sessions (503 draining) and the held session still works; its readiness probe (the image's health
#    command) has failed, so the pod is not Ready and its endpoint in the Service's EndpointSlice is not serving; after
#    the session closes the pod is gone within 15 s.
# 7. RPA Control: builds images/control and loads it; makes a test CA with certificates for RPA Control's Service and an
#    audit receiver, and the database password and the collector's token from random values, each a file (0600) that
#    becomes a Secret, never printed; deploy/scripts/rpa-secrets.sh makes rpa-control and rpa-queue (the admin keys and
#    the audit HMAC keys) and rpa-control-metrics and rpa-queue-metrics (the metrics tokens) as an install does, and keeps the browser's two Secrets; starts a Postgres and the HTTPS
#    audit receiver (deploy/test/audit-receiver.mjs, which checks every delivery's X-RPA-Signature as
#    docs/reference/audit-events.md says, and its Authorization header) in the cluster.
# 8. helm upgrade of the same release with control.enabled (an existing release upgrades in place): the migration Job,
#    RPA Control ready, with its admin key and audit HMAC key from rpa-control and control.audit set to the receiver
#    (its CA from a ConfigMap, the Authorization value from a Secret of its own).
# 9. An admin call in the pod makes an enrollment token; the repository's fake machine (deploy/test/fake-machine.mjs), in
#    a pod, enrolls through the Service at its one address and connects: `control machines` lists it online. The
#    receiver must have verified the machine.enroll and key.use events, `control audit` must come to a backlog of 0, and
#    no pod log may hold the HMAC key or the collector's token.
# 10. helm upgrade with control.tls.postQuantum require: RPA Control ready again (the probes run the image's health
#    check, on the service listener), the fake machine connects again and is online, and in the cluster a client offering the hybrid
#    X25519MLKEM768 is accepted while one offering X25519 alone is refused in the handshake.
# 11. RPA Queue: builds images/control with --target queue and loads it; a second Postgres (RPA Queue's own database)
#    and a certificate for its Service from the test CA; helm upgrade with queue.enabled (two replicas, its admin key
#    from rpa-queue, its metrics token from rpa-queue-metrics) and networkPolicy.enabled for the whole release. Its migration Job ends, both pods are ready and exactly one leads
#    (rpa_queue_leader, read in each pod with its metrics token, over HTTPS: the admin listener is on the pod's address),
#    RPA Control is ready again and the fake machine online. `queue-key` prints a key bound to RPA Queue's address. A pod
#    with n8n's labels (deploy/test/queue-client.mjs) adds an item, claims it and completes it over TLS with the test CA,
#    and RPA Queue answers /v1/connect and /v1/machines with 404. Then n8n's own queue client (the node package's
#    control.ts and queue-client.ts, compiled; deploy/test/queue-standby.mjs) runs a few hundred adds, claims and
#    completes against the two pods, with no takeover, while about half of its first tries reach the one that does not
#    lead: none may fail, and an add may not slow down for it. When the cluster's CNI enforces NetworkPolicy (a pod
#    without n8n's labels cannot reach the browser service), that pod cannot reach RPA Queue either, nor can the RPA
#    Control pod.
#
# Env: KIND_NODE_IMAGE (default: the node image of kind v0.33.0, pinned by digest), RPA_BROWSER_IMAGE (skip the build).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE_IMAGE="${KIND_NODE_IMAGE:-kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5}"
CLUSTER="rpa-kind-e2e-$$"
NAMESPACE="rpa-e2e"
RELEASE="rpa-browser"
PREBUILT="${RPA_BROWSER_IMAGE:-}"
IMAGE="${PREBUILT:-rpa-browser:kind-e2e-$$}"
DRAIN_SECONDS=60
CONTROL_IMAGE="rpa-control:kind-e2e-$$"
QUEUE_IMAGE="rpa-queue:kind-e2e-$$"
# RPA Control's one address inside the cluster (the Service <release>-control on 443), and the audit receiver's.
CONTROL_HOST="$RELEASE-control.$NAMESPACE.svc"
RECEIVER_HOST="audit-receiver.$NAMESPACE.svc"
# RPA Queue's address: the chart's default, the Service <release>-queue by its name in the cluster.
QUEUE_HOST="$RELEASE-queue.$NAMESPACE.svc.cluster.local"
MACHINE="kind-e2e-machine"
# RPA Control's database: the image the compose stack's control-db runs, pinned by digest.
POSTGRES_IMAGE="postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d"

say() { printf '[kind-e2e %6.1fs] %s\n' "$(elapsed)" "$*"; }
fail() { printf '[kind-e2e] FAIL: %s\n' "$*" >&2; exit 1; }
START="${EPOCHREALTIME:-}"
elapsed() { awk -v a="$START" -v b="$EPOCHREALTIME" 'BEGIN { printf "%.1f", b - a }'; }
since() { awk -v a="$1" -v b="$EPOCHREALTIME" 'BEGIN { printf "%.1f", b - a }'; }

if [ -n "$PREBUILT" ]; then
  case "$PREBUILT" in *@*) fail "RPA_BROWSER_IMAGE=$PREBUILT: a digest reference is not supported, use repository:tag" ;; esac
  case "${PREBUILT##*/}" in *:?*) ;; *) fail "RPA_BROWSER_IMAGE=$PREBUILT has no :tag after the last /, use repository:tag" ;; esac
fi
[ "${BASH_VERSINFO[0]}" -ge 5 ] || fail "needs bash 5 or later (EPOCHREALTIME), found $BASH_VERSION"
for tool in docker kind kubectl helm node openssl awk; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool not found"
done
PW_PACKAGE="$ROOT/packages/engine/package.json"
[ -f "$ROOT/packages/engine/node_modules/playwright-core/package.json" ] \
  || fail "packages/engine/node_modules/playwright-core is missing: run pnpm install first"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/rpa-kind-e2e.XXXXXX")"
KCFG="$WORK/kubeconfig"
# Every kubectl and helm call below also passes --kubeconfig; the export covers anything else.
export KUBECONFIG="$KCFG"
k() { kubectl --kubeconfig "$KCFG" -n "$NAMESPACE" "$@"; }
h() { helm --kubeconfig "$KCFG" -n "$NAMESPACE" "$@"; }

CREATED_CLUSTER=0
BUILT_IMAGE=0
BUILT_CONTROL=0
BUILT_QUEUE=0
PIDS=()
OK=0

cleanup() {
  local status=$?
  set +e
  if [ "$OK" != 1 ] && [ "$CREATED_CLUSTER" = 1 ]; then
    echo "---- diagnostics" >&2
    k get pods -o wide >&2
    k describe pods 2>&1 | tail -n 60 >&2
    k logs -l "app.kubernetes.io/instance=$RELEASE" --all-containers --tail=50 >&2
    for pod in control-db audit-receiver e2e-machine queue-db e2e-n8n e2e-other; do
      k get pod "$pod" >/dev/null 2>&1 && { echo "---- $pod" >&2; k logs "pod/$pod" --tail=40 >&2; }
    done
    for f in client.err pf-gate.log pf-metrics.log helm-control.log helm-pq.log helm-queue.log; do
      [ -s "$WORK/$f" ] && { echo "---- $f" >&2; tail -n 30 "$WORK/$f" >&2; }
    done
  fi
  exec 3>&- 4<&-
  for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null; done
  for pid in "${PIDS[@]}"; do wait "$pid" 2>/dev/null; done
  if [ "$CREATED_CLUSTER" = 1 ]; then
    kind delete cluster --name "$CLUSTER" --kubeconfig "$KCFG" >/dev/null 2>&1 || echo "could not delete kind cluster $CLUSTER" >&2
  fi
  [ "$BUILT_IMAGE" = 1 ] && docker rmi -f "$IMAGE" >/dev/null 2>&1
  [ "$BUILT_CONTROL" = 1 ] && docker rmi -f "$CONTROL_IMAGE" >/dev/null 2>&1
  [ "$BUILT_QUEUE" = 1 ] && docker rmi -f "$QUEUE_IMAGE" >/dev/null 2>&1
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Waits until a background kubectl port-forward logs its local port for the remote port $2; prints the local port.
forwarded_port() {
  local log="$1" remote="$2" port=""
  for _ in $(seq 1 100); do
    port="$(sed -n "s/^Forwarding from 127\.0\.0\.1:\([0-9][0-9]*\) -> $remote\$/\1/p" "$log" | head -n 1)"
    [ -n "$port" ] && { echo "$port"; return 0; }
    sleep 0.2
  done
  fail "port-forward to $remote did not start: $(cat "$log")"
}

# One prometheus sample from the pod's /metrics, over HTTPS trusting the gate's certificate alone, for example metric
# rpa_browser_sessions_active. The metrics token is read from its file inside node, so it is in no argument and no output.
# shellcheck disable=SC2016 # JavaScript, not shell
metric() { NODE_EXTRA_CA_CERTS="$WORK/browser-tls.pem" node -e '
  const token = require("fs").readFileSync(process.argv[3], "utf8").trim();
  fetch(`https://127.0.0.1:${process.argv[1]}/metrics`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.text()).then((t) => {
    const line = t.split("\n").find((l) => l.startsWith(`${process.argv[2]} `));
    process.stdout.write(line === undefined ? "missing" : line.slice(process.argv[2].length + 1));
  }).catch((e) => { process.stdout.write(`error ${e.message}`); });' "$METRICS_PORT" "$1" "$WORK/metrics-token"; }
# The status of a /metrics read without the metrics token.
metrics_without_token() { NODE_EXTRA_CA_CERTS="$WORK/browser-tls.pem" node -e '
  fetch(`https://127.0.0.1:${process.argv[1]}/metrics`).then((r) => process.stdout.write(String(r.status))).catch((e) => process.stdout.write(`error ${e.message}`));' "$METRICS_PORT"; }

# The client: holds one browser session over wss:// and answers one command per line on stdin with "ok <command>" or
# "fail <command> <reason>". It reads the token from a file, so the token is in no argument, environment or output.
# shellcheck disable=SC2016 # JavaScript, not shell
CLIENT='
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { request } from "node:https";
import { createInterface } from "node:readline";
const { chromium } = createRequire(process.env.PW_PACKAGE)("playwright-core");
const url = process.env.GATE_URL;
const token = readFileSync(process.env.TOKEN_FILE, "utf8");
const headers = { Authorization: `Bearer ${token}` };
const scrub = (m) => String(m).split(token).join("***").split("\n").slice(0, 2).join(" | ");
const connect = () => chromium.connect(url, { headers, timeout: 15_000 });
// A bare WebSocket upgrade with the token; resolves with the status and the X-RPA-Browser header.
const upgrade = () => new Promise((resolve, reject) => {
  const { hostname, port } = new URL(url);
  const req = request({ host: hostname, port, path: "/", headers: { ...headers, Connection: "Upgrade", Upgrade: "websocket",
    "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" } });
  req.on("upgrade", (res, socket) => { socket.destroy(); resolve(`${res.statusCode} ${res.headers["x-rpa-browser"]}`); });
  req.on("response", (res) => { res.resume(); resolve(`${res.statusCode} ${res.headers["x-rpa-browser"]}`); });
  req.on("error", reject);
  req.setTimeout(10_000, () => req.destroy(new Error("upgrade timed out")));
  req.end();
});
let browser, page;
const commands = {
  async open() {
    for (let attempt = 1; ; attempt += 1) {
      try { browser = await connect(); break; } catch (err) { if (attempt >= 10) throw err; await new Promise((r) => setTimeout(r, 1000)); }
    }
    page = await browser.newPage();
    await page.setContent("<title>held</title><p id=n>1</p>");
    if (await page.title() !== "held") throw new Error("the page did not load");
  },
  async busy() {
    const refused = await upgrade();
    if (refused !== "503 busy") throw new Error(`a second upgrade got ${refused}, not 503 busy`);
    let second;
    try { second = await connect(); } catch (err) {
      if (/503/.test(err.message) && /busy/.test(err.message)) return;
      throw new Error(`a second connect failed without 503 busy: ${scrub(err.message)}`);
    }
    await second.close();
    throw new Error("a second connect succeeded beyond sessionsPerReplica 1");
  },
  async draining() {
    const refused = await upgrade();
    if (refused !== "503 draining") throw new Error(`a new upgrade on the draining pod got ${refused}, not 503 draining`);
  },
  async use() {
    if (!browser.isConnected()) throw new Error("the held session is disconnected");
    const n = await page.evaluate(() => { const el = document.getElementById("n"); el.textContent = String(Number(el.textContent) * 42); return Number(el.textContent); });
    if (n !== 42) throw new Error(`evaluate returned ${n}`);
  },
  async close() { await browser.close(); },
};
for await (const line of createInterface({ input: process.stdin })) {
  const name = line.trim();
  if (name === "quit") break;
  try {
    if (!commands[name]) throw new Error("unknown command");
    await commands[name]();
    process.stdout.write(`ok ${name}\n`);
  } catch (err) {
    process.stdout.write(`fail ${name} ${scrub(err.message)}\n`);
  }
}
process.exit(0);
'

# Sends a command to the client and waits up to $2 seconds for "ok <command>".
ask() {
  local reply=""
  printf '%s\n' "$1" >&3
  IFS= read -r -t "${2:-30}" -u 4 reply || fail "the client did not answer \"$1\" within ${2:-30} s"
  [ "$reply" = "ok $1" ] || fail "$reply"
}

# ---- 1. cluster
say "creating kind cluster $CLUSTER ($NODE_IMAGE)"
T="$EPOCHREALTIME"
CREATED_CLUSTER=1
kind create cluster --name "$CLUSTER" --image "$NODE_IMAGE" --kubeconfig "$KCFG" --wait 180s >"$WORK/kind.log" 2>&1 \
  || { cat "$WORK/kind.log" >&2; fail "kind create cluster failed"; }
say "cluster ready in $(since "$T") s"

# ---- 2. image
T="$EPOCHREALTIME"
if [ -n "$PREBUILT" ]; then
  docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "RPA_BROWSER_IMAGE=$IMAGE is not a local image"
  say "using prebuilt image $IMAGE"
else
  say "building $IMAGE from images/browser"
  BUILT_IMAGE=1
  # No attestation manifests: kind load imports a single-platform image.
  docker build --provenance=false --sbom=false -t "$IMAGE" "$ROOT/images/browser" >"$WORK/build.log" 2>&1 \
    || { tail -n 40 "$WORK/build.log" >&2; fail "docker build failed"; }
  say "built in $(since "$T") s"
fi
T="$EPOCHREALTIME"
kind load docker-image "$IMAGE" --name "$CLUSTER" >"$WORK/load.log" 2>&1 || { cat "$WORK/load.log" >&2; fail "kind load failed"; }
say "image loaded in $(since "$T") s"

# ---- 3. token secret (the value goes from openssl to a 0600 file to the Secret; never printed, never an argument)
kubectl --kubeconfig "$KCFG" create namespace "$NAMESPACE" >/dev/null
(umask 077 && openssl rand -hex 32 | tr -d '\n' >"$WORK/token")
[ -s "$WORK/token" ] || fail "openssl produced no token"
k create secret generic rpa-browser-token --from-file=token="$WORK/token" >/dev/null
# The metrics token, made as an install makes it: rpa-secrets.sh pipes it from openssl into rpa-browser-metrics, a Secret
# of its own (the monitoring stack reads that one), and keeps the token Secret, which is the test's own (its client must
# present the token). Read back into a 0600 file for the metrics reads, never printed.
sh "$ROOT/deploy/scripts/rpa-secrets.sh" --namespace "$NAMESPACE" >"$WORK/rpa-secrets-browser.out" 2>&1 \
  || { cat "$WORK/rpa-secrets-browser.out" >&2; fail "deploy/scripts/rpa-secrets.sh failed"; }
grep -qx 'made: rpa-browser-metrics' "$WORK/rpa-secrets-browser.out" && grep -qx 'kept: rpa-browser-token' "$WORK/rpa-secrets-browser.out" \
  || { cat "$WORK/rpa-secrets-browser.out" >&2; fail "rpa-secrets.sh did not make rpa-browser-metrics and keep the token Secret"; }
secret_value() { k get secret "$1" -o "go-template={{index .data \"$2\"}}" | base64 -d; }
(umask 077 && secret_value rpa-browser-metrics metrics-token >"$WORK/metrics-token")
grep -Eq '^rpa_mt_[A-Za-z0-9_-]{43}$' "$WORK/metrics-token" || fail "rpa-secrets.sh made no metrics token of its form"
# The gate's certificate: self-signed, for the Service's name and for 127.0.0.1 (the port-forwards below). The client and
# the metrics reads trust it alone (NODE_EXTRA_CA_CERTS), and the pod's health command trusts the mounted file alone.
(umask 077 && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$RELEASE.$NAMESPACE.svc.cluster.local" \
  -addext "subjectAltName=DNS:$RELEASE.$NAMESPACE.svc.cluster.local,IP:127.0.0.1" \
  -keyout "$WORK/browser-tls.key" -out "$WORK/browser-tls.pem" 2>/dev/null) || fail "openssl made no certificate for the gate"
k create secret tls rpa-browser-tls --cert="$WORK/browser-tls.pem" --key="$WORK/browser-tls.key" >/dev/null
say "token, metrics token and certificate secrets created"

# ---- 4. helm install
cat >"$WORK/values.yaml" <<EOF
image:
  repository: "${IMAGE%:*}"
  tag: "${IMAGE##*:}"
  pullPolicy: Never
autoscaling:
  mode: none
replicas: 1
sessionsPerReplica: 1
drainSeconds: $DRAIN_SECONDS
token:
  existingSecret: rpa-browser-token
tls:
  existingSecret: rpa-browser-tls
metrics:
  token:
    existingSecret: rpa-browser-metrics
networkPolicy:
  enabled: false
# Small requests so the pod fits a kind node next to other containers.
resources:
  requests:
    cpu: 250m
    memory: 512Mi
  limits:
    memory: 2Gi
EOF
T="$EPOCHREALTIME"
h install "$RELEASE" "$ROOT/deploy/helm/rpa-browser" -f "$WORK/values.yaml" --wait --timeout 5m >"$WORK/helm.log" 2>&1 \
  || { cat "$WORK/helm.log" >&2; fail "helm install failed"; }
# Helm 3 and 4 wait differently; the rollout status is the same on both.
k rollout status "deploy/$RELEASE" --timeout=180s >/dev/null || fail "the Deployment did not become ready"
POD="$(k get pods -l "app.kubernetes.io/instance=$RELEASE" -o jsonpath='{.items[0].metadata.name}')"
[ -n "$POD" ] || fail "no pod for the release"
GRACE="$(k get pod "$POD" -o jsonpath='{.spec.terminationGracePeriodSeconds}')"
[ "$GRACE" = "$((DRAIN_SECONDS + 30))" ] || fail "terminationGracePeriodSeconds is $GRACE, expected $((DRAIN_SECONDS + 30))"
say "helm install ready in $(since "$T") s (pod $POD, grace $GRACE s)"

# ---- 5. one session held, the second refused busy
kubectl --kubeconfig "$KCFG" -n "$NAMESPACE" port-forward --address 127.0.0.1 "svc/$RELEASE" :3000 >"$WORK/pf-gate.log" 2>&1 &
PIDS+=($!)
kubectl --kubeconfig "$KCFG" -n "$NAMESPACE" port-forward --address 127.0.0.1 "pod/$POD" :9464 >"$WORK/pf-metrics.log" 2>&1 &
PIDS+=($!)
GATE_PORT="$(forwarded_port "$WORK/pf-gate.log" 3000)"
METRICS_PORT="$(forwarded_port "$WORK/pf-metrics.log" 9464)"

mkfifo "$WORK/to-client" "$WORK/from-client"
GATE_URL="wss://127.0.0.1:$GATE_PORT/" NODE_EXTRA_CA_CERTS="$WORK/browser-tls.pem" TOKEN_FILE="$WORK/token" PW_PACKAGE="$PW_PACKAGE" \
  node --input-type=module -e "$CLIENT" <"$WORK/to-client" >"$WORK/from-client" 2>"$WORK/client.err" &
PIDS+=($!)
exec 3>"$WORK/to-client"
exec 4<"$WORK/from-client"

T="$EPOCHREALTIME"
ask open 90
say "session open in $(since "$T") s"
[ "$(metric rpa_browser_sessions_active)" = 1 ] || fail "metrics: rpa_browser_sessions_active is $(metric rpa_browser_sessions_active), expected 1"
[ "$(metric rpa_browser_sessions_capacity)" = 1 ] || fail "metrics: rpa_browser_sessions_capacity is $(metric rpa_browser_sessions_capacity), expected 1"
[ "$(metrics_without_token)" = 401 ] || fail "metrics: a read without the metrics token answered $(metrics_without_token), expected 401"
say "PASS metrics show 1 active session of 1, and only with the metrics token"
ask busy 30
say "PASS a second connect gets 503 busy"

# ---- 6. pod deletion waits for the session
k delete pod "$POD" --wait=false >/dev/null
DELETED="$EPOCHREALTIME"
say "pod $POD deleted (--wait=false); waiting 10 s"
sleep 10
[ -n "$(k get pod "$POD" -o jsonpath='{.metadata.deletionTimestamp}' 2>/dev/null)" ] || fail "pod $POD is gone 10 s after deletion"
[ -n "$(k get pod "$POD" -o jsonpath='{.status.containerStatuses[0].state.running.startedAt}')" ] \
  || fail "the container of pod $POD is no longer running 10 s after deletion"
[ "$(metric rpa_browser_draining)" = 1 ] || fail "metrics: rpa_browser_draining is $(metric rpa_browser_draining), expected 1"
[ "$(metric rpa_browser_sessions_active)" = 1 ] || fail "metrics: the session is no longer counted while draining"
ask draining 30
ask use 30
# The readiness probe runs the image's health command, which fails while the gate drains: the pod turns not Ready and
# its endpoint stops serving, so the Service sends it nothing new (not even as a terminating endpoint).
ready="" serving=""
for _ in $(seq 1 100); do
  ready="$(k get pod "$POD" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}')"
  serving="$(k get endpointslices -l "kubernetes.io/service-name=$RELEASE" \
    -o jsonpath="{.items[*].endpoints[?(@.targetRef.name==\"$POD\")].conditions.serving}")"
  [ "$ready" = False ] && [ "$serving" = false ] && break
  sleep 0.2
done
[ "$ready" = False ] || fail "pod $POD is still Ready while it drains (Ready=$ready)"
[ "$serving" = false ] || fail "the endpoint of pod $POD still serves while it drains (serving=$serving)"
[ -n "$(k get pod "$POD" -o jsonpath='{.status.containerStatuses[0].state.running.startedAt}')" ] \
  || fail "the container of pod $POD stopped while it drained"
say "PASS $(since "$DELETED") s after deletion the pod is Terminating, refuses new sessions (503 draining), is not Ready and out of the Service, and the held session still works"

ask close 30
CLOSED="$EPOCHREALTIME"
gone=0
while awk -v a="$CLOSED" -v b="$EPOCHREALTIME" 'BEGIN { exit !(b - a < 15) }'; do
  if [ -z "$(k get pod "$POD" -o name --ignore-not-found 2>/dev/null)" ]; then gone=1; break; fi
  sleep 0.2
done
[ "$gone" = 1 ] || fail "pod $POD still exists 15 s after the session closed"
say "PASS pod gone $(since "$CLOSED") s after the session closed ($(since "$DELETED") s after deletion; grace was $GRACE s)"

printf 'quit\n' >&3

# ---- 7. RPA Control: its image, a test CA, the secrets, a Postgres and an HTTPS audit receiver in the cluster
T="$EPOCHREALTIME"
say "building $CONTROL_IMAGE from images/control"
BUILT_CONTROL=1
docker build --provenance=false --sbom=false -t "$CONTROL_IMAGE" "$ROOT/images/control" >"$WORK/build-control.log" 2>&1 \
  || { tail -n 40 "$WORK/build-control.log" >&2; fail "docker build of images/control failed"; }
kind load docker-image "$CONTROL_IMAGE" --name "$CLUSTER" >"$WORK/load-control.log" 2>&1 || { cat "$WORK/load-control.log" >&2; fail "kind load of $CONTROL_IMAGE failed"; }
say "RPA Control image built and loaded in $(since "$T") s"

# A test CA, and a certificate for each HTTPS address (RPA Control's Service, the receiver), as the trial commands of
# docs/install/rpa-control.md make them.
CA="$WORK/ca"
mkdir -p "$CA"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=RPA kind e2e CA" -addext basicConstraints=critical,CA:TRUE \
  -keyout "$CA/ca.key" -out "$CA/ca.pem" 2>/dev/null || fail "openssl made no CA"
leaf() { # leaf <file name> <host>: a server certificate for the host, from the test CA
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$2" -keyout "$CA/$1.key" -out "$CA/$1.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$2" >"$CA/$1.ext"
  openssl x509 -req -in "$CA/$1.csr" -CA "$CA/ca.pem" -CAkey "$CA/ca.key" -CAcreateserial -days 2 -extfile "$CA/$1.ext" \
    -out "$CA/$1.pem" 2>/dev/null || fail "openssl made no certificate for $2"
}
leaf control "$CONTROL_HOST"
leaf receiver "$RECEIVER_HOST"
# The test's own secrets: random values into 0600 files, each file into a Secret. None is printed or on a command line
# of its own (printf is the shell's builtin).
(
  umask 077
  openssl rand -hex 32 | tr -d '\n' >"$WORK/db-password"
  openssl rand -hex 32 | tr -d '\n' >"$WORK/audit-token"
  printf 'Bearer %s' "$(cat "$WORK/audit-token")" >"$WORK/audit-authorization"
  printf 'postgres://rpa_control:%s@control-db:5432/rpa_control' "$(cat "$WORK/db-password")" >"$WORK/db-url"
)
for f in db-password audit-token audit-authorization db-url; do [ -s "$WORK/$f" ] || fail "no $f was made"; done
k create secret generic control-db --from-file=password="$WORK/db-password" >/dev/null
k create secret generic rpa-control-database --from-file=url="$WORK/db-url" >/dev/null
k create secret generic rpa-control-audit-authorization --from-file=authorization="$WORK/audit-authorization" >/dev/null
k create secret tls rpa-control-tls --cert="$CA/control.pem" --key="$CA/control.key" >/dev/null
# The values RPA generates, made as an install makes them: rpa-secrets.sh pipes each from openssl into its Secret and
# prints none. The browser's two Secrets are there from step 3, so the script keeps them.
sh "$ROOT/deploy/scripts/rpa-secrets.sh" --namespace "$NAMESPACE" --control --queue >"$WORK/rpa-secrets.out" 2>&1 \
  || { cat "$WORK/rpa-secrets.out" >&2; fail "deploy/scripts/rpa-secrets.sh failed"; }
grep -qx 'made: rpa-control rpa-control-metrics rpa-queue rpa-queue-metrics' "$WORK/rpa-secrets.out" && grep -qx 'kept: rpa-browser-token rpa-browser-metrics' "$WORK/rpa-secrets.out" \
  || { cat "$WORK/rpa-secrets.out" >&2; fail "rpa-secrets.sh did not make rpa-control, rpa-queue and their metrics Secrets and keep the browser's two Secrets"; }
# The log check below needs the audit HMAC key, and the runner masks each value: read back from the Secrets (secret_value,
# step 3) into 0600 files, never printed.
(
  umask 077
  secret_value rpa-control hmac-key >"$WORK/audit-hmac-key"
  secret_value rpa-control admin-key >"$WORK/admin-key"
  secret_value rpa-queue admin-key >"$WORK/queue-admin-key"
  secret_value rpa-control-metrics metrics-token >"$WORK/metrics-token"
  secret_value rpa-queue-metrics metrics-token >"$WORK/queue-metrics-token"
) || fail "could not read back the values rpa-secrets.sh made"
for f in audit-hmac-key admin-key queue-admin-key metrics-token queue-metrics-token; do [ -s "$WORK/$f" ] || fail "rpa-secrets.sh made no $f"; done
# On Actions, the runner hides each value should anything print it after all.
if [ -n "${GITHUB_ACTIONS:-}" ]; then
  for f in db-password audit-hmac-key audit-token admin-key queue-admin-key metrics-token queue-metrics-token; do printf '::add-mask::%s\n' "$(cat "$WORK/$f")"; done
fi
k create secret tls audit-receiver-tls --cert="$CA/receiver.pem" --key="$CA/receiver.key" >/dev/null
k create configmap e2e-ca --from-file=ca.crt="$CA/ca.pem" >/dev/null
# The receiver and the fake machine with the protocol modules, run by the RPA Control image's Node. Every module of the
# protocol folder goes in, whatever the fake machine imports today: a list kept by hand here went stale the day a module
# was added (the machine stopped with ERR_MODULE_NOT_FOUND).
PROTOCOL_FILES=()
PROTOCOL_ITEMS=""
for f in "$ROOT"/images/control/protocol/*.mjs; do
  n="$(basename "$f")"
  PROTOCOL_FILES+=(--from-file="protocol-$n=$f")
  [ -z "$PROTOCOL_ITEMS" ] || PROTOCOL_ITEMS+=$'\n'
  PROTOCOL_ITEMS+="          - { key: protocol-$n, path: images/control/protocol/$n }"
done
[ "${#PROTOCOL_FILES[@]}" -gt 0 ] || fail "no protocol module found under images/control/protocol"
k create configmap e2e-code --from-file=receiver.mjs="$ROOT/deploy/test/audit-receiver.mjs" \
  --from-file=machine.mjs="$ROOT/deploy/test/fake-machine.mjs" \
  "${PROTOCOL_FILES[@]}" >/dev/null
say "secrets, certificates and the test code are in the cluster"

# The pods of the test: non-root, no privileges, a read-only root, as RPA Control's own.
cat >"$WORK/control-fixtures.yaml" <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: control-db
  labels: { app: control-db }
spec:
  automountServiceAccountToken: false
  containers:
    - name: postgres
      image: $POSTGRES_IMAGE
      env:
        - { name: POSTGRES_USER, value: rpa_control }
        - { name: POSTGRES_DB, value: rpa_control }
        - { name: POSTGRES_PASSWORD_FILE, value: /run/secrets/db/password }
      ports: [{ containerPort: 5432 }]
      readinessProbe:
        exec: { command: [pg_isready, -U, rpa_control, -d, rpa_control, -h, 127.0.0.1] }
        periodSeconds: 2
      volumeMounts:
        - { name: password, mountPath: /run/secrets/db, readOnly: true }
        - { name: data, mountPath: /var/lib/postgresql/data }
  volumes:
    - { name: password, secret: { secretName: control-db } }
    - { name: data, emptyDir: {} }
---
apiVersion: v1
kind: Service
metadata: { name: control-db }
spec:
  selector: { app: control-db }
  ports: [{ port: 5432, targetPort: 5432 }]
---
apiVersion: v1
kind: Pod
metadata:
  name: audit-receiver
  labels: { app: audit-receiver }
spec:
  automountServiceAccountToken: false
  securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: receiver
      image: $CONTROL_IMAGE
      imagePullPolicy: Never
      command: [node, /e2e/receiver.mjs]
      env:
        - { name: RPA_E2E_RECEIVER_PORT, value: "8443" }
        - { name: RPA_E2E_RECEIVER_CERT_FILE, value: /run/tls/tls.crt }
        - { name: RPA_E2E_RECEIVER_KEY_FILE, value: /run/tls/tls.key }
        - { name: RPA_E2E_HMAC_KEY_FILE, value: /run/hmac/hmac-key }
        - { name: RPA_E2E_AUTHORIZATION_FILE, value: /run/hmac/authorization }
      ports: [{ containerPort: 8443 }]
      readinessProbe: { tcpSocket: { port: 8443 }, periodSeconds: 2 }
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
      volumeMounts:
        - { name: code, mountPath: /e2e, readOnly: true }
        - { name: tls, mountPath: /run/tls, readOnly: true }
        - { name: hmac, mountPath: /run/hmac, readOnly: true }
  volumes:
    - { name: code, configMap: { name: e2e-code, items: [{ key: receiver.mjs, path: receiver.mjs }] } }
    - { name: tls, secret: { secretName: audit-receiver-tls } }
    - name: hmac
      projected:
        sources:
          - secret: { name: rpa-control, items: [{ key: hmac-key, path: hmac-key }] }
          - secret: { name: rpa-control-audit-authorization, items: [{ key: authorization, path: authorization }] }
---
apiVersion: v1
kind: Service
metadata: { name: audit-receiver }
spec:
  selector: { app: audit-receiver }
  ports: [{ port: 8443, targetPort: 8443 }]
EOF
k apply -f "$WORK/control-fixtures.yaml" >/dev/null
k wait --for=condition=Ready pod/control-db pod/audit-receiver --timeout=180s >/dev/null || fail "the Postgres or the audit receiver did not become ready"
say "Postgres and the audit receiver ready in $(since "$T") s"

# ---- 8. helm upgrade of the same release with control.enabled and audit delivery to the receiver
EXPIRES="$(node -e 'process.stdout.write(new Date(Date.now() + 2 * 3600e3).toISOString().replace(/\.[0-9]{3}Z$/, "Z"))')"
cat >"$WORK/control-values.yaml" <<EOF
control:
  enabled: true
  image:
    repository: "${CONTROL_IMAGE%:*}"
    tag: "${CONTROL_IMAGE##*:}"
    pullPolicy: Never
  publicHosts:
    - "$CONTROL_HOST"
  tls:
    mode: pod
    existingSecret: rpa-control-tls
  database:
    urlSecret:
      name: rpa-control-database
    migrate:
      urlSecret:
        name: rpa-control-database
  adminKey:
    existingSecret: rpa-control
    expires: "$EXPIRES"
  metricsToken:
    existingSecret: rpa-control-metrics
  audit:
    url: "https://$RECEIVER_HOST:8443/rpa-audit"
    hmacKeySecret:
      name: rpa-control
    authorizationSecret:
      name: rpa-control-audit-authorization
    caConfigMap:
      name: e2e-ca
  resources:
    requests:
      cpu: 100m
      memory: 128Mi
    limits:
      memory: 512Mi
EOF
T="$EPOCHREALTIME"
h upgrade "$RELEASE" "$ROOT/deploy/helm/rpa-browser" -f "$WORK/values.yaml" -f "$WORK/control-values.yaml" --wait --timeout 5m \
  >"$WORK/helm-control.log" 2>&1 || fail "helm upgrade with control.enabled failed"
k rollout status "deploy/$RELEASE-control" --timeout=180s >/dev/null || fail "RPA Control did not become ready"
say "PASS helm upgrade added RPA Control to the release; ready in $(since "$T") s"

# ---- 9. an admin call, the fake machine enrolled through the Service, and the audit events verified at the receiver
# RPA Control's admin command line in its pod, as an operator runs it; --json prints the answer, which stays in a file.
admin() { k exec "deploy/$RELEASE-control" -- /opt/rpa-control/entrypoint.sh control "$@" --json; }
# Waits up to $1 seconds for the command after it to succeed.
within() {
  local deadline=$((SECONDS + $1))
  shift
  until "$@"; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 2
  done
}
(umask 077 && admin token --pool e2e --uses 1 --hours 1 >"$WORK/token.json") || fail "the admin API made no enrollment token"
# shellcheck disable=SC2016 # JavaScript, not shell
node -e '
  const fs = require("node:fs");
  const { token } = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (typeof token !== "string" || !token.startsWith("rpa_et_")) process.exit(1);
  fs.writeFileSync(process.argv[2], token, { mode: 0o600 });' "$WORK/token.json" "$WORK/enroll-token" \
  || fail "the admin API's answer holds no enrollment token"
[ -z "${GITHUB_ACTIONS:-}" ] || printf '::add-mask::%s\n' "$(cat "$WORK/enroll-token")"
k create secret generic e2e-machine-token --from-file=token="$WORK/enroll-token" >/dev/null
say "PASS an admin call made an enrollment token"

cat >"$WORK/machine.yaml" <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: e2e-machine
spec:
  automountServiceAccountToken: false
  restartPolicy: Never
  securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: machine
      image: $CONTROL_IMAGE
      imagePullPolicy: Never
      command: [node, /e2e/deploy/test/fake-machine.mjs]
      env:
        - { name: RPA_E2E_CONTROL_URL, value: "https://$CONTROL_HOST:443" }
        - { name: RPA_E2E_MACHINE_NAME, value: "$MACHINE" }
        - { name: RPA_E2E_TOKEN_FILE, value: /run/token/token }
        - { name: RPA_E2E_CA_FILE, value: /run/ca/ca.crt }
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
      volumeMounts:
        - { name: code, mountPath: /e2e, readOnly: true }
        - { name: token, mountPath: /run/token, readOnly: true }
        - { name: ca, mountPath: /run/ca, readOnly: true }
  volumes:
    - name: code
      configMap:
        name: e2e-code
        items:
          - { key: machine.mjs, path: deploy/test/fake-machine.mjs }
$PROTOCOL_ITEMS
    - { name: token, secret: { secretName: e2e-machine-token } }
    - { name: ca, configMap: { name: e2e-ca } }
EOF
T="$EPOCHREALTIME"
k apply -f "$WORK/machine.yaml" >/dev/null
# A pod's log into a file, then grep (a grep -q on kubectl's pipe could end it early, a false failure under pipefail).
logged() { # logged <pod> <grep -E pattern>
  k logs "pod/$1" >"$WORK/$1.log" 2>/dev/null || return 1
  grep -Eq "$2" "$WORK/$1.log"
}
enrolled() {
  [ "$(k get pod e2e-machine -o jsonpath='{.status.phase}' 2>/dev/null)" != Failed ] || fail "the fake machine stopped: $(k logs pod/e2e-machine --tail=5 2>&1)"
  logged e2e-machine '^\[kind-e2e-machine\] enrolled in pool e2e as '
}
within 120 enrolled || fail "the fake machine did not enroll within 120 s"
online() {
  admin machines >"$WORK/machines.json" 2>/dev/null || return 1
  node -e '
    const { machines } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    process.exit(machines.some((m) => m.name === process.argv[2] && m.pool === "e2e" && m.online) ? 0 : 1);' "$WORK/machines.json" "$MACHINE"
}
within 60 online || fail "control machines does not list $MACHINE online in pool e2e"
say "PASS the fake machine enrolled through the Service at https://$CONTROL_HOST and is online ($(since "$T") s)"

# The receiver logs "verified <event> <instance> <seq>" for each event of a delivery whose signature it checked.
verified() { logged audit-receiver "^verified $1 "; }
T="$EPOCHREALTIME"
within 90 verified machine.enroll || fail "the audit receiver verified no machine.enroll event within 90 s"
within 30 verified key.use || fail "the audit receiver verified no key.use event (the admin calls)"
k logs pod/audit-receiver >"$WORK/audit-receiver.log"
! grep -q '^refused' "$WORK/audit-receiver.log" || fail "the audit receiver refused a delivery: $(grep '^refused' "$WORK/audit-receiver.log" | head -n 3)"
say "PASS the receiver verified the signed machine.enroll and key.use events, each with its Authorization value ($(since "$T") s; $(grep -c '^verified ' "$WORK/audit-receiver.log") events in all)"
# Everything is delivered: an idle `control audit` shows no backlog (it leaves its own key.use out).
drained() {
  admin audit >"$WORK/audit.json" 2>/dev/null || return 1
  node -e '
    const a = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    process.exit(a.endpoint === process.argv[2] && a.backlog === 0 && a.abandoned === 0 && a.lastDeliveredAt ? 0 : 1);' "$WORK/audit.json" "$RECEIVER_HOST:8443"
}
# The answer holds the host, counts and times only, never the address's path, the key or an event.
within 60 drained || fail "control audit does not come to a backlog of 0: $(cat "$WORK/audit.json" 2>/dev/null)"
# shellcheck disable=SC2016 # JavaScript, not shell
LAST_ERROR="$(node -e '
  const a = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  process.stdout.write(a.lastError ? `${a.lastError} at ${a.lastErrorAt}` : "none");' "$WORK/audit.json")"
say "PASS control audit shows the receiver's host, deliveries and a backlog of 0 (last delivery error: $LAST_ERROR)"
# The HMAC key and the collector's token are in no log of any pod.
for pod in $(k get pods -o name); do k logs "$pod" --all-containers 2>/dev/null; done >"$WORK/all-logs.txt"
! grep -qF -f "$WORK/audit-hmac-key" "$WORK/all-logs.txt" || fail "a pod log holds the audit HMAC key"
! grep -qF -f "$WORK/audit-token" "$WORK/all-logs.txt" || fail "a pod log holds the collector's token"
say "PASS no pod log holds the audit HMAC key or the collector's token"

# ---- 10. control.tls.postQuantum require: the probes, the machine and a client of each kind
WELCOMES="$(k logs pod/e2e-machine 2>/dev/null | grep -c '^\[kind-e2e-machine\] welcome: ' || true)"
T="$EPOCHREALTIME"
h upgrade "$RELEASE" "$ROOT/deploy/helm/rpa-browser" -f "$WORK/values.yaml" -f "$WORK/control-values.yaml" \
  --set control.tls.postQuantum=require --wait --timeout 5m >"$WORK/helm-pq.log" 2>&1 \
  || fail "helm upgrade with control.tls.postQuantum require failed"
k rollout status "deploy/$RELEASE-control" --timeout=180s >/dev/null \
  || fail "RPA Control did not become ready with control.tls.postQuantum require (its probes run the image's health check)"
PROBE="$(k get "deploy/$RELEASE-control" -o jsonpath='{.spec.template.spec.containers[0].readinessProbe.exec.command}')"
case "$PROBE" in *--admin-listener*) fail "the readiness probe asks the admin listener: $PROBE" ;; *healthcheck.mjs*) ;; *) fail "the readiness probe is not the image's health check: $PROBE" ;; esac
say "PASS helm upgrade with control.tls.postQuantum require: RPA Control ready on the image's health check ($(since "$T") s)"
T="$EPOCHREALTIME"
reconnected() {
  k logs pod/e2e-machine >"$WORK/e2e-machine.log" 2>/dev/null || return 1
  [ "$(grep -c '^\[kind-e2e-machine\] welcome: ' "$WORK/e2e-machine.log")" -gt "$WELCOMES" ]
}
within 120 reconnected || fail "the fake machine did not connect again within 120 s under control.tls.postQuantum require"
within 60 online || fail "control machines does not list $MACHINE online under control.tls.postQuantum require"
say "PASS the fake machine (Node.js of the RPA Control image) connected again and is online ($(since "$T") s)"
# Two clients in the RPA Control pod, through the Service at the one address, trusting the test CA (the audit CA file):
# one offering only the hybrid group, one offering only X25519. Each prints one line: accepted <protocol>, or refused.
# shellcheck disable=SC2016 # JavaScript, not shell
k exec "deploy/$RELEASE-control" -- node -e '
  const tls = require("node:tls");
  const ca = require("node:fs").readFileSync("/etc/rpa-control/audit-ca/ca.crt");
  const host = process.argv[1];
  const attempt = (ecdhCurve) => new Promise((resolve) => {
    const socket = tls.connect({ host, port: 443, servername: host, ca, ecdhCurve });
    socket.setTimeout(10000, () => { socket.destroy(); resolve(`${ecdhCurve} no answer`); });
    socket.once("secureConnect", () => { resolve(`${ecdhCurve} accepted ${socket.getProtocol()}`); socket.end(); });
    socket.once("error", (err) => resolve(`${ecdhCurve} refused ${err.code ?? ""} ${err.message}`));
  });
  (async () => { for (const group of ["X25519MLKEM768", "X25519"]) console.log(await attempt(group)); })();' \
  "$CONTROL_HOST" >"$WORK/pq-clients.txt" 2>&1 || fail "the clients in the RPA Control pod did not run: $(cat "$WORK/pq-clients.txt")"
grep -qx 'X25519MLKEM768 accepted TLSv1.3' "$WORK/pq-clients.txt" \
  || fail "a client offering X25519MLKEM768 was not accepted: $(cat "$WORK/pq-clients.txt")"
grep -Eq '^X25519 refused .*alert' "$WORK/pq-clients.txt" \
  || fail "a client offering X25519 alone was not refused in the handshake: $(cat "$WORK/pq-clients.txt")"
say "PASS under require a client offering X25519MLKEM768 is accepted (TLS 1.3) and one offering X25519 alone is refused in the handshake"

# ---- 11. RPA Queue beside RPA Control, each on its own database, behind the NetworkPolicies
T="$EPOCHREALTIME"
QUEUE_START="$T"
say "building $QUEUE_IMAGE from images/control (--target queue)"
BUILT_QUEUE=1
docker build --provenance=false --sbom=false --target queue -t "$QUEUE_IMAGE" "$ROOT/images/control" >"$WORK/build-queue.log" 2>&1 \
  || { tail -n 40 "$WORK/build-queue.log" >&2; fail "docker build of images/control --target queue failed"; }
kind load docker-image "$QUEUE_IMAGE" --name "$CLUSTER" >"$WORK/load-queue.log" 2>&1 || { cat "$WORK/load-queue.log" >&2; fail "kind load of $QUEUE_IMAGE failed"; }
say "RPA Queue image built and loaded in $(since "$T") s"

leaf queue "$QUEUE_HOST"
(
  umask 077
  openssl rand -hex 32 | tr -d '\n' >"$WORK/queue-db-password"
  printf 'postgres://rpa_queue:%s@queue-db:5432/rpa_queue' "$(cat "$WORK/queue-db-password")" >"$WORK/queue-db-url"
)
[ -s "$WORK/queue-db-url" ] || fail "no queue-db-url was made"
[ -z "${GITHUB_ACTIONS:-}" ] || printf '::add-mask::%s\n' "$(cat "$WORK/queue-db-password")"
k create secret generic queue-db --from-file=password="$WORK/queue-db-password" >/dev/null
k create secret generic rpa-queue-database --from-file=url="$WORK/queue-db-url" >/dev/null
k create secret tls rpa-queue-tls --cert="$CA/queue.pem" --key="$CA/queue.key" >/dev/null
k create configmap e2e-queue-code --from-file=queue-client.mjs="$ROOT/deploy/test/queue-client.mjs" >/dev/null
# RPA Queue's own database: a second Postgres, as RPA Control's.
cat >"$WORK/queue-db.yaml" <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: queue-db
  labels: { app: queue-db }
spec:
  automountServiceAccountToken: false
  containers:
    - name: postgres
      image: $POSTGRES_IMAGE
      env:
        - { name: POSTGRES_USER, value: rpa_queue }
        - { name: POSTGRES_DB, value: rpa_queue }
        - { name: POSTGRES_PASSWORD_FILE, value: /run/secrets/db/password }
      ports: [{ containerPort: 5432 }]
      readinessProbe:
        exec: { command: [pg_isready, -U, rpa_queue, -d, rpa_queue, -h, 127.0.0.1] }
        periodSeconds: 2
      volumeMounts:
        - { name: password, mountPath: /run/secrets/db, readOnly: true }
        - { name: data, mountPath: /var/lib/postgresql/data }
  volumes:
    - { name: password, secret: { secretName: queue-db } }
    - { name: data, emptyDir: {} }
---
apiVersion: v1
kind: Service
metadata: { name: queue-db }
spec:
  selector: { app: queue-db }
  ports: [{ port: 5432, targetPort: 5432 }]
EOF
k apply -f "$WORK/queue-db.yaml" >/dev/null
k wait --for=condition=Ready pod/queue-db --timeout=180s >/dev/null || fail "RPA Queue's Postgres did not become ready"
# The fake machine gets a label, so RPA Control's NetworkPolicy can name it as the machines' peer.
k label pod e2e-machine app=e2e-machine >/dev/null
say "RPA Queue's database, certificate and secrets are in the cluster ($(since "$T") s)"

# The NetworkPolicies on for the whole release: n8n is the pods labelled app=e2e-n8n; RPA Control admits the fake machine
# and reaches its database and the receiver; RPA Queue reaches its own database.
cat >"$WORK/queue-values.yaml" <<EOF
networkPolicy:
  enabled: true
n8n:
  podSelector:
    app: e2e-n8n
control:
  networkPolicy:
    service:
      from:
        - podSelector: { matchLabels: { app: e2e-machine } }
    database:
      to:
        - podSelector: { matchLabels: { app: control-db } }
    audit:
      to:
        - podSelector: { matchLabels: { app: audit-receiver } }
queue:
  enabled: true
  replicas: 2
  image:
    repository: "${QUEUE_IMAGE%:*}"
    tag: "${QUEUE_IMAGE##*:}"
    pullPolicy: Never
  tls:
    existingSecret: rpa-queue-tls
  database:
    urlSecret:
      name: rpa-queue-database
    migrate:
      urlSecret:
        name: rpa-queue-database
  adminKey:
    existingSecret: rpa-queue
    expires: "$EXPIRES"
  metricsToken:
    existingSecret: rpa-queue-metrics
  networkPolicy:
    database:
      to:
        - podSelector: { matchLabels: { app: queue-db } }
  resources:
    requests:
      cpu: 100m
      memory: 128Mi
    limits:
      memory: 512Mi
EOF
WELCOMES="$(k logs pod/e2e-machine 2>/dev/null | grep -c '^\[kind-e2e-machine\] welcome: ' || true)"
T="$EPOCHREALTIME"
h upgrade "$RELEASE" "$ROOT/deploy/helm/rpa-browser" -f "$WORK/values.yaml" -f "$WORK/control-values.yaml" -f "$WORK/queue-values.yaml" \
  --set control.tls.postQuantum=require --wait --timeout 5m >"$WORK/helm-queue.log" 2>&1 \
  || fail "helm upgrade with queue.enabled failed"
# Helm runs the migration Job before the upgrade and waits for it: a Job that fails fails the upgrade. The hook's delete
# policy removes it only once it has succeeded.
[ -z "$(k get job "$RELEASE-queue-migrate" -o name --ignore-not-found)" ] || fail "RPA Queue's migration Job is still there after the upgrade"
k rollout status "deploy/$RELEASE-queue" --timeout=180s >/dev/null || fail "RPA Queue did not become ready"
say "PASS helm upgrade added RPA Queue: its migration Job ended and both pods are ready ($(since "$T") s)"
# Exactly one of the two leads: rpa_queue_leader on each pod's admin listener, read in the pod on its loopback with the
# metrics token from the file the chart mounts (RPA_QUEUE_METRICS_TOKEN_FILE). With networkPolicy.enabled the admin
# listener is on the pod's address and serves HTTPS with RPA Queue's certificate, so the read uses the image's own TLS
# client (src/tls-client.mjs, as the health command and the control commands do): it trusts RPA_QUEUE_TLS_CERT_FILE
# alone and checks the first host of RPA_QUEUE_PUBLIC_HOSTS.
leaders() {
  local n=0 pod value
  for pod in $(k get pods -l "app.kubernetes.io/name=rpa-queue,app.kubernetes.io/component=queue" -o name); do
    # shellcheck disable=SC2016 # JavaScript, not shell
    value="$(k exec "$pod" -- node --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { firstPublicHost, pinnedFetch, pinnedTlsOptions } from "/opt/rpa-queue/src/tls-client.mjs";
      const token = readFileSync(process.env.RPA_QUEUE_METRICS_TOKEN_FILE, "utf8").split("\n")[0];
      const tls = pinnedTlsOptions(readFileSync(process.env.RPA_QUEUE_TLS_CERT_FILE, "utf8"), firstPublicHost(process.env.RPA_QUEUE_PUBLIC_HOSTS));
      pinnedFetch(tls)("https://127.0.0.1:8081/metrics", { headers: { authorization: `Bearer ${token}` } }).then((r) => r.text()).then((t) => {
        const line = t.split("\n").find((l) => l.startsWith("rpa_queue_leader "));
        process.stdout.write(line ? line.split(" ")[1] : "missing");
      }).catch(() => process.stdout.write("error"));' 2>/dev/null)" || return 1
    [ "$value" = 1 ] && n=$((n + 1))
  done
  [ "$n" = 1 ]
}
within 60 leaders || fail "not exactly one RPA Queue pod leads (rpa_queue_leader)"
say "PASS exactly one of the two RPA Queue pods leads"
# RPA Control beside it, on its own database: ready again, and the fake machine connects again and is online.
k rollout status "deploy/$RELEASE-control" --timeout=180s >/dev/null || fail "RPA Control did not become ready beside RPA Queue"
within 120 reconnected || fail "the fake machine did not connect again behind RPA Control's NetworkPolicy"
within 60 online || fail "control machines does not list $MACHINE online beside RPA Queue"
say "PASS RPA Control runs beside RPA Queue on its own database, and the fake machine is online again"

# queue-key in the RPA Queue pod: a queue that feeds the browser service (at most 2 runs at once) and a client key bound
# to RPA Queue's address, into a 0600 file, never printed.
(umask 077 && k exec "deploy/$RELEASE-queue" -- /opt/rpa-queue/entrypoint.sh queue-key e2e --feeds browser --limit 2 >"$WORK/queue-key" 2>"$WORK/queue-key.err") \
  || fail "queue-key failed: $(cat "$WORK/queue-key.err")"
[ -z "${GITHUB_ACTIONS:-}" ] || printf '::add-mask::%s\n' "$(tr -d '\n' <"$WORK/queue-key")"
grep -Eqx "rpa_ck_[A-Za-z0-9_-]+@$QUEUE_HOST" "$WORK/queue-key" || fail "queue-key printed no key bound to $QUEUE_HOST"
k create secret generic e2e-queue-key --from-file=key="$WORK/queue-key" >/dev/null
say "PASS queue-key printed a client key bound to https://$QUEUE_HOST"

# The client pods, by the RPA Control image's Node: e2e-n8n with n8n's labels, e2e-other without them.
client_pod() { # client_pod <name> <labels> <mode> <more env entries> [<configmap> <script>]
  local code="${5:-e2e-queue-code}" script="${6:-queue-client.mjs}"
  cat <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: $1
  labels: $2
spec:
  automountServiceAccountToken: false
  restartPolicy: Never
  securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: client
      image: $CONTROL_IMAGE
      imagePullPolicy: Never
      command: [node, /e2e/$script]
      env:
        - { name: RPA_E2E_MODE, value: "$3" }
$4
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
      volumeMounts:
        - { name: code, mountPath: /e2e, readOnly: true }
        - { name: key, mountPath: /run/key, readOnly: true }
        - { name: ca, mountPath: /run/ca, readOnly: true }
  volumes:
    - { name: code, configMap: { name: $code } }
    - { name: key, secret: { secretName: e2e-queue-key } }
    - { name: ca, configMap: { name: e2e-ca } }
EOF
}
finished() { # finished <pod>: true once the pod has ended, either way
  case "$(k get pod "$1" -o jsonpath='{.status.phase}' 2>/dev/null)" in Succeeded | Failed) return 0 ;; *) return 1 ;; esac
}
T="$EPOCHREALTIME"
client_pod e2e-n8n '{ app: e2e-n8n }' queue "$(printf '%s\n' \
  "        - { name: RPA_E2E_QUEUE_URL, value: \"https://$QUEUE_HOST\" }" \
  "        - { name: RPA_E2E_QUEUE, value: e2e }" \
  "        - { name: RPA_E2E_KEY_FILE, value: /run/key/key }" \
  "        - { name: RPA_E2E_CA_FILE, value: /run/ca/ca.crt }")" | k apply -f - >/dev/null
within 150 finished e2e-n8n || fail "the n8n pod's queue client did not finish within 150 s"
k logs pod/e2e-n8n >"$WORK/e2e-n8n.log" 2>&1
[ "$(k get pod e2e-n8n -o jsonpath='{.status.phase}')" = Succeeded ] || fail "the n8n pod's queue client failed: $(grep -v '^ok ' "$WORK/e2e-n8n.log" | head -n 3)"
for step in add claim complete 'absent /v1/connect' 'absent /v1/machines'; do
  grep -q "^ok $step" "$WORK/e2e-n8n.log" || fail "the n8n pod's queue client did not report ok $step"
done
say "PASS a pod with n8n's labels added, claimed and completed an item over TLS with the test CA ($(since "$T") s)"
say "PASS RPA Queue answers /v1/connect and /v1/machines as paths that do not exist (404 not_found)"

# n8n's own queue client against the two pods, with no takeover (deploy/test/queue-standby.mjs): the node package's
# control.ts and queue-client.ts compiled as the package builds them (CommonJS, its TypeScript from pnpm install), with
# RPA Queue's protocol module beside them as the package ships it. About half of its first tries reach the pod that
# does not lead; none may fail, and an add may not slow down for it.
T="$EPOCHREALTIME"
NODE_PKG="$ROOT/packages/n8n-nodes-rpa"
[ -x "$NODE_PKG/node_modules/.bin/tsc" ] || fail "no TypeScript in packages/n8n-nodes-rpa: run pnpm install first"
mkdir -p "$WORK/n8n-client"
(cd "$NODE_PKG" && ./node_modules/.bin/tsc --noCheck --module nodenext --moduleResolution nodenext --target es2023 \
  --skipLibCheck --removeComments --rootDir nodes/Playwright --outDir "$WORK/n8n-client" nodes/Playwright/queue-client.ts) \
  >"$WORK/n8n-client.log" 2>&1 || { cat "$WORK/n8n-client.log" >&2; fail "compiling the node's queue client failed"; }
client_files=()
for f in queue-client.js control.js config.js; do
  [ -s "$WORK/n8n-client/$f" ] || fail "the compiled queue client has no $f"
  client_files+=("--from-file=$f=$WORK/n8n-client/$f")
done
for f in messages.mjs limits.mjs errors.mjs resumable.mjs; do client_files+=("--from-file=$f=$ROOT/images/control/protocol/$f"); done
k create configmap e2e-n8n-client "${client_files[@]}" --from-file=queue-standby.mjs="$ROOT/deploy/test/queue-standby.mjs" >/dev/null
client_pod e2e-n8n-standby '{ app: e2e-n8n }' standby "$(printf '%s\n' \
  "        - { name: RPA_E2E_QUEUE_URL, value: \"https://$QUEUE_HOST\" }" \
  "        - { name: RPA_E2E_QUEUE, value: e2e }" \
  "        - { name: RPA_E2E_KEY_FILE, value: /run/key/key }" \
  "        - { name: RPA_E2E_CA_FILE, value: /run/ca/ca.crt }")" e2e-n8n-client queue-standby.mjs | k apply -f - >/dev/null
within 420 finished e2e-n8n-standby || fail "n8n's queue client against two replicas did not finish within 420 s"
k logs pod/e2e-n8n-standby >"$WORK/e2e-n8n-standby.log" 2>&1
sed 's/^/  /' "$WORK/e2e-n8n-standby.log"
[ "$(k get pod e2e-n8n-standby -o jsonpath='{.status.phase}')" = Succeeded ] \
  || fail "n8n's queue client against two replicas failed: $(grep -v '^ok ' "$WORK/e2e-n8n-standby.log" | head -n 3)"
for step in spread rounds 'add time' 'large add'; do
  grep -q "^ok $step" "$WORK/e2e-n8n-standby.log" || fail "n8n's queue client against two replicas did not report ok $step"
done
say "PASS n8n's own queue client against two RPA Queue replicas: no add, claim or complete failed while about half of the first tries reached the one that does not lead ($(since "$T") s)"

# Who else reaches RPA Queue. Whether kind's CNI enforces NetworkPolicy depends on its version: a pod without n8n's
# labels that cannot reach the browser service (whose policy admits n8n's pods only) shows that it does, and that pod
# and the RPA Control pod must then not reach RPA Queue either.
client_pod e2e-other '{ app: e2e-other }' reach \
  "        - { name: RPA_E2E_TARGETS, value: \"$RELEASE.$NAMESPACE.svc.cluster.local:3000,$QUEUE_HOST:443\" }" | k apply -f - >/dev/null
within 90 finished e2e-other || fail "the probe pod did not finish within 90 s"
k logs pod/e2e-other >"$WORK/e2e-other.log" 2>&1
if grep -q "^blocked $RELEASE\.$NAMESPACE\.svc\.cluster\.local:3000 " "$WORK/e2e-other.log"; then
  grep -q "^blocked $QUEUE_HOST:443 " "$WORK/e2e-other.log" || fail "a pod without n8n's labels reached RPA Queue: $(cat "$WORK/e2e-other.log")"
  # shellcheck disable=SC2016 # JavaScript, not shell
  k exec "deploy/$RELEASE-control" -- node -e '
    const socket = require("node:net").connect({ host: process.argv[1], port: 443 });
    const done = (line) => { console.log(line); socket.destroy(); };
    socket.setTimeout(5000, () => done("blocked timeout"));
    socket.once("connect", () => done("reached"));
    socket.once("error", (err) => done(`blocked ${err.code}`));' "$QUEUE_HOST" >"$WORK/control-to-queue.txt" 2>&1 || true
  grep -q '^blocked' "$WORK/control-to-queue.txt" || fail "the RPA Control pod reached RPA Queue: $(cat "$WORK/control-to-queue.txt")"
  say "PASS the CNI enforces NetworkPolicy: neither a pod without n8n's labels nor the RPA Control pod reaches RPA Queue"
else
  say "NOTE the CNI does not enforce NetworkPolicy (a pod without n8n's labels reached the browser service), so who else reaches RPA Queue is not checked"
fi
say "RPA Queue checks took $(since "$QUEUE_START") s"

OK=1
say "all checks passed"
