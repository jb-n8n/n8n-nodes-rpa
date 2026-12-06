# Inputs of the aws-ecs-queue module: the inputs of aws-ecs-control that RPA Queue has, with the same names, and
# rpa_control. Nothing the Windows machines use is here: no load_balancer (the load balancer is internal, network, and
# reached by n8n_security_group_ids only), no approve_new_machines and no require_policy. aws-ecs-control checks every
# value passed on; the refusals below are RPA Queue's own. No secret is ever a value here: secrets are Secrets Manager
# ARNs.

variable "name" {
  description = "Name of the ECS service and prefix of every resource (load balancer, target group, security groups, roles, task definitions, log group, secrets, database). At most 28 characters. The default differs from aws-ecs-control's (rpa-control), so both modules apply side by side in one account and VPC."
  type        = string
  default     = "rpa-queue"
  nullable    = false

  validation {
    condition     = var.rpa_control == null ? true : var.name != var.rpa_control.name
    error_message = "name is the name of the RPA Control in rpa_control: every resource of RPA Queue would take the name of one of RPA Control's. Give RPA Queue a name of its own, for example the default rpa-queue."
  }
}

variable "vpc_id" {
  description = "Optional: the module takes the VPC from subnet_ids (every subnet given, the database's included, must be in one VPC). Set, it must be that VPC."
  type        = string
  default     = null
}

variable "subnet_ids" {
  description = "Private subnets for the task, the internal load balancer and (with rds) the database, in two or more Availability Zones, in the VPC of n8n's tasks. They need a route to the image registry, Secrets Manager and CloudWatch Logs (a NAT gateway or VPC endpoints)."
  type        = list(string)
}

variable "desired_count" {
  description = "RPA Queue's tasks: 1, or 2 of which one leads (a lease in the database) and the other takes over when it stops or is lost. With 2 a deployment replaces one task at a time. More than 2 is refused: one task serves at a time."
  type        = number
  default     = 1
  nullable    = false
}

variable "cluster_arn" {
  description = "ARN of the existing ECS cluster (arn:aws:ecs:<region>:<account>:cluster/<name>), for example n8n's. The region and account of every other ARN come from it."
  type        = string
}

variable "image" {
  description = "The rpa-queue image with a tag and/or a digest, for example ghcr.io/jb-n8n/rpa-queue:<version> (the same version as rpa-browser)."
  type        = string
}

variable "cpu_architecture" {
  description = "X86_64 or ARM64 (the image is published for both)."
  type        = string
  default     = "X86_64"
  nullable    = false
}

variable "public_hosts" {
  description = "The host names n8n dials (RPA_QUEUE_PUBLIC_HOSTS), lowercase, each with :port only when it is not 443. The first one is RPA Queue's address, https://<first>: the RPA Queue credential's URL in n8n, to which client keys are bound. Point its DNS name, in a zone n8n's tasks resolve, at load_balancer_dns_name. The certificate must name it."
  type        = list(string)
}

variable "n8n_security_group_ids" {
  description = "Security groups of the n8n tasks that use RPA Queue: the workers, and the main instance, where the RPA Queue Trigger runs. They are the only ones that reach the load balancer, on 443."
  type        = list(string)
}

variable "tls_certificate_secret_arn" {
  description = "The Secrets Manager secret whose whole SecretString is the certificate chain in PEM for every public host (the server's certificate first). RPA Queue serves TLS itself. Read at task start: restart the service after renewing it."
  type        = string
  nullable    = false

  validation {
    condition = var.rpa_control == null ? true : length(setintersection(
      toset([var.tls_certificate_secret_arn, var.tls_key_secret_arn]), toset(var.rpa_control.tls_secret_arns)
    )) == 0
    error_message = "tls_certificate_secret_arn or tls_key_secret_arn is a secret of the RPA Control in rpa_control: RPA Queue needs a certificate of its own, so make one that names the first of public_hosts, put its chain and its key in two new secrets and give their ARNs."
  }
}

variable "tls_key_secret_arn" {
  description = "The secret whose whole SecretString is that certificate's unencrypted private key in PEM."
  type        = string
  nullable    = false
}

variable "database_url_secret_arn" {
  description = "A database you run: the secret whose whole SecretString is the runtime role's postgres:// URL of RPA Queue's own database, password included (for TLS: ?sslmode=verify-full, and &sslrootcert=/tmp/rpa-secrets/database_ca.pem with database_ca_pem). Never RPA Control's database. Set this or rds, not both."
  type        = string
  default     = null

  validation {
    condition = var.rpa_control == null ? true : length(setintersection(
      toset(compact([var.database_url_secret_arn, var.migrate_database_url_secret_arn])), toset(var.rpa_control.database_secret_arns)
    )) == 0
    error_message = "database_url_secret_arn or migrate_database_url_secret_arn is a database secret of the RPA Control in rpa_control: RPA Queue and RPA Control each need a database of their own, so make a database and its two roles for RPA Queue and point database_url_secret_arn and migrate_database_url_secret_arn at their URLs, or set rds."
  }
}

variable "migrate_database_url_secret_arn" {
  description = "With database_url_secret_arn: the secret holding the owner role's postgres:// URL. The module then makes the migration task (<name>-migrate), the only task that reads it, and runs it on apply (migrate_on_apply). Null: no migration task; you run the migrations yourself (entrypoint.sh migrate) before each upgrade."
  type        = string
  default     = null
}

variable "migrate_on_apply" {
  description = "true (the default): terraform apply runs the migration task once for each new revision of it, waits for it and fails unless it succeeded, before the service takes the new task definition. Needs the AWS CLI v2 and sh where Terraform runs. false: run the migrate_command output before each upgrade."
  type        = bool
  default     = true
  nullable    = false
}

variable "database_cidrs" {
  description = "With database_url_secret_arn: where the database is (egress on database_port). With rds: ignored (the database's own security group)."
  type        = list(string)
  default     = []
  nullable    = false
}

variable "database_port" {
  description = "The database's port."
  type        = number
  default     = 5432
  nullable    = false
}

variable "database_ca_pem" {
  description = "The database server's CA certificate(s) in PEM, not a secret: written to /tmp/rpa-secrets/database_ca.pem in the task for the URL's sslrootcert. Required with rds: the region's RDS bundle (https://truststore.pki.rds.amazonaws.com/<region>/<region>-bundle.pem), for example file(\"eu-west-1-bundle.pem\")."
  type        = string
  default     = null
}

variable "rds" {
  description = <<-EOT
    A PostgreSQL instance this module creates for RPA Queue, as aws-ecs-control's rds: private, encrypted, Multi-AZ,
    with its master password managed by RDS in Secrets Manager and two generated role passwords (rpa_queue_owner for
    the migration task only, rpa_queue_app for RPA Queue). The roles are made once, by you, with the master user
    (README: Database roles on RDS). PostgreSQL 18 (the default) puts the hybrid post-quantum group X25519MLKEM768
    first. Storage starts at allocated_storage (20 GiB) and grows up to max_allocated_storage (100 GiB; 0 turns storage
    autoscaling off). Null: give database_url_secret_arn instead.
  EOT
  type = object({
    instance_class           = optional(string, "db.t4g.small")
    engine_version           = optional(string, "18")
    allocated_storage        = optional(number, 20)
    max_allocated_storage    = optional(number, 100)
    multi_az                 = optional(bool, true)
    deletion_protection      = optional(bool, true)
    backup_retention_days    = optional(number, 7)
    kms_key_arn              = optional(string)
    subnet_ids               = optional(list(string))
    admin_security_group_ids = optional(list(string), [])
  })
  default = null
}

variable "secrets_kms_key_arns" {
  description = "Customer managed KMS keys of the secrets the task reads, if any: the execution role gets kms:Decrypt on them. The aws/secretsmanager key needs no grant."
  type        = list(string)
  default     = []
  nullable    = false
}

variable "admin_key_secret_arn" {
  description = "The secret holding RPA Queue's break-glass admin key (rpa_ak_ and 32 random bytes in base64url), never RPA Control's. The admin commands that make work queues and their client keys need it (README: A queue key). Null: the admin key is off."
  type        = string
  default     = null

  validation {
    condition     = var.rpa_control == null || var.admin_key_secret_arn == null ? true : var.admin_key_secret_arn != var.rpa_control.admin_key_secret_arn
    error_message = "admin_key_secret_arn is the admin key secret of the RPA Control in rpa_control: RPA Queue needs an admin key of its own, so make a new key in a secret of its own and give its ARN."
  }
}

variable "admin_key_expires" {
  description = "When the admin key stops working, an RFC 3339 time (2027-01-31T00:00:00Z). Required with admin_key_secret_arn."
  type        = string
  default     = null
}

variable "metrics_token_secret_arn" {
  description = "The secret holding the token /metrics on the admin listener asks for (Authorization: Bearer), one line of rpa_mt_ and 32 random bytes in base64url, or two such lines while you replace it. Given to the task as a file. Null: /metrics refuses every request."
  type        = string
  default     = null
}

variable "audit_url" {
  description = "The collector's https:// address RPA Queue delivers its audit events to (RPA_QUEUE_AUDIT_URL, source rpa-queue), without a query, user name or #fragment. Null (the default): events stay in RPA Queue's database."
  type        = string
  default     = null
}

variable "audit_hmac_key_secret_arn" {
  description = "The secret holding the HMAC key that signs every audit delivery (X-RPA-Signature), at least 32 characters, for example the output of openssl rand -hex 32. Required with audit_url."
  type        = string
  default     = null
}

variable "audit_authorization_secret_arn" {
  description = "For a collector that wants a token: the secret holding the whole Authorization header value sent with every audit delivery, such as Bearer <token>. Written to a file in the task. Only with audit_url."
  type        = string
  default     = null
}

variable "audit_ca_pem" {
  description = "The PEM certificate(s) of the CA that issued the collector's certificate, when that is not a public CA; not a secret. Null: the public CAs only."
  type        = string
  default     = null
}

variable "audit_cidrs" {
  description = "Where the audit collector is: the task may reach these ranges on the port of audit_url (443 when it names none). Required with audit_url."
  type        = list(string)
  default     = []
  nullable    = false
}

variable "control_url" {
  description = "To follow the machines of the Windows pools the queues feed: RPA Control's address, https://host[:port] with no path (RPA_QUEUE_CONTROL_URL), the address its client keys are bound to. RPA Queue then asks RPA Control how many machines of each such pool are online and free, and hands out an item of a pool only while one can take it. Null (the default): a pool has its limit on runs at once alone."
  type        = string
  default     = null

  validation {
    condition     = var.control_url == null || can(regex("^https://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?/?$", var.control_url))
    error_message = "control_url must be RPA Control's address, https://host[:port] in lowercase, with no path, query, user name or #fragment (for example https://rpa.example.com)."
  }
}

variable "control_key_secret_arn" {
  description = "The secret holding a read-only client key of RPA Control for the pools the queues feed, as `control key create --read-only --pools <a,b>` printed it (rpa_ck_...@host). Written to a file in the task (RPA_QUEUE_CONTROL_KEY_FILE). Required with control_url."
  type        = string
  default     = null

  validation {
    condition     = var.control_url == null ? var.control_key_secret_arn == null : can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.control_key_secret_arn))
    error_message = "control_key_secret_arn is required with control_url (a full Secrets Manager secret ARN, ending in the 6-character suffix), and only with it."
  }
}

variable "control_ca_pem" {
  description = "The PEM certificate(s) of the CA that issued RPA Control's certificate, when that is not a public CA; not a secret. RPA Queue then trusts that CA alone for RPA Control (RPA_QUEUE_CONTROL_CA_FILE). Null: the public CAs only."
  type        = string
  default     = null

  validation {
    condition     = var.control_ca_pem == null || (var.control_url != null && can(regex("-----BEGIN CERTIFICATE-----", var.control_ca_pem)))
    error_message = "control_ca_pem must hold PEM certificates, and is only for a control_url."
  }
}

variable "control_cidrs" {
  description = "Where RPA Control's load balancer is: the task may reach these ranges on the port of control_url (443 when it names none), and nothing else there. Required with control_url."
  type        = list(string)
  default     = []
  nullable    = false

  validation {
    condition     = alltrue([for c in var.control_cidrs : can(cidrhost(c, 0)) && !startswith(cidrhost(c, 0), "169.254.")])
    error_message = "control_cidrs must be CIDRs outside the link-local range, for example 10.0.30.0/24."
  }
  validation {
    condition     = (var.control_url == null) == (length(var.control_cidrs) == 0)
    error_message = "control_cidrs is required with control_url (the task's only egress to RPA Control is to these ranges), and only with it."
  }
}

variable "admin_security_group_ids" {
  description = "Security groups that may reach the admin listener (8081: admin API, /metrics) on the task's address, for example a bastion or the metrics scraper. Empty (the default): the admin listener stays on the task's loopback. It is never on the load balancer. Never n8n's security groups: n8n runs user code."
  type        = list(string)
  default     = []
  nullable    = false
}

variable "allow_newer_schema" {
  description = "true only to run the previous release on a database the next one migrated, a rollback by one release (RPA_QUEUE_ALLOW_NEWER_SCHEMA). Set it back to false after you roll forward."
  type        = bool
  default     = false
  nullable    = false
}

variable "platform_egress_cidrs" {
  description = "CIDRs the task may reach on 443 for the platform: the image registry, Secrets Manager and CloudWatch Logs (your VPC endpoint subnets, or 0.0.0.0/0 behind a NAT gateway)."
  type        = list(string)
  default     = []
  nullable    = false
}

variable "platform_egress_prefix_list_ids" {
  description = "Prefix lists the task may reach on 443, for example the S3 gateway endpoint's (ECR image layers come from S3)."
  type        = list(string)
  default     = []
  nullable    = false
}

variable "vpc_dns_cidrs" {
  description = "Where the task sends DNS queries (TCP and UDP 53). Null: the VPC's Route 53 Resolver."
  type        = list(string)
  default     = null
}

variable "cpu" {
  description = "Task CPU units (512 = 0.5 vCPU)."
  type        = number
  default     = 512
  nullable    = false
}

variable "memory" {
  description = "Task memory in MiB; a valid Fargate combination with cpu."
  type        = number
  default     = 1024
  nullable    = false
}

variable "log_retention_days" {
  description = "Retention of the service's CloudWatch log group."
  type        = number
  default     = 90
  nullable    = false
}

variable "tags" {
  description = "Tags for every resource the module creates."
  type        = map(string)
  default     = {}
  nullable    = false
}

variable "rpa_control" {
  description = "Optional, when RPA Control runs beside RPA Queue: the for_rpa_queue output of its aws-ecs-control module (rpa_control = module.rpa_control.for_rpa_queue). The module then refuses RPA Control's name, database secrets, certificate secrets and admin key secret: RPA Queue needs its own. RPA Queue also refuses a database that belongs to RPA Control when it starts, whether this is set or not."
  type = object({
    name                 = string
    database_secret_arns = list(string)
    tls_secret_arns      = list(string)
    admin_key_secret_arn = optional(string)
  })
  default = null
}
