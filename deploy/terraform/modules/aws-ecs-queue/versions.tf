# Terraform 1.11 or later, as aws-ecs-control, whose resources this module runs: its RDS role passwords use an
# ephemeral random_password and the write-only secret_string_wo. The provider requirements are aws-ecs-control's
# (aws >= 5.89.0, < 7.0.0; random >= 3.7.1, < 4.0.0): this module declares no resource of its own.
terraform {
  required_version = ">= 1.11"
}
