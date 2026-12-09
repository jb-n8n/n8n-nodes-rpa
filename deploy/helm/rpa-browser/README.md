# rpa-browser Helm chart

**For:** the platform operator who installs the chart. **What:** the chart's install command, its values and what to check on the first install.

The RPA browser service for n8n workers. Each pod runs the `rpa-browser` image: Playwright's run-server behind the token gate. A pod serves at most `sessionsPerReplica` browser sessions, reports metrics on port 9464 when it has a metrics token, and drains on scale-in. The chart works with Helm 3 and Helm 4 (`apiVersion: v2`).

The token goes from `openssl` to the Secret through a pipe, so it is in no command line and no shell history. The key of the Secret is `token` (the chart's `token.key`). The gate's certificate, for the Service's name, goes into a TLS Secret of its own (see [TLS](#tls)):

```sh
kubectl create namespace rpa-browser
openssl rand -hex 32 | tr -d '\n' \
  | kubectl -n rpa-browser create secret generic rpa-browser-token --from-file=token=/dev/stdin
kubectl -n rpa-browser create secret tls rpa-browser-tls --cert=rpa-browser.crt --key=rpa-browser.key
helm install rpa-browser deploy/helm/rpa-browser -n rpa-browser \
  --set image.repository=ghcr.io/jb-n8n/rpa-browser --set image.tag=<version> \
  --set token.existingSecret=rpa-browser-token \
  --set tls.existingSecret=rpa-browser-tls \
  --set n8n.podSelector.app\\.kubernetes\\.io/name=n8n \
  --set n8n.namespaceSelector.kubernetes\\.io/metadata\\.name=n8n \
  --set 'egress.allowedCIDRs={0.0.0.0/0}' --set 'egress.exceptCIDRs={10.0.0.0/8}'
```

`n8n.namespaceSelector` names n8n's namespace (here `n8n`); without it, only pods in the release namespace are admitted.

Use the RPA Browser credential in Browser Server mode, with endpoint `wss://<release>.<namespace>.svc.cluster.local:3000/` and the token from the secret. Without `tls.existingSecret` the endpoint is `ws://` and the same address.

`deploy/scripts/rpa-secrets.sh --namespace rpa-browser` makes the token's Secret and the metrics token's Secret, `rpa-browser-metrics`, in place of the `openssl` line.

`values.yaml` documents every value. The sections below are the parts that need a decision, or a check on the first install.

`requirePolicy: true` makes the gate refuse a session from an n8n process that sends no instance policy hash (`BROWSER_GATE_REQUIRE_POLICY`; see [Services that require a policy](../../../docs/reference/instance-policy.md#services-that-require-a-policy)). It is off by default.

## TLS

With `tls.existingSecret`, the gate serves `wss://` on port 3000 and HTTPS on the metrics port, with one certificate. The token and the metrics token then cross the cluster network encrypted. Without it, the endpoint is plain `ws://` and the token crosses the cluster network in clear. Plain `ws://` is acceptable only on one host's own container network, as in the Compose stack.

- The Secret holds the certificate chain and its key, under `tls.crt` and `tls.key` (`tls.certKey`, `tls.keyKey`). It is never the token's or the metrics token's Secret: the chart refuses both.
- The pods mount the two keys as files that only the gate's user can read (mode 0440, group of the pod's `fsGroup`).
- The certificate should name the Service, `<release>.<namespace>.svc.cluster.local`. Neither the chart nor the image makes one: take it from your CA, cert-manager included.
- n8n trusts it by its CA (a public CA, or your own CA in `NODE_EXTRA_CA_CERTS` on every n8n process), or by its SHA-256 fingerprint in the credential's **Certificate Fingerprint (SHA-256)**. The setup command writes the fingerprint with `--browser-fingerprint <sha256>`.
- The gate reads the files at start. After a renewal, restart the Deployment with `kubectl -n rpa-browser rollout restart deploy/rpa-browser`. Each old pod drains first.

## Drain and eviction

On SIGTERM the gate refuses new sessions and its readiness probe fails, so the pod leaves the Service. The probe runs the image's health command, which asks `/healthz` with the health token the gate writes to `/tmp` at start. The liveness probe stays a TCP check, so a draining pod is not restarted. The pod exits once its sessions end, or once `drainSeconds` has passed. `terminationGracePeriodSeconds` is `drainSeconds + 30` (630 s by default).

Anything that stops pods has to allow that long:

- **Cluster autoscaler** caps a scale-down eviction at `--max-graceful-termination-sec`, which defaults to 600. That is below the default 630, so the pod is killed when the drain ends, without the 30 s the run-server needs to stop cleanly. With a `drainSeconds` above 600, a session still open 600 s after the scale-down starts is cut off.
  - Set the flag to at least `drainSeconds + 30`.
  - Or keep the cluster autoscaler away from browser nodes, for example with the pod annotation `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"` through `podAnnotations`.
- **Node drains** go through the PodDisruptionBudget. Its default, `maxUnavailable: 1`, lets even a single pod be evicted, and the evicted pod still drains for its full grace period. Set `podDisruptionBudget.minAvailable` instead to keep pods serving; with it at or above the pod count, evictions wait.
- **`/tmp`** is an emptyDir with `tmpVolume.sizeLimit` (2Gi by default). It holds Chromium's profiles, downloads and caches. A pod that writes more than the limit is evicted at once, with no drain, and its sessions end. Size the limit for `sessionsPerReplica` browsers and their downloads.

## Scaling

`autoscaling.mode` picks the scaler:

| Mode | Scaler |
|---|---|
| empty (default) | `keda` when `autoscaling.prometheus.serverAddress` is set, `hpa-cpu` otherwise |
| `keda` | KEDA ScaledObject on demand: sessions in use plus runs waiting, over capacity |
| `hpa-cpu` | HorizontalPodAutoscaler on CPU; needs `resources.requests.cpu` |
| `none` | a fixed `replicas` |

Installed with this chart, every mode runs at least two pods by default (`replicas: 2`, `autoscaling.min: 2`), so a pod that restarts, drains or crashes leaves the other one serving. The `k8s-browser` Terraform module sets both from its `autoscaling.min`, which defaults to 1: through the module the default is one pod, and `autoscaling = { min = 2 }` gives two. `spreadAcrossNodes` (on by default) adds a soft topology spread over `kubernetes.io/hostname`, so the two pods prefer two nodes; a cluster with one node still runs both, and `topologySpreadConstraints` of your own replace it. Set `replicas` and `autoscaling.min` to 1 for a test install.

With `keda`, the service scales on sessions in use plus runs waiting. A run that finds every session in use waits up to its **Options → Wait for a Free Browser Session** (300 s by default, at most 600) and asks again about once a second. The gate answers each of those asks `busy` and counts it in `rpa_browser_refused_total{reason="capacity"}`, so the refusals per second are about the number of runs waiting. KEDA's Prometheus trigger uses this query:

```
(
  sum(rpa_browser_sessions_active{sel} * (1 - rpa_browser_draining{sel}))
  + (sum(rate(rpa_browser_refused_total{sel,reason="capacity"}[window])) or vector(0))
)
  / (sum(rpa_browser_sessions_capacity{sel} * (1 - rpa_browser_draining{sel})) > 0)
```

- `sel` is `namespace="<namespace>",app_kubernetes_io_instance="<release>"`.
- `window` is five scrape intervals, `metrics.podMonitor.interval` times 5: `75s` at the default `15s`. That is the shortest window that still holds four samples when one scrape is missing or late. If you scrape port 9464 another way, set `metrics.podMonitor.interval` to your scrape interval anyway.
- Draining pods drop out of the sessions in use and of the capacity. Their refusals stay in: each ask is counted once, by the pod that refused it, and a draining pod counts its refusals as `draining` instead.
- A pod that restarts starts its counter again at 0, and `rate()` reads that as a reset. With no refusals the waiting term is 0. With no refusal samples at all it falls back to 0 too, so an idle service still reads its sessions in use.
- Demand goes above 1 while runs wait. `metricType: Value` makes KEDA scale to `ceil(replicas × demand / targetUtilization)`, so one step can add the pods the waiting runs need, while the runs wait up to their **Wait for a Free Browser Session**.
- A node older than this release asks less often while it waits, so for its runs the waiting figure reads low.
- `ignoreNullValues: "false"`: if there are no samples, or every pod is draining (capacity 0), the result is empty. KEDA reports an error and keeps the current replica count. It never scales in on missing data.
- `metrics.podMonitor.enabled` writes both labels. If you scrape port 9464 another way, your scrape config must write the same two labels.
- While `networkPolicy.enabled`, `metrics.from` must name your Prometheus pods, or the chart refuses to render: the policy would block the scrape.
- KEDA reads the metrics, so `keda` needs a metrics token. See [Metrics](#metrics).

## Metrics

The gate opens its metrics port (9464) only with a metrics token. Every scrape sends it as a Bearer token. Without it there are no metrics, so `metrics.podMonitor.enabled` and the `keda` mode refuse to render without `metrics.token.existingSecret`.

Put the token in a Secret of its own. The monitoring stack reads this Secret, so it holds the metrics token and nothing else. The chart refuses the gate token's Secret here. `deploy/scripts/rpa-secrets.sh` makes it as `rpa-browser-metrics`. By hand, the token is `rpa_mt_` and at least 43 base64url characters:

```sh
printf 'rpa_mt_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" \
  | kubectl -n rpa-browser create secret generic rpa-browser-metrics --from-file=metrics-token=/dev/stdin
helm upgrade rpa-browser deploy/helm/rpa-browser -n rpa-browser --reuse-values \
  --set metrics.token.existingSecret=rpa-browser-metrics
```

- The pod reads the key `metrics-token` (`metrics.token.key`) as a file. The PodMonitor points its `authorization` at the same Secret and key.
- Give your Prometheus read access to this Secret only. It never needs the gate token's Secret or the TLS Secret.
- With `tls.existingSecret`, the PodMonitor scrapes with `scheme: https` and checks the certificate for `<release>.<namespace>.svc.cluster.local`. When your own CA issued it, `metrics.podMonitor.caConfigMap` (`name`, and `key`, by default `ca.crt`) names a ConfigMap with the CA's certificate. The PodMonitor never names the TLS Secret.
- Each peer in `metrics.from` names pods or namespaces by their labels. An empty selector would admit every pod, so the chart refuses it.

## Egress

The NetworkPolicy allows egress only to two kinds of destination:
- cluster DNS on 53: kube-dns, plus `egress.dns.ipBlocks`
- `egress.allowedCIDRs` on 80 and 443

Every allowed CIDR that contains one of these ranges gets it as an `except`. A CIDR inside one of them is refused.

| Range | What it is |
|---|---|
| `169.254.0.0/16` | link-local: the 169.254.169.254 metadata service of AWS, GCP, Azure and OCI; ECS task metadata |
| `fe80::/10` | IPv6 link-local |
| `fd00:ec2::/32` | AWS instance metadata over IPv6 |
| `100.100.100.200/32` | Alibaba Cloud metadata |
| `168.63.129.16/32` | Azure WireServer |
| `fd20:ce::254/128` | GCP metadata over IPv6 |

- **`egress.exceptCIDRs`** cuts more ranges out of every allowed CIDR that contains them. List your VPC, pod and service ranges so that `0.0.0.0/0` doesn't reach n8n, Redis, the database, or other pods listening on 80/443.
- **NodeLocal DNSCache** listens on `169.254.20.10` on every node, and pods that use it send DNS there, not to kube-dns. Add `169.254.20.10/32` to `egress.dns.ipBlocks`. It is the only address inside a metadata range the chart accepts, and only in the DNS rule.
- **Cilium (`egress.fqdns`, `networkPolicy.cilium`)** adds a CiliumNetworkPolicy:
  - It allows the listed names on 80 and 443 through Cilium's DNS proxy.
  - It denies the metadata ranges and `egress.exceptCIDRs` on every port, so a name that resolves into them stays blocked.
  - Names are lower case, with one leading `*.` label at most. `*`, `*.*` and `*.<tld>` are refused.
  - **`networkPolicy.cilium.enabled`** (default `false`) renders the CiliumNetworkPolicy even without `egress.fqdns`. Set it when Cilium enforces the cluster's policies (AKS with Cilium, GKE Dataplane V2). It needs Cilium's CRDs. The NetworkPolicy keeps every allow, so without `egress.fqdns` the policy holds the deny below alone.
  - **`networkPolicy.cilium.denyKubeAPIServer`** (default `true`) denies the browser pods the cluster's API server on every port. The NetworkPolicy matches it by address only, and on AKS and GKE its address is outside the cluster's ranges, so `egress.exceptCIDRs` does not cover it. The browser pods need nothing from it.
  - **To confirm on a Cilium cluster:** that a deny over the pod range (in `egress.exceptCIDRs`) doesn't also block kube-dns. Cilium's CIDR rules are meant to match only destinations outside the cluster.
- **Enforcement** needs a CNI that enforces NetworkPolicy. On EKS, enable the VPC CNI network policy agent.

## RPA Control

The same chart also installs RPA Control, the control service that connects the Windows machines. Turn it on with
`control.enabled` (off by default, so a release without it upgrades in place). The work queues are in RPA Queue (below).
It adds:

- a Deployment of the `rpa-control` image with one replica, or two of which one leads (`control.replicas: 2`, behind
  `networkPolicy.enabled`; more are refused, as one replica serves at a time): with two, a rolling update one pod at a
  time, a soft anti-affinity over nodes, and readiness on `/healthz` on both pods; non-root, with a read-only root
  filesystem. Readiness and liveness run the image's health command in the container. `/healthz` answers only a
  request with the health token that the process writes under `/tmp` at start, and the command sends it.
- the Service `<release>-control` for the machines' HTTPS address (443 with TLS in the pod, `control.tls.mode: pod`; 80
  behind your ingress, `proxy`), an optional Ingress, and the Service `<release>-control-admin` for the admin listener.
  With TLS in the pod and `networkPolicy.enabled` the admin listener is on the pod's address and serves HTTPS with the
  same certificate. Behind your ingress (`proxy`) it is plain HTTP.
- with TLS in the pod, `control.tls.postQuantum` (default `prefer`): `require` makes the service listener accept only
  TLS 1.3 with a hybrid post-quantum key exchange, so a machine or n8n that cannot do it cannot connect. The health
  command runs on the image's own Node, which can, and the admin listener keeps the default TLS options
  ([TLS in the pod](../../../docs/install/rpa-control-kubernetes.md#tls-in-the-pod))
- one NetworkPolicy per listener: the service listener from n8n and `control.networkPolicy.service.from`, the admin
  listener from the named pods and namespaces of `control.networkPolicy.admin.from` only; and one between RPA Control's
  own pods, on the admin port only, for the admin hop of two replicas
- a migration Job (a Helm hook, with the database owner's URL), a PodDisruptionBudget and an optional ServiceMonitor.
  With TLS in the pod it scrapes HTTPS and checks the certificate against the first public host. For a private CA,
  put the CA certificate (never the Secret with the private key) in a ConfigMap and name it in
  `control.serviceMonitor.caConfigMap` (`name`, `key`). Without it Prometheus trusts its own roots, which fits a
  certificate from a public CA. Behind your ingress it scrapes plain HTTP.
- with `control.metricsToken.existingSecret`, the metrics token mounted as a file. `/metrics` answers only a request
  with that token, and the ServiceMonitor sends it from the same Secret. The chart refuses a ServiceMonitor without it.
  The monitoring stack reads that Secret, so it should hold the token and nothing else (`rpa-control-metrics`, which
  `deploy/scripts/rpa-secrets.sh` makes). The chart cannot check this.
- with `control.audit.url`, delivery of its audit events to your SIEM over HTTPS, signed with the key of
  `control.audit.hmacKeySecret` (and, for a collector that wants a token, the `Authorization` value of
  `control.audit.authorizationSecret`), and egress to `control.networkPolicy.audit.to` on the address's port

Every secret comes from an existing Secret, mounted as a file; the chart never takes a secret as a value. The operator
guide, with the secrets, the values, the TLS choices, audit delivery, the admin commands and upgrades:
[RPA Control on Kubernetes and Amazon ECS](../../../docs/install/rpa-control-kubernetes.md).

## RPA Queue

The same chart also installs RPA Queue, the service that holds the work queues of browser and desktop bots. Turn it on
with `queue.enabled`. It is off by default, so a release without it upgrades in place. Its values have the names of
RPA Control's, without the keys only the machines need. It adds:

- a Deployment of the `rpa-queue` image with one replica, or two of which one leads (`queue.replicas: 2`, behind
  `networkPolicy.enabled`)
- the Service `<release>-queue`, inside the cluster only, on 443 with TLS in the pod. n8n's pods reach RPA Queue at
  `https://<release>-queue.<namespace>.svc.cluster.local` unless `queue.publicHosts` names another host.
- the Service `<release>-queue-admin` for the admin listener
- one NetworkPolicy per listener: the service listener admits n8n's pods (and the n8n pods of
  `queue.networkPolicy.service.from`) and nothing else. Egress is DNS, its database, the audit collector and, with
  the console, the console's identity provider. RPA Control too, with `queue.control.url` (below).
- a migration Job, a PodDisruptionBudget and an optional ServiceMonitor, with the metrics token of
  `queue.metricsToken.existingSecret` as for RPA Control (a Secret of its own, `rpa-queue-metrics`). It always scrapes
  HTTPS, with the CA of `queue.serviceMonitor.caConfigMap` when RPA Queue's certificate comes from a private CA.
- with `queue.control.url` only: RPA Queue follows the machines of the Windows pools its queues feed. It reads them
  from RPA Control with a read-only client key from an existing Secret (`queue.control.keySecret`). One more
  NetworkPolicy lets RPA Queue's pods reach RPA Control and nothing else: RPA Control's pods of the same release, or
  `queue.networkPolicy.control.to`. While `networkPolicy.enabled`, `queue.networkPolicy.control.to` is required with
  `queue.control.url`, unless RPA Control is in the same release with `control.tls.mode: pod`. RPA Control gets no path
  to RPA Queue. Off by default, and then nothing of it is rendered.

RPA Queue needs a database, a certificate and an admin key of its own. With `control.enabled` the chart refuses
RPA Control's. Every secret comes from an existing Secret, mounted as a file. The operator guide:
[RPA Queue on Kubernetes](../../../docs/install/rpa-queue-kubernetes.md).

## Checks

`tests/render.sh` needs helm, kubeconform and node, plus the network on the first run to fetch schemas. It runs from any directory and checks:
- `helm lint --strict` with twelve value sets: five with RPA Control on (one with `control.tls.postQuantum: require`),
  three with RPA Queue on (two beside RPA Control, one of them following the pools' machines), one with a scrape
  interval of `1m30s` for the KEDA query's rate window and one with TLS on the gate
- kubeconform with the Kubernetes and CRD schemas
- the renders that must fail, each with its message
- `tests/assert.mjs`: the policy facts (metadata ranges, ingress, drain, scalers and the KEDA demand query, token, ports)
