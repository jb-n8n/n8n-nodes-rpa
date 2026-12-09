# n8n on AKS with n8n's own Terraform module (n8n-io/terraform-azurerm-n8n, registry address n8n-io/n8n/azurerm), plus
# RPA next to it in a namespace of its own (../../modules/k8s-browser): the browser service, RPA Queue and RPA Control,
# each in pods of its own, and a Prometheus that scrapes all three and feeds the browser's autoscaler (KEDA). n8n runs in
# queue mode (the module always does) with a worker pool "rpa" for the projects that run RPA workflows; only that pool's
# workers may open browser sessions. Chromium never runs in an n8n pod. See README.md for the requirements (the network
# you bring, Enterprise feat:workerPools, the preview chart), the apply order and the blocks to delete for a
# browser-only install. The EKS counterpart is ../eks-managed-terraform-aws-n8n: the same shape and the same names.
terraform {
  required_version = ">= 1.13"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ">= 5.5.0, < 6.0.0"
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
    # n8n's module installs its KEDA TriggerAuthentication with this provider, which the caller configures.
    kubectl = {
      source  = "gavinbunney/kubectl"
      version = ">= 1.14"
    }
    # >= 3.7.1: the ephemeral random_password.
    random = {
      source  = "hashicorp/random"
      version = ">= 3.7.1, < 4.0.0"
    }
  }
}

provider "azurerm" {
  subscription_id = var.subscription_id

  # n8n's module turns off the storage account's shared keys, so the provider makes the Blob container with Entra ID.
  storage_use_azuread = true

  # azurerm 5.x registers no resource provider itself. These are the ones n8n's module uses (its README, Usage).
  resource_providers_to_register = [
    "Microsoft.Authorization",
    "Microsoft.Cache",
    "Microsoft.Compute",
    "Microsoft.ContainerService",
    "Microsoft.DBforPostgreSQL",
    "Microsoft.KeyVault",
    "Microsoft.ManagedIdentity",
    "Microsoft.Network",
    "Microsoft.Storage",
  ]

  features {}
}

# The kubernetes, helm and kubectl providers talk to the cluster n8n's module creates, with the cluster user's client
# certificate that n8n's module returns (aks_kube_config), as n8n's own examples do (examples/*/providers.tf).
provider "kubernetes" {
  host                   = module.n8n.aks_kube_config[0].host
  client_certificate     = base64decode(module.n8n.aks_kube_config[0].client_certificate)
  client_key             = base64decode(module.n8n.aks_kube_config[0].client_key)
  cluster_ca_certificate = base64decode(module.n8n.aks_kube_config[0].cluster_ca_certificate)
}

provider "helm" {
  kubernetes = {
    host                   = module.n8n.aks_kube_config[0].host
    client_certificate     = base64decode(module.n8n.aks_kube_config[0].client_certificate)
    client_key             = base64decode(module.n8n.aks_kube_config[0].client_key)
    cluster_ca_certificate = base64decode(module.n8n.aks_kube_config[0].cluster_ca_certificate)
  }
}

provider "kubectl" {
  host                   = module.n8n.aks_kube_config[0].host
  client_certificate     = base64decode(module.n8n.aks_kube_config[0].client_certificate)
  client_key             = base64decode(module.n8n.aks_kube_config[0].client_key)
  cluster_ca_certificate = base64decode(module.n8n.aks_kube_config[0].cluster_ca_certificate)
  load_config_file       = false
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

  # The ranges the browser's pages never reach on 80 and 443, whatever the policy engine. n8n's module builds AKS with
  # Azure CNI on the node subnet (aks.tf, network_profile: network_plugin "azure", no overlay, no pod subnet), so every
  # node and every pod has an address of the AKS subnet, and it fixes the service range at 172.16.0.0/16. The VNet holds
  # the AKS subnet, the database, Redis and the private endpoints. The postcondition on the cluster below checks the
  # real cluster against these assumptions.
  aks_service_cidr = "172.16.0.0/16"
  egress_except_cidrs = distinct(concat(
    var.vnet_address_space,
    data.azurerm_subnet.aks.address_prefixes,
    [local.aks_service_cidr],
  ))

  # n8n's main pod (the chart's component "main"). It runs the RPA Queue Trigger and the credentials' Test button, and
  # the pool selector above does not admit it, so RPA Queue and RPA Control admit it by name, in n8n's namespace.
  n8n_main_peer = [{
    pod_selector = {
      "app.kubernetes.io/name"      = "n8n"
      "app.kubernetes.io/instance"  = "n8n"
      "app.kubernetes.io/component" = "main"
    }
    namespace_selector = { "kubernetes.io/metadata.name" = module.n8n.n8n_namespace }
  }]
}

module "n8n" {
  source  = "n8n-io/n8n/azurerm"
  version = "0.2.0"

  location             = var.location
  resource_group_name  = var.resource_group_name
  friendly_name_prefix = var.friendly_name_prefix

  # The azurerm provider tags nothing by itself. n8n's module puts these tags on every Azure resource it creates. The
  # example's own Azure resources, the role for RPA Control's load balancer and its assignments, take no tags.
  common_tags = var.common_tags

  # The network is yours: n8n's module takes the VNet and its subnets and creates none (README, Requirements).
  vnet_id                    = var.vnet_id
  aks_subnet_id              = var.aks_subnet_id
  appgw_subnet_id            = var.appgw_subnet_id
  postgres_subnet_id         = var.postgres_subnet_id
  redis_subnet_id            = var.redis_subnet_id
  private_endpoint_subnet_id = var.private_endpoint_subnet_id

  # n8n's Application Gateway serves the certificate from your Key Vault. n8n's module grants the gateway's identity
  # Key Vault Secrets User on that vault, so the vault uses Azure RBAC.
  n8n_domain                                   = var.n8n_domain
  app_gateway_tls_cert_secret_id               = var.app_gateway_tls_cert_secret_id
  app_gateway_keyvault_id                      = var.app_gateway_keyvault_id
  app_gateway_keyvault_role_assignment_enabled = true
  create_public_dns_record                     = var.public_dns_zone_id != null
  public_dns_zone_id                           = var.public_dns_zone_id

  # Who reaches n8n's Application Gateway (80 and 443) and the cluster's API server. Empty, n8n's module's default,
  # admits any address (README, "What the example sets").
  appgw_allowed_inbound_cidrs  = var.appgw_allowed_inbound_cidrs
  aks_api_authorized_ip_ranges = var.aks_api_authorized_ip_ranges

  # The engine that enforces every NetworkPolicy of the RPA release. n8n's module sets none by default, and AKS then
  # accepts a NetworkPolicy and ignores it, so a page could reach Redis and the database. Cilium is the data plane
  # itself (n8n's module sets network_data_plane to cilium with it): no policy agent runs beside kube-proxy, as with
  # "azure" or "calico". It enforces what the chart uses: pod and namespace selectors, ipBlock with except, TCP and UDP
  # ports (README, "The NetworkPolicies are enforced"). There is no variable for it on purpose.
  aks_network_policy = "cilium"

  # Exactly one of the two: the key itself (then in Terraform state), or the name and key of a Secret you make in n8n's
  # namespace (README, "The state file").
  n8n_license_key            = var.n8n_license_key
  n8n_license_key_secret_ref = var.n8n_license_key_secret_ref
  n8n_image_tag              = var.n8n_image_tag

  # n8n's database size. A region can refuse a size (RegionalAllocationFailed): then set another General Purpose size.
  pg_sku_name = var.pg_sku_name

  # The browser pods share n8n's node pools, and n8n's capacity check counts only n8n's own pods. See
  # aks_node_count_max. A new subscription's vCPU quota per VM family can be below what the default size needs, so
  # the size and the starting count are variables (README, Requirements).
  aks_node_count_max        = var.aks_node_count_max
  aks_node_count_min        = var.aks_node_count_min
  aks_node_vm_size          = var.aks_node_vm_size
  aks_system_node_vm_size   = var.aks_system_node_vm_size
  aks_system_node_count_min = var.aks_system_node_count_min
  aks_system_node_count_max = var.aks_system_node_count_max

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

  # Every webhook pod runs the npm install at boot too. These are the minimums n8n's AWS module checks for when
  # n8n_reinstall_missing_packages is on (terraform-aws-n8n#52): the same chart and the same n8n OOMKill and thrash at
  # the defaults (300m/800m CPU, 512Mi/1Gi memory). n8n's Azure module has no such check, so the example sets them.
  n8n_webhook_cpu_request    = "800m"
  n8n_webhook_cpu_limit      = "1500m"
  n8n_webhook_memory_request = "1Gi"
  n8n_webhook_memory_limit   = "2Gi"

  # How long a stopped n8n pod waits for its running executions before n8n exits, and how long Kubernetes waits for
  # the pod before it kills it. The module puts the first into the chart's value redis.worker.timeout (the only place
  # n8n's chart sets N8N_GRACEFUL_SHUTDOWN_TIMEOUT; the module refuses that name in n8n_extra_env), and it applies to
  # every worker, the rpa pool's too. The grace period is the shutdown time, the pre-stop sleep (10 s, the module's
  # default) and a margin of 50 s, so it is always the larger one.
  n8n_graceful_shutdown_timeout = var.n8n_graceful_shutdown_timeout
  n8n_termination_grace_period  = var.n8n_graceful_shutdown_timeout + 60

  # Plain settings only: n8n_extra_env is stored in the Helm release and in Terraform state (variables.tf refuses
  # names that look like secrets).
  n8n_extra_env = concat(
    [{ name = "N8N_COMMUNITY_PACKAGES_ENABLED", value = "true" }],
    var.n8n_extra_env,
  )
}

# The AKS subnet, where the nodes and the pods take their addresses. Its range is in the browser's blocked ranges even
# when vnet_address_space would leave it out.
data "azurerm_subnet" "aks" {
  name                 = split("/", var.aks_subnet_id)[10]
  virtual_network_name = split("/", var.aks_subnet_id)[8]
  resource_group_name  = split("/", var.aks_subnet_id)[4]
}

# The cluster n8n's module made. The postcondition checks its network against what the browser's blocked ranges assume:
# Azure CNI on the node subnet, with no pod range of its own, and the service range above. The cluster's identity
# (SystemAssigned, n8n's module's default) is read here too, for RPA Control's load balancer: n8n's module has no output
# for it. The resource group comes from the cluster's ID, which is known only once the cluster exists, so Terraform
# reads this after n8n's module has made it.
data "azurerm_kubernetes_cluster" "n8n" {
  name                = module.n8n.aks_cluster_name
  resource_group_name = split("/", module.n8n.aks_cluster_id)[4]

  lifecycle {
    postcondition {
      condition = (
        self.network_profile[0].network_plugin == "azure" &&
        self.network_profile[0].service_cidr == local.aks_service_cidr &&
        (self.network_profile[0].pod_cidr == null || self.network_profile[0].pod_cidr == "")
      )
      error_message = "The cluster's network is not what the browser's blocked ranges assume: Azure CNI on the node subnet (no pod range of its own) and the service range ${local.aks_service_cidr}. Add the cluster's pod range and service range to egress_except_cidrs in main.tf before you go on."
    }
  }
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

# ── The browser pods and the Kubernetes API server ───────────────────────────
# On AKS the API server has a public address, and Cilium translates the Service address (172.16.0.1) to it before the
# NetworkPolicy is evaluated, so no ipBlock range can name it. This Cilium rule denies the browser pods the API server,
# and a deny wins over every allow. The example fixes Cilium as the policy engine, so the CiliumNetworkPolicy CRD is
# always there. It needs the cluster and the namespace only, and module "browser" waits for it, so no browser pod
# starts without it. The chart can render the same deny (networkPolicy.cilium), but Helm creates a CiliumNetworkPolicy
# after the Deployment, so the example keeps its own.
locals {
  # The browser release, and the labels the chart puts on the browser pods (templates/_helpers.tpl,
  # rpa-browser.selectorLabels: app.kubernetes.io/name is the chart's name, "name" in deploy/helm/rpa-browser/Chart.yaml,
  # and app.kubernetes.io/instance the release's). The plan test checks the name against Chart.yaml. RPA Queue's and
  # RPA Control's pods carry other names (rpa-queue, rpa-control), so the rule selects the browser pods alone.
  browser_release_name = "rpa-browser"
  browser_pod_labels = {
    "app.kubernetes.io/name"     = "rpa-browser"
    "app.kubernetes.io/instance" = local.browser_release_name
  }
}

resource "kubectl_manifest" "browser_no_api_server" {
  yaml_body = yamlencode({
    apiVersion = "cilium.io/v2"
    kind       = "CiliumNetworkPolicy"
    metadata = {
      name      = "${local.browser_release_name}-no-api-server"
      namespace = kubernetes_namespace_v1.rpa_browser.metadata[0].name
    }
    spec = {
      endpointSelector = { matchLabels = local.browser_pod_labels }
      egressDeny       = [{ toEntities = ["kube-apiserver"] }]
    }
  })
}

# ── Prometheus ───────────────────────────────────────────────────────────────
# The Prometheus Operator with one Prometheus (kube-prometheus-stack, without Grafana, Alertmanager, the exporters and
# the default rules), in the namespace "monitoring". It scrapes the browser pods through the chart's PodMonitor, which
# KEDA reads to scale the browser service, and RPA Queue and RPA Control through their ServiceMonitors, which the alert
# rules read (README, "Scraping"). n8n's module installs no Prometheus. With a Prometheus Operator of your own, delete
# this resource and point the three locals below at yours.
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

# ── RPA Control: the machines' subnet and its internal load balancer ─────────
# Delete this block, with the control argument below and its entry in depends_on, for an install without Windows
# machines.
locals {
  # /subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.Network/virtualNetworks/<vnet>/subnets/<name>
  machine_subnet = {
    resource_group_name  = split("/", var.machine_subnet_id)[4]
    virtual_network_name = split("/", var.machine_subnet_id)[8]
    name                 = split("/", var.machine_subnet_id)[10]
  }
  machine_cidrs = data.azurerm_subnet.machine.address_prefixes

  # An internal Azure load balancer (the Standard SKU n8n's module sets) whose address is in the machines' subnet, a
  # subnet of the cluster's own VNet: the cloud provider takes it by name. Only the machines' range reaches it: the source
  # ranges become allow rules of the cluster's network security group, and the last annotation adds the rule that
  # denies every other source. With externalTrafficPolicy Local (the chart's default) the load balancer keeps the
  # machine's address and checks each node's health check node port, never the pod, so RPA Control's /healthz keeps
  # its token and the NetworkPolicy needs no entry for the checks. With control_private_ip the load balancer takes that
  # address of the subnet, so control_host can point at it before the apply. Without it Azure picks a free one.
  control_service_annotations = merge(
    {
      "service.beta.kubernetes.io/azure-load-balancer-internal"                      = "true"
      "service.beta.kubernetes.io/azure-load-balancer-internal-subnet"               = local.machine_subnet.name
      "service.beta.kubernetes.io/azure-deny-all-except-load-balancer-source-ranges" = "true"
    },
    var.control_private_ip == null ? {} : { "service.beta.kubernetes.io/azure-load-balancer-ipv4" = var.control_private_ip },
  )

  # The resource group of the VNet, where the role below is defined.
  vnet_resource_group_id = join("/", slice(split("/", var.vnet_id), 0, 5))
}

data "azurerm_subnet" "machine" {
  name                 = local.machine_subnet.name
  virtual_network_name = local.machine_subnet.virtual_network_name
  resource_group_name  = local.machine_subnet.resource_group_name

  lifecycle {
    postcondition {
      # An address that is not IPv4 is control_private_ip's own validation to refuse, so try() lets it through here.
      condition = var.control_private_ip == null ? true : try(anytrue([
        for prefix in self.address_prefixes :
        cidrhost("${var.control_private_ip}/${split("/", prefix)[1]}", 0) == cidrhost(prefix, 0)
      ]), true)
      error_message = "control_private_ip must be an address of the machines' subnet (machine_subnet_id)."
    }
  }
}

# The load balancer's address joins the machines' subnet, and the nodes join its backend pool from the AKS subnet. AKS
# needs to read and join both subnets for that, and n8n's module grants it nothing on either: its own ingress is the
# Application Gateway. A role with those two actions and nothing else, assigned on the two subnets alone.
resource "azurerm_role_definition" "control_load_balancer" {
  # Role names are unique in the Entra tenant, so the name carries the resource group it may be assigned in and its
  # subscription.
  name        = "RPA Control load balancer (${var.friendly_name_prefix}, ${split("/", var.vnet_id)[4]} in ${split("/", var.vnet_id)[2]})"
  scope       = local.vnet_resource_group_id
  description = "Lets AKS place RPA Control's internal load balancer in the machines' subnet: read and join a subnet."

  permissions {
    actions = [
      "Microsoft.Network/virtualNetworks/subnets/read",
      "Microsoft.Network/virtualNetworks/subnets/join/action",
    ]
  }

  assignable_scopes = [local.vnet_resource_group_id]
}

resource "azurerm_role_assignment" "control_load_balancer" {
  for_each = { nodes = var.aks_subnet_id, machines = var.machine_subnet_id }

  scope              = each.value
  role_definition_id = azurerm_role_definition.control_load_balancer.role_definition_resource_id
  principal_id       = data.azurerm_kubernetes_cluster.n8n.identity[0].principal_id
  principal_type     = "ServicePrincipal"
}

module "browser" {
  source = "../../modules/k8s-browser"

  release_name      = local.browser_release_name
  namespace         = kubernetes_namespace_v1.rpa_browser.metadata[0].name
  token_secret_name = kubernetes_secret_v1.gate_token.metadata[0].name
  image             = var.browser_image
  # The gate's certificate for rpa-browser.rpa-browser.svc.cluster.local, from your CA: n8n connects over wss://, so
  # the token never crosses the cluster network in clear.
  tls_secret_name = "rpa-browser-tls"

  n8n_pod_selector       = var.n8n_pod_selector != null ? var.n8n_pod_selector : local.rpa_pool_selector
  n8n_namespace_selector = { "kubernetes.io/metadata.name" = module.n8n.n8n_namespace }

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
  # TLS in the pod behind an internal Azure load balancer in the machines' subnet, which keeps the client's address.
  # Only the machines' range reaches the service listener, at the load balancer and at the pod. n8n reaches RPA
  # Control inside the cluster through a CoreDNS rewrite to its Service (README, "Apply order").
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

    service_type                = "LoadBalancer"
    service_annotations         = local.control_service_annotations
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

  # The release needs KEDA from n8n's module, the Prometheus Operator's monitor types, and AKS's rights on the two
  # subnets before Helm waits for the load balancer's address. On destroy it goes first, so the load balancer goes too.
  depends_on = [module.n8n, kubectl_manifest.browser_no_api_server, helm_release.prometheus, azurerm_role_assignment.control_load_balancer]
}
