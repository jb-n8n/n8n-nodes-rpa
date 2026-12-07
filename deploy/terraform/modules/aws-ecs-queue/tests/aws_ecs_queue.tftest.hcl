# terraform test for the aws-ecs-queue module: plan-only runs against a mocked AWS provider, so no AWS account is
# needed. The module runs aws-ecs-control's resources (module.queue); what they render for RPA Queue (the settings, the
# load balancer, the database names) is checked in aws-ecs-control/tests/rpa_queue.tftest.hcl, against that module's
# resources. Here: the whole module plans through aws-ecs-control's checks, its outputs, what it passes on, and its own
# refusals.

mock_provider "aws" {
  override_during = plan

  override_data {
    target = module.queue.data.aws_vpc.this
    values = { cidr_block = "10.20.0.0/16" }
  }
  override_data {
    target = module.queue.data.aws_subnet.given
    values = { vpc_id = "vpc-0123456789abcdef0" }
  }
  override_resource {
    target = module.queue.aws_security_group.lb
    values = { id = "sg-0aaaaaaaaaaaaaaaa" }
  }
  override_resource {
    target = module.queue.aws_security_group.task
    values = { id = "sg-0bbbbbbbbbbbbbbbb" }
  }
  override_resource {
    target = module.queue.aws_security_group.db
    values = { id = "sg-0cccccccccccccccc" }
  }
  override_resource {
    target = module.queue.aws_lb.this
    values = {
      arn      = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/net/rpa-queue/0123456789abcdef"
      dns_name = "rpa-queue-0123456789.elb.eu-west-1.amazonaws.com"
    }
  }
  override_resource {
    target = module.queue.aws_lb_target_group.this
    values = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/rpa-queue/0123456789abcdef" }
  }
  override_resource {
    target = module.queue.aws_ecs_task_definition.this
    values = { arn = "arn:aws:ecs:eu-west-1:123456789012:task-definition/rpa-queue:1" }
  }
  override_resource {
    target = module.queue.aws_ecs_task_definition.migrate
    values = { arn = "arn:aws:ecs:eu-west-1:123456789012:task-definition/rpa-queue-migrate:1" }
  }
  override_resource {
    target = module.queue.aws_iam_role.execution
    values = { arn = "arn:aws:iam::123456789012:role/rpa-queue-execution" }
  }
  override_resource {
    target = module.queue.aws_iam_role.migrate_execution
    values = { arn = "arn:aws:iam::123456789012:role/rpa-queue-migrate-execution" }
  }
  override_resource {
    target = module.queue.aws_db_instance.this
    values = {
      address = "rpa-queue.abcdefghijkl.eu-west-1.rds.amazonaws.com"
      port    = 5432
    }
  }
  override_resource {
    target = module.queue.aws_db_parameter_group.this
    values = { name = "rpa-queue-20261205000000000000000001" }
  }
  override_resource {
    target = module.queue.aws_secretsmanager_secret.role
    values = { arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-db-role-AbCdEf" }
  }
}

variables {
  subnet_ids                 = ["subnet-0aaaaaaaaaaaaaaa1", "subnet-0aaaaaaaaaaaaaaa2"]
  cluster_arn                = "arn:aws:ecs:eu-west-1:123456789012:cluster/automation"
  image                      = "ghcr.io/example/rpa-queue:0.4.0"
  public_hosts               = ["rpa-queue.internal.example.com"]
  n8n_security_group_ids     = ["sg-0111111111111111a", "sg-0222222222222222b"]
  tls_certificate_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-cert-AbCdEf"
  tls_key_secret_arn         = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-tls-key-AbCdEf"
  database_url_secret_arn    = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-db-url-AbCdEf"
  database_cidrs             = ["10.20.40.0/24"]
}

run "the_address_and_what_monitoring_and_scaling_need" {
  command = plan

  assert {
    condition     = output.queue_address == "https://rpa-queue.internal.example.com"
    error_message = "RPA Queue's address is https://<first public host>, the RPA Queue credential's URL in n8n."
  }
  assert {
    condition = (
      output.cluster_name == "automation" && output.service_name == "rpa-queue" &&
      output.log_group_name == "/ecs/rpa-queue" && output.metrics_port == 8081
    )
    error_message = "The outputs name the cluster, the service, the log group and the metrics port, with RPA Queue's default name."
  }
  assert {
    condition = (
      output.load_balancer_dns_name == "rpa-queue-0123456789.elb.eu-west-1.amazonaws.com" &&
      output.load_balancer_security_group_id == "sg-0aaaaaaaaaaaaaaaa" && output.security_group_id == "sg-0bbbbbbbbbbbbbbbb"
    )
    error_message = "The load balancer's DNS name and security group, and the task's security group, come from aws-ecs-control."
  }
  assert {
    condition = (
      output.rds == null && output.migrate_command == null &&
      anytrue([for n in output.notes : strcontains(n, "in a zone n8n's tasks resolve, at rpa-queue-0123456789.elb.eu-west-1.amazonaws.com")]) &&
      anytrue([for n in output.notes : strcontains(n, "The admin key is off")])
    )
    error_message = "Without rds or an owner secret there is no migration task, and the notes say where the DNS name points and that the admin key is off."
  }
}

run "an_rds_database_of_its_own_with_rpa_queue_names" {
  command = plan

  variables {
    database_url_secret_arn = null
    database_cidrs          = []
    database_ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    rds                     = { admin_security_group_ids = ["sg-0dddddddddddddddd"] }
  }

  assert {
    condition = (
      output.rds.database == "rpa_queue" && output.rds.master_user == "rpa_queue_admin" &&
      output.rds.owner_role == "rpa_queue_owner" && output.rds.runtime_role == "rpa_queue_app" &&
      output.rds.address == "rpa-queue.abcdefghijkl.eu-west-1.rds.amazonaws.com"
    )
    error_message = "RDS: RPA Queue's own database rpa_queue, with the roles rpa_queue_owner and rpa_queue_app."
  }
  assert {
    condition = (
      strcontains(output.migrate_command, "--task-definition rpa-queue-migrate --launch-type FARGATE") &&
      anytrue([for n in output.notes : strcontains(n, "Database roles on RDS")])
    )
    error_message = "RDS: the migration task is RPA Queue's, and the notes say to make the roles once."
  }
}

run "beside_rpa_control_with_its_own_name_database_certificate_and_admin_key" {
  command = plan

  variables {
    admin_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-admin-AbCdEf"
    admin_key_expires    = "2027-01-31T00:00:00Z"
    rpa_control = {
      name                 = "rpa-control"
      database_secret_arns = ["arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-url-AbCdEf"]
      tls_secret_arns      = ["arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-cert-AbCdEf", "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-key-AbCdEf"]
      admin_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-admin-AbCdEf"
    }
  }

  assert {
    condition     = output.service_name == "rpa-queue" && !anytrue([for n in output.notes : strcontains(n, "The admin key is off")])
    error_message = "Beside an RPA Control with its own name, database, certificate and admin key, RPA Queue plans."
  }
}

run "refuses_rpa_controls_name" {
  command = plan

  variables {
    name        = "rpa-control"
    rpa_control = { name = "rpa-control", database_secret_arns = [], tls_secret_arns = [] }
  }

  expect_failures = [var.name]
}

run "refuses_rpa_controls_database" {
  command = plan

  variables {
    rpa_control = {
      name                 = "rpa-control"
      database_secret_arns = ["arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-db-url-AbCdEf"]
      tls_secret_arns      = []
    }
  }

  expect_failures = [var.database_url_secret_arn]
}

run "refuses_rpa_controls_owner_url_as_the_migration_secret" {
  command = plan

  variables {
    migrate_database_url_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf"
    rpa_control = {
      name                 = "rpa-control"
      database_secret_arns = ["arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-db-owner-AbCdEf"]
      tls_secret_arns      = []
    }
  }

  expect_failures = [var.database_url_secret_arn]
}

run "refuses_rpa_controls_certificate" {
  command = plan

  variables {
    tls_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-key-AbCdEf"
    rpa_control = {
      name                 = "rpa-control"
      database_secret_arns = []
      tls_secret_arns      = ["arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-cert-AbCdEf", "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-tls-key-AbCdEf"]
    }
  }

  expect_failures = [var.tls_certificate_secret_arn]
}

run "refuses_rpa_controls_admin_key" {
  command = plan

  variables {
    admin_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-admin-AbCdEf"
    admin_key_expires    = "2027-01-31T00:00:00Z"
    rpa_control = {
      name                 = "rpa-control"
      database_secret_arns = []
      tls_secret_arns      = []
      admin_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-control-admin-AbCdEf"
    }
  }

  expect_failures = [var.admin_key_secret_arn]
}

run "no_input_the_machines_use_and_an_internal_load_balancer_for_n8n_only" {
  command = plan

  assert {
    condition     = !can(regex("variable \"(load_balancer|approve_new_machines|require_policy|internal_rpa_queue_module)\"", file("${path.module}/variables.tf")))
    error_message = "The module has no input that only the Windows machines use, and does not pass the internal input through."
  }
  assert {
    condition = (
      can(regex("internal_rpa_queue_module\\s*=\\s*path\\.module\\n", file("${path.module}/main.tf"))) &&
      can(regex("load_balancer = \\{\\s+type\\s*=\\s*\"network\"\\s+internal\\s*=\\s*true\\s+allowed_cidrs\\s*=\\s*\\[\\]\\s+\\}", file("${path.module}/main.tf"))) &&
      !can(regex("approve_new_machines|require_policy", file("${path.module}/main.tf")))
    )
    error_message = "The module runs aws-ecs-control as RPA Queue, behind an internal network load balancer that admits no address range, with the machine switches at their defaults."
  }
}

run "no_variable_takes_a_secret_value" {
  command = plan

  assert {
    condition = alltrue([
      for m in regexall("variable \"([a-z0-9_]+)\"", file("${path.module}/variables.tf")) :
      !can(regex("token|password|secret|api_key|_key$", m[0])) || endswith(m[0], "_secret_arn") || endswith(m[0], "_kms_key_arns")
    ])
    error_message = "Secrets are given by Secrets Manager ARN only, never as a value."
  }
}

run "passes_the_metrics_token_secret_on" {
  command = plan

  variables {
    admin_security_group_ids = ["sg-0eeeeeeeeeeeeeeee"]
    metrics_token_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-metrics-AbCdEf"
  }

  assert {
    condition = (
      can(regex("\\n\\s*metrics_token_secret_arn\\s*=\\s*var\\.metrics_token_secret_arn\\n", file("${path.module}/main.tf"))) &&
      !anytrue([for n in output.notes : strcontains(n, "/metrics refuses")])
    )
    error_message = "The metrics token secret goes on to aws-ecs-control, which gives it to the task as a file (aws-ecs-control/tests/rpa_queue.tftest.hcl)."
  }
  assert {
    condition = (
      anytrue([for n in output.notes : strcontains(n, "It serves HTTPS with the task's certificate") && strcontains(n, "checks the name rpa-queue.internal.example.com")]) &&
      !anytrue([for n in output.notes : strcontains(n, "plain HTTP")])
    )
    error_message = "RPA Queue always has TLS in the task: the notes say its admin listener serves HTTPS, and which name to check."
  }
}

# Following the machines of the Windows pools the queues feed: off unless control_url is set. What the task then gets
# is checked in aws-ecs-control/tests/rpa_queue.tftest.hcl.
run "follows_the_machines_of_its_pools_with_the_address_the_key_and_where_rpa_control_is" {
  command = plan

  variables {
    control_url            = "https://rpa.example.com"
    control_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
    control_ca_pem         = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
    control_cidrs          = ["10.0.30.0/24"]
  }

  assert {
    condition = can(regex(
      "internal_rpa_queue_control = var\\.control_url == null \\? null : \\{\\s+url\\s+= var\\.control_url\\s+key_secret_arn = var\\.control_key_secret_arn\\s+ca_pem\\s+= var\\.control_ca_pem\\s+cidrs\\s+= var\\.control_cidrs\\s+\\}",
      file("${path.module}/main.tf"),
    ))
    error_message = "The module passes the four inputs on only when control_url is set, and nothing of them otherwise."
  }
  assert {
    condition     = output.queue_address == "https://rpa-queue.internal.example.com"
    error_message = "The module plans through aws-ecs-control's checks with pool following on."
  }
}

run "refuses_an_address_of_rpa_control_with_a_path" {
  command = plan

  variables {
    control_url            = "https://rpa.example.com/v1"
    control_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
    control_cidrs          = ["10.0.30.0/24"]
  }

  expect_failures = [var.control_url]
}

run "refuses_an_address_of_rpa_control_without_https" {
  command = plan

  variables {
    control_url            = "http://rpa.example.com"
    control_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
    control_cidrs          = ["10.0.30.0/24"]
  }

  expect_failures = [var.control_url]
}

run "refuses_following_without_the_key" {
  command = plan

  variables {
    control_url   = "https://rpa.example.com"
    control_cidrs = ["10.0.30.0/24"]
  }

  expect_failures = [var.control_key_secret_arn]
}

run "refuses_the_key_without_the_address" {
  command = plan

  variables {
    control_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
  }

  expect_failures = [var.control_key_secret_arn]
}

run "refuses_the_ca_without_the_address" {
  command = plan

  variables {
    control_ca_pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
  }

  expect_failures = [var.control_ca_pem]
}

run "refuses_following_without_where_rpa_control_is" {
  command = plan

  variables {
    control_url            = "https://rpa.example.com"
    control_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
  }

  expect_failures = [var.control_cidrs]
}

run "refuses_the_link_local_range_as_where_rpa_control_is" {
  command = plan

  variables {
    control_url            = "https://rpa.example.com"
    control_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
    control_cidrs          = ["169.254.169.254/32"]
  }

  expect_failures = [var.control_cidrs]
}
