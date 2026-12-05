# Terraform 1.11 or later, as aws-ecs-control, whose resources this module runs: its RDS role passwords use an
# ephemeral random_password and the write-only secret_string_wo. This module declares no resource of its own. The
# provider requirements are aws-ecs-control's, repeated here so that a root module, and this module's tests with their
# mocked AWS provider, find the providers by name.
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
