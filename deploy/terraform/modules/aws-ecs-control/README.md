# aws-ecs-control

A Terraform module that runs RPA Control on Amazon ECS next to an existing n8n. RPA Control connects the Windows machines. The work queues are in RPA Queue ([below](#rpa-queue)). It runs the `rpa-control` image on Fargate in an existing cluster, as one task by default (`desired_count = 1`) or two with `desired_count = 2` (one leads, the other takes over), behind a load balancer on 443: the one address the machines and n8n use. Its database is one you run, or an RDS PostgreSQL instance the module creates.

The operator guide, with what goes in front, the admin commands and upgrades: [RPA Control on Kubernetes and Amazon ECS](../../../../docs/install/rpa-control-kubernetes.md#amazon-ecs).

## What it creates

- **Load balancer:** on 443 only, from `load_balancer.allowed_cidrs` (the machines) and `n8n_security_group_ids`.
  - `type = "network"` (default): TCP passes through, RPA Control serves TLS with the certificate and key in Secrets Manager (`tls_certificate_secret_arn`, `tls_key_secret_arn`). Client IP preservation is on, so the per-address limits count each machine.
  - `type = "application"`: HTTPS with the ACM `certificate_arn` (TLS 1.2 or later, with post-quantum key exchange offered: [Post-quantum key exchange](#post-quantum-key-exchange)), plain HTTP to the task. The load balancer appends the address it saw to `X-Forwarded-For` (`xff_header_processing_mode = "append"`); RPA Control reads the header from the right and takes the first address outside the load balancer's subnets (`RPA_CONTROL_TRUSTED_PROXIES`). The trusted ranges must hold only the load balancer: `load_balancer.subnet_ids` is required here, and may not share a subnet with `subnet_ids`. Put nothing else in those subnets.
- **Security groups:** the load balancer's (443 in), the task's (8080 from the load balancer only; out to the database, DNS, the platform on 443 and, with `audit_url`, the audit collector's `audit_cidrs` on the address's port) and, with `rds`, the database's (its port from the task and from `rds.admin_security_group_ids` only). The admin listener (8081) is never behind the load balancer: it stays on the task's loopback unless `admin_security_group_ids` admits named security groups to it. It then serves HTTPS with the task's certificate when TLS is in the task (`type = "network"`), and plain HTTP inside the VPC when TLS ends at an application load balancer.
- **Task:** one Fargate task (`desired_count = 1`, the default: the old task stops before the new one starts), or two of which one leads (`desired_count = 2`: a deployment replaces one task at a time, both tasks pass the health check, the load balancer balances round robin (a network load balancer spreads by connection), and with `admin_security_group_ids` the tasks reach each other's admin listener and no other port of each other). More are refused, as one task serves at a time. A read-only root filesystem, no capabilities, no task role (RPA Control calls no AWS API), no ECS Exec, an execution role that reads exactly the task's secrets, and a CloudWatch log group. Two tasks: [Two replicas](../../../../docs/install/rpa-control-kubernetes.md#8-two-replicas).
- **Health:** `/healthz` answers only a request with the health token that RPA Control writes to `/tmp` at start. The container's health check runs the image's health command, which sends that token, and ECS replaces a task once the check has failed for a minute (six checks 10 s apart, as the chart's liveness probe). `/healthz` also fails while the database is away, and RPA Control recovers by itself when it is back, so a shorter database failover replaces no task. The load balancer only checks that the task answers: TCP for a network load balancer, and for an application load balancer `GET /healthz` expecting `401`. A task opens its listener only once its database answers. Before a task stops, ECS takes it out of the target group, waits the deregistration delay (30 s), then sends SIGTERM, so a deployment or a stop loses no call.
- **Metrics:** `/metrics` on the admin listener answers only a request with the metrics token of `metrics_token_secret_arn` (`Authorization: Bearer`), given to the task as a file like the other secrets. Without it, `/metrics` refuses every request. Make it a secret of its own that holds the token alone, and give your scraper's role read access to that secret only, never to the admin key's.
- **Migration task:** with `rds`, or with `migrate_database_url_secret_arn`, a one-off Fargate task of its own (`<name>-migrate`): the same image runs `entrypoint.sh migrate` as the owner role, on its own `/tmp`, with the service's hardening and log group, and its own execution role reads the owner role's secret and no other. `terraform apply` runs it before the service takes a new image ([Migration step](#migration-step)). The service's task and its execution role never name the owner role's secret: RPA Control runs as the runtime role.
- **With `rds`:** a private, encrypted, Multi-AZ PostgreSQL 18 (a parameter group puts the post-quantum key exchange group first) with deletion protection, 7 days of backups and a final snapshot; its master password managed by RDS in Secrets Manager (never in state, never given to the task); two generated role passwords in Secrets Manager, written write-only. Storage starts at `rds.allocated_storage` (20 GiB) and grows on its own, when less than 10 % is free, up to `rds.max_allocated_storage` (100 GiB), so finished items and audit events not yet delivered do not fill the disk and stop the database. The ceiling must be at least 10 % above the allocated storage (RDS's rule); `0` turns storage autoscaling off. RDS never shrinks storage it added.

## Secrets as files

RPA Control reads every secret from a file and refuses one in its environment. ECS has no secret files, so each container starts with a short shell, the image's own `/bin/sh`:

1. ECS puts the secrets into that shell's environment, under `RPA_ECS_*` names (`secrets.valueFrom`, fetched by the execution role).
2. The shell writes each one to `/tmp/rpa-secrets` with mode 0600, on the task's own ephemeral storage, as the image's user.
3. It removes them from its environment and `exec`s the entrypoint. RPA Control's process never has a secret in its environment, and nothing is printed.

This is why the module runs on Fargate only: on an EC2 host, whoever can run `docker inspect` reads a container's configured environment, secrets included. Secrets are given by ARN only; no variable takes a secret value, and nothing secret enters the plan or state.

## Database roles on RDS

RPA Control uses two roles: the owner runs the migrations, the runtime role has data rights only (`images/control/README.md`, Database roles). The module makes their passwords; you make the roles once, from a host in `rds.admin_security_group_ids`, with the master user. psql reads each password from Secrets Manager itself, so no password is on a command line, in the environment or on the screen:

```sh
psql "host=<rds.address> port=5432 dbname=rpa_control user=rpa_control_admin sslmode=verify-full sslrootcert=<region>-bundle.pem"
```

psql asks for the master password: it is in the secret `rds.master_secret_arn` (the RDS console shows it under the database's configuration). Then, in psql:

```sql
\set owner_pw `aws secretsmanager get-secret-value --secret-id <rds.owner_password_secret> --query SecretString --output text`
\set app_pw `aws secretsmanager get-secret-value --secret-id <rds.runtime_password_secret> --query SecretString --output text`
CREATE ROLE rpa_control_owner LOGIN PASSWORD :'owner_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE rpa_control_app LOGIN PASSWORD :'app_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT rpa_control_owner TO rpa_control_admin;
ALTER DATABASE rpa_control OWNER TO rpa_control_owner;
REVOKE ALL ON DATABASE rpa_control FROM PUBLIC;
GRANT CONNECT ON DATABASE rpa_control TO rpa_control_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT USAGE ON SCHEMAS TO rpa_control_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rpa_control_app;
\unset owner_pw
\unset app_pw
```

These are the statements of `images/control/migrations/0001_init.sql`, with the database RDS made handed to the owner role. Keep the parameter `log_statement` at `none` (RDS's default) while you run them: with `ddl`, `mod` or `all` the server would log the passwords. To rotate a role's password: put a new value into its secret in Secrets Manager (or raise `secret_string_wo_version` in the module's `database.tf` from 1 to 2 and apply, which writes new passwords for both roles: it is a literal, not an input), `ALTER ROLE ... PASSWORD` to match, then force a new deployment.

**First install with `rds`, in this order.** The roles can only be made once the database exists, and the migration needs them, so the first apply stops at the migration by design:

1. `terraform apply`. It makes the database, the role passwords, the load balancer and the migration task, runs the migration, and stops there with `the migrate container exited with code 1`: the owner role does not exist yet, and the task's log has a `cannot migrate` line with the database refusing the login of `rpa_control_owner`. The message names this section and says to apply again. The service is not made yet.
2. Make the two roles, as above.
3. `terraform apply` again. The migration runs, then the service starts.

With a database you run, the roles exist before the first apply, which runs straight through.

## Migration step

RPA Control uses two database roles. The owner runs the migrations; the service runs as the runtime role with data rights only, checks the schema at start and refuses one older than its build (`images/control/README.md`, Database roles). The module keeps the owner role's password out of the service's tasks: only the migration task (`<name>-migrate`) names its secret, and only that task's execution role (`<name>-migrate-execution`) can read it.

**On apply (`migrate_on_apply = true`, the default).** Each new revision of the migration task definition (a new `image`, a changed `allow_newer_schema`, a new owner secret) makes `terraform apply` run the task once with the module's `scripts/run-migration.sh`, wait for it to stop (30 minutes at most) and fail unless the `migrate` container exited 0. The service depends on it, so it takes the new task definition only after the migration succeeded; while the apply fails, the running tasks stay as they are. A failed run is run again by the next apply. The script runs in the service's subnets with the service's security group, gets the cluster, region, task definition, subnets, security group and log group from Terraform (no secret: the test suite checks its input), never traces its commands, and prints the task's ID, and on a failure the container's exit code, ECS's stop reason and the log stream to read (`rpa-control/migrate/<task ID>` in `/ecs/<name>`), nothing else of the task.

Where Terraform runs it needs:

- the AWS CLI v2 and `sh` (Linux, macOS, a CI runner; on Windows, Git Bash or WSL);
- credentials for the cluster's account in the CLI's own chain (`AWS_PROFILE`, the environment, an instance or CI role). The CLI does not use the AWS provider's settings: if your provider block uses `assume_role`, give the CLI the same role, for example with a profile that names it;
- permission for `ecs:RunTask` on the migration task definition, `ecs:DescribeTasks`, and `iam:PassRole` on `<name>-migrate-execution`.

| What fails | What the apply prints | What to do |
| --- | --- | --- |
| No AWS CLI | `the AWS CLI (aws) is not installed where Terraform runs` | Install it, or [run the migration by hand](#upgrades-without-the-aws-cli). |
| The CLI's credentials, region or permissions | The CLI's own error (`AccessDeniedException`, `ClusterNotFoundException`), then `aws ecs run-task failed 3 times` | Fix them, apply again. |
| ECS places no task | `ECS started no migration task:` and ECS's reasons | Apply again when that is fixed. |
| The task stops before the migration ran (the image cannot be pulled, a secret cannot be read) | `stopped without an exit code from the migrate container:` and ECS's stop reason | Fix what it names, apply again. |
| The migration fails (the roles do not exist yet, a lock it waited for, an edited migration, a schema newer than the image) | `the migrate container exited with code 1`, and the log stream, whose line names the cause (`images/control/README.md`, Migrations) | Fix what the log names, apply again. |
| The task runs longer than 30 minutes | `has not stopped after 30 minutes` | Read its log; stop it if it hangs (`aws ecs stop-task`); apply again. |

In every row the service keeps its current task definition, and its running tasks keep serving: each migration file is applied in a transaction of its own and only adds, so the previous release keeps working on a schema the migration changed in part. One limit: a task of the previous release that restarts while the schema is ahead of it refuses to start (`ahead`, `images/control/README.md`, Migrations), so finish the upgrade (or set `allow_newer_schema = true`) rather than leave it there.

**Two tasks.** The migration has run before ECS starts the first new task, so each new task starts on its schema; the old tasks keep working on it (migrations only add). A task that ever met a schema older than its build would stop at start with `the database schema is behind this build (N of M migrations applied)` and exit 1, so none serves on it.

### Upgrades without the AWS CLI

Set `migrate_on_apply = false` where Terraform cannot run the CLI (a remote runner without it, Windows without `sh`). Apply then does not run the migration, and you run it before the service takes the new image, from any shell with the AWS CLI and the permissions above. For each upgrade, and for the first install:

1. `terraform apply -target=module.rpa_control.aws_ecs_task_definition.migrate` (your module's name in place of `rpa_control`): the migration task with the new image and what it needs to run (its role, the network rules, with `rds` the database), not the service. On the first install with `rds`, make the two roles now.
2. Run the module's `migrate_command` output (the example passes it through: `terraform output -raw migrate_command`). It names the task definition's family, not a revision, so it does not change between upgrades. It runs the latest migration task, waits for it, and prints the `migrate` container's exit code. Go on only when it prints `0`; anything else, read the log stream `rpa-control/migrate/<task ID>` in `/ecs/<name>`.
3. `terraform apply`: the service takes the new image.

If you skip step 2, every new task of the service stops at start with the `behind` line above and exit code 1. ECS starts it again, and after repeated failures the deployment circuit breaker rolls the service back to its previous task definition. With two tasks, one old task keeps serving through this (a deployment never takes both down). With one task, the old task stops before the new one starts, so RPA Control is down from that stop until the rollback has started the old image again. Run the migration and apply again.

## Post-quantum key exchange

The two links the module sets up, the machines' and n8n's to RPA Control and RPA Control's to its database, offer hybrid post-quantum key exchange (ML-KEM with a classical group, on TLS 1.3) where the platform can. A hybrid group protects the session keys against a later quantum computer while it is never weaker than the classical group alone. A client that does not offer it gets classical key exchange, as before: nothing is refused for it.

- **The machines and n8n to RPA Control.**
  - `type = "network"` (the default): TLS ends in RPA Control itself, whose TLS (Node.js with OpenSSL 3.5) agrees `X25519MLKEM768` on TLS 1.3 with every client that offers it.
  - `type = "application"`: `load_balancer.ssl_policy` defaults to `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09`, which allows TLS 1.3 and 1.2 and offers the hybrid groups `X25519MLKEM768`, `SecP256r1MLKEM768` and `SecP384r1MLKEM1024` on TLS 1.3. For TLS 1.3 only, set `ELBSecurityPolicy-TLS13-1-3-PQ-2025-09`.
  - Either way, a client gets it only if its own TLS stack offers a hybrid group. On the Windows machines, that is Windows' own TLS: they keep classical key exchange until post-quantum key exchange is available and turned on there, on their side.
- **RPA Control to its database.**
  - With `rds`: PostgreSQL 18 (the default `rds.engine_version`) with a parameter group whose `ssl_groups` is `X25519MLKEM768:X25519:prime256v1`. RDS's own default for 18 has no ML-KEM group. RPA Control's client offers `X25519MLKEM768`.
  - PostgreSQL 16 and 17 cannot select a hybrid group. Set `engine_version = "16"` or `"17"` and the module makes no parameter group: the database works, and that link stays classical.
  - A database you bring yourself (`database_url_secret_arn`) needs PostgreSQL 18 with `ssl_groups` naming `X25519MLKEM768` first for post-quantum key exchange on that link. 16 and 17 work, and that link stays classical.

## RPA Queue

The [`aws-ecs-queue`](../aws-ecs-queue/README.md) module runs RPA Queue, the work queues, with this module's resources. It sets the input `internal_rpa_queue_module`, which is internal and not an input of RPA Control: leave it unset. The same holds for `internal_rpa_queue_control`, which `aws-ecs-queue` sets when RPA Queue follows a Windows pool's machines. The module refuses `internal_rpa_queue_module` when it is not the path of `aws-ecs-queue`, so it cannot be set by hand. With it, the module also refuses what only the machines use: a load balancer that is not internal and network, `load_balancer.allowed_cidrs`, `load_balancer.subnet_ids`, `approve_new_machines` and `require_policy`. Unset, nothing in this module changes.

When RPA Queue runs beside RPA Control, give the output `for_rpa_queue` to that module's `rpa_control` input. It holds this module's name and the ARNs of its database, certificate and admin key secrets, so that `aws-ecs-queue` refuses them: RPA Queue needs its own. The outputs `service_name` and `log_group_name` name the ECS service and its log group.

## Requirements

- Terraform 1.11 or later; AWS provider `>= 5.89.0, < 7.0.0`; random provider `>= 3.7.1, < 4.0.0`.
- With a migration task and `migrate_on_apply` (the default): the AWS CLI v2 and `sh` where Terraform runs, with credentials and permissions of their own ([Migration step](#migration-step)). Without them, set `migrate_on_apply = false` and [run the migration by hand](#upgrades-without-the-aws-cli).
- An existing ECS cluster with Fargate, n8n in the same VPC (the module takes the VPC from `subnet_ids`, so `vpc_id` is optional), private subnets with a route to the image registry, Secrets Manager and CloudWatch Logs (`platform_egress_cidrs`, `platform_egress_prefix_list_ids`).
- A DNS name for the one address, pointed at `load_balancer_dns_name`, and a certificate for it (in Secrets Manager for `network`, in ACM for `application`).
- With `rds`: the region's RDS certificate bundle as `database_ca_pem`. RPA Control connects with `sslmode=verify-full`.
- With a database you run: `database_url_secret_arn` (the runtime role's whole `postgres://` URL), `database_cidrs`, and for TLS `?sslmode=verify-full&sslrootcert=/tmp/rpa-secrets/database_ca.pem` in the URL with `database_ca_pem`.
- For audit delivery to your SIEM ([audit events](../../../../docs/reference/audit-events.md)): `audit_url` (the collector's `https://` address), `audit_hmac_key_secret_arn` (the secret with the HMAC key that signs every delivery, `openssl rand -hex 32`; the collector checks with the same key) and `audit_cidrs` (where the collector is). `audit_ca_pem` when a private CA issued the collector's certificate. `audit_authorization_secret_arn` for a collector that wants a token: the secret with its whole `Authorization` value (`Bearer <token>`, with the scheme it names), written to a file in the task like the HMAC key and sent with every delivery. Without `audit_url` the events stay in RPA Control's database.

## Example

[`deploy/terraform/examples/ecs-control`](../../examples/ecs-control): RDS, TLS in the task behind a Network Load Balancer.

## Checks

`terraform test` (plan only, mocked AWS provider): only 443 reaches the service listener and nothing the admin listener by default, every secret is a file and never in the service's environment, one replica by default and two one at a time (with the admin hop between the tasks only, and round robin), three refused, both load balancer types (the application one with the post-quantum policy by default), the service's task and execution role without the owner role's secret, the one-off migration task with the owner role only and its own execution role, the migration run on apply before the service (its script's input holds no secret) and the opt-out with its command, the container's health check (the health command, one minute before a task is replaced) and the load balancer's (TCP, or `401` from an application load balancer), the metrics token as a file, RDS with generated role passwords and storage autoscaling (up to 100 GiB by default, a ceiling of your own, off, and a ceiling too low refused), on PostgreSQL 18 with the hybrid `ssl_groups` (none on 16 or 17), and the refusals. `tests/rpa_queue.tftest.hcl`: RPA Control renders exactly as before `internal_rpa_queue_module` existed (both containers' whole environment, the entry shell, every name and description), the same resources render RPA Queue for `aws-ecs-queue`, and the internal input is refused when set by hand or with what only the machines use.
