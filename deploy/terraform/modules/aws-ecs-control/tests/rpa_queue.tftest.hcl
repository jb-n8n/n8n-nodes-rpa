# terraform test for the internal input internal_rpa_queue_module, with which the aws-ecs-queue module runs RPA Queue on
# these resources. Plan only, against a mocked AWS provider, as aws_ecs_control.tftest.hcl.
# - RPA Control renders exactly as before the input existed: the whole environment of both containers, the entry shell,
#   every name and every description a plan compares (a changed security group or parameter group description would
#   replace it). An existing install therefore plans no change.
# - With the input, the same resources run RPA Queue: its settings prefix, paths, database names and descriptions, an
#   internal load balancer for n8n only, and no machine switch.
# - The input is refused when it is not the path of the aws-ecs-queue module next to this one. Run from this folder,
#   "../aws-ecs-queue" is that path.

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
      arn      = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/net/service/0123456789abcdef"
      dns_name = "service-0123456789.elb.eu-west-1.amazonaws.com"
    }
  }
  override_resource {
    target = aws_lb_target_group.this
    values = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/service/0123456789abcdef" }
  }
  override_resource {
    target = aws_ecs_task_definition.this
    values = { arn = "arn:aws:ecs:eu-west-1:123456789012:task-definition/service:1" }
  }
  override_resource {
    target = aws_ecs_task_definition.migrate
    values = { arn = "arn:aws:ecs:eu-west-1:123456789012:task-definition/service-migrate:1" }
  }
  override_resource {
    target = aws_iam_role.execution
    values = { arn = "arn:aws:iam::123456789012:role/service-execution" }
  }
  override_resource {
    target = aws_iam_role.migrate_execution
    values = { arn = "arn:aws:iam::123456789012:role/service-migrate-execution" }
  }
  override_resource {
    target = aws_db_instance.this
    values = {
      address = "database.abcdefghijkl.eu-west-1.rds.amazonaws.com"
      port    = 5432
    }
  }
  override_resource {
    target = aws_db_parameter_group.this
    values = { name = "service-20261205000000000000000001" }
  }
  override_resource {
    target = aws_secretsmanager_secret.role
    values = { arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:service-db-role-AbCdEf" }
  }
}

# The defaults of aws_ecs_control.tftest.hcl: an RPA Control install with a database you run.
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

run "rpa_control_with_a_given_database_renders_as_before" {
  command = plan

  assert {
    condition = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment == [
      { name = "RPA_CONTROL_PUBLIC_HOSTS", value = "rpa.example.com" },
      { name = "RPA_CONTROL_SERVICE_LISTEN", value = "8080" },
      { name = "RPA_CONTROL_ADMIN_LISTEN", value = "127.0.0.1:8081" },
      { name = "RPA_CONTROL_APPROVE_NEW_MACHINES", value = "0" },
      { name = "RPA_CONTROL_REQUIRE_POLICY", value = "0" },
      { name = "RPA_CONTROL_ALLOW_NEWER_SCHEMA", value = "0" },
      { name = "RPA_CONTROL_DATABASE_URL_FILE", value = "/tmp/rpa-secrets/database_url" },
      { name = "RPA_CONTROL_TLS_CERT_FILE", value = "/tmp/rpa-secrets/tls_cert.pem" },
      { name = "RPA_CONTROL_TLS_KEY_FILE", value = "/tmp/rpa-secrets/tls_key.pem" },
    ]
    error_message = "RPA Control's environment, in its order, is as before."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2] == <<-EOT
      set -eu
      umask 077
      mkdir -p /tmp/rpa-secrets
      put() { if [ -n "$2" ]; then printf '%s' "$2" > "/tmp/rpa-secrets/$1"; fi; }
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
      unset RPA_ECS_DATABASE_URL RPA_ECS_DATABASE_PASSWORD RPA_ECS_DATABASE_CA RPA_ECS_TLS_CERT RPA_ECS_TLS_KEY RPA_ECS_ADMIN_KEY RPA_ECS_METRICS_TOKEN RPA_ECS_AUDIT_HMAC_KEY RPA_ECS_AUDIT_AUTHORIZATION RPA_ECS_AUDIT_CA
      exec /opt/rpa-control/entrypoint.sh "$@"
    EOT
    error_message = "RPA Control's entry shell is as before, to the byte."
  }
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].name == "rpa-control" &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[0] == "/bin/sh" &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[1] == "-c" &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[3] == "rpa-control" &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].command == ["serve"] &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].logConfiguration.options == {
        awslogs-group         = "/ecs/rpa-control"
        awslogs-region        = "eu-west-1"
        awslogs-stream-prefix = "rpa-control"
        mode                  = "non-blocking"
        max-buffer-size       = "4m"
      } &&
      [for lb in aws_ecs_service.this.load_balancer : lb.container_name] == ["rpa-control"]
    )
    error_message = "RPA Control's container name, command, log stream prefix and load balancer target are as before."
  }
  assert {
    condition = (
      aws_security_group.lb.name == "rpa-control-lb" && aws_security_group.lb.description == "RPA Control load balancer: 443 from the machines and n8n" &&
      aws_security_group.task.name == "rpa-control-task" && aws_security_group.task.description == "RPA Control task: 8080 from the load balancer, database, platform and DNS out" &&
      aws_vpc_security_group_ingress_rule.lb_from_machines["198.51.100.0/24"].description == "Machines to RPA Control" &&
      aws_vpc_security_group_ingress_rule.lb_from_n8n["0"].description == "n8n workers to RPA Control" &&
      aws_vpc_security_group_egress_rule.task_database["0"].description == "RPA Control's database"
    )
    error_message = "The security groups' names and descriptions (a changed description replaces a group) and the rules' descriptions are as before."
  }
  assert {
    condition = (
      aws_iam_role.execution.name == "rpa-control-execution" &&
      aws_iam_role.execution.description == "ECS starts the RPA Control task with this role: its secrets, logs, image pull." &&
      aws_cloudwatch_log_group.this.name == "/ecs/rpa-control" && aws_ecs_task_definition.this.family == "rpa-control" &&
      aws_ecs_service.this.name == "rpa-control" && aws_lb.this.name == "rpa-control" && aws_lb_target_group.this.name == "rpa-control"
    )
    error_message = "The role, log group, task definition, service, load balancer and target group keep their names and descriptions."
  }
  assert {
    condition = (
      output.for_rpa_queue.name == "rpa-control" && output.for_rpa_queue.admin_key_secret_arn == null &&
      output.for_rpa_queue.database_secret_arns == tolist(["arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-url-AbCdEf"]) &&
      output.for_rpa_queue.tls_secret_arns == tolist(["arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-cert-AbCdEf", "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-key-AbCdEf"])
    )
    error_message = "for_rpa_queue names RPA Control's name and the ARNs of its database and certificate secrets, for aws-ecs-queue's refusals."
  }
}

run "rpa_control_with_rds_two_tasks_an_admin_key_and_audit_renders_as_before" {
  command = plan

  variables {
    database_url_secret_arn   = null
    database_cidrs            = []
    database_ca_pem           = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                       = {}
    desired_count             = 2
    admin_security_group_ids  = ["sg-0eeeeeeeeeeeeeeee"]
    admin_key_secret_arn      = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-admin-AbCdEf"
    admin_key_expires         = "2027-01-31T00:00:00Z"
    audit_url                 = "https://siem.example.com/rpa"
    audit_hmac_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-audit-hmac-AbCdEf"
    audit_cidrs               = ["192.0.2.10/32"]
  }

  assert {
    condition = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment == [
      { name = "RPA_CONTROL_PUBLIC_HOSTS", value = "rpa.example.com" },
      { name = "RPA_CONTROL_SERVICE_LISTEN", value = "8080" },
      { name = "RPA_CONTROL_ADMIN_LISTEN", value = "8081" },
      { name = "RPA_CONTROL_APPROVE_NEW_MACHINES", value = "0" },
      { name = "RPA_CONTROL_REQUIRE_POLICY", value = "0" },
      { name = "RPA_CONTROL_ALLOW_NEWER_SCHEMA", value = "0" },
      { name = "RPA_CONTROL_DATABASE_URL", value = "postgres://rpa_control_app@database.abcdefghijkl.eu-west-1.rds.amazonaws.com:5432/rpa_control?sslmode=verify-full&sslrootcert=/tmp/rpa-secrets/database_ca.pem" },
      { name = "RPA_CONTROL_DATABASE_PASSWORD_FILE", value = "/tmp/rpa-secrets/database_password" },
      { name = "RPA_ECS_DATABASE_CA", value = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n" },
      { name = "RPA_CONTROL_TLS_CERT_FILE", value = "/tmp/rpa-secrets/tls_cert.pem" },
      { name = "RPA_CONTROL_TLS_KEY_FILE", value = "/tmp/rpa-secrets/tls_key.pem" },
      { name = "RPA_CONTROL_ADMIN_KEY_FILE", value = "/tmp/rpa-secrets/admin_key" },
      { name = "RPA_CONTROL_ADMIN_KEY_EXPIRES", value = "2027-01-31T00:00:00Z" },
      { name = "RPA_CONTROL_AUDIT_URL", value = "https://siem.example.com/rpa" },
      { name = "RPA_CONTROL_AUDIT_HMAC_KEY_FILE", value = "/tmp/rpa-secrets/audit_hmac_key" },
    ]
    error_message = "RPA Control's environment with RDS, the admin key and audit delivery, in its order, is as before."
  }
  assert {
    condition = jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].environment == [
      { name = "RPA_CONTROL_PUBLIC_HOSTS", value = "rpa.example.com" },
      { name = "RPA_CONTROL_ALLOW_NEWER_SCHEMA", value = "0" },
      { name = "RPA_CONTROL_DATABASE_URL", value = "postgres://rpa_control_owner@database.abcdefghijkl.eu-west-1.rds.amazonaws.com:5432/rpa_control?sslmode=verify-full&sslrootcert=/tmp/rpa-secrets/database_ca.pem" },
      { name = "RPA_CONTROL_DATABASE_PASSWORD_FILE", value = "/tmp/rpa-secrets/database_password" },
      { name = "RPA_ECS_DATABASE_CA", value = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n" },
    ]
    error_message = "The migration container's environment is as before."
  }
  assert {
    condition = (
      aws_db_instance.this[0].identifier == "rpa-control" && aws_db_instance.this[0].db_name == "rpa_control" &&
      aws_db_instance.this[0].username == "rpa_control_admin" &&
      aws_security_group.db[0].description == "RPA Control database: from the RPA Control task only" &&
      aws_vpc_security_group_ingress_rule.db_from_task[0].description == "RPA Control" &&
      aws_db_parameter_group.this[0].description == "RPA Control database: post-quantum (hybrid ML-KEM) TLS key exchange first" &&
      aws_secretsmanager_secret.role["app"].description == "Password of the RPA Control database role rpa_control_app (rpa-control)." &&
      aws_secretsmanager_secret.role["owner"].description == "Password of the RPA Control database role rpa_control_owner (rpa-control)."
    )
    error_message = "The database's names and descriptions (a changed database name or parameter group description replaces it) are as before."
  }
  assert {
    condition = (
      aws_iam_role.migrate_execution[0].name == "rpa-control-migrate-execution" &&
      aws_iam_role.migrate_execution[0].description == "ECS starts the RPA Control migration task with this role: the owner role's secret, logs, image pull." &&
      aws_vpc_security_group_ingress_rule.task_admin_hop[0].description == "Admin listener from the other RPA Control task (admin hop to the leader)" &&
      aws_vpc_security_group_egress_rule.task_admin_hop[0].description == "To the other RPA Control task's admin listener (admin hop to the leader)"
    )
    error_message = "The migration role and the admin hop rules keep their names and descriptions."
  }
  assert {
    condition = terraform_data.migrate[0].input == {
      RPA_CLUSTER           = "arn:aws:ecs:eu-west-1:123456789012:cluster/automation"
      RPA_REGION            = "eu-west-1"
      RPA_TASK_DEFINITION   = "arn:aws:ecs:eu-west-1:123456789012:task-definition/service-migrate:1"
      RPA_SUBNETS           = "subnet-0aaaaaaaaaaaaaaa1,subnet-0aaaaaaaaaaaaaaa2"
      RPA_SECURITY_GROUP    = "sg-0bbbbbbbbbbbbbbbb"
      RPA_LOG_GROUP         = "/ecs/rpa-control"
      RPA_LOG_STREAM_PREFIX = "rpa-control"
    }
    error_message = "The migration run's input is as before, so no existing install reruns or updates it."
  }
  assert {
    condition = (
      output.rds.database == "rpa_control" && output.rds.master_user == "rpa_control_admin" &&
      output.rds.owner_role == "rpa_control_owner" && output.rds.runtime_role == "rpa_control_app"
    )
    error_message = "The rds output names RPA Control's database and roles as before."
  }
}

run "rpa_queue_settings_paths_and_no_machine_switch" {
  command = plan

  variables {
    internal_rpa_queue_module  = "../aws-ecs-queue"
    name                       = "rpa-queue"
    image                      = "ghcr.io/example/rpa-queue:0.4.0"
    public_hosts               = ["rpa-queue.internal.example.com"]
    load_balancer              = { type = "network", internal = true, allowed_cidrs = [] }
    n8n_security_group_ids     = ["sg-0111111111111111a", "sg-0222222222222222b"]
    tls_certificate_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-cert-AbCdEf"
    tls_key_secret_arn         = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-key-AbCdEf"
    database_url_secret_arn    = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-db-url-AbCdEf"
  }

  assert {
    condition = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment == [
      { name = "RPA_QUEUE_PUBLIC_HOSTS", value = "rpa-queue.internal.example.com" },
      { name = "RPA_QUEUE_SERVICE_LISTEN", value = "8080" },
      { name = "RPA_QUEUE_ADMIN_LISTEN", value = "127.0.0.1:8081" },
      { name = "RPA_QUEUE_ALLOW_NEWER_SCHEMA", value = "0" },
      { name = "RPA_QUEUE_DATABASE_URL_FILE", value = "/tmp/rpa-secrets/database_url" },
      { name = "RPA_QUEUE_TLS_CERT_FILE", value = "/tmp/rpa-secrets/tls_cert.pem" },
      { name = "RPA_QUEUE_TLS_KEY_FILE", value = "/tmp/rpa-secrets/tls_key.pem" },
    ]
    error_message = "RPA Queue gets RPA_QUEUE_ settings only (it refuses an RPA_CONTROL_ name), and no machine switch."
  }
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].name == "rpa-queue" &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[3] == "rpa-queue" &&
      strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], "exec /opt/rpa-queue/entrypoint.sh \"$@\"") &&
      !strcontains(aws_ecs_task_definition.this.container_definitions, "rpa-control") &&
      !strcontains(aws_ecs_task_definition.this.container_definitions, "RPA_CONTROL_") &&
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].logConfiguration.options["awslogs-stream-prefix"] == "rpa-queue" &&
      [for lb in aws_ecs_service.this.load_balancer : lb.container_name] == ["rpa-queue"]
    )
    error_message = "RPA Queue's container, entrypoint (/opt/rpa-queue) and log streams, and nothing of RPA Control's."
  }
  assert {
    condition = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets == [
      { name = "RPA_ECS_DATABASE_URL", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-db-url-AbCdEf" },
      { name = "RPA_ECS_TLS_CERT", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-cert-AbCdEf" },
      { name = "RPA_ECS_TLS_KEY", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-key-AbCdEf" },
    ]
    error_message = "RPA Queue's secrets are files from Secrets Manager, through the same entry shell."
  }
  assert {
    condition = (
      aws_lb.this.internal == true && aws_lb.this.load_balancer_type == "network" && aws_lb.this.name == "rpa-queue" &&
      aws_lb_listener.this.port == 443 && aws_lb_listener.this.protocol == "TCP" &&
      length(aws_vpc_security_group_ingress_rule.lb_from_machines) == 0 &&
      toset([for r in aws_vpc_security_group_ingress_rule.lb_from_n8n : "${r.referenced_security_group_id} ${r.from_port}-${r.to_port}"]) == toset(["sg-0111111111111111a 443-443", "sg-0222222222222222b 443-443"]) &&
      aws_vpc_security_group_ingress_rule.task_from_lb.referenced_security_group_id == "sg-0aaaaaaaaaaaaaaaa" &&
      aws_ecs_service.this.network_configuration[0].assign_public_ip == false
    )
    error_message = "An internal network load balancer on 443 that n8n's security groups reach and no address range does, TLS passed through to the task."
  }
  assert {
    condition = (
      aws_security_group.lb.name == "rpa-queue-lb" && aws_security_group.lb.description == "RPA Queue load balancer: 443 from n8n" &&
      aws_security_group.task.name == "rpa-queue-task" && aws_security_group.task.description == "RPA Queue task: 8080 from the load balancer, database, platform and DNS out" &&
      alltrue([for r in aws_vpc_security_group_ingress_rule.lb_from_n8n : r.description == "n8n to RPA Queue"]) &&
      aws_vpc_security_group_egress_rule.task_database["0"].description == "RPA Queue's database" &&
      aws_iam_role.execution.name == "rpa-queue-execution" &&
      aws_iam_role.execution.description == "ECS starts the RPA Queue task with this role: its secrets, logs, image pull." &&
      aws_cloudwatch_log_group.this.name == "/ecs/rpa-queue" && aws_ecs_service.this.name == "rpa-queue"
    )
    error_message = "Every name starts with rpa-queue and every description names RPA Queue, so it applies beside RPA Control with no clash."
  }
}

run "rpa_queue_with_rds_and_two_tasks" {
  command = plan

  variables {
    internal_rpa_queue_module  = "../aws-ecs-queue"
    name                       = "rpa-queue"
    image                      = "ghcr.io/example/rpa-queue:0.4.0"
    public_hosts               = ["rpa-queue.internal.example.com"]
    load_balancer              = { type = "network", internal = true, allowed_cidrs = [] }
    tls_certificate_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-cert-AbCdEf"
    tls_key_secret_arn         = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-key-AbCdEf"
    database_url_secret_arn    = null
    database_cidrs             = []
    database_ca_pem            = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                        = {}
    desired_count              = 2
    admin_security_group_ids   = ["sg-0eeeeeeeeeeeeeeee"]
  }

  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, {
        name  = "RPA_QUEUE_DATABASE_URL"
        value = "postgres://rpa_queue_app@database.abcdefghijkl.eu-west-1.rds.amazonaws.com:5432/rpa_queue?sslmode=verify-full&sslrootcert=/tmp/rpa-secrets/database_ca.pem"
      }) &&
      jsondecode(aws_ecs_task_definition.migrate[0].container_definitions)[0].environment == [
        { name = "RPA_QUEUE_PUBLIC_HOSTS", value = "rpa-queue.internal.example.com" },
        { name = "RPA_QUEUE_ALLOW_NEWER_SCHEMA", value = "0" },
        { name = "RPA_QUEUE_DATABASE_URL", value = "postgres://rpa_queue_owner@database.abcdefghijkl.eu-west-1.rds.amazonaws.com:5432/rpa_queue?sslmode=verify-full&sslrootcert=/tmp/rpa-secrets/database_ca.pem" },
        { name = "RPA_QUEUE_DATABASE_PASSWORD_FILE", value = "/tmp/rpa-secrets/database_password" },
        { name = "RPA_ECS_DATABASE_CA", value = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n" },
      ]
    )
    error_message = "RDS: RPA Queue runs as rpa_queue_app and migrates as rpa_queue_owner, on its own database rpa_queue."
  }
  assert {
    condition = (
      aws_db_instance.this[0].identifier == "rpa-queue" && aws_db_instance.this[0].db_name == "rpa_queue" &&
      aws_db_instance.this[0].username == "rpa_queue_admin" &&
      aws_security_group.db[0].description == "RPA Queue database: from the RPA Queue task only" &&
      aws_db_parameter_group.this[0].description == "RPA Queue database: post-quantum (hybrid ML-KEM) TLS key exchange first" &&
      aws_secretsmanager_secret.role["app"].description == "Password of the RPA Queue database role rpa_queue_app (rpa-queue)." &&
      aws_iam_role.migrate_execution[0].description == "ECS starts the RPA Queue migration task with this role: the owner role's secret, logs, image pull."
    )
    error_message = "RDS: RPA Queue's own instance, database, master user and role secrets, named for RPA Queue."
  }
  assert {
    condition = (
      terraform_data.migrate[0].input.RPA_LOG_STREAM_PREFIX == "rpa-queue" && terraform_data.migrate[0].input.RPA_LOG_GROUP == "/ecs/rpa-queue" &&
      strcontains(output.migrate_command, "--task-definition rpa-queue-migrate --launch-type FARGATE") &&
      output.rds.database == "rpa_queue" && output.rds.owner_role == "rpa_queue_owner" && output.rds.runtime_role == "rpa_queue_app"
    )
    error_message = "The migration runs RPA Queue's task, and the rds output names RPA Queue's database and roles."
  }
  assert {
    condition = (
      aws_ecs_service.this.desired_count == 2 && aws_ecs_service.this.deployment_minimum_healthy_percent == 50 &&
      aws_vpc_security_group_ingress_rule.task_admin_hop[0].description == "Admin listener from the other RPA Queue task (admin hop to the leader)" &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_QUEUE_ADMIN_LISTEN", value = "8081" })
    )
    error_message = "Two RPA Queue tasks, one at a time, with the admin hop between them."
  }
}

run "refuses_the_internal_input_set_by_hand" {
  command = plan

  variables {
    internal_rpa_queue_module = "."
  }

  expect_failures = [var.internal_rpa_queue_module]
}

run "refuses_the_internal_input_naming_another_folder" {
  command = plan

  variables {
    internal_rpa_queue_module = "../aws-ecs-queue-copy"
  }

  expect_failures = [var.internal_rpa_queue_module]
}

run "refuses_rpa_queue_behind_an_internet_facing_load_balancer_or_with_address_ranges" {
  command = plan

  variables {
    internal_rpa_queue_module = "../aws-ecs-queue"
    load_balancer             = { internal = false, allowed_cidrs = ["0.0.0.0/0"] }
  }

  expect_failures = [var.internal_rpa_queue_module]
}

run "refuses_rpa_queue_with_a_machine_switch" {
  command = plan

  variables {
    internal_rpa_queue_module = "../aws-ecs-queue"
    load_balancer             = { allowed_cidrs = [] }
    approve_new_machines      = true
  }

  expect_failures = [var.internal_rpa_queue_module]
}

# Following the machines of the pools the queues feed (aws-ecs-queue's control_url, passed as the internal input
# internal_rpa_queue_control). Off unless set: the runs above pin the environment, the entry script and the egress
# rules without it.
run "rpa_queue_without_following_has_nothing_of_it" {
  command = plan

  variables {
    internal_rpa_queue_module  = "../aws-ecs-queue"
    name                       = "rpa-queue"
    image                      = "ghcr.io/example/rpa-queue:0.4.0"
    public_hosts               = ["rpa-queue.internal.example.com"]
    load_balancer              = { type = "network", internal = true, allowed_cidrs = [] }
    n8n_security_group_ids     = ["sg-0111111111111111a", "sg-0222222222222222b"]
    tls_certificate_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-cert-AbCdEf"
    tls_key_secret_arn         = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-key-AbCdEf"
    database_url_secret_arn    = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-db-url-AbCdEf"
  }

  assert {
    condition = (
      length(aws_vpc_security_group_egress_rule.task_control) == 0 &&
      !strcontains(aws_ecs_task_definition.this.container_definitions, "CONTROL_URL") &&
      !strcontains(aws_ecs_task_definition.this.container_definitions, "CONTROL_KEY") &&
      !strcontains(aws_ecs_task_definition.this.container_definitions, "CONTROL_CA") &&
      !strcontains(aws_ecs_task_definition.this.container_definitions, "control_key")
    )
    error_message = "Without the input there is no egress rule to RPA Control, no setting, no secret and no line of the entry script for it."
  }
}

run "rpa_queue_checks_health_with_its_own_command_and_reads_its_metrics_token_from_a_file" {
  command = plan

  variables {
    internal_rpa_queue_module  = "../aws-ecs-queue"
    name                       = "rpa-queue"
    image                      = "ghcr.io/example/rpa-queue:0.4.0"
    public_hosts               = ["rpa-queue.internal.example.com"]
    load_balancer              = { type = "network", internal = true, allowed_cidrs = [] }
    n8n_security_group_ids     = ["sg-0111111111111111a", "sg-0222222222222222b"]
    tls_certificate_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-cert-AbCdEf"
    tls_key_secret_arn         = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-key-AbCdEf"
    database_url_secret_arn    = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-db-url-AbCdEf"
    metrics_token_secret_arn   = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-metrics-AbCdEf"
  }

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.this.container_definitions)[0].healthCheck.command == ["CMD", "node", "/opt/rpa-queue/healthcheck.mjs"] &&
      aws_lb_target_group.this.health_check[0].protocol == "TCP" && aws_lb_target_group.this.health_check[0].path == null
    )
    error_message = "RPA Queue's container check runs its own health command, and its network load balancer checks TCP."
  }
  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment, { name = "RPA_QUEUE_METRICS_TOKEN_FILE", value = "/tmp/rpa-secrets/metrics_token" }) &&
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets, { name = "RPA_ECS_METRICS_TOKEN", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-metrics-AbCdEf" })
    )
    error_message = "RPA Queue's metrics token is a file from its secret, under RPA Queue's setting."
  }
}

run "rpa_queue_following_the_machines_of_its_pools" {
  command = plan

  variables {
    internal_rpa_queue_module  = "../aws-ecs-queue"
    name                       = "rpa-queue"
    image                      = "ghcr.io/example/rpa-queue:0.4.0"
    public_hosts               = ["rpa-queue.internal.example.com"]
    load_balancer              = { type = "network", internal = true, allowed_cidrs = [] }
    n8n_security_group_ids     = ["sg-0111111111111111a", "sg-0222222222222222b"]
    tls_certificate_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-cert-AbCdEf"
    tls_key_secret_arn         = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-key-AbCdEf"
    database_url_secret_arn    = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-db-url-AbCdEf"
    internal_rpa_queue_control = {
      url            = "https://rpa.example.com:8443"
      key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
      ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
      cidrs          = ["10.0.30.0/24", "10.0.31.0/24"]
    }
  }

  assert {
    condition = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment == [
      { name = "RPA_QUEUE_PUBLIC_HOSTS", value = "rpa-queue.internal.example.com" },
      { name = "RPA_QUEUE_SERVICE_LISTEN", value = "8080" },
      { name = "RPA_QUEUE_ADMIN_LISTEN", value = "127.0.0.1:8081" },
      { name = "RPA_QUEUE_ALLOW_NEWER_SCHEMA", value = "0" },
      { name = "RPA_QUEUE_DATABASE_URL_FILE", value = "/tmp/rpa-secrets/database_url" },
      { name = "RPA_QUEUE_TLS_CERT_FILE", value = "/tmp/rpa-secrets/tls_cert.pem" },
      { name = "RPA_QUEUE_TLS_KEY_FILE", value = "/tmp/rpa-secrets/tls_key.pem" },
      { name = "RPA_QUEUE_CONTROL_URL", value = "https://rpa.example.com:8443" },
      { name = "RPA_QUEUE_CONTROL_KEY_FILE", value = "/tmp/rpa-secrets/control_key" },
      { name = "RPA_QUEUE_CONTROL_CA_FILE", value = "/tmp/rpa-secrets/control_ca.pem" },
      { name = "RPA_ECS_CONTROL_CA", value = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n" },
    ]
    error_message = "RPA Queue gets RPA Control's address, the key as a file path and the CA as a file path, after its other settings."
  }
  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets, { name = "RPA_ECS_CONTROL_KEY", valueFrom = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf" }) &&
      !anytrue([for e in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : strcontains(e.value, "rpa-queue-control-key")]) &&
      contains(jsondecode(aws_iam_role_policy.execution.policy).Statement[0].Resource, "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf")
    )
    error_message = "The read-only key comes from its secret, which the task's execution role may read, and is never a plain setting."
  }
  assert {
    condition = (
      strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], "put control_key \"$${RPA_ECS_CONTROL_KEY:-}\"\nput control_ca.pem \"$${RPA_ECS_CONTROL_CA:-}\"\nunset RPA_ECS_DATABASE_URL ") &&
      strcontains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].entryPoint[2], " RPA_ECS_AUDIT_CA RPA_ECS_CONTROL_KEY RPA_ECS_CONTROL_CA\nexec /opt/rpa-queue/entrypoint.sh \"$@\"")
    )
    error_message = "The entry script writes the key and the CA as files and takes both out of the environment before the service starts."
  }
  assert {
    condition = (
      toset(keys(aws_vpc_security_group_egress_rule.task_control)) == toset(["10.0.30.0/24", "10.0.31.0/24"]) &&
      alltrue([for c, r in aws_vpc_security_group_egress_rule.task_control : r.cidr_ipv4 == c && r.ip_protocol == "tcp" && r.from_port == 8443 && r.to_port == 8443]) &&
      length(aws_vpc_security_group_egress_rule.task_audit) == 0
    )
    error_message = "The task reaches RPA Control's ranges on the port of its address only, and the rule is the only new one."
  }
}

run "rpa_queue_following_on_the_default_port_with_a_public_ca" {
  command = plan

  variables {
    internal_rpa_queue_module  = "../aws-ecs-queue"
    name                       = "rpa-queue"
    image                      = "ghcr.io/example/rpa-queue:0.4.0"
    public_hosts               = ["rpa-queue.internal.example.com"]
    load_balancer              = { type = "network", internal = true, allowed_cidrs = [] }
    tls_certificate_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-cert-AbCdEf"
    tls_key_secret_arn         = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-key-AbCdEf"
    database_url_secret_arn    = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-db-url-AbCdEf"
    internal_rpa_queue_control = {
      url            = "https://rpa.example.com"
      key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
      cidrs          = ["10.0.30.0/24"]
    }
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.task_control["10.0.30.0/24"].from_port == 443 &&
      aws_vpc_security_group_egress_rule.task_control["10.0.30.0/24"].to_port == 443 &&
      !strcontains(aws_ecs_task_definition.this.container_definitions, "CONTROL_CA_FILE") &&
      !anytrue([for e in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : e.name == "RPA_ECS_CONTROL_CA"])
    )
    error_message = "An address without a port is 443, and without a CA no CA setting is passed: the public CAs."
  }
}

run "refuses_pool_following_for_rpa_control" {
  command = plan

  variables {
    internal_rpa_queue_control = {
      url            = "https://rpa.example.com"
      key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
      cidrs          = ["10.0.30.0/24"]
    }
  }

  expect_failures = [var.internal_rpa_queue_control]
}
