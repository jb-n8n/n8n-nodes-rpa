# A plan of the whole example (n8n's module at its pinned version, Prometheus, and the browser module with RPA Queue and
# RPA Control) against mocked AWS, Kubernetes, Helm and time providers. The random provider is real: mocks don't support
# the ephemeral password.
# terraform test fails a run on a failed check block, so this also proves that n8n's module's plan-time checks pass:
# webhook_resources_sized_for_reinstall_missing_packages (the webhook sizing), autoscaling_maxima_fit_node_group_capacity
# (node_max) and graceful_shutdown_fits_grace_period (the shutdown time against the termination grace period).
mock_provider "aws" {
  # The machines' subnets: RPA Control's source ranges and NetworkPolicy peers need a real CIDR.
  mock_data "aws_subnet" {
    defaults = { cidr_block = "10.0.64.0/24" }
  }
}
mock_provider "kubernetes" {}
mock_provider "helm" {}
mock_provider "time" {}

variables {
  aws_region                   = "eu-west-1"
  n8n_domain                   = "n8n.example.com"
  route53_zone_id              = "Z0123456789ABCDEFGHIJ"
  vpc_id                       = "vpc-0123456789abcdef0"
  vpc_cidr_block               = "10.0.0.0/16"
  private_subnet_ids           = ["subnet-0aaaaaaaaaaaaaaa1", "subnet-0aaaaaaaaaaaaaaa2"]
  public_subnet_ids            = ["subnet-0bbbbbbbbbbbbbbb1", "subnet-0bbbbbbbbbbbbbbb2"]
  browser_image                = { repository = "ghcr.io/example/rpa-browser", tag = "1.63.0" }
  browser_allowed_egress_cidrs = ["0.0.0.0/0"]
  n8n_license_key              = "test-license-key"
  rpa_database_cidrs           = ["10.0.48.0/24"]
  admin_key_expires            = "2027-01-31T18:00:00Z"
  audit_url                    = "https://siem.example.com/rpa-audit"
  audit_cidrs                  = ["203.0.113.10/32"]
  control_host                 = "rpa.example.com"
  machine_subnet_ids           = ["subnet-0ccccccccccccccc1"]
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

run "sizes_the_database_for_the_pod_maxima" {
  command = plan

  # 27 pods (main 6, worker 10, webhook 8, rpa pool 3) times 9 connections is 243: above the 184 a db.t3.small can use,
  # below the 443 of a db.t3.medium. The module's own check (db_postgresdb_pool_size_fits_known_max_connections) fails
  # this run if the numbers drift apart. This pins the values the arithmetic in main.tf and the README rests on.
  assert {
    condition = (
      length(regexall("db_instance_class       = \"db.t3.medium\"", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("db_postgresdb_pool_size = 9\n", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("n8n_webhook_hpa_max_replicas = 8\n", file("${path.module}/main.tf"))) == 1 &&
      var.rpa_pool_max_replicas == 3 &&
      (6 + 10 + 8 + var.rpa_pool_max_replicas) * 9 == 243 &&
      243 <= 450 - 7
    )
    error_message = "The example runs db.t3.medium with a pool size of 9, which holds 27 pods times 9 connections."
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
