output "control_address" {
  description = "The one address: the machines' -ControlUrl and the RPA Control credential's URL in n8n."
  value       = module.rpa_control.control_address
}

output "load_balancer_dns_name" {
  description = "Point control_host's DNS record here."
  value       = module.rpa_control.load_balancer_dns_name
}

output "rds" {
  description = "The database's address and the secrets for the one-time role setup."
  value       = module.rpa_control.rds
}

output "migrate_command" {
  description = "Runs the database migration by hand, for migrate_on_apply = false (the module's README, Upgrades without the AWS CLI)."
  value       = module.rpa_control.migrate_command
}

output "notes" {
  description = "What is left to do after apply."
  value       = module.rpa_control.notes
}
