# Inputs of the k8s-browser module. Each maps to a value of the rpa-browser chart (deploy/helm/rpa-browser/values.yaml).
# The module never takes the gate token: token_secret_name names an existing Secret, so the token stays out of state.

variable "namespace" {
  description = "Namespace to install the browser service into. It must exist and hold the token Secret."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$", var.namespace))
    error_message = "namespace must be a Kubernetes namespace name (DNS label)."
  }
}

variable "release_name" {
  description = "Helm release name. Every object, including the Service, is named after it, so the endpoint is wss://<release_name>.<namespace>.svc.cluster.local:3000/ with tls_secret_name, ws://<release_name>.<namespace>.svc.cluster.local:3000/ without."
  type        = string
  default     = "rpa-browser"

  validation {
    condition     = can(regex("^[a-z]([-a-z0-9]{0,51}[a-z0-9])?$", var.release_name))
    error_message = "release_name must be a DNS label of at most 53 characters starting with a letter (Helm and Service naming rules)."
  }
}

variable "chart_path" {
  description = "Local path of the rpa-browser chart. Null: the chart in this repository (deploy/helm/rpa-browser). Ignored when chart_repository is set."
  type        = string
  default     = null
}

variable "chart_repository" {
  description = "Chart repository to install rpa-browser from instead of a local path, for example oci://<registry>/charts. Needs chart_version."
  type        = string
  default     = null
}

variable "chart_version" {
  description = "Exact chart version to install from chart_repository."
  type        = string
  default     = null

  validation {
    condition     = var.chart_repository == null || var.chart_version != null
    error_message = "chart_version is required with chart_repository (pin the chart)."
  }
}

variable "image" {
  description = "The rpa-browser image: repository plus a tag and/or a digest (sha256:...). With both, the image is repository:tag@digest."
  type = object({
    repository = string
    tag        = optional(string, "")
    digest     = optional(string, "")
  })

  validation {
    condition     = length(var.image.repository) > 0
    error_message = "image.repository is required, for example ghcr.io/jb-n8n/rpa-browser."
  }
  validation {
    condition     = length(var.image.tag) > 0 || length(var.image.digest) > 0
    error_message = "image needs a tag or a digest."
  }
  validation {
    condition     = var.image.digest == "" || can(regex("^sha256:[a-f0-9]{64}$", var.image.digest))
    error_message = "image.digest must look like sha256:<64 hex characters>."
  }
}

variable "token_secret_name" {
  description = "Name of an existing Secret in namespace that holds the gate token (32 characters or more). The module never creates or reads it."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$", var.token_secret_name))
    error_message = "token_secret_name must be the name of an existing Secret (DNS subdomain)."
  }
}

variable "token_secret_key" {
  description = "Key in the token Secret that holds the token."
  type        = string
  default     = "token"

  validation {
    condition     = can(regex("^[-._a-zA-Z0-9]+$", var.token_secret_key))
    error_message = "token_secret_key must be a Secret key name."
  }
}

variable "sessions_per_replica" {
  description = "Browser sessions per pod (1-64). The gate refuses the next one with 503 busy and the engine waits for a free session."
  type        = number
  default     = 4

  validation {
    condition     = var.sessions_per_replica >= 1 && var.sessions_per_replica <= 64 && floor(var.sessions_per_replica) == var.sessions_per_replica
    error_message = "sessions_per_replica must be a whole number from 1 to 64."
  }
}

variable "drain_seconds" {
  description = "Drain time on scale-in in seconds (1-86400), at least the longest run. terminationGracePeriodSeconds is this plus 30; whatever evicts or scales in the pod (for example cluster-autoscaler's --max-graceful-termination-sec) must allow that long."
  type        = number
  default     = 600

  validation {
    condition     = var.drain_seconds >= 1 && var.drain_seconds <= 86400 && floor(var.drain_seconds) == var.drain_seconds
    error_message = "drain_seconds must be a whole number from 1 to 86400 (the gate refuses 0)."
  }
}

variable "require_policy" {
  description = "Refuse a browser session that sends no instance policy hash (BROWSER_GATE_REQUIRE_POLICY): an n8n worker started without its policy reaches no browser. The hash is not a secret and authenticates nobody; the token does."
  type        = bool
  default     = false
  nullable    = false
}

variable "autoscaling" {
  description = <<-EOT
    How the browser service scales.
    mode: keda (sessions in use plus runs waiting, over capacity, from Prometheus), hpa-cpu, none, or "" (keda when
    prometheus_server is set, else hpa-cpu).
    min / max: pod range; with mode none, min is the fixed pod count.
    target: the demand KEDA holds (0-1), sessions in use plus runs waiting over capacity. cpu_target_percent: the hpa-cpu
    target.
    prometheus_server: the Prometheus KEDA queries. authentication_ref: a KEDA TriggerAuthentication or
    ClusterTriggerAuthentication ({name, kind}), for example for Amazon Managed Prometheus.
    prometheus_extra_metadata: more KEDA Prometheus scaler metadata, for example awsRegion.
  EOT
  type = object({
    mode               = optional(string, "")
    min                = optional(number, 1)
    max                = optional(number, 10)
    target             = optional(number, 0.7)
    cpu_target_percent = optional(number, 70)
    prometheus_server  = optional(string, "")
    authentication_ref = optional(object({
      name = string
      kind = optional(string, "TriggerAuthentication")
    }))
    prometheus_extra_metadata = optional(map(string), {})
  })
  default = {}

  validation {
    condition     = contains(["", "keda", "hpa-cpu", "none"], var.autoscaling.mode)
    error_message = "autoscaling.mode must be keda, hpa-cpu, none or empty."
  }
  validation {
    condition     = var.autoscaling.mode != "keda" || var.autoscaling.prometheus_server != ""
    error_message = "autoscaling.mode keda needs autoscaling.prometheus_server."
  }
  validation {
    condition = (
      floor(var.autoscaling.min) == var.autoscaling.min && floor(var.autoscaling.max) == var.autoscaling.max &&
      floor(var.autoscaling.cpu_target_percent) == var.autoscaling.cpu_target_percent
    )
    error_message = "autoscaling.min, autoscaling.max and autoscaling.cpu_target_percent must be whole numbers."
  }
  validation {
    condition     = var.autoscaling.min >= 1 && var.autoscaling.max >= var.autoscaling.min
    error_message = "autoscaling needs 1 <= min <= max."
  }
  validation {
    condition     = var.autoscaling.target > 0 && var.autoscaling.target <= 1
    error_message = "autoscaling.target is a utilisation between 0 (exclusive) and 1."
  }
  validation {
    condition     = var.autoscaling.cpu_target_percent >= 1 && var.autoscaling.cpu_target_percent <= 100
    error_message = "autoscaling.cpu_target_percent must be from 1 to 100."
  }
  validation {
    condition = (
      var.autoscaling.authentication_ref == null ? true :
      contains(["TriggerAuthentication", "ClusterTriggerAuthentication"], var.autoscaling.authentication_ref.kind)
    )
    error_message = "autoscaling.authentication_ref.kind must be TriggerAuthentication or ClusterTriggerAuthentication."
  }
}

variable "network_policy_enabled" {
  description = "Render the NetworkPolicy: ingress on 3000 only from the n8n pods, egress only to DNS and allowed_egress_cidrs. Needs a CNI that enforces NetworkPolicy."
  type        = bool
  default     = true
}

variable "n8n_pod_selector" {
  description = "matchLabels of the n8n pods that open browser sessions (the workers in queue mode). Required while network_policy_enabled."
  type        = map(string)
  default     = {}

  validation {
    condition     = !var.network_policy_enabled || length(var.n8n_pod_selector) > 0
    error_message = "n8n_pod_selector is required while network_policy_enabled (an empty selector would mean every pod)."
  }
}

variable "n8n_namespace_selector" {
  description = "matchLabels of n8n's namespace when it is not namespace, for example { \"kubernetes.io/metadata.name\" = \"n8n\" }. Empty: this namespace only."
  type        = map(string)
  default     = {}
}

variable "metrics_from" {
  description = "Pods that may scrape the metrics port 9464 (your Prometheus), as pod and/or namespace matchLabels. Empty: nothing may, so set it with KEDA or a PodMonitor."
  type = list(object({
    pod_selector       = optional(map(string))
    namespace_selector = optional(map(string))
  }))
  default = []

  validation {
    condition     = alltrue([for p in var.metrics_from : p.pod_selector != null || p.namespace_selector != null])
    error_message = "Each metrics_from entry needs a pod_selector or a namespace_selector."
  }
  validation {
    condition = alltrue([
      for p in var.metrics_from : (p.pod_selector == null || length(coalesce(p.pod_selector, {})) > 0) && (p.namespace_selector == null || length(coalesce(p.namespace_selector, {})) > 0)
    ])
    error_message = "A metrics_from selector must name labels: an empty one would admit every pod or namespace. The chart refuses it too."
  }
  validation {
    condition = (
      !var.network_policy_enabled || length(var.metrics_from) > 0 ||
      !(var.autoscaling.mode == "keda" || (var.autoscaling.mode == "" && var.autoscaling.prometheus_server != ""))
    )
    error_message = "KEDA scaling behind the NetworkPolicy needs metrics_from (your Prometheus pods): otherwise Prometheus can't scrape port 9464 and KEDA sees no sessions. The chart refuses it too."
  }
}

variable "metrics_token_secret_name" {
  description = "Name of an existing Secret in namespace that holds the metrics token (rpa_mt_ and at least 43 base64url characters), mounted into the pods as a file and named by the PodMonitor. Your monitoring stack reads this Secret, so it should hold nothing else, and it is never token_secret_name. Empty: the gate opens no metrics port. Required with pod_monitor_enabled or KEDA scaling."
  type        = string
  default     = ""

  validation {
    condition     = var.metrics_token_secret_name == "" || can(regex("^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$", var.metrics_token_secret_name))
    error_message = "metrics_token_secret_name must be the name of an existing Secret (DNS subdomain)."
  }
  validation {
    condition     = var.metrics_token_secret_name != var.token_secret_name
    error_message = "metrics_token_secret_name names the gate token's Secret: the monitoring stack reads the metrics token's Secret, so the metrics token goes in a Secret of its own. The chart refuses it too."
  }
  validation {
    condition = (
      var.metrics_token_secret_name != "" ||
      !(var.pod_monitor_enabled || var.autoscaling.mode == "keda" || (var.autoscaling.mode == "" && var.autoscaling.prometheus_server != ""))
    )
    error_message = "pod_monitor_enabled and KEDA scaling need metrics_token_secret_name: without a metrics token the gate opens no metrics port. The chart refuses it too."
  }
}

variable "metrics_token_secret_key" {
  description = "Key in the metrics token Secret that holds the metrics token."
  type        = string
  default     = "metrics-token"

  validation {
    condition     = can(regex("^[-._a-zA-Z0-9]+$", var.metrics_token_secret_key))
    error_message = "metrics_token_secret_key must be a Secret key name."
  }
}

variable "pod_monitor_enabled" {
  description = "Create a Prometheus Operator PodMonitor for port 9464 that writes the labels the KEDA query selects."
  type        = bool
  default     = false
}

variable "pod_monitor_labels" {
  description = "Labels your Prometheus selects PodMonitors by, for example { release = \"kube-prometheus-stack\" }."
  type        = map(string)
  default     = {}
}

variable "pod_monitor_ca_config_map" {
  description = "With tls_secret_name the PodMonitor scrapes over HTTPS and checks the certificate for the Service's name. A ConfigMap in namespace holding the PEM certificate of the CA that issued it, when that is not a public one. Null: Prometheus uses its own roots."
  type = object({
    name = string
    key  = optional(string, "ca.crt")
  })
  default = null

  validation {
    condition     = var.pod_monitor_ca_config_map == null || can(regex("^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$", var.pod_monitor_ca_config_map.name))
    error_message = "pod_monitor_ca_config_map.name must be the name of an existing ConfigMap (DNS subdomain)."
  }
}

variable "tls_secret_name" {
  description = "Name of an existing Secret of type kubernetes.io/tls in namespace (keys tls.crt and tls.key) with the gate's certificate chain and its key. With it the session port serves wss:// and the metrics port HTTPS, so the token crosses the cluster network encrypted. The certificate should name the Service, <release_name>.<namespace>.svc.cluster.local. Never token_secret_name or metrics_token_secret_name. Empty: plain ws://, and the token crosses the cluster network in clear."
  type        = string
  default     = ""

  validation {
    condition     = var.tls_secret_name == "" || can(regex("^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$", var.tls_secret_name))
    error_message = "tls_secret_name must be the name of an existing Secret (DNS subdomain)."
  }
  validation {
    condition     = var.tls_secret_name == "" || (var.tls_secret_name != var.token_secret_name && var.tls_secret_name != var.metrics_token_secret_name)
    error_message = "tls_secret_name names the gate token's or the metrics token's Secret: the certificate and its key go in a Secret of their own. The chart refuses it too."
  }
}

variable "allowed_egress_cidrs" {
  description = "CIDRs the browser may reach on 80 and 443 (the customer's portals, or 0.0.0.0/0). The metadata address is always cut out. Empty: no site."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.allowed_egress_cidrs : can(cidrhost(c, 0))])
    error_message = "allowed_egress_cidrs must be CIDRs, for example 203.0.113.0/24."
  }
}

variable "egress_except_cidrs" {
  description = "Ranges cut out of every allowed CIDR that contains them. List the VPC, pod and service ranges so a page can't reach n8n, Redis or the database through 0.0.0.0/0."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.egress_except_cidrs : can(cidrhost(c, 0))])
    error_message = "egress_except_cidrs must be CIDRs, for example 10.0.0.0/8."
  }
}

variable "egress_fqdns" {
  description = "Domain names the browser may reach on 80/443 (Cilium only: renders a CiliumNetworkPolicy). \"*.example.com\" patterns are allowed."
  type        = list(string)
  default     = []

  validation {
    # The chart's values.schema.json pattern: lower case, one leading "*." at most, never "*", "*.*" or "*.<tld>".
    condition     = alltrue([for d in var.egress_fqdns : can(regex("^(\\*\\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", d))])
    error_message = "egress_fqdns entries are lower-case domain names, optionally with one leading \"*.\" (never \"*\", \"*.*\" or \"*.<tld>\")."
  }
}

variable "dns_ip_blocks" {
  description = "More DNS servers by CIDR, allowed on port 53 next to kube-dns. With NodeLocal DNSCache, list 169.254.20.10/32 (the only address inside a metadata range the chart accepts, and only here)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.dns_ip_blocks : can(cidrhost(c, 0))])
    error_message = "dns_ip_blocks must be CIDRs, for example 169.254.20.10/32."
  }
}

variable "resources" {
  description = "Container resources for the browser pods. Null: the chart's defaults (requests 2 CPU / 4Gi, memory limit 4Gi). hpa-cpu needs requests.cpu."
  type        = any
  default     = null
}

variable "extra_values" {
  description = "More chart values as YAML maps, merged after the module's own (for example nodeSelector, tolerations or podDisruptionBudget). They may not set fullnameOverride, nameOverride, token, tls, n8n, networkPolicy, egress, control or queue: those are module inputs, and the endpoint output depends on the names."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for v in var.extra_values : can(keys(yamldecode(v)))])
    error_message = "Each extra_values entry must be a YAML map of chart values."
  }
  validation {
    condition = alltrue([
      for v in var.extra_values : length(setintersection(
        toset(try(keys(yamldecode(v)), [])),
        toset(["fullnameOverride", "nameOverride", "token", "tls", "n8n", "networkPolicy", "egress", "control", "queue"]),
      )) == 0
    ])
    error_message = "extra_values may not set fullnameOverride, nameOverride, token, tls, n8n, networkPolicy, egress, control or queue: use the module's inputs (the endpoint output and the NetworkPolicy follow them)."
  }
}

variable "timeout_seconds" {
  description = "How long Helm waits for the rollout."
  type        = number
  default     = 600
}

variable "node_package_name" {
  description = "The RPA community node package n8n installs, for n8n_settings and configure_command."
  type        = string
  default     = "n8n-nodes-rpa"
}

variable "n8n_url" {
  description = "n8n's base URL for configure_command. Null: a placeholder."
  type        = string
  default     = null

  validation {
    condition     = var.n8n_url == null || can(regex("^https?://[^\\s'\"]+$", var.n8n_url))
    error_message = "n8n_url must be an http(s) URL without spaces or quotes."
  }
}

variable "control" {
  description = <<-EOT
    RPA Control, the control service that connects the Windows machines, installed by the same release (the chart's control section; docs/install/rpa-control-kubernetes.md). Null: not installed. Every secret is named by an existing Secret
    (or ConfigMap) and key, never given: the chart mounts it as a file.
    replicas: 1 (the default), or 2 of which one leads and the other takes over when it stops or is lost (needs
    network_policy_enabled: the admin hop between them runs behind it). More than 2 is refused: one replica serves at a
    time, so a third adds no capacity.
    image: the rpa-control image: repository defaults to ghcr.io/jb-n8n/rpa-control; without a tag or digest the tag is
    image.tag, the browser's (one release, one version), so a change of image.tag also upgrades RPA Control and runs
    its migration. Set tag or digest to pin RPA Control on its own.
    public_hosts: the host names the machines dial; the first is the one address, https://<first>.
    tls_mode: pod (RPA Control serves TLS with the kubernetes.io/tls Secret tls_secret_name) or proxy (TLS ends at an
    ingress or load balancer in front; ingress renders an Ingress). trusted_proxies: with proxy, the proxy's own
    addresses and nothing else, never the cluster's pod or node range (n8n's pods could then choose the address they
    are counted under); empty (the default) trusts none, and the limits count the proxy's addresses.
    database_url: the Secret holding the runtime role's postgres:// URL. migrate_url: the owner role's, for the migration
    Job (required while migrate is true). database_ca: a ConfigMap with the database server's CA certificate.
    admin_key: the Secret holding the break-glass admin key, and when it expires (RFC 3339). Null: the admin key is off.
    service_from: who may reach the service listener besides n8n's pods (tls_mode pod: the machines' or the load
    balancer's ranges; proxy: only the proxy). Empty with tls_mode pod and service_type LoadBalancer: the
    load_balancer_source_ranges (the Service keeps each machine's address), unless the load balancer proxies TCP. admin_from: named namespaces and pods (no cidr) that may reach the admin
    listener. database_to: where the database is. Each is { pod_selector, namespace_selector } or { cidr }.
    metrics_token: the Secret holding the token /metrics asks for (key metrics-token by default, as
    deploy/scripts/rpa-secrets.sh makes it in rpa-control-metrics). The monitoring stack reads it, so it holds nothing
    else. Null: /metrics refuses every request.
    service_monitor: a Prometheus Operator ServiceMonitor on /metrics (needs admin_from and metrics_token; it sends the
    token from the same Secret). With tls_mode pod it scrapes over HTTPS and checks the first public host.
    ca_config_map: a ConfigMap whose key holds the CA that issued tls_secret_name's certificate, for a private CA (only
    the public part: never the TLS Secret, which holds the private key). Null: Prometheus trusts its own roots.
    audit: delivery of the audit events to your SIEM. url: the collector's https:// address (no query, user name or
    fragment). hmac_key: the Secret holding the HMAC key that signs every delivery. authorization: the Secret holding
    the Authorization header value of a collector that wants a token (Bearer <token>; it may be another key of
    hmac_key's Secret). ca: a ConfigMap with the CA certificate of a collector whose certificate a private CA issued.
    to: where the collector is (egress on the address's port; required while network_policy_enabled). Null (the
    default): events stay in RPA Control's database.
    console: the admin console with single sign-on (docs/install/rpa-control-console.md), the chart's control.console
    values as they are, checked by the chart: issuer, client_id, client_secret (the Secret holding the client secret),
    url, roles_claim and role_map (empty: RPA Control's defaults), ca (a ConfigMap with a private provider CA) and
    identity_provider_to (where the provider is, egress on 443). It needs network_policy_enabled and admin_from (your
    ingress controller's pods). Null (the default): the console is off.
  EOT
  type = object({
    replicas = optional(number, 1)
    image = optional(object({
      repository = optional(string, "ghcr.io/jb-n8n/rpa-control")
      tag        = optional(string, "")
      digest     = optional(string, "")
    }), {})
    public_hosts    = list(string)
    tls_mode        = optional(string, "pod")
    tls_secret_name = optional(string, "")
    trusted_proxies = optional(list(string), [])
    database_url = object({
      secret_name = string
      key         = optional(string, "url")
    })
    database_ca = optional(object({
      config_map_name = string
      key             = optional(string, "ca.crt")
    }))
    database_pool_max  = optional(number, 10)
    allow_newer_schema = optional(bool, false)
    migrate            = optional(bool, true)
    migrate_url = optional(object({
      secret_name = string
      key         = optional(string, "url")
    }))
    admin_key = optional(object({
      secret_name = string
      key         = optional(string, "admin-key")
      expires     = optional(string, "")
    }))
    metrics_token = optional(object({
      secret_name = string
      key         = optional(string, "metrics-token")
    }))
    approve_new_machines        = optional(bool, false)
    require_policy              = optional(bool, false)
    service_type                = optional(string, "ClusterIP")
    service_annotations         = optional(map(string), {})
    load_balancer_source_ranges = optional(list(string), [])
    ingress = optional(object({
      class_name      = optional(string, "")
      annotations     = optional(map(string), {})
      tls_secret_name = optional(string, "")
    }))
    service_from = optional(list(object({
      pod_selector       = optional(map(string))
      namespace_selector = optional(map(string))
      cidr               = optional(string)
    })), [])
    admin_from = optional(list(object({
      pod_selector       = optional(map(string))
      namespace_selector = optional(map(string))
      cidr               = optional(string)
    })), [])
    database_to = optional(list(object({
      pod_selector       = optional(map(string))
      namespace_selector = optional(map(string))
      cidr               = optional(string)
    })), [])
    database_port = optional(number, 5432)
    service_monitor = optional(object({
      enabled  = optional(bool, false)
      interval = optional(string, "30s")
      labels   = optional(map(string), {})
      ca_config_map = optional(object({
        name = string
        key  = optional(string, "ca.crt")
      }))
    }), {})
    audit = optional(object({
      url = string
      hmac_key = object({
        secret_name = string
        key         = optional(string, "hmac-key")
      })
      authorization = optional(object({
        secret_name = string
        key         = optional(string, "authorization")
      }))
      ca = optional(object({
        config_map_name = string
        key             = optional(string, "ca.crt")
      }))
      to = optional(list(object({
        pod_selector       = optional(map(string))
        namespace_selector = optional(map(string))
        cidr               = optional(string)
      })), [])
    }))
    console = optional(object({
      issuer    = string
      client_id = string
      client_secret = object({
        secret_name = string
        key         = optional(string, "client-secret")
      })
      url         = string
      roles_claim = optional(string, "")
      role_map    = optional(string, "")
      ca = optional(object({
        config_map_name = string
        key             = optional(string, "ca.crt")
      }))
      identity_provider_to = optional(list(object({
        pod_selector       = optional(map(string))
        namespace_selector = optional(map(string))
        cidr               = optional(string)
      })), [])
    }))
    resources = optional(any)
  })
  default = null

  # Terraform 1.11 evaluates both sides of || and &&, so each rule starts with a null check in a conditional.
  validation {
    condition = var.control == null ? true : (
      contains([1, 2], var.control.replicas) && (var.control.replicas == 1 || var.network_policy_enabled)
    )
    error_message = "control.replicas must be 1 or 2 (one replica leads at a time, so a third adds no capacity), and 2 needs network_policy_enabled: the replica that does not lead passes admin requests on to the leader's admin listener, which is on the pod's address only behind the NetworkPolicy."
  }
  validation {
    condition = var.control == null ? true : (
      length(var.control.image.repository) > 0 && (length(var.control.image.tag) > 0 || length(var.control.image.digest) > 0 || length(var.image.tag) > 0) &&
      (var.control.image.digest == "" || can(regex("^sha256:[a-f0-9]{64}$", var.control.image.digest)))
    )
    error_message = "control.image needs a repository, and a tag or a digest (sha256:<64 hex characters>) unless image has a tag, which it then takes."
  }
  validation {
    condition = var.control == null ? true : (
      length(var.control.public_hosts) > 0 && length(var.control.public_hosts) <= 32 &&
      alltrue([for h in var.control.public_hosts : can(regex("^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$", h))])
    )
    error_message = "control.public_hosts needs 1 to 32 lowercase host names, each with an optional :port, no scheme or path (rpa.example.com)."
  }
  validation {
    condition = var.control == null ? true : (
      var.control.tls_mode == "pod" ? (var.control.tls_secret_name != "" && length(var.control.trusted_proxies) == 0 && var.control.ingress == null) :
      var.control.tls_mode == "proxy" ? var.control.service_type == "ClusterIP" : false
    )
    error_message = "control.tls_mode pod needs tls_secret_name, and takes no trusted_proxies or ingress; proxy needs service_type ClusterIP. No other mode."
  }
  validation {
    condition     = var.control == null ? true : contains(["ClusterIP", "LoadBalancer"], var.control.service_type)
    error_message = "control.service_type must be ClusterIP or LoadBalancer."
  }
  validation {
    condition = var.control == null ? true : (
      var.control.database_url.secret_name != "" && (!var.control.migrate || try(var.control.migrate_url.secret_name, "") != "") &&
      floor(var.control.database_pool_max) == var.control.database_pool_max && var.control.database_pool_max >= 1 && var.control.database_pool_max <= 100
    )
    error_message = "control needs database_url.secret_name, migrate_url.secret_name while migrate is true (the owner role, for the migration Job), and database_pool_max from 1 to 100."
  }
  validation {
    condition = var.control == null ? true : (
      var.control.admin_key == null ? true :
      can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$", var.control.admin_key.expires))
    )
    error_message = "control.admin_key needs expires, an RFC 3339 time when the admin key stops working (2027-01-31T00:00:00Z)."
  }
  validation {
    condition = var.control == null ? true : alltrue([
      for p in var.control.admin_from : p.cidr == null && (p.pod_selector != null || p.namespace_selector != null) &&
      (p.pod_selector == null ? true : length(p.pod_selector) > 0) && (p.namespace_selector == null ? true : length(p.namespace_selector) > 0)
    ])
    error_message = "control.admin_from admits named namespaces and pods only: no cidr, and no empty selector."
  }
  validation {
    condition = var.control == null ? true : alltrue([
      for p in concat(var.control.service_from, var.control.database_to, try(var.control.console.identity_provider_to, [])) :
      (p.cidr != null) != (p.pod_selector != null || p.namespace_selector != null) && (p.cidr == null ? true : can(cidrhost(p.cidr, 0)))
    ])
    error_message = "Each control.service_from, control.database_to and control.console.identity_provider_to entry is either { cidr } or { pod_selector and/or namespace_selector }."
  }
  validation {
    condition = var.control == null ? true : (
      !var.network_policy_enabled || (length(var.control.database_to) > 0 && (length(var.control.service_from) > 0 || (
        var.control.tls_mode == "pod" && var.control.service_type == "LoadBalancer" && length(var.control.load_balancer_source_ranges) > 0
      )))
    )
    error_message = "control needs service_from (who reaches the service listener; with tls_mode pod and service_type LoadBalancer, load_balancer_source_ranges serves for it) and database_to (where the database is) while network_policy_enabled."
  }
  validation {
    condition = var.control == null ? true : (
      !var.control.service_monitor.enabled || (var.network_policy_enabled && length(var.control.admin_from) > 0 && try(var.control.metrics_token.secret_name, "") != "")
    )
    error_message = "control.service_monitor needs network_policy_enabled, admin_from (your Prometheus pods) and metrics_token (the Secret with the token /metrics asks for): otherwise /metrics is on the loopback, blocked or refuses the scrape."
  }
  validation {
    condition = var.control == null ? true : (
      var.control.service_monitor.ca_config_map == null ? true : (
        can(regex("^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$", var.control.service_monitor.ca_config_map.name)) &&
        can(regex("^[-._a-zA-Z0-9]{1,253}$", var.control.service_monitor.ca_config_map.key))
      )
    )
    error_message = "control.service_monitor.ca_config_map needs the name of a ConfigMap in the namespace and the key that holds the CA certificate (ca.crt by default)."
  }
  validation {
    condition = var.control == null ? true : (
      var.control.audit == null ? true : (
        can(regex("^https://[A-Za-z0-9.-]+(:[1-9][0-9]{0,4})?(/[^\\s?#]*)?$", var.control.audit.url)) &&
        var.control.audit.hmac_key.secret_name != "" && try(var.control.audit.authorization.secret_name, "-") != "" &&
        alltrue([for p in var.control.audit.to : (p.cidr != null) != (p.pod_selector != null || p.namespace_selector != null) && (p.cidr == null ? true : can(cidrhost(p.cidr, 0)))]) &&
        (!var.network_policy_enabled || length(var.control.audit.to) > 0)
      )
    )
    error_message = "control.audit needs url, the collector's https:// address (no query, user name or #fragment), hmac_key.secret_name (the Secret with the key that signs every delivery), authorization.secret_name when authorization is given, and to (where the collector is: { cidr } or { pod_selector and/or namespace_selector }) while network_policy_enabled."
  }
}

variable "queue" {
  description = <<-EOT
    RPA Queue, the service that holds the work queues of browser and desktop bots, installed by the same release (the
    chart's queue section; docs/install/rpa-queue-kubernetes.md). Null: not installed. The inputs mean what control's of
    the same name mean, without those only the machines use. Every secret is named by an existing Secret (or ConfigMap)
    and key, never given: the chart mounts it as a file. RPA Queue needs a database, a certificate and an admin key of
    its own: with control set, the module refuses RPA Control's.
    replicas: 1 (the default), or 2 of which one leads (needs network_policy_enabled).
    image: the rpa-queue image: repository defaults to ghcr.io/jb-n8n/rpa-queue; without a tag or digest the tag is
    image.tag, the browser's.
    public_hosts: the host names n8n dials. Empty (the default): the Service in the cluster,
    <release_name>-queue.<namespace>.svc.cluster.local. The first is the queue_address output.
    tls_secret_name: the kubernetes.io/tls Secret whose certificate names the first public host. RPA Queue serves TLS
    itself, inside the cluster only.
    database_url, database_ca, migrate and migrate_url: as control's, for RPA Queue's own database.
    admin_key: the Secret holding the break-glass admin key, and when it expires (RFC 3339). Null: the admin key is off.
    The queue-key command, which makes a queue and its client key, needs none. metrics_token: as control's.
    service_from: other n8n pods that may reach the service listener besides n8n_pod_selector's (the main instance,
    which runs the RPA Queue Trigger, when n8n_pod_selector names the workers only), each { pod_selector } with an
    optional namespace_selector. admin_from: named namespaces and pods that may reach the admin listener. database_to:
    where the database is, { cidr } or { pod_selector and/or namespace_selector }.
    service_monitor, audit and console: as control's.
    control: follow the machines of the Windows pools the queues feed (the chart's queue.control). Null (the default):
    off. url: RPA Control's address, https://host[:port] with no path, the first of its public hosts. key: the
    Secret holding the read-only client key that control key create --read-only --pools <names> printed. ca: the
    ConfigMap with the private CA RPA Control's certificate chains to (null: the public CAs). to: where RPA Control's
    service listener is, { cidr } or { pod_selector and/or namespace_selector }, egress on the url's port. Empty:
    RPA Control's pods, when control is set with tls_mode pod.
  EOT
  type = object({
    replicas = optional(number, 1)
    image = optional(object({
      repository = optional(string, "ghcr.io/jb-n8n/rpa-queue")
      tag        = optional(string, "")
      digest     = optional(string, "")
    }), {})
    public_hosts    = optional(list(string), [])
    tls_secret_name = string
    database_url = object({
      secret_name = string
      key         = optional(string, "url")
    })
    database_ca = optional(object({
      config_map_name = string
      key             = optional(string, "ca.crt")
    }))
    database_pool_max  = optional(number, 10)
    allow_newer_schema = optional(bool, false)
    migrate            = optional(bool, true)
    migrate_url = optional(object({
      secret_name = string
      key         = optional(string, "url")
    }))
    admin_key = optional(object({
      secret_name = string
      key         = optional(string, "admin-key")
      expires     = optional(string, "")
    }))
    metrics_token = optional(object({
      secret_name = string
      key         = optional(string, "metrics-token")
    }))
    service_from = optional(list(object({
      pod_selector       = map(string)
      namespace_selector = optional(map(string))
    })), [])
    admin_from = optional(list(object({
      pod_selector       = optional(map(string))
      namespace_selector = optional(map(string))
    })), [])
    database_to = optional(list(object({
      pod_selector       = optional(map(string))
      namespace_selector = optional(map(string))
      cidr               = optional(string)
    })), [])
    database_port = optional(number, 5432)
    service_monitor = optional(object({
      enabled  = optional(bool, false)
      interval = optional(string, "30s")
      labels   = optional(map(string), {})
      ca_config_map = optional(object({
        name = string
        key  = optional(string, "ca.crt")
      }))
    }), {})
    audit = optional(object({
      url = string
      hmac_key = object({
        secret_name = string
        key         = optional(string, "hmac-key")
      })
      authorization = optional(object({
        secret_name = string
        key         = optional(string, "authorization")
      }))
      ca = optional(object({
        config_map_name = string
        key             = optional(string, "ca.crt")
      }))
      to = optional(list(object({
        pod_selector       = optional(map(string))
        namespace_selector = optional(map(string))
        cidr               = optional(string)
      })), [])
    }))
    console = optional(object({
      issuer    = string
      client_id = string
      client_secret = object({
        secret_name = string
        key         = optional(string, "client-secret")
      })
      url         = string
      roles_claim = optional(string, "")
      role_map    = optional(string, "")
      ca = optional(object({
        config_map_name = string
        key             = optional(string, "ca.crt")
      }))
      identity_provider_to = optional(list(object({
        pod_selector       = optional(map(string))
        namespace_selector = optional(map(string))
        cidr               = optional(string)
      })), [])
    }))
    control = optional(object({
      url = string
      key = object({
        secret_name = string
        key         = optional(string, "client-key")
      })
      ca = optional(object({
        config_map_name = string
        key             = optional(string, "ca.crt")
      }))
      to = optional(list(object({
        pod_selector       = optional(map(string))
        namespace_selector = optional(map(string))
        cidr               = optional(string)
      })), [])
    }))
    resources = optional(any)
  })
  default = null

  # Terraform 1.11 evaluates both sides of || and &&, so each rule starts with a null check in a conditional.
  validation {
    condition = var.queue == null ? true : (
      contains([1, 2], var.queue.replicas) && (var.queue.replicas == 1 || var.network_policy_enabled)
    )
    error_message = "queue.replicas must be 1 or 2 (one replica leads at a time, so a third adds no capacity), and 2 needs network_policy_enabled: the replica that does not lead passes admin requests on to the leader's admin listener, which is on the pod's address only behind the NetworkPolicy."
  }
  validation {
    condition = var.queue == null ? true : (
      length(var.queue.image.repository) > 0 && (length(var.queue.image.tag) > 0 || length(var.queue.image.digest) > 0 || length(var.image.tag) > 0) &&
      (var.queue.image.digest == "" || can(regex("^sha256:[a-f0-9]{64}$", var.queue.image.digest)))
    )
    error_message = "queue.image needs a repository, and a tag or a digest (sha256:<64 hex characters>) unless image has a tag, which it then takes."
  }
  validation {
    condition = var.queue == null ? true : (
      length(var.queue.public_hosts) <= 32 &&
      alltrue([for h in var.queue.public_hosts : can(regex("^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$", h))])
    )
    error_message = "queue.public_hosts takes up to 32 lowercase host names, each with an optional :port, no scheme or path (rpa-queue.example.com), or none for the Service's name in the cluster."
  }
  validation {
    condition     = var.queue == null ? true : var.queue.tls_secret_name != ""
    error_message = "queue.tls_secret_name is required: set it to a kubernetes.io/tls Secret whose certificate names the host n8n dials (by default <release_name>-queue.<namespace>.svc.cluster.local)."
  }
  validation {
    condition = var.queue == null ? true : (
      var.queue.database_url.secret_name != "" && (!var.queue.migrate || try(var.queue.migrate_url.secret_name, "") != "") &&
      floor(var.queue.database_pool_max) == var.queue.database_pool_max && var.queue.database_pool_max >= 1 && var.queue.database_pool_max <= 100
    )
    error_message = "queue needs database_url.secret_name, migrate_url.secret_name while migrate is true (the owner role, for the migration Job), and database_pool_max from 1 to 100."
  }
  validation {
    condition = var.queue == null ? true : (
      var.queue.admin_key == null ? true :
      can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$", var.queue.admin_key.expires))
    )
    error_message = "queue.admin_key needs expires, an RFC 3339 time when the admin key stops working (2027-01-31T00:00:00Z)."
  }
  # Each service needs its own: a database belongs to one of the two, and a key or certificate works at one only.
  validation {
    condition = var.queue == null || var.control == null ? true : length(setintersection(
      toset([for u in [var.queue.database_url, var.queue.migrate_url] : "${u.secret_name}/${u.key}" if u != null]),
      toset([for u in [var.control.database_url, var.control.migrate_url] : "${u.secret_name}/${u.key}" if u != null]),
    )) == 0
    error_message = "queue.database_url or queue.migrate_url names the Secret and key of control's database: RPA Queue and RPA Control each need a database of their own, so make a database and its two roles for RPA Queue and point queue.database_url and queue.migrate_url at their URLs."
  }
  validation {
    condition     = var.queue == null || var.control == null ? true : var.queue.tls_secret_name != var.control.tls_secret_name
    error_message = "queue.tls_secret_name is control's certificate: RPA Queue needs a certificate of its own, so make a kubernetes.io/tls Secret for the host n8n dials and set queue.tls_secret_name to it."
  }
  validation {
    condition = var.queue == null || var.control == null ? true : (
      var.queue.admin_key == null || var.control.admin_key == null ? true : var.queue.admin_key.secret_name != var.control.admin_key.secret_name
    )
    error_message = "queue.admin_key names control's admin key Secret: RPA Queue needs an admin key of its own, so make a new key in its own Secret and set queue.admin_key.secret_name to it."
  }
  validation {
    condition = var.queue == null ? true : alltrue([
      for p in var.queue.service_from : length(p.pod_selector) > 0 && (p.namespace_selector == null ? true : length(p.namespace_selector) > 0)
    ])
    error_message = "queue.service_from admits other n8n pods by their labels only: each entry needs a pod_selector, and no selector may be empty."
  }
  validation {
    condition = var.queue == null ? true : alltrue([
      for p in var.queue.admin_from : (p.pod_selector != null || p.namespace_selector != null) &&
      (p.pod_selector == null ? true : length(p.pod_selector) > 0) && (p.namespace_selector == null ? true : length(p.namespace_selector) > 0)
    ])
    error_message = "queue.admin_from admits named namespaces and pods only: no empty selector."
  }
  validation {
    condition = var.queue == null ? true : alltrue([
      for p in concat(var.queue.database_to, try(var.queue.console.identity_provider_to, [])) :
      (p.cidr != null) != (p.pod_selector != null || p.namespace_selector != null) && (p.cidr == null ? true : can(cidrhost(p.cidr, 0)))
    ])
    error_message = "Each queue.database_to and queue.console.identity_provider_to entry is either { cidr } or { pod_selector and/or namespace_selector }."
  }
  validation {
    condition     = var.queue == null ? true : (!var.network_policy_enabled || length(var.queue.database_to) > 0)
    error_message = "queue needs database_to (where its database is) while network_policy_enabled."
  }
  validation {
    condition = var.queue == null ? true : (
      !var.queue.service_monitor.enabled || (var.network_policy_enabled && length(var.queue.admin_from) > 0 && try(var.queue.metrics_token.secret_name, "") != "")
    )
    error_message = "queue.service_monitor needs network_policy_enabled, admin_from (your Prometheus pods) and metrics_token (the Secret with the token /metrics asks for): otherwise /metrics is on the loopback, blocked or refuses the scrape."
  }
  validation {
    condition = var.queue == null ? true : (
      var.queue.service_monitor.ca_config_map == null ? true : (
        can(regex("^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$", var.queue.service_monitor.ca_config_map.name)) &&
        can(regex("^[-._a-zA-Z0-9]{1,253}$", var.queue.service_monitor.ca_config_map.key))
      )
    )
    error_message = "queue.service_monitor.ca_config_map needs the name of a ConfigMap in the namespace and the key that holds the CA certificate (ca.crt by default)."
  }
  validation {
    condition = var.queue == null ? true : (
      var.queue.audit == null ? true : (
        can(regex("^https://[A-Za-z0-9.-]+(:[1-9][0-9]{0,4})?(/[^\\s?#]*)?$", var.queue.audit.url)) &&
        var.queue.audit.hmac_key.secret_name != "" && try(var.queue.audit.authorization.secret_name, "-") != "" &&
        alltrue([for p in var.queue.audit.to : (p.cidr != null) != (p.pod_selector != null || p.namespace_selector != null) && (p.cidr == null ? true : can(cidrhost(p.cidr, 0)))]) &&
        (!var.network_policy_enabled || length(var.queue.audit.to) > 0)
      )
    )
    error_message = "queue.audit needs url, the collector's https:// address (no query, user name or #fragment), hmac_key.secret_name (the Secret with the key that signs every delivery), authorization.secret_name when authorization is given, and to (where the collector is: { cidr } or { pod_selector and/or namespace_selector }) while network_policy_enabled."
  }
  # As the chart checks queue.control: to may stay empty while RPA Control is in this release with TLS in its pods.
  validation {
    condition = var.queue == null ? true : (
      var.queue.control == null ? true : (
        can(regex("^https://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?/?$", var.queue.control.url)) &&
        var.queue.control.key.secret_name != "" &&
        alltrue([for p in var.queue.control.to : (p.cidr != null) != (p.pod_selector != null || p.namespace_selector != null) && (p.cidr == null ? true : can(cidrhost(p.cidr, 0)))]) &&
        (!var.network_policy_enabled || length(var.queue.control.to) > 0 || try(var.control.tls_mode, "") == "pod")
      )
    )
    error_message = "queue.control needs url, RPA Control's https://host[:port] address with no path (the first of its public hosts), key.secret_name (the Secret with the read-only client key), and to (where RPA Control's service listener is: { cidr } or { pod_selector and/or namespace_selector }) while network_policy_enabled, unless control is set with tls_mode pod."
  }
}
