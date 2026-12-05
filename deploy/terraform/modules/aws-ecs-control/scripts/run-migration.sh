#!/bin/sh
# Runs the migration task once for the aws-ecs-control module's terraform apply (migrate.tf), and exits 0 only when its
# migrate container exited 0: RPA Control's, or RPA Queue's when the aws-ecs-queue module runs these resources (the
# log stream prefix, which is the container's name, says which).
#
# Every value comes from the environment Terraform's local-exec gives it: the cluster, the region, the task definition,
# the subnets, the security group, the log group and the log stream prefix. None is a secret, and Terraform writes
# nothing into this file. It prints the task's ID and its log stream, and on a failure the exit code and ECS's stop
# reason: never the task's environment or a description of the whole task.
#
# Needs the AWS CLI v2 with credentials for the cluster's account. The CLI uses its own credential chain (AWS_PROFILE,
# the environment, an instance or CI role), not the AWS provider's assume_role. Permissions: ecs:RunTask on the
# migration task definition, ecs:DescribeTasks, and iam:PassRole on the migration's execution role.
set -eu

cluster=${RPA_CLUSTER:?}
region=${RPA_REGION:?}
task_definition=${RPA_TASK_DEFINITION:?}
subnets=${RPA_SUBNETS:?}
security_group=${RPA_SECURITY_GROUP:?}
log_group=${RPA_LOG_GROUP:?}
log_stream_prefix=${RPA_LOG_STREAM_PREFIX:?}

case "$log_stream_prefix" in
  rpa-queue) product='RPA Queue' ;;
  *) product='RPA Control' ;;
esac
say() { printf '%s migration: %s\n' "$product" "$1" >&2; }
fail() {
  say "$1"
  exit 1
}

command -v aws >/dev/null 2>&1 ||
  fail "the AWS CLI (aws) is not installed where Terraform runs. Install it, or set migrate_on_apply = false and run the migrate_command output by hand (module README: Upgrades without the AWS CLI)."

# Start the task: its ARN, and ECS's reasons when it placed none. A new execution role can take a few seconds to be
# usable, so a refused call is tried 3 times, 10 s apart.
attempt=1
while :; do
  if started=$(aws ecs run-task --region "$region" --cluster "$cluster" --task-definition "$task_definition" \
    --launch-type FARGATE --count 1 --started-by "$log_stream_prefix-migrate" \
    --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$security_group],assignPublicIp=DISABLED}" \
    --query '[tasks[0].taskArn, join(`"; "`, failures[].reason)]' --output text); then
    break
  fi
  if [ "$attempt" -ge 3 ]; then
    fail "aws ecs run-task failed 3 times (its error is above). Check the AWS CLI's credentials, region and permissions, then apply again."
  fi
  attempt=$((attempt + 1))
  sleep 10
done

task_arn=$(printf '%s\n' "$started" | cut -f1)
case "$task_arn" in
  arn:*) ;;
  *)
    reasons=$(printf '%s\n' "$started" | cut -f2-)
    fail "ECS started no migration task: ${reasons:-no reason given}. Apply again when that is fixed."
    ;;
esac
task_id=${task_arn##*/}
log_stream="$log_stream_prefix/migrate/$task_id"
say "task $task_id started, waiting for it to stop (its log: group $log_group, stream $log_stream)."

# Wait for it to stop: one wait gives up after 10 minutes, so 3 allow 30.
waits=1
until aws ecs wait tasks-stopped --region "$region" --cluster "$cluster" --tasks "$task_arn"; do
  if [ "$waits" -ge 3 ]; then
    fail "task $task_id has not stopped after 30 minutes, or the wait failed (its error is above). It may still run: read its log (group $log_group, stream $log_stream), stop it if it hangs (aws ecs stop-task), then apply again."
  fi
  waits=$((waits + 1))
done

# The migrate container's exit code and ECS's reason for the stop: nothing else of the task.
stopped=$(aws ecs describe-tasks --region "$region" --cluster "$cluster" --tasks "$task_arn" \
  --query "[tasks[0].containers[?name=='migrate'].exitCode | [0], tasks[0].stoppedReason]" --output text) ||
  fail "aws ecs describe-tasks failed (its error is above). Read the log (group $log_group, stream $log_stream) to see whether the migration succeeded, then apply again."
exit_code=$(printf '%s\n' "$stopped" | cut -f1)
reason=$(printf '%s\n' "$stopped" | cut -f2-)

if [ "$exit_code" = "0" ]; then
  say "done: the migrate container exited 0."
  exit 0
fi
if [ "$exit_code" = "None" ] || [ -z "$exit_code" ]; then
  fail "task $task_id stopped without an exit code from the migrate container: $reason. Fix what that names (the image, the network, a secret, the execution role), then apply again."
fi
fail "the migrate container exited with code $exit_code ($reason). Its log says why: group $log_group, stream $log_stream. On the first apply with rds this is expected until the two database roles exist: make them (module README: Database roles on RDS), then apply again. Otherwise fix what the log names, then apply again."
