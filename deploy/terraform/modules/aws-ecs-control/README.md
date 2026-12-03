# aws-ecs-control

A Terraform module that runs RPA Control, the service the Windows machines dial out to, on Amazon ECS next to an existing n8n. It runs the `rpa-control` image on Fargate in an existing cluster, as one task by default (`desired_count = 1`) or two with `desired_count = 2` (one leads, the other takes over), behind a load balancer on 443: the one address the machines and n8n use. Its database is one you run, or an RDS PostgreSQL instance the module creates.

The operator guide, with what goes in front, the admin commands and upgrades: [RPA Control on Kubernetes and Amazon ECS](../../../../docs/install/rpa-control-kubernetes.md#amazon-ecs).

## What it creates

- **Load balancer:** on 443 only, from `load_balancer.allowed_cidrs` (the machines) and `n8n_security_group_ids`.
  - `type = "network"` (default): TCP passes through, RPA Control serves TLS with the certificate and key in Secrets Manager (`tls_certificate_secret_arn`, `tls_key_secret_arn`). Client IP preservation is on, so the per-address limits count each machine.
  - `type = "application"`: HTTPS with the ACM `certificate_arn` (TLS 1.2 or later), plain HTTP to the task. The load balancer appends the address it saw to `X-Forwarded-For` (`xff_header_processing_mode = "append"`); RPA Control reads the header from the right and takes the first address outside the load balancer's subnets (`RPA_CONTROL_TRUSTED_PROXIES`). The trusted ranges must hold only the load balancer: `load_balancer.subnet_ids` is required here, and may not share a subnet with `subnet_ids`. Put nothing else in those subnets.
- **Security groups:** the load balancer's (443 in), the task's (8080 from the load balancer only; out to the database, DNS, the platform on 443 and, with `audit_url`, the audit collector's `audit_cidrs` on the address's port) and, with `rds`, the database's (its port from the task only). The admin listener (8081) is never behind the load balancer: it stays on the task's loopback unless `admin_security_group_ids` admits named security groups to it.
- **Task:** one Fargate task (`desired_count = 1`, the default: the old task stops before the new one starts), or two of which one leads (`desired_count = 2`: a deployment replaces one task at a time, the load balancer checks `/healthz` on both and balances round robin (a network load balancer spreads by connection), and with `admin_security_group_ids` the tasks reach each other's admin listener and no other port of each other); more are refused, as one task serves at a time. A read-only root filesystem, no capabilities, no task role (RPA Control calls no AWS API), no ECS Exec, an execution role that reads exactly the task's secrets, and a CloudWatch log group. Two tasks: [Two replicas](../../../../docs/install/rpa-control-kubernetes.md#8-two-replicas).
- **Migration step:** with `rds`, or with `migrate_database_url_secret_arn`, a `migrate` container runs `entrypoint.sh migrate` with the owner role before RPA Control starts (`dependsOn` `SUCCESS`), on a `/tmp` of its own. RPA Control runs as the runtime role and never sees the owner role.
- **With `rds`:** a private, encrypted, Multi-AZ PostgreSQL 16 with deletion protection, 7 days of backups and a final snapshot; its master password managed by RDS in Secrets Manager (never in state, never given to the task); two generated role passwords in Secrets Manager, written write-only.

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

These are the statements of `images/control/migrations/0001_init.sql`, with the database RDS made handed to the owner role. Keep the parameter `log_statement` at `none` (RDS's default) while you run them: with `ddl`, `mod` or `all` the server would log the passwords. Until the roles exist the `migrate` container fails and ECS starts the task again; after that the migration runs and RPA Control starts. To rotate a role's password: change its `secret_string_wo_version` in the module (or rotate it in Secrets Manager), `ALTER ROLE ... PASSWORD` to match, then force a new deployment.

## Requirements

- Terraform 1.11 or later; AWS provider `>= 5.89.0, < 7.0.0`; random provider `>= 3.7.1, < 4.0.0`.
- An existing ECS cluster with Fargate, n8n in the same VPC (the module takes the VPC from `subnet_ids`, so `vpc_id` is optional), private subnets with a route to the image registry, Secrets Manager and CloudWatch Logs (`platform_egress_cidrs`, `platform_egress_prefix_list_ids`).
- A DNS name for the one address, pointed at `load_balancer_dns_name`, and a certificate for it (in Secrets Manager for `network`, in ACM for `application`).
- With `rds`: the region's RDS certificate bundle as `database_ca_pem`. RPA Control connects with `sslmode=verify-full`.
- With a database you run: `database_url_secret_arn` (the runtime role's whole `postgres://` URL), `database_cidrs`, and for TLS `?sslmode=verify-full&sslrootcert=/tmp/rpa-secrets/database_ca.pem` in the URL with `database_ca_pem`.
- For audit delivery to your SIEM ([audit events](../../../../docs/reference/audit-events.md)): `audit_url` (the collector's `https://` address), `audit_hmac_key_secret_arn` (the secret with the HMAC key that signs every delivery, `openssl rand -hex 32`; the collector checks with the same key) and `audit_cidrs` (where the collector is). `audit_ca_pem` when a private CA issued the collector's certificate. `audit_authorization_secret_arn` for a collector that wants a token: the secret with its whole `Authorization` value (`Bearer <token>`, with the scheme it names), written to a file in the task like the HMAC key and sent with every delivery. Without `audit_url` the events stay in RPA Control's database.

## Example

[`deploy/terraform/examples/ecs-control`](../../examples/ecs-control): RDS, TLS in the task behind a Network Load Balancer.

## Checks

`terraform test` (plan only, mocked AWS provider): only 443 reaches the service listener and nothing the admin listener by default, every secret is a file and never in the service's environment, one replica by default and two one at a time (with the admin hop between the tasks only, and round robin), three refused, both load balancer types, the migration step with the owner role only, RDS with generated role passwords, and the refusals.
