output "queue_address" {
  description = "RPA Queue's address: the RPA Queue credential's URL in n8n."
  value       = module.rpa_queue.queue_address
}

output "load_balancer_dns_name" {
  description = "Point queue_host's DNS record here, in a zone n8n's tasks resolve."
  value       = module.rpa_queue.load_balancer_dns_name
}

output "cluster_name" {
  description = "The ECS cluster's name, for monitoring and scaling."
  value       = module.rpa_queue.cluster_name
}

output "service_name" {
  description = "RPA Queue's ECS service, for monitoring and scaling, and to find its task's address for the admin commands."
  value       = module.rpa_queue.service_name
}

output "rds" {
  description = "The database's address and the secrets for the one-time role setup."
  value       = module.rpa_queue.rds
}

output "notes" {
  description = "What is left to do after apply."
  value       = module.rpa_queue.notes
}
