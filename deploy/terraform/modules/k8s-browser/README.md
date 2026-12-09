# k8s-browser

**For:** the platform operator who installs the browser service with Terraform. **What:** the module's inputs, outputs and the token Secret it needs.

A Terraform module that installs the RPA browser service on Kubernetes, next to an existing n8n. It makes one `helm_release` of the [`rpa-browser` chart](../../../helm/rpa-browser). Each pod runs the `rpa-browser` image: Playwright's run-server behind the token gate. A pod serves a fixed number of browser sessions, reports metrics and drains on scale-in.

n8n's workers connect to the service through the RPA Browser credential in Browser Server mode. Chromium never runs inside an n8n pod.

## Requirements

- Terraform 1.11 or later.
- The Helm provider 3.x (`hashicorp/helm ~> 3.0`). The module was written against the [v3.3.0 `helm_release` docs](https://registry.terraform.io/providers/hashicorp/helm/3.3.0/docs/resources/release). You configure the provider; in v3, `kubernetes` is an attribute, `kubernetes = { ... }`.
- An existing namespace with the token Secret in it (see below).
- For `wss://`: a certificate for the Service's name in a TLS Secret (see [The certificate](#the-certificate)).
- A CNI that enforces NetworkPolicy, unless you set `network_policy_enabled = false`. On EKS that means the VPC CNI network policy agent; Calico and Cilium also work.
- For `autoscaling.mode = "keda"` (the default once `prometheus_server` is set):
  - KEDA installed in the cluster
  - a Prometheus that scrapes port 9464
  - a metrics token Secret (`metrics_token_secret_name`)
- For `pod_monitor_enabled`: the Prometheus Operator CRDs and a metrics token Secret.
- For `egress_fqdns`: Cilium.

## The token

The module never takes, creates or reads the gate token, so the token never enters Terraform state or outputs. Create the Secret yourself, or with External Secrets, before you apply. By hand, the token goes from `openssl` to the Secret through a pipe, so it is in no command line and no shell history. The key of the Secret is `token` (`token_secret_key`):

```sh
openssl rand -hex 32 | tr -d '\n' \
  | kubectl -n <namespace> create secret generic rpa-browser-token --from-file=token=/dev/stdin
```

Then pass its name as `token_secret_name`. Don't add a `kubernetes_secret` data source to look the token up: that copies it into state. The RPA Browser credential in n8n gets the same token; [Configure n8n](#configure-n8n) shows how to pass it without Terraform.

For metrics (KEDA or `pod_monitor_enabled`), make a metrics token the same way, in a Secret of its own. Your monitoring stack reads this Secret, so it holds the metrics token and nothing else. Then pass its name as `metrics_token_secret_name`:

```sh
printf 'rpa_mt_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" \
  | kubectl -n <namespace> create secret generic rpa-browser-metrics --from-file=metrics-token=/dev/stdin
```

`deploy/scripts/rpa-secrets.sh --namespace <namespace>` makes both Secrets, `rpa-browser-token` and `rpa-browser-metrics`, the same way, each only where it is missing.

## The certificate

With `tls_secret_name`, the gate serves `wss://` on port 3000 and HTTPS on the metrics port, with one certificate. The token and the metrics token then cross the cluster network encrypted. Without it, the endpoint is plain `ws://` and the token crosses the cluster network in clear. Use plain `ws://` only when that network is one you trust with the token.

The certificate should name the Service, `<release_name>.<namespace>.svc.cluster.local`. Put it in a TLS Secret of its own, never in the token's or the metrics token's Secret (the module and the chart refuse both). The pods read it as files that only the gate's user can read:

```sh
kubectl -n <namespace> create secret tls rpa-browser-tls --cert=rpa-browser.crt --key=rpa-browser.key
```

n8n trusts the certificate in one of two ways:
- by its CA: a public CA, or your own CA in `NODE_EXTRA_CA_CERTS` on every n8n process (main and workers)
- by its SHA-256 fingerprint in the RPA Browser credential's Certificate Fingerprint field: add `--browser-fingerprint <sha256>` to the setup command

With `pod_monitor_enabled`, the PodMonitor scrapes over HTTPS and checks the certificate for the Service's name. When your own CA issued it, put the CA's certificate in a ConfigMap and pass it as `pod_monitor_ca_config_map`. The PodMonitor never names the TLS Secret, so the monitoring stack never reads the private key.

The gate reads the files when it starts. After you renew the certificate, restart the Deployment (`kubectl -n <namespace> rollout restart deployment/<release_name>`). With a fingerprint, update the credential too.

## Example

```hcl
provider "helm" {
  kubernetes = {
    config_path = "~/.kube/config"
  }
}

module "rpa_browser" {
  source = "../../modules/k8s-browser" # or git::https://github.com/jb-n8n/n8n-nodes-rpa.git//deploy/terraform/modules/k8s-browser?ref=<tag>

  namespace         = "n8n"
  token_secret_name = "rpa-browser-token"
  tls_secret_name   = "rpa-browser-tls" # wss://, leave it out for plain ws://
  image = {
    repository = "ghcr.io/jb-n8n/rpa-browser"
    tag        = "0.4.0"
  }

  # Only n8n's workers may open sessions.
  n8n_pod_selector = { "app.kubernetes.io/component" = "worker" }

  # The sites the browser may open on 80/443. Cut the cluster's own ranges out of 0.0.0.0/0.
  allowed_egress_cidrs = ["0.0.0.0/0"]
  egress_except_cidrs  = ["10.0.0.0/16", "172.20.0.0/16"] # VPC / pod range, service range

  autoscaling = {
    prometheus_server = "http://prometheus-operated.monitoring.svc:9090"
    min               = 1
    max               = 10
  }
  metrics_from = [{
    namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }
    pod_selector       = { "app.kubernetes.io/name" = "prometheus" }
  }]
  pod_monitor_enabled       = true
  pod_monitor_labels        = { release = "kube-prometheus-stack" }
  pod_monitor_ca_config_map = { name = "rpa-ca" } # your CA's certificate, key ca.crt

  metrics_token_secret_name = "rpa-browser-metrics"
}

output "rpa_browser" {
  value = module.rpa_browser.n8n_settings
}
```

## Configure n8n

After `terraform apply`, export the n8n API key and the token in your shell, then run the command `terraform output -raw configure_command` prints (exported from your root module), with the version of the RPA node in your n8n in place of `<version>`. It is the setup command, the API key way ([how](../../../../docs/reference/operator.md#no-shell-on-n8ns-machine-with-an-api-key)): it creates the RPA Browser credential and the import form through n8n's public API. It reads both secrets from the environment and never carries them.

Read the token straight from the Secret rather than pasting it, so it never lands in your shell history. Escape dots in the key for kubectl's jsonpath; `n8n_settings.notes` prints this line with the dots already escaped:

```sh
read -rs N8N_API_KEY && export N8N_API_KEY   # paste the key, then Enter; nothing is echoed
export RPA_BROWSER_TOKEN="$(kubectl -n n8n get secret rpa-browser-token -o jsonpath='{.data.token}' | base64 -d)"
npx 'n8n-nodes-rpa@<version>' setup --url 'https://n8n.example.com' --browser-url 'wss://rpa-browser.n8n.svc.cluster.local:3000/'   # = configure_command
unset N8N_API_KEY RPA_BROWSER_TOKEN
```

When n8n trusts the certificate by its fingerprint, add it to the command. The fingerprint is not a secret:

```sh
--browser-fingerprint "$(openssl x509 -in rpa-browser.crt -noout -fingerprint -sha256 | cut -d= -f2)"
```

Add `--project-id <id>` to work in that n8n project instead of your personal one.

## RPA Control

The `control` input installs RPA Control in the same release (the chart's `control` section). RPA Control is the control
service that connects the Windows machines. The work queues are in RPA Queue ([below](#rpa-queue)). It is `null` by
default: not installed. Every secret is named by an existing Secret or ConfigMap and its key, never given, so none
enters Terraform state:

```hcl
  control = {
    public_hosts                = ["rpa.example.com"]
    tls_mode                    = "pod"
    tls_secret_name             = "rpa-control-tls"
    database_url                = { secret_name = "rpa-control-database" }
    migrate_url                 = { secret_name = "rpa-control-database", key = "owner-url" }
    service_type                = "LoadBalancer"
    load_balancer_source_ranges = ["192.0.2.0/24"]
    database_to                 = [{ cidr = "10.0.20.0/24" }]
  }
```

RPA Control's image takes the browser's `image.tag` (both are released under one version), so changing that tag also
upgrades RPA Control and runs its migration; `control.image` with a tag or digest pins it on its own. With TLS in the
pod behind a `LoadBalancer` Service, the Service keeps each machine's address, and `load_balancer_source_ranges` are
also the ranges the NetworkPolicy admits to the service listener; give `service_from` instead when the load balancer
proxies TCP and the pod sees the load balancer's own addresses.

Audit delivery to your SIEM is `control.audit`: the collector's `https://` address, the Secret with the HMAC key that
signs every delivery, and where the collector is (the NetworkPolicy's egress, on the address's port). A collector that
wants a token takes its whole `Authorization` value (`Bearer <token>`, with the scheme it names) from `authorization`,
a Secret and key mounted as a file like the HMAC key. `deploy/scripts/rpa-secrets.sh --namespace <namespace> --control` makes the HMAC key and the
admin key in the Secret `rpa-control` (the keys `hmac-key` and `admin-key`), and the metrics token in a Secret of its
own, `rpa-control-metrics` (the key `metrics-token`):

```hcl
    audit = {
      url           = "https://siem.example.com/rpa-audit"
      hmac_key      = { secret_name = "rpa-control" }
      authorization = { secret_name = "rpa-control-audit-authorization" }
      to            = [{ cidr = "192.0.2.10/32" }]
    }
```

The admin console with single sign-on is `control.console`, the chart's `control.console` values as they are, with
the client secret named by its Secret; the chart checks them, and it needs `network_policy_enabled` and `admin_from`
(your ingress controller's pods). Setting up the identity provider and the Ingress:
[The RPA Control console with single sign-on](../../../../docs/install/rpa-control-console.md).

```hcl
    console = {
      issuer               = "https://login.microsoftonline.com/<tenant id>/v2.0"
      client_id            = "<application (client) id>"
      client_secret        = { secret_name = "rpa-console-oidc" }
      url                  = "https://rpa-admin.example.com"
      identity_provider_to = [{ cidr = "0.0.0.0/0" }] # public addresses only: the chart cuts out private, link-local and metadata ranges
    }
```

`/metrics` on the admin listener answers only a request with the metrics token. `control.metrics_token` names its
Secret, mounted as a file, and `control.service_monitor` sends it from the same Secret. A ServiceMonitor needs it.
The monitoring stack reads that Secret, so it holds the token and nothing else. The monitoring stack needs read access
to it only. What else it may read is set by its own role
([What the Prometheus Operator can read](../../../../docs/reference/monitoring.md#what-the-prometheus-operator-can-read)):

With `tls_mode = "pod"` the admin listener serves HTTPS with the certificate of `tls_secret_name`, and the
ServiceMonitor checks it against the first public host. For a certificate from a private CA, `ca_config_map` names a
ConfigMap with that CA's certificate (key `ca.crt` by default). Never name the TLS Secret there: it holds the private key.

```hcl
    metrics_token   = { secret_name = "rpa-control-metrics" } # key metrics-token
    admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
    service_monitor = { enabled = true, ca_config_map = { name = "rpa-ca" } } # kubectl -n <namespace> create configmap rpa-ca --from-file=ca.crt=./ca.pem
```

The probes run the image's health command in the container, so they need no input. `/healthz` answers only a request
with the health token that the process writes at start, and the command sends it.

Two replicas, of which one leads and the other takes over, are `replicas = 2` in `control` (1 by default; 2 needs
`network_policy_enabled`; more are refused): [Two replicas](../../../../docs/install/rpa-control-kubernetes.md#8-two-replicas).

The variable's description lists every field. What to create first, the TLS choices, audit delivery, the admin commands and upgrades:
[RPA Control on Kubernetes and Amazon ECS](../../../../docs/install/rpa-control-kubernetes.md).

## RPA Queue

The `queue` input installs RPA Queue in the same release (the chart's `queue` section). RPA Queue holds the work queues
of browser and desktop bots. Only n8n's pods reach it, inside the cluster. It is `null` by default: not installed. Its
fields have the names of `control`'s, without those only the machines use. Every secret is named by an existing Secret
or ConfigMap and its key, never given:

```hcl
  queue = {
    tls_secret_name = "rpa-queue-tls"
    database_url    = { secret_name = "rpa-queue-database" }
    migrate_url     = { secret_name = "rpa-queue-database", key = "owner-url" }
    database_to     = [{ cidr = "10.0.21.0/24" }]
  }
```

RPA Queue needs a database, a certificate and an admin key of its own. With `control` set, the module refuses
RPA Control's. `metrics_token` and `service_monitor` work as `control`'s, with the Secret `rpa-queue-metrics`. Its
admin listener always serves HTTPS, so a ServiceMonitor with a private CA needs `service_monitor.ca_config_map`. Without `public_hosts`, n8n reaches RPA Queue at its Service in the cluster,
`https://<release_name>-queue.<namespace>.svc.cluster.local`, and the certificate must name that host. Its service
listener admits the pods of `n8n_pod_selector`. List other n8n pods in `service_from`, for example the main instance
when `n8n_pod_selector` names the workers only:

```hcl
    service_from = [{ pod_selector = { "app.kubernetes.io/component" = "main" } }]
```

RPA Queue can follow the machines of the Windows pools its queues feed. It then hands out an item of a pool only while
one of its machines can take it. `queue.control` turns this on, and it is `null` by default: off. The client key is
named by an existing Secret, never given:

```hcl
    control = {
      url = "https://rpa.example.com"
      key = { secret_name = "rpa-queue-control-key" }
      ca  = { config_map_name = "rpa-control-ca" } # only with a private CA
      to  = [{ cidr = "10.0.30.0/24" }]           # where RPA Control is reached
    }
```

`url` is RPA Control's address, the first of its public hosts, with no path. Leave `to` empty when `control` is set in
the same release with `tls_mode = "pod"`. RPA Queue then reaches RPA Control's pods, and `url` must lead to RPA
Control's Service inside the cluster, for example with a CoreDNS rewrite
([TLS in the pod](../../../../docs/install/rpa-control-kubernetes.md#tls-in-the-pod)).

The variable's description lists every field. What to create first, the queue key and how n8n connects:
[RPA Queue on Kubernetes](../../../../docs/install/rpa-queue-kubernetes.md).

## Inputs

| Name | Type | Default | Description |
|---|---|---|---|
| `namespace` | `string` | required | Namespace to install into. It must exist and hold the token Secret. |
| `release_name` | `string` | `"rpa-browser"` | Helm release name. The Service is named after it. |
| `chart_path` | `string` | `null` | Local chart path. `null` means the in-repo `deploy/helm/rpa-browser`, resolved from `path.module`. Ignored when `chart_repository` is set. A digest of the chart's files goes into the values (`global.rpaChartDigest`), so editing the chart shows up in plan and deploys. |
| `chart_repository` | `string` | `null` | Repository to install `rpa-browser` from instead, for example `oci://<registry>/charts`. |
| `chart_version` | `string` | `null` | Exact chart version. Required with `chart_repository`. |
| `image` | `object({repository, tag, digest})` | required | `repository` plus `tag` and/or `digest` (`sha256:...`). |
| `token_secret_name` | `string` | required | An existing Secret in `namespace` that holds the gate token. |
| `token_secret_key` | `string` | `"token"` | The key in that Secret. |
| `sessions_per_replica` | `number` | `4` | Sessions per pod, 1 to 64. |
| `drain_seconds` | `number` | `600` | Drain time on scale-in, 1 to 86400 seconds; at least the longest run. The grace period is this plus 30 (see [Drain and evictions](#drain-and-evictions)). |
| `require_policy` | `bool` | `false` | Refuse a browser session that sends no instance policy hash (`BROWSER_GATE_REQUIRE_POLICY`), so an n8n worker started without its policy reaches no browser. See [Services that require a policy](../../../../docs/reference/instance-policy.md#services-that-require-a-policy). |
| `autoscaling` | `object` | `{}` | `mode` (`keda`, `hpa-cpu`, `none`, or `""` to let the chart pick), `min` (1), `max` (10), `target` (0.7), `cpu_target_percent` (70), `prometheus_server`, `authentication_ref` (`{name, kind}`, kind defaults to `TriggerAuthentication`), `prometheus_extra_metadata` (for example `awsRegion`). `min`, `max` and `cpu_target_percent` are whole numbers, and `min` must not exceed `max`. With `mode = "none"`, `min` is the fixed pod count. |
| `network_policy_enabled` | `bool` | `true` | Render the NetworkPolicy. |
| `n8n_pod_selector` | `map(string)` | `{}` | matchLabels of the n8n pods that open sessions. Required while the NetworkPolicy is on. |
| `n8n_namespace_selector` | `map(string)` | `{}` | matchLabels of n8n's namespace when it is not `namespace`. |
| `metrics_from` | `list(object({pod_selector, namespace_selector}))` | `[]` | Who may scrape port 9464. Required when KEDA scales the service behind the NetworkPolicy (the module and the chart refuse an empty list then); set it for a PodMonitor too. |
| `metrics_token_secret_name` | `string` | `""` | An existing Secret that holds the metrics token: `rpa_mt_` and at least 43 base64url characters. The pods read it as a file and the PodMonitor sends it on every scrape. Your monitoring stack reads this Secret, so it holds nothing else, and it is never `token_secret_name`. Empty: the gate opens no metrics port. Required for KEDA and `pod_monitor_enabled`. |
| `metrics_token_secret_key` | `string` | `"metrics-token"` | Key in the metrics token Secret. |
| `pod_monitor_enabled` | `bool` | `false` | Create a PodMonitor that writes the labels the KEDA query selects. |
| `pod_monitor_labels` | `map(string)` | `{}` | Labels your Prometheus selects PodMonitors by. |
| `tls_secret_name` | `string` | `""` | An existing TLS Secret in `namespace` (keys `tls.crt` and `tls.key`) with the gate's certificate and key. With it the endpoint is `wss://` and the metrics port serves HTTPS. Never `token_secret_name` or `metrics_token_secret_name`. Empty: plain `ws://`. See [The certificate](#the-certificate). |
| `pod_monitor_ca_config_map` | `object({name, key})` | `null` | With `tls_secret_name`: a ConfigMap in `namespace` with the PEM certificate of the CA that issued the gate's certificate, for the PodMonitor's HTTPS scrape. `key` defaults to `ca.crt`. `null`: Prometheus uses its own roots. |
| `allowed_egress_cidrs` | `list(string)` | `[]` | CIDRs the browser may reach on 80/443. If it is empty, the browser reaches no site. |
| `egress_except_cidrs` | `list(string)` | `[]` | Ranges cut out of every allowed CIDR that contains them. |
| `egress_fqdns` | `list(string)` | `[]` | Domain names the browser may reach (Cilium only). Lower case, one leading `*.` at most; never `*`, `*.*` or `*.<tld>`. |
| `dns_ip_blocks` | `list(string)` | `[]` | More DNS servers by CIDR, allowed on port 53 next to kube-dns. With NodeLocal DNSCache, list `169.254.20.10/32`; it is the only address inside a metadata range the chart accepts, and only here. |
| `resources` | `any` | `null` | Container resources. `null` keeps the chart's defaults (2 CPU / 4Gi). |
| `extra_values` | `list(string)` | `[]` | More chart values as YAML maps, merged after the module's own (for example `nodeSelector`, `tolerations` or `podDisruptionBudget`). They may not set `fullnameOverride`, `nameOverride`, `token`, `tls`, `n8n`, `networkPolicy`, `egress`, `control` or `queue`. Those are module inputs, and the endpoint output depends on the names. |
| `control` | `object` | `null` | RPA Control in the same release; see [RPA Control](#rpa-control). |
| `queue` | `object` | `null` | RPA Queue in the same release; see [RPA Queue](#rpa-queue). `queue.control` (`url`, `key`, `ca`, `to`) makes it follow the machines of a Windows pool. `null` by default: off. |
| `timeout_seconds` | `number` | `600` | How long Helm waits for the rollout. |
| `node_package_name` | `string` | `"n8n-nodes-rpa"` | The RPA node package, for `n8n_settings` and `configure_command`. |
| `n8n_url` | `string` | `null` | n8n's base URL for `configure_command`. If it is `null`, the command has a placeholder. |

## Outputs

| Name | Description |
|---|---|
| `browser_endpoint` | `wss://<release_name>.<namespace>.svc.cluster.local:3000/` with `tls_secret_name`, `ws://` and the same address without. |
| `n8n_settings` | An object with four fields; see the list below this table. |
| `configure_command` | The setup command, `npx '<node_package_name>@<version>' setup` with `--url` and `--browser-url`: put the version of the RPA node in your n8n in place of `<version>`. It reads `N8N_API_KEY` and `RPA_BROWSER_TOKEN` from the environment, so export them first; it never carries them, not even as placeholders. |
| `autoscaling_mode` | The scaling mode the chart uses: `keda`, `hpa-cpu` or `none`. |
| `control_address` | With `control`: the one address, `https://<first public host>`, for the machines and the RPA Control credential. `null` without it. |
| `queue_address` | With `queue`: the address n8n reaches RPA Queue at, `https://<first public host>` or its Service in the cluster, for the RPA Queue credential. `null` without it. |
| `queue_service` | With `queue`: the name of RPA Queue's Service and Deployment, `<release_name>-queue`. `null` without it. |

The `n8n_settings` fields:
- `executions_mode`: `"queue"`.
- `rpa_browser_credential`: `{ mode = "playwright", endpoint, token_secret = "<namespace>/<secret>" }`. `playwright` is the stored value of Browser Server mode.
- `node_package`: the package name.
- `notes`: a list of the remaining steps and warnings.

## Security notes

- **List the cluster's own ranges in `egress_except_cidrs`.** NetworkPolicy is enforced on pod IPs after Service translation. So `0.0.0.0/0` on 80/443 opens every in-cluster pod that listens on 80 or 443 (an ingress controller, a metrics UI, a webhook), but not n8n (5678), Redis (6379) or Postgres (5432) on their own ports. Cut out the VPC or node range, the pod range and the service range so a page can only reach the internet. If n8n or its database sits outside the cluster in a private range, list that range too.
- **The NetworkPolicy needs a CNI that enforces it.** Without one, the policy is accepted and silently ignored. Then any pod can open browser sessions (it still needs the token), and the browser can reach anything the node can. On EKS, enable the VPC CNI's network policy agent. Check enforcement once after the first apply: from a pod that is not an n8n worker, a connection to port 3000 must time out.
- **Metadata ranges are always excluded.** The chart cuts `169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `100.100.100.200/32`, `168.63.129.16/32` and `fd20:ce::254/128` out of every allowed CIDR that contains them, and refuses an allowed CIDR inside one. With `egress_fqdns`, the CiliumNetworkPolicy also denies those ranges and `egress_except_cidrs` on every port.
- **DNS goes only to cluster DNS.** Egress on port 53 reaches the kube-dns pods, plus `dns_ip_blocks` when your cluster runs NodeLocal DNSCache (`169.254.20.10/32`).
- **Ingress is only from n8n.** Port 3000 admits only pods matching `n8n_pod_selector` (and `n8n_namespace_selector`). The metrics port 9464 is never on the Service, and the NetworkPolicy admits only `metrics_from` to it. The gate opens it only with a metrics token, and every scrape must send that token.
- **Domain allowlists** (`egress_fqdns`) need Cilium. On other CNIs, use CIDRs or route egress through a transparent filtering gateway; the gate passes no proxy settings to the browser.
- **The token stays out of Terraform.** See [The token](#the-token).
- **Without `tls_secret_name`, the token crosses the cluster network in clear.** Anyone who can watch that network can read it. With it, every port of the pod that leaves the loopback serves TLS. See [The certificate](#the-certificate).

## Drain and evictions

**Destroying the module or renaming the release.** Both remove the NetworkPolicy at once, but the old pods keep draining for up to `drain_seconds` with open sessions. During that time nothing restricts their egress. To avoid it, do one of these first:
- scale to 0, or wait until no sessions are open (`rpa_browser_sessions_active` is 0)
- keep a default-deny NetworkPolicy in the namespace, so pods without their own policy reach nothing

A pod that is scaled in or evicted drains for up to `drain_seconds`, and its grace period is `drain_seconds + 30` (630 s by default). Whatever removes pods must allow that long. cluster-autoscaler's default `--max-graceful-termination-sec` is 600, so raise it, or keep it from evicting browser pods. The chart's PodDisruptionBudget defaults to `maxUnavailable: 1`, so node drains move one pod at a time. A pod that writes more to `/tmp` than the chart's `tmpVolume.sizeLimit` is evicted at once, with no drain. See the [chart README](../../../helm/rpa-browser/README.md).

## Tests

`make -C deploy check` runs `terraform fmt`, `init -backend=false`, `validate` and `terraform test` here, then `tests/chart.sh`.
- `terraform test` runs plan-only against a mocked Helm provider. It decodes the values YAML passed to `helm_release` and asserts:
  - the chart value names, checked against the chart's `values.schema.json` two levels deep, and three under `autoscaling.prometheus`. Deeper keys, such as `egress.dns.ipBlocks`, are covered by `tests/chart.sh`.
  - the chart digest: present for a local chart, absent for a repository chart, and covering file names and contents
  - the endpoint and n8n settings outputs
  - that no output or variable carries a token
  - the input validations
- `tests/chart.sh` renders the module's values for `tests/values/*.tfvars` through the real chart with `helm template` and `kubeconform`. `helm template` applies the whole `values.schema.json`, so it catches a wrong key at any depth.
