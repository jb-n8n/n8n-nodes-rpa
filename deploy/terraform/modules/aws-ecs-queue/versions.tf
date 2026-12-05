# Terraform 1.11 or later, as aws-ecs-control, whose resources this module runs: its RDS role passwords use an
# ephemeral random_password and the write-only secret_string_wo. This module declares no resource of its own. The
# provider requirements are aws-ecs-control's, repeated here so that a root module, and this module's tests with their
# mocked AWS provider, find the providers by name. The linter's rule against a requirement the module itself does not
# use is switched off for the two: the module that uses them is the one this module calls.
terraform {
  required_version = ">= 1.11"

  required_providers {
    # tflint-ignore: terraform_unused_required_providers
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.89.0, < 7.0.0"
    }
    # tflint-ignore: terraform_unused_required_providers
    random = {
      source  = "hashicorp/random"
      version = ">= 3.7.1, < 4.0.0"
    }
  }
}
