#!/usr/bin/env bash
# Renders the module's chart values through the real chart: for each tests/values/*.tfvars, terraform console prints
# the values the module passes to helm_release (local.chart_values plus extra_values), helm template renders the chart
# with them (the chart's values.schema.json and its own checks run), and kubeconform validates the objects. terraform
# test (mocked helm) proves the value names and shapes; this proves the chart accepts them.
# Run after terraform init in the module directory (make -C deploy check does both; it exports TF_DATA_DIR).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODULE="$(dirname "$HERE")"
CHART="$(cd "$MODULE/../../../helm/rpa-browser" && pwd)"
KUBERNETES_VERSION="${KUBERNETES_VERSION:-1.31.0}"
# datreeio/CRDs-catalog pinned to a commit (main on 2026-10-18), so a catalog change can't change the result.
CRD_SCHEMAS='https://raw.githubusercontent.com/datreeio/CRDs-catalog/501527ab9c40c827144c8f45945b25a023e344ce/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json'
CACHE="${KUBECONFORM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/kubeconform}"
mkdir -p "$CACHE"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

for tool in terraform helm kubeconform node; do
  command -v "$tool" >/dev/null || { echo "chart.sh: $tool is required" >&2; exit 1; }
done

# terraform console prints a string as an HCL literal: JSON escapes plus $${ and %%{ for template sequences.
# console_string <tfvars> <expression yielding a string> prints the string itself.
console_string() {
  echo "$2" | terraform -chdir="$MODULE" console -var-file="$1" | node -e '
    const s = require("fs").readFileSync(0, "utf8").trim().replace(/\$\$\{/g, "${").replace(/%%\{/g, "%{");
    process.stdout.write(JSON.parse(s));
  '
}

for vars in "$HERE"/values/*.tfvars; do
  set_name="$(basename "$vars" .tfvars)"
  # The same list helm_release.this.values gets: the module's values, then extra_values.
  console_string "$vars" "jsonencode(local.chart_values)" >"$WORK/$set_name-values.json"
  console_string "$vars" "jsonencode(var.extra_values)" | node -e '
    const [dir, name] = process.argv.slice(1);
    JSON.parse(require("fs").readFileSync(0, "utf8")).forEach((doc, i) =>
      require("fs").writeFileSync(`${dir}/${name}-extra-${i}.yaml`, doc));
  ' "$WORK" "$set_name"
  args=(-f "$WORK/$set_name-values.json")
  for extra in "$WORK/$set_name"-extra-*.yaml; do
    [ -e "$extra" ] && args+=(-f "$extra")
  done
  release="$(console_string "$vars" var.release_name)"
  namespace="$(console_string "$vars" var.namespace)"
  helm template "$release" "$CHART" --namespace "$namespace" "${args[@]}" >"$WORK/$set_name.out.yaml" \
    || { echo "chart.sh: the chart refused the module's values for $set_name" >&2; exit 1; }
  printf '%s: ' "$set_name"
  kubeconform -strict -summary -kubernetes-version "$KUBERNETES_VERSION" -cache "$CACHE" \
    -schema-location default -schema-location "$CRD_SCHEMAS" "$WORK/$set_name.out.yaml"
  # The scaler each set picks, and extra_values reaching the chart.
  expect() { grep -Eq "$2" "$WORK/$set_name.out.yaml" || { echo "chart.sh: $set_name: expected $1" >&2; exit 1; }; }
  refuse() { ! grep -Eq "$2" "$WORK/$set_name.out.yaml" || { echo "chart.sh: $set_name: unexpected $1" >&2; exit 1; }; }
  # expect_in <what> <kind> <name> <regex>: the object of that kind and name has a line that matches regex.
  expect_in() {
    awk -v kind="kind: $2" -v name="  name: $3" -v re="$4" '
      /^---/ { if (k && n && m) found = 1; k = 0; n = 0; m = 0; next }
      $0 == kind { k = 1 }
      $0 == name { n = 1 }
      $0 ~ re { m = 1 }
      END { if (k && n && m) found = 1; exit !found }
    ' "$WORK/$set_name.out.yaml" || { echo "chart.sh: $set_name: expected $1" >&2; exit 1; }
  }
  case "$set_name" in
    keda) expect "a ScaledObject" '^kind: ScaledObject$'; expect "the nodeSelector from extra_values" 'kubernetes.io/arch: amd64'
      expect "kube-dns still allowed next to dns_ip_blocks" 'k8s-app: kube-dns'; expect "the NodeLocal DNSCache block" 'cidr: 169.254.20.10/32' ;;
    minimal) expect "a CPU HPA" '^kind: HorizontalPodAutoscaler$'; refuse "a ScaledObject" '^kind: ScaledObject$' ;;
    none) refuse "a scaler" '^kind: (ScaledObject|HorizontalPodAutoscaler)$'; expect "2 fixed replicas" '^  replicas: 2$' ;;
    control) expect "the RPA Control Deployment" '^  name: rpa-browser-control$'; expect "the migration Job" '^kind: Job$'
      expect "the ServiceMonitor" '^kind: ServiceMonitor$'; expect "TLS in the pod" 'RPA_CONTROL_TLS_CERT_FILE'
      expect "the metrics token as a file" 'RPA_CONTROL_METRICS_TOKEN_FILE'; expect "probes by the health command" 'healthcheck.mjs"\]$'
      expect "the collector's Authorization value as a file" 'RPA_CONTROL_AUDIT_AUTHORIZATION_FILE'; expect "the console" 'RPA_CONTROL_OIDC_ISSUER'
      expect "RPA Control by the browser's tag" 'image: "ghcr.io/jb-n8n/rpa-control:1.63.0"$'
      expect "the source ranges as the service listener's peers" 'cidr: 198.51.100.0/24' ;;
    queue) expect "the RPA Queue Deployment" '^  name: rpa-browser-queue$'; expect "its migration Job" '^  name: rpa-browser-queue-migrate$'
      expect "RPA Queue by the browser's tag" 'image: "ghcr.io/jb-n8n/rpa-queue:1.63.0"$'; expect "TLS in the pod" 'RPA_QUEUE_TLS_CERT_FILE'
      expect "the Service's name as the address" 'value: "rpa-browser-queue.rpa.svc.cluster.local"'; expect "audit delivery" 'RPA_QUEUE_AUDIT_URL'
      expect "RPA Control beside it" '^  name: rpa-browser-control$'; expect "pool following" 'RPA_QUEUE_CONTROL_KEY_FILE' ;;
    eks-managed) expect "a ScaledObject" '^kind: ScaledObject$'; expect "the browser's PodMonitor" '^kind: PodMonitor$'
      expect "TLS on the browser's gate" 'BROWSER_GATE_TLS_CERT_FILE'
      expect_in "the browser's PodMonitor over HTTPS" PodMonitor rpa-browser '^      scheme: https$'
      expect_in "the browser's PodMonitor with the CA's ConfigMap" PodMonitor rpa-browser '^            name: rpa-ca$'
      expect_in "RPA Control's ServiceMonitor for kube-prometheus-stack" ServiceMonitor rpa-browser-control '^    release: kube-prometheus-stack$'
      expect_in "RPA Queue's ServiceMonitor for kube-prometheus-stack" ServiceMonitor rpa-browser-queue '^    release: kube-prometheus-stack$'
      expect_in "RPA Control's ServiceMonitor with its metrics token" ServiceMonitor rpa-browser-control '^          name: rpa-control-metrics$'
      expect_in "RPA Queue's ServiceMonitor with its metrics token" ServiceMonitor rpa-browser-queue '^          name: rpa-queue-metrics$'
      expect_in "RPA Control's ServiceMonitor with the CA ConfigMap" ServiceMonitor rpa-browser-control '^            name: rpa-ca$'
      expect_in "RPA Queue's ServiceMonitor with the CA ConfigMap" ServiceMonitor rpa-browser-queue '^            name: rpa-ca$'
      expect "the load balancer's TCP check" 'aws-load-balancer-healthcheck-protocol: "?TCP"?$'; refuse "a load balancer check on /healthz" 'healthcheck-path'
      expect_in "RPA Control's Deployment with 2 replicas" Deployment rpa-browser-control '^  replicas: 2$'
      expect_in "RPA Queue's Deployment with 2 replicas" Deployment rpa-browser-queue '^  replicas: 2$'
      expect "the internal network load balancer" 'aws-load-balancer-scheme: "?internal"?$'
      expect "audit delivery from RPA Queue" 'RPA_QUEUE_AUDIT_URL'; expect "audit delivery from RPA Control" 'RPA_CONTROL_AUDIT_URL' ;;
    aks-managed) expect "a ScaledObject" '^kind: ScaledObject$'; expect "the browser's PodMonitor" '^kind: PodMonitor$'
      expect "TLS on the browser's gate" 'BROWSER_GATE_TLS_CERT_FILE'
      expect_in "the browser's PodMonitor over HTTPS" PodMonitor rpa-browser '^      scheme: https$'
      expect_in "RPA Control's ServiceMonitor with its metrics token" ServiceMonitor rpa-browser-control '^          name: rpa-control-metrics$'
      expect_in "RPA Queue's ServiceMonitor with its metrics token" ServiceMonitor rpa-browser-queue '^          name: rpa-queue-metrics$'
      expect_in "RPA Control's Deployment with 2 replicas" Deployment rpa-browser-control '^  replicas: 2$'
      expect_in "RPA Queue's Deployment with 2 replicas" Deployment rpa-browser-queue '^  replicas: 2$'
      expect_in "the internal Azure load balancer" Service rpa-browser-control 'azure-load-balancer-internal: "?true"?$'
      expect_in "the load balancer in the machines' subnet" Service rpa-browser-control 'azure-load-balancer-internal-subnet: "?machines"?$'
      expect_in "only the source ranges at the load balancer" Service rpa-browser-control 'azure-deny-all-except-load-balancer-source-ranges: "?true"?$'
      expect_in "the machines' range as the source range" Service rpa-browser-control '^    - 10\.0\.64\.0/24$'
      expect_in "the machine's own address kept" Service rpa-browser-control '^  externalTrafficPolicy: Local$'
      expect_in "the service range cut out of the browser's egress" NetworkPolicy rpa-browser '^ +- 172\.16\.0\.0/16$'
      refuse "an AWS load balancer annotation" 'aws-load-balancer'
      expect "audit delivery from RPA Queue" 'RPA_QUEUE_AUDIT_URL'; expect "audit delivery from RPA Control" 'RPA_CONTROL_AUDIT_URL' ;;
    *) refuse "RPA Control without control" 'rpa-control'; refuse "RPA Queue without queue" 'rpa-queue' ;;
  esac
done
