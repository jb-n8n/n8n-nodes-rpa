# eks-managed-terraform-aws-n8n

An example root module that deploys n8n on Amazon EKS with n8n's own Terraform module, and the RPA browser service next to it. It composes two modules:

- **`n8n-io/n8n/aws` 0.5.0**, the registry address of [n8n-io/terraform-aws-n8n](https://github.com/n8n-io/terraform-aws-n8n). Its source is tag `0.5.0`, commit `3d54ab2c439fbc01a5438fa4845423f2b99305a5`. It creates the EKS cluster, PostgreSQL, Redis, S3 and n8n in queue mode with n8n's Helm chart, and installs KEDA and metrics-server.
- **[`../../modules/k8s-browser`](../../modules/k8s-browser)**, the browser service in a namespace of its own.

The example wires a worker pool named `rpa` for the projects that run RPA workflows. Only that pool's workers may open browser sessions, and Chromium never runs in an n8n pod.

> **Early alpha.** Worker pools are an early-alpha n8n feature. They need an Enterprise license with the feature **`feat:workerPools`**. n8n's module marks `n8n_worker_pools` as early alpha, subject to change without notice. The chart side (`queueMode.workerGroups`) is not in a numbered chart release yet, so the example pins n8n's official preview build, `1.11.0-preview.workerpools.1`. Read [n8n's worker-pools example](https://github.com/n8n-io/terraform-aws-n8n/tree/0.5.0/examples/worker-pools) before you rely on it.

## Requirements

- **Room in the AWS account** for what one apply creates. A quota that is too low shows up late, after the cluster and the database have been waiting for many minutes, so check these first (**Service Quotas**, in the region you use):
  - **Running On-Demand Standard instances (vCPUs).** n8n's module starts 3 nodes of `t3.xlarge` (4 vCPU each) and the example lets the node group grow to `node_max = 12`, which is 48 vCPU.
  - **The instance types** must be offered in your Availability Zones: `t3.xlarge` for the nodes, `db.t3.small` for PostgreSQL and `cache.t3.medium` for Redis (n8n's module defaults).
  - **One free VPC and one free Elastic IP** when you create the VPC for this example with a NAT gateway: the NAT gateway holds an Elastic IP, and a Region allows 5 by default. With a VPC you already have, only the subnets and their tags matter.
  - **Load balancer and EKS cluster counts** are rarely a limit, but a shared account may already be near them.
- **Terraform** 1.11 or later, and the AWS CLI on the machine that runs it. The providers get cluster tokens from `aws eks get-token`.
- **A VPC** with public and private subnets in at least two Availability Zones. The subnets need the EKS and load balancer tags that n8n's module documents. RPA Control's internal load balancer (when you add one, [RPA Control on Kubernetes](../../../../docs/install/rpa-control-kubernetes.md#tls-in-the-pod)) is made by the AWS Load Balancer Controller, which finds its subnets by the tags `kubernetes.io/role/internal-elb` (internal) and `kubernetes.io/role/elb` (internet-facing), or by the Service's `aws-load-balancer-subnets` annotation ([subnet discovery](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/deploy/subnet_discovery/)).
- **An n8n Enterprise license** with `feat:workerPools`. n8n's default multi-main topology also needs `feat:multipleMainInstances`. n8n's module writes the key into a Kubernetes Secret, so it is in Terraform state. n8n's module also accepts `n8n_license_key_secret_ref` instead, to keep the key out of state, but this example does not pass it. To use it, edit `main.tf`: pass it in the `module "n8n"` block in place of `n8n_license_key`, and give the `n8n_license_key` variable a default or remove it. The Secret must then exist before n8n's release installs: see [Order of the first apply](#order-of-the-first-apply).
- **The licence's tenant.** A key that belongs to a tenant other than the default needs `N8N_LICENSE_TENANT_ID` in n8n's settings, or activation fails with "reservation ID not found" and the install rolls back. n8n's module has no input for it, so add `{ name = "N8N_LICENSE_TENANT_ID", value = "<tenant id>" }` to the `n8n_extra_env` variable. The value is a plain setting, not a secret.
- **n8n 2.45 or later** (`n8n_image_tag`, default `2.45.3`; [Compatibility](../../../../docs/reference/compatibility.md)). Pools themselves need 2.39 or later.
- **Queue mode.** n8n's module always runs n8n in queue mode: `EXECUTIONS_MODE=queue` on every pod, and manual executions offloaded to workers.
- **The node package on the main pods and every worker.**
  - **From npm:** install `n8n-nodes-rpa` once under **Settings → Community nodes**; `n8n_reinstall_missing_packages = true` makes each pod that starts later reinstall it, pool workers included. The example already sets `N8N_COMMUNITY_PACKAGES_ENABLED=true`. It is an unverified community package (it depends on `playwright-core`), so n8n must allow installing unverified packages.
  - **Or a custom image** with the package baked in, from [`docker/n8n.Dockerfile`](../../../../docker/n8n.Dockerfile) (build context: the repository root): push it to your registry, add `n8n_image_repository = "<registry>/<repository>"` to the `module "n8n"` block in `main.tf` and set `n8n_image_tag` to your tag; when that tag is not an n8n version, add `n8n_task_runner_image_tag = "2.45.3"` too, or the task runner sidecar's image is not found. It keeps the npm install out of pod start, and the package loads in pool workers and webhook processors although the chart starts them past the image's entrypoint. The image can install the tarball from the [GitHub Release](https://github.com/jb-n8n/n8n-nodes-rpa/releases) instead of building the source (`--build-arg RPA_PACKAGE=release --build-context rpa-release=<directory holding the tarball>`; [the Kubernetes runbook](../../../../docs/deploy/kubernetes.md#1-before-you-start)).
- **No secrets in `n8n_extra_env`.** Its values are stored in plaintext in the Helm release and in Terraform state. The example refuses names that look like secrets (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `_PASS`, `CREDENTIAL`; `N8N_SMTP_PASS` for example) unless they end in `_FILE`.
- **The rpa-browser image** (`browser_image`), built from `images/browser/` or pulled from GHCR. Its run-server must match the node's `playwright-core` (docs/reference/operator.md, "Version matching").

## Use it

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
# The sites the browser may open on 80/443; the VPC and the service range are always cut out.
browser_allowed_egress_cidrs = ["0.0.0.0/0"]
EOF
export TF_VAR_n8n_license_key='...'
terraform init
terraform apply
```

Then do these in order:

1. Configure kubectl with `terraform output -raw kubectl_config_command`.
2. Open n8n (`terraform output -raw n8n_url`) and create an API key under **Settings → n8n API** as the owner or an admin. Install `n8n-nodes-rpa` under **Settings → Community nodes** first, unless your n8n image has it baked in (Requirements).
3. From the repository root, export the token and the API key without typing either into the command line (shell history), then run the setup command (Node.js 22.12 or later), with the version of the RPA node in your n8n in place of `<version>`:

   ```sh
   eval "$(terraform -chdir=deploy/terraform/examples/eks-managed-terraform-aws-n8n output -raw browser_token_command)"   # exports RPA_BROWSER_TOKEN
   read -rs N8N_API_KEY && export N8N_API_KEY   # paste the API key; nothing is echoed
   npx n8n-nodes-rpa@<version> setup \
     --url "$(terraform -chdir=deploy/terraform/examples/eks-managed-terraform-aws-n8n output -raw n8n_url)" \
     --browser-url "$(terraform -chdir=deploy/terraform/examples/eks-managed-terraform-aws-n8n output -raw browser_endpoint)"
   unset N8N_API_KEY RPA_BROWSER_TOKEN
   ```

   `terraform output -raw configure_command` prints the same `npx` command with the URL and the endpoint filled in; it expects both variables exported as above and never carries them. The command creates the **RPA Browser** credential (Browser Server mode, Private Network Endpoint on) and the import form, the API key way ([how](../../../../docs/reference/operator.md#no-shell-on-n8ns-machine-with-an-api-key)). Add `--project-id <id>` to work in the project that will run RPA workflows instead of your personal project; the project id is in the project's URL in n8n (`/projects/<id>/...`).
4. Assign each project that runs RPA workflows to the `rpa` pool: **Project → Settings → Worker Pools**. n8n lists a pool there only while one of its workers runs, which is why `rpa_pool_min_replicas` defaults to 1.
5. In that project, import [`example-connection-check.json`](../../../../packages/n8n-nodes-rpa/templates/example-connection-check.json) into a new workflow (**⋯ → Import → From File**). Pick the credential, replace the URL in **Site to check** with your login page, and run it. The screenshot proves the network path, the egress rules and TLS.

## Order of the first apply

With n8n's `n8n_license_key_secret_ref`, the licence lives in a Secret that you create, not Terraform. n8n's module creates n8n's namespace in the same apply that installs n8n's release, and the release waits for the Secret. Without it the release times out after 10 minutes and rolls back. So the first apply goes in three steps:

1. Create the cluster and the two namespaces only:

   ```sh
   terraform apply \
     -target=module.n8n.kubernetes_namespace.n8n \
     -target=kubernetes_namespace_v1.rpa_browser
   ```

   The first target brings in the cluster and the node group it needs. The second one brings in nothing of n8n's release, because the browser namespace has no `depends_on` on n8n's module.
2. Create the licence Secret in n8n's namespace (`n8n` unless you set `namespace`), with the key from a pipe so it is in no command line. The Secret's name and key are the `name` and `key` you gave in `n8n_license_key_secret_ref` (the key defaults to `license-key`):

   ```sh
   printf '%s' "$(cat)" | kubectl -n n8n create secret generic n8n-license \
     --from-file=license-key=/dev/stdin
   ```

   Paste the key, press Enter, then Ctrl-D. The command substitution drops the line break, and `printf` is a shell builtin, so the key is in no process list.
3. Run the full `terraform apply`.

The RPA Secrets follow the same rule. The release of the browser service reads the gate token Secret, and this example writes it in the same apply, before the release, so it needs no step of its own. A Secret that you keep outside Terraform, for the browser, RPA Queue or RPA Control, must exist in its namespace before the release that reads it. In that case create the namespace in step 1 with one more `-target`, and the Secret in step 2.

## What the example sets

**n8n's module.** These inputs:
- `n8n_worker_pools = [{ name = "rpa", min_replicas, max_replicas, concurrency, extra_env = [] }]`
- `n8n_reinstall_missing_packages = true`
- The webhook processor's resources: `n8n_webhook_cpu_request = "800m"`, `n8n_webhook_cpu_limit = "1500m"`, `n8n_webhook_memory_request = "1Gi"` and `n8n_webhook_memory_limit = "2Gi"`. Every webhook pod reinstalls the package at boot as well, and n8n's module warns at plan time below these values when `n8n_reinstall_missing_packages` is on (check `webhook_resources_sized_for_reinstall_missing_packages`).
- `n8n_chart_version = "1.11.0-preview.workerpools.1"`. Helm reported this chart's digest as `sha256:44c36f4ec8c5512fe9f59393745312231164b262d0a950c321de06b62ecd8011` on 2026-10-22.
- `n8n_extra_env`: `N8N_COMMUNITY_PACKAGES_ENABLED=true`, plus your additions.
- `node_max = 12` (`node_max` variable). The browser pods run on n8n's node group, 2 vCPU each, and n8n's module's capacity check (`autoscaling_maxima_fit_node_group_capacity`) counts only n8n's pods: about 22.7 vCPU at their maxima with the pool and the webhook sizing above, plus 20 vCPU for 10 browser pods, against about 3.6 vCPU per t3.xlarge.

Keep the pool's capacity within the browser's: `rpa_pool_max_replicas * rpa_pool_concurrency` should not exceed `browser_max_replicas * 4` sessions. Each open run holds one session. A run that finds no free session waits up to 60 s, then fails `browser_unavailable`.

**Which pods may open sessions.** The NetworkPolicy admits these pod labels in n8n's namespace:

| Label | Value | Source in n8n's chart (`1.11.0-preview.workerpools.1`) |
|---|---|---|
| `app.kubernetes.io/name` | `n8n` | `templates/_helpers.tpl`, `n8n.podLabels`: the chart name (no `nameOverride` from n8n's module) |
| `app.kubernetes.io/instance` | `n8n` | the same helper: the release name, fixed to `n8n` in n8n's module (`n8n.tf`, `helm_release.n8n`) |
| `app.kubernetes.io/component` | `worker-group` | `templates/_worker.tpl`: `worker-group` for a `queueMode.workerGroups` entry, `worker` for the chart's default workers |
| `n8n.io/worker-pool` | `rpa` | `templates/_worker.tpl`: the group's `poolName` |

The credential's **Test** button runs on n8n's main pod, which this selector does not admit, so that test times out. Use the connection-check workflow instead. To admit every n8n pod, set `n8n_pod_selector = { "app.kubernetes.io/instance" = "n8n" }`. Two cases need that: you want the Test button, or manual runs of an RPA project land outside the pool. Whether n8n routes the manual executions of a pool-assigned project to the pool is not verified here.

**The NetworkPolicy is enforced.** EKS accepts a NetworkPolicy and ignores it unless the VPC CNI's network policy agent is on, and n8n's module leaves the CNI as EKS installed it. So the example adopts `vpc-cni` as a managed add-on with `enableNetworkPolicy = "true"`. Set `manage_vpc_cni_network_policy = false` if you already manage that add-on, and turn the agent on yourself. n8n's chart has its own NetworkPolicy, off by default. If you turn it on, it limits n8n's egress to DNS, PostgreSQL, Redis and 443, so the workers can no longer reach the browser on 3000.

**The browser's egress** is `browser_allowed_egress_cidrs` on 80 and 443, plus DNS to kube-dns. Three ranges are cut out: the VPC CIDR (nodes, pods, the database and Redis), and `10.100.0.0/16` and `172.20.0.0/16`, the service ranges EKS picks when none is set. The metadata addresses are always cut out.

**The gate token never enters Terraform state.** An ephemeral `random_password` generates it at plan and apply time. `kubernetes_secret_v1.data_wo` writes it, a write-only argument (Kubernetes provider 3.2.1 or later). To rotate it, raise `data_wo_revision` and apply, restart the browser pods, then put the new token in the RPA Browser credential (the setup command keeps an existing credential's token unless you answer y at a terminal). `browser_token_command` reads the token from the cluster into your shell, never into Terraform.

**Scaling.** The browser scales on CPU through the metrics-server that n8n's module installs (`hpa-cpu`). To scale on sessions in use plus runs waiting with KEDA, which n8n's module also installs, you need a Prometheus that scrapes port 9464. Then set `autoscaling.prometheus_server` and `metrics_from` on the browser module; see its README.

## Outputs

| Name | Description |
|---|---|
| `n8n_url` | n8n's URL. |
| `kubectl_config_command` | Configures kubectl for the cluster. |
| `browser_endpoint` | `ws://rpa-browser.rpa-browser.svc.cluster.local:3000/` |
| `browser_token_command` | Reads the gate token into `RPA_BROWSER_TOKEN`. |
| `n8n_settings` | Queue mode, the RPA Browser credential settings, the node package and notes. |
| `configure_command` | The setup command (`--url`, `--browser-url`), with `<version>` to replace by the version of the RPA node in your n8n. It reads `N8N_API_KEY` and `RPA_BROWSER_TOKEN` from the environment and never carries them. |

## Checks

`make -C deploy check` runs `terraform init -backend=false`, `validate` and `terraform test` here, which fetches n8n's module at 0.5.0, plus `tflint`. `tests/plan.tftest.hcl` plans the whole example against mocked AWS, Kubernetes and Helm providers. A failed check block fails the run, so it proves n8n's module's plan-time checks pass, including the webhook sizing and the node capacity. CI runs it on Terraform 1.11.4, the floor this example declares, and on 1.16.7. n8n's module's `main` branch already requires Terraform 1.13 or later; its pinned release 0.5.0 still accepts 1.11, so raise `required_version` when you move to a newer release of n8n's module. The first real `terraform apply` is a manual step for the owner.
