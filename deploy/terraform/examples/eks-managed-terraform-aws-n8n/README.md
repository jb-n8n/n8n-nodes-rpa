# eks-managed-terraform-aws-n8n

An example root module that deploys n8n on Amazon EKS with n8n's own Terraform module, and RPA next to it. It composes two modules:

- **`n8n-io/n8n/aws` 0.6.0**, the registry address of [n8n-io/terraform-aws-n8n](https://github.com/n8n-io/terraform-aws-n8n). Its source is tag `0.6.0`, commit `694a84c368f6718b853dc08d4c054a030dba9014`. It creates the EKS cluster, PostgreSQL, Redis, S3 and n8n in queue mode with n8n's Helm chart, and installs KEDA, metrics-server and the AWS Load Balancer Controller.
- **[`../../modules/k8s-browser`](../../modules/k8s-browser)**, the RPA release in a namespace of its own.

It sets up the whole shape of an RPA install:

- **The browser service**, scaled by KEDA on the sessions in use and the runs waiting.
- **RPA Queue**, the work queues, with two replicas and its admin key.
- **RPA Control**, the control service of the Windows machines, with two replicas, TLS in the pod and an internal network load balancer.
- **Audit delivery** from RPA Queue and RPA Control to your collector.
- **A Prometheus** that scrapes all three, for the autoscaler and the alert rules.

Each service runs in pods of its own. Chromium never runs in an n8n pod. The example wires a worker pool named `rpa` for the projects that run RPA workflows, and only that pool's workers may open browser sessions.

You can install less than the whole shape: see [Less than the whole shape](#less-than-the-whole-shape).

For n8n on Azure, [`aks-managed-terraform-azurerm-n8n`](../aks-managed-terraform-azurerm-n8n) sets up the same shape on AKS.

> **Early alpha.** Worker pools are an early-alpha n8n feature. They need an Enterprise license with the feature **`feat:workerPools`**. n8n's module marks `n8n_worker_pools` as early alpha, subject to change without notice. The chart side (`queueMode.workerGroups`) is not in a numbered chart release yet, so the example pins n8n's official preview build, `1.11.0-preview.workerpools.1`. Read [n8n's worker-pools example](https://github.com/n8n-io/terraform-aws-n8n/tree/0.6.0/examples/worker-pools) before you rely on it.

## Requirements

- **Room in the AWS account** for what the applies create. A quota that is too low shows up late, after the cluster and the database have been waiting for many minutes, so check these first (**Service Quotas**, in the region you use):
  - **Running On-Demand Standard instances (vCPUs).** n8n's module starts 3 nodes of `t3.xlarge` (4 vCPU each) and the example lets the node group grow to `node_max = 13`, which is 52 vCPU.
  - **The instance types** must be offered in your Availability Zones: `t3.xlarge` for the nodes, `db.t3.medium` for PostgreSQL (set by the example) and `cache.t3.medium` for Redis (n8n's module default).
  - **One free VPC and one free Elastic IP** when you create the VPC for this example with a NAT gateway. The NAT gateway holds an Elastic IP, and a Region allows 5 by default. With a VPC you already have, only the subnets and their tags matter.
  - **Load balancer and EKS cluster counts** are rarely a limit, but a shared account may already be near them.
- **Terraform** 1.13 or later, the AWS CLI, `kubectl`, `openssl` and a checkout of this repository on the machine that runs it. The providers get cluster tokens from `aws eks get-token`.
- **A VPC** with public and private subnets in at least two Availability Zones. The subnets need the EKS and load balancer tags that n8n's module documents.
- **Subnets for the Windows machines** (`machine_subnet_ids`), one per Availability Zone. RPA Control's internal load balancer goes in them, and only their ranges reach RPA Control. The AWS Load Balancer Controller takes them from the Service's `aws-load-balancer-subnets` annotation ([subnet discovery](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/deploy/subnet_discovery/)).
- **A PostgreSQL server for RPA Queue and RPA Control**, reachable from the private subnets, for example Amazon RDS for PostgreSQL 16 or later. Each service gets a database and two roles of its own on it. It may be the server n8n uses, but never n8n's database. Its range is `rpa_database_cidrs`.
- **Three certificates** from a certificate authority you run: one for RPA Control's address (`control_host`, for example `rpa.example.com`), which the machines and n8n trust, one for RPA Queue's name in the cluster, `rpa-browser-queue.rpa-browser.svc.cluster.local`, and one for the browser service's name in the cluster, `rpa-browser.rpa-browser.svc.cluster.local`. For a trial, [the compose page](../../../../docs/install/rpa-control.md#2-the-secret-files-and-env) makes a CA and a certificate with `openssl`.
- **An audit collector** that takes HTTPS, for example your SIEM's intake (`audit_url`, and its addresses in `audit_cidrs`).
- **An n8n Enterprise license** with `feat:workerPools`. n8n's default multi-main topology also needs `feat:multipleMainInstances`. n8n's module writes the key into a Kubernetes Secret, so it is in Terraform state. n8n's module also accepts `n8n_license_key_secret_ref` instead, to keep the key out of state, but this example does not pass it. To use it, edit `main.tf`: pass it in the `module "n8n"` block in place of `n8n_license_key`, and give the `n8n_license_key` variable a default or remove it. Then make the Secret in step 5 of the [Apply order](#apply-order).
- **The licence's tenant.** A key that belongs to a tenant other than the default needs `N8N_LICENSE_TENANT_ID` in n8n's settings, or activation fails with "reservation ID not found" and the install rolls back. n8n's module has no input for it, so add `{ name = "N8N_LICENSE_TENANT_ID", value = "<tenant id>" }` to the `n8n_extra_env` variable. The value is a plain setting, not a secret.
- **n8n 2.45 or later** (`n8n_image_tag`, default `2.45.3`, [Compatibility](../../../../docs/reference/compatibility.md)). Pools themselves need 2.39 or later.
- **Queue mode.** n8n's module always runs n8n in queue mode: `EXECUTIONS_MODE=queue` on every pod, and manual executions offloaded to workers.
- **The node package on the main pods and every worker.**
  - **From npm:** install `n8n-nodes-rpa` once under **Settings → Community nodes**. `n8n_reinstall_missing_packages = true` makes each pod that starts later reinstall it, pool workers included. The example already sets `N8N_COMMUNITY_PACKAGES_ENABLED=true`. It is an unverified community package (it depends on `playwright-core`), so n8n must allow installing unverified packages.
  - **Or a custom image** with the package baked in, from [`docker/n8n.Dockerfile`](../../../../docker/n8n.Dockerfile) (build context: the repository root). Push it to your registry, add `n8n_image_repository = "<registry>/<repository>"` to the `module "n8n"` block in `main.tf` and set `n8n_image_tag` to your tag. When that tag is not an n8n version, add `n8n_task_runner_image_tag = "2.45.3"` too, or the task runner sidecar's image is not found. It keeps the npm install out of pod start, and the package loads in pool workers and webhook processors although the chart starts them past the image's entrypoint. The image can install the tarball from the [GitHub Release](https://github.com/jb-n8n/n8n-nodes-rpa/releases) instead of building the source (`--build-arg RPA_PACKAGE=release --build-context rpa-release=<directory holding the tarball>`, [the Kubernetes runbook](../../../../docs/deploy/kubernetes.md#1-before-you-start)).
- **No secrets in `n8n_extra_env`.** Its values are stored in plaintext in the Helm release and in Terraform state. The example refuses names that look like secrets (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `_PASS`, `CREDENTIAL`, `N8N_SMTP_PASS` for example) unless they end in `_FILE`.
- **The rpa-browser image** (`browser_image`), built from `images/browser/` or pulled from GHCR. Its run-server must match the node's `playwright-core` (docs/reference/operator.md, "Version matching"). RPA Queue and RPA Control take the same tag from `ghcr.io/jb-n8n/rpa-queue` and `ghcr.io/jb-n8n/rpa-control`.

## The state file

n8n's module generates n8n's encryption key and its database password, and keeps both in the Terraform state. So keep the state encrypted and closed to everyone who should not have them, for example in an S3 backend with encryption and a bucket policy. The example puts no RPA secret in the state: the browser token is written write-only, and every other RPA Secret is named, never read.

## Apply order

Run the commands from the repository root unless a step says otherwise. On this page the RPA namespace is `rpa-browser` (`browser_namespace`) and the release is `rpa-browser`.

1. Write your settings and initialise:

   ```sh
   cd deploy/terraform/examples/eks-managed-terraform-aws-n8n
   cat > terraform.tfvars <<'EOF'
   aws_region         = "eu-west-1"
   n8n_domain         = "n8n.example.com"
   route53_zone_id    = "Z0123456789ABCDEFGHIJ"
   vpc_id             = "vpc-0123456789abcdef0"
   vpc_cidr_block     = "10.0.0.0/16"
   private_subnet_ids = ["subnet-0aaaaaaaaaaaaaaa1", "subnet-0aaaaaaaaaaaaaaa2"]
   public_subnet_ids  = ["subnet-0bbbbbbbbbbbbbbb1", "subnet-0bbbbbbbbbbbbbbb2"]
   browser_image      = { repository = "ghcr.io/jb-n8n/rpa-browser", tag = "<version>" }
   # The sites the browser may open on 80 and 443. The VPC and the service range are always cut out.
   browser_allowed_egress_cidrs = ["0.0.0.0/0"]

   # RPA Queue and RPA Control
   rpa_database_cidrs = ["10.0.48.0/24"]                   # where their PostgreSQL server is
   admin_key_expires  = "2027-01-31T18:00:00Z"             # when both admin keys stop working
   audit_url          = "https://siem.example.com/rpa-audit"
   audit_cidrs        = ["203.0.113.10/32"]                # where audit_url resolves to

   # RPA Control
   control_host       = "rpa.example.com"
   machine_subnet_ids = ["subnet-0ccccccccccccccc1", "subnet-0ccccccccccccccc2"]
   EOF
   read -rs TF_VAR_n8n_license_key && export TF_VAR_n8n_license_key   # paste the key, then Enter
   terraform init
   ```

2. Make the cluster, its nodes, both namespaces and the browser's two tokens, and nothing else yet:

   ```sh
   terraform apply \
     -target=module.n8n.kubernetes_namespace.n8n \
     -target=kubernetes_secret_v1.gate_token \
     -target=kubernetes_secret_v1.browser_metrics_token
   ```

   The first target brings in the cluster and the node group. The second brings in the RPA namespace and the token Secret `rpa-browser-token`, the third the metrics token Secret `rpa-browser-metrics`, both written write-only. None brings in n8n's release or the RPA release.
3. Configure kubectl, with your region and `cluster_name` (`n8n-cluster` by default):

   ```sh
   aws eks update-kubeconfig --region eu-west-1 --name n8n-cluster
   ```

4. Make the values RPA makes itself, from the repository root:

   ```sh
   cd ../../../..
   deploy/scripts/rpa-secrets.sh --namespace rpa-browser --control --queue
   ```

   It keeps `rpa-browser-token` and `rpa-browser-metrics`, which step 2 made. It makes `rpa-control` and `rpa-queue`, each with an admin key under `admin-key` and an audit signing key under `hmac-key`, and `rpa-control-metrics` and `rpa-queue-metrics`, each with a metrics token under `metrics-token` and nothing else. No value is shown or written to a file. It ends with the list `still needed`, with the page and heading that say how to make each one.
5. Make what the list names, by hand, in the namespace `rpa-browser`:
   - **The two databases and their roles** on your PostgreSQL server, and the Secrets `rpa-control-database` and `rpa-queue-database`, each with the keys `url` and `owner-url`. Follow [RPA Control: 2. The database](../../../../docs/install/rpa-control-kubernetes.md#2-the-database) and [3. The secrets](../../../../docs/install/rpa-control-kubernetes.md#3-the-secrets), then [RPA Queue: 2. The database and the secrets](../../../../docs/install/rpa-queue-kubernetes.md#2-the-database-and-the-secrets). The cluster runs now, so the one-off psql pod those pages show works for a database in private subnets.
   - **The database CA ConfigMaps** `rpa-control-database-ca` and `rpa-queue-database-ca`, from your provider's CA bundle (Amazon RDS needs them), with `&sslrootcert=...` in the URLs as those pages show.
   - **The certificates**: `rpa-control-tls` for `control_host`, and `rpa-queue-tls` for `rpa-browser-queue.rpa-browser.svc.cluster.local`.
   - **The browser's certificate**: the TLS Secret `rpa-browser-tls` for `rpa-browser.rpa-browser.svc.cluster.local`, from the same CA. The script does not list it, as plain `ws://` needs none, but this example turns TLS on:

     ```sh
     kubectl -n rpa-browser create secret tls rpa-browser-tls --cert=rpa-browser.crt --key=rpa-browser.key
     ```
   - **The CA ConfigMap** `rpa-ca`, from the public certificate of the CA that issued those three (all CAs in one file when they differ). Prometheus trusts it when it scrapes the browser pods, RPA Control and RPA Queue over HTTPS. Never put a key in it:

     ```sh
     kubectl -n rpa-browser create configmap rpa-ca --from-file=ca.crt=./ca.pem
     ```
   - **With `n8n_license_key_secret_ref`**: the licence Secret in n8n's namespace (`n8n`), with the key from a pipe so it is on no command line. Its name and key are the ones you gave in `n8n_license_key_secret_ref` (the key defaults to `license-key`):

     ```sh
     printf '%s' "$(cat)" | kubectl -n n8n create secret generic n8n-license --from-file=license-key=/dev/stdin
     ```

     Paste the key, press Enter, then Ctrl-D. n8n's release waits 10 minutes for it, then rolls back.

   Then run the script of step 4 again. It makes nothing more and ends with `still needed: none`.
6. Apply the rest:

   ```sh
   terraform -chdir=deploy/terraform/examples/eks-managed-terraform-aws-n8n apply
   ```

   It installs n8n, Prometheus and the RPA release. Helm waits until every pod is ready and RPA Control's load balancer has an address. When it times out, the pod logs say why: `kubectl -n rpa-browser logs deploy/rpa-browser-queue` and `deploy/rpa-browser-control`.
7. Give RPA Control's address its two routes:
   - **For the machines**, point `control_host` at the load balancer, with a CNAME in a zone the machines resolve. The name is in the EXTERNAL-IP column of `kubectl -n rpa-browser get service rpa-browser-control`.
   - **For n8n inside the cluster**, add the CoreDNS rewrite of `control_host` to `rpa-browser-control.rpa-browser.svc.cluster.local`, as [TLS in the pod](../../../../docs/install/rpa-control-kubernetes.md#tls-in-the-pod) shows under "Keeping the rewrite on EKS".
8. Set up the RPA Browser credential:
   1. Open n8n (`terraform output -raw n8n_url`) and create an API key under **Settings → n8n API** as the owner or an admin. Install `n8n-nodes-rpa` under **Settings → Community nodes** first, unless your n8n image has it baked in (Requirements).
   2. Export the token and the API key without typing either into the command line, then run the setup command (Node.js 22.12 or later), with the version of the RPA node in your n8n in place of `<version>`:

      ```sh
      eval "$(terraform -chdir=deploy/terraform/examples/eks-managed-terraform-aws-n8n output -raw browser_token_command)"   # exports RPA_BROWSER_TOKEN
      read -rs N8N_API_KEY && export N8N_API_KEY   # paste the API key, nothing is echoed
      npx n8n-nodes-rpa@<version> setup \
        --url "$(terraform -chdir=deploy/terraform/examples/eks-managed-terraform-aws-n8n output -raw n8n_url)" \
        --browser-url "$(terraform -chdir=deploy/terraform/examples/eks-managed-terraform-aws-n8n output -raw browser_endpoint)" \
        --browser-fingerprint "$(openssl x509 -in rpa-browser.crt -noout -fingerprint -sha256 | cut -d= -f2)"
      unset N8N_API_KEY RPA_BROWSER_TOKEN
      ```

      The endpoint is `wss://`. The fingerprint pins the browser's certificate in the credential, so n8n needs no CA file. Leave `--browser-fingerprint` out when n8n trusts your CA through `NODE_EXTRA_CA_CERTS`. After a renewal, run the command again. `terraform output -raw configure_command` prints the `npx` command with the URL and the endpoint filled in and without the fingerprint, which Terraform does not know: add `--browser-fingerprint` as above. It expects both variables exported as above and never carries them. The command creates the **RPA Browser** credential (Browser Server mode, the certificate's fingerprint, Private Network Endpoint off for a `wss://` endpoint) and the import form, the API key way ([how](../../../../docs/reference/operator.md#no-shell-on-n8ns-machine-with-an-api-key)). Add `--project-id <id>` to work in the project that will run RPA workflows instead of your personal project. The project id is in the project's URL in n8n (`/projects/<id>/...`).
   3. Assign each project that runs RPA workflows to the `rpa` pool: **Project → Settings → Worker Pools**. n8n lists a pool there only while one of its workers runs, which is why `rpa_pool_min_replicas` defaults to 1.
9. Make the first queue and its key:

   ```sh
   kubectl -n rpa-browser exec deploy/rpa-browser-queue -- /opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit 40
   ```

   The limit for the browser is its largest size, as [RPA Queue: 5. Make a queue key](../../../../docs/install/rpa-queue-kubernetes.md#5-make-a-queue-key) says: 40 is `browser_max_replicas` (10) times 4 sessions per pod. When you change `browser_max_replicas`, change the limit with `control feeds set browser --limit <n>`. Save the key as an **RPA Queue** credential in n8n, with the URL `https://rpa-browser-queue.rpa-browser.svc.cluster.local` and the certificate of the CA that issued `rpa-queue-tls` ([6. Connect n8n](../../../../docs/install/rpa-queue-kubernetes.md#6-connect-n8n)). The admin key is on until `admin_key_expires`, so `control queue create` and `control key create` make every queue and key after this one, on the same page.
10. Connect the Windows machines. Make an enrollment token and a client key for n8n with the admin commands ([RPA Control: 6. Admin commands](../../../../docs/install/rpa-control-kubernetes.md#6-admin-commands)), for example `kubectl -n rpa-browser exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control token --pool erp`. Then follow [the RPA Control credential](../../../../docs/install/rpa-control.md#7-the-rpa-control-credential-in-n8n) and [the Windows machine](../../../../docs/install/rpa-control.md#8-install-the-windows-machine). A machine that enrolls waits as `pending` until you approve it with `control approve <name>`.
11. Check that each service is up:
    - **The browser service.** In the project, import [`example-connection-check.json`](../../../../packages/n8n-nodes-rpa/templates/example-connection-check.json) into a new workflow (**⋯ → Import → From File**). Pick the credential, replace the URL in **Site to check** with your login page, and run it. The screenshot proves the network path, the egress rules and TLS. `kubectl -n rpa-browser get scaledobject rpa-browser` shows `READY` as `True`.
    - **RPA Queue.** `kubectl -n rpa-browser exec deploy/rpa-browser-queue -- /opt/rpa-queue/entrypoint.sh control feeds list` shows `browser` with the limit 40.
    - **RPA Control.** `kubectl -n rpa-browser exec deploy/rpa-browser-control -- node /opt/rpa-control/healthcheck.mjs` exits 0, and the RPA Control credential's test in n8n passes. `kubectl -n rpa-browser exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control machines` lists the machines, which proves their path through the load balancer.
    - **Scraping.** Run `kubectl -n monitoring port-forward svc/kube-prometheus-stack-prometheus 9090`, then open `http://localhost:9090/targets`. The browser pods and both pods each of RPA Queue and RPA Control are up.

## Less than the whole shape

Delete blocks rather than switch them off. Each block in `main.tf` says what it is for.

**Without Windows machines** (browser bots, with work queues):

- In `main.tf`, delete the `control` argument of `module "browser"`, and the block `RPA Control: the ranges of the machines' subnets`.
- In `variables.tf`, delete the section `RPA Control`.
- In the apply order, run the script with `--queue` only, skip the RPA Control items of step 5, skip steps 7 and 10, and skip the RPA Control check of step 11.

**The browser service alone** (no work queues either):

- Delete what the list above names.
- In `main.tf`, also delete the `queue` argument and the block `RPA Queue and RPA Control: where their database and the audit collector are`.
- In `variables.tf`, also delete the section `RPA Queue and RPA Control`.
- The apply order is then steps 1 to 3, the browser's certificate `rpa-browser-tls` and the ConfigMap `rpa-ca` by hand, then one full `terraform apply`, step 8 and the browser check of step 11. The example makes both token Secrets itself.

**Without the Prometheus** (scaling on CPU through the metrics-server of n8n's module): delete the resource `helm_release.prometheus` and its locals, and in `module "browser"` delete `prometheus_server`, `metrics_from`, `pod_monitor_enabled`, `pod_monitor_labels`, `pod_monitor_ca_config_map`, `metrics_token_secret_name`, every `admin_from` and every `service_monitor`. Also delete `browser_metrics_token`, both the ephemeral resource and the Secret, take `helm_release.prometheus` out of the `depends_on` of `module "browser"`, and drop the third `-target` of step 2. The chart then scales the browser on CPU (`hpa-cpu`).

## What the example sets

**n8n's module.** These inputs:

- `n8n_worker_pools = [{ name = "rpa", min_replicas, max_replicas, concurrency, extra_env = [] }]`
- `n8n_reinstall_missing_packages = true`
- The webhook processor's resources: `n8n_webhook_cpu_request = "800m"`, `n8n_webhook_cpu_limit = "1500m"`, `n8n_webhook_memory_request = "1Gi"` and `n8n_webhook_memory_limit = "2Gi"`. Every webhook pod reinstalls the package at boot as well, and n8n's module warns at plan time below these values when `n8n_reinstall_missing_packages` is on (check `webhook_resources_sized_for_reinstall_missing_packages`).
- `n8n_chart_version = "1.11.0-preview.workerpools.1"`. Helm reported this chart's digest as `sha256:44c36f4ec8c5512fe9f59393745312231164b262d0a950c321de06b62ecd8011` on 2026-10-22.
- `n8n_graceful_shutdown_timeout = 900` (`n8n_graceful_shutdown_timeout` variable) and `n8n_termination_grace_period` set to that value plus 60. A stopped n8n pod (a rollout, a scale-in, a node drain) waits that many seconds for its running executions before n8n exits, and Kubernetes waits the grace period before it kills the pod. The pre-stop sleep (10 s, the module's default) and the shutdown time must stay below the grace period, which the plus 60 keeps true. It applies to every n8n pod, the rpa pool's workers too. Keep it above your longest RPA run: the wait for a free browser session (300 s unless set, 600 at most) plus **Max Seconds**. Change it here and apply. Never add `N8N_GRACEFUL_SHUTDOWN_TIMEOUT` to `n8n_extra_env` and never use `kubectl set env`: n8n's chart already sets that name from its ConfigMap, and a second entry makes the Deployment refuse the next apply.
- `db_instance_class = "db.t3.medium"` and `db_postgresdb_pool_size = 9`. Each n8n process holds up to 9 database connections. At the pod maxima (main 6, worker 10, webhook 8, the rpa pool 3 with its default maximum) that is 27 x 9 = 243. A `db.t3.small` allows 184 (max_connections 191 minus 7 reserved), a `db.t3.medium` 443, and n8n's module checks this at plan time (`db_postgresdb_pool_size_fits_known_max_connections`). Raise the database class when you raise the pool size or a pod maximum.
- `n8n_webhook_hpa_max_replicas = 8`, the most webhook pods that `node_max` below has to hold.
- `n8n_extra_env`: `N8N_COMMUNITY_PACKAGES_ENABLED=true`, plus your additions.
- `node_max = 13` (`node_max` variable). The RPA pods run on n8n's node group, and n8n's module's capacity check (`autoscaling_maxima_fit_node_group_capacity`) counts only n8n's pods. n8n's pods at their maxima request about 22.7 vCPU with the pool and the webhook sizing above. 10 browser pods add 20 vCPU (2 each), and RPA Queue's and RPA Control's four pods 1 vCPU. That is against about 3.6 vCPU per t3.xlarge.

Keep the pool's capacity within the browser's: `rpa_pool_max_replicas * rpa_pool_concurrency` should not exceed `browser_max_replicas * 4` sessions. Each open run holds one session. A run that finds no free session waits up to 300 s unless set (**Wait for a Free Browser Session**, 600 at most), then fails `busy` (`details.cause` `no_free_session`).

**Which pods may open sessions.** The NetworkPolicy admits these pod labels in n8n's namespace:

| Label | Value | Source in n8n's chart (`1.11.0-preview.workerpools.1`) |
|---|---|---|
| `app.kubernetes.io/name` | `n8n` | `templates/_helpers.tpl`, `n8n.podLabels`: the chart name (no `nameOverride` from n8n's module) |
| `app.kubernetes.io/instance` | `n8n` | the same helper: the release name, fixed to `n8n` in n8n's module (`n8n.tf`, `helm_release.n8n`) |
| `app.kubernetes.io/component` | `worker-group` | `templates/_worker.tpl`: `worker-group` for a `queueMode.workerGroups` entry, `worker` for the chart's default workers |
| `n8n.io/worker-pool` | `rpa` | `templates/_worker.tpl`: the group's `poolName` |

RPA Queue and RPA Control admit the same pool workers, and n8n's main pod as well (`app.kubernetes.io/component = main`). The main pod runs the RPA Queue Trigger and the credentials' **Test** button.

The browser does not admit the main pod, so the RPA Browser credential's **Test** button times out. Use the connection-check workflow instead. To admit every n8n pod, set `n8n_pod_selector = { "app.kubernetes.io/instance" = "n8n" }`. Two cases need that: you want the Test button, or manual runs of an RPA project land outside the pool. Whether n8n routes the manual executions of a pool-assigned project to the pool is not verified here.

**The NetworkPolicies are enforced.** EKS accepts a NetworkPolicy and ignores it unless the VPC CNI's network policy agent is on, and n8n's module leaves the CNI as EKS installed it. So the example adopts `vpc-cni` as a managed add-on with `enableNetworkPolicy = "true"`. Set `manage_vpc_cni_network_policy = false` if you already manage that add-on, and turn the agent on yourself. n8n's chart has its own NetworkPolicy, off by default. If you turn it on, it limits n8n's egress to DNS, PostgreSQL, Redis and 443, so the workers can no longer reach the browser on 3000.

**The browser's egress** is `browser_allowed_egress_cidrs` on 80 and 443, plus DNS to kube-dns. Three ranges are cut out: the VPC CIDR (nodes, pods, the database and Redis), and `10.100.0.0/16` and `172.20.0.0/16`, the service ranges EKS picks when none is set. The metadata addresses are always cut out.

**The gate token never enters Terraform state.** An ephemeral `random_password` generates it at plan and apply time. `kubernetes_secret_v1.data_wo` writes it, a write-only argument (Kubernetes provider 3.2.1 or later). To rotate it, raise `data_wo_revision` and apply, restart the browser pods, then put the new token in the RPA Browser credential (the setup command keeps an existing credential's token unless you answer y at a terminal). `browser_token_command` reads the token from the cluster into your shell, never into Terraform.

**RPA Queue** runs two replicas, of which one leads. Its admin key and audit signing key come from the Secret `rpa-queue`, its metrics token from `rpa-queue-metrics`, its database URLs from `rpa-queue-database` and its certificate from `rpa-queue-tls`. Only n8n's pods reach it, inside the cluster. [RPA Queue on Kubernetes](../../../../docs/install/rpa-queue-kubernetes.md) explains every value.

**RPA Control** runs two replicas, of which one leads. It serves TLS itself (`tls_mode = "pod"`) behind an internal network load balancer of the AWS Load Balancer Controller, with `ip` targets and the client's address kept. The load balancer sits in the machines' subnets, so the machines and its health checks come from the same ranges, and only those ranges reach the service listener. The load balancer checks TCP on the service port. Kubernetes takes a pod that is not ready, or that stops, out of the Service, and the controller takes it out of the target group. A machine that enrolls waits until an admin approves it (`approve_new_machines = true`). Its admin key and audit signing key come from the Secret `rpa-control`, its metrics token from `rpa-control-metrics`. [RPA Control on Kubernetes](../../../../docs/install/rpa-control-kubernetes.md) explains every value.

**Audit delivery.** RPA Queue and RPA Control deliver every audit event to `audit_url`, each signed with the `hmac-key` of its own Secret. Give your collector both keys: `(umask 077 && kubectl -n rpa-browser get secret rpa-control -o jsonpath='{.data.hmac-key}' | base64 -d > hmac-key)`, and the same for `rpa-queue`, in a folder only you can read. Both may connect only to `audit_cidrs` for it.

**The admin keys** work until `admin_key_expires`. After that time both services refuse them. Set a later time and apply again when you need them.

**Scraping.** kube-prometheus-stack 94.5.0 runs the Prometheus Operator and one Prometheus in the namespace `monitoring`, without Grafana, Alertmanager, the exporters or the default rules. It scrapes the browser pods through the chart's PodMonitor, and RPA Queue and RPA Control through their ServiceMonitors, each with the metrics token from its own Secret (`rpa-browser-metrics`, `rpa-queue-metrics`, `rpa-control-metrics`). The two ServiceMonitors scrape over HTTPS, check each certificate against its first public host and trust the CA in the ConfigMap `rpa-ca`. The browser's PodMonitor scrapes over HTTPS too, and checks the gate's certificate for `rpa-browser.rpa-browser.svc.cluster.local` against the same ConfigMap. No monitor names a TLS Secret, so the Prometheus Operator never reads a private key. Each of these Secrets holds nothing else, because the Prometheus Operator reads it. The example makes the browser's metrics token like the gate token: generated, written write-only, never in the plan or the state. Each monitor carries `release: kube-prometheus-stack`, the label this Prometheus selects. Each admin NetworkPolicy admits the Prometheus pods and nothing else. The values are in [Monitoring](../../../../docs/reference/monitoring.md). To be told when an alert fires, load the alert rules as a PrometheusRule ([The alert rules](../../../../docs/reference/monitoring.md#the-alert-rules)) and add an Alertmanager of yours.

**Scaling.** KEDA, which n8n's module installs, scales the browser on the sessions in use plus the runs waiting, from that Prometheus, between `browser_min_replicas` and `browser_max_replicas`. RPA Queue's limit for the browser belongs with `browser_max_replicas`, as step 9 of the [Apply order](#apply-order) says.

## Outputs

| Name | Description |
|---|---|
| `n8n_url` | n8n's URL. |
| `kubectl_config_command` | Configures kubectl for the cluster. |
| `browser_endpoint` | `wss://rpa-browser.rpa-browser.svc.cluster.local:3000/` |
| `browser_token_command` | Reads the gate token into `RPA_BROWSER_TOKEN`. |
| `n8n_settings` | Queue mode, the RPA Browser credential settings, the node package and notes. |
| `configure_command` | The setup command (`--url`, `--browser-url`, without `--browser-fingerprint`), with `<version>` to replace by the version of the RPA node in your n8n. It reads `N8N_API_KEY` and `RPA_BROWSER_TOKEN` from the environment and never carries them. |

## Checks

`make -C deploy check` runs `terraform init -backend=false`, `validate` and `terraform test` here, which fetches n8n's module at 0.6.0, plus `tflint`. `tests/plan.tftest.hcl` plans the whole example against mocked AWS, Kubernetes and Helm providers. A failed check block fails the run, so it proves n8n's module's plan-time checks pass, including the webhook sizing and the node capacity. The module's `tests/chart.sh` renders this example's `module "browser"` values (`tests/values/eks-managed.tfvars` there) through the real chart, and checks both ServiceMonitors, the ScaledObject and the two Deployments of two replicas. CI runs it on Terraform 1.16.7. This example declares Terraform 1.13 or later, the floor of n8n's module 0.6.0, so the 1.11.4 job skips it. The first real `terraform apply` is a manual step for the owner.
