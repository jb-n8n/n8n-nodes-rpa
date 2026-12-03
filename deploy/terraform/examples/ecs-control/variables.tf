variable "aws_region" {
  description = "Region of the ECS cluster."
  type        = string
}

variable "vpc_id" {
  description = "The VPC n8n runs in."
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnets for RPA Control and its database, in two or more Availability Zones."
  type        = list(string)
}

variable "public_subnet_ids" {
  description = "Public subnets for the load balancer when internet_facing is true."
  type        = list(string)
  default     = []
}

variable "cluster_arn" {
  description = "ARN of the ECS cluster n8n runs in."
  type        = string
}

variable "image" {
  description = "The rpa-control image, for example ghcr.io/jb-n8n/rpa-control:0.3.0."
  type        = string
}

variable "control_host" {
  description = "The DNS name the machines dial, for example rpa.example.com. Its certificate is in the two TLS secrets."
  type        = string
}

variable "internet_facing" {
  description = "true: the load balancer is internet-facing (machines outside the VPC without a VPN); false: internal."
  type        = bool
  default     = false
}

variable "machine_cidrs" {
  description = "The address ranges the Windows machines connect from."
  type        = list(string)
}

variable "n8n_security_group_ids" {
  description = "Security groups of the n8n workers."
  type        = list(string)
}

variable "tls_certificate_secret_arn" {
  description = "Secret whose SecretString is the certificate chain (PEM) for control_host."
  type        = string
}

variable "tls_key_secret_arn" {
  description = "Secret whose SecretString is that certificate's private key (PEM, unencrypted)."
  type        = string
}

variable "bastion_security_group_ids" {
  description = "Security groups of the host you make the database roles from, once."
  type        = list(string)
  default     = []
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
