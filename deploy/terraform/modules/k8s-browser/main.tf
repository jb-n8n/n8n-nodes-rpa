# Installs the RPA browser service (the rpa-browser chart) next to an existing n8n on Kubernetes. One helm_release; the
# values go to the chart as one YAML document built with yamlencode, so they keep their types (numbers, maps, lists).
# The token never passes through here: the chart reads it from the existing Secret token_secret_name.

locals {
  # path.module, so the default works wherever the module is called from (a local path, git or registry source).
  local_chart_path = coalesce(var.chart_path, "${path.module}/../../../helm/rpa-browser")

  # A digest of the local chart's packaged files (names and contents; tests/ and the editor files in the chart's
  # .helmignore are skipped). helm_release only sees a chart change when its version or values change, so the digest
  # goes into the values: editing a template then shows up in plan and deploys. A repository chart is pinned by
  # chart_version instead.
  local_chart_files = var.chart_repository != null ? [] : sort([
    for f in fileset(local.local_chart_path, "**") : f
    if !startswith(f, "tests/") && !can(regex("(^|/)\\.DS_Store$|\\.(tmp|bak|orig)$|~$", f))
  ])
  local_chart_digest = sha1(join("\n", [for f in local.local_chart_files : "${f}:${filesha1("${local.local_chart_path}/${f}")}"]))

  # The mode the chart resolves an empty autoscaling.mode to (templates/_helpers.tpl, rpa-browser.autoscalingMode).
  autoscaling_mode = (
    var.autoscaling.mode != "" ? var.autoscaling.mode :
    var.autoscaling.prometheus_server != "" ? "keda" : "hpa-cpu"
  )

  # The chart's control section. Null without control; control_values then adds nothing, so a release that runs only the
  # browser service keeps its values (a for expression, not a conditional: the two branches' types differ).
  # Audit delivery adds control.audit and control.networkPolicy.audit only when control.audit is set, and the console
  # control.console only when control.console is set, so a release without them keeps its values.
  control_chart = var.control == null ? null : merge({
    enabled = true
    image = {
      repository = var.control.image.repository
      tag        = var.control.image.tag
      digest     = var.control.image.digest
    }
    replicas       = var.control.replicas
    publicHosts    = var.control.public_hosts
    tls            = { mode = var.control.tls_mode, existingSecret = var.control.tls_secret_name }
    trustedProxies = var.control.trusted_proxies
    database = merge(
      {
        urlSecret        = { name = var.control.database_url.secret_name, key = var.control.database_url.key }
        poolMax          = var.control.database_pool_max
        allowNewerSchema = var.control.allow_newer_schema
        migrate = {
          enabled   = var.control.migrate
          urlSecret = { name = try(var.control.migrate_url.secret_name, ""), key = try(var.control.migrate_url.key, "url") }
        }
      },
      var.control.database_ca == null ? {} : {
        caConfigMap = { name = var.control.database_ca.config_map_name, key = var.control.database_ca.key }
      },
    )
    adminKey = {
      existingSecret = try(var.control.admin_key.secret_name, "")
      key            = try(var.control.admin_key.key, "admin-key")
      expires        = try(var.control.admin_key.expires, "")
    }
    metricsToken = {
      existingSecret = try(var.control.metrics_token.secret_name, "")
      key            = try(var.control.metrics_token.key, "metrics-token")
    }
    approveNewMachines = var.control.approve_new_machines
    requirePolicy      = var.control.require_policy
    service = {
      type                     = var.control.service_type
      annotations              = var.control.service_annotations
      loadBalancerSourceRanges = var.control.load_balancer_source_ranges
    }
    ingress = {
      enabled       = var.control.ingress != null
      className     = try(var.control.ingress.class_name, "")
      annotations   = try(var.control.ingress.annotations, {})
      tlsSecretName = try(var.control.ingress.tls_secret_name, "")
    }
    networkPolicy = merge({
      service = { from = [
        for p in var.control.service_from : merge(
          p.cidr == null ? {} : { ipBlock = { cidr = p.cidr } },
          p.pod_selector == null ? {} : { podSelector = { matchLabels = p.pod_selector } },
          p.namespace_selector == null ? {} : { namespaceSelector = { matchLabels = p.namespace_selector } },
        )
      ] }
      admin = { from = [
        for p in var.control.admin_from : merge(
          p.cidr == null ? {} : { ipBlock = { cidr = p.cidr } },
          p.pod_selector == null ? {} : { podSelector = { matchLabels = p.pod_selector } },
          p.namespace_selector == null ? {} : { namespaceSelector = { matchLabels = p.namespace_selector } },
        )
      ] }
      database = { to = [
        for p in var.control.database_to : merge(
          p.cidr == null ? {} : { ipBlock = { cidr = p.cidr } },
          p.pod_selector == null ? {} : { podSelector = { matchLabels = p.pod_selector } },
          p.namespace_selector == null ? {} : { namespaceSelector = { matchLabels = p.namespace_selector } },
        )
      ], port = var.control.database_port }
      }, var.control.audit == null ? {} : {
      audit = { to = [
        for p in var.control.audit.to : merge(
          p.cidr == null ? {} : { ipBlock = { cidr = p.cidr } },
          p.pod_selector == null ? {} : { podSelector = { matchLabels = p.pod_selector } },
          p.namespace_selector == null ? {} : { namespaceSelector = { matchLabels = p.namespace_selector } },
        )
      ] }
    })
    serviceMonitor = merge(
      { enabled = var.control.service_monitor.enabled, interval = var.control.service_monitor.interval, labels = var.control.service_monitor.labels },
      var.control.service_monitor.ca_config_map == null ? {} : {
        caConfigMap = { name = var.control.service_monitor.ca_config_map.name, key = var.control.service_monitor.ca_config_map.key }
      },
    )
    }, var.control.audit == null ? {} : {
    audit = merge(
      {
        url           = var.control.audit.url
        hmacKeySecret = { name = var.control.audit.hmac_key.secret_name, key = var.control.audit.hmac_key.key }
      },
      var.control.audit.authorization == null ? {} : {
        authorizationSecret = { name = var.control.audit.authorization.secret_name, key = var.control.audit.authorization.key }
      },
      var.control.audit.ca == null ? {} : {
        caConfigMap = { name = var.control.audit.ca.config_map_name, key = var.control.audit.ca.key }
      },
    )
    }, var.control.console == null ? {} : {
    # The chart's console values as they are; the chart checks them (issuer with the rest, the NetworkPolicy, peers).
    console = {
      issuer       = var.control.console.issuer
      clientId     = var.control.console.client_id
      clientSecret = { existingSecret = var.control.console.client_secret.secret_name, key = var.control.console.client_secret.key }
      url          = var.control.console.url
      rolesClaim   = var.control.console.roles_claim
      roleMap      = var.control.console.role_map
      caConfigMap  = { name = try(var.control.console.ca.config_map_name, ""), key = try(var.control.console.ca.key, "ca.crt") }
      identityProviderTo = [
        for p in var.control.console.identity_provider_to : merge(
          p.cidr == null ? {} : { ipBlock = { cidr = p.cidr } },
          p.pod_selector == null ? {} : { podSelector = { matchLabels = p.pod_selector } },
          p.namespace_selector == null ? {} : { namespaceSelector = { matchLabels = p.namespace_selector } },
        )
      ]
    }
  })
  control_values = { for k, v in { control = local.control_chart } : k => (
    merge(v, var.control.resources == null ? {} : { resources = var.control.resources })
  ) if v != null }

  # The chart's queue section, built as control's: null without queue, and audit, console, pool following (queue.control)
  # and the database CA only when set. No machine values: the chart's queue section has none.
  queue_peers = { for k, v in {
    database_to = try(var.queue.database_to, [])
    audit_to    = try(var.queue.audit.to, [])
    idp_to      = try(var.queue.console.identity_provider_to, [])
    control_to  = try(var.queue.control.to, [])
    } : k => [for p in v : merge(
      p.cidr == null ? {} : { ipBlock = { cidr = p.cidr } },
      p.pod_selector == null ? {} : { podSelector = { matchLabels = p.pod_selector } },
      p.namespace_selector == null ? {} : { namespaceSelector = { matchLabels = p.namespace_selector } },
  )] }
  queue_chart = var.queue == null ? null : merge({
    enabled = true
    image = {
      repository = var.queue.image.repository
      tag        = var.queue.image.tag
      digest     = var.queue.image.digest
    }
    replicas    = var.queue.replicas
    publicHosts = var.queue.public_hosts
    tls         = { existingSecret = var.queue.tls_secret_name }
    database = merge(
      {
        urlSecret        = { name = var.queue.database_url.secret_name, key = var.queue.database_url.key }
        poolMax          = var.queue.database_pool_max
        allowNewerSchema = var.queue.allow_newer_schema
        migrate = {
          enabled   = var.queue.migrate
          urlSecret = { name = try(var.queue.migrate_url.secret_name, ""), key = try(var.queue.migrate_url.key, "url") }
        }
      },
      var.queue.database_ca == null ? {} : {
        caConfigMap = { name = var.queue.database_ca.config_map_name, key = var.queue.database_ca.key }
      },
    )
    adminKey = {
      existingSecret = try(var.queue.admin_key.secret_name, "")
      key            = try(var.queue.admin_key.key, "admin-key")
      expires        = try(var.queue.admin_key.expires, "")
    }
    metricsToken = {
      existingSecret = try(var.queue.metrics_token.secret_name, "")
      key            = try(var.queue.metrics_token.key, "metrics-token")
    }
    networkPolicy = merge({
      service = { from = [
        for p in var.queue.service_from : merge(
          { podSelector = { matchLabels = p.pod_selector } },
          p.namespace_selector == null ? {} : { namespaceSelector = { matchLabels = p.namespace_selector } },
        )
      ] }
      admin = { from = [
        for p in var.queue.admin_from : merge(
          p.pod_selector == null ? {} : { podSelector = { matchLabels = p.pod_selector } },
          p.namespace_selector == null ? {} : { namespaceSelector = { matchLabels = p.namespace_selector } },
        )
      ] }
      database = { to = local.queue_peers.database_to, port = var.queue.database_port }
      }, var.queue.audit == null ? {} : {
      audit = { to = local.queue_peers.audit_to }
      }, var.queue.control == null ? {} : {
      control = { to = local.queue_peers.control_to }
    })
    serviceMonitor = merge(
      { enabled = var.queue.service_monitor.enabled, interval = var.queue.service_monitor.interval, labels = var.queue.service_monitor.labels },
      var.queue.service_monitor.ca_config_map == null ? {} : {
        caConfigMap = { name = var.queue.service_monitor.ca_config_map.name, key = var.queue.service_monitor.ca_config_map.key }
      },
    )
    }, var.queue.audit == null ? {} : {
    audit = merge(
      {
        url           = var.queue.audit.url
        hmacKeySecret = { name = var.queue.audit.hmac_key.secret_name, key = var.queue.audit.hmac_key.key }
      },
      var.queue.audit.authorization == null ? {} : {
        authorizationSecret = { name = var.queue.audit.authorization.secret_name, key = var.queue.audit.authorization.key }
      },
      var.queue.audit.ca == null ? {} : {
        caConfigMap = { name = var.queue.audit.ca.config_map_name, key = var.queue.audit.ca.key }
      },
    )
    }, var.queue.console == null ? {} : {
    console = {
      issuer             = var.queue.console.issuer
      clientId           = var.queue.console.client_id
      clientSecret       = { existingSecret = var.queue.console.client_secret.secret_name, key = var.queue.console.client_secret.key }
      url                = var.queue.console.url
      rolesClaim         = var.queue.console.roles_claim
      roleMap            = var.queue.console.role_map
      caConfigMap        = { name = try(var.queue.console.ca.config_map_name, ""), key = try(var.queue.console.ca.key, "ca.crt") }
      identityProviderTo = local.queue_peers.idp_to
    }
    }, var.queue.control == null ? {} : {
    # The key and the CA are named, never given: the chart mounts them as files.
    control = merge(
      {
        url       = var.queue.control.url
        keySecret = { name = var.queue.control.key.secret_name, key = var.queue.control.key.key }
      },
      var.queue.control.ca == null ? {} : {
        caConfigMap = { name = var.queue.control.ca.config_map_name, key = var.queue.control.ca.key }
      },
    )
  })
  queue_values = { for k, v in { queue = local.queue_chart } : k => (
    merge(v, var.queue.resources == null ? {} : { resources = var.queue.resources })
  ) if v != null }

  chart_values = merge(
    {
      image = {
        repository = var.image.repository
        tag        = var.image.tag
        digest     = var.image.digest
      }
      sessionsPerReplica = var.sessions_per_replica
      drainSeconds       = var.drain_seconds
      requirePolicy      = var.require_policy
      # The chart reads replicas only with autoscaling.mode none: the fixed pod count is autoscaling.min.
      replicas = var.autoscaling.min
      autoscaling = {
        mode              = var.autoscaling.mode
        min               = var.autoscaling.min
        max               = var.autoscaling.max
        targetUtilization = var.autoscaling.target
        cpuTargetPercent  = var.autoscaling.cpu_target_percent
        prometheus = {
          serverAddress = var.autoscaling.prometheus_server
          authenticationRef = (
            var.autoscaling.authentication_ref == null ? tomap({}) :
            tomap({ name = var.autoscaling.authentication_ref.name, kind = var.autoscaling.authentication_ref.kind })
          )
          extraMetadata = var.autoscaling.prometheus_extra_metadata
        }
      }
      token = {
        existingSecret = var.token_secret_name
        key            = var.token_secret_key
      }
      n8n = {
        podSelector       = var.n8n_pod_selector
        namespaceSelector = var.n8n_namespace_selector
      }
      metrics = {
        token = {
          existingSecret = var.metrics_token_secret_name
          key            = var.metrics_token_secret_key
        }
        from = [
          for peer in var.metrics_from : merge(
            peer.pod_selector == null ? {} : { podSelector = { matchLabels = peer.pod_selector } },
            peer.namespace_selector == null ? {} : { namespaceSelector = { matchLabels = peer.namespace_selector } },
          )
        ]
        podMonitor = merge(
          {
            enabled = var.pod_monitor_enabled
            labels  = var.pod_monitor_labels
          },
          var.pod_monitor_ca_config_map == null ? {} : {
            caConfigMap = { name = var.pod_monitor_ca_config_map.name, key = var.pod_monitor_ca_config_map.key }
          },
        )
      }
      networkPolicy = {
        enabled = var.network_policy_enabled
      }
      egress = {
        allowedCIDRs = var.allowed_egress_cidrs
        exceptCIDRs  = var.egress_except_cidrs
        fqdns        = var.egress_fqdns
        # Merged into the chart's egress.dns, so namespace and podSelector (kube-dns) keep their defaults.
        dns = {
          ipBlocks = var.dns_ip_blocks
        }
      }
    },
    var.resources == null ? {} : { resources = var.resources },
    # The gate's certificate: wss:// on the session port and HTTPS on the metrics port.
    var.tls_secret_name == "" ? {} : { tls = { existingSecret = var.tls_secret_name } },
    local.control_values,
    local.queue_values,
    var.chart_repository != null ? {} : { global = { rpaChartDigest = local.local_chart_digest } },
  )
}

resource "helm_release" "this" {
  name       = var.release_name
  namespace  = var.namespace
  chart      = var.chart_repository == null ? local.local_chart_path : "rpa-browser"
  repository = var.chart_repository
  version    = var.chart_repository == null ? null : var.chart_version

  values = concat([yamlencode(local.chart_values)], var.extra_values)

  wait    = true
  timeout = var.timeout_seconds

  lifecycle {
    precondition {
      condition     = var.chart_repository != null || fileexists("${local.local_chart_path}/Chart.yaml")
      error_message = "No chart at chart_path (${local.local_chart_path}): point chart_path at deploy/helm/rpa-browser or set chart_repository."
    }
  }
}
