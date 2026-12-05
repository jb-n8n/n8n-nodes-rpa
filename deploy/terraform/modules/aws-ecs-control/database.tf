# With rds: RPA Control's own PostgreSQL, private and encrypted, and two generated role passwords.
#
# - The master user's password is managed by RDS in Secrets Manager (manage_master_user_password): never in the plan or
#   state, and never given to a task. You use it once, to make the two roles (README: Database roles on RDS).
# - The owner role (rpa_control_owner) runs the migrations, in the one-off migration task (migrate.tf), the only task
#   that reads its password; the runtime role (rpa_control_app) runs RPA Control with data rights only. Their passwords
#   are generated as aws-ecs-browser's token is: an ephemeral random_password written with the write-only
#   secret_string_wo, so neither enters plan or state. To rotate one, change its secret_string_wo_version, apply,
#   ALTER ROLE ... PASSWORD to match, and restart the service.
# - Post-quantum key exchange on the task's link to the database: from PostgreSQL 18, a parameter group sets ssl_groups
#   to the hybrid X25519MLKEM768 first, then the classical groups (dynamic, no reboot; ML-KEM needs TLS 1.3, which
#   RPA Control's client and RDS both speak). PostgreSQL 16 and 17 cannot select a hybrid group: they keep RDS's
#   default parameter group, and the link stays classical. RDS's default rds.force_ssl (1 from PostgreSQL 15) applies
#   either way, as this group sets nothing else.
# - Storage autoscaling: RDS grows the storage from allocated_storage up to max_allocated_storage (0: off) when less than
#   10 % is free, and never shrinks it; the provider then ignores a plan's smaller allocated_storage. A full disk would
#   stop the database, and what RPA Control keeps there (finished items for their queue's retention time, audit events
#   not yet delivered) grows with use.
# - The database's security group admits the database port from the task's security group (the service and the
#   migration task) and rds.admin_security_group_ids only.

resource "aws_security_group" "db" {
  count = var.rds == null ? 0 : 1

  name        = "${var.name}-db"
  description = "${local.product} database: from the ${local.product} task only"
  vpc_id      = local.vpc_id
  tags        = merge(var.tags, { Name = "${var.name}-db" })
}

resource "aws_vpc_security_group_ingress_rule" "db_from_task" {
  count = var.rds == null ? 0 : 1

  security_group_id            = aws_security_group.db[0].id
  description                  = local.product
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = var.database_port
  to_port                      = var.database_port
  tags                         = var.tags
}

resource "aws_vpc_security_group_ingress_rule" "db_from_admin" {
  for_each = var.rds == null ? {} : { for i, id in var.rds.admin_security_group_ids : tostring(i) => id }

  security_group_id            = aws_security_group.db[0].id
  description                  = "One-time role setup from an admin host"
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = var.database_port
  to_port                      = var.database_port
  tags                         = var.tags
}

locals {
  rds_major = var.rds == null ? null : tonumber(split(".", var.rds.engine_version)[0])
  # PostgreSQL 18 and later: the hybrid post-quantum group first, the classical ones for clients without it.
  rds_ssl_groups = local.rds_major == null ? false : local.rds_major >= 18
}

resource "aws_db_parameter_group" "this" {
  count = local.rds_ssl_groups ? 1 : 0

  name_prefix = "${var.name}-"
  family      = "postgres${local.rds_major}"
  description = "${local.product} database: post-quantum (hybrid ML-KEM) TLS key exchange first"
  tags        = var.tags

  parameter {
    name         = "ssl_groups"
    value        = "X25519MLKEM768:X25519:prime256v1"
    apply_method = "immediate"
  }

  # A new family (a major upgrade) makes a new group before the instance leaves the old one.
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_subnet_group" "this" {
  count = var.rds == null ? 0 : 1

  name       = var.name
  subnet_ids = coalesce(var.rds.subnet_ids, var.subnet_ids)
  tags       = var.tags
}

resource "aws_db_instance" "this" {
  count = var.rds == null ? 0 : 1

  identifier                  = var.name
  engine                      = "postgres"
  engine_version              = var.rds.engine_version
  instance_class              = var.rds.instance_class
  allocated_storage           = var.rds.allocated_storage
  max_allocated_storage       = var.rds.max_allocated_storage
  storage_type                = "gp3"
  storage_encrypted           = true
  kms_key_id                  = var.rds.kms_key_arn
  db_name                     = local.database_name
  username                    = "${local.database_name}_admin"
  manage_master_user_password = true
  port                        = var.database_port
  db_subnet_group_name        = aws_db_subnet_group.this[0].name
  parameter_group_name        = local.rds_ssl_groups ? aws_db_parameter_group.this[0].name : null
  vpc_security_group_ids      = [aws_security_group.db[0].id]
  publicly_accessible         = false
  multi_az                    = var.rds.multi_az
  deletion_protection         = var.rds.deletion_protection
  backup_retention_period     = var.rds.backup_retention_days
  copy_tags_to_snapshot       = true
  skip_final_snapshot         = false
  final_snapshot_identifier   = "${var.name}-final"
  auto_minor_version_upgrade  = true
  # PostgreSQL 15 and later refuse connections without TLS by default (rds.force_ssl); RPA Control connects with
  # sslmode=verify-full against database_ca_pem.
  tags = var.tags
}

ephemeral "random_password" "role" {
  for_each = var.rds == null ? toset([]) : toset(["app", "owner"])

  # 40 letters and digits: nothing a URL, SQL or a shell needs escaped.
  length  = 40
  special = false
}

resource "aws_secretsmanager_secret" "role" {
  for_each = var.rds == null ? toset([]) : toset(["app", "owner"])

  name_prefix = "${var.name}-db-${each.key}-"
  description = "Password of the ${local.product} database role ${local.database_name}_${each.key} (${var.name})."
  kms_key_id  = var.rds.kms_key_arn
  tags        = var.tags
}

resource "aws_secretsmanager_secret_version" "role" {
  for_each = var.rds == null ? toset([]) : toset(["app", "owner"])

  secret_id                = aws_secretsmanager_secret.role[each.key].id
  secret_string_wo         = ephemeral.random_password.role[each.key].result
  secret_string_wo_version = 1
}
