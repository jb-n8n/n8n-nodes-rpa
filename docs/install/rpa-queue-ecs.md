# RPA Queue on Amazon ECS

**For:** the platform operator who runs the work queues next to an n8n on Amazon ECS. **What:** RPA Queue with the `aws-ecs-queue` Terraform module, from the secrets to a queue key and the credential in n8n.

RPA Queue holds the work queues that browser bots and desktop bots both use. n8n adds items to a queue, and a
workflow takes them one at a time, for example with the RPA Queue Trigger.

The [`aws-ecs-queue`](../../deploy/terraform/modules/aws-ecs-queue/README.md) module runs RPA Queue as Fargate tasks in
an existing ECS cluster. Only n8n's tasks connect to it, through an internal load balancer on 443. It has no public
address. The [`ecs-queue` example](../../deploy/terraform/examples/ecs-queue) is a root module that uses it. On a
cluster, the Helm chart installs it: [RPA Queue on Kubernetes](rpa-queue-kubernetes.md).

On this page, put your names in place of `rpa-queue` (the module's `name`), `automation` (the cluster) and
`rpa-queue.internal.example.com` (the name n8n dials).

## 1. What you need

- **An n8n on ECS, in a VPC with private subnets.** Note the security groups of n8n's workers and of its main
  instance. The RPA Queue Trigger runs on the main instance.
- **A database for RPA Queue alone.** The module can make an RDS PostgreSQL for it (`rds`). Or you run one, for
  example a database and two roles of its own on the PostgreSQL server n8n uses. It is never n8n's database and never
  RPA Control's. RPA Queue refuses a database that RPA Control owns.
- **A DNS name in a zone n8n's tasks resolve**, for example `rpa-queue.internal.example.com` in a Route 53 private
  hosted zone of the VPC.
- **A certificate for that name**, from a certificate authority you run. n8n checks the certificate against the name.
  Keep the CA's certificate for the credential in n8n (step 6). The image's `init` command can make a private CA and
  the certificate ([First-run files](../../images/control/README.md#first-run-files-init)).
- **A bastion** in the VPC, which you reach with AWS Systems Manager. You make the database roles from it once, and
  the queue keys through it.
- **The image** `ghcr.io/jb-n8n/rpa-queue`, released with `rpa-browser` under the same version and tag.
- **Terraform 1.11 or later, and the AWS CLI v2** where Terraform runs. The apply runs the database migration with it.

## 2. The secrets

Each secret is a Secrets Manager secret that holds the value alone. The module takes their ARNs, never a value. Work in
a folder only you can read, for example `~/rpa-queue-secrets`, with `umask 077`.

1. Put the certificate chain, with the server's certificate first, and its unencrypted key in two secrets:

   ```sh
   aws secretsmanager create-secret --name rpa-queue-tls-chain --secret-string file://chain.pem
   aws secretsmanager create-secret --name rpa-queue-tls-key --secret-string file://key.pem
   ```

2. Make RPA Queue's admin key and put it in a secret. It is RPA Queue's own, never RPA Control's:

   ```sh
   printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" > admin-key
   aws secretsmanager create-secret --name rpa-queue-admin-key --secret-string file://admin-key
   ```

3. Each command prints the secret's ARN. Keep the three ARNs for the module.
4. Remove the files: `rm -f chain.pem key.pem admin-key`.

With a database you run, make its two roles as
[RPA Control's page](rpa-control-kubernetes.md#2-the-database) shows, with `rpa_queue` in place of `rpa_control` in
every name. Then put the runtime role's URL and the owner role's URL in two more secrets, each with
`?sslmode=verify-full&sslrootcert=/tmp/rpa-secrets/database_ca.pem`, and give the server's CA as `database_ca_pem`.

## 3. The inputs

```hcl
module "rpa_queue" {
  source = "../../modules/aws-ecs-queue"

  cluster_arn  = "arn:aws:ecs:eu-west-1:111122223333:cluster/automation"
  subnet_ids   = ["subnet-0123456789abcdef1", "subnet-0123456789abcdef2"]
  image        = "ghcr.io/jb-n8n/rpa-queue:<version>"
  public_hosts = ["rpa-queue.internal.example.com"]

  n8n_security_group_ids     = ["sg-0123456789abcdef3", "sg-0123456789abcdef5"] # n8n's workers and main instance
  tls_certificate_secret_arn = "<ARN of rpa-queue-tls-chain>"
  tls_key_secret_arn         = "<ARN of rpa-queue-tls-key>"
  platform_egress_cidrs      = ["0.0.0.0/0"] # 443 to the registry, Secrets Manager and CloudWatch Logs

  rds             = { admin_security_group_ids = ["sg-0123456789abcdef4"] } # the bastion
  database_ca_pem = file("eu-west-1-bundle.pem")

  admin_key_secret_arn     = "<ARN of rpa-queue-admin-key>"
  admin_key_expires        = "2027-01-31T18:00:00Z"
  admin_security_group_ids = ["sg-0123456789abcdef4"] # the bastion
}
```

- `subnet_ids` are private subnets in n8n's VPC, in two Availability Zones. The task, the load balancer and the
  database go there.
- `n8n_security_group_ids` are the only security groups that reach the load balancer. Nothing else does. If n8n's
  egress is restricted, allow TCP 443 to the `load_balancer_security_group_id` output.
- For a database you run, give `database_url_secret_arn`, `migrate_database_url_secret_arn` and `database_cidrs`
  (where it is) in place of `rds`.
- `desired_count = 2` keeps RPA Queue up while a task is replaced: one task leads and the other takes over.
- `audit_url`, `audit_hmac_key_secret_arn` and `audit_cidrs` deliver RPA Queue's audit events to your SIEM, as for RPA
  Control.
- `metrics_token_secret_arn` names a secret of its own that holds the token `/metrics` asks for (`rpa_mt_` and 32
  random bytes in base64url) and nothing else. Give your scraper's role read access to that secret only. Without it
  `/metrics` refuses every request
  ([Monitoring](../reference/monitoring.md#amazon-ecs)).
- The container runs the image's health command, and ECS replaces a task whose check fails for a minute. The load
  balancer checks with a TCP connection.
- With RPA Control in the same configuration, add `rpa_control = module.rpa_control.for_rpa_queue`. The plan then
  refuses RPA Control's name, database, certificate and admin key
  ([Beside RPA Control](../../deploy/terraform/modules/aws-ecs-queue/README.md#beside-rpa-control)).

The module's README has every input.

## 4. Apply

1. Run `terraform apply`.
2. With `rds`, the first apply stops at the migration, by design: the database roles do not exist yet. Make them from
   the bastion, once
   ([Database roles on RDS](../../deploy/terraform/modules/aws-ecs-queue/README.md#database-roles-on-rds)). Then run
   `terraform apply` again. The migration runs, then the service starts.
3. Point the DNS name at the load balancer: an alias record for `rpa-queue.internal.example.com` to the
   `load_balancer_dns_name` output, in the private hosted zone.
4. Read the `notes` output: it lists what is left.

When a task does not start, read its log group, the `log_group_name` output. RPA Queue stops at start with one line
that names the setting or the file that is wrong.

## 5. Make a queue key

A queue key is a client key that reaches the queues it names. You make it through RPA Queue's admin listener, from
your computer, with the admin key. The key is printed once, in your terminal.

1. Find the address of RPA Queue's task:

   ```sh
   task=$(aws ecs list-tasks --cluster automation --service-name rpa-queue --query 'taskArns[0]' --output text)
   aws ecs describe-tasks --cluster automation --tasks "$task" \
     --query "tasks[0].attachments[0].details[?name=='privateIPv4Address'].value | [0]" --output text
   ```

2. Forward port 8081 through the bastion to that address, and keep this session open:

   ```sh
   aws ssm start-session --target <bastion instance ID> --document-name AWS-StartPortForwardingSessionToRemoteHost \
     --parameters 'host=<task address>,portNumber=8081,localPortNumber=8081'
   ```

3. In another terminal, copy the admin key into a file only you can read:

   ```sh
   umask 077
   aws secretsmanager get-secret-value --secret-id <ARN of rpa-queue-admin-key> --query SecretString --output text > admin-key
   ```

   Keep the certificate of the CA that issued RPA Queue's certificate at hand as well, in PEM (`queue-ca.pem` here).
   The admin listener serves HTTPS with RPA Queue's certificate, which names `rpa-queue.internal.example.com` and
   not the forwarded `127.0.0.1`.

4. Make the queue, then a key for it. `--ca-file` is trusted for these calls alone, and `--tls-name` is the name the
   certificate is checked against, the first of `public_hosts`:

   ```sh
   npx n8n-nodes-rpa control queue create invoices --feeds browser --limit 40 --admin-url https://127.0.0.1:8081 \
     --ca-file queue-ca.pem --tls-name rpa-queue.internal.example.com --admin-key-file admin-key
   npx n8n-nodes-rpa control key create --queues invoices --admin-url https://127.0.0.1:8081 \
     --ca-file queue-ca.pem --tls-name rpa-queue.internal.example.com --admin-key-file admin-key
   ```

   - `--feeds browser` says that browser bots work the queue's items. A queue for desktop bots names its Windows pool
     instead: `--feeds pool:<name>`. What a queue feeds never changes.
   - `--limit 40` is the most runs at once for everything that feeds the browser service. The first queue that feeds
     the browser sets it. Later queues for the browser leave it out, or give the same number.
   - Set it to what the browser service takes at once at its largest: `max_tasks` times `sessions_per_task` of
     [aws-ecs-browser](../../deploy/terraform/modules/aws-ecs-browser/README.md). 40 is the module's defaults, 10
     tasks with 4 sessions each. Runs can then start on tasks the service adds. For a Windows pool, use the number of
     machines in the pool.
   - RPA Queue hands out an item only while fewer runs are in progress. The rest waits in the queue and not on an n8n
     worker.

   The key looks like `rpa_ck_…@rpa-queue.internal.example.com`: the key, then `@` and RPA Queue's address. Name more
   queues with commas, for example `--queues invoices,orders`. Give each team a key of its own.

5. Remove the file (`rm -f admin-key`) and close the session.

To see or change a limit later, forward the port and copy the admin key again (steps 1 to 3), then:

```sh
npx n8n-nodes-rpa control feeds list --admin-url https://127.0.0.1:8081 \
  --ca-file queue-ca.pem --tls-name rpa-queue.internal.example.com --admin-key-file admin-key
npx n8n-nodes-rpa control feeds set browser --limit 60 --admin-url https://127.0.0.1:8081 \
  --ca-file queue-ca.pem --tls-name rpa-queue.internal.example.com --admin-key-file admin-key
```

`feeds list` shows each thing a queue feeds with its limit, its runs in progress and its items ready. A lower limit
stops no run: RPA Queue hands out nothing more until fewer are in progress.

With two tasks, either one works: the task that does not lead passes the command on to the one that leads.

- **Who can make keys:** whoever can read the admin key's secret and open a session to the bastion. Give those rights
  to administrators only.
- **Why not `queue-key`.** The image's `queue-key` command makes a queue and its key without the admin key, inside the
  container. On ECS a command runs inside a task through ECS Exec or a one-off task, and what it prints can be written
  to a log there. A client key belongs in your terminal only, so this page uses the admin listener.
- **When you are done**, remove `admin_security_group_ids` and apply. To turn the admin key off, also remove
  `admin_key_secret_arn` and `admin_key_expires`, apply, and delete the secret.

## 6. Connect n8n

1. In n8n, open **+ → New credential → RPA Queue**.
2. **RPA Queue URL**: `https://rpa-queue.internal.example.com`, the `queue_address` output and the address after the
   `@` of the key.
3. **Client Key**: the whole line `control key create` printed.
4. **CA Certificate**: the certificate of the CA that issued RPA Queue's certificate, in PEM.
5. Save. The work queue operations of the RPA node and the RPA Queue Trigger use this credential.

The setup command makes the same credential and tests it: `setup --queue <address> --queue-ca-file <file>`, with the
key in the environment variable `RPA_QUEUE_KEY` ([The setup command](../reference/operator.md#the-setup-command)).

If n8n has an instance policy with `services.queue` or `services.control`, add RPA Queue's address to `services.queue`
before you connect n8n: with `services.control` alone, every RPA Queue credential is refused, even at an address that
list holds ([RPA Queue addresses](../reference/instance-policy.md#rpa-queue-addresses)). Build the workflows that add and work the items as
[Many items and long work](../guides/long-work.md#work-queues) says.

## 7. Upgrade

1. Set `image` to the new version.
2. Run `terraform apply`. The migration task runs first, with the new image, and the apply stops there if it fails.
   Then the service takes the new image.

With one task the old task stops before the new one starts. n8n's requests in that time fail and are tried again. A
claimed item stays claimed under its lock. With two tasks they are replaced one at a time.

To roll back by one release, apply the previous `image` with `allow_newer_schema = true`. Set it back to `false` when
you roll forward.

RPA Queue reads its certificate and admin key at start. After you put a new value in one of their secrets, start new
tasks: `aws ecs update-service --cluster automation --service rpa-queue --force-new-deployment`.

## 8. Remove

1. Stop the workflows that use the RPA Queue credential.
2. With `rds`, the database has deletion protection. Back it up if you need its items, set
   `rds = { deletion_protection = false }` with the rest of your `rds` values, and apply.
3. Remove the module block and apply. RDS keeps a final snapshot, `rpa-queue-final`.
4. Delete the secrets you made in step 2 and the DNS record.

## Follow a Windows pool's machines

This is off by default. Turn it on when a queue feeds a pool whose machines are not always on, such as one physical
machine that is off at night. RPA Queue then asks RPA Control how many machines of each pool its queues feed are
online and free. It hands out an item of a pool only while one of its machines can take it. While the machines are
off, the items wait in the queue untouched: no attempt and no deferral is spent. Every rule is in
[Following a pool's machines](../../images/control/README.md#following-a-pools-machines).

RPA Queue asks, and RPA Control answers. RPA Control never connects to RPA Queue and holds no key of it.

1. Make a read-only client key on RPA Control for every pool the queues feed. Reach RPA Control's admin listener as
   [section 5](#5-make-a-queue-key) reaches RPA Queue's, with RPA Control's task, RPA Control's admin key, the CA of RPA
   Control's certificate and its first public host (`rpa.example.com` here). With TLS at an application load balancer
   RPA Control's admin listener is plain HTTP: leave out the three flags before `--admin-key-file`. The admin key then
   crosses the VPC in clear ([What crosses a network in clear](../reference/security.md#what-crosses-a-network-in-clear)).
   The key goes from
   the command into a file that only you can read, and from there into a secret:

   ```sh
   umask 077
   npx n8n-nodes-rpa control key create --read-only --pools finance --admin-url https://127.0.0.1:8081 \
     --ca-file control-ca.pem --tls-name rpa.example.com --admin-key-file control-admin-key | tail -n 1 > control-key
   aws secretsmanager create-secret --name rpa-queue-control-key --secret-string file://control-key
   rm -f control-key control-admin-key
   ```

   Name every pool the queues feed, with commas. The key reads the machines and the capacity of those pools, and RPA
   Control refuses it everything else. RPA Queue takes a read-only key only: with any other key it hands out nothing to
   the pool and says why.
2. Add the inputs and run `terraform apply`:

   ```hcl
   control_url            = "https://rpa.example.com"
   control_key_secret_arn = "<ARN of rpa-queue-control-key>"
   control_cidrs          = ["10.0.30.0/24", "10.0.31.0/24"]
   ```

   - `control_url` is RPA Control's one address, the address after the `@` of the key. With `aws-ecs-control` in the
     same configuration it is `module.rpa_control.control_address`. RPA Queue does not start with a key made for
     another address.
   - `control_cidrs` is where RPA Control's load balancer is, for example the ranges of its subnets. RPA Queue's
     tasks may reach those ranges on the port of `control_url`, and nothing else there.
   - If a private CA issued RPA Control's certificate, also give `control_ca_pem`, that CA's certificate in PEM. RPA
     Queue then trusts that CA alone for RPA Control.
3. Let RPA Queue's tasks in on RPA Control's side. With `aws-ecs-control`, add RPA Queue's `security_group_id` output
   to RPA Control's `n8n_security_group_ids`, which admits callers inside the VPC on 443. With a load balancer of your
   own, allow that security group or the ranges of RPA Queue's subnets.

Without `control_url` the plan is exactly as before, and the module refuses the other inputs without it. Then
`npx n8n-nodes-rpa control feeds list` through RPA Queue's admin listener (section 5) shows each pool's machines
online, or why the pool cannot be followed.

To turn it off, remove the inputs and apply. Then delete the secret, and revoke the key on RPA Control:
`control key list` shows its id, and `control key revoke <id>` ends it.
