# Outputs of the aws-ecs-control module. None holds a secret: secrets are given by ARN only.

output "control_address" {
  description = "The one address, https://<first public host>: the machines' -ControlUrl and the RPA Control credential's URL in n8n."
  value       = "https://${var.public_hosts[0]}"
}

output "load_balancer_dns_name" {
  description = "Point the first public host's DNS name (an alias or CNAME record) at this."
  value       = aws_lb.this.dns_name
}

output "load_balancer_security_group_id" {
  description = "The load balancer's security group. If the n8n tasks' egress is restricted, allow TCP 443 to it."
  value       = aws_security_group.lb.id
}

output "security_group_id" {
  description = "The RPA Control task's security group."
  value       = aws_security_group.task.id
}

output "rds" {
  description = "With rds: the database's address, the RDS-managed master secret's ARN (for the one-time role setup only) and the ARNs of the two role passwords. Null without rds."
  value = var.rds == null ? null : {
    address                 = aws_db_instance.this[0].address
    port                    = aws_db_instance.this[0].port
    database                = "rpa_control"
    master_user             = "rpa_control_admin"
    master_secret_arn       = try(aws_db_instance.this[0].master_user_secret[0].secret_arn, null)
    owner_role              = "rpa_control_owner"
    owner_password_secret   = aws_secretsmanager_secret.role["owner"].arn
    runtime_role            = "rpa_control_app"
    runtime_password_secret = aws_secretsmanager_secret.role["app"].arn
  }
}

output "notes" {
  description = "What is left to do after apply."
  value = compact([
    "Point the DNS name of ${split(":", var.public_hosts[0])[0]} at ${aws_lb.this.dns_name}. The machines (-ControlUrl) and the RPA Control credential in n8n use https://${var.public_hosts[0]}.",
    var.rds == null ? "" : "Make the two database roles once, with the master user (README: Database roles on RDS). Until then the task's migrate container fails and ECS starts it again.",
    local.migrate ? "" : "No migration step runs in the task (no migrate_database_url_secret_arn): run entrypoint.sh migrate with the owner role before each upgrade.",
    length(var.admin_security_group_ids) > 0 ? "The admin listener (8081) is reachable from admin_security_group_ids on the task's address (aws ecs describe-tasks); it is plain HTTP inside the VPC." : "The admin listener stays on the task's loopback: set admin_security_group_ids to reach it from an admin host.",
    var.admin_key_secret_arn == null ? "The admin key is off (no admin_key_secret_arn)." : "",
  ])
}
