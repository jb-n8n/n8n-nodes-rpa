#!/usr/bin/env bash
# Checks the rpa-browser chart without a cluster. Runs from any directory; exits non-zero on the first failure.
#   1. helm lint --strict with each value set in tests/values
#   2. helm template with each value set, validated by kubeconform -strict (Kubernetes schemas plus the CRD catalog for
#      KEDA ScaledObject, CiliumNetworkPolicy and PodMonitor)
#   3. renders that must fail, each with its message (no token secret, a token value, bad selectors or CIDRs, RPA Control's
#      secrets, replicas (1 or 2, and 2 only behind the NetworkPolicy), TLS mode and NetworkPolicy peers, ...)
#   4. assert.mjs: policy facts on the rendered objects (metadata address, ingress, drain, scalers and the KEDA demand
#      query, token, ports, and with control.enabled RPA Control's secrets as files, one and two replicas (rollout,
#      anti-affinity, budget), probes (the image's health command in every TLS mode), the metrics token and the
#      ServiceMonitor's authorization, Services,
#      NetworkPolicies, migration Job), and with queue.enabled RPA Queue's (RPA_QUEUE_* settings only, n8n's pods the only
#      peers of its service listener, no selector shared with the browser or RPA Control)
# Needs helm (3.x or 4.x), kubeconform and node; kubeconform downloads schemas, so it needs the network (cached after).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART="$(dirname "$HERE")"
KUBERNETES_VERSION="${KUBERNETES_VERSION:-1.31.0}"
# datreeio/CRDs-catalog pinned to a commit (main on 2026-10-18), so a catalog change can't change the result.
CRD_SCHEMAS='https://raw.githubusercontent.com/datreeio/CRDs-catalog/501527ab9c40c827144c8f45945b25a023e344ce/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json'

for tool in helm kubeconform node; do
  command -v "$tool" >/dev/null || { echo "render.sh: $tool is required" >&2; exit 1; }
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
CACHE="${KUBECONFORM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/kubeconform}"
mkdir -p "$CACHE"

SETS="$(node "$HERE/assert.mjs" --sets)"

# helm template's YAML as JSON, without a YAML library: a throwaway chart reads the rendered file and re-emits it as one
# Kubernetes List through Helm's own fromYaml/toJson.
mkdir -p "$WORK/tojson/templates"
printf 'apiVersion: v2\nname: tojson\nversion: 0.0.0\n' >"$WORK/tojson/Chart.yaml"
cat >"$WORK/tojson/templates/list.yaml" <<'EOF'
{{- $items := list }}
{{- range regexSplit "(?m)^---[ \t]*$" (.Files.Get "in.yaml") -1 }}
{{- $doc := fromYaml . }}
{{- if hasKey $doc "Error" }}{{ fail (printf "rendered output is not YAML: %v" (get $doc "Error")) }}{{ end }}
{{- if $doc }}{{ $items = append $items $doc }}{{ end }}
{{- end }}
{{ dict "apiVersion" "v1" "kind" "List" "items" $items | toJson }}
EOF
to_json() {
  cp "$1" "$WORK/tojson/in.yaml"
  helm template tojson "$WORK/tojson" | grep '^{'
}

echo "== helm lint"
# The -f arguments of a set: its value files in order (the fourth column of assert.mjs --sets).
value_files() {
  local f
  FILES=()
  for f in ${1//,/ }; do FILES+=(-f "$HERE/values/$f.yaml"); done
}

while read -r set release namespace files <&3; do
  value_files "$files"
  helm lint --strict "$CHART" --namespace "$namespace" "${FILES[@]}" >"$WORK/lint-$set.txt" 2>&1 \
    || { cat "$WORK/lint-$set.txt" >&2; echo "render.sh: helm lint failed for $set" >&2; exit 1; }
  echo "$set: $(grep -E 'linted' "$WORK/lint-$set.txt")"
done 3<<<"$SETS" # fd 3: nothing in the loop can eat the list from stdin

echo "== helm template | kubeconform"
while read -r set release namespace files <&3; do
  value_files "$files"
  helm template "$release" "$CHART" --namespace "$namespace" "${FILES[@]}" >"$WORK/$set.yaml"
  printf '%s: ' "$set"
  kubeconform -strict -summary -kubernetes-version "$KUBERNETES_VERSION" -cache "$CACHE" \
    -schema-location default -schema-location "$CRD_SCHEMAS" "$WORK/$set.yaml"
  to_json "$WORK/$set.yaml" >"$WORK/$set.json"
done 3<<<"$SETS" # fd 3: nothing in the loop can eat the list from stdin

echo "== renders that must fail"
BASE=(-f "$HERE/values/keda.yaml")
must_fail() { # must_fail <description> <message regex> <helm template args...>
  local what="$1" pattern="$2"
  shift 2
  if helm template rpa-browser "$CHART" --namespace rpa "$@" >"$WORK/out.txt" 2>"$WORK/err.txt"; then
    echo "render.sh: expected the render to fail: $what" >&2
    exit 1
  fi
  grep -Eq "$pattern" "$WORK/err.txt" || {
    echo "render.sh: $what failed without the expected message /$pattern/:" >&2
    cat "$WORK/err.txt" >&2
    exit 1
  }
  echo "ok: $what"
}
must_fail 'no values at all: the token secret comes first' 'token.existingSecret is required'
must_fail 'no token.existingSecret' 'token.existingSecret is required' "${BASE[@]}" --set token.existingSecret=
must_fail 'a token value instead of a secret' "token.*(value|additional)" "${BASE[@]}" --set token.value=abcdefabcdefabcdefabcdefabcdefabcdef
must_fail 'no image repository' 'image.repository is required' "${BASE[@]}" --set image.repository=
must_fail 'neither image tag nor digest' 'image.tag or image.digest' "${BASE[@]}" --set image.tag=
must_fail 'keda without a Prometheus address' 'autoscaling.prometheus.serverAddress' "${BASE[@]}" \
  --set autoscaling.mode=keda --set autoscaling.prometheus.serverAddress=
must_fail 'an unknown autoscaling mode' 'autoscaling.mode' "${BASE[@]}" --set autoscaling.mode=vpa
must_fail 'a NetworkPolicy without an n8n pod selector' 'n8n.podSelector' "${BASE[@]}" --set n8n.podSelector=null
must_fail 'the metadata address as an allowed CIDR' '169.254.169.254' "${BASE[@]}" --set 'egress.allowedCIDRs={169.254.169.254/32}'
must_fail 'IPv4 link-local as an allowed CIDR' 'inside the metadata range 169.254.0.0/16' "${BASE[@]}" --set 'egress.allowedCIDRs={169.254.0.0/16}'
must_fail 'IPv6 link-local as an allowed CIDR' 'inside the metadata range fe80::/10' "${BASE[@]}" --set 'egress.allowedCIDRs={fe80::/64}'
must_fail "Azure's WireServer as an allowed CIDR" '168.63.129.16' "${BASE[@]}" --set 'egress.allowedCIDRs={168.63.129.16/32}'
must_fail 'a DNS ipBlock on the metadata address' 'egress.dns.ipBlocks.*169.254.169.254' "${BASE[@]}" --set 'egress.dns.ipBlocks={169.254.169.254/32}'
must_fail 'a bare * FQDN' 'fqdns' "${BASE[@]}" --set 'egress.fqdns={*}'
must_fail 'a top-level-domain wildcard FQDN' 'fqdns' "${BASE[@]}" --set 'egress.fqdns={*.com}'
must_fail 'a *.* FQDN' 'fqdns' "${BASE[@]}" --set 'egress.fqdns={*.*}'
must_fail 'a bare * FQDN past the schema (the template refuses it too)' 'egress.fqdns: "\*" is not' "${BASE[@]}" \
  --skip-schema-validation --set 'egress.fqdns={*}'
must_fail 'the IPv6 metadata address as an allowed CIDR' 'fd00:ec2::254' "${BASE[@]}" --set 'egress.allowedCIDRs={fd00:ec2::254/128}'
must_fail 'an except that covers a whole allowed CIDR' 'covers all of' "${BASE[@]}" --set 'egress.allowedCIDRs={10.1.0.0/16}'
must_fail 'a malformed CIDR' 'not an IPv4 or IPv6 CIDR' "${BASE[@]}" --set 'egress.allowedCIDRs={10.0.0.0}'
must_fail 'a CPU HPA without a CPU request' 'resources.requests.cpu' "${BASE[@]}" \
  --set autoscaling.mode=hpa-cpu --set resources.requests.cpu=null
must_fail 'a typo in an egress value' 'egress.*(allowedCidrs|additional)' "${BASE[@]}" --set 'egress.allowedCidrs={1.2.3.0/24}'
must_fail 'sessionsPerReplica above the gate limit' 'sessionsPerReplica' "${BASE[@]}" --set sessionsPerReplica=65
must_fail 'drainSeconds 0 (the gate takes 1-86400)' 'drainSeconds' "${BASE[@]}" --set drainSeconds=0
must_fail 'autoscaling.min above autoscaling.max' 'autoscaling.min .* above autoscaling.max' "${BASE[@]}" \
  --set autoscaling.min=5 --set autoscaling.max=3
must_fail 'KEDA with the metrics port closed by the NetworkPolicy' 'metrics.from' "${BASE[@]}" --set metrics.from=null
# Metrics need a metrics token from a Secret of its own; a peer in metrics.from names whom it admits.
must_fail 'KEDA without a metrics token Secret' 'need metrics.token.existingSecret' "${BASE[@]}" --set metrics.token.existingSecret= \
  --set metrics.podMonitor.enabled=false
must_fail 'a PodMonitor without a metrics token Secret' 'need metrics.token.existingSecret' "${BASE[@]}" --set metrics.token.existingSecret= \
  --set autoscaling.mode=hpa-cpu --set resources.requests.cpu=500m
must_fail 'the gate token Secret as the metrics token Secret' 'names the Secret of the gate token' "${BASE[@]}" \
  --set metrics.token.existingSecret=rpa-browser-token
must_fail 'an empty podSelector in metrics.from' 'metrics.from .*podSelector of a peer is empty' "${BASE[@]}" \
  --set-json 'metrics.from=[{"podSelector":{}}]'
must_fail 'an empty namespaceSelector in metrics.from' 'metrics.from .*namespaceSelector of a peer is empty' "${BASE[@]}" \
  --set-json 'metrics.from=[{"namespaceSelector":{},"podSelector":{"matchLabels":{"app":"prometheus"}}}]'
# The rate window of runs waiting is five scrape intervals, so the interval must read as hours, minutes and seconds.
must_fail 'KEDA with a scrape interval in milliseconds' 'metrics.podMonitor.interval must be a scrape interval' "${BASE[@]}" \
  --set-string metrics.podMonitor.interval=500ms
must_fail 'KEDA with a scrape interval of 0s' 'metrics.podMonitor.interval must be a scrape interval' "${BASE[@]}" \
  --set-string metrics.podMonitor.interval=0s
must_fail 'KEDA with a scrape interval without a unit' 'metrics.podMonitor.interval must be a scrape interval' "${BASE[@]}" \
  --set-string metrics.podMonitor.interval=15
# TLS on the gate: the certificate and its key in a Secret of their own, never the gate token's or the metrics token's.
must_fail 'the gate token Secret as the TLS Secret' 'tls.existingSecret names the Secret of the gate token' "${BASE[@]}" \
  --set tls.existingSecret=rpa-browser-token
must_fail 'the metrics token Secret as the TLS Secret' 'tls.existingSecret names the Secret of the metrics token' "${BASE[@]}" \
  --set tls.existingSecret=rpa-browser-metrics
must_fail 'a typo in a tls value' 'tls.*(certkey|additional)' "${BASE[@]}" --set tls.certkey=tls.crt
# With TLS and no caConfigMap the PodMonitor checks the Service's name against Prometheus's own roots.
helm template rpa-browser "$CHART" --namespace rpa "${BASE[@]}" -f "$HERE/values/browser-tls.yaml" --set metrics.podMonitor.caConfigMap.name= \
  >"$WORK/browser-tls-roots.yaml"
got="$(sed -n '/^      scheme: https$/,/^      relabelings:$/p' "$WORK/browser-tls-roots.yaml" | tr -d ' ' | tr '\n' ' ')"
[ "$got" = 'scheme:https tlsConfig: serverName:rpa-browser.rpa.svc.cluster.local relabelings: ' ] \
  || { echo "render.sh: with tls and no metrics.podMonitor.caConfigMap the PodMonitor must name only the server: got $got" >&2; exit 1; }
# Without tls.existingSecret a caConfigMap changes nothing: the render is the one without it.
helm template rpa-browser "$CHART" --namespace rpa "${BASE[@]}" >"$WORK/browser-plain.yaml"
helm template rpa-browser "$CHART" --namespace rpa "${BASE[@]}" --set metrics.podMonitor.caConfigMap.name=rpa-browser-ca >"$WORK/browser-plain-ca.yaml"
cmp -s "$WORK/browser-plain.yaml" "$WORK/browser-plain-ca.yaml" \
  || { echo "render.sh: without tls.existingSecret, metrics.podMonitor.caConfigMap must render nothing" >&2; exit 1; }
echo "ok: with tls the PodMonitor names the server and, when given, the CA's ConfigMap; without tls nothing of it renders"

# RPA Control (control.enabled): the same rule for every secret (an existing Secret, mounted as a file), one or two
# replicas, the one address, and a NetworkPolicy per listener.
CONTROL=(-f "$HERE/values/control-pod.yaml")
PROXY=(-f "$HERE/values/control-proxy.yaml")
must_fail 'control: no image repository' 'control.image.repository is required' "${CONTROL[@]}" --set control.image.repository=
must_fail 'control: neither image tag nor digest, and no browser tag to take' 'control.image.tag or control.image.digest' "${CONTROL[@]}" --set control.image.tag= \
  --set image.tag= --set image.digest=sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210
must_fail 'control: three replicas (one leads; a third adds no capacity)' 'control.replicas' "${CONTROL[@]}" --set control.replicas=3
must_fail 'control: three replicas past the schema (the template refuses it too)' 'control.replicas must be 1 or 2' "${CONTROL[@]}" \
  --skip-schema-validation --set control.replicas=3
must_fail 'control: no replica' 'control.replicas' "${CONTROL[@]}" --set control.replicas=0
must_fail 'control: two replicas without the NetworkPolicy (the admin listener would stay on the loopback, out of the hop)' \
  'control.replicas 2 needs networkPolicy.enabled' "${CONTROL[@]}" --set networkPolicy.enabled=false --set control.serviceMonitor.enabled=false \
  --set control.console.issuer= --set control.console.clientId= --set control.console.clientSecret.existingSecret= --set control.console.url= \
  --set control.console.caConfigMap.name=
must_fail 'control: no public host' 'control.publicHosts is required' "${CONTROL[@]}" --set control.publicHosts=null
must_fail 'control: a URL as a public host' 'publicHosts' "${CONTROL[@]}" --set 'control.publicHosts={https://rpa.example.com}'
must_fail 'control: no database URL secret' 'control.database.urlSecret.name is required' "${CONTROL[@]}" --set control.database.urlSecret.name=
must_fail 'control: a database URL as a value' 'control.database.*(url|additional)' "${CONTROL[@]}" \
  --set control.database.url=postgres://app:pw@db/rpa_control
must_fail 'control: an admin key as a value' 'control.adminKey.*(value|additional)' "${CONTROL[@]}" --set control.adminKey.value=rpa_ak_x
must_fail 'control: an admin key without its expiry' 'control.adminKey.expires' "${CONTROL[@]}" --set control.adminKey.expires=
must_fail 'control: a console client secret as a value' 'control.console.clientSecret.*(value|additional)' "${CONTROL[@]}" --set control.console.clientSecret.value=s3cret
must_fail 'control: the console without its client secret' 'control.console.clientSecret.existingSecret is required' "${CONTROL[@]}" --set control.console.clientSecret.existingSecret=
must_fail 'control: the console without the identity provider in egress' 'control.console.identityProviderTo is required' "${CONTROL[@]}" --set control.console.identityProviderTo=null
must_fail 'control: the console without the NetworkPolicy (no admin Service)' 'control.console needs networkPolicy.enabled' "${CONTROL[@]}" --set networkPolicy.enabled=false \
  --set control.serviceMonitor.enabled=false
must_fail 'control: the console with nothing admitted to the admin listener' 'control.console needs control.networkPolicy.admin.from' "${CONTROL[@]}" \
  --set control.networkPolicy.admin.from=null --set control.serviceMonitor.enabled=false
must_fail 'control: console values without the issuer' 'control.console.issuer is required' "${CONTROL[@]}" --set control.console.issuer=
must_fail 'control: the console CA without the issuer' 'control.console.issuer is required' "${CONTROL[@]}" --set control.console.issuer= \
  --set control.console.clientId= --set control.console.clientSecret.existingSecret= --set control.console.url=
must_fail 'control: the console CA as a value' 'control.console.caConfigMap.*(pem|additional)' "${CONTROL[@]}" --set control.console.caConfigMap.pem=x
must_fail 'control: migrations on without the owner role' 'control.database.migrate.urlSecret.name is required' "${CONTROL[@]}" \
  --set control.database.migrate.urlSecret.name=
must_fail 'control: TLS in the pod without a certificate secret' 'control.tls.existingSecret is required' "${CONTROL[@]}" --set control.tls.existingSecret=
must_fail 'control: an unknown TLS mode' 'control.tls.mode' "${CONTROL[@]}" --set control.tls.mode=passthrough
must_fail 'control: a post-quantum mode it does not know' 'control/tls/postQuantum' "${CONTROL[@]}" --set control.tls.postQuantum=required
must_fail 'control: require with TLS at a proxy (TLS ends before RPA Control)' \
  'control.tls.postQuantum require needs control.tls.mode pod: with mode proxy, TLS ends at the proxy in front, before RPA Control' \
  "${PROXY[@]}" --set control.tls.postQuantum=require
must_fail 'control: trusted proxies while the pod serves TLS' 'control.trustedProxies .*tls.mode proxy' "${CONTROL[@]}" \
  --set 'control.trustedProxies={10.0.0.0/8}'
must_fail 'control: TLS at a proxy with the plain listener on a load balancer' 'control.service.type must be ClusterIP' "${PROXY[@]}" \
  --set control.service.type=LoadBalancer
must_fail 'control: an Ingress while the pod serves TLS' 'control.ingress.enabled .*tls.mode proxy' "${CONTROL[@]}" --set control.ingress.enabled=true
must_fail 'control: no database peers behind the NetworkPolicy' 'control.networkPolicy.database.to is required' "${CONTROL[@]}" \
  --set control.networkPolicy.database.to=null
# An empty service.from is taken from the load balancer's source ranges only where the two are one rule (TLS in the pod,
# LoadBalancer, externalTrafficPolicy Local); everywhere else it stays empty and is refused.
must_fail 'control: no service listener peers behind the NetworkPolicy, and no source ranges' 'control.networkPolicy.service.from is required' \
  "${CONTROL[@]}" --set control.networkPolicy.service.from=null --set control.service.loadBalancerSourceRanges=null
must_fail 'control: no service listener peers, with externalTrafficPolicy Cluster (the pod sees node addresses)' 'control.networkPolicy.service.from is required' \
  "${CONTROL[@]}" --set control.networkPolicy.service.from=null --set control.service.externalTrafficPolicy=Cluster
must_fail 'control: no service listener peers, with a ClusterIP Service' 'control.networkPolicy.service.from is required' \
  "${CONTROL[@]}" --set control.networkPolicy.service.from=null --set control.service.type=ClusterIP
must_fail 'control: no service listener peers, with TLS at the proxy' 'control.networkPolicy.service.from is required' \
  "${PROXY[@]}" --set control.networkPolicy.service.from=null --set 'control.service.loadBalancerSourceRanges={198.51.100.0/24}'
must_fail 'control: a source range that is not a CIDR, taken for the service listener' 'not an IPv4 or IPv6 CIDR' \
  "${CONTROL[@]}" --set control.networkPolicy.service.from=null --set 'control.service.loadBalancerSourceRanges={198.51.100.0}'
must_fail 'control: an address range on the admin listener' 'control.networkPolicy.admin.from' "${CONTROL[@]}" \
  --set 'control.networkPolicy.admin.from[0].ipBlock.cidr=10.0.0.0/8'
must_fail 'control: an empty selector on the admin listener (every namespace)' 'control.networkPolicy.admin.from.*empty' "${CONTROL[@]}" \
  --set-json 'control.networkPolicy.admin.from=[{"namespaceSelector":{}}]'
must_fail 'control: a ServiceMonitor that the admin NetworkPolicy would block' 'control.serviceMonitor.*control.networkPolicy.admin.from' "${CONTROL[@]}" \
  --set control.networkPolicy.admin.from=null
must_fail 'control: a ServiceMonitor without the NetworkPolicy (the admin listener stays on the loopback)' 'control.serviceMonitor.*networkPolicy.enabled' "${CONTROL[@]}" \
  --set networkPolicy.enabled=false
must_fail 'control: a metadata range as the database' 'control.networkPolicy.database.to.*metadata' "${CONTROL[@]}" \
  --set 'control.networkPolicy.database.to[0].ipBlock.cidr=0.0.0.0/0'
# Audit delivery: the address, its HMAC key from an existing Secret, HTTPS only and always verified.
must_fail 'control: an audit address without its key Secret' 'control.audit.hmacKeySecret.name is required with control.audit.url' "${CONTROL[@]}" \
  --set control.audit.hmacKeySecret.name=
must_fail 'control: an audit key Secret without the address' 'need control.audit.url' "${CONTROL[@]}" --set control.audit.url=
must_fail 'control: an audit address over plain HTTP' 'control.audit.url' "${CONTROL[@]}" --set control.audit.url=http://siem.example.com/rpa-audit
must_fail 'control: an audit address with a query (where a token would be a value)' 'control.audit.url' "${CONTROL[@]}" \
  --set 'control.audit.url=https://siem.example.com/rpa-audit?token=abc'
must_fail 'control: an audit HMAC key as a value' 'control.audit.*(hmacKey|additional)' "${CONTROL[@]}" --set control.audit.hmacKey=abcdefabcdefabcdefabcdefabcdefabcdef
# The collector's Authorization value: from an existing Secret only, and only with the address.
must_fail 'control: an audit Authorization Secret without the address' 'control.audit.authorizationSecret.*need control.audit.url' "${PROXY[@]}" \
  --set control.audit.authorizationSecret.name=rpa-control-audit
must_fail 'control: an audit Authorization value as a value' 'control.audit.*(authorization|additional)' "${CONTROL[@]}" --set control.audit.authorization=abc
must_fail "control: no switch to skip the collector's certificate check" 'control.audit.*(insecureSkipVerify|additional)' "${CONTROL[@]}" \
  --set control.audit.insecureSkipVerify=true
must_fail 'control: an audit address behind the NetworkPolicy without the collector' 'control.networkPolicy.audit.to is required' "${CONTROL[@]}" \
  --set control.networkPolicy.audit.to=null
must_fail 'control: a metadata address as the identity provider' 'control.console.identityProviderTo: 168.63.129.16/32 is inside the metadata range' \
  "${CONTROL[@]}" --set 'control.console.identityProviderTo[0].ipBlock.cidr=168.63.129.16/32'
must_fail 'control: a metadata range as the audit collector' 'control.networkPolicy.audit.to.*metadata' "${CONTROL[@]}" \
  --set 'control.networkPolicy.audit.to[0].ipBlock.cidr=169.254.169.254/32'

# RPA Queue (queue.enabled): the same rules as RPA Control's, without the machines' keys, and a database, certificate and
# admin key of its own beside RPA Control.
QUEUE=(-f "$HERE/values/queue.yaml")
BOTH=(-f "$HERE/values/control-pod.yaml" -f "$HERE/values/control-queue.yaml")
must_fail 'queue: no certificate' 'queue.tls.existingSecret is required: a kubernetes.io/tls Secret whose certificate names rpa-browser-queue.rpa.svc.cluster.local' \
  "${QUEUE[@]}" --set queue.tls.existingSecret=
must_fail 'queue: no database' 'queue.database.urlSecret.name is required' "${QUEUE[@]}" --set queue.database.urlSecret.name=
must_fail 'queue: three replicas past the schema' 'queue.replicas must be 1 or 2' "${QUEUE[@]}" --skip-schema-validation --set queue.replicas=3
must_fail 'queue: two replicas without the NetworkPolicy' 'queue.replicas 2 needs networkPolicy.enabled' "${QUEUE[@]}" \
  --set networkPolicy.enabled=false --set queue.serviceMonitor.enabled=false
must_fail 'queue: no database peer behind the NetworkPolicy' 'queue.networkPolicy.database.to is required' "${QUEUE[@]}" --set queue.networkPolicy.database.to=null
must_fail "queue: RPA Control's database" 'RPA Queue and RPA Control each need a database of their own' "${BOTH[@]}" \
  --set queue.database.urlSecret.name=rpa-control-db-app
must_fail "queue: RPA Control's owner role" 'RPA Queue and RPA Control each need a database of their own' "${BOTH[@]}" \
  --set queue.database.migrate.urlSecret.name=rpa-control-db-owner
must_fail "queue: RPA Control's certificate" 'RPA Queue needs a certificate of its own' "${BOTH[@]}" --set queue.tls.existingSecret=rpa-control-tls
must_fail "queue: RPA Control's admin key" 'RPA Queue needs an admin key of its own' "${BOTH[@]}" --set queue.adminKey.existingSecret=rpa-control-admin-key
must_fail 'queue: an address range as an n8n peer' 'queue.networkPolicy.service.from.*(ipBlock|additional)' "${QUEUE[@]}" \
  --set-json 'queue.networkPolicy.service.from=[{"ipBlock":{"cidr":"10.0.0.0/8"}}]'
must_fail 'queue: every pod as an n8n peer' 'queue.networkPolicy.service.from \(other n8n pods, by their labels\)' "${QUEUE[@]}" \
  --set-json 'queue.networkPolicy.service.from=[{"podSelector":{}}]'
for key in approveNewMachines requirePolicy trustedProxies service ingress; do
  must_fail "queue: no $key (the machines' only)" "/queue.*additional properties '$key' not allowed" "${QUEUE[@]}" --set-json "queue.$key=true"
done
must_fail 'queue: no TLS mode (TLS is always in the pod)' "/queue/tls.*additional properties 'mode' not allowed" "${QUEUE[@]}" --set queue.tls.mode=proxy
must_fail 'queue: a database URL as a value' 'queue.database.*(url|additional)' "${QUEUE[@]}" --set queue.database.url=postgres://x
# Following the pools' machines (queue.control): the key is a file from an existing Secret, never a value; nothing of it
# without the address; the address has no path; and its way out is named unless RPA Control is in this release.
FOLLOW=(--set queue.control.url=https://rpa.example.com --set queue.control.keySecret.name=rpa-queue-control-key)
must_fail 'queue: following without a key' 'queue.control.keySecret.name is required with queue.control.url' "${QUEUE[@]}" --set queue.control.url=https://rpa.example.com
must_fail 'queue: a client key as a value' 'queue.*control.*(key|additional)' "${QUEUE[@]}" "${FOLLOW[@]}" --set queue.control.key=rpa_ck_x
must_fail 'queue: a key without the address' 'need queue.control.url' "${QUEUE[@]}" --set queue.control.keySecret.name=rpa-queue-control-key
must_fail 'queue: an address with a path' 'queue.*control.*url' "${QUEUE[@]}" "${FOLLOW[@]}" --set queue.control.url=https://rpa.example.com/v1
must_fail 'queue: following without RPA Control in the release and no way out' 'queue.networkPolicy.control.to is required with queue.control.url' \
  "${QUEUE[@]}" "${FOLLOW[@]}"
must_fail 'queue: following RPA Control behind a proxy of this release with no way out' 'queue.networkPolicy.control.to is required with queue.control.url' \
  -f "$HERE/values/control-proxy.yaml" -f "$HERE/values/control-queue.yaml" "${FOLLOW[@]}"
must_fail 'queue: the way to RPA Control on the metadata address' 'queue.networkPolicy.control.to: 169.254.169.254/32 overlaps the metadata range' \
  "${QUEUE[@]}" "${FOLLOW[@]}" --set-json 'queue.networkPolicy.control.to=[{"ipBlock":{"cidr":"169.254.169.254/32"}}]'

echo "== defaults"
# Two browser pods by default, with a fixed count as with an autoscaler (autoscaling.min, asserted in assert.mjs).
helm template rpa-browser "$CHART" --namespace rpa "${BASE[@]}" --set autoscaling.mode=none >"$WORK/fixed.yaml"
grep -Eq '^  replicas: 2$' "$WORK/fixed.yaml" || { echo "render.sh: autoscaling.mode none must default to 2 replicas" >&2; exit 1; }
echo "ok: a fixed count defaults to 2 replicas"
helm template rpa-browser "$CHART" --namespace rpa "${BASE[@]}" --set spreadAcrossNodes=false >"$WORK/nospread.yaml"
! grep -q 'topologySpreadConstraints' "$WORK/nospread.yaml" || { echo "render.sh: spreadAcrossNodes=false must render no spread" >&2; exit 1; }
helm template rpa-browser "$CHART" --namespace rpa "${BASE[@]}" \
  --set 'topologySpreadConstraints[0].maxSkew=2' --set 'topologySpreadConstraints[0].topologyKey=topology.kubernetes.io/zone' \
  --set 'topologySpreadConstraints[0].whenUnsatisfiable=DoNotSchedule' >"$WORK/ownspread.yaml"
[ "$(grep -c 'topologyKey' "$WORK/ownspread.yaml")" = 1 ] && grep -q 'topology.kubernetes.io/zone' "$WORK/ownspread.yaml" \
  || { echo "render.sh: topologySpreadConstraints of your own must replace the default spread" >&2; exit 1; }
echo "ok: spreadAcrossNodes off renders none, and your own constraints replace it"

# Without the NetworkPolicy the admin listener stays on the pod's loopback, and no admin Service points at it.
not_browser() { # the rendered documents of $1 that are not the browser service's
  node -e 'const fs = require("node:fs"); process.stdout.write(fs.readFileSync(process.argv[1], "utf8").split(/^---$/m).filter((d) => !/app\.kubernetes\.io\/name: rpa-browser$/m.test(d)).join("---"))' "$1"
}
NO_CONSOLE=(--set control.console.issuer= --set control.console.clientId= --set control.console.clientSecret.existingSecret= --set control.console.url=
  --set control.console.caConfigMap.name=)
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" "${NO_CONSOLE[@]}" --set networkPolicy.enabled=false --set control.serviceMonitor.enabled=false \
  --set control.replicas=1 >"$WORK/control-nonp.yaml"
grep -q 'value: "127.0.0.1:8081"' "$WORK/control-nonp.yaml" && ! grep -q 'name: rpa-control-admin$' "$WORK/control-nonp.yaml" \
  || { echo "render.sh: without the NetworkPolicy the admin listener must stay on 127.0.0.1 with no admin Service" >&2; exit 1; }
! grep -q 'kind: NetworkPolicy' "$WORK/control-nonp.yaml" || { echo "render.sh: networkPolicy.enabled=false must render no NetworkPolicy" >&2; exit 1; }
echo "ok: without the NetworkPolicy the admin listener stays on the loopback"
# TLS at a proxy trusts no proxy by default; a range you give is passed on as it is.
helm template rpa-browser "$CHART" --namespace automation "${PROXY[@]}" --set 'control.trustedProxies={10.42.7.0/28}' >"$WORK/control-trusted.yaml"
grep -A1 'name: RPA_CONTROL_TRUSTED_PROXIES' "$WORK/control-trusted.yaml" | grep -q 'value: "10.42.7.0/28"' \
  || { echo "render.sh: control.trustedProxies must reach RPA_CONTROL_TRUSTED_PROXIES" >&2; exit 1; }
echo "ok: control.trustedProxies is passed on as given"
# control.tls.postQuantum prefer (the default) changes nothing: the render is the same with and without it, and sets no
# RPA_CONTROL_TLS_POST_QUANTUM. In every TLS mode the probes run the image's health command, which sends the health
# token: no probe asks /healthz itself (it refuses a request without the token), and every mode asks the service listener.
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" >"$WORK/control-default.yaml"
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" --set control.tls.postQuantum=prefer >"$WORK/control-prefer.yaml"
cmp -s "$WORK/control-default.yaml" "$WORK/control-prefer.yaml" \
  || { echo "render.sh: control.tls.postQuantum prefer must render as the default" >&2; exit 1; }
! grep -q 'RPA_CONTROL_TLS_POST_QUANTUM' "$WORK/control-default.yaml" \
  || { echo "render.sh: control.tls.postQuantum prefer must set no RPA_CONTROL_TLS_POST_QUANTUM" >&2; exit 1; }
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" --set control.tls.postQuantum=require >"$WORK/control-require.yaml"
helm template rpa-browser "$CHART" --namespace automation "${PROXY[@]}" >"$WORK/control-proxy-mode.yaml"
for f in control-default control-require control-proxy-mode; do
  ! grep -Eq 'httpGet|tcpSocket|path: /healthz' <(not_browser "$WORK/$f.yaml") \
    || { echo "render.sh: $f: an RPA Control probe asks /healthz without the health token" >&2; exit 1; }
  [ "$(grep -c 'command: \["node", "/opt/rpa-control/healthcheck.mjs"' "$WORK/$f.yaml")" = 2 ] \
    || { echo "render.sh: $f: readiness and liveness must both run the health command" >&2; exit 1; }
done
! grep -q -- '--admin-listener' "$WORK/control-default.yaml" "$WORK/control-require.yaml" "$WORK/control-proxy-mode.yaml" \
  || { echo "render.sh: the probes ask the service listener in every TLS mode" >&2; exit 1; }
echo "ok: control.tls.postQuantum prefer renders as the default; every TLS mode probes with the health command"
# The ServiceMonitor scrapes HTTPS with TLS in the pod (assert.mjs). With TLS at a proxy it scrapes plain HTTP as before,
# and control.serviceMonitor.caConfigMap is not used.
helm template rpa-browser "$CHART" --namespace automation "${PROXY[@]}" --set control.serviceMonitor.enabled=true \
  --set control.metricsToken.existingSecret=rpa-control-metrics --set 'control.networkPolicy.admin.from[0].podSelector.matchLabels.app=prometheus' \
  --set control.serviceMonitor.caConfigMap.name=rpa-control-ca >"$WORK/control-proxy-monitor.yaml"
grep -q '^      scheme: http$' "$WORK/control-proxy-monitor.yaml" \
  && ! grep -Eq 'scheme: https|tlsConfig|rpa-control-ca' <(not_browser "$WORK/control-proxy-monitor.yaml") \
  || { echo "render.sh: with control.tls.mode proxy the ServiceMonitor scrapes plain HTTP" >&2; exit 1; }
echo "ok: with TLS at a proxy the ServiceMonitor scrapes plain HTTP"
# A ServiceMonitor needs the metrics token's Secret; without control.metricsToken nothing of it is rendered.
must_fail 'control: a ServiceMonitor without the metrics token (every scrape would be refused)' \
  'control.serviceMonitor.enabled needs control.metricsToken.existingSecret' "${CONTROL[@]}" --set control.metricsToken.existingSecret=
must_fail 'queue: a ServiceMonitor without the metrics token (every scrape would be refused)' \
  'queue.serviceMonitor.enabled needs queue.metricsToken.existingSecret' -f "$HERE/values/queue.yaml" --set queue.metricsToken.existingSecret=
must_fail 'control: a metrics token as a value' 'control.metricsToken.*(value|additional)' "${CONTROL[@]}" --set control.metricsToken.value=rpa_mt_x
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" --set control.serviceMonitor.enabled=false --set control.metricsToken.existingSecret= \
  >"$WORK/control-nometrics.yaml"
! grep -Eq 'METRICS_TOKEN_FILE|name: metrics-token$|kind: ServiceMonitor' <(not_browser "$WORK/control-nometrics.yaml") \
  || { echo "render.sh: without control.metricsToken nothing of the metrics token may be rendered" >&2; exit 1; }
echo "ok: a ServiceMonitor needs the metrics token, and none renders nothing of it"
# An existing release upgrades in place: control.enabled false (the default) renders no RPA Control object.
helm template rpa-browser "$CHART" --namespace rpa "${BASE[@]}" >"$WORK/before.yaml"
! grep -q 'rpa-control' "$WORK/before.yaml" || { echo "render.sh: control.enabled false must render nothing of RPA Control" >&2; exit 1; }
echo "ok: control off renders no RPA Control object"
# queue.enabled false (the default) renders no RPA Queue object; with RPA Queue on, RPA Control's objects are byte for
# byte as without it, and RPA Queue's address is its Service in the cluster.
! grep -q 'rpa-queue\|RPA_QUEUE_' "$WORK/before.yaml" || { echo "render.sh: queue.enabled false must render nothing of RPA Queue" >&2; exit 1; }
helm template rpa "$CHART" --namespace rpa "${BOTH[@]}" >"$WORK/control-queue-all.yaml"
not_queue() { # the rendered documents of $1 that are not RPA Queue's
  node -e 'const fs = require("node:fs"); process.stdout.write(fs.readFileSync(process.argv[1], "utf8").split(/^---$/m).filter((d) => !/app\.kubernetes\.io\/name: rpa-queue$/m.test(d)).join("---"))' "$1"
}
cmp -s <(not_queue "$WORK/control-default.yaml") <(not_queue "$WORK/control-queue-all.yaml") \
  || { echo "render.sh: with queue.enabled RPA Control's objects must render as without it" >&2; exit 1; }
grep -A1 'name: RPA_QUEUE_PUBLIC_HOSTS' "$WORK/control-queue-all.yaml" | grep -q 'value: "rpa-queue.rpa.svc.cluster.local"' \
  || { echo "render.sh: an empty queue.publicHosts must be the Service's name in the cluster" >&2; exit 1; }
echo "ok: queue off renders no RPA Queue object; with it on, RPA Control renders as before"
# Following the pools' machines is off unless queue.control.url is set: with its values left empty the render is byte
# for byte the default one and names nothing of it. On, through RPA Control of this release, only three objects change:
# RPA Queue's Deployment, its new egress policy to RPA Control and RPA Control's service policy.
helm template rpa "$CHART" --namespace rpa "${BOTH[@]}" --set queue.control.url= --set queue.control.keySecret.name= \
  --set queue.control.caConfigMap.name= --set queue.networkPolicy.control.to=null >"$WORK/follow-off.yaml"
cmp -s "$WORK/control-queue-all.yaml" "$WORK/follow-off.yaml" \
  || { echo "render.sh: queue.control's empty values must render as the default" >&2; exit 1; }
! grep -Eq 'RPA_QUEUE_CONTROL_|name: rpa-queue-control$|name: control-(key|ca)$' "$WORK/control-queue-all.yaml" \
  || { echo "render.sh: without queue.control.url nothing of following the pools' machines may be rendered" >&2; exit 1; }
helm template rpa "$CHART" --namespace rpa "${BOTH[@]}" -f "$HERE/values/queue-follow.yaml" >"$WORK/follow-on.yaml"
unchanged() { # the rendered documents of $1 but the three that following the pools' machines changes
  node -e 'const fs = require("node:fs"); const skip = [/^kind: Deployment\nmetadata:\n  name: rpa-queue$/m, /^kind: NetworkPolicy\nmetadata:\n  name: rpa-(control|queue-control)$/m]; process.stdout.write(fs.readFileSync(process.argv[1], "utf8").split(/^---$/m).filter((d) => !skip.some((r) => r.test(d))).join("---"))' "$1"
}
cmp -s <(unchanged "$WORK/control-queue-all.yaml") <(unchanged "$WORK/follow-on.yaml") \
  || { echo "render.sh: queue.control.url must change only RPA Queue's Deployment, its policy to RPA Control and RPA Control's service policy" >&2; exit 1; }
# Without RPA Control in the release, the way out is queue.networkPolicy.control.to on the address's port.
helm template rpa-browser "$CHART" --namespace rpa "${QUEUE[@]}" "${FOLLOW[@]}" --set queue.control.url=https://rpa.example.com:8443 \
  --set-json 'queue.networkPolicy.control.to=[{"ipBlock":{"cidr":"10.0.30.0/24"}}]' >"$WORK/follow-to.yaml"
grep -A30 'name: rpa-browser-queue-control$' "$WORK/follow-to.yaml" | sed -n '/egress:/,$p' | tr -d ' ' | tr '\n' ' ' \
  | grep -q '^egress: -to: -ipBlock: cidr:10.0.30.0/24 ports: -port:8443 protocol:TCP ' \
  || { echo "render.sh: queue.networkPolicy.control.to must open egress on the port of queue.control.url only" >&2; exit 1; }
echo "ok: following the pools' machines renders nothing while off; on, it changes three objects, its way out on the address's port"
# Without control.audit.url nothing changes: the render is the same as with no audit values at all.
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" --set control.audit.url= --set control.audit.hmacKeySecret.name= \
  --set control.audit.authorizationSecret.name= --set control.audit.caConfigMap.name= --set control.networkPolicy.audit.to=null \
  >"$WORK/control-noaudit.yaml"
! grep -Eq 'RPA_CONTROL_AUDIT_|name: audit-' "$WORK/control-noaudit.yaml" \
  || { echo "render.sh: without control.audit.url nothing of audit delivery may be rendered" >&2; exit 1; }
# The collector's port comes from the address: 443 when it names none.
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" --set control.audit.url=https://siem.example.com/rpa-audit >"$WORK/control-audit443.yaml"
grep -A6 'The audit collector, on the port' "$WORK/control-audit443.yaml" | grep -q 'port: 443$' \
  || { echo "render.sh: an audit address without a port must open egress on 443" >&2; exit 1; }
echo "ok: audit delivery renders nothing without its address, and its egress port follows the address"
# RPA Control's image takes the browser's tag when it has neither tag nor digest of its own; one it has wins.
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" --set control.image.tag= >"$WORK/control-tag.yaml"
[ "$(grep -c 'image: "ghcr.io/example/rpa-control:1.63.0"$' "$WORK/control-tag.yaml")" = 2 ] \
  || { echo "render.sh: an empty control.image.tag must take image.tag, in the Deployment and the migration Job" >&2; exit 1; }
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" --set control.image.tag= \
  --set control.image.digest=sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef >"$WORK/control-digest.yaml"
grep -q 'image: "ghcr.io/example/rpa-control@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"$' "$WORK/control-digest.yaml" \
  || { echo "render.sh: a control.image.digest without a tag must stay digest only" >&2; exit 1; }
echo "ok: control.image.tag defaults to image.tag; a tag or digest of its own wins"
# An empty service.from behind a LoadBalancer with externalTrafficPolicy Local is the Service's source ranges.
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" >"$WORK/control-from-given.yaml"
helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" --set control.networkPolicy.service.from=null >"$WORK/control-from-derived.yaml"
cmp -s "$WORK/control-from-given.yaml" "$WORK/control-from-derived.yaml" \
  || { echo "render.sh: an empty service.from must render as the load balancer's source ranges given as service.from" >&2; exit 1; }
echo "ok: control.networkPolicy.service.from defaults to the load balancer's source ranges where they are one rule"
# The identity provider's egress: 0.0.0.0/0 and ::/0 reach public addresses only (the metadata, link-local and private
# ranges cut out); a block inside a private range or outside them all renders as given (assert.mjs checks the
# control-pod set's 203.0.113.0/24); a wide block gets the private ranges it holds cut out; an except given is kept.
idp() { # idp <description> <expected rendered peers, spaces removed> <--set-json value>
  helm template rpa "$CHART" --namespace rpa "${CONTROL[@]}" --set-json "control.console.identityProviderTo=$3" >"$WORK/control-idp.yaml"
  got="$(grep -A40 "The console's identity provider" "$WORK/control-idp.yaml" | sed -n '/- to:/,/ports:/p' | tr -d ' ' | tr '\n' ' ')"
  [ "$got" = "$2" ] || { echo "render.sh: identityProviderTo $1: got $got" >&2; exit 1; }
  echo "ok: control.console.identityProviderTo $1"
}
idp '0.0.0.0/0 is public addresses only' \
  '-to: -ipBlock: cidr:0.0.0.0/0 except: -169.254.0.0/16 -100.100.100.200/32 -168.63.129.16/32 -10.0.0.0/8 -172.16.0.0/12 -192.168.0.0/16 -100.64.0.0/10 ports: ' \
  '[{"ipBlock":{"cidr":"0.0.0.0/0"}}]'
idp '::/0 is public addresses only' \
  '-to: -ipBlock: cidr:::/0 except: -fe80::/10 -fd00:ec2::/32 -fd20:ce::254/128 -fc00::/7 ports: ' \
  '[{"ipBlock":{"cidr":"::/0"}}]'
idp 'inside a private range renders as given' '-to: -ipBlock: cidr:10.20.0.0/24 ports: ' '[{"ipBlock":{"cidr":"10.20.0.0/24"}}]'
idp 'a public range renders as given' '-to: -ipBlock: cidr:203.0.113.0/24 ports: ' '[{"ipBlock":{"cidr":"203.0.113.0/24"}}]'
idp 'wider than a private range gets it cut out' '-to: -ipBlock: cidr:10.0.0.0/7 except: -10.0.0.0/8 ports: ' '[{"ipBlock":{"cidr":"10.0.0.0/7"}}]'
idp "keeps the operator's own except" \
  '-to: -ipBlock: cidr:198.18.0.0/15 except: -198.18.0.0/24 ports: ' '[{"ipBlock":{"cidr":"198.18.0.0/15","except":["198.18.0.0/24"]}}]'
idp "merges the operator's except with the cut-outs" \
  '-to: -ipBlock: cidr:0.0.0.0/0 except: -169.254.0.0/16 -100.100.100.200/32 -168.63.129.16/32 -10.0.0.0/8 -172.16.0.0/12 -192.168.0.0/16 -100.64.0.0/10 -198.18.0.0/15 ports: ' \
  '[{"ipBlock":{"cidr":"0.0.0.0/0","except":["198.18.0.0/15"]}}]'

echo "== assert.mjs"
node "$HERE/assert.mjs" "$WORK"
