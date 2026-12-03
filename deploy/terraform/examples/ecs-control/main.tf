# Runs RPA Control next to an n8n that already runs on Amazon ECS (queue mode, in a VPC with private subnets), with its
# own RDS PostgreSQL and TLS in the task behind a Network Load Balancer on 443. Fill in the variables (a terraform.tfvars
# file, or -var), then terraform init and apply. Before the apply, put the certificate chain and its key into two
# Secrets Manager secrets. The first apply stops at the database migration by design, as the database roles do not
# exist yet: make them once (the module's README, "Database roles on RDS"), apply again, and point the DNS name at the
# load balancer (the module's notes output; docs/install/rpa-control-kubernetes.md, section "Amazon ECS"). Each apply
# that changes the image runs the migration first, with the AWS CLI (the module's README, "Migration step").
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

module "rpa_control" {
  source = "../../modules/aws-ecs-control"

  subnet_ids   = var.private_subnet_ids # the module takes the VPC from them
  cluster_arn  = var.cluster_arn
  image        = var.image
  public_hosts = [var.control_host]

  # 443 only, from the machines' ranges and n8n's workers. The admin listener is not exposed.
  load_balancer = {
    type          = "network"
    internal      = var.internet_facing == false
    subnet_ids    = var.internet_facing ? var.public_subnet_ids : null
    allowed_cidrs = var.machine_cidrs
  }
  n8n_security_group_ids     = var.n8n_security_group_ids
  tls_certificate_secret_arn = var.tls_certificate_secret_arn
  tls_key_secret_arn         = var.tls_key_secret_arn

  # RPA Control's own database, checked against the region's RDS certificate bundle.
  rds             = { admin_security_group_ids = var.bastion_security_group_ids }
  database_ca_pem = file(var.rds_ca_bundle_path)

  platform_egress_cidrs = var.platform_egress_cidrs
  tags                  = var.tags
}
