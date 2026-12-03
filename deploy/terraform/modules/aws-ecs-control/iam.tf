# One role, the execution role ECS starts the task with: read exactly the secrets the task's containers name, decrypt
# them with the given KMS keys, write the log stream, and pull from ECR when the image is there. No task role: RPA
# Control calls no AWS API. The RDS master user's secret is never in this policy.

locals {
  arn_parts  = split(":", var.cluster_arn)
  partition  = local.arn_parts[1]
  region     = local.arn_parts[3]
  account_id = local.arn_parts[4]

  ecr_match = try(regex("^([0-9]{12})\\.dkr\\.ecr(?:-fips)?\\.([a-z0-9-]+)\\.amazonaws\\.com(?:\\.cn)?/([^:@]+)", var.image), null)
  ecr_repository_arn = (
    local.ecr_match == null ? null :
    "arn:${local.partition}:ecr:${local.ecr_match[1]}:${local.ecr_match[0]}:repository/${local.ecr_match[2]}"
  )
  kms_key_arns = distinct(compact(concat(var.secrets_kms_key_arns, [try(var.rds.kms_key_arn, null)])))

  execution_statements = concat(
    [
      {
        Sid      = "ReadTaskSecrets"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = local.secret_arns
      },
      {
        Sid      = "WriteLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:${local.partition}:logs:${local.region}:${local.account_id}:log-group:${aws_cloudwatch_log_group.this.name}:*"
      },
    ],
    [for s in [{
      Sid      = "DecryptTaskSecrets"
      Effect   = "Allow"
      Action   = "kms:Decrypt"
      Resource = local.kms_key_arns
    }] : s if length(local.kms_key_arns) > 0],
    [for s in [
      {
        Sid      = "EcrLogin"
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Sid      = "EcrPull"
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
        Resource = local.ecr_repository_arn
      },
    ] : s if local.ecr_repository_arn != null],
  )
}

resource "aws_iam_role" "execution" {
  name        = "${var.name}-execution"
  description = "ECS starts the RPA Control task with this role: its secrets, logs, image pull."
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy" "execution" {
  name = "${var.name}-execution"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = local.execution_statements
  })
}
