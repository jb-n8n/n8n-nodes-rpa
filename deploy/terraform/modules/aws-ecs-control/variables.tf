# Inputs of the aws-ecs-control module. No secret is ever a value here: secrets are Secrets Manager ARNs, and the
# database role passwords the module makes (with rds) are generated write-only, so no secret enters the plan or state.

variable "name" {
  description = "Name of the ECS service and prefix of every resource (load balancer, target group, security groups, roles, task definitions, log group, secrets, database). At most 28 characters: the target group and the load balancer append nothing, the security groups append -lb, -task and -db."
  type        = string
  default     = "rpa-control"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,26}[a-z0-9]$", var.name))
    error_message = "name must be 2 to 28 lowercase letters, digits and hyphens, starting with a letter and not ending with a hyphen."
  }
}

variable "vpc_id" {
  description = "Optional: the module takes the VPC from subnet_ids (every subnet given, the load balancer's and the database's included, must be in one VPC). Set, it must be that VPC. RPA Control, its load balancer, its security groups and (with rds) its database go there."
  type        = string
  default     = null

  validation {
    condition     = var.vpc_id == null || can(regex("^vpc-[0-9a-f]+$", var.vpc_id))
    error_message = "vpc_id must be a VPC ID (vpc-...)."
  }
}

variable "subnet_ids" {
  description = "Private subnets for the task (and, with rds, the database), in two or more Availability Zones. They need a route to the image registry, Secrets Manager and CloudWatch Logs (a NAT gateway or VPC endpoints)."
  type        = list(string)

  validation {
    condition     = length(var.subnet_ids) > 0 && alltrue([for s in var.subnet_ids : can(regex("^subnet-[0-9a-f]+$", s))])
    error_message = "subnet_ids must list at least one subnet ID (subnet-...)."
  }
}

variable "desired_count" {
  description = "RPA Control's tasks: 1, or 2 of which one leads (a lease in the database) and the other takes over when it stops or is lost, so a task can die or be replaced while the other leads. With 2 a deployment replaces one task at a time, and Fargate spreads the tasks over the Availability Zones of subnet_ids. More than 2 is refused: one task serves at a time, so a third adds no capacity. Operator guide: docs/install/rpa-control-kubernetes.md, Two replicas."
  type        = number
  default     = 1

  validation {
    condition     = contains([1, 2], var.desired_count)
    error_message = "desired_count must be 1 or 2: one task leads at a time and the other stands by to take over, so a third adds no capacity."
  }
}

variable "cluster_arn" {
  description = "ARN of the existing ECS cluster (arn:aws:ecs:<region>:<account>:cluster/<name>). The region and account of every other ARN come from it."
  type        = string

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:ecs:[a-z0-9-]+:[0-9]{12}:cluster/[A-Za-z0-9_-]{1,255}$", var.cluster_arn))
    error_message = "cluster_arn must be an ECS cluster ARN, arn:aws:ecs:<region>:<account>:cluster/<name>."
  }
}

variable "image" {
  description = "The rpa-control image with a tag and/or a digest, for example ghcr.io/jb-n8n/rpa-control:0.3.0 (the same version as rpa-browser)."
  type        = string

  validation {
    condition = !can(regex("\\s", var.image)) && (
      can(regex("@sha256:[a-f0-9]{64}$", var.image)) ||
      can(regex(":[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$", split("@", element(split("/", var.image), length(split("/", var.image)) - 1))[0]))
    )
    error_message = "image needs a tag (:0.3.0) or a digest (@sha256:<64 hex characters>)."
  }
}

variable "cpu_architecture" {
  description = "X86_64 or ARM64 (the image is published for both)."
  type        = string
  default     = "X86_64"

  validation {
    condition     = contains(["X86_64", "ARM64"], var.cpu_architecture)
    error_message = "cpu_architecture must be X86_64 or ARM64."
  }
}

variable "public_hosts" {
  description = "The host names the machines dial (RPA_CONTROL_PUBLIC_HOSTS), lowercase, each with :port only when it is not 443. The first one is the one address, https://<first>: the machines' -ControlUrl and the RPA Control credential's URL in n8n. Point its DNS name at load_balancer_dns_name."
  type        = list(string)

  validation {
    condition = length(var.public_hosts) > 0 && length(var.public_hosts) <= 32 && alltrue([
      for h in var.public_hosts : can(regex("^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$", h))
    ])
    error_message = "public_hosts needs 1 to 32 lowercase host names, each with an optional :port, no scheme or path (rpa.example.com)."
  }
}

variable "load_balancer" {
  description = <<-EOT
    The machines' and n8n's HTTPS address on 443. Only 443 is open on it; the admin listener is never behind it.
    type: network (TLS in the task, with tls_certificate_secret_arn and tls_key_secret_arn; client addresses preserved)
    or application (TLS at the load balancer with the ACM certificate_arn; RPA Control trusts the X-Forwarded-For of
    every address in its subnet_ids).
    internal: true keeps it inside the VPC (machines reach it over a VPN or Direct Connect); false makes it
    internet-facing in public subnet_ids.
    subnet_ids: the load balancer's subnets. network: default the task's subnet_ids. application: required, subnets that
    hold the load balancer only and none of the task's subnet_ids: anything else in them could choose the address
    RPA Control counts it under.
    allowed_cidrs: the machines' address ranges that may reach 443. n8n_security_group_ids are admitted as well.
    ssl_policy (application only): default ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09, TLS 1.3 and 1.2 with hybrid
    post-quantum key exchange (ML-KEM) offered on TLS 1.3; ELBSecurityPolicy-TLS13-1-3-PQ-2025-09 for TLS 1.3 only.
  EOT
  type = object({
    type            = optional(string, "network")
    internal        = optional(bool, true)
    subnet_ids      = optional(list(string))
    allowed_cidrs   = list(string)
    certificate_arn = optional(string)
    ssl_policy      = optional(string, "ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09")
  })

  validation {
    condition     = contains(["network", "application"], var.load_balancer.type)
    error_message = "load_balancer.type must be network (TLS in the task) or application (TLS at the load balancer)."
  }
  validation {
    condition     = alltrue([for c in var.load_balancer.allowed_cidrs : can(cidrhost(c, 0))])
    error_message = "load_balancer.allowed_cidrs must be CIDRs, for example 198.51.100.0/24."
  }
  validation {
    condition = var.load_balancer.type == "network" ? true : (
      var.load_balancer.subnet_ids == null ? false : (
        length(var.load_balancer.subnet_ids) > 0 && length(setintersection(toset(var.load_balancer.subnet_ids), toset(var.subnet_ids))) == 0
      )
    )
    error_message = "load_balancer.subnet_ids is required with type application: give the load balancer subnets of its own, none of subnet_ids. RPA Control trusts the X-Forwarded-For of every address in them, so anything else there could choose the address it is counted under."
  }
  validation {
    condition     = var.load_balancer.type == "network" ? var.load_balancer.certificate_arn == null : can(regex("^arn:aws[a-z-]*:acm:", var.load_balancer.certificate_arn))
    error_message = "load_balancer.certificate_arn (an ACM certificate ARN) is required with type application, and not taken with network (the task serves TLS)."
  }
}

variable "n8n_security_group_ids" {
  description = "Security groups of the n8n tasks that run RPA steps (the workers in queue mode). They reach RPA Control through the load balancer on 443, at the one address."
  type        = list(string)

  validation {
    condition     = length(var.n8n_security_group_ids) > 0 && alltrue([for s in var.n8n_security_group_ids : can(regex("^sg-[0-9a-f]+$", s))])
    error_message = "n8n_security_group_ids must list at least one security group ID (sg-...)."
  }
}

variable "tls_certificate_secret_arn" {
  description = "With load_balancer.type network: the Secrets Manager secret whose whole SecretString is the certificate chain in PEM for every public host (the server's certificate first). Read at task start: restart the service after renewing it."
  type        = string
  default     = null

  validation {
    condition     = var.tls_certificate_secret_arn == null || can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.tls_certificate_secret_arn))
    error_message = "tls_certificate_secret_arn must be a full Secrets Manager secret ARN, ending in the 6-character suffix."
  }
}

variable "tls_key_secret_arn" {
  description = "With load_balancer.type network: the secret whose whole SecretString is that certificate's unencrypted private key in PEM."
  type        = string
  default     = null

  validation {
    condition     = var.tls_key_secret_arn == null || can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.tls_key_secret_arn))
    error_message = "tls_key_secret_arn must be a full Secrets Manager secret ARN, ending in the 6-character suffix."
  }
  validation {
    condition = var.load_balancer.type == "network" ? (var.tls_certificate_secret_arn != null && var.tls_key_secret_arn != null) : (
      var.tls_certificate_secret_arn == null && var.tls_key_secret_arn == null
    )
    error_message = "load_balancer.type network needs tls_certificate_secret_arn and tls_key_secret_arn (${var.internal_rpa_queue_module == null ? "RPA Control" : "RPA Queue"} serves TLS); application takes neither (TLS ends at the load balancer)."
  }
}

variable "database_url_secret_arn" {
  description = "A database you run: the secret whose whole SecretString is the runtime role's postgres:// URL, password included (for TLS: ?sslmode=verify-full, and &sslrootcert=/tmp/rpa-secrets/database_ca.pem with database_ca_pem). Set this or rds, not both."
  type        = string
  default     = null

  validation {
    condition     = var.database_url_secret_arn == null || can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.database_url_secret_arn))
    error_message = "database_url_secret_arn must be a full Secrets Manager secret ARN, ending in the 6-character suffix."
  }
  validation {
    condition     = (var.database_url_secret_arn == null) != (var.rds == null)
    error_message = "Set database_url_secret_arn (a database you run) or rds (a database this module creates): exactly one."
  }
}

variable "migrate_database_url_secret_arn" {
  description = "With database_url_secret_arn: the secret holding the owner role's postgres:// URL. The module then makes the migration task (<name>-migrate), the only task that reads it, and runs it on apply (migrate_on_apply). Null: no migration task; you run the migrations yourself (entrypoint.sh migrate) before each upgrade."
  type        = string
  default     = null

  validation {
    condition     = var.migrate_database_url_secret_arn == null || can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.migrate_database_url_secret_arn))
    error_message = "migrate_database_url_secret_arn must be a full Secrets Manager secret ARN, ending in the 6-character suffix."
  }
  validation {
    condition     = var.migrate_database_url_secret_arn == null || var.rds == null
    error_message = "migrate_database_url_secret_arn goes with database_url_secret_arn; with rds the module makes the owner role's secret itself."
  }
}

variable "migrate_on_apply" {
  description = "true (the default): terraform apply runs the migration task once for each new revision of it (a new image, a changed setting), waits for it and fails unless it succeeded, before the service takes the new task definition. Needs the AWS CLI v2 and sh where Terraform runs, with credentials of its own (README: Migration step). false: apply does not run it; run the migrate_command output before each upgrade (README: Upgrades without the AWS CLI)."
  type        = bool
  default     = true
}

variable "database_cidrs" {
  description = "With database_url_secret_arn: where the database is (egress on database_port). With rds: ignored (the database's own security group)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.database_cidrs : can(cidrhost(c, 0)) && !startswith(cidrhost(c, 0), "169.254.")])
    error_message = "database_cidrs must be CIDRs outside the link-local range, for example 10.0.20.0/24."
  }
  validation {
    condition     = var.database_url_secret_arn == null || length(var.database_cidrs) > 0
    error_message = "database_cidrs is required with database_url_secret_arn: the task's only egress to a database is to these ranges."
  }
}

variable "database_port" {
  description = "The database's port."
  type        = number
  default     = 5432

  validation {
    condition     = var.database_port >= 1 && var.database_port <= 65535 && floor(var.database_port) == var.database_port
    error_message = "database_port must be a port number."
  }
}

variable "database_ca_pem" {
  description = "The database server's CA certificate(s) in PEM, not a secret: written to /tmp/rpa-secrets/database_ca.pem in the task for the URL's sslrootcert. Required with rds: the region's RDS bundle (https://truststore.pki.rds.amazonaws.com/<region>/<region>-bundle.pem), for example file(\"eu-west-1-bundle.pem\")."
  type        = string
  default     = null

  validation {
    condition     = var.database_ca_pem == null || can(regex("-----BEGIN CERTIFICATE-----", var.database_ca_pem))
    error_message = "database_ca_pem must hold PEM certificates."
  }
  validation {
    condition     = var.rds == null || var.database_ca_pem != null
    error_message = "database_ca_pem is required with rds: ${var.internal_rpa_queue_module == null ? "RPA Control" : "RPA Queue"} connects with sslmode=verify-full and checks the RDS certificate against it."
  }
}

variable "rds" {
  description = <<-EOT
    A PostgreSQL instance this module creates for RPA Control: private, encrypted, with its master password managed by
    RDS in Secrets Manager (never in state, never given to a task) and two generated role passwords, the owner's (for
    the migration task only) and the runtime role's (for RPA Control). The roles are made once, by you, with the master
    user (README: Database roles on RDS). PostgreSQL 18 (the default) gets a parameter group whose ssl_groups puts
    the hybrid post-quantum group X25519MLKEM768 first; 16 and 17 keep RDS's default group and a classical TLS key
    exchange. Storage starts at allocated_storage (20 GiB) and RDS grows it, when less than 10 % is free, up to
    max_allocated_storage (100 GiB; at least 10 % above allocated_storage, as RDS requires; 0 turns storage autoscaling
    off). Null: give database_url_secret_arn instead.
  EOT
  type = object({
    instance_class        = optional(string, "db.t4g.small")
    engine_version        = optional(string, "18")
    allocated_storage     = optional(number, 20)
    max_allocated_storage = optional(number, 100)
    multi_az              = optional(bool, true)
    deletion_protection   = optional(bool, true)
    backup_retention_days = optional(number, 7)
    kms_key_arn           = optional(string)
    subnet_ids            = optional(list(string))
    # Security groups of the host you run the one-time role setup from (a bastion), admitted on the database port.
    admin_security_group_ids = optional(list(string), [])
  })
  default = null

  validation {
    condition     = var.rds == null ? true : can(regex("^[0-9]+(\\.[0-9]+)?$", var.rds.engine_version))
    error_message = "rds.engine_version must be a PostgreSQL version, a major (18) or a major and minor (18.1)."
  }
  validation {
    # A full disk stops the database: the finished items RPA Control keeps and the audit events it has not delivered yet
    # both grow with use. RDS refuses a ceiling less than 10 % above the allocated storage.
    condition = var.rds == null ? true : (
      floor(var.rds.max_allocated_storage) == var.rds.max_allocated_storage &&
      (var.rds.max_allocated_storage == 0 || var.rds.max_allocated_storage * 10 >= var.rds.allocated_storage * 11)
    )
    error_message = "rds.max_allocated_storage must be 0 (no storage autoscaling) or a whole number of GiB at least 10 % above rds.allocated_storage (22 or more for 20)."
  }
  validation {
    condition     = var.rds == null ? true : var.rds.backup_retention_days >= 1 && var.rds.backup_retention_days <= 35
    error_message = "rds.backup_retention_days must be 1 to 35: ${var.internal_rpa_queue_module == null ? "an RPA Control database without backups loses its machines and keys" : "an RPA Queue database without backups loses its work queues and keys"}."
  }
  validation {
    condition     = var.rds == null ? true : alltrue([for s in var.rds.admin_security_group_ids : can(regex("^sg-[0-9a-f]+$", s))])
    error_message = "rds.admin_security_group_ids must be security group IDs (sg-...)."
  }
}

variable "secrets_kms_key_arns" {
  description = "Customer managed KMS keys of the secrets the task reads, if any: the execution role gets kms:Decrypt on them. The aws/secretsmanager key needs no grant. With rds the generated role secrets use rds.kms_key_arn when set."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for k in var.secrets_kms_key_arns : can(regex("^arn:aws[a-z-]*:kms:[a-z0-9-]+:[0-9]{12}:key/.+$", k))])
    error_message = "secrets_kms_key_arns must be KMS key ARNs."
  }
}

variable "admin_key_secret_arn" {
  description = "The secret holding the break-glass admin key (rpa_ak_ and 32 random bytes in base64url) for the admin API. Null: the admin key is off."
  type        = string
  default     = null

  validation {
    condition     = var.admin_key_secret_arn == null || can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.admin_key_secret_arn))
    error_message = "admin_key_secret_arn must be a full Secrets Manager secret ARN, ending in the 6-character suffix."
  }
}

variable "admin_key_expires" {
  description = "When the admin key stops working, an RFC 3339 time (2027-01-31T00:00:00Z). Required with admin_key_secret_arn."
  type        = string
  default     = null

  validation {
    condition     = var.admin_key_secret_arn == null ? var.admin_key_expires == null : can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$", var.admin_key_expires))
    error_message = "admin_key_expires is required with admin_key_secret_arn (an RFC 3339 time), and only with it."
  }
}

variable "metrics_token_secret_arn" {
  description = "The secret holding the token /metrics on the admin listener asks for (Authorization: Bearer), one line of rpa_mt_ and 32 random bytes in base64url, or two such lines while you replace it. Given to the task as a file. Null: /metrics refuses every request."
  type        = string
  default     = null

  validation {
    condition     = var.metrics_token_secret_arn == null || can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.metrics_token_secret_arn))
    error_message = "metrics_token_secret_arn must be a full Secrets Manager secret ARN, ending in the 6-character suffix."
  }
}

variable "audit_url" {
  description = "The collector's https:// address RPA Control delivers its audit events to (RPA_CONTROL_AUDIT_URL; docs/reference/audit-events.md), without a query, user name or #fragment. HTTPS only, and the collector's certificate is always checked. Null (the default): events stay in RPA Control's database."
  type        = string
  default     = null

  validation {
    condition     = var.audit_url == null || can(regex("^https://[A-Za-z0-9.-]+(:[1-9][0-9]{0,4})?(/[^\\s?#]*)?$", var.audit_url))
    error_message = "audit_url must be an https:// address with a host, an optional port and path, and no query, user name or #fragment."
  }
}

variable "audit_hmac_key_secret_arn" {
  description = "The secret holding the HMAC key that signs every audit delivery (X-RPA-Signature), at least 32 characters, for example the output of openssl rand -hex 32; the collector checks with the same key. Required with audit_url."
  type        = string
  default     = null

  validation {
    condition     = var.audit_url == null ? var.audit_hmac_key_secret_arn == null : can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.audit_hmac_key_secret_arn))
    error_message = "audit_hmac_key_secret_arn is required with audit_url (a full Secrets Manager secret ARN, ending in the 6-character suffix), and only with it."
  }
}

variable "audit_authorization_secret_arn" {
  description = "For a collector that wants a token: the secret holding the whole Authorization header value sent with every audit delivery (RPA_CONTROL_AUDIT_AUTHORIZATION_FILE), one line of printable ASCII with the scheme the collector names, such as Bearer <token>. Written to a file in the task like the HMAC key, never in RPA Control's environment. Null (the default): no Authorization header. Only with audit_url."
  type        = string
  default     = null

  validation {
    condition     = var.audit_authorization_secret_arn == null || (var.audit_url != null && can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.audit_authorization_secret_arn)))
    error_message = "audit_authorization_secret_arn is only for an audit_url, and must be a full Secrets Manager secret ARN, ending in the 6-character suffix."
  }
}

variable "audit_ca_pem" {
  description = "The PEM certificate(s) of the CA that issued the collector's certificate, when that is not a public CA; not a secret: written to /tmp/rpa-secrets/audit_ca.pem in the task (RPA_CONTROL_AUDIT_CA_FILE). Null: the public CAs only."
  type        = string
  default     = null

  validation {
    condition     = var.audit_ca_pem == null || (var.audit_url != null && can(regex("-----BEGIN CERTIFICATE-----", var.audit_ca_pem)))
    error_message = "audit_ca_pem must hold PEM certificates, and is only for an audit_url."
  }
}

variable "audit_cidrs" {
  description = "Where the audit collector is: the task may reach these ranges on the port of audit_url (443 when it names none). Required with audit_url."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.audit_cidrs : can(cidrhost(c, 0)) && !startswith(cidrhost(c, 0), "169.254.")])
    error_message = "audit_cidrs must be CIDRs outside the link-local range, for example 192.0.2.10/32."
  }
  validation {
    condition     = (var.audit_url == null) == (length(var.audit_cidrs) == 0)
    error_message = "audit_cidrs is required with audit_url (the task's only egress to the collector is to these ranges), and only with it."
  }
}

variable "admin_security_group_ids" {
  description = "Security groups that may reach the admin listener (8081: admin API, /metrics) on the task's address, for example a bastion or the metrics scraper. Empty (the default): the admin listener stays on the task's loopback and nothing reaches it. It is never on the load balancer."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.admin_security_group_ids : can(regex("^sg-[0-9a-f]+$", s))])
    error_message = "admin_security_group_ids must be security group IDs (sg-...)."
  }
}

variable "allow_newer_schema" {
  description = "true only to run the previous release on a database the next one migrated, a rollback by one release (RPA_CONTROL_ALLOW_NEWER_SCHEMA, for the migration task and RPA Control). Set it back to false after you roll forward."
  type        = bool
  default     = false
}

variable "approve_new_machines" {
  description = "A newly enrolled machine waits for an admin to approve it (RPA_CONTROL_APPROVE_NEW_MACHINES)."
  type        = bool
  default     = false
}

variable "require_policy" {
  description = "Refuse a worker that sends no policy hash (RPA_CONTROL_REQUIRE_POLICY)."
  type        = bool
  default     = false
}

variable "platform_egress_cidrs" {
  description = "CIDRs the task may reach on 443 for the platform: the image registry, Secrets Manager and CloudWatch Logs (your VPC endpoint subnets, or 0.0.0.0/0 behind a NAT gateway)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.platform_egress_cidrs : can(cidrhost(c, 0))])
    error_message = "platform_egress_cidrs must be CIDRs."
  }
}

variable "platform_egress_prefix_list_ids" {
  description = "Prefix lists the task may reach on 443, for example the S3 gateway endpoint's (ECR image layers come from S3)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for p in var.platform_egress_prefix_list_ids : can(regex("^pl-[0-9a-f]+$", p))])
    error_message = "platform_egress_prefix_list_ids must be prefix list IDs (pl-...)."
  }
}

variable "vpc_dns_cidrs" {
  description = "Where the task sends DNS queries (TCP and UDP 53). Null: the VPC's Route 53 Resolver, [\"<VPC CIDR base + 2>/32\"]."
  type        = list(string)
  default     = null

  validation {
    condition     = var.vpc_dns_cidrs == null ? true : length(var.vpc_dns_cidrs) > 0 && alltrue([for c in var.vpc_dns_cidrs : can(cidrhost(c, 0))])
    error_message = "vpc_dns_cidrs must be null (the VPC resolver) or a non-empty list of CIDRs."
  }
}

variable "cpu" {
  description = "Task CPU units (512 = 0.5 vCPU)."
  type        = number
  default     = 512

  validation {
    condition     = contains([256, 512, 1024, 2048, 4096], var.cpu)
    error_message = "cpu must be a Fargate CPU size: 256, 512, 1024, 2048 or 4096."
  }
}

variable "memory" {
  description = "Task memory in MiB; a valid Fargate combination with cpu."
  type        = number
  default     = 1024

  validation {
    condition     = var.memory >= 512 && floor(var.memory) == var.memory
    error_message = "memory must be a whole number of MiB, at least 512."
  }
}

variable "log_retention_days" {
  description = "Retention of the service's CloudWatch log group."
  type        = number
  default     = 90

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.log_retention_days)
    error_message = "log_retention_days must be a CloudWatch Logs retention value (1, 3, 5, 7, 14, 30, 60, 90, ... 3653)."
  }
}

variable "tags" {
  description = "Tags for every resource the module creates."
  type        = map(string)
  default     = {}
}

variable "internal_rpa_queue_module" {
  description = "Internal, not an input of RPA Control: leave it unset. The aws-ecs-queue module sets it to its own path to run RPA Queue with this module's resources, and the module refuses it from anywhere else. For RPA Queue, use aws-ecs-queue."
  type        = string
  default     = null

  validation {
    # Only the aws-ecs-queue module next to this one can name its own path: a value set by hand in a root module is
    # refused, so an install of RPA Control never takes RPA Queue's names or settings by mistake.
    condition     = var.internal_rpa_queue_module == null || try(abspath(var.internal_rpa_queue_module) == abspath("${path.module}/../aws-ecs-queue"), false)
    error_message = "internal_rpa_queue_module is set by the aws-ecs-queue module only: remove it. For RPA Queue, use the aws-ecs-queue module."
  }
  validation {
    # RPA Queue has no machines: n8n, inside the VPC, is its only client, whoever sets the input.
    condition = var.internal_rpa_queue_module == null ? true : (
      var.load_balancer.type == "network" && var.load_balancer.internal && length(var.load_balancer.allowed_cidrs) == 0 &&
      var.load_balancer.subnet_ids == null && !var.approve_new_machines && !var.require_policy
    )
    error_message = "RPA Queue takes an internal network load balancer in the task's subnets that admits no address range, and no machine switch: only n8n_security_group_ids reach it."
  }
}

variable "internal_rpa_queue_control" {
  description = "Internal, not an input of RPA Control: leave it unset. The aws-ecs-queue module sets it when RPA Queue follows the machines of the Windows pools its queues feed (its control_url, control_key_secret_arn, control_ca_pem and control_cidrs), and checks the values."
  type = object({
    url            = string
    key_secret_arn = string
    ca_pem         = optional(string)
    cidrs          = list(string)
  })
  default = null

  validation {
    # RPA Queue follows pools, RPA Control does not: without the aws-ecs-queue module this input is refused.
    condition     = var.internal_rpa_queue_control == null || var.internal_rpa_queue_module != null
    error_message = "internal_rpa_queue_control is set by the aws-ecs-queue module only: remove it. For RPA Queue, use the aws-ecs-queue module and its control_url."
  }
}
