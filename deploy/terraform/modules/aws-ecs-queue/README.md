# aws-ecs-queue

A Terraform module that runs RPA Queue on Amazon ECS next to an existing n8n. RPA Queue holds the work queues that browser bots and desktop bots both use. It runs the `rpa-queue` image on Fargate in an existing cluster, as one task by default or two with `desired_count = 2` (one leads, the other takes over). Only n8n's tasks reach it, through an internal load balancer on 443. Its database is one you run, or an RDS PostgreSQL instance the module creates. It is never RPA Control's database.

The operator guide, from the secrets to a queue key and the credential in n8n: [RPA Queue on Amazon ECS](../../../../docs/install/rpa-queue-ecs.md).

## One source with aws-ecs-control

The module creates no resource of its own. It calls [`aws-ecs-control`](../aws-ecs-control/README.md) with an internal input, `internal_rpa_queue_module`, that only this module can set. With it, the same resources run RPA Queue:

- RPA Queue's image, its entrypoint `/opt/rpa-queue/entrypoint.sh` and its `RPA_QUEUE_` settings. RPA Queue refuses a setting with RPA Control's prefix.
- RPA Queue's names: every resource is named after `name` (default `rpa-queue`), the log streams are `rpa-queue/...`, and the database, master user and roles are `rpa_queue`, `rpa_queue_admin`, `rpa_queue_owner` and `rpa_queue_app`. Both modules apply side by side in one account and VPC.
- Nothing of the machine side. The load balancer is always internal and network, with TLS in the task, and admits `n8n_security_group_ids` only. The module has no `load_balancer`, `approve_new_machines` or `require_policy` input, so Terraform refuses them as arguments it does not expect, and `aws-ecs-control` refuses them for RPA Queue too.

Everything else is as `aws-ecs-control`'s README describes it: [secrets as files](../aws-ecs-control/README.md#secrets-as-files), the one-off [migration step](../aws-ecs-control/README.md#migration-step) with the owner role, the hardening, two tasks, and [post-quantum key exchange](../aws-ecs-control/README.md#post-quantum-key-exchange). Each input of this module has the name of the `aws-ecs-control` input it sets, and `aws-ecs-control` checks its value.

## What it creates

- **Load balancer:** an internal network load balancer on 443, reached from `n8n_security_group_ids` only, with no public address and no address range. TCP passes through, and RPA Queue serves TLS with the certificate and key in Secrets Manager (`tls_certificate_secret_arn`, `tls_key_secret_arn`). The certificate is for the first of `public_hosts`, the name n8n dials.
- **Security groups:** the load balancer's (443 from n8n), the task's (8080 from the load balancer only, and out to the database, DNS, the platform on 443, with `audit_url` the audit collector and, with `control_url`, RPA Control: `control_cidrs` on the port of `control_url`) and, with `rds`, the database's. The admin listener (8081: admin API and `/metrics`) is never behind the load balancer. It stays on the task's loopback unless `admin_security_group_ids` admits named security groups to it, and then serves HTTPS with the task's certificate.
- **Task:** one Fargate task, or two of which one leads. The container's health check runs the image's health command, which sends the health token `/healthz` asks for, and the load balancer checks TCP, as in `aws-ecs-control`. A read-only root filesystem, no capabilities, no task role, no ECS Exec, an execution role that reads exactly the task's secrets, and the log group `/ecs/<name>`.
- **Migration task:** with `rds`, or with `migrate_database_url_secret_arn`, the one-off task `<name>-migrate` runs `entrypoint.sh migrate` as the owner role before the service takes a new image.
- **With `rds`:** a private, encrypted, Multi-AZ PostgreSQL 18 with deletion protection, backups, storage that grows, and two generated role passwords, as in `aws-ecs-control`.

## Inputs

| Input | What it is |
| --- | --- |
| `cluster_arn`, `subnet_ids`, `vpc_id` | The ECS cluster and the private subnets, in n8n's VPC. `vpc_id` is optional. |
| `image` | `ghcr.io/jb-n8n/rpa-queue:<version>`, the same version as `rpa-browser`. |
| `public_hosts` | The name n8n dials. The first is RPA Queue's address and the credential's URL. |
| `n8n_security_group_ids` | n8n's workers and its main instance, where the RPA Queue Trigger runs. |
| `tls_certificate_secret_arn`, `tls_key_secret_arn` | The certificate chain and its key, each a Secrets Manager secret. |
| `rds`, `database_ca_pem` | A database the module makes, and the region's RDS certificate bundle. |
| `database_url_secret_arn`, `migrate_database_url_secret_arn`, `database_cidrs`, `database_port` | Or a database you run: the runtime and owner URLs, and where it is. |
| `admin_key_secret_arn`, `admin_key_expires`, `admin_security_group_ids` | RPA Queue's admin key, and who reaches the admin listener. |
| `metrics_token_secret_arn` | Optional: the token `/metrics` asks for, given to the task as a file. Without it, `/metrics` refuses every request. A secret of its own that holds the token alone: give your scraper's role read access to that secret only. |
| `audit_url`, `audit_hmac_key_secret_arn`, `audit_authorization_secret_arn`, `audit_ca_pem`, `audit_cidrs` | Audit delivery to your SIEM, as in `aws-ecs-control`. |
| `control_url`, `control_key_secret_arn`, `control_ca_pem`, `control_cidrs` | Optional: follow the machines of the Windows pools the queues feed. See [Follow a Windows pool's machines](#follow-a-windows-pools-machines). |
| `rpa_control` | Optional: RPA Control's `for_rpa_queue` output, to refuse what belongs to it. |
| `name`, `desired_count`, `cpu_architecture`, `cpu`, `memory`, `migrate_on_apply`, `allow_newer_schema`, `secrets_kms_key_arns`, `platform_egress_cidrs`, `platform_egress_prefix_list_ids`, `vpc_dns_cidrs`, `log_retention_days`, `tags` | As in `aws-ecs-control`. |

`variables.tf` describes each one.

## Beside RPA Control

RPA Queue and RPA Control each need a database, a certificate and an admin key of their own. When both run in one configuration, pass RPA Control's `for_rpa_queue` output to `rpa_control`:

```hcl
module "rpa_queue" {
  source = "../../modules/aws-ecs-queue"
  # ...
  rpa_control = module.rpa_control.for_rpa_queue
}
```

The plan then stops with one of these lines when RPA Queue was given something of RPA Control's:

- `name is the name of the RPA Control in rpa_control: every resource of RPA Queue would take the name of one of RPA Control's. Give RPA Queue a name of its own, for example the default rpa-queue.`
- `database_url_secret_arn or migrate_database_url_secret_arn is a database secret of the RPA Control in rpa_control: RPA Queue and RPA Control each need a database of their own, so make a database and its two roles for RPA Queue and point database_url_secret_arn and migrate_database_url_secret_arn at their URLs, or set rds.`
- `tls_certificate_secret_arn or tls_key_secret_arn is a secret of the RPA Control in rpa_control: RPA Queue needs a certificate of its own, so make one that names the first of public_hosts, put its chain and its key in two new secrets and give their ARNs.`
- `admin_key_secret_arn is the admin key secret of the RPA Control in rpa_control: RPA Queue needs an admin key of its own, so make a new key in a secret of its own and give its ARN.`

The module sees only the secrets it is given. A database is also checked when RPA Queue starts, whether `rpa_control` is set or not: the first service to migrate a database records itself as its owner, and RPA Queue refuses a database that belongs to RPA Control (`images/control/README.md`, Two images).

## Follow a Windows pool's machines

This is off by default. With it on, RPA Queue asks RPA Control how many machines of each pool its queues feed are online and free. It hands out an item of a pool only while one of its machines can take it. While the machines are off, the items wait in the queue untouched.

```hcl
module "rpa_queue" {
  source = "../../modules/aws-ecs-queue"
  # ...
  control_url            = "https://rpa.example.com"
  control_key_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rpa-queue-control-key-AbCdEf"
  control_cidrs          = ["10.0.30.0/24", "10.0.31.0/24"]
}
```

- `control_url` is RPA Control's address, `https://host[:port]` with no path. It is the address its client keys are bound to.
- `control_key_secret_arn` is a secret that holds a read-only client key of RPA Control for the pools the queues feed. The task gets it as a file. It is never a plain setting.
- `control_cidrs` is where RPA Control's load balancer is. The task may reach those ranges on the port of `control_url` and nothing else there.
- `control_ca_pem` is only for an RPA Control certificate from a private CA. RPA Queue then trusts that CA alone for RPA Control.

What it adds: one egress rule for each range, and on the task two settings and one secret, the key, which the task gets as a file. With `control_ca_pem`, one more setting, and the CA as a file too. RPA Queue asks, and RPA Control answers. Nothing here lets RPA Control reach RPA Queue, and RPA Control gets no key of RPA Queue.

RPA Control's side must let RPA Queue's tasks in. With `aws-ecs-control` and a network load balancer, add RPA Queue's `security_group_id` output to RPA Control's `n8n_security_group_ids`, or its subnets' ranges to `load_balancer.allowed_cidrs`.

Without `control_url` the plan is exactly as before, and the module refuses the other three inputs without it. The steps in order: [RPA Queue on Amazon ECS](../../../../docs/install/rpa-queue-ecs.md#follow-a-windows-pools-machines).

## Database roles on RDS

RPA Queue uses two roles: the owner runs the migrations, and the runtime role has data rights only. The module makes their passwords. You make the roles once, from a host in `rds.admin_security_group_ids`, with the master user. psql reads each password from Secrets Manager itself, so no password is on a command line, in the environment or on the screen:

```sh
psql "host=<rds.address> port=5432 dbname=rpa_queue user=rpa_queue_admin sslmode=verify-full sslrootcert=<region>-bundle.pem"
```

psql asks for the master password. It is in the secret `rds.master_secret_arn`. Then, in psql:

```sql
\set owner_pw `aws secretsmanager get-secret-value --secret-id <rds.owner_password_secret> --query SecretString --output text`
\set app_pw `aws secretsmanager get-secret-value --secret-id <rds.runtime_password_secret> --query SecretString --output text`
CREATE ROLE rpa_queue_owner LOGIN PASSWORD :'owner_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE rpa_queue_app LOGIN PASSWORD :'app_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT rpa_queue_owner TO rpa_queue_admin;
ALTER DATABASE rpa_queue OWNER TO rpa_queue_owner;
REVOKE ALL ON DATABASE rpa_queue FROM PUBLIC;
GRANT CONNECT ON DATABASE rpa_queue TO rpa_queue_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_queue_owner GRANT USAGE ON SCHEMAS TO rpa_queue_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_queue_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rpa_queue_app;
\unset owner_pw
\unset app_pw
```

Keep the parameter `log_statement` at `none`, RDS's default, while you run them. With `ddl`, `mod` or `all` the server would log the passwords. To rotate a password, follow [aws-ecs-control's README](../aws-ecs-control/README.md#database-roles-on-rds).

**First install with `rds`.** The roles can only be made once the database exists, and the migration needs them. So the first apply stops at the migration, by design, with `the migrate container exited with code 1`. Make the two roles, then apply again. With a database you run, the roles exist before the first apply, which runs straight through.

## Migration step

As in [aws-ecs-control](../aws-ecs-control/README.md#migration-step), with RPA Queue's names. The migration task is `<name>-migrate`, its execution role `<name>-migrate-execution`, and its log stream `rpa-queue/migrate/<task ID>` in `/ecs/<name>`. With `migrate_on_apply = false`, the targeted apply is `terraform apply -target=module.rpa_queue.module.queue.aws_ecs_task_definition.migrate`, with your module's name in place of `rpa_queue`. Then run the `migrate_command` output, and apply.

## A queue key

The client keys n8n uses are made through the admin listener with RPA Queue's admin key, as RPA Control's keys are on ECS. The task has no ECS Exec. The image's `queue-key` command is not used on ECS: what a command run in a task prints can be written to a log, and a client key belongs in your terminal only. The steps are on the operator guide: [Make a queue key](../../../../docs/install/rpa-queue-ecs.md#5-make-a-queue-key).

## Outputs

- `queue_address`: `https://<first public host>`, the URL of the RPA Queue credential in n8n.
- `load_balancer_dns_name`: point the first public host's DNS name at it, in a zone n8n's tasks resolve.
- `cluster_name`, `service_name`, `log_group_name`, `metrics_port`: for monitoring and scaling. `/metrics` (the `rpa_queue_*` series) is on `metrics_port` of the task's address, reached from `admin_security_group_ids` and, with two tasks, from the other task, over HTTPS with the task's certificate, with the token of `metrics_token_secret_arn` as `Authorization: Bearer`.
- `load_balancer_security_group_id`, `security_group_id`, `rds`, `migrate_command` and `notes`, as in `aws-ecs-control`.

## Requirements

- Terraform 1.11 or later. The provider requirements are `aws-ecs-control`'s: AWS provider `>= 5.89.0, < 7.0.0` and random provider `>= 3.7.1, < 4.0.0`.
- With a migration task and `migrate_on_apply` (the default): the AWS CLI v2 and `sh` where Terraform runs.
- An existing ECS cluster with Fargate, n8n in the same VPC, and private subnets with a route to the image registry, Secrets Manager and CloudWatch Logs.
- A DNS name for RPA Queue in a zone n8n's tasks resolve, for example a private hosted zone of the VPC, and a certificate for that name in Secrets Manager. A certificate from a private CA works: n8n trusts it through the credential's CA Certificate field.

## Example

[`deploy/terraform/examples/ecs-queue`](../../examples/ecs-queue): RDS, an internal Network Load Balancer, and the admin key for making queue keys.

## Checks

`terraform test` (plan only, mocked AWS provider): the module plans through `aws-ecs-control`, outputs RPA Queue's address and what monitoring and scaling need, names the database and roles `rpa_queue`, has no input the machines use and passes an internal load balancer that admits no address range, takes no secret as a value, refuses RPA Control's name, database, certificate and admin key, and passes the metrics token secret on, passes pool following on only with `control_url`, refusing an address with a path, a key or a CA without the address, and following without the key or without `control_cidrs`. `aws-ecs-control/tests/rpa_queue.tftest.hcl` checks what its resources render for RPA Queue (the `RPA_QUEUE_` settings, the paths, the names and descriptions, the load balancer for n8n only, its health check and metrics token), that they render for RPA Control exactly as before, that the internal input is refused when set by hand or with what only the machines use, and what pool following adds to the task and its egress, and that there is nothing of it without the input.
