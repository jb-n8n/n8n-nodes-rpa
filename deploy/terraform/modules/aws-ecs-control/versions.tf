# Terraform 1.11 or later: the generated database role passwords (with rds) use an ephemeral random_password and the
# write-only secret_string_wo, as aws-ecs-browser's token does.
#
# AWS provider >= 5.89.0 (secret_string_wo with secret_string_wo_version, and its RequiredWith check; the same floor as
# aws-ecs-browser). < 7.0.0: written and tested against the v5 and v6 schemas. random >= 3.7.1: the ephemeral
# random_password.
terraform {
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.89.0, < 7.0.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.7.1, < 4.0.0"
    }
  }
}
