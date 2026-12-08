# A plan of the whole example (n8n's Azure module at its pinned version, Prometheus, the role for RPA Control's load
# balancer, and the browser module with RPA Queue and RPA Control) against mocked Azure, Kubernetes, Helm, kubectl and
# time providers. The random provider is real: mocks don't support the ephemeral password.
# terraform test fails a run on a failed check block, so this also proves that n8n's module's plan-time checks pass:
# autoscaling_maxima_fit_aks_capacity (aks_node_count_max), postgres_pool_size_fits_known_max_connections (the pool
# and its maximum next to n8n's own pods) and graceful_shutdown_fits_grace_period.
mock_provider "azurerm" {
  # The machines' subnet: RPA Control's source ranges and NetworkPolicy peers need a real CIDR.
  mock_data "azurerm_subnet" {
    defaults = { address_prefixes = ["10.0.64.0/24"] }
  }
}
# The AKS subnet: every node and every pod has an address there (Azure CNI on the node subnet).
override_data {
  target = data.azurerm_subnet.aks
  values = { address_prefixes = ["10.0.0.0/22"] }
}
mock_provider "kubernetes" {}
mock_provider "helm" {}
mock_provider "kubectl" {}
mock_provider "time" {}

variables {
  subscription_id                = "00000000-0000-0000-0000-000000000000"
  location                       = "westeurope"
  resource_group_name            = "n8n-rg"
  friendly_name_prefix           = "n8nrpa"
  n8n_domain                     = "n8n.example.com"
  public_dns_zone_id             = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/dns-rg/providers/Microsoft.Network/dnsZones/example.com"
  app_gateway_tls_cert_secret_id = "https://n8nrpa-tls.vault.azure.net/secrets/n8n-tls/0123456789abcdef0123456789abcdef"
  app_gateway_keyvault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/n8n-rg/providers/Microsoft.KeyVault/vaults/n8nrpa-tls"
  vnet_id                        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet"
  vnet_address_space             = ["10.0.0.0/16"]
  aks_subnet_id                  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/aks"
  appgw_subnet_id                = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/appgw"
  postgres_subnet_id             = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/postgres"
  redis_subnet_id                = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/redis"
  private_endpoint_subnet_id     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/private-endpoints"
  browser_image                  = { repository = "ghcr.io/example/rpa-browser", tag = "1.63.0" }
  browser_allowed_egress_cidrs   = ["0.0.0.0/0"]
  n8n_license_key                = "test-license-key"
  rpa_database_cidrs             = ["10.0.48.0/24"]
  admin_key_expires              = "2027-01-31T18:00:00Z"
  audit_url                      = "https://siem.example.com/rpa-audit"
  audit_cidrs                    = ["203.0.113.10/32"]
  control_host                   = "rpa.example.com"
  machine_subnet_id              = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/machines"
}

run "plans_with_n8n_module_checks_passing" {
  command = plan

  assert {
    condition     = output.browser_endpoint == "wss://rpa-browser.rpa-browser.svc.cluster.local:3000/"
    error_message = "The browser endpoint is the Service in the example's own namespace, over TLS."
  }
  assert {
    condition     = strcontains(output.configure_command, "--browser-url 'wss://rpa-browser.rpa-browser.svc.cluster.local:3000/'")
    error_message = "configure_command passes the wss:// endpoint through."
  }
  assert {
    condition     = startswith(output.browser_token_command, "export RPA_BROWSER_TOKEN=")
    error_message = "browser_token_command must export the token, so the setup command (a child process) sees it."
  }
  assert {
    condition     = output.n8n_settings.rpa_browser_credential.mode == "playwright"
    error_message = "Browser Server mode is stored as playwright."
  }
  assert {
    condition = (
      kubernetes_secret_v1.browser_metrics_token.metadata[0].name == "rpa-browser-metrics" &&
      kubernetes_secret_v1.browser_metrics_token.metadata[0].name != kubernetes_secret_v1.gate_token.metadata[0].name &&
      kubernetes_secret_v1.browser_metrics_token.data_wo_revision == 1
    )
    error_message = "The browser's metrics token is in a Secret of its own, written write-only, never the gate token's Secret."
  }
  assert {
    condition = (
      local.prometheus_ca.name == "rpa-ca" &&
      length(regexall("service_monitor = \\{ enabled = true, labels = local.prometheus_monitor_labels, ca_config_map = local.prometheus_ca \\}", file("${path.module}/main.tf"))) == 2
    )
    error_message = "Both ServiceMonitors trust the CA in the ConfigMap rpa-ca that the README has the operator make, and name no TLS Secret."
  }
  assert {
    condition = (
      var.n8n_graceful_shutdown_timeout == 900 &&
      length(regexall("n8n_graceful_shutdown_timeout = var.n8n_graceful_shutdown_timeout", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("n8n_termination_grace_period  = var.n8n_graceful_shutdown_timeout \\+ 60", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("N8N_GRACEFUL_SHUTDOWN_TIMEOUT\"", file("${path.module}/main.tf"))) == 0
    )
    error_message = "The shutdown time is set through n8n's module input (default 900), the grace period is derived from it, and the name is never passed as an extra environment value."
  }
}

run "sets_a_network_policy_engine" {
  command = plan

  # n8n's module leaves AKS without a network policy engine unless aks_network_policy is set, and AKS then ignores every
  # NetworkPolicy. The example passes cilium as a literal, and no variable can take it away.
  assert {
    condition = (
      length(regexall("\n  aks_network_policy = \"cilium\"\n", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("aks_network_policy", file("${path.module}/main.tf"))) == 1 &&
      !strcontains(file("${path.module}/variables.tf"), "network_policy")
    )
    error_message = "module \"n8n\" sets aks_network_policy = \"cilium\" once, as a literal, and no variable of the example names a network policy."
  }
}

run "blocks_the_nodes_the_pods_and_the_services_for_the_browser" {
  command = plan

  # n8n's module (aks.tf, network_profile) runs Azure CNI on the node subnet, so the nodes and the pods have addresses of
  # the AKS subnet, and fixes the service range at 172.16.0.0/16. The browser's pages never reach either on 80 and 443.
  assert {
    condition     = local.aks_service_cidr == "172.16.0.0/16"
    error_message = "The service range is the one n8n's module fixes: 172.16.0.0/16."
  }
  assert {
    condition = (
      contains(local.egress_except_cidrs, "10.0.0.0/22") &&
      contains(local.egress_except_cidrs, "172.16.0.0/16") &&
      contains(local.egress_except_cidrs, "10.0.0.0/16")
    )
    error_message = "The browser's blocked ranges hold the AKS subnet (nodes and pods), the service range and the VNet."
  }
  assert {
    condition     = local.egress_except_cidrs == tolist(["10.0.0.0/16", "10.0.0.0/22", "172.16.0.0/16"])
    error_message = "The browser's blocked ranges are the VNet, the AKS subnet and the service range, and nothing else."
  }
  assert {
    condition     = length(regexall("\n  egress_except_cidrs += local\\.egress_except_cidrs\n", file("${path.module}/main.tf"))) == 1
    error_message = "module \"browser\" gets the blocked ranges from local.egress_except_cidrs."
  }
}

run "denies_the_browser_pods_the_api_server" {
  command = plan

  # On AKS the API server has a public address that no ipBlock range can name. A Cilium rule denies it to the browser
  # pods, selected by the labels the chart gives them, and module "browser" waits for the rule.
  assert {
    condition = (
      yamldecode(kubectl_manifest.browser_no_api_server.yaml_body).apiVersion == "cilium.io/v2" &&
      yamldecode(kubectl_manifest.browser_no_api_server.yaml_body).kind == "CiliumNetworkPolicy" &&
      yamldecode(kubectl_manifest.browser_no_api_server.yaml_body).metadata.namespace == "rpa-browser"
    )
    error_message = "The rule is a CiliumNetworkPolicy in the browser's namespace."
  }
  assert {
    condition     = jsonencode(yamldecode(kubectl_manifest.browser_no_api_server.yaml_body).spec.egressDeny) == jsonencode([{ toEntities = ["kube-apiserver"] }])
    error_message = "The rule denies the kube-apiserver entity, and nothing else."
  }
  assert {
    condition = jsonencode(yamldecode(kubectl_manifest.browser_no_api_server.yaml_body).spec.endpointSelector) == jsonencode({
      matchLabels = { "app.kubernetes.io/instance" = "rpa-browser", "app.kubernetes.io/name" = "rpa-browser" }
    })
    error_message = "The rule selects the browser pods by the chart's selector labels: the chart's name and the release's."
  }
  assert {
    condition     = local.browser_pod_labels["app.kubernetes.io/name"] == yamldecode(file("${path.module}/../../../helm/rpa-browser/Chart.yaml")).name
    error_message = "The rule's app.kubernetes.io/name is the chart's name in deploy/helm/rpa-browser/Chart.yaml, the label the chart puts on the browser pods."
  }
  assert {
    condition     = length(regexall("\n  release_name      = local\\.browser_release_name\n", file("${path.module}/main.tf"))) == 1
    error_message = "module \"browser\" takes its release name from the same local the rule's selector uses."
  }
  assert {
    condition     = length(regexall("depends_on = \\[module\\.n8n, kubectl_manifest\\.browser_no_api_server,", file("${path.module}/main.tf"))) == 1
    error_message = "module \"browser\" waits for the rule, so no browser pod starts without it."
  }
}

# The cluster's network is read once n8n's module has made it. Here n8n's module is replaced by its outputs, so the
# cluster is read at plan time and the postcondition runs.
run "accepts_the_cluster_network_n8ns_module_makes" {
  command = plan

  override_module {
    target = module.n8n
    outputs = {
      aks_cluster_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/n8n-rg/providers/Microsoft.ContainerService/managedClusters/n8nrpa-aks"
      aks_cluster_name = "n8nrpa-aks"
      n8n_namespace    = "n8n"
      n8n_url          = "https://n8n.example.com"
      aks_kube_config = [{
        host                   = "https://n8nrpa-aks.hcp.westeurope.azmk8s.io:443"
        client_certificate     = "dGVzdA=="
        client_key             = "dGVzdA=="
        cluster_ca_certificate = "dGVzdA=="
      }]
    }
  }
  override_data {
    target = data.azurerm_kubernetes_cluster.n8n
    values = {
      network_profile = [{ network_plugin = "azure", service_cidr = "172.16.0.0/16", pod_cidr = "" }]
      identity        = [{ type = "SystemAssigned", principal_id = "11111111-1111-1111-1111-111111111111", tenant_id = "22222222-2222-2222-2222-222222222222" }]
    }
  }

  assert {
    condition     = data.azurerm_kubernetes_cluster.n8n.network_profile[0].service_cidr == local.aks_service_cidr
    error_message = "The cluster is read at plan time here, and its service range is the one in the blocked ranges."
  }
}

run "stops_on_a_cluster_with_a_pod_range_of_its_own" {
  command = plan

  override_module {
    target = module.n8n
    outputs = {
      aks_cluster_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/n8n-rg/providers/Microsoft.ContainerService/managedClusters/n8nrpa-aks"
      aks_cluster_name = "n8nrpa-aks"
      n8n_namespace    = "n8n"
      n8n_url          = "https://n8n.example.com"
      aks_kube_config = [{
        host                   = "https://n8nrpa-aks.hcp.westeurope.azmk8s.io:443"
        client_certificate     = "dGVzdA=="
        client_key             = "dGVzdA=="
        cluster_ca_certificate = "dGVzdA=="
      }]
    }
  }
  # Azure CNI overlay: the pods on 10.244.0.0/16, outside the VNet and the blocked ranges.
  override_data {
    target = data.azurerm_kubernetes_cluster.n8n
    values = {
      network_profile = [{ network_plugin = "azure", service_cidr = "172.16.0.0/16", pod_cidr = "10.244.0.0/16" }]
      identity        = [{ type = "SystemAssigned", principal_id = "11111111-1111-1111-1111-111111111111", tenant_id = "22222222-2222-2222-2222-222222222222" }]
    }
  }

  expect_failures = [data.azurerm_kubernetes_cluster.n8n]
}

run "stops_on_a_cluster_with_another_service_range" {
  command = plan

  override_module {
    target = module.n8n
    outputs = {
      aks_cluster_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/n8n-rg/providers/Microsoft.ContainerService/managedClusters/n8nrpa-aks"
      aks_cluster_name = "n8nrpa-aks"
      n8n_namespace    = "n8n"
      n8n_url          = "https://n8n.example.com"
      aks_kube_config = [{
        host                   = "https://n8nrpa-aks.hcp.westeurope.azmk8s.io:443"
        client_certificate     = "dGVzdA=="
        client_key             = "dGVzdA=="
        cluster_ca_certificate = "dGVzdA=="
      }]
    }
  }
  override_data {
    target = data.azurerm_kubernetes_cluster.n8n
    values = {
      network_profile = [{ network_plugin = "azure", service_cidr = "10.96.0.0/16", pod_cidr = "" }]
      identity        = [{ type = "SystemAssigned", principal_id = "11111111-1111-1111-1111-111111111111", tenant_id = "22222222-2222-2222-2222-222222222222" }]
    }
  }

  expect_failures = [data.azurerm_kubernetes_cluster.n8n]
}

run "places_rpa_control_on_an_internal_load_balancer_in_the_machines_subnet" {
  command = plan

  assert {
    condition = local.control_service_annotations == {
      "service.beta.kubernetes.io/azure-load-balancer-internal"                      = "true"
      "service.beta.kubernetes.io/azure-load-balancer-internal-subnet"               = "machines"
      "service.beta.kubernetes.io/azure-deny-all-except-load-balancer-source-ranges" = "true"
    }
    error_message = "RPA Control's Service asks for an internal Azure load balancer in the machines' subnet (by name) that denies every source but the machines' range."
  }
  assert {
    condition     = local.machine_cidrs == tolist(["10.0.64.0/24"])
    error_message = "The machines' range comes from their subnet: the load balancer's source ranges and the service listener's peers."
  }
  assert {
    condition = (
      azurerm_role_assignment.control_load_balancer["machines"].scope == var.machine_subnet_id &&
      azurerm_role_assignment.control_load_balancer["nodes"].scope == var.aks_subnet_id &&
      length(azurerm_role_assignment.control_load_balancer) == 2
    )
    error_message = "AKS's identity gets the role on the machines' subnet and the AKS subnet, and nowhere else."
  }
  assert {
    condition = (
      toset(azurerm_role_definition.control_load_balancer.permissions[0].actions) == toset([
        "Microsoft.Network/virtualNetworks/subnets/read",
        "Microsoft.Network/virtualNetworks/subnets/join/action",
      ]) &&
      toset(azurerm_role_definition.control_load_balancer.assignable_scopes) == toset(["/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg"])
    )
    error_message = "The role reads and joins a subnet, nothing more, and can be assigned only within the VNet's resource group."
  }
  assert {
    condition     = azurerm_role_definition.control_load_balancer.name == "RPA Control load balancer (n8nrpa, network-rg in 00000000-0000-0000-0000-000000000000)"
    error_message = "The role's name is unique in the tenant: the prefix, the VNet's resource group and its subscription."
  }
  assert {
    condition     = module.browser.control_address == "https://rpa.example.com"
    error_message = "The machines and n8n dial RPA Control at control_host."
  }
  assert {
    condition     = output.control_address_command == "kubectl -n rpa-browser get service rpa-browser-control -o jsonpath='{.status.loadBalancer.ingress[0].ip}'"
    error_message = "control_address_command reads the load balancer's private address from RPA Control's Service."
  }
}

run "gives_rpa_control_a_fixed_address_in_the_machines_subnet" {
  command = plan

  variables {
    control_private_ip = "10.0.64.10"
  }

  assert {
    condition     = local.control_service_annotations["service.beta.kubernetes.io/azure-load-balancer-ipv4"] == "10.0.64.10"
    error_message = "With control_private_ip the load balancer takes that address."
  }
  assert {
    condition     = length(local.control_service_annotations) == 4
    error_message = "The fixed address adds one annotation to the three."
  }
}

run "refuses_a_fixed_address_outside_the_machines_subnet" {
  command = plan

  variables {
    control_private_ip = "10.0.65.10"
  }

  expect_failures = [data.azurerm_subnet.machine]
}

run "refuses_a_fixed_address_that_is_not_ipv4" {
  command = plan

  variables {
    control_private_ip = "rpa.example.com"
  }

  expect_failures = [var.control_private_ip]
}

run "passes_node_sizes_tags_and_access_ranges_to_n8ns_module" {
  command = plan

  variables {
    aks_node_vm_size             = "Standard_D8s_v5"
    aks_system_node_vm_size      = "Standard_D4s_v5"
    aks_node_count_min           = 1
    common_tags                  = { owner = "platform" }
    appgw_allowed_inbound_cidrs  = ["203.0.113.0/24"]
    aks_api_authorized_ip_ranges = ["198.51.100.0/24"]
    aks_system_node_count_min    = 1
    aks_system_node_count_max    = 3
    pg_sku_name                  = "GP_Standard_D4ds_v5"
  }

  # The inputs reach n8n's module unchanged: each one is passed through by name.
  assert {
    condition = alltrue([
      for name in ["common_tags", "appgw_allowed_inbound_cidrs", "aks_api_authorized_ip_ranges", "aks_node_count_min", "aks_node_vm_size", "aks_system_node_vm_size", "aks_system_node_count_min", "aks_system_node_count_max", "pg_sku_name", "n8n_license_key", "n8n_license_key_secret_ref"] :
      length(regexall("\n  ${name} += var\\.${name}\n", file("${path.module}/main.tf"))) == 1
    ])
    error_message = "module \"n8n\" gets the node sizes, the starting node count, the tags and both access ranges from the example's variables."
  }
  assert {
    condition     = var.aks_node_vm_size == "Standard_D8s_v5" && var.aks_system_node_vm_size == "Standard_D4s_v5"
    error_message = "The node sizes are the caller's."
  }
}

run "keeps_n8ns_module_defaults_for_sizes_and_access" {
  command = plan

  assert {
    condition = (
      var.aks_node_vm_size == "Standard_D4s_v4" &&
      var.aks_system_node_vm_size == null &&
      var.aks_node_count_min == 2 &&
      length(var.appgw_allowed_inbound_cidrs) == 0 &&
      length(var.aks_api_authorized_ip_ranges) == 0 &&
      length(var.common_tags) == 0 &&
      var.control_private_ip == null &&
      var.aks_system_node_count_min == null &&
      var.aks_system_node_count_max == null &&
      var.pg_sku_name == "GP_Standard_D2s_v3" &&
      var.n8n_license_key_secret_ref == null
    )
    error_message = "The defaults are n8n's module's own: Standard_D4s_v4 for both pools, 2 nodes each to start, no tags, any address at the gateway and the API server, and an address Azure picks for RPA Control."
  }
}

run "runs_two_replicas_of_rpa_queue_and_rpa_control_and_the_rpa_pool" {
  command = plan

  # The replica counts are arguments of module "browser"; the module's tests/chart.sh renders them through the real
  # chart (tests/values/aks-managed.tfvars there) and checks each Deployment has 2.
  assert {
    condition     = length(regexall("\n    replicas        = 2\n", file("${path.module}/main.tf"))) == 2
    error_message = "RPA Control and RPA Queue each run two replicas, of which one leads."
  }
  assert {
    condition     = module.browser.queue_address == "https://rpa-browser-queue.rpa-browser.svc.cluster.local"
    error_message = "n8n reaches RPA Queue at its Service inside the cluster."
  }
  assert {
    condition = (
      local.rpa_pool_name == "rpa" &&
      local.rpa_pool_selector["n8n.io/worker-pool"] == "rpa" &&
      local.rpa_pool_selector["app.kubernetes.io/component"] == "worker-group" &&
      length(regexall("n8n_worker_pools = \\[\\{\n    name         = local.rpa_pool_name\n", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("\n  n8n_reinstall_missing_packages = true\n", file("${path.module}/main.tf"))) == 1
    )
    error_message = "n8n's module gets one worker pool named rpa, whose workers alone may open browser sessions, and reinstalls the node package on every pod."
  }
  assert {
    condition     = module.browser.autoscaling_mode == "keda"
    error_message = "KEDA scales the browser service on the Prometheus the example installs."
  }
}

run "refuses_a_secret_in_n8n_extra_env" {
  command = plan

  variables {
    n8n_extra_env = [{ name = "N8N_SMTP_PASS", value = "x" }]
  }

  expect_failures = [var.n8n_extra_env]
}

run "refuses_a_fractional_shutdown_time" {
  command = plan

  variables {
    n8n_graceful_shutdown_timeout = 90.5
  }

  expect_failures = [var.n8n_graceful_shutdown_timeout]
}

run "refuses_a_machine_subnet_outside_the_vnet" {
  command = plan

  variables {
    machine_subnet_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/other-vnet/subnets/machines"
  }

  expect_failures = [var.machine_subnet_id]
}

# ── Less than the whole shape ────────────────────────────────────────────────
# README, "Less than the whole shape", deletes the control argument (without Windows machines) and then the queue
# argument (the browser service alone) from module "browser". These two runs plan the browser module with exactly the
# arguments that are left, so the module's own checks (KEDA behind the NetworkPolicy, the metrics token, TLS, RPA
# Queue's two replicas) accept each smaller shape. Keep them in step with module "browser" in main.tf.

run "without_windows_machines" {
  command = plan

  module {
    source = "../../modules/k8s-browser"
  }

  variables {
    namespace         = "rpa-browser"
    token_secret_name = "rpa-browser-token"
    image             = { repository = "ghcr.io/example/rpa-browser", tag = "1.63.0" }
    tls_secret_name   = "rpa-browser-tls"
    n8n_pod_selector = {
      "app.kubernetes.io/name"      = "n8n"
      "app.kubernetes.io/instance"  = "n8n"
      "app.kubernetes.io/component" = "worker-group"
      "n8n.io/worker-pool"          = "rpa"
    }
    n8n_namespace_selector = { "kubernetes.io/metadata.name" = "n8n" }
    allowed_egress_cidrs   = ["0.0.0.0/0"]
    egress_except_cidrs    = ["10.0.0.0/16", "10.0.0.0/22", "172.16.0.0/16"]
    autoscaling = {
      min               = 1
      max               = 10
      prometheus_server = "http://kube-prometheus-stack-prometheus.monitoring.svc.cluster.local:9090"
    }
    metrics_from = [{
      namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }
      pod_selector       = { "app.kubernetes.io/name" = "prometheus" }
    }]
    pod_monitor_enabled       = true
    pod_monitor_labels        = { release = "kube-prometheus-stack" }
    pod_monitor_ca_config_map = { name = "rpa-ca" }
    metrics_token_secret_name = "rpa-browser-metrics"
    queue = {
      replicas        = 2
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-database" }
      migrate_url     = { secret_name = "rpa-queue-database", key = "owner-url" }
      database_ca     = { config_map_name = "rpa-queue-database-ca" }
      database_to     = [{ cidr = "10.0.48.0/24" }]
      admin_key       = { secret_name = "rpa-queue", expires = "2027-01-31T18:00:00Z" }
      metrics_token   = { secret_name = "rpa-queue-metrics" }
      service_from = [{
        pod_selector       = { "app.kubernetes.io/name" = "n8n", "app.kubernetes.io/instance" = "n8n", "app.kubernetes.io/component" = "main" }
        namespace_selector = { "kubernetes.io/metadata.name" = "n8n" }
      }]
      admin_from = [{
        namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }
        pod_selector       = { "app.kubernetes.io/name" = "prometheus" }
      }]
      service_monitor = { enabled = true, labels = { release = "kube-prometheus-stack" }, ca_config_map = { name = "rpa-ca" } }
      audit = {
        url      = "https://siem.example.com/rpa-audit"
        hmac_key = { secret_name = "rpa-queue" }
        to       = [{ cidr = "203.0.113.10/32" }]
      }
    }
    n8n_url = "https://n8n.example.com"
  }

  assert {
    condition     = output.control_address == null && output.queue_address == "https://rpa-browser-queue.rpa-browser.svc.cluster.local"
    error_message = "Without the control argument the release has RPA Queue and no RPA Control."
  }
  assert {
    condition     = output.autoscaling_mode == "keda" && output.browser_endpoint == "wss://rpa-browser.rpa-browser.svc.cluster.local:3000/"
    error_message = "The browser service keeps KEDA and TLS."
  }
}

run "the_browser_service_alone" {
  command = plan

  module {
    source = "../../modules/k8s-browser"
  }

  variables {
    namespace         = "rpa-browser"
    token_secret_name = "rpa-browser-token"
    image             = { repository = "ghcr.io/example/rpa-browser", tag = "1.63.0" }
    tls_secret_name   = "rpa-browser-tls"
    n8n_pod_selector = {
      "app.kubernetes.io/name"      = "n8n"
      "app.kubernetes.io/instance"  = "n8n"
      "app.kubernetes.io/component" = "worker-group"
      "n8n.io/worker-pool"          = "rpa"
    }
    n8n_namespace_selector = { "kubernetes.io/metadata.name" = "n8n" }
    allowed_egress_cidrs   = ["0.0.0.0/0"]
    egress_except_cidrs    = ["10.0.0.0/16", "10.0.0.0/22", "172.16.0.0/16"]
    autoscaling = {
      min               = 1
      max               = 10
      prometheus_server = "http://kube-prometheus-stack-prometheus.monitoring.svc.cluster.local:9090"
    }
    metrics_from = [{
      namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }
      pod_selector       = { "app.kubernetes.io/name" = "prometheus" }
    }]
    pod_monitor_enabled       = true
    pod_monitor_labels        = { release = "kube-prometheus-stack" }
    pod_monitor_ca_config_map = { name = "rpa-ca" }
    metrics_token_secret_name = "rpa-browser-metrics"
    n8n_url                   = "https://n8n.example.com"
  }

  assert {
    condition     = output.control_address == null && output.queue_address == null
    error_message = "The browser service alone has neither RPA Queue nor RPA Control."
  }
  assert {
    condition     = output.autoscaling_mode == "keda" && output.browser_endpoint == "wss://rpa-browser.rpa-browser.svc.cluster.local:3000/"
    error_message = "The browser service keeps KEDA and TLS."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).networkPolicy == { enabled = true }
    error_message = "The browser's NetworkPolicy stays on."
  }
}

run "keeps_the_license_key_out_of_state_with_a_secret_ref" {
  command = plan

  variables {
    n8n_license_key            = null
    n8n_license_key_secret_ref = { name = "n8n-license", key = "license-key" }
  }

  assert {
    condition     = var.n8n_license_key == null && var.n8n_license_key_secret_ref.name == "n8n-license"
    error_message = "With the Secret's name and key, the example passes no key to n8n's module."
  }
}

run "refuses_both_a_license_key_and_a_secret_ref" {
  command = plan

  variables {
    n8n_license_key_secret_ref = { name = "n8n-license", key = "license-key" }
  }

  expect_failures = [var.n8n_license_key_secret_ref]
}

run "refuses_no_license_at_all" {
  command = plan

  variables {
    n8n_license_key = null
  }

  expect_failures = [var.n8n_license_key_secret_ref]
}
