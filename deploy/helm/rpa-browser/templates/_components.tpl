{{/*
RPA Control (control.enabled) and RPA Queue (queue.enabled) are two images of one code base (images/control), and the
chart runs them the same way: a Deployment with a migration Job, a service listener and an admin listener, their
NetworkPolicies, a PodDisruptionBudget and a ServiceMonitor. Each template here takes (dict "root" $ "key" "control")
or (dict "root" $ "key" "queue") and renders that component from its own values (.Values.control or .Values.queue).
What only the machines need (a load balancer, TLS at a proxy, an Ingress, approval of machines, the policy hash) is
RPA Control's alone: RPA Queue's values have no key for it, and n8n's pods are its only clients.
*/}}

{{/*
What differs between the two, as JSON: the values key, the product name, the app.kubernetes.io/name label, the prefix
of its settings, its folders in the image and in the pod, and the objects' base name (<release>-control or
<release>-queue). machines: RPA Control, which connects the Windows machines.
*/}}
{{- define "rpa-browser.component" -}}
{{- $key := .key -}}
{{- dict "key" $key "product" (ternary "RPA Queue" "RPA Control" (eq $key "queue")) "app" (printf "rpa-%s" $key) "prefix" (printf "RPA_%s_" (upper $key)) "home" (printf "/opt/rpa-%s" $key) "secrets" (printf "/run/secrets/rpa-%s" $key) "etc" (printf "/etc/rpa-%s" $key) "name" (printf "%s-%s" (include "rpa-browser.fullname" .root) $key) "machines" (eq $key "control") | toJson -}}
{{- end -}}

{{/* The pods of a component (the service, not the migration Job): its name, the release and the component. */}}
{{- define "rpa-browser.componentSelectorLabels" -}}
{{- $k := include "rpa-browser.component" . | fromJson -}}
app.kubernetes.io/name: {{ $k.app }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ $k.key }}
{{- end -}}

{{/* The NetworkPolicies of a component select every pod of it: the service and the migration Job. */}}
{{- define "rpa-browser.componentPolicyLabels" -}}
{{- $k := include "rpa-browser.component" . | fromJson -}}
app.kubernetes.io/name: {{ $k.app }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
{{- end -}}

{{/* Labels of a component's object; pass (dict "root" $ "key" "queue" "component" "queue-admin"). */}}
{{- define "rpa-browser.componentLabels" -}}
{{- $k := include "rpa-browser.component" . | fromJson -}}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/name: {{ $k.app }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
app.kubernetes.io/part-of: rpa
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- end -}}

{{/*
A component's image. With neither <key>.image.tag nor <key>.image.digest, the tag is image.tag: the images are
released under one version.
*/}}
{{- define "rpa-browser.componentImage" -}}
{{- $k := include "rpa-browser.component" . | fromJson -}}
{{- $i := (index .root.Values $k.key).image -}}
{{- $repo := required (printf "%s.image.repository is required with %s.enabled (for example ghcr.io/jb-n8n/%s, the same version as rpa-browser)" $k.key $k.key $k.app) $i.repository -}}
{{- $tag := $i.tag -}}
{{- if and (empty $tag) (empty $i.digest) -}}
{{- $tag = .root.Values.image.tag -}}
{{- end -}}
{{- if and (empty $tag) (empty $i.digest) -}}
{{- fail (printf "%s.image.tag or %s.image.digest is required: it takes image.tag when both are empty, and image.tag is empty too (the browser image by digest only)" $k.key $k.key) -}}
{{- end -}}
{{- $repo -}}
{{- with $tag }}:{{ . }}{{ end -}}
{{- with $i.digest }}@{{ . }}{{ end -}}
{{- end -}}

{{/*
The public hosts, comma-separated (<PREFIX>PUBLIC_HOSTS). RPA Control: control.publicHosts, the host names the machines
dial. RPA Queue: queue.publicHosts, or with none given its Service in the cluster,
<release>-queue.<namespace>.svc.cluster.local, the only address n8n's pods need. The first is the address client keys
are bound to.
*/}}
{{- define "rpa-browser.componentPublicHosts" -}}
{{- $k := include "rpa-browser.component" . | fromJson -}}
{{- $hosts := (index .root.Values $k.key).publicHosts | default list -}}
{{- if and (empty $hosts) (not $k.machines) -}}
{{- $hosts = list (printf "%s.%s.svc.cluster.local" $k.name .root.Release.Namespace) -}}
{{- end -}}
{{- join "," $hosts -}}
{{- end -}}

{{/* The port of <key>.audit.url (https://host[:port]/path; values.schema.json holds that form): 443 when it names none. */}}
{{- define "rpa-browser.componentAuditPort" -}}
{{- $k := include "rpa-browser.component" . | fromJson -}}
{{- $parts := trimPrefix "https://" (index .root.Values $k.key).audit.url | splitList "/" | first | splitList ":" -}}
{{- ternary (last $parts) "443" (eq (len $parts) 2) -}}
{{- end -}}

{{/*
The console's identity provider peers (<key>.console.identityProviderTo): selector peers as given; each ipBlock, by
rpa-browser.ipBlocks, with the metadata and link-local ranges and every private range it is not itself inside cut out
as except (its own except kept). So 0.0.0.0/0 on 443 reaches public addresses only, never the cluster or the company
network; a block inside a private range (a provider in your network) keeps that range. A block inside a metadata range
is refused.
*/}}
{{- define "rpa-browser.componentIdentityProviderTo" -}}
{{- $k := include "rpa-browser.component" . | fromJson -}}
{{- $root := .root -}}
{{- $peers := list -}}
{{- range (index .root.Values $k.key).console.identityProviderTo -}}
{{- if .ipBlock -}}
{{- $args := dict "root" $root "cidrs" (list .ipBlock.cidr) "excepts" (.ipBlock.except | default list) "what" (printf "%s.console.identityProviderTo" $k.key) "allowInside" (list) "exceptsWhat" (printf "%s.console.identityProviderTo except" $k.key) "who" $k.product "cutOut" (include "rpa-browser.privateRanges" $root | fromJsonArray) -}}
{{- $peers = concat $peers (include "rpa-browser.ipBlocks" $args | fromYamlArray) -}}
{{- else -}}
{{- $peers = append $peers . -}}
{{- end -}}
{{- end -}}
{{- toYaml $peers -}}
{{- end -}}

{{/*
RPA Queue follows the machines of the pools its queues feed (queue.control.url) through RPA Control's pods of this
release: RPA Control is in the release with TLS in the pod, the NetworkPolicy is on and queue.networkPolicy.control.to
is empty. RPA Queue's pods then reach those pods on 8080, and RPA Control's service policy admits them there. "true" or
empty.
*/}}
{{- define "rpa-browser.queueFollowsControlPods" -}}
{{- $q := .Values.queue -}}
{{- if and $q.enabled $q.control.url .Values.networkPolicy.enabled .Values.control.enabled (eq .Values.control.tls.mode "pod") (empty $q.networkPolicy.control.to) -}}true{{- end -}}
{{- end -}}

{{/* The port of queue.control.url (https://host[:port]; values.schema.json holds that form): 443 when it names none. */}}
{{- define "rpa-browser.queueControlPort" -}}
{{- $parts := trimPrefix "https://" .Values.queue.control.url | trimSuffix "/" | splitList ":" -}}
{{- ternary (last $parts) "443" (eq (len $parts) 2) -}}
{{- end -}}

{{/*
Who reaches a component's service listener, as a JSON list of NetworkPolicy peers. RPA Control: n8n's pods with TLS in
the pod, rpa-browser.controlServiceFrom (the machines', the load balancer's or the proxy's), and RPA Queue's pods when
they follow the pools' machines here (rpa-browser.queueFollowsControlPods). RPA Queue: n8n's pods (n8n.podSelector) and
queue.networkPolicy.service.from, other n8n pods named by their labels (a main instance that runs the RPA Queue
Trigger, when n8n.podSelector names the workers only); nothing else.
*/}}
{{- define "rpa-browser.componentServiceFrom" -}}
{{- $k := include "rpa-browser.component" . | fromJson -}}
{{- $from := list -}}
{{- if $k.machines -}}
{{- if eq .root.Values.control.tls.mode "pod" }}{{ $from = include "rpa-browser.n8nPeer" .root | fromYamlArray }}{{ end -}}
{{- $from = concat $from (include "rpa-browser.controlServiceFrom" .root | fromJsonArray) -}}
{{- if include "rpa-browser.queueFollowsControlPods" .root -}}
{{- $from = append $from (dict "podSelector" (dict "matchLabels" (include "rpa-browser.componentSelectorLabels" (dict "root" .root "key" "queue") | fromYaml))) -}}
{{- end -}}
{{- else -}}
{{- $from = concat (include "rpa-browser.n8nPeer" .root | fromYamlArray) (.root.Values.queue.networkPolicy.service.from | default list) -}}
{{- end -}}
{{- $from | toJson -}}
{{- end -}}

{{/* ---- the objects ------------------------------------------------------------------------------------------------ */}}

{{/* The Deployment: the service listener (8080) and the admin listener (8081). */}}
{{- define "rpa-browser.componentDeployment" -}}
{{- $k := include "rpa-browser.component" . | fromJson }}
{{- $root := .root }}
{{- $c := index .root.Values $k.key }}
{{- $tlsPod := or (not $k.machines) (eq (dig "tls" "mode" "pod" $c) "pod") }}
{{- $postQuantum := eq ($c.tls.postQuantum | default "prefer") "require" }}
{{- $follow := and (not $k.machines) (dig "control" "url" "" $c) }}
{{- if $k.machines }}
# RPA Control (the rpa-control image): the service listener (8080) for the machines and n8n's workers, the admin listener
# (8081) for the admin API and /metrics. Every secret is a file from an existing Secret (RPA Control refuses a secret in
# its environment); every other setting is an RPA_CONTROL_* value (images/control/README.md, Settings).
{{- else }}
# RPA Queue (the rpa-queue image): the service listener (8080, HTTPS) for n8n's pods only, the admin listener (8081) for
# the admin API and /metrics. Every secret is a file from an existing Secret (RPA Queue refuses a secret in its
# environment); every other setting is an RPA_QUEUE_* value (images/control/README.md, Settings).
{{- end }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ $k.name }}
  namespace: {{ $root.Release.Namespace }}
  labels:
    {{- include "rpa-browser.componentLabels" (dict "root" $root "key" $k.key "component" $k.key) | nindent 4 }}
spec:
  # 1 or 2 (rpa-browser.validate{{ ternary "Control" "Queue" $k.machines }}). With 2, one leads (a lease row in the database, images/control/src/leader.mjs)
  # and the other answers the service listener with 503 not_leader until it takes over. Both are endpoints of the
  # Service, so about half of the clients' first tries reach it; they ask again on a new connection (n8n within a
  # fraction of a second, a machine's own connection within seconds) and reach the leader. A third would add no
  # capacity, so the chart refuses it.
  replicas: {{ $c.replicas }}
  revisionHistoryLimit: 5
  selector:
    matchLabels:
      {{- include "rpa-browser.componentSelectorLabels" . | nindent 6 }}
  {{- if eq (int $c.replicas) 2 }}
  # Two: one pod at a time, never both down (maxUnavailable 1) and never a third (maxSurge 0). A pod that stops gives up
  {{- if $k.machines }}
  # the lease first and the other leads at its next try (within 3 s); runs on a resumable data channel go on.
  {{- else }}
  # the lease first and the other leads at its next try (within 3 s); n8n retries meanwhile.
  {{- end }}
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 0
      maxUnavailable: 1
  {{- else }}
  {{- if $k.machines }}
  # One: the old pod stops before the new one starts. The machines connect again (with backoff, within a minute); a run
  # in flight on the old pod ends as when a connection drops.
  {{- else }}
  # One: the old pod stops before the new one starts. n8n's requests in that time fail and are retried; a claimed item
  # stays claimed under its lock.
  {{- end }}
  strategy:
    type: Recreate
  {{- end }}
  template:
    metadata:
      labels:
        {{- include "rpa-browser.componentSelectorLabels" . | nindent 8 }}
        {{- with $c.podLabels }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      {{- with $c.podAnnotations }}
      annotations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
    spec:
      # {{ $k.product }} stops within 20 s of SIGTERM (images/control/README.md, Signals).
      terminationGracePeriodSeconds: 30
      automountServiceAccountToken: false
      enableServiceLinks: false
      {{- with $c.serviceAccountName }}
      serviceAccountName: {{ . }}
      {{- end }}
      {{- with $c.priorityClassName }}
      priorityClassName: {{ . }}
      {{- end }}
      {{- with $root.Values.imagePullSecrets }}
      imagePullSecrets:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      # node (uid and gid 1000) is the image's user, from the Node.js base image. fsGroup makes the mounted secret files
      # (mode 0440) readable by it and by nobody else.
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: {{ $k.app }}
          image: {{ include "rpa-browser.componentImage" . | quote }}
          imagePullPolicy: {{ $c.image.pullPolicy }}
          args: ["serve"]
          securityContext:
            allowPrivilegeEscalation: false
            privileged: false
            readOnlyRootFilesystem: true
            capabilities:
              drop:
                - ALL
          ports:
            - name: service
              containerPort: 8080
              protocol: TCP
            - name: admin
              containerPort: 8081
              protocol: TCP
          env:
            - name: {{ $k.prefix }}PUBLIC_HOSTS
              value: {{ include "rpa-browser.componentPublicHosts" . | quote }}
            - name: {{ $k.prefix }}SERVICE_LISTEN
              value: "8080"
            # On the pod behind its NetworkPolicy (networkPolicy.enabled), else on the loopback only. The `control`
            # commands (kubectl exec) reach it on the loopback either way.
            - name: {{ $k.prefix }}ADMIN_LISTEN
              value: {{ include "rpa-browser.adminListen" $root | quote }}
            - name: {{ $k.prefix }}DATABASE_URL_FILE
              value: {{ $k.secrets }}/database/url
            - name: {{ $k.prefix }}DATABASE_POOL_MAX
              value: {{ $c.database.poolMax | quote }}
            - name: {{ $k.prefix }}ALLOW_NEWER_SCHEMA
              value: {{ ternary "1" "0" $c.database.allowNewerSchema | quote }}
            {{- if $k.machines }}
            - name: RPA_CONTROL_APPROVE_NEW_MACHINES
              value: {{ ternary "1" "0" $c.approveNewMachines | quote }}
            - name: RPA_CONTROL_REQUIRE_POLICY
              value: {{ ternary "1" "0" $c.requirePolicy | quote }}
            {{- end }}
            {{- if $tlsPod }}
            # The service listener serves HTTPS{{ if $k.machines }} and WSS{{ end }} itself.
            - name: {{ $k.prefix }}TLS_CERT_FILE
              value: {{ $k.secrets }}/tls/tls.crt
            - name: {{ $k.prefix }}TLS_KEY_FILE
              value: {{ $k.secrets }}/tls/tls.key
            {{- if $postQuantum }}
            # TLS 1.3 with a hybrid ML-KEM group only ({{ $k.key }}.tls.postQuantum require).
            - name: {{ $k.prefix }}TLS_POST_QUANTUM
              value: "require"
            {{- end }}
            {{- else if $c.trustedProxies }}
            # Plain HTTP for the proxy in front, whose X-Forwarded-For the per-address limits believe. None by default:
            # then the proxy's own address is what they count.
            - name: RPA_CONTROL_TRUSTED_PROXIES
              value: {{ join "," $c.trustedProxies | quote }}
            {{- end }}
            {{- if $c.adminKey.existingSecret }}
            - name: {{ $k.prefix }}ADMIN_KEY_FILE
              value: {{ $k.secrets }}/admin/admin-key
            - name: {{ $k.prefix }}ADMIN_KEY_EXPIRES
              value: {{ $c.adminKey.expires | quote }}
            {{- end }}
            {{- if $c.metricsToken.existingSecret }}
            # The token /metrics asks for (Authorization: Bearer). Without it /metrics refuses every request.
            - name: {{ $k.prefix }}METRICS_TOKEN_FILE
              value: {{ $k.secrets }}/metrics/metrics-token
            {{- end }}
            {{- if $c.audit.url }}
            # Audit delivery: signed with the key of {{ $k.key }}.audit.hmacKeySecret, over HTTPS only.
            - name: {{ $k.prefix }}AUDIT_URL
              value: {{ $c.audit.url | quote }}
            - name: {{ $k.prefix }}AUDIT_HMAC_KEY_FILE
              value: {{ $k.secrets }}/audit/hmac-key
            {{- if $c.audit.authorizationSecret.name }}
            - name: {{ $k.prefix }}AUDIT_AUTHORIZATION_FILE
              value: {{ $k.secrets }}/audit-authorization/authorization
            {{- end }}
            {{- if $c.audit.caConfigMap.name }}
            - name: {{ $k.prefix }}AUDIT_CA_FILE
              value: {{ $k.etc }}/audit-ca/ca.crt
            {{- end }}
            {{- end }}
            {{- if $follow }}
            # Following the machines of the Windows pools the queues feed: RPA Control's address, and the read-only client
            # key of queue.control.keySecret that reads their capacity there.
            - name: RPA_QUEUE_CONTROL_URL
              value: {{ $c.control.url | quote }}
            - name: RPA_QUEUE_CONTROL_KEY_FILE
              value: {{ $k.secrets }}/control/client-key
            {{- if $c.control.caConfigMap.name }}
            - name: RPA_QUEUE_CONTROL_CA_FILE
              value: {{ $k.etc }}/control-ca/ca.crt
            {{- end }}
            {{- end }}
            {{- if $c.console.issuer }}
            # The admin console with single sign-on, on the admin listener.
            - name: {{ $k.prefix }}OIDC_ISSUER
              value: {{ $c.console.issuer | quote }}
            - name: {{ $k.prefix }}OIDC_CLIENT_ID
              value: {{ $c.console.clientId | quote }}
            - name: {{ $k.prefix }}OIDC_CLIENT_SECRET_FILE
              value: {{ $k.secrets }}/console/client-secret
            - name: {{ $k.prefix }}CONSOLE_URL
              value: {{ $c.console.url | quote }}
            {{- with $c.console.rolesClaim }}
            - name: {{ $k.prefix }}OIDC_ROLES_CLAIM
              value: {{ . | quote }}
            {{- end }}
            {{- with $c.console.roleMap }}
            - name: {{ $k.prefix }}OIDC_ROLE_MAP
              value: {{ . | quote }}
            {{- end }}
            {{- if $c.console.caConfigMap.name }}
            - name: {{ $k.prefix }}OIDC_CA_FILE
              value: {{ $k.etc }}/console-ca/ca.crt
            {{- end }}
            {{- end }}
          # The image's health command, in the container: /healthz refuses every request without the health token
          # that the process writes under /tmp at start, so the kubelet cannot ask it itself. The command reads the
          # token and asks the service listener{{ if $tlsPod }} over HTTPS, pinned to the configured certificate{{ end }}.
          {{- if $postQuantum }}
          # It runs on the image's own Node, which offers the hybrid groups {{ $k.key }}.tls.postQuantum require asks for.
          {{- end }}
          # /healthz is 200 while the process runs and has its database, 503 otherwise and while it stops. A pod that
          # loses its database leaves the Service's endpoints after two failed checks, one that stops leaves them at
          # once (Kubernetes takes a terminating pod out). 5 s: the command's own limit is 4 s, plus Node's start.
          # Liveness waits a minute: a database outage alone is better served by readiness than by restarts.
          # Readiness is /healthz on both replicas, also on the one that does not lead, on purpose: a readiness true
          # only on the leader would leave the other never ready, and a rolling update (which waits for each new pod to
          # be ready) would never complete. The follower stays an endpoint of the Service and answers 503 not_leader;
          # clients retry.
          readinessProbe:
            exec:
              command: ["node", "{{ $k.home }}/healthcheck.mjs"]
            periodSeconds: 5
            timeoutSeconds: 5
            failureThreshold: 2
          livenessProbe:
            exec:
              command: ["node", "{{ $k.home }}/healthcheck.mjs"]
            initialDelaySeconds: 10
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 6
          {{- with $c.resources }}
          resources:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          volumeMounts:
            - name: tmp
              mountPath: /tmp
            - name: database
              mountPath: {{ $k.secrets }}/database
              readOnly: true
            {{- if $tlsPod }}
            - name: tls
              mountPath: {{ $k.secrets }}/tls
              readOnly: true
            {{- end }}
            {{- if $c.adminKey.existingSecret }}
            - name: admin-key
              mountPath: {{ $k.secrets }}/admin
              readOnly: true
            {{- end }}
            {{- if $c.metricsToken.existingSecret }}
            - name: metrics-token
              mountPath: {{ $k.secrets }}/metrics
              readOnly: true
            {{- end }}
            {{- if $c.console.issuer }}
            - name: console-client-secret
              mountPath: {{ $k.secrets }}/console
              readOnly: true
            {{- if $c.console.caConfigMap.name }}
            - name: console-ca
              mountPath: {{ $k.etc }}/console-ca
              readOnly: true
            {{- end }}
            {{- end }}
            {{- if $c.database.caConfigMap.name }}
            - name: database-ca
              mountPath: {{ $k.etc }}/database-ca
              readOnly: true
            {{- end }}
            {{- if $c.audit.url }}
            - name: audit-hmac-key
              mountPath: {{ $k.secrets }}/audit
              readOnly: true
            {{- if $c.audit.authorizationSecret.name }}
            - name: audit-authorization
              mountPath: {{ $k.secrets }}/audit-authorization
              readOnly: true
            {{- end }}
            {{- if $c.audit.caConfigMap.name }}
            - name: audit-ca
              mountPath: {{ $k.etc }}/audit-ca
              readOnly: true
            {{- end }}
            {{- end }}
            {{- if $follow }}
            - name: control-key
              mountPath: {{ $k.secrets }}/control
              readOnly: true
            {{- if $c.control.caConfigMap.name }}
            - name: control-ca
              mountPath: {{ $k.etc }}/control-ca
              readOnly: true
            {{- end }}
            {{- end }}
      volumes:
        - name: tmp
          emptyDir:
            {{- with $c.tmpVolume.sizeLimit }}
            sizeLimit: {{ . }}
            {{- end }}
        - name: database
          secret:
            secretName: {{ $c.database.urlSecret.name }}
            defaultMode: 288 # 0440
            items:
              - key: {{ $c.database.urlSecret.key }}
                path: url
        {{- if $tlsPod }}
        - name: tls
          secret:
            secretName: {{ $c.tls.existingSecret }}
            defaultMode: 288 # 0440
            items:
              - key: {{ $c.tls.certKey }}
                path: tls.crt
              - key: {{ $c.tls.keyKey }}
                path: tls.key
        {{- end }}
        {{- if $c.adminKey.existingSecret }}
        - name: admin-key
          secret:
            secretName: {{ $c.adminKey.existingSecret }}
            defaultMode: 288 # 0440
            items:
              - key: {{ $c.adminKey.key }}
                path: admin-key
        {{- end }}
        {{- if $c.metricsToken.existingSecret }}
        - name: metrics-token
          secret:
            secretName: {{ $c.metricsToken.existingSecret }}
            defaultMode: 288 # 0440
            items:
              - key: {{ $c.metricsToken.key }}
                path: metrics-token
        {{- end }}
        {{- if $c.console.issuer }}
        - name: console-client-secret
          secret:
            secretName: {{ $c.console.clientSecret.existingSecret }}
            defaultMode: 288 # 0440
            items:
              - key: {{ $c.console.clientSecret.key }}
                path: client-secret
        {{- if $c.console.caConfigMap.name }}
        - name: console-ca
          configMap:
            name: {{ $c.console.caConfigMap.name }}
            defaultMode: 292 # 0444
            items:
              - key: {{ $c.console.caConfigMap.key }}
                path: ca.crt
        {{- end }}
        {{- end }}
        {{- if $c.database.caConfigMap.name }}
        - name: database-ca
          configMap:
            name: {{ $c.database.caConfigMap.name }}
            defaultMode: 292 # 0444
            items:
              - key: {{ $c.database.caConfigMap.key }}
                path: ca.crt
        {{- end }}
        {{- if $c.audit.url }}
        - name: audit-hmac-key
          secret:
            secretName: {{ $c.audit.hmacKeySecret.name }}
            defaultMode: 288 # 0440
            items:
              - key: {{ $c.audit.hmacKeySecret.key }}
                path: hmac-key
        {{- if $c.audit.authorizationSecret.name }}
        - name: audit-authorization
          secret:
            secretName: {{ $c.audit.authorizationSecret.name }}
            defaultMode: 288 # 0440
            items:
              - key: {{ $c.audit.authorizationSecret.key }}
                path: authorization
        {{- end }}
        {{- if $c.audit.caConfigMap.name }}
        - name: audit-ca
          configMap:
            name: {{ $c.audit.caConfigMap.name }}
            defaultMode: 292 # 0444
            items:
              - key: {{ $c.audit.caConfigMap.key }}
                path: ca.crt
        {{- end }}
        {{- end }}
        {{- if $follow }}
        - name: control-key
          secret:
            secretName: {{ $c.control.keySecret.name }}
            defaultMode: 288 # 0440
            items:
              - key: {{ $c.control.keySecret.key }}
                path: client-key
        {{- if $c.control.caConfigMap.name }}
        - name: control-ca
          configMap:
            name: {{ $c.control.caConfigMap.name }}
            defaultMode: 292 # 0444
            items:
              - key: {{ $c.control.caConfigMap.key }}
                path: ca.crt
        {{- end }}
        {{- end }}
      {{- with $c.nodeSelector }}
      nodeSelector:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $c.tolerations }}
      tolerations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- if $c.affinity }}
      affinity:
        {{- toYaml $c.affinity | nindent 8 }}
      {{- else if eq (int $c.replicas) 2 }}
      # Soft: the two pods prefer different nodes, so losing a node leaves the other to lead; a cluster with one node
      # still runs both.
      affinity:
        podAntiAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 100
              podAffinityTerm:
                topologyKey: kubernetes.io/hostname
                labelSelector:
                  matchLabels:
                    {{- include "rpa-browser.componentSelectorLabels" . | nindent 20 }}
      {{- end }}
{{- end -}}

{{/* The migration Job (a Helm hook before every install and upgrade), with the owner role. */}}
{{- define "rpa-browser.componentMigrateJob" -}}
{{- $k := include "rpa-browser.component" . | fromJson }}
{{- $root := .root }}
{{- $c := index .root.Values $k.key }}
# The migration step (entrypoint.sh migrate) before every install and upgrade, with the owner role: the service runs as
# the runtime role and refuses a schema that does not match its build. Every migration keeps the previous release
# working, so the old pod runs on until the new one replaces it. Only this Job mounts the owner role's URL. It runs once
# per install or upgrade whatever {{ $k.key }}.replicas is: the replicas only check the schema.
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ $k.name }}-migrate
  namespace: {{ $root.Release.Namespace }}
  labels:
    {{- include "rpa-browser.componentLabels" (dict "root" $root "key" $k.key "component" (printf "%s-migrate" $k.key)) | nindent 4 }}
  annotations:
    helm.sh/hook: pre-install,pre-upgrade
    helm.sh/hook-weight: "0"
    helm.sh/hook-delete-policy: before-hook-creation,hook-succeeded
spec:
  backoffLimit: 2
  activeDeadlineSeconds: 600
  template:
    metadata:
      labels:
        app.kubernetes.io/name: {{ $k.app }}
        app.kubernetes.io/instance: {{ $root.Release.Name }}
        app.kubernetes.io/component: {{ $k.key }}-migrate
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      enableServiceLinks: false
      {{- with $c.serviceAccountName }}
      serviceAccountName: {{ . }}
      {{- end }}
      {{- with $root.Values.imagePullSecrets }}
      imagePullSecrets:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: migrate
          image: {{ include "rpa-browser.componentImage" . | quote }}
          imagePullPolicy: {{ $c.image.pullPolicy }}
          args: ["migrate"]
          securityContext:
            allowPrivilegeEscalation: false
            privileged: false
            readOnlyRootFilesystem: true
            capabilities:
              drop:
                - ALL
          env:
            - name: {{ $k.prefix }}PUBLIC_HOSTS
              value: {{ include "rpa-browser.componentPublicHosts" . | quote }}
            - name: {{ $k.prefix }}DATABASE_URL_FILE
              value: {{ $k.secrets }}/database/url
            - name: {{ $k.prefix }}ALLOW_NEWER_SCHEMA
              value: {{ ternary "1" "0" $c.database.allowNewerSchema | quote }}
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              memory: 256Mi
          volumeMounts:
            - name: tmp
              mountPath: /tmp
            - name: database
              mountPath: {{ $k.secrets }}/database
              readOnly: true
            {{- if $c.database.caConfigMap.name }}
            - name: database-ca
              mountPath: {{ $k.etc }}/database-ca
              readOnly: true
            {{- end }}
      volumes:
        - name: tmp
          emptyDir:
            sizeLimit: 16Mi
        - name: database
          secret:
            secretName: {{ $c.database.migrate.urlSecret.name }}
            defaultMode: 288 # 0440
            items:
              - key: {{ $c.database.migrate.urlSecret.key }}
                path: url
        {{- if $c.database.caConfigMap.name }}
        - name: database-ca
          configMap:
            name: {{ $c.database.caConfigMap.name }}
            defaultMode: 292 # 0444
            items:
              - key: {{ $c.database.caConfigMap.key }}
                path: ca.crt
        {{- end }}
      {{- with $c.nodeSelector }}
      nodeSelector:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $c.tolerations }}
      tolerations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
{{- end -}}

{{/*
The admin listener's Service (admin API, /metrics), inside the cluster only and behind its own NetworkPolicy, rendered
with networkPolicy.enabled only. Never on a load balancer or an Ingress.
*/}}
{{- define "rpa-browser.componentAdminService" -}}
{{- $k := include "rpa-browser.component" . | fromJson }}
# The admin listener (admin API, /metrics), inside the cluster only and behind its own NetworkPolicy. Never on a load
# balancer or an Ingress.
apiVersion: v1
kind: Service
metadata:
  name: {{ $k.name }}-admin
  namespace: {{ .root.Release.Namespace }}
  labels:
    {{- include "rpa-browser.componentLabels" (dict "root" .root "key" $k.key "component" (printf "%s-admin" $k.key)) | nindent 4 }}
spec:
  type: ClusterIP
  selector:
    {{- include "rpa-browser.componentSelectorLabels" . | nindent 4 }}
  ports:
    - name: admin
      port: 8081
      targetPort: admin
      protocol: TCP
{{- end -}}

{{/* The PodDisruptionBudget: one pod at a time. */}}
{{- define "rpa-browser.componentPdb" -}}
{{- $k := include "rpa-browser.component" . | fromJson }}
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: {{ $k.name }}
  namespace: {{ .root.Release.Namespace }}
  labels:
    {{- include "rpa-browser.componentLabels" (dict "root" .root "key" $k.key "component" $k.key) | nindent 4 }}
spec:
  {{- if $k.machines }}
  # One pod at a time: with one replica a node drain may still move it, and the machines connect again; with two, one
  # is always up while a drain moves the other.
  {{- else }}
  # One pod at a time: with one replica a node drain may still move it, and n8n retries meanwhile; with two, one is
  # always up while a drain moves the other.
  {{- end }}
  maxUnavailable: {{ (index .root.Values $k.key).podDisruptionBudget.maxUnavailable }}
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      {{- include "rpa-browser.componentSelectorLabels" . | nindent 6 }}
{{- end -}}

{{/* The ServiceMonitor for /metrics on the admin listener. */}}
{{- define "rpa-browser.componentServiceMonitor" -}}
{{- $k := include "rpa-browser.component" . | fromJson }}
{{- $c := index .root.Values $k.key }}
{{- $tlsPod := or (not $k.machines) (eq (dig "tls" "mode" "pod" $c) "pod") }}
{{- $ca := dig "serviceMonitor" "caConfigMap" (dict) $c }}
# Scrapes /metrics on the admin listener with the metrics token of {{ $k.key }}.metricsToken, which Prometheus reads from
# that Secret and sends as Authorization: Bearer (the token is in no manifest). The admin NetworkPolicy admits only
# {{ $k.key }}.networkPolicy.admin.from besides. The labels carry counts and fixed names, and queue and pool names, never a
# secret.
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: {{ $k.name }}
  namespace: {{ .root.Release.Namespace }}
  labels:
    {{- include "rpa-browser.componentLabels" (dict "root" .root "key" $k.key "component" (printf "%s-admin" $k.key)) | nindent 4 }}
    {{- with $c.serviceMonitor.labels }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: {{ $k.app }}
      app.kubernetes.io/instance: {{ .root.Release.Name }}
      app.kubernetes.io/component: {{ $k.key }}-admin
  namespaceSelector:
    matchNames:
      - {{ .root.Release.Namespace }}
  endpoints:
    - port: admin
      path: /metrics
      {{- if $tlsPod }}
      # HTTPS: the admin listener is on the pod's address with the certificate of {{ $k.key }}.tls.existingSecret. The
      # scrape checks it against the first public host and {{ if $ca.name }}the CA of {{ $k.key }}.serviceMonitor.caConfigMap{{ else }}Prometheus's own roots{{ end }},
      # and never reads the Secret that holds the private key.
      scheme: https
      tlsConfig:
        serverName: {{ include "rpa-browser.componentPublicHosts" . | splitList "," | first | splitList ":" | first }}
        {{- if $ca.name }}
        ca:
          configMap:
            name: {{ $ca.name }}
            key: {{ $ca.key | default "ca.crt" }}
        {{- end }}
      {{- else }}
      scheme: http
      {{- end }}
      interval: {{ $c.serviceMonitor.interval }}
      authorization:
        type: Bearer
        credentials:
          name: {{ $c.metricsToken.existingSecret }}
          key: {{ $c.metricsToken.key }}
{{- end -}}

{{/*
The NetworkPolicies, rendered with networkPolicy.enabled only: one per listener and one between the replicas, and for
RPA Queue with queue.control.url one more for its way to RPA Control. Ingress to the service listener from
rpa-browser.componentServiceFrom; egress to cluster DNS, the database, the audit collector (with <key>.audit.url) and
the console's identity provider (with the console), nothing else.
*/}}
{{- define "rpa-browser.componentNetworkPolicies" -}}
{{- $k := include "rpa-browser.component" . | fromJson }}
{{- $root := .root }}
{{- $c := index .root.Values $k.key }}
{{- $dnsBlocks := include "rpa-browser.dnsIpBlocks" $root | fromYamlArray }}
{{- if $k.machines }}
# The service listener (8080): with TLS in the pod, n8n's pods and control.networkPolicy.service.from (the machines' or
# the load balancer's ranges; empty, behind a LoadBalancer Service with externalTrafficPolicy Local, the ranges of
# control.service.loadBalancerSourceRanges); with TLS at a proxy, only the proxy (whose X-Forwarded-For RPA Control believes).
{{- else }}
# The service listener (8080): n8n's pods (n8n.podSelector) and the other n8n pods of queue.networkPolicy.service.from,
# nothing else: not the browser pods, not RPA Control's.
{{- end }}
# Egress: cluster DNS on 53, the database, with {{ $k.key }}.audit.url the audit collector, and with the console its
# identity provider; nothing else. Selects the migration Job too.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ $k.name }}
  namespace: {{ $root.Release.Namespace }}
  labels:
    {{- include "rpa-browser.componentLabels" (dict "root" $root "key" $k.key "component" $k.key) | nindent 4 }}
spec:
  podSelector:
    matchLabels:
      {{- include "rpa-browser.componentPolicyLabels" . | nindent 6 }}
  policyTypes:
    - Ingress
    - Egress
  ingress:
    - from:
        {{- include "rpa-browser.componentServiceFrom" . | fromJsonArray | toYaml | nindent 8 }}
      ports:
        - port: 8080
          protocol: TCP
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: {{ $root.Values.egress.dns.namespace }}
          podSelector:
            matchLabels:
              {{- toYaml $root.Values.egress.dns.podSelector | nindent 14 }}
        {{- with $dnsBlocks }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      ports:
        - port: 53
          protocol: UDP
        - port: 53
          protocol: TCP
    - to:
        {{- toYaml $c.networkPolicy.database.to | nindent 8 }}
      ports:
        - port: {{ $c.networkPolicy.database.port }}
          protocol: TCP
    {{- if $c.audit.url }}
    # The audit collector, on the port of {{ $k.key }}.audit.url.
    - to:
        {{- toYaml $c.networkPolicy.audit.to | nindent 8 }}
      ports:
        - port: {{ include "rpa-browser.componentAuditPort" . }}
          protocol: TCP
    {{- end }}
    {{- if $c.console.issuer }}
    # The console's identity provider (HTTPS), only with the console on.
    - to:
        {{- include "rpa-browser.componentIdentityProviderTo" . | nindent 8 }}
      ports:
        - port: 443
          protocol: TCP
    {{- end }}
---
# The admin listener (8081: admin API and /metrics): only {{ $k.key }}.networkPolicy.admin.from, named namespaces and pods.
# Empty: nothing else may reach it (the `control` commands run in the pod, on its loopback); the other {{ $k.product }}
# pod does, by the policy below.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ $k.name }}-admin
  namespace: {{ $root.Release.Namespace }}
  labels:
    {{- include "rpa-browser.componentLabels" (dict "root" $root "key" $k.key "component" (printf "%s-admin" $k.key)) | nindent 4 }}
spec:
  podSelector:
    matchLabels:
      {{- include "rpa-browser.componentPolicyLabels" . | nindent 6 }}
  policyTypes:
    - Ingress
  {{- with $c.networkPolicy.admin.from }}
  ingress:
    - from:
        {{- toYaml . | nindent 8 }}
      ports:
        - port: 8081
          protocol: TCP
  {{- end }}
---
# The {{ $k.product }} pods reach each other's admin listener (8081), and no other port of each other: with two replicas
# the one that does not lead passes admin requests on to the one that leads. Only the service's pods (component
# {{ $k.key }}), not the migration Job.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ $k.name }}-replicas
  namespace: {{ $root.Release.Namespace }}
  labels:
    {{- include "rpa-browser.componentLabels" (dict "root" $root "key" $k.key "component" (printf "%s-replicas" $k.key)) | nindent 4 }}
spec:
  podSelector:
    matchLabels:
      {{- include "rpa-browser.componentSelectorLabels" . | nindent 6 }}
  policyTypes:
    - Ingress
    - Egress
  ingress:
    - from:
        - podSelector:
            matchLabels:
              {{- include "rpa-browser.componentSelectorLabels" . | nindent 14 }}
      ports:
        - port: 8081
          protocol: TCP
  egress:
    - to:
        - podSelector:
            matchLabels:
              {{- include "rpa-browser.componentSelectorLabels" . | nindent 14 }}
      ports:
        - port: 8081
          protocol: TCP
{{- if and (not $k.machines) (dig "control" "url" "" $c) }}
{{- $pods := include "rpa-browser.queueFollowsControlPods" $root }}
---
# With queue.control.url: RPA Queue's pods (not the migration Job) reach RPA Control's service listener, to read how many
# machines of the pools the queues feed are online and free. One way only: RPA Control gets no path to RPA Queue.
{{- if $pods }}
# RPA Control is in this release with TLS in the pod: its pods on 8080, and its service policy admits RPA Queue's pods.
{{- else }}
# Where queue.networkPolicy.control.to says, on the port of queue.control.url.
{{- end }}
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ $k.name }}-control
  namespace: {{ $root.Release.Namespace }}
  labels:
    {{- include "rpa-browser.componentLabels" (dict "root" $root "key" $k.key "component" (printf "%s-control" $k.key)) | nindent 4 }}
spec:
  podSelector:
    matchLabels:
      {{- include "rpa-browser.componentSelectorLabels" . | nindent 6 }}
  policyTypes:
    - Egress
  egress:
    - to:
        {{- if $pods }}
        - podSelector:
            matchLabels:
              {{- include "rpa-browser.componentSelectorLabels" (dict "root" $root "key" "control") | nindent 14 }}
        {{- else }}
        {{- toYaml $c.networkPolicy.control.to | nindent 8 }}
        {{- end }}
      ports:
        - port: {{ ternary 8080 (include "rpa-browser.queueControlPort" $root | int) (not (empty $pods)) }}
          protocol: TCP
{{- end }}
{{- end -}}

{{/* ---- the checks ------------------------------------------------------------------------------------------------- */}}

{{/*
A component's checks, in the order an operator fills the values: the image and its replicas (1 or 2), the one address,
the secrets (always existing Secrets mounted as files), the TLS choice, then (RPA Queue) that its database, certificate
and admin key are not RPA Control's, the NetworkPolicy peers, the scraping, the console, and last that two replicas run
behind the NetworkPolicy (so the checks of the earlier values speak first).
*/}}
{{- define "rpa-browser.validateComponent" -}}
{{- $k := include "rpa-browser.component" . | fromJson -}}
{{- $root := .root -}}
{{- $c := index .root.Values $k.key -}}
{{- $key := $k.key -}}
{{- $_ := include "rpa-browser.componentImage" . -}}
{{- if not (has (int $c.replicas) (list 1 2)) -}}
{{- fail (printf "%s.replicas must be 1 or 2: one replica leads at a time and the other stands by to take over, so a third adds no capacity, only another replica answering 503 not_leader" $key) -}}
{{- end -}}
{{- $suffix := printf "-%s-migrate" $key -}}
{{- if gt (len (include "rpa-browser.fullname" $root)) (sub 63 (len $suffix) | int) -}}
{{- fail (printf "%s.enabled needs a release name (or fullnameOverride) of at most %d characters: %s's objects add %s to it" $key (sub 63 (len $suffix)) $k.product $suffix) -}}
{{- end -}}
{{- if and $k.machines (empty $c.publicHosts) -}}
{{- fail "control.publicHosts is required: the host names the machines dial, the first one being the one address (https://<host>), for example [rpa.example.com]" -}}
{{- end -}}
{{- $_ = required (printf "%s.database.urlSecret.name is required: an existing Secret whose key holds the runtime role's postgres:// URL (the chart mounts it as %sDATABASE_URL_FILE)" $key $k.prefix) $c.database.urlSecret.name -}}
{{- if $c.database.migrate.enabled -}}
{{- $_ = required (printf "%s.database.migrate.urlSecret.name is required while %s.database.migrate.enabled: an existing Secret with the owner role's postgres:// URL, for the migration Job (or set migrate.enabled false and migrate yourself)" $key $key) $c.database.migrate.urlSecret.name -}}
{{- end -}}
{{- if and $c.adminKey.existingSecret (empty $c.adminKey.expires) -}}
{{- fail (printf "%s.adminKey.expires is required with %s.adminKey.existingSecret: an RFC 3339 time when the admin key stops working, for example 2027-01-31T00:00:00Z" $key $key) -}}
{{- end -}}
{{- if $c.audit.url -}}
{{- $_ = required (printf "%s.audit.hmacKeySecret.name is required with %s.audit.url: an existing Secret whose key holds the HMAC key that signs every delivery, at least 32 characters (openssl rand -hex 32 > hmac-key && kubectl create secret generic %s-audit --from-file=hmac-key=hmac-key)" $key $key $k.app) $c.audit.hmacKeySecret.name -}}
{{- else if or $c.audit.hmacKeySecret.name $c.audit.authorizationSecret.name $c.audit.caConfigMap.name $c.networkPolicy.audit.to -}}
{{- fail (printf "%s.audit.hmacKeySecret, %s.audit.authorizationSecret, %s.audit.caConfigMap and %s.networkPolicy.audit.to need %s.audit.url, the collector's https:// address: set it too, or none of them (events then stay in %s's database)" $key $key $key $key $key $k.product) -}}
{{- end -}}
{{- if $k.machines -}}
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
{{- else -}}
{{- $host := include "rpa-browser.componentPublicHosts" . | splitList "," | first | splitList ":" | first -}}
{{- $_ = required (printf "queue.tls.existingSecret is required: a kubernetes.io/tls Secret whose certificate names %s, the host n8n dials (RPA Queue serves TLS itself, to n8n's pods only)" $host) $c.tls.existingSecret -}}
{{- $control := $root.Values.control -}}
{{- if $control.enabled -}}
{{- /* Each service needs its own: a database belongs to one of the two, and a key or certificate works at one only. */ -}}
{{- range $q := list $c.database.urlSecret $c.database.migrate.urlSecret -}}
{{- range $o := list $control.database.urlSecret $control.database.migrate.urlSecret -}}
{{- if and $q.name (eq $q.name $o.name) (eq $q.key $o.key) -}}
{{- fail (printf "queue.database names the Secret %s and key %s that control.database names too: RPA Queue and RPA Control each need a database of their own, so make a database and its two roles for RPA Queue and point queue.database.urlSecret and queue.database.migrate.urlSecret at their URLs" $q.name $q.key) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if and (eq $control.tls.mode "pod") (eq $c.tls.existingSecret $control.tls.existingSecret) -}}
{{- fail (printf "queue.tls.existingSecret is the Secret of control.tls.existingSecret: RPA Queue needs a certificate of its own, so make a kubernetes.io/tls Secret whose certificate names %s and set queue.tls.existingSecret to it" $host) -}}
{{- end -}}
{{- if and $c.adminKey.existingSecret (eq $c.adminKey.existingSecret $control.adminKey.existingSecret) (eq $c.adminKey.key $control.adminKey.key) -}}
{{- fail "queue.adminKey names the Secret and key of control.adminKey: RPA Queue needs an admin key of its own, so make a new key in its own Secret and set queue.adminKey.existingSecret to it" -}}
{{- end -}}
{{- end -}}
{{- /* Following the pools' machines: off unless queue.control.url is set, and nothing of it without the address. */ -}}
{{- if $c.control.url -}}
{{- $_ = required "queue.control.keySecret.name is required with queue.control.url: an existing Secret whose key holds the read-only client key of RPA Control, as control key create --read-only --pools <names> printed it (kubectl create secret generic rpa-queue-control-key --from-file=client-key=control-key)" $c.control.keySecret.name -}}
{{- else if or $c.control.keySecret.name $c.control.caConfigMap.name $c.networkPolicy.control.to -}}
{{- fail "queue.control.keySecret, queue.control.caConfigMap and queue.networkPolicy.control.to need queue.control.url, RPA Control's https:// address: set it too, or none of them (a Windows pool then has its limit on runs at once alone)" -}}
{{- end -}}
{{- end -}}
{{- if $root.Values.networkPolicy.enabled -}}
{{- if empty $c.networkPolicy.database.to -}}
{{- fail (printf "%s.networkPolicy.database.to is required while networkPolicy.enabled: where %s's database is (an ipBlock or a podSelector); egress is DNS and the database only" $key $k.product) -}}
{{- end -}}
{{- if and $c.audit.url (empty $c.networkPolicy.audit.to) -}}
{{- fail (printf "%s.networkPolicy.audit.to is required with %s.audit.url while networkPolicy.enabled: where the audit collector is (an ipBlock, or a podSelector for one in the cluster); egress is DNS, the database and the collector only" $key $key) -}}
{{- end -}}
{{- $metadata := include "rpa-browser.metadataRanges" $root | fromJsonArray -}}
{{- $egress := list (list (printf "%s.networkPolicy.database.to" $key) $c.networkPolicy.database.to "database") (list (printf "%s.networkPolicy.audit.to" $key) $c.networkPolicy.audit.to "collector") (list (printf "%s.networkPolicy.control.to" $key) (dig "networkPolicy" "control" "to" (list) $c) "RPA Control load balancer") -}}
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
{{- if $k.machines -}}
{{- if empty (include "rpa-browser.controlServiceFrom" $root | fromJsonArray) -}}
{{- fail (ternary "control.networkPolicy.service.from is required while networkPolicy.enabled: the machines' or the load balancer's address ranges (n8n's pods are admitted already; with service.type LoadBalancer and externalTrafficPolicy Local, control.service.loadBalancerSourceRanges serves for it)" "control.networkPolicy.service.from is required while networkPolicy.enabled: your ingress controller's pods, the only peer of the plain service listener" (eq $c.tls.mode "pod")) -}}
{{- end -}}
{{- else -}}
{{- include "rpa-browser.namedPeers" (dict "peers" ($c.networkPolicy.service.from | default list) "what" "queue.networkPolicy.service.from (other n8n pods, by their labels)") -}}
{{- if and $c.control.url (empty $c.networkPolicy.control.to) (not (include "rpa-browser.queueFollowsControlPods" $root)) -}}
{{- fail "queue.networkPolicy.control.to is required with queue.control.url while networkPolicy.enabled, unless RPA Control is in this release with control.tls.mode pod: where RPA Control's service listener is reached (an ipBlock of its load balancer, or your ingress controller's pods), egress on the port of queue.control.url only" -}}
{{- end -}}
{{- end -}}
{{- include "rpa-browser.namedPeers" (dict "peers" ($c.networkPolicy.admin.from | default list) "what" (printf "%s.networkPolicy.admin.from" $key)) -}}
{{- end -}}
{{- if $c.serviceMonitor.enabled -}}
{{- if not $root.Values.networkPolicy.enabled -}}
{{- fail (printf "%s.serviceMonitor.enabled needs networkPolicy.enabled: without the NetworkPolicy the admin listener (and /metrics) stays on the pod's loopback" $key) -}}
{{- end -}}
{{- if empty $c.networkPolicy.admin.from -}}
{{- fail (printf "%s.serviceMonitor.enabled needs %s.networkPolicy.admin.from (your Prometheus pods): otherwise the admin NetworkPolicy blocks the scrape" $key $key) -}}
{{- end -}}
{{- if empty $c.metricsToken.existingSecret -}}
{{- fail (printf "%s.serviceMonitor.enabled needs %s.metricsToken.existingSecret: an existing Secret whose key %s holds the metrics token (rpa_mt_ and 32 random bytes in base64url; deploy/scripts/rpa-secrets.sh makes it), which %s asks for on /metrics and Prometheus sends; without it /metrics refuses every scrape" $key $key $c.metricsToken.key $k.product) -}}
{{- end -}}
{{- end -}}
{{- if $c.console.issuer -}}
{{- $_ = required (printf "%s.console.clientId is required with %s.console.issuer: the console's client (application) id at the identity provider" $key $key) $c.console.clientId -}}
{{- $_ = required (printf "%s.console.clientSecret.existingSecret is required with %s.console.issuer: an existing Secret whose key holds the client secret" $key $key) $c.console.clientSecret.existingSecret -}}
{{- $_ = required (printf "%s.console.url is required with %s.console.issuer: https://<host>, the address admins open the console at" $key $key) $c.console.url -}}
{{- if not $root.Values.networkPolicy.enabled -}}
{{- fail (printf "%s.console needs networkPolicy.enabled: without it the admin listener, where the console is, stays on the pod's loopback and has no Service" $key) -}}
{{- end -}}
{{- if empty $c.networkPolicy.admin.from -}}
{{- fail (printf "%s.console needs %s.networkPolicy.admin.from: your ingress controller's pods, which carry the console's address to the admin listener" $key $key) -}}
{{- end -}}
{{- if empty $c.console.identityProviderTo -}}
{{- fail (printf "%s.console.identityProviderTo is required with %s.console.issuer: where the identity provider is (egress on 443), for example [{ipBlock: {cidr: 0.0.0.0/0}}] for one on the internet, which reaches public addresses only (the chart cuts the private, link-local and metadata ranges out of it); for one inside your network, its own range" $key $key) -}}
{{- end -}}
{{- $_ := include "rpa-browser.componentIdentityProviderTo" . -}}
{{- else if or $c.console.clientId $c.console.clientSecret.existingSecret $c.console.url $c.console.rolesClaim $c.console.roleMap $c.console.caConfigMap.name -}}
{{- fail (printf "%s.console.issuer is required with the other %s.console values: the console is off without it" $key $key) -}}
{{- end -}}
{{- if and (eq (int $c.replicas) 2) (not $root.Values.networkPolicy.enabled) -}}
{{- fail (printf "%s.replicas 2 needs networkPolicy.enabled: the replica that does not lead passes admin requests (the control commands, the console) on to the leader's admin listener, which the chart puts on the pod's address only behind its NetworkPolicy (without it, on the loopback, where the other replica cannot reach it)" $key) -}}
{{- end -}}
{{- end -}}

{{/* RPA Control's checks (control.enabled) and RPA Queue's (queue.enabled), from rpa-browser.validate. */}}
{{- define "rpa-browser.validateControl" -}}
{{- include "rpa-browser.validateComponent" (dict "root" . "key" "control") -}}
{{- end -}}

{{- define "rpa-browser.validateQueue" -}}
{{- include "rpa-browser.validateComponent" (dict "root" . "key" "queue") -}}
{{- end -}}
