# Runs RPA Queue, the work queues, next to an n8n that already runs on Amazon ECS (in a VPC with private subnets), with
# its own RDS PostgreSQL and TLS in the task behind an internal Network Load Balancer that only n8n's tasks reach. Fill
# in the variables (a terraform.tfvars file, or -var), then terraform init and apply. Before the apply, put the
# certificate chain, its key and RPA Queue's admin key into three Secrets Manager secrets. The first apply stops at the
# database migration by design, as the database roles do not exist yet: make them once (the module's README, "Database
# roles on RDS"), apply again, and point the DNS name at the load balancer (the module's notes output). Then make a
# queue key and the credential in n8n: docs/install/rpa-queue-ecs.md.
terraform {
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.89.0, < 7.0.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

module "rpa_queue" {
  source = "../../modules/aws-ecs-queue"

  subnet_ids   = var.private_subnet_ids # the module takes the VPC from them
  cluster_arn  = var.cluster_arn
  image        = var.image
  public_hosts = [var.queue_host]

  # 443 on an internal load balancer, from n8n's workers and main instance only. The admin listener is not on it.
  n8n_security_group_ids     = var.n8n_security_group_ids
  tls_certificate_secret_arn = var.tls_certificate_secret_arn
  tls_key_secret_arn         = var.tls_key_secret_arn

  # RPA Queue's own database, checked against the region's RDS certificate bundle.
  rds             = { admin_security_group_ids = var.bastion_security_group_ids }
  database_ca_pem = file(var.rds_ca_bundle_path)

  # The admin key makes the work queues and their client keys, from the bastion (docs/install/rpa-queue-ecs.md).
  admin_key_secret_arn     = var.admin_key_secret_arn
  admin_key_expires        = var.admin_key_expires
  admin_security_group_ids = var.bastion_security_group_ids

  platform_egress_cidrs = var.platform_egress_cidrs
  tags                  = var.tags
}
