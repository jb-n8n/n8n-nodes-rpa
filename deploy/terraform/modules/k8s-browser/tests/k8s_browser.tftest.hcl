# terraform test for the k8s-browser module: plan-only runs against a mocked Helm provider, so no cluster is needed.
# The module uses no other provider (it never reads the token Secret: a kubernetes_secret data source would copy the
# token into state), so only helm is mocked.
#
# Assertions read the release values by decoding helm_release.this.values[0], the YAML the module passes to the chart.
# The module builds that YAML with yamlencode, so plan knows it in full and the assertions can compare nested maps,
# lists and numbers with their real types. Helm provider 3 `set` entries would be a set of string name/value pairs,
# which mocks can plan too but which lose types and need escaping for selector keys with dots.

mock_provider "helm" {}

variables {
  namespace         = "automation"
  token_secret_name = "rpa-browser-token"
  image = {
    repository = "ghcr.io/example/rpa-browser"
    tag        = "1.63.0"
  }
  n8n_pod_selector = {
    "app.kubernetes.io/name"      = "n8n"
    "app.kubernetes.io/component" = "worker"
  }
  allowed_egress_cidrs = ["0.0.0.0/0"]
  egress_except_cidrs  = ["10.0.0.0/8", "172.16.0.0/12"]
}

run "renders_the_release_with_the_chart_values" {
  command = plan

  variables {
    sessions_per_replica = 6
    drain_seconds        = 900
    require_policy       = true
    autoscaling = {
      mode              = "keda"
      min               = 2
      max               = 12
      target            = 0.6
      prometheus_server = "http://prometheus-operated.monitoring.svc:9090"
      authentication_ref = {
        name = "keda-amp"
        kind = "ClusterTriggerAuthentication"
      }
      prometheus_extra_metadata = { awsRegion = "eu-west-1" }
    }
    n8n_namespace_selector = { "kubernetes.io/metadata.name" = "n8n" }
    metrics_from = [{
      namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }
      pod_selector       = { "app.kubernetes.io/name" = "prometheus" }
    }]
    pod_monitor_enabled       = true
    pod_monitor_labels        = { release = "kube-prometheus-stack" }
    metrics_token_secret_name = "rpa-browser-metrics"
    egress_fqdns              = ["portal.example.com", "*.example.org"]
    dns_ip_blocks             = ["169.254.20.10/32"]
  }

  assert {
    condition     = helm_release.this.name == "rpa-browser" && helm_release.this.namespace == "automation"
    error_message = "The release is rpa-browser in the given namespace."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).sessionsPerReplica == 6
    error_message = "sessions_per_replica maps to sessionsPerReplica."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).drainSeconds == 900
    error_message = "drain_seconds maps to drainSeconds."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).requirePolicy == true
    error_message = "require_policy maps to requirePolicy."
  }
  assert {
    condition = yamldecode(helm_release.this.values[0]).autoscaling == {
      mode              = "keda"
      min               = 2
      max               = 12
      targetUtilization = 0.6
      cpuTargetPercent  = 70
      prometheus = {
        serverAddress     = "http://prometheus-operated.monitoring.svc:9090"
        authenticationRef = { name = "keda-amp", kind = "ClusterTriggerAuthentication" }
        extraMetadata     = { awsRegion = "eu-west-1" }
      }
    }
    error_message = "The autoscaling object maps to the chart's autoscaling values, authenticationRef as {name, kind}."
  }
  assert {
    condition = yamldecode(helm_release.this.values[0]).n8n == {
      podSelector       = { "app.kubernetes.io/name" = "n8n", "app.kubernetes.io/component" = "worker" }
      namespaceSelector = { "kubernetes.io/metadata.name" = "n8n" }
    }
    error_message = "The n8n selectors map to n8n.podSelector and n8n.namespaceSelector."
  }
  assert {
    condition = yamldecode(helm_release.this.values[0]).metrics == {
      token = { existingSecret = "rpa-browser-metrics", key = "metrics-token" }
      from = [{
        namespaceSelector = { matchLabels = { "kubernetes.io/metadata.name" = "monitoring" } }
        podSelector       = { matchLabels = { "app.kubernetes.io/name" = "prometheus" } }
      }]
      podMonitor = { enabled = true, labels = { release = "kube-prometheus-stack" } }
    }
    error_message = "metrics_from becomes NetworkPolicy peers with matchLabels; the metrics token Secret and the PodMonitor settings pass through."
  }
  assert {
    condition = yamldecode(helm_release.this.values[0]).egress == {
      allowedCIDRs = ["0.0.0.0/0"]
      exceptCIDRs  = ["10.0.0.0/8", "172.16.0.0/12"]
      fqdns        = ["portal.example.com", "*.example.org"]
      dns          = { ipBlocks = ["169.254.20.10/32"] }
    }
    error_message = "The egress lists map to egress.allowedCIDRs, egress.exceptCIDRs, egress.fqdns and egress.dns.ipBlocks."
  }
  assert {
    condition = yamldecode(helm_release.this.values[0]).image == {
      repository = "ghcr.io/example/rpa-browser"
      tag        = "1.63.0"
      digest     = ""
    }
    error_message = "The image maps to image.repository, image.tag and image.digest."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).networkPolicy == { enabled = true }
    error_message = "The NetworkPolicy is on by default."
  }
}

run "every_value_name_exists_in_the_chart" {
  command = plan

  variables {
    autoscaling = {
      prometheus_server  = "http://prometheus:9090"
      authentication_ref = { name = "keda-amp" }
    }
    metrics_from              = [{ pod_selector = { "app.kubernetes.io/name" = "prometheus" } }]
    metrics_token_secret_name = "rpa-browser-metrics"
    resources                 = { requests = { cpu = "1", memory = "2Gi" } }
  }

  # The chart's schema refuses unknown keys, so a misspelt value name fails at apply. This catches it at plan: every key
  # the module writes, two levels deep (three under autoscaling.prometheus), is a property in values.schema.json.
  # Deeper keys (egress.dns.ipBlocks, metrics.podMonitor.*) are covered by tests/chart.sh, whose helm template applies
  # the whole schema.
  assert {
    condition = alltrue(flatten([
      for k, v in yamldecode(helm_release.this.values[0]) : concat(
        [contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties), k)],
        [
          for sk in(can(keys(v)) ? keys(v) : []) :
          can(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties[k].properties)
          ? contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties[k].properties), sk)
          : true
        ]
      )
    ]))
    error_message = "A value name the module writes is not in the chart's values.schema.json."
  }
  assert {
    condition = alltrue([
      for k in keys(yamldecode(helm_release.this.values[0]).autoscaling.prometheus) :
      contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties.autoscaling.properties.prometheus.properties), k)
    ])
    error_message = "An autoscaling.prometheus key the module writes is not in the chart's schema."
  }
  assert {
    condition = yamldecode(helm_release.this.values[0]).autoscaling.prometheus.authenticationRef == {
      name = "keda-amp"
      kind = "TriggerAuthentication"
    }
    error_message = "authentication_ref.kind defaults to TriggerAuthentication."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).resources == { requests = { cpu = "1", memory = "2Gi" } }
    error_message = "resources pass through to the chart."
  }
}

run "defaults_follow_the_plan" {
  command = plan

  assert {
    condition     = yamldecode(helm_release.this.values[0]).sessionsPerReplica == 4 && yamldecode(helm_release.this.values[0]).drainSeconds == 600
    error_message = "4 sessions per replica and 600 s of drain by default."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).requirePolicy == false
    error_message = "The gate takes a session without a policy hash by default."
  }
  assert {
    condition = yamldecode(helm_release.this.values[0]).autoscaling == {
      mode              = ""
      min               = 1
      max               = 10
      targetUtilization = 0.7
      cpuTargetPercent  = 70
      prometheus        = { serverAddress = "", authenticationRef = {}, extraMetadata = {} }
    }
    error_message = "Autoscaling defaults: the chart picks the mode, 1-10 pods, utilisation 0.7."
  }
  assert {
    condition     = !contains(keys(yamldecode(helm_release.this.values[0])), "resources")
    error_message = "Without resources the chart's own defaults apply (hpa-cpu needs its CPU request)."
  }
  assert {
    condition     = endswith(helm_release.this.chart, "/helm/rpa-browser") && fileexists("${helm_release.this.chart}/Chart.yaml")
    error_message = "The chart defaults to the in-repo deploy/helm/rpa-browser."
  }
  assert {
    # version is provider-computed when unset, so plan can't compare it; the module passes null (see main.tf).
    condition     = helm_release.this.repository == null
    error_message = "The in-repo chart needs no repository."
  }
  assert {
    condition     = can(regex("^[0-9a-f]{40}$", yamldecode(helm_release.this.values[0]).global.rpaChartDigest))
    error_message = "A local chart puts its content digest in global.rpaChartDigest, so a chart change is a values change and deploys."
  }
  assert {
    condition     = helm_release.this.wait == true && helm_release.this.timeout == 600
    error_message = "The release waits for the rollout, 600 s by default."
  }
  assert {
    condition     = output.autoscaling_mode == "hpa-cpu"
    error_message = "Without a Prometheus address the chart scales on CPU."
  }
}

run "mode_none_runs_min_replicas" {
  command = plan

  variables {
    autoscaling            = { mode = "none", min = 3 }
    network_policy_enabled = false
    n8n_pod_selector       = {}
  }

  assert {
    condition     = yamldecode(helm_release.this.values[0]).replicas == 3 && yamldecode(helm_release.this.values[0]).autoscaling.mode == "none"
    error_message = "With mode none the chart runs autoscaling.min pods."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).networkPolicy == { enabled = false }
    error_message = "network_policy_enabled = false turns the NetworkPolicy off."
  }
}

run "a_chart_repository_replaces_the_path" {
  command = plan

  variables {
    chart_repository = "oci://ghcr.io/example/charts"
    chart_version    = "0.1.0"
    image = {
      repository = "ghcr.io/example/rpa-browser"
      digest     = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }
  }

  assert {
    condition     = helm_release.this.chart == "rpa-browser" && helm_release.this.repository == "oci://ghcr.io/example/charts" && helm_release.this.version == "0.1.0"
    error_message = "With chart_repository the release installs rpa-browser at chart_version from it."
  }
  assert {
    condition     = !contains(keys(yamldecode(helm_release.this.values[0])), "global")
    error_message = "A repository chart is pinned by chart_version, so no content digest is written."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).image.digest == "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" && yamldecode(helm_release.this.values[0]).image.tag == ""
    error_message = "A digest without a tag passes through."
  }
}

run "the_endpoint_output_uses_the_service_dns_name" {
  command = plan

  variables {
    release_name = "browsers"
  }

  assert {
    condition     = output.browser_endpoint == "ws://browsers.automation.svc.cluster.local:3000/"
    error_message = "The endpoint is the Service DNS name, ws://<release>.<namespace>.svc.cluster.local:3000/."
  }
  assert {
    condition = output.n8n_settings.rpa_browser_credential == {
      mode         = "playwright"
      endpoint     = "ws://browsers.automation.svc.cluster.local:3000/"
      token_secret = "automation/rpa-browser-token"
    }
    error_message = "The RPA Browser credential settings: Browser Server mode (stored value playwright), the endpoint, and the token's Secret reference."
  }
  assert {
    condition     = output.n8n_settings.executions_mode == "queue" && output.n8n_settings.node_package == "n8n-nodes-rpa"
    error_message = "n8n runs in queue mode with the n8n-nodes-rpa package."
  }
  assert {
    condition     = length(output.n8n_settings.notes) > 0
    error_message = "n8n_settings carries notes."
  }
  assert {
    condition     = output.configure_command == "npx 'n8n-nodes-rpa@<version>' setup --url '<n8n URL>' --browser-url 'ws://browsers.automation.svc.cluster.local:3000/'"
    error_message = "configure_command runs the setup command with the endpoint."
  }
}

run "without_tls_nothing_of_it_reaches_the_chart" {
  command = plan

  variables {
    pod_monitor_enabled       = true
    metrics_token_secret_name = "rpa-browser-metrics"
  }

  assert {
    condition     = !contains(keys(yamldecode(helm_release.this.values[0])), "tls")
    error_message = "Without tls_secret_name the chart gets no tls value, so it renders as before."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).metrics.podMonitor == { enabled = true, labels = {} }
    error_message = "Without pod_monitor_ca_config_map the PodMonitor values are as before."
  }
  assert {
    condition     = startswith(output.browser_endpoint, "ws://") && !anytrue([for n in output.n8n_settings.notes : strcontains(n, "serves TLS")])
    error_message = "Without tls_secret_name the endpoint is ws:// and the notes say nothing of TLS."
  }
}

run "tls_gives_the_gate_a_certificate_and_the_outputs_say_wss" {
  command = plan

  variables {
    release_name              = "browsers"
    tls_secret_name           = "rpa-browser-tls"
    pod_monitor_enabled       = true
    metrics_token_secret_name = "rpa-browser-metrics"
    pod_monitor_ca_config_map = { name = "rpa-ca" }
  }

  assert {
    condition     = yamldecode(helm_release.this.values[0]).tls == { existingSecret = "rpa-browser-tls" }
    error_message = "tls_secret_name reaches the chart as tls.existingSecret, with the chart's default keys."
  }
  assert {
    condition = (
      contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties.tls.properties), "existingSecret") &&
      contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties.metrics.properties.podMonitor.properties), "caConfigMap")
    )
    error_message = "tls.existingSecret and metrics.podMonitor.caConfigMap are value names of the chart's schema."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).metrics.podMonitor.caConfigMap == { name = "rpa-ca", key = "ca.crt" }
    error_message = "pod_monitor_ca_config_map reaches the chart as metrics.podMonitor.caConfigMap, key ca.crt by default."
  }
  assert {
    condition     = output.browser_endpoint == "wss://browsers.automation.svc.cluster.local:3000/"
    error_message = "With tls_secret_name the endpoint is wss://."
  }
  assert {
    condition     = output.n8n_settings.rpa_browser_credential.endpoint == "wss://browsers.automation.svc.cluster.local:3000/"
    error_message = "The credential settings carry the wss:// endpoint."
  }
  assert {
    condition     = output.configure_command == "npx 'n8n-nodes-rpa@<version>' setup --url '<n8n URL>' --browser-url 'wss://browsers.automation.svc.cluster.local:3000/'"
    error_message = "configure_command gives the wss:// endpoint."
  }
  assert {
    condition     = anytrue([for n in output.n8n_settings.notes : strcontains(n, "automation/rpa-browser-tls") && strcontains(n, "browsers.automation.svc.cluster.local") && strcontains(n, "--browser-fingerprint")])
    error_message = "The notes name the certificate's Secret, the name it should carry, and the fingerprint option."
  }
}

run "refuses_the_token_secret_as_the_tls_secret" {
  command = plan

  variables {
    tls_secret_name           = "rpa-browser-token"
    metrics_token_secret_name = "rpa-browser-metrics"
  }

  expect_failures = [var.tls_secret_name]
}

run "refuses_the_metrics_secret_as_the_tls_secret" {
  command = plan

  variables {
    tls_secret_name           = "rpa-browser-metrics"
    metrics_token_secret_name = "rpa-browser-metrics"
  }

  expect_failures = [var.tls_secret_name]
}

run "node_package_and_n8n_url_overrides" {
  command = plan

  variables {
    node_package_name = "@acme/n8n-nodes-rpa"
    n8n_url           = "https://n8n.example.com"
  }

  assert {
    condition     = output.n8n_settings.node_package == "@acme/n8n-nodes-rpa"
    error_message = "node_package_name overrides the package name."
  }
  assert {
    condition     = output.configure_command == "npx '@acme/n8n-nodes-rpa@<version>' setup --url 'https://n8n.example.com' --browser-url 'ws://rpa-browser.automation.svc.cluster.local:3000/'"
    error_message = "node_package_name and n8n_url go into configure_command."
  }
}

run "no_output_contains_a_token_value" {
  command = plan

  # The module never takes the token, so there is no value to leak: these checks pin that shape.
  assert {
    condition     = yamldecode(helm_release.this.values[0]).token == { existingSecret = "rpa-browser-token", key = "token" }
    error_message = "The chart gets only the Secret's name and key, never a token."
  }
  assert {
    condition     = try(length(helm_release.this.set_sensitive), 0) == 0 && try(length(helm_release.this.set), 0) == 0
    error_message = "No set or set_sensitive entries: nothing outside the values YAML reaches the chart."
  }
  assert {
    condition     = output.n8n_settings.rpa_browser_credential.token_secret == "automation/rpa-browser-token"
    error_message = "The credential output names the Secret, never its content."
  }
  assert {
    # Both secrets are exported in the shell beforehand (the notes show how); the command never names them, not even as
    # placeholders to fill in, so neither value ever lands on a command line or in shell history.
    condition     = !strcontains(output.configure_command, "N8N_API_KEY") && !strcontains(output.configure_command, "RPA_BROWSER_TOKEN") && startswith(output.configure_command, "npx 'n8n-nodes-rpa@<version>' setup ")
    error_message = "configure_command assumes N8N_API_KEY and RPA_BROWSER_TOKEN are exported and never inlines them."
  }
  assert {
    condition     = anytrue([for n in output.n8n_settings.notes : strcontains(n, "read -rs N8N_API_KEY && export N8N_API_KEY") && strcontains(n, "--project-id")])
    error_message = "The notes export the API key without echoing it and name the optional --project-id."
  }
  assert {
    condition = alltrue([
      for m in regexall("variable \"([a-z0-9_]+)\"", file("${path.module}/variables.tf")) :
      !can(regex("token|password|secret|api_key", m[0])) || contains(["token_secret_name", "token_secret_key", "metrics_token_secret_name", "metrics_token_secret_key", "tls_secret_name"], m[0])
    ])
    error_message = "No variable may carry a token, password, secret or API key value; only token_secret_name, token_secret_key, metrics_token_secret_name, metrics_token_secret_key and tls_secret_name name Secrets."
  }
  assert {
    condition     = !can(regex("kubernetes_secret|random_password|random_string|ephemeral", file("${path.module}/main.tf")))
    error_message = "The module neither reads nor creates the token Secret."
  }
}

run "refuses_an_image_without_tag_or_digest" {
  command = plan
  variables {
    image = { repository = "ghcr.io/example/rpa-browser" }
  }
  expect_failures = [var.image]
}

run "refuses_an_empty_token_secret_name" {
  command = plan
  variables {
    token_secret_name = ""
  }
  expect_failures = [var.token_secret_name]
}

run "refuses_an_empty_n8n_selector_with_the_network_policy_on" {
  command = plan
  variables {
    n8n_pod_selector = {}
  }
  expect_failures = [var.n8n_pod_selector]
}

run "refuses_keda_without_a_prometheus_server" {
  command = plan
  variables {
    autoscaling               = { mode = "keda" }
    metrics_token_secret_name = "rpa-browser-metrics"
  }
  expect_failures = [var.autoscaling]
}

run "refuses_a_malformed_cidr" {
  command = plan
  variables {
    allowed_egress_cidrs = ["10.0.0.0/33"]
  }
  expect_failures = [var.allowed_egress_cidrs]
}

run "refuses_a_repository_without_a_chart_version" {
  command = plan
  variables {
    chart_repository = "oci://ghcr.io/example/charts"
  }
  expect_failures = [var.chart_version]
}

run "refuses_a_release_name_that_is_not_a_dns_label" {
  command = plan
  variables {
    release_name = "RPA_Browser"
  }
  expect_failures = [var.release_name]
}

run "refuses_a_zero_drain" {
  command = plan
  variables {
    drain_seconds = 0
  }
  expect_failures = [var.drain_seconds]
}

run "refuses_keda_without_metrics_peers_behind_the_network_policy" {
  command = plan
  variables {
    autoscaling               = { prometheus_server = "http://prometheus:9090" }
    metrics_token_secret_name = "rpa-browser-metrics"
  }
  expect_failures = [var.metrics_from]
}

run "keda_without_the_network_policy_needs_no_metrics_peers" {
  command = plan
  variables {
    autoscaling               = { prometheus_server = "http://prometheus:9090" }
    network_policy_enabled    = false
    metrics_token_secret_name = "rpa-browser-metrics"
  }
  assert {
    condition     = output.autoscaling_mode == "keda" && yamldecode(helm_release.this.values[0]).metrics.from == []
    error_message = "Without the NetworkPolicy, KEDA needs no metrics peers."
  }
}

run "no_metrics_token_by_default" {
  command = plan
  assert {
    condition     = yamldecode(helm_release.this.values[0]).metrics.token == { existingSecret = "", key = "metrics-token" }
    error_message = "Without metrics_token_secret_name the chart gets no metrics token Secret, so the gate opens no metrics port."
  }
}

run "refuses_a_pod_monitor_without_a_metrics_token" {
  command = plan
  variables {
    metrics_from        = [{ pod_selector = { "app.kubernetes.io/name" = "prometheus" } }]
    pod_monitor_enabled = true
  }
  expect_failures = [var.metrics_token_secret_name]
}

run "refuses_keda_without_a_metrics_token" {
  command = plan
  variables {
    autoscaling  = { prometheus_server = "http://prometheus:9090" }
    metrics_from = [{ pod_selector = { "app.kubernetes.io/name" = "prometheus" } }]
  }
  expect_failures = [var.metrics_token_secret_name]
}

run "refuses_the_gate_token_secret_as_the_metrics_token_secret" {
  command = plan
  variables {
    metrics_token_secret_name = "rpa-browser-token"
  }
  expect_failures = [var.metrics_token_secret_name]
}

run "refuses_an_empty_metrics_from_selector" {
  command = plan
  variables {
    metrics_from = [{ pod_selector = {} }]
  }
  expect_failures = [var.metrics_from]
}

run "refuses_min_above_max" {
  command = plan
  variables {
    autoscaling = { min = 5, max = 2 }
  }
  expect_failures = [var.autoscaling]
}

run "refuses_a_malformed_dns_ip_block" {
  command = plan
  variables {
    dns_ip_blocks = ["169.254.20.10"]
  }
  expect_failures = [var.dns_ip_blocks]
}

run "refuses_an_fqdn_the_chart_refuses" {
  command = plan
  variables {
    egress_fqdns = ["*.com"]
  }
  expect_failures = [var.egress_fqdns]
}

run "the_chart_digest_follows_the_chart_content" {
  command = plan
  variables {
    chart_path = "./tests/fixtures/chart-a"
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).global.rpaChartDigest == sha1(join("\n", ["Chart.yaml:${filesha1("./tests/fixtures/chart-a/Chart.yaml")}", "templates/a.yaml:${filesha1("./tests/fixtures/chart-a/templates/a.yaml")}"]))
    error_message = "The digest covers every packaged file by name and content, and skips tests/ (the chart's .helmignore)."
  }
}

run "the_token_recipe_escapes_dots_in_the_key" {
  command = plan
  variables {
    token_secret_key = "gate.token"
  }
  assert {
    condition     = anytrue([for n in output.n8n_settings.notes : strcontains(n, "jsonpath='{.data.gate\\.token}'")])
    error_message = "kubectl's jsonpath needs the dots in the key escaped."
  }
  assert {
    condition     = anytrue([for n in output.n8n_settings.notes : strcontains(n, "export RPA_BROWSER_TOKEN=\"$(kubectl -n automation get secret rpa-browser-token")])
    error_message = "The notes export the token from the Secret instead of having it pasted."
  }
}

run "refuses_extra_values_that_override_module_inputs" {
  command = plan
  variables {
    extra_values = ["nodeSelector:\n  kubernetes.io/arch: amd64\n", "egress:\n  allowedCIDRs: [10.0.0.0/8]\n"]
  }
  expect_failures = [var.extra_values]
}

run "refuses_extra_values_that_set_tls" {
  command = plan
  variables {
    extra_values = ["tls:\n  existingSecret: rpa-browser-tls\n"]
  }
  expect_failures = [var.extra_values]
}

run "refuses_extra_values_that_rename_the_release" {
  command = plan
  variables {
    extra_values = ["fullnameOverride: other\n"]
  }
  expect_failures = [var.extra_values]
}

run "refuses_extra_values_that_are_not_a_map" {
  command = plan
  variables {
    extra_values = ["- a\n- b\n"]
  }
  expect_failures = [var.extra_values]
}

run "refuses_fractional_replica_counts" {
  command = plan
  variables {
    autoscaling = { min = 1.5 }
  }
  expect_failures = [var.autoscaling]
}

run "refuses_a_fractional_cpu_target" {
  command = plan
  variables {
    autoscaling = { cpu_target_percent = 70.5 }
  }
  expect_failures = [var.autoscaling]
}

# RPA Control (the chart's control section). Off unless control is set, so a release that runs only the browser service
# keeps its values.
run "control_is_off_by_default" {
  command = plan

  assert {
    condition     = !contains(keys(yamldecode(helm_release.this.values[0])), "control")
    error_message = "Without control the module writes no control values: the chart's default (off) applies."
  }
  assert {
    condition     = output.control_address == null
    error_message = "No RPA Control address without control."
  }
}

run "control_maps_to_the_chart_values" {
  command = plan

  variables {
    control = {
      image                = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts         = ["rpa.example.com", "rpa.example.com:8443"]
      tls_secret_name      = "rpa-control-tls"
      database_url         = { secret_name = "rpa-control-db-app" }
      database_ca          = { config_map_name = "rpa-control-db-ca" }
      migrate_url          = { secret_name = "rpa-control-db-owner", key = "owner-url" }
      admin_key            = { secret_name = "rpa-control-admin-key", expires = "2027-01-31T00:00:00Z" }
      metrics_token        = { secret_name = "rpa-control-metrics" }
      service_type         = "LoadBalancer"
      service_from         = [{ cidr = "198.51.100.0/24" }]
      admin_from           = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }, pod_selector = { "app.kubernetes.io/name" = "prometheus" } }]
      database_to          = [{ cidr = "10.20.0.0/24" }]
      service_monitor      = { enabled = true, labels = { release = "kube-prometheus-stack" } }
      approve_new_machines = true
    }
  }

  assert {
    condition = yamldecode(helm_release.this.values[0]).control == {
      enabled        = true
      image          = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0", digest = "" }
      replicas       = 1
      publicHosts    = ["rpa.example.com", "rpa.example.com:8443"]
      tls            = { mode = "pod", existingSecret = "rpa-control-tls" }
      trustedProxies = []
      database = {
        urlSecret        = { name = "rpa-control-db-app", key = "url" }
        caConfigMap      = { name = "rpa-control-db-ca", key = "ca.crt" }
        poolMax          = 10
        allowNewerSchema = false
        migrate          = { enabled = true, urlSecret = { name = "rpa-control-db-owner", key = "owner-url" } }
      }
      adminKey           = { existingSecret = "rpa-control-admin-key", key = "admin-key", expires = "2027-01-31T00:00:00Z" }
      metricsToken       = { existingSecret = "rpa-control-metrics", key = "metrics-token" }
      approveNewMachines = true
      requirePolicy      = false
      service            = { type = "LoadBalancer", annotations = {}, loadBalancerSourceRanges = [] }
      ingress            = { enabled = false, className = "", annotations = {}, tlsSecretName = "" }
      networkPolicy = {
        service  = { from = [{ ipBlock = { cidr = "198.51.100.0/24" } }] }
        admin    = { from = [{ namespaceSelector = { matchLabels = { "kubernetes.io/metadata.name" = "monitoring" } }, podSelector = { matchLabels = { "app.kubernetes.io/name" = "prometheus" } } }] }
        database = { to = [{ ipBlock = { cidr = "10.20.0.0/24" } }], port = 5432 }
      }
      serviceMonitor = { enabled = true, interval = "30s", labels = { release = "kube-prometheus-stack" } }
    }
    error_message = "control maps to the chart's control values: secrets by name and key only, peers as NetworkPolicy peers."
  }
  assert {
    condition     = output.control_address == "https://rpa.example.com"
    error_message = "The one address is https:// and the first public host."
  }
  assert {
    condition = alltrue([
      for k in keys(yamldecode(helm_release.this.values[0]).control) :
      contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties.control.properties), k)
    ])
    error_message = "A control value name the module writes is not in the chart's schema."
  }
}

run "control_with_tls_at_an_ingress" {
  command = plan

  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", digest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" }
      public_hosts    = ["rpa.example.com"]
      tls_mode        = "proxy"
      trusted_proxies = ["10.42.7.0/28"]
      ingress         = { class_name = "nginx", tls_secret_name = "rpa-control-tls" }
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ namespace_selector = { "kubernetes.io/metadata.name" = "ingress-nginx" } }]
      database_to     = [{ pod_selector = { app = "rpa-control-db" } }]
    }
  }

  assert {
    condition = (
      yamldecode(helm_release.this.values[0]).control.tls == { mode = "proxy", existingSecret = "" } &&
      yamldecode(helm_release.this.values[0]).control.trustedProxies == ["10.42.7.0/28"] &&
      yamldecode(helm_release.this.values[0]).control.ingress == { enabled = true, className = "nginx", annotations = {}, tlsSecretName = "rpa-control-tls" } &&
      yamldecode(helm_release.this.values[0]).control.database.migrate == { enabled = false, urlSecret = { name = "", key = "url" } } &&
      yamldecode(helm_release.this.values[0]).control.adminKey == { existingSecret = "", key = "admin-key", expires = "" } &&
      yamldecode(helm_release.this.values[0]).control.metricsToken == { existingSecret = "", key = "metrics-token" }
    )
    error_message = "TLS at the ingress: trusted proxies, the Ingress, no migration Job, no admin key, no metrics token."
  }
}

run "control_takes_the_browser_tag_and_the_source_ranges_when_not_given" {
  command = plan

  variables {
    control = {
      public_hosts                = ["rpa.example.com"]
      tls_secret_name             = "rpa-control-tls"
      database_url                = { secret_name = "rpa-control-db" }
      migrate                     = false
      service_type                = "LoadBalancer"
      load_balancer_source_ranges = ["198.51.100.0/24"]
      database_to                 = [{ cidr = "10.20.0.0/24" }]
    }
  }

  assert {
    condition = (
      yamldecode(helm_release.this.values[0]).control.image == { repository = "ghcr.io/jb-n8n/rpa-control", tag = "", digest = "" } &&
      yamldecode(helm_release.this.values[0]).control.networkPolicy.service == { from = [] }
    )
    error_message = "Without control.image and service_from the module writes empty values: the chart takes image.tag and the load balancer's source ranges."
  }
}

run "refuses_control_without_service_from_where_the_source_ranges_do_not_serve" {
  command = plan
  variables {
    control = {
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_type    = "ClusterIP"
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_without_an_image_tag_when_the_browser_has_none" {
  command = plan
  variables {
    image = { repository = "ghcr.io/example/rpa-browser", digest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" }
    control = {
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }
  expect_failures = [var.control]
}

run "control_audit_maps_to_the_chart_values" {
  command = plan

  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      audit = {
        url           = "https://siem.example.com:8443/rpa-audit"
        hmac_key      = { secret_name = "rpa-control-audit" }
        authorization = { secret_name = "rpa-control-audit" }
        ca            = { config_map_name = "rpa-control-audit-ca" }
        to            = [{ cidr = "192.0.2.10/32" }]
      }
    }
  }

  assert {
    condition = (
      yamldecode(helm_release.this.values[0]).control.audit == {
        url                 = "https://siem.example.com:8443/rpa-audit"
        hmacKeySecret       = { name = "rpa-control-audit", key = "hmac-key" }
        authorizationSecret = { name = "rpa-control-audit", key = "authorization" }
        caConfigMap         = { name = "rpa-control-audit-ca", key = "ca.crt" }
      } &&
      yamldecode(helm_release.this.values[0]).control.networkPolicy.audit == { to = [{ ipBlock = { cidr = "192.0.2.10/32" } }] }
    )
    error_message = "control.audit maps to the chart's audit values: the key and the Authorization value by Secret name and key only, the collector as a NetworkPolicy peer."
  }
  assert {
    condition = alltrue([
      for k in keys(yamldecode(helm_release.this.values[0]).control.audit) :
      contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties.control.properties.audit.properties), k)
    ])
    error_message = "An audit value name the module writes is not in the chart's schema."
  }
}

run "control_without_audit_writes_no_audit_values" {
  command = plan

  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }

  assert {
    condition = (
      !contains(keys(yamldecode(helm_release.this.values[0]).control), "audit") &&
      !contains(keys(yamldecode(helm_release.this.values[0]).control.networkPolicy), "audit")
    )
    error_message = "Without control.audit the module writes no audit values: the chart's default (no delivery) applies."
  }
  assert {
    condition     = !contains(keys(yamldecode(helm_release.this.values[0]).control), "console")
    error_message = "Without control.console the module writes no console values: the chart's default (the console off) applies."
  }
}

run "control_audit_without_authorization_writes_none" {
  command = plan

  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      audit           = { url = "https://siem.example.com/rpa-audit", hmac_key = { secret_name = "rpa-control-audit" }, to = [{ cidr = "192.0.2.10/32" }] }
    }
  }

  assert {
    condition     = !contains(keys(yamldecode(helm_release.this.values[0]).control.audit), "authorizationSecret")
    error_message = "Without control.audit.authorization the module writes no authorizationSecret: no Authorization header is sent."
  }
}

run "refuses_control_audit_authorization_without_its_secret" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      audit = {
        url           = "https://siem.example.com/rpa-audit"
        hmac_key      = { secret_name = "rpa-control-audit" }
        authorization = { secret_name = "" }
        to            = [{ cidr = "192.0.2.10/32" }]
      }
    }
  }
  expect_failures = [var.control]
}

run "control_console_passes_the_chart_values_through" {
  command = plan

  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "ingress-nginx" } }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      console = {
        issuer               = "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0"
        client_id            = "11111111-1111-1111-1111-111111111111"
        client_secret        = { secret_name = "rpa-console-oidc" }
        url                  = "https://rpa-admin.example.com"
        role_map             = "admin=g1,viewer=g2"
        identity_provider_to = [{ cidr = "203.0.113.0/24" }]
      }
    }
  }

  assert {
    condition = yamldecode(helm_release.this.values[0]).control.console == {
      issuer             = "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0"
      clientId           = "11111111-1111-1111-1111-111111111111"
      clientSecret       = { existingSecret = "rpa-console-oidc", key = "client-secret" }
      url                = "https://rpa-admin.example.com"
      rolesClaim         = ""
      roleMap            = "admin=g1,viewer=g2"
      caConfigMap        = { name = "", key = "ca.crt" }
      identityProviderTo = [{ ipBlock = { cidr = "203.0.113.0/24" } }]
    }
    error_message = "control.console maps to the chart's console values as they are: the client secret by Secret name and key only, the provider as a NetworkPolicy peer."
  }
  assert {
    condition = alltrue([
      for k in keys(yamldecode(helm_release.this.values[0]).control.console) :
      contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties.control.properties.console.properties), k)
    ])
    error_message = "A console value name the module writes is not in the chart's schema."
  }
}

run "refuses_control_audit_without_its_key" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      audit           = { url = "https://siem.example.com/rpa-audit", hmac_key = { secret_name = "" }, to = [{ cidr = "192.0.2.10/32" }] }
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_audit_over_plain_http" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      audit           = { url = "http://siem.example.com/rpa-audit", hmac_key = { secret_name = "rpa-control-audit" }, to = [{ cidr = "192.0.2.10/32" }] }
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_audit_without_the_collector_behind_the_network_policy" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      audit           = { url = "https://siem.example.com/rpa-audit", hmac_key = { secret_name = "rpa-control-audit" } }
    }
  }
  expect_failures = [var.control]
}

run "control_tls_at_an_ingress_trusts_no_proxy_by_default" {
  command = plan

  variables {
    control = {
      image        = { tag = "0.3.0" }
      public_hosts = ["rpa.example.com"]
      tls_mode     = "proxy"
      ingress      = {}
      database_url = { secret_name = "rpa-control-db" }
      migrate      = false
      service_from = [{ namespace_selector = { "kubernetes.io/metadata.name" = "ingress-nginx" } }]
      database_to  = [{ cidr = "10.20.0.0/24" }]
    }
  }

  assert {
    condition     = yamldecode(helm_release.this.values[0]).control.trustedProxies == []
    error_message = "TLS at the ingress trusts no proxy unless trusted_proxies names it."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).control.image.repository == "ghcr.io/jb-n8n/rpa-control"
    error_message = "The image repository defaults to the published rpa-control image."
  }
}

run "refuses_control_tls_in_the_pod_without_a_certificate" {
  command = plan
  variables {
    control = {
      image        = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts = ["rpa.example.com"]
      database_url = { secret_name = "rpa-control-db" }
      migrate      = false
      service_from = [{ cidr = "198.51.100.0/24" }]
      database_to  = [{ cidr = "10.20.0.0/24" }]
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_trusted_proxies_with_tls_in_the_pod" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      trusted_proxies = ["10.0.0.0/8"]
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_migrations_without_the_owner_role" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_an_admin_key_without_expiry" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      admin_key       = { secret_name = "rpa-control-admin-key" }
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_a_service_monitor_without_the_metrics_token" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      service_monitor = { enabled = true }
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_an_address_range_on_the_admin_listener" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      admin_from      = [{ cidr = "10.0.0.0/8" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_without_network_peers_behind_the_network_policy" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
    }
  }
  expect_failures = [var.control]
}

run "control_with_two_replicas" {
  command = plan
  variables {
    control = {
      replicas        = 2
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }

  assert {
    condition     = yamldecode(helm_release.this.values[0]).control.replicas == 2 && yamldecode(helm_release.this.values[0]).networkPolicy.enabled == true
    error_message = "control.replicas 2 reaches the chart, behind the NetworkPolicy."
  }
}

run "refuses_three_control_replicas" {
  command = plan
  variables {
    control = {
      replicas        = 3
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }
  expect_failures = [var.control]
}

run "refuses_two_control_replicas_without_the_network_policy" {
  command = plan
  variables {
    network_policy_enabled = false
    control = {
      replicas        = 2
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
    }
  }
  expect_failures = [var.control]
}

run "refuses_control_a_url_as_public_host" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["https://rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
  }
  expect_failures = [var.control]
}

run "refuses_extra_values_that_set_control" {
  command = plan
  variables {
    extra_values = ["control:\n  enabled: true\n"]
  }
  expect_failures = [var.extra_values]
}

# RPA Queue (the chart's queue section). Off unless queue is set, so a release without it keeps its values.
run "queue_is_off_by_default" {
  command = plan

  assert {
    condition     = !contains(keys(yamldecode(helm_release.this.values[0])), "queue")
    error_message = "Without queue the module writes no queue values: the chart's default (off) applies."
  }
  assert {
    condition     = output.queue_address == null && output.queue_service == null
    error_message = "No RPA Queue address or Service without queue."
  }
}

run "queue_maps_to_the_chart_values" {
  command = plan

  variables {
    queue = {
      image           = { repository = "ghcr.io/example/rpa-queue", tag = "0.3.1" }
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner", key = "owner-url" }
      admin_key       = { secret_name = "rpa-queue-admin-key", expires = "2027-01-31T00:00:00Z" }
      metrics_token   = { secret_name = "rpa-queue-metrics", key = "token" }
      service_from    = [{ pod_selector = { "app.kubernetes.io/component" = "main" } }]
      admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }, pod_selector = { "app.kubernetes.io/name" = "prometheus" } }]
      database_to     = [{ cidr = "10.20.1.0/24" }]
      service_monitor = { enabled = true }
    }
  }

  assert {
    condition = yamldecode(helm_release.this.values[0]).queue == {
      enabled     = true
      image       = { repository = "ghcr.io/example/rpa-queue", tag = "0.3.1", digest = "" }
      replicas    = 1
      publicHosts = []
      tls         = { existingSecret = "rpa-queue-tls" }
      database = {
        urlSecret        = { name = "rpa-queue-db-app", key = "url" }
        poolMax          = 10
        allowNewerSchema = false
        migrate          = { enabled = true, urlSecret = { name = "rpa-queue-db-owner", key = "owner-url" } }
      }
      adminKey     = { existingSecret = "rpa-queue-admin-key", key = "admin-key", expires = "2027-01-31T00:00:00Z" }
      metricsToken = { existingSecret = "rpa-queue-metrics", key = "token" }
      networkPolicy = {
        service  = { from = [{ podSelector = { matchLabels = { "app.kubernetes.io/component" = "main" } } }] }
        admin    = { from = [{ namespaceSelector = { matchLabels = { "kubernetes.io/metadata.name" = "monitoring" } }, podSelector = { matchLabels = { "app.kubernetes.io/name" = "prometheus" } } }] }
        database = { to = [{ ipBlock = { cidr = "10.20.1.0/24" } }], port = 5432 }
      }
      serviceMonitor = { enabled = true, interval = "30s", labels = {} }
    }
    error_message = "queue maps to the chart's queue values: secrets by name and key only, n8n pods by their labels, no machine values."
  }
  assert {
    condition = (
      !contains(keys(yamldecode(helm_release.this.values[0]).queue), "control") &&
      !contains(keys(yamldecode(helm_release.this.values[0]).queue.networkPolicy), "control")
    )
    error_message = "Without queue.control the module writes no pool following values: the chart's default (off) applies."
  }
  assert {
    condition     = output.queue_address == "https://rpa-browser-queue.automation.svc.cluster.local" && output.queue_service == "rpa-browser-queue"
    error_message = "Without public_hosts, n8n reaches RPA Queue at its Service in the cluster."
  }
  assert {
    condition = alltrue([
      for k in keys(yamldecode(helm_release.this.values[0]).queue) :
      contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties.queue.properties), k)
    ])
    error_message = "A queue value name the module writes is not in the chart's schema."
  }
  assert {
    condition = alltrue([
      for k in keys(yamldecode(helm_release.this.values[0]).queue.networkPolicy) :
      contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties.queue.properties.networkPolicy.properties), k)
    ])
    error_message = "A queue.networkPolicy key the module writes is not in the chart's schema."
  }
}

run "queue_takes_a_public_host_and_writes_audit_and_console" {
  command = plan

  variables {
    queue = {
      public_hosts    = ["rpa-queue.example.com"]
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "ingress-nginx" } }]
      database_to     = [{ cidr = "10.20.1.0/24" }]
      audit = {
        url      = "https://siem.example.com/rpa-audit"
        hmac_key = { secret_name = "rpa-queue-audit" }
        to       = [{ cidr = "192.0.2.10/32" }]
      }
      console = {
        issuer               = "https://login.example.com"
        client_id            = "rpa-queue-console"
        client_secret        = { secret_name = "rpa-queue-oidc" }
        url                  = "https://rpa-queue-admin.example.com"
        identity_provider_to = [{ cidr = "0.0.0.0/0" }]
      }
    }
  }

  assert {
    condition     = output.queue_address == "https://rpa-queue.example.com"
    error_message = "queue_address is https:// and the first public host."
  }
  assert {
    condition = (
      yamldecode(helm_release.this.values[0]).queue.audit == { url = "https://siem.example.com/rpa-audit", hmacKeySecret = { name = "rpa-queue-audit", key = "hmac-key" } } &&
      yamldecode(helm_release.this.values[0]).queue.networkPolicy.audit == { to = [{ ipBlock = { cidr = "192.0.2.10/32" } }] } &&
      yamldecode(helm_release.this.values[0]).queue.console.identityProviderTo == [{ ipBlock = { cidr = "0.0.0.0/0" } }]
    )
    error_message = "queue.audit and queue.console map to the chart's values as control's do."
  }
}

run "refuses_queue_without_a_certificate" {
  command = plan
  variables {
    queue = {
      tls_secret_name = ""
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
    }
  }
  expect_failures = [var.queue]
}

run "refuses_queue_a_service_monitor_without_the_metrics_token" {
  command = plan
  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
      database_to     = [{ cidr = "10.20.1.0/24" }]
      service_monitor = { enabled = true }
    }
  }
  expect_failures = [var.queue]
}

run "passes_the_service_monitor_ca_of_control_on" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      metrics_token   = { secret_name = "rpa-control-metrics" }
      service_from    = [{ cidr = "198.51.100.0/24" }]
      admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      service_monitor = { enabled = true, ca_config_map = { name = "rpa-ca" } }
    }
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).control.serviceMonitor == { enabled = true, interval = "30s", labels = {}, caConfigMap = { name = "rpa-ca", key = "ca.crt" } }
    error_message = "control.service_monitor.ca_config_map is the chart's control.serviceMonitor.caConfigMap, with ca.crt as the default key."
  }
}

run "passes_the_service_monitor_ca_of_queue_on" {
  command = plan
  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      metrics_token   = { secret_name = "rpa-queue-metrics" }
      admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
      database_to     = [{ cidr = "10.20.1.0/24" }]
      service_monitor = { enabled = true, ca_config_map = { name = "rpa-ca", key = "ca.pem" } }
    }
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).queue.serviceMonitor == { enabled = true, interval = "30s", labels = {}, caConfigMap = { name = "rpa-ca", key = "ca.pem" } }
    error_message = "queue.service_monitor.ca_config_map is the chart's queue.serviceMonitor.caConfigMap, with its key."
  }
}

run "refuses_control_a_service_monitor_ca_without_a_configmap_name" {
  command = plan
  variables {
    control = {
      image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      metrics_token   = { secret_name = "rpa-control-metrics" }
      service_from    = [{ cidr = "198.51.100.0/24" }]
      admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
      service_monitor = { enabled = true, ca_config_map = { name = "" } }
    }
  }
  expect_failures = [var.control]
}

run "refuses_queue_a_service_monitor_ca_with_a_bad_key" {
  command = plan
  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      metrics_token   = { secret_name = "rpa-queue-metrics" }
      admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
      database_to     = [{ cidr = "10.20.1.0/24" }]
      service_monitor = { enabled = true, ca_config_map = { name = "rpa-ca", key = "ca/crt" } }
    }
  }
  expect_failures = [var.queue]
}

run "refuses_queue_with_the_database_of_control" {
  command = plan
  variables {
    control = {
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db-app" }
      migrate_url     = { secret_name = "rpa-control-db-owner" }
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-control-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
    }
  }
  expect_failures = [var.queue]
}

run "refuses_queue_with_the_certificate_of_control" {
  command = plan
  variables {
    control = {
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db-app" }
      migrate_url     = { secret_name = "rpa-control-db-owner" }
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
    queue = {
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
    }
  }
  expect_failures = [var.queue]
}

run "refuses_queue_with_the_admin_key_of_control" {
  command = plan
  variables {
    control = {
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db-app" }
      migrate_url     = { secret_name = "rpa-control-db-owner" }
      admin_key       = { secret_name = "rpa-admin-key", expires = "2027-01-31T00:00:00Z" }
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      admin_key       = { secret_name = "rpa-admin-key", expires = "2027-01-31T00:00:00Z" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
    }
  }
  expect_failures = [var.queue]
}

run "refuses_queue_peers_without_a_pod_selector" {
  command = plan
  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      service_from    = [{ pod_selector = {} }]
      database_to     = [{ cidr = "10.20.1.0/24" }]
    }
  }
  expect_failures = [var.queue]
}

run "refuses_queue_without_its_database_behind_the_network_policy" {
  command = plan
  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
    }
  }
  expect_failures = [var.queue]
}

run "refuses_two_queue_replicas_without_the_network_policy" {
  command = plan
  variables {
    network_policy_enabled = false
    queue = {
      replicas        = 2
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
    }
  }
  expect_failures = [var.queue]
}

# Following the machines of a Windows pool (the chart's queue.control). Off unless queue.control is set.
run "queue_control_maps_to_the_chart_values" {
  command = plan

  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
      control = {
        url = "https://rpa.example.com"
        key = { secret_name = "rpa-queue-control-key" }
        to  = [{ cidr = "10.0.30.0/24" }]
      }
    }
  }

  assert {
    condition = (
      yamldecode(helm_release.this.values[0]).queue.control == { url = "https://rpa.example.com", keySecret = { name = "rpa-queue-control-key", key = "client-key" } } &&
      yamldecode(helm_release.this.values[0]).queue.networkPolicy.control == { to = [{ ipBlock = { cidr = "10.0.30.0/24" } }] }
    )
    error_message = "queue.control maps to the chart's queue.control and queue.networkPolicy.control: the key by Secret name and key only, no CA without ca."
  }
  assert {
    condition = alltrue([
      for k in keys(yamldecode(helm_release.this.values[0]).queue.control) :
      contains(keys(jsondecode(file("${helm_release.this.chart}/values.schema.json")).properties.queue.properties.control.properties), k)
    ])
    error_message = "A queue.control value name the module writes is not in the chart's schema."
  }
}

run "queue_control_trusts_a_private_ca" {
  command = plan

  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
      control = {
        url = "https://rpa.example.com:8443"
        key = { secret_name = "rpa-queue-control-key", key = "read-only-key" }
        ca  = { config_map_name = "rpa-control-ca" }
        to  = [{ namespace_selector = { "kubernetes.io/metadata.name" = "ingress-nginx" } }]
      }
    }
  }

  assert {
    condition = yamldecode(helm_release.this.values[0]).queue.control == {
      url         = "https://rpa.example.com:8443"
      keySecret   = { name = "rpa-queue-control-key", key = "read-only-key" }
      caConfigMap = { name = "rpa-control-ca", key = "ca.crt" }
    }
    error_message = "queue.control.ca maps to the chart's queue.control.caConfigMap, with ca.crt as the default key."
  }
  assert {
    condition     = yamldecode(helm_release.this.values[0]).queue.networkPolicy.control == { to = [{ namespaceSelector = { matchLabels = { "kubernetes.io/metadata.name" = "ingress-nginx" } } }] }
    error_message = "queue.control.to maps to the chart's peers as the other queue peers do."
  }
}

run "queue_control_reaches_rpa_control_of_the_same_release" {
  command = plan

  variables {
    control = {
      public_hosts    = ["rpa.example.com"]
      tls_secret_name = "rpa-control-tls"
      database_url    = { secret_name = "rpa-control-db-app" }
      migrate_url     = { secret_name = "rpa-control-db-owner" }
      service_from    = [{ cidr = "198.51.100.0/24" }]
      database_to     = [{ cidr = "10.20.0.0/24" }]
    }
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
      control = {
        url = "https://rpa.example.com"
        key = { secret_name = "rpa-queue-control-key" }
      }
    }
  }

  assert {
    condition     = yamldecode(helm_release.this.values[0]).queue.networkPolicy.control == { to = [] }
    error_message = "With RPA Control in the release and TLS in its pods, queue.control needs no to: the chart then reaches RPA Control's pods."
  }
}

run "refuses_queue_control_an_address_with_a_path" {
  command = plan
  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
      control = {
        url = "https://rpa.example.com/api"
        key = { secret_name = "rpa-queue-control-key" }
        to  = [{ cidr = "10.0.30.0/24" }]
      }
    }
  }
  expect_failures = [var.queue]
}

run "refuses_queue_control_without_its_key" {
  command = plan
  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
      control = {
        url = "https://rpa.example.com"
        key = { secret_name = "" }
        to  = [{ cidr = "10.0.30.0/24" }]
      }
    }
  }
  expect_failures = [var.queue]
}

run "refuses_queue_control_without_a_way_to_rpa_control_behind_the_network_policy" {
  command = plan
  variables {
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
      control = {
        url = "https://rpa.example.com"
        key = { secret_name = "rpa-queue-control-key" }
      }
    }
  }
  expect_failures = [var.queue]
}

run "refuses_queue_control_without_a_way_to_rpa_control_behind_an_ingress" {
  command = plan
  variables {
    control = {
      public_hosts    = ["rpa.example.com"]
      tls_mode        = "proxy"
      trusted_proxies = ["10.42.7.0/28"]
      ingress         = { class_name = "nginx", tls_secret_name = "rpa-control-tls" }
      database_url    = { secret_name = "rpa-control-db" }
      migrate         = false
      service_from    = [{ namespace_selector = { "kubernetes.io/metadata.name" = "ingress-nginx" } }]
      database_to     = [{ pod_selector = { app = "rpa-control-db" } }]
    }
    queue = {
      tls_secret_name = "rpa-queue-tls"
      database_url    = { secret_name = "rpa-queue-db-app" }
      migrate_url     = { secret_name = "rpa-queue-db-owner" }
      database_to     = [{ cidr = "10.20.1.0/24" }]
      control = {
        url = "https://rpa.example.com"
        key = { secret_name = "rpa-queue-control-key" }
      }
    }
  }
  expect_failures = [var.queue]
}

run "refuses_extra_values_that_set_queue" {
  command = plan
  variables {
    extra_values = ["queue:\n  enabled: true\n"]
  }
  expect_failures = [var.extra_values]
}
