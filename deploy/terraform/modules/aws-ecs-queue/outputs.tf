# Outputs of the aws-ecs-queue module. None holds a secret: secrets are given by ARN only.

output "queue_address" {
  description = "RPA Queue's address, https://<first public host>: the RPA Queue credential's URL in n8n. The client keys RPA Queue makes are bound to it."
  value       = module.queue.control_address
}

output "load_balancer_dns_name" {
  description = "Point the first public host's DNS name (an alias or CNAME record in a zone n8n's tasks resolve) at this."
  value       = module.queue.load_balancer_dns_name
}

output "load_balancer_security_group_id" {
  description = "The load balancer's security group. If the n8n tasks' egress is restricted, allow TCP 443 to it."
  value       = module.queue.load_balancer_security_group_id
}

output "security_group_id" {
  description = "The RPA Queue task's security group."
  value       = module.queue.security_group_id
}

output "cluster_name" {
  description = "The ECS cluster's name, for monitoring and for scaling targets (service/<cluster name>/<service name>)."
  value       = element(split("/", var.cluster_arn), 1)
}

output "service_name" {
  description = "The ECS service's name, for monitoring and for scaling targets."
  value       = module.queue.service_name
}

output "log_group_name" {
  description = "The CloudWatch log group of RPA Queue's tasks and of its migration task (streams rpa-queue/...)."
  value       = module.queue.log_group_name
}

output "metrics_port" {
  description = "The admin listener's port on the task's address, where /metrics is (rpa_queue_* series), over HTTPS with the task's certificate and the token of metrics_token_secret_arn as Authorization: Bearer. Only admin_security_group_ids reach it; without them it stays on the task's loopback."
  value       = 8081
}

output "rds" {
  description = "With rds: the database's address, the RDS-managed master secret's ARN (for the one-time role setup only) and the ARNs of the two role passwords. Null without rds."
  value       = module.queue.rds
}

output "migrate_command" {
  description = "With a migration task (rds or migrate_database_url_secret_arn): one shell line that runs its latest revision in the service's network, waits for it to stop and prints the migrate container's exit code (0: done). Run it before each upgrade when migrate_on_apply is false. Names no secret. Null without a migration task."
  value       = module.queue.migrate_command
}

output "notes" {
  description = "What is left to do after apply."
  value = compact([
    "Point the DNS name of ${split(":", var.public_hosts[0])[0]}, in a zone n8n's tasks resolve, at ${module.queue.load_balancer_dns_name}. The RPA Queue credential in n8n uses https://${var.public_hosts[0]}, and only n8n_security_group_ids reach it.",
    var.rds == null ? "" : "The two database roles are made once, with the master user (README: Database roles on RDS). Without them the migration fails and the apply stops before the service.",
    var.rds != null || var.migrate_database_url_secret_arn != null ? (
      var.migrate_on_apply ? "" : "migrate_on_apply is false: before each upgrade, apply the migration task alone, run migrate_command and check that it prints 0, then apply."
    ) : "No migration task (no migrate_database_url_secret_arn): run entrypoint.sh migrate with the owner role before each upgrade.",
    var.admin_key_secret_arn == null ? "The admin key is off (no admin_key_secret_arn): turn it on to make work queues and their client keys (README: A queue key)." : "",
    length(var.admin_security_group_ids) > 0 && var.metrics_token_secret_arn == null ? "/metrics refuses every request (no metrics_token_secret_arn): give a metrics token to scrape it." : "",
    length(var.admin_security_group_ids) > 0 ? "The admin listener (8081: admin API, /metrics) is reachable from admin_security_group_ids on the task's address (aws ecs describe-tasks). It serves HTTPS with the task's certificate: an admin host or the metrics scraper trusts its CA and checks the name ${split(":", var.public_hosts[0])[0]} (npx n8n-nodes-rpa control: --ca-file and --tls-name)." : "The admin listener stays on the task's loopback: set admin_security_group_ids to reach it from an admin host or the metrics scraper.",
  ])
}
