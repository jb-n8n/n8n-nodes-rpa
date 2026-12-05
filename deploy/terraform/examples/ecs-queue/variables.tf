variable "aws_region" {
  description = "Region of the ECS cluster."
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnets in n8n's VPC for RPA Queue, its load balancer and its database, in two or more Availability Zones."
  type        = list(string)
}

variable "cluster_arn" {
  description = "ARN of the ECS cluster n8n runs in."
  type        = string
}

variable "image" {
  description = "The rpa-queue image, for example ghcr.io/jb-n8n/rpa-queue:<version>."
  type        = string
}

variable "queue_host" {
  description = "The DNS name n8n dials, in a zone n8n's tasks resolve, for example rpa-queue.internal.example.com. Its certificate is in the two TLS secrets."
  type        = string
}

variable "n8n_security_group_ids" {
  description = "Security groups of the n8n workers and of the main instance (the RPA Queue Trigger runs there)."
  type        = list(string)
}

variable "tls_certificate_secret_arn" {
  description = "Secret whose SecretString is the certificate chain (PEM) for queue_host."
  type        = string
}

variable "tls_key_secret_arn" {
  description = "Secret whose SecretString is that certificate's private key (PEM, unencrypted)."
  type        = string
}

variable "admin_key_secret_arn" {
  description = "Secret whose SecretString is RPA Queue's admin key (rpa_ak_ and 32 random bytes in base64url)."
  type        = string
}

variable "admin_key_expires" {
  description = "When the admin key stops working, an RFC 3339 time (2027-01-31T00:00:00Z)."
  type        = string
}

variable "bastion_security_group_ids" {
  description = "Security groups of the bastion you make the database roles from, once, and reach the admin listener from."
  type        = list(string)
}

variable "rds_ca_bundle_path" {
  description = "Path of the region's RDS certificate bundle (https://truststore.pki.rds.amazonaws.com/<region>/<region>-bundle.pem)."
  type        = string
}

variable "platform_egress_cidrs" {
  description = "Where the task reaches the image registry, Secrets Manager and CloudWatch Logs on 443: VPC endpoint subnets, or 0.0.0.0/0 behind a NAT gateway."
  type        = list(string)
}

variable "tags" {
  description = "Tags for every resource."
  type        = map(string)
  default     = {}
}
