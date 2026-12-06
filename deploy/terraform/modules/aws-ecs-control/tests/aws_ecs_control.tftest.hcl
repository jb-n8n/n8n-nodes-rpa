# terraform test for the aws-ecs-control module: plan-only runs against a mocked AWS provider, so no AWS account is
# needed. The random provider is the real one (its ephemeral random_password needs no credentials and is never stored).
# override_during = plan makes the overridden computed values (security group IDs, ARNs, the database address) known at
# plan, so the assertions compare rules, policies and the container definitions with real strings.

mock_provider "aws" {
  override_during = plan

  override_data {
    target = data.aws_vpc.this
    values = { cidr_block = "10.20.0.0/16" }
  }
  override_data {
    target = data.aws_subnet.lb
    values = { cidr_block = "10.20.1.0/24" }
  }
  override_data {
    target = data.aws_subnet.given
    values = { vpc_id = "vpc-0123456789abcdef0" }
  }
  override_resource {
    target = aws_security_group.lb
    values = { id = "sg-0aaaaaaaaaaaaaaaa" }
  }
  override_resource {
    target = aws_security_group.task
    values = { id = "sg-0bbbbbbbbbbbbbbbb" }
  }
  override_resource {
    target = aws_security_group.db
    values = { id = "sg-0cccccccccccccccc" }
  }
  override_resource {
    target = aws_lb.this
    values = {
      arn      = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/net/rpa-control/0123456789abcdef"
      dns_name = "rpa-control-0123456789.elb.eu-west-1.amazonaws.com"
    }
  }
  override_resource {
    target = aws_lb_target_group.this
    values = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/rpa-control/0123456789abcdef" }
  }
  override_resource {
    target = aws_ecs_task_definition.this
    values = { arn = "arn:aws:ecs:eu-west-1:123456789012:task-definition/rpa-control:1" }
  }
  override_resource {
    target = aws_ecs_task_definition.migrate
    values = { arn = "arn:aws:ecs:eu-west-1:123456789012:task-definition/rpa-control-migrate:1" }
  }
  override_resource {
    target = aws_iam_role.execution
    values = { arn = "arn:aws:iam::123456789012:role/rpa-control-execution" }
  }
  override_resource {
    target = aws_iam_role.migrate_execution
    values = { arn = "arn:aws:iam::123456789012:role/rpa-control-migrate-execution" }
  }
  override_resource {
    target = aws_db_instance.this
    values = {
      address = "rpa-control.abcdefghijkl.eu-west-1.rds.amazonaws.com"
      port    = 5432
    }
  }
  override_resource {
    target = aws_db_parameter_group.this
    values = { name = "rpa-control-20261203000000000000000001" }
  }
  override_resource {
    target = aws_secretsmanager_secret.role
    values = { arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-role-AbCdEf" }
  }
}

variables {
  subnet_ids                 = ["subnet-0aaaaaaaaaaaaaaa1", "subnet-0aaaaaaaaaaaaaaa2"]
  cluster_arn                = "arn:aws:ecs:eu-west-1:123456789012:cluster/automation"
  image                      = "ghcr.io/example/rpa-control:0.3.0"
  public_hosts               = ["rpa.example.com"]
  n8n_security_group_ids     = ["sg-0111111111111111a"]
  load_balancer              = { allowed_cidrs = ["198.51.100.0/24"] }
  tls_certificate_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-cert-AbCdEf"
  tls_key_secret_arn         = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-key-AbCdEf"
  database_url_secret_arn    = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-url-AbCdEf"
  database_cidrs             = ["10.20.40.0/24"]
}

run "only_443_reaches_the_service_listener_and_nothing_reaches_the_admin_listener" {
  command = plan

  assert {
    condition = (
      toset([for r in aws_vpc_security_group_ingress_rule.lb_from_machines : "${r.cidr_ipv4} ${r.from_port}-${r.to_port}"]) == toset(["198.51.100.0/24 443-443"]) &&
      alltrue([for r in aws_vpc_security_group_ingress_rule.lb_from_n8n : r.referenced_security_group_id == "sg-0111111111111111a" && r.from_port == 443 && r.to_port == 443])
    )
    error_message = "The load balancer admits 443 only, from the machines' ranges and the n8n security groups."
  }
  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.task_from_lb.referenced_security_group_id == "sg-0aaaaaaaaaaaaaaaa" &&
      aws_vpc_security_group_ingress_rule.task_from_lb.from_port == 8080 && aws_vpc_security_group_ingress_rule.task_from_lb.to_port == 8080 &&
      length(aws_vpc_security_group_ingress_rule.task_admin) == 0
    )
    error_message = "The task admits 8080 from the load balancer only, and nothing on the admin listener by default."
  }
  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.task_from_lb.cidr_ipv4 == null && aws_vpc_security_group_ingress_rule.task_from_lb.cidr_ipv6 == null &&
      aws_vpc_security_group_ingress_rule.task_from_lb.prefix_list_id == null
    )
    error_message = "The service listener's rule names the load balancer's security group, never a CIDR or a prefix list."
  }
  assert {
    condition     = !anytrue([for e in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : e.name == "RPA_CONTROL_TRUSTED_PROXIES"])
    error_message = "network: no trusted proxy; client IP preservation puts the machine's own address on the socket."
  }
  assert {
    condition     = aws_lb_listener.this.port == 443 && aws_lb_listener.this.protocol == "TCP" && aws_lb_target_group.this.port == 8080 && aws_lb_target_group.this.preserve_client_ip == "true"
    error_message = "network: TCP 443 passed through to the service listener, with the machines' own addresses."
  }
  assert {
    # The mocked provider fills the check's path and matcher, which the module leaves unset for TCP, with random text.
    condition     = aws_lb_target_group.this.health_check[0].protocol == "TCP" && aws_lb_target_group.this.health_check[0].port == "traffic-port"
    error_message = "network: the load balancer checks TCP on the service listener, no HTTP request (/healthz needs the health token only the task holds)."
  }
  assert {
    condition     = aws_lb.this.internal == true && aws_ecs_service.this.network_configuration[0].assign_public_ip == false
    error_message = "Internal by default, and the task gets no public IP."
  }
  assert {
    condition     = contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_ADMIN_LISTEN", value = "127.0.0.1:8081" })
    error_message = "Without admin_security_group_ids the admin listener stays on the task's loopback."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].portMappings == [{ name = "service", containerPort = 8080, protocol = "tcp" }]
    error_message = "Only the service listener is a port of the task."
  }
  assert {
    condition     = toset([for m in regexall("resource \"aws_vpc_security_group_ingress_rule\" \"([a-z0-9_]+)\"", join("\n", [file("${path.module}/network.tf"), file("${path.module}/database.tf")])) : m[0]]) == toset(["lb_from_machines", "lb_from_n8n", "task_from_lb", "task_admin", "task_admin_hop", "db_from_task", "db_from_admin"])
    error_message = "network.tf and database.tf may declare only these ingress rules."
  }
  assert {
    condition     = !can(regex("aws_security_group_rule|egress\\s*\\{|ingress\\s*\\{|ip_protocol\\s*=\\s*\"-1\"", join("\n", [for f in fileset(path.module, "*.tf") : file("${path.module}/${f}")])))
    error_message = "No inline or legacy rules and no all-protocol rule anywhere in the module."
  }
}

run "every_secret_is_a_file_and_never_in_the_service_environment" {
  command = plan

  assert {
    condition = alltrue([
      for c in jsondecode(aws_ecs_task_definition.this.container_definitions) : alltrue([
        for e in c.environment : !can(regex("_(KEY|TOKEN|PASSWORD|PASSWD|SECRET|CREDENTIALS?)$", e.name)) && !can(regex("postgres(ql)?://[^@/]*:[^@/]*@", e.value))
      ])
    ])
    error_message = "No environment value looks like a secret or holds a database password."
  }
  assert {
    condition = alltrue([
      for c in jsondecode(aws_ecs_task_definition.this.container_definitions) : alltrue([
        for s in c.secrets : startswith(s.name, "RPA_ECS_") && startswith(s.valueFrom, "arn:aws:secretsmanager:")
      ])
    ])
    error_message = "Secrets come from Secrets Manager by ARN, into RPA_ECS_* names the entry shell writes to files and removes."
  }
  assert {
    condition = (
      strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], "umask 077") &&
      strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], "unset RPA_ECS_DATABASE_URL RPA_ECS_DATABASE_PASSWORD RPA_ECS_DATABASE_CA RPA_ECS_TLS_CERT RPA_ECS_TLS_KEY RPA_ECS_ADMIN_KEY RPA_ECS_METRICS_TOKEN RPA_ECS_AUDIT_HMAC_KEY RPA_ECS_AUDIT_AUTHORIZATION RPA_ECS_AUDIT_CA") &&
      strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], "exec /opt/rpa-control/entrypoint.sh \"$@\"") &&
      !strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], "echo")
    )
    error_message = "The entry shell writes the secrets with umask 077, removes them from its environment, prints nothing, and execs the entrypoint."
  }
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets == [
        { name = "RPA_ECS_DATABASE_URL", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-url-AbCdEf" },
        { name = "RPA_ECS_TLS_CERT", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-cert-AbCdEf" },
        { name = "RPA_ECS_TLS_KEY", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-key-AbCdEf" },
      ] &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_DATABASE_URL_FILE", value = "/tmp/rpa-secrets/database_url" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_TLS_CERT_FILE", value = "/tmp/rpa-secrets/tls_cert.pem" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_TLS_KEY_FILE", value = "/tmp/rpa-secrets/tls_key.pem" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_PUBLIC_HOSTS", value = "rpa.example.com" })
    )
    error_message = "network: the database URL and the TLS certificate and key are files from their secrets."
  }
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].readonlyRootFilesystem == true &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].privileged == false &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].linuxParameters.capabilities.drop == ["ALL"] &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].mountPoints == [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]
    )
    error_message = "A read-only root, no capabilities, and /tmp as the only writable place."
  }
  assert {
    condition     = aws_ecs_task_definition.this.task_role_arn == null && aws_ecs_service.this.enable_execute_command == false
    error_message = "No task role (RPA Control calls no AWS API) and no ECS Exec."
  }
  assert {
    condition     = toset(jsondecode(aws_iam_role_policy.execution.policy).Statement[0].Resource) == toset([var.database_url_secret_arn, var.tls_certificate_secret_arn, var.tls_key_secret_arn])
    error_message = "The execution role reads exactly the task's secrets."
  }
  assert {
    condition = (
      length(jsondecode(aws_ecs_task_definition.this.container_definitions)) == 1 &&
      length(aws_ecs_task_definition.migrate) == 0 && length(aws_iam_role.migrate_execution) == 0 &&
      length(terraform_data.migrate) == 0 && output.migrate_command == null
    )
    error_message = "Without migrate_database_url_secret_arn there is no migration step: no migration task, no run on apply, no command."
  }
}

run "one_replica_and_the_old_task_stops_first" {
  command = plan

  assert {
    condition     = aws_ecs_service.this.desired_count == 1 && aws_ecs_service.this.deployment_minimum_healthy_percent == 0 && aws_ecs_service.this.deployment_maximum_percent == 100
    error_message = "One replica by default; a deployment never runs two at once."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.task_admin_hop) == 0 && length(aws_vpc_security_group_egress_rule.task_admin_hop) == 0
    error_message = "One replica: no rule between tasks."
  }
  assert {
    condition     = aws_ecs_task_definition.this.requires_compatibilities == toset(["FARGATE"]) && aws_ecs_service.this.launch_type == "FARGATE"
    error_message = "Fargate only: on EC2, docker inspect would show the entry shell's secrets."
  }
}

run "the_health_check_waits_a_minute_before_a_task_is_replaced" {
  command = plan

  # /healthz fails while the database is away, and ECS replaces a task whose container check fails. A database failover
  # shorter than a minute must not replace the tasks (RPA Control recovers by itself when the database is back): six
  # failed checks 10 s apart, as the chart's liveness probe. The check runs the image's health command, which sends the
  # health token it reads under /tmp.
  assert {
    condition = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].healthCheck == {
      command     = ["CMD", "node", "/opt/rpa-control/healthcheck.mjs"]
      interval    = 10
      timeout     = 5
      retries     = 6
      startPeriod = 60
    }
    error_message = "The container's health check runs the health command, and the task is unhealthy after six failed checks 10 s apart."
  }
  assert {
    condition     = !strcontains(aws_ecs_task_definition.this.container_definitions, "curl") && !strcontains(aws_ecs_task_definition.this.container_definitions, "wget")
    error_message = "No health check asks /healthz without the health token."
  }
  assert {
    condition = (
      aws_lb_target_group.this.health_check[0].interval == 10 && aws_lb_target_group.this.health_check[0].timeout == 5 &&
      aws_lb_target_group.this.health_check[0].unhealthy_threshold == 6 && aws_lb_target_group.this.health_check[0].healthy_threshold == 2
    )
    error_message = "A target is unhealthy after six failed checks 10 s apart (one minute), healthy again after two."
  }
  assert {
    condition     = aws_ecs_service.this.health_check_grace_period_seconds == 60 && tonumber(aws_lb_target_group.this.deregistration_delay) == 30
    error_message = "The start grace period (60 s) and the deregistration delay (30 s) do not depend on the threshold."
  }
}

run "two_replicas_one_task_at_a_time_and_the_admin_hop_between_the_tasks_only" {
  command = plan

  variables {
    desired_count            = 2
    admin_security_group_ids = ["sg-0eeeeeeeeeeeeeeee"]
    admin_key_secret_arn     = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-admin-AbCdEf"
    admin_key_expires        = "2027-01-31T00:00:00Z"
  }

  assert {
    condition     = aws_ecs_service.this.desired_count == 2 && aws_ecs_service.this.deployment_minimum_healthy_percent == 50 && aws_ecs_service.this.deployment_maximum_percent == 100
    error_message = "Two replicas: a deployment replaces one task at a time, never both down (50 %) and never a third (100 %)."
  }
  assert {
    condition = (
      aws_lb_target_group.this.health_check[0].protocol == "TCP" && aws_lb_target_group.this.health_check[0].port == "traffic-port" &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].healthCheck.command == ["CMD", "node", "/opt/rpa-control/healthcheck.mjs"]
    )
    error_message = "The load balancer checks that the service listener answers, and the container's check asks /healthz, which both replicas pass: the one that does not lead stays healthy."
  }
  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.task_admin_hop[0].security_group_id == "sg-0bbbbbbbbbbbbbbbb" &&
      aws_vpc_security_group_ingress_rule.task_admin_hop[0].referenced_security_group_id == "sg-0bbbbbbbbbbbbbbbb" &&
      aws_vpc_security_group_ingress_rule.task_admin_hop[0].from_port == 8081 && aws_vpc_security_group_ingress_rule.task_admin_hop[0].to_port == 8081 &&
      aws_vpc_security_group_egress_rule.task_admin_hop[0].security_group_id == "sg-0bbbbbbbbbbbbbbbb" &&
      aws_vpc_security_group_egress_rule.task_admin_hop[0].referenced_security_group_id == "sg-0bbbbbbbbbbbbbbbb" &&
      aws_vpc_security_group_egress_rule.task_admin_hop[0].from_port == 8081 && aws_vpc_security_group_egress_rule.task_admin_hop[0].to_port == 8081
    )
    error_message = "The tasks reach each other's admin listener (8081) and no other port of each other, for the admin hop to the leader."
  }
  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.task_from_lb.from_port == 8080 && aws_lb_target_group.this.port == 8080 &&
      length(aws_vpc_security_group_ingress_rule.task_admin) == 1
    )
    error_message = "The admin listener is still reached by the admin security groups only, never through the load balancer."
  }
}

run "two_replicas_without_admin_hosts_open_nothing_between_the_tasks" {
  command = plan

  variables {
    desired_count = 2
  }

  assert {
    condition = (
      length(aws_vpc_security_group_ingress_rule.task_admin_hop) == 0 && length(aws_vpc_security_group_egress_rule.task_admin_hop) == 0 &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_ADMIN_LISTEN", value = "127.0.0.1:8081" })
    )
    error_message = "Without admin_security_group_ids the admin listener stays on the task's loopback and no rule opens it between the tasks."
  }
}

run "two_replicas_behind_an_application_load_balancer_balance_round_robin" {
  command = plan

  variables {
    desired_count = 2
    load_balancer = {
      type            = "application"
      subnet_ids      = ["subnet-0bbbbbbbbbbbbbbb1"]
      allowed_cidrs   = ["198.51.100.0/24"]
      certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/01234567-89ab-cdef-0123-456789abcdef"
    }
    tls_certificate_secret_arn = null
    tls_key_secret_arn         = null
  }

  assert {
    condition     = aws_lb_target_group.this.load_balancing_algorithm_type == "round_robin"
    error_message = "Round robin, never least outstanding requests: the replica that does not lead holds no request and would get every one."
  }
  assert {
    condition = (
      aws_lb_target_group.this.health_check[0].protocol == "HTTP" && aws_lb_target_group.this.health_check[0].path == "/healthz" &&
      aws_lb_target_group.this.health_check[0].matcher == "401" && aws_lb_target_group.this.health_check[0].port == "traffic-port"
    )
    error_message = "application: the load balancer cannot check TCP, so it asks /healthz without a credential and takes the 401 as the process answering."
  }
}

run "refuses_three_replicas" {
  command = plan

  variables {
    desired_count = 3
  }

  expect_failures = [var.desired_count]
}

run "tls_at_an_application_load_balancer" {
  command = plan

  variables {
    load_balancer = {
      type            = "application"
      internal        = false
      subnet_ids      = ["subnet-0bbbbbbbbbbbbbbb1"]
      allowed_cidrs   = ["0.0.0.0/0"]
      certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/01234567-89ab-cdef-0123-456789abcdef"
    }
    tls_certificate_secret_arn = null
    tls_key_secret_arn         = null
  }

  assert {
    condition = (
      aws_lb_listener.this.protocol == "HTTPS" && aws_lb_listener.this.port == 443 &&
      aws_lb_listener.this.certificate_arn == "arn:aws:acm:eu-west-1:123456789012:certificate/01234567-89ab-cdef-0123-456789abcdef" &&
      aws_lb_listener.this.ssl_policy == "ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09" &&
      aws_lb_target_group.this.protocol == "HTTP" && aws_lb.this.drop_invalid_header_fields == true
    )
    error_message = "application: HTTPS 443 with the ACM certificate and a TLS 1.2+ policy with hybrid post-quantum key exchange, plain HTTP to the service listener."
  }
  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_TRUSTED_PROXIES", value = "10.20.1.0/24" }) &&
      !anytrue([for e in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : startswith(e.name, "RPA_CONTROL_TLS_")])
    )
    error_message = "application: RPA Control believes the load balancer's subnets and serves no TLS itself."
  }
  assert {
    condition     = aws_lb.this.xff_header_processing_mode == "append"
    error_message = "application: the load balancer appends the address it saw to X-Forwarded-For, the rightmost hop RPA Control reads."
  }
  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.task_from_lb.referenced_security_group_id == "sg-0aaaaaaaaaaaaaaaa" &&
      aws_vpc_security_group_ingress_rule.task_from_lb.cidr_ipv4 == null && aws_vpc_security_group_ingress_rule.task_from_lb.cidr_ipv6 == null &&
      length(aws_vpc_security_group_ingress_rule.task_admin) == 0
    )
    error_message = "application: the service listener only from the load balancer's security group, the admin listener from nothing."
  }
  assert {
    condition     = aws_lb.this.internal == false
    error_message = "load_balancer.internal false makes it internet-facing."
  }
}

run "the_service_task_runs_one_container_without_the_owner_secret" {
  command = plan

  variables {
    migrate_database_url_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf"
  }

  assert {
    condition = (
      length(jsondecode(aws_ecs_task_definition.this.container_definitions)) == 1 &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].name == "rpa-control" &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].command == ["serve"] &&
      !can(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].dependsOn) &&
      [for v in aws_ecs_task_definition.this.volume : v.name] == ["tmp"]
    )
    error_message = "The service's task runs RPA Control alone: no migrate container, no dependsOn, one /tmp volume."
  }
  assert {
    condition = (
      !strcontains(aws_ecs_task_definition.this.container_definitions, "db-owner") &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets[0] == { name = "RPA_ECS_DATABASE_URL", valueFrom = var.database_url_secret_arn }
    )
    error_message = "The service's task names the runtime role's secret and never the owner role's."
  }
  assert {
    condition = (
      !strcontains(aws_iam_role_policy.execution.policy, "db-owner") &&
      toset(jsondecode(aws_iam_role_policy.execution.policy).Statement[0].Resource) == toset([var.database_url_secret_arn, var.tls_certificate_secret_arn, var.tls_key_secret_arn])
    )
    error_message = "The service's execution role cannot read the owner role's secret."
  }
}

run "a_one_off_migration_task_with_the_owner_role_only" {
  command = plan

  variables {
    migrate_database_url_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf"
  }

  assert {
    condition = (
      aws_ecs_task_definition.migrate[0].family == "rpa-control-migrate" &&
      aws_ecs_task_definition.migrate[0].requires_compatibilities == toset(["FARGATE"]) &&
      aws_ecs_task_definition.migrate[0].task_role_arn == null &&
      aws_ecs_task_definition.migrate[0].execution_role_arn == "arn:aws:iam::123456789012:role/rpa-control-migrate-execution" &&
      [for v in aws_ecs_task_definition.migrate[0].volume : v.name] == ["tmp"] &&
      length(jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)) == 1
    )
    error_message = "The migration is a task definition of its own, on Fargate, with its own execution role, no task role and its own /tmp."
  }
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].name == "migrate" &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].image == var.image &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].essential == true &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].command == ["migrate"] &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].secrets == [{ name = "RPA_ECS_DATABASE_URL", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf" }] &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].mountPoints == [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }] &&
      contains(jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].environment, { name = "RPA_CONTROL_DATABASE_URL_FILE", value = "/tmp/rpa-secrets/database_url" })
    )
    error_message = "The migrate container runs entrypoint.sh migrate with the same image and the owner role's URL only, as a file."
  }
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].readonlyRootFilesystem == true &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].privileged == false &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].linuxParameters.capabilities.drop == ["ALL"] &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].entryPoint == jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].logConfiguration == jsondecode(aws_ecs_task_definition.this.container_definitions)[0].logConfiguration
    )
    error_message = "The migrate container has the service's hardening, entry shell and log configuration."
  }
  assert {
    condition = (
      jsondecode(aws_iam_role_policy.migrate_execution[0].policy).Statement[0].Resource == ["arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf"] &&
      length([for s in jsondecode(aws_iam_role_policy.migrate_execution[0].policy).Statement : s if s.Action == "secretsmanager:GetSecretValue"]) == 1 &&
      !strcontains(aws_iam_role_policy.migrate_execution[0].policy, "db-url") && !strcontains(aws_iam_role_policy.migrate_execution[0].policy, "tls-")
    )
    error_message = "The migration's execution role reads the owner role's secret and no other."
  }
}

run "the_migration_runs_on_apply_before_the_service" {
  command = plan

  variables {
    migrate_database_url_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf"
  }

  assert {
    condition = (
      length(terraform_data.migrate) == 1 &&
      terraform_data.migrate[0].triggers_replace == "arn:aws:ecs:eu-west-1:123456789012:task-definition/rpa-control-migrate:1" &&
      terraform_data.migrate[0].input == {
        RPA_CLUSTER           = "arn:aws:ecs:eu-west-1:123456789012:cluster/automation"
        RPA_REGION            = "eu-west-1"
        RPA_TASK_DEFINITION   = "arn:aws:ecs:eu-west-1:123456789012:task-definition/rpa-control-migrate:1"
        RPA_SUBNETS           = "subnet-0aaaaaaaaaaaaaaa1,subnet-0aaaaaaaaaaaaaaa2"
        RPA_SECURITY_GROUP    = "sg-0bbbbbbbbbbbbbbbb"
        RPA_LOG_GROUP         = "/ecs/rpa-control"
        RPA_LOG_STREAM_PREFIX = "rpa-control"
      }
    )
    error_message = "Each new migration task definition (a new image, a changed setting) is run once on apply, in the task's subnets and security group, and the script gets names and IDs only, never a secret."
  }
  assert {
    condition = (
      can(regex("depends_on\\s*=\\s*\\[aws_lb_listener\\.this, terraform_data\\.migrate\\]", file("${path.module}/main.tf"))) &&
      can(regex("interpreter\\s*=\\s*\\[\"sh\"\\]\\s+command\\s*=\\s*\"\\$\\{path\\.module\\}/scripts/run-migration\\.sh\"\\s+environment\\s*=\\s*self\\.input", file("${path.module}/migrate.tf")))
    )
    error_message = "The service waits for the migration, which runs the module's script with the input above as its only values."
  }
  assert {
    condition = (
      startswith(file("${path.module}/scripts/run-migration.sh"), "#!/bin/sh\n") &&
      can(regex("(?m)^set -eu$", file("${path.module}/scripts/run-migration.sh"))) &&
      !can(regex("set -[a-z]*x|set -o xtrace|describe-tasks[^\\n]*--output json|overrides", file("${path.module}/scripts/run-migration.sh")))
    )
    error_message = "The script stops on the first error, never traces its commands, and never prints the task's overrides or a describe-tasks dump."
  }
  assert {
    condition     = strcontains(output.migrate_command, "aws ecs run-task --region eu-west-1 --cluster arn:aws:ecs:eu-west-1:123456789012:cluster/automation --task-definition rpa-control-migrate --launch-type FARGATE")
    error_message = "The module outputs the command that runs the migration by hand."
  }
}

run "the_opt_out_runs_no_migration_on_apply" {
  command = plan

  variables {
    migrate_database_url_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf"
    migrate_on_apply                = false
  }

  assert {
    condition     = length(terraform_data.migrate) == 0 && length(aws_ecs_task_definition.migrate) == 1 && length(aws_iam_role.migrate_execution) == 1
    error_message = "migrate_on_apply = false: the migration task is made, but apply does not run it."
  }
  assert {
    condition = (
      strcontains(output.migrate_command, "--task-definition rpa-control-migrate --launch-type FARGATE") &&
      strcontains(output.migrate_command, "subnets=[subnet-0aaaaaaaaaaaaaaa1,subnet-0aaaaaaaaaaaaaaa2],securityGroups=[sg-0bbbbbbbbbbbbbbbb],assignPublicIp=DISABLED") &&
      strcontains(output.migrate_command, "aws ecs wait tasks-stopped") &&
      strcontains(output.migrate_command, "exitCode") &&
      !strcontains(output.migrate_command, "secretsmanager")
    )
    error_message = "The command runs the latest migration task definition in the task's network, waits for it and prints its exit code, naming no secret."
  }
  assert {
    condition     = anytrue([for n in output.notes : strcontains(n, "migrate_command")])
    error_message = "The notes say to run migrate_command before each upgrade."
  }
}

run "a_rollback_by_one_release_allows_the_newer_schema_in_both_tasks" {
  command = plan

  variables {
    migrate_database_url_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf"
    allow_newer_schema              = true
  }

  assert {
    condition = alltrue([for c in concat(jsondecode(aws_ecs_task_definition.this.container_definitions), jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)) :
      contains(c.environment, { name = "RPA_CONTROL_ALLOW_NEWER_SCHEMA", value = "1" })
    ])
    error_message = "allow_newer_schema sets RPA_CONTROL_ALLOW_NEWER_SCHEMA=1 for the migration task and for RPA Control."
  }
}

run "the_newer_schema_is_refused_by_default" {
  command = plan

  assert {
    condition = alltrue([for c in jsondecode(aws_ecs_task_definition.this.container_definitions) :
      contains(c.environment, { name = "RPA_CONTROL_ALLOW_NEWER_SCHEMA", value = "0" })
    ])
    error_message = "Without allow_newer_schema, RPA Control refuses a schema newer than its build."
  }
}

run "an_rds_database_with_generated_role_passwords" {
  command = plan

  variables {
    database_url_secret_arn = null
    database_cidrs          = []
    database_ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                     = { admin_security_group_ids = ["sg-0dddddddddddddddd"] }
  }

  assert {
    condition = (
      aws_db_instance.this[0].publicly_accessible == false && aws_db_instance.this[0].storage_encrypted == true &&
      aws_db_instance.this[0].manage_master_user_password == true && aws_db_instance.this[0].deletion_protection == true &&
      aws_db_instance.this[0].multi_az == true && aws_db_instance.this[0].backup_retention_period == 7 &&
      aws_db_instance.this[0].skip_final_snapshot == false && aws_db_instance.this[0].password == null
    )
    error_message = "RDS: private, encrypted, Multi-AZ, backed up, protected, with an RDS-managed master password."
  }
  assert {
    condition     = aws_db_instance.this[0].allocated_storage == 20 && aws_db_instance.this[0].max_allocated_storage == 100
    error_message = "RDS: 20 GiB to start, and storage autoscaling up to 100 GiB by default, so a growing database does not fill its disk."
  }
  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.db_from_task[0].referenced_security_group_id == "sg-0bbbbbbbbbbbbbbbb" &&
      aws_vpc_security_group_ingress_rule.db_from_admin["0"].referenced_security_group_id == "sg-0dddddddddddddddd" &&
      aws_vpc_security_group_egress_rule.task_database["0"].referenced_security_group_id == "sg-0cccccccccccccccc"
    )
    error_message = "The database admits the task (and the admin host) only; the task's egress goes to the database's security group."
  }
  assert {
    condition = (
      length(jsondecode(aws_ecs_task_definition.this.container_definitions)) == 1 &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, {
        name  = "RPA_CONTROL_DATABASE_URL"
        value = "postgres://rpa_control_app@rpa-control.abcdefghijkl.eu-west-1.rds.amazonaws.com:5432/rpa_control?sslmode=verify-full&sslrootcert=/tmp/rpa-secrets/database_ca.pem"
      }) &&
      contains(jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].environment, {
        name  = "RPA_CONTROL_DATABASE_URL"
        value = "postgres://rpa_control_owner@rpa-control.abcdefghijkl.eu-west-1.rds.amazonaws.com:5432/rpa_control?sslmode=verify-full&sslrootcert=/tmp/rpa-secrets/database_ca.pem"
      }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_DATABASE_PASSWORD_FILE", value = "/tmp/rpa-secrets/database_password" }) &&
      contains(jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].environment, { name = "RPA_CONTROL_DATABASE_PASSWORD_FILE", value = "/tmp/rpa-secrets/database_password" })
    )
    error_message = "RDS: the runtime role runs RPA Control, the owner role migrates in a task of its own, each URL without a password, TLS checked."
  }
  assert {
    # The mock gives both role secrets the same ARN, so the given-database runs above check which one each task reads.
    condition = (
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets[0] == { name = "RPA_ECS_DATABASE_PASSWORD", valueFrom = aws_secretsmanager_secret.role["app"].arn } &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].secrets == [{ name = "RPA_ECS_DATABASE_PASSWORD", valueFrom = aws_secretsmanager_secret.role["owner"].arn }] &&
      !strcontains(aws_iam_role_policy.migrate_execution[0].policy, "rds!") && length(terraform_data.migrate) == 1
    )
    error_message = "RDS: the service reads the runtime role's password, the migration task the owner's only (never the master secret), and the migration runs on apply."
  }
  assert {
    condition     = alltrue([for v in aws_secretsmanager_secret_version.role : v.secret_string_wo_version == 1])
    error_message = "The role passwords are written write-only, once."
  }
  assert {
    # The README's first install runs terraform apply -target=...aws_ecs_task_definition.migrate: a target brings only
    # what it depends on, and the migration task cannot start while its role's secret has no value.
    condition = (
      length(aws_secretsmanager_secret_version.role) == 2 &&
      can(regex("(?s)resource \"aws_ecs_task_definition\" \"migrate\" \\{.*depends_on\\s*=\\s*\\[[^\\]]*\\baws_secretsmanager_secret_version\\.role\\b[^\\]]*\\].*resource \"terraform_data\" \"migrate\"", file("${path.module}/migrate.tf")))
    )
    error_message = "The migration task definition depends on the role passwords' secret versions, so a targeted apply of it writes them too."
  }
  assert {
    # The mock gives both role secrets the same ARN; the RDS-managed master secret is named rds!db-<id>.
    condition = !strcontains(aws_iam_role_policy.execution.policy, "rds!") && toset(jsondecode(aws_iam_role_policy.execution.policy).Statement[0].Resource) == toset([
      "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-role-AbCdEf", var.tls_certificate_secret_arn, var.tls_key_secret_arn,
    ])
    error_message = "The execution role reads the role passwords and the TLS secrets, never the RDS master secret."
  }
}

run "an_rds_database_on_postgresql_18_prefers_post_quantum_key_exchange" {
  command = plan

  variables {
    database_url_secret_arn = null
    database_cidrs          = []
    database_ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                     = {}
  }

  assert {
    condition = (
      aws_db_instance.this[0].engine_version == "18" &&
      aws_db_parameter_group.this[0].family == "postgres18" &&
      length(aws_db_parameter_group.this[0].parameter) == 1 &&
      alltrue([for p in aws_db_parameter_group.this[0].parameter : p.name == "ssl_groups" && p.value == "X25519MLKEM768:X25519:prime256v1" && p.apply_method == "immediate"]) &&
      aws_db_instance.this[0].parameter_group_name == "rpa-control-20261203000000000000000001"
    )
    error_message = "PostgreSQL 18 by default, with ssl_groups offering the hybrid ML-KEM group first and nothing else changed."
  }
}

run "an_rds_database_on_postgresql_16_or_17_keeps_the_default_parameter_group" {
  command = plan

  variables {
    database_url_secret_arn = null
    database_cidrs          = []
    database_ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                     = { engine_version = "17.6" }
  }

  assert {
    condition     = aws_db_instance.this[0].engine_version == "17.6" && length(aws_db_parameter_group.this) == 0
    error_message = "PostgreSQL 16 and 17 cannot select a hybrid group: no parameter group, RDS's default."
  }
}

run "refuses_an_rds_engine_version_that_is_not_a_version" {
  command = plan

  variables {
    database_url_secret_arn = null
    database_cidrs          = []
    database_ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                     = { engine_version = "latest" }
  }

  expect_failures = [var.rds]
}

run "an_rds_database_with_a_storage_ceiling_of_its_own_or_none" {
  command = plan

  variables {
    database_url_secret_arn = null
    database_cidrs          = []
    database_ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                     = { allocated_storage = 100, max_allocated_storage = 110 }
  }

  assert {
    condition     = aws_db_instance.this[0].allocated_storage == 100 && aws_db_instance.this[0].max_allocated_storage == 110
    error_message = "A ceiling 10 % above the allocated storage is the least RDS takes."
  }
}

run "an_rds_database_without_storage_autoscaling" {
  command = plan

  variables {
    database_url_secret_arn = null
    database_cidrs          = []
    database_ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                     = { max_allocated_storage = 0 }
  }

  assert {
    condition     = aws_db_instance.this[0].allocated_storage == 20 && aws_db_instance.this[0].max_allocated_storage == 0
    error_message = "rds.max_allocated_storage = 0 turns storage autoscaling off."
  }
}

run "refuses_a_storage_ceiling_less_than_10_percent_above_the_allocated_storage" {
  command = plan

  variables {
    database_url_secret_arn = null
    database_cidrs          = []
    database_ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                     = { allocated_storage = 100, max_allocated_storage = 109 }
  }

  expect_failures = [var.rds]
}

run "the_admin_listener_for_admin_hosts_only" {
  command = plan

  variables {
    admin_security_group_ids = ["sg-0eeeeeeeeeeeeeeee"]
    admin_key_secret_arn     = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-admin-AbCdEf"
    admin_key_expires        = "2027-01-31T00:00:00Z"
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.task_admin["0"].referenced_security_group_id == "sg-0eeeeeeeeeeeeeeee" &&
      aws_vpc_security_group_ingress_rule.task_admin["0"].from_port == 8081 &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_ADMIN_LISTEN", value = "8081" }) &&
      aws_lb_target_group.this.port == 8080
    )
    error_message = "The admin listener is on the task's address for the admin security groups only, never behind the load balancer."
  }
  assert {
    condition = (
      anytrue([for n in output.notes : strcontains(n, "It serves HTTPS with the task's certificate") && strcontains(n, "checks the name rpa.example.com")]) &&
      !anytrue([for n in output.notes : strcontains(n, "plain HTTP")])
    )
    error_message = "With TLS in the task the notes say the admin listener serves HTTPS with the task's certificate, and which name to check."
  }
  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets, { name = "RPA_ECS_ADMIN_KEY", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-admin-AbCdEf" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_ADMIN_KEY_EXPIRES", value = "2027-01-31T00:00:00Z" })
    )
    error_message = "The admin key is a file from its secret, with its expiry."
  }
}

run "the_metrics_token_is_a_file_from_its_secret" {
  command = plan

  variables {
    admin_security_group_ids        = ["sg-0eeeeeeeeeeeeeeee"]
    metrics_token_secret_arn        = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-metrics-AbCdEf"
    migrate_database_url_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf"
  }

  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets, { name = "RPA_ECS_METRICS_TOKEN", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-metrics-AbCdEf" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_METRICS_TOKEN_FILE", value = "/tmp/rpa-secrets/metrics_token" }) &&
      strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], "put metrics_token \"$${RPA_ECS_METRICS_TOKEN:-}\"") &&
      contains(jsondecode(aws_iam_role_policy.execution.policy).Statement[0].Resource, "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-metrics-AbCdEf") &&
      !anytrue([for n in output.notes : strcontains(n, "/metrics refuses")])
    )
    error_message = "The metrics token is a file from its secret, written by the entry shell, read by the execution role."
  }
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].secrets == [{ name = "RPA_ECS_DATABASE_URL", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf" }]
    )
    error_message = "The migration task gets no metrics token."
  }
  assert {
    condition     = !contains(keys(jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0]), "healthCheck")
    error_message = "The migration task has no health check: it runs once and stops."
  }
}

run "with_tls_at_an_application_load_balancer_the_admin_listener_is_plain_http" {
  command = plan

  variables {
    load_balancer = {
      type            = "application"
      internal        = false
      subnet_ids      = ["subnet-0bbbbbbbbbbbbbbb1"]
      allowed_cidrs   = ["0.0.0.0/0"]
      certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/01234567-89ab-cdef-0123-456789abcdef"
    }
    tls_certificate_secret_arn = null
    tls_key_secret_arn         = null
    admin_security_group_ids   = ["sg-0eeeeeeeeeeeeeeee"]
  }

  assert {
    condition = (
      !anytrue([for e in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : startswith(e.name, "RPA_CONTROL_TLS_")]) &&
      anytrue([for n in output.notes : strcontains(n, "plain HTTP inside the VPC") && strcontains(n, "the admin key and the metrics token cross it in clear")]) &&
      !anytrue([for n in output.notes : strcontains(n, "serves HTTPS")])
    )
    error_message = "With TLS at an application load balancer there is no certificate in the task, and the notes say the admin listener is plain HTTP inside the VPC and what crosses it."
  }
}

run "metrics_are_refused_without_a_token" {
  command = plan

  variables {
    admin_security_group_ids = ["sg-0eeeeeeeeeeeeeeee"]
  }

  assert {
    condition = (
      !strcontains(aws_ecs_task_definition.this.container_definitions, "METRICS_TOKEN_FILE") &&
      anytrue([for n in output.notes : strcontains(n, "/metrics refuses every request")])
    )
    error_message = "Without metrics_token_secret_arn no token file is set, and the notes say /metrics refuses every request."
  }
}

run "audit_delivery_is_off_by_default" {
  command = plan

  assert {
    condition = (
      !anytrue([for e in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : startswith(e.name, "RPA_CONTROL_AUDIT_") || e.name == "RPA_ECS_AUDIT_CA"]) &&
      !anytrue([for s in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets : startswith(s.name, "RPA_ECS_AUDIT_")]) &&
      length(aws_vpc_security_group_egress_rule.task_audit) == 0
    )
    error_message = "Without audit_url nothing of audit delivery is in the task or its security group: events stay in the database."
  }
}

run "audit_delivery_with_its_key_from_secrets_manager" {
  command = plan

  variables {
    audit_url                 = "https://siem.example.com:8443/rpa-audit"
    audit_hmac_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-AbCdEf"
    audit_ca_pem              = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    audit_cidrs               = ["192.0.2.10/32"]
  }

  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_AUDIT_URL", value = "https://siem.example.com:8443/rpa-audit" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_AUDIT_HMAC_KEY_FILE", value = "/tmp/rpa-secrets/audit_hmac_key" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_AUDIT_CA_FILE", value = "/tmp/rpa-secrets/audit_ca.pem" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets, { name = "RPA_ECS_AUDIT_HMAC_KEY", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-AbCdEf" }) &&
      strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], "put audit_hmac_key")
    )
    error_message = "The audit key is a file the entry shell writes from its secret; the address and the CA file are settings."
  }
  assert {
    condition     = contains(jsondecode(aws_iam_role_policy.execution.policy).Statement[0].Resource, var.audit_hmac_key_secret_arn)
    error_message = "The execution role reads the audit key's secret."
  }
  assert {
    condition = (
      length(aws_vpc_security_group_egress_rule.task_audit) == 1 &&
      aws_vpc_security_group_egress_rule.task_audit["192.0.2.10/32"].cidr_ipv4 == "192.0.2.10/32" &&
      aws_vpc_security_group_egress_rule.task_audit["192.0.2.10/32"].from_port == 8443 &&
      aws_vpc_security_group_egress_rule.task_audit["192.0.2.10/32"].to_port == 8443
    )
    error_message = "The task reaches the collector's ranges on the address's port, nothing more."
  }
}

run "audit_delivery_on_443_when_the_address_names_no_port" {
  command = plan

  variables {
    audit_url                 = "https://siem.example.com/rpa-audit"
    audit_hmac_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-AbCdEf"
    audit_cidrs               = ["192.0.2.10/32"]
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.task_audit["192.0.2.10/32"].from_port == 443 &&
      !anytrue([for e in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : e.name == "RPA_CONTROL_AUDIT_CA_FILE"])
    )
    error_message = "Without a port the collector is reached on 443; without audit_ca_pem only the public CAs are trusted."
  }
  assert {
    condition = (
      !anytrue([for e in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : e.name == "RPA_CONTROL_AUDIT_AUTHORIZATION_FILE"]) &&
      !anytrue([for s in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets : s.name == "RPA_ECS_AUDIT_AUTHORIZATION"])
    )
    error_message = "Without audit_authorization_secret_arn no Authorization header is sent."
  }
}

run "audit_delivery_with_an_authorization_value_from_secrets_manager" {
  command = plan

  variables {
    audit_url                      = "https://siem.example.com/rpa-audit"
    audit_hmac_key_secret_arn      = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-AbCdEf"
    audit_authorization_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-authorization-GhIjKl"
    audit_cidrs                    = ["192.0.2.10/32"]
  }

  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_CONTROL_AUDIT_AUTHORIZATION_FILE", value = "/tmp/rpa-secrets/audit_authorization" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets, { name = "RPA_ECS_AUDIT_AUTHORIZATION", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-authorization-GhIjKl" }) &&
      strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], "put audit_authorization \"$${RPA_ECS_AUDIT_AUTHORIZATION:-}\"") &&
      !anytrue([for e in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : strcontains(e.value, "rpa-control-audit-authorization")])
    )
    error_message = "The collector's Authorization value is a file the entry shell writes from its secret, like the HMAC key; only the file's path is a setting."
  }
  assert {
    condition     = contains(jsondecode(aws_iam_role_policy.execution.policy).Statement[0].Resource, var.audit_authorization_secret_arn)
    error_message = "The execution role reads the Authorization value's secret."
  }
}

run "refuses_an_audit_address_without_its_key" {
  command = plan
  variables {
    audit_url   = "https://siem.example.com/rpa-audit"
    audit_cidrs = ["192.0.2.10/32"]
  }
  expect_failures = [var.audit_hmac_key_secret_arn]
}

run "refuses_an_audit_address_over_plain_http" {
  command = plan
  variables {
    audit_url                 = "http://siem.example.com/rpa-audit"
    audit_hmac_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-AbCdEf"
    audit_cidrs               = ["192.0.2.10/32"]
  }
  expect_failures = [var.audit_url]
}

run "refuses_an_audit_address_without_the_collector_ranges" {
  command = plan
  variables {
    audit_url                 = "https://siem.example.com/rpa-audit"
    audit_hmac_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-AbCdEf"
  }
  expect_failures = [var.audit_cidrs]
}

run "refuses_an_audit_key_without_the_address" {
  command = plan
  variables {
    audit_hmac_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-AbCdEf"
  }
  expect_failures = [var.audit_hmac_key_secret_arn]
}

run "refuses_an_audit_authorization_without_the_address" {
  command = plan
  variables {
    audit_authorization_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-authorization-GhIjKl"
  }
  expect_failures = [var.audit_authorization_secret_arn]
}

run "refuses_an_audit_authorization_that_is_not_a_secret_arn" {
  command = plan
  variables {
    audit_url                      = "https://siem.example.com/rpa-audit"
    audit_hmac_key_secret_arn      = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-AbCdEf"
    audit_authorization_secret_arn = "Bearer abc"
    audit_cidrs                    = ["192.0.2.10/32"]
  }
  expect_failures = [var.audit_authorization_secret_arn]
}

run "no_variable_takes_a_secret_value" {
  command = plan

  assert {
    condition = alltrue([
      for m in regexall("variable \"([a-z0-9_]+)\"", file("${path.module}/variables.tf")) :
      !can(regex("token|password|secret|api_key|_key$", m[0])) || endswith(m[0], "_secret_arn") || endswith(m[0], "_kms_key_arns")
    ])
    error_message = "A variable may name a secret by ARN only, never carry one."
  }
}

run "refuses_an_application_load_balancer_without_subnets_of_its_own" {
  command = plan
  variables {
    load_balancer = {
      type            = "application"
      allowed_cidrs   = ["198.51.100.0/24"]
      certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/01234567-89ab-cdef-0123-456789abcdef"
    }
    tls_certificate_secret_arn = null
    tls_key_secret_arn         = null
  }
  expect_failures = [var.load_balancer]
}

run "refuses_an_application_load_balancer_in_the_task_subnets" {
  command = plan
  variables {
    load_balancer = {
      type            = "application"
      subnet_ids      = ["subnet-0aaaaaaaaaaaaaaa1", "subnet-0bbbbbbbbbbbbbbb1"]
      allowed_cidrs   = ["198.51.100.0/24"]
      certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/01234567-89ab-cdef-0123-456789abcdef"
    }
    tls_certificate_secret_arn = null
    tls_key_secret_arn         = null
  }
  expect_failures = [var.load_balancer]
}

run "refuses_both_database_choices" {
  command = plan
  variables {
    database_ca_pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds             = {}
  }
  expect_failures = [var.database_url_secret_arn]
}

run "refuses_rds_without_the_ca" {
  command = plan
  variables {
    database_url_secret_arn = null
    database_cidrs          = []
    rds                     = {}
  }
  expect_failures = [var.database_ca_pem]
}

run "refuses_tls_in_the_task_without_a_key" {
  command = plan
  variables {
    tls_key_secret_arn = null
  }
  expect_failures = [var.tls_key_secret_arn]
}

run "refuses_an_application_load_balancer_without_a_certificate" {
  command = plan
  variables {
    load_balancer              = { type = "application", allowed_cidrs = ["198.51.100.0/24"] }
    tls_certificate_secret_arn = null
    tls_key_secret_arn         = null
  }
  expect_failures = [var.load_balancer]
}

run "refuses_an_admin_key_without_expiry" {
  command = plan
  variables {
    admin_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-admin-AbCdEf"
  }
  expect_failures = [var.admin_key_expires]
}

run "refuses_a_url_as_public_host" {
  command = plan
  variables {
    public_hosts = ["https://rpa.example.com"]
  }
  expect_failures = [var.public_hosts]
}

run "refuses_a_given_database_without_its_ranges" {
  command = plan
  variables {
    database_cidrs = []
  }
  expect_failures = [var.database_cidrs]
}

run "the_vpc_is_the_subnets" {
  command = plan

  assert {
    condition = (
      aws_security_group.task.vpc_id == "vpc-0123456789abcdef0" && aws_security_group.lb.vpc_id == "vpc-0123456789abcdef0" &&
      data.aws_vpc.this.id == "vpc-0123456789abcdef0"
    )
    error_message = "Without vpc_id the module takes the VPC of subnet_ids."
  }
}

run "a_vpc_id_given_is_used_when_it_is_the_subnets" {
  command = plan
  variables {
    vpc_id = "vpc-0123456789abcdef0"
  }
  assert {
    condition     = aws_security_group.task.vpc_id == "vpc-0123456789abcdef0"
    error_message = "A vpc_id that is the subnets' VPC plans as before."
  }
}

run "refuses_a_vpc_id_that_is_not_the_subnets" {
  command = plan
  variables {
    vpc_id = "vpc-0fedcba9876543210"
  }
  expect_failures = [data.aws_vpc.this]
}

run "refuses_subnets_in_two_vpcs" {
  command = plan
  override_data {
    target = data.aws_subnet.given["subnet-0aaaaaaaaaaaaaaa2"]
    values = { vpc_id = "vpc-0fedcba9876543210" }
  }
  expect_failures = [data.aws_vpc.this]
}
