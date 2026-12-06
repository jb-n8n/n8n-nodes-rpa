# Runs RPA Control (the rpa-control image) as one Fargate task in an existing ECS cluster, behind a load balancer on 443
# that is the machines' and n8n's one address. Its database is one you run (database_url_secret_arn) or an RDS instance
# this module creates (database.tf). The aws-ecs-queue module runs RPA Queue (the rpa-queue image) with these same
# resources, through the internal input internal_rpa_queue_module: an internal network load balancer that only n8n
# reaches, RPA Queue's names, paths and settings, and nothing of the machine side.
#
# Secrets as files. RPA Control reads every secret from a file (*_FILE) and refuses one in its environment. ECS has no
# secret files, so each container starts with a short shell (the image's own /bin/sh, no other code): ECS puts the
# secrets into that shell's environment (secrets.valueFrom, fetched by the execution role at start), the shell writes each
# one to /tmp/rpa-secrets (mode 0600, the task's own /tmp on its ephemeral storage, owned by the image's user), removes
# them from its environment and then execs the entrypoint. RPA Control's process never has a secret in its environment,
# and nothing is printed. Fargate only: on an EC2 host, whoever runs docker inspect reads a container's configured
# environment, secrets included.
#
# One or two tasks (desired_count). With two, one leads (a lease row in the database) and the other answers the service
# listener with 503 not_leader until it takes over; the machines and n8n retry and reach the leader. Both pass the
# container's health check, so both stay healthy.
#
# Health. /healthz answers only a request with the health token that the process writes to /tmp at start, so the load
# balancer cannot ask it. The container's health check runs the image's health command, which reads the token and asks
# /healthz on the service listener: 200 while the process runs and has its database. ECS replaces a task whose check
# fails. The target group checks only that the task answers (network.tf). A task leaves the target group before it is
# stopped: ECS deregisters it, waits the deregistration delay, then sends SIGTERM.
#
# The migration is a one-off task of its own (migrate.tf), with the owner role's secret and an execution role that
# reads only that. The service's task never names the owner role: it runs as the runtime role, and RPA Control refuses
# to start on a schema older than its build (code behind), so a task never serves before the migration has run.

locals {
  # Which service these resources run: RPA Control, or RPA Queue when the aws-ecs-queue module calls this one
  # (internal_rpa_queue_module, variables.tf). Every name, path and settings prefix that differs between the two comes
  # from here, and with RPA Control each one renders as it always has.
  queue          = var.internal_rpa_queue_module != null
  product        = local.queue ? "RPA Queue" : "RPA Control"
  container_name = local.queue ? "rpa-queue" : "rpa-control"
  settings       = local.queue ? "RPA_QUEUE_" : "RPA_CONTROL_"
  database_name  = local.queue ? "rpa_queue" : "rpa_control"
  secrets_dir    = "/tmp/rpa-secrets"
  tls_in_task    = var.load_balancer.type == "network"
  lb_subnet_ids  = coalesce(var.load_balancer.subnet_ids, var.subnet_ids)
  migrate        = var.rds != null || var.migrate_database_url_secret_arn != null
  # RPA Queue follows the machines of the Windows pools its queues feed (aws-ecs-queue's control_url): null unless set.
  follow = var.internal_rpa_queue_control

  # The URL without a password, with the RDS certificate checked (verify-full) against database_ca_pem.
  rds_url = var.rds == null ? null : "postgres://%s@${one(aws_db_instance.this[*].address)}:${one(aws_db_instance.this[*].port)}/${local.database_name}?sslmode=verify-full&sslrootcert=${local.secrets_dir}/database_ca.pem"

  # The entry shell: each RPA_ECS_* value it was given becomes a file in /tmp/rpa-secrets, then they leave the
  # environment and the image's entrypoint runs ("$@": serve or migrate). printf is the shell's builtin, so no value is
  # ever on a command line. A fixed text: nothing of a secret is interpolated into it. The lines for the read-only key
  # of RPA Control and its CA are in it only when RPA Queue follows pools, so without that it is the text it was.
  entry_follow_put   = local.follow == null ? "" : "put control_key \"$${RPA_ECS_CONTROL_KEY:-}\"\nput control_ca.pem \"$${RPA_ECS_CONTROL_CA:-}\"\n"
  entry_follow_unset = local.follow == null ? "" : " RPA_ECS_CONTROL_KEY RPA_ECS_CONTROL_CA"
  entry_script       = <<-EOT
    set -eu
    umask 077
    mkdir -p ${local.secrets_dir}
    put() { if [ -n "$2" ]; then printf '%s' "$2" > "${local.secrets_dir}/$1"; fi; }
    put database_url "$${RPA_ECS_DATABASE_URL:-}"
    put database_password "$${RPA_ECS_DATABASE_PASSWORD:-}"
    put database_ca.pem "$${RPA_ECS_DATABASE_CA:-}"
    put tls_cert.pem "$${RPA_ECS_TLS_CERT:-}"
    put tls_key.pem "$${RPA_ECS_TLS_KEY:-}"
    put admin_key "$${RPA_ECS_ADMIN_KEY:-}"
    put metrics_token "$${RPA_ECS_METRICS_TOKEN:-}"
    put audit_hmac_key "$${RPA_ECS_AUDIT_HMAC_KEY:-}"
    put audit_authorization "$${RPA_ECS_AUDIT_AUTHORIZATION:-}"
    put audit_ca.pem "$${RPA_ECS_AUDIT_CA:-}"
    ${local.entry_follow_put}unset RPA_ECS_DATABASE_URL RPA_ECS_DATABASE_PASSWORD RPA_ECS_DATABASE_CA RPA_ECS_TLS_CERT RPA_ECS_TLS_KEY RPA_ECS_ADMIN_KEY RPA_ECS_METRICS_TOKEN RPA_ECS_AUDIT_HMAC_KEY RPA_ECS_AUDIT_AUTHORIZATION RPA_ECS_AUDIT_CA${local.entry_follow_unset}
    exec /opt/${local.container_name}/entrypoint.sh "$@"
  EOT

  # The database settings, as a list of name/value pairs, for a role ("app" for the service, "owner" for the migration).
  database_environment = {
    for role in ["app", "owner"] : role => concat(
      var.rds == null ? [{ name = "${local.settings}DATABASE_URL_FILE", value = "${local.secrets_dir}/database_url" }] : [
        { name = "${local.settings}DATABASE_URL", value = format(local.rds_url, "${local.database_name}_${role}") },
        { name = "${local.settings}DATABASE_PASSWORD_FILE", value = "${local.secrets_dir}/database_password" },
      ],
      var.database_ca_pem == null ? [] : [{ name = "RPA_ECS_DATABASE_CA", value = var.database_ca_pem }],
    )
  }
  database_secrets = {
    app = [var.rds == null ?
      { name = "RPA_ECS_DATABASE_URL", valueFrom = var.database_url_secret_arn } :
    { name = "RPA_ECS_DATABASE_PASSWORD", valueFrom = try(aws_secretsmanager_secret.role["app"].arn, null) }]
    owner = !local.migrate ? [] : [var.rds == null ?
      { name = "RPA_ECS_DATABASE_URL", valueFrom = var.migrate_database_url_secret_arn } :
    { name = "RPA_ECS_DATABASE_PASSWORD", valueFrom = try(aws_secretsmanager_secret.role["owner"].arn, null) }]
  }

  common = {
    image                  = var.image
    entryPoint             = ["/bin/sh", "-c", local.entry_script, local.container_name]
    privileged             = false
    readonlyRootFilesystem = true
    linuxParameters        = { capabilities = { drop = ["ALL"] } }
  }

  log_options = {
    awslogs-group         = aws_cloudwatch_log_group.this.name
    awslogs-region        = local.region
    awslogs-stream-prefix = local.container_name
    mode                  = "non-blocking"
    max-buffer-size       = "4m"
  }

  control_container = merge(local.common, {
    name      = local.container_name
    essential = true
    command   = ["serve"]
    portMappings = concat(
      [{ name = "service", containerPort = 8080, protocol = "tcp" }],
      length(var.admin_security_group_ids) > 0 ? [{ name = "admin", containerPort = 8081, protocol = "tcp" }] : [],
    )
    environment = concat(
      [
        { name = "${local.settings}PUBLIC_HOSTS", value = join(",", var.public_hosts) },
        { name = "${local.settings}SERVICE_LISTEN", value = "8080" },
        # The admin listener on the task's address only for admin_security_group_ids, else on its loopback.
        { name = "${local.settings}ADMIN_LISTEN", value = length(var.admin_security_group_ids) > 0 ? "8081" : "127.0.0.1:8081" },
      ],
      # The machine side's two switches, RPA Control's alone: RPA Queue has no machines and no such settings.
      local.queue ? [] : [
        { name = "RPA_CONTROL_APPROVE_NEW_MACHINES", value = var.approve_new_machines ? "1" : "0" },
        { name = "RPA_CONTROL_REQUIRE_POLICY", value = var.require_policy ? "1" : "0" },
      ],
      [{ name = "${local.settings}ALLOW_NEWER_SCHEMA", value = var.allow_newer_schema ? "1" : "0" }],
      local.database_environment.app,
      local.tls_in_task ? [
        { name = "${local.settings}TLS_CERT_FILE", value = "${local.secrets_dir}/tls_cert.pem" },
        { name = "${local.settings}TLS_KEY_FILE", value = "${local.secrets_dir}/tls_key.pem" },
        ] : [
        # Only the load balancer reaches the service listener (network.tf), so the X-Forwarded-For its nodes add, from
        # addresses in its subnets, is believed for the per-address limits.
        { name = "${local.settings}TRUSTED_PROXIES", value = join(",", [for s in data.aws_subnet.lb : s.cidr_block]) },
      ],
      var.admin_key_secret_arn == null ? [] : [
        { name = "${local.settings}ADMIN_KEY_FILE", value = "${local.secrets_dir}/admin_key" },
        { name = "${local.settings}ADMIN_KEY_EXPIRES", value = var.admin_key_expires },
      ],
      # The token /metrics asks for. Without it /metrics refuses every request.
      var.metrics_token_secret_arn == null ? [] : [
        { name = "${local.settings}METRICS_TOKEN_FILE", value = "${local.secrets_dir}/metrics_token" },
      ],
      # Audit delivery: the address, the HMAC key and the collector's Authorization value files from their secrets, the
      # collector's CA (not a secret) a file too.
      var.audit_url == null ? [] : [
        { name = "${local.settings}AUDIT_URL", value = var.audit_url },
        { name = "${local.settings}AUDIT_HMAC_KEY_FILE", value = "${local.secrets_dir}/audit_hmac_key" },
      ],
      var.audit_authorization_secret_arn == null ? [] : [
        { name = "${local.settings}AUDIT_AUTHORIZATION_FILE", value = "${local.secrets_dir}/audit_authorization" },
      ],
      var.audit_ca_pem == null ? [] : [
        { name = "${local.settings}AUDIT_CA_FILE", value = "${local.secrets_dir}/audit_ca.pem" },
        { name = "RPA_ECS_AUDIT_CA", value = var.audit_ca_pem },
      ],
      # RPA Queue only, and only when it follows the machines of the pools its queues feed: RPA Control's address, the
      # read-only client key a file from its secret, RPA Control's CA (not a secret) a file too.
      local.follow == null ? [] : [
        { name = "RPA_QUEUE_CONTROL_URL", value = local.follow.url },
        { name = "RPA_QUEUE_CONTROL_KEY_FILE", value = "${local.secrets_dir}/control_key" },
      ],
      try(local.follow.ca_pem, null) == null ? [] : [
        { name = "RPA_QUEUE_CONTROL_CA_FILE", value = "${local.secrets_dir}/control_ca.pem" },
        { name = "RPA_ECS_CONTROL_CA", value = local.follow.ca_pem },
      ],
    )
    secrets = concat(
      local.database_secrets.app,
      local.tls_in_task ? [
        { name = "RPA_ECS_TLS_CERT", valueFrom = var.tls_certificate_secret_arn },
        { name = "RPA_ECS_TLS_KEY", valueFrom = var.tls_key_secret_arn },
      ] : [],
      var.admin_key_secret_arn == null ? [] : [{ name = "RPA_ECS_ADMIN_KEY", valueFrom = var.admin_key_secret_arn }],
      var.metrics_token_secret_arn == null ? [] : [{ name = "RPA_ECS_METRICS_TOKEN", valueFrom = var.metrics_token_secret_arn }],
      var.audit_url == null ? [] : [{ name = "RPA_ECS_AUDIT_HMAC_KEY", valueFrom = var.audit_hmac_key_secret_arn }],
      var.audit_authorization_secret_arn == null ? [] : [{ name = "RPA_ECS_AUDIT_AUTHORIZATION", valueFrom = var.audit_authorization_secret_arn }],
      local.follow == null ? [] : [{ name = "RPA_ECS_CONTROL_KEY", valueFrom = local.follow.key_secret_arn }],
    )
    mountPoints = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]
    # The image's health command (it reads the health token under /tmp and sends it). Unhealthy after six failed checks
    # 10 s apart, one minute, as the chart's liveness probe: /healthz also fails while the database is away, and RPA
    # Control recovers by itself within a second of its return, so a database failover shorter than a minute replaces
    # no task. 5 s: the command's own limit is 4 s, plus Node's start.
    healthCheck = {
      command     = ["CMD", "node", "/opt/${local.container_name}/healthcheck.mjs"]
      interval    = 10
      timeout     = 5
      retries     = 6
      startPeriod = 60
    }
    # RPA Control stops within 20 s of SIGTERM (images/control/README.md, Signals).
    stopTimeout      = 30
    logConfiguration = { logDriver = "awslogs", options = local.log_options }
  })

  # Every secret the service's task reads, for its execution role: the owner role's is never one of them.
  secret_arns = distinct([for s in local.control_container.secrets : s.valueFrom])
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/ecs/${var.name}"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

resource "aws_ecs_task_definition" "this" {
  family                   = var.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.cpu)
  memory                   = tostring(var.memory)
  execution_role_arn       = aws_iam_role.execution.arn
  # No task role: RPA Control calls no AWS API, so the task has no AWS credentials at all.
  container_definitions = jsonencode([local.control_container])
  tags                  = var.tags

  # /tmp: a bind mount on the task's ephemeral storage. The image declares VOLUME ["/tmp"] (root-owned 1777), so the
  # image's user can write it.
  volume {
    name = "tmp"
  }

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }
}

resource "aws_ecs_service" "this" {
  name            = var.name
  cluster         = var.cluster_arn
  task_definition = aws_ecs_task_definition.this.arn
  launch_type     = "FARGATE"
  # One task: the old task stops before the new one starts (0 %, 100 %). Two: one task at a time, so a deployment never
  # takes both down (50 %) and never runs a third (100 %); the task that stops gives up the lease and the other leads
  # within 3 s.
  desired_count                      = var.desired_count
  deployment_minimum_healthy_percent = var.desired_count == 2 ? 50 : 0
  deployment_maximum_percent         = 100
  health_check_grace_period_seconds  = 60
  enable_execute_command             = false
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
    container_port   = 8080
  }

  # With the migration run on apply (migrate.tf), the service takes a new task definition only after it succeeded.
  depends_on = [aws_lb_listener.this, terraform_data.migrate]
}
