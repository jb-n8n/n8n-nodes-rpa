# The migration step: a one-off Fargate task of its own (with rds, or with migrate_database_url_secret_arn), never a
# container of the service's task.
#
# - The task definition <name>-migrate runs the same image with entrypoint.sh migrate, as the owner role, through the
#   same entry shell, on a /tmp of its own, with the service's hardening and log configuration. Its own execution role
#   (iam.tf) reads the owner role's secret and no other; the service's execution role cannot read it.
# - With migrate_on_apply (the default) terraform apply runs it once for each new revision of that task definition (a
#   new image, a changed setting), with scripts/run-migration.sh, and fails unless the migrate container exits 0. The
#   service depends on it (main.tf), so it takes the new image only after the migration succeeded. The script gets
#   names and IDs only (the input below), never a secret; plan never runs it.
# - It runs in the service's subnets with the service's security group, which reaches the database, the platform on
#   443 and DNS. Nothing listens in it, so that group's one ingress (8080 from the load balancer) reaches nothing.

locals {
  migrate_container = merge(local.common, {
    name      = "migrate"
    essential = true
    command   = ["migrate"]
    environment = concat(
      [
        { name = "${local.settings}PUBLIC_HOSTS", value = join(",", var.public_hosts) },
        { name = "${local.settings}ALLOW_NEWER_SCHEMA", value = var.allow_newer_schema ? "1" : "0" },
      ],
      local.database_environment.owner,
    )
    secrets          = local.database_secrets.owner
    mountPoints      = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]
    logConfiguration = { logDriver = "awslogs", options = local.log_options }
  })

  migrate_secret_arns = [for s in local.database_secrets.owner : s.valueFrom]
  migrate_family      = "${var.name}-migrate"
  migrate_network     = "awsvpcConfiguration={subnets=[${join(",", var.subnet_ids)}],securityGroups=[${aws_security_group.task.id}],assignPublicIp=DISABLED}"

  # By hand (migrate_on_apply = false): runs the latest revision of the migration task, waits for it to stop and prints
  # the migrate container's exit code, 0 when the migration succeeded.
  migrate_command = !local.migrate ? null : join(" ", [
    "task=$(aws ecs run-task --region ${local.region} --cluster ${var.cluster_arn} --task-definition ${local.migrate_family} --launch-type FARGATE",
    "--network-configuration '${local.migrate_network}' --query 'tasks[0].taskArn' --output text)",
    "&& aws ecs wait tasks-stopped --region ${local.region} --cluster ${var.cluster_arn} --tasks \"$task\"",
    "&& aws ecs describe-tasks --region ${local.region} --cluster ${var.cluster_arn} --tasks \"$task\" --query \"tasks[0].containers[?name=='migrate'].exitCode | [0]\" --output text",
  ])
}

resource "aws_ecs_task_definition" "migrate" {
  count = local.migrate ? 1 : 0

  family                   = local.migrate_family
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.cpu)
  memory                   = tostring(var.memory)
  execution_role_arn       = aws_iam_role.migrate_execution[0].arn
  # No task role: the migration calls no AWS API.
  container_definitions = jsonencode([local.migrate_container])
  tags                  = var.tags

  volume {
    name = "tmp"
  }

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  # What the task needs to run is in place before it can (on apply, and for a targeted apply of this resource): its
  # role's policy, with rds the role passwords' values (the task definition names only the secret), and the network
  # rules that let it reach the database, the platform and DNS.
  depends_on = [
    aws_iam_role_policy.migrate_execution,
    aws_secretsmanager_secret_version.role,
    aws_vpc_security_group_egress_rule.task_database,
    aws_vpc_security_group_egress_rule.task_platform,
    aws_vpc_security_group_egress_rule.task_platform_prefix_list,
    aws_vpc_security_group_egress_rule.task_dns,
    aws_vpc_security_group_ingress_rule.db_from_task,
  ]
}

resource "terraform_data" "migrate" {
  count = local.migrate && var.migrate_on_apply ? 1 : 0

  # A new revision (the ARN ends in it) replaces this resource, and so runs the migration again.
  triggers_replace = aws_ecs_task_definition.migrate[0].arn

  input = {
    RPA_CLUSTER           = var.cluster_arn
    RPA_REGION            = local.region
    RPA_TASK_DEFINITION   = aws_ecs_task_definition.migrate[0].arn
    RPA_SUBNETS           = join(",", var.subnet_ids)
    RPA_SECURITY_GROUP    = aws_security_group.task.id
    RPA_LOG_GROUP         = aws_cloudwatch_log_group.this.name
    RPA_LOG_STREAM_PREFIX = local.container_name
  }

  # Needs the AWS CLI v2 and sh where Terraform runs (README: Migration step). A failure fails the apply and taints this
  # resource, so the next apply runs the migration again.
  provisioner "local-exec" {
    interpreter = ["sh"]
    command     = "${path.module}/scripts/run-migration.sh"
    environment = self.input
  }
}
