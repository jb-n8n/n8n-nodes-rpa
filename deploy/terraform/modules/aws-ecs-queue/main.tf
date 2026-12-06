# Runs RPA Queue (the rpa-queue image), the work queues of browser and desktop bots, as Fargate tasks in an existing
# ECS cluster, behind an internal network load balancer on 443 that only n8n's tasks reach. Its database is one you run
# (database_url_secret_arn) or an RDS instance the module creates (rds), never RPA Control's.
#
# One source: the resources are aws-ecs-control's, called with the internal input internal_rpa_queue_module, which only
# this module can set (aws-ecs-control refuses it from anywhere else). There they take RPA Queue's names, paths, settings
# prefix (RPA_QUEUE_) and database names, and leave out the machine side's two switches. This module fixes what only
# the Windows machines would change: the load balancer is network (TLS in the task, with the certificate in Secrets
# Manager), internal, and admits no address range, so n8n_security_group_ids are the only ones that reach it. The
# secrets-as-files entry shell, the one-off migration task, the two execution roles, the hardening and the RDS database
# are aws-ecs-control's, as its README describes them.

module "queue" {
  source = "../aws-ecs-control"

  internal_rpa_queue_module = path.module

  name             = var.name
  vpc_id           = var.vpc_id
  subnet_ids       = var.subnet_ids
  desired_count    = var.desired_count
  cluster_arn      = var.cluster_arn
  image            = var.image
  cpu_architecture = var.cpu_architecture
  public_hosts     = var.public_hosts

  # n8n is RPA Queue's only client, inside the VPC: no address range, no internet-facing load balancer, TLS in the task.
  load_balancer = {
    type          = "network"
    internal      = true
    allowed_cidrs = []
  }
  n8n_security_group_ids     = var.n8n_security_group_ids
  tls_certificate_secret_arn = var.tls_certificate_secret_arn
  tls_key_secret_arn         = var.tls_key_secret_arn

  database_url_secret_arn         = var.database_url_secret_arn
  migrate_database_url_secret_arn = var.migrate_database_url_secret_arn
  migrate_on_apply                = var.migrate_on_apply
  database_cidrs                  = var.database_cidrs
  database_port                   = var.database_port
  database_ca_pem                 = var.database_ca_pem
  rds                             = var.rds
  secrets_kms_key_arns            = var.secrets_kms_key_arns

  admin_key_secret_arn     = var.admin_key_secret_arn
  admin_key_expires        = var.admin_key_expires
  admin_security_group_ids = var.admin_security_group_ids
  metrics_token_secret_arn = var.metrics_token_secret_arn

  audit_url                      = var.audit_url
  audit_hmac_key_secret_arn      = var.audit_hmac_key_secret_arn
  audit_authorization_secret_arn = var.audit_authorization_secret_arn
  audit_ca_pem                   = var.audit_ca_pem
  audit_cidrs                    = var.audit_cidrs

  # Following the machines of the pools the queues feed: nothing of it unless control_url is set.
  internal_rpa_queue_control = var.control_url == null ? null : {
    url            = var.control_url
    key_secret_arn = var.control_key_secret_arn
    ca_pem         = var.control_ca_pem
    cidrs          = var.control_cidrs
  }

  allow_newer_schema              = var.allow_newer_schema
  platform_egress_cidrs           = var.platform_egress_cidrs
  platform_egress_prefix_list_ids = var.platform_egress_prefix_list_ids
  vpc_dns_cidrs                   = var.vpc_dns_cidrs
  cpu                             = var.cpu
  memory                          = var.memory
  log_retention_days              = var.log_retention_days
  tags                            = var.tags
}
