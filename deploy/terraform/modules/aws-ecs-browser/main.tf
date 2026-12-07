# Attaches the RPA browser service to an existing ECS cluster next to n8n: one task definition running the rpa-browser
# image (Playwright's run-server behind the token gate), one service behind an internal NLB, scaled on sessions in use
# plus runs waiting, over capacity (scaling.tf). The gate's ECS helpers are on: task scale-in protection while sessions
# are open and EMF metric lines on stdout for scaling.
#
# Drain on ECS: scale-in and deployments skip tasks the gate protects; that is what keeps busy tasks running. A task that
# does stop is first deregistered from the target group (no new connections; open ones are never cut, as
# connection_termination is off) and gets SIGTERM only after the deregistration delay. Then the gate refuses new
# sessions and Fargate allows 120 s (stopTimeout's maximum).
#
# Health: the target group checks TCP on 3000, so it sees only that the gate accepts connections. The container's own
# health check runs the image's health command (GET /healthz with the health token the gate writes to /tmp at start),
# and ECS replaces a task whose check fails. The gate's metrics port stays closed: on ECS the gate reports through EMF
# lines in the log stream.
#
# TLS (tls_certificate_secret_arn and tls_key_secret_arn). The gate reads its certificate and key from files, and ECS
# has no secret files. So the container starts with a short shell (the image's own /bin/sh, no other code): ECS puts
# the two secrets into that shell's environment (secrets.valueFrom, fetched by the execution role at start), the shell
# writes each one to /tmp/rpa-secrets (mode 0600, owned by the image's user, on the task's own /tmp), removes them from
# its environment and then execs the image's entrypoint under tini. Neither the gate nor the run-server has them in its
# environment, and nothing is printed. Without TLS the container keeps the image's entrypoint.

locals {
  container_name = "rpa-browser"
  # The EMF ServiceName dimension: cluster/service is unique in the account and region, so two services never share a
  # metric series. The scaling policy reads the same value.
  metric_service_name = "${local.cluster_name}/${var.name}"

  tls         = var.tls_certificate_secret_arn != null
  secrets_dir = "/tmp/rpa-secrets"
  # printf is the shell's builtin, so no value is ever on a command line. A fixed text: nothing of a secret is
  # interpolated into it. tini stays PID 1, as with the image's own ENTRYPOINT.
  entry_script = <<-EOT
    set -eu
    umask 077
    mkdir -p ${local.secrets_dir}
    put() { if [ -n "$2" ]; then printf '%s' "$2" > "${local.secrets_dir}/$1"; fi; }
    put tls_cert.pem "$${RPA_ECS_TLS_CERT:-}"
    put tls_key.pem "$${RPA_ECS_TLS_KEY:-}"
    unset RPA_ECS_TLS_CERT RPA_ECS_TLS_KEY
    exec /usr/bin/tini -- /opt/rpa-browser/entrypoint.sh
  EOT

  container = merge({
    name      = local.container_name
    image     = var.image
    essential = true

    portMappings = [
      { name = "gate", containerPort = 3000, protocol = "tcp" },
    ]

    environment = concat([
      { name = "BROWSER_GATE_PORT", value = "3000" },
      { name = "BROWSER_GATE_MAX_SESSIONS", value = tostring(var.sessions_per_task) },
      { name = "BROWSER_GATE_DRAIN_SECONDS", value = tostring(var.max_run_seconds) },
      { name = "BROWSER_GATE_REQUIRE_POLICY", value = var.require_policy ? "1" : "0" },
      { name = "BROWSER_GATE_ECS_PROTECTION", value = "on" },
      { name = "BROWSER_GATE_EMF", value = "on" },
      { name = "BROWSER_GATE_SERVICE_NAME", value = local.metric_service_name },
      # The root filesystem is read-only: fontconfig and other caches go to /tmp (as in the Helm chart).
      { name = "XDG_CACHE_HOME", value = "/tmp/.cache" },
      { name = "XDG_CONFIG_HOME", value = "/tmp/.config" },
      ], !local.tls ? [] : [
      { name = "BROWSER_GATE_TLS_CERT_FILE", value = "${local.secrets_dir}/tls_cert.pem" },
      { name = "BROWSER_GATE_TLS_KEY_FILE", value = "${local.secrets_dir}/tls_key.pem" },
    ])

    # The token comes from Secrets Manager at task start; it is never in the task definition. So do the certificate and
    # its key, which the entry shell turns into files.
    secrets = concat([{ name = "BROWSER_GATE_TOKEN", valueFrom = local.token_secret_arn }], !local.tls ? [] : [
      { name = "RPA_ECS_TLS_CERT", valueFrom = var.tls_certificate_secret_arn },
      { name = "RPA_ECS_TLS_KEY", valueFrom = var.tls_key_secret_arn },
    ])

    privileged = false
    # The image's tini is PID 1 (images/browser/Dockerfile: ENTRYPOINT /usr/bin/tini -- entrypoint.sh) and reaps the
    # browser's orphans, so initProcessEnabled stays unset: a second init would only add a signal hop and a tini warning.
    linuxParameters = {
      capabilities = { drop = ["ALL"] }
    }
    # Read-only root, as in the Helm chart. Chromium writes profiles, downloads and shared-memory files (Playwright passes
    # --disable-dev-shm-usage) to /tmp, the task's bind mount on ephemeral storage. The image declares VOLUME ["/tmp"]
    # (root-owned 1777), and Fargate copies a VOLUME path's contents, owner and mode into a bind mount at the same path,
    # so pwuser can write it; without the VOLUME it would be root-owned 0755.
    readonlyRootFilesystem = true
    mountPoints            = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]

    # Fargate's maximum. Longer runs are covered by task protection and the load balancer's deregistration delay.
    stopTimeout = 120

    # The image's health command: exit 0 on /healthz 200, 1 otherwise (also while the gate drains, which only happens
    # after the task left the target group). Its own limit is 4 s. startPeriod covers the gate's start; ECS replaces a
    # task that fails three checks in a row.
    healthCheck = {
      command     = ["CMD", "node", "/opt/rpa-browser/gate/healthcheck.mjs"]
      interval    = 10
      timeout     = 5
      retries     = 3
      startPeriod = 60
    }

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.this.name
        awslogs-region        = local.region
        awslogs-stream-prefix = local.container_name
        # A slow CloudWatch Logs never blocks the gate's stdout (and with it the sessions); lines beyond the buffer
        # are dropped instead.
        mode            = "non-blocking"
        max-buffer-size = "4m"
      }
    }
  }, !local.tls ? {} : { entryPoint = ["/bin/sh", "-c", local.entry_script, local.container_name] })
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/ecs/${var.name}"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

resource "aws_ecs_task_definition" "this" {
  family                   = var.name
  requires_compatibilities = [var.launch_type]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.cpu)
  memory                   = tostring(var.memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  container_definitions    = jsonencode([local.container])
  tags                     = var.tags

  # The container's /tmp (see mountPoints): a bind mount on the task's ephemeral storage, removed with the task.
  volume {
    name = "tmp"
  }

  runtime_platform {
    operating_system_family = "LINUX"
  }
}

resource "aws_ecs_service" "this" {
  name            = var.name
  cluster         = var.cluster_arn
  task_definition = aws_ecs_task_definition.this.arn
  launch_type     = var.launch_type
  desired_count   = var.min_tasks

  # A new task gets a minute to start Chromium's run-server before failed health checks count.
  health_check_grace_period_seconds  = 60
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  propagate_tags                     = "SERVICE"
  enable_ecs_managed_tags            = true
  tags                               = var.tags

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [aws_security_group.task.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.this.arn
    container_name   = local.container_name
    container_port   = 3000
  }

  # Application Auto Scaling owns the task count after the first apply.
  lifecycle {
    ignore_changes = [desired_count]
  }

  # The target group must be attached to the load balancer before a service can use it.
  depends_on = [aws_lb_listener.this]
}
