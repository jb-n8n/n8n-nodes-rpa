# ── n8n (passed to n8n's module; its variables.tf documents each one) ─────────

variable "subscription_id" {
  description = "The Azure subscription to deploy into."
  type        = string
}

variable "location" {
  description = "Azure region to deploy into, for example westeurope."
  type        = string
}

variable "resource_group_name" {
  description = "An existing resource group for everything n8n's module creates. n8n's module creates none."
  type        = string
}

variable "friendly_name_prefix" {
  description = "Prefix of every name n8n's module creates, 2 to 12 lower-case letters and digits (it names the storage account). The cluster is <prefix>-aks."
  type        = string
}

variable "n8n_domain" {
  description = "n8n's domain name, for example n8n.example.com. The certificate in app_gateway_tls_cert_secret_id must name it."
  type        = string
}

variable "public_dns_zone_id" {
  description = "Resource ID of the Azure DNS zone of the parent domain: n8n's module writes the A record of n8n_domain there. Null: you point n8n_domain at the Application Gateway yourself."
  type        = string
  default     = null
}

variable "app_gateway_tls_cert_secret_id" {
  description = "Versioned Key Vault secret URI of n8n's certificate, https://<vault>.vault.azure.net/secrets/<name>/<version>. The Application Gateway serves it."
  type        = string
}

variable "app_gateway_keyvault_id" {
  description = "Resource ID of the Key Vault (Azure RBAC) that holds app_gateway_tls_cert_secret_id. n8n's module grants the gateway's identity Key Vault Secrets User on it."
  type        = string
}

variable "vnet_id" {
  description = "Resource ID of the VNet with the subnets below. The machines' subnet is in it too."
  type        = string
}

variable "vnet_address_space" {
  description = "The VNet's address space. Nodes and pods take addresses from it (Azure CNI), so it is cut out of the browser's egress."
  type        = list(string)

  validation {
    condition     = length(var.vnet_address_space) > 0 && alltrue([for c in var.vnet_address_space : can(cidrhost(c, 0))])
    error_message = "vnet_address_space needs at least one CIDR, for example 10.0.0.0/16."
  }
}

variable "aks_subnet_id" {
  description = "Subnet of the AKS nodes and pods (Azure CNI: one address per pod). /22 or larger."
  type        = string
}

variable "appgw_subnet_id" {
  description = "Subnet for n8n's Application Gateway alone, /24 or larger."
  type        = string
}

variable "postgres_subnet_id" {
  description = "Subnet delegated to Microsoft.DBforPostgreSQL/flexibleServers, for n8n's PostgreSQL server."
  type        = string
}

variable "redis_subnet_id" {
  description = "Subnet with private endpoint network policies off, for the private endpoint of n8n's Redis."
  type        = string
}

variable "private_endpoint_subnet_id" {
  description = "Subnet with private endpoint network policies off, for the private endpoint of n8n's Blob storage. May be redis_subnet_id."
  type        = string
}

variable "n8n_license_key" {
  description = "n8n license activation key: Enterprise, with feat:workerPools for the pool (and feat:multipleMainInstances for n8n's default multi-main topology). n8n's module writes it into a Kubernetes Secret, so it is in Terraform state. Null when n8n_license_key_secret_ref names a Secret with the key instead."
  type        = string
  default     = null
  sensitive   = true
}

variable "n8n_license_key_secret_ref" {
  description = "The Secret in n8n's namespace that holds the license key, by name and key, so the key stays out of Terraform state. Make it after the first, targeted apply (README, Apply order). Null when n8n_license_key is set."
  type = object({
    name = string
    key  = string
  })
  default = null

  validation {
    condition     = (var.n8n_license_key == null) != (var.n8n_license_key_secret_ref == null)
    error_message = "Set exactly one of n8n_license_key and n8n_license_key_secret_ref."
  }
}

variable "pg_sku_name" {
  description = "The size of n8n's PostgreSQL flexible server. The default is n8n's module's. When the apply stops with RegionalAllocationFailed for n8n's database, set another General Purpose size."
  type        = string
  default     = "GP_Standard_D2s_v3"
}

variable "n8n_image_tag" {
  description = "n8n version to run: 2.45.0 or later (the RPA node's minimum; worker pools need 2.39 or later)."
  type        = string
  default     = "2.45.3"
}

variable "n8n_chart_version" {
  description = "n8n Helm chart version. Pools need a chart that renders queueMode.workerGroups; until a numbered release does, that is the official preview build."
  type        = string
  default     = "1.11.0-preview.workerpools.1"
}

variable "rpa_pool_min_replicas" {
  description = "Fewest workers in the rpa pool. Keep at least 1: n8n offers a pool for project assignment only while one of its workers runs."
  type        = number
  default     = 1
}

variable "rpa_pool_max_replicas" {
  description = "Most workers in the rpa pool. Pool workers times concurrency should not exceed the browser sessions (browser_max_replicas times 4)."
  type        = number
  default     = 3
}

variable "rpa_pool_concurrency" {
  description = "RPA executions each pool worker runs at once. Each open run holds one browser session."
  type        = number
  default     = 4
}

variable "aks_node_count_max" {
  description = "Most nodes in each of the two AKS node pools (system and n8nuser, Standard_D4s_v4 by default, about 3.6 vCPU schedulable each). At their maxima, n8n's pods with the rpa pool and this example's webhook sizing request about 22.7 vCPU, 10 browser pods 20 vCPU more (2 each), and the two replicas each of RPA Queue and RPA Control 1 vCPU (250m each), so 13 nodes are needed and each pool may grow to 7. With another aks_node_vm_size, redo this sum with its vCPUs. Lower it together with browser_max_replicas and the pool's maxima."
  type        = number
  default     = 7
}

variable "aks_node_count_min" {
  description = "Fewest nodes in each of the two AKS node pools, and the number each starts with. n8n's module defaults to 2, its floor for the multi-main topology across a node failure."
  type        = number
  default     = 2
}

variable "aks_node_vm_size" {
  description = "VM size of the AKS nodes: the n8nuser pool, and the system pool unless aks_system_node_vm_size is set. The default is n8n's module's. Pick a size of a VM family your subscription has vCPU quota for (README, Requirements)."
  type        = string
  default     = "Standard_D4s_v4"
}

variable "aks_system_node_vm_size" {
  description = "VM size of the AKS system pool only. Null: aks_node_vm_size."
  type        = string
  default     = null
}

variable "aks_system_node_count_min" {
  description = "Fewest nodes in the AKS system pool only, and the number it starts with. Null: aks_node_count_min."
  type        = number
  default     = null
}

variable "aks_system_node_count_max" {
  description = "Most nodes in the AKS system pool only. Null: aks_node_count_max."
  type        = number
  default     = null
}

variable "aks_api_authorized_ip_ranges" {
  description = "IPv4 CIDRs that may reach the cluster's API server. Empty (n8n's module's default): any address. Terraform's and kubectl's machines must be in the list."
  type        = list(string)
  default     = []
}

variable "appgw_allowed_inbound_cidrs" {
  description = "IPv4 CIDRs that may reach n8n's Application Gateway on 80 and 443. Empty (n8n's module's default): the internet. Third-party webhooks from outside the list fail."
  type        = list(string)
  default     = []
}

variable "common_tags" {
  description = "Azure tags for every Azure resource n8n's module creates. The azurerm provider adds none by itself."
  type        = map(string)
  default     = {}
}

variable "n8n_graceful_shutdown_timeout" {
  description = "Seconds a stopped n8n pod waits for its running executions to finish. Keep it above the longest RPA run: its wait for a free browser session (300 by default, 600 at most) plus its Max Seconds. The pod's termination grace period is this plus 60."
  type        = number
  default     = 900

  validation {
    condition     = var.n8n_graceful_shutdown_timeout >= 1 && var.n8n_graceful_shutdown_timeout == floor(var.n8n_graceful_shutdown_timeout)
    error_message = "n8n_graceful_shutdown_timeout must be a whole number of seconds, 1 or more."
  }
}

variable "n8n_extra_env" {
  description = "More environment variables for every n8n pod. No secrets: they are stored in the Helm release and in Terraform state."
  type = list(object({
    name  = string
    value = string
  }))
  default = []

  validation {
    # A *_FILE name holds a path to a mounted Secret, not the secret.
    condition     = alltrue([for e in var.n8n_extra_env : endswith(e.name, "_FILE") || !can(regex("(?i)(KEY|TOKEN|SECRET|PASSWORD|PASSWD|_PASS($|_)|CREDENTIAL)", e.name))])
    error_message = "n8n_extra_env must not carry secrets (a name with KEY, TOKEN, SECRET, PASSWORD, PASSWD, _PASS or CREDENTIAL, such as N8N_SMTP_PASS): they would be stored in plaintext in the Helm release and Terraform state. Use the *_FILE form with a mounted Secret, or n8n credentials."
  }
}

# ── The browser service ──────────────────────────────────────────────────────

variable "browser_image" {
  description = "The rpa-browser image: repository plus tag and/or digest, for example { repository = \"ghcr.io/jb-n8n/rpa-browser\", tag = \"<version>\" }. Its run-server must match the node's playwright-core (docs/reference/operator.md, Version matching)."
  type = object({
    repository = string
    tag        = optional(string, "")
    digest     = optional(string, "")
  })
}

variable "browser_namespace" {
  description = "Namespace this example creates for the browser service."
  type        = string
  default     = "rpa-browser"
}

variable "browser_allowed_egress_cidrs" {
  description = "CIDRs the browser may reach on 80 and 443: your sites, or [\"0.0.0.0/0\"] for the whole internet (the VNet and the service range are always cut out)."
  type        = list(string)
}

variable "browser_min_replicas" {
  description = "Fewest browser pods."
  type        = number
  default     = 1
}

variable "browser_max_replicas" {
  description = "Most browser pods (4 sessions each). RPA Queue's limit for the browser is this times 4, 40 with the default (README, \"Apply order\")."
  type        = number
  default     = 10
}

variable "n8n_pod_selector" {
  description = "matchLabels of the n8n pods that may open browser sessions. Null: the rpa pool's workers only. { \"app.kubernetes.io/instance\" = \"n8n\" } admits every n8n pod, which the credential's Test button needs (it runs on main)."
  type        = map(string)
  default     = null
}

# ── RPA Queue and RPA Control (delete this section, with their blocks in main.tf, for the browser service alone) ──

variable "rpa_database_cidrs" {
  description = "Where the PostgreSQL server of RPA Queue and RPA Control is, as CIDRs: for example the delegated subnet of an Azure Database for PostgreSQL flexible server. Each service has a database and two roles of its own there, never n8n's database. Their pods may connect there on 5432."
  type        = list(string)

  validation {
    condition     = length(var.rpa_database_cidrs) > 0 && alltrue([for c in var.rpa_database_cidrs : can(cidrhost(c, 0))])
    error_message = "rpa_database_cidrs needs at least one CIDR, for example 10.0.48.0/24."
  }
}

variable "admin_key_expires" {
  description = "When the admin keys of RPA Queue and RPA Control stop working, an RFC 3339 time such as 2027-01-31T18:00:00Z. The admin key lets the control commands make queues, client keys and enrollment tokens. After this time both services refuse it: set a later time and apply again when you need it."
  type        = string
}

variable "audit_url" {
  description = "The https:// address of your audit collector, for example your SIEM's HTTPS intake, without a query, a user name or a #fragment. RPA Queue and RPA Control deliver every audit event there, each signed with the hmac-key of its own Secret."
  type        = string
}

variable "audit_cidrs" {
  description = "Where the audit collector is, as CIDRs: the addresses audit_url resolves to. RPA Queue and RPA Control may connect there on the address's port (443 when it names none)."
  type        = list(string)

  validation {
    condition     = length(var.audit_cidrs) > 0 && alltrue([for c in var.audit_cidrs : can(cidrhost(c, 0))])
    error_message = "audit_cidrs needs at least one CIDR, for example 203.0.113.10/32."
  }
}

# ── RPA Control (delete this section, with its blocks in main.tf, for an install without Windows machines) ──────

variable "control_host" {
  description = "RPA Control's one address, a host name such as rpa.example.com. The Windows machines dial https://<control_host>, and the RPA Control credential in n8n uses the same address. The certificate in the Secret rpa-control-tls must name it."
  type        = string
}

variable "machine_subnet_id" {
  description = "Resource ID of the Windows machines' subnet, a subnet of vnet_id. RPA Control's internal load balancer takes its address there, and only its range reaches RPA Control."
  type        = string

  validation {
    condition = (
      can(regex("(?i)^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft\\.Network/virtualNetworks/[^/]+/subnets/[^/]+$", var.machine_subnet_id)) &&
      startswith(lower(var.machine_subnet_id), lower("${var.vnet_id}/subnets/"))
    )
    error_message = "machine_subnet_id must be the resource ID of a subnet of vnet_id: the cloud provider puts an internal load balancer only in a subnet of the cluster's VNet."
  }
}

variable "control_private_ip" {
  description = "A fixed private IPv4 address in machine_subnet_id for RPA Control's internal load balancer, so you can point control_host at it before the apply. Null: Azure picks a free address of the subnet (README, Apply order, step 7)."
  type        = string
  default     = null

  validation {
    condition     = var.control_private_ip == null ? true : can(regex("^(\\d{1,3}\\.){3}\\d{1,3}$", var.control_private_ip)) && can(cidrhost("${var.control_private_ip}/32", 0))
    error_message = "control_private_ip must be null or an IPv4 address such as 10.0.64.10."
  }
}
