{{/* The chart name, for the app.kubernetes.io/name label. */}}
{{- define "rpa-browser.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Every object is named after the release (fullnameOverride aside), so the Service DNS name is
<release>.<namespace>.svc.cluster.local, the endpoint the Terraform module outputs.
*/}}
{{- define "rpa-browser.fullname" -}}
{{- default .Release.Name .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "rpa-browser.selectorLabels" -}}
app.kubernetes.io/name: {{ include "rpa-browser.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "rpa-browser.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "rpa-browser.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/component: browser
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "rpa-browser.image" -}}
{{- $repo := required "image.repository is required (for example ghcr.io/jb-n8n/rpa-browser)" .Values.image.repository -}}
{{- if and (empty .Values.image.tag) (empty .Values.image.digest) -}}
{{- fail "image.tag or image.digest is required" -}}
{{- end -}}
{{- $repo -}}
{{- with .Values.image.tag }}:{{ . }}{{ end -}}
{{- with .Values.image.digest }}@{{ . }}{{ end -}}
{{- end -}}

{{/* keda, hpa-cpu or none. Empty mode: keda when a Prometheus address is set, hpa-cpu otherwise. */}}
{{- define "rpa-browser.autoscalingMode" -}}
{{- $a := .Values.autoscaling -}}
{{- $mode := $a.mode | default (ternary "keda" "hpa-cpu" (not (empty $a.prometheus.serverAddress))) -}}
{{- if not (has $mode (list "keda" "hpa-cpu" "none")) -}}
{{- fail (printf "autoscaling.mode must be keda, hpa-cpu or none (got %q)" $mode) -}}
{{- end -}}
{{- if and (eq $mode "keda") (empty $a.prometheus.serverAddress) -}}
{{- fail "autoscaling.mode keda needs autoscaling.prometheus.serverAddress (or use hpa-cpu or none)" -}}
{{- end -}}
{{- if and (eq $mode "hpa-cpu") (empty (dig "requests" "cpu" "" (.Values.resources | default dict))) -}}
{{- fail "autoscaling.mode hpa-cpu needs resources.requests.cpu (CPU utilisation is measured against the request)" -}}
{{- end -}}
{{- $mode -}}
{{- end -}}

{{/*
The waiting term's rate window: five scrape intervals (metrics.podMonitor.interval, 15s by default, so 75s). rate()
needs two samples; five intervals hold five on a regular schedule, and still four when one scrape fails or its sample is
not stored yet (a Prometheus fed by remote write, such as Amazon Managed Prometheus, stores samples late). A longer
window would only answer later. A scrape config of your own sets metrics.podMonitor.interval to its interval too.
Hours, minutes and seconds only: 15s, 30s, 1m, 1m30s.
*/}}
{{- define "rpa-browser.rateWindow" -}}
{{- $interval := toString .Values.metrics.podMonitor.interval -}}
{{- $rule := printf "metrics.podMonitor.interval must be a scrape interval of 1s or more in hours, minutes and seconds, such as 15s, 1m or 1m30s (got %q): the KEDA query's rate window is five of them" $interval -}}
{{- if not (regexMatch "^([0-9]+h)?([0-9]+m)?([0-9]+s)?$" $interval) -}}
{{- fail $rule -}}
{{- end -}}
{{- $h := regexFind "[0-9]+h" $interval | trimSuffix "h" | default "0" | atoi -}}
{{- $m := regexFind "[0-9]+m" $interval | trimSuffix "m" | default "0" | atoi -}}
{{- $s := regexFind "[0-9]+s" $interval | trimSuffix "s" | default "0" | atoi -}}
{{- $seconds := add (mul $h 3600) (mul $m 60) $s -}}
{{- if lt (int $seconds) 1 -}}
{{- fail $rule -}}
{{- end -}}
{{- printf "%ds" (mul $seconds 5) -}}
{{- end -}}

{{/*
Demand for this release: (sessions in use + runs waiting) / capacity, without the draining pods' sessions and capacity
(rpa_browser_draining is 1 on a pod shutting down). The gauges come from the same scrape target, so they carry the same
labels and match one to one. The labels are the ones the PodMonitor writes (namespace and app_kubernetes_io_instance);
a scrape config of your own must write the same.

Runs waiting: a run that finds every session in use asks again about once a second, and each ask is a refusal the gate
counts as rpa_browser_refused_total{reason="capacity"} (after the token and request checks), so the summed per-second
rate of that counter is about the number of runs waiting. rate() per series, then sum: a pod that restarts starts its
counter at 0 again, which rate() reads as a reset, not as a fall; a new pod adds its rate from its second sample on.
Every pod's refusals count, draining or not: each ask is counted once, by the pod that refused it, and a draining pod
answers "draining" instead (another reason), so its rate falls to 0 within one window. No refusals is a rate of 0. "or
vector(0)" covers the waiting term alone when it has no result at all (fewer than two samples per series, as after
the first scrape), so the service then reads its sessions in use instead of no data.

No sessions or capacity samples gives no data, and capacity 0 (every pod draining) is filtered out by "> 0": either way
the result is empty, KEDA (ignoreNullValues false) reports an error and the replica count holds, never a 0 that scales
in.
*/}}
{{- define "rpa-browser.demandQuery" -}}
{{- $labels := printf "namespace=%q,app_kubernetes_io_instance=%q" .Release.Namespace .Release.Name -}}
{{- $serving := printf "(1 - rpa_browser_draining{%s})" $labels -}}
{{- $inUse := printf "sum(rpa_browser_sessions_active{%s} * %s)" $labels $serving -}}
{{- $waiting := printf "(sum(rate(rpa_browser_refused_total{%s,reason=\"capacity\"}[%s])) or vector(0))" $labels (include "rpa-browser.rateWindow" .) -}}
{{- $capacity := printf "(sum(rpa_browser_sessions_capacity{%s} * %s) > 0)" $labels $serving -}}
{{- printf "(%s + %s) / %s" $inUse $waiting $capacity -}}
{{- end -}}

{{/* One hex group (1-4 digits, lower case) as an integer. */}}
{{- define "rpa-browser.hex16" -}}
{{- $digits := dict "0" 0 "1" 1 "2" 2 "3" 3 "4" 4 "5" 5 "6" 6 "7" 7 "8" 8 "9" 9 "a" 10 "b" 11 "c" 12 "d" 13 "e" 14 "f" 15 -}}
{{- $v := 0 -}}
{{- range splitList "" . }}{{ $v = add (mul $v 16) (get $digits .) }}{{ end -}}
{{- $v -}}
{{- end -}}

{{/*
A CIDR as JSON {"family": 4|6, "bits": prefix, "groups": [16-bit integers]} (2 groups for IPv4, 8 for IPv6). Fails on
anything else, so a typo never turns into a wider rule.
*/}}
{{- define "rpa-browser.parseCidr" -}}
{{- $cidr := toString . | lower -}}
{{- $bad := printf "%q is not an IPv4 or IPv6 CIDR (address/prefix)" (toString .) -}}
{{- $parts := splitList "/" $cidr -}}
{{- if or (ne (len $parts) 2) (not (regexMatch "^[0-9]{1,3}$" (index $parts 1))) }}{{ fail $bad }}{{ end -}}
{{- $addr := index $parts 0 -}}
{{- $bits := atoi (index $parts 1) -}}
{{- if regexMatch "^[0-9]{1,3}(\\.[0-9]{1,3}){3}$" $addr -}}
  {{- if gt $bits 32 }}{{ fail $bad }}{{ end -}}
  {{- $o := list -}}
  {{- range splitList "." $addr }}{{ if gt (atoi .) 255 }}{{ fail $bad }}{{ end }}{{ $o = append $o (atoi .) }}{{ end -}}
  {{- dict "family" 4 "bits" $bits "groups" (list (add (mul (index $o 0) 256) (index $o 1)) (add (mul (index $o 2) 256) (index $o 3))) | toJson -}}
{{- else if regexMatch "^[0-9a-f:]+$" $addr -}}
  {{- if gt $bits 128 }}{{ fail $bad }}{{ end -}}
  {{- $halves := splitList "::" $addr -}}
  {{- if gt (len $halves) 2 }}{{ fail $bad }}{{ end -}}
  {{- $head := list }}{{ with index $halves 0 }}{{ $head = splitList ":" . }}{{ end -}}
  {{- $tail := list }}{{ if eq (len $halves) 2 }}{{ with index $halves 1 }}{{ $tail = splitList ":" . }}{{ end }}{{ end -}}
  {{- $missing := sub 8 (add (len $head) (len $tail)) | int -}}
  {{- if or (and (eq (len $halves) 1) (ne $missing 0)) (and (eq (len $halves) 2) (lt $missing 1)) }}{{ fail $bad }}{{ end -}}
  {{- $groups := list -}}
  {{- range $head }}{{ if not (regexMatch "^[0-9a-f]{1,4}$" .) }}{{ fail $bad }}{{ end }}{{ $groups = append $groups (include "rpa-browser.hex16" . | atoi) }}{{ end -}}
  {{- range until $missing }}{{ $groups = append $groups 0 }}{{ end -}}
  {{- range $tail }}{{ if not (regexMatch "^[0-9a-f]{1,4}$" .) }}{{ fail $bad }}{{ end }}{{ $groups = append $groups (include "rpa-browser.hex16" . | atoi) }}{{ end -}}
  {{- dict "family" 6 "bits" $bits "groups" $groups | toJson -}}
{{- else -}}
  {{- fail $bad -}}
{{- end -}}
{{- end -}}

{{/* "true" when every address of .inner lies inside .outer (both CIDRs), else empty. */}}
{{- define "rpa-browser.cidrContains" -}}
{{- $o := include "rpa-browser.parseCidr" .outer | fromJson -}}
{{- $i := include "rpa-browser.parseCidr" .inner | fromJson -}}
{{- if and (eq (int $o.family) (int $i.family)) (ge (int $i.bits) (int $o.bits)) -}}
  {{- $same := true -}}
  {{- $left := int $o.bits -}}
  {{- range $k, $og := $o.groups -}}
    {{- $take := min 16 (max 0 $left) | int -}}
    {{- if gt $take 0 -}}
      {{- $block := 1 }}{{ range until (sub 16 $take | int) }}{{ $block = mul $block 2 }}{{ end -}}
      {{- if ne (div (int $og) $block | int) (div (int (index $i.groups $k)) $block | int) }}{{ $same = false }}{{ end -}}
    {{- end -}}
    {{- $left = sub $left 16 | int -}}
  {{- end -}}
  {{- if $same }}true{{ end -}}
{{- end -}}
{{- end -}}

{{/*
The ranges the browser may never reach, as a JSON list: IPv4 link-local (the 169.254.169.254 metadata service of AWS,
GCP, Azure and OCI; ECS task metadata), IPv6 link-local, AWS's IPv6 metadata (fd00:ec2::254), Alibaba's metadata,
Azure's WireServer, GCP's IPv6 metadata.
*/}}
{{- define "rpa-browser.metadataRanges" -}}
{{- list "169.254.0.0/16" "fe80::/10" "fd00:ec2::/32" "100.100.100.200/32" "168.63.129.16/32" "fd20:ce::254/128" | toJson -}}
{{- end -}}

{{/* "*.example.com" or "portal.example.com"; never "*", "*.*" or "*.<tld>". values.schema.json has the same pattern. */}}
{{- define "rpa-browser.fqdnPattern" -}}
^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$
{{- end -}}

{{/*
ipBlock peers as a YAML list, for a dict of root, cidrs, excepts, what (the value name, for messages), allowInside and,
optionally, exceptsWhat and who (for messages; default egress.exceptCIDRs and the browser) and cutOut (ranges cut out
of a CIDR that contains them and skipped for a CIDR inside one of them; the browser's peers pass none).
The metadata ranges, then cutOut, then the excepts, are cut out of each CIDR that contains them. Kubernetes requires every except to
lie inside its CIDR, so a CIDR that doesn't contain a range gets no except for it (and can't reach it anyway). A CIDR
inside a metadata range or inside an except is refused, unless it is listed in allowInside (only NodeLocal DNSCache's
169.254.20.10/32, and only for the DNS rule).
*/}}
{{- define "rpa-browser.ipBlocks" -}}
{{- $metadata := include "rpa-browser.metadataRanges" .root | fromJsonArray -}}
{{- $peers := list -}}
{{- range $cidr := .cidrs -}}
  {{- $except := list -}}
  {{- if has (toString $cidr) $.allowInside -}}
    {{- $_ := include "rpa-browser.parseCidr" $cidr -}}
  {{- else -}}
    {{- $cutOut := $.cutOut | default list -}}
    {{- range $e := uniq (concat $metadata $cutOut $.excepts) -}}
      {{- if and (has $e $cutOut) (not (has $e $metadata)) (include "rpa-browser.cidrContains" (dict "outer" $e "inner" $cidr)) -}}
        {{- /* the CIDR lies inside this range: naming it is the choice, nothing to cut */ -}}
      {{- else if include "rpa-browser.cidrContains" (dict "outer" $e "inner" $cidr) -}}
        {{- if has $e $metadata -}}
          {{- fail (printf "%s: %s is inside the metadata range %s, which %s may never reach" $.what $cidr $e ($.who | default "the browser")) -}}
        {{- end -}}
        {{- fail (printf "%s: %s covers all of %s entry %s; remove one of them" ($.exceptsWhat | default "egress.exceptCIDRs") $e $.what $cidr) -}}
      {{- else if include "rpa-browser.cidrContains" (dict "outer" $cidr "inner" $e) -}}
        {{- $except = append $except $e -}}
      {{- end -}}
    {{- end -}}
  {{- end -}}
  {{- $block := dict "cidr" $cidr -}}
  {{- if $except }}{{ $_ := set $block "except" $except }}{{ end -}}
  {{- $peers = append $peers (dict "ipBlock" $block) -}}
{{- end -}}
{{- toYaml $peers -}}
{{- end -}}

{{/* The web egress peers: egress.allowedCIDRs minus the metadata ranges and egress.exceptCIDRs. */}}
{{- define "rpa-browser.webIpBlocks" -}}
{{- include "rpa-browser.ipBlocks" (dict "root" . "cidrs" (.Values.egress.allowedCIDRs | default list) "excepts" (.Values.egress.exceptCIDRs | default list) "what" "egress.allowedCIDRs" "allowInside" (list)) -}}
{{- end -}}

{{/* The private ranges, IPv4 (RFC 1918 and the shared 100.64.0.0/10) and IPv6 (unique local, link-local), as a JSON list. */}}
{{- define "rpa-browser.privateRanges" -}}
{{- list "10.0.0.0/8" "172.16.0.0/12" "192.168.0.0/16" "100.64.0.0/10" "fc00::/7" "fe80::/10" | toJson -}}
{{- end -}}

{{/*
The console's identity provider peers (control.console.identityProviderTo): selector peers as given; each ipBlock, by
the helper above, with the metadata and link-local ranges and every private range it is not itself inside cut out as
except (its own except kept). So 0.0.0.0/0 on 443 reaches public addresses only, never the cluster or the company
network; a block inside a private range (a provider in your network) keeps that range. A block inside a metadata range
is refused.
*/}}
{{- define "rpa-browser.controlIdentityProviderTo" -}}
{{- $peers := list -}}
{{- range .Values.control.console.identityProviderTo -}}
{{- if .ipBlock -}}
{{- $args := dict "root" $ "cidrs" (list .ipBlock.cidr) "excepts" (.ipBlock.except | default list) "what" "control.console.identityProviderTo" "allowInside" (list) "exceptsWhat" "control.console.identityProviderTo except" "who" "RPA Control" "cutOut" (include "rpa-browser.privateRanges" $ | fromJsonArray) -}}
{{- $peers = concat $peers (include "rpa-browser.ipBlocks" $args | fromYamlArray) -}}
{{- else -}}
{{- $peers = append $peers . -}}
{{- end -}}
{{- end -}}
{{- toYaml $peers -}}
{{- end -}}

{{/* Extra DNS peers on port 53 (egress.dns.ipBlocks), for example NodeLocal DNSCache at 169.254.20.10/32. */}}
{{- define "rpa-browser.dnsIpBlocks" -}}
{{- include "rpa-browser.ipBlocks" (dict "root" . "cidrs" (.Values.egress.dns.ipBlocks | default list) "excepts" (list) "what" "egress.dns.ipBlocks" "allowInside" (list "169.254.20.10/32")) -}}
{{- end -}}

{{/*
Every template includes this first, so the same message comes first whichever template Helm renders first: the token
secret, then the image, then the scaling settings, then the egress and NetworkPolicy inputs. Renders nothing.
*/}}
{{- define "rpa-browser.validate" -}}
{{- $_ := required "token.existingSecret is required: the name of an existing Secret in the release namespace that holds the gate token (openssl rand -hex 32 | tr -d '\\n' | kubectl create secret generic rpa-browser-token --from-file=token=/dev/stdin)" .Values.token.existingSecret -}}
{{- $_ = include "rpa-browser.image" . -}}
{{- $mode := include "rpa-browser.autoscalingMode" . -}}
{{- $a := .Values.autoscaling -}}
{{- if and (ne $mode "none") (gt (int $a.min) (int $a.max)) -}}
{{- fail (printf "autoscaling.min (%v) is above autoscaling.max (%v)" $a.min $a.max) -}}
{{- end -}}
{{- $pattern := include "rpa-browser.fqdnPattern" . -}}
{{- range .Values.egress.fqdns -}}
{{- if not (regexMatch $pattern (toString .)) -}}
{{- fail (printf "egress.fqdns: %q is not a lower-case domain name or a *.<domain> pattern (never *, *.* or *.<tld>)" (toString .)) -}}
{{- end -}}
{{- end -}}
{{- range .Values.egress.exceptCIDRs }}{{ $_ = include "rpa-browser.parseCidr" . }}{{ end -}}
{{- if .Values.networkPolicy.enabled -}}
{{- if empty .Values.n8n.podSelector -}}
{{- fail "n8n.podSelector is required while networkPolicy.enabled: the matchLabels of the n8n pods that open browser sessions (the workers in queue mode)" -}}
{{- end -}}
{{- if and (eq $mode "keda") (empty .Values.metrics.from) -}}
{{- fail "autoscaling.mode keda with networkPolicy.enabled needs metrics.from (your Prometheus pods): otherwise the NetworkPolicy blocks the scrape of port 9464 and KEDA sees no sessions" -}}
{{- end -}}
{{- $_ = include "rpa-browser.webIpBlocks" . -}}
{{- $_ = include "rpa-browser.dnsIpBlocks" . -}}
{{- end -}}
{{- if .Values.control.enabled }}{{ include "rpa-browser.validateControl" . }}{{ end -}}
{{- end -}}

{{/* ---- RPA Control (control.enabled) -------------------------------------------------------------------------- */}}

{{/* <release>-control: the service listener's Service, the Deployment, its NetworkPolicy and budget. */}}
{{- define "rpa-browser.controlName" -}}
{{- printf "%s-control" (include "rpa-browser.fullname" .) -}}
{{- end -}}

{{/*
The RPA Control pods' labels. Another app.kubernetes.io/name than the browser's, so no browser selector (Deployment,
Service, PodDisruptionBudget, NetworkPolicy, all immutable or shared with existing releases) ever matches them. The
component tells the service (control) from the migration Job (control-migrate).
*/}}
{{- define "rpa-browser.controlSelectorLabels" -}}
app.kubernetes.io/name: rpa-control
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: control
{{- end -}}

{{/* The NetworkPolicies select every RPA Control pod of the release: the service and the migration Job. */}}
{{- define "rpa-browser.controlPolicyLabels" -}}
app.kubernetes.io/name: rpa-control
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Labels of an RPA Control object; pass (dict "root" $ "component" "control"). */}}
{{- define "rpa-browser.controlLabels" -}}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/name: rpa-control
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
app.kubernetes.io/part-of: rpa
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- end -}}

{{/* RPA Control's image. With neither control.image.tag nor control.image.digest, the tag is image.tag: the two images
are released under one version. */}}
{{- define "rpa-browser.controlImage" -}}
{{- $i := .Values.control.image -}}
{{- $repo := required "control.image.repository is required with control.enabled (for example ghcr.io/jb-n8n/rpa-control, the same version as rpa-browser)" $i.repository -}}
{{- $tag := $i.tag -}}
{{- if and (empty $tag) (empty $i.digest) -}}
{{- $tag = .Values.image.tag -}}
{{- end -}}
{{- if and (empty $tag) (empty $i.digest) -}}
{{- fail "control.image.tag or control.image.digest is required: it takes image.tag when both are empty, and image.tag is empty too (the browser image by digest only)" -}}
{{- end -}}
{{- $repo -}}
{{- with $tag }}:{{ . }}{{ end -}}
{{- with $i.digest }}@{{ . }}{{ end -}}
{{- end -}}

{{/*
Who reaches the service listener besides n8n's pods, as a JSON list of NetworkPolicy peers: control.networkPolicy.service.from
as given; when it is empty, control.service.loadBalancerSourceRanges as ipBlocks, but only where the two are one rule:
TLS in the pod, a Service of type LoadBalancer and externalTrafficPolicy Local, so the pod sees each machine's own
address. In any other case an empty list stays empty (and the validation refuses it, unless the machine side is off).
*/}}
{{- define "rpa-browser.controlServiceFrom" -}}
{{- $c := .Values.control -}}
{{- $from := $c.networkPolicy.service.from | default list -}}
{{- if and (empty $from) (eq $c.tls.mode "pod") (eq $c.service.type "LoadBalancer") (eq $c.service.externalTrafficPolicy "Local") -}}
{{- range $c.service.loadBalancerSourceRanges -}}
{{- $_ := include "rpa-browser.parseCidr" . -}}
{{- $from = append $from (dict "ipBlock" (dict "cidr" .)) -}}
{{- end -}}
{{- end -}}
{{- $from | toJson -}}
{{- end -}}

{{/* The admin listener: on the pod (port 8081, every address) behind its NetworkPolicy, else on the loopback only. */}}
{{- define "rpa-browser.controlAdminListen" -}}
{{- ternary "8081" "127.0.0.1:8081" (eq .Values.networkPolicy.enabled true) -}}
{{- end -}}

{{/* The port of control.audit.url (https://host[:port]/path; values.schema.json holds that form): 443 when it names none. */}}
{{- define "rpa-browser.controlAuditPort" -}}
{{- $parts := trimPrefix "https://" .Values.control.audit.url | splitList "/" | first | splitList ":" -}}
{{- ternary (last $parts) "443" (eq (len $parts) 2) -}}
{{- end -}}

{{/* on or off (RPA_CONTROL_MACHINES): off when control.machines.enabled is false, work queues only. */}}
{{- define "rpa-browser.controlMachines" -}}
{{- ternary "off" "on" (eq (dig "machines" "enabled" true .Values.control) false) -}}
{{- end -}}

{{/*
The public hosts, comma-separated (RPA_CONTROL_PUBLIC_HOSTS): control.publicHosts, or with the machine side off and none
given, the service listener's Service in the cluster, the only address n8n's pods need.
*/}}
{{- define "rpa-browser.controlPublicHosts" -}}
{{- $hosts := .Values.control.publicHosts | default list -}}
{{- if and (empty $hosts) (eq (include "rpa-browser.controlMachines" .) "off") -}}
{{- $hosts = list (printf "%s.%s.svc.cluster.local" (include "rpa-browser.controlName" .) .Release.Namespace) -}}
{{- end -}}
{{- join "," $hosts -}}
{{- end -}}

{{/* The host of the first public host, without its port: the Ingress's host. */}}
{{- define "rpa-browser.controlIngressHost" -}}
{{- first .Values.control.publicHosts | splitList ":" | first -}}
{{- end -}}

{{/* A NetworkPolicy peer of the n8n pods, as for the browser's gate. */}}
{{- define "rpa-browser.n8nPeer" -}}
{{- $peer := dict "podSelector" (dict "matchLabels" .Values.n8n.podSelector) -}}
{{- with .Values.n8n.namespaceSelector }}{{ $_ := set $peer "namespaceSelector" (dict "matchLabels" .) }}{{ end -}}
{{- toYaml (list $peer) -}}
{{- end -}}

{{/* Fails unless a peer's selectors each name something (an empty selector means every pod or namespace). */}}
{{- define "rpa-browser.namedPeers" -}}
{{- range .peers -}}
{{- if not (or (hasKey . "podSelector") (hasKey . "namespaceSelector")) -}}
{{- fail (printf "%s: each peer needs a podSelector or a namespaceSelector" $.what) -}}
{{- end -}}
{{- range $k, $sel := pick . "podSelector" "namespaceSelector" -}}
{{- if and (empty $sel.matchLabels) (empty $sel.matchExpressions) -}}
{{- fail (printf "%s: the %s of a peer is empty, which admits every one; name them with matchLabels" $.what $k) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
RPA Control's checks, in the order an operator fills the values: the image and its replicas (1 or 2), the one address,
the secrets (always existing Secrets mounted as files), the TLS choice, then the NetworkPolicy peers, the scraping, the
console, and last that two replicas run behind the NetworkPolicy (so the checks of the earlier values speak first).
*/}}
{{- define "rpa-browser.validateControl" -}}
{{- $c := .Values.control -}}
{{- $_ := include "rpa-browser.controlImage" . -}}
{{- if not (has (int $c.replicas) (list 1 2)) -}}
{{- fail "control.replicas must be 1 or 2: one replica leads at a time and the other stands by to take over, so a third adds no capacity, only another replica answering 503 not_leader" -}}
{{- end -}}
{{- if gt (len (include "rpa-browser.fullname" .)) 47 -}}
{{- fail "control.enabled needs a release name (or fullnameOverride) of at most 47 characters: RPA Control's objects add -control-migrate to it" -}}
{{- end -}}
{{- $machines := include "rpa-browser.controlMachines" . -}}
{{- if and (empty $c.publicHosts) (eq $machines "on") -}}
{{- fail "control.publicHosts is required: the host names the machines dial, the first one being the one address (https://<host>), for example [rpa.example.com]" -}}
{{- end -}}
{{- if eq $machines "off" -}}
{{- /* Work queues only: n8n's pods are the only clients, inside the cluster. What only machines use is refused. */ -}}
{{- if ne $c.tls.mode "pod" -}}
{{- fail "control.machines.enabled false needs control.tls.mode pod: only n8n's pods connect then, from inside the cluster, so RPA Control serves TLS to them itself and its NetworkPolicy admits them, with no proxy or Ingress in front" -}}
{{- end -}}
{{- if ne $c.service.type "ClusterIP" -}}
{{- fail "control.service.type must be ClusterIP with control.machines.enabled false: only n8n's pods connect, from inside the cluster, so nothing outside it needs a load balancer" -}}
{{- end -}}
{{- if $c.service.loadBalancerSourceRanges -}}
{{- fail "control.service.loadBalancerSourceRanges is for the machines' ranges, and control.machines.enabled is false: remove it" -}}
{{- end -}}
{{- if $c.approveNewMachines -}}
{{- fail "control.approveNewMachines needs the machine side: with control.machines.enabled false no machine enrolls, so remove it" -}}
{{- end -}}
{{- if $c.requirePolicy -}}
{{- fail "control.requirePolicy needs the machine side: the policy hash is checked on a run's connection to a machine, which control.machines.enabled false turns off, so remove it" -}}
{{- end -}}
{{- end -}}
{{- $_ = required "control.database.urlSecret.name is required: an existing Secret whose key holds the runtime role's postgres:// URL (the chart mounts it as RPA_CONTROL_DATABASE_URL_FILE)" $c.database.urlSecret.name -}}
{{- if $c.database.migrate.enabled -}}
{{- $_ = required "control.database.migrate.urlSecret.name is required while control.database.migrate.enabled: an existing Secret with the owner role's postgres:// URL, for the migration Job (or set migrate.enabled false and migrate yourself)" $c.database.migrate.urlSecret.name -}}
{{- end -}}
{{- if and $c.adminKey.existingSecret (empty $c.adminKey.expires) -}}
{{- fail "control.adminKey.expires is required with control.adminKey.existingSecret: an RFC 3339 time when the admin key stops working, for example 2027-01-31T00:00:00Z" -}}
{{- end -}}
{{- if $c.audit.url -}}
{{- $_ = required "control.audit.hmacKeySecret.name is required with control.audit.url: an existing Secret whose key holds the HMAC key that signs every delivery, at least 32 characters (openssl rand -hex 32 > hmac-key && kubectl create secret generic rpa-control-audit --from-file=hmac-key=hmac-key)" $c.audit.hmacKeySecret.name -}}
{{- else if or $c.audit.hmacKeySecret.name $c.audit.authorizationSecret.name $c.audit.caConfigMap.name $c.networkPolicy.audit.to -}}
{{- fail "control.audit.hmacKeySecret, control.audit.authorizationSecret, control.audit.caConfigMap and control.networkPolicy.audit.to need control.audit.url, the collector's https:// address: set it too, or none of them (events then stay in RPA Control's database)" -}}
{{- end -}}
{{- if eq $c.tls.mode "pod" -}}
{{- $_ = required "control.tls.existingSecret is required with control.tls.mode pod: a kubernetes.io/tls Secret with the certificate for the public hosts (or set control.tls.mode proxy for TLS at an ingress)" $c.tls.existingSecret -}}
{{- if $c.trustedProxies -}}
{{- fail "control.trustedProxies is for a TLS proxy in front, control.tls.mode proxy: with TLS in the pod no proxy reports the client address" -}}
{{- end -}}
{{- if $c.ingress.enabled -}}
{{- fail "control.ingress.enabled needs control.tls.mode proxy: an Ingress ends TLS itself, in front of a plain service listener" -}}
{{- end -}}
{{- else -}}
{{- if eq ($c.tls.postQuantum | default "prefer") "require" -}}
{{- fail "control.tls.postQuantum require needs control.tls.mode pod: with mode proxy, TLS ends at the proxy in front, before RPA Control, so RPA Control cannot require anything of that connection; set the key exchange on the proxy itself" -}}
{{- end -}}
{{- if ne $c.service.type "ClusterIP" -}}
{{- fail "control.service.type must be ClusterIP with control.tls.mode proxy: the service listener serves plain HTTP there, for the proxy only" -}}
{{- end -}}
{{- end -}}
{{- if .Values.networkPolicy.enabled -}}
{{- if empty $c.networkPolicy.database.to -}}
{{- fail "control.networkPolicy.database.to is required while networkPolicy.enabled: where RPA Control's database is (an ipBlock or a podSelector); egress is DNS and the database only" -}}
{{- end -}}
{{- if and $c.audit.url (empty $c.networkPolicy.audit.to) -}}
{{- fail "control.networkPolicy.audit.to is required with control.audit.url while networkPolicy.enabled: where the audit collector is (an ipBlock, or a podSelector for one in the cluster); egress is DNS, the database and the collector only" -}}
{{- end -}}
{{- $metadata := include "rpa-browser.metadataRanges" . | fromJsonArray -}}
{{- $egress := list (list "control.networkPolicy.database.to" $c.networkPolicy.database.to "database") (list "control.networkPolicy.audit.to" $c.networkPolicy.audit.to "collector") -}}
{{- range $e := $egress -}}
{{- range (index $e 1) -}}
{{- with .ipBlock -}}
{{- $cidr := .cidr -}}
{{- range $m := $metadata -}}
{{- if or (include "rpa-browser.cidrContains" (dict "outer" $m "inner" $cidr)) (include "rpa-browser.cidrContains" (dict "outer" $cidr "inner" $m)) -}}
{{- fail (printf "%s: %s overlaps the metadata range %s; name the %s's own range" (index $e 0) $cidr $m (index $e 2)) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- /* With the machine side off, n8n's pods (admitted without being listed) may be the only peer. */ -}}
{{- if and (eq $machines "on") (empty (include "rpa-browser.controlServiceFrom" . | fromJsonArray)) -}}
{{- fail (ternary "control.networkPolicy.service.from is required while networkPolicy.enabled: the machines' or the load balancer's address ranges (n8n's pods are admitted already; with service.type LoadBalancer and externalTrafficPolicy Local, control.service.loadBalancerSourceRanges serves for it)" "control.networkPolicy.service.from is required while networkPolicy.enabled: your ingress controller's pods, the only peer of the plain service listener" (eq $c.tls.mode "pod")) -}}
{{- end -}}
{{- include "rpa-browser.namedPeers" (dict "peers" ($c.networkPolicy.admin.from | default list) "what" "control.networkPolicy.admin.from") -}}
{{- end -}}
{{- if $c.serviceMonitor.enabled -}}
{{- if not .Values.networkPolicy.enabled -}}
{{- fail "control.serviceMonitor.enabled needs networkPolicy.enabled: without the NetworkPolicy the admin listener (and /metrics) stays on the pod's loopback" -}}
{{- end -}}
{{- if empty $c.networkPolicy.admin.from -}}
{{- fail "control.serviceMonitor.enabled needs control.networkPolicy.admin.from (your Prometheus pods): otherwise the admin NetworkPolicy blocks the scrape" -}}
{{- end -}}
{{- end -}}
{{- if $c.console.issuer -}}
{{- $_ = required "control.console.clientId is required with control.console.issuer: the console's client (application) id at the identity provider" $c.console.clientId -}}
{{- $_ = required "control.console.clientSecret.existingSecret is required with control.console.issuer: an existing Secret whose key holds the client secret" $c.console.clientSecret.existingSecret -}}
{{- $_ = required "control.console.url is required with control.console.issuer: https://<host>, the address admins open the console at" $c.console.url -}}
{{- if not .Values.networkPolicy.enabled -}}
{{- fail "control.console needs networkPolicy.enabled: without it the admin listener, where the console is, stays on the pod's loopback and has no Service" -}}
{{- end -}}
{{- if empty $c.networkPolicy.admin.from -}}
{{- fail "control.console needs control.networkPolicy.admin.from: your ingress controller's pods, which carry the console's address to the admin listener" -}}
{{- end -}}
{{- if empty $c.console.identityProviderTo -}}
{{- fail "control.console.identityProviderTo is required with control.console.issuer: where the identity provider is (egress on 443), for example [{ipBlock: {cidr: 0.0.0.0/0}}] for one on the internet, which reaches public addresses only (the chart cuts the private, link-local and metadata ranges out of it); for one inside your network, its own range" -}}
{{- end -}}
{{- $_ := include "rpa-browser.controlIdentityProviderTo" . -}}
{{- else if or $c.console.clientId $c.console.clientSecret.existingSecret $c.console.url $c.console.rolesClaim $c.console.roleMap $c.console.caConfigMap.name -}}
{{- fail "control.console.issuer is required with the other control.console values: the console is off without it" -}}
{{- end -}}
{{- if and (eq (int $c.replicas) 2) (not .Values.networkPolicy.enabled) -}}
{{- fail "control.replicas 2 needs networkPolicy.enabled: the replica that does not lead passes admin requests (the control commands, the console) on to the leader's admin listener, which the chart puts on the pod's address only behind its NetworkPolicy (without it, on the loopback, where the other replica cannot reach it)" -}}
{{- end -}}
{{- end -}}
