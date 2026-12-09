# n8n on EKS with n8n's own Terraform module (n8n-io/terraform-aws-n8n, registry address n8n-io/n8n/aws), plus RPA next
# to it in a namespace of its own (../../modules/k8s-browser): the browser service, RPA Queue and RPA Control, each in
# pods of its own, and a Prometheus that scrapes all three and feeds the browser's autoscaler (KEDA). n8n runs in queue
# mode (the module always does) with a worker pool "rpa" for the projects that run RPA workflows; only that pool's
# workers may open browser sessions. Chromium never runs in an n8n pod. See README.md for the requirements (Enterprise
# feat:workerPools, the preview chart), the apply order and the blocks to delete for a browser-only install.
terraform {
  required_version = ">= 1.13"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    # >= 3.2.1: kubernetes_secret_v1.data_wo (write-only since 2.36.0; 3.2.1 fixed "Missing Resource Identity After
    # Create" with it, GH-2859). n8n's module needs ~> 3.0.
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = ">= 3.2.1, < 4.0.0"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 3.0"
    }
    # >= 3.7.1: the ephemeral random_password.
    random = {
      source  = "hashicorp/random"
      version = ">= 3.7.1, < 4.0.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

# The kubernetes and helm providers talk to the cluster n8n's module creates, with short-lived tokens from the AWS CLI.
provider "kubernetes" {
  host                   = module.n8n.cluster_endpoint
  cluster_ca_certificate = base64decode(module.n8n.cluster_certificate_authority_data)

  exec {
    api_version = "client.authentication.k8s.io/v1beta1"
    command     = "aws"
    args        = ["eks", "get-token", "--cluster-name", module.n8n.cluster_name, "--region", var.aws_region]
  }
}

provider "helm" {
  kubernetes = {
    host                   = module.n8n.cluster_endpoint
    cluster_ca_certificate = base64decode(module.n8n.cluster_certificate_authority_data)
    exec = {
      api_version = "client.authentication.k8s.io/v1beta1"
      command     = "aws"
      args        = ["eks", "get-token", "--cluster-name", module.n8n.cluster_name, "--region", var.aws_region]
    }
  }
}

locals {
  # Pod labels of the "rpa" pool's workers, from n8n's Helm chart 1.11.0-preview.workerpools.1 (release name "n8n",
  # fixed by n8n's module in n8n.tf): templates/_helpers.tpl n8n.podLabels sets app.kubernetes.io/name (the chart name,
  # n8n), app.kubernetes.io/instance (the release name) and app.kubernetes.io/component; templates/_worker.tpl sets the
  # component to "worker-group" for a queueMode.workerGroups entry and adds n8n.io/worker-pool = <poolName>.
  rpa_pool_selector = {
    "app.kubernetes.io/name"      = "n8n"
    "app.kubernetes.io/instance"  = "n8n"
    "app.kubernetes.io/component" = "worker-group"
    "n8n.io/worker-pool"          = local.rpa_pool_name
  }
  rpa_pool_name = "rpa"

  # EKS gives the service range 10.100.0.0/16 or 172.20.0.0/16 when none is set (n8n's module sets none); the VPC CNI
  # gives pods VPC addresses. Cutting all three out of the browser's egress keeps pages away from n8n, Redis, the
  # database and every in-cluster service.
  egress_except_cidrs = distinct([var.vpc_cidr_block, "10.100.0.0/16", "172.20.0.0/16"])

  # n8n's main pod (the chart's component "main"). It runs the RPA Queue Trigger and the credentials' Test button, and
  # the pool selector above does not admit it, so RPA Queue and RPA Control admit it by name, in n8n's namespace.
  n8n_main_peer = [{
    pod_selector = {
      "app.kubernetes.io/name"      = "n8n"
      "app.kubernetes.io/instance"  = "n8n"
      "app.kubernetes.io/component" = "main"
    }
    namespace_selector = { "kubernetes.io/metadata.name" = module.n8n.namespace }
  }]
}

module "n8n" {
  source  = "n8n-io/n8n/aws"
  version = "0.6.0"

  aws_region      = var.aws_region
  cluster_name    = var.cluster_name
  n8n_domain      = var.n8n_domain
  route53_zone_id = var.route53_zone_id
  certificate_arn = var.certificate_arn
  vpc_id          = var.vpc_id
  private_subnets = var.private_subnet_ids
  public_subnets  = var.public_subnet_ids
  vpc_cidr_block  = var.vpc_cidr_block

  n8n_license_key = var.n8n_license_key
  n8n_image_tag   = var.n8n_image_tag

  # Every n8n process holds up to db_postgresdb_pool_size database connections. At the pod maxima (main 6, worker 10,
  # webhook 8, the rpa pool 3 with its default maximum) and the module's pool size of 9 that is 27 x 9 = 243. A
  # db.t3.small allows 191 - 7 reserved = 184 (module check db_postgresdb_pool_size_fits_known_max_connections), a
  # db.t3.medium 450 - 7 = 443, so the example uses the medium class and keeps the pool size and the pod maxima.
  # Raise the class, not the maxima, when you raise either.
  db_instance_class       = "db.t3.medium"
  db_postgresdb_pool_size = 9

  # The browser pods share n8n's node group, and n8n's capacity check counts only n8n's own pods. See node_max.
  node_max = var.node_max

  # Worker pools need a chart that renders queueMode.workerGroups: no numbered chart release does yet, so this is
  # the official preview build (n8n's module accepts a prerelease version as that promise).
  n8n_chart_version = var.n8n_chart_version

  # EARLY ALPHA upstream (n8n's module and n8n itself). Assign the RPA projects to this pool in n8n: Project ->
  # Settings -> Worker Pools. Every worker gets the node package back after a restart through
  # n8n_reinstall_missing_packages.
  n8n_worker_pools = [{
    name         = local.rpa_pool_name
    min_replicas = var.rpa_pool_min_replicas
    max_replicas = var.rpa_pool_max_replicas
    concurrency  = var.rpa_pool_concurrency
    extra_env    = []
  }]

  # Community packages live on each pod's ephemeral disk; this reinstalls the RPA node on every pod that starts.
  n8n_reinstall_missing_packages = true

  # Every webhook pod runs the npm install at boot too. These are the minimums n8n's module checks for when
  # n8n_reinstall_missing_packages is on (check "webhook_resources_sized_for_reinstall_missing_packages" in
  # scaling.tf, from terraform-aws-n8n#52); its defaults (300m/800m CPU, 512Mi/1Gi memory) OOMKill and thrash.
  n8n_webhook_cpu_request    = "800m"
  n8n_webhook_cpu_limit      = "1500m"
  n8n_webhook_memory_request = "1Gi"
  n8n_webhook_memory_limit   = "2Gi"
  # The most webhook pods, which node_max and its capacity check count (the module's default is 4).
  n8n_webhook_hpa_max_replicas = 8

  # How long a stopped n8n pod waits for its running executions before n8n exits, and how long Kubernetes waits for
  # the pod before it kills it. The module puts the first into the chart's own ConfigMap (the only place n8n's chart
  # sets N8N_GRACEFUL_SHUTDOWN_TIMEOUT, so never add that name to n8n_extra_env), and it applies to every worker,
  # the rpa pool's too. The grace period is the shutdown time, the pre-stop sleep (10 s, the module's default) and a
  # margin of 50 s, so it is always the larger one.
  n8n_graceful_shutdown_timeout = var.n8n_graceful_shutdown_timeout
  n8n_termination_grace_period  = var.n8n_graceful_shutdown_timeout + 60

  # Plain settings only: n8n_extra_env is stored in the Helm release and in Terraform state (variables.tf refuses
  # names that look like secrets).
  n8n_extra_env = concat(
    [{ name = "N8N_COMMUNITY_PACKAGES_ENABLED", value = "true" }],
    var.n8n_extra_env,
  )
}

# The VPC CNI's network policy agent. Without it EKS accepts the browser's NetworkPolicy and ignores it, and a page
# could reach Redis and the database. n8n's module leaves the CNI as EKS installed it; this adopts it as a managed add-on.
resource "aws_eks_addon" "vpc_cni" {
  count = var.manage_vpc_cni_network_policy ? 1 : 0

  cluster_name                = module.n8n.cluster_name
  addon_name                  = "vpc-cni"
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "PRESERVE"
  configuration_values        = jsonencode({ enableNetworkPolicy = "true" })
}

# RPA gets a namespace of its own, away from n8n's Secrets. It needs the cluster, which the provider configuration
# above already waits for, and nothing else from n8n's module. There is no depends_on on module.n8n on purpose: it would
# make the first, targeted apply of this namespace pull in the whole of n8n's release (README, "Apply order").
resource "kubernetes_namespace_v1" "rpa_browser" {
  metadata {
    name = var.browser_namespace
  }
}

# The gate token: generated during plan and apply and written write-only, so it is never in the plan or the state.
# data_wo_revision is a literal; raise it to rotate the token, then restart the browser pods and update the credential.
# The first apply makes it, so deploy/scripts/rpa-secrets.sh, run after it, keeps it as it is.
ephemeral "random_password" "gate_token" {
  length  = 48
  special = false
}

resource "kubernetes_secret_v1" "gate_token" {
  metadata {
    name      = "rpa-browser-token"
    namespace = kubernetes_namespace_v1.rpa_browser.metadata[0].name
  }

  data_wo          = { token = ephemeral.random_password.gate_token.result }
  data_wo_revision = 1
}

# The browser's metrics token, made the same way: rpa_mt_ and 43 letters and digits, written write-only. A Secret of its
# own, because the PodMonitor names it and the Prometheus Operator copies it into Prometheus's configuration. No monitor
# names the gate token's Secret. What the operator may read besides is under Prometheus below.
ephemeral "random_password" "browser_metrics_token" {
  length  = 43
  special = false
}

resource "kubernetes_secret_v1" "browser_metrics_token" {
  metadata {
    name      = "rpa-browser-metrics"
    namespace = kubernetes_namespace_v1.rpa_browser.metadata[0].name
  }

  data_wo          = { "metrics-token" = "rpa_mt_${ephemeral.random_password.browser_metrics_token.result}" }
  data_wo_revision = 1
}

# ── Prometheus ───────────────────────────────────────────────────────────────
# The Prometheus Operator with one Prometheus (kube-prometheus-stack, without Grafana, Alertmanager, the exporters and
# the default rules), in the namespace "monitoring". It scrapes the browser pods through the chart's PodMonitor, which
# KEDA reads to scale the browser service, and RPA Queue and RPA Control through their ServiceMonitors, which the alert
# rules read (README, "Scraping"). With a Prometheus Operator of your own, delete this resource and point the three
# locals below at yours.
# What the Prometheus Operator may read: kube-prometheus-stack 94.5.0 binds it to a ClusterRole with get, list, watch,
# create, update and delete on Secrets and ConfigMaps in every namespace, so it can read every Secret of the cluster,
# RPA's included (the gate token, the admin keys, the audit signing keys, the database addresses). The chart has no
# setting that narrows the role: prometheusOperator.namespaces narrows what the operator watches, not what the role
# allows, and RPA's other Secrets share the namespace with the metrics tokens. Prometheus's own role grants no access to
# Secrets. Give only the people who may read RPA's Secrets the right to change or exec into the namespace "monitoring".
# For a role of your choosing, run a Prometheus Operator of your own as said above (docs/reference/monitoring.md, "What
# the Prometheus Operator can read").
resource "helm_release" "prometheus" {
  name             = "kube-prometheus-stack"
  repository       = "https://prometheus-community.github.io/helm-charts"
  chart            = "kube-prometheus-stack"
  version          = "94.5.0"
  namespace        = "monitoring"
  create_namespace = true
  wait             = true
  timeout          = 600

  values = [yamlencode({
    alertmanager     = { enabled = false }
    grafana          = { enabled = false }
    nodeExporter     = { enabled = false }
    kubeStateMetrics = { enabled = false }
    defaultRules     = { create = false }
  })]

  # The nodes come with n8n's module.
  depends_on = [module.n8n]
}

locals {
  # The Prometheus KEDA asks, the pods that scrape (the NetworkPolicies admit them to the browser's metrics port and to
  # the admin listeners of RPA Queue and RPA Control, nothing else), and the label its monitor selectors look for.
  prometheus_server         = "http://kube-prometheus-stack-prometheus.monitoring.svc.cluster.local:9090"
  prometheus_peer           = { namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }, pod_selector = { "app.kubernetes.io/name" = "prometheus" } }
  prometheus_monitor_labels = { release = "kube-prometheus-stack" }
  # The ConfigMap rpa-ca (key ca.crt) that you make from the public certificate of the CA that issued rpa-control-tls,
  # rpa-queue-tls and rpa-browser-tls (README, Apply order, step 5). The monitors scrape over HTTPS and trust it. Never
  # the TLS Secrets.
  prometheus_ca = { name = "rpa-ca" }
}

# ── RPA Queue and RPA Control: where their database and the audit collector are ──
# Delete this block, with the queue and control arguments below, for the browser service alone (README, "Less than
# the whole shape").
locals {
  rpa_database_to = [for c in var.rpa_database_cidrs : { cidr = c }]
  audit_to        = [for c in var.audit_cidrs : { cidr = c }]
}

# ── RPA Control: the ranges of the machines' subnets ─────────────────────────
# Delete this block, with the control argument below, for an install without Windows machines.
data "aws_subnet" "machine" {
  for_each = toset(var.machine_subnet_ids)
  id       = each.value
}

locals {
  machine_cidrs = [for s in data.aws_subnet.machine : s.cidr_block]
}

module "browser" {
  source = "../../modules/k8s-browser"

  namespace         = kubernetes_namespace_v1.rpa_browser.metadata[0].name
  token_secret_name = kubernetes_secret_v1.gate_token.metadata[0].name
  image             = var.browser_image
  # The gate's certificate for rpa-browser.rpa-browser.svc.cluster.local, from your CA: n8n connects over wss://, so
  # the token never crosses the cluster network in clear.
  tls_secret_name = "rpa-browser-tls"

  n8n_pod_selector       = var.n8n_pod_selector != null ? var.n8n_pod_selector : local.rpa_pool_selector
  n8n_namespace_selector = { "kubernetes.io/metadata.name" = module.n8n.namespace }

  allowed_egress_cidrs = var.browser_allowed_egress_cidrs
  egress_except_cidrs  = local.egress_except_cidrs

  # KEDA (n8n's module installs it) scales on sessions in use plus runs waiting, from the Prometheus above.
  # RPA Queue's limit for the browser is the largest size: browser_max_replicas times 4 sessions per pod, 40 with the
  # defaults. Set it with queue-key --limit, change it with control feeds set browser --limit, and change it together
  # with browser_max_replicas (docs/install/rpa-queue-kubernetes.md, "5. Make a queue key").
  autoscaling = {
    min               = var.browser_min_replicas
    max               = var.browser_max_replicas
    prometheus_server = local.prometheus_server
  }
  metrics_from        = [local.prometheus_peer]
  pod_monitor_enabled = true
  pod_monitor_labels  = local.prometheus_monitor_labels
  # The PodMonitor scrapes over HTTPS and checks the gate's certificate against your CA.
  pod_monitor_ca_config_map = local.prometheus_ca
  # The PodMonitor sends it on every scrape; the gate opens its metrics port only with it.
  metrics_token_secret_name = kubernetes_secret_v1.browser_metrics_token.metadata[0].name

  # ── RPA Control: the control service of the Windows machines. Delete this argument without Windows machines. ──
  # TLS in the pod behind an internal network load balancer of the AWS Load Balancer Controller (n8n's module installs
  # it) in the machines' subnets, with ip targets and the client's address kept. Only the machines' ranges reach the
  # service listener: the machines and the load balancer's health checks both come from them. The load balancer checks
  # TCP: /healthz needs the health token, which only the pod holds, and the controller takes a pod that is not ready,
  # or that stops, out of the target group. n8n reaches RPA Control
  # inside the cluster through a CoreDNS rewrite to its Service (README, "Apply order").
  control = {
    replicas        = 2
    public_hosts    = [var.control_host]
    tls_mode        = "pod"
    tls_secret_name = "rpa-control-tls"

    database_url = { secret_name = "rpa-control-database" }
    migrate_url  = { secret_name = "rpa-control-database", key = "owner-url" }
    database_ca  = { config_map_name = "rpa-control-database-ca" }
    database_to  = local.rpa_database_to

    # The admin key and the audit signing key are in the Secret rpa-control that deploy/scripts/rpa-secrets.sh makes,
    # the metrics token in rpa-control-metrics: the only one of the two a monitor names, so the only one Prometheus is
    # given. What the Prometheus Operator may read is under Prometheus above.
    admin_key     = { secret_name = "rpa-control", expires = var.admin_key_expires }
    metrics_token = { secret_name = "rpa-control-metrics" }
    # A machine that enrolls waits until an admin approves it.
    approve_new_machines = true

    service_type = "LoadBalancer"
    service_annotations = {
      "service.beta.kubernetes.io/aws-load-balancer-type"                    = "external"
      "service.beta.kubernetes.io/aws-load-balancer-scheme"                  = "internal"
      "service.beta.kubernetes.io/aws-load-balancer-nlb-target-type"         = "ip"
      "service.beta.kubernetes.io/aws-load-balancer-subnets"                 = join(",", var.machine_subnet_ids)
      "service.beta.kubernetes.io/aws-load-balancer-target-group-attributes" = "preserve_client_ip.enabled=true"
      "service.beta.kubernetes.io/aws-load-balancer-healthcheck-protocol"    = "TCP"
      "service.beta.kubernetes.io/aws-load-balancer-healthcheck-port"        = "traffic-port"
    }
    load_balancer_source_ranges = local.machine_cidrs
    service_from                = concat([for c in local.machine_cidrs : { cidr = c }], local.n8n_main_peer)

    admin_from      = [local.prometheus_peer]
    service_monitor = { enabled = true, labels = local.prometheus_monitor_labels, ca_config_map = local.prometheus_ca }

    audit = {
      url      = var.audit_url
      hmac_key = { secret_name = "rpa-control" }
      to       = local.audit_to
    }
  }

  # ── RPA Queue: the work queues of browser and desktop bots. Delete this argument for the browser service alone. ──
  # Only n8n's pods reach it, inside the cluster, at https://<release>-queue.<namespace>.svc.cluster.local.
  queue = {
    replicas        = 2
    tls_secret_name = "rpa-queue-tls"

    database_url = { secret_name = "rpa-queue-database" }
    migrate_url  = { secret_name = "rpa-queue-database", key = "owner-url" }
    database_ca  = { config_map_name = "rpa-queue-database-ca" }
    database_to  = local.rpa_database_to

    # The admin key and the audit signing key are in the Secret rpa-queue that deploy/scripts/rpa-secrets.sh makes,
    # the metrics token in rpa-queue-metrics: the only one of the two a monitor names, so the only one Prometheus is
    # given. What the Prometheus Operator may read is under Prometheus above. The admin key lets control queue create
    # and control key create make the queues and keys after the first.
    admin_key     = { secret_name = "rpa-queue", expires = var.admin_key_expires }
    metrics_token = { secret_name = "rpa-queue-metrics" }

    service_from = local.n8n_main_peer

    admin_from      = [local.prometheus_peer]
    service_monitor = { enabled = true, labels = local.prometheus_monitor_labels, ca_config_map = local.prometheus_ca }

    audit = {
      url      = var.audit_url
      hmac_key = { secret_name = "rpa-queue" }
      to       = local.audit_to
    }
  }

  n8n_url = module.n8n.n8n_url

  # The release needs KEDA and the AWS Load Balancer Controller from n8n's module (Helm waits for the load balancer's
  # address), and the Prometheus Operator's monitor types. On destroy it goes first, so the load balancer goes too.
  depends_on = [aws_eks_addon.vpc_cni, module.n8n, helm_release.prometheus]
}
